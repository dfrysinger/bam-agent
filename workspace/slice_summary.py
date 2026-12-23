"""Structured Slice Breakdown Dashboard & Severity-Tiered Error/Lint Summarizer.

Computes exact Model / Flushed / Prime Tower grams, per-filament solid vs flush
usage, per-feature Time and Weight breakdowns, deterministic Split-by-Color
savings tips (no LLM), and severity-tiered blocking errors vs lint warnings.
"""
import json
import math
import os
import re
import zipfile
from collections import defaultdict

from gcode_inspect import lint as gc_lint, view as gc_view
from gcode_inspect.parser import (
    SEG_DZ,
    SEG_FEAT,
    SEG_FIL,
    SEG_SPEED,
    SEG_W,
    SEG_X0,
    SEG_X1,
    SEG_Y0,
    SEG_Y1,
    SEG_OBJ,
)
from workspace import assembly, layout

# Typical FDM filament densities (g/cm^3) for segment volume -> weight attribution
MATERIAL_DENSITY = {
    "PLA": 1.24,
    "PETG": 1.27,
    "ASA": 1.07,
    "ABS": 1.04,
    "TPU": 1.21,
    "PA": 1.14,
    "PC": 1.20,
}

SECONDS_PER_SWAP = 26.0  # typical AMS filament swap + purge cycle duration

# Advisory linter boundary: ONLY true physical/hardware impossibilities reported by
# BambuStudio (currently OUTSIDE_BUILD_PLATE) may enter blocking_errors. Every heuristic
# gcode_inspect/lint.py finding — even severity=="error" such as AIR_PRINT — stays advisory.
HARD_BLOCK_LINT_CATEGORIES = frozenset({"OUTSIDE_BUILD_PLATE"})


def _hex_for_feature(name):
    rgb = gc_view.FEATURE_COLORS.get(name) or (140, 160, 190)
    return "#%02X%02X%02X" % rgb


def _parse_time_str(s):
    if isinstance(s, (int, float)):
        return int(round(s))
    if not s:
        return 0
    total = 0
    for val, unit in re.findall(r"(\d+)\s*([dhms])", str(s).lower()):
        n = int(val)
        if unit == "d":
            total += n * 86400
        elif unit == "h":
            total += n * 3600
        elif unit == "m":
            total += n * 60
        elif unit == "s":
            total += n
    return total


def _parse_gcode_header_extras(path, plate_num):
    """Extract flushed/prime tower/swap/per-filament stats from plate G-code comments when present."""
    out = {
        "flushed_g": None, "model_g": None, "tower_g": None, "swaps": None,
        "per_fil_g": [], "fil_ids": [], "total_g": None, "time_s": None,
    }
    try:
        if path.lower().endswith(".3mf") and zipfile.is_zipfile(path):
            with zipfile.ZipFile(path, "r") as z:
                gc_name = "Metadata/plate_%d.gcode" % int(plate_num)
                if gc_name not in z.namelist():
                    return out
                head = z.read(gc_name)[:65536].decode("utf-8", "replace")
        elif os.path.isfile(path):
            with open(path, "rb") as f:
                head = f.read(65536).decode("utf-8", "replace")
        else:
            return out
    except (OSError, zipfile.BadZipFile):
        return out

    m = re.search(r";\s*total filament weight \[g\]\s*:\s*([0-9.,\s]+)", head)
    if m:
        vals = [float(x) for x in re.findall(r"[0-9]+(?:\.[0-9]+)?", m.group(1))]
        if vals:
            out["per_fil_g"] = vals
            out["total_g"] = round(sum(vals), 2)
    m = re.search(r"(?m)^;\s*filament\s*:\s*([0-9,\s]+)\s*$", head)
    if m:
        ids = [int(x) for x in re.findall(r"\d+", m.group(1))]
        if ids:
            out["fil_ids"] = ids
    m = re.search(r";\s*flush_filament_weight \[g\]\s*:\s*([0-9.,\s]+)", head)
    if m:
        vals = [float(x) for x in re.findall(r"[0-9]+(?:\.[0-9]+)?", m.group(1))]
        if vals:
            out["flushed_g"] = round(sum(vals), 2)
    m = re.search(r";\s*total estimated time:\s*(.+)", head)
    if m:
        out["time_s"] = _parse_time_str(m.group(1))
    m = re.search(r";\s*change_filament_count\s*=\s*(\d+)", head)
    if m:
        out["swaps"] = int(m.group(1))
    return out


