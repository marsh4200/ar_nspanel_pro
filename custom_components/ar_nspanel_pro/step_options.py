"""What a Watch step can pick for a device: its inputs, apps or remote keys.

The step editor shows these as a drop-down instead of a text box:

* inputs  - a media player's own source list, plus an input selector the same
            device has in Home Assistant (select.* with "source" / "input" in
            its name - many amps and receivers keep their inputs there), or a
            remote's activities (Harmony, Android TV)
* apps    - the apps a media player / remote reports (source / activity list)
* keys    - the standard keys of ADB, Android TV, Apple TV and Roku remotes,
            and the codes learned on an IR remote (Broadlink, Tuya Local...)

Most TVs and amps only report their inputs while they're on, so every list
seen is remembered (in .storage) and offered even when the device is off.
"""

from __future__ import annotations

import json
import logging
import os
import re
from typing import Any

from homeassistant.core import HomeAssistant
from homeassistant.helpers import device_registry as dr, entity_registry as er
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


def learns(hass: HomeAssistant, e: str) -> bool:
    """A remote that learns IR / RF codes (Broadlink, Tuya Local, LocalTuya...)."""
    if not e.startswith("remote."):
        return False
    if platform(hass, e) == "broadlink":
        return True
    st = hass.states.get(e)
    try:
        return bool(int(st.attributes.get("supported_features") or 0) & 1) if st else False  # RemoteEntityFeature.LEARN_COMMAND
    except (TypeError, ValueError):
        return False


def _code_files(folder: str, plat: str, ids: set[str]) -> list[Any]:
    """The learned codes an integration keeps in .storage, e.g.
    broadlink_remote_<id>_codes, tuya_local_remote_<id>_codes (one file per blaster),
    localtuya_remotes_codes, localtuya_rc_codes (one for all of them)."""
    per = f"{plat}_remote_"
    try:
        names = sorted(n for n in os.listdir(folder) if n.startswith(plat + "_") and n.endswith("codes"))
    except OSError:
        return []
    out = []
    for n in names:
        if n.startswith(per):
            own = n[len(per):].removesuffix("_codes")
            if not any(i == own or i.startswith(own + "-") for i in ids):
                continue  # another blaster's codes: this one can't send them
        elif plat == "localtuya" and n != "localtuya_remotes_codes":
            continue  # localtuya_rc is another integration
        try:
            with open(os.path.join(folder, n), encoding="utf-8") as f:
                raw = json.load(f)
        except (OSError, ValueError):
            continue
        if isinstance(raw, dict) and isinstance(raw.get("data"), dict):
            out.append(raw["data"])
    return out


async def learned_codes(hass: HomeAssistant, e: str) -> list[dict[str, str]]:
    """Every code learned for a remote, as {"v": "TV/up", "l", "d": device, "c": command}."""
    ent = er.async_get(hass).async_get(e)
    if ent is None or not ent.platform:
        return []
    ids = {str(ent.unique_id)}
    dev = dr.async_get(hass).async_get(ent.device_id) if ent.device_id else None
    for i in dev.identifiers if dev else ():
        ids.update(str(x) for x in i[1:])
    ctl = {x.removeprefix("local_") for x in ids}
    out: list[dict[str, str]] = []

    def add(devs: dict[str, Any]) -> None:
        for d, cmds in devs.items():
            for c, code in cmds.items() if isinstance(cmds, dict) else ():
                o = {"v": f"{d}/{c}", "l": f"{d} · {c}", "d": d, "c": c}
                if isinstance(code, (str, list)) and c != "rf" and o not in out:
                    out.append(o)

    for data in await hass.async_add_executor_job(_code_files, hass.config.path(".storage"), ent.platform, ids):
        if ent.platform == "localtuya":
            # one more level: blaster -> device -> command. Its own first; it can send the others' too
            for c in sorted(data, key=lambda c: c not in ctl):
                if isinstance(data[c], dict):
                    add(data[c])
        else:
            add(data)
    return out[:MAX_OPTS]


# ---- AR Smart IR Builder: devices built from learned buttons (a DSTV, a TV...).
# It keeps them in its config entries and sends a button by device and command name.
BUILDER = "ar_smart_ir_builder"
BUILT = "arir:"  # a built device's id here: "arir:<entry id>|<device key>"


