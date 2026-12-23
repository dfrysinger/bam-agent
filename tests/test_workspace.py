"""Unit and live-server integration tests for workspace (filaments, assembly, HTTP+SSE bridge)."""
import json
import os
import struct
import sys
import threading
import time
import urllib.request
import zipfile
from http.server import ThreadingHTTPServer

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from workspace import assembly, filaments, server as ws_server


def _make_cube_3mf(path):
    """Build a valid Bambu Production-Extension .3mf with 2 named parts and 2 filament colours."""
    root_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"'
        ' xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">'
        '<resources>'
        '<object id="101" type="model"><components>'
        '<component p:path="/3D/Objects/object_1.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>'
        '</components></object>'
        '<object id="102" type="model"><components>'
        '<component p:path="/3D/Objects/object_2.model" objectid="2" transform="1 0 0 0 1 0 0 0 1 20 0 0"/>'
        '</components></object>'
        '</resources>'
        '<build>'
        '<item objectid="101" transform="1 0 0 0 1 0 0 0 1 10 10 0"/>'
        '<item objectid="102" transform="1 0 0 0 1 0 0 0 1 10 10 0"/>'
        '</build></model>'
    )
    obj_xml = (
        '<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources>'
        '<object id="%d" type="model"><mesh>'
        '<vertices>'
        '<vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="10" y="10" z="0"/><vertex x="0" y="10" z="0"/>'
        '<vertex x="0" y="0" z="10"/><vertex x="10" y="0" z="10"/><vertex x="10" y="10" z="10"/><vertex x="0" y="10" z="10"/>'
        '</vertices>'
        '<triangles>'
        '<triangle v1="0" v2="1" v3="2"/><triangle v1="0" v2="2" v3="3"/>'
        '<triangle v1="4" v2="6" v3="5"/><triangle v1="4" v2="7" v3="6"/>'
        '</triangles></mesh></object></resources></model>'
    )
    ms_xml = (
        '<config>'
        '<object id="101"><metadata key="name" value="Base Body"/><metadata key="extruder" value="1"/>'
        '<part id="1" subtype="normal_part"><metadata key="name" value="Base Body"/><metadata key="extruder" value="1"/></part>'
        '</object>'
        '<object id="102"><metadata key="name" value="Accent Cap"/><metadata key="extruder" value="2"/>'
        '<part id="2" subtype="normal_part"><metadata key="name" value="Accent Cap"/><metadata key="extruder" value="2"/></part>'
        '</object>'
        '</config>'
    )
    cfg = {
        "filament_colour": ["#161616", "#00B1B7"],
        "filament_type": ["PLA", "PLA"],
        "filament_settings_id": ["Bambu PLA Matte", "Bambu PLA Silk"],
    }
    gcode = (
        "; HEADER_BLOCK_START\n; total layer number: 2\n; max_z_height: 0.40\n; HEADER_BLOCK_END\n"
        "M83\n; CHANGE_LAYER\n; Z_HEIGHT: 0.20\n; LAYER_HEIGHT: 0.20\n"
        "; FEATURE:Outer wall\n; LINE_WIDTH:0.42\n"
        "G1 X10 Y10 F12000\nG1 X20 Y10 E0.4 F3000\nG1 X20 Y20 E0.4 F3000\nG1 X10 Y20 E0.4 F3000\nG1 X10 Y10 E0.4 F3000\n"
        "; CHANGE_LAYER\n; Z_HEIGHT: 0.40\n; LAYER_HEIGHT: 0.20\n"
        "; FEATURE:Outer wall\n"
        "G1 X10 Y10 F12000\nG1 X20 Y10 E0.4 F3000\nG1 X20 Y20 E0.4 F3000\nG1 X10 Y20 E0.4 F3000\nG1 X10 Y10 E0.4 F3000\n"
    )
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("3D/3dmodel.model", root_xml)
        z.writestr("3D/Objects/object_1.model", obj_xml % 1)
        z.writestr("3D/Objects/object_2.model", obj_xml % 2)
        z.writestr("Metadata/model_settings.config", ms_xml)
        z.writestr("Metadata/project_settings.config", json.dumps(cfg))
        z.writestr("Metadata/plate_1.gcode", gcode)
    return str(path)


def test_filament_catalog_spools_and_ams(tmp_path):
    # Shared catalog + manual override priority
    cat_dir = tmp_path / "catalog"
    cat_dir.mkdir()
    (cat_dir / "merged.json").write_text(json.dumps({
        "records": [
            {"brand": "SUNLU", "material": "PLA", "filament": "PLA Matte", "color": "Bone White", "color_hex": "#FFFFFF"},
            {"brand": "SUNLU", "material": "PLA", "filament": "PLA Silk", "color": "Gold", "color_hex": "#D4AF37"},
        ]
    }))
    (cat_dir / "manual_overrides.json").write_text(json.dumps({
        "records": [
            {"brand": "SUNLU", "material": "PLA", "color": "Bone White", "color_hex": "#EEE7D4", "priority": 100}
        ]
    }))
    cat = filaments.load_catalog(extra_dirs=[str(cat_dir)])
    bw = [r for r in cat["records"] if r["brand"] == "SUNLU" and r["material"] == "PLA"
          and r["filament"] == "PLA Matte" and r["color"] == "Bone White"][0]
    assert bw["color_hex"] == "#EEE7D4"
    assert bw["finish"] == "matte"
    gold = [r for r in cat["records"] if r["brand"] == "SUNLU" and r["material"] == "PLA" and r["filament"] == "PLA Silk" and r["color"] == "Gold"][0]
    assert gold["finish"] == "silk"

    # Personal spool save/load roundtrip
    sp_path = str(tmp_path / "my-spools.json")
    filaments.save_my_spools([{"brand": "SUNLU", "material": "PLA", "filament": "PLA Matte",
                               "color": "Terracotta", "color_hex": "b15533"}], path=sp_path)
    loaded = filaments.load_my_spools(path=sp_path)
    assert len(loaded) == 1 and loaded[0]["color_hex"] == "#B15533" and loaded[0]["finish"] == "matte"

    # Live AMS spool reader
    cs_path = tmp_path / "cloud-status.json"
    cs_path.write_text(json.dumps({
        "connected": True,
        "print": {"ams": {"ams": [{"id": "0", "tray": [
            {"id": "0", "tray_type": "PLA", "tray_color": "00B1B7FF", "tray_sub_brands": "PLA Basic", "remain": 80}
        ]}]}}
    }))
    ams = filaments.load_ams_spools(status_path=str(cs_path))
    assert len(ams) == 1 and ams[0]["ams_slot"] == "A1" and ams[0]["color_hex"] == "#00B1B7"


