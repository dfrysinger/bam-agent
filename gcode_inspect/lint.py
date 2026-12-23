"""Deterministic preflight linter for Bambu Studio .gcode.3mf / .gcode files.

Catches the 8 classes of slicer & print defects mined from real multi-week print iterations:
  1. CONFIG_SANITY       layer count vs model height, curr_bed_type mismatch, scarf no-op,
                         stale flush_volumes_matrix, TPU/ASA support material/gap conflicts
  2. AIR_PRINT           outer/inner wall beads on layer i with <30% contact on layer i-1 + supports
  3. UNCLOSED_LOOP       outer-wall perimeter chains on layers 1..5 that fail to close
  4. SPEED_JUMP          >=4x feedrate cliff exiting Overhang wall / Bridge onto Outer/Inner wall
  5. THERMAL_MUSHROOM    small cross-section islands printed fast with short layer time
  6. SEAM_KEEPOUT        outer-wall seam columns landing inside user-specified keep-out boxes
  7. MULTICOLOUR_ORDER   larger surrounding filament printing before an enclosed inlay on layers 1..3
  8. FIRST_LAYER_ISLAND  tiny isolated layer-1 islands (<15 mm^2) without a nearby brim

Pure Python + Pillow (no shapely/trimesh/matplotlib required).
"""
import math
from collections import defaultdict

from PIL import Image, ImageChops, ImageDraw

from gcode_inspect.parser import (
    NON_MODEL_FEATURES,
    SEG_DZ,
    SEG_FEAT,
    SEG_FIL,
    SEG_FLOW,
    SEG_OBJ,
    SEG_SPEED,
    SEG_W,
    SEG_X0,
    SEG_X1,
    SEG_Y0,
    SEG_Y1,
    SEG_ZTOP,
    SUPPORT_FEATURES,
    load_settings,
)

BASELINE_CHECK_KEYS = (
    "curr_bed_type", "layer_height", "initial_layer_print_height", "wall_loops",
    "sparse_infill_density", "outer_wall_speed", "inner_wall_speed", "initial_layer_speed",
    "overhang_1_4_speed", "overhang_2_4_speed", "overhang_3_4_speed", "overhang_4_4_speed",
    "bridge_speed", "enable_support", "support_type", "support_top_z_distance",
    "seam_position", "seam_slope_type", "override_filament_scarf_seam_setting",
    "brim_type", "elefant_foot_compensation", "filament_type",
    "nozzle_temperature", "hot_plate_temp", "textured_plate_temp",
)
BASELINE_SAFETY_KEYS = frozenset({
    "curr_bed_type", "nozzle_temperature", "hot_plate_temp", "textured_plate_temp",
    "enable_support", "support_top_z_distance", "filament_type",
})

MASK_PX_PER_MM = 10.0           # 0.1 mm resolution (~4x finer than 0.42 mm nozzle)
_VIEW_SKIP_FEATS = frozenset({"Prime tower", "Wipe tower", "Custom"})


def _layer_view_index_map(segs):
    """Map raw index in ld['segs'] -> filtered segment index used by workspace /api/slice/3d."""
    out = {}
    fi = 0
    for i, s in enumerate(segs):
        if s[SEG_FEAT] in _VIEW_SKIP_FEATS:
            continue
        out[i] = fi
        fi += 1
    return out


def _seg_len(s):
    return math.hypot(s[SEG_X1] - s[SEG_X0], s[SEG_Y1] - s[SEG_Y0])


def _hex_rgb(h):
    h = (h or "").lstrip("#")
    if len(h) < 6:
        return None
    try:
        return int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
    except ValueError:
        return None


def _lum(rgb):
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]


def _draw_segs_on_mask(dr, segs, x0, y0, scale, include_support=True, expand_mm=0.34):
    for s in segs:
        ft = s[SEG_FEAT]
        if ft in NON_MODEL_FEATURES and not (include_support and ft in SUPPORT_FEATURES):
            continue
        r = max(1.0, ((s[SEG_W] + expand_mm) * 0.5) * scale)
        p0 = ((s[SEG_X0] - x0) * scale, (s[SEG_Y0] - y0) * scale)
        p1 = ((s[SEG_X1] - x0) * scale, (s[SEG_Y1] - y0) * scale)
        dx, dy = p1[0] - p0[0], p1[1] - p0[1]
        seg_l = math.hypot(dx, dy)
        if seg_l > 1e-4:
            nx, ny = (-dy / seg_l) * r, (dx / seg_l) * r
            dr.polygon([
                (p0[0] + nx, p0[1] + ny),
                (p1[0] + nx, p1[1] + ny),
                (p1[0] - nx, p1[1] - ny),
                (p0[0] - nx, p0[1] - ny),
            ], fill=255)
        dr.ellipse([p0[0] - r, p0[1] - r, p0[0] + r, p0[1] + r], fill=255)
        dr.ellipse([p1[0] - r, p1[1] - r, p1[0] + r, p1[1] + r], fill=255)


def _layer_mask(segs, bbox, scale=MASK_PX_PER_MM, pad_mm=2.0, include_support=True, expand_mm=0.34):
    """Rasterize extruded segments onto a 1-channel Pillow mask; returns (im, x0, y0, scale).

    `expand_mm` accounts for the finite width of the bead printed ON TOP of this layer (default 0.34 mm:
    a 0.42 mm bead whose centerline is within ~0.38 mm of the previous bead still physically overlaps it,
    allowing normal 45-deg chamfers and elephant-foot compensation while catching true air-prints).
    """
    x0, y0, x1, y1 = bbox[0] - pad_mm, bbox[1] - pad_mm, bbox[2] + pad_mm, bbox[3] + pad_mm
    w = max(8, int(math.ceil((x1 - x0) * scale)) + 1)
    h = max(8, int(math.ceil((y1 - y0) * scale)) + 1)
    im = Image.new("L", (w, h), 0)
    dr = ImageDraw.Draw(im)
    _draw_segs_on_mask(dr, segs, x0, y0, scale, include_support=include_support, expand_mm=expand_mm)
    return im, x0, y0, scale


