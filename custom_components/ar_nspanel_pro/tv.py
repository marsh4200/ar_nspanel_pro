"""Is the TV on? What the Watch page knows about a room's TV.

IR only sends: a blaster can't say whether the TV heard it, or whether someone used the
TV's own remote. So each room has one thing that *can* say (``tvSense`` in the room):

- picked in Setup: the TV itself, a smart plug's power sensor, a binary sensor, a switch;
- else worked out: the "check first" device the room's steps already use, or the only
  smart TV the room's sources use. ``"none"`` switches that off.

With it, an IR power button is only sent when the TV needs it (most are toggles: sent
at the wrong moment they switch the TV off), and the dash notices the TV being switched
off by hand. Without it the dash goes by what it last did itself.

The TV itself is set up once per room: ``tvPower`` (the button that switches it on, with what
switches it off), ``tvSense``, ``tvWarm`` (seconds it needs before it takes an input),
``tvWatts``, ``tvOffline`` (false: a smart TV that drops offline isn't taken to be off) and
``tvDiscrete`` (it has separate On and Off codes, so sending one twice does no harm). Every
source then switches the TV on with that button. A TV with an IR power button is never
switched on or off over the network: its media player is only watched, and picks inputs.

A source's power buttons are the TV's, or another device's (decoder, amp). The TV's
follow the TV. Another device's is sent once, when the dash hasn't switched it on yet.
``"tv": true / false`` on a step says which; otherwise it's worked out from its name.
A media player made by an IR integration (AR Smart IR, its Builder, SmartIR) is a power
button too: its on / off is only what was last sent, so it is never believed, unless it was
given a power sensor of its own: then that sensor is used.

The same file is in AR 4C Dash. Its card has these rules as well, for Setup.
"""

from __future__ import annotations

import re
from typing import Any

from homeassistant.util import dt as dt_util

from . import step_options

OFF_STATES = ("off", "standby", "unavailable", "unknown")
#: a smart plug's power reading counts as "TV on" above this many watts
ON_WATTS = 15
#: a plug that reports in kW
UNITS = {"kW": 1000, "mW": 0.001}
#: many smart TVs drop offline when they're off. One that has been offline this long counts
#: as off (shorter: Home Assistant or the network is just restarting)
OFFLINE_HOLD = 60.0
BUTTONS = ("button", "input_button")
#: media players that only send IR: their on / off is a guess
IR_PLATFORMS = ("ar_smart_ir", "ar_smart_ir_builder", "smartir")
#: streaming boxes call themselves a TV; the screen can be off while they're on
BOX_PLATFORMS = ("androidtv", "androidtv_remote", "apple_tv", "cast")

TV_WORDS = frozenset("tv tvs telly television screen display projector".split())
NOT_TV = frozenset("dstv appletv androidtv firetv googletv iptv catv cctv".split())
BOX_WORDS = NOT_TV | frozenset(
    "explora decoder openview amp amplifier receiver avr soundbar matrix splitter switcher box apple android fire firestick chromecast roku "
    "xbox playstation ps4 ps5 bluray dvd pc sonos denon yamaha marantz onkyo speaker speakers stb nvr dvr hifi subwoofer cable satellite sky".split()
)
POWER_WORDS = frozenset("pwr onoff standby on off".split())
INPUT_WORDS = re.compile(r"(hdmi|input|source|aux|optical|av)\d*")


def ent(x: Any) -> str | None:
    return x if isinstance(x, str) and "." in x else None


def dom(e: str | None) -> str:
    return e.split(".", 1)[0] if e else ""


# ---- which device says whether the TV is on ----------------------------------------------


def ir_player(hass: Any, e: Any) -> bool:
    """A media player that only sends IR."""
    if dom(ent(e)) != "media_player":
        return False
    st = hass.states.get(e)
    a = st.attributes if st else {}
    return "stored_commands" in a or "commands_encoding" in a or step_options.platform(hass, e) in IR_PLATFORMS


def power_sensor(hass: Any, e: str) -> str | None:
    """The power sensor an IR media player was given in AR Smart IR / SmartIR."""
    return ent(getattr(step_options.code_player(hass, e), "_power_sensor", None))


