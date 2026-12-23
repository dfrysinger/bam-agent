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

    def test_reconcile_power_and_cloud_status_truth_table(self):
        now = 1_700_000_500.0

        # Row 1: plug_state == "OFF" ALWAYS forces OFFLINE even when Cloud MQTT reports stale IDLE or RUNNING
        cloud_stale_idle = {
            "connected": True,
            "state": "IDLE",
            "status_age_s": 400.0,
            "ams_status_main": 512,
        }
        snapshot_copy = dict(cloud_stale_idle)
        r1 = printers.reconcile_power_and_cloud_status(cloud_stale_idle, "OFF", plug_on_since=None, now=now)
        self.assertEqual(cloud_stale_idle, snapshot_copy, "reconcile helper must be side-effect free")
        self.assertFalse(r1["connected"])
        self.assertFalse(r1["online"])
        self.assertEqual(r1["state"], "OFFLINE")
        self.assertFalse(r1["busy"])
        self.assertFalse(r1["stale_pre_wake"])
        self.assertFalse(r1["ams_scanning"])
        self.assertEqual(r1["plug_state"], "OFF")

        r1_run = printers.reconcile_power_and_cloud_status(
            {"connected": True, "state": "RUNNING", "ams_status_main": 256}, "off", now=now
        )
        self.assertFalse(r1_run["connected"])
        self.assertFalse(r1_run["online"])
        self.assertEqual(r1_run["state"], "OFFLINE")
        self.assertFalse(r1_run["busy"])
        self.assertFalse(r1_run["ams_scanning"])

        # Row 2: plug_state == "ON" with recent plug_on_since and pre-wake status_age_s -> stale_pre_wake=True
        r2 = printers.reconcile_power_and_cloud_status(
            {"connected": True, "state": "IDLE", "status_age_s": "180.0", "ams_status_main": 512},
            "ON",
            plug_on_since=now - 5.0,
            now=now,
        )
        self.assertFalse(r2["connected"])
        self.assertFalse(r2["online"])
        self.assertEqual(r2["state"], "OFFLINE")
        self.assertFalse(r2["busy"])
        self.assertTrue(r2["stale_pre_wake"])
        self.assertFalse(r2["ams_scanning"])
        self.assertEqual(r2["plug_state"], "ON")

        # Row 3: plug_state == "ON" with fresh post-wake cloud report -> preserves live state & ams_scanning
        r3_scan = printers.reconcile_power_and_cloud_status(
            {"connected": True, "state": "IDLE", "status_age_s": 0.5, "ams_status_main": 512},
            "ON",
            plug_on_since=now - 15.0,
            now=now,
        )
        self.assertTrue(r3_scan["connected"])
        self.assertTrue(r3_scan["online"])
        self.assertEqual(r3_scan["state"], "IDLE")
        self.assertFalse(r3_scan["busy"])
        self.assertFalse(r3_scan["stale_pre_wake"])
        self.assertTrue(r3_scan["ams_scanning"])

        r3_busy = printers.reconcile_power_and_cloud_status(
            {"connected": True, "state": "RUNNING", "status_age_s": 1.0, "ams_status_main": 0},
            "ON",
            plug_on_since=None,
            now=now,
        )
        self.assertTrue(r3_busy["connected"])
        self.assertTrue(r3_busy["online"])
        self.assertEqual(r3_busy["state"], "RUNNING")
        self.assertTrue(r3_busy["busy"])
        self.assertFalse(r3_busy["ams_scanning"])

        # Row 4: plug_state unknown/unavailable -> preserves live cloud report without false offline override
        for unknown_plug in (None, "", "UNKNOWN", "unavailable"):
            r4 = printers.reconcile_power_and_cloud_status(
                {"connected": True, "state": "RUNNING", "ams_status_main": 256},
                unknown_plug,
                plug_on_since=now - 2.0,
                now=now,
            )
            self.assertTrue(r4["connected"])
            self.assertTrue(r4["online"])
            self.assertEqual(r4["state"], "RUNNING")
            self.assertTrue(r4["busy"])
            self.assertFalse(r4["stale_pre_wake"])
            self.assertTrue(r4["ams_scanning"])
            self.assertIsNone(r4["plug_state"])

        r4_off = printers.reconcile_power_and_cloud_status({"connected": False, "state": "IDLE"}, None, now=now)
        self.assertFalse(r4_off["connected"])
        self.assertFalse(r4_off["online"])
        self.assertEqual(r4_off["state"], "OFFLINE")

    def test_get_status_include_plug_false_preserves_plug_on_since_on_stale_pre_wake_mqtt(self):
        import json as _json
        import tempfile as _tempfile
        import time as _time

        class _FakeHttp:
            def __init__(self):
                self.status_payload = {"connected": True, "state": "IDLE", "status_age_s": 180.0}

            def request_json(self, method, url, body=None, timeout=15.0):
                return 200, dict(self.status_payload)

        with _tempfile.TemporaryDirectory(prefix="bam_prewake_") as td:
            cfg_path = os.path.join(td, "printers.json")
            with open(cfg_path, "w", encoding="utf-8") as fh:
                _json.dump({
                    "printers": [{
                        "id": "p1s-wake",
                        "name": "P1S",
                        "model": "P1S",
                        "printer_num": 1,
                        "gateway_url": "http://127.0.0.1:9999",
                        "smart_plug_id": 1,
                    }]
                }, fh)
            fake_http = _FakeHttp()
            pm = printers.PrinterManager(
                config_path=cfg_path,
                ams_cache_path=os.path.join(td, "ams_cache.json"),
                http_client=fake_http,
            )
            pr = pm.get("p1s-wake")
            wake_ts = _time.time() - 5.0
            pm._plug_on_since[pr["id"]] = wake_ts

            # Cloud-only poll (include_plug=False, e.g. camera polling) must enforce pre-wake guard
            # and MUST NOT pop _plug_on_since on stale pre-wake MQTT.
            st_stale = pm.get_status(pr, include_plug=False)
            self.assertFalse(st_stale["connected"])
            self.assertTrue(st_stale["stale_pre_wake"])
            self.assertEqual(st_stale["state"], "OFFLINE")
            self.assertIn(pr["id"], pm._plug_on_since)
            self.assertEqual(pm._plug_on_since[pr["id"]], wake_ts)

            # Once a fresh post-wake status arrives (status_age_s=0.5), _plug_on_since clears cleanly.
            fake_http.status_payload = {"connected": True, "state": "IDLE", "status_age_s": 0.5}
            st_fresh = pm.get_status(pr, include_plug=False)
            self.assertTrue(st_fresh["connected"])
            self.assertFalse(st_fresh["stale_pre_wake"])
            self.assertEqual(st_fresh["state"], "IDLE")
            self.assertNotIn(pr["id"], pm._plug_on_since)

    def test_print_drawer_stable_filament_keys_resolved_profiles_and_automation_ssot(self):
        import json as _json
        import tempfile as _tempfile
        from workspace import assembly, server as ws_server

        with _tempfile.TemporaryDirectory(prefix="bam_h4_ctx_") as td:
            printers_cfg = os.path.join(td, "printers.json")
            auto_cfg = os.path.join(td, "automation.json")
            ov_cfg = os.path.join(td, "ams_overrides.json")
            ams_cache = os.path.join(td, "ams_cache.json")
            with open(printers_cfg, "w", encoding="utf-8") as fh:
                _json.dump({
                    "printers": [{
                        "id": "p1s-h4",
                        "name": "P1S",
                        "model": "P1S",
                        "bed_mm": [256, 256],
                        "gateway_url": "",
                        "smart_plug_id": None,
                    }]
                }, fh)
            with open(auto_cfg, "w", encoding="utf-8") as fh:
                _json.dump({
                    "video_mode": {"p1s-h4": "hifps"},
                    "auto_power": {"p1s-h4": {"enabled": True, "delay_min": 90, "cool_nozzle_c": 45}},
                }, fh)
            with open(ov_cfg, "w", encoding="utf-8") as fh:
                _json.dump({
                    "p1s-h4": {
                        "A2": {"profile_id": "user-pla-aux", "profile_name": "Bambu PLA Basic (Aux Off)"},
                    }
                }, fh)

            env_keys = (
                "BAM_WORK_DIR", "BAM_STATE_DIR", "BAM_PRINTERS_CONFIG",
                "BAM_AUTOMATION_CONFIG", "BAM_AMS_OVERRIDES", "BAM_AMS_CACHE",
            )
            old_env = {k: os.environ.get(k) for k in env_keys}
            os.environ["BAM_WORK_DIR"] = os.path.join(td, "work")
            os.environ["BAM_STATE_DIR"] = os.path.join(td, "state")
            os.environ["BAM_PRINTERS_CONFIG"] = printers_cfg
            os.environ["BAM_AUTOMATION_CONFIG"] = auto_cfg
            os.environ["BAM_AMS_OVERRIDES"] = ov_cfg
            os.environ["BAM_AMS_CACHE"] = ams_cache

            orig_resolve = filaments.resolve_tray_info_profile
            filaments.resolve_tray_info_profile = lambda fid, **kw: "SUNLU PLA+ 2.0" if fid == "GFSNL04" else None
            try:
                hub = ws_server.WorkspaceHub()
                hub.printer_mgr.refresh_status_async = lambda pr: True
                hub.printer_mgr._last_status["p1s-h4"] = (
                    time.time(),
                    {
                        "printer_id": "p1s-h4",
                        "name": "P1S",
                        "model": "P1S",
                        "connected": True,
                        "online": True,
                        "stale_pre_wake": False,
                        "ams_scanning": False,
                        "state": "IDLE",
                        "busy": False,
                        "drying": False,
                        "ams_online": True,
                        "trays": [
                            {"slot": "A1", "name": "PETG", "material": "PETG", "color_hex": "#FFFFFF", "remain_pct": 80},
                            {"slot": "A2", "name": "PLA", "material": "PLA", "color_hex": "#D1D3D5", "remain_pct": 90, "tray_info_idx": "GFSNL04"},
                            {"slot": "A4", "name": "PLA", "material": "PLA", "color_hex": "#161616", "remain_pct": 75, "tray_info_idx": "GFSNL04"},
                        ],
                    },
                )

                # Build a tiny plate whose single mesh part uses extruder 2 (PLA), while extruder 1 is unused pre-slice
                src_3mf = os.path.join(td, "part_ext2.3mf")
                verts = [
                    (110, 110, 0), (140, 110, 0), (140, 140, 0), (110, 140, 0),
                    (110, 110, 10), (140, 110, 10), (140, 140, 10), (110, 140, 10),
                ]
                tris = [
                    (0, 2, 1), (0, 3, 2), (4, 5, 6), (4, 6, 7),
                    (0, 1, 5), (0, 5, 4), (2, 3, 7), (2, 7, 6),
                    (0, 4, 7), (0, 7, 3), (1, 2, 6), (1, 6, 5),
                ]
                assembly.write_assembly_3mf(
                    [{"name": "Body", "vertices": verts, "triangles": tris, "color_hex": "#D1D3D5", "extruder": 2}],
                    src_3mf,
                    title="H4StableKeys",
                )
                hub.open_file(src_3mf, world="print")
                pl_id = hub.snapshot_state()["active_plate_id"]
                with hub.lock:
                    hub.print_loaded_mesh["parts"][0]["extruder"] = 2
                    hub.print_loaded_mesh["parts"][0]["material"] = "PLA"

                # 1. Pre-slice context: single filament at array index 0 has stable slot_key="fil_2", filament_id=2
                ctx_pre = hub.get_print_context(plate_id=pl_id, printer_id="p1s-h4")
                self.assertEqual(len(ctx_pre["mappings"]), 1)
                self.assertEqual(ctx_pre["mappings"][0]["slot_key"], "fil_2")
                self.assertEqual(ctx_pre["mappings"][0]["filament_id"], 2)

                # Automation SSOT initialized directly from automation.json
                self.assertEqual(ctx_pre["video"]["mode"], "hifps")
                self.assertTrue(ctx_pre["auto_power"]["enabled"])
                self.assertEqual(ctx_pre["auto_power"]["delay_min"], 90)
                self.assertEqual(ctx_pre["auto_power"]["cool_nozzle_c"], 45)

                # AMS slots expose resolved display_profile via filaments.py (override + tray_info_idx)
                trays_by_slot = {t["slot"]: t for t in ctx_pre["status"]["trays"]}
                self.assertEqual(trays_by_slot["A2"]["display_profile"], "Bambu PLA Basic (Aux Off)")
                self.assertEqual(trays_by_slot["A4"]["display_profile"], "SUNLU PLA+ 2.0")

                # 2. User manually picks A4 for the PLA filament (fil_2) BEFORE slice_summary resolves
                ctx_picked = hub.set_manual_ams_pick(plate_id=pl_id, slot_key="fil_2", slot="A4", printer_id="p1s-h4")
                self.assertEqual(ctx_picked["mappings"][0]["slot_key"], "fil_2")
                self.assertEqual(ctx_picked["mappings"][0]["slot"], "A4")
                self.assertTrue(ctx_picked["mappings"][0]["manual"])

                # 3. Async slice_summary resolves adding PETG support interface at extruder 1 (fil_1),
                #    shifting PLA (fil_2) from array position 0 -> 1. Manual pick MUST stay on fil_2!
                pl_rec = hub._active_plate_record_locked(pl_id)
                with hub.lock:
                    hub.slice_summaries[(pl_rec["file"], pl_rec["plate_num"])] = {
                        "estimated": False,
                        "time_s": 1200,
                        "total_g": 120.9,
                        "model_g": 115.0,
                        "flushed_g": 4.9,
                        "tower_g": 1.0,
                        "swaps": 2,
                        "layers": 50,
                        "by_filament": [
                            {"slot_key": "fil_1", "filament_id": 1, "model_idx": 0, "extruder": 1,
                             "name": "Bambu PETG Basic", "material": "PETG", "hex": "#FFFFFF", "total_g": 1.6},
                            {"slot_key": "fil_2", "filament_id": 2, "model_idx": 1, "extruder": 2,
                             "name": "Bambu PLA Basic", "material": "PLA", "hex": "#D1D3D5", "total_g": 119.3},
                        ],
                        "by_feature": [],
                        "blocking_errors": [],
                        "warnings": [],
                    }
                ctx_post = hub.get_print_context(plate_id=pl_id, printer_id="p1s-h4")
                self.assertEqual([m["slot_key"] for m in ctx_post["mappings"]], ["fil_1", "fil_2"])
                self.assertEqual([m["filament_id"] for m in ctx_post["mappings"]], [1, 2])
                by_key = {m["slot_key"]: m for m in ctx_post["mappings"]}
                self.assertEqual(by_key["fil_1"]["slot"], "A1")
                self.assertFalse(by_key["fil_1"]["manual"])
                self.assertEqual(by_key["fil_2"]["slot"], "A4")
                self.assertTrue(by_key["fil_2"]["manual"])
            finally:
                filaments.resolve_tray_info_profile = orig_resolve
                for k, v in old_env.items():
                    if v is None:
                        os.environ.pop(k, None)
                    else:
                        os.environ[k] = v


if __name__ == "__main__":
    unittest.main()
