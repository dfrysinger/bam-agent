"""Fast stdlib parser for Bambu Studio .gcode.3mf and .gcode files.

Extracts per-layer extrusion segments (including linearized G2/G3 arcs), travel moves, feature types,
line widths, feedrates (mm/s), volumetric flow (mm^3/s), filament IDs, object labels, scarf Z-ramps,
and 3MF config metadata (`project_settings.config`, `model_settings.config`, `slice_info.config`).
"""
import json
import math
import os
import re
import xml.etree.ElementTree as ET
import zipfile
from collections import defaultdict

# Segment tuple indices (kept compact for fast parsing of 500k+ line files)
SEG_X0 = 0
SEG_Y0 = 1
SEG_X1 = 2
SEG_Y1 = 3
SEG_W = 4
SEG_SPEED = 5       # mm/s
SEG_FEAT = 6
SEG_OBJ = 7
SEG_FIL = 8         # 0-based filament index
SEG_DZ = 9          # Z delta across this move (non-zero on scarf ramps)
SEG_FLOW = 10       # volumetric flow mm^3/s computed from E, length, and feedrate
SEG_TEMP = 11       # active nozzle temperature (deg C)
SEG_FAN = 12        # active part-cooling fan speed (0..100%)

FILAMENT_AREA_MM2 = math.pi * (1.75 / 2.0) ** 2

NON_MODEL_FEATURES = frozenset({
    "Prime tower", "Wipe tower", "Skirt", "Brim", "Custom",
    "Support", "Support interface", "Support transition",
})
SUPPORT_FEATURES = frozenset({"Support", "Support interface", "Support transition"})
WALL_FEATURES = frozenset({"Outer wall", "Inner wall", "Overhang wall"})


def _read_3mf_or_gcode(path, plate=None):
    """Return (gcode_text, project_settings_dict, model_settings_xml, slice_info_xml, plate_id)."""
    path = os.path.abspath(path)
    if path.lower().endswith(".gcode"):
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read(), {}, None, None, plate or 1
    with zipfile.ZipFile(path) as z:
        names = z.namelist()
        gcodes = sorted(n for n in names if re.fullmatch(r"Metadata/plate_\d+\.gcode", n))
        if not gcodes:
            raise ValueError("no sliced plate_*.gcode found inside %s" % path)
        if plate is not None:
            want = "Metadata/plate_%d.gcode" % plate
            if want not in gcodes:
                raise ValueError("plate %d gcode not found (have %s)" % (plate, gcodes))
            gname = want
            pid = plate
        else:
            gname = gcodes[0]
            pid = int(re.search(r"plate_(\d+)\.gcode$", gname).group(1))
        gcode_text = z.read(gname).decode("utf-8", "replace")
        cfg = {}
        if "Metadata/project_settings.config" in names:
            try:
                cfg = json.loads(z.read("Metadata/project_settings.config"))
            except ValueError:
                pass
        ms_xml = None
        if "Metadata/model_settings.config" in names:
            ms_xml = z.read("Metadata/model_settings.config").decode("utf-8", "replace")
        si_xml = None
        if "Metadata/slice_info.config" in names:
            si_xml = z.read("Metadata/slice_info.config").decode("utf-8", "replace")
        return gcode_text, cfg, ms_xml, si_xml, pid


def load_settings(path):
    """Load Bambu project/process settings dict from a .3mf/.gcode.3mf or JSON preset file."""
    path = os.path.abspath(path)
    if path.lower().endswith(".3mf"):
        with zipfile.ZipFile(path) as z:
            if "Metadata/project_settings.config" not in z.namelist():
                raise ValueError("Metadata/project_settings.config not found in %s" % path)
            return json.loads(z.read("Metadata/project_settings.config"))
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        raise ValueError("baseline settings must be a JSON object")
    return data


