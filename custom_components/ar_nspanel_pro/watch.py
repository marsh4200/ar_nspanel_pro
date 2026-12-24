"""Watch sources: the engine (the same one as in AR 4C Dash; keep the two files the same).

The same as AR NSPanel Pro's Residence Watch (and the same source format, so a
panel's sources can be copied over): each room has ``sources``::

    {"id": "netflix", "name": "Netflix", "logo": {"src": "lib:netflix"},
     "steps": [{"t": "on", "e": "media_player.lounge_tv"},
               {"t": "input", "e": "media_player.lounge_tv", "v": "HDMI 1"},
               {"t": "app", "e": "media_player.apple_tv", "v": "Netflix"},
               {"t": "wait", "s": 3}, ...],
     "remote": {"e": "remote.apple_tv", "kind": "appletv"},
     "player": "media_player.apple_tv", "volume": "media_player.denon"}

Tapping a source on a phone runs its steps here, one after the other, for real
(each call is waited for), and every phone with the dash open sees each step
tick off. A step that is already done is skipped. Power works like Control4 /
Savant: each source's ``power`` ({device: {"tv": bool, "sw": bool}}, both true
unless set; a room's older ``watchPower`` still counts) says what TV off switches off, and what changing to a source that
doesn't use it switches off (untick: it stays on, its playback stopped). Each
source's ``exit`` steps run when it is left. Phones send a room number and a source id, never
entities or services.

Whether the TV is really on comes from tv.py: power buttons are only sent when they're
needed, and a TV switched off with its own remote ends the room's session here too.
What's on is kept over a restart.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from typing import Any

from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.dispatcher import async_dispatcher_connect, async_dispatcher_send
from homeassistant.helpers.event import async_call_later, async_track_state_change_event
from homeassistant.helpers.start import async_at_started
from homeassistant.helpers.storage import Store

from . import step_options, tv, watch_host as pro_sync
from .const import DOMAIN
from .tv import OFF_STATES

_LOGGER = logging.getLogger(__name__)
_DATA = f"{DOMAIN}_watch"
SIGNAL_WATCH = f"{DOMAIN}_watch_changed"
STEP_TYPES = ("on", "press", "input", "source", "app", "scene", "wait", "cmd", "action", "vol")
VOL_MODES = ("set", "up", "down", "mute", "unmute")
STEP_TIMEOUT = 20.0
#: after switching a TV / box on, wait up to this long for it to report "on"
#: before the next step (inputs can't be changed on a TV that is still booting)
BOOT_WAIT = 10.0
MAX_WAIT_STEP = 30.0
#: the TV must stay off this long before the room counts as off (sets blink off while
#: they start or change input, and a plug's reading dips)
OFF_HOLD = 8.0
#: after the TV's power button is sent, its sensor gets this long to show it (plugs and smart
#: TVs report late). Until then the button counts as heard, so it's never sent twice in a row.
#: Once the dash has seen how fast this TV's sensor is, it uses that instead.
SETTLE = 45.0
SETTLE_MIN = 25.0
#: a smart TV is often only looked at every 30 seconds
SETTLE_TV = 35.0
#: while waiting for the TV's sensor, Home Assistant is asked to read it again this often
ASK_EVERY = 3.0
#: nobody waits for a sensor: this long at most to read it again, and to see whether a button
#: sent just before was heard. Then the dash acts, and puts it right afterwards if it has to
ASK_WAIT = 1.0
CHECK_MAX = 2.0
#: a TV needs a moment between two presses of its power button
TV_REST = 3.0
#: "The TV didn't switch on" tapped again this soon is a double tap
DOUBLE_TAP = 8.0
#: seconds a TV needs after its power button before it takes an input (tvWarm in the room)
TV_WARM = 6.0
#: how long an input waits for a smart TV that isn't back in Home Assistant yet
TV_READY = 30.0
#: tries more for a TV whose sensor shows it didn't hear its power button
TV_TRIES = 3
#: an "HDMI 1" sent by IR to a TV that has only just started is sent once more after this long
INPUT_AGAIN = 2.0

#: remote keys per remote type (remote.send_command)
KEYS: dict[str, dict[str, str]] = {
    "appletv": {"up": "up", "down": "down", "left": "left", "right": "right", "ok": "select", "back": "menu", "home": "home", "menu": "top_menu", "rew": "skip_backward", "ff": "skip_forward", "play": "play_pause"},
    "androidtv": {"up": "DPAD_UP", "down": "DPAD_DOWN", "left": "DPAD_LEFT", "right": "DPAD_RIGHT", "ok": "DPAD_CENTER", "back": "BACK", "home": "HOME", "menu": "MENU", "rew": "MEDIA_REWIND", "ff": "MEDIA_FAST_FORWARD", "play": "MEDIA_PLAY_PAUSE"},
    "roku": {"up": "up", "down": "down", "left": "left", "right": "right", "ok": "select", "back": "back", "home": "home", "menu": "info", "rew": "reverse", "ff": "forward", "play": "play"},
    "ir": {"up": "up", "down": "down", "left": "left", "right": "right", "ok": "ok", "back": "back", "home": "home", "menu": "menu", "rew": "rewind", "ff": "fast_forward", "play": "play_pause", "vup": "volume_up", "vdn": "volume_down", "mute": "mute"},
}

#: the volume buttons of an IR / RF device (VOL_KEYS in the dash)
VOL_KEYS = ("vup", "vdn", "mute")

#: the remote's own integration decides its key names (a remote picked with the
#: type left on the Apple TV default must still get Android keys, etc.)
REMOTE_PLATFORM_KIND: dict[str, str] = {"androidtv_remote": "androidtv", "apple_tv": "appletv", "roku": "roku"}

#: what a key is called on the phone, for "no code chosen"
KEY_NAMES: dict[str, str] = {"up": "Up", "down": "Down", "left": "Left", "right": "Right", "ok": "OK", "back": "Back", "home": "Home", "menu": "Menu", "rew": "Rewind", "ff": "Fast forward", "play": "Play / pause", "vup": "Volume up", "vdn": "Volume down", "mute": "Mute"}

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


def _ent(x: Any) -> str | None:
    return x if isinstance(x, str) and "." in x else None


def _dom(e: str | None) -> str:
    return e.split(".", 1)[0] if e else ""


async def _send(hass: Any, e: str, v: str) -> None:
    """A command picked for a device: ADB shell command for an ADB media player,
    device/command for a learned IR code, otherwise remote.send_command."""
    if v.startswith(step_options.BUILT) and v.count("|") >= 2:
        dev, cmd = v.rsplit("|", 1)
        await _built_send(hass, dev, cmd)
        return
    if v.startswith((step_options.MP, step_options.SIR)):
        await _direct_send(hass, v)
        return
    if _dom(e) == "media_player":
        await _call(hass, "androidtv", "adb_command", {"entity_id": e, "command": v})
        return
    if "/" in v:
        hit = next((c for c in await step_options.learned_codes(hass, e) if c["v"] == v), None)
        if hit:
            await _code_send(hass, e, hit["c"], hit["d"])
            return
        if _platform(hass, e) == "broadlink" and not v.startswith("b64:"):
            dev, cmd = v.split("/", 1)
            await _code_send(hass, e, cmd, dev)
            return
    await _code_send(hass, e, v)


async def _built_send(hass: Any, dev: str, cmd: str) -> None:
    """A button of a device made in AR Smart IR Builder. The builder sends it itself,
    with its own repeats, over whichever blaster it was learned on."""
    if not hass.services.has_service(step_options.BUILDER, "test_command"):
        raise ValueError("AR Smart IR Builder isn't running in Home Assistant")
    b = next((x for x in step_options.built(hass) if x["id"] == dev), None)
    if b is None:
        raise ValueError("That device isn't in AR Smart IR Builder any more. Choose it again in Setup.")
    if b["remote"]:
        await _blaster_ready(hass, b["remote"])
    entry, key = dev[len(step_options.BUILT):].split("|", 1)
    await _call(hass, step_options.BUILDER, "test_command", {"entry_id": entry, "device_key": key, "command_name": cmd})


async def _blaster_ready(hass: Any, e: str) -> None:
    """Home Assistant silently drops a learned code while the blaster's remote entity
    is off or offline, so it is switched on first, or we say why."""
    st = hass.states.get(e)
    if st is None or st.state == "unavailable":
        raise ValueError(_name(hass, e) + " is offline in Home Assistant")
    if st.state == "off":
        await _call(hass, "remote", "turn_on", {"entity_id": e})


async def _code_send(hass: Any, e: str, cmd: str, dev: str | None = None) -> None:
    """remote.send_command, once the blaster is ready."""
    if step_options.learns(hass, e):
        await _blaster_ready(hass, e)
    data = {"entity_id": e, "command": cmd}
    if dev:
        data["device"] = dev
    await _call(hass, "remote", "send_command", data)


#: the usual names of each key's learned code (the same list as IR_KEYS in the dash)
IR_NAMES: dict[str, tuple[str, ...]] = {
    "up": ("up",), "down": ("down",), "left": ("left",), "right": ("right",),
    "ok": ("ok", "enter", "select", "okenter", "enterok", "okselect", "selectok", "center", "centre", "confirm"),
    "back": ("back", "return", "goback"), "home": ("home", "smarthub"), "menu": ("menu", "mainmenu"),
    "rew": ("rewind", "rew", "fastrewind", "reverse", "skipback", "skipbackward", "previous"), "play": ("playpause", "pauseplay", "play"),
    "ff": ("fastforward", "ff", "forward", "fwd", "fastfwd", "skipforward", "next"),
    "vup": ("volumeup", "volup", "volumeplus"), "vdn": ("volumedown", "voldown", "voldn", "volumeminus"), "mute": ("mute", "volumemute"),
}


def _ir_match(cmds: list[tuple[str, str]], k: str) -> str | None:
    """The command that goes with a key, by its name (irMatch in the dash).
    cmds: (command, name)."""

    def flat(x: str) -> str:
        return re.sub(r"[^a-z0-9]", "", x.lower())

    def bare(x: str) -> str:
        x = re.sub(r"^(key|btn|button|cursor|arrow|dpad|nav)+(?=.)", "", flat(x))
        return re.sub(r"(.)(key|btn|button|arrow)$", r"\1", x)

    for f in (flat, bare):
        for n in IR_NAMES[k]:
            for c, name in cmds:
                if f(name) == n:
                    return c
    return None


def _ir_volume(hass: Any, src: dict[str, Any]) -> dict[str, Any] | None:
    """The IR device that does this source's volume, or None for the normal volume
    commands (volBy and volRem in the dash). Chosen in Setup; else IR when the
    remote is IR and no player / volume device picked can change its volume."""
    rem = src.get("remote") if isinstance(src.get("remote"), dict) else {}
    re_ = _ent(rem.get("e"))
    by = src.get("volBy")
    if not by:
        d = _ent(src.get("volume")) or _ent(src.get("player"))
        st = hass.states.get(d) if d else None
        try:
            can = bool(int(st.attributes.get("supported_features") or 0) & (4 | 1024)) if st else False
        except (TypeError, ValueError):
            can = False
        plat = _platform(hass, re_) if re_ else ""
        ir = bool(re_) and (
            rem.get("kind") == "ir"
            or plat == step_options.BUILDER
            or (_dom(re_) == "remote" and step_options.learns(hass, re_))
            or (_dom(re_) == "media_player" and plat != "androidtv")
            or _dom(re_) not in ("remote", "media_player")
        )
        by = "ir" if ir and not can else "device"
    if by != "ir":
        return None
    if isinstance(src.get("volir"), dict) and _ent(src["volir"].get("e")):
        return src["volir"]
    own = "manual." + re.sub(r"[^a-z0-9_]", "_", str(src.get("id")).lower())
    return {**{k: rem[k] for k in ("dev", "name") if rem.get(k)}, "e": re_ or own, "kind": "ir"}


async def _vol_key(hass: Any, vol: dict[str, Any], k: str) -> None:
    keys = vol.get("keys") if isinstance(vol.get("keys"), dict) else {}
    if _direct(hass, keys.get(k)):
        await _direct_send(hass, keys[k])
        return
    await _ir_key(hass, vol["e"], vol, k)


def _direct(hass: Any, cmd: Any) -> bool:
    """A command that says by itself what to do: a button, a script, a media player's action."""
    if not isinstance(cmd, str):
        return False
    if cmd.startswith((step_options.MP, step_options.SIR)):
        return True
    return bool(re.fullmatch(r"(%s)\.[a-z0-9_]+" % "|".join(step_options.HA_PRESS), cmd))


