# bam-agent — an agent-friendly CLI for Bambu Lab printers, through the official app

`agentctl` controls a Bambu Lab printer (built and tested on a **P1S with AMS**) by scripting the **official,
signed Bambu Studio** on macOS. It works with the printer in normal cloud mode and **Developer Mode off**, and it
never modifies, patches or impersonates Bambu software: it clicks the same controls a person would, then verifies
the outcome against both what Studio shows on screen and Bambu's cloud report before claiming success.

**Reads never use the screen.** `cloud/bambu_cloud.py` is a separate **read-only status listener** that signs in
with *your own* Bambu account and subscribes to your printer's report on Bambu's cloud MQTT (it never sends the
printer a command). `cloud/p1_camera.py` reads the printer's own LAN live view on port 6000 on demand. There is
no screen-reading fallback: when the cloud report is missing or stale the printer is reported `connected: false`.

> Not affiliated with or endorsed by Bambu Lab. Use at your own risk: these commands move a real printer.

## Why

Since Bambu's 2025 authorization changes, third-party control needs Developer Mode (LAN-only), which gives up
cloud features. This tool keeps the printer in cloud mode and drives the one client that is allowed to control
it — the official app — so an agent or script can still print, pause, change filament and read status.

## Commands

```
agentctl status                    state, job, layer, progress, temps, speed, light, AMS slots + humidity
agentctl print-job                 job fields only
agentctl light on|off
agentctl temp bed|nozzle C
agentctl speed silent|standard|sport|ludicrous     (only while printing, from layer 1)
agentctl pause | resume | stop
agentctl load A1..A4 | unload [A1..A4]
agentctl ams-get A1..A4
agentctl ams-set A1..A4 [--colour RRGGBB] [--vendor V --preset "Preset name"]
agentctl info FILE                                 headless model/plate/layer info via Bambu Studio CLI
agentctl slice FILE [--plate N] [--out F] [--timelapse] [--skip-objects IDs]
agentctl lint FILE [--plate N] [--expect-plate P] [--keepout x0,y0,x1,y1] [--baseline F]
agentctl slice-diff OLD NEW [--plate N] [--no-lint]
agentctl view FILE [--layer N | --finding F001] [--mode feature|speed|flow|filament|support|seam] [--out F.png]
agentctl workspace open FILE | see | point ... | palette ...
agentctl makerworld info URL_OR_ID                 MakerWorld metadata, print profiles, and plate breakdown
agentctl makerworld download URL_OR_ID [--instance ID] [--out F | --dir D] [--open]
agentctl makerworld parts FILE.3mf                 list plates, object IDs, names, extruders, paint, filaments
agentctl makerworld remix FILE.3mf --out OUT.3mf --pick ID[:EXT[@ROT]] ... [--bed P] [--slice] [--open]
agentctl print FILE.3mf [--plate N] [--ams A1,A3] [--no-level] [--timelapse] [--skip-objects IDs]
agentctl selftest                  every action, harmlessly; pass/fail report
agentctl camera OUT.jpg            one frame from the printer's own camera (LAN live view)
agentctl hms                       active HMS messages ([] = none)
agentctl dry-status                AMS drying state / humidity / temperature
agentctl --dry-run <action> ...    do everything up to the final click; change nothing
```

Output is one JSON object with an `evidence` path. Exit codes: `0` done and verified · `3` a control was not
found · `4` refused (precondition: printer offline, busy/idle, empty slot, or `pause`/`speed` during layer 0
start sequence) · `5` unsupported (with the reason) · `6` clicked but the outcome was not confirmed · `8` the Mac
was in continuous use, so the app was not brought forward · `64` usage.

Unsupported on P1S + AMS 2 Pro (exit 5): starting a dry (the app has no control for it), `detectors`, `skip`,
`clear-error` (not mapped yet).

## Evidence: see what it did and why it believes it worked

Every action writes `~/Library/Application Support/printer-gateway/evidence/<time>-<command>[-dry]/`:
`SUMMARY.md` (the claim, values read back, each assumption with expected / observed / pass and file:line),
annotated screenshots (red box = where it looked, green cross = where it clicked) and `evidence.json`.
New checks go through `evidence.expect(...)` so a wrong assumption fails where it is made.

## How it finds things, and why it survives a person using the Mac

