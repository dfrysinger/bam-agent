"""Bring an app forward, click a screen point with a real (HID) click, then give focus and the
pointer back. Usage: fgclick.py PID X Y. Prints the front app before/after and timing."""
import sys, time
import Quartz
from AppKit import NSWorkspace, NSRunningApplication, NSApplicationActivateIgnoringOtherApps

pid, x, y = int(sys.argv[1]), float(sys.argv[2]), float(sys.argv[3])
ws = NSWorkspace.sharedWorkspace()
prev = ws.frontmostApplication()
cur = Quartz.CGEventGetLocation(Quartz.CGEventCreate(None))
t0 = time.time()
target = NSRunningApplication.runningApplicationWithProcessIdentifier_(pid)
target.activateWithOptions_(NSApplicationActivateIgnoringOtherApps)
for _ in range(40):
    if ws.frontmostApplication().processIdentifier() == pid:
        break
    time.sleep(0.025)
def post(kind, pt):
    Quartz.CGEventPost(Quartz.kCGHIDEventTap, Quartz.CGEventCreateMouseEvent(None, kind, pt, Quartz.kCGMouseButtonLeft))
post(Quartz.kCGEventMouseMoved, (x, y)); time.sleep(0.05)
post(Quartz.kCGEventLeftMouseDown, (x, y)); time.sleep(0.05)
post(Quartz.kCGEventLeftMouseUp, (x, y)); time.sleep(0.15)
post(Quartz.kCGEventMouseMoved, (cur.x, cur.y))
prev.activateWithOptions_(NSApplicationActivateIgnoringOtherApps)
time.sleep(0.2)
print("front before: %s, now: %s, away %.2fs" % (prev.localizedName(), ws.frontmostApplication().localizedName(), time.time() - t0))