async def _direct_send(hass: Any, cmd: str) -> None:
    if cmd.startswith((step_options.MP, step_options.SIR)):
        e, act = cmd.split(":", 1)[1].split("|", 1)
    else:
        e, act = cmd, ""
    st = hass.states.get(e)
    if st is None:
        raise ValueError(_name(hass, e) + " isn't in Home Assistant any more. Pick another button in Setup.")
    if st.state == "unavailable":
        raise ValueError(_name(hass, e) + " is offline in Home Assistant")
    if cmd.startswith(step_options.SIR):
        ent = step_options.code_player(hass, e)
        hit = step_options.code_set(ent).get(act) if ent is not None else None
        if hit is None:
            raise ValueError(_name(hass, e) + " has no code for that any more. Pick another in Setup.")
        blaster = getattr(ent, "_controller_data", None)
        if isinstance(blaster, str) and blaster.startswith("remote.") and hass.states.get(blaster) is not None:
            await _blaster_ready(hass, blaster)
        await asyncio.wait_for(ent.send_command(hit[1]), STEP_TIMEOUT)
    elif cmd.startswith(step_options.MP):
        data: dict[str, Any] = {"entity_id": e}
        if act.startswith("source:"):
            await _call(hass, "media_player", "select_source", {**data, "source": act[7:]})
        elif act == "mute":
            await _call(hass, "media_player", "volume_mute", {**data, "is_volume_muted": not bool(st.attributes.get("is_volume_muted"))})
        elif act in step_options.MP_ACTIONS:
            svc = {"play_pause": "media_play_pause", "stop": "media_stop", "next": "media_next_track", "previous": "media_previous_track"}.get(act, act)
            await _call(hass, "media_player", svc, data)
    elif _dom(e) in ("button", "input_button"):
        await _press(hass, e)
    elif _dom(e) in ("script", "scene"):
        await _call(hass, _dom(e), "turn_on", {"entity_id": e})
    else:
        await _call(hass, "homeassistant", "toggle", {"entity_id": e})


async def _ir_key(hass: Any, e: str, rem: dict[str, Any], k: Any) -> None:
    """A button on the Watch page's remote. Learned codes are kept per learned device,
    so the device ("dev") goes with the command chosen for the button. What wasn't
    chosen in Setup is worked out: the picked / only device, the command by its name."""
    if k not in KEY_NAMES:
        return
    keys = rem.get("keys") if isinstance(rem.get("keys"), dict) else {}
    cmd, dev = keys.get(k), rem.get("dev")
    if isinstance(cmd, str) and cmd.startswith("b64:"):
        await _code_send(hass, e, cmd)
        return
    if not dev or not cmd:
        # a held arrow repeats a few times a second: the lists are read once, then kept a moment
        seen = hass.data.setdefault(f"{DOMAIN}_ir_codes", {})
        if e not in seen or time.monotonic() - seen[e][0] > 10:
            seen[e] = (time.monotonic(), await step_options.ir_codes(hass, e))
        codes, auto = seen[e][1]
        own = any(c["g"] == "Learned on the remote" for c in codes)
        dev = dev or auto
        cmd = cmd or _ir_match([(c["c"], c.get("cl") or c["c"]) for c in codes if c["d"] == dev], k)
        if not dev:
            if _dom(e) != "remote":
                raise ValueError(f"Nothing chosen for {KEY_NAMES[k]}. Pick it in Setup › Watch sources › Remote")
            if own or (codes and any(c["g"] == "AR Smart IR Builder" for c in codes)):
                raise ValueError("Choose the learned device in Setup › Watch sources › Remote")
            if not cmd:
                if step_options.learns(hass, e):
                    raise ValueError("No learned codes found for " + _name(hass, e) + ". Choose what each button does in Setup › Watch sources › Remote")
                cmd = KEYS["ir"][k]  # an IR remote with fixed names: up, down, ok...
    if not cmd:
        raise ValueError(f"No code chosen for {KEY_NAMES[k]}. Pick one in Setup.")
    if _direct(hass, cmd):
        await _direct_send(hass, cmd)
        return
    if dev and dev.startswith(step_options.BUILT):
        await _built_send(hass, dev, cmd)
        return
    if _dom(e) != "remote":
        raise ValueError(f"Nothing chosen for {KEY_NAMES[k]}. Pick it in Setup › Watch sources › Remote")
    await _code_send(hass, e, cmd, dev)


async def _press(hass: Any, e: str) -> None:
    """button.* and input_button.* are pressed, never turned on / off."""
    await _call(hass, "input_button" if _dom(e) == "input_button" else "button", "press", {"entity_id": e})


def _name(hass: Any, e: str | None) -> str:
    if not e:
        return ""
    st = hass.states.get(e)
    return (st.attributes.get("friendly_name") if st else None) or e.split(".", 1)[-1].replace("_", " ").title()


def _ir_name(st: dict[str, Any]) -> tuple[str, str]:
    """A learned button's (device, command): "TV/Power" -> TV, Power (irName in the dash)."""
    v, label = st.get("v"), str(st.get("label") or "")
    v = v if isinstance(v, str) and not v.startswith("b64:") else ""
    if " · " in label:
        d, c = label.split(" · ", 1)
        return d, c.replace(" · ", " ")
    if v.startswith(step_options.BUILT):
        return "", v.rsplit("|", 1)[-1]
    if v.find("/") > 0:
        d, c = v.split("/", 1)
        return d, c
    return "", label or v


def step_label(hass: Any, st: dict[str, Any]) -> list[str]:
    """[what, on what] for the panel's checklist."""
    t, e, v = st.get("t"), _ent(st.get("e")), st.get("v")
    n = _name(hass, e)
    if t == "_off":
        d = _ir_name(st)[0] if st.get("how") == "cmd" else ""
        return ["Turning off " + (d or _name(hass, _ent(st.get("dev")) or e)), ""]
    if t == "_stop":
        return ["Stopping " + n, ""]
    if _dom(e) == "remote" and isinstance(v, str) and v and t in ("on", "input", "source", "app", "cmd"):
        # through an IR remote: say what it does, not which blaster sends it
        d, c = _ir_name(st)
        if t == "on":
            return ["Turning on " + d if d else "Sending " + c, ""]
        if t == "cmd":
            return ["Sending " + (f"{d} {c}" if d else c), ""]
        return [("Opening " if t == "app" else "Switching to ") + c, d]
    if t == "on":
        return ["Turning on " + n, ""] if _dom(e) not in ("button", "input_button") else ["Pressing " + n, ""]
    if t == "press":
        return ["Pressing " + n, ""]
    if t == "off":
        return ["Turning off " + n, ""]
    if t == "input":
        return ["Switching to " + str(st.get("label") or v or n or "?"), n if v else ""]
    if t == "source":
        return ["Source " + str(v or n or "?"), n if v else ""]
    if t == "app":
        return ["Opening " + str(st.get("label") or v or n or "?"), n if v else ""]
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
        return ["Muting" if m == "mute" else "Unmuting", n]
    return [str(st.get("label") or v or "Action"), n]


async def _call(hass: Any, domain: str, service: str, data: dict[str, Any]) -> None:
    await asyncio.wait_for(hass.services.async_call(domain, service, data, blocking=True), STEP_TIMEOUT)


async def _wait_on(hass: Any, e: str, limit: float = BOOT_WAIT) -> None:
    end = time.monotonic() + limit
    while time.monotonic() < end:
        st = hass.states.get(e)
        if st is not None and st.state not in OFF_STATES:
            return
        await asyncio.sleep(0.5)


async def _wake(hass: Any, e: str, ir: bool, tvs: Any, limit: float) -> None:
    """A step needs this media player on. A TV with an IR power button is never switched on
    over the network: it's given time to show up instead."""
    cur = hass.states.get(e)
    if ir or cur is None or cur.state not in OFF_STATES:
        return
    if e in tvs:
        await _wait_on(hass, e, limit)
        cur = hass.states.get(e)
        if cur is None or cur.state in OFF_STATES:
            raise ValueError(_name(hass, e) + " isn't on in Home Assistant yet")
        return
    await _call(hass, "homeassistant", "turn_on", {"entity_id": e})
    await _wait_on(hass, e)


