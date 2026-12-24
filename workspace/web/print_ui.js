// BamStudio Phase 1 — Unified Print Drawer, Inline Slice Breakdown, AMS Profile Editor & Host Pipeline
import { createProgressBarManager } from './progress_bar.js';
import { chevronHtml, openAccordion, closeAccordion, animateAccordionsIn, openSheet, closeSheet } from './ui_motion.js';
import { acceptRevision, escHtml as esc, fmtDuration, safeCssColor } from './shared/utils.js';
import { apiGet, apiPost } from './shared/api.js';
import {
  normalizeVideoMode,
  videoSummaryLabel,
  autoPowerSummaryLabel,
  renderVideoOptionPanel,
  renderAutoPowerOptionPanel,
  renderOptionsGridHtml,
  bindOptionsGridEvents,
} from './options_grid.js';

const QUICK_SWATCHES = ['#1C2026', '#5A6578', '#E8EDF5', '#E86A24', '#D93838', '#F2C94C', '#38A169', '#2D7DD2'];
const MATERIAL_FILTERS = ['ALL', 'PLA', 'PETG', 'ASA', 'ABS', 'TPU'];

function fmtTime(sec) {
  return fmtDuration(sec, { empty: '—', minMinutes: true });
}

function fmtFinishClock(remainingMin) {
  if (remainingMin == null || Number.isNaN(Number(remainingMin)) || Number(remainingMin) <= 0) return '';
  const mins = Math.round(Number(remainingMin));
  const eta = new Date(Date.now() + mins * 60000);
  const clock = eta.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return `Finishes ~${clock} (${fmtTime(mins * 60)} left)`;
}

