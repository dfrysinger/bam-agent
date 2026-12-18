"""Send a sliced file to the printer through the official app: open -> slice -> Print plate -> Send print job.

Learned 2026-12-17 (official 2.09.02.65, window pinned to the full visible screen):
- `open -g -a BambuStudio FILE` opens in the running instance (needs single_instance=true). A modified project
  first asks "Bambu Studio - Save" (Yes / No / Cancel); we answer No — the open project is always a scratch copy.
- Clicking "Slice plate" after a file load was swallowed (window not key); Cmd+R after a click on the canvas
  slices reliably and switches to Preview with "Print plate" enabled.
- "Send print job" (700x692) holds: job name, time, weight, printer, one chip per filament (click -> popup of
  AMS slots A1..A4 + Ext), Timelapse On/Off, Auto Bed Leveling On/Off, Send.
"""
import os
import re
import shutil
import subprocess
import time
import zipfile

import bsapp
import cloud
import device
import screen_status
import slicer
import evidence
import tabs

SEND = {"timelapse": {"on": (275, 564), "off": (318, 564)},
        "bed_leveling": {"on": (615, 564), "off": (658, 564)},
        "send": (631, 648), "chip0": (80, 410)}
MAP_POPUP = {"A1": (50, 100), "A2": (113, 100), "A3": (166, 100), "A4": (225, 100), "Ext": (47, 180)}
APP = bsapp.APP_PATH


def _ocr_window(wid):
    im = bsapp.capture(wid)
    return im, screen_status.ocr(im)


def open_file(d, path, timeout=90):
    path = os.path.abspath(path)
    if not os.path.isfile(path):
        raise bsapp.GuiError("no such file: %s" % path, exit_code=64)
    stem = os.path.basename(path).split(".")[0]
    subprocess.run(["open", "-g", "-a", APP, path], check=True)
    end = time.time() + timeout
    while time.time() < end:
        time.sleep(1.0)
        save = d.dialog("Bambu Studio - Save", 0.1)
        if save:
            with bsapp.Foreground(d.pid):
                time.sleep(0.3)
                bsapp.click(524, 138, origin=(save["x"], save["y"]))    # "No": don't save the scratch project
            continue
        names = [w["name"] for w in d.all_windows()]
        if "Loading..." in names:
            continue
        d.refresh()
        main = [n for n in names if n.lstrip("* ").startswith(stem)]
        if main and (d.find(r"^Slice plate$") or d.find(r"^Print plate$")):
            return {"opened": path}
    raise bsapp.GuiError("file did not finish loading", exit_code=6, shot=bsapp.save_shot(bsapp.capture(d.wid), "open"))


def slice_plate(d, timeout=300):
    d.refresh()
    with bsapp.Foreground(d.pid):
        time.sleep(0.3)
        bsapp.click(1100, 700)                 # canvas: makes the main window key
        time.sleep(0.3)
        bsapp.key(15, cmd=True)               # Cmd+R  "Slice plate"
        time.sleep(0.5)
    end = time.time() + timeout
    while time.time() < end:
        time.sleep(2)
        d.refresh()
        p = d.find(r"^Print plate$")
        if p:
            px = d.im.getpixel((int(p["x"]) - 40, int(p["y"])))
            if px[1] > 130 and px[0] < 120:
                total = re.search(r"Total time:\s*([\dhms ]+)", " ".join(t for t, _ in d.words))
                return {"sliced": True, "total_time": total.group(1).strip() if total else None, "print_plate": p}
    raise bsapp.GuiError("slicing did not finish in %ds" % timeout, exit_code=6, shot=bsapp.save_shot(d.im, "slice"))


def _toggle_state(im, opt):
    """Which half of an On/Off toggle carries the green selection border."""
    def green(xy):
        x, y = xy
        px = [im.getpixel((i, j)) for i in range(x - 22, x + 22) for j in range(y - 13, y + 14)]
        return sum(1 for p in px if p[1] > 100 and p[1] > p[0] + 40 and p[1] > p[2] + 40)
    return "on" if green(SEND[opt]["on"]) > green(SEND[opt]["off"]) else "off"


