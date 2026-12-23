// Assembly Filament Studio — right panel, Live AMS swatches, My Spools, color groups,
// family-grouped part list, and universal filament picker popover.

import { escHtml, safeCssColor } from './shared/utils.js';

export const FINISH_LABELS = {
  matte: 'Matte', satin: 'PLA', gloss: 'Gloss', silk: 'Silk',
  metal: 'Metal', sparkle: 'Sparkle', wood: 'Wood', translucent: 'Translucent', tpu: 'TPU',
};

export function isPartPrinted(p) {
  return p && p.printed !== false;
}

export function familyNameFor(partName) {
  // Group numbered instances ("arm knobs 1..16", "knuckle 1..4") into one clean family row
  return String(partName || '').replace(/\s+\d+$/, '').trim() || partName;
}

function hexToRgb(hx) {
  const s = String(hx || '#888888').replace('#', '');
  if (s.length < 6) return [136, 136, 136];
  return [parseInt(s.slice(0, 2), 16) || 0, parseInt(s.slice(2, 4), 16) || 0, parseInt(s.slice(4, 6), 16) || 0];
}

function amsBadgeHtml(slot) {
  return slot ? `<span class="ams-tag">${escHtml(slot)}</span>` : '';
}

export function createFilamentStudio(ctx) {
  const {
    $, toast, asmView, printView,
    getState, getAsmMeta, isMobileViewport, setMobDrawer,
    pushState, pushUndoSnapshot, renderContextChip, onAssemblyThumbUpdated,
  } = ctx;

  let filData = { ams: [], my_spools: [], catalog: { records: [], brands: [], materials: [], finish_presets: {} } };
  let activePop = null; // { anchorKey, targetIds, title, excludeKey }
  let partCategory = 'printed'; // 'printed' | 'hardware'
  const expandedFamilies = new Set();

  function partsInActiveCategory() {
    return (getAsmMeta()?.parts || []).filter((p) => (partCategory === 'printed' ? isPartPrinted(p) : !isPartPrinted(p)));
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
    return { ...s, colorName: m.color, typeLabel };
  }

  // Unified filament display model for any part: Color name first, Filament type second, optional AMS badge
  function describePartFilament(pid) {
    const state = getState();
    const asmMeta = getAsmMeta();
    const pal = state?.palette?.[pid] || {};
    const part = (asmMeta?.parts || []).find((p) => p.id === pid);
    const hx = (pal.hex || part?.color_hex || '#888888').toUpperCase();
    const fin = pal.finish || part?.finish || 'satin';
    const finLabel = FINISH_LABELS[fin] || fin;

    let colorName = (pal.color_name || '').trim();
    let typeLabel = (pal.type_label || '').trim();
    let amsSlot = pal.ams_slot || null;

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
    const map = new Map();
    for (const p of parts) {
      const info = describePartFilament(p.id);
      if (!map.has(info.key)) map.set(info.key, { ...info, ids: [] });
      map.get(info.key).ids.push(p.id);
    }
    return [...map.values()].sort((a, b) => b.ids.length - a.ids.length);
  }

  function applyFilamentToIds(ids, spec) {
    const state = getState();
    if (!ids || !ids.length || !state) return;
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
    if (thumb) onAssemblyThumbUpdated?.(thumb);
    pushState({ palette: patch });
  }

  function closePopover() {
    activePop = null;
    $('fil-popover').classList.add('hidden');
  }

  function openPopover(anchorOrRect, opts) {
    if (activePop && opts.anchorKey && activePop.anchorKey === opts.anchorKey) {
      closePopover();
      return;
    }
    activePop = opts;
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
    const left = Math.max(12, Math.min(window.innerWidth - popW - 12, rect.left));
    let top = rect.bottom + 6;
    if (top + popH > window.innerHeight - 12) {
      top = Math.max(50, Math.min(window.innerHeight - popH - 12, rect.top - popH - 6));
    }
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;

    renderPopoverBody();
    setTimeout(() => $('pop-search-input').focus(), 20);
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
        openPopover(anchorRect, {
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

  function renderPartList() {
    const state = getState();
    const asmMeta = getAsmMeta();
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
        openPopover(anchorRect, {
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
        openPopover(anchorRect, {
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

  function renderSelectedPartControls() {
    const asmMeta = getAsmMeta();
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
    const openSelPop = (anchor) => openPopover(anchor, {
      anchorKey: 'selection',
      targetIds: ids,
      title: ids.length > 1 ? `Filament for ${ids.length} selected parts` : `Filament for ${part0?.name || ids[0]}`,
      excludeKey: allSame ? first.key : null,
    });
    btn.onclick = () => openSelPop(btn);
    renderContextChip();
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

  function toggleCategoryVisibility(wantPrinted) {
    const state = getState();
    const asmMeta = getAsmMeta();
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
    if (getAsmMeta()) {
      renderColorGroups();
      renderPartList();
      renderSelectedPartControls();
    }
  }

  function bindEvents() {
    document.querySelectorAll('#part-cat-tabs .seg').forEach((tab) => {
      tab.onclick = (e) => {
        if (e.target.closest('.tab-eye')) return;
        setPartCategory(tab.dataset.pcat);
      };
    });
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
      const state = getState();
      if (!state) return;
      const blob = new Blob([JSON.stringify({ file: state.file, palette: state.palette }, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'palette.json';
      a.click();
    };

    $('btn-export-3mf').onclick = async () => {
      const state = getState();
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
  }

  return {
    getFilData: () => filData,
    getPartCategory: () => partCategory,
    isPopoverOpen: () => Boolean(activePop),
    partsInActiveCategory,
    describePartFilament,
    activeFilamentGroups,
    applyFilamentToIds,
    setPartCategory,
    openPopover,
    closePopover,
    renderColorGroups,
    renderPartList,
    renderSelectedPartControls,
    renderAll: () => {
      renderColorGroups();
      renderPartList();
      renderSelectedPartControls();
    },
    toggleCategoryVisibility,
    loadFilaments,
    bindEvents,
  };
}
