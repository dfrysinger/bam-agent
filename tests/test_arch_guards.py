#!/usr/bin/env python3
"""Automated architecture fitness guards for bam-agent (Slice H6).

Enforces global structural invariants cheaply and deterministically using stdlib
only (plus node and optional deno when installed):
  1. SSOT constants (BED_TYPES, VIEW_SKIP_FEATURES)
  2. workspace/web/styles.css layout & z-index token invariants
  3. Frontend ES module syntax, relative import graph, named exports & no-undef
  4. Hub/Orchestrator lock separation & geometry_sig invariance across XML flush
"""

import ast
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

WEB_DIR = os.path.join(REPO_ROOT, "workspace", "web")
VENDOR_DIR = os.path.join(WEB_DIR, "vendor")
STYLES_CSS = os.path.join(WEB_DIR, "styles.css")

IMPORTMAP_ALLOWLIST = frozenset({
    "three",
    "three/addons/loaders/GLTFLoader.js",
})

BROWSER_DOM_GLOBALS = frozenset({
    "AbortController",
    "Audio",
    "Blob",
    "CSS",
    "CanvasRenderingContext2D",
    "CustomEvent",
    "DOMParser",
    "Event",
    "EventSource",
    "File",
    "FileReader",
    "FormData",
    "HTMLElement",
    "Image",
    "IntersectionObserver",
    "MutationObserver",
    "Path2D",
    "ResizeObserver",
    "TextDecoder",
    "TextEncoder",
    "URL",
    "WebSocket",
    "Worker",
    "XMLHttpRequest",
    "atob",
    "btoa",
    "caches",
    "cancelAnimationFrame",
    "clearInterval",
    "clearTimeout",
    "clients",
    "console",
    "createImageBitmap",
    "crypto",
    "devicePixelRatio",
    "document",
    "fetch",
    "getComputedStyle",
    "history",
    "indexedDB",
    "localStorage",
    "location",
    "matchMedia",
    "navigator",
    "performance",
    "queueMicrotask",
    "requestAnimationFrame",
    "self",
    "sessionStorage",
    "setInterval",
    "setTimeout",
    "window",
})

_JS_COMMENT_OR_STRING_RE = re.compile(
    r"""
    (?P<str>'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`)
    |(?P<block>/\*[\s\S]*?\*/)
    |(?P<line>//[^\n]*)
    """,
    re.VERBOSE,
)

_JS_IMPORT_RE = re.compile(
    r"""
    \bimport\s+
    (?:
      (?P<clause>[^;]+?)\s+from\s+
    )?
    ['"](?P<spec>[^'"]+)['"]
    """,
    re.VERBOSE | re.DOTALL,
)


def _iter_non_vendor_js():
    out = []
    for dirpath, dirnames, filenames in os.walk(WEB_DIR):
        dirnames[:] = sorted(d for d in dirnames if os.path.join(dirpath, d) != VENDOR_DIR)
        for fn in sorted(filenames):
            if fn.endswith(".js"):
                out.append(os.path.join(dirpath, fn))
    return out


def _strip_js_comments(src):
    def _repl(m):
        if m.group("str") is not None:
            return m.group("str")
        # Preserve newlines so line numbers stay meaningful
        return "\n" * m.group(0).count("\n")

    return _JS_COMMENT_OR_STRING_RE.sub(_repl, src)


def _extract_js_exports(src):
    """Extract top-level exported symbol names from an ES module."""
    clean = _strip_js_comments(src)
    exported = set()

    # export [async] function NAME | export class NAME | export const/let/var NAME
    for m in re.finditer(
        r"\bexport\s+(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)",
        clean,
    ):
        exported.add(m.group(1))

    # export default ...
    if re.search(r"\bexport\s+default\b", clean):
        exported.add("default")

    # export { a, b as c } [from '...']
    for m in re.finditer(r"\bexport\s*\{([^}]*)\}", clean, re.DOTALL):
        for item in m.group(1).split(","):
            tok = item.strip()
            if not tok:
                continue
            parts = re.split(r"\s+as\s+", tok)
            exported.add(parts[-1].strip())

    return exported