def test_assembly_3mf_stl_and_recolor_export(tmp_path):
    f3mf = _make_cube_3mf(tmp_path / "demo.3mf")
    asm = assembly.load(f3mf)
    assert asm["format"] == "3mf" and len(asm["parts"]) == 2
    p0, p1 = asm["parts"]
    assert p0["name"] == "Base Body" and p0["color_hex"] == "#161616" and p0["finish"] == "matte"
    assert p1["name"] == "Accent Cap" and p1["color_hex"] == "#00B1B7" and p1["finish"] == "silk"
    # Verify component + build transform applied (p1 translated +20 on X)
    assert p1["bbox"][0] == 30.0 and p1["bbox"][3] == 40.0
    # Verify binary buffer header
    nv, ni = struct.unpack_from("<II", asm["buffers"][p0["id"]], 0)
    assert nv == 8 and ni == 12

    # Recolor export -> verify new 3MF has updated filament_colour and extruder slots
    out_3mf = str(tmp_path / "recolored.3mf")
    res = assembly.export_recolored_3mf(f3mf, {
        p0["id"]: {"hex": "#B15533"},
        p1["id"]: {"hex": "#FEC600"},
    }, out_3mf)
    assert res["ok"] is True and res["filament_colours"] == ["#B15533", "#FEC600"]
    reloaded = assembly.load(out_3mf)
    assert reloaded["parts"][0]["color_hex"] == "#B15533"
    assert reloaded["parts"][1]["color_hex"] == "#FEC600"

    # Binary STL directory loading
    stl_dir = tmp_path / "stls"
    stl_dir.mkdir()
    bin_stl = b"\x00" * 80 + struct.pack("<I", 1) + struct.pack("<12fH", 0, 0, 1, 0, 0, 0, 5, 0, 0, 0, 5, 0, 0)
    (stl_dir / "widget.stl").write_bytes(bin_stl)
    sasm = assembly.load(str(stl_dir))
    assert sasm["format"] == "stl" and len(sasm["parts"]) == 1 and sasm["parts"][0]["name"] == "widget"

    # Generic assembled-in-use 3MF writer roundtrip
    gen_3mf = str(tmp_path / "assembled.3mf")
    wres = assembly.write_assembly_3mf([
        {"name": "Base", "vertices": [(0, 0, 0), (10, 0, 0), (10, 10, 0), (0, 10, 0)],
         "triangles": [(0, 1, 2), (0, 2, 3)], "color_hex": "#161616", "finish": "matte"},
        {"name": "Accent", "vertices": [(2, 2, 5), (8, 2, 5), (8, 8, 5)],
         "triangles": [(0, 1, 2)], "color_hex": "#00B1B7", "finish": "silk"},
        {"name": "M3 Bolt", "vertices": [(0, 0, 1), (1, 0, 1), (1, 1, 1)],
         "triangles": [(0, 1, 2)], "color_hex": "#C9CCD2", "finish": "metal", "printed": False},
    ], gen_3mf, title="Test Assembly")
    assert wres["ok"] is True and wres["parts"] == 3
    gasm = assembly.load(gen_3mf)
    assert [p["name"] for p in gasm["parts"]] == ["Base", "Accent", "M3 Bolt"]
    assert [p["printed"] for p in gasm["parts"]] == [True, True, False]
    assert gasm["parts"][0]["finish"] == "matte" and gasm["parts"][1]["finish"] == "silk"


