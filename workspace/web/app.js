// Shared Workspace Controller — coordinates SSE two-way sync, Slice Explorer,
// Assembly Color Studio, Shared Filament Catalog, My Spools, Live AMS, and Pins.

import { SliceView } from './slice_view.js';
import { AssemblyView } from './assembly_view.js';

const $ = (id) => document.getElementById(id);

let state = null;
let sliceMeta = null;
let asmMeta = null;
let filData = { ams: [], my_spools: [], catalog: { records: [], brands: [], materials: [], finish_presets: {} } };
let pinMode = false;
let applyScope = 'part';     // 'part' | 'same' | 'all'
let partCategory = 'printed'; // 'printed' | 'hardware'
let lastClickedPartIdx = -1;
let suppressPush = false;
let pushTimer = null;

function toast(msg, ms = 2400) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.add('hidden'), ms);
}

function pushStateDebounced(patch, delay = 140) {
  if (suppressPush) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => pushState(patch), delay);
}

async function pushState(patch) {
  if (suppressPush) return;
  try {
    await fetch('/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...patch, source: 'browser' }),
    });
  } catch (_) {}
}

const sliceView = new SliceView($('slice-canvas'), {
  onViewportChange: (bbox) => pushStateDebounced({ viewport_2d: { bbox: bbox.map((v) => +v.toFixed(2)) } }),
  onHoverCoords: (x, y) => { $('slice-coords').textContent = `X=${x.toFixed(1)}  Y=${y.toFixed(1)} mm`; },
  onDropPin: (pin) => promptAndAddPin(pin),
});

function isPartPrinted(p) {
  return p && p.printed !== false;
}

function partsInActiveCategory() {
  const parts = asmMeta?.parts || [];
  return parts.filter((p) => (partCategory === 'printed' ? isPartPrinted(p) : !isPartPrinted(p)));
}

function setPartCategory(cat) {
  partCategory = cat === 'hardware' ? 'hardware' : 'printed';
  lastClickedPartIdx = -1;
  document.querySelectorAll('#part-cat-tabs .seg').forEach((b) => {
    b.classList.toggle('active', b.dataset.pcat === partCategory);
  });
  $('parts-list-title').textContent = partCategory === 'printed' ? 'Printed Parts' : 'Non-Printed / Hardware';
  $('groups-title').textContent = partCategory === 'printed' ? 'Printed Color Groups' : 'Hardware Color Groups';
  // Keep only selections belonging to the active category so printed & hardware never mix accidentally
  const allowed = new Set(partsInActiveCategory().map((p) => p.id));
  asmView.selectParts([...asmView.selectedIds].filter((id) => allowed.has(id)));
  renderColorGroups();
  renderPartList();
  renderSelectedPartControls();
}

