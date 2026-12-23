#!/usr/bin/env python3
"""MakerWorld model lookup, authenticated Bambu Cloud .3mf download, inspection, and plate remixing.

Uses the owner's own Bambu Cloud token (`cloud/bambu_cloud.py` -> `~/.config/bambu-printer/cloud-token.json`,
override with `BAMBU_CLOUD_TOKEN`) against `https://api.bambulab.com/v1/design-service/...` so downloads work
cleanly without browser scraping or Cloudflare issues. Standard library only; never prints tokens or account IDs.

  makerworld.py info URL_OR_ID
  makerworld.py download URL_OR_ID [--instance ID] [--out FILE | --dir DIR]
  makerworld.py parts FILE.3mf
  makerworld.py remix SRC.3mf --out OUT.3mf --pick ID[:EXT[@ROT]] ... [--plate-name NAME] [--bed smooth|textured|cool|supertack]
"""
import argparse
import copy
import html
import json
import math
import os
import re
import sys
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
import zipfile

try:
    from . import bambu_cloud, status_store
except ImportError:
    HERE = os.path.dirname(os.path.realpath(__file__))
    if HERE not in sys.path:
        sys.path.insert(0, HERE)
    import bambu_cloud  # noqa: E402
    import status_store  # noqa: E402

API_BASE = "https://api.bambulab.com/v1/design-service"
PUBLIC_DESIGN_API = "https://makerworld.com/api/v1/design-service/design/%s"
CLOUD_UA = "bambu_network_agent/01.09.05.01"
DEFAULT_DOWNLOAD_DIR = os.path.expanduser("~/.bam-agent/downloads")

NS_M = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
NS_P = "http://schemas.microsoft.com/3dmanufacturing/production/2015/06"
NS_RELS = "http://schemas.openxmlformats.org/package/2006/relationships"

BED_TYPE_ALIASES = {
    "smooth": "High Temp Plate",
    "high temp": "High Temp Plate",
    "high_temp": "High Temp Plate",
    "high temp plate": "High Temp Plate",
    "textured": "Textured PEI Plate",
    "textured pei": "Textured PEI Plate",
    "textured pei plate": "Textured PEI Plate",
    "cool": "Cool Plate",
    "cool plate": "Cool Plate",
    "supertack": "Supertack Plate",
    "supertack plate": "Supertack Plate",
    "engineering": "Engineering Plate",
    "engineering plate": "Engineering Plate",
}

P1S_BED_MM = 256.0
CUTTER_ZONE = (0.0, 0.0, 20.0, 30.0)
PRIME_TOWER_ZONE = (160.0, 195.0, 256.0, 256.0)


class MakerWorldError(Exception):
    def __init__(self, msg, exit_code=6):
        super().__init__(msg)
        self.exit_code = exit_code


def parse_model_id(url_or_id):
    """Extract numeric MakerWorld model ID from a URL or plain ID string."""
    s = str(url_or_id or "").strip()
    if re.fullmatch(r"\d{4,}", s):
        return s
    m = re.search(r"/models/(\d{4,})", s)
    if m:
        return m.group(1)
    m = re.search(r"(\d{4,})", s)
    if m:
        return m.group(1)
    raise MakerWorldError("could not find a numeric MakerWorld model ID in %r" % (url_or_id,), exit_code=64)


def _load_bearer_token(required=True):
    try:
        d = bambu_cloud.load_token()
    except OSError:
        if required:
            raise MakerWorldError(
                "Bambu Cloud token not found at %s; run `python3 cloud/bambu_cloud.py login` first"
                % status_store.token_file(),
                exit_code=4,
            )
        return None
    tok = d.get("access_token") or d.get("accessToken") or d.get("token")
    if not tok and required:
        raise MakerWorldError("Bambu Cloud token file is missing access_token", exit_code=4)
    return tok


