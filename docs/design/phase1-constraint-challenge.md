# BamStudio Phase 1 — Independent Constraint Challenge Record

- **Evidence Packet:** `ev-p1-r1` (retained in private session artifacts outside the public repository)
- **Work Order:** `docs/design/phase1-plate-layout-and-print.md` (`p1-c3`)
- **Challenger Agent:** Fresh read-only challenger (`820da83c-c119-48b8-a824-b216cbfa6d83`)
- **Current Gate Status:** `PASS_2_CLEAR` (Verdict: `CONTINUE`, Dual-Review Gate: `CLEAR` on `p1-c2`)

---

## Pass 1 — Pre-Proposal Minimum Design (Derived Before Proposal Existed)

- **Pass 1 Verdict:** `NARROW` to minimum architecture; 5 deciding facts flagged `UNKNOWN` prior to proposal.
- **Three Highest-Leverage Assumptions Identified:**
  1. Porting `manifold3d`/`numpy`/`scipy` FFT packer across a second `3d` venv when `bam-agent` only depends on `pillow` + PyObjC and BambuStudio CLI already ships `--arrange 1`.
  2. Introducing a new job-runner daemon, database, or power watchdog when `workspace/server.py`, `bsgui` (`8011`), and `printer_gateway` (`8010`) already own SSE/state, GUI serialization, MQTT status, HA smart plugs, and `/api/v1/queue`.
  3. Assuming GUI `ams-set` works on RFID trays and coupling private host services (`printer_gateway`, `failure_recorder`, `idle_power_off`) directly into public `bam-agent`.
- **Pass 1 Minimum Architecture:**
  - Extend `workspace/assembly.py` with non-destructive working-copy `.3mf` persistence + pure-stdlib XML edits + part-local meshes.
  - Pure `pillow`-based 2D footprint layout/collision engine (`workspace/layout.py`) + optional BambuStudio CLI `--arrange 1` (zero `3d`-venv IPC or `numpy`/`scipy`/`manifold3d` dependencies).
  - Extend `gui/slicer.py` (`--load-filaments` / `--load-filament-ids`) + `workspace/filaments.py` (BambuStudio system+user filament profile resolver).
  - Single-worker-per-printer background state machine inside `WorkspaceHub` (`workspace/server.py`) with env/config-driven printer adapter (`BAM_PRINTERS_CONFIG`), owned-wake tracking, and existing `printer_gateway` `/api/v1/queue` reservation during preheat.
  - Extend `workspace/web/` (`assembly_view.js`, `app.js`, `index.html`, `styles.css`) for direct manipulation, cutter-zone overlay, 3D violation highlights, Left Plates Drawer, compact Duplicate bar, and unified Print Drawer.
- **Pass 1 Trust Boundaries & Security Classification:**
  - `.3mf` upload/open: Untrusted input (ZIP path-traversal/bomb bounds, XML safety, never overwrite source `.3mf`).
  - BambuStudio CLI slice: Mediated untrusted input (`shell=False`, temp output dir, timeout, fail-closed on errors).
  - Plate edits / AMS mapping / Preheat / Print send: Owner-authorized deterministic action (fail-closed preflight, owned-wake power-off guard, `idle_power_off` hold during soak).
  - Automated tests & live proof: Non-owner automated actor (fake/stub gateway + `bsgui` or `dry_run=true` only; never actuate physical printer/plug).
  - Deliberate owner grants allowed; external policy absent.

---

## Resolution of Pass 1's 5 Deciding Facts (Verified From Codebase Before Writing Work Order)