const asmView = new AssemblyView($('assembly-host'), {
  onCameraChange: (cam) => pushStateDebounced({ camera_3d: cam }, 200),
  onSelectPart: (pid, additive = false) => {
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
      } else if (applyScope === 'same') {
        asmView.selectParts(partIdsSharingColor(pid));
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
  onDropPin: (pin) => promptAndAddPin(pin),
});

function currentHexOf(pid) {
  const pal = state?.palette?.[pid];
  const part = (asmMeta?.parts || []).find((p) => p.id === pid);
  return (pal?.hex || part?.color_hex || '#888888').toUpperCase();
}

function partIdsSharingColor(pid) {
  const hx = currentHexOf(pid);
  return partsInActiveCategory().filter((p) => currentHexOf(p.id) === hx).map((p) => p.id);
}

function targetPartIds() {
  const catParts = partsInActiveCategory().map((p) => p.id);
  if (applyScope === 'all') return catParts;
  if (asmView.selectedIds.size === 0) return [];
  if (applyScope === 'same') {
    const out = new Set();
    for (const id of asmView.selectedIds) {
      for (const m of partIdsSharingColor(id)) out.add(m);
    }
    return [...out];
  }
  return [...asmView.selectedIds];
}

function renderColorGroups() {
  const box = $('color-groups');
  if (!box) return;
  const parts = partsInActiveCategory();
  const groups = new Map();   // hex -> [part_id, ...]
  for (const p of parts) {
    const hx = currentHexOf(p.id);
    if (!groups.has(hx)) groups.set(hx, []);
    groups.get(hx).push(p.id);
  }
  box.innerHTML = '';
  if (!groups.size) {
    box.innerHTML = '<span class="muted">No parts in this tab</span>';
    return;
  }
  for (const [hx, ids] of groups.entries()) {
    const el = document.createElement('button');
    el.className = 'swatch-pill group-pill';
    const allSel = ids.length > 0 && ids.every((id) => asmView.selectedIds.has(id)) && asmView.selectedIds.size === ids.length;
    if (allSel) el.classList.add('active-group');
    el.title = `Select all ${ids.length} part(s) currently colored ${hx}`;
    el.innerHTML = `<span class="swatch-chip" style="background:${hx}"></span><span class="mono">${hx}</span><span class="badge">${ids.length}</span>`;
    el.onclick = () => {
      asmView.selectParts(ids);
      setApplyScope('same');
      renderColorGroups();
      renderPartList();
      renderSelectedPartControls();
      pushState({ selection: { part_id: ids[0] || null } });
    };
    box.appendChild(el);
  }
}

function setApplyScope(scope) {
  applyScope = scope;
  document.querySelectorAll('#apply-scope .seg').forEach((b) => {
    b.classList.toggle('active', b.dataset.scope === scope);
  });
  if (scope === 'same' && asmView.selectedPartId) {
    asmView.selectParts(partIdsSharingColor(asmView.selectedPartId));
  } else if (scope === 'all' && asmMeta?.parts) {
    asmView.selectParts(partsInActiveCategory().map((p) => p.id));
  }
  renderColorGroups();
  renderPartList();
  renderSelectedPartControls();
}

async function promptAndAddPin(pin) {
  const note = window.prompt('Pin note for the agent (optional):', '') ?? '';
  const r = await fetch('/api/pins', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...pin, author: 'human', note }),
  });
  if (r.ok) toast('Pin dropped and shared with agent');
}

async function loadFilaments() {
  const r = await fetch('/api/filaments');
  if (!r.ok) return;
  filData = await r.json();
  if (filData.catalog?.finish_presets) asmView.finishPresets = filData.catalog.finish_presets;
  populateCatalogFilters();
  renderAmsSwatches();
  renderMySpools();
  renderCatalogList();
}

function populateCatalogFilters() {
  const bSel = $('cat-brand'), mSel = $('cat-mat');
  bSel.innerHTML = '<option value="">All Brands</option>' +
    (filData.catalog.brands || []).map((b) => `<option value="${b}">${b}</option>`).join('');
  mSel.innerHTML = '<option value="">All Materials</option>' +
    (filData.catalog.materials || []).map((m) => `<option value="${m}">${m}</option>`).join('');
  $('catalog-badge').textContent = String(filData.catalog.count || 0);
}

function applyFilamentToSelected(spec) {
  const targets = targetPartIds();
  if (!targets.length) {
    toast('Click a part, a Color Group, or switch "Apply Color To" to All Parts');
    return;
  }
  const patch = {};
  for (const pid of targets) {
    const cur = (state.palette && state.palette[pid]) || {};
    patch[pid] = {
      ...cur,
      hex: spec.color_hex || spec.hex || cur.hex || '#888888',
      finish: spec.finish || cur.finish || 'satin',
      filament: spec.filament ? `${spec.brand ? spec.brand + ' ' : ''}${spec.filament} ${spec.color || ''}`.trim() : (cur.filament || ''),
      ams_slot: spec.ams_slot !== undefined ? spec.ams_slot : (cur.ams_slot || null),
    };
  }
  state.palette = { ...(state.palette || {}), ...patch };
  asmView.applyPalette(patch);
  renderColorGroups();
  renderPartList();
  renderSelectedPartControls();
  pushState({ palette: patch });
}