def _get_json(url, token=None, timeout=25):
    headers = {"User-Agent": CLOUD_UA, "Accept": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    req = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            raise MakerWorldError(
                "MakerWorld/Bambu API returned HTTP %d (check Bambu Cloud login token)" % e.code,
                exit_code=4,
            )
        raise MakerWorldError("MakerWorld/Bambu API returned HTTP %d" % e.code, exit_code=6)
    except (urllib.error.URLError, OSError, ValueError) as e:
        raise MakerWorldError("MakerWorld/Bambu API request failed: %s" % e, exit_code=6)


def _strip_html(text):
    s = re.sub(r"<br\s*/?>", "\n", text or "")
    s = re.sub(r"</p>", "\n", s)
    s = re.sub(r"<[^>]+>", "", s)
    return re.sub(r"\n{3,}", "\n\n", html.unescape(s)).strip()


def fetch_design(url_or_id):
    """Fetch design metadata, published print profiles (instances), and plate summaries."""
    mid = parse_model_id(url_or_id)
    tok = _load_bearer_token(required=False)
    if tok:
        raw = _get_json("%s/design/%s" % (API_BASE, mid), token=tok)
    else:
        raw = _get_json(PUBLIC_DESIGN_API % mid, token=None)

    instances = []
    for ins in raw.get("instances") or []:
        fl = ins.get("instanceFilaments") or []
        mats = sorted({str(f.get("filamentType") or f.get("type") or "?") for f in fl})
        mi = (ins.get("extention") or {}).get("modelInfo") or {}
        plates = []
        for pl in mi.get("plates") or []:
            plates.append({
                "index": pl.get("index"),
                "name": pl.get("name") or "",
                "weight_g": pl.get("weight"),
                "prediction_s": pl.get("prediction"),
                "filaments": [
                    {"id": str(f.get("id") or ""), "type": f.get("type") or "", "color": f.get("color") or ""}
                    for f in (pl.get("filaments") or [])
                ],
            })
        instances.append({
            "id": ins.get("id"),
            "profile_id": ins.get("profileId"),
            "title": ins.get("title") or "",
            "weight_g": ins.get("weight"),
            "prediction_s": ins.get("prediction"),
            "materials": mats,
            "plate_count": len(plates),
            "plates": plates,
        })

    creator = (raw.get("designCreator") or {}).get("name") or ""
    return {
        "ok": True,
        "model_id": mid,
        "title": raw.get("title") or "",
        "creator": creator,
        "license": raw.get("license") or "",
        "summary": _strip_html(raw.get("summary") or "")[:2000],
        "instance_count": len(instances),
        "instances": instances,
    }


def _pick_instance(instances, instance_id=None):
    if not instances:
        raise MakerWorldError("no published print profiles (instances) found for this model", exit_code=4)
    if instance_id is not None:
        want = str(instance_id)
        for ins in instances:
            if str(ins.get("id")) == want or str(ins.get("profile_id")) == want:
                return ins
        raise MakerWorldError(
            "instance %s not found; available instance IDs: %s"
            % (want, ", ".join(str(i.get("id")) for i in instances)),
            exit_code=4,
        )
    for ins in instances:
        title = (ins.get("title") or "").lower()
        if "mini" in title:
            continue
        if any(k in title for k in ("p1s", "p1p", "x1", "a1", "256", "standard")):
            return ins
    return instances[0]


def download_3mf(url_or_id, instance_id=None, out_path=None, out_dir=None):
    """Download a MakerWorld print profile .3mf via the authenticated Bambu Cloud API."""
    tok = _load_bearer_token(required=True)
    design = fetch_design(url_or_id)
    mid = design["model_id"]
    picked = _pick_instance(design["instances"], instance_id=instance_id)
    iid = picked["id"]

    dl = _get_json("%s/instance/%s/f3mf?type=download" % (API_BASE, iid), token=tok)
    dl_url = dl.get("url") or (dl.get("data") or {}).get("url")
    if not dl_url:
        raise MakerWorldError("Bambu Cloud API did not return a download URL for instance %s" % iid, exit_code=6)

    if out_path:
        dest = os.path.abspath(os.path.expanduser(out_path))
        os.makedirs(os.path.dirname(dest) or ".", exist_ok=True)
    else:
        dest_dir = os.path.abspath(os.path.expanduser(out_dir or DEFAULT_DOWNLOAD_DIR))
        os.makedirs(dest_dir, exist_ok=True)
        dest = os.path.join(dest_dir, "mw_%s_%s.3mf" % (mid, iid))

    tmp = dest + ".part"
    total = 0
    try:
        req = urllib.request.Request(dl_url, headers={"User-Agent": CLOUD_UA})
        with urllib.request.urlopen(req, timeout=180) as resp, open(tmp, "wb") as fh:
            while True:
                chunk = resp.read(262144)
                if not chunk:
                    break
                fh.write(chunk)
                total += len(chunk)
        os.replace(tmp, dest)
    except (urllib.error.URLError, OSError) as e:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise MakerWorldError("failed downloading .3mf: %s" % e, exit_code=6)

    return {
        "ok": True,
        "model_id": mid,
        "title": design["title"],
        "instance_id": iid,
        "instance_title": picked["title"],
        "file": dest,
        "bytes": total,
        "plates": picked["plates"],
    }


# ------------------------------------------------------------------ 3MF inspection & remixing (stdlib only)
def _parse_matrix(tf_str):
    if not tf_str:
        return (1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0)
    vals = [float(x) for x in tf_str.split()]
    if len(vals) != 12:
        raise ValueError("invalid 3MF transform: %r" % (tf_str,))
    return tuple(vals)


def _mul_3x4(a, b):
    """Column-major 3MF 3x4 affine multiplication A @ B."""
    # M = [[m0, m3, m6, m9], [m1, m4, m7, m10], [m2, m5, m8, m11]]
    def mat(m):
        return (
            (m[0], m[3], m[6], m[9]),
            (m[1], m[4], m[7], m[10]),
            (m[2], m[5], m[8], m[11]),
        )
    A, B = mat(a), mat(b)
    r = [[0.0] * 4 for _ in range(3)]
    for i in range(3):
        for j in range(3):
            r[i][j] = A[i][0] * B[0][j] + A[i][1] * B[1][j] + A[i][2] * B[2][j]
        r[i][3] = A[i][0] * B[0][3] + A[i][1] * B[1][3] + A[i][2] * B[2][3] + A[i][3]
    return (r[0][0], r[1][0], r[2][0], r[0][1], r[1][1], r[2][1],
            r[0][2], r[1][2], r[2][2], r[0][3], r[1][3], r[2][3])


def _rot_z_3x4(deg):
    rad = math.radians(deg)
    c, s = math.cos(rad), math.sin(rad)
    return (c, s, 0.0, -s, c, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0)


def _apply_3x4(m, x, y, z):
    return (
        m[0] * x + m[3] * y + m[6] * z + m[9],
        m[1] * x + m[4] * y + m[7] * z + m[10],
        m[2] * x + m[5] * y + m[8] * z + m[11],
    )


_VERTEX_RE = re.compile(r'x="([^"]+)"\s+y="([^"]+)"\s+z="([^"]+)"')
_PAINT_RE = re.compile(r'paint_color="([^"]+)"')


def _mesh_vertices_and_paints(raw_text):
    verts = [(float(m.group(1)), float(m.group(2)), float(m.group(3))) for m in _VERTEX_RE.finditer(raw_text)]
    paints = sorted(set(_PAINT_RE.findall(raw_text)))
    return verts, paints


def _object_world_bbox(zin, model_cache, obj_el, item_tf):
    """Compute world bbox (minx, miny, minz, maxx, maxy, maxz) and paint_colors for a <resources>/<object>."""
    mnx = mny = mnz = float("inf")
    mxx = mxy = mxz = float("-inf")
    paints = set()

    comps = obj_el.findall(".//{%s}component" % NS_M)
    if comps:
        for c in comps:
            cpath = (c.attrib.get("{%s}path" % NS_P) or "").lstrip("/")
            if not cpath:
                continue
            if cpath not in model_cache:
                model_cache[cpath] = _mesh_vertices_and_paints(zin.read(cpath).decode("utf-8", "replace"))
            verts, ps = model_cache[cpath]
            paints.update(ps)
            M = _mul_3x4(item_tf, _parse_matrix(c.attrib.get("transform")))
            for vx, vy, vz in verts:
                wx, wy, wz = _apply_3x4(M, vx, vy, vz)
                if wx < mnx: mnx = wx
                if wy < mny: mny = wy
                if wz < mnz: mnz = wz
                if wx > mxx: mxx = wx
                if wy > mxy: mxy = wy
                if wz > mxz: mxz = wz
    else:
        for v in obj_el.findall(".//{%s}vertex" % NS_M):
            wx, wy, wz = _apply_3x4(item_tf, float(v.attrib["x"]), float(v.attrib["y"]), float(v.attrib["z"]))
            if wx < mnx: mnx = wx
            if wy < mny: mny = wy
            if wz < mnz: mnz = wz
            if wx > mxx: mxx = wx
            if wy > mxy: mxy = wy
            if wz > mxz: mxz = wz
        for t in obj_el.findall(".//{%s}triangle" % NS_M):
            pc = t.attrib.get("paint_color")
            if pc:
                paints.add(pc)

    if mnx == float("inf"):
        return (0.0, 0.0, 0.0, 0.0, 0.0, 0.0), sorted(paints)
    return (mnx, mny, mnz, mxx, mxy, mxz), sorted(paints)


def inspect_3mf(path):
    """List filaments, plates, and every object (ID, name, extruder, paint_color, size) in a .3mf."""
    src = os.path.abspath(os.path.expanduser(path))
    if not os.path.isfile(src):
        raise MakerWorldError("no such file: %s" % src, exit_code=64)

    with zipfile.ZipFile(src, "r") as zin:
        names = set(zin.namelist())
        cfg = json.loads(zin.read("Metadata/project_settings.config").decode("utf-8", "replace")) if "Metadata/project_settings.config" in names else {}
        ftypes = cfg.get("filament_type") or []
        fcols = cfg.get("filament_colour") or []
        fids = cfg.get("filament_settings_id") or []
        nfil = max(len(ftypes), len(fcols), len(fids))
        filaments = [
            {
                "slot": i + 1,
                "type": ftypes[i] if i < len(ftypes) else "",
                "colour": fcols[i] if i < len(fcols) else "",
                "preset": fids[i] if i < len(fids) else "",
            }
            for i in range(nfil)
        ]

        root_m = ET.fromstring(zin.read("3D/3dmodel.model"))
        obj_els = {o.attrib["id"]: o for o in root_m.findall(".//{%s}resources/{%s}object" % (NS_M, NS_M))}
        item_tfs = {}
        for it in root_m.findall(".//{%s}build/{%s}item" % (NS_M, NS_M)):
            item_tfs.setdefault(it.attrib["objectid"], _parse_matrix(it.attrib.get("transform")))

        model_cache = {}
        obj_geom = {}
        for oid, oel in obj_els.items():
            bb, paints = _object_world_bbox(zin, model_cache, oel, item_tfs.get(oid, _parse_matrix(None)))
            obj_geom[oid] = {
                "size_mm": [round(bb[3] - bb[0], 1), round(bb[4] - bb[1], 1), round(bb[5] - bb[2], 1)],
                "paint_colors": paints,
            }

        plates = []
        if "Metadata/model_settings.config" in names:
            ms_root = ET.fromstring(zin.read("Metadata/model_settings.config"))
            ms_objs = {}
            for o in ms_root.findall("object"):
                oid = o.attrib["id"]
                om = {e.attrib["key"]: e.attrib["value"] for e in o.findall("metadata") if "key" in e.attrib}
                parts = [
                    {
                        "id": p.attrib.get("id"),
                        "name": next((m.attrib["value"] for m in p.findall("metadata") if m.attrib.get("key") == "name"), ""),
                        "extruder": next((m.attrib["value"] for m in p.findall("metadata") if m.attrib.get("key") == "extruder"), None),
                    }
                    for p in o.findall("part")
                ]
                ms_objs[oid] = (om, parts)

            for pl in ms_root.findall("plate"):
                pm = {e.attrib["key"]: e.attrib["value"] for e in pl.findall("metadata") if "key" in e.attrib}
                pl_objs = []
                for mi in pl.findall("model_instance"):
                    mm = {e.attrib["key"]: e.attrib["value"] for e in mi.findall("metadata") if "key" in e.attrib}
                    oid = mm.get("object_id")
                    om, parts = ms_objs.get(oid, ({}, []))
                    geom = obj_geom.get(oid, {"size_mm": [0, 0, 0], "paint_colors": []})
                    rec = {
                        "object_id": oid,
                        "name": om.get("name") or (parts[0]["name"] if parts else ""),
                        "extruder": om.get("extruder"),
                        "size_mm": geom["size_mm"],
                        "paint_colors": geom["paint_colors"],
                    }
                    if om.get("support_type"):
                        rec["support_type"] = om["support_type"]
                    pl_objs.append(rec)
                plates.append({
                    "plate": int(pm.get("plater_id") or (len(plates) + 1)),
                    "name": pm.get("plater_name") or "",
                    "objects": pl_objs,
                })

    return {
        "ok": True,
        "file": src,
        "printer_model": cfg.get("printer_model") or "",
        "curr_bed_type": cfg.get("curr_bed_type") or "",
        "filaments": filaments,
        "plate_count": len(plates),
        "plates": plates,
    }


def parse_pick_spec(spec):
    """Parse `OBJECT_ID[:EXTRUDER[@ROT_DEG]]` into (object_id, extruder_or_None, rot_deg)."""
    s = str(spec or "").strip()
    m = re.fullmatch(r"(\d+)(?::(\d+))?(?:@(-?\d+(?:\.\d+)?))?", s)
    if not m:
        raise MakerWorldError(
            "invalid pick spec %r; expected OBJECT_ID[:EXTRUDER[@ROT_DEG]] (e.g. '8:1' or '34:1@90')" % (spec,),
            exit_code=64,
        )
    oid = m.group(1)
    ext = m.group(2)
    rot = float(m.group(3)) if m.group(3) is not None else 0.0
    return oid, ext, rot


def _rects_overlap(a, b):
    return not (a[2] <= b[0] or a[0] >= b[2] or a[3] <= b[1] or a[1] >= b[3])


def _pack_rectangles(items, gap=6.0, reserve_tower=False, bed=P1S_BED_MM, margin=12.0):
    """Deterministic collision-free 2D bottom-left packer avoiding the cutter zone (and optional prime tower).

    `items`: list of (key, width, depth). Returns {key: (cx, cy)}.
    """
    forbidden = [CUTTER_ZONE]
    if reserve_tower:
        forbidden.append(PRIME_TOWER_ZONE)

    ordered = sorted(items, key=lambda it: (-(it[1] * it[2]), -max(it[1], it[2])))
    step = 4.0

    def _try_pack(score_fn):
        placed = []  # (x0, y0, x1, y1)
        result = {}
        for key, w, d in ordered:
            best = None
            y = margin
            while y + d <= bed - margin + 1e-6:
                x = margin
                while x + w <= bed - margin + 1e-6:
                    cand = (x, y, x + w, y + d)
                    padded = (x - gap, y - gap, x + w + gap, y + d + gap)
                    if not any(_rects_overlap(cand, f) for f in forbidden) and not any(
                        _rects_overlap(padded, p) for p in placed
                    ):
                        sc = score_fn(x, y, w, d)
                        if best is None or sc < best[0]:
                            best = (sc, cand, (x + w / 2.0, y + d / 2.0))
                    x += step
                y += step
            if best is None:
                return None, None, key, w, d
            placed.append(best[1])
            result[key] = best[2]
        return placed, result, None, 0.0, 0.0

    placed, result, fail_key, fail_w, fail_d = _try_pack(lambda x, y, w, d: y * 1.5 + x)
    if result is None:
        placed, result, fail_key, fail_w, fail_d = _try_pack(lambda x, y, w, d: x * 1.5 + y)
    if result is None:
        raise MakerWorldError(
            "selected parts do not fit onto one %.0fx%.0f mm plate (failed placing %s %.1fx%.1f mm)"
            % (bed, bed, fail_key, fail_w, fail_d),
            exit_code=4,
        )

    # Gently recenter the packed cluster on the bed if the shifted group still clears margins & forbidden zones
    min_x = min(p[0] for p in placed)
    min_y = min(p[1] for p in placed)
    max_x = max(p[2] for p in placed)
    max_y = max(p[3] for p in placed)
    dx = (bed / 2.0) - (min_x + max_x) / 2.0
    dy = (bed / 2.0) - (min_y + max_y) / 2.0
    for scale in (1.0, 0.5):
        sdx, sdy = dx * scale, dy * scale
        shifted = [(p[0] + sdx, p[1] + sdy, p[2] + sdx, p[3] + sdy) for p in placed]
        if all(
            s[0] >= margin - 1e-6 and s[1] >= margin - 1e-6
            and s[2] <= bed - margin + 1e-6 and s[3] <= bed - margin + 1e-6
            and not any(_rects_overlap(s, f) for f in forbidden)
            for s in shifted
        ):
            result = {k: (cx + sdx, cy + sdy) for k, (cx, cy) in result.items()}
            break
    return result


def _resolve_bed_type(bed):
    if not bed:
        return None
    key = str(bed).strip().lower()
    return BED_TYPE_ALIASES.get(key, str(bed).strip())


def remix_plate(src_3mf, out_3mf, picks, plate_name="Custom Plate", bed_type=None, gap_mm=6.0):
    """Extract picked objects across plates, set extruders/rotations, auto-pack onto Plate 1, and write a clean .3mf."""
    src = os.path.abspath(os.path.expanduser(src_3mf))
    dst = os.path.abspath(os.path.expanduser(out_3mf))
    if not os.path.isfile(src):
        raise MakerWorldError("no such file: %s" % src, exit_code=64)
    if not picks:
        raise MakerWorldError("at least one --pick OBJECT_ID[:EXTRUDER[@ROT]] is required", exit_code=64)

    parsed_picks = [parse_pick_spec(p) if isinstance(p, str) else p for p in picks]

    ET.register_namespace("", NS_M)
    ET.register_namespace("p", NS_P)
    ET.register_namespace("BambuStudio", "http://schemas.bambulab.com/package/2021")

    with zipfile.ZipFile(src, "r") as zin:
        names = set(zin.namelist())
        root_m = ET.fromstring(zin.read("3D/3dmodel.model"))
        res = root_m.find("{%s}resources" % NS_M)
        bld = root_m.find("{%s}build" % NS_M)
        ms_root = ET.fromstring(zin.read("Metadata/model_settings.config"))

        orig_objs = {o.attrib["id"]: o for o in res.findall("{%s}object" % NS_M)}
        orig_items = {}
        for it in bld.findall("{%s}item" % NS_M):
            orig_items.setdefault(it.attrib["objectid"], it)
        orig_ms_objs = {o.attrib["id"]: o for o in ms_root.findall("object")}
        orig_insts = {}
        for pl in ms_root.findall("plate"):
            for mi in pl.findall("model_instance"):
                oid = next((m.attrib["value"] for m in mi.findall("metadata") if m.attrib.get("key") == "object_id"), None)
                if oid and oid not in orig_insts:
                    orig_insts[oid] = mi

        missing = [oid for oid, _, _ in parsed_picks if oid not in orig_objs or oid not in orig_items]
        if missing:
            raise MakerWorldError("object ID(s) not found in %s: %s" % (src, ", ".join(missing)), exit_code=4)

        next_id = max(int(k) for k in orig_objs if k.isdigit()) + 1
        seen_oids = set()
        resolved = []  # (new_oid, src_oid, new_ext, rot_deg)
        for src_oid, ext, rot in parsed_picks:
            if src_oid in seen_oids:
                new_oid = str(next_id)
                next_id += 1
            else:
                new_oid = src_oid
                seen_oids.add(src_oid)
            resolved.append((new_oid, src_oid, ext, rot))

        # Measure rotated local bboxes + collect referenced model paths and paint_colors
        model_cache = {}
        needed_model_paths = set()
        pack_inputs = []
        geom_info = {}
        extruders_used = set()
        has_paint = False

        for new_oid, src_oid, ext, rot in resolved:
            oel = orig_objs[src_oid]
            for c in oel.findall(".//{%s}component" % NS_M):
                cpath = (c.attrib.get("{%s}path" % NS_P) or "").lstrip("/")
                if cpath:
                    needed_model_paths.add(cpath)
            base_tf = _parse_matrix(orig_items[src_oid].attrib.get("transform"))
            R_only = (base_tf[0], base_tf[1], base_tf[2], base_tf[3], base_tf[4], base_tf[5],
                      base_tf[6], base_tf[7], base_tf[8], 0.0, 0.0, 0.0)
            rot_tf = _mul_3x4(_rot_z_3x4(rot), R_only) if rot else R_only
            bb, paints = _object_world_bbox(zin, model_cache, oel, rot_tf)
            w = max(0.1, bb[3] - bb[0])
            d = max(0.1, bb[4] - bb[1])
            h = max(0.1, bb[5] - bb[2])
            pack_inputs.append((new_oid, w, d))
            geom_info[new_oid] = (rot_tf, bb, paints, [round(w, 1), round(d, 1), round(h, 1)])
            if paints:
                has_paint = True
            ms_o = orig_ms_objs.get(src_oid)
            orig_ext = next((m.attrib["value"] for m in ms_o.findall("metadata") if m.attrib.get("key") == "extruder"), "1") if ms_o is not None else "1"
            extruders_used.add(str(ext or orig_ext))

        reserve_tower = has_paint or len(extruders_used) > 1
        centers = _pack_rectangles(pack_inputs, gap=gap_mm, reserve_tower=reserve_tower)

        # Rebuild 3D/3dmodel.model resources & build
        for o in list(res.findall("{%s}object" % NS_M)):
            res.remove(o)
        for it in list(bld.findall("{%s}item" % NS_M)):
            bld.remove(it)

        # Rebuild Metadata/model_settings.config
        for o in list(ms_root.findall("object")):
            ms_root.remove(o)
        for pl in list(ms_root.findall("plate")):
            ms_root.remove(pl)
        for asm in list(ms_root.findall("assemble")):
            ms_root.remove(asm)

        pl1 = ET.Element("plate")
        ET.SubElement(pl1, "metadata", {"key": "plater_id", "value": "1"})
        ET.SubElement(pl1, "metadata", {"key": "plater_name", "value": plate_name})
        ET.SubElement(pl1, "metadata", {"key": "locked", "value": "false"})

        summary_objs = []
        for idx, (new_oid, src_oid, ext, rot) in enumerate(resolved, 1):
            o_copy = copy.deepcopy(orig_objs[src_oid])
            o_copy.attrib["id"] = new_oid
            res.append(o_copy)

            rot_tf, bb, paints, size_mm = geom_info[new_oid]
            tx, ty = centers[new_oid]
            cx, cy = (bb[0] + bb[3]) / 2.0, (bb[1] + bb[4]) / 2.0
            final_tf = (rot_tf[0], rot_tf[1], rot_tf[2], rot_tf[3], rot_tf[4], rot_tf[5],
                        rot_tf[6], rot_tf[7], rot_tf[8], tx - cx, ty - cy, -bb[2])

            it_copy = copy.deepcopy(orig_items[src_oid])
            it_copy.attrib["objectid"] = new_oid
            it_copy.attrib["transform"] = " ".join("%.6g" % x for x in final_tf)
            bld.append(it_copy)

            ms_src = orig_ms_objs.get(src_oid)
            if ms_src is not None:
                ms_copy = copy.deepcopy(ms_src)
                ms_copy.attrib["id"] = new_oid
            else:
                ms_copy = ET.Element("object", {"id": new_oid})
            obj_name = next((m.attrib["value"] for m in ms_copy.findall("metadata") if m.attrib.get("key") == "name"),
                            "object_%s" % new_oid)
            final_ext = str(ext) if ext is not None else next(
                (m.attrib["value"] for m in ms_copy.findall("metadata") if m.attrib.get("key") == "extruder"), "1"
            )
            ext_el = next((m for m in ms_copy.findall("metadata") if m.attrib.get("key") == "extruder"), None)
            if ext_el is not None:
                ext_el.attrib["value"] = final_ext
            else:
                ET.SubElement(ms_copy, "metadata", {"key": "extruder", "value": final_ext})
            if ext is not None:
                for p in ms_copy.findall("part"):
                    for m in list(p.findall("metadata")):
                        if m.attrib.get("key") == "extruder":
                            p.remove(m)
            ms_root.append(ms_copy)

            mi = ET.SubElement(pl1, "model_instance")
            ET.SubElement(mi, "metadata", {"key": "object_id", "value": new_oid})
            ET.SubElement(mi, "metadata", {"key": "instance_id", "value": "0"})
            ET.SubElement(mi, "metadata", {"key": "identify_id", "value": str(5000 + idx)})

            summary_objs.append({
                "object_id": new_oid,
                "source_object_id": src_oid,
                "name": obj_name,
                "extruder": final_ext,
                "rot_deg": rot,
                "paint_colors": paints,
                "center_xy": [round(tx, 1), round(ty, 1)],
                "size_mm": size_mm,
            })

        ms_root.append(pl1)

        rels_lines = [
            ' <Relationship Target="/%s" Id="rel-%d" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>'
            % (pth, i)
            for i, pth in enumerate(sorted(needed_model_paths), 1)
        ]
        rels_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>\n'
            '<Relationships xmlns="%s">\n%s\n</Relationships>\n' % (NS_RELS, "\n".join(rels_lines))
        ).encode("utf-8")

        cfg = json.loads(zin.read("Metadata/project_settings.config").decode("utf-8", "replace")) if "Metadata/project_settings.config" in names else {}
        resolved_bed = _resolve_bed_type(bed_type)
        if resolved_bed:
            cfg["curr_bed_type"] = resolved_bed
            if resolved_bed == "High Temp Plate":
                ftypes = cfg.get("filament_type") or []
                for tk in ("hot_plate_temp", "hot_plate_temp_initial_layer"):
                    if isinstance(cfg.get(tk), list) and len(cfg[tk]) == len(ftypes):
                        cfg[tk] = ["65" if t == "PLA" else v for t, v in zip(ftypes, cfg[tk])]
        if "wipe_tower_x" in cfg and isinstance(cfg["wipe_tower_x"], list):
            cfg["wipe_tower_x"] = ["165"]
        if "wipe_tower_y" in cfg and isinstance(cfg["wipe_tower_y"], list):
            cfg["wipe_tower_y"] = ["216.972"]

        os.makedirs(os.path.dirname(dst) or ".", exist_ok=True)
        tmp = dst + ".tmp"
        with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zout:
            for item in zin.infolist():
                fn = item.filename
                if fn.startswith("3D/Objects/") and fn not in needed_model_paths:
                    continue
                if fn.startswith(("Metadata/plate_", "Metadata/top_", "Metadata/pick_")):
                    continue
                if fn in ("Metadata/slice_info.config", "Metadata/filament_sequence.json", "Metadata/layer_config_ranges.xml"):
                    continue
                if fn == "3D/3dmodel.model":
                    zout.writestr(fn, ET.tostring(root_m, encoding="utf-8", xml_declaration=True))
                elif fn == "3D/_rels/3dmodel.model.rels":
                    zout.writestr(fn, rels_xml)
                elif fn == "Metadata/model_settings.config":
                    zout.writestr(fn, ET.tostring(ms_root, encoding="utf-8", xml_declaration=True))
                elif fn == "Metadata/project_settings.config":
                    zout.writestr(fn, json.dumps(cfg, indent=4))
                else:
                    zout.writestr(fn, zin.read(fn))
        os.replace(tmp, dst)

    return {
        "ok": True,
        "file": dst,
        "plate_name": plate_name,
        "bed_type": cfg.get("curr_bed_type") or "",
        "object_count": len(summary_objs),
        "filaments_used": sorted(extruders_used),
        "prime_tower_reserved": reserve_tower,
        "objects": summary_objs,
    }