def test_workspace_http_and_sse_live_capture(tmp_path):
    f3mf = _make_cube_3mf(tmp_path / "hybrid.3mf")
    ws_server.HUB = ws_server.WorkspaceHub()
    srv = ThreadingHTTPServer(("127.0.0.1", 0), ws_server.Handler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        base = "http://127.0.0.1:%d" % port

        def post(path, obj):
            req = urllib.request.Request(base + path, data=json.dumps(obj).encode(),
                                         method="POST", headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=10) as r:
                return json.loads(r.read())

        def get_json(path):
            with urllib.request.urlopen(base + path, timeout=10) as r:
                return json.loads(r.read())

        # 1. Open hybrid 3MF (has BOTH assembly meshes AND sliced gcode!)
        opened = post("/api/open", {"file": f3mf, "mode": "slice"})
        assert opened["ok"] is True
        assert opened["state"]["has_slice"] is True and opened["state"]["has_assembly"] is True

        # 1b. Binary 3D slice toolpaths endpoint matches header + packed segment arrays
        import struct
        raw_3d = urllib.request.urlopen(base + "/api/slice/3d", timeout=10).read()
        hdr_len = struct.unpack_from("<I", raw_3d, 0)[0]
        hdr_3d = json.loads(raw_3d[4:4 + hdr_len].decode("utf-8"))
        seg_n = hdr_3d["seg_total"]
        seam_n = hdr_3d["seam_total"]
        assert seg_n > 0 and len(hdr_3d["layers"]) == 2
        coord_b = 8 if hdr_3d.get("coords_fmt") == "i16_001" else 16
        assert len(raw_3d) == 4 + hdr_len + seg_n * (coord_b + 4 + 4 + 4) + seam_n * 16
        assert "temp_range" in hdr_3d and "fan_range" in hdr_3d and "height_range" in hdr_3d

        # 1c. Per-layer G-code stepping endpoint aligns seg counter with layer segment count
        gc1 = get_json("/api/slice/layer/1/gcode")
        assert gc1["layer"] == 1 and gc1["seg_count"] == hdr_3d["layers"][0]["count"]
        assert any(row["kind"] == "extrude" for row in gc1["lines"])

        # 2. Headless fallback /api/see when no browser connected in slice mode
        out_png = str(tmp_path / "fallback.png")
        seen = post("/api/see", {"out_path": out_png})
        assert seen["ok"] is True and seen["source"] == "headless-fallback"
        assert os.path.isfile(out_png) and open(out_png, "rb").read(8) == b"\x89PNG\r\n\x1a\n"

        # 3. Simulated browser connected over SSE responds to capture_request!
        fake_browser_png = b"\x89PNG\r\n\x1a\nLIVEBROWSER"
        sse_ready = threading.Event()

        def fake_browser():
            with urllib.request.urlopen(base + "/api/events", timeout=10) as resp:
                event_name = ""
                for raw in resp:
                    line = raw.decode("utf-8", "replace").strip()
                    if line.startswith("event:"):
                        event_name = line.split(":", 1)[1].strip()
                    elif line.startswith("data:"):
                        sse_ready.set()
                        if event_name == "capture_request":
                            cid = json.loads(line.split(":", 1)[1])["id"]
                            req = urllib.request.Request(
                                base + "/api/snapshot?id=" + cid,
                                data=fake_browser_png, method="POST",
                                headers={"Content-Type": "image/png", "X-Capture-Id": cid},
                            )
                            urllib.request.urlopen(req, timeout=5).read()
                            return

        bt = threading.Thread(target=fake_browser, daemon=True)
        bt.start()
        assert sse_ready.wait(timeout=4.0)
        time.sleep(0.05)

        live_png = str(tmp_path / "live.png")
        live = post("/api/see", {"out_path": live_png, "timeout_s": 4.0})
        assert live["ok"] is True and live["source"] == "browser-live-canvas"
        assert open(live_png, "rb").read() == fake_browser_png

        # 4. Pins (with title/side/part_name) + palette update + /api/upload + static assets
        pin_r = post("/api/pins", {
            "author": "human", "mode": "assembly", "part_id": "p1", "part_name": "base_slot_borders",
            "side": "Right side", "title": "Right side of base slot borders",
            "x": 15.0, "y": 15.0, "z": 5.0, "note": "Check clearance",
        })
        assert pin_r["pin"]["id"] == "P1"
        assert pin_r["pin"]["title"] == "Right side of base slot borders"
        assert pin_r["pin"]["side"] == "Right side"
        upd_r = post("/api/pins/P1", {"title": "Updated pin title", "note": "Need 0.3mm gap"})
        assert upd_r["ok"] is True and upd_r["pin"]["note"] == "Need 0.3mm gap"
        asm_meta = get_json("/api/assembly/meta")
        pid0 = asm_meta["parts"][0]["id"]
        st_r = post("/api/state", {"mode": "assembly", "palette": {pid0: {"hex": "#FF6A13", "finish": "gloss", "color_name": "Orange", "type_label": "PLA Basic"}}})
        assert st_r["state"]["palette"][pid0]["hex"] == "#FF6A13"
        assert st_r["state"]["palette"][pid0]["color_name"] == "Orange"

        # Upload dropped 3MF bytes via /api/upload
        up_req = urllib.request.Request(
            base + "/api/upload",
            data=open(f3mf, "rb").read(),
            method="POST",
            headers={"Content-Type": "application/octet-stream", "X-Filename": "dropped_test.3mf"},
        )
        with urllib.request.urlopen(up_req, timeout=10) as ur:
            up_res = json.loads(ur.read())
        assert up_res["ok"] is True and up_res["state"]["file"].endswith("dropped_test.3mf")

        # 5. Two-World + Multi-Plate: load Assembly world + append a second Print Plate without losing Assembly!
        asm_only = str(tmp_path / "assembled.3mf")
        assembly.write_assembly_3mf([
            {"name": "Body", "vertices": [(0, 0, 0), (10, 0, 0), (10, 10, 0)], "triangles": [(0, 1, 2)], "color_hex": "#222222"},
        ], asm_only, title="Assembled")
        r_asm = post("/api/open", {"file": asm_only, "world": "assembly"})
        assert r_asm["state"]["world"] == "assembly" and r_asm["state"]["has_assembly_world"] is True
        assert r_asm["state"]["has_print_world"] is True  # Print plates preserved!

        r_pl2 = post("/api/open", {"file": f3mf, "world": "print", "append_plate": True})
        assert r_pl2["state"]["world"] == "print" and len(r_pl2["state"]["plates"]) == 2
        assert r_pl2["state"]["has_assembly_world"] is True  # Assembly world preserved!
        pmeta = get_json("/api/print/meta")
        assert pmeta["plate_id"] == r_pl2["state"]["active_plate_id"]
        first_pid = r_pl2["state"]["plates"][0]["id"]
        r_sel = post("/api/plates/select", {"plate_id": first_pid})
        assert r_sel["state"]["active_plate_id"] == first_pid

        # 6. Agent viewport director (/api/focus) routes to world/layer/move and stamps monotonic focus.seq
        r_f1 = post("/api/focus", {"layer": 2, "seg": 3, "gcode_open": True, "note": "Look at move 3"})
        assert r_f1["ok"] is True and r_f1["state"]["world"] == "print"
        assert r_f1["state"]["layer"] == 2 and r_f1["state"]["seg_in_layer"] == 3
        assert r_f1["state"]["gcode_open"] is True and r_f1["state"]["focus"]["seq"] == 1
        r_f2 = post("/api/focus", {"part_name": "Body", "note": "Check Body"})
        assert r_f2["state"]["world"] == "assembly" and r_f2["state"]["focus"]["seq"] == 2

        html = urllib.request.urlopen(base + "/", timeout=5).read().decode()
        assert "bam-agent Workspace" in html

        # 7. HTTP/1.1 keep-alive regression: POST with body to a route that doesn't read JSON (e.g. 404 or /wake)
        #    must drain unread bytes so the next GET on the same keep-alive socket returns 200 (never 501 '{}GET')!
        import http.client
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            conn.request("POST", "/api/nonexistent-keepalive-probe", body=b"{}", headers={"Content-Type": "application/json"})
            r1 = conn.getresponse()
            r1.read()
            assert r1.status == 404
            conn.request("GET", "/api/state")
            r2 = conn.getresponse()
            r2.read()
            assert r2.status == 200, f"Keep-alive poisoned after POST: HTTP {r2.status}"
        finally:
            conn.close()
    finally:
        srv.shutdown()
        srv.server_close()


def test_paint_color_decoding_and_pcol_packing(tmp_path):
    """Verify Bambu/PrusaSlicer paint_color bit-tree decoding (leaf, extended >2, subdivided) and PCOL tail packing."""
    import struct
    import zipfile

    # Leaf tokens: 4=ext1, 8=ext2, 0C=ext3, EC=ext17, 0FC=ext18, 5FC=ext23
    assert assembly._decode_paint_color("4") == 1
    assert assembly._decode_paint_color("8") == 2
    assert assembly._decode_paint_color("0C") == 3
    assert assembly._decode_paint_color("EC") == 17
    assert assembly._decode_paint_color("0FC") == 18
    assert assembly._decode_paint_color("5FC") == 23
    # Subdivided triangle (split_type=3, 4 children: three ext19 ('1FC') + one ext10 ('7C') -> dominant 19)
    assert assembly._decode_paint_color("7C1FC1FC1FC3") == 19
    # Unpainted / empty
    assert assembly._decode_paint_color("") == 0
    assert assembly._decode_paint_color("0") == 0

    # End-to-end 3MF load with per-triangle paint_color -> PCOL tail
    p3mf = tmp_path / "painted_test.3mf"
    model_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">'
        '<resources><object id="1" type="model"><mesh>'
        '<vertices>'
        '<vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/>'
        '<vertex x="10" y="10" z="0"/><vertex x="0" y="10" z="0"/>'
        '</vertices>'
        '<triangles>'
        '<triangle v1="0" v2="1" v3="2" paint_color="4"/>'
        '<triangle v1="0" v2="2" v3="3" paint_color="0FC"/>'
        '</triangles></mesh></object></resources>'
        '<build><item objectid="1"/></build></model>'
    )
    cols = ["#112233"] + ["#445566"] * 16 + ["#FF00AA"]
    cfg = json.dumps({"filament_colour": cols, "filament_type": ["PLA"] * len(cols)})
    with zipfile.ZipFile(p3mf, "w") as z:
        z.writestr("3D/3dmodel.model", model_xml)
        z.writestr("Metadata/project_settings.config", cfg)

    asm = assembly.load(str(p3mf))
    assert len(asm["parts"]) == 1
    part = asm["parts"][0]
    assert part["has_vertex_colors"] is True
    assert set(part["paint_colors"]) == {"#112233", "#FF00AA"}
    buf = asm["buffers"][part["id"]]
    nv, ni = struct.unpack_from("<II", buf, 0)
    off = 8 + nv * 12 + ni * 4
    assert buf[off:off + 4] == b"PCOL"
    n_col_tris = struct.unpack_from("<I", buf, off + 4)[0]
    assert n_col_tris == 2
    rgb = buf[off + 8:off + 8 + 6]
    assert rgb == bytes([0x11, 0x22, 0x33, 0xFF, 0x00, 0xAA])


