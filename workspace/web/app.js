// Shared Workspace Controller — coordinates SSE two-way sync, Slice Explorer,
// Filament-first Assembly Color Studio (unified Swatch Picker popover for parts & groups),
// Shared Filament Catalog, My Spools, Live AMS, and Shared Pins.

import { AssemblyView } from './assembly_view.js';
import { createPlatesUI } from './plates_ui.js';
import { createPrintUI } from './print_ui.js';
import { createDashboardUI } from './dashboard_ui.js';
import { createHistoryUI } from './history_ui.js';
import { createOpenProjectUI } from './open_project_ui.js';
import { createProgressBarManager } from './progress_bar.js';
import { initTelemetry, setTelemetryBreadcrumb } from './telemetry.js';

const $ = (id) => document.getElementById(id);

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeCssColor(val, fallback = '#888888') {
  const s = String(val ?? '').trim();
  if (/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(s)) return s;
  if (/^linear-gradient\(135deg,\s*#[0-9a-fA-F]{3,8},\s*#[0-9a-fA-F]{3,8}\)$/.test(s)) return s;
  return fallback;
}

function safeClassToken(val) {
  return String(val ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
}

let state = null;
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
let worldThumbs = { assembly: null, print: null };
let activeLayerIdx = 0;
let activeMinLayerIdx = 0;
let activeLayerSegMax = 0;
let activeLayerProg = 0;
let rawLayerCache = new Map(); // `${sliceKey}|${layerNum}` -> ArrayBuffer (LRU capped at 48)
let rawLayerCacheKey = '';
let rawLayerFetchTimer = null;
let rawLayerFetchSeq = 0;
let regionPatchTimer = null;
let regionPatchSeq = 0;
let regionPatchAbort = null;
let gcodeOpen = false;
let gcodeMode = 'plain'; // 'plain' (Collapsible English chapters) | 'raw' (exact G-code lines)
let gcodeMovesOnly = false;
let gcodeCache = new Map(); // `${plateKey}|${layerNum}` -> payload
let gcodeCurrentData = null;
let gcodeChapters = [];
let gcodeExpandedChapters = new Set();
let gcodeAutoOpenedChapterId = null;
let gcodeActiveRowEl = null;
let activeGcodeLineLn = null;
let gcodeGlossDismissed = false;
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
let filData = { ams: [], my_spools: [], catalog: { records: [], brands: [], materials: [], finish_presets: {} } };
let pendingPin = null;
let pinEditTimer = null;
let pinDirty = false;
let movingPinReopen = null;
let partCategory = 'printed'; // 'printed' | 'hardware'
let expandedFamilies = new Set();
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

// Persistent IndexedDB binary cache with LRU byte-budget eviction (auto-invalidated by content signature!)
// Falls back cleanly to network-only if IndexedDB is unavailable (e.g. strict private mode).
const CACHE_SCHEMA_VER = 'v11';
const blobCache = (() => {
  let dbPromise = null;
  const open = () => {
    if (dbPromise) return dbPromise;
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open('bam_workspace_blobs', 2);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs');
          if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch (_) {
        resolve(null);
      }
    });
    return dbPromise;
  };
  const byteSizeOf = (val) => {
    if (!val) return 0;
    if (typeof val.byteLength === 'number') return val.byteLength;
    try { return JSON.stringify(val).length * 2; } catch (_) { return 4096; }
  };
  const enforceLruBudget = async (db, keepKey) => {
    const isMob = typeof window !== 'undefined' && window.innerWidth <= 900;
    const maxTotalBytes = isMob ? (220 * 1024 * 1024) : (520 * 1024 * 1024);
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(['blobs', 'meta'], 'readwrite');
        const bStore = tx.objectStore('blobs');
        const mStore = tx.objectStore('meta');
        const entries = [];
        const curReq = mStore.openCursor();
        curReq.onsuccess = () => {
          const cur = curReq.result;
          if (cur) {
            const v = cur.value || {};
            entries.push({ key: cur.key, bytes: v.bytes || 0, ts: v.ts || 0 });
            cur.continue();
          } else {
            let total = entries.reduce((acc, e) => acc + e.bytes, 0);
            if (total > maxTotalBytes) {
              entries.sort((a, b) => a.ts - b.ts);
              for (const e of entries) {
                if (total <= maxTotalBytes) break;
                if (e.key === keepKey) continue;
                bStore.delete(e.key);
                mStore.delete(e.key);
                total -= e.bytes;
              }
            }
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch (_) { resolve(); }
    });
  };
  return {
    async get(key) {
      if (!key) return null;
      const db = await open();
      if (!db) return null;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction('blobs', 'readonly');
          const req = tx.objectStore('blobs').get(key);
          req.onsuccess = () => {
            const val = req.result ?? null;
            if (val != null) {
              try {
                const mtx = db.transaction('meta', 'readwrite');
                mtx.objectStore('meta').put({ bytes: byteSizeOf(val), ts: Date.now() }, key);
              } catch (_) {}
            }
            resolve(val);
          };
          req.onerror = () => resolve(null);
        } catch (_) { resolve(null); }
      });
    },
    async set(key, val) {
      if (!key || val == null) return;
      const db = await open();
      if (!db) return;
      const bytes = byteSizeOf(val);
      await new Promise((resolve) => {
        try {
          const tx = db.transaction(['blobs', 'meta'], 'readwrite');
          tx.objectStore('blobs').put(val, key);
          tx.objectStore('meta').put({ bytes, ts: Date.now() }, key);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch (_) { resolve(); }
      });
      enforceLruBudget(db, key);
    },
    async prune(keepTokens = []) {
      const db = await open();
      if (!db) return;
      const tokens = keepTokens.filter(Boolean);
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(['blobs', 'meta'], 'readwrite');
          const store = tx.objectStore('blobs');
          const mStore = tx.objectStore('meta');
          const req = store.getAllKeys();
          req.onsuccess = () => {
            const keys = req.result || [];
            // Purge old schema versions immediately so upgraded caches don't waste phone storage!
            for (const k of keys) {
              const ks = String(k);
              if (!ks.includes(`:${CACHE_SCHEMA_VER}:`)) {
                store.delete(k);
                mStore.delete(k);
              }
            }
            if (keys.length > 220) {
              for (const k of keys) {
                const ks = String(k);
                if (!tokens.some((tok) => ks.includes(tok))) {
                  store.delete(k);
                  mStore.delete(k);
                }
              }
            }
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch (_) { resolve(); }
      });
    },
  };
})();

function buildPlateKey(st, forceHasSlice = null) {
  if (!st?.has_print_world) return null;
  const hasSlice = forceHasSlice != null ? (forceHasSlice ? 1 : 0) : (st.has_slice ? 1 : 0);
  return `${st.active_plate_id || ''}|${st.plate || 1}|${st.print_file || ''}|${st.print_sig || ''}|${hasSlice}|${st.slice_cache_key || ''}|${st.slice_version || 0}`;
}

