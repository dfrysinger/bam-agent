"""Cloud-report action verification and layer-0 start-sequence guard tests (no app needed):
    ~/venvs/bsgui/bin/python tests/test_cloud_verify.py
"""
import json
import os
import sys
import tempfile
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "gui"))
from PIL import Image  # noqa: E402

import bsapp  # noqa: E402
import cloud  # noqa: E402
import device  # noqa: E402
import evidence  # noqa: E402
import printjob  # noqa: E402

evidence.ROOT = tempfile.mkdtemp(prefix="cloud-verify-evidence-")
bsapp.app_pid = lambda: None
_TMPDIR = tempfile.mkdtemp(prefix="cloud-verify-status-")
cloud.STATUS_FILE = os.path.join(_TMPDIR, "cloud-status.json")

# Patch Foreground so tests never touch macOS window activation
class _NoopFG:
    def __init__(self, pid):
        pass
    def __enter__(self):
        return self
    def __exit__(self, *a):
        return False

bsapp.Foreground = _NoopFG
bsapp.click = lambda *a, **kw: None
bsapp.replace_field = lambda *a, **kw: None
bsapp.save_shot = lambda im, tag="shot": os.path.join(_TMPDIR, tag + ".png")


def write_cloud(print_data, connected=True, age_s=0.5, token_expires_at=None):
    doc = {"connected": connected, "at": time.time() - age_s, "print": print_data}
    if token_expires_at is not None:
        doc["token_expires_at"] = token_expires_at
    with open(cloud.STATUS_FILE, "w") as f:
        json.dump(doc, f)


def clear_cloud():
    if os.path.exists(cloud.STATUS_FILE):
        os.remove(cloud.STATUS_FILE)


def fake_device(icon="idle", light=False, nozzle_t=0, bed_t=0, speed_txt="100%", layer_num=0,
                state="IDLE", subtask="", total_layers=28, on_click=None, on_replace=None):
    d = device.Device.__new__(device.Device)
    d.pid = 12345
    d.wid = 1
    d.im = Image.new("RGB", (200, 200), (30, 30, 30))
    d.words = []
    st = {
        "icon": icon, "light": light, "nozzle_t": nozzle_t, "bed_t": bed_t, "speed_txt": speed_txt,
        "layer_num": layer_num, "state": state, "subtask": subtask, "total_layers": total_layers,
        "load_en": False, "unload_en": False,
    }
    d._st = st
    d.show_device_tab = lambda need_printer=True: d
    d.control_header = lambda: {"x": 100, "y": 50, "text": "Control", "box": (90, 40, 120, 60)}
    d.refresh = lambda: d.im
    d.geom = lambda: {
        "lamp": (50, 50), "nozzle_target": (50, 60), "bed_target": (50, 70), "speed": (50, 80),
        "pause": (50, 90), "stop": (80, 90),
        "nozzle_region": (10, 10, 90, 30), "bed_region": (10, 30, 90, 50),
        "speed_region": (10, 50, 90, 70), "progress_region": (10, 70, 90, 90),
    }
    d.icon_state = lambda g=None: st["icon"]
    d.lamp_on = lambda g=None: st["light"]
    d.text = lambda reg: (
        "30 / %d" % st["nozzle_t"] if reg == (10, 10, 90, 30) else
        "30 / %d" % st["bed_t"] if reg == (10, 30, 90, 50) else
        st["speed_txt"]
    )
    d.read = lambda: {
        "state": st["state"], "subtask_name": st["subtask"], "layer_num": st["layer_num"],
        "total_layers": st["total_layers"],
    }
    d.popup = lambda timeout=3.0: {"x": 100, "y": 100, "w": 360, "h": 80}
    d.stuck_popovers = lambda: []
    d.dialog = lambda name, timeout=5.0: {"x": 100, "y": 100, "w": 300, "h": 150, "id": 2} if name == "Cancel print" else None
    d._find_in_window = lambda w, pat, fallback=None, region=None, what=None, allow_fallback=False: fallback
    d.need = lambda pat, what=None: {"x": 50, "y": 50, "box": (40, 40, 60, 60), "text": pat}
    d._button_enabled = lambda lbl: st["load_en"] if lbl == "Load" else st["unload_en"]
    d.read_ams = lambda: {"slots": [{"id": i, "exists": i == 0, "xy": (50, 50)} for i in range(4)]}
    d._select_slot = lambda sl: {"id": sl, "exists": sl == 0, "xy": (50, 50)}

    def _fast_wait_both(screen_pred, cloud_pred, timeout, every=0.01, use_cloud=None):
        return device.Device._wait_both(d, screen_pred, cloud_pred, min(timeout, 0.08), every=0.01, use_cloud=use_cloud)

    d._wait_both = _fast_wait_both
    if on_click:
        d._click = lambda xy, settle=0: on_click(st)
    else:
        d._click = lambda xy, settle=0: None
    return d