function renderAmsSwatches() {
  const box = $('ams-swatches');
  const ams = filData.ams || [];
  if (!ams.length) {
    box.innerHTML = '<span class="muted">Printer offline (no live AMS data)</span>';
    return;
  }
  box.innerHTML = '';
  for (const s of ams) {
    const el = document.createElement('button');
    el.className = 'swatch-pill';
    el.title = `${s.ams_slot}: ${s.filament} (${s.color_hex})`;
    el.innerHTML = `<span class="swatch-chip" style="background:${s.color_hex}"></span><span class="ams-tag">${s.ams_slot}</span><span>${s.filament}</span>`;
    el.onclick = () => applyFilamentToSelected(s);
    box.appendChild(el);
  }
}

function renderMySpools() {
  const box = $('myspools-swatches');
  const list = filData.my_spools || [];
  $('myspools-badge').textContent = String(list.length);
  if (!list.length) {
    box.innerHTML = '<span class="muted">Star any catalog color below or click "+ Save to My Spools"</span>';
    return;
  }
  box.innerHTML = '';
  for (const s of list) {
    const el = document.createElement('button');
    el.className = 'swatch-pill';
    el.title = `${s.brand} ${s.filament} - ${s.color} (${s.color_hex}, ${s.finish})`;
    el.innerHTML = `<span class="swatch-chip" style="background:${s.color_hex}"></span><span>${s.color}</span>`;
    el.onclick = () => applyFilamentToSelected(s);
    box.appendChild(el);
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
    renderCatalogList();
  }
}

function renderCatalogList() {
  const q = ($('cat-search').value || '').trim().toLowerCase();
  const brand = $('cat-brand').value;
  const mat = $('cat-mat').value;
  const mine = new Set((filData.my_spools || []).map((s) => s.id));
  const recs = (filData.catalog.records || []).filter((r) => {
    if (brand && r.brand !== brand) return false;
    if (mat && r.material !== mat) return false;
    if (q && !`${r.brand} ${r.material} ${r.filament} ${r.color} ${r.color_hex}`.toLowerCase().includes(q)) return false;
    return true;
  });
  const box = $('catalog-list');
  box.innerHTML = '';
  const shown = recs.slice(0, 150);
  for (const r of shown) {
    const row = document.createElement('div');
    row.className = 'cat-item';
    const starred = mine.has(r.id);
    row.innerHTML = `
      <span class="swatch-chip" style="background:${r.color_hex}"></span>
      <div class="cat-info">
        <div class="cat-title">${r.color} <span class="muted">(${r.finish})</span></div>
        <div class="cat-sub">${r.brand} · ${r.filament} · ${r.color_hex}</div>
      </div>
      <button class="star-btn ${starred ? 'starred' : ''}" title="Toggle in My Spools">${starred ? '★' : '☆'}</button>
    `;
    row.onclick = (e) => {
      if (e.target.closest('.star-btn')) return;
      applyFilamentToSelected(r);
    };
    row.querySelector('.star-btn').onclick = () => toggleMySpool(r);
    box.appendChild(row);
  }
  if (recs.length > shown.length) {
    const more = document.createElement('div');
    more.className = 'muted';
    more.style.padding = '4px 6px';
    more.textContent = `Showing ${shown.length} of ${recs.length} — refine search to filter`;
    box.appendChild(more);
  }
}

