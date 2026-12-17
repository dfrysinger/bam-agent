"""Exploration helper: click a window point (or press a key) in the official app and capture the result.
Usage: explore.py click X Y OUT.png | explore.py key NAME OUT.png | explore.py shot OUT.png
Captures the main window plus any other app window (dialogs) as OUT-<n>.png."""
import sys, time
import bsapp

pid = bsapp.ensure_running()
wid = bsapp.check_frame(pid)
mode = sys.argv[1]
if mode in ("click", "key"):
    with bsapp.Foreground(pid):
        if mode == "click":
            bsapp.click(float(sys.argv[2]), float(sys.argv[3]))
        else:
            bsapp.key(sys.argv[2])
    time.sleep(1.2)
out = sys.argv[-1]
for i, w in enumerate(bsapp.windows(pid)):
    p = out if i == 0 else out.replace(".png", "-%d.png" % i)
    bsapp.capture(w["id"], p)
    print(p, w["name"], w["x"], w["y"], w["w"], w["h"])
