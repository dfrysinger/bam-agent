#!/usr/bin/env python3
"""Localhost HTTP + SSE shared workspace bridge for bam-agent.

Connects a browser UI (Slice Explorer + Assembly Color Studio) with CLI/MCP agents via one
canonical JSON state and on-demand canvas snapshot capture:
  - Agent -> Human: POST /api/open, /api/state, /api/pins broadcast SSE events so the browser
    jumps straight to a layer, zoom bbox, 3D camera angle, finding, pin, or proposed color palette.
  - Human -> Agent: POST /api/see requests a live PNG capture from the connected browser canvas
    over SSE (<100 ms) and returns both the exact image and the current viewport/selection/pins/palette.
    When no browser is open in slice mode, falls back cleanly to headless gcode_inspect/view.py.
"""
import argparse
import gzip
import hashlib
import io
import json
import math
import os
import queue
import re
import shutil
import signal
import struct
import sys
import tempfile
import threading
import time
import urllib.parse
import uuid
import zipfile
from http.server import ThreadingHTTPServer

HERE = os.path.dirname(os.path.realpath(__file__))
REPO = os.path.dirname(HERE)
if REPO not in sys.path:
    sys.path.insert(0, REPO)

from gcode_inspect import lint as gc_lint, parser as gc_parser, view as gc_view
from workspace import (
    assembly,
    auto_power,
    filaments,
    http_routes,
    layout,
    plate_ops,
    plate_thumbs,
    print_pipeline,
    printers,
    slice_stream,
    slice_summary,
    threemf,
    video_recorder,
)
from gui import slicer as gui_slicer

WEB_DIR = os.path.join(HERE, "web")
DEFAULT_PORT = int(os.environ.get("BAM_WORKSPACE_PORT") or 8012)
DEFAULT_SESSION_PATH = os.path.expanduser(
    os.environ.get("BAM_WORKSPACE_SESSION") or "~/.bam-agent/workspace_session.json"
)

# Backwards-compatible aliases to extracted modules
FEAT_LIST = slice_stream.FEAT_LIST
FEAT_INDEX = slice_stream.FEAT_INDEX
FEAT_HEX = slice_stream.FEAT_HEX
_INTERIOR_FEATS = slice_stream._INTERIOR_FEATS
_OUTER_FEATS = slice_stream._OUTER_FEATS
_SURFACE_FEATS = slice_stream._SURFACE_FEATS
_detect_capabilities = threemf.detect_capabilities
_has_open_shell_config = slice_stream._has_open_shell_config
_simplify_layer_segs = slice_stream._simplify_layer_segs
_read_gcode_bed_type = threemf.read_gcode_bed_type
_PayloadTooLargeError = http_routes._PayloadTooLargeError


