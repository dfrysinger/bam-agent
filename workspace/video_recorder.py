"""Standalone built-in print & failure video recorder (zero Home Assistant dependency).

Captures timestamp-deduplicated JPEG frames from the printer's memory-cached snapshot
endpoint during active prints (never opening an extra direct camera connection to the
printer), stores them in a rolling per-print ring buffer, and renders MP4 clips in a
background ffmpeg worker thread on print finish or failure.

Modes per printer:
- "hifps"      : record every print and save MP4 on both clean finish and failure
- "hifps_fail" : record ring during every print, save MP4 only when a print fails
- "off"        : recording disabled
"""
import json
import os
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.request

from workspace.auto_power import _load_automation_store, _save_automation_store

DEFAULT_VIDEOS_DIR = os.path.expanduser("~/.bam-agent/videos")
ACTIVE_STATES = frozenset({"RUNNING", "PREPARE", "PAUSE", "PAUSED"})
VALID_MODES = frozenset({"hifps", "hifps_fail", "off"})


def _find_ffmpeg():
    for cand in (shutil.which("ffmpeg"), "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"):
        if cand and os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    return None


def _safe_id(val):
    return "".join(ch if (ch.isalnum() or ch in ("-", "_")) else "_" for ch in str(val or "default"))[:64] or "default"


