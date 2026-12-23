"""Evidence bundles: every action leaves a folder another agent can read to check that it really worked — or,
when it failed, everything needed to fix it without re-running anything.

    ~/Library/Application Support/printer-gateway/evidence/<time>-<cmd>/
        evidence.json   status, command, claim, checks (assumption / expected / observed / pass, code location),
                        trace (step, observed), error (message, failing assumption, code location, layout
                        constants, debug command), shots
        SUMMARY.md      the same, readable in ten seconds
        NN-<name>.png   annotated screenshots: red = where we looked, green cross = where we clicked

Code uses four calls, all safe to call when no run is active (they then only enforce, never record):

    evidence.step("clicked thumbnail", plate=5, y=723)          # what we did / saw
    evidence.expect(cond, "selected thumbnail is the one clicked",   # an assumption, checked
                    expected=..., observed=..., im=im, box=..., click=...)   # raises GuiError when false
    evidence.shot("strip after scroll", im, boxes=[...], points=[...])
    evidence.claim("plate 9 is selected", dialog_job="labels_copy_PAHT CF")  # what success means

The server wraps each action in `with evidence.run(cmd, args, dry):`; the bundle path is returned to the caller
as "evidence". Why: on 2026-12-17 select_plate reported plate 9 while plate 5 was selected — no error, wrong
success. A success bundle with the anchoring checks shows that at a glance.
"""
import contextvars
import datetime
import inspect
import json
import os
import shutil
import sys
import time
import traceback

from PIL import ImageDraw

if __package__:
    from . import bsapp
else:
    import bsapp

ROOT = os.path.expanduser("~/Library/Application Support/printer-gateway/evidence")
KEEP_DAYS = 5
KEEP_MAX = 300
GUI_DIR = os.path.dirname(os.path.abspath(__file__))
_current = contextvars.ContextVar("evidence_run", default=None)


def _where(depth=2):
    """file:line function of the first caller outside this module."""
    for fr in inspect.stack()[depth:]:
        if os.path.abspath(fr.filename) != os.path.abspath(__file__):
            return "%s:%d %s()" % (os.path.relpath(fr.filename, os.path.dirname(GUI_DIR)), fr.lineno, fr.function)
    return None


def _jsonable(v):
    try:
        json.dumps(v)
        return v
    except (TypeError, ValueError):
        return repr(v)


class Run:
    def __init__(self, cmd, args, dry):
        stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
        self.dir = os.path.join(ROOT, "%s-%s%s" % (stamp, cmd, "-dry" if dry else ""))
        os.makedirs(self.dir, exist_ok=True)
        self.t0 = time.time()
        self.data = {"command": cmd, "args": _jsonable(args), "dry_run": dry, "started": stamp,
                     "status": "running", "claim": None, "readback": {}, "checks": [], "trace": [], "shots": [],
                     "error": None}
        self.n = 0

    def _t(self):
        return round(time.time() - self.t0, 2)

    def step(self, what, **seen):
        self.data["trace"] = (self.data["trace"] + [{"t": self._t(), "step": what, "where": _where(3),
                                                     **{k: _jsonable(v) for k, v in seen.items()}}])[-60:]

    def shot(self, name, im, boxes=(), points=(), crop=None):
        if im is None:
            return None
        self.n += 1
        im = im.convert("RGB").copy()
        dr = ImageDraw.Draw(im)
        for b in boxes or ():
            dr.rectangle([int(v) for v in b], outline=(255, 0, 0), width=3)
        for p in points or ():
            x, y = int(p[0]), int(p[1])
            dr.line([x - 12, y, x + 12, y], fill=(0, 255, 0), width=3)
            dr.line([x, y - 12, x, y + 12], fill=(0, 255, 0), width=3)
        if crop:
            x0, y0, x1, y1 = [int(v) for v in crop]
            im = im.crop((max(0, x0), max(0, y0), min(im.width, x1), min(im.height, y1)))
        if im.width > 1400:
            im = im.resize((1400, int(im.height * 1400 / im.width)))
        path = os.path.join(self.dir, "%02d-%s.png" % (self.n, "".join(c if c.isalnum() else "_" for c in name)[:40]))
        im.save(path)
        self.data["shots"].append({"t": self._t(), "name": name, "file": os.path.basename(path)})
        return path

    def expect(self, ok, assumption, expected=None, observed=None, im=None, box=None, click=None, consts=None):
        rec = {"t": self._t(), "assumption": assumption, "expected": _jsonable(expected),
               "observed": _jsonable(observed), "pass": bool(ok), "where": _where(3)}
        if consts:
            rec["layout_constants"] = _jsonable(consts)
        if im is not None and (not ok or box or click):
            rec["shot"] = os.path.basename(self.shot(("FAIL " if not ok else "") + assumption, im,
                                                     boxes=[box] if box else (), points=[click] if click else ())
                                           or "")
        self.data["checks"].append(rec)
        return rec

    def claim(self, text, **readback):
        self.data["claim"] = text
        self.data["readback"].update({k: _jsonable(v) for k, v in readback.items()})

    def finish(self, status, exc=None):
        self.data["status"] = status
        self.data["seconds"] = self._t()
        if exc is not None:
            failed = [c for c in self.data["checks"] if not c["pass"]]
            frames = [f for f in traceback.extract_tb(exc.__traceback__)
                      if f.filename.startswith(GUI_DIR) and os.path.abspath(f.filename) != os.path.abspath(__file__)]
            self.data["error"] = {
                "message": str(exc), "type": type(exc).__name__, "exit_code": getattr(exc, "exit_code", None),
                "failed_assumption": failed[-1]["assumption"] if failed else None,
                "where": (failed[-1]["where"] if failed else
                          ("%s:%d %s()" % (os.path.relpath(frames[-1].filename, os.path.dirname(GUI_DIR)),
                                           frames[-1].lineno, frames[-1].name)) if frames else None),
                "stack": ["%s:%d %s()" % (os.path.relpath(f.filename, os.path.dirname(GUI_DIR)), f.lineno, f.name)
                          for f in frames],
                "app_shot": getattr(exc, "shot", None),
                "debug": "re-run the same command as `BSGUI_DEBUG=1 %s/agentctl --dry-run %s <same arguments>` "
                         "to print each step and check live" % (os.path.dirname(GUI_DIR), self.data["command"]),
            }
            if not getattr(exc, "shot", None):              # the screen at the moment of failure
                try:
                    pid = bsapp.app_pid()
                    mw = bsapp.main_window(pid) if pid else None
                    if mw:
                        self.shot("app at failure", bsapp.capture(mw[0]))
                except Exception:
                    pass
            elif os.path.isfile(exc.shot):
                shutil.copy(exc.shot, os.path.join(self.dir, "app-at-failure.png"))
                self.data["shots"].append({"t": self._t(), "name": "app at failure (from the error)",
                                           "file": "app-at-failure.png"})
        with open(os.path.join(self.dir, "evidence.json"), "w") as f:
            json.dump(self.data, f, indent=1, default=str)
        with open(os.path.join(self.dir, "SUMMARY.md"), "w") as f:
            f.write(summary(self.data))
        prune()


