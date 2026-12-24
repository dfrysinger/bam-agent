"""Headless slicing and 3MF/STL inspection through Bambu Studio's official CLI.

Uses `/Applications/BambuStudio.app/Contents/MacOS/BambuStudio` directly (never touches the running GUI
window, never steals focus, works alongside `single_instance: true`).

Exporting with `--slice <plate> --min-save --export-3mf` produces a pure gcode `.gcode.3mf` (empty
3D/<resources>, single sliced plate + thumbnails + filament metadata) that Bambu Studio opens directly
on the Preview tab with "Print plate" already enabled — eliminating both GUI thumbnail-strip plate
selection and GUI Cmd+R slicing.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import xml.etree.ElementTree as ET
import zipfile

APP_PATH = os.environ.get("BSGUI_APP") or "/Applications/BambuStudio.app"
BINARY = os.environ.get("BSGUI_CLI") or os.path.join(APP_PATH, "Contents/MacOS/BambuStudio")


class SlicerError(Exception):
    def __init__(self, msg, exit_code=6, conflict=None):
        super().__init__(msg)
        self.exit_code = exit_code
        self.conflict = conflict


class SliceCancelledError(SlicerError):
    def __init__(self, msg="Slice cancelled"):
        super().__init__(msg, exit_code=130)


def plate_names(path):
    """{plate number: name} from the 3MF's model_settings.config (names may be empty)."""
    try:
        with zipfile.ZipFile(path) as z:
            cfg = z.read("Metadata/model_settings.config").decode("utf-8", "replace")
    except (KeyError, zipfile.BadZipFile, OSError):
        return {}
    out = {}
    for blk in re.findall(r"<plate>(.*?)</plate>", cfg, re.S):
        n = re.search(r'key="plater_id" value="(\d+)"', blk)
        nm = re.search(r'key="plater_name" value="([^"]*)"', blk)
        if n:
            out[int(n.group(1))] = (nm.group(1).strip() if nm else "")
    return out


def sliced_plates(path):
    """{plate number: total_layers_or_None} for every plate gcode already embedded in the 3MF."""
    out = {}
    try:
        with zipfile.ZipFile(path) as z:
            for n in z.namelist():
                m = re.fullmatch(r"Metadata/plate_(\d+)\.gcode", n)
                if not m:
                    continue
                pid = int(m.group(1))
                with z.open(n) as f:
                    lm = re.search(rb"; total layer number: (\d+)", f.read(8192))
                out[pid] = int(lm.group(1)) if lm else None
    except (zipfile.BadZipFile, OSError):
        pass
    return out


def is_min_save(path):
    """True when `path` is a pure sliced `.gcode.3mf` (no 3D/Objects/* and exactly one embedded plate gcode).
    Bambu Studio opens these directly on Preview with "Print plate" already enabled."""
    try:
        with zipfile.ZipFile(path) as z:
            names = z.namelist()
    except (zipfile.BadZipFile, OSError):
        return False
    has_objects = any(n.startswith("3D/Objects/") for n in names)
    gcodes = [n for n in names if re.fullmatch(r"Metadata/plate_\d+\.gcode", n)]
    return (not has_objects) and len(gcodes) == 1


def _fmt_duration(sec):
    if sec is None:
        return None
    s = int(round(sec))
    h, rem = divmod(s, 3600)
    m, s = divmod(rem, 60)
    if h:
        return "%dh%dm%ds" % (h, m, s)
    return "%dm%ds" % (m, s)


def info(path, timeout=60):
    """Inspect a .3mf / .gcode.3mf / .stl headlessly: plates, embedded layers, and BambuStudio --info metrics."""
    path = os.path.abspath(path)
    if not os.path.isfile(path):
        raise SlicerError("no such file: %s" % path, exit_code=64)
    plates = plate_names(path)
    sliced = sliced_plates(path)
    out = {
        "file": path,
        "plates": [{"plate": k, "name": v, "sliced": k in sliced, "layers": sliced.get(k)}
                   for k, v in sorted(plates.items())],
        "plate_count": len(plates),
        "is_min_save": is_min_save(path),
        "model": {},
    }
    if os.path.isfile(BINARY):
        p = subprocess.run([BINARY, "--info", path], capture_output=True, text=True, timeout=timeout)
        if p.returncode == 0:
            for line in (p.stdout or "").splitlines():
                m = re.match(r"\s*([A-Za-z0-9_]+)\s*=\s*(.+?)\s*$", line)
                if not m:
                    continue
                k, v = m.group(1), m.group(2)
                if v in ("yes", "no"):
                    out["model"][k] = (v == "yes")
                else:
                    try:
                        out["model"][k] = int(v) if re.fullmatch(r"-?\d+", v) else round(float(v), 3)
                    except ValueError:
                        out["model"][k] = v
    return out


