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
import base64
import gzip
import hashlib
import io
import json
import math
import mimetypes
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
import urllib.request
import uuid
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.realpath(__file__))
REPO = os.path.dirname(HERE)
if REPO not in sys.path:
    sys.path.insert(0, REPO)

from gcode_inspect import lint as gc_lint, parser as gc_parser, view as gc_view
from gcode_inspect.parser import (
    NON_MODEL_FEATURES,
    SEG_DZ,
    SEG_FAN,
    SEG_FEAT,
    SEG_FIL,
    SEG_FLOW,
    SEG_OBJ,
    SEG_SPEED,
    SEG_TEMP,
    SEG_W,
    SEG_X0,
    SEG_X1,
    SEG_Y0,
    SEG_Y1,
    SEG_ZTOP,
)
from workspace import assembly, auto_power, filaments, layout, plate_ops, print_pipeline, printers, slice_summary, video_recorder
from gui import slicer as gui_slicer

WEB_DIR = os.path.join(HERE, "web")
DEFAULT_PORT = int(os.environ.get("BAM_WORKSPACE_PORT") or 8012)
DEFAULT_SESSION_PATH = os.path.expanduser(
    os.environ.get("BAM_WORKSPACE_SESSION") or "~/.bam-agent/workspace_session.json"
)

FEAT_LIST = list(gc_view.FEATURE_COLORS.keys())
FEAT_INDEX = {k: i for i, k in enumerate(FEAT_LIST)}
FEAT_HEX = ["#%02X%02X%02X" % gc_view.FEATURE_COLORS[k] for k in FEAT_LIST]


def _detect_capabilities(path):
    """Return (has_slice, has_assembly) for a file or STL directory."""
    ap = os.path.abspath(os.path.expanduser(path))
    if os.path.isdir(ap):
        return False, True
    low = ap.lower()
    if low.endswith(".gcode"):
        return True, False
    if low.endswith((".stl", ".obj", ".glb", ".gltf")):
        return False, True
    if low.endswith(".3mf"):
        has_slice = has_mesh = False
        with zipfile.ZipFile(ap) as z:
            for n in z.namelist():
                if n.startswith("Metadata/plate_") and n.endswith(".gcode"):
                    has_slice = True
                if n.startswith("3D/Objects/") and n.endswith(".model"):
                    has_mesh = True
            if not has_mesh and "3D/3dmodel.model" in z.namelist():
                # Check if 3dmodel.model contains inline <mesh>
                if b"<mesh" in z.read("3D/3dmodel.model"):
                    has_mesh = True
        return has_slice, has_mesh
    return False, False


_INTERIOR_FEATS = frozenset((
    "Inner wall",
    "Sparse infill",
    "Internal solid infill",
))
_OUTER_FEATS = frozenset((
    "Outer wall",
    "Overhang wall",
    "Support",
    "Support interface",
))
_SURFACE_FEATS = frozenset((
    "Top surface",
    "Bottom surface",
    "Bridge",
    "Gap infill",
))


def _has_open_shell_config(cfg):
    """Return True if slicer config sets 0 walls, 0 top shells, or 0 bottom shells (intentionally exposed infill)."""
    if not isinstance(cfg, dict):
        return False
    for key in ("wall_loops", "top_shell_layers", "bottom_shell_layers"):
        v = cfg.get(key)
        if v is None:
            continue
        vals = v if isinstance(v, (list, tuple)) else [v]
        for item in vals:
            try:
                if int(float(str(item).strip())) == 0:
                    return True
            except (TypeError, ValueError):
                pass
    return False


def _simplify_layer_segs(segs, tol_mm, max_len_mm=8.0, scarf_top_ids=None, feat_tol_map=None):
    """Streaming chord-merge polyline simplifier for dense below-layer toolpaths.

    Merges consecutive connected sub-millimeter chords sharing (feature, filament)
    whenever every skipped intermediate vertex stays within feature-specific `tol_mm`
    of the merged chord and total chord length <= `max_len_mm`. Preserves all scarf
    segments, sharp corners, and exact chain endpoints.
    """
    if not segs or (tol_mm <= 0.0 and not feat_tol_map):
        return segs
    out = []
    default_tol2 = tol_mm * tol_mm
    default_max2 = max_len_mm * max_len_mm
    scarf_tops = scarf_top_ids or ()
    n = len(segs)
    i = 0
    while i < n:
        s0 = segs[i]
        feat = s0[SEG_FEAT]
        fil = s0[SEG_FIL]
        ztop0 = s0[SEG_ZTOP] if len(s0) > SEG_ZTOP else None
        if abs(s0[SEG_DZ]) > 1e-4 or id(s0) in scarf_tops:
            out.append(s0)
            i += 1
            continue
        if feat_tol_map is not None:
            ft_pair = feat_tol_map.get(feat)
            if ft_pair is not None:
                tol2, max_len2 = ft_pair
            else:
                tol2, max_len2 = default_tol2, default_max2
        else:
            tol2, max_len2 = default_tol2, default_max2
        if tol2 <= 0.0:
            out.append(s0)
            i += 1
            continue
        ax, ay = s0[SEG_X0], s0[SEG_Y0]
        bx, by = s0[SEG_X1], s0[SEG_Y1]
        mids = []
        j = i + 1
        while j < n:
            sj = segs[j]
            if sj[SEG_FEAT] != feat or sj[SEG_FIL] != fil or abs(sj[SEG_DZ]) > 1e-4 or id(sj) in scarf_tops:
                break
            if ztop0 is not None and len(sj) > SEG_ZTOP and abs(sj[SEG_ZTOP] - ztop0) > 0.005:
                break
            if (sj[SEG_X0] - bx) ** 2 + (sj[SEG_Y0] - by) ** 2 > 1e-4:
                break
            cx, cy = sj[SEG_X1], sj[SEG_Y1]
            dx, dy = cx - ax, cy - ay
            len2 = dx * dx + dy * dy
            if len2 > max_len2 or len2 < 1e-8:
                break
            inv_len2 = 1.0 / len2
            ok = True
            t = ((bx - ax) * dx + (by - ay) * dy) * inv_len2
            if t < -0.02 or t > 1.02:
                ok = False
            else:
                px = ax + t * dx
                py = ay + t * dy
                if (bx - px) ** 2 + (by - py) ** 2 > tol2:
                    ok = False
            if ok and mids:
                for mx, my in mids:
                    tm = ((mx - ax) * dx + (my - ay) * dy) * inv_len2
                    if tm < -0.02 or tm > 1.02:
                        ok = False
                        break
                    qdx = mx - (ax + tm * dx)
                    qdy = my - (ay + tm * dy)
                    if qdx * qdx + qdy * qdy > tol2:
                        ok = False
                        break
            if not ok:
                break
            mids.append((bx, by))
            bx, by = cx, cy
            j += 1
        if j == i + 1:
            out.append(s0)
        else:
            merged = list(s0)
            merged[SEG_X1] = bx
            merged[SEG_Y1] = by
            out.append(tuple(merged))
        i = j
    return out


def _read_gcode_bed_type(gcode_3mf_path, plate_num=1):
    """Read `(curr_bed_type, first_m140_temp_c)` emitted inside a sliced `.gcode.3mf`."""
    if not gcode_3mf_path or not os.path.isfile(gcode_3mf_path) or not zipfile.is_zipfile(gcode_3mf_path):
        return None, None
    try:
        with zipfile.ZipFile(gcode_3mf_path, "r") as z:
            names = z.namelist()
            target = "Metadata/plate_%d.gcode" % int(plate_num or 1)
            if target not in names:
                gcs = [n for n in names if n.startswith("Metadata/plate_") and n.endswith(".gcode")]
                target = gcs[0] if gcs else None
            if not target:
                return None, None
            raw = z.read(target)
            # Check header (first 128KB) and footer/config block (last 64KB) where BambuStudio writes curr_bed_type & M140
            head = raw[:131072].decode("utf-8", "ignore")
            tail = raw[-65536:].decode("utf-8", "ignore") if len(raw) > 131072 else ""
            combined = head + "\n" + tail
            m_bed = re.search(r"^;\s*curr_bed_type\s*=\s*(.+?)\s*$", combined, re.M)
            bed = m_bed.group(1).strip() if m_bed else None
            m_tmp = re.search(r"^M1[49]0\s+S(\d+(?:\.\d+)?)\b", head, re.M)
            temp_c = int(round(float(m_tmp.group(1)))) if m_tmp else None
            return bed, temp_c
    except Exception:
        return None, None