def _parse_slice_info(si_xml, plate_id):
    """Extract structured plate metadata, filaments, layer_filament_lists, and warnings from slice_info.config."""
    out = {"outside": False, "support_used": False, "label_object_enabled": None,
           "filaments": [], "objects": [], "warnings": [], "layer_filament_lists": []}
    if not si_xml:
        return out
    try:
        root = ET.fromstring(si_xml)
    except ET.ParseError:
        return out
    target = None
    plates = root.findall("plate")
    for pl in plates:
        md = {m.get("key"): m.get("value") for m in pl.findall("metadata")}
        if md.get("index") == str(plate_id):
            target = (pl, md)
            break
    if target is None and plates:
        pl = plates[0]
        target = (pl, {m.get("key"): m.get("value") for m in pl.findall("metadata")})
    if target is None:
        return out
    pl, md = target
    out["outside"] = (md.get("outside") or "").lower() == "true"
    out["support_used"] = (md.get("support_used") or "").lower() == "true"
    if "label_object_enabled" in md:
        out["label_object_enabled"] = (md.get("label_object_enabled") or "").lower() == "true"
    if md.get("prediction"):
        try:
            out["prediction_s"] = int(float(md["prediction"]))
        except ValueError:
            pass
    if md.get("weight"):
        try:
            out["weight_g"] = float(md["weight"])
        except ValueError:
            pass
    for obj in pl.findall("object"):
        out["objects"].append({
            "id": obj.get("identify_id"),
            "name": obj.get("name"),
            "skipped": (obj.get("skipped") or "").lower() == "true",
        })
    for fl in pl.findall("filament"):
        rec = {
            "id": int(fl.get("id")) if (fl.get("id") or "").isdigit() else fl.get("id"),
            "type": fl.get("type") or "",
            "color": fl.get("color") or "",
            "used_g": float(fl.get("used_g") or 0.0),
            "used_m": float(fl.get("used_m") or 0.0),
            "used_for_support": (fl.get("used_for_support") or "").lower() == "true",
        }
        if fl.get("total_load_time"):
            try:
                rec["load_time_s"] = float(fl.get("total_load_time"))
            except ValueError:
                pass
        out["filaments"].append(rec)
    for w in pl.findall("warning"):
        msg = w.get("msg") or w.get("message") or (w.text or "").strip()
        if msg:
            out["warnings"].append({"level": w.get("level") or "warning", "code": w.get("error_code") or "", "msg": msg})
    for lfl in pl.findall("layer_filament_lists/layer_filament_list"):
        out["layer_filament_lists"].append({
            "filaments": lfl.get("filament_list") or "",
            "layer_ranges": lfl.get("layer_ranges") or "",
        })
    return out


def _parse_model_settings(ms_xml):
    """Extract object names, per-object overrides, and per-plate filament sequence from model_settings.config."""
    out = {"object_names": {}, "object_overrides": {}, "plate_sequences": {}}
    if not ms_xml:
        return out
    try:
        root = ET.fromstring(ms_xml)
    except ET.ParseError:
        return out
    for obj in root.findall("object"):
        oid = obj.get("id")
        md = {m.get("key"): m.get("value") for m in obj.findall("metadata")}
        if oid:
            if md.get("name"):
                out["object_names"][oid] = md["name"]
            ov = {k: v for k, v in md.items() if k not in ("name", "extruder")}
            if ov:
                out["object_overrides"][oid] = ov
    for pl in root.findall("plate"):
        md = {m.get("key"): m.get("value") for m in pl.findall("metadata")}
        pid = md.get("plater_id")
        if pid:
            seq = {k: v for k, v in md.items() if "print_sequence" in k}
            if seq:
                out["plate_sequences"][int(pid)] = seq
    return out


def _linearize_arc(cmd, x0, y0, x1, y1, i_off, j_off, max_chord=0.4):
    """Approximate a G2 (CW) / G3 (CCW) arc as polyline points [(x, y), ...]."""
    cx, cy = x0 + i_off, y0 + j_off
    r = math.hypot(x0 - cx, y0 - cy)
    if r < 1e-4:
        return [(x1, y1)]
    a0 = math.atan2(y0 - cy, x0 - cx)
    a1 = math.atan2(y1 - cy, x1 - cx)
    cw = (cmd == "G2")
    da = a1 - a0
    if cw:
        if da >= 0:
            da -= 2 * math.pi
    else:
        if da <= 0:
            da += 2 * math.pi
    # Full circle when start == end
    if math.hypot(x1 - x0, y1 - y0) < 1e-4:
        da = -2 * math.pi if cw else 2 * math.pi
    arc_len = abs(da) * r
    steps = max(2, min(64, int(math.ceil(arc_len / max_chord))))
    pts = []
    for k in range(1, steps):
        a = a0 + da * (k / steps)
        pts.append((cx + r * math.cos(a), cy + r * math.sin(a)))
    pts.append((x1, y1))
    return pts


