"""Shared filament catalog, personal spool inventory, and live AMS spool reader.

Catalog discovery order (compatible with Open Filament Database / bambu-rfid JSON schema):
  1. $FILAMENT_CATALOG_DIR (if set)
  2. ~/.local/share/filament-catalog
  3. ~/code/bambu-rfid/tools/catalogs (if present)
  4. Built-in Bambu Lab starter palette (always merged as fallback so bam-agent works standalone)

Personal owned spools live in ~/.config/bam-agent/my-spools.json (override with BAM_AGENT_SPOOLS).
Live AMS slots A1..A4 are read from cloud-status.json without touching Bambu Studio.
"""
import json
import os
import re
import time

DEFAULT_SPOOLS_PATH = os.path.expanduser("~/.config/bam-agent/my-spools.json")
SHARED_CATALOG_DIR = os.path.expanduser("~/.local/share/filament-catalog")
CLOUD_STATUS_PATH = os.environ.get("BAMBU_CLOUD_STATUS") or os.path.expanduser(
    "~/Library/Application Support/printer-gateway/cloud-status.json"
)

# PBR material presets used by the 3D Assembly Color Studio (tuned for realistic FDM layer roughness)
FINISH_PRESETS = {
    "matte":       {"roughness": 0.90, "metalness": 0.00, "clearcoat": 0.00, "opacity": 1.0},
    "satin":       {"roughness": 0.66, "metalness": 0.00, "clearcoat": 0.00, "opacity": 1.0},
    "gloss":       {"roughness": 0.34, "metalness": 0.02, "clearcoat": 0.30, "opacity": 1.0},
    "silk":        {"roughness": 0.28, "metalness": 0.42, "clearcoat": 0.45, "opacity": 1.0},
    "metal":       {"roughness": 0.36, "metalness": 0.62, "clearcoat": 0.20, "opacity": 1.0},
    "sparkle":     {"roughness": 0.44, "metalness": 0.28, "clearcoat": 0.20, "opacity": 1.0},
    "wood":        {"roughness": 0.92, "metalness": 0.00, "clearcoat": 0.00, "opacity": 1.0},
    "translucent": {"roughness": 0.26, "metalness": 0.00, "clearcoat": 0.25, "opacity": 0.68},
    "tpu":         {"roughness": 0.72, "metalness": 0.00, "clearcoat": 0.04, "opacity": 1.0},
}

