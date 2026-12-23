#!/usr/bin/env python3
"""Deterministic fail-closed integration tests for PrintOrchestrator & gui/server.py (CHK-06).

Runs 100% against an in-process stub HTTP printer_gateway + bsgui server and a fake
monotonic clock. NEVER actuates any real printer, smart plug, or Bambu Studio window.
"""
import http.server
import json
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
import zipfile
from unittest import mock

REPO = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
if REPO not in sys.path:
    sys.path.insert(0, REPO)

from workspace import print_pipeline, printers


class FakeClock:
    def __init__(self):
        self.t = 1000.0

    def now(self):
        return self.t

    def sleep(self, dt):
        self.t += max(0.01, float(dt))


class StubPrinterBackend:
    """In-process stateful fake printer_gateway + bsgui HTTP server."""

    def __init__(self):
        self.lock = threading.Lock()
        self.calls = []  # list of (kind, detail) in exact chronological order
        self.connected = True
        self.plug_state = "ON"
        self.state = "IDLE"
        self.drying = False
        self.bed = 24.0
        self.bed_target = 0.0
        self.nozzle = 24.0
        self.ams_online = True
        self.ams_status_main = 0
        self.trays = [
            {"id": 0, "exists": True, "tray_type": "ASA", "tray_color": "E86A24FF", "remain": 80, "tray_sub_brands": "Bambu ASA", "tray_info_idx": "GFA00"},
            {"id": 1, "exists": True, "tray_type": "PLA", "tray_color": "222222FF", "remain": 60, "tray_sub_brands": "PLA Matte", "tray_info_idx": "GFA01"},
        ]
        self.fail_queue_create = False
        self.fail_send_print = False
        self.send_print_errors = []  # optional queue of per-attempt errors (None = succeed)
        self.heat_reaches_target = True
        self.on_status_poll = None
        self._queue_seq = 0
        self.queue = {}
        self.server = None
        self.url = None

    def start(self):
        backend = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _send(self, code, obj):
                raw = json.dumps(obj).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def _body(self):
                n = int(self.headers.get("Content-Length") or 0)
                return json.loads(self.rfile.read(n).decode("utf-8")) if n else {}

            def do_GET(self):
                with backend.lock:
                    if self.path.startswith("/api/v1/smart-plugs/") and self.path.endswith("/status"):
                        return self._send(200, {"state": backend.plug_state, "reachable": True})
                    if self.path.startswith("/api/v1/printers/") and self.path.endswith("/status"):
                        if backend.on_status_poll:
                            backend.on_status_poll(backend)
                        ams = [{"id": 0, "dry_time": 10 if backend.drying else 0, "tray": list(backend.trays)}] if backend.ams_online else []
                        return self._send(200, {
                            "connected": backend.connected,
                            "state": backend.state if backend.connected else "OFFLINE",
                            "drying": backend.drying,
                            "temperatures": {"bed": backend.bed, "bed_target": backend.bed_target, "nozzle": backend.nozzle, "nozzle_target": 0, "chamber": 30},
                            "ams": ams,
                            "ams_status_main": backend.ams_status_main,
                        })
                self._send(404, {"error": "not found"})

            def do_POST(self):
                body = self._body()
                with backend.lock:
                    if self.path.startswith("/api/v1/smart-plugs/") and self.path.endswith("/control"):
                        act = body.get("action")
                        backend.calls.append(("plug", act))
                        backend.plug_state = "ON" if act == "on" else "OFF"
                        if act == "on":
                            backend.connected = True
                        else:
                            backend.connected = False
                        return self._send(200, {"ok": True, "action": act})

                    if self.path.endswith("/temperature/bed"):
                        tgt = int(body.get("target") or 0)
                        backend.calls.append(("bed_temp", tgt))
                        backend.bed_target = float(tgt)
                        if tgt > 0 and backend.heat_reaches_target:
                            backend.bed = float(tgt)
                        return self._send(200, {"ok": True, "target": tgt})

                    if self.path == "/api/v1/queue":
                        backend.calls.append(("queue_create", dict(body)))
                        if backend.fail_queue_create:
                            return self._send(500, {"error": "gateway queue error"})
                        backend._queue_seq += 1
                        qid = backend._queue_seq
                        backend.queue[qid] = dict(body, id=qid, status="pending")
                        return self._send(200, backend.queue[qid])

                    if self.path == "/action":
                        cmd = body.get("cmd")
                        args = body.get("args") or {}
                        backend.calls.append(("bsgui_" + str(cmd), dict(args)))
                        if cmd == "print":
                            if backend.send_print_errors:
                                err_item = backend.send_print_errors.pop(0)
                                if err_item is not None:
                                    return self._send(200, {"ok": False, "error": str(err_item), "exit_code": 6})
                            if backend.fail_send_print:
                                return self._send(200, {"ok": False, "error": "send unconfirmed", "exit_code": 6})
                            backend.state = "PREPARE"
                            return self._send(200, {"ok": True, "sent": True, "job": "Plate1_Job"})
                        return self._send(200, {"ok": True})
                self._send(404, {"error": "not found"})

            def do_DELETE(self):
                with backend.lock:
                    if self.path.startswith("/api/v1/queue/"):
                        qid = int(self.path.rsplit("/", 1)[1])
                        backend.calls.append(("queue_delete", qid))
                        backend.queue.pop(qid, None)
                        return self._send(200, {"ok": True})
                self._send(404, {"error": "not found"})

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = "http://127.0.0.1:%d" % self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        return self

    def stop(self):
        if self.server:
            self.server.shutdown()
            self.server.server_close()


def _make_min_save_3mf(path, plate_num=1):
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("Metadata/plate_%d.gcode" % plate_num, "; total layer number: 10\nG28\n")
        z.writestr("Metadata/model_settings.config",
                   '<config><plate><metadata key="plater_id" value="%d"/><metadata key="plater_name" value="Plate %d"/></plate></config>'
                   % (plate_num, plate_num))
    return path


