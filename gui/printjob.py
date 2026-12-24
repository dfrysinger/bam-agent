"""Send a print through the official app: headless CLI slice (--min-save) -> open on Preview -> Send print job.

Slicing and plate selection run headlessly through Bambu Studio's official CLI (`gui/slicer.py`), producing a
pure gcode `.gcode.3mf` (`--min-save`) that Studio opens directly on the Preview tab with "Print plate"
already green. Studio's GUI is only used to open the Send print job dialog, apply AMS mapping/options, and
click Send; start confirmation is verified against the cloud report.
"""
import os
import re
import shutil
import subprocess
import time

from PIL import Image

if __package__:
    from . import bsapp, cloud, device, evidence, screen_status, slicer
else:
    import bsapp
    import cloud
    if not hasattr(cloud, "read"):
        from gui import cloud
    import device
    import screen_status
    import slicer
    import evidence

SEND = {"timelapse": {"on": (275, 564), "off": (318, 564)},
        "bed_leveling": {"on": (615, 564), "off": (658, 564)},
        "send": (631, 648), "chip0": (80, 410)}
# Legacy fallback popup positions for 1x 4-slot AMS; dynamic OCR lookup handles A1..D4, A1..A9, HT1..HT8, Ext.
MAP_POPUP = {"A1": (50, 100), "A2": (113, 100), "A3": (166, 100), "A4": (225, 100), "Ext": (47, 180)}
_SLOT_CHIP_RE = re.compile(r"\s*(HT[\s-]?[1-8]|[A-D][1-9]|Ext)\b", re.I)
_PRINTER_MODEL_RE = re.compile(r"\b(Bambu\s+Labs?\s+(?:A1\s*mini|A1|A2L|P1P|P1S|P2S|P3C|X1\s*Carbon|X1E|X1C|X1|X2D|H2S|H2D(?:\s*Pro)?|H2C|H3C)|P1S|P1P|P2S|P3C|X1C|X1E|H2D|H2C|H2S|H3C|A1\s*mini|A1)\b", re.I)
APP = bsapp.APP_PATH


def normalize_slot_label(slot):
    """Validate and canonicalize an AMS mapping slot (A1..A9, B1..D4, HT1..HT8, Ext)."""
    s = str(slot or "").strip()
    su = s.upper()
    if su == "EXT":
        return "Ext"
    if re.fullmatch(r"HT[1-8]", su):
        return su
    if re.fullmatch(r"A[1-9]", su) or re.fullmatch(r"[B-D][1-4]", su):
        return su
    raise bsapp.GuiError("mapping entries must be A1..A9, B1..D4, HT1..HT8, or Ext (got %r)" % slot, exit_code=64)


def _find_popup_slot_in_image(im, slot):
    """Dynamically locate `slot` inside a filament mapping popup capture via OCR (1x + 2x upscale)."""
    want = normalize_slot_label(slot)
    if want.startswith("HT"):
        pat = re.compile(r"^\s*HT[\s-]?%s\s*$" % re.escape(want[2:]), re.I)
    else:
        pat = re.compile(r"^\s*%s\s*$" % re.escape(want), re.I)
    for scale in (1, 2):
        probe = im if scale == 1 else im.resize((im.width * scale, im.height * scale), Image.Resampling.LANCZOS)
        for t, b in screen_status.ocr(probe):
            if pat.fullmatch(t.strip()):
                return ((b[0] + b[2]) / (2.0 * scale), (b[1] + b[3]) / (2.0 * scale))
    return None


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
            no_xy = d._find_in_window(save, r"^No$", (524, 138),
                                      region=(0, save["h"] * 0.5, save["w"], save["h"]),
                                      what="Save dialog No", allow_fallback=True)
            with bsapp.Foreground(d.pid):
                time.sleep(0.3)
                bsapp.click(*no_xy, origin=(save["x"], save["y"]))    # "No": don't save the scratch project
            continue
        names = [w["name"] for w in d.all_windows()]
        if "Loading..." in names:
            continue
        d.refresh()
        main = [n for n in names if n.lstrip("* ").startswith(stem)]
        if main and d.find(r"^Print plate$"):
            return {"opened": path}
    raise bsapp.GuiError("file did not finish loading", exit_code=6, shot=bsapp.save_shot(bsapp.capture(d.wid), "open"))


