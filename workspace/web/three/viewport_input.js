// 3D Viewport Pointer/Touch Input Controller — orbit, pan, zoom-to-cursor, pinch,
// long-press, double-tap, part-drag, pin-drag, and slice bead picking.
// Bound onto an AssemblyView instance via bindViewportInput.call(this), preserving
// this._onWindowBlur cleanup in AssemblyView.dispose().

import * as THREE from 'three';

export function bindViewportInput() {
  const dom = this.renderer.domElement;
  dom.style.touchAction = 'none';
  // Suppress iOS Safari magnifying loupe, callout menu, and pinch-page zoom on tap+tap-hold+drag
  dom.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
  dom.addEventListener('gesturestart', (e) => e.preventDefault(), { passive: false });

  // Raycast Zoom-to-Cursor (blended with selection: closest point on selection, or assembly if none)
  dom.addEventListener('wheel', (e) => {
    e.preventDefault();
    this._anim = null;
    const pt = this._smartPivotPoint(e);
    const delta = Math.max(-160, Math.min(160, e.deltaY));
    this._zoomAboutPoint(pt, Math.pow(1.0018, delta));
    this._showPivotDot(pt, 450);
    this.cb.onCameraChange(this.getCameraState());
  }, { passive: false });

  dom.addEventListener('contextmenu', (e) => e.preventDefault());

  const clearLongPress = () => {
    if (this._longPressTimer) {
      clearTimeout(this._longPressTimer);
      this._longPressTimer = null;
    }
  };
  const clearSingleTap = () => {
    if (this._singleTapTimer) {
      clearTimeout(this._singleTapTimer);
      this._singleTapTimer = null;
    }
  };
  const setGestureBadge = (label) => {
    if (this.cb.onGestureMode) this.cb.onGestureMode(label || '');
  };
  const pickAssemblyPartAt = (clientX, clientY) => {
    if (!this.modelRoot.visible) return null;
    this._raycaster.setFromCamera(this._ndcFromClient(clientX, clientY), this.camera);
    const hits = this._raycastPartsFast();
    if (!hits.length) return null;
    const d0 = hits[0].distance;
    const near = [];
    const seenPids = new Set();
    for (const h of hits) {
      if (h.distance - d0 > 0.25) break;
      const id = h.object.userData.partId;
      if (!seenPids.has(id)) {
        seenPids.add(id);
        const sz = h.object.geometry?.boundingBox?.getSize(new THREE.Vector3());
        const vol = sz ? (sz.x * sz.y * sz.z) : 1e9;
        near.push({ hit: h, pid: id, vol });
      }
    }
    near.sort((a, b) => a.vol - b.vol);
    let chosen = near[0];
    if (near.length > 1 && this.selectedIds.size === 1 && this.selectedIds.has(chosen.pid)) {
      chosen = near[1];
    }
    return chosen.pid;
  };

  const resetNav = () => {
    clearLongPress();
    if (this._nav?.mode === 'pin_drag' || this._movingPinId) {
      this.clearMovingPin();
      this.clearPinPreview();
    }
    this._touches.clear();
    this._nav = null;
    this._longPressFired = false;
    this._holdPartId = null;
    this._holdPointerId = null;
    this._hidePivotDot();
    setGestureBadge('');
  };

  const startPinDrag = (pinHit, pointerId, isTouch, sx, sy) => {
    if (!pinHit?.mesh || !pinHit?.pin) return;
    if (isTouch && navigator.vibrate) navigator.vibrate(15);
    // Set _movingPinId BEFORE onStartMovePin so even if closing the popover calls setPins(),
    // the original pin stays hidden throughout the entire drag!
    this._movingPinId = pinHit.pin.id || null;
    pinHit.mesh.visible = false;
    if (this.cb.onStartMovePin) this.cb.onStartMovePin(pinHit.pin);
    this._updatePinScales();
    this._hidePivotDot();
    // On touch, raise the target crosshair + pin 78px above the fingertip (matching HUD pin drag)
    // so both the landing crosshair and needle tip remain clearly visible above the user's finger!
    const offsetY = isTouch ? 78 : 0;
    const pickY = Math.max(56, sy - offsetY);
    this._nav = {
      mode: 'pin_drag',
      pointerId,
      isTouch,
      offsetY,
      pin: pinHit.pin,
      pinMesh: pinHit.mesh,
      x0: sx, y0: sy,
      x: sx, y: sy,
      pickY,
      lastInfo: null,
      moved: true,
    };
    const info = this.previewPinAtClient(sx, pickY, true);
    this._nav.lastInfo = info;
    setGestureBadge('Move Pin — drag & release');
  };

  const handleTapOrClick = (cx, cy, isTouch, multiSelect) => {
    const pinHit = this._hitPinAtClient(cx, cy, isTouch ? 28 : 22);
    if (pinHit && this.cb.onSelectPin) {
      if (isTouch) {
        this._lastTap = { t: performance.now(), x: cx, y: cy };
        clearSingleTap();
        this._singleTapTimer = setTimeout(() => {
          this._singleTapTimer = null;
          this.cb.onSelectPin(pinHit.pin, pinHit.screenX, pinHit.screenY);
        }, 260);
      } else {
        this.cb.onSelectPin(pinHit.pin, pinHit.screenX, pinHit.screenY);
      }
      return;
    }

    if (isTouch) {
      this._lastTap = { t: performance.now(), x: cx, y: cy };
      clearSingleTap();
      this._singleTapTimer = setTimeout(() => {
        this._singleTapTimer = null;
        if ((this.view3dMode === 'sliced' || this.view3dMode === 'overlay') && this.slice3d) {
          if (this.cb.canTouchJumpSlice && this.cb.canTouchJumpSlice() && this.cb.onPickSliceMove) {
            const mv = this.pickSliceMoveAtClient(cx, cy, { currentLayerOnly: true });
            if (mv) {
              this.cb.onPickSliceMove(mv);
              return;
            }
          }
          if (this.cb.onToggleHud) this.cb.onToggleHud();
          return;
        }
        const pid = pickAssemblyPartAt(cx, cy);
        if (pid) this.cb.onSelectPart(pid, false);
        else if (this.selectedIds.size > 0) this.cb.onSelectPart(null, false);
        else if (this.cb.onToggleHud) this.cb.onToggleHud();
      }, 270);
      return;
    }

    if ((this.view3dMode === 'sliced' || this.view3dMode === 'overlay') && this.slice3d && this.cb.onPickSliceMove) {
      const curSrc = this._layerSource(this.slice3d.layerIdx);
      const partial = curSrc && (this.slice3d.segInLayer ?? curSrc.count) < curSrc.count;
      const mv = this.pickSliceMoveAtClient(cx, cy, { currentLayerOnly: partial });
      if (mv) {
        this.cb.onPickSliceMove(mv);
        return;
      }
    }
    const pid = pickAssemblyPartAt(cx, cy);
    if (pid) this.cb.onSelectPart(pid, multiSelect);
    else this.cb.onSelectPart(null, false);
  };

  dom.addEventListener('pointerdown', (e) => {
    this._anim = null;

    if (e.pointerType === 'touch') {
      this._setDragQuality(true);
      const now = performance.now();
      for (const [tid, t] of this._touches) {
        if (tid !== this._holdPointerId && now - t.ts > 2500) this._touches.delete(tid);
      }
      if (this._touches.size === 0 && this._nav?.mode === 'pinch') {
        this._nav = null;
        this._hidePivotDot();
      }
      // Primary touch down when not pinching wipes any orphaned ghost touch from iOS UI crossings
      if (e.isPrimary && this._nav?.mode !== 'pinch' && this._touches.size > 0) {
        this._touches.clear();
        this._nav = null;
        this._longPressFired = false;
        this._holdPartId = null;
        this._holdPointerId = null;
      }
      this._touches.set(e.pointerId, { x: e.clientX, y: e.clientY, ts: now });
      try { dom.setPointerCapture(e.pointerId); } catch (_) {}

      // 2-finger pinch (or hold+tap multi-select ONLY after stationary hold has fired on finger 1!)
      if (this._touches.size === 2) {
        if (this.buildPlateMode && this.view3dMode === 'model' && this._holdPartId && this._longPressFired
            && this._holdPointerId != null && this._touches.has(this._holdPointerId) && this.cb.onHoldTapMultiSelect) {
          const held = this._touches.get(this._holdPointerId);
          if (held) held.ts = now;
          clearLongPress();
          const tapPid = pickAssemblyPartAt(e.clientX, e.clientY);
          const holdOid = this.partMeshes.get(this._holdPartId)?.meta?.object_id;
          const tapOid = tapPid ? this.partMeshes.get(tapPid)?.meta?.object_id : null;
          const sameHeldObj = tapPid === this._holdPartId || (holdOid != null && tapOid != null && String(holdOid) === String(tapOid));
          if (tapPid && !sameHeldObj) {
            this.cb.onHoldTapMultiSelect(tapPid, e.clientX, e.clientY);
          }
          // Never fall through into pinch while finger 1 is holding for multi-select (e.g. tapping empty space to dismiss menu!)
          return;
        }
        clearLongPress();
        clearSingleTap();
        setGestureBadge('');
        const [p1, p2] = [...this._touches.values()];
        const mx = (p1.x + p2.x) * 0.5;
        const my = (p1.y + p2.y) * 0.5;
        const dist = Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y));
        const pivot = this._smartPivotPoint({ clientX: mx, clientY: my });
        this._nav = { mode: 'pinch', mx, my, dist, pivot, moved: true };
        this._showPivotDot(pivot, 0);
        return;
      }
      if (this._touches.size > 2) return;

      // 1-handed Tap + Tap-Hold-Drag (check BEFORE pin/part hold so double-tap on a pin or part still works cleanly)
      const isSecondTap = (now - this._lastTap.t) < 320
        && Math.hypot(e.clientX - this._lastTap.x, e.clientY - this._lastTap.y) < 44;
      if (isSecondTap) {
        clearSingleTap();
        clearLongPress();
        this._lastTap = { t: 0, x: 0, y: 0 };
        const pivot = this._smartPivotPoint(e);
        this._nav = {
          mode: 'taphold',
          pointerId: e.pointerId,
          x0: e.clientX, y0: e.clientY,
          x: e.clientX, y: e.clientY,
          lock: null,
          pivot,
          moved: false,
        };
        return;
      }

      // Tap-and-hold an existing 3D pin to pick it up and reposition it
      const touchPinHit = this.cb.onMovePin ? this._hitPinAtClient(e.clientX, e.clientY, 28) : null;
      if (touchPinHit) {
        this._longPressFired = false;
        this._holdPartId = null;
        this._holdPointerId = null;
        const sx = e.clientX, sy = e.clientY;
        const pivot = this._smartPivotPoint(e);
        this._nav = {
          mode: 'orbit',
          pointerId: e.pointerId,
          isTouch: true,
          button: 0,
          x0: sx, y0: sy,
          x: sx, y: sy,
          pivot,
          moved: false,
        };
        clearLongPress();
        this._longPressTimer = setTimeout(() => {
          this._longPressTimer = null;
          if (this._touches.size === 1 && this._nav?.mode === 'orbit' && !this._nav.moved) {
            startPinDrag(touchPinHit, e.pointerId, true, sx, sy);
          }
        }, 350);
        return;
      }

      // Direct XY drag on already-selected part in Print Model view (no Edit Plate mode needed!)
      const hitSelTouch = (this.buildPlateMode && this.view3dMode === 'model' && this.selectedIds.size > 0)
        ? pickAssemblyPartAt(e.clientX, e.clientY)
        : null;
      if (hitSelTouch && this.selectedIds.has(hitSelTouch)) {
        this._longPressFired = false;
        this._holdPartId = hitSelTouch;
        this._holdPointerId = null;
        const startBedPt = this._raycastBedPlane(e.clientX, e.clientY);
        const startPositions = new Map();
        for (const sid of this.selectedIds) {
          const rec = this.partMeshes.get(sid);
          if (rec) startPositions.set(sid, rec.mesh.position.clone());
        }
        const startPins = this._attachedPinsForPartIds(this.selectedIds);
        this._nav = {
          mode: 'part_drag',
          pointerId: e.pointerId,
          isTouch: true,
          x0: e.clientX, y0: e.clientY,
          x: e.clientX, y: e.clientY,
          startBedPt,
          startPositions,
          startPins,
          moved: false,
        };
        clearLongPress();
        const sx = e.clientX, sy = e.clientY;
        this._longPressTimer = setTimeout(() => {
          this._longPressTimer = null;
          if (this._touches.size === 1 && this._nav?.mode === 'part_drag' && !this._nav.moved) {
            this._longPressFired = true;
            this._holdPointerId = e.pointerId;
            this._nav = null;
            if (navigator.vibrate) navigator.vibrate(15);
            if (this.cb.onPartContextMenu) this.cb.onPartContextMenu(hitSelTouch, sx, sy, { isHolding: true });
          }
        }, 450);
        return;
      }
      this._holdPartId = null;
      this._holdPointerId = null;

      // 1-finger touch orbit + 450ms stationary hold for part context menu or dropping a pin
      this._longPressFired = false;
      const sx = e.clientX, sy = e.clientY;
      const pivot = this._smartPivotPoint(e);
      this._nav = {
        mode: 'orbit',
        pointerId: e.pointerId,
        isTouch: true,
        button: 0,
        x0: sx, y0: sy,
        x: sx, y: sy,
        pivot,
        moved: false,
      };
      clearLongPress();
      this._longPressTimer = setTimeout(() => {
        this._longPressTimer = null;
        if (this._touches.size === 1 && this._nav?.mode === 'orbit' && !this._nav.moved) {
          this._longPressFired = true;
          this._holdPointerId = e.pointerId;
          this._nav = null;
          this._hidePivotDot();
          if (this.buildPlateMode && this.view3dMode === 'model' && this.cb.onPartContextMenu) {
            const hitPid = pickAssemblyPartAt(sx, sy);
            if (hitPid) {
              this._holdPartId = hitPid;
              if (navigator.vibrate) navigator.vibrate(15);
              this.cb.onPartContextMenu(hitPid, sx, sy, { isHolding: true });
              return;
            }
          }
          const info = this.pickPinAtClient(sx, sy);
          if (info) {
            if (navigator.vibrate) navigator.vibrate(15);
            this.cb.onDropPin(info);
          }
        }
      }, 450);
      return;
    }

    // Desktop mouse: Press-and-hold an existing 3D pin to reposition it
    if (e.button === 0 && !e.shiftKey && this.cb.onMovePin) {
      const mousePinHit = this._hitPinAtClient(e.clientX, e.clientY, 22);
      if (mousePinHit) {
        const sx = e.clientX, sy = e.clientY;
        const pivot = this._smartPivotPoint(e);
        this._nav = {
          mode: 'orbit',
          pointerId: e.pointerId,
          isTouch: false,
          button: 0,
          x0: sx, y0: sy,
          x: sx, y: sy,
          pivot,
          moved: false,
        };
        try { dom.setPointerCapture(e.pointerId); } catch (_) {}
        clearLongPress();
        this._longPressTimer = setTimeout(() => {
          this._longPressTimer = null;
          if (this._nav?.mode === 'orbit' && !this._nav.moved && this._nav.pointerId === e.pointerId) {
            startPinDrag(mousePinHit, e.pointerId, false, sx, sy);
          }
        }, 320);
        return;
      }
    }

    // Desktop mouse: Direct XY drag on already-selected part in Print Model view (plain Left drag)
    if (e.button === 0 && !e.shiftKey && this.buildPlateMode && this.view3dMode === 'model' && this.selectedIds.size > 0) {
      const hitSel = pickAssemblyPartAt(e.clientX, e.clientY);
      if (hitSel && this.selectedIds.has(hitSel)) {
        const startBedPt = this._raycastBedPlane(e.clientX, e.clientY);
        const startPositions = new Map();
        for (const sid of this.selectedIds) {
          const rec = this.partMeshes.get(sid);
          if (rec) startPositions.set(sid, rec.mesh.position.clone());
        }
        const startPins = this._attachedPinsForPartIds(this.selectedIds);
        this._nav = {
          mode: 'part_drag',
          pointerId: e.pointerId,
          isTouch: false,
          button: 0,
          x0: e.clientX, y0: e.clientY,
          x: e.clientX, y: e.clientY,
          startBedPt,
          startPositions,
          startPins,
          moved: false,
        };
        try { dom.setPointerCapture(e.pointerId); } catch (_) {}
        return;
      }
    }

    // Desktop mouse: Right/Middle drag or Shift+Left drag pans; plain Left drag orbits (short Right click drops pin)
    if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;
    const wantPan = e.button === 1 || e.button === 2 || e.shiftKey;
    const pivot = wantPan ? null : this._smartPivotPoint(e);
    this._nav = {
      mode: wantPan ? 'pan' : 'orbit',
      pointerId: e.pointerId,
      isTouch: false,
      button: e.button,
      x0: e.clientX, y0: e.clientY,
      x: e.clientX, y: e.clientY,
      pivot,
      moved: false,
    };
    try { dom.setPointerCapture(e.pointerId); } catch (_) {}
  });

  dom.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'touch' && this._touches.has(e.pointerId)) {
      this._touches.set(e.pointerId, { x: e.clientX, y: e.clientY, ts: performance.now() });
    }

    const nav = this._nav;
    if (!nav) {
      if (e.pointerType !== 'touch') {
        const hit = this._hitPinAtClient(e.clientX, e.clientY);
        const hid = hit ? hit.pin.id : null;
        if (hid !== this._hoverPinId) {
          this._hoverPinId = hid;
          dom.style.cursor = hid ? 'pointer' : '';
        }
      }
      return;
    }

    if (nav.mode === 'pinch') {
      if (this._touches.size < 2) return;
      const [p1, p2] = [...this._touches.values()];
      const mx = (p1.x + p2.x) * 0.5;
      const my = (p1.y + p2.y) * 0.5;
      const dist = Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y));
      const dx = mx - nav.mx;
      const dy = my - nav.my;
      nav.mx = mx;
      nav.my = my;
      const ratio = nav.dist / dist;
      nav.dist = dist;
      if (Math.hypot(dx, dy) > 160) return;
      if (Math.abs(dx) > 0.2 || Math.abs(dy) > 0.2) this._panScreen(dx, dy);
      if (Math.abs(ratio - 1) > 0.002) this._zoomAboutPoint(nav.pivot, ratio);
      this._showPivotDot(nav.pivot, 0);
      return;
    }

    if (nav.pointerId !== e.pointerId) return;

    if (nav.mode === 'pin_drag') {
      nav.x = e.clientX;
      nav.y = e.clientY;
      nav.pickY = Math.max(56, e.clientY - (nav.offsetY || 0));
      const info = this.previewPinAtClient(nav.x, nav.pickY, true);
      nav.lastInfo = info;
      setGestureBadge(info?.overModel ? (info.title || 'Move Pin') : 'Drop pin on model');
      return;
    }

    if (nav.mode === 'part_drag') {
      const thresh = nav.isTouch ? 8 : 4;
      if (!nav.moved && Math.hypot(e.clientX - nav.x0, e.clientY - nav.y0) < thresh) return;
      clearLongPress();
      nav.moved = true;
      nav.x = e.clientX;
      nav.y = e.clientY;
      const curBedPt = this._raycastBedPlane(e.clientX, e.clientY);
      if (curBedPt && nav.startBedPt) {
        const dx = curBedPt.x - nav.startBedPt.x;
        const dz = curBedPt.z - nav.startBedPt.z;
        for (const [sid, p0] of nav.startPositions) {
          const rec = this.partMeshes.get(sid);
          if (rec) {
            rec.mesh.position.x = p0.x + dx;
            rec.mesh.position.z = p0.z + dz;
          }
        }
        if (nav.startPins?.length) {
          for (const sp of nav.startPins) {
            sp.mesh.position.x = sp.pos.x + dx;
            sp.mesh.position.z = sp.pos.z + dz;
          }
          this._updatePinScales();
        }
        this._refreshSelectionBoxes();
        if (this.renderer?.shadowMap?.enabled) this.renderer.shadowMap.needsUpdate = true;
        this.markDirty(2);
        if (this.cb.onPartDragLive) this.cb.onPartDragLive(dx, -dz);
      }
      return;
    }

    if (nav.mode === 'taphold') {
      const dx = e.clientX - nav.x;
      const dy = e.clientY - nav.y;
      if (!nav.lock) {
        const tdx = e.clientX - nav.x0;
        const tdy = e.clientY - nav.y0;
        if (Math.hypot(tdx, tdy) < 12) return;
        nav.moved = true;
        // Only lock to 1-Hand Zoom inside a tight ±24° vertical cone (tan 24° ≈ 0.445);
        // all diagonals and horizontal angles (~73% of the 360° arc) lock to 1-Hand Pan!
        nav.lock = Math.abs(tdx) <= Math.abs(tdy) * 0.445 ? 'zoom' : 'pan';
        setGestureBadge(nav.lock === 'pan' ? '1-Hand Pan' : '1-Hand Zoom');
      }
      nav.x = e.clientX;
      nav.y = e.clientY;
      if (Math.hypot(dx, dy) > 160) return;
      if (nav.lock === 'pan') {
        this._panScreen(dx, dy);
      } else {
        // Inverted 1-hand zoom: drag UP (dy < 0) zooms IN, drag DOWN (dy > 0) zooms OUT
        this._zoomAboutPoint(nav.pivot, Math.pow(1.0085, dy));
        this._showPivotDot(nav.pivot, 0);
      }
      return;
    }

    // Orbit or Pan drag
    const dx = e.clientX - nav.x;
    const dy = e.clientY - nav.y;
    const thresh = nav.isTouch ? 7 : 3;
    if (!nav.moved && Math.hypot(e.clientX - nav.x0, e.clientY - nav.y0) < thresh) return;
    clearLongPress();
    nav.moved = true;
    nav.x = e.clientX;
    nav.y = e.clientY;
    if (Math.hypot(dx, dy) > 160) return;
    if (nav.mode === 'pan') this._panScreen(dx, dy);
    else this._orbitAround(nav.pivot, dx, dy);
  });

  const endPointer = (e, cancelled = false) => {
    clearLongPress();
    if (e.pointerType === 'touch') {
      this._touches.delete(e.pointerId);
    }
    try { dom.releasePointerCapture(e.pointerId); } catch (_) {}

    const nav = this._nav;
    if (e.pointerType === 'touch' && this._longPressFired) {
      if (this._holdPointerId != null && e.pointerId !== this._holdPointerId && this._touches.has(this._holdPointerId)) {
        // Finger 2 lifted while finger 1 stays held for multi-select — keep hold-multi-select active!
        return;
      }
      this._longPressFired = false;
      this._holdPointerId = null;
      this._holdPartId = null;
      if (!nav || nav.mode !== 'pin_drag') {
        this._nav = null;
        return;
      }
    }
    if (!nav) return;

    if (nav.mode === 'pinch') {
      if (this._touches.size < 2) {
        this._nav = null;
        this._hidePivotDot();
        this.cb.onCameraChange(this.getCameraState());
      }
      return;
    }

    if (nav.pointerId !== e.pointerId) return;
    this._nav = null;
    this._hidePivotDot();
    setGestureBadge('');

    if (nav.mode === 'pin_drag') {
      const restoreOrigPin = () => {
        this.clearMovingPin();
        this.clearPinPreview();
      };
      if (cancelled) {
        restoreOrigPin();
        if (this.cb.onCancelMovePin) this.cb.onCancelMovePin(nav.pin);
        return;
      }
      const dropInfo = this.pickPinAtClient(nav.x, nav.pickY ?? nav.y, { animateDrop: true });
      if (dropInfo && this.cb.onMovePin) {
        this.cb.onMovePin(nav.pin, dropInfo, restoreOrigPin);
      } else {
        restoreOrigPin();
        if (this.cb.onCancelMovePin) this.cb.onCancelMovePin(nav.pin);
      }
      return;
    }

    if (cancelled) {
      if (nav.moved && nav.mode !== 'part_drag') {
        this.cb.onCameraChange(this.getCameraState());
      }
      return;
    }

    if (nav.mode === 'part_drag') {
      this._holdPartId = null;
      this._holdPointerId = null;
      if (nav.moved) {
        const transforms = [];
        const seenOids = new Set();
        for (const [sid, p0] of nav.startPositions) {
          const rec = this.partMeshes.get(sid);
          if (!rec) continue;
          const oidKey = rec.meta?.object_id != null ? String(rec.meta.object_id) : `part:${sid}`;
          if (seenOids.has(oidKey)) continue;
          const dX = rec.mesh.position.x - p0.x;
          const dZ = rec.mesh.position.z - p0.z;
          if (Math.hypot(dX, dZ) > 0.25) {
            seenOids.add(oidKey);
            transforms.push({
              part_id: sid,
              object_id: rec.meta?.object_id,
              dx_mm: Number(dX.toFixed(3)),
              dy_mm: Number((-dZ).toFixed(3)),
            });
          }
        }
        if (transforms.length && this.cb.onPartTransformCommit) {
          // Capture per-drag rollback closure bound to exact mesh instances & pre-drag positions
          const snapEntries = [];
          for (const [sid, p0] of nav.startPositions) {
            const rec = this.partMeshes.get(sid);
            if (rec) snapEntries.push([sid, rec.mesh, p0.clone(), rec.mesh.position.clone()]);
          }
          const snapPins = (nav.startPins || []).map((sp) => [sp.mesh, sp.pos.clone(), sp.mesh.position.clone()]);
          const rollbackFn = () => {
            let changed = false;
            for (const [sid, meshRef, p0, pEnd] of snapEntries) {
              const cur = this.partMeshes.get(sid);
              if (cur && cur.mesh === meshRef && cur.mesh.position.distanceToSquared(pEnd) < 1e-4) {
                cur.mesh.position.copy(p0);
                changed = true;
              }
            }
            for (const [pm, p0, pEnd] of snapPins) {
              if (pm.parent === this.pinGroup && pm.position.distanceToSquared(pEnd) < 1e-4) {
                pm.position.copy(p0);
                changed = true;
              }
            }
            if (changed) {
              this._updatePinScales();
              this._refreshSelectionBoxes();
              if (this.renderer?.shadowMap?.enabled) this.renderer.shadowMap.needsUpdate = true;
              this.markDirty(2);
            }
          };
          this.cb.onPartTransformCommit(transforms, rollbackFn);
        }
        return;
      }
      handleTapOrClick(e.clientX, e.clientY, nav.isTouch, e.shiftKey || e.metaKey || e.ctrlKey);
      return;
    }

    if (nav.mode === 'taphold') {
      if (nav.moved) {
        this.cb.onCameraChange(this.getCameraState());
        return;
      }
      // Quick second tap without drag = Double-Tap -> zoom into pin or tapped 3D point
      const pinHit = this._hitPinAtClient(e.clientX, e.clientY, 28);
      if (pinHit && this.cb.onDoubleClickPin) {
        this.cb.onDoubleClickPin(pinHit.pin);
        return;
      }
      const pt = this._smartPivotPoint(e);
      const curOff = this.camera.position.clone().sub(this.controls.target);
      const curDir = curOff.lengthSq() > 1e-4 ? curOff.clone().normalize() : new THREE.Vector3(0.6, 0.8, 0.6).normalize();
      const curDist = Math.max(8, this.camera.position.distanceTo(pt));
      const tanCur = Math.max(0.015, Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)));
      const hVis1 = Math.max(3.5, curDist * tanCur * 0.45);
      this._startSphericalAnim({ target1: pt, dir1: curDir, fov1: this.camera.fov, hVis1, dur: 280, animate: true });
      this._showPivotDot(pt, 600);
      return;
    }

    if (nav.moved) {
      this.cb.onCameraChange(this.getCameraState());
      return;
    }

    // Desktop short Right-Click drops a pin
    if (!nav.isTouch && nav.button === 2) {
      if (Math.hypot(e.clientX - nav.x0, e.clientY - nav.y0) <= 5) {
        const info = this.pickPinAtClient(e.clientX, e.clientY);
        if (info) this.cb.onDropPin(info);
      }
      return;
    }
    if (!nav.isTouch && nav.button !== 0) return;
    if (Math.hypot(e.clientX - nav.x0, e.clientY - nav.y0) > (nav.isTouch ? 12 : 5)) return;

    handleTapOrClick(e.clientX, e.clientY, nav.isTouch, e.shiftKey || e.metaKey || e.ctrlKey);
  };

  dom.addEventListener('pointerup', (e) => { this._setDragQuality(false); endPointer(e, false); });
  dom.addEventListener('pointercancel', (e) => { this._setDragQuality(false); endPointer(e, true); });
  dom.addEventListener('lostpointercapture', (e) => {
    if (e.pointerType === 'touch' && (this._touches.has(e.pointerId) || this._nav?.pointerId === e.pointerId)) {
      endPointer(e, true);
    }
  });
  this._onWindowBlur = resetNav;
  window.addEventListener('blur', this._onWindowBlur);

  // Double-click any pin to zoom into it (+ jump to its layer/timeline!), or double-click a part to frame it
  dom.addEventListener('dblclick', (e) => {
    const pinHit = this._hitPinAtClient(e.clientX, e.clientY, 24);
    if (pinHit && this.cb.onDoubleClickPin) {
      this.cb.onDoubleClickPin(pinHit.pin);
      return;
    }
    this._raycaster.setFromCamera(this._ndcFromEvent(e), this.camera);
    const hits = this._raycastPartsFast();
    if (hits.length > 0) {
      const pid = hits[0].object.userData.partId;
      if (!this.selectedIds.has(pid)) this.cb.onSelectPart(pid, false);
      this.frameSelection();
    } else {
      this.fitCamera('iso', true);
    }
  });
}