def _seg_support_ratio(s, mask_px, w_px, h_px, x0, y0, scale):
    """Fraction of sample points along segment `s` that land on non-zero pixels of `mask_px`."""
    L = _seg_len(s)
    n = max(2, int(math.ceil(L / 0.25)) + 1)
    hits = 0
    for k in range(n):
        t = k / (n - 1)
        px = int(round(((s[SEG_X0] + (s[SEG_X1] - s[SEG_X0]) * t) - x0) * scale))
        py = int(round(((s[SEG_Y0] + (s[SEG_Y1] - s[SEG_Y0]) * t) - y0) * scale))
        if 0 <= px < w_px and 0 <= py < h_px and mask_px[px, py]:
            hits += 1
    return hits / n


CATEGORY_META = {
    "AIR_PRINT": {
        "title": "Printing Over Air",
        "hint": "Plastic is extruded with nothing underneath it — add supports, lower overhang angle, or re-orient the part.",
    },
    "UNCLOSED_LOOP": {
        "title": "Open Outer Wall",
        "hint": "An early-layer outer wall didn't close into a complete loop — inspect the gap on that layer for thin walls or mesh holes.",
    },
    "SPEED_JUMP": {
        "title": "Sudden Speed Jump",
        "hint": "Print speed spikes abruptly right after a slow overhang/bridge, which can leave a glossy band or ripple — slow outer walls or enable overhang slowdown.",
    },
    "THERMAL_MUSHROOM": {
        "title": "Overheating Risk (Small Tip)",
        "hint": "A tiny cross-section prints back-to-back without enough time to cool, which can soften and blob — increase Minimum Layer Time or add a second part/prime tower.",
    },
    "FIRST_LAYER_ISLAND": {
        "title": "Tiny First-Layer Footprint",
        "hint": "A very small isolated footprint touches the bed without a brim and could detach mid-print — enable a brim or re-orient the part.",
    },
    "MULTICOLOUR_ORDER": {
        "title": "Color Print Order",
        "hint": "The larger surrounding color prints before an enclosed inlay on early layers, which can smear into the inlay — print the inlay color first.",
    },
    "SEAM_KEEPOUT": {
        "title": "Seam in Keep-Out Zone",
        "hint": "A vertical Z-seam column lands inside a keep-out region — change seam position or paint the seam elsewhere.",
    },
    "PLATE_TYPE_MISMATCH": {
        "title": "Build Plate Mismatch",
        "hint": "The file was sliced for a different build plate than selected — re-slice for the plate installed on the printer.",
    },
    "LAYER_COUNT_MISMATCH": {
        "title": "Incomplete Slice",
        "hint": "The sliced layer count doesn't match the model height — re-slice and check that all objects are on the plate.",
    },
    "SCARF_NOOP": {
        "title": "Scarf Seam Not Active",
        "hint": "Scarf seams were enabled on the model, but filament settings overrode them — enable 'Override filament scarf seam setting' if you want scarf seams.",
    },
    "MATERIAL_SUPPORT_CONFLICT": {
        "title": "Support Material Conflict",
        "hint": "Support settings conflict with the main filament material (risk of welded supports or softening at high bed temps).",
    },
    "FLUSH_MATRIX_STALE": {
        "title": "Low Dark-to-Light Flush",
        "hint": "Flush volume from a dark filament to a light filament looks low — recalculate flush volumes in Bambu Studio to prevent color bleed.",
    },
    "OUTSIDE_BUILD_PLATE": {
        "title": "Outside Build Plate",
        "hint": "Part of the print extends outside the printable area — move or scale parts back onto the bed.",
    },
    "SLICER_WARNING": {
        "title": "Slicer Warning",
        "hint": "Reported directly by Bambu Studio during slicing.",
    },
    "BASELINE_DRIFT": {
        "title": "Setting Differs from Baseline",
        "hint": "A sliced setting differs from your baseline profile.",
    },
}


def _extract_wall_chains(segs, feature="Outer wall", gap_tol=0.08):
    """Group contiguous segments of `feature` (string or set/tuple of feature names) into polyline chains."""
    feats = {feature} if isinstance(feature, str) else set(feature)
    chains = []
    cur = []
    for s in segs:
        if s[SEG_FEAT] not in feats:
            if cur:
                chains.append(cur)
                cur = []
            continue
        if cur:
            prev = cur[-1]
            if prev[SEG_OBJ] != s[SEG_OBJ] or math.hypot(s[SEG_X0] - prev[SEG_X1], s[SEG_Y0] - prev[SEG_Y1]) > gap_tol:
                chains.append(cur)
                cur = [s]
            else:
                cur.append(s)
        else:
            cur = [s]
    if cur:
        chains.append(cur)
    return chains


def _chain_bbox(ch):
    xs = [s[SEG_X0] for s in ch] + [ch[-1][SEG_X1]]
    ys = [s[SEG_Y0] for s in ch] + [ch[-1][SEG_Y1]]
    return (round(min(xs), 2), round(min(ys), 2), round(max(xs), 2), round(max(ys), 2))