function withVersionParam(url, ver) {
  if (!ver) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}v=${encodeURIComponent(`${CACHE_SCHEMA_VER}_${ver}`)}`;
}

async function cachedJson(cacheKey, url, ver = '', signal = null) {
  if (cacheKey) {
    const hit = await blobCache.get(cacheKey);
    if (hit) return hit;
  }
  if (signal?.aborted) return null;
  try {
    const r = await fetch(withVersionParam(url, ver), signal ? { signal } : undefined);
    if (!r.ok) return null;
    const data = await r.json();
    if (cacheKey && !signal?.aborted) blobCache.set(cacheKey, data);
    return data;
  } catch (_) {
    return null;
  }
}

async function cachedBuffer(cacheKey, url, ver = '', signal = null) {
  if (cacheKey) {
    const hit = await blobCache.get(cacheKey);
    if (hit && hit.byteLength > 0) return hit;
  }
  const fetchUrl = withVersionParam(url, ver);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (signal?.aborted) return null;
    try {
      const r = await fetch(fetchUrl, signal ? { signal } : undefined);
      if (r.ok) {
        const ab = await r.arrayBuffer();
        const maxCacheBytes = window.innerWidth <= 900 ? (96 * 1024 * 1024) : (192 * 1024 * 1024);
        if (cacheKey && !signal?.aborted && ab.byteLength > 0 && ab.byteLength <= maxCacheBytes) {
          blobCache.set(cacheKey, ab);
        }
        return ab;
      }
    } catch (_) {
      if (signal?.aborted) return null;
    }
    await new Promise((res) => setTimeout(res, 120 * (attempt + 1)));
  }
  return null;
}

function loadCachedThumb(kind, sig) {
  if (!sig) return null;
  try {
    const raw = localStorage.getItem(`bam_thumb_${kind}`);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    return (obj && obj.sig === sig && obj.url) ? obj.url : null;
  } catch (_) {
    return null;
  }
}

function saveCachedThumb(kind, sig, url) {
  if (!sig || !url) return;
  try {
    localStorage.setItem(`bam_thumb_${kind}`, JSON.stringify({ sig, url }));
  } catch (_) {}
}

// Adaptive precision scrub gears capped by the track's real pixels-per-step ratio!
// Never creates a gear slower than `finePxPerStep`, and disables zoom gears completely when 1:1 is already fine enough.
function resolveScrubGear(maxSteps, trackPx, pullPx, { fineLabel = '1-Step', finePxPerStep = 10 } = {}) {
  const safeTrack = Math.max(1, trackPx);
  const safeSteps = Math.max(1, maxSteps);
  const basePxPerStep = safeTrack / safeSteps;
  const ratio = finePxPerStep / basePxPerStep;

  if (ratio <= 1.35) {
    return { isFine: false, label: '', stepsPerPx: safeSteps / safeTrack };
  }

  const gears = [{ label: 'Hi-Speed', pxPerStep: basePxPerStep }];
  if (ratio <= 3.5) {
    gears.push({ label: fineLabel, pxPerStep: finePxPerStep });
  } else if (ratio <= 12) {
    gears.push({ label: 'Half-Speed', pxPerStep: Math.sqrt(basePxPerStep * finePxPerStep) });
    gears.push({ label: fineLabel, pxPerStep: finePxPerStep });
  } else {
    gears.push({ label: 'Half-Speed', pxPerStep: basePxPerStep * Math.pow(ratio, 1 / 3) });
    gears.push({ label: 'Fine Scrubbing', pxPerStep: basePxPerStep * Math.pow(ratio, 2 / 3) });
    gears.push({ label: fineLabel, pxPerStep: finePxPerStep });
  }

  if (pullPx < 24) {
    return { isFine: false, label: gears[0].label, stepsPerPx: 1 / gears[0].pxPerStep };
  }
  const extraCount = gears.length - 1;
  const bandPx = extraCount === 1 ? 0 : (extraCount === 2 ? 56 : 44);
  const idx = Math.min(gears.length - 1, 1 + (bandPx > 0 ? Math.floor((pullPx - 24) / bandPx) : 0));
  const g = gears[idx];
  return { isFine: true, label: g.label, stepsPerPx: 1 / g.pxPerStep };
}

function isMobileViewport() {
  return window.innerWidth <= 900;
}

function setHudHidden(hidden) {
  hudHidden = !!hidden;
  document.body.classList.toggle('hud-hidden', hudHidden);
}

function toggleHud() {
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

// Active popover state: { anchorKey: string, targetIds: string[], title: string, excludeKey?: string }
let activePop = null;

const FINISH_LABELS = {
  matte: 'Matte', satin: 'PLA', gloss: 'Gloss', silk: 'Silk',
  metal: 'Metal', sparkle: 'Sparkle', wood: 'Wood', translucent: 'Translucent', tpu: 'TPU',
};

function loadingStepFromHint(pctOrStage) {
  if (typeof pctOrStage === 'string') return pctOrStage;
  const n = Number(pctOrStage);
  if (Number.isNaN(n) || n < 12) return 'connect';
  if (n < 50) return 'mesh';
  if (n < 80) return 'slice';
  return 'build';
}

let workspaceBooted = false;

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
  const cp = $('canvas-progress');
  if (!cp) return;
  // Never stomp on foreground slicing card when it owns #canvas-progress
  if (cp.dataset.owner === 'slice' && !cp.classList.contains('hidden')) return;
  loadingHideSeq += 1;
  const wasHidden = cp.classList.contains('hidden') || cp.dataset.owner !== 'load';
  cp.dataset.owner = 'load';
  $('cp-acts')?.classList.add('hidden');
  cp.classList.remove('hidden');
  if (wasHidden) {
    loadProgMgr.clear(APP_LOAD_KEY);
  }
  const ctrl = loadProgMgr.ensure(APP_LOAD_KEY, { steps: APP_LOAD_STEPS });
  if (pct != null) {
    ctrl.setActiveStep(loadingStepFromHint(pct));
  }
  loadProgMgr.bind(APP_LOAD_KEY, $('cp-fill'), $('cp-pct'));
  if (title != null) {
    const tEl = $('cp-title');
    if (tEl) tEl.textContent = title;
  }
  if (sub != null) {
    const subEl = $('cp-sub');
    if (subEl) subEl.textContent = sub;
  }
}

function hideLoading({ immediate = false } = {}) {
  dismissLaunchCurtain();
  clearTimeout(loadingProgressTimer);
  loadingProgressTimer = null;
  const cp = $('canvas-progress');
  if (!cp || cp.dataset.owner !== 'load') return;
  const hideNow = () => {
    if (cp.dataset.owner !== 'load') return;
    cp.classList.add('hidden');
    delete cp.dataset.owner;
    loadProgMgr.clear(APP_LOAD_KEY);
  };
  if (immediate || cp.classList.contains('hidden')) {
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

function toast(msg, ms = 2400) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.add('hidden'), ms);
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

async function pushState(patch) {
  if (isPushSuppressed() || plateSwitchPending) return;
  try {
    const body = { ...patch, source: 'browser' };
    if (state?.active_plate_id && !body.for_plate_id) {
      body.for_plate_id = state.active_plate_id;
    }
    await fetch('/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (_) {}
}

function isPartPrinted(p) {
  return p && p.printed !== false;
}

function partsInActiveCategory() {
  return (asmMeta?.parts || []).filter((p) => (partCategory === 'printed' ? isPartPrinted(p) : !isPartPrinted(p)));
}

function hexToRgb(hx) {
  const s = String(hx || '#888888').replace('#', '');
  if (s.length < 6) return [136, 136, 136];
  return [parseInt(s.slice(0, 2), 16) || 0, parseInt(s.slice(2, 4), 16) || 0, parseInt(s.slice(4, 6), 16) || 0];
}

// Match a hex color against My Spools and Filament Catalog to get a real human color name
function resolveColorName(hx, finish = '', material = '') {
  const up = String(hx || '#888888').toUpperCase();
  const myExact = (filData.my_spools || []).find((s) => s.color_hex.toUpperCase() === up && (!finish || s.finish === finish))
    || (filData.my_spools || []).find((s) => s.color_hex.toUpperCase() === up);
  if (myExact) return { color: myExact.color, brand: myExact.brand, filament: myExact.filament };

  const [r0, g0, b0] = hexToRgb(up);
  let best = null, bestScore = 30;
  for (const rec of (filData.catalog.records || [])) {
    const [r1, g1, b1] = hexToRgb(rec.color_hex);
    const d = Math.hypot(r1 - r0, g1 - g0, b1 - b0);
    let bonus = 0;
    if (rec.brand === 'Bambu Lab') bonus -= 4;
    if (finish && rec.finish === finish) bonus -= 3;
    if (material && rec.material.toUpperCase() === material.toUpperCase()) bonus -= 2;
    if (d + bonus < bestScore) { bestScore = d + bonus; best = rec; }
  }
  if (best) return { color: best.color, brand: best.brand, filament: best.filament };
  return { color: up, brand: '', filament: material || (FINISH_LABELS[finish] || 'PLA') };
}

function enrichAmsSpool(s) {
  const m = resolveColorName(s.color_hex, s.finish, s.material);
  const typeLabel = s.filament && s.filament !== s.material ? s.filament : (s.material || m.filament || 'PLA');
  return {
    ...s,
    colorName: m.color,
    typeLabel,
  };
}

function amsBadgeHtml(slot) {
  return slot ? `<span class="ams-tag">${escHtml(slot)}</span>` : '';
}

// Unified filament display model for any part: Color name first, Filament type second, optional AMS badge
function describePartFilament(pid) {
  const pal = state?.palette?.[pid] || {};
  const part = (asmMeta?.parts || []).find((p) => p.id === pid);
  const hx = (pal.hex || part?.color_hex || '#888888').toUpperCase();
  const fin = pal.finish || part?.finish || 'satin';
  const finLabel = FINISH_LABELS[fin] || fin;

  // Check if explicit structured color/type was saved when user picked from popover
  let colorName = (pal.color_name || '').trim();
  let typeLabel = (pal.type_label || '').trim();
  let amsSlot = pal.ams_slot || null;

  // Auto-detect matching live AMS slot if not already tagged
  if (!amsSlot) {
    const amsHit = (filData.ams || []).find((s) => s.color_hex.toUpperCase() === hx);
    if (amsHit) amsSlot = amsHit.ams_slot;
  }

  if (!colorName) {
    const raw = (pal.filament || part?.filament || '').trim();
    const isGeneric = !raw || /^A\d+:/i.test(raw) || /^PLA(\s+Basic|\s+Matte|\s+Silk|\s+Metal)?$/i.test(raw)
      || /^PETG(\s+HF)?$/i.test(raw) || /^TPU/i.test(raw) || raw.includes('@BBL') || raw === 'Custom';
    if (!isGeneric && raw.includes('—')) {
      const [left, right] = raw.split('—').map((x) => x.trim());
      colorName = right || left;
      typeLabel = typeLabel || left;
    } else {
      const m = resolveColorName(hx, fin, '');
      colorName = m.color;
      if (!typeLabel) {
        typeLabel = (raw && !raw.includes('@BBL') && !/^A\d+:/i.test(raw) && raw !== 'Custom')
          ? raw : (m.filament || finLabel);
      }
    }
  }
  if (!typeLabel) typeLabel = finLabel;

  const label = `${colorName} (${typeLabel})`;
  return { hex: hx, finish: fin, finishLabel: finLabel, colorName, typeLabel, ams_slot: amsSlot, label, key: `${hx}|${fin}` };
}

function activeFilamentGroups() {
  const parts = partsInActiveCategory();
  const map = new Map(); // key `${hex}|${finish}` -> { key, hex, finish, finishLabel, label, ams_slot, ids }
  for (const p of parts) {
    const info = describePartFilament(p.id);
    if (!map.has(info.key)) map.set(info.key, { ...info, ids: [] });
    map.get(info.key).ids.push(p.id);
  }
  return [...map.values()].sort((a, b) => b.ids.length - a.ids.length);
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
  renderColorGroups();
  renderPartList();
  renderSelectedPartControls();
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
  renderColorGroups();
  renderPartList();
  renderSelectedPartControls();
  updateUndoRedoBtns();
  pushState({ palette: next });
  toast('Redid color change', 1500);
}

function applyFilamentToIds(ids, spec) {
  if (!ids || !ids.length) return;
  pushUndoSnapshot();
  const hx = (spec.color_hex || spec.hex || '#888888').toUpperCase();
  const fin = spec.finish || 'satin';
  const colorName = (spec.colorName || spec.color || resolveColorName(hx, fin, spec.material).color).trim();
  const typeParts = [];
  if (spec.typeLabel) typeParts.push(spec.typeLabel);
  else if (spec.filament) typeParts.push(spec.filament);
  else if (spec.material) typeParts.push(spec.material);
  else typeParts.push(FINISH_LABELS[fin] || fin);
  if (spec.brand && !/^AMS\s/i.test(spec.brand) && spec.brand !== 'Custom') typeParts.push(spec.brand);
  const typeLabel = typeParts.join(' · ');
  const filName = `${typeLabel} — ${colorName}`;
  const patch = {};
  for (const pid of ids) {
    const cur = (state.palette && state.palette[pid]) || {};
    patch[pid] = {
      ...cur,
      hex: hx,
      finish: fin,
      color_name: colorName,
      type_label: typeLabel,
      filament: filName,
      ams_slot: spec.ams_slot || null,
    };
  }
  state.palette = { ...(state.palette || {}), ...patch };
  asmView.applyPalette(patch);
  renderColorGroups();
  renderPartList();
  renderSelectedPartControls();
  const thumb = asmView.captureThumbDataUrl(true);
  if (thumb) { worldThumbs.assembly = thumb; updateWorldPip(); }
  pushState({ palette: patch });
}

function setPartCategory(cat) {
  partCategory = cat === 'hardware' ? 'hardware' : 'printed';
  closePopover();
  document.querySelectorAll('#part-cat-tabs .seg').forEach((b) => {
    b.classList.toggle('active', b.dataset.pcat === partCategory);
  });
  $('groups-title').textContent = partCategory === 'printed' ? 'Printed Filaments' : 'Hardware Materials';
  const allowed = new Set(partsInActiveCategory().map((p) => p.id));
  asmView.selectParts([...asmView.selectedIds].filter((id) => allowed.has(id)));
  renderColorGroups();
  renderPartList();
  renderSelectedPartControls();
}

const asmView = new AssemblyView($('assembly-host'), {
  onCameraChange: (cam) => pushStateDebounced({ camera_3d: cam, camera_assembly: cam }, 200),
  onSelectPart: (pid, additive = false) => {
    closePopover();
    if (!pid) {
      asmView.selectParts([]);
    } else {
      const part = (asmMeta?.parts || []).find((p) => p.id === pid);
      if (part && partCategory === 'printed' && !isPartPrinted(part)) {
        toast(`"${part.name}" is non-printed hardware — switch to the Hardware tab to edit it`, 2600);
        return;
      }
      if (part && partCategory === 'hardware' && isPartPrinted(part)) {
        setPartCategory('printed');
      }
      if (additive) {
        const next = new Set(asmView.selectedIds);
        if (next.has(pid)) next.delete(pid); else next.add(pid);
        asmView.selectParts([...next]);
      } else {
        asmView.selectParts([pid]);
      }
    }
    renderColorGroups();
    renderPartList();
    renderSelectedPartControls();
    pushState({ selection: { part_id: asmView.selectedPartId } });
  },
  onPartsDiscovered: (parts) => {
    if (!state) return;
    const pal = { ...(state.palette || {}) };
    for (const p of parts) {
      if (!pal[p.id]) pal[p.id] = { name: p.name, hex: p.color_hex, finish: p.finish, filament: '', ams_slot: null };
    }
    state.palette = pal;
    renderColorGroups();
    renderPartList();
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
    scheduleRegionPatchFetch();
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
  onPartTransformCommit: (transforms, rollbackFn) => platesUI?.handlePartTransformCommit(transforms, rollbackFn),
  onPartContextMenu: (pid, x, y) => platesUI?.openContextMenu(pid, x, y),
  onHoldTapMultiSelect: (pid) => platesUI?.handleHoldTapMultiSelect(pid),
  onPartsDiscovered: () => {},
  onDropPin: (pin) => {
    const pv = state?.plate_view === '3d_sliced' ? '3d_sliced' : '3d_model';
    const curLay = pv === '3d_sliced' ? getLayerList()[activeLayerIdx]?.layer ?? null : null;
    const curSeg = pv === '3d_sliced' ? (activeLayerProg < activeLayerSegMax ? activeLayerProg : null) : null;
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
  canTouchJumpSlice: () => !hudHidden && activeLayerSegMax > 0,
  onPickSliceMove: async (mv) => {
    if (mv.layerIdx !== activeLayerIdx) {
      await setActiveLayerIndex(mv.layerIdx, { prog: mv.segInLayer });
    } else {
      setLayerProgression(mv.segInLayer);
    }
    toast(`L${mv.layer} · move ${mv.segInLayer}/${activeLayerSegMax}`, 1200);
  },
}, { meshBaseUrl: '/api/print/mesh', buildPlateMode: true });

function active3DView() {
  return state?.world === 'print' ? printView : asmView;
}

function formatDuration(sec) {
  if (!sec || sec <= 0) return '';
  const mins = Math.round(sec / 60);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

let lastHandledLoadedVersion = -1;

function resetPrintPlateContext({ keepViewMode = false } = {}) {
  cancelPendingPushState();
  clearTimeout(rawLayerFetchTimer);
  rawLayerFetchTimer = null;
  rawLayerFetchSeq += 1;
  clearTimeout(regionPatchTimer);
  regionPatchTimer = null;
  regionPatchSeq += 1;
  if (regionPatchAbort) {
    try { regionPatchAbort.abort(); } catch (_) {}
    regionPatchAbort = null;
  }
  printMeta = null;
  sliceMeta = null;
  printHiddenParts.clear();
  activeLayerIdx = 0;
  activeMinLayerIdx = 0;
  activeLayerSegMax = 0;
  activeLayerProg = 0;
  gcodeCurrentData = null;
  gcodeChapters = [];
  gcodeExpandedChapters.clear();
  activeGcodeLineLn = null;
  printView.clearSlice3D?.({ keepViewMode });
  printView.clearModel?.();
  printView.setPins([]);
  printView.setNozzlePose?.(null);
  printView.setHighlightedFinding?.(null);
  printView.clearViolationHighlight?.();
  printView.selectParts?.([]);
}

function enterPrintViewSkeleton(targetPv, { showCard = false, title = '', pct = 10, sub = '' } = {}) {
  const nextPv = (targetPv === '3d_model') ? '3d_model' : '3d_sliced';
  closePinPopover();
  closeColorMenu();
  if (nextPv === '3d_model' && gcodeOpen) {
    setGcodeOpen(false, false);
  }
  if (state) {
    if (state.world !== 'print') {
      state.world = 'print';
      $('asm-host')?.classList.add('hidden');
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
  renderPins();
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
  loadedPlateKey = null;
  platesUI?.setPendingPlateId?.(pid);
  resetPrintPlateContext({ keepViewMode: targetPv === '3d_sliced' });
  if (state) {
    state.has_slice = Boolean(targetPl?.has_gcode || targetPv === '3d_sliced');
  }
  setSliceColorMode(targetPl?.color_mode || 'feature', false);
  setBelowLayerMode(targetPl?.below_mode === 'single' ? 'single' : 'solid', false, false);
  setSeamsVisible(typeof targetPl?.show_seams === 'boolean' ? targetPl.show_seams : true, false);
  if (targetPl?.camera_print?.pos) {
    printView.setCameraState(targetPl.camera_print);
  }
  const autoLbl = label || (
    targetPl?.name && !/^plate\s+\d+$/i.test(targetPl.name)
      ? `Loading ${targetPl.name}…`
      : `Loading Plate ${targetPl?.plate_num || ''}…`
  );
  enterPrintViewSkeleton(targetPv, { showCard: true, title: autoLbl.trim(), pct: 10, sub: 'Preparing plate' });
}

function abortPlateSwitchTransition() {
  plateSwitchPending = false;
  pendingSwitchTargetId = null;
  platesUI?.clearPendingPlateId?.();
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
  activeGcodeLineLn = null;
  gcodeCurrentData = null;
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
      const layers = getLayerList();
      const idx = layers.findIndex((l) => l.layer === pin.layer);
      if (idx >= 0) {
        await setActiveLayerIndex(idx, {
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

function closePinPopover({ skipFlush = false, keepPreview = false } = {}) {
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
  renderPins();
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
  closePopover();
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
      ? (pinDraft.seg_in_layer ?? (activeLayerProg < activeLayerSegMax ? activeLayerProg : null))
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
    if (d.state) state = d.state;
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
  const curLay = pv === '3d_sliced' ? (getLayerList()[activeLayerIdx]?.layer ?? null) : null;
  const curSeg = pv === '3d_sliced' ? (activeLayerProg < activeLayerSegMax ? activeLayerProg : null) : null;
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
    if (d.state) state = d.state;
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

// --- Universal Filament Picker Popover ---

function openFilamentPopover(anchorOrRect, opts) {
  // Toggle closed when clicking the same swatch a second time!
  if (activePop && opts.anchorKey && activePop.anchorKey === opts.anchorKey) {
    closePopover();
    return;
  }
  activePop = opts; // { anchorKey, targetIds, title, excludeKey }
  const rect = anchorOrRect.getBoundingClientRect ? anchorOrRect.getBoundingClientRect() : anchorOrRect;
  const pop = $('fil-popover');
  $('pop-title').textContent = opts.title || 'Choose Filament';
  $('pop-search-input').value = '';
  $('pop-brand').value = '';
  $('pop-mat').value = '';
  pop.classList.remove('hidden');

  const popW = 320;
  const popH = Math.min(500, window.innerHeight - 64);
  pop.style.maxHeight = `${popH}px`;
  let left = Math.max(12, Math.min(window.innerWidth - popW - 12, rect.left));
  let top = rect.bottom + 6;
  if (top + popH > window.innerHeight - 12) {
    // Flip above or clamp cleanly inside viewport
    top = Math.max(50, Math.min(window.innerHeight - popH - 12, rect.top - popH - 6));
  }
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;

  renderPopoverBody();
  setTimeout(() => $('pop-search-input').focus(), 20);
}

function closePopover() {
  activePop = null;
  $('fil-popover').classList.add('hidden');
}

function renderPopoverBody() {
  if (!activePop) return;
  const body = $('pop-body');
  body.innerHTML = '';
  const q = ($('pop-search-input').value || '').trim().toLowerCase();
  const brand = $('pop-brand').value;
  const mat = $('pop-mat').value;
  const mineIds = new Set((filData.my_spools || []).map((s) => s.id));

  const addSec = (text) => {
    const h = document.createElement('div');
    h.className = 'pop-sec-label';
    h.textContent = text;
    body.appendChild(h);
  };

  const pick = (spec) => {
    applyFilamentToIds(activePop.targetIds, spec);
    closePopover();
  };

  const addRow = ({ hex, title, sub, badge, amsSlot, starRec, onClick }) => {
    const row = document.createElement('div');
    row.className = 'pop-item';
    row.innerHTML = `
      <span class="swatch-chip" style="background:${safeCssColor(hex)}"></span>
      <div class="cat-info">
        <div class="fil-name-row">
          <span class="cat-title fil-name-text">${escHtml(title)}</span>
          ${amsBadgeHtml(amsSlot)}
        </div>
        ${sub ? `<div class="cat-sub">${escHtml(sub)}</div>` : ''}
      </div>
      ${badge ? `<span class="badge">${escHtml(badge)}</span>` : ''}
      ${starRec ? `<button class="star-btn ${mineIds.has(starRec.id) ? 'starred' : ''}" title="Toggle in My Spools">${mineIds.has(starRec.id) ? '★' : '☆'}</button>` : ''}
    `;
    row.onclick = (e) => {
      if (e.target.closest('.star-btn')) return;
      onClick();
    };
    if (starRec) {
      row.querySelector('.star-btn').onclick = async () => {
        await toggleMySpool(starRec);
        renderPopoverBody();
      };
    }
    body.appendChild(row);
  };

  // 1. Other filaments already in this assembly (1-click consolidation/merging!)
  if (!brand && !mat) {
    const others = activeFilamentGroups().filter((g) => {
      if (activePop.excludeKey && g.key === activePop.excludeKey) return false;
      if (q && !`${g.label} ${g.typeLabel} ${g.ams_slot || ''} ${g.hex}`.toLowerCase().includes(q)) return false;
      return true;
    });
    if (others.length) {
      addSec('In This Assembly (merge / match)');
      for (const g of others) {
        addRow({
          hex: g.hex,
          title: g.colorName,
          amsSlot: g.ams_slot,
          sub: `${g.typeLabel} · ${g.ids.length} part${g.ids.length === 1 ? '' : 's'}`,
          badge: `${g.ids.length}`,
          onClick: () => pick({ hex: g.hex, finish: g.finish, colorName: g.colorName, typeLabel: g.typeLabel, ams_slot: g.ams_slot }),
        });
      }
    }
  }

  // 2. Live AMS spools
  if (!brand && !mat) {
    const ams = (filData.ams || []).map(enrichAmsSpool).filter((s) =>
      !q || `${s.ams_slot} ${s.colorName} ${s.typeLabel} ${s.material} ${s.color_hex}`.toLowerCase().includes(q)
    );
    if (ams.length) {
      addSec('Live AMS Spools');
      for (const s of ams) {
        addRow({
          hex: s.color_hex,
          title: s.colorName,
          amsSlot: s.ams_slot,
          sub: `${s.typeLabel}${s.remain_pct != null ? ` · ${s.remain_pct}% left` : ''}`,
          onClick: () => pick({ hex: s.color_hex, finish: s.finish, colorName: s.colorName, typeLabel: s.typeLabel, ams_slot: s.ams_slot }),
        });
      }
    }
  }

  // 3. My Spools (user's owned filaments)
  const mySpools = (filData.my_spools || []).filter((s) => {
    if (brand && s.brand !== brand) return false;
    if (mat && s.material !== mat) return false;
    if (q && !`${s.brand} ${s.material} ${s.filament} ${s.color} ${s.color_hex}`.toLowerCase().includes(q)) return false;
    return true;
  });
  if (mySpools.length) {
    addSec('My Spools');
    for (const s of mySpools) {
      const amsHit = (filData.ams || []).find((a) => a.color_hex.toUpperCase() === s.color_hex.toUpperCase());
      addRow({
        hex: s.color_hex,
        title: `${s.color}`,
        amsSlot: amsHit?.ams_slot || null,
        sub: `${s.filament} · ${s.brand}`,
        starRec: s,
        onClick: () => pick(s),
      });
    }
  }

  // 4. Shared Filament Catalog (1,300+ filaments)
  const catRecs = (filData.catalog.records || []).filter((r) => {
    if (brand && r.brand !== brand) return false;
    if (mat && r.material !== mat) return false;
    if (q && !`${r.brand} ${r.material} ${r.filament} ${r.color} ${r.color_hex}`.toLowerCase().includes(q)) return false;
    return true;
  });
  addSec(`Filament Library (${catRecs.length})`);
  const limit = 80;
  for (const r of catRecs.slice(0, limit)) {
    addRow({
      hex: r.color_hex,
      title: r.color,
      sub: `${r.filament} · ${r.brand}`,
      starRec: r,
      onClick: () => pick(r),
    });
  }
  if (catRecs.length > limit) {
    const more = document.createElement('div');
    more.className = 'muted';
    more.style.padding = '5px 6px';
    more.textContent = `Showing ${limit} of ${catRecs.length} — type in search to narrow`;
    body.appendChild(more);
  }
}

// --- Filament Data & Sidebar Renderers ---

async function loadFilaments() {
  const r = await fetch('/api/filaments');
  if (!r.ok) return;
  filData = await r.json();
  if (filData.catalog?.finish_presets) {
    asmView.finishPresets = filData.catalog.finish_presets;
    printView.finishPresets = filData.catalog.finish_presets;
  }
  populatePopoverFilters();
  renderAmsSwatches();
  renderMySpools();
  if (asmMeta) {
    renderColorGroups();
    renderPartList();
    renderSelectedPartControls();
  }
}

function populatePopoverFilters() {
  $('pop-brand').innerHTML = '<option value="">All Brands</option>' +
    (filData.catalog.brands || []).map((b) => `<option value="${escHtml(b)}">${escHtml(b)}</option>`).join('');
  $('pop-mat').innerHTML = '<option value="">All Materials</option>' +
    (filData.catalog.materials || []).map((m) => `<option value="${escHtml(m)}">${escHtml(m)}</option>`).join('');
}

function renderAmsSwatches() {
  const box = $('ams-swatches');
  const ams = (filData.ams || []).map(enrichAmsSpool);
  if (!ams.length) {
    box.innerHTML = '<span class="muted">Printer offline (no live AMS data)</span>';
    return;
  }
  box.innerHTML = '';
  for (const s of ams) {
    const el = document.createElement('button');
    el.className = 'swatch-pill';
    el.title = `Apply ${s.colorName} (${s.typeLabel}) [${s.ams_slot}] to selected part(s)`;
    el.innerHTML = `<span class="swatch-chip" style="background:${safeCssColor(s.color_hex)}"></span><span class="fil-name-text">${escHtml(s.colorName)}</span><span class="muted">${escHtml(s.typeLabel)}</span>${amsBadgeHtml(s.ams_slot)}`;
    el.onclick = () => {
      const ids = [...asmView.selectedIds];
      if (!ids.length) { toast('Select a part or click a filament swatch above first'); return; }
      applyFilamentToIds(ids, { hex: s.color_hex, finish: s.finish, colorName: s.colorName, typeLabel: s.typeLabel, ams_slot: s.ams_slot });
    };
    box.appendChild(el);
  }
}

function renderMySpools() {
  const box = $('myspools-swatches');
  const list = filData.my_spools || [];
  $('myspools-badge').textContent = String(list.length);
  if (!list.length) {
    box.innerHTML = '<span class="muted" style="padding:4px">Click any swatch and star (☆) filaments you own, or click "+ Add Filament"</span>';
    return;
  }
  box.innerHTML = '';
  for (const s of list) {
    const amsHit = (filData.ams || []).find((a) => a.color_hex.toUpperCase() === s.color_hex.toUpperCase());
    const row = document.createElement('div');
    row.className = 'cat-item';
    row.innerHTML = `
      <span class="swatch-chip" style="background:${safeCssColor(s.color_hex)}"></span>
      <div class="cat-info">
        <div class="fil-name-row">
          <span class="cat-title fil-name-text">${escHtml(s.color)}</span>
          ${amsBadgeHtml(amsHit?.ams_slot)}
        </div>
        <div class="cat-sub">${escHtml(s.filament)} · ${escHtml(s.brand)}</div>
      </div>
      <button class="star-btn starred" title="Remove from My Spools">★</button>
    `;
    row.onclick = (e) => {
      if (e.target.closest('.star-btn')) return;
      const ids = [...asmView.selectedIds];
      if (!ids.length) { toast('Select a part or click a filament swatch above first'); return; }
      applyFilamentToIds(ids, s);
    };
    row.querySelector('.star-btn').onclick = () => toggleMySpool(s);
    box.appendChild(row);
  }
}

async function toggleMySpool(rec) {
  const r = await fetch('/api/filaments/spools', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'toggle', spool: rec }),
  });
  if (r.ok) {
    const d = await r.json();
    filData.my_spools = d.my_spools || [];
    renderMySpools();
  }
}

function renderColorGroups() {
  const box = $('color-groups');
  if (!box) return;
  const groups = activeFilamentGroups();
  box.innerHTML = '';
  if (!groups.length) {
    box.innerHTML = '<span class="muted">No parts in this tab</span>';
    return;
  }
  for (const g of groups) {
    const row = document.createElement('div');
    row.className = 'fil-group-row';
    const allSel = g.ids.length > 0 && g.ids.every((id) => asmView.selectedIds.has(id)) && asmView.selectedIds.size === g.ids.length;
    if (allSel) row.classList.add('active-group');

    row.innerHTML = `
      <button class="fil-group-swatch" title="Click to change or merge all ${g.ids.length} parts">
        <span class="swatch-chip" style="background:${safeCssColor(g.hex)}"></span>
        <span class="caret">▾</span>
      </button>
      <div class="fil-group-info">
        <div class="fil-name-row">
          <span class="fil-group-name fil-name-text">${escHtml(g.colorName)}</span>
          ${amsBadgeHtml(g.ams_slot)}
        </div>
        <div class="fil-group-sub">${escHtml(g.typeLabel)} · ${g.ids.length} part${g.ids.length === 1 ? '' : 's'}</div>
      </div>
      <span class="badge">${g.ids.length}</span>
    `;
    row.querySelector('.fil-group-swatch').onclick = (e) => {
      e.stopPropagation();
      const aKey = `group:${g.key}`;
      if (activePop && activePop.anchorKey === aKey) { closePopover(); return; }
      const anchorRect = e.currentTarget.getBoundingClientRect();
      asmView.selectParts(g.ids);
      renderColorGroups();
      renderPartList();
      renderSelectedPartControls();
      openFilamentPopover(anchorRect, {
        anchorKey: aKey,
        targetIds: g.ids,
        title: `Replace ${g.colorName} (${g.ids.length} parts)`,
        excludeKey: g.key,
      });
    };
    row.onclick = () => {
      asmView.selectParts(g.ids);
      renderColorGroups();
      renderPartList();
      renderSelectedPartControls();
      pushState({ selection: { part_id: g.ids[0] || null } });
    };
    box.appendChild(row);
  }
}

function familyNameFor(partName) {
  // Group numbered instances ("arm knobs 1..16", "knuckle 1..4") into one clean family row
  return String(partName || '').replace(/\s+\d+$/, '').trim() || partName;
}

function renderPartList() {
  const list = $('part-list');
  const allParts = asmMeta?.parts || [];
  const printedParts = allParts.filter(isPartPrinted);
  const hwParts = allParts.filter((p) => !isPartPrinted(p));
  $('printed-count').textContent = String(printedParts.length);
  $('hardware-count').textContent = String(hwParts.length);
  const parts = partCategory === 'printed' ? printedParts : hwParts;
  const hidden = new Set(state?.hidden_parts || []);

  const allPrHidden = printedParts.length > 0 && printedParts.every((p) => hidden.has(p.id));
  const allHwHidden = hwParts.length > 0 && hwParts.every((p) => hidden.has(p.id));
  $('btn-vis-printed').textContent = allPrHidden ? '○' : '●';
  $('btn-vis-printed').classList.toggle('is-hidden', allPrHidden);
  $('btn-vis-printed').title = allPrHidden ? 'Show all Printed parts' : 'Hide all Printed parts';
  $('btn-vis-hardware').textContent = allHwHidden ? '○' : '●';
  $('btn-vis-hardware').classList.toggle('is-hidden', allHwHidden);
  $('btn-vis-hardware').title = allHwHidden ? 'Show all Hardware parts' : 'Hide all Hardware parts';

  list.innerHTML = '';
  if (!parts.length) {
    list.innerHTML = '<div class="muted" style="padding:6px">None in this model</div>';
    return;
  }

  const toggleOrSoloIds = (ids, solo) => {
    const tabIds = parts.map((x) => x.id);
    if (solo) {
      const keep = new Set(ids);
      const others = tabIds.filter((id) => !keep.has(id));
      const alreadySolo = others.length > 0 && others.every((id) => hidden.has(id)) && ids.every((id) => !hidden.has(id));
      if (alreadySolo) {
        for (const id of tabIds) hidden.delete(id);
      } else {
        for (const id of tabIds) { if (keep.has(id)) hidden.delete(id); else hidden.add(id); }
      }
    } else {
      const allHid = ids.every((id) => hidden.has(id));
      for (const id of ids) { if (allHid) hidden.delete(id); else hidden.add(id); }
    }
    state.hidden_parts = [...hidden];
    asmView.setHiddenParts(state.hidden_parts);
    renderPartList();
    pushState({ hidden_parts: state.hidden_parts });
  };

  // Group into families so 61 parts become ~13 scannable rows (base slot borders, knuckles, knobs, etc.)
  const families = [];
  const famMap = new Map();
  for (const p of parts) {
    const fn = familyNameFor(p.name);
    if (!famMap.has(fn)) {
      const f = { name: fn, parts: [] };
      famMap.set(fn, f);
      families.push(f);
    }
    famMap.get(fn).parts.push(p);
  }

  const renderSinglePartRow = (p, isSub) => {
    const info = describePartFilament(p.id);
    const isSel = asmView.selectedIds.has(p.id);
    const row = document.createElement('div');
    row.className = isSub ? 'part-row sub-part' : 'part-row';
    if (isSel) row.classList.add('selected');
    if (hidden.has(p.id)) row.classList.add('hidden-part');
    row.innerHTML = `
      ${isSub ? '' : '<span class="part-exp"></span>'}
      <button class="part-swatch-btn" style="background:${safeCssColor(info.hex)}" title="Change filament (${escHtml(info.label)})"></button>
      <span class="part-name" title="${escHtml(p.name)} — ${escHtml(info.label)} (Cmd-click to multi-select, double-click to frame)">${escHtml(p.name)}</span>
      <button class="part-eye" title="Click: hide/show · Option-click: solo">${hidden.has(p.id) ? '○' : '●'}</button>
    `;
    const toggleId = (id) => {
      const next = new Set(asmView.selectedIds);
      if (next.has(id)) next.delete(id); else next.add(id);
      asmView.selectParts([...next]);
      renderColorGroups();
      renderPartList();
      renderSelectedPartControls();
      pushState({ selection: { part_id: asmView.selectedPartId } });
    };
    row.querySelector('.part-swatch-btn').onclick = (e) => {
      e.stopPropagation();
      const aKey = `part:${p.id}`;
      if (activePop && activePop.anchorKey === aKey) { closePopover(); return; }
      const anchorRect = e.currentTarget.getBoundingClientRect();
      const targets = (asmView.selectedIds.has(p.id) && asmView.selectedIds.size > 1)
        ? [...asmView.selectedIds] : [p.id];
      if (!asmView.selectedIds.has(p.id)) {
        asmView.selectParts([p.id]);
        renderColorGroups();
        renderPartList();
        renderSelectedPartControls();
      }
      openFilamentPopover(anchorRect, {
        anchorKey: aKey,
        targetIds: targets,
        title: targets.length > 1 ? `Filament for ${targets.length} selected parts` : `Filament for ${p.name}`,
      });
    };
    row.onclick = (e) => {
      if (e.target.closest('.part-eye') || e.target.closest('.part-swatch-btn')) return;
      if (e.metaKey || e.ctrlKey || e.shiftKey) { toggleId(p.id); return; }
      asmView.selectParts([p.id]);
      renderColorGroups();
      renderPartList();
      renderSelectedPartControls();
      pushState({ selection: { part_id: asmView.selectedPartId } });
      if (isMobileViewport()) {
        setMobDrawer(null);
        asmView.frameSelection(true);
      }
    };
    row.ondblclick = (e) => {
      if (e.target.closest('.part-eye') || e.target.closest('.part-swatch-btn')) return;
      asmView.selectParts([p.id]);
      renderColorGroups();
      renderPartList();
      renderSelectedPartControls();
      asmView.frameSelection(true);
    };
    row.querySelector('.part-eye').onclick = (e) => {
      e.stopPropagation();
      toggleOrSoloIds([p.id], e.altKey);
    };
    list.appendChild(row);
  };

  for (const fam of families) {
    if (fam.parts.length === 1) {
      renderSinglePartRow(fam.parts[0], false);
      continue;
    }
    const ids = fam.parts.map((p) => p.id);
    const infos = ids.map((id) => describePartFilament(id));
    const allSame = infos.every((inf) => inf.key === infos[0].key);
    const selCount = ids.filter((id) => asmView.selectedIds.has(id)).length;
    const allSel = selCount === ids.length;
    const allHid = ids.every((id) => hidden.has(id));
    const isExp = expandedFamilies.has(fam.name);

    const row = document.createElement('div');
    row.className = 'part-row';
    if (selCount > 0) row.classList.add('selected');
    if (allHid) row.classList.add('hidden-part');
    const bg = allSame ? infos[0].hex : 'linear-gradient(135deg,#888,#3da5ff)';
    row.innerHTML = `
      <button class="part-exp" title="Expand individual parts">${isExp ? '▾' : '▸'}</button>
      <button class="part-swatch-btn" style="background:${safeCssColor(bg)}" title="Change filament for all ${ids.length} ${escHtml(fam.name)}"></button>
      <span class="part-name" title="${escHtml(fam.name)} (${ids.length} parts) — click to select all, Cmd-click to add">${escHtml(fam.name)}</span>
      <span class="badge">${ids.length}</span>
      <button class="part-eye" title="Click: hide/show group · Option-click: solo">${allHid ? '○' : '●'}</button>
    `;

    row.querySelector('.part-exp').onclick = (e) => {
      e.stopPropagation();
      if (isExp) expandedFamilies.delete(fam.name); else expandedFamilies.add(fam.name);
      renderPartList();
    };
    row.querySelector('.part-swatch-btn').onclick = (e) => {
      e.stopPropagation();
      const aKey = `fam:${fam.name}`;
      if (activePop && activePop.anchorKey === aKey) { closePopover(); return; }
      const anchorRect = e.currentTarget.getBoundingClientRect();
      asmView.selectParts(ids);
      renderColorGroups();
      renderPartList();
      renderSelectedPartControls();
      openFilamentPopover(anchorRect, {
        anchorKey: aKey,
        targetIds: ids,
        title: `Filament for all ${ids.length} ${fam.name}`,
        excludeKey: allSame ? infos[0].key : null,
      });
    };
    row.onclick = (e) => {
      if (e.target.closest('.part-eye') || e.target.closest('.part-swatch-btn') || e.target.closest('.part-exp')) return;
      if (e.metaKey || e.ctrlKey || e.shiftKey) {
        const next = new Set(asmView.selectedIds);
        for (const id of ids) { if (allSel) next.delete(id); else next.add(id); }
        asmView.selectParts([...next]);
      } else {
        asmView.selectParts(ids);
        if (isMobileViewport()) {
          setMobDrawer(null);
          asmView.frameSelection(true);
        }
      }
      renderColorGroups();
      renderPartList();
      renderSelectedPartControls();
      pushState({ selection: { part_id: asmView.selectedPartId } });
    };
    row.ondblclick = (e) => {
      if (e.target.closest('.part-eye') || e.target.closest('.part-swatch-btn') || e.target.closest('.part-exp')) return;
      asmView.selectParts(ids);
      renderColorGroups();
      renderPartList();
      renderSelectedPartControls();
      asmView.frameSelection(true);
    };
    row.querySelector('.part-eye').onclick = (e) => {
      e.stopPropagation();
      toggleOrSoloIds(ids, e.altKey);
    };
    list.appendChild(row);
    if (isExp) {
      for (const p of fam.parts) renderSinglePartRow(p, true);
    }
  }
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
      const first = describePartFilament(ids[0]);
      const allSame = ids.every((id) => describePartFilament(id).key === first.key);
      const part0 = (asmMeta?.parts || []).find((p) => p.id === ids[0]);
      const hiddenSet = new Set(state.hidden_parts || []);
      const allHidden = ids.every((id) => hiddenSet.has(id));
      const baseTitle = ids.length === 1 ? (part0?.name || ids[0]) : `${ids.length} parts`;
      const titleText = allHidden ? `${baseTitle} (hidden)` : baseTitle;
      const swatchBg = allSame ? first.hex : 'linear-gradient(135deg,#888,#3da5ff)';
      showChip({
        swatchBtnBg: swatchBg,
        onSwatch: () => openFilamentPopover(swBtn, {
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
            renderColorGroups();
            renderPartList();
            renderSelectedPartControls();
            pushState({ hidden_parts: state.hidden_parts });
          },
        },
        onClear: () => {
          closePopover();
          asmView.selectParts([]);
          renderColorGroups();
          renderPartList();
          renderSelectedPartControls();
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
            renderPartList();
            renderSelectedPartControls();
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
    if (activeLayerSegMax > 0 && activeLayerProg < activeLayerSegMax) {
      const mv = printView.getSliceMoveInfo(activeLayerIdx, Math.max(1, activeLayerProg));
      showChip({
        dotBg: mv?.hex || '#3da5ff',
        label: mv ? `${mv.feature} · ${activeLayerProg}/${activeLayerSegMax}` : `Move ${activeLayerProg}/${activeLayerSegMax}`,
        onFocus: () => printView.focusSliceMove(activeLayerIdx, Math.max(1, activeLayerProg), 14, true),
        focusTitle: 'Tap to focus on nozzle position',
        onClear: () => setLayerProgression(activeLayerSegMax),
      });
      return;
    }
  }

  chip.classList.add('hidden');
}

function renderSelectedPartControls() {
  const ids = [...asmView.selectedIds];
  const infoEl = $('sel-part-info');
  const btn = $('btn-sel-filament');
  if (!ids.length) {
    infoEl.textContent = 'Click any part in 3D or check parts in the list';
    btn.classList.add('hidden');
    renderContextChip();
    return;
  }
  const first = describePartFilament(ids[0]);
  const allSame = ids.every((id) => describePartFilament(id).key === first.key);
  const part0 = (asmMeta?.parts || []).find((p) => p.id === ids[0]);
  const titleText = ids.length === 1 ? (part0?.name || ids[0]) : `${ids.length} parts selected`;
  const swatchBg = allSame ? first.hex : 'linear-gradient(135deg,#888,#3da5ff)';
  infoEl.textContent = titleText;
  btn.classList.remove('hidden');
  btn.innerHTML = `
    <span class="swatch-chip" style="background:${safeCssColor(swatchBg)}"></span>
    <span class="fil-name-row" style="flex:1">
      <span class="fil-name-text">${allSame ? escHtml(first.colorName) : 'Mixed filaments — pick one'}</span>
      ${allSame ? `<span class="muted">${escHtml(first.typeLabel)}</span>${amsBadgeHtml(first.ams_slot)}` : ''}
    </span>
    <span class="caret">▾</span>
  `;
  const openSelPop = (anchor) => openFilamentPopover(anchor, {
    anchorKey: 'selection',
    targetIds: ids,
    title: ids.length > 1 ? `Filament for ${ids.length} selected parts` : `Filament for ${part0?.name || ids[0]}`,
    excludeKey: allSame ? first.key : null,
  });
  btn.onclick = () => openSelPop(btn);
  renderContextChip();
}

function renderPlateList() {
  const list = $('plate-list');
  const plates = state?.plates || [];
  $('plate-list-badge').textContent = String(plates.length);
  if (!plates.length) {
    list.innerHTML = '<div class="muted" style="padding:6px">Drop a .gcode.3mf or multi-plate .3mf here to add print plates.</div>';
    return;
  }
  if (platesUI) {
    platesUI.renderPlatesDrawer();
    return;
  }
  list.innerHTML = '';
  for (const pl of plates) {
    const el = document.createElement('div');
    el.className = 'plate-card';
    if (pl.id === state?.active_plate_id) el.classList.add('active');
    const thumbHtml = pl.has_thumb
      ? `<img src="/api/plates/${encodeURIComponent(pl.id)}/thumb" alt="" />`
      : `P${escHtml(pl.plate_num)}`;
    const metaBits = [];
    if (pl.has_gcode) {
      metaBits.push('Sliced');
      if (pl.prediction_s) metaBits.push(formatDuration(pl.prediction_s));
      if (pl.weight_g) metaBits.push(`${pl.weight_g}g`);
    } else {
      metaBits.push('Model');
      if (pl.object_count) metaBits.push(`${pl.object_count} parts`);
    }
    el.innerHTML = `
      <div class="plate-thumb">${thumbHtml}</div>
      <div class="plate-info">
        <div class="plate-name-row">
          <span class="plate-num">P${escHtml(pl.plate_num)}</span>
          <span class="plate-name" title="${escHtml(pl.name)}">${escHtml(pl.name)}</span>
        </div>
        <div class="plate-sub">
          <span class="plate-dot ${pl.has_gcode ? 'sliced' : ''}"></span>
          <span>${escHtml(metaBits.join(' · '))}</span>
        </div>
      </div>
      <button class="plate-del" title="Remove plate">×</button>
    `;
    el.onclick = async (e) => {
      if (e.target.closest('.plate-del')) return;
      if (isMobileViewport()) setMobDrawer(null);
      if (pl.id === state?.active_plate_id && state?.world === 'print') return;
      await ensurePrintPlateActive(pl.id);
    };
    el.querySelector('.plate-del').onclick = (e) => {
      e.stopPropagation();
      fetch(`/api/plates/${encodeURIComponent(pl.id)}`, { method: 'DELETE' });
    };
    list.appendChild(el);
  }
}

function clearFindingHighlight(sync = true) {
  if (state?.selection) state.selection.finding_id = null;
  printView.setHighlightedFinding(null);
  if (state?.world === 'print' && printView.slice3d) paintProgMinimap();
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
    if (idx >= 0) await setActiveLayerIndex(idx, { sync: false });
    const cat = resolved.category || f.category || f.kind || '';
    const cm3d = cat === 'SPEED_JUMP' ? 'speed' : (cat === 'SEAM_GAP' ? 'seam' : 'feature');
    setSliceColorMode(cm3d, false);
    printView.setHighlightedFinding(resolved);
    paintProgMinimap();
    updateSliceLegend();
    const bbox = resolved.bbox || f.bbox;
    const zVal = resolved.z ?? f.z ?? (printView.slice3d?.hdr?.layers?.[activeLayerIdx]?.z ?? 0);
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
        const layers = getLayerList();
        const idx = layers.findIndex((l) => l.layer === pin.layer);
        if (idx >= 0) {
          await setActiveLayerIndex(idx, {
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
    if (pin.part_id) { asmView.selectPart(pin.part_id); renderColorGroups(); renderPartList(); renderSelectedPartControls(); }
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
  renderVLayerPinTicks();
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

function getLayerList() {
  return printView.slice3d?.hdr?.layers || (sliceMeta?.layers || []).map((ln) => ({
    layer: ln, z: sliceMeta.layer_z?.[String(ln)] ?? 0, count: 0,
  }));
}

function updateLayerReadouts() {
  const layers = getLayerList();
  if (!layers.length) return;
  const topIdx = Math.max(0, Math.min(layers.length - 1, activeLayerIdx));
  const minIdx = Math.max(0, Math.min(topIdx, activeMinLayerIdx));
  const lay = layers[topIdx];
  const minLay = layers[minIdx];
  const isSingle = BELOW_MODES[belowModeIdx]?.id === 'single';
  $('v-layer-num').textContent = (!isSingle && minIdx > 0 && minLay)
    ? `L${minLay.layer}–${lay.layer}`
    : `L${lay.layer}`;
  $('v-layer-z').textContent = `${Number(lay.z || 0).toFixed(1)}mm`;
  $('gcode-layer-badge').textContent = `L${lay.layer}`;
}

// Apple-style Vertical Drag-Up Gear Scrubbing state (adaptive gears capped by pixels-per-step ratio!)
const progScrub = {
  dragging: false,
  hovering: false,
  flash: false,
  flashTimer: null,
  fineVal: 0,
  lastX: 0,
  anchorY: 0,
  liftPx: 0,
  isFine: false,
  gearLabel: '',
};

function flashProgTooltip(ms = 1300) {
  progScrub.flash = true;
  clearTimeout(progScrub.flashTimer);
  renderProgTrack();
  progScrub.flashTimer = setTimeout(() => {
    progScrub.flash = false;
    renderProgTrack();
  }, ms);
}

function paintProgMinimap() {
  if (printView.slice3d) {
    printView.paintLayerMinimap($('prog-minimap'), activeLayerIdx);
  }
}

function resetProgZoom() {
  progScrub.liftPx = 0;
  progScrub.isFine = false;
  progScrub.gearLabel = '';
}

function renderProgTrack() {
  const max = Math.max(0, activeLayerSegMax);
  const pct = max <= 0 ? 100 : Math.max(0, Math.min(100, (activeLayerProg / max) * 100));
  $('prog-unplayed').style.width = `${Math.max(0, 100 - pct).toFixed(3)}%`;
  $('prog-thumb').style.left = `${pct.toFixed(3)}%`;
  const isFine = progScrub.dragging && progScrub.isFine;
  $('slice-prog-bar').classList.toggle('is-zoomed', isFine);

  const tether = $('prog-tether');
  const badge = $('prog-zoom-badge');
  const isMob = isMobileViewport();
  const baseBottom = isMob ? 62 : 24;
  // In 3D Sliced mode < 100%, the contextual toolbar already displays the live feature & move counter —
  // suppress the redundant flat tooltip so they never collide, while keeping the precision gear tether + pill on top!
  const toolbarShowsMove = state?.world === 'print' && state?.plate_view !== '3d_model'
    && !!printView.slice3d && !printView.highlightedFinding
    && max > 0 && activeLayerProg < max;
  if (isFine) {
    const clampedLift = Math.min(180, progScrub.liftPx);
    tether.style.left = `${pct.toFixed(3)}%`;
    tether.style.height = `${Math.round(clampedLift)}px`;
    tether.classList.remove('hidden');
    badge.textContent = `${progScrub.gearLabel} · ${activeLayerProg} / ${max}`;
    badge.style.left = `${Math.max(12, Math.min(88, pct)).toFixed(2)}%`;
    badge.style.bottom = `${Math.round(clampedLift + (isMob ? 50 : 18))}px`;
    badge.classList.remove('hidden');
  } else if (!toolbarShowsMove && (progScrub.dragging || progScrub.flash || (!isMob && progScrub.hovering))) {
    tether.classList.add('hidden');
    badge.textContent = `${activeLayerProg} / ${max}`;
    badge.style.left = `${Math.max(10, Math.min(90, pct)).toFixed(2)}%`;
    badge.style.bottom = `${baseBottom}px`;
    badge.classList.remove('hidden');
  } else {
    tether.classList.add('hidden');
    badge.classList.add('hidden');
  }
}

function updateProgReadout() {
  renderProgTrack();
}

function featColorForName(featName) {
  const hdr = printView.slice3d?.hdr;
  if (hdr?.feat_names && hdr?.feat_colors) {
    const idx = hdr.feat_names.indexOf(featName);
    if (idx >= 0 && hdr.feat_colors[idx]) return hdr.feat_colors[idx];
  }
  return '#7b8aa0';
}

let gcodeSelectedTokEl = null;

function tokenizeGcodeLine(rawText) {
  const s = String(rawText || '');
  const semi = s.indexOf(';');
  const codePart = semi >= 0 ? s.slice(0, semi) : s;
  const cmtPart = semi >= 0 ? s.slice(semi).trim() : '';
  const tokens = [];
  const words = codePart.trim().split(/\s+/).filter(Boolean);
  let cmd = '';
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const up = w.toUpperCase();
    let cls = 'param';
    if (i === 0 && /^[GMT]\d+/.test(up)) {
      cmd = up;
      cls = 'cmd';
    } else if (/^[XYZIJK]/.test(up)) {
      cls = 'axis';
    } else if (/^E/.test(up)) {
      cls = 'ext';
    } else if (/^F/.test(up)) {
      cls = 'spd';
    }
    tokens.push({ text: w, cls, cmd });
  }
  if (cmtPart) {
    tokens.push({ text: cmtPart, cls: 'cmt', cmd });
  }
  return tokens;
}

function explainGcodeToken(tok, cmd, item) {
  const raw = String(tok || '').trim();
  if (!raw) return null;
  if (raw.startsWith(';')) {
    const body = raw.slice(1).trim();
    const up = body.toUpperCase();
    if (up.startsWith('TYPE:')) {
      const f = body.slice(5).trim();
      return { title: 'Feature Tag', desc: `Marks the upcoming moves as "${f}" (slicer metadata, not executed by motors)` };
    }
    if (up.startsWith('WIDTH:')) {
      return { title: 'Line Width Hint', desc: `Planned bead width is ${body.slice(6).trim()} mm (comment for viewer & flow math)` };
    }
    if (up.startsWith('LAYER_HEIGHT:') || up.startsWith('Z_HEIGHT:')) {
      return { title: 'Layer Metadata', desc: `Records ${body.replace('_', ' ').toLowerCase()} in mm for previewers` };
    }
    if (up.includes('WIPE_START')) {
      return { title: 'Wipe Start', desc: 'Nozzle wipes along already-printed wall while retracting to reduce seam blobs' };
    }
    if (up.includes('WIPE_END')) {
      return { title: 'Wipe End', desc: 'Finishes the seam wipe pass before lifting or traveling away' };
    }
    if (up.includes('CHANGE_LAYER')) {
      return { title: 'Layer Change Marker', desc: 'Marks the start of a new printed layer' };
    }
    return { title: 'Comment', desc: 'Ignored by the printer — slicer note for humans and preview tools' };
  }

  const up = raw.toUpperCase();
  const cmdUp = String(cmd || '').toUpperCase();
  const CMD_MAP = {
    G0:  ['Rapid Travel', 'Move nozzle quickly to a new spot without extruding filament'],
    G1:  ['Linear Move', 'Move in a straight line — prints plastic when E is present, or travels/retracts'],
    G2:  ['Clockwise Arc', 'Move along a smooth clockwise circular curve (reduces tiny straight segments)'],
    G3:  ['Counter-Clockwise Arc', 'Move along a smooth counter-clockwise circular curve'],
    G4:  ['Dwell (Pause)', 'Hold the nozzle still for a set time before continuing'],
    G17: ['XY Arc Plane', 'Sets circular arcs (G2/G3) to lie flat in the horizontal X/Y plane'],
    G28: ['Home Axes', 'Move print head and bed to endstops so the printer knows exact 0,0,0'],
    G29: ['Auto Bed Level', 'Probe the build plate to compensate for tiny surface tilt/waviness'],
    G90: ['Absolute Coords', 'X/Y/Z numbers mean exact positions on the bed (e.g. X120 = 120 mm from left)'],
    G91: ['Relative Coords', 'X/Y/Z numbers mean distance from current position (e.g. Z0.4 = lift 0.4 mm)'],
    G92: ['Set Position', 'Re-zeroes an axis counter without moving motors (commonly G92 E0 resets extruder)'],
    M73: ['Print Progress', 'Updates the printer screen with % complete and estimated minutes left'],
    M82: ['Absolute Extrusion', 'E values are cumulative total filament pushed since last G92 E0'],
    M83: ['Relative Extrusion', 'Each E value is the exact mm of filament pushed (or retracted) for that single move'],
    M104: ['Set Nozzle Temp', 'Starts heating/cooling the hotend to S°C without pausing the print'],
    M106: ['Set Fan Speed', 'Sets cooling fan speed (P = which fan, S = 0–255 power)'],
    M107: ['Turn Fan Off', 'Stops the part cooling fan (0% power)'],
    M109: ['Wait for Nozzle Temp', 'Heats hotend to S°C and waits until it stabilizes before printing'],
    M140: ['Set Bed Temp', 'Sets heated build plate target to S°C without pausing'],
    M190: ['Wait for Bed Temp', 'Heats build plate to S°C and waits until it reaches temperature'],
    M204: ['Set Acceleration', 'Sets how aggressively the print head speeds up and brakes into corners (mm/s²)'],
    M205: ['Cornering / Jerk', 'Limits sudden velocity changes at sharp turns to prevent ringing/ghosting'],
    M220: ['Speed Override', 'Scales all print speeds by a percentage'],
    M221: ['Flow Override', 'Scales filament extrusion multiplier by a percentage'],
    M400: ['Wait for Moves', 'Flushes motion buffer — waits until all queued moves physically finish'],
    M486: ['Object Tag', 'Identifies which part on the plate is printing (enables Skip Object on failure)'],
    M620: ['AMS Filament Swap', 'Bambu command coordinating automatic filament unload/load'],
    M621: ['AMS Swap Complete', 'Finishes Bambu AMS filament changeover'],
    M622: ['Bambu Conditional', 'Firmware check used in Bambu start/end/AMS macros'],
    M623: ['End Conditional', 'Closes a Bambu firmware M622 block'],
    M900: ['Pressure Advance', 'Tunes nozzle pressure compensation (K-factor) for crisp corners and seams'],
    M1002: ['Bambu Status', 'Bambu printer status / diagnostic hook'],
  };
  if (CMD_MAP[up]) {
    return { title: CMD_MAP[up][0], desc: CMD_MAP[up][1] };
  }
  if (/^T\d+$/.test(up)) {
    const slot = Number(up.slice(1)) + 1;
    return { title: 'Select Filament', desc: `Switches active tool / filament slot to #${slot} (${up})` };
  }

  const letter = up[0];
  const num = Number(up.slice(1));
  const hasNum = !Number.isNaN(num);
  const fmt = (v, d = 2) => Number(v).toFixed(d).replace(/\.?0+$/, '');

  if (letter === 'X' && hasNum) {
    return { title: 'X Position', desc: `Move left/right to ${fmt(num, 3)} mm across the build plate` };
  }
  if (letter === 'Y' && hasNum) {
    return { title: 'Y Position', desc: `Move front/back to ${fmt(num, 3)} mm on the build plate` };
  }
  if (letter === 'Z' && hasNum) {
    const isHop = item?.tag === 'zhop';
    return {
      title: isHop ? 'Z-Hop Height' : 'Z Height',
      desc: isHop
        ? `Nozzle vertical height ${fmt(num, 3)} mm (lifts clear of print during travel)`
        : `Vertical nozzle height ${fmt(num, 3)} mm above the build plate`,
    };
  }
  if ((letter === 'I' || letter === 'J') && hasNum) {
    return { title: `Arc Center ${letter}`, desc: `${letter === 'I' ? 'X' : 'Y'} offset (${fmt(num, 3)} mm) from start point to the arc center` };
  }
  if (letter === 'E' && hasNum) {
    if (cmdUp === 'G92') {
      return { title: 'Reset Extruder', desc: `Sets extruder position counter to ${fmt(num, 3)} mm (no filament moves)` };
    }
    if (num < 0) {
      return { title: 'Retract Filament', desc: `Pulls back ${fmt(Math.abs(num), 3)} mm of filament to relieve nozzle pressure and stop stringing` };
    }
    if (num === 0) {
      return { title: 'Zero Extrusion', desc: 'No filament pushed during this move' };
    }
    const isPrime = item?.tag === 'prime';
    return {
      title: isPrime ? 'Prime / Unretract' : 'Extrude Filament',
      desc: isPrime
        ? `Pushes ${fmt(num, 3)} mm of filament back into the nozzle to resume printing`
        : `Pushes ${fmt(num, 4)} mm of 1.75 mm filament through the nozzle along this move`,
    };
  }
  if (letter === 'F' && hasNum) {
    const mms = num / 60;
    return { title: 'Feedrate (Speed)', desc: `${Math.round(num)} mm/min = ${mms >= 10 ? Math.round(mms) : fmt(mms, 1)} mm/s (stays active until next F)` };
  }
  if (letter === 'S' && hasNum) {
    if (cmdUp === 'M106') {
      const pct = Math.round(Math.max(0, Math.min(255, num)) / 255 * 100);
      return { title: 'Fan Power', desc: `${pct}% speed (${Math.round(num)} out of 255 PWM)` };
    }
    if (cmdUp === 'M104' || cmdUp === 'M109') {
      return { title: 'Nozzle Target Temp', desc: `Target hotend temperature: ${Math.round(num)}°C` };
    }
    if (cmdUp === 'M140' || cmdUp === 'M190') {
      return { title: 'Bed Target Temp', desc: `Target build plate temperature: ${Math.round(num)}°C` };
    }
    if (cmdUp === 'M204') {
      return { title: 'Acceleration', desc: `${Math.round(num).toLocaleString()} mm/s² motion acceleration` };
    }
    if (cmdUp === 'M486') {
      return { title: 'Object Index', desc: num < 0 ? 'End of current object (between parts)' : `Active plate object #${Math.round(num) + 1}` };
    }
    if (cmdUp === 'G4') {
      return { title: 'Pause Seconds', desc: `Hold for ${fmt(num, 2)} seconds` };
    }
    return { title: 'Parameter S', desc: `Numeric setting value: ${fmt(num, 3)} for ${cmdUp || 'this command'}` };
  }
  if (letter === 'P' && hasNum) {
    if (cmdUp === 'M106') {
      const fanName = num === 1 ? 'Part Cooling Fan (on toolhead)' : (num === 2 ? 'Auxiliary Side Fan' : (num === 3 ? 'Chamber Exhaust Fan' : `Fan #${Math.round(num)}`));
      return { title: 'Fan Channel', desc: `Selects ${fanName}` };
    }
    if (cmdUp === 'M73') {
      return { title: 'Progress %', desc: `Print is ${Math.round(num)}% complete` };
    }
    if (cmdUp === 'M204') {
      return { title: 'Print Acceleration', desc: `Sets extrusion acceleration to ${Math.round(num).toLocaleString()} mm/s²` };
    }
    if (cmdUp === 'G4') {
      return { title: 'Pause Milliseconds', desc: `Hold for ${Math.round(num)} ms` };
    }
    return { title: 'Parameter P', desc: `Index/value ${fmt(num, 3)} for ${cmdUp || 'this command'}` };
  }
  if (letter === 'R' && hasNum) {
    if (cmdUp === 'M73') return { title: 'Time Remaining', desc: `Estimated ${Math.round(num)} minutes left in print` };
    if (cmdUp === 'M204') return { title: 'Retract Accel', desc: `Extruder retract acceleration: ${Math.round(num).toLocaleString()} mm/s²` };
    if (cmdUp === 'G2' || cmdUp === 'G3') return { title: 'Arc Radius', desc: `Circular arc radius of ${fmt(num, 3)} mm` };
  }
  if (letter === 'T' && hasNum && cmdUp === 'M204') {
    return { title: 'Travel Accel', desc: `Non-printing travel acceleration: ${Math.round(num).toLocaleString()} mm/s²` };
  }
  if (letter === 'K' && hasNum && cmdUp === 'M900') {
    return { title: 'K-Factor', desc: `Pressure Advance K = ${fmt(num, 4)} (pre-compensates nozzle ooze at speed changes)` };
  }
  if (letter === 'L' && hasNum && cmdUp === 'M900') {
    return { title: 'PA Smoothing', desc: `Pressure Advance smoothing window = ${fmt(num, 3)}` };
  }
  return { title: `Token ${raw}`, desc: `Parameter for ${cmdUp || 'G-code command'}` };
}

