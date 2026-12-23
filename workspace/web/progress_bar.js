// Generalized monotonic timeout-paced progress bar controller.
//
// Rules enforced by design:
// 1. Progress NEVER stops moving forward and NEVER moves backward while active.
// 2. Every wait step has an explicit timeout (ms). Progress advances at the rate
//    of the remaining timeout budget across all incomplete steps:
//      dp/dt = (1 - p) / remainingTotalTimeoutMs
//    - For a single step of timeout T: p(t) = t / T (reaches 100% right at T).
//    - For multiple steps [T1, T2, ...]: advances at 1 / sum(T).
// 3. When an intermediate step completes early, progress does NOT jump forward;
//    instead, the completed step's remaining timeout is removed from the budget,
//    so the bar smoothly accelerates over the remaining steps' timeouts.
// 4. When the final (or only) step completes, the bar smoothly ease-out animates
//    from its current position to 100% quickly, yet slow enough to read clearly.

export function createTimeoutProgress({
  steps,
  initialElapsedMs = 0,
  nowFn = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
  finishMinMs = 200,
  finishMaxMs = 340,
} = {}) {
  const normSteps = (steps || [])
    .filter((s) => s && Number(s.timeoutMs) > 0)
    .map((s) => ({ id: String(s.id), timeoutMs: Math.max(250, Number(s.timeoutMs)) }));
  if (!normSteps.length) {
    normSteps.push({ id: 'wait', timeoutMs: 30000 });
  }

  const totalInitialMs = normSteps.reduce((acc, s) => acc + s.timeoutMs, 0);
  const completedIds = new Set();
  let activeIdx = 0;
  let activeStepElapsedMs = Math.max(0, Number(initialElapsedMs) || 0);
  let progress = totalInitialMs > 0
    ? Math.min(0.96, Math.max(0, activeStepElapsedMs / totalInitialMs))
    : 0;
  let lastTickAt = nowFn();
  let status = 'running'; // 'running' | 'completing' | 'done' | 'error'
  let finishStartAt = 0;
  let finishStartProgress = 0;
  let finishDurationMs = finishMinMs;

  function findNextIncompleteIdx() {
    for (let i = 0; i < normSteps.length; i++) {
      if (!completedIds.has(normSteps[i].id)) return i;
    }
    return -1;
  }

  function remainingBudgetMs() {
    let rem = 0;
    for (let i = 0; i < normSteps.length; i++) {
      const s = normSteps[i];
      if (completedIds.has(s.id)) continue;
      if (i === activeIdx) {
        // Soft asymptotic floor keeps the bar moving smoothly even if timeout error arrives a beat late
        rem += Math.max(1500, s.timeoutMs - activeStepElapsedMs);
      } else {
        rem += s.timeoutMs;
      }
    }
    return Math.max(1500, rem);
  }

  function tick(now = nowFn()) {
    const dt = Math.max(0, now - lastTickAt);
    lastTickAt = now;
    if (status === 'running') {
      if (dt > 0) {
        activeStepElapsedMs += dt;
        const rem = remainingBudgetMs();
        const stepDelta = ((1 - progress) / rem) * dt;
        progress = Math.min(0.994, Math.max(progress, progress + stepDelta));
      }
    } else if (status === 'completing') {
      const u = finishDurationMs > 0 ? Math.min(1, (now - finishStartAt) / finishDurationMs) : 1;
      const eased = 1 - Math.pow(1 - u, 3);
      progress = Math.min(1, Math.max(progress, finishStartProgress + (1 - finishStartProgress) * eased));
      if (u >= 1) {
        progress = 1;
        status = 'done';
      }
    }
    return progress;
  }

  function completeAll(now = nowFn()) {
    if (status === 'done' || status === 'completing') return progress;
    tick(now);
    for (const s of normSteps) completedIds.add(s.id);
    status = 'completing';
    finishStartAt = now;
    finishStartProgress = progress;
    finishDurationMs = Math.round(finishMinMs + (1 - progress) * (finishMaxMs - finishMinMs));
    return progress;
  }

  function completeStep(stepId, now = nowFn()) {
    if (status !== 'running') return progress;
    tick(now);
    const idStr = String(stepId);
    if (completedIds.has(idStr)) return progress;
    completedIds.add(idStr);
    const nextIdx = findNextIncompleteIdx();
    if (nextIdx === -1) {
      return completeAll(now);
    }
    if (nextIdx !== activeIdx) {
      activeIdx = nextIdx;
      activeStepElapsedMs = 0;
    }
    // Note: progress is intentionally unchanged here — zero jump!
    // On subsequent ticks, remainingBudgetMs() excludes the completed step so velocity increases smoothly.
    return progress;
  }

  function setActiveStep(stepId, now = nowFn()) {
    if (status !== 'running') return progress;
    tick(now);
    const idx = normSteps.findIndex((s) => s.id === String(stepId));
    if (idx <= 0) return progress;
    // Mark all prior steps completed without jumping progress
    for (let i = 0; i < idx; i++) {
      completedIds.add(normSteps[i].id);
    }
    if (activeIdx !== idx) {
      activeIdx = idx;
      activeStepElapsedMs = 0;
    }
    return progress;
  }

  function fail(now = nowFn()) {
    tick(now);
    status = 'error';
    return progress;
  }

  return {
    tick,
    completeStep,
    setActiveStep,
    completeAll,
    fail,
    getProgress: () => progress,
    getStatus: () => status,
    getRemainingBudgetMs: () => remainingBudgetMs(),
    isActive: () => status === 'running' || status === 'completing',
  };
}

