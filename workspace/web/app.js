// Shared Workspace Controller — coordinates SSE two-way sync, Slice Explorer,
// Filament-first Assembly Color Studio (unified Swatch Picker popover for parts & groups),
// Shared Filament Catalog, My Spools, Live AMS, and Shared Pins.

import { AssemblyView } from './assembly_view.js';
import { createPlatesUI } from './plates_ui.js';
import { createPrintUI } from './print_ui.js';
import { createDashboardUI } from './dashboard_ui.js';
import { createHistoryUI } from './history_ui.js';
import { createOpenProjectUI } from './open_project_ui.js';
import { installTouchScrollGuard } from './ui_motion.js';
import { createProgressBarManager } from './progress_bar.js';
import { initTelemetry, setTelemetryBreadcrumb } from './telemetry.js';
import { acceptRevision, escHtml, safeCssColor, safeClassToken, showToast as toast } from './shared/utils.js';
import { apiGet } from './shared/api.js';
import {
  CACHE_SCHEMA_VER,
  blobCache,
  buildPlateKey,
  withVersionParam,
  cachedJson,
  cachedBuffer,
  loadCachedThumb,
  saveCachedThumb,
} from './blob_cache.js';
import { isPartPrinted, createFilamentStudio } from './filament_studio.js';
import { createGcodeInspector } from './gcode_inspector.js';
import { bindHoldRepeat, createScrubbers } from './scrubbers.js';

const $ = (id) => document.getElementById(id);

let state = null;
const stateRevTracker = { bootId: null, rev: -1 };
let sliceMeta = null;
let asmMeta = null;
let printMeta = null;
let loadedAsmFile = null;
let loadedPlateKey = null;
let loadedPrintSig = null;
let loadedGeometrySig = null;
let inFlightPrintLoad = null; // { key, promise } to deduplicate concurrent SSE loaded + slice_progress(done)
let plateSwitchPending = false;
let pendingSwitchTargetId = null;
let slicedIntentPlateId = null;
let worldThumbs = { assembly: null, print: null };
let loadingProgressTimer = null;
let loadingHideSeq = 0;
let restorePollTimer = null;
const loadProgMgr = createProgressBarManager();
const APP_LOAD_KEY = 'app_load';
const APP_LOAD_STEPS = [
  { id: 'connect', timeoutMs: 8000 },
  { id: 'mesh', timeoutMs: 12000 },
  { id: 'slice', timeoutMs: 18000 },
  { id: 'build', timeoutMs: 8000 },
];
let pendingPin = null;
let pinEditTimer = null;
let pinDirty = false;
let movingPinReopen = null;
let undoStack = [];
let redoStack = [];
let suppressPushDepth = 0;
const isPushSuppressed = () => suppressPushDepth > 0;
let pushTimer = null;
let lastAppliedFocusSeq = 0;
let mobDrawer = null; // 'left' | 'right' | null
let hudHidden = false;
let printHiddenParts = new Set();
let bgWorldPromise = null;
let bgWorldName = null;

function isMobileViewport() {
  return window.innerWidth <= 900;
}

function setHudHidden(hidden) {
  hudHidden = !!hidden;
  if (hudHidden) {
    $('color-menu-pop')?.classList.add('hidden');
    $('btn-color-menu')?.classList.remove('active');
  }
  document.body.classList.toggle('hud-hidden', hudHidden);
}

function toggleHud() {
  const cmPop = $('color-menu-pop');
  if (cmPop && !cmPop.classList.contains('hidden')) {
    closeColorMenu();
    return;
  }
  setHudHidden(!hudHidden);
}

function showGesturePill(label) {
  const el = $('gesture-pill');
  if (!el) return;
  if (label) {
    el.textContent = label;
    el.classList.remove('hidden');
  } else {
    el.classList.add('hidden');
  }
}

function setMobDrawer(which) {
  const prev = mobDrawer;
  mobDrawer = which || null;
  if (mobDrawer && hudHidden) setHudHidden(false);
  $('left-panel').classList.toggle('mob-open', mobDrawer === 'left');
  $('right-panel').classList.toggle('mob-open', mobDrawer === 'right');
  $('mob-scrim').classList.toggle('hidden', !mobDrawer);
  $('btn-mob-left')?.classList.toggle('active', mobDrawer === 'left');
  $('btn-mob-right')?.classList.toggle('active', mobDrawer === 'right');
  if (prev && !mobDrawer) {
    setTimeout(syncViewportHeight, 220);
  } else if (mobDrawer) {
    setTimeout(syncViewportHeight, 60);
  }
}

function loadingStepFromHint(pctOrStage) {
  if (typeof pctOrStage === 'string') return pctOrStage;
  const n = Number(pctOrStage);
  if (Number.isNaN(n) || n < 12) return 'connect';
  if (n < 50) return 'mesh';
  if (n < 80) return 'slice';
  return 'build';
}

let workspaceBooted = false;

const canvasProgress = (() => {
  let owner = null;
  let onYield = null;
  const PRIORITY = { load: 1, slice: 2 };
  const els = () => ({
    card: $('canvas-progress'),
    title: $('cp-title'),
    sub: $('cp-sub'),
    fill: $('cp-fill'),
    pct: $('cp-pct'),
    acts: $('cp-acts'),
  });

  function claim(nextOwner, { title = null, sub = null, showActs = false, onRelease = null } = {}) {
    const refs = els();
    if (!refs.card) return null;
    const curPrio = PRIORITY[owner] || 0;
    const nextPrio = PRIORITY[nextOwner] || 0;
    if (owner && owner !== nextOwner && !refs.card.classList.contains('hidden') && nextPrio < curPrio) {
      return null;
    }
    const changed = (owner !== nextOwner) || refs.card.classList.contains('hidden');
    if (owner && owner !== nextOwner && typeof onYield === 'function') {
      const cb = onYield;
      onYield = null;
      cb();
    }
    owner = nextOwner;
    onYield = typeof onRelease === 'function' ? onRelease : null;
    refs.card.dataset.owner = nextOwner;
    refs.card.classList.remove('hidden');
    if (refs.acts) refs.acts.classList.toggle('hidden', !showActs);
    if (title != null && refs.title) refs.title.textContent = title;
    if (sub != null && refs.sub) refs.sub.textContent = sub;
    return { changed, ...refs };
  }

  function release(curOwner, { hide = true } = {}) {
    const { card } = els();
    if (owner !== curOwner) return false;
    owner = null;
    onYield = null;
    if (card) {
      if (hide) card.classList.add('hidden');
      delete card.dataset.owner;
    }
    return true;
  }

  function isOwner(checkOwner) {
    return owner === checkOwner;
  }

  function isVisible() {
    const { card } = els();
    return Boolean(card && !card.classList.contains('hidden'));
  }

  return { claim, release, isOwner, isVisible, els };
})();

function dismissLaunchCurtain() {
  workspaceBooted = true;
  $('loading-overlay')?.classList.add('hidden');
}

function showLoading(title, pct = null, sub = '') {
  $('empty-state')?.classList.add('hidden');
  if (!workspaceBooted) {
    const ov = $('loading-overlay');
    if (ov) {
      ov.classList.remove('hidden');
      const sp = $('loading-spin-label');
      if (sp && title != null) sp.textContent = title;
    }
    return;
  }
  const claimed = canvasProgress.claim('load', {
    title,
    sub,
    showActs: false,
    onRelease: () => {
      loadProgMgr.clear(APP_LOAD_KEY);
      loadingHideSeq += 1;
    },
  });
  if (!claimed) return;
  loadingHideSeq += 1;
  if (claimed.changed) {
    loadProgMgr.clear(APP_LOAD_KEY);
  }
  const ctrl = loadProgMgr.ensure(APP_LOAD_KEY, { steps: APP_LOAD_STEPS });
  if (pct != null) {
    ctrl.setActiveStep(loadingStepFromHint(pct));
  }
  loadProgMgr.bind(APP_LOAD_KEY, claimed.fill, claimed.pct);
}

function hideLoading({ immediate = false } = {}) {
  dismissLaunchCurtain();
  clearTimeout(loadingProgressTimer);
  loadingProgressTimer = null;
  if (!canvasProgress.isOwner('load')) return;
  const hideNow = () => {
    if (!canvasProgress.release('load')) return;
    loadProgMgr.clear(APP_LOAD_KEY);
  };
  if (immediate || !canvasProgress.isVisible()) {
    loadingHideSeq += 1;
    hideNow();
    return;
  }
  const myHideSeq = ++loadingHideSeq;
  loadProgMgr.complete(APP_LOAD_KEY, () => {
    if (myHideSeq !== loadingHideSeq) return;
    hideNow();
  });
}

let pendingPushPatch = {};
function cancelPendingPushState() {
  clearTimeout(pushTimer);
  pushTimer = null;
  pendingPushPatch = {};
}
function pushStateDebounced(patch, delay = 140) {
  if (isPushSuppressed() || plateSwitchPending) return;
  pendingPushPatch = { ...pendingPushPatch, ...patch };
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    const merged = pendingPushPatch;
    pendingPushPatch = {};
    pushState(merged);
  }, delay);
}

function isFreshPartialState(st) {
  if (!st || typeof st !== 'object') return false;
  if (st.server_boot_id && stateRevTracker.retiredBoots?.has(st.server_boot_id)) return false;
  if (st.server_boot_id && stateRevTracker.bootId && st.server_boot_id !== stateRevTracker.bootId) return false;
  if (typeof st.state_rev === 'number' && st.state_rev < stateRevTracker.rev) return false;
  return true;
}

function advanceContiguousStateRev(st) {
  // Only advance stateRevTracker on a contiguous rev + 1 for the same bootId so partial HTTP
  // responses never jump across a revision gap and discard queued SSE events.
  if (
    st
    && typeof st.state_rev === 'number'
    && (!stateRevTracker.bootId || st.server_boot_id === stateRevTracker.bootId)
    && st.state_rev === stateRevTracker.rev + 1
  ) {
    acceptRevision(stateRevTracker, st.server_boot_id, st.state_rev);
  }
}

async function pushState(patch) {
  if (isPushSuppressed() || plateSwitchPending) return;
  try {
    const body = { ...patch, source: 'browser' };
    if (state?.active_plate_id && !body.for_plate_id) {
      body.for_plate_id = state.active_plate_id;
    }
    const r = await fetch('/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (r.ok) {
      const d = await r.json().catch(() => null);
      advanceContiguousStateRev(d?.state);
    }
  } catch (_) {}
}

let optimisticPlateCanUndo = false;

let saveRetryInFlight = false;

function renderSaveStatusBar() {
  const bar = $('save-error-bar');
  if (!bar) return;
  const ss = state?.save_status;
  const isErr = Boolean(ss && ss.state === 'error');
  bar.classList.toggle('hidden', !isErr);
  if (!isErr) return;
  const sub = $('save-error-sub');
  if (sub) {
    const detail = ss.error ? String(ss.error) : 'Disk write failed';
    sub.textContent = `${detail} — edits are kept safely in memory & journal.`;
  }
  $('btn-save-retry')?.classList.toggle('hidden', saveRetryInFlight);
  $('save-error-status')?.classList.toggle('hidden', !saveRetryInFlight);
}

function updateUndoRedoBtns() {
  const pill = $('canvas-top-right-hud');
  const u = $('btn-undo');
  const r = $('btn-redo');
  const inAsm = Boolean(state?.world === 'assembly' && state?.has_assembly_world);
  const inPrintModel = Boolean(state?.world === 'print' && state?.has_print_world && state?.plate_view === '3d_model');
  if (pill) pill.classList.toggle('hidden', !(inAsm || inPrintModel));
  if (inAsm) {
    if (u) u.disabled = undoStack.length === 0;
    if (r) r.disabled = redoStack.length === 0;
  } else if (inPrintModel) {
    if (platesUI?.isUndoRedoBusy?.()) {
      if (u) u.disabled = true;
      if (r) r.disabled = true;
    } else {
      if (u) u.disabled = !(state?.can_undo || optimisticPlateCanUndo);
      if (r) r.disabled = !state?.can_redo;
    }
  } else {
    if (u) u.disabled = true;
    if (r) r.disabled = true;
  }
}

function pushUndoSnapshot() {
  if (!state?.palette) return;
  undoStack.push(JSON.parse(JSON.stringify(state.palette)));
  if (undoStack.length > 50) undoStack.shift();
  redoStack = [];
  updateUndoRedoBtns();
}

function doUndo() {
  if (!undoStack.length || !state) return;
  redoStack.push(JSON.parse(JSON.stringify(state.palette)));
  const prev = undoStack.pop();
  state.palette = prev;
  asmView.applyPalette(prev);
  filamentStudio.renderColorGroups();
  filamentStudio.renderPartList();
  filamentStudio.renderSelectedPartControls();
  updateUndoRedoBtns();
  pushState({ palette: prev });
  toast('Undid color change', 1500);
}

function doRedo() {
  if (!redoStack.length || !state) return;
  undoStack.push(JSON.parse(JSON.stringify(state.palette)));
  const next = redoStack.pop();
  state.palette = next;
  asmView.applyPalette(next);
  filamentStudio.renderColorGroups();
  filamentStudio.renderPartList();
  filamentStudio.renderSelectedPartControls();
  updateUndoRedoBtns();
  pushState({ palette: next });
  toast('Redid color change', 1500);
}

const asmView = new AssemblyView($('assembly-host'), {
  onCameraChange: (cam) => pushStateDebounced({ camera_3d: cam, camera_assembly: cam }, 200),
  onSelectPart: (pid, additive = false) => {
    filamentStudio.closePopover();
    if (!pid) {
      asmView.selectParts([]);
    } else {
      const part = (asmMeta?.parts || []).find((p) => p.id === pid);
      if (part && filamentStudio.getPartCategory() === 'printed' && !isPartPrinted(part)) {
        toast(`"${part.name}" is non-printed hardware — switch to the Hardware tab to edit it`, 2600);
        return;
      }
      if (part && filamentStudio.getPartCategory() === 'hardware' && isPartPrinted(part)) {
        filamentStudio.setPartCategory('printed');
      }
      if (additive) {
        const next = new Set(asmView.selectedIds);
        if (next.has(pid)) next.delete(pid); else next.add(pid);
        asmView.selectParts([...next]);
      } else {
        asmView.selectParts([pid]);
      }
    }
    filamentStudio.renderAll();
    pushState({ selection: { part_id: asmView.selectedPartId } });
  },
  onPartsDiscovered: (parts) => {
    if (!state) return;
    const pal = { ...(state.palette || {}) };
    for (const p of parts) {
      if (!pal[p.id]) pal[p.id] = { name: p.name, hex: p.color_hex, finish: p.finish, filament: '', ams_slot: null };
    }
    state.palette = pal;
    filamentStudio.renderColorGroups();
    filamentStudio.renderPartList();
    pushState({ palette: pal });
  },
  onDropPin: (pin) => dropAndCreatePin(asmView, { ...pin, mode: 'assembly', camera: asmView.getCameraState() }),
  onSelectPin: (pin, sx, sy) => openPinPopover({ ...pin, screenX: sx, screenY: sy }),
  onStartMovePin: (pin) => beginPinMoveFromView(pin),
  onMovePin: (pin, dropInfo, rollbackFn) => commitPinReposition(asmView, pin, dropInfo, rollbackFn),
  onCancelMovePin: (pin) => cancelPinMoveFromView(asmView, pin),
  onDoubleClickPin: (pin) => zoomIntoPin(pin),
  onToggleHud: () => toggleHud(),
  onGestureMode: (lbl) => showGesturePill(lbl),
  getVisibleInsets: () => visibleCanvasInsets('assembly'),
}, { meshBaseUrl: '/api/assembly/mesh', buildPlateMode: false });

let platesUI = null;
let printUI = null;

const printView = new AssemblyView($('print-host'), {
  onRender: () => platesUI?.updateZHandlePosition?.(),
  onCameraChange: (cam) => {
    pushStateDebounced({ camera_3d: cam, camera_print: cam }, 200);
    scrubbers.scheduleRegionPatchFetch();
  },
  onSelectPart: (pid, additive = false) => {
    platesUI?.closeContextMenu();
    const groupIds = pid ? (platesUI?.expandObjectIds ? platesUI.expandObjectIds(pid) : [pid]) : [];
    if (!pid) {
      printView.selectParts([]);
    } else if (additive) {
      const next = new Set(printView.selectedIds);
      const anySelected = groupIds.some((id) => next.has(id));
      if (anySelected) groupIds.forEach((id) => next.delete(id));
      else groupIds.forEach((id) => next.add(id));
      printView.selectParts([...next]);
    } else {
      printView.selectParts(groupIds);
    }
    platesUI?.renderPlatesDrawer();
    platesUI?.renderSelectionUI();
    renderContextChip();
  },
  onPartDragLive: () => platesUI?.evaluateLiveViolations?.(),
  onPartTransformCommit: (transforms, rollbackFn) => platesUI?.handlePartTransformCommit(transforms, rollbackFn),
  onPartContextMenu: (pid, x, y) => platesUI?.openContextMenu(pid, x, y),
  onHoldTapMultiSelect: (pid) => platesUI?.handleHoldTapMultiSelect(pid),
  onPartsDiscovered: () => {},
  onDropPin: (pin) => {
    const pv = state?.plate_view === '3d_sliced' ? '3d_sliced' : '3d_model';
    const curLay = pv === '3d_sliced' ? scrubbers.getLayerList()[scrubbers.getActiveLayerIdx()]?.layer ?? null : null;
    const curSeg = pv === '3d_sliced' ? (scrubbers.getActiveLayerProg() < scrubbers.getActiveLayerSegMax() ? scrubbers.getActiveLayerProg() : null) : null;
    dropAndCreatePin(printView, {
      ...pin,
      mode: 'print',
      plate_view: pv,
      layer: pv === '3d_sliced' ? (pin.layer ?? curLay) : null,
      seg_in_layer: pv === '3d_sliced' ? (pin.seg_in_layer ?? curSeg) : null,
      camera: printView.getCameraState(),
    });
  },
  onSelectPin: (pin, sx, sy) => openPinPopover({ ...pin, screenX: sx, screenY: sy }),
  onStartMovePin: (pin) => beginPinMoveFromView(pin),
  onMovePin: (pin, dropInfo, rollbackFn) => commitPinReposition(printView, pin, dropInfo, rollbackFn),
  onCancelMovePin: (pin) => cancelPinMoveFromView(printView, pin),
  onDoubleClickPin: (pin) => zoomIntoPin(pin),
  onToggleHud: () => toggleHud(),
  onGestureMode: (lbl) => showGesturePill(lbl),
  getVisibleInsets: () => visibleCanvasInsets('print'),
  canTouchJumpSlice: () => !hudHidden && scrubbers.getActiveLayerSegMax() > 0,
  onPickSliceMove: async (mv) => {
    if (mv.layerIdx !== scrubbers.getActiveLayerIdx()) {
      await scrubbers.setActiveLayerIndex(mv.layerIdx, { prog: mv.segInLayer });
    } else {
      scrubbers.setLayerProgression(mv.segInLayer);
    }
    toast(`L${mv.layer} · move ${mv.segInLayer}/${scrubbers.getActiveLayerSegMax()}`, 1200);
  },
}, { meshBaseUrl: '/api/print/mesh', buildPlateMode: true });

const filamentStudio = createFilamentStudio({
  $,
  toast,
  asmView,
  printView,
  getState: () => state,
  getAsmMeta: () => asmMeta,
  isMobileViewport,
  setMobDrawer,
  pushState,
  pushUndoSnapshot,
  renderContextChip,
  onAssemblyThumbUpdated: (thumb) => {
    worldThumbs.assembly = thumb;
    updateWorldPip();
  },
});

const scrubbers = createScrubbers({
  $,
  printView,
  isMobileViewport,
  getState: () => state,
  getSliceMeta: () => sliceMeta,
  getBelowModeId: () => BELOW_MODES[belowModeIdx]?.id || 'solid',
  isGcodeOpen: () => gcodeInspector.isOpen(),
  onLoadGcodeForActiveLayer: () => gcodeInspector.loadForActiveLayer(),
  onHighlightGcodeForSeg: (segVal, scrollIntoView) => gcodeInspector.highlightForSeg(segVal, scrollIntoView),
  onClearActiveGcodeLine: () => gcodeInspector.clearActiveLine(),
  buildTransitionTrailForItem: (item) => gcodeInspector.buildTransitionTrailForItem(item),
  renderContextChip,
  pushStateDebounced,
  onCycleBelowMode: () => {
    const next = BELOW_MODES[(belowModeIdx + 1) % BELOW_MODES.length];
    setBelowLayerMode(next.id, true, true);
  },
});

