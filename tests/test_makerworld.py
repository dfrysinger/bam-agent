"""Unit tests for cloud/makerworld.py and `agentctl makerworld`. No network or Bambu Studio needed."""
import io
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest.mock as mock
import urllib.error
import xml.etree.ElementTree as ET
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(REPO, "cloud"))

import bambu_cloud  # noqa: E402
import makerworld as mw  # noqa: E402


def _make_box_model(w, d, h, paint_color=None):
    """Minimal 3D/Objects/*.model with 8 vertices and 2 triangles."""
    pc = (' paint_color="%s"' % paint_color) if paint_color else ""
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">\n'
        ' <resources>\n'
        '  <object id="1" type="model">\n'
        '   <mesh>\n'
        '    <vertices>\n'
        '     <vertex x="0" y="0" z="0"/>\n'
        '     <vertex x="%(w)s" y="0" z="0"/>\n'
        '     <vertex x="%(w)s" y="%(d)s" z="0"/>\n'
        '     <vertex x="0" y="%(d)s" z="0"/>\n'
        '     <vertex x="0" y="0" z="%(h)s"/>\n'
        '     <vertex x="%(w)s" y="0" z="%(h)s"/>\n'
        '     <vertex x="%(w)s" y="%(d)s" z="%(h)s"/>\n'
        '     <vertex x="0" y="%(d)s" z="%(h)s"/>\n'
        '    </vertices>\n'
        '    <triangles>\n'
        '     <triangle v1="0" v2="1" v3="2"%(pc)s/>\n'
        '     <triangle v1="4" v2="5" v3="6"/>\n'
        '    </triangles>\n'
        '   </mesh>\n'
        '  </object>\n'
        ' </resources>\n'
        '</model>\n'
    ) % {"w": w, "d": d, "h": h, "pc": pc}


def _make_synthetic_3mf(path):
    """Build a realistic 2-plate Bambu Studio .3mf with external object models, paint_color, supports, and assemble."""
    root_model = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"'
        ' xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">\n'
        ' <resources>\n'
        '  <object id="1" type="model"><components><component p:path="/3D/Objects/object_1.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 0"/></components></object>\n'
        '  <object id="2" type="model"><components><component p:path="/3D/Objects/object_2.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 0"/></components></object>\n'
        '  <object id="3" type="model"><components><component p:path="/3D/Objects/object_3.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 0"/></components></object>\n'
        ' </resources>\n'
        ' <build>\n'
        '  <item objectid="1" transform="1 0 0 0 1 0 0 0 1 50 50 2"/>\n'
        '  <item objectid="2" transform="1 0 0 0 1 0 0 0 1 120 80 0"/>\n'
        '  <item objectid="3" transform="1 0 0 0 1 0 0 0 1 200 100 0"/>\n'
        ' </build>\n'
        '</model>\n'
    )
    rels = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n'
        ' <Relationship Target="/3D/Objects/object_1.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n'
        ' <Relationship Target="/3D/Objects/object_2.model" Id="rel-2" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n'
        ' <Relationship Target="/3D/Objects/object_3.model" Id="rel-3" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n'
        '</Relationships>\n'
    )
    model_settings = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<config>\n'
        ' <object id="1">\n'
        '  <metadata key="name" value="Main Case"/>\n'
        '  <metadata key="extruder" value="2"/>\n'
        '  <metadata key="support_type" value="tree(auto)"/>\n'
        '  <part id="1" subtype="normal_part"><metadata key="name" value="Main Case"/><metadata key="extruder" value="2"/></part>\n'
        ' </object>\n'
        ' <object id="2">\n'
        '  <metadata key="name" value="Painted Plate"/>\n'
        '  <metadata key="extruder" value="1"/>\n'
        '  <part id="1" subtype="normal_part"><metadata key="name" value="Painted Plate"/></part>\n'
        ' </object>\n'
        ' <object id="3">\n'
        '  <metadata key="name" value="Support Rod"/>\n'
        '  <metadata key="extruder" value="3"/>\n'
        '  <part id="1" subtype="normal_part"><metadata key="name" value="Support Rod"/><metadata key="extruder" value="3"/></part>\n'
        ' </object>\n'
        ' <plate>\n'
        '  <metadata key="plater_id" value="1"/>\n'
        '  <metadata key="plater_name" value="Body Plate"/>\n'
        '  <model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/><metadata key="identify_id" value="101"/></model_instance>\n'
        ' </plate>\n'
        ' <plate>\n'
        '  <metadata key="plater_id" value="2"/>\n'
        '  <metadata key="plater_name" value="Parts Plate"/>\n'
        '  <model_instance><metadata key="object_id" value="2"/><metadata key="instance_id" value="0"/><metadata key="identify_id" value="102"/></model_instance>\n'
        '  <model_instance><metadata key="object_id" value="3"/><metadata key="instance_id" value="0"/><metadata key="identify_id" value="103"/></model_instance>\n'
        ' </plate>\n'
        ' <assemble>\n'
        '  <assemble_item object_id="1" instance_id="0" transform="1 0 0 0 1 0 0 0 1 0 0 0" offset="0 0 0"/>\n'
        '  <assemble_item object_id="2" instance_id="0" transform="1 0 0 0 1 0 0 0 1 0 0 0" offset="0 0 0"/>\n'
        '  <assemble_item object_id="3" instance_id="0" transform="1 0 0 0 1 0 0 0 1 0 0 0" offset="0 0 0"/>\n'
        ' </assemble>\n'
        '</config>\n'
    )
    project_settings = {
        "printer_model": "Bambu Lab P1S",
        "curr_bed_type": "Textured PEI Plate",
        "filament_type": ["PLA", "PLA", "PETG"],
        "filament_colour": ["#808080", "#0055FF", "#FFFFFF"],
        "filament_settings_id": ["Bambu PLA Basic @BBL X1C"] * 2 + ["Bambu PETG HF @BBL X1C"],
        "hot_plate_temp": ["55", "55", "70"],
        "hot_plate_temp_initial_layer": ["55", "55", "70"],
        "wipe_tower_x": ["165", "165"],
        "wipe_tower_y": ["216.972", "216.972"],
    }
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("3D/3dmodel.model", root_model)
        z.writestr("3D/_rels/3dmodel.model.rels", rels)
        z.writestr("3D/Objects/object_1.model", _make_box_model(60, 40, 30))
        z.writestr("3D/Objects/object_2.model", _make_box_model(50, 20, 10, paint_color="4C"))
        z.writestr("3D/Objects/object_3.model", _make_box_model(10, 45, 8))
        z.writestr("Metadata/model_settings.config", model_settings)
        z.writestr("Metadata/project_settings.config", json.dumps(project_settings))
        z.writestr("Metadata/plate_1.png", b"FAKEPNG")
        z.writestr("Metadata/slice_info.config", "<config/>")


