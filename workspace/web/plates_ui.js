// BamStudio Phase 1 — Direct-Action Left Plates Drawer & Direct Canvas Part Controls
import { openAccordion, closeAccordion, cancelPendingClose } from '/ui_motion.js';

export function createPlatesUI(ctx) {
  const {
    $, getState, getPrintMeta, printView, toast, openFilePicker,
    onStateUpdated, onRequestSlice, onSwitchToSlicedAfterFix, onDropPinFromMenu, onCloseDrawer,
    onBeforePlateSwitch, onPlateSwitchFailed, onBeforePlateEdit, onUpdateUndoRedoBtns,
    onClickPin, onDblClickPin, onDeletePin, onClickLintFinding, getActivePinId,
  } = ctx;

  const packOpts = {
    engine: 'outline_2d',
    spacing_mm: 4,
    add_brim: false,
    auto_rotate: true,
    split_by_material: true,
    split_by_color: false,
  };

  let expandedPlateIds = new Set();
  let selectMode = false;
  let plateSelectMode = false;
  let selectedPlateIds = new Set();
  let lastActivePlateId = null;
  let pendingPlateId = null;
  let desiredPlateId = null;
  let desiredShowLoading = false;
  let selectInFlight = false;
  const thumbImgCache = new Map(); // thumbUrl -> decoded HTMLImageElement (prevents flash on re-render)
  const plateCardCache = new Map(); // plateId -> reconciled card entry (keeps CSS accordion & chevron transitions smooth)
  const projectGroupCache = new Map(); // projectId -> reconciled project folder container
  const collapsedProjectIds = new Set(); // projectId -> collapsed state
  const expandedProjectPins = new Set(); // projectId -> pins subsection expanded
  const expandedProjectLint = new Set(); // projectId -> lint subsection expanded
  let openProjectMenuId = null;
  const platePartsCache = new Map(); // plateId -> { sig, objs } (instant revisit preview while server switches active plate)
  const SKEL_WIDTHS = [62, 48, 74, 54, 68, 44, 58, 70];
  let dupBarOpen = false;
  let dupCount = 3;
  let dupAutoPack = true;
  let dupPrevSelected = [];
  let scaleBarOpen = false;
  let scalePct = 100;
  let scaleX = 1.0;
  let scaleY = 1.0;
  let scaleZ = 1.0;
  let scaleUniform = true;
  let scaleSelectedIds = [];
  let scaleBaseDims = null;
  let ctxMenuOpen = false;
  let activeViolation = null;
  let dragPayload = null;
  let zRotState = null;
  let plateOpBusy = false;
  let busyPlateId = null;
  let undoRedoBusy = false;

  async function apiPost(url, body = {}) {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const d = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
    if (!r.ok || d.ok === false) throw new Error(d.error || `Request failed (${r.status})`);
    return d;
  }

  async function apiDelete(url) {
    const r = await fetch(url, { method: 'DELETE' });
    const d = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
    if (!r.ok || d.ok === false) throw new Error(d.error || `Delete failed (${r.status})`);
    return d;
  }

  async function runUndoRedo(kind, { plateId = null, waitBefore = null } = {}) {
    if (undoRedoBusy) return;
    undoRedoBusy = true;
    const isUndo = kind === 'undo';
    const btn = $(isUndo ? 'btn-undo' : 'btn-redo');
    const otherBtn = $(isUndo ? 'btn-redo' : 'btn-undo');
    const origHtml = btn ? btn.innerHTML : null;
    if (btn) {
      btn.innerHTML = '<span class="pd-mini-spin"></span>';
      btn.disabled = true;
    }
    if (otherBtn) otherBtn.disabled = true;
    try {
      if (waitBefore) {
        try { await waitBefore; } catch (_) {}
      }
      const res = await apiPost(isUndo ? '/api/plates/undo' : '/api/plates/redo', {
        plate_id: plateId || activePlateId(),
      });
      if (res.state) await onStateUpdated(res.state, { silent: true });
      if (Array.isArray(res.violations)) syncViolations(res.violations);
    } catch (e) {
      toast(`${isUndo ? 'Undo' : 'Redo'} failed: ${e.message}`, 2400);
    } finally {
      if (btn && origHtml !== null) btn.innerHTML = origHtml;
      undoRedoBusy = false;
      onUpdateUndoRedoBtns?.();
    }
  }

  function doPlateUndo(waitBefore = null) {
    return runUndoRedo('undo', { waitBefore });
  }

  function doPlateRedo(waitBefore = null) {
    return runUndoRedo('redo', { waitBefore });
  }

  function activePlateId() {
    return pendingPlateId || getState()?.active_plate_id || null;
  }

  function requestPlateSwitch(targetId, { expand = false, showUi = false } = {}) {
    if (!targetId || plateOpBusy) return;
    pendingPlateId = targetId;
    selectMode = false;
    if (expand) expandedPlateIds.add(targetId);
    // Immediate 0ms visual feedback in Left Panel without waiting for 3D canvas catch-up!
    renderPlatesDrawer();
    if (showUi) {
      const pl = (getState()?.plates || []).find((p) => p.id === targetId);
      const lbl = pl?.name && !/^plate\s+\d+$/i.test(pl.name) ? `Loading ${pl.name}…` : `Loading Plate ${pl?.plate_num || ''}…`;
      onBeforePlateSwitch?.(targetId, lbl.trim());
    }
    desiredPlateId = targetId;
    desiredShowLoading = Boolean(showUi);
    flushPlateSelect();
  }

  async function flushPlateSelect() {
    if (selectInFlight) return;
    selectInFlight = true;
    try {
      while (desiredPlateId) {
        const targetId = desiredPlateId;
        const showUi = desiredShowLoading;
        desiredPlateId = null;
        desiredShowLoading = false;
        const curSt = getState();
        const curMeta = getPrintMeta();
        if (curSt?.active_plate_id === targetId && curMeta?.plate_id === targetId) {
          if (pendingPlateId === targetId) pendingPlateId = null;
          if (showUi) onPlateSwitchFailed?.();
          renderPlatesDrawer();
          continue;
        }
        try {
          const r = await apiPost('/api/plates/select', { plate_id: targetId });
          if (desiredPlateId && desiredPlateId !== targetId) {
            // User already tapped a newer plate — skip heavy 3D canvas load for this superseded one!
            continue;
          }
          if (pendingPlateId === targetId) pendingPlateId = null;
          if (r.state) {
            // Picker tap: drive the loading bar cleanly to completion; drawer chevron expand: stay non-blocking!
            onStateUpdated(r.state, showUi ? { silent: false, nonBlocking: false } : { silent: true, nonBlocking: true });
          } else if (showUi) {
            onPlateSwitchFailed?.();
          }
        } catch (err) {
          if (pendingPlateId === targetId) pendingPlateId = null;
          if (showUi) onPlateSwitchFailed?.();
          toast(`Switch plate failed: ${err.message}`, 2600);
          renderPlatesDrawer();
        }
      }
    } finally {
      selectInFlight = false;
      if (desiredPlateId) flushPlateSelect();
    }
  }

  function showUndoToast(msg, targetPlateId = null) {
    const t = $('toast');
    if (!t) return;
    const pinnedPlateId = targetPlateId || activePlateId();
    t.innerHTML = '';
    const sp = document.createElement('span');
    sp.textContent = msg;
    const btn = document.createElement('button');
    btn.className = 'toast-undo-btn';
    btn.textContent = 'Undo';
    btn.onclick = () => {
      t.classList.add('hidden');
      runUndoRedo('undo', { plateId: pinnedPlateId });
    };
    t.appendChild(sp);
    t.appendChild(btn);
    t.classList.remove('hidden');
    clearTimeout(t._timer);
    t._timer = setTimeout(() => t.classList.add('hidden'), 5200);
  }

  const SVG_EYE = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>`;
  const SVG_EYE_OFF = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>`;
  const SVG_CHEVRON = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>`;
  const SVG_GRIP = `<svg width="14" height="18" viewBox="0 0 14 18" fill="currentColor" aria-hidden="true"><circle cx="4.5" cy="4" r="1.4"/><circle cx="9.5" cy="4" r="1.4"/><circle cx="4.5" cy="9" r="1.4"/><circle cx="9.5" cy="9" r="1.4"/><circle cx="4.5" cy="14" r="1.4"/><circle cx="9.5" cy="14" r="1.4"/></svg>`;
  const SVG_PLATE_PH = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="9" y1="21" x2="9" y2="9"/></svg>`;

  function showBusyOverlay(msg) {
    const ov = $('plate-busy-overlay');
    const lbl = $('plate-busy-label');
    if (lbl) lbl.textContent = msg || 'Working…';
    if (ov) ov.classList.remove('hidden');
    $('toast')?.classList.add('hidden');
  }

  function hideBusyOverlay() {
    $('plate-busy-overlay')?.classList.add('hidden');
  }

  async function withPlateBusy(msg, fn, targetPlateId = null) {
    if (plateOpBusy) return null;
    plateOpBusy = true;
    busyPlateId = targetPlateId;
    showBusyOverlay(msg);
    renderPlatesDrawer();
    try {
      return await fn();
    } finally {
      plateOpBusy = false;
      busyPlateId = null;
      hideBusyOverlay();
      renderPlatesDrawer();
    }
  }

  function groupPlateObjects(parts) {
    // Group multi-color sub-meshes sharing the same 3MF `object_id` into one rigid plate object
    // so part counts match `pl.object_count` consistently and eye/drag/checkbox act on the real 3MF object.
    const byKey = new Map();
    const out = [];
    for (const p of (parts || [])) {
      const oid = p.object_id != null && String(p.object_id) !== '' ? String(p.object_id) : '';
      const key = oid || p.id;
      let g = byKey.get(key);
      if (!g) {
        g = {
          key,
          id: p.id,
          object_id: oid,
          part_ids: [p.id],
          name: p.name,
          colors: [p.color_hex || '#60708a'],
          hidden: Boolean(p.hidden),
          parked: Boolean(p.parked),
        };
        byKey.set(key, g);
        out.push(g);
      } else {
        g.part_ids.push(p.id);
        const c = p.color_hex || '#60708a';
        if (!g.colors.includes(c)) g.colors.push(c);
        g.hidden = g.hidden && Boolean(p.hidden);
        g.parked = g.parked || Boolean(p.parked);
      }
    }
    return out;
  }

  function expandObjectIds(pid) {
    const parts = getPrintMeta()?.parts || [];
    const objs = groupPlateObjects(parts);
    const hit = objs.find((o) => o.part_ids.includes(pid));
    return hit ? [...hit.part_ids] : (pid ? [pid] : []);
  }

  function getSelectedObjects(idList = null) {
    const idSet = new Set(idList || printView.selectedIds);
    const parts = getPrintMeta()?.parts || [];
    return groupPlateObjects(parts).filter((o) => o.part_ids.some((id) => idSet.has(id)));
  }

  function swatchStyleForColors(colors) {
    if (!colors || colors.length <= 1) return `background:${(colors && colors[0]) || '#60708a'}`;
    const cols = colors.slice(0, 4);
    const step = 100 / cols.length;
    const stops = cols.map((c, i) => `${c} ${Math.round(i * step)}% ${Math.round((i + 1) * step)}%`).join(', ');
    return `background:linear-gradient(135deg, ${stops})`;
  }

  // ==================== DIRECT-ACTION LEFT PLATES DRAWER ====================

  async function createEmptyPlate(forPlateId = null) {
    await withPlateBusy('Creating plate…', async () => {
      try {
        const body = forPlateId ? { plate_id: forPlateId } : {};
        const res = await apiPost('/api/plates/create', body);
        if (res.state) await onStateUpdated(res.state, { silent: true });
        toast(`Created Plate ${res.plate_num}`, 1600);
      } catch (e) {
        toast(e.message, 2500);
      }
    });
  }

  async function closeProject(projectId, projectName) {
    openProjectMenuId = null;
    await withPlateBusy(`Closing ${projectName || 'project'}…`, async () => {
      try {
        const res = await apiPost('/api/projects/close', { project_id: projectId });
        collapsedProjectIds.delete(projectId);
        expandedProjectPins.delete(projectId);
        expandedProjectLint.delete(projectId);
        if (res.state) await onStateUpdated(res.state, { forceReload: true });
        toast(`Closed ${projectName || 'project'}`, 1800);
      } catch (e) {
        toast(`Close failed: ${e.message}`, 2800);
      }
    });
  }

  async function revertProject(projectId, projectName) {
    openProjectMenuId = null;
    await withPlateBusy(`Reverting ${projectName || 'project'}…`, async () => {
      try {
        const res = await apiPost('/api/projects/revert', { project_id: projectId });
        if (res.state) await onStateUpdated(res.state, { forceReload: true });
        toast(`Reverted ${projectName || 'project'} to original`, 2000);
      } catch (e) {
        toast(`Revert failed: ${e.message}`, 2800);
      }
    });
  }

  async function renameProject(projectId, curName) {
    openProjectMenuId = null;
    renderPlatesDrawer();
    const next = window.prompt('Rename project:', curName || '');
    if (next == null) return;
    const clean = next.trim();
    if (!clean || clean === curName) return;
    try {
      const res = await apiPost('/api/projects/rename', { project_id: projectId, name: clean });
      if (res.state) await onStateUpdated(res.state, { silent: true });
      toast(`Renamed to ${clean}`, 1600);
    } catch (e) {
      toast(`Rename failed: ${e.message}`, 2600);
    }
  }

  async function executePlateDrop(payload, targetPlate, targetDisplayName) {
    if (!payload || !targetPlate || plateOpBusy) return;
    const isNewTarget = targetPlate.id === '__new__';
    const label = isNewTarget
      ? 'Moving to new plate…'
      : (payload.type === 'plate'
        ? `Consolidating onto ${targetDisplayName}…`
        : `Moving to ${targetDisplayName}…`);
    await withPlateBusy(label, async () => {
      try {
        if (isNewTarget && payload.type === 'part') {
          const res = await apiPost('/api/plates/move-parts', {
            plate_id: payload.sourcePlateId,
            part_ids: payload.partIds,
            target_plate_id: 'new',
          });
          selectMode = false;
          printView.selectParts([]);
          if (res.state) await onStateUpdated(res.state, { silent: true });
          showUndoToast(`Moved to Plate ${res.target_plate_num}`, payload.sourcePlateId);
        } else if (payload.type === 'plate' && payload.plateId !== targetPlate.id) {
          const res = await apiPost('/api/plates/merge', {
            plate_id: targetPlate.id,
            source_plate_id: payload.plateId,
            target_plate_id: targetPlate.id,
            ...packOpts,
          });
          if (res.state) await onStateUpdated(res.state, { silent: true });
          showUndoToast(`Consolidated onto ${targetDisplayName}`, targetPlate.id);
        } else if (payload.type === 'part' && payload.sourcePlateId !== targetPlate.id) {
          const res = await apiPost('/api/plates/move-parts', {
            plate_id: payload.sourcePlateId,
            part_ids: payload.partIds,
            target_plate_id: targetPlate.id,
          });
          if (res.state) await onStateUpdated(res.state, { silent: true });
          showUndoToast(`Moved to ${targetDisplayName}`, targetPlate.id);
        }
      } catch (err) {
        toast(`Plate action failed: ${err.message}`, 3000);
      }
    }, isNewTarget ? null : targetPlate.id);
  }

  function startPointerDrag(e, sourceEl, payload, listEl) {
    if (plateOpBusy) return;
    if (e.button && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = sourceEl.getBoundingClientRect();
    const offsetX = e.clientX - rect.left;
    const offsetY = e.clientY - rect.top;

    // Clone source card/row at 1:1 full size so dragging never shrinks the preview!
    const ghost = sourceEl.cloneNode(true);
    ghost.classList.add('pl-drag-ghost');
    ghost.classList.remove('dragging', 'drop-target');
    ghost.style.width = `${rect.width}px`;
    ghost.style.minHeight = `${rect.height}px`;
    ghost.style.left = `${rect.left}px`;
    ghost.style.top = `${rect.top}px`;
    document.body.appendChild(ghost);
    sourceEl.classList.add('dragging');
    dragPayload = payload;

    let activeDropCard = null;
    const srcPlateId = payload.type === 'plate' ? payload.plateId : payload.sourcePlateId;

    const findDropCard = (cx, cy) => {
      const sel = payload.type === 'part' ? '.pl-card, .pl-new-card' : '.pl-card';
      const cards = listEl.querySelectorAll(sel);
      for (const c of cards) {
        if (c.dataset.plateId === srcPlateId) continue;
        const r = c.getBoundingClientRect();
        if (cx >= r.left - 16 && cx <= r.right + 16 && cy >= r.top && cy <= r.bottom) {
          return c;
        }
      }
      return null;
    };

    const onMove = (ev) => {
      ev.preventDefault();
      ghost.style.left = `${ev.clientX - offsetX}px`;
      ghost.style.top = `${ev.clientY - offsetY}px`;
      const hit = findDropCard(ev.clientX, ev.clientY);
      if (hit !== activeDropCard) {
        if (activeDropCard) activeDropCard.classList.remove('drop-target');
        activeDropCard = hit;
        if (activeDropCard) activeDropCard.classList.add('drop-target');
      }
    };

    const cleanup = (ev, cancelled) => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onCancel, true);
      ghost.remove();
      sourceEl.classList.remove('dragging');
      if (activeDropCard) activeDropCard.classList.remove('drop-target');
      const targetId = !cancelled && activeDropCard ? activeDropCard.dataset.plateId : null;
      const targetName = !cancelled && activeDropCard ? (activeDropCard.dataset.plateLabel || 'Plate') : '';
      const plPayload = dragPayload;
      dragPayload = null;
      if (targetId && plPayload) {
        if (targetId === '__new__' && plPayload.type === 'part') {
          executePlateDrop(plPayload, { id: '__new__' }, 'New Plate');
        } else {
          const targetPlate = (getState()?.plates || []).find((x) => x.id === targetId);
          if (targetPlate) executePlateDrop(plPayload, targetPlate, targetName);
        }
      }
    };
    const onUp = (ev) => cleanup(ev, false);
    const onCancel = (ev) => cleanup(ev, true);

    window.addEventListener('pointermove', onMove, { capture: true, passive: false });
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
  }

  function enterPlateSelectMode() {
    plateSelectMode = true;
    selectedPlateIds.clear();
    // Mutually exclusive with Part Select mode: close expanded accordions and clear part selection
    selectMode = false;
    expandedPlateIds.clear();
    if (printView.selectedIds.size > 0) {
      printView.selectParts([]);
      renderSelectionUI();
      if (ctx.renderContextChip) ctx.renderContextChip();
    }
    renderPlatesDrawer();
  }

  function exitPlateSelectMode() {
    plateSelectMode = false;
    selectedPlateIds.clear();
    renderPlatesDrawer();
  }

  function renderPlatesDrawer() {
    const st = getState();
    const list = $('plate-list');
    const badge = $('plate-list-badge');
    const bulkEl = $('plates-bulk-bar');
    if (!list || !st) return;

    const plates = st.plates || [];
    const projects = (st.projects && st.projects.length)
      ? st.projects
      : (plates.length ? [{
          id: plates[0].project_id || 'default',
          name: plates[0].project_name || 'Project',
          plate_ids: plates.map((p) => p.id),
          plate_count: plates.length,
          pin_count: 0,
          lint_count: 0,
          lint_status: 'unsliced',
          lint_severity: 'unsliced',
          lint_findings: [],
          has_working_edits: false,
          can_revert: false,
        }] : []);
    const plateIdSet = new Set(plates.map((p) => p.id));
    const projectIdSet = new Set(projects.map((p) => p.id));
    for (const pid of [...selectedPlateIds]) {
      if (!plateIdSet.has(pid)) selectedPlateIds.delete(pid);
    }
    if (plates.length === 0 && plateSelectMode) {
      plateSelectMode = false;
      selectedPlateIds.clear();
    }

    if (badge) badge.textContent = String(projects.length);
    if (pendingPlateId && !plateIdSet.has(pendingPlateId)) pendingPlateId = null;
    if (pendingPlateId && st.active_plate_id === pendingPlateId && !desiredPlateId) {
      pendingPlateId = null;
    }
    const effectiveActiveId = pendingPlateId || st.active_plate_id || null;
    if (lastActivePlateId !== effectiveActiveId) {
      selectMode = false;
      lastActivePlateId = effectiveActiveId;
    }

    // Header buttons for Plate Select mode
    const btnPlSelMode = $('btn-plates-select-mode');
    const btnPlSelAll = $('btn-plates-select-all');
    const btnAddPlate = $('btn-add-plate');
    const btnGear = $('btn-plates-gear');
    const allPlatesSelected = plates.length > 0 && plates.every((p) => selectedPlateIds.has(p.id));
    if (btnPlSelMode) {
      btnPlSelMode.classList.toggle('hidden', plates.length === 0);
      btnPlSelMode.textContent = plateSelectMode ? 'Done' : 'Select';
      btnPlSelMode.classList.toggle('primary', plateSelectMode);
    }
    if (btnPlSelAll) {
      btnPlSelAll.classList.toggle('hidden', !plateSelectMode || plates.length === 0);
      btnPlSelAll.textContent = allPlatesSelected ? 'Deselect All' : 'Select All';
    }
    if (btnAddPlate) btnAddPlate.classList.toggle('hidden', plateSelectMode);
    if (btnGear) btnGear.classList.toggle('hidden', plateSelectMode || plates.length === 0);

    const meta = getPrintMeta();
    const activeParts = (meta?.parts || []);
    const activeObjs = groupPlateObjects(activeParts);
    const activePl = plates.find((p) => p.id === effectiveActiveId);
    const activeMetaMatches = Boolean(
      activePl && meta
      && (!meta.plate_id || meta.plate_id === activePl.id)
      && (meta.plate_num == null || activePl.plate_num == null || Number(meta.plate_num) === Number(activePl.plate_num))
    );
    if (activeMetaMatches) {
      platePartsCache.set(activePl.id, { sig: activePl.thumb_sig || '', objs: activeObjs });
    }

    const activeThumbUrls = new Set();
    const buildPartsContent = (plist, pl, mode, { animateReveal = false, cachedObjs = null } = {}) => {
      plist.innerHTML = '';
      if (mode === 'empty') {
        const bar = document.createElement('div');
        bar.className = 'pl-parts-bar';
        bar.innerHTML = '<span>0 parts</span>';
        plist.appendChild(bar);
        return;
      }

      if (mode === 'skeleton') {
        const expected = Math.max(1, Number(pl.object_count) || 1);
        const visibleSkels = Math.min(expected, 12);
        const bar = document.createElement('div');
        bar.className = 'pl-parts-bar';
        bar.innerHTML = `<span>${expected} part${expected === 1 ? '' : 's'}</span><span class="pl-skel-pill" aria-hidden="true"></span>`;
        plist.appendChild(bar);
        for (let i = 0; i < visibleSkels; i += 1) {
          const sk = document.createElement('div');
          sk.className = 'pl-skel-row';
          sk.style.setProperty('--skel-i', String(i));
          const w = SKEL_WIDTHS[i % SKEL_WIDTHS.length];
          sk.innerHTML = `
            <span class="pl-skel-sw"></span>
            <span class="pl-skel-bar" style="width:${w}%"></span>
            <span class="pl-skel-ico"></span>
            <span class="pl-skel-grip"></span>
          `;
          plist.appendChild(sk);
        }
        if (expected > visibleSkels) {
          const more = document.createElement('div');
          more.className = 'pl-skel-more';
          more.textContent = `+${expected - visibleSkels} more…`;
          plist.appendChild(more);
        }
        return;
      }

      if (mode === 'cached' && cachedObjs) {
        const bar = document.createElement('div');
        bar.className = 'pl-parts-bar';
        bar.innerHTML = `<span>${cachedObjs.length} part${cachedObjs.length === 1 ? '' : 's'}</span><span class="pl-skel-pill" aria-hidden="true"></span>`;
        plist.appendChild(bar);
        for (const obj of cachedObjs) {
          const row = document.createElement('div');
          row.className = 'pl-preview-row' + (obj.hidden ? ' is-hidden' : '');
          row.innerHTML = `
            <span class="pl-sw" style="${swatchStyleForColors(obj.colors)}"></span>
            <span class="pl-part-nm">${escapeHtml(obj.name)}${obj.hidden ? ' (hidden)' : ''}${obj.parked ? ' (parked)' : ''}</span>
            <span class="pl-sq-sm pl-part-hide ${obj.hidden ? 'is-off' : ''}" aria-hidden="true">${obj.hidden ? SVG_EYE_OFF : SVG_EYE}</span>
            <span class="pl-grip" aria-hidden="true">${SVG_GRIP}</span>
          `;
          plist.appendChild(row);
        }
        return;
      }

      const bar = document.createElement('div');
      bar.className = 'pl-parts-bar';
      const isObjSel = (o) => o.part_ids.some((id) => printView.selectedIds.has(id));
      const allSelected = activeObjs.length > 0 && activeObjs.every(isObjSel);

      if (selectMode) {
        const selAllBtn = document.createElement('button');
        selAllBtn.className = 'pl-link-pill';
        selAllBtn.textContent = allSelected ? 'Deselect All' : 'Select All';
        selAllBtn.onclick = () => {
          if (allSelected) printView.selectParts([]);
          else printView.selectParts(activeParts.map((p) => p.id));
          renderPlatesDrawer();
          renderSelectionUI();
          if (ctx.renderContextChip) ctx.renderContextChip();
        };
        const doneBtn = document.createElement('button');
        doneBtn.className = 'pl-link-pill primary';
        doneBtn.textContent = 'Done';
        doneBtn.onclick = () => {
          selectMode = false;
          renderPlatesDrawer();
        };
        bar.appendChild(selAllBtn);
        bar.appendChild(doneBtn);
      } else {
        bar.innerHTML = `<span>${activeObjs.length} part${activeObjs.length === 1 ? '' : 's'}</span>`;
        if (activeObjs.length > 0) {
          const enterSelBtn = document.createElement('button');
          enterSelBtn.className = 'pl-link-pill';
          enterSelBtn.id = 'btn-pl-select-mode';
          enterSelBtn.textContent = 'Select';
          enterSelBtn.onclick = () => {
            plateSelectMode = false;
            selectedPlateIds.clear();
            selectMode = true;
            renderPlatesDrawer();
          };
          bar.appendChild(enterSelBtn);
        }
      }
      plist.appendChild(bar);

      activeObjs.forEach((obj, objIdx) => {
        const isSel = isObjSel(obj);
        const row = document.createElement('div');
        row.className = 'pl-part-row'
          + (isSel ? ' checked' : '')
          + (obj.hidden ? ' is-hidden' : '')
          + (animateReveal ? ' ui-reveal' : '');
        if (animateReveal) row.style.setProperty('--reveal-i', String(Math.min(objIdx, 6)));

        row.innerHTML = `
          ${selectMode ? `<span class="pl-chk ${isSel ? 'on' : ''}">${isSel ? '✓' : ''}</span>` : ''}
          <span class="pl-sw" style="${swatchStyleForColors(obj.colors)}"></span>
          <span class="pl-part-nm">${escapeHtml(obj.name)}${obj.hidden ? ' (hidden)' : ''}${obj.parked ? ' (parked)' : ''}</span>
          <button class="pl-sq-sm pl-part-hide ${obj.hidden ? 'is-off' : ''}" title="${obj.hidden ? 'Show part' : 'Hide part'}" aria-label="${obj.hidden ? 'Show part' : 'Hide part'}">${obj.hidden ? SVG_EYE_OFF : SVG_EYE}</button>
          <span class="pl-grip" title="Drag part onto another plate" aria-label="Drag part">${SVG_GRIP}</span>
        `;
        row.querySelector('.pl-grip').addEventListener('pointerdown', (e) => {
          const dragIds = isSel && printView.selectedIds.size > 0
            ? [...printView.selectedIds]
            : [...obj.part_ids];
          startPointerDrag(e, row, { type: 'part', sourcePlateId: pl.id, partIds: dragIds }, list);
        });
        row.onclick = (e) => {
          if (dragPayload || e.target.closest('.pl-part-hide') || e.target.closest('.pl-grip') || e.target.closest('.pl-sw')) return;
          if (selectMode) {
            const next = new Set(printView.selectedIds);
            if (isSel) obj.part_ids.forEach((id) => next.delete(id));
            else obj.part_ids.forEach((id) => next.add(id));
            printView.selectParts([...next]);
          } else {
            // Single-tap selects & frames this object and closes the mobile drawer like a picker
            const onlyThisSelected = isSel && activeObjs.filter(isObjSel).length === 1;
            if (onlyThisSelected) {
              printView.selectParts([]);
            } else {
              printView.selectParts([...obj.part_ids]);
              printView.frameSelection(true);
            }
            onCloseDrawer?.();
          }
          renderPlatesDrawer();
          renderSelectionUI();
          if (ctx.renderContextChip) ctx.renderContextChip();
        };
        row.querySelector('.pl-part-hide').onclick = async (e) => {
          e.stopPropagation();
          const nextHidden = !obj.hidden;
          // Optimistic UI & 3D canvas update so toggling feels instant with zero flash
          const idSet = new Set(obj.part_ids);
          activeParts.forEach((x) => { if (idSet.has(x.id)) x.hidden = nextHidden; });
          printView.setHiddenParts(activeParts.filter((x) => x.hidden).map((x) => x.id));
          renderPlatesDrawer();
          try {
            const res = await apiPost('/api/plates/parts/visibility', {
              plate_id: pl.id, part_ids: [...obj.part_ids], hidden: nextHidden,
            });
            if (res.state) await onStateUpdated(res.state, { silent: true });
          } catch (err) {
            activeParts.forEach((x) => { if (idSet.has(x.id)) x.hidden = !nextHidden; });
            printView.setHiddenParts(activeParts.filter((x) => x.hidden).map((x) => x.id));
            renderPlatesDrawer();
            toast(err.message, 2500);
          }
        };
        plist.appendChild(row);
      });
    };

    const getOrCreateCard = (pl) => {
      let entry = plateCardCache.get(pl.id);
      if (entry) return entry;

      const card = document.createElement('div');
      card.className = 'pl-card';
      card.dataset.plateId = pl.id;

      const main = document.createElement('div');
      main.className = 'pl-card-main';
      main.innerHTML = `
        <span class="pl-grip" title="Drag onto another plate to consolidate" aria-label="Drag plate">${SVG_GRIP}</span>
        <div class="pl-thumb-box"></div>
        <div class="pl-info">
          <div class="pl-title"></div>
          <div class="pl-meta"></div>
        </div>
        <button class="pl-sq-btn pl-exp-btn" title="Show parts" aria-label="Expand parts">${SVG_CHEVRON}</button>
      `;
      card.appendChild(main);

      entry = {
        id: pl.id,
        pl,
        isAct: false,
        card,
        main,
        gripEl: main.querySelector('.pl-grip'),
        chkEl: null,
        thumbBox: main.querySelector('.pl-thumb-box'),
        thumbUrl: null,
        titleEl: main.querySelector('.pl-title'),
        metaEl: main.querySelector('.pl-meta'),
        metaHtml: '',
        expBtn: main.querySelector('.pl-exp-btn'),
        partsWrap: null,
        partsList: null,
        partsMode: null,
        skelCount: 0,
        closeTimer: null,
      };

      entry.gripEl.addEventListener('pointerdown', (e) => {
        if (plateSelectMode) return;
        startPointerDrag(e, entry.card, { type: 'plate', plateId: entry.id }, list);
      });

      const selectPlate = () => {
        if (plateSelectMode || dragPayload) return;
        const switching = !entry.isAct;
        onCloseDrawer?.();
        if (switching) requestPlateSwitch(entry.id, { expand: false, showUi: true });
      };
      main.onclick = () => {
        if (!plateSelectMode) return;
        if (selectedPlateIds.has(entry.id)) selectedPlateIds.delete(entry.id);
        else selectedPlateIds.add(entry.id);
        renderPlatesDrawer();
      };
      main.querySelector('.pl-info').onclick = selectPlate;
      entry.thumbBox.onclick = selectPlate;
      entry.expBtn.onclick = (e) => {
        e.stopPropagation();
        if (plateSelectMode) return;
        if (!entry.isAct) {
          requestPlateSwitch(entry.id, { expand: true });
          return;
        }
        if (expandedPlateIds.has(entry.id)) expandedPlateIds.delete(entry.id);
        else expandedPlateIds.add(entry.id);
        renderPlatesDrawer();
      };

      plateCardCache.set(pl.id, entry);
      return entry;
    };

    // Prune deleted plates from caches
    for (const pid of [...plateCardCache.keys()]) {
      if (!plateIdSet.has(pid)) {
        const old = plateCardCache.get(pid);
        if (old?.closeTimer) clearTimeout(old.closeTimer);
        if (old?.card?.parentNode) old.card.remove();
        plateCardCache.delete(pid);
        platePartsCache.delete(pid);
      }
    }

    // Reconcile every plate card in place (stored in plateCardCache)
    const cardsByPlateId = new Map();
    plates.forEach((pl, idx) => {
      const isAct = pl.id === effectiveActiveId;
      const isExp = !plateSelectMode && expandedPlateIds.has(pl.id);
      const isPlateSel = plateSelectMode && selectedPlateIds.has(pl.id);
      const isBusy = busyPlateId === pl.id;
      const displayName = `Plate ${pl.plate_num || (idx + 1)}`;
      const subName = pl.name && !/^plate\s+\d+$/i.test(pl.name) ? ` · ${pl.name}` : '';
      const metaMatches = Boolean(
        meta
        && (!meta.plate_id || meta.plate_id === pl.id)
        && (meta.plate_num == null || pl.plate_num == null || Number(meta.plate_num) === Number(pl.plate_num))
      );
      const partCount = (isAct && metaMatches) ? activeObjs.length : (pl.object_count ?? '?');
      const weightLabel = (pl.has_gcode && pl.weight_g) ? ` · ${pl.weight_g}g` : '';

      const entry = getOrCreateCard(pl);
      entry.pl = pl;
      entry.isAct = isAct;

      const card = entry.card;
      card.className = 'pl-card'
        + (isAct && !plateSelectMode ? ' active' : '')
        + (isPlateSel ? ' checked' : '')
        + (isExp && isAct ? ' expanded' : '')
        + (isBusy ? ' is-busy' : '');
      card.dataset.plateLabel = displayName;

      entry.gripEl.classList.toggle('hidden', plateSelectMode);
      if (plateSelectMode) {
        if (!entry.chkEl) {
          entry.chkEl = document.createElement('span');
          entry.chkEl.className = 'pl-chk';
          entry.main.insertBefore(entry.chkEl, entry.thumbBox);
        }
        entry.chkEl.classList.toggle('on', isPlateSel);
        entry.chkEl.textContent = isPlateSel ? '✓' : '';
      } else if (entry.chkEl) {
        entry.chkEl.remove();
        entry.chkEl = null;
      }

      const fullTitle = displayName + subName;
      if (entry.titleEl.textContent !== fullTitle) entry.titleEl.textContent = fullTitle;

      const sqJob = st.slice_queue?.by_plate?.[pl.id] || null;
      const nextMetaHtml = isBusy
        ? `<span class="pd-mini-spin"></span><span>Consolidating…</span>`
        : (sqJob?.state === 'running'
          ? `<span class="pd-mini-spin"></span><span>Slicing…</span>`
          : (sqJob?.state === 'queued'
            ? `<span class="pl-dot warn"></span><span>Queued (#${sqJob.position || 1})</span>`
            : `<span class="pl-dot ${pl.has_gcode ? 'ok' : 'warn'}"></span><span>${partCount} part${partCount === 1 ? '' : 's'}${weightLabel}</span>`));
      if (entry.metaHtml !== nextMetaHtml) {
        entry.metaEl.innerHTML = nextMetaHtml;
        entry.metaHtml = nextMetaHtml;
      }

      entry.expBtn.classList.toggle('hidden', plateSelectMode);
      const expOpen = isExp && isAct;
      entry.expBtn.classList.toggle('open', expOpen);
      entry.expBtn.title = expOpen ? 'Hide parts' : 'Show parts';

      if (pl.has_thumb) {
        const thumbUrl = `/api/plates/${encodeURIComponent(pl.id)}/thumb?v=${encodeURIComponent(pl.thumb_sig || '1')}`;
        activeThumbUrls.add(thumbUrl);
        if (entry.thumbUrl !== thumbUrl) {
          let img = thumbImgCache.get(thumbUrl);
          if (!img) {
            img = document.createElement('img');
            img.alt = '';
            img.decoding = 'async';
            img.src = thumbUrl;
            thumbImgCache.set(thumbUrl, img);
          }
          entry.thumbUrl = thumbUrl;
          entry.thumbBox.style.setProperty('--thumb-i', String(idx % 8));
          entry.thumbBox.innerHTML = '';
          entry.thumbBox.appendChild(img);
          if (img.complete && img.naturalWidth > 0) {
            entry.thumbBox.classList.remove('is-loading');
          } else {
            entry.thumbBox.classList.add('is-loading');
            const onDone = () => {
              if (entry.thumbUrl !== thumbUrl) return;
              entry.thumbBox.classList.remove('is-loading');
            };
            const onErr = () => {
              if (entry.thumbUrl !== thumbUrl) return;
              entry.thumbBox.classList.remove('is-loading');
              entry.thumbBox.innerHTML = `<span class="pl-thumb-ph">${SVG_PLATE_PH}</span>`;
            };
            img.addEventListener('load', onDone, { once: true });
            img.addEventListener('error', onErr, { once: true });
          }
        }
      } else if (entry.thumbUrl !== '__ph__') {
        entry.thumbBox.classList.remove('is-loading');
        entry.thumbBox.innerHTML = `<span class="pl-thumb-ph">${SVG_PLATE_PH}</span>`;
        entry.thumbUrl = '__ph__';
      }

      // Smoothly animated expandable Parts Drawer via universal .ui-acc controller
      if (expOpen) {
        if (entry.partsWrap) cancelPendingClose(entry.partsWrap);
        const cached = platePartsCache.get(pl.id);
        const hasValidCache = Boolean(cached && cached.sig === (pl.thumb_sig || ''));
        const expectedCount = Number(pl.object_count) || 0;
        let nextMode = 'real';
        if (!metaMatches) {
          if (expectedCount === 0) nextMode = 'empty';
          else if (hasValidCache) nextMode = 'cached';
          else nextMode = 'skeleton';
        }

        if (!entry.partsWrap) {
          const wrap = document.createElement('div');
          wrap.className = 'ui-acc pl-parts-wrap';
          const inner = document.createElement('div');
          inner.className = 'ui-acc-inner pl-parts-inner';
          const plist = document.createElement('div');
          plist.className = 'pl-parts-list';
          inner.appendChild(plist);
          wrap.appendChild(inner);
          entry.partsWrap = wrap;
          entry.partsList = plist;
          entry.partsMode = nextMode;
          entry.skelCount = expectedCount;
          buildPartsContent(plist, pl, nextMode, {
            animateReveal: false,
            cachedObjs: hasValidCache ? cached.objs : null,
          });
          card.appendChild(wrap);
          openAccordion(wrap);
        } else {
          openAccordion(entry.partsWrap);
          const stayOnSameSkeleton = (
            nextMode === 'skeleton'
            && entry.partsMode === 'skeleton'
            && entry.skelCount === expectedCount
          );
          if (!stayOnSameSkeleton) {
            const animateReveal = (entry.partsMode === 'skeleton' && nextMode === 'real');
            entry.partsMode = nextMode;
            entry.skelCount = expectedCount;
            buildPartsContent(entry.partsList, pl, nextMode, {
              animateReveal,
              cachedObjs: hasValidCache ? cached.objs : null,
            });
          }
        }
      } else if (entry.partsWrap) {
        const closingWrap = entry.partsWrap;
        closeAccordion(closingWrap, {
          immediate: plateSelectMode,
          onClosed: () => {
            if (entry.partsWrap === closingWrap) {
              closingWrap.remove();
              entry.partsWrap = null;
              entry.partsList = null;
              entry.partsMode = null;
            }
          },
        });
      }

      cardsByPlateId.set(pl.id, card);
    });
    for (const url of [...thumbImgCache.keys()]) {
      if (!activeThumbUrls.has(url)) thumbImgCache.delete(url);
    }

    // Prune closed projects from projectGroupCache
    for (const projId of [...projectGroupCache.keys()]) {
      if (!projectIdSet.has(projId)) {
        const old = projectGroupCache.get(projId);
        if (old?.root?.parentNode) old.root.remove();
        projectGroupCache.delete(projId);
      }
    }

    const allPins = (st.pins || []).filter((p) => p.mode === 'print' || p.mode === 'slice');
    const activePinId = getActivePinId ? getActivePinId() : null;
    const plateById = new Map(plates.map((p) => [p.id, p]));

    const getOrCreateProjectGroup = (proj) => {
      let g = projectGroupCache.get(proj.id);
      if (g) return g;
      const root = document.createElement('div');
      root.className = 'proj-group';
      root.dataset.projectId = proj.id;
      root.innerHTML = `
        <div class="proj-head">
          <button class="proj-toggle" type="button" aria-label="Toggle project">
            <span class="proj-chev">${SVG_CHEVRON}</span>
            <span class="proj-title"></span>
          </button>
          <div class="proj-badges"></div>
          <button class="proj-menu-btn" type="button" title="Project actions" aria-label="Project actions">⋯</button>
          <div class="proj-menu hidden"></div>
        </div>
        <div class="proj-body">
          <div class="proj-plates"></div>
          <div class="proj-sub pins hidden"></div>
          <div class="proj-sub lint hidden"></div>
        </div>
      `;
      const newCard = document.createElement('div');
      newCard.className = 'pl-new-card proj-new-plate';
      newCard.dataset.plateId = '__new__';
      newCard.dataset.plateLabel = 'New Plate';
      newCard.innerHTML = `
        <div class="pl-card-main">
          <div class="pl-thumb-box pl-new-thumb" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
          </div>
          <div class="pl-info">
            <div class="pl-title">New Plate</div>
            <div class="pl-meta"><span>Tap to add · Drop parts here</span></div>
          </div>
        </div>
      `;
      g = {
        id: proj.id,
        proj,
        root,
        toggleBtn: root.querySelector('.proj-toggle'),
        chevEl: root.querySelector('.proj-chev'),
        titleEl: root.querySelector('.proj-title'),
        badgesEl: root.querySelector('.proj-badges'),
        menuBtn: root.querySelector('.proj-menu-btn'),
        menuEl: root.querySelector('.proj-menu'),
        bodyEl: root.querySelector('.proj-body'),
        platesBox: root.querySelector('.proj-plates'),
        pinsBox: root.querySelector('.proj-sub.pins'),
        lintBox: root.querySelector('.proj-sub.lint'),
        newCard,
      };
      g.toggleBtn.onclick = () => {
        if (collapsedProjectIds.has(g.id)) collapsedProjectIds.delete(g.id);
        else collapsedProjectIds.add(g.id);
        renderPlatesDrawer();
      };
      g.menuBtn.onclick = (e) => {
        e.stopPropagation();
        openProjectMenuId = openProjectMenuId === g.id ? null : g.id;
        renderPlatesDrawer();
      };
      newCard.onclick = () => createEmptyPlate(g.proj?.plate_ids?.[0] || null);
      projectGroupCache.set(proj.id, g);
      return g;
    };

    const desiredNodes = [];
    if (projects.length === 0) {
      let emptyEl = list.querySelector('.proj-empty');
      if (!emptyEl) {
        emptyEl = document.createElement('div');
        emptyEl.className = 'proj-empty';
        emptyEl.innerHTML = `
          <div class="proj-empty-txt">No open projects</div>
          <button class="proj-empty-btn" type="button">+ Open Project</button>
        `;
        emptyEl.querySelector('.proj-empty-btn').onclick = () => openFilePicker();
      }
      desiredNodes.push(emptyEl);
    } else {
      for (const proj of projects) {
        const g = getOrCreateProjectGroup(proj);
        g.proj = proj;
        const projPlateIds = proj.plate_ids || [];
        const projPlateIdSet = new Set(projPlateIds);
        const isActiveProject = Boolean(effectiveActiveId && projPlateIdSet.has(effectiveActiveId));
        const isCollapsed = collapsedProjectIds.has(proj.id) && !plateSelectMode;
        const menuOpen = openProjectMenuId === proj.id;

        g.root.className = 'proj-group'
          + (isActiveProject ? ' active' : '')
          + (isCollapsed ? ' collapsed' : '')
          + (menuOpen ? ' menu-open' : '');
        if (g.titleEl.textContent !== proj.name) g.titleEl.textContent = proj.name;
        g.titleEl.title = proj.source_file || proj.name;
        g.chevEl.classList.toggle('open', !isCollapsed);

        // Project header status badges: plate count, pin count, lint status/count
        const projPins = allPins.filter((pin) => pin.project_id === proj.id || (pin.plate_id && projPlateIdSet.has(pin.plate_id)));
        const projFindings = proj.lint_findings || [];
        const lintStatus = proj.lint_status || 'unsliced';
        const lintCount = proj.lint_count ?? projFindings.length;
        const lintSev = proj.lint_severity || 'clean';

        const badgeParts = [];
        badgeParts.push(`<span class="proj-pill pl" title="${projPlateIds.length} plate${projPlateIds.length === 1 ? '' : 's'}">${projPlateIds.length}p</span>`);
        if (projPins.length > 0) {
          badgeParts.push(`<button class="proj-pill pin" data-proj-jump="pins" type="button" title="${projPins.length} pin${projPins.length === 1 ? '' : 's'}">📍${projPins.length}</button>`);
        }
        if (lintStatus === 'processing') {
          badgeParts.push(`<span class="proj-pill lint proc" title="Running lint checks…"><span class="pd-mini-spin"></span></span>`);
        } else if (lintCount > 0) {
          const sevCls = lintSev === 'error' ? 'err' : (lintSev === 'warn' ? 'warn' : 'info');
          badgeParts.push(`<button class="proj-pill lint ${sevCls}" data-proj-jump="lint" type="button" title="${lintCount} lint finding${lintCount === 1 ? '' : 's'}">⚠${lintCount}</button>`);
        } else if (lintStatus === 'ready') {
          badgeParts.push(`<span class="proj-pill lint ok" title="Clean slice — no lint findings">✓</span>`);
        }
        g.badgesEl.innerHTML = badgeParts.join('');
        g.badgesEl.querySelector('[data-proj-jump="pins"]')?.addEventListener('click', (e) => {
          e.stopPropagation();
          collapsedProjectIds.delete(proj.id);
          if (expandedProjectPins.has(proj.id)) expandedProjectPins.delete(proj.id);
          else expandedProjectPins.add(proj.id);
          renderPlatesDrawer();
        });
        g.badgesEl.querySelector('[data-proj-jump="lint"]')?.addEventListener('click', (e) => {
          e.stopPropagation();
          collapsedProjectIds.delete(proj.id);
          if (expandedProjectLint.has(proj.id)) expandedProjectLint.delete(proj.id);
          else expandedProjectLint.add(proj.id);
          renderPlatesDrawer();
        });

        // Project ⋯ dropdown menu
        g.menuEl.classList.toggle('hidden', !menuOpen);
        if (menuOpen) {
          g.menuEl.innerHTML = `
            <button class="proj-menu-item" data-pact="newplate" type="button">+ New Plate</button>
            <button class="proj-menu-item" data-pact="rename" type="button">Rename Project…</button>
            ${proj.can_revert ? '<button class="proj-menu-item" data-pact="revert" type="button">Revert to Original</button>' : ''}
            <button class="proj-menu-item danger" data-pact="close" type="button">Close Project</button>
          `;
          g.menuEl.querySelectorAll('.proj-menu-item').forEach((btn) => {
            btn.onclick = (e) => {
              e.stopPropagation();
              const act = btn.dataset.pact;
              if (act === 'newplate') { openProjectMenuId = null; createEmptyPlate(projPlateIds[0] || null); }
              else if (act === 'rename') renameProject(proj.id, proj.name);
              else if (act === 'revert') revertProject(proj.id, proj.name);
              else if (act === 'close') closeProject(proj.id, proj.name);
            };
          });
        }

        g.bodyEl.classList.toggle('hidden', isCollapsed);
        if (!isCollapsed) {
          // Reconcile this project's plate cards in place
          const projNodes = [];
          for (const pid of projPlateIds) {
            const c = cardsByPlateId.get(pid);
            if (c) projNodes.push(c);
          }
          if (!plateSelectMode && isActiveProject) {
            projNodes.push(g.newCard);
          }
          const pSet = new Set(projNodes);
          for (const ch of [...g.platesBox.children]) {
            if (!pSet.has(ch)) ch.remove();
          }
          projNodes.forEach((node, i) => {
            const cur = g.platesBox.children[i];
            if (cur !== node) g.platesBox.insertBefore(node, cur || null);
          });

          // Scoped Pins subsection inside this project
          if (projPins.length > 0 && !plateSelectMode) {
            g.pinsBox.classList.remove('hidden');
            const pinsOpen = expandedProjectPins.has(proj.id);
            g.pinsBox.innerHTML = `
              <button class="proj-sub-head" type="button">
                <span class="proj-sub-chev ${pinsOpen ? 'open' : ''}">${SVG_CHEVRON}</span>
                <span>Pins</span>
                <span class="badge">${projPins.length}</span>
              </button>
              <div class="proj-sub-list ${pinsOpen ? '' : 'hidden'}"></div>
            `;
            g.pinsBox.querySelector('.proj-sub-head').onclick = () => {
              if (expandedProjectPins.has(proj.id)) expandedProjectPins.delete(proj.id);
              else expandedProjectPins.add(proj.id);
              renderPlatesDrawer();
            };
            if (pinsOpen) {
              const pList = g.pinsBox.querySelector('.proj-sub-list');
              for (const pin of projPins) {
                const el = document.createElement('div');
                el.className = `pin-row ${pin.author || 'human'}`;
                if (activePinId && activePinId === pin.id) el.classList.add('active-pin');
                const pinPlate = pin.plate_id ? plateById.get(pin.plate_id) : null;
                const plLabel = pinPlate
                  ? (pinPlate.name && !pinPlate.name.toLowerCase().startsWith('plate ') ? pinPlate.name : `P${pinPlate.plate_num}`)
                  : (pin.plate_name || '');
                const plateTag = plLabel ? `${plLabel} · ` : '';
                const targetPv = (pin.plate_view === '3d_sliced' || pin.mode === 'slice' || pin.layer != null) ? '3d_sliced' : '3d_model';
                const viewTag = targetPv === '3d_sliced' ? (pin.layer != null ? `L${pin.layer} ` : 'Sliced ') : 'Model ';
                const loc = `${viewTag}(${pin.x}, ${pin.y}${targetPv === '3d_sliced' ? '' : `, ${pin.z}`})`;
                const heading = pin.title || pin.part_name || pin.part_id || loc;
                el.innerHTML = `
                  <div class="pin-body">
                    <div class="pin-title" title="${escapeHtml(heading)}">${escapeHtml(heading)}</div>
                    ${pin.note ? `<div class="pin-note">${escapeHtml(pin.note)}</div>` : ''}
                    <div class="pin-meta">${escapeHtml(pin.id)} · ${escapeHtml(plateTag + loc)}</div>
                  </div>
                  <button class="pin-del" title="Remove" type="button">×</button>
                `;
                el.onclick = (e) => {
                  if (e.target.closest('.pin-del')) return;
                  if (onClickPin) onClickPin(pin);
                };
                el.ondblclick = (e) => {
                  if (e.target.closest('.pin-del')) return;
                  if (onDblClickPin) onDblClickPin(pin);
                };
                el.querySelector('.pin-del').onclick = (e) => {
                  e.stopPropagation();
                  if (onDeletePin) onDeletePin(pin);
                };
                pList.appendChild(el);
              }
            }
          } else {
            g.pinsBox.classList.add('hidden');
            g.pinsBox.innerHTML = '';
          }

          // Scoped Lint Findings subsection inside this project
          if ((lintStatus === 'processing' || projFindings.length > 0) && !plateSelectMode) {
            g.lintBox.classList.remove('hidden');
            const lintOpen = expandedProjectLint.has(proj.id);
            g.lintBox.innerHTML = `
              <button class="proj-sub-head" type="button">
                <span class="proj-sub-chev ${lintOpen ? 'open' : ''}">${SVG_CHEVRON}</span>
                <span>Lint Findings</span>
                <span class="badge">${lintStatus === 'processing' ? '…' : projFindings.length}</span>
              </button>
              <div class="proj-sub-list ${lintOpen ? '' : 'hidden'}"></div>
            `;
            g.lintBox.querySelector('.proj-sub-head').onclick = () => {
              if (expandedProjectLint.has(proj.id)) expandedProjectLint.delete(proj.id);
              else expandedProjectLint.add(proj.id);
              renderPlatesDrawer();
            };
            if (lintOpen) {
              const lList = g.lintBox.querySelector('.proj-sub-list');
              if (lintStatus === 'processing' && !projFindings.length) {
                lList.innerHTML = '<div class="muted" style="padding:6px;display:flex;align-items:center;gap:6px"><span class="pd-mini-spin"></span><span>Analyzing slice…</span></div>';
              } else {
                for (const f of projFindings) {
                  const el = document.createElement('div');
                  el.className = `finding-card ${f.severity || 'info'}`;
                  if (st?.selection?.finding_id === f.id) el.classList.add('selected');
                  const heading = f.title || String(f.category || 'Lint').replace(/_/g, ' ');
                  const plTag = projPlateIds.length > 1 ? `P${f.plate_num || 1} · ` : '';
                  const objTag = f.object ? `${f.object} · ` : '';
                  const hintHtml = f.hint ? `<div class="finding-hint">${escapeHtml(f.hint)}</div>` : '';
                  el.innerHTML = `<div class="finding-meta">${escapeHtml(plTag + objTag + heading)} · L${f.layer} (z=${f.z}mm)</div><div>${escapeHtml(f.summary)}</div>${hintHtml}`;
                  el.onclick = () => {
                    if (onClickLintFinding) onClickLintFinding(f);
                  };
                  lList.appendChild(el);
                }
              }
            }
          } else {
            g.lintBox.classList.add('hidden');
            g.lintBox.innerHTML = '';
          }
        }
        desiredNodes.push(g.root);
      }
    }

    // Reconcile #plate-list children in place without detaching already-ordered nodes
    const desiredSet = new Set(desiredNodes);
    for (const child of [...list.children]) {
      if (!desiredSet.has(child)) child.remove();
    }
    desiredNodes.forEach((node, i) => {
      const cur = list.children[i];
      if (cur !== node) list.insertBefore(node, cur || null);
    });

    // Floating / Sticky Selected-Items Toolbar (mutually exclusive: Plates OR Parts, Print world only)
    if (bulkEl) {
      const inPrint = st.world === 'print';
      const partsActs = $('pbb-parts-acts');
      const platesActs = $('pbb-plates-acts');
      const lbl = bulkEl.querySelector('#plates-bulk-count');
      if (inPrint && plateSelectMode && selectedPlateIds.size > 0) {
        const n = selectedPlateIds.size;
        bulkEl.classList.remove('hidden');
        if (partsActs) partsActs.classList.add('hidden');
        if (platesActs) platesActs.classList.remove('hidden');
        if (lbl) lbl.textContent = `${n} plate${n === 1 ? '' : 's'} selected`;
        const consBtn = $('btn-bulk-plates-consolidate');
        if (consBtn) consBtn.textContent = n >= 2 ? 'Consolidate' : 'Pack Plate';
      } else if (inPrint && !plateSelectMode) {
        const selObjCount = activeObjs.filter((o) => o.part_ids.some((id) => printView.selectedIds.has(id))).length;
        const showPartsBulk = selObjCount > 0 && (selectMode || selObjCount > 1);
        bulkEl.classList.toggle('hidden', !showPartsBulk);
        if (partsActs) partsActs.classList.toggle('hidden', !showPartsBulk);
        if (platesActs) platesActs.classList.add('hidden');
        if (showPartsBulk && lbl) {
          lbl.textContent = `${selObjCount} part${selObjCount === 1 ? '' : 's'} selected`;
        }
      } else {
        bulkEl.classList.add('hidden');
      }
    }
  }

  async function runConsolidate(overrideOpts = {}) {
    return withPlateBusy('Consolidating plates…', async () => {
      try {
        const body = {
          ...packOpts,
          ...overrideOpts,
        };
        if (overrideOpts.part_ids === undefined && selectMode && printView.selectedIds.size > 0) {
          body.part_ids = [...printView.selectedIds];
        }
        if (!body.part_ids) delete body.part_ids;
        const res = await apiPost('/api/plates/consolidate', body);
        selectMode = false;
        printView.selectParts([]);
        if (res.state) await onStateUpdated(res.state, { silent: true });
        const util = res.utilization_pct ? ` (${res.utilization_pct}%)` : '';
        showUndoToast(`✓ Consolidated ${res.plates_before} → ${res.plates_after} plate${res.plates_after === 1 ? '' : 's'}${util}`);
        return res;
      } catch (e) {
        toast(`Consolidate failed: ${e.message}`, 3200);
        return null;
      }
    }, activePlateId());
  }

  function initPlatesToolbar() {
    const btnGear = $('btn-plates-gear');
    const gearPop = $('plates-gear-pop');
    if (btnGear && gearPop) {
      btnGear.onclick = (e) => {
        e.stopPropagation();
        gearPop.classList.toggle('hidden');
        renderGearPopover();
      };
      document.addEventListener('pointerdown', (e) => {
        if (!gearPop.classList.contains('hidden') && !gearPop.contains(e.target) && e.target !== btnGear) {
          gearPop.classList.add('hidden');
        }
      });
    }

    // Plate Select mode header buttons
    const btnPlSelMode = $('btn-plates-select-mode');
    const btnPlSelAll = $('btn-plates-select-all');
    if (btnPlSelMode) {
      btnPlSelMode.onclick = () => {
        if (plateSelectMode) exitPlateSelectMode();
        else enterPlateSelectMode();
      };
    }
    if (btnPlSelAll) {
      btnPlSelAll.onclick = () => {
        const plates = getState()?.plates || [];
        const allSel = plates.length > 0 && plates.every((p) => selectedPlateIds.has(p.id));
        if (allSel) selectedPlateIds.clear();
        else plates.forEach((p) => selectedPlateIds.add(p.id));
        renderPlatesDrawer();
      };
    }

    // Bulk bar actions (shared floating bar for Parts OR Plates)
    const bulkPlate = $('btn-bulk-to-plate');
    const bulkHide = $('btn-bulk-hide');
    const bulkDel = $('btn-bulk-del');
    const bulkPack = $('btn-bulk-pack');
    const bulkClear = $('btn-bulk-clear');
    const bulkPlatesCons = $('btn-bulk-plates-consolidate');
    const bulkPlatesDel = $('btn-bulk-plates-del');

    if (bulkClear) {
      bulkClear.onclick = () => {
        if (plateSelectMode) {
          exitPlateSelectMode();
        } else {
          selectMode = false;
          printView.selectParts([]);
          renderPlatesDrawer();
          renderSelectionUI();
          if (ctx.renderContextChip) ctx.renderContextChip();
        }
      };
    }
    if (bulkPlatesCons) {
      bulkPlatesCons.onclick = async () => {
        const pids = [...selectedPlateIds];
        if (!pids.length) return;
        const anchorId = pids.includes(activePlateId()) ? activePlateId() : pids[0];
        plateSelectMode = false;
        selectedPlateIds.clear();
        await runConsolidate({ plate_id: anchorId, plate_ids: pids, part_ids: null });
      };
    }
    if (bulkPlatesDel) {
      bulkPlatesDel.onclick = async () => {
        const pids = [...selectedPlateIds];
        if (!pids.length) return;
        await withPlateBusy(`Removing ${pids.length} plate${pids.length === 1 ? '' : 's'}…`, async () => {
          try {
            const res = await apiPost('/api/plates/delete-bulk', { plate_ids: pids });
            plateSelectMode = false;
            selectedPlateIds.clear();
            if (res.state) await onStateUpdated(res.state, { silent: true });
            const n = res.deleted ?? pids.length;
            toast(`Removed ${n} plate${n === 1 ? '' : 's'}`, 2200);
          } catch (err) {
            toast(`Delete failed: ${err.message}`, 3000);
          }
        });
      };
    }
    if (bulkPlate) {
      bulkPlate.onclick = async () => {
        const pid = activePlateId();
        const ids = [...printView.selectedIds];
        if (!ids.length || !pid) return;
        await withPlateBusy('Moving parts…', async () => {
          try {
            const res = await apiPost('/api/plates/move-parts', {
              plate_id: pid, part_ids: ids, target_plate_id: 'new',
            });
            selectMode = false;
            printView.selectParts([]);
            if (res.state) await onStateUpdated(res.state, { silent: true });
            showUndoToast(`Moved to Plate ${res.target_plate_num}`, pid);
          } catch (err) { toast(`Move failed: ${err.message}`, 2800); }
        });
      };
    }
    if (bulkHide) {
      bulkHide.onclick = async () => {
        const pid = activePlateId();
        const ids = [...printView.selectedIds];
        if (!ids.length || !pid) return;
        await withPlateBusy('Hiding parts…', async () => {
          try {
            const res = await apiPost('/api/plates/parts/visibility', {
              plate_id: pid, part_ids: ids, hidden: true,
            });
            if (res.state) await onStateUpdated(res.state, { silent: true });
          } catch (err) { toast(`Hide failed: ${err.message}`, 2800); }
        });
      };
    }
    if (bulkDel) {
      bulkDel.onclick = async () => {
        const pid = activePlateId();
        const ids = [...printView.selectedIds];
        if (!ids.length || !pid) return;
        await withPlateBusy('Deleting parts…', async () => {
          try {
            const res = await apiPost('/api/plates/parts/delete', {
              plate_id: pid, part_ids: ids,
            });
            selectMode = false;
            printView.selectParts([]);
            if (res.state) await onStateUpdated(res.state, { silent: true });
            showUndoToast(`Deleted ${res.deleted} part(s)`, pid);
          } catch (err) { toast(`Delete failed: ${err.message}`, 2800); }
        });
      };
    }
    if (bulkPack) bulkPack.onclick = () => runConsolidate();
  }

  function renderGearPopover() {
    const pop = $('plates-gear-pop');
    if (!pop) return;
    pop.innerHTML = `
      <div class="pg-head"><strong>Consolidate Settings</strong><button class="pg-x" id="pg-close">×</button></div>
      <div class="pg-row">
        <div><strong>Packer</strong><small>True 2D outline centered</small></div>
        <div class="pg-chips">
          <button class="pg-chip ${packOpts.engine === 'outline_2d' ? 'on' : ''}" data-eng="outline_2d">Tight 2D</button>
          <button class="pg-chip ${packOpts.engine === 'bambu_cli' ? 'on' : ''}" data-eng="bambu_cli">Bambu CLI</button>
        </div>
      </div>
      <div class="pg-row">
        <strong>Spacing</strong>
        <div class="pg-chips">
          ${[2, 4, 6].map((mm) => `<button class="pg-chip ${packOpts.spacing_mm === mm ? 'on' : ''}" data-sp="${mm}">${mm}mm</button>`).join('')}
          <button class="pg-chip ${packOpts.add_brim ? 'on' : ''}" id="pg-brim">+Brim</button>
        </div>
      </div>
      <div class="pg-row">
        <strong>Auto-Rotate</strong>
        <button class="pg-tog ${packOpts.auto_rotate ? 'on' : ''}" id="pg-rot" aria-label="Auto-rotate"></button>
      </div>
      <div class="pg-row">
        <div><strong>Split by Material</strong><small>Keeps ASA/ABS apart from PLA</small></div>
        <button class="pg-tog ${packOpts.split_by_material ? 'on' : ''}" id="pg-mat" aria-label="Split by material"></button>
      </div>
      <div class="pg-row">
        <div><strong>Split by Color</strong><small>Groups solid single-color parts</small></div>
        <button class="pg-tog ${packOpts.split_by_color ? 'on' : ''}" id="pg-col" aria-label="Split by color"></button>
      </div>
    `;
    pop.querySelector('#pg-close').onclick = () => pop.classList.add('hidden');
    pop.querySelectorAll('[data-eng]').forEach((b) => { b.onclick = () => { packOpts.engine = b.dataset.eng; renderGearPopover(); }; });
    pop.querySelectorAll('[data-sp]').forEach((b) => { b.onclick = () => { packOpts.spacing_mm = Number(b.dataset.sp); renderGearPopover(); }; });
    pop.querySelector('#pg-brim').onclick = () => { packOpts.add_brim = !packOpts.add_brim; renderGearPopover(); };
    pop.querySelector('#pg-rot').onclick = () => { packOpts.auto_rotate = !packOpts.auto_rotate; renderGearPopover(); };
    pop.querySelector('#pg-mat').onclick = () => { packOpts.split_by_material = !packOpts.split_by_material; renderGearPopover(); };
    pop.querySelector('#pg-col').onclick = () => { packOpts.split_by_color = !packOpts.split_by_color; renderGearPopover(); };
  }

  // ==================== DIRECT CANVAS CONTROLS (Z-ROTATE, CONTEXT MENU, COMPACT DUPLICATE BAR) ====================

  function inPrintModelView() {
    const st = getState();
    return Boolean(st && st.world === 'print' && st.plate_view === '3d_model');
  }

  function renderSelectionUI() {
    const zHandle = $('z-rot-handle');
    const dupDock = $('dup-dock');
    const scaleDock = $('scale-dock');
    const violBar = $('violation-bar');
    const bulkChip = $('print-bulk-chip');

    if (activeViolation && inPrintModelView()) {
      if (violBar) {
        violBar.classList.remove('hidden');
        $('viol-bar-title').textContent = activeViolation.part_name || 'Part';
        $('viol-bar-sub').textContent = activeViolation.detail || 'Outside build plate';
      }
    } else if (violBar) {
      violBar.classList.add('hidden');
    }

    if (!inPrintModelView()) {
      if (zHandle) zHandle.classList.add('hidden');
      if (dupDock) dupDock.classList.add('hidden');
      if (scaleDock) scaleDock.classList.add('hidden');
      if (bulkChip) bulkChip.classList.add('hidden');
      if (scaleBarOpen) closeScaleDock(false, { revert: true });
      closeContextMenu();
      return;
    }

    const selObjs = getSelectedObjects();
    if (dupBarOpen) {
      if (zHandle) zHandle.classList.add('hidden');
      if (bulkChip) bulkChip.classList.add('hidden');
      if (scaleDock) scaleDock.classList.add('hidden');
      if (dupDock) {
        dupDock.classList.remove('hidden');
        renderDupDock();
      }
      return;
    }
    if (dupDock) dupDock.classList.add('hidden');

    if (scaleBarOpen) {
      if (zHandle) zHandle.classList.add('hidden');
      if (bulkChip) bulkChip.classList.add('hidden');
      if (scaleDock) {
        scaleDock.classList.remove('hidden');
        renderScaleDock();
      }
      return;
    }
    if (scaleDock) scaleDock.classList.add('hidden');

    if (selObjs.length > 1) {
      if (bulkChip) {
        bulkChip.classList.remove('hidden');
        $('pbc-title').textContent = `${selObjs.length} parts selected`;
      }
    } else if (bulkChip) {
      bulkChip.classList.add('hidden');
    }

    updateZHandlePosition();
  }

  function updateZHandlePosition() {
    const zHandle = $('z-rot-handle');
    if (!zHandle) return;
    const pinPopOpen = !$('pin-popover')?.classList.contains('hidden');
    if (!inPrintModelView() || dupBarOpen || scaleBarOpen || pinPopOpen || printView.selectedIds.size === 0 || zRotState) {
      zHandle.classList.add('hidden');
      return;
    }
    const anchor = printView.getSelectedScreenAnchor();
    if (!anchor || !anchor.top.visible) {
      zHandle.classList.add('hidden');
      return;
    }
    zHandle.style.left = `${Math.round(anchor.top.x)}px`;
    zHandle.style.top = `${Math.max(66, Math.round(anchor.top.y - 26))}px`;
    zHandle.classList.remove('hidden');
  }

  // Keep Z-rotate handle synced with camera orbit/zoom smoothly
  function tickZHandle() {
    if (inPrintModelView() && !dupBarOpen && !scaleBarOpen && printView.selectedIds.size > 0 && !zRotState) {
      updateZHandlePosition();
    }
    requestAnimationFrame(tickZHandle);
  }
  requestAnimationFrame(tickZHandle);

  function initZRotateHandle() {
    const handle = $('z-rot-handle');
    const rings = $('z-rot-rings');
    const hud = $('z-rot-hud');
    if (!handle) return;

    handle.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const ids = [...printView.selectedIds];
      if (!ids.length) return;
      const anchor = printView.getSelectedScreenAnchor();
      const cx = anchor?.center.x || (window.innerWidth * 0.5);
      const cy = anchor?.center.y || (window.innerHeight * 0.5);
      const a0 = Math.atan2(e.clientY - cy, e.clientX - cx);
      zRotState = { pointerId: e.pointerId, ids, cx, cy, a0, deg: 0, snap: 45 };
      try { handle.setPointerCapture(e.pointerId); } catch (_) {}
      handle.classList.add('hidden');
      if (rings) {
        rings.style.left = `${Math.round(cx)}px`;
        rings.style.top = `${Math.round(cy)}px`;
        rings.classList.remove('hidden');
      }
      if (hud) {
        hud.textContent = 'Z: 0° · 45° snap';
        hud.classList.remove('hidden');
      }
    });

    handle.addEventListener('pointermove', (e) => {
      if (!zRotState || zRotState.pointerId !== e.pointerId) return;
      const dx = e.clientX - zRotState.cx;
      const dy = e.clientY - zRotState.cy;
      const r = Math.hypot(dx, dy);
      // Outward-precision radial snap: inner < 70px -> 45°, mid 70..130px -> 15°, outer > 130px -> 1°
      const snap = r < 70 ? 45 : (r < 130 ? 15 : 1);
      const rawDeg = -((Math.atan2(dy, dx) - zRotState.a0) * 180 / Math.PI);
      const snapped = Math.round(rawDeg / snap) * snap;
      zRotState.deg = snapped;
      zRotState.snap = snap;
      printView.setLivePartRotation(zRotState.ids, snapped);
      if (hud) hud.textContent = `Z: ${snapped}° · ${snap}° snap`;
      if (rings) {
        rings.dataset.snap = String(snap);
      }
    });

    const endRot = async (e) => {
      if (!zRotState || zRotState.pointerId !== e.pointerId) return;
      const st = zRotState;
      zRotState = null;
      if (rings) rings.classList.add('hidden');
      if (hud) hud.classList.add('hidden');
      if (Math.abs(st.deg) > 0.1) {
        const selObjs = getSelectedObjects(st.ids);
        const transforms = selObjs.length
          ? selObjs.map((o) => ({ part_id: o.part_ids[0], object_id: o.object_id, rot_z_deg: st.deg }))
          : [{ part_id: st.ids[0], rot_z_deg: st.deg }];
        const runRot = async () => {
          const res = await apiPost('/api/plates/transform', {
            plate_id: activePlateId(),
            transforms,
          });
          printView.commitLivePartRotation();
          if (res.state) await onStateUpdated(res.state);
          syncViolations(res.violations);
        };
        try {
          const p = runRot();
          if (onBeforePlateEdit) onBeforePlateEdit(p);
          await p;
        } catch (err) {
          printView.setLivePartRotation(st.ids, 0);
          toast(`Rotate failed: ${err.message}`, 2600);
        }
      } else {
        printView.setLivePartRotation(st.ids, 0);
      }
      renderSelectionUI();
    };
    handle.addEventListener('pointerup', endRot);
    handle.addEventListener('pointercancel', endRot);
  }

  // ==================== LONG-PRESS / ⋯ CONTEXT MENU (OUTSIDE-TAP DISMISS WHILE HOLDING!) ====================

  function openContextMenu(partId, menuX, menuY) {
    const menu = $('part-ctx-menu');
    if (!menu) return;
    const meta = getPrintMeta();
    const ids = printView.selectedIds.size > 0 && printView.selectedIds.has(partId)
      ? [...printView.selectedIds]
      : (partId ? expandObjectIds(partId) : [...printView.selectedIds]);
    if (!ids.length) return;
    printView.selectParts(ids);
    const selObjs = getSelectedObjects(ids);
    const obj0 = selObjs[0];
    const p0 = (meta?.parts || []).find((p) => p.id === ids[0]);
    const title = selObjs.length > 1 ? `${selObjs.length} parts` : (obj0?.name || p0?.name || 'Part');

    menu.innerHTML = `
      <div class="pcm-head"><strong>${escapeHtml(title)}</strong><span>Plate ${getState()?.plate || 1}</span></div>
      <button class="pcm-item" data-act="dup"><span>Duplicate ×N…</span><span class="pcm-hint">›</span></button>
      <button class="pcm-item" data-act="scale"><span>Scale…</span><span class="pcm-hint">⤢</span></button>
      <button class="pcm-item" data-act="move"><span>Move to New Plate</span><span class="pcm-hint">›</span></button>
      <button class="pcm-item" data-act="selall"><span>Select All on Plate</span><span class="pcm-hint">All</span></button>
      <button class="pcm-item" data-act="arrange"><span>Auto-Arrange Plate</span><span class="pcm-hint">⊞</span></button>
      <button class="pcm-item sep" data-act="rot90"><span>Rotate Z +90°</span><span class="pcm-hint">↻</span></button>
      <button class="pcm-item" data-act="pin"><span>Drop Pin Here</span><span class="pcm-hint">📍</span></button>
      <button class="pcm-item sep" data-act="hide"><span>${(obj0?.hidden ?? p0?.hidden) ? 'Show Part' : 'Hide Part'}</span><span class="pcm-hint">👁</span></button>
      <button class="pcm-item danger" data-act="del"><span>Delete Part${selObjs.length > 1 ? 's' : ''}</span><span class="pcm-hint">⌫</span></button>
    `;
    menu.classList.remove('hidden');
    ctxMenuOpen = true;

    menu.querySelectorAll('.pcm-item').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const act = btn.dataset.act;
        closeContextMenu();
        try {
          if (act === 'dup') {
            openDupDock(ids);
          } else if (act === 'scale') {
            openScaleDock(ids);
          } else if (act === 'move') {
            const res = await apiPost('/api/plates/move-parts', {
              plate_id: activePlateId(), part_ids: ids, target_plate_id: 'new',
            });
            if (res.state) onStateUpdated(res.state);
            showUndoToast(`Moved to Plate ${res.target_plate_num}`);
          } else if (act === 'selall') {
            const allIds = (getPrintMeta()?.parts || []).map((p) => p.id);
            printView.selectParts(allIds);
            selectMode = true;
            renderPlatesDrawer();
            renderSelectionUI();
            if (ctx.renderContextChip) ctx.renderContextChip();
          } else if (act === 'arrange') {
            await runConsolidate({ plate_ids: [activePlateId()] });
          } else if (act === 'rot90') {
            const rotTransforms = selObjs.length
              ? selObjs.map((o) => ({ part_id: o.part_ids[0], object_id: o.object_id, rot_z_deg: 90 }))
              : [{ part_id: ids[0], rot_z_deg: 90 }];
            printView.setLivePartRotation(ids, 90);
            const runRot90 = async () => {
              const res = await apiPost('/api/plates/transform', {
                plate_id: activePlateId(),
                transforms: rotTransforms,
              });
              printView.commitLivePartRotation();
              if (res.state) await onStateUpdated(res.state);
              syncViolations(res.violations);
            };
            try {
              const p = runRot90();
              if (onBeforePlateEdit) onBeforePlateEdit(p);
              await p;
            } catch (err) {
              printView.setLivePartRotation(ids, 0);
              throw err;
            }
          } else if (act === 'pin') {
            if (onDropPinFromMenu) onDropPinFromMenu(ids[0], menuX, menuY);
          } else if (act === 'hide') {
            const res = await apiPost('/api/plates/parts/visibility', {
              plate_id: activePlateId(), part_ids: ids, hidden: !p0?.hidden,
            });
            if (res.state) onStateUpdated(res.state);
          } else if (act === 'del') {
            const res = await apiPost('/api/plates/parts/delete', { plate_id: activePlateId(), part_ids: ids });
            printView.selectParts([]);
            if (res.state) onStateUpdated(res.state);
            showUndoToast(`Deleted ${res.deleted} part(s)`);
          }
        } catch (err) {
          toast(err.message, 2800);
        }
      };
    });
  }

  function closeContextMenu() {
    const menu = $('part-ctx-menu');
    if (menu) menu.classList.add('hidden');
    ctxMenuOpen = false;
  }

  // Capture-phase outside tap dismisses context menu AND project dropdown menus!
  document.addEventListener('pointerdown', (e) => {
    if (openProjectMenuId && !e.target.closest('.proj-menu') && !e.target.closest('.proj-menu-btn')) {
      openProjectMenuId = null;
      renderPlatesDrawer();
    }
    if (!ctxMenuOpen) return;
    const menu = $('part-ctx-menu');
    if (menu && !menu.contains(e.target)) {
      closeContextMenu();
    }
  }, true);

  // ==================== COMPACT BOTTOM DUPLICATE ×N BAR (NO SCRIM, LIVE GHOST PREVIEW!) ====================

  async function refreshDupPreview() {
    if (!dupBarOpen || !dupPrevSelected.length) return;
    try {
      const res = await apiPost('/api/plates/duplicate', {
        plate_id: activePlateId(),
        part_ids: dupPrevSelected,
        count: dupCount,
        auto_pack: dupAutoPack,
        dry_run: true,
        ...packOpts,
      });
      printView.setDuplicateGhosts(res.previews || []);
      const metaEl = $('dup-pack-meta');
      if (metaEl) {
        if (dupAutoPack) {
          const pn = res.plates_needed || 1;
          metaEl.textContent = `Auto-pack · ${pn} plate${pn === 1 ? '' : 's'}`;
        } else {
          metaEl.textContent = res.parked_count > 0 ? `Keep layout · ${res.parked_count} parked` : 'Keep layout';
        }
      }
    } catch (_) {
      printView.clearDuplicateGhosts();
    }
  }

  function openDupDock(ids) {
    if (scaleBarOpen) closeScaleDock(true, { revert: true });
    dupPrevSelected = ids && ids.length ? [...ids] : [...printView.selectedIds];
    if (!dupPrevSelected.length) return;
    dupBarOpen = true;
    $('sel-float-chip')?.classList.add('hidden');
    renderSelectionUI();
    refreshDupPreview();
  }

  function closeDupDock(returnToSelection = true) {
    dupBarOpen = false;
    printView.clearDuplicateGhosts();
    $('dup-dock')?.classList.add('hidden');
    if (!returnToSelection) {
      printView.selectParts([]);
    }
    renderSelectionUI();
    if (ctx.renderContextChip) ctx.renderContextChip();
  }

  function renderDupDock() {
    const dock = $('dup-dock');
    if (!dock) return;
    const meta = getPrintMeta();
    const selObjs = getSelectedObjects(dupPrevSelected);
    const obj0 = selObjs[0];
    const p0 = (meta?.parts || []).find((p) => p.id === dupPrevSelected[0]);
    const objCount = Math.max(1, selObjs.length);
    const title = objCount > 1
      ? `Duplicate · ${objCount} parts`
      : `Duplicate · ${obj0?.name || p0?.name || 'Part'}`;
    const totalParts = objCount * dupCount;

    dock.innerHTML = `
      <div class="dup-head">
        <button class="dup-ico-btn" id="dup-back" title="Back to selection" aria-label="Back">‹</button>
        <span class="pl-sw" style="background:${p0?.color_hex || '#3da5ff'}"></span>
        <strong>${escapeHtml(title)}</strong>
        <button class="dup-ico-btn" id="dup-close" title="Close" aria-label="Close">×</button>
      </div>
      <div class="dup-step-row">
        <div class="dup-stepper">
          <button id="dup-dec" aria-label="Decrease">−</button>
          <strong id="dup-count-val">${dupCount}</strong>
          <button id="dup-inc" aria-label="Increase">+</button>
        </div>
        ${[2, 3, 5, 10].map((n) => `<button class="dup-qchip ${dupCount === n ? 'on' : ''}" data-n="${n}">×${n}</button>`).join('')}
      </div>
      <div class="dup-foot">
        <label class="dup-pack-lbl">
          <input type="checkbox" id="dup-autopack" ${dupAutoPack ? 'checked' : ''} />
          <span id="dup-pack-meta">Auto-pack</span>
        </label>
        <button class="dup-cta" id="dup-apply">Duplicate (${totalParts})</button>
      </div>
    `;
    dock.querySelector('#dup-back').onclick = () => closeDupDock(true);
    dock.querySelector('#dup-close').onclick = () => closeDupDock(false);
    dock.querySelector('#dup-dec').onclick = () => { dupCount = Math.max(2, dupCount - 1); renderDupDock(); refreshDupPreview(); };
    dock.querySelector('#dup-inc').onclick = () => { dupCount = Math.min(30, dupCount + 1); renderDupDock(); refreshDupPreview(); };
    dock.querySelectorAll('.dup-qchip').forEach((b) => {
      b.onclick = () => { dupCount = Number(b.dataset.n); renderDupDock(); refreshDupPreview(); };
    });
    dock.querySelector('#dup-autopack').onchange = (e) => {
      dupAutoPack = e.target.checked;
      refreshDupPreview();
    };
    dock.querySelector('#dup-apply').onclick = async () => {
      await withPlateBusy(`Duplicating ×${dupCount}…`, async () => {
        try {
          const res = await apiPost('/api/plates/duplicate', {
            plate_id: activePlateId(),
            part_ids: dupPrevSelected,
            count: dupCount,
            auto_pack: dupAutoPack,
            dry_run: false,
            ...packOpts,
          });
          closeDupDock(false);
          if (res.state) await onStateUpdated(res.state, { silent: true });
          const pk = res.parked_count > 0 ? ` (${res.parked_count} parked off-bed)` : '';
          showUndoToast(`Created ${res.created} copy${res.created === 1 ? '' : ' copies'}${pk}`);
        } catch (err) {
          toast(`Duplicate failed: ${err.message}`, 3000);
        }
      });
    };
  }

  // ==================== COMPACT BOTTOM SCALE DOCK (LIVE 60 FPS 3D PREVIEW!) ====================

  function computeBaseDims(ids) {
    const idSet = new Set(ids || []);
    const parts = getPrintMeta()?.parts || [];
    let bb = null;
    for (const p of parts) {
      if (!idSet.has(p.id)) continue;
      const b = p.bbox;
      if (!b || b.length < 6) continue;
      if (!bb) bb = [...b];
      else {
        bb = [
          Math.min(bb[0], b[0]), Math.min(bb[1], b[1]), Math.min(bb[2], b[2]),
          Math.max(bb[3], b[3]), Math.max(bb[4], b[4]), Math.max(bb[5], b[5]),
        ];
      }
    }
    if (!bb) return null;
    return { w: Math.max(0.1, bb[3] - bb[0]), d: Math.max(0.1, bb[4] - bb[1]), h: Math.max(0.1, bb[5] - bb[2]) };
  }

  function formatDimInput(v) {
    if (!Number.isFinite(v)) return '';
    return v >= 100 ? v.toFixed(1) : v.toFixed(1);
  }

  function isScaleIdentity() {
    return Math.abs(scaleX - 1.0) < 0.0005 && Math.abs(scaleY - 1.0) < 0.0005 && Math.abs(scaleZ - 1.0) < 0.0005;
  }

  function isScaleUniformValues() {
    return Math.abs(scaleX - scaleY) < 0.0005 && Math.abs(scaleX - scaleZ) < 0.0005;
  }

  function updateScaleDockReadout(skipAxis = null) {
    const dock = $('scale-dock');
    if (!dock) return;
    const pctX = Math.round(scaleX * 100);
    const pctY = Math.round(scaleY * 100);
    const pctZ = Math.round(scaleZ * 100);
    scalePct = pctX;

    const pctEl = dock.querySelector('#scale-pct-val');
    if (pctEl) pctEl.textContent = `${scalePct}%`;
    const slider = dock.querySelector('#scale-range');
    if (slider) {
      const clamped = Math.max(25, Math.min(300, scalePct));
      if (Number(slider.value) !== clamped) slider.value = String(clamped);
    }

    if (scaleBaseDims) {
      const axes = [
        ['w', '#scale-dim-w', '#scale-pct-w', scaleBaseDims.w * scaleX, pctX],
        ['d', '#scale-dim-d', '#scale-pct-d', scaleBaseDims.d * scaleY, pctY],
        ['h', '#scale-dim-h', '#scale-pct-h', scaleBaseDims.h * scaleZ, pctZ],
      ];
      for (const [ax, sel, pctSel, mmVal, pVal] of axes) {
        const inp = dock.querySelector(sel);
        if (inp && skipAxis !== ax && document.activeElement !== inp) {
          inp.value = formatDimInput(mmVal);
        }
        const pLbl = dock.querySelector(pctSel);
        if (pLbl) pLbl.textContent = `${pVal}%`;
      }
    }

    const metaEl = dock.querySelector('#scale-dims-meta');
    if (metaEl) {
      if (isScaleUniformValues()) {
        metaEl.textContent = scaleUniform ? 'Uniform lock on' : `${pctX}% uniform`;
      } else {
        metaEl.textContent = `X ${pctX}% · Y ${pctY}% · Z ${pctZ}%`;
      }
    }
    const resetBtn = dock.querySelector('#scale-reset');
    if (resetBtn) resetBtn.classList.toggle('hidden', isScaleIdentity());

    const applyBtn = dock.querySelector('#scale-apply');
    if (applyBtn) {
      const ident = isScaleIdentity();
      applyBtn.disabled = ident;
      applyBtn.textContent = ident
        ? 'Apply Scale'
        : (isScaleUniformValues() ? `Apply ${pctX}%` : 'Apply Scale');
    }
    dock.querySelectorAll('.scale-qchip').forEach((b) => {
      b.classList.toggle('on', isScaleUniformValues() && Number(b.dataset.pct) === scalePct);
    });
  }

  function applyLiveScalePreview(skipAxis = null) {
    printView.setLivePartScale(scaleSelectedIds, scaleX, scaleY, scaleZ);
    updateScaleDockReadout(skipAxis);
  }

  function setScalePctLive(nextPct) {
    const pct = Math.max(5, Math.min(2000, Math.round(Number(nextPct) || 100)));
    const f = pct / 100;
    scaleX = f;
    scaleY = f;
    scaleZ = f;
    applyLiveScalePreview();
  }

  function setScaleDimLive(axis, rawVal) {
    if (!scaleBaseDims) return;
    const mm = Number(rawVal);
    if (!Number.isFinite(mm) || mm <= 0.1) return;
    const base = axis === 'w' ? scaleBaseDims.w : (axis === 'd' ? scaleBaseDims.d : scaleBaseDims.h);
    if (!base || base <= 0) return;
    const f = Math.max(0.05, Math.min(20.0, mm / base));
    if (scaleUniform) {
      scaleX = f;
      scaleY = f;
      scaleZ = f;
    } else if (axis === 'w') {
      scaleX = f;
    } else if (axis === 'd') {
      scaleY = f;
    } else {
      scaleZ = f;
    }
    applyLiveScalePreview(axis);
  }

  function openScaleDock(ids) {
    if (dupBarOpen) closeDupDock(true);
    scaleSelectedIds = ids && ids.length ? [...ids] : [...printView.selectedIds];
    if (!scaleSelectedIds.length) return;
    scalePct = 100;
    scaleX = 1.0;
    scaleY = 1.0;
    scaleZ = 1.0;
    scaleUniform = true;
    scaleBaseDims = computeBaseDims(scaleSelectedIds);
    scaleBarOpen = true;
    $('sel-float-chip')?.classList.add('hidden');
    renderSelectionUI();
  }

  function closeScaleDock(returnToSelection = true, { revert = true } = {}) {
    if (revert && scaleSelectedIds.length) {
      printView.setLivePartScale(scaleSelectedIds, 1.0, 1.0, 1.0);
    }
    scaleBarOpen = false;
    scalePct = 100;
    scaleX = 1.0;
    scaleY = 1.0;
    scaleZ = 1.0;
    scaleUniform = true;
    $('scale-dock')?.classList.add('hidden');
    if (!returnToSelection) {
      printView.selectParts([]);
    }
    renderSelectionUI();
    if (ctx.renderContextChip) ctx.renderContextChip();
  }

  function renderScaleDock() {
    const dock = $('scale-dock');
    if (!dock) return;
    const meta = getPrintMeta();
    const selObjs = getSelectedObjects(scaleSelectedIds);
    const obj0 = selObjs[0];
    const p0 = (meta?.parts || []).find((p) => p.id === scaleSelectedIds[0]);
    const objCount = Math.max(1, selObjs.length);
    const title = objCount > 1
      ? `Scale · ${objCount} parts`
      : `Scale · ${obj0?.name || p0?.name || 'Part'}`;
    const lockSvg = scaleUniform
      ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>'
      : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.6-1.7"/></svg>';
    const wVal = scaleBaseDims ? formatDimInput(scaleBaseDims.w * scaleX) : '';
    const dVal = scaleBaseDims ? formatDimInput(scaleBaseDims.d * scaleY) : '';
    const hVal = scaleBaseDims ? formatDimInput(scaleBaseDims.h * scaleZ) : '';

    dock.innerHTML = `
      <div class="dup-head">
        <button class="dup-ico-btn" id="scale-back" title="Back to selection" aria-label="Back">‹</button>
        <span class="pl-sw" style="background:${p0?.color_hex || '#3da5ff'}"></span>
        <strong>${escapeHtml(title)}</strong>
        <button class="dup-ico-btn" id="scale-close" title="Close" aria-label="Close">×</button>
      </div>
      ${scaleBaseDims ? `
      <div class="scale-dims-row">
        <label class="scale-dim-field">
          <span class="scale-dim-lbl"><span>X · W</span><em id="scale-pct-w">${Math.round(scaleX * 100)}%</em></span>
          <div class="scale-dim-inp-wrap">
            <input type="number" id="scale-dim-w" class="scale-dim-inp" inputmode="decimal" step="0.1" min="0.5" value="${wVal}" aria-label="Width in mm" />
            <span>mm</span>
          </div>
        </label>
        <label class="scale-dim-field">
          <span class="scale-dim-lbl"><span>Y · D</span><em id="scale-pct-d">${Math.round(scaleY * 100)}%</em></span>
          <div class="scale-dim-inp-wrap">
            <input type="number" id="scale-dim-d" class="scale-dim-inp" inputmode="decimal" step="0.1" min="0.5" value="${dVal}" aria-label="Depth in mm" />
            <span>mm</span>
          </div>
        </label>
        <label class="scale-dim-field">
          <span class="scale-dim-lbl"><span>Z · H</span><em id="scale-pct-h">${Math.round(scaleZ * 100)}%</em></span>
          <div class="scale-dim-inp-wrap">
            <input type="number" id="scale-dim-h" class="scale-dim-inp" inputmode="decimal" step="0.1" min="0.5" value="${hVal}" aria-label="Height in mm" />
            <span>mm</span>
          </div>
        </label>
        <button class="scale-lock-btn ${scaleUniform ? 'locked' : 'unlocked'}" id="scale-lock" aria-pressed="${scaleUniform ? 'true' : 'false'}" title="${scaleUniform ? 'Proportional lock ON — tap to unlock independent axes' : 'Axes unlocked — tap to lock proportions'}">
          ${lockSvg}
          <span>${scaleUniform ? 'Lock' : 'Free'}</span>
        </button>
      </div>` : ''}
      ${scaleUniform ? `
      <div class="scale-slider-row">
        <input type="range" id="scale-range" class="scale-slider" min="25" max="300" step="1" value="${Math.max(25, Math.min(300, scalePct))}" aria-label="Scale percentage" />
        <span class="scale-pct-badge" id="scale-pct-val">${scalePct}%</span>
      </div>
      <div class="scale-chips-row">
        ${[50, 75, 100, 125, 150, 200].map((v) => `<button class="dup-qchip scale-qchip ${isScaleUniformValues() && scalePct === v ? 'on' : ''}" data-pct="${v}">${v}%</button>`).join('')}
      </div>` : ''}
      <div class="dup-foot">
        <div class="scale-foot-left">
          <span class="scale-dims-meta" id="scale-dims-meta"></span>
          <button class="scale-reset-btn ${isScaleIdentity() ? 'hidden' : ''}" id="scale-reset" type="button">Reset</button>
        </div>
        <button class="dup-cta" id="scale-apply" ${isScaleIdentity() ? 'disabled' : ''}>Apply Scale</button>
      </div>
    `;
    updateScaleDockReadout();

    dock.querySelector('#scale-back').onclick = () => closeScaleDock(true, { revert: true });
    dock.querySelector('#scale-close').onclick = () => closeScaleDock(false, { revert: true });
    dock.querySelector('#scale-reset').onclick = () => setScalePctLive(100);
    const lockBtn = dock.querySelector('#scale-lock');
    if (lockBtn) {
      lockBtn.onclick = () => {
        scaleUniform = !scaleUniform;
        if (scaleUniform && !isScaleUniformValues()) {
          scaleY = scaleX;
          scaleZ = scaleX;
          printView.setLivePartScale(scaleSelectedIds, scaleX, scaleY, scaleZ);
        }
        renderScaleDock();
      };
    }
    const bindDimInput = (sel, axis) => {
      const inp = dock.querySelector(sel);
      if (!inp) return;
      inp.addEventListener('focus', () => { try { inp.select(); } catch (_) {} });
      inp.addEventListener('input', () => setScaleDimLive(axis, inp.value));
      inp.addEventListener('blur', () => {
        if (!scaleBaseDims) return;
        const f = axis === 'w' ? scaleX : (axis === 'd' ? scaleY : scaleZ);
        const base = axis === 'w' ? scaleBaseDims.w : (axis === 'd' ? scaleBaseDims.d : scaleBaseDims.h);
        inp.value = formatDimInput(base * f);
      });
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          inp.blur();
        }
      });
    };
    bindDimInput('#scale-dim-w', 'w');
    bindDimInput('#scale-dim-d', 'd');
    bindDimInput('#scale-dim-h', 'h');

    const rangeEl = dock.querySelector('#scale-range');
    if (rangeEl) rangeEl.oninput = (e) => setScalePctLive(e.target.value);
    dock.querySelectorAll('.scale-qchip').forEach((b) => {
      b.onclick = () => setScalePctLive(Number(b.dataset.pct));
    });
    dock.querySelector('#scale-apply').onclick = async () => {
      if (isScaleIdentity()) return;
      const sx = Number(scaleX.toFixed(5));
      const sy = Number(scaleY.toFixed(5));
      const sz = Number(scaleZ.toFixed(5));
      const uniform = isScaleUniformValues();
      const targetIds = [...scaleSelectedIds];
      const objs = getSelectedObjects(targetIds);
      const scalePatch = uniform
        ? { scale: sx }
        : { scale_x: sx, scale_y: sy, scale_z: sz };
      const transforms = objs.length
        ? objs.map((o) => ({ part_id: o.part_ids[0], object_id: o.object_id, ...scalePatch }))
        : [{ part_id: targetIds[0], ...scalePatch }];
      const toastMsg = uniform
        ? `Scaled to ${Math.round(sx * 100)}%`
        : (scaleBaseDims
          ? `Scaled to ${formatDimInput(scaleBaseDims.w * sx)} × ${formatDimInput(scaleBaseDims.d * sy)} × ${formatDimInput(scaleBaseDims.h * sz)} mm`
          : `Scaled (${Math.round(sx * 100)}% / ${Math.round(sy * 100)}% / ${Math.round(sz * 100)}%)`);
      const applyBtn = dock.querySelector('#scale-apply');
      if (applyBtn) applyBtn.disabled = true;
      const runScale = async () => {
        const res = await apiPost('/api/plates/transform', {
          plate_id: activePlateId(),
          transforms,
        });
        printView.commitLivePartScale();
        closeScaleDock(true, { revert: false });
        if (res.state) await onStateUpdated(res.state);
        syncViolations(res.violations);
        toast(toastMsg, 2000);
      };
      try {
        const p = runScale();
        if (onBeforePlateEdit) onBeforePlateEdit(p);
        await p;
      } catch (err) {
        printView.setLivePartScale(targetIds, 1.0, 1.0, 1.0);
        if (applyBtn) applyBtn.disabled = false;
        toast(`Scale failed: ${err.message}`, 2800);
      }
    };
  }

  function initBulkChipAndViolationBar() {
    $('pbc-dup')?.addEventListener('click', () => openDupDock([...printView.selectedIds]));
    $('pbc-plate')?.addEventListener('click', async () => {
      const ids = [...printView.selectedIds];
      if (!ids.length) return;
      try {
        const res = await apiPost('/api/plates/move-parts', {
          plate_id: activePlateId(), part_ids: ids, target_plate_id: 'new',
        });
        if (res.state) await onStateUpdated(res.state);
        showUndoToast(`Moved ${ids.length} parts to Plate ${res.target_plate_num}`);
      } catch (err) { toast(`Move failed: ${err.message}`, 2800); }
    });
    $('pbc-pack')?.addEventListener('click', () => runConsolidate({ plate_ids: [activePlateId()] }));
    $('pbc-more')?.addEventListener('click', () => {
      const first = [...printView.selectedIds][0];
      if (first) openContextMenu(first, 0, 0);
    });
    $('pbc-all')?.addEventListener('click', () => {
      const allIds = (getPrintMeta()?.parts || []).map((p) => p.id);
      printView.selectParts(allIds);
      renderSelectionUI();
    });
    $('pbc-clear')?.addEventListener('click', () => {
      printView.selectParts([]);
      checkedPartIds.clear();
      renderPlatesDrawer();
      renderSelectionUI();
      if (ctx.renderContextChip) ctx.renderContextChip();
    });

    let autofixAbort = null;
    const setAutofixBusy = (busy) => {
      $('btn-viol-autofix')?.classList.toggle('hidden', busy);
      $('btn-viol-fixslice')?.classList.toggle('hidden', busy);
      $('viol-bar-status')?.classList.toggle('hidden', !busy);
    };
    const runAutofix = async ({ thenSlice = false } = {}) => {
      if (!activeViolation || autofixAbort) return;
      const pid = activePlateId();
      const targetPartIds = activeViolation.part_id ? [activeViolation.part_id] : undefined;
      const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
      autofixAbort = ac;
      setAutofixBusy(true);
      const work = async () => {
        const r = await fetch('/api/plates/autofix', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ plate_id: pid, part_ids: targetPartIds }),
          signal: ac?.signal,
        });
        const res = await r.json().catch(() => ({}));
        if (!r.ok || res.ok === false) throw new Error(res.error || `HTTP ${r.status}`);
        if (ac?.signal?.aborted) return null;
        if (res.moved_objects?.length) {
          printView.applyServerMovedObjects(res.moved_objects);
        }
        clearViolation();
        if (res.state) await onStateUpdated(res.state);
        syncViolations(res.violations);
        return res;
      };
      try {
        const p = work();
        if (onBeforePlateEdit) onBeforePlateEdit(p);
        const res = await p;
        if (!res || ac?.signal?.aborted) return;
        if (thenSlice) {
          if (onSwitchToSlicedAfterFix) onSwitchToSlicedAfterFix();
          else if (onRequestSlice) onRequestSlice();
        } else {
          toast(`Auto-fixed ${res.fixed || 1} part`, 1800);
        }
      } catch (err) {
        if (err?.name === 'AbortError' || ac?.signal?.aborted) return;
        toast(`${thenSlice ? 'Fix & Slice' : 'Auto-Fix'} failed: ${err.message}`, 3000);
      } finally {
        if (autofixAbort === ac) autofixAbort = null;
        setAutofixBusy(false);
      }
    };
    $('btn-viol-autofix')?.addEventListener('click', () => runAutofix({ thenSlice: false }));
    $('btn-viol-fixslice')?.addEventListener('click', () => runAutofix({ thenSlice: true }));
    $('btn-viol-close')?.addEventListener('click', () => {
      if (autofixAbort) {
        try { autofixAbort.abort(); } catch (_) {}
        autofixAbort = null;
        setAutofixBusy(false);
      }
      clearViolation();
    });
  }

  function showViolationOn3D(viol) {
    activeViolation = viol;
    if (viol && viol.clip_bbox) {
      printView.highlightViolation(viol.part_id, viol.clip_bbox, viol.kind);
    }
    renderSelectionUI();
    if (ctx.renderContextChip) ctx.renderContextChip();
  }

  function clearViolation() {
    activeViolation = null;
    printView.clearViolationHighlight();
    renderSelectionUI();
    if (ctx.renderContextChip) ctx.renderContextChip();
  }

  function syncViolations(violations) {
    const blocking = (Array.isArray(violations) ? violations : []).filter((v) => v && v.blocking !== false);
    if (blocking.length > 0) {
      showViolationOn3D(blocking[0]);
    } else if (activeViolation) {
      clearViolation();
    }
  }

  initPlatesToolbar();
  initZRotateHandle();
  initBulkChipAndViolationBar();

  return {
    renderPlatesDrawer,
    renderSelectionUI,
    openContextMenu,
    closeContextMenu,
    openDupDock,
    closeDupDock,
    isDupDockOpen: () => dupBarOpen,
    openScaleDock,
    closeScaleDock,
    isScaleDockOpen: () => scaleBarOpen,
    hasActiveViolation: () => Boolean(activeViolation),
    expandObjectIds,
    getSelectedObjects,
    runConsolidate,
    showViolationOn3D,
    clearViolation,
    syncViolations,
    doPlateUndo,
    doPlateRedo,
    isUndoRedoBusy: () => undoRedoBusy,
    handleHoldTapMultiSelect(partId) {
      closeContextMenu();
      const groupIds = expandObjectIds(partId);
      const next = new Set(printView.selectedIds);
      const anySelected = groupIds.some((id) => next.has(id));
      if (anySelected) groupIds.forEach((id) => next.delete(id));
      else groupIds.forEach((id) => next.add(id));
      printView.selectParts([...next]);
      if (getSelectedObjects([...next]).length > 1) selectMode = true;
      renderPlatesDrawer();
      renderSelectionUI();
      if (ctx.renderContextChip) ctx.renderContextChip();
    },
    async handlePartTransformCommit(transforms, rollbackFn) {
      const pid = activePlateId();
      const runTransform = async () => {
        let res;
        try {
          res = await apiPost('/api/plates/transform', {
            plate_id: pid,
            transforms,
          });
        } catch (err) {
          if (typeof rollbackFn === 'function') rollbackFn();
          toast(`Move failed: ${err.message}`, 2800);
          return;
        }
        if (res.state) {
          try {
            await onStateUpdated(res.state);
          } catch (err) {
            toast(`Saved move; refresh failed: ${err.message}`, 2800);
          }
        }
        syncViolations(res.violations);
      };
      const p = runTransform();
      if (onBeforePlateEdit) onBeforePlateEdit(p);
      return p;
    },
    selectPlateById(pid) {
      onCloseDrawer?.();
      requestPlateSwitch(pid, { expand: false, showUi: true });
    },
    setPendingPlateId(pid) {
      if (!pid || pendingPlateId === pid) return;
      pendingPlateId = pid;
      renderPlatesDrawer();
    },
    clearPendingPlateId(pid = null) {
      if (!pendingPlateId) return;
      if (pid && pendingPlateId !== pid) return;
      pendingPlateId = null;
      renderPlatesDrawer();
    },
    getDesiredPlateId() {
      return desiredPlateId || null;
    },
  };
}

function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