async def run_step(hass: Any, st: dict[str, Any], tvs: Any = (), limit: float | None = None, fresh: bool = False) -> str:
    """Do one step. Returns "done" or "skip" (already so); raises on failure.
    tvs: smart TVs that are switched by their IR button only; limit: how long to wait for one.
    fresh: the TV was just switched on, so what it says its input is may be old."""
    limit = TV_READY if limit is None else limit
    if st.get("t") in ("_off", "_stop"):
        return await _power_step(hass, st)
    t, e, v = st.get("t"), _ent(st.get("e")), st.get("v")
    cur = hass.states.get(e) if e else None
    d = _dom(e)
    ir = tv.ir_player(hass, e)  # what it says is only what was last sent: always send
    if t == "press" or (t in ("on", "off", "input", "source", "app") and d in ("button", "input_button")):
        if not e:
            raise ValueError("no button picked")
        await _press(hass, e)
        return "done"
    if t == "off":
        if not e:
            raise ValueError("no device picked")
        return await _power_step(hass, {"t": "_off", "how": "cmd" if d == "remote" and v else "off", "e": e, "v": v})
    if t == "on" and d == "remote":
        if isinstance(v, str) and v:
            # an IR / RF remote: send its power command (we can't know whether the TV is on)
            await _send(hass, e, v)
            return "done"
        if cur is not None and cur.state not in OFF_STATES:
            return "skip"
        await _call(hass, "remote", "turn_on", {"entity_id": e})
        return "done"
    if t in ("input", "source", "app") and d == "remote":
        if not isinstance(v, str) or not v:
            raise ValueError("no command picked")
        acts = cur.attributes.get("activity_list") if cur is not None else None
        if isinstance(acts, list) and v in acts:
            # one of the remote's own activities / apps (picked from its list)
            if cur is not None and cur.attributes.get("current_activity") == v and cur.state not in OFF_STATES:
                return "skip"
            await _call(hass, "remote", "turn_on", {"entity_id": e, "activity": v})
            return "done"
        await _send(hass, e, v)
        return "done"
    if t == "on":
        if not e:
            raise ValueError("no device picked")
        if cur is not None and cur.state not in OFF_STATES and not ir:
            return "skip"
        await _call(hass, "homeassistant", "turn_on", {"entity_id": e})
        if e.startswith("media_player."):
            await _wait_on(hass, e)
        return "done"
    via = _ent(st.get("via"))
    if t in ("input", "source", "app") and via and _dom(via) == "select":
        # the device's own input selector (many amps / receivers)
        if not isinstance(v, str) or not v:
            raise ValueError("no input picked")
        sel = hass.states.get(via)
        if sel is not None and sel.state == v:
            return "skip"
        if d == "media_player":
            await _wake(hass, e, ir, tvs, limit)
        await _call(hass, "select", "select_option", {"entity_id": via, "option": v})
        return "done"
    if t in ("input", "source", "app"):
        if not e or not isinstance(v, str) or not v:
            raise ValueError("no device / input picked")
        if cur is not None and cur.attributes.get("source") == v and cur.state not in OFF_STATES and not ir and not (fresh and e in tvs):
            return "skip"
        await _wake(hass, e, ir, tvs, limit)
        try:
            await _call(hass, "media_player", "select_source", {"entity_id": e, "source": v})
        except Exception:
            if e not in tvs:
                raise
            await asyncio.sleep(3)  # a TV that has only just started: once more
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
        await _send(hass, e, v)
        return "done"
    if t == "vol":
        if not e:
            raise ValueError("no media player picked")
        m, k = st.get("m") or "set", st.get("n")
        if m == "mute" or m == "unmute":
            await _call(hass, "media_player", "volume_mute", {"entity_id": e, "is_volume_muted": m == "mute"})
            return "done"
        await _wake(hass, e, ir, tvs, limit)
        if m == "set":
            pct = max(0.0, min(100.0, float(k if isinstance(k, (int, float)) else 30)))
            await _call(hass, "media_player", "volume_set", {"entity_id": e, "volume_level": round(pct / 100, 2)})
            return "done"
        if m in ("up", "down"):
            for i in range(max(1, min(20, int(k if isinstance(k, (int, float)) else 1)))):
                if i:
                    await asyncio.sleep(0.2)
                await _call(hass, "media_player", "volume_" + m, {"entity_id": e})
            return "done"
        raise ValueError(f"unknown volume change {m!r}")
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


def _turned_on(src: dict[str, Any], steps: list[dict[str, Any]], not_net: Any = ()) -> list[list[Any]]:
    """Everything a source switches on, as [how, entity, command, device] items:
    how it goes off (turned off; a remote's off command; a button can't be turned
    off, so its off button is pressed, if one was picked) and the device the
    room's power toggles are kept by. Its player and volume device are in it too.
    steps: tv.starts; not_net: smart TVs that go off by their IR button, not over the network."""
    out: list[list[Any]] = []

    def add(item: list[Any]) -> None:
        if not any(x[:3] == item[:3] for x in out):
            out.append(item)

    for st in steps:
        if st.get("t") not in ("on", "input", "source", "app") and not (st.get("t") in ("press", "cmd") and (st.get("offE") or st.get("offV"))):
            continue
        e = _ent(st.get("e"))
        d = _dom(e)
        if not e or d in ("scene", "script"):
            continue
        if d in ("button", "input_button"):
            if _ent(st.get("offE")):
                add(["press", st["offE"], None, e])
        elif d == "remote":
            if st.get("t") != "on" and not st.get("offV"):
                continue  # an input sent through a remote: the remote itself stays
            add(["cmd", e, st["offV"], e] if isinstance(st.get("offV"), str) and st["offV"] else ["off", e, None, e])
        else:
            add(["off", e, None, e])
    for e in (src.get("player"), src.get("volume")):
        if _ent(e):
            add(["off", e, None, e])
    return [x for x in out if not (x[0] == "off" and x[1] in not_net)]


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


def _power_on(power: Any, legacy: set[str], dev: str, when: str, chg: bool = True) -> bool:
    """Does this device go off? when: "tv" (TV off / Room Off) or "sw" (changing to
    a source that doesn't use it). Default: yes, unless an older config said stay on."""
    p = power.get(dev) if isinstance(power, dict) else None
    if isinstance(p, dict) and isinstance(p.get(when), bool):
        return p[when]
    return dev not in legacy and (when == "tv" or chg)


def _pmap(room: Any, src: dict[str, Any] | None) -> dict[str, Any]:
    """The power toggles that apply: the source's own (``"power"`` in the source,
    set in the source's editor), over the room's older ones."""
    out: dict[str, Any] = {e: dict(p) for e, p in (room.items() if isinstance(room, dict) else []) if isinstance(p, dict)}
    sp = src.get("power") if src else None
    for e, p in (sp.items() if isinstance(sp, dict) else []):
        if isinstance(p, dict):
            out[e] = {**out.get(e, {}), **p}
    return out


def _exit_runs(st: dict[str, Any], when: str, chg: bool = True) -> bool:
    """Does a leaving step run now? when: "tv" (TV off / Room Off) or "sw" (another
    source picked). A "Press button" step has its own switches ("when": {"tv", "sw"});
    by default it's sent on TV off only, since a button like Power would switch the
    TV off when only the source changes. Every other leaving step runs on both
    (chg False, a wall panel's room: on TV off only, unless its switches say so)."""
    if st.get("t") != "press" and chg:
        return True
    w = st.get("when")
    if isinstance(w, dict) and isinstance(w.get(when), bool):
        return w[when]
    return when == "tv"


def _leave_plan(used: list[list[Any]], old: dict[str, Any] | None, new: dict[str, Any] | None, power: Any, legacy: set[str], when: str, held: Any = (), free: Any = (), chg: bool = True) -> tuple[list[dict[str, Any]], list[list[Any]]]:
    """Leaving a source: its "when leaving" steps, then every device switched on
    since the last TV off that the new source doesn't use goes off, or, when the
    room keeps it on, its playback is stopped. Returns (steps, what is still on).
    held / free: off buttons (_off_key) that stay on / go off whatever device they are
    sent through: one blaster is the TV's, the decoder's and the amp's.
    chg: changing source switches off what the new one doesn't use, unless Setup says not
    (room "changeOff"; False on wall panels: there only what Setup says)."""
    keep = _uses(new)
    steps = [st for st in _steps(old.get("exit")) if _exit_runs(st, when, chg)] if old else []
    if old and when == "sw":
        steps = _steps(old.get("chg")) + steps  # its "when changing source" steps
    mine = {_step_off(st) for st in steps}
    still: list[list[Any]] = []
    stopped: set[str] = set()
    for item in used:
        if len(item) < 4:
            item = list(item) + [item[1]]
        how, e, cmd, dev = item[:4]
        btn = _off_key(how, e, cmd)
        if btn in held or (dev in keep and btn not in free):
            still.append(item)
        elif btn in mine:
            continue  # a leaving step sends that very button: not twice
        elif _power_on(power, legacy, dev, when, chg):
            steps.append({"t": "_off", "how": how, "e": e, "v": cmd, "dev": dev})
        else:
            still.append(item)
            if chg and _dom(dev) == "media_player" and dev not in stopped:
                stopped.add(dev)
                steps.append({"t": "_stop", "e": dev})
    return steps, still


async def _power_step(hass: Any, st: dict[str, Any]) -> str:
    """The "_off" / "_stop" steps from _leave_plan."""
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
    if cur is not None and cur.state in OFF_STATES and not tv.ir_player(hass, e):
        return "skip"
    if step_options.learns(hass, e):
        return "skip"  # the blaster itself stays on: off, it ignores every code, in every room
    await _call(hass, "homeassistant", "turn_off", {"entity_id": e})
    return "done"




