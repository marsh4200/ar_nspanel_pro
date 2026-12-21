"""Residence dashboard style: Watch sources (Control4-style "What would you like to watch?").

Each room can have Watch sources (``device.elegant.rooms[i].rsWatch``)::

    {"id": "netflix", "name": "Netflix", "logo": {"src": "/ar_nspanel_pro_media/…png"},
     "steps": [{"t": "on", "e": "media_player.lounge_tv"},
               {"t": "input", "e": "media_player.lounge_tv", "v": "HDMI 1"},
               {"t": "app", "e": "media_player.apple_tv", "v": "Netflix"},
               {"t": "scene", "e": "scene.movie_night"},
               {"t": "wait", "s": 3},
               {"t": "cmd", "e": "remote.dstv", "v": "power"},
               {"t": "on", "e": "remote.lounge_ir", "v": "power", "offV": "power"},   # IR TV
               {"t": "input", "e": "button.tv_hdmi_1"},                           # a button
               {"t": "on", "e": "button.tv_power_on", "offE": "button.tv_power_off"},
               {"t": "press", "e": "button.soundbar_movie"},
               {"t": "action", "v": "light.turn_on", "e": "light.x", "d": {"brightness_pct": 20}},
               {"t": "input", "e": "media_player.amp", "v": "Aux", "via": "select.amp_input"},  # the amp's input selector
               {"t": "cmd", "e": "media_player.shield", "v": "input keyevent 3", "label": "Home"},  # ADB
               {"t": "cmd", "e": "remote.broadlink", "v": "tv/hdmi1"},                     # Broadlink device/command
               {"t": "vol", "e": "media_player.amp", "m": "set", "n": 30}],               # set|up|down|mute|unmute
     "remote": {"e": "remote.apple_tv", "kind": "appletv"},
     "player": "media_player.apple_tv", "volume": "media_player.denon"}

Tapping a source on the panel runs its steps here, one after the other, for real
(each Home Assistant call is waited for), and reports every step on the retained
``state/rs_watch`` topic, so the panel ticks them off as they finish. A step that
is already done (the TV is on, the input is already HDMI 1) is skipped, so
changing source only changes what is different.

Power (redesigned):

* Changing source switches NOTHING off. Only the new source's steps run (what is
  already done is skipped). If something should happen on a change, the source
  says so in ``"chg": [...]`` (its "When changing source" steps), run before the
  new source's steps.
* Room Off / TV off runs the source's ``"exit": [...]`` steps ("On Room Off"),
  then switches off every device switched on since the last Room Off that is
  ticked for Room Off (``power: {device: {"tv": bool}}``, ticked unless set).
* A "Turn off" step (``{"t": "off", "e": ...}``) can be added to either list.

Only the steps, remote and devices in the saved config are ever acted on: the
panel sends a room number and a source id, never entities or services.

Panel -> HA, on button ``rs``:
    watch_start {room, src}
    watch_key   {room, k: up|down|left|right|ok|back|home|menu|rew|ff|play}
    watch_vol   {room, d: 1|-1}  /  watch_mute {room}
    watch_off   {room}
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from typing import Any

from homeassistant.components import mqtt
from homeassistant.helpers.dispatcher import async_dispatcher_send

from .const import DOMAIN, topic_state

_LOGGER = logging.getLogger(__name__)

WATCH_KEY = "rs_watch"
_DATA = f"{DOMAIN}_rs_watch"
#: sent (with the panel's device_id) whenever a panel's Watch state is published, so
#: other integrations (AR 4C Dash) can follow which source is on in each room
SIGNAL_WATCH = f"{DOMAIN}_rs_watch_changed"
#: hass.data[SYNC_API]: what AR 4C Dash (when installed) uses to keep its phones and
#: the panels showing the same Watch source. Nothing here needs it to be installed.
SYNC_API = f"{DOMAIN}_rs_watch_api"
STEP_TIMEOUT = 20.0
#: after switching a TV / box on, wait up to this long for it to report "on"
#: before the next step (inputs can't be changed on a TV that is still booting)
BOOT_WAIT = 10.0
MAX_WAIT_STEP = 30.0
OFF_STATES = ("off", "standby", "unavailable", "unknown")

#: remote keys per remote type (remote.send_command)
KEYS: dict[str, dict[str, str]] = {
    "appletv": {"up": "up", "down": "down", "left": "left", "right": "right", "ok": "select", "back": "menu", "home": "home", "menu": "top_menu", "rew": "skip_backward", "ff": "skip_forward", "play": "play_pause"},
    "androidtv": {"up": "DPAD_UP", "down": "DPAD_DOWN", "left": "DPAD_LEFT", "right": "DPAD_RIGHT", "ok": "DPAD_CENTER", "back": "BACK", "home": "HOME", "menu": "MENU", "rew": "MEDIA_REWIND", "ff": "MEDIA_FAST_FORWARD", "play": "MEDIA_PLAY_PAUSE"},
    "roku": {"up": "up", "down": "down", "left": "left", "right": "right", "ok": "select", "back": "back", "home": "home", "menu": "info", "rew": "reverse", "ff": "forward", "play": "play"},
    "ir": {"up": "up", "down": "down", "left": "left", "right": "right", "ok": "ok", "back": "back", "home": "home", "menu": "menu", "rew": "rewind", "ff": "fast_forward", "play": "play_pause"},
}

#: the remote's own integration decides its key names (a remote picked with the
#: type left on the Apple TV default must still get Android keys, etc.)
REMOTE_PLATFORM_KIND: dict[str, str] = {"androidtv_remote": "androidtv", "apple_tv": "appletv", "roku": "roku"}

#: ADB (the Android Debug Bridge integration, media_player.* of platform
#: androidtv) has no remote entity: keys go through androidtv.adb_command as
#: plain Android key codes, which every Android box understands
ADB_KEYS: dict[str, int] = {"up": 19, "down": 20, "left": 21, "right": 22, "ok": 23, "back": 4, "home": 3, "menu": 82, "rew": 89, "ff": 90, "play": 85}


def _platform(hass: Any, e: str) -> str:
    try:
        from homeassistant.helpers import entity_registry as er

        ent = er.async_get(hass).async_get(e)
        return ent.platform if ent else ""
    except Exception:  # noqa: BLE001
        return ""


def is_residence(bridge: Any) -> bool:
    return isinstance(bridge.device_cfg, dict) and bridge.device_cfg.get("dashboardStyle") == "residence"


def _rooms(bridge: Any) -> list[dict[str, Any]]:
    el = bridge.device_cfg.get("elegant") if isinstance(bridge.device_cfg, dict) else None
    rooms = el.get("rooms") if isinstance(el, dict) else None
    return [r for r in rooms if isinstance(r, dict)] if isinstance(rooms, list) else []


def _sources(bridge: Any, room: Any) -> list[dict[str, Any]]:
    rooms = _rooms(bridge)
    if not isinstance(room, int) or not 0 <= room < len(rooms):
        return []
    lst = rooms[room].get("rsWatch")
    return [s for s in lst if isinstance(s, dict) and isinstance(s.get("id"), str)] if isinstance(lst, list) else []


def _source(bridge: Any, room: Any, sid: Any) -> dict[str, Any] | None:
    return next((s for s in _sources(bridge, room) if s.get("id") == sid), None)


def _power(bridge: Any, room: Any) -> tuple[dict[str, Any], set[str]]:
    """The room's power toggles (rooms[i].rsWatchPower: {device: {"tv": bool, "sw": bool}})
    and what older configs kept on."""
    rooms = _rooms(bridge)
    r = rooms[room] if isinstance(room, int) and 0 <= room < len(rooms) else {}
    pw = r.get("rsWatchPower")
    legacy: set[str] = set()
    for s in _sources(bridge, room):
        legacy |= _legacy_keep(s)
    return (pw if isinstance(pw, dict) else {}), legacy


def _ent(x: Any) -> str | None:
    return x if isinstance(x, str) and "." in x else None


def _dom(e: str | None) -> str:
    return e.split(".", 1)[0] if e else ""


VOL_MODES = ("set", "up", "down", "mute", "unmute")


async def _send(hass: Any, e: str, v: str) -> None:
    """A command picked for a device: ADB shell command for an ADB media player,
    device/command for a Broadlink, otherwise remote.send_command."""
    if _dom(e) == "media_player":
        await _call(hass, "androidtv", "adb_command", {"entity_id": e, "command": v})
    elif "/" in v and _platform(hass, e) == "broadlink":
        dev, cmd = v.split("/", 1)
        await _call(hass, "remote", "send_command", {"entity_id": e, "device": dev, "command": cmd})
    else:
        await _call(hass, "remote", "send_command", {"entity_id": e, "command": v})


async def _press(hass: Any, e: str) -> None:
    """button.* and input_button.* are pressed, never turned on / off."""
    await _call(hass, "input_button" if _dom(e) == "input_button" else "button", "press", {"entity_id": e})


class _Watch:
    """What runs / last ran per panel, and which source is on in each room."""

    def __init__(self) -> None:
        self.active: dict[str, dict[str, Any]] = {}  # device_id -> {room: src}
        self.run: dict[str, dict[str, Any]] = {}  # device_id -> current / last run
        self.tasks: dict[str, asyncio.Task] = {}
        #: device_id -> {room: [entities]} everything the room's sources switched on
        #: since the last Room Off (changing source keeps adding to it)
        self.used: dict[str, dict[str, list[list[Any]]]] = {}
        #: device_id -> {room: source id} the last source started (before it finishes)
        self.cur: dict[str, dict[str, str]] = {}


def _w(hass: Any) -> _Watch:
    w = hass.data.get(_DATA)
    if w is None:
        w = hass.data[_DATA] = _Watch()
    return w


def _name(hass: Any, e: str | None) -> str:
    if not e:
        return ""
    st = hass.states.get(e)
    return (st.attributes.get("friendly_name") if st else None) or e.split(".", 1)[-1].replace("_", " ").title()


def step_label(hass: Any, st: dict[str, Any]) -> list[str]:
    """[what, on what] for the panel's checklist."""
    t, e, v = st.get("t"), _ent(st.get("e")), st.get("v")
    n = _name(hass, e)
    if t == "_off":
        return ["Turning off " + _name(hass, _ent(st.get("dev")) or e), ""]
    if t == "_stop":
        return ["Stopping " + n, ""]
    if t == "off":
        return ["Turning off " + n, ""] if _dom(e) not in ("button", "input_button") else ["Pressing " + n, ""]
    if t == "on":
        return ["Turning on " + n, ""] if _dom(e) not in ("button", "input_button") else ["Pressing " + n, ""]
    if t == "press":
        return ["Pressing " + n, ""]
    if t == "input":
        return ["Switching to " + str(v or n or "?"), n if v else ""]
    if t == "source":
        return ["Source " + str(v or n or "?"), n if v else ""]
    if t == "app":
        return ["Opening " + str(v or n or "?"), n if v else ""]
    if t == "scene":
        return ["Running " + n, ""]
    if t == "wait":
        return ["Waiting " + str(st.get("s") or 0) + " s", ""]
    if t == "cmd":
        return ["Sending " + str(st.get("label") or v or "?"), n]
    if t == "vol":
        m, k = st.get("m") or "set", st.get("n")
        if m == "set":
            return ["Volume to " + str(int(k if isinstance(k, (int, float)) else 30)) + "%", n]
        if m in ("up", "down"):
            return ["Volume " + m + " " + str(int(k if isinstance(k, (int, float)) else 1)), n]
        return ["Muting " + n if m == "mute" else "Unmuting " + n, ""]
    return [str(st.get("label") or v or "Action"), n]