def read_send_dialog(w):
    im, words = _ocr_window(w["id"])
    text = " ".join(t for t, _ in words)
    chips = []
    for t, b in words:
        m = re.match(r"\s*(A[1-4]|Ext)", t)
        if m and 395 < (b[1] + b[3]) / 2 < 430:
            chips.append((b[0], m.group(1)))
    chips = [c for _, c in sorted(chips)]
    job = next((t for t, b in words if 95 < b[1] < 125 and b[0] > 200), None)
    return {"job": job, "time": (re.search(r"(\d+h)?\d+m\d+s|\d+h\d+m", text) or [None])[0],
            "weight_g": float(re.search(r"(\d+\.\d+)\s*g", text).group(1)) if re.search(r"(\d+\.\d+)\s*g", text) else None,
            "printer": "Bambu Labs P1S" if "P1S" in text else None, "mapping": chips,
            "timelapse": _toggle_state(im, "timelapse"), "bed_leveling": _toggle_state(im, "bed_leveling")}


# ------------------------------------------------------------------ plate choice (Preview tab thumbnail strip)
# Learned 2026-12-17 on a 12-plate project: Preview shows a vertical strip at x 437..547 — an "all plates" item
# (no model drawn in it), then plates 1..N, ~114 px apart; thumbnail numbers are too small to OCR. Clicking a
# thumbnail selects that plate (blue outline) and slices it. Scrolling is accelerated and uneven, so positions
# are never tracked across a scroll: we anchor on the top item or on the blue-outlined (selected) thumbnail.
STRIP_X, STRIP_CX = 447, 492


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


def sliced_layers(path, plate=None):
    """Total layer count sliced into the file for this plate (gcode header), or None for an unsliced project."""
    try:
        z = zipfile.ZipFile(path)
        names = [n for n in z.namelist() if re.fullmatch(r"Metadata/plate_\d+\.gcode", n)]
        want = "Metadata/plate_%d.gcode" % plate if plate else (names[0] if len(names) == 1 else None)
        if want not in names:
            return None
        with z.open(want) as f:
            m = re.search(rb"; total layer number: (\d+)", f.read(8192))
        return int(m.group(1)) if m else None
    except (zipfile.BadZipFile, OSError):
        return None


def _job_matches(job, stem, plate_name):
    """The app names a job "<file stem>_<plate name>" (e.g. "bam_test.gcode_Head and lids"); OCR may mangle
    punctuation, so compare letters and digits only."""
    norm = lambda t: re.sub(r"[^a-z0-9]", "", (t or "").lower())
    j = norm(job)
    return bool(j) and norm(stem) in j and (not plate_name or norm(plate_name) in j)


