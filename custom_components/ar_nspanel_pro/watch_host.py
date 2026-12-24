"""What the Watch engine (watch.py) needs to know about the panels.

Every Residence panel is a "home" to the engine: its rooms, with the panel's own field
names (``rsWatch``, ``rsWatchPower``) put the way the engine reads them. A room is known as
``device_id:number``. How the room's TV is switched on, and what says that it's on, is in the
room too (``tvPower``, ``tvSense``, ``tvWarm``, ``tvWatts``, ``tvOffline``, ``tvDiscrete``, see
tv.py).

A TV has one that decides when its power button is sent, whatever it's controlled from:

* The room is in AR 4C Dash as well (the same name): the dash does it, with the TV as it is
  set up there. The panel hands its taps over and shows what the dash says.
* Two panels in one room: the first one's room counts for both.
* Otherwise the panel's own room.
"""

from __future__ import annotations

import logging
from typing import Any

from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.dispatcher import async_dispatcher_send

from .const import CONF_DEVICE_ID, DOMAIN

_LOGGER = logging.getLogger(__name__)

#: device_id -> the panel's bridge, for the Residence panels that are loaded
_BRIDGES = f"{DOMAIN}_rs_watch_bridges"
#: what conf(), group() and where() worked out, until a setup changes
_CACHE = f"{DOMAIN}_rs_watch_confs"
#: sent when a panel's setup changed (or the dash's)
SIGNAL_SETUP = f"{DOMAIN}_rs_watch_setup"
#: AR 4C Dash 8.0.3 and newer: hass.data[DASH] (pro_sync.py there), and the signal that it came or went
DASH = "ar_4c_dash_watch_api"

BUTTONS = ("button", "input_button")


def norm(name: Any) -> str:
    return " ".join(str(name or "").lower().split())


def bridges(hass: HomeAssistant) -> dict[str, Any]:
    return hass.data.setdefault(_BRIDGES, {})


def rooms_of(bridge: Any) -> list[Any]:
    """The panel's rooms as they are saved (their numbers are what the panel sends)."""
    el = bridge.device_cfg.get("elegant") if isinstance(bridge.device_cfg, dict) else None
    rooms = el.get("rooms") if isinstance(el, dict) else None
    return [r for r in rooms if isinstance(r, dict)] if isinstance(rooms, list) else []


def _leave(lst: Any) -> list[dict[str, Any]]:
    """"Turn off" steps on a button or an IR code are that button or code being sent."""
    out = []
    for st in lst if isinstance(lst, list) else []:
        if not isinstance(st, dict):
            continue
        d = str(st.get("e") or "").split(".", 1)[0]
        if st.get("t") == "off" and d in BUTTONS:
            st = {**st, "t": "press"}
        elif st.get("t") == "off" and d == "remote" and st.get("v"):
            st = {**st, "t": "cmd"}
        out.append(st)
    return out


def _power(p: Any) -> dict[str, dict[str, bool]]:
    """{device: {"tv": goes off on Room Off, "sw": on a change of source}}. A saved "sw" is from
    before panels stopped switching things off on a change; what's set now is "change"."""
    out = {}
    for e, x in p.items() if isinstance(p, dict) else []:
        if isinstance(x, dict):
            one = {**({"tv": x["tv"]} if isinstance(x.get("tv"), bool) else {}), **({"sw": x["change"]} if isinstance(x.get("change"), bool) else {})}
            if one:
                out[e] = one
    return out


def engine_room(room: dict[str, Any]) -> dict[str, Any]:
    """A panel's room, the way the engine reads it. changeOff: on a panel, changing source
    switches nothing off unless the source says so (its ``chg`` steps, or "Change source"
    ticked for a device under Power)."""
    sources = []
    power = _power(room.get("rsWatchPower"))
    lst = room.get("rsWatch")
    for s in lst if isinstance(lst, list) else []:
        if not isinstance(s, dict) or not isinstance(s.get("id"), str):
            continue
        src = {k: v for k, v in s.items() if k not in ("steps", "exit", "chg", "power")}
        for k in ("steps", "exit", "chg"):
            if s.get(k):
                src[k] = _leave(s[k])
        if _power(s.get("power")):
            src["power"] = _power(s["power"])
            for e, x in src["power"].items():  # a device another source left on keeps that source's tick
                if "tv" in x:
                    power[e] = {**power.get(e, {}), "tv": x["tv"]}
        sources.append(src)
    watch = room.get("watch")
    return {"name": str(room.get("name") or ""), "sources": sources, "watch": watch if isinstance(watch, list) else [watch] if isinstance(watch, str) else [], "watchPower": power, "changeOff": False, **tv_settings(room)}


