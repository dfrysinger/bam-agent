"""The official app's Device tab: locate controls from on-screen text, read state, act, verify.

All positions come from text anchors found by Vision OCR on a fresh capture, because the layout moves (the
camera panel widens while printing and pushes the control column right). Anchors:
  "Lamp"              -> control column (temperature targets, lamp, speed)
  "Control"           -> right edge of the progress panel (pause/resume and stop buttons)
  "Printing Progress" -> vertical position of the progress row
  "Unload"/"Load", "A1".."A4" -> AMS controls
Every action reads the state first and verifies the effect from the printer's own reporting (icons,
temperatures, readouts), never from a label that only reflects the click.
"""
import re
import sys
import time

import Quartz

if __package__:
    from . import bsapp, cloud, evidence, screen_status, tabs
else:
    import bsapp
    import cloud
    if not hasattr(cloud, "read"):
        from gui import cloud
    import evidence
    import tabs
    import screen_status


class Device:
    def __init__(self):
        self.pid = bsapp.ensure_running()
        self.wid = bsapp.check_frame(self.pid)
        self.dismiss_startup_dialogs()
        self.close_strays()
        self.im = None
        self.words = []

    def close_strays(self):
        """Close leftover modal dialogs. wx hides some dialogs when the app loses focus, but they stay modal and
        silently swallow every click on the main window (seen 2026-12-17 with the AMS humidity dialog)."""
        if __package__:
            from . import ax
        else:
            import ax
        from ApplicationServices import AXUIElementCreateApplication
        closed = []
        for w in ax.attr(AXUIElementCreateApplication(self.pid), "AXWindows") or []:
            if ax.attr(w, "AXSubrole") == "AXDialog" or ax.attr(w, "AXModal"):
                title = ax.attr(w, "AXTitle") or ""
                cb = ax.attr(w, "AXCloseButton")
                if cb is not None and ax.press(cb):
                    closed.append(title)
        if closed:
            evidence.step("closed leftover dialogs with their close button", titles=closed)
            print(time.strftime("%Y-%m-%d %H:%M:%S"), "closed leftover dialogs:", closed, file=sys.stderr, flush=True)   # bsgui.log
            time.sleep(0.8)
        return closed

    def stuck_popovers(self):
        return [w for w in self.all_windows() if w["layer"] >= 100 and w["w"] > 100]

    def dismiss_popover(self):
        """Close a live popover the way a person does: a click on empty panel space (the Control header row, left
        of the header). Escape and a title-bar click do not close them. Call while the app is in front."""
        ctl = self.need(r"^Control$", what="the Control header")
        bsapp.click(ctl["x"] - 200, ctl["y"])
        time.sleep(0.8)

    def close_popovers(self, restart=True, opener=None):
        """Popovers (window layer >= 100: the speed slider and the like) left open when the app loses focus become
        zombies: hidden while the app is in the background, back on screen (across tabs) whenever it is in front,
        invisible to Accessibility, and no click closes them (2026-12-17, reproduced). Only a restart clears one --
        the printer is not affected. The owner's fix, verified: click the control that opened it (`opener`, a
        geom() key such as "speed"). So: with the app in front, click the opener; else a click on empty panel
        space; restart if it survives.
        Returns what it did, or None when nothing was up."""
        if not getattr(self, "wid", None):
            self.wid = bsapp.check_frame(self.pid)
        with bsapp.Foreground(self.pid):
            time.sleep(0.8)
            if not self.stuck_popovers():
                return None
            did = None
            try:
                self.refresh()
                if opener:
                    bsapp.click(*self.geom()[opener])
                    time.sleep(1.0)
                    did = "clicked its opener (%s)" % opener
                if self.stuck_popovers():
                    self.dismiss_popover()
                    did = "dismissed with an empty-space click"
            except (bsapp.GuiError, KeyError):
                pass
            left = len(self.stuck_popovers())
        if left:
            if not restart:
                return "still up (zombie)"
            bsapp.quit_app()
            self.pid = bsapp.ensure_running()
            self.wid = bsapp.check_frame(self.pid)
            self.dismiss_startup_dialogs()
            did = "restarted the app (zombie popover)"
        evidence.step("closed a stuck popover", how=did)
        print(time.strftime("%Y-%m-%d %H:%M:%S"), "stuck popover:", did, file=sys.stderr, flush=True)   # bsgui.log
        return did

    # ------------------------------------------------------------- capture and anchors
    def refresh(self):
        self.im = bsapp.capture(self.wid)
        screen_status._CACHE.clear()
        self.words = screen_status.ocr(self.im)
        screen_status._CACHE[id(self.im)] = self.words
        return self.im

    def find(self, pattern, region=None, exact=False):
        """Centre of the first OCR text matching pattern (regex, or exact text) inside region."""
        hits = []
        for t, (x0, y0, x1, y1) in self.words:
            cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
            if region and not (region[0] <= cx <= region[2] and region[1] <= cy <= region[3]):
                continue
            if (t.strip() == pattern) if exact else re.search(pattern, t):
                hits.append((cy, cx, t, (x0, y0, x1, y1)))
        if not hits:
            return None
        hits.sort()
        cy, cx, t, box = hits[0]
        return {"x": cx, "y": cy, "text": t, "box": box}

    def need(self, pattern, region=None, exact=False, what=None):
        a = self.find(pattern, region, exact)
        if not a:
            if self.printer_offline():
                raise bsapp.GuiError("printer offline: the app shows 'Failed to connect to the printer'",
                                     exit_code=4)
            p = bsapp.save_shot(self.im, "missing")
            raise bsapp.GuiError("could not find %s on the Device tab (screenshot %s)" % (what or pattern, p),
                                 exit_code=3, shot=p)
        return a

    def text(self, region):
        return screen_status.text_in(self.im, region)

    # ------------------------------------------------------------- navigation
    def dismiss_startup_dialogs(self):
        names = {w["name"]: w for w in self.all_windows()}
        with_fg = [n for n in ("Configuration update", "Bambu Studio - Restore") if n in names]
        if not with_fg:
            return
        with bsapp.Foreground(self.pid):
            for n in ("Configuration update", "Bambu Studio - Restore"):   # top one first
                w = next((x for x in self.all_windows() if x["name"] == n), None)
                if not w:
                    continue
                if n == "Configuration update":     # OK: install Bambu's preset update so it stops asking
                    xy = self._find_in_window(w, r"^OK$", (w["w"] - 123, w["h"] - 47),
                                              region=(0, w["h"] * 0.6, w["w"], w["h"]),
                                              what="Configuration update OK", allow_fallback=True)
                    bsapp.click(*xy, origin=(w["x"], w["y"]))
                else:                               # Cancel: do not replace the open project
                    xy = self._find_in_window(w, r"^Cancel$", (w["w"] - 62, w["h"] - 22),
                                              region=(0, w["h"] * 0.6, w["w"], w["h"]),
                                              what="Restore Cancel", allow_fallback=True)
                    bsapp.click(*xy, origin=(w["x"], w["y"]))
                time.sleep(0.8)

    def all_windows(self):
        out = []
        for w in Quartz.CGWindowListCopyWindowInfo(Quartz.kCGWindowListOptionOnScreenOnly, Quartz.kCGNullWindowID):
            if w.get("kCGWindowOwnerPID") == self.pid:
                b = w["kCGWindowBounds"]
                out.append({"id": w["kCGWindowNumber"], "layer": w["kCGWindowLayer"], "name": w.get("kCGWindowName") or "",
                            "x": int(b["X"]), "y": int(b["Y"]), "w": int(b["Width"]), "h": int(b["Height"])})
        return out

    def dialog(self, name, timeout=5.0):
        end = time.time() + timeout
        while time.time() < end:
            for w in self.all_windows():
                if w["name"] == name:
                    return w
            time.sleep(0.15)
        return None

    def popup(self, timeout=3.0, min_layer=100):
        end = time.time() + timeout
        while time.time() < end:
            for w in self.all_windows():
                if w["layer"] >= min_layer and w["w"] > 100:
                    return w
            time.sleep(0.1)
        return None

    def show_device_tab(self, need_printer=True):
        """Device tab, Status page, control panel located. Idempotent. Grounds on the tab bar (tabs.ensure), then on
        the Status page's own section header; a human may have left the app anywhere.
        need_printer (default): refuse with exit 4 while the app shows the printer offline. With the printer off
        the whole panel still renders, so without this every action "worked" against nothing (13:31, 2026-12-17:
        light/temp/unload/load dry runs passed, ams-get returned data, camera saved a stale frame). Only pure
        observers (the status poller, camera-stop) pass need_printer=False."""
        tabs.ensure(self, "Device")
        if not self.control_header():
            status = self.find(r"^Status$", (0, 100, 220, 300))
            evidence.expect(status is not None, "the Device tab's left menu shows Status", expected="Status",
                            observed=status["text"] if status else "not found", im=self.im, box=(0, 100, 220, 300), exit_code=3)
            with bsapp.Foreground(self.pid):
                time.sleep(0.2)
                bsapp.click(status["x"], status["y"])
            time.sleep(1.5)
            self.refresh()
        if self.printer_offline():
            c_live = cloud.read()
            if need_printer and c_live is not None and c_live["age_s"] < 30:
                evidence.step("app showed offline while cloud report is fresh; re-checking once",
                              cloud_age_s=c_live["age_s"])
                time.sleep(3.0)
                self.refresh()
        if self.printer_offline():
            icon = self.connection_icon() or {}
            evidence.expect(not need_printer, "printer must be online",
                            expected="online", observed="offline: 'Failed to connect' banner or connection icon not "
                            "green (green px %s, orange px %s)"
                            % (icon.get("green_px"), icon.get("orange_px")), im=self.im,
                            box=icon.get("box") or (0, 60, 240, 110), exit_code=4)
            return self
        hdr = self.control_header()
        evidence.expect(hdr is not None, "Device > Status shows its Control panel header",
                        expected="Control", observed="%s at (%d, %d)" % (hdr["text"], hdr["x"], hdr["y"]) if hdr
                        else "not found", im=self.im, box=self.CONTROL_REGION, exit_code=3,
                        consts={"Device.CONTROL_REGION": self.CONTROL_REGION})
        return self

    # ------------------------------------------------------------- geometry
    # Anchors, chosen to belong to what they locate (2026-12-17, both themes, ±2 px across captures):
    #   "Control" header (1351,96)   -> the control column; Lamp label = header + LAMP_FROM_CONTROL
    #   "Lamp" label itself          -> cross-check when OCR reads it (it often doesn't in light mode)
    #   "Printing Progress" header   -> the job panel
    CONTROL_REGION = (1300, 75, 1500, 120)
    LAMP_FROM_CONTROL = (80, 293)
    ANCHOR_AGREE_PX = 12

    def control_header(self):
        return self.find(r"^Control$", self.CONTROL_REGION)

    def lamp_label(self):
        """The Lamp label's centre: from the Control header, confirmed by the Lamp label when it is read."""
        ctl = self.control_header()
        if not ctl:
            return None
        x, y = ctl["x"] + self.LAMP_FROM_CONTROL[0], ctl["y"] + self.LAMP_FROM_CONTROL[1]
        seen = self.find(r"(^|\s)Lamp$", (x - 60, y - 30, x + 60, y + 30))
        if seen:
            off = max(abs(seen["x"] - x), abs(seen["y"] - y))
            evidence.expect(off <= self.ANCHOR_AGREE_PX, "Lamp label sits where the Control header predicts",
                            expected=(round(x), round(y)), observed=(round(seen["x"]), round(seen["y"])),
                            im=self.im, box=seen["box"], exit_code=3,
                            consts={"Device.LAMP_FROM_CONTROL": self.LAMP_FROM_CONTROL})
            return seen
        evidence.step("Lamp label not read; placed from the Control header", control=(ctl["x"], ctl["y"]))
        return {"x": x, "y": y, "text": "Lamp (from Control)", "box": (x - 20, y - 8, x + 20, y + 8)}

    def geom(self):
        lamp = self.lamp_label()
        if not lamp:
            lamp = self.need(r"^Control$", self.CONTROL_REGION, what="the Control panel header")
        prog = self.need(r"Printing Progress", what="the Printing Progress header")
        lx, ly = lamp["x"], lamp["y"]
        bar_y = int(prog["y"] + 99)
        # Theme-independent (light mode broke "max(p) > 150" at 11:41 on 2026-12-17: the whole light panel is
        # bright, so the bar "ended" at the panel edge and pause/stop were looked for in empty space).
        # 1) the red stop square, present whenever a job is shown, identical in both themes;
        # 2) else the bar's right end by contrast with the panel background just below it.
        x_lo, x_hi = int(prog["x"]) + 100, min(self.im.width - 1, int(lx) - 60)
        reds = [x for x in range(x_lo, x_hi) for y in range(bar_y - 10, bar_y + 6, 2)
                if (lambda q: q[0] > 170 and q[1] < 90 and q[2] < 90)(self.im.getpixel((x, y)))]
        if reds:
            stop_x = (min(reds) + max(reds)) / 2
            bar_end = stop_x - 79
            evidence.step("progress anchors from the red stop square", stop_x=round(stop_x))
        else:
            bg = sum(self.im.getpixel((x_lo, bar_y + 25))[:3]) / 3
            ends = [x for x in range(x_lo, x_hi) if abs(sum(self.im.getpixel((x, bar_y))[:3]) / 3 - bg) > 12]
            bar_end = max(ends) if ends else None
            evidence.step("progress bar end by contrast", background=round(bg), bar_end=bar_end)
        if bar_end is None:
            raise bsapp.GuiError("could not find the progress bar", exit_code=3, shot=bsapp.save_shot(self.im, "bar"))
        g = {
            "lamp": (lx, ly - 17),
            "nozzle_target": (lx - 33, ly - 232),
            "bed_target": (lx - 33, ly - 177),
            "speed": (lx - 68, ly - 12),
            "pause": (bar_end + 44, prog["y"] + 97),
            "stop": (bar_end + 79, prog["y"] + 97),
            "temps_region": (lx - 110, ly - 260, lx + 60, ly - 150),
            "nozzle_region": (lx - 110, ly - 250, lx + 60, ly - 215),
            "bed_region": (lx - 110, ly - 195, lx + 60, ly - 160),
            "speed_region": (lx - 110, ly - 10, lx - 30, ly + 12),
            "progress_region": (prog["x"] - 80, prog["y"] + 20, bar_end + 20, prog["y"] + 160),
        }
        return g

    # ------------------------------------------------------------- reading
    def icon_state(self, g=None):
        """'running' (orange pause icon), 'paused' (green play icon) or 'idle' (no icon)."""
        g = g or self.geom()
        x, y = int(g["pause"][0]), int(g["pause"][1])
        px = [self.im.getpixel((i, j)) for i in range(x - 7, x + 7) for j in range(y - 7, y + 7)]
        orange = sum(1 for p in px if p[0] > 200 and 60 < p[1] < 160 and p[2] < 80)
        green = sum(1 for p in px if p[1] > 140 and p[0] < 120 and p[2] < 140)
        if orange > green and orange > 5:
            return "running"
        if green > 5:
            return "paused"
        return "idle"

    def lamp_on(self, g=None):
        g = g or self.geom()
        x, y = int(g["lamp"][0]), int(g["lamp"][1]) - 8
        px = [self.im.getpixel((i, j)) for i in range(x - 8, x + 8) for j in range(y - 8, y + 8)]
        return sum(1 for p in px if p[1] > 150 and p[0] < 140 and p[2] < 140) > 6

    @staticmethod
    def _pair(s):
        m = re.search(r"(-?\d+)\s*/\s*(-?\d+)", s)
        return (int(m.group(1)), int(m.group(2))) if m else (None, None)

    def printer_offline(self):
        """True when the app does not have a live printer connection. Two signs, either is enough:
          - the orange "Failed to connect to the printer" banner above the device list;
          - the connection icon right of the printer's name is not green (orange when lost).
        The icon matters because in cloud mode the app flips back to a stale "connected" view of a powered-off
        printer with no banner (13:33 on 2026-12-17: plug off 3.5 min, panel showed 27 C and Finished)."""
        if self.find(r"Failed to connect to the printer", (0, 60, 240, 110)) is not None:
            return True
        icon = self.connection_icon()
        return icon is not None and not icon["green"]

    def connection_icon(self):
        """{"green": bool, "orange": bool, "box"} for the icon right of the printer name in the device list,
        or None when the name isn't visible. Measured 2026-12-17: connected = 22 (dark) / 46 (light) green
        pixels, offline = 0 green and ~10 orange."""
        name = self.find(r"Bambu Lab", (0, 60, 220, 200))
        if not name:
            return None
        x0, y0, x1, y1 = [int(v) for v in name["box"]]
        y = (y0 + y1) // 2
        box = (x1 + 5, y - 8, x1 + 45, y + 8)
        px = [self.im.getpixel((x, yy))[:3] for x in range(box[0], box[2]) for yy in range(box[1], box[3])]
        g = sum(1 for p in px if p[1] > 140 and p[1] > p[0] + 40 and p[1] > p[2] + 20)
        o = sum(1 for p in px if p[0] > 180 and p[0] > p[1] + 50 and p[2] < 120)
        return {"green": g >= 8, "orange": o >= 5, "box": box, "green_px": g, "orange_px": o}

    def read(self):
        """Full readable state of the Device tab."""
        if self.printer_offline():
            return {"state": "OFFLINE", "connected": False, "subtask_name": "", "layer_num": 0, "total_layers": 0,
                    "progress": 0, "remaining_time": 0, "finish_time": None,
                    "temperatures": {"nozzle": None, "nozzle_target": None, "bed": None, "bed_target": None},
                    "speed_pct": None, "chamber_light": None, "ams": None,
                    "note": "the app shows 'Failed to connect to the printer'"}
        g = self.geom()
        noz, noz_t = self._pair(self.text(g["nozzle_region"]))
        bed, bed_t = self._pair(self.text(g["bed_region"]))
        prog = self.text(g["progress_region"])
        layer = re.search(r"Layer:\s*(\d+)\s*/\s*(\d+)", prog)
        pct = re.search(r"(\d+)\s*%", prog)
        remain = re.search(r"-\s*(?:(\d+)\s*h)?\s*(\d+)\s*min", prog)
        finish = re.search(r"Estimated finish time:\s*([\d:]+)", prog)
        sp = re.search(r"(\d+)\s*%", self.text(g["speed_region"]))
        x0, y0, x1, y1 = g["progress_region"]
        job = ""
        for t, b in sorted(self.words, key=lambda e: (e[1][1], e[1][0])):
            cx, cy = (b[0] + b[2]) / 2, (b[1] + b[3]) / 2
            if x0 <= cx <= x1 and y0 <= cy <= y1 and not re.search(
                    r"Layer|%|min|Estimated|\d+\.\d+\s*g$|^\d+$|N/A|^Printing$|^Paused|^Prepar", t):
                job = t
                break
        icon = self.icon_state(g)
        state = {"running": "RUNNING", "paused": "PAUSE"}.get(icon, "IDLE")
        if icon == "running" and not layer:
            state = "PREPARE"
        # The app has no "finished" display: at the end the pause/stop icons vanish, as when idle, but the layer
        # count stays at N/N (seen 11:55 on 2026-12-17, 28/28). A stopped print shows N/A instead (00:35).
        if icon == "idle" and layer and int(layer.group(1)) == int(layer.group(2)) > 0:
            state = "FINISH"
        return {
            "source": "official-app-screen", "state": state,
            "subtask_name": job if icon != "idle" else "",
            "layer_num": int(layer.group(1)) if layer else 0,
            "total_layers": int(layer.group(2)) if layer else 0,
            "progress": int(pct.group(1)) if pct and icon != "idle" else 0,
            "remaining_time": (int(remain.group(1) or 0) * 60 + int(remain.group(2))) if remain and icon != "idle" else 0,
            "finish_time": finish.group(1) if finish and icon != "idle" else None,
            "temperatures": {"nozzle": noz, "nozzle_target": noz_t, "bed": bed, "bed_target": bed_t},
            "speed_pct": int(sp.group(1)) if sp else None,
            "chamber_light": self.lamp_on(g),
            "ams": self.read_ams(),
        }

    _AMS_BADGE_RE = re.compile(r"^(HT[\s-]?[1-8]|[A-D][1-9])$")
    _BLOCKING_MODAL_RE = re.compile(
        r"(firmware|update\s+available|hms|error|warning|disconnect|offline|sign\s*in|log\s*in|bambu\s+studio\s*-\s*save)",
        re.I,
    )

    def detect_blocking_modal(self, expected_titles=()):
        """Return the first unexpected modal/error dialog window blocking Bambu Studio, or None."""
        allow = {str(t).strip().lower() for t in (expected_titles or ())}
        for w in self.all_windows():
            name = str(w.get("name") or "").strip()
            if not name or name.lower() in allow:
                continue
            if w.get("layer", 0) == 0 and w.get("w", 0) > 1200:
                continue  # main Studio window
            if self._BLOCKING_MODAL_RE.search(name):
                return w
        return None

    def _discover_ams_badges(self, ar):
        """Discover visible AMS slot badges dynamically above Auto-refill (supports A1..D4, A1..A9, HT1..HT8)."""
        region = (ar["x"] - 80, max(0, ar["y"] - 260), min(self.im.width, ar["x"] + 560), ar["y"] - 50)
        found = {}
        for t, b in self.words:
            cx, cy = (b[0] + b[2]) / 2.0, (b[1] + b[3]) / 2.0
            if not (region[0] <= cx <= region[2] and region[1] <= cy <= region[3]):
                continue
            tok = re.sub(r"[\s-]+", "", t.strip().upper())
            if self._AMS_BADGE_RE.fullmatch(tok) and tok not in found:
                found[tok] = (cx, cy)
        # Sort by row (rounded ~40px bands) then x so multi-row 7/9-slot racks keep natural order
        ordered = sorted(found.items(), key=lambda kv: (round(kv[1][1] / 40.0), kv[1][0]))
        return ordered

    def read_ams(self):
        slots = []
        ar = self.find(r"Auto-refill")
        if not ar:
            return {"humidity_pct": None, "slots": []}
        discovered = self._discover_ams_badges(ar)
        discovered_map = dict(discovered)
        # Keep deterministic 4-slot fallback for classic P1S/X1/A1 captures where one badge OCR is missed,
        # while seamlessly supporting 5-9 slot racks (P3C/H3C), multi-AMS (B1..D4), and AMS-HT (HT1..HT8).
        use_dynamic = any(lbl not in ("A1", "A2", "A3", "A4") for lbl, _ in discovered)
        if use_dynamic:
            targets = [(i, lbl, (bx, by + 62)) for i, (lbl, (bx, by)) in enumerate(discovered)]
        else:
            targets = []
            for i, dx in enumerate(self.SLOT_DX):
                lbl = "A%d" % (i + 1)
                if lbl in discovered_map:
                    bx, by = discovered_map[lbl]
                    targets.append((i, lbl, (bx, by + 62)))
                else:
                    targets.append((i, lbl, (ar["x"] + dx, ar["y"] - 99)))

        for i, slot_lbl, (sx, sy) in targets:
            sx_i = max(30, min(self.im.width - 31, int(sx)))
            sy_i = max(30, min(self.im.height - 31, int(sy)))
            body = self.text((sx - 28, sy - 15, sx + 28, sy + 15))
            if not body:
                # white text on a light/saturated spool (teal A3, 2026-12-17) is missed by the full-window pass;
                # the same crop at 3x reads it
                crop = self.im.crop((sx_i - 30, sy_i - 20, sx_i + 30, sy_i + 20)).resize((180, 120))
                body = " ".join(t for t, _ in screen_status.ocr(crop))
            label = body.split(" ")[0] if body else ""
            col = self.im.getpixel((sx_i, sy_i - 22))     # spool colour above the label
            # Non-OCR existence signal: loaded spools draw a bottom edit-pencil or RFID icon inside
            # the lower strip (sy+12..sy+24) contrasting against the spool fill, whereas empty slots
            # have 0 contrasting icon pixels. Keeps `exists` accurate even when a mid-tone filament
            # colour obscures the material label from Vision OCR.
            top_px = [self.im.getpixel((sx_i + ox, sy_i - 22))[:3] for ox in range(-18, 19, 3)]
            avg_top = tuple(sum(p[c] for p in top_px) / len(top_px) for c in range(3))
            icon_px = sum(
                1
                for ox in range(-10, 11, 2)
                for oy in range(12, 24, 2)
                if max(abs(self.im.getpixel((sx_i + ox, sy_i + oy))[c] - avg_top[c]) for c in range(3)) > 25
            )
            # the feeding slot has a green outline: ~30 green px on its left edge (x = centre-27), others 0
            edge = [self.im.getpixel((sx_i - 27, y))[:3] for y in range(sy_i - 30, sy_i + 30, 2)]
            active = sum(1 for p in edge if p[1] > 140 and p[1] > p[0] + 50 and p[1] > p[2] + 40) >= 10
            is_empty_ocr = label.lower() == "empty"
            exists = (not is_empty_ocr) and (label not in ("", "?") or icon_px >= 6)
            slots.append({"id": i, "slot": slot_lbl, "label": label, "exists": exists,
                          "colour": "%02X%02X%02X" % col[:3], "xy": (sx, sy), "active": active})
        hum = re.search(r"(\d+)\s*%", self.text((ar["x"] + 20, ar["y"] - 205, ar["x"] + 150, ar["y"] - 170)))
        return {"humidity_pct": int(hum.group(1)) if hum else None, "slots": slots}

    SLOT_DX = (-4, 58, 122, 185)

    # ------------------------------------------------------------- actions
    def _click(self, xy, settle=0.4):
        with bsapp.Foreground(self.pid):
            time.sleep(0.3)
            bsapp.click(xy[0], xy[1])
            time.sleep(settle)

    def _wait_both(self, screen_pred, cloud_pred, timeout, every=1.5, use_cloud=None):
        """Wait for verification: when a cloud report is live, cloud_pred(c) is authoritative (and we refresh
        the screen once it confirms to record a soft diagnostic check); without a cloud feed, screen_pred() is
        authoritative. Returns (screen_ok, cloud_ok, last_cloud)."""
        if use_cloud is None:
            use_cloud = cloud.read() is not None
        end = time.time() + timeout
        s_ok, c_ok, c_last = False, not use_cloud, cloud.read()
        last_req = 0.0
        while time.time() < end:
            if use_cloud and not c_ok and time.time() - last_req >= 4.0:
                cloud.request_refresh()
                last_req = time.time()
            time.sleep(every)
            c_last = cloud.read()
            c_ok = (c_last is not None and bool(cloud_pred(c_last))) if use_cloud else True
            if use_cloud and c_ok:
                self.refresh()
                try:
                    s_ok = bool(screen_pred())
                except bsapp.GuiError:
                    s_ok = False
                return s_ok, True, c_last
            if not use_cloud:
                self.refresh()
                try:
                    s_ok = bool(screen_pred())
                except bsapp.GuiError:
                    s_ok = False
                if s_ok:
                    return True, True, c_last
        self.refresh()
        try:
            s_ok = bool(screen_pred())
        except bsapp.GuiError:
            s_ok = False
        return s_ok, c_ok, c_last

    def _expect_cloud(self, use_cloud, c_ok, assumption, expected, observed):
        if not use_cloud:
            evidence.step("cloud report unavailable; verified on screen only", check=assumption)
            return
        evidence.expect(c_ok, assumption, expected=expected, observed=observed, exit_code=6)

    def _in_start_sequence(self, c=None):
        """True while a print is in its start sequence (layer 0), when P1S ignores pause and speed."""
        if c is not None:
            return cloud.in_start_sequence(c)
        r = self.read()
        return r.get("state") in ("PREPARE", "RUNNING") and (r.get("layer_num") or 0) == 0

    @staticmethod
    def _around(pt, r=40):
        return (pt[0] - r, pt[1] - r, pt[0] + r, pt[1] + r)

    def _claim_state(self, text, box=None, **readback):
        """Success statement for the evidence bundle, with the screen region the reading came from."""
        if box is not None:
            evidence.shot("read back: " + text, self.im, boxes=[box])
        evidence.claim(text, **readback)

    def set_light(self, on, dry_run=False):
        self.show_device_tab()
        g = self.geom()
        c = cloud.read()
        use_cloud = c is not None
        lamp_box = self._around(g["lamp"])
        already = (c["chamber_light"] is on) if (use_cloud and c["chamber_light"] is not None) else (self.lamp_on(g) == on)
        if already:
            self._claim_state("lamp was already %s" % ("on" if on else "off"), lamp_box, light=on,
                              cloud_verified=use_cloud)
            return {"changed": False, "light": on, "cloud_verified": use_cloud}
        if dry_run:
            evidence.shot("would click lamp", self.im, boxes=[lamp_box], points=[g["lamp"]])
            return {"dry_run": True, "light_now": not on, "would_click": g["lamp"]}
        self._click(g["lamp"])
        evidence.step("clicked lamp", at=g["lamp"])
        s_ok, c_ok, c_after = self._wait_both(lambda: self.lamp_on() == on, lambda r: r["chamber_light"] is on,
                                              15, use_cloud=use_cloud)
        evidence.expect(s_ok, "lamp icon shows the new state within 15 s", expected="on" if on else "off",
                        observed="on" if self.lamp_on() else "off", im=self.im, box=lamp_box, click=g["lamp"],
                        consts={"lamp_point": g["lamp"]}, soft=use_cloud)
        self._expect_cloud(use_cloud, c_ok, "cloud report confirms chamber light is %s within 15 s"
                           % ("on" if on else "off"), expected=on,
                           observed=c_after.get("chamber_light") if c_after else None)
        self._claim_state("lamp is %s" % ("on" if on else "off"), lamp_box, light=on, cloud_verified=use_cloud)
        return {"changed": True, "light": on, "cloud_verified": use_cloud}

    TEMP_BOUNDS = {"bed": (0, 110), "nozzle": (0, 300)}

    def set_temp(self, which, target, dry_run=False):
        if which not in self.TEMP_BOUNDS:
            raise bsapp.GuiError("heater must be 'bed' or 'nozzle', got %r" % (which,), exit_code=64)
        if isinstance(target, bool):
            raise bsapp.GuiError("temperature target must be an integer", exit_code=64)
        try:
            target = int(target)
        except (TypeError, ValueError):
            raise bsapp.GuiError("temperature target must be an integer", exit_code=64)
        lo, hi = self.TEMP_BOUNDS[which]
        if not (lo <= target <= hi):
            raise bsapp.GuiError(
                "%s temperature %d °C is outside safe range %d..%d °C" % (which, target, lo, hi),
                exit_code=64,
            )
        self.show_device_tab()
        g = self.geom()
        c = cloud.read()
        use_cloud = c is not None
        key = "%s_target" % which
        if dry_run:
            return {"dry_run": True, "which": which, "now": self._pair(self.text(g["%s_region" % which])),
                    "would_type": target, "field": g[key]}
        with bsapp.Foreground(self.pid):
            time.sleep(0.3)
            bsapp.replace_field(g[key][0], g[key][1], str(target))
        region = "%s_region" % which
        evidence.step("typed target", which=which, target=target, field=g[key])
        s_ok, c_ok, c_after = self._wait_both(lambda: self._pair(self.text(self.geom()[region]))[1] == target,
                                              lambda r: r[key] == target, 20, use_cloud=use_cloud)
        g = self.geom()
        evidence.expect(s_ok, "%s readout shows target %d within 20 s" % (which, target), expected=target,
                        observed=self.text(g[region]), im=self.im, box=g[region], click=g[key],
                        consts={"field": g[key], "region": g[region]}, soft=use_cloud)
        self._expect_cloud(use_cloud, c_ok, "cloud report confirms %s target is %d within 20 s" % (which, target),
                           expected=target, observed=c_after.get(key) if c_after else None)
        self._claim_state("%s target is %d °C" % (which, target), g[region], which=which, target=target,
                          readout=self.text(g[region]), cloud_verified=use_cloud)
        return {"which": which, "target": target, "cloud_verified": use_cloud}

    SPEEDS = {"silent": (45, 50), "standard": (135, 100), "sport": (225, 124), "ludicrous": (315, 166)}
    SPEED_LEVELS = {"silent": 1, "standard": 2, "sport": 3, "ludicrous": 4}

    def set_speed(self, level, dry_run=False):
        level = level.lower()
        if level not in self.SPEEDS:
            raise bsapp.GuiError("speed must be one of %s" % ", ".join(self.SPEEDS), exit_code=64)
        self.show_device_tab()
        g = self.geom()
        c = cloud.read()
        use_cloud = c is not None
        if self._in_start_sequence(c):
            raise bsapp.GuiError("not yet, start sequence (layer 0; speed changes work from layer 1)", exit_code=4)
        if (use_cloud and c["state"] in cloud.IDLE_STATES) or (not use_cloud and self.icon_state(g) == "idle"):
            raise bsapp.GuiError("speed only applies during a print (printer is idle)", exit_code=4)
        px, pct = self.SPEEDS[level]
        lvl = self.SPEED_LEVELS[level]
        if dry_run:
            return {"dry_run": True, "speed_now": self.text(g["speed_region"]), "would_pick": level, "pct": pct}
        with bsapp.Foreground(self.pid):
            time.sleep(0.3)
            bsapp.click(*g["speed"])
            pop = self.popup()
            if not pop:
                raise bsapp.GuiError("speed slider did not open", exit_code=3)
            sp_xy = self._find_in_window(pop, r"(^|\b)(%s|%d%%)(\b|$)" % (level, pct), (px, 40),
                                         what="speed %s" % level, allow_fallback=True)
            bsapp.click(*sp_xy, origin=(pop["x"], pop["y"]))
            time.sleep(0.4)
            if self.stuck_popovers():          # close it before focus leaves, or it becomes a zombie
                self.dismiss_popover()
        evidence.step("picked speed", level=level, popup_x=px)
        s_ok, c_ok, c_after = self._wait_both(
            lambda: str(pct) in self.text(self.geom()["speed_region"]),
            lambda r: r["speed_level"] == lvl and r["speed_pct"] == pct,
            25, use_cloud=use_cloud,
        )
        g = self.geom()
        evidence.expect(s_ok, "speed readout shows %d%% within 25 s" % pct, expected="%d%%" % pct,
                        observed=self.text(g["speed_region"]), im=self.im, box=g["speed_region"],
                        consts={"popup_offsets": self.SPEEDS}, soft=use_cloud)
        self._expect_cloud(
            use_cloud, c_ok, "cloud report confirms speed %s (level %d, %d%%) within 25 s" % (level, lvl, pct),
            expected={"speed_level": lvl, "speed_pct": pct},
            observed={"speed_level": c_after.get("speed_level"), "speed_pct": c_after.get("speed_pct")} if c_after
            else None,
        )
        self._claim_state("print speed is %s (%d%%)" % (level, pct), g["speed_region"], speed=level, pct=pct,
                          cloud_verified=use_cloud)
        return {"speed": level, "pct": pct, "cloud_verified": use_cloud}

    def pause(self, dry_run=False):
        return self._toggle("running", "paused", dry_run)

    def resume(self, dry_run=False):
        return self._toggle("paused", "running", dry_run)

    def _toggle(self, want_before, want_after, dry_run=False):
        self.show_device_tab()
        g = self.geom()
        c = cloud.read()
        use_cloud = c is not None
        want_cloud = "PAUSE" if want_after == "paused" else "RUNNING"
        want_before_cloud = "RUNNING" if want_before == "running" else "PAUSE"
        st = self.icon_state(g)
        if (use_cloud and c["state"] == want_cloud) or (not use_cloud and st == want_after):
            self._claim_state("print was already %s" % want_after, self._around(g["pause"], 30), state=want_after,
                              cloud_verified=use_cloud)
            return {"changed": False, "state": want_after, "cloud_verified": use_cloud}
        if want_after == "paused" and self._in_start_sequence(c):
            raise bsapp.GuiError("not yet, start sequence (layer 0; pause works from layer 1; use stop to cancel)",
                                 exit_code=4)
        if (use_cloud and c["state"] != want_before_cloud) or (not use_cloud and st != want_before):
            cur = c["state"] if use_cloud else st
            raise bsapp.GuiError("cannot %s: print is %s" % ("pause" if want_after == "paused" else "resume", cur),
                                 exit_code=4)
        if dry_run:
            return {"dry_run": True, "state": st, "would_click": g["pause"]}
        self._click(g["pause"])
        evidence.step("clicked pause/resume", at=g["pause"], before=st)
        s_ok, c_ok, c_after = self._wait_both(lambda: self.icon_state() == want_after,
                                              lambda r: r["state"] == want_cloud, 30, use_cloud=use_cloud)
        evidence.expect(s_ok, "pause/resume icon shows %s within 30 s (orange bars = running, green triangle = "
                        "paused)" % want_after, expected=want_after, observed=self.icon_state(),
                        im=self.im, box=self._around(g["pause"], 30), click=g["pause"], soft=use_cloud)
        self._expect_cloud(use_cloud, c_ok, "cloud report confirms gcode_state is %s within 30 s" % want_cloud,
                           expected=want_cloud, observed=c_after.get("state") if c_after else None)
        self._claim_state("print is %s" % want_after, self._around(g["pause"], 30), state=want_after,
                          cloud_verified=use_cloud)
        return {"changed": True, "state": want_after, "cloud_verified": use_cloud}

    def stop(self, dry_run=False):
        self.show_device_tab()
        g = self.geom()
        c = cloud.read()
        use_cloud = c is not None
        st = self.icon_state(g)
        if (use_cloud and c["state"] in cloud.IDLE_STATES) or (not use_cloud and st == "idle"):
            self._claim_state("no print was running", self._around(g["pause"], 30), state="idle",
                              cloud_verified=use_cloud)
            return {"changed": False, "state": "idle", "cloud_verified": use_cloud}
        if dry_run:
            return {"dry_run": True, "state": st, "would_click": g["stop"], "then": "Cancel print > Yes"}
        with bsapp.Foreground(self.pid):
            time.sleep(0.3)
            bsapp.click(*g["stop"])
            d = self.dialog("Cancel print")
            if not d:
                raise bsapp.GuiError("stop confirmation did not appear", exit_code=3)
            yes_xy = self._find_in_window(d, r"^Yes$", (d["w"] - 92, d["h"] - 32),
                                          what="Cancel print Yes", allow_fallback=False)
            bsapp.click(*yes_xy, origin=(d["x"], d["y"]))
            time.sleep(0.5)
        evidence.step("clicked stop, confirmed Cancel print")
        s_ok, c_ok, c_after = self._wait_both(lambda: self.icon_state() == "idle",
                                              lambda r: r["state"] in cloud.IDLE_STATES, 40, use_cloud=use_cloud)
        evidence.expect(s_ok, "no pause/resume icon within 40 s (job gone)", expected="idle",
                        observed=self.icon_state(), im=self.im, box=self._around(g["pause"], 30), soft=use_cloud)
        self._expect_cloud(use_cloud, c_ok, "cloud report confirms print stopped within 40 s",
                           expected=list(cloud.IDLE_STATES), observed=c_after.get("state") if c_after else None)
        self._claim_state("print stopped; no job shown", self._around(g["pause"], 30), state="idle",
                          cloud_verified=use_cloud)
        return {"changed": True, "state": "idle", "cloud_verified": use_cloud}

    # ------------------------------------------------------------- filament
    # Verified 2026-12-17: selecting a slot enables Unload (filament in the hotend) or Load (hotend empty).
    # A press heats the nozzle (target 250), moves filament, then the target returns to 0. OCR can read the
    # "Load" label only while that button is enabled, so "Load readable" == "hotend empty".
    def _select_slot(self, slot):
        ams = self.read_ams()
        if not ams["slots"]:
            raise bsapp.GuiError("AMS slots not visible", exit_code=3, shot=bsapp.save_shot(self.im, "ams"))
        s = ams["slots"][slot]
        with bsapp.Foreground(self.pid):
            time.sleep(0.3)
            bsapp.click(s["xy"][0], s["xy"][1] - 20)
            time.sleep(1.0)
        self.refresh()
        return s

    def _filament_cycle(self, button, done, timeout, cloud_done=None, cloud_desc=None):
        use_cloud = cloud.read() is not None
        b = self.need(r"^%s$" % button, what="the %s button" % button)
        with bsapp.Foreground(self.pid):
            time.sleep(0.3)
            bsapp.click(b["x"], b["y"])
            time.sleep(1.0)
        evidence.step("clicked %s" % button, at=(b["x"], b["y"]))
        s_ok, c_ok, c_after = self._wait_both(
            lambda: (self._pair(self.text(self.geom()["nozzle_region"]))[1] or 0) > 0,
            lambda r: (r["nozzle_target"] or 0) > 0, 30, use_cloud=use_cloud,
        )
        nz = self.geom()["nozzle_region"]
        evidence.expect(s_ok, "%s started: nozzle target rose above 0 within 30 s" % button, expected="> 0",
                        observed=self.text(nz), im=self.im, box=nz, click=(b["x"], b["y"]), soft=use_cloud)
        self._expect_cloud(use_cloud, c_ok, "cloud report confirms %s started (nozzle target > 0) within 30 s" % button,
                           expected="> 0", observed=c_after.get("nozzle_target") if c_after else None)
        s_ok, c_ok, c_after = self._wait_both(
            lambda: self._pair(self.text(self.geom()["nozzle_region"]))[1] == 0 and done(),
            lambda r: r["nozzle_target"] == 0 and (cloud_done(r) if cloud_done else True),
            timeout, every=5, use_cloud=use_cloud,
        )
        evidence.expect(s_ok, "%s finished within %d s: nozzle target back to 0 and the %s button disabled"
                        % (button, timeout, button), expected="target 0, button disabled",
                        observed="%s, button %s" % (self.text(nz), "enabled" if self._button_enabled(button)
                                                     else "disabled"), im=self.im, box=b["box"], soft=use_cloud)
        self._expect_cloud(
            use_cloud, c_ok, "cloud report confirms %s finished (%s) within %d s"
            % (button, cloud_desc or "nozzle target 0", timeout),
            expected=cloud_desc or "nozzle_target == 0",
            observed={"nozzle_target": c_after.get("nozzle_target"), "tray_now": c_after.get("tray_now")}
            if c_after else None,
        )
        return use_cloud

    def unload(self, slot=None, dry_run=False):
        self.show_device_tab()
        c = cloud.read()
        use_cloud = c is not None
        if (use_cloud and c["state"] in cloud.BUSY_STATES) or (not use_cloud and self.icon_state() != "idle"):
            raise bsapp.GuiError("cannot unload during a print", exit_code=4)
        # Cloud-first: when no slot was specified, cloud tray_now already tells us which slot (if any) is loaded.
        if slot is None and use_cloud:
            tn = c.get("tray_now")
            if tn is None:
                evidence.claim("nothing to unload: cloud report shows no AMS slot in the hotend",
                               tray_now=None, cloud_verified=True)
                return {"changed": False, "loaded": False, "note": "hotend empty (cloud tray_now is unloaded)",
                        "cloud_verified": True}
            slots = [tn] + [i for i in (0, 1, 2, 3) if i != tn]
        else:
            slots = [slot] if slot is not None else [0, 1, 2, 3]
        for sl in slots:
            if not self.read_ams()["slots"][sl]["exists"]:
                continue
            self._select_slot(sl)
            if self._button_enabled("Unload"):
                if dry_run:
                    return {"dry_run": True, "slot": sl, "would_click": "Unload"}
                cv = self._filament_cycle("Unload", lambda: not self._button_enabled("Unload"), 240,
                                          cloud_done=lambda r: r["tray_now"] is None,
                                          cloud_desc="nozzle target 0, tray_now unloaded")
                evidence.claim("filament from A%d unloaded (Unload button now disabled)" % (sl + 1), slot=sl,
                               cloud_verified=cv)
                return {"changed": True, "loaded": False, "slot": sl, "cloud_verified": cv}
        evidence.claim("nothing to unload: no slot had Unload enabled", slots_tried=slots)
        return {"changed": False, "loaded": False, "note": "no slot had Unload enabled (hotend empty?)"}

    def _button_enabled(self, label):
        b = self.find(r"^%s$" % label)
        if not b:
            return False
        # Theme-independent (the app follows macOS light/dark, which switches at sunrise/sunset): an enabled
        # button's label contrasts strongly with its fill (black on white, white on dark grey, white on green);
        # a disabled one is grey on grey. Dark-mode-only rule before 2026-12-17 read light-mode Unload as disabled.
        x0, y0, x1, y1 = [int(v) for v in b["box"]]
        fill = sum(self.im.getpixel((x0 - 6, (y0 + y1) // 2))[:3]) / 3
        lum = [sum(self.im.getpixel((x, y))[:3]) / 3 for x in range(x0, x1, 2) for y in range(y0, y1, 2)]
        contrast = max(abs(v - fill) for v in lum) if lum else 0
        evidence.step("button state", label=label, fill=round(fill), contrast=round(contrast),
                      enabled=contrast > 110)
        return contrast > 110

    def load(self, slot, dry_run=False):
        self.show_device_tab()
        c = cloud.read()
        use_cloud = c is not None
        if (use_cloud and c["state"] in cloud.BUSY_STATES) or (not use_cloud and self.icon_state() != "idle"):
            raise bsapp.GuiError("cannot load during a print", exit_code=4)
        s = self._select_slot(slot)
        if not s["exists"]:
            raise bsapp.GuiError("slot A%d is empty" % (slot + 1), exit_code=4)
        if not self._button_enabled("Load"):
            raise bsapp.GuiError("Load is not available (filament already in the hotend? unload first)", exit_code=4)
        if dry_run:
            return {"dry_run": True, "slot": slot, "would_click": "Load"}
        cv = self._filament_cycle("Load", lambda: not self._button_enabled("Load"), 300,
                                  cloud_done=lambda r: r["tray_now"] == slot,
                                  cloud_desc="nozzle target 0, tray_now == %d" % slot)
        evidence.claim("A%d loaded (Load button now disabled for it)" % (slot + 1), slot=slot, cloud_verified=cv)
        return {"changed": True, "loaded": True, "slot": slot, "cloud_verified": cv}

    # ------------------------------------------------------------- AMS slot settings
    # "Materials Setting" dialog (437x484, opened by the slot's pencil). Positions are dialog-relative.
    # Note: the custom-colour "+" button shifts right as more AMS quick-swatches appear on row 1,
    # so we locate it dynamically inside `swatch_box` instead of relying on fixed coordinates.
    MAT = {"filament_field": (20, 70, 390, 102), "arrow": (403, 86), "hex_label": (100, 155, 300, 185),
           "swatch_box": (25, 193, 412, 302), "plus": (292, 276),
           "k_field": (100, 380, 416, 410), "confirm": (261, 456), "close": (371, 456)}

    @classmethod
    def _find_plus_button(cls, im):
        """Locate the custom-colour '+' button dynamically in the Materials Setting swatch grid.

        Bambu Studio prepends one 'AMS' quick-swatch circle per loaded spool, shifting the '+' button
        across columns (and potentially rows) whenever spool count changes. Swatches are filled ~25x25
        circles (~500 px); the '+' button is a thin ~13x13 crosshair (~30-70 px, fill ratio <= 0.45)
        rendered against the swatch card background, so this works identically in light and dark mode.
        """
        rgb = im.convert("RGB")
        w, h = rgb.size
        x0, y0, x1, y1 = cls.MAT["swatch_box"]
        x0, y0 = max(0, x0), max(0, y0)
        x1, y1 = min(w, x1), min(h, y1)
        if x1 <= x0 + 20 or y1 <= y0 + 20:
            return None
        # Sample swatch card interior background as the modal colour (4-unit bins) across the box:
        # the uniform card fill dominates the area regardless of spool count or light/dark theme.
        bins = {}
        for y in range(y0 + 2, y1 - 2, 4):
            for x in range(x0 + 2, x1 - 2, 4):
                p = rgb.getpixel((x, y))
                key = (p[0] >> 2, p[1] >> 2, p[2] >> 2)
                bins.setdefault(key, []).append(p)
        dom = max(bins.values(), key=len)
        bg = tuple(sorted(p[c] for p in dom)[len(dom) // 2] for c in range(3))

        def _fg(x, y):
            p = rgb.getpixel((x, y))
            return max(abs(p[0] - bg[0]), abs(p[1] - bg[1]), abs(p[2] - bg[2])) > 18

        seen = set()
        candidates = []
        for y in range(y0, y1):
            for x in range(x0, x1):
                if (x, y) in seen or not _fg(x, y):
                    continue
                stack = [(x, y)]
                seen.add((x, y))
                bx0 = bx1 = x
                by0 = by1 = y
                px = 0
                while stack:
                    cx, cy = stack.pop()
                    px += 1
                    if cx < bx0:
                        bx0 = cx
                    if cx > bx1:
                        bx1 = cx
                    if cy < by0:
                        by0 = cy
                    if cy > by1:
                        by1 = cy
                    for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
                        if x0 <= nx < x1 and y0 <= ny < y1 and (nx, ny) not in seen and _fg(nx, ny):
                            seen.add((nx, ny))
                            stack.append((nx, ny))
                bw = bx1 - bx0 + 1
                bh = by1 - by0 + 1
                if not (8 <= bw <= 20 and 8 <= bh <= 20 and abs(bw - bh) <= 3):
                    continue
                if not (16 <= px <= 115 and (px / float(bw * bh)) <= 0.45):
                    continue
                mx = (bx0 + bx1) // 2
                my = (by0 + by1) // 2
                # Verify crosshair shape: center + arms are foreground, outer corners are background
                if not _fg(mx, my):
                    continue
                corners_bg = sum(
                    1 for cx, cy in ((bx0, by0), (bx1, by0), (bx0, by1), (bx1, by1)) if not _fg(cx, cy)
                )
                if corners_bg < 3:
                    continue
                candidates.append((round((by0 + by1) / 2.0, 1), round((bx0 + bx1) / 2.0, 1)))
        if not candidates:
            return None
        candidates.sort()
        cy, cx = candidates[-1]
        return (cx, cy)

    def _open_slot_dialog(self, slot):
        self.show_device_tab()
        s = self.read_ams()["slots"][slot]
        with bsapp.Foreground(self.pid):
            time.sleep(0.3)
            bsapp.click(s["xy"][0], s["xy"][1] + 21)
        w = self.dialog("Materials Setting")
        if not w:
            raise bsapp.GuiError("Materials Setting did not open for A%d" % (slot + 1), exit_code=3,
                                 shot=bsapp.save_shot(bsapp.capture(self.wid), "matdlg"))
        time.sleep(0.8)
        return w

    def _read_slot_dialog(self, w):
        im = bsapp.capture(w["id"])
        words = screen_status.ocr(im)

        def within(box):
            return " ".join(t for t, b in sorted(words, key=lambda e: e[1][0])
                            if box[0] <= (b[0] + b[2]) / 2 <= box[2] and box[1] <= (b[1] + b[3]) / 2 <= box[3])
        hx = re.search(r"#([0-9A-Fa-f]{6})", within(self.MAT["hex_label"]))
        k = re.search(r"(\d+\.\d+)", within(self.MAT["k_field"]))
        return {"filament": within(self.MAT["filament_field"]), "colour": hx.group(1).upper() if hx else None,
                "k": float(k.group(1)) if k else None}

    def _find_in_window(self, w, pattern, fallback=None, region=None, what=None, allow_fallback=False):
        """Find a button/label inside a dialog window by OCR. Fails closed unless allow_fallback=True."""
        im = None
        try:
            im = bsapp.capture(w["id"])
            if im is not None:
                hits = []
                for t, (x0, y0, x1, y1) in screen_status.ocr(im):
                    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
                    if region and not (region[0] <= cx <= region[2] and region[1] <= cy <= region[3]):
                        continue
                    if re.search(pattern, t.strip(), re.I):
                        hits.append((cy, cx, t))
                if hits:
                    hits.sort(reverse=True)     # prefer bottom-most button row in dialogs
                    cy, cx, t = hits[0]
                    evidence.step("dialog button by OCR", button=what or pattern, text=t, at=(round(cx), round(cy)))
                    return (cx, cy)
        except Exception:                       # noqa: BLE001
            pass
        if not allow_fallback or fallback is None:
            shot = bsapp.save_shot(im, "missing-btn") if im is not None else None
            raise bsapp.GuiError(
                "could not find %s by OCR (refusing blind fallback click)" % (what or pattern),
                exit_code=3,
                shot=shot,
            )
        evidence.step("dialog button by fallback coords", button=what or pattern, at=fallback)
        return fallback

    def _close_dialog(self, w, button="close"):
        pat = r"^Confirm$" if button == "confirm" else r"^Close$"
        xy = self._find_in_window(w, pat, self.MAT[button], region=(0, w["h"] * 0.75, w["w"], w["h"]),
                                  what="Materials Setting %s" % button, allow_fallback=(button != "confirm"))
        with bsapp.Foreground(self.pid):
            time.sleep(0.2)
            bsapp.click(*xy, origin=(w["x"], w["y"]))
        end = time.time() + 6
        while time.time() < end and self.dialog("Materials Setting", 0.2):
            time.sleep(0.3)

    def ams_get(self, slot):
        w = self._open_slot_dialog(slot)
        try:
            r = self._read_slot_dialog(w)
        finally:
            self._close_dialog(w)
        r["slot"] = slot
        evidence.claim("read slot A%d from its Materials Setting dialog" % (slot + 1), **r)
        return r

    def _pick_filament(self, w, vendor, preset):
        if __package__:
            from . import ax
        else:
            import ax
        with bsapp.Foreground(self.pid):
            time.sleep(0.2)
            bsapp.click(*self.MAT["arrow"], origin=(w["x"], w["y"]))
            pk = self.dialog("Select Filament")
            if not pk:
                raise bsapp.GuiError("filament picker did not open", exit_code=3)
            time.sleep(0.6)
            ax.raise_window(self.pid, "Select Filament")      # it opens behind Materials Setting
            time.sleep(0.4)
            bsapp.click(241, 50, origin=(pk["x"], pk["y"]))     # System presets tab
            time.sleep(0.8)

            def locate(pattern, x0, x1):
                im = bsapp.capture(pk["id"])
                for t, b in screen_status.ocr(im):
                    cx, cy = (b[0] + b[2]) / 2, (b[1] + b[3]) / 2
                    if x0 <= cx <= x1 and t.strip().lower() == pattern.lower():
                        return cx, cy
                return None
            v = locate(vendor, 20, 200)
            if not v:
                raise bsapp.GuiError("vendor %r not in the filament picker" % vendor, exit_code=4,
                                     shot=bsapp.save_shot(bsapp.capture(pk["id"]), "picker"))
            bsapp.click(v[0], v[1], origin=(pk["x"], pk["y"]))
            time.sleep(0.8)
            p = None
            for _ in range(12):
                p = locate(preset, 200, 480)
                if p:
                    break
                ev = Quartz.CGEventCreateScrollWheelEvent(None, Quartz.kCGScrollEventUnitLine, 1, -5)
                Quartz.CGEventSetLocation(ev, (pk["x"] + 330, pk["y"] + 300))
                Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev)
                time.sleep(0.4)
            if not p:
                cancel_xy = self._find_in_window(pk, r"^Cancel$", (436, 532),
                                                 region=(0, pk["h"] * 0.75, pk["w"], pk["h"]),
                                                 what="Select Filament Cancel", allow_fallback=True)
                bsapp.click(*cancel_xy, origin=(pk["x"], pk["y"]))
                raise bsapp.GuiError("preset %r not found under %s" % (preset, vendor), exit_code=4)
            bsapp.click(p[0], p[1], origin=(pk["x"], pk["y"]))
            time.sleep(0.4)
            ok_xy = self._find_in_window(pk, r"^Confirm$", (326, 532),
                                         region=(0, pk["h"] * 0.75, pk["w"], pk["h"]),
                                         what="Select Filament Confirm", allow_fallback=False)
            bsapp.click(*ok_xy, origin=(pk["x"], pk["y"]))
            time.sleep(1.0)

    def ams_set(self, slot, colour=None, vendor=None, preset=None, dry_run=False):
        """Set an AMS slot's filament preset and/or colour (RRGGBB). Verified by re-opening the slot dialog."""
        if __package__:
            from . import ax
        else:
            import ax
        if colour:
            colour = colour.lstrip("#").upper()[:6]
            if not re.fullmatch(r"[0-9A-F]{6}", colour):
                raise bsapp.GuiError("colour must be RRGGBB", exit_code=64)
        if bool(vendor) != bool(preset):
            raise bsapp.GuiError("give both --vendor and --preset", exit_code=64)
        w = self._open_slot_dialog(slot)
        before = self._read_slot_dialog(w)
        dlg_open = bsapp.capture(w["id"])
        plus_xy = self._find_plus_button(dlg_open) if colour else None
        evidence.shot("Materials Setting opened", dlg_open,
                      boxes=[self.MAT["filament_field"], self.MAT["hex_label"], self.MAT["k_field"],
                             self.MAT["swatch_box"]],
                      points=[plus_xy] if plus_xy else ())
        evidence.step("Materials Setting geom", geom=w, before=before, plus_xy=plus_xy)
        try:
            if preset:
                self._pick_filament(w, vendor, preset)
            if colour:
                if not plus_xy:
                    raise bsapp.GuiError("could not locate custom colour '+' button in Materials Setting",
                                         exit_code=3, shot=bsapp.save_shot(dlg_open, "mat-plus"))
                with bsapp.Foreground(self.pid):
                    time.sleep(0.2)
                    bsapp.click(*plus_xy, origin=(w["x"], w["y"]))
                    ax.set_colour_panel_hex(self.pid, colour)
            staged = self._read_slot_dialog(w)
            dlg = bsapp.capture(w["id"])
            if preset:
                evidence.expect(staged["filament"].strip().lower() == preset.lower(),
                                "Materials Setting shows the picked preset before Confirm", expected=preset,
                                observed=staged["filament"], im=dlg, box=self.MAT["filament_field"],
                                consts={"MAT": self.MAT})
            if colour:
                evidence.expect(staged["colour"] == colour, "Materials Setting hex label shows the new colour",
                                expected=colour, observed=staged["colour"], im=dlg, box=self.MAT["hex_label"],
                                consts={"MAT": self.MAT})
        except Exception:
            self._close_dialog(w)
            raise
        if dry_run:
            self._close_dialog(w)
            return {"dry_run": True, "slot": slot, "before": before, "would_set": staged}
        self._close_dialog(w, "confirm")
        use_cloud = cloud.read() is not None
        c_after = None
        if use_cloud:
            if colour:
                c_ok, c_after = cloud.wait(lambda r: (r["ams_trays"].get(slot) or {}).get("colour") == colour, 15)
                self._expect_cloud(
                    True, c_ok, "cloud report confirms slot A%d colour %s within 15 s" % (slot + 1, colour),
                    expected=colour,
                    observed=(c_after["ams_trays"].get(slot) or {}).get("colour") if c_after else None,
                )
            else:
                c_ok, c_after = cloud.wait(lambda r: (r["ams_trays"].get(slot) or {}).get("exists"), 10)
                self._expect_cloud(
                    True, c_ok, "cloud report confirms slot A%d populated after preset change" % (slot + 1),
                    expected="exists",
                    observed=c_after["ams_trays"].get(slot) if c_after else None,
                )
        else:
            evidence.step("cloud report unavailable; verifying ams-set via slot dialog only")
            time.sleep(3)
        after = self.ams_get(slot)
        ok = (not colour or after["colour"] == colour) and (not preset or after["filament"].lower() == preset.lower())
        evidence.expect(ok, "re-opened slot dialog reads back the new settings",
                        expected={"colour": colour, "filament": preset}, observed=after)
        evidence.claim("slot A%d set%s%s (re-read after Confirm)" % (slot + 1, " colour " + colour if colour else "",
                                                                   " preset " + preset if preset else ""),
                       before=before, after=after, cloud_verified=use_cloud,
                       cloud_tray=(c_after["ams_trays"].get(slot) if c_after else None))
        return {"changed": True, "slot": slot, "before": before, "after": after, "cloud_verified": use_cloud}