def confirm_sent(d, w, path, plate, plate_name, before, timeout=150):
    """After clicking Send: prove THIS job reached the printer, not just that something is printing.
      1. the send dialog closes without an error message (it shows upload progress first);
      2. Printing Progress names this file and plate;
      3. its layer total equals the count sliced into this plate (when the file is pre-sliced);
      4. it is a fresh start: PREPARE, or RUNNING at layer <= 1.
    Every check lands in the evidence bundle."""
    stem = re.sub(r"\.3mf$", "", os.path.basename(path))
    layers = sliced_layers(path, plate)
    evidence.step("expecting job", stem=stem, plate_name=plate_name, sliced_layers=layers, before=before)
    end = time.time() + timeout
    while d.dialog("Send print job", 0.1) and time.time() < end:
        im = bsapp.capture(w["id"])
        if im is not None:
            txt = " ".join(t for t, _ in screen_status.ocr(im))
            err = re.search(r"(fail\w*|error|timed? ?out|disconnect\w*|not (connected|ready)|insufficient)[^.]*", txt, re.I)
            evidence.expect(not err, "the send dialog shows no error while sending", expected="no error",
                            observed=err.group(0) if err else None, im=im, exit_code=6)
        time.sleep(2)
    still_open = d.dialog("Send print job", 0.1)
    evidence.expect(not still_open, "the send dialog closes after Send", expected="closed",
                    observed=("still open after %ds" % timeout) if still_open else "closed", exit_code=6)
    r = None
    c = cloud.read()
    use_cloud = c is not None
    while time.time() < end:
        c = cloud.read()
        c_ready = (not use_cloud) or (
            c is not None
            and c["state"] in ("RUNNING", "PREPARE")
            and _job_matches(c["subtask_name"], stem, plate_name)
            and (not layers or c["total_layers"] == layers)
        )
        if use_cloud and c_ready:
            d.show_device_tab()
            r = d.read()
            break
        if not use_cloud:
            d.show_device_tab()
            r = d.read()
            if r["state"] in ("RUNNING", "PREPARE") and _job_matches(r["subtask_name"], stem, plate_name):
                break
        time.sleep(2)
    if r is None:
        d.show_device_tab()
        r = d.read()
    r = r or {}
    g = d.geom() if d.control_header() else None
    box = g["progress_region"] if g else None
    evidence.expect(r.get("state") in ("RUNNING", "PREPARE"), "the printer starts a job after Send",
                    expected="RUNNING/PREPARE", observed=r.get("state"), im=d.im, box=box, exit_code=6,
                    soft=use_cloud)
    evidence.expect(_job_matches(r.get("subtask_name"), stem, plate_name),
                    "Printing Progress names the file and plate just sent", expected="%s_%s" % (stem, plate_name),
                    observed=r.get("subtask_name"), im=d.im, box=box, exit_code=6, soft=use_cloud)
    if layers:
        evidence.expect(r.get("total_layers") == layers, "the job's layer total matches the sliced plate",
                        expected=layers, observed=r.get("total_layers"), im=d.im, box=box, exit_code=6,
                        soft=use_cloud)
    else:
        evidence.step("layer total not checked: file is not pre-sliced", observed=r.get("total_layers"))
    evidence.expect(r.get("state") == "PREPARE" or (r.get("layer_num") or 0) <= 1,
                    "it is a fresh start (preparing, or layer <= 1)", expected="layer <= 1",
                    observed=r.get("layer_num"), im=d.im, box=box, exit_code=6, soft=use_cloud)
    if use_cloud:
        evidence.expect(c is not None and c.get("state") in ("RUNNING", "PREPARE"),
                        "cloud report confirms the printer started a job after Send",
                        expected="RUNNING/PREPARE", observed=c.get("state") if c else None, exit_code=6)
        evidence.expect(c is not None and _job_matches(c.get("subtask_name"), stem, plate_name),
                        "cloud report names the file and plate just sent", expected="%s_%s" % (stem, plate_name),
                        observed=c.get("subtask_name") if c else None, exit_code=6)
        if layers:
            evidence.expect(c is not None and c.get("total_layers") == layers,
                            "cloud report layer total matches the sliced plate", expected=layers,
                            observed=c.get("total_layers") if c else None, exit_code=6)
        evidence.expect(c is not None and (c.get("state") == "PREPARE" or (c.get("layer_num") or 0) <= 1),
                        "cloud report confirms a fresh start (preparing, or layer <= 1)", expected="layer <= 1",
                        observed=c.get("layer_num") if c else None, exit_code=6)
        state_out = c
    else:
        evidence.step("cloud report unavailable; print start verified on screen only")
        state_out = r
    evidence.shot("job started", d.im, boxes=[box] if box else ())
    evidence.claim("printer started %s (%s, layer %s/%s)" % (state_out.get("subtask_name"), state_out.get("state"),
                   state_out.get("layer_num"), state_out.get("total_layers")),
                   job=state_out.get("subtask_name"), sliced_layers=layers, before=before, cloud_verified=use_cloud)
    return dict(state_out, cloud_verified=use_cloud)


