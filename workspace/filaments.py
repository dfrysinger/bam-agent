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
import threading
import time

from cloud import status_store

DEFAULT_SPOOLS_PATH = os.path.expanduser("~/.config/bam-agent/my-spools.json")
SHARED_CATALOG_DIR = os.path.expanduser("~/.local/share/filament-catalog")
_DEFAULT_CLOUD_STATUS_PATH = status_store.status_file()
CLOUD_STATUS_PATH = _DEFAULT_CLOUD_STATUS_PATH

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
                with open(ov_path, encoding="utf-8") as fh:
                    recs = json.load(fh).get("records") or []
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
                with open(p, encoding="utf-8") as fh:
                    data = json.load(fh)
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
        with open(p, encoding="utf-8") as fh:
            data = json.load(fh)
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
    os.makedirs(os.path.dirname(os.path.abspath(p)) or ".", exist_ok=True)
    tmp = "%s.tmp.%d.%d" % (p, os.getpid(), threading.get_ident())
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({"spools": spools, "updated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z")}, f, indent=2)
        f.write("\n")
    os.replace(tmp, p)
    return p


def load_ams_spools(status_path=None):
    """Read live AMS slots A1..A4 from cloud-status.json (best effort; returns [] when offline)."""
    p = status_path or (
        CLOUD_STATUS_PATH if CLOUD_STATUS_PATH != _DEFAULT_CLOUD_STATUS_PATH else status_store.status_file()
    )
    c = status_store.read_status_json(p)
    if c is None:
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
                "remain_g": remain_pct_to_grams(tr.get("remain")),
                "is_rfid": bool(tr.get("tag_uid") and str(tr.get("tag_uid")) not in ("0000000000000000", "0")),
                "tray_info_idx": tr.get("tray_info_idx") or "",
            })
    return out


# --- Phase 1: BambuStudio Filament Profile Indexer, AMS Overrides & Auto-Matcher ---

DEFAULT_OVERRIDES_PATH = os.path.expanduser("~/.bam-agent/ams_overrides.json")
_PROFILE_CACHE = {"key": None, "profiles": [], "by_filament_id": {}}


def remain_pct_to_grams(remain, spool_g=1000.0):
    """Convert Bambu RFID remain % (0..100) to estimated grams.

    Bambu reports remain = -1 (or None) for non-RFID / unknown-weight spools.
    Always return None for negative or missing values so UI displays blank grams
    and never raises a false low-filament warning.
    """
    if remain is None or isinstance(remain, bool):
        return None
    try:
        val = float(remain)
    except (TypeError, ValueError):
        return None
    if val < 0.0:
        return None
    return int(round((min(100.0, val) / 100.0) * spool_g))


def _first_scalar(val):
    if isinstance(val, list):
        return val[0] if val else None
    return val


def _bambu_profile_dirs(data_dirs=None):
    """Locate BambuStudio system & user filament profile directories without hardcoding usernames."""
    if data_dirs is not None:
        return [(os.path.abspath(d), src) for d, src in data_dirs if d and os.path.isdir(d)]

    out = []
    env_dir = os.environ.get("BAM_STUDIO_DATA_DIR")
    base_data = os.path.expanduser(env_dir) if env_dir else os.path.expanduser(
        "~/Library/Application Support/BambuStudio"
    )
    sys_dir = os.path.join(base_data, "system", "BBL", "filament")
    if os.path.isdir(sys_dir):
        out.append((sys_dir, "system"))
    app_res = "/Applications/BambuStudio.app/Contents/Resources/profiles/BBL/filament"
    if os.path.isdir(app_res) and not out:
        out.append((app_res, "system"))

    user_root = os.path.join(base_data, "user")
    if os.path.isdir(user_root):
        for sub in sorted(os.listdir(user_root)):
            fdir = os.path.join(user_root, sub, "filament")
            if os.path.isdir(fdir):
                out.append((fdir, "user"))
    return out