const gcodeInspector = createGcodeInspector({
  $,
  toast,
  printView,
  bindHoldRepeat,
  getState: () => state,
  getSliceMeta: () => sliceMeta,
  getLoadedPlateKey: () => loadedPlateKey,
  getFilData: () => filamentStudio.getFilData(),
  getLayerList: () => scrubbers.getLayerList(),
  getActiveLayerIdx: () => scrubbers.getActiveLayerIdx(),
  getActiveLayerProg: () => scrubbers.getActiveLayerProg(),
  setLayerProgression: (segVal, opts) => scrubbers.setLayerProgression(segVal, opts),
  setActiveLayerIndex: (idx, opts) => scrubbers.setActiveLayerIndex(idx, opts),
  pushState,
  syncViewportHeight,
  paintProgMinimap: () => scrubbers.paintProgMinimap(),
});

function active3DView() {
  return state?.world === 'print' ? printView : asmView;
}

let lastHandledLoadedVersion = -1;

function resetPrintPlateContext({ keepViewMode = false } = {}) {
  cancelPendingPushState();
  scrubbers.resetContext();
  gcodeInspector.resetLayerData();
  printMeta = null;
  sliceMeta = null;
  printHiddenParts.clear();
  printView.clearSlice3D?.({ keepViewMode });
  printView.clearModel?.();
  printView.clearShadowMap?.();
  printView.setPins([]);
  printView.setNozzlePose?.(null);
  printView.setHighlightedFinding?.(null);
  printView.clearViolationHighlight?.();
  printView.selectParts?.([]);
}

function enterPlateTransition(targetPv, {
  clearPlateContext = false,
  keepViewMode = false,
  plateLoading = false,
  showCard = false,
  title = '',
  pct = 10,
  sub = '',
} = {}) {
  const nextPv = (targetPv === '3d_model') ? '3d_model' : '3d_sliced';
  // Atomic pre-transition cleanup: close popovers without re-rendering stale pins,
  // clear 3D pins, clear WebGL ground shadow map, and guard Print button while loading.
  closePinPopover({ skipRender: true });
  closeColorMenu();
  printView.setPins([]);
  if (clearPlateContext) {
    resetPrintPlateContext({ keepViewMode });
  } else if (nextPv !== '3d_model' || printView.partMeshes.size === 0) {
    printView.clearShadowMap?.();
  }
  if (nextPv === '3d_model' && gcodeInspector.isOpen()) {
    gcodeInspector.setOpen(false, false);
  }
  if (plateLoading) {
    printUI?.setPlateLoading?.(true);
  }
  if (state) {
    if (state.world !== 'print') {
      state.world = 'print';
      $('assembly-host')?.classList.add('hidden');
      $('print-host')?.classList.remove('hidden');
    }
    state.plate_view = nextPv;
    state.mode = 'assembly';
  }
  const inPrint = state?.world === 'print';
  $('print-host')?.classList.toggle('hidden', !inPrint);
  $('btn-hud-backdrop')?.classList.remove('hidden');
  $('viewcube-scene')?.classList.remove('hidden');
  const vc = $('viewcube');
  asmView.viewCubeEl = state?.world === 'assembly' ? vc : null;
  printView.viewCubeEl = inPrint ? vc : null;
  if (inPrint) {
    printView.setView3DMode(nextPv === '3d_sliced' ? 'sliced' : 'model');
    printView.resize();
  }
  updatePlateViewControls();
  if (!clearPlateContext && !plateLoading) {
    renderPins();
  }
  platesUI?.renderSelectionUI();
  renderContextChip();
  if (showCard) {
    showLoading(title || 'Loading…', pct, sub);
  }
}

function beginPlateSwitchTransition(pid, { label = '', preferredView = null } = {}) {
  const targetPl = (state?.plates || []).find((p) => p.id === pid);
  const savedPv = preferredView || targetPl?.plate_view;
  const targetPv = savedPv === '3d_model'
    ? '3d_model'
    : ((savedPv === '3d_sliced' || targetPl?.has_gcode) ? '3d_sliced' : '3d_model');
  plateSwitchPending = true;
  pendingSwitchTargetId = pid || null;
  slicedIntentPlateId = null;
  loadedPlateKey = null;
  platesUI?.setPendingPlateId?.(pid);
  if (state) {
    state.has_slice = Boolean(targetPl?.has_gcode || targetPv === '3d_sliced');
  }
  setSliceColorMode(targetPl?.color_mode || 'feature', false);
  setBelowLayerMode(targetPl?.below_mode === 'single' ? 'single' : 'solid', false, false);
  setSeamsVisible(typeof targetPl?.show_seams === 'boolean' ? targetPl.show_seams : true, false);
  if (targetPl?.bed_type) {
    printView.setBedType?.(targetPl.bed_type);
  }
  if (targetPl?.camera_print?.pos) {
    printView.setCameraState(targetPl.camera_print);
  }
  printLoadCamSeq = printView.getUserCameraSeq?.() ?? 0;
  const autoLbl = label || (
    targetPl?.name && !/^plate\s+\d+$/i.test(targetPl.name)
      ? `Loading ${targetPl.name}…`
      : `Loading Plate ${targetPl?.plate_num || ''}…`
  );
  enterPlateTransition(targetPv, {
    clearPlateContext: true,
    keepViewMode: targetPv === '3d_sliced',
    plateLoading: true,
    showCard: true,
    title: autoLbl.trim(),
    pct: 10,
    sub: 'Preparing plate',
  });
}

function abortPlateSwitchTransition() {
  plateSwitchPending = false;
  pendingSwitchTargetId = null;
  platesUI?.clearPendingPlateId?.();
  printUI?.setPlateLoading?.(false);
  updatePlateViewControls();
  hideLoading();
}

let pendingPlateEditPromise = null;

function pinPlateView(pin) {
  if (pin?.plate_view === '3d_model' || pin?.plate_view === '3d_sliced') return pin.plate_view;
  if (pin?.mode === 'slice' || pin?.layer != null) return '3d_sliced';
  return '3d_model';
}

function trackPlateEdit(editPromise) {
  // Optimistically invalidate the stale pre-edit 3D slice immediately so tapping Sliced right after
  // dragging or rotating never reveals the old pre-move slice while /api/plates/transform is saving!
  sliceMeta = null;
  loadedSliceCacheKey = null;
  gcodeInspector.resetLayerData();
  printView.setNozzlePose?.(null);
  printView.clearSlice3D?.({ keepViewMode: false });
  if (state) {
    state.has_slice = false;
    state.slice_cache_key = '';
    const actPl = (state.plates || []).find((p) => p.id === state.active_plate_id);
    if (actPl) actPl.has_gcode = false;
  }
  renderFindingList();
  updatePlateViewControls();
  optimisticPlateCanUndo = true;
  updateUndoRedoBtns();
  const tracked = Promise.resolve(editPromise).finally(() => {
    if (pendingPlateEditPromise === tracked) {
      pendingPlateEditPromise = null;
    }
    updateUndoRedoBtns();
  });
  pendingPlateEditPromise = tracked;
  return tracked;
}

async function ensurePrintPlateActive(plateId, { preferredView = null } = {}) {
  if (plateId) {
    const exists = (state?.plates || []).some((p) => p.id === plateId);
    if (!exists) return false;
  }
  if (plateId && plateId !== state?.active_plate_id) {
    beginPlateSwitchTransition(plateId, { preferredView });
    try {
      const r = await fetch('/api/plates/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plate_id: plateId }),
      });
      if (!r.ok) {
        abortPlateSwitchTransition();
        return false;
      }
      const d = await r.json();
      if (d?.state) {
        const wantModel = preferredView === '3d_model' && d.state.has_mesh !== false;
        const wantSliced = preferredView === '3d_sliced' && d.state.has_slice;
        const overridePv = wantModel ? '3d_model' : (wantSliced ? '3d_sliced' : null);
        const nextSt = (overridePv && d.state.plate_view !== overridePv)
          ? { ...d.state, plate_view: overridePv }
          : d.state;
        await handleLoaded(nextSt);
        if (overridePv && d.state.plate_view !== overridePv) {
          fetch('/api/state', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ plate_view: overridePv, for_plate_id: plateId, source: 'browser' }),
          }).catch(() => {});
        }
      } else {
        abortPlateSwitchTransition();
      }
    } catch (_) {
      abortPlateSwitchTransition();
      return false;
    }
  }
  if (inFlightPrintLoad?.promise) {
    await inFlightPrintLoad.promise;
  }
  if (state?.world !== 'print' && state?.has_print_world) {
    await switchWorld('print', true);
  }
  return !plateId || state?.active_plate_id === plateId;
}

async function zoomIntoPin(pin) {
  if (!pin) return;
  closePinPopover();
  if (isMobileViewport()) setMobDrawer(null);
  if (pin.mode === 'print' || pin.mode === 'slice') {
    const targetPv = pinPlateView(pin);
    const ok = await ensurePrintPlateActive(pin.plate_id, {
      preferredView: targetPv,
    });
    if (!ok) {
      toast('That pin’s plate is no longer open', 2400);
      return;
    }
    if (targetPv === '3d_model') {
      if (state?.plate_view !== '3d_model') await setPlateView('3d_model', true);
      printView.zoomToPin(pin, 22, true);
    } else if (printView.slice3d && pin.layer != null) {
      if (state?.plate_view !== '3d_sliced') await setPlateView('3d_sliced', true);
      const layers = scrubbers.getLayerList();
      const idx = layers.findIndex((l) => l.layer === pin.layer);
      if (idx >= 0) {
        await scrubbers.setActiveLayerIndex(idx, {
          prog: pin.seg_in_layer != null ? pin.seg_in_layer : undefined,
        });
      }
      printView.zoomToPin(pin, 16, true);
      const mvTxt = pin.seg_in_layer != null ? ` · move ${pin.seg_in_layer}` : '';
      toast(`Zoomed to ${pin.id || 'pin'} (L${pin.layer}${mvTxt})`, 1600);
    } else if (state?.has_print_world) {
      if (state?.plate_view !== targetPv) await setPlateView(targetPv, true);
      printView.zoomToPin(pin, 22, true);
    }
  } else if (pin.mode === 'assembly' && state?.has_assembly_world) {
    if (state?.world !== 'assembly') await switchWorld('assembly', true);
    asmView.zoomToPin(pin, 26, true);
  }
}

