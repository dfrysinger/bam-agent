// Full-Screen Chronological Print History — multi-printer timeline, inline MP4 player,
// and bidirectional video-synced telemetry graph (temperatures, fans, AMS, layer progress).

import { openSheet, closeSheet } from './ui_motion.js';
import { escHtml as esc, fmtDuration, fmtBytes as _fmtBytes, fmtDateTime as fmtDate } from './shared/utils.js';
import { apiGet } from './shared/api.js';

const fmtBytes = (b) => _fmtBytes(b, { emptyZero: true });

const CHART_GROUPS = {
  temps: {
    label: 'Temps',
    unit: '°C',
    series: [
      { key: 'n', label: 'Nozzle', color: '#fb923c', unit: '°C' },
      { key: 'nt', label: 'Nozzle Tgt', color: 'rgba(251, 146, 60, 0.45)', unit: '°C', dashed: true },
      { key: 'n2', label: 'Nozzle R', color: '#f43f5e', unit: '°C' },
      { key: 'nt2', label: 'Nozzle R Tgt', color: 'rgba(244, 63, 94, 0.45)', unit: '°C', dashed: true },
      { key: 'b', label: 'Bed', color: '#38bdf8', unit: '°C' },
      { key: 'bt', label: 'Bed Tgt', color: 'rgba(56, 189, 248, 0.45)', unit: '°C', dashed: true },
      { key: 'c', label: 'Chamber', color: '#a78bfa', unit: '°C' },
      { key: 'ct', label: 'Chamber Tgt', color: 'rgba(167, 139, 250, 0.45)', unit: '°C', dashed: true },
    ],
  },
  fans: {
    label: 'Fans',
    unit: '%',
    fixedMin: 0,
    fixedMax: 100,
    series: [
      { key: 'fp', label: 'Part Fan', color: '#22d3ee', unit: '%' },
      { key: 'fa', label: 'Aux Fan', color: '#34d399', unit: '%' },
      { key: 'fc', label: 'Chamber Fan', color: '#f472b6', unit: '%' },
    ],
  },
  ams: {
    label: 'AMS',
    unit: '',
    series: [
      { key: 'at', label: 'AMS Temp', color: '#facc15', unit: '°C' },
      { key: 'ah', label: 'AMS RH', color: '#60a5fa', unit: '%' },
    ],
  },
  progress: {
    label: 'Progress',
    unit: '',
    series: [
      { key: 'l', label: 'Layer', color: '#34d399', unit: '' },
      { key: 'sp', label: 'Speed', color: '#fbbf24', unit: '%' },
    ],
  },
};

