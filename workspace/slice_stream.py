"""Stateless 2D/3D slice packing and frustum region streaming for bam-studio.

Produces:
- 2D layer JSON payloads (`build_slice_meta`, `build_slice_layer_payload`)
- Compact `s3d_v5_i16` full-stack binary buffers (`pack_slice_3d`)
- Single-layer unsimplified 3D binary payloads (`build_slice_layer_3d_payload`)
- 16x16x16 spatial brick index (`ensure_region_grid`) and per-ray frustum
  high-detail region patches (`build_slice_region_3d_payload`)
"""
import hashlib
import json
import math
import os
import struct
import threading
import uuid

from gcode_inspect import lint as gc_lint, view as gc_view
from gcode_inspect.parser import (
    NON_MODEL_FEATURES,
    SEG_DZ,
    SEG_FAN,
    SEG_FEAT,
    SEG_FIL,
    SEG_FLOW,
    SEG_SPEED,
    SEG_TEMP,
    SEG_W,
    SEG_X0,
    SEG_X1,
    SEG_Y0,
    SEG_Y1,
    SEG_ZTOP,
    VIEW_SKIP_FEATURES,
)

FEAT_LIST = list(gc_view.FEATURE_COLORS.keys())
FEAT_INDEX = {k: i for i, k in enumerate(FEAT_LIST)}
FEAT_HEX = ["#%02X%02X%02X" % gc_view.FEATURE_COLORS[k] for k in FEAT_LIST]

S3D_SCHEMA_VERSION = "s3d_v5_i16_v5"

INTERIOR_FEATURES = frozenset((
    "Inner wall",
    "Sparse infill",
    "Internal solid infill",
))
_INTERIOR_FEATS = INTERIOR_FEATURES
_OUTER_FEATS = frozenset((
    "Outer wall",
    "Overhang wall",
))
_SUPPORT_FEATS = frozenset((
    "Support",
    "Support interface",
))
_SURFACE_FEATS = frozenset((
    "Top surface",
    "Bottom surface",
    "Bridge",
    "Gap infill",
))


def _has_open_shell_config(cfg):
    """Return True if slicer config sets 0 walls, 0 top shells, or 0 bottom shells (intentionally exposed infill)."""
    if not isinstance(cfg, dict):
        return False
    for key in ("wall_loops", "top_shell_layers", "bottom_shell_layers"):
        v = cfg.get(key)
        if v is None:
            continue
        vals = v if isinstance(v, (list, tuple)) else [v]
        for item in vals:
            try:
                if int(float(str(item).strip())) == 0:
                    return True
            except (TypeError, ValueError):
                pass
    return False


def _simplify_layer_segs(segs, tol_mm, max_len_mm=8.0, scarf_top_ids=None, feat_tol_map=None):
    """Streaming chord-merge polyline simplifier for dense below-layer toolpaths.

    Merges consecutive connected sub-millimeter chords sharing (feature, filament)
    whenever every skipped intermediate vertex stays within feature-specific `tol_mm`
    of the merged chord and total chord length <= `max_len_mm`. Preserves all scarf
    segments, sharp corners, and exact chain endpoints.
    """
    if not segs or (tol_mm <= 0.0 and not feat_tol_map):
        return segs
    out = []
    default_tol2 = tol_mm * tol_mm
    default_max2 = max_len_mm * max_len_mm
    scarf_tops = scarf_top_ids or ()
    n = len(segs)
    i = 0
    while i < n:
        s0 = segs[i]
        feat = s0[SEG_FEAT]
        fil = s0[SEG_FIL]
        ztop0 = s0[SEG_ZTOP] if len(s0) > SEG_ZTOP else None
        if abs(s0[SEG_DZ]) > 1e-4 or id(s0) in scarf_tops:
            out.append(s0)
            i += 1
            continue
        if feat_tol_map is not None:
            ft_pair = feat_tol_map.get(feat)
            if ft_pair is not None:
                tol2, max_len2 = ft_pair
            else:
                tol2, max_len2 = default_tol2, default_max2
        else:
            tol2, max_len2 = default_tol2, default_max2
        if tol2 <= 0.0:
            out.append(s0)
            i += 1
            continue
        ax, ay = s0[SEG_X0], s0[SEG_Y0]
        bx, by = s0[SEG_X1], s0[SEG_Y1]
        mids = []
        j = i + 1
        while j < n:
            sj = segs[j]
            if sj[SEG_FEAT] != feat or sj[SEG_FIL] != fil or abs(sj[SEG_DZ]) > 1e-4 or id(sj) in scarf_tops:
                break
            if ztop0 is not None and len(sj) > SEG_ZTOP and abs(sj[SEG_ZTOP] - ztop0) > 0.005:
                break
            if (sj[SEG_X0] - bx) ** 2 + (sj[SEG_Y0] - by) ** 2 > 1e-4:
                break
            cx, cy = sj[SEG_X1], sj[SEG_Y1]
            dx, dy = cx - ax, cy - ay
            len2 = dx * dx + dy * dy
            if len2 > max_len2 or len2 < 1e-8:
                break
            inv_len2 = 1.0 / len2
            ok = True
            t = ((bx - ax) * dx + (by - ay) * dy) * inv_len2
            if t < -0.02 or t > 1.02:
                ok = False
            else:
                px = ax + t * dx
                py = ay + t * dy
                if (bx - px) ** 2 + (by - py) ** 2 > tol2:
                    ok = False
            if ok and mids:
                for mx, my in mids:
                    tm = ((mx - ax) * dx + (my - ay) * dy) * inv_len2
                    if tm < -0.02 or tm > 1.02:
                        ok = False
                        break
                    qdx = mx - (ax + tm * dx)
                    qdy = my - (ay + tm * dy)
                    if qdx * qdx + qdy * qdy > tol2:
                        ok = False
                        break
            if not ok:
                break
            mids.append((bx, by))
            bx, by = cx, cy
            j += 1
        if j == i + 1:
            out.append(s0)
        else:
            merged = list(s0)
            merged[SEG_X1] = bx
            merged[SEG_Y1] = by
            out.append(tuple(merged))
        i = j
    return out


def build_slice_meta(p, rep=None, plate_id=None):
    """Build JSON metadata summary for a parsed G-code slice."""
    if not p:
        return None
    return {
        "plate_id": plate_id,
        "file": p["file"],
        "plate": p["plate"],
        "bbox": [round(v, 2) for v in p["bbox"]],
        "layers": p["layer_nums"],
        "layer_z": {str(ln): p["layers"][ln]["z"] for ln in p["layer_nums"]},
        "header": p["header"],
        "filament_colours": p["config"].get("filament_colour") or ["#DCDCDC", "#50AFFF", "#FF9137", "#4BDC82"],
        "filament_types": p["config"].get("filament_type") or [],
        "filament_vendors": p["config"].get("filament_vendor") or [],
        "feat_names": FEAT_LIST,
        "feat_colors": FEAT_HEX,
        "interior_features": sorted(INTERIOR_FEATURES),
        "bed_type": str((p.get("config") or {}).get("curr_bed_type") or "Textured PEI Plate"),
        "lint": rep,
    }