function renderGcodeRawGloss(item, tokInfo = null) {
  const gloss = $('gcode-raw-gloss');
  if (!gloss) return;
  if (gcodeMode !== 'raw' || (!item?.plain && !tokInfo)) {
    gloss.classList.add('hidden');
    return;
  }
  const lineSummary = item?.plain ? (item.sub ? `${item.plain} · ${item.sub}` : item.plain) : '';
  if (tokInfo) {
    gloss.classList.remove('line-only');
    gloss.innerHTML = `
      <button type="button" class="gc-gloss-close" title="Close token details" aria-label="Close">×</button>
      <div class="gc-gloss-top">
        <span class="gc-gloss-tok">${escHtml(tokInfo.tok)}</span>
        <span class="gc-gloss-title">${escHtml(tokInfo.title)}</span>
      </div>
      <div class="gc-gloss-desc">${escHtml(tokInfo.desc)}</div>
    `;
    const btn = gloss.querySelector('.gc-gloss-close');
    if (btn) {
      btn.onclick = (e) => {
        e.stopPropagation();
        rawVirt.selectedTokIdx = -1;
        if (gcodeSelectedTokEl) {
          gcodeSelectedTokEl.classList.remove('selected');
          gcodeSelectedTokEl = null;
        }
        renderGcodeRawGloss(item, null);
      };
    }
  } else {
    gloss.classList.add('line-only');
    gloss.innerHTML = `<div class="gc-gloss-desc">${escHtml(lineSummary)}</div>`;
  }
  gloss.classList.remove('hidden');
}

