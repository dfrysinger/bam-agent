#!/usr/bin/env node
// BamStudio Phase 1 — Live Playwright E2E + visual-proof suite (CHK-07)
// Exercises AC-1..AC-10 at mobile (390x844) and desktop (1280x900) viewports
// against the isolated stub-hardware harness with zero console/page errors.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

const PLAYWRIGHT_MOD = process.env.PLAYWRIGHT_MODULE || 'playwright';
const PYTHON_BIN = process.env.PYTHON_BIN || 'python3';
const SHOT_DIR = process.env.SHOT_DIR || path.join(process.cwd(), '.e2e-shots');
fs.mkdirSync(SHOT_DIR, { recursive: true });

const { chromium } = await import(
  PLAYWRIGHT_MOD.startsWith('/') ? pathToFileURL(PLAYWRIGHT_MOD).href : PLAYWRIGHT_MOD
);

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const harnessPath = path.join(repoRoot, 'tests', 'e2e_phase1_harness.py');

const proc = spawn(PYTHON_BIN, [harnessPath], { stdio: ['ignore', 'pipe', 'pipe'] });
proc.stderr.on('data', (chunk) => process.stderr.write(`[harness] ${chunk}`));

const readyInfo = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Harness startup timed out')), 25000);
  const rl = readline.createInterface({ input: proc.stdout });
  rl.on('line', (line) => {
    try {
      const parsed = JSON.parse(line);
      if (parsed.ok && parsed.ws_port) {
        clearTimeout(timer);
        resolve(parsed);
      }
    } catch (_) {}
  });
  proc.on('exit', (code) => {
    clearTimeout(timer);
    reject(new Error(`Harness exited early with code ${code}`));
  });
});

const baseUrl = `http://127.0.0.1:${readyInfo.ws_port}`;
const ctlUrl = `http://127.0.0.1:${readyInfo.hw_port}/test-ctl`;

async function setHw(patch) {
  const r = await fetch(ctlUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!r.ok) throw new Error(`test-ctl failed: ${r.status}`);
}

const browser = await chromium.launch({
  headless: true,
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-webgl'],
});

const consoleErrors = [];
const pageErrors = [];