def build_slice_layer_payload(p, layer_num, include_support=False):
    """Build 2D JSON layer payload (segments, travels, seams, optional support ratio)."""
    if not p or layer_num not in p["layers"]:
        return None
    ld = p["layers"][layer_num]
    lnums = p["layer_nums"]
    idx = lnums.index(layer_num)

    prev_px = None
    m_x0 = m_y0 = 0.0
    m_w = m_h = 0
    if include_support and idx > 0:
        try:
            z_dist = float(p["config"].get("support_top_z_distance") or 0.2)
        except ValueError:
            z_dist = 0.2
        under = gc_lint._support_window_segs(p, idx, z_dist=z_dist)
        if under:
            pm, m_x0, m_y0, _ = gc_lint._layer_mask(
                under, p["bbox"], scale=gc_lint.MASK_PX_PER_MM, pad_mm=2.0, include_support=True
            )
            m_w, m_h = pm.size
            prev_px = pm.load()

    segs_out = []
    for s in ld["segs"]:
        if s[SEG_FEAT] in VIEW_SKIP_FEATURES:
            continue
        supp = -1
        if prev_px is not None and s[SEG_FEAT] not in NON_MODEL_FEATURES:
            ratio = gc_lint._seg_support_ratio(s, prev_px, m_w, m_h, m_x0, m_y0, gc_lint.MASK_PX_PER_MM)
            supp = 2 if ratio >= 0.70 else (1 if ratio >= 0.30 else 0)
        segs_out.append([
            round(s[SEG_X0], 2), round(s[SEG_Y0], 2), round(s[SEG_X1], 2), round(s[SEG_Y1], 2),
            round(s[SEG_W], 2), round(s[SEG_SPEED], 1), round(s[SEG_FLOW], 1),
            FEAT_INDEX.get(s[SEG_FEAT], -1), s[SEG_FIL], 1 if abs(s[SEG_DZ]) > 1e-4 else 0, supp,
            round(s[SEG_TEMP], 1), round(s[SEG_FAN], 1),
        ])
    travels_out = [[round(a, 2), round(b, 2), round(c, 2), round(d, 2)] for a, b, c, d in ld["travels"]]
    seams_out = []
    for ch in gc_lint._extract_wall_chains(ld["segs"], "Outer wall"):
        sx, sy = ch[0][SEG_X0], ch[0][SEG_Y0]
        ex, ey = ch[-1][SEG_X1], ch[-1][SEG_Y1]
        scarf = 1 if any(abs(s[SEG_DZ]) > 1e-4 for s in ch) else 0
        is_open = 1 if ((ex - sx) ** 2 + (ey - sy) ** 2) > 0.36 else 0
        seams_out.append([round(sx, 2), round(sy, 2), round(ex, 2), round(ey, 2), scarf, is_open])
    return {
        "layer": layer_num,
        "z": ld["z"],
        "height": ld["height"],
        "filaments": [f + 1 for f in ld["filaments"]],
        "segs": segs_out,
        "travels": travels_out,
        "seams": seams_out,
    }


def _s3d_disk_cache_path(cache_dir, file_sig, plate_num, mesh_bbox):
    if not cache_dir or not file_sig:
        return None
    ab_sig = tuple(round(v, 1) for v in mesh_bbox) if mesh_bbox else None
    ck_raw = f"{S3D_SCHEMA_VERSION}|{file_sig}|{plate_num or 1}|{ab_sig}"
    ck_h = hashlib.sha256(ck_raw.encode("utf-8")).hexdigest()[:20]
    return os.path.join(cache_dir, f"s3d_{ck_h}.v4.bin")


def _extract_scarf_top_ids(segs, lh_est):
    scarf_top_ids = set()
    for ch in gc_lint._extract_wall_chains(segs, "Outer wall"):
        scarf_segs = [s for s in ch if abs(s[SEG_DZ]) > 1e-4]
        if not scarf_segs:
            continue
        sc_mids = [((ss[SEG_X0] + ss[SEG_X1]) * 0.5, (ss[SEG_Y0] + ss[SEG_Y1]) * 0.5) for ss in scarf_segs]
        for ts in reversed(ch):
            if abs(ts[SEG_DZ]) > 1e-4:
                break
            tw = ts[SEG_W] or 0.42
            td = tw * ts[SEG_SPEED]
            th = (ts[SEG_FLOW] / td / 0.90) if (td > 1e-4 and ts[SEG_FLOW] > 1e-4) else lh_est
            mx = (ts[SEG_X0] + ts[SEG_X1]) * 0.5
            my = (ts[SEG_Y0] + ts[SEG_Y1]) * 0.5
            near_floor = any((mx - fx) ** 2 + (my - fy) ** 2 <= 0.65 for fx, fy in sc_mids)
            if th < lh_est * 0.92 or near_floor:
                scarf_top_ids.add(id(ts))
            else:
                break
    return scarf_top_ids


