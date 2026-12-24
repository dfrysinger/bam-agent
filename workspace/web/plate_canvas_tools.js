// BamStudio — Direct Canvas Part Manipulation Tools
// Owns Z-rotate floating handle, part context menu, Duplicate ×N dock, Scale dock,
// multi-part bulk chip actions, and bed violation bar + 3D violation highlights.
import { escHtml as escapeHtml, safeCssColor } from './shared/utils.js';
import { apiPost } from './shared/api.js';

export function createPlateCanvasTools(opts) {
  const {
    $, getState, getPrintMeta, printView, toast,
    onStateUpdated, onRequestSlice,
    onDropPinFromMenu, onBeforePlateEdit, renderContextChip,
    packOpts, activePlateId, expandObjectIds, getSelectedObjects,
    withPlateBusy, showUndoToast, runConsolidate, renderPlatesDrawer,
    setSelectMode, enqueuePlateTransform, evaluateLiveViolations,
  } = opts;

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
  let violationChecking = false;
  let autofixRunning = false;
  let zRotState = null;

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

    if (inPrintModelView() && (activeViolation || violationChecking)) {
      if (violBar) {
        violBar.classList.remove('hidden');
        const checkingOnly = !activeViolation && violationChecking;
        violBar.classList.toggle('is-checking', checkingOnly);
        if (checkingOnly) {
          $('viol-bar-title').textContent = 'Checking layout…';
          $('viol-bar-sub').textContent = 'Verifying plate bounds & prime tower';
          $('btn-viol-disable-tower')?.classList.add('hidden');
          $('btn-viol-autofix')?.classList.add('hidden');
          const stEl = $('viol-bar-status');
          if (stEl) {
            const lbl = stEl.querySelector('span:last-child');
            if (lbl) lbl.textContent = 'Checking…';
            stEl.classList.remove('hidden');
          }
        } else {
          $('viol-bar-title').textContent = activeViolation.part_name || 'Part';
          $('viol-bar-sub').textContent = activeViolation.detail || 'Outside build plate';
          const isTowerCol = activeViolation.kind === 'prime_tower_collision';
          const busy = autofixRunning || violationChecking;
          $('btn-viol-disable-tower')?.classList.toggle('hidden', !isTowerCol || busy);
          $('btn-viol-autofix')?.classList.toggle('hidden', busy);
          const stEl = $('viol-bar-status');
          if (stEl) {
            const lbl = stEl.querySelector('span:last-child');
            if (lbl) lbl.textContent = autofixRunning ? 'Fixing…' : 'Checking…';
            stEl.classList.toggle('hidden', !busy);
          }
        }
      }
    } else if (violBar) {
      violBar.classList.remove('is-checking');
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

  // Z-rotate handle position is synced on-demand via printView's onRender callback & selection/transform changes.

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
      evaluateLiveViolations?.();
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
        // Capture pre-commit mesh poses for safe rollback if the server rejects the transform
        const rollbackSnap = [];
        if (printView._liveRotOrigin?.entries) {
          for (const [sid, orig] of printView._liveRotOrigin.entries) {
            const rec = printView.partMeshes.get(sid);
            if (rec) rollbackSnap.push([sid, rec.mesh, orig.pos.clone(), orig.rotY, rec.mesh.position.clone(), rec.mesh.rotation.y]);
          }
        }
        // Commit local rotation SYNCHRONOUSLY before network round-trip so an immediate follow-up
        // drag or rotation starts from this new angle instead of snapping back to the old origin!
        printView.commitLivePartRotation();
        evaluateLiveViolations?.();
        const rollbackFn = () => {
          let changed = false;
          for (const [sid, meshRef, p0, r0, pEnd, rEnd] of rollbackSnap) {
            const cur = printView.partMeshes.get(sid);
            if (cur && cur.mesh === meshRef && cur.mesh.position.distanceToSquared(pEnd) < 1e-4 && Math.abs(cur.mesh.rotation.y - rEnd) < 1e-4) {
              cur.mesh.position.copy(p0);
              cur.mesh.rotation.y = r0;
              changed = true;
            }
          }
          if (changed) {
            printView.commitLivePartRotation();
            evaluateLiveViolations?.();
          }
        };
        if (enqueuePlateTransform) {
          enqueuePlateTransform(transforms, { rollbackFn, errPrefix: 'Rotate failed' });
        }
      } else {
        printView.setLivePartRotation(st.ids, 0);
        evaluateLiveViolations?.();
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
            setSelectMode?.(true);
            renderPlatesDrawer();
            renderSelectionUI();
            renderContextChip?.();
          } else if (act === 'arrange') {
            await runConsolidate({ plate_ids: [activePlateId()] });
          } else if (act === 'rot90') {
            const rotTransforms = selObjs.length
              ? selObjs.map((o) => ({ part_id: o.part_ids[0], object_id: o.object_id, rot_z_deg: 90 }))
              : [{ part_id: ids[0], rot_z_deg: 90 }];
            printView.setLivePartRotation(ids, 90);
            const rotSnap = [];
            if (printView._liveRotOrigin?.entries) {
              for (const [sid, orig] of printView._liveRotOrigin.entries) {
                const rec = printView.partMeshes.get(sid);
                if (rec) rotSnap.push([sid, rec.mesh, orig.pos.clone(), orig.rotY, rec.mesh.position.clone(), rec.mesh.rotation.y]);
              }
            }
            printView.commitLivePartRotation();
            evaluateLiveViolations?.();
            const rollbackFn = () => {
              let changed = false;
              for (const [sid, meshRef, p0, r0, pEnd, rEnd] of rotSnap) {
                const cur = printView.partMeshes.get(sid);
                if (cur && cur.mesh === meshRef && cur.mesh.position.distanceToSquared(pEnd) < 1e-4 && Math.abs(cur.mesh.rotation.y - rEnd) < 1e-4) {
                  cur.mesh.position.copy(p0);
                  cur.mesh.rotation.y = r0;
                  changed = true;
                }
              }
              if (changed) {
                printView.commitLivePartRotation();
                evaluateLiveViolations?.();
              }
            };
            if (enqueuePlateTransform) {
              enqueuePlateTransform(rotTransforms, { rollbackFn, errPrefix: 'Rotate failed' });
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

  // Capture-phase outside tap dismisses part context menu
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
    renderContextChip?.();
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
        <span class="pl-sw" style="background:${safeCssColor(p0?.color_hex, '#3da5ff')}"></span>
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
    evaluateLiveViolations?.();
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
    renderContextChip?.();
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
        <span class="pl-sw" style="background:${safeCssColor(p0?.color_hex, '#3da5ff')}"></span>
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
      const scaleSnap = [];
      if (printView._liveScaleOrigin?.entries) {
        for (const [sid, orig] of printView._liveScaleOrigin.entries) {
          const rec = printView.partMeshes.get(sid);
          if (rec) scaleSnap.push([sid, rec.mesh, orig.pos.clone(), orig.scale.clone(), rec.mesh.position.clone(), rec.mesh.scale.clone()]);
        }
      }
      printView.commitLivePartScale();
      closeScaleDock(true, { revert: false });
      evaluateLiveViolations?.();
      const rollbackFn = () => {
        let changed = false;
        for (const [sid, meshRef, p0, s0, pEnd, sEnd] of scaleSnap) {
          const cur = printView.partMeshes.get(sid);
          if (cur && cur.mesh === meshRef && cur.mesh.position.distanceToSquared(pEnd) < 1e-4 && cur.mesh.scale.distanceToSquared(sEnd) < 1e-4) {
            cur.mesh.position.copy(p0);
            cur.mesh.scale.copy(s0);
            changed = true;
          }
        }
        if (changed) {
          printView.commitLivePartScale();
          evaluateLiveViolations?.();
        }
      };
      if (enqueuePlateTransform) {
        enqueuePlateTransform(transforms, { rollbackFn, errPrefix: 'Scale failed', successToast: toastMsg });
      }
    };
  }

  // ==================== BULK SELECTION CHIP & BED VIOLATION BAR ====================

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
      setSelectMode?.(false);
      printView.selectParts([]);
      renderPlatesDrawer();
      renderSelectionUI();
      renderContextChip?.();
    });

    let autofixAbort = null;
    const setAutofixBusy = (busy) => {
      autofixRunning = Boolean(busy);
      renderSelectionUI();
    };
    const runAutofix = async () => {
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
        toast(`Auto-fixed ${res.fixed || 1} part`, 1800);
      } catch (err) {
        if (err?.name === 'AbortError' || ac?.signal?.aborted) return;
        toast(`Auto-Fix failed: ${err.message}`, 3000);
      } finally {
        if (autofixAbort === ac) autofixAbort = null;
        setAutofixBusy(false);
      }
    };
    $('btn-viol-disable-tower')?.addEventListener('click', async () => {
      if (autofixAbort) return;
      const pid = activePlateId();
      try {
        const work = async () => {
          const res = await apiPost('/api/plates/prime-tower', { plate_id: pid, enabled: false });
          clearViolation();
          if (res.state) await onStateUpdated(res.state);
          syncViolations(res.violations);
          toast('Prime tower disabled', 2000);
          return res;
        };
        const p = work();
        if (onBeforePlateEdit) onBeforePlateEdit(p);
        await p;
      } catch (err) {
        toast(`Disable tower failed: ${err.message}`, 2800);
      }
    });
    $('btn-viol-autofix')?.addEventListener('click', () => runAutofix());
    $('btn-viol-close')?.addEventListener('click', () => {
      if (autofixAbort) {
        try { autofixAbort.abort(); } catch (_) {}
        autofixAbort = null;
        setAutofixBusy(false);
      }
      clearViolation();
    });
  }

  function showViolationOn3D(viol, { focus = true } = {}) {
    activeViolation = viol;
    if (viol && viol.clip_bbox) {
      printView.highlightViolation(viol.part_id, viol.clip_bbox, viol.kind, { focus });
    } else if (viol && viol.kind === 'prime_tower_collision') {
      printView.setPrimeTowerAlert?.(true);
      if (focus && viol.part_id) printView.selectParts([viol.part_id]);
    }
    renderSelectionUI();
    renderContextChip?.();
  }

  function setViolationChecking(checking) {
    const next = Boolean(checking);
    if (violationChecking === next) return;
    violationChecking = next;
    renderSelectionUI();
  }

  function clearViolation() {
    activeViolation = null;
    printView.clearViolationHighlight();
    renderSelectionUI();
    renderContextChip?.();
  }

  function syncViolations(violations, { focus = false } = {}) {
    const blocking = (Array.isArray(violations) ? violations : []).filter((v) => v && v.blocking !== false);
    if (blocking.length > 0) {
      showViolationOn3D(blocking[0], { focus });
    } else if (activeViolation) {
      clearViolation();
    } else {
      // Ensure checking bar hides cleanly once violations are confirmed empty
      renderSelectionUI();
    }
  }

  initZRotateHandle();
  initBulkChipAndViolationBar();

  return {
    renderSelectionUI,
    updateZHandlePosition,
    openContextMenu,
    closeContextMenu,
    openDupDock,
    closeDupDock,
    isDupDockOpen: () => dupBarOpen,
    openScaleDock,
    closeScaleDock,
    isScaleDockOpen: () => scaleBarOpen,
    hasActiveViolation: () => Boolean(activeViolation),
    setViolationChecking,
    showViolationOn3D,
    clearViolation,
    syncViolations,
  };
}