try {
  // ==================== MOBILE 390x844 FULL END-TO-END FLOW ====================
  const mobCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    hasTouch: true,
    isMobile: true,
  });
  const page = await mobCtx.newPage();
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(`[mobile] ${msg.text()}`);
  });
  page.on('pageerror', (err) => pageErrors.push(`[mobile] ${err.message}`));

  await page.goto(baseUrl, { waitUntil: 'networkidle' });
  await page.waitForSelector('#loading-overlay', { state: 'hidden', timeout: 15000 });
  await page.waitForSelector('#btn-top-print:not(.hidden)', { timeout: 10000 });
  await page.waitForTimeout(450);

  // Verify initial Print Model view loaded cleanly with generated topbar Print button
  await page.screenshot({ path: path.join(SHOT_DIR, '01_mobile_model_idle.png') });

  // 1. Open Direct-Action Left Plates Drawer -> verify Plate 1 / Plate 2, expand parts, Select All, gear popover
  await page.click('#btn-mob-left');
  await page.waitForSelector('#left-panel.mob-open', { timeout: 5000 });
  await page.waitForSelector('.pl-card', { timeout: 5000 });
  const plateTitles = await page.locator('.pl-title').allTextContents();
  assert(plateTitles.some((t) => t.includes('Plate 1')), `Expected Plate 1 in ${JSON.stringify(plateTitles)}`);
  assert(plateTitles.some((t) => t.includes('Plate 2')), `Expected Plate 2 in ${JSON.stringify(plateTitles)}`);

  // Expand Plate 1 parts list -> verify full unclipped card & part rows, SVG icons, no per-row delete, and Eye keeps drawer open!
  await page.locator('.pl-card').first().locator('.pl-exp-btn').click();
  await page.waitForSelector('.pl-part-row', { timeout: 4000 });
  const partCountBefore = await page.locator('.pl-part-row').count();
  assert(partCountBefore === 3, `Expected 3 parts on Plate 1, got ${partCountBefore}`);
  assert((await page.locator('.pl-del-btn, .pl-part-del').count()) === 0, 'Per-row delete buttons should be removed');
  const drawerMetrics = await page.evaluate(() => {
    const lp = document.getElementById('left-panel');
    const cs = getComputedStyle(lp);
    const width = lp.getBoundingClientRect().width;
    const cards = [...document.querySelectorAll('.pl-card-main')].map((el) => el.getBoundingClientRect().height);
    const rows = [...document.querySelectorAll('.pl-part-row')].map((el) => el.getBoundingClientRect().height);
    const svgs = document.querySelectorAll('.pl-part-hide svg, .pl-exp-btn svg').length;
    return { overflowY: cs.overflowY, touchAction: cs.touchAction, width, cards, rows, svgs };
  });
  assert(drawerMetrics.width >= 370, `Expected full inset mobile drawer width (~374px on 390px viewport), got ${drawerMetrics.width}`);
  assert(drawerMetrics.overflowY === 'auto', `Expected #left-panel overflow-y auto on mobile, got ${drawerMetrics.overflowY}`);
  assert(drawerMetrics.touchAction.includes('pan-y'), `Expected #left-panel touch-action pan-y, got ${drawerMetrics.touchAction}`);
  assert(drawerMetrics.cards.every((h) => h >= 56), `Plate cards should not be squished: ${JSON.stringify(drawerMetrics.cards)}`);
  assert(drawerMetrics.rows.length === 3 && drawerMetrics.rows.every((h) => h >= 44), `Expanded part rows should be full height: ${JSON.stringify(drawerMetrics.rows)}`);
  assert(drawerMetrics.svgs >= 5, `Expected crisp SVG line-art icons, got ${drawerMetrics.svgs}`);

  // Tapping Eye icon inside Left Drawer must keep Left Drawer OPEN and NEVER flash the loading overlay!
  await page.evaluate(() => {
    window.__eyeOverlayFlashed = false;
    const ov = document.getElementById('loading-overlay');
    const obs = new MutationObserver(() => {
      if (!ov.classList.contains('hidden')) window.__eyeOverlayFlashed = true;
    });
    obs.observe(ov, { attributes: true, attributeFilter: ['class'] });
    window.__eyeObs = obs;
  });
  await page.locator('.pl-part-hide').first().click();
  await page.waitForTimeout(400);
  const eyeCheck = await page.evaluate(() => {
    window.__eyeObs?.disconnect();
    return {
      stillOpen: document.getElementById('left-panel').classList.contains('mob-open'),
      overlayFlashed: Boolean(window.__eyeOverlayFlashed),
    };
  });
  assert(eyeCheck.stillOpen, 'Tapping Eye icon inside Left Drawer must NOT close the drawer');
  assert(!eyeCheck.overlayFlashed, 'Tapping Eye icon must NOT flash the full-screen loading overlay');
  // Toggle Eye back so part stays visible for subsequent checks
  await page.locator('.pl-part-hide').first().click();
  await page.waitForTimeout(350);

  // Verify Apple-style Select mode: no checkboxes by default; tap selects/deselects; Select reveals checkboxes & unified count!
  assert((await page.locator('.pl-part-row .pl-chk').count()) === 0, 'Checkboxes should be hidden until Select mode is entered');
  await page.click('#btn-pl-select-mode');
  await page.waitForSelector('.pl-part-row .pl-chk', { timeout: 3000 });
  assert((await page.locator('.pl-part-row .pl-chk').count()) === 3, 'Expected 3 checkboxes in Select mode');
  await page.locator('.pl-part-row').nth(0).click();
  await page.locator('.pl-part-row').nth(1).click();
  const bulkCountTxt = await page.locator('#plates-bulk-count').textContent();
  assert(bulkCountTxt.includes('2 parts selected'), `Expected 2 parts selected in bulk bar, got: ${bulkCountTxt}`);
  // Verify floating/sticky bulk bar stays fully visible inside the Left Drawer viewport!
  const partsBarVis = await page.evaluate(() => {
    const p = document.getElementById('left-panel').getBoundingClientRect();
    const b = document.getElementById('plates-bulk-bar').getBoundingClientRect();
    return { top: b.top, bottom: b.bottom, pTop: p.top, pBottom: p.bottom, inside: b.top >= p.top - 2 && b.bottom <= p.bottom + 2 };
  });
  assert(partsBarVis.inside, `Floating parts bulk bar fell outside #left-panel viewport: ${JSON.stringify(partsBarVis)}`);
  await page.screenshot({ path: path.join(SHOT_DIR, '02b_mobile_plates_select_mode.png') });

  // Create a new empty plate, then test Plate Select mode mutual exclusivity & multi-plate Delete!
  const plateCountBeforeNew = await page.locator('.pl-card').count();
  await page.locator('.pl-new-card').first().click();
  await page.waitForTimeout(450);
  const plateCountAfterNew = await page.locator('.pl-card').count();
  assert(plateCountAfterNew === plateCountBeforeNew + 1, `Expected ${plateCountBeforeNew + 1} plates after + Plate, got ${plateCountAfterNew}`);
  // Re-expand Plate 1 and enter Part Select mode, then tap Plates "Select" -> must collapse parts & switch cleanly to Plate Select!
  await page.locator('.pl-card .pl-exp-btn').first().click();
  await page.waitForSelector('#btn-pl-select-mode', { timeout: 3000 });
  await page.click('#btn-pl-select-mode');
  await page.waitForSelector('.pl-part-row .pl-chk', { timeout: 3000 });
  await page.click('#btn-plates-select-mode');
  await page.waitForSelector('.pl-card .pl-chk', { timeout: 3000 });
  assert((await page.locator('.pl-parts-list').count()) === 0, 'Entering Plate Select mode must collapse expanded parts');
  assert((await page.locator('.pl-card .pl-chk').count()) === plateCountAfterNew, `Expected ${plateCountAfterNew} plate checkboxes in Plate Select mode`);
  // Select the newly created empty plate and verify floating plate toolbar + Delete!
  await page.locator('.pl-card .pl-card-main').nth(plateCountAfterNew - 1).click();
  const plBulkTxt = await page.locator('#plates-bulk-count').textContent();
  assert(plBulkTxt.includes('1 plate selected'), `Expected 1 plate selected in bulk bar, got: ${plBulkTxt}`);
  const plBarVis = await page.evaluate(() => {
    const p = document.getElementById('left-panel').getBoundingClientRect();
    const b = document.getElementById('plates-bulk-bar').getBoundingClientRect();
    return { inside: b.top >= p.top - 2 && b.bottom <= p.bottom + 2, platesActsVis: !document.getElementById('pbb-plates-acts').classList.contains('hidden') };
  });
  assert(plBarVis.inside && plBarVis.platesActsVis, `Floating plate bulk bar check failed: ${JSON.stringify(plBarVis)}`);
  await page.screenshot({ path: path.join(SHOT_DIR, '02c_mobile_plate_select_mode.png') });
  // Observe the centered blocking busy overlay while deleting Plate 3
  await page.evaluate(() => {
    window.__busyOverlaySeen = false;
    window.__busyOverlayCentered = false;
    const ov = document.getElementById('plate-busy-overlay');
    const obs = new MutationObserver(() => {
      if (!ov.classList.contains('hidden')) {
        window.__busyOverlaySeen = true;
        const r = ov.getBoundingClientRect();
        const c = ov.querySelector('.plate-busy-card').getBoundingClientRect();
        const cx = Math.abs((c.left + c.right) / 2 - window.innerWidth / 2);
        const cy = Math.abs((c.top + c.bottom) / 2 - window.innerHeight / 2);
        window.__busyOverlayCentered = r.width >= window.innerWidth - 2 && r.height >= window.innerHeight - 2 && cx < 4 && cy < 4;
      }
    });
    obs.observe(ov, { attributes: true, attributeFilter: ['class'] });
    window.__busyObs = obs;
  });
  await page.click('#btn-bulk-plates-del');
  await page.waitForSelector('#plate-busy-overlay.hidden', { state: 'attached', timeout: 5000 });
  const busyCheck = await page.evaluate(() => {
    window.__busyObs?.disconnect();
    const ov = document.getElementById('plate-busy-overlay');
    return {
      seen: Boolean(window.__busyOverlaySeen),
      centered: Boolean(window.__busyOverlayCentered),
      hiddenAfter: ov.classList.contains('hidden'),
    };
  });
  assert(busyCheck.seen && busyCheck.centered && busyCheck.hiddenAfter, `Centered blocking busy overlay check failed: ${JSON.stringify(busyCheck)}`);
  assert((await page.locator('.pl-card').count()) === plateCountBeforeNew, `Expected ${plateCountBeforeNew} plates remaining after deleting new plate`);
  assert((await page.locator('.pl-card .pl-chk').count()) === 0, 'Deleting selected plates should exit Plate Select mode');
  // Re-expand Plate 1 for subsequent drawer checks
  await page.locator('.pl-card .pl-exp-btn').first().click();
  await page.waitForSelector('.pl-part-row', { timeout: 3000 });

  // Capture clean expanded Plates Drawer screenshot before gear popover
  await page.screenshot({ path: path.join(SHOT_DIR, '02_mobile_plates_drawer_expanded.png') });

  // Open Consolidate Settings gear popover
  await page.click('#btn-plates-gear');
  await page.waitForSelector('#plates-gear-pop:not(.hidden)', { timeout: 3000 });
  await page.screenshot({ path: path.join(SHOT_DIR, '02_mobile_plates_drawer.png') });
  await page.click('#pg-close');

  // Verify single-tap toggle in browse mode (tap selects & closes mobile drawer like a picker; re-open & tap again deselects; third tap selects for canvas checks)
  await page.locator('.pl-part-nm').first().click();
  await page.waitForFunction(() => !document.getElementById('left-panel').classList.contains('mob-open'), { timeout: 3000 });
  await page.click('#btn-mob-left');
  await page.waitForSelector('#left-panel.mob-open', { timeout: 3000 });
  assert((await page.locator('.pl-part-row.checked').count()) === 1, 'Expected 1 selected row after tap');
  await page.locator('.pl-part-nm').first().click();
  await page.waitForFunction(() => !document.getElementById('left-panel').classList.contains('mob-open'), { timeout: 3000 });
  await page.click('#btn-mob-left');
  await page.waitForSelector('#left-panel.mob-open', { timeout: 3000 });
  assert((await page.locator('.pl-part-row.checked').count()) === 0, 'Expected 0 selected rows after second tap deselect');
  await page.locator('.pl-part-nm').first().click();
  await page.waitForFunction(() => !document.getElementById('left-panel').classList.contains('mob-open'), { timeout: 3000 });
  await page.waitForSelector('#sel-float-chip:not(.hidden)', { timeout: 4000 });
  await page.waitForSelector('#z-rot-handle:not(.hidden)', { timeout: 4000 });
  // Verify #topbar sits at the very bottom on mobile, below selection chip & ViewCube!
  const bottomBarCheck = await page.evaluate(() => {
    const vh = window.innerHeight;
    const tb = document.getElementById('topbar').getBoundingClientRect();
    const chip = document.getElementById('sel-float-chip').getBoundingClientRect();
    const hud = document.getElementById('canvas-hud').getBoundingClientRect();
    return {
      vh, tbTop: tb.top, tbBottom: tb.bottom,
      chipBottom: chip.bottom, hudBottom: hud.bottom,
      atBottom: tb.bottom >= vh - 20 && tb.top > vh - 80,
      belowBottomItems: chip.bottom <= tb.top + 1 && hud.bottom <= tb.top + 1,
    };
  });
  assert(bottomBarCheck.atBottom && bottomBarCheck.belowBottomItems, `Mobile bottom toolbar check failed: ${JSON.stringify(bottomBarCheck)}`);
  await page.screenshot({ path: path.join(SHOT_DIR, '03_mobile_selected_zhandle.png') });

  // Open Context Menu via ⋯ -> verify items & outside-tap dismissal
  await page.click('#btn-chip-more');
  await page.waitForSelector('#part-ctx-menu:not(.hidden)', { timeout: 3000 });
  await page.screenshot({ path: path.join(SHOT_DIR, '04_mobile_ctx_menu.png') });

  // Open Compact Bottom Duplicate Bar (NO scrim!) and verify live ghost preview + ×3 toggle
  await page.click('#part-ctx-menu [data-act="dup"]');
  await page.waitForSelector('#dup-dock:not(.hidden)', { timeout: 4000 });
  await page.waitForTimeout(350);
  const dupBackHidden = await page.locator('#sel-float-chip').evaluate((el) => el.classList.contains('hidden'));
  assert(dupBackHidden, 'Selection bar should be replaced by compact Duplicate bar');
  await page.screenshot({ path: path.join(SHOT_DIR, '05_mobile_duplicate_bar.png') });
  // Return to selection via back chevron
  await page.click('#dup-back');
  await page.waitForSelector('#sel-float-chip:not(.hidden)', { timeout: 3000 });

  // 2. Open Unified Print Drawer -> verify Blocking Cutter-Zone Error + Show 3D Red Highlight + Auto-Fix
  await page.click('#btn-top-print');
  await page.waitForSelector('#print-drawer:not(.hidden)', { timeout: 5000 });
  await page.waitForSelector('.pd-issue-group.err', { timeout: 6000 });
  const errHead = await page.locator('.pd-issue-group.err .pd-issue-head').textContent();
  assert(errHead.includes('Blocking Slice Error'), `Expected blocking slice error, got: ${errHead}`);
  // Verify generated hardware images loaded (naturalWidth > 0)
  const imgsLoaded = await page.locator('.pd-hw-img').evaluateAll((imgs) => imgs.every((i) => i.complete && i.naturalWidth > 0));
  assert(imgsLoaded, 'Generated printer/plate PNG artwork failed to load');
  await page.screenshot({ path: path.join(SHOT_DIR, '06_mobile_print_blocking_err.png') });

  // Tap Show -> verify 3D red violation overlay & violation bar
  await page.locator('[data-show-err="0"]').click();
  await page.waitForSelector('#violation-bar:not(.hidden)', { timeout: 4000 });
  await page.waitForTimeout(350);
  await page.screenshot({ path: path.join(SHOT_DIR, '07_mobile_3d_violation_show.png') });

  // Tap Auto-Fix -> resolves clipping part (Fix & Slice removed in 8d8f7ae) & triggers speculative slice!
  await page.click('#btn-viol-autofix');
  await page.waitForSelector('#violation-bar', { state: 'hidden', timeout: 5000 });
  await page.waitForTimeout(900);

  // Re-open Print Drawer -> verify zero blocking errors, morphing summary bar completed, inline Breakdown + Time|Weight toggle
  await page.click('#btn-top-print');
  await page.waitForSelector('#print-drawer:not(.hidden)', { timeout: 5000 });
  await page.waitForTimeout(450);
  const errCountAfterFix = await page.locator('.pd-issue-group.err').count();
  assert(errCountAfterFix === 0, `Expected 0 blocking errors after Auto-Fix, got ${errCountAfterFix}`);

  // Wait for speculative slice summary to finish rendering before expanding inline Slice Breakdown
  await page.waitForSelector('#pd-summary-sub', { timeout: 8000 });
  await page.click('#pd-summary-card');
  await page.waitForSelector('#pd-bd-acc.open .pd-inline-bd', { timeout: 4000 });
  await page.waitForTimeout(250);
  await page.click('#pd-feat-seg [data-fm="weight"]');
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(SHOT_DIR, '08_mobile_print_breakdown.png') });
  // Collapse breakdown back so AMS & Options are prominently visible
  await page.click('#pd-summary-card');
  await page.waitForTimeout(150);

  // Verify 2x2 Options Grid closed summaries (Video | Auto Off | Calib | Preheat)
  const videoSummary = await page.locator('#pd-opt-video > span').textContent();
  const calibSummary = await page.locator('#pd-opt-calib > span').textContent();
  const preheatClosed = await page.locator('#pd-opt-preheat > span').textContent();
  assert(videoSummary === 'Off', `Unexpected Video closed summary: ${videoSummary}`);
  assert(calibSummary === 'Bed Level', `Unexpected Calib closed summary: ${calibSummary}`);
  assert(preheatClosed === 'Off', `Unexpected Preheat closed summary: ${preheatClosed}`);

  // Toggle Preheat ON and check updated summary
  await page.click('#pd-opt-preheat');
  await page.waitForSelector('#pd-heat-tog', { timeout: 3000 });
  await page.click('#pd-heat-tog');
  const preheatSummary = await page.locator('#pd-opt-preheat > span').textContent();
  assert(preheatSummary.includes('100° · 30m'), `Expected 100° · 30m preheat summary, got ${preheatSummary}`);
  await page.click('#pd-opt-preheat');

  // Open AMS dropdown on first row -> verify compatible-first grouping
  await page.locator('[data-ams-toggle]').first().click();
  await page.waitForSelector('.pd-ams-dd', { timeout: 3000 });
  await page.screenshot({ path: path.join(SHOT_DIR, '09_mobile_print_ams_dropdown.png') });

  // Open Edit AMS -> RFID slot Material-filtered Profile Editor
  await page.click('#pd-edit-ams');
  await page.waitForSelector('.pd-tray-card', { timeout: 4000 });
  await page.locator('[data-edit-slot="A1"]').click();
  await page.waitForSelector('#ed-mat-chips', { timeout: 5000 });
  await page.waitForTimeout(350);
  const rfidBadge = await page.locator('.pd-prof-pick .pd-rfid').textContent();
  assert(rfidBadge.includes('RFID Override'), `Expected RFID Override badge on A1, got ${rfidBadge}`);
  await page.screenshot({ path: path.join(SHOT_DIR, '10_mobile_ams_profile_editor.png') });
  await page.click('#ed-back');
  await page.click('#ams-back');

  // Test inline AMS-offline recovery (AC-9)
  await setHw({ ams_online: false });
  await page.click('#pd-close');
  await page.click('#btn-top-print');
  await page.waitForSelector('.pd-inline-strip.warn', { timeout: 5000 });
  const amsOffTxt = await page.locator('.pd-inline-strip.warn').textContent();
  assert(amsOffTxt.includes('AMS not responding'), `Expected inline AMS offline strip, got ${amsOffTxt}`);
  const ctaExt = await page.locator('#pd-start-print strong').textContent();
  assert(ctaExt.includes('External Spool'), `Expected External Spool CTA when AMS offline, got ${ctaExt}`);
  await page.screenshot({ path: path.join(SHOT_DIR, '11_mobile_ams_offline_recovery.png') });

  // Test inline Printer-offline recovery (AC-9)
  await setHw({ ams_online: true, connected: false, plug_state: 'ON' });
  await page.click('#pd-retry-hw');
  await page.waitForSelector('.pd-inline-strip.err', { timeout: 5000 });
  const prOffTxt = await page.locator('.pd-inline-strip.err').textContent();
  assert(prOffTxt.includes('offline'), `Expected inline printer offline strip, got ${prOffTxt}`);
  await page.screenshot({ path: path.join(SHOT_DIR, '12_mobile_printer_offline_recovery.png') });

  // Test Printer RUNNING / Busy state disables Print CTA cleanly and displays finish clock ETA
  await setHw({ connected: true, ams_online: true, plug_state: 'ON', state: 'RUNNING', progress: 47, remaining_time: 72 });
  await page.click('#pd-retry-hw');
  await page.waitForFunction(() => document.getElementById('pd-start-print')?.disabled === true && document.getElementById('pd-start-print')?.textContent.includes('Printing'), { timeout: 5000 });
  const busyCta = await page.locator('#pd-start-print strong').textContent();
  const busySub = await page.locator('#pd-start-print span').textContent();
  assert(busyCta.includes('is Printing'), `Expected Printing busy CTA, got ${busyCta}`);
  assert(busySub.includes('Finishes ~') && busySub.includes('1h 12m left'), `Expected finish ETA in busy CTA, got ${busySub}`);
  await page.screenshot({ path: path.join(SHOT_DIR, '12b_mobile_printer_busy.png') });

  // Restore online IDLE -> verify Plate Select -> Select All -> Consolidate + Undo via Left Drawer
  await setHw({ connected: true, ams_online: true, plug_state: 'ON', state: 'IDLE', progress: 0 });
  await page.click('#pd-close');
  await page.click('#btn-mob-left');
  await page.waitForSelector('#left-panel.mob-open', { timeout: 4000 });
  await page.click('#btn-plates-select-mode');
  await page.waitForSelector('#btn-plates-select-all:not(.hidden)', { timeout: 3000 });
  await page.click('#btn-plates-select-all');
  await page.waitForSelector('#btn-bulk-plates-consolidate', { timeout: 3000 });
  await page.click('#btn-bulk-plates-consolidate');
  await page.waitForSelector('#toast .toast-undo-btn', { timeout: 10000 });
  const toastTxt = await page.locator('#toast').textContent();
  assert(toastTxt.includes('2 → 1') && toastTxt.includes('Undo'), `Expected Consolidated 2 → 1 + Undo toast, got: ${toastTxt}`);
  const cardsAfterCons = await page.locator('.pl-card').count();
  assert(cardsAfterCons === 1, `Expected 1 plate after consolidating 2->1, got ${cardsAfterCons}`);

  // Tap Undo -> restores 2 plates!
  await page.click('.toast-undo-btn');
  await page.waitForFunction(() => document.querySelectorAll('.pl-card').length === 2, { timeout: 6000 });
  const cardsAfterUndo = await page.locator('.pl-card').count();
  assert(cardsAfterUndo === 2, `Expected 2 plates after Undo, got ${cardsAfterUndo}`);

  // Close drawer and verify tapping Sliced tab on an unsliced/edited plate auto-slices AND switches into 3d_sliced!
  await page.click('#btn-mob-left');
  await page.click('#top-plate-mode [data-pview="3d_sliced"]');
  await page.waitForFunction(
    () => document.querySelector('#top-plate-mode [data-pview="3d_sliced"]')?.classList.contains('active')
      && !document.getElementById('slice-v-rail')?.classList.contains('hidden'),
    { timeout: 10000 }
  );
  await mobCtx.close();

  // ==================== DESKTOP 1280x900 SANITY & VISUAL PROOF ====================
  const deskCtx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const dPage = await deskCtx.newPage();
  dPage.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(`[desktop] ${msg.text()}`);
  });
  dPage.on('pageerror', (err) => pageErrors.push(`[desktop] ${err.message}`));

  await dPage.goto(baseUrl, { waitUntil: 'networkidle' });
  await dPage.waitForSelector('#loading-overlay', { state: 'hidden', timeout: 15000 });
  await dPage.waitForSelector('#btn-top-print:not(.hidden)', { timeout: 10000 });
  await dPage.click('#btn-top-print');
  await dPage.waitForSelector('#print-drawer:not(.hidden)', { timeout: 5000 });
  await dPage.waitForTimeout(450);
  await dPage.screenshot({ path: path.join(SHOT_DIR, '13_desktop_plates_and_print_drawer.png') });
  await deskCtx.close();

  assert(consoleErrors.length === 0, `Console errors encountered: ${consoleErrors.join(' | ')}`);
  assert(pageErrors.length === 0, `Page errors encountered: ${pageErrors.join(' | ')}`);
  console.log(JSON.stringify({ ok: true, shots_dir: SHOT_DIR, mobile_and_desktop_passed: true }));
} finally {
  await browser.close();
  proc.kill('SIGTERM');
}
