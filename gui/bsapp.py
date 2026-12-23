"""Drive the official, signed Bambu Studio through its GUI.

Bambu Studio draws its own widgets (Accessibility sees only the title bar) and ignores synthetic clicks sent
to a background window, so every action here:
  1. finds the official app (/Applications/BambuStudio.app) and pins its main window to a fixed frame,
  2. captures the window (CGWindowListCreateImage, point scale) and checks a visual landmark before acting,
  3. waits for a pause in the person's typing, brings the app forward for a moment, posts real HID events,
  4. hands focus and the pointer back.
Callers verify the effect against the printer status feed; this module never claims an action worked.
"""
import os
import subprocess
import time

import Quartz
from AppKit import NSWorkspace, NSRunningApplication, NSApplicationActivateIgnoringOtherApps
from ApplicationServices import (AXUIElementCreateApplication, AXUIElementCopyAttributeValue,
                                 AXUIElementSetAttributeValue, AXUIElementPerformAction, AXValueCreate, kAXValueCGPointType,
                                 kAXValueCGSizeType)
from PIL import Image

APP_PATH = os.environ.get("BSGUI_APP") or "/Applications/BambuStudio.app"   # override to test another copy
FRAME = (0, 30, 1920, 964)           # x, y, w, h in screen points (the visible screen); coordinates below are window points
STATE_DIR = os.path.expanduser("~/Library/Application Support/printer-gateway/gui")
REF_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "refs")
KEYS = {"0": 29, "1": 18, "2": 19, "3": 20, "4": 21, "5": 23, "6": 22, "7": 26, "8": 28, "9": 25, ".": 47,
        "return": 36, "escape": 53, "delete": 51, "tab": 48, "a": 0}


class GuiError(Exception):
    """exit_code: 3 control/landmark not found (nothing done), 6 outcome unknown."""
    def __init__(self, msg, exit_code=3, shot=None):
        super().__init__(msg)
        self.exit_code = exit_code
        self.shot = shot


# ------------------------------------------------------------------ app and window
def app_pid():
    for a in NSWorkspace.sharedWorkspace().runningApplications():
        b = a.bundleURL()
        if b is not None and b.path() == APP_PATH:
            return a.processIdentifier()
    return process_pid()


_CLI_SLICER_FLAGS = (
    "--slice",
    "--info",
    "--arrange",
    "--export-3mf",
    "--export-slicedata",
    "--outputdir",
)


def _filter_gui_pids(ps_output, exe_path):
    """Return PIDs from `ps -axo pid=,args=` matching `exe_path` while excluding headless CLI slicer invocations."""
    pids = []
    for raw_line in (ps_output or "").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        parts = line.split(None, 1)
        if len(parts) < 2:
            continue
        pid_str, args = parts
        try:
            pid = int(pid_str)
        except ValueError:
            continue
        if not args.startswith(exe_path):
            continue
        rest = args[len(exe_path):]
        if rest and not rest[0].isspace():
            continue
        tokens = rest.split()
        is_cli = any(
            tok in _CLI_SLICER_FLAGS or any(tok.startswith(flag + "=") for flag in _CLI_SLICER_FLAGS)
            for tok in tokens
        )
        if is_cli:
            continue
        pids.append(pid)
    return pids


def process_pid():
    """The app's GUI process from the process table. NSWorkspace drops an app as soon as it starts terminating —
    even while its Save dialog is still up and it never exits (2026-12-17) — so "is it gone?" asks this.
    Excludes headless CLI slicer invocations (--slice/--info/--arrange/etc.)."""
    exe = os.path.join(APP_PATH, "Contents/MacOS/BambuStudio")
    r = subprocess.run(["/bin/ps", "-axo", "pid=,args="], capture_output=True, text=True)
    pids = _filter_gui_pids(r.stdout, exe)
    return pids[0] if pids else None