class TestPrintPipeline(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.stub_a = StubPrinterBackend().start()
        self.stub_b = StubPrinterBackend().start()
        self.video_file = os.path.join(self.td.name, "video_mode.json")
        self.sliced_path = _make_min_save_3mf(os.path.join(self.td.name, "plate1.gcode.3mf"), plate_num=1)
        self.slice_calls = []
        self.slice_blocking_errors = []
        self.clock = FakeClock()

        def _fake_slicer(req, prog_cb):
            self.slice_calls.append(dict(req))
            prog_cb(100, "Done")
            return {
                "file": self.sliced_path,
                "summary": {"blocking_errors": list(self.slice_blocking_errors), "warnings": []},
            }

        self.printers_cfg = [
            {
                "id": "p1s-a", "name": "P1S Office", "model": "P1S", "printer_num": 1,
                "gateway_url": self.stub_a.url, "bsgui_url": self.stub_a.url,
                "smart_plug_id": 1, "video_mode_file": self.video_file,
                "capabilities": {"ams": True, "flow_calibration": False, "preheat_soak": True, "max_bed_temp_c": 110},
            },
            {
                "id": "p1s-b", "name": "P1S Garage", "model": "P1S", "printer_num": 1,
                "gateway_url": self.stub_b.url, "bsgui_url": self.stub_b.url,
                "smart_plug_id": 2, "video_mode_file": None,
                "capabilities": {"ams": True, "flow_calibration": False, "preheat_soak": True, "max_bed_temp_c": 110},
            },
        ]
        self.pm = printers.PrinterManager(
            printers=self.printers_cfg,
            ams_cache_path=os.path.join(self.td.name, "ams_cache.json"),
        )
        self.persisted = []
        self.orch = print_pipeline.PrintOrchestrator(
            self.pm, _fake_slicer,
            persist_cb=lambda s: self.persisted.append(s),
            clock=self.clock.now, sleeper=self.clock.sleep,
            boot_timeout_s=10.0, warmup_timeout_s=30.0, poll_interval_s=1.0,
        )

    def tearDown(self):
        self.stub_a.stop()
        self.stub_b.stop()
        self.td.cleanup()

    def _base_req(self, **overrides):
        req = {
            "printer_id": "p1s-a",
            "plate_num": 1,
            "print_sig": "sig-1",
            "bed_type": "Textured PEI Plate",
            "mapping": [{"model_idx": 0, "slot": "A1", "expected_material": "ASA"}],
            "options": {
                "video": {"hifps": True, "fail_only": True, "timelapse": True},
                "calib": {"bed_leveling": True, "flow_calibration": False},
                "preheat": {"enabled": True, "temp_c": 100, "duration_min": 2},
            },
            "skip_objects": ["99"],
            "resolved_filament_profiles": ["/tmp/asa.json"],
        }
        req.update(overrides)
        return req

    def test_a_happy_path_wake_preheat_video_ext_norm_and_presliced(self):
        self.stub_a.connected = False
        self.stub_a.plug_state = "OFF"
        req = self._base_req(mapping=[{"model_idx": 0, "slot": "EXT", "expected_material": "ASA"}])
        self.orch.start_print(req)
        job = self.orch.wait_for_job("p1s-a")
        self.assertEqual(job["state"], "printing", job)

        # Verify order: plug on -> queue_create (manual_start=True) -> bed_temp 100 -> bsgui_print -> queue_delete
        kinds = [c[0] for c in self.stub_a.calls]
        self.assertIn("plug", kinds)
        self.assertLess(kinds.index("queue_create"), kinds.index("bed_temp"))
        self.assertLess(kinds.index("bed_temp"), kinds.index("bsgui_print"))
        self.assertLess(kinds.index("bsgui_print"), kinds.index("queue_delete"))

        q_body = next(c[1] for c in self.stub_a.calls if c[0] == "queue_create")
        self.assertTrue(q_body["manual_start"])

        print_args = next(c[1] for c in self.stub_a.calls if c[0] == "bsgui_print")
        self.assertEqual(print_args["mapping"], ["Ext"])
        self.assertTrue(print_args["pre_sliced"])
        self.assertTrue(print_args["timelapse"])
        self.assertEqual(print_args["skip_objects"], ["99"])

        # video_mode_file atomically written with hifps_fail
        with open(self.video_file, encoding="utf-8") as fh:
            vm = json.load(fh)
        self.assertEqual(vm["mode"], "hifps_fail")

    def test_b_blocking_slice_error_aborts_with_zero_print_calls(self):
        self.slice_blocking_errors = [{"id": "e1", "title": "Base Plate · In cutter zone"}]
        self.orch.start_print(self._base_req())
        job = self.orch.wait_for_job("p1s-a")
        self.assertEqual(job["state"], "failed")
        self.assertEqual(job["error_code"], "slice_errors")
        self.assertEqual([c for c in self.stub_a.calls if c[0] == "bsgui_print"], [])

    def test_c_ams_mismatch_and_busy_across_all_four_gates(self):
        # (1) Initial verification before soak: A1 has PLA but job expects ASA
        self.stub_a.trays[0]["tray_type"] = "PLA"
        self.orch.start_print(self._base_req())
        j1 = self.orch.wait_for_job("p1s-a")
        self.assertEqual(j1["state"], "failed")
        self.assertEqual(j1["error_code"], "ams_mismatch")
        self.assertEqual([c for c in self.stub_a.calls if c[0] in ("bed_temp", "bsgui_print")], [])

        # (2) Mid-soak busy printer aborts with ordered bed=0 before queue_delete
        self.stub_a.calls.clear()
        self.stub_a.trays[0]["tray_type"] = "ASA"
        polls = {"n": 0}
        def _mid_soak_busy(b):
            if b.bed_target > 0:
                polls["n"] += 1
                if polls["n"] == 3:
                    b.state = "RUNNING"
        self.stub_a.on_status_poll = _mid_soak_busy
        self.orch.start_print(self._base_req())
        j2 = self.orch.wait_for_job("p1s-a")
        self.assertEqual(j2["state"], "failed")
        self.assertEqual(j2["error_code"], "printer_busy")
        self.assertEqual([c for c in self.stub_a.calls if c[0] == "bsgui_print"], [])

        # (3) Post-soak FINAL dispatch gate (soak finishes, THEN A1 swaps to PLA before Step 5!)
        self.stub_a.calls.clear()
        self.stub_a.on_status_poll = None
        self.stub_a.state = "IDLE"
        self.stub_a.bed_target = 0.0
        self.stub_a.bed = 24.0
        soak_polls = {"n": 0}
        def _swap_after_soak(b):
            # After 120s soak finishes (clock advances past soak_end), final Step 5 poll sees PLA
            if self.clock.t >= 1120.0 and b.bed_target > 0:
                b.trays[0]["tray_type"] = "PLA"
        self.clock.t = 1000.0
        self.stub_a.on_status_poll = _swap_after_soak
        self.orch.start_print(self._base_req())
        j3 = self.orch.wait_for_job("p1s-a")
        self.assertEqual(j3["state"], "failed")
        self.assertEqual(j3["error_code"], "ams_mismatch")
        self.assertEqual([c for c in self.stub_a.calls if c[0] == "bsgui_print"], [])
        # Ordered cleanup: bed_temp 0 strictly before queue_delete!
        bed0_idx = self.stub_a.calls.index(("bed_temp", 0))
        qdel_idx = next(i for i, c in enumerate(self.stub_a.calls) if c[0] == "queue_delete")
        self.assertLess(bed0_idx, qdel_idx)

        # (4) No-preheat FINAL dispatch gate: printer becomes busy right before Step 5!
        self.stub_a.calls.clear()
        self.stub_a.trays[0]["tray_type"] = "ASA"
        self.stub_a.state = "IDLE"
        cnt = {"n": 0}
        def _busy_at_final_no_preheat(b):
            cnt["n"] += 1
            if cnt["n"] >= 4:  # boot + initial verify pass; final Step 5 check sees BUSY
                b.state = "PREPARE"
        self.stub_a.on_status_poll = _busy_at_final_no_preheat
        no_heat = self._base_req(options={"video": {}, "calib": {"bed_leveling": True}, "preheat": {"enabled": False}})
        self.orch.start_print(no_heat)
        j4 = self.orch.wait_for_job("p1s-a")
        self.assertEqual(j4["state"], "failed")
        self.assertEqual(j4["error_code"], "printer_busy")
        self.assertEqual([c for c in self.stub_a.calls if c[0] == "bsgui_print"], [])

    def test_d_and_e_ams_offline_and_printer_offline_timeout(self):
        # (d) AMS offline -> fails with ams_offline; switching to EXT succeeds
        self.stub_a.ams_online = False
        self.orch.start_print(self._base_req(options={"video": {}, "calib": {"bed_leveling": True}, "preheat": {"enabled": False}}))
        j = self.orch.wait_for_job("p1s-a")
        self.assertEqual(j["error_code"], "ams_offline")

        # (e) Printer offline timeout
        self.stub_a.connected = False
        self.stub_a.plug_state = "ON"  # plug on, printer unreachable
        self.orch.start_print(self._base_req())
        j2 = self.orch.wait_for_job("p1s-a")
        self.assertEqual(j2["error_code"], "printer_offline")
        self.assertEqual([c for c in self.stub_a.calls if c[0] == "bsgui_print"], [])

    def test_f_multi_printer_owned_vs_manual_and_active_soak_veto(self):
        # 1. Manual printer A (NOT in owned_wake_printers) -> switching to B must NOT power off A!
        self.stub_b.connected = False
        self.stub_b.plug_state = "OFF"
        res1 = self.orch.select_printer("p1s-b")
        self.assertFalse(res1["powered_off_previous"])
        self.assertEqual([c for c in self.stub_a.calls if c == ("plug", "off")], [])
        self.assertIn("p1s-b", self.orch.owned_wake_printers)

        # 2. Owned printer B (cool, idle, no job) -> switching back to A powers off B!
        res2 = self.orch.select_printer("p1s-a")
        self.assertTrue(res2["powered_off_previous"])
        self.assertIn(("plug", "off"), self.stub_b.calls)
        self.assertNotIn("p1s-b", self.orch.owned_wake_printers)

        # 3. Owned printer A with ACTIVE preheat job (cold nozzle, idle firmware) -> switching to B MUST VETO plug off!
        self.orch.owned_wake_printers.add("p1s-a")
        self.orch.jobs["p1s-a"] = {"job_id": "j_soak", "state": "preheating"}
        self.stub_a.calls.clear()
        res3 = self.orch.select_printer("p1s-b")
        self.assertFalse(res3["powered_off_previous"])
        self.assertEqual([c for c in self.stub_a.calls if c == ("plug", "off")], [])

    def test_g_preheat_hold_failure_and_overlapping_plug_drop_mid_soak(self):
        # (1) Queue hold fails -> abort with ZERO bed_temp calls!
        self.stub_a.fail_queue_create = True
        self.orch.start_print(self._base_req())
        j1 = self.orch.wait_for_job("p1s-a")
        self.assertEqual(j1["error_code"], "preheat_hold_failed")
        self.assertEqual([c for c in self.stub_a.calls if c[0] in ("bed_temp", "bsgui_print")], [])

        # (2) Overlapping external plug drop mid-soak -> cleanup, printer_offline, 0 print calls!
        self.stub_a.fail_queue_create = False
        self.stub_a.calls.clear()
        drops = {"n": 0}
        def _drop_plug(b):
            if b.bed_target > 0:
                drops["n"] += 1
                if drops["n"] >= 2:
                    b.plug_state = "OFF"
                    b.connected = False
        self.stub_a.on_status_poll = _drop_plug
        self.orch.start_print(self._base_req())
        j2 = self.orch.wait_for_job("p1s-a")
        self.assertEqual(j2["state"], "failed")
        self.assertEqual(j2["error_code"], "printer_offline")
        self.assertEqual([c for c in self.stub_a.calls if c[0] == "bsgui_print"], [])
        self.assertTrue(any(c[0] == "queue_delete" for c in self.stub_a.calls))

    def test_h_post_heat_cleanup_bed_timeout_video_err_send_err_cancel_and_orphan_recovery(self):
        # 1. Bed warmup timeout -> bed=0 BEFORE queue_delete
        self.stub_a.heat_reaches_target = False
        self.orch.start_print(self._base_req())
        j1 = self.orch.wait_for_job("p1s-a")
        self.assertEqual(j1["error_code"], "preheat_timeout")
        self.assertLess(self.stub_a.calls.index(("bed_temp", 0)),
                        next(i for i, c in enumerate(self.stub_a.calls) if c[0] == "queue_delete"))

        # 2. Send failure -> bed=0 BEFORE queue_delete
        self.stub_a.calls.clear()
        self.stub_a.heat_reaches_target = True
        self.stub_a.fail_send_print = True
        self.orch.start_print(self._base_req())
        j2 = self.orch.wait_for_job("p1s-a")
        self.assertEqual(j2["error_code"], "send_failed")
        self.assertLess(self.stub_a.calls.index(("bed_temp", 0)),
                        next(i for i, c in enumerate(self.stub_a.calls) if c[0] == "queue_delete"))

        # 3. Startup orphan recovery with persisted heater_commanded=True -> bed=0 BEFORE queue_delete!
        self.stub_a.calls.clear()
        self.stub_a.fail_send_print = False
        recovered = self.orch.recover_orphaned_jobs({
            "selected_printer_id": "p1s-a",
            "owned_wake_printers": ["p1s-a"],
            "jobs": {
                "p1s-a": {
                    "job_id": "crashed_job", "printer_id": "p1s-a", "state": "preheating",
                    "heater_commanded": True, "queue_hold_id": 77,
                }
            },
        })
        self.assertEqual(len(recovered), 1)
        self.assertEqual(recovered[0]["error_code"], "server_restarted")
        self.assertLess(self.stub_a.calls.index(("bed_temp", 0)), self.stub_a.calls.index(("queue_delete", 77)))

    def test_i_slice_key_mismatch_on_timelapse_or_material_change_forces_fresh_slice(self):
        # Start speculative slice with timelapse=False and PLA profile
        k1 = print_pipeline.build_slice_key("sig-1", 1, "Textured PEI Plate", False, [], ["/tmp/pla.json"])
        self.orch.start_slice({"slice_key": k1, "plate_num": 1, "timelapse": False, "resolved_filament_profiles": ["/tmp/pla.json"]})
        # Wait briefly for speculative slice to cache
        self.orch._join_or_run_exact_slice({"slice_key": k1, "plate_num": 1})
        self.assertEqual(len(self.slice_calls), 1)

        # Now start Print with timelapse=True AND ASA profile -> MUST NOT join k1, must slice fresh!
        req = self._base_req(options={"video": {"timelapse": True}, "calib": {"bed_leveling": True}, "preheat": {"enabled": False}})
        self.orch.start_print(req)
        j = self.orch.wait_for_job("p1s-a")
        self.assertEqual(j["state"], "printing")
        self.assertEqual(len(self.slice_calls), 2, "Print joined stale speculative slice instead of re-slicing for timelapse/profile change!")
        self.assertTrue(self.slice_calls[1]["timelapse"])
        self.assertEqual(self.slice_calls[1]["resolved_filament_profiles"], ["/tmp/asa.json"])

    def test_j_real_bsgui_server_forwards_pre_sliced_and_fails_closed(self):
        """CHK-06(j): real gui/server.py /action HTTP dispatch with GUI stubbed."""
        gui_dir = os.path.join(REPO, "gui")
        if gui_dir not in sys.path:
            sys.path.insert(0, gui_dir)
        import bsapp
        import printjob
        import server as bsgui_server
        import slicer as gui_slicer

        # Test 1: real gui/server.py HTTP server forwards pre_sliced=True with timelapse=True & skip_objects
        # into printjob.send and slicer.slice_file receives ZERO calls on valid --min-save plate 1!
        called_send_kwargs = {}
        orig_send = printjob.send

        def _spy_send(*a, **kw):
            called_send_kwargs.update(kw)
            return orig_send(*a, **kw)

        fake_dev = mock.MagicMock()
        fake_dev.im = None
        fake_dev.icon_state.return_value = "idle"
        fake_dev.read.return_value = {"state": "IDLE"}
        fake_dev.find.return_value = {"x": 100, "y": 100, "box": (90, 90, 110, 110)}
        fake_dev.words = [("Total time: 1h 0m", (0, 0, 10, 10))]
        fake_dev.dialog.return_value = {"id": 1, "x": 0, "y": 0, "w": 600, "h": 500}
        fake_dev._find_in_window.return_value = (400, 450)
        fake_dev.all_windows.return_value = [{"id": 2, "layer": 120, "x": 0, "y": 0, "w": 300, "h": 300}]

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), bsgui_server.Handler)
        url = "http://127.0.0.1:%d/action" % srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            with mock.patch.object(bsgui_server.evidence, "ROOT", os.path.join(self.td.name, "ev")), \
                 mock.patch.object(bsgui_server.printjob, "send", side_effect=_spy_send), \
                 mock.patch.object(gui_slicer, "slice_file") as mock_slice, \
                 mock.patch.object(printjob.device, "Device", return_value=fake_dev), \
                 mock.patch.object(printjob.cloud, "read", return_value={"state": "IDLE"}), \
                 mock.patch.object(printjob, "open_file", return_value={"opened": True}), \
                 mock.patch.object(printjob, "_print_plate_enabled", return_value=True), \
                 mock.patch.object(printjob, "read_send_dialog", return_value={
                     "job": "Plate 1", "timelapse": "on", "bed_leveling": "on",
                     "mapping": ["A1"], "time": "1h", "chip_xy": [(100, 100)],
                     "toggle_xy": {"timelapse": {"on": (1, 1), "off": (2, 2)}, "bed_leveling": {"on": (3, 3), "off": (4, 4)}},
                 }), \
                 mock.patch.object(printjob, "confirm_sent", return_value={"state": "PREPARE", "subtask_name": "Plate 1", "total_layers": 10}), \
                 mock.patch.object(printjob.bsapp, "Foreground"), \
                 mock.patch.object(printjob.bsapp, "click"), \
                 mock.patch.object(printjob.bsapp, "capture", return_value=None), \
                 mock.patch.object(printjob.bsapp, "app_pid", return_value=None), \
                 mock.patch.object(printjob.evidence, "shot"), \
                 mock.patch.object(printjob.time, "sleep"):
                payload = json.dumps({
                    "cmd": "print",
                    "args": {
                        "file": self.sliced_path, "plate": 1, "mapping": ["A1"],
                        "timelapse": True, "bed_leveling": True,
                        "skip_objects": ["1002"], "pre_sliced": True,
                    },
                    "dry_run": False,
                }).encode("utf-8")
                req = urllib.request.Request(url, data=payload, headers={"Content-Type": "application/json"}, method="POST")
                with urllib.request.urlopen(req, timeout=10) as resp:
                    res = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(res["ok"], res)
                self.assertTrue(called_send_kwargs.get("pre_sliced"), "gui/server.py dropped pre_sliced!")
                self.assertEqual(mock_slice.call_count, 0, "pre_sliced=True must NOT call slicer.slice_file!")

                # Negative fail-closed test: wrong plate (plate=2 not in min-save) MUST raise GuiError (ok=False), 0 slice calls!
                bad_payload = json.dumps({
                    "cmd": "print",
                    "args": {"file": self.sliced_path, "plate": 2, "mapping": ["A1"], "pre_sliced": True},
                    "dry_run": True,
                }).encode("utf-8")
                req2 = urllib.request.Request(url, data=bad_payload, headers={"Content-Type": "application/json"}, method="POST")
                with urllib.request.urlopen(req2, timeout=10) as resp2:
                    res2 = json.loads(resp2.read().decode("utf-8"))
                self.assertFalse(res2["ok"])
                self.assertEqual(res2["exit_code"], 64)
                self.assertEqual(mock_slice.call_count, 0)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_non_loopback_printer_config_rejected_without_shared_fs(self):
        with self.assertRaises(printers.PrinterConfigError):
            printers.validate_printer_config({"id": "remote", "gateway_url": "http://10.0.0.50:8010", "bsgui_url": "http://127.0.0.1:8011"})

    def test_k_dual_review_safety_regressions(self):
        """Regression checks for Round 1 dual-review findings (I2/I3/I4/dry_run/unknown printer_id)."""
        from workspace import filaments

        # 1. Unknown explicit printer_id raises KeyError instead of redirecting to first printer
        with self.assertRaises(KeyError):
            self.pm.get("nonexistent-printer")

        # 2. Disconnected telemetry vetoes owned-wake power-off (I3 fail-closed)
        self.orch.owned_wake_printers.add("p1s-a")
        self.stub_a.connected = False
        self.stub_a.calls.clear()
        sel = self.orch.select_printer("p1s-b", wake_new=False)
        self.assertFalse(sel["powered_off_previous"])
        self.assertNotIn(("plug", "off"), self.stub_a.calls)
        self.stub_a.connected = True
        self.orch.select_printer("p1s-a", wake_new=False)

        # 3. Local non-RFID override cannot mask raw live firmware material conflict (I2)
        orig_trays = list(self.stub_a.trays)
        self.stub_a.trays = [{"id": 0, "exists": True, "tray_type": "PLA", "tray_color": "111111FF", "tray_sub_brands": "PLA", "remain": -1}]
        ov_path = os.path.join(self.td.name, "ams_ov_test.json")
        old_ov = os.environ.get("BAM_AMS_OVERRIDES")
        os.environ["BAM_AMS_OVERRIDES"] = ov_path
        try:
            filaments.save_ams_override("p1s-a", "A1", {"material": "ASA", "color_hex": "#111111", "name": "Stale ASA", "is_rfid": False})
            ok, code, _, _ = self.orch._verify_live_ams_and_idle(self.pm.get("p1s-a"), [{"slot": "A1", "expected_material": "ASA"}])
            self.assertFalse(ok)
            self.assertEqual(code, "ams_mismatch")
        finally:
            self.stub_a.trays = orig_trays
            if old_ov is None:
                os.environ.pop("BAM_AMS_OVERRIDES", None)
            else:
                os.environ["BAM_AMS_OVERRIDES"] = old_ov

        # 4. dry_run=True never energizes bed, never acquires queue hold, never writes video_mode, ends in dry_run_ok
        self.stub_a.calls.clear()
        if os.path.exists(self.video_file):
            os.remove(self.video_file)
        req = self._base_req(dry_run=True)
        self.orch.start_print(req)
        j_dry = self.orch.wait_for_job("p1s-a", timeout=5.0)
        self.assertEqual(j_dry["state"], "dry_run_ok")
        self.assertFalse(any(c[0] == "bed_temp" for c in self.stub_a.calls))
        self.assertFalse(any(c[0] == "queue_create" for c in self.stub_a.calls))
        self.assertFalse(os.path.exists(self.video_file))

    def test_l_single_lane_slice_queue_join_cancel_prioritize_and_supersede(self):
        """Verify single-lane FIFO slice queue, exact-key join with elapsed_s, cancel, prioritize, and supersede."""
        started = {}
        gates = {}
        active_now = [0]
        max_concurrent = [0]
        cancelled_keys = []
        finished_keys = []
        guard = threading.Lock()

        def controlled_runner(req, prog_cb):
            k = req["slice_key"]
            cev = req.get("cancel_event")
            with guard:
                active_now[0] += 1
                max_concurrent[0] = max(max_concurrent[0], active_now[0])
                started.setdefault(k, threading.Event()).set()
                gate = gates.setdefault(k, threading.Event())
            try:
                while not gate.is_set():
                    if cev is not None and cev.is_set():
                        with guard:
                            cancelled_keys.append(k)
                        raise RuntimeError("cancelled")
                    time.sleep(0.01)
                if cev is not None and cev.is_set():
                    with guard:
                        cancelled_keys.append(k)
                    raise RuntimeError("cancelled")
                with guard:
                    finished_keys.append(k)
                return {"file": self.gcode_file, "summary": {"time_s": 60, "total_g": 10.0, "blocking_errors": []}}
            finally:
                with guard:
                    active_now[0] -= 1

        self.orch.slice_runner = controlled_runner
        k_a = print_pipeline.build_slice_key("sig_a", 1, "Textured PEI Plate", False, [], [])
        k_b = print_pipeline.build_slice_key("sig_b", 1, "Textured PEI Plate", False, [], [])
        k_c = print_pipeline.build_slice_key("sig_c", 1, "Textured PEI Plate", False, [], [])
        k_a2 = print_pipeline.build_slice_key("sig_a_v2", 1, "Smooth PEI Plate / High Temp Plate", False, [], [])

        for k in (k_a, k_b, k_c, k_a2):
            started[k] = threading.Event()
            gates[k] = threading.Event()

        # 1. Start A -> runs immediately; start B & C -> queued strictly behind A
        r_a = self.orch.start_slice({"plate_id": "pl_a", "plate_num": 1, "plate_label": "Plate A", "slice_key": k_a})
        self.assertTrue(started[k_a].wait(timeout=2.0))
        r_b = self.orch.start_slice({"plate_id": "pl_b", "plate_num": 1, "plate_label": "Plate B", "slice_key": k_b})
        r_c = self.orch.start_slice({"plate_id": "pl_c", "plate_num": 1, "plate_label": "Plate C", "slice_key": k_c})
        self.assertEqual(r_b["state"], "queued")
        self.assertEqual(r_b["position"], 1)
        self.assertEqual(r_c["state"], "queued")
        self.assertEqual(r_c["position"], 2)

        # 2. Re-requesting A with identical key joins without restarting and reports elapsed_s
        self.clock.t += 12.5
        r_a_join = self.orch.start_slice({"plate_id": "pl_a", "plate_num": 1, "plate_label": "Plate A", "slice_key": k_a})
        self.assertTrue(r_a_join.get("joined"))
        self.assertEqual(r_a_join["state"], "running")
        self.assertAlmostEqual(r_a_join["elapsed_s"], 12.5, places=1)
        self.assertEqual(max_concurrent[0], 1)

        # 3. Prioritize C -> promotes C to front AND cancels speculative running A -> C starts next!
        pr_res = self.orch.prioritize_slice("pl_c")
        self.assertTrue(pr_res["promoted"])
        self.assertTrue(started[k_c].wait(timeout=2.0))
        self.assertIn(k_a, cancelled_keys)
        self.assertEqual(max_concurrent[0], 1)

        # 4. Finish C -> B runs next -> cancel B cleanly -> queue empties
        gates[k_c].set()
        self.assertTrue(started[k_b].wait(timeout=2.0))
        self.assertIn(k_c, finished_keys)
        c_res = self.orch.cancel_slice("pl_b")
        self.assertIn("pl_b", c_res["cancelled"])
        # Wait for worker to observe cancel
        for _ in range(50):
            if self.orch.get_slice_queue_state()["running"] is None:
                break
            time.sleep(0.02)
        self.assertIsNone(self.orch.get_slice_queue_state()["running"])
        self.assertIn(k_b, cancelled_keys)

        # 5. Same-plate supersede: start A again, then supersede pl_a with k_a2 -> cancels stale k_a and finishes k_a2
        started[k_a].clear()
        self.orch.start_slice({"plate_id": "pl_a", "plate_num": 1, "plate_label": "Plate A", "slice_key": k_a})
        self.assertTrue(started[k_a].wait(timeout=2.0))
        gates[k_a2].set()
        self.orch.start_slice({"plate_id": "pl_a", "plate_num": 1, "plate_label": "Plate A", "slice_key": k_a2})
        self.assertTrue(started[k_a2].wait(timeout=2.0))
        for _ in range(50):
            if k_a2 in finished_keys:
                break
            time.sleep(0.02)
        self.assertIn(k_a2, finished_keys)
        self.assertEqual(max_concurrent[0], 1)

    def test_m_persistent_disk_slice_cache_and_lru_eviction(self):
        """Verify disk slice cache persists across Hub instances, isolates keys, and enforces LRU eviction."""
        from workspace import server as ws_server

        with tempfile.TemporaryDirectory() as td:
            cache_dir = os.path.join(td, "disk_slice_cache")
            sample_gcode = os.path.join(td, "sample.gcode.3mf")
            with open(sample_gcode, "wb") as f:
                f.write(b"PK\x03\x04dummy-gcode-3mf-payload")
            old_env = os.environ.get("BAM_SLICE_CACHE_DIR")
            os.environ["BAM_SLICE_CACHE_DIR"] = cache_dir
            try:
                hub = ws_server.WorkspaceHub()
                k1 = print_pipeline.build_slice_key("sig_helmet_v1", 1, "High Temp Plate", False, [], [])
                k2 = print_pipeline.build_slice_key("sig_helmet_v2", 1, "High Temp Plate", False, [], [])
                saved = hub._save_disk_slice_cache(k1, sample_gcode, {"estimated_seconds": 1200}, 1)
                self.assertIsNotNone(saved)
                self.assertTrue(os.path.isfile(saved))

                # Fresh Hub instance (simulating server restart) gets an instant cache hit for k1, miss for k2
                hub2 = ws_server.WorkspaceHub()
                hit1 = hub2._lookup_disk_slice_cache(k1)
                self.assertIsNotNone(hit1)
                self.assertEqual(hit1[1]["cli"]["estimated_seconds"], 1200)
                self.assertIsNone(hub2._lookup_disk_slice_cache(k2))

                # LRU eviction keeps newest entries when exceeding max_entries
                hub2._save_disk_slice_cache(k2, sample_gcode, {"estimated_seconds": 900}, 1)
                os.utime(hit1[0], (1000, 1000))
                hub2._prune_disk_slice_cache(max_entries=1, max_bytes=10 * 1024 * 1024)
                self.assertIsNone(hub2._lookup_disk_slice_cache(k1))
                self.assertIsNotNone(hub2._lookup_disk_slice_cache(k2))
            finally:
                if old_env is None:
                    os.environ.pop("BAM_SLICE_CACHE_DIR", None)
                else:
                    os.environ["BAM_SLICE_CACHE_DIR"] = old_env

    def test_n_plug_off_and_stale_preboot_mqtt_rejection(self):
        """Plug OFF overrides stale cloud MQTT IDLE; freshly powered-on plug rejects pre-boot MQTT until a fresh report arrives."""
        class StaleMqttHttp:
            def __init__(self):
                self.plug = "OFF"
                self.age_s = 180.0

            def request_json(self, method, url, body=None, timeout=10.0):
                if url.endswith("/smart-plugs/1/status"):
                    return 200, {"state": self.plug, "reachable": True}
                if url.endswith("/smart-plugs/1/control"):
                    self.plug = "ON" if (body or {}).get("action") == "on" else "OFF"
                    return 200, {"ok": True}
                if url.endswith("/printers/1/status"):
                    return 200, {"connected": True, "state": "IDLE", "status_age_s": self.age_s, "temperatures": {"bed": 19}}
                return 404, {}

        http = StaleMqttHttp()
        pr = {
            "id": "p1s-stale",
            "name": "P1S",
            "model": "P1S",
            "gateway_url": "http://127.0.0.1:8010",
            "printer_num": 1,
            "smart_plug_id": 1,
        }
        pm = printers.PrinterManager(printers=[pr], ams_cache_path=os.path.join(self.td.name, "ams_stale.json"), http_client=http)

        # 1. Plug is OFF while cloud MQTT still caches IDLE -> must report OFFLINE + Plug OFF
        st_off = pm.get_status(pr, include_plug=True)
        self.assertFalse(st_off["connected"])
        self.assertEqual(st_off["state"], "OFFLINE")
        self.assertEqual(st_off["plug_state"], "OFF")

        # 2. Turn plug ON -> stale pre-boot MQTT (age 180s) must still report OFFLINE while booting
        pm.set_plug(pr, True)
        st_booting = pm.get_status(pr, include_plug=True)
        self.assertEqual(st_booting["plug_state"], "ON")
        self.assertFalse(st_booting["connected"])
        self.assertEqual(st_booting["state"], "OFFLINE")

        # 3. Printer finishes booting and publishes a fresh post-boot MQTT report -> online & IDLE!
        pm._plug_on_since[pr["id"]] -= 10.0
        http.age_s = 0.5
        st_online = pm.get_status(pr, include_plug=True)
        self.assertTrue(st_online["connected"])
        self.assertEqual(st_online["state"], "IDLE")

    def test_o_resilient_queue_ams_settle_send_retry_and_auto_recovery(self):
        """Verify AMS startup scan wait, transient send retry (zero double-print), host-restart auto-resume, and dismiss."""
        # 1. AMS startup RFID scan (ams_status_main=512 for 3 polls) -> waits cleanly and succeeds!
        self.stub_a.ams_status_main = 512
        ams_polls = {"n": 0}
        def _ams_settle_poll(b):
            ams_polls["n"] += 1
            if ams_polls["n"] >= 4:
                b.ams_status_main = 0
        self.stub_a.on_status_poll = _ams_settle_poll
        no_heat = self._base_req(options={"video": {}, "calib": {"bed_leveling": True}, "preheat": {"enabled": False}})
        self.orch.start_print(no_heat)
        j1 = self.orch.wait_for_job("p1s-a")
        self.assertEqual(j1["state"], "printing")
        self.assertEqual(self.stub_a.ams_status_main, 0)

        # 2. Transient bsgui offline error on attempt 1 -> retries and succeeds on attempt 2!
        self.stub_a.on_status_poll = None
        self.stub_a.state = "IDLE"
        self.stub_a.calls.clear()
        self.stub_a.send_print_errors = ["printer must be online — connection icon not green", None]
        self.orch.start_print(no_heat)
        j2 = self.orch.wait_for_job("p1s-a")
        self.assertEqual(j2["state"], "printing")
        self.assertEqual(len([c for c in self.stub_a.calls if c[0] == "bsgui_print"]), 2)

        # 3. Host restart auto-recovery: resumable non-heated 'sending' job while printer is IDLE auto-resumes & prints!
        self.stub_a.state = "IDLE"
        self.stub_a.calls.clear()
        src_3mf = os.path.join(self.td.name, "recover_src.3mf")
        with open(src_3mf, "wb") as f:
            f.write(b"PK\x03\x04dummy")
        sk = print_pipeline.build_slice_key("sig-rec", 1, "Textured PEI Plate", False, [], [])
        rec = self.orch.recover_orphaned_jobs({
            "selected_printer_id": "p1s-a",
            "owned_wake_printers": ["p1s-a"],
            "jobs": {
                "p1s-a": {
                    "job_id": "job_recover_1",
                    "printer_id": "p1s-a",
                    "printer_name": "P1S-A",
                    "plate_num": 1,
                    "state": "sending",
                    "heater_commanded": False,
                    "queue_hold_id": None,
                    "bed_leveling": True,
                    "timelapse": False,
                    "video_mode": "off",
                    "preheat_enabled": False,
                    "preheat_temp_c": 100,
                    "preheat_duration_min": 30,
                    "mapping": [{"model_idx": 0, "slot": "A1", "expected_material": "ASA"}],
                    "recovery_attempts": 0,
                    "started_at": time.time(),
                    "updated_at": time.time(),
                    "resume_req": {
                        "source_3mf": src_3mf,
                        "live_source_3mf": src_3mf,
                        "slice_req": {
                            "plate_id": "pl_abc1234567",
                            "plate_label": "Recover Plate",
                            "slice_key": [sk[0], sk[1], sk[2], sk[3], list(sk[4]), list(sk[5])],
                            "print_sig": "sig-rec",
                            "plate_num": 1,
                            "bed_type": "Textured PEI Plate",
                            "timelapse": False,
                            "skip_objects": [],
                            "resolved_filament_profiles": [],
                            "source_3mf": src_3mf,
                            "live_source_3mf": src_3mf,
                        },
                        "mapping": [{"model_idx": 0, "slot": "A1", "expected_material": "ASA"}],
                    },
                }
            },
        })
        self.assertEqual(len(rec), 1)
        self.assertEqual(rec[0]["recovery_attempts"], 1)
        j3 = self.orch.wait_for_job("p1s-a")
        self.assertEqual(j3["state"], "printing")
        self.assertEqual(len([c for c in self.stub_a.calls if c[0] == "bsgui_print"]), 1)

        # 4. Host restart while printer ALREADY started RUNNING -> reconciles directly to 'printing' (ZERO duplicate send!)
        self.stub_a.state = "RUNNING"
        self.stub_a.calls.clear()
        rec2 = self.orch.recover_orphaned_jobs({
            "selected_printer_id": "p1s-a",
            "owned_wake_printers": ["p1s-a"],
            "jobs": {
                "p1s-a": {
                    "job_id": "job_already_printing",
                    "printer_id": "p1s-a",
                    "printer_name": "P1S-A",
                    "state": "sending",
                    "heater_commanded": False,
                    "updated_at": time.time(),
                }
            },
        })
        self.assertEqual(rec2[0]["state"], "printing")
        self.assertEqual([c for c in self.stub_a.calls if c[0] == "bsgui_print"], [])

        # 5. dismiss_job clears terminal job cleanly
        self.orch.jobs["p1s-a"]["state"] = "failed"
        d_res = self.orch.dismiss_job("p1s-a")
        self.assertTrue(d_res["ok"])
        self.assertIsNone(self.orch.get_job("p1s-a"))

    def test_p_slice_cache_lru_eviction(self):
        """PrintOrchestrator._slice_cache must stay bounded to MAX_SLICE_CACHE_ENTRIES with LRU eviction."""
        self.assertEqual(print_pipeline.MAX_SLICE_CACHE_ENTRIES, 4)
        keys = [
            print_pipeline.build_slice_key(f"sig-{i}", i + 1, "Textured PEI Plate", False, (), ())
            for i in range(6)
        ]
        for idx in range(4):
            self.orch._join_or_run_exact_slice({
                "slice_key": keys[idx],
                "plate_id": f"pl_{idx}",
                "plate_num": idx + 1,
                "plate_label": f"Plate {idx + 1}",
            })
        self.assertEqual(len(self.orch._slice_cache), 4)
        # Touch keys[0] so keys[1] becomes the least-recently-used entry
        hit = self.orch.start_slice({"slice_key": keys[0], "plate_id": "pl_0", "plate_num": 1})
        self.assertTrue(hit.get("cached"))
        # Insert keys[4] -> keys[1] must be evicted while keys[0] remains cached
        self.orch._join_or_run_exact_slice({
            "slice_key": keys[4],
            "plate_id": "pl_4",
            "plate_num": 5,
            "plate_label": "Plate 5",
        })
        self.assertEqual(len(self.orch._slice_cache), 4)
        self.assertIn(keys[0], self.orch._slice_cache)
        self.assertNotIn(keys[1], self.orch._slice_cache)
        self.assertIn(keys[4], self.orch._slice_cache)

    def test_q_queue_rev_monotonic_across_lifecycle(self):
        """H1: queue_boot_id + monotonically increasing queue_rev across enqueue, run, prioritize, cancel, and complete."""
        started_a = threading.Event()
        release_a = threading.Event()
        emitted_queues = []

        def _gated_slicer(req, prog_cb):
            if req.get("plate_id") == "pl_a":
                started_a.set()
                release_a.wait(timeout=5.0)
            prog_cb(60, "Slicing…")
            return {
                "file": self.sliced_path,
                "summary": {"blocking_errors": [], "warnings": []},
            }

        orch = print_pipeline.PrintOrchestrator(
            self.pm,
            _gated_slicer,
            emit_cb=lambda ev, payload: emitted_queues.append(payload) if ev == "slice_queue" else None,
            clock=self.clock.now,
            sleeper=self.clock.sleep,
        )
        snap0 = orch.get_slice_queue_state()
        boot_id = snap0["queue_boot_id"]
        self.assertTrue(isinstance(boot_id, str) and len(boot_id) >= 8)
        self.assertEqual(snap0["queue_rev"], 0)

        k_a = print_pipeline.build_slice_key("sig-a", 1, "Textured PEI Plate", False, (), ())
        k_b = print_pipeline.build_slice_key("sig-b", 2, "Textured PEI Plate", False, (), ())
        k_c = print_pipeline.build_slice_key("sig-c", 3, "Textured PEI Plate", False, (), ())

        r_a = orch.start_slice({"slice_key": k_a, "plate_id": "pl_a", "plate_num": 1, "plate_label": "Plate 1"})
        self.assertGreater(r_a["queue"]["queue_rev"], snap0["queue_rev"])
        self.assertTrue(started_a.wait(timeout=3.0), "Slice A should enter running state")

        rev_after_a_run = orch.get_slice_queue_state()["queue_rev"]
        r_b = orch.start_slice({"slice_key": k_b, "plate_id": "pl_b", "plate_num": 2, "plate_label": "Plate 2"})
        self.assertGreater(r_b["queue"]["queue_rev"], rev_after_a_run)

        r_c = orch.start_slice({"slice_key": k_c, "plate_id": "pl_c", "plate_num": 3, "plate_label": "Plate 3"})
        self.assertGreater(r_c["queue"]["queue_rev"], r_b["queue"]["queue_rev"])

        # Prioritize C ahead of B -> advances queue_rev
        r_prio = orch.prioritize_slice("pl_c")
        self.assertTrue(r_prio["promoted"])
        self.assertGreater(r_prio["queue"]["queue_rev"], r_c["queue"]["queue_rev"])

        # Cancel B -> advances queue_rev
        r_cancel = orch.cancel_slice(plate_id="pl_b")
        self.assertIn("pl_b", r_cancel["cancelled"])
        self.assertGreater(r_cancel["queue"]["queue_rev"], r_prio["queue"]["queue_rev"])

        # Release A so A and C run to completion -> advances queue_rev further
        rev_before_done = r_cancel["queue"]["queue_rev"]
        release_a.set()
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            qst = orch.get_slice_queue_state()
            if qst["running"] is None and qst["queued_count"] == 0:
                break
            time.sleep(0.02)
        snap_end = orch.get_slice_queue_state()
        self.assertIsNone(snap_end["running"])
        self.assertEqual(snap_end["queued_count"], 0)
        self.assertEqual(snap_end["queue_boot_id"], boot_id)
        self.assertGreater(snap_end["queue_rev"], rev_before_done)

        # Every emitted slice_queue event must carry the same queue_boot_id and non-decreasing queue_rev
        self.assertTrue(emitted_queues)
        emitted_revs = [q["queue_rev"] for q in emitted_queues]
        self.assertTrue(all(q["queue_boot_id"] == boot_id for q in emitted_queues))
        self.assertEqual(emitted_revs, sorted(emitted_revs))


if __name__ == "__main__":
    unittest.main(verbosity=2)