async def async_publish(bridge: Any) -> None:
    w = _w(bridge.hass)
    payload = {"active": w.active.get(bridge.device_id, {}), "run": w.run.get(bridge.device_id)}
    await mqtt.async_publish(bridge.hass, topic_state(bridge.device_id, WATCH_KEY), json.dumps(payload), retain=True)
    async_dispatcher_send(bridge.hass, SIGNAL_WATCH, bridge.device_id)


def _bridges(hass: Any) -> list[Any]:
    out = []
    for entry in hass.config_entries.async_entries(DOMAIN):
        b = getattr(entry, "runtime_data", None)
        if b is not None and hasattr(b, "device_cfg") and is_residence(b):
            out.append(b)
    return out


def sync_panels(hass: Any, device_id: str | None = None) -> list[dict[str, Any]]:
    """Every Residence panel (or just ``device_id``): its rooms, the sources each
    room has, which source is on in each room and what that source switched on.
    Rooms are keyed by their number in the panel's own list (what the panel uses)."""
    w = _w(hass)
    out = []
    for b in _bridges(hass):
        if device_id is not None and b.device_id != device_id:
            continue
        rooms = [
            {"i": i, "name": str(r.get("name") or ""), "sources": [{"id": s["id"], "name": str(s.get("name") or "")} for s in _sources(b, i)]}
            for i, r in enumerate(_rooms(b))
        ]
        out.append({
            "device_id": b.device_id,
            "rooms": rooms,
            "active": dict(w.active.get(b.device_id, {})),
            "used": {k: [list(x) for x in v] for k, v in w.used.get(b.device_id, {}).items()},
        })
    return out


