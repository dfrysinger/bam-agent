"""Config-driven multi-printer, smart-plug, AMS-cache, and bsgui adapter.

Public-repo clean: all printer endpoints, plug IDs, capabilities, and optional
external video-mode file paths come from BAM_PRINTERS_CONFIG (or localhost
defaults). Never hardcodes personal hostnames, entity IDs, paths, or secrets.
"""
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from workspace import filaments

DEFAULT_CONFIG_PATH = os.path.expanduser("~/.bam-agent/printers.json")
DEFAULT_AMS_CACHE_PATH = os.path.expanduser("~/.bam-agent/ams_cache.json")
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
BUSY_STATES = frozenset({"RUNNING", "PREPARE", "PAUSE", "PAUSED", "SLICING"})
_SAFE_ARCHIVE_ID_RE = re.compile(r"^[A-Za-z0-9._-]+$")

STAGE_NAMES = {
    0: "Printing",
    1: "Auto bed leveling",
    2: "Heatbed preheating",
    3: "Sweeping XY mech",
    4: "Changing filament",
    5: "Paused (M400)",
    6: "Paused (filament runout)",
    7: "Heating hotend",
    8: "Calibrating extrusion",
    9: "Scanning bed surface",
    10: "Inspecting first layer",
    11: "Identifying build plate",
    12: "Calibrating micro lidar",
    13: "Homing toolhead",
    14: "Cleaning nozzle tip",
    15: "Checking extruder temp",
    16: "Paused by user",
    17: "Paused (front cover fell)",
    18: "Calibrating micro lidar",
    19: "Calibrating extrusion flow",
    20: "Paused (nozzle temp malfunction)",
    21: "Paused (bed temp malfunction)",
    22: "Filament unloading",
    23: "Paused (skipped step)",
    24: "Filament loading",
    25: "Calibrating motor noise",
    26: "Paused (AMS lost)",
    27: "Paused (low fan speed)",
    28: "Paused (chamber temp)",
    29: "Cooling chamber",
    30: "Paused by G-code",
    31: "Motor noise showoff",
    32: "Paused (nozzle filament covered)",
    33: "Paused (cutter error)",
    34: "Paused (first layer error)",
    35: "Paused (nozzle clog)",
    255: "Idle",
}

SPEED_LEVEL_LABELS = {
    1: ("Silent", 50),
    2: ("Standard", 100),
    3: ("Sport", 124),
    4: ("Ludicrous", 166),
}

# Bambu Studio DevAmsType (low 4 bits of unit['info'] hex/int) and unit-ID ranges.
AMS_TYPE_NAMES = {
    0: "external",
    1: "ams",
    2: "ams_lite",
    3: "ams_2_pro",
    4: "ams_ht",
    5: "ams_lite_mixed",
    6: "ams_3h",   # H3C 9-slot rack AMS (unit_id=32)
    7: "ams_3p",   # P3C 7-slot rack AMS (unit_id=33)
}
AMS3H_UNIT_ID = 32
AMS3P_UNIT_ID = 33
AMS_HT_UNIT_IDS = range(128, 136)
RACK_SLOT_COUNTS = {6: 9, 7: 7}
_SLOT_LABEL_RE = re.compile(r"^(?:EXT|HT[1-8]|[A-D][1-9])$")
_SAFE_CAM_ID_RE = re.compile(r"^[a-z0-9_-]{1,24}$")
CAMERA_LABELS = {
    "liveview": "Chamber",
    "nozzle": "Nozzle",
    "birdseye": "BirdsEye",
}

