// Full-Screen Live Printing Dashboard — interactive Camera + Live-Tracking 3D Sliced/Model View,
// guarded controls, live temperatures, AMS status, built-in video recording & clips, and standalone
// auto power-off (zero Home Assistant dependency).

import { AssemblyView } from './assembly_view.js';
import { openSheet, closeSheet } from './ui_motion.js';
import { escHtml as esc, fmtBytes, fmtDateTime as fmtRelTime } from './shared/utils.js';
import { apiGet, apiPost } from './shared/api.js';
import {
  videoSummaryLabel,
  autoPowerSummaryLabel,
  renderVideoOptionPanel,
  renderAutoPowerOptionPanel,
  renderOptionsGridHtml,
  bindOptionsGridEvents,
} from './options_grid.js';

function fmtMinutes(mins) {
  const m = Math.max(0, Math.round(Number(mins) || 0));
  if (m < 1) return '<1m';
  const h = Math.floor(m / 60);
  const r = m % 60;
  return h > 0 ? (r > 0 ? `${h}h ${r}m` : `${h}h`) : `${r}m`;
}

function fmtSeconds(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s}s`;
  return fmtMinutes(s / 60);
}

function fmtEtaClock(remMin) {
  if (!Number.isFinite(Number(remMin)) || Number(remMin) <= 0) return '—';
  const eta = new Date(Date.now() + Number(remMin) * 60000);
  return eta.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export function createDashboardUI({ $, toast, onOpenPrintDrawer, onOpenHistory, onStatusChange, onClose }) {
  let isOpen = false;
  let printerId = 'p1s-default';
  let dash = null;
  let pollTimer = null;
  let powerMonitorTimer = null;
  let powerTransition = null; // null | { target: 'off'|'on', startedAt: number }
  let snapTimer = null;
  let camFrameTimer = null;
  let heroMode = 'camera'; // 'camera' | '3d_sliced' | '3d_model'
  let activeCamId = 'liveview';
  let camFullscreen = false;
  let camFsChromeHidden = false;
  let camLoaded = false;
  let camAbort = null;
  let camStreamUrlActive = null;
  let camCanvasEl = null;
  let camVideoEl = null;
  let camCaptureStream = null;
  let camRetryTimer = null;
  let camLastStamp = null;
  let followLive = true;
  let manualLayerIdx = null;
  let sliceColorMode = 'feature';
  let dashView = null;
  let loaded3dSig = null;
  let loaded3dHasSlice = false;
  let loaded3dHasMesh = false;
  let loading3d = false;
  let busyAction = null;
  let confirmAction = null; // { action, title, body, danger, payload }
  let tempEditor = null; // 'nozzle' | 'bed' | null
  let openDashOpt = null; // null | 'video' | 'auto_power'
  let animateDashOpt = null;
  let autoPowerExpanded = false;
  let activeClipUrl = null;
  let activeClipTitle = null;

  function root() { return $('printer-dashboard'); }
  function scrim() { return $('printer-dashboard-scrim'); }

  function isPrintingState(st) {
    if (!st || !st.connected) return false;
    const ps = String(st.state || '').toUpperCase();
    return Boolean(st.busy || ['RUNNING', 'PREPARE', 'PAUSE', 'PAUSED', 'SLICING'].includes(ps));
  }

  function statusMeta(st) {
    if (powerTransition) {
      if (powerTransition.target === 'off') return { label: 'Powering off…', cls: 'paused' };
      if (st?.plug_state === 'ON' && !st?.connected) return { label: 'Booting printer…', cls: 'paused' };
      return { label: 'Powering on…', cls: 'paused' };
    }
    if (!st) return { label: 'Loading…', cls: 'idle' };
    if (!st.connected) {
      if (st.plug_state === 'OFF') return { label: 'Powered Off', cls: 'off' };
      return { label: 'Offline', cls: 'off' };
    }
    const ps = String(st.state || 'IDLE').toUpperCase();
    if (ps === 'RUNNING') return { label: st.stage_label || 'Printing', cls: 'printing' };
    if (ps === 'PREPARE' || ps === 'SLICING') return { label: st.stage_label || 'Preparing', cls: 'printing' };
    if (ps === 'PAUSE' || ps === 'PAUSED') return { label: st.stage_label || 'Paused', cls: 'paused' };
    if (ps === 'FAILED') return { label: 'Failed', cls: 'error' };
    if (ps === 'FINISH') return { label: 'Finished', cls: 'done' };
    if (st.drying) return { label: 'AMS Drying', cls: 'drying' };
    if (Number(st.ams_status_main || 0) !== 0) return { label: 'Checking AMS…', cls: 'paused' };
    return { label: 'Ready', cls: 'idle' };
  }

  // ==================== 3D LIVE VIEWER MANAGEMENT ====================

  function mountDash3D() {
    const host = $('db-3d-host');
    if (!host) return null;
    if (dashView && dashView.host === host) {
      dashView.resize();
      return dashView;
    }
    if (dashView) {
      try { dashView.dispose?.(); } catch (_) {}
      dashView = null;
    }
    dashView = new AssemblyView(host, {
      onCameraChange: () => {},
      onSelectPart: () => {},
      onDropPin: () => {},
      onSelectPin: () => {},
    });
    dashView.resize();
    return dashView;
  }

  function sync3DToLiveProgress() {
    if (!dashView || !dashView.slice3d) return;
    const st = dash?.status;
    const layers = dashView.slice3d.hdr?.layers || [];
    if (!layers.length) return;
    let targetIdx = layers.length - 1;
    let segInLayer = null;
    if (followLive && st && st.connected && Number(st.layer_num) > 0) {
      const liveL = Number(st.layer_num);
      // Match by exact layer number (1-based) or clamp to valid index
      const found = layers.findIndex((l) => Number(l.layer) >= liveL);
      targetIdx = found >= 0 ? found : Math.min(layers.length - 1, Math.max(0, liveL - 1));
      // Estimate intra-layer segment progress smoothly when total_layers & mc_percent align
      const lay = layers[targetIdx];
      const totalCnt = Number(lay?.count) || 0;
      if (totalCnt > 4 && Number(st.total_layers) > 0 && Number.isFinite(Number(st.progress))) {
        const expectedPerLayer = 100 / Math.max(1, Number(st.total_layers));
        const rem = Number(st.progress) - (liveL - 1) * expectedPerLayer;
        if (rem > 0 && rem < expectedPerLayer) {
          const frac = Math.max(0.08, Math.min(1.0, rem / expectedPerLayer));
          segInLayer = Math.max(1, Math.round(frac * totalCnt));
        }
      }
      manualLayerIdx = targetIdx;
    } else if (manualLayerIdx !== null) {
      targetIdx = Math.max(0, Math.min(layers.length - 1, manualLayerIdx));
    }
    dashView.setSlice3DLayerIndex(targetIdx, segInLayer, { avoidClipping: false });
    dashView.setSlice3DColorMode?.(sliceColorMode);
    update3DOverlayReadout();
  }

  function update3DOverlayReadout() {
    const badge = $('db-3d-layer-badge');
    const slider = $('db-3d-layer-slider');
    const followBtn = $('db-3d-follow-btn');
    const st = dash?.status;
    const layers = dashView?.slice3d?.hdr?.layers || [];
    if (badge) {
      if (heroMode === '3d_model') {
        badge.textContent = '3D Model';
      } else if (layers.length) {
        const idx = Math.max(0, Math.min(layers.length - 1, manualLayerIdx ?? (layers.length - 1)));
        const layNum = layers[idx]?.layer || (idx + 1);
        const tot = Number(st?.total_layers) || layers.length;
        badge.textContent = (followLive && isPrintingState(st))
          ? `Live · L${layNum} / ${tot}`
          : `L${layNum} / ${tot}`;
      } else {
        badge.textContent = loading3d ? 'Loading 3D…' : '3D Preview';
      }
    }
    if (slider && layers.length) {
      slider.max = String(layers.length - 1);
      slider.value = String(Math.max(0, Math.min(layers.length - 1, manualLayerIdx ?? (layers.length - 1))));
    }
    if (followBtn) {
      followBtn.classList.toggle('active', followLive);
      followBtn.textContent = followLive ? '● Live' : 'Sync';
      followBtn.classList.toggle('hidden', heroMode !== '3d_sliced' || !isPrintingState(st));
    }
  }

  async function ensureActive3DLoaded() {
    const a3 = dash?.active_3d;
    if (!a3 || !a3.available) return;
    if (heroMode === 'camera') return;
    const view = mountDash3D();
    if (!view) return;

    const needReload = loaded3dSig !== a3.sig;
    if (needReload && !loading3d) {
      loading3d = true;
      loaded3dHasSlice = false;
      loaded3dHasMesh = false;
      renderHeroOverlay();
      try {
        // Load 3D mesh first (fast) if available
        if (a3.has_mesh && a3.mesh_url && a3.mesh_part_base) {
          const metaRes = await fetch(a3.mesh_url, { cache: 'no-store' });
          if (metaRes.ok) {
            const meta = await metaRes.json();
            const fetchPart = async (partId) => {
              const r = await fetch(`${a3.mesh_part_base}/${encodeURIComponent(partId)}`, { cache: 'no-store' });
              if (!r.ok) throw new Error(`HTTP ${r.status}`);
              return r.arrayBuffer();
            };
            await view.loadAssembly(meta, null, null, fetchPart);
            loaded3dHasMesh = true;
            if (heroMode === '3d_model') {
              view.setView3DMode('model');
              view.fitCamera('iso', false);
            }
          }
        }
        // Load 3D sliced toolpaths if available
        if (a3.has_gcode && a3.slice_url) {
          const sRes = await fetch(a3.slice_url, { cache: 'no-store' });
          if (sRes.ok) {
            const sBuf = await sRes.arrayBuffer();
            view.loadSlice3D(sBuf);
            loaded3dHasSlice = true;
          }
        }
        loaded3dSig = a3.sig;
        view.fitCamera('iso', false);
      } catch (e) {
        toast(`3D preview load error: ${e.message}`, 3000);
      } finally {
        loading3d = false;
      }
    }

    if (view) {
      const mode = (heroMode === '3d_sliced' && loaded3dHasSlice) ? 'sliced' : 'model';
      view.setView3DMode(mode);
      if (mode === 'sliced') sync3DToLiveProgress();
      view.resize();
      renderHeroOverlay();
    }
  }

  function renderHeroOverlay() {
    const spin = $('db-3d-loading');
    if (spin) spin.classList.toggle('hidden', !loading3d);
    const bar = $('db-3d-controls');
    if (bar) bar.classList.toggle('hidden', heroMode !== '3d_sliced' || !loaded3dHasSlice);
    update3DOverlayReadout();
  }

  // ==================== DOUBLE-BUFFERED ZERO-FLICKER CAMERA STREAM ====================

  function ensureCamCanvas() {
    if (!camCanvasEl) {
      camCanvasEl = document.createElement('canvas');
      camCanvasEl.id = 'db-cam-img';
      camCanvasEl.setAttribute('aria-label', 'Printer camera');
    }
    return camCanvasEl;
  }

  function ensureNativeFullscreenVideo() {
    const canvas = ensureCamCanvas();
    if (!canvas || typeof canvas.captureStream !== 'function' || canvas.width < 2 || canvas.height < 2) {
      return null;
    }
    if (!camVideoEl) {
      const v = document.createElement('video');
      v.className = 'db-cam-native-vid';
      v.muted = true;
      v.playsInline = true;
      v.autoplay = true;
      v.controls = false;
      v.setAttribute('playsinline', '');
      v.setAttribute('webkit-playsinline', '');
      v.setAttribute('muted', '');
      v.addEventListener('webkitendfullscreen', () => {
        camFullscreen = false;
      });
      const onFsChange = () => {
        const isFs = (document.fullscreenElement === v || document.webkitFullscreenElement === v);
        v.controls = isFs;
      };
      v.addEventListener('fullscreenchange', onFsChange);
      v.addEventListener('webkitfullscreenchange', onFsChange);
      document.body.appendChild(v);
      camVideoEl = v;
    }
    if (!camCaptureStream) {
      try {
        camCaptureStream = canvas.captureStream(10);
        camVideoEl.srcObject = camCaptureStream;
        camVideoEl.play().catch(() => {});
      } catch (_) {
        camCaptureStream = null;
      }
    }
    return camVideoEl;
  }

  function disposeNativeFullscreenVideo() {
    if (camCaptureStream) {
      try { camCaptureStream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      camCaptureStream = null;
    }
    if (camVideoEl) {
      try {
        camVideoEl.pause();
        camVideoEl.srcObject = null;
        camVideoEl.remove();
      } catch (_) {}
      camVideoEl = null;
    }
  }

  function stopCameraStream({ clearCanvas = false } = {}) {
    if (camRetryTimer) { clearTimeout(camRetryTimer); camRetryTimer = null; }
    if (camAbort) {
      try { camAbort.abort(); } catch (_) {}
      camAbort = null;
    }
    camStreamUrlActive = null;
    if (clearCanvas) {
      disposeNativeFullscreenVideo();
      if (camCanvasEl) {
        const ctx = camCanvasEl.getContext('2d');
        if (ctx) ctx.clearRect(0, 0, camCanvasEl.width, camCanvasEl.height);
      }
      camLoaded = false;
      camLastStamp = null;
    }
  }

  async function paintJpegBlob(blob) {
    if (!isOpen || heroMode !== 'camera') return false;
    const canvas = ensureCamCanvas();
    let drawn = false;
    if (typeof createImageBitmap === 'function') {
      try {
        const bmp = await createImageBitmap(blob);
        if (!isOpen || heroMode !== 'camera') {
          bmp.close();
          return false;
        }
        if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
          canvas.width = bmp.width;
          canvas.height = bmp.height;
        }
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(bmp, 0, 0);
          drawn = true;
        }
        bmp.close();
      } catch (_) {
        drawn = false;
      }
    }
    if (!drawn) {
      const objUrl = URL.createObjectURL(blob);
      try {
        const img = new Image();
        img.src = objUrl;
        await img.decode();
        if (!isOpen || heroMode !== 'camera') return false;
        if (canvas.width !== img.naturalWidth || canvas.height !== img.naturalHeight) {
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
        }
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0);
          drawn = true;
        }
      } finally {
        URL.revokeObjectURL(objUrl);
      }
    }
    if (drawn) {
      ensureNativeFullscreenVideo();
      if (!camLoaded) {
        camLoaded = true;
        canvas.classList.add('loaded');
      }
      $('db-cam-loading')?.classList.add('hidden');
      $('db-cam-fallback')?.classList.add('hidden');
    }
    return drawn;
  }

  function selectedCameraEntry() {
    const cam = dash?.camera || {};
    const list = Array.isArray(cam.cameras) && cam.cameras.length ? cam.cameras : null;
    if (list) {
      const hit = list.find((c) => c.id === activeCamId);
      if (hit) return hit;
      activeCamId = list[0].id || 'liveview';
      return list[0];
    }
    return { id: 'liveview', label: 'Chamber', snapshot_url: cam.snapshot_url, stream_url: cam.stream_url };
  }

  function startCameraStream(forceRestart = false) {
    const cam = dash?.camera;
    const st = dash?.status || {};
    const printerOff = !st.connected && st.plug_state === 'OFF';
    if (!isOpen || heroMode !== 'camera' || !cam?.available || printerOff || document.hidden) {
      stopCameraStream({ clearCanvas: printerOff });
      return;
    }
    const selCam = selectedCameraEntry();
    const baseUrl = selCam.snapshot_url || cam.snapshot_url;
    if (!baseUrl) return;
    if (!forceRestart && camAbort && camStreamUrlActive === baseUrl) return;

    stopCameraStream({ clearCanvas: false });
    if (forceRestart) {
      // Force repaint on resume (iOS WebKit may purge backgrounded canvas pixel memory)
      camLastStamp = null;
      if (!camLoaded) {
        $('db-cam-fallback')?.classList.add('hidden');
        $('db-cam-loading')?.classList.remove('hidden');
      }
    }
    const ac = new AbortController();
    camAbort = ac;
    camStreamUrlActive = baseUrl;

    // Sequential double-buffered JPEG snapshot loop:
    // - 100% compatible with iOS Safari WebKit (unlike fetch() on multipart/x-mixed-replace, which WebKit rejects!)
    // - Zero progressive black-bottom scanline flashes over 5G (every frame downloads & decodes completely offscreen before painting!)
    // - Natural backpressure (never queues overlapping fetches on slow cellular) + timestamp dedupe!
    (async () => {
      let consecutiveErrs = 0;
      while (!ac.signal.aborted && isOpen && heroMode === 'camera' && !document.hidden) {
        const t0 = performance.now();
        try {
          const url = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}t=${Date.now()}`;
          const resp = await fetch(url, { signal: ac.signal, cache: 'no-store' });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const stamp = resp.headers.get('X-Camera-Timestamp') || '';
          const blob = await resp.blob();
          if (ac.signal.aborted) break;
          if (blob.size > 512 && (!stamp || stamp !== camLastStamp || !camLoaded)) {
            const ok = await paintJpegBlob(blob);
            if (ok && stamp) camLastStamp = stamp;
          }
          consecutiveErrs = 0;
        } catch (_) {
          if (ac.signal.aborted) break;
          consecutiveErrs += 1;
          if (consecutiveErrs >= 3 && !camLoaded) {
            $('db-cam-loading')?.classList.add('hidden');
            $('db-cam-fallback')?.classList.remove('hidden');
          }
        }
        const elapsed = performance.now() - t0;
        const delayMs = consecutiveErrs > 0 ? Math.min(2500, 600 * consecutiveErrs) : Math.max(180, 650 - elapsed);
        await new Promise((resolve) => {
          camRetryTimer = setTimeout(() => { camRetryTimer = null; resolve(); }, delayMs);
        });
      }
      if (camAbort === ac) {
        camAbort = null;
        camStreamUrlActive = null;
      }
    })();
  }

  function stopSnapPoll() {
    if (snapTimer) { clearInterval(snapTimer); snapTimer = null; }
  }

  function startSnapPollIfNeeded() {
    // Double-buffered fetch stream handles live frames directly without progressive flashes
    stopSnapPoll();
  }

  // ==================== DATA POLLING & LIFECYCLE ====================

  function stopPowerMonitor() {
    if (powerMonitorTimer) { clearInterval(powerMonitorTimer); powerMonitorTimer = null; }
  }

  function settlePowerTransitionIfReady(st) {
    if (!powerTransition || !st) return;
    const elapsed = Date.now() - powerTransition.startedAt;
    if (powerTransition.target === 'off') {
      if (st.plug_state === 'OFF' && !st.connected) {
        powerTransition = null;
        stopPowerMonitor();
        stopCameraStream({ clearCanvas: true });
        toast('Printer powered off', 2200);
      } else if (elapsed > 20000) {
        powerTransition = null;
        stopPowerMonitor();
      }
    } else if (powerTransition.target === 'on') {
      if (st.connected) {
        powerTransition = null;
        stopPowerMonitor();
        toast('Printer online', 2200);
      } else if (elapsed > 90000) {
        powerTransition = null;
        stopPowerMonitor();
      }
    }
  }

  function startPowerMonitor(target) {
    stopPowerMonitor();
    powerTransition = { target, startedAt: Date.now() };
    const intervalMs = target === 'off' ? 750 : 1500;
    powerMonitorTimer = setInterval(() => {
      if (!isOpen || !powerTransition) {
        stopPowerMonitor();
        return;
      }
      refreshDashboard({ silent: true });
    }, intervalMs);
  }

  async function refreshDashboard({ silent = false } = {}) {
    try {
      const data = await apiGet(`/api/printers/${encodeURIComponent(printerId)}/dashboard`);
      dash = data;
      settlePowerTransitionIfReady(data?.status);
      onStatusChange?.(data?.status);
      render();
      if (heroMode !== 'camera') {
        ensureActive3DLoaded();
        if (heroMode === '3d_sliced' && loaded3dHasSlice) sync3DToLiveProgress();
      }
    } catch (e) {
      if (!silent) toast(`Dashboard error: ${e.message}`, 3000);
    }
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(() => {
      if (!isOpen || document.hidden) return;
      refreshDashboard({ silent: true });
    }, 3000);
  }

  function stopCamFrameWatch() {
    if (camFrameTimer) { clearInterval(camFrameTimer); camFrameTimer = null; }
  }

  // Reconnect double-buffered MJPEG camera cleanly when returning from iOS background / app switch
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (isOpen) stopCameraStream({ clearCanvas: false });
    } else if (isOpen) {
      if (heroMode === 'camera') startCameraStream(true);
      refreshDashboard({ silent: true });
    }
  });

  function stopPolling() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    stopPowerMonitor();
    stopSnapPoll();
    stopCamFrameWatch();
    stopCameraStream({ clearCanvas: false });
  }

  async function open(prId = null) {
    if (prId) printerId = prId;
    isOpen = true;
    confirmAction = null;
    tempEditor = null;
    activeClipUrl = null;
    activeClipTitle = null;
    stopCameraStream({ clearCanvas: true });
    powerTransition = null;
    stopPowerMonitor();
    openDashOpt = null;
    animateDashOpt = null;
    heroMode = 'camera';
    render();
    openSheet(root(), scrim());
    await refreshDashboard();
    startCameraStream(true);
    startPolling();
  }

  function exitCamFullscreen() {
    if (!camFullscreen) return;
    camFullscreen = false;
    camFsChromeHidden = false;
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
    }
    render();
  }

  function enterCamFullscreen() {
    if (!dash?.camera?.available) return;
    const vid = ensureNativeFullscreenVideo();
    // 1. iOS Safari native AVPlayerViewController fullscreen (hides Safari chrome, adds pinch-to-zoom, swipe-dismiss & PiP!)
    if (vid && typeof vid.webkitEnterFullscreen === 'function') {
      try {
        vid.play().catch(() => {});
        vid.webkitEnterFullscreen();
        return;
      } catch (_) {}
    }
    // 2. Desktop / Android standard Fullscreen API directly on the live <video> element (zero browser chrome)
    if (vid && typeof vid.requestFullscreen === 'function') {
      try {
        vid.play().catch(() => {});
        vid.requestFullscreen().catch(() => {
          camFullscreen = true;
          camFsChromeHidden = false;
          render();
        });
        return;
      } catch (_) {}
    }
    if (vid && typeof vid.webkitRequestFullscreen === 'function') {
      try {
        vid.play().catch(() => {});
        vid.webkitRequestFullscreen();
        return;
      } catch (_) {}
    }
    // 3. Fallback custom overlay if native fullscreen APIs are unavailable
    camFullscreen = true;
    camFsChromeHidden = false;
    render();
    const ov = $('db-cam-fs-overlay');
    if (ov && ov.requestFullscreen) {
      ov.requestFullscreen().catch(() => {});
    }
  }

  function close() {
    isOpen = false;
    camFullscreen = false;
    camFsChromeHidden = false;
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
    }
    stopPolling();
    stopCameraStream({ clearCanvas: true });
    if (dashView) {
      try { dashView.dispose?.(); } catch (_) {}
      dashView = null;
      loaded3dSig = null;
      loaded3dHasSlice = false;
      loaded3dHasMesh = false;
    }
    closeSheet(root(), scrim());
    onClose?.();
  }

  // ==================== ACTIONS ====================

  async function runControl(action, payload = {}, label = '') {
    if (busyAction) return;
    busyAction = action;
    confirmAction = null;
    if (action === 'plug') {
      startPowerMonitor(payload.on ? 'on' : 'off');
    }
    render();
    try {
      const res = await apiPost(`/api/printers/${encodeURIComponent(printerId)}/control`, { action, ...payload });
      if (label) toast(label, 2200);
      if (dash && res?.status) {
        dash.status = res.status;
        settlePowerTransitionIfReady(res.status);
        onStatusChange?.(res.status);
        render();
      }
      await refreshDashboard({ silent: true });
    } catch (e) {
      if (action === 'plug') {
        powerTransition = null;
        stopPowerMonitor();
      }
      toast(`${action} failed: ${e.message}`, 3500);
    } finally {
      busyAction = null;
      render();
    }
  }

  async function updateAutoPower(patch, msg = '') {
    try {
      const r = await apiPost(`/api/printers/${encodeURIComponent(printerId)}/auto-power`, patch);
      if (dash && r.auto_power) dash.auto_power = r.auto_power;
      if (msg) toast(msg, 2200);
      render();
    } catch (e) {
      toast(`Auto power-off error: ${e.message}`, 3500);
    }
  }

  async function updateVideoMode(mode) {
    try {
      const r = await apiPost(`/api/printers/${encodeURIComponent(printerId)}/video/config`, { mode });
      if (dash && r.video) dash.video = r.video;
      const labels = { hifps: 'Recording all prints', hifps_fail: 'Recording failures only', off: 'Video recording off' };
      toast(labels[mode] || mode, 2000);
      render();
    } catch (e) {
      toast(`Video config error: ${e.message}`, 3500);
    }
  }

  // ==================== RENDERING ====================

  function buildHeroHtml() {
    const st = dash?.status || {};
    const a3 = dash?.active_3d || {};
    const cam = dash?.camera || {};
    const vid = dash?.video || {};
    const active = isPrintingState(st);
    const has3DSliced = Boolean(active && a3.available && a3.has_gcode);
    const has3DModel = Boolean(active && a3.available && a3.has_mesh);
    if (!active && heroMode !== 'camera') heroMode = 'camera';
    const printerOff = !st.connected && st.plug_state === 'OFF';
    const camConnecting = Boolean(cam.available && !camLoaded && !printerOff);

    return `
      <div class="db-hero">
        <div class="db-hero-top">
          <div class="db-hero-tabs" role="tablist">
            <button class="db-htab ${heroMode === 'camera' ? 'active' : ''}" data-hero="camera">Camera</button>
            ${active ? `
              <button class="db-htab ${heroMode === '3d_sliced' ? 'active' : ''}" data-hero="3d_sliced" ${has3DSliced ? '' : 'disabled'}>3D Sliced</button>
              <button class="db-htab ${heroMode === '3d_model' ? 'active' : ''}" data-hero="3d_model" ${has3DModel ? '' : 'disabled'}>3D Model</button>
            ` : ''}
          </div>
          ${vid.recording ? '<div class="db-hero-actions"><span class="db-rec-pill"><span class="db-rec-dot"></span>REC</span></div>' : ''}
        </div>

        <div class="db-hero-stage">
          <div class="db-cam-wrap ${heroMode === 'camera' ? '' : 'hidden'}">
            ${cam.available && !camFullscreen && !printerOff
              ? `<div id="db-cam-slot" class="db-cam-img ${camLoaded ? 'loaded' : ''}"></div>`
              : (printerOff
                ? '<div class="db-cam-empty">Printer powered off</div>'
                : (!cam.available ? '<div class="db-cam-empty">Camera unavailable</div>' : ''))}
            ${cam.available && !printerOff ? `
              <div id="db-cam-loading" class="db-cam-loading ${camConnecting ? '' : 'hidden'}">
                <div class="db-cam-shimmer"></div>
                <div class="db-cam-load-badge">
                  <span class="pd-mini-spin white"></span>
                  <span>Connecting to camera…</span>
                </div>
              </div>
            ` : ''}
            <div id="db-cam-fallback" class="db-cam-empty hidden">Waiting for camera frame…</div>
            ${cam.available && !printerOff && Array.isArray(cam.cameras) && cam.cameras.length > 1 ? `
              <div class="db-cam-angles" role="tablist" aria-label="Camera angle">
                ${cam.cameras.map((c) => `
                  <button type="button" class="db-cam-ang-btn ${selectedCameraEntry().id === c.id ? 'active' : ''}" data-cam-angle="${esc(c.id)}">${esc(c.label || c.id)}</button>
                `).join('')}
              </div>
            ` : ''}
            ${cam.available && !printerOff ? `
              <button class="db-cam-fs-btn" data-act="cam-fullscreen" title="Fullscreen video" aria-label="Fullscreen video">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>
              </button>
            ` : ''}
          </div>

          <div class="db-3d-wrap ${heroMode !== 'camera' ? '' : 'hidden'}">
            <div id="db-3d-host" class="db-3d-host"></div>
            <div id="db-3d-loading" class="db-3d-loading ${loading3d ? '' : 'hidden'}">
              <span class="pd-mini-spin white"></span><span>Loading 3D view…</span>
            </div>
            <div class="db-3d-badges">
              <span id="db-3d-layer-badge" class="db-3d-badge">3D Preview</span>
              <button id="db-3d-follow-btn" class="db-3d-pill ${followLive ? 'active' : ''} ${isPrintingState(st) && heroMode === '3d_sliced' ? '' : 'hidden'}" data-act="toggle-follow">
                ${followLive ? '● Live' : 'Sync'}
              </button>
            </div>
            ${heroMode === '3d_sliced' ? `
              <div class="db-3d-presets">
                <button class="db-3d-chip ${sliceColorMode === 'filament' ? 'active' : ''}" data-act="toggle-slice-color">
                  ${sliceColorMode === 'filament' ? 'Filament' : 'Feature'}
                </button>
              </div>
            ` : ''}
            <div id="db-3d-controls" class="db-3d-slider-bar ${heroMode === '3d_sliced' && loaded3dHasSlice ? '' : 'hidden'}">
              <input id="db-3d-layer-slider" class="db-3d-slider" type="range" min="0" max="1" value="0" aria-label="Inspect layer" />
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function render() {
    const el = root();
    if (!el || !isOpen) return;

    // Preserve scroll position, active WebGL 3D host, AND live MJPEG camera element across 3s polls!
    const prevScrollEl = el.querySelector('.db-scroll');
    const prevScrollTop = prevScrollEl ? prevScrollEl.scrollTop : 0;
    const existing3dHost = $('db-3d-host');
    const preserve3d = Boolean(dashView && existing3dHost);
    if (preserve3d) existing3dHost.remove();
    if (camCanvasEl && camCanvasEl.parentNode) camCanvasEl.remove();

    const pr = dash?.printer || { id: printerId, name: 'Printer', model: 'P1S' };
    const st = dash?.status || null;
    const sm = statusMeta(st);
    const active = isPrintingState(st);
    const paused = st && ['PAUSE', 'PAUSED'].includes(String(st.state || '').toUpperCase());
    const pct = (st && st.connected && Number.isFinite(Number(st.progress))) ? Math.max(0, Math.min(100, Math.round(Number(st.progress)))) : 0;
    const taskName = st?.subtask_name || dash?.active_3d?.name || dash?.job?.plate_name || 'No active print';
    const layerStr = (st?.total_layers > 0) ? `${st.layer_num || 0} / ${st.total_layers}` : '—';
    const remStr = (active && st?.remaining_min != null) ? fmtMinutes(st.remaining_min) : '—';
    const etaStr = (active && st?.remaining_min != null) ? fmtEtaClock(st.remaining_min) : '—';
    const temps = st?.temperatures || {};
    const hms = st?.hms_errors || [];
    const hasErr = hms.length > 0 || Number(st?.print_error || 0) !== 0;
    const ap = dash?.auto_power || {};
    const vid = dash?.video || {};
    const clips = dash?.clips || [];
    const ams0 = (st?.ams_units && st.ams_units[0]) || null;
    const rawTrays = st?.trays || [];
    const extTray = st?.ext_tray || null;
    // Deduplicate EXT slot: prefer live printer vt_tray when connected
    const trays = extTray
      ? [...rawTrays.filter((t) => String(t.slot || '').toUpperCase() !== 'EXT'), extTray]
      : rawTrays;
    const speeds = dash?.speed_levels || [
      { level: 1, label: 'Silent', pct: 50 },
      { level: 2, label: 'Standard', pct: 100 },
      { level: 3, label: 'Sport', pct: 124 },
      { level: 4, label: 'Ludicrous', pct: 166 },
    ];
    const multiPrinter = (dash?.printers || []).length > 1;

    const renderWifiMeterHtml = (wifiSignal) => {
      if (!wifiSignal) return '';
      const m = String(wifiSignal).match(/-?\d+/);
      const dbm = m ? parseInt(m[0], 10) : null;
      const level = dbm == null ? 2 : (dbm >= -60 ? 3 : (dbm >= -75 ? 2 : 1));
      const cls = level === 1 ? 'db-wifi weak' : 'db-wifi';
      const qual = level === 3 ? 'Strong' : (level === 2 ? 'Fair' : 'Weak');
      const tip = `Wi-Fi: ${String(wifiSignal).trim()} (${qual})`;
      return `<span class="${cls}" title="${esc(tip)}" aria-label="${esc(tip)}">` +
        `<svg width="13" height="11" viewBox="0 0 16 14" aria-hidden="true">` +
        `<path d="M2.6 6.1a7.6 7.6 0 0 1 10.8 0" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" opacity="${level >= 3 ? '1' : '0.26'}"/>` +
        `<path d="M5.0 8.5a4.2 4.2 0 0 1 6.0 0" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" opacity="${level >= 2 ? '1' : '0.26'}"/>` +
        `<circle cx="8" cy="11.5" r="1.4" fill="currentColor" opacity="${level >= 1 ? '1' : '0.26'}"/>` +
        `</svg></span>`;
    };

    el.innerHTML = `
      <div class="db-shell">
        <header class="db-header">
          <div class="db-head-left">
            <span class="db-status-dot ${sm.cls}"></span>
            <div class="db-head-titles">
              <div class="db-head-name">${esc(pr.name)}${multiPrinter ? ' ▾' : ''}</div>
              <div class="db-head-sub">${esc(sm.label)}${st?.wifi_signal ? ` · ${renderWifiMeterHtml(st.wifi_signal)}` : ''}</div>
            </div>
          </div>
          <div class="db-head-right">
            ${multiPrinter ? '<button class="db-head-btn" data-act="open-print-drawer" title="Open Print Drawer">Print New</button>' : ''}
            <button class="db-close-btn" data-act="close" aria-label="Close Dashboard">✕</button>
          </div>
        </header>

        <div class="db-scroll">
          ${!dash ? `
            <div class="db-card db-skel-card">
              <div class="shimmer-block" style="height:210px;border-radius:14px"></div>
              <div class="shimmer-block" style="height:72px;border-radius:12px;margin-top:12px"></div>
              <div class="shimmer-block" style="height:64px;border-radius:12px;margin-top:10px"></div>
            </div>
          ` : `
            ${hasErr ? `
              <div class="db-alert-card">
                <div class="db-alert-title">⚠ Printer Alert</div>
                <div class="db-alert-body">
                  ${hms.map((e) => `<div><code>${esc(e.code || e.attr || 'HMS')}</code> ${esc(e.msg || e.error || 'Check printer')}</div>`).join('')}
                  ${Number(st?.print_error || 0) !== 0 && !hms.length ? `<div>Error code <code>${esc(st.print_error)}</code> — inspect the printer before resuming.</div>` : ''}
                </div>
              </div>
            ` : ''}

            ${buildHeroHtml()}

            <!-- Live Progress Card (shown only when a print is active or just finished/failed) -->
            ${(active || st?.state === 'FINISH' || st?.state === 'FAILED') ? `
              <section class="db-card db-prog-card">
                <div class="db-prog-head">
                  <div class="db-prog-title-wrap">
                    <div class="db-prog-name" title="${esc(taskName)}">${esc(taskName)}</div>
                    <div class="db-prog-stage">
                      ${esc(sm.label)}${dash?.active_3d?.bed_label
                        ? (dash.active_3d.bed_temp_mismatch
                          ? ` · <span class="db-warn-txt">⚠ ${esc(dash.active_3d.bed_label)} (${dash.active_3d.gcode_bed_temp_c}°C ≠ ${Math.round(dash.active_3d.live_bed_target_c)}°C)</span>`
                          : ` · ${esc(dash.active_3d.bed_label)}`)
                        : ''}${active && st?.active_slot ? ` · Slot ${esc(st.active_slot)}` : ''}
                    </div>
                  </div>
                  <div class="db-prog-pct ${sm.cls}">${active || st?.state === 'FINISH' ? `${pct}%` : esc(sm.label)}</div>
                </div>
                <div class="db-prog-track">
                  <div class="db-prog-fill ${sm.cls}" style="width:${active || st?.state === 'FINISH' ? pct : 0}%"></div>
                </div>
                <div class="db-stat-grid">
                  <div class="db-stat">
                    <span class="db-stat-lbl">Layer</span>
                    <span class="db-stat-val">${esc(layerStr)}</span>
                  </div>
                  <div class="db-stat">
                    <span class="db-stat-lbl">Remaining</span>
                    <span class="db-stat-val">${esc(remStr)}</span>
                  </div>
                  <div class="db-stat">
                    <span class="db-stat-lbl">Done at</span>
                    <span class="db-stat-val">${esc(etaStr)}</span>
                  </div>
                </div>
              </section>
            ` : ''}

            <!-- Guarded Controls -->
            ${st?.connected ? `
              <section class="db-card db-ctrl-card">
                ${active ? `
                  <div class="db-ctrl-row">
                    ${paused
                      ? `<button class="db-btn db-btn-go" data-confirm="resume" ${busyAction ? 'disabled' : ''}>▶ Resume</button>`
                      : `<button class="db-btn db-btn-warn" data-confirm="pause" ${busyAction ? 'disabled' : ''}>⏸ Pause</button>`}
                    <button class="db-btn db-btn-danger" data-confirm="stop" ${busyAction ? 'disabled' : ''}>■ Stop</button>
                    <button class="db-btn db-btn-ghost ${st.chamber_light ? 'on' : ''}" data-act="toggle-light" ${busyAction ? 'disabled' : ''}>
                      ${st.chamber_light ? '💡 On' : '💡 Off'}
                    </button>
                  </div>
                  <div class="db-speed-row">
                    <span class="db-row-lbl">Speed</span>
                    <div class="db-seg-group">
                      ${speeds.map((sp) => `
                        <button class="db-seg ${Number(st.speed_level) === sp.level ? 'active' : ''}" data-speed="${sp.level}" ${busyAction ? 'disabled' : ''}>
                          ${esc(sp.label)}
                        </button>
                      `).join('')}
                    </div>
                  </div>
                ` : `
                  <div class="db-ctrl-row">
                    <button class="db-btn db-btn-ghost ${st.chamber_light ? 'on' : ''}" data-act="toggle-light" ${busyAction ? 'disabled' : ''}>
                      ${st.chamber_light ? '💡 Light On' : '💡 Light Off'}
                    </button>
                    <button class="db-btn db-btn-primary" data-act="open-print-drawer">Start New Print</button>
                  </div>
                `}
              </section>
            ` : ''}

            <!-- Temperatures -->
            <section class="db-card">
              <div class="db-card-head">
                <span class="db-sec-title">Temperatures${(pr.capabilities?.nozzle_count || 1) > 2 ? ` · ${pr.capabilities.nozzle_count}-Tool Rack` : ''}</span>
                ${st?.connected && (!active || paused) ? '<span class="db-sec-hint">Tap Nozzle or Bed to set</span>' : ''}
              </div>
              <div class="db-temp-grid">
                <button class="db-temp-tile ${tempEditor === 'nozzle' ? 'active' : ''}" data-temp-edit="nozzle" ${st?.connected ? '' : 'disabled'}>
                  <span class="db-temp-lbl">${temps.nozzle_right != null ? 'Nozzle L' : 'Nozzle'}</span>
                  <span class="db-temp-now">${temps.nozzle != null ? `${Math.round(temps.nozzle)}°` : '—'}</span>
                  <span class="db-temp-tgt">${temps.nozzle_target > 0 ? `→ ${Math.round(temps.nozzle_target)}°C` : 'Off'}</span>
                </button>
                ${temps.nozzle_right != null ? `
                  <div class="db-temp-tile static">
                    <span class="db-temp-lbl">Nozzle R</span>
                    <span class="db-temp-now">${Math.round(temps.nozzle_right)}°</span>
                    <span class="db-temp-tgt">${temps.nozzle_right_target > 0 ? `→ ${Math.round(temps.nozzle_right_target)}°C` : 'Off'}</span>
                  </div>
                ` : ''}
                <button class="db-temp-tile ${tempEditor === 'bed' ? 'active' : ''}" data-temp-edit="bed" ${st?.connected ? '' : 'disabled'}>
                  <span class="db-temp-lbl">Bed</span>
                  <span class="db-temp-now">${temps.bed != null ? `${Math.round(temps.bed)}°` : '—'}</span>
                  <span class="db-temp-tgt">${temps.bed_target > 0 ? `→ ${Math.round(temps.bed_target)}°C` : 'Off'}</span>
                </button>
                <div class="db-temp-tile static">
                  <span class="db-temp-lbl">Chamber</span>
                  <span class="db-temp-now">${temps.chamber != null ? `${Math.round(temps.chamber)}°` : '—'}</span>
                  <span class="db-temp-tgt">${temps.chamber_target > 0 ? `→ ${Math.round(temps.chamber_target)}°C` : (pr.capabilities?.chamber_heater ? 'Heater Off' : 'Ambient')}</span>
                </div>
              </div>
              ${tempEditor ? `
                <div class="db-temp-editor">
                  <span class="db-row-lbl">${tempEditor === 'nozzle' ? 'Nozzle target' : 'Bed target'}</span>
                  <div class="db-preset-pills">
                    ${(tempEditor === 'nozzle' ? [0, 140, 200, 220, 250] : [0, 55, 65, 80, 100]).map((c) => `
                      <button class="db-pill-btn" data-set-temp="${tempEditor}:${c}">${c === 0 ? 'Off' : `${c}°C`}</button>
                    `).join('')}
                  </div>
                </div>
              ` : ''}
            </section>

            <!-- AMS & Filaments -->
            <section class="db-card">
              <div class="db-card-head">
                <span class="db-sec-title">AMS &amp; Filaments${(st?.ams_units?.length || 0) > 1 ? ` (${st.ams_units.length} units)` : ''}</span>
                <div class="db-ams-meta">
                  ${(st?.ams_units || []).filter((u) => u.dry_time > 0).map((u) => `<span class="db-dry-pill">${u.id >= 128 ? `HT${u.id - 127}` : (u.id === 32 ? '3H' : (u.id === 33 ? '3P' : `AMS ${u.id + 1}`))} Dry · ${fmtMinutes(u.dry_time)}</span>`).join('')}
                  ${st?.drying && !(st?.ams_units || []).some((u) => u.dry_time > 0) ? '<span class="db-dry-pill">Drying</span>' : ''}
                  ${ams0?.temp != null ? `<span>${Math.round(ams0.temp)}°C</span>` : ''}
                  ${ams0?.humidity_pct != null ? `<span>${Math.round(ams0.humidity_pct)}% RH</span>` : ''}
                  ${st?.ams_cached ? '<span class="db-muted">Cached</span>' : ''}
                </div>
              </div>
              <div class="db-ams-grid">
                ${trays.map((tr) => {
                  const isAct = st?.active_slot && String(st.active_slot).toUpperCase() === String(tr.slot).toUpperCase();
                  const rem = (tr.remain_pct != null && tr.remain_pct >= 0) ? Math.round(tr.remain_pct) : null;
                  const isExt = String(tr.slot || '').toUpperCase() === 'EXT';
                  return `
                    <div class="db-tray ${isAct ? 'active' : ''}">
                      <div class="db-tray-top">
                        <span class="db-swatch" style="background:${esc(tr.color_hex || '#888')}"></span>
                        <span class="db-tray-slot">${esc(tr.slot)}</span>
                        ${isAct ? '<span class="db-tray-live">●</span>' : ''}
                      </div>
                      <div class="db-tray-mat">${esc(tr.material || 'PLA')}</div>
                      <div class="db-tray-sub">${isExt ? 'External' : (rem != null ? `${rem}%` : esc((tr.name || '').slice(0, 12) || 'Loaded'))}</div>
                    </div>
                  `;
                }).join('')}
                ${!trays.length ? '<div class="db-muted">No AMS slots reported</div>' : ''}
              </div>
            </section>

            <!-- Shared Per-Printer Automation & Power Card (same animated options grid as Print Drawer!) -->
            <section class="db-card">
              <div class="db-card-head">
                <span class="db-sec-title">Power &amp; Recording</span>
                <span class="db-sec-hint">Saved per printer</span>
              </div>

              ${renderOptionsGridHtml({
                cols: 2,
                openKey: openDashOpt,
                animateKey: animateDashOpt,
                items: [
                  {
                    key: 'video',
                    title: 'Video',
                    summary: videoSummaryLabel({ mode: vid.mode, hostCap: true }),
                    renderPanel: () => renderVideoOptionPanel({
                      mode: vid.mode || 'off',
                      hostCap: true,
                      includeTimelapse: false,
                      ffmpegAvailable: vid.ffmpeg_available !== false,
                      recording: Boolean(vid.recording),
                      rendering: Boolean(vid.rendering),
                      frameCount: Number(vid.frame_count || 0),
                    }),
                  },
                  {
                    key: 'auto_power',
                    title: 'Auto Off',
                    summary: autoPowerSummaryLabel(ap),
                    accentClass: ap.enabled ? 'auto-on' : '',
                    renderPanel: () => renderAutoPowerOptionPanel({
                      ap,
                      printerName: pr.name,
                      showRules: true,
                      rulesExpanded: autoPowerExpanded,
                    }),
                  },
                ],
              })}

              ${ap.armed ? `
                <div class="db-armed-banner">
                  <span class="db-warn-txt">${esc(ap.hold_reason || `Powering off in ${fmtSeconds(ap.remaining_s)}`)}</span>
                  <button class="db-pill-btn warn" data-act="cancel-autopower">Cancel</button>
                </div>
              ` : ''}

              ${pr.has_smart_plug || st?.plug_state ? `
                <div class="db-auto-row db-divider-top">
                  <div class="db-auto-info">
                    <div class="db-auto-title">Printer Mains Power</div>
                    <div class="db-auto-sub">
                      ${powerTransition
                        ? (powerTransition.target === 'off'
                          ? 'Powering off…'
                          : (st?.plug_state === 'ON' && !st?.connected ? 'Plug ON · Booting printer…' : 'Powering on…'))
                        : (st?.plug_state ? `Plug ${esc(st.plug_state)}` : 'Plug status unknown')}
                      ${!powerTransition && st?.plug_power_w != null ? ` · ${Math.round(st.plug_power_w)} W` : ''}
                    </div>
                  </div>
                  <button class="db-pill-btn ${powerTransition ? 'warn' : (st?.plug_state === 'ON' ? 'danger' : 'go')}" data-confirm="${st?.plug_state === 'ON' ? 'plug_off' : 'plug_on'}" ${busyAction || powerTransition ? 'disabled' : ''}>
                    ${powerTransition
                      ? (powerTransition.target === 'off' ? 'Powering Off…' : 'Powering On…')
                      : (st?.plug_state === 'ON' ? 'Power Off' : 'Power On')}
                  </button>
                </div>
              ` : ''}
            </section>

            <!-- Recent Recordings Thumbnail Strip + History Link -->
            <section class="db-card">
              <div class="db-card-head">
                <span class="db-sec-title">Recent Recordings</span>
                <button class="db-link-btn" data-act="open-history">History →</button>
              </div>
              ${clips.length ? `
                <div class="db-thumb-strip">
                  ${clips.slice(0, 6).map((c) => `
                    <button class="db-thumb-card" data-clip-id="${esc(c.clip_id)}" data-clip-url="${esc(c.url || '')}" data-clip-title="${esc(c.name || c.clip_id)}">
                      <div class="db-thumb-media">
                        ${c.poster_url
                          ? `<img src="${esc(c.poster_url)}" alt="" loading="lazy" />`
                          : '<span class="db-thumb-fallback">▶</span>'}
                        <span class="db-thumb-dot ${c.kind === 'failure' ? 'fail' : 'ok'}"></span>
                        <span class="db-thumb-dur">${esc(fmtSeconds(c.duration_s || 0))}</span>
                        <span class="db-thumb-play">▶</span>
                      </div>
                      <div class="db-thumb-title">${esc(c.name || c.clip_id)}</div>
                      <div class="db-thumb-sub">${esc(fmtRelTime(c.created_at))}</div>
                    </button>
                  `).join('')}
                </div>
              ` : '<div class="db-muted" style="font-size:12.5px">No recordings yet — finished prints appear here.</div>'}
            </section>
          `}
        </div>

        ${confirmAction ? `
          <div class="db-confirm-scrim">
            <div class="db-confirm-card">
              <div class="db-confirm-title">${esc(confirmAction.title)}</div>
              <div class="db-confirm-body">${esc(confirmAction.body)}</div>
              <div class="db-confirm-btns">
                <button class="db-btn db-btn-ghost" data-act="cancel-confirm">Cancel</button>
                <button class="db-btn ${confirmAction.danger ? 'db-btn-danger' : 'db-btn-go'}" data-act="do-confirm">
                  ${esc(confirmAction.confirmLabel || 'Confirm')}
                </button>
              </div>
            </div>
          </div>
        ` : ''}
      </div>
      ${camFullscreen ? `
        <div id="db-cam-fs-overlay" class="db-cam-fs-overlay ${camFsChromeHidden ? 'chrome-hidden' : ''}">
          <div class="db-cam-fs-top">
            <div class="db-cam-fs-meta">
              <span class="db-status-dot ${sm.cls}"></span>
              <span>${esc(pr.name)}${active ? ` · ${pct}% · L${st?.layer_num || 0}/${st?.total_layers || '?'}` : ''}</span>
              ${vid.recording ? '<span class="db-rec-pill"><span class="db-rec-dot"></span>REC</span>' : ''}
            </div>
            <button class="db-cam-fs-close" data-act="exit-cam-fullscreen" aria-label="Exit fullscreen">✕</button>
          </div>
          <div class="db-cam-fs-stage" data-act="toggle-fs-chrome">
            <div id="db-cam-slot" class="db-cam-fs-img"></div>
          </div>
        </div>
      ` : ''}
    `;

    // Re-attach preserved WebGL 3D host & double-buffered live camera canvas seamlessly (zero flicker / zero flash)!
    if (preserve3d) {
      const placeholder = $('db-3d-host');
      if (placeholder && placeholder.parentNode) {
        placeholder.parentNode.replaceChild(existing3dHost, placeholder);
        dashView.resize();
      }
    }
    const camSlot = $('db-cam-slot');
    if (camSlot && camSlot.parentNode) {
      const canvas = ensureCamCanvas();
      canvas.className = camFullscreen ? 'db-cam-fs-img' : `db-cam-img ${camLoaded ? 'loaded' : ''}`;
      camSlot.parentNode.replaceChild(canvas, camSlot);
    }
    const newScrollEl = el.querySelector('.db-scroll');
    if (newScrollEl && prevScrollTop > 0) newScrollEl.scrollTop = prevScrollTop;

    wireEvents();
    animateDashOpt = null;
    if (heroMode !== 'camera') renderHeroOverlay();
    if (heroMode === 'camera') startCameraStream(false);
    else stopCameraStream({ clearCanvas: false });
  }

  function wireEvents() {
    const el = root();
    if (!el) return;

    stopCamFrameWatch();

    const slider = $('db-3d-layer-slider');
    if (slider) {
      slider.addEventListener('input', () => {
        followLive = false;
        manualLayerIdx = Number(slider.value);
        sync3DToLiveProgress();
      });
    }

    el.querySelectorAll('[data-hero]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.hero;
        if (!next || next === heroMode) return;
        // Stop double-buffered MJPEG stream cleanly when leaving camera tab
        if (heroMode === 'camera') {
          stopCameraStream({ clearCanvas: false });
        }
        heroMode = next;
        render();
        if (heroMode === 'camera') {
          startCameraStream(true);
        } else {
          ensureActive3DLoaded();
        }
      });
    });

    el.querySelectorAll('[data-cam-angle]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const nextCam = btn.dataset.camAngle;
        if (!nextCam || nextCam === activeCamId) return;
        activeCamId = nextCam;
        camLastStamp = null;
        render();
        startCameraStream(true);
      });
    });

    el.querySelectorAll('[data-speed]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const lvl = Number(btn.dataset.speed);
        runControl('speed', { level: lvl }, `Speed set to ${btn.textContent.trim()}`);
      });
    });

    el.querySelectorAll('[data-temp-edit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const k = btn.dataset.tempEdit;
        tempEditor = (tempEditor === k) ? null : k;
        render();
      });
    });

    el.querySelectorAll('[data-set-temp]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [which, val] = btn.dataset.setTemp.split(':');
        const c = Number(val);
        tempEditor = null;
        runControl(which === 'nozzle' ? 'temp_nozzle' : 'temp_bed', { target: c },
          `${which === 'nozzle' ? 'Nozzle' : 'Bed'} ${c === 0 ? 'turned off' : `set to ${c}°C`}`);
      });
    });

    el.querySelectorAll('[data-confirm]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const act = btn.dataset.confirm;
        if (act === 'pause') {
          confirmAction = { action: 'pause', payload: {}, title: 'Pause Print?', body: 'The printer will park the toolhead and wait until you resume.', confirmLabel: 'Pause Print', danger: false };
        } else if (act === 'resume') {
          confirmAction = { action: 'resume', payload: {}, title: 'Resume Print?', body: 'Make sure the build plate and nozzle are clear before resuming.', confirmLabel: 'Resume Print', danger: false };
        } else if (act === 'stop') {
          confirmAction = { action: 'stop', payload: {}, title: 'Stop Print Permanently?', body: 'This cancels the active job immediately and cannot be resumed.', confirmLabel: 'Stop Print', danger: true };
        } else if (act === 'plug_off') {
          const active = isPrintingState(dash?.status);
          confirmAction = {
            action: 'plug', payload: { on: false },
            title: active ? 'Cut Mains Power While Printing?' : 'Power Off Printer?',
            body: active ? 'WARNING: A print is currently running! Cutting mains power will abort it mid-layer.' : 'Turns off the printer smart plug.',
            confirmLabel: 'Power Off', danger: true,
          };
        } else if (act === 'plug_on') {
          runControl('plug', { on: true }, 'Powering on printer…');
          return;
        }
        render();
      });
    });

    bindOptionsGridEvents(el, {
      openKey: openDashOpt,
      onSetOpenKey: (nextKey, { animated } = {}) => {
        openDashOpt = nextKey;
        animateDashOpt = animated ? nextKey : null;
        render();
      },
      onVideoMode: (mode) => updateVideoMode(mode),
      onAutoPowerPatch: (patch) => {
        if (patch.toggle) {
          const next = !dash?.auto_power?.enabled;
          updateAutoPower({ enabled: next }, next ? 'Auto power-off enabled' : 'Auto power-off disabled');
        } else {
          const lbl = patch.delay_min ? `Auto power-off delay: ${patch.delay_min}m` : '';
          updateAutoPower(patch, lbl);
        }
      },
      onToggleApRules: () => {
        autoPowerExpanded = !autoPowerExpanded;
        render();
      },
    });

    el.querySelectorAll('[data-clip-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (onOpenHistory) {
          const cid = btn.dataset.clipId;
          close();
          onOpenHistory({ printerId, clipId: cid });
          return;
        }
        activeClipUrl = btn.dataset.clipUrl;
        activeClipTitle = btn.dataset.clipTitle;
        render();
      });
    });

    el.querySelectorAll('[data-act]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const a = btn.dataset.act;
        if (a === 'close') close();
        else if (a === 'open-print-drawer') {
          close();
          onOpenPrintDrawer?.();
        } else if (a === 'open-history') {
          close();
          onOpenHistory?.({ printerId });
        } else if (a === 'cam-fullscreen') {
          enterCamFullscreen();
        } else if (a === 'exit-cam-fullscreen') {
          exitCamFullscreen();
        } else if (a === 'toggle-fs-chrome') {
          camFsChromeHidden = !camFsChromeHidden;
          const ov = $('db-cam-fs-overlay');
          if (ov) ov.classList.toggle('chrome-hidden', camFsChromeHidden);
        } else if (a === 'toggle-light') {
          const next = !dash?.status?.chamber_light;
          runControl('light', { on: next }, next ? 'Chamber light on' : 'Chamber light off');
        } else if (a === 'toggle-follow') {
          followLive = !followLive;
          sync3DToLiveProgress();
        } else if (a === 'toggle-slice-color') {
          sliceColorMode = sliceColorMode === 'feature' ? 'filament' : 'feature';
          render();
          sync3DToLiveProgress();
        } else if (a === 'toggle-autopower') {
          const next = !dash?.auto_power?.enabled;
          updateAutoPower({ enabled: next }, next ? 'Auto power-off enabled' : 'Auto power-off disabled');
        } else if (a === 'cancel-autopower') {
          updateAutoPower({ cancel_countdown: true }, 'Auto power-off countdown cancelled');
        } else if (a === 'toggle-ap-rules') {
          autoPowerExpanded = !autoPowerExpanded;
          render();
        } else if (a === 'close-clip') {
          activeClipUrl = null;
          activeClipTitle = null;
          render();
        } else if (a === 'cancel-confirm') {
          confirmAction = null;
          render();
        } else if (a === 'do-confirm' && confirmAction) {
          const ca = confirmAction;
          runControl(ca.action, ca.payload, `${ca.confirmLabel} sent`);
        }
      });
    });
  }

  // Close on scrim click or Escape
  const sc = scrim();
  if (sc) sc.addEventListener('click', () => close());
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen) {
      if (camFullscreen) exitCamFullscreen();
      else close();
    }
  });
  document.addEventListener('fullscreenchange', () => {
    if (camFullscreen && !document.fullscreenElement) {
      camFullscreen = false;
      camFsChromeHidden = false;
      render();
    }
  });

  return {
    open,
    close,
    isOpen: () => isOpen,
    refresh: () => isOpen && refreshDashboard({ silent: true }),
  };
}
