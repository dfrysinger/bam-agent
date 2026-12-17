"""Screen-reading regressions from real captures, both macOS appearances. No app needed:
    ~/venvs/bsgui/bin/python tests/test_screens.py

Every capture here once broke a reading (2026-12-17). Add one whenever the app shows something new — a new
theme, layout, dialog — together with what it must read as. selftest exercises actions; this guards reading.
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "gui"))
from PIL import Image  # noqa: E402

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
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
