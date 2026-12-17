"""Dump a process's Accessibility tree: role, label, value, frame. Usage: ax_dump.py PID [--all] [--grep TEXT]
Without --all, elements with no label, title, value or identifier are counted but not printed."""
import sys
from ApplicationServices import (AXUIElementCreateApplication, AXUIElementCopyAttributeValue,
                                 AXUIElementCopyAttributeNames, AXValueGetValue,
                                 kAXValueCGPointType, kAXValueCGSizeType)

def attr(el, name):
    err, v = AXUIElementCopyAttributeValue(el, name, None)
    return v if err == 0 else None

def frame(el):
    p, s = attr(el, "AXPosition"), attr(el, "AXSize")
    try:
        _, pt = AXValueGetValue(p, kAXValueCGPointType, None)
        _, sz = AXValueGetValue(s, kAXValueCGSizeType, None)
        return "(%d,%d %dx%d)" % (pt.x, pt.y, sz.width, sz.height)
    except Exception:
        return ""

def label(el):
    parts = []
    for n in ("AXTitle", "AXDescription", "AXLabel", "AXIdentifier", "AXHelp"):
        v = attr(el, n)
        if v:
            parts.append("%s=%r" % (n[2:].lower(), str(v)[:60]))
    v = attr(el, "AXValue")
    if v is not None and not hasattr(v, "__len__") or isinstance(v, str) and v:
        parts.append("value=%r" % str(v)[:40])
    return " ".join(parts)

def main():
    pid = int(sys.argv[1]); show_all = "--all" in sys.argv
    grep = sys.argv[sys.argv.index("--grep") + 1].lower() if "--grep" in sys.argv else None
    app = AXUIElementCreateApplication(pid)
    counts = {"total": 0, "labelled": 0}
    def walk(el, depth):
        if depth > 40 or counts["total"] > 6000:
            return
        counts["total"] += 1
        role = attr(el, "AXRole") or "?"
        lab = label(el)
        if lab:
            counts["labelled"] += 1
        line = "%s%s %s %s" % ("  " * depth, role, lab, frame(el))
        if (show_all or lab) and (not grep or grep in line.lower()):
            print(line)
        for c in attr(el, "AXChildren") or []:
            walk(c, depth + 1)
    for w in attr(app, "AXWindows") or []:
        print("== window", attr(w, "AXTitle"), frame(w))
        walk(w, 1)
    print("elements: %(total)d, with any label/value: %(labelled)d" % counts)

main()