# Built-in curated starter palette (Bambu Lab popular PLA/PETG/ASA colors)
BUILTIN_FILAMENTS = [
    ("Bambu Lab", "PLA", "PLA Basic", "Jade White", "#FFFFFF"),
    ("Bambu Lab", "PLA", "PLA Basic", "Black", "#161616"),
    ("Bambu Lab", "PLA", "PLA Basic", "Light Gray", "#D1D3D5"),
    ("Bambu Lab", "PLA", "PLA Basic", "Gray", "#8E9089"),
    ("Bambu Lab", "PLA", "PLA Basic", "Dark Gray", "#545454"),
    ("Bambu Lab", "PLA", "PLA Basic", "Silver", "#A6A9AA"),
    ("Bambu Lab", "PLA", "PLA Basic", "Red", "#C12E1F"),
    ("Bambu Lab", "PLA", "PLA Basic", "Orange", "#FF6A13"),
    ("Bambu Lab", "PLA", "PLA Basic", "Sunflower Yellow", "#FEC600"),
    ("Bambu Lab", "PLA", "PLA Basic", "Bambu Green", "#00AE42"),
    ("Bambu Lab", "PLA", "PLA Basic", "Mistletoe Green", "#3F8E43"),
    ("Bambu Lab", "PLA", "PLA Basic", "Turquoise", "#00B1B7"),
    ("Bambu Lab", "PLA", "PLA Basic", "Cyan", "#0086D6"),
    ("Bambu Lab", "PLA", "PLA Basic", "Blue", "#0A2989"),
    ("Bambu Lab", "PLA", "PLA Basic", "Cobalt Blue", "#0056B8"),
    ("Bambu Lab", "PLA", "PLA Basic", "Purple", "#5E43B7"),
    ("Bambu Lab", "PLA", "PLA Basic", "Magenta", "#EC008C"),
    ("Bambu Lab", "PLA", "PLA Basic", "Beige", "#F7E6DE"),
    ("Bambu Lab", "PLA", "PLA Basic", "Brown", "#9D432C"),
    ("Bambu Lab", "PLA", "PLA Basic", "Gold", "#E4BD68"),
    ("Bambu Lab", "PLA", "PLA Matte", "Ivory White", "#FFFFFF"),
    ("Bambu Lab", "PLA", "PLA Matte", "Bone White", "#CBC6B8"),
    ("Bambu Lab", "PLA", "PLA Matte", "Ash Gray", "#9B9EA0"),
    ("Bambu Lab", "PLA", "PLA Matte", "Charcoal", "#242424"),
    ("Bambu Lab", "PLA", "PLA Matte", "Terracotta", "#B15533"),
    ("Bambu Lab", "PLA", "PLA Matte", "Latte Brown", "#D3B7A7"),
    ("Bambu Lab", "PLA", "PLA Matte", "Dark Brown", "#7D6556"),
    ("Bambu Lab", "PLA", "PLA Matte", "Scarlet Red", "#DE4343"),
    ("Bambu Lab", "PLA", "PLA Matte", "Mandarin Orange", "#F99963"),
    ("Bambu Lab", "PLA", "PLA Matte", "Lemon Yellow", "#F7D959"),
    ("Bambu Lab", "PLA", "PLA Matte", "Grass Green", "#61C680"),
    ("Bambu Lab", "PLA", "PLA Matte", "Dark Green", "#68724D"),
    ("Bambu Lab", "PLA", "PLA Matte", "Ice Blue", "#A3D8E1"),
    ("Bambu Lab", "PLA", "PLA Matte", "Marine Blue", "#0078BF"),
    ("Bambu Lab", "PLA", "PLA Matte", "Dark Blue", "#042F56"),
    ("Bambu Lab", "PLA", "PLA Matte", "Lilac Purple", "#AE96D4"),
    ("Bambu Lab", "PLA", "PLA Matte", "Sakura Pink", "#E8AFCF"),
    ("Bambu Lab", "PLA", "PLA Silk", "Gold", "#F4A925"),
    ("Bambu Lab", "PLA", "PLA Silk", "Silver", "#C8C8C8"),
    ("Bambu Lab", "PLA", "PLA Silk", "Copper", "#B66E45"),
    ("Bambu Lab", "PLA", "PLA Silk", "Blue", "#008BDA"),
    ("Bambu Lab", "PLA", "PLA Metal", "Iron Gray Metallic", "#43403D"),
    ("Bambu Lab", "PLA", "PLA Metal", "Iridium Gold Metallic", "#B39B84"),
    ("Bambu Lab", "PLA", "PLA Metal", "Cobalt Blue Metallic", "#39699E"),
    ("Bambu Lab", "PETG", "PETG HF", "Black", "#161616"),
    ("Bambu Lab", "PETG", "PETG HF", "White", "#FFFFFF"),
    ("Bambu Lab", "PETG", "PETG HF", "Gray", "#ADB1B2"),
    ("Bambu Lab", "PETG", "PETG HF", "Orange", "#F75403"),
    ("Bambu Lab", "PETG", "PETG HF", "Blue", "#002E96"),
    ("Bambu Lab", "ASA", "ASA", "Black", "#161616"),
    ("Bambu Lab", "ASA", "ASA", "White", "#FFFAF2"),
    ("Bambu Lab", "ASA", "ASA", "Gray", "#8A949E"),
    ("Bambu Lab", "TPU", "TPU 95A HF", "Black", "#161616"),
    ("Bambu Lab", "TPU", "TPU 95A HF", "Gray", "#939393"),
]


