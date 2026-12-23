"""Read the printer's own cloud MQTT report (written by bambu_cloud.py watch).

Actions verify their outcome against this report in addition to what Studio draws on screen, and use it for
preconditions (e.g. refusing pause/speed during the start sequence at layer 0).
Never logs or returns secrets (cloud-status.json holds only printer telemetry).
"""
import os
import sys
import time

_REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _REPO not in sys.path:
    sys.path.insert(0, _REPO)
try:
    from cloud import status_store
except ImportError:
    _cloud_dir = os.path.join(_REPO, "cloud")
    if _cloud_dir not in sys.path:
        sys.path.append(_cloud_dir)
    import status_store  # noqa: E402

_DEFAULT_STATUS_FILE = status_store.status_file()
STATUS_FILE = _DEFAULT_STATUS_FILE
FRESH_S = status_store.DEFAULT_FRESH_S           # bambu_cloud.py asks for a full report every 300 s
BUSY_STATES = ("RUNNING", "PAUSE", "PREPARE", "SLICING")
IDLE_STATES = ("IDLE", "FINISH", "FAILED")

_num = status_store.num


def _status_path():
    return STATUS_FILE if STATUS_FILE != _DEFAULT_STATUS_FILE else status_store.status_file()


def read(now=None):
    """Normalized cloud report dict, or None when missing, disconnected or stale."""
    t = now if now is not None else time.time()
    c = status_store.read_raw_status(path=_status_path(), max_age_s=FRESH_S, now=t)
    if c is None:
        return None
    p = c["print"]
    at = c.get("at") or 0
    lights = {x.get("node"): x.get("mode") for x in p.get("lights_report") or [] if isinstance(x, dict)}
    ams = p.get("ams") if isinstance(p.get("ams"), dict) else {}
    tn = _num(ams.get("tray_now"))
    trays = {}
    for u in (ams.get("ams") or [])[:1]:
        if not isinstance(u, dict):
            continue
        for tr in u.get("tray") or []:
            if not isinstance(tr, dict):
                continue
            tid = _num(tr.get("id"))
            if tid is not None:
                trays[tid] = {
                    "exists": bool(tr.get("tray_type")),
                    "type": tr.get("tray_type") or "",
                    "colour": (tr.get("tray_color") or "")[:6].upper(),
                    "brand": tr.get("tray_sub_brands") or "",
                    "info_idx": tr.get("tray_info_idx") or "",
                }
    exp = c.get("token_expires_at")
    return {
        "at": at,
        "age_s": round(t - at, 1),
        "token_days_left": round((exp - t) / 86400.0, 1) if isinstance(exp, (int, float)) else None,
        "state": p.get("gcode_state"),
        "subtask_name": p.get("subtask_name") or "",
        "layer_num": _num(p.get("layer_num")) or 0,
        "total_layers": _num(p.get("total_layer_num")) or 0,
        "nozzle": _num(p.get("nozzle_temper")),
        "nozzle_target": _num(p.get("nozzle_target_temper")),
        "bed": _num(p.get("bed_temper")),
        "bed_target": _num(p.get("bed_target_temper")),
        "chamber_light": lights.get("chamber_light") == "on" if "chamber_light" in lights else None,
        "speed_pct": _num(p.get("spd_mag")),
        "speed_level": _num(p.get("spd_lvl")),
        "tray_now": tn if tn is not None and tn < 254 else None,
        "ams_trays": trays,
    }


def request_refresh():
    """Ask bambu_cloud.py watch to send a read-only pushall so changes that don't emit deltas (e.g. lamp) land fast."""
    status_store.request_pushall(_status_path())


def wait(pred, timeout, every=0.5):
    """Poll the cloud report until pred(c) is truthy or timeout expires. Returns (ok, last_report)."""
    end = time.time() + timeout
    c = read()
    if c is not None and pred(c):
        return True, c
    last_req = 0.0
    while time.time() < end:
        now = time.time()
        if now - last_req >= 4.0:
            request_refresh()
            last_req = now
        time.sleep(every)
        c = read()
        if c is not None and pred(c):
            return True, c
    return False, c


def in_start_sequence(c):
    """True while a print is in its start sequence (layer 0), when P1S ignores pause and speed."""
    return c is not None and c.get("state") in ("PREPARE", "RUNNING") and (c.get("layer_num") or 0) == 0