def test_cloud_read_and_freshness():
    write_cloud({
        "gcode_state": "RUNNING", "layer_num": 3, "total_layer_num": 28, "subtask_name": "demo",
        "nozzle_temper": 220.4, "nozzle_target_temper": 220, "bed_temper": 65.1, "bed_target_temper": 65,
        "lights_report": [{"node": "chamber_light", "mode": "on"}],
        "spd_lvl": 3, "spd_mag": 124,
        "ams": {"tray_now": "0", "ams": [{"id": "0", "tray": [
            {"id": "0", "tray_type": "PLA", "tray_color": "898989FF", "tray_sub_brands": "", "tray_info_idx": "GFSNL04"}
        ]}]},
    })
    c = cloud.read()
    assert c["state"] == "RUNNING" and c["layer_num"] == 3 and c["total_layers"] == 28
    assert c["chamber_light"] is True and c["speed_level"] == 3 and c["speed_pct"] == 124
    assert c["tray_now"] == 0 and c["ams_trays"][0]["colour"] == "898989"

    write_cloud({"gcode_state": "IDLE"}, token_expires_at=time.time() + 30 * 86400)
    c = cloud.read()
    assert 29.5 <= c["token_days_left"] <= 30.5

    write_cloud({"gcode_state": "IDLE"}, age_s=cloud.FRESH_S + 10)
    assert cloud.read() is None

    write_cloud({"gcode_state": "IDLE"}, connected=False)
    assert cloud.read() is None

    clear_cloud()
    assert cloud.read() is None


def test_light_verified_by_screen_and_cloud():
    write_cloud({"gcode_state": "IDLE", "lights_report": [{"node": "chamber_light", "mode": "off"}]})

    def flip_both(st):
        st["light"] = True
        write_cloud({"gcode_state": "IDLE", "lights_report": [{"node": "chamber_light", "mode": "on"}]})

    d = fake_device(light=False, on_click=flip_both)
    with evidence.run("light", {"on": True}, False) as ev:
        r = d.set_light(True)
    assert r["changed"] is True and r["cloud_verified"] is True
    data = json.load(open(os.path.join(ev.dir, "evidence.json")))
    assert any("cloud report confirms chamber light is on" in c["assumption"] and c["pass"] for c in data["checks"])

    # Cloud confirms even when screen icon lags -> succeeds with soft screen check recorded
    write_cloud({"gcode_state": "IDLE", "lights_report": [{"node": "chamber_light", "mode": "off"}]})
    def flip_cloud_only(st):
        write_cloud({"gcode_state": "IDLE", "lights_report": [{"node": "chamber_light", "mode": "on"}]})
    d = fake_device(light=False, on_click=flip_cloud_only)
    with evidence.run("light", {"on": True}, False) as ev:
        r = d.set_light(True)
    assert r["changed"] is True and r["cloud_verified"] is True
    data = json.load(open(os.path.join(ev.dir, "evidence.json")))
    assert any("lamp icon shows" in c["assumption"] and not c["pass"] for c in data["checks"])
    assert any("cloud report confirms chamber light is on" in c["assumption"] and c["pass"] for c in data["checks"])

    # Screen flips, cloud stays off -> must fail exit 6
    write_cloud({"gcode_state": "IDLE", "lights_report": [{"node": "chamber_light", "mode": "off"}]})
    d = fake_device(light=False, on_click=lambda st: st.__setitem__("light", True))
    try:
        d.set_light(True)
        raise AssertionError("expected GuiError when cloud stayed off")
    except bsapp.GuiError as e:
        assert e.exit_code == 6 and "cloud report" in str(e)


