#!/usr/bin/env python3
"""Deterministic checks for workspace/slice_summary.py (CHK-04 / AC-5 / AC-6)."""
import os
import sys
import tempfile
import unittest
import zipfile

REPO = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
if REPO not in sys.path:
    sys.path.insert(0, REPO)

from workspace import slice_summary


def _make_seg(x0, y0, x1, y1, feat="Outer wall", fil=0, obj="PartA", w=0.42, dz=0.2, speed=120.0):
    # Matches gcode_inspect.parser tuple order:
    # (x0, y0, x1, y1, w, dz, feat, obj, fil, speed, flow, fan, temp)
    return (x0, y0, x1, y1, w, dz, feat, obj, fil, speed, 8.0, 80, 260)


class TestSliceSummary(unittest.TestCase):
    def test_exact_totals_filament_bars_feature_toggle_and_deterministic_split_tip(self):
        # Two single-color objects alternating filaments across 6 layers -> swaps >= 4, flush >= 5g
        layers = {}
        for ln in range(1, 7):
            segs = [
                _make_seg(50, 50, 120, 50, "Outer wall", fil=0, obj="CraneArm"),
                _make_seg(50, 52, 120, 52, "Inner wall", fil=0, obj="CraneArm"),
                _make_seg(140, 50, 200, 50, "Outer wall", fil=1, obj="BasePlate"),
                _make_seg(210, 210, 230, 210, "Prime tower", fil=1, obj=""),
            ]
            layers[ln] = {"z": ln * 0.2, "segs": segs}

        parsed = {
            "header": {"estimated_time": "1h 42m", "total_layers": 6, "max_z_height": 1.2},
            "config": {
                "curr_bed_type": "Textured PEI Plate",
                "textured_plate_temp": ["100", "100"],
                "filament_colour": ["#E86A24", "#F2C94C"],
                "filament_type": ["ASA", "ASA"],
                "filament_settings_id": ["Bambu ASA", "Sunlu ASA"],
            },
            "layer_nums": [1, 2, 3, 4, 5, 6],
            "layers": layers,
            "bbox": [50.0, 50.0, 230.0, 210.0],
            "model_settings": {},
        }
        result_json = {
            "estimated_seconds": 6120,
            "filaments": [
                {"id": 1, "used_g": 34.2},
                {"id": 2, "used_g": 23.8},
            ],
        }
        plate_parts = [
            {"id": "p1", "name": "Base Plate", "object_id": "10", "bbox": [5.0, 5.0, 0.0, 60.0, 60.0, 10.0]},
        ]
        fake_lint = {
            "findings": [
                {"severity": "warn", "category": "SPEED_JUMP", "object": "CraneArm", "layer": 3, "summary": "4.5x speed jump"},
                {"severity": "error", "category": "AIR_PRINT", "object": "CraneArm", "layer": 4, "summary": "Unsupported wall"},
            ]
        }
        out = slice_summary.summarize_slice(parsed, result_json=result_json, plate_parts=plate_parts, lint_report=fake_lint)

        # 1. Model + Flushed + Tower == Total exactly
        self.assertAlmostEqual(out["model_g"] + out["flushed_g"] + out["tower_g"], out["total_g"], places=2)
        self.assertAlmostEqual(out["total_g"], 58.0, places=2)
        self.assertEqual(out["time_s"], 6120)
        self.assertEqual(out["bed_temp_c"], 100)

        # 2. By-Filament sums match per-spool totals
        self.assertEqual(len(out["by_filament"]), 2)
        for bf in out["by_filament"]:
            self.assertAlmostEqual(bf["model_g"] + bf["flush_g"], bf["total_g"], places=2)

        # 3. By-Feature exposes both Time and Weight breakdowns
        self.assertTrue(len(out["by_feature"]) >= 3)
        self.assertTrue(any(f["time_s"] > 0 for f in out["by_feature"]))
        self.assertTrue(any(f["weight_g"] > 0 for f in out["by_feature"]))

        # 4. Deterministic Split-by-Color tip fires for single-color multi-filament plate
        self.assertIsNotNone(out["split_color_tip"])
        self.assertEqual(out["split_color_tip"]["action"], "split_by_color")
        self.assertGreater(out["split_color_tip"]["saves_g"], 5.0)

        # 5. Severity-tiered errors vs warnings: physical violations hard-block, heuristic lint never blocks
        block_kinds = {e["kind"] for e in out["blocking_errors"]}
        self.assertIn("cutter_zone", block_kinds)
        self.assertNotIn("AIR_PRINT", block_kinds)
        cutter_err = next(e for e in out["blocking_errors"] if e["kind"] == "cutter_zone")
        self.assertEqual(cutter_err["autofix_kind"], "move_inside")
        self.assertEqual(len(cutter_err["clip_bbox"]), 6)
        self.assertEqual([w["kind"] for w in out["warnings"]], ["AIR_PRINT", "SPEED_JUMP"])
        self.assertFalse(out["warnings"][0]["blocking"])
        self.assertEqual(out["warnings"][0]["severity"], "error")

    def test_split_color_tip_suppressed_for_multicolor_painted_object(self):
        # Same object uses BOTH filaments -> cannot be split by color!
        layers = {
            ln: {"z": ln * 0.2, "segs": [
                _make_seg(50, 50, 120, 50, "Outer wall", fil=0, obj="PaintedLogo"),
                _make_seg(50, 55, 120, 55, "Outer wall", fil=1, obj="PaintedLogo"),
            ]}
            for ln in range(1, 7)
        }
        parsed = {
            "header": {}, "config": {"filament_type": ["PLA", "PLA"], "filament_colour": ["#FF0000", "#0000FF"]},
            "layer_nums": list(layers.keys()), "layers": layers, "bbox": [50, 50, 120, 60], "model_settings": {},
        }
        out = slice_summary.summarize_slice(parsed, result_json={"filaments": [{"id": 1, "used_g": 20.0}, {"id": 2, "used_g": 20.0}]},
                                            lint_report={"findings": []})
        self.assertIsNone(out["split_color_tip"])

    def test_sparse_filament_ids_map_to_true_palette_slots(self):
        # 9-slot palette where only slots 1 (Grey) and 7 (Blue) are used — slot 2 is Black and must NOT be picked.
        palette = ["#BCBCBC", "#000000", "#FF0000", "#A69CA7", "#FFFFFF", "#C6001A", "#4DAFDA", "#00BB31", "#F95D73"]
        types = ["PLA", "PLA", "PETG", "PETG", "PLA", "PLA", "PLA", "PLA", "PLA"]
        names = ["Bambu PLA Lite"] * 9
        layers = {
            1: {"z": 0.2, "segs": [
                _make_seg(50, 50, 120, 50, "Outer wall", fil=0, obj="MainCase"),
                _make_seg(140, 50, 180, 50, "Outer wall", fil=6, obj="BlueRoll"),
            ]}
        }
        parsed_header_only = {
            "header": {"filament_weights_g": [152.56, 16.83], "filaments_used": [1, 7]},
            "config": {"filament_colour": palette, "filament_type": types, "filament_settings_id": names},
            "layer_nums": [1],
            "layers": layers,
            "bbox": [50, 50, 180, 60],
            "model_settings": {},
        }
        # 1. Via G-code header `; total filament weight [g]` + `; filament: 1,7` inside a .gcode.3mf
        with tempfile.TemporaryDirectory() as td:
            p = os.path.join(td, "sparse.gcode.3mf")
            with zipfile.ZipFile(p, "w") as z:
                z.writestr(
                    "Metadata/plate_1.gcode",
                    "; total filament weight [g] : 152.56,16.83\n"
                    "; filament: 1,7\n"
                    "; change_filament_count = 61\n",
                )
            fast = slice_summary.fast_slice_filaments(parsed_header_only, result_json=None, source_path=p, plate_num=1)
            self.assertEqual([(f["model_idx"], f["extruder"], f["hex"], f["total_g"]) for f in fast], [
                (0, 1, "#BCBCBC", 152.56),
                (6, 7, "#4DAFDA", 16.83),
            ])
            summ = slice_summary.summarize_slice(parsed_header_only, result_json=None, source_path=p, plate_num=1,
                                                 lint_report={"findings": []})
            self.assertEqual([(f["model_idx"], f["extruder"], f["hex"], f["total_g"]) for f in summ["by_filament"]], [
                (0, 1, "#BCBCBC", 152.56),
                (6, 7, "#4DAFDA", 16.83),
            ])

        # 2. Via slice_info.config filaments even without source_path
        parsed_si = dict(parsed_header_only, header={}, slice_info={
            "filaments": [{"id": 1, "used_g": 152.56}, {"id": 7, "used_g": 16.83}]
        })
        fast_si = slice_summary.fast_slice_filaments(parsed_si, result_json=None)
        self.assertEqual([(f["model_idx"], f["hex"]) for f in fast_si], [(0, "#BCBCBC"), (6, "#4DAFDA")])

    def test_heuristic_lint_errors_stay_advisory_never_blocking(self):
        # Heuristic gcode_inspect/lint.py findings — even severity=="error" like AIR_PRINT —
        # must remain strictly advisory in warnings and NEVER leak into blocking_errors.
        layers = {
            1: {"z": 0.2, "segs": [_make_seg(100, 100, 140, 100, "Outer wall", fil=0, obj="Bracket")]},
        }
        parsed = {
            "header": {},
            "config": {"curr_bed_type": "Textured PEI Plate", "filament_type": ["PLA"], "filament_colour": ["#FFFFFF"]},
            "layer_nums": [1],
            "layers": layers,
            "bbox": [100.0, 100.0, 140.0, 120.0],
            "model_settings": {},
        }
        in_bounds_parts = [
            {"id": "p1", "name": "Bracket", "object_id": "1", "bbox": [100.0, 100.0, 0.0, 140.0, 140.0, 10.0]},
        ]
        heuristic_findings = {
            "findings": [
                {"severity": "warn", "category": "SPEED_JUMP", "object": "Bracket", "layer": 1, "summary": "Speed jump"},
                {"severity": "error", "category": "AIR_PRINT", "object": "Bracket", "layer": 2, "summary": "Over air"},
                {"severity": "error", "category": "UNCLOSED_LOOP", "object": "Bracket", "layer": 1, "summary": "Open loop"},
                {"severity": "error", "category": "SLICER_WARNING", "object": "", "layer": 1, "summary": "Bambu warning"},
                {"severity": "error", "category": "LAYER_COUNT_MISMATCH", "object": "", "layer": 1, "summary": "Layer mismatch"},
                {"severity": "error", "category": "MATERIAL_SUPPORT_CONFLICT", "object": "", "layer": 1, "summary": "Support conflict"},
            ]
        }
        out = slice_summary.summarize_slice(
            parsed, plate_parts=in_bounds_parts, lint_report=heuristic_findings
        )
        self.assertEqual(out["blocking_errors"], [])
        self.assertEqual(len(out["warnings"]), 6)
        self.assertTrue(all(w["blocking"] is False for w in out["warnings"]))
        # High-severity advisory errors sort ahead of warn items
        self.assertEqual(out["warnings"][-1]["kind"], "SPEED_JUMP")
        self.assertEqual(
            {w["kind"] for w in out["warnings"][:5]},
            {"AIR_PRINT", "UNCLOSED_LOOP", "SLICER_WARNING", "LAYER_COUNT_MISMATCH", "MATERIAL_SUPPORT_CONFLICT"},
        )

        # Physical OUTSIDE_BUILD_PLATE error from slice_info.config IS a physical impossibility and blocks
        physical_out = slice_summary.summarize_slice(
            parsed,
            plate_parts=in_bounds_parts,
            lint_report={
                "findings": [
                    {"severity": "error", "category": "AIR_PRINT", "object": "Bracket", "layer": 2, "summary": "Over air"},
                    {"severity": "error", "category": "OUTSIDE_BUILD_PLATE", "object": "", "layer": 1, "summary": "Outside bed"},
                ]
            },
        )
        self.assertEqual([e["kind"] for e in physical_out["blocking_errors"]], ["OUTSIDE_BUILD_PLATE"])
        self.assertEqual([w["kind"] for w in physical_out["warnings"]], ["AIR_PRINT"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