async def async_sync_set(hass: Any, device_id: str, room: int, sid: str | None, used: list[list[Any]] | None = None) -> None:
    """Show (and remember) that source ``sid`` is on in a room, or that the room is
    off (``sid`` None), because it was changed somewhere else (a phone, another
    panel). Nothing is switched: the devices were already handled by whoever
    changed it. Room Off from this panel afterwards still switches off what the
    source turned on, because ``used`` is carried over."""
    bridge = next((b for b in _bridges(hass) if b.device_id == device_id), None)
    if bridge is None:
        return
    w = _w(hass)
    key = str(room)
    active = w.active.setdefault(device_id, {})
    cur = w.cur.setdefault(device_id, {})
    usedmap = w.used.setdefault(device_id, {})
    if sid is None:
        task = w.tasks.get(device_id)
        run = w.run.get(device_id)
        if task and not task.done() and run and run.get("room") == room:
            task.cancel()
            w.tasks.pop(device_id, None)
        active.pop(key, None)
        cur.pop(key, None)
        usedmap.pop(key, None)
        if run and run.get("room") == room:
            w.run[device_id] = None
    else:
        if not any(s["id"] == sid for s in _sources(bridge, room)):
            return
        active[key] = sid
        cur[key] = sid
        usedmap[key] = [list(x) for x in (used or [])]
        run = w.run.get(device_id)
        if run and run.get("room") == room and run.get("done"):
            w.run[device_id] = None  # the checklist of an older start
    await async_publish(bridge)


