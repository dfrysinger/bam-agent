"""Standalone built-in auto printer power-off & direct smart-plug controller.

Zero Home Assistant dependency: supports direct LAN smart plugs (Shelly Gen2 RPC,
Shelly Gen1 HTTP) as well as delegating to a configured printer gateway plug endpoint.

Preserves all print-safety invariants:
- Arms ONLY on observed transitions (busy -> FINISH, AMS dry finish, or busy -> FAILED
  without user-cancel evidence). Never arms cold on startup for an already-finished print.
- Holds while AMS is drying and restarts the full delay once drying ends.
- Disarms on any user intervention (printer busy, AMS loading/unloading, open queue item,
  cancel HMS 0500400E, offline/power-cycle, plug not ON, or explicit user cancel).
- Waits for nozzle temperature to cool below the configured threshold (default 50 C).
- Optionally waits for the built-in video recorder to finish saving a failure clip.
- Performs a final live re-read of printer status and plug state immediately before off.
"""
import json
import os
import threading
import time
import urllib.error
import urllib.request

BUSY_STATES = frozenset({"RUNNING", "PREPARE", "PAUSE", "PAUSED", "SLICING"})
OFFLINE_STATES = frozenset({"OFFLINE", "UNKNOWN", "", None})
TERMINAL_QUEUE = frozenset({"completed", "cancelled", "failed", "skipped"})
USER_CANCEL_HMS = "0500400E"

DEFAULT_AUTOMATION_PATH = os.path.expanduser("~/.bam-agent/automation.json")
_AUTOMATION_STORE_LOCK = threading.RLock()


def _load_automation_store(path=None):
    p = os.path.expanduser(path or os.environ.get("BAM_AUTOMATION_CONFIG") or DEFAULT_AUTOMATION_PATH)
    with _AUTOMATION_STORE_LOCK:
        try:
            with open(p, encoding="utf-8") as fh:
                data = json.load(fh)
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}


def _save_automation_store(data, path=None):
    p = os.path.expanduser(path or os.environ.get("BAM_AUTOMATION_CONFIG") or DEFAULT_AUTOMATION_PATH)
    with _AUTOMATION_STORE_LOCK:
        os.makedirs(os.path.dirname(os.path.abspath(p)) or ".", exist_ok=True)
        tmp = "%s.tmp.%d.%d" % (p, os.getpid(), threading.get_ident())
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=2)
            fh.write("\n")
        os.replace(tmp, p)


def update_automation_store(key, value, path=None, subkey=None):
    """Atomically read-modify-write automation.json under the shared store lock."""
    with _AUTOMATION_STORE_LOCK:
        store = _load_automation_store(path)
        if subkey is not None:
            section = store.get(key)
            if not isinstance(section, dict):
                section = {}
                store[key] = section
            section[str(subkey)] = value
        else:
            store[key] = value
        _save_automation_store(store, path)
        return store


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


def _default_policy():
    return {
        "enabled": False,
        "delay_min": 60,
        "cool_nozzle_c": 50,
        "on_finish": True,
        "on_dry": True,
        "on_failure": True,
        "wait_for_failure_clip": True,
    }


def _has_user_cancel_hms(status):
    for err in status.get("hms_errors") or []:
        code = str(err.get("code") or err.get("attr") or "").replace("_", "").upper()
        if USER_CANCEL_HMS in code:
            return True
    return False