function flushPendingPinEdit() {
  if (pinEditTimer) { clearTimeout(pinEditTimer); pinEditTimer = null; }
  if (!pendingPin?.id || !pinDirty) return;
  pinDirty = false;
  const editId = pendingPin.id;
  const title = $('pin-title-input').value.trim() || pendingPin.title || 'Pin';
  const note = $('pin-note-input').value.trim();
  pendingPin.title = title;
  pendingPin.note = note;
  const match = (state?.pins || []).find((p) => p.id === editId);
  if (match) { match.title = title; match.note = note; }
  fetch(`/api/pins/${encodeURIComponent(editId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, note }),
  }).catch(() => {});
}

function schedulePendingPinEdit() {
  if (!pendingPin?.id) return;
  pinDirty = true;
  if (pinEditTimer) clearTimeout(pinEditTimer);
  pinEditTimer = setTimeout(() => {
    pinEditTimer = null;
    flushPendingPinEdit();
  }, 350);
}

function closePinPopover({ skipFlush = false, keepPreview = false, skipRender = false } = {}) {
  if (!skipFlush) flushPendingPinEdit();
  if (pinEditTimer) { clearTimeout(pinEditTimer); pinEditTimer = null; }
  pinDirty = false;
  pendingPin = null;
  $('pin-popover').classList.add('hidden');
  if (!keepPreview) {
    asmView.clearPinPreview();
    printView.clearPinPreview();
  }
  asmView.setActivePin(null);
  printView.setActivePin(null);
  if (!skipRender) renderPins();
  platesUI?.updateZHandlePosition?.();
}

function beginPinMoveFromView(pin) {
  if (pendingPin?.id && pin?.id && pendingPin.id === pin.id) {
    movingPinReopen = pin.id;
    closePinPopover({ keepPreview: true });
  } else {
    movingPinReopen = null;
  }
}

function cancelPinMoveFromView(view, pin) {
  if (movingPinReopen && pin?.id === movingPinReopen) {
    movingPinReopen = null;
    const latest = (state?.pins || []).find((p) => p.id === pin.id) || pin;
    const proj = view.projectPinToClient(latest);
    openPinPopover({ ...latest, screenX: proj?.screenX, screenY: proj?.screenY });
  }
}

function openPinPopover(pin) {
  if (hudHidden) setHudHidden(false);
  // Toggle closed when clicking the same existing pin a second time
  if (pendingPin && pendingPin.id && pin.id && pendingPin.id === pin.id) {
    closePinPopover();
    return;
  }
  if (pendingPin && pendingPin.id && pendingPin.id !== pin.id) {
    flushPendingPinEdit();
  }
  filamentStudio.closePopover();
  pinDirty = false;
  pendingPin = pin;
  const isExisting = !!pin.id;
  const pop = $('pin-popover');
  const dot = $('pin-pop-dot');
  dot.classList.toggle('agent', pin.author === 'agent');
  const idBadge = $('pin-pop-id');
  idBadge.textContent = pin.id || '';
  idBadge.classList.toggle('hidden', !isExisting);
  $('pin-pop-delete').classList.toggle('hidden', !isExisting);
  $('pin-title-input').value = pin.title || pin.part_name || '';
  $('pin-note-input').value = pin.note || '';
  const isSlicedPin = pin.mode === 'slice' || (pin.plate_view === '3d_sliced' && pin.layer != null);
  $('pin-coords').textContent = isSlicedPin
    ? `L${pin.layer} · (${pin.x}, ${pin.y})`
    : `(${pin.x}, ${pin.y}, ${pin.z})`;

  if (isExisting) {
    asmView.clearPinPreview();
    printView.clearPinPreview();
    asmView.setActivePin(pin.id);
    printView.setActivePin(pin.id);
    renderPins();
  }

  const popW = Math.min(310, window.innerWidth - 24);
  const popH = 164;
  const topSafe = (isMobileViewport() ? 66 : 56);
  let sx = pin.screenX ?? (window.innerWidth / 2);
  let sy = pin.screenY ?? (window.innerHeight * 0.58);

  // If the popover won't fit cleanly ABOVE the 3D pin head (or near side edges), pan the 3D camera smoothly so
  // the comment box grows upward right out of the pin head without ever covering the 3D pin!
  let shiftX = 0, shiftY = 0;
  const minYForPopAbove = topSafe + popH + 14;
  if (sy < minYForPopAbove) shiftY = minYForPopAbove - sy;
  const minXForPop = 26;
  const maxXForPop = window.innerWidth - 26;
  if (sx < minXForPop) shiftX = minXForPop - sx;
  else if (sx > maxXForPop) shiftX = maxXForPop - sx;

  const anchorNow = (finalX, finalY) => {
    pop.classList.remove('hidden');
    platesUI?.updateZHandlePosition?.();
    const vw = Math.min(window.innerWidth, document.documentElement.clientWidth || window.innerWidth);
    const actualW = Math.min(pop.offsetWidth || popW, vw - 24);
    const actualH = pop.offsetHeight || popH;
    let left = finalX - actualW * 0.5;
    left = Math.max(12, Math.min(vw - actualW - 12, left));
    const tailX = Math.max(20, Math.min(actualW - 20, finalX - left));
    const top = Math.max(topSafe, finalY - actualH - 14);
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
    pop.style.setProperty('--pop-tail-x', `${Math.round(tailX)}px`);
    pop.classList.remove('pop-grow');
    void pop.offsetWidth;
    pop.classList.add('pop-grow');
    if (!isMobileViewport()) setTimeout(() => $('pin-note-input').focus(), 40);
  };

  if (Math.abs(shiftX) > 2 || Math.abs(shiftY) > 2) {
    active3DView().panByScreenPixelsAnimated(shiftX, shiftY, 240);
    sx += shiftX;
    sy += shiftY;
  }

  if (pin._animateDropDelayMs) {
    pop.classList.add('hidden');
    setTimeout(() => {
      if (pendingPin === pin) anchorNow(sx, sy);
    }, pin._animateDropDelayMs);
  } else {
    anchorNow(sx, sy);
  }
  return { finalX: sx, finalY: sy, shiftX, shiftY };
}

async function dropAndCreatePin(view, pinDraft) {
  if (!pinDraft) return null;
  const t0 = performance.now();
  const isPrintPin = pinDraft.mode === 'print' || pinDraft.mode === 'slice';
  const pinPv = isPrintPin
    ? (pinDraft.plate_view || (state?.plate_view === '3d_sliced' ? '3d_sliced' : '3d_model'))
    : null;
  const payload = {
    mode: pinDraft.mode || (view === printView ? 'print' : 'assembly'),
    plate_id: pinDraft.plate_id || state?.active_plate_id || null,
    plate_view: pinPv,
    layer: pinPv === '3d_sliced' ? (pinDraft.layer ?? null) : null,
    seg_in_layer: pinPv === '3d_sliced'
      ? (pinDraft.seg_in_layer ?? (scrubbers.getActiveLayerProg() < scrubbers.getActiveLayerSegMax() ? scrubbers.getActiveLayerProg() : null))
      : null,
    x: pinDraft.x,
    y: pinDraft.y,
    z: pinDraft.z,
    nx: pinDraft.nx ?? null,
    ny: pinDraft.ny ?? null,
    nz: pinDraft.nz ?? null,
    camera: pinDraft.camera || view.getCameraState(),
    part_id: pinDraft.part_id || null,
    part_name: pinDraft.part_name || '',
    side: pinDraft.side || '',
    title: pinDraft.title || pinDraft.part_name || 'Pin',
    note: pinDraft.note || '',
    author: 'human',
  };
  try {
    const r = await fetch('/api/pins', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const d = await r.json();
    if (isFreshPartialState(d.state)) {
      if (Array.isArray(d.state.pins)) {
        state = { ...(state || {}), pins: d.state.pins };
      }
      advanceContiguousStateRev(d.state);
    }
    const savedPin = d.pin;
    // Let the drop animation settle briefly before swapping preview -> real pin + popover
    const elapsed = performance.now() - t0;
    const waitMs = Math.max(0, 175 - elapsed);
    const openNow = () => {
      renderPins();
      view.clearPinPreview();
      const proj = view.projectPinToClient(savedPin);
      openPinPopover({
        ...savedPin,
        screenX: pinDraft.screenX ?? proj?.screenX,
        screenY: pinDraft.screenY ?? proj?.screenY,
      });
    };
    if (waitMs > 16) setTimeout(openNow, waitMs);
    else openNow();
    return savedPin;
  } catch (err) {
    view.clearPinPreview();
    toast(`Could not drop pin: ${err.message}`, 2400);
    return null;
  }
}

async function commitPinReposition(view, pin, dropInfo, rollbackFn) {
  if (!pin?.id || !dropInfo) {
    if (typeof rollbackFn === 'function') rollbackFn();
    return;
  }
  const shouldReopen = movingPinReopen === pin.id;
  movingPinReopen = null;
  const isPrint = view === printView;
  const pv = isPrint ? (state?.plate_view === '3d_sliced' ? '3d_sliced' : '3d_model') : null;
  const curLay = pv === '3d_sliced' ? (scrubbers.getLayerList()[scrubbers.getActiveLayerIdx()]?.layer ?? null) : null;
  const curSeg = pv === '3d_sliced' ? (scrubbers.getActiveLayerProg() < scrubbers.getActiveLayerSegMax() ? scrubbers.getActiveLayerProg() : null) : null;
  const payload = {
    x: dropInfo.x,
    y: dropInfo.y,
    z: dropInfo.z,
    nx: dropInfo.nx ?? null,
    ny: dropInfo.ny ?? null,
    nz: dropInfo.nz ?? null,
    part_id: dropInfo.part_id ?? null,
    part_name: dropInfo.part_name ?? '',
    side: dropInfo.side ?? '',
    camera: view.getCameraState(),
  };
  if (isPrint) {
    payload.plate_view = pv;
    payload.layer = pv === '3d_sliced' ? (dropInfo.layer ?? curLay) : null;
    payload.seg_in_layer = pv === '3d_sliced' ? (dropInfo.seg_in_layer ?? curSeg) : null;
  }
  try {
    const r = await fetch(`/api/pins/${encodeURIComponent(pin.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const d = await r.json();
    if (isFreshPartialState(d.state)) {
      if (Array.isArray(d.state.pins)) {
        state = { ...(state || {}), pins: d.state.pins };
      }
      advanceContiguousStateRev(d.state);
    }
    view.clearMovingPin();
    view.clearPinPreview();
    renderPins();
    toast(`Moved ${pin.id}`, 1500);
    if (shouldReopen && d.pin) {
      const proj = view.projectPinToClient(d.pin);
      openPinPopover({
        ...d.pin,
        screenX: proj?.screenX,
        screenY: proj?.screenY,
        _animateDropDelayMs: 120,
      });
    }
  } catch (err) {
    if (typeof rollbackFn === 'function') rollbackFn();
    toast(`Move pin failed: ${err.message}`, 2400);
  }
}

async function deletePendingPin() {
  if (!pendingPin?.id) return;
  const delId = pendingPin.id;
  closePinPopover({ skipFlush: true });
  const r = await fetch(`/api/pins/${encodeURIComponent(delId)}`, { method: 'DELETE' });
  if (r.ok) toast(`Deleted ${delId}`, 1500);
}

function renderContextChip() {
  const chip = $('sel-float-chip');
  if (!chip || !state) return;
  const swBtn = $('btn-chip-swatch');
  const swatch = $('chip-swatch');
  const primBtn = $('btn-chip-filament');
  const dot = $('chip-dot');
  const nameEl = $('chip-name');
  const sep = $('chip-sep');
  const dupBtn = $('btn-chip-dup');
  const moreBtn = $('btn-chip-more');
  const actBtn = $('btn-chip-hide');
  const clearBtn = $('btn-chip-clear');

  const showChip = ({
    swatchBtnBg = null, onSwatch = null,
    dotBg = null, label = '', onFocus = null, focusTitle = '',
    onDup = null, onMore = null,
    act = null, onClear = null,
  }) => {
    chip.classList.remove('hidden');
    if (swatchBtnBg && onSwatch) {
      swatch.style.background = swatchBtnBg;
      swBtn.onclick = onSwatch;
      swBtn.classList.remove('hidden');
    } else {
      swBtn.onclick = null;
      swBtn.classList.add('hidden');
    }
    if (dotBg) {
      dot.style.background = dotBg;
      dot.classList.remove('hidden');
    } else {
      dot.classList.add('hidden');
    }
    primBtn.classList.toggle('static', !onFocus);
    primBtn.onclick = onFocus || null;
    primBtn.title = onFocus ? (focusTitle || `Tap to focus on ${label}`) : label;
    nameEl.textContent = label;
    sep.classList.toggle('hidden', !act && !onClear && !onDup && !onMore);
    if (dupBtn) {
      dupBtn.onclick = onDup || null;
      dupBtn.classList.toggle('hidden', !onDup);
    }
    if (moreBtn) {
      moreBtn.onclick = onMore || null;
      moreBtn.classList.toggle('hidden', !onMore);
    }
    if (act) {
      actBtn.textContent = act.label;
      actBtn.title = act.title || act.label;
      actBtn.onclick = act.onClick;
      actBtn.classList.remove('hidden');
    } else {
      actBtn.classList.add('hidden');
    }
    if (onClear) {
      clearBtn.onclick = onClear;
      clearBtn.classList.remove('hidden');
    } else {
      clearBtn.classList.add('hidden');
    }
  };

  // 1. Assembly View: [Swatch (pick color)] [Part Name (tap to Frame!)] | Hide / Show | ×
  if (state.world === 'assembly') {
    const ids = [...asmView.selectedIds];
    if (ids.length > 0) {
      const first = filamentStudio.describePartFilament(ids[0]);
      const allSame = ids.every((id) => filamentStudio.describePartFilament(id).key === first.key);
      const part0 = (asmMeta?.parts || []).find((p) => p.id === ids[0]);
      const hiddenSet = new Set(state.hidden_parts || []);
      const allHidden = ids.every((id) => hiddenSet.has(id));
      const baseTitle = ids.length === 1 ? (part0?.name || ids[0]) : `${ids.length} parts`;
      const titleText = allHidden ? `${baseTitle} (hidden)` : baseTitle;
      const swatchBg = allSame ? first.hex : 'linear-gradient(135deg,#888,#3da5ff)';
      showChip({
        swatchBtnBg: swatchBg,
        onSwatch: () => filamentStudio.openPopover(swBtn, {
          anchorKey: 'selection',
          targetIds: ids,
          title: ids.length > 1 ? `Filament for ${ids.length} selected parts` : `Filament for ${part0?.name || ids[0]}`,
          excludeKey: allSame ? first.key : null,
        }),
        label: titleText,
        onFocus: allHidden ? null : () => asmView.frameSelection(true),
        focusTitle: allHidden ? `${baseTitle} is hidden` : `Tap to frame ${baseTitle} (F)`,
        act: {
          label: allHidden ? 'Show' : 'Hide',
          title: allHidden ? 'Show hidden part (H)' : 'Hide selected part (H)',
          onClick: () => {
            const nextHidden = new Set(state.hidden_parts || []);
            if (allHidden) {
              for (const id of ids) nextHidden.delete(id);
            } else {
              for (const id of ids) nextHidden.add(id);
            }
            state.hidden_parts = [...nextHidden];
            asmView.setHiddenParts(state.hidden_parts);
            filamentStudio.renderColorGroups();
            filamentStudio.renderPartList();
            filamentStudio.renderSelectedPartControls();
            pushState({ hidden_parts: state.hidden_parts });
          },
        },
        onClear: () => {
          filamentStudio.closePopover();
          asmView.selectParts([]);
          filamentStudio.renderColorGroups();
          filamentStudio.renderPartList();
          filamentStudio.renderSelectedPartControls();
          pushState({ selection: { part_id: null } });
        },
      });
      return;
    }
    const hidCount = (state.hidden_parts || []).length;
    if (hidCount > 0) {
      showChip({
        label: `${hidCount} hidden`,
        act: {
          label: 'Show All',
          title: 'Unhide all parts (Shift+H)',
          onClick: () => {
            state.hidden_parts = [];
            asmView.setHiddenParts([]);
            filamentStudio.renderPartList();
            filamentStudio.renderSelectedPartControls();
            pushState({ hidden_parts: [] });
          },
        },
      });
      return;
    }
    chip.classList.add('hidden');
    return;
  }

  // 2. Print World -> 3D Model View: slim [Dot · Part Name | + | ⋯ | ×] (hidden when Duplicate bar or multi-select bar is open)
  if (state.world === 'print' && state.plate_view === '3d_model') {
    const ids = [...printView.selectedIds];
    const selObjs = platesUI?.getSelectedObjects ? platesUI.getSelectedObjects(ids) : [];
    if (platesUI?.isDupDockOpen() || platesUI?.isScaleDockOpen() || platesUI?.hasActiveViolation() || selObjs.length > 1 || (selObjs.length === 0 && ids.length > 1)) {
      chip.classList.add('hidden');
      return;
    }
    if (selObjs.length === 1 || ids.length === 1) {
      const obj0 = selObjs[0];
      const part0 = (printMeta?.parts || []).find((p) => p.id === (obj0?.id || ids[0]));
      const objIds = obj0 ? [...obj0.part_ids] : [ids[0]];
      const isHid = Boolean(obj0?.hidden ?? part0?.hidden) || objIds.every((id) => printHiddenParts.has(id));
      const baseTitle = obj0?.name || part0?.name || ids[0];
      const titleText = isHid ? `${baseTitle} (hidden)` : baseTitle;
      showChip({
        dotBg: (obj0?.colors && obj0.colors[0]) || part0?.color_hex || '#8e9089',
        label: titleText,
        onFocus: isHid ? null : () => printView.frameSelection(true),
        focusTitle: isHid ? `${baseTitle} is hidden` : `Tap to frame ${baseTitle} (F)`,
        onDup: () => platesUI?.openDupDock(objIds),
        onMore: () => platesUI?.openContextMenu(objIds[0], 0, 0),
        onClear: () => {
          printView.selectParts([]);
          platesUI?.renderSelectionUI();
          renderContextChip();
        },
      });
      return;
    }
    chip.classList.add('hidden');
    return;
  }

  // 3. Print World -> 3D Sliced View: [Dot · Label (tap to Focus!)] | × (clean, spacious, zero redundant buttons!)
  if (state.world === 'print' && state.plate_view !== '3d_model' && printView.slice3d) {
    const f = printView.highlightedFinding;
    if (f) {
      const sevCol = f.severity === 'error' ? '#ff3344' : (f.severity === 'warn' ? '#e59a28' : '#3da5ff');
      showChip({
        dotBg: sevCol,
        label: `${f.id} · ${f.category} L${f.layer}`,
        onFocus: () => { if (f.bbox) printView.focusCadBbox(f.bbox, f.z || 0, true); },
        focusTitle: 'Tap to focus on finding',
        onClear: () => clearFindingHighlight(true),
      });
      return;
    }
    const segMax = scrubbers.getActiveLayerSegMax();
    const segProg = scrubbers.getActiveLayerProg();
    const layIdx = scrubbers.getActiveLayerIdx();
    if (segMax > 0 && segProg < segMax) {
      const mv = printView.getSliceMoveInfo(layIdx, Math.max(1, segProg));
      showChip({
        dotBg: mv?.hex || '#3da5ff',
        label: mv ? `${mv.feature} · ${segProg}/${segMax}` : `Move ${segProg}/${segMax}`,
        onFocus: () => printView.focusSliceMove(layIdx, Math.max(1, segProg), 14, true),
        focusTitle: 'Tap to focus on nozzle position',
        onClear: () => scrubbers.setLayerProgression(segMax),
      });
      return;
    }
  }

  chip.classList.add('hidden');
}

function renderPlateList() {
  const list = $('plate-list');
  const plates = state?.plates || [];
  $('plate-list-badge').textContent = String(plates.length);
  if (!plates.length) {
    list.innerHTML = '<div class="muted" style="padding:6px">Drop a .gcode.3mf or multi-plate .3mf here to add print plates.</div>';
    return;
  }
  platesUI?.renderPlatesDrawer();
}

function clearFindingHighlight(sync = true) {
  if (state?.selection) state.selection.finding_id = null;
  printView.setHighlightedFinding(null);
  if (state?.world === 'print' && printView.slice3d) scrubbers.paintProgMinimap();
  renderFindingList();
  renderContextChip();
  if (sync) pushState({ selection: { finding_id: null } });
}

async function focusLintFinding(f, { sync = true } = {}) {
  if (!f) return;
  // Resolve full finding record from sliceMeta when invoked from Print Drawer summary
  const allFindings = sliceMeta?.lint?.findings || [];
  let resolved = f;
  if (allFindings.length) {
    const match = allFindings.find((x) => (
      (f.finding_id != null && x.id === f.finding_id)
      || (x.id === f.id)
      || (x.layer === f.layer && x.category === (f.category || f.kind) && (!f.detail || x.summary === f.detail))
    ));
    if (match) resolved = match;
  }
  const findingId = resolved.id || f.id;
  if (state?.selection && findingId) state.selection.finding_id = findingId;
  if (printView.slice3d) {
    if (state.plate_view === '3d_model') await setPlateView('3d_sliced', sync);
    const layers = sliceMeta?.layers || [];
    const targetLayer = resolved.layer ?? f.layer;
    const idx = targetLayer != null ? layers.indexOf(targetLayer) : -1;
    if (idx >= 0) await scrubbers.setActiveLayerIndex(idx, { sync: false, immediateRaw: true });
    const cat = resolved.category || f.category || f.kind || '';
    const cm3d = cat === 'SPEED_JUMP' ? 'speed' : (cat === 'SEAM_GAP' ? 'seam' : 'feature');
    setSliceColorMode(cm3d, false);
    printView.setHighlightedFinding(resolved);
    scrubbers.paintProgMinimap();
    updateSliceLegend();
    const bbox = resolved.bbox || f.bbox;
    const zVal = resolved.z ?? f.z ?? (printView.slice3d?.hdr?.layers?.[scrubbers.getActiveLayerIdx()]?.z ?? 0);
    if (bbox) printView.focusCadBbox(bbox, zVal, true);
    if (sync && targetLayer != null) {
      pushState({ layer: targetLayer, color_mode: cm3d, selection: { finding_id: findingId } });
    }
  }
  renderFindingList();
  renderContextChip();
}

function renderFindingList() {
  const list = $('finding-list');
  const lintStatus = sliceMeta?.lint?.status || 'ready';
  const findings = sliceMeta?.lint?.findings || [];
  $('finding-badge').textContent = lintStatus === 'processing' ? '…' : String(findings.length);
  list.innerHTML = '';
  if (!sliceMeta) {
    list.innerHTML = '<div class="muted" style="padding:6px">Slice this plate to run lint checks.</div>';
    return;
  }
  if (lintStatus === 'processing') {
    list.innerHTML = '<div class="muted" style="padding:8px 6px;display:flex;align-items:center;gap:8px"><span class="pd-mini-spin"></span><span>Processing lint analysis…</span></div>';
    return;
  }
  if (!findings.length) {
    list.innerHTML = '<div class="muted" style="padding:6px">No lint findings — clean slice!</div>';
    return;
  }
  for (const f of findings) {
    const el = document.createElement('div');
    el.className = `finding-card ${safeClassToken(f.severity)}`;
    if (state?.selection?.finding_id === f.id) el.classList.add('selected');
    const heading = f.title || String(f.category || 'Lint').replace(/_/g, ' ');
    const objTag = f.object ? `${f.object} · ` : '';
    const hintHtml = f.hint ? `<div class="finding-hint">${escHtml(f.hint)}</div>` : '';
    el.innerHTML = `<div class="finding-meta">${escHtml(objTag)}${escHtml(heading)} · L${escHtml(f.layer)} (z=${escHtml(f.z)}mm)</div><div>${escHtml(f.summary)}</div>${hintHtml}`;
    el.onclick = async () => {
      if (isMobileViewport()) setMobDrawer(null);
      if (state?.selection?.finding_id === f.id) {
        clearFindingHighlight(true);
        return;
      }
      await focusLintFinding(f, { sync: true });
    };
    list.appendChild(el);
  }
}

async function activatePinFromSidebar(pin) {
  if (!pin) return;
  if (isMobileViewport()) setMobDrawer(null);
  if (pendingPin?.id === pin.id) { closePinPopover(); return; }
  const targetPv = (pin.mode === 'print' || pin.mode === 'slice') ? pinPlateView(pin) : null;
  if ((pin.mode === 'print' || pin.mode === 'slice') && state?.has_print_world) {
    const ok = await ensurePrintPlateActive(pin.plate_id, {
      preferredView: targetPv,
    });
    if (!ok) {
      toast('That pin’s plate is no longer open', 2400);
      return;
    }
    if (targetPv === '3d_model') {
      if (state?.plate_view !== '3d_model') await setPlateView('3d_model', true);
    } else {
      if (state?.plate_view !== '3d_sliced') await setPlateView('3d_sliced', true);
      if (printView.slice3d && pin.layer != null) {
        const layers = scrubbers.getLayerList();
        const idx = layers.findIndex((l) => l.layer === pin.layer);
        if (idx >= 0) {
          await scrubbers.setActiveLayerIndex(idx, {
            prog: pin.seg_in_layer != null ? pin.seg_in_layer : undefined,
          });
        }
      }
    }
    if (pin.camera?.pos && pin.camera?.target) {
      printView.animateToCameraState(pin.camera, 280, () => {
        const proj = printView.projectPinToClient(pin);
        openPinPopover({ ...pin, screenX: proj?.screenX, screenY: proj?.screenY });
      });
    } else {
      printView.focusPin(pin, (proj) => {
        openPinPopover({ ...pin, screenX: proj?.screenX, screenY: proj?.screenY });
      });
    }
  } else if (pin.mode === 'assembly' && state?.has_assembly_world) {
    if (state?.world !== 'assembly') await switchWorld('assembly', true);
    if (pin.part_id) { asmView.selectPart(pin.part_id); filamentStudio.renderColorGroups(); filamentStudio.renderPartList(); filamentStudio.renderSelectedPartControls(); }
    if (pin.camera?.pos && pin.camera?.target) {
      asmView.animateToCameraState(pin.camera, 280, () => {
        const proj = asmView.projectPinToClient(pin);
        openPinPopover({ ...pin, screenX: proj?.screenX, screenY: proj?.screenY });
      });
    } else {
      asmView.focusPin(pin, (proj) => {
        openPinPopover({ ...pin, screenX: proj?.screenX, screenY: proj?.screenY });
      });
    }
  }
}

async function activateLintFindingFromSidebar(f) {
  if (!f) return;
  if (isMobileViewport()) setMobDrawer(null);
  if (f.plate_id && state?.active_plate_id !== f.plate_id) {
    const ok = await ensurePrintPlateActive(f.plate_id, { preferredView: '3d_sliced' });
    if (!ok) return;
  }
  if (state?.selection?.finding_id === f.id) {
    clearFindingHighlight(true);
    return;
  }
  await focusLintFinding(f, { sync: true });
}

function renderPins() {
  const list = $('pin-list');
  const pins = state?.pins || [];
  const asmPins = pins.filter((p) => p.mode === 'assembly');
  $('pin-badge').textContent = String(state?.world === 'assembly' ? asmPins.length : pins.length);
  asmView.setPins(asmPins);
  const curPv = state?.plate_view === '3d_sliced' ? '3d_sliced' : '3d_model';
  const viewHasGeometry = curPv === '3d_sliced' ? Boolean(printView.slice3d) : (printView.partMeshes.size > 0);
  const printCanvasReady = Boolean(
    viewHasGeometry && !plateSwitchPending && !inFlightPrintLoad && loadedPlateKey &&
    (!state?.active_plate_id || loadedPlateKey.split('|')[0] === state.active_plate_id)
  );
  printView.setPins(
    printCanvasReady
      ? pins.filter((p) => (p.mode === 'print' || p.mode === 'slice') && (!p.plate_id || p.plate_id === state?.active_plate_id) && pinPlateView(p) === curPv)
      : []
  );
  scrubbers.renderVLayerPinTicks();
  platesUI?.renderPlatesDrawer();
  list.innerHTML = '';
  const sidebarPins = state?.world === 'assembly' ? asmPins : pins;
  for (const pin of sidebarPins) {
    const el = document.createElement('div');
    el.className = `pin-row ${safeClassToken(pin.author)}`;
    if (pendingPin?.id === pin.id) el.classList.add('active-pin');
    const pinPlate = pin.plate_id ? (state?.plates || []).find((p) => p.id === pin.plate_id) : null;
    const plLabel = pinPlate
      ? (pinPlate.name && !pinPlate.name.toLowerCase().startsWith('plate ') ? pinPlate.name : `P${pinPlate.plate_num}`)
      : (pin.plate_name || (pin.mode === 'assembly' ? 'Asm' : ''));
    const plateTag = plLabel ? `${plLabel} · ` : '';
    const isPrintPin = pin.mode === 'print' || pin.mode === 'slice';
    const targetPv = isPrintPin ? pinPlateView(pin) : null;
    const viewTag = isPrintPin ? (targetPv === '3d_sliced' ? (pin.layer != null ? `L${pin.layer} ` : 'Sliced ') : 'Model ') : '';
    const loc = `${viewTag}(${pin.x}, ${pin.y}${targetPv === '3d_sliced' ? '' : `, ${pin.z}`})`;
    const heading = pin.title || pin.part_name || pin.part_id || loc;
    el.innerHTML = `
      <div class="pin-body">
        <div class="pin-title" title="${escHtml(heading)}">${escHtml(heading)}</div>
        ${pin.note ? `<div class="pin-note">${escHtml(pin.note)}</div>` : ''}
        <div class="pin-meta">${escHtml(pin.id)} · ${escHtml(plateTag)}${escHtml(loc)}</div>
      </div>
      <button class="pin-del" title="Remove">×</button>
    `;
    el.onclick = async (e) => {
      if (e.target.closest('.pin-del')) return;
      await activatePinFromSidebar(pin);
    };
    el.ondblclick = (e) => {
      if (e.target.closest('.pin-del')) return;
      zoomIntoPin(pin);
    };
    el.querySelector('.pin-del').onclick = () => {
      if (pendingPin?.id === pin.id) closePinPopover();
      fetch(`/api/pins/${encodeURIComponent(pin.id)}`, { method: 'DELETE' });
    };
    list.appendChild(el);
  }
}

function visibleCanvasInsets(worldKind = 'print') {
  const isMob = window.innerWidth <= 900 || (window.matchMedia('(pointer: coarse)').matches && window.innerHeight <= 520);
  const isMobLandscape = isMob && window.innerWidth > window.innerHeight && window.innerHeight <= 520;
  const tbRect = !hudHidden ? $('topbar')?.getBoundingClientRect() : null;
  const hostEl = worldKind === 'assembly' ? $('assembly-host') : $('print-host');
  const layRect = $('layout')?.getBoundingClientRect();
  const layoutTop = layRect ? layRect.top : 0;
  const layoutH = layRect ? layRect.height : window.innerHeight;
  const layoutBottom = layRect ? layRect.bottom : window.innerHeight;
  const hostRect = hostEl?.getBoundingClientRect();
  const hostTop = hostRect ? hostRect.top : 0;
  const hostH = hostRect ? hostRect.height : layoutH;
  const extraBottom = Math.max(0, Math.round((hostTop + hostH) - layoutBottom));
  const isBottomBar = Boolean(tbRect && tbRect.top > layoutTop + layoutH * 0.5);
  const topBarBottom = tbRect && !isBottomBar ? Math.round(tbRect.bottom) : Math.round(layoutTop);
  const barBottomPad = tbRect && isBottomBar ? Math.max(0, Math.round(layoutBottom - tbRect.top) + 8) : 0;
  const top = Math.max(12, Math.round(topBarBottom - hostTop) + (hudHidden ? 16 : 14));
  if (worldKind === 'assembly') {
    return { left: 16, right: 16, top, bottom: (hudHidden ? 16 : (isMob ? 56 : 24)) + barBottomPad + extraBottom };
  }
  const hasRails = !hudHidden && $('stage')?.classList.contains('slicer-rails-active');
  let right = hasRails ? 48 : 16;
  let bottom = (hasRails ? (isMob ? 74 : 56) : (hudHidden ? 16 : (isMob ? 52 : 24))) + barBottomPad + extraBottom;
  const left = 14;
  if (gcodeInspector.isOpen() && !$('gcode-panel')?.classList.contains('hidden')) {
    const gp = $('gcode-panel');
    if (isMob && !isMobLandscape) {
      const gh = gp ? gp.getBoundingClientRect().height : layoutH * 0.40;
      bottom = Math.round(gh + (hasRails ? 74 : 50)) + barBottomPad + extraBottom;
    } else {
      const gw = gp ? gp.getBoundingClientRect().width : 330;
      right = Math.round(gw + (hasRails ? 50 : 16));
    }
  }
  return { left, right, top, bottom };
}

function updateWorldPip() {
  const pip = $('world-pip');
  const bothLoaded = !!(state?.has_assembly_world && state?.has_print_world);
  pip.classList.toggle('hidden', !bothLoaded);
  if (!bothLoaded) return;
  const img = $('world-pip-img');
  const ph = $('world-pip-placeholder');
  if (state.world === 'assembly') {
    const plates = state.plates || [];
    const activePl = plates.find((p) => p.id === state.active_plate_id) || plates[0];
    $('world-pip-title').textContent = plates.length > 1 ? `Print Plates (${plates.length})` : 'Print Plate';
    $('world-pip-sub').textContent = activePl ? `P${activePl.plate_num} · ${activePl.name}` : 'Switch to Print Plates';
    const src = worldThumbs.print || (activePl?.has_thumb ? `/api/plates/${encodeURIComponent(activePl.id)}/thumb` : null);
    if (src) { img.src = src; img.classList.remove('hidden'); ph.classList.add('hidden'); }
    else { img.classList.add('hidden'); ph.textContent = activePl ? `Plate ${activePl.plate_num}` : 'Plates'; ph.classList.remove('hidden'); }
  } else {
    const nParts = asmMeta?.parts?.length || 0;
    const fname = state.assembly_file ? state.assembly_file.split('/').pop() : 'Assembly';
    $('world-pip-title').textContent = 'Assembly';
    $('world-pip-sub').textContent = nParts ? `${nParts} parts · ${fname}` : fname;
    if (!worldThumbs.assembly && asmMeta) {
      const pre = asmView.captureThumbDataUrl(true);
      if (pre) worldThumbs.assembly = pre;
    }
    if (worldThumbs.assembly) { img.src = worldThumbs.assembly; img.classList.remove('hidden'); ph.classList.add('hidden'); }
    else { img.classList.add('hidden'); ph.textContent = 'Assembly'; ph.classList.remove('hidden'); }
  }
}

const BELOW_MODES = [
  { id: 'solid',  icon: '■', label: 'All layers' },
  { id: 'single', icon: '━', label: 'Single layer only' },
];
let belowModeIdx = 0; // Default: All layers (dual-handle range)

const COLOR_VIEW_LABELS = {
  feature: 'Feature',
  filament: 'Filament',
  speed: 'Speed',
  flow: 'Flow',
  temp: 'Temp',
  fan: 'Fan',
  height: 'Height',
  width: 'Width',
  seam: 'Seam',
};
let activeColorMode = 'feature';

function closeColorMenu() {
  $('color-menu-pop')?.classList.add('hidden');
  $('btn-color-menu')?.classList.remove('active');
}

function setSeamsVisible(show, sync = false) {
  const on = !!show;
  const chk = $('chk-3d-seams');
  if (chk) chk.checked = on;
  $('seam-active-dot')?.classList.toggle('hidden', !on);
  printView.setShowSeams3D(on);
  if (printView.slice3d) {
    scrubbers.paintProgMinimap();
    renderContextChip();
  }
  if (sync) pushState({ show_seams: on });
}

function setSliceColorMode(cm, sync = true) {
  const next = COLOR_VIEW_LABELS[cm] ? cm : 'feature';
  activeColorMode = next;
  const lbl = $('color-menu-label');
  if (lbl) lbl.textContent = COLOR_VIEW_LABELS[next];
  document.querySelectorAll('#color-menu-pop .cmenu-opt').forEach((b) => {
    b.classList.toggle('active', b.dataset.cm === next);
  });
  if (printView.slice3d) {
    printView.setSlice3DColorMode(next);
    scrubbers.paintProgMinimap();
    if (next === 'seam') setSeamsVisible(true, false);
    updateSliceLegend();
  }
  if (sync) pushState({ color_mode: next });
}

function updateSliceLegend() {
  const el = $('slice-legend');
  const show = state?.world === 'print' && printView.slice3d && state?.plate_view !== '3d_model';
  if (!show) { el.classList.add('hidden'); return; }
  const cm = printView.slice3d.colorMode || 'feature';
  const hdr = printView.slice3d.hdr;
  if (cm === 'speed') {
    const [lo, hi] = hdr.speed_range || [10, 200];
    el.innerHTML = `<span class="mono">${lo.toFixed(0)}</span><span class="legend-bar"></span><span class="mono">${hi.toFixed(0)} mm/s</span>`;
    el.classList.remove('hidden');
  } else if (cm === 'flow') {
    const [lo, hi] = hdr.flow_range || [1, 18];
    el.innerHTML = `<span class="mono">${lo.toFixed(1)}</span><span class="legend-bar"></span><span class="mono">${hi.toFixed(1)} mm³/s</span>`;
    el.classList.remove('hidden');
  } else if (cm === 'temp') {
    const [lo, hi] = hdr.temp_range || [190, 230];
    el.innerHTML = (hi - lo < 0.5)
      ? `<span class="mono">Constant ${lo.toFixed(0)} °C</span>`
      : `<span class="mono">${lo.toFixed(0)} °C</span><span class="legend-bar"></span><span class="mono">${hi.toFixed(0)} °C</span>`;
    el.classList.remove('hidden');
  } else if (cm === 'fan') {
    const [lo, hi] = hdr.fan_range || [0, 100];
    el.innerHTML = `<span class="mono">Fan ${lo.toFixed(0)}%</span><span class="legend-bar"></span><span class="mono">${hi.toFixed(0)}%</span>`;
    el.classList.remove('hidden');
  } else if (cm === 'height') {
    const [lo, hi] = hdr.height_range || [0.08, 0.24];
    el.innerHTML = `<span class="mono">${lo.toFixed(2)} mm</span><span class="legend-bar"></span><span class="mono">${hi.toFixed(2)} mm</span>`;
    el.classList.remove('hidden');
  } else if (cm === 'width') {
    const [lo, hi] = hdr.width_range || [0.35, 0.55];
    el.innerHTML = `<span class="mono">${lo.toFixed(2)} mm</span><span class="legend-bar"></span><span class="mono">${hi.toFixed(2)} mm</span>`;
    el.classList.remove('hidden');
  } else if (cm === 'seam') {
    el.innerHTML = `<span><i class="legend-dot" style="background:#d6dce6"></i>Z-Seam</span><span>Scarf Start</span><span class="legend-bar scarf-grad"></span><span>End</span>`;
    el.classList.remove('hidden');
  } else {
    el.classList.add('hidden');
  }
}

function setBelowLayerMode(modeId, announce = false, sync = false) {
  const normId = modeId === 'single' ? 'single' : 'solid';
  const idx = BELOW_MODES.findIndex((m) => m.id === normId);
  belowModeIdx = idx >= 0 ? idx : 0;
  const m = BELOW_MODES[belowModeIdx];
  printView.setBelowLayerMode(m.id);
  const btn = $('btn-below-mode');
  if (btn) {
    btn.textContent = m.icon;
    btn.title = `Layer view: ${m.label} (click or press L to toggle)`;
    btn.classList.toggle('active', m.id === 'single');
  }
  scrubbers.updateLayerReadouts();
  scrubbers.renderVLayerTrack();
  scrubbers.scheduleRegionPatchFetch(140);
  if (sync) pushState({ below_mode: m.id });
  if (announce) toast(`Layer view: ${m.label}`, 1300);
}

function resetSlicerRailDisplay() {
  const vn = $('v-layer-num');
  const vz = $('v-layer-z');
  if (vn) vn.textContent = '—';
  if (vz) vz.textContent = '…';
  const mm = $('prog-minimap');
  if (mm && mm.getContext) {
    const ctx = mm.getContext('2d');
    if (ctx) ctx.clearRect(0, 0, mm.width, mm.height);
  }
  $('slice-legend')?.classList.add('hidden');
  $('v-layer-badge')?.classList.add('hidden');
  $('v-layer-tether')?.classList.add('hidden');
}

function updatePlateViewControls() {
  const inPrint = state?.world === 'print' && state?.has_print_world;
  const hasMesh = !!printMeta;
  const hasSlice = !!printView.slice3d;
  $('top-plate-mode')?.classList.toggle('hidden', !inPrint);
  const pv = (state?.plate_view === '3d_sliced') ? '3d_sliced' : '3d_model';
  document.querySelectorAll('#top-plate-mode [data-pview]').forEach((btn) => {
    const m = btn.dataset.pview;
    btn.disabled = plateSwitchPending || (m === '3d_model' && !hasMesh) || (m === '3d_sliced' && !hasSlice && !hasMesh);
    btn.classList.toggle('active', pv === m);
  });
  printUI?.updateTopbarPrintBtn();
  updateUndoRedoBtns();
  const railsPending = Boolean(inPrint && pv === '3d_sliced' && !hasSlice);
  const showSlicerRails = Boolean(inPrint && pv === '3d_sliced');
  $('plate-view-switcher').classList.toggle('hidden', !showSlicerRails);
  $('plate-view-switcher').classList.toggle('is-pending', railsPending);
  if (!showSlicerRails || railsPending) closeColorMenu();
  $('slice-v-rail').classList.toggle('hidden', !showSlicerRails);
  $('slice-v-rail').classList.toggle('is-pending', railsPending);
  $('slice-prog-bar').classList.toggle('hidden', !showSlicerRails);
  $('slice-prog-bar').classList.toggle('is-pending', railsPending);
  $('stage').classList.toggle('slicer-rails-active', showSlicerRails);
  $('btn-below-mode').classList.toggle('hidden', !showSlicerRails);
  if (railsPending) resetSlicerRailDisplay();
  else updateSliceLegend();
  // Show G-code drawer only in sliced views (close cleanly when switching to Model view or while loading!)
  const showGcode = showSlicerRails && !railsPending && gcodeInspector.isOpen();
  $('gcode-panel').classList.toggle('hidden', !showGcode);
  $('stage').classList.toggle('gcode-open', showGcode);
  $('btn-gcode-toggle').classList.toggle('active', showGcode);
}

let viewNavSeq = 0;

async function refreshActivePlateViolations(plateId = null) {
  const pid = plateId || state?.active_plate_id;
  if (!pid || state?.world !== 'print' || state?.plate_view !== '3d_model') return;
  if (!printView.partMeshes?.size) return;
  if (printView.isInteractingWithParts?.() || platesUI?.hasPendingTransforms?.()) return;
  try {
    const vr = await fetch(`/api/plates/violations?plate_id=${encodeURIComponent(pid)}`);
    if (!vr.ok) return;
    const vd = await vr.json();
    if (state?.active_plate_id !== pid || state?.world !== 'print' || state?.plate_view !== '3d_model') return;
    if (!printView.partMeshes?.size) return;
    if (printView.isInteractingWithParts?.() || platesUI?.hasPendingTransforms?.()) return;
    platesUI?.syncViolations?.(vd.violations || []);
  } catch (_) {}
}

async function setPlateView(pv, sync = true) {
  if (!state) return;
  const nextPv = (pv === '3d_model') ? '3d_model' : '3d_sliced';
  const myNavSeq = ++viewNavSeq;

  // Golden navigation rule: switch immediately to the target view's skeleton on frame 1 (zero wait),
  // keeping Model / Sliced / Print clickable while on-canvas progress runs asynchronously!
  if (nextPv === '3d_sliced') {
    if (sync) slicedIntentPlateId = state.active_plate_id || null;
    const needWork = Boolean(!printView.slice3d && printMeta);
    const activePl = (state.plates || []).find((p) => p.id === state.active_plate_id);
    const plName = activePl?.name && !/^plate\s+\d+$/i.test(activePl.name)
      ? activePl.name
      : `Plate ${activePl?.plate_num || state.plate || 1}`;
    const cardTitle = pendingPlateEditPromise
      ? `Saving ${plName}…`
      : (state.has_slice ? 'Loading Sliced Toolpaths…' : `Slicing ${plName}…`);
    const cardSub = pendingPlateEditPromise
      ? 'Applying layout changes'
      : (state.has_slice ? 'Reading 3D layers' : 'Checking plate layout');

    enterPlateTransition('3d_sliced', {
      showCard: needWork,
      title: cardTitle,
      pct: 12,
      sub: cardSub,
    });

    if (!needWork) {
      if (printView.slice3d) {
        printView.setSlice3DLayerIndex(scrubbers.getActiveLayerIdx(), scrubbers.getActiveLayerProg());
        scrubbers.updateLayerReadouts();
        scrubbers.updateProgReadout();
      }
      hideLoading({ immediate: true });
      if (sync) pushState({ world: state.world, plate_view: '3d_sliced' });
      return;
    }

    if (pendingPlateEditPromise) {
      try { await pendingPlateEditPromise; } catch (_) {}
      if (myNavSeq !== viewNavSeq || state?.plate_view !== '3d_sliced') return;
    }

    if (state.has_slice) {
      const pk = buildPlateKey(state, true);
      await loadPrintWorld(state, pk, { showUi: true, forceSlice: true });
      if (myNavSeq !== viewNavSeq || state?.plate_view !== '3d_sliced') return;
      hideLoading();
      if (printView.slice3d) {
        printView.setSlice3DLayerIndex(scrubbers.getActiveLayerIdx(), scrubbers.getActiveLayerProg());
        scrubbers.updateLayerReadouts();
        scrubbers.updateProgReadout();
      }
      updatePlateViewControls();
      renderPins();
      if (sync) pushState({ world: state.world, plate_view: '3d_sliced' });
      return;
    }

    // Run pre-flight layout violation check while already showing the Sliced loading skeleton;
    // if the plate has blocking physical errors, bump cleanly back to Model view with the bottom action bar!
    showLoading(`Slicing ${plName}…`, 14, 'Checking plate layout');
    try {
      const q = state.active_plate_id ? `?plate_id=${encodeURIComponent(state.active_plate_id)}` : '';
      const vr = await fetch(`/api/plates/violations${q}`);
      if (myNavSeq !== viewNavSeq || state?.plate_view !== '3d_sliced') return;
      if (vr.ok) {
        const vd = await vr.json();
        if (myNavSeq !== viewNavSeq || state?.plate_view !== '3d_sliced') return;
        const blocking = (vd.violations || []).filter((v) => v && v.blocking !== false);
        if (blocking.length > 0) {
          slicedIntentPlateId = null;
          hideLoading({ immediate: true });
          await setPlateView('3d_model', sync);
          platesUI?.showViolationOn3D(blocking[0]);
          toast(`Can’t slice: ${blocking[0].title || blocking[0].part_name} (${blocking[0].detail || 'layout error'})`, 3600);
          return;
        }
      }
    } catch (_) {
      if (myNavSeq !== viewNavSeq || state?.plate_view !== '3d_sliced') return;
    }

    // Layout is valid — release loadProgMgr and hand #canvas-progress cleanly to foreground slicing!
    loadProgMgr.clear(APP_LOAD_KEY);
    canvasProgress.release('load', { hide: false });
    printUI?.autoSliceForSlicedTab();
    if (sync) pushState({ world: state.world, plate_view: '3d_sliced' });
    return;
  }

  // Switching to Model view: instant frame-1 navigation; hydrate deferred CAD mesh on-canvas if needed!
  slicedIntentPlateId = null;
  const needMeshHydrate = Boolean(printMeta && printView.partMeshes.size === 0 && (printMeta.parts || []).length > 0);
  const activePl = (state.plates || []).find((p) => p.id === state.active_plate_id);
  const plTitle = activePl?.name ? `Loading ${activePl.name}…` : 'Loading Print Plate…';
  if (!needMeshHydrate) {
    hideLoading({ immediate: true });
  }
  enterPlateTransition('3d_model', {
    showCard: needMeshHydrate,
    title: plTitle,
    pct: 18,
    sub: 'Loading 3D model mesh',
  });
  if (sync) pushState({ world: state.world, plate_view: '3d_model' });

  if (needMeshHydrate) {
    const pk = buildPlateKey(state);
    await loadPrintWorld(state, pk, { showUi: true, forceMesh: true });
    if (myNavSeq !== viewNavSeq || state?.plate_view !== '3d_model') return;
    hideLoading();
    renderPins();
    platesUI?.renderSelectionUI();
  } else {
    refreshActivePlateViolations(state.active_plate_id);
  }
}

async function switchWorld(world, sync = true, { skipLoad = false } = {}) {
  if (!state) return;
  if (!skipLoad) {
    if (bgWorldPromise && bgWorldName === world) {
      showLoading(world === 'assembly' ? 'Finishing Assembly…' : 'Finishing Print Plate…', 75, 'Almost ready');
      try { await bgWorldPromise; } catch (_) {}
      hideLoading();
    } else if (world === 'assembly' && state.has_assembly_world && state.assembly_file !== loadedAsmFile) {
      showLoading('Loading Assembly…', 10, 'Restoring workspace');
      await loadAssemblyWorld(state, { showUi: true });
      hideLoading();
    } else if (world === 'print' && state.has_print_world) {
      const pk = buildPlateKey(state);
      if (pk !== loadedPlateKey) {
        showLoading('Loading Print Plate…', 10, 'Restoring workspace');
        await loadPrintWorld(state, pk, { showUi: true });
        renderPlateList();
        hideLoading();
      }
    }
  }
  if (state.world === 'assembly' && world === 'print' && asmMeta) {
    const t = asmView.captureThumbDataUrl();
    if (t) {
      worldThumbs.assembly = t;
      saveCachedThumb('assembly', state.assembly_sig, t);
    }
  } else if (state.world === 'print' && world === 'assembly') {
    const t = printView.captureThumbDataUrl();
    if (t) {
      worldThumbs.print = t;
      saveCachedThumb('print', state.print_sig, t);
    }
  }

  filamentStudio.closePopover();
  closePinPopover();
  closeColorMenu();
  const worldChanged = state.world !== world;
  if (worldChanged) setMobDrawer(null);
  state.world = world;
  const inAsm = world === 'assembly';
  const inPrint = world === 'print';

  $('top-plate-mode')?.classList.toggle('hidden', !inPrint);
  updateUndoRedoBtns();
  $('assembly-sidebar').classList.toggle('hidden', !inAsm);
  $('print-sidebar').classList.toggle('hidden', !inPrint);
  $('global-pins-section')?.classList.toggle('hidden', inPrint);
  $('right-panel').classList.toggle('hidden', !inAsm);
  $('btn-mob-right')?.classList.toggle('hidden', !inAsm);
  $('assembly-host').classList.toggle('hidden', !inAsm);

  const hasContent = inAsm ? !!state.has_assembly_world : !!state.has_print_world;
  $('canvas-top-left-hud').classList.toggle('hidden', !hasContent);
  $('canvas-hud').classList.toggle('hidden', !hasContent);
  $('empty-state').classList.toggle('hidden', hasContent);

  if (inAsm) {
    $('plates-bulk-bar')?.classList.add('hidden');
    $('print-host').classList.add('hidden');
    $('plate-view-switcher').classList.add('hidden');
    $('slice-v-rail').classList.add('hidden');
    $('slice-prog-bar').classList.add('hidden');
    $('slice-legend').classList.add('hidden');
    $('gcode-panel').classList.add('hidden');
    $('stage').classList.remove('gcode-open');
    $('stage').classList.remove('slicer-rails-active');
    $('btn-hud-backdrop').classList.remove('hidden');
    $('viewcube-scene').classList.remove('hidden');
    asmView.viewCubeEl = $('viewcube');
    printView.viewCubeEl = null;
    state.mode = 'assembly';
    $('file-label').textContent = state.assembly_file ? state.assembly_file.split('/').pop() : 'No assembly loaded';
    $('file-label').title = state.assembly_file || '';
    asmView.resize();
  } else {
    const activePl = (state.plates || []).find((p) => p.id === state.active_plate_id);
    const fname = state.print_file ? state.print_file.split('/').pop() : '';
    $('file-label').textContent = activePl ? `P${activePl.plate_num}: ${activePl.name} · ${fname}` : (fname || 'No print plates loaded');
    $('file-label').title = state.print_file || '';
    if (!(pendingPlateEditPromise && state.plate_view === '3d_sliced')) {
      await setPlateView(state.plate_view || (printView.slice3d ? '3d_sliced' : '3d_model'), false);
    }
  }
  filamentStudio.renderSelectedPartControls();
  updateWorldPip();
  if (state?.slice_queue) printUI?.onSliceQueueEvent(state.slice_queue);
  printUI?.updateTopbarPrintBtn();
  updateUndoRedoBtns();
  platesUI?.renderSelectionUI();
  if (sync) pushState({ world, plate_view: state.plate_view });
}

async function loadAssemblyWorld(st, { showUi = true } = {}) {
  undoStack = [];
  redoStack = [];
  updateUndoRedoBtns();
  const sig = st.assembly_sig || '';
  const metaKey = sig ? `asm_meta:${CACHE_SCHEMA_VER}:${sig}` : '';
  const data = await cachedJson(metaKey, '/api/assembly/meta', sig);
  if (!data) return;
  asmMeta = data;
  loadedAsmFile = st.assembly_file;
  const fetchPart = (pid) => {
    const pk = sig ? `asm_mesh:${CACHE_SCHEMA_VER}:${sig}:${pid}` : '';
    return cachedBuffer(pk, `/api/assembly/mesh/${encodeURIComponent(pid)}`, sig);
  };
  await asmView.loadAssembly(asmMeta, st.palette, (done, total) => {
    if (showUi) showLoading('Loading Assembly…', 10 + (done / total) * 84, `${done} / ${total} parts`);
  }, fetchPart);
  if (Array.isArray(st.hidden_parts) && st.hidden_parts.length) asmView.setHiddenParts(st.hidden_parts);
  if (typeof st.explode === 'number' && st.explode > 0) {
    $('explode-slider').value = String(Math.round(st.explode * 100));
    $('explode-val').textContent = `${Math.round(st.explode * 100)}%`;
    asmView.setExplode(st.explode);
  }
  const savedAsmCam = st.camera_assembly?.pos ? st.camera_assembly : (st.world === 'assembly' && st.camera_3d?.pos ? st.camera_3d : null);
  if (savedAsmCam) asmView.setCameraState(savedAsmCam);
  const preThumb = asmView.captureThumbDataUrl(true);
  if (preThumb) {
    worldThumbs.assembly = preThumb;
    saveCachedThumb('assembly', sig, preThumb);
  }
  filamentStudio.renderColorGroups();
  filamentStudio.renderPartList();
  filamentStudio.renderSelectedPartControls();
}

let printLoadSeq = 0;
let printLoadAbort = null;
let loadedSliceCacheKey = null;
let deferredSyncMeta = null;
let printLoadCamSeq = null;

function flushDeferredSyncMeta() {
  if (!deferredSyncMeta) return;
  if (printView.isInteractingWithParts?.() || platesUI?.hasPendingTransforms?.()) return;
  const entry = deferredSyncMeta;
  deferredSyncMeta = null;
  const pm = entry?.pm || entry;
  if (entry?.ver != null && state?.version != null && entry.ver < state.version) return;
  if (pm.plate_id && state?.active_plate_id && pm.plate_id !== state.active_plate_id) return;
  if (printView.partMeshes.size > 0 && (pm.parts || []).every((p) => printView.partMeshes.has(p.id))) {
    printView.syncPartMetadata(pm);
  }
}

async function loadPrintWorld(st, plateKey, { showUi = true, forceMesh = false, forceSlice = false } = {}) {
  // Deduplicate concurrent loads for the exact same plateKey + mode request
  const dedupKey = `${plateKey}|m${forceMesh ? 1 : 0}|s${forceSlice ? 1 : 0}`;
  if (inFlightPrintLoad && inFlightPrintLoad.key === dedupKey) {
    return inFlightPrintLoad.promise;
  }
  const prevPidBeforeLoad = loadedPlateKey ? loadedPlateKey.split('|')[0] : null;
  const baseCamSeq = (printLoadCamSeq !== null) ? printLoadCamSeq : (printView.getUserCameraSeq?.() ?? 0);
  printLoadCamSeq = null;
  const userMovedCam = () => (printView.getUserCameraSeq?.() ?? 0) !== baseCamSeq;
  const runPromise = (async () => {
    const mySeq = ++printLoadSeq;
    const prevPlateId = loadedPlateKey ? loadedPlateKey.split('|')[0] : null;
    const samePlateReload = Boolean(prevPlateId && prevPlateId === st.active_plate_id && printMeta);
    if (!samePlateReload && printLoadAbort) {
      try { printLoadAbort.abort(); } catch (_) {}
    }
    const loadAc = typeof AbortController !== 'undefined' ? new AbortController() : null;
    printLoadAbort = loadAc;
    const loadSig = loadAc ? loadAc.signal : null;
    const sig = st.print_sig || '';
    const geoSig = st.geometry_sig || sig;
    const sliceSig = st.slice_cache_key || `${sig}:${st.slice_version || 0}`;
    const wantSlicedTab = Boolean(st.has_slice && (forceSlice || st.plate_view === '3d_sliced'));
    const wantMeshNow = Boolean(forceMesh || !wantSlicedTab || st.plate_view === '3d_model');
    const wantSliceNow = Boolean(st.has_slice && (forceSlice || st.plate_view !== '3d_model'));
    const reuseMesh = Boolean(samePlateReload && sig && sig === loadedPrintSig && printMeta && printView.partMeshes.size > 0);
    const reuseSlice = Boolean(samePlateReload && sliceSig && sliceSig === loadedSliceCacheKey && printView.slice3d);
    const preservedCam = samePlateReload ? printView.getCameraState() : null;
    const preservedSel = samePlateReload ? [...printView.selectedIds] : [];
    loadedPlateKey = plateKey;

    if (!reuseSlice) {
      sliceMeta = null;
      loadedSliceCacheKey = null;
      gcodeInspector.resetLayerData();
      if (!samePlateReload) gcodeInspector.clearCache();
      printView.setNozzlePose(null);
      // Keep current view3dMode ('sliced' stays empty plate, zero Model pop-in!) when reloading a slice on the same plate!
      printView.clearSlice3D({ keepViewMode: Boolean(samePlateReload && printView.view3dMode === 'sliced') });
      renderFindingList();
      if (!samePlateReload) updatePlateViewControls();
    }
    const activePl = (st.plates || []).find((p) => p.id === st.active_plate_id);
    const plTitle = activePl?.name ? `Loading ${activePl.name}…` : 'Loading Print Plate…';
    const plQuery = st.active_plate_id ? `?plate_id=${encodeURIComponent(st.active_plate_id)}` : '';

    // Always fetch tiny print_meta JSON when plate or print_sig changed so updated part poses/bboxes/visibility
    // are never stale after drags/rotations/undo/redo, while avoiding blanking the canvas on same-plate edits!
    let pm = (samePlateReload && sig && sig === loadedPrintSig) ? printMeta : null;
    if (!pm) {
      if (!samePlateReload) {
        deferredSyncMeta = null;
        printMeta = null;
        loadedPrintSig = null;
        loadedGeometrySig = null;
        printHiddenParts.clear();
        // Immediately clear previous plate's 3D model and pins so an earlier heavy plate never lingers or races with this one
        printView.clearModel?.();
        printView.setPins([]);
      } else {
        printHiddenParts.clear();
      }
      if (showUi && !samePlateReload) showLoading(plTitle, 14, wantSlicedTab ? 'Fetching plate info' : 'Fetching plate geometry');
      const pmVer = sig ? `${sig}:${sliceSig || 'noslice'}` : '';
      const pmKey = pmVer ? `print_meta:${CACHE_SCHEMA_VER}:${pmVer}` : '';
      pm = await cachedJson(pmKey, `/api/print/meta${plQuery}`, pmVer, loadSig);
      if (mySeq !== printLoadSeq) return false;
      const badPlateId = Boolean(pm && st.active_plate_id && pm.plate_id && pm.plate_id !== st.active_plate_id);
      const badPlateNum = Boolean(pm && st.plate != null && pm.plate_num != null && Number(pm.plate_num) !== Number(st.plate));
      if (badPlateId || badPlateNum) {
        // Guard against any previously cached mismatched entry: fetch fresh directly for this plate_id
        try {
          const fr = await fetch(withVersionParam(`/api/print/meta${plQuery}`, `${sig}_fix`), loadSig ? { signal: loadSig } : undefined);
          pm = fr.ok ? await fr.json() : null;
          if (pm && pmKey && pm.plate_id === st.active_plate_id) blobCache.set(pmKey, pm);
        } catch (_) { pm = null; }
        if (mySeq !== printLoadSeq) return false;
      }
      if (pm) {
        printMeta = pm;
        if (pm.bed_type) printView.setBedType?.(pm.bed_type);
        platesUI?.renderPlatesDrawer();
        const hiddenFromMeta = (pm.parts || []).filter((p) => p.hidden).map((p) => p.id);
        for (const hid of hiddenFromMeta) printHiddenParts.add(hid);
      }
    }

    const canSyncLayoutOnly = Boolean(
      samePlateReload && !forceMesh && !reuseMesh && geoSig && geoSig === loadedGeometrySig
      && pm && printView.partMeshes.size > 0
      && (pm.parts || []).length === printView.partMeshes.size
      && (pm.parts || []).every((p) => printView.partMeshes.has(p.id))
    );
    const targetSavedCam = preservedCam || (st.camera_print?.pos ? st.camera_print : (st.world === 'print' && st.camera_3d?.pos ? st.camera_3d : null));
    if (targetSavedCam && !userMovedCam() && (!samePlateReload || (!reuseMesh && !canSyncLayoutOnly && wantMeshNow))) {
      printView.setCameraState(targetSavedCam);
    }

    let showedMeshReloadBar = false;
    if (canSyncLayoutOnly) {
      // Geometry is immutable (geometry_sig unchanged): deterministically sync absolute poses & visibility
      // from 2 KB metadata in <1 ms instead of re-downloading 30+ MB of unchanged triangles!
      // Guard: NEVER snap GPU meshes back to an earlier server snapshot while a drag/rotate/scale
      // gesture is active or newer transforms are still queued in-flight!
      if (printView.isInteractingWithParts?.() || platesUI?.hasPendingTransforms?.()) {
        deferredSyncMeta = { pm, ver: st.version ?? null };
      } else {
        deferredSyncMeta = null;
        printView.syncPartMetadata(pm);
      }
      loadedPrintSig = sig || null;
      loadedGeometrySig = geoSig || null;
    } else if (wantMeshNow && !reuseMesh && pm) {
      const displayBar = Boolean(showUi || samePlateReload);
      if (displayBar) {
        showedMeshReloadBar = true;
        showLoading(plTitle, 20, 'Loading 3D model mesh');
      }
      const hiddenFromMeta = (pm.parts || []).filter((p) => p.hidden).map((p) => p.id);
      const fetchPart = (pid) => {
        const pk = sig ? `print_mesh:${CACHE_SCHEMA_VER}:${sig}:${pid}` : '';
        return cachedBuffer(pk, `/api/print/mesh/${encodeURIComponent(pid)}${plQuery}`, sig, loadSig);
      };
      try {
        await printView.loadAssembly(printMeta, null, (done, total) => {
          if (mySeq !== printLoadSeq) return;
          if (displayBar) {
            const span = wantSliceNow ? 30 : 74;
            showLoading(plTitle, 20 + (done / total) * span, total > 1 ? `Plate mesh ${done} / ${total}` : 'Loading plate mesh');
          }
        }, fetchPart, { skipFit: Boolean(targetSavedCam || userMovedCam()) });
      } finally {
        if (showedMeshReloadBar && !showUi && !wantSliceNow) hideLoading();
      }
      if (mySeq !== printLoadSeq) return false;
      loadedPrintSig = sig || null;
      loadedGeometrySig = geoSig || null;
      if (hiddenFromMeta.length) printView.setHiddenParts(hiddenFromMeta);
      if (preservedSel.length) {
        const validIds = new Set((pm.parts || []).map((p) => p.id));
        printView.selectParts(preservedSel.filter((id) => validIds.has(id)));
      }
    }

    if (wantSliceNow && !reuseSlice) {
      gcodeInspector.resetLayerData();
      if (showUi) showLoading('Loading Sliced Toolpaths…', wantMeshNow ? 56 : 24, 'Reading 3D layers');
      const smKey = sliceSig ? `slice_meta:${CACHE_SCHEMA_VER}:${sliceSig}` : '';
      const s3Key = sliceSig ? `slice_3d_v5:${CACHE_SCHEMA_VER}:${sliceSig}` : '';
      let [smData, ab] = await Promise.all([
        cachedJson(smKey, `/api/slice/meta${plQuery}`, sliceSig, loadSig),
        cachedBuffer(s3Key, `/api/slice/3d${plQuery}`, sliceSig, loadSig),
      ]);
      if (mySeq !== printLoadSeq) return false;
      const badSliceId = Boolean(smData && st.active_plate_id && smData.plate_id && smData.plate_id !== st.active_plate_id);
      const badSliceNum = Boolean(smData && st.plate != null && smData.plate != null && Number(smData.plate) !== Number(st.plate));
      if (badSliceId || badSliceNum) {
        try {
          const fr = await fetch(withVersionParam(`/api/slice/meta${plQuery}`, `${sliceSig}_fix`), loadSig ? { signal: loadSig } : undefined);
          smData = fr.ok ? await fr.json() : null;
          if (smData && smKey && smData.plate_id === st.active_plate_id) blobCache.set(smKey, smData);
        } catch (_) { smData = null; }
        if (mySeq !== printLoadSeq) return false;
      }
      if (smData) {
        sliceMeta = smData;
        if (smData.bed_type) printView.setBedType?.(smData.bed_type);
        if (smData.prime_tower !== undefined) {
          if (printMeta) printMeta.prime_tower = smData.prime_tower;
          printView.setPrimeTower?.(smData.prime_tower);
        }
      }
      if (ab) {
        if (showUi) showLoading('Building 3D Layers…', 84, 'Generating filament beads');
        setTelemetryBreadcrumb({ plate_id: st.active_plate_id || '', phase: 'building_slice_3d' });
        scrubbers.resetRawCache(sliceSig || plateKey || '');
        const hdr = printView.loadSlice3D(ab, { skipFit: Boolean(targetSavedCam || userMovedCam()) });
        loadedSliceCacheKey = sliceSig || null;
        const maxIdx = Math.max(0, (hdr.layers?.length || 1) - 1);
        const savedIdx = st.layer != null ? hdr.layers.findIndex((l) => l.layer === st.layer) : -1;
        const nextLayIdx = savedIdx >= 0 ? savedIdx : maxIdx;
        const curLay = hdr.layers?.[nextLayIdx];
        const nextSegMax = curLay?.count || 0;
        const nextSegProg = (st.seg_in_layer != null && st.seg_in_layer >= 0 && st.seg_in_layer <= nextSegMax)
          ? st.seg_in_layer : nextSegMax;
        scrubbers.initForSlice({ layerIdx: nextLayIdx, minLayerIdx: 0, segMax: nextSegMax, segProg: nextSegProg });
        setSeamsVisible(typeof st.show_seams === 'boolean' ? st.show_seams : true, false);
        setSliceColorMode(st.color_mode || 'feature', false);
        setBelowLayerMode(st.below_mode === 'single' ? 'single' : 'solid', false, false);
        printView.setSlice3DMinLayerIndex(0, { avoidClipping: false });
        printView.setSlice3DLayerIndex(nextLayIdx, nextSegProg, { avoidClipping: false });
        if (hdr.simplified && curLay) {
          scrubbers.scheduleRawActiveLayerFetch(curLay, true);
        }
        scrubbers.resetProgZoom();
        scrubbers.resetVLayerZoom();
        scrubbers.updateLayerReadouts();
        scrubbers.renderVLayerTrack();
        requestAnimationFrame(() => { scrubbers.paintProgMinimap(); scrubbers.renderProgTrack(); });
        if (typeof st.gcode_open === 'boolean') gcodeInspector.setOpen(st.gcode_open, false);
        else if (gcodeInspector.isOpen()) gcodeInspector.loadForActiveLayer();
      }
    }
    if (mySeq !== printLoadSeq) return false;
    plateSwitchPending = false;
    printUI?.setPlateLoading?.(false);
    updatePlateViewControls();
    if (!samePlateReload || (!reuseMesh && wantMeshNow)) {
      if (!userMovedCam()) {
        const savedPrintCam = preservedCam || (st.camera_print?.pos ? st.camera_print : (st.world === 'print' && st.camera_3d?.pos ? st.camera_3d : null));
        if (savedPrintCam) {
          printView.setCameraState(savedPrintCam);
        } else {
          printView.fitCamera('iso', false);
        }
      } else {
        // User orbited/panned/zoomed while loading: keep their live camera and persist it once suppressPushDepth clears
        const liveCam = printView.getCameraState();
        if (liveCam?.pos) {
          setTimeout(() => pushStateDebounced({ camera_3d: liveCam, camera_print: liveCam }, 150), 80);
        }
      }
      if (wantMeshNow) {
        const prePrintThumb = printView.captureThumbDataUrl(true);
        if (prePrintThumb) {
          worldThumbs.print = prePrintThumb;
          saveCachedThumb('print', sig, prePrintThumb);
        }
      }
    }
    renderFindingList();
    platesUI?.renderPlatesDrawer();
    platesUI?.renderSelectionUI();
    if (!canSyncLayoutOnly && st.plate_view === '3d_model' && st.active_plate_id) {
      refreshActivePlateViolations(st.active_plate_id);
    }
    return true;
  })();
  inFlightPrintLoad = {
    key: dedupKey,
    promise: runPromise,
    samePlate: Boolean(prevPidBeforeLoad && prevPidBeforeLoad === st.active_plate_id),
  };
  printUI?.updateTopbarPrintBtn();
  updateUndoRedoBtns();
  try {
    return await runPromise;
  } finally {
    if (inFlightPrintLoad?.promise === runPromise) inFlightPrintLoad = null;
    printUI?.updateTopbarPrintBtn();
  updateUndoRedoBtns();
  }
}

async function handleLoaded(st, { silent = false, nonBlocking = false } = {}) {
  if (!st) return;
  const prevBootId = stateRevTracker.bootId;
  if (!acceptRevision(stateRevTracker, st.server_boot_id, st.state_rev)) return;
  if (prevBootId && stateRevTracker.bootId && prevBootId !== stateRevTracker.bootId) {
    lastHandledLoadedVersion = -1;
  }
  if (st?.restoring) {
    state = st;
    showLoading('Restoring Workspace…', 18, 'Loading previous plates');
    clearTimeout(restorePollTimer);
    restorePollTimer = setTimeout(async () => {
      restorePollTimer = null;
      if (!state?.restoring) return;
      try {
        const r = await fetch('/api/state');
        if (r.ok) {
          const fresh = await r.json();
          handleLoaded(fresh);
        }
      } catch (_) {}
    }, 2000);
    return;
  }
  clearTimeout(restorePollTimer);
  restorePollTimer = null;
  const needMissingSlice3d = Boolean(
    st?.has_slice && !printView.slice3d
    && (st?.plate_view === '3d_sliced' || state?.plate_view === '3d_sliced' || slicedIntentPlateId === st?.active_plate_id)
  );
  if (st?.version != null && st.version === lastHandledLoadedVersion && !needMissingSlice3d) {
    if (inFlightPrintLoad?.promise) {
      try { await inFlightPrintLoad.promise; } catch (_) {}
    }
    return;
  }
  if (st?.version != null) lastHandledLoadedVersion = st.version;
  // If user already tapped a newer plate (drawer or pin), skip heavy 3D load for this superseded SSE broadcast!
  const queuedPid = platesUI?.getDesiredPlateId?.() || pendingSwitchTargetId;
  if (queuedPid && st?.active_plate_id && st.active_plate_id !== queuedPid) {
    state = st;
    renderPlateList();
    return;
  }
  if (pendingSwitchTargetId && st?.active_plate_id === pendingSwitchTargetId) {
    pendingSwitchTargetId = null;
    platesUI?.clearPendingPlateId?.(st.active_plate_id);
  }
  const hadPlateSwitchPending = plateSwitchPending;
  // Never flash the full-screen loading overlay over an open drawer or during same-plate edits (e.g. eye toggle, drag-merge, slice finish)!
  const samePlate = Boolean(loadedPlateKey && st?.active_plate_id === loadedPlateKey.split('|')[0]);
  const wasWaitingSliced = Boolean(samePlate && state?.plate_view === '3d_sliced' && !printView.slice3d);
  if (wasWaitingSliced && (st?.has_slice || pendingPlateEditPromise || slicedIntentPlateId === st?.active_plate_id)) {
    // Preserve Sliced tab (never let server's stale plate_view='3d_model' from a pre-click plate_edit kick back out of Sliced!)
    st = { ...st, plate_view: '3d_sliced' };
  }
  if (st?.has_slice && slicedIntentPlateId === st?.active_plate_id) {
    slicedIntentPlateId = null;
  }
  const drawerOpen = Boolean(printUI?.isDrawerOpen() || mobDrawer === 'left' || mobDrawer === 'right');
  const hideOverlay = Boolean(!hadPlateSwitchPending && (silent || samePlate || wasWaitingSliced || drawerOpen));
  if (wasWaitingSliced && st?.has_slice) {
    // Keep the centered slicer progress card seamlessly running through step 2 ('load_3d')!
    printUI?.beginSlice3DLoad?.(st.active_plate_id);
  }
  suppressPushDepth += 1;
  let suppressReleased = false;
  const releaseSuppress = () => {
    if (!suppressReleased) {
      suppressReleased = true;
      suppressPushDepth = Math.max(0, suppressPushDepth - 1);
    }
  };
  try {
    filamentStudio.closePopover();
    closeColorMenu();
    state = st;
    optimisticPlateCanUndo = false;
    updateUndoRedoBtns();
    renderSaveStatusBar();
    closePinPopover({ skipRender: true });
    // Refresh Left Panel IMMEDIATELY on state arrival so panel UI never lags behind heavy 3D canvas loading!
    renderPlateList();

    const needAsm = st.has_assembly_world && st.assembly_file !== loadedAsmFile;
    const plateKey = buildPlateKey(st);
    const needSliceHydrate = Boolean(st.has_slice && st.plate_view === '3d_sliced' && !printView.slice3d);
    const needPrint = st.has_print_world && (plateKey !== loadedPlateKey || needSliceHydrate);
    const targetWorld = st.world || (st.has_assembly_world ? 'assembly' : 'print');

    // Seed instant portal thumbnails from localStorage so both world squares look crisp on frame 1!
    if (!worldThumbs.assembly && st.assembly_sig) {
      const cachedT = loadCachedThumb('assembly', st.assembly_sig);
      if (cachedT) worldThumbs.assembly = cachedT;
    }
    if (!worldThumbs.print && st.print_sig) {
      const cachedT = loadCachedThumb('print', st.print_sig);
      if (cachedT) worldThumbs.print = cachedT;
    }

    if (!st.has_assembly_world) {
      asmMeta = null;
      loadedAsmFile = null;
    }
    if (!st.has_print_world) {
      loadedPlateKey = null;
      loadedPrintSig = null;
      loadedGeometrySig = null;
      sliceMeta = null;
      printMeta = null;
      printView.clearModel();
      printView.clearSlice3D();
      printView.selectParts([]);
      renderFindingList();
      renderContextChip();
    }

    // Fast boot: as soon as initial state metadata arrives, mount the workspace chrome & live 3D build plate
    // in the last known world/perspective and dismiss the launch curtain — heavy 3D meshes & layers load in-canvas!
    if (!workspaceBooted && (st.has_print_world || st.has_assembly_world)) {
      if (st.bed_type) printView.setBedType?.(st.bed_type);
      const bootCam = targetWorld === 'print'
        ? (st.camera_print?.pos ? st.camera_print : (st.camera_3d?.pos ? st.camera_3d : null))
        : (st.camera_assembly?.pos ? st.camera_assembly : null);
      if (targetWorld === 'print' && bootCam) printView.setCameraState(bootCam);
      if (targetWorld === 'assembly' && bootCam) asmView.setCameraState(bootCam);
      if (targetWorld === 'print') printLoadCamSeq = printView.getUserCameraSeq?.() ?? 0;
      await switchWorld(targetWorld, false, { skipLoad: true });
      dismissLaunchCurtain();
    } else if (st.bed_type && targetWorld === 'print') {
      printView.setBedType?.(st.bed_type);
    }

    // Priority loading: load the ACTIVE world first so the canvas becomes interactive immediately,
    // then warm the inactive world quietly in the background!
    const loadPrintFirst = targetWorld === 'print' && needPrint;
    const loadAsmFirst = targetWorld === 'assembly' && needAsm;

    // Decoupled background catch-up: when switching plates from the Left Panel (nonBlocking or drawer open),
    // let the 3D canvas catch up independently while Left Panel stays 100% responsive!
    if ((nonBlocking || mobDrawer === 'left') && loadPrintFirst) {
      releaseSuppress();
      loadPrintWorld(st, plateKey, { showUi: false })
        .then(async (stillLatest) => {
          if (!stillLatest) return;
          suppressPushDepth += 1;
          try {
            renderPlateList();
            await switchWorld(targetWorld, false);
            renderPins();
          } finally {
            suppressPushDepth = Math.max(0, suppressPushDepth - 1);
          }
        })
        .catch((err) => { console.warn('loadPrintWorld failed:', err); });
      return;
    }

    try {
      if (loadPrintFirst) {
        if (!hideOverlay) showLoading('Loading Print Plate…', 8, 'Restoring workspace');
        await loadPrintWorld(st, plateKey, { showUi: !hideOverlay });
      } else if (loadAsmFirst) {
        if (!hideOverlay) showLoading('Loading Assembly…', 8, 'Restoring workspace');
        await loadAssemblyWorld(st, { showUi: !hideOverlay });
      } else if (needPrint) {
        if (!hideOverlay) showLoading('Loading Print Plate…', 8, 'Restoring workspace');
        await loadPrintWorld(st, plateKey, { showUi: !hideOverlay });
      } else if (needAsm) {
        if (!hideOverlay) showLoading('Loading Assembly…', 8, 'Restoring workspace');
        await loadAssemblyWorld(st, { showUi: !hideOverlay });
      }

      renderPlateList();
      await switchWorld(targetWorld, false);
      renderPins();
    } finally {
      if (wasWaitingSliced && st?.has_slice) {
        printUI?.finishSlice3DLoad?.(st.active_plate_id);
      }
      if (hadPlateSwitchPending && plateSwitchPending && !platesUI?.getDesiredPlateId?.() && !pendingSwitchTargetId) {
        plateSwitchPending = false;
        printUI?.setPlateLoading?.(false);
        updatePlateViewControls();
      }
      if (!hideOverlay || hadPlateSwitchPending) hideLoading();
      releaseSuppress();
    }

    // On desktop, warm the inactive world silently in the background.
    // On mobile (<=900px), keep RAM lean for 1M+ segment prints and lazy-load the inactive world when tapped!
    const isMob = window.innerWidth <= 900;
    if (!isMob && loadPrintFirst && needAsm) {
      bgWorldName = 'assembly';
      bgWorldPromise = loadAssemblyWorld(st, { showUi: false })
        .then(() => { updateWorldPip(); })
        .catch(() => {})
        .finally(() => { bgWorldPromise = null; bgWorldName = null; });
    } else if (!isMob && loadAsmFirst && needPrint) {
      bgWorldName = 'print';
      bgWorldPromise = loadPrintWorld(st, plateKey, { showUi: false })
        .then(() => { updateWorldPip(); renderPlateList(); })
        .catch(() => {})
        .finally(() => { bgWorldPromise = null; bgWorldName = null; });
    }
  } finally {
    releaseSuppress();
  }

  // Keep IndexedDB tidy in the background (retains current assembly, active plate, and active slice)
  blobCache.prune([st.assembly_sig, st.print_sig, st.slice_cache_key]).catch(() => {});

  if (st.focus?.seq && st.focus.seq !== lastAppliedFocusSeq) {
    await applyRemoteFocus(st.focus, st);
  }
}

async function applyRemoteFocus(focus, st) {
  if (!focus) return;
  if (focus.seq) lastAppliedFocusSeq = focus.seq;
  if (focus.finding_id && sliceMeta?.lint?.findings) {
    const f = sliceMeta.lint.findings.find((x) => x.id === focus.finding_id);
    if (f) {
      if (state?.selection) state.selection.finding_id = f.id;
      const idx = sliceMeta.layers.indexOf(f.layer);
      if (state.plate_view === '3d_model') await setPlateView('3d_sliced', false);
      if (idx >= 0) await scrubbers.setActiveLayerIndex(idx, { sync: false, immediateRaw: true });
      const cm3d = st?.color_mode || (f.category === 'SPEED_JUMP' ? 'speed' : (f.category === 'SEAM_GAP' ? 'seam' : 'feature'));
      setSliceColorMode(cm3d, false);
      printView.setHighlightedFinding(f);
      scrubbers.paintProgMinimap();
      updateSliceLegend();
      if (f.bbox) printView.focusCadBbox(f.bbox, f.z || 0, true);
      renderFindingList();
      return;
    }
  }
  if ((focus.part_id || focus.part_name) && asmMeta) {
    const targetName = (focus.part_name || '').toLowerCase();
    const part = focus.part_id
      ? (asmMeta.parts || []).find((p) => p.id === focus.part_id)
      : (asmMeta.parts || []).find((p) => (p.name || '').toLowerCase() === targetName)
        || (asmMeta.parts || []).find((p) => (p.name || '').toLowerCase().includes(targetName));
    if (part) {
      filamentStudio.setPartCategory(isPartPrinted(part) ? 'printed' : 'hardware');
      asmView.selectParts([part.id]);
      filamentStudio.renderColorGroups();
      filamentStudio.renderPartList();
      filamentStudio.renderSelectedPartControls();
      asmView.frameSelection(true);
      return;
    }
  }
  if (state?.world === 'print' && printView.slice3d) {
    if (focus.layer != null && sliceMeta) {
      const idx = sliceMeta.layers.indexOf(focus.layer);
      if (idx >= 0) await scrubbers.setActiveLayerIndex(idx, { sync: false, prog: focus.seg ?? undefined, avoidClipping: false });
    }
    if (focus.seg != null) {
      scrubbers.setLayerProgression(focus.seg);
      printView.focusSliceMove(scrubbers.getActiveLayerIdx(), focus.seg, focus.radius || 14, true);
      return;
    }
    if (focus.seam) {
      setSeamsVisible(true);
      printView.focusSliceSeam(scrubbers.getActiveLayerIdx(), focus.seam_index || 0, focus.radius || 12, true);
      return;
    }
    if (Array.isArray(focus.bbox) && focus.bbox.length === 4) {
      const lay = scrubbers.getLayerList()[scrubbers.getActiveLayerIdx()];
      printView.focusCadBbox(focus.bbox, focus.z ?? lay?.z ?? 0, true);
      return;
    }
  }
  if (Array.isArray(focus.point) && focus.point.length >= 2) {
    const lay = scrubbers.getLayerList()[scrubbers.getActiveLayerIdx()];
    const zVal = focus.point[2] ?? focus.z ?? lay?.z ?? 0;
    active3DView().focusCadPoint(focus.point[0], focus.point[1], zVal, focus.radius || 14, focus.view_dir || null, true);
  }
}

async function applyRemoteState(st) {
  if (!st) return;
  const prevBootId = stateRevTracker.bootId;
  if (!acceptRevision(stateRevTracker, st.server_boot_id, st.state_rev)) return;
  if (prevBootId && stateRevTracker.bootId && prevBootId !== stateRevTracker.bootId) {
    lastHandledLoadedVersion = -1;
  }
  const plateKey = buildPlateKey(st);
  if (!state || st.assembly_file !== loadedAsmFile || plateKey !== loadedPlateKey) {
    await handleLoaded(st);
    return;
  }
  suppressPushDepth += 1;
  try {
    const prevWorld = state.world;
    const prevPv = state.plate_view;
    const prevSliceQueue = state?.slice_queue;
    state = st;
    if (st.slice_queue && printUI) {
      const accepted = printUI.onSliceQueueEvent(st.slice_queue) !== false;
      if (!accepted && prevSliceQueue) {
        state = { ...state, slice_queue: prevSliceQueue };
      }
    }
    updateUndoRedoBtns();
    renderSaveStatusBar();
    renderPlateList();
    if (st.world !== prevWorld) {
      await switchWorld(st.world, false);
    } else if (st.world === 'print' && st.plate_view !== prevPv) {
      await setPlateView(st.plate_view, false);
    }
    if (state.world === 'print' && printView.slice3d) {
      if (st.layer != null && sliceMeta) {
        const idx = sliceMeta.layers.indexOf(st.layer);
        if (idx >= 0 && (idx !== scrubbers.getActiveLayerIdx() || (st.seg_in_layer != null && st.seg_in_layer !== scrubbers.getActiveLayerProg()))) {
          await scrubbers.setActiveLayerIndex(idx, { sync: false, prog: st.seg_in_layer ?? undefined, avoidClipping: false });
        }
      } else if (st.seg_in_layer != null && st.seg_in_layer !== scrubbers.getActiveLayerProg()) {
        scrubbers.setLayerProgression(st.seg_in_layer);
      }
      if (st.color_mode && activeColorMode !== st.color_mode) {
        setSliceColorMode(st.color_mode, false);
      }
      if (typeof st.show_seams === 'boolean' && $('chk-3d-seams').checked !== st.show_seams) {
        setSeamsVisible(st.show_seams);
      }
      if (st.below_mode) {
        const normBelow = st.below_mode === 'single' ? 'single' : 'solid';
        if (BELOW_MODES[belowModeIdx]?.id !== normBelow) {
          setBelowLayerMode(normBelow, false);
        }
      }
      if (typeof st.gcode_open === 'boolean' && gcodeInspector.isOpen() !== st.gcode_open) {
        gcodeInspector.setOpen(st.gcode_open);
      }
      if (st.camera_3d?.pos && !st.focus?.seq) {
        printView.setCameraState(st.camera_3d);
      }
      if (st.selection?.finding_id && sliceMeta?.lint?.findings) {
        const f = sliceMeta.lint.findings.find((x) => x.id === st.selection.finding_id);
        if (f && printView.highlightedFinding?.id !== f.id) {
          printView.setHighlightedFinding(f);
          scrubbers.paintProgMinimap();
        }
      } else if (!st.selection?.finding_id && printView.highlightedFinding) {
        printView.setHighlightedFinding(null);
        scrubbers.paintProgMinimap();
      }
      renderFindingList();
    }
    if (asmMeta && state.world === 'assembly') {
      asmView.applyPalette(st.palette);
      asmView.setHiddenParts(st.hidden_parts);
      if (typeof st.explode === 'number') {
        $('explode-slider').value = String(Math.round(st.explode * 100));
        $('explode-val').textContent = `${Math.round(st.explode * 100)}%`;
        asmView.setExplode(st.explode);
      }
      if (st.camera_3d?.pos && !st.focus?.seq) asmView.setCameraState(st.camera_3d);
      if (st.selection?.part_id !== undefined) asmView.selectPart(st.selection.part_id);
      filamentStudio.renderColorGroups();
      filamentStudio.renderPartList();
      filamentStudio.renderSelectedPartControls();
    }
    if (st.focus?.seq && st.focus.seq !== lastAppliedFocusSeq) {
      await applyRemoteFocus(st.focus, st);
    }
    renderPins();
    updateWorldPip();
    if (st.note) toast(`Agent: ${st.note}`, 3200);
  } finally {
    suppressPushDepth = Math.max(0, suppressPushDepth - 1);
  }
}

async function handleCaptureRequest(req) {
  if (!state) return;
  const blob = await active3DView().capturePngBlob();
  if (!blob) return;
  await fetch(`/api/snapshot?id=${encodeURIComponent(req.id)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png', 'X-Capture-Id': req.id },
    body: blob,
  });
}

function connectSSE() {
  const dot = $('sync-dot');
  let offlineTimer = null;
  let curState = 'reconnecting';
  let es = null;
  let reconnectTimer = null;
  let reconnectDelayMs = 1000;
  let sseEventChain = Promise.resolve();

  const enqueueSseEvent = (fn) => {
    sseEventChain = sseEventChain
      .then(fn)
      .catch((err) => { console.warn('SSE event handler failed:', err); });
  };

  const setSyncState = (next) => {
    curState = next;
    if (!dot) return;
    dot.classList.remove('online', 'reconnecting', 'offline');
    dot.classList.add(next);
    if (next === 'online') {
      clearTimeout(offlineTimer);
      offlineTimer = null;
      dot.title = 'Connected';
    } else if (next === 'reconnecting') {
      dot.title = 'Reconnecting…';
      if (!offlineTimer) {
        offlineTimer = setTimeout(() => {
          offlineTimer = null;
          if (curState === 'reconnecting') setSyncState('offline');
        }, 6000);
      }
    } else {
      dot.title = 'Disconnected — retrying…';
    }
  };

  const scheduleReconnect = () => {
    if (reconnectTimer) return;
    const delay = reconnectDelayMs;
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, 15000);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      openStream();
    }, delay);
  };

  const openStream = () => {
    if (es) {
      try { es.close(); } catch (_) {}
      es = null;
    }
    setSyncState('reconnecting');
    const curEs = new EventSource('/api/events');
    es = curEs;
    curEs.onopen = () => {
      if (es !== curEs) return;
      reconnectDelayMs = 1000;
      setSyncState('online');
    };
    curEs.onerror = () => {
      if (es !== curEs) return;
      if (curState === 'online') setSyncState('reconnecting');
      if (curEs.readyState === EventSource.CLOSED) {
        try { curEs.close(); } catch (_) {}
        es = null;
        scheduleReconnect();
      }
    };
    const safeParseSse = (raw) => {
      try { return JSON.parse(raw); } catch (_) { return null; }
    };
    curEs.addEventListener('loaded', (e) => {
      if (es !== curEs) return;
      setSyncState('online');
      const payload = safeParseSse(e.data);
      if (payload) enqueueSseEvent(() => handleLoaded(payload));
    });
    curEs.addEventListener('state', (e) => {
      if (es !== curEs) return;
      setSyncState('online');
      const payload = safeParseSse(e.data);
      if (payload) enqueueSseEvent(() => applyRemoteState(payload));
    });
    curEs.addEventListener('capture_request', (e) => {
      if (es !== curEs) return;
      const payload = safeParseSse(e.data);
      if (payload) handleCaptureRequest(payload);
    });
    curEs.addEventListener('slice_progress', (e) => {
      if (es !== curEs) return;
      const payload = safeParseSse(e.data);
      if (payload) printUI?.onSliceProgressEvent(payload);
    });
    curEs.addEventListener('slice_queue', (e) => {
      if (es !== curEs) return;
      const sq = safeParseSse(e.data);
      if (!sq) return;
      const accepted = printUI ? printUI.onSliceQueueEvent(sq) !== false : true;
      if (!accepted) return;
      if (state) state.slice_queue = sq;
      platesUI?.renderPlatesDrawer();
    });
    curEs.addEventListener('lint_ready', async (e) => {
      if (es !== curEs) return;
      try {
        const info = JSON.parse(e.data || '{}');
        const targetPid = info.plate_id || state?.active_plate_id || '';
        const stRes = await fetch('/api/state');
        if (stRes.ok) {
          const fresh = await stRes.json();
          // Read-only staleness check: do NOT advance stateRevTracker here, since we only copy
          // projects/plates and must not drop a full SSE loaded/state event queued in sseQueue.
          const sameBoot = !fresh.server_boot_id || !stateRevTracker.bootId || fresh.server_boot_id === stateRevTracker.bootId;
          const isFresh = !sameBoot || typeof fresh.state_rev !== 'number' || fresh.state_rev >= stateRevTracker.rev;
          if (state && fresh.projects && isFresh) {
            state.projects = fresh.projects;
            state.plates = fresh.plates || state.plates;
            platesUI?.renderPlatesDrawer();
          }
        }
        if (info.plate_id && state?.active_plate_id && info.plate_id !== state.active_plate_id) return;
        const pq = targetPid ? `?plate_id=${encodeURIComponent(targetPid)}` : '';
        const r = await fetch(`/api/slice/meta${pq}`);
        if (r.ok) {
          const nextMeta = await r.json();
          if (targetPid && state?.active_plate_id && targetPid !== state.active_plate_id) return;
          sliceMeta = nextMeta;
          if (nextMeta.prime_tower !== undefined) {
            if (printMeta) printMeta.prime_tower = nextMeta.prime_tower;
            printView.setPrimeTower?.(nextMeta.prime_tower);
          }
          renderFindingList();
        }
        printUI?.onLintReady?.();
      } catch (_) {}
    });
    curEs.addEventListener('print_job', (e) => {
      if (es !== curEs) return;
      printUI?.onPrintJobEvent(JSON.parse(e.data));
    });
  };

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (!es || es.readyState === EventSource.CLOSED) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      reconnectDelayMs = 1000;
      openStream();
    } else if (es.readyState !== EventSource.OPEN) {
      setSyncState('reconnecting');
    }
  });

  openStream();
}

// --- UI Event Bindings ---

$('world-pip').onclick = () => switchWorld(state?.world === 'assembly' ? 'print' : 'assembly', true);
$('btn-mob-left').onclick = () => setMobDrawer(mobDrawer === 'left' ? null : 'left');
$('btn-mob-right').onclick = () => setMobDrawer(mobDrawer === 'right' ? null : 'right');
$('mob-scrim').onclick = () => setMobDrawer(null);

// Unified mobile Safari / iOS PWA touch-scroll isolation: prevent drags inside HUD drawers,
// overlays, scrims, and floating bars from leaking into the WebGL canvas or document scroll
// even when drawer content does not overflow, while preserving native scrolling when it does.
for (const id of [
  'left-panel',
  'right-panel',
  'gcode-panel',
  'print-drawer',
  'printer-dashboard',
  'print-history',
  'open-project-modal',
  'mob-scrim',
  'print-drawer-scrim',
  'printer-dashboard-scrim',
  'print-history-scrim',
  'open-project-scrim',
]) {
  installTouchScrollGuard($(id));
}
installTouchScrollGuard(document);
$('btn-undo').onclick = () => {
  if (state?.world === 'print') {
    platesUI?.doPlateUndo?.(pendingPlateEditPromise);
  } else {
    doUndo();
  }
};
$('btn-redo').onclick = () => {
  if (state?.world === 'print') {
    platesUI?.doPlateRedo?.(pendingPlateEditPromise);
  } else {
    doRedo();
  }
};
$('btn-save-retry')?.addEventListener('click', async () => {
  if (saveRetryInFlight) return;
  saveRetryInFlight = true;
  renderSaveStatusBar();
  try {
    const r = await fetch('/api/plates/flush', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plate_id: state?.save_status?.plate_id || state?.active_plate_id || null }),
    });
    const d = await r.json().catch(() => ({}));
    if (isFreshPartialState(d.state)) {
      if ('save_status' in d.state) {
        state = { ...(state || {}), save_status: d.state.save_status };
      }
      advanceContiguousStateRev(d.state);
    }
    if (!r.ok || d.ok === false) {
      toast(`Save still failing: ${d.error || `HTTP ${r.status}`}`, 3200);
    } else {
      toast('Saved', 1600);
    }
  } catch (err) {
    toast(`Retry failed: ${err.message}`, 3000);
  } finally {
    saveRetryInFlight = false;
    renderSaveStatusBar();
  }
});

// Top Bar Model/Sliced toggle + Floating 2D/3D Toggle + Color/Seams Menu + Vertical Layer Precision Scrubber
document.querySelectorAll('#top-plate-mode [data-pview]').forEach((btn) => {
  btn.onclick = () => {
    if (btn.disabled) return;
    setPlateView(btn.dataset.pview, true);
  };
});
$('btn-color-menu').onclick = (e) => {
  e.stopPropagation();
  const pop = $('color-menu-pop');
  const btn = $('btn-color-menu');
  const open = pop.classList.contains('hidden');
  pop.classList.toggle('hidden', !open);
  btn.classList.toggle('active', open);
  if (open) {
    const br = btn.getBoundingClientRect();
    const pw = pop.offsetWidth || 196;
    const cx = Math.max(pw * 0.5 + 8, Math.min(window.innerWidth - pw * 0.5 - 8, br.left + br.width * 0.5));
    pop.style.left = `${Math.round(cx)}px`;
    if (br.top > window.innerHeight * 0.5) {
      pop.style.top = 'auto';
      pop.style.bottom = `${Math.round(window.innerHeight - br.top + 8)}px`;
    } else {
      pop.style.bottom = 'auto';
      pop.style.top = `${Math.round(br.bottom + 8)}px`;
    }
  }
};
document.querySelectorAll('#color-menu-pop .cmenu-opt').forEach((btn) => {
  btn.onclick = () => {
    setSliceColorMode(btn.dataset.cm, true);
    closeColorMenu();
  };
});

scrubbers.bindEvents();
gcodeInspector.bindEvents();

$('chk-3d-seams').onchange = () => {
  setSeamsVisible($('chk-3d-seams').checked, true);
};

// Inline Pin Popover bindings (pins auto-save on drop & edit — no Save button needed!)
$('pin-pop-close').onclick = () => closePinPopover();
$('pin-pop-done').onclick = () => closePinPopover();
$('pin-pop-delete').onclick = deletePendingPin;
$('pin-title-input').addEventListener('input', schedulePendingPinEdit);
$('pin-note-input').addEventListener('input', schedulePendingPinEdit);
$('pin-title-input').addEventListener('blur', flushPendingPinEdit);
$('pin-note-input').addEventListener('blur', flushPendingPinEdit);
$('pin-title-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); $('pin-note-input').focus(); }
  else if (e.key === 'Escape') { e.preventDefault(); closePinPopover(); }
});
$('pin-note-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); closePinPopover(); }
  else if (e.key === 'Escape') { e.preventDefault(); closePinPopover(); }
});

// Native 3D Pin Drag & Spring-Drop (zero 2D SVG overlay hacks — single 3D pin from drag -> spring-drop -> saved pin!)
const hudPinBtn = $('btn-hud-pin');
const pinGhost = $('pin-drag-ghost');
const pinGhostLabel = $('pin-drag-label');
const pinCrosshair = $('pin-drop-crosshair');
let pinDrag = null;
let pinRayRaf = 0;

function hidePinDragVisuals() {
  hudPinBtn.classList.remove('dragging');
  pinGhost.classList.add('hidden');
  pinCrosshair?.classList.add('hidden');
  if (pinRayRaf) { cancelAnimationFrame(pinRayRaf); pinRayRaf = 0; }
}

hudPinBtn.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !state?.file) return;
  e.preventDefault();
  filamentStudio.closePopover();
  closePinPopover();
  const isTouch = e.pointerType === 'touch';
  pinDrag = { x0: e.clientX, y0: e.clientY, tx: e.clientX, ty: e.clientY, isTouch, offsetY: isTouch ? 78 : 0, lastHeadY: null, active: false };
  try { hudPinBtn.setPointerCapture(e.pointerId); } catch (_) {}
});
hudPinBtn.addEventListener('pointermove', (e) => {
  if (!pinDrag) return;
  if (!pinDrag.active) {
    if (Math.hypot(e.clientX - pinDrag.x0, e.clientY - pinDrag.y0) < 4) return;
    pinDrag.active = true;
    hudPinBtn.classList.add('dragging');
    pinGhost.classList.remove('hidden');
    if (pinDrag.isTouch && navigator.vibrate) navigator.vibrate(12);
  }
  const tx = e.clientX;
  const ty = Math.max(56, e.clientY - pinDrag.offsetY);
  pinDrag.tx = tx;
  pinDrag.ty = ty;
  const ghostY = Math.max(14, Math.min(ty - 96, (pinDrag.lastHeadY ?? ty) - 24));
  pinGhost.style.transform = `translate3d(${tx}px, ${ghostY}px, 0) translate(-50%, -100%)`;

  // 1x per animation frame fast AABB-culled raycast -> moves real shiny 3D pushpin smoothly (even over empty air!)
  if (!pinRayRaf) {
    pinRayRaf = requestAnimationFrame(() => {
      pinRayRaf = 0;
      if (!pinDrag || !pinDrag.active) return;
      const hit = active3DView().previewPinAtClient(pinDrag.tx, pinDrag.ty, true);
      const onModel = !!(hit && hit.overModel !== false);
      pinGhostLabel.textContent = onModel ? hit.title : 'Drop on model';
      if (hit?.headScreenY != null) {
        pinDrag.lastHeadY = hit.headScreenY;
        const gy = Math.max(14, Math.min(pinDrag.ty - 96, hit.headScreenY - 24));
        pinGhost.style.transform = `translate3d(${pinDrag.tx}px, ${gy}px, 0) translate(-50%, -100%)`;
      }
      if (pinCrosshair) pinCrosshair.classList.add('hidden');
    });
  }
});
hudPinBtn.addEventListener('pointerup', (e) => {
  if (!pinDrag) return;
  const { active: wasActive, offsetY } = pinDrag;
  pinDrag = null;
  try { hudPinBtn.releasePointerCapture(e.pointerId); } catch (_) {}
  hidePinDragVisuals();
  if (!wasActive) {
    toast(e.pointerType === 'touch'
      ? 'Drag this pin onto the model, or tap & hold anywhere on the model'
      : 'Drag this pin onto the model, or right-click anywhere on the model', 2800);
    return;
  }
  const tx = e.clientX;
  const ty = Math.max(56, e.clientY - offsetY);
  const view = active3DView();
  const hit = view.pickPinAtClient(tx, ty, { animateDrop: true });
  if (hit) {
    const pv = state?.world === 'print' ? (state?.plate_view === '3d_sliced' ? '3d_sliced' : '3d_model') : null;
    const curLay = pv === '3d_sliced' ? (scrubbers.getLayerList()[scrubbers.getActiveLayerIdx()]?.layer ?? null) : null;
    const curSeg = pv === '3d_sliced' ? (scrubbers.getActiveLayerProg() < scrubbers.getActiveLayerSegMax() ? scrubbers.getActiveLayerProg() : null) : null;
    dropAndCreatePin(view, {
      ...hit,
      mode: state?.world === 'print' ? 'print' : 'assembly',
      plate_view: pv,
      layer: pv === '3d_sliced' ? (hit.layer ?? curLay) : null,
      seg_in_layer: pv === '3d_sliced' ? (hit.seg_in_layer ?? curSeg) : null,
      camera: view.getCameraState(),
    });
  } else {
    asmView.clearPinPreview(); printView.clearPinPreview();
  }
});
hudPinBtn.addEventListener('pointercancel', () => {
  pinDrag = null;
  hidePinDragVisuals();
  asmView.clearPinPreview();
  printView.clearPinPreview();
});

// Unified File Upload helper (shared by Drag-and-Drop AND Mobile/Desktop File Picker!)
async function uploadModelFile(file) {
  if (!file) return;
  const isPrintWorld = state?.world === 'print';
  const looksSliced = file.name.toLowerCase().endsWith('.gcode.3mf');
  const headers = {
    'Content-Type': 'application/octet-stream',
    'X-Filename': encodeURIComponent(file.name),
  };
  if (isPrintWorld || looksSliced || file.name.toLowerCase().endsWith('.3mf')) {
    headers['X-World'] = 'print';
    if ((state?.plates?.length || 0) > 0) headers['X-Append-Plate'] = '1';
  }
  setMobDrawer(null);
  showLoading(`Uploading ${file.name}…`, 18, `${(file.size / 1048576).toFixed(1)} MB`);
  try {
    const r = await fetch('/api/upload', { method: 'POST', headers, body: file });
    const d = await r.json();
    if (!r.ok) {
      hideLoading();
      toast(`Load error: ${d.error}`, 3500);
    } else {
      toast(headers['X-Append-Plate'] ? `Added plate: ${file.name}` : `Opened ${file.name}`, 1800);
    }
  } catch (err) {
    hideLoading();
    toast(`Upload failed: ${err.message}`, 3500);
  }
}

const filePickerInput = $('file-picker-input');
let openProjectUI = null;
$('btn-empty-open')?.addEventListener('click', () => openProjectUI ? openProjectUI.open() : filePickerInput?.click());
$('btn-add-plate')?.addEventListener('click', () => openProjectUI ? openProjectUI.open() : filePickerInput?.click());
filePickerInput?.addEventListener('change', async () => {
  const f = filePickerInput.files?.[0];
  filePickerInput.value = '';
  if (f) await uploadModelFile(f);
});

// Full-Window Drag-and-Drop File Loader (.3mf, .gcode.3mf, .stl, .obj, .glb)
let dropDepth = 0;
const dropOverlay = $('drop-overlay');
const isFileDrag = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');

window.addEventListener('dragenter', (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  dropDepth += 1;
  dropOverlay.classList.remove('hidden');
});
window.addEventListener('dragover', (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
});
window.addEventListener('dragleave', (e) => {
  if (!isFileDrag(e)) return;
  dropDepth = Math.max(0, dropDepth - 1);
  if (dropDepth === 0) dropOverlay.classList.add('hidden');
});
window.addEventListener('drop', async (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  dropDepth = 0;
  dropOverlay.classList.add('hidden');
  const file = e.dataTransfer?.files?.[0];
  if (file) await uploadModelFile(file);
});

$('explode-slider').oninput = () => {
  const frac = (+$('explode-slider').value) / 100;
  $('explode-val').textContent = `${$('explode-slider').value}%`;
  asmView.setExplode(frac);
  pushStateDebounced({ explode: frac });
};

// Interactive 3D ViewCube (faces + 8 corners; single-click rotates, double-click fits, drag orbits)
asmView.viewCubeEl = $('viewcube');
let vcDrag = null;
let vcLastClick = { t: 0, dir: '' };
const vcScene = $('viewcube-scene');

// Highlight all 3 corner patches sharing the same 3D corner direction on hover
vcScene.addEventListener('mouseover', (e) => {
  const c = e.target.closest('.vc-c');
  document.querySelectorAll('#viewcube .vc-hot').forEach((el) => el.classList.remove('vc-hot'));
  if (c && c.dataset.dir) {
    document.querySelectorAll(`#viewcube .vc-c[data-dir="${c.dataset.dir}"]`).forEach((el) => el.classList.add('vc-hot'));
  }
});
vcScene.addEventListener('mouseleave', () => {
  document.querySelectorAll('#viewcube .vc-hot').forEach((el) => el.classList.remove('vc-hot'));
});

vcScene.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  const hitEl = e.target.closest('.vc-c') || e.target.closest('.vc-face');
  vcDrag = { x: e.clientX, y: e.clientY, moved: false, dirStr: hitEl?.dataset.dir || null };
  vcScene.setPointerCapture(e.pointerId);
});
vcScene.addEventListener('pointermove', (e) => {
  if (!vcDrag) return;
  const dx = e.clientX - vcDrag.x, dy = e.clientY - vcDrag.y;
  if (!vcDrag.moved && Math.hypot(dx, dy) < 3) return;
  vcDrag.moved = true;
  vcDrag.x = e.clientX; vcDrag.y = e.clientY;
  active3DView().orbitByDelta(dx * 2.2, dy * 2.2);
});
vcScene.addEventListener('pointerup', (e) => {
  if (!vcDrag) return;
  const { moved, dirStr } = vcDrag;
  vcDrag = null;
  active3DView()._hidePivotDot();
  try { vcScene.releasePointerCapture(e.pointerId); } catch (_) {}
  if (!moved && dirStr) {
    const now = performance.now();
    const isDbl = (now - vcLastClick.t) < 340 && vcLastClick.dir === dirStr;
    vcLastClick = { t: isDbl ? 0 : now, dir: dirStr };
    const dir = dirStr.split(',').map(Number);
    active3DView().snapView(dir, isDbl, true);
  }
});