export function createHistoryUI({ $, toast, onOpenDashboard }) {
  let isOpen = false;
  let items = [];
  let printers = [];
  let filterPrinter = ''; // '' = all printers
  let filterKind = '';    // '' | 'print' | 'failure'
  let loadingList = false;

  // Detail state
  let activeDetail = null;   // full item with telemetry
  let loadingDetail = false;
  let detailReqSeq = 0;
  let activeGroup = 'temps';
  let cursorIdx = 0;
  let rafId = null;
  let draggingChart = false;

  function root() { return $('print-history'); }
  function scrim() { return $('print-history-scrim'); }

  function stopSyncLoop() {
    if (rafId != null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function detachVideo() {
    const vid = $('ph-video');
    if (vid) {
      try { vid.pause(); } catch (_) {}
      vid.removeAttribute('src');
      try { vid.load(); } catch (_) {}
    }
  }

  async function loadList({ silent = false } = {}) {
    loadingList = true;
    if (!activeDetail && !silent) render();
    try {
      const qs = new URLSearchParams();
      if (filterPrinter) qs.set('printer_id', filterPrinter);
      if (filterKind) qs.set('kind', filterKind);
      qs.set('limit', '60');
      const data = await apiGet(`/api/history?${qs.toString()}`);
      items = data.items || [];
      printers = data.printers || [];
    } catch (e) {
      toast(`History error: ${e.message}`, 3000);
    } finally {
      loadingList = false;
      if (!activeDetail) render();
    }
  }

  async function openDetail(printerId, clipId) {
    const reqSeq = ++detailReqSeq;
    stopSyncLoop();
    detachVideo();
    loadingDetail = true;
    activeDetail = { printer_id: printerId, clip_id: clipId, name: 'Loading…' };
    cursorIdx = 0;
    render();
    try {
      const data = await apiGet(`/api/history/${encodeURIComponent(printerId)}/${encodeURIComponent(clipId)}`);
      if (reqSeq !== detailReqSeq || !isOpen || !activeDetail) return;
      activeDetail = data.item;
      cursorIdx = 0;
      // Pick first chart group that actually has non-null samples
      const samples = activeDetail?.telemetry?.samples || [];
      activeGroup = pickDefaultGroup(samples);
    } catch (e) {
      if (reqSeq !== detailReqSeq) return;
      toast(`Could not load print details: ${e.message}`, 3200);
      activeDetail = null;
    } finally {
      if (reqSeq !== detailReqSeq) return;
      loadingDetail = false;
      render();
      if (activeDetail) {
        drawChart();
        updateReadout();
        startSyncLoop();
      }
    }
  }

  function pickDefaultGroup(samples) {
    for (const gk of ['temps', 'fans', 'ams', 'progress']) {
      if (groupHasData(gk, samples)) return gk;
    }
    return 'temps';
  }

  function groupHasData(gk, samples) {
    const g = CHART_GROUPS[gk];
    if (!g || !samples.length) return false;
    return g.series.some((s) => samples.some((pt) => pt[s.key] != null));
  }

  async function open({ printerId = '', clipId = null } = {}) {
    isOpen = true;
    filterPrinter = printerId || '';
    filterKind = '';
    activeDetail = null;
    openSheet(root(), scrim());
    if (clipId && printerId) {
      loadList({ silent: true }); // refresh list in background without clobbering detail view
      await openDetail(printerId, clipId);
    } else {
      await loadList();
    }
  }

  function close() {
    isOpen = false;
    detailReqSeq += 1;
    stopSyncLoop();
    detachVideo();
    activeDetail = null;
    closeSheet(root(), scrim());
  }

  // ==================== BIDIRECTIONAL VIDEO <-> CHART SYNC ====================

  function samplesList() {
    return activeDetail?.telemetry?.samples || [];
  }

  function sampleIdxForVideoTime(curTime, duration) {
    const samples = samplesList();
    if (!samples.length) return 0;
    const fps = Number(activeDetail?.telemetry?.fps || activeDetail?.fps || 12);
    const targetFrame = curTime * fps;
    // If samples have numeric frame indices `f`, binary-search nearest frame
    const hasFrameIdx = samples.some((s) => typeof s.f === 'number');
    if (hasFrameIdx) {
      let lo = 0;
      let hi = samples.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if ((samples[mid].f ?? 0) < targetFrame) lo = mid + 1;
        else hi = mid;
      }
      if (lo > 0 && Math.abs((samples[lo - 1].f ?? 0) - targetFrame) < Math.abs((samples[lo].f ?? 0) - targetFrame)) {
        return lo - 1;
      }
      return lo;
    }
    if (duration > 0) {
      const frac = Math.max(0, Math.min(1, curTime / duration));
      return Math.round(frac * (samples.length - 1));
    }
    return 0;
  }

  function seekVideoToSample(idx) {
    const samples = samplesList();
    if (!samples.length) return;
    const clamped = Math.max(0, Math.min(samples.length - 1, idx));
    cursorIdx = clamped;
    const vid = $('ph-video');
    if (vid && Number.isFinite(vid.duration) && vid.duration > 0) {
      const s = samples[clamped];
      const fps = Number(activeDetail?.telemetry?.fps || activeDetail?.fps || 12);
      let targetT;
      if (typeof s.f === 'number' && fps > 0) {
        targetT = Math.max(0, Math.min(vid.duration, s.f / fps));
      } else {
        targetT = (clamped / Math.max(1, samples.length - 1)) * vid.duration;
      }
      if (Math.abs(vid.currentTime - targetT) > 0.03) {
        vid.currentTime = targetT;
      }
    }
    drawChart();
    updateReadout();
  }

  function startSyncLoop() {
    stopSyncLoop();
    const step = () => {
      if (!isOpen || !activeDetail) return;
      const vid = $('ph-video');
      const samples = samplesList();
      if (vid && samples.length && !draggingChart && !vid.paused) {
        const nextIdx = sampleIdxForVideoTime(vid.currentTime, vid.duration);
        if (nextIdx !== cursorIdx) {
          cursorIdx = nextIdx;
          drawChart();
          updateReadout();
        }
      }
      rafId = requestAnimationFrame(step);
    };
    rafId = requestAnimationFrame(step);
  }

  function updateReadout() {
    const strip = $('ph-readout');
    const legendEl = $('ph-legend');
    const samples = samplesList();
    if (!samples.length) return;
    const s = samples[Math.max(0, Math.min(samples.length - 1, cursorIdx))] || {};
    const totL = activeDetail?.total_layers || '';
    if (strip) {
      const chips = [];
      if (s.t != null) chips.push(`<span class="ph-ro-chip"><b>Time</b> ${esc(fmtDuration(s.t))}</span>`);
      if (s.l != null) chips.push(`<span class="ph-ro-chip"><b>Layer</b> ${s.l}${totL ? `/${totL}` : ''}</span>`);
      if (s.p != null) chips.push(`<span class="ph-ro-chip"><b>Prog</b> ${Math.round(s.p)}%</span>`);
      if (s.n != null) chips.push(`<span class="ph-ro-chip"><b>${s.n2 != null ? 'Nozzle L' : 'Nozzle'}</b> ${Math.round(s.n)}°${s.nt ? `→${Math.round(s.nt)}°` : ''}</span>`);
      if (s.n2 != null) chips.push(`<span class="ph-ro-chip"><b>Nozzle R</b> ${Math.round(s.n2)}°${s.nt2 ? `→${Math.round(s.nt2)}°` : ''}</span>`);
      if (s.b != null) chips.push(`<span class="ph-ro-chip"><b>Bed</b> ${Math.round(s.b)}°${s.bt ? `→${Math.round(s.bt)}°` : ''}</span>`);
      if (s.c != null) chips.push(`<span class="ph-ro-chip"><b>Chamber</b> ${Math.round(s.c)}°${s.ct ? `→${Math.round(s.ct)}°` : ''}</span>`);
      if (Array.isArray(s.ams) && s.ams.length > 1) {
        s.ams.forEach((u) => {
          const lbl = u.id >= 128 ? `HT${u.id - 127}` : (u.id === 32 ? 'AMS 3H' : (u.id === 33 ? 'AMS 3P' : `AMS ${u.id + 1}`));
          const bits = [];
          if (u.t != null) bits.push(`${Math.round(u.t)}°`);
          if (u.h != null) bits.push(`${Math.round(u.h)}%`);
          if (u.d > 0) bits.push(`Dry ${u.d}m`);
          if (bits.length) chips.push(`<span class="ph-ro-chip"><b>${esc(lbl)}</b> ${esc(bits.join(' · '))}</span>`);
        });
      } else if (s.at != null || s.ah != null) {
        chips.push(`<span class="ph-ro-chip"><b>AMS</b> ${s.at != null ? `${Math.round(s.at)}°` : ''}${s.at != null && s.ah != null ? ' · ' : ''}${s.ah != null ? `${Math.round(s.ah)}%` : ''}</span>`);
      }
      if (s.fp != null) chips.push(`<span class="ph-ro-chip"><b>Part Fan</b> ${Math.round(s.fp)}%</span>`);
      if (s.fa != null) chips.push(`<span class="ph-ro-chip"><b>Aux</b> ${Math.round(s.fa)}%</span>`);
      if (s.fc != null) chips.push(`<span class="ph-ro-chip"><b>Ch Fan</b> ${Math.round(s.fc)}%</span>`);
      if (s.sl) chips.push(`<span class="ph-ro-chip"><b>Slot</b> ${esc(s.sl)}</span>`);
      if (s.an != null && s.n2 != null) chips.push(`<span class="ph-ro-chip"><b>Active</b> ${s.an === 1 ? 'Right' : 'Left'}</span>`);
      if (s.sp != null) chips.push(`<span class="ph-ro-chip"><b>Speed</b> ${Math.round(s.sp)}%</span>`);
      if (Array.isArray(s.ev) && s.ev.length) {
        s.ev.forEach((ev) => {
          const isAlert = ev.kind === 'hms' || ev.kind === 'error';
          chips.push(`<span class="ph-ro-chip ${isAlert ? 'alert' : ''}"><b>${isAlert ? '⚠' : '●'}</b> ${esc(ev.label || ev.kind)}</span>`);
        });
      }
      strip.innerHTML = chips.join('');
    }
    if (legendEl) {
      const grp = CHART_GROUPS[activeGroup] || CHART_GROUPS.temps;
      legendEl.innerHTML = grp.series
        .filter((ser) => !ser.dashed && samples.some((pt) => pt[ser.key] != null))
        .map((ser) => {
          const val = s[ser.key];
          const txt = val != null ? `${Math.round(val)}${ser.unit}` : '—';
          return `<span class="ph-leg-item"><span class="ph-leg-dot" style="background:${ser.color}"></span>${esc(ser.label)} <b>${esc(txt)}</b></span>`;
        }).join('');
    }
  }

  function drawChart() {
    const canvas = $('ph-chart-canvas');
    if (!canvas) return;
    const samples = samplesList();
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = Math.round(rect.width * dpr);
    const H = Math.round(rect.height * dpr);
    if (canvas.width !== W || canvas.height !== H) {
      canvas.width = W;
      canvas.height = H;
    }
    const ctx = canvas.getContext('2d');
    ctx.save();
    ctx.scale(dpr, dpr);
    const cw = rect.width;
    const ch = rect.height;
    ctx.clearRect(0, 0, cw, ch);

    const padL = 36;
    const padR = 12;
    const padT = 12;
    const padB = 22;
    const plotW = Math.max(10, cw - padL - padR);
    const plotH = Math.max(10, ch - padT - padB);

    const grp = CHART_GROUPS[activeGroup] || CHART_GROUPS.temps;
    const activeSeries = grp.series.filter((ser) => samples.some((pt) => pt[ser.key] != null));
    if (!samples.length || !activeSeries.length) {
      ctx.fillStyle = '#64748b';
      ctx.font = '12px -apple-system, BlinkMacSystemFont, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(`No ${grp.label.toLowerCase()} telemetry in this recording`, cw / 2, ch / 2 + 4);
      ctx.restore();
      return;
    }

    let yMin = grp.fixedMin != null ? grp.fixedMin : Infinity;
    let yMax = grp.fixedMax != null ? grp.fixedMax : -Infinity;
    if (grp.fixedMin == null || grp.fixedMax == null) {
      for (const ser of activeSeries) {
        for (const pt of samples) {
          const v = pt[ser.key];
          if (v == null) continue;
          if (v < yMin) yMin = v;
          if (v > yMax) yMax = v;
        }
      }
      if (!Number.isFinite(yMin)) { yMin = 0; yMax = 100; }
      const span = Math.max(5, yMax - yMin);
      yMin = Math.max(0, Math.floor((yMin - span * 0.08) / 5) * 5);
      yMax = Math.ceil((yMax + span * 0.12) / 5) * 5;
      if (yMax <= yMin) yMax = yMin + 10;
    }

    const xOf = (i) => padL + (samples.length > 1 ? (i / (samples.length - 1)) * plotW : plotW * 0.5);
    const yOf = (v) => padT + plotH - ((v - yMin) / (yMax - yMin)) * plotH;

    // Horizontal gridlines & Y labels
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.07)';
    ctx.lineWidth = 1;
    ctx.fillStyle = '#64748b';
    ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'right';
    const ticks = 4;
    for (let k = 0; k <= ticks; k++) {
      const frac = k / ticks;
      const val = yMin + (yMax - yMin) * (1 - frac);
      const y = padT + plotH * frac;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(cw - padR, y);
      ctx.stroke();
      ctx.fillText(`${Math.round(val)}${grp.unit}`, padL - 5, y + 3.5);
    }

    // X-axis time labels (start, mid, end)
    ctx.textAlign = 'center';
    const t0 = samples[0]?.t ?? 0;
    const tMid = samples[Math.floor(samples.length / 2)]?.t ?? 0;
    const tEnd = samples[samples.length - 1]?.t ?? 0;
    ctx.fillText(fmtDuration(t0), padL + 10, ch - 6);
    if (samples.length > 2) ctx.fillText(fmtDuration(tMid), padL + plotW * 0.5, ch - 6);
    ctx.fillText(fmtDuration(tEnd), cw - padR - 12, ch - 6);

    // Draw series paths
    for (const ser of activeSeries) {
      ctx.save();
      ctx.strokeStyle = ser.color;
      ctx.lineWidth = ser.dashed ? 1.25 : 2;
      if (ser.dashed) ctx.setLineDash([4, 4]);
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < samples.length; i++) {
        const v = samples[i][ser.key];
        if (v == null) { started = false; continue; }
        const x = xOf(i);
        const y = yOf(v);
        if (!started) { ctx.moveTo(x, y); started = true; }
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.restore();
    }

    // Timeline event markers (HMS / error alerts in red, filament/tool swaps in teal)
    ctx.save();
    for (let i = 0; i < samples.length; i++) {
      const evs = samples[i]?.ev;
      if (!Array.isArray(evs) || !evs.length) continue;
      const ex = xOf(i);
      const isAlert = evs.some((e) => e.kind === 'hms' || e.kind === 'error');
      ctx.strokeStyle = isAlert ? 'rgba(248, 113, 113, 0.85)' : 'rgba(45, 212, 191, 0.65)';
      ctx.lineWidth = isAlert ? 2 : 1.25;
      ctx.beginPath();
      ctx.moveTo(ex, padT);
      ctx.lineTo(ex, padT + plotH);
      ctx.stroke();
      ctx.fillStyle = isAlert ? '#f87171' : '#2dd4bf';
      ctx.beginPath();
      ctx.arc(ex, padT + 3, isAlert ? 3.5 : 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    // Playhead cursor line + active value dots
    const ci = Math.max(0, Math.min(samples.length - 1, cursorIdx));
    const cx = xOf(ci);
    ctx.save();
    ctx.strokeStyle = 'rgba(248, 250, 252, 0.85)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(cx, padT - 2);
    ctx.lineTo(cx, padT + plotH + 2);
    ctx.stroke();

    const curPt = samples[ci] || {};
    for (const ser of activeSeries) {
      if (ser.dashed) continue;
      const v = curPt[ser.key];
      if (v == null) continue;
      const cy = yOf(v);
      ctx.fillStyle = ser.color;
      ctx.beginPath();
      ctx.arc(cx, cy, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
    ctx.restore();
    ctx.restore();
  }

  // ==================== RENDERING ====================

  function renderListHtml() {
    const multiPrinter = printers.length > 1 || Boolean(filterPrinter);
    return `
      <header class="db-header">
        <div class="db-head-left">
          <div class="db-head-titles">
            <div class="db-head-name">Print History</div>
            <div class="db-head-sub">${items.length} ${items.length === 1 ? 'print' : 'prints'}${filterPrinter ? ` · ${esc(printers.find((p) => p.id === filterPrinter)?.name || filterPrinter)}` : ' · All Printers'}</div>
          </div>
        </div>
        <div class="db-head-right">
          <button class="db-close-btn" data-act="close" aria-label="Close History">✕</button>
        </div>
      </header>

      <div class="ph-filters">
        <div class="db-seg-group ph-kind-seg">
          <button class="db-seg ${filterKind === '' ? 'active' : ''}" data-kind="">All</button>
          <button class="db-seg ${filterKind === 'print' ? 'active' : ''}" data-kind="print">Completed</button>
          <button class="db-seg ${filterKind === 'failure' ? 'active' : ''}" data-kind="failure">Failed</button>
        </div>
        ${multiPrinter ? `
          <div class="ph-pr-chips">
            <button class="ph-chip ${filterPrinter === '' ? 'active' : ''}" data-pr="">All Printers</button>
            ${printers.map((p) => `
              <button class="ph-chip ${filterPrinter === p.id ? 'active' : ''}" data-pr="${esc(p.id)}">${esc(p.name)}</button>
            `).join('')}
          </div>
        ` : ''}
      </div>

      <div class="db-scroll ph-list-scroll">
        ${loadingList ? `
          <div class="db-card">
            <div class="shimmer-block" style="height:68px;border-radius:12px"></div>
            <div class="shimmer-block" style="height:68px;border-radius:12px;margin-top:10px"></div>
          </div>
        ` : !items.length ? `
          <div class="db-card ph-empty">
            <div class="ph-empty-title">No recorded prints yet</div>
            <div class="ph-empty-sub">Completed and failed prints appear here with their video recording and synced telemetry graph.</div>
          </div>
        ` : items.map((c) => {
          const isFail = c.kind === 'failure';
          const durTxt = c.print_duration_s > 0 ? fmtDuration(c.print_duration_s) : (c.duration_s > 0 ? `${fmtDuration(c.duration_s)} clip` : '');
          const layTxt = c.total_layers > 0 ? `L${c.layer_num || 0}/${c.total_layers}` : '';
          return `
            <button class="ph-item-card" data-open-pr="${esc(c.printer_id)}" data-open-clip="${esc(c.clip_id)}">
              <div class="ph-thumb">
                ${c.poster_url
                  ? `<img src="${esc(c.poster_url)}" alt="" loading="lazy" />`
                  : `<span class="ph-thumb-ico">${c.has_video ? '▶' : '📈'}</span>`}
                ${c.has_video ? '<span class="ph-play-dot">▶</span>' : ''}
              </div>
              <div class="ph-item-body">
                <div class="ph-item-top">
                  <span class="ph-item-name">${esc(c.name || c.clip_id)}</span>
                  <span class="db-clip-badge ${isFail ? 'fail' : 'ok'}">${isFail ? 'Failed' : 'Completed'}</span>
                </div>
                <div class="ph-item-meta">
                  ${printers.length > 1 ? `<span class="ph-pr-tag">${esc(c.printer_name || c.printer_id)}</span>` : ''}
                  ${layTxt ? `<span>${esc(layTxt)}</span>` : ''}
                  ${durTxt ? `<span>${esc(durTxt)}</span>` : ''}
                  <span>${esc(fmtDate(c.created_at))}</span>
                </div>
                <div class="ph-item-tags">
                  ${c.has_video ? `<span class="ph-tag">Video ${esc(fmtDuration(c.duration_s || 0))}${c.size_bytes ? ` · ${esc(fmtBytes(c.size_bytes))}` : ''}</span>` : ''}
                  ${c.has_telemetry ? '<span class="ph-tag tele">Telemetry Graph</span>' : ''}
                </div>
              </div>
              <span class="sb-chev">›</span>
            </button>
          `;
        }).join('')}
      </div>
    `;
  }

  function renderDetailHtml() {
    const it = activeDetail;
    const isFail = it.kind === 'failure';
    const samples = samplesList();
    const hasSamples = samples.length > 0;
    return `
      <header class="db-header">
        <div class="db-head-left">
          <button class="db-head-btn ph-back-btn" data-act="back-list">‹ History</button>
          <div class="db-head-titles">
            <div class="db-head-name">${esc(it.name || it.clip_id)}</div>
            <div class="db-head-sub">
              ${esc(it.printer_name || it.printer_id)} · ${isFail ? 'Failed' : 'Completed'}${it.total_layers ? ` · L${it.layer_num || 0}/${it.total_layers}` : ''}${it.created_at ? ` · ${esc(fmtDate(it.created_at))}` : ''}
            </div>
          </div>
        </div>
        <div class="db-head-right">
          ${onOpenDashboard ? `<button class="db-head-btn" data-act="open-pr-dash">Printer</button>` : ''}
          <button class="db-close-btn" data-act="close" aria-label="Close History">✕</button>
        </div>
      </header>

      <div class="db-scroll ph-detail-scroll">
        ${loadingDetail ? `
          <div class="db-card">
            <div class="shimmer-block" style="height:220px;border-radius:14px"></div>
            <div class="shimmer-block" style="height:170px;border-radius:14px;margin-top:12px"></div>
          </div>
        ` : `
          ${it.has_video && it.url ? `
            <div class="ph-video-card">
              <video id="ph-video" class="ph-video" src="${esc(it.url)}" ${it.poster_url ? `poster="${esc(it.poster_url)}"` : ''} controls playsinline preload="metadata"></video>
            </div>
          ` : `
            <div class="db-card ph-novideo-note">No video saved for this print — showing recorded machine telemetry.</div>
          `}

          ${hasSamples ? `
            <section class="db-card ph-tele-card">
              <div class="db-card-head">
                <span class="db-sec-title">Machine Telemetry</span>
                <span class="db-sec-hint">${it.has_video ? 'Drag graph to scrub video' : 'Drag to inspect'}</span>
              </div>
              <div id="ph-readout" class="ph-readout"></div>
              <div class="db-seg-group ph-grp-seg">
                ${Object.entries(CHART_GROUPS).map(([gk, g]) => `
                  <button class="db-seg ${activeGroup === gk ? 'active' : ''}" data-cgrp="${gk}" ${groupHasData(gk, samples) ? '' : 'disabled'}>
                    ${esc(g.label)}
                  </button>
                `).join('')}
              </div>
              <div id="ph-legend" class="ph-legend"></div>
              <div class="ph-chart-wrap">
                <canvas id="ph-chart-canvas" class="ph-chart-canvas"></canvas>
              </div>
            </section>
          ` : `
            <section class="db-card ph-tele-empty">
              <div class="db-sec-title" style="margin-bottom:4px">Telemetry Graph</div>
              <div class="ph-empty-sub">This recording was saved before per-frame telemetry logging was enabled. Future prints automatically record nozzle, bed, chamber, AMS, and fan speeds synced to the video scrubber.</div>
            </section>
          `}

          <section class="db-card ph-meta-card">
            <div class="db-stat-grid">
              <div class="db-stat">
                <span class="db-stat-lbl">Outcome</span>
                <span class="db-stat-val">${isFail ? 'Failed' : 'Completed'}</span>
              </div>
              <div class="db-stat">
                <span class="db-stat-lbl">Layers</span>
                <span class="db-stat-val">${it.total_layers ? `${it.layer_num || 0} / ${it.total_layers}` : '—'}</span>
              </div>
              <div class="db-stat">
                <span class="db-stat-lbl">${it.print_duration_s > 0 ? 'Print Time' : 'Clip'}</span>
                <span class="db-stat-val">${it.print_duration_s > 0 ? esc(fmtDuration(it.print_duration_s)) : esc(fmtDuration(it.duration_s || 0))}</span>
              </div>
            </div>
          </section>
        `}
      </div>
    `;
  }

  function render() {
    const el = root();
    if (!el || !isOpen) return;
    el.innerHTML = `<div class="db-shell ph-shell">${activeDetail ? renderDetailHtml() : renderListHtml()}</div>`;
    wireEvents();
  }

  function wireEvents() {
    const el = root();
    if (!el) return;

    el.querySelectorAll('[data-act]').forEach((b) => {
      b.onclick = () => {
        const a = b.dataset.act;
        if (a === 'close') close();
        else if (a === 'back-list') {
          detailReqSeq += 1;
          stopSyncLoop();
          detachVideo();
          activeDetail = null;
          render();
          if (!items.length) loadList();
        } else if (a === 'open-pr-dash' && activeDetail?.printer_id) {
          const pid = activeDetail.printer_id;
          close();
          onOpenDashboard?.(pid);
        }
      };
    });

    el.querySelectorAll('[data-kind]').forEach((b) => {
      b.onclick = () => {
        filterKind = b.dataset.kind || '';
        loadList();
      };
    });

    el.querySelectorAll('[data-pr]').forEach((b) => {
      b.onclick = () => {
        filterPrinter = b.dataset.pr || '';
        loadList();
      };
    });

    el.querySelectorAll('[data-open-clip]').forEach((b) => {
      b.onclick = () => openDetail(b.dataset.openPr, b.dataset.openClip);
    });

    el.querySelectorAll('[data-cgrp]').forEach((b) => {
      b.onclick = () => {
        if (b.disabled) return;
        activeGroup = b.dataset.cgrp;
        el.querySelectorAll('[data-cgrp]').forEach((x) => x.classList.toggle('active', x.dataset.cgrp === activeGroup));
        drawChart();
        updateReadout();
      };
    });

    const vid = $('ph-video');
    if (vid) {
      const syncFromVideo = () => {
        if (draggingChart) return;
        const samples = samplesList();
        if (!samples.length) return;
        const idx = sampleIdxForVideoTime(vid.currentTime, vid.duration);
        if (idx !== cursorIdx) {
          cursorIdx = idx;
          drawChart();
          updateReadout();
        }
      };
      vid.addEventListener('timeupdate', syncFromVideo);
      vid.addEventListener('seeked', syncFromVideo);
      vid.addEventListener('loadedmetadata', syncFromVideo);
    }

    const canvas = $('ph-chart-canvas');
    if (canvas) {
      const scrubAtClientX = (clientX) => {
        const samples = samplesList();
        if (!samples.length) return;
        const rect = canvas.getBoundingClientRect();
        const padL = 36;
        const padR = 12;
        const plotW = Math.max(10, rect.width - padL - padR);
        const frac = Math.max(0, Math.min(1, (clientX - rect.left - padL) / plotW));
        const idx = Math.round(frac * (samples.length - 1));
        seekVideoToSample(idx);
      };
      canvas.addEventListener('pointerdown', (e) => {
        draggingChart = true;
        canvas.setPointerCapture?.(e.pointerId);
        scrubAtClientX(e.clientX);
      });
      canvas.addEventListener('pointermove', (e) => {
        if (!draggingChart) return;
        scrubAtClientX(e.clientX);
      });
      const endDrag = () => { draggingChart = false; };
      canvas.addEventListener('pointerup', endDrag);
      canvas.addEventListener('pointercancel', endDrag);
    }
  }

  window.addEventListener('resize', () => {
    if (isOpen && activeDetail) drawChart();
  });
  const sc = scrim();
  if (sc) sc.addEventListener('click', () => close());
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen) close();
  });

  return {
    open,
    close,
    isOpen: () => isOpen,
  };
}