class PrinterPowerWatcher:
    """Single-printer auto power-off state machine."""

    def __init__(self, printer_id, policy=None, clock=time.monotonic):
        self.printer_id = str(printer_id)
        self.policy = dict(_default_policy())
        if policy:
            self.policy.update(policy)
        self.clock = clock
        self.prev = None
        self.armed = None  # {"kind": "finish"|"dry"|"failure", "why", "since", "task_name", "hold_reason"}
        self.cancel_seen = False
        self.fired_count = 0
        self.last_event = None
        self.last_fired_at = None

    def update_policy(self, patch):
        for k in ("enabled", "on_finish", "on_dry", "on_failure", "wait_for_failure_clip"):
            if k in patch:
                self.policy[k] = bool(patch[k])
        if "delay_min" in patch:
            self.policy["delay_min"] = max(1, min(480, int(round(float(patch["delay_min"])))))
        if "cool_nozzle_c" in patch:
            self.policy["cool_nozzle_c"] = max(30, min(80, int(round(float(patch["cool_nozzle_c"])))))
        if not self.policy["enabled"] and self.armed:
            self._disarm("disabled by user")

    def cancel_countdown(self, why="cancelled by user"):
        if self.armed:
            self._disarm(why)
            return True
        return False

    def _arm(self, kind, why, now, task_name=""):
        self.armed = {
            "kind": kind,
            "why": why,
            "since": now,
            "task_name": task_name or "",
            "hold_reason": None,
        }
        self.last_event = "%s; power-off in %d min" % (why, int(self.policy["delay_min"]))

    def _disarm(self, why):
        self.armed = None
        self.last_event = "power-off cancelled: %s" % why

    @staticmethod
    def _offline(s):
        return (not s.get("connected")) or (str(s.get("state") or "").upper() in OFFLINE_STATES)

    @staticmethod
    def _busy(s):
        st = str(s.get("state") or "").upper()
        ams_main = s.get("ams_status_main")
        return st in BUSY_STATES or (ams_main not in (0, None))

    @staticmethod
    def _has_open_queue(queue):
        for q in queue or []:
            if str(q.get("status") or "").lower() not in TERMINAL_QUEUE:
                return True
        return False

    def step(self, read_status_fn, read_plug_fn, read_queue_fn, power_off_fn,
             clip_ready_fn=None, now=None):
        """Advance state machine by one poll tick. Pure and deterministic under mocked clock/IO."""
        now = self.clock() if now is None else now
        try:
            s = read_status_fn()
        except Exception:
            return
        if not isinstance(s, dict):
            return

        prev, self.prev = self.prev, s
        st_now = str(s.get("state") or "").upper()
        if st_now in BUSY_STATES:
            if _has_user_cancel_hms(s):
                self.cancel_seen = True
            elif prev is None or str(prev.get("state") or "").upper() not in BUSY_STATES:
                self.cancel_seen = False

        if self.policy.get("enabled") and prev is not None and not self._offline(prev) and not self._offline(s):
            prev_st = str(prev.get("state") or "").upper()
            task = str(s.get("subtask_name") or prev.get("subtask_name") or "").strip()
            if prev_st in BUSY_STATES and st_now == "FINISH" and self.policy.get("on_finish", True):
                self._arm("finish", "Print finished" + (f" ({task})" if task else ""), now, task)
                self.cancel_seen = False
            elif prev.get("drying") and not s.get("drying") and self.policy.get("on_dry", True):
                self._arm("dry", "AMS drying finished", now, "")
            elif prev_st in BUSY_STATES and st_now == "FAILED" and self.policy.get("on_failure", True):
                if _has_user_cancel_hms(s) or self.cancel_seen:
                    self.last_event = "Print cancelled by user; auto power-off skipped"
                else:
                    self._arm("failure", "Print failed" + (f" ({task})" if task else ""), now, task)
                self.cancel_seen = False

        if not self.armed:
            return
        if not self.policy.get("enabled"):
            return self._disarm("disabled")

        a = self.armed
        if self._offline(s):
            return self._disarm("printer went offline")
        if self._busy(s):
            return self._disarm("printer is busy (%s)" % st_now)
        if _has_user_cancel_hms(s):
            return self._disarm("user cancelled print")
        if a["kind"] == "failure":
            if st_now not in ("FAILED", "IDLE"):
                return self._disarm("printer state changed to %s" % st_now)
            if s.get("drying"):
                return self._disarm("AMS drying started (user stepped in)")
            if a["task_name"] and s.get("subtask_name") and s.get("subtask_name") != a["task_name"]:
                return self._disarm("new print started")
        else:
            if s.get("drying"):
                a["hold_reason"] = "Holding for AMS drying"
                return

        try:
            queue = read_queue_fn() if read_queue_fn else []
            plug_info = read_plug_fn()
            plug_st = plug_info.get("state") if isinstance(plug_info, dict) else plug_info
        except Exception:
            a["hold_reason"] = "Waiting for plug/queue read"
            return

        if self._has_open_queue(queue):
            return self._disarm("queued print waiting")
        if plug_st is None or str(plug_st).lower() in ("unknown", "unavailable"):
            a["hold_reason"] = "Plug unreachable; holding countdown"
            return
        if str(plug_st).upper() != "ON":
            return self._disarm("plug is %s" % plug_st)

        delay_s = float(self.policy.get("delay_min", 60)) * 60.0
        if (now - a["since"]) < delay_s:
            a["hold_reason"] = None
            return

        noz = (s.get("temperatures") or {}).get("nozzle")
        cool_c = float(self.policy.get("cool_nozzle_c", 50))
        if noz is None or float(noz) >= cool_c:
            a["hold_reason"] = "Waiting for nozzle < %d°C (now %s°C)" % (
                int(cool_c), ("%.0f" % float(noz)) if noz is not None else "?"
            )
            return

        if a["kind"] == "failure" and self.policy.get("wait_for_failure_clip", True) and clip_ready_fn is not None:
            if not clip_ready_fn():
                a["hold_reason"] = "Waiting for failure video clip to finish saving"
                return

        # Final atomic re-check right before cutting mains
        try:
            s2 = read_status_fn()
            q2 = read_queue_fn() if read_queue_fn else []
            p2 = read_plug_fn()
            plug2 = p2.get("state") if isinstance(p2, dict) else p2
        except Exception:
            a["hold_reason"] = "Final safety re-check failed; retrying"
            return

        if (self._offline(s2) or self._busy(s2) or s2.get("drying") or self._has_open_queue(q2)
                or str(plug2 or "").upper() != "ON"
                or str(s2.get("state") or "").upper() != st_now):
            return self._disarm("printer or plug state changed during final check")

        try:
            power_off_fn()
        except Exception as e:
            a["hold_reason"] = "Power-off failed: %s" % e
            return

        self.fired_count += 1
        self.last_fired_at = time.time()
        self.last_event = "Powered off printer (%s)" % a["why"]
        self.armed = None

    def snapshot(self, now=None):
        now = self.clock() if now is None else now
        delay_s = float(self.policy.get("delay_min", 60)) * 60.0
        rem_s = None
        if self.armed:
            rem_s = max(0.0, delay_s - (now - self.armed["since"]))
        return {
            **self.policy,
            "armed": bool(self.armed),
            "kind": self.armed["kind"] if self.armed else None,
            "reason": self.armed["why"] if self.armed else None,
            "remaining_s": round(rem_s, 1) if rem_s is not None else None,
            "hold_reason": self.armed["hold_reason"] if self.armed else None,
            "fired_count": self.fired_count,
            "last_event": self.last_event,
            "last_fired_at": self.last_fired_at,
        }