def _assert_mw_error(fn, expected_code):
    try:
        fn()
    except mw.MakerWorldError as e:
        assert e.exit_code == expected_code, "expected exit %d, got %d (%s)" % (expected_code, e.exit_code, e)
        return
    raise AssertionError("expected MakerWorldError(%d)" % expected_code)


def test_parse_model_id():
    assert mw.parse_model_id("3709942") == "3709942"
    assert mw.parse_model_id("https://makerworld.com/models/3709942?appSharePlatform=copy") == "3709942"
    assert mw.parse_model_id("https://makerworld.com/en/models/1870571-some-model-slug#profileId-99") == "1870571"
    _assert_mw_error(lambda: mw.parse_model_id("not-a-model"), 64)


def test_parse_pick_spec():
    assert mw.parse_pick_spec("8") == ("8", None, 0.0)
    assert mw.parse_pick_spec("8:1") == ("8", "1", 0.0)
    assert mw.parse_pick_spec("34:2@90") == ("34", "2", 90.0)
    assert mw.parse_pick_spec("34@-45.5") == ("34", None, -45.5)
    _assert_mw_error(lambda: mw.parse_pick_spec("bad:spec:extra"), 64)


def test_fetch_design_and_download_mocked(tmp_path=None):
    own_tmp = tmp_path is None
    if own_tmp:
        td = tempfile.TemporaryDirectory()
        tmp_path = pathlib.Path(td.name)
    try:
        seen_reqs = []

        class FakeResp:
            def __init__(self, body):
                self._buf = io.BytesIO(body)

            def read(self, n=-1):
                return self._buf.read(n)

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        design_payload = {
            "title": "Mini Printer",
            "license": "Standard",
            "summary": "<p>Hello<br/>world</p>",
            "designCreator": {"name": "Maker"},
            "instances": [
                {"id": 111, "profileId": 911, "title": "A1 mini profile", "weight": 80, "prediction": 3600,
                 "instanceFilaments": [{"type": "PLA"}], "extention": {"modelInfo": {"plates": []}}},
                {"id": 222, "profileId": 922, "title": "P1S standard profile", "weight": 120, "prediction": 7200,
                 "instanceFilaments": [{"type": "PLA"}],
                 "extention": {"modelInfo": {"plates": [{"index": 1, "name": "Plate 1", "weight": 120,
                                                         "prediction": 7200,
                                                         "filaments": [{"id": "1", "type": "PLA",
                                                                        "color": "#808080"}]}]}}},
            ],
        }

        def fake_urlopen(req, timeout=25):
            seen_reqs.append((req.full_url, dict(req.header_items())))
            if req.full_url.endswith("/design/3709942"):
                return FakeResp(json.dumps(design_payload).encode("utf-8"))
            if "/instance/222/f3mf" in req.full_url:
                return FakeResp(json.dumps({"url": "https://cdn.example.invalid/model.3mf"}).encode("utf-8"))
            if req.full_url == "https://cdn.example.invalid/model.3mf":
                return FakeResp(b"PK\x03\x04FAKE3MFBYTES")
            raise AssertionError("unexpected URL: %s" % req.full_url)

        with mock.patch.object(bambu_cloud, "load_token", return_value={"access_token": "tok_example_only"}), \
             mock.patch.object(mw.urllib.request, "urlopen", side_effect=fake_urlopen):
            info = mw.fetch_design("https://makerworld.com/models/3709942?appSharePlatform=copy")
            assert info["model_id"] == "3709942"
            assert info["title"] == "Mini Printer"
            assert info["summary"] == "Hello\nworld"
            assert info["instance_count"] == 2
            assert seen_reqs[0][1]["Authorization"] == "Bearer tok_example_only"

            dl = mw.download_3mf("3709942", out_dir=str(tmp_path))
            assert dl["instance_id"] == 222
            assert dl["file"] == str(tmp_path / "mw_3709942_222.3mf")
            assert dl["bytes"] == len(b"PK\x03\x04FAKE3MFBYTES")
            assert (tmp_path / "mw_3709942_222.3mf").read_bytes() == b"PK\x03\x04FAKE3MFBYTES"
    finally:
        if own_tmp:
            td.cleanup()