def _check_config(parsed, expect_plate=None):
    findings = []
    cfg = parsed["config"]
    hdr = parsed["header"]
    ms = parsed["model_settings"]
    lnums = parsed["layer_nums"]

    # 1a. Layer count sanity
    n_layers = len(lnums)
    if hdr["total_layers"] and abs(n_layers - hdr["total_layers"]) > 1:
        findings.append({
            "severity": "error", "category": "LAYER_COUNT_MISMATCH", "object": "", "layer": 1, "z": 0.0,
            "bbox": parsed["bbox"],
            "summary": "Header reports %d layers but G-code has %d layers" % (hdr["total_layers"], n_layers),
        })
    if n_layers <= 1:
        findings.append({
            "severity": "error", "category": "LAYER_COUNT_MISMATCH", "object": "", "layer": 1, "z": 0.0,
            "bbox": parsed["bbox"],
            "summary": "File sliced to only %d layer(s) — check plate filament sequence / build flags" % n_layers,
        })
    elif hdr["max_z_height"] and lnums:
        top_z = parsed["layers"][lnums[-1]]["z"]
        if hdr["max_z_height"] - top_z > 0.6:
            findings.append({
                "severity": "warn", "category": "LAYER_COUNT_MISMATCH", "object": "", "layer": lnums[-1], "z": top_z,
                "bbox": parsed["bbox"],
                "summary": "Top layer Z=%.2f mm is below header max_z_height=%.2f mm" % (top_z, hdr["max_z_height"]),
            })

    # 1b. Plate type check
    bed_type = cfg.get("curr_bed_type") or ""
    if expect_plate:
        want = expect_plate.lower()
        got = bed_type.lower()
        if want not in got:
            findings.append({
                "severity": "error", "category": "PLATE_TYPE_MISMATCH", "object": "", "layer": 1, "z": 0.0,
                "bbox": parsed["bbox"],
                "summary": "Sliced for %r, expected plate matching %r" % (bed_type or "unknown", expect_plate),
            })

    # 1c. Scarf seam requested vs actually emitted in G-code
    scarf_requested = (cfg.get("seam_slope_type") not in (None, "", "none")) or any(
        ov.get("seam_slope_type") not in (None, "", "none") for ov in ms["object_overrides"].values()
    )
    scarf_segs = sum(
        1 for ld in parsed["layers"].values() for s in ld["segs"]
        if s[SEG_FEAT] == "Outer wall" and abs(s[SEG_DZ]) > 1e-4
    )
    if scarf_requested and scarf_segs == 0:
        findings.append({
            "severity": "error", "category": "SCARF_NOOP", "object": "", "layer": 1, "z": 0.0,
            "bbox": parsed["bbox"],
            "summary": "seam_slope_type was requested but 0 Z-ramped outer-wall moves exist in G-code "
                       "(check override_filament_scarf_seam_setting=1)",
        })

    # 1d. Material x support conflicts (TPU with tight PLA gap; PLA interface under ASA/ABS)
    ftypes = [str(x).upper() for x in (cfg.get("filament_type") or [])]
    used_idx = [i - 1 for i in (hdr["filaments_used"] or []) if 0 < i <= len(ftypes)]
    used_types = {ftypes[i] for i in used_idx} if used_idx else set(ftypes)
    has_support = any(s[SEG_FEAT] in SUPPORT_FEATURES for ld in parsed["layers"].values() for s in ld["segs"])
    if has_support:
        try:
            z_dist = float(cfg.get("support_top_z_distance") or 0.2)
        except ValueError:
            z_dist = 0.2
        if "TPU" in used_types and z_dist < 0.22:
            findings.append({
                "severity": "warn", "category": "MATERIAL_SUPPORT_CONFLICT", "object": "", "layer": 1, "z": 0.0,
                "bbox": parsed["bbox"],
                "summary": "TPU print has supports with PLA-tuned support_top_z_distance=%.2f mm (<0.22 welds solid)" % z_dist,
            })
        iface = cfg.get("support_interface_filament")
        try:
            iface_i = int(iface) - 1 if iface not in (None, "", 0, "0") else None
        except ValueError:
            iface_i = None
        if iface_i is not None and 0 <= iface_i < len(ftypes):
            if ftypes[iface_i] == "PLA" and ({"ASA", "ABS"} & used_types):
                findings.append({
                    "severity": "error", "category": "MATERIAL_SUPPORT_CONFLICT", "object": "", "layer": 1, "z": 0.0,
                    "bbox": parsed["bbox"],
                    "summary": "PLA support interface configured under ASA/ABS (softens at 100 C chamber/bed soak)",
                })

    # 1e. Stale flush_volumes_matrix check (dark -> light transition with suspiciously low flush)
    cols = cfg.get("filament_colour") or []
    fmat = cfg.get("flush_volumes_matrix") or []
    n_fil = len(cols)
    if n_fil >= 2 and len(used_idx) >= 2 and len(fmat) == n_fil * n_fil:
        for i in used_idx:
            for j in used_idx:
                if i == j:
                    continue
                c1, c2 = _hex_rgb(cols[i]), _hex_rgb(cols[j])
                if not c1 or not c2:
                    continue
                # Dark-to-light jump (e.g. black -> white/yellow/orange) normally needs >= 350 mm^3
                if _lum(c1) < 50 and _lum(c2) > 150:
                    try:
                        vol = float(fmat[i * n_fil + j])
                    except ValueError:
                        continue
                    if vol < 250:
                        findings.append({
                            "severity": "warn", "category": "FLUSH_MATRIX_STALE", "object": "", "layer": 1, "z": 0.0,
                            "bbox": parsed["bbox"],
                            "summary": "Dark %s -> light %s flush volume is only %.0f mm^3 (stale flush_volumes_matrix?)"
                                       % (cols[i], cols[j], vol),
                        })

    # 1f. Bambu slice_info.config warnings & out-of-bounds flag
    si = parsed.get("slice_info") or {}
    if si.get("outside"):
        findings.append({
            "severity": "error", "category": "OUTSIDE_BUILD_PLATE", "object": "", "layer": 1, "z": 0.0,
            "bbox": parsed["bbox"],
            "summary": "slice_info.config reports object(s) extend outside the build plate",
        })
    for w in si.get("warnings") or []:
        lvl = (w.get("level") or "").lower()
        findings.append({
            "severity": "error" if lvl == "error" else "warn",
            "category": "SLICER_WARNING", "object": "", "layer": 1, "z": 0.0,
            "bbox": parsed["bbox"],
            "summary": "Bambu Studio warning%s: %s" % (
                (" [%s]" % w["code"]) if w.get("code") else "", w.get("msg") or ""),
        })

    return findings, {
        "curr_bed_type": bed_type,
        "filament_types": ftypes,
        "filament_colours": cols,
        "scarf_ramp_segments": scarf_segs,
        "m900_count": len(parsed["m900_events"]),
        "max_accel": parsed["max_accel"],
        "support_used": bool(si.get("support_used")) or has_support,
        "label_object_enabled": si.get("label_object_enabled"),
    }


