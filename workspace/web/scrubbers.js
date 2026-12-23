// Dual-Gear Precision Layer Progression Bar + Vertical Layer Rail Controller.

// Adaptive precision scrub gears capped by the track's real pixels-per-step ratio!
// Never creates a gear slower than `finePxPerStep`, and disables zoom gears completely when 1:1 is already fine enough.
export function resolveScrubGear(maxSteps, trackPx, pullPx, { fineLabel = '1-Step', finePxPerStep = 10 } = {}) {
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

// Press-and-hold auto-repeat playback for slider & G-code stepper arrows (async-safe, zero overlap, iOS-clean!)
export function bindHoldRepeat(el, stepFn, opts = {}) {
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

export function createScrubbers(ctx) {
  const {
    $, printView, isMobileViewport,
    getState, getSliceMeta, getBelowModeId, isGcodeOpen,
    onLoadGcodeForActiveLayer, onHighlightGcodeForSeg, onClearActiveGcodeLine,
    buildTransitionTrailForItem, renderContextChip, pushStateDebounced, onCycleBelowMode,
  } = ctx;

  let activeLayerIdx = 0;
  let activeMinLayerIdx = 0;
  let activeLayerSegMax = 0;
  let activeLayerProg = 0;
  const rawLayerCache = new Map(); // `${sliceKey}|${layerNum}` -> ArrayBuffer (LRU capped at 48)
  let rawLayerCacheKey = '';
  let rawLayerFetchTimer = null;
  let rawLayerFetchSeq = 0;
  let regionPatchTimer = null;
  let regionPatchSeq = 0;
  let regionPatchAbort = null;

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

  function getLayerList() {
    const sliceMeta = getSliceMeta();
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
    const isSingle = getBelowModeId() === 'single';
    $('v-layer-num').textContent = (!isSingle && minIdx > 0 && minLay)
      ? `L${minLay.layer}–${lay.layer}`
      : `L${lay.layer}`;
    $('v-layer-z').textContent = `${Number(lay.z || 0).toFixed(1)}mm`;
    $('gcode-layer-badge').textContent = `L${lay.layer}`;
  }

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
    const state = getState();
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

  function setLayerProgression(segVal, opts = {}) {
    const prevProg = activeLayerProg;
    activeLayerProg = Math.max(0, Math.min(activeLayerSegMax, Math.round(segVal)));
    if (!opts.fromGcodeClick) onClearActiveGcodeLine?.();
    renderProgTrack();
    if (printView.slice3d) {
      const ni = opts.nozzleItem || null;
      if (ni) {
        printView._nozzlePoseOverride = {
          pos: ni.pos || null,
          retracted: !!ni.ret,
          forceVisible: true,
          tag: ni.tag || ni.kind || '',
          trail: buildTransitionTrailForItem ? buildTransitionTrailForItem(ni) : null,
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
    if (!opts.fromGcodeClick) onHighlightGcodeForSeg?.(activeLayerProg, true);
    renderContextChip();
    if (opts.sync !== false) {
      pushStateDebounced({ seg_in_layer: activeLayerProg < activeLayerSegMax ? activeLayerProg : null }, 250);
    }
  }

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
    const state = getState();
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
    const isSingle = getBelowModeId() === 'single';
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
    const state = getState();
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
        scheduleRawActiveLayerFetch(lay, Boolean(opts.immediateRaw || isGcodeOpen()));
        scheduleRegionPatchFetch(220);
      }
    }
    if (isGcodeOpen()) onLoadGcodeForActiveLayer?.();
    renderContextChip();
    if (opts.sync !== false) {
      pushStateDebounced({ layer: lay.layer, seg_in_layer: activeLayerProg < activeLayerSegMax ? activeLayerProg : null });
    }
  }

  function resetContext() {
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
    activeLayerIdx = 0;
    activeMinLayerIdx = 0;
    activeLayerSegMax = 0;
    activeLayerProg = 0;
  }

  function resetRawCache(newCacheKey = '') {
    rawLayerCache.clear();
    rawLayerCacheKey = newCacheKey;
    clearTimeout(rawLayerFetchTimer);
  }

  function initForSlice({ layerIdx = 0, minLayerIdx = 0, segMax = 0, segProg = 0 }) {
    activeLayerIdx = layerIdx;
    activeMinLayerIdx = minLayerIdx;
    activeLayerSegMax = segMax;
    activeLayerProg = segProg;
  }

  function bindEvents() {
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
      const isSingle = getBelowModeId() === 'single';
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

    $('btn-below-mode').onclick = () => onCycleBelowMode?.();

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
    bindHoldRepeat($('btn-prog-prev'), (c) => stepTimelineByHold(-1, c), { initialDelay: 280, interval: 62 });
    bindHoldRepeat($('btn-prog-next'), (c) => stepTimelineByHold(+1, c), { initialDelay: 280, interval: 62 });
  }

  return {
    getActiveLayerIdx: () => activeLayerIdx,
    getActiveMinLayerIdx: () => activeMinLayerIdx,
    getActiveLayerSegMax: () => activeLayerSegMax,
    getActiveLayerProg: () => activeLayerProg,
    getLayerList,
    updateLayerReadouts,
    flashProgTooltip,
    paintProgMinimap,
    resetProgZoom,
    renderProgTrack,
    updateProgReadout,
    setLayerProgression,
    flashVLayerTooltip,
    resetVLayerZoom,
    renderVLayerPinTicks,
    renderVLayerTrack,
    setMinLayerIndex,
    scheduleRegionPatchFetch,
    scheduleRawActiveLayerFetch,
    setActiveLayerIndex,
    resetContext,
    resetRawCache,
    initForSlice,
    bindEvents,
  };
}