def _sanitize_3mf_for_cli(src_path, target_plate, out_dir):
    """Strip empty other plates and ensure contiguous 1..K plater_ids for BambuStudio CLI.

    BambuStudio CLI's bbs_3mf.cpp rejects .3mf archives whose <plate> plater_ids have gaps
    (e.g. 1,2,3,7..13 after deleting middle plates) with 'invalid plate index', and rejects
    archives with empty plates. Returns (cli_input_path, cli_plate_num, is_temp_copy).
    """
    if not str(src_path).lower().endswith(".3mf"):
        return src_path, int(target_plate), False
    try:
        with zipfile.ZipFile(src_path, "r") as zin:
            if "Metadata/model_settings.config" not in zin.namelist():
                return src_path, int(target_plate), False
            ms_raw = zin.read("Metadata/model_settings.config")
            root = ET.fromstring(ms_raw)
            plates = root.findall("plate")
            if not plates:
                return src_path, int(target_plate), False

            parsed = []
            for idx, pl in enumerate(plates, 1):
                pid_el = next((m for m in pl.findall("metadata") if m.get("key") == "plater_id"), None)
                try:
                    pnum = int(pid_el.get("value")) if pid_el is not None and pid_el.get("value") else idx
                except ValueError:
                    pnum = idx
                has_items = len(pl.findall("model_instance")) > 0
                parsed.append((pnum, has_items, pl, pid_el))

            orig_nums = [p[0] for p in parsed]
            has_gaps = orig_nums != list(range(1, len(parsed) + 1))
            has_other_empty = any((not p[1]) and p[0] != int(target_plate) for p in parsed)
            if not has_gaps and not has_other_empty:
                return src_path, int(target_plate), False

            kept = [p for p in parsed if p[1] or p[0] == int(target_plate)]
            if not kept:
                return src_path, int(target_plate), False

            for pl in list(plates):
                root.remove(pl)
            cli_plate = int(target_plate)
            for new_idx, (old_num, _, pl, pid_el) in enumerate(kept, 1):
                if pid_el is None:
                    pid_el = ET.SubElement(pl, "metadata", {"key": "plater_id", "value": str(new_idx)})
                else:
                    pid_el.set("value", str(new_idx))
                if old_num == int(target_plate):
                    cli_plate = new_idx
                root.append(pl)

            new_ms = ET.tostring(root, encoding="utf-8", xml_declaration=True)
            tmp_in = os.path.join(out_dir, "_cli_sanitized_input.3mf")
            with zipfile.ZipFile(tmp_in, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=1) as zout:
                for info in zin.infolist():
                    if info.filename == "Metadata/model_settings.config":
                        zout.writestr(info.filename, new_ms, compress_type=zipfile.ZIP_DEFLATED, compresslevel=1)
                    else:
                        zout.writestr(info.filename, zin.read(info.filename), compress_type=zipfile.ZIP_DEFLATED, compresslevel=1)
            return tmp_in, cli_plate, True
    except Exception:
        return src_path, int(target_plate), False


def _remap_exported_plate_num(out_abs, src_pnum, dst_pnum):
    """If CLI sliced under a contiguous temp plate index != target_plate, remap plate_N entries back."""
    if int(src_pnum) == int(dst_pnum) or not os.path.isfile(out_abs):
        return
    src_prefix = "Metadata/plate_%d." % int(src_pnum)
    dst_prefix = "Metadata/plate_%d." % int(dst_pnum)
    tmp_out = out_abs + ".remap.tmp"
    try:
        with zipfile.ZipFile(out_abs, "r") as zin, zipfile.ZipFile(tmp_out, "w", compression=zipfile.ZIP_DEFLATED) as zout:
            for info in zin.infolist():
                fn = info.filename
                data = zin.read(fn)
                if fn.startswith(src_prefix):
                    fn = dst_prefix + fn[len(src_prefix):]
                elif fn == "Metadata/model_settings.config":
                    try:
                        root = ET.fromstring(data)
                        for pl in root.findall("plate"):
                            pid_el = next((m for m in pl.findall("metadata") if m.get("key") == "plater_id"), None)
                            if pid_el is not None and pid_el.get("value") == str(int(src_pnum)):
                                pid_el.set("value", str(int(dst_pnum)))
                                for m in pl.findall("metadata"):
                                    v = m.get("value") or ""
                                    if src_prefix in v:
                                        m.set("value", v.replace(src_prefix, dst_prefix))
                        data = ET.tostring(root, encoding="utf-8", xml_declaration=True)
                    except ET.ParseError:
                        pass
                elif fn == "Metadata/slice_info.config":
                    try:
                        root = ET.fromstring(data)
                        for pl in root.findall("plate"):
                            idx_el = next((m for m in pl.findall("metadata") if m.get("key") == "index"), None)
                            if idx_el is not None and idx_el.get("value") == str(int(src_pnum)):
                                idx_el.set("value", str(int(dst_pnum)))
                        data = ET.tostring(root, encoding="utf-8", xml_declaration=True)
                    except ET.ParseError:
                        pass
                zout.writestr(fn, data)
        os.replace(tmp_out, out_abs)
    except Exception:
        try:
            if os.path.isfile(tmp_out):
                os.remove(tmp_out)
        except OSError:
            pass


def _bambu_system_profile_dir():
    """Return BambuStudio's bundled BBL system profile directory on this host, if present."""
    cands = [
        os.path.join(os.path.expanduser("~"), "Library", "Application Support", "BambuStudio", "system", "BBL"),
        os.path.join(os.path.expanduser("~"), ".config", "BambuStudio", "system", "BBL"),
    ]
    for c in cands:
        if os.path.isdir(c):
            return c
    return None


def _load_bambu_preset_chain(sys_dir, kind, preset_name):
    """Resolve and merge a BambuStudio system JSON inheritance chain (`machine`, `process`, or `filament`)."""
    folder = os.path.join(sys_dir, kind)
    if not os.path.isdir(folder):
        return {}
    by_name = {}
    for fn in os.listdir(folder):
        if not fn.endswith(".json"):
            continue
        try:
            with open(os.path.join(folder, fn), "r", encoding="utf-8") as f:
                d = json.load(f)
            if isinstance(d, dict) and d.get("name"):
                by_name[d["name"]] = d
        except Exception:
            pass
    chain = []
    cur = preset_name
    seen = set()
    while cur and cur not in seen and cur in by_name:
        seen.add(cur)
        d = by_name[cur]
        chain.append(d)
        cur = d.get("inherits")
    merged = {}
    for d in reversed(chain):
        merged.update(d)
    for meta_k in (
        "type", "name", "from", "instantiation", "inherits",
        "setting_id", "filament_id", "compatible_printers",
        "compatible_prints", "compatible_prints_condition",
        "compatible_printers_condition",
    ):
        merged.pop(meta_k, None)
    return merged


