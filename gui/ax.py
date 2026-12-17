"""Small Accessibility helpers. The app's wx content is opaque to AX, but its native Cocoa pieces (menu bar,
NSColorPanel, window list) are reachable and far more reliable than clicks."""
import time

import Quartz
from ApplicationServices import (AXUIElementCreateApplication, AXUIElementCopyAttributeValue,
                                 AXUIElementPerformAction, AXUIElementSetAttributeValue)


def attr(e, name):
    err, v = AXUIElementCopyAttributeValue(e, name, None)
    return v if err == 0 else None


def find(e, pred, depth=0, max_depth=10):
    try:
        if pred(e):
            return e
    except Exception:
        pass
    if depth >= max_depth:
        return None
    for c in attr(e, "AXChildren") or []:
        r = find(c, pred, depth + 1, max_depth)
        if r is not None:
            return r
    return None


def window(pid, title, timeout=3.0):
    app = AXUIElementCreateApplication(pid)
    end = time.time() + timeout
    while time.time() < end:
        for w in attr(app, "AXWindows") or []:
            if attr(w, "AXTitle") == title:
                return w
        time.sleep(0.15)
    return None


def raise_window(pid, title):
    w = window(pid, title)
    if w is None:
        return False
    return AXUIElementPerformAction(w, "AXRaise") == 0


def press(e):
    return AXUIElementPerformAction(e, "AXPress") == 0


def set_colour_panel_hex(pid, hexrgb, timeout=3.0):
    """Drive the macOS Colors panel: RGB sliders, type the hex, close it (wx reads the colour on close)."""
    w = window(pid, "Colors", timeout)
    if w is None:
        raise RuntimeError("Colors panel did not open")
    tb = find(w, lambda e: attr(e, "AXRole") == "AXButton" and
              (attr(e, "AXDescription") == "Color Sliders" or attr(e, "AXTitle") == "Color Sliders"))
    if tb is not None:
        press(tb)
        time.sleep(0.4)
    pop = find(w, lambda e: attr(e, "AXRole") == "AXPopUpButton")
    if pop is not None and attr(pop, "AXValue") != "RGB Sliders":
        press(pop)
        time.sleep(0.5)
        item = find(pop, lambda e: attr(e, "AXRole") == "AXMenuItem" and attr(e, "AXTitle") == "RGB Sliders")
        if item is None:
            raise RuntimeError("RGB Sliders not found in the Colors panel")
        press(item)
        time.sleep(0.5)
    split = find(w, lambda e: attr(e, "AXRole") == "AXSplitGroup")
    kids = attr(split, "AXChildren") or []
    idx = [i for i, e in enumerate(kids) if attr(e, "AXValue") == "Hex Color #"]
    if not idx:
        raise RuntimeError("hex field not found in the Colors panel")
    f = kids[idx[0] + 1]
    AXUIElementSetAttributeValue(f, "AXFocused", True)
    AXUIElementSetAttributeValue(f, "AXValue", hexrgb.upper())
    AXUIElementPerformAction(f, "AXConfirm")
    time.sleep(0.4)
    press(attr(w, "AXCloseButton"))
    time.sleep(0.8)