function scrollListChildIntoView(container, child) {
  if (!container || !child) return;
  const cRect = container.getBoundingClientRect();
  const elRect = child.getBoundingClientRect();
  const pad = 8;
  if (elRect.top < cRect.top + pad) {
    container.scrollTop += (elRect.top - cRect.top - pad);
  } else if (elRect.bottom > cRect.bottom - pad) {
    container.scrollTop += (elRect.bottom - cRect.bottom + pad);
  }
}

const filInfoCache = new Map();
let filInfoCacheKey = '';

function resolveSliceFilamentInfo(filIdx) {
  const hdr = printView.slice3d?.hdr;
  const cols = hdr?.filament_colours || sliceMeta?.filament_colours || [];
  const types = hdr?.filament_types || sliceMeta?.filament_types || [];
  const idx = Math.max(0, Number.isFinite(filIdx) ? filIdx : 0);
  const ck = `${loadedPlateKey}|${cols.length}|${filData?.ams?.length || 0}|${filData?.catalog?.records?.length || 0}`;
  if (ck !== filInfoCacheKey) {
    filInfoCache.clear();
    filInfoCacheKey = ck;
  }
  if (filInfoCache.has(idx)) return filInfoCache.get(idx);
  const rawHex = cols[idx] || cols[0] || '';
  if (!rawHex && !types[idx]) {
    filInfoCache.set(idx, null);
    return null;
  }
  const hex = rawHex || '#9aa8bd';
  const matType = types[idx] || types[0] || 'PLA';
  const norm = hex.toUpperCase();
  const amsHit = (filData?.ams || []).find((s) => (s.hex || '').toUpperCase() === norm);
  const catHit = !amsHit && (filData?.catalog?.records || []).find((r) => (r.hex || '').toUpperCase() === norm);
  const colName = amsHit?.name || catHit?.name || '';
  const shortName = colName ? colName.replace(/\s*\(.*?\)\s*/g, '').trim() : '';
  const slotTag = cols.length > 1 ? `#${idx + 1} ` : '';
  const label = shortName ? `${shortName} · ${matType}` : `${slotTag}${matType}`;
  const res = { hex, label, title: `${shortName || `Filament #${idx + 1}`} (${matType}) · ${hex}` };
  filInfoCache.set(idx, res);
  return res;
}

function updateGcodeDashboard(item, tokInfo = null) {
  const st = item?.st;
  const chSet = new Set(item?.changed || []);
  const setPill = (metric, id, text) => {
    const valEl = $(id);
    if (valEl) valEl.textContent = text;
    const pill = document.querySelector(`#gcode-dash .gc-pill[data-metric="${metric}"]`);
    if (pill) pill.classList.toggle('changed', chSet.has(metric));
  };
  const filPill = $('gd-fil-pill');
  if (filPill) {
    const fInfo = item ? resolveSliceFilamentInfo(item.fil ?? 0) : null;
    if (fInfo) {
      $('gd-fil-dot').style.background = fInfo.hex;
      $('gd-fil-txt').textContent = fInfo.label;
      filPill.title = fInfo.title;
      filPill.classList.toggle('changed', chSet.has('fil'));
      filPill.classList.remove('hidden');
    } else {
      filPill.classList.add('hidden');
    }
  }
  if (!st) {
    setPill('speed', 'gd-speed', '--');
    setPill('flow', 'gd-flow', '--');
    setPill('width', 'gd-width', '--');
    setPill('temp', 'gd-temp', '--');
    setPill('fan', 'gd-fan', '--');
    setPill('accel', 'gd-accel', '--');
    renderGcodeRawGloss(null, null);
    return;
  }
  const [sp, fl, lw, tmp, fan, acc] = st;
  setPill('speed', 'gd-speed', sp > 0 ? `${Math.round(sp)} mm/s` : '--');
  setPill('flow', 'gd-flow', fl > 0 ? `${fl.toFixed(1)} mm³/s` : '--');
  setPill('width', 'gd-width', lw > 0 ? `${lw.toFixed(2)} mm` : '--');
  setPill('temp', 'gd-temp', tmp > 0 ? `${Math.round(tmp)}°C` : '--');
  setPill('fan', 'gd-fan', `${Math.round(fan)}%`);
  setPill('accel', 'gd-accel', acc > 0 ? (acc >= 1000 ? `${(acc / 1000).toFixed(acc % 1000 === 0 ? 0 : 1)}k` : `${Math.round(acc)}`) : '--');
  renderGcodeRawGloss(item, tokInfo);
}

function buildGcodeChapters(lines) {
  const chapters = [];
  let cur = null;
  const flush = () => {
    if (!cur || !cur.items.length) { cur = null; return; }
    chapters.push(cur);
    cur = null;
  };
  const isTransitionTag = (t) => t === 'wipe' || t === 'retract' || t === 'prime' || t === 'zhop' || t === 'travel';
  const isStrokeTag = (t) => t === 'extrude' || t === 'scarf';

  for (const item of lines || []) {
    const tag = item.tag || item.kind;
    if (tag === 'meta' && !item.plain) continue;

    if (isStrokeTag(tag)) {
      const feat = item.feat || 'Extrusion';
      if (cur && cur.type === 'stroke' && cur.feat === feat) {
        cur.items.push(item);
        cur.moveCount += 1;
        cur.totalLen += item.len || 0;
        if (tag === 'scarf') cur.hasScarf = true;
        if (item.seg > cur.segEnd) cur.segEnd = item.seg;
        if (item.st?.[0] > 0) {
          cur.minSpeed = Math.min(cur.minSpeed, item.st[0]);
          cur.maxSpeed = Math.max(cur.maxSpeed, item.st[0]);
        }
      } else {
        flush();
        const sp = item.st?.[0] || 0;
        cur = {
          id: `ch_${chapters.length}`,
          type: 'stroke',
          feat,
          segStart: item.seg,
          segEnd: item.seg,
          moveCount: 1,
          totalLen: item.len || 0,
          hasScarf: tag === 'scarf',
          minSpeed: sp > 0 ? sp : Infinity,
          maxSpeed: sp > 0 ? sp : 0,
          items: [item],
        };
      }
      continue;
    }

    // Keep tiny monotonic step-overs (<1.2mm) & mid-stroke speed/width/accel adjustments grouped inside the current stroke
    if (cur && cur.type === 'stroke' && (tag === 'step' || tag === 'speed' || tag === 'width' || tag === 'accel' || tag === 'feature')) {
      if (tag === 'feature' && item.feat && item.feat !== cur.feat) {
        flush();
      } else {
        cur.items.push(item);
        continue;
      }
    }

    if (tag === 'ams') {
      if (cur && cur.type === 'ams') {
        cur.items.push(item);
        if (item.seg > cur.segEnd) cur.segEnd = item.seg;
        cur.toFil = item.fil ?? cur.toFil;
      } else {
        flush();
        cur = {
          id: `ch_${chapters.length}`,
          type: 'ams',
          fromFil: item.fil ?? 0,
          toFil: item.fil ?? 0,
          segStart: item.seg,
          segEnd: item.seg,
          items: [item],
        };
      }
      continue;
    }

    if (isTransitionTag(tag)) {
      if (cur && cur.type === 'move') {
        cur.items.push(item);
        cur.totalLen += item.len || 0;
        cur.tags.add(tag);
        if (item.seg > cur.segEnd) cur.segEnd = item.seg;
      } else {
        flush();
        cur = {
          id: `ch_${chapters.length}`,
          type: 'move',
          segStart: item.seg,
          segEnd: item.seg,
          totalLen: item.len || 0,
          tags: new Set([tag]),
          items: [item],
        };
      }
      continue;
    }

    if (tag === 'fan' || tag === 'temp') {
      flush();
      chapters.push({
        id: `ch_${chapters.length}`,
        type: 'setting',
        tag,
        title: item.plain,
        sub: item.sub || '',
        segStart: item.seg,
        segEnd: item.seg,
        items: [item],
      });
    }
  }
  flush();
  return chapters;
}

function summarizeMoveChapter(ch) {
  const t = ch.tags;
  const bits = [];
  if (t.has('wipe')) bits.push('Wipe');
  if (t.has('retract')) bits.push('retract');
  if (t.has('zhop')) bits.push('Z-hop');
  if (t.has('travel')) bits.push('travel');
  if (t.has('prime') && bits.length < 3) bits.push('prime');
  let label = bits.length ? bits.join(', ') : 'Travel';
  label = label.charAt(0).toUpperCase() + label.slice(1);
  if (ch.totalLen >= 0.5) label += ` · ${ch.totalLen.toFixed(1)} mm`;
  return label;
}

function findLineForSeg(segVal) {
  const lines = gcodeCurrentData?.lines;
  if (!lines || !lines.length) return null;
  // O(log N) binary search for the last line with item.seg <= segVal (preferring extrude match!)
  let lo = 0, hi = lines.length - 1, ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].seg <= segVal) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  // Walk back a few lines at equal segVal to prefer the actual 'extrude' move over trailing comments/wipes
  for (let k = ans; k >= 0 && lines[k].seg === segVal; k--) {
    if (lines[k].kind === 'extrude') return lines[k];
  }
  return lines[ans] || lines[0];
}