def built(hass: HomeAssistant) -> list[dict[str, Any]]:
    """Every device made in the IR Builder that has learned buttons (not aircons and fans)."""
    out = []
    for entry in hass.config_entries.async_entries(BUILDER):
        devs = entry.data.get("devices", entry.options.get("devices"))
        for key, d in devs.items() if isinstance(devs, dict) else ():
            if not isinstance(d, dict) or not isinstance(d.get("commands"), dict) or d.get("device_type") in ("climate", "fan", "universal_fan"):
                continue
            cmds = sorted(c for c, code in d["commands"].items() if isinstance(code, str) and code)
            if cmds:
                out.append({"id": f"{BUILT}{entry.entry_id}|{key}", "name": d.get("name") or key, "cmds": cmds,
                            "remote": entry.data.get("remote_entity") or entry.options.get("remote_entity")})
    return out


def built_of(hass: HomeAssistant, e: str) -> str:
    """The built device behind one of the IR Builder's own entities."""
    if platform(hass, e) != BUILDER:
        return ""
    st = hass.states.get(e)
    key, entry = (st.attributes.get("device_key"), st.attributes.get("entry_id")) if st else (None, None)
    return f"{BUILT}{entry}|{key}" if key and entry else ""


def nice(c: str) -> str:
    """volume_up, volumeUp, VOLUME_UP -> Volume up. Names written by a person stay as they are."""
    if re.fullmatch(r"[a-z0-9]+(_[a-z0-9]+)*|[A-Z0-9]+(_[A-Z0-9]+)*", c):
        return c.replace("_", " ").lower().capitalize()
    if re.fullmatch(r"[a-z]+([A-Z][a-z0-9]*)+", c):
        return re.sub(r"([A-Z])", r" \1", c).lower().capitalize()
    return c


def _built_opts(devs: list[dict[str, Any]]) -> list[dict[str, str]]:
    return [{"v": f"{b['id']}|{c}", "l": f"{b['name']} · {nice(c)}", "d": b["id"], "c": c, "dl": b["name"], "cl": nice(c), "g": "AR Smart IR Builder"} for b in devs for c in b["cmds"]]


# ---- anything else in Home Assistant a dash button can use. An option's "c" says by
# itself what to do, whichever device it is listed under:
#   button.x / script.x ...          press / run it
#   "mp:<media player>|<action>"     something a media player can do
#   "sir:<media player>|<command>"   a code in a SmartIR-style code set
HA_PRESS = ("button", "input_button", "script", "scene", "switch", "input_boolean")
MP, SIR = "mp:", "sir:"
#: media player action -> (name, the MediaPlayerEntityFeature bits it needs)
MP_ACTIONS: dict[str, tuple[str, int]] = {
    "play_pause": ("Play / pause", 16384 | 1), "stop": ("Stop", 4096), "next": ("Next", 32), "previous": ("Previous", 16),
    "volume_up": ("Volume up", 1024 | 4), "volume_down": ("Volume down", 1024 | 4), "mute": ("Mute", 8),
    "turn_on": ("Turn on", 128), "turn_off": ("Turn off", 256),
}


def code_player(hass: HomeAssistant, e: str) -> Any:
    """A SmartIR-style media player (AR Smart IR, SmartIR and their relatives) with its
    whole code set, or None. Home Assistant only offers its power, volume, channel and
    sources; the set often has the arrows, OK and Menu too, and the entity can send them."""
    comp = hass.data.get("entity_components", {}).get("media_player")
    ent = comp.get_entity(e) if comp is not None else None
    ok = ent is not None and isinstance(getattr(ent, "_commands", None), dict) and callable(getattr(ent, "send_command", None))
    return ent if ok else None


def _is_code(x: Any) -> bool:
    return bool(x) and (isinstance(x, (str, list)) or (isinstance(x, dict) and bool({"code", "codes", "command", "commands", "value", "sequence", "steps"} & set(x))))


def code_set(ent: Any) -> dict[str, tuple[str, Any]]:
    """A SmartIR-style player's commands: {path: (name, code)}."""
    out: dict[str, tuple[str, Any]] = {}
    for k, x in ent._commands.items():  # noqa: SLF001
        if _is_code(x):
            out[str(k)] = (nice(str(k)), x)
        elif isinstance(x, dict):  # "sources"
            for k2, y in x.items():
                if _is_code(y):
                    out[f"{k}/{k2}"] = (nice(str(k2)), y)
    return out