def test_stable_plate_ids_and_cache_keys(tmp_path):
    """Stable pl_<hex> IDs never shift or collide across deletions, restarts, pins, AMS picks, or cache keys."""
    f1 = str(tmp_path / "plate_a.3mf")
    f2 = str(tmp_path / "plate_b.3mf")
    assembly.write_assembly_3mf([
        {"name": "A", "vertices": [(0, 0, 0), (10, 0, 0), (10, 10, 0)], "triangles": [(0, 1, 2)], "color_hex": "#111111"},
    ], f1, title="Plate A")
    assembly.write_assembly_3mf([
        {"name": "B", "vertices": [(0, 0, 0), (20, 0, 0), (20, 20, 0)], "triangles": [(0, 1, 2)], "color_hex": "#222222"},
    ], f2, title="Plate B")

    sess_path = str(tmp_path / "session.json")
    hub1 = ws_server.WorkspaceHub(persist_path=sess_path)
    st1 = hub1.open_file(f1, world="print")
    pid_a = st1["active_plate_id"]
    st2 = hub1.open_file(f2, world="print", append_plate=True)
    pid_b = st2["active_plate_id"]

    assert ws_server.WorkspaceHub._is_stable_plate_id(pid_a), pid_a
    assert ws_server.WorkspaceHub._is_stable_plate_id(pid_b), pid_b
    assert pid_a != pid_b
    assert st2["print_sig"].startswith(f"{pid_b}:p1:"), st2["print_sig"]
    pl_b_pub = next(p for p in st2["plates"] if p["id"] == pid_b)
    assert pl_b_pub["thumb_sig"].startswith(f"iso3d_v2:{pid_b}:p1:"), pl_b_pub["thumb_sig"]

    # Attach pin + manual AMS pick to Plate B, delete Plate A, save & restart into a brand new hub
    hub1.add_pin({"mode": "print", "plate_id": pid_b, "point": [1.0, 2.0, 3.0], "title": "On B"})
    hub1._manual_ams_picks[pid_a] = {"1": "A1"}
    hub1._manual_ams_picks[pid_b] = {"1": "A3"}
    hub1.remove_plate(pid_a)
    assert pid_a not in hub1._manual_ams_picks
    hub1.save_session(strict=True)

    hub2 = ws_server.WorkspaceHub(persist_path=sess_path)
    assert hub2.restore_session() is True
    st_restored = hub2.snapshot_state()
    assert len(st_restored["plates"]) == 1
    assert st_restored["plates"][0]["id"] == pid_b
    assert st_restored["active_plate_id"] == pid_b
    assert st_restored["pins"][0]["plate_id"] == pid_b
    assert hub2._manual_ams_picks.get(pid_b) == {"1": "A3"}

    # Re-opening Plate A gives it its own stable ID (never colliding with pid_b)
    st_reopen = hub2.open_file(f1, world="print", append_plate=True)
    assert st_reopen["active_plate_id"] == pid_a

    # Legacy numeric pl_20 session migrates cleanly to stable IDs and remaps pins + AMS picks
    legacy_path = str(tmp_path / "legacy_session.json")
    with open(legacy_path, "w", encoding="utf-8") as lf:
        json.dump({
            "plates": [{"id": "pl_20", "file": f2, "plate_num": 1}],
            "active_plate_file": f2,
            "active_plate_num": 1,
            "world": "print",
            "pins": [{"id": "P1", "mode": "print", "plate_id": "pl_20", "point": [0, 0, 0], "title": "Legacy"}],
            "manual_ams_picks": {"pl_20": {"1": "A4"}},
        }, lf)
    hub3 = ws_server.WorkspaceHub(persist_path=legacy_path)
    assert hub3.restore_session() is True
    st3 = hub3.snapshot_state()
    assert st3["active_plate_id"] == pid_b
    assert st3["pins"][0]["plate_id"] == pid_b
    assert hub3._manual_ams_picks.get(pid_b) == {"1": "A4"}


def test_video_recording_auto_recovery(tmp_path):
    """VideoRecorderManager auto-recovers in-progress .ring frames/telemetry and orphaned .stage renders across restarts."""
    from workspace import video_recorder

    class StubPM:
        def __init__(self):
            self.printers = [{"id": "p1s-rec", "name": "P1S", "builtin_video_mode": "hifps"}]
            self.state = "RUNNING"
            self.subtask = "Plate 1_Test"
            self.layer = 5
            self.snap_seq = 0

        def get(self, pid):
            return self.printers[0]

        def get_status(self, pr, include_plug=False):
            return {
                "connected": True,
                "state": self.state,
                "subtask_name": self.subtask,
                "layer_num": self.layer,
                "total_layers": 50,
                "progress": 20.0,
                "temperatures": {"nozzle": 220.0, "nozzle_target": 220.0, "bed": 65.0, "bed_target": 65.0},
            }

        def fetch_camera_snapshot(self, pr):
            self.snap_seq += 1
            return b"\xff\xd8\xff\xe0fake-jpeg-frame-bytes\xff\xd9", f"ts_{self.snap_seq}"

    vdir = str(tmp_path / "videos")
    cfg = str(tmp_path / "auto.json")
    pm = StubPM()

    # 1. Start recording 3 frames, simulate crash leaving a 0-byte frame + .tmp file + index gap
    vr1 = video_recorder.VideoRecorderManager(pm, videos_dir=vdir, config_path=cfg)
    vr1.ffmpeg = None  # Keep unit test fast & hermetic (tests history + telemetry staging without spawning ffmpeg)
    vr1.set_mode("p1s-rec", "hifps")
    for _ in range(3):
        vr1.tick_printer(pm.printers[0])
    assert vr1.get_status("p1s-rec")["frame_count"] == 3
    rdir = vr1._ring_dir("p1s-rec")
    os.remove(os.path.join(rdir, "f_000001.jpg"))  # gap!
    with open(os.path.join(rdir, "f_000003.jpg"), "wb") as zf:
        zf.write(b"")  # 0-byte truncated crash frame
    with open(os.path.join(rdir, "f_000004.jpg.tmp"), "wb") as tf:
        tf.write(b"partial")

    # 2. Fresh VideoRecorderManager instance (simulated restart mid-print!) recovers contiguous 2 frames & keeps appending
    vr2 = video_recorder.VideoRecorderManager(pm, videos_dir=vdir, config_path=cfg)
    vr2.ffmpeg = None
    st2 = vr2.get_status("p1s-rec")
    assert st2["recording"] is True
    assert st2["frame_count"] == 2
    assert st2["print_name"] == "Plate 1_Test"
    assert os.path.isfile(os.path.join(rdir, "f_000000.jpg"))
    assert os.path.isfile(os.path.join(rdir, "f_000001.jpg"))
    assert not os.path.exists(os.path.join(rdir, "f_000003.jpg"))
    assert not os.path.exists(os.path.join(rdir, "f_000004.jpg.tmp"))

    # Next tick resumes seamlessly at frame index 2 (NOT wiping .ring!)
    pm.layer = 12
    vr2.tick_printer(pm.printers[0])
    assert vr2.get_status("p1s-rec")["frame_count"] == 3
    assert os.path.isfile(os.path.join(rdir, "f_000002.jpg"))

    # 3. Simulate restart right after print finished while server was down -> next tick sees FINISH & saves history!
    vr3 = video_recorder.VideoRecorderManager(pm, videos_dir=vdir, config_path=cfg)
    vr3.ffmpeg = None
    pm.state = "FINISH"
    vr3.tick_printer(pm.printers[0])
    deadline = time.time() + 5.0
    while time.time() < deadline and not vr3.list_history("p1s-rec"):
        time.sleep(0.05)
    hist = vr3.list_history("p1s-rec")
    assert len(hist) == 1
    assert hist[0]["name"] == "Plate 1_Test"
    assert hist[0]["has_telemetry"] is True

    # 4. Orphaned .stage_<clip_id> interrupted mid-render auto-completes on start()
    sdir = os.path.join(vr3._printer_dir("p1s-rec"), ".stage_print_20261222_155500")
    os.makedirs(sdir, exist_ok=True)
    with open(os.path.join(sdir, "telemetry.jsonl"), "w", encoding="utf-8") as tf:
        tf.write('{"f":0,"t":0.0,"l":1}\n{"f":1,"t":5.0,"l":2}\n')
    with open(os.path.join(sdir, "render_job.json"), "w", encoding="utf-8") as jf:
        json.dump({
            "printer_id": "p1s-rec", "printer_name": "P1S", "clip_id": "print_20261222_155500",
            "kind": "print", "want_video": False, "stage_dir": sdir, "name": "Orphaned Render",
            "frame_count": 0, "sample_count": 2, "layer_num": 2, "total_layers": 10, "started_at": time.time() - 30,
        }, jf)
    vr4 = video_recorder.VideoRecorderManager(pm, videos_dir=vdir, config_path=cfg)
    vr4.ffmpeg = None
    vr4.start()
    try:
        deadline = time.time() + 5.0
        while time.time() < deadline and not any(h["clip_id"] == "print_20261222_155500" for h in vr4.list_history("p1s-rec")):
            time.sleep(0.05)
        assert any(h["clip_id"] == "print_20261222_155500" and h["name"] == "Orphaned Render" for h in vr4.list_history("p1s-rec"))
        assert not os.path.exists(sdir)
    finally:
        vr4.stop()