def pack_slice_3d(
    p,
    mesh_bbox=None,
    include_seams=True,
    cache_dir=None,
    file_sig=None,
    save_disk_cache=False,
):
    """Unified `s3d_v5_i16` binary packer for both Workspace 3D Slice View and Dashboard 3D View.

    Returns `(blob_bytes, ranges_tuple, simplified_bool)` where
    `ranges_tuple = (sp_lo, sp_span, fl_lo, fl_span, default_lh)`.
    """
    try:
        default_lh = float(p["config"].get("layer_height") or 0.2)
    except (TypeError, ValueError):
        default_lh = 0.2

    s3d_disk_path = _s3d_disk_cache_path(cache_dir, file_sig, p.get("plate"), mesh_bbox)
    if s3d_disk_path and os.path.isfile(s3d_disk_path) and os.path.getsize(s3d_disk_path) > 16:
        try:
            with open(s3d_disk_path, "rb") as f:
                blob = f.read()
            hlen = struct.unpack_from("<I", blob, 0)[0]
            hdr_c = json.loads(blob[4:4 + hlen].decode("utf-8"))
            sp_r = hdr_c.get("speed_range") or [10.0, 200.0]
            fl_r = hdr_c.get("flow_range") or [1.0, 18.0]
            ranges_c = (
                float(sp_r[0]), max(1e-3, float(sp_r[1]) - float(sp_r[0])),
                float(fl_r[0]), max(1e-3, float(fl_r[1]) - float(fl_r[0])),
                default_lh,
            )
            return blob, ranges_c, bool(hdr_c.get("simplified"))
        except Exception:
            pass

    raw_seg_total = sum(
        sum(1 for s in p["layers"][ln]["segs"] if s[SEG_FEAT] not in VIEW_SKIP_FEATURES)
        for ln in p["layer_nums"]
    )

    feat_tol_map = None
    if include_seams:
        if raw_seg_total > 6_000_000:
            # Keep curved outer walls AND narrow circular tree-support tubes visually smooth even when zoomed out;
            # concentrate aggressive simplification on hidden interior infill.
            outer_tol, surf_tol, support_tol, inner_tol = 0.09, 0.14, 0.14, 0.42
            outer_max, support_max, inner_max = 5.5, 5.5, 14.0
        elif raw_seg_total > 4_000_000:
            outer_tol, surf_tol, support_tol, inner_tol = 0.08, 0.13, 0.13, 0.36
            outer_max, support_max, inner_max = 5.0, 5.0, 12.0
        elif raw_seg_total > 1_500_000:
            outer_tol, surf_tol, support_tol, inner_tol = 0.07, 0.11, 0.12, 0.28
            outer_max, support_max, inner_max = 5.0, 5.0, 10.0
        elif raw_seg_total > 350_000:
            outer_tol, surf_tol, support_tol, inner_tol = 0.05, 0.08, 0.09, 0.20
            outer_max, support_max, inner_max = 4.5, 4.5, 8.0
        else:
            outer_tol, surf_tol, support_tol, inner_tol = 0.0, 0.0, 0.0, 0.0
            outer_max, support_max, inner_max = 5.0, 5.0, 8.0
        simp_tol_mm = outer_tol
        simplified = inner_tol > 0.0
        if simplified:
            feat_tol_map = {}
            for fn in _OUTER_FEATS:
                feat_tol_map[fn] = (outer_tol * outer_tol, outer_max * outer_max)
            for fn in _SURFACE_FEATS:
                feat_tol_map[fn] = (surf_tol * surf_tol, outer_max * outer_max)
            for fn in _SUPPORT_FEATS:
                feat_tol_map[fn] = (support_tol * support_tol, support_max * support_max)
            # Keep Inner wall & Floating vertical shell in tight chord tolerance so
            # peeking inside concave wall cavities never shows 12mm chords cutting across curved walls!
            feat_tol_map["Inner wall"] = (surf_tol * surf_tol, outer_max * outer_max)
            feat_tol_map["Floating vertical shell"] = (surf_tol * surf_tol, outer_max * outer_max)
            for fn in FEAT_LIST:
                if fn not in feat_tol_map:
                    feat_tol_map[fn] = (inner_tol * inner_tol, inner_max * inner_max)
    else:
        # Dashboard mobile-friendly profile: uniform simplification, no seam overlay needed
        if raw_seg_total > 1_500_000:
            inner_tol, inner_max = 0.12, 6.0
        elif raw_seg_total > 350_000:
            inner_tol, inner_max = 0.06, 5.0
        else:
            inner_tol, inner_max = 0.0, 5.0
        simp_tol_mm = inner_tol
        simplified = inner_tol > 0.0

    # First pass: collect filtered segments, speed/flow ranges, and optional outer-wall seam positions
    layers_meta = []
    filtered_layers = []
    seams_all = []  # (x, y, z, flags): bit0=scarf, bit1=open_gap
    sp_lo, sp_hi = 1e9, 0.0
    fl_lo, fl_hi = 1e9, 0.0
    t_lo, t_hi = 1e9, 0.0
    f_lo, f_hi = 1e9, 0.0
    h_lo, h_hi = 1e9, 0.0
    w_lo, w_hi = 1e9, 0.0
    seg_total = 0

    scarf_top_ids = set()
    for ln in p["layer_nums"]:
        ld = p["layers"][ln]
        lh_est = ld["height"] if (ld["height"] and ld["height"] >= 0.06) else default_lh
        raw_segs = [s for s in ld["segs"] if s[SEG_FEAT] not in VIEW_SKIP_FEATURES]
        seam_start = len(seams_all)
        if include_seams:
            seg_idx_map = {id(s): (i + 1) for i, s in enumerate(raw_segs)}
            lay_seams = []  # (seam_seg, x, y, z, flags)
            # Extract outer wall seams with their exact 1-based seg_in_layer:
            #   flags (bits 0..2): 0 = standard Z-seam (subtle pearl dot, appears when loop closes),
            #                      1 = scarf start (shown via bead gradient, no dot),
            #                      4 = scarf end (shown via bead gradient, no dot)
            for ch in gc_lint._extract_wall_chains(ld["segs"], "Outer wall"):
                sx, sy = ch[0][SEG_X0], ch[0][SEG_Y0]
                end_seg = seg_idx_map.get(id(ch[-1]), seg_idx_map.get(id(ch[0]), 1))
                scarf_segs = [s for s in ch if abs(s[SEG_DZ]) > 1e-4]
                s0 = ch[0]
                denom0 = (s0[SEG_W] or 0.42) * s0[SEG_SPEED]
                bh0 = (s0[SEG_FLOW] / denom0 / 0.90) if (denom0 > 1e-4 and s0[SEG_FLOW] > 1e-4) else (ld["height"] or default_lh)
                bh0 = max(0.06, min(0.80, bh0))
                z_mid = ld["z"] - bh0 * 0.5
                if scarf_segs:
                    sc_sx, sc_sy = scarf_segs[0][SEG_X0], scarf_segs[0][SEG_Y0]
                    sc_ex, sc_ey = scarf_segs[-1][SEG_X1], scarf_segs[-1][SEG_Y1]
                    sc_s_seg = seg_idx_map.get(id(scarf_segs[0]), 1)
                    sc_e_seg = seg_idx_map.get(id(scarf_segs[-1]), end_seg)
                    lay_seams.append((sc_s_seg, sc_sx, sc_sy, z_mid, 1))
                    if (sc_ex - sc_sx) ** 2 + (sc_ey - sc_sy) ** 2 > 0.04:
                        lay_seams.append((sc_e_seg, sc_ex, sc_ey, z_mid, 4))
                    sc_mids = [((ss[SEG_X0] + ss[SEG_X1]) * 0.5, (ss[SEG_Y0] + ss[SEG_Y1]) * 0.5) for ss in scarf_segs]
                    for ts in reversed(ch):
                        if abs(ts[SEG_DZ]) > 1e-4:
                            break
                        tw = ts[SEG_W] or 0.42
                        td = tw * ts[SEG_SPEED]
                        th = (ts[SEG_FLOW] / td / 0.90) if (td > 1e-4 and ts[SEG_FLOW] > 1e-4) else lh_est
                        mx = (ts[SEG_X0] + ts[SEG_X1]) * 0.5
                        my = (ts[SEG_Y0] + ts[SEG_Y1]) * 0.5
                        near_floor = any((mx - fx) ** 2 + (my - fy) ** 2 <= 0.65 for fx, fy in sc_mids)
                        if th < lh_est * 0.92 or near_floor:
                            scarf_top_ids.add(id(ts))
                        else:
                            break
                else:
                    lay_seams.append((end_seg, sx, sy, z_mid, 0))
            lay_seams.sort(key=lambda item: item[0])
            for s_seg, sx, sy, z_mid, flg in lay_seams:
                packed_flag = float(((int(s_seg) & 0x1FFFFF) << 3) | (int(flg) & 7))
                seams_all.append((sx, sy, z_mid, packed_flag))
        seam_count = len(seams_all) - seam_start

        if simplified:
            segs = _simplify_layer_segs(
                raw_segs, inner_tol, inner_max,
                scarf_top_ids if include_seams else None,
                feat_tol_map=feat_tol_map,
            )
        else:
            segs = raw_segs

        layer_entry = {
            "layer": ln,
            "z": round(ld["z"], 3),
            "height": round(ld["height"] or default_lh, 3),
            "start": seg_total,
            "count": len(segs),
            "seam_start": seam_start if include_seams else 0,
            "seam_count": seam_count if include_seams else 0,
        }
        if include_seams:
            layer_entry["raw_count"] = len(raw_segs)
        layers_meta.append(layer_entry)

        for s in segs:
            sp = s[SEG_SPEED]
            fl = s[SEG_FLOW]
            tm = s[SEG_TEMP]
            fn = s[SEG_FAN]
            wm = s[SEG_W] or 0.42
            if sp > 0:
                if sp < sp_lo:
                    sp_lo = sp
                if sp > sp_hi:
                    sp_hi = sp
            if fl > 0:
                if fl < fl_lo:
                    fl_lo = fl
                if fl > fl_hi:
                    fl_hi = fl
            if tm > 0:
                if tm < t_lo:
                    t_lo = tm
                if tm > t_hi:
                    t_hi = tm
            if fn < f_lo:
                f_lo = fn
            if fn > f_hi:
                f_hi = fn
            if wm < w_lo:
                w_lo = wm
            if wm > w_hi:
                w_hi = wm
        filtered_layers.append((ld, segs))
        seg_total += len(segs)

    if sp_lo > sp_hi:
        sp_lo, sp_hi = 10.0, 200.0
    if fl_lo > fl_hi:
        fl_lo, fl_hi = 1.0, 18.0
    if t_lo > t_hi:
        t_lo, t_hi = 190.0, 230.0
    if f_lo > f_hi:
        f_lo, f_hi = 0.0, 100.0
    if w_lo > w_hi:
        w_lo, w_hi = 0.35, 0.55
    sp_span = max(1e-3, sp_hi - sp_lo)
    fl_span = max(1e-3, fl_hi - fl_lo)

    # Pack coordinates as compact Int16 (0.01mm relative to bbox center -> covers 655mm bed at half the bytes!)
    bb = p.get("bbox") or [0.0, 0.0, 256.0, 256.0]
    coord_ox = round((float(bb[0]) + float(bb[2])) * 0.5, 2)
    coord_oy = round((float(bb[1]) + float(bb[3])) * 0.5, 2)
    coords = bytearray(seg_total * 8)
    attrs = bytearray(seg_total * 4)
    dims = bytearray(seg_total * 4)  # [uint16 w_code, uint16 h_x200]
    env = bytearray(seg_total * 4)   # [uint16 temp_x10, uint16 fan_x10]
    seam_buf = bytearray(len(seams_all) * 16)
    pack_h4 = struct.Struct("<hhhh").pack_into
    pack_f4 = struct.Struct("<ffff").pack_into
    pack_u2u2 = struct.Struct("<HH").pack_into

    idx = 0
    for ld, segs in filtered_layers:
        lh_fallback = ld["height"] if (ld["height"] and ld["height"] >= 0.06) else default_lh
        for s in segs:
            qx0 = max(-32767, min(32767, int(round((s[SEG_X0] - coord_ox) * 100.0))))
            qy0 = max(-32767, min(32767, int(round((s[SEG_Y0] - coord_oy) * 100.0))))
            qx1 = max(-32767, min(32767, int(round((s[SEG_X1] - coord_ox) * 100.0))))
            qy1 = max(-32767, min(32767, int(round((s[SEG_Y1] - coord_oy) * 100.0))))
            pack_h4(coords, idx * 8, qx0, qy0, qx1, qy1)
            fi = FEAT_INDEX.get(s[SEG_FEAT], 255)
            fil = max(0, min(255, int(s[SEG_FIL])))
            sp_u8 = max(0, min(255, int(round(((s[SEG_SPEED] - sp_lo) / sp_span) * 255.0))))
            fl_u8 = max(0, min(255, int(round(((s[SEG_FLOW] - fl_lo) / fl_span) * 255.0))))
            aoff = idx * 4
            attrs[aoff] = fi
            attrs[aoff + 1] = fil
            attrs[aoff + 2] = sp_u8
            attrs[aoff + 3] = fl_u8
            w_mm = s[SEG_W] or 0.42
            is_scarf = include_seams and abs(s[SEG_DZ]) > 1e-4
            is_scarf_top = include_seams and (not is_scarf) and (id(s) in scarf_top_ids)
            w_code = max(1, min(16383, int(round(w_mm * 100.0))))
            if is_scarf:
                w_code |= 0x8000
            elif is_scarf_top:
                w_code |= 0x4000
            denom = w_mm * s[SEG_SPEED]
            h_min = 0.015 if (is_scarf or (include_seams and s[SEG_FEAT] == "Outer wall")) else 0.06
            if denom > 1e-4 and s[SEG_FLOW] > 1e-4:
                phys_h = max(h_min, min(0.80, s[SEG_FLOW] / denom / 0.90))
            else:
                phys_h = max(0.06, min(0.80, lh_fallback))
            if not is_scarf:
                if phys_h < h_lo:
                    h_lo = phys_h
                if phys_h > h_hi:
                    h_hi = phys_h
            h_u8 = max(1, min(255, int(round(phys_h * 200.0))))
            zoff_u8 = 0
            if include_seams and not is_scarf and len(s) > SEG_ZTOP:
                z_diff = ld["z"] - s[SEG_ZTOP]
                if z_diff > 0.004:
                    zoff_u8 = min(255, int(round(z_diff * 200.0)))
            h_code = h_u8 | (zoff_u8 << 8)
            pack_u2u2(dims, idx * 4, w_code, h_code)
            t_code = max(0, min(65535, int(round(s[SEG_TEMP] * 10.0))))
            f_code = max(0, min(1000, int(round(s[SEG_FAN] * 10.0))))
            pack_u2u2(env, idx * 4, t_code, f_code)
            idx += 1

    if h_lo > h_hi:
        h_lo, h_hi = 0.08, 0.24

    for si, (sx, sy, sz, sflags) in enumerate(seams_all):
        pack_f4(seam_buf, si * 16, sx, sy, sz, sflags)

    # Compute exact XY alignment offset between sliced G-code and 3MF plate meshes
    align_dx, align_dy = 0.0, 0.0
    if include_seams and mesh_bbox:
        ow_x0, ow_x1 = 1e9, -1e9
        ow_y0, ow_y1 = 1e9, -1e9
        for _, segs in filtered_layers:
            for s in segs:
                if s[SEG_FEAT] == "Outer wall":
                    x0, y0, x1, y1 = s[SEG_X0], s[SEG_Y0], s[SEG_X1], s[SEG_Y1]
                    if x0 < ow_x0:
                        ow_x0 = x0
                    if x1 < ow_x0:
                        ow_x0 = x1
                    if x0 > ow_x1:
                        ow_x1 = x0
                    if x1 > ow_x1:
                        ow_x1 = x1
                    if y0 < ow_y0:
                        ow_y0 = y0
                    if y1 < ow_y0:
                        ow_y0 = y1
                    if y0 > ow_y1:
                        ow_y1 = y0
                    if y1 > ow_y1:
                        ow_y1 = y1
        if ow_x0 < ow_x1 and ow_y0 < ow_y1:
            ab = mesh_bbox
            raw_dx = ((ab[0] + ab[3]) * 0.5) - ((ow_x0 + ow_x1) * 0.5)
            raw_dy = ((ab[1] + ab[4]) * 0.5) - ((ow_y0 + ow_y1) * 0.5)
            snap_dx = round(raw_dx * 2.0) / 2.0
            snap_dy = round(raw_dy * 2.0) / 2.0
            align_dx = snap_dx if abs(raw_dx - snap_dx) <= 0.12 else round(raw_dx, 3)
            align_dy = snap_dy if abs(raw_dy - snap_dy) <= 0.12 else round(raw_dy, 3)

    hdr = {
        "layers": layers_meta,
        "seg_total": seg_total,
        "raw_seg_total": raw_seg_total,
        "simplified": simplified,
        "simplify_tol_mm": simp_tol_mm,
        "coords_fmt": "i16_001",
        "coord_origin": [coord_ox, coord_oy],
        "has_open_shell": _has_open_shell_config(p.get("config")),
        "seam_total": len(seams_all),
        "bbox": [round(v, 2) for v in bb],
        "align_offset": [align_dx, align_dy],
        "speed_range": [round(sp_lo, 1), round(sp_hi, 1)],
        "flow_range": [round(fl_lo, 1), round(fl_hi, 1)],
        "temp_range": [round(t_lo, 1), round(t_hi, 1)],
        "fan_range": [round(f_lo, 1), round(f_hi, 1)],
        "height_range": [round(h_lo, 3), round(h_hi, 3)],
        "width_range": [round(w_lo, 2), round(w_hi, 2)],
        "feat_names": FEAT_LIST,
        "feat_colors": FEAT_HEX,
        "interior_features": sorted(INTERIOR_FEATURES),
        "filament_colours": p["config"].get("filament_colour") or ["#DCDCDC", "#50AFFF", "#FF9137", "#4BDC82"],
        "filament_types": p["config"].get("filament_type") or [],
        "filament_vendors": p["config"].get("filament_vendor") or [],
    }
    hdr_bytes = json.dumps(hdr, separators=(",", ":")).encode("utf-8")
    pad = (-len(hdr_bytes)) & 3
    hdr_padded = hdr_bytes + (b" " * pad)
    blob = (
        struct.pack("<I", len(hdr_padded))
        + hdr_padded
        + bytes(coords)
        + bytes(attrs)
        + bytes(dims)
        + bytes(env)
        + bytes(seam_buf)
    )
    ranges_out = (sp_lo, sp_span, fl_lo, fl_span, default_lh)

    if save_disk_cache and s3d_disk_path and raw_seg_total > 200_000:
        def _save_s3d_bg(fp_dst, raw_blob):
            try:
                tmp_fp = fp_dst + f".{uuid.uuid4().hex[:6]}.tmp"
                with open(tmp_fp, "wb") as f:
                    f.write(raw_blob)
                os.replace(tmp_fp, fp_dst)
            except OSError:
                pass
        threading.Thread(target=_save_s3d_bg, args=(s3d_disk_path, blob), daemon=True).start()

    return blob, ranges_out, simplified