def _check_baseline(parsed, baseline):
    """Compare project_settings against a baseline preset dict or .3mf/.json path."""
    if not baseline:
        return [], {}
    base_cfg = load_settings(baseline) if isinstance(baseline, str) else baseline
    cfg = parsed["config"]
    diffs = {}
    findings = []
    for k in BASELINE_CHECK_KEYS:
        if k not in base_cfg or k not in cfg:
            continue
        if cfg[k] != base_cfg[k]:
            diffs[k] = {"baseline": base_cfg[k], "actual": cfg[k]}
            if k in BASELINE_SAFETY_KEYS:
                findings.append({
                    "severity": "warn",
                    "category": "BASELINE_DRIFT",
                    "object": "",
                    "layer": 1,
                    "z": 0.0,
                    "bbox": parsed["bbox"],
                    "key": k,
                    "summary": "Setting %s drifted from baseline: %r -> %r" % (k, base_cfg[k], cfg[k]),
                })
    return findings, diffs


def _support_window_segs(parsed, layer_idx, z_dist=0.2):
    """Collect underlying model & support segments physically supporting layer at `layer_idx`.

    Handles per-object / variable layer heights (where `layer_idx - 1` may belong to a different
    object at a slightly different Z) and support top Z-distance gaps (where Support interface sits
    ~0.2 mm below the model bottom).
    """
    lnums = parsed["layer_nums"]
    ln = lnums[layer_idx]
    ld = parsed["layers"][ln]
    z = ld["z"]
    lh = max(ld["height"], 0.12)
    # Include layers within ~1.4x layer height below z (min 0.28 mm, max 0.45 mm) for model beads,
    # and slightly deeper for support/interface beads to bridge support_top_z_distance.
    model_win = min(0.45, max(0.28, lh * 1.45))
    supp_win = min(0.65, max(model_win, z_dist + lh + 0.12))
    out = []
    for j in range(layer_idx - 1, -1, -1):
        pld = parsed["layers"][lnums[j]]
        dz = z - pld["z"]
        if dz > supp_win + 1e-6:
            break
        if dz < 1e-4:
            continue
        if dz <= model_win + 1e-6:
            for s in pld["segs"]:
                if s[SEG_FEAT] not in NON_MODEL_FEATURES or s[SEG_FEAT] in SUPPORT_FEATURES:
                    out.append(s)
        else:
            for s in pld["segs"]:
                if s[SEG_FEAT] in SUPPORT_FEATURES:
                    out.append(s)
    return out


def _filled_interior_mask(under, bbox, scale=2.0, pad_mm=2.0):
    """Build a mask of internal sparse-infill cavities on the preceding layer (100% scarf- and hole-safe).

    Draws Outer wall contours as sealed barriers (value 1) and flood-fills from every Sparse infill /
    Internal solid infill midpoint (value 255). Exterior air and open holes (T-slots, screw bores)
    contain no infill, so they stay 0; only true internal infill cavities inside the body become 255.
    """
    x0, y0, x1, y1 = bbox[0] - pad_mm, bbox[1] - pad_mm, bbox[2] + pad_mm, bbox[3] + pad_mm
    w = max(8, int(math.ceil((x1 - x0) * scale)) + 1)
    h = max(8, int(math.ceil((y1 - y0) * scale)) + 1)
    im = Image.new("L", (w, h), 0)
    dr = ImageDraw.Draw(im)
    pw = max(2, int(round(0.45 * scale)))
    has_outer = False
    for s in under:
        if s[SEG_FEAT] in ("Outer wall", "Overhang wall"):
            has_outer = True
            p0 = ((s[SEG_X0] - x0) * scale, (s[SEG_Y0] - y0) * scale)
            p1 = ((s[SEG_X1] - x0) * scale, (s[SEG_Y1] - y0) * scale)
            dr.line([p0, p1], fill=1, width=pw)
    if not has_outer:
        return im, x0, y0, scale

    # Mark exterior air from border (0, 0) as 2 so an open wall can never flood exterior into interior
    ImageDraw.floodfill(im, (0, 0), 2)
    px = im.load()
    for s in under:
        if s[SEG_FEAT] in ("Sparse infill", "Internal solid infill", "Floating vertical shell"):
            mx = int(round((((s[SEG_X0] + s[SEG_X1]) * 0.5) - x0) * scale))
            my = int(round((((s[SEG_Y0] + s[SEG_Y1]) * 0.5) - y0) * scale))
            if 0 <= mx < w and 0 <= my < h and px[mx, my] == 0:
                ImageDraw.floodfill(im, (mx, my), 255)
    # Convert barrier (1) and exterior (2) to 0, keeping only sealed interior infill cavities (255)
    im = im.point(lambda v: 255 if v == 255 else 0)
    return im, x0, y0, scale