class WorkspaceHub:
    """Thread-safe shared state, loaded slice/assembly cache, SSE broadcaster, and capture coordinator."""

    def __init__(self, persist_path=None):
        self.lock = threading.RLock()
        self.server_boot_id = uuid.uuid4().hex[:12]
        self.state_rev = 0
        self._persist_path = persist_path
        self._save_timer = None
        self._restoring = False
        self.state = {
            "version": 1,
            "slice_version": 0,
            "world": "assembly",            # "assembly" (Assembled World) | "print" (Print Plates World)
            "plate_view": "3d_model",       # "3d_model" | "3d_sliced" | "overlay" | "2d"
            "mode": "assembly",             # backward-compatible: "slice" iff world=="print" and plate_view=="2d"
            "file": None,
            "assembly_file": None,
            "print_file": None,
            "has_assembly_world": False,
            "has_print_world": False,
            "has_slice": False,
            "has_assembly": False,
            "plate": 1,
            "plates": [],
            "active_plate_id": None,
            "layer": 1,
            "seg_in_layer": None,
            "color_mode": "feature",
            "show_ghost": True,
            "show_seams": True,
            "show_travels": False,
            "below_mode": "solid",
            "top_2d": False,
            "gcode_open": False,
            "viewport_2d": {"bbox": None},
            "camera_3d": {"pos": None, "target": None, "fov": 38},
            "camera_assembly": {"pos": None, "target": None, "fov": 38},
            "camera_print": {"pos": None, "target": None, "fov": 38},
            "view_3d": "model",
            "explode": 0.0,
            "hidden_parts": [],
            "selection": {"part_id": None, "finding_id": None, "point_mm": None},
            "focus": None,
            "pins": [],
            "palette": {},
            "note": "",
        }
        self.parsed_slice = None
        self.lint_report = None
        self.layer_cache = {}
        self._slice_3d_cache = None
        self._slice_3d_gz_src = None
        self._slice_3d_gz_cache = None
        self._slice_3d_gz_lock = threading.Lock()
        self._mesh_gz_cache = {}        # id(bytes) -> gzipped bytes (LRU capped at 12 entries)
        self._region_grid = None
        self._region_grid_slice_id = None
        self._region_grid_lock = threading.Lock()
        self._slice_3d_build_lock = threading.Lock()
        self._mesh_reload_lock = threading.Lock()
        self.loaded_assembly = None         # Assembled World mesh payload
        self.print_loaded_mesh = None       # Active Print Plate mesh payload
        self.plates = []                    # Ordered list of Print Plate records
        self._select_seq = 0
        self.clients = set()                # set of queue.Queue
        self.pending_captures = {}      # capture_id -> {"event": Event, "png": bytes|None}
        self.last_png = None
        self.last_png_at = 0.0
        self._pin_seq = 0
        self._focus_seq = 0
        self._catalog_cache = None
        self.plate_sessions = {}        # source_file -> PlateWorkingSession
        self.plate_source_map = {}      # working_file -> source_file
        self.project_names = {}         # project_id -> display name
        self.recent_projects = []       # [{path, name, dir, last_opened, plate_count}] (max 20)
        self.favorite_folders = []      # [{path, label}] (max 10)
        self.last_browse_dir = None
        self.stashed_project_pins = {}  # project_id -> [pin dicts] hidden while project closed
        self.cross_file_undo = []       # list of undo descriptors for cross-.3mf merges/moves
        self.pin_undo_snapshots = {}    # (working_path, revision) -> deep-copied pins list before mutation
        self.slice_summaries = {}       # (file, plate_num) -> latest summarize_slice dict
        self._manual_ams_picks = {}     # (plate_id) -> {model_idx: slot}
        self.printer_mgr = printers.PrinterManager()
        self.video_mgr = video_recorder.VideoRecorderManager(self.printer_mgr)
        self.auto_power = auto_power.AutoPowerManager(self.printer_mgr, video_mgr=self.video_mgr)
        self._active_3d_cache = {}      # (sig, plate_num) -> {"mesh": ..., "mesh_meta": ..., "slice3d": ...}
        self._active_3d_lock = threading.Lock()
        self.orchestrator = print_pipeline.PrintOrchestrator(
            self.printer_mgr,
            slice_runner=self._execute_slice_request,
            persist_cb=lambda _snap: self.save_session(strict=True),
            emit_cb=self.broadcast,
        )

    def _bump_state_rev_locked(self):
        self.state_rev += 1
        self.state["version"] = int(self.state.get("version") or 0) + 1
        return self.state_rev

    def set_persist_path(self, persist_path):
        with self.lock:
            self._persist_path = persist_path

    def _schedule_save_session(self, immediate=False):
        if not self._persist_path or self._restoring:
            return
        if immediate:
            if self._save_timer is not None:
                self._save_timer.cancel()
                self._save_timer = None
            self.save_session()
            return
        if self._save_timer is not None:
            self._save_timer.cancel()
        t = threading.Timer(0.45, self.save_session)
        t.daemon = True
        self._save_timer = t
        t.start()

    def save_session(self, strict=False):
        path = self._persist_path
        if not path or self._restoring:
            return
        with self.lock:
            self._capture_active_plate_view_locked()
            active_pl = next((x for x in self.plates if x["id"] == self.state.get("active_plate_id")), None)
            data = {
                "assembly_file": self.state.get("assembly_file"),
                "plates": [
                    {
                        "id": pl["id"],
                        "file": pl["file"],
                        "source_file": self._plate_source_file_locked(pl),
                        "plate_num": pl["plate_num"],
                        "view_state": pl.get("view_state"),
                    }
                    for pl in self.plates
                ],
                "project_names": dict(self.project_names),
                "recent_projects": list(self.recent_projects[:20]),
                "favorite_folders": list(self.favorite_folders[:10]),
                "last_browse_dir": self.last_browse_dir,
                "stashed_project_pins": self.stashed_project_pins,
                "active_plate_file": active_pl["file"] if active_pl else None,
                "active_plate_num": active_pl["plate_num"] if active_pl else None,
                "world": self.state.get("world"),
                "plate_view": self.state.get("plate_view"),
                "layer": self.state.get("layer"),
                "seg_in_layer": self.state.get("seg_in_layer"),
                "color_mode": self.state.get("color_mode"),
                "show_ghost": self.state.get("show_ghost"),
                "show_seams": self.state.get("show_seams"),
                "show_travels": self.state.get("show_travels"),
                "below_mode": self.state.get("below_mode"),
                "top_2d": self.state.get("top_2d"),
                "gcode_open": self.state.get("gcode_open"),
                "camera_3d": self.state.get("camera_3d"),
                "camera_assembly": self.state.get("camera_assembly"),
                "camera_print": self.state.get("camera_print"),
                "explode": self.state.get("explode"),
                "hidden_parts": self.state.get("hidden_parts"),
                "palette": self.state.get("palette"),
                "pins": self.state.get("pins"),
                "pin_seq": self._pin_seq,
                "manual_ams_picks": self._manual_ams_picks,
                "orchestrator": self.orchestrator.export_persisted_state(),
            }
            try:
                os.makedirs(os.path.dirname(os.path.abspath(path)) or ".", exist_ok=True)
                tmp = "%s.tmp.%d.%d" % (path, os.getpid(), threading.get_ident())
                with open(tmp, "w", encoding="utf-8") as f:
                    json.dump(data, f, separators=(",", ":"))
                os.replace(tmp, path)
            except Exception:
                if strict:
                    raise

    def restore_session(self):
        path = self._persist_path
        if not path or not os.path.isfile(path):
            return False
        try:
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
        except Exception:
            return False
        self._restoring = True
        defer_asm_file = None
        try:
            with self.lock:
                if isinstance(data.get("project_names"), dict):
                    self.project_names = {str(k): str(v) for k, v in data["project_names"].items() if k and v}
                if isinstance(data.get("recent_projects"), list):
                    self.recent_projects = [dict(r) for r in data["recent_projects"][:20] if isinstance(r, dict) and r.get("path")]
                if isinstance(data.get("favorite_folders"), list):
                    self.favorite_folders = [dict(f) for f in data["favorite_folders"][:10] if isinstance(f, dict) and f.get("path")]
                if isinstance(data.get("last_browse_dir"), str) and data["last_browse_dir"]:
                    self.last_browse_dir = data["last_browse_dir"]
                if isinstance(data.get("stashed_project_pins"), dict):
                    self.stashed_project_pins = {
                        str(k): [dict(p) for p in v if isinstance(p, dict)]
                        for k, v in data["stashed_project_pins"].items()
                        if isinstance(v, list)
                    }
            asm_file = data.get("assembly_file")
            saved_world = data.get("world")
            if asm_file and os.path.exists(asm_file):
                if saved_world == "assembly":
                    try:
                        self.open_file(asm_file, world="assembly")
                    except Exception:
                        pass
                else:
                    # Keep Print World startup instant: hydrate Assembly World in background after active plate is live
                    defer_asm_file = asm_file
            plates = data.get("plates") or []
            loaded_any_plate = False
            old_plate_id_map = {}
            migrated_plate_ids = False
            for idx, pl in enumerate(plates):
                pf = pl.get("file")
                if pf and os.path.exists(pf):
                    try:
                        saved_id = str(pl.get("id") or "")
                        stable_id = saved_id if self._is_stable_plate_id(saved_id) else None
                        saved_src = pl.get("source_file") or pf
                        # Register plate stubs lazily without parsing all 16 plates' meshes/G-code up front!
                        self.open_file(
                            pf, world="print", plate=pl.get("plate_num"),
                            append_plate=loaded_any_plate, activate=False,
                            plate_id=stable_id, source_file=saved_src, resume_working=False,
                        )
                        loaded_any_plate = True
                        with self.lock:
                            match_p = next((x for x in reversed(self.plates) if x["file"] == os.path.abspath(pf) and (pl.get("plate_num") is None or x["plate_num"] == pl.get("plate_num"))), None)
                            if match_p is not None:
                                if saved_id:
                                    old_plate_id_map[saved_id] = match_p["id"]
                                    if saved_id != match_p["id"]:
                                        migrated_plate_ids = True
                                if isinstance(pl.get("view_state"), dict):
                                    vs_clean = json.loads(json.dumps(pl["view_state"]))
                                    if not match_p.get("has_gcode"):
                                        vs_clean["layer"] = None
                                        vs_clean["seg_in_layer"] = None
                                    match_p["view_state"] = vs_clean
                    except Exception:
                        pass
            with self.lock:
                act_file = data.get("active_plate_file")
                act_num = data.get("active_plate_num")
                target_pl = None
                if act_file and self.plates:
                    target_pl = next((x for x in self.plates if x["file"] == act_file and (act_num is None or x["plate_num"] == act_num)), None)
                if target_pl is None and self.plates:
                    target_pl = self.plates[-1]
                if target_pl is not None:
                    self.state["world"] = "print"
                    self._activate_plate_locked(target_pl["id"], preferred_view=data.get("plate_view"))
                    if self.loaded_assembly is None and self.print_loaded_mesh:
                        self.state["palette"] = {
                            p["id"]: {
                                "name": p["name"],
                                "hex": p["color_hex"],
                                "finish": p["finish"],
                                "filament": p.get("filament") or "",
                                "ams_slot": None,
                            }
                            for p in self.print_loaded_mesh["parts"]
                        }
                for k in (
                    "world", "plate_view", "layer", "seg_in_layer", "color_mode",
                    "show_ghost", "show_seams", "show_travels", "below_mode", "top_2d",
                    "gcode_open", "camera_3d", "camera_assembly", "camera_print",
                    "explode", "hidden_parts",
                ):
                    if k in data and data[k] is not None:
                        self.state[k] = data[k]
                if isinstance(data.get("palette"), dict) and data["palette"]:
                    merged = dict(self.state["palette"])
                    merged.update(data["palette"])
                    self.state["palette"] = merged
                if isinstance(data.get("pins"), list):
                    remapped_pins = []
                    for pin in data["pins"]:
                        if not isinstance(pin, dict):
                            continue
                        p_copy = dict(pin)
                        if p_copy.get("mode") in ("print", "slice"):
                            match_p = None
                            pf = p_copy.get("plate_file")
                            pn = p_copy.get("plate_num")
                            if pf:
                                apf = os.path.abspath(pf)
                                match_p = next((x for x in self.plates if x["file"] == apf and (pn is None or x["plate_num"] == pn)), None)
                            if match_p is None and p_copy.get("plate_id"):
                                mapped_id = old_plate_id_map.get(str(p_copy["plate_id"])) or str(p_copy["plate_id"])
                                match_p = next((x for x in self.plates if x["id"] == mapped_id), None)
                            if match_p is not None:
                                p_copy["plate_id"] = match_p["id"]
                                p_copy["plate_file"] = match_p["file"]
                                p_copy["plate_num"] = match_p["plate_num"]
                                p_copy["plate_name"] = match_p.get("name") or p_copy.get("plate_name") or ""
                        remapped_pins.append(p_copy)
                    self.state["pins"] = remapped_pins
                if isinstance(data.get("pin_seq"), int):
                    self._pin_seq = max(self._pin_seq, data["pin_seq"])
                if isinstance(data.get("manual_ams_picks"), dict):
                    valid_pids = {x["id"] for x in self.plates}
                    restored_picks = {}
                    for raw_pid, slot_map in data["manual_ams_picks"].items():
                        if not isinstance(slot_map, dict):
                            continue
                        mapped_pid = old_plate_id_map.get(str(raw_pid), str(raw_pid))
                        if mapped_pid in valid_pids:
                            restored_picks[mapped_pid] = {str(k): str(v).upper() for k, v in slot_map.items()}
                    self._manual_ams_picks = restored_picks
                self._sync_active_world_fields()
                self._bump_state_rev_locked()
        finally:
            self._restoring = False
        if migrated_plate_ids:
            self._schedule_save_session(immediate=True)
        if defer_asm_file:
            def _bg_load_asm(fp):
                try:
                    asm = assembly.load(fp)
                    with self.lock:
                        if self.loaded_assembly is None:
                            self.loaded_assembly = asm
                            self.state["assembly_file"] = os.path.abspath(fp)
                            self.state["has_assembly"] = True
                            self.state["has_assembly_world"] = True
                            self._sync_active_world_fields()
                            self._bump_state_rev_locked()
                except Exception:
                    pass
            threading.Thread(target=_bg_load_asm, args=(defer_asm_file,), daemon=True).start()
        if isinstance(data.get("orchestrator"), dict):
            try:
                self.orchestrator.recover_orphaned_jobs(data["orchestrator"])
            except Exception:
                pass
        return True

    def get_catalog(self, refresh=False):
        if self._catalog_cache is None or refresh:
            self._catalog_cache = filaments.load_catalog()
        return self._catalog_cache

    def subscribe(self):
        q = queue.Queue(maxsize=64)
        with self.lock:
            self.clients.add(q)
        return q

    def unsubscribe(self, q):
        with self.lock:
            self.clients.discard(q)

    def broadcast(self, event_name, payload):
        msg = "event: %s\ndata: %s\n\n" % (event_name, json.dumps(payload, separators=(",", ":"), default=str))
        with self.lock:
            dead = []
            for q in self.clients:
                try:
                    q.put_nowait(msg)
                except queue.Full:
                    dead.append(q)
            for q in dead:
                self.clients.discard(q)

    @staticmethod
    def _is_stable_plate_id(pid):
        """Return True for content/path-hashed stable plate IDs (pl_<hex>), False for legacy sequential pl_<digits>."""
        s = str(pid or "")
        if not s.startswith("pl_") or len(s) < 11:
            return False
        body = s[3:].split("_", 1)[0]
        return len(body) >= 10 and all(c in "0123456789abcdef" for c in body.lower())

    @staticmethod
    def _make_plate_id(file_path, plate_num, existing_ids=None):
        """Deterministic, collision-free plate ID derived from (abspath, plate_num) — never shifts or reuses across restarts."""
        ap = os.path.abspath(os.path.expanduser(file_path or ""))
        pn = int(plate_num or 1)
        base = "pl_" + hashlib.sha256(f"{ap}|{pn}".encode("utf-8")).hexdigest()[:10]
        if not existing_ids or base not in existing_ids:
            return base
        suffix = 2
        while f"{base}_{suffix}" in existing_ids:
            suffix += 1
        return f"{base}_{suffix}"

    @staticmethod
    def _file_sig(path):
        if not path:
            return ""
        try:
            sr = os.stat(path)
            return f"{os.path.basename(path)}:{sr.st_size}:{sr.st_mtime_ns}"
        except OSError:
            return ""

    def _session_for_file_locked(self, fpath):
        if not fpath:
            return None
        src_key = self.plate_source_map.get(fpath, fpath)
        return self.plate_sessions.get(src_key)

    def snapshot_state(self):
        with self.lock:
            st = json.loads(json.dumps(self.state))
            st["server_boot_id"] = self.server_boot_id
            st["state_rev"] = self.state_rev
            st["clients"] = len(self.clients)
            st["assembly_sig"] = self._file_sig(st.get("assembly_file"))
            act_pl = next((x for x in self.plates if x["id"] == st.get("active_plate_id")), None)
            act_pid = act_pl["id"] if act_pl else (st.get("active_plate_id") or "")
            pn = int(st.get("plate") or (act_pl.get("plate_num") if act_pl else 1) or 1)
            f_cur = (act_pl.get("file") if act_pl else None) or st.get("print_file")
            src_key = self.plate_source_map.get(f_cur, f_cur) if f_cur else None
            sess = self.plate_sessions.get(src_key) if src_key else None
            # Anchor geometry_sig on a frozen base file signature (captured at open time, never re-statted
            # after working.3mf write-behind flushes!) + sess.geometry_rev so pose/visibility/bed-type
            # edits, background flushes on reopened working.3mf files, and XML undo/redo keep
            # geometry_sig identical (zero 38 MB mesh re-downloads!) while layout_rev updates print_sig.
            if act_pl is not None and not act_pl.get("_base_file_sig"):
                act_pl["_base_file_sig"] = self._file_sig(src_key) or self._file_sig(f_cur)
            base_sig = (act_pl.get("_base_file_sig") if act_pl else None) or self._file_sig(src_key) or self._file_sig(f_cur)
            geo_rev = int(sess.geometry_rev) if sess else 1
            layout_rev = int(sess.layout_rev) if sess else 0
            if base_sig:
                geo_suffix = f":g{geo_rev}" if geo_rev > 1 else ""
                geo_sig = f"{act_pid}:p{pn}:{base_sig}{geo_suffix}"
                st["geometry_sig"] = geo_sig
                st["print_sig"] = f"{geo_sig}:l{layout_rev}"
            else:
                st["geometry_sig"] = ""
                st["print_sig"] = ""
            st["layout_rev"] = layout_rev
            # Stable content-addressed slice cache key derived strictly from act_pl (never global parsed_slice)
            if act_pl and st.get("has_slice"):
                gpath = act_pl.get("_cached_gcode_path") or (act_pl.get("_parsed_slice") or {}).get("file") or act_pl.get("file")
                gsig = self._file_sig(gpath)
                st["slice_cache_key"] = f"{act_pl['id']}:p{act_pl.get('plate_num') or 1}:{gsig}" if gsig else ""
            else:
                st["slice_cache_key"] = ""
            st["can_undo"] = bool(sess and sess.undo_stack)
            st["can_redo"] = bool(sess and sess.redo_stack)
            if act_pl is not None:
                st["bed_type"] = self._bed_type_for_plate_locked(act_pl)
            # Surface any failed background save across ALL sessions (never silently hide an error on another plate!)
            err_status = None
            for s_item in self.plate_sessions.values():
                ss = s_item.get_save_status()
                if ss.get("state") == "error":
                    err_status = dict(ss)
                    match_pl = next((x for x in self.plates if x.get("file") == s_item.working_path), None)
                    if match_pl:
                        err_status["plate_id"] = match_pl["id"]
                    break
            if err_status is not None:
                st["save_status"] = err_status
            elif sess is not None:
                st["save_status"] = sess.get_save_status()
            else:
                st["save_status"] = {"state": "saved", "error": None, "dirty": False, "retry_count": 0}
        st["slice_queue"] = self.orchestrator.get_slice_queue_state()
        st["selected_printer_id"] = self.orchestrator.selected_printer_id
        return st

    def get_pre_gzip(self, buf):
        """Return (and LRU-cache up to 12 entries) pre-gzipped bytes for large immutable mesh buffers."""
        if not buf or len(buf) <= 16384:
            return None
        bid = id(buf)
        hit = self._mesh_gz_cache.get(bid)
        if hit is not None and hit[0] is buf:
            return hit[1]
        gz = gzip.compress(buf, compresslevel=4)
        if len(self._mesh_gz_cache) >= 12:
            try:
                self._mesh_gz_cache.pop(next(iter(self._mesh_gz_cache)))
            except StopIteration:
                pass
        self._mesh_gz_cache[bid] = (buf, gz)
        return gz

    def get_slice_3d_pre_gzip(self, buf):
        """Return (and cache) pre-gzipped bytes for the currently active slice 3D buffer."""
        if not buf:
            return None
        with self._slice_3d_gz_lock:
            if self._slice_3d_gz_src is buf and self._slice_3d_gz_cache is not None:
                return self._slice_3d_gz_cache
        gz_buf = gzip.compress(buf, compresslevel=4)
        with self._slice_3d_gz_lock:
            self._slice_3d_gz_src = buf
            self._slice_3d_gz_cache = gz_buf
        return gz_buf

    def set_manual_ams_pick(self, plate_id, model_idx=None, slot=None, printer_id=None, slot_key=None, filament_id=None):
        """Record a manual AMS slot override for a plate's model filament and return updated print context."""
        fid, skey, midx = filaments.filament_identity({
            "slot_key": slot_key,
            "filament_id": filament_id,
            "model_idx": model_idx if model_idx is not None else 0,
        })
        with self.lock:
            pl_id = plate_id or self.state.get("active_plate_id") or ""
            picks = self._manual_ams_picks.setdefault(pl_id, {})
            picks.pop(str(midx), None)
            picks.pop(midx, None)
            picks[skey] = str(slot).upper()
        return self.get_print_context(plate_id=pl_id, printer_id=printer_id)

    _PLATE_VIEW_KEYS = (
        "plate_view", "layer", "seg_in_layer", "below_mode", "color_mode",
        "show_seams", "top_2d", "gcode_open", "camera_print", "viewport_2d", "selection",
    )

    @staticmethod
    def _default_plate_view_state():
        return {
            "plate_view": None,
            "layer": None,
            "seg_in_layer": None,
            "below_mode": "solid",
            "color_mode": "feature",
            "show_seams": True,
            "top_2d": False,
            "gcode_open": False,
            "camera_print": {"pos": None, "target": None, "fov": 38},
        }

    MAX_FAVORITE_FOLDERS = 10
    MAX_RECENT_PROJECTS = 20
    SUPPORTED_PROJECT_EXTS = (".3mf", ".stl", ".obj", ".glb", ".gltf")

    @staticmethod
    def _project_id_for_source(src_path):
        ap = os.path.abspath(os.path.expanduser(src_path or ""))
        return "pr_" + hashlib.sha256(ap.encode("utf-8")).hexdigest()[:10]

    @staticmethod
    def _default_project_name(src_path, fallback_plate_name=""):
        base = os.path.basename(src_path or "")
        low = base.lower()
        for suf in (".gcode.3mf", ".3mf", ".stl", ".obj", ".glb", ".gltf"):
            if low.endswith(suf):
                base = base[:-len(suf)]
                break
        clean = base.replace("_", " ").strip()
        if not clean or clean.lower() == "working":
            fb = str(fallback_plate_name or "").strip()
            if fb and not fb.lower().startswith("plate "):
                return fb
            return "Project"
        return clean

    def _plate_source_file_locked(self, pl):
        if not pl:
            return ""
        src = pl.get("source_file") or self.plate_source_map.get(pl.get("file"), pl.get("file")) or ""
        return os.path.abspath(os.path.expanduser(src)) if src else ""

    def _plate_project_id_locked(self, pl):
        if not pl:
            return ""
        if pl.get("project_id"):
            return str(pl["project_id"])
        src = self._plate_source_file_locked(pl)
        pid = self._project_id_for_source(src)
        pl["project_id"] = pid
        return pid

    def _project_display_name_locked(self, project_id, src_path, fallback_plate_name=""):
        custom = self.project_names.get(project_id)
        if custom:
            return custom
        return self._default_project_name(src_path, fallback_plate_name=fallback_plate_name)

    def _record_recent_project_locked(self, src_path, name=None, plate_count=None):
        if not src_path:
            return
        ap = os.path.abspath(os.path.expanduser(src_path))
        pid = self._project_id_for_source(ap)
        prev = next((r for r in self.recent_projects if os.path.abspath(r.get("path", "")) == ap), None)
        disp = name or self.project_names.get(pid) or (prev.get("name") if prev else None) or self._default_project_name(ap)
        entry = {
            "path": ap,
            "project_id": pid,
            "name": disp,
            "dir": os.path.dirname(ap),
            "last_opened": int(time.time()),
            "plate_count": int(plate_count) if plate_count is not None else (prev.get("plate_count") if prev else None),
        }
        self.recent_projects = [r for r in self.recent_projects if os.path.abspath(r.get("path", "")) != ap]
        self.recent_projects.insert(0, entry)
        self.recent_projects = self.recent_projects[:self.MAX_RECENT_PROJECTS]

    def _public_projects_locked(self):
        pins = self.state.get("pins") or []
        plate_to_proj = {}
        for pl in self.plates:
            plate_to_proj[pl["id"]] = self._plate_project_id_locked(pl)

        # Ensure every open print/slice pin carries its owning project_id
        pins_by_proj = {}
        for pin in pins:
            if pin.get("mode") not in ("print", "slice"):
                continue
            ppid = plate_to_proj.get(pin.get("plate_id")) or pin.get("project_id")
            if ppid:
                pin["project_id"] = ppid
                pins_by_proj.setdefault(ppid, []).append(pin)

        groups = {}
        order = []
        for pl in self.plates:
            proj_id = self._plate_project_id_locked(pl)
            src_file = self._plate_source_file_locked(pl)
            g = groups.get(proj_id)
            if g is None:
                order.append(proj_id)
                g = {
                    "id": proj_id,
                    "source_file": src_file,
                    "working_file": pl["file"],
                    "plates": [],
                }
                groups[proj_id] = g
            g["plates"].append(pl)

        sev_rank = {"error": 3, "warn": 2, "warning": 2, "info": 1, "clean": 0}
        out = []
        for proj_id in order:
            g = groups[proj_id]
            pls = g["plates"]
            first_pl = pls[0]
            src_file = g["source_file"]
            work_file = first_pl["file"]
            sess = self._session_for_file_locked(work_file)
            _, det_wp = plate_ops.working_copy_path_for_source(src_file) if src_file.lower().endswith(".3mf") else ("", "")
            has_working = bool(
                (work_file != src_file and os.path.isfile(src_file))
                or (sess is not None and (sess.is_dirty() or bool(sess.undo_stack)))
                or (det_wp and det_wp != src_file and os.path.isfile(det_wp) and os.path.isfile(src_file))
            )
            proj_findings = []
            any_processing = False
            any_sliced = False
            worst_sev = "clean"
            for pl in pls:
                if pl.get("has_gcode") or pl.get("_parsed_slice") is not None:
                    any_sliced = True
                rep = pl.get("_lint_report")
                if isinstance(rep, dict):
                    if rep.get("status") == "processing":
                        any_processing = True
                    for f in (rep.get("findings") or []):
                        fcopy = dict(f)
                        fcopy["plate_id"] = pl["id"]
                        fcopy["plate_num"] = pl["plate_num"]
                        fcopy["plate_name"] = pl.get("name") or f"Plate {pl['plate_num']}"
                        proj_findings.append(fcopy)
                        fsev = str(f.get("severity") or "info").lower()
                        if fsev == "warning":
                            fsev = "warn"
                        if sev_rank.get(fsev, 1) > sev_rank.get(worst_sev, 0):
                            worst_sev = fsev
            lint_status = "processing" if any_processing else ("ready" if any_sliced else "unsliced")
            proj_pins = pins_by_proj.get(proj_id) or []
            out.append({
                "id": proj_id,
                "name": self._project_display_name_locked(proj_id, src_file, fallback_plate_name=first_pl.get("name") or ""),
                "source_file": src_file,
                "working_file": work_file,
                "has_working_edits": has_working,
                "can_revert": bool(has_working and src_file != work_file and os.path.isfile(src_file)),
                "plate_ids": [pl["id"] for pl in pls],
                "plate_count": len(pls),
                "pin_count": len(proj_pins),
                "lint_count": len(proj_findings),
                "lint_status": lint_status,
                "lint_severity": worst_sev if proj_findings else ("clean" if any_sliced else "unsliced"),
                "lint_findings": proj_findings[:120],
            })
        return out

    def _bed_type_for_plate_locked(self, pl):
        """Return authoritative bed_type for a plate in <1ms (RAM session -> loaded mesh -> 1-time cached ZIP read)."""
        if not pl:
            return "Textured PEI Plate"
        f = pl.get("file")
        sess = self._session_for_file_locked(f) if f else None
        if sess is not None:
            bt = sess.get_bed_type()
            if bt:
                pl["_bed_type"] = bt
                return bt
        mesh = pl.get("_loaded_mesh")
        if isinstance(mesh, dict) and mesh.get("bed_type"):
            bt = str(mesh["bed_type"])
            pl["_bed_type"] = bt
            return bt
        cached = pl.get("_bed_type")
        if cached:
            return cached
        bt = "Textured PEI Plate"
        if f and str(f).lower().endswith(".3mf") and os.path.isfile(f):
            try:
                with zipfile.ZipFile(f, "r") as z:
                    if "Metadata/project_settings.config" in z.namelist():
                        cfg = json.loads(z.read("Metadata/project_settings.config"))
                        raw_bt = str(cfg.get("curr_bed_type") or "").strip()
                        if raw_bt:
                            bt = raw_bt
            except Exception:
                pass
        pl["_bed_type"] = bt
        return bt

    def _public_plates(self):
        pins = self.state.get("pins") or []
        pin_counts = {}
        for pin in pins:
            if pin.get("mode") in ("print", "slice") and pin.get("plate_id"):
                pin_counts[pin["plate_id"]] = pin_counts.get(pin["plate_id"], 0) + 1
        out = []
        for pl in self.plates:
            proj_id = self._plate_project_id_locked(pl)
            src_file = self._plate_source_file_locked(pl)
            rep = pl.get("_lint_report") if isinstance(pl.get("_lint_report"), dict) else None
            lint_status = rep.get("status", "ready") if rep else ("ready" if pl.get("has_gcode") else "unsliced")
            lint_count = len(rep.get("findings") or []) if rep else 0
            out.append({
                "id": pl["id"],
                "project_id": proj_id,
                "project_name": self._project_display_name_locked(proj_id, src_file, fallback_plate_name=pl.get("name") or ""),
                "source_file": src_file,
                "file": pl["file"],
                "plate_num": pl.get("plate_num", 1),
                "name": pl.get("name", ""),
                "has_gcode": bool(pl.get("has_gcode")),
                "has_mesh": bool(pl.get("has_mesh")),
                "has_thumb": True,
                "thumb_sig": f"iso3d_v2:{pl['id']}:p{pl.get('plate_num') or 1}:{self._file_sig(pl['file'])}:{pl.get('object_count')}",
                "prediction_s": pl.get("prediction_s"),
                "weight_g": pl.get("weight_g"),
                "object_count": pl.get("object_count"),
                "pin_count": pin_counts.get(pl["id"], 0),
                "lint_count": lint_count,
                "lint_status": lint_status,
                "camera_print": (pl.get("view_state") or {}).get("camera_print"),
                "bed_type": self._bed_type_for_plate_locked(pl),
                "plate_view": (pl.get("view_state") or {}).get("plate_view"),
                "color_mode": (pl.get("view_state") or {}).get("color_mode"),
                "below_mode": (pl.get("view_state") or {}).get("below_mode"),
                "show_seams": (pl.get("view_state") or {}).get("show_seams"),
            })
        return out

    def _sync_active_world_fields(self):
        w = self.state["world"]
        pv = self.state["plate_view"]
        self.state["plates"] = self._public_plates()
        self.state["projects"] = self._public_projects_locked()
        self.state["has_assembly_world"] = self.loaded_assembly is not None
        self.state["has_print_world"] = len(self.plates) > 0
        self.state["mode"] = "slice" if (w == "print" and pv == "2d") else "assembly"
        self.state["view_3d"] = (
            "sliced" if pv == "3d_sliced" else ("overlay" if pv == "overlay" else "model")
        )
        self.state["file"] = (
            self.state["print_file"] if (w == "print" and self.state["print_file"])
            else (self.state["assembly_file"] or self.state["print_file"])
        )

    def _schedule_background_lint(self, pl, parsed, summary_ctx=None):
        """Run gc_lint.lint(parsed) asynchronously so giant models render immediately while lint finishes."""
        pending = {"status": "processing", "findings": [], "counts": {}, "summary": {}}
        with self.lock:
            pl["_lint_report"] = pending
            target_sv = pl.get("slice_version")
            target_pid = pl["id"]
            if self.state.get("active_plate_id") == target_pid:
                self.lint_report = pending

        def _worker():
            try:
                rep = gc_lint.lint(parsed)
                if isinstance(rep, dict):
                    rep = dict(rep)
                    rep["status"] = "ready"
            except Exception as e:
                rep = {"status": "error", "error": str(e), "findings": [], "counts": {}, "summary": {}}
            broadcast_needed = False
            with self.lock:
                cur_pl = next((x for x in self.plates if x["id"] == target_pid), None)
                if cur_pl is None or cur_pl.get("_parsed_slice") is not parsed:
                    return
                if target_sv is not None and cur_pl.get("slice_version") != target_sv:
                    return
                cur_pl["_lint_report"] = rep
                if self.state.get("active_plate_id") == target_pid:
                    self.lint_report = rep
                    self._bump_state_rev_locked()
                    broadcast_needed = True
                self._sync_active_world_fields()
                if summary_ctx is not None:
                    try:
                        updated_sum = slice_summary.summarize_slice(
                            parsed,
                            result_json=summary_ctx.get("cli_res"),
                            plate_parts=summary_ctx.get("plate_parts") or [],
                            source_path=summary_ctx.get("out_path") or cur_pl["file"],
                            plate_num=cur_pl["plate_num"],
                            bed_mm=summary_ctx.get("bed_mm") or layout.DEFAULT_BED_MM,
                            exclude_mm=summary_ctx.get("exclude_mm") or layout.DEFAULT_EXCLUDE_MM,
                            lint_report=rep,
                        )
                        updated_sum["lint_status"] = rep.get("status", "ready")
                        self.slice_summaries[(cur_pl["file"], cur_pl["plate_num"])] = updated_sum
                    except Exception:
                        pass
            if broadcast_needed:
                self.broadcast("lint_ready", {
                    "plate_id": target_pid,
                    "slice_version": target_sv,
                    "status": rep.get("status", "ready"),
                    "finding_count": len(rep.get("findings") or []),
                })

        threading.Thread(target=_worker, daemon=True).start()
        return pending

    def _slice_disk_cache_dir(self):
        explicit = os.environ.get("BAM_SLICE_CACHE_DIR")
        if explicit:
            return explicit
        st_dir = os.environ.get("BAM_STATE_DIR")
        if st_dir:
            return os.path.join(st_dir, "slice-cache")
        return os.path.join(os.path.expanduser("~"), ".cache", "bam-agent", "slice-cache")

    @staticmethod
    def _slice_key_hash(skey):
        raw = json.dumps(skey, sort_keys=True, separators=(",", ":"), default=str).encode("utf-8")
        return hashlib.sha256(raw).hexdigest()[:24]

    def _prune_disk_slice_cache(self, max_entries=12, max_bytes=600 * 1024 * 1024):
        cdir = self._slice_disk_cache_dir()
        if not os.path.isdir(cdir):
            return
        entries = []
        total_bytes = 0
        try:
            for fn in os.listdir(cdir):
                if not fn.endswith(".gcode.3mf"):
                    continue
                fp = os.path.join(cdir, fn)
                try:
                    st = os.stat(fp)
                except OSError:
                    continue
                entries.append((st.st_mtime, st.st_size, fp, fp[:-len(".gcode.3mf")] + ".json"))
                total_bytes += st.st_size
        except OSError:
            return
        entries.sort(key=lambda x: x[0])  # oldest first
        while entries and (len(entries) > max_entries or total_bytes > max_bytes):
            _, sz, gp, jp = entries.pop(0)
            total_bytes -= sz
            for p in (gp, jp):
                try:
                    os.remove(p)
                except OSError:
                    pass

    def _save_disk_slice_cache(self, skey, gcode_path, cli_res, plate_num):
        if not skey or not gcode_path or not os.path.isfile(gcode_path):
            return None
        cdir = self._slice_disk_cache_dir()
        try:
            os.makedirs(cdir, exist_ok=True)
            h = self._slice_key_hash(skey)
            dst_g = os.path.join(cdir, f"{h}.gcode.3mf")
            dst_j = os.path.join(cdir, f"{h}.json")
            tmp_g = dst_g + f".{uuid.uuid4().hex[:6]}.tmp"
            tmp_j = dst_j + f".{uuid.uuid4().hex[:6]}.tmp"
            if os.path.abspath(gcode_path) != os.path.abspath(dst_g):
                shutil.copy2(gcode_path, tmp_g)
                os.replace(tmp_g, dst_g)
            meta = {
                "slice_key": list(skey) if isinstance(skey, (list, tuple)) else skey,
                "plate_num": int(plate_num or 1),
                "cli": dict(cli_res or {}, file=dst_g),
                "saved_at": round(time.time(), 3),
            }
            with open(tmp_j, "w", encoding="utf-8") as f:
                json.dump(meta, f, separators=(",", ":"), default=str)
            os.replace(tmp_j, dst_j)
            self._prune_disk_slice_cache()
            return dst_g
        except OSError:
            return None

    def _lookup_disk_slice_cache(self, skey):
        if not skey:
            return None
        cdir = self._slice_disk_cache_dir()
        h = self._slice_key_hash(skey)
        dst_g = os.path.join(cdir, f"{h}.gcode.3mf")
        dst_j = os.path.join(cdir, f"{h}.json")
        if not (os.path.isfile(dst_g) and os.path.getsize(dst_g) > 0 and os.path.isfile(dst_j)):
            return None
        try:
            with open(dst_j, "r", encoding="utf-8") as f:
                meta = json.load(f)
            now = time.time()
            try:
                # Touch only metadata json for LRU ordering — never mutate dst_g mtime so file_sig & client/s3d caches stay stable!
                os.utime(dst_j, (now, now))
            except OSError:
                pass
            return dst_g, meta
        except Exception:
            return None

    def _slice_source_sig_locked(self, fpath):
        base = self._file_sig(fpath)
        if not base:
            return ""
        sess = self._session_for_file_locked(fpath)
        return f"{base}:l{sess.layout_rev}" if sess else base

    def _default_slice_key_for_plate(self, pl):
        if not pl or not pl.get("file") or not os.path.isfile(pl["file"]):
            return None
        f = pl["file"]
        pn = int(pl.get("plate_num") or 1)
        src_key = self.plate_source_map.get(f, f)
        sess = self.plate_sessions.get(src_key)
        skip_objs = sess.get_skip_object_ids(pn) if sess else []
        bed_type = sess.get_bed_type() if sess else ((pl.get("_loaded_mesh") or {}).get("bed_type") or "Textured PEI Plate")
        print_sig = self._slice_source_sig_locked(f)
        printer_id = self.orchestrator.selected_printer_id
        parts = ((pl.get("_loaded_mesh") or {}).get("parts")) or []
        try:
            mapping = self._derive_canonical_mapping(pl, parts, printer_id)
            prof_paths = self._resolve_profile_paths_for_mapping(mapping, printer_id)
        except Exception:
            prof_paths = []
        return print_pipeline.build_slice_key(print_sig, pn, bed_type, False, skip_objs, prof_paths)

    def _ensure_plate_loaded(self, pl):
        """Lazily load and cache mesh + gcode + async lint for a plate record."""
        sess = self._session_for_file_locked(pl.get("file"))
        if sess and sess.is_dirty():
            sess.flush_to_disk(wait=True)
        if pl["has_mesh"] and pl["_loaded_mesh"] is None:
            try:
                loaded_m = assembly.load(pl["file"], plate_num=pl["plate_num"])
                self._ensure_mesh_poses(loaded_m)
                pl["_loaded_mesh"] = loaded_m
                if pl["object_count"] is None:
                    pl["object_count"] = len({
                        str(p.get("object_id") or p.get("id"))
                        for p in (pl["_loaded_mesh"].get("parts") or [])
                    })
            except Exception:
                pl["has_mesh"] = False
        # Auto-hydrate persisted disk slice cache for unchanged un-sliced source .3mfs across server restarts!
        if (not pl["has_gcode"]) and pl["_parsed_slice"] is None and pl.get("file") and os.path.isfile(pl["file"]):
            try:
                skey = self._default_slice_key_for_plate(pl)
                hit = self._lookup_disk_slice_cache(skey)
                if hit:
                    cached_g, cached_meta = hit
                    pl["_cached_gcode_path"] = cached_g
                    pl["_cached_cli_res"] = cached_meta.get("cli")
                    pl["has_gcode"] = True
            except Exception:
                pass
        if pl["has_gcode"] and pl["_parsed_slice"] is None:
            gcode_src = pl.get("_cached_gcode_path") or pl["file"]
            parsed = gc_parser.parse(gcode_src, plate=pl["plate_num"])
            pl["_parsed_slice"] = parsed
            seg_est = sum(len(ld.get("segs") or ()) for ld in (parsed.get("layers") or {}).values())
            if seg_est > 250_000:
                self._schedule_background_lint(pl, parsed)
            else:
                rep = gc_lint.lint(parsed)
                if isinstance(rep, dict):
                    rep = dict(rep)
                    rep["status"] = "ready"
                pl["_lint_report"] = rep

    def _capture_active_plate_view_locked(self):
        cur_id = self.state.get("active_plate_id")
        if not cur_id:
            return
        cur_pl = next((x for x in self.plates if x["id"] == cur_id), None)
        if cur_pl is None:
            return
        has_slice = bool(cur_pl.get("has_gcode") or cur_pl.get("_parsed_slice") is not None)
        cur_pl["view_state"] = {
            "layer": self.state.get("layer") if has_slice else None,
            "seg_in_layer": self.state.get("seg_in_layer") if has_slice else None,
            "camera_print": json.loads(json.dumps(self.state.get("camera_print") or {"pos": None, "target": None, "fov": 38})),
            "top_2d": bool(self.state.get("top_2d")),
            "plate_view": self.state.get("plate_view"),
            "below_mode": "single" if self.state.get("below_mode") == "single" else "solid",
            "color_mode": self.state.get("color_mode") or "feature",
            "show_seams": bool(self.state.get("show_seams", True)),
            "gcode_open": bool(self.state.get("gcode_open", False)) if has_slice else False,
        }

    def _activate_plate_locked(self, plate_id, preferred_view=None):
        pl = next((x for x in self.plates if x["id"] == plate_id), None)
        if pl is None:
            return None
        prev_id = self.state.get("active_plate_id")
        if prev_id and prev_id != plate_id:
            self._capture_active_plate_view_locked()
        self._ensure_plate_loaded(pl)
        self.print_loaded_mesh = pl["_loaded_mesh"]
        self.parsed_slice = pl["_parsed_slice"]
        self.lint_report = pl["_lint_report"]
        self.layer_cache = pl["_layer_cache"]
        self._slice_3d_cache = pl["_slice_3d_cache"]
        self.state["active_plate_id"] = pl["id"]
        self.state["print_file"] = pl["file"]
        self.state["plate"] = pl["plate_num"]
        self.state["has_slice"] = self.parsed_slice is not None
        self.state["slice_version"] = int(pl.get("slice_version") or 0)
        self.state["has_assembly"] = (self.loaded_assembly is not None) or (self.print_loaded_mesh is not None)

        # Always rebuild EVERY per-plate view field from canonical defaults + this plate's saved view_state
        # so zero state can ever bleed from the previously active plate.
        vs = self._default_plate_view_state()
        if isinstance(pl.get("view_state"), dict):
            vs.update(pl["view_state"])

        if self.parsed_slice:
            lnums = self.parsed_slice["layer_nums"]
            saved_lay = vs.get("layer")
            if saved_lay in lnums:
                self.state["layer"] = saved_lay
            else:
                self.state["layer"] = lnums[-1] if lnums else 1
            self.state["seg_in_layer"] = vs.get("seg_in_layer")
            self.state["viewport_2d"] = {"bbox": [round(v, 2) for v in self.parsed_slice["bbox"]]}
        else:
            self.state["layer"] = None
            self.state["seg_in_layer"] = None
            self.state["viewport_2d"] = {"bbox": None}

        cam_saved = vs.get("camera_print")
        if isinstance(cam_saved, dict) and cam_saved.get("pos"):
            self.state["camera_print"] = json.loads(json.dumps(cam_saved))
        else:
            self.state["camera_print"] = {"pos": None, "target": None, "fov": 38}
        if self.state.get("world") == "print":
            self.state["camera_3d"] = json.loads(json.dumps(self.state["camera_print"]))
        self.state["top_2d"] = bool(vs.get("top_2d"))
        self.state["below_mode"] = "single" if vs.get("below_mode") == "single" else "solid"
        self.state["color_mode"] = vs.get("color_mode") or "feature"
        self.state["show_seams"] = bool(vs.get("show_seams", True))
        self.state["gcode_open"] = bool(vs.get("gcode_open", False)) if self.parsed_slice else False
        self.state["selection"] = {"part_id": None, "finding_id": None, "point_mm": None}

        if preferred_view in ("3d_model", "3d_sliced", "overlay", "2d"):
            pv = preferred_view
        elif vs.get("plate_view") in ("3d_model", "3d_sliced", "overlay", "2d"):
            pv = vs["plate_view"]
        else:
            pv = "3d_sliced" if pl["has_gcode"] else "3d_model"
        if pv in ("3d_sliced", "overlay", "2d") and not pl["has_gcode"]:
            pv = "3d_model"
        elif pv in ("3d_model", "overlay") and not pl["has_mesh"] and pl["has_gcode"]:
            pv = "3d_sliced"
        self.state["plate_view"] = pv
        self._sync_active_world_fields()
        self._bump_state_rev_locked()
        return pl

    def select_plate(self, plate_id):
        # Pre-load uncached mesh / G-code OUTSIDE self.lock so heavy 3MF/G-code parses never stall other endpoints!
        with self.lock:
            self._select_seq += 1
            my_sel_seq = self._select_seq
            pl = next((x for x in self.plates if x["id"] == plate_id), None)
            if pl is None:
                raise KeyError("plate not found: %s" % plate_id)
            need_mesh = bool(pl["has_mesh"] and pl["_loaded_mesh"] is None)
            pl_file = pl["file"]
            pl_num = pl["plate_num"]
            pl_sess = self._session_for_file_locked(pl_file)
            need_disk_check = bool((not pl["has_gcode"]) and pl["_parsed_slice"] is None and pl_file and os.path.isfile(pl_file))
            need_gcode = bool(pl["has_gcode"] and pl["_parsed_slice"] is None)
            cached_gcode_path = pl.get("_cached_gcode_path")
            skey_for_disk = self._default_slice_key_for_plate(pl) if (need_disk_check and not (pl_sess and pl_sess.is_dirty())) else None

        if pl_sess and pl_sess.is_dirty():
            pl_sess.flush_to_disk(wait=True)
            if need_disk_check:
                with self.lock:
                    pl_ref = next((x for x in self.plates if x["id"] == plate_id), None)
                    if pl_ref:
                        skey_for_disk = self._default_slice_key_for_plate(pl_ref)

        pre_mesh = None
        mesh_failed = False
        if need_mesh:
            try:
                pre_mesh = assembly.load(pl_file, plate_num=pl_num)
                self._ensure_mesh_poses(pre_mesh)
            except Exception:
                mesh_failed = True

        disk_hit = None
        if need_disk_check and skey_for_disk:
            try:
                disk_hit = self._lookup_disk_slice_cache(skey_for_disk)
            except Exception:
                disk_hit = None
            if disk_hit:
                cached_gcode_path = disk_hit[0]
                need_gcode = True

        pre_parsed = None
        pre_lint = None
        pre_defer_lint = False
        if need_gcode:
            try:
                gcode_src = cached_gcode_path or pl_file
                pre_parsed = gc_parser.parse(gcode_src, plate=pl_num)
                seg_est = sum(len(ld.get("segs") or ()) for ld in (pre_parsed.get("layers") or {}).values())
                if seg_est > 250_000:
                    pre_defer_lint = True
                else:
                    rep = gc_lint.lint(pre_parsed)
                    if isinstance(rep, dict):
                        rep = dict(rep)
                        rep["status"] = "ready"
                    pre_lint = rep
            except Exception:
                pre_parsed = None

        with self.lock:
            pl = next((x for x in self.plates if x["id"] == plate_id), None)
            if pl is None:
                raise KeyError("plate not found: %s" % plate_id)
            if pre_mesh is not None and pl["_loaded_mesh"] is None:
                pl["_loaded_mesh"] = pre_mesh
                if pl["object_count"] is None:
                    pl["object_count"] = len({
                        str(p.get("object_id") or p.get("id"))
                        for p in (pre_mesh.get("parts") or [])
                    })
            elif mesh_failed and pl["_loaded_mesh"] is None:
                pl["has_mesh"] = False
            if disk_hit and not pl["has_gcode"]:
                pl["_cached_gcode_path"] = disk_hit[0]
                pl["_cached_cli_res"] = disk_hit[1].get("cli")
                pl["has_gcode"] = True
            if pre_parsed is not None and pl["_parsed_slice"] is None:
                pl["_parsed_slice"] = pre_parsed
                if pre_defer_lint:
                    self._schedule_background_lint(pl, pre_parsed)
                else:
                    pl["_lint_report"] = pre_lint
            # If a newer select_plate arrived while we were loading this plate off-lock, keep the warmed
            # mesh/slice cached on `pl` but never steal active focus back from the newer selection!
            if my_sel_seq != self._select_seq:
                return self.snapshot_state()
            pl = self._activate_plate_locked(plate_id)
            if pl is None:
                raise KeyError("plate not found: %s" % plate_id)
            self.state["world"] = "print"
            self._sync_active_world_fields()
            self._bump_state_rev_locked()
            st = self.snapshot_state()
        self.broadcast("loaded", st)
        self._schedule_save_session(immediate=True)
        return st

    def remove_plate(self, plate_id):
        return self.remove_plates([plate_id])["state"]

    def remove_plates(self, plate_ids):
        rem_ids = [str(x) for x in (plate_ids or []) if x]
        rem_set = set(rem_ids)
        if not rem_set:
            with self.lock:
                return {"ok": True, "deleted": 0, "state": self.snapshot_state()}
        for pid in rem_set:
            self.orchestrator.cancel_slice(plate_id=pid)
        with self.lock:
            to_remove = [pl for pl in self.plates if pl["id"] in rem_set]
            if not to_remove:
                return {"ok": True, "deleted": 0, "state": self.snapshot_state()}
            # If a deleted plate shares its .3mf file with other remaining plates, also remove it from
            # the working copy so future edits on that .3mf never resurrect the deleted plate.
            # If ALL plates of a .3mf are being removed, simply drop them from memory without touching disk (I1).
            by_file = {}
            for pl in to_remove:
                by_file.setdefault(pl["file"], []).append(pl)
            touched_sessions = []
            for fpath, group in by_file.items():
                remaining_same = [x for x in self.plates if x["file"] == fpath and x["id"] not in rem_set]
                if remaining_same and fpath.lower().endswith(".3mf"):
                    sess, _ = self._ensure_plate_session_locked(group[0]["id"])
                    sess.delete_plates([pl["plate_num"] for pl in group])
                    touched_sessions.append(sess)

            was_active_removed = self.state.get("active_plate_id") in rem_set
            self.plates = [pl for pl in self.plates if pl["id"] not in rem_set]
            for pid in rem_set:
                self._manual_ams_picks.pop(pid, None)
            self.state["pins"] = [
                pin for pin in (self.state.get("pins") or [])
                if not (pin.get("mode") in ("print", "slice") and pin.get("plate_id") in rem_set)
            ]
            for sess in touched_sessions:
                self._sync_plates_after_edit_locked(sess, preferred_plate_num=None)

            if was_active_removed or (self.state.get("active_plate_id") and not any(x["id"] == self.state.get("active_plate_id") for x in self.plates)):
                if self.plates:
                    self._activate_plate_locked(self.plates[0]["id"])
                else:
                    self.print_loaded_mesh = None
                    self.parsed_slice = None
                    self.lint_report = None
                    self.layer_cache = {}
                    self._slice_3d_cache = None
                    self.state["active_plate_id"] = None
                    self.state["print_file"] = None
                    self.state["has_slice"] = False
                    self.state["has_assembly"] = self.loaded_assembly is not None
                    if self.loaded_assembly is not None:
                        self.state["world"] = "assembly"
            self._sync_active_world_fields()
            self._bump_state_rev_locked()
            st = self.snapshot_state()
        self.broadcast("loaded", st)
        self._schedule_save_session(immediate=True)
        return {"ok": True, "deleted": len(to_remove), "state": st}

    def plate_thumb(self, plate_id):
        with self.lock:
            pl = next((x for x in self.plates if x["id"] == plate_id), None)
            if not pl:
                return None
            if pl.get("object_count") == 0:
                return plate_thumbs.render_empty_plate_thumb_png()
            fpath = pl["file"]
            pnum = pl["plate_num"]
            tfile = pl.get("thumb_file")
            cached = pl.get("_generated_thumb")
            pl_sess = self._session_for_file_locked(fpath)
            # For working copies edited by BamStudio (not unsliced raw Bambu Studio .gcode.3mf),
            # regenerate if we haven't rendered an isometric 3D thumb yet!
            is_working = os.path.basename(fpath) == "working.3mf"
            if tfile and not (pl_sess and pl_sess.is_dirty()):
                raw = assembly.read_3mf_entry(fpath, tfile)
                # Serve immediately if non-working, already iso3d_v2, or a native transparent RGBA 3D thumbnail
                # (old flat-2D and v1 shadow-blob thumbnails were opaque RGB color_type=2 at PNG byte 25).
                is_rgba_png = bool(raw and len(raw) > 26 and raw[:8] == b"\x89PNG\r\n\x1a\n" and raw[25] == 6)
                if raw and (not is_working or b"iso3d_v2" in raw[:512] or is_rgba_png):
                    return raw
            if cached:
                return cached
        if pl_sess and pl_sess.is_dirty():
            pl_sess.flush_to_disk(wait=True)
        # Render crisp zoomed-in isometric 3D thumbnail outside self.lock
        try:
            png = plate_thumbs.render_plate_thumb_from_file(fpath, plate_num=pnum)
        except Exception:
            png = assembly.read_3mf_entry(fpath, tfile) if tfile else plate_thumbs.render_empty_plate_thumb_png()
        if png:
            with self.lock:
                pl2 = next((x for x in self.plates if x["id"] == plate_id), None)
                if pl2 is not None and pl2["file"] == fpath and pl2["plate_num"] == pnum:
                    pl2["_generated_thumb"] = png
        return png

    def open_file(self, path, mode=None, plate=None, world=None, append_plate=False, activate=True,
                  plate_id=None, source_file=None, project_name=None, resume_working=True):
        raw_ap = os.path.abspath(os.path.expanduser(path))
        if not os.path.exists(raw_ap):
            raise FileNotFoundError("file not found: %s" % raw_ap)
        canonical_src = os.path.abspath(os.path.expanduser(source_file)) if source_file else raw_ap
        ap = raw_ap

        # If reopening a source .3mf that already has a persisted working.3mf on disk, seamlessly resume edits
        if (
            resume_working
            and ap.lower().endswith(".3mf")
            and os.path.basename(ap) != "working.3mf"
            and (world or "").lower() != "assembly"
        ):
            _, det_wp = plate_ops.working_copy_path_for_source(canonical_src)
            if det_wp != ap and os.path.isfile(det_wp):
                try:
                    plate_ops.recover_pending_journal(det_wp)
                    threemf.validate_3mf_zip(det_wp)
                    ap = det_wp
                except Exception:
                    ap = raw_ap

        if ap.lower().endswith(".3mf"):
            try:
                plate_ops.recover_pending_journal(ap)
            except Exception as exc:
                sys.stderr.write("[server] journal recovery warning for %s: %s\n" % (ap, exc))
            threemf.validate_3mf_zip(ap)
            if plate_ops.has_persisted_undo_history(ap):
                with self.lock:
                    src_k = canonical_src if canonical_src != ap else self.plate_source_map.get(ap, ap)
                    if src_k not in self.plate_sessions:
                        try:
                            sess = plate_ops.PlateWorkingSession(ap, on_save_state_change=self._on_plate_save_state_change)
                            self.plate_sessions[src_k] = sess
                            self.plate_source_map[sess.working_path] = src_k
                        except Exception as exc:
                            sys.stderr.write("[server] undo history restore warning for %s: %s\n" % (ap, exc))
            elif canonical_src != ap:
                with self.lock:
                    self.plate_source_map[ap] = canonical_src
        has_slice, has_asm = _detect_capabilities(ap)
        if not has_slice and not has_asm:
            raise ValueError("unsupported file or empty 3MF: %s" % ap)

        inspected = assembly.inspect_3mf_plates(ap) if ap.lower().endswith(".3mf") else []
        want_mode = (mode or "").lower()
        want_world = (world or "").lower()
        if want_world not in ("assembly", "print"):
            if want_mode == "slice" or has_slice or len(inspected) > 1:
                want_world = "print"
            else:
                want_world = "assembly"
        if want_world == "assembly" and not has_asm:
            want_world = "print"

        if want_world == "assembly":
            asm = assembly.load(ap)
            with self.lock:
                self.loaded_assembly = asm
                self.state["world"] = "assembly"
                self.state["assembly_file"] = ap
                self.state["has_assembly"] = True
                self.state["hidden_parts"] = []
                self.state["explode"] = 0.0
                self.state["selection"] = {"part_id": None, "finding_id": None, "point_mm": None}
                self.state["camera_3d"] = {"pos": None, "target": None, "fov": 38}
                self.state["palette"] = {
                    p["id"]: {
                        "name": p["name"],
                        "hex": p["color_hex"],
                        "finish": p["finish"],
                        "filament": p.get("filament") or "",
                        "ams_slot": None,
                    }
                    for p in asm["parts"]
                }
                self._sync_active_world_fields()
                self._bump_state_rev_locked()
                st = self.snapshot_state()
            self.broadcast("loaded", st)
            self._schedule_save_session(immediate=True)
            return st

        # Print Plates World (multi-plate Bambu .3mf OR single/appended .gcode.3mf / .3mf)
        plate_specs = inspected or [{
            "plate_num": 1,
            "name": os.path.splitext(os.path.basename(canonical_src))[0],
            "object_ids": None,
            "has_gcode": has_slice,
            "gcode_file": None,
            "thumb_file": None,
            "prediction_s": None,
            "weight_g": None,
            "object_count": None,
        }]

        proj_id = self._project_id_for_source(canonical_src)
        with self.lock:
            if not append_plate:
                self.plates = []
            if project_name:
                self.project_names[proj_id] = str(project_name).strip()
            used_ids = {x["id"] for x in self.plates}
            added_ids = []
            for ps in plate_specs:
                existing = next(
                    (
                        x for x in self.plates
                        if (x["file"] == ap or self._plate_source_file_locked(x) == canonical_src)
                        and x["plate_num"] == ps["plate_num"]
                    ),
                    None,
                )
                if existing is not None:
                    added_ids.append(existing["id"])
                    continue
                if plate_id and (plate is None or int(plate) == int(ps["plate_num"])) and plate_id not in used_ids:
                    pid = str(plate_id)
                else:
                    pid = self._make_plate_id(ap, ps["plate_num"], existing_ids=used_ids)
                used_ids.add(pid)
                self.plates.append({
                    "id": pid,
                    "project_id": proj_id,
                    "source_file": canonical_src,
                    "file": ap,
                    "plate_num": ps["plate_num"],
                    "name": ps["name"],
                    "has_gcode": bool(ps["has_gcode"]),
                    "has_mesh": has_asm,
                    "thumb_file": ps.get("thumb_file"),
                    "prediction_s": ps.get("prediction_s"),
                    "weight_g": ps.get("weight_g"),
                    "object_count": ps.get("object_count"),
                    "_base_file_sig": self._file_sig(ap),
                    "_loaded_mesh": None,
                    "_parsed_slice": None,
                    "_lint_report": None,
                    "_layer_cache": {},
                    "_slice_3d_cache": None,
                })
                added_ids.append(pid)

            # Restore any pins stashed when this project was previously closed
            stashed = self.stashed_project_pins.pop(proj_id, None)
            if stashed:
                existing_pin_ids = {p.get("id") for p in (self.state.get("pins") or [])}
                proj_plates = [x for x in self.plates if self._plate_project_id_locked(x) == proj_id]
                for sp in stashed:
                    if sp.get("id") in existing_pin_ids:
                        continue
                    sp_copy = dict(sp)
                    pn = sp_copy.get("plate_num")
                    match_pl = next((x for x in proj_plates if x["plate_num"] == pn), None) or (proj_plates[0] if proj_plates else None)
                    if match_pl:
                        sp_copy["plate_id"] = match_pl["id"]
                        sp_copy["plate_file"] = match_pl["file"]
                        sp_copy["plate_num"] = match_pl["plate_num"]
                        sp_copy["project_id"] = proj_id
                    self.state["pins"].append(sp_copy)
                    existing_pin_ids.add(sp_copy.get("id"))

            if not self._restoring:
                proj_pl_count = sum(1 for x in self.plates if self._plate_project_id_locked(x) == proj_id)
                first_name = plate_specs[0].get("name") if plate_specs else ""
                disp_name = self._project_display_name_locked(proj_id, canonical_src, fallback_plate_name=first_name)
                self._record_recent_project_locked(canonical_src, name=disp_name, plate_count=proj_pl_count)

            target_id = added_ids[0] if added_ids else (self.plates[0]["id"] if self.plates else None)
            if plate is not None:
                match = next((x["id"] for x in self.plates if (x["file"] == ap or self._plate_source_file_locked(x) == canonical_src) and x["plate_num"] == int(plate)), None)
                if match:
                    target_id = match

            if want_mode == "slice":
                pref_view = "2d"
            else:
                target_pl = next((x for x in self.plates if x["id"] == target_id), None)
                pref_view = "3d_sliced" if (target_pl and target_pl["has_gcode"]) else "3d_model"

            if not activate:
                return None

            self.state["world"] = "print"
            self._activate_plate_locked(target_id, preferred_view=pref_view)
            # If no assembly is loaded yet and this plate has meshes, mirror palette for compatibility
            if self.loaded_assembly is None and self.print_loaded_mesh:
                self.state["palette"] = {
                    p["id"]: {
                        "name": p["name"],
                        "hex": p["color_hex"],
                        "finish": p["finish"],
                        "filament": p.get("filament") or "",
                        "ams_slot": None,
                    }
                    for p in self.print_loaded_mesh["parts"]
                }
            self._bump_state_rev_locked()
            st = self.snapshot_state()
        self.broadcast("loaded", st)
        self._schedule_save_session(immediate=True)
        return st

    def close_project(self, project_id):
        """Close all plates of a project cleanly: flush working edits, stash its pins, keep files on disk."""
        pid = str(project_id or "").strip()
        if not pid:
            raise ValueError("project_id required")
        with self.lock:
            proj_plates = [pl for pl in self.plates if self._plate_project_id_locked(pl) == pid]
            if not proj_plates:
                return {"ok": True, "closed": 0, "state": self.snapshot_state()}
            plate_ids = {pl["id"] for pl in proj_plates}
            src_file = self._plate_source_file_locked(proj_plates[0])
            work_file = proj_plates[0]["file"]
            sess = self._session_for_file_locked(work_file)
            disp_name = self._project_display_name_locked(pid, src_file, fallback_plate_name=proj_plates[0].get("name") or "")
            pl_count = len(proj_plates)

        # Flush any dirty XML edits to working.3mf BEFORE removing plates so zero edits are lost!
        if sess is not None and sess.is_dirty():
            sess.flush_to_disk(wait=True)
        for pl_id in plate_ids:
            self.orchestrator.cancel_slice(plate_id=pl_id)

        with self.lock:
            # Stash pins belonging to this project so they are hidden while closed and restored on reopen
            keep_pins = []
            stash_pins = list(self.stashed_project_pins.get(pid) or [])
            stash_ids = {p.get("id") for p in stash_pins}
            for pin in (self.state.get("pins") or []):
                belongs = (
                    pin.get("mode") in ("print", "slice")
                    and (pin.get("plate_id") in plate_ids or pin.get("project_id") == pid)
                )
                if belongs:
                    if pin.get("id") not in stash_ids:
                        p_copy = dict(pin)
                        p_copy["project_id"] = pid
                        stash_pins.append(p_copy)
                        stash_ids.add(pin.get("id"))
                else:
                    keep_pins.append(pin)
            if stash_pins:
                self.stashed_project_pins[pid] = stash_pins
            self.state["pins"] = keep_pins

            self._record_recent_project_locked(src_file, name=disp_name, plate_count=pl_count)

            was_active = self.state.get("active_plate_id") in plate_ids
            self.plates = [pl for pl in self.plates if pl["id"] not in plate_ids]
            for pl_id in plate_ids:
                self._manual_ams_picks.pop(pl_id, None)

            if was_active or (self.state.get("active_plate_id") and not any(x["id"] == self.state.get("active_plate_id") for x in self.plates)):
                if self.plates:
                    self._activate_plate_locked(self.plates[0]["id"])
                else:
                    self.print_loaded_mesh = None
                    self.parsed_slice = None
                    self.lint_report = None
                    self.layer_cache = {}
                    self._slice_3d_cache = None
                    self.state["active_plate_id"] = None
                    self.state["print_file"] = None
                    self.state["has_slice"] = False
                    self.state["has_assembly"] = self.loaded_assembly is not None
                    if self.loaded_assembly is not None:
                        self.state["world"] = "assembly"
            self._sync_active_world_fields()
            self._bump_state_rev_locked()
            st = self.snapshot_state()
        self.broadcast("loaded", st)
        self._schedule_save_session(immediate=True)
        return {"ok": True, "closed": len(plate_ids), "project_id": pid, "state": st}

    def revert_project(self, project_id):
        """Discard working copy edits for a project and reload cleanly from its untouched source file."""
        pid = str(project_id or "").strip()
        if not pid:
            raise ValueError("project_id required")
        with self.lock:
            proj_plates = [pl for pl in self.plates if self._plate_project_id_locked(pl) == pid]
            if not proj_plates:
                raise KeyError("project not found: %s" % pid)
            src_file = self._plate_source_file_locked(proj_plates[0])
            work_file = proj_plates[0]["file"]
            if not src_file or not os.path.isfile(src_file):
                raise FileNotFoundError("original source file not found: %s" % src_file)
            if src_file == work_file:
                return {"ok": True, "reverted": False, "state": self.snapshot_state()}
            plate_ids = {pl["id"] for pl in proj_plates}
            sess = self.plate_sessions.pop(src_file, None)
            if sess is not None:
                self.plate_source_map.pop(sess.working_path, None)
            self.plate_source_map.pop(work_file, None)
        for pl_id in plate_ids:
            self.orchestrator.cancel_slice(plate_id=pl_id)
        plate_ops.clear_working_copy_for_source(src_file)
        with self.lock:
            self.plates = [pl for pl in self.plates if pl["id"] not in plate_ids]
        st = self.open_file(src_file, world="print", append_plate=bool(self.plates), activate=True, resume_working=False)
        return {"ok": True, "reverted": True, "project_id": pid, "state": st}

    def rename_project(self, project_id, name):
        pid = str(project_id or "").strip()
        clean = str(name or "").strip()[:80]
        if not pid or not clean:
            raise ValueError("project_id and name required")
        with self.lock:
            self.project_names[pid] = clean
            for r in self.recent_projects:
                if r.get("project_id") == pid:
                    r["name"] = clean
            self._sync_active_world_fields()
            self._bump_state_rev_locked()
            st = self.snapshot_state()
        self.broadcast("state", st)
        self._schedule_save_session(immediate=True)
        return {"ok": True, "project_id": pid, "name": clean, "state": st}

    def list_recent_projects(self):
        with self.lock:
            open_srcs = {self._plate_source_file_locked(pl) for pl in self.plates}
            items = []
            for r in self.recent_projects:
                ap = os.path.abspath(os.path.expanduser(r.get("path") or ""))
                if not ap:
                    continue
                exists = os.path.isfile(ap)
                pid = r.get("project_id") or self._project_id_for_source(ap)
                _, det_wp = plate_ops.working_copy_path_for_source(ap) if ap.lower().endswith(".3mf") else ("", "")
                has_edits = bool(det_wp and det_wp != ap and os.path.isfile(det_wp))
                items.append({
                    "path": ap,
                    "project_id": pid,
                    "name": self.project_names.get(pid) or r.get("name") or self._default_project_name(ap),
                    "dir": os.path.dirname(ap),
                    "last_opened": r.get("last_opened"),
                    "plate_count": r.get("plate_count"),
                    "exists": exists or has_edits,
                    "is_open": ap in open_srcs,
                    "has_working_edits": has_edits,
                })
        return {"ok": True, "recent": items}

    def remove_recent_project(self, path):
        ap = os.path.abspath(os.path.expanduser(path or ""))
        with self.lock:
            self.recent_projects = [r for r in self.recent_projects if os.path.abspath(os.path.expanduser(r.get("path") or "")) != ap]
        self._schedule_save_session(immediate=True)
        return self.list_recent_projects()

    def _fs_presets(self):
        home = os.path.expanduser("~")
        cands = [
            ("Home", home),
            ("Downloads", os.path.join(home, "Downloads")),
            ("Desktop", os.path.join(home, "Desktop")),
            ("Documents", os.path.join(home, "Documents")),
        ]
        return [{"label": lbl, "path": os.path.abspath(p)} for lbl, p in cands if os.path.isdir(p)]

    def fs_list(self, raw_path=None):
        home = os.path.abspath(os.path.expanduser("~"))
        if raw_path:
            target = os.path.abspath(os.path.expanduser(str(raw_path).strip()))
        else:
            with self.lock:
                cand = self.last_browse_dir
            if cand and os.path.isdir(cand):
                target = os.path.abspath(cand)
            else:
                target = home
        if not os.path.isdir(target):
            raise FileNotFoundError("folder not found: %s" % target)

        with self.lock:
            open_srcs = {self._plate_source_file_locked(pl) for pl in self.plates}
            favs = [dict(f) for f in self.favorite_folders[:self.MAX_FAVORITE_FOLDERS]]

        dirs = []
        files = []
        scan_err = [None]
        done_ev = threading.Event()

        def _do_scan():
            try:
                with os.scandir(target) as it:
                    for entry in it:
                        name = entry.name
                        if name.startswith("."):
                            continue
                        try:
                            st = entry.stat()
                        except OSError:
                            continue
                        full = os.path.abspath(entry.path)
                        if entry.is_dir():
                            dirs.append({"name": name, "path": full, "mtime": int(st.st_mtime)})
                        elif entry.is_file():
                            ext = os.path.splitext(name)[1].lower()
                            if ext in self.SUPPORTED_PROJECT_EXTS:
                                files.append({
                                    "name": name,
                                    "path": full,
                                    "ext": ext,
                                    "size": int(st.st_size),
                                    "mtime": int(st.st_mtime),
                                    "is_open": full in open_srcs,
                                })
            except PermissionError:
                scan_err[0] = "Permission denied for %s — grant folder access on the host computer." % target
            except OSError as exc:
                scan_err[0] = str(exc)
            finally:
                done_ev.set()

        t_scan = threading.Thread(target=_do_scan, daemon=True)
        t_scan.start()
        if not done_ev.wait(2.5):
            scan_err[0] = "Waiting for macOS permission on %s — approve the access prompt on the host Mac or choose another folder." % target

        if scan_err[0] is None:
            with self.lock:
                self.last_browse_dir = target
            self._schedule_save_session(immediate=False)

        dirs.sort(key=lambda d: d["name"].lower())
        files.sort(key=lambda f: (-f["mtime"], f["name"].lower()))
        parent = os.path.dirname(target)
        if parent == target:
            parent = None
        fav_paths = {os.path.abspath(os.path.expanduser(f["path"])) for f in favs}
        return {
            "ok": True,
            "path": target,
            "parent": parent,
            "home": home,
            "presets": self._fs_presets(),
            "favorites": favs,
            "max_favorites": self.MAX_FAVORITE_FOLDERS,
            "is_favorite": target in fav_paths,
            "dirs": dirs,
            "files": files,
            "folder_error": scan_err[0],
        }

    def fs_list_favorites(self):
        with self.lock:
            favs = [dict(f) for f in self.favorite_folders[:self.MAX_FAVORITE_FOLDERS]]
        return {"ok": True, "favorites": favs, "max_favorites": self.MAX_FAVORITE_FOLDERS}

    def fs_add_favorite(self, raw_path, label=None):
        ap = os.path.abspath(os.path.expanduser(str(raw_path or "").strip()))
        if not ap or not os.path.isdir(ap):
            raise FileNotFoundError("folder not found: %s" % (raw_path or ""))
        lbl = str(label or "").strip() or os.path.basename(ap) or ap
        with self.lock:
            existing = next((f for f in self.favorite_folders if os.path.abspath(os.path.expanduser(f["path"])) == ap), None)
            if existing is not None:
                existing["label"] = lbl
            else:
                if len(self.favorite_folders) >= self.MAX_FAVORITE_FOLDERS:
                    raise ValueError("maximum of %d favorite folders reached" % self.MAX_FAVORITE_FOLDERS)
                self.favorite_folders.append({"path": ap, "label": lbl})
            favs = [dict(f) for f in self.favorite_folders]
        self._schedule_save_session(immediate=True)
        return {"ok": True, "favorites": favs, "max_favorites": self.MAX_FAVORITE_FOLDERS}

    def fs_remove_favorite(self, raw_path):
        ap = os.path.abspath(os.path.expanduser(str(raw_path or "").strip()))
        with self.lock:
            self.favorite_folders = [
                f for f in self.favorite_folders
                if os.path.abspath(os.path.expanduser(f.get("path") or "")) != ap
            ]
            favs = [dict(f) for f in self.favorite_folders]
        self._schedule_save_session(immediate=True)
        return {"ok": True, "favorites": favs, "max_favorites": self.MAX_FAVORITE_FOLDERS}

    def update_state(self, patch, source="agent"):
        plate_switched = False
        with self.lock:
            allowed = (
                "world", "plate_view", "mode", "layer", "seg_in_layer", "color_mode",
                "show_ghost", "show_seams", "show_travels", "below_mode", "top_2d", "gcode_open",
                "viewport_2d", "camera_3d", "camera_assembly", "camera_print", "view_3d",
                "explode", "hidden_parts", "selection", "focus", "palette", "note",
            )
            changed = False
            req_plate = patch.get("plate_id")
            if req_plate and req_plate != self.state.get("active_plate_id"):
                if self._activate_plate_locked(req_plate):
                    plate_switched = True
                    changed = True
            for_plate = patch.get("for_plate_id")
            stale_plate_patch = bool(
                source == "browser" and for_plate and self.state.get("active_plate_id")
                and for_plate != self.state.get("active_plate_id")
            )
            for k in allowed:
                if k not in patch:
                    continue
                if stale_plate_patch and (k in self._PLATE_VIEW_KEYS or (k == "camera_3d" and self.state.get("world") == "print")):
                    continue
                if k == "focus" and isinstance(patch[k], dict):
                    self._focus_seq += 1
                    fobj = dict(patch[k])
                    fobj["seq"] = self._focus_seq
                    self.state["focus"] = fobj
                    changed = True
                elif k == "palette" and isinstance(patch[k], dict):
                    merged = dict(self.state["palette"])
                    for pid, spec in patch[k].items():
                        if isinstance(spec, dict):
                            cur = dict(merged.get(pid) or {})
                            if "hex" in spec or "color_hex" in spec:
                                cur["hex"] = filaments.normalize_hex(spec.get("hex") or spec.get("color_hex"))
                            for sk in ("name", "finish", "filament", "color_name", "type_label", "brand", "material", "ams_slot"):
                                if sk in spec:
                                    cur[sk] = spec[sk]
                            merged[pid] = cur
                    self.state["palette"] = merged
                    changed = True
                elif k == "selection" and isinstance(patch[k], dict):
                    sel = dict(self.state["selection"])
                    sel.update(patch[k])
                    self.state["selection"] = sel
                    changed = True
                elif k == "viewport_2d" and isinstance(patch[k], dict):
                    vp = dict(self.state["viewport_2d"])
                    vp.update(patch[k])
                    self.state["viewport_2d"] = vp
                    changed = True
                elif k in ("camera_3d", "camera_assembly", "camera_print") and isinstance(patch[k], dict):
                    cam = dict(self.state[k])
                    cam.update(patch[k])
                    self.state[k] = cam
                    if k == "camera_3d":
                        wk = "camera_print" if self.state.get("world") == "print" else "camera_assembly"
                        wcam = dict(self.state[wk])
                        wcam.update(patch[k])
                        self.state[wk] = wcam
                    changed = True
                else:
                    self.state[k] = patch[k]
                    changed = True
            if changed:
                if "world" in patch or "plate_view" in patch:
                    self._sync_active_world_fields()
                elif "mode" in patch:
                    if patch["mode"] == "slice" and self.plates:
                        self.state["world"] = "print"
                        self.state["plate_view"] = "2d"
                        self._sync_active_world_fields()
                self._bump_state_rev_locked()
            st = self.snapshot_state()
        if changed:
            self._schedule_save_session(immediate=False)
        if changed and source != "browser":
            self.broadcast("loaded" if plate_switched else "state", st)
        return st

    def focus_view(self, body):
        """High-level agent director: switch world/plate/layer/view and smoothly zoom the user to a target."""
        patch = {}
        focus = dict(body.get("focus") or {})
        for fk in ("finding_id", "part_id", "part_name", "point", "bbox", "z", "radius", "view_dir",
                   "seg", "move", "seam", "seam_index", "layer"):
            if fk in body and fk not in focus:
                focus[fk] = body[fk]
        if "move" in focus and "seg" not in focus:
            focus["seg"] = focus["move"]

        for sk in ("world", "plate_id", "plate_view", "layer", "seg_in_layer", "color_mode",
                   "show_seams", "below_mode", "top_2d", "gcode_open", "note"):
            if sk in body:
                patch[sk] = body[sk]
        if "seg" in focus and "seg_in_layer" not in patch:
            patch["seg_in_layer"] = int(focus["seg"])
        if focus.get("seam"):
            patch.setdefault("show_seams", True)

        if "world" not in patch:
            if focus.get("part_id") or focus.get("part_name"):
                patch["world"] = "assembly"
            elif any(k in focus for k in ("finding_id", "layer", "seg", "seam", "bbox")):
                patch["world"] = "print"
                if self.parsed_slice:
                    patch.setdefault("plate_view", "3d_sliced")
        patch["focus"] = focus
        return self.update_state(patch, source="agent")

    def add_pin(self, pin_data):
        with self.lock:
            self._pin_seq += 1
            target_pid = pin_data.get("plate_id") or self.state.get("active_plate_id")
            target_pl = next((x for x in self.plates if x["id"] == target_pid), None) if target_pid else None
            mode = pin_data.get("mode") or self.state["mode"]
            pin_pv = pin_data.get("plate_view")
            if mode in ("print", "slice"):
                if pin_pv not in ("3d_model", "3d_sliced"):
                    if mode == "slice" or pin_data.get("layer") is not None:
                        pin_pv = "3d_sliced"
                    else:
                        pin_pv = "3d_sliced" if self.state.get("plate_view") == "3d_sliced" else "3d_model"
                pin_layer = pin_data.get("layer") if pin_pv == "3d_sliced" else None
                if pin_pv == "3d_sliced" and pin_layer is None and "layer" not in pin_data:
                    pin_layer = self.state.get("layer")
                pin_seg = pin_data.get("seg_in_layer") if pin_pv == "3d_sliced" else None
            else:
                pin_pv = None
                pin_layer = None
                pin_seg = None

            raw_cam = pin_data.get("camera")
            pin_cam = None
            if (
                isinstance(raw_cam, dict)
                and isinstance(raw_cam.get("pos"), list) and len(raw_cam["pos"]) == 3
                and isinstance(raw_cam.get("target"), list) and len(raw_cam["target"]) == 3
            ):
                try:
                    pin_cam = {
                        "pos": [round(float(v), 2) for v in raw_cam["pos"]],
                        "target": [round(float(v), 2) for v in raw_cam["target"]],
                        "fov": round(float(raw_cam.get("fov") or 38), 2),
                    }
                except (TypeError, ValueError):
                    pin_cam = None

            pin = {
                "id": "P%d" % self._pin_seq,
                "author": pin_data.get("author") or "human",
                "mode": mode,
                "project_id": self._plate_project_id_locked(target_pl) if target_pl else pin_data.get("project_id"),
                "plate_id": target_pid,
                "plate_file": target_pl["file"] if target_pl else pin_data.get("plate_file"),
                "plate_num": target_pl["plate_num"] if target_pl else pin_data.get("plate_num"),
                "plate_name": (target_pl.get("name") or "") if target_pl else str(pin_data.get("plate_name") or ""),
                "plate_view": pin_pv,
                "layer": pin_layer,
                "seg_in_layer": pin_seg,
                "x": pin_data.get("x"),
                "y": pin_data.get("y"),
                "z": pin_data.get("z"),
                "nx": pin_data.get("nx"),
                "ny": pin_data.get("ny"),
                "nz": pin_data.get("nz"),
                "camera": pin_cam,
                "part_id": pin_data.get("part_id"),
                "part_name": str(pin_data.get("part_name") or ""),
                "side": str(pin_data.get("side") or ""),
                "title": str(pin_data.get("title") or ""),
                "note": str(pin_data.get("note") or ""),
                "at": time.strftime("%H:%M:%S"),
            }
            self.state["pins"].append(pin)
            self._sync_active_world_fields()
            self._bump_state_rev_locked()
            st = self.snapshot_state()
        self._schedule_save_session(immediate=True)
        self.broadcast("state", st)
        return pin

    def update_pin(self, pin_id, patch):
        with self.lock:
            target = None
            for p in self.state["pins"]:
                if p["id"] == pin_id:
                    target = p
                    break
            if target is None:
                return None, self.snapshot_state()
            for k in ("title", "note", "side", "part_name"):
                if k in patch:
                    target[k] = str(patch[k] or "")
            if "part_id" in patch:
                target["part_id"] = patch["part_id"]
            for k in ("x", "y", "z"):
                if k in patch:
                    v = patch[k]
                    target[k] = None if v is None else round(float(v), 3)
            for k in ("nx", "ny", "nz"):
                if k in patch:
                    v = patch[k]
                    target[k] = None if v is None else round(float(v), 4)
            if "plate_view" in patch and patch["plate_view"] in ("3d_model", "3d_sliced", None):
                target["plate_view"] = patch["plate_view"]
            if "layer" in patch:
                v = patch["layer"]
                target["layer"] = None if v is None else int(v)
            if "seg_in_layer" in patch:
                v = patch["seg_in_layer"]
                target["seg_in_layer"] = None if v is None else int(v)
            if "camera" in patch:
                raw_cam = patch["camera"]
                if raw_cam is None:
                    target["camera"] = None
                elif (
                    isinstance(raw_cam, dict)
                    and isinstance(raw_cam.get("pos"), list) and len(raw_cam["pos"]) == 3
                    and isinstance(raw_cam.get("target"), list) and len(raw_cam["target"]) == 3
                ):
                    try:
                        target["camera"] = {
                            "pos": [round(float(v), 2) for v in raw_cam["pos"]],
                            "target": [round(float(v), 2) for v in raw_cam["target"]],
                            "fov": round(float(raw_cam.get("fov") or 38), 2),
                        }
                    except (TypeError, ValueError):
                        pass
            self._bump_state_rev_locked()
            st = self.snapshot_state()
        self._schedule_save_session(immediate=True)
        self.broadcast("state", st)
        return dict(target), st

    def delete_pin(self, pin_id):
        with self.lock:
            before = len(self.state["pins"])
            self.state["pins"] = [p for p in self.state["pins"] if p["id"] != pin_id]
            if len(self.state["pins"]) != before:
                self._sync_active_world_fields()
                self._bump_state_rev_locked()
            st = self.snapshot_state()
        self._schedule_save_session(immediate=True)
        self.broadcast("state", st)
        return st

    def slice_meta(self, plate_id=None):
        with self.lock:
            if plate_id:
                pl = next((x for x in self.plates if x["id"] == plate_id), None)
                if not pl:
                    return None
                p = pl.get("_parsed_slice")
                rep = pl.get("_lint_report")
                out_pid = pl["id"]
            else:
                pl = next((x for x in self.plates if x["id"] == self.state.get("active_plate_id")), None)
                p = self.parsed_slice
                rep = self.lint_report
                out_pid = self.state.get("active_plate_id")
            pt_info = self._prime_tower_for_plate_locked(pl) if pl else None
        meta = slice_stream.build_slice_meta(p, rep=rep, plate_id=out_pid)
        if meta is not None and pt_info is not None:
            meta["prime_tower"] = pt_info
        return meta

    def slice_layer_payload(self, layer_num, include_support=False):
        with self.lock:
            p = self.parsed_slice
            if not p or layer_num not in p["layers"]:
                return None
            ck = (layer_num, bool(include_support))
            if ck in self.layer_cache:
                return self.layer_cache[ck]
        payload = slice_stream.build_slice_layer_payload(p, layer_num, include_support=include_support)
        if payload is not None:
            with self.lock:
                if self.parsed_slice is p:
                    self.layer_cache[ck] = payload
        return payload

    def slice_layer_gcode(self, layer_num):
        """Return annotated raw G-code lines for `layer_num` synced with segment progression indices."""
        with self.lock:
            p = self.parsed_slice
            if not p or layer_num not in p["layers"]:
                return None
            pl = next((x for x in self.plates if x["id"] == self.state.get("active_plate_id")), None)
            gidx = pl.get("_gcode_index") if pl else None
            if gidx is None:
                gidx = gc_parser.build_layer_gcode_index(p["file"], plate=p["plate"])
                if pl is not None:
                    pl["_gcode_index"] = gidx
            res = gc_parser.extract_layer_gcode(gidx, layer_num)
            res["z"] = p["layers"][layer_num]["z"]
            return res

    def slice_3d_payload(self, plate_id=None):
        """Pack all sliced extrusion segments and 3D seam markers across all layers into a compact binary buffer.

        Runs heavy simplification & packing outside `self.lock` (under `_slice_3d_build_lock`) so rapid
        plate switching, thumbnails, and `/api/state` stay instant even while packing millions of segments.
        """
        with self.lock:
            if plate_id and plate_id != self.state.get("active_plate_id"):
                pl = next((x for x in self.plates if x["id"] == plate_id), None)
                return pl.get("_slice_3d_cache") if pl else None
            p = self.parsed_slice
            if not p:
                return None
            if self._slice_3d_cache is not None:
                return self._slice_3d_cache
            target_pl_id = self.state.get("active_plate_id")
            mesh_bbox = list(self.print_loaded_mesh["bbox"]) if (self.print_loaded_mesh and self.print_loaded_mesh.get("bbox")) else None

        with self._slice_3d_build_lock:
            with self.lock:
                if self.parsed_slice is p and self._slice_3d_cache is not None:
                    return self._slice_3d_cache
                tpl = next((x for x in self.plates if x["id"] == target_pl_id), None) if target_pl_id else None
                if tpl is not None and tpl.get("_parsed_slice") is p and tpl.get("_slice_3d_cache") is not None:
                    return tpl["_slice_3d_cache"]

            gfile = p.get("file") or ""
            blob, ranges_out, simplified = slice_stream.pack_slice_3d(
                p,
                mesh_bbox=mesh_bbox,
                include_seams=True,
                cache_dir=self._slice_disk_cache_dir(),
                file_sig=self._file_sig(gfile),
                save_disk_cache=True,
            )
            with self.lock:
                tpl = next((x for x in self.plates if x["id"] == target_pl_id), None) if target_pl_id else None
                if tpl is not None and tpl.get("_parsed_slice") is p:
                    tpl["_slice_3d_cache"] = blob
                    tpl["_slice_3d_ranges"] = ranges_out
                if self.parsed_slice is p:
                    self._slice_3d_ranges = ranges_out
                    self._slice_3d_cache = blob
                    self._region_grid = None
                    self._region_grid_slice_id = id(p)
            if simplified:
                # Warm the 16x16x16 spatial region index in the background so zoom-in raw patches respond fast!
                threading.Thread(target=self._ensure_region_grid, args=(p,), daemon=True).start()
            return blob

    def _ensure_region_grid(self, p=None):
        """Build (or return cached) 16x16x16 3D brick spatial index for per-ray surface-hugging patches."""
        if p is None:
            p = self.parsed_slice
        if not p or not p.get("layer_nums"):
            return None
        pid = id(p)
        cached = getattr(self, "_region_grid", None)
        if cached is not None and getattr(self, "_region_grid_slice_id", None) == pid:
            return cached
        with self._region_grid_lock:
            cached = getattr(self, "_region_grid", None)
            if cached is not None and getattr(self, "_region_grid_slice_id", None) == pid:
                return cached
            grid = slice_stream.ensure_region_grid(p)
            if self.parsed_slice is p:
                self._region_grid = grid
                self._region_grid_slice_id = pid
            return grid

    def slice_layer_3d_payload(self, layer_num):
        """Pack 100% raw unsimplified segments for a single active layer (used when full stack is simplified)."""
        with self.lock:
            p = self.parsed_slice
            if not p or layer_num not in p["layers"]:
                return None
            active_pl = next((x for x in self.plates if x["id"] == self.state.get("active_plate_id")), None)
            ranges = (active_pl.get("_slice_3d_ranges") if active_pl else None) or getattr(self, "_slice_3d_ranges", None)
        return slice_stream.build_slice_layer_3d_payload(p, layer_num, ranges=ranges)

    def slice_region_3d_payload(
        self, x0, y0, x1, y1, lmin=0, lmax=999999, max_segs=240000,
        include_interior=True, cam_pos=None, cam_dir=None, overlap_mm=3.2,
        cam_right=None, cam_up=None, fov_deg=None, aspect=None, cam_near=0.0,
    ):
        """Pack per-ray surface-hugging high-detail segments into a 16x16x16 masked patch."""
        with self.lock:
            p = self.parsed_slice
            if not p or not p.get("layer_nums"):
                return None
            active_pl = next((x for x in self.plates if x["id"] == self.state.get("active_plate_id")), None)
            ranges = (active_pl.get("_slice_3d_ranges") if active_pl else None) or getattr(self, "_slice_3d_ranges", None)
        grid = self._ensure_region_grid(p)
        return slice_stream.build_slice_region_3d_payload(
            p, grid, x0, y0, x1, y1,
            lmin=lmin, lmax=lmax, max_segs=max_segs,
            include_interior=include_interior,
            cam_pos=cam_pos, cam_dir=cam_dir, overlap_mm=overlap_mm,
            cam_right=cam_right, cam_up=cam_up,
            fov_deg=fov_deg, aspect=aspect, cam_near=cam_near,
            ranges=ranges,
        )

    def record_telemetry(self, payload):
        """Append client crash / WebGL / perf event to local JSONL ring log."""
        if not isinstance(payload, dict):
            return {"ok": False}
        log_dir = os.path.join(os.path.expanduser("~"), ".cache", "bam-agent")
        os.makedirs(log_dir, exist_ok=True)
        log_path = os.path.join(log_dir, "client-telemetry.jsonl")
        rec = dict(payload)
        rec["server_ts"] = round(time.time(), 3)
        line = json.dumps(rec, separators=(",", ":"), default=str) + "\n"
        try:
            if os.path.isfile(log_path) and os.path.getsize(log_path) > 2 * 1024 * 1024:
                os.replace(log_path, log_path + ".prev")
            with open(log_path, "a", encoding="utf-8") as f:
                f.write(line)
        except OSError:
            pass
        return {"ok": True}

    def recent_telemetry(self, limit=50):
        log_path = os.path.join(os.path.expanduser("~"), ".cache", "bam-agent", "client-telemetry.jsonl")
        if not os.path.isfile(log_path):
            return []
        try:
            with open(log_path, "r", encoding="utf-8", errors="replace") as f:
                lines = f.readlines()[-max(1, min(200, int(limit))):]
            out = []
            for ln in lines:
                try:
                    out.append(json.loads(ln))
                except ValueError:
                    pass
            return out
        except OSError:
            return []

    def _format_mesh_meta(self, a, extra=None):
        if not a:
            return None
        self._ensure_mesh_poses(a)
        out = {
            "file": a["file"],
            "format": a["format"],
            "bbox": a["bbox"],
            "center": a["center"],
            "parts": a["parts"],
            "filament_colours": a.get("filament_colours") or [],
        }
        if extra:
            out.update(extra)
        return out

    def assembly_meta(self):
        with self.lock:
            a = self.loaded_assembly or self.print_loaded_mesh
            return self._format_mesh_meta(a)

    def assembly_buffer(self, part_id):
        with self.lock:
            a = self.loaded_assembly or self.print_loaded_mesh
            if not a:
                return None
            return a["buffers"].get(part_id)

    def _prime_tower_for_plate_locked(self, pl, mesh=None, bed_mm=None):
        if not pl and not mesh:
            return None
        m = mesh or (pl.get("_loaded_mesh") if pl else None) or self.print_loaded_mesh
        parts = (m or {}).get("parts") or []
        pn = int((pl or {}).get("plate_num") or 1)
        f = (pl or {}).get("file") or (m or {}).get("file")
        sess = self._session_for_file_locked(f) if f else None
        pt_cfg = dict((m or {}).get("prime_tower_cfg") or {})
        if sess is not None:
            scfg = sess.get_prime_tower_cfg()
            for k, v in scfg.items():
                if v is not None:
                    pt_cfg[k] = v
        if bed_mm is None:
            pr = self.printer_mgr.get(self.orchestrator.selected_printer_id)
            bed_mm = tuple(pr.get("bed_mm") or layout.DEFAULT_BED_MM)
        # Snap to ground-truth sliced Prime Tower geometry whenever a valid parsed slice exists for this plate!
        sliced_tower = None
        parsed = (pl.get("_parsed_slice") if pl else None)
        if parsed is None and pl and pl.get("id") == self.state.get("active_plate_id"):
            parsed = self.parsed_slice
        if parsed is not None:
            sliced_tower = layout.extract_sliced_prime_tower(parsed)
        return layout.compute_prime_tower(
            parts, cfg=pt_cfg, plate_num=pn, bed_mm=bed_mm, sliced_tower=sliced_tower,
        )

    def print_meta(self, plate_id=None):
        with self.lock:
            if plate_id:
                pl = next((x for x in self.plates if x["id"] == plate_id), None)
                if not pl:
                    return None
                a = pl.get("_loaded_mesh")
                if a is None and self.state.get("active_plate_id") == plate_id:
                    a = self.print_loaded_mesh
            else:
                a = self.print_loaded_mesh
                pl = next((x for x in self.plates if x["id"] == self.state.get("active_plate_id")), None)
            extra = {"plate_id": pl["id"], "plate_num": pl["plate_num"], "plate_name": pl["name"]} if pl else {}
            pt_info = self._prime_tower_for_plate_locked(pl, a)
            if pt_info is not None:
                extra["prime_tower"] = pt_info
            f_pl = (pl or {}).get("file") or (a or {}).get("file")
            sess_pl = self._session_for_file_locked(f_pl) if f_pl else None
            bed_t = sess_pl.get_bed_type() if sess_pl else ((a or {}).get("bed_type") or "Textured PEI Plate")
            extra["bed_type"] = bed_t
            return self._format_mesh_meta(a, extra=extra or None)

    def print_buffer(self, part_id, plate_id=None):
        reload_info = None
        with self.lock:
            if plate_id:
                pl = next((x for x in self.plates if x["id"] == plate_id), None)
                a = pl.get("_loaded_mesh") if pl else None
                if a is None and self.state.get("active_plate_id") == plate_id:
                    a = self.print_loaded_mesh
            else:
                pl = next((x for x in self.plates if x["id"] == self.state.get("active_plate_id")), None)
                a = self.print_loaded_mesh
            if a and not a.get("_buffers_stale"):
                return (a.get("buffers") or {}).get(part_id)
            if pl and pl.get("file") and os.path.isfile(pl["file"]):
                reload_info = (pl["id"], pl["file"], pl["plate_num"], self._session_for_file_locked(pl["file"]))
        if not reload_info:
            return None
        pid_r, f_r, pn_r, sess_r = reload_info
        # Serialize lazy reloads so 4 parallel browser mesh requests never trigger a 4x assembly.load() GIL stampede!
        with self._mesh_reload_lock:
            if sess_r and sess_r.is_dirty():
                sess_r.flush_to_disk(wait=True)
            with self.lock:
                pl = next((x for x in self.plates if x["id"] == pid_r), None)
                a = pl.get("_loaded_mesh") if pl else None
                if a and not a.get("_buffers_stale") and pl.get("file") == f_r and pl.get("plate_num") == pn_r:
                    return (a.get("buffers") or {}).get(part_id)
            try:
                fresh = assembly.load(f_r, plate_num=pn_r)
                self._ensure_mesh_poses(fresh)
            except Exception:
                return None
            with self.lock:
                pl = next((x for x in self.plates if x["id"] == pid_r), None)
                if pl and pl.get("file") == f_r and pl.get("plate_num") == pn_r:
                    pl["_loaded_mesh"] = fresh
                    if self.state.get("active_plate_id") == pid_r:
                        self.print_loaded_mesh = fresh
                return (fresh.get("buffers") or {}).get(part_id)

    def submit_snapshot(self, capture_id, png_bytes):
        with self.lock:
            self.last_png = png_bytes
            self.last_png_at = time.time()
            slot = self.pending_captures.get(capture_id)
            if slot is not None:
                slot["png"] = png_bytes
                slot["event"].set()

    def request_live_capture(self, timeout_s=4.0):
        """Ask the connected browser to capture its exact current <canvas> PNG; fallback to headless PNG."""
        with self.lock:
            has_clients = len(self.clients) > 0
            st = self.snapshot_state()
        if has_clients:
            cid = uuid.uuid4().hex[:10]
            ev = threading.Event()
            with self.lock:
                self.pending_captures[cid] = {"event": ev, "png": None}
            self.broadcast("capture_request", {"id": cid})
            ev.wait(timeout=timeout_s)
            with self.lock:
                slot = self.pending_captures.pop(cid, None)
                st = self.snapshot_state()
            if slot and slot["png"]:
                return slot["png"], st, "browser-live-canvas"
        # Graceful fallback when no browser is connected and a slice is loaded
        with self.lock:
            p = self.parsed_slice
            st = self.snapshot_state()
        if p and st["mode"] == "slice":
            bbox = (st.get("viewport_2d") or {}).get("bbox")
            im = gc_view.render_layer(
                p, st["layer"], mode=st["color_mode"],
                bbox=tuple(bbox) if bbox and len(bbox) == 4 else None,
                ghost_prev=st["show_ghost"], show_seams=st["show_seams"],
                show_travels=st["show_travels"], size=900,
            )
            buf = io.BytesIO()
            im.save(buf, format="PNG")
            return buf.getvalue(), st, "headless-fallback"
        return None, st, "no-browser-connected"

    # --- Phase 1: Working-Copy Plate Operations, Speculative Slicing & Print Drawer API ---

    def _active_plate_record_locked(self, plate_id=None, strict_id=False):
        if plate_id:
            pl = next((x for x in self.plates if x["id"] == plate_id), None)
            if pl:
                return pl
            if strict_id:
                raise KeyError("plate not found: %r" % plate_id)
        pid = self.state.get("active_plate_id")
        if pid:
            pl = next((x for x in self.plates if x["id"] == pid), None)
            if pl:
                return pl
        return self.plates[0] if self.plates else None

    def _on_plate_save_state_change(self, sess, status):
        try:
            with self.lock:
                self._bump_state_rev_locked()
                st = self.snapshot_state()
            self.broadcast("state", st)
        except Exception:
            pass

    def flush_plate(self, plate_id=None):
        """Synchronously flush deferred XML writes for one plate (or all dirty/errored sessions) to disk."""
        with self.lock:
            targets = []
            if plate_id:
                pl = self._active_plate_record_locked(plate_id, strict_id=False)
                if pl:
                    s = self._session_for_file_locked(pl.get("file"))
                    if s is not None:
                        targets.append(s)
            for s in self.plate_sessions.values():
                if s not in targets and (s.is_dirty() or s.get_save_status().get("state") == "error"):
                    targets.append(s)
        for s in targets:
            s.flush_to_disk(wait=True)
        with self.lock:
            if targets:
                self._bump_state_rev_locked()
            st = self.snapshot_state()
        self.broadcast("state", st)
        return {"ok": True, "flushed": len(targets), "save_status": st.get("save_status"), "state": st}

    def flush_all_sessions(self):
        """Best-effort synchronous flush of all dirty plate sessions & workspace_session.json on shutdown."""
        with self.lock:
            sessions = list(self.plate_sessions.values())
        for s in sessions:
            try:
                s.flush_to_disk(wait=True)
                s.save_history()
            except Exception as exc:
                sys.stderr.write("[server] shutdown flush failed for %s: %s\n" % (s.working_path, exc))
        try:
            self.save_session(strict=False)
        except Exception as exc:
            sys.stderr.write("[server] shutdown session save failed: %s\n" % exc)

    def _ensure_plate_session_locked(self, plate_id=None):
        pl = self._active_plate_record_locked(plate_id, strict_id=bool(plate_id))
        if not pl:
            raise ValueError("no print plate loaded")
        f = pl["file"]
        src = self.plate_source_map.get(f, f)
        if src not in self.plate_sessions:
            if not src.lower().endswith(".3mf"):
                raise ValueError("plate layout editing requires a .3mf file")
            sess = plate_ops.PlateWorkingSession(src, on_save_state_change=self._on_plate_save_state_change)
            self.plate_sessions[src] = sess
            self.plate_source_map[sess.working_path] = src
            # Re-point all plates belonging to `src` to the non-destructive working copy
            for x in self.plates:
                if x["file"] == src:
                    x["file"] = sess.working_path
        return self.plate_sessions[src], pl

    @staticmethod
    def _known_parts_from_mesh(mesh):
        """Group cached assembly mesh subparts by rigid object_id for fast transform_parts (<1ms)."""
        if not mesh or not mesh.get("parts"):
            return None
        grouped = {}
        order = []
        for p in mesh["parts"]:
            oid = str(p.get("object_id") or "")
            key = ("oid", oid) if oid else ("id", p["id"])
            if key not in grouped:
                rec = dict(p)
                rec["part_ids"] = [p["id"]]
                rec["extruders"] = [p.get("extruder") if p.get("extruder") is not None else 1]
                col0 = str(p.get("color_hex") or "#60708A")
                rec["colors"] = list(p.get("paint_colors") or [col0])
                grouped[key] = rec
                order.append(key)
            else:
                rec = grouped[key]
                rec["part_ids"].append(p["id"])
                ext_i = p.get("extruder") if p.get("extruder") is not None else 1
                if ext_i not in rec["extruders"]:
                    rec["extruders"].append(ext_i)
                for col_i in (p.get("paint_colors") or [str(p.get("color_hex") or "#60708A")]):
                    if col_i not in rec["colors"]:
                        rec["colors"].append(col_i)
                pb, rb = p.get("bbox"), rec.get("bbox")
                if pb and rb and len(pb) == 6 and len(rb) == 6:
                    ub = [
                        min(rb[0], pb[0]), min(rb[1], pb[1]), min(rb[2], pb[2]),
                        max(rb[3], pb[3]), max(rb[4], pb[4]), max(rb[5], pb[5]),
                    ]
                    rec["bbox"] = ub
                    rec["center"] = [
                        round((ub[0] + ub[3]) * 0.5, 3),
                        round((ub[1] + ub[4]) * 0.5, 3),
                        round((ub[2] + ub[5]) * 0.5, 3),
                    ]
        return [grouped[k] for k in order]

    @staticmethod
    def _ensure_mesh_poses(mesh):
        """Ensure every part in `mesh['parts']` carries an authoritative object `pose` ({cx, cy, rot_z_deg, scale, scale_x, scale_y, scale_z})."""
        if not mesh or not mesh.get("parts"):
            return mesh
        parts = mesh["parts"]
        if all(
            isinstance(p.get("pose"), dict)
            and isinstance(p.get("buf_pose"), dict)
            and "scale" in p["pose"]
            and "scale_x" in p["pose"]
            and "scale_y" in p["pose"]
            and "scale_z" in p["pose"]
            for p in parts
        ):
            return mesh
        grouped_bb = {}
        for p in parts:
            oid = str(p.get("object_id") or "")
            key = ("oid", oid) if oid else ("id", p["id"])
            bb = p.get("bbox")
            if not (bb and len(bb) == 6):
                continue
            cur = grouped_bb.get(key)
            if cur is None:
                grouped_bb[key] = list(bb)
            else:
                grouped_bb[key] = [
                    min(cur[0], bb[0]), min(cur[1], bb[1]), min(cur[2], bb[2]),
                    max(cur[3], bb[3]), max(cur[4], bb[4]), max(cur[5], bb[5]),
                ]
        for p in parts:
            if isinstance(p.get("pose"), dict):
                sc = float(p["pose"].setdefault("scale", 1.0))
                p["pose"].setdefault("scale_x", sc)
                p["pose"].setdefault("scale_y", sc)
                p["pose"].setdefault("scale_z", sc)
                if not isinstance(p.get("buf_pose"), dict):
                    p["buf_pose"] = dict(p["pose"])
                continue
            oid = str(p.get("object_id") or "")
            key = ("oid", oid) if oid else ("id", p["id"])
            ub = grouped_bb.get(key)
            if ub and len(ub) == 6:
                ucx = round((ub[0] + ub[3]) * 0.5, 3)
                ucy = round((ub[1] + ub[4]) * 0.5, 3)
            elif p.get("center") and len(p["center"]) >= 2:
                ucx = round(float(p["center"][0]), 3)
                ucy = round(float(p["center"][1]), 3)
            else:
                ucx, ucy = 128.0, 128.0
            p["pose"] = {
                "cx": ucx, "cy": ucy, "rot_z_deg": 0.0,
                "scale": 1.0, "scale_x": 1.0, "scale_y": 1.0, "scale_z": 1.0,
            }
            p["buf_pose"] = dict(p["pose"])
        return mesh

    @classmethod
    def _clone_mesh_meta_snapshot(cls, mesh):
        """Return a lightweight (~5 KB) deep copy of mesh metadata (no binary vertex buffers)."""
        if not mesh:
            return None
        import copy as _copy
        cls._ensure_mesh_poses(mesh)
        out = {k: _copy.deepcopy(v) for k, v in mesh.items() if k != "buffers"}
        out["buffers"] = {}
        out["_buffers_stale"] = True
        return out

    @classmethod
    def _apply_visibility_in_memory(cls, mesh, changed_oids, hidden):
        """Toggle `hidden` on cached mesh metadata in <0.5 ms without touching binary buffers."""
        if not mesh:
            return None
        out = cls._clone_mesh_meta_snapshot(mesh)
        oid_set = {str(o) for o in (changed_oids or ())}
        for p in (out.get("parts") or ()):
            oid = str(p.get("object_id") or "")
            if oid in oid_set or p.get("id") in oid_set:
                p["hidden"] = bool(hidden)
        return out

    @classmethod
    def _apply_bed_type_in_memory(cls, mesh, bed_type):
        if not mesh:
            return None
        out = cls._clone_mesh_meta_snapshot(mesh)
        out["bed_type"] = bed_type
        return out

    @classmethod
    def _apply_prime_tower_in_memory(cls, mesh, enabled):
        if not mesh:
            return None
        out = cls._clone_mesh_meta_snapshot(mesh)
        pt_cfg = dict(out.get("prime_tower_cfg") or {})
        pt_cfg["enable_prime_tower"] = "1" if bool(enabled) else "0"
        out["prime_tower_cfg"] = pt_cfg
        return out

    @classmethod
    def _transform_loaded_mesh_in_memory(cls, mesh, moved_objects, bed_mm=layout.DEFAULT_BED_MM):
        """Apply rigid XY move/rotation to cached mesh metadata (bbox/center/hull_2d/pose) in <1ms; mark buffers stale."""
        if not mesh or not moved_objects:
            return None
        import copy as _copy
        import math as _math
        cls._ensure_mesh_poses(mesh)
        mv_by_oid = {str(m.get("object_id") or ""): m for m in moved_objects if m.get("object_id")}
        if not mv_by_oid:
            return None
        out = {k: v for k, v in mesh.items() if k not in ("parts", "buffers")}
        # Preserve cached binary vertex buffers (baked at each part's immutable `buf_pose`) so page reloads
        # after drags/rotations/scales NEVER trigger a 30-60s 289MB XML re-parse in assembly.load()!
        cached_bufs = mesh.get("buffers") or {}
        out["buffers"] = cached_bufs
        out["_buffers_stale"] = bool(mesh.get("_buffers_stale") or not cached_bufs)
        new_parts = []
        all_bb = None
        for p in (mesh.get("parts") or ()):
            np = _copy.deepcopy(p)
            oid = str(p.get("object_id") or "")
            mv = mv_by_oid.get(oid)
            if mv:
                rot_deg = float(mv.get("rot_z_deg") or 0.0)
                sc = float(mv.get("scale") or 1.0)
                sx = float(mv["scale_x"]) if mv.get("scale_x") is not None else sc
                sy = float(mv["scale_y"]) if mv.get("scale_y") is not None else sc
                sz = float(mv["scale_z"]) if mv.get("scale_z") is not None else sc
                rad = _math.radians(rot_deg)
                c, s = _math.cos(rad), _math.sin(rad)
                ocx, ocy = float(mv["old_cx"]), float(mv["old_cy"])
                ncx, ncy = float(mv["new_cx"]), float(mv["new_cy"])
                old_pose = np.get("pose") if isinstance(np.get("pose"), dict) else {}
                old_rot = float(old_pose.get("rot_z_deg") or 0.0)
                old_scale = float(old_pose.get("scale") or 1.0)
                old_sx = float(old_pose.get("scale_x") or old_scale)
                old_sy = float(old_pose.get("scale_y") or old_scale)
                old_sz = float(old_pose.get("scale_z") or old_scale)
                # World-axis non-uniform XY scale on an object rotated 90°/270° commutes with R(90°/270°) by swapping local X/Y;
                # oblique non-90° rotation + non-uniform XY scale introduces shear and falls back to exact structural reload.
                rot_mod = old_rot % 90.0
                if abs(sx - sy) > 1e-6 and rot_mod > 0.1 and rot_mod < 89.9:
                    return None
                swap_xy = abs(((old_rot % 180.0) - 90.0)) < 0.1
                new_sx = old_sx * (sy if swap_xy else sx)
                new_sy = old_sy * (sx if swap_xy else sy)
                new_sz = old_sz * sz
                np["pose"] = {
                    "cx": round(ncx, 3),
                    "cy": round(ncy, 3),
                    "rot_z_deg": round((old_rot + rot_deg) % 360.0, 3),
                    "scale": round(old_scale * sc, 5),
                    "scale_x": round(new_sx, 5),
                    "scale_y": round(new_sy, 5),
                    "scale_z": round(new_sz, 5),
                }
                hull = np.get("hull_2d")
                if hull and len(hull) >= 3:
                    nh = []
                    for pt in hull:
                        dx, dy = (float(pt[0]) - ocx) * sx, (float(pt[1]) - ocy) * sy
                        nh.append([round(dx * c - dy * s + ncx, 2), round(dx * s + dy * c + ncy, 2)])
                    np["hull_2d"] = nh
                    xs = [pt[0] for pt in nh]
                    ys = [pt[1] for pt in nh]
                    z0 = round(float(np["bbox"][2]) * sz, 3) if np.get("bbox") else 0.0
                    z1 = round(float(np["bbox"][5]) * sz, 3) if np.get("bbox") else 0.0
                    np["bbox"] = [round(min(xs), 3), round(min(ys), 3), z0, round(max(xs), 3), round(max(ys), 3), z1]
                elif np.get("bbox") and len(np["bbox"]) == 6:
                    b = np["bbox"]
                    corners = [(b[0], b[1]), (b[3], b[1]), (b[3], b[4]), (b[0], b[4])]
                    xs, ys = [], []
                    for px, py in corners:
                        dx, dy = (px - ocx) * sx, (py - ocy) * sy
                        xs.append(dx * c - dy * s + ncx)
                        ys.append(dx * s + dy * c + ncy)
                    np["bbox"] = [
                        round(min(xs), 3), round(min(ys), 3), round(float(b[2]) * sz, 3),
                        round(max(xs), 3), round(max(ys), 3), round(float(b[5]) * sz, 3),
                    ]
                if np.get("bbox") and len(np["bbox"]) == 6:
                    b = np["bbox"]
                    np["center"] = [
                        round((b[0] + b[3]) * 0.5, 3),
                        round((b[1] + b[4]) * 0.5, 3),
                        round((b[2] + b[5]) * 0.5, 3),
                    ]
                if 0.0 <= ncx <= bed_mm[0] and 0.0 <= ncy <= bed_mm[1]:
                    np["parked"] = False
            bb = np.get("bbox")
            if bb and len(bb) == 6:
                if all_bb is None:
                    all_bb = list(bb)
                else:
                    all_bb = [
                        min(all_bb[0], bb[0]), min(all_bb[1], bb[1]), min(all_bb[2], bb[2]),
                        max(all_bb[3], bb[3]), max(all_bb[4], bb[4]), max(all_bb[5], bb[5]),
                    ]
            new_parts.append(np)
        out["parts"] = new_parts
        if all_bb is not None:
            out["bbox"] = [round(v, 3) for v in all_bb]
        return out

    def _apply_fast_xml_plate_state_locked(self, pl, new_mesh, sess, invalidate_all_plates=False):
        """Update in-memory plate state for XML-only edits & undo/redo in <1 ms (no ZIP read or assembly.load)."""
        wp = sess.working_path
        targets = [x for x in self.plates if x["file"] == wp] if invalidate_all_plates else [pl]
        for x in targets:
            x["has_gcode"] = False
            x["_cached_gcode_path"] = None
            x["_cached_cli_res"] = None
            x["_parsed_slice"] = None
            x["_lint_report"] = None
            x["_layer_cache"] = {}
            x["_slice_3d_cache"] = None
            x["_generated_thumb"] = None
            self.slice_summaries.pop((wp, x["plate_num"]), None)
            self.slice_summaries.pop((x["file"], x["plate_num"]), None)
        if new_mesh is not None:
            self._ensure_mesh_poses(new_mesh)
            # Re-attach existing in-RAM binary vertex buffers onto undo/redo metadata snapshots when every
            # part's immutable `buf_pose` matches — avoids triggering an expensive XML re-parse on reload!
            if new_mesh.get("_buffers_stale") or not new_mesh.get("buffers"):
                prev_loaded = pl.get("_loaded_mesh") or (
                    self.print_loaded_mesh if self.state.get("active_plate_id") == pl["id"] else None
                )
                prev_bufs = (prev_loaded or {}).get("buffers") if (prev_loaded and not prev_loaded.get("_buffers_stale")) else None
                if prev_bufs:
                    prev_bp = {p["id"]: p.get("buf_pose") for p in (prev_loaded.get("parts") or ())}
                    new_parts = new_mesh.get("parts") or ()
                    if new_parts and all(
                        p["id"] in prev_bufs and p.get("buf_pose") == prev_bp.get(p["id"])
                        for p in new_parts
                    ):
                        new_mesh["buffers"] = prev_bufs
                        new_mesh["_buffers_stale"] = False
            pl["_loaded_mesh"] = new_mesh
        if self.state.get("active_plate_id") == pl["id"]:
            if new_mesh is not None:
                self.print_loaded_mesh = new_mesh
            self.parsed_slice = None
            self.lint_report = None
            self.layer_cache = pl["_layer_cache"]
            self._slice_3d_cache = None
            self.state["print_file"] = pl["file"]
            self.state["plate"] = pl["plate_num"]
            self.state["has_slice"] = False
            self.state["layer"] = None
            self.state["seg_in_layer"] = None
            self.state["gcode_open"] = False
            self.state["plate_view"] = "3d_model"
            self.state["has_assembly"] = (self.loaded_assembly is not None) or (self.print_loaded_mesh is not None)
        self._sync_active_world_fields()
        self._bump_state_rev_locked()
        return self.snapshot_state()

    def _sync_plates_after_edit_locked(self, sess, preferred_plate_num=None, preloaded_meshes=None):
        """Refresh self.plates entries from sess.working_path and reload active plate mesh."""
        wp = sess.working_path
        inspected = assembly.inspect_3mf_plates(wp)
        old_for_file = {x["plate_num"]: x for x in self.plates if x["file"] == wp}
        insert_idx = next((i for i, x in enumerate(self.plates) if x["file"] == wp), None)
        other_plates = [x for x in self.plates if x["file"] != wp]
        used_ids = {x["id"] for x in other_plates}
        pre_map = preloaded_meshes or {}
        new_for_file = []
        src_file = self.plate_source_map.get(wp, wp)
        proj_id = self._project_id_for_source(src_file)
        for ps in inspected:
            pn = ps["plate_num"]
            prev = old_for_file.get(pn)
            if prev:
                pid = prev["id"]
                view_st = prev.get("view_state")
            else:
                pid = self._make_plate_id(wp, pn, existing_ids=used_ids)
                view_st = None
            used_ids.add(pid)
            rec = {
                "id": pid,
                "project_id": (prev.get("project_id") if prev else None) or proj_id,
                "source_file": (prev.get("source_file") if prev else None) or src_file,
                "file": wp,
                "plate_num": pn,
                "name": ps["name"],
                "has_gcode": bool(ps["has_gcode"]),
                "has_mesh": True,
                "thumb_file": ps.get("thumb_file"),
                "prediction_s": ps.get("prediction_s"),
                "weight_g": ps.get("weight_g"),
                "object_count": ps.get("object_count"),
                "_base_file_sig": (prev.get("_base_file_sig") if prev else None) or self._file_sig(self.plate_source_map.get(wp, wp)) or self._file_sig(wp),
                "_loaded_mesh": pre_map.get(pn),
                "_parsed_slice": None,
                "_lint_report": None,
                "_layer_cache": {},
                "_slice_3d_cache": None,
            }
            if view_st:
                rec["view_state"] = view_st
            new_for_file.append(rec)

        if insert_idx is None:
            self.plates = other_plates + new_for_file
        else:
            # Preserve exact plate order in the Left Drawer (never jump an edited plate to the bottom!)
            self.plates = other_plates[:insert_idx] + new_for_file + other_plates[insert_idx:]
        # Clear stale slice summaries for this working file
        for k in [k for k in self.slice_summaries if k[0] == wp]:
            self.slice_summaries.pop(k, None)

        target = None
        if preferred_plate_num is not None:
            target = next((x for x in new_for_file if x["plate_num"] == int(preferred_plate_num)), None)
        if target is None and new_for_file:
            target = new_for_file[0]
        if target is None and self.plates:
            target = self.plates[0]
        if target:
            self._activate_plate_locked(target["id"], preferred_view="3d_model")
        self._bump_state_rev_locked()
        return self.snapshot_state()

    def _transform_pins_for_moved_objects_locked(self, moved_objects, wp, old_plate_id_by_pnum, new_plate_id_by_pnum):
        """Translate & rotate print-mode pins along with any moved/consolidated 3D parts."""
        if not moved_objects or not self.state.get("pins"):
            return
        import math
        for pin in self.state["pins"]:
            if pin.get("mode") not in ("print", "slice"):
                continue
            if pin.get("x") is None or pin.get("y") is None:
                continue
            pid_on_pin = pin.get("plate_id")
            px_cad = float(pin["x"]) + 128.0
            py_cad = float(pin["y"]) + 128.0

            matched = None
            # 1. Exact part_id match (on matching plate if plate_id is set)
            pin_part_id = pin.get("part_id")
            if pin_part_id:
                for mv in moved_objects:
                    src_pid = old_plate_id_by_pnum.get(mv["old_plate_num"])
                    if pid_on_pin and src_pid and pid_on_pin != src_pid:
                        continue
                    if pin_part_id in (mv.get("part_ids") or ()):
                        matched = mv
                        break
            # 2. Spatial bbox match (for pins dropped in Sliced mode where part_id is None)
            if matched is None:
                best_dist = 8.0
                for mv in moved_objects:
                    src_pid = old_plate_id_by_pnum.get(mv["old_plate_num"])
                    if pid_on_pin and src_pid and pid_on_pin != src_pid:
                        continue
                    bb = mv.get("old_bbox") or []
                    if len(bb) >= 6:
                        dx_box = max(bb[0] - px_cad, 0.0, px_cad - bb[3])
                        dy_box = max(bb[1] - py_cad, 0.0, py_cad - bb[4])
                        d_box = math.hypot(dx_box, dy_box)
                        if d_box <= best_dist:
                            best_dist = d_box
                            matched = mv
            if matched is None:
                continue

            rad = math.radians(float(matched.get("rot_z_deg") or 0.0))
            sc = float(matched.get("scale") or 1.0)
            sx = float(matched["scale_x"]) if matched.get("scale_x") is not None else sc
            sy = float(matched["scale_y"]) if matched.get("scale_y") is not None else sc
            sz = float(matched["scale_z"]) if matched.get("scale_z") is not None else sc
            c, s = math.cos(rad), math.sin(rad)
            dx = (px_cad - float(matched["old_cx"])) * sx
            dy = (py_cad - float(matched["old_cy"])) * sy
            new_x_cad = dx * c - dy * s + float(matched["new_cx"])
            new_y_cad = dx * s + dy * c + float(matched["new_cy"])
            pin["x"] = round(new_x_cad - 128.0, 3)
            pin["y"] = round(new_y_cad - 128.0, 3)
            if pin.get("z") is not None and abs(sz - 1.0) > 1e-6:
                pin["z"] = round(float(pin["z"]) * sz, 3)
            if pin.get("nx") is not None and pin.get("ny") is not None:
                nnx = float(pin["nx"]) / sx
                nny = float(pin["ny"]) / sy
                nnz = float(pin["nz"]) / sz if pin.get("nz") is not None else None
                if abs(rad) > 1e-6:
                    rnx = nnx * c - nny * s
                    rny = nnx * s + nny * c
                else:
                    rnx, rny = nnx, nny
                if abs(rad) > 1e-6 or abs(sx - sy) > 1e-6 or abs(sx - sz) > 1e-6:
                    nlen = math.sqrt(rnx * rnx + rny * rny + ((nnz * nnz) if nnz is not None else 0.0))
                    if nlen > 1e-6:
                        pin["nx"] = round(rnx / nlen, 4)
                        pin["ny"] = round(rny / nlen, 4)
                        if nnz is not None:
                            pin["nz"] = round(nnz / nlen, 4)
            cam = pin.get("camera")
            if isinstance(cam, dict):
                for ck in ("pos", "target"):
                    vec = cam.get(ck)
                    if isinstance(vec, list) and len(vec) == 3:
                        cx_cad = float(vec[0]) + 128.0
                        cy_cad = -float(vec[2]) + 128.0
                        cdx = (cx_cad - float(matched["old_cx"])) * sx
                        cdy = (cy_cad - float(matched["old_cy"])) * sy
                        ncx = cdx * c - cdy * s + float(matched["new_cx"])
                        ncy = cdx * s + cdy * c + float(matched["new_cy"])
                        ny_cam = float(vec[1]) * sz if abs(sz - 1.0) > 1e-6 else float(vec[1])
                        cam[ck] = [round(ncx - 128.0, 2), round(ny_cam, 2), round(-(ncy - 128.0), 2)]
            new_pid = new_plate_id_by_pnum.get(matched["new_plate_num"])
            if new_pid:
                pin["plate_id"] = new_pid

    def _plate_edit_bambu_cli_arrange(self, body):
        """Run external Bambu Studio CLI arrange outside `self.lock` so state/HTTP stays responsive."""
        with self.lock:
            sess, pl = self._ensure_plate_session_locked(body.get("plate_id"))
            pn = int(body.get("plate_num") or pl["plate_num"])
            pl_id = pl["id"]
            working_path = sess.working_path
            work_dir = sess.work_dir
            plates_before = len(self.plates)
            rev_before = sess.revision

        # Blocking disk flush + external CLI process runs strictly OUTSIDE self.lock
        sess.flush_to_disk(wait=True)
        in_tmp = os.path.join(work_dir, "cli_arrange_in_%s.3mf" % uuid.uuid4().hex[:8])
        out_tmp = os.path.join(work_dir, "cli_arranged_%s.3mf" % uuid.uuid4().hex[:8])
        try:
            shutil.copy2(working_path, in_tmp)
            gui_slicer.arrange_file(in_tmp, out_tmp)
        except Exception:
            for tmp_p in (in_tmp, out_tmp):
                try:
                    if os.path.isfile(tmp_p):
                        os.remove(tmp_p)
                except OSError:
                    pass
            raise
        finally:
            try:
                if os.path.isfile(in_tmp):
                    os.remove(in_tmp)
            except OSError:
                pass

        # Validate & commit under self.lock
        try:
            with self.lock:
                sess_active = any(v is sess for v in self.plate_sessions.values())
                has_live_plate = any(x.get("file") == sess.working_path for x in self.plates)
                if not sess_active or not has_live_plate:
                    raise RuntimeError("project was closed while arrange was running; please retry")
                if sess.revision != rev_before:
                    raise RuntimeError("plate was modified while arrange was running; please retry")
                sess.replace_working_file(out_tmp, label="Bambu CLI Arrange")
                out_tmp = None
                self._sync_plates_after_edit_locked(sess, preferred_plate_num=pn)
                res = {
                    "ok": True,
                    "engine": "bambu_cli",
                    "plates_before": plates_before,
                    "plates_after": len(assembly.inspect_3mf_plates(sess.working_path)),
                    "utilization_pct": 0,
                    "revision": sess.revision,
                    "can_undo": bool(sess.undo_stack),
                    "can_redo": bool(sess.redo_stack),
                }
                edited_pids = [x["id"] for x in self.plates if x["file"] == sess.working_path]
                if pl_id and pl_id not in edited_pids:
                    edited_pids.append(pl_id)
        finally:
            if out_tmp and os.path.isfile(out_tmp):
                try:
                    os.remove(out_tmp)
                except OSError:
                    pass

        for pid in edited_pids:
            self.orchestrator.cancel_slice(plate_id=pid)
        st = self.snapshot_state()
        res["state"] = st
        res["violations"] = self.get_plate_violations(st.get("active_plate_id"))
        self.broadcast("loaded", st)
        self._schedule_save_session(immediate=True)
        return res

    def plate_edit(self, op, body):
        """Dispatch a non-destructive .3mf plate edit, broadcast updated state, and return result."""
        if op == "consolidate" and str(body.get("engine") or "outline_2d") == "bambu_cli":
            return self._plate_edit_bambu_cli_arrange(body)
        with self.lock:
            import copy as _copy
            pins_before_edit = _copy.deepcopy(self.state.get("pins") or [])
            sess, pl = self._ensure_plate_session_locked(body.get("plate_id"))
            pn = int(body.get("plate_num") or pl["plate_num"])
            pr = self.printer_mgr.get(self.orchestrator.selected_printer_id)
            bed_mm = tuple(pr.get("bed_mm") or layout.DEFAULT_BED_MM)
            excl_mm = tuple(pr.get("exclude_mm") or layout.DEFAULT_EXCLUDE_MM)
            old_plate_id_by_pnum = {x["plate_num"]: x["id"] for x in self.plates if x["file"] == sess.working_path}

            preloaded_meshes = None
            fast_xml_mesh = None
            fast_xml_mode = False
            fast_xml_all_plates = False
            prev_mesh = pl.get("_loaded_mesh") or (
                self.print_loaded_mesh if self.state.get("active_plate_id") == pl["id"] else None
            )
            if prev_mesh is not None:
                self._ensure_mesh_poses(prev_mesh)

            if op == "transform":
                known_parts = self._known_parts_from_mesh(prev_mesh)
                prev_snap = {"mesh": self._clone_mesh_meta_snapshot(prev_mesh), "pins": pins_before_edit, "plate_num": pn} if prev_mesh is not None else None
                rev_before = sess.revision
                res = sess.transform_parts(
                    pn, body.get("transforms") or [], bed_mm=bed_mm,
                    known_parts=known_parts, refresh_thumbs=(), defer_disk=True,
                )
                if prev_snap is not None and sess.revision != rev_before:
                    sess.attach_top_undo_meta(prev_snap)
                fast_mesh = self._transform_loaded_mesh_in_memory(prev_mesh, res.get("moved_objects"), bed_mm=bed_mm)
                if fast_mesh is not None:
                    fast_xml_mesh = fast_mesh
                    fast_xml_mode = True
                elif res.get("moved_objects"):
                    sess.flush_to_disk(wait=True)
                    sess.geometry_rev += 1
                    fast_xml_mode = False
                elif prev_mesh is not None:
                    fast_xml_mesh = prev_mesh
                    fast_xml_mode = True
                pref_pn = pn
            elif op == "duplicate":
                res = sess.duplicate_parts(
                    pn, body.get("part_ids") or [],
                    count=int(body.get("count") or 2),
                    auto_pack=bool(body.get("auto_pack", True)),
                    dry_run=bool(body.get("dry_run", False)),
                    spacing_mm=float(body.get("spacing_mm") or 4.0),
                    add_brim=bool(body.get("add_brim", False)),
                    auto_rotate=bool(body.get("auto_rotate", True)),
                    split_by_material=bool(body.get("split_by_material", True)),
                    split_by_color=bool(body.get("split_by_color", False)),
                    bed_mm=bed_mm, exclude_mm=excl_mm,
                )
                if body.get("dry_run"):
                    return res
                pref_pn = pn
            elif op == "move_parts":
                tgt_id = body.get("target_plate_id")
                cross_file_tpl = None
                if tgt_id == "new":
                    tgt_pn = "new"
                elif body.get("target_plate_num") is not None:
                    tgt_pn = int(body["target_plate_num"])
                else:
                    tpl = next((x for x in self.plates if x["id"] == tgt_id), None)
                    if not tpl:
                        raise ValueError("target plate not found: %r" % tgt_id)
                    if tpl["file"] != pl["file"]:
                        cross_file_tpl = tpl
                    else:
                        tgt_pn = tpl["plate_num"]
                if cross_file_tpl is not None:
                    sess.flush_to_disk(wait=True)
                    tgt_sess, tgt_pl = self._ensure_plate_session_locked(cross_file_tpl["id"])
                    part_ids = body.get("part_ids") or []
                    res = tgt_sess.import_from_3mf(
                        sess.working_path, pn, tgt_pl["plate_num"],
                        part_ids=part_ids, auto_pack=True,
                        spacing_mm=float(body.get("spacing_mm") or 4.0),
                        add_brim=bool(body.get("add_brim", False)),
                        auto_rotate=bool(body.get("auto_rotate", True)),
                        split_by_material=bool(body.get("split_by_material", True)),
                        split_by_color=bool(body.get("split_by_color", False)),
                        bed_mm=bed_mm, exclude_mm=excl_mm,
                    )
                    sess.delete_parts(pn, part_ids)
                    self._sync_plates_after_edit_locked(sess, preferred_plate_num=None)
                    self.cross_file_undo.append({
                        "dst_wp": tgt_sess.working_path,
                        "dst_rev": tgt_sess.revision,
                        "src_sessions": [sess],
                        "restored_plates": [],
                    })
                    sess = tgt_sess
                    pref_pn = tgt_pl["plate_num"]
                    res["moved"] = res.get("imported", len(part_ids))
                    res["target_plate_num"] = tgt_pl["plate_num"]
                else:
                    res = sess.move_parts_to_plate(pn, body.get("part_ids") or [], tgt_pn)
                    pref_pn = res.get("target_plate_num") or pn
            elif op == "visibility":
                known_parts = self._known_parts_from_mesh(prev_mesh)
                prev_snap = {"mesh": self._clone_mesh_meta_snapshot(prev_mesh), "pins": pins_before_edit, "plate_num": pn} if prev_mesh is not None else None
                rev_before = sess.revision
                res = sess.set_parts_visibility(
                    pn, body.get("part_ids") or [], bool(body.get("hidden")),
                    known_parts=known_parts, defer_disk=True,
                )
                if prev_snap is not None and sess.revision != rev_before:
                    sess.attach_top_undo_meta(prev_snap)
                if prev_mesh is not None:
                    fast_xml_mesh = self._apply_visibility_in_memory(prev_mesh, res.get("changed_oids") or body.get("part_ids"), bool(body.get("hidden")))
                    fast_xml_mode = True
                pref_pn = pn
            elif op == "delete_parts":
                res = sess.delete_parts(pn, body.get("part_ids") or [])
                pref_pn = pn
            elif op == "create_plate":
                res = sess.create_plate(name=body.get("name"))
                pref_pn = res["plate_num"]
            elif op == "delete_plate":
                res = sess.delete_plate(pn)
                pref_pn = None
            elif op == "merge":
                src_pl = next((x for x in self.plates if x["id"] == body.get("source_plate_id")), None)
                tgt_pl = next((x for x in self.plates if x["id"] == body.get("target_plate_id")), None)
                if not src_pl or not tgt_pl:
                    raise ValueError("source and target plates required")
                if src_pl["file"] != tgt_pl["file"]:
                    # Cross-.3mf drag consolidation: destination is the dropped-onto plate (tgt_pl)!
                    tgt_sess, tgt_pl = self._ensure_plate_session_locked(tgt_pl["id"])
                    src_sess, src_pl = self._ensure_plate_session_locked(src_pl["id"])
                    src_sess.flush_to_disk(wait=True)
                    src_file_plates = [x for x in self.plates if x["file"] == src_sess.working_path]
                    res = tgt_sess.import_from_3mf(
                        src_sess.working_path, src_pl["plate_num"], tgt_pl["plate_num"],
                        auto_pack=True,
                        spacing_mm=float(body.get("spacing_mm") or 4.0),
                        add_brim=bool(body.get("add_brim", False)),
                        auto_rotate=bool(body.get("auto_rotate", True)),
                        split_by_material=bool(body.get("split_by_material", True)),
                        split_by_color=bool(body.get("split_by_color", False)),
                        bed_mm=bed_mm, exclude_mm=excl_mm,
                    )
                    if len(src_file_plates) > 1:
                        src_sess.delete_plate(src_pl["plate_num"])
                        self._sync_plates_after_edit_locked(src_sess, preferred_plate_num=None)
                        self.cross_file_undo.append({
                            "dst_wp": tgt_sess.working_path,
                            "dst_rev": tgt_sess.revision,
                            "src_sessions": [src_sess],
                            "restored_plates": [],
                        })
                    else:
                        saved_rec = {k: v for k, v in src_pl.items() if not k.startswith("_")}
                        self.plates = [x for x in self.plates if x["id"] != src_pl["id"]]
                        self.cross_file_undo.append({
                            "dst_wp": tgt_sess.working_path,
                            "dst_rev": tgt_sess.revision,
                            "src_sessions": [],
                            "restored_plates": [saved_rec],
                        })
                    sess = tgt_sess
                    pref_pn = tgt_pl["plate_num"]
                else:
                    tgt_sess, tgt_pl = self._ensure_plate_session_locked(tgt_pl["id"])
                    res = tgt_sess.consolidate(
                        plate_nums=[tgt_pl["plate_num"], src_pl["plate_num"]],
                        spacing_mm=float(body.get("spacing_mm") or 4.0),
                        add_brim=bool(body.get("add_brim", False)),
                        auto_rotate=bool(body.get("auto_rotate", True)),
                        split_by_material=bool(body.get("split_by_material", True)),
                        split_by_color=bool(body.get("split_by_color", False)),
                        bed_mm=bed_mm, exclude_mm=excl_mm,
                    )
                    sess = tgt_sess
                    pref_pn = tgt_pl["plate_num"]
            elif op == "consolidate":
                pids = body.get("plate_ids")
                part_ids_filter = body.get("part_ids")
                other_file_plates = [
                    x for x in self.plates
                    if x["file"] != sess.working_path and (not pids or x["id"] in set(pids))
                ] if not part_ids_filter else []
                total_before = len(self.plates) if not pids else len(pids)
                if other_file_plates:
                    # Cross-.3mf Consolidate: import selected other-file plates onto the anchored plate's working .3mf, then pack!
                    same_file_pnums = [
                        x["plate_num"] for x in self.plates
                        if x["file"] == sess.working_path and x["id"] in set(pids)
                    ] if pids else None
                    if same_file_pnums is not None and pn not in same_file_pnums:
                        same_file_pnums.append(pn)
                    sess.push_file_undo("Consolidate across %d plates" % total_before)
                    saved_others = []
                    src_sessions_to_sync = []
                    other_ids = {x["id"] for x in other_file_plates}
                    for opl in other_file_plates:
                        osess, opl_ref = self._ensure_plate_session_locked(opl["id"])
                        osess.flush_to_disk(wait=True)
                        sess.import_from_3mf(
                            osess.working_path, opl_ref["plate_num"], pn,
                            auto_pack=False, push_undo=False,
                            bed_mm=bed_mm, exclude_mm=excl_mm,
                        )
                        remaining_in_other = [
                            x for x in self.plates
                            if x["file"] == osess.working_path and x["id"] not in other_ids
                        ]
                        if remaining_in_other:
                            osess.delete_plate(opl_ref["plate_num"])
                            if osess not in src_sessions_to_sync:
                                src_sessions_to_sync.append(osess)
                        else:
                            saved_others.append({k: v for k, v in opl_ref.items() if not k.startswith("_")})
                    self.plates = [x for x in self.plates if x["id"] not in other_ids]
                    for osess in src_sessions_to_sync:
                        self._sync_plates_after_edit_locked(osess, preferred_plate_num=None)
                    res = sess.consolidate(
                        plate_nums=same_file_pnums,
                        spacing_mm=float(body.get("spacing_mm") or 4.0),
                        add_brim=bool(body.get("add_brim", False)),
                        auto_rotate=bool(body.get("auto_rotate", True)),
                        split_by_material=bool(body.get("split_by_material", True)),
                        split_by_color=bool(body.get("split_by_color", False)),
                        bed_mm=bed_mm, exclude_mm=excl_mm,
                    )
                    # Collapse intermediate snapshot so 1 Undo reverts the entire cross-file consolidation
                    if len(sess.undo_stack) >= 2:
                        sess.pop_undo_entry()
                    self.cross_file_undo.append({
                        "dst_wp": sess.working_path,
                        "dst_rev": sess.revision,
                        "src_sessions": src_sessions_to_sync,
                        "restored_plates": saved_others,
                    })
                    res["plates_before"] = total_before
                    pref_pn = (res.get("plate_nums") or [pn])[0]
                else:
                    pnums = [x["plate_num"] for x in self.plates if x["file"] == sess.working_path and x["id"] in set(pids)] if pids else None
                    res = sess.consolidate(
                        plate_nums=pnums,
                        part_ids=part_ids_filter,
                        spacing_mm=float(body.get("spacing_mm") or 4.0),
                        add_brim=bool(body.get("add_brim", False)),
                        auto_rotate=bool(body.get("auto_rotate", True)),
                        split_by_material=bool(body.get("split_by_material", True)),
                        split_by_color=bool(body.get("split_by_color", False)),
                        bed_mm=bed_mm, exclude_mm=excl_mm,
                    )
                    pref_pn = (res.get("plate_nums") or [pn])[0]
            elif op == "autofix":
                known_parts = self._known_parts_from_mesh(prev_mesh)
                pt_autofix = self._prime_tower_for_plate_locked(pl, prev_mesh, bed_mm=bed_mm)
                prev_snap = {"mesh": self._clone_mesh_meta_snapshot(prev_mesh), "pins": pins_before_edit, "plate_num": pn} if prev_mesh is not None else None
                rev_before = sess.revision
                res = sess.autofix_plate(
                    pn, issue_part_ids=body.get("part_ids"), bed_mm=bed_mm, exclude_mm=excl_mm,
                    known_parts=known_parts, refresh_thumbs=(), defer_disk=True,
                    prime_tower=pt_autofix,
                )
                if prev_snap is not None and sess.revision != rev_before:
                    sess.attach_top_undo_meta(prev_snap)
                fast_mesh = self._transform_loaded_mesh_in_memory(prev_mesh, res.get("moved_objects"), bed_mm=bed_mm)
                if fast_mesh is not None:
                    fast_xml_mesh = fast_mesh
                    fast_xml_mode = True
                elif res.get("moved_objects"):
                    sess.flush_to_disk(wait=True)
                    sess.geometry_rev += 1
                    fast_xml_mode = False
                elif prev_mesh is not None:
                    fast_xml_mesh = prev_mesh
                    fast_xml_mode = True
                pref_pn = pn
            elif op == "bed_type":
                prev_snap = {"mesh": self._clone_mesh_meta_snapshot(prev_mesh), "pins": pins_before_edit, "plate_num": pn} if prev_mesh is not None else None
                rev_before = sess.revision
                res = sess.set_bed_type(body["bed_type"], defer_disk=True)
                if prev_snap is not None and sess.revision != rev_before:
                    sess.attach_top_undo_meta(prev_snap)
                if prev_mesh is not None:
                    fast_xml_mesh = self._apply_bed_type_in_memory(prev_mesh, body["bed_type"])
                    fast_xml_mode = True
                    fast_xml_all_plates = True
                for x in self.plates:
                    if x.get("file") == sess.working_path:
                        x["_bed_type"] = body["bed_type"]
                pref_pn = pn
            elif op == "prime_tower":
                prev_snap = {"mesh": self._clone_mesh_meta_snapshot(prev_mesh), "pins": pins_before_edit, "plate_num": pn} if prev_mesh is not None else None
                rev_before = sess.revision
                enabled = bool(body.get("enabled", True))
                res = sess.set_prime_tower(enabled, defer_disk=True)
                if prev_snap is not None and sess.revision != rev_before:
                    sess.attach_top_undo_meta(prev_snap)
                if prev_mesh is not None:
                    fast_xml_mesh = self._apply_prime_tower_in_memory(prev_mesh, enabled)
                    fast_xml_mode = True
                    fast_xml_all_plates = True
                pref_pn = pn
            elif op == "undo":
                xf = None
                if self.cross_file_undo and self.cross_file_undo[-1]["dst_wp"] == sess.working_path and self.cross_file_undo[-1]["dst_rev"] == sess.revision:
                    xf = self.cross_file_undo.pop()
                pin_snap = self.pin_undo_snapshots.pop((sess.working_path, sess.revision), None)
                cur_meta = {"mesh": self._clone_mesh_meta_snapshot(prev_mesh), "pins": pins_before_edit, "plate_num": pn} if prev_mesh is not None else None
                res = sess.undo(current_meta=cur_meta, defer_disk=True)
                if not res.get("ok"):
                    return res
                restored_meta = res.pop("restored_meta", None)
                if isinstance(restored_meta, dict) and restored_meta.get("pins") is not None:
                    self.state["pins"] = _copy.deepcopy(restored_meta["pins"])
                elif pin_snap is not None:
                    self.state["pins"] = pin_snap
                if res.get("kind") == "xml" and not xf and isinstance(restored_meta, dict) and restored_meta.get("mesh") is not None and int(restored_meta.get("plate_num") or pn) == pn:
                    fast_xml_mesh = restored_meta["mesh"]
                    fast_xml_mode = True
                elif res.get("kind") == "xml" and not xf:
                    # XML undo on a different plate or without cached meta: flush before full sync
                    sess.flush_to_disk(wait=True)
                if xf:
                    for ss in xf.get("src_sessions") or []:
                        ss.undo()
                        self._sync_plates_after_edit_locked(ss, preferred_plate_num=None)
                    for rrec in xf.get("restored_plates") or []:
                        if not any(x["id"] == rrec["id"] for x in self.plates):
                            restored = dict(rrec)
                            restored.update({
                                "_loaded_mesh": None,
                                "_parsed_slice": None,
                                "_lint_report": None,
                                "_layer_cache": {},
                                "_slice_3d_cache": None,
                            })
                            self.plates.append(restored)
                pref_pn = pn
            elif op == "redo":
                cur_meta = {"mesh": self._clone_mesh_meta_snapshot(prev_mesh), "pins": pins_before_edit, "plate_num": pn} if prev_mesh is not None else None
                res = sess.redo(current_meta=cur_meta, defer_disk=True)
                if not res.get("ok"):
                    return res
                restored_meta = res.pop("restored_meta", None)
                if isinstance(restored_meta, dict) and restored_meta.get("pins") is not None:
                    self.state["pins"] = _copy.deepcopy(restored_meta["pins"])
                if res.get("kind") == "xml" and isinstance(restored_meta, dict) and restored_meta.get("mesh") is not None and int(restored_meta.get("plate_num") or pn) == pn:
                    fast_xml_mesh = restored_meta["mesh"]
                    fast_xml_mode = True
                elif res.get("kind") == "xml":
                    sess.flush_to_disk(wait=True)
                pref_pn = pn
            else:
                raise ValueError("unknown plate op: %s" % op)

            # Recompute plate-id map for target sess (may differ from initial sess on cross-file merge/move)
            cur_old_map = {x["plate_num"]: x["id"] for x in self.plates if x["file"] == sess.working_path} or old_plate_id_by_pnum
            if fast_xml_mode:
                st = self._apply_fast_xml_plate_state_locked(pl, fast_xml_mesh, sess, invalidate_all_plates=fast_xml_all_plates)
            else:
                st = self._sync_plates_after_edit_locked(sess, preferred_plate_num=pref_pn, preloaded_meshes=preloaded_meshes)
            moved_objs = res.get("moved_objects") or []
            if moved_objs and op not in ("undo", "redo"):
                new_plate_id_by_pnum = {x["plate_num"]: x["id"] for x in self.plates if x["file"] == sess.working_path}
                if not fast_xml_mode:
                    self.pin_undo_snapshots[(sess.working_path, sess.revision)] = pins_before_edit
                self._transform_pins_for_moved_objects_locked(moved_objs, sess.working_path, cur_old_map, new_plate_id_by_pnum)
                st = self.snapshot_state()
            res["can_undo"] = bool(sess.undo_stack)
            res["can_redo"] = bool(sess.redo_stack)
            edited_pids = [x["id"] for x in self.plates if x["file"] == sess.working_path]
            if pl.get("id") and pl["id"] not in edited_pids:
                edited_pids.append(pl["id"])

        # Cancel any obsolete background slice jobs for edited plates (terminating stale CLI processes)
        for pid in edited_pids:
            self.orchestrator.cancel_slice(plate_id=pid)
        st = self.snapshot_state()
        res["state"] = st
        res["violations"] = self.get_plate_violations(st.get("active_plate_id"))
        self.broadcast("loaded", st)
        self._schedule_save_session(immediate=(op not in ("transform", "visibility", "bed_type", "prime_tower")))
        return res

    def get_plate_violations(self, plate_id=None):
        with self.lock:
            pl = self._active_plate_record_locked(plate_id)
            if not pl:
                return []
            mesh = pl.get("_loaded_mesh") or self.print_loaded_mesh
            parts = (mesh or {}).get("parts") or []
            pr = self.printer_mgr.get(self.orchestrator.selected_printer_id)
            bed_mm = tuple(pr.get("bed_mm") or layout.DEFAULT_BED_MM)
            excl_mm = tuple(pr.get("exclude_mm") or layout.DEFAULT_EXCLUDE_MM)
            pt_info = self._prime_tower_for_plate_locked(pl, mesh, bed_mm=bed_mm)
            return layout.detect_plate_violations(
                parts,
                bed_mm=bed_mm,
                exclude_mm=excl_mm,
                prime_tower=pt_info,
            )

    def _resolve_profile_paths_for_mapping(self, mapping, printer_id):
        """Resolve ordered filament JSON paths for CLI --load-filaments from active mapping + overrides."""
        if not mapping:
            return []
        profiles = filaments.load_bambu_profiles()
        by_id = {p["id"]: p for p in profiles}
        by_name = {p["name"]: p for p in profiles}
        overrides = filaments.load_ams_overrides().get(str(printer_id)) or {}
        out_dir = os.path.join(tempfile.gettempdir(), "bam-agent-resolved-filaments")
        os.makedirs(out_dir, exist_ok=True)
        paths = []
        any_custom = False
        unresolved = []
        for idx, m in enumerate(mapping):
            slot = str(m.get("slot") or "").upper()
            ov = overrides.get(slot) or {}
            pid = m.get("profile_id") or ov.get("profile_id")
            pnm = m.get("profile_name") or ov.get("profile_name")
            if pid or pnm or m.get("requires_reslice"):
                any_custom = True
            prof = by_id.get(pid) or by_name.get(pnm)
            if not prof and m.get("expected_material"):
                mat_cands = [p for p in profiles if p["material"].upper().startswith(str(m["expected_material"]).upper())]
                if mat_cands:
                    prof = mat_cands[0]
            if prof:
                out_fp = os.path.join(out_dir, "fil_%s_%d.json" % (prof["id"][:32], idx))
                filaments.write_resolved_filament_json(prof, out_fp)
                paths.append(out_fp)
            else:
                unresolved.append(slot or ("slot_%d" % (idx + 1)))
        if any_custom and unresolved:
            raise ValueError("could not resolve filament profile for slot(s): %s" % ", ".join(unresolved))
        return paths if any_custom else []

    def _snapshot_source_for_slice_locked(self, src_path, print_sig):
        """Snapshot mutable working.3mf to a content-keyed immutable path so edits never race CLI slicing.

        Uses zero-copy hardlink (`os.link`) when on the same filesystem (~0.05ms vs copying 56 MB under self.lock;
        safe because working.3mf is always replaced atomically via os.replace), falling back to shutil.copy2.
        """
        snap_dir = os.path.join(tempfile.gettempdir(), "bam-agent-slices", "src_snaps")
        os.makedirs(snap_dir, exist_ok=True)
        digest = hashlib.sha256(("%s|%s" % (os.path.abspath(src_path), print_sig or "")).encode("utf-8")).hexdigest()[:24]
        snap_path = os.path.join(snap_dir, "snap_%s.3mf" % digest)
        if not os.path.isfile(snap_path):
            tmp_snap = snap_path + "." + uuid.uuid4().hex[:6] + ".tmp"
            try:
                os.link(src_path, tmp_snap)
            except OSError:
                shutil.copy2(src_path, tmp_snap)
            os.replace(tmp_snap, snap_path)
        return snap_path

    def _execute_slice_request(self, slice_req, progress_cb):
        """Run headless BambuStudio CLI slice in an isolated per-run dir + publish ONLY if slice_key still matches."""
        src = slice_req.get("source_3mf")
        live_src = slice_req.get("live_source_3mf") or src
        plate_num = int(slice_req.get("plate_num") or 1)
        req_key = slice_req.get("slice_key")
        req_sig = slice_req.get("print_sig")
        if not src or not os.path.isfile(src):
            raise ValueError("no source .3mf available to slice")

        # Check persistent disk slice cache first so unchanged plates survive server restarts without re-slicing!
        disk_hit = self._lookup_disk_slice_cache(req_key)
        if disk_hit:
            out_path, cached_meta = disk_hit
            cli_res = dict(cached_meta.get("cli") or {}, file=out_path)
            if progress_cb:
                progress_cb(75, "Loading cached slice")
        else:
            # Unique per-run directory prevents parallel CLI runs from colliding on result.json!
            run_dir = os.path.join(tempfile.gettempdir(), "bam-agent-slices", "run_%s" % uuid.uuid4().hex[:10])
            os.makedirs(run_dir, exist_ok=True)
            out_path = os.path.join(run_dir, "plate_%d.gcode.3mf" % plate_num)
            want_bed = slice_req.get("bed_type") or "Textured PEI Plate"

            try:
                cli_res = gui_slicer.slice_file(
                    src,
                    plate=plate_num,
                    out_path=out_path,
                    timelapse=bool(slice_req.get("timelapse", False)),
                    min_save=True,
                    skip_objects=slice_req.get("skip_objects") or None,
                    load_filaments=slice_req.get("resolved_filament_profiles") or None,
                    progress_cb=progress_cb,
                    cancel_event=slice_req.get("cancel_event"),
                    expected_bed_type=want_bed,
                )
            except gui_slicer.SlicerError as exc:
                conflict = getattr(exc, "conflict", None)
                if isinstance(conflict, dict):
                    with self.lock:
                        pl_c = next((x for x in self.plates if x["file"] == live_src and x["plate_num"] == plate_num), None)
                        mesh_c = pl_c.get("_loaded_mesh") if pl_c else None
                        pr_c = self.printer_mgr.get(self.orchestrator.selected_printer_id)
                        bed_c = tuple(pr_c.get("bed_mm") or layout.DEFAULT_BED_MM)
                        pt_c = self._prime_tower_for_plate_locked(pl_c, mesh_c, bed_mm=bed_c) if pl_c else None
                    c_parts = (mesh_c or {}).get("parts") or []
                    pname = str(conflict.get("part_name") or "").strip()
                    hit = next(
                        (p for p in c_parts if str(p.get("name") or "").strip().lower() == pname.lower()),
                        None,
                    ) or next(
                        (p for p in c_parts if pname and pname.lower() in str(p.get("name") or "").lower()),
                        None,
                    )
                    pbb = hit.get("bbox") if hit else None
                    clip_bb = pbb
                    if conflict.get("kind") == "prime_tower_collision" and isinstance(pt_c, dict) and pt_c.get("brim_rect_mm"):
                        r = pt_c["brim_rect_mm"]
                        ph = float(pt_c.get("height_mm") or 10.0)
                        if pbb and len(pbb) >= 6:
                            ix0, iy0 = max(pbb[0], r[0]), max(pbb[1], r[1])
                            ix1, iy1 = min(pbb[3], r[2]), min(pbb[4], r[3])
                            if ix1 > ix0 + 0.1 and iy1 > iy0 + 0.1:
                                clip_bb = [round(ix0, 2), round(iy0, 2), round(pbb[2], 2),
                                           round(ix1, 2), round(iy1, 2), round(max(pbb[2] + 2.0, min(pbb[5], ph)), 2)]
                        else:
                            clip_bb = [r[0], r[1], 0.0, r[2], r[3], ph]
                    exc.violation = {
                        "id": "viol_cli_%s_%s" % (conflict.get("kind") or "conflict", (hit or {}).get("id") or pname or "part"),
                        "severity": "error",
                        "blocking": True,
                        "kind": conflict.get("kind") or "part_collision",
                        "autofix_kind": "move_inside",
                        "part_id": (hit or {}).get("id"),
                        "object_id": (hit or {}).get("object_id"),
                        "part_name": (hit or {}).get("name") or pname or "Part",
                        "title": conflict.get("title") or ("%s · Slicer conflict" % (pname or "Part")),
                        "detail": conflict.get("detail") or "G-code path conflict",
                        "clip_bbox": clip_bb,
                        "part_bbox": pbb,
                    }
                raise
            gui_slicer.verify_sliced_bed_type(out_path, want_bed, plate_num=plate_num)
            saved_g = self._save_disk_slice_cache(req_key, out_path, cli_res, plate_num)
            if saved_g:
                out_path = saved_g
                cli_res = dict(cli_res, file=saved_g)

        # Parse resulting G-code & compute Slice Breakdown right away; run heavy gc_lint in background!
        parsed = gc_parser.parse(out_path, plate=plate_num)
        seg_est = sum(len(ld.get("segs") or ()) for ld in (parsed.get("layers") or {}).values())
        defer_lint = seg_est > 250_000
        if defer_lint:
            lint_rep = {"status": "processing", "findings": [], "counts": {}, "summary": {}}
        else:
            lint_rep = gc_lint.lint(parsed)
            if isinstance(lint_rep, dict):
                lint_rep = dict(lint_rep)
                lint_rep["status"] = "ready"
        with self.lock:
            pl = next((x for x in self.plates if x["file"] == live_src and x["plate_num"] == plate_num), None)
            mesh = pl.get("_loaded_mesh") if pl else None
            pr = self.printer_mgr.get(self.orchestrator.selected_printer_id)
            bed_mm = tuple(pr.get("bed_mm") or layout.DEFAULT_BED_MM)
            excl_mm = tuple(pr.get("exclude_mm") or layout.DEFAULT_EXCLUDE_MM)
        # Never borrow an unrelated currently-selected plate's mesh if pl wasn't loaded; read from pinned snapshot!
        if mesh is None:
            try:
                mesh = assembly.load(src, plate_num=plate_num)
            except Exception:
                mesh = None
        plate_parts = (mesh or {}).get("parts") or []

        summary = slice_summary.summarize_slice(
            parsed, result_json=cli_res, plate_parts=plate_parts,
            source_path=out_path, plate_num=plate_num,
            bed_mm=bed_mm, exclude_mm=excl_mm, lint_report=lint_rep,
        )
        summary["lint_status"] = lint_rep.get("status", "ready")

        # Publish to active plate/workspace ONLY if geometry sig AND active slice_key still match (§5.3 / §6)!
        result_pkg = {"file": out_path, "cli": cli_res, "summary": summary, "_parsed": parsed, "_lint": lint_rep}
        published = self._publish_slice_result_if_current(
            live_src, plate_num, req_sig, req_key, result_pkg, plate_id=slice_req.get("plate_id")
        )
        if published:
            snap = self.snapshot_state()
            evt = "loaded" if (pl is not None and snap.get("active_plate_id") == pl["id"]) else "state"
            self.broadcast(evt, snap)
            if defer_lint and pl is not None:
                self._schedule_background_lint(
                    pl, parsed,
                    summary_ctx={
                        "cli_res": cli_res,
                        "plate_parts": plate_parts,
                        "out_path": out_path,
                        "bed_mm": bed_mm,
                        "exclude_mm": excl_mm,
                    },
                )
        return result_pkg

    def _publish_slice_result_if_current(self, live_src, plate_num, req_sig, req_key, result_pkg, plate_id=None):
        """Attach parsed slice + summary to active plate ONLY if geometry sig and slice_key still match."""
        parsed = result_pkg.get("_parsed")
        lint_rep = result_pkg.get("_lint")
        summary = result_pkg.get("summary")
        if not parsed or not summary:
            return False
        with self.lock:
            with self.orchestrator.lock:
                cur_sig = self._slice_source_sig_locked(live_src)
                pl = (
                    next((x for x in self.plates if x["id"] == plate_id), None)
                    if plate_id else None
                ) or next((x for x in self.plates if x["file"] == live_src and x["plate_num"] == plate_num), None)
                scope_key = (pl["id"] if pl is not None else plate_id) or plate_num
                still_current = (
                    (not req_sig or cur_sig == req_sig)
                    and self.orchestrator.is_active_slice_key(scope_key, req_key, fallback_scope=plate_num)
                )
                if not still_current:
                    return False
                self.slice_summaries[(live_src, plate_num)] = summary
                if pl is not None:
                    was_unsliced = not bool(pl.get("has_gcode"))
                    pl["_parsed_slice"] = parsed
                    pl["_lint_report"] = lint_rep
                    pl["_cached_gcode_path"] = result_pkg.get("file") or pl.get("_cached_gcode_path")
                    pl["_cached_cli_res"] = result_pkg.get("cli") or pl.get("_cached_cli_res")
                    pl["_layer_cache"] = {}
                    pl["_slice_3d_cache"] = None
                    pl["has_gcode"] = True
                    pl["slice_version"] = int(pl.get("slice_version") or 0) + 1
                    pl["prediction_s"] = summary["time_s"]
                    pl["weight_g"] = summary["total_g"]
                    lnums = (parsed.get("layer_nums") or []) if isinstance(parsed, dict) else []
                    top_layer = lnums[-1] if lnums else 1
                    if isinstance(pl.get("view_state"), dict):
                        if was_unsliced or pl["view_state"].get("layer") not in lnums:
                            pl["view_state"]["layer"] = top_layer
                            pl["view_state"]["seg_in_layer"] = None
                    self.state["plates"] = self._public_plates()
                    self._bump_state_rev_locked()
                    if self.state.get("active_plate_id") == pl["id"]:
                        self.parsed_slice = parsed
                        self.lint_report = lint_rep
                        self.layer_cache = {}
                        self._slice_3d_cache = None
                        self.state["has_slice"] = True
                        self.state["slice_version"] = pl["slice_version"]
                        if was_unsliced or self.state.get("layer") not in lnums:
                            self.state["layer"] = top_layer
                            self.state["seg_in_layer"] = None
                        if isinstance(parsed, dict) and parsed.get("bbox"):
                            self.state["viewport_2d"] = {"bbox": [round(v, 2) for v in parsed["bbox"]]}
                        self._capture_active_plate_view_locked()
            return True

    @staticmethod
    def _extract_mesh_model_filaments(mesh, parts):
        """Extract all active 1-based model filaments from plate parts, including multi-color vertex-painted extruders."""
        m = mesh or {}
        fil_cols = list(m.get("filament_colours") or ())
        fil_types = list(m.get("filament_types") or ())
        fil_ids = list(m.get("filament_settings_id") or ())

        def _norm_hex(v):
            s = str(v or "").strip().upper()
            if not s:
                return ""
            if not s.startswith("#"):
                s = "#" + s
            return s[:7] if len(s) >= 7 else s

        norm_fil_cols = [_norm_hex(c) for c in fil_cols]
        seen_ext = {}

        def _add_ext(ext_num, fallback_part, fallback_hex=None):
            ext = max(1, int(ext_num or 1))
            if ext in seen_ext:
                return
            idx = ext - 1
            hx = (norm_fil_cols[idx] if idx < len(norm_fil_cols) and norm_fil_cols[idx] else "") or _norm_hex(fallback_hex) or _norm_hex(fallback_part.get("color_hex")) or "#888888"
            mat = (str(fil_types[idx]).strip() if idx < len(fil_types) and fil_types[idx] else "") or str(fallback_part.get("material") or "PLA")
            nm = (str(fil_ids[idx]).strip() if idx < len(fil_ids) and fil_ids[idx] else "") or str(fallback_part.get("filament") or mat or ("Color %d" % ext))
            seen_ext[ext] = {
                "slot_key": "fil_%d" % ext,
                "filament_id": ext,
                "extruder": ext,
                "model_idx": idx,
                "name": nm,
                "material": mat,
                "hex": hx,
                "total_g": 0.0,
            }

        for p in (parts or ()):
            if p.get("hidden") or p.get("parked"):
                continue
            base_ext = int(p.get("extruder") or 1)
            paint_exts = p.get("paint_extruders")
            if isinstance(paint_exts, (list, tuple)) and paint_exts:
                for pe in paint_exts:
                    _add_ext(pe, p)
                continue
            _add_ext(base_ext, p)
            paint_cols = p.get("paint_colors")
            if isinstance(paint_cols, (list, tuple)) and len(paint_cols) > 1:
                for pc in paint_cols:
                    nh = _norm_hex(pc)
                    if not nh:
                        continue
                    # Match painted hex to its 1-based project filament slot (skip already-added base slot if same color)
                    matched_idx = None
                    for ci, fc in enumerate(norm_fil_cols, 1):
                        if fc == nh and ci not in seen_ext:
                            matched_idx = ci
                            break
                    if matched_idx is not None:
                        _add_ext(matched_idx, p, fallback_hex=nh)
                    elif not any(v["hex"] == nh for v in seen_ext.values()):
                        next_ext = max(seen_ext.keys(), default=0) + 1
                        _add_ext(next_ext, p, fallback_hex=nh)

        return [seen_ext[k] for k in sorted(seen_ext.keys())]

    def _derive_canonical_mapping(self, pl, parts, printer_id, status=None, mesh=None):
        """Derive the exact same AMS auto-matched mapping as Print Drawer (non-blocking cached status)."""
        if status is None:
            pr = self.printer_mgr.get(printer_id)
            status = self.printer_mgr.get_status_cached(pr)
        with self.lock:
            picks = dict(self._manual_ams_picks.get(pl["id"] if pl else "") or {})
            if mesh is None and pl is not None:
                mesh = pl.get("_loaded_mesh") or (self.print_loaded_mesh if self.state.get("active_plate_id") == pl.get("id") else None)
        model_fils = self._extract_mesh_model_filaments(mesh, parts)
        matched = filaments.auto_match_filaments(model_fils, status.get("trays") or [], manual_picks=picks)
        ams_off = bool(status.get("connected") and not status.get("ams_online"))
        out = []
        for m in matched:
            tray = m.get("tray") or {}
            out.append({
                "slot_key": m["slot_key"],
                "filament_id": m["filament_id"],
                "model_idx": m["model_idx"],
                "slot": "EXT" if ams_off else (m.get("slot") or "EXT"),
                "expected_material": tray.get("material") or m.get("model_material") or "PLA",
                "expected_hex": tray.get("color_hex") or m.get("model_hex") or "#888888",
                "profile_id": tray.get("profile_id"),
                "profile_name": tray.get("profile_name"),
                "requires_reslice": bool(m.get("material_mismatch_warn")),
            })
        return out

    def start_background_slice(self, body):
        with self.lock:
            pl0 = self._active_plate_record_locked(body.get("plate_id"))
            if not pl0:
                raise ValueError("no active plate to slice")
            sess0 = self._session_for_file_locked(pl0["file"])
        if sess0 and sess0.is_dirty():
            sess0.flush_to_disk(wait=True)
        with self.lock:
            pl = self._active_plate_record_locked(body.get("plate_id"))
            if not pl:
                raise ValueError("no active plate to slice")
            f = pl["file"]
            pn = pl["plate_num"]
            pl_id = pl["id"]
            raw_nm = str(pl.get("name") or "").strip()
            pl_label = f"Plate {pn}" + (f" · {raw_nm}" if raw_nm and not raw_nm.lower().startswith("plate ") else "")
            src_key = self.plate_source_map.get(f, f)
            sess = self.plate_sessions.get(src_key)
            skip_objs = sess.get_skip_object_ids(pn) if sess else []
            bed_type = sess.get_bed_type() if sess else ((pl.get("_loaded_mesh") or {}).get("bed_type") or "Textured PEI Plate")
            print_sig = self._slice_source_sig_locked(f)
            snap_src = self._snapshot_source_for_slice_locked(f, print_sig)
            printer_id = body.get("printer_id") or self.orchestrator.selected_printer_id
            timelapse = bool(body.get("timelapse", False))
            mesh = pl.get("_loaded_mesh") or (self.print_loaded_mesh if self.state.get("active_plate_id") == pl_id else None)
            parts = (mesh or {}).get("parts") or []
            client_mapping = body.get("mapping") or []
        mapping = client_mapping if client_mapping else self._derive_canonical_mapping(pl, parts, printer_id, mesh=mesh)
        prof_paths = self._resolve_profile_paths_for_mapping(mapping, printer_id)
        skey = print_pipeline.build_slice_key(print_sig, pn, bed_type, timelapse, skip_objs, prof_paths)
        req = {
            "plate_id": pl_id,
            "plate_label": pl_label,
            "slice_key": skey,
            "print_sig": print_sig,
            "plate_num": pn,
            "bed_type": bed_type,
            "timelapse": timelapse,
            "skip_objects": skip_objs,
            "resolved_filament_profiles": prof_paths,
            "source_3mf": snap_src,
            "live_source_3mf": f,
            "timeout_s": 180.0,
        }
        res = self.orchestrator.start_slice(
            req,
            priority=bool(body.get("priority", False)),
            preempt=bool(body.get("preempt", False)),
        )
        if res.get("state") == "done" and res.get("cached"):
            cached_pkg = self.orchestrator.get_cached_slice(skey)
            if cached_pkg:
                if self._publish_slice_result_if_current(f, pn, print_sig, skey, cached_pkg, plate_id=pl_id):
                    self.broadcast("loaded", self.snapshot_state())
        return res

    def get_print_context(self, plate_id=None, printer_id=None, manual_picks=None, fresh=False):
        """Return complete bootstrap payload for the Unified Print Drawer (non-blocking unless fresh=True)."""
        pr = self.printer_mgr.get(printer_id or self.orchestrator.selected_printer_id)
        status = self.printer_mgr.get_status(pr, include_plug=True) if fresh else self.printer_mgr.get_status_cached(pr)
        with self.lock:
            pl = self._active_plate_record_locked(plate_id)
            f = pl["file"] if pl else None
            pn = pl["plate_num"] if pl else 1
            src_key = self.plate_source_map.get(f, f) if f else None
            sess = self.plate_sessions.get(src_key) if src_key else None
            mesh = (pl.get("_loaded_mesh") if pl else None) or self.print_loaded_mesh
            parts = (mesh or {}).get("parts") or []
            bed_type = sess.get_bed_type() if sess else ((mesh or {}).get("bed_type") or "Textured PEI Plate")
            cached_sum = self.slice_summaries.get((f, pn)) if f else None
            parsed = (pl.get("_parsed_slice") if pl else None) or self.parsed_slice
            lint_rep = (pl.get("_lint_report") if pl else None) or self.lint_report
            cached_gcode = pl.get("_cached_gcode_path") if pl else None
            cached_cli = pl.get("_cached_cli_res") if pl else None
            can_undo = bool(sess and sess.undo_stack)
            can_redo = bool(sess and sess.redo_stack)
            picks = manual_picks if manual_picks is not None else (self._manual_ams_picks.get(pl["id"] if pl else "") or {})

        bed_mm = tuple(pr.get("bed_mm") or layout.DEFAULT_BED_MM)
        excl_mm = tuple(pr.get("exclude_mm") or layout.DEFAULT_EXCLUDE_MM)
        with self.lock:
            pt_info = self._prime_tower_for_plate_locked(pl, mesh, bed_mm=bed_mm)
        viols = layout.detect_plate_violations(parts, bed_mm=bed_mm, exclude_mm=excl_mm, prime_tower=pt_info)

        if cached_sum is None and parsed is not None:
            # Compute small slice summaries inline; run giant (>250k seg) summaries asynchronously so the drawer stays instant.
            seg_est = sum(len(ld.get("segs") or ()) for ld in (parsed.get("layers") or {}).values())
            if seg_est <= 250_000:
                cached_sum = slice_summary.summarize_slice(
                    parsed, result_json=cached_cli, plate_parts=parts, source_path=cached_gcode or f, plate_num=pn,
                    bed_mm=bed_mm, exclude_mm=excl_mm, lint_report=lint_rep,
                )
                if f:
                    with self.lock:
                        self.slice_summaries[(f, pn)] = cached_sum
            elif f:
                sum_key = (f, pn)
                if not hasattr(self, "_summarizing_keys"):
                    self._summarizing_keys = set()
                should_spawn = False
                with self.lock:
                    if sum_key not in self._summarizing_keys:
                        self._summarizing_keys.add(sum_key)
                        should_spawn = True
                if should_spawn:
                    def _bg_summarize(p_obj=parsed, cli_obj=cached_cli, pts=parts, sp=cached_gcode or f, pnum=pn, fp=f, bm=bed_mm, em=excl_mm, lr=lint_rep, sk=sum_key):
                        try:
                            s_out = slice_summary.summarize_slice(
                                p_obj, result_json=cli_obj, plate_parts=pts, source_path=sp, plate_num=pnum,
                                bed_mm=bm, exclude_mm=em, lint_report=lr,
                            )
                            with self.lock:
                                self.slice_summaries[(fp, pnum)] = s_out
                        except Exception:
                            pass
                        finally:
                            with self.lock:
                                self._summarizing_keys.discard(sk)
                    threading.Thread(target=_bg_summarize, daemon=True).start()

        has_embedded_est = bool(pl and (pl.get("has_gcode") or pl.get("prediction_s") is not None))
        pre_est = (
            {"estimated": False, "time_s": cached_sum.get("time_s"), "total_g": cached_sum.get("total_g"), "swaps": cached_sum.get("swaps")}
            if cached_sum is not None
            else (slice_summary.pre_slice_estimate(f, pn) if (f and has_embedded_est) else {"estimated": True, "time_s": None, "total_g": None, "swaps": None})
        )

        # Derive model filaments from slice summary, fast G-code header (so large slices never
        # briefly hide support-interface filaments while _bg_summarize runs), or loaded plate mesh
        # (including multi-color vertex-painted extruders!).
        if cached_sum and cached_sum.get("by_filament"):
            model_fils = cached_sum["by_filament"]
        else:
            fast_fils = slice_summary.fast_slice_filaments(
                parsed, result_json=cached_cli, source_path=cached_gcode or f, plate_num=pn
            ) if parsed is not None else []
            if fast_fils:
                model_fils = fast_fils
            else:
                model_fils = self._extract_mesh_model_filaments(mesh, parts)

        mappings = filaments.auto_match_filaments(model_fils, status["trays"], manual_picks=picks)
        mats = [m["model_material"] for m in mappings]
        preheat_def = print_pipeline.default_preheat_for_materials(mats)

        sq = self.orchestrator.get_slice_queue_state()
        pl_id = pl["id"] if pl else None
        return {
            "ok": True,
            "plate": {
                "id": pl_id,
                "plate_num": pn,
                "name": pl["name"] if pl else "Plate 1",
                "has_gcode": bool(pl.get("has_gcode")) if pl else False,
                "part_count": len([p for p in parts if not p.get("hidden") and not p.get("parked")]),
            },
            "printer": next((x for x in self.printer_mgr.list_public() if x["id"] == pr["id"]), None),
            "printers": self.printer_mgr.list_public(),
            "status": status,
            "owned_wake": pr["id"] in self.orchestrator.owned_wake_printers,
            "boot": self.orchestrator.get_boot_progress(pr["id"], status),
            "timeouts": {
                "boot_s": self.orchestrator.boot_timeout_s,
                "slice_s": 180.0,
                "verify_ams_s": 20.0,
                "send_s": 60.0,
            },
            "bed_type": bed_type,
            "bed_types": [dict(v, key=k) for k, v in plate_ops.BED_TYPES.items()],
            "prime_tower": pt_info,
            "video": self.video_mgr.get_status(pr["id"]),
            "auto_power": self.auto_power.get_state(pr["id"]),
            "slice_summary": cached_sum,
            "summary_pending": bool(cached_sum is None and parsed is not None),
            "lint_status": (lint_rep or {}).get("status", "ready") if parsed is not None else None,
            "slice_job": sq["by_plate"].get(pl_id) if pl_id else None,
            "slice_queue": sq,
            "pre_slice": pre_est,
            "violations": viols,
            "mappings": mappings,
            "preheat_default": preheat_def,
            "job": self.orchestrator.reconcile_job_with_status(pr["id"], status),
            "can_undo": can_undo,
            "can_redo": can_redo,
        }

    def _resolve_active_print_source(self, pr, status, job):
        """Locate both gcode_path (for 3D Sliced) and mesh_path (for 3D Model) for the printer's current print.

        Order:
        1. Best-scoring workspace plate matching subtask_name / job detail (preferring plates with cached gcode)
        2. Active print_pipeline job's sliced_file (exact file sent from BamStudio)
        3. Gateway archive source download (for prints started outside BamStudio)
        4. Fallback to active workspace plate when idle
        """
        def _norm(s):
            t = re.sub(r"\bplate[\s_-]*\d+\b", "", str(s or ""), flags=re.I)
            t = re.sub(r"\.gcode(\.3mf)?$|\.3mf$", "", t, flags=re.I)
            return "".join(ch for ch in t.lower() if ch.isalnum())

        subtask = str((status or {}).get("subtask_name") or (job or {}).get("detail") or "").strip()
        sub_norm = _norm(subtask)

        with self.lock:
            plates_snap = list(self.plates)
            active_pl_id = self.state.get("active_plate_id")

        # 1. Score workspace plates by longest non-generic name match + gcode presence
        best_pl = None
        best_score = 0
        if sub_norm:
            for pl in plates_snap:
                pnm = _norm(pl.get("name"))
                fstem = _norm(os.path.basename(pl.get("file") or ""))
                score = 0
                if pnm and len(pnm) >= 3 and (pnm in sub_norm or sub_norm in pnm):
                    score = max(score, len(pnm) * 10)
                if fstem and len(fstem) >= 3 and (fstem in sub_norm or sub_norm in fstem):
                    score = max(score, len(fstem) * 8)
                if score > 0:
                    if pl.get("_cached_gcode_path") and os.path.isfile(pl["_cached_gcode_path"]):
                        score += 50
                    elif pl.get("has_gcode"):
                        score += 30
                    if score > best_score:
                        best_score = score
                        best_pl = pl

        if best_pl is not None:
            pn = int(best_pl.get("plate_num") or 1)
            f_path = best_pl.get("file")
            g_cand = best_pl.get("_cached_gcode_path")
            if not (g_cand and os.path.isfile(g_cand)):
                g_cand = f_path if (f_path and os.path.isfile(f_path) and _detect_capabilities(f_path)[0]) else None
            m_cand = f_path if (f_path and os.path.isfile(f_path) and _detect_capabilities(f_path)[1]) else None
            return {
                "gcode_path": g_cand,
                "mesh_path": m_cand,
                "plate_num": pn,
                "name": subtask or best_pl.get("name") or ("Plate %d" % pn),
                "source": "workspace",
                "plate_id": best_pl.get("id"),
            }

        # 2. Gateway archive source (prints started outside BamStudio)
        aid = (status or {}).get("current_archive_id")
        if aid is not None:
            cache_dir = os.path.expanduser("~/.bam-agent/active_print_cache")
            arch_path = self.printer_mgr.fetch_archive_source(pr, aid, cache_dir)
            if arch_path and os.path.isfile(arch_path):
                try:
                    threemf.validate_3mf_zip(arch_path, allow_gcode_only=True)
                except (threemf.Unsafe3MFError, zipfile.BadZipFile, OSError) as exc:
                    sys.stderr.write("[server] rejected unsafe archive %r: %s\n" % (aid, exc))
                    try:
                        os.remove(arch_path)
                    except OSError:
                        pass
                    arch_path = None
            if arch_path and os.path.isfile(arch_path):
                hg, hm = _detect_capabilities(arch_path)
                arch_plate_num = 1
                if hg:
                    try:
                        sp_map = gui_slicer.sliced_plates(arch_path)
                        if sp_map and 1 not in sp_map:
                            arch_plate_num = sorted(sp_map)[0]
                    except Exception:
                        pass
                return {
                    "gcode_path": arch_path if hg else None,
                    "mesh_path": arch_path if hm else None,
                    "plate_num": arch_plate_num,
                    "name": subtask or ("Archive %s" % aid),
                    "source": "archive",
                    "plate_id": None,
                }

        # 3. Fallback to active workspace plate (idle preview or unmatched name)
        act_pl = next((x for x in plates_snap if x["id"] == active_pl_id), None) if active_pl_id else (plates_snap[0] if plates_snap else None)
        if act_pl:
            pn = int(act_pl.get("plate_num") or 1)
            f_path = act_pl.get("file")
            g_cand = act_pl.get("_cached_gcode_path")
            if not (g_cand and os.path.isfile(g_cand)):
                g_cand = f_path if (f_path and os.path.isfile(f_path) and _detect_capabilities(f_path)[0]) else None
            m_cand = f_path if (f_path and os.path.isfile(f_path) and _detect_capabilities(f_path)[1]) else None
            return {
                "gcode_path": g_cand,
                "mesh_path": m_cand,
                "plate_num": pn,
                "name": subtask or act_pl.get("name") or ("Plate %d" % pn),
                "source": "active_plate",
                "plate_id": act_pl.get("id"),
            }
        return None

    def get_active_print_3d(self, printer_id, kind="slice3d", part_id=None):
        """Load & cache 3D slice binary or 3D mesh for the printer's active print without altering workspace state."""
        pr = self.printer_mgr.get(printer_id)
        status = self.printer_mgr.get_status(pr, include_plug=False)
        job = self.orchestrator.reconcile_job_with_status(pr["id"], status)
        src = self._resolve_active_print_source(pr, status, job)
        if not src:
            return None
        g_path = src.get("gcode_path")
        m_path = src.get("mesh_path")
        pn = int(src.get("plate_num") or 1)

        # Fast-path: if it matches the currently active workspace plate, reuse live workspace cache directly!
        with self.lock:
            act_pl_id = self.state.get("active_plate_id")
            act_pl = next((x for x in self.plates if x["id"] == act_pl_id), None) if act_pl_id else None
        if act_pl and src.get("plate_id") == act_pl_id:
            if kind == "slice3d":
                cached = self.slice_3d_payload(plate_id=act_pl_id)
                if cached is not None:
                    return cached
            if kind == "mesh_meta" and self.print_loaded_mesh:
                return self._format_mesh_meta(self.print_loaded_mesh)
            if kind == "mesh_part" and self.print_loaded_mesh and not self.print_loaded_mesh.get("_buffers_stale") and part_id:
                return (self.print_loaded_mesh.get("buffers") or {}).get(part_id)

        sig = "%s|%s" % (self._file_sig(g_path or ""), self._file_sig(m_path or ""))
        ck = (sig, pn)
        with self._active_3d_lock:
            entry = self._active_3d_cache.get(ck)
            if entry is None:
                entry = {}
                if len(self._active_3d_cache) >= 4:
                    self._active_3d_cache.clear()
                self._active_3d_cache[ck] = entry

        if kind in ("mesh_meta", "mesh_part"):
            if "mesh" not in entry:
                loaded = None
                if m_path and os.path.isfile(m_path):
                    try:
                        loaded = assembly.load(m_path, plate_num=pn)
                    except Exception:
                        loaded = None
                with self._active_3d_lock:
                    entry["mesh"] = loaded
                    entry["mesh_meta"] = self._format_mesh_meta(loaded) if loaded else None
            if kind == "mesh_meta":
                return entry.get("mesh_meta")
            m = entry.get("mesh")
            return ((m.get("buffers") or {}).get(part_id)) if (m and part_id) else None

        if kind == "slice3d":
            if "slice3d" not in entry:
                blob = None
                if g_path and os.path.isfile(g_path):
                    try:
                        parsed = gc_parser.parse(g_path, plate=pn)
                        if parsed and parsed.get("layer_nums"):
                            mesh_bbox = None
                            if "mesh" not in entry and m_path and os.path.isfile(m_path):
                                try:
                                    loaded = assembly.load(m_path, plate_num=pn)
                                    with self._active_3d_lock:
                                        entry["mesh"] = loaded
                                        entry["mesh_meta"] = self._format_mesh_meta(loaded) if loaded else None
                                except Exception:
                                    pass
                            m = entry.get("mesh")
                            if m and m.get("bbox"):
                                mesh_bbox = list(m["bbox"])
                            blob = self._pack_slice_3d_for_parsed(parsed, mesh_bbox=mesh_bbox)
                    except Exception:
                        blob = None
                with self._active_3d_lock:
                    entry["slice3d"] = blob
            return entry.get("slice3d")
        return None

    def _pack_slice_3d_for_parsed(self, p, mesh_bbox=None):
        """Pack an arbitrary parsed G-code dict into the standard s3d_v5_i16 binary payload for the Dashboard 3D view."""
        gfile = p.get("file") or ""
        blob, _ranges, _simplified = slice_stream.pack_slice_3d(
            p,
            mesh_bbox=mesh_bbox,
            include_seams=False,
            cache_dir=self._slice_disk_cache_dir(),
            file_sig=self._file_sig(gfile),
            save_disk_cache=False,
        )
        return blob

    def get_printer_dashboard(self, printer_id=None):
        pr = self.printer_mgr.get(printer_id or self.orchestrator.selected_printer_id)
        pid = pr["id"]
        status = self.printer_mgr.get_status(pr, include_plug=True)
        job = self.orchestrator.reconcile_job_with_status(pid, status)
        src = self._resolve_active_print_source(pr, status, job)
        active_3d = {"available": False}
        if src and (src.get("gcode_path") or src.get("mesh_path")):
            has_gc = bool(src.get("gcode_path") and os.path.isfile(src["gcode_path"]))
            has_m = bool(src.get("mesh_path") and os.path.isfile(src["mesh_path"]))
            sig = "%s|%s" % (self._file_sig(src.get("gcode_path") or ""), self._file_sig(src.get("mesh_path") or ""))
            enc_pid = urllib.parse.quote(pid, safe="")
            gcode_bed_type = None
            gcode_bed_temp = None
            if has_gc:
                try:
                    gcode_bed_type, gcode_bed_temp = _read_gcode_bed_type(src["gcode_path"], src["plate_num"])
                except Exception:
                    gcode_bed_type, gcode_bed_temp = None, None
            bed_info = plate_ops.BED_TYPES.get(gcode_bed_type) if gcode_bed_type else None
            bed_label = (bed_info or {}).get("label") or gcode_bed_type
            live_bed_target = (status.get("temperatures") or {}).get("bed_target")
            temp_mismatch = bool(
                gcode_bed_temp and live_bed_target and float(live_bed_target) > 0
                and abs(float(live_bed_target) - float(gcode_bed_temp)) > 5.0
            )
            active_3d = {
                "available": bool(has_gc or has_m),
                "has_gcode": has_gc,
                "has_mesh": has_m,
                "source": src["source"],
                "name": src["name"],
                "plate_num": src["plate_num"],
                "plate_id": src.get("plate_id"),
                "bed_type": gcode_bed_type,
                "bed_label": bed_label,
                "gcode_bed_temp_c": gcode_bed_temp,
                "live_bed_target_c": live_bed_target,
                "bed_temp_mismatch": temp_mismatch,
                "sig": f"{sig}:p{src['plate_num']}",
                "slice_url": f"/api/printers/{enc_pid}/active-slice3d?sig={urllib.parse.quote(sig, safe='')}",
                "mesh_url": f"/api/printers/{enc_pid}/active-mesh?sig={urllib.parse.quote(sig, safe='')}",
                "mesh_part_base": f"/api/printers/{enc_pid}/active-mesh-part",
            }
        enc_pid_cam = urllib.parse.quote(pid, safe="")
        cam_ids = printers.printer_cameras(pr, status)
        cam_list = [
            {
                "id": cid,
                "label": printers.CAMERA_LABELS.get(cid, cid.title()),
                "snapshot_url": (f"/api/printers/{enc_pid_cam}/camera/snapshot"
                                 + (f"?cam={cid}" if cid != "liveview" else "")),
                "stream_url": (f"/api/printers/{enc_pid_cam}/camera/stream"
                               + (f"?cam={cid}" if cid != "liveview" else "")),
            }
            for cid in cam_ids
        ]
        return {
            "ok": True,
            "printer": next((x for x in self.printer_mgr.list_public() if x["id"] == pid), None),
            "printers": self.printer_mgr.list_public(),
            "status": status,
            "job": job,
            "active_3d": active_3d,
            "camera": {
                "snapshot_url": f"/api/printers/{enc_pid_cam}/camera/snapshot",
                "stream_url": f"/api/printers/{enc_pid_cam}/camera/stream",
                "available": bool(pr.get("gateway_url")),
                "cameras": cam_list,
            },
            "auto_power": self.auto_power.get_state(pid),
            "video": self.video_mgr.get_status(pid),
            "clips": self.video_mgr.list_clips(pid, limit=12),
            "queue": self.printer_mgr.get_queue(pr),
            "speed_levels": [
                {"level": k, "label": v[0], "pct": v[1]} for k, v in sorted(printers.SPEED_LEVEL_LABELS.items())
            ],
        }

    def control_printer(self, printer_id, body):
        pr = self.printer_mgr.get(printer_id)
        action = str((body or {}).get("action") or "").strip().lower()
        if action in ("pause", "resume", "stop"):
            res = self.printer_mgr.control_print(pr, action)
        elif action == "light":
            res = self.printer_mgr.set_light(pr, bool(body.get("on")))
        elif action == "speed":
            res = self.printer_mgr.set_speed(pr, int(body.get("level", 2)))
        elif action == "temp_bed":
            res = self.printer_mgr.set_bed_temp(pr, float(body.get("target", 0)))
        elif action == "temp_nozzle":
            res = self.printer_mgr.set_nozzle_temp(pr, float(body.get("target", 0)))
        elif action == "plug":
            res = self.printer_mgr.set_plug(pr, bool(body.get("on")))
        else:
            raise ValueError("unsupported control action: %r" % action)
        return {"ok": True, "action": action, "result": res, "status": self.printer_mgr.get_status(pr, include_plug=True)}

    def start_print_job(self, body):
        with self.lock:
            pl0 = self._active_plate_record_locked(body.get("plate_id"))
            if not pl0:
                raise ValueError("no active plate to print")
            sess0 = self._session_for_file_locked(pl0["file"])
        if sess0 and sess0.is_dirty():
            sess0.flush_to_disk(wait=True)
        with self.lock:
            pl = self._active_plate_record_locked(body.get("plate_id"))
            if not pl:
                raise ValueError("no active plate to print")
            f = pl["file"]
            pn = pl["plate_num"]
            src_key = self.plate_source_map.get(f, f)
            sess = self.plate_sessions.get(src_key)
            if sess and sess.is_dirty():
                sess.flush_to_disk(wait=True)
            skip_objs = sess.get_skip_object_ids(pn) if sess else []
            bed_type = sess.get_bed_type() if sess else ((pl.get("_loaded_mesh") or {}).get("bed_type") or "Textured PEI Plate")
            print_sig = self._slice_source_sig_locked(f)
            mesh = pl.get("_loaded_mesh") or self.print_loaded_mesh
            parts = (mesh or {}).get("parts") or []
            printer_id = body.get("printer_id") or self.orchestrator.selected_printer_id
            pr = self.printer_mgr.get(printer_id)
            viols = layout.detect_plate_violations(
                parts,
                bed_mm=tuple(pr.get("bed_mm") or layout.DEFAULT_BED_MM),
                exclude_mm=tuple(pr.get("exclude_mm") or layout.DEFAULT_EXCLUDE_MM),
            )
            cached_sum = self.slice_summaries.get((f, pn))
            known_blocking = list(viols)
            if cached_sum:
                known_blocking.extend(e for e in (cached_sum.get("blocking_errors") or ()) if e["id"] not in {v["id"] for v in viols})

            mapping = body.get("mapping") or []
            prof_paths = self._resolve_profile_paths_for_mapping(mapping, printer_id)
            snap_src = self._snapshot_source_for_slice_locked(f, print_sig)
            req = {
                "plate_id": pl["id"],
                "plate_label": f"Plate {pn}",
                "printer_id": printer_id,
                "plate_num": pn,
                "print_sig": print_sig,
                "bed_type": bed_type,
                "source_3mf": snap_src,
                "live_source_3mf": f,
                "mapping": mapping,
                "options": body.get("options") or {},
                "skip_objects": skip_objs,
                "resolved_filament_profiles": prof_paths,
                "blocking_errors": known_blocking,
                "dry_run": bool(body.get("dry_run", False)),
            }
        opts = body.get("options") or {}
        if isinstance(opts.get("video"), dict):
            vm, _ = print_pipeline.compute_video_mode(
                opts.get("video"),
                bool((pr.get("capabilities") or {}).get("host_video_capture", True)),
            )
            try:
                self.video_mgr.set_mode(printer_id, vm)
            except Exception:
                pass
        return self.orchestrator.start_print(req)


