"""HTTP request handler and route dispatch for bam-studio workspace server.

Decoupled from `workspace.server` via explicit hub injection (`make_handler(hub)`
or `Handler` subclass binding `hub` / `_hub_getter`).
"""
import base64
import gzip
import json
import mimetypes
import os
import queue
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler

from workspace import assembly, filaments, threemf

DEFAULT_WEB_DIR = os.path.join(os.path.dirname(os.path.realpath(__file__)), "web")


class _PayloadTooLargeError(Exception):
    """Raised when an HTTP request body exceeds the configured size limit."""


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    MAX_JSON_BODY_BYTES = 16 * 1024 * 1024
    MAX_UPLOAD_BODY_BYTES = 256 * 1024 * 1024

    hub = None
    web_dir = None
    _hub_getter = None
    _web_dir_getter = None

    def _hub(self):
        if self.hub is not None:
            return self.hub
        getter = type(self)._hub_getter
        if getter is not None:
            return getter()
        raise RuntimeError("Handler has no bound WorkspaceHub")

    def _web_dir(self):
        if self.web_dir is not None:
            return self.web_dir
        getter = type(self)._web_dir_getter
        if getter is not None:
            return getter()
        return DEFAULT_WEB_DIR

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

    def _send_bytes(self, code, data, ctype="application/octet-stream", pre_gzip=None, cache_control="no-store", etag=None):
        already_compressed = ctype.startswith(("image/png", "image/jpeg", "image/webp", "video/"))
        use_gz = (not already_compressed) and self._accepts_gzip() and (pre_gzip is not None or len(data) > 16384)
        body = pre_gzip if (use_gz and pre_gzip is not None) else (gzip.compress(data, compresslevel=4) if use_gz else data)
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        if use_gz:
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Vary", "Accept-Encoding")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache_control)
        if etag:
            self.send_header("ETag", etag)
        self.end_headers()
        self.wfile.write(body)

    def _read_body(self, max_bytes=None):
        self._body_read = True
        raw_cl = self.headers.get("Content-Length")
        if raw_cl is None or str(raw_cl).strip() == "":
            n = 0
        else:
            cl_str = str(raw_cl).strip()
            if not (cl_str.isascii() and cl_str.isdigit()):
                self.close_connection = True
                raise ValueError("invalid Content-Length")
            n = int(cl_str)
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
        if rng and rng.strip().lower().startswith("bytes="):
            part = rng.strip()[6:].split(",")[0].strip()
            s_str, _, e_str = part.partition("-")
            try:
                if s_str:
                    start = int(s_str)
                    end = int(e_str) if e_str else (size - 1)
                elif e_str:
                    length = int(e_str)
                    if length <= 0:
                        start, end = size, size - 1
                    else:
                        start = max(0, size - length)
                        end = size - 1
                else:
                    start, end = size, size - 1
                if start >= size or start < 0 or end < start:
                    self.send_response(416)
                    self.send_header("Accept-Ranges", "bytes")
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                end = min(end, size - 1)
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
        hub = self._hub()
        u = urllib.parse.urlsplit(self.path)
        p = u.path
        if p.startswith("/api/videos/") and p.endswith(".mp4"):
            rel = p[len("/api/videos/"):-len(".mp4")]
            parts_v = [urllib.parse.unquote(x) for x in rel.split("/") if x]
            if len(parts_v) == 2:
                fpath = hub.video_mgr.resolve_clip_path(parts_v[0], parts_v[1])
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
                fpath = hub.video_mgr.resolve_poster_path(parts_v[0], parts_v[1])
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

    def _proxy_camera_stream(self, pr, cam=None):
        hub = self._hub()
        url = hub.printer_mgr.camera_stream_url(pr, cam=cam)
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
        web_root = os.path.realpath(self._web_dir())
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
        cacheable_asset = (
            rel.startswith(("assets/", "vendor/"))
            or target.endswith((".png", ".jpg", ".jpeg", ".webp", ".svg", ".ico"))
        )
        etag = None
        cache_control = "no-store"
        if cacheable_asset:
            st = os.stat(target)
            etag = '"%x-%x"' % (int(st.st_mtime), st.st_size)
            cache_control = "public, max-age=86400"
            if self.headers.get("If-None-Match") == etag:
                self.send_response(304)
                self.send_header("Cache-Control", cache_control)
                self.send_header("ETag", etag)
                self.end_headers()
                return
        with open(target, "rb") as fh:
            data = fh.read()
        self._send_bytes(200, data, ctype or "application/octet-stream", cache_control=cache_control, etag=etag)

    def do_GET(self):
        hub = self._hub()
        u = urllib.parse.urlsplit(self.path)
        p = u.path
        qs = urllib.parse.parse_qs(u.query)

        if p == "/health":
            st = hub.snapshot_state()
            self._send_json(200, {"ok": True, "pid": os.getpid(), "clients": st["clients"],
                                  "mode": st["mode"], "file": st["file"]})
            return
        if p == "/api/state":
            self._send_json(200, hub.snapshot_state())
            return
        if p == "/api/events":
            q = hub.subscribe()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "keep-alive")
            self.end_headers()
            try:
                init = "event: state\ndata: %s\n\n" % json.dumps(hub.snapshot_state(), separators=(",", ":"))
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
                hub.unsubscribe(q)
            return
        if p == "/api/slice/meta":
            pl_q = qs.get("plate_id", [None])[0]
            meta = hub.slice_meta(plate_id=pl_q)
            cc = "private, max-age=604800, immutable" if (meta and qs.get("v")) else "no-store"
            self._send_json(200 if meta else 404, meta or {"ok": False, "error": "no slice loaded"}, cache_control=cc)
            return
        if p == "/api/slice/3d":
            pl_q = qs.get("plate_id", [None])[0]
            buf = hub.slice_3d_payload(plate_id=pl_q)
            if buf is None:
                self._send_json(404, {"ok": False, "error": "no slice loaded"})
            else:
                gz_buf = hub.get_slice_3d_pre_gzip(buf)
                cc = "private, max-age=604800, immutable" if qs.get("v") else "no-store"
                self._send_bytes(200, buf, "application/octet-stream", pre_gzip=gz_buf, cache_control=cc)
            return
        if p == "/api/telemetry/recent":
            lim = int(qs.get("limit", ["50"])[0] or 50)
            self._send_json(200, {"ok": True, "events": hub.recent_telemetry(limit=lim)})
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
            buf = hub.slice_region_3d_payload(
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
            buf = hub.slice_layer_3d_payload(ln)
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
            data = hub.slice_layer_gcode(ln)
            self._send_json(200 if data else 404, data or {"ok": False, "error": "layer gcode not found"})
            return
        if p.startswith("/api/slice/layer/"):
            try:
                ln = int(p.rsplit("/", 1)[-1])
            except ValueError:
                self._send_json(400, {"ok": False, "error": "invalid layer number"})
                return
            inc_supp = (qs.get("support", ["0"])[0] in ("1", "true", "yes"))
            data = hub.slice_layer_payload(ln, include_support=inc_supp)
            self._send_json(200 if data else 404, data or {"ok": False, "error": "layer not found"})
            return
        if p == "/api/projects/recent":
            self._send_json(200, hub.list_recent_projects())
            return
        if p == "/api/fs/list":
            raw_path = qs.get("path", [None])[0]
            try:
                self._send_json(200, hub.fs_list(raw_path))
            except (FileNotFoundError, ValueError) as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
            return
        if p == "/api/fs/favorites":
            self._send_json(200, hub.fs_list_favorites())
            return
        if p == "/api/assembly/meta":
            meta = hub.assembly_meta()
            cc = "private, max-age=604800, immutable" if (meta and qs.get("v")) else "no-store"
            self._send_json(200 if meta else 404, meta or {"ok": False, "error": "no assembly loaded"}, cache_control=cc)
            return
        if p.startswith("/api/assembly/mesh/"):
            pid = urllib.parse.unquote(p[len("/api/assembly/mesh/"):])
            buf = hub.assembly_buffer(pid)
            if buf is None:
                self._send_json(404, {"ok": False, "error": "part buffer not found"})
            else:
                cc = "private, max-age=604800, immutable" if qs.get("v") else "no-store"
                self._send_bytes(200, buf, "application/octet-stream", pre_gzip=hub.get_pre_gzip(buf), cache_control=cc)
            return
        if p == "/api/print/meta":
            pl_q = qs.get("plate_id", [None])[0]
            meta = hub.print_meta(plate_id=pl_q)
            cc = "private, max-age=604800, immutable" if (meta and qs.get("v")) else "no-store"
            self._send_json(200 if meta else 404, meta or {"ok": False, "error": "no print plate mesh loaded"}, cache_control=cc)
            return
        if p.startswith("/api/print/mesh/"):
            pid = urllib.parse.unquote(p[len("/api/print/mesh/"):])
            pl_q = qs.get("plate_id", [None])[0]
            buf = hub.print_buffer(pid, plate_id=pl_q)
            if buf is None:
                self._send_json(404, {"ok": False, "error": "plate mesh buffer not found"})
            else:
                cc = "private, max-age=604800, immutable" if qs.get("v") else "no-store"
                self._send_bytes(200, buf, "application/octet-stream", pre_gzip=hub.get_pre_gzip(buf), cache_control=cc)
            return
        if p.startswith("/api/plates/") and p.endswith("/thumb"):
            pl_id = urllib.parse.unquote(p[len("/api/plates/"):-len("/thumb")])
            png = hub.plate_thumb(pl_id)
            if png is None:
                self._send_json(404, {"ok": False, "error": "thumbnail not found"})
            else:
                cc = "private, max-age=3600, immutable" if qs.get("v") else "no-store"
                self._send_bytes(200, png, "image/png", cache_control=cc)
            return
        if p == "/api/assembly/gltf":
            meta = hub.assembly_meta()
            if not meta or meta["format"] != "gltf":
                self._send_json(404, {"ok": False, "error": "no gltf loaded"})
                return
            ctype = "model/gltf-binary" if meta["file"].lower().endswith(".glb") else "model/gltf+json"
            with open(meta["file"], "rb") as fh:
                data = fh.read()
            self._send_bytes(200, data, ctype)
            return
        if p == "/api/filaments":
            refresh = (qs.get("refresh", ["0"])[0] == "1")
            cat = hub.get_catalog(refresh=refresh)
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
            self._send_json(200, {"ok": True, "violations": hub.get_plate_violations(pl_id)})
            return
        if p == "/api/printers":
            self._send_json(200, {
                "ok": True,
                "selected_printer_id": hub.orchestrator.selected_printer_id,
                "owned_wake_printers": sorted(hub.orchestrator.owned_wake_printers),
                "printers": hub.printer_mgr.list_public(),
            })
            return
        if p.startswith("/api/printers/") and p.endswith("/status"):
            pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/status")])
            try:
                pr = hub.printer_mgr.get(pr_id)
            except KeyError as e:
                self._send_json(404, {"ok": False, "error": str(e)})
                return
            st = hub.printer_mgr.get_status(pr, include_plug=True)
            job = hub.orchestrator.reconcile_job_with_status(pr["id"], st)
            self._send_json(200, {"ok": True, "status": st, "job": job})
            return
        if p.startswith("/api/printers/") and p.endswith("/dashboard"):
            pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/dashboard")])
            try:
                self._send_json(200, hub.get_printer_dashboard(pr_id))
            except KeyError as e:
                self._send_json(404, {"ok": False, "error": str(e)})
            return
        if p.startswith("/api/printers/") and p.endswith("/camera/snapshot"):
            pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/camera/snapshot")])
            try:
                pr = hub.printer_mgr.get(pr_id)
            except KeyError as e:
                self._send_json(404, {"ok": False, "error": str(e)})
                return
            cam = (qs.get("cam", [""])[0] or None)
            jpg, stamp = hub.printer_mgr.fetch_camera_snapshot(pr, cam=cam)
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
            try:
                pr = hub.printer_mgr.get(pr_id)
            except KeyError as e:
                self._send_json(404, {"ok": False, "error": str(e)})
                return
            cam = (qs.get("cam", [""])[0] or None)
            self._proxy_camera_stream(pr, cam=cam)
            return
        if p.startswith("/api/printers/") and p.endswith("/active-slice3d"):
            pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/active-slice3d")])
            try:
                blob = hub.get_active_print_3d(pr_id, kind="slice3d")
            except KeyError as e:
                self._send_json(404, {"ok": False, "error": str(e)})
                return
            if blob is None:
                self._send_json(404, {"ok": False, "error": "no active print slice3d"})
                return
            self._send_bytes(200, blob, "application/octet-stream", pre_gzip=hub.get_pre_gzip(blob))
            return
        if p.startswith("/api/printers/") and p.endswith("/active-mesh"):
            pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/active-mesh")])
            try:
                meta = hub.get_active_print_3d(pr_id, kind="mesh_meta")
            except KeyError as e:
                self._send_json(404, {"ok": False, "error": str(e)})
                return
            if meta is None:
                self._send_json(404, {"ok": False, "error": "no active print mesh"})
                return
            self._send_json(200, meta)
            return
        if p.startswith("/api/printers/") and "/active-mesh-part/" in p:
            head, pid_enc = p.split("/active-mesh-part/", 1)
            pr_id = urllib.parse.unquote(head[len("/api/printers/"):])
            part_id = urllib.parse.unquote(pid_enc)
            try:
                buf = hub.get_active_print_3d(pr_id, kind="mesh_part", part_id=part_id)
            except KeyError as e:
                self._send_json(404, {"ok": False, "error": str(e)})
                return
            if buf is None:
                self._send_json(404, {"ok": False, "error": "no active print mesh part"})
                return
            self._send_bytes(200, buf, "application/octet-stream", pre_gzip=hub.get_pre_gzip(buf))
            return
        if p.startswith("/api/printers/") and p.endswith("/auto-power"):
            pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/auto-power")])
            self._send_json(200, {"ok": True, "auto_power": hub.auto_power.get_state(pr_id)})
            return
        if p.startswith("/api/printers/") and p.endswith("/videos"):
            pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/videos")])
            self._send_json(200, {
                "ok": True,
                "video": hub.video_mgr.get_status(pr_id),
                "clips": hub.video_mgr.list_clips(pr_id, limit=20),
            })
            return
        if p == "/api/printers/overview":
            pr_list = []
            for pr in hub.printer_mgr.printers:
                st = hub.printer_mgr.get_status(pr, include_plug=True)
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
            hist_count = len(hub.video_mgr.list_history(limit=200))
            has_active_job = hub.orchestrator.has_active_job()
            self._send_json(200, {
                "ok": True,
                "selected_printer_id": hub.orchestrator.selected_printer_id,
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
            items = hub.video_mgr.list_history(printer_id=pr_f, kind=kind_f, limit=lim)
            self._send_json(200, {
                "ok": True,
                "items": items,
                "printers": hub.printer_mgr.list_public(),
                "total": len(items),
            })
            return
        if p.startswith("/api/history/"):
            rel = p[len("/api/history/"):]
            parts_h = [urllib.parse.unquote(x) for x in rel.split("/") if x]
            if len(parts_h) == 2:
                detail = hub.video_mgr.get_history_detail(parts_h[0], parts_h[1])
                if detail:
                    self._send_json(200, {"ok": True, "item": detail})
                    return
            self._send_json(404, {"ok": False, "error": "history item not found"})
            return
        if p.startswith("/api/videos/") and p.endswith(".jpg"):
            rel = p[len("/api/videos/"):-len(".jpg")]
            parts_v = [urllib.parse.unquote(x) for x in rel.split("/") if x]
            if len(parts_v) == 2:
                fpath = hub.video_mgr.resolve_poster_path(parts_v[0], parts_v[1])
                if fpath:
                    with open(fpath, "rb") as fh:
                        data = fh.read()
                    self._send_bytes(200, data, "image/jpeg", cache_control="private, max-age=3600")
                    return
            self._send_json(404, {"ok": False, "error": "poster not found"})
            return
        if p.startswith("/api/videos/") and p.endswith(".mp4"):
            rel = p[len("/api/videos/"):-len(".mp4")]
            parts_v = [urllib.parse.unquote(x) for x in rel.split("/") if x]
            if len(parts_v) == 2:
                fpath = hub.video_mgr.resolve_clip_path(parts_v[0], parts_v[1])
                if fpath:
                    self._serve_video_range(fpath)
                    return
            self._send_json(404, {"ok": False, "error": "video clip not found"})
            return
        if p == "/api/print/context":
            pl_id = (qs.get("plate_id", [""])[0] or None)
            pr_id = (qs.get("printer_id", [""])[0] or None)
            fresh = (qs.get("fresh", ["0"])[0] == "1")
            try:
                self._send_json(200, hub.get_print_context(plate_id=pl_id, printer_id=pr_id, fresh=fresh))
            except KeyError as e:
                self._send_json(404, {"ok": False, "error": str(e)})
            return
        if p == "/api/print/job":
            pr_id = (qs.get("printer_id", [""])[0] or None)
            self._send_json(200, {"ok": True, "job": hub.orchestrator.get_job(pr_id)})
            return
        self._serve_static(p)

    def do_POST(self):
        hub = self._hub()
        self._body_read = False
        u = urllib.parse.urlsplit(self.path)
        p = u.path
        qs = urllib.parse.parse_qs(u.query)
        try:
            if p == "/api/telemetry":
                self._send_json(200, hub.record_telemetry(self._read_json()))
                return
            if p == "/api/open":
                body = self._read_json()
                st = hub.open_file(
                    body["file"], mode=body.get("mode"), plate=body.get("plate"),
                    world=body.get("world"), append_plate=bool(body.get("append_plate")),
                )
                self._send_json(200, {"ok": True, "state": st})
                return
            if p == "/api/projects/open":
                body = self._read_json()
                st = hub.open_file(
                    body["path"],
                    world=body.get("world") or "print",
                    append_plate=bool(body.get("append", True)),
                    resume_working=bool(body.get("resume_working", True)),
                )
                self._send_json(200, {"ok": True, "state": st})
                return
            if p == "/api/projects/close":
                body = self._read_json()
                self._send_json(200, hub.close_project(body.get("project_id")))
                return
            if p == "/api/projects/revert":
                body = self._read_json()
                self._send_json(200, hub.revert_project(body.get("project_id")))
                return
            if p == "/api/projects/rename":
                body = self._read_json()
                self._send_json(200, hub.rename_project(body.get("project_id"), body.get("name")))
                return
            if p == "/api/fs/favorites":
                body = self._read_json()
                self._send_json(200, hub.fs_add_favorite(body.get("path"), label=body.get("label")))
                return
            if p == "/api/plates/select":
                body = self._read_json()
                st = hub.select_plate(body["plate_id"])
                self._send_json(200, {"ok": True, "state": st})
                return
            if p == "/api/plates/transform":
                self._send_json(200, hub.plate_edit("transform", self._read_json()))
                return
            if p == "/api/plates/duplicate":
                self._send_json(200, hub.plate_edit("duplicate", self._read_json()))
                return
            if p == "/api/plates/move-parts":
                self._send_json(200, hub.plate_edit("move_parts", self._read_json()))
                return
            if p == "/api/plates/parts/visibility":
                self._send_json(200, hub.plate_edit("visibility", self._read_json()))
                return
            if p == "/api/plates/parts/delete":
                self._send_json(200, hub.plate_edit("delete_parts", self._read_json()))
                return
            if p == "/api/plates/create":
                self._send_json(200, hub.plate_edit("create_plate", self._read_json()))
                return
            if p == "/api/plates/delete-bulk":
                body = self._read_json()
                self._send_json(200, hub.remove_plates(body.get("plate_ids") or []))
                return
            if p == "/api/plates/merge":
                self._send_json(200, hub.plate_edit("merge", self._read_json()))
                return
            if p == "/api/plates/consolidate":
                self._send_json(200, hub.plate_edit("consolidate", self._read_json()))
                return
            if p == "/api/plates/autofix":
                self._send_json(200, hub.plate_edit("autofix", self._read_json()))
                return
            if p == "/api/plates/bed-type":
                self._send_json(200, hub.plate_edit("bed_type", self._read_json()))
                return
            if p == "/api/plates/prime-tower":
                self._send_json(200, hub.plate_edit("prime_tower", self._read_json()))
                return
            if p == "/api/plates/undo":
                self._send_json(200, hub.plate_edit("undo", self._read_json()))
                return
            if p == "/api/plates/redo":
                self._send_json(200, hub.plate_edit("redo", self._read_json()))
                return
            if p == "/api/plates/flush":
                body = self._read_json()
                try:
                    self._send_json(200, hub.flush_plate(body.get("plate_id")))
                except Exception as exc:
                    st = hub.snapshot_state()
                    self._send_json(500, {"ok": False, "error": str(exc), "save_status": st.get("save_status"), "state": st})
                return
            if p == "/api/slice/run":
                self._send_json(200, hub.start_background_slice(self._read_json()))
                return
            if p == "/api/slice/cancel":
                body = self._read_json()
                self._send_json(200, hub.orchestrator.cancel_slice(
                    plate_id=body.get("plate_id"),
                    cancel_all=bool(body.get("all", False)),
                ))
                return
            if p == "/api/slice/prioritize":
                body = self._read_json()
                self._send_json(200, hub.orchestrator.prioritize_slice(body.get("plate_id")))
                return
            if p == "/api/print/start":
                self._send_json(200, hub.start_print_job(self._read_json()))
                return
            if p == "/api/print/cancel":
                body = self._read_json()
                self._send_json(200, hub.orchestrator.cancel_print(body.get("printer_id")))
                return
            if p == "/api/print/dismiss":
                body = self._read_json()
                self._send_json(200, hub.orchestrator.dismiss_job(body.get("printer_id")))
                return
            if p == "/api/print/manual-pick":
                body = self._read_json()
                if (
                    body.get("model_idx") is None
                    and not body.get("slot_key")
                    and body.get("filament_id") is None
                ):
                    self._send_json(400, {"ok": False, "error": "model_idx, slot_key, or filament_id is required"})
                    return
                ctx = hub.set_manual_ams_pick(
                    plate_id=body.get("plate_id"),
                    model_idx=body.get("model_idx"),
                    slot=body["slot"],
                    printer_id=body.get("printer_id"),
                    slot_key=body.get("slot_key"),
                    filament_id=body.get("filament_id"),
                )
                self._send_json(200, ctx)
                return
            if p.startswith("/api/printers/") and p.endswith("/wake"):
                self._read_json()
                pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/wake")])
                self._send_json(200, hub.orchestrator.wake_printer(pr_id))
                return
            if p.startswith("/api/printers/") and p.endswith("/select"):
                pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/select")])
                body = self._read_json()
                self._send_json(200, hub.orchestrator.select_printer(pr_id, wake_new=bool(body.get("wake", True))))
                return
            if p.startswith("/api/printers/") and p.endswith("/cycle-plug"):
                self._read_json()
                pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/cycle-plug")])
                self._send_json(200, hub.orchestrator.cycle_plug(pr_id))
                return
            if p.startswith("/api/printers/") and p.endswith("/control"):
                pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/control")])
                self._send_json(200, hub.control_printer(pr_id, self._read_json()))
                return
            if p.startswith("/api/printers/") and p.endswith("/auto-power"):
                pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/auto-power")])
                self._send_json(200, {"ok": True, "auto_power": hub.auto_power.configure(pr_id, self._read_json())})
                return
            if p.startswith("/api/printers/") and p.endswith("/video/config"):
                pr_id = urllib.parse.unquote(p[len("/api/printers/"):-len("/video/config")])
                body = self._read_json()
                self._send_json(200, {"ok": True, "video": hub.video_mgr.set_mode(pr_id, body.get("mode"))})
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
                    pr = hub.printer_mgr.get(pr_id)
                    sync_res = hub.printer_mgr.ams_set_best_effort(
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
                        threemf.validate_3mf_zip(dest)
                    except threemf.Unsafe3MFError:
                        try:
                            os.remove(dest)
                        except OSError:
                            pass
                        raise
                req_world = (self.headers.get("X-World") or "").strip().lower() or None
                append_pl = (self.headers.get("X-Append-Plate") or "").strip().lower() in ("1", "true", "yes")
                st = hub.open_file(dest, world=req_world, append_plate=append_pl)
                self._send_json(200, {"ok": True, "state": st})
                return
            if p == "/api/state":
                body = self._read_json()
                src = body.pop("source", "agent")
                st = hub.update_state(body, source=src)
                self._send_json(200, {"ok": True, "state": st})
                return
            if p == "/api/focus":
                body = self._read_json()
                st = hub.focus_view(body)
                self._send_json(200, {"ok": True, "state": st})
                return
            if p == "/api/pins":
                body = self._read_json()
                pin = hub.add_pin(body)
                self._send_json(200, {"ok": True, "pin": pin, "state": hub.snapshot_state()})
                return
            if p.startswith("/api/pins/"):
                pid = urllib.parse.unquote(p.rsplit("/", 1)[-1])
                body = self._read_json()
                pin, st = hub.update_pin(pid, body)
                if pin is None:
                    self._send_json(404, {"ok": False, "error": "pin not found"})
                    return
                self._send_json(200, {"ok": True, "pin": pin, "state": st})
                return
            if p == "/api/snapshot":
                cid = self.headers.get("X-Capture-Id") or (qs.get("id", [""])[0])
                png = self._read_body()
                hub.submit_snapshot(cid, png)
                self._send_json(200, {"ok": True, "bytes": len(png)})
                return
            if p == "/api/see":
                body = self._read_json()
                timeout_s = float(body.get("timeout_s") or 4.0)
                png, st, src = hub.request_live_capture(timeout_s=timeout_s)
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
                st = hub.snapshot_state()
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
        hub = self._hub()
        self._body_read = False
        try:
            u = urllib.parse.urlsplit(self.path)
            if u.path == "/api/fs/favorites":
                body = self._read_json()
                self._send_json(200, hub.fs_remove_favorite(body.get("path")))
                return
            if u.path == "/api/projects/recent":
                body = self._read_json()
                self._send_json(200, hub.remove_recent_project(body.get("path")))
                return
            if u.path.startswith("/api/pins/"):
                pid = u.path.rsplit("/", 1)[-1]
                st = hub.delete_pin(pid)
                self._send_json(200, {"ok": True, "state": st})
                return
            if u.path.startswith("/api/plates/"):
                pl_id = urllib.parse.unquote(u.path.rsplit("/", 1)[-1])
                st = hub.remove_plate(pl_id)
                self._send_json(200, {"ok": True, "state": st})
                return
            self._send_json(404, {"ok": False, "error": "unknown endpoint"})
        except _PayloadTooLargeError as e:
            self._send_json(413, {"ok": False, "error": str(e)})
        except (FileNotFoundError, ValueError, KeyError) as e:
            self._send_json(400, {"ok": False, "error": str(e)})
        finally:
            self._drain_unread_body()


def make_handler(hub=None, web_dir=None, hub_getter=None, web_dir_getter=None):
    """Create a Handler subclass bound to a WorkspaceHub (or dynamic hub getter)."""
    class BoundHandler(Handler):
        pass

    BoundHandler.hub = hub
    BoundHandler.web_dir = web_dir
    BoundHandler._hub_getter = staticmethod(hub_getter) if hub_getter is not None else None
    BoundHandler._web_dir_getter = staticmethod(web_dir_getter) if web_dir_getter is not None else None
    return BoundHandler