# Official Bambu Studio 02.09.x printer capability matrix (derived from BambuStudio Resources/printers/*.json).
PRINTER_MODEL_CAPABILITIES = {
    "P1S": {"bed_mm": [256.0, 256.0], "exclude_mm": [0.0, 0.0, 18.0, 28.0], "max_nozzle_temp_c": 300,
            "max_bed_temp_c": 110, "chamber_heater": False, "chamber_temp_max_c": 0, "nozzle_count": 1,
            "default_ams_slots": 4, "bed_leveling_mode": 1, "flow_calibration": False,
            "auto_flow_calibration": False, "nozzle_offset_calibration": False, "multi_diameter_calibration": False,
            "first_layer_inspect": False, "high_tempbed_calibration": False, "build_plate_marker_detect": False,
            "motor_noise_cali": False, "ai_monitoring": False, "timelapse_slow_down": False,
            "print_without_sd": False, "cameras": ["liveview"]},
    "P1P": {"bed_mm": [256.0, 256.0], "exclude_mm": [0.0, 0.0, 18.0, 28.0], "max_nozzle_temp_c": 300,
            "max_bed_temp_c": 100, "chamber_heater": False, "chamber_temp_max_c": 0, "nozzle_count": 1,
            "default_ams_slots": 0, "bed_leveling_mode": 1, "flow_calibration": False,
            "auto_flow_calibration": False, "nozzle_offset_calibration": False, "multi_diameter_calibration": False,
            "first_layer_inspect": False, "high_tempbed_calibration": False, "build_plate_marker_detect": False,
            "motor_noise_cali": False, "ai_monitoring": False, "timelapse_slow_down": False,
            "print_without_sd": False, "cameras": ["liveview"]},
    "P2S": {"bed_mm": [256.0, 256.0], "exclude_mm": [0.0, 0.0, 18.0, 28.0], "max_nozzle_temp_c": 300,
            "max_bed_temp_c": 110, "chamber_heater": False, "chamber_temp_max_c": 0, "nozzle_count": 1,
            "default_ams_slots": 4, "bed_leveling_mode": 2, "flow_calibration": True,
            "auto_flow_calibration": True, "nozzle_offset_calibration": False, "multi_diameter_calibration": False,
            "first_layer_inspect": False, "high_tempbed_calibration": True, "build_plate_marker_detect": True,
            "motor_noise_cali": False, "ai_monitoring": True, "timelapse_slow_down": False,
            "print_without_sd": True, "cameras": ["liveview", "nozzle"]},
    "X1C": {"bed_mm": [256.0, 256.0], "exclude_mm": [0.0, 0.0, 18.0, 28.0], "max_nozzle_temp_c": 300,
            "max_bed_temp_c": 120, "chamber_heater": False, "chamber_temp_max_c": 0, "nozzle_count": 1,
            "default_ams_slots": 4, "bed_leveling_mode": 1, "flow_calibration": True,
            "auto_flow_calibration": False, "nozzle_offset_calibration": False, "multi_diameter_calibration": False,
            "first_layer_inspect": True, "high_tempbed_calibration": False, "build_plate_marker_detect": True,
            "motor_noise_cali": False, "ai_monitoring": True, "timelapse_slow_down": False,
            "print_without_sd": True, "cameras": ["liveview"]},
    "X1E": {"bed_mm": [256.0, 256.0], "exclude_mm": [0.0, 0.0, 18.0, 28.0], "max_nozzle_temp_c": 320,
            "max_bed_temp_c": 120, "chamber_heater": True, "chamber_temp_max_c": 60, "nozzle_count": 1,
            "default_ams_slots": 4, "bed_leveling_mode": 1, "flow_calibration": True,
            "auto_flow_calibration": False, "nozzle_offset_calibration": False, "multi_diameter_calibration": False,
            "first_layer_inspect": True, "high_tempbed_calibration": False, "build_plate_marker_detect": True,
            "motor_noise_cali": False, "ai_monitoring": True, "timelapse_slow_down": False,
            "print_without_sd": True, "cameras": ["liveview"]},
    "A1": {"bed_mm": [256.0, 256.0], "exclude_mm": [0.0, 0.0, 0.0, 0.0], "max_nozzle_temp_c": 300,
           "max_bed_temp_c": 100, "chamber_heater": False, "chamber_temp_max_c": 0, "nozzle_count": 1,
           "default_ams_slots": 4, "bed_leveling_mode": 1, "flow_calibration": True,
           "auto_flow_calibration": False, "nozzle_offset_calibration": False, "multi_diameter_calibration": False,
           "first_layer_inspect": False, "high_tempbed_calibration": False, "build_plate_marker_detect": False,
           "motor_noise_cali": True, "ai_monitoring": False, "timelapse_slow_down": True,
           "print_without_sd": False, "cameras": ["liveview"]},
    "A1_MINI": {"bed_mm": [180.0, 180.0], "exclude_mm": [0.0, 0.0, 0.0, 0.0], "max_nozzle_temp_c": 300,
                "max_bed_temp_c": 80, "chamber_heater": False, "chamber_temp_max_c": 0, "nozzle_count": 1,
                "default_ams_slots": 4, "bed_leveling_mode": 1, "flow_calibration": True,
                "auto_flow_calibration": False, "nozzle_offset_calibration": False, "multi_diameter_calibration": False,
                "first_layer_inspect": False, "high_tempbed_calibration": False, "build_plate_marker_detect": False,
                "motor_noise_cali": True, "ai_monitoring": False, "timelapse_slow_down": True,
                "print_without_sd": False, "cameras": ["liveview"]},
    "H2S": {"bed_mm": [340.0, 320.0], "exclude_mm": [0.0, 0.0, 0.0, 0.0], "max_nozzle_temp_c": 350,
            "max_bed_temp_c": 120, "chamber_heater": True, "chamber_temp_max_c": 65, "nozzle_count": 1,
            "default_ams_slots": 4, "bed_leveling_mode": 2, "flow_calibration": True,
            "auto_flow_calibration": True, "nozzle_offset_calibration": False, "multi_diameter_calibration": False,
            "first_layer_inspect": False, "high_tempbed_calibration": True, "build_plate_marker_detect": True,
            "motor_noise_cali": False, "ai_monitoring": True, "timelapse_slow_down": False,
            "print_without_sd": True, "cameras": ["liveview", "nozzle"]},
    "H2D": {"bed_mm": [350.0, 320.0], "exclude_mm": [0.0, 0.0, 0.0, 0.0], "max_nozzle_temp_c": 350,
            "max_bed_temp_c": 120, "chamber_heater": True, "chamber_temp_max_c": 65, "nozzle_count": 2,
            "default_ams_slots": 4, "bed_leveling_mode": 2, "flow_calibration": True,
            "auto_flow_calibration": True, "nozzle_offset_calibration": True, "multi_diameter_calibration": True,
            "first_layer_inspect": False, "high_tempbed_calibration": True, "build_plate_marker_detect": True,
            "motor_noise_cali": False, "ai_monitoring": True, "timelapse_slow_down": False,
            "print_without_sd": True, "cameras": ["liveview", "nozzle", "birdseye"]},
    "H2C": {"bed_mm": [350.0, 320.0], "exclude_mm": [0.0, 0.0, 0.0, 0.0], "max_nozzle_temp_c": 350,
            "max_bed_temp_c": 120, "chamber_heater": True, "chamber_temp_max_c": 65, "nozzle_count": 2,
            "default_ams_slots": 4, "bed_leveling_mode": 2, "flow_calibration": True,
            "auto_flow_calibration": True, "nozzle_offset_calibration": True, "multi_diameter_calibration": False,
            "first_layer_inspect": False, "high_tempbed_calibration": True, "build_plate_marker_detect": True,
            "motor_noise_cali": False, "ai_monitoring": True, "timelapse_slow_down": False,
            "print_without_sd": True, "cameras": ["liveview", "nozzle", "birdseye"]},
    "P3C": {"bed_mm": [256.0, 256.0], "exclude_mm": [0.0, 0.0, 0.0, 0.0], "max_nozzle_temp_c": 300,
            "max_bed_temp_c": 110, "chamber_heater": False, "chamber_temp_max_c": 0, "nozzle_count": 7,
            "default_ams_slots": 7, "bed_leveling_mode": 2, "flow_calibration": True,
            "auto_flow_calibration": True, "nozzle_offset_calibration": True, "multi_diameter_calibration": True,
            "first_layer_inspect": False, "high_tempbed_calibration": False, "build_plate_marker_detect": True,
            "motor_noise_cali": False, "ai_monitoring": True, "timelapse_slow_down": False,
            "print_without_sd": True, "cameras": ["liveview", "nozzle"]},
    "H3C": {"bed_mm": [330.0, 320.0], "exclude_mm": [0.0, 0.0, 0.0, 0.0], "max_nozzle_temp_c": 350,
            "max_bed_temp_c": 120, "chamber_heater": True, "chamber_temp_max_c": 65, "nozzle_count": 9,
            "default_ams_slots": 9, "bed_leveling_mode": 2, "flow_calibration": True,
            "auto_flow_calibration": True, "nozzle_offset_calibration": True, "multi_diameter_calibration": True,
            "first_layer_inspect": False, "high_tempbed_calibration": False, "build_plate_marker_detect": True,
            "motor_noise_cali": False, "ai_monitoring": True, "timelapse_slow_down": False,
            "print_without_sd": True, "cameras": ["liveview", "nozzle", "birdseye"]},
}
_MODEL_ID_ALIASES = {
    "C12": "P1S", "C11": "P1P", "N7": "P2S", "BL-P001": "X1C", "BL-P002": "X1C", "C13": "X1E",
    "N2S": "A1", "N1": "A1_MINI", "A1MINI": "A1_MINI", "O1S": "H2S", "O1D": "H2D", "O1E": "H2D",
    "O1C": "H2C", "O1C2": "H2C", "N11": "P3C", "N10": "H3C",
}


def printer_capabilities_for_model(model):
    """Return canonical bed/thermal/nozzle/calibration/camera defaults for a Bambu model name or model_id."""
    raw = str(model or "P1S").strip().upper().replace("BAMBU LAB ", "").replace(" ", "_")
    key = _MODEL_ID_ALIASES.get(raw) or _MODEL_ID_ALIASES.get(raw.replace("_", "")) or raw
    caps = dict(PRINTER_MODEL_CAPABILITIES.get(key, PRINTER_MODEL_CAPABILITIES["P1S"]))
    caps["cameras"] = list(caps.get("cameras") or ["liveview"])
    return caps


def sanitize_camera_id(cam):
    if not cam:
        return None
    s = str(cam).strip().lower()
    return s if _SAFE_CAM_ID_RE.fullmatch(s) else None


def printer_cameras(printer, status=None):
    """Return canonical list of available camera angle IDs for a printer."""
    raw = (status or {}).get("cameras") if isinstance(status, dict) else None
    if not raw:
        raw = ((printer or {}).get("capabilities") or {}).get("cameras")
    if not raw:
        raw = printer_capabilities_for_model((printer or {}).get("model")).get("cameras")
    out = []
    for c in raw or ("liveview",):
        cid = sanitize_camera_id(c)
        if cid and cid not in out:
            out.append(cid)
    return out or ["liveview"]