const BACKDROP_CYCLE = [
  { id: 'studio', icon: '◐', label: 'Studio Neutral', hex: '#343a46' },
  { id: 'light',  icon: '☀', label: 'Light Desk',     hex: '#d8dde6' },
  { id: 'dark',   icon: '☾', label: 'Dark',           hex: '#161920' },
];
let backdropIdx = 0;
function syncRootBackdropColor(b) {
  document.documentElement.style.backgroundColor = b.hex;
  document.body.style.backgroundColor = b.hex;
  document.body.classList.toggle('backdrop-light', b.id === 'light');
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', b.hex);
}
syncRootBackdropColor(BACKDROP_CYCLE[0]);
$('btn-hud-backdrop').onclick = () => {
  backdropIdx = (backdropIdx + 1) % BACKDROP_CYCLE.length;
  const b = BACKDROP_CYCLE[backdropIdx];
  asmView.setBackdrop(b.id);
  printView.setBackdrop(b.id);
  syncRootBackdropColor(b);
  $('btn-hud-backdrop').textContent = b.icon;
  $('btn-hud-backdrop').title = `Backdrop: ${b.label} (click to cycle)`;
  toast(`Backdrop: ${b.label}`, 1200);
};

filamentStudio.bindEvents();

// Capture-phase outside-tap dismissal for popovers (works identically on iOS touch & desktop mouse,
// and swallows the dismiss tap on the 3D canvas so tapping outside a dropdown never toggles the HUD!)
document.addEventListener('pointerdown', (e) => {
  const onCanvas = Boolean(e.target?.closest?.('#stage, canvas'));
  const cmPop = $('color-menu-pop');
  if (cmPop && !cmPop.classList.contains('hidden') && !cmPop.contains(e.target) && !e.target.closest('#btn-color-menu')) {
    closeColorMenu();
    if (onCanvas) {
      e.stopPropagation();
      e.preventDefault();
    }
    return;
  }
  const pop = $('fil-popover');
  if (pop && !pop.classList.contains('hidden')
      && !pop.contains(e.target)
      && !e.target.closest('.fil-group-swatch')
      && !e.target.closest('.part-swatch-btn')
      && !e.target.closest('#btn-sel-filament')
      && !e.target.closest('#btn-chip-swatch')
      && !e.target.closest('#btn-chip-filament')) {
    filamentStudio.closePopover();
    if (onCanvas) {
      e.stopPropagation();
      e.preventDefault();
    }
    return;
  }
  const pp = $('pin-popover');
  if (pp && !pp.classList.contains('hidden') && !pp.contains(e.target) && !e.target.closest('.pin-row')) {
    const overPin = active3DView()._hitPinAtClient(e.clientX, e.clientY, (e.pointerType === 'touch' || isMobileViewport()) ? 30 : 24);
    if (!overPin) closePinPopover();
  }
}, true);

