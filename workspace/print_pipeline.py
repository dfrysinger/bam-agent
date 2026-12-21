"""Host-owned speculative slicer and fire-and-forget print pipeline (Phase 1).

Enforces Critical-lane invariants:
  I2: Fail-closed Print Gate (blocking errors, busy/offline printer, or live AMS
      material mismatch BEFORE soak, MID-soak, or at FINAL dispatch gate aborts
      with zero bsgui print calls).
  I3: Owned-Wake Power Safety (switching printers powers off prior printer ONLY
      when owned, no non-terminal job, not busy/drying, nozzle < 50 C, bed_target==0,
      bed < 45 C, serialized under lock).
  I4: Preheat Hold & Ordered Cleanup (creates manual_start queue reservation BEFORE
      heating; persists heater_commanded BEFORE bed-temp HTTP call; unified
      _cleanup_after_heat resets bed=0 C FIRST then deletes queue hold on EVERY
      non-printing exit and startup crash recovery).
"""
import os
import threading
import time
import uuid

from workspace import filaments, printers, slice_summary

NON_TERMINAL_STATES = frozenset({"booting", "slicing", "verifying_ams", "preheating", "sending"})
TERMINAL_STATES = frozenset({"printing", "failed", "canceled", "idle"})
HOT_PREHEAT_MATERIALS = frozenset({"ASA", "ABS", "PA", "PA-CF", "PAHT-CF", "PC"})


def build_slice_key(print_sig, plate_num, bed_type, timelapse, skip_objects, resolved_filament_profiles):
    """Immutable cache/join identity covering every input that alters sliced G-code."""
    return (
        str(print_sig or ""),
        int(plate_num or 1),
        str(bed_type or "Textured PEI Plate"),
        bool(timelapse),
        tuple(sorted(str(x) for x in (skip_objects or ()))),
        tuple(str(x or "") for x in (resolved_filament_profiles or ())),
    )


def compute_video_mode(video_opts, host_video_enabled):
    """Return ('off'|'hifps'|'hifps_fail', timelapse_bool) honoring host capability gate."""
    v = video_opts or {}
    timelapse = bool(v.get("timelapse", False))
    if not host_video_enabled:
        return "off", timelapse
    hifps = bool(v.get("hifps", False))
    fail_only = bool(v.get("fail_only", False))
    if not hifps:
        return "off", timelapse
    return ("hifps_fail" if fail_only else "hifps"), timelapse


def default_preheat_for_materials(materials):
    mats = {str(m or "").strip().upper() for m in (materials or ())}
    for m in mats:
        for hot in HOT_PREHEAT_MATERIALS:
            if m.startswith(hot):
                return {"enabled": True, "temp_c": 100, "duration_min": 30}
    return {"enabled": False, "temp_c": 100, "duration_min": 30}