def _iter_css_rule_blocks(css_no_comments):
    """Yield (selector_header, declaration_body) for every style rule (including inside @media/@supports)."""
    i = 0
    n = len(css_no_comments)
    while i < n:
        brace = css_no_comments.find("{", i)
        if brace == -1:
            break
        header = css_no_comments[i:brace].strip()
        # Strip any preceding top-level at-rule statement ending with ';' (e.g. @charset, @import)
        if ";" in header:
            header = header.rsplit(";", 1)[-1].strip()
        depth = 1
        j = brace + 1
        while j < n and depth > 0:
            ch = css_no_comments[j]
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
            j += 1
        body = css_no_comments[brace + 1:j - 1]
        i = j
        if not header:
            continue
        if header.startswith("@"):
            lower = header.lower()
            if lower.startswith("@keyframes") or lower.startswith("@-webkit-keyframes"):
                continue
            if "{" in body:
                yield from _iter_css_rule_blocks(body)
        else:
            yield header, body


def _selector_targets_html_or_body(selector):
    """Return True if a single CSS selector targets html or body itself (not a descendant like `body.foo .bar`)."""
    # Take the rightmost compound selector after any combinator (whitespace, >, +, ~)
    # First collapse parenthesized pseudo-classes like :not(.pwa-standalone) so spaces inside don't split
    collapsed = re.sub(r"\([^)]*\)", "", selector).strip()
    if not collapsed:
        return False
    parts = re.split(r"[\s>+~]+", collapsed)
    target = parts[-1].strip()
    m = re.match(r"^([A-Za-z][A-Za-z0-9_-]*)", target)
    return bool(m and m.group(1).lower() in ("html", "body"))


def _find_fixed_html_body_rules(css_text):
    clean = re.sub(r"/\*[\s\S]*?\*/", "", css_text)
    violations = []
    for header, body in _iter_css_rule_blocks(clean):
        if not re.search(r"(?:^|[;\s])position\s*:\s*fixed\b", body, re.I):
            continue
        for sel in header.split(","):
            if _selector_targets_html_or_body(sel):
                violations.append(sel.strip())
    return violations


def _box_mesh(x0, y0, z0, x1, y1, z1):
    verts = [
        (x0, y0, z0), (x1, y0, z0), (x1, y1, z0), (x0, y1, z0),
        (x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1),
    ]
    tris = [
        (0, 2, 1), (0, 3, 2), (4, 5, 6), (4, 6, 7),
        (0, 1, 5), (0, 5, 4), (2, 3, 7), (2, 7, 6),
        (0, 4, 7), (0, 7, 3), (1, 2, 6), (1, 6, 5),
    ]
    return verts, tris


