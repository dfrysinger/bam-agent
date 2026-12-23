#!/usr/bin/env python3
"""Deterministic checks for workspace/layout.py (CHK-03 / I5 / AC-4)."""
import math
import os
import sys
import time
import unittest

REPO = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
if REPO not in sys.path:
    sys.path.insert(0, REPO)

from workspace import layout


def _l_shape_part(pid, w=60.0, h=60.0, leg=20.0, mat="PLA", color="#E86A24"):
    """Concave L-shaped 2D footprint as 4 triangles."""
    tris = [
        [(0, 0), (w, 0), (w, leg)],
        [(0, 0), (w, leg), (0, leg)],
        [(0, leg), (leg, leg), (leg, h)],
        [(0, leg), (leg, h), (0, h)],
    ]
    return {
        "id": pid,
        "name": pid,
        "material": mat,
        "color_hex": color,
        "bbox": [0.0, 0.0, 0.0, w, h, 12.0],
        "center": [w * 0.5, h * 0.5, 6.0],
        "triangles_2d": tris,
    }


def _rect_part(pid, x0, y0, x1, y1, mat="PLA", color="#3DA5FF", parked=False, hidden=False):
    return {
        "id": pid,
        "name": pid,
        "material": mat,
        "color_hex": color,
        "parked": parked,
        "hidden": hidden,
        "bbox": [x0, y0, 0.0, x1, y1, 10.0],
        "center": [(x0 + x1) * 0.5, (y0 + y1) * 0.5, 5.0],
    }


