"""Regression tests for Print Drawer color matching, status caching, and fast filament derivation."""

import os
import sys
import time
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from workspace import filaments, printers, slice_summary


class TestPrintDrawerContext(unittest.TestCase):
    def test_perceptual_color_matching_no_false_warn_on_white_vs_light_grey(self):
        trays = [
            {"slot": "A1", "name": "Grey PLA", "material": "PLA", "color_hex": "#898989"},
            {"slot": "A2", "name": "White PLA", "material": "PLA", "color_hex": "#FFFFFF"},
            {"slot": "A3", "name": "Teal PLA", "material": "PLA", "color_hex": "#00B1B7"},
            {"slot": "A4", "name": "Black PLA", "material": "PLA", "color_hex": "#161616"},
        ]
        # Light grey (#D1D3D5) auto-matched to White (#FFFFFF) is visually close -> no `!` warning
        res = filaments.auto_match_filaments(
            [{"model_idx": 0, "name": "PLA", "material": "PLA", "hex": "#D1D3D5", "total_g": 100.0}],
            trays,
        )
        self.assertEqual(res[0]["slot"], "A2")
        self.assertFalse(res[0]["color_mismatch_warn"])

        # Pure red auto-matched against neutral/teal spools MUST still warn
        res_red = filaments.auto_match_filaments(
            [{"model_idx": 0, "name": "Red PLA", "material": "PLA", "hex": "#E02020", "total_g": 50.0}],
            trays,
        )
        self.assertTrue(res_red[0]["color_mismatch_warn"])

    def test_warm_stale_status_cache_never_sets_status_pending(self):
        mgr = printers.PrinterManager()
        mgr.refresh_status_async = lambda pr: True
        pr = {"id": "p1s-test", "name": "P1S", "model": "P1S"}
        mgr._last_status["p1s-test"] = (
            time.time() - 30.0,
            {"printer_id": "p1s-test", "connected": True, "state": "IDLE", "trays": []},
        )
        st = mgr.get_status_cached(pr, max_age_s=4.0)
        self.assertFalse(st["status_pending"])
        self.assertTrue(st["status_refreshing"])
        self.assertTrue(st["connected"])
        self.assertEqual(st["state"], "IDLE")

    def test_fast_slice_filaments_preserves_support_interface_before_full_summary(self):
        parsed = {
            "header": {},
            "config": {
                "filament_type": ["PETG", "PLA"],
                "filament_colour": ["#FFFFFF", "#D1D3D5"],
                "filament_settings_id": ["Bambu PETG Basic", "Bambu PLA Basic"],
            },
        }
        result_json = {
            "filaments": [
                {"id": 1, "used_g": 1.6},
                {"id": 2, "used_g": 119.3},
            ]
        }
        fils = slice_summary.fast_slice_filaments(parsed, result_json=result_json)
        self.assertEqual(len(fils), 2)
        self.assertEqual(fils[0]["material"], "PETG")
        self.assertEqual(fils[0]["total_g"], 1.6)
        self.assertEqual(fils[1]["material"], "PLA")
        self.assertEqual(fils[1]["total_g"], 119.3)

    def test_ams_tray_profile_resolution_and_override_display(self):
        import json as _json
        import tempfile as _tempfile
        with _tempfile.TemporaryDirectory() as td:
            sys_dir = os.path.join(td, "sys")
            usr_dir = os.path.join(td, "usr")
            os.makedirs(sys_dir)
            os.makedirs(usr_dir)
            with open(os.path.join(sys_dir, "sunlu.json"), "w", encoding="utf-8") as f:
                _json.dump({
                    "type": "filament",
                    "name": "SUNLU PLA+ 2.0 @BBL P1P",
                    "filament_id": "GFSNL04",
                    "filament_type": ["PLA"],
                    "instantiation": "true",
                }, f)
            with open(os.path.join(usr_dir, "custom.json"), "w", encoding="utf-8") as f:
                _json.dump({
                    "type": "filament",
                    "name": "My Custom SUNLU Aux Off",
                    "filament_id": "GFSNL04",
                    "filament_type": ["PLA"],
                    "instantiation": "true",
                }, f)

            # System profile wins over user variant for stock tray_info_idx lookup, stripping @BBL suffix
            resolved = filaments.resolve_tray_info_profile(
                "GFSNL04", data_dirs=[(sys_dir, "system"), (usr_dir, "user")]
            )
            self.assertEqual(resolved, "SUNLU PLA+ 2.0")

            # Explicit override profile_name takes precedence in display_profile without mutating non-overridden trays
            orig_resolve = filaments.resolve_tray_info_profile
            filaments.resolve_tray_info_profile = lambda fid, **kw: "SUNLU PLA+ 2.0" if fid == "GFSNL04" else None
            try:
                trays = [
                    {"slot": "A1", "name": "PLA", "material": "PLA", "color_hex": "#898989", "tray_info_idx": "GFSNL04"},
                    {"slot": "A2", "name": "PLA", "material": "PLA", "color_hex": "#FFFFFF", "tray_info_idx": "GFSNL04"},
                ]
                overrides = {"p1s": {"A2": {"profile_id": "user-custom", "profile_name": "My Custom SUNLU Aux Off"}}}
                merged = filaments.apply_ams_overrides(trays, "p1s", overrides=overrides)
                a1 = next(t for t in merged if t["slot"] == "A1")
                a2 = next(t for t in merged if t["slot"] == "A2")
                self.assertEqual(a1["display_profile"], "SUNLU PLA+ 2.0")
                self.assertIsNone(a1.get("profile_id"))
                self.assertEqual(a2["display_profile"], "My Custom SUNLU Aux Off")
                self.assertEqual(a2["profile_name"], "My Custom SUNLU Aux Off")

                matched = filaments.auto_match_filaments(
                    [{"model_idx": 0, "name": "Bambu PLA Lite", "material": "PLA", "hex": "#898989", "total_g": 50.0}],
                    merged,
                )
                opts = {o["slot"]: o for o in matched[0]["options"]}
                self.assertEqual(opts["A1"]["display_profile"], "SUNLU PLA+ 2.0")
                self.assertEqual(opts["A2"]["display_profile"], "My Custom SUNLU Aux Off")
            finally:
                filaments.resolve_tray_info_profile = orig_resolve


if __name__ == "__main__":
    unittest.main()