def parse_ams_type(unit):
    """Decode Bambu DevAmsType int from a unit dict's `info` (low 4 bits) or canonical `id`."""
    info = unit.get("info") if isinstance(unit, dict) else None
    if isinstance(info, int) and not isinstance(info, bool):
        code = info & 0xF
        if code in AMS_TYPE_NAMES:
            return code
    elif isinstance(info, str) and info.strip():
        try:
            code = int(info.strip(), 16) & 0xF
            if code in AMS_TYPE_NAMES:
                return code
        except ValueError:
            pass
    try:
        uid = int(unit.get("id"))
    except (AttributeError, TypeError, ValueError):
        return 1
    if uid == AMS3H_UNIT_ID:
        return 6
    if uid == AMS3P_UNIT_ID:
        return 7
    if uid in AMS_HT_UNIT_IDS:
        return 4
    return 1


def format_ams_slot(unit_id, tray_id, ams_type=None, has_regular_unit0=False):
    """Format canonical slot label across 4-slot multi-AMS (A1..D4), AMS-HT (HT1..HT8),
    P3C 7-slot AMS 3P (A1..A7), and H3C 9-slot AMS 3H (A1..A9)."""
    uid = int(unit_id)
    tid = int(tray_id)
    atype = ams_type if ams_type is not None else parse_ams_type({"id": uid})
    if atype == 4 or uid in AMS_HT_UNIT_IDS:
        ht_idx = (uid - 127) if uid >= 128 else (uid + 1)
        return "HT%d" % ht_idx
    if atype in (6, 7) or uid in (AMS3H_UNIT_ID, AMS3P_UNIT_ID):
        prefix = "R" if has_regular_unit0 else "A"
        return "%s%d" % (prefix, tid + 1)
    if 0 <= uid <= 3:
        return "%s%d" % (chr(ord("A") + uid), tid + 1)
    return "U%d-%d" % (uid, tid + 1)


class PrinterConfigError(ValueError):
    """Raised when a printer configuration violates local-host filesystem rules."""


class AdapterError(RuntimeError):
    """Raised when a gateway or bsgui HTTP call fails."""


def _is_loopback(url):
    try:
        parsed = urllib.parse.urlparse(str(url or ""))
        host = (parsed.hostname or "").lower()
        return host in LOOPBACK_HOSTS
    except ValueError:
        return False


def validate_printer_config(p):
    """Enforce Phase 1 single-host filesystem contract (Non-Goal #8 / §5.4)."""
    shared_fs = bool(p.get("shared_fs", False))
    for key in ("gateway_url", "bsgui_url"):
        url = p.get(key)
        if url and not _is_loopback(url) and not shared_fs:
            raise PrinterConfigError(
                "printer %r uses non-loopback %s (%s) without shared_fs=true" % (p.get("id"), key, url)
            )
    return p


def default_printer_config():
    gw = os.environ.get("PRINTER_GATEWAY_URL") or "http://127.0.0.1:8010"
    bs = os.environ.get("BSGUI_URL") or "http://127.0.0.1:8011"
    vm = os.environ.get("BAM_VIDEO_MODE_FILE") or None
    return {
        "id": "p1s-default",
        "name": "P1S",
        "model": "P1S",
        "asset": "printer-p1s.png",
        "printer_num": 1,
        "bed_mm": [256.0, 256.0],
        "exclude_mm": [0.0, 0.0, 18.0, 28.0],
        "gateway_url": gw.rstrip("/"),
        "bsgui_url": bs.rstrip("/"),
        "smart_plug_id": 1,
        "video_mode_file": vm,
        "shared_fs": False,
        "capabilities": {
            "ams": True,
            "flow_calibration": False,
            "preheat_soak": True,
            "max_bed_temp_c": 110,
        },
    }


def load_printers(config_path=None):
    """Load and validate 1..N printer configurations."""
    path = config_path or os.environ.get("BAM_PRINTERS_CONFIG") or DEFAULT_CONFIG_PATH
    path = os.path.expanduser(path)
    raw_list = None
    if os.path.isfile(path):
        try:
            with open(path, encoding="utf-8") as fh:
                data = json.load(fh)
            raw_list = data.get("printers") if isinstance(data, dict) else (data if isinstance(data, list) else None)
        except (OSError, ValueError):
            raw_list = None
    if not raw_list:
        raw_list = [default_printer_config()]

    out = []
    for idx, item in enumerate(raw_list, 1):
        base = default_printer_config()
        model_caps = printer_capabilities_for_model((item or {}).get("model") or base["model"])
        base["bed_mm"] = list(model_caps["bed_mm"])
        base["exclude_mm"] = list(model_caps["exclude_mm"])
        base["capabilities"].update({
            k: v for k, v in model_caps.items() if k not in ("bed_mm", "exclude_mm")
        })
        merged = dict(base)
        merged.update(item or {})
        caps = dict(base["capabilities"])
        caps.update((item or {}).get("capabilities") or {})
        merged["capabilities"] = caps
        if not merged.get("id"):
            merged["id"] = "printer-%d" % idx
        merged["gateway_url"] = str(merged.get("gateway_url") or "").rstrip("/")
        merged["bsgui_url"] = str(merged.get("bsgui_url") or "").rstrip("/")
        validate_printer_config(merged)
        out.append(merged)
    return out


def normalize_bsgui_slot(slot):
    """Normalize UI/API slot names ('EXT' -> 'Ext', 'A1'..'D4', 'A1'..'A9', 'HT1'..'HT8') for gui/printjob.py."""
    s = str(slot or "").strip()
    su = s.upper()
    if su == "EXT":
        return "Ext"
    if _SLOT_LABEL_RE.fullmatch(su):
        if su[0] in ("B", "C", "D") and int(su[1]) > 4:
            raise ValueError("invalid printer mapping slot: %r" % slot)
        return su
    raise ValueError("invalid printer mapping slot: %r" % slot)


def slot_to_gateway_index(slot):
    """Map slot label ('A1'..'A4' -> 0..3, 'B1'..'D4' -> 4..15, 'A5'..'A9' -> 4..8,
    'HT1'..'HT8' -> 128..135, 'EXT'/'Ext' -> 254) for printer_gateway /api/v1/queue."""
    s = str(slot or "").strip().upper()
    if s == "EXT":
        return 254
    if s.startswith("HT") and s[2:].isdigit():
        ht = int(s[2:])
        if 1 <= ht <= 8:
            return 127 + ht
    if len(s) == 2 and s[0] in ("A", "B", "C", "D") and s[1].isdigit():
        num = int(s[1])
        if s[0] == "A" and 1 <= num <= 9:
            return num - 1
        if 1 <= num <= 4:
            return (ord(s[0]) - ord("A")) * 4 + (num - 1)
    return 254