def is_on(hass: Any, e: str, watts: float = ON_WATTS, offline: bool = False) -> bool | None:
    """Is it on? None: it can't say (offline, not there, or it only sends IR).
    offline: a media player that has been offline for a while is off."""
    if ir_player(hass, e):
        e = power_sensor(hass, e) or ""
    cur = hass.states.get(e)
    if offline and cur is not None and cur.state == "unavailable" and dom(e) == "media_player":
        return False if (dt_util.utcnow() - cur.last_changed).total_seconds() >= OFFLINE_HOLD else None
    if cur is None or cur.state in ("unavailable", "unknown", ""):
        return None
    if dom(e) == "sensor":
        try:
            return float(cur.state) * UNITS.get(str(cur.attributes.get("unit_of_measurement")), 1) > watts
        except ValueError:
            return cur.state.lower() not in ("off", "standby", "idle")
    return cur.state not in OFF_STATES


def reading(hass: Any, room: dict[str, Any], e: str | None) -> bool | None:
    """What the room's TV sensor says now, with the room's own settings."""
    if not e:
        return None
    watts = room.get("tvWatts")
    return is_on(hass, e, watts if isinstance(watts, (int, float)) else ON_WATTS, room.get("tvOffline") is not False)


def _is_tv(hass: Any, e: str) -> bool:
    """A media player that is a screen and knows it's on: not a streaming box, not IR."""
    if ir_player(hass, e):
        return False
    st = hass.states.get(e)
    cls, plat = (st.attributes.get("device_class") if st else None), ""
    try:
        from homeassistant.helpers import entity_registry as er

        reg = er.async_get(hass).async_get(e)
        if reg:
            cls, plat = cls or reg.device_class or reg.original_device_class, reg.platform
    except Exception:  # noqa: BLE001
        pass
    return cls == "tv" and plat not in BOX_PLATFORMS


def sense(hass: Any, room: Any) -> tuple[str | None, str]:
    """(entity that says whether the room's TV is on, how it was found: set, chk, auto, none or "")."""
    if not isinstance(room, dict):
        return None, ""
    pick = room.get("tvSense")
    if pick == "none":
        return None, "none"
    if ent(pick):
        if ir_player(hass, pick):
            pick = power_sensor(hass, pick)  # the player itself can't say
        return pick, "set" if pick else ""
    chks: list[str] = []
    tvs: list[str] = []

    def add(lst: list[str], e: Any) -> None:
        if ent(e) and e not in lst:
            lst.append(e)

    for src in room.get("sources") or []:
        if not isinstance(src, dict):
            continue
        for st in src.get("steps") or []:
            if not isinstance(st, dict):
                continue
            if st.get("tv") is not False and not words(hass, st) & BOX_WORDS:
                add(chks, st.get("chk"))
            if st.get("t") in ("on", "input", "source", "app") and dom(ent(st.get("e"))) == "media_player":
                ps = power_sensor(hass, st["e"]) if ir_player(hass, st["e"]) and not words(hass, {"e": st["e"]}) & BOX_WORDS else None
                add(chks if ps else tvs, ps or st["e"])  # an IR TV with its own power sensor
        add(tvs, src.get("player"))
    if len(chks) == 1:
        return chks[0], "chk"
    for e in room.get("watch") or []:
        if dom(ent(e)) == "media_player":
            add(tvs, e)
    tvs = [e for e in tvs if _is_tv(hass, e)]
    return (tvs[0], "auto") if len(tvs) == 1 else (None, "")


# ---- which power button is the TV's ----------------------------------------------------------


def words(hass: Any, st: dict[str, Any]) -> set[str]:
    """The words a step's button goes by: its name, its learned device and command."""
    return set(_flat(hass, st).split())