function findLineByLn(lnVal) {
  const lines = gcodeCurrentData?.lines;
  if (!lines || !lines.length || lnVal == null) return null;
  let lo = 0, hi = lines.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const v = lines[mid].ln;
    if (v === lnVal) return lines[mid];
    if (v < lnVal) lo = mid + 1;
    else hi = mid - 1;
  }
  return null;
}

// Virtualized viewport state for Raw G-code (renders only ~40 visible DOM rows even on 20,000+ line layers!)
const rawVirt = {
  items: [],
  rowH: 22,
  start: -1,
  end: -1,
  inner: null,
  activeLn: null,
  selectedTokIdx: -1,
};

function findRawVirtIdx(segVal, lnWanted) {
  const items = rawVirt.items;
  if (!items.length) return -1;
  if (lnWanted != null) {
    let lo = 0, hi = items.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const v = items[mid].ln;
      if (v === lnWanted) return mid;
      if (v < lnWanted) lo = mid + 1;
      else hi = mid - 1;
    }
  }
  let lo = 0, hi = items.length - 1, ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid].seg <= segVal) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  for (let k = ans; k >= 0 && items[k].seg === segVal; k--) {
    if (items[k].kind === 'extrude') return k;
  }
  return ans;
}

function renderRawViewport(force = false) {
  if (gcodeMode !== 'raw' || !rawVirt.inner) return;
  const list = $('gcode-list');
  const items = rawVirt.items;
  const rowH = rawVirt.rowH;
  const viewH = list.clientHeight || 260;
  const sTop = list.scrollTop;
  const first = Math.max(0, Math.floor(sTop / rowH) - 10);
  const last = Math.min(items.length, Math.ceil((sTop + viewH) / rowH) + 12);
  if (!force && first === rawVirt.start && last === rawVirt.end) return;
  rawVirt.start = first;
  rawVirt.end = last;

  const inner = rawVirt.inner;
  inner.style.transform = `translateY(${first * rowH}px)`;
  inner.innerHTML = '';
  gcodeActiveRowEl = null;
  gcodeSelectedTokEl = null;

  const frag = document.createDocumentFragment();
  for (let i = first; i < last; i++) {
    const item = items[i];
    const row = document.createElement('div');
    const isRowActive = rawVirt.activeLn === item.ln;
    row.className = `gc-line kind-${item.kind}${isRowActive ? ' active' : ''}`;
    row.dataset.ln = String(item.ln);
    row.dataset.seg = String(item.seg);
    row.dataset.kind = item.kind;
    if (isRowActive) gcodeActiveRowEl = row;

    const lnSpan = document.createElement('span');
    lnSpan.className = 'gc-ln';
    lnSpan.textContent = String(item.ln);
    const txtSpan = document.createElement('span');
    txtSpan.className = 'gc-txt';

    const tokens = tokenizeGcodeLine(item.text);
    for (let ti = 0; ti < tokens.length; ti++) {
      const t = tokens[ti];
      const tokEl = document.createElement('span');
      const isTokSel = isRowActive && rawVirt.selectedTokIdx === ti;
      tokEl.className = `gc-tok gc-tok-${t.cls}${isTokSel ? ' selected' : ''}`;
      tokEl.textContent = t.text;
      if (isTokSel) gcodeSelectedTokEl = tokEl;
      tokEl.onclick = (e) => {
        e.stopPropagation();
        if (rawVirt.activeLn !== item.ln) {
          activeGcodeLineLn = item.ln;
          rawVirt.activeLn = item.ln;
          rawVirt.selectedTokIdx = -1;
          updateGcodeDashboard(item, null);
          setLayerProgression(item.seg, { fromGcodeClick: true, trackNozzle: true, nozzleItem: item });
          renderRawViewport(true);
          return;
        }
        if (rawVirt.selectedTokIdx === ti) {
          rawVirt.selectedTokIdx = -1;
          renderGcodeRawGloss(item, null);
          renderRawViewport(true);
          return;
        }
        rawVirt.selectedTokIdx = ti;
        const info = explainGcodeToken(t.text, t.cmd, item);
        updateGcodeDashboard(item, info ? { tok: t.text, ...info } : null);
        renderRawViewport(true);
      };
      txtSpan.appendChild(tokEl);
    }

    row.appendChild(lnSpan);
    row.appendChild(txtSpan);
    row.onclick = () => {
      activeGcodeLineLn = item.ln;
      rawVirt.activeLn = item.ln;
      rawVirt.selectedTokIdx = -1;
      updateGcodeDashboard(item, null);
      setLayerProgression(item.seg, { fromGcodeClick: true, trackNozzle: true, nozzleItem: item });
      renderRawViewport(true);
    };
    frag.appendChild(row);
  }
  inner.appendChild(frag);
}

function highlightGcodeForSeg(segVal, scrollIntoView = true, targetLn = null) {
  if (!gcodeOpen || !gcodeCurrentData) return;
  const lnWanted = targetLn != null ? targetLn : activeGcodeLineLn;
  const activeItem = (lnWanted != null ? findLineByLn(lnWanted) : null) || findLineForSeg(segVal);
  if (targetLn == null) {
    rawVirt.selectedTokIdx = -1;
    updateGcodeDashboard(activeItem);
  }

  const list = $('gcode-list');
  if (gcodeMode === 'raw') {
    const idx = findRawVirtIdx(segVal, lnWanted);
    if (idx < 0) return;
    const item = rawVirt.items[idx];
    rawVirt.activeLn = item.ln;
    if (scrollIntoView) {
      const rowH = rawVirt.rowH;
      const topY = idx * rowH;
      const viewH = list.clientHeight || 260;
      const pad = rowH * 2;
      if (topY < list.scrollTop + pad) {
        list.scrollTop = Math.max(0, topY - pad);
      } else if (topY + rowH > list.scrollTop + viewH - pad) {
        list.scrollTop = Math.max(0, topY - viewH + pad + rowH);
      }
    }
    renderRawViewport(true);
    return;
  }

  // Plain English mode: match exact line number first (so wipe/retract/Z-hop/travel highlight cleanly!), then segVal
  const chEls = list.querySelectorAll('.gc-chapter');
  let activeChEl = null;
  let exactStepEl = null;
  if (lnWanted != null) {
    exactStepEl = list.querySelector(`.gc-step[data-ln="${lnWanted}"]`);
    if (exactStepEl) {
      activeChEl = exactStepEl.closest('.gc-chapter');
    } else {
      const chMatch = gcodeChapters.find((c) => c.items.some((it) => it.ln === lnWanted));
      if (chMatch) activeChEl = list.querySelector(`.gc-chapter[data-cid="${chMatch.id}"]`);
    }
  }
  if (!activeChEl) {
    for (const el of chEls) {
      const s0 = +el.dataset.segStart;
      const s1 = +el.dataset.segEnd;
      if (segVal >= s0 && segVal <= s1) {
        activeChEl = el;
        if (el.dataset.type === 'stroke') break;
      } else if (s0 <= segVal) {
        activeChEl = el;
      }
    }
  }
  if (!activeChEl && chEls.length) activeChEl = chEls[0];
  list.querySelectorAll('.gc-chapter.active').forEach((x) => { if (x !== activeChEl) x.classList.remove('active'); });
  list.querySelectorAll('.gc-step.active').forEach((x) => x.classList.remove('active'));
  let scrollTarget = activeChEl;
  if (activeChEl) {
    activeChEl.classList.add('active');
    if (exactStepEl) {
      exactStepEl.classList.add('active');
      scrollTarget = exactStepEl;
    } else {
      const steps = activeChEl.querySelectorAll('.gc-step');
      if (steps.length) {
        let bestStep = null;
        for (const stEl of steps) {
          const s = +stEl.dataset.seg;
          if (s === segVal && stEl.dataset.kind === 'extrude') { bestStep = stEl; break; }
          if (s <= segVal) bestStep = stEl;
        }
        if (bestStep) {
          bestStep.classList.add('active');
          scrollTarget = bestStep;
        }
      }
    }
  }
  if (scrollIntoView && scrollTarget) scrollListChildIntoView(list, scrollTarget);
}

function updateGcodeModeUi() {
  document.querySelectorAll('#gcode-mode-seg .gc-mode-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.gcmode === gcodeMode);
  });
  $('btn-gcode-expand-all')?.classList.toggle('hidden', gcodeMode !== 'plain');
  $('lbl-gcode-moves')?.classList.toggle('hidden', gcodeMode !== 'raw');
  $('gcode-list')?.classList.toggle('raw-mode', gcodeMode === 'raw');
  const expBtn = $('btn-gcode-expand-all');
  if (expBtn && gcodeMode === 'plain') {
    const expandable = gcodeChapters.filter((c) => c.type !== 'setting').length;
    const allOpen = expandable > 0 && gcodeExpandedChapters.size >= expandable;
    expBtn.textContent = allOpen ? 'Collapse' : 'Expand all';
  }
}

const GC_CHEV_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5L10.5 8L6 12.5"/></svg>';

