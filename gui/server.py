#!/usr/bin/env python3
"""bsgui: the one process that drives the official Bambu Studio window.

Why a server: GUI scripting needs macOS Accessibility + Screen Recording permission, which belongs to whichever
app launched the process (your terminal app; a launchd job has neither until the owner grants them to this Python).
It also serialises every action behind one lock — two scripts clicking the same window at once would corrupt
both — and keeps a cached status from a background poll so readers never trigger OCR themselves.

  GET  /health                      {"ok": true, "pid": ..., "app_pid": ...}
  GET  /status                      cached Device-tab state (age_s says how old)
  GET  /camera.jpg                  the latest camera frame (starts the app's stream if needed)
  POST /action {"cmd": ..., "args": {...}, "dry_run": bool}

Listens on 127.0.0.1 only. Never returns serials, IPs or access codes (none are on screen anyway).
"""
import http.server
import json
import os
import socketserver
import sys
import threading
import time
import traceback

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bsapp      # noqa: E402
import device     # noqa: E402
import printjob   # noqa: E402
import evidence   # noqa: E402

PORT = int(os.environ.get("BSGUI_PORT") or 8011)
POLL_S = float(os.environ.get("BSGUI_POLL_S") or 10)
CAM_PATH = os.path.join(bsapp.STATE_DIR, "camera-latest.jpg")

lock = threading.RLock()                      # held for every GUI touch, reads included
state = {"status": None, "at": 0.0, "error": None, "busy": None, "camera_at": 0.0}


def log(*a):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), *a, flush=True)


def read_status():
    with lock:
        d = device.Device()
        d.refresh()
        if not d.on_device_status():
            if state["busy"]:
                return None
            d.show_device_tab(need_printer=False)   # the poller reports OFFLINE, it does not refuse
        r = d.read()
    state.update(status=r, at=time.time(), error=None)
    return r


def poller():
    while True:
        try:
            if not state["busy"]:
                read_status()
        except Exception as e:      # keep polling; report the error on /status
            state.update(error=str(e)[:300])
            log("poll error:", e)
        time.sleep(POLL_S)


GW_CAMERA_DIR = os.environ.get("PRINTER_GATEWAY_CAMERA_DIR") or os.path.expanduser(
    "~/Library/Application Support/printer-gateway/camera")
CAM_S = float(os.environ.get("BSGUI_CAMERA_S") or 5)


def camera_loop():
    """While a print runs, or someone asked for a frame in the last 2 minutes (the gateway touches camera/want),
    copy the app's camera panel to the gateway's latest.jpg every CAM_S seconds. Starting the stream needs one
    click; after that each frame is a window capture with no clicks and no focus change."""
    box, box_at, skipped_log = None, 0, 0
    while True:
        time.sleep(CAM_S)
        try:
            st = state["status"] or {}
            try:
                wanted = time.time() - os.path.getmtime(os.path.join(GW_CAMERA_DIR, "want")) < 120
            except OSError:
                wanted = False
            if not (wanted or st.get("state") in ("RUNNING", "PAUSE", "PREPARE")) or state["busy"]:
                continue
            with lock:
                d = device.Device()
                if box is None or time.time() - box_at > 60:
                    d.refresh()
                    if not d.on_device_status():
                        if time.time() - skipped_log > 60:     # never skip silently: 11:41-11:55 on 2026-12-17
                            log("camera loop: Device tab controls not found; no frame (shot %s)"
                                % bsapp.save_shot(d.im, "camera-skip"))
                            skipped_log = time.time()
                        continue
                    box, box_at = d.camera_box(), time.time()
                    if not d.camera_live(box):
                        d.camera_frame(os.path.join(GW_CAMERA_DIR, "latest.jpg"))
                        continue
                d.refresh()                     # one OCR pass: skip the "Loading..." placeholder
                if d.camera_placeholder(box):
                    continue
                im = d.im.crop(box).convert("RGB")
            os.makedirs(GW_CAMERA_DIR, exist_ok=True)
            tmp = os.path.join(GW_CAMERA_DIR, "latest.jpg.tmp")
            im.save(tmp, "JPEG", quality=85)
            os.replace(tmp, os.path.join(GW_CAMERA_DIR, "latest.jpg"))
        except Exception as e:
            box = None
            log("camera loop:", e)