def _import_workspace_modules():
    """Lazily import workspace.threemf and workspace.plate_ops (repo-relative fallback if needed)."""
    try:
        from workspace import plate_ops, threemf
        return threemf, plate_ops
    except ImportError:
        repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        if repo_root not in sys.path:
            sys.path.insert(0, repo_root)
        try:
            from workspace import plate_ops, threemf
            return threemf, plate_ops
        except ImportError:
            return None, None


def _fallback_validate_3mf_zip(path):
    """Minimal fail-closed ZIP safety check when workspace.threemf is unavailable."""
    ap = os.path.abspath(os.path.expanduser(path))
    if not os.path.isfile(ap) or not zipfile.is_zipfile(ap):
        raise SlicerError("not a valid .3mf ZIP archive: %s" % path, exit_code=64)
    with zipfile.ZipFile(ap, "r") as z:
        infos = z.infolist()
        if len(infos) > 2000:
            raise SlicerError("archive exceeds max entry count", exit_code=64)
        total_bytes = 0
        for info in infos:
            fn = info.filename
            norm = os.path.normpath(fn).replace("\\", "/")
            if fn.startswith("/") or fn.startswith("\\") or norm.startswith("..") or "/../" in ("/" + norm + "/"):
                raise SlicerError("unsafe archive path traversal: %s" % fn, exit_code=64)
            if ((info.external_attr >> 16) & 0o170000) == 0o120000:
                raise SlicerError("symlinks forbidden in archive: %s" % fn, exit_code=64)
            total_bytes += info.file_size
            if total_bytes > 1024 * 1024 * 1024:
                raise SlicerError("archive exceeds max uncompressed size (1 GB)", exit_code=64)
            if info.file_size >= 1024 * 1024:
                comp = max(1, int(info.compress_size or 0))
                if (info.file_size / comp) > 100.0:
                    raise SlicerError("suspicious zip compression ratio in entry: %s" % fn, exit_code=64)
        if "3D/3dmodel.model" not in set(z.namelist()):
            raise SlicerError("invalid .3mf archive: missing 3D/3dmodel.model", exit_code=64)


# Additional canonical BambuStudio CLI bed-type enum strings outside BamStudio's 4-entry UI Bed Picker
# (so genuine MakerWorld / BambuStudio Cool Plate .3mf files still slice while non-canonical UI labels fail closed).
CLI_EXTRA_BED_TYPES = frozenset({"Cool Plate", "Textured Cool Plate", "Smooth Cool Plate"})


def _validate_bed_type_value(bed_type, valid_bed_types, label):
    if valid_bed_types is not None and bed_type not in valid_bed_types:
        raise SlicerError(
            "non-canonical %s %r; expected one of %s" % (label, bed_type, ", ".join(sorted(valid_bed_types))),
            exit_code=64,
        )


def _build_promoted_project_settings(sys_dir, orig_cfg, mach_name, proc_name, fil_name, default_bed_type=None):
    """Build a complete BambuStudio project_settings.config dict from bundled system preset chains."""
    raw_cols = orig_cfg.get("filament_colour") if isinstance(orig_cfg.get("filament_colour"), list) else []
    raw_types = orig_cfg.get("filament_type") if isinstance(orig_cfg.get("filament_type"), list) else []
    n_slots = max(1, len(raw_cols), len(raw_types))

    m = _load_bambu_preset_chain(sys_dir, "machine", mach_name)
    p = _load_bambu_preset_chain(sys_dir, "process", proc_name)
    f = _load_bambu_preset_chain(sys_dir, "filament", fil_name)
    cfg = {}
    cfg.update(m)
    cfg.update(p)
    for k, v in f.items():
        if isinstance(v, list) and len(v) == 1:
            cfg[k] = v * n_slots
        else:
            cfg[k] = v
    cfg["printer_settings_id"] = mach_name
    cfg["print_settings_id"] = proc_name
    cfg["nozzle_volume_type"] = ["Standard"]
    cfg["filament_settings_id"] = [fil_name] * n_slots
    if raw_cols:
        cfg["filament_colour"] = list(raw_cols)
    if raw_types:
        cfg["filament_type"] = list(raw_types)
    pt_val = orig_cfg.get("enable_prime_tower")
    cfg["enable_prime_tower"] = str(pt_val) if pt_val is not None else "1"
    for pt_k in ("wipe_tower_x", "wipe_tower_y", "prime_tower_width", "prime_tower_brim_width"):
        if orig_cfg.get(pt_k) is not None:
            cfg[pt_k] = orig_cfg[pt_k]
    if orig_cfg.get("curr_bed_type"):
        cfg["curr_bed_type"] = orig_cfg["curr_bed_type"]
    elif default_bed_type:
        cfg["curr_bed_type"] = default_bed_type
    return cfg, n_slots