def reconcile_power_and_cloud_status(status, plug_state, plug_on_since=None, now=None):
    """Single-source-of-truth hardware reconciliation: physical smart plug beats stale Cloud MQTT.

    Truth table:
      Row 1: plug_state == "OFF" -> ALWAYS force connected=False, online=False, state="OFFLINE", busy=False.
      Row 2: plug_state == "ON" and recent plug_on_since where cloud status_age_s predates wake (+2s guard)
             -> connected=False, online=False, state="OFFLINE", busy=False, stale_pre_wake=True.
      Row 3: plug_state == "ON" and fresh cloud report -> preserve live cloud state & derive ams_scanning.
      Row 4: plug_state unknown/unavailable -> preserve cloud report without false offline overrides.
    """
    src = dict(status) if isinstance(status, dict) else {}
    now_ts = time.time() if now is None else float(now)

    raw_plug = str(plug_state).strip().upper() if plug_state is not None else ""
    norm_plug = raw_plug if raw_plug in ("ON", "OFF") else None

    connected = bool(src.get("connected"))
    stale_pre_wake = False

    if norm_plug == "OFF":
        # Row 1: Physical mains power OFF always overrides stale Cloud MQTT IDLE/RUNNING.
        connected = False
    elif norm_plug == "ON" and connected and plug_on_since is not None:
        # Row 2: Reject stale pre-power-off Cloud MQTT snapshots while freshly woken printer boots.
        raw_age = src.get("status_age_s")
        if raw_age is not None:
            try:
                if (now_ts - float(raw_age)) < (float(plug_on_since) + 2.0):
                    connected = False
                    stale_pre_wake = True
            except (TypeError, ValueError):
                pass

    if connected:
        # Row 3 (plug ON + fresh cloud) & Row 4 (plug unknown/unavailable + live cloud)
        state = str(src.get("state") or "IDLE").upper()
        busy = state in BUSY_STATES
        try:
            ams_scanning = int(src.get("ams_status_main") or 0) != 0
        except (TypeError, ValueError):
            ams_scanning = False
    else:
        state = "OFFLINE"
        busy = False
        ams_scanning = False

    out = dict(src)
    out["connected"] = connected
    out["online"] = connected
    out["state"] = state
    out["busy"] = busy
    out["stale_pre_wake"] = stale_pre_wake
    out["ams_scanning"] = ams_scanning
    out["plug_state"] = norm_plug
    return out


class DefaultHttpClient:
    """Thin stdlib HTTP JSON client (swappable in tests)."""

    def request_json(self, method, url, body=None, timeout=15.0):
        data = None
        headers = {"Accept": "application/json"}
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, headers=headers, method=method.upper())
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8", "replace")
                return resp.status, (json.loads(raw) if raw.strip() else {})
        except urllib.error.HTTPError as e:
            try:
                raw = e.read().decode("utf-8", "replace") if e.fp else ""
            finally:
                try:
                    e.close()
                except Exception:
                    pass
            try:
                payload = json.loads(raw) if raw.strip() else {"error": str(e)}
            except ValueError:
                payload = {"error": raw or str(e)}
            return e.code, payload
        except (urllib.error.URLError, OSError, TimeoutError) as e:
            raise AdapterError("%s %s failed: %s" % (method, url, e))


def _http_json(method, url, body=None, timeout=5.0):
    data = None
    headers = {"Accept": "application/json"}
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read()
        code = resp.getcode()
    try:
        parsed = json.loads(raw.decode("utf-8")) if raw else {}
    except ValueError:
        parsed = {"raw": raw.decode("utf-8", errors="replace")}
    return code, parsed


class DirectPlugAdapter:
    """Zero-HA LAN smart plug adapter (Shelly Gen2 RPC / Gen1 HTTP / gateway fallback)."""

    @staticmethod
    def status(printer, gateway_plug_fn=None):
        """Return dict: {state: 'ON'|'OFF'|None, power_w: float|None, reachable: bool, backend: str}."""
        backend = str(printer.get("plug_backend") or "").strip().lower()
        host = str(printer.get("plug_host") or "").strip()
        if backend == "none":
            return {"state": None, "power_w": None, "reachable": False, "backend": "none"}
        if backend == "shelly_gen2" and host:
            base = host if host.startswith("http") else ("http://" + host)
            try:
                _, d = _http_json("GET", base.rstrip("/") + "/rpc/Switch.GetStatus?id=0", timeout=4.0)
                st = "ON" if d.get("output") else "OFF"
                pw = d.get("apower")
                return {
                    "state": st,
                    "power_w": float(pw) if isinstance(pw, (int, float)) else None,
                    "reachable": True,
                    "backend": "shelly_gen2",
                }
            except Exception:
                return {"state": None, "power_w": None, "reachable": False, "backend": "shelly_gen2"}
        if backend == "shelly_gen1" and host:
            base = host if host.startswith("http") else ("http://" + host)
            try:
                _, d = _http_json("GET", base.rstrip("/") + "/status", timeout=4.0)
                relays = d.get("relays") or [{}]
                meters = d.get("meters") or [{}]
                st = "ON" if relays[0].get("ison") else "OFF"
                pw = meters[0].get("power")
                return {
                    "state": st,
                    "power_w": float(pw) if isinstance(pw, (int, float)) else None,
                    "reachable": True,
                    "backend": "shelly_gen1",
                }
            except Exception:
                return {"state": None, "power_w": None, "reachable": False, "backend": "shelly_gen1"}
        if gateway_plug_fn is not None:
            res = gateway_plug_fn(printer)
            if isinstance(res, dict):
                return {
                    "state": res.get("state"),
                    "power_w": res.get("power_w"),
                    "reachable": bool(res.get("reachable", res.get("state") is not None)),
                    "backend": "gateway",
                }
            return {"state": res, "power_w": None, "reachable": res is not None, "backend": "gateway"}
        return {"state": None, "power_w": None, "reachable": False, "backend": "none"}

    @staticmethod
    def set_power(printer, on, gateway_set_fn=None):
        backend = str(printer.get("plug_backend") or "").strip().lower()
        host = str(printer.get("plug_host") or "").strip()
        if backend == "none":
            raise RuntimeError("no smart plug configured for printer %r" % printer.get("id"))
        if backend == "shelly_gen2" and host:
            base = host if host.startswith("http") else ("http://" + host)
            val = "true" if on else "false"
            _, d = _http_json("GET", base.rstrip("/") + "/rpc/Switch.Set?id=0&on=" + val, timeout=6.0)
            return {"ok": True, "action": "on" if on else "off", "backend": "shelly_gen2", "response": d}
        if backend == "shelly_gen1" and host:
            base = host if host.startswith("http") else ("http://" + host)
            turn = "on" if on else "off"
            _, d = _http_json("GET", base.rstrip("/") + "/relay/0?turn=" + turn, timeout=6.0)
            return {"ok": True, "action": turn, "backend": "shelly_gen1", "response": d}
        if gateway_set_fn is not None:
            return gateway_set_fn(printer, on)
        raise RuntimeError("no smart plug backend available for printer %r" % printer.get("id"))