def pre_slice_estimate(path, plate_num=1):
    """Return fast pre-slice estimates from embedded 3MF metadata (before CLI finishes)."""
    if not path or not os.path.isfile(path):
        return {"estimated": True, "time_s": None, "total_g": None, "swaps": None}
    plates = assembly.inspect_3mf_plates(path)
    pl = next((p for p in plates if p["plate_num"] == int(plate_num)), None)
    time_s = (pl or {}).get("prediction_s")
    total_g = (pl or {}).get("weight_g")
    swaps = None
    if path.lower().endswith(".3mf") and zipfile.is_zipfile(path):
        ex = _parse_gcode_header_extras(path, plate_num)
        if time_s is None and ex["time_s"]:
            time_s = ex["time_s"]
        if total_g is None and ex["total_g"]:
            total_g = ex["total_g"]
        swaps = ex["swaps"]
    return {"estimated": True, "time_s": time_s, "total_g": total_g, "swaps": swaps}


def _resolve_per_fil_totals(parsed, result_json, extras):
    """Map 0-based project filament index -> total grams using authoritative sparse slot IDs."""
    per_fil_total = {}
    if result_json and result_json.get("filaments"):
        for fl in result_json["filaments"]:
            try:
                idx = max(0, int(fl.get("id", 1)) - 1)
            except (TypeError, ValueError):
                idx = 0
            if fl.get("used_g") is not None and float(fl["used_g"]) > 0:
                per_fil_total[idx] = float(fl["used_g"])
        if per_fil_total:
            return per_fil_total

    si_fils = ((parsed or {}).get("slice_info") or {}).get("filaments") or []
    for fl in si_fils:
        try:
            idx = max(0, int(fl.get("id", 1)) - 1)
        except (TypeError, ValueError):
            continue
        if fl.get("used_g") is not None and float(fl["used_g"]) > 0:
            per_fil_total[idx] = float(fl["used_g"])
    if per_fil_total:
        return per_fil_total

    hdr = (parsed or {}).get("header") or {}
    vals = (extras or {}).get("per_fil_g") or hdr.get("filament_weights_g") or []
    fil_ids = (extras or {}).get("fil_ids") or hdr.get("filaments_used") or []
    if vals:
        if len(fil_ids) == len(vals):
            for fid, g in zip(fil_ids, vals):
                if float(g) > 0:
                    per_fil_total[max(0, int(fid) - 1)] = float(g)
        else:
            for idx, g in enumerate(vals):
                if float(g) > 0:
                    per_fil_total[idx] = float(g)
    return per_fil_total


def fast_slice_filaments(parsed, result_json=None, source_path=None, plate_num=1):
    """Derive the authoritative used-filament list in <1ms from slice metadata/header (no segment scan)."""
    if not parsed:
        return []
    hdr = parsed.get("header") or {}
    cfg = parsed.get("config") or {}
    fil_cols = cfg.get("filament_colour") or hdr.get("filament_colours") or []
    fil_types = cfg.get("filament_type") or hdr.get("filament_types") or []
    fil_ids = cfg.get("filament_settings_id") or []
    extras = _parse_gcode_header_extras(source_path, plate_num) if source_path else {}

    per_fil_total = _resolve_per_fil_totals(parsed, result_json, extras)

    out = []
    for fi in sorted(per_fil_total.keys()):
        ftot = round(per_fil_total[fi], 2)
        if ftot <= 0.0:
            continue
        mat = str(fil_types[fi] if fi < len(fil_types) else "PLA")
        name = str(fil_ids[fi] if fi < len(fil_ids) else mat)
        hx = str(fil_cols[fi] if fi < len(fil_cols) else "#888888")
        if not hx.startswith("#"):
            hx = "#" + hx[:6]
        out.append({
            "slot_key": "fil_%d" % (fi + 1),
            "filament_id": fi + 1,
            "model_idx": fi,
            "extruder": fi + 1,
            "name": name,
            "material": mat,
            "hex": hx[:7].upper(),
            "total_g": ftot,
        })
    return out