- **Tab first.** Every action starts at the top tab bar (`gui/tabs.py`): read which tab is selected, switch if
  needed, check again. Then it looks only for anchors that belong to its subject (the "Control" header, "Printing
  Progress", the control's own label).
- **Printer online.** Commands that need the printer refuse (exit 4) when the app shows "Failed to connect" *or*
  the connection icon next to the printer name isn't green. In cloud mode the app can show a stale,
  connected-looking panel for a printer that is off; the icon gives it away.
- **Nothing in the way.** Before each click an Accessibility hit-test asks what is really under the pointer. If
  another app owns it (a persistent notification, a dialog), it waits 3 s, then slides the app's window left just
  past the cover, clicks, and puts the window back.
- **Popups.** Leftover dialogs (e.g. "New version of Bambu Studio") are closed with their close button — the same
  as Cancel, never Download or Skip — and logged.
- **A sent print is proven, not assumed.** After Send: the dialog closes with no error, Printing Progress names
  this file and plate, its layer total equals the sliced count, and the job is a fresh start.
- **Quitting** answers "Save changes?" with No and confirms the process is gone.
- **Light and dark appearance** are both covered: colour checks are relative (contrast, background, the red stop
  square), and `tests/screens/` has real captures of both.

## Install

Requirements: macOS, Bambu Studio in `/Applications`, Python 3 with `pyobjc` (Quartz, Cocoa,
ApplicationServices, Vision) and `pillow` — `python3 -m venv ~/venvs/bsgui && ~/venvs/bsgui/bin/pip install -r
requirements.txt`. In Bambu Studio's config (`~/Library/Application Support/BambuStudio/BambuStudio.conf`, app
quit) set `"single_instance": true`, so opening a file reuses the running app.

GUI scripting needs Accessibility + Screen Recording for the Python that runs it. macOS attributes the grant to
the executable that actually runs, so for a background service point launchd at the framework's **Python.app**
executable with your venv on `PYTHONPATH` (see `launchd/bsgui.plist.in`; fill the `@@…@@` placeholders) and grant
that Python.app. After a Python upgrade the grant has to be added again.

`gui/server.py` (**bsgui**, 127.0.0.1:8011) is the single owner of the window: it serialises actions and cleans up
stuck popovers (it does not poll status or capture the camera). `agentctl` uses it when it is running, otherwise
works in-process.

## MCP server

