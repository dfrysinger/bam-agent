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


def test_slice_bed_type_enforcement_and_gcode_verify():
    import json
    import shutil
    import zipfile
    from workspace import server

    tmp = tempfile.mkdtemp(prefix="bam_bed_test_")
    try:
        src = os.path.join(tmp, "legacy.3mf")
        with zipfile.ZipFile(src, "w") as z:
            z.writestr("Metadata/project_settings.config", json.dumps({
                "curr_bed_type": "Smooth PEI Plate / High Temp Plate",
                "hot_plate_temp": ["65"],
            }))
            z.writestr("3D/3dmodel.model", "<model/>")

        patched = server._ensure_3mf_bed_type(src, "High Temp Plate", os.path.join(tmp, "run"))
        assert patched != src
        with zipfile.ZipFile(patched, "r") as z:
            cfg = json.loads(z.read("Metadata/project_settings.config"))
            assert cfg["curr_bed_type"] == "High Temp Plate"
            assert z.read("3D/3dmodel.model") == b"<model/>"

        # Already canonical returns original path without rewriting
        same = server._ensure_3mf_bed_type(patched, "High Temp Plate", os.path.join(tmp, "run2"))
        assert same == patched

        # Verify gcode bed-type reader detects Cool Plate fallback vs High Temp Plate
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
    print("PASS test_slice_bed_type_enforcement_and_gcode_verify")


if __name__ == "__main__":
    test_auto_power_finish_holds_for_dry_and_hot_nozzle()
    test_auto_power_never_fires_on_user_cancel_and_waits_for_clip()
    test_video_recorder_dedup_and_clip_safety()
    test_slice_bed_type_enforcement_and_gcode_verify()
