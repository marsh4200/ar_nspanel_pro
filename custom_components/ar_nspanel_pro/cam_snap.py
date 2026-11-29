"""Snapshots of the panel's RTSP cameras, made by Home Assistant.

The Cameras page shows every RTSP camera as a still picture that refreshes every
few seconds, and only plays live video for the one camera that is opened. The
panel can't fetch those pictures itself (Hikvision and Dahua want a digest login
an <img> can't send), so Home Assistant does it:

* Hikvision (``…/Streaming/Channels/102``): ``/ISAPI/Streaming/channels/102/picture``
* Dahua (``…/cam/realmonitor?channel=1``): ``/cgi-bin/snapshot.cgi?channel=1``
* a snapshot address typed in the editor (any brand): fetched as given
* anything else: one frame is grabbed from the RTSP stream with ffmpeg

…using the user name and password from the camera's RTSP address (digest, then
basic login). A picture is reused for a few seconds, so several panels looking
at once cost one fetch, and nothing is fetched while nobody is looking.

Served at ``/api/ar_nspanel_pro/snap/<panel id>/<camera number>?k=<key>``: no
Home Assistant login (the panel has none), but a per-panel key that only Home
Assistant and that panel know: an HMAC of the config entry id with a random
secret kept in Home Assistant's storage (made once, on first start).
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import secrets
import shlex
import logging
import re
import time
from typing import Any
from urllib.parse import parse_qs, unquote, urlsplit

from aiohttp import web

from homeassistant.components.http import HomeAssistantView
from homeassistant.core import HomeAssistant
from homeassistant.helpers.storage import Store

from .const import DOMAIN

_LOGGER = logging.getLogger(__name__)

URL_BASE = f"/api/{DOMAIN}/snap"
_DATA = f"{DOMAIN}_snap"
#: a picture younger than this is served again instead of fetching a new one
FRESH = 3.5
#: when a fetch fails, the last picture is still shown for this long
STALE_OK = 60.0
FETCH_TIMEOUT = 8.0
#: at most this many ffmpeg frame grabs at once (they are the heavy kind)
FFMPEG_AT_ONCE = 2


_SECRET_STORE_KEY = f"{DOMAIN}.snap_secret"
#: set by async_setup, before any panel starts
_secret: bytes | None = None
#: panels (config entry ids) whose settings were sent with the new key at least
#: once; the others still hold the old key from before 5.14.0 and keep it
#: working until they are saved in the editor (HA sends settings only on save)
_moved: set[str] = set()
_store: Store[dict[str, Any]] | None = None


def _legacy_key(entry_id: str) -> str:
    return hashlib.sha256(f"{entry_id}:{DOMAIN}:snap".encode()).hexdigest()[:24]


def panel_key(entry_id: str) -> str:
    if _secret is None:  # only if storage couldn't be read: the old derivation
        return _legacy_key(entry_id)
    return hmac.new(_secret, f"{entry_id}:snap".encode(), hashlib.sha256).hexdigest()[:24]


def key_ok(entry_id: str, k: str) -> bool:
    """The key a snapshot request carries is this panel's (or its old one, until moved)."""
    kb = (k or "").encode()
    if hmac.compare_digest(kb, panel_key(entry_id).encode()):
        return True
    return entry_id not in _moved and hmac.compare_digest(kb, _legacy_key(entry_id).encode())


async def async_mark_sent(entry_id: str) -> None:
    """The panel's settings (with the new key) were just published: retire its old key."""
    if _secret is None or entry_id in _moved or _store is None:
        return
    _moved.add(entry_id)
    try:
        await _store.async_save({"secret": _secret.hex(), "moved": sorted(_moved)})
    except Exception as err:  # noqa: BLE001
        _LOGGER.debug("snapshot key store: %s", err)


async def _async_load_secret(hass: HomeAssistant) -> None:
    global _secret, _store  # noqa: PLW0603 - one secret for the whole integration
    store: Store[dict[str, Any]] = Store(hass, 1, _SECRET_STORE_KEY, private=True)
    _store = store
    try:
        data = await store.async_load() or {}
        sec = data.get("secret")
        moved = data.get("moved")
        if isinstance(moved, list):
            _moved.update(m for m in moved if isinstance(m, str))
        if not isinstance(sec, str) or len(sec) < 32:
            sec = secrets.token_hex(32)
            _moved.clear()
            await store.async_save({"secret": sec, "moved": []})
        _secret = bytes.fromhex(sec)
    except Exception as err:  # noqa: BLE001 - snapshots keep working with the old key
        _LOGGER.warning("camera snapshot key: couldn't use storage (%s), using the old key", err)