class _Watch:
    """Which source is on in each room, and the current / last run."""

    def __init__(self) -> None:
        self.active: dict[str, str] = {}  # room -> source id
        #: the last run anywhere (older phones read this one)
        self.run: dict[str, Any] | None = None
        #: room -> that room's own current / last run, so each room is followed on its own
        self.runs: dict[str, dict[str, Any]] = {}
        #: room -> the task running that room's start: a start in one room never cancels another room's
        self.tasks: dict[str, asyncio.Task] = {}
        #: room -> the task switching that room off: a new start waits for it
        self.offs: dict[str, asyncio.Task] = {}
        #: room -> everything the room's sources switched on since the last TV off
        self.used: dict[str, list[list[Any]]] = {}
        #: room -> the last source started (before it finishes)
        self.cur: dict[str, str] = {}
        #: room -> the power buttons sent (tv.pid; the TV's own start with "tv:"), not switched off since
        self.sent: dict[str, list[str]] = {}
        #: room -> the source that was on when the TV was switched off by hand
        self.left: dict[str, str] = {}
        #: room -> whether the TV was on, the last time it could say
        self.known: dict[str, bool] = {}
        #: room -> what phones were last told about its TV
        self.tv: dict[str, dict[str, Any]] = {}
        #: IR media player -> the power sensor it was given (Setup shows it)
        self.sensors: dict[str, str] = {}
        #: room -> cancels its "TV went off" timer
        self.timers: dict[str, Any] = {}
        #: room -> cancels its next look at the TV
        self.looks: dict[str, Any] = {}
        #: room -> the TV's power button was sent, and its sensor hasn't shown it yet:
        #: {"want", "t" when, "until", "old": the sensor already said so, "again": second try}
        self.pend: dict[str, dict[str, Any]] = {}
        #: room -> when the TV's power button was last sent, and last sent to switch it on
        self.pressed: dict[str, float] = {}
        self.boot: dict[str, float] = {}
        #: room -> the task checking that TV off worked
        self.verify: dict[str, asyncio.Task] = {}
        #: room -> the task checking that the TV came on
        self.rise: dict[str, asyncio.Task] = {}
        #: room -> the task sending an input once more
        self.echo: dict[str, asyncio.Task] = {}
        #: TV sensor -> {"on": [seconds, ...], "off": [...]}: how late it reports
        self.lag: dict[str, dict[str, list[float]]] = {}
        #: TV sensors that have shown a TV on. One that never has isn't believed when it says
        #: off (the wrong entity, a threshold that's too high): it would turn everything round
        self.seen: dict[str, bool] = {}
        #: TV sensors that have shown a TV off, and those that kept saying on after TV off and
        #: never have: not believed when they say on (Watch would leave the TV off)
        self.seen_off: dict[str, bool] = {}
        self.stuck: dict[str, bool] = {}
        #: room -> its last button whose sensor didn't show it in time: a late answer is learned from
        self.late: dict[str, dict[str, Any]] = {}
        #: TV sensor -> when it was last asked to read again
        self.asked: dict[str, float] = {}
        #: room -> the source it's on, when only a wall panel has that one
        self.guest: dict[str, str] = {}
        #: room -> the name of the last source started there (a panel can have it by another id)
        self.names: dict[str, str] = {}
        self.store: Store[dict[str, Any]] | None = None

    def forget(self, key: str) -> None:
        """The room is off."""
        for d in (self.active, self.cur, self.used, self.sent, self.left, self.runs):
            d.pop(key, None)
        if self.run and self.run.get("key") == key:
            self.run = None


#: kept over a restart
_KEEP = ("active", "used", "sent", "left", "known", "names")


def _w(hass: HomeAssistant) -> _Watch:
    w = hass.data.get(_DATA)
    if w is None:
        w = hass.data[_DATA] = _Watch()
    return w


def state(hass: HomeAssistant) -> dict[str, Any]:
    """cur: the source a room is on, from the moment it's tapped (active: once its steps
    are done). tv: {room: {"on": true / false / null (can't say), "e": who says so,
    "wait": its button was just sent, the sensor hasn't shown it yet,
    "new": it hasn't shown the TV both on and off yet, "stuck": it said on after TV off and has never said
    off: it isn't believed until it does}}."""
    w = _w(hass)
    return {"active": dict(w.active), "cur": {**w.active, **w.cur}, "left": dict(w.left), "tv": dict(w.tv), "sensors": w.sensors, "run": w.run, "runs": dict(w.runs)}


@callback
def _tell(hass: HomeAssistant) -> None:
    async_dispatcher_send(hass, SIGNAL_WATCH)
    pro_sync.dash_changed(hass)  # the panels, and AR 4C Dash if it is installed
    w = _w(hass)
    if w.store:
        w.store.async_delay_save(lambda: {k: dict(getattr(w, k)) for k in (*_KEEP, "lag", "seen", "seen_off", "stuck")}, 2)


# ---- following the TV itself ----------------------------------------------------------------


def _rooms(hass: HomeAssistant) -> dict[str, dict[str, Any]]:
    """{room key: room} for every room with Watch sources, in every home."""
    out = {}
    for hid, conf in pro_sync._homes(hass):
        for i, r in enumerate(conf.get("rooms") or []):
            if isinstance(r, dict) and not r.get("whole") and r.get("sources"):
                out[str(i) if hid == "h1" else f"{hid}:{i}"] = r
    return out


async def async_setup(hass: HomeAssistant, config_signal: str) -> Any:
    """Bring back what was on before a restart, and follow every room's TV. Returns how to stop."""
    w = _w(hass)
    w.store = Store(hass, 1, f"{DOMAIN}.watch")
    saved = await w.store.async_load() or {}
    rooms = _rooms(hass)
    for k in _KEEP:
        for key, v in (saved.get(k) or {}).items():
            if (key in rooms or not pro_sync.gone(hass, key)) and key not in getattr(w, k):
                getattr(w, k)[key] = v
    w.seen.update({e: True for e in saved.get("seen") or {}})
    w.seen_off.update({e: True for e in saved.get("seen_off") or {}})
    w.seen_off.update({e: True for e, x in w.lag.items() if x.get("off")})
    w.stuck.update({e: True for e in saved.get("stuck") or {}})
    for key, on in w.known.items():  # it has said "on" before: it can be believed
        e = tv.sense(hass, rooms[key])[0] if on and key in rooms else None
        if e:
            w.seen[e] = True
    w.lag.update({e: x for e, x in (saved.get("lag") or {}).items() if isinstance(x, dict)})
    stop: list[Any] = [None]

    @callback
    def follow(*_: Any) -> None:
        """The setup changed: which entity says whether each room's TV is on."""
        if stop[0]:
            stop[0]()
        now = _rooms(hass)
        for key, sid in list(w.active.items()):
            if not any(s.get("id") == sid for s in (now.get(key) or {}).get("sources") or []) and w.guest.get(key) != sid and pro_sync.gone(hass, key):
                for d in (w.active, w.cur, w.runs):  # that source isn't in Setup any more
                    d.pop(key, None)
                if key not in now:
                    w.forget(key)
        ents = {key: tv.sense(hass, r)[0] for key, r in now.items()}
        used = {st.get("e") for r in now.values() for s in r["sources"] for st in _steps(s.get("steps"))}
        w.sensors = {e: ps for e in used if tv.ir_player(hass, e) and (ps := tv.power_sensor(hass, e))}

        @callback
        def changed(event: Any) -> None:
            for key, e in ents.items():
                if e == event.data["entity_id"]:
                    _check(hass, key, e)

        watched = sorted({e for e in ents.values() if e})
        stop[0] = async_track_state_change_event(hass, watched, changed) if watched else None
        for key in [k for k in w.tv if k not in ents]:
            w.tv.pop(key)
        for key, e in ents.items():
            if key in w.tv and w.tv[key]["e"] != e:  # something else says it now: what the old one was asked is over
                for d in (w.pend, w.late, w.known):
                    d.pop(key, None)
                for d in (w.looks, w.timers):
                    if key in d:
                        d.pop(key)()
                for d in (w.rise, w.verify):
                    t = d.pop(key, None)
                    if t and not t.done():
                        t.cancel()
            _check(hass, key, e)

    follow()
    unsub = [async_dispatcher_connect(hass, config_signal, follow), async_at_started(hass, follow)]

    @callback
    def done() -> None:
        for t in [*w.rise.values(), *w.echo.values(), *w.verify.values()]:
            t.cancel()
        for u in [*unsub, stop[0], *w.timers.values(), *w.looks.values()]:
            if u:
                u()
        w.timers.clear()
        w.looks.clear()

    return done


def _read(hass: HomeAssistant, key: str, room: dict[str, Any], e: str | None, just: bool = False) -> bool | None:
    """What the TV's sensor says. Many smart TVs drop offline when they go off: offline while
    it was off already, or right after its button was sent (just), is off.
    A sensor that has never shown a TV on can't say it's off (just: what it says anyway)."""
    w = _w(hass)
    on = tv.reading(hass, room, e)
    if on and e and e not in w.seen:
        w.seen[e] = True
    if on is False and e:
        w.seen_off[e] = True
        w.stuck.pop(e, None)
    if not just and ((on is False and e not in w.seen) or (on and e in w.stuck)):
        return None
    if on is None and e and _dom(e) == "media_player" and room.get("tvOffline") is not False and (just or w.known.get(key) is False):
        cur = hass.states.get(e)
        if cur is not None and cur.state == "unavailable":
            return False
    return on


def _tv_now(hass: HomeAssistant, key: str, room: dict[str, Any], e: str | None) -> tuple[bool | None, bool]:
    """(is the TV on, is that because its button was just sent). A sensor reports late: until
    it does, the button counts as heard."""
    on = _read(hass, key, room, e)
    p = _w(hass).pend.get(key)
    if p and e and time.monotonic() < p["until"] and (p["old"] or on is not p["want"]):
        return p["want"], True
    return on, False


def _window(w: _Watch, e: str, want: bool) -> float:
    """How long this sensor gets to show the button. Generous until its speed is well known: a
    second press too early switches the TV the wrong way. Nobody waits for it."""
    seen = w.lag.get(e, {}).get("on" if want else "off") or []
    if not seen:
        return SETTLE
    low = SETTLE_TV if _dom(e) == "media_player" else SETTLE_MIN
    return max(low / 2 if len(seen) >= 5 else low, min(90.0, max(seen) * 2 + 10))