def test_download_missing_token_and_403():
    with mock.patch.object(bambu_cloud, "load_token", side_effect=FileNotFoundError("no token")):
        _assert_mw_error(lambda: mw.download_3mf("3709942"), 4)

    def raise_403(req, timeout=25):
        raise urllib.error.HTTPError(req.full_url, 403, "Forbidden", {}, None)

    with mock.patch.object(bambu_cloud, "load_token", return_value={"access_token": "expired"}), \
         mock.patch.object(mw.urllib.request, "urlopen", side_effect=raise_403):
        _assert_mw_error(lambda: mw.fetch_design("3709942"), 4)


def test_inspect_and_remix_3mf(tmp_path=None):
    own_tmp = tmp_path is None
    if own_tmp:
        td = tempfile.TemporaryDirectory()
        tmp_path = pathlib.Path(td.name)
    try:
        src = tmp_path / "source.3mf"
        out = tmp_path / "custom.3mf"
        _make_synthetic_3mf(src)

        insp = mw.inspect_3mf(str(src))
        assert insp["plate_count"] == 2
        assert len(insp["filaments"]) == 3
        assert insp["filaments"][0]["colour"] == "#808080"
        p1_objs = insp["plates"][0]["objects"]
        p2_objs = insp["plates"][1]["objects"]
        assert p1_objs[0]["object_id"] == "1"
        assert p1_objs[0]["support_type"] == "tree(auto)"
        assert p1_objs[0]["size_mm"] == [60.0, 40.0, 30.0]
        assert p2_objs[0]["paint_colors"] == ["4C"]

        res = mw.remix_plate(
            str(src), str(out),
            picks=["1:1", "2:1@90", "3:1", "3:2"],
            plate_name="Replacement",
            bed_type="smooth",
            gap_mm=6.0,
        )
        assert res["ok"] is True
        assert res["object_count"] == 4
        assert res["bed_type"] == "High Temp Plate"
        assert res["prime_tower_reserved"] is True
        ids = [o["object_id"] for o in res["objects"]]
        assert ids == ["1", "2", "3", "4"]  # duplicate pick 3 cloned to fresh ID 4
        assert res["objects"][1]["size_mm"] == [20.0, 50.0, 10.0]
        assert res["objects"][1]["paint_colors"] == ["4C"]

        # Check collision-free placement + forbidden zone avoidance
        boxes = []
        for o in res["objects"]:
            cx, cy = o["center_xy"]
            w, d, _ = o["size_mm"]
            box = (cx - w / 2.0, cy - d / 2.0, cx + w / 2.0, cy + d / 2.0)
            assert not mw._rects_overlap(box, mw.CUTTER_ZONE)
            assert not mw._rects_overlap(box, mw.PRIME_TOWER_ZONE)
            for prev in boxes:
                assert not mw._rects_overlap(box, prev)
            boxes.append(box)

        # Validate output 3MF archive invariants
        with zipfile.ZipFile(out, "r") as z:
            names = set(z.namelist())
            assert "Metadata/plate_1.png" not in names
            assert "Metadata/slice_info.config" not in names

            rels_txt = z.read("3D/_rels/3dmodel.model.rels").decode("utf-8")
            assert '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' in rels_txt
            assert "ns0:" not in rels_txt

            ms = ET.fromstring(z.read("Metadata/model_settings.config"))
            assert ms.findall("assemble") == []
            assert len(ms.findall("plate")) == 1
            ms_by_id = {o.attrib["id"]: o for o in ms.findall("object")}
            assert set(ms_by_id) == {"1", "2", "3", "4"}
            for part in ms_by_id["1"].findall("part"):
                assert all(m.attrib.get("key") != "extruder" for m in part.findall("metadata"))

            root_m = ET.fromstring(z.read("3D/3dmodel.model"))
            ns = {"m": mw.NS_M}
            for it in root_m.findall("m:build/m:item", ns):
                tf = [float(x) for x in it.attrib["transform"].split()]
                assert abs(tf[11]) < 1e-4

            cfg = json.loads(z.read("Metadata/project_settings.config").decode("utf-8"))
            assert cfg["curr_bed_type"] == "High Temp Plate"
            assert cfg["hot_plate_temp"] == ["65", "65", "70"]
            assert cfg["hot_plate_temp_initial_layer"] == ["65", "65", "70"]
            assert cfg["wipe_tower_x"] == ["165"]

            assert 'paint_color="4C"' in z.read("3D/Objects/object_2.model").decode("utf-8")
    finally:
        if own_tmp:
            td.cleanup()