def test_temp_verified_by_cloud():
    write_cloud({"gcode_state": "IDLE", "bed_target_temper": 0})
    d = fake_device(bed_t=0)
    old_rf = bsapp.replace_field
    try:
        def set_both(x, y, val):
            d._st["bed_t"] = int(val)
            write_cloud({"gcode_state": "IDLE", "bed_target_temper": int(val)})
        bsapp.replace_field = set_both
        r = d.set_temp("bed", 60)
        assert r["target"] == 60 and r["cloud_verified"] is True

        # Screen updates, cloud stays 0 -> exit 6
        write_cloud({"gcode_state": "IDLE", "bed_target_temper": 0})
        bsapp.replace_field = lambda x, y, val: d._st.__setitem__("bed_t", int(val))
        try:
            d.set_temp("bed", 60)
            raise AssertionError("expected GuiError when cloud bed_target stayed 0")
        except bsapp.GuiError as e:
            assert e.exit_code == 6 and "cloud report" in str(e)
    finally:
        bsapp.replace_field = old_rf


def test_pause_and_speed_refuse_exit4_during_layer0_start_sequence():
    # Cloud reports RUNNING at layer 0 -> both pause and speed exit 4 with "not yet, start sequence"
    write_cloud({"gcode_state": "RUNNING", "layer_num": 0, "total_layer_num": 28})
    d = fake_device(icon="running", state="RUNNING", layer_num=0)
    for fn in (lambda: d.pause(), lambda: d.pause(dry_run=True),
               lambda: d.set_speed("sport"), lambda: d.set_speed("sport", dry_run=True)):
        try:
            fn()
            raise AssertionError("expected exit 4 during layer 0")
        except bsapp.GuiError as e:
            assert e.exit_code == 4 and "start sequence" in str(e)

    # Cloud reports PREPARE at layer 0 even before screen icon turns orange -> still exit 4 start sequence
    write_cloud({"gcode_state": "PREPARE", "layer_num": 0})
    d = fake_device(icon="idle", state="PREPARE", layer_num=0)
    for fn in (lambda: d.pause(), lambda: d.set_speed("silent")):
        try:
            fn()
            raise AssertionError("expected exit 4 during PREPARE")
        except bsapp.GuiError as e:
            assert e.exit_code == 4 and "start sequence" in str(e)

    # No cloud feed -> falls back to screen layer_num == 0 -> still exit 4 start sequence
    clear_cloud()
    d = fake_device(icon="running", state="RUNNING", layer_num=0)
    for fn in (lambda: d.pause(), lambda: d.set_speed("sport")):
        try:
            fn()
            raise AssertionError("expected exit 4 during screen layer 0")
        except bsapp.GuiError as e:
            assert e.exit_code == 4 and "start sequence" in str(e)


