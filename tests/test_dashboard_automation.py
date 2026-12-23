#!/usr/bin/env python3
"""Unit tests for standalone AutoPowerWatcher, VideoRecorderManager, and Dashboard API helpers."""
import os
import sys
import tempfile

HERE = os.path.dirname(os.path.realpath(__file__))
REPO = os.path.dirname(HERE)
if REPO not in sys.path:
    sys.path.insert(0, REPO)

from workspace import auto_power, video_recorder


def _mk_status(state="IDLE", connected=True, noz=30.0, drying=False, hms=None, subtask="TestPrint"):
    return {
        "connected": connected,
        "state": state,
        "subtask_name": subtask,
        "drying": drying,
        "ams_status_main": 0,
        "temperatures": {"nozzle": noz, "bed": 25.0},
        "hms_errors": hms or [],
    }


def test_auto_power_finish_holds_for_dry_and_hot_nozzle():
    t = [0.0]
    w = auto_power.PrinterPowerWatcher("p1", policy={"enabled": True, "delay_min": 60, "cool_nozzle_c": 50}, clock=lambda: t[0])
    fired = []
    st = [_mk_status("RUNNING", noz=220.0)]
    plug = [{"state": "ON"}]

    w.step(lambda: st[0], lambda: plug[0], lambda: [], lambda: fired.append(1))
    assert not w.armed

    # Transition RUNNING -> FINISH arms countdown
    t[0] = 10.0
    st[0] = _mk_status("FINISH", noz=180.0)
    w.step(lambda: st[0], lambda: plug[0], lambda: [], lambda: fired.append(1))
    assert w.armed and w.armed["kind"] == "finish"

    # AMS drying starts -> holds (does not fire even after 2 hours)
    t[0] = 7200.0
    st[0] = _mk_status("FINISH", noz=35.0, drying=True)
    w.step(lambda: st[0], lambda: plug[0], lambda: [], lambda: fired.append(1))
    assert not fired and w.armed and "drying" in (w.armed["hold_reason"] or "").lower()

    # Drying finishes -> re-arms with fresh 60m clock
    t[0] = 7300.0
    st[0] = _mk_status("FINISH", noz=65.0, drying=False)
    w.step(lambda: st[0], lambda: plug[0], lambda: [], lambda: fired.append(1))
    assert not fired and w.armed and w.armed["kind"] == "dry"

    # Past 60m, but nozzle still 65 C >= 50 C -> waits
    t[0] = 7300.0 + 3700.0
    w.step(lambda: st[0], lambda: plug[0], lambda: [], lambda: fired.append(1))
    assert not fired and "nozzle" in (w.armed["hold_reason"] or "").lower()

    # Nozzle cools to 42 C -> fires once!
    st[0] = _mk_status("FINISH", noz=42.0, drying=False)
    w.step(lambda: st[0], lambda: plug[0], lambda: [], lambda: fired.append(1))
    assert len(fired) == 1 and not w.armed
    print("PASS test_auto_power_finish_holds_for_dry_and_hot_nozzle")


def test_auto_power_never_fires_on_user_cancel_and_waits_for_clip():
    t = [0.0]
    w = auto_power.PrinterPowerWatcher("p1", policy={"enabled": True, "delay_min": 60, "on_failure": True}, clock=lambda: t[0])
    fired = []
    st = [_mk_status("RUNNING", noz=210.0)]
    w.step(lambda: st[0], lambda: {"state": "ON"}, lambda: [], lambda: fired.append(1))

    # User-cancelled HMS 0500400E -> must NOT arm
    t[0] = 5.0
    st[0] = _mk_status("FAILED", noz=40.0, hms=[{"code": "0500_400E"}])
    w.step(lambda: st[0], lambda: {"state": "ON"}, lambda: [], lambda: fired.append(1))
    assert not w.armed and not fired

    # Genuine failure -> arms, waits for failure clip, fires once clip is ready
    t[0] = 100.0
    st[0] = _mk_status("RUNNING", noz=210.0, subtask="ArmPart")
    w.step(lambda: st[0], lambda: {"state": "ON"}, lambda: [], lambda: fired.append(1))
    t[0] = 110.0
    st[0] = _mk_status("FAILED", noz=40.0, subtask="ArmPart")
    w.step(lambda: st[0], lambda: {"state": "ON"}, lambda: [], lambda: fired.append(1), clip_ready_fn=lambda: False)
    assert w.armed and w.armed["kind"] == "failure"

    t[0] = 110.0 + 3700.0
    w.step(lambda: st[0], lambda: {"state": "ON"}, lambda: [], lambda: fired.append(1), clip_ready_fn=lambda: False)
    assert not fired and "clip" in (w.armed["hold_reason"] or "").lower()

    w.step(lambda: st[0], lambda: {"state": "ON"}, lambda: [], lambda: fired.append(1), clip_ready_fn=lambda: True)
    assert len(fired) == 1 and not w.armed
    print("PASS test_auto_power_never_fires_on_user_cancel_and_waits_for_clip")