class VideoRecorderManager:
    """Per-printer rolling ring capture + ffmpeg MP4 renderer + clip library."""

    def __init__(self, printer_mgr, videos_dir=None, config_path=None, poll_s=5.0):
        self.printer_mgr = printer_mgr
        self.videos_dir = os.path.expanduser(videos_dir or os.environ.get("BAM_VIDEOS_DIR") or DEFAULT_VIDEOS_DIR)
        self.config_path = config_path
        self.poll_s = float(poll_s)
        self.ffmpeg = _find_ffmpeg()
        self._lock = threading.Lock()
        self._render_lock = threading.Lock()
        self._stop = threading.Event()
        self._thread = None
        self._modes = {}
        self._state = {}
        self._load_modes()

    def _load_modes(self):
        store = _load_automation_store(self.config_path)
        vm_map = store.get("video_mode") if isinstance(store.get("video_mode"), dict) else {}
        for pr in self.printer_mgr.printers:
            pid = pr["id"]
            # Default "off" when an external host video_mode_file already drives an external recorder,
            # or "hifps_fail" for fresh standalone installs when ffmpeg is available.
            default_mode = "off" if pr.get("video_mode_file") else ("hifps_fail" if self.ffmpeg else "off")
            mode = str(vm_map.get(pid) or pr.get("builtin_video_mode") or default_mode).strip().lower()
            if mode not in VALID_MODES:
                mode = "off"
            self._modes[pid] = mode
            self._state[pid] = self._new_printer_state()

    @staticmethod
    def _new_printer_state():
        return {
            "recording": False,
            "rendering": False,
            "frame_count": 0,
            "last_stamp": None,
            "last_state": None,
            "print_name": "",
            "started_at": None,
            "last_layer": 0,
            "total_layers": 0,
            "last_failure_clip_id": None,
            "last_failure_at": None,
            "last_error": None,
        }

    def _save_modes_locked(self):
        store = _load_automation_store(self.config_path)
        store["video_mode"] = dict(self._modes)
        _save_automation_store(store, self.config_path)

    def _printer_dir(self, printer_id):
        return os.path.join(self.videos_dir, _safe_id(printer_id))

    def _ring_dir(self, printer_id):
        return os.path.join(self._printer_dir(printer_id), ".ring")

    def get_mode(self, printer_id):
        with self._lock:
            return self._modes.get(printer_id, "off")

    def set_mode(self, printer_id, mode):
        m = str(mode or "off").strip().lower()
        if m not in VALID_MODES:
            raise ValueError("invalid video mode %r (expected hifps, hifps_fail, or off)" % mode)
        with self._lock:
            self._modes[printer_id] = m
            self._save_modes_locked()
            st = self._state.setdefault(printer_id, self._new_printer_state())
            if m == "off":
                st["recording"] = False
        # Also mirror to optional host video_mode_file if configured
        try:
            pr = self.printer_mgr.get(printer_id)
            if pr.get("video_mode_file"):
                self.printer_mgr.write_video_mode(pr, m, "dashboard")
        except Exception:
            pass
        return self.get_status(printer_id)

    def get_status(self, printer_id):
        with self._lock:
            mode = self._modes.get(printer_id, "off")
            st = dict(self._state.get(printer_id) or self._new_printer_state())
        return {
            "mode": mode,
            "ffmpeg_available": bool(self.ffmpeg),
            "recording": bool(st["recording"]),
            "rendering": bool(st["rendering"]),
            "frame_count": int(st["frame_count"]),
            "print_name": st["print_name"],
            "last_error": st["last_error"],
        }

    def is_failure_clip_ready(self, printer_id):
        """Used by AutoPowerManager before powering off after a failure."""
        with self._lock:
            mode = self._modes.get(printer_id, "off")
            st = self._state.get(printer_id) or {}
            if mode == "off" or not self.ffmpeg:
                return True
            if st.get("rendering"):
                return False
            return bool(st.get("last_failure_clip_id"))

    def list_clips(self, printer_id, limit=15):
        pdir = self._printer_dir(printer_id)
        if not os.path.isdir(pdir):
            return []
        clips = []
        for fn in os.listdir(pdir):
            if not fn.endswith(".json"):
                continue
            jpath = os.path.join(pdir, fn)
            try:
                with open(jpath, encoding="utf-8") as fh:
                    meta = json.load(fh)
            except (OSError, ValueError):
                continue
            cid = meta.get("clip_id") or fn[:-5]
            mp4 = os.path.join(pdir, cid + ".mp4")
            if not os.path.isfile(mp4) or os.path.getsize(mp4) <= 0:
                continue
            meta["clip_id"] = cid
            meta["size_bytes"] = os.path.getsize(mp4)
            meta["url"] = "/api/videos/%s/%s.mp4" % (_safe_id(printer_id), cid)
            clips.append(meta)
        clips.sort(key=lambda c: float(c.get("created_at") or 0), reverse=True)
        return clips[:limit]

    def resolve_clip_path(self, printer_id, clip_id):
        safe_pr = _safe_id(printer_id)
        safe_clip = _safe_id(clip_id)
        base = os.path.abspath(self.videos_dir)
        path = os.path.abspath(os.path.join(base, safe_pr, safe_clip + ".mp4"))
        if not path.startswith(base + os.sep) or not os.path.isfile(path):
            return None
        return path

    def start(self):
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name="bam-video-recorder", daemon=True)
        self._thread.start()

    def stop(self):
        self._stop.set()

    def _loop(self):
        while not self._stop.wait(self.poll_s):
            for pr in list(self.printer_mgr.printers):
                pid = pr["id"]
                if self.get_mode(pid) == "off":
                    continue
                try:
                    self.tick_printer(pr)
                except Exception:
                    pass

    def _clear_ring(self, printer_id):
        rdir = self._ring_dir(printer_id)
        if os.path.isdir(rdir):
            shutil.rmtree(rdir, ignore_errors=True)
        os.makedirs(rdir, exist_ok=True)

    def _capture_frame(self, pr, printer_id, st):
        jpg, stamp = self.printer_mgr.fetch_camera_snapshot(pr)
        if not jpg:
            return False
        if stamp and stamp == st.get("last_stamp"):
            return False
        rdir = self._ring_dir(printer_id)
        os.makedirs(rdir, exist_ok=True)
        idx = int(st.get("frame_count") or 0)
        fname = os.path.join(rdir, "f_%06d.jpg" % idx)
        with open(fname, "wb") as fh:
            fh.write(jpg)
        st["frame_count"] = idx + 1
        st["last_stamp"] = stamp or ("%.3f" % time.time())
        return True

    def tick_printer(self, pr):
        pid = pr["id"]
        mode = self.get_mode(pid)
        if mode == "off":
            return
        status = self.printer_mgr.get_status(pr, include_plug=False)
        if not status.get("connected"):
            return
        cur_state = str(status.get("state") or "").upper()
        task_name = str(status.get("subtask_name") or "").strip()

        render_job = None
        with self._lock:
            st = self._state.setdefault(pid, self._new_printer_state())
            prev_state = st.get("last_state")
            st["last_state"] = cur_state

            if cur_state in ACTIVE_STATES:
                if not st["recording"] or (task_name and st["print_name"] and task_name != st["print_name"]):
                    self._clear_ring(pid)
                    st["recording"] = True
                    st["frame_count"] = 0
                    st["last_stamp"] = None
                    st["print_name"] = task_name or "Print"
                    st["started_at"] = time.time()
                    st["last_failure_clip_id"] = None
                st["last_layer"] = int(status.get("layer_num") or st.get("last_layer") or 0)
                st["total_layers"] = int(status.get("total_layers") or st.get("total_layers") or 0)
                if task_name:
                    st["print_name"] = task_name
                try:
                    self._capture_frame(pr, pid, st)
                except Exception as e:
                    st["last_error"] = str(e)
            elif st["recording"] and prev_state in ACTIVE_STATES:
                st["recording"] = False
                should_save = (
                    (cur_state == "FAILED" and mode in ("hifps", "hifps_fail"))
                    or (cur_state == "FINISH" and mode == "hifps")
                )
                if should_save and st["frame_count"] >= 2 and self.ffmpeg:
                    kind = "failure" if cur_state == "FAILED" else "print"
                    clip_id = "%s_%s" % (kind, time.strftime("%Y%m%d_%H%M%S"))
                    stage_dir = os.path.join(self._printer_dir(pid), ".stage_" + clip_id)
                    rdir = self._ring_dir(pid)
                    if os.path.isdir(rdir):
                        shutil.move(rdir, stage_dir)
                    st["rendering"] = True
                    render_job = {
                        "printer_id": pid,
                        "clip_id": clip_id,
                        "kind": kind,
                        "stage_dir": stage_dir,
                        "name": st["print_name"] or "Print",
                        "frame_count": int(st["frame_count"]),
                        "layer_num": int(st["last_layer"] or 0),
                        "total_layers": int(st["total_layers"] or 0),
                        "started_at": st["started_at"],
                    }
                else:
                    self._clear_ring(pid)
                st["frame_count"] = 0

        if render_job:
            threading.Thread(target=self._render_worker, args=(render_job,), daemon=True).start()

    def _render_worker(self, job):
        pid = job["printer_id"]
        cid = job["clip_id"]
        stage_dir = job["stage_dir"]
        pdir = self._printer_dir(pid)
        os.makedirs(pdir, exist_ok=True)
        out_mp4 = os.path.join(pdir, cid + ".mp4")
        tmp_mp4 = out_mp4 + ".tmp.mp4"
        meta_path = os.path.join(pdir, cid + ".json")
        fps = 12
        try:
            with self._render_lock:
                cmd = [
                    self.ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
                    "-framerate", str(fps),
                    "-i", os.path.join(stage_dir, "f_%06d.jpg"),
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
                    "-preset", "veryfast", "-crf", "23",
                    tmp_mp4,
                ]
                proc = subprocess.run(cmd, capture_output=True, text=True, timeout=1800)
                if proc.returncode != 0 or not os.path.isfile(tmp_mp4):
                    raise RuntimeError(proc.stderr.strip() or ("ffmpeg exit %d" % proc.returncode))
                os.replace(tmp_mp4, out_mp4)
                meta = {
                    "clip_id": cid,
                    "kind": job["kind"],
                    "name": job["name"],
                    "created_at": time.time(),
                    "duration_s": round(job["frame_count"] / float(fps), 1),
                    "frame_count": job["frame_count"],
                    "layer_num": job["layer_num"],
                    "total_layers": job["total_layers"],
                }
                with open(meta_path, "w", encoding="utf-8") as fh:
                    json.dump(meta, fh, indent=2)
                self._prune_old(pid)
            with self._lock:
                st = self._state.setdefault(pid, self._new_printer_state())
                st["last_error"] = None
                if job["kind"] == "failure":
                    st["last_failure_clip_id"] = cid
                    st["last_failure_at"] = time.time()
        except Exception as e:
            with self._lock:
                st = self._state.setdefault(pid, self._new_printer_state())
                st["last_error"] = str(e)[:240]
            try:
                if os.path.exists(tmp_mp4):
                    os.remove(tmp_mp4)
            except OSError:
                pass
        finally:
            shutil.rmtree(stage_dir, ignore_errors=True)
            with self._lock:
                st = self._state.setdefault(pid, self._new_printer_state())
                st["rendering"] = False

    def _prune_old(self, printer_id, keep_print=10, keep_failure=5):
        clips = self.list_clips(printer_id, limit=200)
        prints = [c for c in clips if c.get("kind") != "failure"]
        fails = [c for c in clips if c.get("kind") == "failure"]
        pdir = self._printer_dir(printer_id)
        for victim in prints[keep_print:] + fails[keep_failure:]:
            cid = victim.get("clip_id")
            if not cid:
                continue
            for ext in (".mp4", ".json"):
                try:
                    os.remove(os.path.join(pdir, cid + ext))
                except OSError:
                    pass