def tv_settings(room: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in room.items() if k.startswith("tv") and v is not None}


def dash(hass: HomeAssistant) -> dict[str, Any] | None:
    return hass.data.get(DASH)


def _cache(hass: HomeAssistant) -> dict[Any, Any]:
    c = hass.data.get(_CACHE)
    if c is None or c["dash"] is not dash(hass):
        c = hass.data[_CACHE] = {"dash": dash(hass)}
    return c


def conf(hass: HomeAssistant, device_id: str) -> dict[str, Any]:
    """A panel's setup for the engine, every room as this panel has it."""
    c = _cache(hass)
    if device_id not in c:
        bridge = bridges(hass).get(device_id)
        c[device_id] = {"rooms": [engine_room(r) for r in rooms_of(bridge)] if bridge else []}
    return c[device_id]


def where(hass: HomeAssistant, device_id: str, i: int) -> tuple[bool, str]:
    """Who runs this room: (True: the dash, its room key) or (False: the engine here, the key)."""
    c, at = _cache(hass), (device_id, i)
    if at not in c:
        rooms = conf(hass, device_id)["rooms"]
        room = rooms[i] if 0 <= i < len(rooms) else {}
        name, key = norm(room.get("name")), None
        if name and room["sources"]:
            key = _find(hass, room)
            if key is None:
                first = min((d, k) for d in bridges(hass) for k, r in enumerate(conf(hass, d)["rooms"]) if r["sources"] and norm(r["name"]) == name)
                c[at] = (False, f"{first[0]}:{first[1]}")
                return c[at]
        c[at] = (True, key) if key is not None else (False, f"{device_id}:{i}")
    return c[at]


def _find(hass: HomeAssistant, room: dict[str, Any]) -> str | None:
    d = dash(hass)
    try:
        return d["find"](room["name"], room["sources"]) if d else None
    except Exception:  # noqa: BLE001 - another integration's: the panel then does it itself
        _LOGGER.warning("watch: AR 4C Dash couldn't be asked", exc_info=True)
        return None


def shared(hass: HomeAssistant, key: str, first: dict[str, Any] | None = None) -> dict[str, Any]:
    """The room the engine here runs under this key: with the sources (first: that panel's
    first) and the TV settings of every panel that has the room."""
    rooms = [r for d in sorted(bridges(hass)) for i, r in enumerate(conf(hass, d)["rooms"]) if where(hass, d, i) == (False, key)]
    out: dict[str, Any] = {**(first or (rooms[0] if rooms else {"name": "", "sources": []}))}
    srcs: list[dict[str, Any]] = []
    for r in [out, *rooms]:
        srcs += [s for s in r["sources"] if not any(x["id"] == s["id"] for x in srcs)]
    own = next((t for r in rooms if (t := tv_settings(r))), {})
    return {**{k: v for k, v in out.items() if not k.startswith("tv")}, "sources": srcs, **own}


@callback
def setup_changed(hass: HomeAssistant, *_: Any) -> None:
    """A panel was loaded, or the dash's Setup saved: read it all again."""
    hass.data.pop(_CACHE, None)
    async_dispatcher_send(hass, SIGNAL_SETUP)


# ---- what watch.py asks for ---------------------------------------------------------------


def _homes(hass: HomeAssistant) -> list[tuple[str, dict[str, Any]]]:
    """Every panel, with only the rooms that the engine here runs."""
    c = _cache(hass)
    if "homes" not in c:
        c["homes"] = [
            (d, {"rooms": [shared(hass, f"{d}:{i}") if where(hass, d, i) == (False, f"{d}:{i}") else {"name": r["name"], "sources": []} for i, r in enumerate(conf(hass, d)["rooms"])]})
            for d in sorted(bridges(hass))
        ]
    return c["homes"]


def gone(hass: HomeAssistant, key: str) -> bool:
    """A room that isn't in the setup: is it really gone, or is its panel only being reloaded?"""
    device_id = key.rsplit(":", 1)[0]
    return device_id in bridges(hass) or not any(e.data.get(CONF_DEVICE_ID) == device_id for e in hass.config_entries.async_entries(DOMAIN))


@callback
def dash_changed(hass: HomeAssistant) -> None:
    """The engine's state changed (watch.py): tell the panels."""
    from . import residence_watch

    residence_watch.changed(hass)
