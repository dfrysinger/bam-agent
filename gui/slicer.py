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
import subprocess
import sys
import tempfile
import time
import zipfile

APP_PATH = os.environ.get("BSGUI_APP") or "/Applications/BambuStudio.app"
BINARY = os.environ.get("BSGUI_CLI") or os.path.join(APP_PATH, "Contents/MacOS/BambuStudio")


class SlicerError(Exception):
    def __init__(self, msg, exit_code=6):
        super().__init__(msg)
        self.exit_code = exit_code


class SliceCancelledError(SlicerError):
    def __init__(self, msg="Slice cancelled"):
        super().__init__(msg, exit_code=130)


def plate_names(path):
    """{plate number: name} from the 3MF's model_settings.config (names may be empty)."""
    try:
        cfg = zipfile.ZipFile(path).read("Metadata/model_settings.config").decode("utf-8", "replace")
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
        z = zipfile.ZipFile(path)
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
        names = zipfile.ZipFile(path).namelist()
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


def slice_file(path, plate=None, out_path=None, timelapse=False, min_save=True, skip_objects=None,
               load_filaments=None, load_settings=None, progress_cb=None, timeout=300, cancel_event=None):
    """Slice one plate of `path` headlessly with BambuStudio CLI.

    Returns dict with output `file`, `plate`, `plate_name`, `layers`, `estimated_seconds`, `estimated_time`,
    `filaments`, `objects`, `warnings`, and `temp_dir` (non-None only when caller did not provide `out_path`).
    """
    path = os.path.abspath(path)
    if not os.path.isfile(path):
        raise SlicerError("no such file: %s" % path, exit_code=64)
    if not os.path.isfile(BINARY):
        raise SlicerError("Bambu Studio CLI binary not found at %s" % BINARY, exit_code=3)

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

    cmd = [BINARY, "--slice", str(target_plate), "--outputdir", out_dir, "--export-3mf", out_name]
    if min_save:
        cmd.append("--min-save")
    if timelapse:
        cmd.append("--enable-timelapse")
    if skip_objects:
        ids = ",".join(str(x).strip() for x in skip_objects if str(x).strip())
        if ids:
            cmd += ["--skip-objects", ids]
    if load_settings:
        s_paths = [os.path.abspath(x) for x in load_settings if x and os.path.isfile(x)]
        if s_paths:
            cmd += ["--load-settings", ";".join(s_paths)]
    if load_filaments:
        f_paths = [os.path.abspath(x) for x in load_filaments if x and os.path.isfile(x)]
        if f_paths:
            cmd += ["--load-filaments", ";".join(f_paths)]
    cmd.append(path)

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
    out_log = os.path.join(out_dir, "cli_stdout.log")
    err_log = os.path.join(out_dir, "cli_stderr.log")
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

    res_path = os.path.join(out_dir, "result.json")
    res = {}
    res_err = None
    try:
        with open(res_path) as f:
            res = json.load(f)
    except (OSError, ValueError) as e:
        res_err = str(e)

    if p_rc != 0 or (res and res.get("return_code", 0) != 0) or not os.path.isfile(out_abs):
        err = res.get("error_string") or (p_stderr or p_stdout or res_err or "exit %d" % p_rc).strip()[-300:]
        raise SlicerError("CLI slice failed: %s" % err, exit_code=6)

    sp = next((x for x in res.get("sliced_plates") or [] if x.get("id") == target_plate), None)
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
