"""WebSocket API for the config panel SPA (Milestone 7).

Commands (all under the ``ar_nspanel_pro/`` namespace) consumed by the
sidebar panel's frontend over ``hass.connection``:

* ``list``          — configured panels (device_id, name, model, sw_version, online)
* ``get_config``    — panels JSON + device config + ``revision`` for one panel
* ``validate``      — schema + geometry errors for a candidate panels doc ([] = ok)
* ``save_config``   — conflict-check → validate → persist file(s) → publish (ADMIN)
* ``get_icons``     — accepted icon names (kit glyph registry)
* ``get_themes``    — accepted theme names (schema enum)
* ``screenshot``    — ask the panel for a fresh screenshot and RETURN the PNG
* ``remote``        — remote-control a panel: wake / tap / page (debug view)
* ``notify``        — send (or clear) a notification on a panel (ADMIN)

Destructive commands (``save_config``, ``notify``) require an admin connection.
The others are read-only; the sidebar panel itself is already admin-gated.

Optimistic concurrency: ``get_config`` returns a ``revision`` (content hash of
the two on-disk files). ``save_config`` requires that revision back and rejects
with ``conflict: true`` when the disk state changed since the client loaded it,
so a stale tab can never silently overwrite a newer config. ``force: true``
bypasses the check deliberately (still admin-only).
"""

from __future__ import annotations

from datetime import datetime
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import asyncio
import base64
import logging
import time
from typing import Any

import voluptuous as vol

from homeassistant.components import mqtt, websocket_api
from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers.dispatcher import async_dispatcher_connect

from . import panel_config, release_access, residence_watch, step_options
from .timesync import get_timesync
from .adb import AdbError, get_adb
from .const import (
    ADB_DEFAULT_PORT,
    CONF_DEVICE_ID,
    DOMAIN,
    RESERVED_DEVICE_ID,
    base_topic,
    signal_screenshot,
)
from .notify_payload import MAX_NOTIFY_ACTIONS, async_build_notify_payload

_LOGGER = logging.getLogger(__name__)

#: How long to wait for the panel to answer a screenshot request. The panel
#: encodes a 480x480 PNG and pushes it over MQTT (~30-90KB), which is quick; this
#: is generous enough to survive a busy panel but short enough that a dead one
#: fails fast with a clear message instead of hanging the button.
SCREENSHOT_TIMEOUT = 12


@callback
def async_register(hass: HomeAssistant) -> None:
    """Register every WS command (idempotent — safe to call once at setup)."""
    websocket_api.async_register_command(hass, ws_list)
    websocket_api.async_register_command(hass, ws_step_options)
    websocket_api.async_register_command(hass, ws_watch_check)
    websocket_api.async_register_command(hass, ws_get_config)
    websocket_api.async_register_command(hass, ws_validate)
    websocket_api.async_register_command(hass, ws_save_config)
    websocket_api.async_register_command(hass, ws_get_icons)
    websocket_api.async_register_command(hass, ws_get_themes)
    websocket_api.async_register_command(hass, ws_screenshot)
    websocket_api.async_register_command(hass, ws_remote)
    websocket_api.async_register_command(hass, ws_notify)
    websocket_api.async_register_command(hass, ws_adb)
    websocket_api.async_register_command(hass, ws_adb_install)
    websocket_api.async_register_command(hass, ws_adb_install_file)
    websocket_api.async_register_command(hass, ws_app_latest)
    websocket_api.async_register_command(hass, ws_release_access)
    websocket_api.async_register_command(hass, ws_integration_latest)
    websocket_api.async_register_command(hass, ws_integration_update)
    websocket_api.async_register_command(hass, ws_delete_panel)
    websocket_api.async_register_command(hass, ws_set_license)
    websocket_api.async_register_command(hass, ws_request_license)
    websocket_api.async_register_command(hass, ws_panel_prefs)
    websocket_api.async_register_command(hass, ws_panel_prefs_backup)
    _LOGGER.debug("Registered %s websocket commands", DOMAIN)


def _bridge_for(hass: HomeAssistant, device_id: str):
    """Resolve the live :class:`PanelBridge` for a panel deviceId, if loaded."""
    for entry in hass.config_entries.async_entries(DOMAIN):
        if entry.data.get(CONF_DEVICE_ID) == device_id:
            return entry.runtime_data
    return None