def snap_source(cam: dict[str, Any]) -> tuple[str | None, str | None, str | None, str]:
    """(snapshot http url or None for an ffmpeg grab, user, password, rtsp url)."""
    rtsp = str(cam.get("url") or "")
    u = urlsplit(rtsp)
    user = unquote(u.username) if u.username else None
    pw = unquote(u.password) if u.password is not None else None
    explicit = cam.get("snap")
    if isinstance(explicit, str) and re.match(r"^https?://", explicit, re.I):
        e = urlsplit(explicit)
        if e.username:  # credentials written into the snapshot address win
            user, pw = unquote(e.username), unquote(e.password or "")
            netloc = e.hostname + (f":{e.port}" if e.port else "")
            explicit = e._replace(netloc=netloc).geturl()
        return explicit, user, pw, rtsp
    host = u.hostname
    if not host:
        return None, user, pw, rtsp
    m = re.search(r"/streaming/channels/(\d+)", u.path or "", re.I)
    if m:  # Hikvision camera or NVR channel
        return f"http://{host}/ISAPI/Streaming/channels/{m.group(1)}/picture", user, pw, rtsp
    if re.search(r"/cam/realmonitor", u.path or "", re.I):  # Dahua
        ch = (parse_qs(u.query).get("channel") or ["1"])[0]
        return f"http://{host}/cgi-bin/snapshot.cgi?channel={ch}", user, pw, rtsp
    return None, user, pw, rtsp


class _Snaps:
    def __init__(self) -> None:
        self.cache: dict[tuple[str, int], tuple[float, bytes]] = {}
        self.locks: dict[tuple[str, int], asyncio.Lock] = {}
        self.ffmpeg = asyncio.Semaphore(FFMPEG_AT_ONCE)
        self.ffmpeg_ready = False
        #: cameras whose RTSP frame grab only works over TCP (remembered)
        self.tcp: set[str] = set()
        #: cameras whose failure is already in the log (until they work again)
        self.warned: set[tuple[str, int]] = set()


def _snaps(hass: HomeAssistant) -> _Snaps:
    s = hass.data.get(_DATA)
    if s is None:
        s = hass.data[_DATA] = _Snaps()
    return s


async def fetch_http(hass: HomeAssistant, url: str, user: str | None, pw: str | None) -> bytes:
    import httpx  # Home Assistant ships it
    from homeassistant.helpers.httpx_client import get_async_client

    client = get_async_client(hass, verify_ssl=False)
    auths: list[Any] = [None]
    if user is not None:
        auths = [httpx.DigestAuth(user, pw or ""), httpx.BasicAuth(user, pw or "")]
    last = "no answer"
    for auth in auths:
        r = await client.get(url, auth=auth, timeout=FETCH_TIMEOUT)
        if r.status_code == 200 and r.content[:2] == b"\xff\xd8":
            return r.content
        last = f"HTTP {r.status_code}"
        if r.status_code != 401:
            break
    raise RuntimeError(f"snapshot {last}")


async def fetch_ffmpeg(hass: HomeAssistant, rtsp: str) -> bytes:
    s = _snaps(hass)
    if not s.ffmpeg_ready:
        from homeassistant.setup import async_setup_component

        await async_setup_component(hass, "ffmpeg", {})
        s.ffmpeg_ready = True
    from homeassistant.components.ffmpeg import async_get_image

    async def grab(tcp: bool) -> bytes | None:
        # "-rtsp_transport tcp -i <url>": ha-ffmpeg passes a multi-part input as is
        src = f"-rtsp_transport tcp -i {shlex.quote(rtsp)}" if tcp else rtsp
        async with s.ffmpeg:
            try:
                return await asyncio.wait_for(async_get_image(hass, src, width=640), FETCH_TIMEOUT + 4)
            except (asyncio.TimeoutError, TimeoutError):
                return None

    is_rtsp = rtsp.lower().startswith("rtsp://")
    # ffmpeg's own default first (as before); many cameras and NVRs only send
    # RTSP over TCP (the panel's live view uses TCP when UDP gives nothing), so
    # try TCP when that gets no picture, and keep using it once it worked
    first_tcp = is_rtsp and rtsp in s.tcp
    img = await grab(first_tcp)
    if not img and is_rtsp:
        img = await grab(not first_tcp)
        if img:
            if first_tcp:
                s.tcp.discard(rtsp)
            else:
                s.tcp.add(rtsp)
    if not img:
        raise RuntimeError("no frame from the RTSP stream (tried UDP and TCP)" if is_rtsp else "no frame from the stream")
    return img