def _default_cli_presets_for_unconfigured_3mf(path, out_dir, load_settings=None, load_filaments=None,
                                              default_bed_type=None):
    """When a minimal/synthetic .3mf (or raw .stl) lacks BambuStudio machine/filament presets,
    promote it into a complete BambuStudio project .3mf (256x256 bed, full presets, Bambu headers)
    AND supply bundled system defaults so BambuStudio CLI slices with `--arrange 0` at exact
    Model-view coordinates without clipping outer parts or segfaulting.

    Returns `(effective_input_path, settings_paths, filament_paths, orig_colors)`.
    """
    cfg = {}
    model_xml = ""
    is_3mf = str(path).lower().endswith(".3mf") and os.path.isfile(path)
    if is_3mf:
        try:
            with zipfile.ZipFile(path, "r") as z:
                names = set(z.namelist())
                if "Metadata/project_settings.config" in names:
                    cfg = json.loads(z.read("Metadata/project_settings.config").decode("utf-8", errors="replace"))
                if "3D/3dmodel.model" in names:
                    model_xml = z.read("3D/3dmodel.model").decode("utf-8", errors="replace")
        except Exception:
            cfg = {}
            model_xml = ""

    has_machine = bool(cfg.get("printer_settings_id") and cfg.get("nozzle_diameter"))
    has_fil_profiles = bool(cfg.get("filament_settings_id"))
    has_bambu_hdr = "BambuStudio:3mfVersion" in model_xml
    if has_machine and has_fil_profiles and (not is_3mf or has_bambu_hdr):
        return path, load_settings, load_filaments, []

    sys_dir = _bambu_system_profile_dir()
    if not sys_dir:
        return path, load_settings, load_filaments, []

    settings_out = list(load_settings or [])
    filaments_out = list(load_filaments or [])
    orig_colors = []

    mach_cands = [
        ("Bambu Lab P1S 0.4 nozzle", os.path.join(sys_dir, "machine", "Bambu Lab P1S 0.4 nozzle.json")),
        ("Bambu Lab X1 Carbon 0.4 nozzle", os.path.join(sys_dir, "machine", "Bambu Lab X1 Carbon 0.4 nozzle.json")),
        ("Bambu Lab A1 0.4 nozzle", os.path.join(sys_dir, "machine", "Bambu Lab A1 0.4 nozzle.json")),
    ]
    proc_cands = [
        ("0.20mm Standard @BBL X1C", os.path.join(sys_dir, "process", "0.20mm Standard @BBL X1C.json")),
        ("0.20mm Standard @BBL A1", os.path.join(sys_dir, "process", "0.20mm Standard @BBL A1.json")),
    ]
    fil_cands = [
        ("Bambu PLA Basic @BBL X1C", os.path.join(sys_dir, "filament", "Bambu PLA Basic @BBL X1C.json")),
        ("Generic PLA @BBL X1C", os.path.join(sys_dir, "filament", "Generic PLA @BBL X1C.json")),
        ("Bambu PLA Basic @BBL A1", os.path.join(sys_dir, "filament", "Bambu PLA Basic @BBL A1.json")),
    ]
    mach_pair = next(((n, p) for n, p in mach_cands if os.path.isfile(p)), None)
    proc_pair = next(((n, p) for n, p in proc_cands if os.path.isfile(p)), None)
    fil_pair = next(((n, p) for n, p in fil_cands if os.path.isfile(p)), None)

    promoted_path = path
    if is_3mf and mach_pair and proc_pair and fil_pair and (not has_machine or not has_bambu_hdr):
        try:
            # If the .3mf already has complete machine + filament profiles and only lacks the
            # BambuStudio:3mfVersion model XML header, preserve its embedded project_settings.config
            # verbatim instead of overwriting user/third-party presets with defaults.
            preserve_embedded_cfg = bool(has_machine and has_fil_profiles and cfg)
            full_cfg = None
            if not preserve_embedded_cfg:
                full_cfg, _ = _build_promoted_project_settings(
                    sys_dir, cfg, mach_pair[0], proc_pair[0], fil_pair[0], default_bed_type=default_bed_type,
                )
            new_model_xml = model_xml
            if new_model_xml and not has_bambu_hdr:
                m_start = new_model_xml.find("<model")
                m_end = new_model_xml.find(">", m_start) if m_start >= 0 else -1
                if m_end >= 0:
                    hdr = '\n  <metadata name="Application">BambuStudio-02.09.02.65</metadata>\n  <metadata name="BambuStudio:3mfVersion">1</metadata>'
                    new_model_xml = new_model_xml[:m_end + 1] + hdr + new_model_xml[m_end + 1:]
            tmp_promo = os.path.join(out_dir, "_cli_promoted_input.3mf")
            with zipfile.ZipFile(path, "r") as zin, zipfile.ZipFile(tmp_promo, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=1) as zout:
                wrote_cfg = False
                for info in zin.infolist():
                    if info.filename == "Metadata/project_settings.config" and full_cfg is not None:
                        zout.writestr(info.filename, json.dumps(full_cfg, indent=2).encode("utf-8"), compress_type=zipfile.ZIP_DEFLATED, compresslevel=1)
                        wrote_cfg = True
                    elif info.filename == "3D/3dmodel.model" and new_model_xml:
                        zout.writestr(info.filename, new_model_xml.encode("utf-8"), compress_type=zipfile.ZIP_DEFLATED, compresslevel=1)
                    else:
                        if info.filename == "Metadata/project_settings.config":
                            wrote_cfg = True
                        zout.writestr(info.filename, zin.read(info.filename), compress_type=zipfile.ZIP_DEFLATED, compresslevel=1)
                if not wrote_cfg and full_cfg is not None:
                    zout.writestr("Metadata/project_settings.config", json.dumps(full_cfg, indent=2).encode("utf-8"), compress_type=zipfile.ZIP_DEFLATED, compresslevel=1)
            promoted_path = tmp_promo
        except Exception:
            promoted_path = path

    if not settings_out and not has_machine and mach_pair and proc_pair:
        mach_p = mach_pair[1]
        proc_p = proc_pair[1]
        try:
            with open(proc_p, "r", encoding="utf-8") as f:
                pdata = json.load(f)
            if cfg.get("curr_bed_type"):
                pdata["curr_bed_type"] = cfg["curr_bed_type"]
            elif default_bed_type:
                pdata["curr_bed_type"] = default_bed_type
            pt_val = cfg.get("enable_prime_tower")
            pdata["enable_prime_tower"] = str(pt_val) if pt_val is not None else "1"
            patched_proc = os.path.join(out_dir, "_default_process.json")
            with open(patched_proc, "w", encoding="utf-8") as f:
                json.dump(pdata, f)
            proc_p = patched_proc
        except Exception:
            pass
        settings_out = [mach_p, proc_p]

    if not filaments_out and not has_fil_profiles and fil_pair:
        fil_p = fil_pair[1]
        raw_cols = cfg.get("filament_colour") if isinstance(cfg.get("filament_colour"), list) else []
        raw_types = cfg.get("filament_type") if isinstance(cfg.get("filament_type"), list) else []
        n_slots = max(1, len(raw_cols), len(raw_types))
        if raw_cols:
            orig_colors = list(raw_cols)
        if n_slots > 1:
            try:
                with open(fil_p, "r", encoding="utf-8") as f:
                    fbase = json.load(f)
                base_name = str(fbase.get("name") or fil_pair[0] or "Bambu PLA Basic @BBL X1C")
                base_fid = str(fbase.get("filament_id") or "GFA00")
                slot_paths = []
                for idx in range(n_slots):
                    fd = dict(fbase)
                    col = raw_cols[idx] if idx < len(raw_cols) and raw_cols[idx] else "#808080"
                    fd["name"] = "%s #%d" % (base_name, idx + 1)
                    fd["filament_id"] = "%s_%d" % (base_fid, idx + 1)
                    fd["default_filament_colour"] = [col]
                    fd["filament_colour"] = [col]
                    sp = os.path.join(out_dir, "_default_fil_%d.json" % idx)
                    with open(sp, "w", encoding="utf-8") as outf:
                        json.dump(fd, outf)
                    slot_paths.append(sp)
                filaments_out = slot_paths
            except Exception:
                filaments_out = [fil_p] * n_slots
        else:
            filaments_out = [fil_p]

    return promoted_path, (settings_out or None), (filaments_out or None), orig_colors