window.addEventListener('keydown', async (e) => {
  if (e.key === 'Escape') {
    const cmPop = $('color-menu-pop');
    if (cmPop && !cmPop.classList.contains('hidden')) { closeColorMenu(); return; }
    if (openProjectUI?.isOpen()) { openProjectUI.close(); return; }
    if (printUI?.isDrawerOpen()) { printUI.closeDrawer(); return; }
    if (platesUI?.isDupDockOpen()) { platesUI.closeDupDock(true); return; }
    if (platesUI?.isScaleDockOpen()) { platesUI.closeScaleDock(true, { revert: true }); return; }
    platesUI?.closeContextMenu();
    if (pendingPin) { closePinPopover(); return; }
    if (filamentStudio.isPopoverOpen()) { filamentStudio.closePopover(); return; }
    if (state?.world === 'print' && printView.highlightedFinding) {
      clearFindingHighlight(true);
      return;
    }
    if (state?.world === 'print' && printView.selectedIds.size > 0) {
      printView.selectParts([]);
      renderContextChip();
      return;
    }
    if (state?.world === 'assembly' && asmView.selectedIds.size > 0) {
      asmView.selectParts([]);
      filamentStudio.renderColorGroups();
      filamentStudio.renderPartList();
      filamentStudio.renderSelectedPartControls();
      pushState({ selection: { part_id: null } });
    }
    return;
  }
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') return;
  if (e.key === 'Tab' && !e.metaKey && !e.ctrlKey && !e.altKey) {
    e.preventDefault();
    toggleHud();
    return;
  }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    if (state?.world === 'print') {
      if (e.shiftKey) await platesUI?.doPlateRedo();
      else await platesUI?.doPlateUndo();
    } else {
      if (e.shiftKey) doRedo(); else doUndo();
    }
    return;
  }
  if (state?.mode === 'assembly' && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
    e.preventDefault();
    asmView.selectParts(filamentStudio.partsInActiveCategory().map((p) => p.id));
    filamentStudio.renderColorGroups();
    filamentStudio.renderPartList();
    filamentStudio.renderSelectedPartControls();
    pushState({ selection: { part_id: asmView.selectedPartId } });
    return;
  }
  if (state?.mode === 'assembly' && e.key.toLowerCase() === 'h' && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    if (e.shiftKey || e.altKey) {
      // Shift+H / Option+H: unhide all parts
      state.hidden_parts = [];
      asmView.setHiddenParts([]);
      filamentStudio.renderPartList();
      filamentStudio.renderSelectedPartControls();
      pushState({ hidden_parts: [] });
      toast('All parts visible', 1200);
    } else if (asmView.selectedIds.size > 0) {
      // H: toggle hide/show on currently selected parts (keeping them selected so it's 1-tap/key reversible!)
      const hidden = new Set(state.hidden_parts || []);
      const ids = [...asmView.selectedIds];
      const allHidden = ids.every((id) => hidden.has(id));
      for (const id of ids) {
        if (allHidden) hidden.delete(id); else hidden.add(id);
      }
      state.hidden_parts = [...hidden];
      asmView.setHiddenParts(state.hidden_parts);
      filamentStudio.renderPartList();
      filamentStudio.renderSelectedPartControls();
      pushState({ hidden_parts: state.hidden_parts });
    }
    return;
  }
  if (e.key === 'f' || e.key === 'F') {
    e.preventDefault();
    active3DView().frameSelection(true);
    return;
  }
  if (state?.world === 'print' && printView.slice3d && printMeta && (e.key === 'v' || e.key === 'V') && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    setPlateView(state.plate_view === '3d_model' ? '3d_sliced' : '3d_model', true);
    return;
  }
  if (state?.world === 'print' && sliceMeta && (e.key === 'g' || e.key === 'G') && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    gcodeInspector.setOpen(!gcodeInspector.isOpen());
    return;
  }
  if (state?.world === 'print' && printView.slice3d && state.plate_view !== '3d_model'
      && (e.key === 'l' || e.key === 'L') && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    const next = BELOW_MODES[(belowModeIdx + 1) % BELOW_MODES.length];
    setBelowLayerMode(next.id, true, true);
    return;
  }
  if (state?.world === 'print' && sliceMeta && state.plate_view !== '3d_model') {
    if (e.key === '[' || e.key === ']' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const delta = (e.key === ']' || e.key === 'ArrowUp') ? 1 : -1;
      await scrubbers.setActiveLayerIndex(scrubbers.getActiveLayerIdx() + delta);
      return;
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      scrubbers.setLayerProgression(scrubbers.getActiveLayerProg() + (e.key === 'ArrowRight' ? step : -step), { trackNozzle: 'soft' });
      return;
    }
  }
});