class PrinterManager:
    """Stateless-plus-AMS-cache adapter to printer_gateway (:8010) and bsgui (:8011)."""

    def __init__(self, printers=None, config_path=None, ams_cache_path=None, http_client=None):
        self.printers = list(printers) if printers is not None else load_printers(config_path)
        self.by_id = {p["id"]: p for p in self.printers}
        self.ams_cache_path = os.path.expanduser(
            ams_cache_path or os.environ.get("BAM_AMS_CACHE") or DEFAULT_AMS_CACHE_PATH
        )
        self.http = http_client or DefaultHttpClient()
        self._plug_on_since = {}     # printer_id -> unix ts when plug transitioned OFF->ON (blocks stale pre-boot MQTT)
        self._last_plug_state = {}   # printer_id -> last observed 'ON'/'OFF'
        self._last_status = {}       # printer_id -> (unix ts, status_dict) for instant non-blocking Print Drawer open
        self._refresh_lock = threading.Lock()
        self._refreshing = set()     # printer_ids with an in-flight background status refresh

    def list_public(self):
        """Return safe UI-facing printer descriptors (including video_mode capability flag)."""
        out = []
        for p in self.printers:
            caps = dict(p.get("capabilities") or {})
            caps["host_video_capture"] = bool(p.get("video_mode_file"))
            out.append({
                "id": p["id"],
                "name": p["name"],
                "model": p.get("model") or "P1S",
                "asset": p.get("asset") or "printer-p1s.png",
                "bed_mm": p.get("bed_mm") or [256.0, 256.0],
                "exclude_mm": p.get("exclude_mm") or [0.0, 0.0, 18.0, 28.0],
                "has_smart_plug": p.get("smart_plug_id") is not None,
                "capabilities": caps,
            })
        return out

    def get(self, printer_id=None):
        if printer_id:
            if printer_id not in self.by_id:
                raise KeyError("unknown printer_id: %r" % printer_id)
            return self.by_id[printer_id]
        return self.printers[0]

    def _load_ams_cache(self):
        try:
            with open(self.ams_cache_path, encoding="utf-8") as fh:
                data = json.load(fh)
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def _save_ams_cache(self, printer_id, trays):
        lock = getattr(self, "_ams_cache_lock", None)
        if lock is None:
            lock = threading.Lock()
            self._ams_cache_lock = lock
        with lock:
            cache = self._load_ams_cache()
            cache[str(printer_id)] = {"trays": trays, "updated_at": time.time()}
            os.makedirs(os.path.dirname(os.path.abspath(self.ams_cache_path)) or ".", exist_ok=True)
            tmp = "%s.tmp.%d.%d" % (self.ams_cache_path, os.getpid(), threading.get_ident())
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(cache, fh, indent=2)
            os.replace(tmp, self.ams_cache_path)

    def _parse_trays(self, status_payload):
        trays = []
        units = status_payload.get("ams") or []
        nozzle_rack = status_payload.get("nozzle_rack") or []
        has_regular_unit0 = any(
            int(u.get("id") or 0) == 0 and parse_ams_type(u) not in (6, 7)
            for u in units if isinstance(u, dict)
        )
        for unit in units:
            if not isinstance(unit, dict):
                continue
            try:
                unit_id = int(unit.get("id") or 0)
            except (TypeError, ValueError):
                continue
            ams_type = parse_ams_type(unit)
            ams_type_name = AMS_TYPE_NAMES.get(ams_type, "ams")
            for tr in unit.get("tray") or []:
                if not isinstance(tr, dict) or tr.get("exists") is False:
                    continue
                tid = tr.get("id")
                try:
                    tid_int = int(tid)
                except (TypeError, ValueError):
                    continue
                ttype = str(tr.get("tray_type") or "").strip()
                tcol = str(tr.get("tray_color") or "").strip()
                if not ttype and not tcol:
                    continue
                slot_label = format_ams_slot(unit_id, tid_int, ams_type=ams_type,
                                             has_regular_unit0=has_regular_unit0)
                sub = str(tr.get("tray_sub_brands") or ttype or ("Slot %s" % slot_label)).strip()
                rem_pct = tr.get("remain")
                tag_uid = str(tr.get("tag_uid") or "")
                is_rfid = bool(
                    (tag_uid and tag_uid not in ("0000000000000000", "0"))
                    or (isinstance(rem_pct, (int, float)) and rem_pct >= 0 and tr.get("tray_info_idx"))
                )
                in_hotend = None
                if ams_type == 6:  # AMS 3H (H3C): tray state 27 = loaded in hotend
                    try:
                        in_hotend = int(tr.get("state")) == 27
                    except (TypeError, ValueError):
                        in_hotend = None
                elif ams_type == 7:  # AMS 3P (P3C): nozzle_rack snow == (unit_id << 8) | tid
                    want_snow = (unit_id << 8) | tid_int
                    in_hotend = any(
                        isinstance(n, dict) and str(n.get("snow", "")).isdigit() and int(n["snow"]) == want_snow
                        for n in nozzle_rack
                    )
                entry = {
                    "slot": slot_label,
                    "unit_id": unit_id,
                    "tray_id": tid_int,
                    "ams_type": ams_type_name,
                    "name": sub,
                    "material": ttype or "PLA",
                    "color_hex": filaments.normalize_hex(tcol[:6]),
                    "remain_pct": rem_pct,
                    "remain_g": filaments.remain_pct_to_grams(rem_pct),
                    "is_rfid": is_rfid,
                    "tray_info_idx": str(tr.get("tray_info_idx") or ""),
                }
                if in_hotend is not None:
                    entry["in_hotend"] = in_hotend
                trays.append(entry)
        return trays

    def get_plug_info(self, printer):
        plug_id = printer.get("smart_plug_id")
        if plug_id is None or not printer.get("gateway_url"):
            return {"state": None, "power_w": None, "reachable": False}
        try:
            code, data = self.http.request_json(
                "GET", "%s/api/v1/smart-plugs/%s/status" % (printer["gateway_url"], plug_id), timeout=5.0
            )
            if 200 <= code < 300 and isinstance(data, dict):
                st = data.get("state")
                pw = data.get("power_w") if data.get("power_w") is not None else data.get("power")
                return {
                    "state": str(st).upper() if st else None,
                    "power_w": float(pw) if isinstance(pw, (int, float)) else None,
                    "reachable": bool(data.get("reachable", st is not None)),
                }
        except AdapterError:
            pass
        return {"state": None, "power_w": None, "reachable": False}

    def get_plug_state(self, printer):
        info = DirectPlugAdapter.status(printer, gateway_plug_fn=self.get_plug_info)
        return info.get("state")

    def set_plug(self, printer, on):
        pid = printer["id"]
        if str(printer.get("plug_backend") or "").strip().lower() in ("shelly_gen2", "shelly_gen1"):
            res = DirectPlugAdapter.set_power(printer, on)
        else:
            plug_id = printer.get("smart_plug_id")
            if plug_id is None or not printer.get("gateway_url"):
                raise AdapterError("printer %r has no smart plug configured" % pid)
            action = "on" if on else "off"
            code, data = self.http.request_json(
                "POST",
                "%s/api/v1/smart-plugs/%s/control" % (printer["gateway_url"], plug_id),
                body={"action": action},
                timeout=10.0,
            )
            if not (200 <= code < 300) or (isinstance(data, dict) and data.get("ok") is False):
                raise AdapterError("smart plug %s failed (%s): %s" % (action, code, data))
            res = {"ok": True, "action": action, "response": data}
        if on:
            self._plug_on_since[pid] = time.time()
            self._last_plug_state[pid] = "ON"
        else:
            self._plug_on_since.pop(pid, None)
            self._last_plug_state[pid] = "OFF"
        self._last_status.pop(pid, None)
        return res

    def get_queue(self, printer):
        if not printer.get("gateway_url"):
            return []
        try:
            code, data = self.http.request_json("GET", "%s/api/v1/queue" % printer["gateway_url"], timeout=5.0)
            if 200 <= code < 300 and isinstance(data, list):
                return data
        except AdapterError:
            pass
        return []

    def get_status(self, printer, include_plug=True, overrides=None):
        """Fetch live printer status + AMS trays (falling back to cached AMS when offline)."""
        pnum = int(printer.get("printer_num") or 1)
        live = None
        gateway_error = None
        if printer.get("gateway_url"):
            try:
                code, data = self.http.request_json(
                    "GET", "%s/api/v1/printers/%d/status" % (printer["gateway_url"], pnum), timeout=6.0
                )
                if 200 <= code < 300 and isinstance(data, dict):
                    live = data
                else:
                    gateway_error = "HTTP %s" % code
            except AdapterError as e:
                gateway_error = str(e)

        connected = bool(live and live.get("connected"))
        has_direct_plug = str(printer.get("plug_backend") or "").strip().lower() in ("shelly_gen2", "shelly_gen1")
        has_plug = has_direct_plug or (printer.get("smart_plug_id") is not None)
        plug_power_w = None
        plug_backend = str(printer.get("plug_backend") or ("gateway" if printer.get("smart_plug_id") is not None else "none"))
        # Always check live smart-plug state when include_plug=True: Bambu Cloud MQTT retains
        # the last "connected: true / IDLE" report for several minutes after mains power is cut.
        if not include_plug or not has_plug:
            plug_state = None
        elif has_direct_plug:
            pinfo = DirectPlugAdapter.status(printer, gateway_plug_fn=self.get_plug_info)
            plug_state = pinfo.get("state") or ("ON" if connected else None)
            plug_power_w = pinfo.get("power_w")
        else:
            pinfo = self.get_plug_info(printer)
            plug_state = pinfo.get("state") or ("ON" if connected else None)
            plug_power_w = pinfo.get("power_w")
        pid = printer["id"]
        now_ts = time.time()
        if plug_state == "OFF":
            self._last_plug_state[pid] = "OFF"
            self._plug_on_since.pop(pid, None)
        elif plug_state == "ON":
            if self._last_plug_state.get(pid) == "OFF":
                self._plug_on_since[pid] = now_ts
            self._last_plug_state[pid] = "ON"

        plug_on_ts = self._plug_on_since.get(pid)
        effective_plug_state = "ON" if (not include_plug and plug_on_ts is not None) else plug_state
        reconciled = reconcile_power_and_cloud_status(
            live, effective_plug_state, plug_on_since=plug_on_ts, now=now_ts
        )
        connected = reconciled["connected"]
        if (
            connected
            and not reconciled["stale_pre_wake"]
            and plug_on_ts is not None
            and (live or {}).get("status_age_s") is not None
        ):
            self._plug_on_since.pop(pid, None)
        state = reconciled["state"]
        temps = (live or {}).get("temperatures") or {}
        busy = reconciled["busy"]
        stale_pre_wake = reconciled["stale_pre_wake"]
        ams_scanning = reconciled["ams_scanning"]
        plug_state = reconciled["plug_state"]
        ams_units_raw = (live or {}).get("ams") or []
        ams_units = []
        for u in ams_units_raw:
            ams_units.append({
                "id": int(u.get("id") or 0),
                "humidity_pct": u.get("humidity_pct"),
                "humidity_level": u.get("humidity_level"),
                "temp": u.get("temp"),
                "dry_time": int(u.get("dry_time") or 0),
            })
        drying = bool((live or {}).get("drying") or any(u["dry_time"] > 0 for u in ams_units))

        raw_trays = self._parse_trays(live) if (live and connected) else []
        raw_live_by_slot = {str(t["slot"]).upper(): str(t.get("material") or "").strip().upper() for t in raw_trays}
        ams_online = bool(connected and len(raw_trays) > 0)
        cached = False
        if ams_online:
            self._save_ams_cache(printer["id"], raw_trays)
        else:
            c = self._load_ams_cache().get(str(printer["id"])) or {}
            if c.get("trays"):
                raw_trays = c["trays"]
                cached = True

        merged_trays = filaments.apply_ams_overrides(raw_trays, printer["id"], overrides=overrides)
        for mt in merged_trays:
            sl = str(mt.get("slot") or "").upper()
            if sl in raw_live_by_slot:
                mt["raw_live_material"] = raw_live_by_slot[sl]

        vt_raw = (live or {}).get("vt_tray") if connected else None
        ext_tray = None
        if isinstance(vt_raw, dict) and (vt_raw.get("tray_type") or vt_raw.get("tray_color")):
            ext_tray = {
                "slot": "EXT",
                "name": str(vt_raw.get("tray_sub_brands") or vt_raw.get("tray_type") or "External").strip(),
                "material": str(vt_raw.get("tray_type") or "PLA").strip(),
                "color_hex": filaments.normalize_hex(str(vt_raw.get("tray_color") or "888888")[:6]),
            }

        def _opt_float(val):
            try:
                return float(val) if val is not None else None
            except (TypeError, ValueError):
                return None

        stg_cur = (live or {}).get("stg_cur") if connected else None
        stage_label = None
        if stg_cur is not None:
            try:
                stage_label = STAGE_NAMES.get(int(stg_cur))
            except (TypeError, ValueError):
                stage_label = None
        if state == "RUNNING" and (stage_label in (None, "Idle")):
            stage_label = "Printing"
        elif state in ("PAUSE", "PAUSED") and not stage_label:
            stage_label = "Paused"
        elif state == "FINISH":
            stage_label = "Finished"
        elif state == "FAILED":
            stage_label = "Failed"

        tray_now = (live or {}).get("tray_now") if connected else None
        active_slot = None
        if tray_now is not None:
            try:
                tn = int(tray_now)
                if 0 <= tn < 16:
                    active_slot = "A%d" % (tn + 1)
                elif tn == 254:
                    active_slot = "EXT"
            except (TypeError, ValueError):
                pass

        res = {
            "printer_id": printer["id"],
            "name": printer["name"],
            "model": printer.get("model") or "P1S",
            "connected": connected,
            "online": reconciled["online"],
            "stale_pre_wake": stale_pre_wake,
            "state": state,
            "subtask_name": str((live or {}).get("subtask_name") or "").strip() if connected else "",
            "stg_cur": stg_cur,
            "stage_label": stage_label,
            "progress": _opt_float((live or {}).get("progress")) if connected else None,
            "remaining_min": _opt_float((live or {}).get("remaining_time")) if connected else None,
            "layer_num": (live or {}).get("layer_num") if connected else None,
            "total_layers": (live or {}).get("total_layers") if connected else None,
            "busy": busy,
            "drying": drying,
            "plug_state": plug_state,
            "plug_power_w": plug_power_w,
            "plug_backend": plug_backend,
            "chamber_light": bool((live or {}).get("chamber_light")) if connected else False,
            "speed_level": (live or {}).get("speed_level") if connected else None,
            "speed_pct": (live or {}).get("speed_pct") if connected else None,
            "tray_now": tray_now,
            "active_slot": active_slot,
            "ams_status_main": (live or {}).get("ams_status_main") if connected else None,
            "ams_scanning": ams_scanning,
            "ams_units": ams_units,
            "ext_tray": ext_tray,
            "active_nozzle": (live or {}).get("active_nozzle") if connected else None,
            "nozzle_rack": ((live or {}).get("nozzle_rack") or []) if connected else [],
            "cameras": printer_cameras(printer, live if connected else None),
            "temperatures": {
                "bed": _opt_float(temps.get("bed")) if connected else None,
                "bed_target": _opt_float(temps.get("bed_target")) if connected else None,
                "nozzle": _opt_float(temps.get("nozzle")) if connected else None,
                "nozzle_target": _opt_float(temps.get("nozzle_target")) if connected else None,
                "nozzle_right": _opt_float(temps.get("nozzle_right")) if connected else None,
                "nozzle_right_target": _opt_float(temps.get("nozzle_right_target")) if connected else None,
                "chamber": _opt_float(temps.get("chamber")) if connected else None,
                "chamber_target": _opt_float(temps.get("chamber_target")) if connected else None,
            },
            "fans": {
                "part": _opt_float(((live or {}).get("fans") or {}).get("part")) if connected else None,
                "aux": _opt_float(((live or {}).get("fans") or {}).get("aux")) if connected else None,
                "chamber": _opt_float(((live or {}).get("fans") or {}).get("chamber")) if connected else None,
            },
            "ams_online": ams_online,
            "ams_cached": cached,
            "trays": merged_trays,
            "hms_errors": (live or {}).get("hms_errors") or [],
            "print_error": (live or {}).get("print_error") or 0,
            "wifi_signal": (live or {}).get("wifi_signal") if connected else None,
            "current_archive_id": (live or {}).get("current_archive_id") if connected else None,
            "gateway_error": gateway_error,
            "status_age_s": (live or {}).get("status_age_s"),
            "status_pending": False,
        }
        if include_plug:
            self._last_status[pid] = (time.time(), dict(res))
        return res

    def refresh_status_async(self, printer):
        """Kick off a deduped background live status + plug refresh so UI endpoints never block on gateway I/O."""
        pid = printer["id"]
        with self._refresh_lock:
            if pid in self._refreshing:
                return False
            self._refreshing.add(pid)

        def _bg():
            try:
                self.get_status(printer, include_plug=True)
            except Exception:
                pass
            finally:
                with self._refresh_lock:
                    self._refreshing.discard(pid)

        threading.Thread(target=_bg, daemon=True).start()
        return True

    def get_status_cached(self, printer, max_age_s=4.0, overrides=None):
        """Instant non-blocking status: returns cached status immediately and triggers async refresh when stale."""
        pid = printer["id"]
        hit = self._last_status.get(pid)
        if hit is not None:
            ts, cached_st = hit
            stale = (time.time() - ts) > max_age_s
            if stale:
                self.refresh_status_async(printer)
            out = dict(cached_st)
            out["trays"] = filaments.apply_ams_overrides(out.get("trays") or [], pid, overrides=overrides)
            out.setdefault("online", bool(out.get("connected")))
            out.setdefault("stale_pre_wake", False)
            out.setdefault("ams_scanning", False)
            # Warm cache already has a real printer reading; never blank the UI back to "Checking…"
            # during quiet background refreshes — use status_refreshing instead.
            out["status_pending"] = False
            out["status_refreshing"] = bool(stale or (pid in self._refreshing))
            return out
        self.refresh_status_async(printer)
        c = self._load_ams_cache().get(str(pid)) or {}
        raw_trays = c.get("trays") or []
        merged_trays = filaments.apply_ams_overrides(raw_trays, pid, overrides=overrides)
        return {
            "printer_id": pid,
            "name": printer["name"],
            "model": printer.get("model") or "P1S",
            "connected": False,
            "online": False,
            "stale_pre_wake": False,
            "state": "CHECKING",
            "subtask_name": "",
            "stg_cur": None,
            "stage_label": None,
            "progress": None,
            "remaining_min": None,
            "layer_num": None,
            "total_layers": None,
            "busy": False,
            "drying": False,
            "plug_state": self._last_plug_state.get(pid),
            "plug_power_w": None,
            "plug_backend": str(printer.get("plug_backend") or ("gateway" if printer.get("smart_plug_id") is not None else "none")),
            "chamber_light": False,
            "speed_level": None,
            "speed_pct": None,
            "tray_now": None,
            "active_slot": None,
            "ams_status_main": None,
            "ams_scanning": False,
            "ams_units": [],
            "ext_tray": None,
            "temperatures": {"bed": None, "bed_target": None, "nozzle": None, "nozzle_target": None, "chamber": None},
            "fans": {"part": None, "aux": None, "chamber": None},
            "ams_online": False,
            "ams_cached": bool(merged_trays),
            "trays": merged_trays,
            "hms_errors": [],
            "print_error": 0,
            "wifi_signal": None,
            "current_archive_id": None,
            "gateway_error": None,
            "status_age_s": None,
            "status_pending": True,
        }

    def control_print(self, printer, action):
        act = str(action or "").strip().lower()
        if act not in ("pause", "resume", "stop"):
            raise ValueError("invalid print action: %r" % action)
        pnum = int(printer.get("printer_num") or 1)
        code, data = self.http.request_json(
            "POST", "%s/api/v1/printers/%d/print/%s" % (printer["gateway_url"], pnum, act), body={}, timeout=30.0
        )
        if not (200 <= code < 300):
            raise AdapterError("print %s failed (%s): %s" % (act, code, data))
        return {"ok": True, "action": act, "response": data}

    def set_light(self, printer, on):
        pnum = int(printer.get("printer_num") or 1)
        code, data = self.http.request_json(
            "POST", "%s/api/v1/printers/%d/light" % (printer["gateway_url"], pnum), body={"on": bool(on)}, timeout=20.0
        )
        if not (200 <= code < 300):
            raise AdapterError("set_light failed (%s): %s" % (code, data))
        return {"ok": True, "on": bool(on), "response": data}

    def set_nozzle_temp(self, printer, target_c):
        t = int(round(float(target_c)))
        if t != 0:
            t = max(40, min(300, t))
        pnum = int(printer.get("printer_num") or 1)
        code, data = self.http.request_json(
            "POST",
            "%s/api/v1/printers/%d/temperature/nozzle" % (printer["gateway_url"], pnum),
            body={"target": t},
            timeout=30.0,
        )
        if not (200 <= code < 300):
            raise AdapterError("set_nozzle_temp(%d) failed (%s): %s" % (t, code, data))
        return {"ok": True, "target": t, "response": data}

    def set_speed(self, printer, level):
        lvl = int(level)
        if lvl not in (1, 2, 3, 4):
            raise ValueError("invalid speed level %r (expected 1..4)" % level)
        if not printer.get("bsgui_url"):
            raise AdapterError("bsgui_url not configured for speed control")
        name = SPEED_LEVEL_LABELS[lvl][0].lower()
        code, data = self.http.request_json(
            "POST",
            "%s/action" % printer["bsgui_url"],
            body={"cmd": "speed", "args": {"level": name}},
            timeout=30.0,
        )
        if not (200 <= code < 300) or (isinstance(data, dict) and data.get("ok") is False):
            raise AdapterError("set_speed(%s) failed (%s): %s" % (name, code, data))
        return {"ok": True, "level": lvl, "name": name, "response": data}

    def camera_stream_url(self, printer, cam=None):
        if not printer.get("gateway_url"):
            return None
        pnum = int(printer.get("printer_num") or 1)
        url = "%s/api/v1/printers/%d/camera/stream" % (printer["gateway_url"], pnum)
        cid = sanitize_camera_id(cam)
        if cid and cid != "liveview":
            url += "?cam=" + urllib.parse.quote(cid, safe="")
        return url

    def fetch_camera_snapshot(self, printer, timeout=5.0, cam=None):
        """Return (jpeg_bytes, timestamp_str) from gateway's memory-cached snapshot (single-client safe)."""
        if not printer.get("gateway_url"):
            return None, None
        pnum = int(printer.get("printer_num") or 1)
        url = "%s/api/v1/printers/%d/camera/snapshot" % (printer["gateway_url"], pnum)
        cid = sanitize_camera_id(cam)
        if cid and cid != "liveview":
            url += "?cam=" + urllib.parse.quote(cid, safe="")
        req = urllib.request.Request(url, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                if resp.getcode() == 200:
                    jpg = resp.read()
                    stamp = resp.headers.get("X-Bambuddy-Frame-Timestamp") or resp.headers.get("X-Camera-Timestamp")
                    return jpg, stamp
        except Exception:
            pass
        return None, None

    def fetch_archive_source(self, printer, archive_id, cache_dir):
        """Download and cache a gateway archive's .gcode.3mf source file locally."""
        if not printer.get("gateway_url") or archive_id is None:
            return None
        aid = str(archive_id).strip()
        if not aid or "/" in aid or "\\" in aid or ".." in aid or not _SAFE_ARCHIVE_ID_RE.fullmatch(aid):
            return None
        cache_root = os.path.realpath(cache_dir)
        os.makedirs(cache_root, exist_ok=True)
        dest = os.path.realpath(os.path.join(cache_root, "archive_%s.gcode.3mf" % aid))
        try:
            if os.path.commonpath([cache_root, dest]) != cache_root:
                return None
        except ValueError:
            return None
        if os.path.isfile(dest) and os.path.getsize(dest) > 1024:
            return dest
        url = "%s/api/v1/archives/%s/source" % (printer["gateway_url"], urllib.parse.quote(aid, safe=""))
        tmp = "%s.tmp.%d.%d" % (dest, os.getpid(), threading.get_ident())
        try:
            with urllib.request.urlopen(url, timeout=30.0) as resp:
                if resp.getcode() != 200:
                    return None
                with open(tmp, "wb") as fh:
                    while True:
                        chunk = resp.read(65536)
                        if not chunk:
                            break
                        fh.write(chunk)
            if os.path.isfile(tmp) and os.path.getsize(tmp) > 1024:
                os.replace(tmp, dest)
                return dest
        except Exception:
            pass
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except OSError:
            pass
        return None

    def set_bed_temp(self, printer, target_c):
        max_c = int((printer.get("capabilities") or {}).get("max_bed_temp_c") or 110)
        t = int(round(float(target_c)))
        if t != 0:
            t = max(40, min(max_c, t))
        pnum = int(printer.get("printer_num") or 1)
        code, data = self.http.request_json(
            "POST",
            "%s/api/v1/printers/%d/temperature/bed" % (printer["gateway_url"], pnum),
            body={"target": t},
            timeout=30.0,
        )
        if not (200 <= code < 300):
            raise AdapterError("set_bed_temp(%d) failed (%s): %s" % (t, code, data))
        return {"ok": True, "target": t, "response": data}

    def create_preheat_hold(self, printer, file_path, mapping_slots, plate_num=1):
        """Create a manual_start=True queue item on printer_gateway to disarm idle_power_off."""
        ams_idxs = [slot_to_gateway_index(s) for s in (mapping_slots or ["A1"])]
        code, data = self.http.request_json(
            "POST",
            "%s/api/v1/queue" % printer["gateway_url"],
            body={
                "file": os.path.abspath(file_path),
                "ams_mapping": ams_idxs,
                "plate": plate_num,
                "manual_start": True,
                "bed_leveling": True,
                "timelapse": False,
            },
            timeout=10.0,
        )
        if not (200 <= code < 300) or not isinstance(data, dict) or data.get("id") is None:
            raise AdapterError("create_preheat_hold failed (%s): %s" % (code, data))
        return data["id"]

    def delete_preheat_hold(self, printer, hold_id):
        if hold_id is None:
            return {"ok": True}
        code, data = self.http.request_json(
            "DELETE",
            "%s/api/v1/queue/%s" % (printer["gateway_url"], hold_id),
            timeout=10.0,
        )
        if not (200 <= code < 300 or code == 404):
            raise AdapterError("delete_preheat_hold(%s) failed (%s): %s" % (hold_id, code, data))
        return {"ok": True, "deleted": hold_id}

    def write_video_mode(self, printer, mode, job_id):
        """Atomically write optional host video_mode_file (producer contract for external recorders)."""
        vpath = printer.get("video_mode_file")
        if not vpath:
            return None
        vpath = os.path.abspath(os.path.expanduser(vpath))
        os.makedirs(os.path.dirname(vpath) or ".", exist_ok=True)
        payload = {
            "mode": str(mode),
            "job_id": str(job_id),
            "printer_id": printer["id"],
            "updated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        }
        tmp = "%s.tmp.%d.%d" % (vpath, os.getpid(), threading.get_ident())
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, indent=2)
            fh.write("\n")
        os.replace(tmp, vpath)
        return vpath

    def send_print(self, printer, file_path, plate_num, mapping_slots, bed_leveling=True,
                   timelapse=False, skip_objects=None, pre_sliced=True, dry_run=False):
        norm_slots = [normalize_bsgui_slot(s) for s in (mapping_slots or [])]
        args = {
            "file": os.path.abspath(file_path),
            "plate": int(plate_num) if plate_num is not None else None,
            "mapping": norm_slots,
            "bed_leveling": bool(bed_leveling),
            "timelapse": bool(timelapse),
            "skip_objects": list(skip_objects or []),
            "pre_sliced": bool(pre_sliced),
        }
        code, data = self.http.request_json(
            "POST",
            "%s/action" % printer["bsgui_url"],
            body={"cmd": "print", "args": args, "dry_run": bool(dry_run)},
            timeout=900.0,
        )
        if not (200 <= code < 300) or not isinstance(data, dict) or not data.get("ok"):
            raise AdapterError("bsgui print failed (%s): %s" % (code, (data or {}).get("error") or data))
        return data

    def ams_set_best_effort(self, printer, slot, color_hex=None, vendor=None, preset=None):
        """Best-effort sync of non-RFID tray color/preset to printer via bsgui."""
        try:
            norm = normalize_bsgui_slot(slot)
            if norm == "Ext":
                return {"ok": False, "skipped": "external"}
            code, data = self.http.request_json(
                "POST",
                "%s/action" % printer["bsgui_url"],
                body={"cmd": "ams-set", "args": {"slot": norm, "colour": color_hex, "vendor": vendor, "preset": preset}},
                timeout=30.0,
            )
            return data if 200 <= code < 300 else {"ok": False, "error": str(data)}
        except Exception as e:
            return {"ok": False, "error": str(e)}