def test_static_path_traversal_and_slice_region_3d(tmp_path):
    """Verify _serve_static blocks path traversal (404) and slice_region_3d_payload returns valid binary patch."""
    import http.client

    f3mf = _make_cube_3mf(tmp_path / "region_and_static.3mf")
    hub = ws_server.WorkspaceHub()
    ws_server.HUB = hub
    srv = ThreadingHTTPServer(("127.0.0.1", 0), ws_server.Handler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        # 1. Path traversal attempts against _serve_static must return 404 (never serve workspace/server.py)
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            for bad_path in ("/../server.py", "/../../workspace/server.py", "/%2e%2e/server.py"):
                conn.request("GET", bad_path)
                resp = conn.getresponse()
                body = resp.read()
                assert resp.status == 404, f"expected 404 for {bad_path}, got {resp.status}"
                assert b"WorkspaceHub" not in body
            conn.request("GET", "/index.html")
            ok_resp = conn.getresponse()
            ok_resp.read()
            assert ok_resp.status == 200

            # Sibling-directory prefix bypass (e.g. web_sibling next to web) must also return 404
            sib_dir = tmp_path / "web_secret"
            sib_dir.mkdir()
            (sib_dir / "leak.txt").write_text("TOP_SECRET", encoding="utf-8")
            fake_web = tmp_path / "web"
            fake_web.mkdir()
            orig_web_dir = ws_server.WEB_DIR
            ws_server.WEB_DIR = str(fake_web)
            try:
                conn.request("GET", "/../web_secret/leak.txt")
                sib_resp = conn.getresponse()
                sib_body = sib_resp.read()
                assert sib_resp.status == 404, f"expected 404 for sibling prefix bypass, got {sib_resp.status}"
                assert b"TOP_SECRET" not in sib_body
            finally:
                ws_server.WEB_DIR = orig_web_dir

            # Invalid / negative / oversized Content-Length must return 400 / 413
            conn.request("POST", "/api/state", body=b"", headers={"Content-Length": "notanint"})
            r_bad = conn.getresponse(); r_bad.read()
            assert r_bad.status == 400, f"expected 400 for non-int Content-Length, got {r_bad.status}"
        finally:
            conn.close()

        conn2 = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            conn2.request("POST", "/api/state", body=b"", headers={"Content-Length": "-5"})
            r_neg = conn2.getresponse(); r_neg.read()
            assert r_neg.status == 400, f"expected 400 for negative Content-Length, got {r_neg.status}"
        finally:
            conn2.close()

        conn3 = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            conn3.request(
                "POST", "/api/state", body=b"",
                headers={"Content-Length": str(ws_server.Handler.MAX_JSON_BODY_BYTES + 1)},
            )
            r_big = conn3.getresponse(); r_big.read()
            assert r_big.status == 413, f"expected 413 for oversized Content-Length, got {r_big.status}"
        finally:
            conn3.close()

        # 2. Direct & HTTP slice_region_3d_payload on a sliced plate returns valid header + packed buffers + 4096B brick mask
        hub.open_file(f3mf, mode="slice")

        def _assert_valid_region_payload(raw, expect_ray_mode):
            assert isinstance(raw, (bytes, bytearray)) and len(raw) > 4 + 4096
            hdr_len = struct.unpack_from("<I", raw, 0)[0]
            assert hdr_len > 0 and (hdr_len & 3) == 0
            hdr = json.loads(raw[4:4 + hdr_len].decode("utf-8"))
            cnt = hdr["count"]
            assert cnt > 0
            assert hdr["has_mask"] is True
            assert hdr["mask_grid"] == [16, 16, 16]
            assert hdr["total_layers"] == 2
            assert hdr["bricks_hit"] > 0 and hdr["bricks_shell"] > 0
            assert hdr["ray_mode"] is expect_ray_mode
            lay_pad = 2 if ((cnt * 2) & 3) else 0
            expected_len = 4 + hdr_len + cnt * (16 + 4 + 4 + 4 + 2) + lay_pad + 4096
            assert len(raw) == expected_len, f"len {len(raw)} != expected {expected_len}"
            mask = raw[-4096:]
            assert any(b != 0 for b in mask), "expected at least one patched brick in 3D mask"
            return hdr

        direct_box = hub.slice_region_3d_payload(0.0, 0.0, 256.0, 256.0, lmin=0, lmax=10)
        _assert_valid_region_payload(direct_box, expect_ray_mode=False)

        direct_ray = hub.slice_region_3d_payload(
            0.0, 0.0, 256.0, 256.0, lmin=0, lmax=10,
            cam_pos=(15.0, 15.0, 30.0), cam_dir=(0.0, 0.0, -1.0),
            cam_right=(1.0, 0.0, 0.0), cam_up=(0.0, 1.0, 0.0),
            fov_deg=45.0, aspect=1.0,
        )
        _assert_valid_region_payload(direct_ray, expect_ray_mode=True)

        http_raw = urllib.request.urlopen(
            f"http://127.0.0.1:{port}/api/slice/region?x0=0&y0=0&x1=256&y1=256&lmin=0&lmax=10",
            timeout=10,
        ).read()
        _assert_valid_region_payload(http_raw, expect_ray_mode=False)
    finally:
        srv.shutdown()
        srv.server_close()


def test_arrange_file_and_orchestrator_lock_decoupling(tmp_path):
    """Prove HUB.lock is decoupled from PrintOrchestrator and slow arrange_file never stalls /api/state."""
    import shutil

    f3mf = _make_cube_3mf(tmp_path / "arrange_lock_test.3mf")
    hub = ws_server.WorkspaceHub()
    assert hub.lock is not hub.orchestrator.lock, "PrintOrchestrator must have its own lock, not share HUB.lock"

    hub.open_file(f3mf, world="print")
    ws_server.HUB = hub
    srv = ThreadingHTTPServer(("127.0.0.1", 0), ws_server.Handler)
    port = srv.server_address[1]
    t_srv = threading.Thread(target=srv.serve_forever, daemon=True)
    t_srv.start()

    entered = threading.Event()
    release = threading.Event()
    orig_arrange = ws_server.gui_slicer.arrange_file

    def _slow_arrange(src_path, out_path, timeout=120):
        entered.set()
        release.wait(timeout=3.0)
        shutil.copy2(src_path, out_path)
        return {"ok": True, "out": out_path}

    ws_server.gui_slicer.arrange_file = _slow_arrange
    edit_res = {}
    edit_err = []

    def _run_edit():
        try:
            edit_res["val"] = hub.plate_edit("consolidate", {"engine": "bambu_cli"})
        except Exception as exc:  # noqa: BLE001
            edit_err.append(exc)

    try:
        t_edit = threading.Thread(target=_run_edit, daemon=True)
        t_edit.start()
        assert entered.wait(timeout=5.0), "mocked arrange_file was not invoked"

        # 1. Direct hub.snapshot_state() must respond immediately (<250 ms)
        t0 = time.monotonic()
        st = hub.snapshot_state()
        dt_snap = time.monotonic() - t0
        assert st.get("active_plate_id"), "snapshot_state missing active_plate_id"
        assert dt_snap < 0.25, f"snapshot_state stalled behind arrange_file ({dt_snap:.3f}s)"

        # 2. HTTP GET /api/state must respond immediately (<250 ms)
        t1 = time.monotonic()
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/state", timeout=2.0) as resp:
            assert resp.status == 200
            http_st = json.loads(resp.read().decode("utf-8"))
        dt_http = time.monotonic() - t1
        assert http_st.get("active_plate_id") == st.get("active_plate_id")
        assert dt_http < 0.25, f"GET /api/state stalled behind arrange_file ({dt_http:.3f}s)"

        release.set()
        t_edit.join(timeout=5.0)
        assert not t_edit.is_alive(), "plate_edit thread did not finish"
        assert not edit_err, f"plate_edit raised: {edit_err[0]}"
        assert edit_res["val"]["ok"] is True
        assert edit_res["val"]["engine"] == "bambu_cli"
        assert edit_res["val"]["can_undo"] is True
    finally:
        release.set()
        ws_server.gui_slicer.arrange_file = orig_arrange
        srv.shutdown()
        srv.server_close()


def test_printer_dashboard_endpoint_returns_valid_urls(tmp_path):
    """Regression guard: GET /api/printers/<id>/dashboard must quote camera URLs without NameError."""
    hub = ws_server.WorkspaceHub()
    orig_get_status = hub.printer_mgr.get_status
    hub.printer_mgr.get_status = lambda pr, include_plug=True: {
        "ok": True, "online": True, "state": "IDLE", "plug": {"state": "ON"},
    }
    ws_server.HUB = hub
    srv = ThreadingHTTPServer(("127.0.0.1", 0), ws_server.Handler)
    port = srv.server_address[1]
    t_srv = threading.Thread(target=srv.serve_forever, daemon=True)
    t_srv.start()
    try:
        pr_id = hub.printer_mgr.list_public()[0]["id"]
        with urllib.request.urlopen(
            f"http://127.0.0.1:{port}/api/printers/{urllib.parse.quote(pr_id, safe='')}/dashboard",
            timeout=5.0,
        ) as resp:
            assert resp.status == 200
            body = json.loads(resp.read().decode("utf-8"))
        assert body["ok"] is True
        assert body["camera"]["snapshot_url"].endswith("/camera/snapshot")
        assert body["camera"]["stream_url"].endswith("/camera/stream")
    finally:
        hub.printer_mgr.get_status = orig_get_status
        srv.shutdown()
        srv.server_close()


def test_state_rev_monotonic_and_plate_view_keys_reset(tmp_path):
    """H1: server_boot_id + monotonically increasing state_rev across mutations, and clean _PLATE_VIEW_KEYS reset."""
    f1 = _make_cube_3mf(tmp_path / "plate_one.3mf")
    f2 = str(tmp_path / "plate_two.3mf")
    assembly.write_assembly_3mf([
        {
            "name": "FreshPart",
            "vertices": [(0, 0, 0), (10, 0, 0), (10, 10, 0), (0, 10, 0), (0, 0, 10), (10, 0, 10), (10, 10, 10), (0, 10, 10)],
            "triangles": [(0, 2, 1), (0, 3, 2), (4, 5, 6), (4, 6, 7), (0, 1, 5), (0, 5, 4), (2, 3, 7), (2, 7, 6)],
            "color_hex": "#3DA5FF",
        },
    ], f2, title="Fresh Plate")

    hub = ws_server.WorkspaceHub()
    st0 = hub.snapshot_state()
    boot_id = st0["server_boot_id"]
    assert isinstance(boot_id, str) and len(boot_id) >= 8
    assert st0["state_rev"] == 0
    revs = [st0["state_rev"]]

    def _assert_advanced(st, label):
        assert st["server_boot_id"] == boot_id, f"{label}: boot_id mutated"
        assert st["state_rev"] > revs[-1], f"{label}: state_rev did not increase ({revs[-1]} -> {st['state_rev']})"
        revs.append(st["state_rev"])

    # 1. Open plate 1 (sliced) and append plate 2 (fresh unsliced)
    st_open1 = hub.open_file(f1, world="print")
    _assert_advanced(st_open1, "open_file plate 1")
    pl1_id = st_open1["active_plate_id"]

    st_open2 = hub.open_file(f2, world="print", append_plate=True)
    _assert_advanced(st_open2, "open_file plate 2")
    pl2_id = st_open2["active_plate_id"]
    assert pl2_id != pl1_id

    # Switch back to plate 1 and mutate ALL _PLATE_VIEW_KEYS
    st_sel1 = hub.select_plate(pl1_id)
    _assert_advanced(st_sel1, "select_plate 1")

    st_upd = hub.update_state({
        "plate_view": "3d_sliced",
        "layer": 1,
        "seg_in_layer": 2,
        "below_mode": "single",
        "color_mode": "speed",
        "show_seams": False,
        "top_2d": True,
        "gcode_open": True,
        "camera_print": {"pos": [120, 90, 140], "target": [0, 5, 0], "fov": 42},
        "viewport_2d": {"bbox": [1, 2, 3, 4]},
        "selection": {"part_id": "p_custom", "finding_id": "F1", "point_mm": [5, 5, 1]},
    }, source="agent")
    _assert_advanced(st_upd, "update_state view keys")

    # Pins add / update / delete advance state_rev
    pin = hub.add_pin({"mode": "print", "plate_id": pl1_id, "x": 1.0, "y": 2.0, "z": 3.0, "title": "P"})
    _assert_advanced(hub.snapshot_state(), "add_pin")
    _, st_pin_upd = hub.update_pin(pin["id"], {"note": "updated"})
    _assert_advanced(st_pin_upd, "update_pin")
    st_pin_del = hub.delete_pin(pin["id"])
    _assert_advanced(st_pin_del, "delete_pin")

    # Rename project advances state_rev
    proj_id = st_sel1["plates"][0]["project_id"]
    st_ren = hub.rename_project(proj_id, "Renamed Project")["state"]
    _assert_advanced(st_ren, "rename_project")

    # Switch to fresh plate 2: EVERY key in _PLATE_VIEW_KEYS must reset cleanly (zero bleed from plate 1!)
    st_sel2 = hub.select_plate(pl2_id)
    _assert_advanced(st_sel2, "select_plate 2")
    assert st_sel2["plate_view"] == "3d_model"
    assert st_sel2["layer"] is None
    assert st_sel2["seg_in_layer"] is None
    assert st_sel2["below_mode"] == "solid"
    assert st_sel2["color_mode"] == "feature"
    assert st_sel2["show_seams"] is True
    assert st_sel2["top_2d"] is False
    assert st_sel2["gcode_open"] is False
    assert st_sel2["camera_print"] == {"pos": None, "target": None, "fov": 38}
    assert st_sel2["viewport_2d"] == {"bbox": None}
    assert st_sel2["selection"] == {"part_id": None, "finding_id": None, "point_mm": None}

    # Plate edit (visibility) on plate 2 advances state_rev
    part_id = hub.print_loaded_mesh["parts"][0]["id"]
    st_edit = hub.plate_edit("visibility", {"plate_id": pl2_id, "part_ids": [part_id], "hidden": True})["state"]
    _assert_advanced(st_edit, "plate_edit visibility")

    # Switching back to plate 1 restores plate 1's saved view state
    st_back1 = hub.select_plate(pl1_id)
    _assert_advanced(st_back1, "select_plate back to 1")
    assert st_back1["layer"] == 1
    assert st_back1["seg_in_layer"] == 2
    assert st_back1["below_mode"] == "single"
    assert st_back1["color_mode"] == "speed"
    assert st_back1["show_seams"] is False
    assert st_back1["top_2d"] is True
    assert st_back1["gcode_open"] is True
    assert st_back1["camera_print"]["pos"] == [120, 90, 140]

    # Close project advances state_rev
    st_close = hub.close_project(proj_id)["state"]
    _assert_advanced(st_close, "close_project")


def test_webkit_video_head_range_and_cache_headers(tmp_path):
    """H5: WebKit/AVFoundation video contract — HEAD 200 (no no-store), Range 206 exact slice, out-of-range 416."""
    import http.client

    videos_dir = tmp_path / "videos"
    pr_id = "p1s-webkit"
    clip_id = "print_20261223_120000"
    clip_dir = videos_dir / pr_id
    clip_dir.mkdir(parents=True)

    # Synthetic 4096-byte MP4 payload with ISO BMFF header + unique byte sequence for slice verification
    header = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isommp41"
    payload = header + bytes((i * 37 + 13) & 0xFF for i in range(4096 - len(header)))
    assert len(payload) == 4096
    (clip_dir / f"{clip_id}.mp4").write_bytes(payload)

    hub = ws_server.WorkspaceHub()
    orig_videos_dir = hub.video_mgr.videos_dir
    hub.video_mgr.videos_dir = str(videos_dir)
    ws_server.HUB = hub
    srv = ThreadingHTTPServer(("127.0.0.1", 0), ws_server.Handler)
    port = srv.server_address[1]
    t_srv = threading.Thread(target=srv.serve_forever, daemon=True)
    t_srv.start()
    url_path = f"/api/videos/{pr_id}/{clip_id}.mp4"
    try:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            # 1. HEAD probe: 200, Accept-Ranges: bytes, exact Content-Length, video/mp4, no no-store
            conn.request("HEAD", url_path)
            r_head = conn.getresponse()
            head_body = r_head.read()
            assert r_head.status == 200, f"HEAD expected 200, got {r_head.status}"
            assert head_body == b""
            assert (r_head.getheader("Accept-Ranges") or "").lower() == "bytes"
            assert int(r_head.getheader("Content-Length") or "-1") == len(payload)
            assert "video/mp4" in (r_head.getheader("Content-Type") or "").lower()
            assert "no-store" not in (r_head.getheader("Cache-Control") or "").lower()

            # 2. Range GET bytes=0-1023: 206, exact Content-Range, exact 1024-byte slice
            conn.request("GET", url_path, headers={"Range": "bytes=0-1023"})
            r_part = conn.getresponse()
            part_body = r_part.read()
            assert r_part.status == 206, f"Range GET expected 206, got {r_part.status}"
            assert r_part.getheader("Content-Range") == f"bytes 0-1023/{len(payload)}"
            assert int(r_part.getheader("Content-Length") or "-1") == 1024
            assert "video/mp4" in (r_part.getheader("Content-Type") or "").lower()
            assert "no-store" not in (r_part.getheader("Cache-Control") or "").lower()
            assert len(part_body) == 1024 and part_body == payload[:1024]

            # 3. Unsatisfiable Range bytes=999999-: 416 with Accept-Ranges: bytes & Content-Range: bytes */<total>
            conn.request("GET", url_path, headers={"Range": "bytes=999999-"})
            r_oos = conn.getresponse()
            r_oos.read()
            assert r_oos.status == 416, f"Out-of-range GET expected 416, got {r_oos.status}"
            assert (r_oos.getheader("Accept-Ranges") or "").lower() == "bytes"
            assert r_oos.getheader("Content-Range") == f"bytes */{len(payload)}"
        finally:
            conn.close()
    finally:
        hub.video_mgr.videos_dir = orig_videos_dir
        srv.shutdown()
        srv.server_close()


def test_s3d_schema_version_and_interior_features_ssot(tmp_path):
    """H2: S3D_SCHEMA_VERSION drives disk cache path and interior_features is emitted in slice_meta & slice_3d_payload."""
    import hashlib
    from workspace import slice_stream

    # 1. _s3d_disk_cache_path must hash S3D_SCHEMA_VERSION (invalidating pre-H2 s3d_v5_i16 cache files)
    assert slice_stream.S3D_SCHEMA_VERSION == "s3d_v5_i16_v3"
    cache_dir = str(tmp_path / "cache")
    file_sig = "demo.3mf:1234:999"
    mesh_bbox = (10.12, 20.34, 0.0, 50.56, 60.78, 12.0)
    got_path = slice_stream._s3d_disk_cache_path(cache_dir, file_sig, 2, mesh_bbox)
    ab_sig = tuple(round(v, 1) for v in mesh_bbox)
    expected_raw = f"{slice_stream.S3D_SCHEMA_VERSION}|{file_sig}|2|{ab_sig}"
    expected_h = hashlib.sha256(expected_raw.encode("utf-8")).hexdigest()[:20]
    assert got_path == os.path.join(cache_dir, f"s3d_{expected_h}.v4.bin")

    legacy_raw = f"s3d_v5_i16|{file_sig}|2|{ab_sig}"
    legacy_h = hashlib.sha256(legacy_raw.encode("utf-8")).hexdigest()[:20]
    assert expected_h != legacy_h

    # 2. Both hub.slice_meta() and hub.slice_3d_payload()'s JSON header emit sorted(INTERIOR_FEATURES)
    f3mf = _make_cube_3mf(tmp_path / "h2_ssot.3mf")
    hub = ws_server.WorkspaceHub()
    hub.open_file(f3mf, mode="slice")

    expected_interior = sorted(slice_stream.INTERIOR_FEATURES)
    assert expected_interior == ["Inner wall", "Internal solid infill", "Sparse infill"]

    meta = hub.slice_meta()
    assert meta is not None
    assert meta.get("interior_features") == expected_interior

    raw_3d = hub.slice_3d_payload()
    assert isinstance(raw_3d, (bytes, bytearray)) and len(raw_3d) > 4
    hdr_len = struct.unpack_from("<I", raw_3d, 0)[0]
    hdr_3d = json.loads(raw_3d[4:4 + hdr_len].decode("utf-8"))
    assert hdr_3d.get("interior_features") == expected_interior


def test_bambu_cli_arrange_rejects_closed_project_and_route_guards(tmp_path):
    """Dual-review R1: bambu_cli arrange rejects closed project; 404 on unknown printer; 400 on empty manual-pick; status_store abs path."""
    import http.client
    import shutil
    from cloud import status_store

    # 1. bambu_cli arrange must fail cleanly if the project was closed while arrange_file was running
    f3mf = _make_cube_3mf(tmp_path / "arrange_close.3mf")
    hub = ws_server.WorkspaceHub()
    st_open = hub.open_file(f3mf, world="print")
    pl_id = st_open["active_plate_id"]
    proj_id = st_open["plates"][0]["project_id"]

    entered = threading.Event()
    release = threading.Event()
    orig_arrange = ws_server.gui_slicer.arrange_file

    def _fake_arrange(src, dst, timeout=180):
        entered.set()
        release.wait(timeout=5.0)
        shutil.copy2(src, dst)
        return dst

    ws_server.gui_slicer.arrange_file = _fake_arrange
    edit_err = []

    def _run():
        try:
            hub.plate_edit("consolidate", {"plate_id": pl_id, "engine": "bambu_cli"})
        except Exception as exc:
            edit_err.append(exc)

    t = threading.Thread(target=_run, daemon=True)
    try:
        t.start()
        assert entered.wait(timeout=5.0), "arrange_file did not start"
        hub.close_project(proj_id)
        release.set()
        t.join(timeout=5.0)
        assert not t.is_alive()
        assert edit_err and isinstance(edit_err[0], RuntimeError)
        assert "closed" in str(edit_err[0]).lower()
        assert hub.plates == []
    finally:
        release.set()
        ws_server.gui_slicer.arrange_file = orig_arrange

    # 2. HTTP route guards: unknown printer -> 404 JSON; empty manual-pick -> 400 JSON
    ws_server.HUB = hub
    srv = ThreadingHTTPServer(("127.0.0.1", 0), ws_server.Handler)
    port = srv.server_address[1]
    t_srv = threading.Thread(target=srv.serve_forever, daemon=True)
    t_srv.start()
    try:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            for path in (
                "/api/print/context?printer_id=no-such-printer",
                "/api/printers/no-such-printer/active-mesh",
                "/api/printers/no-such-printer/active-slice3d",
                "/api/printers/no-such-printer/active-mesh-part/p1",
            ):
                conn.request("GET", path)
                resp = conn.getresponse()
                body = json.loads(resp.read().decode("utf-8"))
                assert resp.status == 404, f"{path}: expected 404, got {resp.status}"
                assert body.get("ok") is False

            conn.request(
                "POST",
                "/api/print/manual-pick",
                body=json.dumps({"slot": "A1"}),
                headers={"Content-Type": "application/json"},
            )
            resp_mp = conn.getresponse()
            body_mp = json.loads(resp_mp.read().decode("utf-8"))
            assert resp_mp.status == 400, f"manual-pick empty target expected 400, got {resp_mp.status}"
            assert body_mp.get("ok") is False
        finally:
            conn.close()
    finally:
        srv.shutdown()
        srv.server_close()

    # 3. status_store.status_file() / token_file() resolve filename-only env vars to absolute paths
    old_st = os.environ.get("BAMBU_CLOUD_STATUS")
    old_tk = os.environ.get("BAMBU_CLOUD_TOKEN")
    try:
        os.environ["BAMBU_CLOUD_STATUS"] = "cloud-status.json"
        os.environ["BAMBU_CLOUD_TOKEN"] = "cloud-token.json"
        sf = status_store.status_file()
        tf = status_store.token_file()
        assert os.path.isabs(sf) and os.path.dirname(sf)
        assert os.path.isabs(tf) and os.path.dirname(tf)
    finally:
        if old_st is None:
            os.environ.pop("BAMBU_CLOUD_STATUS", None)
        else:
            os.environ["BAMBU_CLOUD_STATUS"] = old_st
        if old_tk is None:
            os.environ.pop("BAMBU_CLOUD_TOKEN", None)
        else:
            os.environ["BAMBU_CLOUD_TOKEN"] = old_tk


if __name__ == "__main__":
    import pathlib, tempfile
    for fn in (
        test_filament_catalog_spools_and_ams,
        test_assembly_3mf_stl_and_recolor_export,
        test_paint_color_decoding_and_pcol_packing,
        test_workspace_http_and_sse_live_capture,
        test_stable_plate_ids_and_cache_keys,
        test_video_recording_auto_recovery,
        test_static_path_traversal_and_slice_region_3d,
        test_arrange_file_and_orchestrator_lock_decoupling,
        test_printer_dashboard_endpoint_returns_valid_urls,
        test_state_rev_monotonic_and_plate_view_keys_reset,
        test_webkit_video_head_range_and_cache_headers,
        test_s3d_schema_version_and_interior_features_ssot,
        test_bambu_cli_arrange_rejects_closed_project_and_route_guards,
    ):
        with tempfile.TemporaryDirectory() as td:
            fn(pathlib.Path(td))
            print("PASS", fn.__name__)