def test_pack_large_parts_with_prime_tower():
    """Regression: bottom-left packing must fit a 127x127 case + 77x85 plate + 10 small parts with prime tower."""
    items = [
        ("case", 126.9, 126.9),
        ("plate", 77.0, 85.0),
        ("stick1", 80.0, 3.8),
        ("stick2", 80.0, 3.8),
        ("stick3", 80.0, 3.8),
        ("roll", 24.5, 24.5),
    ] + [("spool_%d" % i, 30.0, 30.0) for i in range(6)]
    centers = mw._pack_rectangles(items, gap=6.0, reserve_tower=True)
    assert len(centers) == len(items)
    boxes = []
    for k, w, d in items:
        cx, cy = centers[k]
        box = (cx - w / 2.0, cy - d / 2.0, cx + w / 2.0, cy + d / 2.0)
        assert box[0] >= 11.9 and box[1] >= 11.9 and box[2] <= 244.1 and box[3] <= 244.1
        assert not mw._rects_overlap(box, mw.CUTTER_ZONE)
        assert not mw._rects_overlap(box, mw.PRIME_TOWER_ZONE)
        for prev in boxes:
            assert not mw._rects_overlap(box, prev)
        boxes.append(box)


def test_agentctl_makerworld_cli(tmp_path=None):
    own_tmp = tmp_path is None
    if own_tmp:
        td = tempfile.TemporaryDirectory()
        tmp_path = pathlib.Path(td.name)
    try:
        src = tmp_path / "src.3mf"
        out = tmp_path / "remixed.3mf"
        _make_synthetic_3mf(src)

        agentctl = os.path.join(REPO, "agentctl")
        p1 = subprocess.run([sys.executable, agentctl, "makerworld", "parts", str(src)],
                            capture_output=True, text=True, check=True)
        d1 = json.loads(p1.stdout)
        assert d1["ok"] is True and d1["plate_count"] == 2

        p2 = subprocess.run(
            [sys.executable, agentctl, "makerworld", "remix", str(src),
             "--out", str(out), "--pick", "1:1", "--pick", "2:1", "--bed", "smooth"],
            capture_output=True, text=True, check=True,
        )
        d2 = json.loads(p2.stdout)
        assert d2["ok"] is True and d2["object_count"] == 2 and d2["bed_type"] == "High Temp Plate"
        assert out.is_file()
    finally:
        if own_tmp:
            td.cleanup()


if __name__ == "__main__":
    for fn in (
        test_parse_model_id,
        test_parse_pick_spec,
        test_fetch_design_and_download_mocked,
        test_download_missing_token_and_403,
        test_inspect_and_remix_3mf,
        test_pack_large_parts_with_prime_tower,
        test_agentctl_makerworld_cli,
    ):
        fn()
        print("PASS:", fn.__name__)