function renderGcodeLines(opts = {}) {
  const list = $('gcode-list');
  const preserveScroll = !!opts.preserveScroll;
  const anchorId = opts.anchorChapterId || null;
  const prevScrollTop = list.scrollTop;
  let anchorOffset = null;
  if (preserveScroll && anchorId) {
    const prevAnchor = list.querySelector(`.gc-chapter[data-cid="${anchorId}"]`);
    if (prevAnchor) {
      anchorOffset = prevAnchor.getBoundingClientRect().top - list.getBoundingClientRect().top;
    }
  }

  list.innerHTML = '';
  gcodeActiveRowEl = null;
  gcodeSelectedTokEl = null;
  if (!gcodeCurrentData || !gcodeCurrentData.lines?.length) {
    gcodeChapters = [];
    updateGcodeDashboard(null);
    updateGcodeModeUi();
    list.innerHTML = '<div class="muted" style="padding:10px">No G-code lines for this layer.</div>';
    return;
  }

  if (gcodeMode === 'raw') {
    updateGcodeModeUi();
    rawVirt.items = gcodeMovesOnly
      ? gcodeCurrentData.lines.filter((it) => it.kind === 'extrude' || it.kind === 'feature')
      : gcodeCurrentData.lines;
    rawVirt.rowH = window.innerWidth <= 900 ? 28 : 22;
    rawVirt.start = -1;
    rawVirt.end = -1;
    const spacer = document.createElement('div');
    spacer.className = 'gc-raw-spacer';
    spacer.style.height = `${rawVirt.items.length * rawVirt.rowH}px`;
    const inner = document.createElement('div');
    inner.className = 'gc-raw-inner';
    spacer.appendChild(inner);
    rawVirt.inner = inner;
    list.appendChild(spacer);
    list.onscroll = () => { if (gcodeMode === 'raw') renderRawViewport(false); };
    if (preserveScroll) {
      list.scrollTop = prevScrollTop;
      highlightGcodeForSeg(activeLayerProg, false);
    } else {
      highlightGcodeForSeg(activeLayerProg, true);
    }
    return;
  }
  rawVirt.inner = null;
  list.onscroll = null;

  // Plain-English Collapsible Chapters Mode
  gcodeChapters = buildGcodeChapters(gcodeCurrentData.lines);
  updateGcodeModeUi();
  const frag = document.createDocumentFragment();

  for (const ch of gcodeChapters) {
    const chEl = document.createElement('div');
    chEl.className = `gc-chapter type-${ch.type}`;
    chEl.dataset.cid = ch.id;
    chEl.dataset.segStart = String(ch.segStart);
    chEl.dataset.segEnd = String(ch.segEnd);
    chEl.dataset.type = ch.type;

    const isOpen = gcodeExpandedChapters.has(ch.id);
    const head = document.createElement('div');
    head.className = 'gc-ch-head';

    if (ch.type === 'stroke') {
      const spTxt = ch.maxSpeed > 0
        ? (Math.abs(ch.maxSpeed - ch.minSpeed) >= 12
          ? `${Math.round(ch.minSpeed)}–${Math.round(ch.maxSpeed)} mm/s`
          : `${Math.round(ch.maxSpeed)} mm/s`)
        : '';
      const subBits = [`${ch.moveCount} ${ch.moveCount === 1 ? 'move' : 'moves'}`];
      if (ch.totalLen >= 0.1) subBits.push(`${ch.totalLen.toFixed(1)} mm`);
      if (spTxt) subBits.push(spTxt);
      head.innerHTML = `
        <span class="gc-ch-chev${isOpen ? ' open' : ''}">${GC_CHEV_SVG}</span>
        <span class="gc-ch-dot" style="background:${featColorForName(ch.feat)}"></span>
        <div class="gc-ch-main">
          <div class="gc-ch-title-row">
            <span class="gc-ch-title">${escHtml(ch.feat)}</span>
            ${ch.hasScarf ? '<span class="gc-scarf-tag">Scarf</span>' : ''}
          </div>
          <div class="gc-ch-sub">${escHtml(subBits.join(' · '))}</div>
        </div>
      `;
    } else if (ch.type === 'move') {
      const icon = ch.tags.has('wipe') || ch.tags.has('retract') ? '↩' : (ch.tags.has('zhop') ? '⤴' : '↗');
      head.innerHTML = `
        <span class="gc-ch-chev${isOpen ? ' open' : ''}">${GC_CHEV_SVG}</span>
        <span class="gc-ch-icon">${icon}</span>
        <div class="gc-ch-main">
          <div class="gc-ch-title-row"><span class="gc-ch-title">${escHtml(summarizeMoveChapter(ch))}</span></div>
          <div class="gc-ch-sub">${ch.items.length} ${ch.items.length === 1 ? 'step' : 'steps'} · no extrusion</div>
        </div>
      `;
    } else if (ch.type === 'ams') {
      const fInfo = resolveSliceFilamentInfo(ch.toFil);
      head.innerHTML = `
        <span class="gc-ch-chev${isOpen ? ' open' : ''}">${GC_CHEV_SVG}</span>
        <span class="gc-ch-dot" style="background:${fInfo?.hex || '#c586ff'}"></span>
        <div class="gc-ch-main">
          <div class="gc-ch-title-row"><span class="gc-ch-title">AMS Swap → ${escHtml(fInfo?.label || `Filament #${(ch.toFil ?? 0) + 1}`)}</span></div>
          <div class="gc-ch-sub">${ch.items.length} ${ch.items.length === 1 ? 'step' : 'steps'} · cut, flush &amp; wipe</div>
        </div>
      `;
    } else {
      const icon = ch.tag === 'fan' ? '🌀' : '🌡';
      head.innerHTML = `
        <span class="gc-ch-chev empty"></span>
        <span class="gc-ch-icon">${icon}</span>
        <div class="gc-ch-main">
          <div class="gc-ch-title-row"><span class="gc-ch-title">${escHtml(ch.title)}</span></div>
          ${ch.sub ? `<div class="gc-ch-sub">${escHtml(ch.sub)}</div>` : ''}
        </div>
      `;
    }

    head.onclick = (e) => {
      // Clicking the disclosure chevron directly toggles the drawer in-place without jumping scroll
      if (ch.type !== 'setting' && e.target.closest('.gc-ch-chev')) {
        if (gcodeExpandedChapters.has(ch.id)) {
          gcodeExpandedChapters.delete(ch.id);
          if (gcodeAutoOpenedChapterId === ch.id) gcodeAutoOpenedChapterId = null;
        } else {
          gcodeExpandedChapters.add(ch.id);
        }
        renderGcodeLines({ preserveScroll: true, anchorChapterId: ch.id });
        return;
      }
      // Clicking the chapter body ALWAYS moves the nozzle & timeline to the start of this chapter!
      const firstItem = ch.items.find((it) => it.plain) || ch.items[0];
      if (!firstItem) return;
      const alreadyOnThisCh = activeGcodeLineLn != null && ch.items.some((it) => it.ln === activeGcodeLineLn);
      if (ch.type !== 'setting' && alreadyOnThisCh && gcodeExpandedChapters.has(ch.id)) {
        gcodeExpandedChapters.delete(ch.id);
        if (gcodeAutoOpenedChapterId === ch.id) gcodeAutoOpenedChapterId = null;
        renderGcodeLines({ preserveScroll: true, anchorChapterId: ch.id });
        return;
      }
      activeGcodeLineLn = firstItem.ln;
      updateGcodeDashboard(firstItem);
      setLayerProgression(firstItem.seg, { fromGcodeClick: true, trackNozzle: true, nozzleItem: firstItem });
      if (ch.type !== 'setting' && !gcodeExpandedChapters.has(ch.id)) {
        if (gcodeAutoOpenedChapterId && gcodeAutoOpenedChapterId !== ch.id) {
          gcodeExpandedChapters.delete(gcodeAutoOpenedChapterId);
        }
        gcodeExpandedChapters.add(ch.id);
        gcodeAutoOpenedChapterId = ch.id;
        renderGcodeLines({ preserveScroll: true, anchorChapterId: ch.id });
      } else {
        highlightGcodeForSeg(firstItem.seg, false, firstItem.ln);
      }
    };
    chEl.appendChild(head);

    if (isOpen && ch.type !== 'setting') {
      const body = document.createElement('div');
      body.className = 'gc-ch-body';
      // Window giant chapters (>180 steps, e.g. dense 5,000-move infill!) around the active step so DOM stays ultra-fast!
      const validItems = ch.items.filter((it) => it.plain);
      const MAX_WIN = 180;
      let winStart = 0;
      let winEnd = validItems.length;
      if (validItems.length > MAX_WIN && !ch._showAllSteps) {
        let centerIdx = 0;
        if (activeGcodeLineLn != null) {
          const found = validItems.findIndex((it) => it.ln === activeGcodeLineLn);
          if (found >= 0) centerIdx = found;
        } else if (activeLayerProg >= ch.segStart && activeLayerProg <= ch.segEnd) {
          const found = validItems.findIndex((it) => it.seg >= activeLayerProg);
          if (found >= 0) centerIdx = found;
        }
        winStart = Math.max(0, centerIdx - Math.floor(MAX_WIN * 0.4));
        winEnd = Math.min(validItems.length, winStart + MAX_WIN);
        winStart = Math.max(0, winEnd - MAX_WIN);
      }
      if (winStart > 0) {
        const btnPrev = document.createElement('button');
        btnPrev.type = 'button';
        btnPrev.className = 'gc-more-btn';
        btnPrev.textContent = `Show all ${validItems.length.toLocaleString()} steps (${winStart} earlier hidden)`;
        btnPrev.onclick = (e) => {
          e.stopPropagation();
          ch._showAllSteps = true;
          renderGcodeLines({ preserveScroll: true, anchorChapterId: ch.id });
        };
        body.appendChild(btnPrev);
      }
      for (let wi = winStart; wi < winEnd; wi++) {
        const item = validItems[wi];
        const stEl = document.createElement('div');
        stEl.className = `gc-step tag-${item.tag || item.kind}`;
        stEl.dataset.ln = String(item.ln);
        stEl.dataset.seg = String(item.seg);
        stEl.dataset.kind = item.kind;
        stEl.innerHTML = `
          <div class="gc-step-top">
            <span class="gc-step-title">${escHtml(item.plain)}</span>
            <span class="gc-step-ln">#${item.ln}</span>
          </div>
          ${item.sub ? `<div class="gc-step-sub">${escHtml(item.sub)}</div>` : ''}
          <div class="gc-step-raw hidden">${escHtml(item.text)}</div>
        `;
        stEl.onclick = (e) => {
          e.stopPropagation();
          const rawEl = stEl.querySelector('.gc-step-raw');
          if (rawEl) rawEl.classList.toggle('hidden');
          activeGcodeLineLn = item.ln;
          updateGcodeDashboard(item);
          setLayerProgression(item.seg, { fromGcodeClick: true, trackNozzle: true, nozzleItem: item });
          highlightGcodeForSeg(item.seg, false, item.ln);
        };
        body.appendChild(stEl);
      }
      if (winEnd < validItems.length) {
        const btnMore = document.createElement('button');
        btnMore.type = 'button';
        btnMore.className = 'gc-more-btn';
        btnMore.textContent = `Show remaining ${(validItems.length - winEnd).toLocaleString()} steps`;
        btnMore.onclick = (e) => {
          e.stopPropagation();
          ch._showAllSteps = true;
          renderGcodeLines({ preserveScroll: true, anchorChapterId: ch.id });
        };
        body.appendChild(btnMore);
      }
      chEl.appendChild(body);
    }

    frag.appendChild(chEl);
  }

  list.appendChild(frag);
  if (preserveScroll) {
    list.scrollTop = prevScrollTop;
    if (anchorId && anchorOffset !== null) {
      const newAnchor = list.querySelector(`.gc-chapter[data-cid="${anchorId}"]`);
      if (newAnchor) {
        const curOffset = newAnchor.getBoundingClientRect().top - list.getBoundingClientRect().top;
        list.scrollTop += (curOffset - anchorOffset);
      }
    }
    highlightGcodeForSeg(activeLayerProg, false);
  } else {
    highlightGcodeForSeg(activeLayerProg, true);
  }
}

async function loadGcodeForActiveLayer() {
  if (!gcodeOpen || !sliceMeta) return;
  const layers = getLayerList();
  const lay = layers[activeLayerIdx];
  if (!lay) return;
  const startPlateKey = loadedPlateKey;
  const ck = `${startPlateKey}|${lay.layer}`;
  gcodeExpandedChapters.clear();
  gcodeAutoOpenedChapterId = null;
  activeGcodeLineLn = null;
  if (gcodeCache.has(ck)) {
    gcodeCurrentData = gcodeCache.get(ck);
    renderGcodeLines();
    return;
  }
  $('gcode-list').innerHTML = '<div class="muted" style="padding:10px">Loading G-code...</div>';
  const r = await fetch(`/api/slice/layer/${lay.layer}/gcode`);
  if (!r.ok || loadedPlateKey !== startPlateKey) {
    if (loadedPlateKey === startPlateKey) $('gcode-list').innerHTML = '<div class="muted" style="padding:10px">G-code unavailable for this layer.</div>';
    return;
  }
  const data = await r.json();
  if (loadedPlateKey !== startPlateKey) return;
  if (Array.isArray(data?.lines)) {
    for (let i = 0; i < data.lines.length; i++) data.lines[i]._idx = i;
  }
  gcodeCache.set(ck, data);
  // Guard in case user scrubbed to another layer while fetching
  if (getLayerList()[activeLayerIdx]?.layer !== lay.layer) return;
  gcodeCurrentData = data;
  renderGcodeLines();
}

function getSteppableGcodeItems() {
  if (!gcodeCurrentData?.lines?.length) return [];
  if (gcodeMode === 'raw') {
    return gcodeCurrentData.lines
      .filter((it) => !gcodeMovesOnly || it.kind === 'extrude' || it.kind === 'feature')
      .map((item) => ({ item, ch: null }));
  }
  if (!gcodeChapters.length) gcodeChapters = buildGcodeChapters(gcodeCurrentData.lines);
  const out = [];
  for (const ch of gcodeChapters) {
    for (const item of ch.items) {
      if (item.plain) out.push({ item, ch });
    }
  }
  return out;
}

async function stepGcode(delta) {
  if (!gcodeOpen) {
    setLayerProgression(activeLayerProg + delta, { trackNozzle: true });
    return;
  }
  if (!gcodeCurrentData) await loadGcodeForActiveLayer();
  const steps = getSteppableGcodeItems();
  const layers = getLayerList();
  if (!steps.length) return;

  let curIdx = -1;
  if (activeGcodeLineLn != null) {
    curIdx = steps.findIndex((s) => s.item.ln === activeGcodeLineLn);
  }
  if (curIdx < 0) {
    const matched = findLineForSeg(activeLayerProg);
    if (matched) curIdx = steps.findIndex((s) => s.item.ln === matched.ln);
    if (curIdx < 0) {
      curIdx = steps.findIndex((s) => s.item.seg >= activeLayerProg);
      if (curIdx < 0) curIdx = steps.length - 1;
    }
  }

  const nextIdx = curIdx + (delta >= 0 ? 1 : -1);
  // Seamless cross-layer stepping when stepping past the end or before the start of a layer!
  if (nextIdx >= steps.length) {
    if (activeLayerIdx + 1 < layers.length) {
      await setActiveLayerIndex(activeLayerIdx + 1, { prog: 0 });
      await loadGcodeForActiveLayer();
      const nextSteps = getSteppableGcodeItems();
      if (nextSteps.length) {
        const first = nextSteps[0];
        activeGcodeLineLn = first.item.ln;
        if (gcodeMode === 'plain' && first.ch && first.ch.type !== 'setting') {
          gcodeExpandedChapters.add(first.ch.id);
          gcodeAutoOpenedChapterId = first.ch.id;
          renderGcodeLines();
        }
        updateGcodeDashboard(first.item);
        setLayerProgression(first.item.seg, { fromGcodeClick: true, trackNozzle: true, nozzleItem: first.item });
        highlightGcodeForSeg(first.item.seg, true, first.item.ln);
      }
      toast(`Layer ${layers[activeLayerIdx].layer}`, 1100);
    } else {
      toast('End of print', 1100);
    }
    return;
  }
  if (nextIdx < 0) {
    if (activeLayerIdx > 0) {
      await setActiveLayerIndex(activeLayerIdx - 1);
      await loadGcodeForActiveLayer();
      const prevSteps = getSteppableGcodeItems();
      if (prevSteps.length) {
        const last = prevSteps[prevSteps.length - 1];
        activeGcodeLineLn = last.item.ln;
        if (gcodeMode === 'plain' && last.ch && last.ch.type !== 'setting') {
          gcodeExpandedChapters.add(last.ch.id);
          gcodeAutoOpenedChapterId = last.ch.id;
          renderGcodeLines();
        }
        updateGcodeDashboard(last.item);
        setLayerProgression(last.item.seg, { fromGcodeClick: true, trackNozzle: true, nozzleItem: last.item });
        highlightGcodeForSeg(last.item.seg, true, last.item.ln);
      }
      toast(`Layer ${layers[activeLayerIdx].layer}`, 1100);
    } else {
      toast('Start of print', 1100);
    }
    return;
  }

  const target = steps[nextIdx];
  activeGcodeLineLn = target.item.ln;
  gcodeGlossDismissed = false;
  if (gcodeMode === 'plain' && target.ch && target.ch.type !== 'setting') {
    if (!gcodeExpandedChapters.has(target.ch.id)) {
      if (gcodeAutoOpenedChapterId && gcodeAutoOpenedChapterId !== target.ch.id) {
        gcodeExpandedChapters.delete(gcodeAutoOpenedChapterId);
      }
      gcodeExpandedChapters.add(target.ch.id);
      gcodeAutoOpenedChapterId = target.ch.id;
      renderGcodeLines({ preserveScroll: true });
    }
  }
  updateGcodeDashboard(target.item);
  setLayerProgression(target.item.seg, { fromGcodeClick: true, trackNozzle: true, nozzleItem: target.item });
  highlightGcodeForSeg(target.item.seg, true, target.item.ln);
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
  if (gcodeOpen && !$('gcode-panel')?.classList.contains('hidden')) {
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

function buildTransitionTrailForItem(item) {
  if (!item || !Array.isArray(item.pos) || !gcodeCurrentData?.lines?.length) return null;
  const tag = item.tag || item.kind;
  if (tag !== 'wipe' && tag !== 'zhop' && tag !== 'travel' && tag !== 'ams') return null;
  const lines = gcodeCurrentData.lines;
  const idx = typeof item._idx === 'number' ? item._idx : lines.findIndex((l) => l.ln === item.ln);
  if (idx <= 0) return null;
  for (let k = idx - 1; k >= 0; k--) {
    const prev = lines[k];
    if (Array.isArray(prev.pos) && prev.pos.length >= 3) {
      const d = Math.hypot(item.pos[0] - prev.pos[0], item.pos[1] - prev.pos[1], item.pos[2] - prev.pos[2]);
      if (d > 0.05) return [prev.pos, item.pos];
      return null;
    }
  }
  return null;
}

function setLayerProgression(segVal, opts = {}) {
  const prevProg = activeLayerProg;
  activeLayerProg = Math.max(0, Math.min(activeLayerSegMax, Math.round(segVal)));
  if (!opts.fromGcodeClick) activeGcodeLineLn = null;
  renderProgTrack();
  if (printView.slice3d) {
    const ni = opts.nozzleItem || null;
    if (ni) {
      printView._nozzlePoseOverride = {
        pos: ni.pos || null,
        retracted: !!ni.ret,
        forceVisible: true,
        tag: ni.tag || ni.kind || '',
        trail: buildTransitionTrailForItem(ni),
      };
    } else {
      printView._nozzlePoseOverride = null;
    }
    printView.setSlice3DLayerIndex(activeLayerIdx, activeLayerProg);
    if (opts.trackNozzle) {
      const dirSign = activeLayerProg < prevProg ? -1 : 1;
      printView.panToNozzle(activeLayerIdx, activeLayerProg, {
        dirSign,
        overridePosMm: ni?.pos || null,
      });
    }
  }
  if (!opts.fromGcodeClick) highlightGcodeForSeg(activeLayerProg, true);
  renderContextChip();
  if (opts.sync !== false) {
    pushStateDebounced({ seg_in_layer: activeLayerProg < activeLayerSegMax ? activeLayerProg : null }, 250);
  }
}

// Precision Vertical Layer Scrubber (dual-handle min/max range + adaptive gears!)
const vLayerScrub = {
  dragging: false,
  which: 'top', // 'top' (active layer) | 'min' (bottom cut)
  hovering: false,
  flash: false,
  flashTimer: null,
  fineVal: 0,
  lastY: 0,
  anchorX: 0,
  pullPx: 0,
  isFine: false,
  gearLabel: '',
};

function flashVLayerTooltip(ms = 1300) {
  vLayerScrub.flash = true;
  clearTimeout(vLayerScrub.flashTimer);
  renderVLayerTrack();
  vLayerScrub.flashTimer = setTimeout(() => {
    vLayerScrub.flash = false;
    renderVLayerTrack();
  }, ms);
}

function resetVLayerZoom() {
  vLayerScrub.pullPx = 0;
  vLayerScrub.isFine = false;
  vLayerScrub.gearLabel = '';
}

function renderVLayerPinTicks() {
  const host = $('v-layer-pin-ticks');
  if (!host) return;
  host.innerHTML = '';
  const layers = getLayerList();
  const maxIdx = layers.length - 1;
  if (maxIdx <= 0) return;
  const activePl = state?.active_plate_id;
  const layerMap = new Map(); // layerNum -> 'human' | 'agent'
  for (const pin of state?.pins || []) {
    if (pin.mode !== 'print' && pin.mode !== 'slice') continue;
    if (pin.plate_id && activePl && pin.plate_id !== activePl) continue;
    if (pin.layer == null) continue;
    if (!layerMap.has(pin.layer) || pin.author === 'human') {
      layerMap.set(pin.layer, pin.author === 'agent' ? 'agent' : 'human');
    }
  }
  for (const [ln, author] of layerMap.entries()) {
    const idx = layers.findIndex((l) => l.layer === ln);
    if (idx < 0) continue;
    const pct = Math.max(0, Math.min(100, (idx / maxIdx) * 100));
    const tick = document.createElement('div');
    tick.className = `v-layer-pin-tick${author === 'agent' ? ' agent' : ''}`;
    tick.style.bottom = `${pct.toFixed(3)}%`;
    host.appendChild(tick);
  }
}

function renderVLayerTrack() {
  const layers = getLayerList();
  const maxIdx = Math.max(0, layers.length - 1);
  const isSingle = BELOW_MODES[belowModeIdx]?.id === 'single';
  const clampedTop = Math.max(0, Math.min(maxIdx, activeLayerIdx));
  const clampedMin = isSingle ? 0 : Math.max(0, Math.min(clampedTop, activeMinLayerIdx));
  const topPct = maxIdx <= 0 ? 100 : (clampedTop / maxIdx) * 100;
  const minPct = maxIdx <= 0 ? 0 : (clampedMin / maxIdx) * 100;
  const fill = $('v-layer-fill');
  const thumb = $('v-layer-thumb');
  const thumbMin = $('v-layer-thumb-min');
  if (fill) {
    fill.style.bottom = `${minPct.toFixed(3)}%`;
    fill.style.height = `${Math.max(0, topPct - minPct).toFixed(3)}%`;
  }
  if (thumb) {
    thumb.style.bottom = `${topPct.toFixed(3)}%`;
    thumb.classList.toggle('is-active-handle', vLayerScrub.which !== 'min');
  }
  if (thumbMin) {
    thumbMin.style.bottom = `${minPct.toFixed(3)}%`;
    thumbMin.classList.toggle('hidden', isSingle || maxIdx <= 0);
    thumbMin.classList.toggle('is-active-handle', vLayerScrub.which === 'min');
  }

  const isFine = vLayerScrub.dragging && vLayerScrub.isFine;
  const railEl = $('slice-v-rail');
  railEl?.classList.toggle('is-zoomed', isFine);
  railEl?.classList.toggle('single-layer', isSingle);

  const tether = $('v-layer-tether');
  const badge = $('v-layer-badge');
  if (!tether || !badge) return;
  const lay = layers[clampedTop];
  const minLay = layers[clampedMin];
  const last = layers[maxIdx];
  const editingMin = vLayerScrub.dragging && vLayerScrub.which === 'min' && !isSingle;
  const focusPct = editingMin ? minPct : topPct;
  const lbl = editingMin
    ? `Cut L${minLay?.layer ?? 1}–${lay?.layer ?? 1}`
    : ((!isSingle && clampedMin > 0 && minLay && lay)
      ? `L${minLay.layer}–${lay.layer} / ${last?.layer ?? layers.length}`
      : (lay ? `L${lay.layer} / ${last?.layer ?? layers.length}` : 'L1'));

  const isMob = isMobileViewport();
  if (isFine) {
    const clampedPull = Math.min(170, vLayerScrub.pullPx);
    tether.style.bottom = `${focusPct.toFixed(3)}%`;
    tether.style.width = `${Math.round(clampedPull)}px`;
    tether.classList.remove('hidden');
    badge.textContent = `${vLayerScrub.gearLabel} · ${lbl}`;
    badge.style.bottom = `${Math.max(8, Math.min(92, focusPct)).toFixed(2)}%`;
    badge.style.right = `${Math.round(clampedPull + (isMob ? 58 : 24))}px`;
    badge.classList.remove('hidden');
  } else if (vLayerScrub.dragging || vLayerScrub.flash || (!isMob && vLayerScrub.hovering)) {
    tether.classList.add('hidden');
    badge.textContent = lbl;
    badge.style.bottom = `${Math.max(6, Math.min(94, focusPct)).toFixed(2)}%`;
    badge.style.right = isMob ? '66px' : '';
    badge.classList.remove('hidden');
  } else {
    tether.classList.add('hidden');
    badge.classList.add('hidden');
  }
}

function setMinLayerIndex(minIdx) {
  const layers = getLayerList();
  if (!layers.length) return;
  const clamped = Math.max(0, Math.min(activeLayerIdx, Math.round(minIdx || 0)));
  activeMinLayerIdx = clamped;
  if (printView.slice3d) {
    printView.setSlice3DMinLayerIndex(clamped);
    scheduleRegionPatchFetch(200);
  }
  updateLayerReadouts();
  renderVLayerTrack();
}

function scheduleRegionPatchFetch(delayMs = 180) {
  clearTimeout(regionPatchTimer);
  if (regionPatchAbort) {
    try { regionPatchAbort.abort(); } catch (_) {}
    regionPatchAbort = null;
  }
  if (!printView.slice3d?.hdr?.simplified || state?.world !== 'print' || state?.plate_view === '3d_model') {
    printView.clearRegionPatch?.();
    return;
  }
  const mySeq = ++regionPatchSeq;
  regionPatchTimer = setTimeout(async () => {
    if (mySeq !== regionPatchSeq || !printView.slice3d?.hdr?.simplified) return;
    const q = printView.getVisibleSliceRegionQuery?.();
    if (!q) {
      printView.clearRegionPatch?.();
      return;
    }
    if (printView.isRegionPatchCovering?.(q)) return;
    const isMob = typeof window !== 'undefined' && window.innerWidth <= 900;
    const maxSegs = isMob ? 150000 : 320000;
    const camQs = (q.camPos && q.camDir)
      ? `&cx=${q.camPos[0]}&cy=${q.camPos[1]}&cz=${q.camPos[2]}&dx=${q.camDir[0]}&dy=${q.camDir[1]}&dz=${q.camDir[2]}`
        + ((q.camRight && q.camUp) ? `&rx=${q.camRight[0]}&ry=${q.camRight[1]}&rz=${q.camRight[2]}&ux=${q.camUp[0]}&uy=${q.camUp[1]}&uz=${q.camUp[2]}&fov=${q.fov}&asp=${q.aspect}` : '')
        + (q.near > 0 ? `&near=${q.near}` : '')
      : '';
    const url = `/api/slice/region?x0=${q.x0}&y0=${q.y0}&x1=${q.x1}&y1=${q.y1}&lmin=${q.lmin}&lmax=${q.lmax}&interior=${q.includeInterior ? 1 : 0}&max_segs=${maxSegs}${camQs}`;
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    regionPatchAbort = ac;
    try {
      const r = await fetch(url, ac ? { signal: ac.signal } : undefined);
      if (!r.ok || mySeq !== regionPatchSeq) return;
      const ab = await r.arrayBuffer();
      if (mySeq !== regionPatchSeq || !printView.slice3d) return;
      printView.applyRegionPatch3D(ab, { camPos: q.camPos || null, camDir: q.camDir || null, visSpan: q.visSpan || null, near: q.near ?? null });
    } catch (_) {
      // Ignore abort / transient errors
    } finally {
      if (regionPatchAbort === ac) regionPatchAbort = null;
    }
  }, delayMs);
}

function scheduleRawActiveLayerFetch(lay, immediate = false) {
  clearTimeout(rawLayerFetchTimer);
  if (!lay || !printView.slice3d?.hdr?.simplified) return;
  const cacheKey = `${rawLayerCacheKey}|${lay.layer}`;
  const applyBuf = (ab) => {
    const curLay = getLayerList()[activeLayerIdx];
    if (!curLay || curLay.layer !== lay.layer || !printView.slice3d) return;
    const res = printView.applyRawActiveLayer3D(lay.layer, ab);
    if (res) {
      activeLayerSegMax = res.count;
      activeLayerProg = res.segInLayer;
      paintProgMinimap();
      renderProgTrack();
      renderContextChip();
    }
  };
  const prefetchNeighbors = (centerIdx) => {
    const list = getLayerList();
    const myKey = rawLayerCacheKey;
    for (const delta of [-1, -2, 1]) {
      const ni = centerIdx + delta;
      if (ni < 0 || ni >= list.length) continue;
      const nlay = list[ni];
      const nck = `${myKey}|${nlay.layer}`;
      if (rawLayerCache.has(nck)) continue;
      fetch(`/api/slice/layer/${encodeURIComponent(nlay.layer)}/3d`)
        .then((r) => (r.ok ? r.arrayBuffer() : null))
        .then((ab) => {
          if (!ab || myKey !== rawLayerCacheKey) return;
          if (rawLayerCache.size >= 48) {
            const oldest = rawLayerCache.keys().next().value;
            if (oldest != null) rawLayerCache.delete(oldest);
          }
          rawLayerCache.set(nck, ab);
        })
        .catch((err) => { console.warn('loadPrintWorld failed:', err); });
    }
  };
  if (rawLayerCache.has(cacheKey)) {
    applyBuf(rawLayerCache.get(cacheKey));
    prefetchNeighbors(activeLayerIdx);
    return;
  }
  const mySeq = ++rawLayerFetchSeq;
  const myKey = rawLayerCacheKey;
  const run = async () => {
    try {
      const r = await fetch(`/api/slice/layer/${encodeURIComponent(lay.layer)}/3d`);
      if (!r.ok || mySeq !== rawLayerFetchSeq || myKey !== rawLayerCacheKey) return;
      const ab = await r.arrayBuffer();
      if (mySeq !== rawLayerFetchSeq || myKey !== rawLayerCacheKey) return;
      if (rawLayerCache.size >= 48) {
        const oldest = rawLayerCache.keys().next().value;
        if (oldest != null) rawLayerCache.delete(oldest);
      }
      rawLayerCache.set(cacheKey, ab);
      applyBuf(ab);
      prefetchNeighbors(activeLayerIdx);
    } catch (_) {}
  };
  if (immediate) run();
  else rawLayerFetchTimer = setTimeout(run, 90);
}

async function setActiveLayerIndex(idx, opts = {}) {
  const layers = getLayerList();
  if (!layers.length) return;
  activeLayerIdx = Math.max(0, Math.min(layers.length - 1, idx));
  if (activeMinLayerIdx > activeLayerIdx) {
    activeMinLayerIdx = activeLayerIdx;
  }
  const lay = layers[activeLayerIdx];
  updateLayerReadouts();
  renderVLayerTrack();

  activeLayerSegMax = lay.count || 0;
  activeLayerProg = opts.prog != null ? Math.max(0, Math.min(activeLayerSegMax, opts.prog)) : activeLayerSegMax;
  resetProgZoom();
  paintProgMinimap();
  renderProgTrack();

  if (printView.slice3d) {
    printView.setSlice3DLayerIndex(activeLayerIdx, activeLayerProg, { avoidClipping: opts.avoidClipping !== false });
    if (printView.slice3d.hdr?.simplified) {
      scheduleRawActiveLayerFetch(lay, Boolean(opts.immediateRaw || gcodeOpen));
      scheduleRegionPatchFetch(220);
    }
  }
  if (gcodeOpen) loadGcodeForActiveLayer();
  renderContextChip();
  if (opts.sync !== false) {
    pushStateDebounced({ layer: lay.layer, seg_in_layer: activeLayerProg < activeLayerSegMax ? activeLayerProg : null });
  }
}

function setGcodeOpen(open, sync = true) {
  const canOpen = !!(state?.world === 'print' && sliceMeta);
  gcodeOpen = !!open && canOpen;
  $('gcode-panel').classList.toggle('hidden', !gcodeOpen);
  $('stage').classList.toggle('gcode-open', gcodeOpen);
  $('btn-gcode-toggle').classList.toggle('active', gcodeOpen);
  printView.setNozzleKeepVisibleAtEnd(gcodeOpen);
  if (!gcodeOpen) printView.setNozzlePose(null);
  if (gcodeOpen) loadGcodeForActiveLayer();
  if (sync) pushState({ gcode_open: gcodeOpen });
  // Floating overlay never resizes WebGL canvas — repaint timeline minimap & keep Safari full-bleed intact
  setTimeout(() => {
    syncViewportHeight();
    if (state?.world === 'print' && printView.slice3d) paintProgMinimap();
  }, 180);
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
    paintProgMinimap();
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
    paintProgMinimap();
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
  updateLayerReadouts();
  renderVLayerTrack();
  scheduleRegionPatchFetch(140);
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
  const showGcode = showSlicerRails && !railsPending && gcodeOpen;
  $('gcode-panel').classList.toggle('hidden', !showGcode);
  $('stage').classList.toggle('gcode-open', showGcode);
  $('btn-gcode-toggle').classList.toggle('active', showGcode);
}

let viewNavSeq = 0;

async function refreshActivePlateViolations(plateId = null) {
  const pid = plateId || state?.active_plate_id;
  if (!pid || state?.world !== 'print' || state?.plate_view !== '3d_model') return;
  try {
    const vr = await fetch(`/api/plates/violations?plate_id=${encodeURIComponent(pid)}`);
    if (!vr.ok) return;
    const vd = await vr.json();
    if (state?.active_plate_id !== pid || state?.world !== 'print' || state?.plate_view !== '3d_model') return;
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

    enterPrintViewSkeleton('3d_sliced', {
      showCard: needWork,
      title: cardTitle,
      pct: 12,
      sub: cardSub,
    });

    if (!needWork) {
      if (printView.slice3d) {
        printView.setSlice3DLayerIndex(activeLayerIdx, activeLayerProg);
        updateLayerReadouts();
        updateProgReadout();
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
        printView.setSlice3DLayerIndex(activeLayerIdx, activeLayerProg);
        updateLayerReadouts();
        updateProgReadout();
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
    const cpEl = $('canvas-progress');
    if (cpEl && cpEl.dataset.owner === 'load') delete cpEl.dataset.owner;
    printUI?.autoSliceForSlicedTab();
    if (sync) pushState({ world: state.world, plate_view: '3d_sliced' });
    return;
  }

  // Switching to Model view: instant frame-1 navigation; hydrate deferred CAD mesh on-canvas if needed!
  const needMeshHydrate = Boolean(printMeta && printView.partMeshes.size === 0 && (printMeta.parts || []).length > 0);
  const activePl = (state.plates || []).find((p) => p.id === state.active_plate_id);
  const plTitle = activePl?.name ? `Loading ${activePl.name}…` : 'Loading Print Plate…';
  if (!needMeshHydrate) {
    hideLoading({ immediate: true });
  }
  enterPrintViewSkeleton('3d_model', {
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

  closePopover();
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
  renderSelectedPartControls();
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
  renderColorGroups();
  renderPartList();
  renderSelectedPartControls();
}

let printLoadSeq = 0;
let printLoadAbort = null;
let loadedSliceCacheKey = null;

async function loadPrintWorld(st, plateKey, { showUi = true, forceMesh = false, forceSlice = false } = {}) {
  // Deduplicate concurrent loads for the exact same plateKey + mode request
  const dedupKey = `${plateKey}|m${forceMesh ? 1 : 0}|s${forceSlice ? 1 : 0}`;
  if (inFlightPrintLoad && inFlightPrintLoad.key === dedupKey) {
    return inFlightPrintLoad.promise;
  }
  const prevPidBeforeLoad = loadedPlateKey ? loadedPlateKey.split('|')[0] : null;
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
      activeGcodeLineLn = null;
      gcodeCurrentData = null;
      if (!samePlateReload) gcodeCache.clear();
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
      const pmKey = sig ? `print_meta:${CACHE_SCHEMA_VER}:${sig}` : '';
      pm = await cachedJson(pmKey, `/api/print/meta${plQuery}`, sig, loadSig);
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
    if (targetSavedCam && (!samePlateReload || (!reuseMesh && !canSyncLayoutOnly && wantMeshNow))) {
      printView.setCameraState(targetSavedCam);
    }

    let showedMeshReloadBar = false;
    if (canSyncLayoutOnly) {
      // Geometry is immutable (geometry_sig unchanged): deterministically sync absolute poses & visibility
      // from 2 KB metadata in <1 ms instead of re-downloading 30+ MB of unchanged triangles!
      printView.syncPartMetadata(pm);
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
        }, fetchPart, { skipFit: Boolean(targetSavedCam) });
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
      gcodeCurrentData = null;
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
      }
      if (ab) {
        if (showUi) showLoading('Building 3D Layers…', 84, 'Generating filament beads');
        setTelemetryBreadcrumb({ plate_id: st.active_plate_id || '', phase: 'building_slice_3d' });
        rawLayerCache.clear();
        rawLayerCacheKey = sliceSig || plateKey || '';
        clearTimeout(rawLayerFetchTimer);
        const hdr = printView.loadSlice3D(ab, { skipFit: Boolean(targetSavedCam) });
        loadedSliceCacheKey = sliceSig || null;
        const maxIdx = Math.max(0, (hdr.layers?.length || 1) - 1);
        const savedIdx = st.layer != null ? hdr.layers.findIndex((l) => l.layer === st.layer) : -1;
        activeLayerIdx = savedIdx >= 0 ? savedIdx : maxIdx;
        activeMinLayerIdx = 0;
        const curLay = hdr.layers?.[activeLayerIdx];
        activeLayerSegMax = curLay?.count || 0;
        activeLayerProg = (st.seg_in_layer != null && st.seg_in_layer >= 0 && st.seg_in_layer <= activeLayerSegMax)
          ? st.seg_in_layer : activeLayerSegMax;
        setSeamsVisible(typeof st.show_seams === 'boolean' ? st.show_seams : true, false);
        setSliceColorMode(st.color_mode || 'feature', false);
        setBelowLayerMode(st.below_mode === 'single' ? 'single' : 'solid', false, false);
        printView.setSlice3DMinLayerIndex(0, { avoidClipping: false });
        printView.setSlice3DLayerIndex(activeLayerIdx, activeLayerProg, { avoidClipping: false });
        if (hdr.simplified && curLay) {
          scheduleRawActiveLayerFetch(curLay, true);
        }
        resetProgZoom();
        resetVLayerZoom();
        updateLayerReadouts();
        renderVLayerTrack();
        requestAnimationFrame(() => { paintProgMinimap(); renderProgTrack(); });
        if (typeof st.gcode_open === 'boolean') setGcodeOpen(st.gcode_open, false);
        else if (gcodeOpen) loadGcodeForActiveLayer();
      }
    }
    if (mySeq !== printLoadSeq) return false;
    plateSwitchPending = false;
    updatePlateViewControls();
    if (!samePlateReload || (!reuseMesh && wantMeshNow)) {
      const savedPrintCam = preservedCam || (st.camera_print?.pos ? st.camera_print : (st.world === 'print' && st.camera_3d?.pos ? st.camera_3d : null));
      if (savedPrintCam) {
        printView.setCameraState(savedPrintCam);
      } else {
        printView.fitCamera('iso', false);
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
  if (st?.version != null && st.version === lastHandledLoadedVersion) {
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
  if (wasWaitingSliced && (st?.has_slice || pendingPlateEditPromise)) {
    // Preserve Sliced tab (never let server's stale plate_view='3d_model' bump back out of Sliced!)
    st = { ...st, plate_view: '3d_sliced' };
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
    closePopover();
    closeColorMenu();
    state = st;
    optimisticPlateCanUndo = false;
    updateUndoRedoBtns();
    renderSaveStatusBar();
    closePinPopover();
    // Refresh Left Panel IMMEDIATELY on state arrival so panel UI never lags behind heavy 3D canvas loading!
    renderPlateList();

    const needAsm = st.has_assembly_world && st.assembly_file !== loadedAsmFile;
    const plateKey = buildPlateKey(st);
    const needPrint = st.has_print_world && plateKey !== loadedPlateKey;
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
      const bootCam = targetWorld === 'print'
        ? (st.camera_print?.pos ? st.camera_print : (st.camera_3d?.pos ? st.camera_3d : null))
        : (st.camera_assembly?.pos ? st.camera_assembly : null);
      if (targetWorld === 'print' && bootCam) printView.setCameraState(bootCam);
      if (targetWorld === 'assembly' && bootCam) asmView.setCameraState(bootCam);
      await switchWorld(targetWorld, false, { skipLoad: true });
      dismissLaunchCurtain();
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
      if (idx >= 0) await setActiveLayerIndex(idx, { sync: false });
      const cm3d = st?.color_mode || (f.category === 'SPEED_JUMP' ? 'speed' : (f.category === 'SEAM_GAP' ? 'seam' : 'feature'));
      setSliceColorMode(cm3d, false);
      printView.setHighlightedFinding(f);
      paintProgMinimap();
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
      setPartCategory(isPartPrinted(part) ? 'printed' : 'hardware');
      asmView.selectParts([part.id]);
      renderColorGroups();
      renderPartList();
      renderSelectedPartControls();
      asmView.frameSelection(true);
      return;
    }
  }
  if (state?.world === 'print' && printView.slice3d) {
    if (focus.layer != null && sliceMeta) {
      const idx = sliceMeta.layers.indexOf(focus.layer);
      if (idx >= 0) await setActiveLayerIndex(idx, { sync: false, prog: focus.seg ?? undefined, avoidClipping: false });
    }
    if (focus.seg != null) {
      setLayerProgression(focus.seg);
      printView.focusSliceMove(activeLayerIdx, focus.seg, focus.radius || 14, true);
      return;
    }
    if (focus.seam) {
      setSeamsVisible(true);
      printView.focusSliceSeam(activeLayerIdx, focus.seam_index || 0, focus.radius || 12, true);
      return;
    }
    if (Array.isArray(focus.bbox) && focus.bbox.length === 4) {
      const lay = getLayerList()[activeLayerIdx];
      printView.focusCadBbox(focus.bbox, focus.z ?? lay?.z ?? 0, true);
      return;
    }
  }
  if (Array.isArray(focus.point) && focus.point.length >= 2) {
    const lay = getLayerList()[activeLayerIdx];
    const zVal = focus.point[2] ?? focus.z ?? lay?.z ?? 0;
    active3DView().focusCadPoint(focus.point[0], focus.point[1], zVal, focus.radius || 14, focus.view_dir || null, true);
  }
}

async function applyRemoteState(st) {
  const plateKey = buildPlateKey(st);
  if (!state || st.assembly_file !== loadedAsmFile || plateKey !== loadedPlateKey) {
    await handleLoaded(st);
    return;
  }
  suppressPushDepth += 1;
  try {
    const prevWorld = state.world;
    const prevPv = state.plate_view;
    state = st;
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
        if (idx >= 0 && (idx !== activeLayerIdx || (st.seg_in_layer != null && st.seg_in_layer !== activeLayerProg))) {
          await setActiveLayerIndex(idx, { sync: false, prog: st.seg_in_layer ?? undefined, avoidClipping: false });
        }
      } else if (st.seg_in_layer != null && st.seg_in_layer !== activeLayerProg) {
        setLayerProgression(st.seg_in_layer);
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
      if (typeof st.gcode_open === 'boolean' && gcodeOpen !== st.gcode_open) {
        setGcodeOpen(st.gcode_open);
      }
      if (st.camera_3d?.pos && !st.focus?.seq) {
        printView.setCameraState(st.camera_3d);
      }
      if (st.selection?.finding_id && sliceMeta?.lint?.findings) {
        const f = sliceMeta.lint.findings.find((x) => x.id === st.selection.finding_id);
        if (f && printView.highlightedFinding?.id !== f.id) {
          printView.setHighlightedFinding(f);
          paintProgMinimap();
        }
      } else if (!st.selection?.finding_id && printView.highlightedFinding) {
        printView.setHighlightedFinding(null);
        paintProgMinimap();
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
      renderColorGroups();
      renderPartList();
      renderSelectedPartControls();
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
    curEs.addEventListener('loaded', (e) => {
      if (es !== curEs) return;
      setSyncState('online');
      const payload = JSON.parse(e.data);
      enqueueSseEvent(() => handleLoaded(payload));
    });
    curEs.addEventListener('state', (e) => {
      if (es !== curEs) return;
      setSyncState('online');
      const payload = JSON.parse(e.data);
      enqueueSseEvent(() => applyRemoteState(payload));
    });
    curEs.addEventListener('capture_request', (e) => {
      if (es !== curEs) return;
      handleCaptureRequest(JSON.parse(e.data));
    });
    curEs.addEventListener('slice_progress', (e) => {
      if (es !== curEs) return;
      printUI?.onSliceProgressEvent(JSON.parse(e.data));
    });
    curEs.addEventListener('slice_queue', (e) => {
      if (es !== curEs) return;
      const sq = JSON.parse(e.data);
      if (state) state.slice_queue = sq;
      printUI?.onSliceQueueEvent(sq);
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
          if (state && fresh.projects) {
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

// Prevent iOS Safari from rubber-band scrolling the document viewport when dragging floating
// toolbars, violation banners, context chips, notifications, or non-scrollable drawer areas!
document.addEventListener('touchmove', (e) => {
  const t = e.target;
  if (!t || !t.closest) return;
  if (t.closest('input[type="range"], .pl-grip, canvas')) return;
  let el = t.nodeType === 1 ? t : t.parentElement;
  while (el && el !== document.body && el !== document.documentElement) {
    const st = getComputedStyle(el);
    const oy = st.overflowY;
    const ox = st.overflowX;
    const canScrollY = (oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 1;
    const canScrollX = (ox === 'auto' || ox === 'scroll') && el.scrollWidth > el.clientWidth + 1;
    if (canScrollY || canScrollX) return;
    el = el.parentElement;
  }
  e.preventDefault();
}, { passive: false });
$('mob-scrim')?.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });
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
    if (d.state) {
      state = d.state;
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

// Vertical Layer Precision Gear Scrubbing (drag UP/DOWN = full speed; drag LEFT while holding = Fine / 1-Layer gear!)
const vLayerTrackEl = $('v-layer-track');
vLayerTrackEl.addEventListener('pointerenter', () => { vLayerScrub.hovering = true; renderVLayerTrack(); });
vLayerTrackEl.addEventListener('pointerleave', () => { vLayerScrub.hovering = false; renderVLayerTrack(); });

vLayerTrackEl.addEventListener('pointerdown', (e) => {
  const maxIdx = Math.max(0, getLayerList().length - 1);
  if (e.button !== 0 || maxIdx <= 0) return;
  e.preventDefault();
  vLayerTrackEl.setPointerCapture(e.pointerId);
  const rect = ($('v-layer-inner') || vLayerTrackEl).getBoundingClientRect();
  const frac = Math.max(0, Math.min(1, (rect.bottom - e.clientY) / Math.max(1, rect.height)));
  const clickIdx = frac * maxIdx;
  const isSingle = BELOW_MODES[belowModeIdx]?.id === 'single';
  const topY = rect.bottom - (activeLayerIdx / maxIdx) * rect.height;
  const minY = rect.bottom - (activeMinLayerIdx / maxIdx) * rect.height;
  const grabTol = e.pointerType === 'touch' ? 28 : 16;

  // Choose top vs bottom handle cleanly (in single-layer mode always drag top)
  let which = 'top';
  if (!isSingle) {
    const dTop = Math.abs(e.clientY - topY);
    const dMin = Math.abs(e.clientY - minY);
    if (dMin < dTop || (Math.abs(dMin - dTop) < 1 && e.clientY > topY)) {
      which = 'min';
    }
  }

  vLayerScrub.dragging = true;
  vLayerScrub.which = which;
  if (which === 'min') {
    vLayerScrub.fineVal = Math.abs(e.clientY - minY) <= grabTol ? activeMinLayerIdx : Math.min(activeLayerIdx, clickIdx);
  } else {
    vLayerScrub.fineVal = Math.abs(e.clientY - topY) <= grabTol ? activeLayerIdx : clickIdx;
  }
  vLayerScrub.lastY = e.clientY;
  vLayerScrub.anchorX = rect.left + rect.width * 0.5;
  vLayerScrub.pullPx = 0;
  vLayerScrub.gearLabel = 'Hi-Speed';
  if (which === 'min') setMinLayerIndex(Math.round(vLayerScrub.fineVal));
  else setActiveLayerIndex(Math.round(vLayerScrub.fineVal));
});

vLayerTrackEl.addEventListener('pointermove', (e) => {
  const maxIdx = Math.max(0, getLayerList().length - 1);
  if (!vLayerScrub.dragging || maxIdx <= 0) return;
  const rect = ($('v-layer-inner') || vLayerTrackEl).getBoundingClientRect();
  const dy = vLayerScrub.lastY - e.clientY; // positive when dragging UP (higher layer)
  vLayerScrub.lastY = e.clientY;

  // Adaptive horizontal pull gears capped by real px/layer ratio (no pointless slow gears on short prints!)
  const pull = Math.max(0, vLayerScrub.anchorX - e.clientX);
  vLayerScrub.pullPx = pull;
  const gear = resolveScrubGear(maxIdx, rect.height, pull, { fineLabel: '1-Layer Scrubbing', finePxPerStep: 12 });
  vLayerScrub.isFine = gear.isFine;
  vLayerScrub.gearLabel = gear.label;
  const dLay = dy * gear.stepsPerPx;
  if (vLayerScrub.which === 'min') {
    vLayerScrub.fineVal = Math.max(0, Math.min(activeLayerIdx, vLayerScrub.fineVal + dLay));
    const rounded = Math.round(vLayerScrub.fineVal);
    if (rounded !== activeMinLayerIdx) setMinLayerIndex(rounded);
    else renderVLayerTrack();
  } else {
    vLayerScrub.fineVal = Math.max(0, Math.min(maxIdx, vLayerScrub.fineVal + dLay));
    const rounded = Math.round(vLayerScrub.fineVal);
    if (rounded !== activeLayerIdx) setActiveLayerIndex(rounded);
    else renderVLayerTrack();
  }
});

const endVLayerDrag = (e) => {
  if (!vLayerScrub.dragging) return;
  vLayerScrub.dragging = false;
  try { vLayerTrackEl.releasePointerCapture(e.pointerId); } catch (_) {}
  resetVLayerZoom();
  renderVLayerTrack();
};
vLayerTrackEl.addEventListener('pointerup', endVLayerDrag);
vLayerTrackEl.addEventListener('pointercancel', endVLayerDrag);

$('slice-v-rail').addEventListener('wheel', (e) => {
  if (!getLayerList().length) return;
  e.preventDefault();
  const step = e.shiftKey ? 5 : 1;
  const dir = e.deltaY > 0 ? -1 : 1;
  setActiveLayerIndex(activeLayerIdx + dir * step);
}, { passive: false });

// Press-and-hold auto-repeat playback for slider & G-code stepper arrows (async-safe, zero overlap, iOS-clean!)
function bindHoldRepeat(el, stepFn, opts = {}) {
  if (!el) return;
  const initialDelay = opts.initialDelay ?? 300;
  const getInterval = typeof opts.interval === 'function' ? opts.interval : () => (opts.interval ?? 110);
  let active = false;
  let pointerId = null;
  let timer = null;
  let holdStart = 0;
  let tickCount = 0;
  let suppressClickUntil = 0;

  const stop = () => {
    if (!active) return;
    active = false;
    clearTimeout(timer);
    timer = null;
    el.classList.remove('holding');
    if (pointerId != null) {
      try { el.releasePointerCapture(pointerId); } catch (_) {}
      pointerId = null;
    }
  };

  const runTick = async () => {
    if (!active) return;
    tickCount += 1;
    const elapsedMs = performance.now() - holdStart;
    let cont = true;
    try {
      const res = await stepFn({ tick: tickCount, elapsedMs });
      if (res === false) cont = false;
    } catch (_) {
      cont = false;
    }
    if (!active || !cont) {
      stop();
      return;
    }
    const waitMs = Math.max(32, getInterval(elapsedMs, tickCount));
    timer = setTimeout(runTick, waitMs);
  };

  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || el.disabled) return;
    e.preventDefault();
    stop();
    active = true;
    pointerId = e.pointerId;
    holdStart = performance.now();
    tickCount = 0;
    suppressClickUntil = holdStart + 800;
    el.classList.add('holding');
    try { el.setPointerCapture(e.pointerId); } catch (_) {}
    Promise.resolve(stepFn({ tick: 0, elapsedMs: 0 })).then((res) => {
      if (!active || res === false) { stop(); return; }
      timer = setTimeout(runTick, initialDelay);
    }).catch(() => stop());
  });

  el.addEventListener('pointermove', (e) => {
    if (!active || e.pointerId !== pointerId) return;
    const r = el.getBoundingClientRect();
    const pad = 56;
    if (e.clientX < r.left - pad || e.clientX > r.right + pad || e.clientY < r.top - pad || e.clientY > r.bottom + pad) {
      stop();
    }
  });

  el.addEventListener('pointerup', (e) => {
    if (e.pointerId === pointerId) {
      suppressClickUntil = performance.now() + 450;
      stop();
    }
  });
  el.addEventListener('pointercancel', (e) => { if (e.pointerId === pointerId) stop(); });
  el.addEventListener('lostpointercapture', (e) => { if (e.pointerId === pointerId) stop(); });
  window.addEventListener('blur', stop);

  // Preserve keyboard Enter/Space accessibility while suppressing duplicate pointer clicks
  el.addEventListener('click', (e) => {
    if (performance.now() < suppressClickUntil) {
      e.preventDefault();
      return;
    }
    stepFn({ tick: 0, elapsedMs: 0 });
  });
}

bindHoldRepeat($('btn-layer-up'), () => {
  const maxIdx = Math.max(0, getLayerList().length - 1);
  if (activeLayerIdx >= maxIdx) { flashVLayerTooltip(); return false; }
  setActiveLayerIndex(activeLayerIdx + 1);
  flashVLayerTooltip();
  return activeLayerIdx < maxIdx;
}, { initialDelay: 300, interval: (ms) => (ms > 1500 ? 75 : 120) });

bindHoldRepeat($('btn-layer-down'), () => {
  if (activeLayerIdx <= 0) { flashVLayerTooltip(); return false; }
  setActiveLayerIndex(activeLayerIdx - 1);
  flashVLayerTooltip();
  return activeLayerIdx > 0;
}, { initialDelay: 300, interval: (ms) => (ms > 1500 ? 75 : 120) });
$('btn-below-mode').onclick = () => {
  const next = BELOW_MODES[(belowModeIdx + 1) % BELOW_MODES.length];
  setBelowLayerMode(next.id, true, true);
};

// Apple iOS / QuickTime Vertical Drag-Up Gear Scrubbing (always full-range end-to-end, never boxes you in!)
const progTrackEl = $('prog-track');
progTrackEl.addEventListener('pointerenter', () => { progScrub.hovering = true; renderProgTrack(); });
progTrackEl.addEventListener('pointerleave', () => { progScrub.hovering = false; renderProgTrack(); });

progTrackEl.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || activeLayerSegMax <= 0) return;
  e.preventDefault();
  progTrackEl.setPointerCapture(e.pointerId);
  const rect = ($('prog-inner') || progTrackEl).getBoundingClientRect();
  const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
  const clickSeg = frac * activeLayerSegMax;
  // Clicking/touching near the thumb grabs without jumping; elsewhere jumps immediately to that feature spot
  const thumbX = rect.left + (activeLayerProg / Math.max(1, activeLayerSegMax)) * rect.width;
  const grabSlop = e.pointerType === 'touch' ? 32 : 14;
  progScrub.dragging = true;
  progScrub.fineVal = Math.abs(e.clientX - thumbX) <= grabSlop ? activeLayerProg : clickSeg;
  progScrub.lastX = e.clientX;
  progScrub.anchorY = rect.top + rect.height * 0.5;
  progScrub.liftPx = 0;
  progScrub.gearLabel = 'Hi-Speed';
  setLayerProgression(Math.round(progScrub.fineVal), { trackNozzle: true });
});

progTrackEl.addEventListener('pointermove', (e) => {
  if (!progScrub.dragging || activeLayerSegMax <= 0) return;
  const rect = ($('prog-inner') || progTrackEl).getBoundingClientRect();
  const dx = e.clientX - progScrub.lastX;
  progScrub.lastX = e.clientX;

  // Adaptive vertical lift gears capped by real px/move ratio (only offers fine gears when the layer actually needs them!)
  const lift = Math.max(0, progScrub.anchorY - e.clientY);
  progScrub.liftPx = lift;
  const gear = resolveScrubGear(activeLayerSegMax, rect.width, lift, { fineLabel: '1-Move Scrubbing', finePxPerStep: 6 });
  progScrub.isFine = gear.isFine;
  progScrub.gearLabel = gear.label;
  const dSeg = dx * gear.stepsPerPx;
  progScrub.fineVal = Math.max(0, Math.min(activeLayerSegMax, progScrub.fineVal + dSeg));
  setLayerProgression(Math.round(progScrub.fineVal), { trackNozzle: true });
});

const endProgDrag = (e) => {
  if (!progScrub.dragging) return;
  progScrub.dragging = false;
  try { progTrackEl.releasePointerCapture(e.pointerId); } catch (_) {}
  resetProgZoom();
  renderProgTrack();
};
progTrackEl.addEventListener('pointerup', endProgDrag);
progTrackEl.addEventListener('pointercancel', endProgDrag);

// Scroll wheel over bottom progression bar steps 1 move at a time (Shift = 10 moves)
$('slice-prog-bar').addEventListener('wheel', (e) => {
  if (activeLayerSegMax <= 0) return;
  e.preventDefault();
  const step = e.shiftKey ? 10 : 1;
  const dir = (e.deltaY > 0 || e.deltaX > 0) ? -1 : 1;
  setLayerProgression(activeLayerProg + dir * step, { trackNozzle: 'soft' });
}, { passive: false });

const stepTimelineByHold = (dir, { tick, elapsedMs }) => {
  if (activeLayerSegMax <= 0) return false;
  if (dir < 0 && activeLayerProg <= 0) { flashProgTooltip(); return false; }
  if (dir > 0 && activeLayerProg >= activeLayerSegMax) { flashProgTooltip(); return false; }
  let stride = 1;
  if (tick > 0 && elapsedMs > 1100) {
    const maxCruise = Math.max(4, Math.min(24, Math.round(activeLayerSegMax / 380)));
    if (elapsedMs > 2800) stride = maxCruise;
    else if (elapsedMs > 1900) stride = Math.min(maxCruise, 4);
    else stride = 2;
  }
  const next = Math.max(0, Math.min(activeLayerSegMax, activeLayerProg + dir * stride));
  setLayerProgression(next, { trackNozzle: 'soft' });
  flashProgTooltip();
  return dir < 0 ? next > 0 : next < activeLayerSegMax;
};
bindHoldRepeat($('btn-prog-prev'), (ctx) => stepTimelineByHold(-1, ctx), { initialDelay: 280, interval: 62 });
bindHoldRepeat($('btn-prog-next'), (ctx) => stepTimelineByHold(+1, ctx), { initialDelay: 280, interval: 62 });

$('btn-gcode-toggle').onclick = () => setGcodeOpen(!gcodeOpen);
const gcodeHoldOpts = {
  initialDelay: 300,
  interval: (ms) => (gcodeMode === 'raw' ? (ms > 1400 ? 55 : 90) : (ms > 1500 ? 90 : 145)),
};
bindHoldRepeat($('btn-gcode-prev'), () => stepGcode(-1), gcodeHoldOpts);
bindHoldRepeat($('btn-gcode-next'), () => stepGcode(+1), gcodeHoldOpts);
bindHoldRepeat($('btn-gcode-mob-prev'), () => stepGcode(-1), gcodeHoldOpts);
bindHoldRepeat($('btn-gcode-mob-next'), () => stepGcode(+1), gcodeHoldOpts);
document.querySelectorAll('#gcode-mode-seg .gc-mode-btn').forEach((btn) => {
  btn.onclick = () => {
    const next = btn.dataset.gcmode === 'raw' ? 'raw' : 'plain';
    if (next === gcodeMode) return;
    gcodeMode = next;
    renderGcodeLines();
  };
});
$('btn-gcode-expand-all').onclick = () => {
  const expandable = gcodeChapters.filter((c) => c.type !== 'setting');
  const allOpen = expandable.length > 0 && gcodeExpandedChapters.size >= expandable.length;
  gcodeExpandedChapters.clear();
  if (!allOpen) {
    for (const c of expandable) gcodeExpandedChapters.add(c.id);
  }
  renderGcodeLines({ preserveScroll: true });
};
$('chk-gcode-moves').onchange = () => {
  gcodeMovesOnly = $('chk-gcode-moves').checked;
  renderGcodeLines({ preserveScroll: true });
};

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
  closePopover();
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
    const curLay = pv === '3d_sliced' ? (getLayerList()[activeLayerIdx]?.layer ?? null) : null;
    const curSeg = pv === '3d_sliced' ? (activeLayerProg < activeLayerSegMax ? activeLayerProg : null) : null;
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

document.querySelectorAll('#part-cat-tabs .seg').forEach((tab) => {
  tab.onclick = (e) => {
    if (e.target.closest('.tab-eye')) return;
    setPartCategory(tab.dataset.pcat);
  };
});

function toggleCategoryVisibility(wantPrinted) {
  if (!state || !asmMeta?.parts) return;
  const ids = asmMeta.parts.filter((p) => isPartPrinted(p) === wantPrinted).map((p) => p.id);
  if (!ids.length) return;
  const hidden = new Set(state.hidden_parts || []);
  const allHidden = ids.every((id) => hidden.has(id));
  for (const id of ids) { if (allHidden) hidden.delete(id); else hidden.add(id); }
  state.hidden_parts = [...hidden];
  asmView.setHiddenParts(state.hidden_parts);
  renderPartList();
  pushState({ hidden_parts: state.hidden_parts });
}
$('btn-vis-printed').onclick = (e) => { e.stopPropagation(); toggleCategoryVisibility(true); };
$('btn-vis-hardware').onclick = (e) => { e.stopPropagation(); toggleCategoryVisibility(false); };

// Popover bindings
$('pop-close').onclick = closePopover;
$('pop-search-input').oninput = renderPopoverBody;
$('pop-brand').onchange = renderPopoverBody;
$('pop-mat').onchange = renderPopoverBody;
$('pop-add-custom').onclick = () => {
  const pendingTargets = activePop?.targetIds ? [...activePop.targetIds] : null;
  closePopover();
  $('add-fil-form').classList.remove('hidden');
  $('add-fil-form').dataset.applyTargets = pendingTargets ? JSON.stringify(pendingTargets) : '';
  $('new-fil-name').focus();
};
document.addEventListener('mousedown', (e) => {
  const pop = $('fil-popover');
  if (!pop.classList.contains('hidden')) {
    if (!pop.contains(e.target) && !e.target.closest('.fil-group-swatch') && !e.target.closest('.part-swatch-btn') && !e.target.closest('#btn-sel-filament') && !e.target.closest('#btn-chip-swatch') && !e.target.closest('#btn-chip-filament')) {
      closePopover();
    }
  }
  const cmPop = $('color-menu-pop');
  if (cmPop && !cmPop.classList.contains('hidden') && !cmPop.contains(e.target) && !e.target.closest('#btn-color-menu')) {
    closeColorMenu();
  }
  const pp = $('pin-popover');
  if (!pp.classList.contains('hidden') && !pp.contains(e.target) && !e.target.closest('.pin-row')) {
    const overPin = active3DView()._hitPinAtClient(e.clientX, e.clientY, isMobileViewport() ? 30 : 24);
    if (!overPin) closePinPopover();
  }
});
document.addEventListener('pointerdown', (e) => {
  if (e.pointerType !== 'touch') return;
  const pp = $('pin-popover');
  if (!pp.classList.contains('hidden') && !pp.contains(e.target) && !e.target.closest('.pin-row')) {
    const overPin = active3DView()._hitPinAtClient(e.clientX, e.clientY, 30);
    if (!overPin) closePinPopover();
  }
});

// Add Custom Filament form inside My Spools
$('btn-add-filament').onclick = () => {
  $('add-fil-form').dataset.applyTargets = '';
  $('add-fil-form').classList.toggle('hidden');
};
$('btn-cancel-new-fil').onclick = () => $('add-fil-form').classList.add('hidden');
$('new-fil-hex').oninput = () => { $('new-fil-hex-text').value = $('new-fil-hex').value.toUpperCase(); };
$('new-fil-hex-text').onchange = () => {
  let hx = $('new-fil-hex-text').value.trim();
  if (!hx.startsWith('#')) hx = '#' + hx;
  if (/^#[0-9A-Fa-f]{6}$/.test(hx)) $('new-fil-hex').value = hx;
};
$('btn-save-new-fil').onclick = async () => {
  const hx = $('new-fil-hex').value.toUpperCase();
  const fin = $('new-fil-finish').value;
  const brand = ($('new-fil-brand').value || 'Custom').trim();
  const color = ($('new-fil-name').value || `Custom ${hx}`).trim();
  const rec = {
    id: `custom-${brand.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${color.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${hx.slice(1).toLowerCase()}`,
    brand, material: fin === 'tpu' ? 'TPU' : (fin === 'gloss' ? 'PETG' : 'PLA'),
    filament: FINISH_LABELS[fin] || fin, color, color_hex: hx, finish: fin,
  };
  await fetch('/api/filaments/spools', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'add', spool: rec }),
  }).then(async (r) => {
    if (r.ok) {
      const d = await r.json();
      filData.my_spools = d.my_spools || [];
      renderMySpools();
    }
  });
  const rawTargets = $('add-fil-form').dataset.applyTargets;
  if (rawTargets) {
    try { applyFilamentToIds(JSON.parse(rawTargets), rec); } catch (_) {}
  }
  $('add-fil-form').classList.add('hidden');
  $('new-fil-name').value = '';
  toast(`Saved "${brand} ${color}" to My Spools`);
};

$('btn-export-json').onclick = () => {
  if (!state) return;
  const blob = new Blob([JSON.stringify({ file: state.file, palette: state.palette }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'palette.json';
  a.click();
};

$('btn-export-3mf').onclick = async () => {
  if (!state?.file || !state.file.toLowerCase().endsWith('.3mf')) {
    toast('Recolored .3mf export requires a .3mf source file');
    return;
  }
  const defOut = state.file.replace(/\.3mf$/i, '.recolored.3mf');
  const outPath = window.prompt('Save recolored .3mf to path:', defOut);
  if (!outPath) return;
  const r = await fetch('/api/export/palette', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ out_3mf: outPath }),
  });
  const d = await r.json();
  toast(r.ok ? `Saved recolored 3MF (${d.export_3mf.filament_colours.length} colors)` : `Export error: ${d.error}`, 3500);
};

window.addEventListener('keydown', async (e) => {
  if (e.key === 'Escape') {
    if (openProjectUI?.isOpen()) { openProjectUI.close(); return; }
    if (printUI?.isDrawerOpen()) { printUI.closeDrawer(); return; }
    if (platesUI?.isDupDockOpen()) { platesUI.closeDupDock(true); return; }
    if (platesUI?.isScaleDockOpen()) { platesUI.closeScaleDock(true, { revert: true }); return; }
    platesUI?.closeContextMenu();
    if (pendingPin) { closePinPopover(); return; }
    if (activePop) { closePopover(); return; }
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
      renderColorGroups();
      renderPartList();
      renderSelectedPartControls();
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
    asmView.selectParts(partsInActiveCategory().map((p) => p.id));
    renderColorGroups();
    renderPartList();
    renderSelectedPartControls();
    pushState({ selection: { part_id: asmView.selectedPartId } });
    return;
  }
  if (state?.mode === 'assembly' && e.key.toLowerCase() === 'h' && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    if (e.shiftKey || e.altKey) {
      // Shift+H / Option+H: unhide all parts
      state.hidden_parts = [];
      asmView.setHiddenParts([]);
      renderPartList();
      renderSelectedPartControls();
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
      renderPartList();
      renderSelectedPartControls();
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
    setGcodeOpen(!gcodeOpen);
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
      await setActiveLayerIndex(activeLayerIdx + delta);
      return;
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      setLayerProgression(activeLayerProg + (e.key === 'ArrowRight' ? step : -step), { trackNozzle: 'soft' });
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
  if (state?.world === 'print' && printView.slice3d) paintProgMinimap();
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
  closePopover();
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
  onStateUpdated: (st, opts) => {
    if (opts?.forceReload) {
      loadedPlateKey = null;
      lastHandledLoadedVersion = -1;
    }
    return handleLoaded(st, { silent: Boolean(opts?.silent), nonBlocking: Boolean(opts?.nonBlocking) });
  },
  onRequestSlice: () => printUI?.triggerSpeculativeSlice(),
  onSwitchToSlicedAfterFix: () => setPlateView('3d_sliced', true),
  onCloseDrawer: () => { if (isMobileViewport()) setMobDrawer(null); },
  onBeforePlateSwitch: (pid, label) => beginPlateSwitchTransition(pid, { label }),
  onPlateSwitchFailed: () => abortPlateSwitchTransition(),
  onBeforePlateEdit: (p) => trackPlateEdit(p),
  onUpdateUndoRedoBtns: () => updateUndoRedoBtns(),
  onDropPinFromMenu: (pid, menuX, menuY) => {
    const pv = state?.plate_view === '3d_sliced' ? '3d_sliced' : '3d_model';
    const curLay = pv === '3d_sliced' ? (getLayerList()[activeLayerIdx]?.layer ?? null) : null;
    const curSeg = pv === '3d_sliced' ? (activeLayerProg < activeLayerSegMax ? activeLayerProg : null) : null;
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
    const r = await fetch('/api/printers/overview', { cache: 'no-store' });
    if (!r.ok) return;
    const data = await r.json();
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
  getState: () => state,
  isPlateLoading: () => Boolean(plateSwitchPending || !loadedPlateKey || (inFlightPrintLoad && !inFlightPrintLoad.samePlate)),
  onClaimCanvasProgress: () => {
    loadProgMgr.clear(APP_LOAD_KEY);
    loadingHideSeq += 1;
  },
  toast,
  onOpenDashboard: (prId) => dashboardUI.open(prId),
  onStateUpdated: (st, opts) => {
    if (opts?.forceReload) {
      loadedPlateKey = null;
      lastHandledLoadedVersion = -1;
    }
    return handleLoaded(st, { silent: Boolean(opts?.silent), nonBlocking: Boolean(opts?.nonBlocking) });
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
        if (st.has_slice && st.active_plate_id === state?.active_plate_id && st.world === 'print' && !printUI.isDrawerOpen() && state?.plate_view !== '3d_sliced') {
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
loadFilaments();
connectSSE();