const SAFARI_TOP_BLEED = 68;
let safariScrollLockTimer = null;

function syncViewportHeight() {
  const root = document.documentElement;
  const isStandalone = window.navigator.standalone === true
    || window.matchMedia('(display-mode: standalone)').matches
    || window.matchMedia('(display-mode: fullscreen)').matches;
  root.classList.toggle('pwa-standalone', isStandalone);

  const isTouchPhone = window.innerWidth <= 900
    || (window.matchMedia('(pointer: coarse)').matches && Math.min(window.innerWidth, window.innerHeight) <= 520);

  if (!isTouchPhone) {
    root.style.removeProperty('--app-h');
    root.style.removeProperty('--canvas-h');
    root.style.removeProperty('--safari-top-bleed');
  } else {
    const isLand = window.innerWidth > window.innerHeight;
    const physH = isLand
      ? Math.min(window.screen.width, window.screen.height)
      : Math.max(window.screen.width, window.screen.height);

    // Clear inline overrides first so we measure what CSS (100dvh / 100lvh) naturally gives
    root.style.removeProperty('--app-h');
    root.style.removeProperty('--canvas-h');

    if (isStandalone) {
      root.style.removeProperty('--safari-top-bleed');
      // Bypass iOS WebKit standalone chin-gap bug (where 100% / 100dvh / 100lvh stop safe-area-top px short!)
      const layH = $('layout')?.getBoundingClientRect().height || window.innerHeight;
      if (physH > 200 && physH > layH + 1 && (physH - layH) <= 180) {
        root.style.setProperty('--app-h', `${physH}px`);
        root.style.setProperty('--canvas-h', `${physH}px`);
      }
    } else {
      // Mobile Safari: span full physical screen height (top behind Dynamic Island in portrait + bottom behind Liquid Glass!)
      const topBleed = isLand ? 0 : SAFARI_TOP_BLEED;
      root.style.setProperty('--safari-top-bleed', `${topBleed}px`);
      const targetH = physH > 200 ? physH : window.innerHeight + topBleed;
      root.style.setProperty('--canvas-h', `${targetH}px`);
      if (Math.abs(window.scrollY - topBleed) > 2) {
        window.scrollTo(0, topBleed);
      }
    }
  }
  asmView.resize();
  printView.resize();
  if (state?.world === 'print' && printView.slice3d) scrubbers.paintProgMinimap();
}