def ensure_region_grid(p):
    """Build a 16x16x16 3D brick spatial index for per-ray surface-hugging patches."""
    if not p or not p.get("layer_nums"):
        return None
    bb = p.get("bbox") or [0.0, 0.0, 256.0, 256.0]
    layer_nums = p["layer_nums"]
    layers = p["layers"]
    gx0, gy0 = float(bb[0]) - 0.5, float(bb[1]) - 0.5
    gx1, gy1 = float(bb[2]) + 0.5, float(bb[3]) + 0.5
    z_first = float(layers[layer_nums[0]]["z"])
    z_last = float(layers[layer_nums[-1]]["z"])
    gz0 = min(0.0, z_first - 0.5)
    gz1 = max(gz0 + 1.0, z_last + 0.5)
    gn = 16
    inv_x = gn / max(1.0, gx1 - gx0)
    inv_y = gn / max(1.0, gy1 - gy0)
    inv_z = gn / max(1.0, gz1 - gz0)
    n_bricks = gn * gn * gn
    shell_bricks = [None] * n_bricks
    int_bricks = [None] * n_bricks
    shell_tot = [0] * n_bricks
    int_tot = [0] * n_bricks
    shell_len = [0.0] * n_bricks
    int_len = [0.0] * n_bricks
    slab_li0 = [10**9] * gn
    slab_li1 = [-1] * gn
    li_to_bz = [0] * len(layer_nums)

    for li, ln in enumerate(layer_nums):
        ld = layers[ln]
        bz = (li * gn) // len(layer_nums)
        if bz < 0:
            bz = 0
        elif bz >= gn:
            bz = gn - 1
        li_to_bz[li] = bz
        if li < slab_li0[bz]:
            slab_li0[bz] = li
        if li > slab_li1[bz]:
            slab_li1[bz] = li
        z_off = bz << 8
        segs = ld["segs"]
        for s in segs:
            feat = s[SEG_FEAT]
            if feat in VIEW_SKIP_FEATURES:
                continue
            x0_s, y0_s, x1_s, y1_s = s[SEG_X0], s[SEG_Y0], s[SEG_X1], s[SEG_Y1]
            mx = (x0_s + x1_s) * 0.5
            my = (y0_s + y1_s) * 0.5
            bx = int((mx - gx0) * inv_x)
            if bx < 0:
                bx = 0
            elif bx >= gn:
                bx = gn - 1
            by = int((my - gy0) * inv_y)
            if by < 0:
                by = 0
            elif by >= gn:
                by = gn - 1
            bid = z_off | (by << 4) | bx
            slen = abs(x1_s - x0_s) + abs(y1_s - y0_s)
            if feat in INTERIOR_FEATURES:
                bdict = int_bricks[bid]
                if bdict is None:
                    int_bricks[bid] = {li: [s]}
                else:
                    lst = bdict.get(li)
                    if lst is None:
                        bdict[li] = [s]
                    else:
                        lst.append(s)
                int_tot[bid] += 1
                int_len[bid] += slen
            else:
                bdict = shell_bricks[bid]
                if bdict is None:
                    shell_bricks[bid] = {li: [s]}
                else:
                    lst = bdict.get(li)
                    if lst is None:
                        bdict[li] = [s]
                    else:
                        lst.append(s)
                shell_tot[bid] += 1
                shell_len[bid] += slen

    return {
        "gn": gn,
        "gx0": gx0, "gy0": gy0, "gz0": gz0,
        "gx1": gx1, "gy1": gy1, "gz1": gz1,
        "inv_x": inv_x, "inv_y": inv_y, "inv_z": inv_z,
        "shell": shell_bricks,
        "interior": int_bricks,
        "shell_tot": shell_tot,
        "int_tot": int_tot,
        "shell_len": shell_len,
        "int_len": int_len,
        "slab_li0": slab_li0,
        "slab_li1": slab_li1,
        "li_to_bz": li_to_bz,
    }


