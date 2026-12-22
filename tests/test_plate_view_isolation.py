"""Regression tests proving per-plate view state never bleeds across plates."""

import os
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from workspace.server import WorkspaceHub


def _fake_slice(max_layer):
    lnums = list(range(1, max_layer + 1))
    return {
        "layer_nums": lnums,
        "layers": {ln: {"z": round(ln * 0.2, 2), "segs": []} for ln in lnums},
        "bbox": [0.0, 0.0, 100.0, 100.0],
        "config": {"layer_height": 0.2},
    }


def _make_plate(pid, pnum, has_gcode=False, max_layer=50):
    parsed = _fake_slice(max_layer) if has_gcode else None
    return {
        "id": pid,
        "file": f"/tmp/fake_{pid}.3mf",
        "plate_num": pnum,
        "name": f"Plate {pnum}",
        "has_gcode": has_gcode,
        "has_mesh": True,
        "_loaded_mesh": {"parts": []},
        "_parsed_slice": parsed,
        "_lint_report": None,
        "_layer_cache": {},
        "_slice_3d_cache": None,
        "slice_version": 1 if has_gcode else 0,
        "object_count": 1,
        "view_state": None,
    }


class TestPlateViewIsolation(unittest.TestCase):
    def _hub(self):
        hub = WorkspaceHub(persist_path=None)
        hub._ensure_plate_loaded = lambda pl: None
        p1 = _make_plate("pl_aaa1111111", 1, has_gcode=True, max_layer=80)
        p2 = _make_plate("pl_bbb2222222", 2, has_gcode=False)
        hub.plates = [p1, p2]
        hub.state["world"] = "print"
        hub._activate_plate_locked("pl_aaa1111111")
        return hub, p1, p2

    def test_unsliced_plate_never_inherits_previous_layer_or_view_modes(self):
        hub, p1, p2 = self._hub()
        hub.update_state({
            "layer": 35,
            "seg_in_layer": 120,
            "below_mode": "single",
            "color_mode": "seam",
            "show_seams": False,
            "gcode_open": True,
            "selection": {"finding_id": "F42"},
            "for_plate_id": p1["id"],
        }, source="browser")

        hub._activate_plate_locked(p2["id"])
        self.assertIsNone(hub.state["layer"])
        self.assertIsNone(hub.state["seg_in_layer"])
        self.assertEqual(hub.state["below_mode"], "solid")
        self.assertEqual(hub.state["color_mode"], "feature")
        self.assertTrue(hub.state["show_seams"])
        self.assertFalse(hub.state["gcode_open"])
        self.assertEqual(hub.state["plate_view"], "3d_model")
        self.assertIsNone(hub.state["selection"]["finding_id"])
        self.assertIsNone(hub.state["viewport_2d"]["bbox"])

        # Switching back restores p1's saved view state cleanly
        hub._activate_plate_locked(p1["id"])
        self.assertEqual(hub.state["layer"], 35)
        self.assertEqual(hub.state["seg_in_layer"], 120)
        self.assertEqual(hub.state["below_mode"], "single")
        self.assertEqual(hub.state["color_mode"], "seam")
        self.assertFalse(hub.state["show_seams"])
        self.assertTrue(hub.state["gcode_open"])
        # And unsliced p2 never captured a bogus layer number
        self.assertIsNone((p2.get("view_state") or {}).get("layer"))

    def test_first_slice_starts_at_top_layer_not_stale_layer(self):
        hub, p1, p2 = self._hub()
        hub.update_state({"layer": 35, "for_plate_id": p1["id"]}, source="browser")
        hub._activate_plate_locked(p2["id"])
        self.assertIsNone(hub.state["layer"])

        # Simulate first slice commit on p2 (120 layers)
        parsed = _fake_slice(120)
        summary = {"time_s": 600, "total_g": 12.5}
        ok = hub._publish_slice_result_if_current(
            live_src=p2["file"],
            plate_num=p2["plate_num"],
            req_sig="",
            req_key="",
            result_pkg={
                "file": "/tmp/fake.gcode",
                "_parsed": parsed,
                "_lint": {"status": "ready", "findings": []},
                "summary": summary,
            },
            plate_id=p2["id"],
        )
        self.assertTrue(ok)
        self.assertEqual(hub.state["layer"], 120)
        self.assertIsNone(hub.state["seg_in_layer"])
        self.assertEqual(p2["view_state"]["layer"], 120)

    def test_stale_browser_patch_for_previous_plate_is_ignored(self):
        hub, p1, p2 = self._hub()
        hub._activate_plate_locked(p2["id"])
        # Late debounced push from p1 arrives after user switched to p2
        hub.update_state({
            "layer": 35,
            "color_mode": "speed",
            "below_mode": "single",
            "camera_print": {"pos": [1, 2, 3], "target": [0, 0, 0], "fov": 38},
            "for_plate_id": p1["id"],
        }, source="browser")
        self.assertIsNone(hub.state["layer"])
        self.assertEqual(hub.state["color_mode"], "feature")
        self.assertEqual(hub.state["below_mode"], "solid")
        self.assertIsNone(hub.state["camera_print"]["pos"])


if __name__ == "__main__":
    unittest.main()
