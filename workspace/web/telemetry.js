// Client crash, iOS Jetsam OOM breadcrumb, WebGL context-loss, and render-perf telemetry.
// Posts lightweight JSON beacons to /api/telemetry (stored locally on the host for diagnosis).

const STORAGE_KEY = 'bam_telemetry_session_v1';
const SID = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

let currentMeta = {
  sid: SID,
  mobile: typeof window !== 'undefined' && window.innerWidth <= 900,
  dpr: typeof window !== 'undefined' ? Math.round((window.devicePixelRatio || 1) * 100) / 100 : 1,
  vp: typeof window !== 'undefined' ? `${window.innerWidth}x${window.innerHeight}` : '',
  phase: 'boot',
  plate_id: null,
  segs: 0,
  layers: 0,
  est_vram_mb: 0,
  active_layer: null,
  min_layer: null,
  clean_exit: false,
  ts: Date.now(),
};

const JANK_FRAME_MS = 33.4;
const RAF_WINDOW_SIZE = 120;

let lastPersistAt = 0;
let slowFrames = 0;
let slowFrameSumMs = 0;
let slowFrameMaxMs = 0;
let slowRenderMaxMs = 0;
let lastSlowReportAt = 0;

const rafWindow = [];
let rafWriteIdx = 0;
let totalRenderedFrames = 0;
let jankFrames = 0;
let maxRafDeltaMs = 0;
let lastRenderMs = 0;
let maxRenderMs = 0;
let lastGpuRender = { calls: 0, triangles: 0 };
let lastGpuMemory = { geometries: 0, textures: 0 };

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return Math.round(sorted[idx] * 10) / 10;
}

export function resetRenderTelemetry() {
  rafWindow.length = 0;
  rafWriteIdx = 0;
  totalRenderedFrames = 0;
  jankFrames = 0;
  maxRafDeltaMs = 0;
  lastRenderMs = 0;
  maxRenderMs = 0;
  lastGpuRender = { calls: 0, triangles: 0 };
  lastGpuMemory = { geometries: 0, textures: 0 };
  slowFrames = 0;
  slowFrameSumMs = 0;
  slowFrameMaxMs = 0;
  slowRenderMaxMs = 0;
  lastSlowReportAt = 0;
}

export function getRenderTelemetrySnapshot() {
  const sorted = rafWindow.slice().sort((a, b) => a - b);
  return {
    frames: totalRenderedFrames,
    rafSamples: sorted.length,
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    maxMs: Math.round(maxRafDeltaMs * 10) / 10,
    jankFrames,
    jankThresholdMs: JANK_FRAME_MS,
    lastRenderMs: Math.round(lastRenderMs * 10) / 10,
    maxRenderMs: Math.round(maxRenderMs * 10) / 10,
    render: { calls: lastGpuRender.calls, triangles: lastGpuRender.triangles },
    memory: { geometries: lastGpuMemory.geometries, textures: lastGpuMemory.textures },
  };
}

function persistSession(force = false) {
  const now = Date.now();
  if (!force && now - lastPersistAt < 400) return;
  lastPersistAt = now;
  currentMeta.ts = now;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(currentMeta));
  } catch (_) {}
}

export function reportTelemetry(kind, data = {}) {
  const payload = {
    kind: String(kind || 'event'),
    sid: SID,
    ts: Date.now(),
    mobile: currentMeta.mobile,
    dpr: currentMeta.dpr,
    vp: currentMeta.vp,
    phase: currentMeta.phase,
    plate_id: currentMeta.plate_id,
    segs: currentMeta.segs,
    layers: currentMeta.layers,
    est_vram_mb: currentMeta.est_vram_mb,
    ...data,
  };
  try {
    const body = JSON.stringify(payload);
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      const blob = new Blob([body], { type: 'application/json' });
      if (navigator.sendBeacon('/api/telemetry', blob)) return;
    }
    fetch('/api/telemetry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    }).catch(() => {});
  } catch (_) {}
}

export function setTelemetryBreadcrumb(patch = {}, { forcePersist = false } = {}) {
  Object.assign(currentMeta, patch);
  currentMeta.clean_exit = false;
  persistSession(forcePersist);
}