def _resolve_profile_chain(name, raw_by_name, seen=None):
    if seen is None:
        seen = set()
    if not name or name in seen or name not in raw_by_name:
        return {}
    seen.add(name)
    entry = raw_by_name[name]
    merged = {}
    for inc in entry.get("include") or ():
        if isinstance(inc, str) and inc in raw_by_name:
            merged.update(_resolve_profile_chain(inc, raw_by_name, seen))
    parent = entry.get("inherits")
    if isinstance(parent, str) and parent:
        merged.update(_resolve_profile_chain(parent, raw_by_name, seen))
    merged.update(entry)
    return merged


def load_bambu_profiles(material=None, data_dirs=None, force_refresh=False):
    """Index & flatten BambuStudio system + user filament profiles, optionally filtered by material."""
    dirs = _bambu_profile_dirs(data_dirs=data_dirs)
    sig_parts = []
    for d, src in dirs:
        try:
            sig_parts.append((d, src, int(os.stat(d).st_mtime), len(os.listdir(d))))
        except OSError:
            pass
    cache_key = tuple(sig_parts)

    if not force_refresh and data_dirs is None and _PROFILE_CACHE["key"] == cache_key and _PROFILE_CACHE["profiles"]:
        profiles = _PROFILE_CACHE["profiles"]
    else:
        raw_by_name = {}
        meta_by_name = {}
        for d, src in dirs:
            for root_dir, _, files in os.walk(d):
                for fn in sorted(files):
                    if not fn.endswith(".json"):
                        continue
                    fp = os.path.join(root_dir, fn)
                    try:
                        with open(fp, encoding="utf-8") as fh:
                            data = json.load(fh)
                    except (OSError, ValueError):
                        continue
                    if not isinstance(data, dict):
                        continue
                    if data.get("type") not in (None, "filament"):
                        continue
                    nm = str(data.get("name") or os.path.splitext(fn)[0])
                    raw_by_name[nm] = data
                    meta_by_name[nm] = (fp, src)

        profiles = []
        for nm, raw in sorted(raw_by_name.items()):
            inst = raw.get("instantiation")
            if str(inst).lower() == "false":
                continue
            resolved = _resolve_profile_chain(nm, raw_by_name)
            mat = str(_first_scalar(resolved.get("filament_type")) or "").strip().upper()
            if not mat:
                # Infer from name if base did not specify
                for cand in ("ASA", "ABS", "PETG", "TPU", "PLA", "PA", "PC"):
                    if re.search(r"\b" + cand + r"\b", nm, re.I):
                        mat = cand
                        break
            if not mat:
                mat = "PLA"
            noz = _first_scalar(resolved.get("nozzle_temperature"))
            bed = _first_scalar(resolved.get("textured_plate_temp")) or _first_scalar(resolved.get("hot_plate_temp"))
            mvs = _first_scalar(resolved.get("filament_max_volumetric_speed"))
            vendor = str(_first_scalar(resolved.get("filament_vendor")) or "").strip()
            fp, src = meta_by_name[nm]
            pid = re.sub(r"[^a-z0-9]+", "-", ("%s-%s" % (src, nm)).lower()).strip("-")
            profiles.append({
                "id": pid,
                "name": nm,
                "material": mat,
                "vendor": vendor or ("User" if src == "user" else "Bambu"),
                "nozzle_temp": int(round(float(noz))) if noz not in (None, "") else None,
                "bed_temp": int(round(float(bed))) if bed not in (None, "") else None,
                "max_volumetric_speed": round(float(mvs), 1) if mvs not in (None, "") else None,
                "source": src,
                "path": fp,
                "resolved": resolved,
            })
        # User profiles first, then alphabetical
        profiles.sort(key=lambda p: (0 if p["source"] == "user" else 1, p["name"].lower()))
        by_fid = {}
        # Prefer stock system profiles for tray_info_idx lookup so user variants that inherit a base
        # filament_id (e.g. "Bambu PLA Basic - Aux Fan Off" inheriting GFA00) don't mislabel stock spools.
        for want_src in ("system", "user"):
            for p in profiles:
                if p.get("source") != want_src:
                    continue
                fid = str(_first_scalar((p.get("resolved") or {}).get("filament_id")) or "").strip()
                if not fid or fid in by_fid:
                    continue
                clean_nm = re.sub(r"\s*@BBL\b.*$", "", str(p.get("name") or "")).strip()
                by_fid[fid] = clean_nm or p.get("name") or fid
        if data_dirs is None:
            _PROFILE_CACHE["key"] = cache_key
            _PROFILE_CACHE["profiles"] = profiles
            _PROFILE_CACHE["by_filament_id"] = by_fid

    if material and str(material).strip().upper() != "ALL":
        want = str(material).strip().upper()
        return [p for p in profiles if p["material"].upper().startswith(want)]
    return list(profiles)