def _parse_cli_conflict(p_stdout, p_stderr, res=None):
    """Parse structured BambuStudio CLI gcode path conflict diagnostics (e.g. WipeTower collisions)."""
    blobs = [p_stderr or "", p_stdout or ""]
    if isinstance(res, dict) and res.get("error_string"):
        blobs.append(str(res["error_string"]))
    combined = "\n".join(blobs)
    m_wt = re.search(r"gcode path conflicts found between WipeTower and ([^\r\n]+)", combined, re.I)
    if m_wt:
        pname = m_wt.group(1).strip()
        return {
            "kind": "prime_tower_collision",
            "part_name": pname,
            "title": "%s · Collides with prime tower" % pname,
            "detail": "Collides with prime tower",
        }
    m_wt2 = re.search(r"gcode path conflicts found between ([^\r\n]+?) and WipeTower\b", combined, re.I)
    if m_wt2:
        pname = m_wt2.group(1).strip()
        return {
            "kind": "prime_tower_collision",
            "part_name": pname,
            "title": "%s · Collides with prime tower" % pname,
            "detail": "Collides with prime tower",
        }
    m_pair = re.search(r"gcode path conflicts found between ([^\r\n]+?) and ([^\r\n]+)", combined, re.I)
    if m_pair:
        pa, pb = m_pair.group(1).strip(), m_pair.group(2).strip()
        return {
            "kind": "part_collision",
            "part_name": pa,
            "other_name": pb,
            "title": "%s · Collides with %s" % (pa, pb),
            "detail": "G-code path conflicts with %s" % pb,
        }
    return None


def prepare_3mf_for_cli(path, plate, work_dir, expected_bed_type=None, load_settings=None, load_filaments=None):
    """Fail-closed gateway preparing an input .3mf/.stl for headless BambuStudio CLI slicing.

    1. Validates .3mf ZIP safety (zip-slip, symlinks, size bounds, 3D/3dmodel.model).
    2. Validates embedded `curr_bed_type` (and optional `expected_bed_type`) against canonical
       `workspace.plate_ops.BED_TYPES` so non-canonical UI labels fail closed (`exit_code=64`)
       instead of silently falling back to BambuStudio's 35 C Cool Plate.
    3. Sanitizes contiguous plate IDs and promotes minimal/generic .3mf files into full Bambu
       Studio projects inside `work_dir`.
    """
    path = os.path.abspath(os.path.expanduser(path))
    if not os.path.isfile(path):
        raise SlicerError("no such file: %s" % path, exit_code=64)

    threemf, plate_ops = _import_workspace_modules()
    valid_bed_types = (set(plate_ops.BED_TYPES) | CLI_EXTRA_BED_TYPES) if plate_ops is not None else None
    if expected_bed_type:
        _validate_bed_type_value(expected_bed_type, valid_bed_types, "expected_bed_type")

    is_3mf = str(path).lower().endswith(".3mf")
    if is_3mf:
        if threemf is not None:
            try:
                threemf.validate_3mf_zip(path)
            except (threemf.Unsafe3MFError, zipfile.BadZipFile, OSError) as exc:
                raise SlicerError("invalid .3mf archive: %s" % exc, exit_code=64)
        else:
            _fallback_validate_3mf_zip(path)

        try:
            with zipfile.ZipFile(path, "r") as zin:
                if "Metadata/project_settings.config" in zin.namelist():
                    raw_cfg = zin.read("Metadata/project_settings.config").decode("utf-8", errors="replace")
                    cfg = json.loads(raw_cfg)
                    if isinstance(cfg, dict):
                        embedded_bed = cfg.get("curr_bed_type")
                        if embedded_bed is not None and str(embedded_bed).strip() != "":
                            embedded_str = str(embedded_bed).strip()
                            _validate_bed_type_value(embedded_str, valid_bed_types, "curr_bed_type")
                            if expected_bed_type and embedded_str != expected_bed_type:
                                raise SlicerError(
                                    "embedded curr_bed_type %r does not match expected %r"
                                    % (embedded_str, expected_bed_type),
                                    exit_code=64,
                                )
        except SlicerError:
            raise
        except (ValueError, zipfile.BadZipFile, OSError) as exc:
            raise SlicerError("invalid Metadata/project_settings.config: %s" % exc, exit_code=64)

    cli_input_path, cli_plate, is_sanitized_copy = _sanitize_3mf_for_cli(path, plate, work_dir)
    cli_input_path, eff_settings, eff_filaments, orig_colors = _default_cli_presets_for_unconfigured_3mf(
        cli_input_path,
        work_dir,
        load_settings=load_settings,
        load_filaments=load_filaments,
        default_bed_type=expected_bed_type,
    )
    return {
        "input_path": cli_input_path,
        "cli_plate": cli_plate,
        "is_sanitized_copy": bool(is_sanitized_copy),
        "load_settings": eff_settings,
        "load_filaments": eff_filaments,
        "orig_colors": orig_colors,
    }