async def _call(hass: Any, domain: str, service: str, data: dict[str, Any]) -> None:
    await asyncio.wait_for(hass.services.async_call(domain, service, data, blocking=True), STEP_TIMEOUT)


async def _wait_on(hass: Any, e: str, limit: float = BOOT_WAIT) -> None:
    end = time.monotonic() + limit
    while time.monotonic() < end:
        st = hass.states.get(e)
        if st is not None and st.state not in OFF_STATES:
            return
        await asyncio.sleep(0.5)


async def run_step(hass: Any, st: dict[str, Any]) -> str:
    """Do one step. Returns "done" or "skip" (already so); raises on failure."""
    if st.get("t") in ("_off", "_stop"):
        return await _power_step(hass, st)
    t, e, v = st.get("t"), _ent(st.get("e")), st.get("v")
    cur = hass.states.get(e) if e else None
    d = _dom(e)
    if t == "press" or (t in ("on", "off", "input", "source", "app") and d in ("button", "input_button")):
        if not e:
            raise ValueError("no button picked")
        await _press(hass, e)
        return "done"
    if t == "off":
        if not e:
            raise ValueError("no device picked")
        if d == "remote" and isinstance(v, str) and v:
            await _send(hass, e, v)  # an IR / RF off (or power) command
            return "done"
        if cur is not None and cur.state in OFF_STATES:
            return "skip"
        await _call(hass, "homeassistant", "turn_off", {"entity_id": e})
        return "done"
    if t == "on" and d == "remote":
        if isinstance(v, str) and v:
            # an IR / RF remote: send its power command (we can't know whether the TV is on)
            await _send(hass, e, v)
            return "done"
        if cur is not None and cur.state not in OFF_STATES:
            return "skip"
        await _call(hass, "remote", "turn_on", {"entity_id": e})
        return "done"
    via = _ent(st.get("via"))
    if t in ("input", "source", "app") and via and _dom(via) == "select":
        # the device's own input selector (many amps / receivers keep inputs there)
        if not isinstance(v, str) or not v:
            raise ValueError("no input picked")
        sel = hass.states.get(via)
        if sel is not None and sel.state == v:
            return "skip"
        if e and d == "media_player" and cur is not None and cur.state in OFF_STATES:
            await _call(hass, "homeassistant", "turn_on", {"entity_id": e})
            await _wait_on(hass, e)
        await _call(hass, "select", "select_option", {"entity_id": via, "option": v})
        return "done"
    if t in ("input", "source", "app") and d == "remote":
        if not isinstance(v, str) or not v:
            raise ValueError("no command picked")
        acts = cur.attributes.get("activity_list") if cur is not None else None
        if isinstance(acts, list) and v in acts:
            # one of the remote's own apps / activities (picked from its list)
            if cur.attributes.get("current_activity") == v and cur.state not in OFF_STATES:
                return "skip"
            await _call(hass, "remote", "turn_on", {"entity_id": e, "activity": v})
            return "done"
        await _send(hass, e, v)
        return "done"
    if t == "on":
        if not e:
            raise ValueError("no device picked")
        if cur is not None and cur.state not in OFF_STATES:
            return "skip"
        await _call(hass, "homeassistant", "turn_on", {"entity_id": e})
        if e.startswith("media_player."):
            await _wait_on(hass, e)
        return "done"
    if t in ("input", "source", "app"):
        if not e or not isinstance(v, str) or not v:
            raise ValueError("no device / input picked")
        if cur is not None and cur.attributes.get("source") == v:
            return "skip"
        if cur is not None and cur.state in OFF_STATES:
            await _call(hass, "homeassistant", "turn_on", {"entity_id": e})
            await _wait_on(hass, e)
        await _call(hass, "media_player", "select_source", {"entity_id": e, "source": v})
        return "done"
    if t == "scene":
        if not e:
            raise ValueError("no scene picked")
        await _call(hass, e.split(".", 1)[0], "turn_on", {"entity_id": e})
        return "done"
    if t == "wait":
        await asyncio.sleep(max(0.0, min(MAX_WAIT_STEP, float(st.get("s") or 0))))
        return "done"
    if t == "cmd":
        if not e or not v:
            raise ValueError("no remote / command picked")
        await _send(hass, e, str(v))
        return "done"
    if t == "vol":
        if not e:
            raise ValueError("no media player picked")
        m, k = st.get("m") or "set", st.get("n")
        if m not in VOL_MODES:
            raise ValueError(f"unknown volume change {m!r}")
        if m in ("mute", "unmute"):
            await _call(hass, "media_player", "volume_mute", {"entity_id": e, "is_volume_muted": m == "mute"})
            return "done"
        if cur is not None and cur.state in OFF_STATES:
            await _call(hass, "homeassistant", "turn_on", {"entity_id": e})
            await _wait_on(hass, e)
        if m == "set":
            pct = max(0.0, min(100.0, float(k if isinstance(k, (int, float)) else 30)))
            await _call(hass, "media_player", "volume_set", {"entity_id": e, "volume_level": round(pct / 100, 2)})
            return "done"
        for i in range(max(1, min(20, int(k if isinstance(k, (int, float)) else 1)))):
            if i:
                await asyncio.sleep(0.2)
            await _call(hass, "media_player", "volume_" + m, {"entity_id": e})
        return "done"
    if t == "action":
        if not isinstance(v, str) or "." not in v:
            raise ValueError("no action picked")
        domain, service = v.split(".", 1)
        data = dict(st.get("d")) if isinstance(st.get("d"), dict) else {}
        if e:
            data["entity_id"] = e
        await _call(hass, domain, service, data)
        return "done"
    raise ValueError(f"unknown step {t!r}")


