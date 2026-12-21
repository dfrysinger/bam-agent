"""Config-driven multi-printer, smart-plug, AMS-cache, and bsgui adapter.

Public-repo clean: all printer endpoints, plug IDs, capabilities, and optional
external video-mode file paths come from BAM_PRINTERS_CONFIG (or localhost
defaults). Never hardcodes personal hostnames, entity IDs, paths, or secrets.
"""
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request

from workspace import filaments

DEFAULT_CONFIG_PATH = os.path.expanduser("~/.bam-agent/printers.json")
DEFAULT_AMS_CACHE_PATH = os.path.expanduser("~/.bam-agent/ams_cache.json")
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
BUSY_STATES = frozenset({"RUNNING", "PREPARE", "PAUSE", "PAUSED", "SLICING"})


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
    """Normalize UI/API slot names ('EXT' -> 'Ext', 'A1'..'A4' preserved) for gui/printjob.py."""
    s = str(slot or "").strip()
    if s.upper() == "EXT":
        return "Ext"
    if s.upper() in ("A1", "A2", "A3", "A4"):
        return s.upper()
    raise ValueError("invalid printer mapping slot: %r" % slot)


def slot_to_gateway_index(slot):
    """Map slot label ('A1'..'A4' -> 0..3, 'EXT'/'Ext' -> 254) for printer_gateway /api/v1/queue."""
    s = str(slot or "").strip().upper()
    if s == "EXT":
        return 254
    if len(s) == 2 and s[0] == "A" and s[1].isdigit():
        return int(s[1]) - 1
    return 254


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


class PrinterManager:
    """Stateless-plus-AMS-cache adapter to printer_gateway (:8010) and bsgui (:8011)."""

    def __init__(self, printers=None, config_path=None, ams_cache_path=None, http_client=None):
        self.printers = list(printers) if printers is not None else load_printers(config_path)
        self.by_id = {p["id"]: p for p in self.printers}
        self.ams_cache_path = os.path.expanduser(
            ams_cache_path or os.environ.get("BAM_AMS_CACHE") or DEFAULT_AMS_CACHE_PATH
        )
        self.http = http_client or DefaultHttpClient()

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
        cache = self._load_ams_cache()
        cache[str(printer_id)] = {"trays": trays, "updated_at": time.time()}
        os.makedirs(os.path.dirname(os.path.abspath(self.ams_cache_path)) or ".", exist_ok=True)
        tmp = self.ams_cache_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(cache, fh, indent=2)
        os.replace(tmp, self.ams_cache_path)

    def _parse_trays(self, status_payload):
        trays = []
        for unit in status_payload.get("ams") or []:
            unit_id = int(unit.get("id") or 0)
            for tr in unit.get("tray") or []:
                if tr.get("exists") is False:
                    continue
                tid = tr.get("id")
                try:
                    slot_num = unit_id * 4 + int(tid) + 1
                except (TypeError, ValueError):
                    continue
                ttype = str(tr.get("tray_type") or "").strip()
                tcol = str(tr.get("tray_color") or "").strip()
                if not ttype and not tcol:
                    continue
                sub = str(tr.get("tray_sub_brands") or ttype or ("Slot A%d" % slot_num)).strip()
                rem_pct = tr.get("remain")
                tag_uid = str(tr.get("tag_uid") or "")
                is_rfid = bool(
                    (tag_uid and tag_uid not in ("0000000000000000", "0"))
                    or (isinstance(rem_pct, (int, float)) and rem_pct >= 0 and tr.get("tray_info_idx"))
                )
                trays.append({
                    "slot": "A%d" % slot_num,
                    "name": sub,
                    "material": ttype or "PLA",
                    "color_hex": filaments.normalize_hex(tcol[:6]),
                    "remain_pct": rem_pct,
                    "remain_g": filaments.remain_pct_to_grams(rem_pct),
                    "is_rfid": is_rfid,
                    "tray_info_idx": str(tr.get("tray_info_idx") or ""),
                })
        return trays

    def get_plug_state(self, printer):
        plug_id = printer.get("smart_plug_id")
        if plug_id is None or not printer.get("gateway_url"):
            return None
        try:
            code, data = self.http.request_json(
                "GET", "%s/api/v1/smart-plugs/%s/status" % (printer["gateway_url"], plug_id), timeout=5.0
            )
            if 200 <= code < 300 and isinstance(data, dict):
                st = data.get("state")
                return str(st).upper() if st else None
        except AdapterError:
            pass
        return None

    def set_plug(self, printer, on):
        plug_id = printer.get("smart_plug_id")
        if plug_id is None or not printer.get("gateway_url"):
            raise AdapterError("printer %r has no smart plug configured" % printer["id"])
        action = "on" if on else "off"
        code, data = self.http.request_json(
            "POST",
            "%s/api/v1/smart-plugs/%s/control" % (printer["gateway_url"], plug_id),
            body={"action": action},
            timeout=10.0,
        )
        if not (200 <= code < 300) or (isinstance(data, dict) and data.get("ok") is False):
            raise AdapterError("smart plug %s failed (%s): %s" % (action, code, data))
        return {"ok": True, "action": action, "response": data}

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
        # Skip redundant smart-plug roundtrip when the printer is already online & connected!
        if not include_plug or printer.get("smart_plug_id") is None:
            plug_state = None
        elif connected:
            plug_state = "ON"
        else:
            plug_state = self.get_plug_state(printer)
        state = str((live or {}).get("state") or ("OFFLINE" if not connected else "IDLE")).upper()
        temps = (live or {}).get("temperatures") or {}
        busy = state in BUSY_STATES
        drying = bool((live or {}).get("drying") or any(
            int(u.get("dry_time") or 0) > 0 for u in ((live or {}).get("ams") or [])
        ))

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
        def _opt_float(val):
            try:
                return float(val) if val is not None else None
            except (TypeError, ValueError):
                return None

        return {
            "printer_id": printer["id"],
            "name": printer["name"],
            "model": printer.get("model") or "P1S",
            "connected": connected,
            "state": state,
            "progress": _opt_float((live or {}).get("progress")) if connected else None,
            "remaining_min": _opt_float((live or {}).get("remaining_time")) if connected else None,
            "layer_num": (live or {}).get("layer_num") if connected else None,
            "total_layers": (live or {}).get("total_layers") if connected else None,
            "busy": busy,
            "drying": drying,
            "plug_state": plug_state,
            "temperatures": {
                "bed": _opt_float(temps.get("bed")) if connected else None,
                "bed_target": _opt_float(temps.get("bed_target")) if connected else None,
                "nozzle": _opt_float(temps.get("nozzle")) if connected else None,
                "nozzle_target": _opt_float(temps.get("nozzle_target")) if connected else None,
                "chamber": _opt_float(temps.get("chamber")) if connected else None,
            },
            "ams_online": ams_online,
            "ams_cached": cached,
            "trays": merged_trays,
            "hms_errors": (live or {}).get("hms_errors") or [],
            "gateway_error": gateway_error,
            "status_age_s": (live or {}).get("status_age_s"),
        }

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
        tmp = vpath + ".tmp.%d" % os.getpid()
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
