// Shared Animated 2-Column Options Grid Component (used by both Print Drawer & Printer Dashboard).
// Tapping any option tile smoothly expands its detail panel in a full-width row directly beneath
// that tile's row, while keeping Video & Auto Power-Off controls 100% unified per printer.

import { chevronHtml, closeAccordion, animateAccordionsIn } from './ui_motion.js';

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function normalizeVideoMode(video) {
  if (!video) return 'off';
  if (typeof video.mode === 'string' && ['hifps', 'hifps_fail', 'off'].includes(video.mode.toLowerCase())) {
    return video.mode.toLowerCase();
  }
  if (!video.hifps) return 'off';
  return video.fail_only ? 'hifps_fail' : 'hifps';
}

export function videoSummaryLabel({ mode = 'off', timelapse = false, hostCap = true } = {}) {
  const m = hostCap ? String(mode || 'off').toLowerCase() : 'off';
  const tl = Boolean(timelapse);
  if (m === 'hifps' && tl) return 'All + TL';
  if (m === 'hifps_fail' && tl) return 'Failures + TL';
  if (m === 'hifps') return 'All Prints';
  if (m === 'hifps_fail') return 'Failures Only';
  if (tl) return 'Timelapse';
  return 'Off';
}

export function autoPowerSummaryLabel(ap) {
  if (!ap || !ap.enabled) return 'Off';
  if (ap.armed && ap.remaining_s != null) {
    const mins = Math.max(1, Math.round(Number(ap.remaining_s) / 60));
    return `In ${mins}m`;
  }
  return `${Number(ap.delay_min || 60)}m delay`;
}

export function renderVideoOptionPanel({
  mode = 'off',
  timelapse = false,
  hostCap = true,
  includeTimelapse = false,
  ffmpegAvailable = true,
  recording = false,
  rendering = false,
  frameCount = 0,
} = {}) {
  const m = String(mode || 'off').toLowerCase();
  const sub = rendering
    ? 'Encoding MP4 clip…'
    : (recording
      ? `Recording now · ${frameCount || 0} frames`
      : (ffmpegAvailable ? 'Saved per printer · MP4 + synced telemetry' : 'Install ffmpeg on host to enable MP4 recording'));
  return `
    <div class="og-panel-card">
      ${hostCap ? `
        <div class="og-panel-head">
          <div>
            <strong>Host Video Recording</strong>
            <small>${esc(sub)}</small>
          </div>
        </div>
        <div class="db-seg-group og-seg">
          <button class="db-seg ${m === 'hifps' ? 'active' : ''}" data-og-vmode="hifps">All Prints</button>
          <button class="db-seg ${m === 'hifps_fail' ? 'active' : ''}" data-og-vmode="hifps_fail">Failures Only</button>
          <button class="db-seg ${m === 'off' ? 'active' : ''}" data-og-vmode="off">Off</button>
        </div>
      ` : ''}
      ${includeTimelapse ? `
        <div class="pd-chk-row og-tl-row" data-og-timelapse="1">
          <span class="pl-chk ${timelapse ? 'on' : ''}">${timelapse ? '✓' : ''}</span>
          <div><strong>Bambu SD Timelapse</strong><small>On-printer layer timelapse (requires re-slice)</small></div>
        </div>
      ` : ''}
    </div>
  `;
}

export function renderAutoPowerOptionPanel({
  ap = {},
  printerName = 'Printer',
  showRules = true,
  rulesExpanded = false,
} = {}) {
  const enabled = Boolean(ap.enabled);
  const delayMin = Number(ap.delay_min || 60);
  const coolC = Number(ap.cool_nozzle_c || 50);
  return `
    <div class="og-panel-card">
      <div class="pg-row">
        <div>
          <strong>Auto Power-Off (${esc(printerName)})</strong>
          <small>Saved per printer · synced everywhere</small>
        </div>
        <button class="pg-tog ${enabled ? 'on' : ''}" data-og-ap-tog="1" aria-label="Toggle Auto Power-Off"></button>
      </div>
      <div class="pd-heat-sec">
        <div class="pd-sec-title">Idle Delay After Finish / Dry</div>
        <div class="pg-chips">
          ${[30, 60, 90, 120].map((m) => `<button class="pg-chip ${enabled && delayMin === m ? 'on' : ''}" data-og-ap-delay="${m}">${m}m</button>`).join('')}
        </div>
      </div>
      <div class="pd-heat-desc">
        ${enabled
          ? `Powers off <strong>${delayMin}m</strong> after print/dry once nozzle cools below ${coolC}°C.`
          : 'Auto power-off disabled for this printer.'}
      </div>
      ${showRules && enabled ? `
        <button class="db-link-btn og-rules-btn" data-og-ap-rules="1">
          ${rulesExpanded ? 'Hide safety rules ▴' : 'Safety rules (AMS dry hold, nozzle cooldown, failure) ▾'}
        </button>
        ${rulesExpanded ? `
          <div class="db-rules-list">
            <label class="db-check"><input type="checkbox" data-og-ap-flag="on_finish" ${ap.on_finish !== false ? 'checked' : ''} /> Power off after finished print</label>
            <label class="db-check"><input type="checkbox" data-og-ap-flag="on_dry" ${ap.on_dry !== false ? 'checked' : ''} /> Hold during AMS dry &amp; power off after</label>
            <label class="db-check"><input type="checkbox" data-og-ap-flag="on_failure" ${ap.on_failure !== false ? 'checked' : ''} /> Power off after uncancelled failure (waits for clip)</label>
          </div>
        ` : ''}
      ` : ''}
    </div>
  `;
}