def _flat(hass: Any, st: dict[str, Any]) -> str:
    v, e = st.get("v"), ent(st.get("e"))
    v = v if isinstance(v, str) and not v.startswith("b64:") else ""
    if v.startswith(step_options.BUILT) and "|" in v:
        v = v.split("|", 1)[1]  # without the builder's own id
    parts = [str(st.get("label") or ""), v]
    ir = ir_player(hass, e)
    if dom(e) in BUTTONS or ir:
        cur = hass.states.get(e)
        a = cur.attributes if cur else {}
        parts += [str(a.get("friendly_name") or ""), e.split(".", 1)[1]]
        if ir:
            parts += [str(a.get("profile_type") or ""), str(a.get("device_class") or "")]
    return re.sub(r"[^a-z0-9]+", " ", re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", " ".join(parts)).lower())


def _powery(w: set[str]) -> bool:
    return any(x.startswith("power") or x in POWER_WORDS for x in w)


def _named_tv(w: set[str]) -> bool:
    return any(x in TV_WORDS or (x.endswith("tv") and x not in NOT_TV) for x in w)


def power_btn(hass: Any, st: dict[str, Any]) -> bool:
    """A step that presses a power button (IR, RF or a button entity)."""
    t, d = st.get("t"), dom(ent(st.get("e")))
    if t == "on":
        return d in BUTTONS or (d == "remote" and isinstance(st.get("v"), str) and bool(st["v"])) or ir_player(hass, st.get("e"))
    return t in ("press", "cmd") and _powery(words(hass, st))


def start_pow(hass: Any, st: dict[str, Any]) -> bool:
    """A starting step only sent from TV off, unless its switches say otherwise: a power
    button, or a "Press button" step that isn't clearly an input."""
    if st.get("t") == "press":
        w = words(hass, st)
        return _powery(w) or not any(INPUT_WORDS.fullmatch(x) for x in w)
    return st.get("t") == "on" and power_btn(hass, st)


def roles(hass: Any, src: dict[str, Any], lst: list[dict[str, Any]], sen: str | None) -> dict[int, str]:
    """Whose power button each step in the list is: {step number: "tv" or "box"}.
    Not in it: not a power button, or it can't be told (the "Send on" switches decide)."""
    out: dict[int, str] = {}
    rest: list[int] = []
    for i, st in enumerate(lst):
        if not power_btn(hass, st):
            continue
        w = words(hass, st)
        if isinstance(st.get("tv"), bool):
            out[i] = "tv" if st["tv"] else "box"
        elif sen and st.get("chk") == sen:
            out[i] = "tv"
        elif ent(st.get("chk")) or w & BOX_WORDS:
            out[i] = "box"
        elif _named_tv(w):
            out[i] = "tv"
        else:
            rest.append(i)
    # the TV is switched on over the network: no IR button is needed for it
    direct = bool(sen) and any(st.get("t") == "on" and st.get("e") == sen for st in src.get("steps") or [] if isinstance(st, dict))
    if rest and (direct or "tv" in out.values()):
        out.update({i: "box" for i in rest})
    elif len(rest) == 1:
        out[rest[0]] = "tv"
    else:
        out.update({i: "box" for i in rest if ir_player(hass, lst[i].get("e"))})
    return out


def screens(hass: Any, room: dict[str, Any], sen: str | None) -> set[str]:
    """The room's smart TV(s) in Home Assistant: media players that are the TV itself."""
    out = {sen} if sen and dom(sen) == "media_player" else set()
    for src in room.get("sources") or []:
        for e in [st.get("e") for st in src.get("steps") or [] if isinstance(st, dict)] + [src.get("player"), src.get("volume")]:
            if dom(ent(e)) == "media_player" and _is_tv(hass, e):
                out.add(e)
    return out


def _own(hass: Any, src: dict[str, Any]) -> list[dict[str, Any]]:
    """A source's own starting steps. An input on an IR media player that no step switches on
    gets its Turn on step here, so that one is sent (or not) by the same rules."""
    out: list[dict[str, Any]] = []
    on: set[Any] = set()
    for st in src.get("steps") or []:
        if not isinstance(st, dict) or not isinstance(st.get("t"), str) or st["t"].startswith("_"):
            continue
        e = st.get("e")
        if st["t"] in ("input", "source", "app") and e not in on and ir_player(hass, e):
            out.append({"t": "on", "e": e})
            on.add(e)
        if st["t"] == "on":
            on.add(e)
        out.append(st)
    return out


def _as_power(st: dict[str, Any]) -> dict[str, Any]:
    return {**{k: st[k] for k in ("e", "v", "label", "offE", "offV", "keepOn") if st.get(k)}, "t": "on", "tv": True}


def _off_too(hass: Any, src: dict[str, Any], st: dict[str, Any]) -> dict[str, Any]:
    """TV off has to switch the TV off: with no off button chosen it's the same button, unless
    Setup says it stays on (keepOn) or the source has leaving steps of its own for it."""
    if st.get("offE") or st.get("offV") or st.get("keepOn") or src.get("exit") or ir_player(hass, st.get("e")):
        return st
    if dom(st.get("e")) in BUTTONS:
        return {**st, "offE": st["e"]}
    return {**st, "offV": st["v"]} if dom(st.get("e")) == "remote" and st.get("v") else st


def room_power(hass: Any, room: dict[str, Any], sen: str | None) -> tuple[dict[str, Any] | None, bool]:
    """(the step that switches the room's TV on by its button, was it set for the room).
    Not set: the one its sources use, when they all use the same."""
    p = room.get("tvPower")
    if isinstance(p, dict) and power_btn(hass, {**p, "t": "on"}):
        return _as_power(p), True
    found: dict[str, dict[str, Any]] = {}
    for src in room.get("sources") or []:
        own = _own(hass, src)
        for i, r in roles(hass, src, own, sen).items():
            if r == "tv" and own[i]["t"] == "on" and "projector" not in words(hass, own[i]):
                k = pid(own[i])
                if k not in found or not (found[k].get("offE") or found[k].get("offV")):
                    found[k] = _as_power(own[i])
    return (next(iter(found.values())), False) if len(found) == 1 else (None, False)


def starts(hass: Any, room: dict[str, Any], src: dict[str, Any], sen: str | None) -> list[dict[str, Any]]:
    """Everything a source does when it's picked: its own steps, with the TV switched on by
    the room's button, once, and never over the network as well."""
    own = _own(hass, src)
    who = roles(hass, src, own, sen)
    mine = [i for i, r in who.items() if r == "tv"]
    power, fixed = room_power(hass, room, sen)
    tvs = screens(hass, room, sen)
    if any("projector" in words(hass, own[i]) for i in mine) or src.get("noTv"):
        power = None  # it's on the other screen, or needs none
    elif power and not fixed:
        # found, not set: only for a source that has none of its own and clearly uses the TV
        uses = any(st["t"] in ("input", "source", "app") and i not in who and (st.get("e") in tvs or (dom(ent(st.get("e"))) in ("remote", *BUTTONS) and _named_tv(words(hass, st)))) for i, st in enumerate(own))
        if mine or not uses:
            power = None
    if power:
        power = _off_too(hass, src, power)
    if not power and not mine:
        return own
    # the TV has a power button: its media player isn't switched on over the network too
    drop = {i for i, st in enumerate(own) if st["t"] == "on" and st.get("e") in tvs}
    if power:
        drop |= set(mine)
    at = min(drop, default=0)
    out: list[dict[str, Any]] = []
    for i, st in enumerate(own):
        if power and i == at:
            out.append(power)
        if i not in drop:
            out.append(_off_too(hass, src, st) if i in mine else st)
    return out or ([power] if power else [])


def for_tv(hass: Any, st: dict[str, Any], role: str | None, tvs: set[str]) -> bool:
    """A step the TV has to be up and running for."""
    if role or st.get("t") not in ("input", "source", "app", "press", "cmd", "vol"):
        return False
    e = ent(st.get("e"))
    if dom(e) == "media_player" and not ir_player(hass, e):
        return e in tvs
    return st["t"] != "vol" and not words(hass, st) & BOX_WORDS


def numbered(hass: Any, st: dict[str, Any]) -> bool:
    """An IR input button that goes straight to one input ("HDMI 1", not "Source"): safe to repeat."""
    e = ent(st.get("e"))
    return dom(e) in ("remote", *BUTTONS) and bool(re.search(r" (hdmi|input|av) ?\d ", " " + " ".join(re.findall(r"[a-z]+|\d+", _flat(hass, st))) + " "))


def pid(st: dict[str, Any]) -> str:
    """A power button, whichever source uses it."""
    return f"{st.get('e')}|{st.get('v') or ''}"


def verdict(hass: Any, st: dict[str, Any], role: str | None, on: bool | None, when: str, sent: bool, safe: bool = False) -> tuple[bool, str]:
    """Is this starting step sent now, and why (not)?

    on: is the TV on (None: can't say). when: "tv" (from TV off) or "sw" (changing source).
    sent: the dash already switched this device on, and hasn't switched it off since.
    safe: the TV has separate On and Off codes."""
    if ent(st.get("chk")) and (start_pow(hass, st) or dom(ent(st.get("e"))) in BUTTONS):
        c = is_on(hass, st["chk"])
        if c is not None:
            return not c, "chk"
    if role == "tv" and on is not None:
        return not on, "tv"
    if role == "box" and sent and when == "tv":
        return False, "box"
    w = st.get("when")
    if isinstance(w, dict) and isinstance(w.get(when), bool):
        return w[when], "when"
    if role == "tv" and safe:
        return True, "sent"
    if role:
        return not sent, "box" if role == "box" else "sent"
    return when == "tv" or not start_pow(hass, st), "when"
