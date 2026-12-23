// Self-contained G-code Inspector — pure tokenizer, plain-English token/line explainer,
// chapter builder, raw-mode virtual scroller, live printer telemetry HUD, and step-play controller.

import { escHtml, safeCssColor } from './shared/utils.js';

export function featColorForName(featName, sliceHdr = null) {
  if (sliceHdr?.feat_names && sliceHdr?.feat_colors) {
    const idx = sliceHdr.feat_names.indexOf(featName);
    if (idx >= 0 && sliceHdr.feat_colors[idx]) return sliceHdr.feat_colors[idx];
  }
  return '#7b8aa0';
}

export function tokenizeGcodeLine(rawText) {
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

const GCODE_CMD_MAP = {
  G0:    ['Rapid Travel', 'Move nozzle quickly to a new spot without extruding filament'],
  G1:    ['Linear Move', 'Move in a straight line — prints plastic when E is present, or travels/retracts'],
  G2:    ['Clockwise Arc', 'Move along a smooth clockwise circular curve (reduces tiny straight segments)'],
  G3:    ['Counter-Clockwise Arc', 'Move along a smooth counter-clockwise circular curve'],
  G4:    ['Dwell (Pause)', 'Hold the nozzle still for a set time before continuing'],
  G17:   ['XY Arc Plane', 'Sets circular arcs (G2/G3) to lie flat in the horizontal X/Y plane'],
  G28:   ['Home Axes', 'Move print head and bed to endstops so the printer knows exact 0,0,0'],
  G29:   ['Auto Bed Level', 'Probe the build plate to compensate for tiny surface tilt/waviness'],
  G90:   ['Absolute Coords', 'X/Y/Z numbers mean exact positions on the bed (e.g. X120 = 120 mm from left)'],
  G91:   ['Relative Coords', 'X/Y/Z numbers mean distance from current position (e.g. Z0.4 = lift 0.4 mm)'],
  G92:   ['Set Position', 'Re-zeroes an axis counter without moving motors (commonly G92 E0 resets extruder)'],
  M73:   ['Print Progress', 'Updates the printer screen with % complete and estimated minutes left'],
  M82:   ['Absolute Extrusion', 'E values are cumulative total filament pushed since last G92 E0'],
  M83:   ['Relative Extrusion', 'Each E value is the exact mm of filament pushed (or retracted) for that single move'],
  M104:  ['Set Nozzle Temp', 'Starts heating/cooling the hotend to S°C without pausing the print'],
  M106:  ['Set Fan Speed', 'Sets cooling fan speed (P = which fan, S = 0–255 power)'],
  M107:  ['Turn Fan Off', 'Stops the part cooling fan (0% power)'],
  M109:  ['Wait for Nozzle Temp', 'Heats hotend to S°C and waits until it stabilizes before printing'],
  M140:  ['Set Bed Temp', 'Sets heated build plate target to S°C without pausing'],
  M190:  ['Wait for Bed Temp', 'Heats build plate to S°C and waits until it reaches temperature'],
  M204:  ['Set Acceleration', 'Sets how aggressively the print head speeds up and brakes into corners (mm/s²)'],
  M205:  ['Cornering / Jerk', 'Limits sudden velocity changes at sharp turns to prevent ringing/ghosting'],
  M220:  ['Speed Override', 'Scales all print speeds by a percentage'],
  M221:  ['Flow Override', 'Scales filament extrusion multiplier by a percentage'],
  M400:  ['Wait for Moves', 'Flushes motion buffer — waits until all queued moves physically finish'],
  M486:  ['Object Tag', 'Identifies which part on the plate is printing (enables Skip Object on failure)'],
  M620:  ['AMS Filament Swap', 'Bambu command coordinating automatic filament unload/load'],
  M621:  ['AMS Swap Complete', 'Finishes Bambu AMS filament changeover'],
  M622:  ['Bambu Conditional', 'Firmware check used in Bambu start/end/AMS macros'],
  M623:  ['End Conditional', 'Closes a Bambu firmware M622 block'],
  M900:  ['Pressure Advance', 'Tunes nozzle pressure compensation (K-factor) for crisp corners and seams'],
  M1002: ['Bambu Status', 'Bambu printer status / diagnostic hook'],
};

export function explainGcodeToken(tok, cmd, item = null) {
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
  if (GCODE_CMD_MAP[up]) {
    return { title: GCODE_CMD_MAP[up][0], desc: GCODE_CMD_MAP[up][1] };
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

export function buildGcodeChapters(lines) {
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

export function summarizeMoveChapter(ch) {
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

const GC_CHEV_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5L10.5 8L6 12.5"/></svg>';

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

export function createGcodeInspector(ctx) {
  const {
    $, toast, printView, bindHoldRepeat,
    getState, getSliceMeta, getLoadedPlateKey, getFilData,
    getLayerList, getActiveLayerIdx, getActiveLayerProg,
    setLayerProgression, setActiveLayerIndex,
    pushState, syncViewportHeight, paintProgMinimap,
  } = ctx;

  let gcodeOpen = false;
  let gcodeMode = 'plain'; // 'plain' (Collapsible English chapters) | 'raw' (exact G-code lines)
  let gcodeMovesOnly = false;
  const gcodeCache = new Map(); // `${plateKey}|${layerNum}` -> payload
  let gcodeCurrentData = null;
  let gcodeChapters = [];
  const gcodeExpandedChapters = new Set();
  let gcodeAutoOpenedChapterId = null;
  let gcodeActiveRowEl = null;
  let activeGcodeLineLn = null;
  let gcodeGlossDismissed = false;
  let gcodeSelectedTokEl = null;

  const filInfoCache = new Map();
  let filInfoCacheKey = '';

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

  function resolveSliceFilamentInfo(filIdx) {
    const hdr = printView.slice3d?.hdr;
    const sliceMeta = getSliceMeta();
    const filData = getFilData();
    const cols = hdr?.filament_colours || sliceMeta?.filament_colours || [];
    const types = hdr?.filament_types || sliceMeta?.filament_types || [];
    const idx = Math.max(0, Number.isFinite(filIdx) ? filIdx : 0);
    const ck = `${getLoadedPlateKey()}|${cols.length}|${filData?.ams?.length || 0}|${filData?.catalog?.records?.length || 0}`;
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

  function updateDashboard(item, tokInfo = null) {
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

  function findLineForSeg(segVal) {
    const lines = gcodeCurrentData?.lines;
    if (!lines || !lines.length) return null;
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
            updateDashboard(item, null);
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
          updateDashboard(item, info ? { tok: t.text, ...info } : null);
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
        updateDashboard(item, null);
        setLayerProgression(item.seg, { fromGcodeClick: true, trackNozzle: true, nozzleItem: item });
        renderRawViewport(true);
      };
      frag.appendChild(row);
    }
    inner.appendChild(frag);
  }

  function highlightForSeg(segVal, scrollIntoView = true, targetLn = null) {
    if (!gcodeOpen || !gcodeCurrentData) return;
    const lnWanted = targetLn != null ? targetLn : activeGcodeLineLn;
    const activeItem = (lnWanted != null ? findLineByLn(lnWanted) : null) || findLineForSeg(segVal);
    if (targetLn == null) {
      rawVirt.selectedTokIdx = -1;
      updateDashboard(activeItem);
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

  function renderLines(opts = {}) {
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
      updateDashboard(null);
      updateGcodeModeUi();
      list.innerHTML = '<div class="muted" style="padding:10px">No G-code lines for this layer.</div>';
      return;
    }

    const activeLayerProg = getActiveLayerProg();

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
        highlightForSeg(activeLayerProg, false);
      } else {
        highlightForSeg(activeLayerProg, true);
      }
      return;
    }
    rawVirt.inner = null;
    list.onscroll = null;

    // Plain-English Collapsible Chapters Mode
    gcodeChapters = buildGcodeChapters(gcodeCurrentData.lines);
    updateGcodeModeUi();
    const frag = document.createDocumentFragment();
    const sliceHdr = printView.slice3d?.hdr || null;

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
          <span class="gc-ch-dot" style="background:${safeCssColor(featColorForName(ch.feat, sliceHdr), '#7b8aa0')}"></span>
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
          <span class="gc-ch-dot" style="background:${safeCssColor(fInfo?.hex, '#c586ff')}"></span>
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
        if (ch.type !== 'setting' && e.target.closest('.gc-ch-chev')) {
          if (gcodeExpandedChapters.has(ch.id)) {
            gcodeExpandedChapters.delete(ch.id);
            if (gcodeAutoOpenedChapterId === ch.id) gcodeAutoOpenedChapterId = null;
          } else {
            gcodeExpandedChapters.add(ch.id);
          }
          renderLines({ preserveScroll: true, anchorChapterId: ch.id });
          return;
        }
        const firstItem = ch.items.find((it) => it.plain) || ch.items[0];
        if (!firstItem) return;
        const alreadyOnThisCh = activeGcodeLineLn != null && ch.items.some((it) => it.ln === activeGcodeLineLn);
        if (ch.type !== 'setting' && alreadyOnThisCh && gcodeExpandedChapters.has(ch.id)) {
          gcodeExpandedChapters.delete(ch.id);
          if (gcodeAutoOpenedChapterId === ch.id) gcodeAutoOpenedChapterId = null;
          renderLines({ preserveScroll: true, anchorChapterId: ch.id });
          return;
        }
        activeGcodeLineLn = firstItem.ln;
        updateDashboard(firstItem);
        setLayerProgression(firstItem.seg, { fromGcodeClick: true, trackNozzle: true, nozzleItem: firstItem });
        if (ch.type !== 'setting' && !gcodeExpandedChapters.has(ch.id)) {
          if (gcodeAutoOpenedChapterId && gcodeAutoOpenedChapterId !== ch.id) {
            gcodeExpandedChapters.delete(gcodeAutoOpenedChapterId);
          }
          gcodeExpandedChapters.add(ch.id);
          gcodeAutoOpenedChapterId = ch.id;
          renderLines({ preserveScroll: true, anchorChapterId: ch.id });
        } else {
          highlightForSeg(firstItem.seg, false, firstItem.ln);
        }
      };
      chEl.appendChild(head);

      if (isOpen && ch.type !== 'setting') {
        const body = document.createElement('div');
        body.className = 'gc-ch-body';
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
            renderLines({ preserveScroll: true, anchorChapterId: ch.id });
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
            updateDashboard(item);
            setLayerProgression(item.seg, { fromGcodeClick: true, trackNozzle: true, nozzleItem: item });
            highlightForSeg(item.seg, false, item.ln);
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
            renderLines({ preserveScroll: true, anchorChapterId: ch.id });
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
      highlightForSeg(activeLayerProg, false);
    } else {
      highlightForSeg(activeLayerProg, true);
    }
  }

  async function loadForActiveLayer() {
    if (!gcodeOpen || !getSliceMeta()) return;
    const layers = getLayerList();
    const lay = layers[getActiveLayerIdx()];
    if (!lay) return;
    const startPlateKey = getLoadedPlateKey();
    const ck = `${startPlateKey}|${lay.layer}`;
    gcodeExpandedChapters.clear();
    gcodeAutoOpenedChapterId = null;
    activeGcodeLineLn = null;
    if (gcodeCache.has(ck)) {
      gcodeCurrentData = gcodeCache.get(ck);
      renderLines();
      return;
    }
    $('gcode-list').innerHTML = '<div class="muted" style="padding:10px">Loading G-code...</div>';
    const r = await fetch(`/api/slice/layer/${lay.layer}/gcode`);
    if (!r.ok || getLoadedPlateKey() !== startPlateKey) {
      if (getLoadedPlateKey() === startPlateKey) {
        $('gcode-list').innerHTML = '<div class="muted" style="padding:10px">G-code unavailable for this layer.</div>';
      }
      return;
    }
    const data = await r.json();
    if (getLoadedPlateKey() !== startPlateKey) return;
    if (Array.isArray(data?.lines)) {
      for (let i = 0; i < data.lines.length; i++) data.lines[i]._idx = i;
    }
    gcodeCache.set(ck, data);
    if (getLayerList()[getActiveLayerIdx()]?.layer !== lay.layer) return;
    gcodeCurrentData = data;
    renderLines();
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

  async function step(delta) {
    const activeLayerProg = getActiveLayerProg();
    if (!gcodeOpen) {
      setLayerProgression(activeLayerProg + delta, { trackNozzle: true });
      return;
    }
    if (!gcodeCurrentData) await loadForActiveLayer();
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
    const activeLayerIdx = getActiveLayerIdx();
    if (nextIdx >= steps.length) {
      if (activeLayerIdx + 1 < layers.length) {
        await setActiveLayerIndex(activeLayerIdx + 1, { prog: 0 });
        await loadForActiveLayer();
        const nextSteps = getSteppableGcodeItems();
        if (nextSteps.length) {
          const first = nextSteps[0];
          activeGcodeLineLn = first.item.ln;
          if (gcodeMode === 'plain' && first.ch && first.ch.type !== 'setting') {
            gcodeExpandedChapters.add(first.ch.id);
            gcodeAutoOpenedChapterId = first.ch.id;
            renderLines();
          }
          updateDashboard(first.item);
          setLayerProgression(first.item.seg, { fromGcodeClick: true, trackNozzle: true, nozzleItem: first.item });
          highlightForSeg(first.item.seg, true, first.item.ln);
        }
        toast(`Layer ${layers[getActiveLayerIdx()].layer}`, 1100);
      } else {
        toast('End of print', 1100);
      }
      return;
    }
    if (nextIdx < 0) {
      if (activeLayerIdx > 0) {
        await setActiveLayerIndex(activeLayerIdx - 1);
        await loadForActiveLayer();
        const prevSteps = getSteppableGcodeItems();
        if (prevSteps.length) {
          const last = prevSteps[prevSteps.length - 1];
          activeGcodeLineLn = last.item.ln;
          if (gcodeMode === 'plain' && last.ch && last.ch.type !== 'setting') {
            gcodeExpandedChapters.add(last.ch.id);
            gcodeAutoOpenedChapterId = last.ch.id;
            renderLines();
          }
          updateDashboard(last.item);
          setLayerProgression(last.item.seg, { fromGcodeClick: true, trackNozzle: true, nozzleItem: last.item });
          highlightForSeg(last.item.seg, true, last.item.ln);
        }
        toast(`Layer ${layers[getActiveLayerIdx()].layer}`, 1100);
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
        renderLines({ preserveScroll: true });
      }
    }
    updateDashboard(target.item);
    setLayerProgression(target.item.seg, { fromGcodeClick: true, trackNozzle: true, nozzleItem: target.item });
    highlightForSeg(target.item.seg, true, target.item.ln);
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

  function setOpen(open, sync = true) {
    const state = getState();
    const canOpen = !!(state?.world === 'print' && getSliceMeta());
    gcodeOpen = !!open && canOpen;
    $('gcode-panel').classList.toggle('hidden', !gcodeOpen);
    $('stage').classList.toggle('gcode-open', gcodeOpen);
    $('btn-gcode-toggle').classList.toggle('active', gcodeOpen);
    printView.setNozzleKeepVisibleAtEnd(gcodeOpen);
    if (!gcodeOpen) printView.setNozzlePose(null);
    if (gcodeOpen) loadForActiveLayer();
    if (sync) pushState({ gcode_open: gcodeOpen });
    setTimeout(() => {
      syncViewportHeight();
      if (getState()?.world === 'print' && printView.slice3d) paintProgMinimap();
    }, 180);
  }

  function bindEvents() {
    $('btn-gcode-toggle').onclick = () => setOpen(!gcodeOpen);
    const gcodeHoldOpts = {
      initialDelay: 300,
      interval: (ms) => (gcodeMode === 'raw' ? (ms > 1400 ? 55 : 90) : (ms > 1500 ? 90 : 145)),
    };
    bindHoldRepeat($('btn-gcode-prev'), () => step(-1), gcodeHoldOpts);
    bindHoldRepeat($('btn-gcode-next'), () => step(+1), gcodeHoldOpts);
    bindHoldRepeat($('btn-gcode-mob-prev'), () => step(-1), gcodeHoldOpts);
    bindHoldRepeat($('btn-gcode-mob-next'), () => step(+1), gcodeHoldOpts);
    document.querySelectorAll('#gcode-mode-seg .gc-mode-btn').forEach((btn) => {
      btn.onclick = () => {
        const next = btn.dataset.gcmode === 'raw' ? 'raw' : 'plain';
        if (next === gcodeMode) return;
        gcodeMode = next;
        renderLines();
      };
    });
    $('btn-gcode-expand-all').onclick = () => {
      const expandable = gcodeChapters.filter((c) => c.type !== 'setting');
      const allOpen = expandable.length > 0 && gcodeExpandedChapters.size >= expandable.length;
      gcodeExpandedChapters.clear();
      if (!allOpen) {
        for (const c of expandable) gcodeExpandedChapters.add(c.id);
      }
      renderLines({ preserveScroll: true });
    };
    $('chk-gcode-moves').onchange = () => {
      gcodeMovesOnly = $('chk-gcode-moves').checked;
      renderLines({ preserveScroll: true });
    };
  }

  return {
    isOpen: () => gcodeOpen,
    setOpen,
    loadForActiveLayer,
    renderLines,
    highlightForSeg,
    step,
    updateDashboard,
    buildTransitionTrailForItem,
    clearActiveLine: () => { activeGcodeLineLn = null; },
    resetLayerData: () => {
      gcodeCurrentData = null;
      gcodeChapters = [];
      gcodeExpandedChapters.clear();
      gcodeAutoOpenedChapterId = null;
      activeGcodeLineLn = null;
    },
    clearCache: () => { gcodeCache.clear(); },
    bindEvents,
  };
}