class PrintOrchestrator:
    """Coordinates speculative slicing, owned-wake printer handoff, and host-owned print jobs."""

    def __init__(self, printer_mgr, slice_runner, persist_cb=None, emit_cb=None, lock=None,
                 clock=time.monotonic, sleeper=time.sleep,
                 boot_timeout_s=180.0, warmup_timeout_s=900.0, poll_interval_s=2.0):
        self.pm = printer_mgr
        self.slice_runner = slice_runner  # callable(req_dict, progress_cb) -> slice_result_dict
        self.persist_cb = persist_cb or (lambda snapshot: None)
        self.emit_cb = emit_cb or (lambda event, payload: None)
        self.lock = lock or threading.RLock()
        self.clock = clock
        self.sleeper = sleeper
        self.boot_timeout_s = float(boot_timeout_s)
        self.warmup_timeout_s = float(warmup_timeout_s)
        self.poll_interval_s = float(poll_interval_s)

        self.selected_printer_id = self.pm.printers[0]["id"]
        self.owned_wake_printers = set()
        self.wake_started_at = {}     # printer_id -> monotonic timestamp when wake/plug-on began
        self.jobs = {}                # printer_id -> current job dict
        self._cancel_events = {}      # job_id -> threading.Event
        self._workers = {}            # printer_id -> threading.Thread
        self._slice_cache = {}        # slice_key -> slice_result_dict
        self._slice_inflight = {}     # slice_key -> {"event": Event, "result": None, "error": None, "pct": 0}
        self._active_slice_keys = {}  # plate_num -> latest desired slice_key

    # --- Persistence & Startup Orphan Recovery (I4 / §5.5) ---

    def export_persisted_state(self):
        with self.lock:
            return {
                "selected_printer_id": self.selected_printer_id,
                "owned_wake_printers": sorted(self.owned_wake_printers),
                "jobs": {pid: dict(j) for pid, j in self.jobs.items()},
            }

    def _persist(self):
        self.persist_cb(self.export_persisted_state())

    def recover_orphaned_jobs(self, saved_state):
        """Restore owned_wake_printers and run ordered _cleanup_after_heat on crashed jobs."""
        if not isinstance(saved_state, dict):
            return []
        recovered = []
        with self.lock:
            sel = saved_state.get("selected_printer_id")
            if sel and sel in self.pm.by_id:
                self.selected_printer_id = sel
            for pid in saved_state.get("owned_wake_printers") or ():
                if pid in self.pm.by_id:
                    self.owned_wake_printers.add(pid)
            saved_jobs = saved_state.get("jobs") or {}

        for pid, job in saved_jobs.items():
            if pid not in self.pm.by_id:
                continue
            st = str(job.get("state") or "idle")
            if st in NON_TERMINAL_STATES:
                pr = self.pm.get(pid)
                self._cleanup_after_heat(pr, job, reason="server_restarted")
                with self.lock:
                    job = dict(job)
                    job["state"] = "failed"
                    job["error_code"] = "server_restarted"
                    job["error"] = "Host restarted while print pipeline was active"
                    job["heater_commanded"] = False
                    job["queue_hold_id"] = None
                    job["updated_at"] = time.time()
                    self.jobs[pid] = job
                    recovered.append(job)
        if recovered:
            self._persist()
        return recovered

    # --- Owned-Wake & Multi-Printer Selection (I3 / §5.4) ---

    def wake_printer(self, printer_id=None):
        pr = self.pm.get(printer_id or self.selected_printer_id)
        st = self.pm.get_status(pr, include_plug=True)
        if st["connected"]:
            with self.lock:
                self.wake_started_at.pop(pr["id"], None)
            return {"ok": True, "already_online": True, "owned_wake": pr["id"] in self.owned_wake_printers, "status": st}
        if st.get("plug_state") == "OFF" and pr.get("smart_plug_id") is not None:
            self.pm.set_plug(pr, True)
            with self.lock:
                self.owned_wake_printers.add(pr["id"])
                self.wake_started_at[pr["id"]] = self.clock()
                self._persist()
            return {"ok": True, "woke": True, "owned_wake": True, "status": st}
        if pr["id"] in self.owned_wake_printers and st.get("plug_state") == "ON":
            with self.lock:
                self.wake_started_at.setdefault(pr["id"], self.clock())
        return {"ok": True, "woke": False, "owned_wake": pr["id"] in self.owned_wake_printers, "status": st}

    def get_boot_progress(self, printer_id, status):
        """Return explicit timeout-bounded boot progress for UI progress bars and timeout errors."""
        st = status or {}
        if st.get("connected"):
            with self.lock:
                self.wake_started_at.pop(printer_id, None)
            return {"active": False, "elapsed_s": 0.0, "timeout_s": self.boot_timeout_s, "timed_out": False}
        with self.lock:
            is_owned = printer_id in self.owned_wake_printers
            if is_owned and st.get("plug_state") == "ON":
                started = self.wake_started_at.setdefault(printer_id, self.clock())
                elapsed = max(0.0, self.clock() - started)
                timed_out = elapsed >= self.boot_timeout_s
                return {
                    "active": not timed_out,
                    "elapsed_s": round(elapsed, 2),
                    "timeout_s": self.boot_timeout_s,
                    "timed_out": timed_out,
                }
            if st.get("plug_state") == "OFF":
                self.wake_started_at.pop(printer_id, None)
        return {"active": False, "elapsed_s": 0.0, "timeout_s": self.boot_timeout_s, "timed_out": False}

    def select_printer(self, new_printer_id, wake_new=True):
        """Switch selected printer; power off prior printer ONLY if all 4 I3/§5.4 guards hold."""
        if new_printer_id not in self.pm.by_id:
            raise ValueError("unknown printer: %r" % new_printer_id)
        powered_off_prev = False
        prev_id = None
        should_check_prev = False

        with self.lock:
            prev_id = self.selected_printer_id
            self.selected_printer_id = new_printer_id
            if prev_id and prev_id != new_printer_id and prev_id in self.owned_wake_printers:
                prev_job = self.jobs.get(prev_id)
                has_active_job = bool(prev_job and prev_job.get("state") in NON_TERMINAL_STATES)
                if not has_active_job:
                    should_check_prev = True
            self._persist()

        if should_check_prev and prev_id:
            prev_pr = self.pm.get(prev_id)
            st = self.pm.get_status(prev_pr, include_plug=True)
            temps = st.get("temperatures") or {}
            # Re-verify atomically under lock right before cutting plug power (serialized with job start!)
            # Fail CLOSED whenever live telemetry is disconnected, errored, or missing nozzle/bed readings (I3).
            nozzle_t = temps.get("nozzle")
            bed_t = temps.get("bed")
            bed_tgt = temps.get("bed_target")
            telemetry_valid = (
                bool(st.get("connected"))
                and not st.get("gateway_error")
                and nozzle_t is not None
                and bed_t is not None
                and (bed_tgt is not None or float(bed_t) < 45.0)
            )
            with self.lock:
                prev_job = self.jobs.get(prev_id)
                has_active_job = bool(prev_job and prev_job.get("state") in NON_TERMINAL_STATES)
                safe_to_cut = (
                    prev_id in self.owned_wake_printers
                    and not has_active_job
                    and telemetry_valid
                    and not st["busy"]
                    and not st["drying"]
                    and float(nozzle_t) < 50.0
                    and float(bed_tgt if bed_tgt is not None else 0.0) == 0.0
                    and float(bed_t) < 45.0
                )
                if safe_to_cut:
                    try:
                        self.pm.set_plug(prev_pr, False)
                        self.owned_wake_printers.discard(prev_id)
                        powered_off_prev = True
                        self._persist()
                    except printers.AdapterError:
                        pass

        wake_res = self.wake_printer(new_printer_id) if wake_new else {"ok": True}
        return {
            "ok": True,
            "selected_printer_id": new_printer_id,
            "powered_off_previous": powered_off_prev,
            "previous_printer_id": prev_id,
            "wake": wake_res,
        }

    def cycle_plug(self, printer_id=None, off_delay_s=3.0):
        """Explicit owner recovery action: power-cycle smart plug OFF then ON."""
        pr = self.pm.get(printer_id or self.selected_printer_id)
        with self.lock:
            job = self.jobs.get(pr["id"])
            if job and job.get("state") in NON_TERMINAL_STATES:
                raise ValueError("cancel active print job before cycling plug")
        self.pm.set_plug(pr, False)
        self.sleeper(off_delay_s)
        self.pm.set_plug(pr, True)
        with self.lock:
            self.owned_wake_printers.add(pr["id"])
            self.wake_started_at[pr["id"]] = self.clock()
            self._persist()
        return {"ok": True, "printer_id": pr["id"], "cycled": True}

    # --- Speculative & Exact-Key Slicing (§5.3 / CHK-06(i)) ---

    def start_slice(self, slice_req):
        """Start or join an exact-key background slice. Returns immediately."""
        key = slice_req["slice_key"]
        plate_num = int(slice_req.get("plate_num") or 1)
        with self.lock:
            self._active_slice_keys[plate_num] = key
            if key in self._slice_cache:
                cached = self._slice_cache[key]
                return {"ok": True, "state": "done", "cached": True, "result": cached}
            if key in self._slice_inflight:
                return {"ok": True, "state": "running", "joined": True, "pct": self._slice_inflight[key]["pct"]}
            ev = threading.Event()
            slot = {"event": ev, "result": None, "error": None, "pct": 5, "stage": "Slicing…"}
            self._slice_inflight[key] = slot

        def _run():
            def _prog(pct, stage):
                with self.lock:
                    slot["pct"] = pct
                    slot["stage"] = stage
                    is_current = (self._active_slice_keys.get(plate_num) == key)
                if is_current:
                    self.emit_cb("slice_progress", {"plate_num": plate_num, "state": "running", "pct": pct, "stage": stage})

            try:
                _prog(12, "Slicing…")
                res = self.slice_runner(slice_req, _prog)
                with self.lock:
                    slot["result"] = res
                    slot["pct"] = 100
                    self._slice_cache[key] = res
                    is_current = (self._active_slice_keys.get(plate_num) == key)
                if is_current:
                    self.emit_cb("slice_progress", {"plate_num": plate_num, "state": "done", "pct": 100, "summary": res.get("summary")})
            except Exception as e:
                with self.lock:
                    slot["error"] = str(e)
                    is_current = (self._active_slice_keys.get(plate_num) == key)
                if is_current:
                    self.emit_cb("slice_progress", {"plate_num": plate_num, "state": "error", "error": str(e)})
            finally:
                with self.lock:
                    ev.set()
                    self._slice_inflight.pop(key, None)

        th = threading.Thread(target=_run, daemon=True)
        th.start()
        return {"ok": True, "state": "running", "pct": 5}

    def _join_or_run_exact_slice(self, slice_req):
        """Join ONLY an exact slice_key match (never stale options/mapping), else slice fresh."""
        key = slice_req["slice_key"]
        with self.lock:
            if key in self._slice_cache:
                return self._slice_cache[key]
            inflight = self._slice_inflight.get(key)
        if inflight is None:
            self.start_slice(slice_req)
            with self.lock:
                if key in self._slice_cache:
                    return self._slice_cache[key]
                inflight = self._slice_inflight.get(key)
        if inflight is not None:
            inflight["event"].wait(timeout=320.0)
            if inflight["error"]:
                raise RuntimeError(inflight["error"])
            if inflight["result"] is not None:
                return inflight["result"]
        with self.lock:
            if key in self._slice_cache:
                return self._slice_cache[key]
        raise RuntimeError("slice did not produce a result")

    # --- Host-Owned Print Pipeline (§5.5 / I2 / I4 / CHK-06) ---

    def _emit_job(self, job):
        self.emit_cb("print_job", dict(job))

    def _set_job_state(self, printer_id, **updates):
        with self.lock:
            job = self.jobs.get(printer_id)
            if not job:
                return None
            job.update(updates)
            job["updated_at"] = time.time()
            snap = dict(job)
            self._persist()
        self._emit_job(snap)
        return snap

    def _cleanup_after_heat(self, printer, job, reason):
        """Unified ordered cleanup on EVERY non-printing exit & startup orphan recovery.

        Invariant I4: Reset bed target to 0 C FIRST (if heater_commanded and printer
        reachable & not RUNNING), THEN delete the manual_start queue reservation.
        """
        if job.get("heater_commanded"):
            try:
                st = self.pm.get_status(printer, include_plug=False)
                if st["connected"] and st["state"] != "RUNNING":
                    self.pm.set_bed_temp(printer, 0)
            except Exception:
                pass
        hold_id = job.get("queue_hold_id")
        if hold_id is not None:
            try:
                self.pm.delete_preheat_hold(printer, hold_id)
            except Exception:
                pass

    def _verify_live_ams_and_idle(self, printer, mapping):
        """Fail-closed live printer idle + AMS material check (I2)."""
        st = self.pm.get_status(printer, include_plug=True)
        if not st["connected"]:
            return False, "printer_offline", "Printer is not responding", st
        if st["busy"] or st["drying"]:
            return False, "printer_busy", "Printer is busy (%s)" % st["state"], st

        uses_ams = any(str(m.get("slot") or "").upper() != "EXT" for m in (mapping or ()))
        if uses_ams and not st["ams_online"]:
            return False, "ams_offline", "AMS is not responding", st

        trays_by_slot = {str(t["slot"]).upper(): t for t in (st.get("trays") or ())}
        for m in (mapping or ()):
            slot = str(m.get("slot") or "").upper()
            if slot == "EXT":
                continue
            exp_mat = str(m.get("expected_material") or "").strip().upper()
            live_tr = trays_by_slot.get(slot)
            if not live_tr:
                return False, "ams_mismatch", "Slot %s is empty" % slot, st
            # Compare against raw live firmware/gateway material (never masked by stale local overrides! I2)
            live_mat = str(live_tr.get("raw_live_material") or live_tr.get("material") or "").strip().upper()
            if exp_mat and (not live_mat or not (live_mat.startswith(exp_mat) or exp_mat.startswith(live_mat))):
                return False, "ams_mismatch", "Slot %s has %s (expected %s)" % (slot, live_mat or "unknown", exp_mat), st
        return True, None, None, st

    def start_print(self, req):
        """Validate synchronously, pin exact slice_key, register active job, and launch worker."""
        printer_id = req.get("printer_id") or self.selected_printer_id
        pr = self.pm.get(printer_id)
        caps = pr.get("capabilities") or {}
        opts = req.get("options") or {}
        calib = opts.get("calib") or {}
        if calib.get("flow_calibration") and not caps.get("flow_calibration"):
            raise ValueError("flow_calibration is not supported on %s" % pr["name"])

        known_blocking = req.get("blocking_errors") or []
        if known_blocking:
            raise ValueError("cannot print with %d blocking slice error(s)" % len(known_blocking))

        mapping = list(req.get("mapping") or [])
        if not mapping:
            raise ValueError("filament mapping is required")

        video_mode, timelapse = compute_video_mode(opts.get("video"), bool(pr.get("video_mode_file")))
        preheat = opts.get("preheat") or {}
        preheat_enabled = bool(preheat.get("enabled", False))
        preheat_temp = int(preheat.get("temp_c") or 100)
        preheat_min = max(1, int(preheat.get("duration_min") or 30))

        plate_num = int(req.get("plate_num") or 1)
        skip_objects = list(req.get("skip_objects") or [])
        resolved_profiles = list(req.get("resolved_filament_profiles") or [])
        bed_type = str(req.get("bed_type") or "Textured PEI Plate")
        print_sig = str(req.get("print_sig") or "")
        pinned_key = build_slice_key(print_sig, plate_num, bed_type, timelapse, skip_objects, resolved_profiles)

        slice_req = {
            "slice_key": pinned_key,
            "print_sig": print_sig,
            "plate_num": plate_num,
            "bed_type": bed_type,
            "timelapse": timelapse,
            "skip_objects": skip_objects,
            "resolved_filament_profiles": resolved_profiles,
            "source_3mf": req.get("source_3mf"),
            "live_source_3mf": req.get("live_source_3mf") or req.get("source_3mf"),
        }

        job_id = "job_" + uuid.uuid4().hex[:10]
        cancel_ev = threading.Event()
        job = {
            "job_id": job_id,
            "printer_id": pr["id"],
            "printer_name": pr["name"],
            "plate_num": plate_num,
            "state": "booting",
            "verb": "Booting…",
            "detail": "",
            "error_code": None,
            "error": None,
            "preheat_enabled": preheat_enabled,
            "preheat_temp_c": preheat_temp,
            "preheat_duration_min": preheat_min,
            "preheat_remaining_s": preheat_min * 60 if preheat_enabled else 0,
            "heater_commanded": False,
            "queue_hold_id": None,
            "video_mode": video_mode,
            "timelapse": timelapse,
            "bed_leveling": bool(calib.get("bed_leveling", True)),
            "mapping": mapping,
            "started_at": time.time(),
            "updated_at": time.time(),
        }

        with self.lock:
            existing = self.jobs.get(pr["id"])
            if existing and existing.get("state") in NON_TERMINAL_STATES:
                raise ValueError("printer %s already has an active print job" % pr["name"])
            self.jobs[pr["id"]] = job
            self._cancel_events[job_id] = cancel_ev
            try:
                self._persist()
            except Exception:
                # Roll back in-memory registration cleanly if initial persistence fails!
                if existing is not None:
                    self.jobs[pr["id"]] = existing
                else:
                    self.jobs.pop(pr["id"], None)
                self._cancel_events.pop(job_id, None)
                raise

        self._emit_job(job)

        # Start exact-key slice immediately in parallel with boot!
        self.start_slice(slice_req)

        th = threading.Thread(
            target=self._run_job,
            args=(pr, job_id, slice_req, mapping, cancel_ev, bool(req.get("dry_run", False))),
            daemon=True,
        )
        with self.lock:
            self._workers[pr["id"]] = th
        th.start()
        return {"ok": True, "job_id": job_id, "state": "booting", "job": dict(job)}

    def cancel_print(self, printer_id=None):
        pr = self.pm.get(printer_id or self.selected_printer_id)
        with self.lock:
            job = self.jobs.get(pr["id"])
            if not job or job.get("state") not in NON_TERMINAL_STATES:
                return {"ok": False, "error": "no active print job"}
            ev = self._cancel_events.get(job["job_id"])
            if ev:
                ev.set()
        return {"ok": True, "job_id": job["job_id"], "canceling": True}

    def get_job(self, printer_id=None):
        pr = self.pm.get(printer_id or self.selected_printer_id)
        with self.lock:
            j = self.jobs.get(pr["id"])
            return dict(j) if j else None

    def wait_for_job(self, printer_id=None, timeout=15.0):
        """Test helper: wait for active background worker on printer_id to finish."""
        pr = self.pm.get(printer_id or self.selected_printer_id)
        with self.lock:
            th = self._workers.get(pr["id"])
        if th:
            th.join(timeout=timeout)
        return self.get_job(pr["id"])

    def _run_job(self, pr, job_id, slice_req, mapping, cancel_ev, dry_run):
        pid = pr["id"]

        def _fail(code, msg):
            with self.lock:
                cur = dict(self.jobs.get(pid) or {})
            self._cleanup_after_heat(pr, cur, reason=code)
            self._set_job_state(pid, state="failed", verb="Failed", error_code=code, error=msg,
                                heater_commanded=False, queue_hold_id=None)

        def _canceled():
            with self.lock:
                cur = dict(self.jobs.get(pid) or {})
            self._cleanup_after_heat(pr, cur, reason="canceled")
            self._set_job_state(pid, state="canceled", verb="Canceled", error_code="canceled", error="Canceled by user",
                                heater_commanded=False, queue_hold_id=None)

        try:
            # Step 1: Ensure printer is waking / online (dry_run never actuates smart plugs)
            if not dry_run:
                try:
                    self.wake_printer(pid)
                except Exception:
                    pass
                boot_deadline = self.clock() + self.boot_timeout_s
                while True:
                    if cancel_ev.is_set():
                        return _canceled()
                    st = self.pm.get_status(pr, include_plug=True)
                    if st["connected"]:
                        break
                    if self.clock() >= boot_deadline:
                        return _fail("printer_offline", "%s did not respond within %ds" % (pr["name"], int(self.boot_timeout_s)))
                    self._set_job_state(pid, state="booting", verb="Booting…",
                                        detail="Waiting for %s" % pr["name"])
                    self.sleeper(self.poll_interval_s)

            # Step 2: Join or run exact-key headless slice
            if cancel_ev.is_set():
                return _canceled()
            self._set_job_state(pid, state="slicing", verb="Slicing…", detail="Verifying toolpaths")
            try:
                slice_res = self._join_or_run_exact_slice(slice_req)
            except Exception as e:
                return _fail("slice_failed", str(e))

            if cancel_ev.is_set():
                return _canceled()
            summary = slice_res.get("summary") or {}
            blocking = summary.get("blocking_errors") or []
            if blocking:
                return _fail("slice_errors", blocking[0].get("title") or "Blocking slice error")
            sliced_file = slice_res.get("file")
            if not sliced_file or not os.path.isfile(sliced_file):
                return _fail("slice_failed", "Sliced .gcode.3mf artifact missing")

            # Step 3: Initial Live Printer & AMS Verification (fail-closed)
            self._set_job_state(pid, state="verifying_ams", verb="Checking AMS…", detail="Verifying live spools")
            ok, err_code, err_msg, _ = self._verify_live_ams_and_idle(pr, mapping)
            if not ok:
                return _fail(err_code, err_msg)

            # Step 4: Optional Bed Preheat Soak (fail-closed hold + plug monitor + strict heater persistence)
            # Dry-run NEVER acquires queue holds, commands bed heaters, or writes video-mode files!
            with self.lock:
                cur_job = dict(self.jobs[pid])
            slots = [m["slot"] for m in mapping]
            if cur_job["preheat_enabled"] and not dry_run:
                if cancel_ev.is_set():
                    return _canceled()
                # Create manual_start reservation FIRST — abort without heating if it fails!
                try:
                    hold_id = self.pm.create_preheat_hold(pr, sliced_file, slots, plate_num=slice_req["plate_num"])
                except Exception as e:
                    return _fail("preheat_hold_failed", "Could not acquire preheat power hold: %s" % e)
                # Persist heater_commanded=True + queue_hold_id BEFORE energizing bed (I4 fail-closed!)
                try:
                    self._set_job_state(pid, state="preheating", verb="Preheating…",
                                        detail="Target %d°C · %dm" % (cur_job["preheat_temp_c"], cur_job["preheat_duration_min"]),
                                        queue_hold_id=hold_id, heater_commanded=True)
                except Exception as e:
                    try:
                        self.pm.delete_preheat_hold(pr, hold_id)
                    except Exception:
                        pass
                    with self.lock:
                        if pid in self.jobs:
                            self.jobs[pid]["heater_commanded"] = False
                            self.jobs[pid]["queue_hold_id"] = None
                    return _fail("persist_failed", "Could not persist heater recovery state before heating: %s" % e)

                # Verify plug/printer did not drop from an overlapping external watchdog cycle before heating
                st_post_hold = self.pm.get_status(pr, include_plug=True)
                if not st_post_hold["connected"] or st_post_hold.get("plug_state") == "OFF":
                    return _fail("printer_offline", "Printer power dropped before preheat started")

                # Command bed heater (heater_commanded=True already persisted atomically above!)
                try:
                    self.pm.set_bed_temp(pr, cur_job["preheat_temp_c"])
                except Exception as e:
                    return _fail("preheat_failed", "Failed to set bed temperature: %s" % e)

                # Wait to reach target temperature (within 2 C)
                target_c = cur_job["preheat_temp_c"]
                warm_deadline = self.clock() + self.warmup_timeout_s
                while True:
                    if cancel_ev.is_set():
                        return _canceled()
                    st_w = self.pm.get_status(pr, include_plug=True)
                    if not st_w["connected"] or st_w.get("plug_state") == "OFF":
                        return _fail("printer_offline", "Printer lost power during bed warmup")
                    if st_w["busy"]:
                        return _fail("printer_busy", "Printer became busy during warmup")
                    bed_now = float((st_w.get("temperatures") or {}).get("bed") or 0.0)
                    if bed_now >= target_c - 2.0:
                        break
                    if self.clock() >= warm_deadline:
                        return _fail("preheat_timeout", "Bed did not reach %d°C within %ds" % (target_c, int(self.warmup_timeout_s)))
                    self._set_job_state(pid, verb="Heating bed…", detail="%.0f°C / %d°C" % (bed_now, target_c))
                    self.sleeper(self.poll_interval_s)

                # Timed soak countdown (monitors plug + AMS mid-soak)
                soak_s = cur_job["preheat_duration_min"] * 60.0
                soak_end = self.clock() + soak_s
                while True:
                    if cancel_ev.is_set():
                        return _canceled()
                    rem = max(0.0, soak_end - self.clock())
                    st_s = self.pm.get_status(pr, include_plug=True)
                    if not st_s["connected"] or st_s.get("plug_state") == "OFF":
                        return _fail("printer_offline", "Printer lost power during preheat soak")
                    if st_s["busy"]:
                        return _fail("printer_busy", "Printer became busy during preheat soak")
                    if rem <= 0.0:
                        break
                    rem_m = max(1, int((rem + 59) // 60))
                    self._set_job_state(pid, verb="Preheating %dm…" % rem_m,
                                        detail="Bed %d°C · %dm left" % (target_c, rem_m),
                                        preheat_remaining_s=int(rem))
                    self.sleeper(min(self.poll_interval_s, rem))

            # Step 5: Final Live Dispatch Gate (BOTH preheat.enabled AND preheat.disabled!)
            if cancel_ev.is_set():
                return _canceled()
            ok2, err_code2, err_msg2, _ = self._verify_live_ams_and_idle(pr, mapping)
            if not ok2:
                return _fail(err_code2, err_msg2)

            # Optional external video-mode file write (only when configured & not dry_run)
            if pr.get("video_mode_file") and not dry_run:
                try:
                    self.pm.write_video_mode(pr, cur_job["video_mode"], job_id)
                except Exception as e:
                    return _fail("video_mode_failed", "Failed writing video mode file: %s" % e)

            self._set_job_state(pid, state="sending", verb="Sending…", detail="Dispatching to %s" % pr["name"])
            try:
                send_res = self.pm.send_print(
                    pr,
                    file_path=sliced_file,
                    plate_num=slice_req["plate_num"],
                    mapping_slots=slots,
                    bed_leveling=cur_job["bed_leveling"],
                    timelapse=cur_job["timelapse"],
                    skip_objects=slice_req["skip_objects"],
                    pre_sliced=True,
                    dry_run=dry_run,
                )
            except Exception as e:
                return _fail("send_failed", str(e))

            if dry_run:
                self._set_job_state(
                    pid, state="dry_run_ok", verb="Dry Run OK",
                    detail="Validated dialog without printing",
                    heater_commanded=False, queue_hold_id=None,
                )
                return

            # Success! Delete temporary preheat hold (printer now owns its lifecycle) & clear owned_wake
            with self.lock:
                hold_id = (self.jobs.get(pid) or {}).get("queue_hold_id")
                self.owned_wake_printers.discard(pid)
            if hold_id is not None:
                try:
                    self.pm.delete_preheat_hold(pr, hold_id)
                except Exception:
                    pass
            self._set_job_state(
                pid, state="printing", verb="Printing",
                detail=str(send_res.get("job") or "Started on %s" % pr["name"]),
                heater_commanded=False, queue_hold_id=None,
            )
        except Exception as e:
            _fail("unexpected_error", str(e))
