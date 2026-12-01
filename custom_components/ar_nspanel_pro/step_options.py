"""What a Residence Watch step can pick for a device: its inputs, apps or remote keys.

The Watch source editor (Residence style) shows these as a drop-down instead of a text box:

* inputs  - a media player's own source list, plus an input selector the same
            device has in Home Assistant (select.* with "source" / "input" in
            its name - many amps and receivers keep their inputs there), or a
            remote's activities (Harmony, Android TV)
* apps    - the apps a media player / remote reports (source / activity list)
* keys    - the standard keys of ADB, Android TV, Apple TV and Roku remotes,
            and the codes learned on a Broadlink

Most TVs and amps only report their inputs while they're on, so every list
seen is remembered (in .storage) and offered even when the device is off.
"""

from __future__ import annotations

import json
import logging
from typing import Any

from homeassistant.core import HomeAssistant
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.storage import Store

from .const import DOMAIN

_LOGGER = logging.getLogger(__name__)
_DATA = f"{DOMAIN}_step_lists"
MAX_OPTS = 300

#: ADB (androidtv integration, a media_player): the value is the adb command itself
ADB_CMDS: list[tuple[str, str]] = [
    ("input keyevent 3", "Home"), ("input keyevent 4", "Back"), ("input keyevent 19", "Up"),
    ("input keyevent 20", "Down"), ("input keyevent 21", "Left"), ("input keyevent 22", "Right"),
    ("input keyevent 23", "OK"), ("input keyevent 82", "Menu"), ("input keyevent 85", "Play / pause"),
    ("input keyevent 126", "Play"), ("input keyevent 127", "Pause"), ("input keyevent 86", "Stop"),
    ("input keyevent 87", "Next"), ("input keyevent 88", "Previous"), ("input keyevent 89", "Rewind"),
    ("input keyevent 90", "Fast forward"), ("input keyevent 24", "Volume up"), ("input keyevent 25", "Volume down"),
    ("input keyevent 164", "Mute"), ("input keyevent 26", "Power"), ("input keyevent 224", "Wake up"),
    ("input keyevent 223", "Sleep"), ("input keyevent 166", "Channel up"), ("input keyevent 167", "Channel down"),
    ("input keyevent 178", "Input / source"), ("input keyevent 176", "Settings"), ("input keyevent 84", "Search"),
]
#: remote.send_command key names per remote integration
REMOTE_KEYS: dict[str, list[tuple[str, str]]] = {
    "androidtv_remote": [
        ("HOME", "Home"), ("BACK", "Back"), ("DPAD_UP", "Up"), ("DPAD_DOWN", "Down"), ("DPAD_LEFT", "Left"),
        ("DPAD_RIGHT", "Right"), ("DPAD_CENTER", "OK"), ("MENU", "Menu"), ("MEDIA_PLAY_PAUSE", "Play / pause"),
        ("MEDIA_PLAY", "Play"), ("MEDIA_PAUSE", "Pause"), ("MEDIA_STOP", "Stop"), ("MEDIA_NEXT", "Next"),
        ("MEDIA_PREVIOUS", "Previous"), ("MEDIA_REWIND", "Rewind"), ("MEDIA_FAST_FORWARD", "Fast forward"),
        ("VOLUME_UP", "Volume up"), ("VOLUME_DOWN", "Volume down"), ("VOLUME_MUTE", "Mute"), ("POWER", "Power"),
        ("CHANNEL_UP", "Channel up"), ("CHANNEL_DOWN", "Channel down"), ("TV_INPUT", "Input / source"),
        ("SETTINGS", "Settings"), ("SEARCH", "Search"),
    ],
    "apple_tv": [
        ("home", "Home"), ("menu", "Back / menu"), ("up", "Up"), ("down", "Down"), ("left", "Left"),
        ("right", "Right"), ("select", "OK"), ("top_menu", "Top menu"), ("play_pause", "Play / pause"),
        ("play", "Play"), ("pause", "Pause"), ("stop", "Stop"), ("next", "Next"), ("previous", "Previous"),
        ("skip_backward", "Skip back"), ("skip_forward", "Skip forward"), ("volume_up", "Volume up"),
        ("volume_down", "Volume down"), ("wakeup", "Wake up"), ("suspend", "Sleep"),
    ],
    "roku": [
        ("home", "Home"), ("back", "Back"), ("up", "Up"), ("down", "Down"), ("left", "Left"), ("right", "Right"),
        ("select", "OK"), ("info", "Options"), ("play", "Play / pause"), ("reverse", "Rewind"),
        ("forward", "Fast forward"), ("replay", "Replay"), ("volume_up", "Volume up"),
        ("volume_down", "Volume down"), ("volume_mute", "Mute"), ("power", "Power"),
        ("channel_up", "Channel up"), ("channel_down", "Channel down"), ("input_hdmi1", "HDMI 1"),
        ("input_hdmi2", "HDMI 2"), ("input_hdmi3", "HDMI 3"), ("input_hdmi4", "HDMI 4"), ("input_av1", "AV"),
        ("input_tuner", "TV tuner"), ("search", "Search"),
    ],
}


