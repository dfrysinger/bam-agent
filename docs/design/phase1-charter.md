# BamStudio Phase 1 — Unattended Implementation Charter & Baton

- **Work Order:** `docs/design/phase1-plate-layout-and-print.md` (`p1-c4`, `APPROVED_FOR_IMPLEMENTATION`)
- **Lane:** `Critical`
- **Definition of Done Heading:** `## Phase 1 Plate Layout & Unified Print Definition of Done`
- **Reframe Gate:** `CLEAR` (`docs/design/phase1-constraint-challenge.md`, `PASS_2_CLEAR`)
- **Push Policy:** Local commits only on `main`; never `git push` without explicit user confirmation.
- **Hardware Safety:** All automated tests and live proof run strictly against in-process stub HTTP `printer_gateway` + `bsgui` (or `dry_run=true`). Never toggle the real smart plug, heat the real bed, or send a real print without explicit user confirmation.

## Required Process Skills Manifest
- **Governing skill:** `development-loop`
- **Execution skills:** `visual-proof`, `dual-review`
- **Context skill:** `self-compact`

## Schedule Registry (Antigravity CLI `agy`)
- `charter_check`: `589d5100-1ad0-4472-897c-77e93f2ccea3/task-4751` (`stopped` — DoD verified)
- `progress`: `589d5100-1ad0-4472-897c-77e93f2ccea3/task-4752` (`stopped` — DoD verified)
- `durable_goal`: `agy-goal.mjs` (`completed`)
- **Final Verification Status:** `CHK-01`..`CHK-07` PASS (24/24 backend tests + live Playwright mobile `390×844` & desktop `1280×900` E2E + inspected visual-proof screenshots), 3-round implementation `dual-review` (Claude Opus + GPT-6.2-Sol) completed cleanly.

## Current Implementation Slices & Critical Path
1. **Slice 0 (Pre-build guard + Assets):** `tests/check_public_hygiene.py` (`CHK-01`, proved red then green) + `workspace/web/assets/*.png` (bespoke generated illustrations).
2. **Slice 1 (Layout & `.3mf` Engine):** `workspace/layout.py` (512-bit Pillow 2D packer + cutter-zone/off-bed violation detector + Auto-Fix + Split by Material/Color) + `workspace/plate_ops.py` (non-destructive working-copy `.3mf` transforms, duplicate, move, hide, delete, merge, bed-type, undo/redo) + `workspace/assembly.py` local-origin part support + `tests/test_layout_packer.py` + `tests/test_plate_ops.py` (`CHK-02`, `CHK-03`).
3. **Slice 2 (Slicer, Breakdown & Filament Profiles):** `gui/slicer.py` (`--load-filaments`, `bed_type` patch, progress) + `gui/server.py` & `gui/printjob.py` (`pre_sliced` plate-safe fail-closed contract) + `gcode_inspect/` `summarize_slice()` + `workspace/filaments.py` (system+user profile indexer, RFID/non-RFID overrides, `remain==-1` handling, auto-match warnings) + `tests/test_slice_summary.py` + `tests/test_filament_profiles.py` (`CHK-04`, `CHK-05`).
4. **Slice 3 (Printers, Pipeline & Server Routes):** `workspace/printers.py` + `workspace/print_pipeline.py` (host-owned fire-and-forget state machine, exact `slice_key`, pre/post-soak/no-preheat live dispatch gates, owned-wake vetoes, ordered `_cleanup_after_heat()`, startup orphan recovery) + `workspace/server.py` routes & SSE events + `tests/test_print_pipeline.py` (`CHK-06`).
5. **Slice 4 (Mobile & Desktop 3D + UI):** `workspace/web/assembly_view.js` (local-origin part groups, XY drag, outward Z-rotate gizmo, cutter-zone overlay, 3D red violation highlight, ghost duplicate previews) + `workspace/web/plates_ui.js` (direct-action Left Plates Drawer, drag plate/part, quiet `⚙` popover, Undo toast) + `workspace/web/print_ui.js` (unified Print Drawer, morphing bar, inline Breakdown, severity-stacked Errors/Lint, 2-up generated hardware cards, Gestalt AMS & Profile Editor, `Video|Calib|Preheat`, active pipeline & inline recovery) + `workspace/web/{index.html,app.js,styles.css}`.
6. **Slice 5 (Live Proof, Visual Captures & Implementation Dual-Review):** Playwright E2E + inspected mobile (`390×844`) & desktop screenshots (`CHK-07`), parallel Claude Opus + GPT implementation `dual-review`, final verification, restart live server cleanly, stop schedules, complete goal.