async def async_snapshot(hass: HomeAssistant, key: tuple[str, int], cam: dict[str, Any]) -> bytes | None:
    s = _snaps(hass)
    hit = s.cache.get(key)
    if hit and time.monotonic() - hit[0] < FRESH:
        return hit[1]
    lock = s.locks.setdefault(key, asyncio.Lock())
    async with lock:
        hit = s.cache.get(key)
        if hit and time.monotonic() - hit[0] < FRESH:
            return hit[1]
        url, user, pw, rtsp = snap_source(cam)
        try:
            try:
                img = await fetch_http(hass, url, user, pw) if url else await fetch_ffmpeg(hass, rtsp)
            except Exception as err:  # noqa: BLE001 - the camera's own snapshot failed: grab a frame
                if not url:
                    raise
                _LOGGER.debug("camera snapshot %s failed (%s), grabbing a frame instead", key, err)
                img = await fetch_ffmpeg(hass, rtsp)
        except Exception as err:  # noqa: BLE001
            # in the log once (not every 4 s) until this camera works again
            if key not in s.warned:
                s.warned.add(key)
                _LOGGER.warning("camera snapshot for panel %s, camera %d failed: %s", key[0], key[1], err or type(err).__name__)
            else:
                _LOGGER.debug("camera snapshot %s failed: %s", key, err)
            if hit and time.monotonic() - hit[0] < STALE_OK:
                return hit[1]
            return None
        s.cache[key] = (time.monotonic(), img)
        s.warned.discard(key)
        return img


def _bridge_for(hass: HomeAssistant, device_id: str) -> Any:
    for entry in hass.config_entries.async_entries(DOMAIN):
        b = getattr(entry, "runtime_data", None)
        if b is not None and getattr(b, "device_id", None) == device_id:
            return b
    return None


def _refuse(hass: HomeAssistant, device_id: str, why: str) -> web.Response:
    """404 for a snapshot request HA won't serve, with the reason in the log
    (once per panel and reason, not every 4 s)."""
    seen: set[tuple[str, str]] = hass.data.setdefault(f"{_DATA}_refused", set())
    if (device_id, why) not in seen:
        seen.add((device_id, why))
        _LOGGER.warning("camera snapshot for panel %s refused: %s", device_id, why)
    return web.Response(status=404)


def rtsp_list(bridge: Any) -> list[dict[str, Any]]:
    cfg = bridge.device_cfg if isinstance(bridge.device_cfg, dict) else {}
    el = cfg.get("elegant") if isinstance(cfg.get("elegant"), dict) else {}
    lst = el.get("rtsp") if isinstance(el.get("rtsp"), list) else []
    return [c for c in lst if isinstance(c, dict) and isinstance(c.get("url"), str) and c.get("url")]


class SnapView(HomeAssistantView):
    url = URL_BASE + "/{device_id}/{idx}"
    name = f"api:{DOMAIN}:snap"
    requires_auth = False

    async def get(self, request: web.Request, device_id: str, idx: str) -> web.Response:
        hass: HomeAssistant = request.app["hass"]
        b = _bridge_for(hass, device_id)
        if b is None:
            return _refuse(hass, device_id, "no panel with this id is set up in Home Assistant")
        if not key_ok(b.entry.entry_id, request.query.get("k", "")):
            return _refuse(hass, device_id, "wrong snapshot key (save the panel in the editor once to send it the current one)")
        if not idx.isdigit():
            return _refuse(hass, device_id, f"bad camera number {idx!r}")
        cams = rtsp_list(b)
        i = int(idx)
        if i >= len(cams):
            return _refuse(hass, device_id, f"camera {i} asked for, but the panel's settings in Home Assistant have {len(cams)} RTSP camera(s)")
        img = await async_snapshot(hass, (device_id, i), cams[i])
        if img is None:
            return web.Response(status=502, text="camera not answering")
        return web.Response(body=img, content_type="image/jpeg", headers={"Cache-Control": "no-store"})


async def async_setup(hass: HomeAssistant) -> None:
    if hass.data.get(f"{_DATA}_view"):
        return
    await _async_load_secret(hass)
    hass.http.register_view(SnapView)
    hass.data[f"{_DATA}_view"] = True


def snap_public(cfg: dict[str, Any], base_url: str | None, device_id: str, entry_id: str) -> dict[str, Any]:
    """Tell the panel where its RTSP cameras' snapshots are."""
    el = cfg.get("elegant") if isinstance(cfg.get("elegant"), dict) else None
    if not el or not base_url or not isinstance(el.get("rtsp"), list) or not el["rtsp"]:
        return cfg
    snap = {"url": f"{base_url.rstrip('/')}{URL_BASE}/{device_id}/", "k": panel_key(entry_id)}
    host = urlsplit(base_url).hostname or ""
    if base_url.lower().startswith("https://") and re.match(r"^\d+\.\d+\.\d+\.\d+$", host):
        # an https certificate is made out to a name, not an IP: the panel can't
        # open the snapshots there and shows "Camera not answering"
        _LOGGER.warning(
            "camera snapshots for panel %s: the panel is given %s (https on an IP address); "
            "its certificate won't match, so the pictures may not load. Set an http:// local "
            "address in Settings > System > Network > Home Assistant URL (Local network)",
            device_id, base_url,
        )
    return {**cfg, "elegant": {**el, "snap": snap}}