def _check_air_prints(parsed, min_run_mm=1.5, contact_thresh=0.30):
    """Detect Outer/Inner wall beads on layer i>=2 with <30% physical overlap on underlying layers.

    Internal Inner-wall perimeters sitting strictly inside the previous layer's sealed infill cavities
    (e.g. framing a Top surface over sparse infill) are excluded so only true exterior or hole-edge
    air prints are flagged.
    """
    findings = []
    lnums = parsed["layer_nums"]
    bbox = parsed["bbox"]
    try:
        z_dist = float(parsed["config"].get("support_top_z_distance") or 0.2)
    except ValueError:
        z_dist = 0.2

    for idx, ln in enumerate(lnums):
        if idx == 0:
            continue
        ld = parsed["layers"][ln]
        segs = ld["segs"]
        if ld["z"] <= max(ld["height"], 0.25) + 0.02:
            # First-layer Z (e.g. second object's first layer at same Z) sits on the bed
            continue
        wall_segs = [s for s in segs if s[SEG_FEAT] in ("Outer wall", "Inner wall")]
        if not wall_segs:
            continue
        under = _support_window_segs(parsed, idx, z_dist=z_dist)
        if not under:
            continue
        prev_mask, x0, y0, _ = _layer_mask(under, bbox, scale=MASK_PX_PER_MM, include_support=True)
        w_px, h_px = prev_mask.size
        prev_px = prev_mask.load()
        prev_dr = ImageDraw.Draw(prev_mask)
        im_int, int_x0, int_y0, int_scale = _filled_interior_mask(under, bbox, scale=2.0)
        int_w, int_h = im_int.size
        interior_px = im_int.load()

        # Group by ascending sub-layer Z when a layer contains stacked sub-layer passes (e.g. P3C
        # color mixing / interlocking walls with Z=5.86 + Z=6.00 inside Layer 30) so upper passes
        # physically see the lower sub-layer already printed beneath them instead of duplicating errors!
        z_bands = defaultdict(list)
        for si, s in enumerate(segs):
            zt = round(float(s[SEG_ZTOP]), 2) if len(s) > SEG_ZTOP and s[SEG_ZTOP] is not None else round(ld["z"], 2)
            z_bands[zt].append((si, s))
        ordered_bands = [z_bands[zt] for zt in sorted(z_bands.keys())] if len(z_bands) > 1 else [list(enumerate(segs))]

        runs_by_obj = defaultdict(list)
        vmap = _layer_view_index_map(segs)
        run = []
        run_idxs = []
        run_len = 0.0
        run_c_sum = 0.0
        run_spd_sum = 0.0

        def flush_run():
            nonlocal run, run_idxs, run_len, run_c_sum, run_spd_sum
            if run and run_len >= min_run_mm:
                avg_c = run_c_sum / max(run_len, 1e-6)
                avg_spd = run_spd_sum / max(run_len, 1e-6)
                runs_by_obj[run[0][SEG_OBJ]].append({
                    "feat": run[0][SEG_FEAT],
                    "bbox": _chain_bbox(run),
                    "seg_indices": list(run_idxs),
                    "length_mm": round(run_len, 2),
                    "contact_pct": round(avg_c * 100, 1),
                    "mean_speed": round(avg_spd, 1),
                })
            run, run_idxs, run_len, run_c_sum, run_spd_sum = [], [], 0.0, 0.0, 0.0

        for b_idx, band in enumerate(ordered_bands):
            for si, s in band:
                if s[SEG_FEAT] not in ("Outer wall", "Inner wall"):
                    flush_run()
                    continue
                L = _seg_len(s)
                if L < 0.05:
                    continue
                c = _seg_support_ratio(s, prev_px, w_px, h_px, x0, y0, MASK_PX_PER_MM)
                if c < contact_thresh:
                    # Benign internal walls sitting strictly inside the previous layer's sealed infill cavity
                    # (Inner walls framing Top surfaces, or multi-color Outer walls along internal color seams):
                    # open holes / exterior air contain no infill so interior_px stays 0 there.
                    inside_ratio = _seg_support_ratio(s, interior_px, int_w, int_h, int_x0, int_y0, int_scale)
                    if inside_ratio >= 0.70:
                        flush_run()
                        continue
                    if run and (run[-1][SEG_OBJ] != s[SEG_OBJ]
                                or math.hypot(s[SEG_X0] - run[-1][SEG_X1], s[SEG_Y0] - run[-1][SEG_Y1]) > 0.5):
                        flush_run()
                    run.append(s)
                    if si in vmap:
                        run_idxs.append(vmap[si])
                    run_len += L
                    run_c_sum += c * L
                    run_spd_sum += s[SEG_SPEED] * L
                else:
                    flush_run()
            flush_run()
            if b_idx + 1 < len(ordered_bands):
                _draw_segs_on_mask(prev_dr, [s for _, s in band], x0, y0, MASK_PX_PER_MM, include_support=True)
                prev_px = prev_mask.load()

        for obj, runs in runs_by_obj.items():
            # Fast unsupported walls (>=50 mm/s) or long upper pure-air runs (>=5 mm at <5% contact) are errors;
            # slow overhang fillets (slicer already slowed to <45 mm/s on bed-level chamfer z<=0.45) are warnings.
            def _sev(r):
                if r["mean_speed"] >= 50.0 and r["contact_pct"] < 15.0:
                    return "error"
                if r["length_mm"] >= 5.0 and r["contact_pct"] < 5.0:
                    if ld["z"] <= 0.45 and r["mean_speed"] < 45.0:
                        return "warn"
                    return "error"
                return "warn"

            if len(runs) <= 3:
                for r in runs:
                    findings.append({
                        "severity": _sev(r),
                        "category": "AIR_PRINT",
                        "object": obj,
                        "layer": ln,
                        "z": ld["z"],
                        "bbox": r["bbox"],
                        "seg_indices": r["seg_indices"],
                        "length_mm": r["length_mm"],
                        "contact_pct": r["contact_pct"],
                        "mean_speed": r["mean_speed"],
                        "summary": "Layer %d (z=%.2f) %s %.1f mm over air (%.0f%% contact, %.0f mm/s)"
                                   % (ln, ld["z"], r["feat"], r["length_mm"], r["contact_pct"], r["mean_speed"]),
                    })
            else:
                worst = max(runs, key=lambda r: (1 if _sev(r) == "error" else 0, r["length_mm"] * (100 - r["contact_pct"])))
                total_mm = round(sum(r["length_mm"] for r in runs), 1)
                sev = "error" if any(_sev(r) == "error" for r in runs) else "warn"
                all_idxs = [ix for r in runs for ix in r["seg_indices"]]
                findings.append({
                    "severity": sev,
                    "category": "AIR_PRINT",
                    "object": obj,
                    "layer": ln,
                    "z": ld["z"],
                    "bbox": worst["bbox"],
                    "seg_indices": all_idxs,
                    "run_count": len(runs),
                    "total_length_mm": total_mm,
                    "length_mm": worst["length_mm"],
                    "contact_pct": worst["contact_pct"],
                    "mean_speed": worst["mean_speed"],
                    "summary": "Layer %d (z=%.2f) %d unsupported wall runs totaling %.1f mm "
                               "(worst %.1f mm at %.0f%% contact, %.0f mm/s)"
                               % (ln, ld["z"], len(runs), total_mm, worst["length_mm"], worst["contact_pct"], worst["mean_speed"]),
                })
    return findings


