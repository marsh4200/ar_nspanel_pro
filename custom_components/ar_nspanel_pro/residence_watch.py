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
     "player": "media_player.apple_tv", "volume": "media_player.denon",
     "noTv": true}                                                                        # music: leaves the TV alone

The steps are run by the same engine as AR 4C Dash's Watch page (watch.py, with tv.py for "is
the TV on"), so a tap on a panel and a tap on a phone do the same. The room says how its TV is
switched on (``tvPower``), and what tells that it's on (``tvSense``: a smart plug, the smart TV
itself, or "none"): see tv.py. A room that AR 4C Dash has too is run by the dash itself, so a TV
never has two that press its power button: see watch_host.py.

Power:

* Changing source switches nothing off by itself. What should happen on a change is in the
  source: ``"chg": [...]`` (its "When changing source" steps) and ``power: {device:
  {"change": true}}`` (that device goes off when the new source doesn't use it).
* Room Off / TV off runs the source's ``"exit": [...]`` steps, then switches off every device
  switched on since the last Room Off that is ticked for it (``power: {device: {"tv":
  bool}}``, ticked unless set).

Only the steps, remote and devices in the saved config are ever acted on: the
panel sends a room number and a source id, never entities or services.

Panel -> HA, on button ``rs``:
    watch_start {room, src}
    watch_key   {room, k: up|down|left|right|ok|back|home|menu|rew|ff|play}
    watch_vol   {room, d: 1|-1}  /  watch_mute {room}
    watch_off   {room, src?, k?: "isoff" (the TV is off already: leave its button alone)}
    watch_fix   {room, src?, k: power (the TV didn't come on) | input | off (it didn't go off)}

HA -> panel, retained ``state/rs_watch``, rooms by number:
    {"active": {room: source, once its steps are done}, "cur": {room: source, from the tap},
     "left": {room: the source that was on when the TV was switched off by hand},
     "tv": {room: {"on": true|false|null, "wait"?, "new"?, "stuck"?}},
     "runs": {room: its last start, step by step}, "run": the newest of those (older panel apps),
     "other": {room: name of the source that's on, when this panel doesn't have it},
     "say": {"id", "room", "text"}}
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from typing import Any

from homeassistant.components import mqtt
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.dispatcher import async_dispatcher_connect, async_dispatcher_send

from . import tv, watch, watch_host
from .const import DOMAIN, topic_state

_LOGGER = logging.getLogger(__name__)

WATCH_KEY = "rs_watch"
_DATA = f"{DOMAIN}_rs_watch"
#: sent (with the panel's device_id) whenever a panel's Watch state changes, so
#: other integrations (AR 4C Dash) can follow which source is on in each room
SIGNAL_WATCH = f"{DOMAIN}_rs_watch_changed"
#: hass.data[SYNC_API]: what AR 4C Dash (when installed) uses to keep its phones and
#: the panels showing the same Watch source. Nothing here needs it to be installed.
SYNC_API = f"{DOMAIN}_rs_watch_api"
#: AR 4C Dash: its Setup was saved, what it's watching changed
DASH_SETUP = "ar_4c_dash_changed"
DASH_WATCH = "ar_4c_dash_watch_changed"

ACTIONS = {"watch_start": "start", "watch_key": "key", "watch_vol": "vol", "watch_mute": "mute", "watch_off": "off", "watch_fix": "fix"}


class _Panels:
    """What each panel was last told."""

    def __init__(self) -> None:
        self.lock = asyncio.Lock()
        #: stops following the TVs (None: not started yet)
        self.stop: Any = None
        #: device_id -> what was last sent to it
        self.sent: dict[str, str] = {}
        #: device_id -> the task sending it (one at a time, always the newest)
        self.sending: dict[str, asyncio.Task] = {}
        #: device_id -> something to tell the person at the panel
        self.say: dict[str, dict[str, Any]] = {}


def _p(hass: HomeAssistant) -> _Panels:
    p = hass.data.get(_DATA)
    if p is None:
        p = hass.data[_DATA] = _Panels()
    return p


def is_residence(bridge: Any) -> bool:
    return isinstance(bridge.device_cfg, dict) and bridge.device_cfg.get("dashboardStyle") == "residence"


def _same(room: dict[str, Any], sid: Any, name: str) -> str | None:
    """The id this room has for that source: the same one, else the one with the same name."""
    srcs = room["sources"]
    return next((s["id"] for s in srcs if s["id"] == sid), None) or next((s["id"] for s in srcs if name and watch_host.norm(s.get("name")) == watch_host.norm(name)), None)


def _view(hass: HomeAssistant, device_id: str) -> list[tuple[int, dict[str, Any], dict[str, Any]]]:
    """[(room number, the room, what's going on there: active, cur, left, tv, run, by this
    panel's own source ids)] for every room of the panel that has Watch sources."""
    out = []
    here = watch.state(hass)
    d = watch_host.dash(hass)
    there: dict[str, Any] | None = None
    for i, room in enumerate(watch_host.conf(hass, device_id)["rooms"]):
        if not room["sources"]:
            continue
        by_dash, key = watch_host.where(hass, device_id, i)
        if by_dash and d:
            there = d["state"]() if there is None else there
        st = there if by_dash and there is not None else here
        name = d["name"] if by_dash and d else lambda k, sid: next((str(s.get("name") or "") for s in watch_host.shared(hass, k)["sources"] if s["id"] == sid), "")
        one: dict[str, Any] = {}
        for k in ("active", "cur", "left"):
            sid = st[k].get(key)
            its = _same(room, sid, name(key, sid)) if sid else None
            if its:
                one[k] = its
            elif sid and k == "cur":
                one["other"] = name(key, sid) or "Another source"
        if key in st["tv"]:
            one["tv"] = {k: v for k, v in st["tv"][key].items() if k != "e"}
        run = st["runs"].get(key)
        if run and one.get("cur") and _same(room, run["src"], name(key, run["src"])) == one["cur"]:
            one["run"] = {**{x: run[x] for x in ("id", "steps", "state", "why", "i", "done", "fails")}, "room": i, "src": one["cur"]}
        out.append((i, room, one))
    return out


def payload(hass: HomeAssistant, device_id: str) -> dict[str, Any]:
    view = _view(hass, device_id)
    out: dict[str, Any] = {k: {str(i): one[k] for i, _r, one in view if k in one} for k in ("active", "cur", "left", "tv", "other")}
    out["runs"] = {str(i): one["run"] for i, _r, one in view if "run" in one}
    out["run"] = max(out["runs"].values(), key=lambda r: r["id"], default=None)
    if device_id in _p(hass).say:
        out["say"] = _p(hass).say[device_id]
    return out


async def _publish(hass: HomeAssistant, device_id: str, force: bool = False) -> None:
    """Keep sending until the panel has the newest."""
    p = _p(hass)
    while True:
        now = json.dumps(payload(hass, device_id))
        if now == p.sent.get(device_id) and not force:
            return
        force = False
        p.sent[device_id] = now
        try:
            await mqtt.async_publish(hass, topic_state(device_id, WATCH_KEY), now, retain=True)
        except Exception:  # noqa: BLE001 - the broker is away: sent again with the next change
            p.sent.pop(device_id, None)
            _LOGGER.debug("watch: couldn't tell panel %s", device_id, exc_info=True)
            return


@callback
def changed(hass: HomeAssistant) -> None:
    """The engine's state changed, here or in the dash: tell each panel."""
    p = _p(hass)
    for d in list(watch_host.bridges(hass)):
        t = p.sending.get(d)
        if t is None or t.done():
            p.sending[d] = hass.async_create_task(_publish(hass, d))
        async_dispatcher_send(hass, SIGNAL_WATCH, d)


def sync_panels(hass: HomeAssistant, device_id: str | None = None) -> list[dict[str, Any]]:
    """For AR 4C Dash before 8.0.3, which runs its own rooms. Every Residence panel (or just
    ``device_id``): its rooms, the sources each room has, which source is on in each room (from
    the moment it's tapped) and what that switched on. left: the source that was on when the TV
    was switched off by hand. Rooms are keyed by their number in the panel's own list."""
    w = watch._w(hass)
    out = []
    for d in sorted(watch_host.bridges(hass)):
        if device_id is not None and d != device_id:
            continue
        view = _view(hass, d)
        out.append({
            "device_id": d,
            "rooms": [{"i": i, "name": r["name"], "sources": [{"id": s["id"], "name": str(s.get("name") or "")} for s in r["sources"]]} for i, r in enumerate(watch_host.conf(hass, d)["rooms"])],
            "active": {str(i): one["cur"] for i, _r, one in view if "cur" in one},
            "left": {str(i): one["left"] for i, _r, one in view if "left" in one},
            "used": {str(i): [list(x) for x in w.used.get(watch_host.where(hass, d, i)[1], [])] for i, _r, _one in view},
        })
    return out


async def async_sync_set(hass: HomeAssistant, device_id: str, room: int, sid: str | None, used: list[list[Any]] | None = None) -> None:
    """For AR 4C Dash before 8.0.3: show (and remember) that source ``sid`` is on in a room, or
    that the room is off (``sid`` None), because it was changed on a phone. Nothing is switched:
    the dash already did that. Room Off from this panel afterwards still switches off what the
    source turned on, because ``used`` is carried over. None with ``used``: the TV was
    switched off by hand, and those are still on."""
    rooms = watch_host.conf(hass, device_id)["rooms"]
    if not 0 <= room < len(rooms) or (sid is not None and not any(s["id"] == sid for s in rooms[room]["sources"])):
        return
    by_dash, key = watch_host.where(hass, device_id, room)
    if not by_dash and watch.follow(hass, key, sid, used or []):
        watch._tell(hass)


async def async_panel_event(bridge: Any, action: str, value: Any) -> bool:
    """button "rs" watch_* actions. True when it was one of ours."""
    if not action.startswith("watch_"):
        return False
    act = ACTIONS.get(action)
    v = value if isinstance(value, dict) else {}
    room = v.get("room")
    if not is_residence(bridge) or act is None or not isinstance(room, int) or isinstance(room, bool):
        return True
    hass, d = bridge.hass, bridge.device_id
    conf = watch_host.conf(hass, d)
    if act == "start" and watch._source(conf, room, v.get("src")) is None:
        _LOGGER.debug("watch: unknown source %r in room %r", v.get("src"), room)
        return True
    if not 0 <= room < len(conf["rooms"]):
        return True
    by_dash, key = watch_host.where(hass, d, room)
    # all: Room Off, with nothing known to be on, still switches off what surely can be
    one = {"src": v.get("src"), "k": v.get("k"), "d": v.get("d"), "all": act == "off"}
    try:
        if by_dash:
            await watch_host.dash(hass)["act"](key, conf["rooms"][room], act, one)
        else:
            home, n = key.rsplit(":", 1)
            cfg = {"rooms": [{}] * int(n) + [watch_host.shared(hass, key, conf["rooms"][room])]}
            await watch.async_action(hass, cfg, act, {**one, "home": home, "room": int(n)})
    except ValueError as err:  # something the person can do something about
        _say(hass, d, room, str(err))
    except Exception:  # noqa: BLE001
        _LOGGER.warning("watch %s failed", action, exc_info=True)
        _say(hass, d, room, "That didn't work")
    return True


@callback
def _say(hass: HomeAssistant, device_id: str, room: int, text: str) -> None:
    _p(hass).say[device_id] = {"id": int(time.time() * 1000), "room": room, "text": text}
    changed(hass)


async def async_attach(bridge: Any) -> None:
    hass = bridge.hass
    hass.data[SYNC_API] = {"panels": lambda device_id=None: sync_panels(hass, device_id), "set": lambda *a: async_sync_set(hass, *a), "one": True}
    if not is_residence(bridge):
        watch_host.bridges(hass).pop(bridge.device_id, None)
        return
    p = _p(hass)
    watch_host.bridges(hass)[bridge.device_id] = bridge
    watch_host.setup_changed(hass)
    async with p.lock:
        if p.stop is None:
            # what was on before a restart, and each room's TV being switched on or off by hand
            stop = await watch.async_setup(hass, watch_host.SIGNAL_SETUP)

            @callback
            def dash_setup(*_: Any) -> None:
                watch_host.setup_changed(hass)
                changed(hass)

            unsub = [
                stop,
                async_dispatcher_connect(hass, DASH_SETUP, dash_setup),
                async_dispatcher_connect(hass, watch_host.DASH, dash_setup),
                async_dispatcher_connect(hass, DASH_WATCH, callback(lambda *_: changed(hass))),
            ]
            p.stop = lambda: [u() for u in unsub]
    await _publish(hass, bridge.device_id, True)
    async_dispatcher_send(hass, SIGNAL_WATCH, bridge.device_id)


def async_detach(bridge: Any) -> None:
    """The panel is unloaded, often only to load its new setup: what's on is kept."""
    hass = bridge.hass
    if watch_host.bridges(hass).get(bridge.device_id) is bridge:
        watch_host.bridges(hass).pop(bridge.device_id)


# ---- the Watch editor ---------------------------------------------------------------------

WHY = {"tv": "TV is on", "sent": "already sent", "box": "already on", "chk": "already on", "when": "from TV off only"}


def _flow(hass: HomeAssistant, room: dict[str, Any], src: dict[str, Any], sen: str | None) -> dict[str, Any]:
    """What tapping this source (or TV off) really does, before anyone tries it:
    {"tv": from off, "sw": already on, "end": TV off} -> [[sent, text, note], ...]."""
    steps = tv.starts(hass, room, src, sen)
    who = tv.roles(hass, src, steps, sen)
    tvs, not_net = watch._net(hass, room, sen)
    text = lambda st: watch.step_label(hass, st)  # noqa: E731
    out: dict[str, Any] = {}
    for when in ("tv", "sw"):
        rows, moved, waived = [], False, False
        for i, st in enumerate(steps):
            r, x = who.get(i), text(st)
            on = None if sen is None else when == "sw"
            if st.get("chk") and (r == "tv" or st["chk"] == sen):
                go, why = when == "tv", "chk"
            else:
                go, why = tv.verdict(hass, st, r, on, when, when == "sw" and r == "tv", bool(room.get("tvDiscrete")))
            if st["t"] == "wait":
                idle, moved, waived = waived and not moved, False, False
                if idle:
                    rows.append([False, x[0], "nothing to wait for"])
                    continue
            elif go:
                moved = True
            else:
                waived = True
            net = st["t"] == "on" and not tv.power_btn(hass, st)
            rows.append([go, x[0], ("if it's off" if net else x[1]) if go else WHY.get(why, "")])
        out[when] = rows
    power, legacy = watch._pmap(room.get("watchPower"), src), watch._legacy_keep(src)
    used = watch._turned_on(src, steps, not_net)
    end = watch._leave_plan(used, src, None, power, legacy, "tv", chg=False)[0]
    btns = watch._off_btns(hass, room, sen)
    scr = {off for r, _p, off in btns if r != "box"}
    mine = watch._screen_btns(btns)
    by_net = {e for e in tvs | {sen} if e}
    rows, tv_off = [], False
    for st in end:
        key = watch._off_key(st.get("how"), st.get("e"), st.get("v")) if st["t"] == "_off" else watch._step_off(st)
        is_tv = key in scr or (st["t"] in ("press", "cmd") and tv.pid(st) in mine) or st.get("e") in by_net
        tv_off = tv_off or is_tv
        if st["t"] == "_off" and st.get("how") in ("press", "cmd"):
            x = text({"t": "press", "e": st["e"]} if st["how"] == "press" else {"t": "cmd", "e": st["e"], "v": st["v"]})[0]
        else:
            x = text(st)[0]
        rows.append([True, x, "if the TV is on" if is_tv and sen and key in scr else ""])
    for how, e, cmd, dev in used:
        if not watch._power_on(power, legacy, dev, "tv"):
            rows.append([False, watch._name(hass, dev), "stays on"])
    out["end"] = rows
    has = "tv" in who.values()
    if steps and not src.get("noTv") and not has and not any(s["t"] == "on" and s.get("e") in tv.screens(hass, room, sen) for s in steps):
        out["warnOn"] = True
    if has and not tv_off:
        out["warnOff"] = True
    return out


def check(hass: HomeAssistant, room: dict[str, Any]) -> dict[str, Any]:
    """The Watch editor: how this room's TV is understood, with what is in the editor now."""
    r = watch_host.engine_room(room)
    d = watch_host.dash(hass)
    key = watch_host._find(hass, r) if r["name"] and r["sources"] else None
    n = len(r["sources"])
    if key is not None and d:
        r = d["merged"](key, r)  # the dash runs this room, with the TV as it's set up there
    sen, how = tv.sense(hass, r)
    power, fixed = tv.room_power(hass, r, sen)
    st = hass.states.get(sen) if sen else None
    w = watch._w(hass)
    seen = next((x for x in (d["state"]() if key is not None and d else watch.state(hass))["tv"].values() if x.get("e") == sen), {})
    out: dict[str, Any] = {
        "dash": d["tv"](key) if key is not None and d else None,
        "sense": {"e": sen, "how": how, "on": tv.reading(hass, r, sen), "state": st.state if st else None, "unit": st.attributes.get("unit_of_measurement") if st else None, "stuck": bool(seen.get("stuck") or sen in w.stuck), "new": bool(seen.get("new")) if seen else bool(sen) and not (sen in w.seen and sen in w.seen_off)},
        "power": {**power, "name": watch.step_label(hass, power)[0].removeprefix("Turning on ").removeprefix("Pressing ")} if power else None,
        "fixed": fixed,
        "ir": bool(power) and tv.ir_player(hass, power.get("e")),
        "players": sorted(e for e in hass.states.async_entity_ids("media_player") if tv.ir_player(hass, e)),
        "sources": {},
    }
    for s in r["sources"][:n]:
        lst = watch._steps(s.get("steps"))
        out["sources"][s["id"]] = {"roles": {str(i): x for i, x in tv.roles(hass, s, lst, sen).items()}, "flow": _flow(hass, r, s, sen)}
    return out