def resolve_tray_info_profile(tray_info_idx, data_dirs=None):
    """Map a Bambu AMS `tray_info_idx` (e.g. 'GFSNL04', 'GFA00') to a clean profile name."""
    fid = str(tray_info_idx or "").strip()
    if not fid:
        return None
    if data_dirs is not None:
        profs = load_bambu_profiles(data_dirs=data_dirs)
        for want_src in ("system", "user"):
            for p in profs:
                if p.get("source") != want_src:
                    continue
                pfid = str(_first_scalar((p.get("resolved") or {}).get("filament_id")) or "").strip()
                if pfid == fid:
                    return re.sub(r"\s*@BBL\b.*$", "", str(p.get("name") or "")).strip() or p.get("name")
        return None
    if not _PROFILE_CACHE["profiles"]:
        load_bambu_profiles()
    return _PROFILE_CACHE["by_filament_id"].get(fid)


def write_resolved_filament_json(profile, out_path):
    """Write a flattened BambuStudio filament JSON suitable for CLI `--load-filaments`."""
    resolved = dict(profile.get("resolved") or {})
    resolved["type"] = "filament"
    resolved["name"] = profile.get("name") or resolved.get("name") or "Custom Filament"
    resolved["from"] = "User"
    resolved["instantiation"] = "true"
    resolved.pop("inherits", None)
    resolved.pop("include", None)
    os.makedirs(os.path.dirname(os.path.abspath(out_path)) or ".", exist_ok=True)
    tmp = "%s.tmp.%d.%d" % (out_path, os.getpid(), threading.get_ident())
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(resolved, f, indent=2)
    os.replace(tmp, out_path)
    return out_path


def overrides_path():
    return os.path.expanduser(os.environ.get("BAM_AMS_OVERRIDES") or DEFAULT_OVERRIDES_PATH)