class AutoPowerManager:
    """Background manager running PrinterPowerWatcher for all configured printers."""

    def __init__(self, printer_mgr, video_mgr=None, config_path=None, poll_s=15.0):
        self.printer_mgr = printer_mgr
        self.video_mgr = video_mgr
        self.config_path = config_path
        self.poll_s = float(poll_s)
        self._lock = threading.Lock()
        self._watchers = {}
        self._stop = threading.Event()
        self._thread = None
        self._load_all()

    def _load_all(self):
        store = _load_automation_store(self.config_path)
        ap_map = store.get("auto_power") if isinstance(store.get("auto_power"), dict) else {}
        for pr in self.printer_mgr.printers:
            pid = pr["id"]
            pol = dict(_default_policy())
            if isinstance(pr.get("auto_power"), dict):
                pol.update(pr["auto_power"])
            if isinstance(ap_map.get(pid), dict):
                pol.update(ap_map[pid])
            self._watchers[pid] = PrinterPowerWatcher(pid, policy=pol)

    def _save_policy_locked(self, printer_id, policy):
        update_automation_store("auto_power", dict(policy), path=self.config_path, subkey=str(printer_id))

    def _ensure_watcher_locked(self, printer_id):
        w = self._watchers.get(printer_id)
        if w is None:
            w = PrinterPowerWatcher(printer_id)
            self._watchers[printer_id] = w
        return w

    def get_state(self, printer_id):
        with self._lock:
            return self._ensure_watcher_locked(printer_id).snapshot()

    def configure(self, printer_id, patch):
        with self._lock:
            w = self._ensure_watcher_locked(printer_id)
            if patch.get("cancel_countdown"):
                w.cancel_countdown("cancelled from dashboard")
            w.update_policy(patch)
            self._save_policy_locked(printer_id, w.policy)
            return w.snapshot()

    def start(self):
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name="bam-auto-power", daemon=True)
        self._thread.start()

    def stop(self):
        self._stop.set()

    def _loop(self):
        while not self._stop.wait(self.poll_s):
            for pr in list(self.printer_mgr.printers):
                pid = pr["id"]
                with self._lock:
                    w = self._ensure_watcher_locked(pid)
                    enabled = bool(w.policy.get("enabled"))
                if not enabled:
                    continue
                try:
                    self.tick_printer(pr)
                except Exception:
                    pass

    def tick_printer(self, pr):
        pid = pr["id"]
        with self._lock:
            w = self._ensure_watcher_locked(pid)

        def read_status():
            return self.printer_mgr.get_status(pr, include_plug=True)

        def read_plug():
            return DirectPlugAdapter.status(pr, gateway_plug_fn=self.printer_mgr.get_plug_info)

        def read_queue():
            return self.printer_mgr.get_queue(pr)

        def power_off():
            return DirectPlugAdapter.set_power(pr, False, gateway_set_fn=self.printer_mgr.set_plug)

        def clip_ready():
            if not self.video_mgr:
                return True
            return self.video_mgr.is_failure_clip_ready(pid)

        with self._lock:
            w.step(read_status, read_plug, read_queue, power_off, clip_ready_fn=clip_ready)