class ArchGuardsTest(unittest.TestCase):
    # ==================== GUARD 1: SSOT CONSTANTS ====================

    def test_guard1_bed_types_defined_only_in_plate_ops(self):
        scan_roots = ("workspace", "gui", "cloud", "gcode_inspect")
        matches = []
        for root_name in scan_roots:
            root_dir = os.path.join(REPO_ROOT, root_name)
            if not os.path.isdir(root_dir):
                continue
            for dirpath, dirnames, filenames in os.walk(root_dir):
                dirnames[:] = [d for d in dirnames if d != "__pycache__"]
                for fn in sorted(filenames):
                    if not fn.endswith(".py"):
                        continue
                    fpath = os.path.join(dirpath, fn)
                    rel = os.path.relpath(fpath, REPO_ROOT).replace(os.sep, "/")
                    with open(fpath, "r", encoding="utf-8") as fh:
                        src = fh.read()
                    regex_hit = bool(re.search(r"^\s*BED_TYPES\s*=\s*\{", src, re.M))
                    ast_hit = False
                    tree = ast.parse(src, filename=rel)
                    for node in ast.walk(tree):
                        if isinstance(node, ast.Assign) and isinstance(node.value, ast.Dict):
                            for tgt in node.targets:
                                if isinstance(tgt, ast.Name) and tgt.id == "BED_TYPES":
                                    ast_hit = True
                    if regex_hit or ast_hit:
                        matches.append(rel)
        self.assertEqual(
            matches,
            ["workspace/plate_ops.py"],
            f"BED_TYPES dict must be defined ONLY in workspace/plate_ops.py, found: {matches}",
        )

    def test_guard1_view_skip_features_identity(self):
        from gcode_inspect import lint as gc_lint, parser as gc_parser
        from workspace import slice_stream

        self.assertIs(
            gc_lint._VIEW_SKIP_FEATS,
            gc_parser.VIEW_SKIP_FEATURES,
            "gcode_inspect.lint._VIEW_SKIP_FEATS must alias gcode_inspect.parser.VIEW_SKIP_FEATURES",
        )
        self.assertIs(
            slice_stream.VIEW_SKIP_FEATURES,
            gc_parser.VIEW_SKIP_FEATURES,
            "workspace.slice_stream.VIEW_SKIP_FEATURES must alias gcode_inspect.parser.VIEW_SKIP_FEATURES",
        )

    def test_guard1_interior_features_ssot(self):
        from workspace import server as ws_server, slice_stream

        self.assertIsInstance(slice_stream.INTERIOR_FEATURES, frozenset)
        self.assertTrue(slice_stream.INTERIOR_FEATURES)
        self.assertIs(
            slice_stream._INTERIOR_FEATS,
            slice_stream.INTERIOR_FEATURES,
            "slice_stream._INTERIOR_FEATS must alias slice_stream.INTERIOR_FEATURES",
        )
        self.assertIs(
            ws_server._INTERIOR_FEATS,
            slice_stream.INTERIOR_FEATURES,
            "workspace.server._INTERIOR_FEATS must alias slice_stream.INTERIOR_FEATURES",
        )

        # Frontend JS must NEVER hardcode a duplicate interiorFeatSet literal list or feature names
        bad_set_literal = []
        bad_feat_literal = []
        for fpath in _iter_non_vendor_js():
            rel = os.path.relpath(fpath, REPO_ROOT).replace(os.sep, "/")
            with open(fpath, "r", encoding="utf-8") as fh:
                clean = _strip_js_comments(fh.read())
            if re.search(r"\binteriorFeatSet\s*=\s*new\s+Set\s*\(\s*\[", clean):
                bad_set_literal.append(rel)
            if re.search(r"""['"](?:inner wall|sparse infill|internal solid(?:\s+infill)?)['"]""", clean, re.I):
                bad_feat_literal.append(rel)
        self.assertEqual(
            bad_set_literal,
            [],
            f"workspace/web/ must NOT hardcode interiorFeatSet = new Set([...]); use server metadata: {bad_set_literal}",
        )
        self.assertEqual(
            bad_feat_literal,
            [],
            f"workspace/web/ must NOT hardcode interior feature-name literals; use hdr.interior_features: {bad_feat_literal}",
        )
        with open(os.path.join(WEB_DIR, "three", "slice_engine.js"), "r", encoding="utf-8") as fh:
            self.assertIn("interior_features", _strip_js_comments(fh.read()))

    # ==================== GUARD 2: STYLES.CSS INVARIANTS ====================

    def test_guard2_styles_css_z_index_tokens_and_no_fixed_root(self):
        with open(STYLES_CSS, "r", encoding="utf-8") as fh:
            raw_css = fh.read()
        clean_css = re.sub(r"/\*[\s\S]*?\*/", "", raw_css)

        # 2a. Every z-index declaration must use var(--z-...) or auto/inherit/initial
        bad_z = []
        for m in re.finditer(r"(?:^|[;{\s])z-index\s*:\s*([^;}\n]+)", clean_css, re.I):
            val = re.sub(r"\s*!important\s*$", "", m.group(1).strip(), flags=re.I).strip()
            if not re.match(r"^(?:var\(--z-[a-z0-9-]+\)|auto|inherit|initial)$", val):
                bad_z.append(val)
        self.assertEqual(
            bad_z,
            [],
            f"Raw/non-token z-index values found in styles.css: {bad_z}",
        )

        # 2b. Every referenced var(--z-...) must be defined in :root
        defined_z = set()
        for header, body in _iter_css_rule_blocks(clean_css):
            if any(s.strip() == ":root" for s in header.split(",")):
                defined_z.update(re.findall(r"(--z-[a-z0-9-]+)\s*:", body))
        self.assertTrue(defined_z, "Expected :root to define --z-* tokens in styles.css")
        referenced_z = set(re.findall(r"var\(\s*(--z-[a-z0-9-]+)\s*\)", clean_css))
        missing_z = sorted(referenced_z - defined_z)
        self.assertEqual(
            missing_z,
            [],
            f"Undefined --z-* tokens referenced in styles.css: {missing_z}",
        )

        # 2c. Zero position: fixed declarations targeting html or body (SAFARI_TOP_BLEED guard)
        # Sanity-check our parser on negative fixtures first so the guard can never silently go blind
        self.assertEqual(
            _find_fixed_html_body_rules("html, body { position: fixed; } body.x .modal { position: fixed; }"),
            ["html", "body"],
        )
        fixed_root = _find_fixed_html_body_rules(raw_css)
        self.assertEqual(
            fixed_root,
            [],
            f"position: fixed must NEVER target html or body (breaks Safari top bleed): {fixed_root}",
        )

    # ==================== GUARD 3: FRONTEND ES MODULES & NO-UNDEF ====================

    def test_guard3_js_syntax_import_graph_and_exports(self):
        js_files = _iter_non_vendor_js()
        self.assertGreaterEqual(len(js_files), 15, f"Unexpectedly few JS files found: {js_files}")

        # 3a. Run node --check on every non-vendor JS file
        node_bin = shutil.which("node")
        self.assertIsNotNone(node_bin, "node binary is required for JS syntax verification")
        for fpath in js_files:
            proc = subprocess.run(
                [node_bin, "--check", fpath],
                capture_output=True,
                text=True,
            )
            self.assertEqual(
                proc.returncode,
                0,
                f"node --check failed for {os.path.relpath(fpath, REPO_ROOT)}:\n{proc.stderr}",
            )

        # 3b. Verify import graph: zero root-absolute /*.js, targets exist, named imports exported
        export_cache = {}

        def _get_exports(target_path):
            if target_path not in export_cache:
                with open(target_path, "r", encoding="utf-8") as tfh:
                    export_cache[target_path] = _extract_js_exports(tfh.read())
            return export_cache[target_path]

        errors = []
        for fpath in js_files:
            rel = os.path.relpath(fpath, REPO_ROOT).replace(os.sep, "/")
            with open(fpath, "r", encoding="utf-8") as fh:
                clean = _strip_js_comments(fh.read())
            for m in _JS_IMPORT_RE.finditer(clean):
                spec = m.group("spec").strip()
                clause = (m.group("clause") or "").strip()
                if spec.startswith("/"):
                    errors.append(f"{rel}: root-absolute import forbidden: {spec!r}")
                    continue
                if spec in IMPORTMAP_ALLOWLIST:
                    continue
                if not (spec.startswith("./") or spec.startswith("../")):
                    errors.append(f"{rel}: unexpected bare import specifier: {spec!r}")
                    continue
                target = os.path.normpath(os.path.join(os.path.dirname(fpath), spec))
                if not os.path.isfile(target):
                    errors.append(f"{rel}: missing relative import target {spec!r} -> {target}")
                    continue
                # Validate named imports `{ a, b as c }`
                brace_m = re.search(r"\{([^}]*)\}", clause, re.DOTALL)
                if brace_m:
                    target_exports = _get_exports(target)
                    for item in brace_m.group(1).split(","):
                        tok = item.strip()
                        if not tok:
                            continue
                        orig_name = re.split(r"\s+as\s+", tok)[0].strip()
                        if orig_name not in target_exports:
                            errors.append(
                                f"{rel}: imported symbol {orig_name!r} not exported by {spec!r}"
                            )
        self.assertEqual(errors, [], "Frontend ES module import violations:\n" + "\n".join(errors))

    def test_guard3_deno_no_undef_when_available(self):
        deno_bin = shutil.which("deno")
        if not deno_bin:
            self.skipTest("deno not installed")
        js_files = _iter_non_vendor_js()
        proc = subprocess.run(
            [deno_bin, "lint", "--json", "--rules-include=no-undef", *js_files],
            capture_output=True,
            text=True,
        )
        data = json.loads(proc.stdout or "{}")
        bad = []
        for diag in data.get("diagnostics", []):
            if diag.get("code") != "no-undef":
                continue
            msg = str(diag.get("message") or "")
            m = re.match(r"^([A-Za-z_$][A-Za-z0-9_$]*)\s+is not defined$", msg)
            ident = m.group(1) if m else msg
            if ident not in BROWSER_DOM_GLOBALS:
                fname = os.path.relpath(diag.get("filename", ""), REPO_ROOT).replace(os.sep, "/")
                line = (diag.get("range") or {}).get("start", {}).get("line", "?")
                bad.append(f"{fname}:{line}: {msg}")
        self.assertEqual(
            bad,
            [],
            "Unexpected unbound identifiers reported by deno lint no-undef:\n" + "\n".join(bad),
        )

    # ==================== GUARD 4: LOCK SEPARATION & GEOMETRY_SIG ====================

    def test_guard4_lock_separation_and_geometry_sig_invariance(self):
        from workspace import assembly, server as ws_server

        with tempfile.TemporaryDirectory(prefix="bam_arch_guard_") as td:
            old_work = os.environ.get("BAM_WORK_DIR")
            old_state = os.environ.get("BAM_STATE_DIR")
            old_printers = os.environ.get("BAM_PRINTERS_CONFIG")
            printers_cfg = os.path.join(td, "printers.json")
            with open(printers_cfg, "w", encoding="utf-8") as fh:
                json.dump({"printers": [{"id": "p1s-test", "name": "P1S", "bed_mm": [256, 256]}]}, fh)
            os.environ["BAM_WORK_DIR"] = os.path.join(td, "work")
            os.environ["BAM_STATE_DIR"] = os.path.join(td, "state")
            os.environ["BAM_PRINTERS_CONFIG"] = printers_cfg
            try:
                hub = ws_server.WorkspaceHub()
                self.assertIsNot(
                    hub.lock,
                    hub.orchestrator.lock,
                    "WorkspaceHub.lock and PrintOrchestrator.lock must be distinct lock instances",
                )

                # Build a tiny 1-part 3MF and verify XML edit + flush_to_disk keeps geometry_sig identical
                src_3mf = os.path.join(td, "tiny.3mf")
                verts, tris = _box_mesh(110, 110, 0, 140, 140, 12)
                assembly.write_assembly_3mf(
                    [{"name": "TinyBox", "vertices": verts, "triangles": tris, "color_hex": "#3DA5FF"}],
                    src_3mf,
                    title="Guard4",
                )
                hub.open_file(src_3mf, world="print")
                st_before = hub.snapshot_state()
                sig_before = st_before["geometry_sig"]
                self.assertTrue(sig_before, "Expected non-empty geometry_sig after open_file")

                # Trigger an XML-only metadata edit (bed_type + visibility) and force working.3mf flush
                part_id = hub.print_loaded_mesh["parts"][0]["id"]
                hub.plate_edit("visibility", {"plate_id": st_before["active_plate_id"], "part_ids": [part_id], "hidden": True})
                sess = next(iter(hub.plate_sessions.values()))
                sess.set_bed_type("High Temp Plate")
                sess.flush_to_disk(wait=True)

                st_after = hub.snapshot_state()
                self.assertEqual(
                    st_after["geometry_sig"],
                    sig_before,
                    "XML metadata edit + flush_to_disk(wait=True) must NOT mutate geometry_sig",
                )
                self.assertNotEqual(
                    st_after["print_sig"],
                    st_before["print_sig"],
                    "XML metadata edit must advance print_sig via layout_rev",
                )

                # Reopen the flushed working.3mf directly (src_key == working_path) and verify flush keeps geometry_sig stable
                working_path = sess.working_path
                self.assertTrue(os.path.isfile(working_path))
                hub2 = ws_server.WorkspaceHub()
                hub2.open_file(working_path, world="print")
                sig2_before = hub2.snapshot_state()["geometry_sig"]
                self.assertTrue(sig2_before)
                hub2.plate_edit(
                    "visibility",
                    {
                        "plate_id": hub2.snapshot_state()["active_plate_id"],
                        "part_ids": [hub2.print_loaded_mesh["parts"][0]["id"]],
                        "hidden": False,
                    },
                )
                sess2 = next(iter(hub2.plate_sessions.values()))
                sess2.flush_to_disk(wait=True)
                sig2_after = hub2.snapshot_state()["geometry_sig"]
                self.assertEqual(
                    sig2_after,
                    sig2_before,
                    "Reopened working.3mf flush_to_disk(wait=True) must NOT bust geometry_sig",
                )
            finally:
                for k, v in (
                    ("BAM_WORK_DIR", old_work),
                    ("BAM_STATE_DIR", old_state),
                    ("BAM_PRINTERS_CONFIG", old_printers),
                ):
                    if v is None:
                        os.environ.pop(k, None)
                    else:
                        os.environ[k] = v

    # ==================== GUARD 5: MOBILE SAFARI HUD & WEBKIT MEDIA ====================

    def test_guard5_mobile_hud_token_touch_guard_and_webkit_media(self):
        with open(STYLES_CSS, "r", encoding="utf-8") as fh:
            css = re.sub(r"/\*[\s\S]*?\*/", "", fh.read())

        self.assertRegex(
            css,
            r"--mob-bottom-hud-h\s*:",
            "styles.css must define --mob-bottom-hud-h for synchronized mobile HUD bottom reservation",
        )
        self.assertGreaterEqual(
            len(re.findall(r"var\(\s*--mob-bottom-hud-h\s*\)", css)),
            6,
            "styles.css must share var(--mob-bottom-hud-h) across ViewCube and bottom selection/action bars",
        )

        # installTouchScrollGuard exported from ui_motion.js and wired in app.js
        with open(os.path.join(WEB_DIR, "ui_motion.js"), "r", encoding="utf-8") as fh:
            ui_motion_src = fh.read()
        self.assertIn("installTouchScrollGuard", _extract_js_exports(ui_motion_src))
        with open(os.path.join(WEB_DIR, "app.js"), "r", encoding="utf-8") as fh:
            app_src = _strip_js_comments(fh.read())
        self.assertIn("installTouchScrollGuard", app_src)

        # Zero fetch() calls on multipart/x-mixed-replace or /camera/stream (WebKit rejects multipart fetch)
        bad_fetches = []
        for fpath in _iter_non_vendor_js():
            rel = os.path.relpath(fpath, REPO_ROOT).replace(os.sep, "/")
            with open(fpath, "r", encoding="utf-8") as fh:
                clean = _strip_js_comments(fh.read())
            if re.search(r"multipart/x-mixed-replace|/camera/stream", clean):
                bad_fetches.append(rel)
        self.assertEqual(
            bad_fetches,
            [],
            f"Frontend JS must NEVER fetch multipart/x-mixed-replace or /camera/stream (breaks WebKit): {bad_fetches}",
        )


if __name__ == "__main__":
    unittest.main()