| # | Deciding Fact | Verified Code Evidence | Resolution Adopted in Work Order |
|---|---|---|---|
| 1 | P1S Flow Calibration capability | `gui/printjob.py` L294–315 exposes only `bed_leveling` and `timelapse`; P1S lacks LiDAR/Flow Dynamics calibration in Send dialog. | Capability-gate calibration checkboxes per printer config (`capabilities.flow_calibration`, default `false` on P1S/P1P, `true` on X1C/A1). Never show an active toggle that is silently dropped. |
| 2 | RFID spool profile override | Bambu firmware locks RFID tray metadata on printer; BambuStudio CLI accepts `--load-filaments` at slice time. | Store per-slot profile overrides in `~/.bam-agent/ams_overrides.json` (keyed by printer+slot) and apply resolved filament profile JSONs via `--load-filaments` during slicing for **both** RFID and non-RFID trays; for non-RFID trays, also optionally sync color/type to printer via `bsgui ams-set` when online. |
| 3 | Extra video capture mode across public/private repos | `failure_recorder.py` lives outside public `bam-agent` and currently always renders on clean finish. | Config-driven optional `video_mode_file` / `video_mode_url` per printer in `BAM_PRINTERS_CONFIG`. When configured, BamStudio writes `{"mode": "off"|"hifps"|"hifps_fail", ...}` atomically before send; when unconfigured in a public install, `[Video]` gracefully shows only `Bambu SD Timelapse`. |
| 4 | Packer fidelity without `3d` venv | `workspace/server.py` runs Python 3.14 + `Pillow` (already installed); measured host benchmark placed 15 concave L-shaped parts on a `512×512` `0.5 mm` grid in `23.6 ms` using 512-bit `int` row masks. | Implement true 2D-outline `0.5 mm` rasterized bitmask packing + binary-search centering window + 24-angle rotation + `18×28 mm` cutter-zone keepout in pure Python + `Pillow` (`workspace/layout.py`), with BambuStudio CLI `--arrange 1` as optional secondary engine. Zero `numpy`/`scipy`/`manifold3d`/second-venv dependencies! |
| 5 | `idle_power_off` reservation contract | `printer_gateway.py` L357, L448–450: `POST /api/v1/queue` accepts `manual_start: true`, which `queue_worker()` skips while `idle_power_off.py` L88–89, L119–121 disarms auto-off whenever any non-terminal queue item exists. | During active preheat soak, BamStudio creates a `manual_start: true` reservation on `printer_gateway` `/api/v1/queue` using the sliced `.gcode.3mf` and deletes it on print start, cancel, error, or host restart. Zero changes to `printer_gateway.py` or `idle_power_off.py` required. |

---

## Pass 2 — Post-Proposal Verdict & Gate

### Cycle `p1-c1` Audit (Initial Draft)
- **Verdict:** `NARROW` / Gate: `BLOCKED` pending 5 surgical edits:
  1. Remove personal strings from `CHK-01` (`I6` hygiene).
  2. Fix `gui/printjob.py` `already_ready` skip-reslice contract (`pre_sliced: true`) and `"EXT"` → `"Ext"` normalization.
  3. Add `video_mode_file == null` UI capability gate so `Hi-FPS`/`Fail Only` hide cleanly when unconfigured.
  4. Make preheat `manual_start` queue reservation explicitly fail-closed (abort without heating if `POST /api/v1/queue` fails) and add CLI `--load-filaments` override smoke check in `CHK-05`.
  5. Remove `enable_supports` from Phase 1 `Auto-Fix` (keep strictly legal-bed/cutter-zone repositioning per Non-Goal #1).

### Cycle `p1-c2` Re-Verification (Complete)
- **Verdict:** `CONTINUE` / **Dual-Review Gate:** `CLEAR`
- All 5 required edits verified by challenger `820da83c-c119-48b8-a824-b216cbfa6d83` (`CHK-01` generic regexes, `gui/printjob.py` `pre_sliced: true` & `"EXT"`→`"Ext"`, `video_mode_file` UI gate, fail-closed preheat hold + CLI `--load-filaments` check in `CHK-05`, `Auto-Fix` narrowed to legal-bed/cutter-zone repositioning, `outline_2d` / `Tight 2D` naming). Permitted to proceed to `dual-review`.