class WorkspaceHub:
    """Thread-safe shared state, loaded slice/assembly cache, SSE broadcaster, and capture coordinator."""

    def __init__(self, persist_path=None):
        self.lock = threading.RLock()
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
            lock=self.lock,
        )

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
                self.state["version"] += 1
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
                            self.state["version"] += 1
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
                    self.state["version"] += 1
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
            self.state["version"] += 1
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
            self.state["version"] += 1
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
                return plate_ops.render_empty_plate_thumb_png()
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
            png = plate_ops.render_plate_thumb_from_file(fpath, plate_num=pnum)
        except Exception:
            png = assembly.read_3mf_entry(fpath, tfile) if tfile else plate_ops.render_empty_plate_thumb_png()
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
                    plate_ops.validate_3mf_zip(det_wp)
                    ap = det_wp
                except Exception:
                    ap = raw_ap

        if ap.lower().endswith(".3mf"):
            try:
                plate_ops.recover_pending_journal(ap)
            except Exception as exc:
                sys.stderr.write("[server] journal recovery warning for %s: %s\n" % (ap, exc))
            plate_ops.validate_3mf_zip(ap)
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
                self.state["version"] += 1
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
            self.state["version"] += 1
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
            self.state["version"] += 1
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
            self.state["version"] += 1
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
                self.state["version"] += 1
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
            self.state["version"] += 1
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
            self.state["version"] += 1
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
                self.state["version"] += 1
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
                p = self.parsed_slice
                rep = self.lint_report
                out_pid = self.state.get("active_plate_id")
            if not p:
                return None
            return {
                "plate_id": out_pid,
                "file": p["file"],
                "plate": p["plate"],
                "bbox": [round(v, 2) for v in p["bbox"]],
                "layers": p["layer_nums"],
                "layer_z": {str(ln): p["layers"][ln]["z"] for ln in p["layer_nums"]},
                "header": p["header"],
                "filament_colours": p["config"].get("filament_colour") or ["#DCDCDC", "#50AFFF", "#FF9137", "#4BDC82"],
                "filament_types": p["config"].get("filament_type") or [],
                "filament_vendors": p["config"].get("filament_vendor") or [],
                "feat_names": FEAT_LIST,
                "feat_colors": FEAT_HEX,
                "lint": rep,
            }

    def slice_layer_payload(self, layer_num, include_support=False):
        with self.lock:
            p = self.parsed_slice
            if not p or layer_num not in p["layers"]:
                return None
            ck = (layer_num, bool(include_support))
            if ck in self.layer_cache:
                return self.layer_cache[ck]
            ld = p["layers"][layer_num]
            lnums = p["layer_nums"]
            idx = lnums.index(layer_num)

            prev_px = None
            m_x0 = m_y0 = 0.0
            m_w = m_h = 0
            if include_support and idx > 0:
                try:
                    z_dist = float(p["config"].get("support_top_z_distance") or 0.2)
                except ValueError:
                    z_dist = 0.2
                under = gc_lint._support_window_segs(p, idx, z_dist=z_dist)
                if under:
                    pm, m_x0, m_y0, _ = gc_lint._layer_mask(under, p["bbox"], scale=gc_lint.MASK_PX_PER_MM,
                                                            pad_mm=2.0, include_support=True)
                    m_w, m_h = pm.size
                    prev_px = pm.load()

            segs_out = []
            for s in ld["segs"]:
                if s[SEG_FEAT] in ("Custom",):
                    continue
                supp = -1
                if prev_px is not None and s[SEG_FEAT] not in NON_MODEL_FEATURES:
                    ratio = gc_lint._seg_support_ratio(s, prev_px, m_w, m_h, m_x0, m_y0, gc_lint.MASK_PX_PER_MM)
                    supp = 2 if ratio >= 0.70 else (1 if ratio >= 0.30 else 0)
                segs_out.append([
                    round(s[SEG_X0], 2), round(s[SEG_Y0], 2), round(s[SEG_X1], 2), round(s[SEG_Y1], 2),
                    round(s[SEG_W], 2), round(s[SEG_SPEED], 1), round(s[SEG_FLOW], 1),
                    FEAT_INDEX.get(s[SEG_FEAT], -1), s[SEG_FIL], 1 if abs(s[SEG_DZ]) > 1e-4 else 0, supp,
                    round(s[SEG_TEMP], 1), round(s[SEG_FAN], 1),
                ])
            travels_out = [[round(a, 2), round(b, 2), round(c, 2), round(d, 2)] for a, b, c, d in ld["travels"]]
            # Seam start/end markers
            seams_out = []
            for ch in gc_lint._extract_wall_chains(ld["segs"], "Outer wall"):
                sx, sy = ch[0][SEG_X0], ch[0][SEG_Y0]
                ex, ey = ch[-1][SEG_X1], ch[-1][SEG_Y1]
                scarf = 1 if any(abs(s[SEG_DZ]) > 1e-4 for s in ch) else 0
                is_open = 1 if ((ex - sx) ** 2 + (ey - sy) ** 2) > 0.36 else 0
                seams_out.append([round(sx, 2), round(sy, 2), round(ex, 2), round(ey, 2), scarf, is_open])
            payload = {
                "layer": layer_num,
                "z": ld["z"],
                "height": ld["height"],
                "filaments": [f + 1 for f in ld["filaments"]],
                "segs": segs_out,
                "travels": travels_out,
                "seams": seams_out,
            }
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

            try:
                default_lh = float(p["config"].get("layer_height") or 0.2)
            except (TypeError, ValueError):
                default_lh = 0.2

            # Check persistent disk cache for pre-packed i16_001 slice_3d binary so restarts skip re-simplifying!
            s3d_disk_path = None
            try:
                gfile = p.get("file") or ""
                gsig = self._file_sig(gfile)
                ab = mesh_bbox
                ab_sig = tuple(round(v, 1) for v in ab) if ab else None
                if gsig:
                    ck_raw = f"s3d_v5_i16|{gsig}|{p.get('plate') or 1}|{ab_sig}"
                    ck_h = hashlib.sha256(ck_raw.encode("utf-8")).hexdigest()[:20]
                    s3d_disk_path = os.path.join(self._slice_disk_cache_dir(), f"s3d_{ck_h}.v4.bin")
                    if os.path.isfile(s3d_disk_path) and os.path.getsize(s3d_disk_path) > 16:
                        with open(s3d_disk_path, "rb") as f:
                            blob = f.read()
                        hlen = struct.unpack_from("<I", blob, 0)[0]
                        hdr_c = json.loads(blob[4:4 + hlen].decode("utf-8"))
                        sp_r = hdr_c.get("speed_range") or [10.0, 200.0]
                        fl_r = hdr_c.get("flow_range") or [1.0, 18.0]
                        ranges_c = (
                            float(sp_r[0]), max(1e-3, float(sp_r[1]) - float(sp_r[0])),
                            float(fl_r[0]), max(1e-3, float(fl_r[1]) - float(fl_r[0])),
                            default_lh,
                        )
                        with self.lock:
                            tpl = next((x for x in self.plates if x["id"] == target_pl_id), None) if target_pl_id else None
                            if tpl is not None and tpl.get("_parsed_slice") is p:
                                tpl["_slice_3d_cache"] = blob
                                tpl["_slice_3d_ranges"] = ranges_c
                            if self.parsed_slice is p:
                                self._slice_3d_ranges = ranges_c
                                self._slice_3d_cache = blob
                                self._region_grid = None
                                self._region_grid_slice_id = id(p)
                        if hdr_c.get("simplified"):
                            threading.Thread(target=self._ensure_region_grid, args=(p,), daemon=True).start()
                        return blob
            except Exception:
                s3d_disk_path = None

            raw_seg_total = sum(
                sum(1 for s in p["layers"][ln]["segs"] if s[SEG_FEAT] not in ("Custom",))
                for ln in p["layer_nums"]
            )
            if raw_seg_total > 4_000_000:
                outer_tol, surf_tol, inner_tol = 0.09, 0.14, 0.36
                outer_max, inner_max = 5.5, 12.0
            elif raw_seg_total > 1_500_000:
                outer_tol, surf_tol, inner_tol = 0.07, 0.11, 0.28
                outer_max, inner_max = 5.0, 10.0
            elif raw_seg_total > 350_000:
                outer_tol, surf_tol, inner_tol = 0.05, 0.08, 0.20
                outer_max, inner_max = 4.5, 8.0
            else:
                outer_tol, surf_tol, inner_tol = 0.0, 0.0, 0.0
                outer_max, inner_max = 5.0, 8.0
            simp_tol_mm = outer_tol
            simp_max_len = inner_max
            simplified = inner_tol > 0.0
            feat_tol_map = None
            if simplified:
                feat_tol_map = {}
                for fn in _OUTER_FEATS:
                    feat_tol_map[fn] = (outer_tol * outer_tol, outer_max * outer_max)
                for fn in _SURFACE_FEATS:
                    feat_tol_map[fn] = (surf_tol * surf_tol, outer_max * outer_max)
                # Keep Inner wall & Floating vertical shell in tight chord tolerance so
                # peeking inside concave wall cavities never shows 12mm chords cutting across curved walls!
                feat_tol_map["Inner wall"] = (surf_tol * surf_tol, outer_max * outer_max)
                feat_tol_map["Floating vertical shell"] = (surf_tol * surf_tol, outer_max * outer_max)
                for fn in FEAT_LIST:
                    if fn not in feat_tol_map:
                        feat_tol_map[fn] = (inner_tol * inner_tol, inner_max * inner_max)

            # First pass: collect filtered segments, speed/flow ranges, and outer-wall seam positions
            layers_meta = []
            filtered_layers = []
            seams_all = []  # (x, y, z, flags): bit0=scarf, bit1=open_gap
            sp_lo, sp_hi = 1e9, 0.0
            fl_lo, fl_hi = 1e9, 0.0
            t_lo, t_hi = 1e9, 0.0
            f_lo, f_hi = 1e9, 0.0
            h_lo, h_hi = 1e9, 0.0
            w_lo, w_hi = 1e9, 0.0
            seg_total = 0

            scarf_top_ids = set()
            for ln in p["layer_nums"]:
                ld = p["layers"][ln]
                lh_est = ld["height"] if (ld["height"] and ld["height"] >= 0.06) else default_lh
                raw_segs = [s for s in ld["segs"] if s[SEG_FEAT] not in ("Custom",)]
                seg_idx_map = {id(s): (i + 1) for i, s in enumerate(raw_segs)}
                seam_start = len(seams_all)
                lay_seams = []  # (seam_seg, x, y, z, flags)
                # Extract outer wall seams with their exact 1-based seg_in_layer:
                #   flags (bits 0..2): 0 = standard Z-seam (subtle pearl dot, appears when loop closes),
                #                      1 = scarf start (shown via bead gradient, no dot),
                #                      4 = scarf end (shown via bead gradient, no dot)
                for ch in gc_lint._extract_wall_chains(ld["segs"], "Outer wall"):
                    sx, sy = ch[0][SEG_X0], ch[0][SEG_Y0]
                    end_seg = seg_idx_map.get(id(ch[-1]), seg_idx_map.get(id(ch[0]), 1))
                    scarf_segs = [s for s in ch if abs(s[SEG_DZ]) > 1e-4]
                    s0 = ch[0]
                    denom0 = (s0[SEG_W] or 0.42) * s0[SEG_SPEED]
                    bh0 = (s0[SEG_FLOW] / denom0 / 0.90) if (denom0 > 1e-4 and s0[SEG_FLOW] > 1e-4) else (ld["height"] or default_lh)
                    bh0 = max(0.06, min(0.80, bh0))
                    z_mid = ld["z"] - bh0 * 0.5
                    if scarf_segs:
                        # Mark exact Scarf Start & Scarf End (never flag scarf overlap as an open gap!)
                        sc_sx, sc_sy = scarf_segs[0][SEG_X0], scarf_segs[0][SEG_Y0]
                        sc_ex, sc_ey = scarf_segs[-1][SEG_X1], scarf_segs[-1][SEG_Y1]
                        sc_s_seg = seg_idx_map.get(id(scarf_segs[0]), 1)
                        sc_e_seg = seg_idx_map.get(id(scarf_segs[-1]), end_seg)
                        lay_seams.append((sc_s_seg, sc_sx, sc_sy, z_mid, 1))
                        if (sc_ex - sc_sx) ** 2 + (sc_ey - sc_sy) ** 2 > 0.04:
                            lay_seams.append((sc_e_seg, sc_ex, sc_ey, z_mid, 4))
                        # Also flag the matching ceiling-down closing taper segments at the tail of this scarf chain
                        # so BOTH interlocking scarf wedges render with the start->end gradient (visible from above too!).
                        sc_mids = [((ss[SEG_X0] + ss[SEG_X1]) * 0.5, (ss[SEG_Y0] + ss[SEG_Y1]) * 0.5) for ss in scarf_segs]
                        for ts in reversed(ch):
                            if abs(ts[SEG_DZ]) > 1e-4:
                                break
                            tw = ts[SEG_W] or 0.42
                            td = tw * ts[SEG_SPEED]
                            th = (ts[SEG_FLOW] / td / 0.90) if (td > 1e-4 and ts[SEG_FLOW] > 1e-4) else lh_est
                            mx = (ts[SEG_X0] + ts[SEG_X1]) * 0.5
                            my = (ts[SEG_Y0] + ts[SEG_Y1]) * 0.5
                            near_floor = any((mx - fx) ** 2 + (my - fy) ** 2 <= 0.65 for fx, fy in sc_mids)
                            if th < lh_est * 0.92 or near_floor:
                                scarf_top_ids.add(id(ts))
                            else:
                                break
                    else:
                        lay_seams.append((end_seg, sx, sy, z_mid, 0))
                lay_seams.sort(key=lambda item: item[0])
                for s_seg, sx, sy, z_mid, flg in lay_seams:
                    packed_flag = float(((int(s_seg) & 0x1FFFFF) << 3) | (int(flg) & 7))
                    seams_all.append((sx, sy, z_mid, packed_flag))
                seam_count = len(seams_all) - seam_start

                segs = _simplify_layer_segs(raw_segs, inner_tol, inner_max, scarf_top_ids, feat_tol_map=feat_tol_map) if simplified else raw_segs

                layers_meta.append({
                    "layer": ln,
                    "z": round(ld["z"], 3),
                    "height": round(ld["height"] or default_lh, 3),
                    "start": seg_total,
                    "count": len(segs),
                    "raw_count": len(raw_segs),
                    "seam_start": seam_start,
                    "seam_count": seam_count,
                })
                for s in segs:
                    sp = s[SEG_SPEED]
                    fl = s[SEG_FLOW]
                    tm = s[SEG_TEMP]
                    fn = s[SEG_FAN]
                    wm = s[SEG_W] or 0.42
                    if sp > 0:
                        if sp < sp_lo:
                            sp_lo = sp
                        if sp > sp_hi:
                            sp_hi = sp
                    if fl > 0:
                        if fl < fl_lo:
                            fl_lo = fl
                        if fl > fl_hi:
                            fl_hi = fl
                    if tm > 0:
                        if tm < t_lo:
                            t_lo = tm
                        if tm > t_hi:
                            t_hi = tm
                    if fn < f_lo:
                        f_lo = fn
                    if fn > f_hi:
                        f_hi = fn
                    if wm < w_lo:
                        w_lo = wm
                    if wm > w_hi:
                        w_hi = wm
                filtered_layers.append((ld, segs))
                seg_total += len(segs)

            if sp_lo > sp_hi:
                sp_lo, sp_hi = 10.0, 200.0
            if fl_lo > fl_hi:
                fl_lo, fl_hi = 1.0, 18.0
            if t_lo > t_hi:
                t_lo, t_hi = 190.0, 230.0
            if f_lo > f_hi:
                f_lo, f_hi = 0.0, 100.0
            if w_lo > w_hi:
                w_lo, w_hi = 0.35, 0.55
            sp_span = max(1e-3, sp_hi - sp_lo)
            fl_span = max(1e-3, fl_hi - fl_lo)

            # Pack coordinates as compact Int16 (0.01mm relative to bbox center -> covers 655mm bed at half the bytes!)
            bb = p.get("bbox") or [0.0, 0.0, 256.0, 256.0]
            coord_ox = round((float(bb[0]) + float(bb[2])) * 0.5, 2)
            coord_oy = round((float(bb[1]) + float(bb[3])) * 0.5, 2)
            coords = bytearray(seg_total * 8)
            attrs = bytearray(seg_total * 4)
            dims = bytearray(seg_total * 4)  # [uint16 w_code, uint16 h_x200]
            env = bytearray(seg_total * 4)   # [uint16 temp_x10, uint16 fan_x10]
            seam_buf = bytearray(len(seams_all) * 16)
            pack_h4 = struct.Struct("<hhhh").pack_into
            pack_f4 = struct.Struct("<ffff").pack_into
            pack_u2u2 = struct.Struct("<HH").pack_into

            idx = 0
            for ld, segs in filtered_layers:
                lh_fallback = ld["height"] if (ld["height"] and ld["height"] >= 0.06) else default_lh
                for s in segs:
                    qx0 = max(-32767, min(32767, int(round((s[SEG_X0] - coord_ox) * 100.0))))
                    qy0 = max(-32767, min(32767, int(round((s[SEG_Y0] - coord_oy) * 100.0))))
                    qx1 = max(-32767, min(32767, int(round((s[SEG_X1] - coord_ox) * 100.0))))
                    qy1 = max(-32767, min(32767, int(round((s[SEG_Y1] - coord_oy) * 100.0))))
                    pack_h4(coords, idx * 8, qx0, qy0, qx1, qy1)
                    fi = FEAT_INDEX.get(s[SEG_FEAT], 255)
                    fil = max(0, min(255, int(s[SEG_FIL])))
                    sp_u8 = max(0, min(255, int(round(((s[SEG_SPEED] - sp_lo) / sp_span) * 255.0))))
                    fl_u8 = max(0, min(255, int(round(((s[SEG_FLOW] - fl_lo) / fl_span) * 255.0))))
                    aoff = idx * 4
                    attrs[aoff] = fi
                    attrs[aoff + 1] = fil
                    attrs[aoff + 2] = sp_u8
                    attrs[aoff + 3] = fl_u8
                    w_mm = s[SEG_W] or 0.42
                    is_scarf = abs(s[SEG_DZ]) > 1e-4
                    is_scarf_top = (not is_scarf) and (id(s) in scarf_top_ids)
                    w_code = max(1, min(16383, int(round(w_mm * 100.0))))
                    if is_scarf:
                        w_code |= 0x8000
                    elif is_scarf_top:
                        w_code |= 0x4000
                    # True physical bead height from volumetric flow (allows thin scarf start AND closing taper wedges!)
                    denom = w_mm * s[SEG_SPEED]
                    h_min = 0.015 if (is_scarf or s[SEG_FEAT] == "Outer wall") else 0.06
                    if denom > 1e-4 and s[SEG_FLOW] > 1e-4:
                        phys_h = max(h_min, min(0.80, s[SEG_FLOW] / denom / 0.90))
                    else:
                        phys_h = max(0.06, min(0.80, lh_fallback))
                    if not is_scarf:
                        if phys_h < h_lo:
                            h_lo = phys_h
                        if phys_h > h_hi:
                            h_hi = phys_h
                    h_u8 = max(1, min(255, int(round(phys_h * 200.0))))
                    zoff_u8 = 0
                    if not is_scarf and len(s) > SEG_ZTOP:
                        z_diff = ld["z"] - s[SEG_ZTOP]
                        if z_diff > 0.004:
                            zoff_u8 = min(255, int(round(z_diff * 200.0)))
                    h_code = h_u8 | (zoff_u8 << 8)
                    pack_u2u2(dims, idx * 4, w_code, h_code)
                    t_code = max(0, min(65535, int(round(s[SEG_TEMP] * 10.0))))
                    f_code = max(0, min(1000, int(round(s[SEG_FAN] * 10.0))))
                    pack_u2u2(env, idx * 4, t_code, f_code)
                    idx += 1

            if h_lo > h_hi:
                h_lo, h_hi = 0.08, 0.24

            for si, (sx, sy, sz, sflags) in enumerate(seams_all):
                pack_f4(seam_buf, si * 16, sx, sy, sz, sflags)

            # Compute exact XY alignment offset between sliced G-code and 3MF plate meshes
            # (e.g. Bambu P1S/X1C G-code has an exact -2.0 mm Y bed-origin shift relative to 3MF build-plate coords)
            align_dx, align_dy = 0.0, 0.0
            if mesh_bbox:
                ow_x0, ow_x1 = 1e9, -1e9
                ow_y0, ow_y1 = 1e9, -1e9
                for _, segs in filtered_layers:
                    for s in segs:
                        if s[SEG_FEAT] == "Outer wall":
                            x0, y0, x1, y1 = s[SEG_X0], s[SEG_Y0], s[SEG_X1], s[SEG_Y1]
                            if x0 < ow_x0:
                                ow_x0 = x0
                            if x1 < ow_x0:
                                ow_x0 = x1
                            if x0 > ow_x1:
                                ow_x1 = x0
                            if x1 > ow_x1:
                                ow_x1 = x1
                            if y0 < ow_y0:
                                ow_y0 = y0
                            if y1 < ow_y0:
                                ow_y0 = y1
                            if y0 > ow_y1:
                                ow_y1 = y0
                            if y1 > ow_y1:
                                ow_y1 = y1
                if ow_x0 < ow_x1 and ow_y0 < ow_y1:
                    ab = mesh_bbox
                    raw_dx = ((ab[0] + ab[3]) * 0.5) - ((ow_x0 + ow_x1) * 0.5)
                    raw_dy = ((ab[1] + ab[4]) * 0.5) - ((ow_y0 + ow_y1) * 0.5)
                    # Snap near half-millimeter printer origin offsets (e.g. 1.978 -> 2.000) to avoid overhang bias
                    snap_dx = round(raw_dx * 2.0) / 2.0
                    snap_dy = round(raw_dy * 2.0) / 2.0
                    align_dx = snap_dx if abs(raw_dx - snap_dx) <= 0.12 else round(raw_dx, 3)
                    align_dy = snap_dy if abs(raw_dy - snap_dy) <= 0.12 else round(raw_dy, 3)

            hdr = {
                "layers": layers_meta,
                "seg_total": seg_total,
                "raw_seg_total": raw_seg_total,
                "simplified": simplified,
                "simplify_tol_mm": simp_tol_mm,
                "coords_fmt": "i16_001",
                "coord_origin": [coord_ox, coord_oy],
                "has_open_shell": _has_open_shell_config(p.get("config")),
                "seam_total": len(seams_all),
                "bbox": [round(v, 2) for v in p["bbox"]],
                "align_offset": [align_dx, align_dy],
                "speed_range": [round(sp_lo, 1), round(sp_hi, 1)],
                "flow_range": [round(fl_lo, 1), round(fl_hi, 1)],
                "temp_range": [round(t_lo, 1), round(t_hi, 1)],
                "fan_range": [round(f_lo, 1), round(f_hi, 1)],
                "height_range": [round(h_lo, 3), round(h_hi, 3)],
                "width_range": [round(w_lo, 2), round(w_hi, 2)],
                "feat_names": FEAT_LIST,
                "feat_colors": FEAT_HEX,
                "filament_colours": p["config"].get("filament_colour") or ["#DCDCDC", "#50AFFF", "#FF9137", "#4BDC82"],
                "filament_types": p["config"].get("filament_type") or [],
                "filament_vendors": p["config"].get("filament_vendor") or [],
            }
            hdr_bytes = json.dumps(hdr, separators=(",", ":")).encode("utf-8")
            pad = (-len(hdr_bytes)) & 3
            hdr_padded = hdr_bytes + (b" " * pad)
            blob = (
                struct.pack("<I", len(hdr_padded))
                + hdr_padded
                + bytes(coords)
                + bytes(attrs)
                + bytes(dims)
                + bytes(env)
                + bytes(seam_buf)
            )
            ranges_out = (sp_lo, sp_span, fl_lo, fl_span, default_lh)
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
            if s3d_disk_path and raw_seg_total > 200_000:
                def _save_s3d_bg(fp_dst, raw_blob):
                    try:
                        tmp_fp = fp_dst + f".{uuid.uuid4().hex[:6]}.tmp"
                        with open(tmp_fp, "wb") as f:
                            f.write(raw_blob)
                        os.replace(tmp_fp, fp_dst)
                    except OSError:
                        pass
                threading.Thread(target=_save_s3d_bg, args=(s3d_disk_path, blob), daemon=True).start()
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
            bb = p.get("bbox") or [0.0, 0.0, 256.0, 256.0]
            layer_nums = p["layer_nums"]
            layers = p["layers"]
            gx0, gy0 = float(bb[0]) - 0.5, float(bb[1]) - 0.5
            gx1, gy1 = float(bb[2]) + 0.5, float(bb[3]) + 0.5
            z_first = float(layers[layer_nums[0]]["z"])
            z_last = float(layers[layer_nums[-1]]["z"])
            gz0 = min(0.0, z_first - 0.5)
            gz1 = max(gz0 + 1.0, z_last + 0.5)
            gn = 16
            inv_x = gn / max(1.0, gx1 - gx0)
            inv_y = gn / max(1.0, gy1 - gy0)
            inv_z = gn / max(1.0, gz1 - gz0)
            n_bricks = gn * gn * gn
            shell_bricks = [None] * n_bricks
            int_bricks = [None] * n_bricks
            shell_tot = [0] * n_bricks
            int_tot = [0] * n_bricks
            shell_len = [0.0] * n_bricks
            int_len = [0.0] * n_bricks
            slab_li0 = [10**9] * gn
            slab_li1 = [-1] * gn
            li_to_bz = [0] * len(layer_nums)

            for li, ln in enumerate(layer_nums):
                ld = layers[ln]
                bz = (li * gn) // len(layer_nums)
                if bz < 0:
                    bz = 0
                elif bz >= gn:
                    bz = gn - 1
                li_to_bz[li] = bz
                if li < slab_li0[bz]:
                    slab_li0[bz] = li
                if li > slab_li1[bz]:
                    slab_li1[bz] = li
                z_off = bz << 8
                segs = ld["segs"]
                for s in segs:
                    feat = s[SEG_FEAT]
                    if feat == "Custom":
                        continue
                    x0_s, y0_s, x1_s, y1_s = s[SEG_X0], s[SEG_Y0], s[SEG_X1], s[SEG_Y1]
                    mx = (x0_s + x1_s) * 0.5
                    my = (y0_s + y1_s) * 0.5
                    bx = int((mx - gx0) * inv_x)
                    if bx < 0:
                        bx = 0
                    elif bx >= gn:
                        bx = gn - 1
                    by = int((my - gy0) * inv_y)
                    if by < 0:
                        by = 0
                    elif by >= gn:
                        by = gn - 1
                    bid = z_off | (by << 4) | bx
                    slen = abs(x1_s - x0_s) + abs(y1_s - y0_s)
                    if feat in _INTERIOR_FEATS:
                        bdict = int_bricks[bid]
                        if bdict is None:
                            int_bricks[bid] = {li: [s]}
                        else:
                            lst = bdict.get(li)
                            if lst is None:
                                bdict[li] = [s]
                            else:
                                lst.append(s)
                        int_tot[bid] += 1
                        int_len[bid] += slen
                    else:
                        bdict = shell_bricks[bid]
                        if bdict is None:
                            shell_bricks[bid] = {li: [s]}
                        else:
                            lst = bdict.get(li)
                            if lst is None:
                                bdict[li] = [s]
                            else:
                                lst.append(s)
                        shell_tot[bid] += 1
                        shell_len[bid] += slen

            grid = {
                "gn": gn,
                "gx0": gx0, "gy0": gy0, "gz0": gz0,
                "gx1": gx1, "gy1": gy1, "gz1": gz1,
                "inv_x": inv_x, "inv_y": inv_y, "inv_z": inv_z,
                "shell": shell_bricks,
                "interior": int_bricks,
                "shell_tot": shell_tot,
                "int_tot": int_tot,
                "shell_len": shell_len,
                "int_len": int_len,
                "slab_li0": slab_li0,
                "slab_li1": slab_li1,
                "li_to_bz": li_to_bz,
            }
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
            ld = p["layers"][layer_num]
            active_pl = next((x for x in self.plates if x["id"] == self.state.get("active_plate_id")), None)
            ranges = (active_pl.get("_slice_3d_ranges") if active_pl else None) or getattr(self, "_slice_3d_ranges", None)
            if ranges:
                sp_lo, sp_span, fl_lo, fl_span, default_lh = ranges
            else:
                sp_lo, sp_span, fl_lo, fl_span, default_lh = 10.0, 190.0, 1.0, 17.0, 0.2
            lh_fallback = ld["height"] if (ld["height"] and ld["height"] >= 0.06) else default_lh
            raw_segs = [s for s in ld["segs"] if s[SEG_FEAT] not in ("Custom",)]
            scarf_top_ids = set()
            for ch in gc_lint._extract_wall_chains(ld["segs"], "Outer wall"):
                scarf_segs = [s for s in ch if abs(s[SEG_DZ]) > 1e-4]
                if not scarf_segs:
                    continue
                sc_mids = [((ss[SEG_X0] + ss[SEG_X1]) * 0.5, (ss[SEG_Y0] + ss[SEG_Y1]) * 0.5) for ss in scarf_segs]
                for ts in reversed(ch):
                    if abs(ts[SEG_DZ]) > 1e-4:
                        break
                    tw = ts[SEG_W] or 0.42
                    td = tw * ts[SEG_SPEED]
                    th = (ts[SEG_FLOW] / td / 0.90) if (td > 1e-4 and ts[SEG_FLOW] > 1e-4) else lh_fallback
                    mx = (ts[SEG_X0] + ts[SEG_X1]) * 0.5
                    my = (ts[SEG_Y0] + ts[SEG_Y1]) * 0.5
                    near_floor = any((mx - fx) ** 2 + (my - fy) ** 2 <= 0.65 for fx, fy in sc_mids)
                    if th < lh_fallback * 0.92 or near_floor:
                        scarf_top_ids.add(id(ts))
                    else:
                        break

            cnt = len(raw_segs)
            coords = bytearray(cnt * 16)
            attrs = bytearray(cnt * 4)
            dims = bytearray(cnt * 4)
            env = bytearray(cnt * 4)
            pack_f4 = struct.Struct("<ffff").pack_into
            pack_u2u2 = struct.Struct("<HH").pack_into
            for idx, s in enumerate(raw_segs):
                pack_f4(coords, idx * 16, s[SEG_X0], s[SEG_Y0], s[SEG_X1], s[SEG_Y1])
                fi = FEAT_INDEX.get(s[SEG_FEAT], 255)
                fil = max(0, min(255, int(s[SEG_FIL])))
                sp_u8 = max(0, min(255, int(round(((s[SEG_SPEED] - sp_lo) / sp_span) * 255.0))))
                fl_u8 = max(0, min(255, int(round(((s[SEG_FLOW] - fl_lo) / fl_span) * 255.0))))
                aoff = idx * 4
                attrs[aoff] = fi
                attrs[aoff + 1] = fil
                attrs[aoff + 2] = sp_u8
                attrs[aoff + 3] = fl_u8
                w_mm = s[SEG_W] or 0.42
                is_scarf = abs(s[SEG_DZ]) > 1e-4
                is_scarf_top = (not is_scarf) and (id(s) in scarf_top_ids)
                w_code = max(1, min(16383, int(round(w_mm * 100.0))))
                if is_scarf:
                    w_code |= 0x8000
                elif is_scarf_top:
                    w_code |= 0x4000
                denom = w_mm * s[SEG_SPEED]
                h_min = 0.015 if (is_scarf or s[SEG_FEAT] == "Outer wall") else 0.06
                if denom > 1e-4 and s[SEG_FLOW] > 1e-4:
                    phys_h = max(h_min, min(0.80, s[SEG_FLOW] / denom / 0.90))
                else:
                    phys_h = max(0.06, min(0.80, lh_fallback))
                h_u8 = max(1, min(255, int(round(phys_h * 200.0))))
                zoff_u8 = 0
                if not is_scarf and len(s) > SEG_ZTOP:
                    z_diff = ld["z"] - s[SEG_ZTOP]
                    if z_diff > 0.004:
                        zoff_u8 = min(255, int(round(z_diff * 200.0)))
                h_code = h_u8 | (zoff_u8 << 8)
                pack_u2u2(dims, idx * 4, w_code, h_code)
                t_code = max(0, min(65535, int(round(s[SEG_TEMP] * 10.0))))
                f_code = max(0, min(1000, int(round(s[SEG_FAN] * 10.0))))
                pack_u2u2(env, idx * 4, t_code, f_code)

            hdr = {"layer": int(layer_num), "z": round(ld["z"], 3), "height": round(lh_fallback, 3), "count": cnt}
            hdr_bytes = json.dumps(hdr, separators=(",", ":")).encode("utf-8")
            pad = (-len(hdr_bytes)) & 3
            hdr_padded = hdr_bytes + (b" " * pad)
            return struct.pack("<I", len(hdr_padded)) + hdr_padded + bytes(coords) + bytes(attrs) + bytes(dims) + bytes(env)

    def slice_region_3d_payload(
        self, x0, y0, x1, y1, lmin=0, lmax=999999, max_segs=240000,
        include_interior=True, cam_pos=None, cam_dir=None, overlap_mm=3.2,
        cam_right=None, cam_up=None, fov_deg=None, aspect=None, cam_near=0.0,
    ):
        """Pack per-ray surface-hugging high-detail segments into a 16x16x16 masked patch.

        - Marches a 20x20 screen-space ray grid through the 16x16x16 brick occupancy grid so each
          ray stops at its OWN front solid skin (handling pointy spikes, steep slopes, and hollow
          shells without grabbing hidden back walls or buried interior).
        - Tree supports & sparse edges are marked visible WITHOUT stopping the ray so the solid
          wall behind them is smoothed too.
        - Rays entering open cuts / 0-shell cavities peer up to 3 bricks into exposed infill.
        - Zero-bailout center-out priority budget: outer walls + supports first, then exposed
          interior with remaining budget. Returns a 4096-byte 3D brick mask (0=base, 128=shell
          patched, 255=shell+interior patched) so unpatched regions stay cleanly on the base stack.
        """
        with self.lock:
            p = self.parsed_slice
            if not p or not p.get("layer_nums"):
                return None
            active_pl = next((x for x in self.plates if x["id"] == self.state.get("active_plate_id")), None)
            ranges = (active_pl.get("_slice_3d_ranges") if active_pl else None) or getattr(self, "_slice_3d_ranges", None)

        if True:
            layer_nums = p["layer_nums"]
            n_layers = len(layer_nums)
            li0 = max(0, min(n_layers - 1, int(lmin)))
            li1 = max(li0, min(n_layers - 1, int(lmax)))
            rx0, rx1 = (float(x0), float(x1)) if x0 <= x1 else (float(x1), float(x0))
            ry0, ry1 = (float(y0), float(y1)) if y0 <= y1 else (float(y1), float(y0))
            ov = max(0.0, min(8.0, float(overlap_mm)))
            cap = max(10000, min(400000, int(max_segs)))

            if ranges:
                sp_lo, sp_span, fl_lo, fl_span, default_lh = ranges
            else:
                sp_lo, sp_span, fl_lo, fl_span, default_lh = 10.0, 190.0, 1.0, 17.0, 0.2

            grid = self._ensure_region_grid(p)
            if grid is None:
                return None

            gn = grid["gn"]
            gx0, gy0, gz0 = grid["gx0"], grid["gy0"], grid["gz0"]
            gx1, gy1, gz1 = grid["gx1"], grid["gy1"], grid["gz1"]
            inv_x, inv_y, inv_z = grid["inv_x"], grid["inv_y"], grid["inv_z"]
            bw = (gx1 - gx0) / gn
            bh = (gy1 - gy0) / gn
            bd = (gz1 - gz0) / gn
            shell_bricks = grid["shell"]
            int_bricks = grid["interior"]
            shell_tot = grid["shell_tot"]
            int_tot = grid["int_tot"]
            shell_len = grid["shell_len"]
            int_len = grid["int_len"]
            slab_li0 = grid["slab_li0"]
            slab_li1 = grid["slab_li1"]
            li_to_bz = grid["li_to_bz"]
            bot_cut_bz = li_to_bz[li0]
            top_cut_bz = li_to_bz[li1]
            layers_dict = p["layers"]

            has_cam = (cam_pos is not None and len(cam_pos) == 3)
            if has_cam:
                cpx, cpy, cpz = float(cam_pos[0]), float(cam_pos[1]), float(cam_pos[2])
            else:
                cpx = cpy = cpz = 0.0
            has_dir = (has_cam and cam_dir is not None and len(cam_dir) == 3)
            if has_dir:
                cdx, cdy, cdz = float(cam_dir[0]), float(cam_dir[1]), float(cam_dir[2])
                cdl = math.sqrt(cdx * cdx + cdy * cdy + cdz * cdz)
                if cdl > 1e-6:
                    cdx, cdy, cdz = cdx / cdl, cdy / cdl, cdz / cdl
                else:
                    has_dir = False
                    cdx = cdy = cdz = 0.0
            else:
                cdx = cdy = cdz = 0.0

            has_frustum = (
                has_dir
                and cam_right is not None and len(cam_right) == 3
                and cam_up is not None and len(cam_up) == 3
                and fov_deg is not None and aspect is not None
            )

            # Universal per-brick active stats: (seg_count, plastic_len_mm, has_int_included)
            # Zero feature-name branching: treats parts, supports, inner walls, and infill identically!
            bstat_cache = {}

            def _brick_stats(bid, bz):
                if slab_li1[bz] < li0 or slab_li0[bz] > li1:
                    return (0, 0.0, False)
                use_int = bool(include_interior or bz == 0)
                if li0 <= slab_li0[bz] and slab_li1[bz] <= li1:
                    ns = shell_tot[bid]
                    ls = shell_len[bid]
                    if use_int:
                        ni = int_tot[bid]
                        return (ns + ni, ls + int_len[bid], ni > 0)
                    return (ns, ls, False)
                cached_s = bstat_cache.get(bid)
                if cached_s is not None:
                    return cached_s
                cnt_b = 0
                len_b = 0.0
                has_i = False
                sd = shell_bricks[bid]
                if sd is not None:
                    for li_k, segs_k in sd.items():
                        if li0 <= li_k <= li1:
                            cnt_b += len(segs_k)
                            for s in segs_k:
                                len_b += abs(s[SEG_X1] - s[SEG_X0]) + abs(s[SEG_Y1] - s[SEG_Y0])
                if use_int:
                    li_hi_i = li1 if include_interior else min(li1, 2)
                    id_ = int_bricks[bid]
                    if id_ is not None:
                        for li_k, segs_k in id_.items():
                            if li0 <= li_k <= li_hi_i:
                                cnt_b += len(segs_k)
                                has_i = True
                                for s in segs_k:
                                    len_b += abs(s[SEG_X1] - s[SEG_X0]) + abs(s[SEG_Y1] - s[SEG_Y0])
                res = (cnt_b, len_b, has_i)
                bstat_cache[bid] = res
                return res

            def _brick_cam_metrics(bx, by, bz):
                """Fallback (d_cam, r_ndc) for hole-filled or legacy box bricks."""
                if not has_cam:
                    return (0.0, 0.0)
                bmx = gx0 + (bx + 0.5) * bw
                bmy = gy0 + (by + 0.5) * bh
                bmz = gz0 + (bz + 0.5) * bd
                vx = bmx - cpx
                vy = bmy - cpy
                vz = bmz - cpz
                d_cam = math.sqrt(vx * vx + vy * vy + vz * vz)
                if has_frustum:
                    proj_fwd = vx * cdx + vy * cdy + vz * cdz
                    denom_f = max(4.0, proj_fwd)
                    ndc_x = (vx * crx + vy * cry + vz * crz) / (denom_f * tan_half * asp)
                    ndc_y = (vx * cux + vy * cuy + vz * cuz) / (denom_f * tan_half)
                    r_ndc = math.sqrt(ndc_x * ndc_x + ndc_y * ndc_y)
                    if proj_fwd < 0.0:
                        r_ndc += 1.5
                else:
                    r_ndc = 0.0
                    if has_dir:
                        proj = vx * cdx + vy * cdy + vz * cdz
                        if proj > 0.0:
                            rx_d = vx - proj * cdx
                            ry_d = vy - proj * cdy
                            rz_d = vz - proj * cdz
                            r_ndc = math.sqrt(rx_d * rx_d + ry_d * ry_d + rz_d * rz_d) / max(15.0, proj * 0.35)
                return (d_cam, r_ndc)

            hit_bricks = {}   # bid -> (min_t_hit, min_ray_r_ndc) for primary front-surface bricks
            deep_bricks = {}  # bid -> (min_t_hit, min_ray_r_ndc) for deeper bricks along same screen rays (budget spillover)
            # ~70 mm of filament/layer across a ~15mm brick (~13% solid area) = opaque wall (1.0);
            # thinner branches / hollow tubes (~25-35 mm/layer) = ~0.35-0.50 so rays peer down tubes & past twigs!
            solid_ref_mm = max(35.0, (bw + bh) * 2.5)

            if has_frustum:
                crx, cry, crz = float(cam_right[0]), float(cam_right[1]), float(cam_right[2])
                cux, cuy, cuz = float(cam_up[0]), float(cam_up[1]), float(cam_up[2])
                tan_half = math.tan(math.radians(max(5.0, min(110.0, float(fov_deg))) * 0.5))
                asp = max(0.25, min(4.0, float(aspect)))
                az0 = max(gz0, float(layers_dict[layer_nums[li0]]["z"]) - 1.0)
                az1 = min(gz1, float(layers_dict[layer_nums[li1]]["z"]) + 0.5)
                if az1 <= az0:
                    az1 = az0 + 0.5

                n_ray = 26
                ndc_span = 1.22
                ndc_step = (2.0 * ndc_span) / (n_ray - 1)
                for iy in range(n_ray):
                    ny = -ndc_span + iy * ndc_step
                    sy = ny * tan_half
                    for ix in range(n_ray):
                        nx = -ndc_span + ix * ndc_step
                        ray_r_ndc = math.sqrt(nx * nx + ny * ny)
                        sx = nx * tan_half * asp
                        rdx = cdx + crx * sx + cux * sy
                        rdy = cdy + cry * sx + cuy * sy
                        rdz = cdz + crz * sx + cuz * sy
                        rl = math.sqrt(rdx * rdx + rdy * rdy + rdz * rdz)
                        if rl < 1e-8:
                            continue
                        rdx /= rl
                        rdy /= rl
                        rdz /= rl

                        # Intersect ray with active 3D AABB, starting at the camera cutaway plane so
                        # clipped foreground bricks never waste high-res budget or block rays into the cutaway!
                        near_start = max(0.0, float(cam_near or 0.0) - 2.0)
                        tmin = near_start
                        tmax = 1e9
                        if abs(rdx) > 1e-8:
                            t1 = (gx0 - cpx) / rdx
                            t2 = (gx1 - cpx) / rdx
                            if t1 > t2:
                                t1, t2 = t2, t1
                            if t1 > tmin:
                                tmin = t1
                            if t2 < tmax:
                                tmax = t2
                        elif cpx < gx0 or cpx > gx1:
                            continue
                        if abs(rdy) > 1e-8:
                            t1 = (gy0 - cpy) / rdy
                            t2 = (gy1 - cpy) / rdy
                            if t1 > t2:
                                t1, t2 = t2, t1
                            if t1 > tmin:
                                tmin = t1
                            if t2 < tmax:
                                tmax = t2
                        elif cpy < gy0 or cpy > gy1:
                            continue
                        if abs(rdz) > 1e-8:
                            t1 = (az0 - cpz) / rdz
                            t2 = (az1 - cpz) / rdz
                            if t1 > t2:
                                t1, t2 = t2, t1
                            if t1 > tmin:
                                tmin = t1
                            if t2 < tmax:
                                tmax = t2
                        elif cpz < az0 or cpz > az1:
                            continue
                        if tmin > tmax:
                            continue

                        t_cur = tmin + 1e-4
                        px = cpx + rdx * t_cur
                        py = cpy + rdy * t_cur
                        pz = cpz + rdz * t_cur
                        bx = max(0, min(gn - 1, int((px - gx0) * inv_x)))
                        by = max(0, min(gn - 1, int((py - gy0) * inv_y)))
                        bz = max(0, min(gn - 1, int((pz - gz0) * inv_z)))

                        step_x = 1 if rdx > 0.0 else (-1 if rdx < 0.0 else 0)
                        step_y = 1 if rdy > 0.0 else (-1 if rdy < 0.0 else 0)
                        step_z = 1 if rdz > 0.0 else (-1 if rdz < 0.0 else 0)
                        tdx = (bw / abs(rdx)) if step_x != 0 else 1e9
                        tdy = (bh / abs(rdy)) if step_y != 0 else 1e9
                        tdz = (bd / abs(rdz)) if step_z != 0 else 1e9
                        if step_x > 0:
                            tmx = t_cur + ((gx0 + (bx + 1) * bw) - px) / rdx
                        elif step_x < 0:
                            tmx = t_cur + ((gx0 + bx * bw) - px) / rdx
                        else:
                            tmx = 1e9
                        if step_y > 0:
                            tmy = t_cur + ((gy0 + (by + 1) * bh) - py) / rdy
                        elif step_y < 0:
                            tmy = t_cur + ((gy0 + by * bh) - py) / rdy
                        else:
                            tmy = 1e9
                        if step_z > 0:
                            tmz = t_cur + ((gz0 + (bz + 1) * bd) - pz) / rdz
                        elif step_z < 0:
                            tmz = t_cur + ((gz0 + bz * bd) - pz) / rdz
                        else:
                            tmz = 1e9

                        cam_inside_box = (tmin <= near_start + 8.0)
                        opaque_stop = 4.2 if cam_inside_box else 2.0
                        deep_stop = 5.5
                        opaque_depth = 0.0
                        t_brick = t_cur
                        for step_i in range(gn * 3 + 4):
                            bid = (bz << 8) | (by << 4) | bx
                            cnt_b, len_b, _ = _brick_stats(bid, bz)
                            if cnt_b > 0:
                                bucket = hit_bricks if opaque_depth < opaque_stop else deep_bricks
                                prev = bucket.get(bid)
                                if prev is None:
                                    bucket[bid] = (t_brick, ray_r_ndc)
                                else:
                                    nd = t_brick if t_brick < prev[0] else prev[0]
                                    nr = ray_r_ndc if ray_r_ndc < prev[1] else prev[1]
                                    if nd != prev[0] or nr != prev[1]:
                                        bucket[bid] = (nd, nr)
                                # Universal physical density opacity (independent of part/support/infill labels!)
                                if not (cam_inside_box and step_i == 0):
                                    act_l = max(1, min(slab_li1[bz], li1) - max(slab_li0[bz], li0) + 1)
                                    mm_per_layer = len_b / float(act_l)
                                    brick_op = mm_per_layer / solid_ref_mm
                                    if brick_op > 1.0:
                                        brick_op = 1.0
                                    opaque_depth += brick_op
                                    if opaque_depth >= deep_stop:
                                        break

                            if tmx <= tmy and tmx <= tmz:
                                t_brick = tmx
                                bx += step_x
                                if bx < 0 or bx >= gn or tmx > tmax:
                                    break
                                tmx += tdx
                            elif tmy <= tmz:
                                t_brick = tmy
                                by += step_y
                                if by < 0 or by >= gn or tmy > tmax:
                                    break
                                tmy += tdy
                            else:
                                t_brick = tmz
                                bz += step_z
                                if bz < 0 or bz >= gn or tmz > tmax:
                                    break
                                tmz += tdz
            else:
                # Legacy rectangular XY box fallback (used when no camera frustum vectors are provided)
                bx0 = max(0, min(gn - 1, int((rx0 - gx0) * inv_x)))
                bx1 = max(0, min(gn - 1, int((rx1 - gx0) * inv_x)))
                by0 = max(0, min(gn - 1, int((ry0 - gy0) * inv_y)))
                by1 = max(0, min(gn - 1, int((ry1 - gy0) * inv_y)))
                for bz in range(bot_cut_bz, top_cut_bz + 1):
                    for by in range(by0, by1 + 1):
                        for bx in range(bx0, bx1 + 1):
                            bid = (bz << 8) | (by << 4) | bx
                            cnt_b, _, _ = _brick_stats(bid, bz)
                            if cnt_b > 0:
                                hit_bricks[bid] = _brick_cam_metrics(bx, by, bz)

            # Close any single-brick interior holes on the same Z-slab so grazing curved surfaces never drop a brick
            if hit_bricks:
                adds = {}
                for bid in list(hit_bricks.keys()):
                    bx = bid & 15
                    by = (bid >> 4) & 15
                    bz = bid >> 8
                    for dbx, dby in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                        nbx, nby = bx + dbx, by + dby
                        if nbx < 0 or nbx >= gn or nby < 0 or nby >= gn:
                            continue
                        nbid = (bz << 8) | (nby << 4) | nbx
                        if nbid in hit_bricks or nbid in adds:
                            continue
                        cnt_n, _, _ = _brick_stats(nbid, bz)
                        if cnt_n <= 0:
                            continue
                        adj = 0
                        for d2x, d2y in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                            ax, ay = nbx + d2x, nby + d2y
                            if 0 <= ax < gn and 0 <= ay < gn:
                                if ((bz << 8) | (ay << 4) | ax) in hit_bricks:
                                    adj += 1
                        if adj >= 2:
                            adds[nbid] = _brick_cam_metrics(nbx, nby, bz)
                hit_bricks.update(adds)

            # ONE universal zoom-invariant screen-space foveal + proximity priority queue!
            # Primary front bricks always go first; any unused segment budget automatically spills over
            # into deeper bricks along the same screen rays (smoothing deep holes, shafts, and grazing walls!).
            min_d_cam = min((bm[0] for bm in hit_bricks.values()), default=0.0)
            depth_norm = max(35.0, min_d_cam * 0.45)

            def _foveal_score(bm):
                d_cam, r_ndc = bm
                d_rel = max(0.0, d_cam - min_d_cam) / depth_norm
                return r_ndc * 0.80 + d_rel * 0.65

            ordered_primary = sorted(((bid, _foveal_score(bm), False) for bid, bm in hit_bricks.items()), key=lambda kv: kv[1])
            ordered_deep = sorted(
                ((bid, _foveal_score(bm), True) for bid, bm in deep_bricks.items() if bid not in hit_bricks),
                key=lambda kv: kv[1],
            )
            ordered_bricks = ordered_primary + ordered_deep
            primary_raw_segs = sum(_brick_stats(bid, bid >> 8)[0] for bid, _, _ in ordered_primary)
            total_raw_segs = primary_raw_segs + sum(_brick_stats(bid, bid >> 8)[0] for bid, _, _ in ordered_deep)
            all_fits_raw = total_raw_segs <= cap
            fovea_raw = sum(_brick_stats(bid, bid >> 8)[0] for bid, fsc, _ in ordered_primary if fsc < 0.65)
            tight_fovea = (not all_fits_raw) and (fovea_raw > int(cap * 0.85))

            def _tol_for(fsc):
                if all_fits_raw:
                    return 0.0
                if fsc < 0.65:
                    return 0.012 if tight_fovea else 0.0
                if fsc < 1.15:
                    return 0.025
                return 0.055

            mask = bytearray(gn * gn * gn)
            accepted_shell = 0
            accepted_int = 0
            layer_buckets = {}  # li -> [segs]
            used_segs = 0
            max_tol_used = 0.0
            raw_matched = total_raw_segs

            def _extract_brick_segs(bdict, li_lo, li_hi, tol):
                out_map = {}
                tot = 0
                if bdict is None:
                    return out_map, 0
                for li_k, segs_k in bdict.items():
                    if li_k < li_lo or li_k > li_hi:
                        continue
                    ss = _simplify_layer_segs(segs_k, tol, 4.0) if tol > 0.0 else segs_k
                    if ss:
                        out_map[li_k] = ss
                        tot += len(ss)
                return out_map, tot

            # Single unified contiguous pass: every accepted brick upgrades ALL active features inside it together!
            deep_cap = int(cap * 0.72)
            for bid, fsc, is_deep in ordered_bricks:
                if used_segs >= (deep_cap if is_deep else cap):
                    break
                bz = bid >> 8
                tol = _tol_for(fsc)
                sm, scnt = _extract_brick_segs(shell_bricks[bid], li0, li1, tol)
                use_int = bool(include_interior or bz == 0)
                if use_int:
                    li_hi_i = li1 if include_interior else min(li1, 2)
                    im, icnt = _extract_brick_segs(int_bricks[bid], li0, li_hi_i, tol) if li_hi_i >= li0 else ({}, 0)
                else:
                    im, icnt = {}, 0
                btot = scnt + icnt
                if btot <= 0:
                    continue
                lim = deep_cap if is_deep else cap
                if accepted_shell and (used_segs + btot > lim):
                    break
                accepted_shell += 1
                if icnt > 0:
                    accepted_int += 1
                mask[bid] = 255 if use_int else 128
                if tol > max_tol_used:
                    max_tol_used = tol
                for li_k, ss in sm.items():
                    dst = layer_buckets.get(li_k)
                    if dst is None:
                        layer_buckets[li_k] = list(ss)
                    else:
                        dst.extend(ss)
                for li_k, ss in im.items():
                    dst = layer_buckets.get(li_k)
                    if dst is None:
                        layer_buckets[li_k] = list(ss)
                    else:
                        dst.extend(ss)
                used_segs += btot

            per_layer = []
            for li_k in sorted(layer_buckets.keys()):
                segs_k = layer_buckets[li_k]
                if segs_k:
                    per_layer.append((li_k, layers_dict[layer_nums[li_k]], segs_k))

            cnt = min(used_segs, cap)
            truncated = False
            patch_tol = max_tol_used
            coords = bytearray(cnt * 16)
            attrs = bytearray(cnt * 4)
            dims = bytearray(cnt * 4)
            env = bytearray(cnt * 4)
            lay_idx = bytearray(cnt * 2)
            pack_f4 = struct.Struct("<ffff").pack_into
            pack_u2u2 = struct.Struct("<HH").pack_into
            pack_u2 = struct.Struct("<H").pack_into

            idx = 0
            for li, ld, segs in per_layer:
                lh_fallback = ld["height"] if (ld["height"] and ld["height"] >= 0.06) else default_lh
                for s in segs:
                    if idx >= cnt:
                        break
                    pack_f4(coords, idx * 16, s[SEG_X0], s[SEG_Y0], s[SEG_X1], s[SEG_Y1])
                    fi = FEAT_INDEX.get(s[SEG_FEAT], 255)
                    fil = max(0, min(255, int(s[SEG_FIL])))
                    sp_u8 = max(0, min(255, int(round(((s[SEG_SPEED] - sp_lo) / sp_span) * 255.0))))
                    fl_u8 = max(0, min(255, int(round(((s[SEG_FLOW] - fl_lo) / fl_span) * 255.0))))
                    aoff = idx * 4
                    attrs[aoff] = fi
                    attrs[aoff + 1] = fil
                    attrs[aoff + 2] = sp_u8
                    attrs[aoff + 3] = fl_u8
                    w_mm = s[SEG_W] or 0.42
                    is_scarf = abs(s[SEG_DZ]) > 1e-4
                    w_code = max(1, min(16383, int(round(w_mm * 100.0))))
                    if is_scarf:
                        w_code |= 0x8000
                    denom = w_mm * s[SEG_SPEED]
                    h_min = 0.015 if (is_scarf or s[SEG_FEAT] == "Outer wall") else 0.06
                    if denom > 1e-4 and s[SEG_FLOW] > 1e-4:
                        phys_h = max(h_min, min(0.80, s[SEG_FLOW] / denom / 0.90))
                    else:
                        phys_h = max(0.06, min(0.80, lh_fallback))
                    h_u8 = max(1, min(255, int(round(phys_h * 200.0))))
                    zoff_u8 = 0
                    if not is_scarf and len(s) > SEG_ZTOP:
                        z_diff = ld["z"] - s[SEG_ZTOP]
                        if z_diff > 0.004:
                            zoff_u8 = min(255, int(round(z_diff * 200.0)))
                    h_code = h_u8 | (zoff_u8 << 8)
                    pack_u2u2(dims, idx * 4, w_code, h_code)
                    t_code = max(0, min(65535, int(round(s[SEG_TEMP] * 10.0))))
                    f_code = max(0, min(1000, int(round(s[SEG_FAN] * 10.0))))
                    pack_u2u2(env, idx * 4, t_code, f_code)
                    pack_u2(lay_idx, idx * 2, li)
                    idx += 1
                if idx >= cnt:
                    break

            # Pad lay_idx to 4-byte boundary before appending 4096-byte 3D brick mask
            lay_pad = b"\x00\x00" if ((cnt * 2) & 3) else b""
            hdr = {
                "count": cnt,
                "raw_matched": raw_matched,
                "truncated": truncated,
                "tol_mm": round(patch_tol, 4),
                "box": [round(rx0, 2), round(ry0, 2), round(rx1, 2), round(ry1, 2)],
                "lmin": li0,
                "lmax": li1,
                "include_interior": bool(include_interior),
                "has_mask": True,
                "mask_grid": [gn, gn, gn],
                "total_layers": n_layers,
                "grid_bounds": [round(gx0, 3), round(gy0, 3), round(gz0, 3), round(gx1, 3), round(gy1, 3), round(gz1, 3)],
                "bricks_hit": len(hit_bricks),
                "bricks_shell": accepted_shell,
                "bricks_int": accepted_int,
                "ray_mode": bool(has_frustum),
            }
            hdr_bytes = json.dumps(hdr, separators=(",", ":")).encode("utf-8")
            pad = (-len(hdr_bytes)) & 3
            hdr_padded = hdr_bytes + (b" " * pad)
            return (
                struct.pack("<I", len(hdr_padded))
                + hdr_padded
                + bytes(coords)
                + bytes(attrs)
                + bytes(dims)
                + bytes(env)
                + bytes(lay_idx)
                + lay_pad
                + bytes(mask)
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
            extra = {"plate_id": pl["id"], "plate_num": pl["plate_num"], "plate_name": pl["name"]} if pl else None
            return self._format_mesh_meta(a, extra=extra)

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
            self.broadcast("state", self.snapshot_state())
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
                with s._io_lock:
                    s._save_history_locked()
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
                grouped[key] = rec
                order.append(key)
            else:
                rec = grouped[key]
                rec["part_ids"].append(p["id"])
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
        out["buffers"] = {}
        out["_buffers_stale"] = True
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
        self.state["version"] += 1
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
        self.state["version"] += 1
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

    def plate_edit(self, op, body):
        """Dispatch a non-destructive .3mf plate edit, broadcast updated state, and return result."""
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
                engine = str(body.get("engine") or "outline_2d")
                if engine == "bambu_cli":
                    sess.flush_to_disk(wait=True)
                    out_tmp = os.path.join(sess.work_dir, "cli_arranged.3mf")
                    gui_slicer.arrange_file(sess.working_path, out_tmp)
                    sess._push_undo("Bambu CLI Arrange")
                    os.replace(out_tmp, sess.working_path)
                    sess._xml_cache = None
                    sess.revision += 1
                    sess.geometry_rev += 1
                    sess.layout_rev += 1
                    res = {"ok": True, "engine": "bambu_cli", "plates_before": len(self.plates),
                           "plates_after": len(assembly.inspect_3mf_plates(sess.working_path)),
                           "utilization_pct": 0, "revision": sess.revision}
                    pref_pn = pn
                else:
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
                        sess._push_undo("Consolidate across %d plates" % total_before)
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
                            sess._cleanup_entry(sess.undo_stack.pop())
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
                prev_snap = {"mesh": self._clone_mesh_meta_snapshot(prev_mesh), "pins": pins_before_edit, "plate_num": pn} if prev_mesh is not None else None
                rev_before = sess.revision
                res = sess.autofix_plate(
                    pn, issue_part_ids=body.get("part_ids"), bed_mm=bed_mm, exclude_mm=excl_mm,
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
        self._schedule_save_session(immediate=True)
        return res

    def get_plate_violations(self, plate_id=None):
        with self.lock:
            pl = self._active_plate_record_locked(plate_id)
            if not pl:
                return []
            mesh = pl.get("_loaded_mesh") or self.print_loaded_mesh
            parts = (mesh or {}).get("parts") or []
            pr = self.printer_mgr.get(self.orchestrator.selected_printer_id)
            return layout.detect_plate_violations(
                parts,
                bed_mm=tuple(pr.get("bed_mm") or layout.DEFAULT_BED_MM),
                exclude_mm=tuple(pr.get("exclude_mm") or layout.DEFAULT_EXCLUDE_MM),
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
        """Copy mutable working.3mf to a content-keyed immutable snapshot under self.lock so edits never race CLI slicing."""
        snap_dir = os.path.join(tempfile.gettempdir(), "bam-agent-slices", "src_snaps")
        os.makedirs(snap_dir, exist_ok=True)
        digest = hashlib.sha256(("%s|%s" % (os.path.abspath(src_path), print_sig or "")).encode("utf-8")).hexdigest()[:24]
        snap_path = os.path.join(snap_dir, "snap_%s.3mf" % digest)
        if not os.path.isfile(snap_path):
            tmp_snap = snap_path + "." + uuid.uuid4().hex[:6] + ".tmp"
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
            )
            actual_bed, actual_temp = _read_gcode_bed_type(out_path, plate_num)
            if actual_bed and actual_bed != want_bed:
                raise ValueError(
                    "Slicer emitted %s (%sC) instead of requested %s" % (actual_bed, actual_temp, want_bed)
                )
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
            cur_sig = self._slice_source_sig_locked(live_src)
            pl = (
                next((x for x in self.plates if x["id"] == plate_id), None)
                if plate_id else None
            ) or next((x for x in self.plates if x["file"] == live_src and x["plate_num"] == plate_num), None)
            scope_key = (pl["id"] if pl is not None else plate_id) or plate_num
            cur_active_key = self.orchestrator._active_slice_keys.get(scope_key)
            if cur_active_key is None and scope_key != plate_num:
                cur_active_key = self.orchestrator._active_slice_keys.get(plate_num)
            still_current = (
                (not req_sig or cur_sig == req_sig)
                and (not req_key or cur_active_key is None or cur_active_key == req_key)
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
                self.state["version"] += 1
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

    def _derive_canonical_mapping(self, pl, parts, printer_id):
        """Derive the exact same AMS auto-matched mapping as Print Drawer so Sliced tab & Print share one slice_key."""
        pr = self.printer_mgr.get(printer_id)
        status = self.printer_mgr.get_status(pr, include_plug=False)
        picks = self._manual_ams_picks.get(pl["id"] if pl else "") or {}
        seen_ext = {}
        for p in parts:
            if p.get("hidden") or p.get("parked"):
                continue
            ext = int(p.get("extruder") or 1)
            if ext not in seen_ext:
                seen_ext[ext] = {
                    "model_idx": ext - 1,
                    "name": p.get("filament") or p.get("material") or ("Color %d" % ext),
                    "material": p.get("material") or "PLA",
                    "hex": p.get("color_hex") or "#888888",
                    "total_g": 0.0,
                }
        model_fils = [seen_ext[k] for k in sorted(seen_ext.keys())]
        matched = filaments.auto_match_filaments(model_fils, status.get("trays") or [], manual_picks=picks)
        ams_off = bool(status.get("connected") and not status.get("ams_online"))
        out = []
        for m in matched:
            tray = m.get("tray") or {}
            out.append({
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
            if sess and sess.is_dirty():
                sess.flush_to_disk(wait=True)
            skip_objs = sess.get_skip_object_ids(pn) if sess else []
            bed_type = sess.get_bed_type() if sess else ((pl.get("_loaded_mesh") or {}).get("bed_type") or "Textured PEI Plate")
            print_sig = self._slice_source_sig_locked(f)
            snap_src = self._snapshot_source_for_slice_locked(f, print_sig)
            printer_id = body.get("printer_id") or self.orchestrator.selected_printer_id
            timelapse = bool(body.get("timelapse", False))
            mesh = pl.get("_loaded_mesh") or (self.print_loaded_mesh if self.state.get("active_plate_id") == pl_id else None)
            parts = (mesh or {}).get("parts") or []
            client_mapping = body.get("mapping") or []
        mapping = client_mapping if client_mapping else self._derive_canonical_mapping(pl, parts, printer_id)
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
            cached_pkg = self.orchestrator._slice_cache.get(skey)
            if cached_pkg:
                if self._publish_slice_result_if_current(f, pn, print_sig, skey, cached_pkg, plate_id=pl_id):
                    self.broadcast("loaded", self.snapshot_state())
        return res

    def get_print_context(self, plate_id=None, printer_id=None, manual_picks=None):
        """Return complete bootstrap payload for the Unified Print Drawer (always non-blocking)."""
        pr = self.printer_mgr.get(printer_id or self.orchestrator.selected_printer_id)
        status = self.printer_mgr.get_status_cached(pr)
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
        viols = layout.detect_plate_violations(parts, bed_mm=bed_mm, exclude_mm=excl_mm)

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

        pre_est = (
            {"estimated": False, "time_s": cached_sum.get("time_s"), "total_g": cached_sum.get("total_g"), "swaps": cached_sum.get("swaps")}
            if cached_sum is not None
            else (slice_summary.pre_slice_estimate(f, pn) if f else {"estimated": True, "time_s": None, "total_g": None, "swaps": None})
        )

        # Derive model filaments from slice summary, fast G-code header (so large slices never
        # briefly hide support-interface filaments while _bg_summarize runs), or loaded plate mesh.
        if cached_sum and cached_sum.get("by_filament"):
            model_fils = cached_sum["by_filament"]
        else:
            fast_fils = slice_summary.fast_slice_filaments(
                parsed, result_json=cached_cli, source_path=cached_gcode or f, plate_num=pn
            ) if parsed is not None else []
            if fast_fils:
                model_fils = fast_fils
            else:
                seen_ext = {}
                for p in parts:
                    if p.get("hidden") or p.get("parked"):
                        continue
                    ext = int(p.get("extruder") or 1)
                    if ext not in seen_ext:
                        seen_ext[ext] = {
                            "model_idx": ext - 1,
                            "name": p.get("filament") or p.get("material") or ("Color %d" % ext),
                            "material": p.get("material") or "PLA",
                            "hex": p.get("color_hex") or "#888888",
                            "total_g": 0.0,
                        }
                model_fils = [seen_ext[k] for k in sorted(seen_ext.keys())]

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
                    plate_ops.validate_3mf_zip(arch_path)
                except (plate_ops.Unsafe3MFError, zipfile.BadZipFile, OSError) as exc:
                    sys.stderr.write("[server] rejected unsafe archive %r: %s\n" % (aid, exc))
                    try:
                        os.remove(arch_path)
                    except OSError:
                        pass
                    arch_path = None
            if arch_path and os.path.isfile(arch_path):
                hg, hm = _detect_capabilities(arch_path)
                return {
                    "gcode_path": arch_path if hg else None,
                    "mesh_path": arch_path if hm else None,
                    "plate_num": 1,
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
        try:
            default_lh = float(p["config"].get("layer_height") or 0.2)
        except (TypeError, ValueError):
            default_lh = 0.2
        gfile = p.get("file") or ""
        gsig = self._file_sig(gfile)
        ab_sig = tuple(round(v, 1) for v in mesh_bbox) if mesh_bbox else None
        s3d_disk_path = None
        if gsig:
            ck_raw = f"s3d_v5_i16|{gsig}|{p.get('plate') or 1}|{ab_sig}"
            ck_h = hashlib.sha256(ck_raw.encode("utf-8")).hexdigest()[:20]
            s3d_disk_path = os.path.join(self._slice_disk_cache_dir(), f"s3d_{ck_h}.v4.bin")
            if os.path.isfile(s3d_disk_path) and os.path.getsize(s3d_disk_path) > 16:
                try:
                    with open(s3d_disk_path, "rb") as f:
                        return f.read()
                except OSError:
                    pass
        raw_seg_total = sum(
            sum(1 for s in p["layers"][ln]["segs"] if s[SEG_FEAT] not in ("Custom",))
            for ln in p["layer_nums"]
        )
        # Keep dashboard 3D view snappy on mobile by capping simplified tolerance reasonably
        if raw_seg_total > 1_500_000:
            tol_mm, max_len = 0.12, 6.0
        elif raw_seg_total > 350_000:
            tol_mm, max_len = 0.06, 5.0
        else:
            tol_mm, max_len = 0.0, 5.0
        layers_meta = []
        filtered_layers = []
        seg_total = 0
        sp_lo, sp_hi = 1e9, 0.0
        fl_lo, fl_hi = 1e9, 0.0
        t_lo, t_hi = 1e9, 0.0
        f_lo, f_hi = 1e9, 0.0
        h_lo, h_hi = 1e9, 0.0
        w_lo, w_hi = 1e9, 0.0
        for ln in p["layer_nums"]:
            ld = p["layers"][ln]
            raw_segs = [s for s in ld["segs"] if s[SEG_FEAT] not in ("Custom",)]
            segs = _simplify_layer_segs(raw_segs, tol_mm, max_len) if tol_mm > 0.0 else raw_segs
            layers_meta.append({
                "layer": ln,
                "z": round(ld["z"], 3),
                "height": round(ld["height"] or default_lh, 3),
                "start": seg_total,
                "count": len(segs),
                "seam_start": 0,
                "seam_count": 0,
            })
            filtered_layers.append((ld, segs))
            seg_total += len(segs)
            for s in segs:
                sp, fl, tp, fn_v, w_v = s[SEG_SPEED], s[SEG_FLOW], s[SEG_TEMP], s[SEG_FAN], s[SEG_W] or 0.42
                if sp > 0.01:
                    sp_lo = min(sp_lo, sp); sp_hi = max(sp_hi, sp)
                if fl > 0.01:
                    fl_lo = min(fl_lo, fl); fl_hi = max(fl_hi, fl)
                if tp > 0.1:
                    t_lo = min(t_lo, tp); t_hi = max(t_hi, tp)
                f_lo = min(f_lo, fn_v); f_hi = max(f_hi, fn_v)
                w_lo = min(w_lo, w_v); w_hi = max(w_hi, w_v)
        if sp_lo > sp_hi:
            sp_lo, sp_hi = 10.0, 200.0
        if fl_lo > fl_hi:
            fl_lo, fl_hi = 1.0, 18.0
        if t_lo > t_hi:
            t_lo, t_hi = 190.0, 240.0
        if f_lo > f_hi:
            f_lo, f_hi = 0.0, 100.0
        if w_lo > w_hi:
            w_lo, w_hi = 0.35, 0.55
        sp_span = max(1e-3, sp_hi - sp_lo)
        fl_span = max(1e-3, fl_hi - fl_lo)
        bb = p["bbox"]
        coord_ox = round((bb[0] + bb[2]) * 0.5, 2)
        coord_oy = round((bb[1] + bb[3]) * 0.5, 2)
        coords = bytearray(seg_total * 8)
        attrs = bytearray(seg_total * 4)
        dims = bytearray(seg_total * 4)
        env = bytearray(seg_total * 4)
        pack_h4 = struct.Struct("<hhhh").pack_into
        pack_u2u2 = struct.Struct("<HH").pack_into
        idx = 0
        for ld, segs in filtered_layers:
            lh_fb = ld["height"] if (ld["height"] and ld["height"] >= 0.06) else default_lh
            for s in segs:
                qx0 = max(-32767, min(32767, int(round((s[SEG_X0] - coord_ox) * 100.0))))
                qy0 = max(-32767, min(32767, int(round((s[SEG_Y0] - coord_oy) * 100.0))))
                qx1 = max(-32767, min(32767, int(round((s[SEG_X1] - coord_ox) * 100.0))))
                qy1 = max(-32767, min(32767, int(round((s[SEG_Y1] - coord_oy) * 100.0))))
                pack_h4(coords, idx * 8, qx0, qy0, qx1, qy1)
                aoff = idx * 4
                attrs[aoff] = FEAT_INDEX.get(s[SEG_FEAT], 255)
                attrs[aoff + 1] = max(0, min(255, int(s[SEG_FIL])))
                attrs[aoff + 2] = max(0, min(255, int(round(((s[SEG_SPEED] - sp_lo) / sp_span) * 255.0))))
                attrs[aoff + 3] = max(0, min(255, int(round(((s[SEG_FLOW] - fl_lo) / fl_span) * 255.0))))
                w_mm = s[SEG_W] or 0.42
                w_code = max(1, min(16383, int(round(w_mm * 100.0))))
                denom = w_mm * s[SEG_SPEED]
                phys_h = max(0.06, min(0.80, s[SEG_FLOW] / denom / 0.90)) if (denom > 1e-4 and s[SEG_FLOW] > 1e-4) else max(0.06, min(0.80, lh_fb))
                h_lo = min(h_lo, phys_h); h_hi = max(h_hi, phys_h)
                h_code = max(1, min(255, int(round(phys_h * 200.0))))
                pack_u2u2(dims, idx * 4, w_code, h_code)
                pack_u2u2(env, idx * 4, max(0, min(65535, int(round(s[SEG_TEMP] * 10.0)))), max(0, min(1000, int(round(s[SEG_FAN] * 10.0)))))
                idx += 1
        if h_lo > h_hi:
            h_lo, h_hi = 0.08, 0.24
        hdr = {
            "layers": layers_meta,
            "seg_total": seg_total,
            "raw_seg_total": raw_seg_total,
            "simplified": tol_mm > 0.0,
            "simplify_tol_mm": tol_mm,
            "coords_fmt": "i16_001",
            "coord_origin": [coord_ox, coord_oy],
            "has_open_shell": _has_open_shell_config(p.get("config")),
            "seam_total": 0,
            "bbox": [round(v, 2) for v in bb],
            "align_offset": [0.0, 0.0],
            "speed_range": [round(sp_lo, 1), round(sp_hi, 1)],
            "flow_range": [round(fl_lo, 1), round(fl_hi, 1)],
            "temp_range": [round(t_lo, 1), round(t_hi, 1)],
            "fan_range": [round(f_lo, 1), round(f_hi, 1)],
            "height_range": [round(h_lo, 3), round(h_hi, 3)],
            "width_range": [round(w_lo, 2), round(w_hi, 2)],
            "feat_names": FEAT_LIST,
            "feat_colors": FEAT_HEX,
            "filament_colours": p["config"].get("filament_colour") or ["#DCDCDC", "#50AFFF", "#FF9137", "#4BDC82"],
            "filament_types": p["config"].get("filament_type") or [],
            "filament_vendors": p["config"].get("filament_vendor") or [],
        }
        hdr_bytes = json.dumps(hdr, separators=(",", ":")).encode("utf-8")
        pad = (-len(hdr_bytes)) & 3
        hdr_padded = hdr_bytes + (b" " * pad)
        return struct.pack("<I", len(hdr_padded)) + hdr_padded + bytes(coords) + bytes(attrs) + bytes(dims) + bytes(env)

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
        return {
            "ok": True,
            "printer": next((x for x in self.printer_mgr.list_public() if x["id"] == pid), None),
            "printers": self.printer_mgr.list_public(),
            "status": status,
            "job": job,
            "active_3d": active_3d,
            "camera": {
                "snapshot_url": f"/api/printers/{urllib.parse.quote(pid, safe='')}/camera/snapshot",
                "stream_url": f"/api/printers/{urllib.parse.quote(pid, safe='')}/camera/stream",
                "available": bool(pr.get("gateway_url")),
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


class _PayloadTooLargeError(Exception):
    """Raised when an HTTP request body exceeds the configured size limit."""


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def handle(self):
        try:
            super().handle()
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            pass

    def _accepts_gzip(self):
        ae = self.headers.get("Accept-Encoding") or ""
        return "gzip" in ae.lower()

    def _send_json(self, code, obj, cache_control="no-store"):
        body = json.dumps(obj, separators=(",", ":"), default=str).encode("utf-8")
        use_gz = self._accepts_gzip() and len(body) > 8192
        if use_gz:
            body = gzip.compress(body, compresslevel=4)
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        if use_gz:
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Vary", "Accept-Encoding")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache_control)
        self.end_headers()
        self.wfile.write(body)

    def _send_bytes(self, code, data, ctype="application/octet-stream", pre_gzip=None, cache_control="no-store"):
        use_gz = self._accepts_gzip() and (pre_gzip is not None or len(data) > 16384)
        body = pre_gzip if (use_gz and pre_gzip is not None) else (gzip.compress(data, compresslevel=4) if use_gz else data)
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        if use_gz:
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Vary", "Accept-Encoding")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache_control)
        self.end_headers()
        self.wfile.write(body)

    MAX_JSON_BODY_BYTES = 16 * 1024 * 1024
    MAX_UPLOAD_BODY_BYTES = 256 * 1024 * 1024

    def _read_body(self, max_bytes=None):
        self._body_read = True
        raw_cl = self.headers.get("Content-Length")
        if raw_cl is None or str(raw_cl).strip() == "":
            n = 0
        else:
            try:
                n = int(str(raw_cl).strip())
            except ValueError:
                raise ValueError("invalid Content-Length")
            if n < 0:
                raise ValueError("negative Content-Length")
        limit = self.MAX_JSON_BODY_BYTES if max_bytes is None else int(max_bytes)
        if n > limit:
            self.close_connection = True
            raise _PayloadTooLargeError("request body exceeds %d bytes limit" % limit)
        return self.rfile.read(n) if n > 0 else b""

    def _drain_unread_body(self):
        if getattr(self, "_body_read", False):
            return
        self._body_read = True
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except (TypeError, ValueError):
            n = 0
        if n > 0:
            if n <= 65536:
                try:
                    self.rfile.read(n)
                except OSError:
                    self.close_connection = True
            else:
                self.close_connection = True

    def _read_json(self):
        raw = self._read_body()
        return json.loads(raw) if raw else {}

    def _serve_video_range(self, file_path, head_only=False):
        st = os.stat(file_path)
        size = st.st_size
        etag = '"%x-%x"' % (int(st.st_mtime), size)
        rng = self.headers.get("Range")
        start, end = 0, max(0, size - 1)
        code = 200
        if rng and rng.startswith("bytes="):
            part = rng[6:].split(",")[0].strip()
            s_str, _, e_str = part.partition("-")
            try:
                if s_str:
                    start = int(s_str)
                    end = int(e_str) if e_str else (size - 1)
                elif e_str:
                    length = int(e_str)
                    start = max(0, size - length)
                    end = size - 1
                if start >= size or start < 0:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                end = max(start, min(end, size - 1))
                code = 206
            except ValueError:
                start, end, code = 0, max(0, size - 1), 200
        length = ((end - start) + 1) if size > 0 else 0
        self.send_response(code)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(length))
        self.send_header("ETag", etag)
        self.send_header("Last-Modified", self.date_time_string(st.st_mtime))
        if code == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Cache-Control", "private, max-age=3600")
        self.end_headers()
        if head_only or length <= 0:
            return
        with open(file_path, "rb") as fh:
            fh.seek(start)
            rem = length
            while rem > 0:
                chunk = fh.read(min(65536, rem))
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError, OSError):
                    self.close_connection = True
                    break
                rem -= len(chunk)

    def do_HEAD(self):
        u = urllib.parse.urlsplit(self.path)
        p = u.path
        if p.startswith("/api/videos/") and p.endswith(".mp4"):
            rel = p[len("/api/videos/"):-len(".mp4")]
            parts_v = [urllib.parse.unquote(x) for x in rel.split("/") if x]
            if len(parts_v) == 2:
                fpath = HUB.video_mgr.resolve_clip_path(parts_v[0], parts_v[1])
                if fpath:
                    self._serve_video_range(fpath, head_only=True)
                    return
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if p.startswith("/api/videos/") and p.endswith(".jpg"):
            rel = p[len("/api/videos/"):-len(".jpg")]
            parts_v = [urllib.parse.unquote(x) for x in rel.split("/") if x]
            if len(parts_v) == 2:
                fpath = HUB.video_mgr.resolve_poster_path(parts_v[0], parts_v[1])
                if fpath:
                    st = os.stat(fpath)
                    self.send_response(200)
                    self.send_header("Content-Type", "image/jpeg")
                    self.send_header("Content-Length", str(st.st_size))
                    self.send_header("Cache-Control", "private, max-age=3600")
                    self.end_headers()
                    return
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self.send_response(404)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _proxy_camera_stream(self, pr):
        url = HUB.printer_mgr.camera_stream_url(pr)
        if not url:
            self._send_json(404, {"ok": False, "error": "camera stream unavailable"})
            return
        try:
            req = urllib.request.Request(url, method="GET")
            with urllib.request.urlopen(req, timeout=10.0) as resp:
                ctype = resp.headers.get("Content-Type") or "multipart/x-mixed-replace; boundary=frame"
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Accel-Buffering", "no")
                self.end_headers()
                while True:
                    chunk = resp.read(16384)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:
            try:
                self._send_json(502, {"ok": False, "error": str(e)[:160]})
            except Exception:
                pass
        self.close_connection = True

    def _serve_static(self, rel_path):
        rel = rel_path.lstrip("/") or "index.html"
        web_root = os.path.realpath(WEB_DIR)
        target = os.path.realpath(os.path.join(web_root, rel))
        try:
            in_root = os.path.commonpath([web_root, target]) == web_root
        except ValueError:
            in_root = False
        if not in_root or not os.path.isfile(target):
            self._send_json(404, {"ok": False, "error": "not found"})
            return
        ctype, _ = mimetypes.guess_type(target)
        if target.endswith(".js"):
            ctype = "application/javascript; charset=utf-8"
        elif target.endswith(".css"):
            ctype = "text/css; charset=utf-8"
        elif target.endswith(".html"):
            ctype = "text/html; charset=utf-8"
        elif target.endswith(".webmanifest"):
            ctype = "application/manifest+json; charset=utf-8"
        self._send_bytes(200, open(target, "rb").read(), ctype or "application/octet-stream")

    def do_GET(self):
        u = urllib.parse.urlsplit(self.path)
        p = u.path
        qs = urllib.parse.parse_qs(u.query)

        if p == "/health":
            st = HUB.snapshot_state()
            self._send_json(200, {"ok": True, "pid": os.getpid(), "clients": st["clients"],
                                  "mode": st["mode"], "file": st["file"]})
            return
        if p == "/api/state":
            self._send_json(200, HUB.snapshot_state())
            return
        if p == "/api/events":
            q = HUB.subscribe()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "keep-alive")
            self.end_headers()
            try:
                init = "event: state\ndata: %s\n\n" % json.dumps(HUB.snapshot_state(), separators=(",", ":"))
                self.wfile.write(init.encode("utf-8"))
                self.wfile.flush()
                while True:
                    try:
                        msg = q.get(timeout=15)
                        self.wfile.write(msg.encode("utf-8"))
                    except queue.Empty:
                        self.wfile.write(b": keepalive\n\n")
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass
            finally:
                HUB.unsubscribe(q)
            return
        if p == "/api/slice/meta":
            pl_q = qs.get("plate_id", [None])[0]
            meta = HUB.slice_meta(plate_id=pl_q)
            cc = "private, max-age=604800, immutable" if (meta and qs.get("v")) else "no-store"
            self._send_json(200 if meta else 404, meta or {"ok": False, "error": "no slice loaded"}, cache_control=cc)
            return
        if p == "/api/slice/3d":
            pl_q = qs.get("plate_id", [None])[0]
            buf = HUB.slice_3d_payload(plate_id=pl_q)
            if buf is None:
                self._send_json(404, {"ok": False, "error": "no slice loaded"})
            else:
                gz_buf = getattr(HUB, "_slice_3d_gz_cache", None)
                if getattr(HUB, "_slice_3d_gz_src", None) is not buf:
                    gz_buf = gzip.compress(buf, compresslevel=4)
                    HUB._slice_3d_gz_src = buf
                    HUB._slice_3d_gz_cache = gz_buf
                cc = "private, max-age=604800, immutable" if qs.get("v") else "no-store"
                self._send_bytes(200, buf, "application/octet-stream", pre_gzip=gz_buf, cache_control=cc)
            return
        if p == "/api/telemetry/recent":
            lim = int(qs.get("limit", ["50"])[0] or 50)
            self._send_json(200, {"ok": True, "events": HUB.recent_telemetry(limit=lim)})
            return
        if p == "/api/slice/region":
            try:
                rx0 = float(qs.get("x0", ["0"])[0])
                ry0 = float(qs.get("y0", ["0"])[0])
                rx1 = float(qs.get("x1", ["256"])[0])
                ry1 = float(qs.get("y1", ["256"])[0])
                lmin = int(qs.get("lmin", ["0"])[0])
                lmax = int(qs.get("lmax", ["999999"])[0])
                max_segs = int(qs.get("max_segs", ["240000"])[0])
                inc_int = (qs.get("interior", ["1"])[0] not in ("0", "false", "no"))
                cam_pos = None
                cam_dir = None
                cam_right = None
                cam_up = None
                fov_deg = None
                aspect = None
                if "cx" in qs and "cy" in qs and "cz" in qs:
                    cam_pos = (float(qs["cx"][0]), float(qs["cy"][0]), float(qs["cz"][0]))
                if "dx" in qs and "dy" in qs and "dz" in qs:
                    cam_dir = (float(qs["dx"][0]), float(qs["dy"][0]), float(qs["dz"][0]))
                if "rx" in qs and "ry" in qs and "rz" in qs:
                    cam_right = (float(qs["rx"][0]), float(qs["ry"][0]), float(qs["rz"][0]))
                if "ux" in qs and "uy" in qs and "uz" in qs:
                    cam_up = (float(qs["ux"][0]), float(qs["uy"][0]), float(qs["uz"][0]))
                if "fov" in qs:
                    fov_deg = float(qs["fov"][0])
                if "asp" in qs:
                    aspect = float(qs["asp"][0])
                cam_near = float(qs.get("near", ["0"])[0])
            except ValueError:
                self._send_json(400, {"ok": False, "error": "invalid region parameters"})
                return
            buf = HUB.slice_region_3d_payload(
                rx0, ry0, rx1, ry1, lmin, lmax,
                max_segs=max_segs, include_interior=inc_int,
                cam_pos=cam_pos, cam_dir=cam_dir,
                cam_right=cam_right, cam_up=cam_up,
                fov_deg=fov_deg, aspect=aspect, cam_near=cam_near,
            )
            if buf is None:
                self._send_json(404, {"ok": False, "error": "no slice loaded"})
            else:
                self._send_bytes(200, buf, "application/octet-stream")
            return
        if p.startswith("/api/slice/layer/") and p.endswith("/3d"):
            mid = p[len("/api/slice/layer/"):-len("/3d")]
            try:
                ln = int(mid)
            except ValueError:
                self._send_json(400, {"ok": False, "error": "invalid layer number"})
                return
            buf = HUB.slice_layer_3d_payload(ln)
            if buf is None:
                self._send_json(404, {"ok": False, "error": "layer not found"})
            else:
                self._send_bytes(200, buf, "application/octet-stream")
            return
        if p.startswith("/api/slice/layer/") and p.endswith("/gcode"):
            mid = p[len("/api/slice/layer/"):-len("/gcode")]
            try:
                ln = int(mid)
            except ValueError:
                self._send_json(400, {"ok": False, "error": "invalid layer number"})
                return
            data = HUB.slice_layer_gcode(ln)
            self._send_json(200 if data else 404, data or {"ok": False, "error": "layer gcode not found"})
            return
        if p.startswith("/api/slice/layer/"):
            try:
                ln = int(p.rsplit("/", 1)[-1])
            except ValueError:
                self._send_json(400, {"ok": False, "error": "invalid layer number"})
                return
            inc_supp = (qs.get("support", ["0"])[0] in ("1", "true", "yes"))
            data = HUB.slice_layer_payload(ln, include_support=inc_supp)
            self._send_json(200 if data else 404, data or {"ok": False, "error": "layer not found"})
            return
        if p == "/api/projects/recent":
            self._send_json(200, HUB.list_recent_projects())
            return
        if p == "/api/fs/list":
            raw_path = qs.get("path", [None])[0]
            try:
                self._send_json(200, HUB.fs_list(raw_path))
            except (FileNotFoundError, ValueError) as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
            return
        if p == "/api/fs/favorites":
            with HUB.lock:
                favs = [dict(f) for f in HUB.favorite_folders[:HUB.MAX_FAVORITE_FOLDERS]]
            self._send_json(200, {"ok": True, "favorites": favs, "max_favorites": HUB.MAX_FAVORITE_FOLDERS})
            return
        if p == "/api/assembly/meta":
            meta = HUB.assembly_meta()
            cc = "private, max-age=604800, immutable" if (meta and qs.get("v")) else "no-store"
            self._send_json(200 if meta else 404, meta or {"ok": False, "error": "no assembly loaded"}, cache_control=cc)
            return
        if p.startswith("/api/assembly/mesh/"):
            pid = urllib.parse.unquote(p[len("/api/assembly/mesh/"):])
            buf = HUB.assembly_buffer(pid)
            if buf is None:
                self._send_json(404, {"ok": False, "error": "part buffer not found"})
            else:
                cc = "private, max-age=604800, immutable" if qs.get("v") else "no-store"
                self._send_bytes(200, buf, "application/octet-stream", pre_gzip=HUB.get_pre_gzip(buf), cache_control=cc)
            return
        if p == "/api/print/meta":
            pl_q = qs.get("plate_id", [None])[0]
            meta = HUB.print_meta(plate_id=pl_q)
            cc = "private, max-age=604800, immutable" if (meta and qs.get("v")) else "no-store"
            self._send_json(200 if meta else 404, meta or {"ok": False, "error": "no print plate mesh loaded"}, cache_control=cc)
            return
        if p.startswith("/api/print/mesh/"):
            pid = urllib.parse.unquote(p[len("/api/print/mesh/"):])
            pl_q = qs.get("plate_id", [None])[0]
            buf = HUB.print_buffer(pid, plate_id=pl_q)
            if buf is None:
                self._send_json(404, {"ok": False, "error": "plate mesh buffer not found"})
            else:
                cc = "private, max-age=604800, immutable" if qs.get("v") else "no-store"
                self._send_bytes(200, buf, "application/octet-stream", pre_gzip=HUB.get_pre_gzip(buf), cache_control=cc)
            return
        if p.startswith("/api/plates/") and p.endswith("/thumb"):
            pl_id = urllib.parse.unquote(p[len("/api/plates/"):-len("/thumb")])
            png = HUB.plate_thumb(pl_id)
            if png is None:
                self._send_json(404, {"ok": False, "error": "thumbnail not found"})
            else:
                cc = "private, max-age=3600, immutable" if qs.get("v") else "no-store"
                self._send_bytes(200, png, "image/png", cache_control=cc)
            return
        if p == "/api/assembly/gltf":
            meta = HUB.assembly_meta()
            if not meta or meta["format"] != "gltf":
                self._send_json(404, {"ok": False, "error": "no gltf loaded"})
                return
            ctype = "model/gltf-binary" if meta["file"].lower().endswith(".glb") else "model/gltf+json"
            self._send_bytes(200, open(meta["file"], "rb").read(), ctype)
            return
        if p == "/api/filaments":
            refresh = (qs.get("refresh", ["0"])[0] == "1")
            cat = HUB.get_catalog(refresh=refresh)
            self._send_json(200, {
                "ok": True,
                "ams": filaments.load_ams_spools(),
                "my_spools": filaments.load_my_spools(),
                "catalog": cat,
            })
            return
        if p == "/api/filaments/profiles":
            mat = (qs.get("material", ["ALL"])[0] or "ALL")
            profs = filaments.load_bambu_profiles(material=mat)
            slim = [
                {k: v for k, v in pr.items() if k != "resolved"}
                for pr in profs
            ]
            self._send_json(200, {"ok": True, "material": mat, "count": len(slim), "profiles": slim})
            return
        if p == "/api/plates/violations":
            pl_id = (qs.get("plate_id", [""])[0] or None)
            self._send_json(200, {"ok": True, "violations": HUB.get_plate_violations(pl_id)})
            return
        if p == "/api/printers":
            self._send_json(200, {
                "ok": True,
                "selected_printer_id": HUB.orchestrator.selected_printer_id,
                "owned_wake_printers": sorted(HUB.orchestrator.owned_wake_printers),
                "printers": HUB.printer_mgr.list_public(),
            })
            return
        if p.startswith("/api/printers/") and p.endswith("/status"):
            pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/status")])
            pr = HUB.printer_mgr.get(pr_id)
            st = HUB.printer_mgr.get_status(pr, include_plug=True)
            job = HUB.orchestrator.reconcile_job_with_status(pr["id"], st)
            self._send_json(200, {"ok": True, "status": st, "job": job})
            return
        if p.startswith("/api/printers/") and p.endswith("/dashboard"):
            pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/dashboard")])
            self._send_json(200, HUB.get_printer_dashboard(pr_id))
            return
        if p.startswith("/api/printers/") and p.endswith("/camera/snapshot"):
            pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/camera/snapshot")])
            pr = HUB.printer_mgr.get(pr_id)
            jpg, stamp = HUB.printer_mgr.fetch_camera_snapshot(pr)
            if not jpg:
                self._send_json(404, {"ok": False, "error": "no camera frame"})
                return
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Content-Length", str(len(jpg)))
            if stamp:
                self.send_header("X-Camera-Timestamp", str(stamp))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(jpg)
            return
        if p.startswith("/api/printers/") and p.endswith("/camera/stream"):
            pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/camera/stream")])
            pr = HUB.printer_mgr.get(pr_id)
            self._proxy_camera_stream(pr)
            return
        if p.startswith("/api/printers/") and p.endswith("/active-slice3d"):
            pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/active-slice3d")])
            blob = HUB.get_active_print_3d(pr_id, kind="slice3d")
            if blob is None:
                self._send_json(404, {"ok": False, "error": "no active print slice3d"})
                return
            self._send_bytes(200, blob, "application/octet-stream", pre_gzip=HUB.get_pre_gzip(blob))
            return
        if p.startswith("/api/printers/") and p.endswith("/active-mesh"):
            pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/active-mesh")])
            meta = HUB.get_active_print_3d(pr_id, kind="mesh_meta")
            if meta is None:
                self._send_json(404, {"ok": False, "error": "no active print mesh"})
                return
            self._send_json(200, meta)
            return
        if p.startswith("/api/printers/") and "/active-mesh-part/" in p:
            head, pid_enc = p.split("/active-mesh-part/", 1)
            pr_id = urllib.parse.unquote(head[len("/api/printers/"):])
            part_id = urllib.parse.unquote(pid_enc)
            buf = HUB.get_active_print_3d(pr_id, kind="mesh_part", part_id=part_id)
            if buf is None:
                self._send_json(404, {"ok": False, "error": "no active print mesh part"})
                return
            self._send_bytes(200, buf, "application/octet-stream", pre_gzip=HUB.get_pre_gzip(buf))
            return
        if p.startswith("/api/printers/") and p.endswith("/auto-power"):
            pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/auto-power")])
            self._send_json(200, {"ok": True, "auto_power": HUB.auto_power.get_state(pr_id)})
            return
        if p.startswith("/api/printers/") and p.endswith("/videos"):
            pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/videos")])
            self._send_json(200, {
                "ok": True,
                "video": HUB.video_mgr.get_status(pr_id),
                "clips": HUB.video_mgr.list_clips(pr_id, limit=20),
            })
            return
        if p == "/api/printers/overview":
            pr_list = []
            for pr in HUB.printer_mgr.printers:
                st = HUB.printer_mgr.get_status(pr, include_plug=True)
                pr_list.append({
                    "id": pr["id"],
                    "name": pr["name"],
                    "model": pr.get("model") or "P1S",
                    "asset": pr.get("asset") or "printer-p1s.png",
                    "connected": bool(st.get("connected")),
                    "state": st.get("state") or "UNKNOWN",
                    "stage_label": st.get("stage_label") or "",
                    "progress": st.get("progress"),
                    "busy": bool(st.get("busy")),
                    "drying": bool(st.get("drying")),
                    "plug_state": st.get("plug_state") or "UNKNOWN",
                    "subtask_name": st.get("subtask_name") or "",
                })
            hist_count = len(HUB.video_mgr.list_history(limit=200))
            with HUB.orchestrator.lock:
                has_active_job = any(
                    str(j.get("state") or "") in print_pipeline.NON_TERMINAL_STATES
                    for j in HUB.orchestrator.jobs.values()
                )
            self._send_json(200, {
                "ok": True,
                "selected_printer_id": HUB.orchestrator.selected_printer_id,
                "printers": pr_list,
                "history_count": hist_count,
                "has_active_job": has_active_job,
            })
            return
        if p == "/api/history":
            pr_f = (qs.get("printer_id", [""])[0] or None)
            kind_f = (qs.get("kind", [""])[0] or None)
            try:
                lim = max(1, min(200, int(qs.get("limit", ["50"])[0])))
            except ValueError:
                lim = 50
            items = HUB.video_mgr.list_history(printer_id=pr_f, kind=kind_f, limit=lim)
            self._send_json(200, {
                "ok": True,
                "items": items,
                "printers": HUB.printer_mgr.list_public(),
                "total": len(items),
            })
            return
        if p.startswith("/api/history/"):
            rel = p[len("/api/history/"):]
            parts_h = [urllib.parse.unquote(x) for x in rel.split("/") if x]
            if len(parts_h) == 2:
                detail = HUB.video_mgr.get_history_detail(parts_h[0], parts_h[1])
                if detail:
                    self._send_json(200, {"ok": True, "item": detail})
                    return
            self._send_json(404, {"ok": False, "error": "history item not found"})
            return
        if p.startswith("/api/videos/") and p.endswith(".jpg"):
            rel = p[len("/api/videos/"):-len(".jpg")]
            parts_v = [urllib.parse.unquote(x) for x in rel.split("/") if x]
            if len(parts_v) == 2:
                fpath = HUB.video_mgr.resolve_poster_path(parts_v[0], parts_v[1])
                if fpath:
                    self._send_bytes(200, open(fpath, "rb").read(), "image/jpeg", cache_control="private, max-age=3600")
                    return
            self._send_json(404, {"ok": False, "error": "poster not found"})
            return
        if p.startswith("/api/videos/") and p.endswith(".mp4"):
            rel = p[len("/api/videos/"):-len(".mp4")]
            parts_v = [urllib.parse.unquote(x) for x in rel.split("/") if x]
            if len(parts_v) == 2:
                fpath = HUB.video_mgr.resolve_clip_path(parts_v[0], parts_v[1])
                if fpath:
                    self._serve_video_range(fpath)
                    return
            self._send_json(404, {"ok": False, "error": "video clip not found"})
            return
        if p == "/api/print/context":
            pl_id = (qs.get("plate_id", [""])[0] or None)
            pr_id = (qs.get("printer_id", [""])[0] or None)
            self._send_json(200, HUB.get_print_context(plate_id=pl_id, printer_id=pr_id))
            return
        if p == "/api/print/job":
            pr_id = (qs.get("printer_id", [""])[0] or None)
            self._send_json(200, {"ok": True, "job": HUB.orchestrator.get_job(pr_id)})
            return
        self._serve_static(p)

    def do_POST(self):
        self._body_read = False
        u = urllib.parse.urlsplit(self.path)
        p = u.path
        qs = urllib.parse.parse_qs(u.query)

        try:
            if p == "/api/telemetry":
                self._send_json(200, HUB.record_telemetry(self._read_json()))
                return
            if p == "/api/open":
                body = self._read_json()
                st = HUB.open_file(
                    body["file"], mode=body.get("mode"), plate=body.get("plate"),
                    world=body.get("world"), append_plate=bool(body.get("append_plate")),
                )
                self._send_json(200, {"ok": True, "state": st})
                return
            if p == "/api/projects/open":
                body = self._read_json()
                st = HUB.open_file(
                    body["path"],
                    world=body.get("world") or "print",
                    append_plate=bool(body.get("append", True)),
                    resume_working=bool(body.get("resume_working", True)),
                )
                self._send_json(200, {"ok": True, "state": st})
                return
            if p == "/api/projects/close":
                body = self._read_json()
                self._send_json(200, HUB.close_project(body.get("project_id")))
                return
            if p == "/api/projects/revert":
                body = self._read_json()
                self._send_json(200, HUB.revert_project(body.get("project_id")))
                return
            if p == "/api/projects/rename":
                body = self._read_json()
                self._send_json(200, HUB.rename_project(body.get("project_id"), body.get("name")))
                return
            if p == "/api/fs/favorites":
                body = self._read_json()
                self._send_json(200, HUB.fs_add_favorite(body.get("path"), label=body.get("label")))
                return
            if p == "/api/plates/select":
                body = self._read_json()
                st = HUB.select_plate(body["plate_id"])
                self._send_json(200, {"ok": True, "state": st})
                return
            if p == "/api/plates/transform":
                self._send_json(200, HUB.plate_edit("transform", self._read_json()))
                return
            if p == "/api/plates/duplicate":
                self._send_json(200, HUB.plate_edit("duplicate", self._read_json()))
                return
            if p == "/api/plates/move-parts":
                self._send_json(200, HUB.plate_edit("move_parts", self._read_json()))
                return
            if p == "/api/plates/parts/visibility":
                self._send_json(200, HUB.plate_edit("visibility", self._read_json()))
                return
            if p == "/api/plates/parts/delete":
                self._send_json(200, HUB.plate_edit("delete_parts", self._read_json()))
                return
            if p == "/api/plates/create":
                self._send_json(200, HUB.plate_edit("create_plate", self._read_json()))
                return
            if p == "/api/plates/delete-bulk":
                body = self._read_json()
                self._send_json(200, HUB.remove_plates(body.get("plate_ids") or []))
                return
            if p == "/api/plates/merge":
                self._send_json(200, HUB.plate_edit("merge", self._read_json()))
                return
            if p == "/api/plates/consolidate":
                self._send_json(200, HUB.plate_edit("consolidate", self._read_json()))
                return
            if p == "/api/plates/autofix":
                self._send_json(200, HUB.plate_edit("autofix", self._read_json()))
                return
            if p == "/api/plates/bed-type":
                self._send_json(200, HUB.plate_edit("bed_type", self._read_json()))
                return
            if p == "/api/plates/undo":
                self._send_json(200, HUB.plate_edit("undo", self._read_json()))
                return
            if p == "/api/plates/redo":
                self._send_json(200, HUB.plate_edit("redo", self._read_json()))
                return
            if p == "/api/plates/flush":
                body = self._read_json()
                try:
                    self._send_json(200, HUB.flush_plate(body.get("plate_id")))
                except Exception as exc:
                    st = HUB.snapshot_state()
                    self._send_json(500, {"ok": False, "error": str(exc), "save_status": st.get("save_status"), "state": st})
                return
            if p == "/api/slice/run":
                self._send_json(200, HUB.start_background_slice(self._read_json()))
                return
            if p == "/api/slice/cancel":
                body = self._read_json()
                self._send_json(200, HUB.orchestrator.cancel_slice(
                    plate_id=body.get("plate_id"),
                    cancel_all=bool(body.get("all", False)),
                ))
                return
            if p == "/api/slice/prioritize":
                body = self._read_json()
                self._send_json(200, HUB.orchestrator.prioritize_slice(body.get("plate_id")))
                return
            if p == "/api/print/start":
                self._send_json(200, HUB.start_print_job(self._read_json()))
                return
            if p == "/api/print/cancel":
                body = self._read_json()
                self._send_json(200, HUB.orchestrator.cancel_print(body.get("printer_id")))
                return
            if p == "/api/print/dismiss":
                body = self._read_json()
                self._send_json(200, HUB.orchestrator.dismiss_job(body.get("printer_id")))
                return
            if p == "/api/print/manual-pick":
                body = self._read_json()
                pl_id = body.get("plate_id") or HUB.state.get("active_plate_id") or ""
                with HUB.lock:
                    HUB._manual_ams_picks.setdefault(pl_id, {})[str(body["model_idx"])] = str(body["slot"]).upper()
                self._send_json(200, HUB.get_print_context(plate_id=pl_id, printer_id=body.get("printer_id")))
                return
            if p.startswith("/api/printers/") and p.endswith("/wake"):
                self._read_json()
                pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/wake")])
                self._send_json(200, HUB.orchestrator.wake_printer(pr_id))
                return
            if p.startswith("/api/printers/") and p.endswith("/select"):
                pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/select")])
                body = self._read_json()
                self._send_json(200, HUB.orchestrator.select_printer(pr_id, wake_new=bool(body.get("wake", True))))
                return
            if p.startswith("/api/printers/") and p.endswith("/cycle-plug"):
                self._read_json()
                pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/cycle-plug")])
                self._send_json(200, HUB.orchestrator.cycle_plug(pr_id))
                return
            if p.startswith("/api/printers/") and p.endswith("/control"):
                pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/control")])
                self._send_json(200, HUB.control_printer(pr_id, self._read_json()))
                return
            if p.startswith("/api/printers/") and p.endswith("/auto-power"):
                pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/auto-power")])
                self._send_json(200, {"ok": True, "auto_power": HUB.auto_power.configure(pr_id, self._read_json())})
                return
            if p.startswith("/api/printers/") and p.endswith("/video/config"):
                pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/video/config")])
                body = self._read_json()
                self._send_json(200, {"ok": True, "video": HUB.video_mgr.set_mode(pr_id, body.get("mode"))})
                return
            if p.startswith("/api/printers/") and p.endswith("/ams/override"):
                pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/ams/override")])
                body = self._read_json()
                slot = body["slot"]
                ov = filaments.save_ams_override(pr_id, slot, {
                    "profile_id": body.get("profile_id"),
                    "profile_name": body.get("profile_name"),
                    "material": body.get("material"),
                    "color_hex": body.get("color_hex"),
                    "name": body.get("name"),
                })
                sync_res = None
                if body.get("sync_printer") and not body.get("is_rfid"):
                    pr = HUB.printer_mgr.get(pr_id)
                    sync_res = HUB.printer_mgr.ams_set_best_effort(
                        pr, slot, color_hex=body.get("color_hex"), preset=body.get("profile_name")
                    )
                self._send_json(200, {"ok": True, "override": ov, "sync": sync_res})
                return
            if p == "/api/upload":
                raw_name = urllib.parse.unquote(self.headers.get("X-Filename") or "dropped.3mf")
                safe_name = os.path.basename(raw_name.replace("\\", "/")).strip() or "dropped.3mf"
                ext = os.path.splitext(safe_name)[1].lower()
                if ext not in (".3mf", ".stl", ".obj", ".glb", ".gltf"):
                    self._send_json(400, {"ok": False, "error": "unsupported file type: %s" % (ext or safe_name)})
                    return
                data = self._read_body(max_bytes=self.MAX_UPLOAD_BODY_BYTES)
                if not data:
                    self._send_json(400, {"ok": False, "error": "empty upload"})
                    return
                up_root = os.environ.get("BAM_STATE_DIR") or os.path.join(os.path.expanduser("~"), ".bam-agent")
                up_dir = os.path.join(os.path.abspath(os.path.expanduser(up_root)), "uploads")
                os.makedirs(up_dir, exist_ok=True)
                dest = os.path.join(up_dir, safe_name)
                with open(dest, "wb") as f:
                    f.write(data)
                if ext == ".3mf":
                    try:
                        plate_ops.validate_3mf_zip(dest)
                    except plate_ops.Unsafe3MFError:
                        try:
                            os.remove(dest)
                        except OSError:
                            pass
                        raise
                req_world = (self.headers.get("X-World") or "").strip().lower() or None
                append_pl = (self.headers.get("X-Append-Plate") or "").strip().lower() in ("1", "true", "yes")
                st = HUB.open_file(dest, world=req_world, append_plate=append_pl)
                self._send_json(200, {"ok": True, "state": st})
                return
            if p == "/api/state":
                body = self._read_json()
                src = body.pop("source", "agent")
                st = HUB.update_state(body, source=src)
                self._send_json(200, {"ok": True, "state": st})
                return
            if p == "/api/focus":
                body = self._read_json()
                st = HUB.focus_view(body)
                self._send_json(200, {"ok": True, "state": st})
                return
            if p == "/api/pins":
                body = self._read_json()
                pin = HUB.add_pin(body)
                self._send_json(200, {"ok": True, "pin": pin, "state": HUB.snapshot_state()})
                return
            if p.startswith("/api/pins/"):
                pid = urllib.parse.unquote(p.rsplit("/", 1)[-1])
                body = self._read_json()
                pin, st = HUB.update_pin(pid, body)
                if pin is None:
                    self._send_json(404, {"ok": False, "error": "pin not found"})
                    return
                self._send_json(200, {"ok": True, "pin": pin, "state": st})
                return
            if p == "/api/snapshot":
                cid = self.headers.get("X-Capture-Id") or (qs.get("id", [""])[0])
                png = self._read_body()
                HUB.submit_snapshot(cid, png)
                self._send_json(200, {"ok": True, "bytes": len(png)})
                return
            if p == "/api/see":
                body = self._read_json()
                timeout_s = float(body.get("timeout_s") or 4.0)
                png, st, src = HUB.request_live_capture(timeout_s=timeout_s)
                if png is None:
                    self._send_json(409, {"ok": False, "error": "no browser tab connected and no slice loaded for fallback",
                                          "source": src, "state": st})
                    return
                out_path = body.get("out_path")
                if out_path:
                    ap = os.path.abspath(os.path.expanduser(out_path))
                    os.makedirs(os.path.dirname(ap) or ".", exist_ok=True)
                    with open(ap, "wb") as f:
                        f.write(png)
                    self._send_json(200, {"ok": True, "image": ap, "bytes": len(png), "source": src, "state": st})
                else:
                    self._send_json(200, {
                        "ok": True,
                        "png_b64": base64.b64encode(png).decode("ascii"),
                        "bytes": len(png),
                        "source": src,
                        "state": st,
                    })
                return
            if p == "/api/filaments/spools":
                body = self._read_json()
                action = body.get("action") or "toggle"
                spool = body.get("spool") or {}
                spools = filaments.load_my_spools()
                sid = spool.get("id")
                if action == "remove":
                    spools = [s for s in spools if s["id"] != sid]
                elif action == "add":
                    spools = [s for s in spools if s["id"] != sid] + [spool]
                else:
                    if any(s["id"] == sid for s in spools):
                        spools = [s for s in spools if s["id"] != sid]
                    else:
                        spools.append(spool)
                saved_path = filaments.save_my_spools(spools)
                self._send_json(200, {"ok": True, "path": saved_path, "my_spools": filaments.load_my_spools()})
                return
            if p == "/api/export/palette":
                body = self._read_json()
                st = HUB.snapshot_state()
                pal = st["palette"]
                res = {"ok": True, "palette": pal}
                if body.get("out_json"):
                    jp = os.path.abspath(os.path.expanduser(body["out_json"]))
                    os.makedirs(os.path.dirname(jp) or ".", exist_ok=True)
                    with open(jp, "w", encoding="utf-8") as f:
                        json.dump({"file": st["file"], "palette": pal}, f, indent=2)
                        f.write("\n")
                    res["out_json"] = jp
                if body.get("out_3mf"):
                    if not st["file"] or not st["file"].lower().endswith(".3mf"):
                        self._send_json(400, {"ok": False, "error": "active file is not a .3mf"})
                        return
                    res["export_3mf"] = assembly.export_recolored_3mf(st["file"], pal, body["out_3mf"])
                self._send_json(200, res)
                return
            self._send_json(404, {"ok": False, "error": "unknown endpoint"})
        except _PayloadTooLargeError as e:
            self._send_json(413, {"ok": False, "error": str(e)})
        except (FileNotFoundError, ValueError, KeyError) as e:
            self._send_json(400, {"ok": False, "error": str(e)})
        except Exception as e:  # noqa: BLE001
            self._send_json(500, {"ok": False, "error": str(e)})
        finally:
            self._drain_unread_body()

    def do_DELETE(self):
        self._body_read = False
        try:
            u = urllib.parse.urlsplit(self.path)
            if u.path == "/api/fs/favorites":
                body = self._read_json()
                self._send_json(200, HUB.fs_remove_favorite(body.get("path")))
                return
            if u.path == "/api/projects/recent":
                body = self._read_json()
                self._send_json(200, HUB.remove_recent_project(body.get("path")))
                return
            if u.path.startswith("/api/pins/"):
                pid = u.path.rsplit("/", 1)[-1]
                st = HUB.delete_pin(pid)
                self._send_json(200, {"ok": True, "state": st})
                return
            if u.path.startswith("/api/plates/"):
                pl_id = urllib.parse.unquote(u.path.rsplit("/", 1)[-1])
                st = HUB.remove_plate(pl_id)
                self._send_json(200, {"ok": True, "state": st})
                return
            self._send_json(404, {"ok": False, "error": "unknown endpoint"})
        except _PayloadTooLargeError as e:
            self._send_json(413, {"ok": False, "error": str(e)})
        except (FileNotFoundError, ValueError, KeyError) as e:
            self._send_json(400, {"ok": False, "error": str(e)})
        finally:
            self._drain_unread_body()


class WorkspaceHTTPServer(ThreadingHTTPServer):
    request_queue_size = 128
    daemon_threads = True
    allow_reuse_address = True


def run_server(port=DEFAULT_PORT, initial_file=None, initial_mode=None, host="127.0.0.1", persist_path=DEFAULT_SESSION_PATH):
    srv = WorkspaceHTTPServer((host, port), Handler)
    if initial_file:
        if persist_path:
            HUB._persist_path = persist_path
        HUB.open_file(initial_file, mode=initial_mode)
    elif persist_path:
        HUB._persist_path = persist_path
        with HUB.lock:
            HUB.state["restoring"] = True

        def _bg_restore():
            try:
                HUB.restore_session()
            finally:
                with HUB.lock:
                    HUB.state["restoring"] = False
                    HUB.state["version"] = int(HUB.state.get("version") or 0) + 1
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
