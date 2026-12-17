"""Menu bar access for the official Bambu Studio (the menu bar IS Accessibility-visible).
  menu.py list [TOP]            list menu items (all top menus, or one)
  menu.py press TOP ITEM [SUB]  press a menu item by exact title (works with the app in the background)"""
import sys
from ApplicationServices import (AXUIElementCreateApplication, AXUIElementCopyAttributeValue,
                                 AXUIElementPerformAction)
import bsapp


def attr(el, name):
    err, v = AXUIElementCopyAttributeValue(el, name, None)
    return v if err == 0 else None


def top_menus(pid):
    bar = attr(AXUIElementCreateApplication(pid), "AXMenuBar")
    return [(attr(m, "AXTitle"), m) for m in attr(bar, "AXChildren") or []]


def items(menu_el):
    out = []
    for sub in attr(menu_el, "AXChildren") or []:          # AXMenu
        for it in attr(sub, "AXChildren") or []:            # AXMenuItem
            out.append((attr(it, "AXTitle") or "", it))
    return out


def find(pid, path):
    cur = dict(top_menus(pid)).get(path[0])
    if cur is None:
        raise bsapp.GuiError("no top menu %r" % path[0])
    for name in path[1:]:
        match = [el for t, el in items(cur) if t == name]
        if not match:
            raise bsapp.GuiError("no menu item %r under %r" % (name, path))
        cur = match[0]
    return cur


def press(pid, *path):
    el = find(pid, list(path))
    if attr(el, "AXEnabled") is False:
        raise bsapp.GuiError("menu item %r is disabled" % (path,), exit_code=4)
    err = AXUIElementPerformAction(el, "AXPress")
    if err:
        raise bsapp.GuiError("AXPress failed (%d) on %r" % (err, path))


if __name__ == "__main__":
    pid = bsapp.ensure_running()
    if sys.argv[1] == "list":
        for t, m in top_menus(pid):
            if len(sys.argv) > 2 and t != sys.argv[2]:
                continue
            print("==", t)
            for name, it in items(m):
                sub = items(it)
                print("  ", repr(name), "(disabled)" if attr(it, "AXEnabled") is False else "",
                      ("-> " + ", ".join(repr(s) for s, _ in sub)) if sub else "")
    else:
        press(pid, *sys.argv[2:])
        print("pressed", sys.argv[2:])
