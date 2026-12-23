#!/usr/bin/env python3
"""bsgui: the one process that drives the official Bambu Studio window.

Why a server: GUI scripting needs macOS Accessibility + Screen Recording permission, which belongs to whichever
app launched the process (a launchd job has neither until you grant them to this Python).
It also serialises every action behind one lock — two scripts clicking the same window at once would corrupt
both. It only acts: printer status comes from Bambu's cloud report and the camera from the printer itself
(cloud/bambu_cloud.py, cloud/p1_camera.py).

  GET  /health                      {"ok": true, "pid": ..., "app_pid": ...}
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

if __package__:
    from . import bsapp, device, evidence, printjob
else:
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import bsapp      # noqa: E402
    import device     # noqa: E402
    import printjob   # noqa: E402
    import evidence   # noqa: E402

PORT = int(os.environ.get("BSGUI_PORT") or 8011)
MAX_BODY_BYTES = 1024 * 1024  # 1 MiB cap for /action JSON payloads

lock = threading.RLock()                      # held for every GUI touch, reads included
state = {"busy": None}


def log(*a):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), *a, file=sys.stderr, flush=True)


ACTIONS = {
    "light": lambda d, a, dry: d.set_light(a["on"], dry_run=dry),
    "temp": lambda d, a, dry: d.set_temp(a["which"], a["c"], dry_run=dry),
    "speed": lambda d, a, dry: d.set_speed(a["level"], dry_run=dry),
    "pause": lambda d, a, dry: d.pause(dry_run=dry),
    "resume": lambda d, a, dry: d.resume(dry_run=dry),
    "stop": lambda d, a, dry: d.stop(dry_run=dry),
    "load": lambda d, a, dry: d.load(a["slot"], dry_run=dry),
    "unload": lambda d, a, dry: d.unload(a.get("slot"), dry_run=dry),
    "ams-set": lambda d, a, dry: d.ams_set(a["slot"], colour=a.get("colour"), vendor=a.get("vendor"),
                                           preset=a.get("preset"), dry_run=dry),
}


def run_action(cmd, args, dry):
    return _run_action(cmd, args, dry)


def _run_action(cmd, args, dry):
    """Every action runs inside an evidence bundle (gui/evidence.py); its path is returned as "evidence"."""
    with lock:
        state["busy"] = cmd
        ev = None
        try:
            with evidence.run(cmd, args, dry) as ev:
                if cmd == "print":
                    r = printjob.send(args["file"], timelapse=args.get("timelapse", False),
                                      bed_leveling=args.get("bed_leveling", True), mapping=args.get("mapping"),
                                      dry_run=dry, plate=args.get("plate"), skip_objects=args.get("skip_objects"),
                                      pre_sliced=bool(args.get("pre_sliced", False)))
                elif cmd in ACTIONS:
                    r = ACTIONS[cmd](device.Device(), args, dry)
                else:
                    raise bsapp.GuiError("unknown command %r" % cmd, exit_code=64)
                if ev.data["claim"] is None:
                    ev.claim("%s returned without error (this action does not state a claim yet)" % cmd,
                             **{k: v for k, v in r.items() if isinstance(v, (str, int, float, bool, type(None)))})
            code, res = 0, dict(ok=True, evidence=ev.dir, **r)
        except bsapp.GuiError as e:
            code, res = e.exit_code, {"ok": False, "error": str(e), "exit_code": e.exit_code,
                                      "shot": getattr(e, "shot", None), "evidence": ev.dir if ev else None}
        except Exception as e:
            log("action %s failed: %s" % (cmd, traceback.format_exc()))
            code, res = 6, {"ok": False, "error": "%s: %s" % (type(e).__name__, e), "exit_code": 6,
                            "evidence": ev.dir if ev else None}
        finally:
            state["busy"] = None

        # A popover left open when the app loses focus becomes a zombie that only a restart clears (2026-12-17,
        # the speed slider). Clean it up while STILL holding `lock` so no queued /action can interleave.
        if not dry and (cmd == "speed" or code != 0):
            try:
                d = device.Device.__new__(device.Device)
                d.pid = bsapp.app_pid()
                if d.pid:
                    did = d.close_popovers(opener="speed" if cmd == "speed" else None)
                    if did:
                        res["popover_cleanup"] = did
            except Exception as e:      # noqa: BLE001 -- cleanup must not mask the action's result
                log("popover cleanup failed:", e)
        return code, res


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
        self.send_json(404, {"ok": False, "error": "not found"})

    def do_POST(self):
        if self.path != "/action":
            return self.send_json(404, {"ok": False, "error": "not found"})
        raw_cl = self.headers.get("Content-Length")
        try:
            cl = int(str(raw_cl).strip()) if raw_cl is not None and str(raw_cl).strip() != "" else 0
            if cl < 0:
                raise ValueError("negative Content-Length")
        except ValueError:
            return self.send_json(400, {"ok": False, "error": "bad Content-Length", "exit_code": 64})
        if cl > MAX_BODY_BYTES:
            self.close_connection = True
            return self.send_json(413, {"ok": False, "error": "request body too large", "exit_code": 64})
        try:
            body = json.loads((self.rfile.read(cl) if cl > 0 else b"") or b"{}")
            if not isinstance(body, dict):
                raise ValueError("body must be JSON object")
        except ValueError:
            return self.send_json(400, {"ok": False, "error": "bad json", "exit_code": 64})
        cmd = body.get("cmd")
        log("action", cmd, json.dumps(body.get("args") or {}), "dry" if body.get("dry_run") else "")
        code, r = run_action(cmd, body.get("args") or {}, bool(body.get("dry_run")))
        log("  ->", code, json.dumps(r, default=str)[:300])
        r["exit_code"] = code
        self.send_json(200, r)


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    bsapp.ensure_running()
    log("bsgui listening on 127.0.0.1:%d" % PORT)
    Server(("127.0.0.1", PORT), Handler).serve_forever()


if __name__ == "__main__":
    # Under launchd this runs Python.app's executable (for the permission grant), which macOS treats as a normal
    # app: a Dock icon that bounces forever. Prohibited = background-only, no Dock icon, never activated.
    from AppKit import NSApplication
    NSApplication.sharedApplication().setActivationPolicy_(2)    # NSApplicationActivationPolicyProhibited
    main()