def _check_unclosed_loops(parsed, max_layer=5):
    """Detect Outer/Overhang perimeter loops on early layers (1..max_layer) that genuinely fail to close.

    Bambu Studio classifies overhanging/chamfered segments of an outer perimeter as 'Overhang wall';
    chaining ('Outer wall', 'Overhang wall') together prevents splitting a 100%-closed perimeter into
    false-positive open fragments.
    """
    findings = []
    for ln in parsed["layer_nums"]:
        if ln > max_layer:
            break
        ld = parsed["layers"][ln]
        segs = ld["segs"]
        vmap = _layer_view_index_map(segs)
        id_to_vidx = {id(s): vmap[i] for i, s in enumerate(segs) if i in vmap}
        for ch in _extract_wall_chains(segs, ("Outer wall", "Overhang wall")):
            if not any(s[SEG_FEAT] == "Outer wall" for s in ch):
                continue
            total_len = sum(_seg_len(s) for s in ch)
            if total_len < 3.0:
                continue
            has_scarf = any(abs(s[SEG_DZ]) > 1e-4 for s in ch)
            if has_scarf:
                continue
            gap = math.hypot(ch[-1][SEG_X1] - ch[0][SEG_X0], ch[-1][SEG_Y1] - ch[0][SEG_Y0])
            w = ch[0][SEG_W]
            if max(0.85, 2.0 * w) < gap < 15.0:
                findings.append({
                    "severity": "warn",
                    "category": "UNCLOSED_LOOP",
                    "object": ch[0][SEG_OBJ],
                    "layer": ln,
                    "z": ld["z"],
                    "bbox": _chain_bbox(ch),
                    "seg_indices": [id_to_vidx[id(s)] for s in ch if id(s) in id_to_vidx],
                    "gap_mm": round(gap, 2),
                    "summary": "Layer %d (z=%.2f mm) outer wall has a %.2f mm open gap (perimeter %.1f mm)"
                               % (ln, ld["z"], gap, total_len),
                })
    return findings


def _check_speed_jumps(parsed, min_ratio=4.0, min_high_speed=120.0):
    """Flag abrupt >=4x speed cliffs when a wall leaves Overhang wall / Bridge onto Outer/Inner wall."""
    findings = []
    seen = set()
    for ln in parsed["layer_nums"]:
        ld = parsed["layers"][ln]
        segs = ld["segs"]
        vmap = _layer_view_index_map(segs)
        for i in range(1, len(segs)):
            a, b = segs[i - 1], segs[i]
            if a[SEG_OBJ] != b[SEG_OBJ]:
                continue
            if a[SEG_FEAT] in ("Overhang wall", "Bridge") and b[SEG_FEAT] in ("Outer wall", "Inner wall"):
                if math.hypot(b[SEG_X0] - a[SEG_X1], b[SEG_Y0] - a[SEG_Y1]) > 0.3:
                    continue
                if a[SEG_SPEED] > 0 and b[SEG_SPEED] >= min_high_speed and b[SEG_SPEED] / a[SEG_SPEED] >= min_ratio:
                    key = (b[SEG_OBJ], round(b[SEG_X0], 0), round(b[SEG_Y0], 0))
                    if key in seen:
                        continue
                    seen.add(key)
                    # Collect exact transition + immediate contiguous fast wall ribbon so the cliff is clearly visible
                    s_idxs = []
                    for j in range(max(0, i - 2), min(len(segs), i + 5)):
                        if segs[j][SEG_OBJ] == b[SEG_OBJ] and j in vmap:
                            s_idxs.append(vmap[j])
                    findings.append({
                        "severity": "warn",
                        "category": "SPEED_JUMP",
                        "object": b[SEG_OBJ],
                        "layer": ln,
                        "z": ld["z"],
                        "bbox": (round(b[SEG_X0] - 2, 2), round(b[SEG_Y0] - 2, 2),
                                 round(b[SEG_X0] + 2, 2), round(b[SEG_Y0] + 2, 2)),
                        "seg_indices": s_idxs,
                        "speed_before": round(a[SEG_SPEED], 1),
                        "speed_after": round(b[SEG_SPEED], 1),
                        "summary": "Layer %d (z=%.2f) %s -> %s speed cliff %.0f -> %.0f mm/s (%.1fx)"
                                   % (ln, ld["z"], a[SEG_FEAT], b[SEG_FEAT], a[SEG_SPEED], b[SEG_SPEED],
                                      b[SEG_SPEED] / a[SEG_SPEED]),
                    })
    return findings


def _check_thermal_mushroom(parsed):
    """Flag tiny cross-sections printed fast across >=3 consecutive layers with short whole-layer cooling (<3.5s, >40 mm/s).

    Measures full-plate layer duration (not just the single object) so multi-part plates where other parts
    give the small feature plenty of cooling time do not trigger false positives.
    """
    hits = defaultdict(list)    # obj -> [(layer, z, whole_layer_t_s, mean_spd, bbox)]
    for ln in parsed["layer_nums"]:
        ld = parsed["layers"][ln]
        model_segs = [s for s in ld["segs"] if s[SEG_FEAT] not in NON_MODEL_FEATURES]
        if not model_segs:
            continue
        whole_layer_t = sum(_seg_len(s) / max(s[SEG_SPEED], 1.0) for s in model_segs)
        if whole_layer_t >= 3.5:
            # Other parts or larger geometry on this layer provide >=3.5s of cooling before the nozzle returns!
            continue
        by_obj = defaultdict(list)
        for s in model_segs:
            by_obj[s[SEG_OBJ]].append(s)
        for obj, osegs in by_obj.items():
            xs = [s[SEG_X0] for s in osegs] + [s[SEG_X1] for s in osegs]
            ys = [s[SEG_Y0] for s in osegs] + [s[SEG_Y1] for s in osegs]
            dx, dy = max(xs) - min(xs), max(ys) - min(ys)
            area = dx * dy
            if max(dx, dy) >= 8.0 and area >= 25.0:
                continue
            walls = [s for s in osegs if s[SEG_FEAT] == "Outer wall"]
            if not walls:
                continue
            mean_spd = sum(s[SEG_SPEED] * _seg_len(s) for s in walls) / max(sum(_seg_len(s) for s in walls), 1e-6)
            if mean_spd > 40.0:
                hits[obj].append((ln, ld["z"], whole_layer_t, mean_spd, (round(min(xs), 2), round(min(ys), 2),
                                                                         round(max(xs), 2), round(max(ys), 2))))
    findings = []
    for obj, rows in hits.items():
        # Group into contiguous layer runs (gap <= 1 layer) and require >= 3 consecutive hot layers
        runs = []
        cur = []
        for r in rows:
            if cur and r[0] > cur[-1][0] + 1:
                if len(cur) >= 3:
                    runs.append(cur)
                cur = [r]
            else:
                cur.append(r)
        if len(cur) >= 3:
            runs.append(cur)
        for run in runs:
            first, last = run[0], run[-1]
            min_t = min(r[2] for r in run)
            max_spd = max(r[3] for r in run)
            findings.append({
                "severity": "warn",
                "category": "THERMAL_MUSHROOM",
                "object": obj,
                "layer": first[0],
                "z": first[1],
                "bbox": first[4],
                "layer_range": [first[0], last[0]],
                "summary": "%d consecutive layers (L%d–L%d) finish in as little as %.1fs/layer at %.0f mm/s — too fast to cool cleanly"
                           % (len(run), first[0], last[0], min_t, max_spd),
            })
    return findings


