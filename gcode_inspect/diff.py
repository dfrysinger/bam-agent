"""Structural & lint diff between two sliced .gcode.3mf / .gcode files.

Proves whether a CAD or slicer setting edit actually changed the emitted G-code on the intended object,
which layers changed most, and which lint findings were resolved or newly introduced.
"""
import math
from collections import defaultdict

from gcode_inspect import lint as lint_mod
from gcode_inspect.parser import (
    NON_MODEL_FEATURES,
    SEG_DZ,
    SEG_FEAT,
    SEG_OBJ,
    SEG_SPEED,
    SEG_X0,
    SEG_X1,
    SEG_Y0,
    SEG_Y1,
)


def _seg_len(s):
    return math.hypot(s[SEG_X1] - s[SEG_X0], s[SEG_Y1] - s[SEG_Y0])


def _obj_stats(parsed):
    stats = defaultdict(lambda: {"segs": 0, "len_mm": 0.0, "wall_spd_sum": 0.0, "wall_len": 0.0,
                                 "scarf_segs": 0, "layers": set()})
    for ln, ld in parsed["layers"].items():
        for s in ld["segs"]:
            if s[SEG_FEAT] in NON_MODEL_FEATURES:
                continue
            st = stats[s[SEG_OBJ] or "_plate"]
            L = _seg_len(s)
            st["segs"] += 1
            st["len_mm"] += L
            st["layers"].add(ln)
            if s[SEG_FEAT] == "Outer wall":
                st["wall_spd_sum"] += s[SEG_SPEED] * L
                st["wall_len"] += L
                if abs(s[SEG_DZ]) > 1e-4:
                    st["scarf_segs"] += 1
    out = {}
    for k, v in stats.items():
        out[k] = {
            "segs": v["segs"],
            "len_mm": round(v["len_mm"], 2),
            "mean_wall_speed": round(v["wall_spd_sum"] / v["wall_len"], 1) if v["wall_len"] > 0 else 0.0,
            "scarf_segs": v["scarf_segs"],
            "layers": len(v["layers"]),
        }
    return out


def _layer_sig(ld):
    if not ld:
        return 0, 0.0, 0.0
    n = 0
    total_len = 0.0
    spd_len = 0.0
    for s in ld["segs"]:
        if s[SEG_FEAT] in NON_MODEL_FEATURES:
            continue
        L = _seg_len(s)
        n += 1
        total_len += L
        spd_len += s[SEG_SPEED] * L
    return n, round(total_len, 2), round(spd_len / total_len, 1) if total_len > 0 else 0.0


def diff(old_parsed, new_parsed, include_lint=True):
    """Compare two parsed slices; returns structured JSON diff."""
    old_objs = _obj_stats(old_parsed)
    new_objs = _obj_stats(new_parsed)
    all_objs = sorted(set(old_objs) | set(new_objs))

    changed_objs = []
    unchanged_objs = []
    for o in all_objs:
        a, b = old_objs.get(o), new_objs.get(o)
        if a != b:
            changed_objs.append({
                "object": o,
                "before": a,
                "after": b,
                "len_delta_mm": round(((b or {}).get("len_mm", 0) - (a or {}).get("len_mm", 0)), 2),
                "scarf_delta": (b or {}).get("scarf_segs", 0) - (a or {}).get("scarf_segs", 0),
                "wall_speed_delta": round(((b or {}).get("mean_wall_speed", 0) - (a or {}).get("mean_wall_speed", 0)), 1),
            })
        else:
            unchanged_objs.append(o)

    all_layers = sorted(set(old_parsed["layer_nums"]) | set(new_parsed["layer_nums"]))
    changed_layers = []
    for ln in all_layers:
        a = _layer_sig(old_parsed["layers"].get(ln))
        b = _layer_sig(new_parsed["layers"].get(ln))
        if a != b:
            changed_layers.append({
                "layer": ln,
                "segs_delta": b[0] - a[0],
                "len_delta_mm": round(b[1] - a[1], 2),
                "mean_speed_delta": round(b[2] - a[2], 1),
            })
    changed_layers.sort(key=lambda x: -(abs(x["len_delta_mm"]) + abs(x["mean_speed_delta"]) * 2))

    # Config diffs on key printing parameters
    cfg_keys = ("curr_bed_type", "seam_slope_type", "override_filament_scarf_seam_setting",
                "filament_colour", "filament_type", "support_top_z_distance", "outer_wall_speed",
                "inner_wall_speed", "initial_layer_speed", "initial_layer_infill_speed")
    cfg_diffs = {}
    for k in cfg_keys:
        va = old_parsed["config"].get(k)
        vb = new_parsed["config"].get(k)
        if va != vb:
            cfg_diffs[k] = {"before": va, "after": vb}

    out = {
        "old_file": old_parsed["file"],
        "new_file": new_parsed["file"],
        "no_gcode_change": (len(changed_objs) == 0 and len(changed_layers) == 0),
        "layers": {"before": len(old_parsed["layer_nums"]), "after": len(new_parsed["layer_nums"])},
        "estimated_time": {"before": old_parsed["header"]["estimated_time"],
                           "after": new_parsed["header"]["estimated_time"]},
        "filament_weights_g": {"before": old_parsed["header"]["filament_weights_g"],
                               "after": new_parsed["header"]["filament_weights_g"]},
        "config_diffs": cfg_diffs,
        "changed_objects": changed_objs,
        "unchanged_objects": unchanged_objs,
        "changed_layer_count": len(changed_layers),
        "top_changed_layers": changed_layers[:15],
    }

    if include_lint:
        la = lint_mod.lint(old_parsed)
        lb = lint_mod.lint(new_parsed)
        key = lambda f: (f["category"], f["layer"], f["object"], round(f["bbox"][0]), round(f["bbox"][1]))
        ka = {key(f): f for f in la["findings"]}
        kb = {key(f): f for f in lb["findings"]}
        out["lint_diff"] = {
            "before_summary": la["summary"],
            "after_summary": lb["summary"],
            "resolved": [f for k, f in ka.items() if k not in kb],
            "added": [f for k, f in kb.items() if k not in ka],
        }
    return out