def test_pause_resume_stop_and_speed_at_layer1():
    # Pause at layer 1 -> both screen & cloud confirm PAUSE
    write_cloud({"gcode_state": "RUNNING", "layer_num": 2, "total_layer_num": 28})
    def do_pause(st):
        st["icon"] = "paused"
        write_cloud({"gcode_state": "PAUSE", "layer_num": 2, "total_layer_num": 28})
    d = fake_device(icon="running", state="RUNNING", layer_num=2, on_click=do_pause)
    r = d.pause()
    assert r["changed"] is True and r["state"] == "paused" and r["cloud_verified"] is True

    # Pause where screen flips but cloud stays RUNNING -> exit 6
    write_cloud({"gcode_state": "RUNNING", "layer_num": 2})
    d = fake_device(icon="running", state="RUNNING", layer_num=2, on_click=lambda st: st.__setitem__("icon", "paused"))
    try:
        d.pause()
        raise AssertionError("expected exit 6 when cloud stayed RUNNING")
    except bsapp.GuiError as e:
        assert e.exit_code == 6 and "PAUSE" in str(e)

    # Resume -> cloud RUNNING
    write_cloud({"gcode_state": "PAUSE", "layer_num": 2})
    def do_resume(st):
        st["icon"] = "running"
        write_cloud({"gcode_state": "RUNNING", "layer_num": 2})
    d = fake_device(icon="paused", state="PAUSE", layer_num=2, on_click=do_resume)
    assert d.resume()["state"] == "running"

    # Stop -> cloud FAILED (cancelled)
    write_cloud({"gcode_state": "RUNNING", "layer_num": 2})
    d = fake_device(icon="running", state="RUNNING", layer_num=2)
    old_click = bsapp.click
    try:
        def stop_click(*a, **kw):
            d._st["icon"] = "idle"
            write_cloud({"gcode_state": "FAILED", "layer_num": 2})
        bsapp.click = stop_click
        r = d.stop()
        assert r["changed"] is True and r["state"] == "idle" and r["cloud_verified"] is True

        # Speed at layer 1 -> cloud spd_lvl 3, spd_mag 124
        write_cloud({"gcode_state": "RUNNING", "layer_num": 1, "spd_lvl": 2, "spd_mag": 100})
        d = fake_device(icon="running", state="RUNNING", layer_num=1, speed_txt="100%")
        def speed_click(*a, **kw):
            d._st["speed_txt"] = "124%"
            write_cloud({"gcode_state": "RUNNING", "layer_num": 1, "spd_lvl": 3, "spd_mag": 124})
        bsapp.click = speed_click
        r = d.set_speed("sport")
        assert r["speed"] == "sport" and r["pct"] == 124 and r["cloud_verified"] is True
    finally:
        bsapp.click = old_click


def test_unload_and_load_cloud_verification():
    # Unload checks nozzle_target > 0 then 0 and tray_now == None
    write_cloud({"gcode_state": "IDLE", "nozzle_target_temper": 0, "ams": {"tray_now": "0"}})
    d = fake_device(icon="idle", nozzle_t=0)
    d._st["unload_en"] = True
    calls = {"n": 0}
    def fake_wait_both(screen_pred, cloud_pred, timeout, every=0.01, use_cloud=None):
        calls["n"] += 1
        if calls["n"] == 1:  # started phase
            d._st["nozzle_t"] = 250
            write_cloud({"gcode_state": "IDLE", "nozzle_target_temper": 250, "ams": {"tray_now": "0"}})
        else:                # finished phase
            d._st["nozzle_t"] = 0
            d._st["unload_en"] = False
            write_cloud({"gcode_state": "IDLE", "nozzle_target_temper": 0, "ams": {"tray_now": "255"}})
        return device.Device._wait_both(d, screen_pred, cloud_pred, 0.05, every=0.01, use_cloud=use_cloud)
    d._wait_both = fake_wait_both
    r = d.unload(slot=0)
    assert r["changed"] is True and r["loaded"] is False and r["cloud_verified"] is True

    # Load checks nozzle_target > 0 then 0 and tray_now == slot
    write_cloud({"gcode_state": "IDLE", "nozzle_target_temper": 0, "ams": {"tray_now": "255"}})
    d = fake_device(icon="idle", nozzle_t=0)
    d._st["load_en"] = True
    calls = {"n": 0}
    def fake_wait_load(screen_pred, cloud_pred, timeout, every=0.01, use_cloud=None):
        calls["n"] += 1
        if calls["n"] == 1:
            d._st["nozzle_t"] = 250
            write_cloud({"gcode_state": "IDLE", "nozzle_target_temper": 250, "ams": {"tray_now": "255"}})
        else:
            d._st["nozzle_t"] = 0
            d._st["load_en"] = False
            write_cloud({"gcode_state": "IDLE", "nozzle_target_temper": 0, "ams": {"tray_now": "0"}})
        return device.Device._wait_both(d, screen_pred, cloud_pred, 0.05, every=0.01, use_cloud=use_cloud)
    d._wait_both = fake_wait_load
    r = d.load(slot=0)
    assert r["changed"] is True and r["loaded"] is True and r["cloud_verified"] is True

    # Unload with slot=None when cloud tray_now is None -> returns immediately without selecting any slot
    write_cloud({"gcode_state": "IDLE", "ams": {"tray_now": "255"}})
    d = fake_device(icon="idle")
    selected = []
    d._select_slot = lambda sl: selected.append(sl) or {"id": sl, "exists": True, "xy": (50, 50)}
    r = d.unload(slot=None)
    assert r["changed"] is False and r["cloud_verified"] is True and selected == []