function renderFindingList() {
  const list = $('finding-list');
  const findings = sliceMeta?.lint?.findings || [];
  $('finding-badge').textContent = String(findings.length);
  list.innerHTML = '';
  if (!findings.length) {
    list.innerHTML = '<div class="muted" style="padding:6px">No lint findings — clean slice!</div>';
    return;
  }
  for (const f of findings) {
    const el = document.createElement('div');
    el.className = `finding-card ${f.severity}`;
    if (state?.selection?.finding_id === f.id) el.classList.add('selected');
    el.innerHTML = `<div class="finding-meta">${f.id} · ${f.category} · L${f.layer} (z=${f.z})</div><div>${f.summary}</div>`;
    el.onclick = async () => {
      const idx = sliceMeta.layers.indexOf(f.layer);
      if (idx >= 0) $('layer-slider').value = String(idx);
      const mode = f.category === 'AIR_PRINT' ? 'support' : (f.category === 'SPEED_JUMP' ? 'speed' : 'feature');
      $('color-mode').value = mode;
      await sliceView.setLayer(f.layer, { colorMode: mode });
      sliceView.zoomToBbox(f.bbox);
      updateLayerLabel();
      pushState({ layer: f.layer, color_mode: mode, selection: { finding_id: f.id }, viewport_2d: { bbox: sliceView.viewBbox } });
      renderFindingList();
    };
    list.appendChild(el);
  }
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
  const allHwHidden = hwParts.length > 0 && hwParts.every((p) => hidden.has(p.id));
  $('btn-toggle-hw').textContent = allHwHidden ? 'Show HW' : 'Hide HW';
  $('btn-toggle-hw').classList.toggle('hidden', hwParts.length === 0);
  list.innerHTML = '';
  if (!parts.length) {
    list.innerHTML = '<div class="muted" style="padding:6px">None in this model</div>';
    return;
  }
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const pal = state?.palette?.[p.id] || {};
    const hx = pal.hex || p.color_hex;
    const isSel = asmView.selectedIds.has(p.id);
    const row = document.createElement('div');
    row.className = 'part-row';
    if (isSel) row.classList.add('selected');
    if (hidden.has(p.id)) row.classList.add('hidden-part');
    row.innerHTML = `
      <input type="checkbox" class="part-chk" ${isSel ? 'checked' : ''} title="Toggle part selection" />
      <span class="part-swatch" style="background:${hx}"></span>
      <span class="part-name" title="${p.name} (${pal.filament || hx})">${p.name}</span>
      <button class="part-eye" title="Hide / Show">${hidden.has(p.id) ? '○' : '●'}</button>
    `;
    const toggleId = (id) => {
      const next = new Set(asmView.selectedIds);
      if (next.has(id)) next.delete(id); else next.add(id);
      asmView.selectParts([...next]);
      lastClickedPartIdx = i;
      renderColorGroups();
      renderPartList();
      renderSelectedPartControls();
      pushState({ selection: { part_id: asmView.selectedPartId } });
    };
    row.ondblclick = (e) => {
      if (e.target.closest('.part-eye') || e.target.closest('.part-chk')) return;
      asmView.selectParts([p.id]);
      renderColorGroups();
      renderPartList();
      renderSelectedPartControls();
      asmView.frameSelection(true);
    };
    row.querySelector('.part-chk').onclick = (e) => {
      e.stopPropagation();
      toggleId(p.id);
    };
    row.onclick = (e) => {
      if (e.target.closest('.part-eye') || e.target.closest('.part-chk')) return;
      if (e.shiftKey && lastClickedPartIdx >= 0) {
        const lo = Math.min(lastClickedPartIdx, i);
        const hi = Math.max(lastClickedPartIdx, i);
        const next = new Set(asmView.selectedIds);
        for (let k = lo; k <= hi; k++) next.add(parts[k].id);
        asmView.selectParts([...next]);
      } else if (e.metaKey || e.ctrlKey) {
        toggleId(p.id);
        return;
      } else if (applyScope === 'same') {
        asmView.selectParts(partIdsSharingColor(p.id));
        lastClickedPartIdx = i;
      } else {
        asmView.selectParts([p.id]);
        lastClickedPartIdx = i;
      }
      renderColorGroups();
      renderPartList();
      renderSelectedPartControls();
      pushState({ selection: { part_id: asmView.selectedPartId } });
    };
    row.ondblclick = (e) => {
      if (e.target.closest('.part-eye') || e.target.closest('.part-chk')) return;
      asmView.selectParts([p.id]);
      renderColorGroups();
      renderPartList();
      renderSelectedPartControls();
      asmView.frameSelection(true);
    };
    row.querySelector('.part-eye').onclick = () => {
      if (hidden.has(p.id)) hidden.delete(p.id); else hidden.add(p.id);
      state.hidden_parts = [...hidden];
      asmView.setHiddenParts(state.hidden_parts);
      renderPartList();
      pushState({ hidden_parts: state.hidden_parts });
    };
    list.appendChild(row);
  }
}