def build_slice_layer_3d_payload(p, layer_num, ranges=None):
    """Pack 100% raw unsimplified segments for a single active layer (used when full stack is simplified)."""
    if not p or layer_num not in p["layers"]:
        return None
    ld = p["layers"][layer_num]
    if ranges:
        sp_lo, sp_span, fl_lo, fl_span, default_lh = ranges
    else:
        sp_lo, sp_span, fl_lo, fl_span, default_lh = 10.0, 190.0, 1.0, 17.0, 0.2
    lh_fallback = ld["height"] if (ld["height"] and ld["height"] >= 0.06) else default_lh
    raw_segs = [s for s in ld["segs"] if s[SEG_FEAT] not in VIEW_SKIP_FEATURES]
    scarf_top_ids = _extract_scarf_top_ids(ld["segs"], lh_fallback)

    cnt = len(raw_segs)
    coords = bytearray(cnt * 16)
    attrs = bytearray(cnt * 4)
    dims = bytearray(cnt * 4)
    env = bytearray(cnt * 4)
    pack_f4 = struct.Struct("<ffff").pack_into
    pack_u2u2 = struct.Struct("<HH").pack_into
    for idx, s in enumerate(raw_segs):
        pack_f4(coords, idx * 16, s[SEG_X0], s[SEG_Y0], s[SEG_X1], s[SEG_Y1])
        fi = FEAT_INDEX.get(s[SEG_FEAT], 255)
        fil = max(0, min(255, int(s[SEG_FIL])))
        sp_u8 = max(0, min(255, int(round(((s[SEG_SPEED] - sp_lo) / sp_span) * 255.0))))
        fl_u8 = max(0, min(255, int(round(((s[SEG_FLOW] - fl_lo) / fl_span) * 255.0))))
        aoff = idx * 4
        attrs[aoff] = fi
        attrs[aoff + 1] = fil
        attrs[aoff + 2] = sp_u8
        attrs[aoff + 3] = fl_u8
        w_mm = s[SEG_W] or 0.42
        is_scarf = abs(s[SEG_DZ]) > 1e-4
        is_scarf_top = (not is_scarf) and (id(s) in scarf_top_ids)
        w_code = max(1, min(16383, int(round(w_mm * 100.0))))
        if is_scarf:
            w_code |= 0x8000
        elif is_scarf_top:
            w_code |= 0x4000
        denom = w_mm * s[SEG_SPEED]
        h_min = 0.015 if (is_scarf or s[SEG_FEAT] == "Outer wall") else 0.06
        if denom > 1e-4 and s[SEG_FLOW] > 1e-4:
            phys_h = max(h_min, min(0.80, s[SEG_FLOW] / denom / 0.90))
        else:
            phys_h = max(0.06, min(0.80, lh_fallback))
        h_u8 = max(1, min(255, int(round(phys_h * 200.0))))
        zoff_u8 = 0
        if not is_scarf and len(s) > SEG_ZTOP:
            z_diff = ld["z"] - s[SEG_ZTOP]
            if z_diff > 0.004:
                zoff_u8 = min(255, int(round(z_diff * 200.0)))
        h_code = h_u8 | (zoff_u8 << 8)
        pack_u2u2(dims, idx * 4, w_code, h_code)
        t_code = max(0, min(65535, int(round(s[SEG_TEMP] * 10.0))))
        f_code = max(0, min(1000, int(round(s[SEG_FAN] * 10.0))))
        pack_u2u2(env, idx * 4, t_code, f_code)

    hdr = {"layer": int(layer_num), "z": round(ld["z"], 3), "height": round(lh_fallback, 3), "count": cnt}
    hdr_bytes = json.dumps(hdr, separators=(",", ":")).encode("utf-8")
    pad = (-len(hdr_bytes)) & 3
    hdr_padded = hdr_bytes + (b" " * pad)
    return struct.pack("<I", len(hdr_padded)) + hdr_padded + bytes(coords) + bytes(attrs) + bytes(dims) + bytes(env)