def _print_plate_enabled(d):
    p = d.find(r"^Print plate$")
    if not p:
        return False
    px = d.im.getpixel((int(p["x"]) - 40, int(p["y"])))
    return px[1] > 130 and px[0] < 120


def _toggle_coords(words, opt):
    """Locate On/Off toggle centres relative to OCR'd option label, falling back to SEND[opt]."""
    pat = r"Timelapse" if opt == "timelapse" else r"Bed\s+Level"
    lbl = next((b for t, b in words if re.search(pat, t, re.I)), None)
    if lbl:
        cy = (lbl[1] + lbl[3]) / 2
        ons = sorted(((b[0] + b[2]) / 2, (b[1] + b[3]) / 2) for t, b in words
                     if re.fullmatch(r"On", t.strip(), re.I) and abs((b[1] + b[3]) / 2 - cy) < 25 and b[0] > lbl[2] - 10)
        offs = sorted(((b[0] + b[2]) / 2, (b[1] + b[3]) / 2) for t, b in words
                      if re.fullmatch(r"Off", t.strip(), re.I) and abs((b[1] + b[3]) / 2 - cy) < 25 and b[0] > lbl[2] - 10)
        if ons and offs:
            return {"on": ons[0], "off": offs[0]}
    return SEND[opt]


def _toggle_state(im, coords):
    """Which half of an On/Off toggle carries the green selection border."""
    def green(xy):
        x, y = int(xy[0]), int(xy[1])
        px = [im.getpixel((i, j)) for i in range(max(0, x - 22), min(im.width, x + 22))
              for j in range(max(0, y - 13), min(im.height, y + 14))]
        return sum(1 for p in px if p[1] > 100 and p[1] > p[0] + 40 and p[1] > p[2] + 40)
    return "on" if green(coords["on"]) > green(coords["off"]) else "off"


def _read_filament_chips(im, fallback_words=()):
    """Read AMS slot chips (A1..A9, B1..D4, HT1..HT8, Ext) from a 3x upscaled crop of the filament strip.

    Full-dialog Vision OCR (700x692) frequently drops tiny ~12px slot labels next to the
    spool icon and dropdown caret; cropping & upscaling the strip reads them reliably.
    Covers both single-row (1-4 colors) and wrapped multi-row strips (5-9 colors on P3C/H3C).
    """
    chips = []
    x0, y0, x1, y1 = 24, 355, min(im.width, 676), min(im.height, 495)
    if x1 > x0 and y1 > y0:
        scale = 3
        strip = im.crop((x0, y0, x1, y1)).resize(((x1 - x0) * scale, (y1 - y0) * scale), Image.Resampling.LANCZOS)
        for t, b in screen_status.ocr(strip):
            m = _SLOT_CHIP_RE.match(t)
            cy = y0 + (b[1] + b[3]) / (2.0 * scale)
            if m and 385 < cy < 485:
                raw_lbl = re.sub(r"[\s-]+", "", m.group(1))
                lbl = "Ext" if raw_lbl.lower() == "ext" else raw_lbl.upper()
                cx = x0 + (b[0] + b[2]) / (2.0 * scale)
                chips.append((round(cy / 36.0), x0 + b[0] / scale, lbl, (cx, cy)))
    if not chips:
        for t, b in fallback_words:
            m = _SLOT_CHIP_RE.match(t)
            cy = (b[1] + b[3]) / 2.0
            if m and 385 < cy < 485:
                raw_lbl = re.sub(r"[\s-]+", "", m.group(1))
                lbl = "Ext" if raw_lbl.lower() == "ext" else raw_lbl.upper()
                chips.append((round(cy / 36.0), b[0], lbl, ((b[0] + b[2]) / 2.0, cy)))
    chips.sort()
    return [(x_ord, lbl, xy) for _, x_ord, lbl, xy in chips]