class TestLayoutPacker(unittest.TestCase):
    def test_concave_l_shapes_interlock_tighter_than_bbox(self):
        # Two 70x70 L-shapes with 22mm legs have bboxes totaling 70x140=9800 mm^2;
        # rotated 180 deg they interlock inside ~74x96 mm (< 130x130 mm).
        p1 = _l_shape_part("L1", w=70.0, h=70.0, leg=22.0)
        p2 = _l_shape_part("L2", w=70.0, h=70.0, leg=22.0)
        plates = layout.pack_parts([p1, p2], spacing_mm=4.0, auto_rotate=True)
        self.assertEqual(len(plates), 1)
        items = plates[0]["items"]
        self.assertEqual(len(items), 2)
        # Verify zero pairwise overlap on 0.5mm bitmask grid & clear of cutter zone
        occ, gw, gh, _ = layout._build_blocked_grid()
        for it, src in zip(items, [p1, p2] if items[0]["part_id"] == "L1" else [p2, p1]):
            m = layout.rasterize_part(src, it["rot_z_deg"], pad_mm=0.0)
            ox, oy = m["origin_offset_mm"]
            sx = int(round((it["x_mm"] - ox) / layout.GRID_RES_MM))
            sy = int(round((it["y_mm"] - oy) / layout.GRID_RES_MM))
            self.assertTrue(layout._fits_at(occ, m["rows"], sx, sy), "overlap or out-of-bounds/cutter hit")
            layout._stamp(occ, m["rows"], sx, sy)
        # Interlocking distance between centroids should be strictly less than bbox-stacked 74 mm
        dx = abs(items[0]["x_mm"] - items[1]["x_mm"])
        dy = abs(items[0]["y_mm"] - items[1]["y_mm"])
        self.assertLess(max(dx, dy), 72.0, "L-shapes failed to interlock tighter than bounding boxes")

    def test_split_by_material_keeps_asa_and_pla_apart(self):
        parts = [
            _rect_part("a1", 40, 40, 80, 80, mat="ASA", color="#E86A24"),
            _rect_part("p1", 90, 40, 130, 80, mat="PLA", color="#3DA5FF"),
        ]
        plates_split = layout.pack_parts(parts, split_by_material=True, split_by_color=False)
        self.assertEqual(len(plates_split), 2)
        plates_merged = layout.pack_parts(parts, split_by_material=False, split_by_color=False)
        self.assertEqual(len(plates_merged), 1)

    def test_split_by_color_separates_solid_colors(self):
        parts = [
            _rect_part("c1", 40, 40, 80, 80, mat="ASA", color="#E86A24"),
            _rect_part("c2", 90, 40, 130, 80, mat="ASA", color="#3DA5FF"),
            _rect_part("c3", 140, 40, 180, 80, mat="ASA", color="#E86A24"),
        ]
        plates = layout.pack_parts(parts, split_by_material=True, split_by_color=True)
        self.assertEqual(len(plates), 2)
        counts = sorted(len(pl["items"]) for pl in plates)
        self.assertEqual(counts, [1, 2])

    def test_violation_detector_catches_cutter_zone_and_ignores_parked(self):
        parts = [
            _rect_part("bad_cutter", 8.0, 10.0, 50.0, 50.0),      # overlaps (0..18, 0..28)
            _rect_part("bad_edge", 240.0, 100.0, 265.0, 140.0),   # past 256 right edge
            _rect_part("overflow_parked", 275.0, 30.0, 315.0, 70.0, parked=True),  # intentionally parked!
        ]
        viols = layout.detect_plate_violations(parts)
        kinds = {(v["part_id"], v["kind"]) for v in viols}
        self.assertIn(("bad_cutter", "cutter_zone"), kinds)
        self.assertIn(("bad_edge", "out_of_bounds"), kinds)
        self.assertNotIn("overflow_parked", {v["part_id"] for v in viols})

        # Auto-fix repositions offending parts inside legal bounds
        fixes = layout.compute_autofix_transforms(parts)
        self.assertEqual({f["part_id"] for f in fixes}, {"bad_cutter", "bad_edge"})

    def test_circular_and_diagonal_footprints_do_not_false_trigger_cutter_zone(self):
        # 227.5mm circular base centered at (128, 128) -> square bbox hits (14.23, 14.23),
        # but the actual circular edge is 34.9mm away from the (18, 28) cutter zone!
        r = 113.77
        cx, cy = 128.0, 128.0
        circle_hull = [
            [round(cx + r * math.cos(2 * math.pi * k / 48), 2), round(cy + r * math.sin(2 * math.pi * k / 48), 2)]
            for k in range(48)
        ]
        safe_disc = {
            "id": "round_base",
            "name": "base",
            "bbox": [cx - r, cy - r, 0.0, cx + r, cy + r, 7.0],
            "hull_2d": circle_hull,
        }
        self.assertEqual(layout.detect_plate_violations([safe_disc]), [])

        # Same circular disc shifted toward front-left so plastic actually enters (0..18, 0..28)
        sx, sy = 40.0, 40.0
        sr = 30.0
        bad_disc = {
            "id": "shifted_disc",
            "name": "shifted",
            "bbox": [sx - sr, sy - sr, 0.0, sx + sr, sy + sr, 7.0],
            "hull_2d": [
                [round(sx + sr * math.cos(2 * math.pi * k / 48), 2), round(sy + sr * math.sin(2 * math.pi * k / 48), 2)]
                for k in range(48)
            ],
        }
        viols = layout.detect_plate_violations([bad_disc])
        self.assertEqual(len(viols), 1)
        self.assertEqual(viols[0]["kind"], "cutter_zone")
        self.assertGreater(viols[0]["overlap_mm"], 1.0)
        self.assertLessEqual(viols[0]["clip_bbox"][3], 18.0)
        self.assertLessEqual(viols[0]["clip_bbox"][4], 28.0)

        # Diamond rotated 45 deg whose bbox hits cutter zone, but actual edges stay clear
        diamond = {
            "id": "diamond",
            "name": "diamond",
            "bbox": [10.0, 10.0, 0.0, 90.0, 90.0, 10.0],
            "hull_2d": [[50.0, 10.0], [90.0, 50.0], [50.0, 90.0], [10.0, 50.0]],
        }
        self.assertEqual(layout.detect_plate_violations([diamond]), [])

    def test_15_part_consolidation_benchmark_under_2_5s(self):
        parts = [_l_shape_part("P%d" % i, w=44.0 - (i % 4) * 3, h=38.0 - (i % 3) * 3, leg=14.0) for i in range(15)]
        t0 = time.perf_counter()
        plates = layout.pack_parts(parts, spacing_mm=4.0, auto_rotate=True)
        dt = time.perf_counter() - t0
        self.assertGreaterEqual(len(plates), 1)
        self.assertEqual(sum(len(pl["items"]) for pl in plates), 15)
        self.assertLess(dt, 2.5, "15-part consolidation took %.2fs (>2.5s budget)" % dt)


if __name__ == "__main__":
    unittest.main(verbosity=2)