def summary(d):
    L = ["# %s %s — %s (%.1fs)%s" % (d["command"], json.dumps(d["args"]), d["status"].upper(), d.get("seconds", 0),
                                      " [dry run]" if d["dry_run"] else "")]
    if d["claim"]:
        L.append("\n**Claim:** %s" % d["claim"])
        for k, v in d["readback"].items():
            L.append("- read back `%s` = %r" % (k, v))
    e = d.get("error")
    if e:
        L.append("\n**Error:** %s (exit %s)" % (e["message"], e["exit_code"]))
        if e["failed_assumption"]:
            L.append("- failed assumption: %s" % e["failed_assumption"])
        L.append("- raised at: `%s`" % e["where"])
        L.append("- re-run with step logging: `%s`" % e["debug"])
    if d["checks"]:
        L.append("\n## Checks")
        for c in d["checks"]:
            L.append("- %s %s — expected %r, observed %r (`%s`)%s" % (
                "PASS" if c["pass"] else "**FAIL**", c["assumption"], c["expected"], c["observed"], c["where"],
                " [%s]" % c["shot"] if c.get("shot") else ""))
    if d["trace"]:
        L.append("\n## Last steps")
        for s in d["trace"][-20:]:
            extra = {k: v for k, v in s.items() if k not in ("t", "step", "where")}
            L.append("- %6.2fs %s %s" % (s["t"], s["step"], json.dumps(extra, default=str) if extra else ""))
    if d["shots"]:
        L.append("\n## Screenshots (red box = where it looked, green cross = where it clicked)")
        for s in d["shots"]:
            L.append("- %s — %s" % (s["file"], s["name"]))
    return "\n".join(L) + "\n"


def prune():
    try:
        runs = sorted(os.listdir(ROOT))
    except OSError:
        return
    cutoff = time.time() - KEEP_DAYS * 86400
    for i, name in enumerate(runs):
        p = os.path.join(ROOT, name)
        if i < len(runs) - KEEP_MAX or os.path.getmtime(p) < cutoff:
            shutil.rmtree(p, ignore_errors=True)


class run:
    """with evidence.run(cmd, args, dry) as ev: ...   — writes the bundle on exit; ev.dir is its path."""
    def __init__(self, cmd, args=None, dry=False):
        self.r = Run(cmd, args or {}, dry)

    def __enter__(self):
        self.token = _current.set(self.r)
        return self.r

    def __exit__(self, et, ev, tb):
        _current.reset(self.token)
        self.r.finish("ok" if et is None else "error", ev)
        return False


# ---------------------------------------------------------------- module-level calls used by the GUI code
def current():
    return _current.get()


def step(what, **seen):
    r = _current.get()
    if r:
        r.step(what, **seen)
    if os.environ.get("BSGUI_DEBUG"):
        print("[step]", what, json.dumps(seen, default=str)[:300], file=sys.stderr, flush=True)


def shot(name, im, boxes=(), points=(), crop=None):
    r = _current.get()
    return r.shot(name, im, boxes, points, crop) if r else None


def claim(text, **readback):
    r = _current.get()
    if r:
        r.claim(text, **readback)


def expect(ok, assumption, expected=None, observed=None, im=None, box=None, click=None, consts=None,
           exit_code=6, soft=False):
    """Record a checked assumption. When false: raise GuiError naming the assumption (unless soft=True, which
    records the failure and returns False so the caller can retry)."""
    r = _current.get()
    if r:
        r.expect(ok, assumption, expected, observed, im, box, click, consts)
    if os.environ.get("BSGUI_DEBUG"):
        print("[check]", "PASS" if ok else "FAIL", assumption, "expected", expected, "observed", observed, file=sys.stderr, flush=True)
    if not ok and not soft:
        shot_path = bsapp.save_shot(im, "fail") if im is not None else None
        raise bsapp.GuiError("%s — expected %r, observed %r" % (assumption, expected, observed),
                             exit_code=exit_code, shot=shot_path)
    return bool(ok)