ACTIONS = {
    "light": lambda d, a, dry: d.set_light(a["on"], dry_run=dry),
    "temp": lambda d, a, dry: d.set_temp(a["which"], a["c"], dry_run=dry),
    "speed": lambda d, a, dry: d.set_speed(a["level"], dry_run=dry),
    "pause": lambda d, a, dry: d.pause(dry_run=dry),
    "resume": lambda d, a, dry: d.resume(dry_run=dry),
    "stop": lambda d, a, dry: d.stop(dry_run=dry),
    "load": lambda d, a, dry: d.load(a["slot"], dry_run=dry),
    "unload": lambda d, a, dry: d.unload(a.get("slot"), dry_run=dry),
    "ams-get": lambda d, a, dry: d.ams_get(a["slot"]),
    "ams-set": lambda d, a, dry: d.ams_set(a["slot"], colour=a.get("colour"), vendor=a.get("vendor"),
                                           preset=a.get("preset"), dry_run=dry),
    "camera": lambda d, a, dry: d.camera_frame(a.get("out") or CAM_PATH),
    "camera-stop": lambda d, a, dry: d.camera_stop(),
    "hms": lambda d, a, dry: d.hms(),
    "dry-status": lambda d, a, dry: d.dry_status(),
}


def run_action(cmd, args, dry):
    """Every action runs inside an evidence bundle (gui/evidence.py); its path is returned as "evidence"."""
    with lock:
        state["busy"] = cmd
        ev = None
        try:
            with evidence.run(cmd, args, dry) as ev:
                if cmd == "print":
                    r = printjob.send(args["file"], timelapse=args.get("timelapse", False),
                                      bed_leveling=args.get("bed_leveling", True), mapping=args.get("mapping"),
                                      dry_run=dry, plate=args.get("plate"))
                elif cmd in ACTIONS:
                    r = ACTIONS[cmd](device.Device(), args, dry)
                else:
                    raise bsapp.GuiError("unknown command %r" % cmd, exit_code=64)
                if ev.data["claim"] is None:
                    ev.claim("%s returned without error (this action does not state a claim yet)" % cmd,
                             **{k: v for k, v in r.items() if isinstance(v, (str, int, float, bool, type(None)))})
            return 0, dict(ok=True, evidence=ev.dir, **r)
        except bsapp.GuiError as e:
            return e.exit_code, {"ok": False, "error": str(e), "exit_code": e.exit_code,
                                 "shot": getattr(e, "shot", None), "evidence": ev.dir if ev else None}
        except Exception as e:
            log("action %s failed: %s" % (cmd, traceback.format_exc()))
            return 6, {"ok": False, "error": "%s: %s" % (type(e).__name__, e), "exit_code": 6,
                       "evidence": ev.dir if ev else None}
        finally:
            state["busy"] = None


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *a):
        pass

    def send_json(self, code, obj):
        b = json.dumps(obj, default=str).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        if self.path == "/health":
            return self.send_json(200, {"ok": True, "pid": os.getpid(), "app_pid": bsapp.app_pid(), "busy": state["busy"]})
        if self.path.startswith("/status"):
            if "fresh=1" in self.path or state["status"] is None:
                try:
                    read_status()
                except Exception as e:
                    return self.send_json(503, {"ok": False, "error": str(e)[:300]})
            out = dict(state["status"] or {})
            out.update(age_s=round(time.time() - state["at"], 1), poll_error=state["error"], busy=state["busy"])
            return self.send_json(200, out)
        if self.path.startswith("/camera.jpg"):
            if time.time() - state["camera_at"] > 5:
                code, r = run_action("camera", {"out": CAM_PATH}, False)
                if code:
                    return self.send_json(503, r)
                state["camera_at"] = time.time()
            with open(CAM_PATH, "rb") as f:
                b = f.read()
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Content-Length", str(len(b)))
            self.end_headers()
            self.wfile.write(b)
            return
        self.send_json(404, {"ok": False, "error": "not found"})

    def do_POST(self):
        if self.path != "/action":
            return self.send_json(404, {"ok": False, "error": "not found"})
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        except ValueError:
            return self.send_json(400, {"ok": False, "error": "bad json", "exit_code": 64})
        cmd = body.get("cmd")
        log("action", cmd, json.dumps(body.get("args") or {}), "dry" if body.get("dry_run") else "")
        code, r = run_action(cmd, body.get("args") or {}, bool(body.get("dry_run")))
        log("  ->", code, json.dumps(r, default=str)[:300])
        if code == 0:
            state["at"] = 0
        r["exit_code"] = code
        self.send_json(200, r)


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    bsapp.ensure_running()
    threading.Thread(target=poller, daemon=True).start()
    threading.Thread(target=camera_loop, daemon=True).start()
    log("bsgui listening on 127.0.0.1:%d" % PORT)
    Server(("127.0.0.1", PORT), Handler).serve_forever()


if __name__ == "__main__":
    # Under launchd this runs Python.app's executable (for the permission grant), which macOS treats as a normal
    # app: a Dock icon that bounces forever. Prohibited = background-only, no Dock icon, never activated.
    from AppKit import NSApplication
    NSApplication.sharedApplication().setActivationPolicy_(2)    # NSApplicationActivationPolicyProhibited
    main()