def platform(hass: HomeAssistant, e: str) -> str:
    ent = er.async_get(hass).async_get(e)
    return ent.platform if ent else ""


async def _seen(hass: HomeAssistant) -> tuple[Store, dict[str, Any]]:
    data = hass.data.get(_DATA)
    if data is None:
        store: Store = Store(hass, 1, f"{DOMAIN}.step_lists")
        data = hass.data[_DATA] = (store, await store.async_load() or {})
    return data


def _opts(values: Any, via: str | None = None) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    if not isinstance(values, (list, tuple)):
        return out
    for x in values[:MAX_OPTS]:
        if isinstance(x, str) and x:
            o = {"v": x, "l": x}
            if via:
                o["via"] = via
            if o not in out:
                out.append(o)
    return out


def _input_selects(hass: HomeAssistant, e: str) -> list[str]:
    """select.* entities on the same device that pick its input / source."""
    reg = er.async_get(hass)
    me = reg.async_get(e)
    if me is None or not me.device_id:
        return []
    out = []
    for ent in er.async_entries_for_device(reg, me.device_id):
        if ent.domain != "select" or ent.disabled_by:
            continue
        words = " ".join(str(x or "") for x in (ent.entity_id, ent.original_name, ent.name, ent.translation_key)).lower()
        if "source" in words or "input" in words:
            out.append(ent.entity_id)
    return out


async def _broadlink_codes(hass: HomeAssistant, e: str) -> list[dict[str, str]]:
    ent = er.async_get(hass).async_get(e)
    if ent is None or not ent.unique_id:
        return []
    path = hass.config.path(".storage", f"broadlink_remote_{ent.unique_id}_codes")

    def _read() -> Any:
        try:
            with open(path, encoding="utf-8") as f:
                return json.load(f)
        except (OSError, ValueError):
            return None

    raw = await hass.async_add_executor_job(_read)
    data = raw.get("data") if isinstance(raw, dict) else None
    out = []
    if isinstance(data, dict):
        for dev, cmds in data.items():
            if isinstance(cmds, dict):
                for cmd in cmds:
                    out.append({"v": f"{dev}/{cmd}", "l": f"{dev} · {cmd}"})
    return out[:MAX_OPTS]


async def options(hass: HomeAssistant, e: str, kind: str) -> dict[str, Any]:
    """{"opts": [{"v", "l", "via"?}], "note": str, "live": bool} for one step."""
    st = hass.states.get(e)
    attrs = st.attributes if st is not None else {}
    d = e.split(".", 1)[0]
    plat = platform(hass, e)
    name = (attrs.get("friendly_name") if st else None) or e

    if kind == "cmd":
        if d == "media_player" and plat == "androidtv":
            return {"opts": [{"v": v, "l": l} for v, l in ADB_CMDS], "note": "Android keys, sent over ADB", "live": True}
        if d == "remote" and plat == "broadlink":
            codes = await _broadlink_codes(hass, e)
            return {"opts": codes, "note": "Codes learned on " + name if codes else name + " has no learned codes yet: learn them first, or type one.", "live": True}
        if d == "remote" and plat in REMOTE_KEYS:
            return {"opts": [{"v": v, "l": l} for v, l in REMOTE_KEYS[plat]], "note": "", "live": True}
        return {"opts": [], "note": name + " doesn't list its commands: type one.", "live": True}

    # inputs / apps
    live: list[dict[str, str]] = []
    note = ""
    if d == "remote":
        live = _opts(attrs.get("activity_list"))
    elif d == "media_player":
        live = _opts(attrs.get("source_list"))
        if kind != "app":
            for sel in _input_selects(hass, e):
                s2 = hass.states.get(sel)
                extra = _opts(s2.attributes.get("options") if s2 else None, via=sel)
                if extra:
                    live = live + [o for o in extra if o["v"] not in {x["v"] for x in live}]
                    note = "Includes " + ((s2.attributes.get("friendly_name") if s2 else None) or sel)

    store, seen = await _seen(hass)
    key = f"{kind}|{e}"
    if live:
        if seen.get(key) != live:
            seen[key] = live
            store.async_delay_save(lambda: seen, 5)
        return {"opts": live, "note": note, "live": True}
    if seen.get(key):
        return {"opts": seen[key], "note": "Last list " + name + " reported (it isn't reporting one now)", "live": False}
    off = st is None or st.state in ("off", "standby", "unavailable", "unknown")
    what = "apps" if kind == "app" else "inputs"
    return {"opts": [], "note": ("Switch " + name + " on once so its " + what + " show here, or type one.") if off else (name + " doesn't list its " + what + ": type one."), "live": False}
