"""Click a point in a process's window without moving the cursor or changing the front app.
Usage: bgclick.py PID X Y   (screen points). Reports the front app before and after."""
import sys, time
import Quartz
from AppKit import NSWorkspace

def front():
    return NSWorkspace.sharedWorkspace().frontmostApplication().localizedName()

pid, x, y = int(sys.argv[1]), float(sys.argv[2]), float(sys.argv[3])
win = int(sys.argv[4]) if len(sys.argv) > 4 else 0
before = front()
src = Quartz.CGEventSourceCreate(Quartz.kCGEventSourceStateHIDSystemState)
for kind in (Quartz.kCGEventMouseMoved, Quartz.kCGEventLeftMouseDown, Quartz.kCGEventLeftMouseUp):
    ev = Quartz.CGEventCreateMouseEvent(src, kind, (x, y), Quartz.kCGMouseButtonLeft)
    if win:
        Quartz.CGEventSetIntegerValueField(ev, 91, win)  # window under pointer
        Quartz.CGEventSetIntegerValueField(ev, 92, win)  # window that can handle it
    Quartz.CGEventPostToPid(pid, ev)
    time.sleep(0.05)
time.sleep(0.3)
print("front before:", before, "after:", front())
