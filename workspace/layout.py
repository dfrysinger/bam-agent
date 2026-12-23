"""True 2D-outline tight-centered build-plate packer & violation detector.

Uses pure Python 3.10+ 512-bit integer row masks and Pillow (zero numpy, scipy,
or manifold3d dependencies) to pack concave 2D part footprints at 0.5 mm grid
resolution, avoiding the printer's filament-cutter exclusion zone (default P1S
18x28 mm front-left) and centering single-plate sets tightly toward bed center.
"""
import math
from PIL import Image, ImageDraw, ImageFilter

DEFAULT_BED_MM = (256.0, 256.0)
DEFAULT_EXCLUDE_MM = (0.0, 0.0, 18.0, 28.0)  # (x0, y0, x1, y1) front-left cutter zone
DEFAULT_PRIME_TOWER_XY = (15.0, 220.0)       # BambuStudio CLI default P1S/X1C wipe_tower_x/y when unset
DEFAULT_PRIME_TOWER_WIDTH_MM = 35.0
DEFAULT_PRIME_TOWER_DEPTH_MM = 26.0
DEFAULT_PRIME_TOWER_EXPLICIT_DEPTH_MM = 20.0
DEFAULT_PRIME_TOWER_BRIM_MM = 3.0
GRID_RES_MM = 0.5
DEFAULT_MARGIN_MM = 2.0
BRIM_EXTRA_MM = 5.0


def _parse_bool_cfg(val, default=True):
    if val is None:
        return bool(default)
    if isinstance(val, bool):
        return val
    if isinstance(val, (int, float)):
        return val != 0
    s = str(val).strip().lower()
    if s in ("0", "false", "no", "off", ""):
        return False
    if s in ("1", "true", "yes", "on"):
        return True
    return bool(default)


def _pick_plate_float(val, plate_num, default=None):
    if val is None:
        return default
    raw = val
    if isinstance(val, (list, tuple)):
        if not val:
            return default
        idx = max(0, int(plate_num or 1) - 1)
        raw = val[idx] if idx < len(val) else val[0]
    try:
        return float(raw)
    except (TypeError, ValueError):
        return default


def compute_prime_tower(parts, cfg=None, plate_num=1, bed_mm=DEFAULT_BED_MM):
    """Compute physical Prime Tower state, exact XY footprint, brim rect, and height for a plate.

    Matches BambuStudio's prime tower behavior:
    - Enabled by default unless `cfg["enable_prime_tower"]` is explicitly false/"0".
    - Needed (and physically generated) only when 2+ distinct extruders/colors exist on
      visible, non-parked parts.
    - Height equals the highest Z where 2+ colors still coexist (2nd-tallest color's max Z).
    - Position honors per-plate `wipe_tower_x` / `wipe_tower_y` when present in the .3mf,
      falling back to BambuStudio CLI's default `(15.0, 220.0)` back-left coordinates.
    """
    cfg = cfg if isinstance(cfg, dict) else {}
    bw, bh = float(bed_mm[0]), float(bed_mm[1])
    enabled = _parse_bool_cfg(cfg.get("enable_prime_tower"), default=True)

    ext_max_z = {}
    for p in (parts or ()):
        if p.get("hidden") or p.get("parked"):
            continue
        bb = p.get("bbox")
        max_z = float(bb[5]) if (bb and len(bb) >= 6) else 10.0
        max_z = max(0.4, max_z)
        paint_cols = p.get("paint_colors") or p.get("colors")
        exts_list = p.get("extruders")
        if isinstance(exts_list, (list, tuple)) and len(exts_list) >= 2:
            for ev in exts_list:
                k = "ext_%s" % str(ev if ev is not None else 1)
                if max_z > ext_max_z.get(k, 0.0):
                    ext_max_z[k] = max_z
        elif isinstance(paint_cols, (list, tuple)) and len(paint_cols) >= 2:
            for ci, col in enumerate(paint_cols):
                k = "paint_%s_%d" % (str(col).upper(), ci) if not p.get("extruder") else "col_%s" % str(col).upper()
                if max_z > ext_max_z.get(k, 0.0):
                    ext_max_z[k] = max_z
        else:
            ext = p.get("extruder")
            k = "ext_%s" % str(ext if ext is not None else 1)
            if max_z > ext_max_z.get(k, 0.0):
                ext_max_z[k] = max_z

    color_count = len(ext_max_z)
    needed = color_count >= 2
    active = bool(enabled and needed)

    if color_count >= 2:
        top_zs = sorted(ext_max_z.values(), reverse=True)
        height_mm = max(2.0, float(top_zs[1]))
    elif color_count == 1:
        height_mm = max(2.0, float(next(iter(ext_max_z.values()))))
    else:
        height_mm = 10.0

    width = _pick_plate_float(cfg.get("prime_tower_width"), plate_num, DEFAULT_PRIME_TOWER_WIDTH_MM)
    width = max(12.0, min(bw * 0.4, float(width or DEFAULT_PRIME_TOWER_WIDTH_MM)))
    brim = _pick_plate_float(cfg.get("prime_tower_brim_width"), plate_num, DEFAULT_PRIME_TOWER_BRIM_MM)
    brim = max(0.0, min(15.0, float(brim if brim is not None else DEFAULT_PRIME_TOWER_BRIM_MM)))

    raw_wx = _pick_plate_float(cfg.get("wipe_tower_x"), plate_num, None)
    raw_wy = _pick_plate_float(cfg.get("wipe_tower_y"), plate_num, None)
    explicit_pos = (raw_wx is not None and raw_wy is not None)
    if explicit_pos:
        wx, wy = float(raw_wx), float(raw_wy)
        depth = DEFAULT_PRIME_TOWER_EXPLICIT_DEPTH_MM
    else:
        wx, wy = DEFAULT_PRIME_TOWER_XY
        depth = DEFAULT_PRIME_TOWER_DEPTH_MM

    # Keep body + brim cleanly within bed bounds
    max_depth = max(14.0, (bh - brim) - wy)
    depth = min(depth, max_depth)
    wx = max(brim, min(bw - width - brim, wx))
    wy = max(brim, min(bh - depth - brim, wy))

    rect_mm = [round(wx, 2), round(wy, 2), round(wx + width, 2), round(wy + depth, 2)]
    brim_rect_mm = [
        round(max(0.0, wx - brim), 2),
        round(max(0.0, wy - brim), 2),
        round(min(bw, wx + width + brim), 2),
        round(min(bh, wy + depth + brim), 2),
    ]
    return {
        "enabled": enabled,
        "needed": needed,
        "active": active,
        "rect_mm": rect_mm,
        "brim_rect_mm": brim_rect_mm,
        "height_mm": round(height_mm, 2),
        "width_mm": round(width, 2),
        "depth_mm": round(depth, 2),
        "brim_mm": round(brim, 2),
        "explicit_pos": explicit_pos,
        "color_count": color_count,
    }