@websocket_api.require_admin
@websocket_api.websocket_command({vol.Required("type"): "ar_nspanel_pro/list"})
@callback
def ws_list(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """List configured panels with liveness + firmware info."""
    panels: list[dict[str, Any]] = []
    for entry in hass.config_entries.async_entries(DOMAIN):
        device_id = entry.data.get(CONF_DEVICE_ID)
        if not device_id:
            continue
        bridge = entry.runtime_data
        info: dict[str, Any] = getattr(bridge, "sys_info", {}) or {}
        panels.append(
            {
                "device_id": device_id,
                "name": entry.title or device_id,
                "entry_id": entry.entry_id,
                # Device-registry id: what a service call targets, and what the
                # Notify tab needs to print a copyable example.
                "ha_device_id": getattr(bridge, "ha_device_id", None),
                "model": info.get("model"),
                # e.g. "shelly_wall_display": the editor shows that panel's own options
                "hardware": info.get("hardware"),
                "sw_version": info.get("version"),
                # Hardware serial (ro.serialno) — what a licence is issued
                # against, so the GUI must be able to show it even when the panel
                # is unlicensed, which is exactly when it is needed.
                "serial": info.get("serial"),
                # The panel's own verdict on its licence (advisory — see
                # PanelBridge._on_license).
                "license": getattr(bridge, "license", {}) or {},
                # Self-reported IP (from the retained sys/info topic) — handy in
                # the panel picker, and to pre-fill the ADB Setup tool.
                "ip": info.get("ip"),
                "online": bool(getattr(bridge, "available", False)),
                "loaded": bridge is not None,
            }
        )
    connection.send_result(msg["id"], {"panels": panels})


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ar_nspanel_pro/get_config",
        vol.Required("device_id"): str,
    }
)
@websocket_api.async_response
async def ws_get_config(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return the panels + device config for one panel (seeds on first use).

    Includes the current ``revision`` — the client must echo it to
    ``save_config`` (optimistic concurrency).
    """
    device_id = msg["device_id"]
    try:
        panels = await panel_config.async_load_or_seed(hass, device_id)
        device = await panel_config.async_load_or_seed_device(hass, device_id)
        revision = await panel_config.async_revision(hass, device_id)
    except Exception as err:  # noqa: BLE001
        connection.send_error(msg["id"], "read_failed", str(err))
        return
    connection.send_result(
        msg["id"],
        {
            "device_id": device_id,
            "panels": panels,
            "device": device,
            "revision": revision,
        },
    )


@websocket_api.websocket_command(
    {
        vol.Required("type"): "ar_nspanel_pro/validate",
        vol.Required("panels"): dict,
    }
)
@callback
def ws_validate(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Validate a candidate panels doc; return the (possibly empty) error list."""
    errors = panel_config.validate_panels(msg["panels"])
    connection.send_result(msg["id"], {"valid": not errors, "errors": errors})


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ar_nspanel_pro/save_config",
        vol.Required("device_id"): str,
        vol.Required("panels"): dict,
        vol.Required("revision"): str,
        vol.Optional("device"): dict,
        vol.Optional("force"): bool,
    }
)
@websocket_api.async_response
async def ws_save_config(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Conflict-check → validate → persist → publish.

    Rejects (without writing or publishing anything) when:
    * ``revision`` no longer matches the on-disk state (``conflict: true``) —
      unless ``force: true``;
    * the panels doc fails schema/geometry validation.

    On success the result carries the NEW ``revision`` for the client to adopt.
    """
    device_id = msg["device_id"]
    panels = msg["panels"]

    # 1) freshness — never let a stale tab clobber a newer config
    current_rev = await panel_config.async_revision(hass, device_id)
    if not msg.get("force") and msg["revision"] != current_rev:
        connection.send_result(
            msg["id"],
            {
                "saved": False,
                "conflict": True,
                "revision": current_rev,
                "errors": [
                    "conflict: config changed since you loaded it — reload "
                    "the latest config and re-apply your changes"
                ],
            },
        )
        return

    # 2) validity
    errors = panel_config.validate_panels(panels)
    if errors:
        connection.send_result(msg["id"], {"saved": False, "errors": errors})
        return

    bridge = _bridge_for(hass, device_id)
    if bridge is None:
        connection.send_error(
            msg["id"], "unknown_device", f"No loaded panel for '{device_id}'"
        )
        return

    try:
        await panel_config.async_write_panels(hass, device_id, panels)
        if isinstance(msg.get("device"), dict):
            await panel_config.async_write_device(hass, device_id, msg["device"])
        # Re-reads from disk, re-validates, publishes retained config/*, reloads.
        push_errors = await bridge.async_push_config()
        new_rev = await panel_config.async_revision(hass, device_id)
    except Exception as err:  # noqa: BLE001
        connection.send_error(msg["id"], "save_failed", str(err))
        return

    if push_errors:
        connection.send_result(msg["id"], {"saved": False, "errors": push_errors})
        return
    connection.send_result(
        msg["id"], {"saved": True, "errors": [], "revision": new_rev}
    )


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ar_nspanel_pro/set_license",
        vol.Required("device_id"): str,
        # "" clears the licence (revocation). Any other string is handed to the
        # panel untouched — HA deliberately does not parse or pre-validate the
        # JWT: there is exactly ONE verifier, in native code on the panel, and a
        # second opinion here could only ever disagree with the one that counts.
        vol.Required("jwt"): str,
    }
)
@websocket_api.async_response
async def ws_set_license(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Store a licence with the device config and publish it to the panel."""
    device_id = msg["device_id"]
    jwt = msg["jwt"].strip()

    bridge = _bridge_for(hass, device_id)
    if bridge is None:
        connection.send_error(msg["id"], "not_loaded", f"panel {device_id} is not loaded")
        return

    try:
        device_cfg = await panel_config.async_read_device(hass, device_id)
        if jwt:
            device_cfg["license"] = jwt
        else:
            device_cfg.pop("license", None)
        await panel_config.async_write_device(hass, device_id, device_cfg)
        await bridge.async_publish_license(jwt)
    except Exception as err:  # noqa: BLE001
        connection.send_error(msg["id"], "write_failed", str(err))
        return

    # The panel answers on sys/license once its verifier has run; the GUI picks
    # that up through the normal list refresh rather than blocking here, because
    # an offline panel would otherwise hang the dialog until a timeout.
    connection.send_result(msg["id"], {"saved": True, "device_id": device_id})


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ar_nspanel_pro/request_license",
        vol.Required("device_id"): str,
        #: Who the panel belongs to / how to reach them — passed to the licence
        #: server so a queued request is recognisable in the approval queue.
        vol.Optional("client"): str,
        vol.Optional("email"): str,
    }
)
@websocket_api.async_response
async def ws_request_license(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Ask the AR Smart Home licence server for this panel's key.

    Home Assistant does the round trip (the panel has no credentials and may
    have no internet). A queued request is a normal answer — the bridge keeps
    re-checking and installs the key as soon as it is approved.
    """
    bridge = _bridge_for(hass, msg["device_id"])
    if bridge is None:
        connection.send_error(
            msg["id"], "not_loaded", f"panel {msg['device_id']} is not loaded"
        )
        return
    try:
        result = await bridge.async_request_license(
            client=msg.get("client"), email=msg.get("email")
        )
    except Exception as err:  # noqa: BLE001
        connection.send_error(msg["id"], "request_failed", str(err))
        return
    connection.send_result(msg["id"], result)


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ar_nspanel_pro/panel_prefs",
        vol.Required("device_id"): str,
    }
)
@callback
def ws_panel_prefs(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """What the customer changed on the panel (Device Setup > Read from panel).

    ``prefs`` is empty when the panel hasn't reported yet (app older than 4.6.4,
    or never connected since).
    """
    bridge = _bridge_for(hass, msg["device_id"])
    if bridge is None:
        connection.send_error(msg["id"], "unknown_device", f"No loaded panel for '{msg['device_id']}'")
        return
    connection.send_result(
        msg["id"],
        {"prefs": dict(bridge.panel_prefs), "online": bool(bridge.available)},
    )


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ar_nspanel_pro/panel_prefs_backup",
        vol.Required("device_id"): str,
        vol.Required("action"): vol.In(["get", "save", "restore", "clear"]),
    }
)
@websocket_api.async_response
async def ws_panel_prefs_backup(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Customer settings backup (Device page > Customer settings).

    ``save`` keeps what the panel last reported (the customer's gear choices,
    raw) in Home Assistant; ``restore`` sends it back to the panel, which
    reloads with it — after an update, a reset or on a replacement panel.
    """
    device_id = msg["device_id"]
    bridge = _bridge_for(hass, device_id)
    if bridge is None:
        connection.send_error(msg["id"], "unknown_device", f"No loaded panel for '{device_id}'")
        return
    action = msg["action"]
    live = dict(bridge.panel_prefs)
    try:
        if action == "save":
            raw = live.get("raw")
            if not isinstance(raw, dict):
                connection.send_error(
                    msg["id"],
                    "no_report",
                    "The panel hasn't sent its settings yet. It needs panel app 4.8.1 or newer, connected once.",
                )
                return
            backup = {
                "saved": int(time.time() * 1000),
                "reported": live.get("at"),
                "style": live.get("style") or "",
                "raw": raw,
                "report": {k: live.get(k) for k in ("residence", "device", "brightness")},
            }
            await panel_config.async_write_prefs_backup(hass, device_id, backup)
        elif action == "clear":
            await panel_config.async_write_prefs_backup(hass, device_id, None)
        elif action == "restore":
            backup = await panel_config.async_read_prefs_backup(hass, device_id)
            if not backup or not isinstance(backup.get("raw"), dict):
                connection.send_error(msg["id"], "no_backup", "There is no saved backup for this panel yet.")
                return
            if not bridge.available:
                connection.send_error(msg["id"], "offline", "The panel is offline. Restore once it is back online.")
                return
            await bridge.async_cmd("restore_prefs", backup["raw"])
    except OSError as err:
        connection.send_error(msg["id"], "storage_failed", str(err))
        return
    connection.send_result(
        msg["id"],
        {
            "backup": await panel_config.async_read_prefs_backup(hass, device_id),
            "prefs": live,
            "online": bool(bridge.available),
        },
    )


