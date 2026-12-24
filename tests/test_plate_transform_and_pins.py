"""Regression tests for plate transforms (off-plate rotation, multi-subpart dedup) and pin view/camera persistence."""
import json
import math
import os
import sys
import tempfile
import threading
import unittest
import xml.etree.ElementTree as ET
import zipfile

REPO = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
if REPO not in sys.path:
    sys.path.insert(0, REPO)

from gui import slicer
from workspace import assembly, layout, plate_ops, server


def _make_multi_subpart_3mf(path, plate1_xy=(128.0, 128.0), plate2_xy=None):
    """Build a valid Bambu-style .3mf with a 2-subpart object on Plate 1 (and optional object on Plate 2)."""
    sub_xml = """<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <resources>
    <object id="1" type="model">
      <mesh>
        <vertices>
          <vertex x="-20" y="-20" z="0"/><vertex x="20" y="-20" z="0"/>
          <vertex x="20" y="20" z="0"/><vertex x="-20" y="20" z="0"/>
          <vertex x="-20" y="-20" z="10"/><vertex x="20" y="-20" z="10"/>
          <vertex x="20" y="20" z="10"/><vertex x="-20" y="20" z="10"/>
        </vertices>
        <triangles>
          <triangle v1="0" v2="1" v3="2"/><triangle v1="0" v2="2" v3="3"/>
          <triangle v1="4" v2="6" v3="5"/><triangle v1="4" v2="7" v3="6"/>
          <triangle v1="0" v2="4" v3="5"/><triangle v1="0" v2="5" v3="1"/>
          <triangle v1="1" v2="5" v3="6"/><triangle v1="1" v2="6" v3="2"/>
          <triangle v1="2" v2="6" v3="7"/><triangle v1="2" v2="7" v3="3"/>
          <triangle v1="3" v2="7" v3="4"/><triangle v1="3" v2="4" v3="0"/>
        </triangles>
      </mesh>
    </object>
    <object id="2" type="model">
      <mesh>
        <vertices>
          <vertex x="-5" y="-5" z="10"/><vertex x="5" y="-5" z="10"/>
          <vertex x="5" y="5" z="10"/><vertex x="-5" y="5" z="10"/>
          <vertex x="-5" y="-5" z="14"/><vertex x="5" y="-5" z="14"/>
          <vertex x="5" y="5" z="14"/><vertex x="-5" y="5" z="14"/>
        </vertices>
        <triangles>
          <triangle v1="0" v2="1" v3="2"/><triangle v1="0" v2="2" v3="3"/>
          <triangle v1="4" v2="6" v3="5"/><triangle v1="4" v2="7" v3="6"/>
        </triangles>
      </mesh>
    </object>
  </resources>
</model>
"""
    p2_obj = ""
    p2_item = ""
    p2_ms_obj = ""
    p2_plate = ""
    if plate2_xy is not None:
        p2_obj = """
    <object id="6" type="model">
      <components>
        <component p:path="/3D/Objects/sub.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>
      </components>
    </object>"""
        p2_item = '<item objectid="6" transform="1 0 0 0 1 0 0 0 1 %.3f %.3f 0"/>' % plate2_xy
        p2_ms_obj = """
  <object id="6">
    <metadata key="name" value="plate2_part"/>
    <metadata key="extruder" value="1"/>
    <part id="1" subtype="normal_part"><metadata key="name" value="body"/></part>
  </object>"""
        p2_plate = """
  <plate>
    <metadata key="plater_id" value="2"/>
    <metadata key="plater_name" value="Plate 2"/>
    <model_instance><metadata key="object_id" value="6"/><metadata key="instance_id" value="0"/></model_instance>
  </plate>"""

    root_xml = """<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter"
  xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
  xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">
  <resources>
    <object id="5" type="model">
      <components>
        <component p:path="/3D/Objects/sub.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>
        <component p:path="/3D/Objects/sub.model" objectid="2" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>
      </components>
    </object>%s
  </resources>
  <build>
    <item objectid="5" transform="1 0 0 0 1 0 0 0 1 %.3f %.3f 0"/>
    %s
  </build>
</model>
""" % (p2_obj, plate1_xy[0], plate1_xy[1], p2_item)

    ms_xml = """<?xml version="1.0" encoding="UTF-8"?>
<config>
  <object id="5">
    <metadata key="name" value="base"/>
    <metadata key="extruder" value="1"/>
    <part id="1" subtype="normal_part"><metadata key="name" value="base"/></part>
    <part id="2" subtype="normal_part"><metadata key="name" value="stripe"/></part>
  </object>%s
  <plate>
    <metadata key="plater_id" value="1"/>
    <metadata key="plater_name" value="Base"/>
    <model_instance><metadata key="object_id" value="5"/><metadata key="instance_id" value="0"/></model_instance>
  </plate>%s
</config>
""" % (p2_ms_obj, p2_plate)

    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as z:
        z.writestr("3D/3dmodel.model", root_xml)
        z.writestr("3D/Objects/sub.model", sub_xml)
        z.writestr("Metadata/model_settings.config", ms_xml)
        z.writestr("Metadata/project_settings.config", '{"filament_colour":["#FFFFFF"],"filament_type":["PLA"]}')


