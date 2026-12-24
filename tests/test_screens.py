"""Screen-reading regressions from real captures, both macOS appearances. No app needed:
    ~/venvs/bsgui/bin/python tests/test_screens.py

Every capture here once broke a reading (2026-12-17). Add one whenever the app shows something new — a new
theme, layout, dialog — together with what it must read as. selftest exercises actions; this guards reading.
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "gui"))
from PIL import Image, ImageDraw  # noqa: E402

import device  # noqa: E402
import screen_status  # noqa: E402
import tabs  # noqa: E402

# capture -> fields it must read as
CASES = {
    "light-running-layer10.png": {"state": "RUNNING", "layer_num": 10, "total_layers": 28,
                                  "subtask_name": "bam_test.gcode_Head and lids", "finish_time": "11:54",
                                  "nozzle_target": 220, "bed_target": 65},
    "light-heating-layer0.png": {"state": "RUNNING", "layer_num": 0, "total_layers": 28, "nozzle_target": 75},
    "light-finished.png": {"state": "FINISH", "layer_num": 28, "total_layers": 28},
    "dark-idle.png": {"state": "IDLE", "nozzle_target": 0, "bed_target": 0},
    "dark-offline.png": {"state": "OFFLINE"},
}
# capture -> Load / Unload enabled
BUTTONS = {
    "dark-idle.png": {"Load": True, "Unload": False},
    "light-running-layer10.png": {"Load": False, "Unload": False},
}

# capture -> selected top tab (tabs.read; the grounding every reader starts from)
TABS = {"dark-idle.png": "Device", "light-running-layer10.png": "Device", "light-preview.png": "Preview"}

# capture -> which AMS slots hold a spool (A3 is teal with white text: missed until the 3x re-read)
AMS = {"dark-idle.png": [True, False, True, True], "light-running-layer10.png": [True, False, True, True]}


def reader(name):
    d = device.Device.__new__(device.Device)
    d.im = Image.open(os.path.join(HERE, "screens", name)).convert("RGB")
    d.words = screen_status.ocr(d.im)
    d.refresh = lambda: None
    return d


def flat(r):
    t = r.get("temperatures") or {}
    return dict(r, nozzle_target=t.get("nozzle_target"), bed_target=t.get("bed_target"))


def _make_materials_dialog(n_swatches, *, outer_bg, card_bg, plus_fg, include_plus=True):
    """Synthesize a 437x484 Materials Setting dialog with n_swatches circles + optional '+' crosshair."""
    im = Image.new("RGB", (437, 484), outer_bg)
    draw = ImageDraw.Draw(im)
    draw.rectangle((22, 191, 415, 303), fill=card_bg)
    palette = [(240, 60, 60), (60, 180, 90), (70, 120, 240), (245, 220, 70), (20, 20, 20), (235, 235, 235)]
    cols = 12
    x_start, y_start, dx, dy = 48, 214, 31, 31
    for i in range(n_swatches):
        cx = x_start + (i % cols) * dx
        cy = y_start + (i // cols) * dy
        draw.ellipse((cx - 12, cy - 12, cx + 12, cy + 12), fill=palette[i % len(palette)])
    want = None
    if include_plus:
        cx = x_start + (n_swatches % cols) * dx
        cy = y_start + (n_swatches // cols) * dy
        draw.rectangle((cx - 6, cy - 1, cx + 6, cy + 1), fill=plus_fg)
        draw.rectangle((cx - 1, cy - 6, cx + 1, cy + 6), fill=plus_fg)
        want = (float(cx), float(cy))
    return im, want


def check_find_plus_button():
    fails = 0
    themes = [
        ("dark", (40, 40, 43), (48, 48, 52), (170, 170, 175)),
        ("light", (235, 235, 238), (255, 255, 255), (90, 90, 95)),
    ]
    for theme, outer_bg, card_bg, plus_fg in themes:
        for n_ams in (0, 3, 4, 8):
            im, want = _make_materials_dialog(24 + n_ams, outer_bg=outer_bg, card_bg=card_bg, plus_fg=plus_fg)
            got = device.Device._find_plus_button(im)
            ok = got is not None and abs(got[0] - want[0]) <= 1.0 and abs(got[1] - want[1]) <= 1.0
            print("%s %-28s plus %s (want %s)" % ("PASS" if ok else "FAIL", f"mat-{theme}-{n_ams}ams", got, want))
            fails += not ok
        im_none, _ = _make_materials_dialog(28, outer_bg=outer_bg, card_bg=card_bg, plus_fg=plus_fg, include_plus=False)
        got_none = device.Device._find_plus_button(im_none)
        ok_none = got_none is None
        print("%s %-28s plus-absent %s" % ("PASS" if ok_none else "FAIL", f"mat-{theme}-absent", got_none))
        fails += not ok_none
    return fails


def check_ams_low_contrast_fallback():
    """Verify loaded-slot existence survives when low-contrast filament colour hides OCR text."""
    d = reader("dark-idle.png")
    base = d.read_ams()["slots"]
    sx, sy = base[0]["xy"]
    fill = d.im.getpixel((int(sx), int(sy - 22)))
    im = d.im.copy()
    ImageDraw.Draw(im).rectangle((int(sx) - 24, int(sy) - 14, int(sx) + 24, int(sy) + 10), fill=fill)
    d2 = device.Device.__new__(device.Device)
    d2.im = im
    d2.words = screen_status.ocr(im)
    d2.refresh = lambda: None
    got = d2.read_ams()["slots"]
    ok = got[0]["exists"] is True and got[0]["label"] == "" and got[1]["exists"] is False
    print("%s %-28s low-contrast A1=%s A2=%s" % (
        "PASS" if ok else "FAIL", "dark-idle-masked-label",
        (got[0]["exists"], got[0]["label"]), (got[1]["exists"], got[1]["label"]),
    ))
    return 0 if ok else 1


def main():
    fails = 0
    for name, want in CASES.items():
        got = flat(reader(name).read())
        bad = {k: (v, got.get(k)) for k, v in want.items() if got.get(k) != v}
        print("%s %-28s %s" % ("FAIL" if bad else "PASS", name, bad or ""))
        fails += bool(bad)
    for name, want in BUTTONS.items():
        d = reader(name)
        got = {b: d._button_enabled(b) for b in want}
        bad = {k: (v, got[k]) for k, v in want.items() if got[k] != v}
        print("%s %-28s buttons %s" % ("FAIL" if bad else "PASS", name, bad or got))
        fails += bool(bad)
    for name, want in TABS.items():
        d = reader(name)
        got = tabs.read(d.im, d.words)["selected"]
        print("%s %-28s tab %s" % ("FAIL" if got != want else "PASS", name, got))
        fails += got != want
    for name, want in AMS.items():
        got = [x["exists"] for x in reader(name).read_ams()["slots"]]
        print("%s %-28s ams %s" % ("FAIL" if got != want else "PASS", name, got))
        fails += got != want
    fails += check_find_plus_button()
    fails += check_ams_low_contrast_fallback()
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
