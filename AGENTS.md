# AGENTS.md — `bam-agent` & `bam-studio` Engineering Rules

Keep this repository **simple, modular, zero-build, and SSOT-driven**. Do not introduce web bundlers, React/TypeScript, DI containers, or abstract base classes for single implementations.

## Quick Verification Commands

- **Fast pre-commit check (~3s):** `python3 tests/test_arch_guards.py && python3 tests/check_public_hygiene.py`
- **Full offline test suite (~50s, 23 suites):** `./bin/run-tests` (set `BAM_SKIP_LIVE_CLI=1` on hosts without Bambu Studio installed)
- **Live Playwright Chromium E2E (mobile + desktop):**
  ```sh
  PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs PYTHON_BIN=~/venvs/bsgui/bin/python node tests/e2e_phase1.mjs
  ```
- **Install local pre-commit hook:** `./bin/install-hooks`
- **Live printer hardware selftest (when printer is idle):** `./agentctl selftest`

## Module Map (Put Code in the Owning Module)

- **`bam-agent` core:**
  - `agentctl` / `bam-agent-mcp`: CLI router and zero-dep stdio MCP bridge. Keep `stdout` strictly JSON; operational logs in `gui/*` go to `sys.stderr`.
  - `cloud/status_store.py`: **SSOT** for `cloud-status.json`, `want-pushall`, and `cloud-token.json` paths (`BAMBU_CLOUD_STATUS`, `BAMBU_CLOUD_TOKEN`).
  - `gui/slicer.py`: headless Bambu Studio CLI gateway (`prepare_3mf_for_cli`, `verify_sliced_bed_type`, `slice_file`).
  - `gui/device.py` / `gui/printjob.py` / `gui/bsapp.py` / `gui/server.py`: macOS GUI automation (`bsgui` `:8011`). Never fall back to in-process GUI driving on socket timeout; never click destructive dialogs blindly on OCR failure; enforce bed (`0..110 °C`) and nozzle (`0..300 °C`) heater bounds.
  - `gcode_inspect/parser.py`: **SSOT** for `GcodeModalState` and `VIEW_SKIP_FEATURES`.
- **`bam-studio` backend (`workspace/`):**
  - `workspace/threemf.py`: **SSOT** for 3MF XML helpers, 4x4 affine math, ZIP validation (`validate_3mf_zip`), capability detection, and G-code bed-type reading.
  - `workspace/plate_ops.py` + `workspace/plate_thumbs.py` + `workspace/layout.py`: `BED_TYPES` **SSOT**, non-destructive `working.3mf` WAL/undo sessions, Pillow thumbnails, 2D concave packer.
  - `workspace/slice_stream.py`: **SSOT** for `S3D_SCHEMA_VERSION`, `INTERIOR_FEATURES`, `s3d_v5_i16` binary packing, and frustum region streaming.
  - `workspace/http_routes.py`: thin HTTP/SSE/Range router with injected `hub`. Keep `Accept-Ranges: bytes` on `200`/`206`/`416` MP4 responses and never send `Cache-Control: no-store` on recorded clips.
  - `workspace/printers.py` + `workspace/print_pipeline.py` + `workspace/auto_power.py` + `workspace/video_recorder.py`: hardware reconciliation (`reconcile_power_and_cloud_status`), single-lane slicer/print orchestrator, shared `_AUTOMATION_STORE_LOCK` for `automation.json`, typed MQTT telemetry coercion.
- **`bam-studio` frontend (`workspace/web/`, native ES modules):**
  - `shared/utils.js` + `shared/api.js`: **SSOT** for `escHtml`, `safeCssColor`, `safeClassToken`, `acceptRevision`, `expandRigidObjectIds`, `translateCameraTargetRigid`, `showToast`, formatters, and `apiGet`/`apiPost`/`apiDelete`. Always use relative `./...` imports.
  - `app.js` / `blob_cache.js` / `gcode_inspector.js` / `filament_studio.js` / `scrubbers.js` / `ui_motion.js`: workspace orchestration, IDB cache, G-code inspector, filament studio, dual-gear scrubbers, `installTouchScrollGuard`.
  - `plates_ui.js` / `plate_canvas_tools.js` / `print_ui.js` / `dashboard_ui.js` / `history_ui.js` / `open_project_ui.js`: sidebar drawers and modal/panel UIs.
  - `assembly_view.js` + `three/{bead_geometry,slice_engine,pin_layer,viewport_input,bambu_plate}.js` + `telemetry.js`: Three.js viewport, shared GLSL cutaway chunks, 3D pins, gestures, procedural Bambu plates, wall-clock rAF + GPU telemetry.

## Non-Negotiable SSOT Invariants (Enforced by `tests/test_arch_guards.py`)

1. **No duplicated domain constants:** Never redefine `BED_TYPES`, `VIEW_SKIP_FEATURES`, or `INTERIOR_FEATURES` outside their SSOT module (and never hardcode interior feature lists in JS — read them from `/api/slice/meta` / `s3d` headers).
2. **Lock ordering & non-blocking I/O:** Lock order is strictly `HUB.lock -> orchestrator.lock` and `HUB.lock -> sess._io_lock`. Never hold `HUB.lock`, `orchestrator.lock`, `sess._io_lock`, or `video_mgr._lock` across subprocesses, live HTTP calls, or callbacks that re-enter `HUB.lock`.
3. **Immutable geometry identity:** `geometry_sig` must depend ONLY on frozen `_base_file_sig + geometry_rev`, never on `os.stat(working.3mf)` mtime/size.
4. **Monotonic revision fencing:** Every workspace/queue mutation bumps `state_rev` / `queue_rev`. Partial HTTP responses (`pushState`, pins, `save-retry`, `lint_ready`) must never advance `stateRevTracker` across a revision gap (`> rev + 1`) or apply stale/retired-boot payloads.
5. **Hardware & slicer fail-closed boundaries:** Physical smart plug `OFF` overrides stale Cloud MQTT `IDLE`; `prepare_3mf_for_cli()` rejects non-canonical UI bed labels; `verify_sliced_bed_type()` fails closed on missing or mismatched emitted bed types; heuristic G-code lint findings stay advisory (never leak into `blocking_errors`).
6. **Frontend hygiene & iOS Safari invariants:** Escape all untrusted strings with `escHtml()` / `safeCssColor()` before `innerHTML`; use `--z-*` tokens (zero raw integer `z-index`) and `--mob-bottom-hud-h` in `styles.css`; **never** put `position: fixed` on `html` or `body` (breaks `SAFARI_TOP_BLEED`); never use `fetch()` on `multipart/x-mixed-replace` camera streams.
7. **Public repository hygiene:** Never commit personal paths, usernames, hostnames, serials, tokens, or IPs (`tests/check_public_hygiene.py` enforces this).