def quit_app(timeout=60):
    """Quit the app and prove it exited. Answers "Bambu Studio - Save" with No (the open project is always a
    scratch copy; see printjob.open_file). Returns the seconds it took; raises if the process outlives timeout."""
    if __package__:
        from . import screen_status
    else:
        import screen_status
    t0 = time.time()
    pid = process_pid()
    if not pid:
        return 0.0
    # Bring it forward BEFORE asking it to quit: once quitting, macOS refuses to activate it (no running-app
    # handle, and AXFrontmost is ignored), so its Save dialog could never be answered (2026-12-17, twice).
    with Foreground(pid):
        time.sleep(0.3)
        a = NSRunningApplication.runningApplicationWithProcessIdentifier_(pid)
        if a:
            a.terminate()
        else:
            subprocess.run(["/usr/bin/osascript", "-e", 'tell application id "com.bambulab.bambu-studio" to quit'])
        answered = 0
        while time.time() - t0 < timeout:
            time.sleep(1.0)
            if not process_pid():
                return round(time.time() - t0, 1)
            # Find the dialog through Accessibility: wx hides it from the on-screen list whenever the app isn't
            # frontmost, and a quitting app loses frontmost. AXRaise + AXFrontmost still work on it (13:20).
            dlg = next((w for w in (AXUIElementCopyAttributeValue(AXUIElementCreateApplication(pid), "AXWindows",
                                                                   None)[1] or [])
                        if AXUIElementCopyAttributeValue(w, "AXTitle", None)[1] == "Bambu Studio - Save"), None)
            if dlg is None:
                continue
            AXUIElementPerformAction(dlg, "AXRaise")
            AXUIElementSetAttributeValue(AXUIElementCreateApplication(pid), "AXFrontmost", True)
            time.sleep(0.6)
            f = _ax_frame(dlg)
            w = next((x for x in windows(pid) if x["name"] == "Bambu Studio - Save"), None)
            if w is None:
                # It exists but isn't drawn: wx puts this dialog on screen only after the app loses focus and gets
                # it back (13:25 on 2026-12-17: 33 s frontmost, never on screen). Bounce focus via Finder.
                finder = next((a.processIdentifier() for a in NSWorkspace.sharedWorkspace().runningApplications()
                               if a.bundleIdentifier() == "com.apple.finder"), None)
                if finder:
                    AXUIElementSetAttributeValue(AXUIElementCreateApplication(finder), "AXFrontmost", True)
                    time.sleep(0.5)
                AXUIElementSetAttributeValue(AXUIElementCreateApplication(pid), "AXFrontmost", True)
                AXUIElementPerformAction(dlg, "AXRaise")
                time.sleep(0.8)
                f = _ax_frame(dlg)
                w = next((x for x in windows(pid) if x["name"] == "Bambu Studio - Save"), None)
            if not f or not w:
                continue
            no = [b for t, b in screen_status.ocr(capture(w["id"])) if t.strip() == "No"]
            if not no:              # still drawing: never click blind
                continue
            x, y = (no[0][0] + no[0][2]) / 2, (no[0][1] + no[0][3]) / 2
            if __package__:
                from . import evidence
            else:
                import evidence
            evidence.step("quit: answering Save with No", attempt=answered + 1, at=(round(f[0] + x), round(f[1] + y)),
                          owner=owner_at(f[0] + x, f[1] + y)[1])
            click(x, y, origin=(f[0], f[1]))
            answered += 1
            time.sleep(1.0)
    shot = save_shot(capture_screen(), "quit")
    raise GuiError("Bambu Studio did not exit within %ds (pid %d still running)" % (timeout, pid), exit_code=6, shot=shot)


def ensure_running(timeout=120):
    pid = app_pid()
    if pid:
        return pid
    subprocess.run(["/usr/bin/open", "-g", "-a", APP_PATH], check=False)
    end = time.time() + timeout
    while time.time() < end:
        pid = app_pid()
        if pid and main_window(pid):
            time.sleep(5)
            return pid
        time.sleep(1)
    raise GuiError("official Bambu Studio did not start")


def main_window(pid):
    """The largest on-screen layer-0 window of the app: (window id, bounds dict)."""
    best = None
    for w in Quartz.CGWindowListCopyWindowInfo(Quartz.kCGWindowListOptionOnScreenOnly
                                               | Quartz.kCGWindowListExcludeDesktopElements, Quartz.kCGNullWindowID):
        if w.get("kCGWindowOwnerPID") != pid or w.get("kCGWindowLayer") != 0:
            continue
        b = w["kCGWindowBounds"]
        area = b["Width"] * b["Height"]
        if best is None or area > best[2]:
            best = (w["kCGWindowNumber"], b, area)
    return (best[0], best[1]) if best else None