def _strip(im):
    """Visible thumbnails top to bottom: (y0, y1, has_model, selected)."""
    # Relative to the strip's own background (sampled right of the thumbnails, x 551), not fixed greys: the app
    # follows macOS light/dark. Light mode measured 2026-12-17: background 220, thumbnails 211 / 151.
    col = sorted(sum(im.getpixel((551, y))[:3]) / 3 for y in range(85, 845, 5))
    bg = col[len(col) // 2]
    evidence.step("plate strip background", luminance=round(bg))
    runs, start = [], None
    for y in range(85, 845):
        r, g, b = im.getpixel((STRIP_X, y))[:3]
        inside = abs((r + g + b) / 3 - bg) > 4 or b > r + 40
        if inside and start is None:
            start = y
        if (not inside or y == 844) and start is not None:
            if y - start > 50:
                runs.append((start, y))
            start = None
    out = []
    for y0, y1 in runs:
        dark = sum(1 for y in range(y0 + 5, y1 - 5, 2) for x in range(452, 535, 3)
                   if max(im.getpixel((x, y))[:3]) < 60)
        blue = sum(1 for y in range(y0, y1, 3) for x in (438, 439, 440, 544, 545, 546)
                   if (lambda q: q[2] > q[0] + 60)(im.getpixel((x, y))[:3]))
        out.append((y0, y1, dark > 20, blue > 10))
    return out


def _scroll_strip(d, px):
    with bsapp.Foreground(d.pid):
        time.sleep(0.2)
        bsapp.move(STRIP_CX, 500)
        time.sleep(0.2)
        bsapp.scroll(px)
        time.sleep(0.8)


def _dbg(what, *a):
    evidence.step("plate strip: %s" % what, detail=" ".join(str(x) for x in a)[:400])


def _print_plate_enabled(d):
    p = d.find(r"^Print plate$")
    if not p:
        return False
    px = d.im.getpixel((int(p["x"]) - 40, int(p["y"])))
    return px[1] > 130 and px[0] < 120


def _wait_slicing_done(d, timeout=180):
    """Preview slices a plate whenever it becomes current; while that runs the strip ignores scrolls and the
    first clicks (2026-12-17). Done = "Print plate" enabled on two reads in a row (the "Slicing plate" toast
    text was not a reliable signal)."""
    time.sleep(1.0)
    end, ok = time.time() + timeout, 0
    while time.time() < end:
        d.refresh()
        ok = ok + 1 if _print_plate_enabled(d) else 0
        if ok >= 2:
            return True
        time.sleep(1.0)
    return False


def select_plate(d, n, timeout_steps=20):
    """Make plate n current (Preview tab). Returns {"plate": n}. Raises if it cannot be confirmed."""
    tabs.ensure(d, "Preview", settle=2.0)
    _wait_slicing_done(d)
    for _ in range(16):                                   # to the top: first item has no model drawn
        st = _strip(bsapp.capture(d.wid).convert("RGB"))
        _dbg("seeking top", st[:2])
        if st and not st[0][2] and st[0][0] < 115:
            break
        _scroll_strip(d, 300)
    else:
        raise bsapp.GuiError("could not find the top of the plate strip", exit_code=3,
                             shot=bsapp.save_shot(bsapp.capture(d.wid), "plate"))
    index = {i: box for i, box in enumerate(st)}          # 0 = all-plates item, then plate 1..
    index_moved = False
    evidence.shot("plate strip at top", bsapp.capture(d.wid), crop=(425, 70, 900, 860))
    _dbg("top", index)
    for _ in range(timeout_steps):
        full = {i: b for i, b in index.items() if b[0] > 88 and b[1] < 840 and i > 0}   # not cut off
        target = full.get(n)
        hop = target or (full[max(full)] if full else None)
        if hop is None:
            break
        hop_i = n if target else max(full)
        took = False
        for attempt in range(3):                          # the first click after a load can be ignored
            with bsapp.Foreground(d.pid):
                time.sleep(0.2)
                bsapp.click(STRIP_CX, (hop[0] + hop[1]) / 2)
            time.sleep(1.5 + attempt)
            _wait_slicing_done(d)
            st = _strip(bsapp.capture(d.wid).convert("RGB"))
            sel = [k for k, b in enumerate(st) if b[3]]
            _dbg("clicked plate", hop_i, "at", hop, "-> strip", st)
            cy = (hop[0] + hop[1]) / 2
            im = bsapp.capture(d.wid)
            if evidence.expect(bool(sel) and st[sel[0]][0] - 6 <= cy <= st[sel[0]][1] + 6,
                               "blue outline moved to the thumbnail just clicked (plate %d, attempt %d)"
                               % (hop_i, attempt + 1),
                               expected="outline around y %d..%d" % hop[:2],
                               observed=("outline at y %d..%d" % st[sel[0]][:2]) if sel else "no outline",
                               im=im, box=(437, hop[0], 547, hop[1]), click=(STRIP_CX, cy), soft=True):
                took = True
                break
        if not took:
            break
        if target:
            evidence.claim("plate %d is the current plate" % n, outlined_thumbnail_y=st[sel[0]][:2],
                           index_basis="counted from the all-plates item at the top" if hop_i <= 5 and not index_moved
                           else "re-anchored on the outlined plate after each scroll")
            return {"plate": n}
        before = st[sel[0]][0]
        moved = False
        for attempt in range(3):                          # a scroll right after a slice can be ignored
            _scroll_strip(d, -300)                        # downwards, then re-anchor on the selected plate
            time.sleep(attempt)
            st = _strip(bsapp.capture(d.wid).convert("RGB"))
            sel = [k for k, b in enumerate(st) if b[3]]
            _dbg("scrolled", attempt, "->", st)
            if sel and abs(st[sel[0]][0] - before) > 3:
                moved = True
                break
        if not sel:
            break
        index = {hop_i + (k - sel[0]): b for k, b in enumerate(st)}
        index_moved = True
        if not moved and n not in index:
            break
    raise bsapp.GuiError("could not select plate %d" % n, exit_code=6,
                         shot=bsapp.save_shot(bsapp.capture(d.wid), "plate"))


def send(path, timelapse=False, bed_leveling=True, mapping=None, dry_run=False, plate=None, skip_objects=None):
    """Print `path` (a .3mf, .gcode.3mf, or .stl). mapping: list like ["A1"] for the file's filaments in order.
    Slices headlessly via Bambu Studio's CLI (`--slice N --min-save --export-3mf`) so Studio opens directly
    on Preview with "Print plate" enabled (no GUI slicing or thumbnail-strip plate selection).
    dry_run stops with the Send dialog filled in, reads it back, and closes it without sending."""
    path = os.path.abspath(path)
    if not os.path.isfile(path):
        raise bsapp.GuiError("no such file: %s" % path, exit_code=64)
    d = device.Device()
    out = {"file": path}
    d.show_device_tab()          # exit 4 when offline — dry runs too: offline, Print plate never enables (13:36)
    if not dry_run:
        c = cloud.read()
        if d.icon_state() != "idle" or (c is not None and c["state"] in cloud.BUSY_STATES):
            raise bsapp.GuiError("printer is busy (%s)" % (c["state"] if c and c["state"] in cloud.BUSY_STATES
                                                           else d.icon_state()), exit_code=4)
        before = d.read()
        out["before"] = {k: before.get(k) for k in ("state", "subtask_name", "layer_num", "total_layers")}

    names = plate_names(path)
    if plate is not None and len(names) == 1:
        evidence.step("single-plate file: plate number ignored", asked=plate, file_plate=sorted(names)[0])
        plate = None
    if plate is not None:
        if names and plate not in names:
            raise bsapp.GuiError("the file has plates %s, not %d" % (sorted(names), plate), exit_code=64)
    elif len(names) > 1:
        raise bsapp.GuiError("the file has %d plates; say which (--plate N)" % len(names), exit_code=64)

    temp_dir = None
    cli_info = None
    open_path = path
    already_ready = (
        slicer.is_min_save(path)
        and not timelapse
        and not skip_objects
        and (plate is None or plate in slicer.sliced_plates(path))
    )
    try:
        if already_ready:
            evidence.step("input is already a --min-save gcode.3mf; skipping CLI slice")
        else:
            try:
                cli_info = slicer.slice_file(path, plate=plate, timelapse=timelapse, min_save=True,
                                             skip_objects=skip_objects)
            except slicer.SlicerError as e:
                raise bsapp.GuiError(str(e), exit_code=e.exit_code)
            temp_dir = cli_info.get("temp_dir")
            open_path = cli_info["file"]
            out["cli_slice"] = {k: cli_info.get(k) for k in ("plate", "plate_name", "layers", "estimated_time",
                                                             "filaments", "warnings")}
            evidence.step("sliced headlessly via BambuStudio CLI", plate=cli_info["plate"],
                          estimated_time=cli_info["estimated_time"], layers=cli_info["layers"])

        out.update(open_file(d, open_path))
        if _print_plate_enabled(d):
            p_btn = d.find(r"^Print plate$")
            total = re.search(r"Total time:\s*([\dhms ]+)", " ".join(t for t, _ in d.words))
            est = (cli_info or {}).get("estimated_time") or (total.group(1).strip() if total else None)
            evidence.step("Print plate already enabled on open; skipping GUI slice and plate strip")
            s = {"sliced": False, "total_time": est, "print_plate": p_btn}
        else:
            if plate is not None:
                out.update(select_plate(d, plate))
            s = slice_plate(d)
        out["total_time"] = s["total_time"]
        with bsapp.Foreground(d.pid):
            time.sleep(0.3)
            bsapp.click(1100, 700)
            time.sleep(0.3)
            bsapp.click(s["print_plate"]["x"], s["print_plate"]["y"])
            w = d.dialog("Send print job", 10)
            if not w:
                raise bsapp.GuiError("Send print job did not open", exit_code=3,
                                     shot=bsapp.save_shot(bsapp.capture(d.wid), "send"))
            time.sleep(2.5)                     # it fetches printer state before the controls settle
            for i, slot in enumerate(mapping or []):
                if slot not in MAP_POPUP:
                    raise bsapp.GuiError("mapping entries must be A1..A4 or Ext", exit_code=64)
                bsapp.click(SEND["chip0"][0] + 75 * i, SEND["chip0"][1], origin=(w["x"], w["y"]))
                time.sleep(1.0)
                pop = [x for x in d.all_windows() if x["layer"] >= 100 and x["w"] > 200]
                if not pop:
                    raise bsapp.GuiError("filament mapping popup did not open", exit_code=3)
                bsapp.click(*MAP_POPUP[slot], origin=(pop[0]["x"], pop[0]["y"]))
                time.sleep(0.8)
            want = {"timelapse": "on" if timelapse else "off", "bed_leveling": "on" if bed_leveling else "off"}
            state = read_send_dialog(w)
            for opt, v in want.items():
                if state[opt] != v:
                    bsapp.click(*SEND[opt][v], origin=(w["x"], w["y"]))
                    time.sleep(0.5)
            state = read_send_dialog(w)
            out["dialog"] = state
            bad = [o for o, v in want.items() if state[o] != v]
            eff_plate = cli_info["plate"] if cli_info else plate
            want_name = names.get(eff_plate or 1) if names else None
            if plate is not None and want_name:
                dlg_im = bsapp.capture(w["id"])
                if not evidence.expect(want_name in (state["job"] or ""),
                                       "send dialog title names plate %d (OCR may append the pencil icon as junk)" % plate,
                                       expected=want_name, observed=state["job"], im=dlg_im, box=(200, 95, 520, 125),
                                       soft=True):
                    bad.append("plate")
            evidence.shot("send dialog", bsapp.capture(w["id"]))
            if mapping and state["mapping"][:len(mapping)] != list(mapping):
                bad.append("mapping")
            if bad:
                shot = bsapp.save_shot(bsapp.capture(w["id"]), "senddlg")
                bsapp.key("escape")
                raise bsapp.GuiError("send dialog did not take %s (screenshot %s)" % (bad, shot), exit_code=6, shot=shot)
            evidence.claim(("send dialog filled and read back" if dry_run else "send dialog filled, read back and sent")
                           + (" for plate %d (%s)" % (plate, names.get(plate)) if plate else ""),
                           dialog_job=state["job"], timelapse=state["timelapse"], bed_leveling=state["bed_leveling"],
                           mapping=state["mapping"], print_time=state["time"],
                           sliced_via="bambustudio-cli" if cli_info else "pre-sliced-min-save")
            if dry_run:
                bsapp.key("escape")
                time.sleep(0.8)
                if d.dialog("Send print job", 1):
                    raise bsapp.GuiError("could not close the send dialog after dry run", exit_code=6)
                out["dry_run"] = True
                return out
            send_xy = d._find_in_window(w, r"^Send$", SEND["send"],
                                        region=(w["w"] * 0.5, w["h"] * 0.8, w["w"], w["h"]),
                                        what="Send print job Send")
            bsapp.click(*send_xy, origin=(w["x"], w["y"]))
        pname = names.get(plate) if plate is not None else (list(names.values())[0] if len(names) == 1 else "")
        r = confirm_sent(d, w, open_path, cli_info["plate"] if cli_info else plate, pname, out.get("before"))
        out.update({"sent": True, "state": r["state"], "job": r["subtask_name"], "layers": r.get("total_layers"),
                    "cloud_verified": r.get("cloud_verified")})
        return out
    finally:
        if temp_dir:
            shutil.rmtree(temp_dir, ignore_errors=True)