def parse(path, plate=None):
    """Parse a .gcode.3mf or .gcode file into a structured dictionary for linting, diffing, and rendering."""
    gcode_text, cfg, ms_xml, si_xml, pid = _read_3mf_or_gcode(path, plate=plate)
    ms = _parse_model_settings(ms_xml)
    si = _parse_slice_info(si_xml, pid)

    header = {
        "total_layers": None,
        "max_z_height": None,
        "estimated_time": None,
        "filament_weights_g": [],
        "filaments_used": [],
    }
    layers = {}                 # 1-based layer_num -> {z, height, segs: [...], travels: [...], filaments: [...]}
    m900_events = []
    max_accel = 0.0

    layer_num = 0
    z_cur = 0.0
    layer_z = 0.0
    layer_h = 0.2
    line_w = 0.42
    feat = ""
    obj_label = ""
    fil = 0
    speed = 50.0                # mm/s
    try:
        nt_cfg = cfg.get("nozzle_temperature")
        nozzle_temp = float(nt_cfg[0] if isinstance(nt_cfg, list) and nt_cfg else (nt_cfg or 220.0))
    except (TypeError, ValueError):
        nozzle_temp = 220.0
    fan_pct = 0.0               # part cooling fan 0..100%
    x = y = 0.0
    have_xy = False
    abs_xy = True
    abs_e = False               # Bambu defaults to M83 relative extrusion; updated on M82/M83
    last_e = 0.0
    in_header = False

    layer_h_set = False

    def cur_layer():
        d = layers.get(layer_num)
        if d is None:
            d = {"layer": layer_num, "z": round(layer_z, 3), "height": layer_h,
                 "segs": [], "travels": [], "filaments": []}
            layers[layer_num] = d
        return d

    for raw in gcode_text.splitlines():
        if not raw:
            continue
        if raw[0] == ";":
            if raw.startswith("; HEADER_BLOCK_START"):
                in_header = True
            elif raw.startswith("; HEADER_BLOCK_END"):
                in_header = False
            elif in_header:
                if raw.startswith("; total layer number:"):
                    try:
                        header["total_layers"] = int(raw.split(":", 1)[1].strip())
                    except ValueError:
                        pass
                elif raw.startswith("; max_z_height:"):
                    try:
                        header["max_z_height"] = float(raw.split(":", 1)[1].strip())
                    except ValueError:
                        pass
                elif raw.startswith("; model printing time:"):
                    m = re.search(r"total estimated time:\s*(.+)$", raw)
                    header["estimated_time"] = m.group(1).strip() if m else raw.split(":", 1)[1].strip()
                elif raw.startswith("; total filament weight [g]"):
                    try:
                        header["filament_weights_g"] = [float(v) for v in raw.split(":", 1)[1].split(",") if v.strip()]
                    except ValueError:
                        pass
                elif raw.startswith("; filament:"):
                    try:
                        header["filaments_used"] = [int(v) for v in raw.split(":", 1)[1].split(",") if v.strip()]
                    except ValueError:
                        pass
                continue
            elif raw.startswith("; CHANGE_LAYER"):
                layer_num += 1
                layer_h_set = False
            elif raw.startswith("; Z_HEIGHT:"):
                try:
                    layer_z = float(raw.split(":", 1)[1].strip())
                    z_cur = layer_z
                    if layer_num == 0:
                        layer_num = 1
                    cur_layer()["z"] = round(layer_z, 3)
                except ValueError:
                    pass
            elif raw.startswith("; LAYER_HEIGHT:"):
                try:
                    lh_val = float(raw.split(":", 1)[1].strip())
                    if not layer_h_set:
                        layer_h = lh_val
                        layer_h_set = True
                        if layer_num > 0:
                            cur_layer()["height"] = layer_h
                except ValueError:
                    pass
            elif raw.startswith("; FEATURE:"):
                feat = raw.split(":", 1)[1].strip()
            elif raw.startswith("; LINE_WIDTH:"):
                try:
                    line_w = float(raw.split(":", 1)[1].strip())
                except ValueError:
                    pass
            elif raw.startswith("; start printing object, unique label id:"):
                obj_label = raw.split(":", 1)[1].strip()
            elif raw.startswith("; stop printing object"):
                obj_label = ""
            continue

        # Strip inline comment
        if ";" in raw:
            code = raw.split(";", 1)[0].strip()
        else:
            code = raw.strip()
        if not code:
            continue

        parts = code.split()
        cmd = parts[0]

        if cmd == "G1" or cmd == "G0":
            nx, ny, nz = x, y, z_cur
            de = 0.0
            has_e = False
            has_xy_tok = False
            for tok in parts[1:]:
                t0 = tok[0]
                if t0 == "X":
                    v = float(tok[1:])
                    nx = v if abs_xy else x + v
                    has_xy_tok = True
                elif t0 == "Y":
                    v = float(tok[1:])
                    ny = v if abs_xy else y + v
                    has_xy_tok = True
                elif t0 == "Z":
                    v = float(tok[1:])
                    nz = v if abs_xy else z_cur + v
                elif t0 == "E":
                    ev = float(tok[1:])
                    de = (ev - last_e) if abs_e else ev
                    last_e = ev if abs_e else (last_e + ev)
                    has_e = True
                elif t0 == "F":
                    speed = float(tok[1:]) / 60.0
            if layer_num > 0 and have_xy and has_xy_tok:
                dx, dy = nx - x, ny - y
                if dx * dx + dy * dy > 1e-8:
                    ld = cur_layer()
                    if has_e and de > 1e-7:
                        dz = nz - z_cur
                        seg_l = math.hypot(dx, dy)
                        flow = (de * FILAMENT_AREA_MM2 * speed / seg_l) if seg_l > 1e-5 else 0.0
                        ld["segs"].append((x, y, nx, ny, line_w, speed, feat, obj_label, fil, dz, flow, nozzle_temp, fan_pct))
                        if feat not in NON_MODEL_FEATURES and (not ld["filaments"] or ld["filaments"][-1] != fil):
                            if fil not in ld["filaments"]:
                                ld["filaments"].append(fil)
                    else:
                        ld["travels"].append((x, y, nx, ny))
            if has_xy_tok:
                x, y, have_xy = nx, ny, True
            z_cur = nz
        elif cmd == "G2" or cmd == "G3":
            nx, ny, nz = x, y, z_cur
            i_off = j_off = 0.0
            de = 0.0
            has_e = False
            for tok in parts[1:]:
                t0 = tok[0]
                if t0 == "X":
                    v = float(tok[1:])
                    nx = v if abs_xy else x + v
                elif t0 == "Y":
                    v = float(tok[1:])
                    ny = v if abs_xy else y + v
                elif t0 == "Z":
                    v = float(tok[1:])
                    nz = v if abs_xy else z_cur + v
                elif t0 == "I":
                    i_off = float(tok[1:])
                elif t0 == "J":
                    j_off = float(tok[1:])
                elif t0 == "E":
                    ev = float(tok[1:])
                    de = (ev - last_e) if abs_e else ev
                    last_e = ev if abs_e else (last_e + ev)
                    has_e = True
                elif t0 == "F":
                    speed = float(tok[1:]) / 60.0
            if layer_num > 0 and have_xy and has_e and de > 1e-7:
                pts = _linearize_arc(cmd, x, y, nx, ny, i_off, j_off)
                ld = cur_layer()
                dz_step = (nz - z_cur) / len(pts)
                px, py = x, y
                arc_len = 0.0
                for qx, qy in pts:
                    arc_len += math.hypot(qx - px, qy - py)
                    px, py = qx, qy
                flow = (de * FILAMENT_AREA_MM2 * speed / arc_len) if arc_len > 1e-5 else 0.0
                px, py = x, y
                for qx, qy in pts:
                    ld["segs"].append((px, py, qx, qy, line_w, speed, feat, obj_label, fil, dz_step, flow, nozzle_temp, fan_pct))
                    px, py = qx, qy
                if feat not in NON_MODEL_FEATURES and fil not in ld["filaments"]:
                    ld["filaments"].append(fil)
            x, y, have_xy = nx, ny, True
            z_cur = nz
        elif cmd in ("M104", "M109"):
            for tok in parts[1:]:
                if tok.startswith("S") and len(tok) > 1:
                    try:
                        tv = float(tok[1:])
                        if tv > 0:
                            nozzle_temp = tv
                    except ValueError:
                        pass
        elif cmd == "M106":
            p_idx = 1
            s_val = None
            for tok in parts[1:]:
                if tok.startswith("P") and len(tok) > 1:
                    try:
                        p_idx = int(tok[1:])
                    except ValueError:
                        pass
                elif tok.startswith("S") and len(tok) > 1:
                    try:
                        s_val = float(tok[1:])
                    except ValueError:
                        pass
            if p_idx == 1 and s_val is not None:
                fan_pct = max(0.0, min(100.0, (s_val / 255.0) * 100.0))
        elif cmd == "M107":
            p_idx = 1
            for tok in parts[1:]:
                if tok.startswith("P") and len(tok) > 1:
                    try:
                        p_idx = int(tok[1:])
                    except ValueError:
                        pass
            if p_idx == 1:
                fan_pct = 0.0
        elif cmd == "M82":
            abs_e = True
        elif cmd == "M83":
            abs_e = False
        elif cmd == "G90":
            abs_xy = True
        elif cmd == "G91":
            abs_xy = False
        elif cmd == "G92":
            for tok in parts[1:]:
                if tok.startswith("E"):
                    last_e = float(tok[1:])
        elif cmd == "M620":
            for tok in parts[1:]:
                m = re.fullmatch(r"S(\d+)[A-Za-z]?", tok)
                if m:
                    idx = int(m.group(1))
                    if idx < 254:
                        fil = idx
        elif cmd.startswith("T") and cmd[1:].isdigit():
            idx = int(cmd[1:])
            if idx < 254:
                fil = idx
        elif cmd == "M204":
            for tok in parts[1:]:
                if tok.startswith(("S", "P")):
                    try:
                        max_accel = max(max_accel, float(tok[1:]))
                    except ValueError:
                        pass
        elif cmd == "M900":
            m900_events.append((layer_num, code))

    # Build global bbox over model extrusions
    xs0 = []
    ys0 = []
    objects = set()
    for ld in layers.values():
        for s in ld["segs"]:
            if s[SEG_FEAT] not in NON_MODEL_FEATURES:
                xs0.append(s[SEG_X0]); xs0.append(s[SEG_X1])
                ys0.append(s[SEG_Y0]); ys0.append(s[SEG_Y1])
                if s[SEG_OBJ]:
                    objects.add(s[SEG_OBJ])
    bbox = (min(xs0), min(ys0), max(xs0), max(ys0)) if xs0 else (0.0, 0.0, 256.0, 256.0)

    return {
        "file": os.path.abspath(path),
        "plate": pid,
        "header": header,
        "config": cfg,
        "model_settings": ms,
        "slice_info": si,
        "layers": layers,
        "layer_nums": sorted(layers),
        "objects": sorted(objects),
        "bbox": bbox,
        "max_accel": max_accel,
        "m900_events": m900_events,
    }