def build_slice_region_3d_payload(
    p,
    grid,
    x0,
    y0,
    x1,
    y1,
    lmin=0,
    lmax=999999,
    max_segs=240000,
    include_interior=True,
    cam_pos=None,
    cam_dir=None,
    overlap_mm=3.2,
    cam_right=None,
    cam_up=None,
    fov_deg=None,
    aspect=None,
    cam_near=0.0,
    ranges=None,
):
    """Pack per-ray surface-hugging high-detail segments into a 16x16x16 masked patch.

    - Marches a 26x26 screen-space ray grid through the 16x16x16 brick occupancy grid so each
      ray stops at its OWN front solid skin (handling pointy spikes, steep slopes, and hollow
      shells without grabbing hidden back walls or buried interior).
    - Tree supports & sparse edges are marked visible WITHOUT stopping the ray so the solid
      wall behind them is smoothed too.
    - Rays entering open cuts / 0-shell cavities peer up to 3 bricks into exposed infill.
    - Zero-bailout center-out priority budget: outer walls + supports first, then exposed
      interior with remaining budget. Returns a 4096-byte 3D brick mask (0=base, 128=shell
      patched, 255=shell+interior patched) so unpatched regions stay cleanly on the base stack.
    """
    if not p or not p.get("layer_nums") or grid is None:
        return None
    layer_nums = p["layer_nums"]
    n_layers = len(layer_nums)
    li0 = max(0, min(n_layers - 1, int(lmin)))
    li1 = max(li0, min(n_layers - 1, int(lmax)))
    rx0, rx1 = (float(x0), float(x1)) if x0 <= x1 else (float(x1), float(x0))
    ry0, ry1 = (float(y0), float(y1)) if y0 <= y1 else (float(y1), float(y0))
    _ov = max(0.0, min(8.0, float(overlap_mm)))
    cap = max(10000, min(400000, int(max_segs)))

    if ranges:
        sp_lo, sp_span, fl_lo, fl_span, default_lh = ranges
    else:
        sp_lo, sp_span, fl_lo, fl_span, default_lh = 10.0, 190.0, 1.0, 17.0, 0.2

    gn = grid["gn"]
    gx0, gy0, gz0 = grid["gx0"], grid["gy0"], grid["gz0"]
    gx1, gy1, gz1 = grid["gx1"], grid["gy1"], grid["gz1"]
    inv_x, inv_y, inv_z = grid["inv_x"], grid["inv_y"], grid["inv_z"]
    bw = (gx1 - gx0) / gn
    bh = (gy1 - gy0) / gn
    bd = (gz1 - gz0) / gn
    shell_bricks = grid["shell"]
    int_bricks = grid["interior"]
    shell_tot = grid["shell_tot"]
    int_tot = grid["int_tot"]
    shell_len = grid["shell_len"]
    int_len = grid["int_len"]
    slab_li0 = grid["slab_li0"]
    slab_li1 = grid["slab_li1"]
    li_to_bz = grid["li_to_bz"]
    bot_cut_bz = li_to_bz[li0]
    top_cut_bz = li_to_bz[li1]
    layers_dict = p["layers"]

    has_cam = (cam_pos is not None and len(cam_pos) == 3)
    if has_cam:
        cpx, cpy, cpz = float(cam_pos[0]), float(cam_pos[1]), float(cam_pos[2])
    else:
        cpx = cpy = cpz = 0.0
    has_dir = (has_cam and cam_dir is not None and len(cam_dir) == 3)
    if has_dir:
        cdx, cdy, cdz = float(cam_dir[0]), float(cam_dir[1]), float(cam_dir[2])
        cdl = math.sqrt(cdx * cdx + cdy * cdy + cdz * cdz)
        if cdl > 1e-6:
            cdx, cdy, cdz = cdx / cdl, cdy / cdl, cdz / cdl
        else:
            has_dir = False
            cdx = cdy = cdz = 0.0
    else:
        cdx = cdy = cdz = 0.0

    has_frustum = (
        has_dir
        and cam_right is not None and len(cam_right) == 3
        and cam_up is not None and len(cam_up) == 3
        and fov_deg is not None and aspect is not None
    )

    # Universal per-brick active stats: (seg_count, plastic_len_mm, has_int_included)
    bstat_cache = {}

    def _brick_stats(bid, bz):
        if slab_li1[bz] < li0 or slab_li0[bz] > li1:
            return (0, 0.0, False)
        use_int = bool(include_interior or bz == 0)
        if li0 <= slab_li0[bz] and slab_li1[bz] <= li1:
            ns = shell_tot[bid]
            ls = shell_len[bid]
            if use_int:
                ni = int_tot[bid]
                return (ns + ni, ls + int_len[bid], ni > 0)
            return (ns, ls, False)
        cached_s = bstat_cache.get(bid)
        if cached_s is not None:
            return cached_s
        cnt_b = 0
        len_b = 0.0
        has_i = False
        sd = shell_bricks[bid]
        if sd is not None:
            for li_k, segs_k in sd.items():
                if li0 <= li_k <= li1:
                    cnt_b += len(segs_k)
                    for s in segs_k:
                        len_b += abs(s[SEG_X1] - s[SEG_X0]) + abs(s[SEG_Y1] - s[SEG_Y0])
        if use_int:
            li_hi_i = li1 if include_interior else min(li1, 2)
            id_ = int_bricks[bid]
            if id_ is not None:
                for li_k, segs_k in id_.items():
                    if li0 <= li_k <= li_hi_i:
                        cnt_b += len(segs_k)
                        has_i = True
                        for s in segs_k:
                            len_b += abs(s[SEG_X1] - s[SEG_X0]) + abs(s[SEG_Y1] - s[SEG_Y0])
        res = (cnt_b, len_b, has_i)
        bstat_cache[bid] = res
        return res

    crx = cry = crz = 0.0
    cux = cuy = cuz = 0.0
    tan_half = 1.0
    asp = 1.0

    def _brick_cam_metrics(bx, by, bz):
        """Fallback (d_cam, r_ndc) for hole-filled or legacy box bricks."""
        if not has_cam:
            return (0.0, 0.0)
        bmx = gx0 + (bx + 0.5) * bw
        bmy = gy0 + (by + 0.5) * bh
        bmz = gz0 + (bz + 0.5) * bd
        vx = bmx - cpx
        vy = bmy - cpy
        vz = bmz - cpz
        d_cam = math.sqrt(vx * vx + vy * vy + vz * vz)
        if has_frustum:
            proj_fwd = vx * cdx + vy * cdy + vz * cdz
            denom_f = max(4.0, proj_fwd)
            ndc_x = (vx * crx + vy * cry + vz * crz) / (denom_f * tan_half * asp)
            ndc_y = (vx * cux + vy * cuy + vz * cuz) / (denom_f * tan_half)
            r_ndc = math.sqrt(ndc_x * ndc_x + ndc_y * ndc_y)
            if proj_fwd < 0.0:
                r_ndc += 1.5
        else:
            r_ndc = 0.0
            if has_dir:
                proj = vx * cdx + vy * cdy + vz * cdz
                if proj > 0.0:
                    rx_d = vx - proj * cdx
                    ry_d = vy - proj * cdy
                    rz_d = vz - proj * cdz
                    r_ndc = math.sqrt(rx_d * rx_d + ry_d * ry_d + rz_d * rz_d) / max(15.0, proj * 0.35)
        return (d_cam, r_ndc)

    hit_bricks = {}   # bid -> (min_t_hit, min_ray_r_ndc) for primary front-surface bricks
    deep_bricks = {}  # bid -> (min_t_hit, min_ray_r_ndc) for deeper bricks along same screen rays (budget spillover)
    solid_ref_mm = max(35.0, (bw + bh) * 2.5)

    if has_frustum:
        crx, cry, crz = float(cam_right[0]), float(cam_right[1]), float(cam_right[2])
        cux, cuy, cuz = float(cam_up[0]), float(cam_up[1]), float(cam_up[2])
        tan_half = math.tan(math.radians(max(5.0, min(110.0, float(fov_deg))) * 0.5))
        asp = max(0.25, min(4.0, float(aspect)))
        az0 = max(gz0, float(layers_dict[layer_nums[li0]]["z"]) - 1.0)
        az1 = min(gz1, float(layers_dict[layer_nums[li1]]["z"]) + 0.5)
        if az1 <= az0:
            az1 = az0 + 0.5

        n_ray = 26
        ndc_span = 1.22
        ndc_step = (2.0 * ndc_span) / (n_ray - 1)
        for iy in range(n_ray):
            ny = -ndc_span + iy * ndc_step
            sy = ny * tan_half
            for ix in range(n_ray):
                nx = -ndc_span + ix * ndc_step
                ray_r_ndc = math.sqrt(nx * nx + ny * ny)
                sx = nx * tan_half * asp
                rdx = cdx + crx * sx + cux * sy
                rdy = cdy + cry * sx + cuy * sy
                rdz = cdz + crz * sx + cuz * sy
                rl = math.sqrt(rdx * rdx + rdy * rdy + rdz * rdz)
                if rl < 1e-8:
                    continue
                rdx /= rl
                rdy /= rl
                rdz /= rl

                near_start = max(0.0, float(cam_near or 0.0) - 2.0)
                tmin = near_start
                tmax = 1e9
                if abs(rdx) > 1e-8:
                    t1 = (gx0 - cpx) / rdx
                    t2 = (gx1 - cpx) / rdx
                    if t1 > t2:
                        t1, t2 = t2, t1
                    if t1 > tmin:
                        tmin = t1
                    if t2 < tmax:
                        tmax = t2
                elif cpx < gx0 or cpx > gx1:
                    continue
                if abs(rdy) > 1e-8:
                    t1 = (gy0 - cpy) / rdy
                    t2 = (gy1 - cpy) / rdy
                    if t1 > t2:
                        t1, t2 = t2, t1
                    if t1 > tmin:
                        tmin = t1
                    if t2 < tmax:
                        tmax = t2
                elif cpy < gy0 or cpy > gy1:
                    continue
                if abs(rdz) > 1e-8:
                    t1 = (az0 - cpz) / rdz
                    t2 = (az1 - cpz) / rdz
                    if t1 > t2:
                        t1, t2 = t2, t1
                    if t1 > tmin:
                        tmin = t1
                    if t2 < tmax:
                        tmax = t2
                elif cpz < az0 or cpz > az1:
                    continue
                if tmin > tmax:
                    continue

                t_cur = tmin + 1e-4
                px = cpx + rdx * t_cur
                py = cpy + rdy * t_cur
                pz = cpz + rdz * t_cur
                bx = max(0, min(gn - 1, int((px - gx0) * inv_x)))
                by = max(0, min(gn - 1, int((py - gy0) * inv_y)))
                bz = max(0, min(gn - 1, int((pz - gz0) * inv_z)))

                step_x = 1 if rdx > 0.0 else (-1 if rdx < 0.0 else 0)
                step_y = 1 if rdy > 0.0 else (-1 if rdy < 0.0 else 0)
                step_z = 1 if rdz > 0.0 else (-1 if rdz < 0.0 else 0)
                tdx = (bw / abs(rdx)) if step_x != 0 else 1e9
                tdy = (bh / abs(rdy)) if step_y != 0 else 1e9
                tdz = (bd / abs(rdz)) if step_z != 0 else 1e9
                if step_x > 0:
                    tmx = t_cur + ((gx0 + (bx + 1) * bw) - px) / rdx
                elif step_x < 0:
                    tmx = t_cur + ((gx0 + bx * bw) - px) / rdx
                else:
                    tmx = 1e9
                if step_y > 0:
                    tmy = t_cur + ((gy0 + (by + 1) * bh) - py) / rdy
                elif step_y < 0:
                    tmy = t_cur + ((gy0 + by * bh) - py) / rdy
                else:
                    tmy = 1e9
                if step_z > 0:
                    tmz = t_cur + ((gz0 + (bz + 1) * bd) - pz) / rdz
                elif step_z < 0:
                    tmz = t_cur + ((gz0 + bz * bd) - pz) / rdz
                else:
                    tmz = 1e9

                cam_inside_box = (tmin <= near_start + 8.0)
                opaque_stop = 4.2 if cam_inside_box else 2.0
                deep_stop = 5.5
                xy_cell_min = max(1.0, min(bw, bh))
                opaque_depth = 0.0
                t_brick = t_cur
                for step_i in range(gn * 3 + 4):
                    bid = (bz << 8) | (by << 4) | bx
                    t_next = tmx if tmx <= tmy else tmy
                    if tmz < t_next:
                        t_next = tmz
                    if tmax < t_next:
                        t_next = tmax
                    cnt_b, len_b, _ = _brick_stats(bid, bz)
                    if cnt_b > 0:
                        bucket = hit_bricks if opaque_depth < opaque_stop else deep_bricks
                        prev = bucket.get(bid)
                        if prev is None:
                            bucket[bid] = (t_brick, ray_r_ndc)
                        else:
                            nd = t_brick if t_brick < prev[0] else prev[0]
                            nr = ray_r_ndc if ray_r_ndc < prev[1] else prev[1]
                            if nd != prev[0] or nr != prev[1]:
                                bucket[bid] = (nd, nr)
                        if not (cam_inside_box and step_i == 0):
                            act_l = max(1, min(slab_li1[bz], li1) - max(slab_li0[bz], li0) + 1)
                            mm_per_layer = len_b / float(act_l)
                            brick_op = mm_per_layer / solid_ref_mm
                            if brick_op > 1.0:
                                brick_op = 1.0
                            # Scale opacity by actual physical path length inside this brick relative to XY brick width
                            # so thin Z-wafers on flat models don't prematurely kill rays before reaching lower hole walls!
                            step_dist = max(0.0, t_next - t_brick)
                            step_frac = step_dist / xy_cell_min
                            if step_frac < 0.08:
                                step_frac = 0.08
                            elif step_frac > 1.0:
                                step_frac = 1.0
                            opaque_depth += brick_op * step_frac
                            if opaque_depth >= deep_stop:
                                break

                    if tmx <= tmy and tmx <= tmz:
                        t_brick = tmx
                        bx += step_x
                        if bx < 0 or bx >= gn or tmx > tmax:
                            break
                        tmx += tdx
                    elif tmy <= tmz:
                        t_brick = tmy
                        by += step_y
                        if by < 0 or by >= gn or tmy > tmax:
                            break
                        tmy += tdy
                    else:
                        t_brick = tmz
                        bz += step_z
                        if bz < 0 or bz >= gn or tmz > tmax:
                            break
                        tmz += tdz
    else:
        bx0 = max(0, min(gn - 1, int((rx0 - gx0) * inv_x)))
        bx1 = max(0, min(gn - 1, int((rx1 - gx0) * inv_x)))
        by0 = max(0, min(gn - 1, int((ry0 - gy0) * inv_y)))
        by1 = max(0, min(gn - 1, int((ry1 - gy0) * inv_y)))
        for bz in range(bot_cut_bz, top_cut_bz + 1):
            for by in range(by0, by1 + 1):
                for bx in range(bx0, bx1 + 1):
                    bid = (bz << 8) | (by << 4) | bx
                    cnt_b, _, _ = _brick_stats(bid, bz)
                    if cnt_b > 0:
                        hit_bricks[bid] = _brick_cam_metrics(bx, by, bz)

    # Close any single-brick interior holes on the same Z-slab so grazing curved surfaces never drop a brick
    if hit_bricks:
        adds = {}
        for bid in list(hit_bricks.keys()):
            bx = bid & 15
            by = (bid >> 4) & 15
            bz = bid >> 8
            for dbx, dby in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                nbx, nby = bx + dbx, by + dby
                if nbx < 0 or nbx >= gn or nby < 0 or nby >= gn:
                    continue
                nbid = (bz << 8) | (nby << 4) | nbx
                if nbid in hit_bricks or nbid in adds:
                    continue
                cnt_n, _, _ = _brick_stats(nbid, bz)
                if cnt_n <= 0:
                    continue
                adj = 0
                for d2x, d2y in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                    ax, ay = nbx + d2x, nby + d2y
                    if 0 <= ax < gn and 0 <= ay < gn:
                        if ((bz << 8) | (ay << 4) | ax) in hit_bricks:
                            adj += 1
                if adj >= 2:
                    adds[nbid] = _brick_cam_metrics(nbx, nby, bz)
        hit_bricks.update(adds)

    min_d_cam = min((bm[0] for bm in hit_bricks.values()), default=0.0)
    depth_norm = max(35.0, min_d_cam * 0.45)

    def _foveal_score(bm):
        d_cam, r_ndc = bm
        d_rel = max(0.0, d_cam - min_d_cam) / depth_norm
        return r_ndc * 0.80 + d_rel * 0.65

    ordered_primary = sorted(((bid, _foveal_score(bm), False) for bid, bm in hit_bricks.items()), key=lambda kv: kv[1])
    ordered_deep = sorted(
        ((bid, _foveal_score(bm), True) for bid, bm in deep_bricks.items() if bid not in hit_bricks),
        key=lambda kv: kv[1],
    )
    ordered_bricks = ordered_primary + ordered_deep
    primary_raw_segs = sum(_brick_stats(bid, bid >> 8)[0] for bid, _, _ in ordered_primary)
    total_raw_segs = primary_raw_segs + sum(_brick_stats(bid, bid >> 8)[0] for bid, _, _ in ordered_deep)
    all_fits_raw = total_raw_segs <= cap
    fovea_raw = sum(_brick_stats(bid, bid >> 8)[0] for bid, fsc, _ in ordered_primary if fsc < 0.65)
    heavy_scene = (not all_fits_raw) and (primary_raw_segs > int(cap * 2.0))
    tight_fovea = (not all_fits_raw) and (fovea_raw > int(cap * 0.85))

    def _tol_for(fsc):
        if all_fits_raw:
            return 0.0
        if heavy_scene:
            if fsc < 0.65:
                return 0.025
            if fsc < 1.15:
                return 0.048
            return 0.075
        if fsc < 0.65:
            return 0.012 if tight_fovea else 0.0
        if fsc < 1.15:
            return 0.025
        return 0.055

    mask = bytearray(gn * gn * gn)
    accepted_shell = 0
    accepted_int = 0
    layer_buckets = {}  # li -> [segs]
    used_segs = 0
    max_tol_used = 0.0
    raw_matched = total_raw_segs

    def _extract_brick_segs(bdict, li_lo, li_hi, tol):
        out_map = {}
        tot = 0
        if bdict is None:
            return out_map, 0
        for li_k, segs_k in bdict.items():
            if li_k < li_lo or li_k > li_hi:
                continue
            ss = _simplify_layer_segs(segs_k, tol, 4.0) if tol > 0.0 else segs_k
            if ss:
                out_map[li_k] = ss
                tot += len(ss)
        return out_map, tot

    deep_cap = int(cap * 0.72)
    for bid, fsc, is_deep in ordered_bricks:
        if used_segs >= (deep_cap if is_deep else cap):
            break
        bz = bid >> 8
        tol = _tol_for(fsc)
        sm, scnt = _extract_brick_segs(shell_bricks[bid], li0, li1, tol)
        use_int = bool(include_interior or bz == 0)
        if use_int:
            li_hi_i = li1 if include_interior else min(li1, 2)
            im, icnt = _extract_brick_segs(int_bricks[bid], li0, li_hi_i, tol) if li_hi_i >= li0 else ({}, 0)
        else:
            im, icnt = {}, 0
        btot = scnt + icnt
        if btot <= 0:
            continue
        lim = deep_cap if is_deep else cap
        if accepted_shell and (used_segs + btot > lim):
            # Escalate tolerance once on oversized bricks so neighboring visible chunks don't stay rough!
            if tol < 0.075:
                tol = 0.075
                sm, scnt = _extract_brick_segs(shell_bricks[bid], li0, li1, tol)
                if use_int:
                    li_hi_i = li1 if include_interior else min(li1, 2)
                    im, icnt = _extract_brick_segs(int_bricks[bid], li0, li_hi_i, tol) if li_hi_i >= li0 else ({}, 0)
                else:
                    im, icnt = {}, 0
                btot = scnt + icnt
            if btot <= 0 or (used_segs + btot > lim):
                continue
        accepted_shell += 1
        if icnt > 0:
            accepted_int += 1
        mask[bid] = 255 if use_int else 128
        if tol > max_tol_used:
            max_tol_used = tol
        for li_k, ss in sm.items():
            dst = layer_buckets.get(li_k)
            if dst is None:
                layer_buckets[li_k] = list(ss)
            else:
                dst.extend(ss)
        for li_k, ss in im.items():
            dst = layer_buckets.get(li_k)
            if dst is None:
                layer_buckets[li_k] = list(ss)
            else:
                dst.extend(ss)
        used_segs += btot

    per_layer = []
    for li_k in sorted(layer_buckets.keys()):
        segs_k = layer_buckets[li_k]
        if segs_k:
            per_layer.append((li_k, layers_dict[layer_nums[li_k]], segs_k))

    cnt = min(used_segs, cap)
    truncated = False
    patch_tol = max_tol_used
    coords = bytearray(cnt * 16)
    attrs = bytearray(cnt * 4)
    dims = bytearray(cnt * 4)
    env = bytearray(cnt * 4)
    lay_idx = bytearray(cnt * 2)
    pack_f4 = struct.Struct("<ffff").pack_into
    pack_u2u2 = struct.Struct("<HH").pack_into
    pack_u2 = struct.Struct("<H").pack_into

    idx = 0
    for li, ld, segs in per_layer:
        lh_fallback = ld["height"] if (ld["height"] and ld["height"] >= 0.06) else default_lh
        for s in segs:
            if idx >= cnt:
                break
            pack_f4(coords, idx * 16, s[SEG_X0], s[SEG_Y0], s[SEG_X1], s[SEG_Y1])
            fi = FEAT_INDEX.get(s[SEG_FEAT], 255)
            fil = max(0, min(255, int(s[SEG_FIL])))
            sp_u8 = max(0, min(255, int(round(((s[SEG_SPEED] - sp_lo) / sp_span) * 255.0))))
            fl_u8 = max(0, min(255, int(round(((s[SEG_FLOW] - fl_lo) / fl_span) * 255.0))))
            aoff = idx * 4
            attrs[aoff] = fi
            attrs[aoff + 1] = fil
            attrs[aoff + 2] = sp_u8
            attrs[aoff + 3] = fl_u8
            w_mm = s[SEG_W] or 0.42
            is_scarf = abs(s[SEG_DZ]) > 1e-4
            w_code = max(1, min(16383, int(round(w_mm * 100.0))))
            if is_scarf:
                w_code |= 0x8000
            denom = w_mm * s[SEG_SPEED]
            h_min = 0.015 if (is_scarf or s[SEG_FEAT] == "Outer wall") else 0.06
            if denom > 1e-4 and s[SEG_FLOW] > 1e-4:
                phys_h = max(h_min, min(0.80, s[SEG_FLOW] / denom / 0.90))
            else:
                phys_h = max(0.06, min(0.80, lh_fallback))
            h_u8 = max(1, min(255, int(round(phys_h * 200.0))))
            zoff_u8 = 0
            if not is_scarf and len(s) > SEG_ZTOP:
                z_diff = ld["z"] - s[SEG_ZTOP]
                if z_diff > 0.004:
                    zoff_u8 = min(255, int(round(z_diff * 200.0)))
            h_code = h_u8 | (zoff_u8 << 8)
            pack_u2u2(dims, idx * 4, w_code, h_code)
            t_code = max(0, min(65535, int(round(s[SEG_TEMP] * 10.0))))
            f_code = max(0, min(1000, int(round(s[SEG_FAN] * 10.0))))
            pack_u2u2(env, idx * 4, t_code, f_code)
            pack_u2(lay_idx, idx * 2, li)
            idx += 1
        if idx >= cnt:
            break

    lay_pad = b"\x00\x00" if ((cnt * 2) & 3) else b""
    hdr = {
        "count": cnt,
        "raw_matched": raw_matched,
        "truncated": truncated,
        "tol_mm": round(patch_tol, 4),
        "box": [round(rx0, 2), round(ry0, 2), round(rx1, 2), round(ry1, 2)],
        "lmin": li0,
        "lmax": li1,
        "include_interior": bool(include_interior),
        "has_mask": True,
        "mask_grid": [gn, gn, gn],
        "total_layers": n_layers,
        "grid_bounds": [round(gx0, 3), round(gy0, 3), round(gz0, 3), round(gx1, 3), round(gy1, 3), round(gz1, 3)],
        "bricks_hit": len(hit_bricks),
        "bricks_shell": accepted_shell,
        "bricks_int": accepted_int,
        "ray_mode": bool(has_frustum),
    }
    hdr_bytes = json.dumps(hdr, separators=(",", ":")).encode("utf-8")
    pad = (-len(hdr_bytes)) & 3
    hdr_padded = hdr_bytes + (b" " * pad)
    return (
        struct.pack("<I", len(hdr_padded))
        + hdr_padded
        + bytes(coords)
        + bytes(attrs)
        + bytes(dims)
        + bytes(env)
        + bytes(lay_idx)
        + lay_pad
        + bytes(mask)
    )