export function createProgressBarManager() {
  const tracks = new Map(); // canonical string key -> { ctrl, bindings: [{ fillEl, pctEl }], onDone, doneFired }
  let rafId = null;
  const normKey = (k) => (Array.isArray(k) ? JSON.stringify(k) : String(k));

  function applyDom(track, p, force = false) {
    const clamped = Math.max(0, Math.min(1, p));
    const pct = clamped * 100;
    const rounded = Math.round(pct);
    const st = track.ctrl.getStatus();
    // During slow timeout-paced 'running', avoid 60fps DOM thrashing over WebGL on mobile Safari;
    // during rapid 'completing' ease-out (340-580ms), paint every frame for buttery completion.
    if (!force && st === 'running' && track.lastAppliedPct != null) {
      if (Math.abs(pct - track.lastAppliedPct) < 0.35 && rounded === track.lastRoundedPct) {
        return;
      }
    }
    track.lastAppliedPct = pct;
    track.lastRoundedPct = rounded;
    const isDoneCls = (st === 'completing' || st === 'done');
    const isErrCls = (st === 'error');
    for (const b of track.bindings) {
      if (b.fillEl && b.fillEl.isConnected) {
        if (b.fillEl.dataset.scaleFill === '1') {
          b.fillEl.style.transform = `scaleX(${clamped.toFixed(4)})`;
        } else {
          b.fillEl.style.width = `${pct.toFixed(2)}%`;
        }
        b.fillEl.classList.toggle('done', isDoneCls);
        b.fillEl.classList.toggle('err', isErrCls);
      }
      if (b.pctEl && b.pctEl.isConnected) {
        const txt = `${rounded}%`;
        if (b.pctEl.textContent !== txt) b.pctEl.textContent = txt;
      }
    }
  }

  function stepFrame() {
    rafId = null;
    let anyActive = false;
    let anyFast = false;
    const now = performance.now();
    for (const [key, track] of tracks.entries()) {
      const p = track.ctrl.tick(now);
      const st = track.ctrl.getStatus();
      applyDom(track, p, st === 'completing');
      if (track.ctrl.isActive()) {
        anyActive = true;
        if (st === 'completing') anyFast = true;
      } else if (st === 'done' && !track.doneFired) {
        track.doneFired = true;
        applyDom(track, 1, true);
        const cb = track.onDone;
        if (typeof cb === 'function') {
          setTimeout(() => cb(key), 90);
        }
      }
    }
    if (anyActive) {
      if (anyFast && typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(stepFrame);
      } else {
        // Gentle ~6fps timer during slow background waits so mobile WebGL touch rotation stays 60fps!
        rafId = setTimeout(() => {
          rafId = null;
          if (typeof requestAnimationFrame === 'function') rafId = requestAnimationFrame(stepFrame);
          else stepFrame();
        }, 160);
      }
    }
  }

  function ensureLoop() {
    if (rafId == null && typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(stepFrame);
    }
  }

  function ensure(key, { steps, initialElapsedMs = 0 } = {}) {
    const nk = normKey(key);
    let track = tracks.get(nk);
    if (!track || track.ctrl.getStatus() === 'done' || track.ctrl.getStatus() === 'error') {
      track = {
        ctrl: createTimeoutProgress({ steps, initialElapsedMs }),
        bindings: [],
        onDone: null,
        doneFired: false,
        lastAppliedPct: null,
        lastRoundedPct: null,
      };
      tracks.set(nk, track);
    }
    ensureLoop();
    return track.ctrl;
  }

  function get(key) {
    return tracks.get(normKey(key))?.ctrl || null;
  }

  function bind(key, fillEl, pctEl = null) {
    const track = tracks.get(normKey(key));
    if (!track) return;
    track.bindings = track.bindings.filter((b) => (b.fillEl && b.fillEl.isConnected) || (b.pctEl && b.pctEl.isConnected));
    if (fillEl || pctEl) {
      const exists = track.bindings.some((b) => b.fillEl === fillEl && b.pctEl === pctEl);
      if (!exists) track.bindings.push({ fillEl, pctEl });
    }
    applyDom(track, track.ctrl.tick(), true);
    if (track.ctrl.isActive()) ensureLoop();
  }

  function complete(key, onDone = null) {
    const nk = normKey(key);
    const track = tracks.get(nk);
    if (!track) {
      if (typeof onDone === 'function') onDone(nk);
      return false;
    }
    if (onDone) track.onDone = onDone;
    track.ctrl.completeAll();
    applyDom(track, track.ctrl.tick(), true);
    if (rafId != null) {
      clearTimeout(rafId);
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    ensureLoop();
    return true;
  }

  function fail(key) {
    const track = tracks.get(normKey(key));
    if (!track) return;
    track.ctrl.fail();
    applyDom(track, track.ctrl.getProgress(), true);
  }

  function clear(key) {
    tracks.delete(normKey(key));
  }

  return { ensure, get, bind, complete, fail, clear };
}
