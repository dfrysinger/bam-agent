// 3D Assembly Color Studio — Three.js PBR studio viewport supporting Bambu .3mf, .stl,
// STL directories, .obj, and .glb/.gltf with live filament finishes, explode slider,
// click-to-select parts, 3D shared pins, and pixel-exact live canvas capture.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const DEFAULT_FINISHES = {
  matte:       { roughness: 0.82, metalness: 0.02, clearcoat: 0.00, opacity: 1.0 },
  satin:       { roughness: 0.48, metalness: 0.04, clearcoat: 0.12, opacity: 1.0 },
  gloss:       { roughness: 0.24, metalness: 0.05, clearcoat: 0.45, opacity: 1.0 },
  silk:        { roughness: 0.26, metalness: 0.45, clearcoat: 0.55, opacity: 1.0 },
  metal:       { roughness: 0.34, metalness: 0.65, clearcoat: 0.25, opacity: 1.0 },
  sparkle:     { roughness: 0.38, metalness: 0.32, clearcoat: 0.30, opacity: 1.0 },
  wood:        { roughness: 0.86, metalness: 0.00, clearcoat: 0.00, opacity: 1.0 },
  translucent: { roughness: 0.22, metalness: 0.02, clearcoat: 0.35, opacity: 0.68 },
  tpu:         { roughness: 0.62, metalness: 0.02, clearcoat: 0.08, opacity: 1.0 },
};

// CAD & 3MF use Z-up; Three.js uses Y-up -> map (x, y, z)_cad -> (x, z, -y)_three
const Z_UP_TO_Y_UP = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);

export class AssemblyView {
  constructor(host, callbacks) {
    this.host = host;
    this.cb = callbacks;
    this.finishPresets = DEFAULT_FINISHES;
    this.meta = null;
    this.partMeshes = new Map();     // part_id -> { mesh, basePos, dir, meta }
    this.selectedPartId = null;
    this.explodeAmt = 0;
    this.pinMode = false;
    this.pinGroup = new THREE.Group();
    this._raycaster = new THREE.Raycaster();
    this._pointerDown = null;

    // Renderer (preserveDrawingBuffer not needed because we render right before toBlob!)
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    host.appendChild(this.renderer.domElement);

    // Scene & Camera
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x161920);
    this.camera = new THREE.PerspectiveCamera(38, 1, 0.2, 5000);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.addEventListener('end', () => {
      this.cb.onCameraChange(this.getCameraState());
    });

    // Studio 3-point lighting + subtle hemisphere ambient
    const hemi = new THREE.HemisphereLight(0xf2f6ff, 0x262b34, 0.72);
    this.scene.add(hemi);

    const key = new THREE.DirectionalLight(0xfff5e8, 1.55);
    key.position.set(140, 220, 160);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.bias = -0.0005;
    key.shadow.camera.near = 10;
    key.shadow.camera.far = 900;
    const d = 220;
    key.shadow.camera.left = -d; key.shadow.camera.right = d;
    key.shadow.camera.top = d; key.shadow.camera.bottom = -d;
    this.scene.add(key);
    this.keyLight = key;

    const fill = new THREE.DirectionalLight(0xdcebff, 0.65);
    fill.position.set(-180, 110, -80);
    this.scene.add(fill);

    const rim = new THREE.DirectionalLight(0xffffff, 0.7);
    rim.position.set(0, 120, -220);
    this.scene.add(rim);

    // Ground plane + build-plate reference grid
    const groundGeo = new THREE.PlaneGeometry(800, 800);
    const groundMat = new THREE.ShadowMaterial({ opacity: 0.34 });
    this.ground = new THREE.Mesh(groundGeo, groundMat);
    this.ground.rotation.x = -Math.PI / 2;
    this.ground.receiveShadow = true;
    this.scene.add(this.ground);

    this.grid = new THREE.GridHelper(256, 16, 0x394252, 0x252b36);
    this.grid.position.y = 0.02;
    this.scene.add(this.grid);

    this.modelRoot = new THREE.Group();
    this.scene.add(this.modelRoot);
    this.scene.add(this.pinGroup);