def _may_retry(w: _Watch, room: dict[str, Any], e: str | None, want: bool) -> bool:
    """The sensor still doesn't show the button: is it safe to send it once more? Only when the
    TV has separate On and Off codes, or this sensor has shown this TV going on / off before."""
    return bool(e) and (bool(room.get("tvDiscrete")) or (e in w.seen and e in w.seen_off and bool(w.lag.get(e or "", {}).get("on" if want else "off"))))


@callback
def _learn(w: _Watch, e: str, p: dict[str, Any]) -> None:
    """This sensor has shown a button: how long did it take?"""
    if not p["again"]:
        seen = w.lag.setdefault(e, {}).setdefault("on" if p["want"] else "off", [])
        seen.append(round(time.monotonic() - p["t"], 1))
        del seen[:-5]


@callback
def _look(hass: HomeAssistant, key: str, e: str, secs: float) -> None:
    """Look at the TV again in a while (a button that wasn't heard, a TV that dropped offline)."""
    w = _w(hass)
    if key in w.looks:
        w.looks.pop(key)()

    @callback
    def go(_now: Any) -> None:
        w.looks.pop(key, None)
        room = _rooms(hass).get(key)
        if room is None:
            _look(hass, key, e, 5)  # its setup is being loaded again
        elif tv.sense(hass, room)[0] == e:
            _check(hass, key, e)

    w.looks[key] = async_call_later(hass, secs, go)


@callback
def _expect(hass: HomeAssistant, key: str, room: dict[str, Any], e: str | None, want: bool, again: bool = False) -> None:
    """The TV's power button is being sent."""
    w, now = _w(hass), time.monotonic()
    w.pressed[key] = now
    if want:
        w.boot[key] = now
    else:
        w.boot.pop(key, None)
    w.pend.pop(key, None)
    w.late.pop(key, None)
    on = _read(hass, key, room, e, True)
    if e and on is not None:
        secs = _window(w, e, want)
        w.pend[key] = {"want": want, "t": now, "until": now + secs, "old": on is want, "again": again}
        _check(hass, key, e)
        _look(hass, key, e, secs + 0.1)


@callback
def _check(hass: HomeAssistant, key: str, e: str | None) -> None:
    """Is this room's TV on? Tells the phones when that changes; a TV that goes off while
    something is on in the room ends it (after OFF_HOLD)."""
    w, room = _w(hass), _rooms(hass).get(key) or {}
    p = w.pend.get(key)
    on = _read(hass, key, room, e, bool(p))
    if p and on is not None:
        if p["old"] and on is not p["want"]:
            p["old"] = False  # it's only now showing what was before the button
        elif not p["old"] and on is p["want"]:
            w.pend.pop(key)
            w.known[key] = on
            _learn(w, e or "", p)
    if p and key in w.pend and time.monotonic() >= p["until"]:
        w.pend.pop(key)
        if on is not p["want"]:
            w.late[key] = p
            if p["want"]:
                w.known[key] = False  # it never came on: not "switched off by hand"
            elif on and e and e not in w.seen_off:
                w.stuck[e] = True
                _LOGGER.warning("Watch: %s still says the TV is on after TV off, and has never said off: it isn't used until it does", e)
        on = _read(hass, key, room, e)
    elif key in w.late and not p and on is not None:
        q = w.late[key]
        if on is q["want"] or time.monotonic() - q["t"] > 300:
            w.late.pop(key)
            if on is q["want"] and time.monotonic() - q["t"] <= 300:
                _learn(w, e or "", q)
    now_on, wait = _tv_now(hass, key, room, e)
    now = {"on": now_on, "e": e, **({"wait": True} if wait else {}), **({} if e in w.seen and e in w.seen_off else {"new": True}), **({"stuck": True} if e in w.stuck else {})} if e else None
    told = w.tv.get(key)
    if now is None:
        w.tv.pop(key, None)
    else:
        w.tv[key] = now
    if not wait:
        was = w.known.get(key)
        if on is not None:
            w.known[key] = on
        if on is False and was and key not in w.timers and (key in w.active or key in w.cur):
            w.timers[key] = async_call_later(hass, OFF_HOLD, callback(lambda _now: _by_hand(hass, key, e)))
    if now_on is not False and key in w.timers:
        w.timers.pop(key)()
    if e and on is None and key not in w.looks:
        cur = hass.states.get(e)
        if cur is not None and cur.state == "unavailable" and _dom(e) == "media_player":
            _look(hass, key, e, tv.OFFLINE_HOLD + 1)
    if now != told:
        _tell(hass)


@callback
def _by_hand(hass: HomeAssistant, key: str, e: str) -> None:
    """The TV was switched off by hand: the room isn't watching any more. Nothing is sent;
    what else is on (amp, decoder) is remembered for the next source, or for TV off."""
    w = _w(hass)
    w.timers.pop(key, None)
    if _tv_now(hass, key, _rooms(hass).get(key) or {}, e)[0] is not False or _busy(w, key):
        return
    sid = w.active.get(key) or w.cur.get(key)
    if not sid:
        return
    used, sent = w.used.get(key), w.sent.get(key)
    w.forget(key)
    w.left[key] = sid
    if used:
        w.used[key] = used
    if sent:
        w.sent[key] = [p for p in sent if not p.startswith("tv:")]
    _LOGGER.info("Watch: the TV in room %s was switched off by hand", key)
    _tell(hass)


def _busy(w: _Watch, key: str) -> bool:
    return any(t is not None and not t.done() for t in (w.tasks.get(key), w.offs.get(key)))


def _mark(st: dict[str, Any], role: str) -> str:
    return ("tv:" if role == "tv" else "") + tv.pid(st)


@callback
def shown(hass: HomeAssistant) -> dict[str, str]:
    """{room: the source it's on}, from the moment it's tapped."""
    w = _w(hass)
    return {**w.active, **w.cur}


@callback
def follow(hass: HomeAssistant, key: str, sid: str | None, used: list[list[Any]]) -> bool:
    """A source was started (sid), or the room switched off (None), somewhere else that has the
    same room: a wall panel, or a phone. It sent the buttons; this only keeps up, so nothing
    here is sent twice or the wrong way round. None with used: the TV was switched off by hand,
    and those are still on. Returns whether anything changed."""
    w = _w(hass)
    was = w.cur.get(key) or w.active.get(key)
    if sid is not None:
        if was == sid and w.active.get(key) == sid:
            return False
        _stop_tasks(w, key)
        w.runs.pop(key, None)  # the checklist of an older start here
        if w.run and w.run.get("key") == key:
            w.run = None
        w.active[key] = w.cur[key] = sid
        w.used[key] = [list(x) for x in used]
        _adopt(hass, key, sid)
        return True
    if not was:
        if used or key not in w.left:
            return False
        w.forget(key)  # what was still on after the TV was switched off by hand went off too
        return True
    _stop_tasks(w, key)
    boxes = [p for p in w.sent.get(key, []) if not p.startswith("tv:")]
    w.forget(key)
    if used:
        w.left[key], w.used[key] = was, [list(x) for x in used]
        if boxes:
            w.sent[key] = boxes
    else:
        _released(hass, key)
    return True


@callback
def _adopt(hass: HomeAssistant, key: str, sid: str) -> None:
    """Started somewhere else: that has sent the source's power buttons."""
    w = _w(hass)
    w.left.pop(key, None)
    room = _rooms(hass).get(key)
    src = next((s for s in (room or {}).get("sources") or [] if s.get("id") == sid), None)
    if src:
        sen = tv.sense(hass, room)[0]
        steps = tv.starts(hass, room, src, sen)
        who = tv.roles(hass, src, steps, sen)
        sent = w.sent.setdefault(key, [])
        had, on = any(p.startswith("tv:") for p in sent), tv.reading(hass, room, sen)
        if "tv" in who.values() and (on is False or key in w.pend or (on is None and not had)):
            _expect(hass, key, room, sen, True)  # it has just been sent
        sent += [p for p in dict.fromkeys(_mark(steps[i], r) for i, r in who.items()) if p not in sent]


@callback
def _released(hass: HomeAssistant, key: str) -> None:
    """This room's TV was switched off somewhere else."""
    w = _w(hass)
    room = _rooms(hass).get(key) or {}
    sen = tv.sense(hass, room)[0]
    if (room.get("tvPower") or {}).get("keepOn") or not any(r != "box" for r, _p, _off in _off_btns(hass, room, sen)):
        w.pend.pop(key, None)  # nothing switches this TV off
        return
    if tv.reading(hass, room, sen) is not False or key in w.pend:
        _expect(hass, key, room, sen, False)


def _source(cfg: dict[str, Any], room: Any, sid: Any) -> dict[str, Any] | None:
    rooms = cfg.get("rooms") or []
    if not isinstance(room, int) or not 0 <= room < len(rooms):
        return None
    return next((s for s in rooms[room].get("sources") or [] if s.get("id") == sid), None)


def _power(cfg: dict[str, Any], room: Any) -> tuple[dict[str, Any], set[str]]:
    """The room's power toggles (watchPower: {device: {"tv": bool, "sw": bool}})
    and what older configs kept on."""
    rooms = cfg.get("rooms") or []
    r = rooms[room] if isinstance(room, int) and 0 <= room < len(rooms) and isinstance(rooms[room], dict) else {}
    pw = r.get("watchPower")
    legacy: set[str] = set()
    for s in r.get("sources") or []:
        if isinstance(s, dict):
            legacy |= _legacy_keep(s)
    return (pw if isinstance(pw, dict) else {}), legacy


def _key(v: dict[str, Any]) -> str:
    """A room's key in the watch state: its number, or home:number for a second home."""
    home = v.get("home") or "h1"
    return str(v.get("room")) if home == "h1" else f"{home}:{v.get('room')}"


def _room(cfg: dict[str, Any], room: Any) -> dict[str, Any]:
    rooms = cfg.get("rooms") or []
    r = rooms[room] if isinstance(room, int) and 0 <= room < len(rooms) else None
    return r if isinstance(r, dict) else {}


def _off_key(how: Any, e: Any, cmd: Any) -> tuple[str, str]:
    """An off button, whichever source it's in."""
    return (str(how), str(e) if how == "press" else f"{e}|{cmd}")