export function recordRenderFrame(renderMs, frameDtMs = 0, ctx = null) {
  totalRenderedFrames += 1;
  const rMs = Number.isFinite(renderMs) && renderMs >= 0 ? renderMs : 0;
  const dtMs = Number.isFinite(frameDtMs) && frameDtMs > 0 ? frameDtMs : 0;
  lastRenderMs = rMs;
  if (rMs > maxRenderMs) maxRenderMs = rMs;
  if (dtMs > 0) {
    if (rafWindow.length < RAF_WINDOW_SIZE) {
      rafWindow.push(dtMs);
    } else {
      rafWindow[rafWriteIdx] = dtMs;
      rafWriteIdx = (rafWriteIdx + 1) % RAF_WINDOW_SIZE;
    }
    if (dtMs > maxRafDeltaMs) maxRafDeltaMs = dtMs;
    if (dtMs > JANK_FRAME_MS) jankFrames += 1;
  }

  const info = ctx?.rendererInfo || null;
  if (info?.render) {
    lastGpuRender = {
      calls: Number(info.render.calls) || 0,
      triangles: Number(info.render.triangles) || 0,
    };
  } else if (ctx && (ctx.draw_calls != null || ctx.triangles != null)) {
    lastGpuRender = {
      calls: Number(ctx.draw_calls) || 0,
      triangles: Number(ctx.triangles) || 0,
    };
  }
  if (info?.memory) {
    lastGpuMemory = {
      geometries: Number(info.memory.geometries) || 0,
      textures: Number(info.memory.textures) || 0,
    };
  } else if (ctx && (ctx.geometries != null || ctx.textures != null)) {
    lastGpuMemory = {
      geometries: Number(ctx.geometries) || 0,
      textures: Number(ctx.textures) || 0,
    };
  }

  const effMs = Math.max(rMs, dtMs);
  if (effMs >= 48) {
    slowFrames += 1;
    slowFrameSumMs += effMs;
    if (effMs > slowFrameMaxMs) slowFrameMaxMs = effMs;
    if (rMs > slowRenderMaxMs) slowRenderMaxMs = rMs;
    const now = Date.now();
    if (slowFrames >= 6 && now - lastSlowReportAt > 10000) {
      lastSlowReportAt = now;
      const avgMs = slowFrameSumMs / Math.max(1, slowFrames);
      const snap = getRenderTelemetrySnapshot();
      const extra = {};
      if (ctx) {
        for (const [k, v] of Object.entries(ctx)) {
          if (k !== 'rendererInfo') extra[k] = v;
        }
      }
      reportTelemetry('slow_frames', {
        count: slowFrames,
        fps: Math.round((1000 / Math.max(1, avgMs)) * 10) / 10,
        avg_frame_ms: Math.round(avgMs),
        max_frame_ms: Math.round(slowFrameMaxMs),
        max_render_ms: Math.round(slowRenderMaxMs),
        p50_frame_ms: snap.p50Ms,
        p95_frame_ms: snap.p95Ms,
        jank_frames: snap.jankFrames,
        draw_calls: snap.render.calls,
        triangles: snap.render.triangles,
        geometries: snap.memory.geometries,
        textures: snap.memory.textures,
        active_layer: currentMeta.active_layer,
        min_layer: currentMeta.min_layer,
        ...extra,
      });
      slowFrames = 0;
      slowFrameSumMs = 0;
      slowFrameMaxMs = 0;
      slowRenderMaxMs = 0;
    }
  } else if (slowFrames > 0) {
    slowFrames = Math.max(0, slowFrames - 1);
    if (slowFrames === 0) {
      slowFrameSumMs = 0;
      slowFrameMaxMs = 0;
      slowRenderMaxMs = 0;
    }
  }
}

export function initTelemetry() {
  if (typeof window === 'undefined') return;
  window.__bamTelemetrySummary = getRenderTelemetrySnapshot;
  // Detect abrupt previous-session termination (classic iOS Safari Jetsam OOM kill)
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const prev = JSON.parse(raw);
      const ageMs = Date.now() - Number(prev.ts || 0);
      if (prev && prev.sid !== SID && prev.clean_exit === false && ageMs > 0 && ageMs < 20 * 60 * 1000) {
        reportTelemetry('probable_oom_crash', {
          prev_sid: prev.sid,
          prev_phase: prev.phase,
          prev_plate_id: prev.plate_id,
          prev_segs: prev.segs,
          prev_layers: prev.layers,
          prev_vram_mb: prev.est_vram_mb,
          prev_active_layer: prev.active_layer,
          prev_min_layer: prev.min_layer,
          age_s: Math.round(ageMs / 1000),
        });
      }
    }
  } catch (_) {}

  persistSession(true);

  const markClean = () => {
    currentMeta.clean_exit = true;
    persistSession(true);
  };
  const markAlive = () => {
    currentMeta.clean_exit = false;
    persistSession(true);
  };
  window.addEventListener('pagehide', markClean);
  window.addEventListener('beforeunload', markClean);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') markClean();
    else markAlive();
  });

  window.addEventListener('error', (ev) => {
    reportTelemetry('js_error', {
      message: String(ev.message || 'error').slice(0, 240),
      filename: String(ev.filename || '').split('/').pop(),
      lineno: ev.lineno || 0,
    });
  });
  window.addEventListener('unhandledrejection', (ev) => {
    const r = ev.reason;
    reportTelemetry('unhandled_rejection', {
      message: String(r?.message || r || 'rejection').slice(0, 240),
    });
  });
}