def normalize_hex(h, fallback="#888888"):
    s = re.sub(r"[^0-9A-Fa-f]", "", str(h or ""))
    if len(s) >= 6:
        return "#" + s[:6].upper()
    if len(s) == 3:
        return "#" + "".join(c * 2 for c in s).upper()
    return fallback


def infer_finish(filament="", material="", color=""):
    blob = ("%s %s %s" % (filament, material, color)).lower()
    if "translucent" in blob or "transparent" in blob or "clear" in blob:
        return "translucent"
    if "silk" in blob:
        return "silk"
    if "metal" in blob or "metallic" in blob or "copper" in blob or "bronze" in blob or "brass" in blob:
        return "metal"
    if "sparkle" in blob or "galaxy" in blob or "glitter" in blob:
        return "sparkle"
    if "wood" in blob or "oak" in blob or "walnut" in blob:
        return "wood"
    if "matte" in blob or "cf" in blob or "carbon" in blob or "marble" in blob:
        return "matte"
    if "tpu" in blob:
        return "tpu"
    if "petg" in blob:
        return "gloss"
    return "satin"


def _make_id(brand, material, filament, color):
    raw = "%s|%s|%s|%s" % (brand, material, filament, color)
    return re.sub(r"[^a-z0-9]+", "-", raw.lower()).strip("-")


def catalog_dirs():
    """Return candidate directories for shared Open Filament Database JSON catalogs."""
    dirs = []
    env_dir = os.environ.get("FILAMENT_CATALOG_DIR")
    if env_dir:
        dirs.append(os.path.expanduser(env_dir))
    dirs.append(SHARED_CATALOG_DIR)
    dirs.append(os.path.expanduser("~/code/bambu-rfid/tools/catalogs"))
    seen = []
    for d in dirs:
        ap = os.path.abspath(d)
        if ap not in seen and os.path.isdir(ap):
            seen.append(ap)
    return seen


def load_catalog(extra_dirs=None):
    """Load deduplicated filament catalog merging shared JSON catalogs, manual_overrides, and built-ins."""
    by_key = {}       # (brand_l, mat_l, fil_l, color_l) -> record
    override_map = {} # (brand_l, mat_l, color_l) -> (priority, hex, source)
    sources = []

    dirs = list(extra_dirs or []) + catalog_dirs()
    for d in dirs:
        ov_path = os.path.join(d, "manual_overrides.json")
        if os.path.isfile(ov_path):
            try:
                recs = json.loads(open(ov_path, encoding="utf-8").read()).get("records") or []
                for r in recs:
                    k = (str(r.get("brand", "")).lower().replace(" 3d", ""),
                         str(r.get("material", "")).lower(),
                         str(r.get("color", "")).lower())
                    pr = int(r.get("priority", 50))
                    if k not in override_map or pr >= override_map[k][0]:
                        override_map[k] = (pr, normalize_hex(r.get("color_hex")), r.get("source") or "override")
            except (OSError, ValueError):
                pass

    def add_record(brand, material, filament, color, hex_col, source="builtin", finish=None):
        hx = normalize_hex(hex_col)
        ov_k = (brand.lower().replace(" 3d", ""), material.lower(), color.lower())
        if ov_k in override_map:
            hx = override_map[ov_k][1]
            source = override_map[ov_k][2]
        rec = {
            "id": _make_id(brand, material, filament, color),
            "brand": brand,
            "material": material,
            "filament": filament or material,
            "color": color,
            "color_hex": hx,
            "finish": finish or infer_finish(filament, material, color),
            "source": source,
        }
        k = (brand.lower(), material.lower(), (filament or material).lower(), color.lower())
        if k not in by_key:
            by_key[k] = rec

    # 1. Built-in Bambu Lab starter palette first
    for brand, mat, fil, col, hx in BUILTIN_FILAMENTS:
        add_record(brand, mat, fil, col, hx, source="builtin")

    # 2. Shared JSON catalog files (merged.json and any other *.json except manual_overrides.json)
    for d in dirs:
        for fn in sorted(os.listdir(d)):
            if not fn.endswith(".json") or fn == "manual_overrides.json":
                continue
            p = os.path.join(d, fn)
            try:
                data = json.loads(open(p, encoding="utf-8").read())
            except (OSError, ValueError):
                continue
            recs = data.get("records") if isinstance(data, dict) else (data if isinstance(data, list) else [])
            if not isinstance(recs, list):
                continue
            sources.append(p)
            for r in recs:
                if not isinstance(r, dict) or not r.get("color_hex") or not r.get("color"):
                    continue
                add_record(
                    str(r.get("brand") or "Unknown"),
                    str(r.get("material") or "PLA"),
                    str(r.get("filament") or r.get("material") or "PLA"),
                    str(r.get("color")),
                    r.get("color_hex"),
                    source=str(r.get("source") or fn),
                    finish=r.get("finish"),
                )

    records = sorted(by_key.values(), key=lambda r: (r["brand"].lower(), r["material"].lower(),
                                                      r["filament"].lower(), r["color"].lower()))
    brands = sorted({r["brand"] for r in records})
    materials = sorted({r["material"] for r in records})
    return {
        "count": len(records),
        "brands": brands,
        "materials": materials,
        "sources": sources,
        "finish_presets": FINISH_PRESETS,
        "records": records,
    }