def _step_off(st: dict[str, Any]) -> tuple[str, str] | None:
    """The button a leaving step sends, as an off button's key."""
    t, e = st.get("t"), _ent(st.get("e"))
    if t == "press" or _dom(e) in ("button", "input_button"):
        return _off_key("press", e, None)
    return _off_key("cmd", e, st["v"]) if t in ("cmd", "off") and st.get("v") else _off_key("off", e, None) if t == "off" else None


def _off_btns(hass: Any, room: dict[str, Any], sen: str | None) -> list[tuple[str, str, tuple[str, str]]]:
    """Every power button in the room's sources that has an off button:
    (whose: "tv", "projector" or "box", the button that switches it on, its off button)."""
    out = []
    for src in room.get("sources") or []:
        steps = tv.starts(hass, room, src, sen)
        for i, r in tv.roles(hass, src, steps, sen).items():
            st = steps[i]
            if r == "tv" and "projector" in tv.words(hass, st):
                r = "projector"
            if tv.ir_player(hass, st.get("e")):
                out.append((r, tv.pid(st), _off_key("off", st["e"], None)))
            elif _ent(st.get("offE")):
                out.append((r, tv.pid(st), _off_key("press", st["offE"], None)))
            elif st.get("offV"):
                out.append((r, tv.pid(st), _off_key("cmd", st.get("e"), st["offV"])))
    return out


def _screen_btns(btns: list[tuple[str, str, tuple[str, str]]]) -> set[str]:
    """The TV's own power buttons, on and off (tv.pid), to know them in a leaving step."""
    out: set[str] = set()
    for r, p, (how, x) in btns:
        if r != "box":
            out |= {p, x if how == "cmd" else x + "|"}
    return out


def _guess(hass: Any, st: dict[str, Any]) -> bool:
    """An IR media player that was last sent "on", by the dash or anything else in Home Assistant."""
    cur = hass.states.get(st.get("e") or "")
    return tv.ir_player(hass, st.get("e")) and cur is not None and cur.state not in OFF_STATES


def _really_on(todo: list[dict[str, Any]], btns: list[tuple[str, str, tuple[str, str]]], sent: list[str]) -> list[dict[str, Any]]:
    """Without the off buttons of a decoder / amp that was never switched on (its start was
    cut short): a toggle would switch it on."""
    never = {off for r, _p, off in btns if r == "box"} - {off for r, p, off in btns if r == "box" and p in sent}
    return [s for s in todo if (_off_key(s.get("how"), s.get("e"), s.get("v")) if s["t"] == "_off" else _step_off(s)) not in never]


def _net(hass: Any, room: dict[str, Any], sen: str | None) -> tuple[set[str], set[str]]:
    """(smart TVs switched on by their IR button only, those switched off by it only)."""
    tvs = tv.screens(hass, room, sen)
    on = off = False
    for src in room.get("sources") or []:
        steps = tv.starts(hass, room, src, sen)
        for i, r in tv.roles(hass, src, steps, sen).items():
            if r == "tv" and "projector" not in tv.words(hass, steps[i]):
                on = True
                off = off or bool(steps[i].get("offE") or steps[i].get("offV")) or tv.ir_player(hass, steps[i].get("e"))
        leave = _steps(src.get("exit"))
        off = off or "tv" in tv.roles(hass, src, leave, sen).values()
    return tvs if on else set(), tvs if on and off else set()


async def _ask(hass: HomeAssistant, e: str | None, limit: float = 3.0) -> None:
    """Have the TV's sensor read again now: many are only read now and then. Waits for the
    answer no longer than limit; a slower one still arrives by itself."""
    w = _w(hass)
    if not e or time.monotonic() - w.asked.get(e, -99) < ASK_EVERY or not hass.services.has_service("homeassistant", "update_entity"):
        return
    w.asked[e] = time.monotonic()

    async def ask() -> None:
        try:
            await hass.services.async_call("homeassistant", "update_entity", {"entity_id": [e]}, blocking=True)
        except Exception:  # noqa: BLE001 - it can't be asked: what it last said counts
            _LOGGER.debug("Watch: couldn't read %s again", e)

    await asyncio.wait({hass.async_create_background_task(ask(), "Watch: read the TV")}, timeout=limit)


async def _tv_check(hass: HomeAssistant, key: str, room: dict[str, Any], sen: str | None, to: bool) -> bool | None:
    """Is the TV on? A quick look before its power button is sent to switch it on (to: True) or
    off: ASK_WAIT + CHECK_MAX at most. If the button was only just sent the other way and the
    sensor hasn't shown it, it counts as heard, unless this sensor is known to be faster than that."""
    w = _w(hass)
    await _ask(hass, sen, ASK_WAIT)
    end = time.monotonic() + CHECK_MAX
    while True:
        p = w.pend.get(key)
        if room.get("tvDiscrete") or not p or p["want"] is to or not _tv_now(hass, key, room, sen)[1]:
            break
        lags = w.lag.get(sen or "", {}).get("on" if p["want"] else "off") or []
        if len(lags) >= 2 and not p["old"] and time.monotonic() - p["t"] > max(lags) * 1.5 + 3:
            w.pend.pop(key)  # it would have shown it by now: the button wasn't heard
            break
        if time.monotonic() >= end:
            break
        await asyncio.sleep(0.1)
    return _tv_now(hass, key, room, sen)[0]


async def _tv_press(hass: HomeAssistant, key: str, room: dict[str, Any], sen: str | None, st: dict[str, Any], want: bool, again: bool = False) -> str:
    """Send the TV's power button: not right after another press, noted as it goes out (not
    before: something else may be tapped meanwhile), and never cut off half way."""
    w = _w(hass)
    rest = TV_REST - (time.monotonic() - w.pressed.get(key, -TV_REST))
    if rest > 0:
        await asyncio.sleep(rest)

    async def go() -> str:
        mark, sent = _mark(st, "tv"), w.sent.setdefault(key, []) if want else []
        if want and mark not in sent:
            sent.append(mark)
        _expect(hass, key, room, sen, want, again)
        try:
            return await run_step(hass, st)
        except Exception:
            if want and mark in sent:
                sent.remove(mark)
            w.pend.pop(key, None)
            w.boot.pop(key, None)
            _check(hass, key, sen)
            raise

    return await asyncio.shield(hass.async_create_task(go()))


async def _tv_shows(hass: HomeAssistant, key: str, room: dict[str, Any], sen: str | None, want: bool, limit: float) -> bool | None:
    """Wait for the TV's sensor to show it's on / off. None: it can't say (any more)."""
    end = time.monotonic() + limit
    while True:
        on, wait = _read(hass, key, room, sen, True), _tv_now(hass, key, room, sen)[1]
        if not wait or time.monotonic() >= end:
            return None if on is None else on is want
        await asyncio.sleep(0.2)
        await _ask(hass, sen)


async def _tv_warm(hass: HomeAssistant, key: str, room: dict[str, Any]) -> None:
    """The TV was just switched on: give it the time it needs before it takes an input."""
    warm = room.get("tvWarm")
    rest = (warm if isinstance(warm, (int, float)) else TV_WARM) - (time.monotonic() - _w(hass).boot.get(key, -999))
    if rest > 0:
        await asyncio.sleep(rest)


async def _echo(hass: HomeAssistant, st: dict[str, Any]) -> None:
    """A TV that has only just started can miss its input button: once more, a moment later."""
    await asyncio.sleep(INPUT_AGAIN)
    try:
        await run_step(hass, st)
    except Exception:  # noqa: BLE001
        _LOGGER.debug("Watch: input again failed", exc_info=True)


async def _came_on(hass: HomeAssistant, key: str, room: dict[str, Any], sen: str, power: dict[str, Any] | None, inputs: list[dict[str, Any]], tvs: Any) -> None:
    """In the background, after a source has started: did the TV hear its power button? If its
    sensor still says off when it should have shown it, the button and the input go once more."""
    w = _w(hass)

    async def again() -> None:
        for st in inputs:
            try:
                await run_step(hass, st, tvs, None, True)
                if tv.numbered(hass, st):
                    await _echo(hass, st)
            except Exception:  # noqa: BLE001
                _LOGGER.warning("Watch: the input after the TV came on failed", exc_info=True)

    warm = room.get("tvWarm")
    warm = warm if isinstance(warm, (int, float)) else TV_WARM
    began = w.boot.get(key, time.monotonic())
    ok = await _tv_shows(hass, key, room, sen, True, _window(w, sen, True))
    if ok and _dom(sen) == "media_player" and warm < time.monotonic() - began < 40:
        # a smart TV that was still starting when its input was sent: once more, now that it's up
        inputs = [st for st in inputs if tv.numbered(hass, st) or _dom(_ent(st.get("e"))) == "media_player"]
        await again()
        return
    for _ in range(TV_TRIES):
        if ok is not False or not power or not _may_retry(w, room, sen, True):
            return
        _LOGGER.info("Watch: the TV in room %s didn't come on, sending its power button once more", key)
        try:
            await _tv_press(hass, key, room, sen, power, True, again=True)
        except Exception:  # noqa: BLE001
            _LOGGER.warning("Watch: the TV's power button failed", exc_info=True)
            return
        await _tv_warm(hass, key, room)
        await again()
        ok = await _tv_shows(hass, key, room, sen, True, _window(w, sen, True))


