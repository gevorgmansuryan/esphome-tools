"""Sidebar panel for LD2410 calibration on ESPHome devices."""

from pathlib import Path
from typing import Any

from homeassistant.auth.permissions.const import POLICY_READ
from homeassistant.components import frontend, panel_custom, websocket_api
from homeassistant.components.http import StaticPathConfig
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.typing import ConfigType

DOMAIN = "radar_calibration"
TITLE = "Radar Calibration"
PANEL_PATH = "radar-calibration"
ASSETS = "/radar_calibration-assets"
ICON_URL = f"{ASSETS}/icon.js?v=1.0.0"

# These controls distinguish the current package from earlier LD2410 firmware.
REQUIRED = {
    "sensor.calibration_session",
    "sensor.calibration_detections",
    "number.calibration_zone_mask",
    "switch.engineering_mode",
    "button.start_calibration",
    "button.stop_calibration",
    "button.reset_peaks",
    "button.apply_config",
}
PANEL_ENTITIES = (
    REQUIRED
    | {
        "sensor.last_radar_detection",
        "binary_sensor.auto_calibration_running",
        "binary_sensor.detection_presence",
        "select.distance_resolution",
        "number.move_margin",
        "number.still_margin",
    }
    | {
        f"{domain}.g{gate}_{kind}_{field}"
        for gate in range(9)
        for kind in ("move", "still")
        for domain, field in (
            ("sensor", "energy"),
            ("number", "threshold"),
            ("number", "margin"),
        )
    }
)


@websocket_api.websocket_command({"type": "radar_calibration/boards"})
@callback
def websocket_boards(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    """Match original package names within each device, including renamed entities."""
    groups: dict[str, dict[str, str]] = {}
    ambiguous: set[str] = set()
    can_read = connection.user.permissions.check_entity
    for entity in er.async_get(hass).entities.values():
        device_id = entity.device_id
        if (
            entity.platform != "esphome"
            or not device_id
            or entity.disabled_by
            or not entity.original_name
        ):
            continue
        key = entity.domain + "." + entity.original_name.lower().replace(" ", "_")
        if key not in PANEL_ENTITIES or not can_read(entity.entity_id, POLICY_READ):
            continue
        ids = groups.setdefault(device_id, {})
        if key in ids:
            ambiguous.add(device_id)
        ids[key] = entity.entity_id

    devices = dr.async_get(hass)
    boards = []
    for device_id, ids in groups.items():
        if device_id in ambiguous or not REQUIRED.issubset(ids):
            continue
        device = devices.async_get(device_id)
        if device and not device.disabled_by:
            name = device.name_by_user or device.name or "LD2410"
            boards.append({"id": device_id, "name": name, "ids": ids})
    connection.send_result(msg["id"], boards)


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """Serve only the bundled frontend files, once per Home Assistant run."""
    websocket_api.async_register_command(hass, websocket_boards)
    await hass.http.async_register_static_paths(
        [StaticPathConfig(ASSETS, str(Path(__file__).parent / "frontend"), False)]
    )
    return True


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Load the icon independently so the sidebar works before the panel opens."""
    frontend.add_extra_js_url(hass, ICON_URL)
    try:
        await panel_custom.async_register_panel(
            hass,
            frontend_url_path=PANEL_PATH,
            webcomponent_name="radar-calibration-panel",
            sidebar_title=TITLE,
            sidebar_icon="radarcal:radar",
            module_url=f"{ASSETS}/radar-calibration.js?v=1.0.1",
        )
    except Exception:
        frontend.remove_extra_js_url(hass, ICON_URL)
        raise
    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Remove the panel and icon loader when the integration is disabled."""
    frontend.async_remove_panel(hass, PANEL_PATH)
    frontend.remove_extra_js_url(hass, ICON_URL)
    return True