def test_video_recorder_dedup_and_clip_safety():
    class FakePM:
        printers = [{"id": "p1", "name": "P1S", "gateway_url": "http://127.0.0.1:8010"}]
        def __init__(self):
            self.st = _mk_status("RUNNING")
            self.frame = (b"\xff\xd8\xff\xe0FAKEJPEG", "100.0")
        def get(self, pid):
            return self.printers[0]
        def get_status(self, pr, include_plug=False):
            return self.st
        def fetch_camera_snapshot(self, pr):
            return self.frame

    with tempfile.TemporaryDirectory() as td:
        pm = FakePM()
        vr = video_recorder.VideoRecorderManager(pm, videos_dir=os.path.join(td, "vids"), config_path=os.path.join(td, "auto.json"))
        vr.set_mode("p1", "hifps_fail")
        vr.tick_printer(pm.printers[0])
        assert vr.get_status("p1")["frame_count"] == 1
        # Same timestamp -> deduplicated!
        vr.tick_printer(pm.printers[0])
        assert vr.get_status("p1")["frame_count"] == 1
        # New timestamp -> recorded!
        pm.frame = (b"\xff\xd8\xff\xe0FAKEJPEG2", "105.0")
        vr.tick_printer(pm.printers[0])
        assert vr.get_status("p1")["frame_count"] == 2
        # Path traversal rejected
        assert vr.resolve_clip_path("p1", "../../etc/passwd") is None
    print("PASS test_video_recorder_dedup_and_clip_safety")


def test_gcode_bed_type_verification():
    import shutil
    import zipfile
    from workspace import server

    tmp = tempfile.mkdtemp(prefix="bam_bed_test_")
    try:
        bad_g = os.path.join(tmp, "bad.gcode.3mf")
        with zipfile.ZipFile(bad_g, "w") as z:
            z.writestr("Metadata/plate_1.gcode", "M140 S35 ;set bed temp\n; curr_bed_type = Cool Plate\n")
        assert server._read_gcode_bed_type(bad_g, 1) == ("Cool Plate", 35)

        good_g = os.path.join(tmp, "good.gcode.3mf")
        with zipfile.ZipFile(good_g, "w") as z:
            z.writestr("Metadata/plate_1.gcode", "M140 S65 ;set bed temp\n; curr_bed_type = High Temp Plate\n")
        assert server._read_gcode_bed_type(good_g, 1) == ("High Temp Plate", 65)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print("PASS test_gcode_bed_type_verification")


def test_history_telemetry_capture_and_detail():
    import shutil
    import time

    class FakePM:
        printers = [{"id": "p1s-default", "name": "P1S", "gateway_url": "http://127.0.0.1:8010"}]
        def __init__(self):
            self.status = {}
            self.snap = (b"\xff\xd8\xff\xe0jpg", "t1")
        def get(self, pid):
            return self.printers[0]
        def get_status(self, pr, include_plug=False):
            return self.status
        def fetch_camera_snapshot(self, pr):
            return self.snap

    tmp = tempfile.mkdtemp(prefix="bam_hist_test_")
    try:
        pm = FakePM()
        vr = video_recorder.VideoRecorderManager(pm, videos_dir=os.path.join(tmp, "vids"), config_path=os.path.join(tmp, "auto.json"))
        vr.ffmpeg = None  # force telemetry-only history path cleanly without spawning ffmpeg
        vr.set_mode("p1s-default", "off")

        pm.status = {
            "connected": True, "state": "RUNNING", "subtask_name": "Telemetry Test Print",
            "layer_num": 1, "total_layers": 20, "progress": 5, "speed_pct": 100, "active_slot": "A1",
            "stage_label": "Printing",
            "temperatures": {"nozzle": 220.0, "nozzle_target": 220.0, "bed": 65.0, "bed_target": 65.0, "chamber": 29.0},
            "fans": {"part": 40.0, "aux": 20.0, "chamber": 60.0},
            "ams_units": [{"temp": "26.9", "humidity_pct": 14.0}],
        }
        vr.tick_printer(pm.printers[0])

        pm.status = dict(pm.status, layer_num=10, progress=50,
                         temperatures={"nozzle": 220.0, "nozzle_target": 220.0, "bed": 65.0, "bed_target": 65.0, "chamber": 33.0},
                         fans={"part": 100.0, "aux": 50.0, "chamber": 70.0})
        vr.tick_printer(pm.printers[0])

        pm.status = dict(pm.status, state="FINISH", layer_num=20, progress=100)
        vr.tick_printer(pm.printers[0])
        time.sleep(0.15)

        hist = vr.list_history()
        assert len(hist) == 1
        assert hist[0]["name"] == "Telemetry Test Print"
        assert hist[0]["has_telemetry"] is True
        assert hist[0]["sample_count"] == 2

        detail = vr.get_history_detail("p1s-default", hist[0]["clip_id"])
        assert detail is not None
        samples = detail["telemetry"]["samples"]
        assert len(samples) == 2
        assert samples[0]["b"] == 65.0 and samples[0]["fp"] == 40.0 and samples[0]["ah"] == 14.0 and samples[0]["at"] == 26.9
        assert samples[1]["c"] == 33.0 and samples[1]["fp"] == 100.0
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print("PASS test_history_telemetry_capture_and_detail")