HUB = WorkspaceHub()


Handler = http_routes.make_handler(
    hub_getter=lambda: HUB,
    web_dir_getter=lambda: WEB_DIR,
)


class WorkspaceHTTPServer(ThreadingHTTPServer):
    request_queue_size = 128
    daemon_threads = True
    allow_reuse_address = True


def run_server(port=DEFAULT_PORT, initial_file=None, initial_mode=None, host="127.0.0.1", persist_path=DEFAULT_SESSION_PATH):
    srv = WorkspaceHTTPServer((host, port), Handler)
    if initial_file:
        if persist_path:
            HUB.set_persist_path(persist_path)
        HUB.open_file(initial_file, mode=initial_mode)
    elif persist_path:
        HUB.set_persist_path(persist_path)
        with HUB.lock:
            HUB.state["restoring"] = True

        def _bg_restore():
            try:
                HUB.restore_session()
            finally:
                with HUB.lock:
                    HUB.state["restoring"] = False
                    HUB._bump_state_rev_locked()
                HUB.broadcast("loaded", HUB.snapshot_state())

        threading.Thread(target=_bg_restore, daemon=True).start()
    HUB.video_mgr.start()
    HUB.auto_power.start()

    # Graceful SIGTERM/SIGINT shutdown so `launchctl kickstart -k` flushes pending XML saves cleanly
    if threading.current_thread() is threading.main_thread():
        def _handle_term(signum, _frame):
            threading.Thread(target=srv.shutdown, daemon=True).start()
        try:
            signal.signal(signal.SIGTERM, _handle_term)
        except Exception:
            pass

    print(json.dumps({"ok": True, "url": "http://%s:%d" % (host, port), "pid": os.getpid()}), flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        HUB.flush_all_sessions()
        HUB.auto_power.stop()
        HUB.video_mgr.stop()
        srv.server_close()


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--host", default="127.0.0.1", help="bind host (default 127.0.0.1; use tailscale serve for remote HTTPS)")
    ap.add_argument("--port", type=int, default=DEFAULT_PORT)
    ap.add_argument("--file", help="optional initial .3mf/.gcode.3mf/.stl/.glb file or directory to load")
    ap.add_argument("--mode", choices=["slice", "assembly"], help="initial view mode")
    a = ap.parse_args()
    run_server(port=a.port, initial_file=a.file, initial_mode=a.mode, host=a.host)


if __name__ == "__main__":
    main()