async def _run(hass: HomeAssistant, room: dict[str, Any], src: dict[str, Any], v: dict[str, Any], pre: list[dict[str, Any]], when: str = "tv", only: list[int] | None = None) -> None:
    """pre: leaving the source that was on (its leaving steps, what goes off).
    when: "tv" (coming from TV off) or "sw" (changing source).
    only: just these of its steps, sent whatever the TV says ("No picture?" on the phone)."""
    w = _w(hass)
    key = _key(v)
    off = w.offs.get(key)
    if off and not off.done():
        await asyncio.wait({off})  # still switching off: a power button now would cross it
    t = w.verify.pop(key, None)
    if t and not t.done():
        t.cancel()
    sen = tv.sense(hass, room)[0]
    own = tv.starts(hass, room, src, sen)
    who = tv.roles(hass, src, own, sen)
    tvs, _ = _net(hass, room, sen)
    todo = list(range(len(own))) if only is None else only
    steps = pre + [own[i] for i in todo]
    n, skip = len(steps), len(pre)
    run: dict[str, Any] = {"id": int(time.time() * 1000), "room": v.get("room"), "home": v.get("home") or "h1", "key": key, "src": src.get("id"), "steps": [step_label(hass, s) for s in steps], "state": ["wait"] * n, "why": [""] * n, "i": 0, "done": False, "fails": 0}
    w.run = run
    w.runs[key] = run
    _tell(hass)
    inputs = [st for i, st in enumerate(own) if i not in who and st["t"] in ("input", "source", "app") and tv.for_tv(hass, st, None, tvs)]

    def follow(power: dict[str, Any]) -> None:
        """Its sensor hasn't shown the TV on yet: see to that without holding anyone up."""
        p, t = w.pend.get(key), w.rise.get(key)
        if sen and p and p["want"] and (t is None or t.done()):
            w.rise[key] = hass.async_create_background_task(_came_on(hass, key, room, sen, power, inputs, tvs), "Watch: did the TV come on")

    moved = waived = False  # since the start / the last Wait: was something switched, was something already so
    for i, st in enumerate(steps):
        run["i"] = i
        run["state"][i] = "go"
        _tell(hass)
        mine = who.get(todo[i - skip]) if i >= skip else None
        try:
            sent = w.sent.setdefault(key, [])
            had = any(p.startswith("tv:") for p in sent) if mine == "tv" else tv.pid(st) in sent or _guess(hass, st)
            if i >= skip and only is None:
                on = None
                if mine == "tv":
                    run["why"][i] = "check"  # the phone says it's looking whether the TV is on
                    _tell(hass)
                    on = await _tv_check(hass, key, room, sen, True)
                    run["why"][i] = ""
                    sent = w.sent.setdefault(key, [])
                    had = any(p.startswith("tv:") for p in sent)
                go, why = tv.verdict(hass, st, mine, on, when, had, bool(room.get("tvDiscrete")))
                if go and st["t"] == "wait" and waived and not moved:
                    go, why = False, "when"  # nothing was switched on: nothing to wait for
                if not go:
                    if mine and (mine == "tv" or why == "chk") and _mark(st, mine) not in sent:
                        sent.append(_mark(st, mine))  # it's on, whoever switched it on
                    run["state"][i], run["why"][i] = "skip", why  # e.g. a power button while the TV is on
                    if mine == "tv":
                        follow(st)
                    waived = st["t"] != "wait"
                    continue
            if mine == "tv" and only is None and had and _tv_now(hass, key, room, sen)[0] is None:
                run["state"][i] = await run_step(hass, st)  # its On code once more, for certain: it isn't starting up
            elif mine == "tv":
                run["state"][i] = await _tv_press(hass, key, room, sen, st, True)
                follow(st)
            elif mine:
                # noted first, never cut off half way: a button that may have gone out counts as sent
                if tv.pid(st) not in sent:
                    sent.append(tv.pid(st))
                try:
                    run["state"][i] = await asyncio.shield(hass.async_create_task(run_step(hass, st)))
                except Exception:
                    if tv.pid(st) in sent:
                        sent.remove(tv.pid(st))
                    raise
            else:
                if i >= skip and tv.for_tv(hass, st, mine, tvs):
                    await _tv_warm(hass, key, room)
                fresh = key in w.boot and time.monotonic() - w.boot[key] < 60
                run["state"][i] = await run_step(hass, st, tvs, None, fresh)
                if fresh and i >= skip and st["t"] in ("input", "source") and tv.for_tv(hass, st, mine, tvs) and tv.numbered(hass, st):
                    t = w.echo.pop(key, None)
                    if t and not t.done():
                        t.cancel()
                    w.echo[key] = hass.async_create_background_task(_echo(hass, st), "Watch: input once more")
            if st["t"] == "wait":
                moved = waived = False
            elif run["state"][i] == "skip":
                waived = True
            else:
                moved = True
        except asyncio.CancelledError:
            raise
        except Exception as err:  # noqa: BLE001 - one failed step must not stop the rest
            moved = True
            run["state"][i] = "fail"
            run["why"][i] = str(err) if isinstance(err, ValueError) else ""
            run["fails"] += 1
            _LOGGER.warning("Watch %s: step %d (%s) failed: %s", src.get("id"), i + 1, st.get("t"), err)
    run["done"] = True
    w.active[key] = src.get("id")
    _tell(hass)


def _stop_tasks(w: _Watch, key: str, check: bool = True) -> None:
    """Something new was tapped: the room's last start, and (check) its check that TV off worked, end."""
    for d in (w.tasks, w.rise, w.echo, w.verify) if check else (w.tasks, w.rise, w.echo):
        t = d.pop(key, None)
        if t and not t.done():
            t.cancel()
    if key in w.timers:
        w.timers.pop(key)()


def _start(hass: HomeAssistant, cfg: dict[str, Any], v: dict[str, Any], src: dict[str, Any]) -> None:
    """A source was tapped: work out what goes off and what comes on, and run it."""
    w, key, room = _w(hass), _key(v), _room(cfg, v.get("room"))
    _stop_tasks(w, key)  # only this room's
    sen = tv.sense(hass, room)[0]
    on = _tv_now(hass, key, room, sen)[0]
    new = tv.starts(hass, room, src, sen)
    was = w.cur.get(key) or w.active.get(key)
    old_id = was or w.left.pop(key, None)
    used = list(w.used.get(key, []))
    if old_id is None or old_id == src.get("id"):
        pre, still = [], used
    else:
        # changing source: what the old one used and this one doesn't goes off
        power, legacy = _power(cfg, v.get("room"))
        old = _source(cfg, v.get("room"), old_id)
        ons = {tv.pid(s) for s in new}
        screens = {"projector" if "projector" in tv.words(hass, new[i]) else "tv" for i, r in tv.roles(hass, src, new, sen).items() if r == "tv"}
        btns = _off_btns(hass, room, sen)
        # the screen stays on, unless the new source is on the other one (TV / projector) or needs none
        held = {off for r, p, off in btns if p in ons or (r != "box" and (r in screens or (not screens and not src.get("noTv"))))}
        free = {off for _r, _p, off in btns} - held
        pre, still = _leave_plan(used, old, src, _pmap(power, old), legacy, "sw", held, free, room.get("changeOff") is not False)
        # a "Remote command" leaving step that is the TV's own power button is for TV off
        who = tv.roles(hass, old or {}, pre, sen)
        mine = _screen_btns(btns)
        pre = [s for i, s in enumerate(pre) if not (s["t"] == "cmd" and (who.get(i) == "tv" or tv.pid(s) in mine))]
        pre = _really_on(pre, btns, w.sent.get(key, []))
        if on is False:
            screen = {off for r, _p, off in btns if r != "box"}
            pre = [s for s in pre if not (s["t"] == "_off" and _off_key(s.get("how"), s.get("e"), s.get("v")) in screen)]
        not_net = _net(hass, room, sen)[1]
        pre = [s for s in pre if not (s["t"] == "off" and s.get("e") in not_net)]
        gone = {_off_key(s.get("how"), s.get("e"), s.get("v")) if s["t"] == "_off" else _step_off(s) for s in pre}
        went = {p for _r, p, off in btns if off in gone} | {tv.pid(s) for s in pre if s["t"] != "_off"}
        w.sent[key] = [p for p in w.sent.get(key, []) if p.removeprefix("tv:") not in went]
    w.used[key] = still + [x for x in _turned_on(src, new, _net(hass, room, sen)[1]) if not any(y[:3] == x[:3] for y in still)]
    w.cur[key] = src.get("id")
    w.names[key] = str(src.get("name") or "")
    if v.get("guest"):
        w.guest[key] = src.get("id")
    else:
        w.guest.pop(key, None)
    when = "sw" if was and on is not False else "tv"
    w.tasks[key] = hass.async_create_task(_run(hass, room, src, v, pre, when))


def _off(hass: HomeAssistant, cfg: dict[str, Any], v: dict[str, Any], src: dict[str, Any] | None) -> asyncio.Task:
    """TV off. What goes off is worked out, and the room forgotten, as it's tapped; the
    task sends it. The TV's own power button is left out when the TV is off already (its
    sensor says so, or the phone does: k = "isoff"): it would switch it back on."""
    w, key, room = _w(hass), _key(v), _room(cfg, v.get("room"))
    sen = tv.sense(hass, room)[0]
    not_net = _net(hass, room, sen)[1]
    offs = [x for x in w.used.get(key, []) if not (x[0] == "off" and x[1] in not_net)]
    if src is not None:
        offs += [x for x in _turned_on(src, tv.starts(hass, room, src, sen), not_net) if not any(y[:3] == x[:3] for y in offs)]
    if src is None and v.get("all"):
        # nothing is known to be on: every device the room's sources can switch off for certain,
        # and the TV's button, which is only sent if its sensor says it's on
        scr = {off for r, _p, off in _off_btns(hass, room, sen) if r == "tv"}
        for s2 in room.get("sources") or []:
            offs += [x for x in _turned_on(s2, tv.starts(hass, room, s2, sen), not_net) if (x[0] == "off" or _off_key(*x[:3]) in scr) and not any(y[:3] == x[:3] for y in offs)]
    power, legacy = _power(cfg, v.get("room"))
    # the source's leaving steps, then everything the room's toggles switch off
    # with the TV (what stays on has its playback stopped)
    todo = _leave_plan(offs, src, None, _pmap(power, src), legacy, "tv", chg=room.get("changeOff") is not False)[0]
    todo = [s for s in todo if not (s["t"] == "off" and s.get("e") in not_net)]
    btns = _off_btns(hass, room, sen)
    sent = w.sent.get(key, [])
    if key in w.cur or key in w.active or key in w.left:
        todo = _really_on(todo, btns, sent)
    else:  # nothing the dash started: an IR media player goes off only if something switched it on
        todo = [s for s in todo if not (s["t"] == "_off" and tv.ir_player(hass, s.get("e")) and not _guess(hass, s))]
        todo = _really_on(todo, btns, sent)
    screen = {off for r, _p, off in btns if r != "box"}
    who = tv.roles(hass, src or {}, todo, sen)
    known = _screen_btns(btns)
    mine = {i for i, s in enumerate(todo) if who.get(i) == "tv" or (s["t"] in ("press", "cmd", "off") and tv.pid(s) in known) or (s["t"] == "_off" and _off_key(s.get("how"), s.get("e"), s.get("v")) in screen)}
    if any(todo[i]["t"] != "_off" for i in mine):  # a leaving step does it: not the off button as well
        drop = {i for i in mine if todo[i]["t"] == "_off"}
        todo, mine = [s for i, s in enumerate(todo) if i not in drop], {i - sum(d < i for d in drop) for i in mine - drop}
    had = any(p.startswith("tv:") for p in sent)
    isoff = v.get("k") == "isoff"
    before = w.offs.get(key)
    w.forget(key)
    if had and not mine and not isoff and not (room.get("tvPower") or {}).get("keepOn"):
        _LOGGER.warning("Watch: %s has nothing that switches its TV off. Set Switched off by for the TV in Setup", room.get("name"))
    if had and not mine and not isoff:
        # nothing in Setup switches this TV off, so it's still on: the next source mustn't press its button
        w.sent[key] = [p for p in sent if p.startswith("tv:")]
    if isoff:
        w.pend.pop(key, None)
        w.boot.pop(key, None)

    async def go() -> None:
        if before and not before.done():
            await asyncio.wait({before})  # tapped twice: one after the other
        # its sensor first has to show whether the TV came on: the rest goes off meanwhile
        p = w.pend.get(key)
        late = bool(p and p["want"] and _tv_now(hass, key, room, sen)[1]) and not room.get("tvDiscrete")
        for i, st in sorted(enumerate(todo), key=lambda x: (late and x[0] in mine, x[0])):
            try:
                if i not in mine:
                    await run_step(hass, st)
                    continue
                if not isoff:
                    await _tv_check(hass, key, room, sen, False)
                on, wait = _tv_now(hass, key, room, sen)
                t = w.verify.get(key)
                if on is False and wait and not isoff and (t is None or t.done()):  # its off was only just sent: make sure of it
                    w.verify[key] = hass.async_create_background_task(_went_off(hass, key, room, sen, st), "Watch: did the TV go off")
                if isoff or on is False or (on is None and not had and not room.get("tvDiscrete")):
                    continue
                if "projector" in tv.words(hass, st):
                    await run_step(hass, st)
                    continue
                t = w.verify.pop(key, None)
                if t and not t.done():
                    t.cancel()
                await _tv_press(hass, key, room, sen, st, False)
                w.verify[key] = hass.async_create_background_task(_went_off(hass, key, room, sen, st), "Watch: did the TV go off")
            except Exception:  # noqa: BLE001 - one device must not stop the rest
                _LOGGER.warning("Watch: TV off step %s %s failed", st.get("t"), st.get("e"), exc_info=True)

    w.offs[key] = hass.async_create_task(go())
    _tell(hass)
    return w.offs[key]