function renderSelectedPartControls() {
  const targets = targetPartIds();
  const pid = asmView.selectedPartId || targets[0];
  const info = $('sel-part-info');
  if (!targets.length) {
    info.textContent = 'Click any part (Shift-click for multi) or a Color Group above';
    return;
  }
  const pal = state?.palette?.[pid] || {};
  const part = (asmMeta?.parts || []).find((p) => p.id === pid);
  const hx = pal.hex || part?.color_hex || '#888888';
  const fin = pal.finish || part?.finish || 'satin';
  info.textContent = targets.length > 1
    ? `${targets.length} parts selected (${hx}${pal.filament ? ' · ' + pal.filament : ''})`
    : `${part?.name || pid}${pal.filament ? ' — ' + pal.filament : ''}`;
  $('custom-hex').value = hx;
  $('custom-hex-text').value = hx;
  $('finish-select').value = fin;
}

function renderPins() {
  const list = $('pin-list');
  const pins = state?.pins || [];
  $('pin-badge').textContent = String(pins.length);
  sliceView.pins = pins;
  asmView.setPins(pins);
  if (state?.mode === 'slice') sliceView.draw();
  list.innerHTML = '';
  for (const pin of pins) {
    const el = document.createElement('div');
    el.className = `pin-row ${pin.author}`;
    const loc = pin.mode === 'slice' ? `L${pin.layer} (${pin.x}, ${pin.y})` : `${pin.part_id || '3D'} (${pin.x}, ${pin.y}, ${pin.z})`;
    el.innerHTML = `<div class="pin-body"><strong>${pin.id}</strong> <span class="muted">${pin.author} · ${loc}</span><div>${pin.note || '(no note)'}</div></div><button class="pin-del" title="Remove">×</button>`;
    el.onclick = async (e) => {
      if (e.target.closest('.pin-del')) return;
      if (pin.mode === 'slice' && sliceMeta) {
        await switchMode('slice');
        const idx = sliceMeta.layers.indexOf(pin.layer);
        if (idx >= 0) $('layer-slider').value = String(idx);
        await sliceView.setLayer(pin.layer);
        if (pin.x != null && pin.y != null) sliceView.zoomToBbox([pin.x - 4, pin.y - 4, pin.x + 4, pin.y + 4]);
        updateLayerLabel();
      } else if (pin.mode === 'assembly' && asmMeta) {
        await switchMode('assembly');
        if (pin.part_id) { asmView.selectPart(pin.part_id); renderPartList(); renderSelectedPartControls(); }
      }
    };
    el.querySelector('.pin-del').onclick = () => fetch(`/api/pins/${encodeURIComponent(pin.id)}`, { method: 'DELETE' });
    list.appendChild(el);
  }
}

function updateLayerLabel() {
  if (!sliceMeta) return;
  const ln = sliceView.currentLayer;
  const z = sliceMeta.layer_z?.[String(ln)] ?? 0;
  $('layer-label').textContent = `L${ln}/${sliceMeta.layers[sliceMeta.layers.length - 1]} (z=${z}mm)`;
}