HOT_MATERIALS = frozenset({"ASA", "ABS", "PC", "PA", "PA-CF", "PAHT-CF", "PET-CF"})
COOL_MATERIALS = frozenset({"PLA", "PETG", "TPU", "PVA", "SUPPORT"})


def normalize_material(mat):
    s = str(mat or "PLA").strip().upper()
    if not s:
        return "PLA"
    for key in ("ASA", "ABS", "PETG", "TPU", "PLA", "PA", "PC"):
        if s.startswith(key):
            return key
    return s


def material_group(mat):
    """Group compatible bed-temp material families (keeps high-temp ASA/ABS apart from PLA/PETG)."""
    m = normalize_material(mat)
    if m in ("ASA", "ABS"):
        return "ASA_ABS"
    if m in ("PA", "PC"):
        return "ENG_HIGH"
    return m


def _rotate_xy(x, y, cos_a, sin_a):
    return (x * cos_a - y * sin_a, x * sin_a + y * cos_a)


def _part_2d_triangles(part):
    """Extract list of 2D triangles [(x0,y0), (x1,y1), (x2,y2)] centered around part XY centroid."""
    tris_2d = part.get("triangles_2d")
    if tris_2d:
        xs = [p[0] for tri in tris_2d for p in tri]
        ys = [p[1] for tri in tris_2d for p in tri]
        if xs and ys:
            cx = (min(xs) + max(xs)) * 0.5
            cy = (min(ys) + max(ys)) * 0.5
            return [[(p[0] - cx, p[1] - cy) for p in tri] for tri in tris_2d], (cx, cy)

    hull_2d = part.get("hull_2d")
    if hull_2d and len(hull_2d) >= 3:
        xs = [float(pt[0]) for pt in hull_2d]
        ys = [float(pt[1]) for pt in hull_2d]
        cx = (min(xs) + max(xs)) * 0.5
        cy = (min(ys) + max(ys)) * 0.5
        pts = [(float(pt[0]) - cx, float(pt[1]) - cy) for pt in hull_2d]
        p0 = pts[0]
        return [[p0, pts[i], pts[i + 1]] for i in range(1, len(pts) - 1)], (cx, cy)

    # Fallback: build 2 triangles from bbox [minx, miny, minz, maxx, maxy, maxz]
    bb = part.get("bbox") or [0, 0, 0, 20, 20, 10]
    w = max(1.0, float(bb[3]) - float(bb[0]))
    h = max(1.0, float(bb[4]) - float(bb[1]))
    cx = (float(bb[0]) + float(bb[3])) * 0.5
    cy = (float(bb[1]) + float(bb[4])) * 0.5
    hw, hh = w * 0.5, h * 0.5
    return [
        [(-hw, -hh), (hw, -hh), (hw, hh)],
        [(-hw, -hh), (hw, hh), (-hw, hh)],
    ], (cx, cy)


def rasterize_part(part, angle_deg=0.0, pad_mm=2.0, res_mm=GRID_RES_MM):
    """Rasterize a part's rotated 2D outline onto a tight bitmask.

    Returns dict:
      rows: list[int]  (bit x set iff cell (x, y) occupied, y=0..h-1)
      w, h: grid cell dimensions
      origin_offset_mm: (ox, oy) vector from bitmask (0,0) to rotated part centroid in mm
      area_cells: int
    """
    tris_local, _ = _part_2d_triangles(part)
    rad = math.radians(float(angle_deg))
    ca, sa = math.cos(rad), math.sin(rad)

    rot_tris = []
    minx = miny = float("inf")
    maxx = maxy = float("-inf")
    for tri in tris_local:
        rt = []
        for x, y in tri:
            rx, ry = _rotate_xy(x, y, ca, sa)
            if rx < minx:
                minx = rx
            if ry < miny:
                miny = ry
            if rx > maxx:
                maxx = rx
            if ry > maxy:
                maxy = ry
            rt.append((rx, ry))
        rot_tris.append(rt)

    pad_cells = max(0, int(math.ceil(pad_mm / res_mm)))
    w = max(2, int(math.ceil((maxx - minx) / res_mm)) + 2 * pad_cells + 2)
    h = max(2, int(math.ceil((maxy - miny) / res_mm)) + 2 * pad_cells + 2)
    ox_mm = minx - (pad_cells + 1) * res_mm
    oy_mm = miny - (pad_cells + 1) * res_mm

    im = Image.new("L", (w, h), 0)
    dr = ImageDraw.Draw(im)
    inv = 1.0 / res_mm
    for rt in rot_tris:
        pts = [((p[0] - ox_mm) * inv, (p[1] - oy_mm) * inv) for p in rt]
        dr.polygon(pts, fill=255)

    if pad_cells > 0:
        # Circular-like dilation using odd MaxFilter passes
        k = 2 * pad_cells + 1
        if k <= 15:
            im = im.filter(ImageFilter.MaxFilter(k))
        else:
            rem = pad_cells
            while rem > 0:
                step = min(rem, 7)
                im = im.filter(ImageFilter.MaxFilter(2 * step + 1))
                rem -= step

    px = im.tobytes()
    rows = []
    area = 0
    for y in range(h):
        row_bytes = px[y * w:(y + 1) * w]
        bits = 0
        # Fast scan using bytes.find/enumerate
        if any(row_bytes):
            for x, b in enumerate(row_bytes):
                if b:
                    bits |= (1 << x)
            area += bits.bit_count()
        rows.append(bits)

    # Crop empty top/bottom rows & left/right columns
    top = 0
    while top < h and rows[top] == 0:
        top += 1
    bot = h - 1
    while bot >= top and rows[bot] == 0:
        bot -= 1
    if top > bot:
        return {"rows": [1], "w": 1, "h": 1, "origin_offset_mm": (0.0, 0.0), "area_cells": 1, "angle_deg": angle_deg}
    rows = rows[top:bot + 1]
    union = 0
    for r in rows:
        union |= r
    left = (union & -union).bit_length() - 1
    right = union.bit_length() - 1
    if left > 0:
        rows = [r >> left for r in rows]
    cw = right - left + 1
    ch = len(rows)
    # Centroid position relative to cropped mask (0,0) in mm:
    # cell (0,0) is at (ox_mm + left*res_mm, oy_mm + top*res_mm)
    cx_from_mask = -(ox_mm + left * res_mm)
    cy_from_mask = -(oy_mm + top * res_mm)
    return {
        "rows": rows,
        "w": cw,
        "h": ch,
        "origin_offset_mm": (cx_from_mask, cy_from_mask),
        "area_cells": area,
        "angle_deg": float(angle_deg),
    }


