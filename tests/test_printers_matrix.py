"""Topology & capability matrix tests covering multi-AMS, AMS-HT, P3C (7-slot), H3C (9-slot), and agentctl."""
import importlib.machinery
import importlib.util
import json
import pathlib
from PIL import Image

from sim import virtual_printer as vp
from workspace import printers


def _load_agentctl():
    repo = pathlib.Path(__file__).resolve().parent.parent
    loader = importlib.machinery.SourceFileLoader("agentctl_mod", str(repo / "agentctl"))
    spec = importlib.util.spec_from_loader("agentctl_mod", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def test_ams_topology_matrix_parsing():
    """Verify PrinterManager._parse_trays handles every Bambu AMS topology with zero slot collisions."""
    pm = printers.PrinterManager(printers=[printers.default_printer_config()])

    # 1. No AMS (external spool only)
    st_none = vp.VirtualPrinterState(model="P1P", ams_preset="none").build_cloud_status()
    assert pm._parse_trays(st_none) == []

    # 2. Classic 1x 4-slot AMS (A1..A4)
    st_1 = vp.VirtualPrinterState(model="P1S", ams_preset="ams_1").build_cloud_status()
    t1 = pm._parse_trays(st_1)
    assert [t["slot"] for t in t1] == ["A1", "A2", "A3", "A4"]
    assert all(t["ams_type"] == "ams" for t in t1)

    # 3. 2x 4-slot AMS (A1..A4, B1..B4)
    st_2 = vp.VirtualPrinterState(model="X1C", ams_preset="ams_2").build_cloud_status()
    t2 = pm._parse_trays(st_2)
    assert [t["slot"] for t in t2] == ["A1", "A2", "A3", "A4", "B1", "B2", "B3", "B4"]

    # 4. 4x 4-slot AMS (16-slot capacity, D4 empty -> 15 unique slots A1..D3)
    st_4 = vp.VirtualPrinterState(model="X1C", ams_preset="ams_4").build_cloud_status()
    t4 = pm._parse_trays(st_4)
    slots_4 = [t["slot"] for t in t4]
    assert len(slots_4) == 15 and len(set(slots_4)) == 15
    assert slots_4[0] == "A1" and slots_4[-1] == "D3" and "D4" not in slots_4

    # 5. AMS 2 Pro + 2x AMS-HT (unit_ids 128, 129 -> HT1, HT2, NEVER A513!)
    st_ht = vp.VirtualPrinterState(model="H2C", ams_preset="ams_2pro_ht").build_cloud_status()
    tht = pm._parse_trays(st_ht)
    assert [t["slot"] for t in tht] == ["A1", "A2", "A3", "A4", "HT1", "HT2"]
    assert tht[4]["ams_type"] == "ams_ht" and tht[4]["unit_id"] == 128
    assert tht[5]["ams_type"] == "ams_ht" and tht[5]["unit_id"] == 129

    # 6. P3C 7-slot AMS 3P (unit_id=33, info=7 -> A1..A7, in_hotend via nozzle_rack snow)
    st_p3c = vp.VirtualPrinterState(model="P3C", ams_preset="ams_3p").build_cloud_status()
    tp3 = pm._parse_trays(st_p3c)
    assert [t["slot"] for t in tp3] == ["A1", "A2", "A3", "A4", "A5", "A6", "A7"]
    assert all(t["ams_type"] == "ams_3p" and t["unit_id"] == 33 and t["in_hotend"] is True for t in tp3)

    # 7. H3C 9-slot AMS 3H (unit_id=32, info=6 -> A1..A9, in_hotend via tray state == 27)
    st_h3c = vp.VirtualPrinterState(model="H3C", ams_preset="ams_3h").build_cloud_status()
    th3 = pm._parse_trays(st_h3c)
    assert [t["slot"] for t in th3] == ["A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9"]
    assert all(t["ams_type"] == "ams_3h" and t["unit_id"] == 32 and t["in_hotend"] is True for t in th3)

    # 8. Mixed H3C 9-slot AMS 3H + AMS-HT -> A1..A9 + HT1 with zero collisions
    st_mix = vp.VirtualPrinterState(model="H3C", ams_preset="mixed_h3c_ht").build_cloud_status()
    tmix = pm._parse_trays(st_mix)
    assert [t["slot"] for t in tmix] == ["A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9", "HT1"]


def test_slot_normalization_and_gateway_indices():
    """normalize_bsgui_slot and slot_to_gateway_index support A1..A9, B1..D4, HT1..HT8, and Ext."""
    assert printers.normalize_bsgui_slot("ext") == "Ext"
    assert printers.normalize_bsgui_slot("a9") == "A9"
    assert printers.normalize_bsgui_slot("d4") == "D4"
    assert printers.normalize_bsgui_slot("ht2") == "HT2"

    assert printers.slot_to_gateway_index("A1") == 0
    assert printers.slot_to_gateway_index("A9") == 8
    assert printers.slot_to_gateway_index("B1") == 4
    assert printers.slot_to_gateway_index("D4") == 15
    assert printers.slot_to_gateway_index("HT1") == 128
    assert printers.slot_to_gateway_index("HT8") == 135
    assert printers.slot_to_gateway_index("Ext") == 254

    for bad in ("", "E1", "B5", "HT9", "Z0", "A0"):
        try:
            printers.normalize_bsgui_slot(bad)
            raise AssertionError(f"expected ValueError for {bad!r}")
        except ValueError:
            pass


def test_printer_model_capabilities_in_load_printers(tmp_path):
    """load_printers derives accurate bed size, nozzle count, and thermal limits per Bambu model."""
    cfg = tmp_path / "printers.json"
    cfg.write_text(json.dumps({"printers": [
        {"id": "mini", "name": "Mini", "model": "A1 mini"},
        {"id": "p3c", "name": "My P3C", "model": "N11"},
        {"id": "h3c", "name": "My H3C", "model": "N10"},
    ]}), encoding="utf-8")
    loaded = {p["id"]: p for p in printers.load_printers(str(cfg))}
    assert loaded["mini"]["bed_mm"] == [180.0, 180.0] and loaded["mini"]["capabilities"]["max_bed_temp_c"] == 80
    assert loaded["p3c"]["bed_mm"] == [256.0, 256.0]
    assert loaded["p3c"]["capabilities"]["nozzle_count"] == 7
    assert loaded["p3c"]["capabilities"]["chamber_heater"] is False
    assert loaded["h3c"]["bed_mm"] == [330.0, 320.0]
    assert loaded["h3c"]["capabilities"]["nozzle_count"] == 9
    assert loaded["h3c"]["capabilities"]["max_nozzle_temp_c"] == 350
    assert loaded["h3c"]["capabilities"]["chamber_heater"] is True


def test_studio_capability_matrix_and_multicam_urls():
    """Verify full Bambu Studio capability matrix flags and multi-camera URL generation."""
    p1s = printers.printer_capabilities_for_model("P1S")
    x1c = printers.printer_capabilities_for_model("X1C")
    x1e = printers.printer_capabilities_for_model("X1E")
    a1m = printers.printer_capabilities_for_model("A1 mini")
    h2d = printers.printer_capabilities_for_model("H2D")
    p3c = printers.printer_capabilities_for_model("P3C")
    h3c = printers.printer_capabilities_for_model("H3C")

    assert p1s["bed_leveling_mode"] == 1 and p1s["flow_calibration"] is False and p1s["cameras"] == ["liveview"]
    assert x1c["first_layer_inspect"] is True and x1c["ai_monitoring"] is True
    assert x1e["chamber_heater"] is True and x1e["chamber_temp_max_c"] == 60
    assert a1m["motor_noise_cali"] is True and a1m["timelapse_slow_down"] is True
    assert h2d["bed_leveling_mode"] == 2 and h2d["auto_flow_calibration"] is True
    assert h2d["nozzle_offset_calibration"] is True and h2d["high_tempbed_calibration"] is True
    assert h2d["cameras"] == ["liveview", "nozzle", "birdseye"]
    assert p3c["bed_leveling_mode"] == 2 and p3c["nozzle_offset_calibration"] is True
    assert p3c["chamber_heater"] is False and p3c["cameras"] == ["liveview", "nozzle"]
    assert h3c["bed_leveling_mode"] == 2 and h3c["multi_diameter_calibration"] is True
    assert h3c["chamber_heater"] is True and h3c["chamber_temp_max_c"] == 65
    assert h3c["cameras"] == ["liveview", "nozzle", "birdseye"]

    pm = printers.PrinterManager(printers=[printers.default_printer_config()])
    pr = {"gateway_url": "http://127.0.0.1:8910", "printer_num": 1}
    assert pm.camera_stream_url(pr) == "http://127.0.0.1:8910/api/v1/printers/1/camera/stream"
    assert pm.camera_stream_url(pr, cam="nozzle") == "http://127.0.0.1:8910/api/v1/printers/1/camera/stream?cam=nozzle"
    assert pm.camera_stream_url(pr, cam="../bad") == "http://127.0.0.1:8910/api/v1/printers/1/camera/stream"


def test_agentctl_ams_get_and_redacted_fixture(tmp_path, monkeypatch):
    """agentctl ams_get resolves 9-slot H3C + HT slots, and capture_fixture redacts personal metadata."""
    ctl = _load_agentctl()
    st_mix = vp.VirtualPrinterState(model="H3C", ams_preset="mixed_h3c_ht").build_cloud_status()
    st_mix["serial"] = "33000REAL999999"
    st_mix["ip"] = "192.168.1.42"
    st_mix["subtask_name"] = "secret_client_part.gcode"

    a9 = ctl.ams_get(st_mix, "A9")
    ht1 = ctl.ams_get(st_mix, "HT1")
    assert a9["slot"] == "A9" and a9["exists"] is True and a9["unit_id"] == 32
    assert ht1["slot"] == "HT1" and ht1["exists"] is True and ht1["unit_id"] == 128

    monkeypatch.setattr(ctl, "status", lambda: st_mix)
    src_img = tmp_path / "raw.png"
    Image.new("RGB", (640, 400), (240, 240, 240)).save(src_img)
    out_dir = tmp_path / "fixture"
    res = ctl.capture_fixture(str(out_dir), redact=True, image_path=str(src_img))
    assert res["ok"] is True
    saved_st = json.loads((out_dir / "status.json").read_text())
    assert saved_st["serial"] == "<REDACTED>"
    assert saved_st["ip"] == "<REDACTED>"
    assert saved_st["subtask_name"] == "sample_job.gcode"
    assert saved_st["ams"][0]["tray"][0]["tag_uid"] == "REDACTED"
    saved_im = Image.open(out_dir / "screen.png")
    # Top title bar masked dark
    assert saved_im.getpixel((100, 10)) == (28, 28, 30)
