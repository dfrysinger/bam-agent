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


if __name__ == "__main__":
    unittest.main()