def spools_path():
    return os.path.expanduser(os.environ.get("BAM_AGENT_SPOOLS") or DEFAULT_SPOOLS_PATH)


def load_my_spools(path=None):
    p = path or spools_path()
    try:
        data = json.loads(open(p, encoding="utf-8").read())
        spools = data.get("spools") if isinstance(data, dict) else []
        if not isinstance(spools, list):
            return []
        out = []
        for s in spools:
            if not isinstance(s, dict) or not s.get("color_hex"):
                continue
            brand = str(s.get("brand") or "Custom")
            mat = str(s.get("material") or "PLA")
            fil = str(s.get("filament") or mat)
            col = str(s.get("color") or "Unnamed")
            out.append({
                "id": str(s.get("id") or _make_id(brand, mat, fil, col)),
                "brand": brand,
                "material": mat,
                "filament": fil,
                "color": col,
                "color_hex": normalize_hex(s.get("color_hex")),
                "finish": s.get("finish") if s.get("finish") in FINISH_PRESETS else infer_finish(fil, mat, col),
                "notes": str(s.get("notes") or ""),
            })
        return out
    except (OSError, ValueError):
        return []


def save_my_spools(spools, path=None):
    p = path or spools_path()
    os.makedirs(os.path.dirname(p), exist_ok=True)
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({"spools": spools, "updated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z")}, f, indent=2)
        f.write("\n")
    os.replace(tmp, p)
    return p


def load_ams_spools(status_path=None):
    """Read live AMS slots A1..A4 from cloud-status.json (best effort; returns [] when offline)."""
    p = status_path or CLOUD_STATUS_PATH
    try:
        c = json.loads(open(p, encoding="utf-8").read())
    except (OSError, ValueError):
        return []
    pr = c.get("print") if isinstance(c, dict) else None
    if not isinstance(pr, dict):
        return []
    ams = pr.get("ams") or {}
    out = []
    for unit in ams.get("ams") or []:
        for tr in unit.get("tray") or []:
            tid = tr.get("id")
            try:
                slot_i = int(tid)
            except (TypeError, ValueError):
                continue
            ttype = tr.get("tray_type") or ""
            tcol = tr.get("tray_color") or ""
            if not ttype and not tcol:
                continue
            sub = tr.get("tray_sub_brands") or ttype
            out.append({
                "id": "ams-A%d" % (slot_i + 1),
                "ams_slot": "A%d" % (slot_i + 1),
                "brand": "AMS A%d" % (slot_i + 1),
                "material": ttype or "PLA",
                "filament": sub or ttype or "PLA",
                "color": sub or ("Slot A%d" % (slot_i + 1)),
                "color_hex": normalize_hex(tcol[:6]),
                "finish": infer_finish(sub, ttype, ""),
                "remain_pct": tr.get("remain"),
                "tray_info_idx": tr.get("tray_info_idx") or "",
            })
    return out
