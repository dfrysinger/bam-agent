// BamStudio Phase 1 — Direct-Action Left Plates Drawer & Direct Canvas Part Controls

export function createPlatesUI(ctx) {
  const {
    $, getState, getPrintMeta, printView, toast, openFilePicker,
    onStateUpdated, onRequestSlice, onDropPinFromMenu,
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
  let checkedPartIds = new Set();
  let checkedPlateId = null;
  let dupBarOpen = false;
  let dupCount = 3;
  let dupAutoPack = true;
  let dupPrevSelected = [];
  let ctxMenuOpen = false;
  let activeViolation = null;
  let dragPayload = null;
  let zRotState = null;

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

  async function doPlateUndo() {
    try {
      const res = await apiPost('/api/plates/undo', { plate_id: activePlateId() });
      if (res.state) await onStateUpdated(res.state);
      toast('Undone', 1500);
    } catch (e) {
      toast(`Undo failed: ${e.message}`, 2400);
    }
  }

  async function doPlateRedo() {
    try {
      const res = await apiPost('/api/plates/redo', { plate_id: activePlateId() });
      if (res.state) await onStateUpdated(res.state);
      toast('Redone', 1500);
    } catch (e) {
      toast(`Redo failed: ${e.message}`, 2400);
    }
  }

  function activePlateId() {
    return getState()?.active_plate_id || null;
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
    btn.onclick = async () => {
      t.classList.add('hidden');
      try {
        const res = await apiPost('/api/plates/undo', { plate_id: pinnedPlateId });
        if (res.state) await onStateUpdated(res.state);
        toast('Undone', 1500);
      } catch (e) {
        toast(`Undo failed: ${e.message}`, 2600);
      }
    };
    t.appendChild(sp);
    t.appendChild(btn);
    t.classList.remove('hidden');
    clearTimeout(t._timer);
    t._timer = setTimeout(() => t.classList.add('hidden'), 5200);
  }

  // ==================== DIRECT-ACTION LEFT PLATES DRAWER ====================

  function renderPlatesDrawer() {
    const st = getState();
    const list = $('plate-list');
    const badge = $('plate-list-badge');
    const bulkEl = $('plates-bulk-bar');
    if (!list || !st) return;

    const plates = st.plates || [];
    if (badge) badge.textContent = String(plates.length);
    if (checkedPlateId !== st.active_plate_id) {
      checkedPartIds.clear();
      checkedPlateId = st.active_plate_id || null;
    }
    const meta = getPrintMeta();
    const activeParts = (meta?.parts || []);
    const validPartIds = new Set(activeParts.map((p) => p.id));
    for (const cid of [...checkedPartIds]) {
      if (!validPartIds.has(cid)) checkedPartIds.delete(cid);
    }

    list.innerHTML = '';
    plates.forEach((pl, idx) => {
      const isAct = pl.id === st.active_plate_id;
      const isExp = expandedPlateIds.has(pl.id);
      const displayName = `Plate ${pl.plate_num || (idx + 1)}`;
      const subName = pl.name && !/^plate\s+\d+$/i.test(pl.name) ? ` · ${pl.name}` : '';
      const partCount = isAct ? activeParts.length : (pl.object_count ?? '?');

      const card = document.createElement('div');
      card.className = 'pl-card' + (isAct ? ' active' : '');
      card.dataset.plateId = pl.id;
      card.draggable = true;

      card.addEventListener('dragstart', (e) => {
        dragPayload = { type: 'plate', plateId: pl.id };
        card.classList.add('dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', `plate:${pl.id}`);
        }
      });
      card.addEventListener('dragend', () => {
        card.classList.remove('dragging');
        list.querySelectorAll('.drop-target').forEach((el) => el.classList.remove('drop-target'));
        dragPayload = null;
      });
      card.addEventListener('dragover', (e) => {
        if (!dragPayload) return;
        if (dragPayload.type === 'plate' && dragPayload.plateId === pl.id) return;
        if (dragPayload.type === 'part' && dragPayload.sourcePlateId === pl.id) return;
        e.preventDefault();
        card.classList.add('drop-target');
      });
      card.addEventListener('dragleave', () => card.classList.remove('drop-target'));
      card.addEventListener('drop', async (e) => {
        e.preventDefault();
        card.classList.remove('drop-target');
        const payload = dragPayload;
        dragPayload = null;
        if (!payload) return;
        try {
          const allPlates = getState()?.plates || [];
          const srcPlObj = allPlates.find((x) => x.id === (payload.type === 'plate' ? payload.plateId : payload.sourcePlateId));
          if (srcPlObj && srcPlObj.file && pl.file && srcPlObj.file !== pl.file) {
            toast('Drag between plates in the same .3mf file', 2800);
            return;
          }
          if (payload.type === 'plate' && payload.plateId !== pl.id) {
            const res = await apiPost('/api/plates/merge', {
              plate_id: payload.plateId,
              source_plate_id: payload.plateId,
              target_plate_id: pl.id,
              ...packOpts,
            });
            if (res.state) await onStateUpdated(res.state);
            showUndoToast(`Consolidated onto ${displayName}`);
          } else if (payload.type === 'part' && payload.sourcePlateId !== pl.id) {
            const res = await apiPost('/api/plates/move-parts', {
              plate_id: payload.sourcePlateId,
              part_ids: payload.partIds,
              target_plate_id: pl.id,
            });
            if (res.state) await onStateUpdated(res.state);
            showUndoToast(`Moved ${payload.partIds.length} part(s) to ${displayName}`);
          }
        } catch (err) {
          toast(`Plate action failed: ${err.message}`, 3000);
        }
      });

      const main = document.createElement('div');
      main.className = 'pl-card-main';
      main.innerHTML = `
        <span class="pl-grip" title="Drag onto another plate to consolidate">⋮⋮</span>
        <div class="pl-thumb-box">
          ${pl.has_thumb ? `<img src="/api/plates/${encodeURIComponent(pl.id)}/thumb?v=${st.version}" alt="" />` : '<span class="pl-thumb-ph">◫</span>'}
        </div>
        <div class="pl-info">
          <div class="pl-title">${escapeHtml(displayName + subName)}</div>
          <div class="pl-meta">
            <span class="pl-dot ${pl.has_gcode ? 'ok' : 'warn'}"></span>
            <span>${partCount} part${partCount === 1 ? '' : 's'}${pl.weight_g ? ` · ${pl.weight_g}g` : ''}</span>
          </div>
        </div>
        <button class="pl-sq-btn pl-del-btn" title="Delete ${displayName}" aria-label="Delete plate">⌫</button>
        <button class="pl-sq-btn pl-exp-btn" title="Show parts" aria-label="Expand parts">${isExp ? '▴' : '▾'}</button>
      `;

      main.querySelector('.pl-info').onclick = async () => {
        if (!isAct) {
          try {
            const r = await apiPost('/api/plates/select', { plate_id: pl.id });
            if (r.state) await onStateUpdated(r.state);
          } catch (err) {
            toast(`Switch plate failed: ${err.message}`, 2600);
          }
        }
      };
      main.querySelector('.pl-thumb-box').onclick = main.querySelector('.pl-info').onclick;
      main.querySelector('.pl-exp-btn').onclick = async (e) => {
        e.stopPropagation();
        if (!isAct) {
          try {
            const r = await apiPost('/api/plates/select', { plate_id: pl.id });
            if (r.state) await onStateUpdated(r.state);
          } catch (err) {
            toast(`Switch plate failed: ${err.message}`, 2600);
            return;
          }
        }
        if (expandedPlateIds.has(pl.id)) expandedPlateIds.delete(pl.id);
        else expandedPlateIds.add(pl.id);
        renderPlatesDrawer();
      };
      main.querySelector('.pl-del-btn').onclick = async (e) => {
        e.stopPropagation();
        try {
          const d = await apiDelete(`/api/plates/${encodeURIComponent(pl.id)}`);
          if (d.state) await onStateUpdated(d.state);
          toast(`Removed ${displayName}`, 1800);
        } catch (err) {
          toast(`Delete failed: ${err.message}`, 2600);
        }
      };
      card.appendChild(main);

      // Expandable Parts List for active plate
      if (isExp && isAct) {
        const plist = document.createElement('div');
        plist.className = 'pl-parts-list';

        const bar = document.createElement('div');
        bar.className = 'pl-parts-bar';
        const allChecked = activeParts.length > 0 && activeParts.every((p) => checkedPartIds.has(p.id));
        bar.innerHTML = `<span>${activeParts.length} part${activeParts.length === 1 ? '' : 's'}</span>`;
        const selAllBtn = document.createElement('button');
        selAllBtn.className = 'pl-link-pill';
        selAllBtn.textContent = allChecked ? 'Clear All' : 'Select All';
        selAllBtn.onclick = () => {
          if (allChecked) {
            activeParts.forEach((p) => checkedPartIds.delete(p.id));
            printView.selectParts([]);
          } else {
            activeParts.forEach((p) => checkedPartIds.add(p.id));
            printView.selectParts(activeParts.map((p) => p.id));
          }
          renderPlatesDrawer();
          renderSelectionUI();
          if (ctx.renderContextChip) ctx.renderContextChip();
        };
        bar.appendChild(selAllBtn);
        plist.appendChild(bar);

        for (const p of activeParts) {
          const isChk = checkedPartIds.has(p.id) || printView.selectedIds.has(p.id);
          const row = document.createElement('div');
          row.className = 'pl-part-row' + (isChk ? ' checked' : '') + (p.hidden ? ' is-hidden' : '');
          row.draggable = true;
          row.addEventListener('dragstart', (e) => {
            e.stopPropagation();
            const dragIds = checkedPartIds.has(p.id) && checkedPartIds.size > 0 ? [...checkedPartIds] : [p.id];
            dragPayload = { type: 'part', sourcePlateId: pl.id, partIds: dragIds };
            if (e.dataTransfer) {
              e.dataTransfer.effectAllowed = 'move';
              e.dataTransfer.setData('text/plain', `part:${p.id}`);
            }
          });

          row.innerHTML = `
            <span class="pl-chk ${isChk ? 'on' : ''}">${isChk ? '✓' : ''}</span>
            <span class="pl-sw" style="background:${p.color_hex || '#60708a'}"></span>
            <span class="pl-part-nm">${escapeHtml(p.name)}${p.hidden ? ' (hidden)' : ''}${p.parked ? ' (parked)' : ''}</span>
            <button class="pl-sq-sm pl-part-hide" title="${p.hidden ? 'Show part' : 'Hide part'}">👁</button>
            <button class="pl-sq-sm danger pl-part-del" title="Delete part">⌫</button>
            <span class="pl-grip">⋮⋮</span>
          `;
          row.querySelector('.pl-chk').onclick = (e) => {
            e.stopPropagation();
            if (checkedPartIds.has(p.id)) checkedPartIds.delete(p.id);
            else checkedPartIds.add(p.id);
            printView.selectParts([...checkedPartIds]);
            renderPlatesDrawer();
            renderSelectionUI();
            if (ctx.renderContextChip) ctx.renderContextChip();
          };
          row.querySelector('.pl-part-nm').onclick = () => {
            printView.selectParts([p.id]);
            printView.frameSelection(true);
            renderPlatesDrawer();
            renderSelectionUI();
            if (ctx.renderContextChip) ctx.renderContextChip();
          };
          row.querySelector('.pl-part-hide').onclick = async (e) => {
            e.stopPropagation();
            try {
              const res = await apiPost('/api/plates/parts/visibility', {
                plate_id: pl.id, part_ids: [p.id], hidden: !p.hidden,
              });
              if (res.state) onStateUpdated(res.state);
            } catch (err) {
              toast(err.message, 2500);
            }
          };
          row.querySelector('.pl-part-del').onclick = async (e) => {
            e.stopPropagation();
            try {
              const res = await apiPost('/api/plates/parts/delete', { plate_id: pl.id, part_ids: [p.id] });
              checkedPartIds.delete(p.id);
              if (res.state) onStateUpdated(res.state);
              showUndoToast(`Deleted ${p.name}`);
            } catch (err) {
              toast(err.message, 2500);
            }
          };
          plist.appendChild(row);
        }
        card.appendChild(plist);
      }

      list.appendChild(card);
    });

    // Bottom Bulk Bar when >=1 part is checked in Left Plates Drawer
    if (bulkEl) {
      const selCount = checkedPartIds.size;
      bulkEl.classList.toggle('hidden', selCount === 0);
      if (selCount > 0) {
        const lbl = bulkEl.querySelector('#plates-bulk-count');
        if (lbl) lbl.textContent = `${selCount} part${selCount === 1 ? '' : 's'} selected`;
      }
    }
  }

  async function runConsolidate(overrideOpts = {}) {
    try {
      const body = {
        ...packOpts,
        ...overrideOpts,
      };
      if (overrideOpts.part_ids === undefined && checkedPartIds.size > 0) {
        body.part_ids = [...checkedPartIds];
      }
      if (!body.part_ids) delete body.part_ids;
      const res = await apiPost('/api/plates/consolidate', body);
      checkedPartIds.clear();
      if (res.state) await onStateUpdated(res.state);
      const util = res.utilization_pct ? ` (${res.utilization_pct}%)` : '';
      showUndoToast(`✓ Consolidated ${res.plates_before} → ${res.plates_after} plate${res.plates_after === 1 ? '' : 's'}${util}`);
      return res;
    } catch (e) {
      toast(`Consolidate failed: ${e.message}`, 3200);
      return null;
    }
  }

  function initPlatesToolbar() {
    const btnCons = $('btn-plates-consolidate');
    const btnGear = $('btn-plates-gear');
    const gearPop = $('plates-gear-pop');
    const btnNew = $('btn-new-plate');

    if (btnCons) btnCons.onclick = () => runConsolidate({ part_ids: null });
    if (btnNew) {
      btnNew.onclick = async () => {
        try {
          const res = await apiPost('/api/plates/create', {});
          if (res.state) onStateUpdated(res.state);
          toast(`Created Plate ${res.plate_num}`, 1600);
        } catch (e) {
          toast(e.message, 2500);
        }
      };
    }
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

    // Bulk bar actions
    const bulkPlate = $('btn-bulk-to-plate');
    const bulkHide = $('btn-bulk-hide');
    const bulkDel = $('btn-bulk-del');
    const bulkPack = $('btn-bulk-pack');
    const bulkClear = $('btn-bulk-clear');
    if (bulkClear) bulkClear.onclick = () => { checkedPartIds.clear(); printView.selectParts([]); renderPlatesDrawer(); renderSelectionUI(); };
    if (bulkPlate) {
      bulkPlate.onclick = async () => {
        if (!checkedPartIds.size || !checkedPlateId || checkedPlateId !== activePlateId()) return;
        try {
          const res = await apiPost('/api/plates/move-parts', {
            plate_id: checkedPlateId, part_ids: [...checkedPartIds], target_plate_id: 'new',
          });
          checkedPartIds.clear();
          if (res.state) await onStateUpdated(res.state);
          showUndoToast(`Moved to Plate ${res.target_plate_num}`, checkedPlateId);
        } catch (err) { toast(`Move failed: ${err.message}`, 2800); }
      };
    }
    if (bulkHide) {
      bulkHide.onclick = async () => {
        if (!checkedPartIds.size || !checkedPlateId || checkedPlateId !== activePlateId()) return;
        try {
          const res = await apiPost('/api/plates/parts/visibility', {
            plate_id: checkedPlateId, part_ids: [...checkedPartIds], hidden: true,
          });
          if (res.state) await onStateUpdated(res.state);
        } catch (err) { toast(`Hide failed: ${err.message}`, 2800); }
      };
    }
    if (bulkDel) {
      bulkDel.onclick = async () => {
        if (!checkedPartIds.size || !checkedPlateId || checkedPlateId !== activePlateId()) return;
        try {
          const res = await apiPost('/api/plates/parts/delete', {
            plate_id: checkedPlateId, part_ids: [...checkedPartIds],
          });
          checkedPartIds.clear();
          if (res.state) await onStateUpdated(res.state);
          showUndoToast(`Deleted ${res.deleted} part(s)`, checkedPlateId);
        } catch (err) { toast(`Delete failed: ${err.message}`, 2800); }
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
    const violBar = $('violation-bar');
    const bulkChip = $('print-bulk-chip');

    if (activeViolation) {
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
      if (bulkChip) bulkChip.classList.add('hidden');
      closeContextMenu();
      return;
    }

    const ids = [...printView.selectedIds];
    if (dupBarOpen) {
      if (zHandle) zHandle.classList.add('hidden');
      if (bulkChip) bulkChip.classList.add('hidden');
      if (dupDock) {
        dupDock.classList.remove('hidden');
        renderDupDock();
      }
      return;
    }
    if (dupDock) dupDock.classList.add('hidden');

    if (ids.length > 1) {
      if (bulkChip) {
        bulkChip.classList.remove('hidden');
        $('pbc-title').textContent = `${ids.length} parts selected`;
      }
    } else if (bulkChip) {
      bulkChip.classList.add('hidden');
    }

    updateZHandlePosition();
  }

  function updateZHandlePosition() {
    const zHandle = $('z-rot-handle');
    if (!zHandle) return;
    if (!inPrintModelView() || dupBarOpen || printView.selectedIds.size === 0 || zRotState) {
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
    if (inPrintModelView() && !dupBarOpen && printView.selectedIds.size > 0 && !zRotState) {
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
        try {
          const res = await apiPost('/api/plates/transform', {
            plate_id: activePlateId(),
            transforms: st.ids.map((pid) => ({ part_id: pid, rot_z_deg: st.deg })),
          });
          if (res.state) await onStateUpdated(res.state);
          showUndoToast(`Rotated ${st.deg}°`);
        } catch (err) {
          printView.setLivePartRotation(st.ids, 0);
          toast(`Rotate failed: ${err.message}`, 2600);
        }
      }
      renderSelectionUI();
    };
    handle.addEventListener('pointerup', endRot);
    handle.addEventListener('pointercancel', endRot);
  }

  // ==================== LONG-PRESS / ⋯ CONTEXT MENU (OUTSIDE-TAP DISMISS WHILE HOLDING!) ====================

  function openContextMenu(partId, _x, _y) {
    const menu = $('part-ctx-menu');
    if (!menu) return;
    const meta = getPrintMeta();
    const ids = printView.selectedIds.size > 0 && printView.selectedIds.has(partId)
      ? [...printView.selectedIds]
      : (partId ? [partId] : [...printView.selectedIds]);
    if (!ids.length) return;
    printView.selectParts(ids);
    const p0 = (meta?.parts || []).find((p) => p.id === ids[0]);
    const title = ids.length > 1 ? `${ids.length} parts` : (p0?.name || 'Part');

    menu.innerHTML = `
      <div class="pcm-head"><strong>${escapeHtml(title)}</strong><span>Plate ${getState()?.plate || 1}</span></div>
      <button class="pcm-item" data-act="dup"><span>Duplicate ×N…</span><span class="pcm-hint">›</span></button>
      <button class="pcm-item" data-act="move"><span>Move to New Plate</span><span class="pcm-hint">›</span></button>
      <button class="pcm-item" data-act="selall"><span>Select All on Plate</span><span class="pcm-hint">All</span></button>
      <button class="pcm-item" data-act="arrange"><span>Auto-Arrange Plate</span><span class="pcm-hint">⊞</span></button>
      <button class="pcm-item sep" data-act="rot90"><span>Rotate Z +90°</span><span class="pcm-hint">↻</span></button>
      <button class="pcm-item" data-act="pin"><span>Drop Pin Here</span><span class="pcm-hint">📍</span></button>
      <button class="pcm-item sep" data-act="hide"><span>${p0?.hidden ? 'Show Part' : 'Hide Part'}</span><span class="pcm-hint">👁</span></button>
      <button class="pcm-item danger" data-act="del"><span>Delete Part${ids.length > 1 ? 's' : ''}</span><span class="pcm-hint">⌫</span></button>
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
          } else if (act === 'move') {
            const res = await apiPost('/api/plates/move-parts', {
              plate_id: activePlateId(), part_ids: ids, target_plate_id: 'new',
            });
            if (res.state) onStateUpdated(res.state);
            showUndoToast(`Moved to Plate ${res.target_plate_num}`);
          } else if (act === 'selall') {
            const allIds = (getPrintMeta()?.parts || []).map((p) => p.id);
            printView.selectParts(allIds);
            checkedPartIds = new Set(allIds);
            renderPlatesDrawer();
            renderSelectionUI();
            if (ctx.renderContextChip) ctx.renderContextChip();
          } else if (act === 'arrange') {
            await runConsolidate({ plate_ids: [activePlateId()] });
          } else if (act === 'rot90') {
            const res = await apiPost('/api/plates/transform', {
              plate_id: activePlateId(),
              transforms: ids.map((pid) => ({ part_id: pid, rot_z_deg: 90 })),
            });
            if (res.state) onStateUpdated(res.state);
          } else if (act === 'pin') {
            if (onDropPinFromMenu) onDropPinFromMenu(ids[0]);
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

  // Capture-phase outside tap dismisses context menu immediately EVEN WHILE finger 1 stays held!
  document.addEventListener('pointerdown', (e) => {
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
    const p0 = (meta?.parts || []).find((p) => p.id === dupPrevSelected[0]);
    const title = dupPrevSelected.length > 1
      ? `Duplicate · ${dupPrevSelected.length} parts`
      : `Duplicate · ${p0?.name || 'Part'}`;
    const totalParts = dupPrevSelected.length * dupCount;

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
        if (res.state) onStateUpdated(res.state);
        const pk = res.parked_count > 0 ? ` (${res.parked_count} parked off-bed)` : '';
        showUndoToast(`Created ${res.created} copy${res.created === 1 ? '' : ' copies'}${pk}`);
      } catch (err) {
        toast(`Duplicate failed: ${err.message}`, 3000);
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

    $('btn-viol-autofix')?.addEventListener('click', async () => {
      if (!activeViolation) return;
      try {
        const res = await apiPost('/api/plates/autofix', {
          plate_id: activePlateId(),
          part_ids: activeViolation.part_id ? [activeViolation.part_id] : undefined,
        });
        clearViolation();
        if (res.state) await onStateUpdated(res.state);
        showUndoToast(`Auto-fixed ${res.fixed || 1} part`);
      } catch (err) { toast(`Auto-Fix failed: ${err.message}`, 3000); }
    });
    $('btn-viol-fixslice')?.addEventListener('click', async () => {
      if (!activeViolation) return;
      try {
        const res = await apiPost('/api/plates/autofix', {
          plate_id: activePlateId(),
          part_ids: activeViolation.part_id ? [activeViolation.part_id] : undefined,
        });
        clearViolation();
        if (res.state) await onStateUpdated(res.state);
        if (onRequestSlice) onRequestSlice();
      } catch (err) { toast(`Fix & Slice failed: ${err.message}`, 3000); }
    });
    $('btn-viol-close')?.addEventListener('click', () => clearViolation());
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
    hasActiveViolation: () => Boolean(activeViolation),
    runConsolidate,
    showViolationOn3D,
    clearViolation,
    doPlateUndo,
    doPlateRedo,
    handleHoldTapMultiSelect(partId) {
      closeContextMenu();
      const next = new Set(printView.selectedIds);
      if (next.has(partId)) next.delete(partId);
      else next.add(partId);
      printView.selectParts([...next]);
      checkedPartIds = new Set(next);
      renderPlatesDrawer();
      renderSelectionUI();
      if (ctx.renderContextChip) ctx.renderContextChip();
    },
    async handlePartTransformCommit(transforms, rollbackFn) {
      const pid = activePlateId();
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
      showUndoToast('Moved part', pid);
    },
  };
}

function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