window.addEventListener('scroll', () => {
  if (document.documentElement.classList.contains('pwa-standalone')) return;
  if (window.innerWidth > 900) return;
  const topBleed = window.innerWidth > window.innerHeight ? 0 : SAFARI_TOP_BLEED;
  if (Math.abs(window.scrollY - topBleed) <= 2) return;
  clearTimeout(safariScrollLockTimer);
  safariScrollLockTimer = setTimeout(() => {
    if (!document.documentElement.classList.contains('pwa-standalone') && window.innerWidth <= 900) {
      const tb = window.innerWidth > window.innerHeight ? 0 : SAFARI_TOP_BLEED;
      window.scrollTo(0, tb);
    }
  }, 120);
}, { passive: true });

window.addEventListener('resize', () => {
  filamentStudio.closePopover();
  closePinPopover();
  syncViewportHeight();
});
window.addEventListener('orientationchange', () => setTimeout(syncViewportHeight, 120));
if (window.visualViewport) window.visualViewport.addEventListener('resize', syncViewportHeight);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) setTimeout(syncViewportHeight, 80);
});
syncViewportHeight();
setTimeout(syncViewportHeight, 160);
setTimeout(syncViewportHeight, 520);

// Open Project Modal (Recent, Host Computer Browser + Favorites, This Device Upload)
openProjectUI = createOpenProjectUI({
  $,
  toast,
  triggerDeviceFilePicker: () => filePickerInput?.click(),
  onProjectOpened: async (st) => {
    if (isMobileViewport()) setMobDrawer(null);
    loadedPlateKey = null;
    lastHandledLoadedVersion = -1;
    await handleLoaded(st, { silent: false });
  },
});