class PlateTransformAndPinTests(unittest.TestCase):
    def test_multi_subpart_dedup_and_off_plate_rotation_plate1(self):
        with tempfile.TemporaryDirectory() as td:
            src = os.path.join(td, "base.3mf")
            _make_multi_subpart_3mf(src, plate1_xy=(128.0, 128.0))
            sess = plate_ops.PlateWorkingSession(src, work_root=os.path.join(td, "work"))

            parts0 = sess.get_plate_parts(1)
            self.assertEqual(len(parts0), 1)
            sub_ids = parts0[0]["part_ids"]
            self.assertEqual(len(sub_ids), 2)

            # Sending BOTH subpart IDs with dx_mm=-168 must translate ONLY ONCE (to x=-40, partly off-plate)
            res_mv = sess.transform_parts(1, [
                {"part_id": sub_ids[0], "dx_mm": -168.0, "dy_mm": 0.0},
                {"part_id": sub_ids[1], "dx_mm": -168.0, "dy_mm": 0.0},
            ])
            self.assertEqual(res_mv["updated"], 1)

            loaded_mv = assembly.load(sess.working_path, plate_num=1)
            # Plate 1 must NEVER shift by ±307.2mm when part is at x=-40 (would have become +267.2 before fix!)
            self.assertAlmostEqual(loaded_mv["parts"][0]["center"][0], -40.0, places=2)
            self.assertAlmostEqual(loaded_mv["parts"][0]["center"][1], 128.0, places=2)

            # Rotating the off-plate multi-subpart object by +45 deg (even with duplicate subpart entries)
            # must stay centered at (-40, 128) and rotate ONCE (not 2x and not flung by 307.2mm!)
            res_rot = sess.transform_parts(1, [
                {"part_id": sub_ids[0], "rot_z_deg": 45.0},
                {"part_id": sub_ids[1], "rot_z_deg": 45.0},
            ])
            self.assertEqual(res_rot["updated"], 1)

            loaded_rot = assembly.load(sess.working_path, plate_num=1)
            self.assertAlmostEqual(loaded_rot["parts"][0]["center"][0], -40.0, places=2)
            self.assertAlmostEqual(loaded_rot["parts"][0]["center"][1], 128.0, places=2)
            # A 40x40 square rotated by 45 deg has bounding width ~56.57mm (whereas 90 deg would stay 40.0mm)
            bb = loaded_rot["parts"][0]["bbox"]
            self.assertAlmostEqual(bb[3] - bb[0], 40.0 * (2 ** 0.5), delta=0.2)

    def test_plate2_off_plate_drag_preserves_origin(self):
        with tempfile.TemporaryDirectory() as td:
            src = os.path.join(td, "multi.3mf")
            # Plate 2 placed at Bambu Studio cell (col=1, row=0) -> (+307.2, 0)
            _make_multi_subpart_3mf(src, plate1_xy=(128.0, 128.0), plate2_xy=(307.2 + 128.0, 128.0))
            sess = plate_ops.PlateWorkingSession(src, work_root=os.path.join(td, "work"))

            p2 = sess.get_plate_parts(2)[0]
            self.assertAlmostEqual(p2["center"][0], 128.0, places=2)

            # Drag Plate 2 part past x < -25.6mm (to x=-40mm local) — persisted bam_origin_x must keep it at -40!
            sess.transform_parts(2, [{"part_id": p2["id"], "dx_mm": -168.0, "dy_mm": 0.0}])
            loaded2 = assembly.load(sess.working_path, plate_num=2)
            self.assertAlmostEqual(loaded2["parts"][0]["center"][0], -40.0, places=2)

            # Rotate on Plate 2 while off-plate: must stay at (-40, 128)
            sess.transform_parts(2, [{"part_id": p2["id"], "rot_z_deg": 45.0}])
            loaded2_rot = assembly.load(sess.working_path, plate_num=2)
            self.assertAlmostEqual(loaded2_rot["parts"][0]["center"][0], -40.0, places=2)
            self.assertAlmostEqual(loaded2_rot["parts"][0]["center"][1], 128.0, places=2)

    def test_pin_preserves_plate_view_and_camera_and_transforms_with_part(self):
        hub = server.WorkspaceHub()
        hub._schedule_save_session = lambda immediate=False: None
        hub.broadcast = lambda *a, **kw: None
        hub.plates = [{
            "id": "pl_test",
            "file": "/tmp/fake.3mf",
            "plate_num": 1,
            "name": "Base",
        }]
        hub.state["active_plate_id"] = "pl_test"
        hub.state["plate_view"] = "3d_model"
        hub.state["layer"] = 46  # stale layer from prior sliced view!

        # 1. Model-view pin must record plate_view='3d_model', layer=None, seg_in_layer=None, and camera
        p_model = hub.add_pin({
            "mode": "print",
            "plate_id": "pl_test",
            "plate_view": "3d_model",
            "x": 0.0,
            "y": 0.0,
            "z": 7.0,
            "part_id": "p1_5_1",
            "camera": {"pos": [100.123, 80.5, 110.9], "target": [0.0, 3.5, 0.0], "fov": 38},
            "title": "Model pin",
        })
        self.assertEqual(p_model["plate_view"], "3d_model")
        self.assertIsNone(p_model["layer"])
        self.assertIsNone(p_model["seg_in_layer"])
        self.assertEqual(p_model["camera"], {"pos": [100.12, 80.5, 110.9], "target": [0.0, 3.5, 0.0], "fov": 38.0})

        # 2. Sliced-view pin must record plate_view='3d_sliced', layer, seg_in_layer, and camera
        p_sliced = hub.add_pin({
            "mode": "print",
            "plate_id": "pl_test",
            "plate_view": "3d_sliced",
            "layer": 46,
            "seg_in_layer": 210,
            "x": 12.0,
            "y": -5.0,
            "z": 9.2,
            "camera": {"pos": [50.0, 40.0, 60.0], "target": [12.0, 9.2, 5.0], "fov": 35},
            "title": "Sliced pin",
        })
        self.assertEqual(p_sliced["plate_view"], "3d_sliced")
        self.assertEqual(p_sliced["layer"], 46)
        self.assertEqual(p_sliced["seg_in_layer"], 210)
        self.assertEqual(p_sliced["camera"]["fov"], 35.0)

        # 3. Moving the part shifts BOTH pin coords AND saved camera.pos / camera.target by the same offset
        hub._transform_pins_for_moved_objects_locked(
            [{
                "object_id": "5",
                "part_ids": ["p1_5_1"],
                "old_bbox": [100, 100, 0, 156, 156, 7],
                "old_cx": 128.0,
                "old_cy": 128.0,
                "new_cx": 148.0,
                "new_cy": 138.0,
                "rot_z_deg": 0.0,
                "old_plate_num": 1,
                "new_plate_num": 1,
            }],
            "/tmp/fake.3mf",
            {1: "pl_test"},
            {1: "pl_test"},
        )
        moved = next(p for p in hub.state["pins"] if p["id"] == p_model["id"])
        self.assertAlmostEqual(moved["x"], 20.0, places=2)
        self.assertAlmostEqual(moved["y"], 10.0, places=2)
        self.assertAlmostEqual(moved["camera"]["target"][0], 20.0, places=2)
        self.assertAlmostEqual(moved["camera"]["target"][2], -10.0, places=2)
        self.assertAlmostEqual(moved["camera"]["pos"][0], 120.12, places=2)
        self.assertAlmostEqual(moved["camera"]["pos"][2], 100.9, places=2)

    def test_server_transform_in_memory_fast_path_and_lazy_buffer_reload(self):
        with tempfile.TemporaryDirectory() as td:
            src = os.path.join(td, "base.3mf")
            _make_multi_subpart_3mf(src, plate1_xy=(128.0, 128.0))
            hub = server.WorkspaceHub()
            hub._schedule_save_session = lambda immediate=False: None
            hub.broadcast = lambda *a, **kw: None
            hub.orchestrator.cancel_slice = lambda **kw: None

            sess = plate_ops.PlateWorkingSession(src, work_root=os.path.join(td, "work"))
            mesh0 = assembly.load(sess.working_path, plate_num=1)
            hub.plate_sessions[src] = sess
            hub.plate_source_map[sess.working_path] = src
            hub.plates = [{
                "id": "pl_fast",
                "file": sess.working_path,
                "plate_num": 1,
                "name": "Base",
                "has_gcode": False,
                "has_mesh": True,
                "thumb_file": None,
                "prediction_s": None,
                "weight_g": None,
                "object_count": 1,
                "_loaded_mesh": mesh0,
                "_parsed_slice": None,
                "_lint_report": None,
                "_layer_cache": {},
                "_slice_3d_cache": None,
            }]
            hub.state["active_plate_id"] = "pl_fast"
            hub.print_loaded_mesh = mesh0

            res = hub.plate_edit("transform", {
                "plate_id": "pl_fast",
                "transforms": [{"part_id": mesh0["parts"][0]["id"], "dx_mm": -160.0, "dy_mm": 20.0, "rot_z_deg": 45.0}],
            })
            self.assertTrue(res["ok"])
            self.assertEqual(res["updated"], 1)
            # In-memory fast path immediately updated pose/bbox/center/hull_2d while preserving cached binary
            # vertex buffers at immutable `buf_pose` (zero 30-60s XML re-parse on browser reload!)
            self.assertFalse(hub.print_loaded_mesh.get("_buffers_stale", False))
            meta = hub.print_meta("pl_fast")
            self.assertAlmostEqual(meta["parts"][0]["center"][0], -32.0, places=2)
            self.assertAlmostEqual(meta["parts"][0]["center"][1], 148.0, places=2)
            self.assertAlmostEqual(meta["parts"][0]["pose"]["cx"], -32.0, places=2)
            self.assertAlmostEqual(meta["parts"][0]["pose"]["cy"], 148.0, places=2)
            self.assertAlmostEqual(meta["parts"][0]["pose"]["rot_z_deg"], 45.0, places=2)
            self.assertAlmostEqual(meta["parts"][0]["buf_pose"]["cx"], 128.0, places=2)
            self.assertAlmostEqual(meta["parts"][0]["buf_pose"]["cy"], 128.0, places=2)
            self.assertAlmostEqual(meta["parts"][0]["buf_pose"]["rot_z_deg"], 0.0, places=2)

            # Cached binary mesh buffer is served immediately without re-parsing disk XML
            buf = hub.print_buffer(mesh0["parts"][0]["id"], plate_id="pl_fast")
            self.assertIsNotNone(buf)
            self.assertGreater(len(buf), 8)
            self.assertFalse(hub.print_loaded_mesh.get("_buffers_stale", False))

            # If buffers are explicitly marked stale (e.g. cold restore), print_buffer still lazily reloads cleanly
            hub.print_loaded_mesh["buffers"] = {}
            hub.print_loaded_mesh["_buffers_stale"] = True
            buf2 = hub.print_buffer(mesh0["parts"][0]["id"], plate_id="pl_fast")
            self.assertIsNotNone(buf2)
            self.assertGreater(len(buf2), 8)
            self.assertFalse(hub.print_loaded_mesh.get("_buffers_stale", False))

    def test_cli_3mf_sanitizer_strips_empty_plates_and_gaps(self):
        with tempfile.TemporaryDirectory() as td:
            src = os.path.join(td, "gapped.3mf")
            _make_multi_subpart_3mf(src, plate1_xy=(128.0, 128.0), plate2_xy=(307.2 + 128.0, 128.0))
            # Inject empty plates 2, 3, and a gap jumping to plate 7 (with objects) & empty plate 9
            with zipfile.ZipFile(src, "r") as zin:
                ms = ET.fromstring(zin.read("Metadata/model_settings.config"))
                for pl in ms.findall("plate"):
                    pid_el = next((m for m in pl.findall("metadata") if m.get("key") == "plater_id"), None)
                    if pid_el is not None and pid_el.get("value") == "2":
                        pid_el.set("value", "7")
                for empty_id in (2, 3, 9):
                    ep = ET.SubElement(ms, "plate")
                    ET.SubElement(ep, "metadata", {"key": "plater_id", "value": str(empty_id)})
                    ET.SubElement(ep, "metadata", {"key": "plater_name", "value": "Plate %d" % empty_id})
                new_ms = ET.tostring(ms, encoding="utf-8", xml_declaration=True)
                entries = {info.filename: zin.read(info.filename) for info in zin.infolist()}
            entries["Metadata/model_settings.config"] = new_ms
            with zipfile.ZipFile(src, "w", zipfile.ZIP_DEFLATED) as zout:
                for fn, data in entries.items():
                    zout.writestr(fn, data)

            out_dir = os.path.join(td, "out")
            os.makedirs(out_dir, exist_ok=True)
            cli_in, cli_p, is_tmp = slicer._sanitize_3mf_for_cli(src, 7, out_dir)
            self.assertTrue(is_tmp)
            self.assertEqual(cli_p, 2)  # Plate 1 -> 1, Plate 7 -> 2 (empty 2,3,9 stripped!)
            with zipfile.ZipFile(cli_in, "r") as z:
                r = ET.fromstring(z.read("Metadata/model_settings.config"))
                ids = [int(next(m.get("value") for m in pl.findall("metadata") if m.get("key") == "plater_id")) for pl in r.findall("plate")]
                self.assertEqual(ids, [1, 2])

    def test_violations_dedup_per_object_and_hull2d_autofix(self):
        # Round 220mm disc shifted 4mm past left edge, split into 2 subparts sharing object_id="5"
        cx, cy, rad = 106.0, 128.0, 110.0
        hull = [[round(cx + rad * math.cos(2 * math.pi * i / 32), 2),
                 round(cy + rad * math.sin(2 * math.pi * i / 32), 2)] for i in range(32)]
        bb = [cx - rad, cy - rad, 0.0, cx + rad, cy + rad, 7.0]
        parts = [
            {"id": "p1_5_1", "object_id": "5", "name": "base", "bbox": bb, "hull_2d": hull, "center": [cx, cy, 3.5]},
            {"id": "p2_5_2", "object_id": "5", "name": "stripe", "bbox": bb, "hull_2d": hull, "center": [cx, cy, 3.5]},
        ]
        viols = layout.detect_plate_violations(parts)
        self.assertEqual(len(viols), 1)
        self.assertEqual(viols[0]["kind"], "out_of_bounds")
        self.assertAlmostEqual(viols[0]["overlap_mm"], 4.0, places=1)

        # Autofix using hull_2d only (no triangles_2d) & matching subpart ID moves the disc legally inside bed
        grouped = [{
            "id": "p1_5_1", "part_ids": ["p1_5_1", "p2_5_2"], "object_id": "5",
            "name": "base", "bbox": bb, "hull_2d": hull, "center": [cx, cy, 3.5],
        }]
        fixes = layout.compute_autofix_transforms(grouped, issue_part_ids=["p2_5_2"])
        self.assertEqual(len(fixes), 1)
        self.assertGreaterEqual(fixes[0]["x_mm"] - rad, 0.0)
        self.assertLessEqual(fixes[0]["x_mm"] + rad, 256.0)

    def test_fast_xml_undo_redo_deferred_flush_and_geometry_sig(self):
        import time as _time
        with tempfile.TemporaryDirectory() as td:
            src = os.path.join(td, "base.3mf")
            _make_multi_subpart_3mf(src, plate1_xy=(128.0, 128.0))
            orig_work_dir = os.environ.get("BAM_WORK_DIR")
            os.environ["BAM_WORK_DIR"] = os.path.join(td, "work")
            try:
                hub = server.WorkspaceHub()
                hub._schedule_save_session = lambda immediate=False: None
                hub.broadcast = lambda *a, **kw: None
                hub.orchestrator.cancel_slice = lambda **kw: None

                mesh0 = assembly.load(src, plate_num=1)
                hub._ensure_mesh_poses(mesh0)
                hub.plates = [{
                    "id": "pl_undo_fast",
                    "file": src,
                    "plate_num": 1,
                    "name": "Base",
                    "has_gcode": False,
                    "has_mesh": True,
                    "thumb_file": None,
                    "prediction_s": None,
                    "weight_g": None,
                    "object_count": 1,
                    "_loaded_mesh": mesh0,
                    "_parsed_slice": None,
                    "_lint_report": None,
                    "_layer_cache": {},
                    "_slice_3d_cache": None,
                }]
                hub.state["active_plate_id"] = "pl_undo_fast"
                hub.state["print_file"] = src
                hub.state["plate"] = 1
                hub.print_loaded_mesh = mesh0
                pin0 = hub.add_pin({
                    "mode": "print", "plate_id": "pl_undo_fast", "plate_view": "3d_model",
                    "x": 0.0, "y": 0.0, "z": 10.0, "part_id": mesh0["parts"][0]["id"],
                    "title": "Pin 1",
                })

                st0 = hub.snapshot_state()
                geo_sig_0 = st0["geometry_sig"]
                print_sig_0 = st0["print_sig"]
                self.assertTrue(geo_sig_0)
                self.assertFalse(st0["can_undo"])
                self.assertFalse(st0["can_redo"])

                # 1. First drag creates PlateWorkingSession & defers disk flush (<200ms even with initial copy)
                res_mv = hub.plate_edit("transform", {
                    "plate_id": "pl_undo_fast",
                    "transforms": [{"part_id": mesh0["parts"][0]["id"], "dx_mm": 30.0, "dy_mm": -15.0, "rot_z_deg": 45.0}],
                })
                self.assertTrue(res_mv["ok"])
                sess = hub.plate_sessions[src]
                self.assertTrue(sess.is_dirty())
                st1 = res_mv["state"]
                # geometry_sig MUST stay identical across initial session creation & XML pose edit!
                self.assertEqual(st1["geometry_sig"], geo_sig_0)
                self.assertNotEqual(st1["print_sig"], print_sig_0)
                self.assertTrue(st1["can_undo"])
                self.assertFalse(st1["can_redo"])

                meta1 = hub.print_meta("pl_undo_fast")
                for p in meta1["parts"]:
                    self.assertAlmostEqual(p["pose"]["cx"], 158.0, places=2)
                    self.assertAlmostEqual(p["pose"]["cy"], 113.0, places=2)
                    self.assertAlmostEqual(p["pose"]["rot_z_deg"], 45.0, places=2)
                moved_pin = next(p for p in hub.state["pins"] if p["id"] == pin0["id"])
                self.assertAlmostEqual(moved_pin["x"], 30.0, places=2)
                self.assertAlmostEqual(moved_pin["y"], -15.0, places=2)

                # 2. Fast XML Undo (<50ms, zero disk rewrite, geometry_sig unchanged, pose + pins restored!)
                t0 = _time.perf_counter()
                res_u = hub.plate_edit("undo", {"plate_id": "pl_undo_fast"})
                dt_undo_ms = (_time.perf_counter() - t0) * 1000.0
                self.assertTrue(res_u["ok"])
                self.assertEqual(res_u["kind"], "xml")
                self.assertLess(dt_undo_ms, 50.0)
                st2 = res_u["state"]
                self.assertEqual(st2["geometry_sig"], geo_sig_0)
                self.assertFalse(st2["can_undo"])
                self.assertTrue(st2["can_redo"])
                meta2 = hub.print_meta("pl_undo_fast")
                for p in meta2["parts"]:
                    self.assertAlmostEqual(p["pose"]["cx"], 128.0, places=2)
                    self.assertAlmostEqual(p["pose"]["cy"], 128.0, places=2)
                    self.assertAlmostEqual(p["pose"]["rot_z_deg"], 0.0, places=2)
                restored_pin = next(p for p in hub.state["pins"] if p["id"] == pin0["id"])
                self.assertAlmostEqual(restored_pin["x"], 0.0, places=2)
                self.assertAlmostEqual(restored_pin["y"], 0.0, places=2)

                # 3. Fast XML Redo (<50ms, zero disk rewrite, geometry_sig unchanged, pose + pins re-applied!)
                t1 = _time.perf_counter()
                res_r = hub.plate_edit("redo", {"plate_id": "pl_undo_fast"})
                dt_redo_ms = (_time.perf_counter() - t1) * 1000.0
                self.assertTrue(res_r["ok"])
                self.assertEqual(res_r["kind"], "xml")
                self.assertLess(dt_redo_ms, 50.0)
                st3 = res_r["state"]
                self.assertEqual(st3["geometry_sig"], geo_sig_0)
                self.assertTrue(st3["can_undo"])
                self.assertFalse(st3["can_redo"])
                meta3 = hub.print_meta("pl_undo_fast")
                for p in meta3["parts"]:
                    self.assertAlmostEqual(p["pose"]["cx"], 158.0, places=2)
                    self.assertAlmostEqual(p["pose"]["cy"], 113.0, places=2)
                    self.assertAlmostEqual(p["pose"]["rot_z_deg"], 45.0, places=2)
                redone_pin = next(p for p in hub.state["pins"] if p["id"] == pin0["id"])
                self.assertAlmostEqual(redone_pin["x"], 30.0, places=2)
                self.assertAlmostEqual(redone_pin["y"], -15.0, places=2)

                # 4. Write-behind flush writes exact moved+rotated transform to working.3mf without changing geometry_sig
                sess.flush_to_disk(wait=True)
                self.assertFalse(sess.is_dirty())
                self.assertEqual(hub.snapshot_state()["geometry_sig"], geo_sig_0)
                loaded_disk = assembly.load(sess.working_path, plate_num=1)
                self.assertAlmostEqual(loaded_disk["parts"][0]["center"][0], 158.0, places=2)
                self.assertAlmostEqual(loaded_disk["parts"][0]["center"][1], 113.0, places=2)

                # 5. Visibility edit + Undo stays XML-only with identical geometry_sig
                res_v = hub.plate_edit("visibility", {
                    "plate_id": "pl_undo_fast",
                    "part_ids": [mesh0["parts"][0]["id"]],
                    "hidden": True,
                })
                self.assertTrue(res_v["ok"])
                self.assertEqual(res_v["state"]["geometry_sig"], geo_sig_0)
                self.assertTrue(all(p.get("hidden") for p in hub.print_meta("pl_undo_fast")["parts"]))
                res_vu = hub.plate_edit("undo", {"plate_id": "pl_undo_fast"})
                self.assertEqual(res_vu["kind"], "xml")
                self.assertEqual(res_vu["state"]["geometry_sig"], geo_sig_0)
                self.assertTrue(all(not p.get("hidden") for p in hub.print_meta("pl_undo_fast")["parts"]))

                # 6. Structural edit (duplicate) increments geometry_rev & structural Undo restores it
                res_dup = hub.plate_edit("duplicate", {
                    "plate_id": "pl_undo_fast",
                    "part_ids": [mesh0["parts"][0]["id"]],
                    "count": 2,
                    "auto_pack": True,
                })
                self.assertTrue(res_dup["ok"])
                self.assertNotEqual(res_dup["state"]["geometry_sig"], geo_sig_0)
                self.assertEqual(len(hub.print_meta("pl_undo_fast")["parts"]), 4)

                res_dup_undo = hub.plate_edit("undo", {"plate_id": "pl_undo_fast"})
                self.assertTrue(res_dup_undo["ok"])
                self.assertEqual(res_dup_undo["kind"], "file")
                self.assertNotEqual(res_dup_undo["state"]["geometry_sig"], res_dup["state"]["geometry_sig"])
                self.assertEqual(len(hub.print_meta("pl_undo_fast")["parts"]), 2)
            finally:
                if orig_work_dir is None:
                    os.environ.pop("BAM_WORK_DIR", None)
                else:
                    os.environ["BAM_WORK_DIR"] = orig_work_dir

    def test_failed_background_save_surfaces_error_and_retry_recovers(self):
        with tempfile.TemporaryDirectory() as td:
            src = os.path.join(td, "base.3mf")
            _make_multi_subpart_3mf(src, plate1_xy=(128.0, 128.0))
            orig_work_dir = os.environ.get("BAM_WORK_DIR")
            os.environ["BAM_WORK_DIR"] = os.path.join(td, "work")
            orig_rewrite = plate_ops._atomic_rewrite_3mf
            try:
                events = []
                hub = server.WorkspaceHub()
                hub._schedule_save_session = lambda immediate=False: None
                hub.broadcast = lambda ev, payload: events.append((ev, payload))
                hub.orchestrator.cancel_slice = lambda **kw: None
                hub.open_file(src, world="print")
                pid = hub.plates[0]["id"]
                part_id = hub.print_meta(pid)["parts"][0]["id"]

                # 1. Deferred move succeeds in RAM + writes fsynced 5 KB journal
                res_mv = hub.plate_edit("transform", {
                    "plate_id": pid,
                    "transforms": [{"part_id": part_id, "dx_mm": 22.0, "dy_mm": -12.0}],
                })
                self.assertTrue(res_mv["ok"])
                sess = hub.plate_sessions[src]
                # Cancel timer so we control exact flush timing deterministically
                if sess._flush_timer is not None:
                    sess._flush_timer.cancel()
                self.assertTrue(os.path.isfile(sess.journal_path))
                self.assertEqual(sess.get_save_status()["state"], "saving")

                # 2. Inject disk-full OSError into background flush -> must NOT be silent, must NOT corrupt working.3mf
                def _boom(*args, **kwargs):
                    raise OSError(28, "No space left on device")

                plate_ops._atomic_rewrite_3mf = _boom
                events.clear()
                sess._bg_flush_once()
                if sess._flush_timer is not None:
                    sess._flush_timer.cancel()

                st_err = hub.snapshot_state()
                self.assertEqual(st_err["save_status"]["state"], "error")
                self.assertIn("No space left on device", st_err["save_status"]["error"])
                self.assertTrue(any(ev == "state" and p.get("save_status", {}).get("state") == "error" for ev, p in events))
                # working.3mf stays valid & uncorrupted, journal stays intact, no leaked .flush.*.tmp files
                self.assertTrue(plate_ops.validate_3mf_zip(sess.working_path))
                self.assertTrue(os.path.isfile(sess.journal_path))
                self.assertEqual([f for f in os.listdir(sess.work_dir) if ".flush." in f], [])

                # 3. Retry Save after disk space returns -> recovers cleanly to 'saved', removes journal, writes exact coords
                plate_ops._atomic_rewrite_3mf = orig_rewrite
                res_fl = hub.flush_plate(pid)
                self.assertTrue(res_fl["ok"])
                self.assertEqual(res_fl["save_status"]["state"], "saved")
                self.assertIsNone(res_fl["save_status"]["error"])
                self.assertFalse(sess.is_dirty())
                self.assertFalse(os.path.isfile(sess.journal_path))
                loaded = assembly.load(sess.working_path, plate_num=1)
                self.assertAlmostEqual(loaded["parts"][0]["center"][0], 150.0, places=2)
                self.assertAlmostEqual(loaded["parts"][0]["center"][1], 116.0, places=2)

                # 4. Journal write failure fails loudly WITHOUT mutating RAM or popping undo_stack
                rev_before = sess.revision
                undo_len_before = len(sess.undo_stack)
                redo_len_before = len(sess.redo_stack)
                orig_jwrite = sess._write_journal_locked
                def _jboom(*a, **kw):
                    raise OSError(28, "Disk full during journal write")
                sess._write_journal_locked = _jboom
                try:
                    with self.assertRaises(OSError):
                        sess.transform_parts(1, [{"part_id": part_id, "dx_mm": 5.0}], known_parts=hub._known_parts_from_mesh(hub.print_loaded_mesh), defer_disk=True)
                    self.assertEqual(sess.revision, rev_before)
                    self.assertEqual(len(sess.undo_stack), undo_len_before)
                    with self.assertRaises(OSError):
                        sess.undo(defer_disk=True)
                    self.assertEqual(sess.revision, rev_before)
                    self.assertEqual(len(sess.undo_stack), undo_len_before)
                    self.assertEqual(len(sess.redo_stack), redo_len_before)
                finally:
                    sess._write_journal_locked = orig_jwrite
            finally:
                plate_ops._atomic_rewrite_3mf = orig_rewrite
                if orig_work_dir is None:
                    os.environ.pop("BAM_WORK_DIR", None)
                else:
                    os.environ["BAM_WORK_DIR"] = orig_work_dir

    def test_hard_crash_before_flush_recovers_from_write_ahead_journal(self):
        with tempfile.TemporaryDirectory() as td:
            src = os.path.join(td, "crash_base.3mf")
            _make_multi_subpart_3mf(src, plate1_xy=(128.0, 128.0))
            orig_work_dir = os.environ.get("BAM_WORK_DIR")
            os.environ["BAM_WORK_DIR"] = os.path.join(td, "work")
            try:
                hub1 = server.WorkspaceHub()
                hub1._schedule_save_session = lambda immediate=False: None
                hub1.broadcast = lambda *a, **kw: None
                hub1.orchestrator.cancel_slice = lambda **kw: None
                hub1.open_file(src, world="print")
                pid = hub1.plates[0]["id"]
                part_id = hub1.print_meta(pid)["parts"][0]["id"]

                hub1.plate_edit("transform", {
                    "plate_id": pid,
                    "transforms": [{"part_id": part_id, "dx_mm": 35.0, "dy_mm": -20.0, "rot_z_deg": 45.0}],
                })
                sess1 = hub1.plate_sessions[src]
                # Simulate SIGKILL before 1.5s background ZIP flush runs!
                if sess1._flush_timer is not None:
                    sess1._flush_timer.cancel()
                wp = sess1.working_path
                jpath = sess1.journal_path
                self.assertTrue(os.path.isfile(jpath))
                # Confirm working.3mf on disk is STILL at pre-move (128, 128) right before crash recovery
                pre_crash_disk = assembly.load(wp, plate_num=1)
                self.assertAlmostEqual(pre_crash_disk["parts"][0]["center"][0], 128.0, places=2)

                # Fresh WorkspaceHub restarts and opens the persisted working.3mf -> auto-replays journal!
                hub2 = server.WorkspaceHub()
                hub2._schedule_save_session = lambda immediate=False: None
                hub2.broadcast = lambda *a, **kw: None
                hub2.open_file(wp, world="print")
                self.assertFalse(os.path.isfile(jpath))
                recovered_meta = hub2.print_meta(hub2.plates[0]["id"])
                self.assertAlmostEqual(recovered_meta["parts"][0]["center"][0], 163.0, places=2)
                self.assertAlmostEqual(recovered_meta["parts"][0]["center"][1], 108.0, places=2)
                # Confirm 45 deg rotation was also preserved (40x40 square -> ~56.57mm width)
                bb = recovered_meta["parts"][0]["bbox"]
                self.assertAlmostEqual(bb[3] - bb[0], 40.0 * (2 ** 0.5), delta=0.2)
            finally:
                if orig_work_dir is None:
                    os.environ.pop("BAM_WORK_DIR", None)
                else:
                    os.environ["BAM_WORK_DIR"] = orig_work_dir

    def test_undo_redo_persists_across_flush_plate_switch_and_restart(self):
        with tempfile.TemporaryDirectory() as td:
            src_a = os.path.join(td, "file_a.3mf")
            src_b = os.path.join(td, "file_b.3mf")
            _make_multi_subpart_3mf(src_a, plate1_xy=(128.0, 128.0))
            _make_multi_subpart_3mf(src_b, plate1_xy=(128.0, 128.0))
            orig_work_dir = os.environ.get("BAM_WORK_DIR")
            os.environ["BAM_WORK_DIR"] = os.path.join(td, "work")
            try:
                hub1 = server.WorkspaceHub()
                hub1._schedule_save_session = lambda immediate=False: None
                hub1.broadcast = lambda *a, **kw: None
                hub1.orchestrator.cancel_slice = lambda **kw: None
                hub1.open_file(src_a, world="print")
                hub1.open_file(src_b, world="print", append_plate=True)
                pid_a, pid_b = hub1.plates[0]["id"], hub1.plates[1]["id"]
                hub1.select_plate(pid_a)
                part_id = hub1.print_meta(pid_a)["parts"][0]["id"]

                # Make 2 moves, undo 1 -> undo_stack=1, redo_stack=1
                hub1.plate_edit("transform", {"plate_id": pid_a, "transforms": [{"part_id": part_id, "dx_mm": 20.0}]})
                hub1.plate_edit("transform", {"plate_id": pid_a, "transforms": [{"part_id": part_id, "dx_mm": 15.0}]})
                hub1.plate_edit("undo", {"plate_id": pid_a})
                sess1 = hub1.plate_sessions[src_a]
                wp = sess1.working_path

                # Flush to disk -> undo/redo history stays intact and persists to undo_history.json.gz
                sess1.flush_to_disk(wait=True)
                self.assertTrue(os.path.isfile(sess1.history_path))
                self.assertTrue(hub1.snapshot_state()["can_undo"])
                self.assertTrue(hub1.snapshot_state()["can_redo"])

                # Switch to another .3mf plate and back -> undo/redo history stays intact
                hub1.select_plate(pid_b)
                self.assertFalse(hub1.snapshot_state()["can_undo"])
                hub1.select_plate(pid_a)
                self.assertTrue(hub1.snapshot_state()["can_undo"])
                self.assertTrue(hub1.snapshot_state()["can_redo"])

                # Simulated server restart opening persisted working.3mf -> auto-rehydrates undo & redo stacks!
                hub2 = server.WorkspaceHub()
                hub2._schedule_save_session = lambda immediate=False: None
                hub2.broadcast = lambda *a, **kw: None
                hub2.orchestrator.cancel_slice = lambda **kw: None
                hub2.open_file(wp, world="print")
                pid2 = hub2.plates[0]["id"]
                st_boot = hub2.snapshot_state()
                self.assertTrue(st_boot["can_undo"])
                self.assertTrue(st_boot["can_redo"])
                # Current pose is +20mm (x=148); Undo restores x=128; Redo restores x=148; Redo again restores x=163!
                self.assertAlmostEqual(hub2.print_meta(pid2)["parts"][0]["center"][0], 148.0, places=2)
                hub2.plate_edit("undo", {"plate_id": pid2})
                self.assertAlmostEqual(hub2.print_meta(pid2)["parts"][0]["center"][0], 128.0, places=2)
                hub2.plate_edit("redo", {"plate_id": pid2})
                self.assertAlmostEqual(hub2.print_meta(pid2)["parts"][0]["center"][0], 148.0, places=2)
                hub2.plate_edit("redo", {"plate_id": pid2})
                self.assertAlmostEqual(hub2.print_meta(pid2)["parts"][0]["center"][0], 163.0, places=2)

                # Regression: background flush on a REOPENED working.3mf must NEVER mutate geometry_sig!
                geo_reopened = hub2.snapshot_state()["geometry_sig"]
                sess2 = hub2.plate_sessions[wp]
                sess2.flush_to_disk(wait=True)
                self.assertEqual(hub2.snapshot_state()["geometry_sig"], geo_reopened)
                hub2.plate_edit("undo", {"plate_id": pid2})
                self.assertEqual(hub2.snapshot_state()["geometry_sig"], geo_reopened)
                sess2.flush_to_disk(wait=True)
                self.assertEqual(hub2.snapshot_state()["geometry_sig"], geo_reopened)
            finally:
                if orig_work_dir is None:
                    os.environ.pop("BAM_WORK_DIR", None)
                else:
                    os.environ["BAM_WORK_DIR"] = orig_work_dir

    def test_update_pin_reposition_fields(self):
        hub = server.WorkspaceHub()
        hub._schedule_save_session = lambda immediate=False: None
        hub.broadcast = lambda *a, **kw: None
        pin = hub.add_pin({
            "mode": "print",
            "plate_id": "pl_test000001",
            "plate_view": "3d_model",
            "x": 10.0, "y": -5.0, "z": 14.0,
            "nx": 0.0, "ny": 0.0, "nz": 1.0,
            "part_id": "part_a",
            "part_name": "base",
            "side": "Top",
            "title": "Seam check",
            "note": "Check edge",
        })
        updated, st = hub.update_pin(pin["id"], {
            "x": 22.3456, "y": 11.1234, "z": 7.5,
            "nx": 1.0, "ny": 0.0, "nz": 0.0,
            "part_id": "part_b",
            "part_name": "stripe",
            "side": "Right",
            "plate_view": "3d_sliced",
            "layer": 18,
            "seg_in_layer": 42,
            "camera": {"pos": [1.111, 2.222, 3.333], "target": [0.0, 1.0, 0.0], "fov": 40},
        })
        self.assertIsNotNone(updated)
        self.assertEqual(updated["title"], "Seam check")
        self.assertEqual(updated["note"], "Check edge")
        self.assertAlmostEqual(updated["x"], 22.346, places=3)
        self.assertAlmostEqual(updated["y"], 11.123, places=3)
        self.assertAlmostEqual(updated["z"], 7.5, places=3)
        self.assertAlmostEqual(updated["nx"], 1.0, places=4)
        self.assertEqual(updated["part_id"], "part_b")
        self.assertEqual(updated["part_name"], "stripe")
        self.assertEqual(updated["side"], "Right")
        self.assertEqual(updated["plate_view"], "3d_sliced")
        self.assertEqual(updated["layer"], 18)
        self.assertEqual(updated["seg_in_layer"], 42)
        self.assertEqual(updated["camera"], {"pos": [1.11, 2.22, 3.33], "target": [0.0, 1.0, 0.0], "fov": 40.0})
        self.assertEqual(st["pins"][0]["x"], updated["x"])

    def test_scale_transform_updates_pose_bbox_pins_and_undo_redo(self):
        with tempfile.TemporaryDirectory() as td:
            src = os.path.join(td, "scale_test.3mf")
            _make_multi_subpart_3mf(src, plate1_xy=(128.0, 128.0))
            hub = server.WorkspaceHub()
            hub._schedule_save_session = lambda immediate=False: None
            hub.broadcast = lambda *a, **kw: None
            hub.orchestrator.cancel_slice = lambda **kw: None
            hub.open_file(src, world="print")
            pid = hub.plates[0]["id"]
            pm0 = hub.print_meta(pid)
            p0 = pm0["parts"][0]
            part_id = p0["id"]
            geo_sig0 = hub.snapshot_state()["geometry_sig"]
            w0 = p0["bbox"][3] - p0["bbox"][0]
            h0 = p0["bbox"][5] - p0["bbox"][2]

            # Drop a pin on the part at offset (+10, 0, z=10)
            pin = hub.add_pin({
                "mode": "print",
                "plate_id": pid,
                "plate_view": "3d_model",
                "x": 10.0, "y": 0.0, "z": 10.0,
                "part_id": part_id,
                "title": "Pin on scaled part",
            })

            # Scale part by 1.5x -> keeps geometry_sig, updates pose.scale, bbox W/D/H, and pin coords
            res = hub.plate_edit("transform", {
                "plate_id": pid,
                "transforms": [{"part_id": part_id, "scale": 1.5}],
            })
            self.assertTrue(res["ok"])
            self.assertEqual(res["state"]["geometry_sig"], geo_sig0)
            pm1 = hub.print_meta(pid)
            p1 = pm1["parts"][0]
            self.assertAlmostEqual(p1["pose"]["scale"], 1.5, places=4)
            self.assertAlmostEqual(p1["bbox"][3] - p1["bbox"][0], w0 * 1.5, places=2)
            self.assertAlmostEqual(p1["bbox"][5] - p1["bbox"][2], h0 * 1.5, places=2)
            self.assertAlmostEqual(p1["bbox"][2], 0.0, places=3)  # stays flat on bed z=0
            pin1 = next(x for x in hub.state["pins"] if x["id"] == pin["id"])
            self.assertAlmostEqual(pin1["x"], 15.0, places=2)
            self.assertAlmostEqual(pin1["z"], 15.0, places=2)

            # Flush to disk and verify reloaded 3MF matches scaled dimensions exactly
            sess = hub.plate_sessions[src]
            sess.flush_to_disk(wait=True)
            reloaded = assembly.load(sess.working_path, plate_num=1)
            rp0 = reloaded["parts"][0]
            self.assertAlmostEqual(rp0["bbox"][3] - rp0["bbox"][0], w0 * 1.5, places=2)
            self.assertAlmostEqual(rp0["bbox"][5] - rp0["bbox"][2], h0 * 1.5, places=2)

            # Instant XML Undo restores 1.0x pose & pin; Redo restores 1.5x pose & pin without geometry reload
            u_res = hub.plate_edit("undo", {"plate_id": pid})
            self.assertEqual(u_res["state"]["geometry_sig"], geo_sig0)
            self.assertAlmostEqual(hub.print_meta(pid)["parts"][0]["pose"]["scale"], 1.0, places=4)
            pin_u = next(x for x in hub.state["pins"] if x["id"] == pin["id"])
            self.assertAlmostEqual(pin_u["x"], 10.0, places=2)
            self.assertAlmostEqual(pin_u["z"], 10.0, places=2)

            r_res = hub.plate_edit("redo", {"plate_id": pid})
            self.assertEqual(r_res["state"]["geometry_sig"], geo_sig0)
            self.assertAlmostEqual(hub.print_meta(pid)["parts"][0]["pose"]["scale"], 1.5, places=4)
            pin_r = next(x for x in hub.state["pins"] if x["id"] == pin["id"])
            self.assertAlmostEqual(pin_r["x"], 15.0, places=2)
            self.assertAlmostEqual(pin_r["z"], 15.0, places=2)

    def test_non_uniform_scale_rot90_pins_undo_redo_and_flush(self):
        with tempfile.TemporaryDirectory() as td:
            src = os.path.join(td, "non_uniform_scale.3mf")
            _make_multi_subpart_3mf(src, plate1_xy=(128.0, 128.0))
            hub = server.WorkspaceHub()
            hub._schedule_save_session = lambda immediate=False: None
            hub.broadcast = lambda *a, **kw: None
            hub.orchestrator.cancel_slice = lambda **kw: None
            hub.open_file(src, world="print")
            pid = hub.plates[0]["id"]
            p0 = hub.print_meta(pid)["parts"][0]
            part_id = p0["id"]
            geo_sig0 = hub.snapshot_state()["geometry_sig"]
            w0 = p0["bbox"][3] - p0["bbox"][0]
            d0 = p0["bbox"][4] - p0["bbox"][1]
            h0 = p0["bbox"][5] - p0["bbox"][2]

            pin = hub.add_pin({
                "mode": "print",
                "plate_id": pid,
                "plate_view": "3d_model",
                "x": 10.0, "y": 5.0, "z": 10.0,
                "part_id": part_id,
                "title": "Fit pin",
            })

            # Non-uniform scale: X * 1.25, Y * 0.8, Z * 1.5
            res = hub.plate_edit("transform", {
                "plate_id": pid,
                "transforms": [{"part_id": part_id, "scale_x": 1.25, "scale_y": 0.8, "scale_z": 1.5}],
            })
            self.assertTrue(res["ok"])
            self.assertEqual(res["state"]["geometry_sig"], geo_sig0)
            p1 = hub.print_meta(pid)["parts"][0]
            self.assertAlmostEqual(p1["pose"]["scale_x"], 1.25, places=4)
            self.assertAlmostEqual(p1["pose"]["scale_y"], 0.8, places=4)
            self.assertAlmostEqual(p1["pose"]["scale_z"], 1.5, places=4)
            self.assertAlmostEqual(p1["bbox"][3] - p1["bbox"][0], w0 * 1.25, places=2)
            self.assertAlmostEqual(p1["bbox"][4] - p1["bbox"][1], d0 * 0.8, places=2)
            self.assertAlmostEqual(p1["bbox"][5] - p1["bbox"][2], h0 * 1.5, places=2)
            pin1 = next(x for x in hub.state["pins"] if x["id"] == pin["id"])
            self.assertAlmostEqual(pin1["x"], 12.5, places=2)
            self.assertAlmostEqual(pin1["y"], 4.0, places=2)
            self.assertAlmostEqual(pin1["z"], 15.0, places=2)

            # Rotate +90° then scale world X by 1.2 -> commutes via local Y swap with zero geometry reload!
            hub.plate_edit("transform", {
                "plate_id": pid,
                "transforms": [{"part_id": part_id, "rot_z_deg": 90.0}],
            })
            res2 = hub.plate_edit("transform", {
                "plate_id": pid,
                "transforms": [{"part_id": part_id, "scale_x": 1.2, "scale_y": 1.0, "scale_z": 1.0}],
            })
            self.assertEqual(res2["state"]["geometry_sig"], geo_sig0)
            p2 = hub.print_meta(pid)["parts"][0]
            # After rot 90°, world W was d0 * 0.8 -> now d0 * 0.8 * 1.2; world D was w0 * 1.25 -> unchanged!
            self.assertAlmostEqual(p2["bbox"][3] - p2["bbox"][0], d0 * 0.8 * 1.2, places=2)
            self.assertAlmostEqual(p2["bbox"][4] - p2["bbox"][1], w0 * 1.25, places=2)
            self.assertAlmostEqual(p2["pose"]["scale_x"], 1.25, places=4)
            self.assertAlmostEqual(p2["pose"]["scale_y"], 0.8 * 1.2, places=4)

            # Flush & reload from disk -> exact match!
            sess = hub.plate_sessions[src]
            sess.flush_to_disk(wait=True)
            reloaded = assembly.load(sess.working_path, plate_num=1)
            rp0 = reloaded["parts"][0]
            self.assertAlmostEqual(rp0["bbox"][3] - rp0["bbox"][0], d0 * 0.8 * 1.2, places=2)
            self.assertAlmostEqual(rp0["bbox"][4] - rp0["bbox"][1], w0 * 1.25, places=2)
            self.assertAlmostEqual(rp0["bbox"][5] - rp0["bbox"][2], h0 * 1.5, places=2)

            # Undo 3x restores original 1.0/1.0/1.0 pose & pin without reload
            for _ in range(3):
                u = hub.plate_edit("undo", {"plate_id": pid})
                self.assertEqual(u["state"]["geometry_sig"], geo_sig0)
            p_back = hub.print_meta(pid)["parts"][0]
            self.assertAlmostEqual(p_back["pose"]["scale_x"], 1.0, places=4)
            self.assertAlmostEqual(p_back["pose"]["scale_y"], 1.0, places=4)
            self.assertAlmostEqual(p_back["pose"]["scale_z"], 1.0, places=4)

    def test_project_hierarchy_close_reopen_pins_and_fs_favorites(self):
        with tempfile.TemporaryDirectory() as td:
            orig_work_dir = os.environ.get("BAM_WORK_DIR")
            os.environ["BAM_WORK_DIR"] = os.path.join(td, "work")
            try:
                src_a = os.path.join(td, "crane_demo.3mf")
                src_b = os.path.join(td, "gear_demo.3mf")
                _make_multi_subpart_3mf(src_a, plate1_xy=(128.0, 128.0), plate2_xy=(128.0, 128.0))
                _make_multi_subpart_3mf(src_b, plate1_xy=(128.0, 128.0))

                hub = server.WorkspaceHub()
                hub._schedule_save_session = lambda immediate=False: None
                hub.broadcast = lambda *a, **kw: None
                hub.orchestrator.cancel_slice = lambda **kw: None

                # Open two projects appended -> state.projects has 2 distinct project groups
                hub.open_file(src_a, world="print", append_plate=True)
                hub.open_file(src_b, world="print", append_plate=True)
                st = hub.snapshot_state()
                self.assertEqual(len(st["projects"]), 2)
                proj_a = next(p for p in st["projects"] if p["source_file"] == os.path.abspath(src_a))
                proj_b = next(p for p in st["projects"] if p["source_file"] == os.path.abspath(src_b))
                self.assertEqual(proj_a["name"], "crane demo")
                self.assertEqual(proj_a["plate_count"], 2)
                self.assertEqual(proj_b["plate_count"], 1)

                # Add a pin to Project A -> scoped count increments on Project A only
                pin_a = hub.add_pin({
                    "mode": "print",
                    "plate_id": proj_a["plate_ids"][0],
                    "plate_view": "3d_model",
                    "x": 5.0, "y": 5.0, "z": 10.0,
                    "title": "Crane check",
                })
                st_pin = hub.snapshot_state()
                pa_after = next(p for p in st_pin["projects"] if p["id"] == proj_a["id"])
                pb_after = next(p for p in st_pin["projects"] if p["id"] == proj_b["id"])
                self.assertEqual(pa_after["pin_count"], 1)
                self.assertEqual(pb_after["pin_count"], 0)

                # Edit Project A so it creates a working copy, then Close Project A
                part_a = hub.print_meta(proj_a["plate_ids"][0])["parts"][0]["id"]
                hub.plate_edit("transform", {
                    "plate_id": proj_a["plate_ids"][0],
                    "transforms": [{"part_id": part_a, "dx_mm": 18.0}],
                })
                c_res = hub.close_project(proj_a["id"])
                self.assertTrue(c_res["ok"])
                self.assertEqual(len(c_res["state"]["projects"]), 1)
                self.assertEqual(c_res["state"]["projects"][0]["id"], proj_b["id"])
                # Project A's pin is hidden while Project A is closed!
                self.assertEqual(len(c_res["state"]["pins"]), 0)
                # Project A appears in Recent Projects with has_working_edits=True
                rec = hub.list_recent_projects()["recent"]
                rec_a = next(r for r in rec if r["path"] == os.path.abspath(src_a))
                self.assertFalse(rec_a["is_open"])
                self.assertTrue(rec_a["has_working_edits"])

                # Reopen Project A -> resumes working copy edits AND restores stashed pin!
                st_re = hub.open_file(src_a, world="print", append_plate=True)
                self.assertEqual(len(st_re["projects"]), 2)
                self.assertTrue(any(p["id"] == pin_a["id"] for p in st_re["pins"]))
                pa_re = next(p for p in st_re["projects"] if p["id"] == proj_a["id"])
                self.assertTrue(pa_re["can_revert"])
                self.assertAlmostEqual(hub.print_meta(pa_re["plate_ids"][0])["parts"][0]["center"][0], 146.0, places=2)

                # Revert Project A to original -> restores original x=128.0
                rev_res = hub.revert_project(proj_a["id"])
                self.assertTrue(rev_res["reverted"])
                pa_rev = next(p for p in rev_res["state"]["projects"] if p["id"] == proj_a["id"])
                self.assertAlmostEqual(hub.print_meta(pa_rev["plate_ids"][0])["parts"][0]["center"][0], 128.0, places=2)

                # Host FS browser + up to 10 favorite folders cap
                listing = hub.fs_list(td)
                self.assertEqual(listing["path"], os.path.abspath(td))
                self.assertEqual(len(listing["files"]), 2)
                for i in range(10):
                    sub = os.path.join(td, f"fav_{i}")
                    os.makedirs(sub, exist_ok=True)
                    fav_res = hub.fs_add_favorite(sub)
                    self.assertEqual(len(fav_res["favorites"]), i + 1)
                sub_extra = os.path.join(td, "fav_10")
                os.makedirs(sub_extra, exist_ok=True)
                with self.assertRaises(ValueError):
                    hub.fs_add_favorite(sub_extra)
                rem_res = hub.fs_remove_favorite(os.path.join(td, "fav_0"))
                self.assertEqual(len(rem_res["favorites"]), 9)
            finally:
                if orig_work_dir is None:
                    os.environ.pop("BAM_WORK_DIR", None)
                else:
                    os.environ["BAM_WORK_DIR"] = orig_work_dir

    def test_flush_all_sessions_flushes_dirty_plate_to_disk(self):
        with tempfile.TemporaryDirectory() as td:
            src = os.path.join(td, "flush_all_base.3mf")
            _make_multi_subpart_3mf(src, plate1_xy=(128.0, 128.0))
            orig_work_dir = os.environ.get("BAM_WORK_DIR")
            os.environ["BAM_WORK_DIR"] = os.path.join(td, "work")
            try:
                sess_path = os.path.join(td, "workspace_session.json")
                hub = server.WorkspaceHub()
                hub._persist_path = sess_path
                hub._schedule_save_session = lambda immediate=False: None
                hub.broadcast = lambda *a, **kw: None
                hub.orchestrator.cancel_slice = lambda **kw: None
                hub.open_file(src, world="print")
                pid = hub.plates[0]["id"]
                part_id = hub.print_meta(pid)["parts"][0]["id"]

                res_mv = hub.plate_edit("transform", {
                    "plate_id": pid,
                    "transforms": [{"part_id": part_id, "dx_mm": 24.0, "dy_mm": -16.0}],
                })
                self.assertTrue(res_mv["ok"])
                sess = hub.plate_sessions[src]
                if sess._flush_timer is not None:
                    sess._flush_timer.cancel()
                self.assertTrue(sess.is_dirty())
                self.assertFalse(os.path.isfile(sess_path))
                # Before flush_all_sessions, working.3mf on disk still has the original coordinates
                pre_disk = assembly.load(sess.working_path, plate_num=1)
                self.assertAlmostEqual(pre_disk["parts"][0]["center"][0], 128.0, places=2)

                hub.flush_all_sessions()
                self.assertFalse(sess.is_dirty())
                self.assertTrue(os.path.isfile(sess.history_path))
                self.assertTrue(os.path.isfile(sess_path))
                with open(sess_path, "r", encoding="utf-8") as sf:
                    persisted = json.load(sf)
                self.assertEqual(len(persisted.get("plates") or []), 1)
                self.assertEqual(persisted["plates"][0].get("id"), pid)
                self.assertEqual(persisted.get("active_plate_file"), sess.working_path)
                post_disk = assembly.load(sess.working_path, plate_num=1)
                self.assertAlmostEqual(post_disk["parts"][0]["center"][0], 152.0, places=2)
                self.assertAlmostEqual(post_disk["parts"][0]["center"][1], 112.0, places=2)
            finally:
                if orig_work_dir is None:
                    os.environ.pop("BAM_WORK_DIR", None)
                else:
                    os.environ["BAM_WORK_DIR"] = orig_work_dir

    def test_flush_error_does_not_hold_io_lock_during_notify(self):
        with tempfile.TemporaryDirectory() as td:
            src = os.path.join(td, "deadlock_check.3mf")
            _make_multi_subpart_3mf(src, plate1_xy=(128.0, 128.0))
            orig_work_dir = os.environ.get("BAM_WORK_DIR")
            os.environ["BAM_WORK_DIR"] = os.path.join(td, "work")
            try:
                lock_held_from_other_thread = []
                sess_ref = [None]

                def _on_save_change(session_obj, status):
                    if status.get("state") != "error":
                        return
                    # RLock is reentrant on the same thread; probe from a sibling thread to prove it is NOT held.
                    result = []

                    def _probe():
                        acquired = session_obj._io_lock.acquire(blocking=False)
                        if acquired:
                            session_obj._io_lock.release()
                        result.append(not acquired)

                    th = threading.Thread(target=_probe)
                    th.start()
                    th.join(timeout=2.0)
                    lock_held_from_other_thread.append(result[0] if result else True)

                sess = plate_ops.PlateWorkingSession(src, on_save_state_change=_on_save_change)
                sess_ref[0] = sess
                sess.transform_parts(
                    1,
                    [{"object_id": "10", "instance_id": "0", "dx_mm": 10.0, "dy_mm": 0.0}],
                    defer_disk=True,
                )
                if sess._flush_timer is not None:
                    sess._flush_timer.cancel()

                orig_replace = plate_ops.os.replace
                def _boom_replace(a, b):
                    if b == sess.working_path:
                        raise OSError("simulated atomic replace failure")
                    return orig_replace(a, b)
                plate_ops.os.replace = _boom_replace
                try:
                    with self.assertRaises(OSError):
                        sess.flush_to_disk(wait=True)
                finally:
                    plate_ops.os.replace = orig_replace

                self.assertEqual(lock_held_from_other_thread, [False])
                self.assertEqual(sess.save_state, "error")
            finally:
                if orig_work_dir is None:
                    os.environ.pop("BAM_WORK_DIR", None)
                else:
                    os.environ["BAM_WORK_DIR"] = orig_work_dir

    def test_generic_3mf_promotion_preserves_bed_colors_and_adds_bambu_headers(self):
        with tempfile.TemporaryDirectory() as td:
            src = os.path.join(td, "generic_grid.3mf")
            _make_multi_subpart_3mf(src, plate1_xy=(222.0, 222.0))
            with zipfile.ZipFile(src, "r") as zin:
                entries = {n: zin.read(n) for n in zin.namelist()}
            entries["Metadata/project_settings.config"] = (
                '{"filament_colour":["#3B82F6","#F97316"],"filament_type":["PLA","PLA"],"curr_bed_type":"Textured PEI Plate"}'
            ).encode("utf-8")
            with zipfile.ZipFile(src, "w", compression=zipfile.ZIP_DEFLATED) as zout:
                for fn, data in entries.items():
                    zout.writestr(fn, data)

            out_dir = os.path.join(td, "work")
            os.makedirs(out_dir, exist_ok=True)
            sys_dir = slicer._bambu_system_profile_dir()
            promo_path, eff_settings, eff_filaments, orig_colors = slicer._default_cli_presets_for_unconfigured_3mf(
                src, out_dir
            )
            if sys_dir:
                self.assertNotEqual(promo_path, src)
                self.assertTrue(os.path.isfile(promo_path))
                self.assertEqual(orig_colors, ["#3B82F6", "#F97316"])
                self.assertEqual(len(eff_filaments), 2)
                with zipfile.ZipFile(promo_path, "r") as zp:
                    m_xml = zp.read("3D/3dmodel.model").decode("utf-8")
                    self.assertIn('name="BambuStudio:3mfVersion"', m_xml)
                    self.assertIn('name="Application"', m_xml)
                    p_cfg = json.loads(zp.read("Metadata/project_settings.config").decode("utf-8"))
                    self.assertEqual(p_cfg.get("curr_bed_type"), "Textured PEI Plate")
                    self.assertEqual(p_cfg.get("filament_colour"), ["#3B82F6", "#F97316"])
                    self.assertIn("256x256", p_cfg.get("printable_area") or [])
                    self.assertEqual(p_cfg.get("enable_prime_tower"), "1")
                    self.assertTrue(p_cfg.get("printer_settings_id"))
                    self.assertTrue(p_cfg.get("nozzle_diameter"))
                # Distinct per-slot filament JSONs keep colors separate so CLI does not collapse them
                with open(eff_filaments[0], "r", encoding="utf-8") as fh0:
                    f0 = json.load(fh0)
                with open(eff_filaments[1], "r", encoding="utf-8") as fh1:
                    f1 = json.load(fh1)
                self.assertEqual(f0.get("filament_colour"), ["#3B82F6"])
                self.assertEqual(f1.get("filament_colour"), ["#F97316"])
                self.assertNotEqual(f0.get("name"), f1.get("name"))
                p2, s2, f2, c2 = slicer._default_cli_presets_for_unconfigured_3mf(promo_path, out_dir)
                self.assertEqual(p2, promo_path)
                self.assertIsNone(s2)
                self.assertIsNone(f2)
                self.assertEqual(c2, [])

    def test_prime_tower_compute_collision_autofix_and_xml_toggle(self):
        # Single-color plate: enabled by default, but not needed/active
        one_color = [{"id": "p1", "object_id": "1", "name": "Part A", "extruder": 1, "bbox": [20, 220, 0, 44, 240, 12]}]
        pt1 = layout.compute_prime_tower(one_color, cfg={}, plate_num=1)
        self.assertTrue(pt1["enabled"])
        self.assertFalse(pt1["needed"])
        self.assertFalse(pt1["active"])
        self.assertEqual(layout.detect_plate_violations(one_color, prime_tower=pt1), [])

        # Multi-color plate: active, height = 2nd-tallest extruder Z, detects collision at default (15, 220)
        two_color = [
            {"id": "p1", "object_id": "1", "name": "Hex Nut #31", "extruder": 1, "bbox": [20, 212, 0, 44, 232, 9]},
            {"id": "p2", "object_id": "2", "name": "Gear Hub #02", "extruder": 2, "bbox": [110, 110, 0, 140, 140, 24]},
        ]
        pt2 = layout.compute_prime_tower(two_color, cfg={}, plate_num=1)
        self.assertTrue(pt2["active"])
        self.assertAlmostEqual(pt2["height_mm"], 9.0, places=2)
        viols = layout.detect_plate_violations(two_color, prime_tower=pt2)
        self.assertEqual(len(viols), 1)
        self.assertEqual(viols[0]["kind"], "prime_tower_collision")
        self.assertEqual(viols[0]["part_name"], "Hex Nut #31")

        # Autofix moves colliding part cleanly out of the prime tower footprint
        fixes = layout.compute_autofix_transforms(two_color, prime_tower=pt2)
        self.assertEqual(len(fixes), 1)
        moved_p1 = dict(two_color[0])
        dx = fixes[0]["dx_mm"]
        dy = fixes[0]["dy_mm"]
        moved_p1["bbox"] = [20 + dx, 212 + dy, 0, 44 + dx, 232 + dy, 9]
        self.assertEqual(layout.detect_plate_violations([moved_p1, two_color[1]], prime_tower=pt2), [])

        # Instant XML toggle + Undo/Redo on WorkspaceHub preserves geometry_sig
        with tempfile.TemporaryDirectory() as td:
            src = os.path.join(td, "pt_toggle.3mf")
            _make_multi_subpart_3mf(src, plate1_xy=(32.0, 222.0))
            hub = server.WorkspaceHub()
            hub._schedule_save_session = lambda immediate=False: None
            hub.broadcast = lambda *a, **kw: None
            hub.orchestrator.cancel_slice = lambda **kw: None
            hub.open_file(src, world="print")
            pid = hub.plates[0]["id"]
            geo0 = hub.snapshot_state()["geometry_sig"]
            pm0 = hub.print_meta(pid)
            self.assertTrue(pm0["prime_tower"]["enabled"])

            r_off = hub.plate_edit("prime_tower", {"plate_id": pid, "enabled": False})
            self.assertTrue(r_off["ok"])
            self.assertEqual(r_off["state"]["geometry_sig"], geo0)
            self.assertFalse(hub.print_meta(pid)["prime_tower"]["enabled"])

            r_undo = hub.plate_edit("undo", {"plate_id": pid})
            self.assertEqual(r_undo["state"]["geometry_sig"], geo0)
            self.assertTrue(hub.print_meta(pid)["prime_tower"]["enabled"])

            r_redo = hub.plate_edit("redo", {"plate_id": pid})
            self.assertEqual(r_redo["state"]["geometry_sig"], geo0)
            self.assertFalse(hub.print_meta(pid)["prime_tower"]["enabled"])

        # Regression: single rigid multi-color object (multiple sub-parts sharing object_id) colliding
        # with prime tower must preserve extruders in _known_parts_from_mesh and Auto-Fix cleanly!
        mesh_multi_sub = {
            "parts": [
                {"id": "p1_5_1", "object_id": "5", "name": "base", "extruder": 1, "color_hex": "#111111", "bbox": [14.5, 14.5, 0.0, 241.2, 241.3, 7.0],
                 "hull_2d": [(128.0, 14.5), (208.0, 48.0), (241.2, 128.0), (208.0, 208.0), (128.0, 241.3), (48.0, 208.0), (14.5, 128.0), (48.0, 48.0)]},
                {"id": "p2_5_2", "object_id": "5", "name": "stripe", "extruder": 2, "color_hex": "#38BDF8", "bbox": [14.5, 14.5, 2.8, 241.2, 241.3, 4.2]},
            ]
        }
        grouped = server.WorkspaceHub._known_parts_from_mesh(mesh_multi_sub)
        self.assertEqual(len(grouped), 1)
        self.assertEqual(sorted(grouped[0]["extruders"]), [1, 2])
        pt_g = layout.compute_prime_tower(grouped, cfg={"enable_prime_tower": "1", "wipe_tower_x": ["26"], "wipe_tower_y": ["206"]}, plate_num=1)
        self.assertTrue(pt_g["active"])
        self.assertTrue(layout.detect_plate_violations(grouped, prime_tower=pt_g))
        fixes_g = layout.compute_autofix_transforms(grouped, issue_part_ids=["p1_5_1"], prime_tower=pt_g)
        self.assertEqual(len(fixes_g), 1)
        self.assertGreater(abs(fixes_g[0]["dx_mm"]) + abs(fixes_g[0]["dy_mm"]), 0.5)

    def test_parse_cli_wipe_tower_conflict(self):
        stderr = (
            "[2026-12-23 14:08:59.632] [error] [Print.cpp:2820 process] "
            "gcode path conflicts found between WipeTower and Hex Nut #31\n"
            "[2026-12-23 14:08:59.632] [error] [BambuStudio.cpp:8161 run] plate 1: found slicing result conflict!\n"
        )
        c = slicer._parse_cli_conflict("", stderr)
        self.assertIsNotNone(c)
        self.assertEqual(c["kind"], "prime_tower_collision")
        self.assertEqual(c["part_name"], "Hex Nut #31")
        msg = slicer._format_cli_failure({}, "", stderr, None, 155)
        self.assertEqual(msg, "Prime tower collides with Hex Nut #31")

    def test_prime_tower_bambu_rib_wall_classic_and_sliced_override(self):
        # 1. Rib-wall tower (BambuStudio 2.x default): ignores prime_tower_width=60 and builds square tower!
        bird = [{
            "id": "p1", "object_id": "1", "name": "Bird", "extruder": 1,
            "extruders": [1, 2, 3, 4, 5, 6],
            "bbox": [65.0, 48.0, 0.0, 201.0, 220.0, 158.4],
        }]
        rib_cfg = {
            "enable_prime_tower": "1",
            "prime_tower_rib_wall": "1",
            "prime_tower_rib_width": "8",
            "prime_tower_width": "60",
            "prime_tower_brim_width": "3",
            "prime_tower_infill_gap": "150%",
            "filament_prime_volume": ["30", "30", "30", "30", "30", "30"],
            "layer_height": "0.2",
            "wipe_tower_x": ["191.459"],
            "wipe_tower_y": ["31.9022"],
        }
        pt_rib = layout.compute_prime_tower(bird, cfg=rib_cfg, plate_num=1)
        self.assertTrue(pt_rib["active"])
        self.assertEqual(pt_rib["source"], "estimate")
        # volume = 30 * 5 = 150 -> vol_depth = sqrt(150/0.2*1.5) = 33.54 -> side = 8/sqrt(2) + 33.54 = 39.20
        self.assertAlmostEqual(pt_rib["width_mm"], pt_rib["depth_mm"], places=2)
        self.assertAlmostEqual(pt_rib["width_mm"], 39.2, delta=0.2)
        self.assertAlmostEqual(pt_rib["rect_mm"][0], 191.46, places=2)
        self.assertAlmostEqual(pt_rib["rect_mm"][1], 31.90, places=2)

        # 2. Classic rectangular tower (prime_tower_rib_wall=0) honors prime_tower_width=60 & auto-brim (-1)
        classic_cfg = dict(rib_cfg, prime_tower_rib_wall="0", prime_tower_brim_width="-1")
        pt_cl = layout.compute_prime_tower(bird, cfg=classic_cfg, plate_num=1)
        self.assertAlmostEqual(pt_cl["width_mm"], 60.0, places=2)
        # Height 158.4mm -> min_depth_per_height = 20 + 58.4/150*20 = 27.79mm > vol/(0.2*60)*1.5 = 18.75mm
        self.assertAlmostEqual(pt_cl["depth_mm"], 27.79, delta=0.2)
        self.assertAlmostEqual(pt_cl["brim_mm"], 8.0, places=2)

        # 3. Ground-truth extraction from parsed G-code (exact gcode_inspect.parser 14-tuple layout!)
        def _pt_seg(x0, y0, x1, y1, feat="Prime tower"):
            return (x0, y0, x1, y1, 0.8, 90.0, feat, "", 0, 0.0, 10.0, 220.0, 100.0, 0.2)

        parsed = {
            "layer_nums": [1, 2, 10, 50, 100, 150],
            "layers": {
                1: {"z": 0.2, "height": 0.2, "segs": [_pt_seg(188.4, 28.9, 233.5, 69.0)]},
                2: {"z": 0.4, "height": 0.2, "segs": [_pt_seg(190.1, 30.5, 231.8, 67.3)]},
                10: {"z": 2.0, "height": 0.2, "segs": [_pt_seg(191.5, 31.9, 230.5, 65.9)]},
                50: {"z": 10.0, "height": 0.2, "segs": [_pt_seg(191.5, 31.9, 230.5, 65.9)]},
                100: {"z": 20.0, "height": 0.2, "segs": [_pt_seg(191.5, 31.9, 230.5, 50.0)]},
                150: {"z": 30.0, "height": 0.2, "segs": [_pt_seg(191.5, 31.9, 230.5, 50.0)]},
            },
        }
        actual = layout.extract_sliced_prime_tower(parsed)
        self.assertIsNotNone(actual)
        self.assertEqual(actual["source"], "slice")
        self.assertAlmostEqual(actual["width_mm"], 39.0, places=1)
        self.assertAlmostEqual(actual["depth_mm"], 34.0, places=1)
        self.assertAlmostEqual(actual["height_mm"], 30.0, places=2)
        self.assertAlmostEqual(actual["brim_rect_mm"][0], 188.4, places=1)
        self.assertEqual(len(actual["tiers"]), 2)
        self.assertAlmostEqual(actual["tiers"][0]["z0"], 0.0, places=2)
        self.assertAlmostEqual(actual["tiers"][0]["z1"], 10.0, places=2)
        self.assertAlmostEqual(actual["tiers"][1]["z1"], 30.0, places=2)

        # Merging sliced_tower into compute_prime_tower snaps 1:1 to sliced ground truth
        pt_snap = layout.compute_prime_tower(bird, cfg=rib_cfg, plate_num=1, sliced_tower=actual)
        self.assertEqual(pt_snap["source"], "slice")
        self.assertAlmostEqual(pt_snap["width_mm"], 39.0, places=1)
        self.assertAlmostEqual(pt_snap["depth_mm"], 34.0, places=1)
        self.assertAlmostEqual(pt_snap["height_mm"], 30.0, places=2)
        self.assertEqual(len(pt_snap["tiers"]), 2)

    def test_autofix_two_pass_360_tight_fit(self):
        # Asymmetric large polygon (230mm x 248mm with a deep chamfer ONLY at bottom-right):
        # starts oriented colliding with the back-left prime tower; only rotating ~180° (placing
        # the chamfer around the prime tower while shifting x clear of cutter zone) fits!
        pts = [
            (10.0, 4.0), (110.0, 4.0), (240.0, 134.0),
            (240.0, 252.0), (10.0, 252.0),
        ]
        part = {
            "id": "p1_big_asym",
            "object_id": "99",
            "name": "AsymHelmet",
            "hull_2d": [[x, y] for x, y in pts],
            "bbox": [10.0, 4.0, 0.0, 240.0, 252.0, 120.0],
            "center": [125.0, 128.0, 60.0],
            "hidden": False,
            "parked": False,
        }
        pt_info = {
            "active": True,
            "rect_mm": [10.0, 196.0, 60.0, 246.0],
            "brim_rect_mm": [2.0, 188.0, 68.0, 254.0],
            "height_mm": 120.0,
        }
        self.assertGreater(len(layout.detect_plate_violations([part], prime_tower=pt_info)), 0)
        fixes = layout.compute_autofix_transforms([part], prime_tower=pt_info)
        self.assertEqual(len(fixes), 1)
        fx = fixes[0]
        self.assertTrue(
            layout._verify_autofix_candidate_clear(
                part, fx["x_mm"], fx["y_mm"], fx["rot_z_deg"],
                layout.DEFAULT_BED_MM, layout.DEFAULT_EXCLUDE_MM, pt_info,
            )
        )

    def test_extract_mesh_model_filaments_includes_painted_colors(self):
        mesh = {
            "filament_colours": ["#FFFFFF", "#000000"],
            "filament_types": ["PLA", "PLA"],
            "filament_settings_id": ["Generic PLA - aux off", "Generic PLA - black"],
        }
        # 1. Explicit paint_extruders (from assembly.load)
        parts_ext = [{
            "id": "p1_3_1",
            "extruder": 1,
            "material": "PLA",
            "color_hex": "#FFFFFF",
            "filament": "Generic PLA - aux off",
            "paint_colors": ["#FFFFFF", "#000000"],
            "paint_extruders": [1, 2],
            "hidden": False,
            "parked": False,
        }]
        fils = server.WorkspaceHub._extract_mesh_model_filaments(mesh, parts_ext)
        self.assertEqual([f["extruder"] for f in fils], [1, 2])
        self.assertEqual([f["hex"] for f in fils], ["#FFFFFF", "#000000"])
        self.assertEqual(fils[1]["name"], "Generic PLA - black")

        # 2. Fallback when only paint_colors is present (legacy/cached mesh)
        parts_col = [{k: v for k, v in parts_ext[0].items() if k != "paint_extruders"}]
        fils2 = server.WorkspaceHub._extract_mesh_model_filaments(mesh, parts_col)
        self.assertEqual([f["extruder"] for f in fils2], [1, 2])
        self.assertEqual([f["hex"] for f in fils2], ["#FFFFFF", "#000000"])


if __name__ == "__main__":
    unittest.main()
