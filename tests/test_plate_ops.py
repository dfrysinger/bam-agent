#!/usr/bin/env python3
"""Deterministic checks for workspace/plate_ops.py (CHK-02 / I1 / AC-1..AC-3)."""
import hashlib
import os
import sys
import tempfile
import unittest
import zipfile

REPO = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
if REPO not in sys.path:
    sys.path.insert(0, REPO)

from workspace import assembly, layout, plate_ops


def _box_mesh(x0, y0, z0, x1, y1, z1):
    verts = [
        (x0, y0, z0), (x1, y0, z0), (x1, y1, z0), (x0, y1, z0),
        (x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1),
    ]
    tris = [
        (0, 2, 1), (0, 3, 2), (4, 5, 6), (4, 6, 7),
        (0, 1, 5), (0, 5, 4), (2, 3, 7), (2, 7, 6),
        (0, 4, 7), (0, 7, 3), (1, 2, 6), (1, 6, 5),
    ]
    return verts, tris


def _sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        h.update(f.read())
    return h.hexdigest()


class TestPlateOps(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.src = os.path.join(self.td.name, "fixture.3mf")
        v1, t1 = _box_mesh(40, 40, 0, 100, 90, 15)
        v2, t2 = _box_mesh(130, 40, 0, 190, 90, 15)
        assembly.write_assembly_3mf([
            {"name": "Crane Arm", "vertices": v1, "triangles": t1, "color_hex": "#E86A24"},
            {"name": "Base Plate", "vertices": v2, "triangles": t2, "color_hex": "#3DA5FF"},
        ], self.src, title="Fixture")
        self.src_hash = _sha256(self.src)

    def tearDown(self):
        self.td.cleanup()

    def test_source_immutability_and_full_plate_lifecycle(self):
        work_root = os.path.join(self.td.name, "work")
        sess = plate_ops.PlateWorkingSession(self.src, work_root=work_root)

        # 1. Transform part & undo/redo
        parts = sess.get_plate_parts(1)
        self.assertEqual(len(parts), 2)
        p0 = parts[0]
        orig_cx = p0["center"][0]
        sess.transform_parts(1, [{"part_id": p0["id"], "x_mm": 150.0, "y_mm": 160.0, "rot_z_deg": 45.0}])
        moved = [p for p in sess.get_plate_parts(1) if p["object_id"] == p0["object_id"]][0]
        self.assertAlmostEqual(moved["center"][0], 150.0, delta=0.5)
        self.assertAlmostEqual(moved["center"][1], 160.0, delta=0.5)

        u = sess.undo()
        self.assertTrue(u["ok"])
        restored = [p for p in sess.get_plate_parts(1) if p["object_id"] == p0["object_id"]][0]
        self.assertAlmostEqual(restored["center"][0], orig_cx, delta=0.5)
        r = sess.redo()
        self.assertTrue(r["ok"])

        # 2. Duplicate x5 with auto_pack=True -> unique object IDs, collision-free
        dup_res = sess.duplicate_parts(1, [p0["id"]], count=5, auto_pack=True)
        self.assertTrue(dup_res["ok"])
        self.assertEqual(dup_res["created"], 4)
        all_oids = []
        for pl in assembly.inspect_3mf_plates(sess.working_path):
            for p in sess.get_plate_parts(pl["plate_num"]):
                all_oids.append(p["object_id"])
        self.assertEqual(len(all_oids), len(set(all_oids)), "duplicate created colliding object IDs")
        self.assertEqual(len(all_oids), 6)

        # 3. Hide, bed-type (canonical Bambu Studio CLI enums; legacy UI aliases fail closed), create plate, move part, consolidate, delete
        with self.assertRaises(ValueError):
            sess.set_bed_type("Smooth PEI Plate / High Temp Plate")
        with self.assertRaises(ValueError):
            sess.set_bed_type("Cool Plate SuperTack")
        sess.set_bed_type("Supertack Plate")
        self.assertEqual(sess.get_bed_type(), "Supertack Plate")
        sess.set_bed_type("High Temp Plate")
        self.assertEqual(sess.get_bed_type(), "High Temp Plate")

        np = sess.create_plate("Plate 2")
        self.assertTrue(np["ok"])
        p1_parts = sess.get_plate_parts(1)
        sess.set_parts_visibility(1, [p1_parts[0]["id"]], hidden=True)
        self.assertIn(p1_parts[0]["object_id"], sess.get_skip_object_ids(1))
        sess.set_parts_visibility(1, [p1_parts[0]["id"]], hidden=False)

        sess.move_parts_to_plate(1, [p1_parts[0]["id"]], np["plate_num"])
        self.assertEqual(len(sess.get_plate_parts(np["plate_num"])), 1)

        cons = sess.consolidate()
        self.assertTrue(cons["ok"])
        self.assertEqual(cons["plates_after"], 1)

        # 4. Invariant I1: original source .3mf is byte-for-byte untouched!
        self.assertEqual(_sha256(self.src), self.src_hash)

    def test_overflow_parked_duplicate_does_not_block_legal_plate(self):
        # Create a huge 210x210 part that fills the bed so a 2nd copy with auto_pack=False MUST park off-bed
        big_src = os.path.join(self.td.name, "big.3mf")
        vb, tb = _box_mesh(23, 23, 0, 233, 233, 15)
        assembly.write_assembly_3mf([
            {"name": "Giant Tray", "vertices": vb, "triangles": tb, "color_hex": "#E86A24"},
        ], big_src)
        sess = plate_ops.PlateWorkingSession(big_src, work_root=os.path.join(self.td.name, "work_big"))
        parts = sess.get_plate_parts(1)
        res = sess.duplicate_parts(1, [parts[0]["id"]], count=2, auto_pack=False)
        self.assertEqual(res["parked_count"], 1)

        after = sess.get_plate_parts(1)
        self.assertEqual(len(after), 2)
        parked_parts = [p for p in after if p["parked"]]
        self.assertEqual(len(parked_parts), 1)
        # Parked copy is automatically in skip_objects and excluded from blocking off-bed violations!
        self.assertIn(parked_parts[0]["object_id"], sess.get_skip_object_ids(1))
        self.assertEqual(layout.detect_plate_violations(after), [])

        # Multi-copy parked overflow on a 180mm square must NOT shift legal original off-bed!
        src2 = os.path.join(self.td.name, "big_sq.3mf")
        vb2, tb2 = _box_mesh(38, 38, 0, 218, 218, 12)
        assembly.write_assembly_3mf(
            [{"name": "BigSquare", "vertices": vb2, "triangles": tb2, "color_hex": "#3DA5FF"}],
            src2, title="BigSq",
        )
        sess2 = plate_ops.PlateWorkingSession(src2, work_root=os.path.join(self.td.name, "work_sq"))
        b0 = sess2.get_plate_parts(1)[0]
        sess2.duplicate_parts(1, [b0["id"]], count=3, auto_pack=False)
        after2 = sess2.get_plate_parts(1)
        self.assertEqual(len([p for p in after2 if p.get("parked")]), 2)
        self.assertEqual(layout.detect_plate_violations(after2), [])

        # Auto-pack duplicate on Plate 2 keeps clones on Plate 2's grid cell (not Plate 1!)
        sess3 = plate_ops.PlateWorkingSession(self.src, work_root=os.path.join(self.td.name, "work_p2"))
        sess3.create_plate("Plate 2")
        p1_list = sess3.get_plate_parts(1)
        sess3.move_parts_to_plate(1, [p1_list[0]["id"]], 2)
        p2_part = sess3.get_plate_parts(2)[0]
        sess3.duplicate_parts(2, [p2_part["id"]], count=2, auto_pack=True)
        p2_after = sess3.get_plate_parts(2)
        self.assertEqual(len(p2_after), 2)
        self.assertEqual(layout.detect_plate_violations(p2_after), [])

    def test_unsafe_zip_traversal_rejected_fail_closed(self):
        bad_zip = os.path.join(self.td.name, "evil.3mf")
        with zipfile.ZipFile(bad_zip, "w") as z:
            z.writestr("../escape.txt", "pwned")
            z.writestr("3D/3dmodel.model", "<model/>")
        with self.assertRaises(plate_ops.Unsafe3MFError):
            plate_ops.validate_3mf_zip(bad_zip)

    def test_cross_3mf_import_inline_and_external_submodels_with_undo(self):
        # Build a second .3mf using Bambu Studio production-extension external 3D/Objects/object_1.model
        src_b = os.path.join(self.td.name, "external_sub.3mf")
        sub_model_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>\n'
            '<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">\n'
            ' <resources>\n'
            '  <object id="1" type="model">\n'
            '   <mesh>\n'
            '    <vertices>\n'
            '     <vertex x="0" y="0" z="0"/><vertex x="30" y="0" z="0"/><vertex x="30" y="25" z="0"/><vertex x="0" y="25" z="0"/>\n'
            '     <vertex x="0" y="0" z="10"/><vertex x="30" y="0" z="10"/><vertex x="30" y="25" z="10"/><vertex x="0" y="25" z="10"/>\n'
            '    </vertices>\n'
            '    <triangles>\n'
            '     <triangle v1="0" v2="2" v3="1"/><triangle v1="0" v2="3" v3="2"/>\n'
            '     <triangle v1="4" v2="5" v3="6"/><triangle v1="4" v2="6" v3="7"/>\n'
            '     <triangle v1="0" v2="1" v3="5"/><triangle v1="0" v2="5" v3="4"/>\n'
            '     <triangle v1="2" v2="3" v3="7"/><triangle v1="2" v2="7" v3="6"/>\n'
            '     <triangle v1="0" v2="4" v3="7"/><triangle v1="0" v2="7" v3="3"/>\n'
            '     <triangle v1="1" v2="2" v3="6"/><triangle v1="1" v2="6" v3="5"/>\n'
            '    </triangles>\n'
            '   </mesh>\n'
            '  </object>\n'
            ' </resources>\n'
            ' <build/>\n'
            '</model>\n'
        )
        root_model_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>\n'
            '<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" '
            'xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">\n'
            ' <resources>\n'
            '  <object id="5" type="model">\n'
            '   <components><component p:path="/3D/Objects/object_1.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 0"/></components>\n'
            '  </object>\n'
            ' </resources>\n'
            ' <build><item objectid="5" transform="1 0 0 0 1 0 0 0 1 60 60 0"/></build>\n'
            '</model>\n'
        )
        ms_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>\n'
            '<config>\n'
            ' <object id="5"><metadata key="name" value="Imported Bracket"/><metadata key="extruder" value="1"/>'
            '<part id="1" subtype="normal_part"><metadata key="name" value="Imported Bracket"/></part></object>\n'
            ' <plate><metadata key="plater_id" value="1"/><metadata key="plater_name" value="Plate 1"/>'
            '<model_instance><metadata key="object_id" value="5"/><metadata key="instance_id" value="0"/></model_instance></plate>\n'
            '</config>\n'
        )
        rels_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>\n'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n'
            ' <Relationship Target="/3D/Objects/object_1.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n'
            '</Relationships>\n'
        )
        with zipfile.ZipFile(src_b, "w", compression=zipfile.ZIP_DEFLATED) as z:
            z.writestr("3D/3dmodel.model", root_model_xml)
            z.writestr("3D/Objects/object_1.model", sub_model_xml)
            z.writestr("3D/_rels/3dmodel.model.rels", rels_xml)
            z.writestr("Metadata/model_settings.config", ms_xml)
            z.writestr("Metadata/project_settings.config", '{"filament_colour":["#FF5500"],"filament_type":["PLA"]}')
        src_b_hash = _sha256(src_b)

        dst_sess = plate_ops.PlateWorkingSession(self.src, work_root=os.path.join(self.td.name, "work_dst"))
        self.assertEqual(len(dst_sess.get_plate_parts(1)), 2)

        res = dst_sess.import_from_3mf(src_b, 1, 1, auto_pack=True)
        self.assertTrue(res["ok"])
        self.assertEqual(res["imported"], 1)

        # Destination now has all 3 parts cleanly loaded & packed with zero violations, and external submodel registered in rels!
        merged_parts = dst_sess.get_plate_parts(1)
        self.assertEqual(len(merged_parts), 3)
        self.assertEqual(layout.detect_plate_violations(merged_parts), [])
        self.assertTrue(len(res.get("moved_objects") or []) >= 3)
        with zipfile.ZipFile(dst_sess.working_path, "r") as z:
            names = set(z.namelist())
            self.assertIn("3D/_rels/3dmodel.model.rels", names)
            imp_models = [n for n in names if n.startswith("3D/Objects/imp_")]
            self.assertEqual(len(imp_models), 1)
            self.assertIn("/" + imp_models[0], z.read("3D/_rels/3dmodel.model.rels").decode("utf-8"))
            # Verify globally unique object IDs across 3dmodel.model AND all 3D/Objects/*.model (Bambu Studio requirement!)
            import xml.etree.ElementTree as ET
            seen_ids = set()
            for fn in ["3D/3dmodel.model"] + [n for n in names if n.startswith("3D/Objects/") and n.endswith(".model")]:
                root = ET.fromstring(z.read(fn))
                for ch in root:
                    if ch.tag.endswith("resources"):
                        for obj in ch:
                            if obj.tag.endswith("object") and obj.get("id"):
                                oid = obj.get("id")
                                self.assertNotIn(oid, seen_ids, "duplicate global object id %s in %s" % (oid, fn))
                                seen_ids.add(oid)

        # Neither original source .3mf was touched (Invariant I1)
        self.assertEqual(_sha256(self.src), self.src_hash)
        self.assertEqual(_sha256(src_b), src_b_hash)

        # Single undo restores destination back to original 2 parts!
        u = dst_sess.undo()
        self.assertTrue(u["ok"])
        self.assertEqual(len(dst_sess.get_plate_parts(1)), 2)

    def test_multi_subpart_object_stays_rigid_on_consolidate_and_renders_thumb(self):
        # Build a .3mf where ONE build-plate object (id="5") has 2 large multi-color sub-parts
        # (like a 210mm disc + inner inlay ring). Previously consolidate treated them as 2 separate
        # 210mm objects, splitting object 5 across two plates and kicking it off Plate 1!
        src_multi = os.path.join(self.td.name, "multi_subpart.3mf")
        v_outer, t_outer = _box_mesh(0, 0, 0, 190, 190, 6)
        v_inlay, t_inlay = _box_mesh(20, 20, 4, 170, 170, 7)

        def _mesh_xml(verts, tris):
            vs = "".join('<vertex x="%g" y="%g" z="%g"/>' % v for v in verts)
            ts = "".join('<triangle v1="%d" v2="%d" v3="%d"/>' % t for t in tris)
            return "<mesh><vertices>%s</vertices><triangles>%s</triangles></mesh>" % (vs, ts)

        sub_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>\n'
            '<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">\n'
            ' <resources>\n'
            '  <object id="1" type="model">%s</object>\n'
            '  <object id="2" type="model">%s</object>\n'
            ' </resources><build/>\n'
            '</model>\n'
        ) % (_mesh_xml(v_outer, t_outer), _mesh_xml(v_inlay, t_inlay))
        root_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>\n'
            '<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" '
            'xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">\n'
            ' <resources>\n'
            '  <object id="5" type="model"><components>\n'
            '   <component p:path="/3D/Objects/object_1.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>\n'
            '   <component p:path="/3D/Objects/object_1.model" objectid="2" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>\n'
            '  </components></object>\n'
            ' </resources>\n'
            ' <build><item objectid="5" transform="1 0 0 0 1 0 0 0 1 33 33 0"/></build>\n'
            '</model>\n'
        )
        ms_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>\n'
            '<config>\n'
            ' <object id="5"><metadata key="name" value="Big Base"/>'
            '<part id="1" subtype="normal_part"><metadata key="name" value="base"/><metadata key="extruder" value="1"/></part>'
            '<part id="2" subtype="normal_part"><metadata key="name" value="inlay"/><metadata key="extruder" value="2"/></part></object>\n'
            ' <plate><metadata key="plater_id" value="1"/><metadata key="plater_name" value="Plate 1"/>'
            '<model_instance><metadata key="object_id" value="5"/><metadata key="instance_id" value="0"/></model_instance></plate>\n'
            ' <plate><metadata key="plater_id" value="2"/><metadata key="plater_name" value="Plate 2"/></plate>\n'
            '</config>\n'
        )
        rels_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>\n'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n'
            ' <Relationship Target="/3D/Objects/object_1.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n'
            '</Relationships>\n'
        )
        with zipfile.ZipFile(src_multi, "w", compression=zipfile.ZIP_DEFLATED) as z:
            z.writestr("3D/3dmodel.model", root_xml)
            z.writestr("3D/Objects/object_1.model", sub_xml)
            z.writestr("3D/_rels/3dmodel.model.rels", rels_xml)
            z.writestr("Metadata/model_settings.config", ms_xml)
            z.writestr("Metadata/project_settings.config", '{"filament_colour":["#161616","#00B1B7"],"filament_type":["PLA","PLA"]}')

        # Small 25x25 part in a second .3mf
        small_src = os.path.join(self.td.name, "small_part.3mf")
        vs, ts = _box_mesh(40, 40, 0, 65, 65, 10)
        assembly.write_assembly_3mf([{"name": "Small Clip", "vertices": vs, "triangles": ts, "color_hex": "#E86A24"}], small_src)

        sess = plate_ops.PlateWorkingSession(src_multi, work_root=os.path.join(self.td.name, "work_multi"))
        # Grouped layout sees 1 rigid multi-color object (with 2 subparts), NOT 2 separate objects!
        objs_before = sess.get_plate_parts(1)
        self.assertEqual(len(objs_before), 1)
        self.assertTrue(objs_before[0]["multi_color"])

        res = sess.import_from_3mf(small_src, 1, 1, auto_pack=True)
        self.assertTrue(res["ok"])
        self.assertEqual(res["plates_after"], 1)

        plates_after = assembly.inspect_3mf_plates(sess.working_path)
        self.assertEqual(len(plates_after), 1)
        self.assertEqual(plates_after[0]["plate_num"], 1)
        self.assertEqual(plates_after[0]["object_count"], 2)
        self.assertEqual(plates_after[0]["thumb_file"], "Metadata/plate_1_small.png")

        objs_after = sess.get_plate_parts(1)
        self.assertEqual(len(objs_after), 2)
        self.assertEqual(layout.detect_plate_violations(objs_after), [])
        with zipfile.ZipFile(sess.working_path, "r") as z:
            png = z.read("Metadata/plate_1_small.png")
            self.assertTrue(png.startswith(b"\x89PNG"))

    def test_consolidate_empty_plates_and_bulk_delete(self):
        sess = plate_ops.PlateWorkingSession(self.src, work_root=os.path.join(self.td.name, "work_empty"))
        p2 = sess.create_plate()["plate_num"]
        p3 = sess.create_plate()["plate_num"]
        p4 = sess.create_plate()["plate_num"]
        self.assertEqual(len(assembly.inspect_3mf_plates(sess.working_path)), 4)

        # Consolidating multiple empty plates collapses them to 1 empty plate
        res = sess.consolidate(plate_nums=[p2, p3, p4])
        self.assertTrue(res["ok"])
        self.assertEqual(res["plates_before"], 3)
        self.assertEqual(res["plates_after"], 1)
        self.assertEqual(res["plate_nums"], [p2])
        pnums = [p["plate_num"] for p in assembly.inspect_3mf_plates(sess.working_path)]
        self.assertEqual(pnums, [1, p2])

        # Atomic bulk delete removes multiple empty plates in 1 commit
        p5 = sess.create_plate()["plate_num"]
        dres = sess.delete_plates([p2, p5])
        self.assertTrue(dres["ok"])
        self.assertEqual(sorted(dres["deleted_plates"]), sorted([p2, p5]))
        self.assertEqual([p["plate_num"] for p in assembly.inspect_3mf_plates(sess.working_path)], [1])

    def test_validate_3mf_zip_allow_gcode_only_min_save(self):
        from workspace import threemf

        # 1. --min-save .gcode.3mf omits 3D/3dmodel.model and only contains Metadata/plate_1.gcode
        min_save_path = os.path.join(self.td.name, "min_save.gcode.3mf")
        with zipfile.ZipFile(min_save_path, "w", compression=zipfile.ZIP_DEFLATED) as z:
            z.writestr("Metadata/plate_1.gcode", "; total layer number: 10\nG28\n")

        with self.assertRaises(threemf.Unsafe3MFError):
            threemf.validate_3mf_zip(min_save_path, allow_gcode_only=False)
        self.assertTrue(threemf.validate_3mf_zip(min_save_path, allow_gcode_only=True))

        # 2. Path traversal must still be rejected even with allow_gcode_only=True
        trav_path = os.path.join(self.td.name, "traversal.gcode.3mf")
        with zipfile.ZipFile(trav_path, "w", compression=zipfile.ZIP_DEFLATED) as z:
            z.writestr("Metadata/plate_1.gcode", "G28\n")
            z.writestr("../escape.txt", "boom")
        with self.assertRaises(threemf.Unsafe3MFError):
            threemf.validate_3mf_zip(trav_path, allow_gcode_only=True)

        # 3. Symlinks must still be rejected even with allow_gcode_only=True
        sym_path = os.path.join(self.td.name, "symlink.gcode.3mf")
        with zipfile.ZipFile(sym_path, "w", compression=zipfile.ZIP_DEFLATED) as z:
            z.writestr("Metadata/plate_1.gcode", "G28\n")
            zi = zipfile.ZipInfo("Metadata/link")
            zi.external_attr = (0o120777 << 16)
            z.writestr(zi, "/etc/passwd")
        with self.assertRaises(threemf.Unsafe3MFError):
            threemf.validate_3mf_zip(sym_path, allow_gcode_only=True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