def test_find_in_window_ocr_and_fallback():
    d = device.Device.__new__(device.Device)
    w = {"id": 99, "x": 0, "y": 0, "w": 400, "h": 500}
    old_cap, old_ocr = bsapp.capture, device.screen_status.ocr
    try:
        bsapp.capture = lambda wid: Image.new("RGB", (400, 500))
        device.screen_status.ocr = lambda im: [("Title", (10, 10, 80, 30)), ("Confirm", (240, 440, 300, 470))]
        assert d._find_in_window(w, r"^Confirm$", (261, 456), region=(0, 375, 400, 500)) == (270.0, 455.0)
        assert d._find_in_window(w, r"^Missing$", (261, 456), allow_fallback=True) == (261, 456)
        try:
            d._find_in_window(w, r"^Missing$", (261, 456), allow_fallback=False)
            raise AssertionError("expected GuiError when allow_fallback=False")
        except bsapp.GuiError as e:
            assert e.exit_code == 3
    finally:
        bsapp.capture, device.screen_status.ocr = old_cap, old_ocr


def test_confirm_sent_checks_cloud():
    write_cloud({"gcode_state": "RUNNING", "subtask_name": "bam_test.gcode_Head", "layer_num": 0, "total_layer_num": 28})
    d = fake_device(icon="running", state="RUNNING", subtask="bam_test.gcode_Head", layer_num=0, total_layers=28)
    d.dialog = lambda name, timeout=0.1: None
    old_sl = printjob.sliced_layers
    try:
        printjob.sliced_layers = lambda path, plate=None: 28
        r = printjob.confirm_sent(d, {"id": 1}, "/tmp/bam_test.gcode.3mf", 1, "Head", {}, timeout=0.2)
        assert r["cloud_verified"] is True and r["total_layers"] == 28

        # Cloud shows wrong job name -> fails exit 6
        write_cloud({"gcode_state": "RUNNING", "subtask_name": "other_job", "layer_num": 0, "total_layer_num": 28})
        try:
            printjob.confirm_sent(d, {"id": 1}, "/tmp/bam_test.gcode.3mf", 1, "Head", {}, timeout=0.05)
            raise AssertionError("expected exit 6 when cloud subtask disagrees")
        except bsapp.GuiError as e:
            assert e.exit_code == 6 and "cloud report" in str(e)

        # Cloud shows wrong total_layers while screen still shows expected 28 -> fails exit 6
        write_cloud({"gcode_state": "RUNNING", "subtask_name": "bam_test.gcode_Head", "layer_num": 0, "total_layer_num": 99})
        try:
            printjob.confirm_sent(d, {"id": 1}, "/tmp/bam_test.gcode.3mf", 1, "Head", {}, timeout=0.05)
            raise AssertionError("expected exit 6 when cloud total_layers disagrees")
        except bsapp.GuiError as e:
            assert e.exit_code == 6 and "layer total" in str(e)
    finally:
        printjob.sliced_layers = old_sl