def summarize_slice(parsed, result_json=None, plate_parts=None, source_path=None, plate_num=1,
                    bed_mm=layout.DEFAULT_BED_MM, exclude_mm=layout.DEFAULT_EXCLUDE_MM,
                    lint_report=None):
    """Build the complete Print Drawer breakdown & severity-tiered error/warning payload."""
    hdr = parsed.get("header") or {}
    cfg = parsed.get("config") or {}
    fil_cols = cfg.get("filament_colour") or hdr.get("filament_colours") or []
    fil_types = cfg.get("filament_type") or hdr.get("filament_types") or []
    fil_ids = cfg.get("filament_settings_id") or []

    # Accumulate segment-level time, weight, prime tower weight, swaps, and per-object filament sets
    feat_time = defaultdict(float)
    feat_wt = defaultdict(float)
    fil_model_wt = defaultdict(float)
    fil_tower_wt = defaultdict(float)
    obj_fils = defaultdict(set)

    swaps = 0
    prev_fil = None
    layers = parsed.get("layers") or {}
    for lnum in parsed.get("layer_nums") or sorted(layers.keys()):
        ld = layers.get(lnum) or {}
        lay_h = max(0.04, float(ld.get("height") or 0.2))
        for s in ld.get("segs") or ():
            dx = float(s[SEG_X1]) - float(s[SEG_X0])
            dy = float(s[SEG_Y1]) - float(s[SEG_Y0])
            length = math.hypot(dx, dy)
            if length <= 1e-6:
                continue
            w = max(0.2, float(s[SEG_W] or 0.42))
            dz = max(0.04, float(s[SEG_DZ]) if float(s[SEG_DZ] or 0.0) > 0.0 else lay_h)
            spd = max(5.0, float(s[SEG_SPEED] or 60.0))
            ft = str(s[SEG_FEAT] or "Other")
            fi = int(s[SEG_FIL] or 0)
            obj_name = str(s[SEG_OBJ] or "")

            mat = layout.normalize_material(fil_types[fi] if fi < len(fil_types) else "PLA")
            dens = MATERIAL_DENSITY.get(mat, 1.24)
            # Volume mm^3 -> cm^3 (/1000) * g/cm^3
            wt_g = (length * w * dz / 1000.0) * dens
            dt_s = length / spd

            feat_time[ft] += dt_s
            feat_wt[ft] += wt_g
            if ft in ("Prime tower", "Wipe tower"):
                fil_tower_wt[fi] += wt_g
            else:
                fil_model_wt[fi] += wt_g
                if obj_name:
                    obj_fils[obj_name].add(fi)

            if prev_fil is not None and fi != prev_fil:
                swaps += 1
            prev_fil = fi

    extras = _parse_gcode_header_extras(source_path, plate_num) if source_path else {}
    if extras.get("swaps") is not None:
        swaps = max(swaps, int(extras["swaps"]))

    # Determine authoritative total weight & per-filament totals (result_json > slice_info > gcode header > segment sum)
    per_fil_total = _resolve_per_fil_totals(parsed, result_json, extras)

    seg_model_total = sum(fil_model_wt.values())
    seg_tower_total = sum(fil_tower_wt.values())
    if not per_fil_total:
        for fi in set(fil_model_wt.keys()) | set(fil_tower_wt.keys()):
            per_fil_total[fi] = round(fil_model_wt[fi] + fil_tower_wt[fi], 2)

    total_g = round(sum(per_fil_total.values()), 2)
    tower_g = round(seg_tower_total, 2)
    if extras.get("flushed_g") is not None:
        flushed_g = round(float(extras["flushed_g"]), 2)
        model_g = round(max(0.0, total_g - flushed_g - tower_g), 2)
    else:
        raw_flush = max(0.0, total_g - seg_model_total - seg_tower_total)
        # If segment estimate slightly exceeds total_g, scale cleanly
        if raw_flush < 0.05 and swaps > 0:
            flushed_g = 0.0
            model_g = round(max(0.0, total_g - tower_g), 2)
        else:
            flushed_g = round(raw_flush, 2)
            model_g = round(max(0.0, total_g - flushed_g - tower_g), 2)

    # Reconcile exact sum: model_g + flushed_g + tower_g == total_g
    drift = round(total_g - (model_g + flushed_g + tower_g), 2)
    model_g = round(max(0.0, model_g + drift), 2)

    # Total print time
    if result_json and result_json.get("estimated_seconds"):
        time_s = int(round(float(result_json["estimated_seconds"])))
    elif extras.get("time_s"):
        time_s = int(extras["time_s"])
    elif hdr.get("estimated_time"):
        time_s = _parse_time_str(hdr["estimated_time"])
    else:
        time_s = int(round(sum(feat_time.values()) + swaps * SECONDS_PER_SWAP))

    # Build By-Filament breakdown (solid model+tower vs striped flush per spool)
    by_filament = []
    for fi in sorted(per_fil_total.keys()):
        ftot = round(per_fil_total[fi], 2)
        if ftot <= 0.0:
            continue
        fmod = min(ftot, round(fil_model_wt.get(fi, 0.0) + fil_tower_wt.get(fi, 0.0), 2))
        fflush = round(max(0.0, ftot - fmod), 2)
        if flushed_g > 0 and fflush == 0 and total_g > 0:
            fflush = round(flushed_g * (ftot / total_g), 2)
            fmod = round(max(0.0, ftot - fflush), 2)
        mat = str(fil_types[fi] if fi < len(fil_types) else "PLA")
        name = str(fil_ids[fi] if fi < len(fil_ids) else mat)
        hx = str(fil_cols[fi] if fi < len(fil_cols) else "#888888")
        if not hx.startswith("#"):
            hx = "#" + hx[:6]
        by_filament.append({
            "slot_key": "fil_%d" % (fi + 1),
            "filament_id": fi + 1,
            "model_idx": fi,
            "extruder": fi + 1,
            "name": name,
            "material": mat,
            "hex": hx[:7].upper(),
            "total_g": ftot,
            "model_g": fmod,
            "flush_g": fflush,
        })

    # Build By-Feature breakdown (both Time and Weight)
    swap_time_s = round(swaps * SECONDS_PER_SWAP, 1) if swaps > 0 else 0.0
    if swap_time_s > 0:
        feat_time["Filament changes"] = swap_time_s
    if flushed_g > 0:
        feat_wt["Flushed (Purge)"] = flushed_g

    raw_ft_sum = max(1e-6, sum(feat_time.values()))
    raw_fw_sum = max(1e-6, sum(feat_wt.values()))
    all_feats = sorted(
        set(feat_time.keys()) | set(feat_wt.keys()),
        key=lambda k: feat_time.get(k, 0.0) / raw_ft_sum + feat_wt.get(k, 0.0) / raw_fw_sum,
        reverse=True,
    )
    by_feature = []
    for fn in all_feats[:8]:
        t_frac = feat_time.get(fn, 0.0) / raw_ft_sum
        w_frac = feat_wt.get(fn, 0.0) / raw_fw_sum
        by_feature.append({
            "name": fn,
            "color_hex": "#F4C244" if fn in ("Filament changes", "Flushed (Purge)") else _hex_for_feature(fn),
            "time_s": int(round(time_s * t_frac)),
            "time_pct": int(round(t_frac * 100.0)),
            "weight_g": round(total_g * w_frac, 2),
            "weight_pct": int(round(w_frac * 100.0)),
        })

    # Deterministic Split-by-Color recommendation (zero LLM!)
    split_color_tip = None
    waste_g = round(flushed_g + tower_g, 1)
    used_fils = {fi for s in obj_fils.values() for fi in s}
    all_single_color = bool(obj_fils) and all(len(s) == 1 for s in obj_fils.values())
    if swaps >= 4 and len(used_fils) >= 2 and all_single_color and waste_g >= 5.0:
        split_color_tip = {
            "action": "split_by_color",
            "saves_g": waste_g,
            "saves_s": int(round(swap_time_s)),
            "message": "Single-color parts — saves %.1fg & %dm." % (waste_g, max(1, int(round(swap_time_s / 60.0)))),
        }

    # Severity-tiered Blocking Errors vs Non-Blocking Lint Warnings:
    # Only true physical/hardware impossibilities (plate out-of-bounds, cutter exclusion zone,
    # slicer OUTSIDE_BUILD_PLATE) hard-block printing; heuristic G-code lint findings are always
    # surfaced as non-blocking warnings (high-severity lint errors sorted first).
    blocking_errors = []
    warnings = []
    if plate_parts:
        blocking_errors.extend(layout.detect_plate_violations(plate_parts, bed_mm=bed_mm, exclude_mm=exclude_mm))

    rep = lint_report if lint_report is not None else gc_lint.lint(parsed)
    for idx, f in enumerate(rep.get("findings") or (), 1):
        sev = str(f.get("severity") or "warn").lower()
        cat = str(f.get("category") or "LINT")
        is_hard_block = (sev == "error") and (cat in HARD_BLOCK_LINT_CATEGORIES)
        cat_title = str(f.get("title") or (gc_lint.CATEGORY_META.get(cat) or {}).get("title") or cat.replace("_", " ").title())
        hint = str(f.get("hint") or (gc_lint.CATEGORY_META.get(cat) or {}).get("hint") or "")
        part_nm = str(f.get("object") or "")
        item = {
            "id": "lint_%d_%s" % (idx, cat),
            "finding_id": f.get("id"),
            "severity": "error" if sev == "error" else "warn",
            "blocking": is_hard_block,
            "kind": cat,
            "category": cat,
            "autofix_kind": None,
            "part_name": part_nm,
            "layer": f.get("layer"),
            "z": f.get("z"),
            "title": ("%s · %s" % (part_nm, cat_title)) if part_nm else cat_title,
            "detail": str(f.get("summary") or ""),
            "hint": hint,
            "bbox": f.get("bbox"),
        }
        if is_hard_block:
            blocking_errors.append(item)
        else:
            warnings.append(item)
    warnings.sort(key=lambda w: 0 if w.get("severity") == "error" else 1)

    bed_type = str(cfg.get("curr_bed_type") or "Textured PEI Plate")
    bt_low = bed_type.lower()
    if "textured" in bt_low:
        bed_temps = cfg.get("textured_plate_temp")
    elif "supertack" in bt_low:
        bed_temps = cfg.get("supertack_plate_temp")
    elif "engineering" in bt_low:
        bed_temps = cfg.get("eng_plate_temp")
    elif "cool" in bt_low:
        bed_temps = cfg.get("cool_plate_temp")
    else:
        bed_temps = cfg.get("hot_plate_temp")
    bed_temp_c = None
    if isinstance(bed_temps, list) and bed_temps:
        try:
            bed_temp_c = int(round(float(bed_temps[0])))
        except (TypeError, ValueError):
            pass

    return {
        "estimated": False,
        "time_s": time_s,
        "total_g": total_g,
        "model_g": model_g,
        "flushed_g": flushed_g,
        "tower_g": tower_g,
        "swaps": swaps,
        "layers": len(parsed.get("layer_nums") or ()),
        "bed_type": bed_type,
        "bed_temp_c": bed_temp_c,
        "by_filament": by_filament,
        "by_feature": by_feature,
        "split_color_tip": split_color_tip,
        "blocking_errors": blocking_errors,
        "warnings": warnings,
    }
