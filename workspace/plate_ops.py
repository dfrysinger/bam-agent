"""Non-destructive working-copy .3mf plate editing, cloning, consolidation & undo stack.

Invariant I1: The user's original source .3mf file is NEVER overwritten in place.
Every mutation operates on an atomic working copy (`working.3mf.tmp` -> `os.replace`
-> `working.3mf`) inside a dedicated session work directory, retaining a bounded
undo/redo snapshot history.
"""
import atexit
import base64
import copy
import gzip
import hashlib
import json
import math
import os
import re
import shutil
import sys
import threading
import time
import uuid
import weakref
import xml.etree.ElementTree as ET
import zipfile

from workspace import assembly, layout

MAX_ZIP_ENTRIES = 2000
MAX_ZIP_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024  # 1 GB (high-poly MakerWorld 3MF XML meshes easily reach 300-600 MB)
MAX_ZIP_ENTRY_RATIO = 120.0
ZIP_RATIO_CHECK_MIN_BYTES = 50 * 1024 * 1024
MAX_UNDO_DEPTH = 20
PLATE_STRIDE_MM = 307.2  # 256 mm bed * 1.2 Bambu Studio plate spacing

# Keys MUST match Bambu Studio's exact internal C++ BedType enum serialization strings
# ("Textured PEI Plate", "High Temp Plate", "Supertack Plate", "Engineering Plate").
# Using UI display labels like "Smooth PEI Plate / High Temp Plate" causes Bambu Studio CLI
# to silently fall back to "Cool Plate" (35 C bed)!
BED_TYPES = {
    "Textured PEI Plate": {"label": "Textured PEI", "default_temp_c": 55, "asset": "plate-textured-pei.png"},
    "High Temp Plate": {"label": "Smooth PEI", "default_temp_c": 55, "asset": "plate-smooth-pei.png"},
    "Supertack Plate": {"label": "SuperTack", "default_temp_c": 45, "asset": "plate-supertack.png"},
    "Engineering Plate": {"label": "Engineering", "default_temp_c": 100, "asset": "plate-engineering.png"},
}

NS_CORE = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
NS_PROD = "http://schemas.microsoft.com/3dmanufacturing/production/2015/06"
ET.register_namespace("", NS_CORE)
ET.register_namespace("p", NS_PROD)


class Unsafe3MFError(ValueError):
    """Raised when an untrusted .3mf fails zip-slip, symlink, or size bounds."""


def validate_3mf_zip(path):
    """Validate an untrusted .3mf ZIP archive before reading or copying (fail-closed)."""
    ap = os.path.abspath(os.path.expanduser(path))
    if not os.path.isfile(ap):
        raise Unsafe3MFError("file not found: %s" % path)
    if not zipfile.is_zipfile(ap):
        raise Unsafe3MFError("not a valid .3mf ZIP archive")
    with zipfile.ZipFile(ap, "r") as z:
        infos = z.infolist()
        if len(infos) > MAX_ZIP_ENTRIES:
            raise Unsafe3MFError("archive exceeds max entry count (%d)" % MAX_ZIP_ENTRIES)
        total_bytes = 0
        for info in infos:
            fn = info.filename
            norm = os.path.normpath(fn).replace("\\", "/")
            if fn.startswith("/") or fn.startswith("\\") or norm.startswith("..") or "/../" in ("/" + norm + "/"):
                raise Unsafe3MFError("unsafe archive path traversal: %s" % fn)
            # Reject Unix symlinks inside ZIP (S_IFLNK = 0o120000 in upper 16 bits of external_attr)
            mode = (info.external_attr >> 16) & 0o170000
            if mode == 0o120000:
                raise Unsafe3MFError("symlinks forbidden in archive: %s" % fn)
            total_bytes += info.file_size
            if total_bytes > MAX_ZIP_UNCOMPRESSED_BYTES:
                raise Unsafe3MFError("archive exceeds max uncompressed size (1 GB)")
            if info.file_size >= ZIP_RATIO_CHECK_MIN_BYTES:
                comp = max(1, int(info.compress_size or 0))
                if (info.file_size / comp) > MAX_ZIP_ENTRY_RATIO:
                    raise Unsafe3MFError("suspicious zip compression ratio in entry: %s" % fn)
        if "3D/3dmodel.model" not in set(z.namelist()):
            raise Unsafe3MFError("missing 3D/3dmodel.model")
    return True


def _format_3mf_transform(m):
    """Convert 4x4 column-vector matrix list[16] to 3MF 12-float row-vector transform string."""
    # _parse_3mf_transform maps row-vector [m00 m01 m02 m10 m11 m12 m20 m21 m22 m30 m31 m32]
    # to column-vector [m00, m10, m20, m30, m01, m11, m21, m31, m02, m12, m22, m32, 0,0,0,1]
    vals = [
        m[0], m[4], m[8],
        m[1], m[5], m[9],
        m[2], m[6], m[10],
        m[3], m[7], m[11],
    ]
    return " ".join("%.6g" % (0.0 if abs(v) < 1e-9 else v) for v in vals)


def _mat_translate(dx, dy, dz=0.0):
    return [
        1.0, 0.0, 0.0, float(dx),
        0.0, 1.0, 0.0, float(dy),
        0.0, 0.0, 1.0, float(dz),
        0.0, 0.0, 0.0, 1.0,
    ]


def _mat_rot_z(deg):
    r = math.radians(float(deg))
    c, s = math.cos(r), math.sin(r)
    return [
        c, -s, 0.0, 0.0,
        s,  c, 0.0, 0.0,
        0.0, 0.0, 1.0, 0.0,
        0.0, 0.0, 0.0, 1.0,
    ]


def _mat_scale(sx, sy, sz):
    return [
        float(sx), 0.0, 0.0, 0.0,
        0.0, float(sy), 0.0, 0.0,
        0.0, 0.0, float(sz), 0.0,
        0.0, 0.0, 0.0, 1.0,
    ]


def _plate_grid_origin(plate_num):
    """Bambu Studio multi-plate grid origin (plate 1 at (0,0), plate 2 at (307.2, 0), etc.)."""
    idx = max(0, int(plate_num) - 1)
    col = idx % 3
    row = idx // 3
    return (col * PLATE_STRIDE_MM, row * PLATE_STRIDE_MM)


def _resolve_plate_origin(plate_num, plate_el, plate_items, ms_objs=None, persist=False):
    """Return the stable (po_x, po_y) world origin for `plate_num`.

    Plate 1 is ALWAYS anchored at (0.0, 0.0) so dragging a part off the bed never triggers a
    spurious ±307.2 mm grid-cell jump. Higher plates honor persisted `bam_origin_x`/`bam_origin_y`
    or infer their Bambu Studio cell once from non-parked items and optionally persist it.
    """
    if plate_el is not None:
        ox_s = _get_meta(plate_el, "bam_origin_x")
        oy_s = _get_meta(plate_el, "bam_origin_y")
        if ox_s is not None and oy_s is not None:
            try:
                return (float(ox_s), float(oy_s))
            except ValueError:
                pass
    if int(plate_num) == 1:
        return (0.0, 0.0)
    if plate_items:
        active = plate_items
        if ms_objs:
            non_parked = [
                it for it in plate_items
                if (_get_meta(ms_objs.get(str(it.get("objectid") or "")), "bam_parked") or "").lower() != "true"
            ]
            if non_parked:
                active = non_parked
        xs = [assembly._parse_3mf_transform(it.get("transform"))[3] for it in active]
        ys = [assembly._parse_3mf_transform(it.get("transform"))[7] for it in active]
        col = round(((sum(xs) / len(xs)) - 128.0) / PLATE_STRIDE_MM)
        row = round(((sum(ys) / len(ys)) - 128.0) / PLATE_STRIDE_MM)
        ox, oy = (col * PLATE_STRIDE_MM, row * PLATE_STRIDE_MM)
    else:
        ox, oy = _plate_grid_origin(plate_num)
    if persist and plate_el is not None:
        _set_meta(plate_el, "bam_origin_x", "%.3f" % ox)
        _set_meta(plate_el, "bam_origin_y", "%.3f" % oy)
    return (ox, oy)


def _ensure_model_settings_xml(raw_bytes, build_items):
    """Parse Metadata/model_settings.config or synthesize a valid <config> root."""
    if raw_bytes:
        try:
            root = ET.fromstring(raw_bytes)
        except ET.ParseError:
            root = ET.Element("config")
    else:
        root = ET.Element("config")
    # Ensure at least one <plate> exists
    if not root.findall("plate"):
        pl = ET.SubElement(root, "plate")
        _set_meta(pl, "plater_id", "1")
        _set_meta(pl, "plater_name", "Plate 1")
        for it in build_items:
            mi = ET.SubElement(pl, "model_instance")
            _set_meta(mi, "object_id", str(it.get("objectid")))
            _set_meta(mi, "instance_id", "0")
    return root


def _set_meta(elem, key, value):
    for m in elem.findall("metadata"):
        if m.get("key") == key:
            m.set("value", str(value))
            return
    m = ET.SubElement(elem, "metadata")
    m.set("key", str(key))
    m.set("value", str(value))


def _get_meta(elem, key, default=None):
    for m in elem.findall("metadata"):
        if m.get("key") == key:
            return m.get("value")
    return default


def _del_meta(elem, key):
    for m in list(elem.findall("metadata")):
        if m.get("key") == key:
            elem.remove(m)


def _strip_plate_gcode(names_to_drop, plate_nums):
    for pn in plate_nums:
        names_to_drop.add("Metadata/plate_%d.gcode" % int(pn))
        names_to_drop.add("Metadata/plate_%d.gcode.md5" % int(pn))
        names_to_drop.add("Metadata/plate_%d.json" % int(pn))
        names_to_drop.add("Metadata/plate_%d.png" % int(pn))


def _hex_to_rgb(hex_s, default=(120, 136, 162)):
    s = str(hex_s or "").strip().lstrip("#")
    if len(s) >= 6:
        try:
            return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))
        except ValueError:
            pass
    return default


_EMPTY_PLATE_THUMB_CACHE = {}