def test_shared_automation_lock_poster_lock_and_unlocked_camera_io():
    import threading
    from workspace import printers

    class FakePM:
        printers = [{"id": "p1", "name": "P1S", "gateway_url": "http://127.0.0.1:8010"}]
        def __init__(self):
            self.st = _mk_status("RUNNING")
            self.vr_ref = None
            self.lock_was_free = None
        def get(self, pid):
            return self.printers[0]
        def get_status(self, pr, include_plug=False):
            return self.st
        def fetch_camera_snapshot(self, pr):
            # Verify VideoRecorderManager._lock is NOT held during network camera snapshot I/O
            acquired = self.vr_ref._lock.acquire(blocking=False)
            if acquired:
                self.vr_ref._lock.release()
            self.lock_was_free = acquired
            return (b"\xff\xd8\xff\xe0FAKEJPEG", "123.0")

    with tempfile.TemporaryDirectory() as td:
        cfg = os.path.join(td, "automation.json")
        pm = FakePM()
        vr = video_recorder.VideoRecorderManager(pm, videos_dir=os.path.join(td, "vids"), config_path=cfg)
        ap = auto_power.AutoPowerManager(pm, video_mgr=vr, config_path=cfg)
        pm.vr_ref = vr

        # 1. Concurrent automation.json writes from AutoPowerManager and VideoRecorderManager preserve both keys
        errors = []
        def _w1():
            try:
                for i in range(15):
                    ap.configure("p1", {"enabled": (i % 2 == 0), "delay_min": 30 + i})
            except Exception as e:
                errors.append(e)
        def _w2():
            try:
                for i in range(15):
                    vr.set_mode("p1", "hifps" if (i % 2 == 0) else "hifps_fail")
            except Exception as e:
                errors.append(e)
        t1 = threading.Thread(target=_w1)
        t2 = threading.Thread(target=_w2)
        t1.start(); t2.start(); t1.join(); t2.join()
        assert not errors, f"concurrent automation.json write errors: {errors}"
        store = auto_power._load_automation_store(cfg)
        assert "auto_power" in store and "p1" in store["auto_power"]
        assert "video_mode" in store and "p1" in store["video_mode"]

        # 2. tick_printer must NOT hold self._lock during fetch_camera_snapshot
        vr.set_mode("p1", "hifps")
        vr.tick_printer(pm.printers[0])
        assert pm.lock_was_free is True

        # 3. resolve_poster_path must NOT block behind self._render_lock
        pdir = vr._printer_dir("p1")
        os.makedirs(pdir, exist_ok=True)
        mp4 = os.path.join(pdir, "clip1.mp4")
        with open(mp4, "wb") as f:
            f.write(b"fake-mp4")
        vr.ffmpeg = "/bin/echo"  # non-blocking stub
        done = threading.Event()
        with vr._render_lock:
            def _poster():
                vr.resolve_poster_path("p1", "clip1")
                done.set()
            tp = threading.Thread(target=_poster)
            tp.start()
            assert done.wait(timeout=3.0), "resolve_poster_path blocked on _render_lock!"
            tp.join(timeout=1.0)

        # 4. PrinterManager.fetch_archive_source rejects unsafe archive_id values
        real_pm = printers.PrinterManager(printers=[{"id": "p1", "name": "P1S", "gateway_url": "http://127.0.0.1:8010"}])
        for bad_id in ("", "   ", "../secret", "foo/bar", "foo\\bar", "a..b", "id with spaces"):
            assert real_pm.fetch_archive_source(real_pm.printers[0], bad_id, td) is None, f"expected None for {bad_id!r}"
    print("PASS test_shared_automation_lock_poster_lock_and_unlocked_camera_io")