def read_send_dialog(w):
    im, words = _ocr_window(w["id"])
    text = " ".join(t for t, _ in words)
    chips = _read_filament_chips(im, fallback_words=words)
    tl_xy = _toggle_coords(words, "timelapse")
    bl_xy = _toggle_coords(words, "bed_leveling")
    job = next((t for t, b in words if 95 < b[1] < 125 and b[0] > 200), None)
    pm = _PRINTER_MODEL_RE.search(text)
    printer_name = "Bambu Labs P1S" if "P1S" in text else (pm.group(1) if pm else None)
    return {"job": job, "time": (re.search(r"(\d+h)?\d+m\d+s|\d+h\d+m", text) or [None])[0],
            "weight_g": float(re.search(r"(\d+\.\d+)\s*g", text).group(1)) if re.search(r"(\d+\.\d+)\s*g", text) else None,
            "printer": printer_name,
            "mapping": [c[1] for c in chips],
            "chip_xy": [c[2] for c in chips],
            "toggle_xy": {"timelapse": tl_xy, "bed_leveling": bl_xy},
            "timelapse": _toggle_state(im, tl_xy), "bed_leveling": _toggle_state(im, bl_xy)}


def sliced_layers(path, plate=None):
    """Total layer count embedded for `plate` (or the sole sliced plate), or None."""
    sp = slicer.sliced_plates(path)
    if plate is not None:
        return sp.get(plate)
    return next(iter(sp.values())) if len(sp) == 1 else None


def _strip_ellipsis(text):
    """If `text` is UI-ellipsized (e.g. 'foo_P3C Replaceme...'), return the text before the ellipsis; else None."""
    m = re.search(r"(.+?)(?:\.{2,}|…)\s*[^\w]*$", (text or "").strip())
    return m.group(1) if m else None


def _send_dialog_matches_plate(job_text, want_name, all_names=None):
    """True when Send dialog's job title names `want_name`, allowing Bambu Studio's '...' truncation on long titles."""
    job = (job_text or "").strip()
    if not want_name:
        return True
    if want_name in job:
        return True
    prefix = _strip_ellipsis(job)
    if not prefix:
        return False
    min_match = min(len(want_name), 6)
    others = [v for v in (all_names or {}).values() if v and v != want_name]
    for k in range(min(len(want_name), len(prefix)), min_match - 1, -1):
        cand = want_name[:k]
        if prefix.endswith(cand):
            # Fail closed if another plate in the same multi-plate file shares this truncated prefix
            if any(o.startswith(cand) for o in others):
                return False
            return True
    return False


def _job_matches(job, stem, plate_name):
    """The app names a job "<file stem>_<plate name>" (e.g. "bam_test.gcode_Head and lids"); OCR may mangle
    punctuation or Bambu Studio may ellipsize long titles, so compare letters and digits only."""
    norm = lambda t: re.sub(r"[^a-z0-9]", "", (t or "").lower())
    j = norm(job)
    ns = norm(stem)
    np_ = norm(plate_name)
    if not j or not ns:
        return False
    if ns in j and (not np_ or np_ in j):
        return True
    pre = _strip_ellipsis(job)
    if pre:
        jp = norm(pre)
        full = ns + np_
        if jp.startswith(ns) and full.startswith(jp):
            return (not np_) or (len(jp) - len(ns) >= min(len(np_), 6))
    return False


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