def _build_blocked_grid(bed_mm=DEFAULT_BED_MM, exclude_mm=DEFAULT_EXCLUDE_MM, margin_mm=DEFAULT_MARGIN_MM,
                        window_mm=None, res_mm=GRID_RES_MM, extra_excludes=None):
    gw = int(round(bed_mm[0] / res_mm))
    gh = int(round(bed_mm[1] / res_mm))
    full_row = (1 << gw) - 1
    mc = max(0, int(math.ceil(margin_mm / res_mm)))

    x_lo = mc
    x_hi = gw - mc
    y_lo = mc
    y_hi = gh - mc
    if window_mm is not None and window_mm < min(bed_mm[0], bed_mm[1]):
        hw = int(round((window_mm * 0.5) / res_mm))
        cx = gw // 2
        cy = gh // 2
        x_lo = max(x_lo, cx - hw)
        x_hi = min(x_hi, cx + hw)
        y_lo = max(y_lo, cy - hw)
        y_hi = min(y_hi, cy + hw)

    left_mask = ((1 << x_lo) - 1) if x_lo > 0 else 0
    right_mask = (((1 << (gw - x_hi)) - 1) << x_hi) if x_hi < gw else 0
    side_mask = left_mask | right_mask

    excl_boxes = []
    if exclude_mm and len(exclude_mm) >= 4:
        excl_boxes.append(exclude_mm)
    for eb in (extra_excludes or ()):
        if eb and len(eb) >= 4:
            excl_boxes.append(eb)
    compiled_excl = []
    for eb in excl_boxes:
        ex0 = max(0, int(math.floor(float(eb[0]) / res_mm)))
        ey0 = max(0, int(math.floor(float(eb[1]) / res_mm)))
        ex1 = min(gw, int(math.ceil(float(eb[2]) / res_mm)))
        ey1 = min(gh, int(math.ceil(float(eb[3]) / res_mm)))
        if ex1 > ex0 and ey1 > ey0:
            compiled_excl.append((ey0, ey1, ((1 << (ex1 - ex0)) - 1) << ex0))

    occ = [0] * gh
    for y in range(gh):
        if y < y_lo or y >= y_hi:
            occ[y] = full_row
        else:
            row = side_mask
            for ey0, ey1, emask in compiled_excl:
                if ey0 <= y < ey1:
                    row |= emask
            occ[y] = row
    return occ, gw, gh, (x_lo, y_lo, x_hi, y_hi)


def _dilate_occ_1(occ, gw):
    """1-cell orthogonal dilation of occupancy bitmask for contact-snugness scoring."""
    gh = len(occ)
    full = (1 << gw) - 1
    out = [0] * gh
    for y in range(gh):
        r = occ[y]
        v = r | ((r << 1) & full) | (r >> 1)
        if y > 0:
            v |= occ[y - 1]
        if y + 1 < gh:
            v |= occ[y + 1]
        out[y] = v
    return out


def _fits_at(occ, rows, x, y):
    h = len(rows)
    # Quick stride check before full row check
    for r in range(0, h, 4):
        if occ[y + r] & (rows[r] << x):
            return False
    for r in range(h):
        if occ[y + r] & (rows[r] << x):
            return False
    return True


def _contact_score(dil, rows, x, y):
    score = 0
    for r in range(0, len(rows), 2):
        score += (dil[y + r] & (rows[r] << x)).bit_count()
    return score