// Instantiate Phase 1 Plates & Unified Print Controllers
platesUI = createPlatesUI({
  $,
  getState: () => state,
  getPrintMeta: () => printMeta,
  printView,
  toast,
  openFilePicker: () => openProjectUI ? openProjectUI.open() : $('file-picker-input')?.click(),
  renderContextChip,
  onClickPin: (pin) => activatePinFromSidebar(pin),
  onDblClickPin: (pin) => zoomIntoPin(pin),
  onDeletePin: async (pin) => {
    if (pendingPin?.id === pin.id) closePinPopover({ skipFlush: true });
    await fetch(`/api/pins/${encodeURIComponent(pin.id)}`, { method: 'DELETE' });
  },
  onClickLintFinding: (f) => activateLintFindingFromSidebar(f),
  getActivePinId: () => pendingPin?.id || null,
  onStateUpdated: async (st, opts) => {
    if (opts?.forceReload) {
      loadedPlateKey = null;
      lastHandledLoadedVersion = -1;
    }
    const out = await handleLoaded(st, { silent: Boolean(opts?.silent), nonBlocking: Boolean(opts?.nonBlocking) });
    const samePlate = !st?.active_plate_id || state?.active_plate_id === st.active_plate_id;
    if (Array.isArray(opts?.violations) && samePlate && isFreshPartialState(st)) {
      platesUI?.syncViolations?.(opts.violations);
    }
    return out;
  },
  onRequestSlice: () => printUI?.triggerSpeculativeSlice(),
  onCloseDrawer: () => { if (isMobileViewport()) setMobDrawer(null); },
  onBeforePlateSwitch: (pid, label) => beginPlateSwitchTransition(pid, { label }),
  onPlateSwitchFailed: () => abortPlateSwitchTransition(),
  onBeforePlateEdit: (p) => trackPlateEdit(p),
  onTransformsIdle: () => flushDeferredSyncMeta(),
  onUpdateUndoRedoBtns: () => updateUndoRedoBtns(),
  onDropPinFromMenu: (pid, menuX, menuY) => {
    const pv = state?.plate_view === '3d_sliced' ? '3d_sliced' : '3d_model';
    const curLay = pv === '3d_sliced' ? (scrubbers.getLayerList()[scrubbers.getActiveLayerIdx()]?.layer ?? null) : null;
    const curSeg = pv === '3d_sliced' ? (scrubbers.getActiveLayerProg() < scrubbers.getActiveLayerSegMax() ? scrubbers.getActiveLayerProg() : null) : null;
    let picked = (menuX > 0 && menuY > 0) ? printView.pickPinAtClient(menuX, menuY, { animateDrop: true }) : null;
    if (!picked) {
      picked = printView.pickPinOnPart(pid, { animateDrop: true });
    }
    if (picked) {
      dropAndCreatePin(printView, {
        ...picked,
        mode: 'print',
        plate_id: state?.active_plate_id || null,
        plate_view: pv,
        layer: pv === '3d_sliced' ? (picked.layer ?? curLay) : null,
        seg_in_layer: pv === '3d_sliced' ? (picked.seg_in_layer ?? curSeg) : null,
        camera: printView.getCameraState(),
      });
      return;
    }
    const p = (printMeta?.parts || []).find((x) => x.id === pid);
    if (!p || !p.bbox) return;
    const ox = printView.originOffset?.cx ?? 128.0;
    const oy = printView.originOffset?.cy ?? 128.0;
    const cx = (p.bbox[0] + p.bbox[3]) * 0.5 - ox;
    const cy = (p.bbox[1] + p.bbox[4]) * 0.5 - oy;
    const cz = p.bbox[5];
    const draft = {
      mode: 'print',
      plate_id: state?.active_plate_id || null,
      plate_view: pv,
      layer: curLay,
      seg_in_layer: curSeg,
      x: Math.round(cx * 10) / 10,
      y: Math.round(cy * 10) / 10,
      z: Math.round(cz * 10) / 10,
      nx: 0, ny: 0, nz: 1,
      camera: printView.getCameraState(),
      part_id: p.id,
      part_name: p.name,
      title: p.name,
    };
    const anchor = printView.showPreviewPin(draft, { animateDrop: true });
    dropAndCreatePin(printView, {
      ...draft,
      screenX: anchor?.screenX,
      screenY: anchor?.screenY,
    });
  },
});

const historyUI = createHistoryUI({
  $,
  toast,
  onOpenDashboard: (prId) => dashboardUI.open(prId),
});
window.__bamHistory = historyUI;

const dashboardUI = createDashboardUI({
  $,
  toast,
  onOpenPrintDrawer: () => printUI?.openDrawer({ speculative: true }),
  onOpenHistory: (opts) => historyUI.open(opts),
  onStatusChange: () => { refreshSidebarPrinters(); },
  onClose: () => {
    refreshSidebarPrinters();
    if (printUI?.isDrawerOpen()) printUI.refreshContext?.().catch(() => {});
  },
});
window.__bamDashboard = dashboardUI;

function sidebarPrinterStatusMeta(p) {
  if (!p.connected) return { cls: 'off', label: p.plug_state === 'OFF' ? 'Off' : 'Offline' };
  const ps = String(p.state || '').toUpperCase();
  if (ps === 'RUNNING') return { cls: 'printing', label: `Printing${p.progress != null ? ` ${Math.round(p.progress)}%` : ''}` };
  if (ps === 'PREPARE' || ps === 'SLICING') return { cls: 'printing', label: p.stage_label || 'Preparing' };
  if (ps === 'PAUSE' || ps === 'PAUSED') return { cls: 'paused', label: 'Paused' };
  if (ps === 'FAILED') return { cls: 'error', label: 'Failed' };
  if (ps === 'FINISH') return { cls: 'done', label: 'Finished' };
  if (p.drying) return { cls: 'drying', label: 'AMS Drying' };
  return { cls: 'idle', label: 'Ready' };
}

async function refreshSidebarPrinters() {
  try {
    const data = await apiGet('/api/printers/overview');
    const listEl = $('sb-printers-list');
    if (listEl) {
      const prs = data.printers || [];
      listEl.innerHTML = prs.map((p) => {
        const sm = sidebarPrinterStatusMeta(p);
        const safeName = escHtml(p.name || p.id);
        const safeLbl = escHtml(sm.label);
        const safeCls = safeClassToken(sm.cls);
        return `<button class="sb-printer-row" data-sb-printer="${encodeURIComponent(p.id)}">`
          + `<span class="sb-pr-left"><span class="db-status-dot ${safeCls}"></span><span class="sb-pr-name">${safeName}</span></span>`
          + `<span class="sb-pr-right"><span class="sb-pr-state ${safeCls}">${safeLbl}</span><span class="sb-chev">›</span></span>`
          + `</button>`;
      }).join('');
      listEl.querySelectorAll('[data-sb-printer]').forEach((b) => {
        b.onclick = () => {
          const pid = decodeURIComponent(b.dataset.sbPrinter);
          setMobDrawer(null);
          dashboardUI.open(pid);
        };
      });
    }
    const hb = $('sb-history-badge');
    if (hb) hb.textContent = String(data.history_count || 0);
  } catch (_) {}
}
$('btn-open-history')?.addEventListener('click', () => {
  setMobDrawer(null);
  historyUI.open();
});
$('btn-mob-left')?.addEventListener('click', () => {
  if (mobDrawer === 'left') refreshSidebarPrinters();
});
refreshSidebarPrinters();
setInterval(() => {
  if (!document.hidden) refreshSidebarPrinters();
}, 20000);

printUI = createPrintUI({
  $,
  progMgr: loadProgMgr,
  canvasProgress,
  getState: () => state,
  isPlateLoading: () => Boolean(plateSwitchPending || !loadedPlateKey || (inFlightPrintLoad && !inFlightPrintLoad.samePlate)),
  toast,
  onOpenDashboard: (prId) => dashboardUI.open(prId),
  onStateUpdated: async (st, opts) => {
    if (opts?.forceReload) {
      loadedPlateKey = null;
      lastHandledLoadedVersion = -1;
    }
    const out = await handleLoaded(st, { silent: Boolean(opts?.silent), nonBlocking: Boolean(opts?.nonBlocking) });
    const samePlate = !st?.active_plate_id || state?.active_plate_id === st.active_plate_id;
    if (Array.isArray(opts?.violations) && samePlate && isFreshPartialState(st)) {
      platesUI?.syncViolations?.(opts.violations);
    }
    return out;
  },
  onShowViolation3D: async (err) => {
    if (state?.plate_view !== '3d_model') await setPlateView('3d_model', false);
    platesUI?.showViolationOn3D(err);
  },
  onShowLintFinding: async (finding) => {
    await focusLintFinding(finding, { sync: true });
  },
  onSplitByColor: async () => {
    await platesUI?.runConsolidate({ split_by_color: true, split_by_material: true });
  },
  onSelectPlate: (pid) => platesUI?.selectPlateById(pid),
  onSwitchToSliced: async () => {
    if (state?.world === 'print' && printView.slice3d) await setPlateView('3d_sliced', true);
  },
  onSwitchToModel: async () => {
    if (state?.world === 'print') await setPlateView('3d_model', true);
  },
  onOpenPlateEditRefresh: async ({ silent = false } = {}) => {
    try {
      const r = await fetch('/api/state');
      if (r.ok) {
        let st = await r.json();
        const wasWaitingSliced = Boolean(state?.plate_view === '3d_sliced' && !printView.slice3d);
        if (wasWaitingSliced && st.has_slice) {
          st = { ...st, plate_view: '3d_sliced' };
        }
        // If SSE 'loaded' already started loading this exact plateKey, await it cleanly instead of double-loading!
        const pk = buildPlateKey(st);
        if (inFlightPrintLoad && pk && inFlightPrintLoad.key.startsWith(`${pk}|`)) {
          await inFlightPrintLoad.promise;
        } else {
          await handleLoaded(st, { silent: Boolean(silent || printUI.isDrawerOpen() || wasWaitingSliced) });
        }
        if (st.has_slice && st.active_plate_id === state?.active_plate_id && st.world === 'print' && !printUI.isDrawerOpen() && (state?.plate_view !== '3d_sliced' || !printView.slice3d)) {
          await setPlateView('3d_sliced', false);
        }
      }
    } catch (_) {}
  },
});

// Boot
initTelemetry();
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}
filamentStudio.loadFilaments();
connectSSE();