def _check_seams(parsed, keepouts=None):
    """Extract outer-wall seam columns; flag any falling inside optional keepout boxes [(x0,y0,x1,y1)]."""
    cols = defaultdict(list)    # (obj, rx, ry) -> [(layer, x, y, scarf)]
    for ln in parsed["layer_nums"]:
        ld = parsed["layers"][ln]
        for ch in _extract_wall_chains(ld["segs"], "Outer wall"):
            sx, sy = ch[0][SEG_X0], ch[0][SEG_Y0]
            scarf = any(abs(s[SEG_DZ]) > 1e-4 for s in ch)
            cols[(ch[0][SEG_OBJ], round(sx), round(sy))].append((ln, sx, sy, scarf))

    seam_summary = []
    findings = []
    for (obj, rx, ry), pts in sorted(cols.items(), key=lambda kv: -len(kv[1])):
        mx = round(sum(p[1] for p in pts) / len(pts), 2)
        my = round(sum(p[2] for p in pts) / len(pts), 2)
        scarf_n = sum(1 for p in pts if p[3])
        rec = {"object": obj, "x": mx, "y": my, "layers": len(pts), "scarf_layers": scarf_n,
               "layer_range": [pts[0][0], pts[-1][0]]}
        seam_summary.append(rec)
        for box in keepouts or []:
            if box[0] <= mx <= box[2] and box[1] <= my <= box[3]:
                findings.append({
                    "severity": "error",
                    "category": "SEAM_KEEPOUT",
                    "object": obj,
                    "layer": pts[0][0],
                    "z": parsed["layers"][pts[0][0]]["z"],
                    "bbox": (round(mx - 2, 2), round(my - 2, 2), round(mx + 2, 2), round(my + 2, 2)),
                    "summary": "Seam column (%d layers) at (%.1f, %.1f) lands inside keepout box %s"
                               % (len(pts), mx, my, box),
                })
    return findings, seam_summary[:25]


def _check_multicolour_order(parsed):
    """On layers 1..3, warn when a surrounding filament prints before an enclosed inlay filament."""
    findings = []
    for ln in parsed["layer_nums"]:
        if ln > 3:
            break
        ld = parsed["layers"][ln]
        by_obj_order = defaultdict(list)
        by_obj_boxes = defaultdict(dict)
        for s in ld["segs"]:
            if s[SEG_FEAT] in NON_MODEL_FEATURES:
                continue
            obj = s[SEG_OBJ]
            fi = s[SEG_FIL]
            if fi not in by_obj_order[obj]:
                by_obj_order[obj].append(fi)
            b = by_obj_boxes[obj].get(fi)
            xs = (s[SEG_X0], s[SEG_X1])
            ys = (s[SEG_Y0], s[SEG_Y1])
            if b is None:
                by_obj_boxes[obj][fi] = [min(xs), min(ys), max(xs), max(ys)]
            else:
                b[0] = min(b[0], xs[0], xs[1]); b[1] = min(b[1], ys[0], ys[1])
                b[2] = max(b[2], xs[0], xs[1]); b[3] = max(b[3], ys[0], ys[1])
        for obj, order in by_obj_order.items():
            if len(order) < 2:
                continue
            f_boxes = by_obj_boxes[obj]
            for pos_a, fa in enumerate(order):
                ba = f_boxes.get(fa)
                if not ba:
                    continue
                aa = (ba[2] - ba[0]) * (ba[3] - ba[1])
                for fb in order[pos_a + 1:]:
                    bb = f_boxes.get(fb)
                    if not bb:
                        continue
                    ab = (bb[2] - bb[0]) * (bb[3] - bb[1])
                    # fb strictly inside ba and significantly smaller -> inlay printed AFTER surrounding body
                    if (ba[0] <= bb[0] and ba[1] <= bb[1] and bb[2] <= ba[2] and bb[3] <= ba[3]
                            and aa > max(2.0 * ab, ab + 20.0)):
                        findings.append({
                            "severity": "warn",
                            "category": "MULTICOLOUR_ORDER",
                            "object": obj,
                            "layer": ln,
                            "z": ld["z"],
                            "bbox": tuple(round(v, 2) for v in bb),
                            "summary": "Layer %d prints surrounding filament %d before enclosed inlay filament %d "
                                       "(seam blob can bite inlay; set plate print_sequence)" % (ln, fa + 1, fb + 1),
                        })
                        break
    return findings


