"""Bring an app forward, click a field, select all, type TEXT, press Return, then give focus and the
pointer back. Usage: fgtype.py PID X Y TEXT   (digits and '.' only)."""
import sys, time
import Quartz
from AppKit import NSWorkspace, NSRunningApplication, NSApplicationActivateIgnoringOtherApps

KEY = {"0": 29, "1": 18, "2": 19, "3": 20, "4": 21, "5": 23, "6": 22, "7": 26, "8": 28, "9": 25, ".": 47}
pid, x, y, text = int(sys.argv[1]), float(sys.argv[2]), float(sys.argv[3]), sys.argv[4]
if any(c not in KEY for c in text):
    raise SystemExit("digits and '.' only")
ws = NSWorkspace.sharedWorkspace()
prev = ws.frontmostApplication()
cur = Quartz.CGEventGetLocation(Quartz.CGEventCreate(None))
t0 = time.time()
NSRunningApplication.runningApplicationWithProcessIdentifier_(pid).activateWithOptions_(NSApplicationActivateIgnoringOtherApps)
for _ in range(40):
    if ws.frontmostApplication().processIdentifier() == pid:
        break
    time.sleep(0.025)
def mouse(kind):
    Quartz.CGEventPost(Quartz.kCGHIDEventTap, Quartz.CGEventCreateMouseEvent(None, kind, (x, y), Quartz.kCGMouseButtonLeft))
    time.sleep(0.05)
def key(code, flags=0):
    for down in (True, False):
        ev = Quartz.CGEventCreateKeyboardEvent(None, code, down)
        Quartz.CGEventSetFlags(ev, flags)
        Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev)
        time.sleep(0.03)
mouse(Quartz.kCGEventMouseMoved); mouse(Quartz.kCGEventLeftMouseDown); mouse(Quartz.kCGEventLeftMouseUp)
time.sleep(0.15)
key(0, Quartz.kCGEventFlagMaskCommand)          # Cmd-A
key(51)                                         # Delete
for c in text:
    key(KEY[c])
key(36)                                         # Return
time.sleep(0.15)
Quartz.CGEventPost(Quartz.kCGHIDEventTap, Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventMouseMoved, (cur.x, cur.y), Quartz.kCGMouseButtonLeft))
if prev.processIdentifier() != pid:
    prev.activateWithOptions_(NSApplicationActivateIgnoringOtherApps)
time.sleep(0.2)
print("front before: %s, now: %s, away %.2fs" % (prev.localizedName(), ws.frontmostApplication().localizedName(), time.time() - t0))