@websocket_api.websocket_command({vol.Required("type"): "ar_nspanel_pro/get_icons"})
@callback
def ws_get_icons(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    connection.send_result(msg["id"], {"icons": panel_config.icon_names()})


@websocket_api.websocket_command({vol.Required("type"): "ar_nspanel_pro/get_themes"})
@callback
def ws_get_themes(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    connection.send_result(msg["id"], {"themes": panel_config.theme_names()})


#: The panel is 480x480 at mdpi (dp == px), so a tap coordinate is simply a pixel
#: in that square. Anything outside is a bug in the caller, not something to
#: forward to the panel.
PANEL_PX = 480


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ar_nspanel_pro/remote",
        vol.Required("device_id"): str,
        vol.Required("action"): vol.In(("wake", "tap", "page")),
        #: tap
        vol.Optional("x"): vol.All(vol.Coerce(float), vol.Range(min=0, max=PANEL_PX)),
        vol.Optional("y"): vol.All(vol.Coerce(float), vol.Range(min=0, max=PANEL_PX)),
        vol.Optional("ms"): vol.All(vol.Coerce(int), vol.Range(min=20, max=2000)),
        #: page — relative (delta) or absolute (index)
        vol.Optional("delta"): vol.All(vol.Coerce(int), vol.Range(min=-20, max=20)),
        vol.Optional("index"): vol.All(vol.Coerce(int), vol.Range(min=0, max=99)),
    }
)
@websocket_api.async_response
async def ws_remote(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Drive a panel from the config UI's remote-control view (debug).

    Deliberately a SMALL surface — wake, a single tap, and page navigation. No
    gesture forwarding: the point is to poke the UI from a browser while
    developing, not to reimplement a touchscreen over MQTT.

    A tap is injected on the panel as a real MotionEvent inside the app's own
    window (``cmd/touch`` → RemoteTouchModule), so it behaves exactly like a
    finger — including waking the screensaver's activity timer.
    """
    device_id = msg["device_id"]
    bridge = _bridge_for(hass, device_id)
    if bridge is None:
        connection.send_error(
            msg["id"], "not_found", f"panel '{device_id}' is not loaded"
        )
        return
    if not bridge.available:
        connection.send_error(msg["id"], "offline", f"panel '{device_id}' is offline")
        return

    action = msg["action"]
    if action == "wake":
        await bridge.async_cmd("wake")
    elif action == "tap":
        if "x" not in msg or "y" not in msg:
            connection.send_error(msg["id"], "bad_request", "tap needs x and y")
            return
        payload: dict[str, Any] = {"x": msg["x"], "y": msg["y"]}
        if "ms" in msg:
            payload["ms"] = msg["ms"]
        await bridge.async_cmd("touch", payload)
    else:  # page
        if "delta" in msg:
            await bridge.async_cmd("page", {"delta": msg["delta"]})
        elif "index" in msg:
            await bridge.async_cmd("page", {"index": msg["index"]})
        else:
            connection.send_error(msg["id"], "bad_request", "page needs delta or index")
            return

    connection.send_result(msg["id"], {"sent": action})


def _png_result(png: bytes | None, ts: float | None) -> dict[str, Any]:
    """Inline PNG payload for the SPA (a data: URL drops straight into an <img>)."""
    if not png:
        return {"image": None, "ts": None, "bytes": 0}
    return {
        "image": "data:image/png;base64," + base64.b64encode(png).decode("ascii"),
        "ts": ts,
        "bytes": len(png),
    }


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ar_nspanel_pro/screenshot",
        vol.Required("device_id"): str,
        #: False (default) → return the LAST screenshot we already hold, without
        #: touching the panel. True → ask the panel for a fresh one and wait.
        vol.Optional("refresh", default=False): bool,
    }
)
@websocket_api.async_response
async def ws_screenshot(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return the panel's screenshot, cached or freshly captured.

    Two modes on purpose. Opening the config page must NOT wake every panel it
    shows, so the default just hands back the frame the bridge already holds
    (``image: null`` when there is none yet). ``refresh: true`` is the explicit
    user action: it publishes ``cmd/screenshot`` and waits for the panel's reply.

    The integration already has a ``screenshot`` service and a camera entity, but
    neither is usable straight from the SPA: the service is device-targeted (the
    SPA knows our ``device_id``, not HA's device-registry id) and the camera would
    mean resolving an entity_id and juggling an access token. Returning the bytes
    on the websocket the SPA is already authenticated on keeps this to one round
    trip.

    On refresh we wait for a screenshot NEWER than the one we hold
    (``screenshot_ts`` changes), so a stale cached frame can never be passed off
    as a fresh capture.
    """
    device_id = msg["device_id"]
    bridge = _bridge_for(hass, device_id)
    if bridge is None:
        connection.send_error(
            msg["id"], "not_found", f"panel '{device_id}' is not loaded"
        )
        return

    if not msg["refresh"]:
        connection.send_result(
            msg["id"], _png_result(bridge.screenshot_png, bridge.screenshot_ts)
        )
        return

    if not bridge.available:
        connection.send_error(msg["id"], "offline", f"panel '{device_id}' is offline")
        return

    before = bridge.screenshot_ts
    fresh = asyncio.Event()

    @callback
    def _on_shot() -> None:
        if bridge.screenshot_ts != before:
            fresh.set()

    unsub = async_dispatcher_connect(hass, signal_screenshot(device_id), _on_shot)
    try:
        await bridge.async_screenshot()
        try:
            async with asyncio.timeout(SCREENSHOT_TIMEOUT):
                await fresh.wait()
        except TimeoutError:
            connection.send_error(
                msg["id"],
                "timeout",
                f"panel '{device_id}' did not answer within {SCREENSHOT_TIMEOUT}s",
            )
            return
    finally:
        unsub()

    connection.send_result(
        msg["id"], _png_result(bridge.screenshot_png, bridge.screenshot_ts)
    )


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ar_nspanel_pro/notify",
        vol.Required("device_id"): str,
        #: "send" builds a notification, "clear" takes one (or all) away.
        vol.Required("action"): vol.In(("send", "clear")),
        #: The NOTIFICATION's id. Deliberately not called `id`: in this API that
        #: name belongs to the WebSocket envelope (an int), and a notification
        #: called "washer" would corrupt the frame every reply is keyed by.
        vol.Optional("notify_id"): str,
        vol.Optional("title"): str,
        vol.Optional("message"): str,
        vol.Optional("icon"): str,
        vol.Optional("image"): str,
        vol.Optional("level"): vol.In(("info", "success", "warning", "error")),
        vol.Optional("priority"): vol.In(("normal", "high")),
        vol.Optional("sound"): str,
        vol.Optional("speak"): str,
        vol.Optional("tts_engine"): str,
        vol.Optional("language"): str,
        vol.Optional("timeout"): vol.All(vol.Coerce(int), vol.Range(min=0, max=3600)),
        vol.Optional("actions"): vol.All(
            [
                vol.Schema(
                    {
                        vol.Required("id"): str,
                        vol.Optional("label"): str,
                        vol.Optional("icon"): str,
                        # Inline action(s) to run on press — same as the service.
                        vol.Optional("on_press"): object,
                    }
                )
            ],
            vol.Length(max=MAX_NOTIFY_ACTIONS),
        ),
    }
)
@websocket_api.async_response
async def ws_notify(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Send a notification to a panel from the config UI's Notify composer.

    Admin-only, like ``save_config``: this puts words on a screen in someone's
    home and can ring its speaker.

    The heavy lifting (rendering ``speak`` to a TTS url, resolving a media-source
    ``sound``) is the SAME code the ``ar_nspanel_pro.notify`` service uses, so
    the composer cannot drift from the service it is a front-end for.
    """
    device_id = msg["device_id"]
    bridge = _bridge_for(hass, device_id)
    if bridge is None:
        connection.send_error(
            msg["id"], "not_found", f"panel '{device_id}' is not loaded"
        )
        return

    if msg["action"] == "clear":
        payload = {"id": msg["notify_id"]} if msg.get("notify_id") else {}
        await bridge.async_cmd("notify_clear", payload)
        connection.send_result(msg["id"], {"sent": "clear"})
        return

    # An offline panel would swallow this silently: `cmd/*` is non-retained, so
    # the notification would simply never exist. Say so instead.
    if not bridge.available:
        connection.send_error(msg["id"], "offline", f"panel '{device_id}' is offline")
        return

    # `notify_id` → `id` on the way into the shared builder, which speaks the
    # service's vocabulary.
    data = {k: v for k, v in msg.items() if k not in ("id", "type", "action", "device_id")}
    if "notify_id" in data:
        data["id"] = data.pop("notify_id")

    try:
        built = await async_build_notify_payload(hass, data)
    except ServiceValidationError as err:
        connection.send_error(msg["id"], "bad_request", str(err))
        return

    payload = built.payload
    if not payload.get("title") and not payload.get("message") and not payload.get("sound"):
        connection.send_error(
            msg["id"], "bad_request", "nothing to show and nothing to play"
        )
        return

    if payload.get("id"):
        bridge.arm_notification_on_press(payload["id"], built.on_press)
    await bridge.async_cmd("notify", payload)
    connection.send_result(msg["id"], {"sent": "notify", "spoken": bool(msg.get("speak"))})


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ar_nspanel_pro/adb",
        #: What to do over ADB. Deliberately a FIXED verb set — the SPA's Setup
        #: tool, not an arbitrary shell (this can install software and type
        #: passwords onto a device on the LAN).
        vol.Required("action"): vol.In(
            (
                "probe",
                "keyevent",
                "text",
                "notifications",
                "meminfo",
                "set_home",
                "unset_home",
                "reboot",
                "hdl_takeover",
                "hdl_restore",
                "home_ar",
                "home_vendor",
                "boot_check",
                "optimise",
                "unoptimise",
                "camera_check",
                "uninstall",
                "reset_app",
                "kiosk_lock",
                "kiosk_unlock",
                "time_status",
                "set_time",
            )
        ),
        #: The panel's ADB endpoint. This tool runs BEFORE a panel is configured
        #: (no MQTT deviceId yet), so the address is supplied by the operator, not
        #: derived from a config entry.
        vol.Required("host"): str,
        vol.Optional("port", default=ADB_DEFAULT_PORT): vol.All(
            vol.Coerce(int), vol.Range(min=1, max=65535)
        ),
        #: keyevent — Android keycode (26=power, 4=back, 3=home).
        vol.Optional("code"): vol.All(vol.Coerce(int), vol.Range(min=0, max=999)),
        #: text — string to type via ``input text``.
        vol.Optional("text"): str,
        #: set_time — time zone (IANA), a local date-time "YYYY-MM-DDTHH:MM[:SS]"
        #: in that zone (absent = Home Assistant's clock), internet time on/off,
        #: and the nightly 03:00 check on/off.
        vol.Optional("tz"): str,
        vol.Optional("when"): str,
        vol.Optional("auto"): bool,
        vol.Optional("daily"): bool,
    }
)
@websocket_api.async_response
async def ws_adb(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Drive a panel over ADB-over-TCP from the config UI's Setup/Update tool.

    Admin-only. Speaks ADB directly from HA (pure-python ``adb-shell``), so the
    first call to a fresh panel raises ``auth`` until the operator taps "Allow
    USB debugging?" on the panel screen. Every failure comes back as a WS error
    with a stable ``code`` (``auth`` / ``connect`` / ``no_release`` / …) so the
    SPA can show a specific hint.
    """
    adb = get_adb(hass)
    action = msg["action"]
    host = msg["host"]
    port = msg["port"]
    try:
        if action == "probe":
            res = await adb.async_probe(host, port)
        elif action == "keyevent":
            if "code" not in msg:
                connection.send_error(msg["id"], "bad_request", "keyevent needs a code")
                return
            res = await adb.async_keyevent(host, port, msg["code"])
        elif action == "text":
            res = await adb.async_text(host, port, msg.get("text", ""))
        elif action == "notifications":
            res = await adb.async_expand_notifications(host, port)
        elif action == "meminfo":
            res = await adb.async_meminfo(host, port)
        elif action == "set_home":
            res = await adb.async_set_home(host, port)
        elif action == "unset_home":
            res = await adb.async_unset_home(host, port)
        elif action == "hdl_takeover":
            res = await adb.async_hdl_takeover(host, port)
        elif action == "hdl_restore":
            res = await adb.async_hdl_restore(host, port)
        elif action == "home_ar":
            res = await adb.async_home_ar(host, port)
        elif action == "home_vendor":
            res = await adb.async_home_vendor(host, port)
        elif action == "boot_check":
            res = await adb.async_boot_check(host, port)
        elif action in ("optimise", "unoptimise"):
            res = await adb.async_optimise(host, port, undo=action == "unoptimise")
        elif action == "camera_check":
            # text = the camera's RTSP URL (as typed in Device Setup > RTSP cameras)
            if not msg.get("text"):
                connection.send_error(msg["id"], "bad_request", "camera_check needs the camera's RTSP URL")
                return
            res = await adb.async_camera_check(host, port, msg["text"])
        elif action == "uninstall":
            res = await adb.async_uninstall(host, port)
        elif action == "reset_app":
            res = await adb.async_reset_app(host, port)
        elif action in ("kiosk_lock", "kiosk_unlock"):
            res = await adb.async_kiosk(host, port, action == "kiosk_lock")
        elif action == "time_status":
            res = await adb.async_time_status(host, port)
            res["daily"] = get_timesync(hass).is_on(host)
            res["ha_tz"] = hass.config.time_zone
        elif action == "set_time":
            tz = msg.get("tz") or hass.config.time_zone
            epoch = None
            if msg.get("when"):
                try:
                    local = datetime.fromisoformat(msg["when"]).replace(tzinfo=ZoneInfo(tz))
                except (ValueError, KeyError, ZoneInfoNotFoundError) as err:
                    connection.send_error(msg["id"], "bad_request", f"Can't read that date/time: {err}")
                    return
                epoch = local.timestamp()
            res = await adb.async_set_time(host, port, tz, epoch, msg.get("auto"))
            if "daily" in msg:
                await get_timesync(hass).async_set(host, port, tz, bool(msg["daily"]))
            res["daily"] = get_timesync(hass).is_on(host)
            res["ha_tz"] = hass.config.time_zone
        else:  # reboot
            res = await adb.async_reboot(host, port)
    except AdbError as err:
        connection.send_error(msg["id"], err.code, str(err))
        return
    except Exception as err:  # noqa: BLE001 — never leak a raw traceback to the SPA
        _LOGGER.exception("ADB %s failed", action)
        connection.send_error(msg["id"], "adb_error", str(err))
        return

    connection.send_result(msg["id"], {"ok": True, **res})


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ar_nspanel_pro/adb_install",
        vol.Required("host"): str,
        vol.Optional("port", default=ADB_DEFAULT_PORT): vol.All(
            vol.Coerce(int), vol.Range(min=1, max=65535)
        ),
    }
)
@websocket_api.async_response
async def ws_adb_install(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Install/update the app, STREAMING step-by-step progress to the SPA.

    Modelled as a subscription so the SPA can render a LIVE log (installing over
    ADB is slow — download on-device + ``pm install`` — and a silent spinner is a
    bad first-run experience). It confirms the subscription, emits one ``progress``
    event per step, then a final ``done`` (with the result) or ``error`` event.
    """
    mid = msg["id"]
    adb = get_adb(hass)

    @callback
    def emit(
        message: str | None,
        level: str = "info",
        *,
        pct: float | None = None,
        stage: str | None = None,
        detail: str | None = None,
    ) -> None:
        """A log line (message) and/or a progress-bar tick (pct/stage/detail)."""
        ev: dict[str, Any] = {"step": "progress", "level": level, "message": message}
        if pct is not None:
            ev["pct"] = pct
        if stage is not None:
            ev["stage"] = stage
        if detail is not None:
            ev["detail"] = detail
        connection.send_message(websocket_api.event_message(mid, ev))

    # Register as a subscription (no-op unsub) so the client can unsubscribe
    # cleanly once it sees the terminal event.
    connection.subscriptions[mid] = lambda: None
    connection.send_result(mid)

    try:
        res = await adb.async_install_latest(msg["host"], msg["port"], emit)
        connection.send_message(
            websocket_api.event_message(mid, {"step": "done", "result": res})
        )
    except AdbError as err:
        connection.send_message(
            websocket_api.event_message(
                mid, {"step": "error", "code": err.code, "message": str(err)}
            )
        )
    except Exception as err:  # noqa: BLE001
        _LOGGER.exception("ADB install failed")
        connection.send_message(
            websocket_api.event_message(
                mid, {"step": "error", "code": "adb_error", "message": str(err)}
            )
        )


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ar_nspanel_pro/adb_install_file",
        vol.Required("host"): str,
        vol.Optional("port", default=ADB_DEFAULT_PORT): vol.All(
            vol.Coerce(int), vol.Range(min=1, max=65535)
        ),
        vol.Required("key"): str,
    }
)
@websocket_api.async_response
async def ws_adb_install_file(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Install an APK dropped into Device Setup (uploaded first to
    /api/ar_nspanel_pro/apk_upload), streaming progress like adb_install."""
    mid = msg["id"]
    adb = get_adb(hass)

    @callback
    def emit(
        message: str | None,
        level: str = "info",
        *,
        pct: float | None = None,
        stage: str | None = None,
        detail: str | None = None,
    ) -> None:
        ev: dict[str, Any] = {"step": "progress", "level": level, "message": message}
        if pct is not None:
            ev["pct"] = pct
        if stage is not None:
            ev["stage"] = stage
        if detail is not None:
            ev["detail"] = detail
        connection.send_message(websocket_api.event_message(mid, ev))

    connection.subscriptions[mid] = lambda: None
    connection.send_result(mid)

    try:
        res = await adb.async_install_file(msg["host"], msg["port"], msg["key"], emit)
        connection.send_message(
            websocket_api.event_message(mid, {"step": "done", "result": res})
        )
    except AdbError as err:
        connection.send_message(
            websocket_api.event_message(
                mid, {"step": "error", "code": err.code, "message": str(err)}
            )
        )
    except Exception as err:  # noqa: BLE001
        _LOGGER.exception("ADB install from file failed")
        connection.send_message(
            websocket_api.event_message(
                mid, {"step": "error", "code": "adb_error", "message": str(err)}
            )
        )


@websocket_api.require_admin
@websocket_api.websocket_command({vol.Required("type"): "ar_nspanel_pro/app_latest"})
@websocket_api.async_response
async def ws_app_latest(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Latest available app version (from the GitHub release) — no device needed.

    The Setup tool calls this to tell the operator whether the app installed on
    the panel is already up to date or an update is available.
    """
    try:
        res = await get_adb(hass).async_latest_version()
    except AdbError as err:
        connection.send_error(msg["id"], err.code, str(err))
        return
    except Exception as err:  # noqa: BLE001
        connection.send_error(msg["id"], "github", str(err))
        return
    connection.send_result(msg["id"], {"ok": True, **res})


# --- private release access (ADMIN) ------------------------------------------
#
# The GitHub token for a private repo. Stored in HA only; the config UI shows it
# behind a hidden unlock and never gets the token back, only a masked form.


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ar_nspanel_pro/release_access",
        vol.Required("action"): vol.In(["status", "set", "clear"]),
        vol.Optional("token"): str,
    }
)
@websocket_api.async_response
async def ws_release_access(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    try:
        if msg["action"] == "set":
            res = await release_access.async_set_token(hass, msg.get("token") or "")
        elif msg["action"] == "clear":
            res = await release_access.async_clear_token(hass)
        else:
            res = release_access.status(hass)
    except release_access.ReleaseError as err:
        connection.send_error(msg["id"], err.code, str(err))
        return
    connection.send_result(msg["id"], res)


@websocket_api.require_admin
@websocket_api.websocket_command({vol.Required("type"): "ar_nspanel_pro/integration_latest"})
@websocket_api.async_response
async def ws_integration_latest(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Installed integration version, and the latest private release (if a token is saved)."""
    try:
        res = await release_access.async_integration_latest(hass)
    except release_access.ReleaseError:
        res = {
            "installed": await release_access.async_installed_version(hass),
            "latest": None,
            "tag": None,
            "update": False,
        }
    connection.send_result(msg["id"], res)


@websocket_api.require_admin
@websocket_api.websocket_command({vol.Required("type"): "ar_nspanel_pro/integration_update"})
@websocket_api.async_response
async def ws_integration_update(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Install the latest private release of this integration (restart needed)."""
    try:
        res = await release_access.async_update_integration(hass)
    except release_access.ReleaseError as err:
        # Same wording with or without a token, so the screen gives nothing away.
        if err.code in ("no_token", "bad_token", "no_release", "github"):
            connection.send_error(msg["id"], "unreachable", "Couldn't reach the integration release. Try again later.")
        else:
            connection.send_error(msg["id"], err.code, str(err))
        return
    except OSError as err:
        connection.send_error(msg["id"], "install", f"Couldn't replace the integration files: {err}")
        return
    connection.send_result(msg["id"], res)


# --- delete a panel (ADMIN, explicit confirmation) ---------------------------
#
# Removes a panel completely: its config entry, EVERY retained MQTT topic under
# its ``{TOPIC_PREFIX}/{device_id}`` namespace (config + state the integration
# published AND avail/event/sys the panel published), and its on-disk config
# files. Used to evict a panel that auto-discovery surfaced by mistake — e.g. a
# remote panel that connected to the broker and got listed here.
#
# ``confirm`` MUST equal the device_id: a mistyped/foreign id can't delete the
# wrong panel. Removing the entry first unloads the bridge, so nothing
# republishes retained topics while we clear them.


async def _clear_retained(hass: HomeAssistant, device_id: str) -> list[str]:
    """Publish an empty retained payload to every retained topic under the
    panel's namespace, clearing them from the broker. Returns the topics hit."""
    wild = f"{base_topic(device_id)}/#"
    topics: set[str] = set()

    @callback
    def _collect(m: mqtt.ReceiveMessage) -> None:
        # Retained topics arrive right after SUBACK; a real (non-empty) retained
        # payload is one we need to clear. Empty payload = already cleared.
        if m.retain and m.payload not in (b"", ""):
            topics.add(m.topic)

    unsub = await mqtt.async_subscribe(hass, wild, _collect)
    try:
        # Give the broker a beat to replay all retained messages.
        await asyncio.sleep(1.5)
    finally:
        unsub()
    for topic in sorted(topics):
        await mqtt.async_publish(hass, topic, "", retain=True)
    return sorted(topics)


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ar_nspanel_pro/delete_panel",
        vol.Required("device_id"): str,
        # Must equal device_id — an explicit, typed confirmation.
        vol.Required("confirm"): str,
    }
)
@websocket_api.async_response
async def ws_delete_panel(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Evict a panel: remove its config entry, clear its retained MQTT topics,
    and delete its on-disk config files. Requires ``confirm == device_id``."""
    device_id = msg["device_id"]
    if msg["confirm"] != device_id:
        connection.send_error(
            msg["id"],
            "not_confirmed",
            "confirmation must repeat the panel's id exactly",
        )
        return
    if device_id == RESERVED_DEVICE_ID:
        connection.send_error(msg["id"], "reserved", "that id is reserved")
        return
    try:
        panel_config.panels_path(hass, device_id)  # refuses an id that isn't a plain name
    except ValueError as err:
        connection.send_error(msg["id"], "invalid_id", str(err))
        return

    # 1) Remove the config entry first — this unloads the bridge, so it stops
    #    republishing retained config/state while we clear the broker.
    entry_removed = False
    for entry in hass.config_entries.async_entries(DOMAIN):
        if entry.data.get(CONF_DEVICE_ID) == device_id:
            await hass.config_entries.async_remove(entry.entry_id)
            entry_removed = True
            break

    # 2) Clear every retained topic under the panel's namespace.
    try:
        topics_cleared = await _clear_retained(hass, device_id)
    except Exception as err:  # noqa: BLE001
        _LOGGER.warning("delete_panel: clearing retained failed: %s", err)
        topics_cleared = []

    # 3) Delete the on-disk config files.
    files_deleted = await panel_config.async_delete(hass, device_id)

    _LOGGER.info(
        "delete_panel %s: entry_removed=%s, %d retained topics cleared, files=%s",
        device_id,
        entry_removed,
        len(topics_cleared),
        files_deleted,
    )
    connection.send_result(
        msg["id"],
        {
            "ok": True,
            "device_id": device_id,
            "entry_removed": entry_removed,
            "topics_cleared": topics_cleared,
            "files_deleted": files_deleted,
        },
    )


@websocket_api.require_admin
@websocket_api.websocket_command({vol.Required("type"): "ar_nspanel_pro/step_options", vol.Required("entity_id"): str, vol.Required("kind"): vol.In(("input", "app", "cmd"))})
@websocket_api.async_response
async def ws_step_options(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]) -> None:
    """Residence Watch editor: what a step can pick for this device (inputs, apps, keys)."""
    try:
        connection.send_result(msg["id"], await step_options.options(hass, msg["entity_id"], msg["kind"]))
    except Exception as err:  # noqa: BLE001
        connection.send_error(msg["id"], "step_options", str(err) or "Couldn't read that device")


@websocket_api.require_admin
@websocket_api.websocket_command({vol.Required("type"): "ar_nspanel_pro/watch_check", vol.Required("room"): dict})
@callback
def ws_watch_check(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]) -> None:
    """Residence Watch editor: how this room's TV is switched on and followed, and what each source does."""
    try:
        connection.send_result(msg["id"], residence_watch.check(hass, msg["room"]))
    except Exception as err:  # noqa: BLE001 - a half-filled editor
        connection.send_error(msg["id"], "watch_check", str(err) or "Couldn't check that room")