def test_typed_mqtt_telemetry_coercion_and_error_logging():
    import io
    import shutil
    import time

    # Direct helper checks
    assert video_recorder._to_float("26.9") == 26.9
    assert video_recorder._to_float(" 60.5 ", 1) == 60.5
    assert video_recorder._to_float("NaN") is None
    assert video_recorder._to_float("inf") is None
    assert video_recorder._to_float("N/A") is None
    assert video_recorder._to_float(True) is None
    assert video_recorder._to_float(None) is None
    assert video_recorder._to_int("42") == 42
    assert video_recorder._to_int("42.0") == 42
    assert video_recorder._to_int("bad") is None
    assert video_recorder._to_int(False) is None

    class FakePM:
        printers = [{"id": "p1s-str", "name": "P1S", "gateway_url": "http://127.0.0.1:8010"}]
        def __init__(self):
            self.status = {}
        def get(self, pid):
            return self.printers[0]
        def get_status(self, pr, include_plug=False):
            return self.status
        def fetch_camera_snapshot(self, pr):
            return None, None

    tmp = tempfile.mkdtemp(prefix="bam_typed_tele_")
    try:
        pm = FakePM()
        vr = video_recorder.VideoRecorderManager(
            pm, videos_dir=os.path.join(tmp, "vids"), config_path=os.path.join(tmp, "auto.json")
        )
        vr.ffmpeg = None
        vr.set_mode("p1s-str", "off")

        # Feed string-typed MQTT fields ("26.9", "60.5", "42", etc.) + invalid values into telemetry sampling
        pm.status = {
            "connected": True,
            "state": "RUNNING",
            "subtask_name": "Typed MQTT Print",
            "layer_num": "42",
            "total_layers": "120",
            "progress": "35.4",
            "speed_pct": "124",
            "active_slot": "A2",
            "stage_label": "Printing",
            "temperatures": {
                "nozzle": "219.8",
                "nozzle_target": "220",
                "bed": "60.5",
                "bed_target": "60",
                "chamber": "26.9",
            },
            "fans": {"part": "80.0", "aux": "30", "chamber": "invalid"},
            "ams_units": [{"temp": "26.9", "humidity_pct": "18.5"}],
        }
        vr.tick_printer(pm.printers[0])

        pm.status = dict(pm.status, layer_num="43.0", progress="36.0")
        vr.tick_printer(pm.printers[0])

        pm.status = dict(pm.status, state="FINISH", layer_num="120", progress="100")
        vr.tick_printer(pm.printers[0])
        time.sleep(0.15)

        hist = vr.list_history(printer_id="p1s-str")
        assert len(hist) == 1
        assert hist[0]["layer_num"] == 43
        assert hist[0]["total_layers"] == 120
        detail = vr.get_history_detail("p1s-str", hist[0]["clip_id"])
        samples = detail["telemetry"]["samples"]
        assert len(samples) == 2
        s0 = samples[0]
        assert s0["l"] == 42 and type(s0["l"]) is int
        assert s0["p"] == 35.4 and type(s0["p"]) is float
        assert s0["n"] == 219.8 and s0["nt"] == 220.0
        assert s0["b"] == 60.5 and s0["bt"] == 60.0
        assert s0["c"] == 26.9
        assert s0["at"] == 26.9 and s0["ah"] == 18.5
        assert s0["fp"] == 80.0 and s0["fa"] == 30.0
        assert "fc" not in s0  # invalid string cleanly dropped
        assert s0["sp"] == 124.0
        assert samples[1]["l"] == 43 and type(samples[1]["l"]) is int

        # Verify telemetry write errors are logged to stderr (throttled), never silently swallowed
        orig_append = vr._append_telemetry_line
        orig_stderr = sys.stderr
        buf = io.StringIO()
        try:
            def _boom(*_a, **_kw):
                raise RuntimeError("disk full simulated")
            vr._append_telemetry_line = _boom
            sys.stderr = buf
            pm.status = dict(pm.status, state="RUNNING", subtask_name="ErrTest")
            vr.tick_printer(pm.printers[0])
            vr.tick_printer(pm.printers[0])  # second immediate failure should be throttled
        finally:
            vr._append_telemetry_line = orig_append
            sys.stderr = orig_stderr
        err_out = buf.getvalue()
        assert "disk full simulated" in err_out
        assert err_out.count("disk full simulated") == 1
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print("PASS test_typed_mqtt_telemetry_coercion_and_error_logging")


if __name__ == "__main__":
    test_auto_power_finish_holds_for_dry_and_hot_nozzle()
    test_auto_power_never_fires_on_user_cancel_and_waits_for_clip()
    test_video_recorder_dedup_and_clip_safety()
    test_gcode_bed_type_verification()
    test_history_telemetry_capture_and_detail()
    test_shared_automation_lock_poster_lock_and_unlocked_camera_io()
    test_typed_mqtt_telemetry_coercion_and_error_logging()