/**
 * Render a 2-column options grid where tapping any tile expands its detail panel
 * directly in a full-width row immediately below that tile's row.
 */
export function renderOptionsGridHtml({ items = [], openKey = null, animateKey = null, cols = 2 } = {}) {
  const rows = [];
  for (let i = 0; i < items.length; i += cols) {
    rows.push(items.slice(i, i + cols));
  }
  return `
    <div class="og-grid" style="--og-cols:${cols}">
      ${rows.map((row) => {
        const openItem = row.find((it) => it.key === openKey) || null;
        const shouldAnimate = Boolean(openItem && animateKey === openItem.key);
        return `
          ${row.map((it) => {
            const isOpen = it.key === openKey;
            return `
              <button class="og-tile ${it.accentClass || ''} ${isOpen ? 'open' : ''}" id="${it.id ? esc(it.id) : ''}" data-og-key="${esc(it.key)}">
                <strong><span>${esc(it.title)}</span> ${chevronHtml(isOpen)}</strong>
                <span>${esc(it.summary)}</span>
              </button>
            `;
          }).join('')}
          ${openItem ? `
            <div class="og-row-panel ui-acc ${shouldAnimate ? '' : 'open'}" data-og-panel="${esc(openItem.key)}" ${shouldAnimate ? `data-acc-enter="${esc(openItem.key)}"` : ''}>
              <div class="ui-acc-inner">${openItem.renderPanel()}</div>
            </div>
          ` : ''}
        `;
      }).join('')}
    </div>
  `;
}

/**
 * Wire tile expand/collapse (with smooth animated collapse!) and shared Video/Auto-Off controls.
 */
export function bindOptionsGridEvents(container, {
  openKey = null,
  onSetOpenKey,
  onVideoMode,
  onTimelapse,
  onAutoPowerPatch,
  onToggleApRules,
} = {}) {
  if (!container) return;
  animateAccordionsIn(container);

  container.querySelectorAll('[data-og-key]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const k = btn.dataset.ogKey;
      if (openKey === k) {
        const panel = container.querySelector(`[data-og-panel="${CSS.escape(k)}"]`);
        btn.classList.remove('open');
        btn.querySelector('.ui-chev')?.classList.remove('open');
        if (panel) {
          closeAccordion(panel, { onClosed: () => onSetOpenKey?.(null, { animated: false }) });
        } else {
          onSetOpenKey?.(null, { animated: false });
        }
      } else {
        onSetOpenKey?.(k, { animated: true });
      }
    });
  });

  container.querySelectorAll('[data-og-vmode]').forEach((btn) => {
    btn.addEventListener('click', () => onVideoMode?.(btn.dataset.ogVmode));
  });

  container.querySelectorAll('[data-og-timelapse]').forEach((row) => {
    row.addEventListener('click', () => onTimelapse?.());
  });

  container.querySelectorAll('[data-og-ap-tog]').forEach((btn) => {
    btn.addEventListener('click', () => onAutoPowerPatch?.({ toggle: true }));
  });

  container.querySelectorAll('[data-og-ap-delay]').forEach((btn) => {
    btn.addEventListener('click', () => onAutoPowerPatch?.({ enabled: true, delay_min: Number(btn.dataset.ogApDelay) }));
  });

  container.querySelectorAll('[data-og-ap-rules]').forEach((btn) => {
    btn.addEventListener('click', () => onToggleApRules?.());
  });

  container.querySelectorAll('[data-og-ap-flag]').forEach((inp) => {
    inp.addEventListener('change', () => onAutoPowerPatch?.({ [inp.dataset.ogApFlag]: Boolean(inp.checked) }));
  });
}
