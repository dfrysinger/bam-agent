"""The app's top tab bar — the one landmark present on every screen. Every reader and action grounds here first:

    tabs.ensure(d, "Device")     # find the bar, see which tab is selected, switch if needed, verify

then looks for anchors that belong to its own subject (a section header, the control's own label) inside that
tab. A human switching tabs, or an app update moving something on another tab, then can't silently
mislead a reading: the wrong tab is detected and fixed, and a missing anchor names itself.

Learned 2026-12-17 (02.09.02.65, both themes): labels "Prepare Preview Device Project Calibration" in a dark bar
at y≈50 (OCR often glues the icon on: "Ea Device"); the selected tab is a green fill (≈57,150,60) behind its
label, unselected tabs sit on the dark bar.
"""
import re
import time

if __package__:
    from . import bsapp, evidence
else:
    import bsapp
    import evidence

NAMES = ("Prepare", "Preview", "Device", "Project", "Calibration")
BAR = (0, 28, 900, 75)          # window points; the bar spans the window but the tabs sit at the left
MIN_LABELS = 3                  # fewer = not the main window, a dialog covers it, or the layout changed


def _green(p):
    return p[1] > 110 and p[1] > p[0] + 50 and p[1] > p[2] + 40


def read(im, words):
    """{"tabs": {name: word}, "selected": name|None}. Raises when the bar itself can't be found."""
    tabs = {}
    for t, b in words:
        cx, cy = (b[0] + b[2]) / 2, (b[1] + b[3]) / 2
        if not (BAR[0] <= cx <= BAR[2] and BAR[1] <= cy <= BAR[3]):
            continue
        for n in NAMES:
            if re.search(r"(^|\s)%s$" % n, t) and n not in tabs:
                tabs[n] = {"text": t, "box": tuple(b), "x": cx, "y": cy}
    evidence.expect(len(tabs) >= MIN_LABELS, "the top tab bar is visible (>= %d of its labels read)" % MIN_LABELS,
                    expected=list(NAMES), observed=sorted(tabs), im=im, box=BAR, exit_code=3,
                    consts={"tabs.BAR": BAR, "tabs.MIN_LABELS": MIN_LABELS})
    selected = []
    for n, w in tabs.items():
        x0, y0, x1, y1 = [int(v) for v in w["box"]]
        y = (y0 + y1) // 2
        # sample the fill just outside the label on both sides (the label itself is text, not fill)
        px = [im.getpixel((x, y))[:3] for x in list(range(x0 - 14, x0 - 4, 2)) + list(range(x1 + 4, x1 + 14, 2))
              if 0 <= x < im.width]
        if px and sum(map(_green, px)) >= len(px) * 0.7:
            selected.append(n)
    return {"tabs": tabs, "selected": selected[0] if len(selected) == 1 else None, "all_green": selected}


def ensure(d, name, settle=1.5):
    """Make `name` the selected tab and prove it. d: a device.Device (refresh/im/words/pid)."""
    d.refresh()
    st = read(d.im, d.words)
    evidence.step("tab bar", selected=st["selected"], want=name)
    if st["selected"] == name:
        return st
    evidence.expect(name in st["tabs"], "the %s tab label is on the tab bar" % name, expected=name,
                    observed=sorted(st["tabs"]), im=d.im, box=BAR, exit_code=3)
    w = st["tabs"][name]
    with bsapp.Foreground(d.pid):
        time.sleep(0.2)
        bsapp.click(w["x"], w["y"])
    time.sleep(settle)
    d.refresh()
    st = read(d.im, d.words)
    evidence.expect(st["selected"] == name, "clicking the %s tab selects it (green fill)" % name,
                    expected=name, observed=st["selected"] or st["all_green"], im=d.im, box=w["box"],
                    click=(w["x"], w["y"]), exit_code=3)
    return st