def _code_players(hass: HomeAssistant) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    for st in hass.states.async_all("media_player"):
        e = st.entity_id
        ent = code_player(hass, e)
        for path, (label, _code) in code_set(ent).items() if ent is not None else ():
            out.append({"d": SIR + e, "c": f"{SIR}{e}|{path}", "dl": st.attributes.get("friendly_name") or e, "cl": label, "g": "Pre-built IR codes", "e": e})
    return out


def _player_acts(hass: HomeAssistant, e: str) -> list[tuple[str, str]]:
    st = hass.states.get(e)
    if st is None:
        return []
    try:
        feats = int(st.attributes.get("supported_features") or 0)
    except (TypeError, ValueError):
        feats = 0
    out = [(f"{MP}{e}|{a}", n) for a, (n, bits) in MP_ACTIONS.items() if feats & bits]
    if feats & 2048:
        out += [(f"{MP}{e}|source:{s}", "Source " + s) for s in (st.attributes.get("source_list") or [])[:60] if isinstance(s, str)]
    return out


def _short(labels: list[str], dev: str) -> list[str]:
    """Button names without the device's name or the words they all start with:
    "DSTV Up", "DSTV OK" -> "Up", "OK"."""
    out = [x[len(dev):].strip(" -_:·") or x if dev and x.lower().startswith(dev.lower() + " ") else x for x in labels]
    words = [x.split() for x in out]
    while len(words) > 1 and all(len(w) > 1 for w in words) and len({w[0].lower() for w in words}) == 1:
        words = [w[1:] for w in words]
    return [" ".join(w) for w in words]


def _ha_devices(hass: HomeAssistant) -> list[dict[str, str]]:
    """Every Home Assistant device with buttons, whatever integration made it, and the
    scripts and buttons that belong to no device."""
    reg, devs = er.async_get(hass), dr.async_get(hass)
    groups: dict[str, dict[str, Any]] = {}
    players: dict[str, list[str]] = {}
    for ent in list(reg.entities.values()):
        if ent.disabled_by or ent.hidden_by or ent.entity_category or ent.platform == BUILDER:
            continue
        if ent.domain == "media_player" and ent.device_id:
            players.setdefault(ent.device_id, []).append(ent.entity_id)
            continue
        if ent.domain not in ("button", "switch", "script", "input_button") or (ent.device_class or ent.original_device_class) in ("restart", "update", "identify"):
            continue
        dev = devs.async_get(ent.device_id) if ent.device_id else None
        if dev is not None:
            gid, name = "dev:" + dev.id, dev.name_by_user or dev.name or "Device"
        elif ent.domain == "switch":
            continue
        elif ent.domain in ("script", "input_button"):
            gid, name = "own:" + ent.domain, "My scripts" if ent.domain == "script" else "My buttons"
        else:
            gid, name = "own:" + ent.platform, "Buttons from " + nice(ent.platform)
        st = hass.states.get(ent.entity_id)
        label = ent.name or (st.attributes.get("friendly_name") if st else None) or ent.original_name or ent.entity_id.split(".", 1)[1]
        g = groups.setdefault(gid, {"name": name, "items": [], "btn": False})
        g["items"].append((ent.entity_id, str(label)))
        g["btn"] = g["btn"] or ent.domain != "switch"
    # scripts and helpers written in YAML aren't in the registry
    known = {e for g in groups.values() for e, _l in g["items"]}
    for dom, name in (("script", "My scripts"), ("input_button", "My buttons")):
        for st in hass.states.async_all(dom):
            if st.entity_id not in known and reg.async_get(st.entity_id) is None:
                g = groups.setdefault("own:" + dom, {"name": name, "items": [], "btn": True})
                g["items"].append((st.entity_id, st.attributes.get("friendly_name") or st.entity_id.split(".", 1)[1]))
    out: list[dict[str, str]] = []
    for gid, g in sorted(groups.items(), key=lambda x: (x[0].startswith("own:"), x[1]["name"].lower())):
        if not g["btn"]:
            continue  # only switches: a plug, not a remote
        own = gid.startswith("own:")
        labels = [x[1] for x in g["items"]]
        items = sorted(zip([x[0] for x in g["items"]], labels if own else _short(labels, g["name"])), key=lambda x: x[1].lower())
        first = next(i[0] for i in items if not i[0].startswith("switch."))
        for p in players.get(gid[4:], []) if not own else []:
            items += _player_acts(hass, p)
        out += [{"d": gid, "c": c, "dl": g["name"], "cl": label, "g": "Buttons and scripts" if own else "Devices with buttons", "e": first} for c, label in items]
    return out