export function createPrintUI(ctx) {
  const {
    $, getState, toast, onStateUpdated, onShowViolation3D, onShowLintFinding, onSplitByColor,
    onSwitchToSliced, onSwitchToModel, onOpenPlateEditRefresh, onSelectPlate, onOpenDashboard,
    isPlateLoading, canvasProgress, progMgr: sharedProgMgr,
  } = ctx;

  let drawerOpen = false;
  let subView = 'main'; // 'main' | 'ams_list' | 'ams_edit' | 'printers'
  let editSlot = null;
  let editState = { material: 'ALL', profile_id: '', profile_name: '', color_hex: '#5A6578', name: '', is_rfid: false, search: '' };
  let profilesCache = [];
  let printCtx = null;
  const ctxCacheByPlate = new Map(); // plateId -> last PrintContext (instant 0ms open on revisit!)
  let breakdownOpen = false;
  let featureMode = 'time'; // 'time' | 'weight'
  let warningsOpen = false;
  const openIssueClusters = new Set();
  const showAllClusters = new Set();
  let openAmsDropdownKey = null;
  let openOptPop = null; // null | 'video' | 'auto_power' | 'calib' | 'preheat' | 'plate'
  let animateOptPop = null; // tracks freshly opened tile for smooth enter animation without re-animating on inner clicks
  let wakingManual = false;
  let autoPowerRulesOpen = false;
  let sliceQueue = { running: null, queued: [], queued_count: 0, by_plate: {} };
  const queueRevTracker = { bootId: null, rev: -1 };
  let plateLoadingFlag = false;
  let lastRunningSliceKey = null;
  let lastRunningPlateId = null;
  let loading3DPlateId = null;
  let activeJob = null;
  let livePrinterStatus = null;
  let pollTimer = null;
  let bgStatusTimer = null;
  const progMgr = sharedProgMgr || createProgressBarManager();

  function canonicalSliceKey(k) {
    if (k == null) return null;
    return Array.isArray(k) ? JSON.stringify(k) : String(k);
  }

  function sliceTimeoutMs(job = null) {
    return Math.max(15000, Number(job?.timeout_s || printCtx?.timeouts?.slice_s || 180) * 1000);
  }

  function sliceSteps(job = null) {
    return [
      { id: 'slice', timeoutMs: sliceTimeoutMs(job) },
      { id: 'load_3d', timeoutMs: 25000 },
    ];
  }

  function getPlateSliceJob(plateId = null) {
    const pid = plateId || getState()?.active_plate_id || null;
    if (!pid) return null;
    return sliceQueue?.by_plate?.[pid] || null;
  }

  function applySliceQueue(sq, { fromHttp = false } = {}) {
    if (!sq || typeof sq !== 'object') return false;
    if (!acceptRevision(queueRevTracker, sq.queue_boot_id, sq.queue_rev)) return false;
    const prevRunPid = lastRunningPlateId;
    const prevRunKey = lastRunningSliceKey;
    const nextQueued = Array.isArray(sq.queued) ? sq.queued : [];
    // Backwards-safe fallback for any snapshot without queue_rev
    if (fromHttp && sq.queue_rev == null && !sq.running && sliceQueue.running && nextQueued.some((q) => q.plate_id === sliceQueue.running.plate_id)) {
      return false;
    }
    sliceQueue = {
      running: sq.running || null,
      queued: nextQueued,
      queued_count: Number(sq.queued_count || nextQueued.length || 0),
      by_plate: sq.by_plate || {},
    };
    const run = sliceQueue.running;
    if (run && run.plate_id) {
      const skey = sliceTrackKey(run.plate_id);
      const runKeyStr = canonicalSliceKey(run.slice_key);
      const isNewJob = Boolean(prevRunKey && runKeyStr && prevRunKey !== runKeyStr && prevRunPid === run.plate_id);
      if (isNewJob) progMgr.clear(skey);
      // Seed monotonic 2-step bar (slice + load_3d) from server elapsed_s — NEVER restarts or jumps backward!
      progMgr.ensure(skey, {
        steps: sliceSteps(run),
        initialElapsedMs: Math.max(0, Number(run.elapsed_s || 0) * 1000),
      });
      lastRunningPlateId = run.plate_id;
      lastRunningSliceKey = runKeyStr || prevRunKey || null;
    } else if (nextQueued.length === 1 && nextQueued[0]?.plate_id) {
      // Single item just enqueued into an idle worker — start its monotonic progress immediately!
      const q0 = nextQueued[0];
      progMgr.ensure(sliceTrackKey(q0.plate_id), {
        steps: sliceSteps(q0),
        initialElapsedMs: 0,
      });
    } else {
      if (prevRunPid && prevRunPid !== loading3DPlateId) {
        const oldKey = sliceTrackKey(prevRunPid);
        const ctrl = progMgr.get(oldKey);
        if (ctrl && ctrl.getStatus() === 'running') progMgr.clear(oldKey);
      }
      lastRunningPlateId = null;
      lastRunningSliceKey = null;
    }
    updateAutoSlicePill();
    if (drawerOpen) renderDrawer();
    return true;
  }

  async function cancelPlateSlice(plateId = null) {
    try {
      const targetPid = plateId || sliceQueue.running?.plate_id || getState()?.active_plate_id || null;
      if (targetPid) progMgr.clear(sliceTrackKey(targetPid));
      const res = await apiPost('/api/slice/cancel', { plate_id: targetPid });
      if (res.queue) applySliceQueue(res.queue);
      toast('Slice cancelled', 1600);
    } catch (e) {
      toast(`Cancel failed: ${e.message}`, 2400);
    }
  }

  async function prioritizePlateSlice(plateId) {
    if (!plateId) return;
    try {
      const res = await apiPost('/api/slice/prioritize', { plate_id: plateId });
      if (res.queue) applySliceQueue(res.queue);
      toast('Prioritized slice', 1600);
    } catch (e) {
      toast(`Prioritize failed: ${e.message}`, 2400);
    }
  }

  function bootTrackKey(prId) {
    return `boot:${prId || 'default'}`;
  }

  function sliceTrackKey(plateId) {
    return `slice:${plateId || getState()?.active_plate_id || 'active'}`;
  }

  function pipeTrackKey(job) {
    return `pipe:${job?.id || job?.printer_id || 'job'}`;
  }

  function filamentSlotKey(m) {
    if (m?.slot_key) return String(m.slot_key);
    const fid = m?.filament_id != null ? Number(m.filament_id) : (Number(m?.model_idx ?? 0) + 1);
    return `fil_${Number.isFinite(fid) && fid >= 1 ? Math.trunc(fid) : 1}`;
  }

  function filamentIdFor(m) {
    if (m?.filament_id != null && Number.isFinite(Number(m.filament_id))) return Math.trunc(Number(m.filament_id));
    return Math.max(1, Math.trunc(Number(m?.model_idx ?? 0)) + 1);
  }

  const opts = {
    video: { mode: 'off', hifps: false, fail_only: false, timelapse: false },
    auto_power: { enabled: false, delay_min: 60, cool_nozzle_c: 50 },
    calib: {
      bed_leveling: true,
      bed_leveling_mode: 'auto', // 'auto' | 'on' | 'off' for mode-2 printers
      flow_calibration: false,
      flow_calibration_mode: 'auto', // 'auto' | 'on' | 'off' for auto_flow_calibration printers
      nozzle_offset_calibration: true,
      first_layer_inspect: true,
      high_tempbed_calibration: false,
      multi_diameter_calibration: false,
      build_plate_marker_detect: true,
      motor_noise_cali: false,
    },
    preheat: { enabled: false, temp_c: 100, duration_min: 30, chamber_temp_c: 0, touched: false },
  };

  function hydratePrinterAutomationOpts(ctx) {
    const rawMode = ctx?.video?.mode;
    const vMode = typeof rawMode === 'string' ? rawMode.trim().toLowerCase() : '';
    if (vMode === 'hifps' || vMode === 'hifps_fail' || vMode === 'off') {
      opts.video.mode = vMode;
      opts.video.hifps = vMode !== 'off';
      opts.video.fail_only = vMode === 'hifps_fail';
    }
    if (ctx?.auto_power && typeof ctx.auto_power === 'object') {
      opts.auto_power = {
        ...ctx.auto_power,
        enabled: Boolean(ctx.auto_power.enabled),
        delay_min: Number(ctx.auto_power.delay_min ?? 60),
        cool_nozzle_c: Number(ctx.auto_power.cool_nozzle_c ?? 50),
      };
    }
  }

  function hasHostVideoCapability() {
    return Boolean(printCtx?.printer?.capabilities?.host_video_capture || printCtx?.video?.ffmpeg_available);
  }

  function autoPowerClosedLabel() {
    return autoPowerSummaryLabel(opts.auto_power);
  }

  // ==================== CLOSED-FORM OPTION SUMMARIES (AC-8) ====================

  function videoClosedLabel() {
    const hostCap = hasHostVideoCapability();
    return videoSummaryLabel({
      mode: normalizeVideoMode(opts.video),
      timelapse: opts.video.timelapse,
      hostCap,
    });
  }

  function calibClosedLabel() {
    const caps = printCtx?.printer?.capabilities || {};
    const bedMode2 = Number(caps.bed_leveling_mode || 1) >= 2;
    const bedOn = bedMode2 ? opts.calib.bed_leveling_mode !== 'off' : Boolean(opts.calib.bed_leveling);
    const flCap = Boolean(caps.flow_calibration);
    const flAuto = Boolean(caps.auto_flow_calibration);
    const flOn = flCap && (flAuto ? opts.calib.flow_calibration_mode !== 'off' : Boolean(opts.calib.flow_calibration));
    const extras = [];
    if (caps.nozzle_offset_calibration && opts.calib.nozzle_offset_calibration) extras.push('Offset');
    if (caps.first_layer_inspect && opts.calib.first_layer_inspect) extras.push('LiDAR');
    if (caps.high_tempbed_calibration && opts.calib.high_tempbed_calibration) extras.push('Hi-Temp');
    if (caps.multi_diameter_calibration && opts.calib.multi_diameter_calibration) extras.push('Multi-Ø');
    if (caps.motor_noise_cali && opts.calib.motor_noise_cali) extras.push('Noise');
    if (!extras.length) {
      if (bedOn && flOn) return 'Bed + Flow';
      if (bedOn) return bedMode2 && opts.calib.bed_leveling_mode === 'auto' ? 'Bed Auto' : 'Bed Level';
      if (flOn) return 'Flow';
      return 'Off';
    }
    const parts = [];
    if (bedOn) parts.push('Bed');
    if (flOn) parts.push('Flow');
    parts.push(...extras);
    return parts.length <= 2 ? parts.join(' + ') : `${parts[0]} +${parts.length - 1}`;
  }

  function preheatClosedLabel() {
    const caps = printCtx?.printer?.capabilities || {};
    const chmT = caps.chamber_heater ? Number(opts.preheat.chamber_temp_c || 0) : 0;
    if (opts.preheat.enabled && chmT > 0) return `${opts.preheat.temp_c}° · C${chmT}°`;
    if (opts.preheat.enabled) return `${opts.preheat.temp_c}° · ${opts.preheat.duration_min}m`;
    if (chmT > 0) return `Chamber ${chmT}°C`;
    return 'Off';
  }

  // ==================== TOPBAR PRINT BUTTON & AUTO-SLICE PILL ====================

  function isPrinterActivelyPrinting() {
    const st = livePrinterStatus || printCtx?.status || null;
    if (st && st.connected) {
      const ps = String(st.state || '').toUpperCase();
      if (st.busy || ['RUNNING', 'PREPARE', 'PAUSE', 'PAUSED'].includes(ps)) return true;
      // Live printer confirms it is idle/finished -> don't show stale "Printing"
      return false;
    }
    return Boolean(activeJob && activeJob.state === 'printing');
  }

  function resolvePrinterId() {
    return printCtx?.printer?.id || getState()?.selected_printer_id || null;
  }

  async function pollBackgroundPrinterStatus() {
    if (drawerOpen || document.hidden) return;
    try {
      const prId = resolvePrinterId();
      if (!prId) return;
      const data = await apiGet(`/api/printers/${encodeURIComponent(prId)}/status`);
      if (data.status) livePrinterStatus = data.status;
      if (data.job !== undefined) activeJob = data.job;
      updateTopbarPrintBtn();
    } catch (_) {
      // Quietly ignore transient offline/gateway errors during background poll
    }
  }

  function ensureBgStatusPoll() {
    if (bgStatusTimer) return;
    pollBackgroundPrinterStatus();
    bgStatusTimer = setInterval(pollBackgroundPrinterStatus, 12000);
  }

  function updateTopbarPrintBtn() {
    const btn = $('btn-top-print');
    if (!btn) return;
    const st = getState();
    const inPrint = Boolean(st && st.world === 'print');
    btn.classList.toggle('hidden', !inPrint);
    if (!inPrint) return;
    ensureBgStatusPoll();

    btn.classList.remove('print-active', 'print-printing', 'print-err', 'print-ready', 'is-pending');
    const j = activeJob;
    const pSt = livePrinterStatus || printCtx?.status || null;
    const isPipelineActive = Boolean(j && ['booting', 'slicing', 'verifying_ams', 'preheating', 'sending'].includes(j.state));
    const isActivelyPrinting = isPrinterActivelyPrinting();
    const plateBusy = Boolean((plateLoadingFlag || isPlateLoading?.()) && !isPipelineActive && !isActivelyPrinting);
    btn.disabled = plateBusy;
    if (plateBusy) {
      btn.classList.add('is-pending');
      btn.innerHTML = `<span>Print</span>`;
      btn.title = 'Loading plate…';
    } else if (isPipelineActive) {
      btn.classList.add('print-active');
      btn.innerHTML = `<span class="pd-mini-spin white"></span><span>${esc(j.verb || 'Starting…')}</span>`;
      btn.title = 'Print pipeline active — click to view progress';
    } else if (isActivelyPrinting) {
      btn.classList.add('print-printing');
      const pct = (pSt && pSt.connected && Number.isFinite(Number(pSt.progress)) && Number(pSt.progress) > 0 && Number(pSt.progress) < 100)
        ? ` ${Math.round(Number(pSt.progress))}%`
        : '';
      btn.innerHTML = `<span class="pd-live-dot"></span><span>Printing${pct}</span>`;
      btn.title = 'Printer is printing — click to view status & dashboard';
    } else if (j && j.state === 'failed') {
      btn.classList.add('print-err');
      btn.innerHTML = `<span>Print</span><span class="pd-err-badge">!</span>`;
      btn.title = 'Last print failed — click for details';
    } else if (st.has_slice && st.plate_view === '3d_sliced') {
      btn.classList.add('print-ready');
      btn.innerHTML = `<span>Print</span>`;
      btn.title = 'Open Print & AMS Drawer';
    } else {
      btn.innerHTML = `<span>Print</span>`;
      btn.title = 'Open Print & AMS Drawer';
    }
    updateAutoSlicePill();
  }

  function updateAutoSlicePill() {
    const pill = $('autoslice-pill');
    const st = getState();
    const run = sliceQueue.running;
    const activePid = st?.active_plate_id || null;
    const runPid = run?.plate_id || null;
    const queuedForActive = (sliceQueue.queued || []).find((q) => q.plate_id === activePid) || null;
    const skey = runPid ? sliceTrackKey(runPid) : (activePid ? sliceTrackKey(activePid) : null);
    const sCtrl = skey ? progMgr.get(skey) : null;
    const activeAnim = Boolean(sCtrl && sCtrl.isActive());

    // Show unified in-canvas progress card over the empty plate while slicing OR finishing 3D load on Sliced tab!
    const activePlateLoading3D = Boolean(activePid && loading3DPlateId === activePid);
    const activePlateAnim = Boolean(activePid && progMgr.get(sliceTrackKey(activePid))?.isActive());
    const inEmptySlicedTab = Boolean(st?.world === 'print' && st?.plate_view === '3d_sliced' && (!st?.has_slice || activePlateLoading3D || activePlateAnim));
    const activePlateRunning = Boolean(run && runPid === activePid);
    const showCenterCard = Boolean(inEmptySlicedTab && !drawerOpen && (activePlateRunning || activePlateLoading3D || activePlateAnim || queuedForActive || run));
    if (canvasProgress) {
      if (showCenterCard) {
        const cp = canvasProgress.claim('slice');
        if (cp) {
          const titleEl = cp.title;
          const subEl = cp.sub;
          const fillEl = cp.fill;
          const pctEl = cp.pct;
          const actsEl = cp.acts;
          const prioBtn = $('btn-cp-prioritize');
          const cancelBtn = $('btn-cp-cancel');
          const actKey = activePid ? sliceTrackKey(activePid) : skey;
          const actCtrl = actKey ? progMgr.get(actKey) : null;
          // Only show "Queued" when a DIFFERENT plate is actually running ahead of this one!
          const waitingOnOtherPlate = Boolean(queuedForActive && run && runPid && runPid !== activePid && !activePlateLoading3D);
          if (waitingOnOtherPlate) {
            if (titleEl) titleEl.textContent = 'Queued to slice…';
            const otherPl = (st?.plates || []).find((p) => p.id === runPid);
            const otherLbl = otherPl?.name || run.plate_label || `Plate ${run.plate_num || 1}`;
            if (subEl) subEl.textContent = `Behind ${otherLbl} (${Math.round(run.pct || 0)}%)`;
            if (pctEl) pctEl.textContent = 'Queued';
            if (fillEl) fillEl.style.transform = 'scaleX(0.06)';
            if (actsEl) actsEl.classList.remove('hidden');
            if (prioBtn) { prioBtn.classList.remove('hidden'); prioBtn.dataset.plateId = activePid || ''; }
            if (cancelBtn) { cancelBtn.classList.remove('hidden'); cancelBtn.dataset.plateId = activePid || ''; }
          } else {
            const curPlate = (st?.plates || []).find((p) => p.id === activePid);
            const lbl = curPlate ? `Slicing Plate ${curPlate.plate_num || 1}…` : 'Slicing plate…';
            if (titleEl) titleEl.textContent = lbl;
            if (subEl) subEl.textContent = activePlateLoading3D ? 'Loading 3D toolpaths…' : (run?.stage || 'Starting slicer…');
            if (prioBtn) prioBtn.classList.add('hidden');
            const hideCancel = activePlateLoading3D || (actCtrl?.getStatus() === 'completing');
            if (cancelBtn) {
              cancelBtn.classList.toggle('hidden', hideCancel);
              cancelBtn.dataset.plateId = activePid || runPid || '';
            }
            if (actsEl) actsEl.classList.toggle('hidden', hideCancel);
            const bindKey = actCtrl ? actKey : skey;
            const bindCtrl = bindKey ? progMgr.get(bindKey) : null;
            if (bindCtrl && bindKey) {
              progMgr.bind(bindKey, fillEl, pctEl);
            } else {
              const f = Math.max(0.04, Math.min(1, (run?.pct || 5) / 100));
              if (fillEl) fillEl.style.transform = `scaleX(${f.toFixed(4)})`;
              if (pctEl) pctEl.textContent = `${Math.round(run?.pct || 5)}%`;
            }
          }
        }
      } else {
        canvasProgress.release('slice');
      }
    }

    if (!pill) return;
    // Hide the floating top pill when the centered Sliced-tab card or Print Drawer is already showing the same slice
    const drawerShowingSamePlate = Boolean(drawerOpen && runPid && printCtx?.plate?.id === runPid);
    const show = Boolean((run || activeAnim) && !drawerShowingSamePlate && !showCenterCard);
    pill.classList.toggle('hidden', !show);
    if (show && run) {
      const jumpBtn = $('as-jump');
      const fill = pill.querySelector('.as-fill');
      const pct = pill.querySelector('.as-pct');
      const qBadge = $('as-q-badge');
      if (jumpBtn) {
        jumpBtn.textContent = (runPid && runPid !== activePid)
          ? `Slicing ${run.plate_label || 'plate'}…`
          : 'Slicing…';
        jumpBtn.dataset.plateId = runPid || '';
      }
      if (qBadge) {
        const qn = sliceQueue.queued_count || 0;
        qBadge.classList.toggle('hidden', qn <= 0);
        if (qn > 0) qBadge.textContent = `+${qn}`;
      }
      if (sCtrl && skey) {
        progMgr.bind(skey, fill, pct);
      } else {
        const f = Math.max(0.04, Math.min(1, (run.pct || 5) / 100));
        if (fill) fill.style.transform = `scaleX(${f.toFixed(4)})`;
        if (pct) pct.textContent = `${Math.round(run.pct || 5)}%`;
      }
    }
  }

  // ==================== OPEN / CLOSE & POLLING ====================

  async function openDrawer({ speculative = true } = {}) {
    drawerOpen = true;
    subView = 'main';
    openAmsDropdownKey = null;
    openOptPop = null;
    // Reuse cached context for the active plate so Print Dialog renders on frame 1 (0ms) while refreshing quietly!
    const curPlateId = getState()?.active_plate_id || null;
    if (!printCtx || printCtx.plate?.id !== curPlateId) {
      printCtx = (curPlateId && ctxCacheByPlate.get(curPlateId)) || null;
    }
    renderDrawer();
    openSheet($('print-drawer'), $('print-drawer-scrim'));

    try {
      await refreshContext();
      const alreadyInFlight = Boolean(printCtx?.slice_job && ['running', 'queued'].includes(printCtx.slice_job.state));
      if (speculative && !alreadyInFlight && !printCtx?.slice_summary && !printCtx?.plate?.has_gcode && !(printCtx?.violations?.length)) {
        triggerSpeculativeSlice();
      }
      if (drawerOpen && !printCtx?.status?.status_pending && !printCtx?.status?.status_refreshing) {
        refreshContext(null, { fresh: true }).catch(() => {});
      }
    } catch (e) {
      toast(`Could not load Print Drawer: ${e.message}`, 3000);
    }
    startPolling();
  }

  function closeDrawer() {
    drawerOpen = false;
    subView = 'main';
    openAmsDropdownKey = null;
    openOptPop = null;
    closeSheet($('print-drawer'), $('print-drawer-scrim'));
    const el = $('print-drawer');
    if (el) { el._renderedView = null; el._renderedHtml = null; }
    stopPolling();
    updateAutoSlicePill();
  }

  let pollTicks = 0;
  function startPolling() {
    stopPolling();
    pollTicks = 0;
    pollTimer = setInterval(() => {
      if (!drawerOpen) return;
      pollTicks += 1;
      const jobActive = Boolean(activeJob && ['booting', 'slicing', 'verifying_ams', 'preheating', 'sending'].includes(activeJob.state));
      const st = printCtx?.status;
      if (jobActive) {
        refreshContext().catch(() => {});
        return;
      }
      if (!st?.connected) {
        // When printer is cleanly powered off & idle, check every 12s instead of 3s to avoid unnecessary chatter
        const cleanlyOff = st?.plug_state === 'OFF' && !wakingManual && !printCtx?.owned_wake;
        if (!cleanlyOff || (pollTicks % 4) === 0) {
          refreshContext().catch(() => {});
        }
      }
    }, 3000);
  }

  function stopPolling() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  let ctxReqSeq = 0;
  let pendingRetryTimer = null;
  function applyPrintContext(data, printerId = null) {
    printCtx = data;
    if (data?.plate?.id) {
      ctxCacheByPlate.set(data.plate.id, data);
    }
    if (pendingRetryTimer) { clearTimeout(pendingRetryTimer); pendingRetryTimer = null; }
    const needsQuickRetry = Boolean(
      data?.status?.status_pending || data?.status?.status_refreshing || data?.summary_pending
      || data?.lint_status === 'processing' || data?.slice_summary?.lint_status === 'processing'
    );
    if (drawerOpen && needsQuickRetry) {
      const delayMs = data?.status?.status_pending ? 350 : 900;
      pendingRetryTimer = setTimeout(() => {
        pendingRetryTimer = null;
        if (drawerOpen) refreshContext(printerId || data?.printer?.id || null).catch(() => {});
      }, delayMs);
    }
    hydratePrinterAutomationOpts(data);
    if (data.job) activeJob = data.job;
    if (!opts.preheat.touched && data.preheat_default) {
      opts.preheat.enabled = Boolean(data.preheat_default.enabled);
      opts.preheat.temp_c = data.preheat_default.temp_c || 100;
      opts.preheat.duration_min = data.preheat_default.duration_min || 30;
    }
    // Sync monotonic timeout-paced Boot progress bar with live server boot state
    const prId = data.printer?.id;
    const bKey = bootTrackKey(prId);
    const bInfo = data.boot || {};
    const stNow = data.status || {};
    if (stNow.connected || stNow.plug_state === 'ON') wakingManual = false;
    const bootActive = Boolean(!stNow.connected && stNow.plug_state === 'ON' && data.owned_wake && !bInfo.timed_out);
    if (bootActive) {
      progMgr.ensure(bKey, {
        steps: [{ id: 'boot', timeoutMs: Math.max(5000, Number(bInfo.timeout_s || data.timeouts?.boot_s || 180) * 1000) }],
        initialElapsedMs: Math.max(0, Number(bInfo.elapsed_s || 0) * 1000),
      });
    } else if (stNow.connected) {
      const existing = progMgr.get(bKey);
      if (existing && existing.getStatus() === 'running') {
        progMgr.complete(bKey, () => {
          progMgr.clear(bKey);
          if (drawerOpen) renderDrawer();
        });
      }
    } else if (bInfo.timed_out) {
      progMgr.fail(bKey);
    }

    if (data.slice_queue) {
      applySliceQueue(data.slice_queue);
    }
    if (data.slice_summary) {
      const pid = data.plate?.id;
      const skey = sliceTrackKey(pid);
      const sCtrl = progMgr.get(skey);
      if (sCtrl && sCtrl.getStatus() === 'running' && !data.slice_job) {
        progMgr.complete(skey, () => {
          progMgr.clear(skey);
          updateAutoSlicePill();
          if (drawerOpen) renderDrawer();
        });
      }
    }
    if (data.status && !data.status.status_pending) livePrinterStatus = data.status;
    updateTopbarPrintBtn();
    if (drawerOpen) renderDrawer();
  }

  async function refreshContext(printerId = null, { fresh = false } = {}) {
    const mySeq = ++ctxReqSeq;
    const st = getState();
    const qs = new URLSearchParams();
    if (st?.active_plate_id) qs.set('plate_id', st.active_plate_id);
    if (printerId || printCtx?.printer?.id) qs.set('printer_id', printerId || printCtx.printer.id);
    if (fresh) qs.set('fresh', '1');
    const data = await apiGet(`/api/print/context?${qs.toString()}`);
    if (mySeq !== ctxReqSeq) return data;
    applyPrintContext(data, printerId);
    return data;
  }

  function buildMappingPayload() {
    const maps = printCtx?.mappings || [];
    const amsOff = printCtx?.status?.connected && !printCtx?.status?.ams_online;
    return maps.map((m) => {
      const slot = amsOff ? 'EXT' : (m.slot || 'EXT');
      const tray = m.tray || {};
      return {
        slot_key: filamentSlotKey(m),
        filament_id: filamentIdFor(m),
        model_idx: m.model_idx,
        slot,
        expected_material: tray.material || m.model_material || 'PLA',
        expected_hex: tray.color_hex || m.model_hex || '#888888',
        profile_id: tray.profile_id || null,
        profile_name: tray.profile_name || null,
        requires_reslice: Boolean(m.material_mismatch_warn),
      };
    });
  }

  async function triggerSpeculativeSlice({ force = false, priority = false } = {}) {
    const st = getState();
    const pid = st?.active_plate_id;
    if (!pid) return;
    const plRec = (st?.plates || []).find((p) => p.id === pid);
    if (!force && (st?.has_slice || plRec?.has_gcode)) return;
    const skey = sliceTrackKey(pid);
    // Show the centered slicing progress bar immediately on frame 1 (zero empty-plate pause during HTTP round-trip!)
    const optimisticSeed = !sliceQueue.running;
    if (optimisticSeed) {
      const pnum = plRec?.plate_num ?? st?.plate ?? 1;
      const rawNm = String(plRec?.name || '').trim();
      const pLabel = rawNm && !/^plate\s+\d+$/i.test(rawNm) ? `Plate ${pnum} · ${rawNm}` : `Plate ${pnum}`;
      const optJob = { plate_id: pid, plate_num: pnum, plate_label: pLabel, state: 'running', pct: 4, stage: 'Preparing slicer…' };
      sliceQueue.running = optJob;
      sliceQueue.by_plate = { ...(sliceQueue.by_plate || {}), [pid]: optJob };
      progMgr.ensure(skey, { steps: sliceSteps(optJob) });
      updateAutoSlicePill();
    }
    try {
      const res = await apiPost('/api/slice/run', {
        plate_id: pid,
        printer_id: printCtx?.printer?.id,
        speculative: !priority,
        priority,
        timelapse: opts.video.timelapse,
        mapping: buildMappingPayload(),
      });
      if (res.queue) applySliceQueue(res.queue, { fromHttp: true });
      if (res.state === 'done') {
        const hadTrack = Boolean(progMgr.get(skey));
        const finish = async () => {
          progMgr.clear(skey);
          updateAutoSlicePill();
          if (drawerOpen) await refreshContext();
          if (onOpenPlateEditRefresh) await onOpenPlateEditRefresh({ silent: drawerOpen });
        };
        if (hadTrack) progMgr.complete(skey, finish);
        else await finish();
      } else if (res.state === 'queued' && !drawerOpen && sliceQueue.running && sliceQueue.running.plate_id !== pid) {
        toast(`Queued behind ${sliceQueue.running?.plate_label || 'current slice'}`, 2000);
      }
    } catch (e) {
      if (optimisticSeed && sliceQueue.running?.plate_id === pid) {
        sliceQueue.running = null;
        if (sliceQueue.by_plate?.[pid]) delete sliceQueue.by_plate[pid];
      }
      progMgr.fail(skey);
      progMgr.clear(skey);
      toast(`Slice failed: ${e.message}`, 3000);
      if (drawerOpen) renderDrawer();
      updateAutoSlicePill();
    }
  }

  async function loadProfiles(material = 'ALL') {
    const res = await apiGet(`/api/filaments/profiles?material=${encodeURIComponent(material)}`);
    profilesCache = res.profiles || [];
    return profilesCache;
  }

  // ==================== RENDER DISPATCHER ====================

  function renderDrawerSkeletonHtml() {
    const st = getState();
    const pl = (st?.plates || []).find((p) => p.id === st?.active_plate_id);
    const title = pl ? `Plate ${pl.plate_num || 1}${pl.name && !/^plate\s+\d+$/i.test(pl.name) ? ` · ${pl.name}` : ''}` : 'Print';
    return `
      <div class="pd-head">
        <h3>${esc(title)}</h3>
        <button class="pd-x" id="pd-close" aria-label="Close">×</button>
      </div>
      <div class="pd-skel-card" style="--shimmer-i:0">
        <div class="pd-skel-stats">
          <div class="pd-skel-stat"><span class="ui-shimmer pd-skel-lg" style="width:68%"></span><span class="ui-shimmer pd-skel-sm" style="width:42%"></span></div>
          <div class="pd-skel-stat"><span class="ui-shimmer pd-skel-lg" style="width:60%"></span><span class="ui-shimmer pd-skel-sm" style="width:38%"></span></div>
          <div class="pd-skel-stat"><span class="ui-shimmer pd-skel-lg" style="width:44%"></span><span class="ui-shimmer pd-skel-sm" style="width:48%"></span></div>
        </div>
        <div class="ui-shimmer pd-skel-track"></div>
        <div class="ui-shimmer pd-skel-sm" style="width:58%"></div>
      </div>
      <div class="pd-hw-grid">
        <div class="pd-skel-hw" style="--shimmer-i:1">
          <span class="ui-shimmer pd-skel-img"></span>
          <div class="pd-skel-col"><span class="ui-shimmer pd-skel-md" style="width:55%"></span><span class="ui-shimmer pd-skel-sm" style="width:82%"></span></div>
        </div>
        <div class="pd-skel-hw" style="--shimmer-i:2">
          <span class="ui-shimmer pd-skel-img"></span>
          <div class="pd-skel-col"><span class="ui-shimmer pd-skel-md" style="width:74%"></span><span class="ui-shimmer pd-skel-sm" style="width:52%"></span></div>
        </div>
      </div>
      <div class="pd-sec-row"><span class="pd-sec-title">AMS Filaments</span></div>
      <div class="pd-skel-ams" style="--shimmer-i:3">
        <span class="ui-shimmer pd-skel-tag"></span>
        <span class="ui-shimmer pd-skel-sw"></span>
        <span class="ui-shimmer pd-skel-md" style="flex:1"></span>
        <span class="ui-shimmer pd-skel-sm" style="width:46px"></span>
      </div>
      <div class="pd-opt3-strip">
        <div class="ui-shimmer pd-skel-opt" style="--shimmer-i:4"></div>
        <div class="ui-shimmer pd-skel-opt" style="--shimmer-i:5"></div>
        <div class="ui-shimmer pd-skel-opt" style="--shimmer-i:6"></div>
      </div>
      <div class="pd-cta-stack">
        <div class="ui-shimmer pd-skel-cta" style="--shimmer-i:7"></div>
      </div>
    `;
  }

  function commitDrawerHtml(el, viewKey, html) {
    if (el._renderedView === viewKey && el._renderedHtml === html) return false;
    el._renderedView = viewKey;
    el._renderedHtml = html;
    el.innerHTML = html;
    return true;
  }

  function renderDrawer() {
    const el = $('print-drawer');
    if (!el) return;
    if (!printCtx) {
      if (commitDrawerHtml(el, 'skeleton', renderDrawerSkeletonHtml())) {
        el.querySelector('#pd-close').onclick = closeDrawer;
      }
      return;
    }

    // Active host-owned print pipeline screen when a job is in flight
    if (activeJob && ['booting', 'slicing', 'verifying_ams', 'preheating', 'sending'].includes(activeJob.state)) {
      renderActivePipeline(el);
      return;
    }
    if (subView === 'ams_list') { renderAmsListView(el); return; }
    if (subView === 'ams_edit') { renderAmsEditView(el); return; }
    if (subView === 'printers') { renderPrintersView(el); return; }
    renderMainPrintView(el);
  }

  // ==================== MAIN UNIFIED PRINT DRAWER ====================

  function renderMainPrintView(el) {
    const pl = printCtx.plate || {};
    const pr = printCtx.printer || { name: 'P1S', asset: 'printer-p1s.png', capabilities: {} };
    const st = printCtx.status || {};
    const sum = printCtx.slice_summary;
    const pre = printCtx.pre_slice || {};
    const skey = sliceTrackKey(pl.id);
    const plJob = getPlateSliceJob(pl.id) || printCtx.slice_job || null;
    const sCtrl = progMgr.get(skey);
    const isSliceCompleting = Boolean(sCtrl && sCtrl.getStatus() === 'completing');
    const isSlicing = plJob?.state === 'running' || isSliceCompleting;
    const isSliceQueued = !isSlicing && plJob?.state === 'queued';

    const blockingErrors = (sum?.blocking_errors?.length ? sum.blocking_errors : (printCtx.violations || []));
    const lintWarnings = [...(sum?.warnings || [])];
    // Include AMS mismatch / low-weight items inside collapsible warnings count for visibility
    for (const m of (printCtx.mappings || [])) {
      const mKey = filamentSlotKey(m);
      if (m.low_weight_warn) {
        lintWarnings.push({
          id: `ams_low_${mKey}`,
          kind: 'LOW_FILAMENT',
          title: `${m.slot} ${m.tray?.name || ''} low`,
          detail: `~${m.tray?.remain_g}g left · needs ${m.needed_g}g`,
          swapKey: mKey,
        });
      }
      if (m.color_mismatch_warn) {
        lintWarnings.push({
          id: `ams_col_${mKey}`,
          kind: 'COLOR_MATCH',
          title: `${m.model_name} → ${m.tray?.name || m.slot}`,
          detail: `Auto-picked closest ${m.model_material}`,
          swapKey: mKey,
        });
      }
    }

    const plateTitle = `Plate ${pl.plate_num || 1}${pl.name && !/^plate\s+\d+$/i.test(pl.name) ? ` · ${pl.name}` : ''}`;
    const timeTxt = sum ? fmtTime(sum.time_s) : (pre.time_s ? `~${fmtTime(pre.time_s)}` : '—');
    const wtTxt = sum ? `${Number(sum.total_g).toFixed(1)}g` : (pre.total_g ? `~${pre.total_g}g` : '—');
    const swapTxt = sum ? String(sum.swaps ?? 0) : (pre.swaps != null ? `~${pre.swaps}` : '—');

    const totalG = Math.max(0.01, Number(sum?.total_g || 0));
    const modPct = sum ? Math.round((sum.model_g / totalG) * 100) : 0;
    const fluPct = sum ? Math.round((sum.flushed_g / totalG) * 100) : 0;
    const towPct = sum ? Math.max(0, 100 - modPct - fluPct) : 0;

    const bKey = bootTrackKey(pr.id);
    const bInfo = printCtx.boot || {};
    const bCtrl = progMgr.get(bKey);
    const isCheckingStatus = Boolean(st.status_pending && !wakingManual);
    const isBootCompleting = Boolean(st.connected && bCtrl && bCtrl.getStatus() === 'completing');
    const isBooting = Boolean(wakingManual || (!st.connected && st.plug_state === 'ON' && printCtx.owned_wake && !bInfo.timed_out));
    const showBootBar = isBooting || isBootCompleting;
    const isOffline = !isCheckingStatus && !st.connected && !isBooting;
    const canWakeNow = Boolean(isOffline && st.plug_state === 'OFF' && pr.has_smart_plug);
    const isBusy = Boolean(st.connected && (st.busy || st.drying));
    const isAmsBusy = Boolean(st.connected && !isBusy && (st.ams_scanning ?? (Number(st.ams_status_main || 0) !== 0)));
    const amsOffline = Boolean(st.connected && !st.ams_online && !isAmsBusy);
    const bedInfo = (printCtx.bed_types || []).find((b) => b.key === printCtx.bed_type) || {
      label: 'Textured PEI', asset: 'plate-textured-pei.png', default_temp_c: 55,
    };
    const bedTemp = sum?.bed_temp_c || bedInfo.default_temp_c || 55;
    const multiPrinter = (printCtx.printers || []).length > 1;
    const busyPct = st.progress != null ? `${Math.round(Number(st.progress))}%` : '';
    const busyStateLabel = st.drying ? 'Drying' : (st.state === 'PAUSE' || st.state === 'PAUSED' ? 'Paused' : 'Printing');

    // Build CTA state
    let ctaDisabled = false;
    let ctaTitle = amsOffline ? 'Print via External Spool' : `Print on ${pr.name}`;
    let ctaSub = opts.preheat.enabled
      ? `Preheat ${opts.preheat.temp_c}°C (${opts.preheat.duration_min}m) → Print`
      : (isSlicing || isBooting
        ? 'Starts automatically once ready'
        : (isCheckingStatus
          ? `Checking ${pr.name} — print still ready`
          : (isOffline && st.plug_state === 'OFF'
            ? `Turns on ${pr.name} automatically`
            : `${pr.name} ${st.state || 'Ready'}`)));
    if (blockingErrors.length > 0) {
      ctaDisabled = true;
      ctaTitle = `Fix ${blockingErrors.length} Error${blockingErrors.length === 1 ? '' : 's'} to Print`;
      ctaSub = 'Warnings alone never block printing';
    } else if (isBusy) {
      ctaDisabled = true;
      ctaTitle = `${pr.name} is ${busyStateLabel}`;
      const finTxt = fmtFinishClock(st.remaining_min);
      if (finTxt) {
        ctaSub = busyPct ? `${busyPct} · ${finTxt}` : finTxt;
      } else {
        ctaSub = busyPct ? `${busyPct} complete · Busy` : 'Job in progress';
      }
    } else if (isOffline && st.plug_state !== 'OFF') {
      ctaDisabled = true;
      ctaTitle = 'Retry Connection to Print';
      ctaSub = `Tap ↻ Retry after checking ${pr.name}`;
    } else if (lintWarnings.length > 0 && !opts.preheat.enabled) {
      ctaSub = `${lintWarnings.length} warning${lintWarnings.length === 1 ? '' : 's'}`;
    }

    const layersTxt = sum?.layers ? ` · ${sum.layers} layers` : '';
    const printerSubLine = isCheckingStatus
      ? `<span class="pd-mini-spin"></span> Checking…`
      : (isBooting
        ? 'Booting…'
        : (isOffline
          ? (st.plug_state === 'OFF' ? 'Powered off' : 'Not responding')
          : (isBusy
            ? `<i class="pd-dot warn"></i>${esc(busyStateLabel)}${busyPct ? ` ${busyPct}` : ''}`
            : (isAmsBusy
              ? `<span class="pd-mini-spin"></span> Checking AMS…`
              : `<i class="pd-dot ok"></i>${esc(st.state || 'Idle')} · ${Math.round(st.temperatures?.bed || 24)}°C`))));

    const nextHtml = `
      <div class="pd-head">
        <h3>${esc(plateTitle)}</h3>
        <button class="pd-x" id="pd-close" aria-label="Close">×</button>
      </div>

      <!-- Morphing Summary Card + Smoothly Animated Inline Slice Breakdown -->
      <div class="pd-telemetry ${breakdownOpen ? 'expanded' : ''}" id="pd-summary-card">
        <div class="pd-stat-row">
          <div class="pd-stat"><strong class="${sum ? '' : 'est'}">${esc(timeTxt)}</strong><span>Time</span></div>
          <div class="pd-stat"><strong class="${sum ? '' : 'est'}">${esc(wtTxt)}</strong><span>Total</span></div>
          <div class="pd-stat"><strong class="${sum ? (sum.swaps > 0 ? 'warn' : '') : 'est'}">${esc(swapTxt)}</strong><span>Swaps</span></div>
          ${sum ? chevronHtml(breakdownOpen, 'pd-chev-lg') : ''}
        </div>
        <div class="pd-morph-track">
          ${isSlicing
            ? `<div class="pd-morph-slice" id="pd-slice-fill" style="width:${Math.round((sCtrl ? sCtrl.getProgress() : ((plJob?.pct || 5) / 100)) * 100)}%"></div>`
            : (sum
              ? `<div style="width:${modPct}%;background:var(--accent)"></div><div style="width:${fluPct}%;background:var(--warn)"></div><div style="width:${towPct}%;background:#a78bfa"></div>`
              : `<div class="pd-morph-slice" style="width:0%"></div>`)}
        </div>
        ${isSlicing
          ? `<div class="pd-morph-sub"><span>${isSliceCompleting ? 'Sliced' : 'Slicing…'}</span><span class="pd-slice-acts"><span id="pd-slice-pct" style="color:var(--accent)">${Math.round((sCtrl ? sCtrl.getProgress() : ((plJob?.pct || 5) / 100)) * 100)}%</span>${!isSliceCompleting ? `<button type="button" class="pd-link danger" id="pd-slice-cancel">Cancel</button>` : ''}</span></div>`
          : (isSliceQueued
            ? `<div class="pd-morph-sub"><span>Queued (${plJob.ahead || 1} ahead)</span><span class="pd-slice-acts"><button type="button" class="pd-link" id="pd-slice-prio">Slice now</button><button type="button" class="pd-link danger" id="pd-slice-cancel">Cancel</button></span></div>`
            : (sum
              ? `<div class="pd-morph-sub" id="pd-summary-sub"><span>Model ${sum.model_g}g · Flush ${(sum.flushed_g + sum.tower_g).toFixed(1)}g${layersTxt}</span><span class="pd-det-lbl">${breakdownOpen ? '' : 'Details'}</span></div>`
              : `<div class="pd-morph-sub"><span>Not sliced yet</span><span class="pd-link" id="pd-slice-now">Slice now</span></div>`))}
        ${sum ? `<div class="ui-acc ${breakdownOpen ? 'open' : ''}" id="pd-bd-acc"><div class="ui-acc-inner">${renderInlineBreakdownHtml(sum, modPct, fluPct, towPct)}</div></div>` : ''}
      </div>

      <!-- Severity-Stacked Blocking Slice Errors (grouped by error type) -->
      ${blockingErrors.length > 0 ? `
        <div class="pd-issue-group err">
          <div class="pd-issue-head">
            <span>⛔ ${blockingErrors.length} Blocking Slice Error${blockingErrors.length === 1 ? '' : 's'}</span>
            <div class="pd-issue-acts">
              ${blockingErrors.some((e) => e.kind === 'prime_tower_collision') ? `<button class="pd-link" id="pd-disable-tower" type="button">Disable tower</button>` : ''}
              ${blockingErrors.some((e) => e.autofix_kind === 'move_inside') ? `<button class="pd-strip-btn" id="pd-fix-all">Fix all</button>` : ''}
            </div>
          </div>
          <div class="pd-issue-body">
            ${renderGroupedIssuesHtml(blockingErrors, 'err')}
          </div>
        </div>
      ` : ''}

      <!-- Background Lint Processing Notice -->
      ${(printCtx.lint_status === 'processing' || sum?.lint_status === 'processing') && !isSlicing ? `
        <div class="pd-issue-group" style="opacity:0.9">
          <div class="pd-issue-head" style="cursor:default">
            <span style="display:inline-flex;align-items:center;gap:8px"><span class="pd-mini-spin"></span><span>Lint analysis: Processing…</span></span>
          </div>
        </div>
      ` : ''}

      <!-- Non-Blocking Lint Warnings (grouped by type inside collapsible accordion) -->
      ${lintWarnings.length > 0 ? `
        <div class="pd-issue-group warn ${warningsOpen ? 'open' : ''}" id="pd-warn-group">
          <div class="pd-issue-head" id="pd-warn-toggle">
            <span>⚠ ${lintWarnings.length} Lint Warning${lintWarnings.length === 1 ? '' : 's'}</span>
            ${chevronHtml(warningsOpen)}
          </div>
          <div class="ui-acc ${warningsOpen ? 'open' : ''}" id="pd-warn-acc">
            <div class="ui-acc-inner">
              <div class="pd-issue-body">
                ${renderGroupedIssuesHtml(lintWarnings, 'warn')}
              </div>
            </div>
          </div>
        </div>
      ` : ''}

      <!-- 2-Up Hardware Cards (Clean 2-line layout: Printer + Build Plate) -->
      <div class="pd-hw-grid">
        <div class="pd-hw-card ${isBooting || isBusy || isAmsBusy || amsOffline ? 'waking' : (isOffline ? 'err' : '')} clickable" id="pd-printer-card" title="${multiPrinter ? 'Switch printer or open dashboard' : 'Open printer dashboard'}">
          <div class="pd-hw-top">
            <img class="pd-hw-img" src="/assets/${esc(pr.asset || 'printer-p1s.png')}" alt="${esc(pr.name)}" />
            <div class="pd-hw-meta">
              <strong>${esc(pr.name)}${amsOffline ? ' <span class="pd-ams-warn-tag">⚠ AMS</span>' : ''}</strong>
              <span class="${isCheckingStatus ? '' : (isBooting || isBusy || isAmsBusy || amsOffline ? 'warn' : (isOffline ? 'err' : 'ok'))}">${printerSubLine}</span>
            </div>
            ${multiPrinter ? chevronHtml(false) : '<span class="pd-card-chev" aria-hidden="true">›</span>'}
          </div>
          ${showBootBar ? `<div class="pd-boot-track"><div class="pd-boot-fill" id="pd-boot-fill"></div></div>` : ''}
          ${canWakeNow ? `<button class="pd-hw-wake-btn" id="pd-wake-btn" type="button">⏻ Wake</button>` : ''}
        </div>
        <div class="pd-hw-card clickable ${openOptPop === 'plate' ? 'open' : ''}" id="pd-plate-card">
          <div class="pd-hw-top">
            <img class="pd-hw-img" src="/assets/${esc(bedInfo.asset)}" alt="${esc(bedInfo.label)}" />
            <div class="pd-hw-meta">
              <strong>${esc(bedInfo.label)}</strong>
              <span>${bedTemp}°C bed</span>
            </div>
            ${chevronHtml(openOptPop === 'plate')}
          </div>
        </div>
      </div>

      ${openOptPop === 'plate' ? `<div class="ui-acc ${animateOptPop === 'plate' ? '' : 'open'}" ${animateOptPop === 'plate' ? 'data-acc-enter="plate"' : ''}><div class="ui-acc-inner">${renderPlateTypePopoverHtml()}</div></div>` : ''}

      <!-- Inline Hardware Recovery Strips -->
      ${amsOffline ? `
        <div class="pd-inline-strip warn">
          <span><strong>AMS not responding</strong> · Using External</span>
          <button class="pd-strip-btn" id="pd-retry-hw">Retry</button>
        </div>
      ` : ''}
      ${isOffline && st.plug_state !== 'OFF' ? `
        <div class="pd-inline-strip err">
          <span><strong>${esc(pr.name)} offline</strong></span>
          <div class="pd-issue-acts">
            <button class="pd-strip-btn" id="pd-retry-hw">↻ Retry</button>
            ${pr.has_smart_plug ? `<button class="pd-strip-btn" id="pd-cycle-plug">Cycle Plug</button>` : ''}
          </div>
        </div>
      ` : ''}

      <!-- Gestalt AMS-First Filament Mapping -->
      <div class="pd-sec-row">
        <span class="pd-sec-title">AMS Filaments ${isBooting || isCheckingStatus || isAmsBusy ? '<span class="pd-mini-spin"></span>' : ''}</span>
        <button class="pd-link" id="pd-edit-ams">Edit AMS</button>
      </div>
      <div class="pd-map-list">
        ${(printCtx.mappings || []).map((m) => renderAmsMappingCardHtml(m, amsOffline)).join('')}
      </div>
      ${printCtx.prime_tower?.needed ? `
        <div class="pd-pt-strip">
          <div class="pd-pt-copy">
            <strong>Prime Tower</strong>
            <small>${printCtx.prime_tower.enabled
              ? `On · ${Math.round(printCtx.prime_tower.width_mm)}×${Math.round(printCtx.prime_tower.depth_mm)}×${Math.round(printCtx.prime_tower.height_mm)}mm`
              : 'Off · multi-color transitions without tower'}</small>
          </div>
          <button class="pg-tog ${printCtx.prime_tower.enabled ? 'on' : ''}" id="pd-pt-tog" type="button" aria-label="Toggle prime tower" aria-pressed="${printCtx.prime_tower.enabled ? 'true' : 'false'}"></button>
        </div>
      ` : ''}

      <!-- Shared Animated 2x2 Options Grid (each tile expands directly beneath its own row) -->
      ${renderOptionsGridHtml({
        cols: 2,
        openKey: ['video', 'auto_power', 'calib', 'preheat'].includes(openOptPop) ? openOptPop : null,
        animateKey: animateOptPop,
        items: [
          {
            key: 'video',
            id: 'pd-opt-video',
            title: 'Video',
            summary: videoClosedLabel(),
            renderPanel: () => renderVideoOptionPanel({
              mode: normalizeVideoMode(opts.video),
              timelapse: opts.video.timelapse,
              hostCap: hasHostVideoCapability(),
              includeTimelapse: true,
              ffmpegAvailable: printCtx?.video?.ffmpeg_available !== false,
              recording: Boolean(printCtx?.video?.recording),
              rendering: Boolean(printCtx?.video?.rendering),
              frameCount: Number(printCtx?.video?.frame_count || 0),
            }),
          },
          {
            key: 'auto_power',
            id: 'pd-opt-autopower',
            title: 'Auto Off',
            summary: autoPowerClosedLabel(),
            accentClass: opts.auto_power.enabled ? 'auto-on' : '',
            renderPanel: () => renderAutoPowerOptionPanel({
              ap: opts.auto_power,
              printerName: pr.name,
              showRules: true,
              rulesExpanded: autoPowerRulesOpen,
            }),
          },
          {
            key: 'calib',
            id: 'pd-opt-calib',
            title: 'Calib',
            summary: calibClosedLabel(),
            renderPanel: () => renderCalibPopoverHtml(),
          },
          {
            key: 'preheat',
            id: 'pd-opt-preheat',
            title: 'Preheat',
            summary: preheatClosedLabel(),
            accentClass: opts.preheat.enabled ? 'heat-on' : '',
            renderPanel: () => renderPreheatPopoverHtml(),
          },
        ],
      })}

      ${activeJob?.state === 'failed' ? `
        <div class="pd-inline-strip err">
          <span><strong>Last job failed:</strong> ${esc(activeJob.error || activeJob.error_code)}</span>
          <button class="pd-strip-btn" id="pd-dismiss-err" title="Dismiss" aria-label="Dismiss error">✕</button>
        </div>
      ` : ''}

      <!-- Primary Direct Print CTA -->
      <div class="pd-cta-stack">
        <button class="pd-btn-hero ${ctaDisabled ? 'disabled' : ''}" id="pd-start-print" ${ctaDisabled ? 'disabled' : ''}>
          <strong>${esc(ctaTitle)}</strong>
          <span>${esc(ctaSub)}</span>
        </button>
      </div>
    `;

    const changed = commitDrawerHtml(el, 'main', nextHtml);
    if (changed) {
      bindMainPrintEvents(el, blockingErrors, lintWarnings, multiPrinter);
      animateAccordionsIn(el);
    }
    animateOptPop = null;
    if (showBootBar) {
      progMgr.bind(bKey, el.querySelector('#pd-boot-fill'));
    }
    if (isSlicing) {
      progMgr.bind(skey, el.querySelector('#pd-slice-fill'), el.querySelector('#pd-slice-pct'));
    }
  }

  function renderGroupedIssuesHtml(items, kindPrefix) {
    const groups = [];
    const byKey = new Map();
    items.forEach((item, idx) => {
      const cat = String(item.category || item.kind || item.title || 'ISSUE');
      const title = String(item.title || cat);
      const key = `${kindPrefix}:${cat}:${title}`;
      let g = byKey.get(key);
      if (!g) {
        g = { key, title, hint: item.hint || '', entries: [] };
        byKey.set(key, g);
        groups.push(g);
      }
      g.entries.push({ item, idx });
    });

    const renderActionBtn = (entry) => {
      const { item, idx } = entry;
      if (kindPrefix === 'err') {
        const show = (item.clip_bbox || item.bbox) ? `<button class="pd-strip-btn" data-show-err="${idx}">Show</button>` : '';
        const fix = item.autofix_kind === 'move_inside' ? `<button class="pd-strip-btn primary" data-fix-err="${idx}">Auto-Fix</button>` : '';
        return `${show}${fix}`;
      }
      if (item.swapKey != null) return `<button class="pd-strip-btn" data-swap-warn="${esc(item.swapKey)}">Swap</button>`;
      if (item.bbox) return `<button class="pd-strip-btn" data-show-warn="${idx}">Show</button>`;
      return '';
    };

    return groups.map((g) => {
      if (g.entries.length === 1) {
        const e = g.entries[0];
        return `
          <div class="pd-issue-row">
            <div class="pd-issue-txt">
              <strong>${esc(e.item.title)}</strong>
              <span>${esc(e.item.detail)}</span>
              ${e.item.hint ? `<span class="pd-issue-hint">${esc(e.item.hint)}</span>` : ''}
            </div>
            <div class="pd-issue-acts">${renderActionBtn(e)}</div>
          </div>
        `;
      }
      const isOpen = openIssueClusters.has(g.key);
      const showAll = showAllClusters.has(g.key);
      const layers = [...new Set(g.entries.map((e) => e.item.layer).filter((l) => l != null))].sort((a, b) => a - b);
      const layerSpan = layers.length > 1
        ? `Layers ${layers[0]}–${layers[layers.length - 1]}`
        : (layers.length === 1 ? `Layer ${layers[0]}` : `${g.entries.length} occurrences`);
      const firstShowable = g.entries.find((e) => e.item.clip_bbox || e.item.bbox || e.item.swapKey != null) || g.entries[0];
      const MAX_PREVIEW = 8;
      const visibleEntries = showAll ? g.entries : g.entries.slice(0, MAX_PREVIEW);
      const hiddenCount = g.entries.length - visibleEntries.length;
      return `
        <div class="pd-issue-cluster ${isOpen ? 'open' : ''}">
          <div class="pd-issue-row pd-cluster-head" data-toggle-cluster="${esc(g.key)}">
            <div class="pd-issue-txt">
              <strong>${esc(g.title)} <span class="pd-cluster-cnt">${g.entries.length}</span></strong>
              <span>${esc(layerSpan)} · ${esc(firstShowable.item.detail)}</span>
              ${g.hint ? `<span class="pd-issue-hint">${esc(g.hint)}</span>` : ''}
            </div>
            <div class="pd-issue-acts">
              ${renderActionBtn(firstShowable)}
              ${chevronHtml(isOpen)}
            </div>
          </div>
          ${isOpen ? `
            <div class="pd-cluster-list">
              ${visibleEntries.map((e) => `
                <div class="pd-cluster-item">
                  <span class="pd-cluster-detail">${esc(e.item.detail)}</span>
                  <div class="pd-issue-acts">${renderActionBtn(e)}</div>
                </div>
              `).join('')}
              ${hiddenCount > 0 ? `
                <button type="button" class="pd-cluster-more" data-more-cluster="${esc(g.key)}">Show ${hiddenCount} more…</button>
              ` : ''}
            </div>
          ` : ''}
        </div>
      `;
    }).join('');
  }

  function renderInlineBreakdownHtml(sum, modPct, fluPct, towPct) {
    const feats = sum.by_feature || [];
    const maxF = Math.max(1, ...feats.map((f) => (featureMode === 'time' ? f.time_pct : f.weight_pct)));
    return `
      <div class="pd-inline-bd">
        <div class="pd-b-list">
          <div class="pd-b-row"><span class="pd-b-dot" style="background:var(--accent)"></span><span class="pd-b-lbl">Model Parts</span><span class="pd-b-val">${sum.model_g}g</span><span class="pd-b-pct">${modPct}%</span></div>
          <div class="pd-b-row"><span class="pd-b-dot" style="background:var(--warn)"></span><span class="pd-b-lbl">Flushed</span><span class="pd-b-val">${sum.flushed_g}g</span><span class="pd-b-pct">${fluPct}%</span></div>
          <div class="pd-b-row"><span class="pd-b-dot" style="background:#a78bfa"></span><span class="pd-b-lbl">Prime Tower</span><span class="pd-b-val">${sum.tower_g}g</span><span class="pd-b-pct">${towPct}%</span></div>
        </div>
        ${sum.split_color_tip ? `
          <div class="pd-tip-strip">
            <span>${esc(sum.split_color_tip.message)}</span>
            <button class="pd-tip-act" id="pd-split-color-tip">Split by Color</button>
          </div>
        ` : ''}
        <div class="pd-bd-sec">
          <div class="pd-sec-row"><span class="pd-sec-title">By Filament</span><span class="pd-mono-muted">Solid · Striped flush</span></div>
          ${(sum.by_filament || []).map((bf) => {
            const tot = Math.max(0.01, bf.total_g);
            const mPct = Math.round((bf.model_g / tot) * 100);
            const fPct = Math.max(0, 100 - mPct);
            const bfHex = safeCssColor(bf.hex, '#5a6578');
            return `
              <div class="pd-spool-bd">
                <div class="pd-spool-bd-top">
                  <span class="pd-sw-sm" style="background:${bfHex}"></span>
                  <span class="pd-spool-bd-nm">${esc(bf.name)} <span class="pd-mat-tag">${esc(bf.material)}</span></span>
                  <strong class="pd-mono-val">${bf.total_g}g</strong>
                </div>
                <div class="pd-spool-bar">
                  <div style="width:${mPct}%;background:${bfHex}"></div>
                  <div class="pd-hatch" style="width:${fPct}%;--hatch-col:${bfHex}"></div>
                </div>
              </div>
            `;
          }).join('')}
        </div>
        <div class="pd-bd-sec">
          <div class="pd-sec-row">
            <span class="pd-sec-title">By Feature</span>
            <div class="pd-mini-seg" id="pd-feat-seg">
              <button type="button" class="${featureMode === 'time' ? 'active' : ''}" data-fm="time">Time</button>
              <button type="button" class="${featureMode === 'weight' ? 'active' : ''}" data-fm="weight">Weight</button>
            </div>
          </div>
          ${feats.slice(0, 5).map((f) => {
            const pct = featureMode === 'time' ? f.time_pct : f.weight_pct;
            const val = featureMode === 'time' ? `${fmtTime(f.time_s)} · ${pct}%` : `${f.weight_g}g · ${pct}%`;
            const fHex = safeCssColor(f.color_hex, '#5a6578');
            return `
              <div class="pd-ft-row">
                <div class="pd-ft-top"><span><i class="pd-b-dot" style="background:${fHex}"></i>${esc(f.name)}</span><strong>${val}</strong></div>
                <div class="pd-ft-track"><div class="pd-ft-fill" style="width:${Math.round((pct / maxF) * 100)}%;background:${fHex}"></div></div>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    `;
  }

  function amsSpoolLabel(t, fallback = '') {
    if (!t) return fallback;
    return t.profile_name || t.display_profile || t.detected_profile || t.name || fallback;
  }

  function renderAmsMappingCardHtml(m, amsOffline) {
    const skey = filamentSlotKey(m);
    const slot = amsOffline ? 'EXT' : (m.slot || 'EXT');
    const tray = m.tray || {};
    const trayLabel = amsOffline ? 'External Spool' : amsSpoolLabel(tray, slot);
    const isOpen = openAmsDropdownKey === skey;
    const remTxt = (!amsOffline && tray.remain_g != null) ? `${m.low_weight_warn ? '⚠ ' : ''}~${tray.remain_g}g` : '';
    const compatOpts = (m.options || []).filter((o) => o.compatible);
    const otherOpts = (m.options || []).filter((o) => !o.compatible);

    return `
      <div class="pd-ams-card ${isOpen ? 'open' : ''}">
        <div class="pd-ams-row" data-ams-toggle="${esc(skey)}">
          <span class="pd-slot-tag ${slot === 'EXT' ? 'ext' : ''}">${esc(slot)}</span>
          <span class="pd-sw" style="background:${safeCssColor(tray.color_hex, '#5a6578')}"></span>
          <span class="pd-name-mat">
            <span class="pd-spool-nm" title="${esc(trayLabel)}">${esc(trayLabel)}</span>
            <span class="pd-mat-tag ${m.material_match ? 'match' : 'mismatch'}">${esc(tray.material || m.model_material)}</span>
          </span>
          <span class="pd-grams-col ${m.low_weight_warn ? 'low' : ''}">${esc(remTxt)}</span>
          ${chevronHtml(isOpen)}
        </div>
        <div class="pd-model-row">
          <span class="pd-model-gutter">
            <span class="pd-arrow-sub">↳</span>
            ${m.color_mismatch_warn ? `<span class="pd-warn-sm" title="Auto-matched color differs">!</span>` : ''}
          </span>
          <span class="pd-model-sw-wrap"><span class="pd-sw-sm" style="background:${safeCssColor(m.model_hex, '#5a6578')}"></span></span>
          <span class="pd-name-mat"><span>${esc(m.model_name)}</span><span class="pd-mat-tag">${esc(m.model_material)}</span></span>
          <span class="pd-grams-col">${m.needed_g > 0 ? `${m.needed_g}g` : ''}</span>
          <span class="ui-chev-spacer"></span>
        </div>
        ${isOpen ? `
          <div class="ui-acc" data-acc-enter="ams-${esc(skey)}">
            <div class="ui-acc-inner">
              <div class="pd-ams-dd">
                ${compatOpts.length ? `<div class="pd-dd-sec">Matching ${esc(m.model_material)}</div>` : ''}
                ${compatOpts.map((o) => renderAmsDropdownItemHtml(m, o, o.slot === slot, false)).join('')}
                ${otherOpts.length ? `<div class="pd-dd-sec">Other Materials (Requires Re-Slice)</div>` : ''}
                ${otherOpts.map((o) => renderAmsDropdownItemHtml(m, o, o.slot === slot, true)).join('')}
                <button class="pd-dd-foot" data-open-ams-edit="1"><span>Edit AMS Spools &amp; Profiles…</span>${chevronHtml(false, 'ui-chev-right')}</button>
              </div>
            </div>
          </div>
        ` : ''}
      </div>
    `;
  }

  function renderAmsDropdownItemHtml(m, o, isSel, dimmed) {
    const skey = filamentSlotKey(m);
    const fid = filamentIdFor(m);
    const remTxt = o.remain_g != null ? `~${o.remain_g}g` : '';
    const optLabel = amsSpoolLabel(o, o.slot);
    return `
      <button class="pd-dd-item ${isSel ? 'sel' : ''} ${dimmed ? 'dimmed' : ''}" data-pick-slot-key="${esc(skey)}" data-pick-fid="${fid}" data-pick-midx="${esc(String(m.model_idx ?? 0))}" data-pick-slot="${esc(o.slot)}">
        <span class="pd-sel-chk">${isSel ? '✓' : ''}</span>
        <span class="pd-slot-tag ${o.slot === 'EXT' ? 'ext' : ''}">${esc(o.slot)}</span>
        <span class="pd-sw-sm" style="background:${safeCssColor(o.color_hex, '#5a6578')}"></span>
        <span class="pd-name-mat"><span class="pd-spool-nm" title="${esc(optLabel)}">${esc(optLabel)}</span><span class="pd-mat-tag ${o.compatible ? 'match' : ''}">${esc(o.material)}</span></span>
        <span class="pd-grams-col">${esc(remTxt)}</span>
      </button>
    `;
  }

  function renderPlateTypePopoverHtml() {
    return `
      <div class="pd-chk-pop">
        ${(printCtx.bed_types || []).map((b) => `
          <button class="pd-dd-item ${b.key === printCtx.bed_type ? 'sel' : ''}" data-pick-bed="${esc(b.key)}">
            <span class="pd-sel-chk">${b.key === printCtx.bed_type ? '✓' : ''}</span>
            <img class="pd-hw-img-sm" src="/assets/${esc(b.asset)}" alt="" />
            <span class="pd-name-mat"><span class="pd-spool-nm">${esc(b.label)}</span></span>
            <span class="pd-grams-col">${b.default_temp_c}°C</span>
          </button>
        `).join('')}
      </div>
    `;
  }

  function renderCalibPopoverHtml() {
    const caps = printCtx?.printer?.capabilities || {};
    const bedMode2 = Number(caps.bed_leveling_mode || 1) >= 2;
    const flowCap = Boolean(caps.flow_calibration);
    const flowAuto = Boolean(caps.auto_flow_calibration);
    const triRow = (key, title, sub, cur) => `
      <div class="pd-heat-sec">
        <div class="pd-sec-title">${title} <span style="opacity:.65;font-weight:400">· ${sub}</span></div>
        <div class="pg-chips">
          ${['auto', 'on', 'off'].map((v) => `<button type="button" class="pg-chip ${cur === v ? 'on' : ''}" data-copt-mode="${key}" data-cval="${v}">${v[0].toUpperCase() + v.slice(1)}</button>`).join('')}
        </div>
      </div>
    `;
    return `
      <div class="pd-chk-pop">
        ${bedMode2
          ? triRow('bed_leveling_mode', 'Bed Leveling', 'Auto / On / Off', opts.calib.bed_leveling_mode)
          : `<div class="pd-chk-row" data-copt="bed_leveling"><span class="pl-chk ${opts.calib.bed_leveling ? 'on' : ''}">${opts.calib.bed_leveling ? '✓' : ''}</span><div><strong>Auto Bed Leveling</strong><small>Mesh probe before print</small></div></div>`}
        ${flowCap
          ? (flowAuto
            ? triRow('flow_calibration_mode', 'Flow Dynamics', 'Auto K-factor', opts.calib.flow_calibration_mode)
            : `<div class="pd-chk-row" data-copt="flow_calibration"><span class="pl-chk ${opts.calib.flow_calibration ? 'on' : ''}">${opts.calib.flow_calibration ? '✓' : ''}</span><div><strong>Flow Calibration</strong><small>Auto K-factor check</small></div></div>`)
          : ''}
        ${caps.nozzle_offset_calibration ? `<div class="pd-chk-row" data-copt="nozzle_offset_calibration"><span class="pl-chk ${opts.calib.nozzle_offset_calibration ? 'on' : ''}">${opts.calib.nozzle_offset_calibration ? '✓' : ''}</span><div><strong>Nozzle Offset Calibration</strong><small>Align multi-nozzle / Swaptek toolheads</small></div></div>` : ''}
        ${caps.first_layer_inspect ? `<div class="pd-chk-row" data-copt="first_layer_inspect"><span class="pl-chk ${opts.calib.first_layer_inspect ? 'on' : ''}">${opts.calib.first_layer_inspect ? '✓' : ''}</span><div><strong>First Layer Inspection</strong><small>LiDAR scan after layer 1</small></div></div>` : ''}
        ${caps.high_tempbed_calibration ? `<div class="pd-chk-row" data-copt="high_tempbed_calibration"><span class="pl-chk ${opts.calib.high_tempbed_calibration ? 'on' : ''}">${opts.calib.high_tempbed_calibration ? '✓' : ''}</span><div><strong>High-Temp Bed Calibration</strong><small>Thermal bed mesh for high-temp materials</small></div></div>` : ''}
        ${caps.multi_diameter_calibration ? `<div class="pd-chk-row" data-copt="multi_diameter_calibration"><span class="pl-chk ${opts.calib.multi_diameter_calibration ? 'on' : ''}">${opts.calib.multi_diameter_calibration ? '✓' : ''}</span><div><strong>Multi-Diameter Calibration</strong><small>Calibrate mixed nozzle diameters</small></div></div>` : ''}
        ${caps.build_plate_marker_detect ? `<div class="pd-chk-row" data-copt="build_plate_marker_detect"><span class="pl-chk ${opts.calib.build_plate_marker_detect ? 'on' : ''}">${opts.calib.build_plate_marker_detect ? '✓' : ''}</span><div><strong>Build Plate Detection</strong><small>Verify plate type before printing</small></div></div>` : ''}
        ${caps.motor_noise_cali ? `<div class="pd-chk-row" data-copt="motor_noise_cali"><span class="pl-chk ${opts.calib.motor_noise_cali ? 'on' : ''}">${opts.calib.motor_noise_cali ? '✓' : ''}</span><div><strong>Motor Noise Cancellation</strong><small>Active stepper acoustic calibration</small></div></div>` : ''}
      </div>
    `;
  }

  function renderPreheatPopoverHtml() {
    const caps = printCtx?.printer?.capabilities || {};
    const chmCap = Boolean(caps.chamber_heater);
    const chmMax = Number(caps.chamber_temp_max_c || 65);
    const chmChoices = [0, 45, 55, 60, 65].filter((t) => t <= chmMax);
    return `
      <div class="pd-chk-pop heat">
        ${chmCap ? `
          <div class="pd-heat-sec">
            <div class="pd-sec-title">Active Chamber Heater (max ${chmMax}°C)</div>
            <div class="pg-chips">
              ${chmChoices.map((t) => `<button type="button" class="pg-chip ${Number(opts.preheat.chamber_temp_c || 0) === t ? 'on' : ''}" data-chmtemp="${t}">${t === 0 ? 'Off' : `${t}°C`}</button>`).join('')}
            </div>
          </div>
        ` : ''}
        <div class="pg-row">
          <div><strong>Preheat Bed Before Print</strong><small>Auto-on for ASA / ABS / PA / PC</small></div>
          <button class="pg-tog heat ${opts.preheat.enabled ? 'on' : ''}" id="pd-heat-tog"></button>
        </div>
        <div class="pd-heat-sec">
          <div class="pd-sec-title">Bed Temperature</div>
          <div class="pg-chips">
            ${[90, 100, 105, 110].map((t) => `<button class="pg-chip ${opts.preheat.temp_c === t ? 'on' : ''}" data-htemp="${t}">${t}°C</button>`).join('')}
          </div>
        </div>
        <div class="pd-heat-sec">
          <div class="pd-sec-title">Soak Duration</div>
          <div class="pg-chips">
            ${[15, 30, 45, 60].map((m) => `<button class="pg-chip ${opts.preheat.duration_min === m ? 'on' : ''}" data-hmin="${m}">${m}m</button>`).join('')}
          </div>
        </div>
        <div class="pd-heat-desc">${opts.preheat.enabled ? `Holds bed at <strong>${opts.preheat.temp_c}°C for ${opts.preheat.duration_min}m</strong> before printing.` : (chmCap && opts.preheat.chamber_temp_c > 0 ? `Active chamber heater set to <strong>${opts.preheat.chamber_temp_c}°C</strong>.` : 'Bed preheat soak disabled.')}</div>
      </div>
    `;
  }

  function bindMainPrintEvents(el, blockingErrors, lintWarnings, multiPrinter) {
    el.querySelector('#pd-close').onclick = closeDrawer;
    el.querySelector('#pd-summary-card').onclick = (e) => {
      if (e.target.closest('button') || e.target.closest('#pd-slice-now')) return;
      if (!printCtx.slice_summary) return;
      breakdownOpen = !breakdownOpen;
      const card = el.querySelector('#pd-summary-card');
      const acc = el.querySelector('#pd-bd-acc');
      const chev = card?.querySelector('.pd-stat-row .ui-chev');
      const detLbl = card?.querySelector('.pd-det-lbl');
      if (card) card.classList.toggle('expanded', breakdownOpen);
      if (chev) chev.classList.toggle('open', breakdownOpen);
      if (detLbl) detLbl.textContent = breakdownOpen ? '' : 'Details';
      if (acc) {
        if (breakdownOpen) openAccordion(acc);
        else closeAccordion(acc);
      } else {
        renderDrawer();
      }
    };
    el.querySelector('#pd-slice-now')?.addEventListener('click', (e) => { e.stopPropagation(); triggerSpeculativeSlice({ force: true }); });
    el.querySelector('#pd-slice-cancel')?.addEventListener('click', (e) => { e.stopPropagation(); cancelPlateSlice(printCtx?.plate?.id); });
    el.querySelector('#pd-slice-prio')?.addEventListener('click', (e) => { e.stopPropagation(); prioritizePlateSlice(printCtx?.plate?.id); });
    el.querySelectorAll('#pd-feat-seg button').forEach((b) => {
      b.onclick = (e) => { e.stopPropagation(); featureMode = b.dataset.fm; renderDrawer(); };
    });
    el.querySelector('#pd-split-color-tip')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (onSplitByColor) {
        await onSplitByColor();
        await refreshContext();
      }
    });

    // Blocking errors Show / Auto-Fix / Fix All
    el.querySelector('#pd-fix-all')?.addEventListener('click', async () => {
      try {
        const res = await apiPost('/api/plates/autofix', { plate_id: printCtx.plate?.id || getState()?.active_plate_id });
        if (res.state) await onStateUpdated(res.state);
        await refreshContext();
        triggerSpeculativeSlice();
      } catch (e) { toast(`Fix all failed: ${e.message}`, 3000); }
    });
    el.querySelectorAll('[data-show-err]').forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        const err = blockingErrors[Number(b.dataset.showErr)];
        closeDrawer();
        if (err?.clip_bbox && onShowViolation3D) onShowViolation3D(err);
        else if (err && onShowLintFinding) onShowLintFinding(err);
      };
    });
    el.querySelectorAll('[data-fix-err]').forEach((b) => {
      b.onclick = async (e) => {
        e.stopPropagation();
        try {
          const err = blockingErrors[Number(b.dataset.fixErr)];
          const res = await apiPost('/api/plates/autofix', {
            plate_id: printCtx.plate?.id || getState()?.active_plate_id,
            part_ids: err.part_id ? [err.part_id] : undefined,
          });
          if (res.state) await onStateUpdated(res.state);
          await refreshContext();
          triggerSpeculativeSlice();
        } catch (e) { toast(`Auto-Fix failed: ${e.message}`, 3000); }
      };
    });
    el.querySelector('#pd-warn-toggle')?.addEventListener('click', () => {
      warningsOpen = !warningsOpen;
      const grp = el.querySelector('#pd-warn-group');
      const acc = el.querySelector('#pd-warn-acc');
      const chev = grp?.querySelector('.pd-issue-head .ui-chev');
      if (grp) grp.classList.toggle('open', warningsOpen);
      if (chev) chev.classList.toggle('open', warningsOpen);
      if (acc) {
        if (warningsOpen) openAccordion(acc);
        else closeAccordion(acc);
      } else {
        renderDrawer();
      }
    });
    el.querySelectorAll('[data-swap-warn]').forEach((b) => {
      b.onclick = () => { openAmsDropdownKey = b.dataset.swapWarn; renderDrawer(); };
    });
    el.querySelectorAll('[data-show-warn]').forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        const w = lintWarnings[Number(b.dataset.showWarn)];
        closeDrawer();
        if (w && onShowLintFinding) onShowLintFinding(w);
      };
    });
    el.querySelectorAll('[data-toggle-cluster]').forEach((row) => {
      row.onclick = (e) => {
        if (e.target.closest('button')) return;
        const k = row.dataset.toggleCluster;
        if (openIssueClusters.has(k)) openIssueClusters.delete(k);
        else openIssueClusters.add(k);
        renderDrawer();
      };
    });
    el.querySelectorAll('[data-more-cluster]').forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        showAllClusters.add(b.dataset.moreCluster);
        renderDrawer();
      };
    });

    // Hardware cards & inline recovery
    const wakeBtn = el.querySelector('#pd-wake-btn');
    if (wakeBtn) {
      wakeBtn.onclick = async (ev) => {
        ev.stopPropagation();
        if (wakingManual) return;
        const pid = printCtx?.printer?.id;
        if (!pid) return;
        wakingManual = true;
        renderDrawer();
        try {
          await apiPost(`/api/printers/${encodeURIComponent(pid)}/wake`, {});
          toast(`Waking ${printCtx.printer?.name || 'printer'}…`, 2200);
          await refreshContext();
        } catch (e) {
          wakingManual = false;
          toast(`Wake failed: ${e.message}`, 3200);
          renderDrawer();
        }
      };
    }
    el.querySelector('#pd-printer-card').onclick = () => {
      if (multiPrinter) {
        subView = 'printers';
        renderDrawer();
      } else {
        const pid = resolvePrinterId() || 'p1s-default';
        onOpenDashboard?.(pid);
      }
    };
    el.querySelector('#pd-plate-card').onclick = () => { openOptPop = openOptPop === 'plate' ? null : 'plate'; renderDrawer(); };
    el.querySelectorAll('[data-pick-bed]').forEach((b) => {
      b.onclick = async () => {
        openOptPop = null;
        try {
          const res = await apiPost('/api/plates/bed-type', { bed_type: b.dataset.pickBed });
          if (res.state) await onStateUpdated(res.state);
          await refreshContext();
          triggerSpeculativeSlice({ force: true });
        } catch (e) { toast(`Bed type change failed: ${e.message}`, 3000); }
      };
    });
    el.querySelector('#pd-disable-tower')?.addEventListener('click', async () => {
      try {
        const res = await apiPost('/api/plates/prime-tower', {
          plate_id: printCtx?.plate?.id || getState()?.active_plate_id,
          enabled: false,
        });
        if (res.state) await onStateUpdated(res.state, { silent: true, violations: res.violations });
        await refreshContext();
        toast('Prime tower disabled', 2000);
        if ((res.violations || []).length === 0) triggerSpeculativeSlice({ force: true });
      } catch (e) { toast(`Disable tower failed: ${e.message}`, 2800); }
    });
    el.querySelector('#pd-pt-tog')?.addEventListener('click', async () => {
      const nextOn = !Boolean(printCtx?.prime_tower?.enabled);
      try {
        const res = await apiPost('/api/plates/prime-tower', {
          plate_id: printCtx?.plate?.id || getState()?.active_plate_id,
          enabled: nextOn,
        });
        if (res.state) await onStateUpdated(res.state, { silent: true, violations: res.violations });
        await refreshContext();
        toast(nextOn ? 'Prime tower enabled' : 'Prime tower disabled', 1800);
        if ((res.violations || []).length === 0) triggerSpeculativeSlice({ force: true });
      } catch (e) { toast(`Prime tower toggle failed: ${e.message}`, 2800); }
    });
    el.querySelector('#pd-retry-hw')?.addEventListener('click', () => refreshContext(null, { fresh: true }).catch((e) => toast(e.message, 2600)));
    el.querySelector('#pd-cycle-plug')?.addEventListener('click', async () => {
      try {
        toast('Cycling smart plug…', 2500);
        await apiPost(`/api/printers/${encodeURIComponent(printCtx.printer.id)}/cycle-plug`, {});
        await refreshContext(null, { fresh: true });
      } catch (e) { toast(e.message, 2800); }
    });

    // AMS rows & dropdown
    el.querySelector('#pd-edit-ams').onclick = () => { subView = 'ams_list'; renderDrawer(); };
    el.querySelectorAll('[data-ams-toggle]').forEach((row) => {
      row.onclick = () => {
        const key = row.dataset.amsToggle;
        openAmsDropdownKey = openAmsDropdownKey === key ? null : key;
        renderDrawer();
      };
    });
    el.querySelectorAll('[data-pick-slot]').forEach((b) => {
      b.onclick = async () => {
        const slotKey = b.dataset.pickSlotKey;
        const fid = Number(b.dataset.pickFid);
        const midx = Number(b.dataset.pickMidx);
        const slot = b.dataset.pickSlot;
        openAmsDropdownKey = null;
        try {
          const data = await apiPost('/api/print/manual-pick', {
            plate_id: printCtx.plate?.id || getState()?.active_plate_id,
            printer_id: printCtx.printer.id,
            slot_key: slotKey,
            filament_id: Number.isFinite(fid) ? fid : undefined,
            model_idx: Number.isFinite(midx) ? midx : undefined,
            slot,
          });
          applyPrintContext(data, printCtx?.printer?.id || null);
          const m = (data.mappings || []).find((x) => filamentSlotKey(x) === slotKey);
          if (m && m.material_mismatch_warn) triggerSpeculativeSlice({ force: true });
        } catch (e) { toast(`Tray pick failed: ${e.message}`, 2800); }
      };
    });
    el.querySelectorAll('[data-open-ams-edit]').forEach((b) => {
      b.onclick = () => { openAmsDropdownKey = null; subView = 'ams_list'; renderDrawer(); };
    });

    // Shared Animated 2x2 Options Grid
    const saveAutoPower = async (patch) => {
      const pid = printCtx?.printer?.id;
      if (!pid) return;
      const body = patch.toggle ? { enabled: !opts.auto_power.enabled } : patch;
      opts.auto_power = { ...opts.auto_power, ...body };
      renderDrawer();
      try {
        const res = await apiPost(`/api/printers/${encodeURIComponent(pid)}/auto-power`, body);
        if (res.auto_power && printCtx) {
          printCtx.auto_power = res.auto_power;
          hydratePrinterAutomationOpts(printCtx);
        }
        renderDrawer();
      } catch (e) { toast(`Auto power-off save failed: ${e.message}`, 2800); }
    };
    bindOptionsGridEvents(el, {
      openKey: ['video', 'auto_power', 'calib', 'preheat'].includes(openOptPop) ? openOptPop : null,
      onSetOpenKey: (nextKey, { animated } = {}) => {
        openOptPop = nextKey;
        animateOptPop = animated ? nextKey : null;
        renderDrawer();
      },
      onVideoMode: async (mode) => {
        opts.video.mode = mode;
        opts.video.hifps = mode !== 'off';
        opts.video.fail_only = mode === 'hifps_fail';
        renderDrawer();
        const pid = printCtx?.printer?.id;
        if (pid) {
          try {
            const res = await apiPost(`/api/printers/${encodeURIComponent(pid)}/video/config`, { mode });
            if (res.video && printCtx) {
              printCtx.video = res.video;
              hydratePrinterAutomationOpts(printCtx);
            }
          } catch (e) { toast(`Video save failed: ${e.message}`, 2800); }
        }
      },
      onTimelapse: () => {
        opts.video.timelapse = !opts.video.timelapse;
        renderDrawer();
        triggerSpeculativeSlice({ force: true });
      },
      onAutoPowerPatch: (patch) => saveAutoPower(patch),
      onToggleApRules: () => {
        autoPowerRulesOpen = !autoPowerRulesOpen;
        renderDrawer();
      },
    });
    el.querySelectorAll('[data-copt]').forEach((row) => {
      row.onclick = () => { opts.calib[row.dataset.copt] = !opts.calib[row.dataset.copt]; renderDrawer(); };
    });
    el.querySelectorAll('[data-copt-mode]').forEach((btn) => {
      btn.onclick = () => {
        const k = btn.dataset.coptMode;
        const v = btn.dataset.cval;
        opts.calib[k] = v;
        if (k === 'bed_leveling_mode') opts.calib.bed_leveling = v !== 'off';
        if (k === 'flow_calibration_mode') opts.calib.flow_calibration = v !== 'off';
        renderDrawer();
      };
    });
    el.querySelectorAll('[data-chmtemp]').forEach((b) => {
      b.onclick = () => { opts.preheat.touched = true; opts.preheat.chamber_temp_c = Number(b.dataset.chmtemp); renderDrawer(); };
    });
    el.querySelector('#pd-dismiss-err')?.addEventListener('click', async () => {
      const pid = printCtx?.printer?.id;
      activeJob = null;
      if (printCtx) printCtx.job = null;
      updateTopbarPrintBtn();
      renderDrawer();
      try {
        await apiPost('/api/print/dismiss', { printer_id: pid });
      } catch (_) {}
    });
    el.querySelector('#pd-heat-tog')?.addEventListener('click', () => {
      opts.preheat.touched = true;
      opts.preheat.enabled = !opts.preheat.enabled;
      renderDrawer();
    });
    el.querySelectorAll('[data-htemp]').forEach((b) => {
      b.onclick = () => { opts.preheat.touched = true; opts.preheat.enabled = true; opts.preheat.temp_c = Number(b.dataset.htemp); renderDrawer(); };
    });
    el.querySelectorAll('[data-hmin]').forEach((b) => {
      b.onclick = () => { opts.preheat.touched = true; opts.preheat.enabled = true; opts.preheat.duration_min = Number(b.dataset.hmin); renderDrawer(); };
    });

    // Start Print (always submit the exact plate_id & mapping validated in the displayed printCtx!)
    el.querySelector('#pd-start-print')?.addEventListener('click', async () => {
      if (!printCtx?.plate?.id) return;
      try {
        const res = await apiPost('/api/print/start', {
          printer_id: printCtx.printer.id,
          plate_id: printCtx.plate.id,
          mapping: buildMappingPayload(),
          options: {
            video: opts.video,
            calib: opts.calib,
            preheat: {
              enabled: opts.preheat.enabled,
              temp_c: opts.preheat.temp_c,
              duration_min: opts.preheat.duration_min,
              chamber_temp_c: opts.preheat.chamber_temp_c || 0,
            },
          },
        });
        activeJob = res.job;
        updateTopbarPrintBtn();
        renderDrawer();
      } catch (e) {
        toast(`Print blocked: ${e.message}`, 3500);
      }
    });
  }

  // ==================== AMS TRAYS & MATERIAL-FILTERED PROFILE EDITOR ====================

  function renderAmsListView(el) {
    el._renderedView = 'ams_list';
    el._renderedHtml = null;
    const trays = printCtx?.status?.trays || [];
    el.innerHTML = `
      <div class="pd-head">
        <button class="pd-back-title" id="ams-back">‹ AMS Spools</button>
        <button class="pd-link" id="ams-sync">↻ Sync</button>
      </div>
      <div class="pd-tray-list">
        ${trays.map((t) => `
          <div class="pd-tray-card">
            <span class="pd-slot-tag ${t.slot === 'EXT' ? 'ext' : ''}">${esc(t.slot)}</span>
            <span class="pd-sw" style="background:${safeCssColor(t.color_hex, '#2a3140')}"></span>
            <div class="pd-tray-info">
              <div class="pd-tray-top"><span class="pd-spool-nm">${esc(amsSpoolLabel(t, t.slot))}</span>${t.is_rfid ? '<span class="pd-rfid">RFID</span>' : ''}</div>
              <div class="pd-tray-sub">${esc(t.material || 'Unset')}${t.profile_name ? ' · Custom profile' : ''}${t.remain_g != null ? ` · ~${t.remain_g}g` : ''}</div>
            </div>
            <button class="pd-edit-btn" data-edit-slot="${esc(t.slot)}">${t.slot === 'EXT' && !t.profile_name ? 'Set' : 'Edit'}</button>
          </div>
        `).join('')}
      </div>
    `;
    el.querySelector('#ams-back').onclick = () => { subView = 'main'; renderDrawer(); };
    el.querySelector('#ams-sync').onclick = () => refreshContext(null, { fresh: true });
    el.querySelectorAll('[data-edit-slot]').forEach((b) => {
      b.onclick = async () => {
        const slot = b.dataset.editSlot;
        const tr = trays.find((x) => x.slot === slot) || { slot, material: 'PLA', color_hex: '#5A6578', name: slot };
        editSlot = slot;
        editState = {
          material: (tr.material || 'ALL').toUpperCase(),
          profile_id: tr.profile_id || '',
          profile_name: tr.profile_name || '',
          color_hex: tr.color_hex || '#5A6578',
          name: tr.name || slot,
          is_rfid: Boolean(tr.is_rfid),
          search: '',
        };
        if (!MATERIAL_FILTERS.includes(editState.material)) editState.material = 'ALL';
        subView = 'ams_edit';
        renderDrawer();
        try {
          await loadProfiles(editState.material);
          renderDrawer();
        } catch (err) {
          toast(`Failed loading profiles: ${err.message}`, 2800);
        }
      };
    });
  }

  function renderAmsEditView(el) {
    el._renderedView = 'ams_edit';
    el._renderedHtml = null;
    const q = (editState.search || '').trim().toLowerCase();
    const filtered = profilesCache.filter((p) => !q || p.name.toLowerCase().includes(q) || (p.vendor || '').toLowerCase().includes(q));
    const selProf = profilesCache.find((p) => p.id === editState.profile_id) || filtered[0];

    el.innerHTML = `
      <div class="pd-head">
        <button class="pd-back-title" id="ed-back">‹ Edit Slot ${esc(editSlot)}</button>
        <button class="pd-x" id="ed-close">×</button>
      </div>
      <div class="pg-chips" id="ed-mat-chips">
        ${MATERIAL_FILTERS.map((m) => `<button class="pg-chip ${editState.material === m ? 'on' : ''}" data-mat="${m}">${m === 'ALL' ? 'All' : m}</button>`).join('')}
      </div>
      <div class="pd-prof-pick">
        <div>
          <strong>${esc(editState.profile_name || selProf?.name || 'Select Profile')}</strong>
          <span>${selProf ? `${selProf.nozzle_temp || '—'}°C nozzle · ${selProf.bed_temp || '—'}°C bed${selProf.max_volumetric_speed ? ` · ${selProf.max_volumetric_speed} mm³/s` : ''}` : 'Choose a filament profile below'}</span>
        </div>
        ${editState.is_rfid ? '<span class="pd-rfid">RFID Override</span>' : ''}
      </div>
      ${!editState.is_rfid ? `
        <div class="pd-swatch-grid">
          ${QUICK_SWATCHES.map((hx) => `<button class="pd-sw-pick ${editState.color_hex.toUpperCase() === hx ? 'on' : ''}" data-hx="${hx}" style="background:${hx}"></button>`).join('')}
          <input type="color" id="ed-custom-color" value="${esc(editState.color_hex)}" title="Custom color" class="pd-sw-color-input" />
        </div>
      ` : ''}
      <input type="search" id="ed-search" class="pd-search" placeholder="Search ${editState.material === 'ALL' ? 'all' : editState.material} profiles…" value="${esc(editState.search)}" />
      <div class="pd-sec-row"><span class="pd-sec-title">${editState.material === 'ALL' ? 'All' : esc(editState.material)} Profiles (${filtered.length})</span></div>
      <div class="pd-prof-list">
        ${filtered.slice(0, 40).map((p) => `
          <button class="pd-lib-row ${p.id === editState.profile_id ? 'on' : ''}" data-prof-id="${esc(p.id)}">
            <div style="flex:1;min-width:0;text-align:left">
              <strong>${esc(p.name)}</strong>
              <small>${p.source === 'user' ? 'User' : 'System'} · ${p.nozzle_temp || '—'}° / ${p.bed_temp || '—'}°C</small>
            </div>
            ${p.id === editState.profile_id ? '<span style="color:var(--accent);font-weight:800">✓</span>' : ''}
          </button>
        `).join('')}
      </div>
      <div class="pd-cta-row">
        <button class="pd-btn-sec" id="ed-cancel">Cancel</button>
        <button class="pd-btn-cta" id="ed-save">Save to ${esc(editSlot)}</button>
      </div>
    `;
    el.querySelector('#ed-back').onclick = () => { subView = 'ams_list'; renderDrawer(); };
    el.querySelector('#ed-cancel').onclick = () => { subView = 'ams_list'; renderDrawer(); };
    el.querySelector('#ed-close').onclick = closeDrawer;
    el.querySelectorAll('#ed-mat-chips [data-mat]').forEach((b) => {
      b.onclick = async () => {
        editState.material = b.dataset.mat;
        try {
          await loadProfiles(editState.material);
          renderDrawer();
        } catch (err) {
          toast(`Failed loading profiles: ${err.message}`, 2800);
        }
      };
    });
    el.querySelectorAll('[data-hx]').forEach((b) => {
      b.onclick = () => { editState.color_hex = b.dataset.hx; renderDrawer(); };
    });
    el.querySelector('#ed-custom-color')?.addEventListener('input', (e) => {
      editState.color_hex = e.target.value.toUpperCase();
    });
    el.querySelector('#ed-search').oninput = (e) => {
      editState.search = e.target.value;
      const qNow = (editState.search || '').trim().toLowerCase();
      const flt = profilesCache.filter((p) => !qNow || p.name.toLowerCase().includes(qNow) || (p.vendor || '').toLowerCase().includes(qNow));
      const cntEl = el.querySelector('.pd-sec-title');
      if (cntEl) cntEl.textContent = `${editState.material === 'ALL' ? 'All' : editState.material} Profiles (${flt.length})`;
      const listEl = el.querySelector('.pd-prof-list');
      if (listEl) {
        listEl.innerHTML = flt.slice(0, 40).map((p) => `
          <button class="pd-lib-row ${p.id === editState.profile_id ? 'on' : ''}" data-prof-id="${esc(p.id)}">
            <div style="flex:1;min-width:0;text-align:left">
              <strong>${esc(p.name)}</strong>
              <small>${p.source === 'user' ? 'User' : 'System'} · ${p.nozzle_temp || '—'}° / ${p.bed_temp || '—'}°C</small>
            </div>
            ${p.id === editState.profile_id ? '<span style="color:var(--accent);font-weight:800">✓</span>' : ''}
          </button>
        `).join('');
        listEl.querySelectorAll('[data-prof-id]').forEach((b) => {
          b.onclick = () => {
            const p = profilesCache.find((x) => x.id === b.dataset.profId);
            if (p) {
              editState.profile_id = p.id;
              editState.profile_name = p.name;
              if (!editState.is_rfid) editState.name = p.name;
              renderDrawer();
            }
          };
        });
      }
    };
    el.querySelectorAll('[data-prof-id]').forEach((b) => {
      b.onclick = () => {
        const p = profilesCache.find((x) => x.id === b.dataset.profId);
        if (p) {
          editState.profile_id = p.id;
          editState.profile_name = p.name;
          if (!editState.is_rfid) editState.name = p.name;
          renderDrawer();
        }
      };
    });
    el.querySelector('#ed-save').onclick = async () => {
      try {
        await apiPost(`/api/printers/${encodeURIComponent(printCtx.printer.id)}/ams/override`, {
          slot: editSlot,
          profile_id: editState.profile_id,
          profile_name: editState.profile_name,
          material: editState.material === 'ALL' ? (selProf?.material || 'PLA') : editState.material,
          color_hex: editState.color_hex,
          name: editState.name,
          is_rfid: editState.is_rfid,
          sync_printer: !editState.is_rfid,
        });
        subView = 'main';
        await refreshContext();
        triggerSpeculativeSlice({ force: true });
        toast(`Saved profile to ${editSlot}`, 1800);
      } catch (e) { toast(e.message, 2800); }
    };
  }

  // ==================== MULTI-PRINTER SELECTOR ====================

  function renderPrintersView(el) {
    const list = printCtx?.printers || [];
    const curId = printCtx?.printer?.id;
    const html = `
      <div class="pd-head">
        <button class="pd-back-title" id="pr-back">‹ Select Printer</button>
        <button class="pd-x" id="pr-close">×</button>
      </div>
      <div class="pd-tray-list">
        ${list.map((p) => `
          <div class="pd-tray-card ${p.id === curId ? 'editing' : ''}">
            <img class="pd-hw-img" src="/assets/${esc(p.asset || 'printer-p1s.png')}" alt="" />
            <div class="pd-tray-info">
              <strong>${esc(p.name)}</strong>
              <div class="pd-tray-sub">${esc(p.model)}${p.has_smart_plug ? ' · Smart Plug' : ''}</div>
            </div>
            <div class="pd-pr-acts">
              ${p.id === curId ? '<span class="pd-rfid">Selected</span>' : `<button class="pd-edit-btn" data-sel-pr="${esc(p.id)}">Use</button>`}
              <button class="pd-edit-btn pd-dash-btn" data-open-dash="${esc(p.id)}" title="Open ${esc(p.name)} Dashboard">Details ›</button>
            </div>
          </div>
        `).join('')}
      </div>
    `;
    if (!commitDrawerHtml(el, 'printers', html)) return;
    el.querySelector('#pr-back').onclick = () => { subView = 'main'; renderDrawer(); };
    el.querySelector('#pr-close').onclick = closeDrawer;
    el.querySelectorAll('[data-sel-pr]').forEach((b) => {
      b.onclick = async () => {
        try {
          await apiPost(`/api/printers/${encodeURIComponent(b.dataset.selPr)}/select`, { wake: true });
          subView = 'main';
          await refreshContext(b.dataset.selPr);
        } catch (e) { toast(e.message, 2800); }
      };
    });
    el.querySelectorAll('[data-open-dash]').forEach((b) => {
      b.onclick = () => {
        const pid = b.dataset.openDash;
        onOpenDashboard?.(pid);
      };
    });
  }

  // ==================== ACTIVE HOST-OWNED PRINT PIPELINE VIEW ====================

  function renderActivePipeline(el) {
    el._renderedView = 'pipeline';
    el._renderedHtml = null;
    const j = activeJob;
    const stepIdx = { booting: 0, slicing: 1, verifying_ams: 1, preheating: 2, sending: 3 }[j.state] ?? 0;
    const ico = (i) => (i < stepIdx ? '<span class="pd-step-ico done">✓</span>' : (i === stepIdx ? '<span class="pd-step-ico run"><span class="pd-mini-spin"></span></span>' : `<span class="pd-step-ico wait">${i + 1}</span>`));
    const pKey = pipeTrackKey(j);
    const to = printCtx?.timeouts || {};
    const pipeSteps = [
      { id: 'booting', timeoutMs: Number(to.boot_s || 180) * 1000 },
      { id: 'slicing', timeoutMs: Number(to.slice_s || 120) * 1000 },
      { id: 'verifying_ams', timeoutMs: Number(to.verify_ams_s || 20) * 1000 },
    ];
    if (j.preheat_enabled) {
      pipeSteps.push({ id: 'preheating', timeoutMs: Math.max(60, Number(j.preheat_duration_min || 30) * 60 + 300) * 1000 });
    }
    pipeSteps.push({ id: 'sending', timeoutMs: Number(to.send_s || 60) * 1000 });
    const pCtrl = progMgr.ensure(pKey, { steps: pipeSteps });
    pCtrl.setActiveStep(j.state);

    el.innerHTML = `
      <div class="pd-head">
        <h3>Starting Print · Plate ${j.plate_num || 1}</h3>
        <button class="pd-x" id="pd-close">×</button>
      </div>
      <div class="pd-pipe-card">
        <div class="pd-pipe-prog-track"><div class="pd-pipe-prog-fill" id="pd-pipe-fill"></div></div>
        <div class="pd-pipe-step">${ico(0)}<div><strong>${esc(j.printer_name || 'Printer')} Online &amp; AMS</strong><small>${stepIdx > 0 ? 'Verified' : esc(j.detail || 'Waking…')}</small></div></div>
        <div class="pd-pipe-step">${ico(1)}<div><strong>Slice &amp; Preflight</strong><small>${stepIdx > 1 ? 'Passed' : esc(j.verb)}</small></div></div>
        ${j.preheat_enabled ? `<div class="pd-pipe-step">${ico(2)}<div><strong>${stepIdx === 2 ? esc(j.verb) : `Bed Preheat (${j.preheat_temp_c}°C · ${j.preheat_duration_min}m)`}</strong><small>${stepIdx === 2 ? esc(j.detail) : 'Chamber soak before start'}</small></div></div>` : ''}
        <div class="pd-pipe-step">${ico(3)}<div><strong>Send Print${j.video_mode && j.video_mode !== 'off' ? ' &amp; Video' : ''}</strong><small>Handled on host computer</small></div></div>
      </div>
      <div class="pd-safe-banner">
        <strong>Safe to close app</strong> — your host computer finishes preparing and starts the print automatically.
      </div>
      <div class="pd-cta-stack">
        <button class="pd-btn-sec danger" id="pd-cancel-print">Cancel Print</button>
      </div>
    `;
    progMgr.bind(pKey, el.querySelector('#pd-pipe-fill'));
    el.querySelector('#pd-close').onclick = closeDrawer;
    el.querySelector('#pd-cancel-print').onclick = async () => {
      try {
        await apiPost('/api/print/cancel', { printer_id: j.printer_id });
        toast('Canceling print…', 1800);
      } catch (e) { toast(e.message, 2500); }
    };
  }

  // ==================== SSE EVENT HANDLERS & INIT ====================

  $('btn-top-print')?.addEventListener('click', () => {
    const j = activeJob;
    const isPipelineActive = Boolean(j && ['booting', 'slicing', 'verifying_ams', 'preheating', 'sending'].includes(j.state));
    if (isPrinterActivelyPrinting() && onOpenDashboard) {
      if (drawerOpen) closeDrawer();
      onOpenDashboard(resolvePrinterId() || 'p1s-default');
      return;
    }
    if (!isPipelineActive && (plateLoadingFlag || isPlateLoading?.())) return;
    if (drawerOpen) closeDrawer();
    else openDrawer({ speculative: true });
  });
  $('print-drawer-scrim')?.addEventListener('click', closeDrawer);
  $('as-jump')?.addEventListener('click', () => {
    const pid = $('as-jump')?.dataset?.plateId;
    if (pid && onSelectPlate) onSelectPlate(pid);
  });
  $('btn-autoslice-cancel')?.addEventListener('click', () => {
    cancelPlateSlice(sliceQueue.running?.plate_id || getState()?.active_plate_id || null);
  });
  $('btn-cp-prioritize')?.addEventListener('click', () => {
    const pid = $('btn-cp-prioritize')?.dataset?.plateId || getState()?.active_plate_id;
    if (pid) prioritizePlateSlice(pid);
  });
  $('btn-cp-cancel')?.addEventListener('click', async () => {
    const pid = $('btn-cp-cancel')?.dataset?.plateId || getState()?.active_plate_id || null;
    await cancelPlateSlice(pid);
    if (onSwitchToModel) onSwitchToModel();
  });

  return {
    openDrawer,
    closeDrawer,
    refreshContext,
    isDrawerOpen: () => drawerOpen,
    setPlateLoading(loading) {
      plateLoadingFlag = Boolean(loading);
      updateTopbarPrintBtn();
    },
    updateTopbarPrintBtn,
    triggerSpeculativeSlice,
    async autoSliceForSlicedTab() {
      await triggerSpeculativeSlice();
    },
    onSliceQueueEvent(sq) {
      return applySliceQueue(sq);
    },
    onLintReady() {
      if (drawerOpen) refreshContext().catch(() => {});
    },
    beginSlice3DLoad(plateId) {
      if (!plateId) return;
      loading3DPlateId = plateId;
      const skey = sliceTrackKey(plateId);
      const ctrl = progMgr.get(skey);
      if (ctrl && ctrl.getStatus() === 'running') {
        ctrl.completeStep('slice');
      } else if (!ctrl) {
        progMgr.ensure(skey, { steps: [{ id: 'load_3d', timeoutMs: 25000 }], initialElapsedMs: 2000 });
      }
      updateAutoSlicePill();
    },
    finishSlice3DLoad(plateId) {
      if (!plateId) return;
      const skey = sliceTrackKey(plateId);
      const finalize = () => {
        if (loading3DPlateId === plateId) loading3DPlateId = null;
        progMgr.clear(skey);
        updateAutoSlicePill();
        if (drawerOpen) refreshContext().catch(() => {});
      };
      if (progMgr.get(skey)) progMgr.complete(skey, finalize);
      else finalize();
    },
    onSliceProgressEvent(ev) {
      const pid = ev.plate_id || null;
      if (!pid) return;
      const skey = sliceTrackKey(pid);
      const isActivePlate = (pid === getState()?.active_plate_id);
      if (ev.state === 'running') {
        // Keep live stage/pct fresh & recover cleanly if an HTTP snapshot lagged behind worker startup
        const prev = sliceQueue.running?.plate_id === pid ? sliceQueue.running : {};
        sliceQueue.running = {
          ...prev,
          plate_id: pid,
          plate_num: ev.plate_num ?? prev.plate_num ?? 1,
          plate_label: prev.plate_label || `Plate ${ev.plate_num || 1}`,
          state: 'running',
          pct: ev.pct ?? prev.pct ?? 5,
          stage: ev.stage || prev.stage || 'Slicing…',
        };
        sliceQueue.queued = (sliceQueue.queued || []).filter((q) => q.plate_id !== pid);
        sliceQueue.queued_count = sliceQueue.queued.length;
        progMgr.ensure(skey, { steps: sliceSteps(sliceQueue.running) });
        updateAutoSlicePill();
        return;
      }
      if (ev.state === 'done') {
        if (isActivePlate) {
          // Fold 3D toolpath download & GPU build directly into the SAME monotonic progress bar (step 2: load_3d)!
          loading3DPlateId = pid;
          const ctrl = progMgr.get(skey);
          if (ctrl && ctrl.getStatus() === 'running') ctrl.completeStep('slice');
          updateAutoSlicePill();
          const loadP = onOpenPlateEditRefresh ? Promise.resolve(onOpenPlateEditRefresh({ silent: true })) : Promise.resolve();
          loadP.finally(() => {
            const finalize = () => {
              if (loading3DPlateId === pid) loading3DPlateId = null;
              progMgr.clear(skey);
              updateAutoSlicePill();
              if (drawerOpen) refreshContext().catch(() => {});
            };
            if (progMgr.get(skey)) progMgr.complete(skey, finalize);
            else finalize();
          });
        } else {
          const hadTrack = Boolean(progMgr.get(skey));
          const finishOther = () => {
            progMgr.clear(skey);
            updateAutoSlicePill();
            if (drawerOpen) renderDrawer();
          };
          if (hadTrack) progMgr.complete(skey, finishOther);
          else finishOther();
        }
      } else if (ev.state === 'error') {
        if (loading3DPlateId === pid) loading3DPlateId = null;
        progMgr.fail(skey);
        progMgr.clear(skey);
        updateAutoSlicePill();
        if (isActivePlate) {
          toast(`Slice error: ${ev.error || 'failed'}`, 3500);
          if (drawerOpen) renderDrawer();
          if (ev.violation && onShowViolation3D) {
            onShowViolation3D(ev.violation);
          } else if (getState()?.plate_view === '3d_sliced' && !getState()?.has_slice && onSwitchToModel) {
            onSwitchToModel();
          }
        }
      }
    },
    onPrintJobEvent(job) {
      activeJob = job;
      const pKey = pipeTrackKey(job);
      updateTopbarPrintBtn();
      if (job.state === 'printing') {
        progMgr.complete(pKey, () => {
          progMgr.clear(pKey);
          if (drawerOpen) {
            const targetPrId = job.printer_id || resolvePrinterId() || 'p1s-default';
            closeDrawer();
            onOpenDashboard?.(targetPrId);
          }
        });
        toast(`Started print on ${job.printer_name || 'printer'}`, 3000);
      } else if (job.state === 'failed' || job.state === 'canceled') {
        progMgr.fail(pKey);
        progMgr.clear(pKey);
        if (job.state === 'failed') toast(`Print failed: ${job.error || job.error_code}`, 4500);
        if (drawerOpen) refreshContext().catch(() => {});
      } else if (drawerOpen) {
        renderDrawer();
      }
    },
  };
}