async def _went_off(hass: HomeAssistant, key: str, room: dict[str, Any], sen: str | None, st: dict[str, Any]) -> None:
    """TV off was sent: if the TV's sensor still says it's on when it should have shown it, once more."""
    w = _w(hass)
    for _ in range(TV_TRIES):
        if not _may_retry(w, room, sen, False) or await _tv_shows(hass, key, room, sen, False, _window(w, sen or "", False)) is not False:
            return
        _LOGGER.info("Watch: the TV in room %s didn't go off, sending its power button once more", key)
        try:
            await _tv_press(hass, key, room, sen, st, False, again=True)
        except Exception:  # noqa: BLE001
            _LOGGER.warning("Watch: TV off failed", exc_info=True)


def _fix(hass: HomeAssistant, cfg: dict[str, Any], v: dict[str, Any], src: dict[str, Any]) -> None:
    """"No picture?" on the phone. k = "power": the TV didn't hear its power button: send it
    again, and the steps after it. k = "input": only the input and app steps again."""
    w, key, room = _w(hass), _key(v), _room(cfg, v.get("room"))
    sen = tv.sense(hass, room)[0]
    steps = tv.starts(hass, room, src, sen)
    who = tv.roles(hass, src, steps, sen)
    inputs = [i for i, s in enumerate(steps) if i not in who and s["t"] in ("input", "source", "app", "press", "cmd", "wait")]
    if v.get("k") == "power":
        if time.monotonic() - w.pressed.get(key, -99) < DOUBLE_TAP and not room.get("tvDiscrete"):  # a second tap, not a second look
            raise ValueError("The TV is still switching on")
        if sen and sen not in w.seen_off and tv.reading(hass, room, sen):
            w.stuck[sen] = True  # it says on, the person looking at the TV says it isn't, and it has never said off
        first = next((i for i, r in who.items() if r == "tv"), None)
        if first is None:
            first = next((i for i, s in enumerate(steps) if s["t"] == "on"), None)
        if first is None:
            raise ValueError(f"{src.get('name')} has no Turn on step in Setup")
        todo = [first] + [i for i in inputs if i > first]
    else:
        todo = [i for i in inputs if any(steps[j]["t"] != "wait" for j in inputs)]
        if not todo:
            raise ValueError(f"{src.get('name')} has no input or app step in Setup")
    _stop_tasks(w, key)
    w.cur[key] = src.get("id")
    w.tasks[key] = hass.async_create_task(_run(hass, room, src, v, [], "sw", todo))


async def _off_again(hass: HomeAssistant, cfg: dict[str, Any], v: dict[str, Any], src: dict[str, Any]) -> None:
    """"The TV is still on" on the phone, after TV off: its off button once more. The room
    stays off, so the dash and the TV agree again."""
    w, key, room = _w(hass), _key(v), _room(cfg, v.get("room"))
    sen = tv.sense(hass, room)[0]
    steps = tv.starts(hass, room, src, sen)
    st = next((steps[i] for i, r in tv.roles(hass, src, steps, sen).items() if r == "tv"), None)
    leave = _steps(src.get("exit"))
    out = next((leave[i] for i, r in tv.roles(hass, src, leave, sen).items() if r == "tv"), None)
    if out is None and st:
        if tv.ir_player(hass, st.get("e")):
            out = {"t": "_off", "how": "off", "e": st["e"]}
        elif _ent(st.get("offE")):
            out = {"t": "_off", "how": "press", "e": st["offE"]}
        elif st.get("offV"):
            out = {"t": "_off", "how": "cmd", "e": st["e"], "v": st["offV"]}
    if out is None:
        raise ValueError("Nothing in Setup switches this TV off. Set Switched off by for the TV in this room")
    if key in w.cur or key in w.active:
        return  # something was started meanwhile
    t = w.verify.pop(key, None)
    if t and not t.done():
        t.cancel()
    w.sent.pop(key, None)
    await _tv_press(hass, key, room, sen, out, False)
    w.verify[key] = hass.async_create_background_task(_went_off(hass, key, room, sen, out), "Watch: did the TV go off")


async def async_action(hass: HomeAssistant, cfg: dict[str, Any], action: str, v: dict[str, Any]) -> None:
    """start / key / vol / mute / fix / off, from a phone."""
    w = _w(hass)
    room = v.get("room")
    key = _key(v)
    if action == "start":
        src = _source(cfg, room, v.get("src"))
        if src is not None:
            _start(hass, cfg, v, src)
        return
    src = _source(cfg, room, w.cur.get(key) or w.active.get(key) or w.left.get(key) or v.get("src"))
    if action == "off":
        _stop_tasks(w, key, False)  # tapped twice: the first one's check goes on
        await asyncio.shield(_off(hass, cfg, v, src))
        return
    if src is None:
        return
    if action == "fix" and v.get("k") == "off":
        await _off_again(hass, cfg, v, src)
    elif action == "fix":
        _fix(hass, cfg, v, src)
    elif action == "key":
        k = v.get("k")
        rem = src.get("remote") if isinstance(src.get("remote"), dict) else {}
        re_ = _ent(rem.get("e"))
        plat = _platform(hass, re_) if re_ else ""
        kind = REMOTE_PLATFORM_KIND.get(plat, "")
        chosen = (rem.get("keys") or {}).get(k) if isinstance(rem.get("keys"), dict) and isinstance(k, str) else None
        if _direct(hass, chosen):
            await _direct_send(hass, chosen)
            return
        other = str(rem.get("dev") or "").startswith((step_options.BUILT, step_options.SIR, step_options.MP, "dev:", "own:"))
        if re_ and (
            (rem.get("kind") == "ir" and other)
            or (_dom(re_) == "remote" and not kind and (rem.get("kind") == "ir" or step_options.learns(hass, re_)))
            or (_dom(re_) == "media_player" and plat != "androidtv")
            or _dom(re_) not in ("remote", "media_player")
        ):
            await _ir_key(hass, re_, rem, k)
            return
        kind = kind or str(rem.get("kind") or "appletv")
        cmd = KEYS.get(kind, KEYS["appletv"]).get(k) if isinstance(k, str) else None
        custom = rem.get("keys") if isinstance(rem.get("keys"), dict) else {}
        cmd = custom.get(k) or cmd
        player = _ent(src.get("player"))
        if re_ and _dom(re_) == "media_player":
            code = custom.get(k) or (("input keyevent %d" % ADB_KEYS[k]) if k in ADB_KEYS else None)
            if code:
                await _call(hass, "androidtv", "adb_command", {"entity_id": re_, "command": code})
        elif k == "play" and player and not re_:
            await _call(hass, "media_player", "media_play_pause", {"entity_id": player})
        elif re_ and cmd:
            await _call(hass, "remote", "send_command", {"entity_id": re_, "command": cmd})
        elif player and k in ("rew", "ff"):
            await _call(hass, "media_player", "media_previous_track" if k == "rew" else "media_next_track", {"entity_id": player})
    elif action == "vol":
        ir = _ir_volume(hass, src)
        if ir:
            await _vol_key(hass, ir, "vup" if (v.get("d") or 1) > 0 else "vdn")
            return
        e = _ent(src.get("volume")) or _ent(src.get("player"))
        if e:
            await _call(hass, "media_player", "volume_up" if (v.get("d") or 1) > 0 else "volume_down", {"entity_id": e})
    elif action == "mute":
        ir = _ir_volume(hass, src)
        if ir:
            await _vol_key(hass, ir, "mute")
            return
        e = _ent(src.get("volume")) or _ent(src.get("player"))
        st = hass.states.get(e) if e else None
        if e:
            await _call(hass, "media_player", "volume_mute", {"entity_id": e, "is_volume_muted": not bool(st and st.attributes.get("is_volume_muted"))})