def _validate_3mf_input(path):
    """Fail-closed .3mf ZIP safety check before reading any archive entries."""
    if not str(path).lower().endswith(".3mf"):
        return
    threemf, _ = _import_workspace_modules()
    if threemf is not None:
        try:
            threemf.validate_3mf_zip(path)
        except (threemf.Unsafe3MFError, zipfile.BadZipFile, OSError) as exc:
            raise SlicerError("invalid .3mf archive: %s" % exc, exit_code=64)
    else:
        _fallback_validate_3mf_zip(path)


def verify_sliced_bed_type(gcode_3mf_path, expected_bed_type, plate_num=1):
    """Fail closed (`exit_code=6`) if sliced G-code emitted a missing or different bed type than requested."""
    if not expected_bed_type:
        return None, None
    threemf, _ = _import_workspace_modules()
    if threemf is not None:
        actual_bed, actual_temp = threemf.read_gcode_bed_type(gcode_3mf_path, plate_num=plate_num)
    else:
        actual_bed, actual_temp = None, None
    if not actual_bed:
        raise SlicerError(
            "Slicer output missing curr_bed_type metadata (requested %s)" % expected_bed_type,
            exit_code=6,
        )
    if actual_bed != expected_bed_type:
        temp_str = ("%dC" % actual_temp) if actual_temp is not None else "?C"
        raise SlicerError(
            "Slicer emitted %s (%s) instead of requested %s" % (actual_bed, temp_str, expected_bed_type),
            exit_code=6,
        )
    return actual_bed, actual_temp


def _format_cli_failure(res, p_stdout, p_stderr, res_err, p_rc):
    """Extract a concise, human-readable BambuStudio CLI failure reason (filtering macOS AppKit noise)."""
    conflict = _parse_cli_conflict(p_stdout, p_stderr, res=res)
    if conflict:
        if conflict["kind"] == "prime_tower_collision":
            return "Prime tower collides with %s" % conflict["part_name"]
        return conflict["title"]
    if res and res.get("error_string"):
        return str(res["error_string"]).strip()[:260]
    noise_tokens = (
        "ApplePersistenceIgnoreState",
        "savedState",
        "CoreText",
        "NSApplication",
        "Class ",
    )
    lines = []
    for blob in (p_stderr, p_stdout):
        for ln in (blob or "").splitlines():
            s = ln.strip()
            if not s or any(tok in s for tok in noise_tokens):
                continue
            lines.append(s)
    err_lines = [ln for ln in lines if "[error]" in ln.lower() or "error" in ln.lower() or "failed" in ln.lower()]
    if err_lines:
        msg = err_lines[-1]
    elif lines:
        msg = lines[-1]
    elif res_err:
        msg = res_err
    else:
        msg = ""
    sig_note = " (crashed/SIGSEGV)" if p_rc in (139, -11) else (f" (exit {p_rc})" if p_rc not in (0, None) else "")
    if msg:
        return (msg + sig_note)[:260]
    return ("exit %d%s" % (p_rc, sig_note)).strip()


def _restore_exported_filament_colours(out_abs, orig_colors):
    """Preserve input .3mf filament_colour palette when fallback system filaments were auto-injected."""
    if not orig_colors or not os.path.isfile(out_abs):
        return
    tmp_out = out_abs + ".col.tmp"
    try:
        with zipfile.ZipFile(out_abs, "r") as zin:
            if "Metadata/project_settings.config" not in zin.namelist():
                return
            cfg = json.loads(zin.read("Metadata/project_settings.config").decode("utf-8", errors="replace"))
            cur_cols = cfg.get("filament_colour") if isinstance(cfg.get("filament_colour"), list) else []
            if len(cur_cols) >= len(orig_colors):
                return
            cfg["filament_colour"] = list(orig_colors)
            new_cfg = json.dumps(cfg, indent=2).encode("utf-8")
            with zipfile.ZipFile(tmp_out, "w", compression=zipfile.ZIP_DEFLATED) as zout:
                for info in zin.infolist():
                    if info.filename == "Metadata/project_settings.config":
                        zout.writestr(info.filename, new_cfg)
                    else:
                        zout.writestr(info, zin.read(info.filename))
        os.replace(tmp_out, out_abs)
    except Exception:
        try:
            if os.path.isfile(tmp_out):
                os.remove(tmp_out)
        except OSError:
            pass


