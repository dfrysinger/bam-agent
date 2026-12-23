"""Universal multi-part 3D assembly loader (.3mf, .stl, .obj, .glb/.gltf, STL folders)
and .3mf palette exporter (pure Python standard library).

Unpacks Bambu Studio / OrcaSlicer Production-Extension .3mf files (including 3D/Objects/*.model,
Metadata/model_settings.config part names + extruder slots, and project_settings.config filament
colours) into normalized part metadata + compact binary Float32/Uint32 mesh buffers for Three.js.
"""
import array
import json
import math
import os
import re
import struct
import xml.etree.ElementTree as ET
import zipfile

from workspace.filaments import infer_finish, normalize_hex

DEFAULT_PART_COLORS = [
    "#5C7FA3", "#B15533", "#4F8A6E", "#C9A24B", "#7E6BA8",
    "#3B8EA5", "#C4625A", "#6E7F80", "#D18D47", "#5A6B8C",
]


PRINTED_HINT_RE = re.compile(
    r"\b(holder|lid|lids|knob|knobs|clamp|base|link|links|knuckle|insert|body|ring|rings|"
    r"border|borders|housing|case|bracket|mount|cover|arm|post|frame|shell|cap|tray|stand)\b",
    re.I,
)
NON_PRINTED_RE = re.compile(
    r"\b(steel|bolt|bolts|screw|screws|nut|nuts|washer|bearing|magnet|pcb|board|"
    r"gold|brass|copper|aluminum|aluminium|jumper|jumpers|wire|wires|cable|connector|dupont|"
    r"header|test\s+pads?|pogo|led|resistor|capacitor|qfp|hardware)\b",
    re.I,
)


def infer_printed(name="", explicit=None):
    if explicit is not None:
        return bool(explicit)
    s = str(name or "")
    if PRINTED_HINT_RE.search(s):
        return True
    return not bool(NON_PRINTED_RE.search(s))
def _local(tag):
    return tag.rsplit("}", 1)[-1] if "}" in tag else tag


def _mat_identity():
    # Row-major 4x4 matrix stored as 16 floats (standard column-vector multiply M * v)
    return [1.0, 0.0, 0.0, 0.0,
            0.0, 1.0, 0.0, 0.0,
            0.0, 0.0, 1.0, 0.0,
            0.0, 0.0, 0.0, 1.0]


def _parse_3mf_transform(s):
    """Parse 3MF 12-float affine transform string into 4x4 column-vector matrix.

    3MF spec defines row-vector transform:
      [x' y' z' 1] = [x y z 1] * [[m00 m01 m02 0], [m10 m11 m12 0], [m20 m21 m22 0], [m30 m31 m32 1]]
    So x' = m00*x + m10*y + m20*z + m30.
    """
    if not s:
        return _mat_identity()
    vals = [float(v) for v in s.split()]
    if len(vals) != 12:
        return _mat_identity()
    m00, m01, m02, m10, m11, m12, m20, m21, m22, m30, m31, m32 = vals
    return [
        m00, m10, m20, m30,
        m01, m11, m21, m31,
        m02, m12, m22, m32,
        0.0, 0.0, 0.0, 1.0,
    ]


def _mat_mul(a, b):
    out = [0.0] * 16
    for r in range(4):
        for c in range(4):
            out[r * 4 + c] = (
                a[r * 4 + 0] * b[0 * 4 + c]
                + a[r * 4 + 1] * b[1 * 4 + c]
                + a[r * 4 + 2] * b[2 * 4 + c]
                + a[r * 4 + 3] * b[3 * 4 + c]
            )
    return out