def windows(pid):
    """All on-screen layer-0 windows of the app (dialogs included), largest first."""
    out = []
    for w in Quartz.CGWindowListCopyWindowInfo(Quartz.kCGWindowListOptionOnScreenOnly
                                               | Quartz.kCGWindowListExcludeDesktopElements, Quartz.kCGNullWindowID):
        if w.get("kCGWindowOwnerPID") == pid and w.get("kCGWindowLayer") == 0:
            b = w["kCGWindowBounds"]
            out.append({"id": w["kCGWindowNumber"], "name": w.get("kCGWindowName") or "",
                        "x": int(b["X"]), "y": int(b["Y"]), "w": int(b["Width"]), "h": int(b["Height"])})
    return sorted(out, key=lambda d: -d["w"] * d["h"])


def pin_frame(pid):
    """Move/resize the main window to FRAME through Accessibility (window chrome is AX-visible)."""
    app = AXUIElementCreateApplication(pid)
    err, wins = AXUIElementCopyAttributeValue(app, "AXWindows", None)
    if err or not wins:
        raise GuiError("no Accessibility window for the app")
    target = None
    for w in wins:
        e, sz = AXUIElementCopyAttributeValue(w, "AXSize", None)
        e2, sub = AXUIElementCopyAttributeValue(w, "AXSubrole", None)
        if sub == "AXStandardWindow" and (target is None):
            target = w
    target = target or wins[0]
    x, y, w, h = FRAME
    AXUIElementSetAttributeValue(target, "AXPosition", AXValueCreate(kAXValueCGPointType, Quartz.CGPoint(x, y)))
    AXUIElementSetAttributeValue(target, "AXSize", AXValueCreate(kAXValueCGSizeType, Quartz.CGSize(w, h)))


def _frame_ok(b, tol=3):
    return all(abs(a - f) <= tol for a, f in zip((b["X"], b["Y"], b["Width"], b["Height"]), FRAME))


def restore_window(pid):
    """Un-hide the app and un-minimise its windows; return how, or None.

    Learned 2026-12-17: a hidden app refuses AX and NSRunningApplication.unhide from a background process
    (-25204 / False), and wx can keep drawing its window while hidden (AX then lists no windows, so pinning,
    stray-dialog closing and the Colors panel all fail). AX un-minimise works when only minimised (the wx main
    window's subrole is AXDialog, so no subrole filter). `open -g -a` unhides sometimes; only a plain
    `open -a` (what a Dock click sends) always does — it takes focus, so it waits for the user to pause and
    hands focus back, like a click."""
    app = AXUIElementCreateApplication(pid)

    def unminimise():
        err, wins = AXUIElementCopyAttributeValue(app, "AXWindows", None)
        for w in wins or []:
            e, mini = AXUIElementCopyAttributeValue(w, "AXMinimized", None)
            if mini:
                AXUIElementSetAttributeValue(w, "AXMinimized", False)

    def ok():
        return main_window(pid) is not None and not _ax_hidden(app)

    def wait_ok(s):
        end = time.time() + s
        while time.time() < end:
            if ok():
                return True
            time.sleep(0.3)
        return False

    if ok():
        return "none needed"
    unminimise()
    if wait_ok(2):
        return "ax"
    subprocess.run(["open", "-g", "-a", APP_PATH], timeout=10)
    time.sleep(1.0)
    unminimise()
    if wait_ok(3):
        return "open -g -a"
    wait_for_pause()
    prev = _front_app()
    subprocess.run(["open", "-a", APP_PATH], timeout=10)
    time.sleep(1.0)
    unminimise()
    good = wait_ok(4)
    if prev is not None and prev.processIdentifier() != pid:
        prev.activateWithOptions_(NSApplicationActivateIgnoringOtherApps)
    return "open -a" if good else None


def display_asleep():
    """True when the main display is asleep (screen off, not necessarily locked)."""
    return bool(Quartz.CGDisplayIsAsleep(Quartz.CGMainDisplayID()))


