// 3D Pushpin Layer — pin creation/disposal, FOV-invariant scaling, raycasting,
// surface normal orientation, drop animation, and screen projection.

import * as THREE from 'three';
import { pointToSegDistSq2D } from './bead_geometry.js';

export const pinLayerMethods = {
  _create3DPin(colorHex, { isPreview = false } = {}) {
    const g = this._pinGeos;
    const root = new THREE.Group();

    const shadow = new THREE.Mesh(
      g.shadow,
      new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.28, depthWrite: false, side: THREE.DoubleSide })
    );
    shadow.renderOrder = 988;
    root.add(shadow);

    // Surface crosshair uses depthTest: true so the 3D pin naturally covers it when standing in front!
    const crosshair = new THREE.Mesh(
      g.crosshair,
      new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: isPreview ? 0.92 : 0.42,
        depthTest: true,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
        side: THREE.DoubleSide,
      })
    );
    crosshair.renderOrder = 989;
    root.add(crosshair);

    const pinBody = new THREE.Group();
    const needleMat = new THREE.MeshStandardMaterial({
      color: 0xe6edf6,
      metalness: 0.94,
      roughness: 0.14,
      envMap: this._pinEnvMap,
      envMapIntensity: 1.55,
    });
    const headMat = new THREE.MeshPhysicalMaterial({
      color: colorHex,
      roughness: 0.07,
      metalness: 0.04,
      clearcoat: 1.0,
      clearcoatRoughness: 0.03,
      reflectivity: 1.0,
      envMap: this._pinEnvMap,
      envMapIntensity: 1.45,
      emissive: colorHex,
      emissiveIntensity: 0.12,
    });
    const needle = new THREE.Mesh(g.needle, needleMat);
    const head = new THREE.Mesh(g.head, headMat);
    const ring = new THREE.Mesh(
      g.halo,
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.34, depthTest: true, depthWrite: false })
    );
    // Subtle X-ray ghost silhouette rendered ONLY where the pin is occluded behind/inside a model (THREE.GreaterDepth)!
    const ghostHead = new THREE.Mesh(
      g.head,
      new THREE.MeshBasicMaterial({
        color: colorHex, transparent: true, opacity: 0.26,
        depthTest: true, depthFunc: THREE.GreaterDepth, depthWrite: false,
      })
    );
    const ghostNeedle = new THREE.Mesh(
      g.needle,
      new THREE.MeshBasicMaterial({
        color: 0xdce6f5, transparent: true, opacity: 0.22,
        depthTest: true, depthFunc: THREE.GreaterDepth, depthWrite: false,
      })
    );
    needle.renderOrder = 991;
    head.renderOrder = 991;
    ring.renderOrder = 992;
    ghostHead.renderOrder = 994;
    ghostNeedle.renderOrder = 994;
    ring.visible = false;
    ghostHead.visible = !isPreview;
    ghostNeedle.visible = !isPreview;
    pinBody.add(needle, head, ring, ghostHead, ghostNeedle);
    root.add(pinBody);

    root.userData = {
      pinBody,
      ring,
      crosshair,
      shadow,
      headMat,
      needleMat,
      ghostHead,
      ghostNeedle,
      baseNormal: new THREE.Vector3(0, 1, 0),
      normal: new THREE.Vector3(0, 1, 0),
    };
    return root;
  },

  _pinScaleForDist(dist) {
    // FOV-invariant scaling so pins stay the exact same visual size in 38° 3D AND 7° 2D Top modes!
    const halfVisH = dist * Math.tan(THREE.MathUtils.degToRad(this.camera.fov * 0.5));
    return THREE.MathUtils.clamp(halfVisH * 0.021, 0.22, 1.65);
  },

  _applyPinNormal(pinObj, normalThree) {
    const baseN = (normalThree && normalThree.lengthSq() > 0.01)
      ? normalThree.clone().normalize()
      : new THREE.Vector3(0, 1, 0);
    pinObj.userData.baseNormal = baseN;
    pinObj.quaternion.setFromUnitVectors(this._pinUpVec, baseN);
    pinObj.userData.normal = baseN;
  },

  _pinHeadScreenPos(worldPt, normalThree, scale, extraLift = 0) {
    this.camera.updateMatrixWorld();
    const rect = this.renderer.domElement.getBoundingClientRect();
    const n = normalThree || this._pinUpVec;
    const tipNdc = worldPt.clone().project(this.camera);
    const headWorld = worldPt.clone().addScaledVector(n, (5.65 + extraLift) * scale);
    const headNdc = headWorld.project(this.camera);
    const tipX = rect.left + (tipNdc.x * 0.5 + 0.5) * rect.width;
    const tipY = rect.top + (-tipNdc.y * 0.5 + 0.5) * rect.height;
    const headX = rect.left + (headNdc.x * 0.5 + 0.5) * rect.width;
    const headY = rect.top + (-headNdc.y * 0.5 + 0.5) * rect.height;
    return {
      screenX: headX,
      screenY: Math.min(tipY, headY),
      tipX,
      tipY,
      ndcZ: tipNdc.z,
    };
  },


  _raycastPinAtClient(clientX, clientY) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) return null;

    // In 3D Sliced mode (when CAD model meshes are hidden), raycast analytically onto visible extruded beads (<2ms!)
    if ((this.view3dMode === 'sliced' || this.view3dMode === 'overlay') && this.slice3d && !this.modelRoot.visible) {
      const mv = this.pickSliceMoveAtClient(clientX, clientY);
      if (!mv) return null;
      const src = this._layerSource(mv.layerIdx);
      const lay = src?.lay;
      const segAbs = (src?.start || 0) + Math.max(0, (mv.segInLayer || 1) - 1);
      const fi = src?.attrs?.[segAbs * 4];
      const featName = this.slice3d.hdr.feat_names?.[fi] || 'Extrusion';
      const p = mv.worldPt.clone();
      p.y += (lay?.height || 0.2) * 0.5;
      const wn = new THREE.Vector3(0, 1, 0);
      return {
        mode: 'print',
        layer: mv.layer,
        seg_in_layer: mv.segInLayer,
        part_id: null,
        part_name: featName,
        side: '',
        title: `L${mv.layer} · ${featName}`,
        x: +p.x.toFixed(2),
        y: +(-p.z).toFixed(2),
        z: +p.y.toFixed(2),
        nx: 0,
        ny: 0,
        nz: 1,
        screenX: clientX,
        screenY: clientY,
        worldPoint: p,
        worldNormal: wn,
      };
    }

    this._raycaster.setFromCamera(this._ndcFromClient(clientX, clientY), this.camera);
    const hits = this._raycastPartsFast();
    if (!hits.length) return null;
    const d0 = hits[0].distance;
    const near = [];
    const seen = new Set();
    for (const h of hits) {
      if (h.distance - d0 > 0.25) break;
      const id = h.object.userData.partId;
      if (!seen.has(id)) {
        seen.add(id);
        const sz = h.object.geometry?.boundingBox?.getSize(new THREE.Vector3());
        const vol = sz ? (sz.x * sz.y * sz.z) : 1e9;
        near.push({ hit: h, pid: id, vol });
      }
    }
    near.sort((a, b) => a.vol - b.vol);
    const hit = near[0].hit;
    const pid = near[0].pid;
    const rec = this.partMeshes.get(pid);
    const rawName = rec?.meta?.name || pid;
    const cleanName = this._cleanPartName(rawName);
    const wn = this._hitWorldNormal(hit, this._raycaster.ray.direction);
    const side = this._describeHitSide(hit, this._raycaster.ray.direction, wn);
    const title = side ? `${side} of ${cleanName}` : cleanName;
    const p = hit.point;
    return {
      mode: this.buildPlateMode ? 'print' : 'assembly',
      part_id: pid,
      part_name: rawName,
      side,
      title,
      x: +p.x.toFixed(2),
      y: +(-p.z).toFixed(2),
      z: +p.y.toFixed(2),
      nx: +wn.x.toFixed(3),
      ny: +(-wn.z).toFixed(3),
      nz: +wn.y.toFixed(3),
      screenX: clientX,
      screenY: clientY,
      worldPoint: p.clone(),
      worldNormal: wn,
    };
  },

  _placePreviewPin(worldPt, worldNormal = null, hoverLift = 0, showSurfaceAnchor = true) {
    const dist = this.camera.position.distanceTo(worldPt);
    const s = this._pinScaleForDist(dist);
    this.previewPinMesh.position.copy(worldPt);
    this._applyPinNormal(this.previewPinMesh, worldNormal);
    this.previewPinMesh.scale.setScalar(s);
    const ud = this.previewPinMesh.userData;
    if (ud.pinBody) {
      ud.pinBody.position.y = hoverLift;
      ud.pinBody.scale.set(1, 1, 1);
    }
    if (ud.crosshair) ud.crosshair.visible = showSurfaceAnchor;
    if (ud.shadow) ud.shadow.visible = showSurfaceAnchor;
    this.previewPinMesh.visible = true;
    this.markDirty(2);
    return s;
  },

  previewPinAtClient(clientX, clientY, showMesh = true) {
    const info = this._raycastPinAtClient(clientX, clientY);
    if (info && showMesh) {
      this._pinDropAnim = null;
      const s = this._placePreviewPin(info.worldPoint, info.worldNormal, 2.5, true);
      const head = this._pinHeadScreenPos(info.worldPoint, info.worldNormal, s, 2.5);
      info.overModel = true;
      info.headScreenX = head.screenX;
      info.headScreenY = head.screenY;
      return info;
    }
    if (showMesh) {
      // Keep the shiny 3D pushpin visible floating in 3D space even when not over a model!
      this._pinDropAnim = null;
      this._raycaster.setFromCamera(this._ndcFromClient(clientX, clientY), this.camera);
      const camDir = new THREE.Vector3();
      this.camera.getWorldDirection(camDir);
      const camPlane = new THREE.Plane().setFromNormalAndCoplanarPoint(camDir, this.controls.target);
      const airPt = new THREE.Vector3();
      if (!this._raycaster.ray.intersectPlane(camPlane, airPt)) {
        const dist = Math.max(40, this.camera.position.distanceTo(this.controls.target));
        this._raycaster.ray.at(dist, airPt);
      }
      // Subtle classic tilted pushpin posture in mid-air (tilted right & up relative to screen)
      const camRight = new THREE.Vector3(1, 0, 0).applyQuaternion(this.camera.quaternion);
      const camUp = new THREE.Vector3(0, 1, 0).applyQuaternion(this.camera.quaternion);
      const airNorm = camUp.clone().multiplyScalar(0.92).addScaledVector(camRight, 0.34).addScaledVector(camDir, -0.18).normalize();
      const s = this._placePreviewPin(airPt, airNorm, 0.0, false);
      const head = this._pinHeadScreenPos(airPt, airNorm, s, 0.0);
      return {
        overModel: false,
        title: 'Drop on model',
        headScreenX: head.screenX,
        headScreenY: head.screenY,
      };
    }
    this.previewPinMesh.visible = false;
    this.markDirty(2);
    return info;
  },

  pickPinAtClient(clientX, clientY, { animateDrop = true } = {}) {
    const info = this._raycastPinAtClient(clientX, clientY);
    if (info) {
      const s = this._placePreviewPin(info.worldPoint, info.worldNormal, animateDrop ? 2.8 : 0, true);
      if (animateDrop) {
        this._pinDropAnim = { t0: performance.now(), dur: 220, h0: 2.8 };
      } else {
        this._pinDropAnim = null;
      }
      const anchor = this._pinHeadScreenPos(info.worldPoint, info.worldNormal, s, 0);
      info.screenX = anchor.screenX;
      info.screenY = anchor.screenY;
      info.tipX = anchor.tipX;
      info.tipY = anchor.tipY;
    } else {
      this._pinDropAnim = null;
      this.previewPinMesh.visible = false;
    }
    return info;
  },

  showPreviewPin(pin, { animateDrop = true } = {}) {
    if (!pin || pin.x == null || pin.y == null || pin.z == null) return null;
    const wp = this._pinWorldPos(pin);
    const wn = this._pinWorldNormal(pin);
    const s = this._placePreviewPin(wp, wn, animateDrop ? 2.8 : 0, true);
    if (animateDrop) {
      this._pinDropAnim = { t0: performance.now(), dur: 220, h0: 2.8 };
    } else {
      this._pinDropAnim = null;
    }
    return this._pinHeadScreenPos(wp, wn, s, 0);
  },

  pickPinOnPart(partId, { animateDrop = true } = {}) {
    const rec0 = this.partMeshes.get(partId);
    if (!rec0) return null;
    const oid0 = rec0.meta?.object_id != null ? String(rec0.meta.object_id) : null;
    const targets = [];
    const box = new THREE.Box3();
    for (const [sid, rec] of this.partMeshes) {
      if (!rec.mesh.visible) continue;
      if (sid === partId || (oid0 != null && String(rec.meta?.object_id ?? '') === oid0)) {
        rec.mesh.updateMatrixWorld();
        targets.push(rec.mesh);
        box.expandByObject(rec.mesh);
      }
    }
    if (!targets.length || box.isEmpty()) return null;
    const cx = (box.min.x + box.max.x) * 0.5;
    const cz = (box.min.z + box.max.z) * 0.5;
    let wp = new THREE.Vector3(cx, box.max.y, cz);
    let wn = new THREE.Vector3(0, 1, 0);
    let hitPid = partId;
    this._raycaster.set(new THREE.Vector3(cx, box.max.y + 10, cz), new THREE.Vector3(0, -1, 0));
    const hits = this._raycaster.intersectObjects(targets, false);
    if (hits.length > 0) {
      const h = hits[0];
      wp = h.point.clone();
      hitPid = h.object.userData.partId || partId;
      if (h.face) {
        wn = h.face.normal.clone().transformDirection(h.object.matrixWorld).normalize();
        if (wn.y < 0) wn.negate();
      }
    }
    const s = this._placePreviewPin(wp, wn, animateDrop ? 2.8 : 0, true);
    if (animateDrop) {
      this._pinDropAnim = { t0: performance.now(), dur: 220, h0: 2.8 };
    } else {
      this._pinDropAnim = null;
    }
    const anchor = this._pinHeadScreenPos(wp, wn, s, 0);
    const metaRec = this.partMeshes.get(hitPid) || rec0;
    const rawName = metaRec?.meta?.name || hitPid;
    const cleanName = rawName.replace(/\.step$/i, '').replace(/[_-]+/g, ' ').trim();
    return {
      mode: this.buildPlateMode ? 'print' : 'assembly',
      part_id: hitPid,
      part_name: rawName,
      side: 'Top',
      title: cleanName ? `Top of ${cleanName}` : rawName,
      x: +wp.x.toFixed(2),
      y: +(-wp.z).toFixed(2),
      z: +wp.y.toFixed(2),
      nx: +wn.x.toFixed(3),
      ny: +(-wn.z).toFixed(3),
      nz: +wn.y.toFixed(3),
      screenX: anchor.screenX,
      screenY: anchor.screenY,
      tipX: anchor.tipX,
      tipY: anchor.tipY,
    };
  },

  clearPinPreview() {
    this._pinDropAnim = null;
    this.previewPinMesh.visible = false;
    this.markDirty(2);
  },

  _pinWorldPos(pin) {
    return new THREE.Vector3(pin.x, pin.z, -pin.y);
  },

  _pinWorldNormal(pin) {
    if (pin && pin.nx != null && pin.ny != null && pin.nz != null) {
      const v = new THREE.Vector3(pin.nx, pin.nz, -pin.ny);
      if (v.lengthSq() > 0.01) return v.normalize();
    }
    return new THREE.Vector3(0, 1, 0);
  },

  projectPinToClient(pin) {
    if (!pin || pin.x == null || pin.y == null || pin.z == null) return null;
    const wp = this._pinWorldPos(pin);
    const wn = this._pinWorldNormal(pin);
    const s = this._pinScaleForDist(this.camera.position.distanceTo(wp));
    const anchor = this._pinHeadScreenPos(wp, wn, s);
    const rect = this.renderer.domElement.getBoundingClientRect();
    const inView = anchor.ndcZ >= -1 && anchor.ndcZ <= 1
      && anchor.screenX >= rect.left + 24 && anchor.screenX <= rect.right - 24
      && anchor.screenY >= rect.top + 24 && anchor.screenY <= rect.bottom - 24;
    return {
      screenX: anchor.screenX,
      screenY: anchor.screenY,
      tipX: anchor.tipX,
      tipY: anchor.tipY,
      inView,
      ndcZ: anchor.ndcZ,
    };
  },

  _hitPinAtClient(clientX, clientY, maxPx = 22) {
    if (!this.pinGroup.children.length) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) return null;
    this.camera.updateMatrixWorld();
    let best = null;
    let bestScore = Infinity;
    const vTip = new THREE.Vector3();
    const vHead = new THREE.Vector3();
    for (const m of this.pinGroup.children) {
      if (!m.visible) continue;
      const pin = m.userData?.pin;
      if (!pin) continue;
      const n = m.userData?.normal || this._pinUpVec;
      const s = m.scale.x || 1;
      vTip.copy(m.position).project(this.camera);
      vHead.copy(m.position).addScaledVector(n, 5.1 * s).project(this.camera);
      if (vTip.z < -1 || vTip.z > 1) continue;
      const tx = rect.left + (vTip.x * 0.5 + 0.5) * rect.width;
      const ty = rect.top + (-vTip.y * 0.5 + 0.5) * rect.height;
      const hx = rect.left + (vHead.x * 0.5 + 0.5) * rect.width;
      const hy = rect.top + (-vHead.y * 0.5 + 0.5) * rect.height;
      const pxDist = Math.sqrt(pointToSegDistSq2D(clientX, clientY, tx, ty, hx, hy));
      if (pxDist <= maxPx) {
        const camDist = this.camera.position.distanceTo(m.position);
        const score = pxDist * 0.25 + camDist * 0.01;
        if (score < bestScore) {
          bestScore = score;
          const anchor = this._pinHeadScreenPos(m.position, n, s);
          best = { pin, mesh: m, screenX: anchor.screenX, screenY: anchor.screenY };
        }
      }
    }
    return best;
  },

  _updatePinScales() {
    const inSliced = (this.view3dMode === 'sliced' || this.view3dMode === 'overlay') && !!this.slice3d;
    const activeLay = inSliced ? (this.slice3d.hdr.layers?.[this.slice3d.layerIdx]?.layer ?? null) : null;
    const minLay = inSliced ? (this.slice3d.hdr.layers?.[this.slice3d.minLayerIdx || 0]?.layer ?? null) : null;
    const activeOnly = inSliced && this.slice3d?.belowMode === 'single';

    for (const m of this.pinGroup.children) {
      const ud = m.userData;
      const pin = ud?.pin;
      if (this._movingPinId && pin?.id === this._movingPinId) {
        m.visible = false;
        continue;
      }
      if (inSliced && activeLay != null && pin?.layer != null) {
        if (pin.layer > activeLay || (minLay != null && pin.layer < minLay) || (activeOnly && pin.layer !== activeLay)) {
          m.visible = false;
          continue;
        }
        m.visible = true;
        const isBelow = pin.layer < activeLay;
        if (ud.headMat) {
          const wantOp = isBelow ? 0.42 : 1.0;
          if (ud.headMat.opacity !== wantOp) {
            ud.headMat.opacity = wantOp;
            ud.headMat.transparent = isBelow;
            ud.headMat.needsUpdate = true;
          }
        }
        if (ud.needleMat) {
          const wantOp = isBelow ? 0.38 : 1.0;
          if (ud.needleMat.opacity !== wantOp) {
            ud.needleMat.opacity = wantOp;
            ud.needleMat.transparent = isBelow;
            ud.needleMat.needsUpdate = true;
          }
        }
        if (ud.crosshair) ud.crosshair.visible = !isBelow;
        if (ud.ghostHead) ud.ghostHead.visible = true;
        if (ud.ghostNeedle) ud.ghostNeedle.visible = true;
      } else {
        m.visible = true;
        if (ud.headMat && ud.headMat.opacity !== 1.0) {
          ud.headMat.opacity = 1.0;
          ud.headMat.transparent = false;
          ud.headMat.needsUpdate = true;
        }
        if (ud.needleMat && ud.needleMat.opacity !== 1.0) {
          ud.needleMat.opacity = 1.0;
          ud.needleMat.transparent = false;
          ud.needleMat.needsUpdate = true;
        }
        if (ud.crosshair) ud.crosshair.visible = true;
        if (ud.ghostHead) ud.ghostHead.visible = true;
        if (ud.ghostNeedle) ud.ghostNeedle.visible = true;
      }

      const baseN = ud.baseNormal || this._pinUpVec;
      if (ud.normal !== baseN) {
        m.quaternion.setFromUnitVectors(this._pinUpVec, baseN);
        ud.normal = baseN;
      }

      const dist = this.camera.position.distanceTo(m.position);
      const base = this._pinScaleForDist(dist);
      m.scale.setScalar(base);
      if (ud.ring) {
        ud.ring.visible = false;
      }
    }
    if (this.previewPinMesh && this.previewPinMesh.visible) {
      const dist = this.camera.position.distanceTo(this.previewPinMesh.position);
      this.previewPinMesh.scale.setScalar(this._pinScaleForDist(dist));
    }
  },

  setActivePin(pinId) {
    this._activePinId = pinId || null;
    this.markDirty(2);
  },

  clearMovingPin() {
    if (!this._movingPinId) return;
    this._movingPinId = null;
    this._updatePinScales();
    this.markDirty(2);
  },

  zoomToPin(pin, spanMm = 18, animate = true) {
    if (!pin || pin.x == null || pin.y == null || pin.z == null) return;
    const target = this._pinWorldPos(pin);
    const dir = this.camera.position.clone().sub(this.controls.target);
    if (dir.lengthSq() < 1e-4) dir.set(0.65, 0.72, 0.65);
    dir.normalize();
    const hVis1 = Math.max(5, spanMm) * 0.62;
    this._startSphericalAnim({ target1: target, dir1: dir, fov1: this.camera.fov, hVis1, dur: 320, animate });
    this._showPivotDot(target, 700);
  },

  focusPin(pin, onDone) {
    if (!pin || pin.x == null || pin.y == null || pin.z == null) {
      if (onDone) onDone(null);
      return;
    }
    const proj = this.projectPinToClient(pin);
    if (proj && proj.inView) {
      if (onDone) onDone(proj);
      return;
    }
    const target = this._pinWorldPos(pin);
    const dir = this.camera.position.clone().sub(this.controls.target);
    if (dir.lengthSq() < 1) dir.set(1, 0.8, 1);
    const dist = THREE.MathUtils.clamp(dir.length(), 45, 220);
    dir.normalize();
    const nextPos = target.clone().addScaledVector(dir, dist);
    this._anim = {
      t0: performance.now(), dur: 260,
      p0: this.camera.position.clone(), p1: nextPos,
      c0: this.controls.target.clone(), c1: target,
      onDone: () => { if (onDone) onDone(this.projectPinToClient(pin)); },
    };
    this.markDirty(3);
  },

  setPins(pins) {
    for (const ch of this.pinGroup.children) {
      this._disposeObject3D(ch, { disposeGeos: false });
    }
    this.pinGroup.clear();
    for (const pin of pins || []) {
      if ((pin.mode !== 'assembly' && pin.mode !== 'print') || pin.x == null || pin.y == null || pin.z == null) continue;
      const col = pin.author === 'agent' ? 0x22c55e : 0xd92626;
      const m = this._create3DPin(col, { isPreview: false });
      m.position.copy(this._pinWorldPos(pin));
      this._applyPinNormal(m, this._pinWorldNormal(pin));
      m.userData.pin = pin;
      this.pinGroup.add(m);
    }
    this._updatePinScales();
    this.markDirty(2);
  }

};