def test_ellipsized_plate_title_matching():
    # Real truncated title from Bambu Studio Send dialog on long filename + plate name
    title = "p3c_replacement_plate.gcode_P3C Replaceme..."
    want = "P3C Replacement (Grey + Blue)"
    assert printjob._send_dialog_matches_plate(title, want, all_names={1: want}) is True
    assert printjob._send_dialog_matches_plate(title + " /", want, all_names={1: want}) is True
    assert printjob._send_dialog_matches_plate(title, "Other Plate", all_names={1: want, 2: "Other Plate"}) is False
    # Ambiguous truncation across two similarly named plates must fail closed
    assert printjob._send_dialog_matches_plate(
        "long_name_P3C Replaceme...",
        "P3C Replacement A",
        all_names={1: "P3C Replacement A", 2: "P3C Replacement B"},
    ) is False
    assert printjob._job_matches(title, "p3c_replacement_plate.gcode", want) is True
    assert printjob._job_matches(title, "p3c_replacement_plate.gcode", "Other Plate") is False


def test_set_temp_safety_bounds():
    d = fake_device()
    for which, bad_val in (("bed", -1), ("bed", 111), ("bed", 250), ("nozzle", -10), ("nozzle", 301), ("bed", True), ("chamber", 50)):
        try:
            d.set_temp(which, bad_val, dry_run=True)
            raise AssertionError("expected GuiError for set_temp(%r, %r)" % (which, bad_val))
        except bsapp.GuiError as e:
            assert e.exit_code == 64
    # Valid edge bounds still work in dry_run
    assert d.set_temp("bed", 110, dry_run=True)["would_type"] == 110
    assert d.set_temp("nozzle", 300, dry_run=True)["would_type"] == 300
    assert d.set_temp("bed", 0, dry_run=True)["would_type"] == 0


def test_find_in_window_refuses_blind_fallback():
    d = device.Device.__new__(device.Device)
    orig_cap = bsapp.capture
    bsapp.capture = lambda wid: None
    try:
        try:
            d._find_in_window({"id": 1, "w": 400, "h": 300}, r"^Send$", (100, 200), what="Send button", allow_fallback=False)
            raise AssertionError("expected GuiError when allow_fallback=False and capture fails")
        except bsapp.GuiError as e:
            assert e.exit_code == 3
        # Explicit allow_fallback=True still returns measured fallback coordinates
        assert d._find_in_window({"id": 1, "w": 400, "h": 300}, r"^Cancel$", (100, 200), what="Cancel", allow_fallback=True) == (100, 200)
    finally:
        bsapp.capture = orig_cap


def test_agentctl_server_timeout_does_not_fallback():
    import importlib.machinery
    import importlib.util
    import urllib.error

    ctl_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "agentctl")
    loader = importlib.machinery.SourceFileLoader("agentctl_mod", ctl_path)
    spec = importlib.util.spec_from_loader("agentctl_mod", loader)
    ctl = importlib.util.module_from_spec(spec)
    loader.exec_module(ctl)

    orig_urlopen = ctl.urllib.request.urlopen
    try:
        # ConnectionRefusedError -> None (server down, safe to run in-process)
        def _refused(*a, **kw):
            raise urllib.error.URLError(ConnectionRefusedError("refused"))
        ctl.urllib.request.urlopen = _refused
        assert ctl.server("POST", "/action", {"cmd": "light"}) is None

        # TimeoutError -> error dict with exit_code=6 (MUST NOT return None / drive GUI in-process)
        def _timeout(*a, **kw):
            raise TimeoutError("timed out")
        ctl.urllib.request.urlopen = _timeout
        res = ctl.server("POST", "/action", {"cmd": "light"})
        assert isinstance(res, dict) and res.get("ok") is False and res.get("exit_code") == 6

        def _url_timeout(*a, **kw):
            raise urllib.error.URLError(TimeoutError("read timed out"))
        ctl.urllib.request.urlopen = _url_timeout
        res2 = ctl.server("POST", "/action", {"cmd": "light"})
        assert isinstance(res2, dict) and res2.get("ok") is False and res2.get("exit_code") == 6
    finally:
        ctl.urllib.request.urlopen = orig_urlopen


if __name__ == "__main__":
    fails = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
                print("PASS", name)
            except Exception as e:
                fails += 1
                print("FAIL", name, type(e).__name__, e)
    sys.exit(1 if fails else 0)