def load_ams_overrides(path=None):
    p = path or overrides_path()
    try:
        with open(p, encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_ams_override(printer_id, slot, override_data, path=None):
    """Persist a per-printer AMS/EXT slot override (RFID profile override or non-RFID full spool)."""
    p = path or overrides_path()
    all_ov = load_ams_overrides(p)
    pr_map = all_ov.setdefault(str(printer_id), {})
    slot_key = str(slot).upper()
    rec = dict(override_data)
    rec["slot"] = slot_key
    rec["updated_at"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    pr_map[slot_key] = rec
    os.makedirs(os.path.dirname(os.path.abspath(p)) or ".", exist_ok=True)
    tmp = "%s.tmp.%d.%d" % (p, os.getpid(), threading.get_ident())
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(all_ov, f, indent=2)
        f.write("\n")
    os.replace(tmp, p)
    return rec


def apply_ams_overrides(trays, printer_id, overrides=None):
    """Merge local overrides onto live/cached trays without erasing RFID color or remaining grams."""
    ov_map = (overrides if overrides is not None else load_ams_overrides()).get(str(printer_id)) or {}
    by_slot = {}
    out = []
    for t in trays:
        rec = dict(t)
        slot = str(rec.get("slot") or rec.get("ams_slot") or "").upper()
        rec["slot"] = slot
        rec["remain_g"] = remain_pct_to_grams(rec.get("remain_pct") if "remain_pct" in rec else rec.get("remain"))
        ov = ov_map.get(slot)
        if ov:
            if rec.get("is_rfid"):
                # RFID tray: override ONLY profile binding, preserving live RFID color, material, & grams!
                if ov.get("profile_id"):
                    rec["profile_id"] = ov["profile_id"]
                if ov.get("profile_name"):
                    rec["profile_name"] = ov["profile_name"]
                if ov.get("profile_path"):
                    rec["profile_path"] = ov["profile_path"]
            else:
                # Non-RFID / EXT tray: full editable profile + material + color + name
                for k in ("profile_id", "profile_name", "profile_path", "material", "name"):
                    if ov.get(k):
                        rec[k] = ov[k]
                if ov.get("color_hex"):
                    rec["color_hex"] = normalize_hex(ov["color_hex"])
        detected = resolve_tray_info_profile(rec.get("tray_info_idx"))
        if detected:
            rec["detected_profile"] = detected
        rec["display_profile"] = rec.get("profile_name") or detected or rec.get("name") or rec.get("material")
        by_slot[slot] = rec
        out.append(rec)

    # Ensure EXT tray always appears even if not present in AMS list
    if "EXT" not in by_slot:
        ov = ov_map.get("EXT") or {}
        ext_name = ov.get("name") or "External Spool"
        ext_prof = ov.get("profile_name")
        out.append({
            "slot": "EXT",
            "name": ext_name,
            "material": ov.get("material") or "PLA",
            "color_hex": normalize_hex(ov.get("color_hex") or "#49556B"),
            "remain_g": None,
            "is_rfid": False,
            "profile_id": ov.get("profile_id"),
            "profile_name": ext_prof,
            "profile_path": ov.get("profile_path"),
            "display_profile": ext_prof or ext_name,
        })
    return out


def _hex_to_lab(h):
    c = normalize_hex(h)[1:]
    r = int(c[0:2], 16) / 255.0
    g = int(c[2:4], 16) / 255.0
    b = int(c[4:6], 16) / 255.0
    r = ((r + 0.055) / 1.055) ** 2.4 if r > 0.04045 else r / 12.92
    g = ((g + 0.055) / 1.055) ** 2.4 if g > 0.04045 else g / 12.92
    b = ((b + 0.055) / 1.055) ** 2.4 if b > 0.04045 else b / 12.92
    x = (r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047
    y = (r * 0.2126729 + g * 0.7151522 + b * 0.0721750) / 1.00000
    z = (r * 0.0193339 + g * 0.1191920 + b * 0.9503041) / 1.08883
    f = lambda t: (t ** (1.0 / 3.0)) if t > 0.008856 else (7.787 * t + 16.0 / 116.0)
    fx, fy, fz = f(x), f(y), f(z)
    return (116.0 * fy - 16.0, 500.0 * (fx - fy), 200.0 * (fy - fz))


def _color_delta_e(h1, h2):
    l1, a1, b1 = _hex_to_lab(h1)
    l2, a2, b2 = _hex_to_lab(h2)
    return ((l1 - l2) ** 2 + (a1 - a2) ** 2 + (b1 - b2) ** 2) ** 0.5


def filament_identity(mf):
    """Return canonical (filament_id, slot_key, model_idx) derived from 1-indexed extruder/filament ID."""
    fid = None
    for k in ("filament_id", "extruder"):
        val = (mf or {}).get(k)
        if val is not None and not isinstance(val, bool):
            try:
                n = int(val)
                if n >= 1:
                    fid = n
                    break
            except (TypeError, ValueError):
                pass
    raw_sk = str((mf or {}).get("slot_key") or "").strip()
    if fid is None and raw_sk:
        m = re.match(r"^fil_(\d+)$", raw_sk)
        if m and int(m.group(1)) >= 1:
            fid = int(m.group(1))
    if fid is None:
        raw_midx = (mf or {}).get("model_idx", 0)
        try:
            fid = max(1, int(raw_midx) + 1)
        except (TypeError, ValueError):
            fid = 1
    slot_key = raw_sk or ("fil_%d" % fid)
    return fid, slot_key, fid - 1


def auto_match_filaments(model_filaments, trays, manual_picks=None):
    """Map each model filament to its best AMS/EXT tray with Gestalt warning flags.

    - Matching-material trays rank above incompatible-material trays.
    - Color mismatch `!` flag appears ONLY for unconfirmed auto-picks with perceptual
      CIELAB delta-E > 34 (so close neutral shades like white vs light-grey do not warn,
      while distinct colors or white vs black do; suppressed on manual slot pick).
    - Low-weight red `⚠` appears ONLY when remain_g is known (not None) and remain_g < needed_g.
    """
    manual = manual_picks or {}
    results = []
    for mf in model_filaments:
        filament_id, slot_key, midx = filament_identity(mf)
        m_mat = str(mf.get("material") or "PLA").upper()
        m_hex = normalize_hex(mf.get("hex") or mf.get("color_hex") or "#888888")
        needed_g = float(mf.get("total_g") or mf.get("needed_g") or 0.0)

        picked_slot = manual.get(slot_key)
        if not picked_slot:
            picked_slot = manual.get(str(midx)) or manual.get(midx)
        is_manual = bool(picked_slot)

        ranked = []
        for t in trays:
            t_mat = str(t.get("material") or "PLA").upper()
            mat_match = t_mat.startswith(m_mat) or m_mat.startswith(t_mat)
            dist = _color_delta_e(m_hex, t.get("color_hex") or "#888888")
            ranked.append((0 if mat_match else 1, 0 if t.get("slot") != "EXT" else 1, dist, t, mat_match))
        ranked.sort(key=lambda x: (x[0], x[1], x[2]))

        chosen = None
        mat_match = False
        color_dist = 999.0
        if is_manual:
            for _, _, dist, t, mm in ranked:
                if str(t.get("slot")).upper() == str(picked_slot).upper():
                    chosen, mat_match, color_dist = t, mm, dist
                    break
        if chosen is None and ranked:
            _, _, color_dist, chosen, mat_match = ranked[0]
            is_manual = False

        remain_g = chosen.get("remain_g") if chosen else None
        low_weight = (remain_g is not None) and (needed_g > 0.0) and (remain_g < needed_g)
        color_mismatch_warn = (not is_manual) and (color_dist > 34.0)
        material_mismatch_warn = not mat_match

        results.append({
            "slot_key": slot_key,
            "filament_id": filament_id,
            "model_idx": midx,
            "model_name": mf.get("name") or m_mat,
            "model_material": m_mat,
            "model_hex": m_hex,
            "needed_g": round(needed_g, 1),
            "slot": chosen.get("slot") if chosen else "EXT",
            "tray": chosen,
            "manual": is_manual,
            "material_match": mat_match,
            "material_mismatch_warn": material_mismatch_warn,
            "color_mismatch_warn": color_mismatch_warn,
            "low_weight_warn": low_weight,
            "options": [
                {
                    "slot": t.get("slot"),
                    "name": t.get("name") or t.get("color") or t.get("slot"),
                    "material": t.get("material"),
                    "color_hex": t.get("color_hex"),
                    "remain_g": t.get("remain_g"),
                    "compatible": mm,
                    "requires_reslice": not mm,
                    "profile_id": t.get("profile_id"),
                    "profile_name": t.get("profile_name"),
                    "profile_path": t.get("profile_path"),
                    "detected_profile": t.get("detected_profile"),
                    "display_profile": t.get("display_profile"),
                }
                for _, _, _, t, mm in ranked
            ],
        })
    return results
