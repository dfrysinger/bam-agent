#!/usr/bin/env python3
"""Deterministic checks for workspace/filaments.py (CHK-05 / AC-7)."""
import json
import os
import re
import sys
import tempfile
import unittest
import zipfile

REPO = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
if REPO not in sys.path:
    sys.path.insert(0, REPO)

from gui import slicer
from workspace import assembly, filaments


class TestFilamentProfiles(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.sys_dir = os.path.join(self.td.name, "sys")
        self.usr_dir = os.path.join(self.td.name, "usr")
        os.makedirs(self.sys_dir)
        os.makedirs(self.usr_dir)

        # Abstract base preset (instantiation == "false")
        with open(os.path.join(self.sys_dir, "fdm_filament_asa.json"), "w") as f:
            json.dump({
                "type": "filament",
                "name": "fdm_filament_asa",
                "instantiation": "false",
                "filament_type": ["ASA"],
                "nozzle_temperature": ["260"],
                "textured_plate_temp": ["100"],
                "filament_max_volumetric_speed": ["12"],
            }, f)

        # Concrete system preset inheriting base
        with open(os.path.join(self.sys_dir, "Bambu ASA.json"), "w") as f:
            json.dump({
                "type": "filament",
                "name": "Bambu ASA @BBL P1S",
                "instantiation": "true",
                "inherits": "fdm_filament_asa",
                "filament_vendor": ["Bambu Lab"],
            }, f)

        # Concrete user preset overriding nozzle temp
        with open(os.path.join(self.usr_dir, "My Tuned ASA.json"), "w") as f:
            json.dump({
                "type": "filament",
                "name": "My Tuned ASA",
                "instantiation": "true",
                "inherits": "Bambu ASA @BBL P1S",
                "nozzle_temperature": ["265"],
                "filament_vendor": ["Sunlu"],
            }, f)

        # Concrete PLA preset (should be filtered out when filtering material="ASA")
        with open(os.path.join(self.sys_dir, "Bambu PLA.json"), "w") as f:
            json.dump({
                "type": "filament",
                "name": "Bambu PLA Basic",
                "instantiation": "true",
                "filament_type": ["PLA"],
                "nozzle_temperature": ["220"],
                "textured_plate_temp": ["55"],
            }, f)

    def tearDown(self):
        self.td.cleanup()

    def test_inheritance_resolution_abstract_filter_and_material_filter(self):
        all_p = filaments.load_bambu_profiles(data_dirs=[(self.sys_dir, "system"), (self.usr_dir, "user")])
        names = [p["name"] for p in all_p]
        self.assertNotIn("fdm_filament_asa", names, "abstract base preset leaked")
        self.assertEqual(names[0], "My Tuned ASA", "user profile should sort first")

        asa_only = filaments.load_bambu_profiles(material="ASA", data_dirs=[(self.sys_dir, "system"), (self.usr_dir, "user")])
        self.assertEqual(len(asa_only), 2)
        tuned = asa_only[0]
        self.assertEqual(tuned["nozzle_temp"], 265)
        self.assertEqual(tuned["bed_temp"], 100)  # inherited through 2-level chain!
        self.assertEqual(tuned["max_volumetric_speed"], 12.0)

    def test_rfid_override_remain_sentinel_and_auto_match_warnings(self):
        # Bambu remain=-1 sentinel MUST become None (never -10g!)
        self.assertIsNone(filaments.remain_pct_to_grams(-1))
        self.assertIsNone(filaments.remain_pct_to_grams(None))
        self.assertEqual(filaments.remain_pct_to_grams(82), 820)

        ov_path = os.path.join(self.td.name, "overrides.json")
        filaments.save_ams_override("p1s", "A1", {"profile_id": "user-my-tuned-asa", "profile_name": "My Tuned ASA", "color_hex": "#000000"}, path=ov_path)
        filaments.save_ams_override("p1s", "A3", {"profile_id": "user-my-tuned-asa", "profile_name": "My Tuned ASA", "material": "ASA", "color_hex": "#5A6578", "name": "Sunlu Dark Grey"}, path=ov_path)

        raw_trays = [
            {"slot": "A1", "name": "Bambu Orange", "material": "ASA", "color_hex": "#E86A24", "remain_pct": 2, "is_rfid": True},
            {"slot": "A3", "name": "Generic", "material": "PLA", "color_hex": "#FFFFFF", "remain_pct": -1, "is_rfid": False},
            {"slot": "A2", "name": "Matte Black", "material": "PLA", "color_hex": "#222222", "remain_pct": 64, "is_rfid": True},
        ]
        merged = filaments.apply_ams_overrides(raw_trays, "p1s", overrides=filaments.load_ams_overrides(ov_path))
        a1 = next(t for t in merged if t["slot"] == "A1")
        a3 = next(t for t in merged if t["slot"] == "A3")
        # RFID tray preserves live color & grams while taking profile override!
        self.assertEqual(a1["color_hex"], "#E86A24")
        self.assertEqual(a1["remain_g"], 20)
        self.assertEqual(a1["profile_name"], "My Tuned ASA")
        # Non-RFID tray takes full override & has remain_g == None (from remain=-1)
        self.assertEqual(a3["color_hex"], "#5A6578")
        self.assertEqual(a3["material"], "ASA")
        self.assertIsNone(a3["remain_g"])

        # Auto-matching rules:
        # Model 0 (Orange ASA, 34g) -> A1 (Orange ASA, 20g) -> low_weight_warn=True, color_mismatch_warn=False
        # Model 1 (Sky Blue ASA, 24g) -> A3 (Dark Grey ASA, None) -> color_mismatch_warn=True, low_weight_warn=False
        model_fils = [
            {"model_idx": 0, "name": "Orange", "material": "ASA", "hex": "#E86A24", "total_g": 34.0},
            {"model_idx": 1, "name": "Sky Blue", "material": "ASA", "hex": "#3DA5FF", "total_g": 24.0},
        ]
        auto = filaments.auto_match_filaments(model_fils, merged)
        self.assertEqual(auto[0]["slot"], "A1")
        self.assertTrue(auto[0]["low_weight_warn"])
        self.assertFalse(auto[0]["color_mismatch_warn"])
        self.assertEqual(auto[1]["slot"], "A3")
        self.assertTrue(auto[1]["color_mismatch_warn"])
        self.assertFalse(auto[1]["low_weight_warn"], "remain=-1 non-RFID must NEVER raise low_weight_warn")

        # Manual pick suppresses color_mismatch_warn while keeping material_mismatch_warn on PLA!
        manual = filaments.auto_match_filaments(model_fils, merged, manual_picks={1: "A3"})
        self.assertFalse(manual[1]["color_mismatch_warn"])
        self.assertFalse(manual[1]["material_mismatch_warn"])
        manual_bad_mat = filaments.auto_match_filaments(model_fils, merged, manual_picks={1: "A2"})
        self.assertTrue(manual_bad_mat[1]["material_mismatch_warn"])

    def test_cli_load_filaments_override_smoke(self):
        """CHK-05 CLI smoke check: verify BambuStudio --load-filaments overrides nozzle temp in sliced G-code."""
        if os.environ.get("BAM_SKIP_LIVE_CLI") == "1":
            self.skipTest("BAM_SKIP_LIVE_CLI=1 set; skipping host BambuStudio CLI smoke check")
        if not os.path.isfile(slicer.BINARY):
            self.skipTest("BambuStudio CLI binary not installed on this host")
        from workspace import plate_ops

        # Build a tiny 20x20x4 mm box .3mf with a valid plate entry via PlateWorkingSession
        raw_src = os.path.join(self.td.name, "box.3mf")
        v = [(118, 118, 0), (138, 118, 0), (138, 138, 0), (118, 138, 0),
             (118, 118, 4), (138, 118, 4), (138, 138, 4), (118, 138, 4)]
        t = [(0, 2, 1), (0, 3, 2), (4, 5, 6), (4, 6, 7), (0, 1, 5), (0, 5, 4),
             (2, 3, 7), (2, 7, 6), (0, 4, 7), (0, 7, 3), (1, 2, 6), (1, 6, 5)]
        assembly.write_assembly_3mf([{"name": "Cube", "vertices": v, "triangles": t, "color_hex": "#E86A24"}], raw_src)
        sess = plate_ops.PlateWorkingSession(raw_src, work_root=os.path.join(self.td.name, "w"))
        sess.transform_parts(1, [{"object_id": "1001", "x_mm": 128.0, "y_mm": 128.0}])

        # Resolve host BambuStudio P1S machine + process + PLA filament chains
        base_data = os.path.expanduser(
            os.environ.get("BAM_STUDIO_DATA_DIR") or "~/Library/Application Support/BambuStudio"
        )
        bbl_dir = os.path.join(base_data, "system", "BBL")
        if not os.path.isdir(bbl_dir):
            self.skipTest("BambuStudio system profile directory not found")

        def _flatten(kind, name):
            folder = os.path.join(bbl_dir, kind)
            raw = {}
            for r, _, fs in os.walk(folder):
                for fn in fs:
                    if not fn.endswith(".json"):
                        continue
                    try:
                        with open(os.path.join(r, fn), encoding="utf-8") as fh:
                            d = json.load(fh)
                        if isinstance(d, dict) and d.get("name"):
                            raw[d["name"]] = d
                    except (OSError, ValueError):
                        pass
            if name not in raw:
                return None
            out = filaments._resolve_profile_chain(name, raw)
            out.pop("inherits", None)
            out.pop("include", None)
            out["instantiation"] = "true"
            return out

        m_cfg = _flatten("machine", "Bambu Lab P1S 0.4 nozzle")
        p_cfg = _flatten("process", "0.20mm Standard @BBL X1C")
        real_profiles = filaments.load_bambu_profiles(material="PLA")
        if not m_cfg or not p_cfg or not real_profiles:
            self.skipTest("Required BambuStudio P1S machine/process/PLA profiles not found")

        mj = os.path.join(self.td.name, "machine.json")
        pj = os.path.join(self.td.name, "process.json")
        with open(mj, "w", encoding="utf-8") as fh:
            json.dump(m_cfg, fh)
        with open(pj, "w", encoding="utf-8") as fh:
            json.dump(p_cfg, fh)

        prof = dict(real_profiles[0])
        prof["resolved"] = dict(prof["resolved"])
        prof["resolved"]["nozzle_temperature"] = ["237"]
        prof["resolved"]["nozzle_temperature_initial_layer"] = ["237"]
        prof_json = filaments.write_resolved_filament_json(prof, os.path.join(self.td.name, "override_pla.json"))

        out_3mf = os.path.join(self.td.name, "out.gcode.3mf")
        res = slicer.slice_file(sess.working_path, plate=1, out_path=out_3mf,
                                load_settings=[mj, pj], load_filaments=[prof_json])
        self.assertTrue(os.path.isfile(res["file"]))
        with zipfile.ZipFile(res["file"], "r") as z:
            gc = z.read("Metadata/plate_1.gcode").decode("utf-8", "replace")
        self.assertTrue(
            "M104 S237" in gc or "M109 S237" in gc or re.search(r"nozzle_temperature\s*=\s*237", gc),
            "CLI --load-filaments nozzle temp 237C did not appear in sliced G-code!"
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