def send(path, timelapse=False, bed_leveling=True, mapping=None, dry_run=False, plate=None, skip_objects=None,
         pre_sliced=False):
    """Print `path` (a .3mf, .gcode.3mf, or .stl). mapping: list like ["A1"] for the file's filaments in order.
    Slices headlessly via Bambu Studio's CLI (`--slice N --min-save --export-3mf`) so Studio opens directly
    on Preview with "Print plate" enabled (no GUI slicing or thumbnail-strip plate selection).
    When `pre_sliced=True`, requires a valid `--min-save` .gcode.3mf containing `plate` (failing closed
    with GuiError otherwise, never silently falling back to an un-profiled CLI re-slice).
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

    requested_plate = plate
    names = slicer.plate_names(path)
    if plate is not None and len(names) == 1 and not pre_sliced:
        evidence.step("single-plate file: plate number ignored", asked=plate, file_plate=sorted(names)[0])
        plate = None
    if plate is not None and not pre_sliced:
        if names and plate not in names:
            raise bsapp.GuiError("the file has plates %s, not %d" % (sorted(names), plate), exit_code=64)
    elif len(names) > 1 and plate is None:
        raise bsapp.GuiError("the file has %d plates; say which (--plate N)" % len(names), exit_code=64)

    temp_dir = None
    cli_info = None
    open_path = path
    if pre_sliced:
        sliced_map = slicer.sliced_plates(path)
        if not slicer.is_min_save(path):
            raise bsapp.GuiError("pre_sliced=True requires a --min-save .gcode.3mf artifact", exit_code=64)
        if requested_plate is not None and requested_plate not in sliced_map:
            raise bsapp.GuiError("pre_sliced artifact does not contain sliced plate %s (has %s)"
                                 % (requested_plate, sorted(sliced_map)), exit_code=64)
        already_ready = True
    else:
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
        p_btn = d.find(r"^Print plate$")
        evidence.expect(p_btn is not None and _print_plate_enabled(d),
                        "Print plate is enabled on open after CLI --min-save slice",
                        expected="Print plate green/enabled", observed="enabled" if _print_plate_enabled(d) else "disabled",
                        im=d.im, box=p_btn["box"] if p_btn else None, exit_code=6)
        total = re.search(r"Total time:\s*([\dhms ]+)", " ".join(t for t, _ in d.words))
        est = (cli_info or {}).get("estimated_time") or (total.group(1).strip() if total else None)
        s = {"sliced": False, "total_time": est, "print_plate": p_btn}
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
            state = read_send_dialog(w)
            norm_mapping = [normalize_slot_label(s) for s in (mapping or [])]
            for i, slot in enumerate(norm_mapping):
                if i < len(state["mapping"]) and state["mapping"][i] == slot:
                    continue
                chip_xy = state["chip_xy"][i] if i < len(state["chip_xy"]) else (SEND["chip0"][0] + 75 * i, SEND["chip0"][1])
                bsapp.click(*chip_xy, origin=(w["x"], w["y"]))
                time.sleep(1.0)
                pop = [x for x in d.all_windows() if x["layer"] >= 100 and x["w"] > 200]
                if not pop:
                    raise bsapp.GuiError("filament mapping popup did not open", exit_code=3)
                pop_im = bsapp.capture(pop[0]["id"])
                slot_xy = _find_popup_slot_in_image(pop_im, slot)
                if slot_xy is None:
                    if slot in MAP_POPUP:
                        slot_xy = MAP_POPUP[slot]
                    else:
                        shot = bsapp.save_shot(pop_im, "map-popup")
                        bsapp.key("escape")
                        raise bsapp.GuiError("AMS slot %r not found in filament mapping popup" % slot,
                                             exit_code=3, shot=shot)
                bsapp.click(*slot_xy, origin=(pop[0]["x"], pop[0]["y"]))
                time.sleep(0.8)
            want = {"timelapse": "on" if timelapse else "off", "bed_leveling": "on" if bed_leveling else "off"}
            state = read_send_dialog(w)
            for opt, v in want.items():
                if state[opt] != v:
                    bsapp.click(*state["toggle_xy"][opt][v], origin=(w["x"], w["y"]))
                    time.sleep(0.5)
            state = read_send_dialog(w)
            out["dialog"] = {k: v for k, v in state.items() if k not in ("chip_xy", "toggle_xy")}
            bad = [o for o, v in want.items() if state[o] != v]
            eff_plate = cli_info["plate"] if cli_info else plate
            want_name = names.get(eff_plate or 1) if names else None
            if plate is not None and want_name:
                dlg_im = bsapp.capture(w["id"])
                if not evidence.expect(_send_dialog_matches_plate(state["job"], want_name, all_names=names),
                                       "send dialog title names plate %d (OCR may append the pencil icon as junk)" % plate,
                                       expected=want_name, observed=state["job"], im=dlg_im, box=(200, 95, 520, 125),
                                       soft=True):
                    bad.append("plate")
            evidence.shot("send dialog", bsapp.capture(w["id"]))
            if norm_mapping and state["mapping"][:len(norm_mapping)] != norm_mapping:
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
                                        what="Send print job Send", allow_fallback=False)
            bsapp.click(*send_xy, origin=(w["x"], w["y"]))
        pname = names.get(plate) if plate is not None else (list(names.values())[0] if len(names) == 1 else "")
        r = confirm_sent(d, w, open_path, cli_info["plate"] if cli_info else plate, pname, out.get("before"))
        out.update({"sent": True, "state": r["state"], "job": r["subtask_name"], "layers": r.get("total_layers"),
                    "cloud_verified": r.get("cloud_verified")})
        return out
    finally:
        if temp_dir:
            shutil.rmtree(temp_dir, ignore_errors=True)