async function switchMode(mode) {
  if (!state) return;
  state.mode = mode;
  $('tab-slice').classList.toggle('active', mode === 'slice');
  $('tab-assembly').classList.toggle('active', mode === 'assembly');
  $('slice-sidebar').classList.toggle('hidden', mode !== 'slice');
  $('slice-toolbar').classList.toggle('hidden', mode !== 'slice');
  $('slice-canvas').classList.toggle('hidden', mode !== 'slice');
  $('assembly-sidebar').classList.toggle('hidden', mode !== 'assembly');
  $('assembly-host').classList.toggle('hidden', mode !== 'assembly');
  $('right-panel').classList.toggle('hidden', mode !== 'assembly');
  $('empty-state').classList.toggle('hidden', !!state.file);
  if (mode === 'slice' && sliceMeta) {
    await sliceView.setLayer(state.layer || sliceMeta.layers[0], {
      colorMode: state.color_mode,
      showGhost: state.show_ghost,
      showSeams: state.show_seams,
      showTravels: state.show_travels,
    });
    updateLayerLabel();
  } else if (mode === 'assembly') {
    asmView.resize();
  }
}

async function handleLoaded(st) {
  suppressPush = true;
  state = st;
  $('file-label').textContent = st.file ? st.file.split('/').pop() : 'No file loaded';
  $('file-label').title = st.file || '';
  if (st.file) $('open-path').value = st.file;
  $('tab-slice').disabled = !st.has_slice;
  $('tab-assembly').disabled = !st.has_assembly;

  sliceMeta = null;
  asmMeta = null;
  if (st.has_slice) {
    const r = await fetch('/api/slice/meta');
    if (r.ok) {
      sliceMeta = await r.json();
      sliceView.setMeta(sliceMeta);
      $('layer-slider').max = String(Math.max(0, sliceMeta.layers.length - 1));
      const idx = Math.max(0, sliceMeta.layers.indexOf(st.layer));
      $('layer-slider').value = String(idx);
      renderFindingList();
    }
  }
  if (st.has_assembly) {
    const r = await fetch('/api/assembly/meta');
    if (r.ok) {
      asmMeta = await r.json();
      await asmView.loadAssembly(asmMeta, st.palette);
      renderColorGroups();
      renderPartList();
      renderSelectedPartControls();
    }
  }
  await switchMode(st.mode);
  renderPins();
  suppressPush = false;
}

async function applyRemoteState(st) {
  if (!state || st.file !== state.file) {
    await handleLoaded(st);
    return;
  }
  suppressPush = true;
  state = st;
  if (st.mode !== ($('tab-slice').classList.contains('active') ? 'slice' : 'assembly')) {
    await switchMode(st.mode);
  }
  if (st.mode === 'slice' && sliceMeta) {
    $('color-mode').value = st.color_mode || 'feature';
    $('chk-ghost').checked = !!st.show_ghost;
    $('chk-seams').checked = !!st.show_seams;
    $('chk-travels').checked = !!st.show_travels;
    const idx = sliceMeta.layers.indexOf(st.layer);
    if (idx >= 0) $('layer-slider').value = String(idx);
    await sliceView.setLayer(st.layer, {
      colorMode: st.color_mode,
      showGhost: st.show_ghost,
      showSeams: st.show_seams,
      showTravels: st.show_travels,
      bbox: st.viewport_2d?.bbox,
    });
    updateLayerLabel();
    renderFindingList();
  }
  if (asmMeta) {
    asmView.applyPalette(st.palette);
    asmView.setHiddenParts(st.hidden_parts);
    if (typeof st.explode === 'number') {
      $('explode-slider').value = String(Math.round(st.explode * 100));
      $('explode-val').textContent = `${Math.round(st.explode * 100)}%`;
      asmView.setExplode(st.explode);
    }
    if (st.camera_3d?.pos) asmView.setCameraState(st.camera_3d);
    if (st.selection?.part_id !== undefined) asmView.selectPart(st.selection.part_id);
    renderColorGroups();
    renderPartList();
    renderSelectedPartControls();
  }
  renderPins();
  if (st.note) toast(`Agent: ${st.note}`);
  suppressPush = false;
}