`bam-agent-mcp` exposes every `agentctl` read, slicer inspection (`printer_lint`, `printer_slice_diff`,
`printer_layer_view`), shared interactive workspace (`workspace_open`, `workspace_see`, `workspace_point`,
`workspace_palette`), MakerWorld lookup/download/remix (`makerworld_info`, `makerworld_download`,
`makerworld_parts`, `makerworld_remix`), and printer action as an [MCP](https://modelcontextprotocol.io) stdio server with zero
extra dependencies (Python 3 standard library only). `printer_camera`, `printer_layer_view`, and `workspace_see`
return inline image blocks so multimodal agents can inspect the build plate, sliced layers, and whatever the user
is currently zoomed into in the browser.

```json
{
  "mcpServers": {
    "bam-agent": {
      "command": "/path/to/bam-agent/bam-agent-mcp"
    }
  }
}
```

Set `BAM_AGENT_CTL` if `agentctl` lives elsewhere, and `PRINTER_GATEWAY` if you run a local gateway.

## Tests

```
python tests/test_screens.py     # screen reading against real captures, both themes, no app needed
python tests/test_evidence.py
python tests/test_cloud_verify.py
python tests/test_gcode_inspect.py
python tests/test_workspace.py
python -m pytest tests/test_cloud.py tests/test_mcp.py tests/test_daily_selftest.py tests/test_slicer.py
agentctl selftest                # against the live app; with the printer off every command must refuse (exit 4)
bin/daily-selftest               # offline tests + health + token expiry + live selftest (writes repair-prompt.md on failure)
```

To validate automatically twice a day (light + dark theme) and whenever Bambu Studio updates, install
`launchd/daily-selftest.plist.in` (uses `WatchPaths` on `/Applications/BambuStudio.app/Contents/Info.plist`).

Selftest also dry-runs a print when `~/Library/Application Support/printer-gateway/test/bam_test.gcode.3mf` exists
(any small sliced single-plate file); otherwise that case is skipped.

## MakerWorld: download, inspect & remix a custom plate

When you have a MakerWorld link and only want specific parts from across its plates (for example, replacement
parts in chosen filament colours), run the four-step workflow — no browser scraping required, using your own
Bambu Cloud login token (`cloud/bambu_cloud.py login`):

```bash
# 1. Inspect profiles & download the .3mf via Bambu Cloud API (saved to ~/.bam-agent/downloads/)
agentctl makerworld info https://makerworld.com/models/3709942
agentctl makerworld download https://makerworld.com/models/3709942

# 2. List every plate, object ID, name, extruder, MMU paint_color, and filament slot
agentctl makerworld parts ~/.bam-agent/downloads/mw_3709942_*.3mf

# 3. Cherry-pick objects across plates (ID[:EXTRUDER[@ROT_DEG]]; repeat an ID to clone),
#    auto-pack onto Plate 1, preserve MMU paint faces, slice with meshes, and open in bam-studio
agentctl makerworld remix ~/.bam-agent/downloads/mw_3709942_*.3mf \
  --out ./custom_plate.3mf \
  --pick 8:1 --pick 20:1 --pick 34:1@90 --pick 57:7 \
  --plate-name "Replacement parts" --bed smooth --slice --open
```

The same four steps are available over MCP as `makerworld_info`, `makerworld_download`, `makerworld_parts`, and
`makerworld_remix`.

## Cloud status & camera

```
python3 cloud/bambu_cloud.py login    # you type email, password and the emailed code; saves only a token (0600)
python3 cloud/bambu_cloud.py watch    # subscribe, merge the report deltas, write cloud-status.json
python3 cloud/bambu_cloud.py check
python3 cloud/p1_camera.py snap out.jpg   # LAN live view (port 6000, "LAN Only Liveview" on in printer settings)
```

Standard library only (a minimal MQTT 3.1.1 client over TLS). It publishes one message: the documented
full-status request ("pushall"), on connect, every 5 minutes, and on demand when an action touches `want-pushall`.
The token lasts about three months. No keys are taken from any Bambu app.

## Safety

- Actions move the real printer. `stop` cancels the print; `load`/`unload` heat the nozzle to 250 °C.
- `print` sends whatever is in the sliced file — check the plate is clear first (`agentctl camera`).
- The app comes to the front for each action (it ignores background clicks). It waits for 5 s without
  keyboard/mouse use first (`BSAPP_IDLE_PAUSE`), then restores the previous app and the pointer.
- Never type passwords or access codes into the app from a script.

## Layout

- `agentctl` — CLI entrypoint.
- `bam-agent-mcp` — stdio MCP server wrapping `agentctl` (zero extra dependencies).
- `bin/daily-selftest` — daily validation, Bambu Studio version watcher, token-expiry check, and repair brief generator.
- `gui/bsapp.py` — window pinning, capture, activation, the click guard, quitting.
- `gui/cloud.py` — read-only `cloud-status.json` reader and `want-pushall` trigger for action verification.
- `gui/tabs.py` — top tab bar reading and switching.
- `gui/device.py` — the Device tab: anchors, controls, every action with screen + cloud verification, popover
  cleanup and `dry_run`, AMS dialogs.
- `gui/slicer.py` — headless Bambu Studio CLI wrapper (`--info`, `--slice --min-save --export-3mf`, `--skip-objects`).
- `gui/printjob.py` — headless CLI slice (`--min-save`) → open directly on Preview → Send print job dialog → cloud-verified send confirmation.
- `gui/ax.py` — Accessibility for the native parts (Colors panel, window raise, stray dialogs).
- `gui/screen_status.py` — macOS Vision OCR.
- `gui/evidence.py` — evidence bundles.
- `gui/server.py` — bsgui.
- `cloud/bambu_cloud.py` — read-only cloud status listener.
- `cloud/makerworld.py` — MakerWorld design lookup, authenticated Bambu Cloud `.3mf` download, part inspector, and collision-free plate remixer.
- `cloud/p1_camera.py` — on-demand LAN live view camera client (port 6000).
- `gcode_inspect/` — headless `.gcode.3mf`/`.gcode` parser, deterministic preflight linter, slice differ, and Bambu-parity PNG layer renderer.
- `workspace/` — localhost HTTP+SSE shared workspace bridge (`server.py`), universal `.3mf`/`.stl`/`.obj`/`.glb` assembly loader (`assembly.py`), shared filament catalog & live AMS reader (`filaments.py`), and zero-build Three.js + Canvas frontend (`web/`).

## License

MIT — see `LICENSE`.