def _check_first_layer(parsed):
    """Flag tiny isolated layer-1 islands (<15 mm^2) without a nearby brim, and report bottom fill angle."""
    findings = []
    info = {"dominant_fill_angle_deg": None, "island_count": 0}
    ld = parsed["layers"].get(1)
    if not ld:
        return findings, info

    # Dominant bottom-surface fill angle
    angle_len = defaultdict(float)
    for s in ld["segs"]:
        if s[SEG_FEAT] in ("Bottom surface", "Internal solid infill"):
            L = _seg_len(s)
            if L > 1.0:
                ang = round(math.degrees(math.atan2(s[SEG_Y1] - s[SEG_Y0], s[SEG_X1] - s[SEG_X0])) % 180.0, 1)
                angle_len[round(ang * 2) / 2.0] += L
    if angle_len:
        info["dominant_fill_angle_deg"] = max(angle_len.items(), key=lambda kv: kv[1])[0]

    # Connected component check on coarse 1 mm grid for layer-1 islands
    model_cells = set()
    brim_cells = set()
    for s in ld["segs"]:
        ft = s[SEG_FEAT]
        if ft in ("Skirt", "Prime tower", "Wipe tower", "Custom"):
            continue
        target = brim_cells if ft == "Brim" else (model_cells if ft not in NON_MODEL_FEATURES else None)
        if target is None:
            continue
        L = _seg_len(s)
        n = max(2, int(math.ceil(L / 0.5)) + 1)
        for k in range(n):
            t = k / (n - 1)
            gx = int(math.floor(s[SEG_X0] + (s[SEG_X1] - s[SEG_X0]) * t))
            gy = int(math.floor(s[SEG_Y0] + (s[SEG_Y1] - s[SEG_Y0]) * t))
            target.add((gx, gy))

    seen = set()
    islands = []
    for cell in model_cells:
        if cell in seen:
            continue
        comp = []
        stack = [cell]
        seen.add(cell)
        while stack:
            cx, cy = stack.pop()
            comp.append((cx, cy))
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    nb = (cx + dx, cy + dy)
                    if nb in model_cells and nb not in seen:
                        seen.add(nb)
                        stack.append(nb)
        islands.append(comp)
    info["island_count"] = len(islands)

    for comp in islands:
        area_mm2 = len(comp)        # 1x1 mm cells
        if area_mm2 >= 15:
            continue
        has_brim = any((cx + dx, cy + dy) in brim_cells for cx, cy in comp for dx in (-2, -1, 0, 1, 2) for dy in (-2, -1, 0, 1, 2))
        if not has_brim:
            xs = [c[0] for c in comp]; ys = [c[1] for c in comp]
            findings.append({
                "severity": "warn",
                "category": "FIRST_LAYER_ISLAND",
                "object": "",
                "layer": 1,
                "z": ld["z"],
                "bbox": (float(min(xs)), float(min(ys)), float(max(xs) + 1), float(max(ys) + 1)),
                "area_mm2": area_mm2,
                "summary": "Tiny isolated layer-1 island (~%d mm^2) at (%.0f, %.0f) without brim/hold-down (peel risk)"
                           % (area_mm2, sum(xs) / len(xs), sum(ys) / len(ys)),
            })
    return findings, info


def lint(parsed, expect_plate=None, keepouts=None, baseline=None):
    """Run all deterministic preflight checks on a parsed slice; returns structured JSON report."""
    findings = []
    cfg_f, cfg_info = _check_config(parsed, expect_plate=expect_plate)
    findings.extend(cfg_f)
    base_f, base_diffs = _check_baseline(parsed, baseline)
    findings.extend(base_f)
    findings.extend(_check_air_prints(parsed))
    findings.extend(_check_unclosed_loops(parsed))
    findings.extend(_check_speed_jumps(parsed))
    findings.extend(_check_thermal_mushroom(parsed))
    seam_f, seam_cols = _check_seams(parsed, keepouts=keepouts)
    findings.extend(seam_f)
    findings.extend(_check_multicolour_order(parsed))
    fl_f, fl_info = _check_first_layer(parsed)
    findings.extend(fl_f)

    # Resolve numeric object identify_ids (e.g. "5004") to real part names from slice_info / model_settings,
    # and attach plain-English titles & actionable fix hints to every finding!
    obj_name_map = {}
    for oid, nm in ((parsed.get("model_settings") or {}).get("object_names") or {}).items():
        if oid and nm:
            obj_name_map[str(oid)] = str(nm)
    for o in ((parsed.get("slice_info") or {}).get("objects") or ()):
        oid = str(o.get("id") or "")
        nm = str(o.get("name") or "")
        if oid and nm:
            obj_name_map[oid] = nm

    # Assign stable sequential finding IDs (errors first, then warnings)
    findings.sort(key=lambda f: (0 if f["severity"] == "error" else 1, f["layer"], f["category"]))
    for i, f in enumerate(findings, 1):
        f["id"] = "F%03d" % i
        raw_obj = str(f.get("object") or "")
        if raw_obj and raw_obj in obj_name_map:
            f["object_id"] = raw_obj
            f["object"] = obj_name_map[raw_obj]
        meta = CATEGORY_META.get(f.get("category") or "", {})
        if meta.get("title") and not f.get("title"):
            f["title"] = meta["title"]
        if meta.get("hint") and not f.get("hint"):
            f["hint"] = meta["hint"]

    # Peak speed / flow stats (computed from real E volumetric flow, filtering micro-priming blips)
    max_speed = 0.0
    max_flow = 0.0
    for ld in parsed["layers"].values():
        for s in ld["segs"]:
            if s[SEG_FEAT] in NON_MODEL_FEATURES:
                continue
            if _seg_len(s) < 0.2:
                continue
            if s[SEG_SPEED] > max_speed:
                max_speed = s[SEG_SPEED]
            fl = s[SEG_FLOW]
            if fl > max_flow:
                max_flow = fl

    counts = defaultdict(int)
    for f in findings:
        counts[f["category"]] += 1

    errors = sum(1 for f in findings if f["severity"] == "error")
    warns = sum(1 for f in findings if f["severity"] == "warn")
    rep = {
        "ok": errors == 0,
        "file": parsed["file"],
        "plate": parsed["plate"],
        "layers": len(parsed["layer_nums"]),
        "objects": len(parsed["objects"]),
        "estimated_time": parsed["header"]["estimated_time"],
        "filament_weights_g": parsed["header"]["filament_weights_g"],
        "config": cfg_info,
        "first_layer": fl_info,
        "stats": {"max_speed_mms": round(max_speed, 1), "max_flow_mm3s": round(max_flow, 1)},
        "seam_columns": seam_cols[:10],
        "summary": {"errors": errors, "warnings": warns, "by_category": dict(counts)},
        "findings": findings,
    }
    if baseline is not None:
        rep["baseline_diffs"] = base_diffs
    return rep