def build_layer_gcode_index(path, plate=None):
    """Build a lightweight line-span index of raw G-code per layer for fast on-demand G-code stepping."""
    gcode_text, _, _, _, pid = _read_3mf_or_gcode(path, plate=plate)
    all_lines = gcode_text.splitlines()
    spans = {}  # layer_num -> (start_idx, end_idx_excl, init_state)
    layer_num = 0
    cur_start = None
    abs_xy = True
    abs_e = False
    last_e = 0.0
    x = y = 0.0
    have_xy = False
    feat = ""

    def close_span(end_idx):
        if layer_num > 0 and cur_start is not None and layer_num not in spans:
            spans[layer_num] = (cur_start, end_idx, span_init)

    span_init = (0.0, 0.0, False, True, False, 0.0, "")
    for i, raw in enumerate(all_lines):
        if raw.startswith("; CHANGE_LAYER"):
            close_span(i)
            layer_num += 1
            cur_start = i
            span_init = (x, y, have_xy, abs_xy, abs_e, last_e, feat)
            continue
        if raw.startswith("; Z_HEIGHT:") and layer_num == 0:
            layer_num = 1
            cur_start = i
            span_init = (x, y, have_xy, abs_xy, abs_e, last_e, feat)
            continue
        if raw.startswith("; FEATURE:"):
            feat = raw.split(":", 1)[1].strip()
            continue
        if not raw or raw[0] == ";":
            continue
        code = raw.split(";", 1)[0].strip() if ";" in raw else raw.strip()
        if not code:
            continue
        parts = code.split()
        cmd = parts[0]
        if cmd in ("G0", "G1", "G2", "G3"):
            for tok in parts[1:]:
                if len(tok) < 2:
                    continue
                t0 = tok[0]
                if t0 == "X":
                    v = float(tok[1:])
                    x = v if abs_xy else (x + v)
                    have_xy = True
                elif t0 == "Y":
                    v = float(tok[1:])
                    y = v if abs_xy else (y + v)
                    have_xy = True
                elif t0 == "E":
                    ev = float(tok[1:])
                    last_e = ev if abs_e else (last_e + ev)
        elif cmd in ("M104", "M109"):
            for tok in parts[1:]:
                if tok.startswith("S") and len(tok) > 1:
                    try:
                        tv = float(tok[1:])
                        if tv > 0:
                            nozzle_temp = tv
                    except ValueError:
                        pass
        elif cmd == "M106":
            p_idx = 1
            s_val = None
            for tok in parts[1:]:
                if tok.startswith("P") and len(tok) > 1:
                    try:
                        p_idx = int(tok[1:])
                    except ValueError:
                        pass
                elif tok.startswith("S") and len(tok) > 1:
                    try:
                        s_val = float(tok[1:])
                    except ValueError:
                        pass
            if p_idx == 1 and s_val is not None:
                fan_pct = max(0.0, min(100.0, (s_val / 255.0) * 100.0))
        elif cmd == "M107":
            p_idx = 1
            for tok in parts[1:]:
                if tok.startswith("P") and len(tok) > 1:
                    try:
                        p_idx = int(tok[1:])
                    except ValueError:
                        pass
            if p_idx == 1:
                fan_pct = 0.0
        elif cmd == "M82":
            abs_e = True
        elif cmd == "M83":
            abs_e = False
        elif cmd == "G90":
            abs_xy = True
        elif cmd == "G91":
            abs_xy = False
        elif cmd == "G92":
            for tok in parts[1:]:
                if tok.startswith("E"):
                    last_e = float(tok[1:])
    close_span(len(all_lines))
    return {"plate": pid, "lines": all_lines, "spans": spans}