def _find_best_spot(occ, dil, mask, bounds, gw, gh, scan_step=4, prefer_center=False):
    rows = mask["rows"]
    mw, mh = mask["w"], mask["h"]
    x_lo, y_lo, x_hi, y_hi = bounds
    max_x = x_hi - mw
    max_y = y_hi - mh
    if max_x < x_lo or max_y < y_lo:
        return None

    cx_target = (gw - mw) * 0.5
    cy_target = (gh - mh) * 0.5
    if prefer_center:
        tx = max(x_lo, min(max_x, int(round(cx_target))))
        ty = max(y_lo, min(max_y, int(round(cy_target))))
        if _fits_at(occ, rows, tx, ty):
            return (tx, ty, _contact_score(dil, rows, tx, ty))

    best = None  # (score_tuple, x, y)
    first_hit_y = None
    # Bound vertical search window once a valid row is found so we stay tight & fast
    y_band = max(16, min(48, mh))

    for y in range(y_lo, max_y + 1, scan_step):
        if first_hit_y is not None and y > first_hit_y + y_band:
            break
        row_hits = 0
        for x in range(x_lo, max_x + 1, scan_step):
            if _fits_at(occ, rows, x, y):
                if first_hit_y is None:
                    first_hit_y = y
                c = _contact_score(dil, rows, x, y)
                dist2 = (x - cx_target) ** 2 + (y - cy_target) ** 2
                key = (-dist2, c) if prefer_center else (c * 4 - int(dist2 * 0.02), -y, -x)
                if best is None or key > best[0]:
                    best = (key, x, y)
                row_hits += 1
                if row_hits >= 4 and not prefer_center:
                    break

    if best is None and scan_step > 1:
        # Exact 1-cell fallback when tight
        for y in range(y_lo, max_y + 1, 2):
            for x in range(x_lo, max_x + 1, 2):
                if _fits_at(occ, rows, x, y):
                    return (x, y, _contact_score(dil, rows, x, y))
        return None

    if best is None:
        return None

    # Local 0.5 mm refinement around best coarse spot
    _, bx, by = best
    best_x, best_y, best_k = bx, by, best[0]
    for dy in (-scan_step // 2, 0, scan_step // 2):
        ny = by + dy
        if ny < y_lo or ny > max_y:
            continue
        for dx in (-scan_step // 2, 0, scan_step // 2):
            nx = bx + dx
            if nx < x_lo or nx > max_x:
                continue
            if _fits_at(occ, rows, nx, ny):
                c = _contact_score(dil, rows, nx, ny)
                dist2 = (nx - cx_target) ** 2 + (ny - cy_target) ** 2
                k = (-dist2, c) if prefer_center else (c * 4 - int(dist2 * 0.02), -ny, -nx)
                if k > best_k:
                    best_k = k
                    best_x, best_y = nx, ny
    return (best_x, best_y, _contact_score(dil, rows, best_x, best_y))


def _stamp(occ, rows, x, y):
    for r, bits in enumerate(rows):
        occ[y + r] |= (bits << x)


def _pack_group(parts, bed_mm=DEFAULT_BED_MM, exclude_mm=DEFAULT_EXCLUDE_MM,
                spacing_mm=4.0, add_brim=False, auto_rotate=True,
                margin_mm=DEFAULT_MARGIN_MM, res_mm=GRID_RES_MM, extra_excludes=None):
    """Pack one compatible group of parts onto fewest plates, centering tightly if 1 plate."""
    if not parts:
        return []
    pad_mm = spacing_mm * 0.5 + (BRIM_EXTRA_MM if add_brim else 0.0)
    # Pre-rasterize candidate angles per part
    angle_cache = {}
    for p in parts:
        pid = p["id"]
        m0 = rasterize_part(p, 0.0, pad_mm=pad_mm, res_mm=res_mm)
        area_mm2 = m0["area_cells"] * (res_mm * res_mm)
        if not auto_rotate:
            angles = (0.0,)
        elif area_mm2 < 600.0 and len(parts) <= 6:
            angles = tuple(float(a) for a in range(0, 360, 15))
        elif len(parts) <= 8:
            angles = tuple(float(a) for a in range(0, 360, 45))
        else:
            angles = (0.0, 90.0, 180.0, 270.0)
        masks = [m0]
        seen = {(m0["w"], m0["h"], tuple(m0["rows"]))}
        for ang in angles:
            if ang == 0.0:
                continue
            m = rasterize_part(p, ang, pad_mm=pad_mm, res_mm=res_mm)
            sig = (m["w"], m["h"], tuple(m["rows"]))
            if sig not in seen:
                seen.add(sig)
                masks.append(m)
        angle_cache[pid] = masks

    def area_key(p):
        return angle_cache[p["id"]][0]["area_cells"]

    def longest_key(p):
        m = angle_cache[p["id"]][0]
        return max(m["w"], m["h"])

    orderings = [
        sorted(parts, key=area_key, reverse=True),
        sorted(parts, key=longest_key, reverse=True),
    ]

    def run_order(ordered, window_mm=None, scan_step=4):
        plates_occ = []
        plates_dil = []
        plates_bounds = []
        plates_items = []
        gw = int(round(bed_mm[0] / res_mm))
        gh = int(round(bed_mm[1] / res_mm))
        for p in ordered:
            masks = angle_cache[p["id"]]
            placed = None  # (score, plate_idx, x, y, mask)
            for pi in range(len(plates_occ)):
                occ = plates_occ[pi]
                dil = plates_dil[pi]
                bnds = plates_bounds[pi]
                best_for_plate = None
                for m in masks:
                    spot = _find_best_spot(occ, dil, m, bnds, gw, gh, scan_step=scan_step)
                    if spot is not None:
                        sx, sy, contact = spot
                        if best_for_plate is None or contact > best_for_plate[0]:
                            best_for_plate = (contact, pi, sx, sy, m)
                if best_for_plate is not None:
                    placed = best_for_plate
                    break

            if placed is None:
                occ, gw, gh, bnds = _build_blocked_grid(
                    bed_mm=bed_mm, exclude_mm=exclude_mm, margin_mm=margin_mm,
                    window_mm=window_mm, res_mm=res_mm, extra_excludes=extra_excludes,
                )
                dil = _dilate_occ_1(occ, gw)
                best_new = None
                for m in masks:
                    spot = _find_best_spot(occ, dil, m, bnds, gw, gh, scan_step=scan_step, prefer_center=(len(ordered) == 1))
                    if spot is not None:
                        sx, sy, contact = spot
                        if best_new is None or contact > best_new[0]:
                            best_new = (contact, len(plates_occ), sx, sy, m)
                if best_new is None:
                    return None
                plates_occ.append(occ)
                plates_dil.append(dil)
                plates_bounds.append(bnds)
                plates_items.append([])
                placed = best_new

            _, pi, sx, sy, m = placed
            _stamp(plates_occ[pi], m["rows"], sx, sy)
            plates_dil[pi] = _dilate_occ_1(plates_occ[pi], gw)
            ox, oy = m["origin_offset_mm"]
            cx_mm = sx * res_mm + ox
            cy_mm = sy * res_mm + oy
            plates_items[pi].append({
                "part_id": p["id"],
                "part": p,
                "x_mm": round(cx_mm, 3),
                "y_mm": round(cy_mm, 3),
                "rot_z_deg": m["angle_deg"],
                "mask": m,
                "cell_x": sx,
                "cell_y": sy,
            })
        return plates_items

    best_plates = None
    scan_step = 4 if len(parts) > 8 else 2
    for ord_parts in orderings:
        res = run_order(ord_parts, window_mm=None, scan_step=scan_step)
        if res is None:
            continue
        if best_plates is None or len(res) < len(best_plates):
            best_plates = res

    if best_plates is None:
        # Fallback: individual plates at bed center (oversized part)
        best_plates = [[{
            "part_id": p["id"],
            "part": p,
            "x_mm": round(bed_mm[0] * 0.5, 3),
            "y_mm": round(bed_mm[1] * 0.5, 3),
            "rot_z_deg": 0.0,
            "mask": angle_cache[p["id"]][0],
            "cell_x": 0,
            "cell_y": 0,
        }] for p in parts]

    # Binary-search tightening window + group centering for single-plate results
    if len(best_plates) == 1 and len(parts) > 1:
        ordered0 = orderings[0]
        lo, hi = 60.0, min(bed_mm[0], bed_mm[1])
        tight = best_plates
        for _ in range(5):
            mid = (lo + hi) * 0.5
            cand = run_order(ordered0, window_mm=mid, scan_step=scan_step)
            if cand is not None and len(cand) == 1:
                tight = cand
                hi = mid
            else:
                lo = mid
        best_plates = tight

    # Center each plate's placed group cleanly within legal bounds (avoiding cutter zone)
    final_plates = []
    for pl in best_plates:
        _center_plate_items(pl, bed_mm, exclude_mm, margin_mm, res_mm, extra_excludes=extra_excludes)
        util = _plate_utilization_pct(pl, bed_mm, res_mm)
        final_plates.append({
            "items": [
                {
                    "part_id": it["part_id"],
                    "x_mm": round(it["x_mm"], 3),
                    "y_mm": round(it["y_mm"], 3),
                    "rot_z_deg": round(float(it["rot_z_deg"]), 2),
                }
                for it in pl
            ],
            "utilization_pct": util,
        })
    return final_plates


def _center_plate_items(pl, bed_mm, exclude_mm, margin_mm, res_mm, extra_excludes=None):
    if not pl:
        return
    minx = min(it["cell_x"] * res_mm for it in pl)
    miny = min(it["cell_y"] * res_mm for it in pl)
    maxx = max((it["cell_x"] + it["mask"]["w"]) * res_mm for it in pl)
    maxy = max((it["cell_y"] + it["mask"]["h"]) * res_mm for it in pl)
    dx = (bed_mm[0] * 0.5) - (minx + maxx) * 0.5
    dy = (bed_mm[1] * 0.5) - (miny + maxy) * 0.5
    # Clamp shift so every item stays inside bed margins
    dx = max(margin_mm - minx, min((bed_mm[0] - margin_mm) - maxx, dx))
    dy = max(margin_mm - miny, min((bed_mm[1] - margin_mm) - maxy, dy))
    # Verify shift does not move any item into exclude_mm or extra_excludes
    dcx = int(round(dx / res_mm))
    dcy = int(round(dy / res_mm))
    if dcx == 0 and dcy == 0:
        return
    occ_blk, gw, gh, _ = _build_blocked_grid(
        bed_mm=bed_mm, exclude_mm=exclude_mm, margin_mm=margin_mm,
        res_mm=res_mm, extra_excludes=extra_excludes,
    )
    for it in pl:
        nx = it["cell_x"] + dcx
        ny = it["cell_y"] + dcy
        if nx < 0 or ny < 0 or nx + it["mask"]["w"] > gw or ny + it["mask"]["h"] > gh:
            return
        if not _fits_at(occ_blk, it["mask"]["rows"], nx, ny):
            return
    for it in pl:
        it["cell_x"] += dcx
        it["cell_y"] += dcy
        it["x_mm"] += dcx * res_mm
        it["y_mm"] += dcy * res_mm


def _plate_utilization_pct(pl, bed_mm, res_mm):
    cells = sum(it["mask"]["area_cells"] for it in pl)
    total = (bed_mm[0] / res_mm) * (bed_mm[1] / res_mm)
    return int(round(min(100.0, (cells / max(1.0, total)) * 100.0)))


def pack_parts(parts, bed_mm=DEFAULT_BED_MM, exclude_mm=DEFAULT_EXCLUDE_MM,
               spacing_mm=4.0, add_brim=False, auto_rotate=True,
               split_by_material=True, split_by_color=False,
               margin_mm=DEFAULT_MARGIN_MM, res_mm=GRID_RES_MM, extra_excludes=None):
    """Pack parts into minimum plates honoring split_by_material and split_by_color."""
    printable = [p for p in parts if not p.get("hidden") and not p.get("parked")]
    if not printable:
        return []

    buckets = {}
    bucket_order = []
    for p in printable:
        mat_key = material_group(p.get("material")) if split_by_material else "ALL"
        # Split by color applies to single-color parts; multi-color painted parts stay grouped together
        if split_by_color:
            is_multi = bool(p.get("multi_color"))
            col_key = "MULTI" if is_multi else str(p.get("color_hex") or p.get("extruder") or "1").upper()
        else:
            col_key = "ALL"
        key = (mat_key, col_key)
        if key not in buckets:
            buckets[key] = []
            bucket_order.append(key)
        buckets[key].append(p)

    all_plates = []
    for key in bucket_order:
        mat_key, col_key = key
        packed = _pack_group(
            buckets[key], bed_mm=bed_mm, exclude_mm=exclude_mm,
            spacing_mm=spacing_mm, add_brim=add_brim, auto_rotate=auto_rotate,
            margin_mm=margin_mm, res_mm=res_mm, extra_excludes=extra_excludes,
        )
        for pl in packed:
            pl["material_group"] = mat_key
            pl["color_group"] = col_key
            all_plates.append(pl)
    return all_plates


def place_duplicates(existing_parts, source_parts, count, auto_pack=True,
                     bed_mm=DEFAULT_BED_MM, exclude_mm=DEFAULT_EXCLUDE_MM,
                     spacing_mm=4.0, add_brim=False, auto_rotate=True,
                     split_by_material=True, split_by_color=False,
                     margin_mm=DEFAULT_MARGIN_MM, res_mm=GRID_RES_MM):
    """Compute collision-free placements for `count` total copies (count-1 new copies) of source_parts.

    When auto_pack=True: packs existing + new copies tightly onto fewest plates.
    When auto_pack=False: keeps existing parts stationary, places each new copy in the
    nearest open spot on the current plate, or parks it cleanly off-bed beside the plate
    (`parked: True`) with zero overlap if the plate is full.
    """
    copies_to_add = max(0, int(count) - 1)
    if copies_to_add == 0 or not source_parts:
        return {"plates": [], "new_placements": [], "parked_count": 0}

    new_specs = []
    for ci in range(1, copies_to_add + 1):
        for sp in source_parts:
            cp = dict(sp)
            cp["id"] = "%s__dup_%d" % (sp["id"], ci)
            cp["source_id"] = sp["id"]
            cp["copy_index"] = ci
            cp["hidden"] = False
            cp["parked"] = False
            new_specs.append(cp)

    if auto_pack:
        combined = [p for p in existing_parts if not p.get("hidden") and not p.get("parked")] + new_specs
        plates = pack_parts(
            combined, bed_mm=bed_mm, exclude_mm=exclude_mm,
            spacing_mm=spacing_mm, add_brim=add_brim, auto_rotate=auto_rotate,
            split_by_material=split_by_material, split_by_color=split_by_color,
            margin_mm=margin_mm, res_mm=res_mm,
        )
        new_placements = []
        for pi, pl in enumerate(plates, 1):
            for it in pl["items"]:
                if "__dup_" in it["part_id"]:
                    spec = next(s for s in new_specs if s["id"] == it["part_id"])
                    new_placements.append({
                        "source_id": spec["source_id"],
                        "copy_index": spec["copy_index"],
                        "plate_num": pi,
                        "x_mm": it["x_mm"],
                        "y_mm": it["y_mm"],
                        "rot_z_deg": it["rot_z_deg"],
                        "parked": False,
                    })
        return {"plates": plates, "new_placements": new_placements, "parked_count": 0}

    # auto_pack=False: keep existing parts stationary, place new copies in nearest open spot or park off-bed
    pad_mm = spacing_mm * 0.5 + (BRIM_EXTRA_MM if add_brim else 0.0)
    occ, gw, gh, bnds = _build_blocked_grid(
        bed_mm=bed_mm, exclude_mm=exclude_mm, margin_mm=margin_mm, res_mm=res_mm,
    )
    for ep in existing_parts:
        if ep.get("hidden") or ep.get("parked"):
            continue
        em = rasterize_part(ep, 0.0, pad_mm=pad_mm, res_mm=res_mm)
        _, (ecx, ecy) = _part_2d_triangles(ep)
        ox, oy = em["origin_offset_mm"]
        sx = int(round((ecx - ox) / res_mm))
        sy = int(round((ecy - oy) / res_mm))
        for r, bits in enumerate(em["rows"]):
            yy = sy + r
            if 0 <= yy < gh:
                if sx >= 0:
                    occ[yy] |= (bits << sx) & ((1 << gw) - 1)
                else:
                    occ[yy] |= (bits >> (-sx)) & ((1 << gw) - 1)
    dil = _dilate_occ_1(occ, gw)

    new_placements = []
    parked_count = 0
    park_y = 20.0
    park_x_base = bed_mm[0] + 16.0
    for spec in new_specs:
        m = rasterize_part(spec, 0.0, pad_mm=pad_mm, res_mm=res_mm)
        spot = _find_best_spot(occ, dil, m, bnds, gw, gh, scan_step=2)
        if spot is not None:
            sx, sy, _ = spot
            _stamp(occ, m["rows"], sx, sy)
            dil = _dilate_occ_1(occ, gw)
            ox, oy = m["origin_offset_mm"]
            new_placements.append({
                "source_id": spec["source_id"],
                "copy_index": spec["copy_index"],
                "plate_num": 1,
                "x_mm": round(sx * res_mm + ox, 3),
                "y_mm": round(sy * res_mm + oy, 3),
                "rot_z_deg": 0.0,
                "parked": False,
            })
        else:
            # Park cleanly off-bed to the right of the plate without overlapping other parked parts
            bb = spec.get("bbox") or [0, 0, 0, 20, 20, 10]
            pw = max(10.0, float(bb[3]) - float(bb[0]))
            ph = max(10.0, float(bb[4]) - float(bb[1]))
            px_mm = park_x_base + pw * 0.5
            py_mm = park_y + ph * 0.5
            park_y += ph + spacing_mm + 4.0
            if park_y > bed_mm[1] - 10.0:
                park_y = 20.0
                park_x_base += pw + spacing_mm + 6.0
            parked_count += 1
            new_placements.append({
                "source_id": spec["source_id"],
                "copy_index": spec["copy_index"],
                "plate_num": 1,
                "x_mm": round(px_mm, 3),
                "y_mm": round(py_mm, 3),
                "rot_z_deg": 0.0,
                "parked": True,
            })
    return {"plates": [], "new_placements": new_placements, "parked_count": parked_count}


def _clip_poly_halfplane(poly, inside_fn, intersect_fn):
    if not poly:
        return []
    out = []
    prev = poly[-1]
    prev_in = inside_fn(prev)
    for cur in poly:
        cur_in = inside_fn(cur)
        if cur_in:
            if not prev_in:
                out.append(intersect_fn(prev, cur))
            out.append(cur)
        elif prev_in:
            out.append(intersect_fn(prev, cur))
        prev, prev_in = cur, cur_in
    return out


def _clip_poly_to_rect(poly, rx0, ry0, rx1, ry1):
    """Sutherland-Hodgman clip of 2D polygon [(x, y), ...] against [rx0, rx1] x [ry0, ry1]."""
    p = list(poly)
    p = _clip_poly_halfplane(
        p,
        lambda pt: pt[0] >= rx0,
        lambda a, b: (rx0, a[1] + (b[1] - a[1]) * ((rx0 - a[0]) / (b[0] - a[0]))) if abs(b[0] - a[0]) > 1e-9 else (rx0, a[1]),
    )
    p = _clip_poly_halfplane(
        p,
        lambda pt: pt[0] <= rx1,
        lambda a, b: (rx1, a[1] + (b[1] - a[1]) * ((rx1 - a[0]) / (b[0] - a[0]))) if abs(b[0] - a[0]) > 1e-9 else (rx1, a[1]),
    )
    p = _clip_poly_halfplane(
        p,
        lambda pt: pt[1] >= ry0,
        lambda a, b: (a[0] + (b[0] - a[0]) * ((ry0 - a[1]) / (b[1] - a[1])), ry0) if abs(b[1] - a[1]) > 1e-9 else (a[0], ry0),
    )
    p = _clip_poly_halfplane(
        p,
        lambda pt: pt[1] <= ry1,
        lambda a, b: (a[0] + (b[0] - a[0]) * ((ry1 - a[1]) / (b[1] - a[1])), ry1) if abs(b[1] - a[1]) > 1e-9 else (a[0], ry1),
    )
    return p


def _poly_area(poly):
    if len(poly) < 3:
        return 0.0
    acc = 0.0
    for i in range(len(poly)):
        x1, y1 = poly[i]
        x2, y2 = poly[(i + 1) % len(poly)]
        acc += x1 * y2 - x2 * y1
    return abs(acc) * 0.5


def detect_plate_violations(parts, bed_mm=DEFAULT_BED_MM, exclude_mm=DEFAULT_EXCLUDE_MM,
                            margin_mm=0.0, prime_tower=None):
    """Detect blocking out-of-bounds, filament-cutter exclusion zone, and prime tower collisions.

    Uses exact 2D convex-hull polygon clipping (`part["hull_2d"]` when available, falling back
    to `bbox` corners) so round/diagonal parts whose empty bounding-box corners reach an
    exclusion zone never trigger false positives.
    Skips hidden and explicitly overflow-parked (`parked: True`) parts so parked
    copies never block printing the legal parts on the plate (I5).
    Returns list of structured blocking error dicts with exact 3D clip_bbox.
    """
    bw, bh = float(bed_mm[0]), float(bed_mm[1])
    ex0, ey0, ex1, ey1 = [float(v) for v in exclude_mm]
    pt_rect = None
    pt_h = 0.0
    if isinstance(prime_tower, dict) and prime_tower.get("active"):
        r = prime_tower.get("brim_rect_mm") or prime_tower.get("rect_mm")
        if r and len(r) >= 4:
            pt_rect = [float(v) for v in r[:4]]
            pt_h = float(prime_tower.get("height_mm") or 10.0)
    violations = []

    for p in parts:
        if p.get("hidden") or p.get("parked"):
            continue
        bb = p.get("bbox")
        if not bb or len(bb) < 6:
            continue
        x0, y0, z0, x1, y1, z1 = [float(v) for v in bb[:6]]
        pid = p["id"]
        name = p.get("name") or pid
        raw_hull = p.get("hull_2d")
        if raw_hull and len(raw_hull) >= 3:
            poly = [(float(pt[0]), float(pt[1])) for pt in raw_hull]
        else:
            poly = [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]

        # 1. Check filament-cutter exclusion zone overlap using true 2D footprint
        ix0, iy0 = max(x0, ex0), max(y0, ey0)
        ix1, iy1 = min(x1, ex1), min(y1, ey1)
        if ix1 > ix0 + 0.05 and iy1 > iy0 + 0.05:
            clipped = _clip_poly_to_rect(poly, ex0, ey0, ex1, ey1)
            if clipped and _poly_area(clipped) > 0.05:
                cx0 = min(pt[0] for pt in clipped)
                cy0 = min(pt[1] for pt in clipped)
                cx1 = max(pt[0] for pt in clipped)
                cy1 = max(pt[1] for pt in clipped)
                if cx1 > cx0 + 0.05 and cy1 > cy0 + 0.05:
                    overlap = round(min(cx1 - cx0, cy1 - cy0), 2)
                    violations.append({
                        "id": "viol_cutter_%s" % pid,
                        "severity": "error",
                        "blocking": True,
                        "kind": "cutter_zone",
                        "autofix_kind": "move_inside",
                        "part_id": pid,
                        "object_id": p.get("object_id"),
                        "part_name": name,
                        "overlap_mm": overlap,
                        "title": "%s · In cutter zone" % name,
                        "detail": "%.1fmm inside front-left cutter zone" % overlap,
                        "clip_bbox": [round(cx0, 2), round(cy0, 2), round(z0, 2),
                                      round(cx1, 2), round(cy1, 2), round(z1, 2)],
                        "part_bbox": [round(v, 2) for v in bb[:6]],
                    })

        # 2. Check bed boundary clipping
        over_left = max(0.0, margin_mm - x0)
        over_right = max(0.0, x1 - (bw - margin_mm))
        over_front = max(0.0, margin_mm - y0)
        over_back = max(0.0, y1 - (bh - margin_mm))
        max_over = max(over_left, over_right, over_front, over_back)
        if max_over > 0.05:
            # Compute exact clipped off-bed region bbox from 2D footprint
            if over_left >= max_over - 1e-4:
                off_poly = _clip_poly_to_rect(poly, x0 - 1.0, y0 - 1.0, margin_mm, y1 + 1.0)
                edge = "left edge"
                fb = [x0, y0, z0, min(x1, margin_mm), y1, z1]
            elif over_right >= max_over - 1e-4:
                off_poly = _clip_poly_to_rect(poly, bw - margin_mm, y0 - 1.0, x1 + 1.0, y1 + 1.0)
                edge = "right edge"
                fb = [max(x0, bw - margin_mm), y0, z0, x1, y1, z1]
            elif over_front >= max_over - 1e-4:
                off_poly = _clip_poly_to_rect(poly, x0 - 1.0, y0 - 1.0, x1 + 1.0, margin_mm)
                edge = "front edge"
                fb = [x0, y0, z0, x1, min(y1, margin_mm), z1]
            else:
                off_poly = _clip_poly_to_rect(poly, x0 - 1.0, bh - margin_mm, x1 + 1.0, y1 + 1.0)
                edge = "back edge"
                fb = [x0, max(y0, bh - margin_mm), z0, x1, y1, z1]
            if off_poly:
                cb = [
                    min(pt[0] for pt in off_poly),
                    min(pt[1] for pt in off_poly),
                    z0,
                    max(pt[0] for pt in off_poly),
                    max(pt[1] for pt in off_poly),
                    z1,
                ]
            else:
                cb = fb
            violations.append({
                "id": "viol_bounds_%s" % pid,
                "severity": "error",
                "blocking": True,
                "kind": "out_of_bounds",
                "autofix_kind": "move_inside",
                "part_id": pid,
                "object_id": p.get("object_id"),
                "part_name": name,
                "overlap_mm": round(max_over, 2),
                "title": "%s · Off build plate" % name,
                "detail": "%.1fmm past %s" % (max_over, edge),
                "clip_bbox": [round(v, 2) for v in cb],
                "part_bbox": [round(v, 2) for v in bb[:6]],
            })

        # 3. Check prime tower collision (when multi-color plate has prime tower enabled)
        if pt_rect is not None:
            px0, py0, px1, py1 = pt_rect
            ix0, iy0 = max(x0, px0), max(y0, py0)
            ix1, iy1 = min(x1, px1), min(y1, py1)
            if ix1 > ix0 + 0.05 and iy1 > iy0 + 0.05:
                clipped = _clip_poly_to_rect(poly, px0, py0, px1, py1)
                if clipped and _poly_area(clipped) > 0.05:
                    cx0 = min(pt[0] for pt in clipped)
                    cy0 = min(pt[1] for pt in clipped)
                    cx1 = max(pt[0] for pt in clipped)
                    cy1 = max(pt[1] for pt in clipped)
                    if cx1 > cx0 + 0.05 and cy1 > cy0 + 0.05:
                        overlap = round(min(cx1 - cx0, cy1 - cy0), 2)
                        violations.append({
                            "id": "viol_prime_tower_%s" % pid,
                            "severity": "error",
                            "blocking": True,
                            "kind": "prime_tower_collision",
                            "autofix_kind": "move_inside",
                            "part_id": pid,
                            "object_id": p.get("object_id"),
                            "part_name": name,
                            "overlap_mm": overlap,
                            "title": "%s · Collides with prime tower" % name,
                            "detail": "%.1fmm overlap with prime tower" % overlap,
                            "clip_bbox": [round(cx0, 2), round(cy0, 2), round(z0, 2),
                                          round(cx1, 2), round(cy1, 2), round(max(z0 + 2.0, min(z1, pt_h)), 2)],
                            "part_bbox": [round(v, 2) for v in bb[:6]],
                        })

    # Deduplicate violations belonging to sub-parts of the same rigid object_id
    deduped = []
    by_obj_kind = {}
    for v in violations:
        oid = v.get("object_id")
        if not oid:
            deduped.append(v)
            continue
        key = (v.get("kind"), str(oid))
        prev = by_obj_kind.get(key)
        if prev is None:
            by_obj_kind[key] = v
            deduped.append(v)
        else:
            if float(v.get("overlap_mm") or 0.0) > float(prev.get("overlap_mm") or 0.0):
                prev["overlap_mm"] = v["overlap_mm"]
                prev["detail"] = v["detail"]
            for bk in ("clip_bbox", "part_bbox"):
                a, b = prev.get(bk), v.get(bk)
                if a and b and len(a) == 6 and len(b) == 6:
                    prev[bk] = [
                        min(a[0], b[0]), min(a[1], b[1]), min(a[2], b[2]),
                        max(a[3], b[3]), max(a[4], b[4]), max(a[5], b[5]),
                    ]
    return deduped


def compute_autofix_transforms(parts, issue_part_ids=None, bed_mm=DEFAULT_BED_MM,
                               exclude_mm=DEFAULT_EXCLUDE_MM, spacing_mm=4.0,
                               margin_mm=DEFAULT_MARGIN_MM, res_mm=GRID_RES_MM,
                               prime_tower=None):
    """Compute minimal legal XY shifts/rotations to bring offending parts inside legal bounds."""
    violations = detect_plate_violations(
        parts, bed_mm=bed_mm, exclude_mm=exclude_mm, prime_tower=prime_tower,
    )
    target_ids = set(issue_part_ids) if issue_part_ids else {v["part_id"] for v in violations}
    if not target_ids:
        return []

    target_oids = set()
    for p in parts:
        oid = str(p.get("object_id") or "")
        if not oid:
            continue
        if p["id"] in target_ids or any(spid in target_ids for spid in (p.get("part_ids") or ())):
            target_oids.add(oid)

    def _matches_target(p):
        if p["id"] in target_ids:
            return True
        oid = str(p.get("object_id") or "")
        if oid and oid in target_oids:
            return True
        for spid in (p.get("part_ids") or ()):
            if spid in target_ids:
                return True
        return False

    extra_excl = []
    if isinstance(prime_tower, dict) and prime_tower.get("active"):
        r = prime_tower.get("brim_rect_mm") or prime_tower.get("rect_mm")
        if r and len(r) >= 4:
            extra_excl.append(tuple(float(v) for v in r[:4]))

    occ, gw, gh, bnds = _build_blocked_grid(
        bed_mm=bed_mm, exclude_mm=exclude_mm, margin_mm=margin_mm,
        res_mm=res_mm, extra_excludes=extra_excl,
    )
    pad_mm = spacing_mm * 0.5
    stationary = [p for p in parts if not p.get("hidden") and not p.get("parked") and not _matches_target(p)]
    moving = [p for p in parts if not p.get("hidden") and not p.get("parked") and _matches_target(p)]

    for sp in stationary:
        sm = rasterize_part(sp, 0.0, pad_mm=pad_mm, res_mm=res_mm)
        _, (scx, scy) = _part_2d_triangles(sp)
        ox, oy = sm["origin_offset_mm"]
        sx = int(round((scx - ox) / res_mm))
        sy = int(round((scy - oy) / res_mm))
        for r, bits in enumerate(sm["rows"]):
            yy = sy + r
            if 0 <= yy < gh:
                if sx >= 0:
                    occ[yy] |= (bits << sx) & ((1 << gw) - 1)
                else:
                    occ[yy] |= (bits >> (-sx)) & ((1 << gw) - 1)
    dil = _dilate_occ_1(occ, gw)

    transforms = []
    for mp in moving:
        _, (mcx, mcy) = _part_2d_triangles(mp)
        placed = None
        for ang in (0.0, 90.0, 45.0, 135.0):
            mm = rasterize_part(mp, ang, pad_mm=pad_mm, res_mm=res_mm)
            spot = _find_best_spot(occ, dil, mm, bnds, gw, gh, scan_step=2, prefer_center=True)
            if spot is not None:
                sx, sy, _ = spot
                _stamp(occ, mm["rows"], sx, sy)
                dil = _dilate_occ_1(occ, gw)
                ox, oy = mm["origin_offset_mm"]
                placed = {
                    "part_id": mp["id"],
                    "x_mm": round(sx * res_mm + ox, 3),
                    "y_mm": round(sy * res_mm + oy, 3),
                    "rot_z_deg": ang,
                    "dx_mm": round((sx * res_mm + ox) - mcx, 3),
                    "dy_mm": round((sy * res_mm + oy) - mcy, 3),
                }
                break
        if placed is not None:
            transforms.append(placed)
    return transforms