def render_empty_plate_thumb_png(size=160):
    """Render a crisp isometric 3D empty build-plate PNG matching the zoomed-in 3D object style."""
    cached = _EMPTY_PLATE_THUMB_CACHE.get(size)
    if cached is not None:
        return cached
    try:
        from PIL import Image, ImageDraw
        import io
    except ImportError:
        return None

    ss = size * 2
    img = Image.new("RGBA", (ss, ss), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    # Isometric projection matching the 3D object thumbnails (azimuth -38 deg, elevation 32 deg)
    az = math.radians(-38.0)
    el = math.radians(32.0)
    ca, sa = math.cos(az), math.sin(az)
    ce, se = math.cos(el), math.sin(el)
    rx, ry, rz = -sa, ca, 0.0
    ux, uy, uz = -ca * se, -sa * se, ce

    def proj(x, y, z):
        return (x * rx + y * ry + z * rz, x * ux + y * uy + z * uz)

    # Normalized plate [-1..1] x [-1..1], thickness 0.09
    corners = [proj(x, y, z) for x in (-1.0, 1.0) for y in (-1.0, 1.0) for z in (-0.09, 0.0)]
    min_u = min(p[0] for p in corners)
    max_u = max(p[0] for p in corners)
    min_v = min(p[1] for p in corners)
    max_v = max(p[1] for p in corners)
    span = max(max_u - min_u, max_v - min_v, 1e-3)
    scale = (ss * 0.78) / span
    cu = (min_u + max_u) * 0.5
    cv = (min_v + max_v) * 0.5

    def to_px(x, y, z=0.0):
        u, v = proj(x, y, z)
        return (ss * 0.5 + (u - cu) * scale, ss * 0.52 - (v - cv) * scale)

    # Visible front/side slab thickness edges (z=0 down to z=-0.09)
    # Front-left edge (y=-1) & Front-right edge (x=+1) are camera-facing for az=-38 deg
    e_front = [to_px(-1, -1, 0), to_px(1, -1, 0), to_px(1, -1, -0.09), to_px(-1, -1, -0.09)]
    e_right = [to_px(1, -1, 0), to_px(1, 1, 0), to_px(1, 1, -0.09), to_px(1, -1, -0.09)]
    draw.polygon(e_front, fill=(42, 50, 65, 255))
    draw.polygon(e_right, fill=(30, 36, 48, 255))

    # Top textured dark build-plate surface
    top_pts = [to_px(-1, -1, 0), to_px(1, -1, 0), to_px(1, 1, 0), to_px(-1, 1, 0)]
    draw.polygon(top_pts, fill=(38, 45, 58, 255))

    # Subtle 4x4 isometric grid lines on top face
    for i in range(1, 4):
        t = -1.0 + (2.0 * i / 4.0)
        draw.line([to_px(t, -1, 0), to_px(t, 1, 0)], fill=(54, 64, 82, 255), width=2)
        draw.line([to_px(-1, t, 0), to_px(1, t, 0)], fill=(54, 64, 82, 255), width=2)

    # Subtle front tab handle & crisp rim highlight
    tab_pts = [to_px(-0.28, -1.0, 0), to_px(0.28, -1.0, 0), to_px(0.22, -1.12, 0), to_px(-0.22, -1.12, 0)]
    draw.polygon(tab_pts, fill=(56, 66, 84, 255), outline=(88, 102, 128, 255))
    draw.line(top_pts + [top_pts[0]], fill=(84, 98, 122, 255), width=3)

    # Crisp subtle center crosshair hinting "empty plate"
    cx0, cy0 = to_px(-0.22, 0, 0)
    cx1, cy1 = to_px(0.22, 0, 0)
    dx0, dy0 = to_px(0, -0.22, 0)
    dx1, dy1 = to_px(0, 0.22, 0)
    draw.line([(cx0, cy0), (cx1, cy1)], fill=(78, 92, 118, 255), width=3)
    draw.line([(dx0, dy0), (dx1, dy1)], fill=(78, 92, 118, 255), width=3)

    out = img.resize((size, size), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    out.save(buf, format="PNG", optimize=True)
    png = buf.getvalue()
    _EMPTY_PLATE_THUMB_CACHE[size] = png
    return png


def _render_plate_thumb_png(objs, bed_mm=layout.DEFAULT_BED_MM, size=160):
    """Render a zoomed-in isometric 3D shaded PNG thumbnail matching Bambu Studio's 3D style.

    Renders a clean isometric empty build plate when no visible objects exist.
    """
    try:
        from PIL import Image, ImageDraw
        import io
    except ImportError:
        return None

    # Gather 3D triangles (or fallback extruded bbox/2D triangles) across all visible objects
    raw_tris = []  # (p0, p1, p2, base_rgb)
    for obj in (objs or ()):
        if obj.get("hidden"):
            continue
        subparts = obj.get("subparts") or [{
            "triangles_3d": obj.get("triangles_3d") or [],
            "triangles_2d": obj.get("triangles_2d") or [],
            "color_hex": obj.get("color_hex"),
        }]
        bb = obj.get("bbox") or [0, 0, 0, 20, 20, 10]
        z_hi = max(1.0, float(bb[5]) if len(bb) >= 6 else 10.0)
        z_lo = float(bb[2]) if len(bb) >= 6 else 0.0
        for sp in subparts:
            col = _hex_to_rgb(sp.get("color_hex") or obj.get("color_hex"))
            t3 = sp.get("triangles_3d")
            if t3:
                for tri in t3:
                    if len(tri) == 3:
                        raw_tris.append((tri[0], tri[1], tri[2], col))
            else:
                for tri in (sp.get("triangles_2d") or ()):
                    if len(tri) == 3:
                        raw_tris.append((
                            (tri[0][0], tri[0][1], z_hi),
                            (tri[1][0], tri[1][1], z_hi),
                            (tri[2][0], tri[2][1], z_hi),
                            col,
                        ))
                        raw_tris.append((
                            (tri[0][0], tri[0][1], z_lo),
                            (tri[1][0], tri[1][1], z_lo),
                            (tri[2][0], tri[2][1], z_lo),
                            col,
                        ))

    if not raw_tris:
        return render_empty_plate_thumb_png(size=size)

    # Isometric 3/4 view matching Bambu Studio's plate thumbnails (azimuth -38 deg, elevation 46 deg)
    az = math.radians(-38.0)
    el = math.radians(46.0)
    ca, sa = math.cos(az), math.sin(az)
    ce, se = math.cos(el), math.sin(el)
    # Camera basis: R (screen right), U (screen up), V (toward camera)
    rx, ry, rz = -sa, ca, 0.0
    ux, uy, uz = -ca * se, -sa * se, ce
    vx, vy, vz = ca * ce, sa * ce, se

    # 3-point studio directional lights (normalized)
    l1x, l1y, l1z = -0.45, -0.42, 0.79   # Key: upper front-left
    l2x, l2y, l2z = 0.64, 0.28, 0.71     # Fill: upper right

    projected = []
    min_u = min_v = float("inf")
    max_u = max_v = float("-inf")

    for p0, p1, p2, col in raw_tris:
        x0, y0, z0 = p0[0], p0[1], p0[2]
        x1, y1, z1 = p1[0], p1[1], p1[2]
        x2, y2, z2 = p2[0], p2[1], p2[2]

        # Compute face normal & back-face cull FIRST (cuts draw list in half & hides underside faces!)
        ax, ay, az_ = x1 - x0, y1 - y0, z1 - z0
        bx, by, bz = x2 - x0, y2 - y0, z2 - z0
        nx = ay * bz - az_ * by
        ny = az_ * bx - ax * bz
        nz = ax * by - ay * bx
        nlen = math.sqrt(nx * nx + ny * ny + nz * nz)
        if nlen < 1e-8:
            continue
        inv_n = 1.0 / nlen
        nx *= inv_n
        ny *= inv_n
        nz *= inv_n
        ndv = nx * vx + ny * vy + nz * vz
        if ndv <= 0.0:
            continue

        # Project vertices to (u, v)
        u0 = x0 * rx + y0 * ry + z0 * rz
        v0 = x0 * ux + y0 * uy + z0 * uz
        u1 = x1 * rx + y1 * ry + z1 * rz
        v1 = x1 * ux + y1 * uy + z1 * uz
        u2 = x2 * rx + y2 * ry + z2 * rz
        v2 = x2 * ux + y2 * uy + z2 * uz

        if u0 < min_u: min_u = u0
        if u1 < min_u: min_u = u1
        if u2 < min_u: min_u = u2
        if u0 > max_u: max_u = u0
        if u1 > max_u: max_u = u1
        if u2 > max_u: max_u = u2
        if v0 < min_v: min_v = v0
        if v1 < min_v: min_v = v1
        if v2 < min_v: min_v = v2
        if v0 > max_v: max_v = v0
        if v1 > max_v: max_v = v1
        if v2 > max_v: max_v = v2

        k_dot = max(0.0, nx * l1x + ny * l1y + nz * l1z)
        f_dot = max(0.0, nx * l2x + ny * l2y + nz * l2z)
        top_lift = max(0.0, nz) * 0.14
        rim = (1.0 - min(1.0, ndv)) * 0.18
        shade = 0.34 + 0.52 * k_dot + 0.22 * f_dot + top_lift

        # Subtle lift on very dark charcoal/black filaments so 3D form pops cleanly on dark cards
        r0, g0, b0 = col
        luma = 0.299 * r0 + 0.587 * g0 + 0.114 * b0
        dark_lift = max(0.0, (55.0 - luma) / 55.0) * 28.0
        spec = rim * (34.0 + dark_lift * 0.9)
        rr = min(255, int(r0 * shade + dark_lift * (0.45 + 0.55 * k_dot) + spec))
        gg = min(255, int(g0 * shade + dark_lift * (0.48 + 0.55 * k_dot) + spec))
        bb_c = min(255, int(b0 * shade + dark_lift * (0.55 + 0.55 * k_dot) + spec))

        # Depth along camera view vector (uniform gentle Z lift keeps top layers above buried sub-meshes
        # while preserving vertical walls/pegs rising above flat decks!)
        avg_z = (z0 + z1 + z2) * 0.3333333
        depth = ((x0 + x1 + x2) * vx + (y0 + y1 + y2) * vy + (z0 + z1 + z2) * vz) * 0.3333333 + avg_z * 6.0
        projected.append((depth, u0, v0, u1, v1, u2, v2, (rr, gg, bb_c)))

    if not projected or max_u <= min_u or max_v <= min_v:
        return render_empty_plate_thumb_png(size=size)

    # Painter's sort back-to-front (smaller dot(C, V) = farther from camera)
    projected.sort(key=lambda t: t[0])

    ss = size * 2
    img = Image.new("RGBA", (ss, ss), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    span = max(max_u - min_u, max_v - min_v, 1e-3)
    scale = (ss * 0.80) / span
    cu = (min_u + max_u) * 0.5
    cv = (min_v + max_v) * 0.5
    half = ss * 0.5

    for _, u0, v0, u1, v1, u2, v2, fill_rgb in projected:
        pts = (
            (half + (u0 - cu) * scale, half - (v0 - cv) * scale),
            (half + (u1 - cu) * scale, half - (v1 - cv) * scale),
            (half + (u2 - cu) * scale, half - (v2 - cv) * scale),
        )
        draw.polygon(pts, fill=(fill_rgb[0], fill_rgb[1], fill_rgb[2], 255))

    out = img.resize((size, size), Image.Resampling.LANCZOS)
    from PIL.PngImagePlugin import PngInfo
    pnginfo = PngInfo()
    pnginfo.add_text("bam_thumb_style", "iso3d_v2")
    buf = io.BytesIO()
    out.save(buf, format="PNG", optimize=True, pnginfo=pnginfo)
    return buf.getvalue()


def render_plate_thumb_from_file(path, plate_num=1, size=160):
    """Render a zoomed-in isometric 3D PNG thumbnail directly from a .3mf/.stl/.obj file."""
    ap = os.path.abspath(os.path.expanduser(path))
    if ap.lower().endswith(".3mf"):
        objs = _read_3mf_parts_for_layout(ap, plate_num)
        return _render_plate_thumb_png(objs, size=size)
    asm = assembly.load(ap, plate_num=plate_num)
    parts = asm.get("parts") or []
    buffers = asm.get("buffers") or {}
    objs = []
    import struct, array
    for p in parts:
        buf = buffers.get(p["id"])
        t3 = []
        if buf and len(buf) >= 8:
            nv, ni = struct.unpack_from("<II", buf, 0)
            v_end = 8 + nv * 12
            if len(buf) >= v_end:
                verts = array.array("f")
                verts.frombytes(buf[8:v_end])
                if ni > 0 and len(buf) >= v_end + ni * 4:
                    idxs = array.array("I")
                    idxs.frombytes(buf[v_end:v_end + ni * 4])
                    step = max(1, (ni // 3) // 1800)
                    for ti in range(0, ni - 2, 3 * step):
                        i0, i1, i2 = idxs[ti], idxs[ti + 1], idxs[ti + 2]
                        if i0 < nv and i1 < nv and i2 < nv:
                            t3.append([
                                (verts[i0 * 3], verts[i0 * 3 + 1], verts[i0 * 3 + 2]),
                                (verts[i1 * 3], verts[i1 * 3 + 1], verts[i1 * 3 + 2]),
                                (verts[i2 * 3], verts[i2 * 3 + 1], verts[i2 * 3 + 2]),
                            ])
                else:
                    nt = nv // 3
                    step = max(1, nt // 1800)
                    for ti in range(0, nt, step):
                        b = ti * 9
                        t3.append([
                            (verts[b], verts[b + 1], verts[b + 2]),
                            (verts[b + 3], verts[b + 4], verts[b + 5]),
                            (verts[b + 6], verts[b + 7], verts[b + 8]),
                        ])
        objs.append({
            "hidden": bool(p.get("hidden")),
            "bbox": p.get("bbox"),
            "color_hex": p.get("color_hex"),
            "subparts": [{"triangles_3d": t3, "color_hex": p.get("color_hex")}],
        })
    return _render_plate_thumb_png(objs, size=size)


def _transform_obj_2d_for_thumb(obj, x_mm, y_mm, rot_z_deg=0.0):
    """Rotate & translate an object's 3D/2D subparts in memory for instant thumbnail rendering."""
    cx, cy = float(obj["center"][0]), float(obj["center"][1])
    tx, ty = float(x_mm), float(y_mm)
    rad = math.radians(float(rot_z_deg or 0.0))
    c, s = math.cos(rad), math.sin(rad)

    def _xform_tris_2d(tris):
        out = []
        for tri in (tris or ()):
            if len(tri) == 3:
                pts = []
                for px, py in tri:
                    dx, dy = px - cx, py - cy
                    pts.append((dx * c - dy * s + tx, dx * s + dy * c + ty))
                out.append(pts)
        return out

    def _xform_tris_3d(tris):
        out = []
        for tri in (tris or ()):
            if len(tri) == 3:
                pts = []
                for px, py, pz in tri:
                    dx, dy = px - cx, py - cy
                    pts.append((dx * c - dy * s + tx, dx * s + dy * c + ty, pz))
                out.append(pts)
        return out

    sps = obj.get("subparts") or [{
        "triangles_3d": obj.get("triangles_3d") or [],
        "triangles_2d": obj.get("triangles_2d") or [],
        "color_hex": obj.get("color_hex"),
    }]
    return {
        "hidden": bool(obj.get("hidden")),
        "bbox": obj.get("bbox"),
        "color_hex": obj.get("color_hex"),
        "subparts": [{
            "triangles_3d": _xform_tris_3d(sp.get("triangles_3d")),
            "triangles_2d": _xform_tris_2d(sp.get("triangles_2d")),
            "color_hex": sp.get("color_hex"),
        } for sp in sps],
    }


def _part_matches_ids(p, want):
    if not want:
        return False
    if p.get("id") in want or str(p.get("object_id") or "") in want:
        return True
    for spid in (p.get("part_ids") or ()):
        if spid in want:
            return True
    return False


def _alloc_lowest_unused_plate_num(used_set):
    n = 1
    while n in used_set:
        n += 1
    return n


def _atomic_rewrite_3mf(src_path, dst_path, overrides, drop_names=None):
    """Rewrite a .3mf ZIP atomically (`dst.tmp` -> `os.replace`) with updated entries."""
    drop = set(drop_names or ())
    os.makedirs(os.path.dirname(os.path.abspath(dst_path)) or ".", exist_ok=True)
    tmp_path = dst_path + ".tmp.%d" % os.getpid()
    written = set()
    try:
        with zipfile.ZipFile(src_path, "r") as zin, zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=1) as zout:
            for info in zin.infolist():
                fn = info.filename
                if fn in drop:
                    continue
                if fn in overrides:
                    zout.writestr(fn, overrides[fn], compress_type=zipfile.ZIP_DEFLATED, compresslevel=1)
                    written.add(fn)
                else:
                    zout.writestr(fn, zin.read(fn), compress_type=zipfile.ZIP_DEFLATED, compresslevel=1)
            for fn, data in overrides.items():
                if fn not in written and fn not in drop:
                    zout.writestr(fn, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=1)
        os.replace(tmp_path, dst_path)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass


def _next_numeric_id(used_ids):
    nums = []
    for x in used_ids:
        try:
            nums.append(int(x))
        except (TypeError, ValueError):
            pass
    return str((max(nums) if nums else 100) + 1)


def _read_3mf_parts_for_layout(path, plate_num):
    """Load a plate's parts with compact 2D triangle projections for layout.py."""
    asm = assembly.load(path, plate_num=plate_num)
    with zipfile.ZipFile(path, "r") as z:
        names = set(z.namelist())
        cfg = {}
        if "Metadata/project_settings.config" in names:
            try:
                cfg = json.loads(z.read("Metadata/project_settings.config"))
            except ValueError:
                pass
        fil_types = cfg.get("filament_type") or []
        ms_root = ET.fromstring(z.read("Metadata/model_settings.config")) if "Metadata/model_settings.config" in names else None

    obj_flags = {}
    obj_names = {}
    if ms_root is not None:
        for obj in ms_root.findall("object"):
            oid = str(obj.get("id") or "")
            obj_flags[oid] = {
                "hidden": _get_meta(obj, "bam_hidden") == "true",
                "parked": _get_meta(obj, "bam_parked") == "true",
            }
            nm = _get_meta(obj, "name")
            if nm:
                obj_names[oid] = str(nm)

    # Group multi-mesh sub-parts that share the same 3MF `object_id` into ONE rigid build-plate
    # layout object! In Bambu Studio, multi-color painted/assembled models (e.g. base + stripe +
    # keyhole rings + slot borders) share one <build><item objectid="N"> and MUST move, pack,
    # and transform together as a single rigid unit.
    grouped = {}
    group_order = []
    buffers = asm["buffers"]
    import struct
    for p in asm["parts"]:
        oid = str(p.get("object_id") or "")
        key = oid if oid else p["id"]
        ext = p.get("extruder")
        mat = fil_types[ext - 1] if (ext and 1 <= ext <= len(fil_types)) else "PLA"
        flags = obj_flags.get(oid) or {}
        # Extract 2D projected triangles from binary buffer
        buf = buffers.get(p["id"])
        tris_2d = []
        tris_3d = []
        if buf and len(buf) >= 8:
            nv, ni = struct.unpack_from("<II", buf, 0)
            v_off = 8
            v_end = v_off + nv * 12
            if len(buf) >= v_end:
                import array
                verts = array.array("f")
                verts.frombytes(buf[v_off:v_end])
                if ni > 0 and len(buf) >= v_end + ni * 4:
                    idxs = array.array("I")
                    idxs.frombytes(buf[v_end:v_end + ni * 4])
                    # Never drop large flat/horizontal triangles (e.g., solid center discs of high-poly meshes)!
                    # Filter out vertical wall faces (2D area ~ 0), keep ALL triangles >= 0.25 mm^2 unconditionally,
                    # and cap only tiny sub-millimeter bevel triangles so rasterization stays fast AND hole-free.
                    large_tris = []
                    small_tris = []
                    large_3d = []
                    small_3d = []
                    for ti in range(0, ni - 2, 3):
                        i0, i1, i2 = idxs[ti], idxs[ti + 1], idxs[ti + 2]
                        if i0 < nv and i1 < nv and i2 < nv:
                            x0, y0, z0 = verts[i0 * 3], verts[i0 * 3 + 1], verts[i0 * 3 + 2]
                            x1, y1, z1 = verts[i1 * 3], verts[i1 * 3 + 1], verts[i1 * 3 + 2]
                            x2, y2, z2 = verts[i2 * 3], verts[i2 * 3 + 1], verts[i2 * 3 + 2]
                            ax, ay, az_ = x1 - x0, y1 - y0, z1 - z0
                            bx, by, bz = x2 - x0, y2 - y0, z2 - z0
                            cx = ay * bz - az_ * by
                            cy = az_ * bx - ax * bz
                            cz = ax * by - ay * bx
                            a3_sq = cx * cx + cy * cy + cz * cz
                            if a3_sq >= 0.0004:
                                tri3 = [(x0, y0, z0), (x1, y1, z1), (x2, y2, z2)]
                                if a3_sq >= 0.25:
                                    large_3d.append(tri3)
                                else:
                                    small_3d.append(tri3)
                            area2 = abs(cz)
                            if area2 < 0.01:
                                continue
                            tri = [(x0, y0), (x1, y1), (x2, y2)]
                            if area2 >= 0.5:
                                large_tris.append(tri)
                            else:
                                small_tris.append(tri)
                    if len(small_tris) > 4000:
                        s_step = max(1, len(small_tris) // 4000)
                        small_tris = small_tris[::s_step]
                    if len(small_3d) > 6000:
                        s3_step = max(1, len(small_3d) // 6000)
                        small_3d = small_3d[::s3_step]
                    tris_2d = large_tris + small_tris
                    tris_3d = large_3d + small_3d
                else:
                    nt = nv // 3
                    large_tris = []
                    small_tris = []
                    large_3d = []
                    small_3d = []
                    for ti in range(nt):
                        b = ti * 9
                        x0, y0, z0 = verts[b], verts[b + 1], verts[b + 2]
                        x1, y1, z1 = verts[b + 3], verts[b + 4], verts[b + 5]
                        x2, y2, z2 = verts[b + 6], verts[b + 7], verts[b + 8]
                        ax, ay, az_ = x1 - x0, y1 - y0, z1 - z0
                        bx, by, bz = x2 - x0, y2 - y0, z2 - z0
                        cx = ay * bz - az_ * by
                        cy = az_ * bx - ax * bz
                        cz = ax * by - ay * bx
                        a3_sq = cx * cx + cy * cy + cz * cz
                        if a3_sq >= 0.0004:
                            tri3 = [(x0, y0, z0), (x1, y1, z1), (x2, y2, z2)]
                            if a3_sq >= 0.25:
                                large_3d.append(tri3)
                            else:
                                small_3d.append(tri3)
                        area2 = abs(cz)
                        if area2 < 0.01:
                            continue
                        tri = [(x0, y0), (x1, y1), (x2, y2)]
                        if area2 >= 0.5:
                            large_tris.append(tri)
                        else:
                            small_tris.append(tri)
                    if len(small_tris) > 4000:
                        s_step = max(1, len(small_tris) // 4000)
                        small_tris = small_tris[::s_step]
                    if len(small_3d) > 6000:
                        s3_step = max(1, len(small_3d) // 6000)
                        small_3d = small_3d[::s3_step]
                    tris_2d = large_tris + small_tris
                    tris_3d = large_3d + small_3d

        col_hex = str(p.get("color_hex") or "#60708A")
        if key not in grouped:
            rec = dict(p)
            if oid and oid in obj_names:
                rec["name"] = obj_names[oid]
            rec["part_ids"] = [p["id"]]
            rec["material"] = str(mat)
            rec["colors"] = [col_hex]
            rec["multi_color"] = False
            rec["hidden"] = bool(flags.get("hidden"))
            rec["parked"] = bool(flags.get("parked"))
            rec["triangles_2d"] = list(tris_2d)
            rec["subparts"] = [{"triangles_2d": tris_2d, "triangles_3d": tris_3d, "color_hex": col_hex}]
            grouped[key] = rec
            group_order.append(key)
        else:
            rec = grouped[key]
            rec["part_ids"].append(p["id"])
            if col_hex not in rec["colors"]:
                rec["colors"].append(col_hex)
                rec["multi_color"] = len(rec["colors"]) > 1
            pb = p.get("bbox")
            rb = rec.get("bbox")
            if pb and rb and len(pb) == 6 and len(rb) == 6:
                ub = [
                    min(rb[0], pb[0]), min(rb[1], pb[1]), min(rb[2], pb[2]),
                    max(rb[3], pb[3]), max(rb[4], pb[4]), max(rb[5], pb[5]),
                ]
                rec["bbox"] = ub
                rec["center"] = [
                    round((ub[0] + ub[3]) * 0.5, 3),
                    round((ub[1] + ub[4]) * 0.5, 3),
                    round((ub[2] + ub[5]) * 0.5, 3),
                ]
                rec["size"] = [
                    round(ub[3] - ub[0], 3),
                    round(ub[4] - ub[1], 3),
                    round(ub[5] - ub[2], 3),
                ]
            rec["triangles_2d"].extend(tris_2d)
            rec["subparts"].append({"triangles_2d": tris_2d, "triangles_3d": tris_3d, "color_hex": col_hex})

    # Keep total triangles per composite object bounded for fast rasterization
    out = []
    for k in group_order:
        rec = grouped[k]
        t2 = rec["triangles_2d"]
        if len(t2) > 6000:
            step = max(1, len(t2) // 6000)
            rec["triangles_2d"] = t2[::step]
        out.append(rec)
    return out


JOURNAL_FILENAME = "pending_journal.json"
HISTORY_FILENAME = "undo_history.json.gz"


def has_persisted_undo_history(working_path):
    """Return True when `working_path` is a working.3mf with persisted undo/redo history alongside it."""
    if not working_path:
        return False
    ap = os.path.abspath(os.path.expanduser(working_path))
    if os.path.basename(ap) != "working.3mf" or not os.path.isfile(ap):
        return False
    return os.path.isfile(os.path.join(os.path.dirname(ap), HISTORY_FILENAME))


def working_copy_path_for_source(source_path, work_root=None):
    """Return deterministic `(work_dir, working_path)` for `source_path`."""
    ap = os.path.abspath(os.path.expanduser(source_path))
    root = os.path.abspath(os.path.expanduser(work_root or os.environ.get("BAM_WORK_DIR") or "~/.bam-agent/work"))
    if os.path.basename(ap) == "working.3mf" and os.path.dirname(ap).startswith(root + os.sep):
        return os.path.dirname(ap), ap
    key = hashlib.sha256(ap.encode("utf-8")).hexdigest()[:12]
    wdir = os.path.join(root, key)
    return wdir, os.path.join(wdir, "working.3mf")


def clear_working_copy_for_source(source_path, work_root=None):
    """Remove persisted working copy, journal, undo history, and snapshots for `source_path`."""
    wdir, _ = working_copy_path_for_source(source_path, work_root=work_root)
    if not os.path.isdir(wdir):
        return False
    removed = False
    for name in os.listdir(wdir):
        if name in ("working.3mf", JOURNAL_FILENAME, HISTORY_FILENAME) or (name.startswith("snap_") and name.endswith(".3mf")):
            fp = os.path.join(wdir, name)
            try:
                if os.path.isfile(fp):
                    os.remove(fp)
                    removed = True
            except OSError:
                pass
    return removed


def recover_pending_journal(working_path):
    """Replay any uncommitted write-ahead XML journal into `working.3mf` after a crash or forced kill.

    Returns True if a pending journal was replayed into `working_path`, False if none existed.
    Only operates on BamStudio working copies (`working.3mf`) so source .3mf files are never touched (I1).
    """
    if not working_path:
        return False
    ap = os.path.abspath(os.path.expanduser(working_path))
    if os.path.basename(ap) != "working.3mf" or not os.path.isfile(ap):
        return False
    jpath = os.path.join(os.path.dirname(ap), JOURNAL_FILENAME)
    if not os.path.isfile(jpath):
        return False
    try:
        with open(jpath, "r", encoding="utf-8") as f:
            payload = json.load(f)
    except (OSError, ValueError) as exc:
        sys.stderr.write("[plate_ops] corrupt pending journal %s (%s); ignoring\n" % (jpath, exc))
        try:
            os.remove(jpath)
        except OSError:
            pass
        return False
    raw_ov = payload.get("overrides_b64") or {}
    overrides = {}
    for fn, b64 in raw_ov.items():
        if isinstance(fn, str) and isinstance(b64, str):
            overrides[fn] = base64.b64decode(b64.encode("ascii"))
    drops = set(payload.get("drops") or ())
    if overrides or drops:
        _atomic_rewrite_3mf(ap, ap, overrides, drop_names=drops)
    try:
        os.remove(jpath)
    except OSError:
        pass
    return True


class PlateWorkingSession:
    """Manages a non-destructive working copy of a .3mf file with atomic writes and undo/redo.

    Supports two undo entry kinds:
      - kind="xml": lightweight (~5 KB) in-memory snapshot of 3dmodel.model, model_settings.config,
        and project_settings.config for zero-copy <1 ms pose/visibility/bed-type edits & undo/redo,
        backed by an fsynced 5 KB write-ahead journal (`pending_journal.json`) + debounced
        write-behind flushing to `working.3mf`.
      - kind="file": full .3mf snapshot for structural edits that add/remove sub-model files or objects.
    """

    FLUSH_DELAY_S = 1.5
    FLUSH_RETRY_DELAYS_S = (3.0, 10.0, 30.0)

    def __init__(self, source_path, work_root=None, on_save_state_change=None):
        self.source_path = os.path.abspath(os.path.expanduser(source_path))
        recover_pending_journal(self.source_path)
        validate_3mf_zip(self.source_path)
        root = os.path.abspath(os.path.expanduser(work_root or os.environ.get("BAM_WORK_DIR") or "~/.bam-agent/work"))
        # Reuse existing working directory in-place when reopening a persisted working.3mf after restart
        # so undo_history.json.gz and snap_NNNN.3mf files survive server restarts (without touching original source, I1).
        reopen_existing = (
            os.path.basename(self.source_path) == "working.3mf"
            and os.path.dirname(self.source_path).startswith(root + os.sep)
        )
        if reopen_existing:
            self.work_dir = os.path.dirname(self.source_path)
            self.working_path = self.source_path
        else:
            key = hashlib.sha256(self.source_path.encode("utf-8")).hexdigest()[:12]
            self.work_dir = os.path.join(root, key)
            os.makedirs(self.work_dir, exist_ok=True)
            self.working_path = os.path.join(self.work_dir, "working.3mf")
        self.journal_path = os.path.join(self.work_dir, JOURNAL_FILENAME)
        self.history_path = os.path.join(self.work_dir, HISTORY_FILENAME)
        if self.source_path != self.working_path:
            shutil.copy2(self.source_path, self.working_path)
            for stale_p in (self.journal_path, self.history_path):
                if os.path.isfile(stale_p):
                    try:
                        os.remove(stale_p)
                    except OSError:
                        pass
        else:
            recover_pending_journal(self.working_path)
        self._io_lock = threading.RLock()
        self._xml_cache = None      # (model_bytes, ms_bytes, cfg_bytes)
        self._dirty_overrides = {}  # filename -> bytes pending write-behind flush
        self._dirty_drops = set()   # filenames to strip on flush
        self._flush_timer = None
        self.save_state = "saved"   # "saved" | "saving" | "error"
        self.save_error = None
        self._flush_retry_count = 0
        self._on_save_state_change = on_save_state_change
        self.undo_stack = []        # list of entry dicts ({kind, label, ...})
        self.redo_stack = []        # list of entry dicts ({kind, label, ...})
        self._snap_seq = 0
        self.revision = 1
        self.geometry_rev = 1       # increments ONLY on structural mesh/object/plate changes
        self.layout_rev = 1         # increments on every mutation (poses, visibility, bed_type, undo/redo)
        if reopen_existing:
            self._load_history_locked()
        self_ref = weakref.ref(self)
        atexit.register(PlateWorkingSession._atexit_flush_ref, self_ref)

    @staticmethod
    def _atexit_flush_ref(sess_ref):
        sess = sess_ref()
        if sess is None or not os.path.isfile(sess.working_path):
            return
        try:
            sess.flush_to_disk()
        except Exception as exc:
            sys.stderr.write("[plate_ops] atexit flush failed for %s: %s\n" % (sess.working_path, exc))

    def _notify_save_state(self, status):
        cb = self._on_save_state_change
        if cb is not None:
            try:
                cb(self, status)
            except Exception:
                pass

    def get_save_status(self):
        with self._io_lock:
            return {
                "state": self.save_state,
                "error": self.save_error,
                "dirty": bool(self._dirty_overrides or self._dirty_drops),
                "retry_count": int(self._flush_retry_count),
            }

    def _write_journal_locked(self, overrides, drops, revision):
        """Atomically fsync a ~5 KB write-ahead journal so SIGKILL/power-loss never loses deferred edits."""
        payload = {
            "v": 1,
            "revision": int(revision),
            "ts": round(time.time(), 3),
            "overrides_b64": {
                fn: base64.b64encode(data).decode("ascii")
                for fn, data in (overrides or {}).items()
            },
            "drops": sorted(str(d) for d in (drops or ())),
        }
        tmp_path = "%s.%d.%s.tmp" % (self.journal_path, os.getpid(), uuid.uuid4().hex[:6])
        try:
            with open(tmp_path, "w", encoding="utf-8") as f:
                json.dump(payload, f, separators=(",", ":"))
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp_path, self.journal_path)
        finally:
            if os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass

    def _remove_journal_locked(self):
        if os.path.isfile(self.journal_path):
            try:
                os.remove(self.journal_path)
            except OSError:
                pass

    @staticmethod
    def _serialize_history_entry(entry):
        if not isinstance(entry, dict):
            return None
        kind = entry.get("kind", "file")
        if kind == "xml":
            mb = entry.get("model_bytes") or b""
            msb = entry.get("ms_bytes") or b""
            cfgb = entry.get("cfg_bytes") or b""
            # Guard against unusually huge inline-mesh 3dmodel.model files (>4 MB)
            if len(mb) + len(msb) + len(cfgb) > 4 * 1024 * 1024:
                return None
            return {
                "kind": "xml",
                "label": entry.get("label", ""),
                "model_b64": base64.b64encode(mb).decode("ascii"),
                "ms_b64": base64.b64encode(msb).decode("ascii"),
                "cfg_b64": base64.b64encode(cfgb).decode("ascii"),
                "drops": sorted(str(d) for d in (entry.get("drops") or ())),
                "geometry_rev": int(entry.get("geometry_rev") or 1),
                "meta": entry.get("meta"),
            }
        snap = entry.get("snap")
        if snap and os.path.isfile(snap):
            return {
                "kind": "file",
                "label": entry.get("label", ""),
                "snap": snap,
                "geometry_rev": int(entry.get("geometry_rev") or 1),
                "meta": entry.get("meta"),
            }
        return None

    @staticmethod
    def _deserialize_history_entry(raw):
        if not isinstance(raw, dict):
            return None
        kind = raw.get("kind")
        if kind == "xml":
            try:
                return {
                    "kind": "xml",
                    "label": str(raw.get("label") or ""),
                    "model_bytes": base64.b64decode(str(raw.get("model_b64") or "").encode("ascii")),
                    "ms_bytes": base64.b64decode(str(raw.get("ms_b64") or "").encode("ascii")),
                    "cfg_bytes": base64.b64decode(str(raw.get("cfg_b64") or "").encode("ascii")),
                    "drops": set(raw.get("drops") or ()),
                    "geometry_rev": int(raw.get("geometry_rev") or 1),
                    "meta": raw.get("meta"),
                }
            except Exception:
                return None
        if kind == "file":
            snap = raw.get("snap")
            if isinstance(snap, str) and os.path.isfile(snap):
                return {
                    "kind": "file",
                    "label": str(raw.get("label") or ""),
                    "snap": snap,
                    "geometry_rev": int(raw.get("geometry_rev") or 1),
                    "meta": raw.get("meta"),
                }
        return None

    def _save_history_locked(self):
        """Persist bounded undo/redo history atomically alongside working.3mf (best-effort, ~10-30 KB gzipped)."""
        try:
            u_out = [x for x in (self._serialize_history_entry(e) for e in self.undo_stack[-MAX_UNDO_DEPTH:]) if x]
            r_out = [x for x in (self._serialize_history_entry(e) for e in self.redo_stack[-MAX_UNDO_DEPTH:]) if x]
            if not u_out and not r_out:
                if os.path.isfile(self.history_path):
                    try:
                        os.remove(self.history_path)
                    except OSError:
                        pass
                return
            payload = {
                "v": 1,
                "revision": int(self.revision),
                "geometry_rev": int(self.geometry_rev),
                "layout_rev": int(self.layout_rev),
                "snap_seq": int(self._snap_seq),
                "undo": u_out,
                "redo": r_out,
            }
            tmp = "%s.%d.%s.tmp" % (self.history_path, os.getpid(), uuid.uuid4().hex[:6])
            try:
                raw_bytes = json.dumps(payload, separators=(",", ":")).encode("utf-8")
                with open(tmp, "wb") as f:
                    f.write(gzip.compress(raw_bytes, compresslevel=1))
                os.replace(tmp, self.history_path)
            finally:
                if os.path.exists(tmp):
                    try:
                        os.remove(tmp)
                    except OSError:
                        pass
        except Exception as exc:
            sys.stderr.write("[plate_ops] failed to persist undo history for %s: %s\n" % (self.working_path, exc))

    def _load_history_locked(self):
        if not os.path.isfile(self.history_path):
            return
        try:
            with open(self.history_path, "rb") as f:
                raw = gzip.decompress(f.read())
            data = json.loads(raw.decode("utf-8"))
            if not isinstance(data, dict):
                return
            self.undo_stack = [x for x in (self._deserialize_history_entry(e) for e in (data.get("undo") or ())) if x][-MAX_UNDO_DEPTH:]
            self.redo_stack = [x for x in (self._deserialize_history_entry(e) for e in (data.get("redo") or ())) if x][-MAX_UNDO_DEPTH:]
            self._snap_seq = max(self._snap_seq, int(data.get("snap_seq") or 0))
            self.revision = max(self.revision, int(data.get("revision") or 1))
            self.geometry_rev = max(self.geometry_rev, int(data.get("geometry_rev") or 1))
            self.layout_rev = max(self.layout_rev, int(data.get("layout_rev") or 1))
        except Exception as exc:
            sys.stderr.write("[plate_ops] ignoring unreadable undo history %s: %s\n" % (self.history_path, exc))

    @staticmethod
    def _cleanup_entry(entry):
        if isinstance(entry, dict) and entry.get("kind") == "file" and entry.get("snap"):
            try:
                os.remove(entry["snap"])
            except OSError:
                pass
        elif isinstance(entry, tuple) and entry and isinstance(entry[0], str):
            try:
                os.remove(entry[0])
            except OSError:
                pass

    def _ensure_xml_cache_locked(self):
        if self._xml_cache is not None:
            return self._xml_cache
        with zipfile.ZipFile(self.working_path, "r") as z:
            names = set(z.namelist())
            model_bytes = z.read("3D/3dmodel.model")
            ms_raw = z.read("Metadata/model_settings.config") if "Metadata/model_settings.config" in names else None
            if ms_raw is None:
                model_root = ET.fromstring(model_bytes)
                build_el = next((ch for ch in model_root if assembly._local(ch.tag) == "build"), None)
                ms_root = _ensure_model_settings_xml(None, list(build_el) if build_el is not None else [])
                ms_bytes = ET.tostring(ms_root, encoding="utf-8", xml_declaration=True)
            else:
                ms_bytes = ms_raw
            cfg_bytes = z.read("Metadata/project_settings.config") if "Metadata/project_settings.config" in names else b"{}"
        self._xml_cache = (model_bytes, ms_bytes, cfg_bytes)
        return self._xml_cache

    def _schedule_flush_locked(self, delay_s=None):
        if self._flush_timer is not None:
            try:
                self._flush_timer.cancel()
            except Exception:
                pass
        wait_s = self.FLUSH_DELAY_S if delay_s is None else float(delay_s)
        t = threading.Timer(wait_s, self._bg_flush_once)
        t.daemon = True
        self._flush_timer = t
        t.start()

    def _bg_flush_once(self):
        try:
            self.flush_to_disk(wait=False)
        except Exception:
            with self._io_lock:
                if self._flush_retry_count < len(self.FLUSH_RETRY_DELAYS_S):
                    delay = self.FLUSH_RETRY_DELAYS_S[self._flush_retry_count]
                    self._flush_retry_count += 1
                    self._schedule_flush_locked(delay_s=delay)

    def is_dirty(self):
        with self._io_lock:
            return bool(self._dirty_overrides or self._dirty_drops)

    def flush_to_disk(self, wait=True):
        """Write any deferred in-memory XML overrides atomically to working.3mf.

        Uses optimistic snapshot-and-replace so fast in-memory drags/rotates/undos never block on
        the 20 MB ZIP rewrite; when `wait=True`, loops until working.3mf matches the latest revision.
        Never corrupts working.3mf on error, records save_state='error', and leaves journal intact.
        """
        flushed_any = False
        while True:
            with self._io_lock:
                if self._flush_timer is not None:
                    try:
                        self._flush_timer.cancel()
                    except Exception:
                        pass
                    self._flush_timer = None
                if not self._dirty_overrides and not self._dirty_drops:
                    changed = (self.save_state != "saved" or self.save_error is not None)
                    self.save_state = "saved"
                    self.save_error = None
                    self._flush_retry_count = 0
                    self._remove_journal_locked()
                    status = self.get_save_status() if changed else None
                    if status is not None:
                        notify = status
                    else:
                        notify = None
                    break_now = True
                else:
                    overrides = dict(self._dirty_overrides)
                    drops = set(self._dirty_drops)
                    snap_rev = self.revision
                    base_path = self.working_path
                    notify = None
                    break_now = False
            if break_now:
                if notify is not None:
                    self._notify_save_state(notify)
                return flushed_any

            tmp_dst = "%s.flush.%s.tmp" % (base_path, uuid.uuid4().hex[:8])
            try:
                _atomic_rewrite_3mf(base_path, tmp_dst, overrides, drop_names=drops)
            except Exception as exc:
                try:
                    if os.path.isfile(tmp_dst):
                        os.remove(tmp_dst)
                except OSError:
                    pass
                sys.stderr.write("[plate_ops] background flush failed for %s: %s\n" % (base_path, exc))
                with self._io_lock:
                    self.save_state = "error"
                    self.save_error = str(exc)
                    err_status = self.get_save_status()
                self._notify_save_state(err_status)
                raise

            notify_after = None
            err_status = None
            replace_exc = None
            with self._io_lock:
                if self.revision == snap_rev:
                    try:
                        os.replace(tmp_dst, self.working_path)
                    except Exception as exc:
                        try:
                            if os.path.isfile(tmp_dst):
                                os.remove(tmp_dst)
                        except OSError:
                            pass
                        sys.stderr.write("[plate_ops] atomic replace failed for %s: %s\n" % (base_path, exc))
                        self.save_state = "error"
                        self.save_error = str(exc)
                        err_status = self.get_save_status()
                        replace_exc = exc
                        done_now = False
                    else:
                        self._dirty_overrides.clear()
                        self._dirty_drops.clear()
                        self._remove_journal_locked()
                        self._save_history_locked()
                        was_not_saved = (self.save_state != "saved" or self.save_error is not None)
                        self.save_state = "saved"
                        self.save_error = None
                        self._flush_retry_count = 0
                        if was_not_saved:
                            notify_after = self.get_save_status()
                        done_now = True
                else:
                    # Another edit arrived while writing: discard stale tmp and retry (or reschedule if async)
                    try:
                        if os.path.isfile(tmp_dst):
                            os.remove(tmp_dst)
                    except OSError:
                        pass
                    flushed_any = True
                    done_now = False
                    if not wait:
                        self._schedule_flush_locked()
                        return False
            if replace_exc is not None:
                self._notify_save_state(err_status)
                raise replace_exc
            if done_now:
                if notify_after is not None:
                    self._notify_save_state(notify_after)
                return True

    def _clear_redo_locked(self):
        for entry in self.redo_stack:
            self._cleanup_entry(entry)
        self.redo_stack.clear()

    def _trim_undo_locked(self):
        while len(self.undo_stack) > MAX_UNDO_DEPTH:
            self._cleanup_entry(self.undo_stack.pop(0))

    def _push_undo_xml(self, label, meta=None):
        with self._io_lock:
            mb, msb, cfgb = self._ensure_xml_cache_locked()
            self.undo_stack.append({
                "kind": "xml",
                "label": label,
                "model_bytes": mb,
                "ms_bytes": msb,
                "cfg_bytes": cfgb,
                "drops": set(self._dirty_drops),
                "geometry_rev": self.geometry_rev,
                "meta": meta,
            })
            self._trim_undo_locked()
            self._clear_redo_locked()

    def _push_undo(self, label, meta=None):
        self.flush_to_disk(wait=True)
        with self._io_lock:
            self._snap_seq += 1
            snap = os.path.join(self.work_dir, "snap_%04d.3mf" % self._snap_seq)
            shutil.copy2(self.working_path, snap)
            self.undo_stack.append({
                "kind": "file",
                "label": label,
                "snap": snap,
                "geometry_rev": self.geometry_rev,
                "meta": meta,
            })
            self._trim_undo_locked()
            self._clear_redo_locked()

    def attach_top_undo_meta(self, meta):
        with self._io_lock:
            if self.undo_stack and isinstance(self.undo_stack[-1], dict):
                self.undo_stack[-1]["meta"] = meta

    def undo(self, current_meta=None, defer_disk=False):
        with self._io_lock:
            if not self.undo_stack:
                return {"ok": False, "error": "nothing to undo"}
            entry = self.undo_stack[-1]
            kind = entry.get("kind", "file") if isinstance(entry, dict) else "file"
            label = entry.get("label", "") if isinstance(entry, dict) else entry[1]

            if kind == "xml":
                cur_mb, cur_msb, cur_cfgb = self._ensure_xml_cache_locked()
                mb, msb, cfgb = entry["model_bytes"], entry["ms_bytes"], entry["cfg_bytes"]
                next_overrides = dict(self._dirty_overrides)
                next_overrides["3D/3dmodel.model"] = mb
                next_overrides["Metadata/model_settings.config"] = msb
                next_overrides["Metadata/project_settings.config"] = cfgb
                next_drops = self._dirty_drops | set(entry.get("drops") or ())
                if defer_disk:
                    # Fsync 5 KB write-ahead journal BEFORE popping/mutating RAM state so disk-full fails loudly!
                    self._write_journal_locked(next_overrides, next_drops, self.revision + 1)
                self.undo_stack.pop()
                self.redo_stack.append({
                    "kind": "xml",
                    "label": label,
                    "model_bytes": cur_mb,
                    "ms_bytes": cur_msb,
                    "cfg_bytes": cur_cfgb,
                    "drops": set(self._dirty_drops),
                    "geometry_rev": self.geometry_rev,
                    "meta": current_meta,
                })
                self._xml_cache = (mb, msb, cfgb)
                self._dirty_overrides = next_overrides
                self._dirty_drops = next_drops
                self.revision += 1
                self.layout_rev += 1
                if defer_disk:
                    self.save_state = "saving"
                    self.save_error = None
                    self._flush_retry_count = 0
                    self._schedule_flush_locked()
                else:
                    self.flush_to_disk(wait=True)
                return {
                    "ok": True,
                    "kind": "xml",
                    "label": label,
                    "revision": self.revision,
                    "geometry_rev": self.geometry_rev,
                    "layout_rev": self.layout_rev,
                    "restored_meta": entry.get("meta"),
                    "can_undo": bool(self.undo_stack),
                    "can_redo": bool(self.redo_stack),
                }

            # Structural file-snapshot undo
            self.flush_to_disk(wait=True)
            self._snap_seq += 1
            cur_snap = os.path.join(self.work_dir, "snap_%04d.3mf" % self._snap_seq)
            shutil.copy2(self.working_path, cur_snap)
            snap_path = entry["snap"] if isinstance(entry, dict) else entry[0]
            os.replace(snap_path, self.working_path)
            self.undo_stack.pop()
            self.redo_stack.append({
                "kind": "file",
                "label": label,
                "snap": cur_snap,
                "geometry_rev": self.geometry_rev,
                "meta": current_meta,
            })
            self._xml_cache = None
            self._dirty_overrides.clear()
            self._dirty_drops.clear()
            self._remove_journal_locked()
            self._save_history_locked()
            self.save_state = "saved"
            self.save_error = None
            self._flush_retry_count = 0
            self.revision += 1
            self.geometry_rev += 1
            self.layout_rev += 1
            return {
                "ok": True,
                "kind": "file",
                "label": label,
                "revision": self.revision,
                "geometry_rev": self.geometry_rev,
                "layout_rev": self.layout_rev,
                "restored_meta": entry.get("meta") if isinstance(entry, dict) else None,
                "can_undo": bool(self.undo_stack),
                "can_redo": bool(self.redo_stack),
            }

    def redo(self, current_meta=None, defer_disk=False):
        with self._io_lock:
            if not self.redo_stack:
                return {"ok": False, "error": "nothing to redo"}
            entry = self.redo_stack[-1]
            kind = entry.get("kind", "file") if isinstance(entry, dict) else "file"
            label = entry.get("label", "") if isinstance(entry, dict) else entry[1]

            if kind == "xml":
                cur_mb, cur_msb, cur_cfgb = self._ensure_xml_cache_locked()
                mb, msb, cfgb = entry["model_bytes"], entry["ms_bytes"], entry["cfg_bytes"]
                next_overrides = dict(self._dirty_overrides)
                next_overrides["3D/3dmodel.model"] = mb
                next_overrides["Metadata/model_settings.config"] = msb
                next_overrides["Metadata/project_settings.config"] = cfgb
                next_drops = self._dirty_drops | set(entry.get("drops") or ())
                if defer_disk:
                    # Fsync 5 KB write-ahead journal BEFORE popping/mutating RAM state so disk-full fails loudly!
                    self._write_journal_locked(next_overrides, next_drops, self.revision + 1)
                self.redo_stack.pop()
                self.undo_stack.append({
                    "kind": "xml",
                    "label": label,
                    "model_bytes": cur_mb,
                    "ms_bytes": cur_msb,
                    "cfg_bytes": cur_cfgb,
                    "drops": set(self._dirty_drops),
                    "geometry_rev": self.geometry_rev,
                    "meta": current_meta,
                })
                self._xml_cache = (mb, msb, cfgb)
                self._dirty_overrides = next_overrides
                self._dirty_drops = next_drops
                self.revision += 1
                self.layout_rev += 1
                if defer_disk:
                    self.save_state = "saving"
                    self.save_error = None
                    self._flush_retry_count = 0
                    self._schedule_flush_locked()
                else:
                    self.flush_to_disk(wait=True)
                return {
                    "ok": True,
                    "kind": "xml",
                    "label": label,
                    "revision": self.revision,
                    "geometry_rev": self.geometry_rev,
                    "layout_rev": self.layout_rev,
                    "restored_meta": entry.get("meta"),
                    "can_undo": bool(self.undo_stack),
                    "can_redo": bool(self.redo_stack),
                }

            # Structural file-snapshot redo
            self.flush_to_disk(wait=True)
            self._snap_seq += 1
            cur_snap = os.path.join(self.work_dir, "snap_%04d.3mf" % self._snap_seq)
            shutil.copy2(self.working_path, cur_snap)
            snap_path = entry["snap"] if isinstance(entry, dict) else entry[0]
            os.replace(snap_path, self.working_path)
            self.redo_stack.pop()
            self.undo_stack.append({
                "kind": "file",
                "label": label,
                "snap": cur_snap,
                "geometry_rev": self.geometry_rev,
                "meta": current_meta,
            })
            self._xml_cache = None
            self._dirty_overrides.clear()
            self._dirty_drops.clear()
            self._remove_journal_locked()
            self._save_history_locked()
            self.save_state = "saved"
            self.save_error = None
            self._flush_retry_count = 0
            self.revision += 1
            self.geometry_rev += 1
            self.layout_rev += 1
            return {
                "ok": True,
                "kind": "file",
                "label": label,
                "revision": self.revision,
                "geometry_rev": self.geometry_rev,
                "layout_rev": self.layout_rev,
                "restored_meta": entry.get("meta") if isinstance(entry, dict) else None,
                "can_undo": bool(self.undo_stack),
                "can_redo": bool(self.redo_stack),
            }

    def _read_xml_state(self):
        with self._io_lock:
            mb, msb, cfgb = self._ensure_xml_cache_locked()
        model_root = ET.fromstring(mb)
        build_el = None
        res_el = None
        for ch in model_root:
            tag = assembly._local(ch.tag)
            if tag == "build":
                build_el = ch
            elif tag == "resources":
                res_el = ch
        build_items = list(build_el) if build_el is not None else []
        ms_root = _ensure_model_settings_xml(msb, build_items)
        cfg = {}
        try:
            cfg = json.loads(cfgb)
        except ValueError:
            pass
        return model_root, res_el, build_el, ms_root, cfg

    def _commit_xml(self, label, model_root=None, ms_root=None, cfg=None, invalidate_plates=None,
                    extra_files=None, push_undo=True, refresh_thumbs=None, pre_rendered_thumbs=None,
                    defer_disk=False, structural=True):
        with self._io_lock:
            is_xml_only = (not structural) and (not extra_files) and (not pre_rendered_thumbs)
            cur_mb, cur_msb, cur_cfgb = self._ensure_xml_cache_locked()
            new_mb = ET.tostring(model_root, encoding="utf-8", xml_declaration=True) if model_root is not None else cur_mb
            new_msb = ET.tostring(ms_root, encoding="utf-8", xml_declaration=True) if ms_root is not None else cur_msb
            new_cfgb = json.dumps(cfg, indent=4).encode("utf-8") if cfg is not None else cur_cfgb

            drop = set()
            if invalidate_plates:
                _strip_plate_gcode(drop, invalidate_plates)

            if defer_disk and is_xml_only:
                next_overrides = dict(self._dirty_overrides)
                if model_root is not None:
                    next_overrides["3D/3dmodel.model"] = new_mb
                if ms_root is not None:
                    next_overrides["Metadata/model_settings.config"] = new_msb
                if cfg is not None:
                    next_overrides["Metadata/project_settings.config"] = new_cfgb
                next_drops = self._dirty_drops | drop
                # Fsync 5 KB write-ahead journal BEFORE mutating RAM state so disk-full fails loudly!
                self._write_journal_locked(next_overrides, next_drops, self.revision + 1)
                if push_undo:
                    self._push_undo_xml(label)
                self._xml_cache = (new_mb, new_msb, new_cfgb)
                self._dirty_overrides = next_overrides
                self._dirty_drops = next_drops
                self.revision += 1
                self.layout_rev += 1
                self.save_state = "saving"
                self.save_error = None
                self._flush_retry_count = 0
                self._schedule_flush_locked()
                return self.revision

            if push_undo:
                if is_xml_only:
                    self._push_undo_xml(label)
                else:
                    self._push_undo(label)

            self._xml_cache = (new_mb, new_msb, new_cfgb)

            # Immediate disk commit (also merges any earlier pending deferred overrides)
            overrides = dict(self._dirty_overrides)
            overrides.update(dict(extra_files or {}))
            if model_root is not None:
                overrides["3D/3dmodel.model"] = new_mb
            if ms_root is not None:
                overrides["Metadata/model_settings.config"] = new_msb
            if cfg is not None:
                overrides["Metadata/project_settings.config"] = new_cfgb
            pre_thumbs = dict(pre_rendered_thumbs or {})
            for pn, png in pre_thumbs.items():
                if png:
                    overrides["Metadata/plate_%d_small.png" % int(pn)] = png
            drop |= set(self._dirty_drops)
            if self._flush_timer is not None:
                try:
                    self._flush_timer.cancel()
                except Exception:
                    pass
                self._flush_timer = None
            _atomic_rewrite_3mf(self.working_path, self.working_path, overrides, drop_names=drop)
            self._dirty_overrides.clear()
            self._dirty_drops.clear()
            self._remove_journal_locked()
            self._save_history_locked()
            self.save_state = "saved"
            self.save_error = None
            self._flush_retry_count = 0

            # Regenerate top-down thumbnails only for modified plates that weren't pre-rendered in memory
            thumb_pnums = set(int(x) for x in (refresh_thumbs if refresh_thumbs is not None else (invalidate_plates or ()))) - set(int(k) for k in pre_thumbs.keys())
            if thumb_pnums:
                thumb_overrides = {}
                for pn in sorted(thumb_pnums):
                    try:
                        objs = self.get_plate_parts(pn)
                    except Exception:
                        objs = []
                    png = _render_plate_thumb_png(objs)
                    if png:
                        thumb_overrides["Metadata/plate_%d_small.png" % pn] = png
                if thumb_overrides:
                    _atomic_rewrite_3mf(self.working_path, self.working_path, thumb_overrides)

            self.revision += 1
            self.layout_rev += 1
            if structural:
                self.geometry_rev += 1
            return self.revision

    def get_plate_parts(self, plate_num):
        self.flush_to_disk(wait=True)
        return _read_3mf_parts_for_layout(self.working_path, plate_num)

    def get_skip_object_ids(self, plate_num):
        """Return object IDs that are hidden OR overflow-parked on `plate_num` (fast XML-only check)."""
        _, _, _, ms_root, _ = self._read_xml_state()
        target_oids = set()
        for pl in ms_root.findall("plate"):
            if int(_get_meta(pl, "plater_id", 1)) == int(plate_num):
                for mi in pl.findall("model_instance"):
                    oid = _get_meta(mi, "object_id")
                    if oid:
                        target_oids.add(str(oid))
        skip = []
        seen = set()
        for obj in ms_root.findall("object"):
            oid = str(obj.get("id") or "")
            if not oid or (target_oids and oid not in target_oids):
                continue
            is_hidden = (_get_meta(obj, "bam_hidden") or "").lower() == "true"
            is_parked = (_get_meta(obj, "bam_parked") or "").lower() == "true"
            if (is_hidden or is_parked) and oid not in seen:
                seen.add(oid)
                skip.append(oid)
        return skip

    def get_bed_type(self):
        try:
            _, _, _, _, cfg = self._read_xml_state()
            return cfg.get("curr_bed_type") or "Textured PEI Plate"
        except (OSError, zipfile.BadZipFile, ValueError, KeyError, ET.ParseError):
            pass
        return "Textured PEI Plate"

    def set_bed_type(self, bed_type, defer_disk=False):
        if bed_type not in BED_TYPES:
            raise ValueError("unsupported bed_type: %s" % bed_type)
        _, _, _, ms_root, cfg = self._read_xml_state()
        cfg["curr_bed_type"] = bed_type
        plate_nums = [int(_get_meta(pl, "plater_id", i)) for i, pl in enumerate(ms_root.findall("plate"), 1)]
        rev = self._commit_xml(
            "Change plate to %s" % bed_type, cfg=cfg, invalidate_plates=plate_nums,
            refresh_thumbs=() if defer_disk else None, defer_disk=defer_disk, structural=False,
        )
        return {"ok": True, "bed_type": bed_type, "revision": rev}

    def transform_parts(self, plate_num, transforms, bed_mm=layout.DEFAULT_BED_MM,
                        known_parts=None, refresh_thumbs=None, defer_disk=False):
        """Apply XY/Z translations, Z rotation, and optional scale to parts on `plate_num`.

        Each transform entry supports:
          {part_id|object_id, x_mm?, y_mm?, dx_mm?, dy_mm?, rot_z_deg?, scale?}
        Dragging a parked part back inside [0..bed_w, 0..bed_h] automatically clears `bam_parked`.
        """
        parts = list(known_parts) if known_parts is not None else self.get_plate_parts(plate_num)
        by_pid = {}
        for p in parts:
            by_pid[p["id"]] = p
            for spid in (p.get("part_ids") or ()):
                by_pid[spid] = p
        by_oid = {str(p.get("object_id") or ""): p for p in parts}

        model_root, _, build_el, ms_root, _ = self._read_xml_state()
        if build_el is None:
            raise ValueError("3D/3dmodel.model has no <build> element")

        # Determine stable plate grid origin (Plate 1 is always (0, 0); multi-plate origins persist once inferred)
        target_oids = set()
        target_plate_el = None
        for pl in ms_root.findall("plate"):
            if int(_get_meta(pl, "plater_id", 1)) == int(plate_num):
                target_plate_el = pl
                for mi in pl.findall("model_instance"):
                    oid = _get_meta(mi, "object_id")
                    if oid:
                        target_oids.add(str(oid))

        ms_objs = {str(o.get("id") or ""): o for o in ms_root.findall("object")}
        plate_items = [it for it in build_el if not target_oids or str(it.get("objectid")) in target_oids]
        po_x, po_y = _resolve_plate_origin(plate_num, target_plate_el, plate_items, ms_objs=ms_objs, persist=True)

        updated = 0
        moved_objects = []
        seen_oids = set()
        for tr in transforms:
            p = by_pid.get(tr.get("part_id")) or by_oid.get(str(tr.get("object_id") or ""))
            if not p:
                continue
            oid = str(p.get("object_id") or "")
            if oid in seen_oids:
                continue
            item = next((it for it in build_el if str(it.get("objectid")) == oid), None)
            if item is None:
                continue
            seen_oids.add(oid)
            cur_m = assembly._parse_3mf_transform(item.get("transform"))
            cx, cy = float(p["center"][0]), float(p["center"][1])
            target_x = float(tr["x_mm"]) if tr.get("x_mm") is not None else (cx + float(tr.get("dx_mm") or 0.0))
            target_y = float(tr["y_mm"]) if tr.get("y_mm") is not None else (cy + float(tr.get("dy_mm") or 0.0))
            rot_z = float(tr.get("rot_z_deg") or 0.0)
            sc = float(tr.get("scale") or 1.0)
            sx = float(tr["scale_x"]) if tr.get("scale_x") is not None else sc
            sy = float(tr["scale_y"]) if tr.get("scale_y") is not None else sc
            sz = float(tr["scale_z"]) if tr.get("scale_z") is not None else sc
            for sval in (sx, sy, sz):
                if sval <= 0.05 or sval > 20.0:
                    raise ValueError("scale out of range: %s" % sval)

            # Rotate/scale about part's current world XY center (cx + po_x, cy + po_y), then translate to target
            w_cx, w_cy = cx + po_x, cy + po_y
            w_tx, w_ty = target_x + po_x, target_y + po_y
            m = assembly._mat_mul(_mat_translate(-w_cx, -w_cy, 0.0), cur_m)
            if abs(sx - 1.0) > 1e-6 or abs(sy - 1.0) > 1e-6 or abs(sz - 1.0) > 1e-6:
                m = assembly._mat_mul(_mat_scale(sx, sy, sz), m)
            if abs(rot_z) > 1e-6:
                m = assembly._mat_mul(_mat_rot_z(rot_z), m)
            m = assembly._mat_mul(_mat_translate(w_tx, w_ty, 0.0), m)
            item.set("transform", _format_3mf_transform(m))

            # Clear parked flag if part is explicitly moved back inside legal bed
            if oid in ms_objs:
                if tr.get("parked") is True:
                    _set_meta(ms_objs[oid], "bam_parked", "true")
                elif 0.0 <= target_x <= bed_mm[0] and 0.0 <= target_y <= bed_mm[1]:
                    _del_meta(ms_objs[oid], "bam_parked")
            moved_objects.append({
                "object_id": oid,
                "part_ids": list(p.get("part_ids") or [p["id"]]),
                "old_bbox": list(p.get("bbox") or []),
                "old_cx": cx,
                "old_cy": cy,
                "new_cx": target_x,
                "new_cy": target_y,
                "rot_z_deg": rot_z,
                "scale": sc,
                "scale_x": sx,
                "scale_y": sy,
                "scale_z": sz,
                "old_plate_num": int(plate_num),
                "new_plate_num": int(plate_num),
            })
            updated += 1

        is_pure_scale = bool(moved_objects) and all(
            (abs(float(m.get("scale_x", m.get("scale", 1.0))) - 1.0) > 1e-6
             or abs(float(m.get("scale_y", m.get("scale", 1.0))) - 1.0) > 1e-6
             or abs(float(m.get("scale_z", m.get("scale", 1.0))) - 1.0) > 1e-6)
            and abs(float(m.get("rot_z_deg", 0.0))) <= 1e-6
            and abs(float(m["new_cx"]) - float(m["old_cx"])) <= 1e-4
            and abs(float(m["new_cy"]) - float(m["old_cy"])) <= 1e-4
            for m in moved_objects
        )
        op_label = ("Scale %d part(s)" if is_pure_scale else "Transform %d part(s)") % updated
        rev = self._commit_xml(op_label, model_root=model_root, ms_root=ms_root,
                               invalidate_plates=[plate_num], refresh_thumbs=refresh_thumbs,
                               defer_disk=defer_disk, structural=False)
        return {"ok": True, "updated": updated, "moved_objects": moved_objects, "revision": rev}

    def set_parts_visibility(self, plate_num, part_ids, hidden, known_parts=None, defer_disk=False):
        parts = list(known_parts) if known_parts is not None else self.get_plate_parts(plate_num)
        want = set(part_ids)
        oids = {str(p.get("object_id") or "") for p in parts if _part_matches_ids(p, want)}
        _, _, _, ms_root, _ = self._read_xml_state()
        ms_objs = {str(o.get("id") or ""): o for o in ms_root.findall("object")}
        changed = 0
        for oid in oids:
            if oid not in ms_objs:
                o = ET.SubElement(ms_root, "object", {"id": oid})
                ms_objs[oid] = o
            if hidden:
                _set_meta(ms_objs[oid], "bam_hidden", "true")
            else:
                _del_meta(ms_objs[oid], "bam_hidden")
            changed += 1
        rev = self._commit_xml(
            ("Hide" if hidden else "Show") + " parts", ms_root=ms_root,
            invalidate_plates=[plate_num], refresh_thumbs=() if defer_disk else None,
            defer_disk=defer_disk, structural=False,
        )
        return {"ok": True, "changed": changed, "hidden": bool(hidden), "changed_oids": sorted(oids), "revision": rev}

    def delete_parts(self, plate_num, part_ids):
        parts = self.get_plate_parts(plate_num)
        want = set(part_ids)
        oids = {str(p.get("object_id") or "") for p in parts if _part_matches_ids(p, want)}
        if not oids:
            return {"ok": True, "deleted": 0, "revision": self.revision}
        model_root, res_el, build_el, ms_root, _ = self._read_xml_state()
        deleted = 0
        if build_el is not None:
            for it in list(build_el):
                if str(it.get("objectid")) in oids:
                    build_el.remove(it)
                    deleted += 1
        if res_el is not None:
            for obj in list(res_el):
                if assembly._local(obj.tag) == "object" and str(obj.get("id")) in oids:
                    res_el.remove(obj)
        for obj in list(ms_root.findall("object")):
            if str(obj.get("id")) in oids:
                ms_root.remove(obj)
        for pl in ms_root.findall("plate"):
            for mi in list(pl.findall("model_instance")):
                if str(_get_meta(mi, "object_id")) in oids:
                    pl.remove(mi)
        rev = self._commit_xml("Delete %d part(s)" % deleted, model_root=model_root, ms_root=ms_root,
                               invalidate_plates=[plate_num])
        return {"ok": True, "deleted": deleted, "revision": rev}

    def create_plate(self, name=None):
        _, _, _, ms_root, _ = self._read_xml_state()
        existing_nums = {int(_get_meta(pl, "plater_id", i)) for i, pl in enumerate(ms_root.findall("plate"), 1)}
        new_num = _alloc_lowest_unused_plate_num(existing_nums)
        pl = ET.SubElement(ms_root, "plate")
        _set_meta(pl, "plater_id", str(new_num))
        _set_meta(pl, "plater_name", (name or "").strip() or ("Plate %d" % new_num))
        _set_meta(pl, "bam_keep_empty", "true")
        rev = self._commit_xml("Create Plate %d" % new_num, ms_root=ms_root, refresh_thumbs=[new_num])
        return {"ok": True, "plate_num": new_num, "name": _get_meta(pl, "plater_name"), "revision": rev}

    def delete_plate(self, plate_num):
        res = self.delete_plates([plate_num])
        if not res.get("ok"):
            return res
        res["deleted_plate"] = int(plate_num)
        return res

    def delete_plates(self, plate_nums):
        want = {int(pn) for pn in (plate_nums or [])}
        if not want:
            return {"ok": True, "deleted_plates": [], "revision": self.revision}
        model_root, res_el, build_el, ms_root, _ = self._read_xml_state()
        targets = []
        remaining_oids = set()
        for pl in ms_root.findall("plate"):
            pn = int(_get_meta(pl, "plater_id", 1))
            pl_oids = {str(_get_meta(mi, "object_id")) for mi in pl.findall("model_instance") if _get_meta(mi, "object_id")}
            if pn in want:
                targets.append((pn, pl, pl_oids))
            else:
                remaining_oids |= pl_oids
        if not targets:
            return {"ok": False, "error": "plate(s) %s not found" % sorted(want)}
        oids = set()
        deleted_pnums = []
        for pn, pl, pl_oids in targets:
            ms_root.remove(pl)
            oids |= pl_oids
            deleted_pnums.append(pn)
        oids -= remaining_oids
        if build_el is not None and oids:
            for it in list(build_el):
                if str(it.get("objectid")) in oids:
                    build_el.remove(it)
        if res_el is not None and oids:
            for obj in list(res_el):
                if assembly._local(obj.tag) == "object" and str(obj.get("id")) in oids:
                    res_el.remove(obj)
        if oids:
            for obj in list(ms_root.findall("object")):
                if str(obj.get("id")) in oids:
                    ms_root.remove(obj)
        label = ("Delete Plate %d" % deleted_pnums[0]) if len(deleted_pnums) == 1 else ("Delete %d plates" % len(deleted_pnums))
        rev = self._commit_xml(label, model_root=model_root, ms_root=ms_root,
                               invalidate_plates=deleted_pnums)
        return {"ok": True, "deleted_plates": deleted_pnums, "revision": rev}

    def move_parts_to_plate(self, source_plate_num, part_ids, target_plate_num):
        parts = self.get_plate_parts(source_plate_num)
        want = set(part_ids)
        oids = {str(p.get("object_id") or "") for p in parts if _part_matches_ids(p, want)}
        if not oids:
            return {"ok": True, "moved": 0, "revision": self.revision}
        model_root, _, build_el, ms_root, _ = self._read_xml_state()
        if target_plate_num == "new":
            existing_nums = [int(_get_meta(pl, "plater_id", i)) for i, pl in enumerate(ms_root.findall("plate"), 1)]
            target_plate_num = (max(existing_nums) if existing_nums else 0) + 1
            tpl = ET.SubElement(ms_root, "plate")
            _set_meta(tpl, "plater_id", str(target_plate_num))
            _set_meta(tpl, "plater_name", "Plate %d" % target_plate_num)
        else:
            target_plate_num = int(target_plate_num)
            tpl = next((pl for pl in ms_root.findall("plate") if int(_get_meta(pl, "plater_id", 1)) == target_plate_num), None)
            if tpl is None:
                tpl = ET.SubElement(ms_root, "plate")
                _set_meta(tpl, "plater_id", str(target_plate_num))
                _set_meta(tpl, "plater_name", "Plate %d" % target_plate_num)

        src_ox, src_oy = _plate_grid_origin(source_plate_num)
        dst_ox, dst_oy = _plate_grid_origin(target_plate_num)
        dx, dy = dst_ox - src_ox, dst_oy - src_oy

        for pl in ms_root.findall("plate"):
            for mi in list(pl.findall("model_instance")):
                if str(_get_meta(mi, "object_id")) in oids:
                    pl.remove(mi)
        for oid in sorted(oids):
            mi = ET.SubElement(tpl, "model_instance")
            _set_meta(mi, "object_id", oid)
            _set_meta(mi, "instance_id", "0")
            if build_el is not None:
                for it in build_el:
                    if str(it.get("objectid")) == oid:
                        m = assembly._parse_3mf_transform(it.get("transform"))
                        m[3] += dx
                        m[7] += dy
                        it.set("transform", _format_3mf_transform(m))

        rev = self._commit_xml("Move %d part(s) to Plate %d" % (len(oids), target_plate_num),
                               model_root=model_root, ms_root=ms_root,
                               invalidate_plates=[source_plate_num, target_plate_num])
        return {"ok": True, "moved": len(oids), "target_plate_num": target_plate_num, "revision": rev}

    def duplicate_parts(self, plate_num, part_ids, count, auto_pack=True, dry_run=False,
                        spacing_mm=4.0, add_brim=False, auto_rotate=True,
                        split_by_material=True, split_by_color=False,
                        bed_mm=layout.DEFAULT_BED_MM, exclude_mm=layout.DEFAULT_EXCLUDE_MM):
        """Duplicate selected parts to `count` total copies, placing collision-free."""
        parts = self.get_plate_parts(plate_num)
        want = set(part_ids)
        sel = [p for p in parts if _part_matches_ids(p, want)]
        if not sel:
            raise ValueError("no matching parts selected to duplicate")

        plan = layout.place_duplicates(
            parts, sel, count=count, auto_pack=auto_pack,
            bed_mm=bed_mm, exclude_mm=exclude_mm,
            spacing_mm=spacing_mm, add_brim=add_brim, auto_rotate=auto_rotate,
            split_by_material=split_by_material, split_by_color=split_by_color,
        )
        if dry_run:
            return {
                "ok": True,
                "dry_run": True,
                "plates_needed": max(1, len(plan["plates"])) if auto_pack else 1,
                "parked_count": plan["parked_count"],
                "previews": plan["new_placements"],
            }

        model_root, res_el, build_el, ms_root, _ = self._read_xml_state()
        if res_el is None or build_el is None:
            raise ValueError("3D/3dmodel.model missing resources/build")

        used_oids = {str(o.get("id")) for o in res_el if assembly._local(o.tag) == "object"}
        used_oids |= {str(it.get("objectid")) for it in build_el}
        res_by_oid = {str(o.get("id")): o for o in res_el if assembly._local(o.tag) == "object"}
        build_by_oid = {str(it.get("objectid")): it for it in build_el}
        ms_by_oid = {str(o.get("id")): o for o in ms_root.findall("object")}
        part_by_pid = {p["id"]: p for p in parts}

        # Map existing plate number -> <plate> element
        plate_els = {}
        for pl in ms_root.findall("plate"):
            pn = int(_get_meta(pl, "plater_id", 1))
            plate_els[pn] = pl

        def get_or_create_plate(pn):
            if pn not in plate_els:
                pl = ET.SubElement(ms_root, "plate")
                _set_meta(pl, "plater_id", str(pn))
                _set_meta(pl, "plater_name", "Plate %d" % pn)
                plate_els[pn] = pl
            return plate_els[pn]

        src_po_x, src_po_y = _plate_grid_origin(plate_num)
        created_oids = []

        # Resolve packed group indices (1..k) -> actual destination plate numbers ONCE:
        # group 1 stays on plate_num; overflow groups 2..k ALWAYS get brand-new empty plate numbers
        # (never colliding with existing occupied plates!).
        group_to_dest_pn = {1: plate_num}
        if auto_pack and plan["plates"]:
            next_free_pn = max(plate_els.keys() or [plate_num])
            for pi in range(2, len(plan["plates"]) + 1):
                next_free_pn += 1
                group_to_dest_pn[pi] = next_free_pn

        # Create XML clones for each new placement
        dup_oid_map = {}  # (source_id, copy_index) -> new_oid
        for np_item in plan["new_placements"]:
            src_part = part_by_pid[np_item["source_id"]]
            src_oid = str(src_part.get("object_id") or "")
            if src_oid not in res_by_oid or src_oid not in build_by_oid:
                continue
            new_oid = _next_numeric_id(used_oids)
            used_oids.add(new_oid)
            dup_oid_map[(np_item["source_id"], np_item["copy_index"])] = new_oid
            created_oids.append(new_oid)

            # Deep-copy resource object with new unique ID (referencing same 3D/Objects/*.model!)
            new_res = copy.deepcopy(res_by_oid[src_oid])
            new_res.set("id", new_oid)
            res_el.append(new_res)

            # Deep-copy build item & place at target (x_mm, y_mm, rot_z_deg) on resolved destination plate
            new_it = copy.deepcopy(build_by_oid[src_oid])
            new_it.set("objectid", new_oid)
            tgt_pn = plate_num if not auto_pack else group_to_dest_pn.get(int(np_item["plate_num"]), plate_num)
            dst_ox, dst_oy = _plate_grid_origin(tgt_pn)
            cur_m = assembly._parse_3mf_transform(new_it.get("transform"))
            cx, cy = float(src_part["center"][0]) + src_po_x, float(src_part["center"][1]) + src_po_y
            m = assembly._mat_mul(_mat_translate(-cx, -cy, 0.0), cur_m)
            if abs(float(np_item["rot_z_deg"])) > 1e-6:
                m = assembly._mat_mul(_mat_rot_z(np_item["rot_z_deg"]), m)
            m = assembly._mat_mul(_mat_translate(np_item["x_mm"] + dst_ox, np_item["y_mm"] + dst_oy, 0.0), m)
            new_it.set("transform", _format_3mf_transform(m))
            build_el.append(new_it)

            # Copy model_settings <object> metadata with new unique ID
            if src_oid in ms_by_oid:
                new_ms = copy.deepcopy(ms_by_oid[src_oid])
                new_ms.set("id", new_oid)
                base_nm = _get_meta(new_ms, "name") or src_part.get("name") or ("part_%s" % new_oid)
                _set_meta(new_ms, "name", "%s (%d)" % (base_nm, np_item["copy_index"] + 1))
                _del_meta(new_ms, "bam_hidden")
                if np_item.get("parked"):
                    _set_meta(new_ms, "bam_parked", "true")
                else:
                    _del_meta(new_ms, "bam_parked")
                ms_root.append(new_ms)
            else:
                new_ms = ET.SubElement(ms_root, "object", {"id": new_oid})
                _set_meta(new_ms, "name", "%s (%d)" % (src_part.get("name") or "Part", np_item["copy_index"] + 1))
                if np_item.get("parked"):
                    _set_meta(new_ms, "bam_parked", "true")

            if not auto_pack:
                tpl = get_or_create_plate(plate_num)
                mi = ET.SubElement(tpl, "model_instance")
                _set_meta(mi, "object_id", new_oid)
                _set_meta(mi, "instance_id", "0")

        # When auto_pack=True, also reposition existing parts onto the resolved destination plates
        touched_plates = {plate_num}
        if auto_pack and plan["plates"]:
            # Remove existing plate's moved instances and re-assign per packed plates
            src_oids = {str(p.get("object_id") or "") for p in parts if not p.get("hidden") and not p.get("parked")}
            for pl in ms_root.findall("plate"):
                for mi in list(pl.findall("model_instance")):
                    if str(_get_meta(mi, "object_id")) in src_oids:
                        pl.remove(mi)

            for pi, pl_data in enumerate(plan["plates"], 1):
                tgt_pn = group_to_dest_pn[pi]
                tpl = get_or_create_plate(tgt_pn)
                dst_ox, dst_oy = _plate_grid_origin(tgt_pn)
                touched_plates.add(tgt_pn)
                for item_pos in pl_data["items"]:
                    pid = item_pos["part_id"]
                    if "__dup_" in pid:
                        src_pid, cidx_s = pid.rsplit("__dup_", 1)
                        oid = dup_oid_map.get((src_pid, int(cidx_s)))
                    else:
                        p_orig = part_by_pid.get(pid)
                        oid = str(p_orig.get("object_id") or "") if p_orig else None
                        if oid and oid in build_by_oid:
                            cur_m = assembly._parse_3mf_transform(build_by_oid[oid].get("transform"))
                            cx = float(p_orig["center"][0]) + src_po_x
                            cy = float(p_orig["center"][1]) + src_po_y
                            m = assembly._mat_mul(_mat_translate(-cx, -cy, 0.0), cur_m)
                            if abs(float(item_pos["rot_z_deg"])) > 1e-6:
                                m = assembly._mat_mul(_mat_rot_z(item_pos["rot_z_deg"]), m)
                            m = assembly._mat_mul(_mat_translate(item_pos["x_mm"] + dst_ox, item_pos["y_mm"] + dst_oy, 0.0), m)
                            build_by_oid[oid].set("transform", _format_3mf_transform(m))
                    if oid:
                        mi = ET.SubElement(tpl, "model_instance")
                        _set_meta(mi, "object_id", oid)
                        _set_meta(mi, "instance_id", "0")

        rev = self._commit_xml(
            "Duplicate ×%d (%d new)" % (int(count), len(created_oids)),
            model_root=model_root, ms_root=ms_root, invalidate_plates=touched_plates,
        )
        return {
            "ok": True,
            "created": len(created_oids),
            "parked_count": plan["parked_count"],
            "plates_after": len(touched_plates),
            "revision": rev,
        }

    def import_from_3mf(self, src_path, src_plate_num, target_plate_num, part_ids=None,
                        auto_pack=True, spacing_mm=4.0, add_brim=False, auto_rotate=True,
                        split_by_material=True, split_by_color=False,
                        bed_mm=layout.DEFAULT_BED_MM, exclude_mm=layout.DEFAULT_EXCLUDE_MM,
                        push_undo=True):
        """Import parts from another .3mf file's plate into `target_plate_num` of this working copy.

        Safely remaps object IDs, recursively copies referenced local components and external
        3D/Objects/*.model files (updating 3D/_rels/3dmodel.model.rels), merges model_settings
        and missing filament color slots, and optionally packs the destination plate collision-free.
        Never modifies `src_path`.
        """
        validate_3mf_zip(src_path)
        src_parts = _read_3mf_parts_for_layout(src_path, src_plate_num)
        if part_ids is not None:
            want = set(part_ids)
            sel_parts = [p for p in src_parts if _part_matches_ids(p, want)]
        else:
            sel_parts = [p for p in src_parts if not p.get("hidden") and not p.get("parked")] or list(src_parts)

        top_oids = []
        seen_top = set()
        part_by_oid = {}
        for p in sel_parts:
            oid = str(p.get("object_id") or "")
            if oid and oid not in seen_top:
                seen_top.add(oid)
                top_oids.append(oid)
                part_by_oid[oid] = p
        if not top_oids:
            return {"ok": True, "imported": 0, "plates_before": 2, "plates_after": 1,
                    "plate_nums": [int(target_plate_num)], "utilization_pct": 0, "revision": self.revision}

        # Read source .3mf XML & sub-models
        with zipfile.ZipFile(src_path, "r") as szip:
            s_names = set(szip.namelist())
            s_model = ET.fromstring(szip.read("3D/3dmodel.model"))
            s_res = next((ch for ch in s_model if assembly._local(ch.tag) == "resources"), None)
            s_build = next((ch for ch in s_model if assembly._local(ch.tag) == "build"), None)
            if s_res is None or s_build is None:
                raise ValueError("source .3mf missing resources/build")
            s_ms_raw = szip.read("Metadata/model_settings.config") if "Metadata/model_settings.config" in s_names else None
            s_ms = _ensure_model_settings_xml(s_ms_raw, list(s_build))
            s_cfg = {}
            if "Metadata/project_settings.config" in s_names:
                try:
                    s_cfg = json.loads(szip.read("Metadata/project_settings.config"))
                except ValueError:
                    pass
            s_res_by_oid = {str(o.get("id")): o for o in s_res if assembly._local(o.tag) == "object"}
            s_build_by_oid = {str(it.get("objectid")): it for it in s_build}
            s_ms_by_oid = {str(o.get("id")): o for o in s_ms.findall("object")}

            # Source plate grid origin from build items being imported
            src_pl_el = next((pl for pl in s_ms.findall("plate") if int(_get_meta(pl, "plater_id", 1)) == int(src_plate_num)), None)
            src_items = [s_build_by_oid[o] for o in top_oids if o in s_build_by_oid]
            src_ox, src_oy = _resolve_plate_origin(src_plate_num, src_pl_el, src_items, ms_objs=s_ms_by_oid, persist=False)

            # Collect any external sub-model bytes referenced by imported objects
            needed_submodels = {}
            def _collect_deps(oid, visited):
                if oid in visited or oid not in s_res_by_oid:
                    return
                visited.add(oid)
                obj_el = s_res_by_oid[oid]
                for el in obj_el.iter():
                    if assembly._local(el.tag) == "component":
                        p_attr = next((el.get(k) for k in el.attrib if k == "path" or k.endswith("}path")), None)
                        if p_attr:
                            rel_p = p_attr.lstrip("/")
                            if rel_p in s_names and rel_p not in needed_submodels:
                                needed_submodels[rel_p] = szip.read(rel_p)
                        else:
                            ref_oid = str(el.get("objectid") or "")
                            if ref_oid:
                                _collect_deps(ref_oid, visited)

            all_src_oids = set()
            for o in top_oids:
                _collect_deps(o, all_src_oids)

        # Read destination working copy state & rels
        model_root, res_el, build_el, ms_root, cfg = self._read_xml_state()
        if res_el is None or build_el is None:
            raise ValueError("destination .3mf missing resources/build")

        with zipfile.ZipFile(self.working_path, "r") as dzip:
            d_names = set(dzip.namelist())
            d_rels_raw = dzip.read("3D/_rels/3dmodel.model.rels") if "3D/_rels/3dmodel.model.rels" in d_names else None
            # Collect ALL object IDs used anywhere in destination (3dmodel.model AND all 3D/Objects/*.model)
            # because Bambu Studio indexes <object id="..."> globally across all sub-model files!
            used_oids = {str(o.get("id")) for o in res_el if assembly._local(o.tag) == "object"}
            used_oids |= {str(it.get("objectid")) for it in build_el}
            for fn in d_names:
                if fn.startswith("3D/Objects/") and fn.endswith(".model"):
                    try:
                        sm_root = ET.fromstring(dzip.read(fn))
                        for ch in sm_root:
                            if assembly._local(ch.tag) == "resources":
                                for obj in ch:
                                    if assembly._local(obj.tag) == "object" and obj.get("id"):
                                        used_oids.add(str(obj.get("id")))
                    except ET.ParseError:
                        pass

        existing_rels = []
        used_rel_ids = set()
        if d_rels_raw:
            try:
                rroot = ET.fromstring(d_rels_raw)
                for r in rroot:
                    if assembly._local(r.tag) == "Relationship":
                        rid = r.get("Id") or ""
                        used_rel_ids.add(rid)
                        existing_rels.append((r.get("Target") or "", rid, r.get("Type") or ""))
            except ET.ParseError:
                pass

        # Compute destination plate grid origin from existing items on target_plate_num (or default stride)
        target_plate_num = int(target_plate_num)
        tpl = next((pl for pl in ms_root.findall("plate") if int(_get_meta(pl, "plater_id", 1)) == target_plate_num), None)
        if tpl is None:
            tpl = ET.SubElement(ms_root, "plate")
            _set_meta(tpl, "plater_id", str(target_plate_num))
            _set_meta(tpl, "plater_name", "Plate %d" % target_plate_num)

        dst_plate_oids = {str(_get_meta(mi, "object_id")) for mi in tpl.findall("model_instance") if _get_meta(mi, "object_id")}
        dst_items = [it for it in build_el if str(it.get("objectid")) in dst_plate_oids]
        dst_ms_objs = {str(o.get("id") or ""): o for o in ms_root.findall("object")}
        dst_ox, dst_oy = _resolve_plate_origin(target_plate_num, tpl, dst_items, ms_objs=dst_ms_objs, persist=False)

        # Allocate unique sub-model paths AND globally unique inner <object id>s inside each imported sub-model!
        extra_files = {}
        submodel_map = {}
        sub_oid_map = {}  # (rel_p, old_inner_oid) -> new_globally_unique_oid
        sub_seq = 0
        for rel_p, raw_bytes in needed_submodels.items():
            sub_seq += 1
            base = os.path.basename(rel_p)
            cand = "3D/Objects/imp_%d_%d_%s" % (self.revision + 1, sub_seq, base)
            while cand in d_names or cand in extra_files:
                sub_seq += 1
                cand = "3D/Objects/imp_%d_%d_%s" % (self.revision + 1, sub_seq, base)

            # Remap every <object id="..."> inside the external sub-model XML so it never collides
            # with existing destination sub-model object IDs in Bambu Studio's global object table!
            remapped_bytes = raw_bytes
            try:
                sm_root = ET.fromstring(raw_bytes)
                inner_map = {}
                for ch in sm_root:
                    if assembly._local(ch.tag) == "resources":
                        for obj in ch:
                            if assembly._local(obj.tag) == "object" and obj.get("id"):
                                old_inner = str(obj.get("id"))
                                new_inner = _next_numeric_id(used_oids)
                                used_oids.add(new_inner)
                                inner_map[old_inner] = new_inner
                                sub_oid_map[(rel_p, old_inner)] = new_inner
                                obj.set("id", new_inner)
                                for k in [k for k in obj.attrib if k == "UUID" or k.endswith("}UUID")]:
                                    obj.set(k, str(uuid.uuid4()))
                if inner_map:
                    for el in sm_root.iter():
                        if assembly._local(el.tag) == "component":
                            ref_id = str(el.get("objectid") or "")
                            if ref_id in inner_map:
                                el.set("objectid", inner_map[ref_id])
                    remapped_bytes = ET.tostring(sm_root, encoding="utf-8", xml_declaration=True)
            except ET.ParseError:
                pass

            extra_files[cand] = remapped_bytes
            submodel_map[rel_p] = "/" + cand
            rel_idx = len(existing_rels) + 1
            rid = "rel-imp-%d-%d" % (self.revision + 1, rel_idx)
            while rid in used_rel_ids:
                rel_idx += 1
                rid = "rel-imp-%d-%d" % (self.revision + 1, rel_idx)
            used_rel_ids.add(rid)
            existing_rels.append(("/" + cand, rid, "http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"))

        if submodel_map:
            rel_lines = [
                '<?xml version="1.0" encoding="UTF-8"?>',
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
            ]
            for tgt, rid, rtype in existing_rels:
                rel_lines.append(' <Relationship Target="%s" Id="%s" Type="%s"/>' % (tgt, rid, rtype))
            rel_lines.append("</Relationships>")
            extra_files["3D/_rels/3dmodel.model.rels"] = ("\n".join(rel_lines) + "\n").encode("utf-8")

        # Remap top-level object IDs cleanly (globally unique across destination 3dmodel + all sub-models)
        oid_map = {}
        for old_oid in sorted(all_src_oids):
            new_oid = _next_numeric_id(used_oids)
            used_oids.add(new_oid)
            oid_map[old_oid] = new_oid

        def _refresh_uuid(elem):
            for k in [k for k in elem.attrib if k == "UUID" or k.endswith("}UUID")]:
                elem.set(k, str(uuid.uuid4()))
            if not any(k == "UUID" or k.endswith("}UUID") for k in elem.attrib):
                elem.set("{%s}UUID" % NS_PROD, str(uuid.uuid4()))

        # Copy <object> definitions into destination <resources>, tracking part sub-ID remaps per object
        obj_part_id_remap = {}  # old_top_oid -> {old_sub_id: new_sub_id}
        for old_oid, new_oid in oid_map.items():
            if old_oid not in s_res_by_oid:
                continue
            obj_copy = copy.deepcopy(s_res_by_oid[old_oid])
            obj_copy.set("id", new_oid)
            _refresh_uuid(obj_copy)
            pmap = {}
            for el in obj_copy.iter():
                if assembly._local(el.tag) == "component":
                    _refresh_uuid(el)
                    p_key = next((k for k in el.attrib if k == "path" or k.endswith("}path")), None)
                    if p_key:
                        old_rel = el.get(p_key).lstrip("/")
                        old_comp_oid = str(el.get("objectid") or "")
                        if old_rel in submodel_map:
                            el.set(p_key, submodel_map[old_rel])
                        if (old_rel, old_comp_oid) in sub_oid_map:
                            new_comp_oid = sub_oid_map[(old_rel, old_comp_oid)]
                            el.set("objectid", new_comp_oid)
                            pmap[old_comp_oid] = new_comp_oid
                    else:
                        ref_oid = str(el.get("objectid") or "")
                        if ref_oid in oid_map:
                            el.set("objectid", oid_map[ref_oid])
                            pmap[ref_oid] = oid_map[ref_oid]
            obj_part_id_remap[old_oid] = pmap
            res_el.append(obj_copy)

        # Copy top-level <item> elements, model_settings <object>, and plate <model_instance>
        dx, dy = dst_ox - src_ox, dst_oy - src_oy
        imported_count = 0
        max_ext_needed = 1
        for old_oid in top_oids:
            if old_oid not in oid_map or old_oid not in s_build_by_oid:
                continue
            new_oid = oid_map[old_oid]
            it_copy = copy.deepcopy(s_build_by_oid[old_oid])
            it_copy.set("objectid", new_oid)
            _refresh_uuid(it_copy)
            m = assembly._parse_3mf_transform(it_copy.get("transform"))
            m[3] += dx
            m[7] += dy
            it_copy.set("transform", _format_3mf_transform(m))
            build_el.append(it_copy)

            if old_oid in s_ms_by_oid:
                ms_copy = copy.deepcopy(s_ms_by_oid[old_oid])
                ms_copy.set("id", new_oid)
                _del_meta(ms_copy, "bam_hidden")
                _del_meta(ms_copy, "bam_parked")
                pmap = obj_part_id_remap.get(old_oid) or {}
                for pt_el in ms_copy.findall("part"):
                    old_pid = str(pt_el.get("id") or "")
                    if old_pid in pmap:
                        pt_el.set("id", pmap[old_pid])
                    if pt_el.get("uuid") is not None:
                        pt_el.set("uuid", str(uuid.uuid4()))
                ext_s = _get_meta(ms_copy, "extruder")
                if ext_s and str(ext_s).isdigit():
                    max_ext_needed = max(max_ext_needed, int(ext_s))
                ms_root.append(ms_copy)
            else:
                ms_new = ET.SubElement(ms_root, "object", {"id": new_oid})
                p_info = part_by_oid.get(old_oid) or {}
                _set_meta(ms_new, "name", p_info.get("name") or ("Imported %s" % new_oid))

            mi = ET.SubElement(tpl, "model_instance")
            _set_meta(mi, "object_id", new_oid)
            _set_meta(mi, "instance_id", "0")
            imported_count += 1

        # Pad destination filament arrays if imported objects reference higher extruder indices
        cfg_changed = False
        if max_ext_needed > 1 and isinstance(cfg, dict):
            s_cols = s_cfg.get("filament_colour") or []
            s_types = s_cfg.get("filament_type") or []
            d_cols = list(cfg.get("filament_colour") or [])
            d_types = list(cfg.get("filament_type") or [])
            if len(d_cols) < max_ext_needed:
                while len(d_cols) < max_ext_needed:
                    idx = len(d_cols)
                    d_cols.append(s_cols[idx] if idx < len(s_cols) else "#808080")
                cfg["filament_colour"] = d_cols
                cfg_changed = True
            if len(d_types) < max_ext_needed:
                while len(d_types) < max_ext_needed:
                    idx = len(d_types)
                    d_types.append(s_types[idx] if idx < len(s_types) else "PLA")
                cfg["filament_type"] = d_types
                cfg_changed = True

        rev = self._commit_xml(
            "Import %d part(s) onto Plate %d" % (imported_count, target_plate_num),
            model_root=model_root, ms_root=ms_root,
            cfg=(cfg if cfg_changed else None),
            invalidate_plates=[target_plate_num],
            extra_files=extra_files,
            push_undo=push_undo,
            refresh_thumbs=([] if (auto_pack and imported_count > 0) else [target_plate_num]),
        )

        if auto_pack and imported_count > 0:
            # Pack destination plate cleanly; collapse the extra intermediate undo snapshot so 1 Undo reverts both!
            pack_res = self.consolidate(
                plate_nums=[target_plate_num],
                spacing_mm=spacing_mm, add_brim=add_brim, auto_rotate=auto_rotate,
                split_by_material=split_by_material, split_by_color=split_by_color,
                bed_mm=bed_mm, exclude_mm=exclude_mm,
            )
            if push_undo and len(self.undo_stack) >= 2:
                # Drop the intermediate pre-pack snapshot while keeping the pre-import snapshot!
                self._cleanup_entry(self.undo_stack.pop())
            pack_res["imported"] = imported_count
            pack_res["plates_before"] = 2
            return pack_res

        return {
            "ok": True,
            "imported": imported_count,
            "plates_before": 2,
            "plates_after": 1,
            "plate_nums": [target_plate_num],
            "utilization_pct": 0,
            "revision": rev,
        }

    def consolidate(self, plate_nums=None, part_ids=None, spacing_mm=4.0, add_brim=False,
                    auto_rotate=True, split_by_material=True, split_by_color=False,
                    bed_mm=layout.DEFAULT_BED_MM, exclude_mm=layout.DEFAULT_EXCLUDE_MM):
        """Pack parts from specified plates (or all plates) onto the fewest possible plates."""
        plates_info = assembly.inspect_3mf_plates(self.working_path)
        target_pnums = [int(x) for x in plate_nums] if plate_nums else [p["plate_num"] for p in plates_info]
        if not target_pnums:
            target_pnums = [1]

        all_parts = []
        part_src_plate = {}
        want_pids = set(part_ids) if part_ids else None
        for pn in target_pnums:
            for p in self.get_plate_parts(pn):
                if want_pids and not _part_matches_ids(p, want_pids):
                    continue
                if not p.get("hidden") and not p.get("parked"):
                    all_parts.append(p)
                    part_src_plate[p["id"]] = pn

        if not all_parts:
            if len(target_pnums) > 1:
                model_root, _, _, ms_root, _ = self._read_xml_state()
                keep_pn = target_pnums[0]
                drop_set = set(target_pnums[1:])
                dropped = []
                for pl in list(ms_root.findall("plate")):
                    pn_i = int(_get_meta(pl, "plater_id", 1))
                    if pn_i in drop_set and len(pl.findall("model_instance")) == 0:
                        ms_root.remove(pl)
                        dropped.append(pn_i)
                if dropped:
                    rev = self._commit_xml(
                        "Consolidate %d -> 1 empty plate" % len(target_pnums),
                        model_root=model_root, ms_root=ms_root,
                        invalidate_plates=set(target_pnums),
                    )
                    return {
                        "ok": True,
                        "plates_before": len(target_pnums),
                        "plates_after": max(1, len(target_pnums) - len(dropped)),
                        "plate_nums": [keep_pn],
                        "utilization_pct": 0,
                        "revision": rev,
                    }
            return {"ok": True, "plates_before": len(target_pnums), "plates_after": len(target_pnums),
                    "plate_nums": [target_pnums[0]], "utilization_pct": 0, "revision": self.revision}

        packed = layout.pack_parts(
            all_parts, bed_mm=bed_mm, exclude_mm=exclude_mm,
            spacing_mm=spacing_mm, add_brim=add_brim, auto_rotate=auto_rotate,
            split_by_material=split_by_material, split_by_color=split_by_color,
        )

        model_root, _, build_el, ms_root, _ = self._read_xml_state()
        build_by_oid = {str(it.get("objectid")): it for it in build_el}
        part_by_pid = {p["id"]: p for p in all_parts}
        moved_oids = {str(p.get("object_id") or "") for p in all_parts}

        # Measure actual pre-consolidation plate grid origin per source plate
        src_origins = {}
        c_ms_objs = {str(o.get("id") or ""): o for o in ms_root.findall("object")}
        for pl in ms_root.findall("plate"):
            pn_i = int(_get_meta(pl, "plater_id", 1))
            pl_oids = {str(_get_meta(mi, "object_id")) for mi in pl.findall("model_instance") if _get_meta(mi, "object_id")}
            pl_items = [build_by_oid[o] for o in pl_oids if o in build_by_oid]
            if pl_items:
                src_origins[pn_i] = _resolve_plate_origin(pn_i, pl, pl_items, ms_objs=c_ms_objs, persist=False)

        # Remove moved objects from their old plates & prune stale empty plates before allocating overflow plates
        for pl in ms_root.findall("plate"):
            for mi in list(pl.findall("model_instance")):
                if str(_get_meta(mi, "object_id")) in moved_oids:
                    pl.remove(mi)
        for pl in list(ms_root.findall("plate")):
            pn_i = int(_get_meta(pl, "plater_id", 1))
            if pn_i not in target_pnums and len(pl.findall("model_instance")) == 0:
                ms_root.remove(pl)

        # Assign packed groups into target_pnums (allocating lowest unused plate numbers for overflow)
        plate_els = {int(_get_meta(pl, "plater_id", i)): pl for i, pl in enumerate(ms_root.findall("plate"), 1)}
        dest_pnums = list(target_pnums)
        used_plate_nums = set(plate_els.keys()) | set(dest_pnums)
        while len(dest_pnums) < len(packed):
            nxt = _alloc_lowest_unused_plate_num(used_plate_nums)
            used_plate_nums.add(nxt)
            dest_pnums.append(nxt)

        used_pnums = []
        seen_placed_oids = set()
        pre_thumbs = {}
        moved_objects = []
        for idx, pl_data in enumerate(packed):
            pn = dest_pnums[idx]
            used_pnums.append(pn)
            if pn not in plate_els:
                pl = ET.SubElement(ms_root, "plate")
                _set_meta(pl, "plater_id", str(pn))
                _set_meta(pl, "plater_name", "Plate %d" % pn)
                plate_els[pn] = pl
            tpl = plate_els[pn]
            dst_ox, dst_oy = _plate_grid_origin(pn)
            thumb_objs = []
            for item_pos in pl_data["items"]:
                p = part_by_pid[item_pos["part_id"]]
                oid = str(p.get("object_id") or "")
                if oid and oid in seen_placed_oids:
                    continue
                if oid:
                    seen_placed_oids.add(oid)
                src_pn = part_src_plate[p["id"]]
                src_ox, src_oy = src_origins.get(src_pn, _plate_grid_origin(src_pn))
                if oid in build_by_oid:
                    cur_m = assembly._parse_3mf_transform(build_by_oid[oid].get("transform"))
                    cx = float(p["center"][0]) + src_ox
                    cy = float(p["center"][1]) + src_oy
                    m = assembly._mat_mul(_mat_translate(-cx, -cy, 0.0), cur_m)
                    if abs(float(item_pos["rot_z_deg"])) > 1e-6:
                        m = assembly._mat_mul(_mat_rot_z(item_pos["rot_z_deg"]), m)
                    m = assembly._mat_mul(_mat_translate(item_pos["x_mm"] + dst_ox, item_pos["y_mm"] + dst_oy, 0.0), m)
                    build_by_oid[oid].set("transform", _format_3mf_transform(m))
                mi = ET.SubElement(tpl, "model_instance")
                _set_meta(mi, "object_id", oid)
                _set_meta(mi, "instance_id", "0")
                moved_objects.append({
                    "object_id": oid,
                    "part_ids": list(p.get("part_ids") or [p["id"]]),
                    "old_bbox": list(p.get("bbox") or []),
                    "old_cx": float(p["center"][0]),
                    "old_cy": float(p["center"][1]),
                    "new_cx": float(item_pos["x_mm"]),
                    "new_cy": float(item_pos["y_mm"]),
                    "rot_z_deg": float(item_pos["rot_z_deg"] or 0.0),
                    "old_plate_num": int(src_pn),
                    "new_plate_num": int(pn),
                })
                thumb_objs.append(_transform_obj_2d_for_thumb(p, item_pos["x_mm"], item_pos["y_mm"], item_pos["rot_z_deg"]))
            png = _render_plate_thumb_png(thumb_objs, bed_mm=bed_mm)
            if png:
                pre_thumbs[pn] = png

        # Prune now-empty plates that were part of target_pnums
        for pl in list(ms_root.findall("plate")):
            pn = int(_get_meta(pl, "plater_id", 1))
            if pn in target_pnums and pn not in used_pnums and len(pl.findall("model_instance")) == 0:
                ms_root.remove(pl)

        rev = self._commit_xml(
            "Consolidate %d -> %d plate(s)" % (len(target_pnums), len(used_pnums)),
            model_root=model_root, ms_root=ms_root,
            invalidate_plates=set(target_pnums) | set(used_pnums),
            refresh_thumbs=set(used_pnums),
            pre_rendered_thumbs=pre_thumbs,
        )
        util = packed[0]["utilization_pct"] if packed else 0
        return {
            "ok": True,
            "plates_before": len(target_pnums),
            "plates_after": len(used_pnums),
            "plate_nums": used_pnums,
            "utilization_pct": util,
            "moved_objects": moved_objects,
            "revision": rev,
        }

    def autofix_plate(self, plate_num, issue_part_ids=None, bed_mm=layout.DEFAULT_BED_MM,
                      exclude_mm=layout.DEFAULT_EXCLUDE_MM, known_parts=None, refresh_thumbs=None,
                      defer_disk=False):
        parts = list(known_parts) if known_parts is not None else self.get_plate_parts(plate_num)
        fixes = layout.compute_autofix_transforms(
            parts, issue_part_ids=issue_part_ids, bed_mm=bed_mm, exclude_mm=exclude_mm,
        )
        if not fixes:
            return {"ok": True, "fixed": 0, "revision": self.revision}
        res = self.transform_parts(
            plate_num, fixes, bed_mm=bed_mm,
            known_parts=parts, refresh_thumbs=refresh_thumbs, defer_disk=defer_disk,
        )
        res["fixed"] = len(fixes)
        return res
