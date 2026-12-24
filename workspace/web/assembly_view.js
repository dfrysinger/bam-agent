// 3D Assembly Color Studio — Three.js PBR studio viewport supporting Bambu .3mf, .stl,
// STL directories, .obj, and .glb/.gltf with live filament finishes, explode slider,
// click-to-select parts, 3D shared pins, and pixel-exact live canvas capture.

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { reportTelemetry, setTelemetryBreadcrumb, recordRenderFrame } from './telemetry.js';
import { expandRigidObjectIds, translateCameraTargetRigid } from './shared/utils.js';
import { makeJointCapGeometry, buildCreaseGeometry } from './three/bead_geometry.js';
import { pinLayerMethods } from './three/pin_layer.js';
import { sliceEngineMethods, SLICE_CUTAWAY_CONSTS } from './three/slice_engine.js';
import { bindViewportInput } from './three/viewport_input.js';
import { createBambuBuildPlate } from './three/bambu_plate.js';

const DEFAULT_FINISHES = {
  matte:       { roughness: 0.90, metalness: 0.00, clearcoat: 0.00, opacity: 1.0 },
  satin:       { roughness: 0.66, metalness: 0.00, clearcoat: 0.00, opacity: 1.0 },
  gloss:       { roughness: 0.34, metalness: 0.02, clearcoat: 0.30, opacity: 1.0 },
  silk:        { roughness: 0.28, metalness: 0.42, clearcoat: 0.45, opacity: 1.0 },
  metal:       { roughness: 0.36, metalness: 0.62, clearcoat: 0.20, opacity: 1.0 },
  sparkle:     { roughness: 0.44, metalness: 0.28, clearcoat: 0.20, opacity: 1.0 },
  wood:        { roughness: 0.92, metalness: 0.00, clearcoat: 0.00, opacity: 1.0 },
  translucent: { roughness: 0.26, metalness: 0.00, clearcoat: 0.25, opacity: 0.68 },
  tpu:         { roughness: 0.72, metalness: 0.00, clearcoat: 0.04, opacity: 1.0 },
};

const BACKDROPS = {
  studio: { bg: 0x343a46, gridA: 0x525c6e, gridB: 0x414957, shadowOp: 0.30 },
  light:  { bg: 0xd8dde6, gridA: 0xa4aebc, gridB: 0xc0c8d4, shadowOp: 0.22 },
  dark:   { bg: 0x161920, gridA: 0x394252, gridB: 0x252b36, shadowOp: 0.38 },
};