# ---- Control4 / Savant-style power: what goes off when the TV goes off or the source changes ----


def _legacy_keep(src: dict[str, Any]) -> set[str]:
    """Devices an older config marked "stay on after Room Off" (the per-step tick)."""
    return {st["e"] for st in src.get("steps") or [] if isinstance(st, dict) and st.get("off") is False and _ent(st.get("e"))}


def _steps(lst: Any) -> list[dict[str, Any]]:
    """A saved step list (the "_off" / "_stop" steps are ours, never from the config)."""
    return [s for s in lst or [] if isinstance(s, dict) and isinstance(s.get("t"), str) and not s["t"].startswith("_")] if isinstance(lst, list) else []


def _turned_on(src: dict[str, Any]) -> list[list[Any]]:
    """Everything a source switches on, as [how, entity, command, device] items:
    how it goes off (turned off; a remote's off command; a button can't be turned
    off, so its off button is pressed, if one was picked) and the device the
    room's power toggles are kept by. Its player and volume device are in it too."""
    out: list[list[Any]] = []

    def add(item: list[Any]) -> None:
        if not any(x[:3] == item[:3] for x in out):
            out.append(item)

    for st in _steps(src.get("steps")):
        if st.get("t") not in ("on", "input", "source", "app"):
            continue
        e = _ent(st.get("e"))
        d = _dom(e)
        if not e or d in ("scene", "script"):
            continue
        if d in ("button", "input_button"):
            if _ent(st.get("offE")):
                add(["press", st["offE"], None, e])
        elif d == "remote":
            if st.get("t") != "on":
                continue  # an input sent through a remote: the remote itself stays
            add(["cmd", e, st["offV"], e] if isinstance(st.get("offV"), str) and st["offV"] else ["off", e, None, e])
        else:
            add(["off", e, None, e])
    for e in (src.get("player"), src.get("volume")):
        if _ent(e):
            add(["off", e, None, e])
    return out