    this._bindEvents();
    this._animate();
  }

  _bindEvents() {
    const dom = this.renderer.domElement;
    dom.addEventListener('pointerdown', (e) => {
      if (e.button === 0) this._pointerDown = [e.clientX, e.clientY];
    });
    dom.addEventListener('pointerup', (e) => {
      if (e.button !== 0 || !this._pointerDown) return;
      const dist = Math.hypot(e.clientX - this._pointerDown[0], e.clientY - this._pointerDown[1]);
      this._pointerDown = null;
      if (dist > 5) return; // dragged to orbit
      const rect = dom.getBoundingClientRect();
      const ndc = new THREE.Vector2(
        ((e.clientX - rect.left) / rect.width) * 2 - 1,
        -((e.clientY - rect.top) / rect.height) * 2 + 1
      );
      this._raycaster.setFromCamera(ndc, this.camera);
      const meshes = [...this.partMeshes.values()].map((x) => x.mesh).filter((m) => m.visible);
      const hits = this._raycaster.intersectObjects(meshes, false);
      if (hits.length > 0) {
        const hit = hits[0];
        const pid = hit.object.userData.partId;
        if (this.pinMode) {
          const p = hit.point;
          this.cb.onDropPin({
            mode: 'assembly', part_id: pid,
            x: +p.x.toFixed(2), y: +(-p.z).toFixed(2), z: +p.y.toFixed(2),
          });
        } else {
          this.selectPart(pid);
          this.cb.onSelectPart(pid);
        }
      } else if (!this.pinMode) {
        this.selectPart(null);
        this.cb.onSelectPart(null);
      }
    });
  }

  _animate() {
    requestAnimationFrame(() => this._animate());
    if (this.host.classList.contains('hidden')) return;
    this.resize();
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }

  resize() {
    const w = this.host.clientWidth || 800;
    const h = this.host.clientHeight || 600;
    if (this.renderer.domElement.width !== Math.round(w * this.renderer.getPixelRatio())
        || this.renderer.domElement.height !== Math.round(h * this.renderer.getPixelRatio())) {
      this.renderer.setSize(w, h, false);
      this.camera.aspect = w / Math.max(1, h);
      this.camera.updateProjectionMatrix();
    }
  }

  _clearModel() {
    for (const { mesh } of this.partMeshes.values()) {
      mesh.geometry?.dispose();
      mesh.material?.dispose();
    }
    this.partMeshes.clear();
    this.modelRoot.clear();
    this.selectedPartId = null;
  }

  _makeMaterial(hex, finishName) {
    const p = this.finishPresets[finishName] || this.finishPresets.satin;
    const mat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(hex || '#888888'),
      roughness: p.roughness,
      metalness: p.metalness,
      clearcoat: p.clearcoat || 0,
      clearcoatRoughness: 0.25,
      transparent: (p.opacity ?? 1.0) < 0.99,
      opacity: p.opacity ?? 1.0,
      side: THREE.DoubleSide,
    });
    return mat;
  }

  async loadAssembly(meta, palette) {
    this._clearModel();
    this.meta = meta;
    if (meta.format === 'gltf') {
      await this._loadGltf(palette);
      return;
    }

    // Center X/Y around origin and rest bottom Z on y=0
    const [minx, miny, minz, maxx, maxy, maxz] = meta.bbox;
    const cx = (minx + maxx) / 2;
    const cy = (miny + maxy) / 2;
    const cz = minz;
    const asmCenterYUp = new THREE.Vector3(0, (maxz - minz) / 2, 0);

    const loads = meta.parts.map(async (p) => {
      const r = await fetch(`/api/assembly/mesh/${encodeURIComponent(p.id)}`);
      if (!r.ok) return;
      const ab = await r.arrayBuffer();
      const dv = new DataView(ab);
      const nVerts = dv.getUint32(0, true);
      const nIdxs = dv.getUint32(4, true);
      const posArr = new Float32Array(ab, 8, nVerts * 3);
      // Shift to centered origin and rotate Z-up -> Y-up
      const centered = new Float32Array(nVerts * 3);
      for (let i = 0; i < nVerts * 3; i += 3) {
        centered[i] = posArr[i] - cx;
        centered[i + 1] = posArr[i + 2] - cz;
        centered[i + 2] = -(posArr[i + 1] - cy);
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(centered, 3));
      if (nIdxs > 0) {
        const idxArr = new Uint32Array(ab, 8 + nVerts * 12, nIdxs);
        geo.setIndex(new THREE.BufferAttribute(idxArr, 1));
      }
      geo.computeVertexNormals();
      geo.computeBoundingBox();

      const pal = palette?.[p.id] || {};
      const mat = this._makeMaterial(pal.hex || p.color_hex, pal.finish || p.finish);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.userData.partId = p.id;
      this.modelRoot.add(mesh);

      const pCenter = new THREE.Vector3();
      geo.boundingBox.getCenter(pCenter);
      const dir = pCenter.clone().sub(asmCenterYUp);
      if (dir.lengthSq() < 1e-4) dir.set(0, 1, 0);
      else dir.normalize();
      this.partMeshes.set(p.id, { mesh, basePos: new THREE.Vector3(0, 0, 0), dir, meta: p });
    });

    await Promise.all(loads);
    this.fitCamera('iso');
  }

  async _loadGltf(palette) {
    const loader = new GLTFLoader();
    const gltf = await loader.loadAsync('/api/assembly/gltf');
    const root = gltf.scene;
    const box = new THREE.Box3().setFromObject(root);
    const center = new THREE.Vector3();
    box.getCenter(center);
    root.position.set(-center.x, -box.min.y, -center.z);
    this.modelRoot.add(root);

    const discovered = [];
    let idx = 0;
    const asmCenter = new THREE.Vector3(0, (box.max.y - box.min.y) / 2, 0);
    root.traverse((obj) => {
      if (!obj.isMesh) return;
      idx += 1;
      const pid = `gltf_${idx}_${(obj.name || 'mesh').replace(/[^a-zA-Z0-9_-]+/g, '_')}`;
      obj.castShadow = true;
      obj.receiveShadow = true;
      obj.userData.partId = pid;
      const hex = '#' + (obj.material?.color ? obj.material.color.getHexString().toUpperCase() : '888888');
      const pal = palette?.[pid];
      obj.material = this._makeMaterial(pal?.hex || hex, pal?.finish || 'satin');
      const mbox = new THREE.Box3().setFromObject(obj);
      const mc = new THREE.Vector3();
      mbox.getCenter(mc);
      const dir = mc.clone().sub(asmCenter);
      if (dir.lengthSq() < 1e-4) dir.set(0, 1, 0);
      else dir.normalize();
      const rec = { id: pid, name: obj.name || `Part ${idx}`, color_hex: hex, finish: 'satin' };
      this.partMeshes.set(pid, { mesh: obj, basePos: obj.position.clone(), dir, meta: rec });
      discovered.push(rec);
    });
    this.meta.parts = discovered;
    this.cb.onPartsDiscovered(discovered);
    this.fitCamera('iso');
  }

  fitCamera(preset = 'iso') {
    const box = new THREE.Box3().setFromObject(this.modelRoot);
    if (box.isEmpty()) return;
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(center);
    const radius = Math.max(10, size.length() * 0.5);
    const dist = radius / Math.sin(THREE.MathUtils.degToRad(this.camera.fov / 2)) * 1.15;

    let offset = new THREE.Vector3(0.75, 0.58, 0.85);
    if (preset === 'front') offset = new THREE.Vector3(0, 0.18, 1);
    else if (preset === 'top') offset = new THREE.Vector3(0, 1, 0.02);
    else if (preset === 'side') offset = new THREE.Vector3(1, 0.18, 0);
    offset.normalize().multiplyScalar(dist);

    this.camera.position.copy(center).add(offset);
    this.controls.target.copy(center);
    this.camera.near = Math.max(0.1, dist / 400);
    this.camera.far = Math.max(2000, dist * 12);
    this.camera.updateProjectionMatrix();
    this.controls.update();
    this.cb.onCameraChange(this.getCameraState());
  }

  getCameraState() {
    return {
      pos: this.camera.position.toArray().map((v) => +v.toFixed(2)),
      target: this.controls.target.toArray().map((v) => +v.toFixed(2)),
      fov: this.camera.fov,
    };
  }

  setCameraState(cam) {
    if (!cam) return;
    if (Array.isArray(cam.pos) && cam.pos.length === 3) {
      this.camera.position.set(cam.pos[0], cam.pos[1], cam.pos[2]);
    }
    if (Array.isArray(cam.target) && cam.target.length === 3) {
      this.controls.target.set(cam.target[0], cam.target[1], cam.target[2]);
    }
    if (cam.fov) {
      this.camera.fov = cam.fov;
      this.camera.updateProjectionMatrix();
    }
    this.controls.update();
  }

  selectPart(pid) {
    this.selectedPartId = pid;
    for (const [id, rec] of this.partMeshes.entries()) {
      rec.mesh.material.emissive.setHex(id === pid ? 0x1e3c5c : 0x000000);
    }
  }

  applyPalette(palette) {
    if (!palette) return;
    for (const [pid, spec] of Object.entries(palette)) {
      const rec = this.partMeshes.get(pid);
      if (!rec) continue;
      const mat = rec.mesh.material;
      if (spec.hex) mat.color.set(spec.hex);
      const fin = this.finishPresets[spec.finish] || this.finishPresets.satin;
      mat.roughness = fin.roughness;
      mat.metalness = fin.metalness;
      mat.clearcoat = fin.clearcoat || 0;
      mat.opacity = fin.opacity ?? 1.0;
      mat.transparent = mat.opacity < 0.99;
      mat.needsUpdate = true;
    }
  }

  setExplode(fraction) {
    this.explodeAmt = fraction;
    const box = new THREE.Box3().setFromObject(this.modelRoot);
    const span = Math.max(40, box.isEmpty() ? 100 : box.getSize(new THREE.Vector3()).length() * 0.45);
    for (const rec of this.partMeshes.values()) {
      rec.mesh.position.copy(rec.basePos).addScaledVector(rec.dir, fraction * span);
    }
  }

  setHiddenParts(hiddenList) {
    const set = new Set(hiddenList || []);
    for (const [id, rec] of this.partMeshes.entries()) {
      rec.mesh.visible = !set.has(id);
    }
  }

  setPins(pins) {
    this.pinGroup.clear();
    const geo = new THREE.SphereGeometry(2.2, 16, 16);
    for (const pin of pins || []) {
      if (pin.mode !== 'assembly' || pin.x == null || pin.y == null || pin.z == null) continue;
      const mat = new THREE.MeshBasicMaterial({ color: pin.author === 'agent' ? 0x38d37b : 0x3da5ff });
      const m = new THREE.Mesh(geo, mat);
      // Pin coords stored in CAD Z-up -> Three Y-up
      m.position.set(pin.x, pin.z, -pin.y);
      this.pinGroup.add(m);
    }
  }

  capturePngBlob() {
    this.resize();
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
    return new Promise((resolve) => this.renderer.domElement.toBlob((b) => resolve(b), 'image/png'));
  }
}