export class AssemblyView {
  constructor(host, callbacks, opts = {}) {
    this.host = host;
    this.cb = callbacks;
    this.meshBaseUrl = opts.meshBaseUrl || '/api/assembly/mesh';
    this.buildPlateMode = !!opts.buildPlateMode;
    this.finishPresets = DEFAULT_FINISHES;
    this.meta = null;
    this._loadGen = 0;
    this._backdropName = 'studio';
    this._modelBox = null;           // cached visible model Box3 for cutaway interior detection
    this._camCutting = false;        // true when camera inspection cutaway intersects uncut model bbox
    this._lastRenderTs = 0;
    this._disposed = false;
    this._groundShadowOn = false;
    this._rafId = null;
    this._onWindowBlur = null;
    this.partMeshes = new Map();     // part_id -> { mesh, basePos, dir, meta, edgesGeo? }
    this.selectedPartId = null;
    this.selectedIds = new Set();
    this.selectionHelpers = new THREE.Group();
    // Shapr3D-style Fresnel silhouette glow + subtle surface sheen (works cleanly on curved fillets & dark bases, zero mesh spiderwebs!)
    this._selRimMat = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: new THREE.Color(0x4cb8ff) },
      },
      vertexShader: `
        varying vec3 vNormalV;
        varying vec3 vViewDir;
        void main() {
          vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
          vNormalV = normalize(normalMatrix * normal);
          vViewDir = normalize(-mvPos.xyz);
          gl_Position = projectionMatrix * mvPos;
        }
      `,
      fragmentShader: `
        uniform vec3 uColor;
        varying vec3 vNormalV;
        varying vec3 vViewDir;
        void main() {
          float ndotv = abs(dot(normalize(vNormalV), normalize(vViewDir)));
          float rim = pow(1.0 - clamp(ndotv, 0.0, 1.0), 2.0);
          float alpha = clamp(0.16 + rim * 0.78, 0.0, 0.90);
          gl_FragColor = vec4(uColor, alpha);
        }
      `,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      side: THREE.DoubleSide,
    });
    this.explodeAmt = 0;
    this.viewCubeEl = null;          // optional CSS 3D cube synced to camera orientation
    this.pinGroup = new THREE.Group();
    this.slice3dGroup = new THREE.Group();
    this.slice3dGroup.visible = false;
    this.slice3d = null;             // { hdr, coords, attrs, widths, mesh, bboxBox, colorMode, layerIdx }
    this.view3dMode = 'model';       // 'model' | 'sliced' | 'overlay'
    this.originOffset = { cx: 0, cy: 0, cz: 0 };
    this.sliceAlign = { dx: 0, dy: 0 };
    this.highlightedFinding = null;
    this.findingHighlightGroup = new THREE.Group();
    this.findingHighlightGroup.visible = false;
    this._ghostMat = new THREE.MeshPhysicalMaterial({
      color: 0xb8d4ff, roughness: 0.42, metalness: 0.0,
      transparent: true, opacity: 0.22, depthWrite: false, side: THREE.FrontSide,
    });
    this._activePinId = null;
    this._hoverPinId = null;
    this._movingPinId = null;
    this._raycaster = new THREE.Raycaster();
    this._touches = new Map();
    this._nav = null;                // single active gesture state: { mode: 'orbit'|'pan'|'pinch'|'taphold', ... }
    this._singleTapTimer = null;
    this._longPressTimer = null;
    this._longPressFired = false;
    this._holdPartId = null;
    this._holdPointerId = null;
    this._liveScaleOrigin = null;
    this._lastTap = { t: 0, x: 0, y: 0 };
    this._anim = null;               // smooth camera tween { t0, dur, p0, p1, c0, c1 }
    this._nozzleKeepVisibleAtEnd = false;
    this._nozzlePoseOverride = null; // optional { pos: [x,y,z], retracted: bool, forceVisible: bool }
    this._pivotHideTimer = null;
    this._dirtyFrames = 4;
    this._userCamSeq = 0;
    this._lastCamPos = new THREE.Vector3(NaN, NaN, NaN);
    this._lastCamTgt = new THREE.Vector3(NaN, NaN, NaN);
    this._lastCamFov = NaN;

    // Renderer (preserveDrawingBuffer not needed because we render right before toBlob!)
    // Cap pixel ratio at 1.5 on phones (vs 3x native) to keep WebGL VRAM well under iOS Safari's jetsam limit!
    const isMobScreen = typeof window !== 'undefined' && window.innerWidth <= 900;
    this._basePixelRatio = Math.min(window.devicePixelRatio || 1, isMobScreen ? 1.5 : 2);
    this._dragResRestoreTimer = null;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(this._basePixelRatio);
    this.renderer.domElement.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      reportTelemetry('webgl_context_lost', { view_mode: this.view3dMode });
    });
    this.renderer.domElement.addEventListener('webglcontextrestored', () => {
      reportTelemetry('webgl_context_restored', { view_mode: this.view3dMode });
      this.renderer.render(this.scene, this.camera);
    });
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    host.appendChild(this.renderer.domElement);

    // Scene & Camera (self-contained navigation controller — zero OrbitControls interference!)
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(BACKDROPS.studio.bg);
    this.camera = new THREE.PerspectiveCamera(38, 1, 0.2, 5000);
    this.camera.up.set(0, 1, 0);
    this.controls = { target: new THREE.Vector3(), update() {} };

    // Studio 3-point lighting + dynamic under-plate inspection lighting so inspecting layer 1
    // from beneath the build plate is crisp, bright, and true-to-color with a subtle glass-plate cue!
    const hemi = new THREE.HemisphereLight(0xf6f8fc, 0x555f73, 1.05);
    this.scene.add(hemi);

    const key = new THREE.DirectionalLight(0xfff7ec, 1.25);
    key.position.set(140, 220, 160);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.bias = -0.0002;
    key.shadow.normalBias = 0.35;
    key.shadow.camera.near = 10;
    key.shadow.camera.far = 900;
    const d = 220;
    key.shadow.camera.left = -d; key.shadow.camera.right = d;
    key.shadow.camera.top = d; key.shadow.camera.bottom = -d;
    this.scene.add(key);
    this.keyLight = key;

    const fill = new THREE.DirectionalLight(0xe4f0ff, 0.72);
    fill.position.set(-180, 130, -80);
    this.scene.add(fill);

    const rim = new THREE.DirectionalLight(0xffffff, 0.52);
    rim.position.set(0, 120, -220);
    this.scene.add(rim);

    // Subtle cool-white underside studio rig (ramps up smoothly when camera orbits beneath y = 0)
    this.underKeyLight = new THREE.DirectionalLight(0xeef5ff, 0.30);
    this.underKeyLight.position.set(-110, -210, 140);
    this.scene.add(this.underKeyLight);
    this.underFillLight = new THREE.DirectionalLight(0xfff6eb, 0.15);
    this.underFillLight.position.set(150, -140, -110);
    this.scene.add(this.underFillLight);

    // Ground plane + build-plate reference grid (slightly below y=0 so bottom chamfers never Z-fight)
    const groundGeo = new THREE.PlaneGeometry(800, 800);
    const groundMat = new THREE.ShadowMaterial({ opacity: BACKDROPS.studio.shadowOp });
    this.ground = new THREE.Mesh(groundGeo, groundMat);
    this.ground.rotation.x = -Math.PI / 2;
    this.ground.position.y = -0.15;
    this.ground.receiveShadow = true;
    this.ground.visible = false;
    this.scene.add(this.ground);

    this.grid = new THREE.GridHelper(256, 16, BACKDROPS.studio.gridA, BACKDROPS.studio.gridB);
    this.grid.position.y = -0.12;
    if (Array.isArray(this.grid.material)) {
      this.grid.material.forEach((m) => { m.transparent = true; m.opacity = 1.0; });
    } else if (this.grid.material) {
      this.grid.material.transparent = true;
      this.grid.material.opacity = 1.0;
    }
    this.scene.add(this.grid);

    if (this.buildPlateMode) {
      // Realistic procedural Bambu Lab 256×256 spring-steel plate (matches active bed_type & fades cleanly underneath)
      this.bambuPlate = createBambuBuildPlate('Textured PEI Plate');
      this.scene.add(this.bambuPlate.group);
      this.grid.visible = false; // silkscreen grid lives on the physical plate above; reference grid fades in underneath

      // P1S front-left 18x28 mm filament-cutter exclusion zone (CAD x:[0,18], y:[0,28] -> Three X:[-128,-110], Z:[100,128])
      // Styled identically to the 2D Prime Tower keep-out footprint (translucent pad + crisp border + 45° diagonal hatch)
      this.cutterZoneGroup = new THREE.Group();
      this._cutterAlert = false;
      const czFill = new THREE.Mesh(
        new THREE.PlaneGeometry(18, 28),
        new THREE.MeshBasicMaterial({ color: 0x6ea8f0, transparent: true, opacity: 0.18, side: THREE.DoubleSide, depthWrite: false })
      );
      czFill.rotation.x = -Math.PI / 2;
      czFill.position.set(-119, 0.02, 114);
      czFill.renderOrder = 212;
      const czEdgeVerts = new Float32Array([
        -128, 0.05, 100, -110, 0.05, 100,
        -110, 0.05, 100, -110, 0.05, 128,
        -110, 0.05, 128, -128, 0.05, 128,
        -128, 0.05, 128, -128, 0.05, 100,
      ]);
      const czEdgeGeo = new THREE.BufferGeometry();
      czEdgeGeo.setAttribute('position', new THREE.BufferAttribute(czEdgeVerts, 3));
      const czEdge = new THREE.LineSegments(czEdgeGeo, new THREE.LineBasicMaterial({ color: 0xb8d7ff, transparent: true, opacity: 0.88 }));
      czEdge.renderOrder = 214;
      const czHatchVerts = [];
      const czHw = 9.0, czHd = 14.0, czStep = 4.6;
      for (let c = -(czHw + czHd) + czStep; c < (czHw + czHd); c += czStep) {
        const xMin = Math.max(-czHw, c - czHd);
        const xMax = Math.min(czHw, c + czHd);
        if (xMax - xMin > 0.6) {
          czHatchVerts.push(-119 + xMin, 0.045, 114 + (xMin - c), -119 + xMax, 0.045, 114 + (xMax - c));
        }
      }
      const czHatchGeo = new THREE.BufferGeometry();
      czHatchGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(czHatchVerts), 3));
      const czHatch = new THREE.LineSegments(czHatchGeo, new THREE.LineBasicMaterial({ color: 0xb8d7ff, transparent: true, opacity: 0.30 }));
      czHatch.renderOrder = 213;
      this._cutterFillMat = czFill.material;
      this._cutterEdgeMat = czEdge.material;
      this._cutterHatchMat = czHatch.material;
      this.cutterZoneGroup.add(czFill, czHatch, czEdge);
      this.scene.add(this.cutterZoneGroup);

      // 3D Prime Tower preview group (shown in Model view on multi-color plates when enabled)
      this.primeTowerGroup = new THREE.Group();
      this.primeTowerGroup.visible = false;
      this._primeTowerData = null;
      this._primeTowerAlert = false;
      this._ptFillMat = null;
      this._ptEdgeMat = null;
      this._ptBrimFillMat = null;
      this._ptBrimEdgeMat = null;
      this._pt3dAlertGroup = null;
      this._violSurfaceMat = null;
      this._violOverlayMeshes = []; // [{ sid, mesh }] sharing rec.mesh.geometry (NEVER dispose shared geo!)
      this._violTargetKey = null;
      this._violEdgeGroup = null;
      this.scene.add(this.primeTowerGroup);

      // 3D red violation highlight group & compact duplicate ghost preview group
      this.violationGroup = new THREE.Group();
      this.ghostGroup = new THREE.Group();
      this.scene.add(this.violationGroup);
      this.scene.add(this.ghostGroup);
    }

    this.modelRoot = new THREE.Group();
    this.scene.add(this.modelRoot);
    this.scene.add(this.slice3dGroup);
    this.scene.add(this.findingHighlightGroup);
    this.scene.add(this.selectionHelpers);
    this.scene.add(this.pinGroup);

    // Subtle light-gray 3D crosshair shown briefly at the active pivot/zoom point
    const chVerts = new Float32Array([
      -1, 0, 0,  1, 0, 0,
       0,-1, 0,  0, 1, 0,
       0, 0,-1,  0, 0, 1,
    ]);
    const pGeo = new THREE.BufferGeometry();
    pGeo.setAttribute('position', new THREE.BufferAttribute(chVerts, 3));
    const pMat = new THREE.LineBasicMaterial({
      color: 0xc2cbd6, transparent: true, opacity: 0.72, depthTest: false,
    });
    this.pivotDot = new THREE.LineSegments(pGeo, pMat);
    this.pivotDot.renderOrder = 999;
    this.pivotDot.visible = false;
    this.scene.add(this.pivotDot);

    // Compact studio softbox PMREM envMap used ONLY on the glossy 3D pushpins (keeps PLA & slicer lighting untouched!)
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const envScene = new THREE.Scene();
    envScene.background = new THREE.Color(0x283140);
    const addSoftbox = (col, pos, w, h) => {
      const m = new THREE.Mesh(
        new THREE.PlaneGeometry(w, h),
        new THREE.MeshBasicMaterial({ color: col, side: THREE.DoubleSide })
      );
      m.position.set(pos[0], pos[1], pos[2]);
      m.lookAt(0, 0, 0);
      envScene.add(m);
    };
    addSoftbox(0xffffff, [ 8, 14,  8], 18, 18); // crisp overhead key softbox
    addSoftbox(0xd8eeff, [-14, 6,  6], 10, 16); // cool left specular strip
    addSoftbox(0xffffff, [ 3,  8, -14], 16,  7); // bright rim reflection
    addSoftbox(0x788496, [-4, -10,  6], 16, 16); // soft floor bounce
    this._pinEnvRT = pmrem.fromScene(envScene, 0.035);
    this._pinEnvMap = this._pinEnvRT.texture;
    pmrem.dispose();
    if (this.bambuPlate?.setEnvMap) {
      this.bambuPlate.setEnvMap(this._pinEnvMap);
    }

    // Shared geometries for sleek glossy round-ball map pins (gleaming chrome needle + glossy sphere head + surface crosshair!)
    const needlePts = [
      new THREE.Vector2(0.00, 0.00),
      new THREE.Vector2(0.12, 0.34),
      new THREE.Vector2(0.17, 0.56),
      new THREE.Vector2(0.17, 2.80),
      new THREE.Vector2(0.00, 2.80),
    ];
    const pinNeedleGeo = new THREE.LatheGeometry(needlePts, 20);
    const pinHeadGeo = new THREE.SphereGeometry(1.52, 28, 22);
    pinHeadGeo.translate(0, 4.05, 0);
    const pinHaloGeo = new THREE.SphereGeometry(1.88, 22, 16);
    pinHaloGeo.translate(0, 4.05, 0);

    // Crisp 4-arm surface crosshair with center gap for the needle tip (depthTest: true so the 3D pin covers it!)
    const chPos = [];
    const pushQuadXZ = (x0, x1, z0, z1, y) => {
      chPos.push(
        x0, y, z0,  x1, y, z0,  x1, y, z1,
        x0, y, z0,  x1, y, z1,  x0, y, z1
      );
    };
    const cw = 0.075, gIn = 0.24, gOut = 1.12, cy0 = 0.06;
    pushQuadXZ( gIn,  gOut, -cw,  cw, cy0); // +X arm
    pushQuadXZ(-gOut, -gIn, -cw,  cw, cy0); // -X arm
    pushQuadXZ(-cw,  cw,  gIn,  gOut, cy0); // +Z arm
    pushQuadXZ(-cw,  cw, -gOut, -gIn, cy0); // -Z arm
    const pinCrosshairGeo = new THREE.BufferGeometry();
    pinCrosshairGeo.setAttribute('position', new THREE.Float32BufferAttribute(chPos, 3));

    const pinShadowGeo = new THREE.CircleGeometry(1.18, 20);
    pinShadowGeo.rotateX(-Math.PI / 2);
    pinShadowGeo.translate(0, 0.03, 0);
    this._pinGeos = {
      needle: pinNeedleGeo,
      head: pinHeadGeo,
      halo: pinHaloGeo,
      crosshair: pinCrosshairGeo,
      shadow: pinShadowGeo,
    };
    this._pinUpVec = new THREE.Vector3(0, 1, 0);
    this._pinDropAnim = null;

    // Live 3D map-pin shown continuously while dragging (even over air!), spring-dropping on release, and composing a note
    this.previewPinMesh = this._create3DPin(0xd92626, { isPreview: true });
    this.previewPinMesh.visible = false;
    this.scene.add(this.previewPinMesh);

    // Realistic miniature Bambu-style hotend nozzle shown when scrubbing layer progression or stepping G-code:
    // molten color-matched filament cone emerging from a 0.36mm machined brass tip, topped by brass hex collar,
    // translucent dark silicone sock, and airy brushed-aluminum heatsink fins!
    this.nozzleGroup = new THREE.Group();
    // Active non-extrusion transition breadcrumb (dashed 3D path shown only while stepping a wipe, Z-hop, travel, or AMS move!)
    this._transitionTrailMat = new THREE.LineDashedMaterial({
      color: 0x60b8ff, dashSize: 0.7, gapSize: 0.45, transparent: true, opacity: 0.88, depthTest: true,
    });
    this._transitionTrail = new THREE.Line(new THREE.BufferGeometry(), this._transitionTrailMat);
    this._transitionTrail.visible = false;
    this._transitionTrail.renderOrder = 14;
    this.scene.add(this._transitionTrail);

    // Subtle build-plate perimeter AMS station markers (front-left filament cutter + rear-left purge chute & silicone wiper),
    // shown ONLY when inspecting an AMS swap step so the build plate stays clean during normal viewing!
    this._amsStations = new THREE.Group();
    const mkStation = (xMm, yMm, wMm, dMm, colorHex) => {
      const g = new THREE.BoxGeometry(wMm, 0.9, dMm);
      const m = new THREE.MeshStandardMaterial({
        color: colorHex, roughness: 0.45, metalness: 0.25, transparent: true, opacity: 0.55,
      });
      const mesh = new THREE.Mesh(g, m);
      mesh.position.set(xMm - 128, 0.45, -(yMm - 128));
      return mesh;
    };
    this._amsCutterMesh = mkStation(3, 8, 6, 14, 0xf2a93b);   // Front-left filament cutter lever
    this._amsChuteMesh = mkStation(66, 258, 22, 10, 0x4db6ff); // Rear-left purge chute
    this._amsWiperMesh = mkStation(86, 256, 14, 5, 0x8be29a);  // Rear silicone wiper roller
    this._amsStations.add(this._amsCutterMesh, this._amsChuteMesh, this._amsWiperMesh);
    this._amsStations.visible = false;
    this.scene.add(this._amsStations);
    // Physically proportional 0.4mm nozzle tip: wider machined brass flat (0.68mm dia) surrounding a smaller
    // central orifice, with an axisymmetric molten filament stream (_nozNeckMesh) flowing seamlessly into a
    // full-rounded bead cap (_nozPuddleMesh) built from makeJointCapGeometry() so its curved underside, belly,
    // specular clearcoat, and weld-valley AO match makeBeadGeometry() seamlessly at every extrusion angle!
    this._nozFilamentMat = new THREE.MeshPhysicalMaterial({
      color: 0xffffff, vertexColors: true, roughness: 0.34, metalness: 0.04,
      clearcoat: 0.38, clearcoatRoughness: 0.22,
    });
    const puddleGeo = makeJointCapGeometry(THREE, 28);
    const neckPts = [
      new THREE.Vector2(0.148, 0.00), // seamlessly nested inside puddle crown
      new THREE.Vector2(0.132, 0.14), // smooth concave molten fillet
      new THREE.Vector2(0.120, 0.42), // gently tapering molten stream
      new THREE.Vector2(0.114, 1.00), // tucked inside 0.145mm brass orifice
    ];
    const neckGeo = new THREE.LatheGeometry(neckPts, 24);
    const neckPos = neckGeo.attributes.position;
    const neckCol = new Float32Array(neckPos.count * 3);
    for (let vi = 0; vi < neckPos.count; vi++) {
      const ny = neckPos.getY(vi);
      const ao = ny < 0.08 ? 0.94 : 1.0;
      neckCol[vi * 3] = ao;
      neckCol[vi * 3 + 1] = ao;
      neckCol[vi * 3 + 2] = ao;
    }
    neckGeo.setAttribute('color', new THREE.BufferAttribute(neckCol, 3));
    this._nozPuddleMesh = new THREE.Mesh(puddleGeo, this._nozFilamentMat);
    this._nozNeckMesh = new THREE.Mesh(neckGeo, this._nozFilamentMat);
    this._nozFilamentMesh = new THREE.Group();
    this._nozFilamentMesh.add(this._nozPuddleMesh, this._nozNeckMesh);
    const brassMat = new THREE.MeshStandardMaterial({
      color: 0xe6ad3e, roughness: 0.22, metalness: 0.88,
      envMap: this._pinEnvMap, envMapIntensity: 1.4,
    });
    const nozTipCone = new THREE.Mesh(new THREE.CylinderGeometry(0.90, 0.34, 1.32, 24), brassMat);
    nozTipCone.position.y = 1.08; // crisp 0.68mm machined brass flat at y = 0.42
    const nozBore = new THREE.Mesh(
      new THREE.CircleGeometry(0.145, 20),
      new THREE.MeshBasicMaterial({ color: 0x1a140c })
    );
    nozBore.rotation.x = Math.PI / 2;
    nozBore.position.y = 0.416;
    const nozHex = new THREE.Mesh(new THREE.CylinderGeometry(1.12, 1.12, 0.62, 6), brassMat);
    nozHex.position.y = 2.04;
    const sockMat = new THREE.MeshStandardMaterial({
      color: 0x262c36, roughness: 0.72, metalness: 0.08,
    });
    const heaterSock = new THREE.Mesh(new THREE.BoxGeometry(2.5, 1.55, 2.2), sockMat);
    heaterSock.position.y = 3.12;
    const alumMat = new THREE.MeshStandardMaterial({
      color: 0xd0d8e4, roughness: 0.28, metalness: 0.84,
      envMap: this._pinEnvMap, envMapIntensity: 1.2,
    });
    const heatbreak = new THREE.Mesh(new THREE.CylinderGeometry(0.42, 0.42, 2.45, 14), alumMat);
    heatbreak.position.y = 5.12;
    this.nozzleGroup.add(this._nozFilamentMesh, nozTipCone, nozBore, nozHex, heaterSock, heatbreak);
    const finGeo = new THREE.CylinderGeometry(1.32, 1.32, 0.16, 18);
    for (let fi = 0; fi < 4; fi++) {
      const fin = new THREE.Mesh(finGeo, alumMat);
      fin.position.y = 4.47 + fi * 0.56;
      this.nozzleGroup.add(fin);
    }
    this.nozzleGroup.visible = false;
    this.scene.add(this.nozzleGroup);

    this._bindEvents();
    this._animate();
  }

  _ndcFromClient(clientX, clientY) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    return new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1
    );
  }

  _ndcFromEvent(e) {
    return this._ndcFromClient(e.clientX, e.clientY);
  }

  _cleanPartName(raw) {
    let s = String(raw || 'part').trim();
    s = s.replace(/\.[a-z0-9]+$/i, '');
    s = s.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
    // Strip trailing instance index ("base slot borders 3" -> "base slot borders") unless whole name is numeric
    s = s.replace(/\s+#?\d+$/, '').trim() || s;
    return s;
  }

  // Fast AABB-culled front-to-back raycast (~25x faster than brute-force intersecting all 70 CAD meshes!)
  _raycastPartsFast() {
    this._raycaster.near = this.camera.near || 0.2;
    const ray = this._raycaster.ray;
    const tmpBox = new THREE.Box3();
    const boxHit = new THREE.Vector3();
    const cands = [];
    for (const rec of this.partMeshes.values()) {
      const m = rec.mesh;
      if (!m.visible) continue;
      const geo = m.geometry;
      if (!geo) continue;
      if (!geo.boundingBox) geo.computeBoundingBox();
      if (!geo.boundingBox || geo.boundingBox.isEmpty()) continue;
      m.updateMatrixWorld();
      tmpBox.copy(geo.boundingBox).applyMatrix4(m.matrixWorld);
      if (ray.intersectBox(tmpBox, boxHit)) {
        cands.push({ mesh: m, distSq: ray.origin.distanceToSquared(boxHit) });
      }
    }
    if (!cands.length) return [];
    cands.sort((a, b) => a.distSq - b.distSq);
    const hits = [];
    let bestD = Infinity;
    for (const c of cands) {
      if (bestD < Infinity && c.distSq > (bestD + 0.30) * (bestD + 0.30)) break;
      const h = this._raycaster.intersectObject(c.mesh, false);
      if (h.length) {
        if (h[0].distance < bestD) bestD = h[0].distance;
        hits.push(h[0]);
      }
    }
    hits.sort((a, b) => a.distance - b.distance);
    return hits;
  }

  _hitWorldNormal(hit, rayDir) {
    if (!hit?.face?.normal) return new THREE.Vector3(0, 1, 0);
    const nMat = new THREE.Matrix3().getNormalMatrix(hit.object.matrixWorld);
    const wn = hit.face.normal.clone().applyMatrix3(nMat).normalize();
    if (wn.dot(rayDir) > 0) wn.negate();
    return wn;
  }

  _describeHitSide(hit, rayDir, wnPre = null) {
    const wn = wnPre || (hit?.face?.normal ? this._hitWorldNormal(hit, rayDir) : null);
    if (!wn) return '';
    const ax = Math.abs(wn.x), ay = Math.abs(wn.y), az = Math.abs(wn.z);
    if (ay >= ax && ay >= az) return wn.y >= 0 ? 'Top' : 'Bottom';
    if (ax >= ay && ax >= az) return wn.x >= 0 ? 'Right side' : 'Left side';
    return wn.z >= 0 ? 'Front' : 'Back';
  }


  _closestVertexOnScreen(ndc, recs, onScreenOnly = true) {
    // Project sampled actual mesh vertices into screen NDC space so we ALWAYS snap to a real point
    // on the 3D model visually closest to the cursor — never an offscreen selected part!
    let bestPt = null;
    let bestScore = Infinity;
    const worldV = new THREE.Vector3();
    const projV = new THREE.Vector3();

    for (const rec of recs) {
      if (!rec || !rec.mesh.visible) continue;
      const posAttr = rec.mesh.geometry?.attributes?.position;
      if (!posAttr || posAttr.count === 0) continue;
      rec.mesh.updateMatrixWorld();
      const mat = rec.mesh.matrixWorld;
      const step = Math.max(1, Math.floor(posAttr.count / 600));
      for (let i = 0; i < posAttr.count; i += step) {
        worldV.fromBufferAttribute(posAttr, i).applyMatrix4(mat);
        projV.copy(worldV).project(this.camera);
        if (projV.z < -1 || projV.z > 1) continue; // behind camera or clipped
        if (onScreenOnly && (Math.abs(projV.x) > 1.08 || Math.abs(projV.y) > 1.08)) continue;
        const dx = projV.x - ndc.x;
        const dy = projV.y - ndc.y;
        const score = dx * dx + dy * dy;
        if (score < bestScore) {
          bestScore = score;
          bestPt = worldV.clone();
        }
      }
    }
    return bestPt;
  }

  _closestSlicePointOnScreen(ndc, onScreenOnly = true) {
    if (!this.slice3d || !this.slice3d.hdr.layers.length) return null;
    const { hdr, belowMode, layerIdx, minLayerIdx, segInLayer } = this.slice3d;
    const layers = hdr.layers;
    const { cx, cy, cz } = this.originOffset;
    const adx = this.sliceAlign?.dx || 0;
    const ady = this.sliceAlign?.dy || 0;
    const minIdx = belowMode === 'single' ? layerIdx : Math.max(0, Math.min(layerIdx, minLayerIdx || 0));
    // Sample active top layer densely + a handful of lower layers so cursor always snaps to visible beads
    const sampleLayers = [layerIdx];
    if (minIdx < layerIdx) {
      const lStep = Math.max(1, Math.floor((layerIdx - minIdx) / 6));
      for (let li = minIdx; li < layerIdx; li += lStep) sampleLayers.push(li);
    }
    let bestPt = null;
    let bestScore = Infinity;
    const worldV = new THREE.Vector3();
    const projV = new THREE.Vector3();
    for (const li of sampleLayers) {
      const src = this._layerSource(li);
      if (!src) continue;
      const lay = src.lay;
      const segLimit = li === layerIdx ? Math.max(0, Math.min(src.count, segInLayer ?? src.count)) : src.count;
      if (segLimit <= 0) continue;
      const yMid = (lay.z - (lay.height || 0.2) * 0.5) - cz;
      const step = Math.max(1, Math.floor(segLimit / (li === layerIdx ? 700 : 180)));
      const start = src.start;
      const coords = src.coords;
      const cSc = src.coordScale || 0;
      const cOx = src.coordOx || 0;
      const cOy = src.coordOy || 0;
      const trySeg = (s) => {
        const c4 = (start + s) * 4;
        const cx0 = cSc ? (cOx + coords[c4] * cSc) : coords[c4];
        const cy0 = cSc ? (cOy + coords[c4 + 1] * cSc) : coords[c4 + 1];
        const cx1 = cSc ? (cOx + coords[c4 + 2] * cSc) : coords[c4 + 2];
        const cy1 = cSc ? (cOy + coords[c4 + 3] * cSc) : coords[c4 + 3];
        const mx = (((cx0 + cx1) * 0.5) + adx) - cx;
        const mz = -((((cy0 + cy1) * 0.5) + ady) - cy);
        worldV.set(mx, yMid, mz);
        projV.copy(worldV).project(this.camera);
        if (projV.z < -1 || projV.z > 1) return;
        if (onScreenOnly && (Math.abs(projV.x) > 1.08 || Math.abs(projV.y) > 1.08)) return;
        const dx = projV.x - ndc.x;
        const dy = projV.y - ndc.y;
        const score = dx * dx + dy * dy;
        if (score < bestScore) {
          bestScore = score;
          bestPt = worldV.clone();
        }
      };
      for (let s = 0; s < segLimit; s += step) trySeg(s);
      // Always include highlighted finding segments so large-layer stride sampling never skips them
      if (li === layerIdx && this.highlightedFinding?.layer === lay.layer
          && Array.isArray(this.highlightedFinding.seg_indices)
          && (!hdr.simplified || src.isRaw)) {
        for (const s of this.highlightedFinding.seg_indices) {
          if (s >= 0 && s < segLimit) trySeg(s);
        }
      }
    }
    return bestPt;
  }

  _pickActiveSliceLayerPlane(clientX, clientY) {
    if (!this.slice3d || !this.slice3d.hdr.layers.length) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) return null;
    const lay = this.slice3d.hdr.layers[this.slice3d.layerIdx];
    if (!lay) return null;
    this._raycaster.setFromCamera(this._ndcFromClient(clientX, clientY), this.camera);
    const { origin: O, direction: D } = this._raycaster.ray;
    if (Math.abs(D.y) <= 0.06) return null;
    const { cx, cy, cz } = this.originOffset;
    const yPlane = (lay.z - (lay.height || 0.2) * 0.5) - cz;
    const t = (yPlane - O.y) / D.y;
    const distCam = Math.max(20, this.camera.position.distanceTo(this.controls.target));
    if (t < (this.camera.near || 0.2) || t > distCam * 4) return null;
    const wx = O.x + D.x * t;
    const wz = O.z + D.z * t;
    const bbox = this.slice3d.hdr.bbox || [0, 0, 256, 256];
    const cadX = (wx + cx) - (this.sliceAlign?.dx || 0);
    const cadY = (cy - wz) - (this.sliceAlign?.dy || 0);
    const pad = 12.0;
    if (cadX < bbox[0] - pad || cadX > bbox[2] + pad || cadY < bbox[1] - pad || cadY > bbox[3] + pad) {
      return null;
    }
    return new THREE.Vector3(wx, yPlane, wz);
  }

  _smartPivotPoint(e) {
    // On-screen-first pivot: NEVER lock rotation/zoom onto an offscreen selected part!
    const ndc = this._ndcFromEvent(e);
    if (this.view3dMode === 'sliced' && this.slice3d) {
      const hit = this.pickSliceMoveAtClient(e.clientX, e.clientY);
      if (hit?.worldPt) return hit.worldPt;
      const planePt = this._pickActiveSliceLayerPlane(e.clientX, e.clientY);
      if (planePt) return planePt;
      const nearBead = this._closestSlicePointOnScreen(ndc, true);
      if (nearBead) return nearBead;
      const anyBead = this._closestSlicePointOnScreen(ndc, false);
      if (anyBead) return anyBead;
      return this._selectionOrModelCenter();
    }
    if (!this.modelRoot.visible) return this._selectionOrModelCenter();
    const allRecs = [...this.partMeshes.values()].filter((r) => r.mesh.visible);
    if (!allRecs.length) return this._selectionOrModelCenter();

    // 1. Direct raycast against ALL visible parts under the finger/cursor always wins (skipping cutaway-clipped front faces)
    this._raycaster.near = this.camera.near || 0.2;
    this._raycaster.setFromCamera(ndc, this.camera);
    const hits = this._raycaster.intersectObjects(allRecs.map((r) => r.mesh), false);
    if (hits.length > 0) return hits[0].point.clone();

    // 2. If cursor is on empty space, prefer an ON-SCREEN vertex on the current selection first
    if (this.selectedIds.size > 0) {
      const selRecs = [];
      for (const id of this.selectedIds) {
        const r = this.partMeshes.get(id);
        if (r && r.mesh.visible) selRecs.push(r);
      }
      if (selRecs.length) {
        const nearSel = this._closestVertexOnScreen(ndc, selRecs, true);
        if (nearSel) return nearSel;
      }
    }

    // 3. Otherwise snap to the closest ON-SCREEN vertex of ANY visible part (so offscreen selection never hijacks orbit/zoom!)
    const nearAny = this._closestVertexOnScreen(ndc, allRecs, true);
    if (nearAny) return nearAny;

    // 4. If no part is on screen at all, pivot on the build plate plane under screen center (clamped to plate)
    if (this.buildPlateMode) {
      this._raycaster.setFromCamera({ x: 0, y: 0 }, this.camera);
      const planeHit = new THREE.Vector3();
      const bedPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
      if (this._raycaster.ray.intersectPlane(bedPlane, planeHit)) {
        planeHit.x = THREE.MathUtils.clamp(planeHit.x, -128, 128);
        planeHit.z = THREE.MathUtils.clamp(planeHit.z, -128, 128);
        return planeHit;
      }
    }
    return this._selectionOrModelCenter();
  }

  _selectionOrModelCenter() {
    const box = new THREE.Box3();
    if (this.selectedIds.size > 0) {
      for (const id of this.selectedIds) {
        const rec = this.partMeshes.get(id);
        if (rec && rec.mesh.visible) box.expandByObject(rec.mesh);
      }
    }
    if (box.isEmpty()) box.copy(this._allContentBox());
    if (box.isEmpty()) return new THREE.Vector3(0, 0, 0);
    return box.getCenter(new THREE.Vector3());
  }

  _showPivotDot(pt, autoHideMs = 450) {
    this.pivotDot.position.copy(pt);
    const dist = Math.max(10, this.camera.position.distanceTo(pt));
    this.pivotDot.scale.setScalar(dist * 0.014);
    this.pivotDot.visible = true;
    this.markDirty(2);
    clearTimeout(this._pivotHideTimer);
    if (autoHideMs > 0) {
      this._pivotHideTimer = setTimeout(() => { this.pivotDot.visible = false; this.markDirty(2); }, autoHideMs);
    }
  }

  _hidePivotDot() {
    clearTimeout(this._pivotHideTimer);
    this.pivotDot.visible = false;
    this.markDirty(2);
  }

  _syncClipPlanes() {
    const dist = Math.max(4, this.camera.position.distanceTo(this.controls.target));
    // Inspection cutaway plane (zero GPU cost!): cleanly carves open any walls or newly revealed layers
    // within up to 14mm of the lens so flying into a model or sliding layers up onto the camera turns into
    // a surgical cross-section view instead of bloated polygons — while staying strictly in front of
    // controls.target (<= dist * 0.35, min 3.0mm) so macro-zooming onto a tiny seam never clips your subject!
    const near = THREE.MathUtils.clamp(dist * 0.35, 3.0, 14.0);
    let distToContent = dist;
    const cp = this.camera.position;
    if (this.view3dMode === 'sliced' && this.slice3d?.bboxBox && !this.slice3d.bboxBox.isEmpty()) {
      distToContent = this.slice3d.bboxBox.distanceToPoint(cp);
    } else if (this._modelBox && !this._modelBox.isEmpty()) {
      distToContent = this._modelBox.distanceToPoint(cp);
    } else if (this.slice3d?.bboxBox && !this.slice3d.bboxBox.isEmpty()) {
      distToContent = this.slice3d.bboxBox.distanceToPoint(cp);
    }
    const far = Math.max(8000, dist * 4, distToContent * 8);
    if (Math.abs(this.camera.near - near) > Math.max(0.15, this.camera.near * 0.12) || Math.abs(this.camera.far - far) > 100) {
      this.camera.near = near;
      this.camera.far = far;
      this.camera.updateProjectionMatrix();
    }
    if (this.slice3d?.sliceCutUniforms?.uCutNear) {
      // Keep trimmed solid bead ends past camera.near using canonical SLICE_CUTAWAY_CONSTS.CUT_NEAR_PAD
      this.slice3d.sliceCutUniforms.uCutNear.value = this.camera.near + SLICE_CUTAWAY_CONSTS.CUT_NEAR_PAD;
    }
    // Automatically expose inner walls & infill when the camera cutaway intersects an uncut full slice model!
    const camCutting = (this.view3dMode !== 'model') && !!this.slice3d?.bboxBox && (distToContent <= near + 4.0);
    if (camCutting !== this._camCutting) {
      this._camCutting = camCutting;
      this._syncSliceCutawayState();
    }
  }

  _syncSliceCutawayState() {
    const s = this.slice3d;
    if (!s) return;
    if (s.sliceCutUniforms) {
      const lastIdx = Math.max(0, (s.hdr.layers?.length || 1) - 1);
      const isCut = Boolean(s.hdr.has_open_shell) || (s.layerIdx < lastIdx) || ((s.minLayerIdx || 0) > 0) || !!this._camCutting;
      s.sliceCutUniforms.uIsCut.value = isCut ? 1.0 : 0.0;
      if (s.sliceCutUniforms.uCutNear) {
        s.sliceCutUniforms.uCutNear.value = (this.camera?.near || 3.0) + SLICE_CUTAWAY_CONSTS.CUT_NEAR_PAD;
      }
    }
    this.markDirty(2);
  }

  _updateModelBounds() {
    if (!this.partMeshes || this.partMeshes.size === 0) {
      this._modelBox = null;
      return;
    }
    const box = new THREE.Box3();
    let anyVis = false;
    for (const rec of this.partMeshes.values()) {
      const m = rec.mesh;
      if (!m || !m.visible || !m.geometry) continue;
      if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
      if (!m.geometry.boundingBox || m.geometry.boundingBox.isEmpty()) continue;
      m.updateMatrixWorld();
      box.union(m.geometry.boundingBox.clone().applyMatrix4(m.matrixWorld));
      anyVis = true;
    }
    this._modelBox = (anyVis && !box.isEmpty()) ? box : null;
  }

  _orbitAround(pivot, dxPx, dyPx) {
    const dom = this.renderer.domElement;
    const clampedDx = THREE.MathUtils.clamp(dxPx, -120, 120);
    const clampedDy = THREE.MathUtils.clamp(dyPx, -120, 120);
    const scale = (2 * Math.PI) / Math.max(300, dom.clientHeight);
    const yaw = -clampedDx * scale;
    const pitch = -clampedDy * scale;

    const up = new THREE.Vector3(0, 1, 0);
    const qYaw = new THREE.Quaternion().setFromAxisAngle(up, yaw);

    // Rotate camera offset, target offset, AND true look-back vector rigidly around `pivot`
    const camOff = this.camera.position.clone().sub(pivot).applyQuaternion(qYaw);
    const tgtOff = this.controls.target.clone().sub(pivot).applyQuaternion(qYaw);
    const viewBack = camOff.clone().sub(tgtOff);
    const viewDist = viewBack.length();

    // Clamp pitch strictly on the TRUE look-back vector (camera.position - target), NOT camOff!
    // This mathematically guarantees camera.lookAt(target) can NEVER cross a vertical pole or flip 180°.
    if (viewDist > 1e-4) {
      const viewDir = viewBack.divideScalar(viewDist);
      const curPolar = Math.acos(THREE.MathUtils.clamp(viewDir.y, -1, 1));
      const nextPolar = THREE.MathUtils.clamp(curPolar + pitch, 0.04, Math.PI - 0.06);
      const actualPitch = nextPolar - curPolar;
      const right = new THREE.Vector3().crossVectors(up, viewDir);
      if (right.lengthSq() < 1e-6) {
        right.setFromMatrixColumn(this.camera.matrixWorld, 0).applyQuaternion(qYaw);
        right.y = 0;
      }
      if (right.lengthSq() > 1e-6 && Math.abs(actualPitch) > 1e-7) {
        right.normalize();
        const qPitch = new THREE.Quaternion().setFromAxisAngle(right, actualPitch);
        camOff.applyQuaternion(qPitch);
        tgtOff.applyQuaternion(qPitch);
      }
    }

    this.camera.position.copy(pivot).add(camOff);
    this.controls.target.copy(pivot).add(tgtOff);
    this.camera.up.set(0, 1, 0);
    this.camera.lookAt(this.controls.target);
    this._userCamSeq += 1;
    this._syncClipPlanes();
    this._showPivotDot(pivot, 0);
  }

  _panScreen(dxPx, dyPx) {
    const dom = this.renderer.domElement;
    const clampedDx = THREE.MathUtils.clamp(dxPx, -120, 120);
    const clampedDy = THREE.MathUtils.clamp(dyPx, -120, 120);
    const dist = Math.max(1, this.camera.position.distanceTo(this.controls.target));
    const vFov = THREE.MathUtils.degToRad(this.camera.fov);
    const worldPerPx = (2 * Math.tan(vFov / 2) * dist) / Math.max(1, dom.clientHeight);
    const right = new THREE.Vector3().setFromMatrixColumn(this.camera.matrix, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(this.camera.matrix, 1);
    const move = new THREE.Vector3()
      .addScaledVector(right, -clampedDx * worldPerPx)
      .addScaledVector(up, clampedDy * worldPerPx);
    const rigid = translateCameraTargetRigid(
      this.camera.position,
      this.controls.target,
      this.controls.target.clone().add(move)
    );
    this.camera.position.set(rigid.pos.x, rigid.pos.y, rigid.pos.z);
    this.controls.target.set(rigid.target.x, rigid.target.y, rigid.target.z);
    this.camera.lookAt(this.controls.target);
    this._userCamSeq += 1;
    this._syncClipPlanes();
    this.markDirty(3);
  }

  panByScreenPixelsAnimated(dxPx, dyPx, dur = 240) {
    const dom = this.renderer.domElement;
    const dist = Math.max(1, this.camera.position.distanceTo(this.controls.target));
    const vFov = THREE.MathUtils.degToRad(this.camera.fov);
    const worldPerPx = (2 * Math.tan(vFov / 2) * dist) / Math.max(1, dom.clientHeight);
    const right = new THREE.Vector3().setFromMatrixColumn(this.camera.matrix, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(this.camera.matrix, 1);
    const move = new THREE.Vector3()
      .addScaledVector(right, -dxPx * worldPerPx)
      .addScaledVector(up, dyPx * worldPerPx);
    const rigid = translateCameraTargetRigid(
      this.camera.position,
      this.controls.target,
      this.controls.target.clone().add(move)
    );
    const p1 = new THREE.Vector3(rigid.pos.x, rigid.pos.y, rigid.pos.z);
    const c1 = new THREE.Vector3(rigid.target.x, rigid.target.y, rigid.target.z);
    this._animateTo(p1, c1, dur > 0);
    if (this._anim) this._anim.dur = dur;
  }

  _zoomAboutPoint(pt, k) {
    const safeK = THREE.MathUtils.clamp(k, 0.72, 1.38);
    const curDist = this.camera.position.distanceTo(pt);
    const fovScale = Math.tan(THREE.MathUtils.degToRad(19)) / Math.max(0.02, Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)));
    const nextDist = THREE.MathUtils.clamp(curDist * safeK, 6 * fovScale, 1400 * fovScale);
    const ratio = nextDist / Math.max(1e-4, curDist);
    const camVec = this.camera.position.clone().sub(pt);
    const tgtVec = this.controls.target.clone().sub(pt);
    this.camera.position.copy(pt).addScaledVector(camVec, ratio);
    this.controls.target.copy(pt).addScaledVector(tgtVec, ratio);
    // Keep controls.target anchored at the pivot's depth along the exact look ray so repeated zoom-outs
    // never send target drifting thousands of mm behind the model (keeps pan speed & clip planes rock solid!)
    const fwd = this.controls.target.clone().sub(this.camera.position);
    const fwdLen = fwd.length();
    if (fwdLen > 1e-4) {
      fwd.divideScalar(fwdLen);
      const proj = pt.clone().sub(this.camera.position).dot(fwd);
      const anchorDist = THREE.MathUtils.clamp(proj > 4 ? proj : fwdLen, 6, 1200);
      this.controls.target.copy(this.camera.position).addScaledVector(fwd, anchorDist);
    } else {
      this.controls.target.copy(pt);
    }
    this._userCamSeq += 1;
    this._syncClipPlanes();
    this.camera.lookAt(this.controls.target);
  }

  getUserCameraSeq() {
    return this._userCamSeq || 0;
  }

  _bindEvents() {
    bindViewportInput.call(this);
  }

  _setDragQuality(active) {
    const isMob = typeof window !== 'undefined' && window.innerWidth <= 900;
    if (!isMob || this._basePixelRatio <= 1.05) return;
    const isHeavySlice = this.view3dMode === 'sliced' && (this.slice3d?.hdr?.seg_total || 0) > 250000;
    clearTimeout(this._dragResRestoreTimer);
    if (active && isHeavySlice) {
      // With distance-based bead mipmapping adapting dynamically to canvas height (uProjScaleY),
      // 1.0x drag DPR cuts mobile GPU fillrate by 56% while keeping moire suppressed!
      if (this.renderer.getPixelRatio() > 1.05) {
        this.renderer.setPixelRatio(1.0);
        this.resize();
      }
    } else if (!active && this.renderer.getPixelRatio() < this._basePixelRatio - 0.05) {
      this._dragResRestoreTimer = setTimeout(() => {
        if (this._touches.size > 0) return;
        this.renderer.setPixelRatio(this._basePixelRatio);
        this.resize();
        this.markDirty(2);
      }, 180);
    }
  }

  markDirty(frames = 2) {
    this._dirtyFrames = Math.max(this._dirtyFrames || 0, frames);
  }

  _animate(rafTs = 0) {
    if (this._disposed) return;
    this._rafId = requestAnimationFrame((ts) => this._animate(ts));
    if (this.host.classList.contains('hidden')) {
      this._lastRenderTs = 0;
      return;
    }
    const resized = this.resize();
    let activeMotion = false;
    if (this._anim) {
      activeMotion = true;
      const a = this._anim;
      const t = Math.min(1, (performance.now() - a.t0) / a.dur);
      const ease = 1 - Math.pow(1 - t, 3);
      if (a.spherical) {
        const az = a.az0 + a.dAz * ease;
        const polar = THREE.MathUtils.lerp(a.polar0, a.polar1, ease);
        const sinP = Math.sin(polar);
        const dir = new THREE.Vector3(sinP * Math.sin(az), Math.cos(polar), sinP * Math.cos(az));
        const tanCur = a.tan0 * Math.pow(a.tan1 / a.tan0, ease);
        const fov = THREE.MathUtils.radToDeg(2 * Math.atan(tanCur));
        const hVis = THREE.MathUtils.lerp(a.hVis0, a.hVis1, ease);
        const dist = hVis / Math.max(0.015, tanCur);
        this.controls.target.lerpVectors(a.c0, a.c1, ease);
        this.camera.position.copy(this.controls.target).addScaledVector(dir, dist);
        this.camera.fov = fov;
        this.camera.near = THREE.MathUtils.clamp(dist * 0.35, 3.0, 14.0);
        this.camera.far = Math.max(8000, dist * 4.5);
        this.camera.updateProjectionMatrix();
        this.camera.lookAt(this.controls.target);
        this._syncClipPlanes();
      } else {
        this.camera.position.lerpVectors(a.p0, a.p1, ease);
        this.controls.target.lerpVectors(a.c0, a.c1, ease);
        if (a.fov0 != null && a.fov1 != null && Math.abs(a.fov1 - a.fov0) > 1e-3) {
          this.camera.fov = THREE.MathUtils.lerp(a.fov0, a.fov1, ease);
          this.camera.updateProjectionMatrix();
        }
        this.camera.lookAt(this.controls.target);
        this._syncClipPlanes();
      }
      if (t >= 1) {
        const done = a.onDone;
        this._anim = null;
        this.cb.onCameraChange(this.getCameraState());
        if (done) done();
      }
    } else {
      this.controls.update();
    }
    if (this._pinDropAnim && this.previewPinMesh.visible) {
      activeMotion = true;
      const a = this._pinDropAnim;
      const t = Math.min(1, (performance.now() - a.t0) / a.dur);
      const body = this.previewPinMesh.userData.pinBody;
      if (body) {
        if (t < 0.56) {
          const k = t / 0.56;
          body.position.y = a.h0 * (1 - k * k);
          body.scale.set(1, 1 + 0.06 * (1 - k), 1);
        } else {
          const k = (t - 0.56) / 0.44;
          const bounce = Math.sin(k * Math.PI) * 0.42 * (1 - k * 0.65);
          body.position.y = bounce;
          const sq = Math.sin(k * Math.PI) * 0.08 * (1 - k);
          body.scale.set(1 + sq, 1 - sq, 1 + sq);
        }
        if (t >= 1) {
          body.position.y = 0;
          body.scale.set(1, 1, 1);
          this._pinDropAnim = null;
        }
      } else {
        this._pinDropAnim = null;
      }
    }
    const camMoved =
      !Number.isFinite(this._lastCamPos.x)
      || this.camera.position.distanceToSquared(this._lastCamPos) > 1e-8
      || this.controls.target.distanceToSquared(this._lastCamTgt) > 1e-8
      || Math.abs(this.camera.fov - this._lastCamFov) > 1e-4;
    if (!resized && !activeMotion && !camMoved && this._dirtyFrames <= 0) {
      this._lastRenderTs = 0;
      return;
    }
    if (this._dirtyFrames > 0) this._dirtyFrames -= 1;
    this._lastCamPos.copy(this.camera.position);
    this._lastCamTgt.copy(this.controls.target);
    this._lastCamFov = this.camera.fov;
    this._updateUnderPlateLighting();
    this._updatePinScales();
    this._updateSeamScale();
    if (this.slice3d?.sliceCutUniforms?.uProjScaleY && this.renderer?.domElement && this.camera) {
      const hPx = Math.max(1, this.renderer.domElement.height);
      const tanHalf = Math.max(0.05, Math.tan(THREE.MathUtils.degToRad((this.camera.fov || 38) * 0.5)));
      this.slice3d.sliceCutUniforms.uProjScaleY.value = (hPx * 0.5) / tanHalf;
    }
    this._syncViewCube();
    const rafNow = (typeof rafTs === 'number' && rafTs > 0) ? rafTs : performance.now();
    const frameDtMs = this._lastRenderTs > 0 ? Math.max(0, rafNow - this._lastRenderTs) : 0;
    this._lastRenderTs = rafNow;
    const _t0 = performance.now();
    this.renderer.render(this.scene, this.camera);
    const renderMs = performance.now() - _t0;
    this.cb?.onRender?.();
    recordRenderFrame(renderMs, frameDtMs, {
      view_mode: this.view3dMode,
      cur_dpr: Math.round(this.renderer.getPixelRatio() * 100) / 100,
      patch_segs: this.slice3d?.hiResPatch?.count || 0,
      rendererInfo: this.renderer.info,
    });
  }

  _updateSeamScale() {
    const u = this.slice3d?.seamScaleUniform;
    if (!u || !this.camera || !this.controls) return;
    // Current 0.32mm radius is the MAX at plate-scale zoom (>=200mm) or farther out;
    // uses a gentle sub-linear taper as you zoom in, flooring at 0.42x (~0.135mm radius)
    // so dots shrink smoothly relative to beads without turning into tiny specks!
    const camDist = this.camera.position.distanceTo(this.controls.target);
    const t = THREE.MathUtils.clamp(camDist / 200.0, 0.0, 1.0);
    u.value = THREE.MathUtils.lerp(0.42, 1.0, Math.pow(t, 0.65));
  }

  _updateUnderPlateLighting() {
    // Smoothly brighten underside inspection rig & dissolve solid Bambu plate when orbiting beneath y = 0
    const belowT = THREE.MathUtils.smoothstep(-this.camera.position.y, -4, 24);
    if (this.underKeyLight) this.underKeyLight.intensity = THREE.MathUtils.lerp(0.30, 1.18, belowT);
    if (this.underFillLight) this.underFillLight.intensity = THREE.MathUtils.lerp(0.15, 0.62, belowT);
    if (this.bambuPlate) {
      const { belowT: plateBelowT, solidOp } = this.bambuPlate.updateForCamera(this.camera.position.y, this._backdropName);
      if (this.ground) this.ground.visible = false;
      if (this.grid) {
        const gOp = plateBelowT * 0.22;
        this.grid.visible = gOp > 0.01;
        if (Array.isArray(this.grid.material)) {
          for (const m of this.grid.material) m.opacity = gOp;
        } else if (this.grid.material) {
          this.grid.material.opacity = gOp;
        }
      }
      if (this.cutterZoneGroup && !this._cutterAlert) {
        const czScale = Math.max(0.18, solidOp);
        if (this._cutterFillMat) this._cutterFillMat.opacity = 0.18 * solidOp;
        if (this._cutterEdgeMat) this._cutterEdgeMat.opacity = 0.88 * czScale;
        if (this._cutterHatchMat) this._cutterHatchMat.opacity = 0.30 * solidOp;
      }
    } else {
      if (this.ground) this.ground.visible = Boolean(this._groundShadowOn) && this.camera.position.y > -0.5;
      if (this.grid) {
        const gOp = THREE.MathUtils.lerp(1.0, 0.24, belowT);
        if (Array.isArray(this.grid.material)) {
          for (const m of this.grid.material) m.opacity = gOp;
        } else if (this.grid.material) {
          this.grid.material.opacity = gOp;
        }
      }
    }
  }

  _syncViewCube() {
    if (!this.viewCubeEl) return;
    // Camera inverse rotation with Y-axis flipped for CSS 3D (+Y down) -> exact synced cube orientation
    this.camera.updateMatrixWorld();
    const m = this.camera.matrixWorldInverse.elements;
    // S_y * R^-1 * S_y (CSS matrix3d is column-major, same as Three.js Matrix4.elements)
    const css = [
       m[0], -m[1],  m[2], 0,
      -m[4],  m[5], -m[6], 0,
       m[8], -m[9], m[10], 0,
       0,     0,     0,    1,
    ];
    this.viewCubeEl.style.transform = `matrix3d(${css.map((v) => v.toFixed(5)).join(',')})`;
  }

  orbitByDelta(dxPx, dyPx) {
    this._anim = null;
    this._orbitAround(this._selectionOrModelCenter(), dxPx, dyPx);
  }

  _startSphericalAnim({ target1, dir1, fov1, hVis1 = null, dur = 300, animate = true, onDone = null }) {
    const c0 = this.controls.target.clone();
    const curOff = this.camera.position.clone().sub(c0);
    const curDist = Math.max(5, curOff.length());
    const dir0 = curOff.clone().normalize();
    const tan0 = Math.max(0.015, Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)));
    const tan1 = Math.max(0.015, Math.tan(THREE.MathUtils.degToRad(fov1 / 2)));
    const hVis0 = curDist * tan0;
    const hEnd = hVis1 != null ? hVis1 : hVis0;
    const d1 = dir1.clone().normalize();
    const c1 = target1 ? target1.clone() : c0.clone();

    if (!animate) {
      this._anim = null;
      const dist1 = hEnd / tan1;
      this.controls.target.copy(c1);
      this.camera.fov = fov1;
      this.camera.near = THREE.MathUtils.clamp(dist1 * 0.35, 3.0, 14.0);
      this.camera.far = Math.max(8000, dist1 * 4.5);
      this.camera.updateProjectionMatrix();
      this.camera.position.copy(c1).addScaledVector(d1, dist1);
      this.camera.lookAt(c1);
      this.controls.update();
      this._syncClipPlanes();
      if (onDone) onDone();
      return;
    }

    const polar0 = Math.acos(THREE.MathUtils.clamp(dir0.y, -1, 1));
    const az0 = Math.hypot(dir0.x, dir0.z) > 1e-5 ? Math.atan2(dir0.x, dir0.z) : 0;
    const polar1 = Math.acos(THREE.MathUtils.clamp(d1.y, -1, 1));
    const az1 = Math.hypot(d1.x, d1.z) > 1e-5 ? Math.atan2(d1.x, d1.z) : 0;
    let dAz = az1 - az0;
    while (dAz > Math.PI) dAz -= Math.PI * 2;
    while (dAz < -Math.PI) dAz += Math.PI * 2;

    this._anim = {
      spherical: true,
      t0: performance.now(),
      dur,
      az0, dAz,
      polar0, polar1,
      tan0, tan1,
      hVis0, hVis1: hEnd,
      c0, c1,
      onDone,
    };
  }

  _visibleRectFrac(insetsOverride = null) {
    const w = this.host.clientWidth || 800;
    const h = this.host.clientHeight || 600;
    const ins = insetsOverride || (this.cb.getVisibleInsets ? this.cb.getVisibleInsets() : null) || {};
    const visL = Math.max(0, Math.min(0.45, (ins.left || 0) / w));
    const visR = Math.max(visL + 0.15, Math.min(1, 1 - (ins.right || 0) / w));
    const visT = Math.max(0, Math.min(0.45, (ins.top || 0) / h));
    const visB = Math.max(visT + 0.15, Math.min(1, 1 - (ins.bottom || 0) / h));
    return {
      visL, visR, visT, visB,
      vCx: (visL + visR) * 0.5,
      vCy: (visT + visB) * 0.5,
      vW: visR - visL,
      vH: visB - visT,
    };
  }

  // Single generalized drawer-aware camera framing primitive used across ALL focus, selection, pin,
  // finding, fit, ViewCube, G-code step, and timeline scrub actions!
  framePoint(worldPt, opts = {}) {
    if (!worldPt) return false;
    this.resize();
    const { vCx, vCy, vW, vH } = this._visibleRectFrac(opts.insets || null);
    this.camera.updateMatrixWorld();

    const curOff = this.camera.position.clone().sub(this.controls.target);
    const curDist = Math.max(5, curOff.length());
    const curDir = curOff.clone().normalize();
    let dir1 = curDir;
    if (opts.dir) {
      dir1 = Array.isArray(opts.dir)
        ? new THREE.Vector3(opts.dir[0], opts.dir[1], opts.dir[2])
        : opts.dir.clone();
      if (dir1.lengthSq() < 1e-6) dir1.set(0.6, 0.85, 0.6);
      dir1.normalize();
    }
    const fov1 = opts.fov != null ? opts.fov : this.camera.fov;
    const tan0 = Math.max(0.015, Math.tan(THREE.MathUtils.degToRad(this.camera.fov * 0.5)));
    const tan1 = Math.max(0.015, Math.tan(THREE.MathUtils.degToRad(fov1 * 0.5)));
    const aspect = this.camera.aspect || 1;

    // Orthonormal screen basis for destination view direction (works at every angle including 2D Top!)
    const fwd1 = dir1.clone().negate();
    const worldUp = Math.abs(fwd1.y) > 0.995 ? new THREE.Vector3(0, 0, -1) : new THREE.Vector3(0, 1, 0);
    const right1 = new THREE.Vector3().crossVectors(fwd1, worldUp).normalize();
    const up1 = new THREE.Vector3().crossVectors(right1, fwd1).normalize();

    // Minimal-reframe mode (for stepping/scrubbing): do NOTHING if worldPt is already inside the 82% safe frame!
    const curFwd = curDir.clone().negate();
    if (opts.onlyIfOutOfFrame) {
      const halfSafeW = vW * 0.41;
      const halfSafeH = vH * 0.41;
      const curRight = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0).normalize();
      const curUp = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 1).normalize();
      const refCamPos = (this._anim && this._anim.isNozzleReframe && this._anim.p1)
        ? this._anim.p1
        : this.camera.position;
      const rel = worldPt.clone().sub(refCamPos);
      const depth = rel.dot(curFwd);
      if (depth > 0.2) {
        const dHalfH = depth * tan0;
        const dHalfW = dHalfH * aspect;
        const sx = 0.5 + (rel.dot(curRight) / Math.max(1e-4, dHalfW)) * 0.5;
        const sy = 0.5 - (rel.dot(curUp) / Math.max(1e-4, dHalfH)) * 0.5;
        if (Math.abs(sx - vCx) <= halfSafeW && Math.abs(sy - vCy) <= halfSafeH) {
          return false;
        }
      }
    }

    // Destination half-visible world height:
    // - When spanMm is given: fit spanMm inside the unobstructed canvas.
    // - When spanMm is omitted (nozzle reframe): preserve the EXACT current zoom & camera height above
    //   the active layer plane (never inherit a stale controls.target distance that could zoom out!).
    let keepDist = curDist;
    if (opts.spanMm == null) {
      if (Math.abs(curFwd.y) > 0.08) {
        const tPlane = (worldPt.y - this.camera.position.y) / curFwd.y;
        if (tPlane > 4 && tPlane < 1800) keepDist = tPlane;
      } else {
        const dPt = worldPt.clone().sub(this.camera.position).dot(curFwd);
        if (dPt > 4 && dPt < 1800) keepDist = dPt;
      }
    }
    const hVis1 = opts.spanMm != null
      ? Math.max(
          (Math.max(4, opts.spanMm) * 0.58) / Math.max(0.22, vH),
          (Math.max(4, opts.spanMm) * 0.58) / Math.max(0.22, vW * aspect),
        )
      : (keepDist * tan0);
    const halfH1 = hVis1;
    const halfW1 = halfH1 * aspect;

    // Optional look-ahead lead clamped to <=24% of unobstructed canvas so worldPt lands in trailing third
    let focusPt = worldPt.clone();
    if (opts.lookAheadLead) {
      const maxLeadR = vW * 0.24 * (2 * halfW1);
      const maxLeadU = vH * 0.24 * (2 * halfH1);
      const lr = THREE.MathUtils.clamp(opts.lookAheadLead.r || 0, -maxLeadR, maxLeadR);
      const lu = THREE.MathUtils.clamp(opts.lookAheadLead.u || 0, -maxLeadU, maxLeadU);
      focusPt.addScaledVector(right1, lr).addScaledVector(up1, lu);
    }

    // Shift controls.target so focusPt projects onto the exact unobstructed visible center (vCx, vCy)
    const ndcX = vCx * 2 - 1;
    const ndcY = 1 - vCy * 2;
    const target1 = focusPt
      .addScaledVector(right1, -ndcX * halfW1)
      .addScaledVector(up1, -ndcY * halfH1);

    const dur = opts.dur != null ? opts.dur : 280;
    const animate = opts.animate !== false;

    // Pure perspective-preserving rigid translation pan (no zoom, no rotation, exact same |camPos - target| & height!)
    if (opts.spanMm == null && !opts.dir && opts.fov == null) {
      // Anchor from any in-flight nozzle reframe's destination so rapid consecutive steps NEVER drift!
      const baseCamPos = (this._anim && this._anim.isNozzleReframe && this._anim.p1)
        ? this._anim.p1.clone()
        : this.camera.position.clone();
      const baseTarget = (this._anim && this._anim.isNozzleReframe && this._anim.c1)
        ? this._anim.c1.clone()
        : this.controls.target.clone();
      const baseDist = Math.max(0.5, baseCamPos.distanceTo(baseTarget));

      // Project optional look-ahead lead horizontally onto the active layer plane (y = worldPt.y) so
      // reframing NEVER shifts vertically toward or away from the camera!
      const flatFocus = worldPt.clone();
      if (opts.lookAheadLead) {
        const horizR = new THREE.Vector3(right1.x, 0, right1.z);
        const horizU = new THREE.Vector3(up1.x, 0, up1.z);
        if (horizR.lengthSq() > 1e-6) horizR.normalize(); else horizR.copy(right1);
        if (horizU.lengthSq() > 1e-6) horizU.normalize(); else horizU.copy(up1);
        const maxLeadR = vW * 0.24 * (2 * halfW1);
        const maxLeadU = vH * 0.24 * (2 * halfH1);
        const lr = THREE.MathUtils.clamp(opts.lookAheadLead.r || 0, -maxLeadR, maxLeadR);
        const lu = THREE.MathUtils.clamp(opts.lookAheadLead.u || 0, -maxLeadU, maxLeadU);
        flatFocus.addScaledVector(horizR, lr).addScaledVector(horizU, lu);
      }

      // Ray direction from camera through the unobstructed visible center (vCx, vCy):
      // Solving p1Raw = flatFocus - rayDir * tRay with p1Raw.y === baseCamPos.y keeps height invariant,
      // and translateCameraTargetRigid shifts both camera and target by the exact same Δ so |camPos - target|
      // is mathematically preserved!
      const rayDir = curFwd.clone()
        .addScaledVector(right1, ndcX * tan0 * aspect)
        .addScaledVector(up1, ndcY * tan0);
      let p1Raw;
      if (Math.abs(rayDir.y) > 0.08) {
        const tRay = (flatFocus.y - baseCamPos.y) / rayDir.y;
        if (tRay > 2 && tRay < 4000) {
          p1Raw = flatFocus.clone().addScaledVector(rayDir, -tRay);
        }
      }
      if (!p1Raw) {
        // Near-horizontal side-on view: preserve exact camera height & distance (horizontal translation only)
        const tSide = Math.max(4, keepDist || baseDist);
        p1Raw = flatFocus.clone().addScaledVector(rayDir, -tSide);
        p1Raw.y = baseCamPos.y;
      }
      const nextTarget = {
        x: baseTarget.x + (p1Raw.x - baseCamPos.x),
        y: baseTarget.y + (p1Raw.y - baseCamPos.y),
        z: baseTarget.z + (p1Raw.z - baseCamPos.z),
      };
      const rigid = translateCameraTargetRigid(baseCamPos, baseTarget, nextTarget);
      const p1 = new THREE.Vector3(rigid.pos.x, rigid.pos.y, rigid.pos.z);
      const p1Target = new THREE.Vector3(rigid.target.x, rigid.target.y, rigid.target.z);
      if (!animate) {
        this._anim = null;
        this.camera.position.copy(p1);
        this.controls.target.copy(p1Target);
        this.camera.lookAt(p1Target);
        this._syncClipPlanes();
      } else {
        this._anim = {
          t0: performance.now(),
          dur,
          p0: this.camera.position.clone(),
          p1,
          c0: this.controls.target.clone(),
          c1: p1Target,
          isNozzleReframe: !!opts.onlyIfOutOfFrame,
        };
      }
      if (opts.showPivot) this._showPivotDot(worldPt, 750);
      return true;
    }

    this._startSphericalAnim({
      target1,
      dir1,
      fov1,
      hVis1,
      dur,
      animate,
    });
    if (opts.showPivot) this._showPivotDot(worldPt, 750);
    return true;
  }

  _cadToWorld(xMm, yMm, zMm = 0) {
    const { cx, cy, cz } = this.originOffset;
    const adx = this.buildPlateMode ? (this.sliceAlign?.dx || 0) : 0;
    const ady = this.buildPlateMode ? (this.sliceAlign?.dy || 0) : 0;
    return new THREE.Vector3((xMm + adx) - cx, zMm - cz, -((yMm + ady) - cy));
  }

  focusCadBbox(bbox, zMm = 0, animate = true) {
    if (!bbox || bbox.length !== 4) return;
    const mid = this._cadToWorld((bbox[0] + bbox[2]) * 0.5, (bbox[1] + bbox[3]) * 0.5, zMm);
    const span = Math.max(12, Math.hypot(bbox[2] - bbox[0], bbox[3] - bbox[1]) * 1.35);
    this.framePoint(mid, { spanMm: span, dur: 300, animate, showPivot: true });
  }

  focusCadPoint(xMm, yMm, zMm = 0, spanMm = 14, dirArr = null, animate = true) {
    const pt = this._cadToWorld(xMm, yMm, zMm);
    this.framePoint(pt, { spanMm: Math.max(4, spanMm), dir: dirArr, dur: 300, animate, showPivot: true });
  }

  focusSliceMove(layerIdx, segInLayer, spanMm = 14, animate = true) {
    if (!this.slice3d) return false;
    const src = this._layerSource(layerIdx);
    if (!src || !src.count) return false;
    const lay = src.lay;
    const pose = this._nozzlePoseOverride;
    if (pose && Array.isArray(pose.pos) && pose.pos.length >= 3) {
      this.focusCadPoint(pose.pos[0], pose.pos[1], pose.pos[2], spanMm, null, animate);
      return true;
    }
    const idx = Math.max(0, Math.min(src.count - 1, Math.round(segInLayer) - 1));
    const c4 = (src.start + idx) * 4;
    const cSc = src.coordScale || 0;
    const cOx = src.coordOx || 0;
    const cOy = src.coordOy || 0;
    const mx = ((cSc ? (cOx + src.coords[c4] * cSc) : src.coords[c4]) + (cSc ? (cOx + src.coords[c4 + 2] * cSc) : src.coords[c4 + 2])) * 0.5;
    const my = ((cSc ? (cOy + src.coords[c4 + 1] * cSc) : src.coords[c4 + 1]) + (cSc ? (cOy + src.coords[c4 + 3] * cSc) : src.coords[c4 + 3])) * 0.5;
    this.focusCadPoint(mx, my, lay.z, spanMm, null, animate);
    return true;
  }

  // Minimal-reframe look-ahead nozzle tracking (delegates directly to generalized framePoint!)
  panToNozzle(layerIdx, segInLayer, opts = {}) {
    if (!this.slice3d || this.view3dMode === 'model') return false;
    const src = this._layerSource(layerIdx);
    if (!src || !src.count) return false;
    const lay = src.lay;
    const segN = Math.max(0, Math.min(src.count, Math.round(segInLayer)));
    const segAbs = segN > 0 ? (src.start + segN - 1) : src.start;
    if (!src.isRaw && segAbs >= (this.slice3d.hdr.seg_total || 0)) return false;

    const coords = src.coords;
    const cSc = src.coordScale || 0;
    const cOx = src.coordOx || 0;
    const cOy = src.coordOy || 0;
    const segPt = (idx, useEnd = true) => {
      const c4 = idx * 4;
      const rx = useEnd ? coords[c4 + 2] : coords[c4];
      const ry = useEnd ? coords[c4 + 3] : coords[c4 + 1];
      return this._cadToWorld(cSc ? (cOx + rx * cSc) : rx, cSc ? (cOy + ry * cSc) : ry, lay.z);
    };
    const ov = opts.overridePosMm;
    const P = (Array.isArray(ov) && ov.length >= 3)
      ? this._cadToWorld(ov[0], ov[1], ov[2])
      : segPt(segAbs, segN > 0);

    // Compute weighted look-ahead vector in current camera screen basis along upcoming moves
    this.camera.updateMatrixWorld();
    const right = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0).normalize();
    const up = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 1).normalize();
    const dirSign = opts.dirSign < 0 ? -1 : 1;
    let sumR = 0, sumU = 0, sumW = 0;
    let prevPt = P;
    for (let k = 1; k <= 16; k++) {
      const nextLocal = (segN > 0 ? segN - 1 : 0) + dirSign * k;
      if (nextLocal < 0 || nextLocal >= src.count) break;
      const np = segPt(src.start + nextLocal, true);
      if (np.distanceTo(prevPt) > 18) break;
      const wt = 1 / (1 + k * 0.14);
      const diff = np.clone().sub(P);
      sumR += diff.dot(right) * wt;
      sumU += diff.dot(up) * wt;
      sumW += wt;
      prevPt = np;
    }
    const lookAheadLead = sumW > 0 ? { r: sumR / sumW, u: sumU / sumW } : null;
    return this.framePoint(P, {
      onlyIfOutOfFrame: true,
      lookAheadLead,
      insets: opts.insets || null,
      dur: 260,
      animate: true,
    });
  }

  focusSliceSeam(layerIdx, seamIdx = 0, spanMm = 12, animate = true) {
    if (!this.slice3d || !this.slice3d.seams?.length) return false;
    const lay = this.slice3d.hdr.layers?.[layerIdx];
    if (!lay || !(lay.seam_count > 0)) return false;
    const si = Math.max(0, Math.min(lay.seam_count - 1, seamIdx | 0));
    const s4 = ((lay.seam_start || 0) + si) * 4;
    const sx = this.slice3d.seams[s4];
    const sy = this.slice3d.seams[s4 + 1];
    const sz = this.slice3d.seams[s4 + 2];
    this.focusCadPoint(sx, sy, sz, spanMm, null, animate);
    return true;
  }

  resize() {
    const w = this.host.clientWidth || 800;
    const h = this.host.clientHeight || 600;
    const pr = this.renderer.getPixelRatio();
    if (this.renderer.domElement.width !== Math.round(w * pr)
        || this.renderer.domElement.height !== Math.round(h * pr)) {
      this.renderer.setSize(w, h, true);
      this.camera.aspect = w / Math.max(1, h);
      this.camera.updateProjectionMatrix();
      this.markDirty(2);
      return true;
    }
    return false;
  }

  clearShadowMap() {
    this._groundShadowOn = false;
    if (this.ground) this.ground.visible = false;
    if (this.bambuPlate) this.bambuPlate.topMesh.receiveShadow = false;
    if (this.keyLight?.shadow?.map) {
      this.keyLight.shadow.map.dispose();
      this.keyLight.shadow.map = null;
    }
    if (this.renderer?.shadowMap) {
      this.renderer.shadowMap.enabled = false;
      this.renderer.shadowMap.needsUpdate = true;
    }
    this.markDirty(2);
  }

  _syncGroundShadowVisibility() {
    const show = Boolean(this.view3dMode === 'model' && this.partMeshes.size > 0);
    if (!show) {
      this.clearShadowMap();
      return;
    }
    if (this.bambuPlate) {
      this._groundShadowOn = false;
      if (this.ground) this.ground.visible = false;
      this.bambuPlate.topMesh.receiveShadow = true;
    } else {
      this._groundShadowOn = true;
      if (this.ground) this.ground.visible = this.camera.position.y > -0.5;
    }
    if (this.renderer?.shadowMap) {
      this.renderer.shadowMap.enabled = true;
      this.renderer.shadowMap.needsUpdate = true;
    }
  }

  setBedType(bedType) {
    if (!this.bambuPlate || !bedType) return;
    this.bambuPlate.setBedType(bedType);
    this.markDirty(2);
  }

  _clearModel() {
    this._loadGen = (this._loadGen || 0) + 1;
    this.clearViolationHighlight();
    this._modelBox = null;
    this._liveRotOrigin = null;
    for (const rec of this.partMeshes.values()) {
      rec.mesh.geometry?.dispose();
      rec.mesh.material?.dispose();
      rec.edgesGeo?.dispose();
    }
    this.partMeshes.clear();
    this.modelRoot.clear();
    this.selectionHelpers.clear();
    this.selectedPartId = null;
    this.selectedIds.clear();
    this._primeTowerData = null;
    if (this.primeTowerGroup) this.primeTowerGroup.visible = false;
    this._syncGroundShadowVisibility();
    this.markDirty(2);
  }

  clearModel() {
    this._clearModel();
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
      // Push solid faces 1 depth unit back so CAD edge-outline highlights sit cleanly on top with zero Z-fighting
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
    });
    return mat;
  }

  async loadAssembly(meta, palette, onProgress = null, fetchPartBuffer = null, { skipFit = false } = {}) {
    this._clearModel();
    const myGen = this._loadGen;
    this.meta = meta;
    if (meta.format === 'gltf') {
      await this._loadGltf(palette);
      if (this._disposed || myGen !== this._loadGen) return;
      if (onProgress) onProgress(1, 1);
      return;
    }

    // Center X/Y around origin (or true 256x256 build plate center in Print Plate mode) and rest bottom on y=0
    const [minx, miny, minz, maxx, maxy, maxz] = meta.bbox;
    const cx = this.buildPlateMode ? 128.0 : (minx + maxx) / 2;
    const cy = this.buildPlateMode ? 128.0 : (miny + maxy) / 2;
    const cz = this.buildPlateMode ? 0.0 : minz;
    this.originOffset = { cx, cy, cz };
    const asmCenterYUp = new THREE.Vector3(0, (maxz - cz) / 2, 0);
    const totalParts = Math.max(1, meta.parts.length);
    let doneParts = 0;

    const loadOnePart = async (p) => {
      let ab = null;
      if (fetchPartBuffer) {
        try { ab = await fetchPartBuffer(p.id); } catch (_) { ab = null; }
      }
      if (!ab) {
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const r = await fetch(`${this.meshBaseUrl}/${encodeURIComponent(p.id)}`);
            if (r.ok) {
              ab = await r.arrayBuffer();
              break;
            }
          } catch (_) {}
          await new Promise((res) => setTimeout(res, 120 * (attempt + 1)));
        }
      }
      if (this._disposed || myGen !== this._loadGen) return;
      doneParts += 1;
      if (onProgress) onProgress(doneParts, totalParts);
      if (!ab || ab.byteLength < 8) return;
      const dv = new DataView(ab);
      const nVerts = dv.getUint32(0, true);
      const nIdxs = dv.getUint32(4, true);
      const posArr = new Float32Array(ab, 8, nVerts * 3);
      // Shift to centered origin and rotate Z-up -> Y-up.
      // In buildPlateMode, center vertices around the part's own XY centroid and place mesh.position
      // on the build plate so XY drag and Z-plane rotation happen cleanly around the part's center!
      const pCx = this.buildPlateMode && p.center ? Number(p.center[0]) : cx;
      const pCy = this.buildPlateMode && p.center ? Number(p.center[1]) : cy;
      const centered = new Float32Array(nVerts * 3);
      for (let i = 0; i < nVerts * 3; i += 3) {
        centered[i] = posArr[i] - pCx;
        centered[i + 1] = posArr[i + 2] - cz;
        centered[i + 2] = -(posArr[i + 1] - pCy);
      }
      const idxArr = nIdxs > 0 ? new Uint32Array(ab, 8 + nVerts * 12, nIdxs) : null;
      const offTrail = 8 + nVerts * 12 + nIdxs * 4;
      let triRgb = null;
      if (ab.byteLength >= offTrail + 8 && dv.getUint32(offTrail, true) === 0x4C4F4350) {
        const nColorTris = dv.getUint32(offTrail + 4, true);
        if (nColorTris > 0 && ab.byteLength >= offTrail + 8 + nColorTris * 3) {
          triRgb = new Uint8Array(ab, offTrail + 8, nColorTris * 3);
        }
      }
      const { geo, edgesGeo } = buildCreaseGeometry(THREE, centered, idxArr, 35, 28, triRgb);

      const hasVertexColors = !!geo.attributes.color;
      const pal = palette?.[p.id] || {};
      const palHexOverride = !!(pal.hex && p.color_hex && pal.hex.toLowerCase() !== p.color_hex.toLowerCase());
      const useVertexColors = hasVertexColors && !palHexOverride;
      const mat = this._makeMaterial(useVertexColors ? '#ffffff' : (pal.hex || p.color_hex), pal.finish || p.finish);
      if (useVertexColors) {
        mat.vertexColors = true;
      }
      if (p.parked) {
        mat.transparent = true;
        mat.opacity = 0.62;
      }
      if (myGen !== this._loadGen) {
        geo.dispose();
        mat.dispose();
        edgesGeo?.dispose?.();
        return;
      }
      const mesh = new THREE.Mesh(geo, mat);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      if (this.buildPlateMode && p.center) {
        mesh.position.set(pCx - cx, 0, -(pCy - cy));
      }
      if (p.hidden) mesh.visible = false;
      mesh.userData.partId = p.id;
      this.modelRoot.add(mesh);

      const pCenter = new THREE.Vector3();
      geo.boundingBox.getCenter(pCenter);
      pCenter.add(mesh.position);
      const dir = pCenter.clone().sub(asmCenterYUp);
      if (dir.lengthSq() < 1e-4) dir.set(0, 1, 0);
      else dir.normalize();
      // Binary vertex buffers may be cached at an earlier `buf_pose` (immutable across XML moves/rotates/scales)
      // while `p.pose` holds the authoritative current pose. Anchor `loadPose` at `buf_pose`, then place GPU mesh at `p.pose`!
      const bufPose = (p.buf_pose && typeof p.buf_pose === 'object') ? p.buf_pose : p.pose;
      const poseObjCx = Number(bufPose?.cx ?? pCx);
      const poseObjCy = Number(bufPose?.cy ?? pCy);
      const poseRotZ = Number(bufPose?.rot_z_deg ?? 0);
      const poseScale = Number(bufPose?.scale ?? 1.0);
      const poseScaleX = Number(bufPose?.scale_x ?? poseScale);
      const poseScaleY = Number(bufPose?.scale_y ?? poseScale);
      const poseScaleZ = Number(bufPose?.scale_z ?? poseScale);

      // Compute `hull2d` and `bbox` in `buf_pose` coordinates so live violation checks stay exact
      let loadHull2d = Array.isArray(p.hull_2d) && p.hull_2d.length >= 3
        ? p.hull_2d.map((pt) => [Number(pt[0]), Number(pt[1])])
        : null;
      let loadBbox = Array.isArray(p.bbox) && p.bbox.length >= 6
        ? p.bbox.slice(0, 6).map(Number)
        : null;
      const curPose = (p.pose && typeof p.pose === 'object') ? p.pose : null;
      const hasPoseDelta = Boolean(
        this.buildPlateMode && curPose && bufPose && curPose !== bufPose && (
          Math.abs(Number(curPose.cx ?? poseObjCx) - poseObjCx) > 1e-4
          || Math.abs(Number(curPose.cy ?? poseObjCy) - poseObjCy) > 1e-4
          || Math.abs(Number(curPose.rot_z_deg ?? poseRotZ) - poseRotZ) > 1e-4
          || Math.abs(Number(curPose.scale_x ?? curPose.scale ?? poseScaleX) - poseScaleX) > 1e-5
          || Math.abs(Number(curPose.scale_y ?? curPose.scale ?? poseScaleY) - poseScaleY) > 1e-5
          || Math.abs(Number(curPose.scale_z ?? curPose.scale ?? poseScaleZ) - poseScaleZ) > 1e-5
        )
      );
      if (hasPoseDelta) {
        const curCx = Number(curPose.cx ?? poseObjCx);
        const curCy = Number(curPose.cy ?? poseObjCy);
        const dRad = THREE.MathUtils.degToRad(Number(curPose.rot_z_deg ?? 0) - poseRotZ);
        const curScale = Number(curPose.scale ?? 1.0);
        const relSx = Number(curPose.scale_x ?? curScale) / (poseScaleX || 1.0);
        const relSy = Number(curPose.scale_y ?? curScale) / (poseScaleY || 1.0);
        const relSz = Number(curPose.scale_z ?? curScale) / (poseScaleZ || 1.0);
        const cos = Math.cos(-dRad);
        const sin = Math.sin(-dRad);
        if (loadHull2d) {
          loadHull2d = loadHull2d.map(([hx, hy]) => {
            const dx = hx - curCx;
            const dy = hy - curCy;
            const rx = dx * cos - dy * sin;
            const ry = dx * sin + dy * cos;
            return [rx / (relSx || 1.0) + poseObjCx, ry / (relSy || 1.0) + poseObjCy];
          });
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          for (const [hx, hy] of loadHull2d) {
            if (hx < minX) minX = hx;
            if (hy < minY) minY = hy;
            if (hx > maxX) maxX = hx;
            if (hy > maxY) maxY = hy;
          }
          if (loadBbox && Number.isFinite(minX)) {
            loadBbox = [minX, minY, loadBbox[2] / (relSz || 1.0), maxX, maxY, loadBbox[5] / (relSz || 1.0)];
          }
        }
      }

      const loadPose = this.buildPlateMode ? {
        objCx: poseObjCx,
        objCy: poseObjCy,
        rotZDeg: poseRotZ,
        scale: poseScale,
        scaleX: poseScaleX,
        scaleY: poseScaleY,
        scaleZ: poseScaleZ,
        localOx: mesh.position.x - (poseObjCx - cx),
        localOz: mesh.position.z - (-(poseObjCy - cy)),
        meshRotY: mesh.rotation.y,
        meshScaleX: mesh.scale.x,
        meshScaleY: mesh.scale.y,
        meshScaleZ: mesh.scale.z,
        hull2d: loadHull2d,
        bbox: loadBbox,
      } : null;

      if (hasPoseDelta && loadPose) {
        const dRad = THREE.MathUtils.degToRad(Number(curPose.rot_z_deg || 0) - loadPose.rotZDeg);
        const curScale = Number(curPose.scale || 1.0);
        const relSx = Number(curPose.scale_x ?? curScale) / (loadPose.scaleX || 1.0);
        const relSy = Number(curPose.scale_y ?? curScale) / (loadPose.scaleY || 1.0);
        const relSz = Number(curPose.scale_z ?? curScale) / (loadPose.scaleZ || 1.0);
        const cos = Math.cos(dRad);
        const sin = Math.sin(dRad);
        const pivX = Number(curPose.cx) - cx;
        const pivZ = -(Number(curPose.cy) - cy);
        const sx = loadPose.localOx * relSx;
        const sz = loadPose.localOz * relSy;
        mesh.position.x = pivX + sx * cos + sz * sin;
        mesh.position.z = pivZ - sx * sin + sz * cos;
        mesh.rotation.y = loadPose.meshRotY + dRad;
        mesh.scale.set(
          (loadPose.meshScaleX || 1.0) * relSx,
          (loadPose.meshScaleY || 1.0) * relSz,
          (loadPose.meshScaleZ || 1.0) * relSy,
        );
      }
      this.partMeshes.set(p.id, { mesh, basePos: mesh.position.clone(), dir, meta: p, edgesGeo, hasVertexColors, loadPose });
    };

    // Bounded concurrency pool (6 in-flight) avoids HTTP/2 burst overflows over Tailscale & speeds mobile decode
    const queue = [...meta.parts];
    const workers = Array.from({ length: Math.min(6, queue.length) }, async () => {
      while (queue.length) {
        const p = queue.shift();
        if (p) await loadOnePart(p);
      }
    });

    await Promise.all(workers);
    if (this._disposed || myGen !== this._loadGen) return;
    this._updateModelBounds();
    this._syncGroundShadowVisibility();
    if (this.buildPlateMode) {
      if (meta?.bed_type) this.setBedType(meta.bed_type);
      this.setPrimeTower(meta?.prime_tower || null);
    }
    if (!skipFit) this.fitCamera('iso');
  }

  async _loadGltf(palette) {
    const myGen = this._loadGen;
    const loader = new GLTFLoader();
    const gltf = await loader.loadAsync('/api/assembly/gltf');
    if (this._disposed || myGen !== this._loadGen) return;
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
    this._syncGroundShadowVisibility();
    this.fitCamera('iso');
    this._syncClipPlanes();
    this.markDirty(3);
  }

  setBackdrop(name) {
    this._backdropName = name || 'studio';
    const b = BACKDROPS[name] || BACKDROPS.studio;
    this.scene.background = new THREE.Color(b.bg);
    this.markDirty(2);
    this.ground.material.opacity = b.shadowOp;
    this.scene.remove(this.grid);
    this.grid.geometry.dispose();
    this.grid = new THREE.GridHelper(256, 16, b.gridA, b.gridB);
    this.grid.position.y = -0.12;
    if (Array.isArray(this.grid.material)) {
      this.grid.material.forEach((m) => { m.transparent = true; m.opacity = this.bambuPlate ? 0.0 : 1.0; });
    } else if (this.grid.material) {
      this.grid.material.transparent = true;
      this.grid.material.opacity = this.bambuPlate ? 0.0 : 1.0;
    }
    if (this.bambuPlate) {
      this.grid.visible = false;
      this.bambuPlate.setBackdrop(this._backdropName);
    }
    this.scene.add(this.grid);
  }

  _animateTo(pos, target, animate = true) {
    if (!animate) {
      this._anim = null;
      this.camera.position.copy(pos);
      this.controls.target.copy(target);
      this.camera.lookAt(this.controls.target);
      this.controls.update();
      this.cb.onCameraChange(this.getCameraState());
      return;
    }
    this._anim = {
      t0: performance.now(), dur: 220,
      p0: this.camera.position.clone(), p1: pos.clone(),
      c0: this.controls.target.clone(), c1: target.clone(),
    };
  }

  _allContentBox() {
    const box = new THREE.Box3();
    if (this.partMeshes.size > 0) box.setFromObject(this.modelRoot);
    if (box.isEmpty() && this.slice3d?.bboxBox) box.copy(this.slice3d.bboxBox);
    return box;
  }

  setView3DMode(mode) {
    const next = (mode === 'sliced' || (mode === 'overlay' && this.slice3d)) ? mode : 'model';
    this.view3dMode = next;
    const isOverlay = next === 'overlay';
    for (const rec of this.partMeshes.values()) {
      if (isOverlay) {
        if (!rec.origMat) rec.origMat = rec.mesh.material;
        rec.mesh.material = this._ghostMat;
        rec.mesh.castShadow = false;
        rec.mesh.receiveShadow = false;
      } else if (rec.origMat) {
        rec.mesh.material = rec.origMat;
        rec.origMat = null;
        rec.mesh.castShadow = true;
        rec.mesh.receiveShadow = true;
      }
    }
    this.modelRoot.visible = (next === 'model' || next === 'overlay');
    this.selectionHelpers.visible = (next === 'model');
    this.slice3dGroup.visible = (next === 'sliced' || next === 'overlay') && !!this.slice3d;
    this._syncPrimeTowerVisibility();
    // Hide ground shadow catcher & skip 2048x2048 shadow-map pass in Sliced/Overlay/empty-plate states
    // so frozen shadowMap textures from a previous plate can never bleed onto the build plate!
    this._syncGroundShadowVisibility();
    if (next === 'model') {
      this.nozzleGroup.visible = false;
      if (this._transitionTrail) this._transitionTrail.visible = false;
      if (this._amsStations) this._amsStations.visible = false;
      this.findingHighlightGroup.visible = false;
    } else if (this.slice3d) {
      const lay = this.slice3d.hdr.layers[this.slice3d.layerIdx];
      this._updateNozzleMarker(lay, this.slice3d.segInLayer ?? lay?.count ?? 0);
      this._rebuildFindingOutline(lay);
    }
    this._syncClipPlanes();
    this.markDirty(3);
  }

  frameSelection(animate = true) {
    this.resize();
    const box = new THREE.Box3();
    if (this.selectedIds.size > 0 && this.view3dMode === 'model') {
      for (const id of this.selectedIds) {
        const rec = this.partMeshes.get(id);
        if (rec && rec.mesh.visible) box.expandByObject(rec.mesh);
      }
    }
    if (box.isEmpty()) box.copy(this._allContentBox());
    if (box.isEmpty()) return;
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const spanMm = Math.max(16, size.length() * 1.15);
    this.framePoint(center, { spanMm, dur: 280, animate, showPivot: true });
  }

  snapView(dirArr, fitToScreen = false, animate = true) {
    this.resize();
    const dir = new THREE.Vector3(dirArr[0], dirArr[1], dirArr[2]);
    if (dir.lengthSq() < 1e-6) dir.set(0.75, 0.58, 0.85);
    dir.normalize();
    const targetFov = 38;

    if (fitToScreen) {
      const box = new THREE.Box3();
      if (this.selectedIds.size > 0) {
        for (const id of this.selectedIds) {
          const rec = this.partMeshes.get(id);
          if (rec && rec.mesh.visible) box.expandByObject(rec.mesh);
        }
      }
      if (box.isEmpty()) box.copy(this._allContentBox());
      if (box.isEmpty()) return;
      const size = box.getSize(new THREE.Vector3());
      const center = box.getCenter(new THREE.Vector3());
      this.framePoint(center, {
        spanMm: Math.max(16, size.length() * 1.12),
        dir,
        fov: targetFov,
        dur: 280,
        animate,
        showPivot: true,
      });
    } else {
      const pivot = this.selectedIds.size > 0 ? this._selectionOrModelCenter() : this.controls.target.clone();
      this._startSphericalAnim({ target1: pivot, dir1: dir, fov1: targetFov, dur: 280, animate });
    }
  }

  fitCamera(preset = 'iso', animate = false) {
    this.resize();
    const box = this._allContentBox();
    if (box.isEmpty()) return;
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(center);

    let offset = new THREE.Vector3(0.75, 0.58, 0.85);
    if (preset === 'front') offset = new THREE.Vector3(0, 0.02, 1);
    else if (preset === 'back') offset = new THREE.Vector3(0, 0.02, -1);
    else if (preset === 'right' || preset === 'side') offset = new THREE.Vector3(1, 0.02, 0);
    else if (preset === 'left') offset = new THREE.Vector3(-1, 0.02, 0);
    else if (preset === 'top') offset = new THREE.Vector3(0, 1, 0.02);
    else if (preset === 'bottom') offset = new THREE.Vector3(0, -1, 0.02);
    this.framePoint(center, {
      spanMm: Math.max(20, size.length() * 1.1),
      dir: offset,
      dur: 280,
      animate,
    });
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
    this._anim = null;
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
    this.camera.up.set(0, 1, 0);
    this.camera.lookAt(this.controls.target);
    this._syncClipPlanes();
    this.markDirty(3);
  }

  animateToCameraState(cam, dur = 280, onDone = null) {
    if (!cam || !Array.isArray(cam.pos) || cam.pos.length !== 3 || !Array.isArray(cam.target) || cam.target.length !== 3) {
      if (onDone) onDone();
      return;
    }
    const p1 = new THREE.Vector3(Number(cam.pos[0]), Number(cam.pos[1]), Number(cam.pos[2]));
    const c1 = new THREE.Vector3(Number(cam.target[0]), Number(cam.target[1]), Number(cam.target[2]));
    const fov1 = Number(cam.fov || this.camera.fov || 38);
    if (
      dur <= 0 ||
      (this.camera.position.distanceToSquared(p1) < 1e-3 &&
        this.controls.target.distanceToSquared(c1) < 1e-3 &&
        Math.abs(this.camera.fov - fov1) < 0.05)
    ) {
      this.setCameraState(cam);
      if (onDone) onDone();
      return;
    }
    this._anim = {
      t0: performance.now(),
      dur,
      p0: this.camera.position.clone(),
      p1,
      c0: this.controls.target.clone(),
      c1,
      fov0: this.camera.fov,
      fov1,
      onDone: () => { if (onDone) onDone(); },
    };
    this.markDirty(3);
  }

  _refreshSelectionBoxes() {
    this.selectionHelpers.clear();
    for (const id of this.selectedIds) {
      const rec = this.partMeshes.get(id);
      if (!rec || !rec.mesh.visible) continue;
      // Smooth Fresnel silhouette rim + translucent blue sheen (unmistakable on curved arms & dark bases, zero mesh spiderwebs!)
      const hl = new THREE.Mesh(rec.mesh.geometry, this._selRimMat);
      hl.position.copy(rec.mesh.position);
      hl.quaternion.copy(rec.mesh.quaternion);
      hl.scale.copy(rec.mesh.scale);
      hl.renderOrder = 200;
      this.selectionHelpers.add(hl);
    }
  }

  selectParts(ids) {
    const raw = (ids || []).filter((id) => this.partMeshes.has(id));
    if (this.buildPlateMode && raw.length) {
      // On a build plate, sub-parts sharing an object_id are one rigid printable object —
      // always expand selection to all sibling sub-parts so highlightViolation or any caller can never split them!
      this.selectedIds = new Set(expandRigidObjectIds(raw, this.partMeshes));
    } else {
      this.selectedIds = new Set(raw);
    }
    this.selectedPartId = this.selectedIds.size ? [...this.selectedIds][0] : null;
    this._refreshSelectionBoxes();
    this.markDirty(2);
  }

  selectPart(pid) {
    this.selectParts(pid ? [pid] : []);
  }

  applyPalette(palette) {
    if (!palette) return;
    for (const [pid, spec] of Object.entries(palette)) {
      const rec = this.partMeshes.get(pid);
      if (!rec) continue;
      const mat = rec.origMat || rec.mesh.material;
      if (rec.hasVertexColors) {
        const defaultHex = (rec.meta?.color_hex || '').toLowerCase();
        const isOverride = !!(spec.hex && defaultHex && spec.hex.toLowerCase() !== defaultHex);
        if (isOverride) {
          mat.vertexColors = false;
          mat.color.set(spec.hex);
        } else {
          mat.vertexColors = true;
          mat.color.set('#ffffff');
        }
      } else if (spec.hex) {
        mat.color.set(spec.hex);
      }
      const fin = this.finishPresets[spec.finish] || this.finishPresets.satin;
      mat.roughness = fin.roughness;
      mat.metalness = fin.metalness;
      mat.clearcoat = fin.clearcoat || 0;
      mat.opacity = fin.opacity ?? 1.0;
      mat.transparent = mat.opacity < 0.99;
      mat.needsUpdate = true;
    }
    this.markDirty(2);
  }

  setExplode(fraction) {
    this.explodeAmt = fraction;
    const box = new THREE.Box3().setFromObject(this.modelRoot);
    const span = Math.max(40, box.isEmpty() ? 100 : box.getSize(new THREE.Vector3()).length() * 0.45);
    for (const rec of this.partMeshes.values()) {
      rec.mesh.position.copy(rec.basePos).addScaledVector(rec.dir, fraction * span);
    }
    this._refreshSelectionBoxes();
    this.markDirty(2);
  }

  setHiddenParts(hiddenList) {
    const set = new Set(hiddenList || []);
    for (const [id, rec] of this.partMeshes.entries()) {
      rec.mesh.visible = !set.has(id);
    }
    this._updateModelBounds();
    this._refreshSelectionBoxes();
    this.markDirty(2);
  }

  _disposeMaterial(mat) {
    if (!mat) return;
    if (Array.isArray(mat)) {
      for (const m of mat) m?.dispose?.();
    } else {
      mat.dispose?.();
    }
  }

  _disposeObject3D(root, { disposeGeos = true, skipGeos = null } = {}) {
    if (!root) return;
    root.traverse((obj) => {
      if (disposeGeos && obj.geometry && (!skipGeos || !skipGeos.has(obj.geometry))) {
        obj.geometry.dispose?.();
      }
      if (obj.material) {
        this._disposeMaterial(obj.material);
      }
    });
  }


  captureThumbDataUrl(allowHidden = true) {
    const wasHidden = this.host.classList.contains('hidden');
    if (wasHidden && !allowHidden) return null;
    const box = this._allContentBox();
    if (box.isEmpty()) return null;
    try {
      const rawSz = 256;
      const outSz = 192;
      const prevPos = this.camera.position.clone();
      const prevTgt = this.controls.target.clone();
      const prevFov = this.camera.fov;
      const prevAspect = this.camera.aspect;
      const prevNear = this.camera.near;
      const prevFar = this.camera.far;
      const prevBg = this.scene.background;
      const prevExp = this.renderer.toneMappingExposure;
      const prevKeyInt = this.keyLight ? this.keyLight.intensity : null;
      const prevPivotVis = this.pivotDot.visible;
      const prevSelVis = this.selectionHelpers.visible;
      const prevNozVis = this.nozzleGroup.visible;
      const prevPrevPinVis = this.previewPinMesh.visible;
      const prevGridVis = this.grid.visible;
      const prevGroundVis = this.ground.visible;
      const prevW = this.host.clientWidth || 800;
      const prevH = this.host.clientHeight || 600;

      // Render hero shot cleanly against a solid chroma key backdrop, then auto-crop exact pixel bounds
      // and composite onto a high-contrast studio spotlight so tiny mobile portals read crisply!
      const center = box.getCenter(new THREE.Vector3());
      const dir = new THREE.Vector3(0.76, 0.64, 0.82).normalize();
      const tmpCam = new THREE.PerspectiveCamera(34, 1.0, 0.2, 5000);
      tmpCam.position.copy(center).addScaledVector(dir, 500);
      tmpCam.lookAt(center);
      tmpCam.updateMatrixWorld();
      const right = new THREE.Vector3(1, 0, 0).applyQuaternion(tmpCam.quaternion);
      const up = new THREE.Vector3(0, 1, 0).applyQuaternion(tmpCam.quaternion);
      const corners = [
        new THREE.Vector3(box.min.x, box.min.y, box.min.z),
        new THREE.Vector3(box.min.x, box.min.y, box.max.z),
        new THREE.Vector3(box.min.x, box.max.y, box.min.z),
        new THREE.Vector3(box.min.x, box.max.y, box.max.z),
        new THREE.Vector3(box.max.x, box.min.y, box.min.z),
        new THREE.Vector3(box.max.x, box.min.y, box.max.z),
        new THREE.Vector3(box.max.x, box.max.y, box.min.z),
        new THREE.Vector3(box.max.x, box.max.y, box.max.z),
      ];
      let maxExtent = 4;
      let maxDepth = 4;
      for (const c of corners) {
        const rel = c.sub(center);
        maxExtent = Math.max(maxExtent, Math.abs(rel.dot(right)), Math.abs(rel.dot(up)));
        maxDepth = Math.max(maxDepth, Math.abs(rel.dot(dir)));
      }
      const tanHalf = Math.tan(THREE.MathUtils.degToRad(34 / 2));
      const dist = (maxExtent / tanHalf) * 1.05 + maxDepth * 0.35;

      this.pivotDot.visible = false;
      this.selectionHelpers.visible = false;
      this.nozzleGroup.visible = false;
      this.previewPinMesh.visible = false;
      this.grid.visible = false;
      this.ground.visible = false;
      this.scene.background = new THREE.Color(0x090b10);
      this.renderer.toneMappingExposure = 1.26;
      if (this.keyLight) this.keyLight.intensity = prevKeyInt * 1.32;

      this.camera.fov = 34;
      this.camera.aspect = 1.0;
      this.camera.near = Math.max(0.1, dist / 200);
      this.camera.far = Math.max(4000, dist * 8);
      this.camera.position.copy(center).addScaledVector(dir, dist);
      this.camera.lookAt(center);
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(rawSz, rawSz, false);
      this.renderer.render(this.scene, this.camera);

      // Copy into 2D canvas, compute exact non-background pixel bounds, key out backdrop, and boost studio contrast!
      const rawC = document.createElement('canvas');
      rawC.width = rawSz; rawC.height = rawSz;
      const rawCtx = rawC.getContext('2d');
      rawCtx.drawImage(this.renderer.domElement, 0, 0, rawSz, rawSz);
      const img = rawCtx.getImageData(0, 0, rawSz, rawSz);
      const px = img.data;
      const bgR = px[0], bgG = px[1], bgB = px[2];
      let minX = rawSz, minY = rawSz, maxX = -1, maxY = -1;
      for (let y = 0; y < rawSz; y++) {
        for (let x = 0; x < rawSz; x++) {
          const o = (y * rawSz + x) * 4;
          const diff = Math.abs(px[o] - bgR) + Math.abs(px[o + 1] - bgG) + Math.abs(px[o + 2] - bgB);
          if (diff <= 14) {
            px[o + 3] = 0;
          } else {
            if (diff < 28) px[o + 3] = Math.round(((diff - 14) / 14) * 255);
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      rawCtx.putImageData(img, 0, 0);

      const outC = document.createElement('canvas');
      outC.width = outSz; outC.height = outSz;
      const outCtx = outC.getContext('2d');
      // High-contrast studio radial spotlight backdrop so dark & light models both read clearly at 64px!
      const grad = outCtx.createRadialGradient(outSz * 0.5, outSz * 0.46, outSz * 0.06, outSz * 0.5, outSz * 0.5, outSz * 0.74);
      grad.addColorStop(0, '#4a576e');
      grad.addColorStop(0.65, '#2b3343');
      grad.addColorStop(1, '#181e29');
      outCtx.fillStyle = grad;
      outCtx.fillRect(0, 0, outSz, outSz);

      outCtx.filter = 'contrast(1.24) saturate(1.28) brightness(1.10) drop-shadow(0px 4px 7px rgba(0,0,0,0.62))';
      if (maxX > minX && maxY > minY) {
        const bw = maxX - minX + 1;
        const bh = maxY - minY + 1;
        const side = Math.max(bw, bh);
        const pad = Math.round(outSz * 0.065);
        const avail = outSz - pad * 2;
        const scale = avail / side;
        const dw = bw * scale;
        const dh = bh * scale;
        const dx = (outSz - dw) * 0.5;
        const dy = (outSz - dh) * 0.5;
        outCtx.drawImage(rawC, minX, minY, bw, bh, dx, dy, dw, dh);
      } else {
        outCtx.drawImage(rawC, 0, 0, rawSz, rawSz, 0, 0, outSz, outSz);
      }
      const url = outC.toDataURL('image/png');

      // Restore live camera & viewport cleanly without visual flicker
      this.scene.background = prevBg;
      this.renderer.toneMappingExposure = prevExp;
      if (this.keyLight && prevKeyInt != null) this.keyLight.intensity = prevKeyInt;
      this.camera.position.copy(prevPos);
      this.controls.target.copy(prevTgt);
      this.camera.fov = prevFov;
      this.camera.aspect = prevAspect || (prevW / Math.max(1, prevH));
      this.camera.near = prevNear;
      this.camera.far = prevFar;
      this.camera.lookAt(prevTgt);
      this.camera.updateProjectionMatrix();
      this.pivotDot.visible = prevPivotVis;
      this.selectionHelpers.visible = prevSelVis;
      this.nozzleGroup.visible = prevNozVis;
      this.previewPinMesh.visible = prevPrevPinVis;
      this.grid.visible = prevGridVis;
      this.ground.visible = prevGroundVis;
      if (!wasHidden) {
        this.renderer.setSize(prevW, prevH, true);
        this.renderer.render(this.scene, this.camera);
      }
      return url;
    } catch (_) {
      return null;
    }
  }

  capturePngBlob() {
    this.resize();
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
    return new Promise((resolve) => this.renderer.domElement.toBlob((b) => resolve(b), 'image/png'));
  }

  // --- Phase 1 Build Plate Manipulation, Violation Highlights & Ghost Previews ---

  _raycastBedPlane(clientX, clientY) {
    const ndc = this._ndcFromEvent({ clientX, clientY });
    this._raycaster.setFromCamera(ndc, this.camera);
    const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    const pt = new THREE.Vector3();
    return this._raycaster.ray.intersectPlane(plane, pt) ? pt : null;
  }

  setCutterZoneAlert(alert) {
    this._cutterAlert = Boolean(alert);
    if (!this._cutterFillMat || !this._cutterEdgeMat) return;
    const fillCol = alert ? 0xff4444 : 0x6ea8f0;
    const edgeCol = alert ? 0xffb8b8 : 0xb8d7ff;
    this._cutterFillMat.color.setHex(fillCol);
    this._cutterFillMat.opacity = alert ? 0.34 : 0.18;
    this._cutterEdgeMat.color.setHex(edgeCol);
    this._cutterEdgeMat.opacity = alert ? 0.98 : 0.88;
    if (this._cutterHatchMat) {
      this._cutterHatchMat.color.setHex(edgeCol);
      this._cutterHatchMat.opacity = alert ? 0.56 : 0.30;
    }
    this.markDirty(2);
  }

  _syncPrimeTowerVisibility() {
    if (!this.primeTowerGroup) return;
    const active = Boolean(this._primeTowerData && this._primeTowerData.active);
    this.primeTowerGroup.visible = Boolean(this.buildPlateMode && this.view3dMode === 'model' && active && this.partMeshes.size > 0);
  }

  _applyPrimeTowerStyle() {
    const alert = Boolean(this._primeTowerAlert);
    const fillCol = alert ? 0xff4444 : 0x6ea8f0;
    const edgeCol = alert ? 0xffb8b8 : 0xb8d7ff;
    if (this._ptFillMat) {
      this._ptFillMat.color.setHex(fillCol);
      this._ptFillMat.opacity = alert ? 0.34 : 0.18;
    }
    if (this._ptEdgeMat) {
      this._ptEdgeMat.color.setHex(edgeCol);
      this._ptEdgeMat.opacity = alert ? 0.98 : 0.88;
    }
    if (this._ptHatchMat) {
      this._ptHatchMat.color.setHex(edgeCol);
      this._ptHatchMat.opacity = alert ? 0.56 : 0.30;
    }
    if (this._ptBrimFillMat) {
      this._ptBrimFillMat.color.setHex(fillCol);
      this._ptBrimFillMat.opacity = alert ? 0.20 : 0.08;
    }
    if (this._ptBrimEdgeMat) {
      this._ptBrimEdgeMat.color.setHex(edgeCol);
      this._ptBrimEdgeMat.opacity = alert ? 0.85 : 0.48;
    }
    if (this._pt3dAlertGroup) {
      this._pt3dAlertGroup.visible = alert;
    }
  }

  setPrimeTowerAlert(alert) {
    const next = Boolean(alert);
    if (this._primeTowerAlert === next) return;
    this._primeTowerAlert = next;
    this._applyPrimeTowerStyle();
    this.markDirty(2);
  }

  setPrimeTower(ptInfo) {
    if (!this.primeTowerGroup) return;
    while (this.primeTowerGroup.children.length) {
      const ch = this.primeTowerGroup.children.pop();
      this._disposeObject3D(ch, { disposeGeos: true });
    }
    this._ptFillMat = null;
    this._ptEdgeMat = null;
    this._ptHatchMat = null;
    this._ptBrimFillMat = null;
    this._ptBrimEdgeMat = null;
    this._pt3dAlertGroup = null;
    this._primeTowerData = ptInfo || null;
    if (!ptInfo || !ptInfo.active || !Array.isArray(ptInfo.rect_mm) || ptInfo.rect_mm.length < 4) {
      this.primeTowerGroup.visible = false;
      this.markDirty(2);
      return;
    }

    const { cx, cy } = this.originOffset;
    const [x0, y0, x1, y1] = ptInfo.rect_mm.map(Number);
    const w = Math.max(4.0, x1 - x0);
    const d = Math.max(4.0, y1 - y0);
    const tx = (x0 + x1) * 0.5 - cx;
    const tz = -((y0 + y1) * 0.5 - cy);
    const rotRad = THREE.MathUtils.degToRad(Number(ptInfo.rotation_deg || 0));

    const towerContainer = new THREE.Group();
    towerContainer.position.set(tx, 0, tz);
    if (Math.abs(rotRad) > 1e-4) towerContainer.rotation.y = rotRad;

    // 1. Clean 2D core footprint pad + crisp outline + subtle 45° diagonal hatch on the build plate
    const fillMat = new THREE.MeshBasicMaterial({
      color: 0x6ea8f0, transparent: true, opacity: 0.18, side: THREE.DoubleSide, depthWrite: false,
    });
    const coreFill = new THREE.Mesh(new THREE.PlaneGeometry(w, d), fillMat);
    coreFill.rotation.x = -Math.PI / 2;
    coreFill.position.set(0, 0.02, 0);
    coreFill.renderOrder = 212;

    const hw = w * 0.5;
    const hd = d * 0.5;
    const coreVerts = new Float32Array([
      -hw, 0.05, -hd,   hw, 0.05, -hd,
       hw, 0.05, -hd,   hw, 0.05,  hd,
       hw, 0.05,  hd,  -hw, 0.05,  hd,
      -hw, 0.05,  hd,  -hw, 0.05, -hd,
    ]);
    const coreGeo = new THREE.BufferGeometry();
    coreGeo.setAttribute('position', new THREE.BufferAttribute(coreVerts, 3));
    const edgeMat = new THREE.LineBasicMaterial({
      color: 0xb8d7ff, transparent: true, opacity: 0.88,
    });
    const coreEdge = new THREE.LineSegments(coreGeo, edgeMat);
    coreEdge.renderOrder = 214;

    // Subtle diagonal hatch lines clipped cleanly to [-hw, hw] x [-hd, hd]
    const hatchStep = Math.max(4.5, Math.min(7.5, Math.min(w, d) / 6.0));
    const hatchVerts = [];
    for (let c = -(hw + hd) + hatchStep; c < (hw + hd); c += hatchStep) {
      // Line z = x - c intersected with x in [-hw, hw], z in [-hd, hd]
      const xMin = Math.max(-hw, c - hd);
      const xMax = Math.min(hw, c + hd);
      if (xMax - xMin > 0.6) {
        hatchVerts.push(xMin, 0.045, xMin - c, xMax, 0.045, xMax - c);
      }
    }
    const hatchMat = new THREE.LineBasicMaterial({
      color: 0xb8d7ff, transparent: true, opacity: 0.30,
    });
    if (hatchVerts.length > 0) {
      const hGeo = new THREE.BufferGeometry();
      hGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(hatchVerts), 3));
      const hatchLines = new THREE.LineSegments(hGeo, hatchMat);
      hatchLines.renderOrder = 213;
      towerContainer.add(hatchLines);
    }
    towerContainer.add(coreFill, coreEdge);

    // 2. Outer brim footprint pad & perimeter on the build plate (when brim extends past core)
    const br = Array.isArray(ptInfo.brim_rect_mm) && ptInfo.brim_rect_mm.length >= 4
      ? ptInfo.brim_rect_mm.map(Number)
      : [x0, y0, x1, y1];
    const bw = Math.max(w, br[2] - br[0]);
    const bd = Math.max(d, br[3] - br[1]);
    let brimFillMat = null;
    let brimEdgeMat = null;
    if (bw > w + 0.4 || bd > d + 0.4) {
      const blx = ((br[0] + br[2]) * 0.5 - cx) - tx;
      const blz = (-((br[1] + br[3]) * 0.5 - cy)) - tz;
      brimFillMat = new THREE.MeshBasicMaterial({
        color: 0x6ea8f0, transparent: true, opacity: 0.08, side: THREE.DoubleSide, depthWrite: false,
      });
      const brimFill = new THREE.Mesh(new THREE.PlaneGeometry(bw, bd), brimFillMat);
      brimFill.rotation.x = -Math.PI / 2;
      brimFill.position.set(blx, 0.01, blz);
      brimFill.renderOrder = 210;

      const bhW = bw * 0.5;
      const bhD = bd * 0.5;
      const brVerts = new Float32Array([
        blx - bhW, 0.04, blz - bhD,  blx + bhW, 0.04, blz - bhD,
        blx + bhW, 0.04, blz - bhD,  blx + bhW, 0.04, blz + bhD,
        blx + bhW, 0.04, blz + bhD,  blx - bhW, 0.04, blz + bhD,
        blx - bhW, 0.04, blz + bhD,  blx - bhW, 0.04, blz - bhD,
      ]);
      const brGeo = new THREE.BufferGeometry();
      brGeo.setAttribute('position', new THREE.BufferAttribute(brVerts, 3));
      brimEdgeMat = new THREE.LineBasicMaterial({
        color: 0xb8d7ff, transparent: true, opacity: 0.48,
      });
      const brimEdge = new THREE.LineSegments(brGeo, brimEdgeMat);
      brimEdge.renderOrder = 211;
      towerContainer.add(brimFill, brimEdge);
    }

    // 3. Sleek translucent 3D crimson tower prism — hidden when clear, pops up in 3D ONLY on collision
    //    so you can immediately see in 3D where the model intersects the tower!
    const h = Math.max(8.0, Number(ptInfo.height_mm || 12.0));
    const alert3d = new THREE.Group();
    const boxGeo = new THREE.BoxGeometry(w, h, d);
    const boxFill = new THREE.Mesh(
      boxGeo,
      new THREE.MeshBasicMaterial({
        color: 0xff3b3b, transparent: true, opacity: 0.18, depthWrite: false, side: THREE.FrontSide,
      })
    );
    boxFill.position.set(0, h * 0.5, 0);
    boxFill.renderOrder = 215;
    const boxEdges = new THREE.LineSegments(
      new THREE.EdgesGeometry(boxGeo),
      new THREE.LineBasicMaterial({ color: 0xffa4a4, transparent: true, opacity: 0.86 })
    );
    boxEdges.position.set(0, h * 0.5, 0);
    boxEdges.renderOrder = 216;
    alert3d.add(boxFill, boxEdges);
    alert3d.visible = Boolean(this._primeTowerAlert);
    towerContainer.add(alert3d);

    this.primeTowerGroup.add(towerContainer);

    this._ptFillMat = fillMat;
    this._ptEdgeMat = edgeMat;
    this._ptHatchMat = hatchMat;
    this._ptBrimFillMat = brimFillMat;
    this._ptBrimEdgeMat = brimEdgeMat;
    this._pt3dAlertGroup = alert3d;
    this._applyPrimeTowerStyle();
    this._syncPrimeTowerVisibility();
    this.markDirty(2);
  }

  _ensureViolSurfaceMat() {
    if (this._violSurfaceMat) return this._violSurfaceMat;
    this._violSurfaceMat = new THREE.ShaderMaterial({
      uniforms: {
        uOrigin: { value: new THREE.Vector3(128, 128, 0) },
        uBed: { value: new THREE.Vector2(256, 256) },
        uKind: { value: 0 }, // 0=out_of_bounds, 1=cutter_zone, 2=prime_tower_collision
        uZone: { value: new THREE.Vector4(0, 0, 18, 28) },
        uMaxZ: { value: 1e5 },
      },
      vertexShader: `
        varying vec3 vWorldPos;
        varying vec3 vWorldNorm;
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorldPos = wp.xyz;
          vWorldNorm = normalize(mat3(modelMatrix) * normal);
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: `
        uniform vec3 uOrigin;
        uniform vec2 uBed;
        uniform int uKind;
        uniform vec4 uZone;
        uniform float uMaxZ;
        varying vec3 vWorldPos;
        varying vec3 vWorldNorm;
        void main() {
          float cadX = vWorldPos.x + uOrigin.x;
          float cadY = uOrigin.y - vWorldPos.z;
          float cadZ = vWorldPos.y + uOrigin.z;

          float dIn = -1.0;
          if (uKind == 0) {
            // Out of build plate: positive outside [0..uBed.x] x [0..uBed.y]
            dIn = max(max(-cadX, cadX - uBed.x), max(-cadY, cadY - uBed.y));
          } else if (uKind == 1) {
            // Front-left cutter exclusion zone
            dIn = min(min(cadX - uZone.x, uZone.z - cadX), min(cadY - uZone.y, uZone.w - cadY));
          } else {
            // Prime tower XY (+ brim) & height Z volume
            float dXY = min(min(cadX - uZone.x, uZone.z - cadX), min(cadY - uZone.y, uZone.w - cadY));
            dIn = min(dXY, uMaxZ - cadZ);
          }
          if (dIn < 0.0) discard;

          // Subtle fresnel shading keeps sculpted 3D contours readable, with a crisp laser-cut contour seam
          vec3 V = normalize(cameraPosition - vWorldPos);
          vec3 N = normalize(vWorldNorm);
          float ndv = abs(dot(N, V));
          float fresnel = pow(1.0 - ndv, 1.8);
          float seam = 1.0 - smoothstep(0.0, 1.35, dIn);
          vec3 baseCol = vec3(1.0, 0.19, 0.21);
          vec3 seamCol = vec3(1.0, 0.72, 0.72);
          vec3 col = mix(baseCol, seamCol, clamp(seam * 0.85 + fresnel * 0.28, 0.0, 1.0));
          float alpha = clamp(0.50 + fresnel * 0.22 + seam * 0.34, 0.0, 0.90);
          gl_FragColor = vec4(col, alpha);
        }
      `,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    return this._violSurfaceMat;
  }

  _syncViolationOverlayTransforms() {
    if (!this._violOverlayMeshes || !this._violOverlayMeshes.length) return;
    for (const item of this._violOverlayMeshes) {
      const rec = this.partMeshes.get(item.sid);
      if (!rec) {
        item.mesh.visible = false;
        continue;
      }
      item.mesh.visible = rec.mesh.visible;
      item.mesh.position.copy(rec.mesh.position);
      item.mesh.rotation.copy(rec.mesh.rotation);
      item.mesh.scale.copy(rec.mesh.scale);
    }
  }

  _clearViolationEdgesOnly() {
    if (this._violEdgeGroup && this.violationGroup) {
      this.violationGroup.remove(this._violEdgeGroup);
      this._disposeObject3D(this._violEdgeGroup, { disposeGeos: true });
      this._violEdgeGroup = null;
    }
  }

  clearViolationHighlight() {
    if (!this.violationGroup) return;
    this._clearViolationEdgesOnly();
    for (const item of (this._violOverlayMeshes || [])) {
      this.violationGroup.remove(item.mesh);
      // NEVER dispose item.mesh.geometry (shared with rec.mesh) or shared _violSurfaceMat!
    }
    this._violOverlayMeshes = [];
    this._violTargetKey = null;
    while (this.violationGroup.children.length) {
      const ch = this.violationGroup.children.pop();
      if (ch.userData?.ownsGeo && ch.geometry) ch.geometry.dispose();
      if (ch.userData?.ownsMat && ch.material) ch.material.dispose();
    }
    this.setCutterZoneAlert(false);
    this.setPrimeTowerAlert(false);
    this.markDirty(2);
  }

  highlightViolation(partId, clipBbox, kind = 'out_of_bounds', { focus = true, objectId = null } = {}) {
    if (!this.violationGroup) return;
    const isCutter = kind === 'cutter_zone';
    const isTower = kind === 'prime_tower_collision';
    this.setCutterZoneAlert(isCutter);
    this.setPrimeTowerAlert(isTower);

    // Resolve all visible sibling sub-parts belonging to the offending rigid object
    const targetSids = [];
    const refRec = partId ? this.partMeshes.get(partId) : null;
    const oidStr = objectId != null
      ? String(objectId)
      : (refRec?.meta?.object_id != null ? String(refRec.meta.object_id) : null);
    if (oidStr != null) {
      for (const [sid, rec] of this.partMeshes) {
        if (String(rec.meta?.object_id ?? '') === oidStr) targetSids.push(sid);
      }
    }
    if (!targetSids.length && refRec) targetSids.push(partId);

    // Update surface highlight shader uniforms (exact per-pixel highlight on ONLY the offending part of the print!)
    const { cx, cy, cz } = this.originOffset;
    const bedW = Number(this.meta?.bed_mm?.[0] ?? 256.0);
    const bedH = Number(this.meta?.bed_mm?.[1] ?? 256.0);
    const mat = this._ensureViolSurfaceMat();
    mat.uniforms.uOrigin.value.set(cx, cy, cz);
    mat.uniforms.uBed.value.set(bedW, bedH);
    if (isCutter) {
      const ex = this.meta?.exclude_mm || [0, 0, 18, 28];
      mat.uniforms.uKind.value = 1;
      mat.uniforms.uZone.value.set(Number(ex[0]), Number(ex[1]), Number(ex[2]), Number(ex[3]));
      mat.uniforms.uMaxZ.value = 1e5;
    } else if (isTower) {
      const pt = this._primeTowerData;
      const r = (pt?.brim_rect_mm && pt.brim_rect_mm.length >= 4)
        ? pt.brim_rect_mm
        : ((pt?.rect_mm && pt.rect_mm.length >= 4) ? pt.rect_mm : (clipBbox || [0, 0, 0, 0]));
      mat.uniforms.uKind.value = 2;
      mat.uniforms.uZone.value.set(Number(r[0]), Number(r[1]), Number(r[2]), Number(r[3]));
      mat.uniforms.uMaxZ.value = Number(pt?.height_mm || clipBbox?.[5] || 256.0) + 0.5;
    } else {
      mat.uniforms.uKind.value = 0;
      mat.uniforms.uZone.value.set(0, 0, bedW, bedH);
      mat.uniforms.uMaxZ.value = 1e5;
    }

    // Reuse existing surface overlay meshes when same object is still violating (zero GPU alloc at 60 FPS!)
    const nextKey = targetSids.join('|');
    if (nextKey !== this._violTargetKey) {
      for (const item of (this._violOverlayMeshes || [])) {
        this.violationGroup.remove(item.mesh);
      }
      this._violOverlayMeshes = [];
      for (const sid of targetSids) {
        const rec = this.partMeshes.get(sid);
        if (!rec?.mesh?.geometry) continue;
        const ov = new THREE.Mesh(rec.mesh.geometry, mat);
        ov.renderOrder = 220;
        ov.raycast = () => {}; // never intercept pointer picking/dragging
        this.violationGroup.add(ov);
        this._violOverlayMeshes.push({ sid, mesh: ov });
      }
      this._violTargetKey = nextKey;
    }
    this._syncViolationOverlayTransforms();

    // For out-of-bounds, add a sleek flat glowing red strip along the violated build-plate border(s)
    // (replaces the distracting giant 3D bounding box!)
    this._clearViolationEdgesOnly();
    if (!isCutter && !isTower && Array.isArray(clipBbox) && clipBbox.length >= 6) {
      const [bx0, by0, , bx1, by1] = clipBbox.map(Number);
      const edgeGrp = new THREE.Group();
      const addEdgeStrip = (px, pz, w, d) => {
        const m = new THREE.Mesh(
          new THREE.PlaneGeometry(w, d),
          new THREE.MeshBasicMaterial({ color: 0xff4040, transparent: true, opacity: 0.72, side: THREE.DoubleSide, depthWrite: false })
        );
        m.rotation.x = -Math.PI / 2;
        m.position.set(px, 0.08, pz);
        m.renderOrder = 218;
        edgeGrp.add(m);
      };
      const stripW = 2.6;
      if (bx0 < -0.05) addEdgeStrip(-cx, 0, stripW, bedH);
      if (bx1 > bedW + 0.05) addEdgeStrip(bedW - cx, 0, stripW, bedH);
      if (by0 < -0.05) addEdgeStrip(0, cy, bedW, stripW);
      if (by1 > bedH + 0.05) addEdgeStrip(0, -(bedH - cy), bedW, stripW);
      if (edgeGrp.children.length > 0) {
        this.violationGroup.add(edgeGrp);
        this._violEdgeGroup = edgeGrp;
      }
    }

    if (focus && partId && this.partMeshes.has(partId)) {
      this.selectParts([partId]);
      this.frameSelection(true);
    }
    this.markDirty(2);
  }

  clearDuplicateGhosts() {
    if (!this.ghostGroup) return;
    while (this.ghostGroup.children.length) {
      const ch = this.ghostGroup.children.pop();
      this._disposeObject3D(ch, { disposeGeos: true });
    }
    this.markDirty(2);
  }

  setDuplicateGhosts(previews) {
    this.clearDuplicateGhosts();
    if (!this.ghostGroup || !Array.isArray(previews)) return;
    const { cx, cy } = this.originOffset;
    for (const pv of previews) {
      const rec = this.partMeshes.get(pv.source_id);
      if (!rec) continue;
      rec.mesh.geometry.computeBoundingBox();
      const bb = rec.mesh.geometry.boundingBox;
      const sz = new THREE.Vector3();
      const ct = new THREE.Vector3();
      bb.getSize(sz);
      bb.getCenter(ct);
      const gGeo = new THREE.BoxGeometry(Math.max(2, sz.x), Math.max(2, sz.y), Math.max(2, sz.z));
      const col = pv.parked ? 0xf4c244 : 0x3da5ff;
      const fill = new THREE.Mesh(
        gGeo,
        new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.18, depthWrite: false })
      );
      const wire = new THREE.LineSegments(
        new THREE.EdgesGeometry(gGeo),
        new THREE.LineBasicMaterial({ color: col, transparent: true, opacity: 0.85 })
      );
      const grp = new THREE.Group();
      grp.add(fill, wire);
      grp.position.set(Number(pv.x_mm) - cx, ct.y, -(Number(pv.y_mm) - cy));
      grp.rotation.y = THREE.MathUtils.degToRad(Number(pv.rot_z_deg || 0));
      this.ghostGroup.add(grp);
    }
    this.markDirty(2);
  }

  revertLastPartDrag() {
    if (!this._lastDragStartPositions) return;
    for (const [sid, p0] of this._lastDragStartPositions) {
      const rec = this.partMeshes.get(sid);
      if (rec) rec.mesh.position.copy(p0);
    }
    this._lastDragStartPositions = null;
    this._refreshSelectionBoxes();
    this.markDirty(2);
  }

  _attachedPinsForPartIds(partIds) {
    if (!this.pinGroup?.children?.length) return [];
    const idSet = new Set(partIds || []);
    if (!idSet.size) return [];
    const oidKeys = new Set();
    const pidToOid = new Map();
    const groupBoxes = new Map();
    for (const sid of idSet) {
      const rec = this.partMeshes.get(sid);
      if (!rec) continue;
      const oidKey = rec.meta?.object_id != null ? String(rec.meta.object_id) : `part:${sid}`;
      oidKeys.add(oidKey);
      pidToOid.set(sid, oidKey);
      const box = groupBoxes.get(oidKey) || new THREE.Box3();
      box.expandByObject(rec.mesh);
      groupBoxes.set(oidKey, box);
    }
    // Also include sibling sub-parts sharing the same object_id
    for (const [sid, rec] of this.partMeshes) {
      const oidKey = rec.meta?.object_id != null ? String(rec.meta.object_id) : `part:${sid}`;
      if (oidKeys.has(oidKey) && !idSet.has(sid)) {
        idSet.add(sid);
        pidToOid.set(sid, oidKey);
      }
    }
    const out = [];
    for (const m of this.pinGroup.children) {
      if (!m.visible) continue;
      const pin = m.userData?.pin;
      if (!pin || (this._movingPinId && pin.id === this._movingPinId)) continue;
      let matchedOid = null;
      if (pin.part_id && idSet.has(pin.part_id)) {
        matchedOid = pidToOid.get(pin.part_id) || null;
      }
      if (!matchedOid) {
        let bestDist = 8.0;
        for (const [oidKey, box] of groupBoxes) {
          if (box.isEmpty()) continue;
          const dx = Math.max(box.min.x - m.position.x, 0, m.position.x - box.max.x);
          const dz = Math.max(box.min.z - m.position.z, 0, m.position.z - box.max.z);
          const d = Math.hypot(dx, dz);
          if (d <= bestDist) {
            bestDist = d;
            matchedOid = oidKey;
          }
        }
      }
      if (matchedOid) {
        out.push({
          mesh: m,
          oidKey: matchedOid,
          pos: m.position.clone(),
          normal: (m.userData.baseNormal || m.userData.normal || this._pinUpVec).clone(),
        });
      }
    }
    return out;
  }

  setLivePartRotation(partIds, deg) {
    const ids = Array.isArray(partIds) ? partIds : [];
    const angleDeg = Number(deg || 0);
    const rad = THREE.MathUtils.degToRad(angleDeg);
    const key = ids.join('|');
    if (!this._liveRotOrigin || this._liveRotOrigin.key !== key) {
      // Group sub-parts by rigid object_id so multi-subpart objects pivot cleanly around their shared XY center
      const entries = new Map();
      const groupBoxes = new Map();
      for (const sid of ids) {
        const rec = this.partMeshes.get(sid);
        if (!rec) continue;
        const oidKey = rec.meta?.object_id != null ? String(rec.meta.object_id) : `part:${sid}`;
        entries.set(sid, { oidKey, pos: rec.mesh.position.clone(), rotY: rec.mesh.rotation.y });
        const box = groupBoxes.get(oidKey) || new THREE.Box3();
        box.expandByObject(rec.mesh);
        groupBoxes.set(oidKey, box);
      }
      const pivots = new Map();
      for (const [oidKey, box] of groupBoxes) {
        const ctr = new THREE.Vector3();
        box.getCenter(ctr);
        pivots.set(oidKey, { x: ctr.x, z: ctr.z });
      }
      const attachedPins = this._attachedPinsForPartIds(ids);
      this._liveRotOrigin = { key, entries, pivots, attachedPins };
    }
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    for (const [sid, orig] of this._liveRotOrigin.entries) {
      const rec = this.partMeshes.get(sid);
      if (!rec) continue;
      const piv = this._liveRotOrigin.pivots.get(orig.oidKey);
      if (piv) {
        const ox = orig.pos.x - piv.x;
        const oz = orig.pos.z - piv.z;
        rec.mesh.position.x = piv.x + ox * cos + oz * sin;
        rec.mesh.position.z = piv.z - ox * sin + oz * cos;
      }
      rec.mesh.rotation.y = orig.rotY + rad;
    }
    for (const sp of (this._liveRotOrigin.attachedPins || [])) {
      const piv = this._liveRotOrigin.pivots.get(sp.oidKey);
      if (piv) {
        const ox = sp.pos.x - piv.x;
        const oz = sp.pos.z - piv.z;
        sp.mesh.position.x = piv.x + ox * cos + oz * sin;
        sp.mesh.position.z = piv.z - ox * sin + oz * cos;
      }
      const n0 = sp.normal;
      const rn = new THREE.Vector3(n0.x * cos + n0.z * sin, n0.y, -n0.x * sin + n0.z * cos);
      this._applyPinNormal(sp.mesh, rn);
    }
    if (Math.abs(angleDeg) < 1e-6) {
      this._liveRotOrigin = null;
    }
    this._updatePinScales();
    this._refreshSelectionBoxes();
    this._syncViolationOverlayTransforms();
    if (this.renderer?.shadowMap?.enabled) this.renderer.shadowMap.needsUpdate = true;
    this.markDirty(2);
  }

  commitLivePartRotation() {
    this._liveRotOrigin = null;
    this._updateModelBounds();
    this._refreshSelectionBoxes();
    if (this.renderer?.shadowMap?.enabled) this.renderer.shadowMap.needsUpdate = true;
    this.markDirty(2);
  }

  setLivePartScale(partIds, scaleX, scaleY = null, scaleZ = null) {
    const ids = Array.isArray(partIds) ? partIds : [];
    const clampS = (v) => Math.max(0.05, Math.min(20.0, Number(v || 1.0)));
    const sx = clampS(scaleX);
    const sy = clampS(scaleY == null ? sx : scaleY);
    const sz = clampS(scaleZ == null ? sx : scaleZ);
    const key = ids.join('|');
    if (!this._liveScaleOrigin || this._liveScaleOrigin.key !== key) {
      const entries = new Map();
      const groupBoxes = new Map();
      for (const sid of ids) {
        const rec = this.partMeshes.get(sid);
        if (!rec) continue;
        const oidKey = rec.meta?.object_id != null ? String(rec.meta.object_id) : `part:${sid}`;
        entries.set(sid, {
          oidKey,
          pos: rec.mesh.position.clone(),
          scale: rec.mesh.scale.clone(),
          rotY: rec.mesh.rotation.y,
        });
        const box = groupBoxes.get(oidKey) || new THREE.Box3();
        box.expandByObject(rec.mesh);
        groupBoxes.set(oidKey, box);
      }
      const pivots = new Map();
      for (const [oidKey, box] of groupBoxes) {
        const ctr = new THREE.Vector3();
        box.getCenter(ctr);
        pivots.set(oidKey, { x: ctr.x, z: ctr.z });
      }
      const attachedPins = this._attachedPinsForPartIds(ids);
      this._liveScaleOrigin = { key, entries, pivots, attachedPins };
    }
    for (const [sid, orig] of this._liveScaleOrigin.entries) {
      const rec = this.partMeshes.get(sid);
      if (!rec) continue;
      const piv = this._liveScaleOrigin.pivots.get(orig.oidKey);
      if (piv) {
        rec.mesh.position.x = piv.x + (orig.pos.x - piv.x) * sx;
        rec.mesh.position.z = piv.z + (orig.pos.z - piv.z) * sy;
      }
      // Map world XY scale onto local mesh axes (swapping X/Y when rotated ~90° or ~270°)
      const rotDeg = ((THREE.MathUtils.radToDeg(orig.rotY) % 360) + 360) % 360;
      const swapXY = Math.abs((rotDeg % 180) - 90) < 45;
      const localSx = swapXY ? sy : sx;
      const localSy = swapXY ? sx : sy;
      // Three.js Y = CAD Z (height), Three.js Z = CAD -Y (depth)
      rec.mesh.scale.set(orig.scale.x * localSx, orig.scale.y * sz, orig.scale.z * localSy);
    }
    for (const sp of (this._liveScaleOrigin.attachedPins || [])) {
      const piv = this._liveScaleOrigin.pivots.get(sp.oidKey);
      if (piv) {
        sp.mesh.position.x = piv.x + (sp.pos.x - piv.x) * sx;
        sp.mesh.position.z = piv.z + (sp.pos.z - piv.z) * sy;
      }
      sp.mesh.position.y = sp.pos.y * sz;
    }
    if (Math.abs(sx - 1.0) < 1e-6 && Math.abs(sy - 1.0) < 1e-6 && Math.abs(sz - 1.0) < 1e-6) {
      this._liveScaleOrigin = null;
    }
    this._updatePinScales();
    this._refreshSelectionBoxes();
    this._syncViolationOverlayTransforms();
    if (this.renderer?.shadowMap?.enabled) this.renderer.shadowMap.needsUpdate = true;
    this.markDirty(2);
  }

  commitLivePartScale() {
    this._liveScaleOrigin = null;
    this._updateModelBounds();
    this._refreshSelectionBoxes();
    if (this.renderer?.shadowMap?.enabled) this.renderer.shadowMap.needsUpdate = true;
    this.markDirty(2);
  }

  applyServerMovedObjects(movedObjects) {
    if (!Array.isArray(movedObjects) || !movedObjects.length) return false;
    const { cx, cy } = this.originOffset;
    let movedAny = false;
    for (const mv of movedObjects) {
      const ids = Array.isArray(mv.part_ids) ? mv.part_ids : [];
      const ocx = Number(mv.old_cx) - cx;
      const ocz = -(Number(mv.old_cy) - cy);
      const ncx = Number(mv.new_cx) - cx;
      const ncz = -(Number(mv.new_cy) - cy);
      const rad = THREE.MathUtils.degToRad(Number(mv.rot_z_deg || 0));
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      for (const sid of ids) {
        const rec = this.partMeshes.get(sid);
        if (!rec) continue;
        const ox = rec.mesh.position.x - ocx;
        const oz = rec.mesh.position.z - ocz;
        rec.mesh.position.x = ncx + ox * cos + oz * sin;
        rec.mesh.position.z = ncz - ox * sin + oz * cos;
        rec.mesh.rotation.y += rad;
        movedAny = true;
      }
    }
    if (movedAny) {
      this._liveRotOrigin = null;
      this._updateModelBounds();
      this._refreshSelectionBoxes();
      if (this.renderer?.shadowMap?.enabled) this.renderer.shadowMap.needsUpdate = true;
      this.markDirty(2);
    }
    return movedAny;
  }

  isInteractingWithParts() {
    return Boolean(
      (this._nav && this._nav.mode === 'part_drag')
      || this._liveRotOrigin
      || this._liveScaleOrigin
    );
  }

  getLivePartsForViolationCheck() {
    if (!this.buildPlateMode || !this.partMeshes.size) return [];
    const { cx, cy } = this.originOffset;
    const out = [];
    for (const [sid, rec] of this.partMeshes) {
      const m = rec.meta;
      if (!m || !rec.mesh.visible || m.hidden || m.parked) continue;
      const lp = rec.loadPose;
      if (!lp) {
        out.push(m);
        continue;
      }
      const dRad = rec.mesh.rotation.y - lp.meshRotY;
      const relSx = rec.mesh.scale.x / (lp.meshScaleX || 1.0);
      const relSy = rec.mesh.scale.z / (lp.meshScaleZ || 1.0);
      const relSz = rec.mesh.scale.y / (lp.meshScaleY || 1.0);
      const cos = Math.cos(dRad);
      const sin = Math.sin(dRad);
      const sx0 = lp.localOx * relSx;
      const sz0 = lp.localOz * relSy;
      const pivX = rec.mesh.position.x - (sx0 * cos + sz0 * sin);
      const pivZ = rec.mesh.position.z - (-sx0 * sin + sz0 * cos);
      const liveCx = pivX + cx;
      const liveCy = -pivZ + cy;
      const ocx = lp.objCx;
      const ocy = lp.objCy;
      const baseBb = lp.bbox || m.bbox;
      const z0 = baseBb ? baseBb[2] * relSz : 0;
      const z1 = baseBb ? baseBb[5] * relSz : 10;

      let hull2d = null;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      const srcPoly = lp.hull2d || (baseBb
        ? [[baseBb[0], baseBb[1]], [baseBb[3], baseBb[1]], [baseBb[3], baseBb[4]], [baseBb[0], baseBb[4]]]
        : null);
      if (srcPoly && srcPoly.length >= 3) {
        hull2d = new Array(srcPoly.length);
        for (let i = 0; i < srcPoly.length; i++) {
          const dx = (srcPoly[i][0] - ocx) * relSx;
          const dy = (srcPoly[i][1] - ocy) * relSy;
          const nx = dx * cos - dy * sin + liveCx;
          const ny = dx * sin + dy * cos + liveCy;
          hull2d[i] = [nx, ny];
          if (nx < minX) minX = nx;
          if (ny < minY) minY = ny;
          if (nx > maxX) maxX = nx;
          if (ny > maxY) maxY = ny;
        }
      }
      if (!Number.isFinite(minX)) {
        out.push(m);
        continue;
      }
      out.push({
        id: m.id || sid,
        object_id: m.object_id,
        name: m.name,
        hidden: false,
        parked: false,
        hull_2d: hull2d,
        bbox: [minX, minY, z0, maxX, maxY, z1],
      });
    }
    return out;
  }

  syncPartMetadata(meta) {
    if (!meta) return;
    this.meta = meta;
    const { cx, cy } = this.originOffset;
    const byId = new Map((meta.parts || []).map((p) => [p.id, p]));
    for (const [sid, rec] of this.partMeshes) {
      const p = byId.get(sid);
      if (!p) continue;
      rec.meta = p;
      // Deterministically place every GPU mesh from authoritative absolute pose relative to loadPose
      // (zero cumulative drift across drag, rotate, scale, autofix, hide/show, Undo, and Redo!)
      if (this.buildPlateMode && rec.loadPose && p.pose && typeof p.pose === 'object') {
        const dRad = THREE.MathUtils.degToRad(Number(p.pose.rot_z_deg || 0) - rec.loadPose.rotZDeg);
        const pScale = Number(p.pose.scale || 1.0);
        const relSx = Number(p.pose.scale_x ?? pScale) / (rec.loadPose.scaleX || rec.loadPose.scale || 1.0);
        const relSy = Number(p.pose.scale_y ?? pScale) / (rec.loadPose.scaleY || rec.loadPose.scale || 1.0);
        const relSz = Number(p.pose.scale_z ?? pScale) / (rec.loadPose.scaleZ || rec.loadPose.scale || 1.0);
        const cos = Math.cos(dRad);
        const sin = Math.sin(dRad);
        const pivX = Number(p.pose.cx) - cx;
        const pivZ = -(Number(p.pose.cy) - cy);
        const sx = rec.loadPose.localOx * relSx;
        const sz = rec.loadPose.localOz * relSy;
        rec.mesh.position.x = pivX + sx * cos + sz * sin;
        rec.mesh.position.z = pivZ - sx * sin + sz * cos;
        rec.mesh.rotation.y = rec.loadPose.meshRotY + dRad;
        // Three.js Y = CAD Z (height), Three.js Z = CAD -Y (depth)
        rec.mesh.scale.set(
          (rec.loadPose.meshScaleX || 1.0) * relSx,
          (rec.loadPose.meshScaleY || 1.0) * relSz,
          (rec.loadPose.meshScaleZ || 1.0) * relSy,
        );
      }
      rec.mesh.visible = !p.hidden;
      rec.basePos = rec.mesh.position.clone();
      if (rec.mesh.material) {
        const wantParked = Boolean(p.parked);
        rec.mesh.material.transparent = wantParked;
        rec.mesh.material.opacity = wantParked ? 0.62 : 1.0;
        rec.mesh.material.needsUpdate = true;
      }
    }
    this._liveRotOrigin = null;
    this._liveScaleOrigin = null;
    this._updateModelBounds();
    this._refreshSelectionBoxes();
    this._syncViolationOverlayTransforms();
    if (this.buildPlateMode) {
      if (meta.bed_type) this.setBedType(meta.bed_type);
      if (meta.prime_tower !== undefined) this.setPrimeTower(meta.prime_tower);
    }
    if (this.renderer?.shadowMap?.enabled) this.renderer.shadowMap.needsUpdate = true;
    this.markDirty(2);
  }

  getSelectedScreenAnchor() {
    if (!this.buildPlateMode || this.view3dMode !== 'model' || this.selectedIds.size === 0) return null;
    const box = new THREE.Box3();
    let count = 0;
    for (const sid of this.selectedIds) {
      const rec = this.partMeshes.get(sid);
      if (rec && rec.mesh.visible) {
        box.expandByObject(rec.mesh);
        count++;
      }
    }
    if (!count || box.isEmpty()) return null;
    const topCenter = new THREE.Vector3(
      (box.min.x + box.max.x) * 0.5,
      box.max.y + 4,
      (box.min.z + box.max.z) * 0.5
    );
    const center = new THREE.Vector3();
    box.getCenter(center);
    const rect = this.renderer.domElement.getBoundingClientRect();
    const proj = (v) => {
      const p = v.clone().project(this.camera);
      return {
        x: rect.left + (p.x * 0.5 + 0.5) * rect.width,
        y: rect.top + (-p.y * 0.5 + 0.5) * rect.height,
        visible: p.z >= -1 && p.z <= 1,
      };
    };
    return { top: proj(topCenter), center: proj(center) };
  }

  dispose() {
    this._disposed = true;
    this._loadGen = (this._loadGen || 0) + 1;
    if (this._violSurfaceMat) {
      this._violSurfaceMat.dispose();
      this._violSurfaceMat = null;
    }
    this._anim = null;
    this._dirtyFrames = 0;
    this._rafScheduled = false;
    if (this._rafId != null) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
    if (this._onWindowBlur) {
      window.removeEventListener('blur', this._onWindowBlur);
      this._onWindowBlur = null;
    }
    for (const tk of ['_dragResRestoreTimer', '_singleTapTimer', '_longPressTimer', '_pivotHideTimer']) {
      if (this[tk]) {
        clearTimeout(this[tk]);
        this[tk] = null;
      }
    }
    try { this.clearSlice3D?.(); } catch (_) {}
    try { this.clearRegionPatch?.(); } catch (_) {}
    try { this.clearViolationHighlight?.(); } catch (_) {}
    try { this.clearDuplicateGhosts?.(); } catch (_) {}
    try { this.setPins?.([]); } catch (_) {}
    try {
      for (const rec of this.partMeshes.values()) {
        rec.mesh?.geometry?.dispose?.();
        this._disposeMaterial(rec.mesh?.material);
        rec.edgesGeo?.dispose?.();
      }
      this.partMeshes.clear();
    } catch (_) {}
    try {
      const sharedPinGeoSet = new Set(Object.values(this._pinGeos || {}).filter(Boolean));
      for (const obj of [
        this.nozzleGroup,
        this.pinGroup,
        this.ghostGroup,
        this.violationGroup,
        this.findingHighlightGroup,
        this.ground,
        this.grid,
        this.pivotDot,
        this.previewPinMesh,
        this._transitionTrail,
        this._amsStations,
        this.selectionHelpers,
        this.cutterZoneGroup,
        this.primeTowerGroup,
      ]) {
        this._disposeObject3D(obj, { disposeGeos: true, skipGeos: sharedPinGeoSet });
      }
      for (const g of sharedPinGeoSet) g?.dispose?.();
      this.bambuPlate?.dispose?.();
      this.bambuPlate = null;
      this._pinGeos = null;
      this._pinEnvRT?.dispose?.();
      this._pinEnvRT = null;
      this._pinEnvMap?.dispose?.();
      this._pinEnvMap = null;
      this._selRimMat?.dispose?.();
      this._selRimMat = null;
      this._ghostMat?.dispose?.();
      this._ghostMat = null;
      this._transitionTrailMat?.dispose?.();
      this._transitionTrailMat = null;
    } catch (_) {}
    try { this.controls?.dispose?.(); } catch (_) {}
    try {
      this.renderer?.dispose?.();
      this.renderer?.domElement?.remove?.();
    } catch (_) {}
  }
}

Object.assign(AssemblyView.prototype, pinLayerMethods, sliceEngineMethods);