def _uses(src: dict[str, Any] | None) -> set[str]:
    """Every device a source uses: what it leaves alone when it takes over from another."""
    out: set[str] = set()
    if not src:
        return out
    for st in _steps(src.get("steps")):
        for k in ("e", "via", "offE"):
            if _ent(st.get(k)):
                out.add(st[k])
    for k in ("player", "volume"):
        if _ent(src.get(k)):
            out.add(src[k])
    rem = src.get("remote")
    if isinstance(rem, dict) and _ent(rem.get("e")):
        out.add(rem["e"])
    return out


def _power_on(power: Any, legacy: set[str], dev: str, when: str = "tv") -> bool:
    """Does this device go off on Room Off? Default: yes, unless an older config
    said stay on. (Changing source never switches anything off.)"""
    p = power.get(dev) if isinstance(power, dict) else None
    if isinstance(p, dict) and isinstance(p.get("tv"), bool):
        return p["tv"]
    return dev not in legacy


def _pmap(room: Any, src: dict[str, Any] | None, others: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """The Room Off ticks that apply: the room's older ones, then every source's
    own (so a device one source switched on keeps that source's tick after a
    change), then the current source's last, which wins."""
    out: dict[str, Any] = {e: dict(p) for e, p in (room.items() if isinstance(room, dict) else []) if isinstance(p, dict)}
    for s in [x for x in (others or []) if x is not src] + ([src] if src else []):
        sp = s.get("power")
        for e, p in (sp.items() if isinstance(sp, dict) else []):
            if isinstance(p, dict) and isinstance(p.get("tv"), bool):
                out[e] = {**out.get(e, {}), "tv": p["tv"]}
    return out


def _chg_steps(src: dict[str, Any] | None) -> list[dict[str, Any]]:
    """What runs when leaving this source for another: its "When changing source"
    steps, plus (older configs) a leaving step explicitly ticked for a change."""
    if not src:
        return []
    old = [st for st in _steps(src.get("exit")) if isinstance(st.get("when"), dict) and st["when"].get("sw") is True]
    return _steps(src.get("chg")) + old


def _off_steps(src: dict[str, Any] | None) -> list[dict[str, Any]]:
    """The source's "On Room Off" steps (a leaving step unticked for TV off is skipped)."""
    if not src:
        return []
    return [st for st in _steps(src.get("exit")) if not (isinstance(st.get("when"), dict) and st["when"].get("tv") is False)]


def _start_pow(st: dict[str, Any]) -> bool:
    """A starting step that sends a power toggle: a button, or an IR / RF power
    command. It can't tell whether the TV is on, so sent while it's on it switches
    it off."""
    t, d = st.get("t"), _dom(_ent(st.get("e")))
    if t == "press":
        return True
    if t == "on" and d == "remote" and isinstance(st.get("v"), str) and st["v"]:
        return True
    return t in ("on", "input", "source", "app") and d in ("button", "input_button")


def _start_runs(st: dict[str, Any], when: str) -> bool:
    """Does a starting step run? when: "tv" (coming from off) or "sw" (changing
    source). Its own switches ("when": {"tv", "sw"}) decide; by default a power
    toggle runs from off only (sent on a change it would switch the TV off),
    every other step both."""
    w = st.get("when")
    if isinstance(w, dict) and isinstance(w.get(when), bool):
        return w[when]
    return when == "tv" or not _start_pow(st)


def _is_on(hass: Any, e: str) -> bool | None:
    """The "check first" entity: is the TV on? None: it can't say."""
    cur = hass.states.get(e)
    if cur is None or cur.state in ("unavailable", "unknown", ""):
        return None
    if _dom(e) == "sensor":
        try:
            return float(cur.state) > 15  # a smart plug's power reading, in W
        except ValueError:
            return cur.state.lower() not in ("off", "standby", "idle")
    return cur.state not in OFF_STATES


def _start_skip(hass: Any, st: dict[str, Any], when: str) -> bool:
    """Skip this starting step now? A power toggle with a "check first" entity is
    sent only when that says the TV is off, whichever way the source was picked."""
    chk = _ent(st.get("chk"))
    if chk and _start_pow(st):
        on = _is_on(hass, chk)
        if on is not None:
            return on
    return not _start_runs(st, when)


def _room_off_plan(used: list[list[Any]], src: dict[str, Any] | None, power: Any, legacy: set[str]) -> list[dict[str, Any]]:
    """Room Off: the source's "On Room Off" steps, then every device switched on
    since the last Room Off that is ticked for Room Off goes off."""
    steps = _off_steps(src)
    for item in used:
        if len(item) < 4:
            item = list(item) + [item[1]]
        how, e, cmd, dev = item[:4]
        if _power_on(power, legacy, dev):
            steps.append({"t": "_off", "how": how, "e": e, "v": cmd, "dev": dev})
    return steps


async def _power_step(hass: Any, st: dict[str, Any]) -> str:
    """The "_off" steps from _room_off_plan ("_stop" kept for older runs)."""
    e = _ent(st.get("e"))
    if not e:
        return "skip"
    cur = hass.states.get(e)
    if st["t"] == "_stop":
        if cur is None or cur.state not in ("playing", "paused", "buffering"):
            return "skip"
        try:
            await _call(hass, "media_player", "media_stop", {"entity_id": e})
        except Exception:  # noqa: BLE001 - not every player can stop
            await _call(hass, "media_player", "media_pause", {"entity_id": e})
        return "done"
    how = st.get("how")
    if how == "press":
        await _press(hass, e)
        return "done"
    if how == "cmd":
        await _send(hass, e, str(st.get("v")))  # an IR power toggle: we can't know whether it's on
        return "done"
    if cur is not None and cur.state in OFF_STATES:
        return "skip"
    await _call(hass, "homeassistant", "turn_off", {"entity_id": e})
    return "done"


async def _run(bridge: Any, room: int, src: dict[str, Any], pre: list[dict[str, Any]], when: str = "tv") -> None:
    """pre: leaving the source that was on (its leaving steps, what goes off).
    when: "tv" (coming from TV off) or "sw" (changing source)."""
    hass = bridge.hass
    w = _w(hass)
    steps = pre + _steps(src.get("steps"))
    run = {
        "id": int(time.time() * 1000),
        "room": room,
        "src": src.get("id"),
        "steps": [step_label(hass, s) for s in steps],
        "state": ["wait"] * len(steps),
        "i": 0,
        "done": False,
        "fails": 0,
    }
    w.run[bridge.device_id] = run
    await async_publish(bridge)
    for i, st in enumerate(steps):
        run["i"] = i
        run["state"][i] = "go"
        await async_publish(bridge)
        try:
            if i >= len(pre) and _start_skip(hass, st, when):
                run["state"][i] = "skip"  # e.g. a power toggle while the TV is on
                await async_publish(bridge)
                continue
            run["state"][i] = await run_step(hass, st)
        except asyncio.CancelledError:
            raise
        except Exception as err:  # noqa: BLE001 - one failed step must not stop the rest
            run["state"][i] = "fail"
            run["fails"] += 1
            _LOGGER.warning("watch %s / %s: step %d (%s) failed: %s", bridge.device_id, src.get("id"), i + 1, st.get("t"), err)
    run["done"] = True
    w.active.setdefault(bridge.device_id, {})[str(room)] = src.get("id")
    await async_publish(bridge)




async def async_panel_event(bridge: Any, action: str, value: Any) -> bool:
    """button "rs" watch_* actions. True when it was one of ours."""
    if not action.startswith("watch_"):
        return False
    if not is_residence(bridge):
        return True
    hass = bridge.hass
    w = _w(hass)
    v = value if isinstance(value, dict) else {}
    room = v.get("room")
    if action == "watch_start":
        src = _source(bridge, room, v.get("src"))
        if src is None:
            _LOGGER.debug("watch: unknown source %r in room %r", v.get("src"), room)
            return True
        old = w.tasks.pop(bridge.device_id, None)
        if old and not old.done():
            old.cancel()
        key = str(room)
        cur = w.cur.setdefault(bridge.device_id, {})
        used = w.used.setdefault(bridge.device_id, {})
        was = cur.get(key) or w.active.get(bridge.device_id, {}).get(key)
        # changing source switches nothing off: only the old source's own
        # "When changing source" steps (if any) run before the new one's steps
        pre = _chg_steps(_source(bridge, room, was)) if was and was != src.get("id") else []
        still = list(used.get(key, []))
        used[key] = still + [x for x in _turned_on(src) if not any(y[:3] == x[:3] for y in still)]
        cur[key] = src.get("id")
        w.tasks[bridge.device_id] = hass.async_create_task(_run(bridge, room, src, pre, "sw" if was else "tv"))
        return True
    active = w.active.setdefault(bridge.device_id, {})
    cur = w.cur.setdefault(bridge.device_id, {})
    src = _source(bridge, room, cur.get(str(room)) or active.get(str(room)) or v.get("src"))
    if action == "watch_off":
        task = w.tasks.pop(bridge.device_id, None)
        if task and not task.done():
            task.cancel()
        offs = list(w.used.get(bridge.device_id, {}).pop(str(room), []))
        if src is not None:
            offs += [x for x in _turned_on(src) if not any(y[:3] == x[:3] for y in offs)]
        elif not offs:
            # nothing known (e.g. Home Assistant restarted): every device a source
            # in this room switches on with a real on / off (never a power toggle,
            # which would switch an off TV on)
            for s2 in _sources(bridge, room):
                offs += [x for x in _turned_on(s2) if x[0] == "off" and not any(y[:3] == x[:3] for y in offs)]
        power, legacy = _power(bridge, room)
        for st in _room_off_plan(offs, src, _pmap(power, src, _sources(bridge, room)), legacy):
            try:
                await run_step(hass, st)
            except Exception:  # noqa: BLE001 - one device must not stop the rest
                _LOGGER.warning("watch: Room Off step %s %s failed", st.get("t"), st.get("e"), exc_info=True)
        active.pop(str(room), None)
        cur.pop(str(room), None)
        run = w.run.get(bridge.device_id)
        if run and run.get("room") == room:
            w.run[bridge.device_id] = None
        await async_publish(bridge)
        return True
    if src is None:
        return True
    try:
        if action == "watch_key":
            k = v.get("k")
            rem = src.get("remote") if isinstance(src.get("remote"), dict) else {}
            re_ = _ent(rem.get("e"))
            kind = REMOTE_PLATFORM_KIND.get(_platform(hass, re_), "") if re_ else ""
            kind = kind or str(rem.get("kind") or "appletv")
            cmd = KEYS.get(kind, KEYS["appletv"]).get(k) if isinstance(k, str) else None
            custom = rem.get("keys") if isinstance(rem.get("keys"), dict) else {}
            cmd = custom.get(k) or cmd
            player = _ent(src.get("player"))
            if re_ and _dom(re_) == "media_player":
                # ADB box: Android key codes over adb (a custom key may be any adb shell command)
                code = custom.get(k) or (("input keyevent %d" % ADB_KEYS[k]) if k in ADB_KEYS else None)
                if code:
                    await _call(hass, "androidtv", "adb_command", {"entity_id": re_, "command": code})
            elif k == "play" and player and not re_:
                await _call(hass, "media_player", "media_play_pause", {"entity_id": player})
            elif re_ and cmd:
                await _call(hass, "remote", "send_command", {"entity_id": re_, "command": cmd})
            elif player and k in ("rew", "ff"):
                await _call(hass, "media_player", "media_previous_track" if k == "rew" else "media_next_track", {"entity_id": player})
        elif action == "watch_vol":
            e = _ent(src.get("volume")) or _ent(src.get("player"))
            if e:
                await _call(hass, "media_player", "volume_up" if v.get("d", 1) > 0 else "volume_down", {"entity_id": e})
        elif action == "watch_mute":
            e = _ent(src.get("volume")) or _ent(src.get("player"))
            st = hass.states.get(e) if e else None
            if e:
                await _call(hass, "media_player", "volume_mute", {"entity_id": e, "is_volume_muted": not bool(st and st.attributes.get("is_volume_muted"))})
    except Exception:  # noqa: BLE001
        _LOGGER.warning("watch %s failed", action, exc_info=True)
    return True


async def async_attach(bridge: Any) -> None:
    bridge.hass.data[SYNC_API] = {"panels": lambda device_id=None: sync_panels(bridge.hass, device_id), "set": lambda *a: async_sync_set(bridge.hass, *a)}
    if is_residence(bridge):
        await async_publish(bridge)


def async_detach(bridge: Any) -> None:
    w = bridge.hass.data.get(_DATA)
    if w is None:
        return
    t = w.tasks.pop(bridge.device_id, None)
    if t and not t.done():
        t.cancel()