def _convex_hull_2d(verts_flat):
    """Return 2D XY convex hull [[x, y], ...] of flat [x,y,z,...] vertices (Andrew's monotone chain)."""
    n = len(verts_flat)
    if n < 9:
        return []
    # Quantize to 0.1 mm grid so even 200k-vertex meshes reduce to a compact unique point set in <2 ms
    uniq = set()
    for i in range(0, n, 3):
        uniq.add((round(verts_flat[i], 1), round(verts_flat[i + 1], 1)))
    if len(uniq) < 3:
        return [[x, y] for x, y in sorted(uniq)]
    pts = sorted(uniq)

    def cross(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

    lower = []
    for p in pts:
        while len(lower) >= 2 and cross(lower[-2], lower[-1], p) <= 0:
            lower.pop()
        lower.append(p)
    upper = []
    for p in reversed(pts):
        while len(upper) >= 2 and cross(upper[-2], upper[-1], p) <= 0:
            upper.pop()
        upper.append(p)
    hull = lower[:-1] + upper[:-1]
    return [[round(p[0], 2), round(p[1], 2)] for p in hull]


def _apply_mat(m, verts_flat):
    """Apply 4x4 matrix to flat [x0,y0,z0, ...] float array; returns (new_array, bbox6)."""
    out = array.array("f", [0.0] * len(verts_flat))
    m0, m1, m2, m3 = m[0], m[1], m[2], m[3]
    m4, m5, m6, m7 = m[4], m[5], m[6], m[7]
    m8, m9, m10, m11 = m[8], m[9], m[10], m[11]
    minx = miny = minz = float("inf")
    maxx = maxy = maxz = float("-inf")
    for i in range(0, len(verts_flat), 3):
        x, y, z = verts_flat[i], verts_flat[i + 1], verts_flat[i + 2]
        nx = m0 * x + m1 * y + m2 * z + m3
        ny = m4 * x + m5 * y + m6 * z + m7
        nz = m8 * x + m9 * y + m10 * z + m11
        out[i] = nx
        out[i + 1] = ny
        out[i + 2] = nz
        if nx < minx: minx = nx
        if ny < miny: miny = ny
        if nz < minz: minz = nz
        if nx > maxx: maxx = nx
        if ny > maxy: maxy = ny
        if nz > maxz: maxz = nz
    if minx == float("inf"):
        return out, [0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
    return out, [round(minx, 3), round(miny, 3), round(minz, 3),
                 round(maxx, 3), round(maxy, 3), round(maxz, 3)]


def _hex_to_rgb_bytes(hx):
    """Convert '#RRGGBB' hex string to 3-byte RGB bytes object."""
    s = (hx or "#888888").lstrip("#")
    if len(s) >= 6:
        try:
            return bytes((int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16)))
        except ValueError:
            pass
    return b"\x88\x88\x88"


def _decode_paint_color(tok):
    """Decode Bambu Studio / PrusaSlicer hex `paint_color` bit-tree into dominant 1-based extruder (0 = unpainted).

    Nibbles are consumed right-to-left (least significant hex char first):
      split_type = nib & 3
        0: leaf -> state = nib >> 2; if state == 3, continuation nibbles add 15 while == 15, then +n to base 3
        1..3: subdivided triangle with (split_type + 1) equal-area child subtrees
    """
    if not tok:
        return 0
    idx = len(tok) - 1
    weights = {}

    def read_nib():
        nonlocal idx
        if idx < 0:
            return 0
        c = tok[idx]
        idx -= 1
        return int(c, 16)

    def walk(area):
        nib = read_nib()
        split_type = nib & 3
        if split_type == 0:
            state = nib >> 2
            if state == 3:
                ext = 3
                while True:
                    n = read_nib()
                    if n == 15:
                        ext += 15
                    else:
                        ext += n
                        break
            else:
                ext = state
            weights[ext] = weights.get(ext, 0.0) + area
        else:
            n_children = split_type + 1
            child_area = area / n_children
            for _ in range(n_children):
                walk(child_area)

    try:
        walk(1.0)
    except ValueError:
        return 0
    if not weights:
        return 0
    best_ext = max(weights.items(), key=lambda kv: kv[1])[0]
    return best_ext if 0 <= best_ext <= 255 else 0


def _parse_model_xml(xml_bytes):
    """Parse one 3MF .model XML into objects dict {id: {name, mesh:(verts, indices, paint_exts), components:[...], pid, pindex}}."""
    has_paint_attr = b"paint_color" in xml_bytes
    root = ET.fromstring(xml_bytes)
    objects = {}
    build_items = []
    base_colors = {}   # (pid, idx) -> #RRGGBB
    pc_cache = {} if has_paint_attr else None

    for el in root:
        tag = _local(el.tag)
        if tag == "resources":
            for child in el:
                ctag = _local(child.tag)
                if ctag == "basematerials":
                    pid = child.get("id")
                    for bi, b in enumerate(child):
                        if _local(b.tag) == "base" and b.get("displaycolor"):
                            base_colors[(pid, bi)] = normalize_hex(b.get("displaycolor")[:7])
                elif ctag == "object":
                    oid = child.get("id")
                    obj_rec = {
                        "id": oid,
                        "name": child.get("name") or "",
                        "pid": child.get("pid"),
                        "pindex": child.get("pindex"),
                        "mesh": None,
                        "components": [],
                    }
                    for sub in child:
                        stag = _local(sub.tag)
                        if stag == "mesh":
                            verts = array.array("f")
                            idxs = array.array("I")
                            paint_exts = None
                            for mchild in sub:
                                mtag = _local(mchild.tag)
                                if mtag == "vertices":
                                    for v in mchild:
                                        verts.append(float(v.get("x")))
                                        verts.append(float(v.get("y")))
                                        verts.append(float(v.get("z")))
                                elif mtag == "triangles":
                                    if has_paint_attr:
                                        tri_idx = 0
                                        for t in mchild:
                                            idxs.append(int(t.get("v1")))
                                            idxs.append(int(t.get("v2")))
                                            idxs.append(int(t.get("v3")))
                                            pc = t.get("paint_color")
                                            if pc:
                                                e = pc_cache.get(pc)
                                                if e is None:
                                                    e = _decode_paint_color(pc)
                                                    pc_cache[pc] = e
                                                if paint_exts is None and e != 0:
                                                    paint_exts = array.array("B", [0]) * tri_idx
                                                if paint_exts is not None:
                                                    paint_exts.append(e)
                                            elif paint_exts is not None:
                                                paint_exts.append(0)
                                            tri_idx += 1
                                    else:
                                        for t in mchild:
                                            idxs.append(int(t.get("v1")))
                                            idxs.append(int(t.get("v2")))
                                            idxs.append(int(t.get("v3")))
                            if verts and idxs:
                                obj_rec["mesh"] = (verts, idxs, paint_exts)
                        elif stag == "components":
                            for comp in sub:
                                if _local(comp.tag) != "component":
                                    continue
                                ppath = None
                                for ak, av in comp.attrib.items():
                                    if _local(ak) == "path":
                                        ppath = av.lstrip("/")
                                obj_rec["components"].append({
                                    "objectid": comp.get("objectid"),
                                    "path": ppath,
                                    "transform": _parse_3mf_transform(comp.get("transform")),
                                })
                    objects[oid] = obj_rec
        elif tag == "build":
            for item in el:
                if _local(item.tag) == "item":
                    build_items.append({
                        "objectid": item.get("objectid"),
                        "transform": _parse_3mf_transform(item.get("transform")),
                    })
    return objects, build_items, base_colors


def _parse_model_settings_parts(xml_bytes):
    """Extract object and part names + extruder slots from Metadata/model_settings.config."""
    obj_meta = {}   # object_id -> {name, extruder, parts: {part_id: {name, extruder}}}
    if not xml_bytes:
        return obj_meta
    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError:
        return obj_meta
    for obj in root.findall("object"):
        oid = obj.get("id")
        if not oid:
            continue
        md = {m.get("key"): m.get("value") for m in obj.findall("metadata")}
        parts = {}
        for pt in obj.findall("part"):
            pid = pt.get("id")
            pmd = {m.get("key"): m.get("value") for m in pt.findall("metadata")}
            if pid:
                pr_val = pmd.get("printed")
                parts[pid] = {
                    "name": pmd.get("name") or "",
                    "extruder": int(pmd["extruder"]) if (pmd.get("extruder") or "").isdigit() else None,
                    "subtype": pt.get("subtype") or "normal_part",
                    "printed": None if pr_val is None else (pr_val.lower() not in ("0", "false", "no")),
                }
        opr = md.get("printed")
        obj_meta[oid] = {
            "name": md.get("name") or "",
            "extruder": int(md["extruder"]) if (md.get("extruder") or "").isdigit() else None,
            "printed": None if opr is None else (opr.lower() not in ("0", "false", "no")),
            "hidden": (md.get("bam_hidden") or "").lower() == "true",
            "parked": (md.get("bam_parked") or "").lower() == "true",
            "parts": parts,
        }
    return obj_meta


def _parse_model_settings_plates(xml_bytes):
    """Extract Bambu Studio <plate> definitions from Metadata/model_settings.config."""
    plates = []
    if not xml_bytes:
        return plates
    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError:
        return plates
    for idx, pl in enumerate(root.findall("plate"), 1):
        md = {m.get("key"): m.get("value") for m in pl.findall("metadata")}
        try:
            pnum = int(md.get("plater_id") or idx)
        except ValueError:
            pnum = idx
        obj_ids = []
        for inst in pl.findall("model_instance"):
            imd = {m.get("key"): m.get("value") for m in inst.findall("metadata")}
            oid = imd.get("object_id")
            if oid and oid not in obj_ids:
                obj_ids.append(oid)
        def _opt_float(val):
            try:
                return float(val) if val is not None and str(val).strip() != "" else None
            except ValueError:
                return None

        plates.append({
            "plate_num": pnum,
            "name": (md.get("plater_name") or "").strip() or ("Plate %d" % pnum),
            "object_ids": obj_ids,
            "gcode_file": (md.get("gcode_file") or "").lstrip("/") or None,
            "thumb_file": (md.get("thumbnail_file") or "").lstrip("/") or None,
            "keep_empty": md.get("bam_keep_empty") == "true",
            "origin_x": _opt_float(md.get("bam_origin_x")),
            "origin_y": _opt_float(md.get("bam_origin_y")),
        })
    return plates


def _parse_slice_info_plates(xml_bytes):
    """Extract per-plate print time prediction (seconds) and weight (grams) from Metadata/slice_info.config."""
    info = {}
    if not xml_bytes:
        return info
    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError:
        return info
    for idx, pl in enumerate(root.findall("plate"), 1):
        md = {m.get("key"): m.get("value") for m in pl.findall("metadata")}
        try:
            pnum = int(md.get("index") or idx)
        except ValueError:
            pnum = idx
        pred = None
        wt = None
        try:
            if md.get("prediction"):
                pred = int(round(float(md["prediction"])))
        except ValueError:
            pass
        try:
            if md.get("weight"):
                wt = round(float(md["weight"]), 1)
        except ValueError:
            pass
        info[pnum] = {"prediction_s": pred, "weight_g": wt}
    return info


def inspect_3mf_plates(path):
    """Inspect all plates inside a Bambu Studio .3mf / .gcode.3mf without parsing full meshes."""
    ap = os.path.abspath(os.path.expanduser(path))
    if not ap.lower().endswith(".3mf") or not zipfile.is_zipfile(ap):
        return [{
            "plate_num": 1,
            "name": os.path.splitext(os.path.basename(ap))[0],
            "object_ids": None,
            "has_gcode": False,
            "gcode_file": None,
            "thumb_file": None,
            "prediction_s": None,
            "weight_g": None,
            "object_count": None,
        }]
    with zipfile.ZipFile(ap) as z:
        names = set(z.namelist())
        ms_plates = _parse_model_settings_plates(
            z.read("Metadata/model_settings.config") if "Metadata/model_settings.config" in names else None
        )
        si_map = _parse_slice_info_plates(
            z.read("Metadata/slice_info.config") if "Metadata/slice_info.config" in names else None
        )
        gcode_entries = sorted(n for n in names if n.startswith("Metadata/plate_") and n.endswith(".gcode"))

        if not ms_plates:
            # Synthesize plate entries from Metadata/plate_*.gcode or a single default plate
            if gcode_entries:
                for ge in gcode_entries:
                    m = re.search(r"plate_(\d+)\.gcode$", ge)
                    pnum = int(m.group(1)) if m else 1
                    ms_plates.append({
                        "plate_num": pnum,
                        "name": "Plate %d" % pnum,
                        "object_ids": None,
                        "gcode_file": ge,
                        "thumb_file": None,
                    })
            else:
                ms_plates.append({
                    "plate_num": 1,
                    "name": os.path.splitext(os.path.basename(ap))[0],
                    "object_ids": None,
                    "gcode_file": None,
                    "thumb_file": None,
                })

        out = []
        for pl in ms_plates:
            pnum = pl["plate_num"]
            gc = pl.get("gcode_file")
            if not gc or gc not in names:
                cand = "Metadata/plate_%d.gcode" % pnum
                gc = cand if cand in names else None
            th = None
            for cand in (
                "Metadata/plate_%d_small.png" % pnum,
                pl.get("thumb_file") or "",
                "Metadata/plate_%d.png" % pnum,
            ):
                if cand and cand in names:
                    th = cand
                    break
            si = si_map.get(pnum) or {}
            # Skip empty placeholder plates left by single-plate Bambu Studio CLI exports,
            # while keeping explicitly user-created empty plates (bam_keep_empty="true")
            if not gc and not pl.get("keep_empty") and pl["object_ids"] is not None and len(pl["object_ids"]) == 0:
                continue
            out.append({
                "plate_num": pnum,
                "name": pl["name"],
                "object_ids": pl["object_ids"],
                "has_gcode": bool(gc),
                "gcode_file": gc,
                "thumb_file": th,
                "prediction_s": si.get("prediction_s"),
                "weight_g": si.get("weight_g"),
                "object_count": len(pl["object_ids"]) if pl["object_ids"] is not None else None,
            })
        return out


def read_3mf_entry(path, entry_name):
    """Read a binary entry (such as a plate thumbnail PNG) from a .3mf archive."""
    if not path or not entry_name or not zipfile.is_zipfile(path):
        return None
    with zipfile.ZipFile(path) as z:
        if entry_name in z.namelist():
            return z.read(entry_name)
    return None


def _load_3mf(path, plate_num=None):
    """Load a multi-object .3mf into normalized assembly dict + binary mesh buffers.

    When `plate_num` is given on a multi-plate Bambu Studio .3mf, loads only the objects
    assigned to that plate and shifts the plate's Bambu grid offset (307.2 mm steps) back
    to [0..256, 0..256] build-plate coordinates so it aligns 1:1 with Metadata/plate_N.gcode.
    """
    with zipfile.ZipFile(path) as z:
        names = set(z.namelist())
        if "3D/3dmodel.model" not in names:
            raise ValueError("3D/3dmodel.model not found in %s" % path)

        cfg = {}
        if "Metadata/project_settings.config" in names:
            try:
                cfg = json.loads(z.read("Metadata/project_settings.config"))
            except ValueError:
                pass
        fil_cols = cfg.get("filament_colour") or []
        fil_types = cfg.get("filament_type") or []
        fil_ids = cfg.get("filament_settings_id") or []

        ms_meta = _parse_model_settings_parts(
            z.read("Metadata/model_settings.config") if "Metadata/model_settings.config" in names else None
        )

        model_cache = {}

        def get_model(mpath):
            mpath = mpath.lstrip("/")
            if mpath not in model_cache:
                if mpath not in names:
                    model_cache[mpath] = ({}, [], {})
                else:
                    model_cache[mpath] = _parse_model_xml(z.read(mpath))
            return model_cache[mpath]

        root_objs, build_items, root_base_colors = get_model("3D/3dmodel.model")
        if not build_items:
            build_items = [{"objectid": oid, "transform": _mat_identity()} for oid in root_objs]

        # Optional per-plate filtering + Bambu multi-plate grid normalization (307.2 mm plate step)
        plate_offset = (0.0, 0.0)
        allow_empty_plate = False
        if plate_num is not None:
            ms_plates = _parse_model_settings_plates(
                z.read("Metadata/model_settings.config") if "Metadata/model_settings.config" in names else None
            )
            target_pl = next((pl for pl in ms_plates if pl["plate_num"] == int(plate_num)), None)
            if target_pl is not None and target_pl.get("object_ids") is not None and len(target_pl["object_ids"]) == 0:
                build_items = []
                allow_empty_plate = True
            elif target_pl and target_pl.get("object_ids"):
                allowed_oids = set(target_pl["object_ids"])
                filtered = [it for it in build_items if it["objectid"] in allowed_oids]
                if filtered:
                    build_items = filtered
                    po_x, po_y = (0.0, 0.0)
                    if target_pl.get("origin_x") is not None and target_pl.get("origin_y") is not None:
                        po_x, po_y = (float(target_pl["origin_x"]), float(target_pl["origin_y"]))
                    elif int(plate_num) != 1:
                        # Exclude off-bed parked objects when inferring the Bambu multi-plate grid cell
                        # so parked overflow copies never skew the plate offset and shift legal originals off-bed!
                        active_items = [
                            it for it in build_items
                            if not (ms_meta.get(it["objectid"]) or {}).get("parked")
                        ] or build_items
                        xs = [it["transform"][3] for it in active_items]
                        ys = [it["transform"][7] for it in active_items]
                        mx = sum(xs) / len(xs)
                        my = sum(ys) / len(ys)
                        step = 307.2  # 256 mm P1S/X1C bed * 1.2 Bambu Studio plate spacing
                        col = round((mx - 128.0) / step)
                        row = round((my - 128.0) / step)
                        po_x, po_y = (col * step, row * step)
                    if po_x != 0.0 or po_y != 0.0:
                        plate_offset = (po_x, po_y)
                        shifted = []
                        for it in build_items:
                            m = list(it["transform"])
                            m[3] -= plate_offset[0]
                            m[7] -= plate_offset[1]
                            shifted.append({"objectid": it["objectid"], "transform": m})
                        build_items = shifted

        parts = []
        buffers = {}
        fil_norm_hex = [normalize_hex(c, "#DCDCDC") for c in fil_cols]
        fil_rgb_bytes = [_hex_to_rgb_bytes(c) for c in fil_norm_hex]

        def emit_mesh(part_key, name, verts, idxs, mat, extruder, default_hex, obj_id, sub_part_id, printed=None,
                      hidden=False, parked=False, paint_exts=None):
            t_verts, bbox = _apply_mat(mat, verts)
            # Determine initial color & finish
            hx = default_hex
            fin = "satin"
            fil_label = ""
            mat_type = "PLA"
            if extruder is not None and 1 <= extruder <= len(fil_cols):
                hx = fil_norm_hex[extruder - 1]
                ft = fil_types[extruder - 1] if extruder - 1 < len(fil_types) else "PLA"
                fid = fil_ids[extruder - 1] if extruder - 1 < len(fil_ids) else ft
                fin = infer_finish(str(fid), str(ft), "")
                fil_label = str(fid)
                mat_type = str(ft or "PLA")

            n_tris = len(idxs) // 3
            pcol_tail = b""
            has_vertex_colors = False
            paint_colors = None
            if paint_exts is not None and len(paint_exts) == n_tris and fil_rgb_bytes:
                def_rgb = _hex_to_rgb_bytes(hx)
                lut_bytes = [def_rgb] * 256
                lut_hex = [hx] * 256
                for fi, rgb_b in enumerate(fil_rgb_bytes, 1):
                    if fi < 256:
                        lut_bytes[fi] = rgb_b
                        lut_hex[fi] = fil_norm_hex[fi - 1]
                used_exts = set(paint_exts.tobytes())
                used_hex = []
                seen_hex = set()
                for ue in sorted(used_exts):
                    uh = lut_hex[ue]
                    if uh not in seen_hex:
                        seen_hex.add(uh)
                        used_hex.append(uh)
                if len(used_hex) > 1:
                    tri_rgb = b"".join(map(lut_bytes.__getitem__, paint_exts))
                    pcol_tail = b"PCOL" + struct.pack("<I", n_tris) + tri_rgb
                    has_vertex_colors = True
                    paint_colors = used_hex
                elif len(used_hex) == 1:
                    hx = used_hex[0]

            cx = round((bbox[0] + bbox[3]) / 2.0, 3)
            cy = round((bbox[1] + bbox[4]) / 2.0, 3)
            cz = round((bbox[2] + bbox[5]) / 2.0, 3)
            part_rec = {
                "id": part_key,
                "name": name or part_key,
                "object_id": obj_id,
                "part_id": sub_part_id,
                "extruder": extruder,
                "printed": infer_printed(name or part_key, printed),
                "hidden": bool(hidden),
                "parked": bool(parked),
                "material": mat_type,
                "color_hex": hx,
                "finish": fin,
                "filament": fil_label,
                "bbox": bbox,
                "hull_2d": _convex_hull_2d(t_verts),
                "center": [cx, cy, cz],
                "vertex_count": len(t_verts) // 3,
                "triangle_count": n_tris,
                "indexed": True,
            }
            if has_vertex_colors:
                part_rec["has_vertex_colors"] = True
                part_rec["paint_colors"] = paint_colors
            parts.append(part_rec)
            # Pack binary payload: [uint32 n_verts][uint32 n_indices][float32...][uint32...][optional PCOL tail]
            header = struct.pack("<II", len(t_verts) // 3, len(idxs))
            buffers[part_key] = header + t_verts.tobytes() + idxs.tobytes() + pcol_tail

        counter = 0

        def walk(mpath, oid, mat, top_oid, top_meta, inherited_ext):
            nonlocal counter
            objs, _, bcols = get_model(mpath)
            obj = objs.get(oid)
            if not obj:
                return
            om = ms_meta.get(oid) if mpath == "3D/3dmodel.model" else None
            if om:
                top_oid = oid
                top_meta = om
                if om.get("extruder") is not None:
                    inherited_ext = om["extruder"]

            if obj["mesh"] is not None:
                counter += 1
                sub_meta = (top_meta.get("parts") or {}).get(oid) if top_meta else None
                if sub_meta and sub_meta.get("subtype") not in ("normal_part", ""):
                    # Skip modifier / negative volumes from visual render
                    if sub_meta.get("subtype") in ("negative_part", "modifier_part", "support_blocker", "support_enforcer"):
                        return
                ext = (sub_meta.get("extruder") if sub_meta and sub_meta.get("extruder") is not None else inherited_ext)
                name = (
                    (sub_meta.get("name") if sub_meta else "")
                    or (top_meta.get("name") if top_meta else "")
                    or obj.get("name")
                    or ("part_%d" % counter)
                )
                def_hex = DEFAULT_PART_COLORS[(counter - 1) % len(DEFAULT_PART_COLORS)]
                if obj.get("pid") and obj.get("pindex") is not None:
                    try:
                        def_hex = bcols.get((obj["pid"], int(obj["pindex"])),
                                            root_base_colors.get((obj["pid"], int(obj["pindex"])), def_hex))
                    except ValueError:
                        pass
                pkey = "p%d_%s_%s" % (counter, top_oid or oid, oid)
                pr_flag = sub_meta.get("printed") if sub_meta and sub_meta.get("printed") is not None else (
                    top_meta.get("printed") if top_meta else None
                )
                hid_flag = bool(top_meta.get("hidden")) if top_meta else False
                prk_flag = bool(top_meta.get("parked")) if top_meta else False
                emit_mesh(pkey, name, obj["mesh"][0], obj["mesh"][1], mat, ext, def_hex, top_oid or oid, oid,
                          printed=pr_flag, hidden=hid_flag, parked=prk_flag, paint_exts=obj["mesh"][2])

            for comp in obj["components"]:
                cpath = comp["path"] or mpath
                cmat = _mat_mul(mat, comp["transform"])
                walk(cpath, comp["objectid"], cmat, top_oid, top_meta, inherited_ext)

        for item in build_items:
            walk("3D/3dmodel.model", item["objectid"], item["transform"], item["objectid"],
                 ms_meta.get(item["objectid"]), (ms_meta.get(item["objectid"]) or {}).get("extruder"))

    if not parts and not allow_empty_plate:
        raise ValueError("no renderable meshes found in %s (note: --min-save .gcode.3mf files strip 3D meshes)" % path)
    return _finalize_assembly(path, "3mf", parts, buffers, extra={
        "filament_colours": fil_cols,
        "filament_types": fil_types,
        "filament_settings_id": fil_ids,
        "bed_type": str(cfg.get("curr_bed_type") or "Textured PEI Plate"),
    })


def _parse_stl(path):
    """Parse binary or ASCII STL into flat Float32 vertex array (3 vertices per triangle)."""
    raw = open(path, "rb").read()
    verts = array.array("f")
    # Check binary STL size match first (80 header + 4 count + 50 * n)
    if len(raw) >= 84:
        n_tris = struct.unpack_from("<I", raw, 80)[0]
        if 84 + n_tris * 50 == len(raw) and n_tris > 0:
            off = 84
            for _ in range(n_tris):
                # skip 3 normal floats (12 bytes), read 9 vertex floats (36 bytes), skip 2 attr bytes
                vals = struct.unpack_from("<9f", raw, off + 12)
                verts.extend(vals)
                off += 50
            return verts
    # Fallback: ASCII STL
    text = raw.decode("utf-8", "replace")
    for m in re.finditer(r"vertex\s+([-+eE0-9.]+)\s+([-+eE0-9.]+)\s+([-+eE0-9.]+)", text):
        verts.append(float(m.group(1)))
        verts.append(float(m.group(2)))
        verts.append(float(m.group(3)))
    return verts


def _rot_xyz_mat(rx_deg, ry_deg, rz_deg, tx=0.0, ty=0.0, tz=0.0):
    rx, ry, rz = math.radians(rx_deg), math.radians(ry_deg), math.radians(rz_deg)
    cx, sx = math.cos(rx), math.sin(rx)
    cy, sy = math.cos(ry), math.sin(ry)
    cz, sz = math.cos(rz), math.sin(rz)
    mx = [1, 0, 0, 0,  0, cx, -sx, 0,  0, sx, cx, 0,  0, 0, 0, 1]
    my = [cy, 0, sy, 0,  0, 1, 0, 0,  -sy, 0, cy, 0,  0, 0, 0, 1]
    mz = [cz, -sz, 0, 0,  sz, cz, 0, 0,  0, 0, 1, 0,  0, 0, 0, 1]
    m = _mat_mul(mz, _mat_mul(my, mx))
    m[3], m[7], m[11] = tx, ty, tz
    return m


def _load_stl_or_dir(path):
    """Load one STL file or a directory of STLs (+ optional assembly.json)."""
    specs = []
    if os.path.isdir(path):
        manifest_path = os.path.join(path, "assembly.json")
        if os.path.isfile(manifest_path):
            mdata = json.loads(open(manifest_path, encoding="utf-8").read())
            for item in mdata.get("parts") or []:
                fp = os.path.join(path, item["file"])
                if os.path.isfile(fp):
                    specs.append((fp, item))
        if not specs:
            for fn in sorted(os.listdir(path)):
                if fn.lower().endswith(".stl"):
                    specs.append((os.path.join(path, fn), {}))
    else:
        specs.append((path, {}))

    if not specs:
        raise ValueError("no .stl files found at %s" % path)

    parts = []
    buffers = {}
    for idx, (fp, spec) in enumerate(specs, 1):
        verts = _parse_stl(fp)
        if not verts:
            continue
        pos = spec.get("position") or [0.0, 0.0, 0.0]
        rot = spec.get("rotation_deg") or [0.0, 0.0, 0.0]
        mat = _rot_xyz_mat(rot[0], rot[1], rot[2], pos[0], pos[1], pos[2])
        t_verts, bbox = _apply_mat(mat, verts)
        stem = os.path.splitext(os.path.basename(fp))[0]
        pkey = re.sub(r"[^a-zA-Z0-9_-]+", "_", spec.get("id") or ("stl_%d_%s" % (idx, stem)))
        hx = normalize_hex(spec.get("color_hex"), DEFAULT_PART_COLORS[(idx - 1) % len(DEFAULT_PART_COLORS)])
        fin = spec.get("finish") or "satin"
        parts.append({
            "id": pkey,
            "name": spec.get("name") or stem,
            "printed": infer_printed(spec.get("name") or stem, spec.get("printed")),
            "color_hex": hx,
            "finish": fin,
            "filament": spec.get("filament") or "",
            "bbox": bbox,
            "hull_2d": _convex_hull_2d(t_verts),
            "center": [round((bbox[0] + bbox[3]) / 2.0, 3),
                       round((bbox[1] + bbox[4]) / 2.0, 3),
                       round((bbox[2] + bbox[5]) / 2.0, 3)],
            "vertex_count": len(t_verts) // 3,
            "triangle_count": len(t_verts) // 9,
            "indexed": False,
        })
        header = struct.pack("<II", len(t_verts) // 3, 0)
        buffers[pkey] = header + t_verts.tobytes()
    return _finalize_assembly(path, "stl", parts, buffers)


def _load_obj(path):
    """Parse a Wavefront .obj split into o/g groups."""
    all_v = []
    groups = {}
    cur = os.path.splitext(os.path.basename(path))[0]
    for raw in open(path, encoding="utf-8", errors="replace"):
        line = raw.strip()
        if not line or line[0] == "#":
            continue
        if line.startswith("v "):
            p = line.split()
            all_v.append((float(p[1]), float(p[2]), float(p[3])))
        elif line.startswith(("o ", "g ")):
            cur = line[2:].strip() or cur
        elif line.startswith("f "):
            toks = line.split()[1:]
            idxs = []
            for t in toks:
                vi = int(t.split("/")[0])
                idxs.append(vi - 1 if vi > 0 else len(all_v) + vi)
            arr = groups.setdefault(cur, array.array("f"))
            for k in range(1, len(idxs) - 1):
                for vi in (idxs[0], idxs[k], idxs[k + 1]):
                    arr.extend(all_v[vi])
    parts = []
    buffers = {}
    for idx, (name, verts) in enumerate(groups.items(), 1):
        if not verts:
            continue
        t_verts, bbox = _apply_mat(_mat_identity(), verts)
        pkey = "obj_%d_%s" % (idx, re.sub(r"[^a-zA-Z0-9_-]+", "_", name))
        parts.append({
            "id": pkey,
            "name": name,
            "printed": infer_printed(name),
            "color_hex": DEFAULT_PART_COLORS[(idx - 1) % len(DEFAULT_PART_COLORS)],
            "finish": "satin",
            "filament": "",
            "bbox": bbox,
            "hull_2d": _convex_hull_2d(t_verts),
            "center": [round((bbox[0] + bbox[3]) / 2.0, 3),
                       round((bbox[1] + bbox[4]) / 2.0, 3),
                       round((bbox[2] + bbox[5]) / 2.0, 3)],
            "vertex_count": len(t_verts) // 3,
            "triangle_count": len(t_verts) // 9,
            "indexed": False,
        })
        buffers[pkey] = struct.pack("<II", len(t_verts) // 3, 0) + t_verts.tobytes()
    if not parts:
        raise ValueError("no faces found in %s" % path)
    return _finalize_assembly(path, "obj", parts, buffers)


def _finalize_assembly(path, fmt, parts, buffers, extra=None):
    if parts:
        minx = min(p["bbox"][0] for p in parts)
        miny = min(p["bbox"][1] for p in parts)
        minz = min(p["bbox"][2] for p in parts)
        maxx = max(p["bbox"][3] for p in parts)
        maxy = max(p["bbox"][4] for p in parts)
        maxz = max(p["bbox"][5] for p in parts)
    else:
        minx, miny, minz, maxx, maxy, maxz = 0.0, 0.0, 0.0, 256.0, 256.0, 1.0
    bbox = [round(minx, 3), round(miny, 3), round(minz, 3),
            round(maxx, 3), round(maxy, 3), round(maxz, 3)]
    out = {
        "file": os.path.abspath(path),
        "format": fmt,
        "bbox": bbox,
        "center": [round((minx + maxx) / 2.0, 3), round((miny + maxy) / 2.0, 3), round((minz + maxz) / 2.0, 3)],
        "parts": parts,
        "buffers": buffers,
    }
    if extra:
        out.update(extra)
    return out


def load(path, plate_num=None):
    """Load an assembly (.3mf, .stl, directory of .stl, .obj, or .glb/.gltf).

    On multi-plate Bambu Studio .3mf files, pass `plate_num` (1-based) to load only that
    plate's objects normalized to [0..256, 0..256] build-plate coordinates.
    """
    ap = os.path.abspath(os.path.expanduser(path))
    if not os.path.exists(ap):
        raise FileNotFoundError(ap)
    if os.path.isdir(ap):
        return _load_stl_or_dir(ap)
    low = ap.lower()
    if low.endswith(".3mf"):
        return _load_3mf(ap, plate_num=plate_num)
    if low.endswith(".stl"):
        return _load_stl_or_dir(ap)
    if low.endswith(".obj"):
        return _load_obj(ap)
    if low.endswith((".glb", ".gltf")):
        return {"file": ap, "format": "gltf", "bbox": None, "center": [0, 0, 0], "parts": [], "buffers": {}}
    raise ValueError("unsupported assembly format: %s" % ap)


def export_recolored_3mf(src_3mf, palette, out_3mf):
    """Write a copy of a Bambu .3mf with updated filament_colour and per-part extruder assignments.

    `palette` maps part_id (from load(src_3mf)) -> {"hex": "#RRGGBB", ...}.
    """
    src_3mf = os.path.abspath(src_3mf)
    out_3mf = os.path.abspath(out_3mf)
    asm = load(src_3mf)
    if asm["format"] != "3mf":
        raise ValueError("export_recolored_3mf requires a .3mf source")

    # Collect unique chosen hex colors -> 1-based extruder slot index
    unique_hex = []
    part_slot = {}   # (object_id, part_id) -> 1-based extruder index
    for p in asm["parts"]:
        entry = palette.get(p["id"]) or {}
        hx = normalize_hex(entry.get("hex") or entry.get("color_hex") or p["color_hex"])
        if hx not in unique_hex:
            unique_hex.append(hx)
        part_slot[(str(p.get("object_id") or ""), str(p.get("part_id") or ""))] = unique_hex.index(hx) + 1

    with zipfile.ZipFile(src_3mf, "r") as zin, zipfile.ZipFile(out_3mf, "w", compression=zipfile.ZIP_DEFLATED) as zout:
        for info in zin.infolist():
            data = zin.read(info.filename)
            if info.filename == "Metadata/project_settings.config":
                try:
                    cfg = json.loads(data)
                    old_cols = cfg.get("filament_colour") or []
                    new_cols = list(unique_hex)
                    # Preserve remaining array length if existing config had more filaments
                    while len(new_cols) < len(old_cols):
                        new_cols.append(old_cols[len(new_cols)])
                    cfg["filament_colour"] = new_cols
                    data = json.dumps(cfg, indent=4).encode("utf-8")
                except ValueError:
                    pass
            elif info.filename == "Metadata/model_settings.config":
                try:
                    root = ET.fromstring(data)
                    for obj in root.findall("object"):
                        oid = str(obj.get("id") or "")
                        obj_slots = set()
                        for pt in obj.findall("part"):
                            pid = str(pt.get("id") or "")
                            sl = part_slot.get((oid, pid))
                            if sl is not None:
                                obj_slots.add(sl)
                                _set_xml_meta(pt, "extruder", str(sl))
                        if len(obj_slots) == 1:
                            _set_xml_meta(obj, "extruder", str(next(iter(obj_slots))))
                    data = ET.tostring(root, encoding="utf-8", xml_declaration=True)
                except ET.ParseError:
                    pass
            zout.writestr(info, data)
    return {"ok": True, "out_3mf": out_3mf, "filament_colours": unique_hex, "parts_updated": len(part_slot)}


def _set_xml_meta(elem, key, value):
    for m in elem.findall("metadata"):
        if m.get("key") == key:
            m.set("value", value)
            return
    m = ET.SubElement(elem, "metadata")
    m.set("key", key)
    m.set("value", value)


def write_assembly_3mf(parts, out_3mf, title="Assembled Model"):
    """Write a clean multi-part assembled-in-use .3mf for the Assembly Color Studio.

    `parts` is an iterable of dicts:
      {
        "name": str,
        "vertices": iterable of (x, y, z) floats,
        "triangles": iterable of (i0, i1, i2) ints,
        "color_hex": "#RRGGBB",
        "finish": optional ("matte"|"satin"|"gloss"|"silk"|"metal"|"tpu"|...),
      }
    """
    out_3mf = os.path.abspath(os.path.expanduser(out_3mf))
    os.makedirs(os.path.dirname(out_3mf) or ".", exist_ok=True)

    unique_fils = []   # list of (hex, finish)
    fil_map = {}

    def slot_for(hx, fin):
        hx = normalize_hex(hx)
        fin = fin or "satin"
        k = (hx, fin)
        if k not in fil_map:
            unique_fils.append(k)
            fil_map[k] = len(unique_fils)
        return fil_map[k]

    obj_xmls = []
    build_items = []
    ms_objs = []
    root_objs = []

    for idx, p in enumerate(parts, 1):
        name = str(p.get("name") or ("part_%d" % idx))
        verts = p["vertices"]
        tris = p["triangles"]
        if len(verts) == 0 or len(tris) == 0:
            continue
        ext = slot_for(p.get("color_hex") or DEFAULT_PART_COLORS[(idx - 1) % len(DEFAULT_PART_COLORS)],
                       p.get("finish"))
        v_lines = ['<vertex x="%.4f" y="%.4f" z="%.4f"/>' % (float(v[0]), float(v[1]), float(v[2])) for v in verts]
        t_lines = ['<triangle v1="%d" v2="%d" v3="%d"/>' % (int(t[0]), int(t[1]), int(t[2])) for t in tris]
        obj_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>\n'
            '<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">'
            '<resources><object id="%d" type="model"><mesh>'
            '<vertices>%s</vertices><triangles>%s</triangles>'
            '</mesh></object></resources></model>'
        ) % (idx, "".join(v_lines), "".join(t_lines))
        obj_xmls.append(("3D/Objects/object_%d.model" % idx, obj_xml))

        oid = 1000 + idx
        root_objs.append(
            '<object id="%d" type="model"><components>'
            '<component p:path="/3D/Objects/object_%d.model" objectid="%d" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>'
            '</components></object>' % (oid, idx, idx)
        )
        build_items.append('<item objectid="%d" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>' % oid)
        safe_name = name.replace("&", "&amp;").replace('"', "&quot;").replace("<", "&lt;")
        is_pr = infer_printed(name, p.get("printed"))
        pr_xml = "" if is_pr else '<metadata key="printed" value="false"/>'
        ms_objs.append(
            '<object id="%d"><metadata key="name" value="%s"/><metadata key="extruder" value="%d"/>%s'
            '<part id="%d" subtype="normal_part"><metadata key="name" value="%s"/>'
            '<metadata key="extruder" value="%d"/>%s</part></object>'
            % (oid, safe_name, ext, pr_xml, idx, safe_name, ext, pr_xml)
        )

    safe_title = str(title).replace("&", "&amp;").replace("<", "&lt;")
    root_model = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"'
        ' xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p">'
        '<metadata name="Title">%s</metadata>'
        '<resources>%s</resources><build>%s</build></model>'
    ) % (safe_title, "".join(root_objs), "".join(build_items))

    ms_xml = '<?xml version="1.0" encoding="UTF-8"?>\n<config>%s</config>' % "".join(ms_objs)
    finish_to_id = {
        "matte": "PLA Matte", "satin": "PLA Basic", "gloss": "PETG HF",
        "silk": "PLA Silk", "metal": "PLA Metal", "sparkle": "PLA Sparkle",
        "wood": "PLA Wood", "translucent": "PLA Translucent", "tpu": "TPU 95A",
    }
    cfg = {
        "filament_colour": [hx for hx, _ in unique_fils],
        "filament_type": ["TPU" if fin == "tpu" else ("PETG" if fin == "gloss" else "PLA") for _, fin in unique_fils],
        "filament_settings_id": [finish_to_id.get(fin, "PLA Basic") for _, fin in unique_fils],
    }
    content_types = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>'
        '</Types>'
    )
    rels = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Target="/3D/3dmodel.model" Id="rel-1"'
        ' Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>'
        '</Relationships>'
    )

    model_rels_items = [
        '<Relationship Target="/%s" Id="rel-%d" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>'
        % (path_in_zip, i)
        for i, (path_in_zip, _) in enumerate(obj_xmls, 1)
    ]
    model_rels = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">%s</Relationships>'
        % "".join(model_rels_items)
    )

    with zipfile.ZipFile(out_3mf, "w", compression=zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", content_types)
        z.writestr("_rels/.rels", rels)
        z.writestr("3D/3dmodel.model", root_model)
        z.writestr("3D/_rels/3dmodel.model.rels", model_rels)
        for path_in_zip, xml_str in obj_xmls:
            z.writestr(path_in_zip, xml_str)
        z.writestr("Metadata/model_settings.config", ms_xml)
        z.writestr("Metadata/project_settings.config", json.dumps(cfg, indent=2))
    return {"ok": True, "out_3mf": out_3mf, "parts": len(obj_xmls), "colors": len(unique_fils)}