def main(argv=None):
    ap = argparse.ArgumentParser(description="MakerWorld model lookup, download, inspection, and plate remixing")
    sub = ap.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("info", help="show model metadata, print profiles, and plate breakdown")
    s.add_argument("model", help="MakerWorld URL or numeric model ID")

    s = sub.add_parser("download", help="download a profile .3mf via your Bambu Cloud token")
    s.add_argument("model", help="MakerWorld URL or numeric model ID")
    s.add_argument("--instance", help="profile instance ID (defaults to best P1/X1/A1 profile)")
    s.add_argument("--out", help="destination .3mf file path")
    s.add_argument("--dir", help="destination directory (default ~/.bam-agent/downloads)")

    s = sub.add_parser("parts", help="list plates, object IDs, names, extruders, paint colors, and filaments")
    s.add_argument("file", help="path to .3mf file")

    s = sub.add_parser("remix", help="cherry-pick objects across plates, set extruders, and pack onto Plate 1")
    s.add_argument("file", help="source .3mf file")
    s.add_argument("--out", required=True, help="output .3mf file path")
    s.add_argument("--pick", action="append", required=True,
                   help="object pick ID[:EXTRUDER[@ROT_DEG]] (repeatable; duplicate IDs clone cleanly)")
    s.add_argument("--plate-name", default="Custom Plate")
    s.add_argument("--bed", help="bed type override: smooth, textured, cool, supertack")
    s.add_argument("--gap", type=float, default=6.0, help="minimum part spacing in mm (default 6)")

    a = ap.parse_args(argv)
    try:
        if a.cmd == "info":
            res = fetch_design(a.model)
        elif a.cmd == "download":
            res = download_3mf(a.model, instance_id=a.instance, out_path=a.out, out_dir=a.dir)
        elif a.cmd == "parts":
            res = inspect_3mf(a.file)
        elif a.cmd == "remix":
            res = remix_plate(a.file, a.out, a.pick, plate_name=a.plate_name, bed_type=a.bed, gap_mm=a.gap)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0
    except MakerWorldError as e:
        print(json.dumps({"ok": False, "error": str(e), "exit_code": e.exit_code}))
        return e.exit_code


if __name__ == "__main__":
    sys.exit(main())