async def ir_codes(hass: HomeAssistant, e: str) -> tuple[list[dict[str, str]], str]:
    """Everything the dash's remote buttons can send: the IR Builder's devices, codes
    learned on the remote itself, pre-built code sets, any device with buttons, and what
    the picked media player can do. And the device that's meant when none is chosen."""
    reg = er.async_get(hass)
    mine, all_built = built_of(hass, e), built(hass)
    all_built.sort(key=lambda b: (b["id"] != mine, b["remote"] != e, b["name"].lower()))
    opts = _built_opts(all_built)
    for o in opts:
        entry, key = o["d"][len(BUILT):].split("|", 1)
        o["e"] = reg.async_get_entity_id("media_player", BUILDER, f"{entry}_{key}_media_player") or ""
    own = await learned_codes(hass, e) if e.startswith("remote.") else []
    for o in own:
        o["g"] = "Learned on the remote"
    sets, devs = _code_players(hass), _ha_devices(hass)
    acts: list[dict[str, str]] = []
    if e.startswith("media_player.") and not mine and not any(o["e"] == e for o in sets):
        st = hass.states.get(e)
        acts = [{"d": MP + e, "c": c, "dl": (st.attributes.get("friendly_name") if st else None) or e, "cl": label, "g": "Media player", "e": e} for c, label in _player_acts(hass, e)]
    ids = [b["id"] for b in all_built] or list(dict.fromkeys(c["d"] for c in own))
    ent = reg.async_get(e)
    here = "dev:" + ent.device_id if ent is not None and ent.device_id and any(o["d"] == "dev:" + ent.device_id for o in devs) else ""
    if mine in ids:
        auto = mine
    elif e.startswith("remote."):
        auto = ids[0] if len(ids) == 1 else "" if ids else here
    elif e.startswith("media_player."):
        auto = SIR + e if any(o["e"] == e for o in sets) else here or (MP + e if acts else "")
    else:
        auto = ""
    return opts + own + sets + acts + devs, auto


async def options(hass: HomeAssistant, e: str, kind: str) -> dict[str, Any]:
    """{"opts": [{"v", "l", "via"?}], "note": str, "live": bool} for one step."""
    st = hass.states.get(e)
    attrs = st.attributes if st is not None else {}
    d = e.split(".", 1)[0]
    plat = platform(hass, e)
    name = (attrs.get("friendly_name") if st else None) or e

    if kind == "ir":
        codes, auto = await ir_codes(hass, e)
        return {"opts": codes, "auto": auto, "note": "", "live": True}

    mine = built_of(hass, e)
    if mine and kind == "cmd":
        return {"opts": _built_opts([b for b in built(hass) if b["id"] == mine]), "note": "Buttons learned in AR Smart IR Builder", "live": True}
    if kind == "cmd" and d == "media_player" and code_player(hass, e) is not None:
        return {"opts": [{"v": o["c"], "l": o["cl"]} for o in _code_players(hass) if o["e"] == e][:MAX_OPTS], "note": "Codes in " + name + "'s code set", "live": True}

    codes = await learned_codes(hass, e) if d == "remote" and plat not in REMOTE_KEYS else []
    if d == "remote":
        codes = _built_opts([b for b in built(hass) if b["remote"] == e]) + codes
    if codes or learns(hass, e):
        # every step type: an input or app on an IR TV is one of its learned codes
        return {"opts": codes, "note": "Codes learned on " + name if codes else "No learned codes found for " + name + ": learn them first, or type one.", "live": True}

    if kind == "cmd":
        if d == "media_player" and plat == "androidtv":
            return {"opts": [{"v": v, "l": l} for v, l in ADB_CMDS], "note": "Android keys, sent over ADB", "live": True}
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