def wake_display(hold_s=15, timeout=5.0):
    """Wake an asleep display using Apple's built-in `caffeinate -u` assertion (no-op when already awake).
    Call *after* wait_for_pause(), since user-activity wake resets HID idle time."""
    if not display_asleep():
        return False
    try:
        subprocess.Popen(["/usr/bin/caffeinate", "-u", "-t", str(int(hold_s))],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except OSError:
        return False
    end = time.time() + timeout
    while time.time() < end:
        if not display_asleep():
            time.sleep(0.3)
            return True
        time.sleep(0.2)
    return not display_asleep()


def check_frame(pid):
    wake_display()
    mw = main_window(pid)
    if not mw or _ax_hidden(AXUIElementCreateApplication(pid)):
        restore_window(pid)
        mw = main_window(pid)
    if not mw:
        raise GuiError("official Bambu Studio has no visible window (minimised or hidden?)")
    b = mw[1]
    if not _frame_ok(b):
        pin_frame(pid)
        time.sleep(0.5)
        mw = main_window(pid)
        b = mw[1]
        if not _frame_ok(b):
            raise GuiError("could not pin the window frame (got %s)" % dict(b))
    return mw[0]


# ------------------------------------------------------------------ capture and landmarks
def capture(wid, path=None):
    if display_asleep():
        wake_display()
    img = Quartz.CGWindowListCreateImage(Quartz.CGRectNull, Quartz.kCGWindowListOptionIncludingWindow, wid,
                                         Quartz.kCGWindowImageBoundsIgnoreFraming)
    if img is None:
        raise GuiError("window capture returned nothing (Screen Recording permission?)")
    w, h = Quartz.CGImageGetWidth(img), Quartz.CGImageGetHeight(img)
    data = Quartz.CGDataProviderCopyData(Quartz.CGImageGetDataProvider(img))
    bpr = Quartz.CGImageGetBytesPerRow(img)
    im = Image.frombuffer("RGBA", (w, h), bytes(data), "raw", "BGRA", bpr, 1).convert("RGB")
    bounds = None
    for d in Quartz.CGWindowListCopyWindowInfo(Quartz.kCGWindowListOptionIncludingWindow, wid):
        bounds = d["kCGWindowBounds"]
    pw = int(bounds["Width"]) if bounds else w // 2
    im = im.resize((pw, h * pw // w))
    if path:
        im.save(path)
    return im


def capture_screen():
    """The whole main display at nominal (point) resolution — for things that aren't ours (covers, popups)."""
    img = Quartz.CGWindowListCreateImage(Quartz.CGRectInfinite, Quartz.kCGWindowListOptionOnScreenOnly,
                                         Quartz.kCGNullWindowID, Quartz.kCGWindowImageNominalResolution)
    if img is None:
        raise GuiError("screen capture returned nothing (Screen Recording permission?)")
    w, h = Quartz.CGImageGetWidth(img), Quartz.CGImageGetHeight(img)
    data = Quartz.CGDataProviderCopyData(Quartz.CGImageGetDataProvider(img))
    return Image.frombuffer("RGBA", (w, h), bytes(data), "raw", "BGRA", Quartz.CGImageGetBytesPerRow(img), 1).convert("RGB")


def save_shot(im, tag):
    os.makedirs(STATE_DIR, exist_ok=True)
    p = os.path.join(STATE_DIR, "%s-%s.png" % (time.strftime("%Y%m%d-%H%M%S"), tag))
    im.save(p)
    keep = sorted(f for f in os.listdir(STATE_DIR) if f.endswith(".png"))
    for f in keep[:-60]:
        os.remove(os.path.join(STATE_DIR, f))
    return p


def diff(im, box, ref_name):
    """Mean absolute difference (0..255) between a crop and a saved reference crop."""
    ref = Image.open(os.path.join(REF_DIR, ref_name + ".png")).convert("RGB")
    crop = im.crop(box).resize(ref.size)
    a, b = crop.tobytes(), ref.tobytes()
    return sum(abs(x - y) for x, y in zip(a, b)) / len(a)


def save_ref(im, box, ref_name):
    os.makedirs(REF_DIR, exist_ok=True)
    im.crop(box).save(os.path.join(REF_DIR, ref_name + ".png"))


def pixel(im, x, y):
    return im.getpixel((x, y))


def near(c1, c2, tol=40):
    return all(abs(a - b) <= tol for a, b in zip(c1, c2))


# ------------------------------------------------------------------ input
def idle_seconds():
    return Quartz.CGEventSourceSecondsSinceLastEventType(Quartz.kCGEventSourceStateHIDSystemState,
                                                         Quartz.kCGAnyInputEventType)


def wait_for_pause(pause=None, max_wait=600):
    """Wait until nobody has touched keyboard/mouse for `pause` seconds (default $BSAPP_IDLE_PAUSE or 5)."""
    pause = float(os.environ.get("BSAPP_IDLE_PAUSE", "5")) if pause is None else pause
    end = time.time() + max_wait
    while time.time() < end:
        if idle_seconds() >= pause:
            return True
        time.sleep(0.25)
    raise GuiError("the Mac was in continuous use for %d s; did not take focus" % max_wait, exit_code=8)


def front_pid():
    """PID of the focused app, from Accessibility (NSWorkspace.frontmostApplication goes stale without a run loop)."""
    from ApplicationServices import AXUIElementCreateSystemWide, AXUIElementGetPid
    err, app = AXUIElementCopyAttributeValue(AXUIElementCreateSystemWide(), "AXFocusedApplication", None)
    if err == 0 and app is not None:
        err, p = AXUIElementGetPid(app, None)
        if err == 0:
            return p
    fa = NSWorkspace.sharedWorkspace().frontmostApplication()
    return fa.processIdentifier() if fa is not None else None


def is_front(pid):
    return front_pid() == pid


def activate(pid, timeout=4.0):
    """Bring the app forward. NSRunningApplication.activate is refused unless the caller is frontmost
    (cooperative activation, macOS 14+), so fall back to Accessibility: AXFrontmost + AXRaise."""
    ra = NSRunningApplication.runningApplicationWithProcessIdentifier_(pid)
    if ra is not None:       # None while the app is quitting (e.g. holding a Save dialog): AX below still works
        ra.activateWithOptions_(NSApplicationActivateIgnoringOtherApps)
    end = time.time() + (timeout / 2 if ra is not None else 0)
    while time.time() < end:
        if is_front(pid):
            return True
        time.sleep(0.025)
    app = AXUIElementCreateApplication(pid)
    AXUIElementSetAttributeValue(app, "AXFrontmost", True)
    err, wins = AXUIElementCopyAttributeValue(app, "AXWindows", None)
    for w in wins or []:
        AXUIElementPerformAction(w, "AXRaise")
    end = time.time() + timeout / 2
    while time.time() < end:
        if is_front(pid):
            return True
        time.sleep(0.025)
    return False


class Foreground:
    """Context manager: bring the app forward (after a typing pause), restore focus + pointer afterwards."""
    def __init__(self, pid):
        self.pid = pid

    def __enter__(self):
        wait_for_pause()
        wake_display()
        self.prev = _front_app()
        self.cursor = Quartz.CGEventGetLocation(Quartz.CGEventCreate(None))
        if not activate(self.pid):
            if display_asleep():
                raise GuiError("could not wake display to bring Bambu Studio forward (Mac screen locked?)")
            raise GuiError("could not bring Bambu Studio forward")
        time.sleep(0.1)
        return self

    def __exit__(self, *exc):
        _mouse(Quartz.kCGEventMouseMoved, self.cursor.x, self.cursor.y)
        if self.prev is not None and self.prev.processIdentifier() != self.pid:
            self.prev.activateWithOptions_(NSApplicationActivateIgnoringOtherApps)
        return False


def _mouse(kind, sx, sy):
    Quartz.CGEventPost(Quartz.kCGHIDEventTap,
                       Quartz.CGEventCreateMouseEvent(None, kind, (sx, sy), Quartz.kCGMouseButtonLeft))


def owner_at(sx, sy):
    """(pid, app name) of whatever a click at screen point (sx, sy) would actually hit (Accessibility hit-test).
    Window lists can't answer this: Notification Center and the Dock keep transparent full-screen windows."""
    import ApplicationServices as AS
    err, el = AS.AXUIElementCopyElementAtPosition(AS.AXUIElementCreateSystemWide(), sx, sy, None)
    if err or el is None:
        return None, None
    pid = AS.AXUIElementGetPid(el, None)[1]
    a = NSRunningApplication.runningApplicationWithProcessIdentifier_(pid)
    return pid, (a.localizedName() if a else str(pid))


COVER_WAIT_S = 3      # a passing banner gets this long to leave; after that the window is slid out from under it
SCREEN = None
_last_cover = {}      # owner name -> when a cover by it outlasted COVER_WAIT_S (persistent: don't wait again)


def _screen():
    global SCREEN
    if SCREEN is None:
        b = Quartz.CGDisplayBounds(Quartz.CGMainDisplayID())
        SCREEN = (int(b.origin.x), int(b.origin.y), int(b.size.width), int(b.size.height))
    return SCREEN


def _ax_frame(w):
    e1, pos = AXUIElementCopyAttributeValue(w, "AXPosition", None)
    e2, size = AXUIElementCopyAttributeValue(w, "AXSize", None)
    if e1 or e2:
        return None
    import ApplicationServices as AS
    _, p = AS.AXValueGetValue(pos, kAXValueCGPointType, None)
    _, z = AS.AXValueGetValue(size, kAXValueCGSizeType, None)
    return (p.x, p.y, z.width, z.height)


def _ax_window_at(pid, sx, sy):
    """The app's own window under (sx, sy): the smallest one containing it (a dialog beats the main window)."""
    err, wins = AXUIElementCopyAttributeValue(AXUIElementCreateApplication(pid), "AXWindows", None)
    best = None
    for w in (wins or []) if not err else []:
        f = _ax_frame(w)
        if f and f[0] <= sx < f[0] + f[2] and f[1] <= sy < f[1] + f[3]:
            if best is None or f[2] * f[3] < best[1][2] * best[1][3]:
                best = (w, f)
    return best


def _ax_move(w, x, y):
    AXUIElementSetAttributeValue(w, "AXPosition", AXValueCreate(kAXValueCGPointType, Quartz.CGPoint(x, y)))


def _cover_left_edge(cover_pid, sx, sy, step=20):
    """Scan left along the click's row to where the cover ends (first point another app owns). Notifications
    stack down the right edge, sometimes the whole height, so 'left of the cover' clears them at any length."""
    X = _screen()[0]
    x = sx
    while x - step > X + 10:
        x -= step
        opid, _ = owner_at(x, sy)
        if opid != cover_pid:
            return x
    return None


def _offsets(sx, sy, cover_pid=None):
    """Window shifts that keep the click point on screen. First: just far enough left to clear the cover
    (owner's request 2026-12-17: moving down fails when notifications fill the right side). Then sideways moves,
    and vertical ones last."""
    X, Y, W, H = _screen()
    first = []
    if cover_pid:
        edge = _cover_left_edge(cover_pid, sx, sy)
        if edge is not None:
            dx = edge - 40 - sx
            if X + 10 <= sx + dx:
                first.append((int(dx), 0))
    out = []
    for dx in range(-1600, 1601, 200):
        for dy in range(-800, 801, 200):
            nx, ny = sx + dx, sy + dy
            if (dx or dy) and X + 10 <= nx < X + W - 10 and Y + 40 <= ny < Y + H - 90:   # clear of menu bar and Dock
                out.append((dy != 0, dx > 0, abs(dx) + abs(dy), dx, dy))   # horizontal before vertical, left first
    return first + [(dx, dy) for *_, dx, dy in sorted(out)]


class _Covered(Exception):
    pass


def _covered_by(pid, sx, sy):
    opid, name = owner_at(sx, sy)
    return None if opid is None or opid == pid else (opid, name)


def _click_at(sx, sy, settle):
    _mouse(Quartz.kCGEventLeftMouseDown, sx, sy)
    time.sleep(0.08)
    _mouse(Quartz.kCGEventLeftMouseUp, sx, sy)
    time.sleep(settle)


def _hover(sx, sy):
    _mouse(Quartz.kCGEventMouseMoved, sx - 2, sy - 2)   # hover first: wx custom buttons track mouse-enter
    time.sleep(0.12)
    _mouse(Quartz.kCGEventMouseMoved, sx, sy)
    time.sleep(0.12)


def click(x, y, origin=None, settle=0.15):
    """Click at window point (x, y). origin = (screen x, screen y) of the window (default FRAME).

    Never clicks through another app. If something else owns that spot (a notification — most are persistent
    here — another app's dialog, a macOS alert), it waits COVER_WAIT_S for it to leave, then slides the app's
    window under the click point out from under it (positions are window-relative, so moving keeps them valid;
    resizing would reflow the layout), clicks there, and puts the window back. Learned 2026-12-17: persistent
    notifications sat over Print plate and took the selftest's clicks."""
    if __package__:
        from . import evidence
    else:
        import evidence
    ox, oy = origin or FRAME[:2]
    sx, sy = ox + x, oy + y
    pid = app_pid()
    _hover(sx, sy)
    cov = _covered_by(pid, sx, sy)
    persistent = cov and time.time() - _last_cover.get(cov[1], 0) < 120
    end = time.time() + (0 if persistent else COVER_WAIT_S)
    while cov and time.time() < end:
        time.sleep(0.5)
        cov = _covered_by(pid, sx, sy)
    if not cov:
        _click_at(sx, sy, settle)
        return
    _last_cover[cov[1]] = time.time()
    hit = _ax_window_at(pid, sx, sy)
    if not hit:
        raise GuiError("click target (%d, %d) is covered by %s and no window of ours is under it" % (sx, sy, cov[1]),
                       exit_code=3, shot=save_shot(capture_screen(), "covered-screen"))
    win, (wx, wy, _, _) = hit
    tried = []
    try:
        for dx, dy in _offsets(sx, sy, cov[0]):
            _ax_move(win, wx + dx, wy + dy)
            time.sleep(0.35)
            f = _ax_frame(win)
            if not f or abs(f[0] - (wx + dx)) > 3 or abs(f[1] - (wy + dy)) > 3:
                tried.append((dx, dy, "window did not move there"))
                continue
            nx, ny = sx + dx, sy + dy
            c2 = _covered_by(pid, nx, ny)
            if c2:
                tried.append((dx, dy, c2[1]))
                continue
            evidence.step("click target covered; window slid aside", by=cov[1], shift=(dx, dy),
                          point=(round(sx), round(sy)), tries=len(tried) + 1)
            _hover(nx, ny)
            _click_at(nx, ny, settle)
            return
        im = capture_screen()
        evidence.shot("screen: click target covered by %s" % cov[1], im, points=[(sx, sy)])
        raise GuiError("click target (%d, %d) is covered by %s and no window position cleared it (%d tried)"
                       % (sx, sy, cov[1], len(tried)), exit_code=3, shot=save_shot(im, "covered-screen"))
    finally:
        _ax_move(win, wx, wy)
        time.sleep(0.2)


def key(name_or_code, cmd=False):
    code = KEYS[name_or_code] if isinstance(name_or_code, str) else name_or_code
    for down in (True, False):
        ev = Quartz.CGEventCreateKeyboardEvent(None, code, down)
        Quartz.CGEventSetFlags(ev, Quartz.kCGEventFlagMaskCommand if cmd else 0)
        Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev)
        time.sleep(0.03)


def type_text(text):
    """Type any printable ASCII through Unicode keyboard events (layout independent)."""
    for ch in text:
        for down in (True, False):
            ev = Quartz.CGEventCreateKeyboardEvent(None, 0, down)
            Quartz.CGEventKeyboardSetUnicodeString(ev, 1, ch)
            Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev)
            time.sleep(0.02)


def replace_field(x, y, text, origin=None):
    click(x, y, origin)
    key("a", cmd=True)
    key("delete")
    type_text(text)
    key("return")
    time.sleep(0.15)


def _ax_hidden(app):
    err, v = AXUIElementCopyAttributeValue(app, "AXHidden", None)
    return bool(v) if err == 0 else True


def _front_app():
    """The frontmost app as an NSRunningApplication, via AX (NSWorkspace.frontmostApplication goes stale in a
    process without a run loop and then names the wrong app to hand focus back to)."""
    p = front_pid()
    return NSRunningApplication.runningApplicationWithProcessIdentifier_(p) if p else None


def move(x, y, origin=None):
    """Move the pointer to window point (x, y)."""
    ox, oy = origin or FRAME[:2]
    _mouse(Quartz.kCGEventMouseMoved, ox + x, oy + y)


def scroll(px):
    """Scroll wheel under the pointer by px pixels (positive = content moves down / towards the top)."""
    Quartz.CGEventPost(Quartz.kCGHIDEventTap,
                       Quartz.CGEventCreateScrollWheelEvent(None, Quartz.kCGScrollEventUnitPixel, 1, int(px)))