def slice_file(path, plate=None, out_path=None, timelapse=False, min_save=True, skip_objects=None,
               load_filaments=None, load_settings=None, progress_cb=None, timeout=300, cancel_event=None,
               expected_bed_type=None):
    """Slice one plate of `path` headlessly with BambuStudio CLI.

    Returns dict with output `file`, `plate`, `plate_name`, `layers`, `estimated_seconds`, `estimated_time`,
    `filaments`, `objects`, `warnings`, and `temp_dir` (non-None only when caller did not provide `out_path`).
    """
    path = os.path.abspath(path)
    if not os.path.isfile(path):
        raise SlicerError("no such file: %s" % path, exit_code=64)
    if not os.path.isfile(BINARY):
        raise SlicerError("Bambu Studio CLI binary not found at %s" % BINARY, exit_code=3)

    if load_settings:
        for p in load_settings:
            if not p or not os.path.isfile(p):
                raise SlicerError("settings file not found: %r" % (p,), exit_code=64)
    if load_filaments:
        for p in load_filaments:
            if not p or not os.path.isfile(p):
                raise SlicerError("filament file not found: %r" % (p,), exit_code=64)

    _validate_3mf_input(path)
    names = plate_names(path)
    if len(names) > 1:
        if plate is None:
            raise SlicerError("the file has %d plates; say which (--plate N)" % len(names), exit_code=64)
        if plate not in names:
            raise SlicerError("the file has plates %s, not %d" % (sorted(names), plate), exit_code=64)
        target_plate = plate
    elif len(names) == 1:
        target_plate = sorted(names)[0]
    else:
        target_plate = plate or 1

    temp_dir = None
    if out_path:
        out_abs = os.path.abspath(os.path.expanduser(out_path))
        out_dir = os.path.dirname(out_abs) or "."
        os.makedirs(out_dir, exist_ok=True)
        out_name = os.path.basename(out_abs)
    else:
        temp_dir = tempfile.mkdtemp(prefix="bam-agent-slice-")
        out_dir = temp_dir
        stem = re.sub(r"(\.gcode)?\.(3mf|stl)$", "", os.path.basename(path), flags=re.I)
        out_name = "%s.gcode.3mf" % stem
        out_abs = os.path.join(out_dir, out_name)

    try:
        with tempfile.TemporaryDirectory(prefix="bam-cli-work-") as work_dir:
            # Stage caller-supplied preset files into our private work_dir so temporary
            # presets cannot vanish mid-prep (fail closed if any requested preset cannot be copied).
            staged_settings = None
            if load_settings:
                staged_settings = []
                for idx, sp in enumerate(load_settings):
                    dst = os.path.join(work_dir, "_staged_setting_%d_%s" % (idx, os.path.basename(sp)))
                    try:
                        shutil.copy2(sp, dst)
                    except OSError as exc:
                        raise SlicerError("failed to stage settings file %r: %s" % (sp, exc), exit_code=64)
                    staged_settings.append(dst)
            staged_filaments = None
            if load_filaments:
                staged_filaments = []
                for idx, fp in enumerate(load_filaments):
                    dst = os.path.join(work_dir, "_staged_filament_%d_%s" % (idx, os.path.basename(fp)))
                    try:
                        shutil.copy2(fp, dst)
                    except OSError as exc:
                        raise SlicerError("failed to stage filament file %r: %s" % (fp, exc), exit_code=64)
                    staged_filaments.append(dst)
            prep = prepare_3mf_for_cli(
                path,
                target_plate,
                work_dir,
                expected_bed_type=expected_bed_type,
                load_settings=staged_settings,
                load_filaments=staged_filaments,
            )
            cli_input_path = prep["input_path"]
            cli_plate = prep["cli_plate"]
            eff_settings = prep["load_settings"]
            eff_filaments = prep["load_filaments"]
            orig_colors = prep["orig_colors"]
            cmd = [BINARY]
            # Preserve exact 3MF Model-view coordinates instead of letting BambuStudio CLI auto-repack parts
            if str(cli_input_path).lower().endswith(".3mf"):
                cmd += ["--arrange", "0"]
            cmd += ["--slice", str(cli_plate), "--outputdir", work_dir, "--export-3mf", out_name]
            if min_save:
                cmd.append("--min-save")
            if timelapse:
                cmd.append("--enable-timelapse")
            if skip_objects:
                ids = ",".join(str(x).strip() for x in skip_objects if str(x).strip())
                if ids:
                    cmd += ["--skip-objects", ids]
            if eff_settings:
                s_paths = [os.path.abspath(x) for x in eff_settings if x]
                for p_chk in s_paths:
                    if not os.path.isfile(p_chk):
                        raise SlicerError("staged settings file missing: %r" % (p_chk,), exit_code=64)
                if s_paths:
                    cmd += ["--load-settings", ";".join(s_paths)]
            if eff_filaments:
                f_paths = [os.path.abspath(x) for x in eff_filaments if x]
                for p_chk in f_paths:
                    if not os.path.isfile(p_chk):
                        raise SlicerError("staged filament file missing: %r" % (p_chk,), exit_code=64)
                if f_paths:
                    cmd += ["--load-filaments", ";".join(f_paths)]
            cmd.append(cli_input_path)

            if cancel_event is not None and cancel_event.is_set():
                raise SliceCancelledError("Slice cancelled before start")
            # Prevent macOS AppKit from blocking headless BambuStudio CLI inside glfwCreateWindow with an
            # invisible "Reopen windows?" crash-history NSAlert after any previously cancelled/killed slice.
            if sys.platform == "darwin" and not getattr(slice_file, "_mac_persist_disabled", False):
                try:
                    subprocess.run(
                        ["defaults", "write", "com.bambulab.bambu-studio", "ApplePersistenceIgnoreState", "-bool", "true"],
                        capture_output=True, timeout=3.0,
                    )
                    slice_file._mac_persist_disabled = True
                except Exception:
                    pass
            if progress_cb:
                progress_cb(10, "Preparing slicer")
            out_log = os.path.join(work_dir, "cli_stdout.log")
            err_log = os.path.join(work_dir, "cli_stderr.log")
            p_stdout, p_stderr, p_rc = "", "", -1
            with open(out_log, "wb") as f_out, open(err_log, "wb") as f_err:
                proc = subprocess.Popen(cmd, stdout=f_out, stderr=f_err)
                deadline = time.monotonic() + float(timeout)
                while True:
                    rc = proc.poll()
                    if rc is not None:
                        p_rc = rc
                        break
                    if cancel_event is not None and cancel_event.is_set():
                        try:
                            proc.terminate()
                            proc.wait(timeout=2.0)
                        except Exception:
                            try:
                                proc.kill()
                                proc.wait(timeout=2.0)
                            except Exception:
                                pass
                        raise SliceCancelledError("Slice cancelled")
                    if time.monotonic() > deadline:
                        try:
                            proc.terminate()
                            proc.wait(timeout=2.0)
                        except Exception:
                            try:
                                proc.kill()
                                proc.wait(timeout=2.0)
                            except Exception:
                                pass
                        raise SlicerError("BambuStudio CLI slice timed out after %ds" % timeout, exit_code=6)
                    time.sleep(0.12)
            try:
                with open(out_log, "r", encoding="utf-8", errors="replace") as f:
                    p_stdout = f.read()
            except OSError:
                pass
            try:
                with open(err_log, "r", encoding="utf-8", errors="replace") as f:
                    p_stderr = f.read()
            except OSError:
                pass
            if cancel_event is not None and cancel_event.is_set():
                raise SliceCancelledError("Slice cancelled")
            if progress_cb:
                progress_cb(85, "Parsing slice output")

            res_path = os.path.join(work_dir, "result.json")
            res = {}
            res_err = None
            try:
                with open(res_path) as f:
                    res = json.load(f)
            except (OSError, ValueError) as e:
                res_err = str(e)

            work_out = os.path.join(work_dir, out_name)
            if p_rc != 0 or (res and res.get("return_code", 0) != 0) or not os.path.isfile(work_out):
                conflict = _parse_cli_conflict(p_stdout, p_stderr, res=res)
                err = _format_cli_failure(res, p_stdout, p_stderr, res_err, p_rc)
                raise SlicerError("CLI slice failed: %s" % err, exit_code=6, conflict=conflict)

            if orig_colors:
                _restore_exported_filament_colours(work_out, orig_colors)
            if cli_plate != target_plate:
                _remap_exported_plate_num(work_out, cli_plate, target_plate)
            if expected_bed_type:
                verify_sliced_bed_type(work_out, expected_bed_type, plate_num=target_plate)

            tmp_final = "%s.tmp.%d.%d" % (out_abs, os.getpid(), threading.get_ident())
            try:
                shutil.copy2(work_out, tmp_final)
                os.replace(tmp_final, out_abs)
            except Exception:
                try:
                    if os.path.isfile(tmp_final):
                        os.remove(tmp_final)
                except OSError:
                    pass
                raise
    except Exception:
        if temp_dir:
            shutil.rmtree(temp_dir, ignore_errors=True)
        raise

    sp = next((x for x in res.get("sliced_plates") or [] if x.get("id") in (cli_plate, target_plate)), None)
    if sp is None and res.get("sliced_plates"):
        sp = res["sliced_plates"][0]
    sp = sp or {}

    est_s = sp.get("total_predication")
    layers = sliced_plates(out_abs).get(target_plate)
    return {
        "file": out_abs,
        "source_file": path,
        "plate": target_plate,
        "plate_name": names.get(target_plate, ""),
        "layers": layers,
        "layer_height": res.get("layer_height"),
        "estimated_seconds": round(est_s, 1) if isinstance(est_s, (int, float)) else None,
        "estimated_time": _fmt_duration(est_s),
        "filaments": [
            {"id": fl.get("id"), "filament_id": fl.get("filament_id"),
             "used_g": round(fl["total_used_g"], 2) if isinstance(fl.get("total_used_g"), (int, float)) else None}
            for fl in sp.get("filaments") or []
        ],
        "objects": [
            {"id": o.get("id"), "name": o.get("name"), "bbox": o.get("bbox")}
            for o in sp.get("objects") or []
        ],
        "warnings": sp.get("warning_message") or "",
        "min_save": bool(min_save),
        "temp_dir": temp_dir,
    }


def arrange_file(path, out_path, timeout=120):
    """Run BambuStudio CLI `--arrange 1` as optional secondary consolidation engine."""
    path = os.path.abspath(path)
    out_abs = os.path.abspath(os.path.expanduser(out_path))
    if not os.path.isfile(path):
        raise SlicerError("no such file: %s" % path, exit_code=64)
    if not os.path.isfile(BINARY):
        raise SlicerError("Bambu Studio CLI binary not found at %s" % BINARY, exit_code=3)
    out_dir = os.path.dirname(out_abs) or "."
    os.makedirs(out_dir, exist_ok=True)
    cmd = [BINARY, "--arrange", "1", "--outputdir", out_dir, "--export-3mf", os.path.basename(out_abs), path]
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise SlicerError("BambuStudio CLI arrange timed out after %ds" % timeout, exit_code=6)
    if p.returncode != 0 or not os.path.isfile(out_abs):
        err = (p.stderr or p.stdout or "exit %d" % p.returncode).strip()[-300:]
        raise SlicerError("CLI arrange failed: %s" % err, exit_code=6)
    return {"ok": True, "file": out_abs}