async function handleCaptureRequest(req) {
  if (!state) return;
  const blob = state.mode === 'slice' ? await sliceView.capturePngBlob() : await asmView.capturePngBlob();
  if (!blob) return;
  await fetch(`/api/snapshot?id=${encodeURIComponent(req.id)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png', 'X-Capture-Id': req.id },
    body: blob,
  });
}

function connectSSE() {
  const es = new EventSource('/api/events');
  es.onopen = () => $('sync-dot').classList.add('online');
  es.onerror = () => $('sync-dot').classList.remove('online');
  es.addEventListener('loaded', (e) => handleLoaded(JSON.parse(e.data)));
  es.addEventListener('state', (e) => applyRemoteState(JSON.parse(e.data)));
  es.addEventListener('capture_request', (e) => handleCaptureRequest(JSON.parse(e.data)));
}

// UI bindings
$('tab-slice').onclick = async () => { await switchMode('slice'); pushState({ mode: 'slice' }); };
$('tab-assembly').onclick = async () => { await switchMode('assembly'); pushState({ mode: 'assembly' }); };
$('btn-open').onclick = async () => {
  const fp = $('open-path').value.trim();
  if (!fp) return;
  const r = await fetch('/api/open', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file: fp }),
  });
  const d = await r.json();
  if (!r.ok) toast(`Error: ${d.error}`);
};
$('open-path').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btn-open').click(); });

$('btn-pin-mode').onclick = () => {
  pinMode = !pinMode;
  sliceView.pinMode = pinMode;
  asmView.pinMode = pinMode;
  $('btn-pin-mode').textContent = pinMode ? 'Pin: ON' : 'Pin: Off';
  $('btn-pin-mode').classList.toggle('active-btn', pinMode);
};
$('btn-reset').onclick = () => {
  if (state?.mode === 'slice') sliceView.resetZoom();
  else asmView.fitCamera('iso');
};

$('layer-slider').oninput = async () => {
  if (!sliceMeta) return;
  const ln = sliceMeta.layers[+$('layer-slider').value];
  await sliceView.setLayer(ln);
  updateLayerLabel();
  pushStateDebounced({ layer: ln });
};
$('color-mode').onchange = async () => {
  const cm = $('color-mode').value;
  await sliceView.setLayer(sliceView.currentLayer, { colorMode: cm });
  pushState({ color_mode: cm });
};
$('chk-ghost').onchange = async () => {
  const v = $('chk-ghost').checked;
  await sliceView.setLayer(sliceView.currentLayer, { showGhost: v });
  pushState({ show_ghost: v });
};
$('chk-seams').onchange = async () => {
  const v = $('chk-seams').checked;
  await sliceView.setLayer(sliceView.currentLayer, { showSeams: v });
  pushState({ show_seams: v });
};
$('chk-travels').onchange = async () => {
  const v = $('chk-travels').checked;
  await sliceView.setLayer(sliceView.currentLayer, { showTravels: v });
  pushState({ show_travels: v });
};

$('explode-slider').oninput = () => {
  const frac = (+$('explode-slider').value) / 100;
  $('explode-val').textContent = `${$('explode-slider').value}%`;
  asmView.setExplode(frac);
  pushStateDebounced({ explode: frac });
};
$('btn-frame').onclick = () => asmView.frameSelection(true);
document.querySelectorAll('[data-cam]').forEach((btn) => {
  btn.onclick = () => asmView.fitCamera(btn.dataset.cam, true);
});
document.querySelectorAll('#pivot-mode .seg').forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll('#pivot-mode .seg').forEach((b) => b.classList.toggle('active', b === btn));
    asmView.setPivotMode(btn.dataset.pivot);
  };
});
$('backdrop-select').onchange = () => asmView.setBackdrop($('backdrop-select').value);
document.querySelectorAll('#apply-scope .seg').forEach((btn) => {
  btn.onclick = () => setApplyScope(btn.dataset.scope);
});
document.querySelectorAll('#part-cat-tabs .seg').forEach((btn) => {
  btn.onclick = () => setPartCategory(btn.dataset.pcat);
});
$('btn-sel-all').onclick = () => {
  if (!asmMeta?.parts) return;
  asmView.selectParts(partsInActiveCategory().map((p) => p.id));
  renderColorGroups();
  renderPartList();
  renderSelectedPartControls();
  pushState({ selection: { part_id: asmView.selectedPartId } });
};
$('btn-sel-none').onclick = () => {
  asmView.selectParts([]);
  lastClickedPartIdx = -1;
  renderColorGroups();
  renderPartList();
  renderSelectedPartControls();
  pushState({ selection: { part_id: null } });
};
$('btn-toggle-hw').onclick = () => {
  if (!state || !asmMeta?.parts) return;
  const hwIds = asmMeta.parts.filter((p) => !isPartPrinted(p)).map((p) => p.id);
  const hidden = new Set(state.hidden_parts || []);
  const allHidden = hwIds.every((id) => hidden.has(id));
  for (const id of hwIds) {
    if (allHidden) hidden.delete(id); else hidden.add(id);
  }
  state.hidden_parts = [...hidden];
  asmView.setHiddenParts(state.hidden_parts);
  renderPartList();
  pushState({ hidden_parts: state.hidden_parts });
};
$('btn-show-all').onclick = () => {
  if (!state) return;
  state.hidden_parts = [];
  asmView.setHiddenParts([]);
  renderPartList();
  pushState({ hidden_parts: [] });
};

$('custom-hex').oninput = () => {
  const hx = $('custom-hex').value.toUpperCase();
  $('custom-hex-text').value = hx;
  applyFilamentToSelected({ hex: hx, finish: $('finish-select').value, filament: 'Custom' });
};
$('custom-hex-text').onchange = () => {
  let hx = $('custom-hex-text').value.trim();
  if (!hx.startsWith('#')) hx = '#' + hx;
  if (/^#[0-9A-Fa-f]{6}$/.test(hx)) {
    $('custom-hex').value = hx;
    applyFilamentToSelected({ hex: hx.toUpperCase(), finish: $('finish-select').value, filament: 'Custom' });
  }
};
$('finish-select').onchange = () => {
  const targets = targetPartIds();
  if (!targets.length) return;
  const fin = $('finish-select').value;
  const patch = {};
  for (const pid of targets) {
    const cur = state?.palette?.[pid] || {};
    patch[pid] = { ...cur, hex: cur.hex || currentHexOf(pid), finish: fin };
  }
  state.palette = { ...(state.palette || {}), ...patch };
  asmView.applyPalette(patch);
  renderSelectedPartControls();
  pushState({ palette: patch });
};

$('btn-save-custom').onclick = async () => {
  const hx = $('custom-hex').value.toUpperCase();
  const fin = $('finish-select').value;
  const name = window.prompt('Spool color name (e.g. "SUNLU Matte Terracotta"):', `Custom ${hx}`);
  if (!name) return;
  await toggleMySpool({
    id: `custom-${hx.slice(1).toLowerCase()}-${fin}`,
    brand: 'Custom', material: 'PLA', filament: fin, color: name, color_hex: hx, finish: fin,
  });
  toast('Saved to My Spools');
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

$('cat-search').oninput = renderCatalogList;
$('cat-brand').onchange = renderCatalogList;
$('cat-mat').onchange = renderCatalogList;

window.addEventListener('keydown', async (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  if (state?.mode === 'assembly' && (e.key === 'f' || e.key === 'F')) {
    e.preventDefault();
    asmView.frameSelection(true);
    return;
  }
  if (state?.mode === 'slice' && sliceMeta && (e.key === '[' || e.key === ']' || e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    e.preventDefault();
    const cur = +$('layer-slider').value;
    const delta = (e.key === ']' || e.key === 'ArrowUp') ? 1 : -1;
    const next = Math.max(0, Math.min(sliceMeta.layers.length - 1, cur + delta));
    if (next !== cur) {
      $('layer-slider').value = String(next);
      const ln = sliceMeta.layers[next];
      await sliceView.setLayer(ln);
      updateLayerLabel();
      pushStateDebounced({ layer: ln });
    }
  }
});

window.addEventListener('resize', () => {
  if (state?.mode === 'slice') sliceView.draw();
  else asmView.resize();
});

// Boot
loadFilaments();
connectSSE();