def extract_layer_gcode(gcode_index, target_layer):
    """Return annotated G-code lines for `target_layer` with exact segment index alignment."""
    span = gcode_index["spans"].get(target_layer)
    if not span:
        return {"layer": target_layer, "seg_count": 0, "lines": []}
    start_i, end_i, init_st = span
    x, y, have_xy, abs_xy, abs_e, last_e, feat = init_st
    seg_idx = 0
    skip_feats = ("Prime tower", "Wipe tower", "Custom")
    out = []

    for i in range(start_i, end_i):
        raw = gcode_index["lines"][i]
        if not raw:
            continue
        if raw[0] == ";":
            kind = "comment"
            if raw.startswith("; FEATURE:"):
                feat = raw.split(":", 1)[1].strip()
                kind = "feature"
            out.append({"ln": i + 1, "text": raw, "kind": kind, "seg": seg_idx, "feat": feat})
            continue
        code = raw.split(";", 1)[0].strip() if ";" in raw else raw.strip()
        if not code:
            continue
        parts = code.split()
        cmd = parts[0]
        kind = "cmd"
        if cmd in ("G0", "G1"):
            nx, ny = x, y
            de = 0.0
            has_e = False
            moved = False
            for tok in parts[1:]:
                if len(tok) < 2:
                    continue
                t0 = tok[0]
                if t0 == "X":
                    v = float(tok[1:])
                    nx = v if abs_xy else (x + v)
                    moved = True
                elif t0 == "Y":
                    v = float(tok[1:])
                    ny = v if abs_xy else (y + v)
                    moved = True
                elif t0 == "E":
                    ev = float(tok[1:])
                    de = (ev - last_e) if abs_e else ev
                    last_e = ev if abs_e else (last_e + ev)
                    has_e = True
            if have_xy and moved and (nx != x or ny != y):
                if has_e and de > 1e-7:
                    kind = "extrude"
                    if feat not in skip_feats:
                        seg_idx += 1
                else:
                    kind = "travel"
            x, y, have_xy = nx, ny, (have_xy or moved)
        elif cmd in ("G2", "G3"):
            nx, ny = x, y
            i_off = j_off = 0.0
            de = 0.0
            has_e = False
            for tok in parts[1:]:
                if len(tok) < 2:
                    continue
                t0 = tok[0]
                if t0 == "X":
                    v = float(tok[1:])
                    nx = v if abs_xy else (x + v)
                elif t0 == "Y":
                    v = float(tok[1:])
                    ny = v if abs_xy else (y + v)
                elif t0 == "I":
                    i_off = float(tok[1:])
                elif t0 == "J":
                    j_off = float(tok[1:])
                elif t0 == "E":
                    ev = float(tok[1:])
                    de = (ev - last_e) if abs_e else ev
                    last_e = ev if abs_e else (last_e + ev)
                    has_e = True
            if have_xy and has_e and de > 1e-7:
                kind = "extrude"
                pts = _linearize_arc(cmd, x, y, nx, ny, i_off, j_off)
                if feat not in skip_feats:
                    seg_idx += len(pts)
            else:
                kind = "travel"
            x, y, have_xy = nx, ny, True
        elif cmd in ("M104", "M109"):
            for tok in parts[1:]:
                if tok.startswith("S") and len(tok) > 1:
                    try:
                        tv = float(tok[1:])
                        if tv > 0:
                            nozzle_temp = tv
                    except ValueError:
                        pass
        elif cmd == "M106":
            p_idx = 1
            s_val = None
            for tok in parts[1:]:
                if tok.startswith("P") and len(tok) > 1:
                    try:
                        p_idx = int(tok[1:])
                    except ValueError:
                        pass
                elif tok.startswith("S") and len(tok) > 1:
                    try:
                        s_val = float(tok[1:])
                    except ValueError:
                        pass
            if p_idx == 1 and s_val is not None:
                fan_pct = max(0.0, min(100.0, (s_val / 255.0) * 100.0))
        elif cmd == "M107":
            p_idx = 1
            for tok in parts[1:]:
                if tok.startswith("P") and len(tok) > 1:
                    try:
                        p_idx = int(tok[1:])
                    except ValueError:
                        pass
            if p_idx == 1:
                fan_pct = 0.0
        elif cmd == "M82":
            abs_e = True
        elif cmd == "M83":
            abs_e = False
        elif cmd == "G90":
            abs_xy = True
        elif cmd == "G91":
            abs_xy = False
        elif cmd == "G92":
            for tok in parts[1:]:
                if tok.startswith("E"):
                    last_e = float(tok[1:])
        out.append({"ln": i + 1, "text": raw, "kind": kind, "seg": seg_idx, "feat": feat})

    return {"layer": target_layer, "seg_count": seg_idx, "lines": out}
