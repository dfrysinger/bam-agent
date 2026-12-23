// 3D Assembly Color Studio — Three.js PBR studio viewport supporting Bambu .3mf, .stl,
// STL directories, .obj, and .glb/.gltf with live filament finishes, explode slider,
// click-to-select parts, 3D shared pins, and pixel-exact live canvas capture.

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { reportTelemetry, setTelemetryBreadcrumb, recordRenderFrame } from '/telemetry.js';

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

function heatRgb(t) {
  const clamped = Math.max(0, Math.min(1, t));
  const stops = [[40, 95, 245], [30, 215, 235], [65, 220, 95], [245, 215, 45], [245, 55, 45]];
  const pos = clamped * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(pos));
  const f = pos - i;
  const a = stops[i], b = stops[i + 1];
  return [
    (a[0] + (b[0] - a[0]) * f) / 255,
    (a[1] + (b[1] - a[1]) * f) / 255,
    (a[2] + (b[2] - a[2]) * f) / 255,
  ];
}

function pointToSegDistSq2D(px, py, x0, y0, x1, y1) {
  const vx = x1 - x0, vy = y1 - y0;
  const lenSq = vx * vx + vy * vy;
  if (lenSq < 1e-8) {
    const dx = px - x0, dy = py - y0;
    return dx * dx + dy * dy;
  }
  const t = Math.max(0, Math.min(1, ((px - x0) * vx + (py - y0) * vy) / lenSq));
  const cx = x0 + t * vx, cy = y0 + t * vy;
  const dx = px - cx, dy = py - cy;
  return dx * dx + dy * dy;
}

// Closed 3D extruded filament stadium bead with gently arched crown & baked inter-bead groove AO.
// Unit X length [-0.5..0.5], Y height [-0.5..0.5], Z width [-0.5..0.5].
// Linear vertex AO multiplies cleanly with InstancedMesh instanceColor at zero runtime cost,
// making parallel extrusion lines razor-clear even across large flat top surfaces & 2D Top view.
function makeBeadGeometry() {
  const pos = [];
  const norm = [];
  const col = [];
  const pushTri = (a, b, c, na, nb, nc, ca, cb, cc) => {
    pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    norm.push(na[0], na[1], na[2], nb[0], nb[1], nb[2], nc[0], nc[1], nc[2]);
    col.push(ca, ca, ca, cb, cb, cb, cc, cc, cc);
  };
  const pushSideQuad = (p0, p1) => {
    const a = [-0.5, p0[0], p0[1]], b = [-0.5, p1[0], p1[1]];
    const c = [ 0.5, p1[0], p1[1]], d = [ 0.5, p0[0], p0[1]];
    const n0 = [0, p0[2], p0[3]], n1 = [0, p1[2], p1[3]];
    pushTri(a, b, c, n0, n1, n1, p0[4], p1[4], p1[4]);
    pushTri(a, c, d, n0, n1, n0, p0[4], p1[4], p0[4]);
  };

  // Clockwise profile in (y, z): [y, z, ny, nz, linearAO]
  // Both top crown AND flat first-layer underside have bright centers + dark inter-bead weld valleys
  // so looking up from underneath the build plate is just as crisp and legible as looking from above!
  const ring = [
    [ 0.49, -0.28,  0.94, -0.34, 0.86], // left inner shoulder
    [ 0.54,  0.00,  1.00,  0.00, 1.00], // arched crown center
    [ 0.49,  0.28,  0.94,  0.34, 0.86], // right inner shoulder
    [ 0.34,  0.44,  0.62,  0.78, 0.52], // right outer shoulder
    [ 0.00,  0.50,  0.00,  1.00, 0.22], // right inter-bead weld valley
    [-0.50,  0.30, -0.86,  0.50, 0.72], // right bottom shoulder
    [-0.50,  0.00, -1.00,  0.00, 0.92], // flat bottom center
    [-0.50, -0.30, -0.86, -0.50, 0.72], // left bottom shoulder
    [ 0.00, -0.50,  0.00, -1.00, 0.22], // left inter-bead weld valley
    [ 0.34, -0.44,  0.62, -0.78, 0.52], // left outer shoulder
  ];

  for (let i = 0; i < ring.length; i++) {
    pushSideQuad(ring[i], ring[(i + 1) % ring.length]);
  }

  // Solid closed end caps at x = +0.5 and x = -0.5
  const c0 = ring[0];
  for (let i = 1; i < ring.length - 1; i++) {
    const c1 = ring[i], c2 = ring[i + 1];
    pushTri(
      [0.5, c0[0], c0[1]], [0.5, c1[0], c1[1]], [0.5, c2[0], c2[1]],
      [1, 0, 0], [1, 0, 0], [1, 0, 0],
      c0[4], c1[4], c2[4]
    );
    pushTri(
      [-0.5, c0[0], c0[1]], [-0.5, c2[0], c2[1]], [-0.5, c1[0], c1[1]],
      [-1, 0, 0], [-1, 0, 0], [-1, 0, 0],
      c0[4], c2[4], c1[4]
    );
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  return geo;
}

// Indexed compact closed capsule-ended bead for close-up patches & smaller prints:
// - Straight shaft (10 tris: top crown, dark inter-bead side walls, solid flat underside)
// - Width-invariant rounded semicircular caps at both ends (scaled by segW/segLen in GPU vertex shader!)
// -> 46 indexed verts vs 90 unindexed verts (~2x fewer vertex invocations), zero corner notches, solid from underneath!
function makeFastBeadGeometry() {
  const pos = [];
  const norm = [];
  const col = [];
  const capX = [];
  const idx = [];
  const addVert = (p, n, ao, cx) => {
    const id = pos.length / 3;
    pos.push(p[0], p[1], p[2]);
    norm.push(n[0], n[1], n[2]);
    col.push(ao, ao, ao);
    capX.push(cx);
    return id;
  };
  const pushStrip = (strip) => {
    const k = strip.length;
    const base = pos.length / 3;
    for (let i = 0; i < k; i++) {
      const p = strip[i];
      addVert([-0.5, p[0], p[1]], [0, p[2], p[3]], p[4], 0);
    }
    for (let i = 0; i < k; i++) {
      const p = strip[i];
      addVert([0.5, p[0], p[1]], [0, p[2], p[3]], p[4], 0);
    }
    for (let i = 0; i < k - 1; i++) {
      const a = base + i, b = base + i + 1, c = base + k + i + 1, d = base + k + i;
      idx.push(a, b, c, a, c, d);
    }
  };
  // Straight shaft: top + side walls (3 quads = 6 tris, 8 verts)
  pushStrip([
    [-0.50, -0.46,  0.00, -1.00, 0.24],
    [ 0.48, -0.38,  0.88, -0.47, 0.92],
    [ 0.48,  0.38,  0.88,  0.47, 0.92],
    [-0.50,  0.46,  0.00,  1.00, 0.24],
  ]);
  // Solid flat underside with crisp inter-bead groove AO (2 quads = 4 tris, 6 verts, outward normal = -Y)
  pushStrip([
    [-0.50,  0.46, -1.00,  0.00, 0.26],
    [-0.50,  0.00, -1.00,  0.00, 0.90],
    [-0.50, -0.46, -1.00,  0.00, 0.26],
  ]);

  // Width-invariant 4-segment exact-inscribed semicircular end caps at x = +0.5 and x = -0.5:
  // Every arc vertex satisfies cx^2 + z^2 == R^2 (R_top = 0.38, R_bot = 0.46) so caps NEVER bulge
  // outside the shaft on concave curves while seamlessly closing outer-bend cracks between short G-code steps!
  const addEndCap = (sign) => {
    const xBase = sign * 0.5;
    const yT = 0.476;
    const yB = -0.496;
    const s = sign;
    const c45 = 0.70710678;
    const rT = 0.38, rB = 0.46;
    // Angles from -90 deg (z=-R) -> -45 -> 0 (apex +R) -> +45 -> +90 (z=+R)
    const topPts = [
      { cx: 0.0001 * s,     z: -rT * s,       n: [0.00,       0.88, -0.47 * s],      ao: 0.92 },
      { cx: rT * c45 * s,   z: -rT * c45 * s, n: [0.33 * s,   0.88, -0.33 * s],      ao: 0.92 },
      { cx: rT * s,         z:  0.00,         n: [0.47 * s,   0.88,  0.00],          ao: 0.92 },
      { cx: rT * c45 * s,   z:  rT * c45 * s, n: [0.33 * s,   0.88,  0.33 * s],      ao: 0.92 },
      { cx: 0.0001 * s,     z:  rT * s,       n: [0.00,       0.88,  0.47 * s],      ao: 0.92 },
    ];
    const botPts = [
      { cx: 0.0001 * s,     z: -rB * s,       n: [0.00,       0.00, -1.00 * s],      ao: 0.24 },
      { cx: rB * c45 * s,   z: -rB * c45 * s, n: [c45 * s,    0.00, -c45 * s],       ao: 0.24 },
      { cx: rB * s,         z:  0.00,         n: [1.00 * s,   0.00,  0.00],          ao: 0.24 },
      { cx: rB * c45 * s,   z:  rB * c45 * s, n: [c45 * s,    0.00,  c45 * s],       ao: 0.24 },
      { cx: 0.0001 * s,     z:  rB * s,       n: [0.00,       0.00,  1.00 * s],      ao: 0.24 },
    ];
    const upN = [0, 1, 0];
    const dnN = [0, -1, 0];
    // Top cap fan (5 verts, 3 tris, +Y outward)
    const tc = topPts.map((pt) => addVert([xBase, yT, pt.z], upN, 0.92, pt.cx));
    idx.push(tc[0], tc[4], tc[3], tc[0], tc[3], tc[2], tc[0], tc[2], tc[1]);
    // Bottom cap fan (5 verts, 3 tris, -Y outward)
    const bc = botPts.map((pt) => addVert([xBase, yB, pt.z], dnN, 0.72, pt.cx));
    idx.push(bc[0], bc[3], bc[4], bc[0], bc[2], bc[3], bc[0], bc[1], bc[2]);
    // 4 outer rounded side-wall quads (10 verts, 8 tris)
    const ts = topPts.map((pt) => addVert([xBase, yT, pt.z], pt.n, pt.ao, pt.cx));
    const bs = botPts.map((pt) => addVert([xBase, yB, pt.z], pt.n, pt.ao, pt.cx));
    for (let k = 0; k < 4; k++) {
      idx.push(ts[k], ts[k + 1], bs[k], ts[k + 1], bs[k + 1], bs[k]);
    }
  };
  addEndCap(+1);
  addEndCap(-1);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  geo.setAttribute('aCapX', new THREE.Float32BufferAttribute(capX, 1));
  geo.setIndex(idx);
  return geo;
}

// Ultra-lean indexed closed trapezoidal stadium bead (12 tris, 20 verts vs 30 tris / 90 verts):
// Used for massive >200k-segment base stacks while close-up hiResPatch & active topMesh keep full rounded caps!
// Cuts base triangles by 2.5x and vertex-shader invocations by 4.5x with identical crown/groove shading & solid underside.
function makeLeanBeadGeometry() {
  const pos = [
    // Shaft ring at x = -0.5 (verts 0..3) & x = +0.5 (verts 4..7): top crown + dark weld-valley side walls
    -0.5, -0.50, -0.46,  -0.5,  0.48, -0.38,  -0.5,  0.48,  0.38,  -0.5, -0.50,  0.46,
     0.5, -0.50, -0.46,   0.5,  0.48, -0.38,   0.5,  0.48,  0.38,   0.5, -0.50,  0.46,
    // Flat underside (verts 8..11)
    -0.5, -0.50,  0.46,  -0.5, -0.50, -0.46,   0.5, -0.50, -0.46,   0.5, -0.50,  0.46,
    // +X end cap (verts 12..15)
     0.5, -0.50, -0.46,   0.5,  0.48, -0.38,   0.5,  0.48,  0.38,   0.5, -0.50,  0.46,
    // -X end cap (verts 16..19)
    -0.5, -0.50, -0.46,  -0.5,  0.48, -0.38,  -0.5,  0.48,  0.38,  -0.5, -0.50,  0.46,
  ];
  const norm = [
    0, 0, -1,   0, 0.88, -0.47,   0, 0.88, 0.47,   0, 0, 1,
    0, 0, -1,   0, 0.88, -0.47,   0, 0.88, 0.47,   0, 0, 1,
    0, -1, 0,   0, -1, 0,         0, -1, 0,        0, -1, 0,
    1, 0, 0,    1, 0, 0,          1, 0, 0,         1, 0, 0,
   -1, 0, 0,   -1, 0, 0,         -1, 0, 0,        -1, 0, 0,
  ];
  const aoVals = [
    0.24, 0.92, 0.92, 0.24,
    0.24, 0.92, 0.92, 0.24,
    0.72, 0.72, 0.72, 0.72,
    0.24, 0.92, 0.92, 0.24,
    0.24, 0.92, 0.92, 0.24,
  ];
  const col = new Float32Array(aoVals.length * 3);
  for (let i = 0; i < aoVals.length; i++) {
    col[i * 3] = aoVals[i];
    col[i * 3 + 1] = aoVals[i];
    col[i * 3 + 2] = aoVals[i];
  }
  const idx = [
    // Shaft: left wall, top crown, right wall
    0, 1, 5,  0, 5, 4,
    1, 2, 6,  1, 6, 5,
    2, 3, 7,  2, 7, 6,
    // Underside
    8, 9, 10,  8, 10, 11,
    // +X cap
    12, 13, 14,  12, 14, 15,
    // -X cap
    16, 18, 17,  16, 19, 18,
  ];
  const capXArr = new Float32Array(20);
  // Tag +X (verts 12..15) and -X (verts 16..19) flat end caps with tiny sign sentinel for cut-face shading
  capXArr.fill( 0.0001, 12, 16);
  capXArr.fill(-0.0001, 16, 20);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  geo.setAttribute('aCapX', new THREE.Float32BufferAttribute(capXArr, 1));
  geo.setIndex(idx);
  return geo;
}

// Compute packed signed-int8 miter slopes (m0, m1) in [-1.25, +1.25] for a layer's XZ segments so
// adjacent beads weld vertex-for-vertex along their exact half-angle bisector (tan(theta/2)):
//   - Fast sequential check handles >96% of extrusion steps in O(1) without allocations
//   - Per-layer 0.14mm spatial grid (3x3 lookup) welds closed-loop Z-seams & brick boundaries,
//     snapping <=0.12mm forward Z-seam coast/wipe gaps to their midpoint so loops close watertight!
//   - Encodes m0 = +t at start (x=-0.5) and m1 = -t at end (x=+0.5) in [-125..+125], and reserves
//     +127 (_MITER_OPEN_I8) to mark true unmatched open extrusion ends (so internal end-caps stay hidden).
const _MITER_MAX = 3.0;
const _MITER_I8_MAX = 125;
const _MITER_OPEN_I8 = 127;
const _MITER_COS_LIMIT = -0.80; // Exact vertex-welded miters up to ~143 deg; extreme hairpins stay closed-capped
function _packMiterI8(m) {
  const q = Math.round((m / _MITER_MAX) * _MITER_I8_MAX);
  return q < -_MITER_I8_MAX ? -_MITER_I8_MAX : (q > _MITER_I8_MAX ? _MITER_I8_MAX : q);
}
// Visual-priority height bias (5-micron Int16 steps matching hy*200 packing) so coplanar overlapping
// Outer Wall > Inner Wall > Floating Shell/Bridge > Infill cleanly win depth tests with zero Z-fighting!
function _featHyBias(featIdx) {
  if (featIdx === 0) return 0.0;
  if (featIdx === 1 || featIdx === 2 || featIdx === 4 || featIdx === 5) return -0.005;
  if (featIdx === 3 || featIdx === 6 || featIdx === 9 || featIdx === 10) return -0.010;
  return -0.015;
}

function _miterTanFromDirs(u0x, u0z, u1x, u1z) {
  const cos = u0x * u1x + u0z * u1z;
  if (cos <= _MITER_COS_LIMIT) return null;
  const sin = u0x * u1z - u0z * u1x;
  const t = sin / (1.0 + cos);
  return t < -_MITER_MAX ? -_MITER_MAX : (t > _MITER_MAX ? _MITER_MAX : t);
}
function computeLayerMitersFromCoords(x0Arr, z0Arr, x1Arr, z1Arr, yArr, cnt, outI8, outMatchedStart = null, outMatchedEnd = null) {
  outI8.fill(_MITER_OPEN_I8, 0, cnt * 2);
  if (outMatchedStart) outMatchedStart.fill(0, 0, cnt);
  if (outMatchedEnd) outMatchedEnd.fill(0, 0, cnt);
  if (cnt <= 1) return;
  const ux = new Float32Array(cnt);
  const uz = new Float32Array(cnt);
  const valid = new Uint8Array(cnt);
  const matchedStart = outMatchedStart || new Uint8Array(cnt);
  const matchedEnd = outMatchedEnd || new Uint8Array(cnt);
  for (let i = 0; i < cnt; i++) {
    const dx = x1Arr[i] - x0Arr[i];
    const dz = z1Arr[i] - z0Arr[i];
    const l = Math.hypot(dx, dz);
    if (l >= 0.01) {
      ux[i] = dx / l;
      uz[i] = dz / l;
      valid[i] = 1;
    }
  }
  const tolSq = 0.06 * 0.06;
  // Pass 1: fast sequential polyline neighbor check (covers >96% of joints with zero Map lookups)
  for (let i = 1; i < cnt; i++) {
    if (!valid[i - 1] || !valid[i]) continue;
    if (yArr && Math.abs(yArr[i] - yArr[i - 1]) > 0.04) continue;
    const dx = x0Arr[i] - x1Arr[i - 1];
    const dz = z0Arr[i] - z1Arr[i - 1];
    const d2 = dx * dx + dz * dz;
    if (d2 <= tolSq) {
      if (d2 > 0.004 * 0.004) {
        const mx = 0.5 * (x1Arr[i - 1] + x0Arr[i]);
        const mz = 0.5 * (z1Arr[i - 1] + z0Arr[i]);
        x1Arr[i - 1] = mx; z1Arr[i - 1] = mz;
        x0Arr[i] = mx;     z0Arr[i] = mz;
      }
      const t = _miterTanFromDirs(ux[i - 1], uz[i - 1], ux[i], uz[i]);
      if (t !== null) {
        outI8[(i - 1) * 2 + 1] = _packMiterI8(-t);
        outI8[i * 2] = _packMiterI8(t);
      }
      matchedEnd[i - 1] = 1;
      matchedStart[i] = 1;
    }
  }
  // Pass 2: spatial endpoint hash with 0.14mm grid & 3x3 lookup for remaining open ends
  // (guarantees finding every closed-loop Z-seam & brick-boundary join within 0.12mm!)
  const seamTolSq = 0.12 * 0.12;
  const invCell = 1.0 / 0.14;
  const startsMap = new Map();
  const cellKey = (gx, gz) => (gx + 65536) * 131072 + (gz + 65536);
  for (let i = 0; i < cnt; i++) {
    if (!valid[i] || matchedStart[i]) continue;
    const gx = Math.floor(x0Arr[i] * invCell);
    const gz = Math.floor(z0Arr[i] * invCell);
    const k = cellKey(gx, gz);
    const cur = startsMap.get(k);
    if (cur === undefined) startsMap.set(k, i);
    else if (typeof cur === 'number') startsMap.set(k, [cur, i]);
    else cur.push(i);
  }
  if (startsMap.size === 0) return;
  for (let i = 0; i < cnt; i++) {
    if (!valid[i] || matchedEnd[i]) continue;
    const ex = x1Arr[i];
    const ez = z1Arr[i];
    const gx = Math.floor(ex * invCell);
    const gz = Math.floor(ez * invCell);
    let bestJ = -1;
    let bestD2 = seamTolSq;
    for (let ox = -1; ox <= 1; ox++) {
      for (let oz = -1; oz <= 1; oz++) {
        const cur = startsMap.get(cellKey(gx + ox, gz + oz));
        if (cur === undefined) continue;
        if (typeof cur === 'number') {
          if (cur !== i && !matchedStart[cur] && (!yArr || Math.abs(yArr[cur] - yArr[i]) <= 0.04)) {
            const dx = x0Arr[cur] - ex;
            const dz = z0Arr[cur] - ez;
            const d2 = dx * dx + dz * dz;
            if (d2 <= bestD2) {
              const cos = ux[i] * ux[cur] + uz[i] * uz[cur];
              if (d2 <= tolSq || cos > -0.26) { bestD2 = d2; bestJ = cur; }
            }
          }
        } else {
          for (let b = 0; b < cur.length; b++) {
            const j = cur[b];
            if (j === i || matchedStart[j]) continue;
            if (yArr && Math.abs(yArr[j] - yArr[i]) > 0.04) continue;
            const dx = x0Arr[j] - ex;
            const dz = z0Arr[j] - ez;
            const d2 = dx * dx + dz * dz;
            if (d2 <= bestD2) {
              const cos = ux[i] * ux[j] + uz[i] * uz[j];
              if (d2 <= tolSq || cos > -0.26) { bestD2 = d2; bestJ = j; }
            }
          }
        }
      }
    }
    if (bestJ >= 0) {
      if (bestD2 > 0.004 * 0.004) {
        const mx = 0.5 * (x1Arr[i] + x0Arr[bestJ]);
        const mz = 0.5 * (z1Arr[i] + z0Arr[bestJ]);
        x1Arr[i] = mx;     z1Arr[i] = mz;
        x0Arr[bestJ] = mx; z0Arr[bestJ] = mz;
      }
      const t = _miterTanFromDirs(ux[i], uz[i], ux[bestJ], uz[bestJ]);
      if (t !== null) {
        outI8[i * 2 + 1] = _packMiterI8(-t);
        outI8[bestJ * 2] = _packMiterI8(t);
      }
      matchedEnd[i] = 1;
      matchedStart[bestJ] = 1;
    }
  }
}

// Revolved circular 3D joint cap sharing the EXACT radial cross-section profile, normals, and groove AO
// of makeBeadGeometry() (unit diameter 1.0 in X/Z, height [-0.495..+0.54] in Y).
// Placed at every segment endpoint (and disconnected polyline start) with scale (w, hy, w):
// - Inside straight beads, Y_puck(r) < Y_bead(|z|) strictly -> zero Z-fighting!
// - Along each perpendicular bead endplane, position, normal, and AO match continuously ->
//   crisp self-mitered inner corners and silky-smooth rounded outer turns like real extruded filament!
function makeJointCapGeometry(radialSegs = 12) {
  const pos = [];
  const norm = [];
  const col = [];
  const pushTri = (a, b, c, na, nb, nc, ca, cb, cc) => {
    pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    norm.push(na[0], na[1], na[2], nb[0], nb[1], nb[2], nc[0], nc[1], nc[2]);
    col.push(ca, ca, ca, cb, cb, cb, cc, cc, cc);
  };

  // Profile [r, y, nr, ny, linearAO] matching makeBeadGeometry() ring identically.
  // Bottom sits 0.005 inside -0.50 to prevent coplanar bottom-face Z-fighting when viewing from below.
  const prof = [
    [0.00,  0.54,  0.00,  1.00, 1.00], // arched crown apex
    [0.28,  0.49,  0.34,  0.94, 0.86], // inner shoulder
    [0.44,  0.34,  0.78,  0.62, 0.52], // outer shoulder
    [0.50,  0.00,  1.00,  0.00, 0.22], // inter-bead weld valley
    [0.30, -0.495, 0.50, -0.86, 0.72], // bottom shoulder
  ];

  // Circumscribe polygon slightly (1 / cos(pi / radialSegs)) so even facet midpoints match or exceed
  // makeBeadGeometry()'s full radius R, eliminating undersized corner step-ins & exposed end-cap slivers up close.
  const circumScale = 1 / Math.cos(Math.PI / Math.max(8, radialSegs));
  const cosA = new Float32Array(radialSegs + 1);
  const sinA = new Float32Array(radialSegs + 1);
  for (let s = 0; s <= radialSegs; s++) {
    const a = (s / radialSegs) * Math.PI * 2;
    cosA[s] = Math.cos(a) * circumScale;
    sinA[s] = Math.sin(a) * circumScale;
  }

  // Crown fan from apex prof[0] to prof[1]
  const ap = prof[0], r1 = prof[1];
  const apexP = [0, ap[1], 0], apexN = [0, 1, 0];
  for (let s = 0; s < radialSegs; s++) {
    const c0 = cosA[s], s0 = sinA[s], c1 = cosA[s + 1], s1 = sinA[s + 1];
    const p10 = [r1[0] * c0, r1[1], r1[0] * s0];
    const p11 = [r1[0] * c1, r1[1], r1[0] * s1];
    const n10 = [r1[2] * c0, r1[3], r1[2] * s0];
    const n11 = [r1[2] * c1, r1[3], r1[2] * s1];
    // Outward (+Y) winding: (apex, p11, p10)
    pushTri(apexP, p11, p10, apexN, n11, n10, ap[4], r1[4], r1[4]);
  }

  // Revolved side bands between prof[k] and prof[k+1]
  for (let k = 1; k < prof.length - 1; k++) {
    const u = prof[k], v = prof[k + 1];
    for (let s = 0; s < radialSegs; s++) {
      const c0 = cosA[s], s0 = sinA[s], c1 = cosA[s + 1], s1 = sinA[s + 1];
      const p00 = [u[0] * c0, u[1], u[0] * s0];
      const p01 = [u[0] * c1, u[1], u[0] * s1];
      const p10 = [v[0] * c0, v[1], v[0] * s0];
      const p11 = [v[0] * c1, v[1], v[0] * s1];
      const n00 = [u[2] * c0, u[3], u[2] * s0];
      const n01 = [u[2] * c1, u[3], u[2] * s1];
      const n10 = [v[2] * c0, v[3], v[2] * s0];
      const n11 = [v[2] * c1, v[3], v[2] * s1];
      pushTri(p00, p01, p11, n00, n01, n11, u[4], u[4], v[4]);
      pushTri(p00, p11, p10, n00, n11, n10, u[4], v[4], v[4]);
    }
  }

  // Bottom cap closing prof[last] (bright center AO matching makeBeadGeometry() flat underside!)
  const bot = prof[prof.length - 1];
  const botC = [0, bot[1], 0], botN = [0, -1, 0];
  for (let s = 0; s < radialSegs; s++) {
    const c0 = cosA[s], s0 = sinA[s], c1 = cosA[s + 1], s1 = sinA[s + 1];
    const p0 = [bot[0] * c0, bot[1], bot[0] * s0];
    const p1 = [bot[0] * c1, bot[1], bot[0] * s1];
    pushTri(botC, p0, p1, botN, botN, botN, 0.92, bot[4], bot[4]);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  return geo;
}

// CAD & 3MF use Z-up; Three.js uses Y-up -> map (x, y, z)_cad -> (x, z, -y)_three
const Z_UP_TO_Y_UP = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);

// IEC 61966-2-1 sRGB [0..255] -> Linear [0..255] LUT so normalized Uint8 vertex colors match
// Three.js r163 linear working color space (identical to THREE.Color(hex) under ACES tone mapping).
const SRGB_TO_LINEAR_U8 = (() => {
  const lut = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    const lin = c <= 0.04045 ? (c / 12.92) : Math.pow((c + 0.055) / 1.055, 2.4);
    lut[i] = Math.max(0, Math.min(255, Math.round(lin * 255)));
  }
  return lut;
})();

// Compute smooth normals on curves while keeping CAD edges sharper than `creaseDeg` razor-sharp,
// AND extract crisp feature-edge LineSegments geometry in the same pass using integer edge keys
// (~50x faster than THREE.EdgesGeometry on large non-indexed CAD meshes, so first-click highlight is instant).
function buildCreaseGeometry(posArr, idxArr, creaseDeg = 35, edgeDeg = 28, triRgb = null) {
  const cosThresh = Math.cos(THREE.MathUtils.degToRad(creaseDeg));
  const cosEdge = Math.cos(THREE.MathUtils.degToRad(edgeDeg));
  const nTris = idxArr ? (idxArr.length / 3) : (posArr.length / 9);
  const fNormals = new Float32Array(nTris * 3);

  // Compute unit face normal for each triangle
  for (let t = 0; t < nTris; t++) {
    const i0 = idxArr ? idxArr[t * 3] * 3 : t * 9;
    const i1 = idxArr ? idxArr[t * 3 + 1] * 3 : t * 9 + 3;
    const i2 = idxArr ? idxArr[t * 3 + 2] * 3 : t * 9 + 6;
    const ax = posArr[i1] - posArr[i0], ay = posArr[i1 + 1] - posArr[i0 + 1], az = posArr[i1 + 2] - posArr[i0 + 2];
    const bx = posArr[i2] - posArr[i0], by = posArr[i2 + 1] - posArr[i0 + 1], bz = posArr[i2 + 2] - posArr[i0 + 2];
    let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-10) { nx /= len; ny /= len; nz /= len; }
    else { nx = 0; ny = 1; nz = 0; }
    fNormals[t * 3] = nx; fNormals[t * 3 + 1] = ny; fNormals[t * 3 + 2] = nz;
  }

  const outPos = new Float32Array(nTris * 9);
  const outNorm = new Float32Array(nTris * 9);
  let edgesGeo = null;

  if (idxArr) {
    // Build vertex -> incident triangle list using compact CSR arrays (fast even for 100k+ tris)
    const nVerts = posArr.length / 3;
    const counts = new Uint32Array(nVerts);
    for (let k = 0; k < idxArr.length; k++) counts[idxArr[k]]++;
    const offsets = new Uint32Array(nVerts + 1);
    for (let v = 0; v < nVerts; v++) offsets[v + 1] = offsets[v] + counts[v];
    const adj = new Uint32Array(idxArr.length);
    const cur = new Uint32Array(offsets);
    for (let t = 0; t < nTris; t++) {
      adj[cur[idxArr[t * 3]]++] = t;
      adj[cur[idxArr[t * 3 + 1]]++] = t;
      adj[cur[idxArr[t * 3 + 2]]++] = t;
    }

    for (let t = 0; t < nTris; t++) {
      const fnx = fNormals[t * 3], fny = fNormals[t * 3 + 1], fnz = fNormals[t * 3 + 2];
      for (let c = 0; c < 3; c++) {
        const vi = idxArr[t * 3 + c];
        const o = (t * 3 + c) * 3;
        outPos[o] = posArr[vi * 3];
        outPos[o + 1] = posArr[vi * 3 + 1];
        outPos[o + 2] = posArr[vi * 3 + 2];

        let sx = 0, sy = 0, sz = 0;
        const start = offsets[vi], end = offsets[vi + 1];
        for (let j = start; j < end; j++) {
          const nt = adj[j];
          const nx = fNormals[nt * 3], ny = fNormals[nt * 3 + 1], nz = fNormals[nt * 3 + 2];
          if (fnx * nx + fny * ny + fnz * nz >= cosThresh) {
            sx += nx; sy += ny; sz += nz;
          }
        }
        const sl = Math.hypot(sx, sy, sz);
        if (sl > 1e-10) { outNorm[o] = sx / sl; outNorm[o + 1] = sy / sl; outNorm[o + 2] = sz / sl; }
        else { outNorm[o] = fnx; outNorm[o + 1] = fny; outNorm[o + 2] = fnz; }
      }
    }
  } else {
    // Non-indexed STL/OBJ: flat face normals keep CAD edges crisp
    outPos.set(posArr);
    for (let t = 0; t < nTris; t++) {
      const fnx = fNormals[t * 3], fny = fNormals[t * 3 + 1], fnz = fNormals[t * 3 + 2];
      for (let c = 0; c < 3; c++) {
        const o = (t * 3 + c) * 3;
        outNorm[o] = fnx; outNorm[o + 1] = fny; outNorm[o + 2] = fnz;
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(outPos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(outNorm, 3));
  if (triRgb && triRgb.length >= nTris * 3) {
    const outCol = new Uint8Array(nTris * 9);
    for (let t = 0; t < nTris; t++) {
      const r = SRGB_TO_LINEAR_U8[triRgb[t * 3]];
      const g = SRGB_TO_LINEAR_U8[triRgb[t * 3 + 1]];
      const b = SRGB_TO_LINEAR_U8[triRgb[t * 3 + 2]];
      const o = t * 9;
      outCol[o] = r; outCol[o + 1] = g; outCol[o + 2] = b;
      outCol[o + 3] = r; outCol[o + 4] = g; outCol[o + 5] = b;
      outCol[o + 6] = r; outCol[o + 7] = g; outCol[o + 8] = b;
    }
    geo.setAttribute('color', new THREE.BufferAttribute(outCol, 3, true));
  }
  geo.computeBoundingBox();
  return { geo, edgesGeo };
}

export class AssemblyView {
  constructor(host, callbacks, opts = {}) {
    this.host = host;
    this.cb = callbacks;
    this.meshBaseUrl = opts.meshBaseUrl || '/api/assembly/mesh';
    this.buildPlateMode = !!opts.buildPlateMode;
    this.finishPresets = DEFAULT_FINISHES;
    this.meta = null;
    this._loadGen = 0;
    this._modelBox = null;           // cached visible model Box3 for cutaway interior detection
    this._camCutting = false;        // true when camera inspection cutaway intersects uncut model bbox
    this._lastRenderTs = 0;
    this._disposed = false;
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
      // Crisp 256x256 P1S build plate perimeter + front-edge indicator (+Z = printer front door)
      const bpVerts = new Float32Array([
        -128, -0.06, -128,   128, -0.06, -128,
         128, -0.06, -128,   128, -0.06,  128,
         128, -0.06,  128,  -128, -0.06,  128,
        -128, -0.06,  128,  -128, -0.06, -128,
      ]);
      const bpGeo = new THREE.BufferGeometry();
      bpGeo.setAttribute('position', new THREE.BufferAttribute(bpVerts, 3));
      this.scene.add(new THREE.LineSegments(bpGeo, new THREE.LineBasicMaterial({ color: 0x62708a, transparent: true, opacity: 0.78 })));
      const frontGeo = new THREE.BufferGeometry();
      frontGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-32, -0.04, 128, 32, -0.04, 128]), 3));
      this.scene.add(new THREE.LineSegments(frontGeo, new THREE.LineBasicMaterial({ color: 0x3da5ff, transparent: true, opacity: 0.9 })));

      // P1S front-left 18x28 mm filament-cutter exclusion zone (CAD x:[0,18], y:[0,28] -> Three X:[-128,-110], Z:[100,128])
      this.cutterZoneGroup = new THREE.Group();
      const czFill = new THREE.Mesh(
        new THREE.PlaneGeometry(18, 28),
        new THREE.MeshBasicMaterial({ color: 0xf4c244, transparent: true, opacity: 0.14, side: THREE.DoubleSide, depthWrite: false })
      );
      czFill.rotation.x = -Math.PI / 2;
      czFill.position.set(-119, -0.02, 114);
      const czEdgeVerts = new Float32Array([
        -128, 0.02, 100, -110, 0.02, 100,
        -110, 0.02, 100, -110, 0.02, 128,
        -110, 0.02, 128, -128, 0.02, 128,
        -128, 0.02, 128, -128, 0.02, 100,
      ]);
      const czEdgeGeo = new THREE.BufferGeometry();
      czEdgeGeo.setAttribute('position', new THREE.BufferAttribute(czEdgeVerts, 3));
      const czEdge = new THREE.LineSegments(czEdgeGeo, new THREE.LineBasicMaterial({ color: 0xf4c244, transparent: true, opacity: 0.72 }));
      this._cutterFillMat = czFill.material;
      this._cutterEdgeMat = czEdge.material;
      this.cutterZoneGroup.add(czFill, czEdge);
      this.scene.add(this.cutterZoneGroup);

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
    this._pinEnvMap = pmrem.fromScene(envScene, 0.035).texture;
    pmrem.dispose();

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
    const puddleGeo = makeJointCapGeometry(28);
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
  }

  _pinScaleForDist(dist) {
    // FOV-invariant scaling so pins stay the exact same visual size in 38° 3D AND 7° 2D Top modes!
    const halfVisH = dist * Math.tan(THREE.MathUtils.degToRad(this.camera.fov * 0.5));
    return THREE.MathUtils.clamp(halfVisH * 0.021, 0.22, 1.65);
  }

  _applyPinNormal(pinObj, normalThree) {
    const baseN = (normalThree && normalThree.lengthSq() > 0.01)
      ? normalThree.clone().normalize()
      : new THREE.Vector3(0, 1, 0);
    pinObj.userData.baseNormal = baseN;
    pinObj.quaternion.setFromUnitVectors(this._pinUpVec, baseN);
    pinObj.userData.normal = baseN;
  }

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
  }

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
  }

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
  }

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
  }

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
  }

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
  }

  clearPinPreview() {
    this._pinDropAnim = null;
    this.previewPinMesh.visible = false;
    this.markDirty(2);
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
      for (let s = 0; s < segLimit; s += step) {
        const c4 = (start + s) * 4;
        const cx0 = cSc ? (cOx + coords[c4] * cSc) : coords[c4];
        const cy0 = cSc ? (cOy + coords[c4 + 1] * cSc) : coords[c4 + 1];
        const cx1 = cSc ? (cOx + coords[c4 + 2] * cSc) : coords[c4 + 2];
        const cy1 = cSc ? (cOy + coords[c4 + 3] * cSc) : coords[c4 + 3];
        const mx = (((cx0 + cx1) * 0.5) + adx) - cx;
        const mz = -((((cy0 + cy1) * 0.5) + ady) - cy);
        worldV.set(mx, yMid, mz);
        projV.copy(worldV).project(this.camera);
        if (projV.z < -1 || projV.z > 1) continue;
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

  _smartPivotPoint(e) {
    // On-screen-first pivot: NEVER lock rotation/zoom onto an offscreen selected part!
    const ndc = this._ndcFromEvent(e);
    if (this.view3dMode === 'sliced' && this.slice3d) {
      const hit = this.pickSliceMoveAtClient(e.clientX, e.clientY);
      if (hit?.worldPt) return hit.worldPt;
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
      // Keep trimmed solid bead ends 0.65mm past camera.near so NO bead triangle is ever sliced hollow!
      this.slice3d.sliceCutUniforms.uCutNear.value = this.camera.near + 0.65;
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
        s.sliceCutUniforms.uCutNear.value = (this.camera?.near || 3.0) + 0.65;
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
    this.camera.position.add(move);
    this.controls.target.add(move);
    this.camera.lookAt(this.controls.target);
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
    const p1 = this.camera.position.clone().add(move);
    const c1 = this.controls.target.clone().add(move);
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
    this._syncClipPlanes();
    this.camera.lookAt(this.controls.target);
  }

  _bindEvents() {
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
      this._nav = {
        mode: 'pin_drag',
        pointerId,
        isTouch,
        pin: pinHit.pin,
        pinMesh: pinHit.mesh,
        x0: sx, y0: sy,
        x: sx, y: sy,
        lastInfo: null,
        moved: true,
      };
      const info = this.previewPinAtClient(sx, sy, true);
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
        const info = this.previewPinAtClient(e.clientX, e.clientY, true);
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
        const dropInfo = this.pickPinAtClient(nav.x, nav.y, { animateDrop: true });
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

  _animate() {
    if (this._disposed) return;
    this._rafId = requestAnimationFrame(() => this._animate());
    if (this.host.classList.contains('hidden')) return;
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
    const _t0 = performance.now();
    const frameDtMs = ((activeMotion || camMoved) && this._lastRenderTs > 0) ? (_t0 - this._lastRenderTs) : 0;
    this._lastRenderTs = (activeMotion || camMoved) ? _t0 : 0;
    this.renderer.render(this.scene, this.camera);
    this.cb?.onRender?.();
    const renderMs = performance.now() - _t0;
    if (renderMs >= 48 || frameDtMs >= 48) {
      const ri = this.renderer.info?.render;
      recordRenderFrame(renderMs, frameDtMs, {
        view_mode: this.view3dMode,
        cur_dpr: Math.round(this.renderer.getPixelRatio() * 100) / 100,
        patch_segs: this.slice3d?.hiResPatch?.count || 0,
        draw_calls: ri?.calls || 0,
        triangles: ri?.triangles || 0,
      });
    } else {
      recordRenderFrame(renderMs, frameDtMs);
    }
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
    // Smoothly brighten underside inspection rig & soften build-plate grid when looking up from beneath y = 0
    const belowT = THREE.MathUtils.smoothstep(-this.camera.position.y, -4, 24);
    if (this.underKeyLight) this.underKeyLight.intensity = THREE.MathUtils.lerp(0.30, 1.12, belowT);
    if (this.underFillLight) this.underFillLight.intensity = THREE.MathUtils.lerp(0.15, 0.58, belowT);
    if (this.ground) this.ground.visible = this.camera.position.y > -0.5;
    if (this.grid) {
      const gOp = THREE.MathUtils.lerp(1.0, 0.24, belowT);
      if (Array.isArray(this.grid.material)) {
        for (const m of this.grid.material) m.opacity = gOp;
      } else if (this.grid.material) {
        this.grid.material.opacity = gOp;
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

    // Pure perspective-preserving pan (no zoom, no rotation, exact same camera height above the layer!)
    if (opts.spanMm == null && !opts.dir && opts.fov == null) {
      // Anchor height from any in-flight nozzle reframe's destination so rapid consecutive steps NEVER drift!
      const baseCamPos = (this._anim && this._anim.isNozzleReframe && this._anim.p1)
        ? this._anim.p1.clone()
        : this.camera.position.clone();
      const baseDist = (this._anim && this._anim.isNozzleReframe && this._anim.p1 && this._anim.c1)
        ? Math.max(0.5, this._anim.p1.distanceTo(this._anim.c1))
        : keepDist;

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
      // Solving p1 = flatFocus - rayDir * tRay with p1.y === baseCamPos.y keeps zoom & height 100% invariant!
      const rayDir = curFwd.clone()
        .addScaledVector(right1, ndcX * tan0 * aspect)
        .addScaledVector(up1, ndcY * tan0);
      let p1;
      if (Math.abs(rayDir.y) > 0.08) {
        const tRay = (flatFocus.y - baseCamPos.y) / rayDir.y;
        if (tRay > 2 && tRay < 4000) {
          p1 = flatFocus.clone().addScaledVector(rayDir, -tRay);
        }
      }
      if (!p1) {
        // Near-horizontal side-on view: preserve exact camera height & distance (horizontal translation only)
        const tSide = Math.max(4, baseDist);
        p1 = flatFocus.clone().addScaledVector(rayDir, -tSide);
        p1.y = baseCamPos.y;
      }
      const p1Target = p1.clone().addScaledVector(curFwd, baseDist);
      const c0Aligned = this.camera.position.clone().addScaledVector(curFwd, baseDist);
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
          c0: c0Aligned,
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

  _syncGroundShadowVisibility() {
    const show = Boolean(this.view3dMode === 'model' && this.partMeshes.size > 0);
    if (this.ground) this.ground.visible = show;
    if (this.renderer?.shadowMap) {
      this.renderer.shadowMap.enabled = show;
      if (show) this.renderer.shadowMap.needsUpdate = true;
    }
  }

  _clearModel() {
    this._loadGen = (this._loadGen || 0) + 1;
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
      if (myGen !== this._loadGen) return;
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
      if (myGen !== this._loadGen) return;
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
      const { geo, edgesGeo } = buildCreaseGeometry(centered, idxArr, 35, 28, triRgb);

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
      const poseObjCx = Number(p.pose?.cx ?? pCx);
      const poseObjCy = Number(p.pose?.cy ?? pCy);
      const poseRotZ = Number(p.pose?.rot_z_deg ?? 0);
      const poseScale = Number(p.pose?.scale ?? 1.0);
      const poseScaleX = Number(p.pose?.scale_x ?? poseScale);
      const poseScaleY = Number(p.pose?.scale_y ?? poseScale);
      const poseScaleZ = Number(p.pose?.scale_z ?? poseScale);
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
      } : null;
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
    if (myGen !== this._loadGen) return;
    this._updateModelBounds();
    this._syncGroundShadowVisibility();
    if (!skipFit) this.fitCamera('iso');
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
    this._syncGroundShadowVisibility();
    this.fitCamera('iso');
    this._syncClipPlanes();
    this.markDirty(3);
  }

  setBackdrop(name) {
    const b = BACKDROPS[name] || BACKDROPS.studio;
    this.scene.background = new THREE.Color(b.bg);
    this.markDirty(2);
    this.ground.material.opacity = b.shadowOp;
    this.scene.remove(this.grid);
    this.grid.geometry.dispose();
    this.grid = new THREE.GridHelper(256, 16, b.gridA, b.gridB);
    this.grid.position.y = -0.12;
    if (Array.isArray(this.grid.material)) {
      this.grid.material.forEach((m) => { m.transparent = true; m.opacity = 1.0; });
    } else if (this.grid.material) {
      this.grid.material.transparent = true;
      this.grid.material.opacity = 1.0;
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

  _disposeSlice3DMeshes() {
    if (!this.slice3d) return;
    const s = this.slice3d;
    for (const ch of (s.shellChunks || [])) ch.mesh?.geometry?.dispose();
    for (const ch of (s.interiorChunks || [])) ch.mesh?.geometry?.dispose();
    s.shellMat?.dispose();
    s.interiorMat?.dispose();
    s.patchMaskTex?.dispose();
    if (s.hiResPatch) {
      s.hiResPatch.mesh?.geometry?.dispose();
      s.hiResPatch.mesh?.material?.dispose();
    }
    if (s.belowGeo) s.belowGeo.dispose();
    if (s.baseBelowGeo && s.baseBelowGeo !== s.belowGeo) s.baseBelowGeo.dispose();
    if (s.topMesh) {
      s.topMesh.geometry?.dispose();
      s.topMesh.material?.dispose();
      s.topMesh.dispose?.();
    }
    if (s.topJointMesh) {
      s.topJointMesh.geometry?.dispose();
      s.topJointMesh.material?.dispose();
      s.topJointMesh.dispose?.();
    }
    if (s.seamMesh) {
      s.seamMesh.geometry?.dispose();
      s.seamMesh.material?.dispose();
      s.seamMesh.dispose?.();
    }
    if (s.topSeamMesh) {
      s.topSeamMesh.material?.dispose();
      s.topSeamMesh.dispose?.();
    }
  }

  clearSlice3D({ keepViewMode = false } = {}) {
    this._disposeSlice3DMeshes();
    this.slice3dGroup.clear();
    this.slice3d = null;
    this._nozzlePoseOverride = null;
    this.highlightedFinding = null;
    this._clearFindingOutline();
    this.slice3dGroup.visible = false;
    this.nozzleGroup.visible = false;
    if (this._transitionTrail) this._transitionTrail.visible = false;
    if (this._amsStations) this._amsStations.visible = false;
    if (keepViewMode) {
      this.markDirty(2);
    } else {
      this.setView3DMode('model');
    }
  }

  loadSlice3D(arrayBuffer, { skipFit = false } = {}) {
    const _loadT0 = performance.now();
    this._disposeSlice3DMeshes();
    this.slice3dGroup.clear();
    this.slice3d = null;
    this._nozzlePoseOverride = null;

    const dv = new DataView(arrayBuffer);
    const hdrLen = dv.getUint32(0, true);
    const hdrText = new TextDecoder().decode(new Uint8Array(arrayBuffer, 4, hdrLen));
    const hdr = JSON.parse(hdrText);
    const n = hdr.seg_total || 0;
    const seamN = hdr.seam_total || 0;
    const isI16Coords = (hdr.coords_fmt === 'i16_001');
    const coordScale = isI16Coords ? 0.01 : 0;
    const coordOx = isI16Coords ? ((hdr.coord_origin && hdr.coord_origin[0]) || 0) : 0;
    const coordOy = isI16Coords ? ((hdr.coord_origin && hdr.coord_origin[1]) || 0) : 0;
    const offCoords = 4 + hdrLen;
    const offAttrs = offCoords + n * (isI16Coords ? 8 : 16);
    const offDims = offAttrs + n * 4;
    const offEnv = offDims + n * 4;
    const offSeams = offEnv + n * 4;
    const coords = isI16Coords
      ? new Int16Array(arrayBuffer, offCoords, n * 4)
      : new Float32Array(arrayBuffer, offCoords, n * 4);
    const attrs = new Uint8Array(arrayBuffer, offAttrs, n * 4);
    const dims = new Uint16Array(arrayBuffer, offDims, n * 2);
    const env = new Uint16Array(arrayBuffer, offEnv, n * 2);
    const seams = seamN > 0 ? new Float32Array(arrayBuffer, offSeams, seamN * 4) : new Float32Array(0);

    const estVramMb = Math.round(((n * 20) + (seamN * 80)) / (1024 * 1024) * 10) / 10;
    setTelemetryBreadcrumb({
      phase: 'load_slice_3d',
      segs: n,
      layers: hdr.layers?.length || 0,
      est_vram_mb: estVramMb,
    }, { forcePersist: true });

    if (this.buildPlateMode) {
      this.originOffset = { cx: 128.0, cy: 128.0, cz: 0.0 };
    } else if (this.partMeshes.size === 0 && hdr.bbox) {
      this.originOffset = {
        cx: (hdr.bbox[0] + hdr.bbox[2]) * 0.5,
        cy: (hdr.bbox[1] + hdr.bbox[3]) * 0.5,
        cz: 0,
      };
    }
    const { cx, cy, cz } = this.originOffset;
    const al = hdr.align_offset || [0, 0];
    this.sliceAlign = { dx: al[0] || 0, dy: al[1] || 0 };
    const adx = this.sliceAlign.dx;
    const ady = this.sliceAlign.dy;

    const isMob = typeof window !== 'undefined' && window.innerWidth <= 900;
    // Mitered closed prism geometry (20 verts / 12 tris) for BOTH base stack and hiResPatch:
    // adjacent segments weld vertex-for-vertex along their exact half-angle bisector -> zero cracks,
    // zero separate rounded caps, zero cutaway blobs, and ~2.2x fewer hiResPatch triangles on mobile!
    const fastBeadGeo = makeLeanBeadGeometry();
    const baseBelowGeo = fastBeadGeo;
    const beadGeo = makeBeadGeometry();
    const jointGeo = makeJointCapGeometry(24);

    // Classify interior-only features (buried inside solid shells when >2..3 layers away from cut planes).
    // Note: Gap infill is intentionally excluded because slicers place it on exposed Top/Bottom surfaces too!
    const interiorFeatSet = new Set();
    (hdr.feat_names || []).forEach((nm, fi) => {
      const low = String(nm || '').toLowerCase();
      if (low.includes('inner wall') || low.includes('sparse infill') || low.includes('internal solid')) {
        interiorFeatSet.add(fi);
      }
    });

    // Reusable 64x64 RGBA DataTexture packing 16x16x16=4096 3D brick mask bytes (0=base, 128=shell, 255=shell+int)
    const patchMaskData = new Uint8Array(64 * 64 * 4);
    const patchMaskTex = new THREE.DataTexture(patchMaskData, 64, 64, THREE.RGBAFormat, THREE.UnsignedByteType);
    patchMaskTex.minFilter = THREE.NearestFilter;
    patchMaskTex.magFilter = THREE.NearestFilter;
    patchMaskTex.generateMipmaps = false;
    patchMaskTex.flipY = false;
    patchMaskTex.needsUpdate = true;

    // Shared dual-handle range + uncut-interior + zoom-patch 3D brick mask exclusion uniforms
    const sliceCutUniforms = {
      uMinLayer: { value: 0.0 },
      uMaxLayer: { value: Math.max(0, (hdr.layers?.length || 1) - 1) },
      uPatchTopInclusive: { value: 0.0 },
      uIsCut: { value: hdr.has_open_shell ? 1.0 : 0.0 },
      uPatchActive: { value: 0.0 },
      uPatchUseMask: { value: 0.0 },
      uPatchMaskTex: { value: patchMaskTex },
      uPatchCadOffset: { value: new THREE.Vector3(cx - adx, cy - ady, cz) },
      uPatchGridMin: { value: new THREE.Vector3(0, 0, 0) },
      uPatchGridInv: { value: new THREE.Vector3(1, 1, 1) },
      uTotalLayers: { value: Math.max(1, hdr.layers?.length || 1) },
      uPatchBox: { value: new THREE.Vector4(0, 0, 0, 0) },
      uPatchLayers: { value: new THREE.Vector2(0, 0) },
      uProjScaleY: { value: 900.0 },
      uCutNear: { value: (this.camera?.near || 3.0) + 0.65 },
    };

    const makeCompactBeadMat = (isInterior, isPatch = false) => {
      const mat = new THREE.MeshLambertMaterial({ color: 0xffffff, vertexColors: true });
      mat.onBeforeCompile = (shader) => {
        shader.uniforms.uMinLayer = sliceCutUniforms.uMinLayer;
        shader.uniforms.uMaxLayer = sliceCutUniforms.uMaxLayer;
        shader.uniforms.uPatchTopInclusive = sliceCutUniforms.uPatchTopInclusive;
        shader.uniforms.uIsCut = sliceCutUniforms.uIsCut;
        shader.uniforms.uInteriorBand = { value: isInterior ? 1.0 : 0.0 };
        shader.uniforms.uUsePatchMask = { value: isPatch ? 0.0 : 1.0 };
        shader.uniforms.uPatchActive = sliceCutUniforms.uPatchActive;
        shader.uniforms.uPatchUseMask = sliceCutUniforms.uPatchUseMask;
        shader.uniforms.uPatchMaskTex = sliceCutUniforms.uPatchMaskTex;
        shader.uniforms.uPatchCadOffset = sliceCutUniforms.uPatchCadOffset;
        shader.uniforms.uPatchGridMin = sliceCutUniforms.uPatchGridMin;
        shader.uniforms.uPatchGridInv = sliceCutUniforms.uPatchGridInv;
        shader.uniforms.uTotalLayers = sliceCutUniforms.uTotalLayers;
        shader.uniforms.uPatchBox = sliceCutUniforms.uPatchBox;
        shader.uniforms.uPatchLayers = sliceCutUniforms.uPatchLayers;
        shader.uniforms.uProjScaleY = sliceCutUniforms.uProjScaleY;
        shader.uniforms.uCutNear = sliceCutUniforms.uCutNear;
        shader.vertexShader = shader.vertexShader
          .replace(
            '#include <common>',
            `#include <common>
            attribute vec4 aSeg0;
            attribute vec4 aSeg1;
            attribute vec4 aCol;
            attribute vec2 aMiter;
            attribute float aCapX;
            uniform float uMinLayer;
            uniform float uMaxLayer;
            uniform float uPatchTopInclusive;
            uniform float uIsCut;
            uniform float uInteriorBand;
            uniform float uUsePatchMask;
            uniform float uPatchActive;
            uniform float uPatchUseMask;
            uniform sampler2D uPatchMaskTex;
            uniform vec3 uPatchCadOffset;
            uniform vec3 uPatchGridMin;
            uniform vec3 uPatchGridInv;
            uniform float uTotalLayers;
            uniform vec4 uPatchBox;
            uniform vec2 uPatchLayers;
            uniform float uProjScaleY;
            uniform float uCutNear;
            float _bamMaskAt(vec2 wxz, float bz) {
              vec2 cp = vec2(wxz.x + uPatchCadOffset.x, uPatchCadOffset.y - wxz.y);
              vec2 gxy = clamp(floor((cp - uPatchGridMin.xy) * uPatchGridInv.xy), vec2(0.0), vec2(15.0));
              float bid = bz * 256.0 + gxy.y * 16.0 + gxy.x;
              float tx = mod(bid, 64.0);
              float ty = floor(bid / 64.0);
              return texture2D(uPatchMaskTex, vec2((tx + 0.5) / 64.0, (ty + 0.5) / 64.0)).r;
            }`
          )
          .replace(
            '#include <color_vertex>',
            `#include <color_vertex>
            float _li = aSeg1.w;
            bool _bamCulled = (_li < uMinLayer) || (_li >= (uMaxLayer + uPatchTopInclusive));
            if (!_bamCulled && uInteriorBand > 0.5 && uIsCut < 0.5) {
              // Uncut full model: cull buried interior > 2 layers (keep bottom 0..2 for underside inspection).
              // Whenever sliced open or 0-shell (uIsCut > 0.5), ALL interior layers render cleanly!
              _bamCulled = (_li > 2.0);
            }
            float _seg0Scale = (uUsePatchMask < 0.5) ? 1.0 : 0.01;
            vec2 _p0 = aSeg0.xy * _seg0Scale;
            vec2 _p1 = aSeg0.zw * _seg0Scale;
            vec2 _midXZ = (_p0 + _p1) * 0.5;
            float _yMid = aSeg1.x * 0.01;
            float _segW = max(0.05, aSeg1.y * 0.005);
            float _segHy = max(0.01, aSeg1.z * 0.005);
            bool _open0 = (aMiter.x > 0.992);
            bool _open1 = (aMiter.y > 0.992);
            float _m0 = _open0 ? 0.0 : (aMiter.x * 3.048);
            float _m1 = _open1 ? 0.0 : (aMiter.y * 3.048);
            float _beadFade = 1.0;
            float _cutSide = 0.0;
            bool _isCutFace = false;
            float _d0 = 0.0;
            float _d1 = 0.0;
            bool _cut0 = false;
            bool _cut1 = false;
            if (!_bamCulled && uUsePatchMask > 0.5 && uPatchActive > 0.5 && _li >= uPatchLayers.x && _li <= uPatchLayers.y) {
              if (_midXZ.x >= uPatchBox.x && _midXZ.x <= uPatchBox.z && _midXZ.y >= uPatchBox.y && _midXZ.y <= uPatchBox.w) {
                if (uPatchUseMask > 0.5) {
                  // Evaluate 3D brick mask BEFORE cutaway trimming (matching server midpoint indexing):
                  //  - All 3 points patched -> cull completely.
                  //  - Midpoint unpatched -> hiResPatch does not own this segment -> keep intact (no floating top layers!).
                  //  - Midpoint patched, one endpoint in unpatched brick -> clip away the patched half right at
                  //    the brick boundary (5-step bisection) so coarse base chords NEVER poke through smooth
                  //    hiResPatch curves while unpatched boundary stubs stay 100% hole-free!
                  float _bz = min(15.0, floor((_li * 16.0 + 0.001) / max(1.0, uTotalLayers)));
                  float _thr = (uInteriorBand < 0.5) ? 0.25 : 0.75;
                  bool _mpMid = (_bamMaskAt(_midXZ, _bz) > _thr);
                  bool _mp0 = (_bamMaskAt(_p0, _bz) > _thr);
                  bool _mp1 = (_bamMaskAt(_p1, _bz) > _thr);
                  if (_mpMid) {
                    if (_mp0 && _mp1) {
                      _bamCulled = true;
                    } else if (_mp0 && !_mp1) {
                      float _lo = 0.5, _hi = 1.0;
                      for (int _bi = 0; _bi < 5; _bi++) {
                        float _tm = 0.5 * (_lo + _hi);
                        if (_bamMaskAt(mix(_p0, _p1, _tm), _bz) > _thr) _lo = _tm; else _hi = _tm;
                      }
                      _p0 = mix(_p0, _p1, _hi);
                      _midXZ = (_p0 + _p1) * 0.5;
                      _open0 = true; _m0 = 0.0;
                    } else if (!_mp0 && _mp1) {
                      float _lo = 0.0, _hi = 0.5;
                      for (int _bi = 0; _bi < 5; _bi++) {
                        float _tm = 0.5 * (_lo + _hi);
                        if (_bamMaskAt(mix(_p0, _p1, _tm), _bz) > _thr) _hi = _tm; else _lo = _tm;
                      }
                      _p1 = mix(_p0, _p1, _lo);
                      _midXZ = (_p0 + _p1) * 0.5;
                      _open1 = true; _m1 = 0.0;
                    }
                  } else if (uInteriorBand < 0.5) {
                    // For curved shell walls whose midpoint sits just outside a patched brick, also clip any
                    // endpoint poking into the patched brick so coarse chords never bleed through concave walls!
                    if (_mp0 && !_mp1) {
                      float _lo = 0.0, _hi = 0.5;
                      for (int _bi = 0; _bi < 5; _bi++) {
                        float _tm = 0.5 * (_lo + _hi);
                        if (_bamMaskAt(mix(_p0, _p1, _tm), _bz) > _thr) _lo = _tm; else _hi = _tm;
                      }
                      _p0 = mix(_p0, _p1, _hi);
                      _midXZ = (_p0 + _p1) * 0.5;
                      _open0 = true; _m0 = 0.0;
                    } else if (!_mp0 && _mp1) {
                      float _lo = 0.5, _hi = 1.0;
                      for (int _bi = 0; _bi < 5; _bi++) {
                        float _tm = 0.5 * (_lo + _hi);
                        if (_bamMaskAt(mix(_p0, _p1, _tm), _bz) > _thr) _hi = _tm; else _lo = _tm;
                      }
                      _p1 = mix(_p0, _p1, _lo);
                      _midXZ = (_p0 + _p1) * 0.5;
                      _open1 = true; _m1 = 0.0;
                    }
                  }
                } else {
                  _bamCulled = true;
                }
              }
            }
            if (!_bamCulled) {
              // 1. Exact synchronized shared-vertex cutaway handoff:
              //    Both neighbors sharing vertex V evaluate the EXACT SAME depth threshold
              //    T(V) = uCutNear + 0.5*|m_V|*w + 0.025 (zero angle mismatch -> zero seam cracks!).
              //    The front neighbor drops iff its far end V satisfies d(V) <= T(V), and the back
              //    neighbor reconstructs the front neighbor's exact direction from (u, perp, m_V)
              //    to flip to a crisp flat cut at the exact same float instant (while keeping crests welded!).
              _d0 = -(modelViewMatrix[0].z * _p0.x + modelViewMatrix[1].z * _yMid + modelViewMatrix[2].z * _p0.y + modelViewMatrix[3].z);
              _d1 = -(modelViewMatrix[0].z * _p1.x + modelViewMatrix[1].z * _yMid + modelViewMatrix[2].z * _p1.y + modelViewMatrix[3].z);
              float _t0 = uCutNear + (_open0 ? 0.020 : (0.50 * abs(_m0) * _segW + 0.025));
              float _t1 = uCutNear + (_open1 ? 0.020 : (0.50 * abs(_m1) * _segW + 0.025));
              if (_d0 <= _d1) {
                if (_d1 <= _t1) {
                  _bamCulled = true;
                } else if (_d0 < uCutNear) {
                  float _tCut = clamp((uCutNear - _d0) / max(1e-4, _d1 - _d0), 0.0, 0.995);
                  _p0 = mix(_p0, _p1, _tCut);
                  _d0 = uCutNear;
                  _midXZ = (_p0 + _p1) * 0.5;
                  _cut0 = true;
                } else if (_d0 <= _t0 && !_open0) {
                  vec2 _du = normalize(_p1 - _p0);
                  vec2 _dp = vec2(-_du.y, _du.x);
                  float _inv = 1.0 / (1.0 + _m0 * _m0);
                  vec2 _uPrev = ((1.0 - _m0 * _m0) * _inv) * _du - ((2.0 * _m0) * _inv) * _dp;
                  vec2 _camFwdXZ = vec2(-modelViewMatrix[0].z, -modelViewMatrix[2].z);
                  if (dot(-_uPrev, _camFwdXZ) <= 0.0) _cut0 = true;
                }
              } else {
                if (_d0 <= _t0) {
                  _bamCulled = true;
                } else if (_d1 < uCutNear) {
                  float _tCut = clamp((uCutNear - _d1) / max(1e-4, _d0 - _d1), 0.0, 0.995);
                  _p1 = mix(_p1, _p0, _tCut);
                  _d1 = uCutNear;
                  _midXZ = (_p0 + _p1) * 0.5;
                  _cut1 = true;
                } else if (_d1 <= _t1 && !_open1) {
                  vec2 _du = normalize(_p1 - _p0);
                  vec2 _dp = vec2(-_du.y, _du.x);
                  float _inv = 1.0 / (1.0 + _m1 * _m1);
                  vec2 _uNext = ((1.0 - _m1 * _m1) * _inv) * _du - ((2.0 * _m1) * _inv) * _dp;
                  vec2 _camFwdXZ = vec2(-modelViewMatrix[0].z, -modelViewMatrix[2].z);
                  if (dot(_uNext, _camFwdXZ) <= 0.0) _cut1 = true;
                }
              }
            }
            if (!_bamCulled) {
              if (_cut0) _m0 = 0.0;
              if (_cut1) _m1 = 0.0;
              // Hide internal end-cap triangles at intact welded joints so they never poke through concave seams!
              if ((aCapX < 0.0 && !_cut0 && !_open0) || (aCapX > 0.0 && !_cut1 && !_open1)) {
                _bamCulled = true;
              }
            }
            if (!_bamCulled) {
              _isCutFace = (_cut0 && aCapX < 0.0) || (_cut1 && aCapX > 0.0);
              _cutSide = (aCapX < 0.0) ? -1.0 : 1.0;
              float _viewDepth = (_d0 + _d1) * 0.5;
              float _pxPerBead = (_segHy / max(1.0, _viewDepth)) * uProjScaleY;
              // Distance-based bead mipmapping: keep full crisp groove AO close up (>=3.6 px/bead),
              // smoothly flatten sub-pixel dark weld valleys below Nyquist (<=1.2 px/bead) to suppress moire!
              _beadFade = smoothstep(1.2, 3.6, _pxPerBead);
              vColor.rgb = _isCutFace
                ? (aCol.rgb * 0.72)
                : (mix(vec3(0.74), vColor.rgb, _beadFade) * aCol.rgb);
            }`
          )
          .replace(
            '#include <beginnormal_vertex>',
            `vec2 _u = vec2(1.0, 0.0);
            vec2 _perp = vec2(0.0, 1.0);
            float _segLen = 0.001;
            vec3 objectNormal = vec3(0.0, 1.0, 0.0);
            if (!_bamCulled) {
              vec2 _d = _p1 - _p0;
              _segLen = max(0.001, length(_d));
              _u = _d / _segLen;
              _perp = vec2(-_u.y, _u.x);
              if (_isCutFace) {
                objectNormal = vec3(_u.x * _cutSide, 0.0, _u.y * _cutSide);
              } else {
                // Branchless high-frequency bead-groove normal softening below Nyquist (zero warp divergence!)
                vec3 _softN = normal;
                float _isTop = step(0.5, normal.y);
                float _isSide = (1.0 - _isTop) * step(-0.1, normal.y) * step(0.2, abs(normal.z));
                _softN.z = mix(_softN.z, mix(normal.z * 0.35, normal.z, _beadFade), _isTop);
                _softN.y = mix(_softN.y, mix(0.38, normal.y, _beadFade), _isSide);
                objectNormal = normalize(vec3(
                  _u.x * _softN.x + _perp.x * _softN.z,
                  _softN.y,
                  _u.y * _softN.x + _perp.y * _softN.z
                ));
              }
            }`
          )
          .replace(
            '#include <begin_vertex>',
            `vec3 transformed = vec3(0.0);
            if (!_bamCulled) {
              float _ly = position.y * _segHy;
              float _lz = position.z * _segW;
              float _weldOv = (uUsePatchMask < 0.5) ? 0.004 : 0.010;
              float _ov0 = (!_cut0 && !_open0) ? -_weldOv : 0.0;
              float _ov1 = (!_cut1 && !_open1) ?  _weldOv : 0.0;
              float _x0 = -0.5 * _segLen + _m0 * _lz;
              float _x1 =  0.5 * _segLen + _m1 * _lz;
              // Clamp ONLY the retracting concave inner side when short segments cross over —
              // keeps outer convex miter 100% vertex-welded (zero cracks!) while preventing bow-tie inversion!
              if (_x0 > _x1) {
                float _xm = 0.5 * (_x0 + _x1);
                _x0 = _xm - 0.0005;
                _x1 = _xm + 0.0005;
              }
              float _lx = (position.x < 0.0) ? (_x0 + _ov0) : (_x1 + _ov1);
              transformed = vec3(
                _midXZ.x + _u.x * _lx + _perp.x * _lz,
                _yMid + _ly,
                _midXZ.y + _u.y * _lx + _perp.y * _lz
              );
            }`
          )
          .replace(
            '#include <project_vertex>',
            `#include <project_vertex>
            if (_bamCulled) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); }`
          );
      };
      mat.customProgramCacheKey = () => (isPatch ? 'compact-bead-patch-v29' : (isInterior ? 'compact-bead-int-v29' : 'compact-bead-shell-v29'));
      return mat;
    };

    // 3D spatial frustum chunking (4x4x4 bricks for tall heavy models): skips off-screen XY AND upper/lower Z slabs!
    const nLayers = hdr.layers.length;
    const gridXY = n >= 80000 ? 4 : 1;
    const gridZ = (gridXY > 1 && nLayers >= 160 && n >= 200000) ? 4 : ((gridXY > 1 && nLayers >= 80) ? 2 : 1);
    const nCellsXY = gridXY * gridXY;
    const nCells = nCellsXY * gridZ;
    const slabMinLi = new Int32Array(gridZ).fill(nLayers);
    const slabMaxLi = new Int32Array(gridZ).fill(-1);
    const liToSlab = new Uint8Array(Math.max(1, nLayers));
    for (let li = 0; li < nLayers; li++) {
      const gz = Math.min(gridZ - 1, Math.floor((li * gridZ) / Math.max(1, nLayers)));
      liToSlab[li] = gz;
      if (li < slabMinLi[gz]) slabMinLi[gz] = li;
      if (li > slabMaxLi[gz]) slabMaxLi[gz] = li;
    }
    const bb = hdr.bbox || [0, 0, 256, 256];
    const gridMinX = (bb[0] + adx) - cx;
    const gridMaxX = (bb[2] + adx) - cx;
    const gridMinZ = -((bb[3] + ady) - cy);
    const gridMaxZ = -((bb[1] + ady) - cy);
    const invSpanX = gridXY / Math.max(1.0, gridMaxX - gridMinX);
    const invSpanZ = gridXY / Math.max(1.0, gridMaxZ - gridMinZ);
    const cellOf = (mx, mz, gz) => {
      if (gridXY === 1) return 0;
      const gx = Math.max(0, Math.min(gridXY - 1, Math.floor((mx - gridMinX) * invSpanX)));
      const gy = Math.max(0, Math.min(gridXY - 1, Math.floor((mz - gridMinZ) * invSpanZ)));
      return (gz * nCellsXY) + (gy * gridXY) + gx;
    };

    // Pass 1: count segments per 3D brick (shell vs interior) + max active-layer segment count
    let maxLaySegs = 1;
    let maxLaySeams = 1;
    let shellCount = 0;
    let interiorCount = 0;
    const shellCellCounts = new Uint32Array(nCells);
    const intCellCounts = new Uint32Array(nCells);
    for (let li = 0; li < nLayers; li++) {
      const lay = hdr.layers[li];
      const cnt = Math.max(0, lay.count || 0);
      const rawCnt = Math.max(cnt, lay.raw_count || 0);
      if (rawCnt > maxLaySegs) maxLaySegs = rawCnt;
      if ((lay.seam_count || 0) > maxLaySeams) maxLaySeams = lay.seam_count;
      const gz = liToSlab[li];
      const start = lay.start;
      for (let si = 0; si < cnt; si++) {
        const i = start + si;
        const c4 = i * 4;
        const cx0 = coordScale ? (coordOx + coords[c4] * coordScale) : coords[c4];
        const cy0 = coordScale ? (coordOy + coords[c4 + 1] * coordScale) : coords[c4 + 1];
        const cx1 = coordScale ? (coordOx + coords[c4 + 2] * coordScale) : coords[c4 + 2];
        const cy1 = coordScale ? (coordOy + coords[c4 + 3] * coordScale) : coords[c4 + 3];
        const mx = (((cx0 + cx1) * 0.5) + adx) - cx;
        const mz = -((((cy0 + cy1) * 0.5) + ady) - cy);
        const cell = cellOf(mx, mz, gz);
        const fi = attrs[c4];
        if (interiorFeatSet.has(fi)) {
          intCellCounts[cell] += 1;
          interiorCount += 1;
        } else {
          shellCellCounts[cell] += 1;
          shellCount += 1;
        }
      }
    }

    const allocCells = (counts) => {
      const out = new Array(nCells);
      for (let c = 0; c < nCells; c++) {
        const cnt = counts[c];
        if (cnt <= 0) { out[c] = null; continue; }
        const gz = Math.floor(c / nCellsXY);
        const minLi = slabMinLi[gz];
        const maxLi = Math.max(minLi, slabMaxLi[gz]);
        out[c] = {
          count: cnt,
          cur: 0,
          minLi,
          maxLi,
          seg0: new Int16Array(cnt * 4),
          seg1: new Int16Array(cnt * 4),
          miter: new Int8Array(cnt * 2),
          col: new Uint8Array(cnt * 4),
          srcIdx: new Uint32Array(cnt),
          layerEnd: new Uint32Array(maxLi - minLi + 1),
          minX: Infinity, maxX: -Infinity,
          minY: Infinity, maxY: -Infinity,
          minZ: Infinity, maxZ: -Infinity,
        };
      }
      return out;
    };
    const shellCells = allocCells(shellCellCounts);
    const intCells = allocCells(intCellCounts);

    const clampI16 = (v) => (v < -32767 ? -32767 : (v > 32767 ? 32767 : (v | 0)));
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
    let tmpCap = Math.max(64, maxLaySegs);
    let lx0 = new Float32Array(tmpCap), lz0 = new Float32Array(tmpCap);
    let lx1 = new Float32Array(tmpCap), lz1 = new Float32Array(tmpCap);
    let lyM = new Float32Array(tmpCap), lMit = new Int8Array(tmpCap * 2);
    for (let li = 0; li < nLayers; li++) {
      const lay = hdr.layers[li];
      const cnt = Math.max(0, lay.count || 0);
      const layH = lay.height || 0.2;
      const gz = liToSlab[li];
      const start = lay.start;
      if (cnt > tmpCap) {
        tmpCap = cnt;
        lx0 = new Float32Array(tmpCap); lz0 = new Float32Array(tmpCap);
        lx1 = new Float32Array(tmpCap); lz1 = new Float32Array(tmpCap);
        lyM = new Float32Array(tmpCap); lMit = new Int8Array(tmpCap * 2);
      }
      for (let si = 0; si < cnt; si++) {
        const i = start + si;
        const c4 = i * 4;
        const rx0 = coordScale ? (coordOx + coords[c4] * coordScale) : coords[c4];
        const ry0 = coordScale ? (coordOy + coords[c4 + 1] * coordScale) : coords[c4 + 1];
        const rx1 = coordScale ? (coordOx + coords[c4 + 2] * coordScale) : coords[c4 + 2];
        const ry1 = coordScale ? (coordOy + coords[c4 + 3] * coordScale) : coords[c4 + 3];
        lx0[si] = (rx0 + adx) - cx;
        lz0[si] = -((ry0 + ady) - cy);
        lx1[si] = (rx1 + adx) - cx;
        lz1[si] = -((ry1 + ady) - cy);
        const d2 = i * 2;
        const isScarfFloor = (dims[d2] & 0x8000) !== 0;
        const hRaw = dims[d2 + 1] || 40;
        const physH = Math.max(0.015, (hRaw & 0xff) / 200.0);
        const zOff = ((hRaw >> 8) & 0xff) / 200.0;
        const segZTop = lay.z - zOff;
        lyM[si] = isScarfFloor ? ((segZTop - layH) + physH * 0.5) - cz : (segZTop - physH * 0.5) - cz;
      }
      computeLayerMitersFromCoords(lx0, lz0, lx1, lz1, lyM, cnt, lMit);
      for (let si = 0; si < cnt; si++) {
        const i = start + si;
        const c4 = i * 4;
        const x0 = lx0[si], z0 = lz0[si], x1 = lx1[si], z1 = lz1[si];
        const yMid = lyM[si];
        const d2 = i * 2;
        const isScarfFloor = (dims[d2] & 0x8000) !== 0;
        const isScarfTop = (dims[d2] & 0x4000) !== 0;
        const isScarfAny = isScarfFloor || isScarfTop;
        const w = Math.max(0.15, (dims[d2] & 0x3fff) / 100.0);
        const hRaw = dims[d2 + 1] || 40;
        const physH = Math.max(0.015, (hRaw & 0xff) / 200.0);
        const fi = attrs[c4];
        const hy = Math.max(0.01, (isScarfAny ? (physH * 0.96) : (physH * 1.02)) + _featHyBias(fi));
        const mx = (x0 + x1) * 0.5;
        const mz = (z0 + z1) * 0.5;
        if (mx < minX) minX = mx; if (mx > maxX) maxX = mx;
        if (yMid < minY) minY = yMid; if (yMid > maxY) maxY = yMid;
        if (mz < minZ) minZ = mz; if (mz > maxZ) maxZ = mz;

        const isInt = interiorFeatSet.has(fi);
        const cell = cellOf(mx, mz, gz);
        const bucket = isInt ? intCells[cell] : shellCells[cell];
        const k = bucket.cur;
        const o4 = k * 4;
        bucket.seg0[o4 + 0] = clampI16(Math.round(x0 * 100));
        bucket.seg0[o4 + 1] = clampI16(Math.round(z0 * 100));
        bucket.seg0[o4 + 2] = clampI16(Math.round(x1 * 100));
        bucket.seg0[o4 + 3] = clampI16(Math.round(z1 * 100));
        bucket.seg1[o4 + 0] = clampI16(Math.round(yMid * 100));
        bucket.seg1[o4 + 1] = clampI16(Math.round(w * 200));
        bucket.seg1[o4 + 2] = clampI16(Math.round(hy * 200));
        bucket.seg1[o4 + 3] = clampI16(li);
        bucket.miter[k * 2 + 0] = lMit[si * 2 + 0];
        bucket.miter[k * 2 + 1] = lMit[si * 2 + 1];
        bucket.srcIdx[k] = i;
        if (x0 < bucket.minX) bucket.minX = x0; if (x0 > bucket.maxX) bucket.maxX = x0;
        if (x1 < bucket.minX) bucket.minX = x1; if (x1 > bucket.maxX) bucket.maxX = x1;
        if (yMid < bucket.minY) bucket.minY = yMid; if (yMid > bucket.maxY) bucket.maxY = yMid;
        if (z0 < bucket.minZ) bucket.minZ = z0; if (z0 > bucket.maxZ) bucket.maxZ = z0;
        if (z1 < bucket.minZ) bucket.minZ = z1; if (z1 > bucket.maxZ) bucket.maxZ = z1;
        bucket.cur = k + 1;
      }
      const slabBase = gz * nCellsXY;
      const slabEnd = slabBase + nCellsXY;
      for (let c = slabBase; c < slabEnd; c++) {
        if (shellCells[c]) shellCells[c].layerEnd[li - shellCells[c].minLi] = shellCells[c].cur;
        if (intCells[c]) intCells[c].layerEnd[li - intCells[c].minLi] = intCells[c].cur;
      }
    }

    const shellMat = makeCompactBeadMat(false, false);
    const interiorMat = makeCompactBeadMat(true, false);
    const buildChunks = (cells, mat) => {
      const chunks = [];
      for (const b of cells) {
        if (!b || b.count <= 0) continue;
        const g = new THREE.InstancedBufferGeometry();
        g.index = baseBelowGeo.index;
        g.setAttribute('position', baseBelowGeo.attributes.position);
        g.setAttribute('normal', baseBelowGeo.attributes.normal);
        g.setAttribute('color', baseBelowGeo.attributes.color);
        g.setAttribute('aCapX', baseBelowGeo.attributes.aCapX);
        g.setAttribute('aSeg0', new THREE.InstancedBufferAttribute(b.seg0, 4));
        g.setAttribute('aSeg1', new THREE.InstancedBufferAttribute(b.seg1, 4));
        g.setAttribute('aMiter', new THREE.InstancedBufferAttribute(b.miter, 2, true));
        g.setAttribute('aCol', new THREE.InstancedBufferAttribute(b.col, 4, true));
        g.instanceCount = b.count;
        const pad = 1.6;
        g.boundingBox = new THREE.Box3(
          new THREE.Vector3(b.minX - pad, b.minY - pad, b.minZ - pad),
          new THREE.Vector3(b.maxX + pad, b.maxY + pad, b.maxZ + pad)
        );
        g.boundingSphere = new THREE.Sphere();
        g.boundingBox.getBoundingSphere(g.boundingSphere);
        const mesh = new THREE.Mesh(g, mat);
        mesh.frustumCulled = (gridXY > 1 || gridZ > 1);
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        this.slice3dGroup.add(mesh);
        chunks.push({ mesh, srcIdx: b.srcIdx, count: b.count, layerEnd: b.layerEnd, minLi: b.minLi, maxLi: b.maxLi });
      }
      return chunks;
    };

    const shellChunks = buildChunks(shellCells, shellMat);
    const interiorChunks = buildChunks(intCells, interiorMat);

    // Dedicated full-detail opaque InstancedMesh for ONLY the active top layer (mitered watertight curves!)
    const topMat = new THREE.MeshPhysicalMaterial({
      color: 0xffffff, vertexColors: true, roughness: 0.34, metalness: 0.04,
      clearcoat: 0.38, clearcoatRoughness: 0.22,
    });
    topMat.onBeforeCompile = (shader) => {
      shader.uniforms.uCutNear = sliceCutUniforms.uCutNear;
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
          attribute vec2 aMiter;
          uniform float uCutNear;`
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
          bool _topCulled = false;
          #ifdef USE_INSTANCING
            vec3 _tc = instanceMatrix[3].xyz;
            vec3 _tvx = instanceMatrix[0].xyz;
            vec3 _thx = _tvx * 0.5;
            float _tLen = max(0.001, length(_tvx));
            float _tW = max(0.05, length(instanceMatrix[2].xyz));
            vec3 _tp0 = _tc - _thx;
            vec3 _tp1 = _tc + _thx;
            float _td0 = -(modelViewMatrix[0].z * _tp0.x + modelViewMatrix[1].z * _tp0.y + modelViewMatrix[2].z * _tp0.z + modelViewMatrix[3].z);
            float _td1 = -(modelViewMatrix[0].z * _tp1.x + modelViewMatrix[1].z * _tp1.y + modelViewMatrix[2].z * _tp1.z + modelViewMatrix[3].z);
            bool _tOpen0 = (aMiter.x > 0.992);
            bool _tOpen1 = (aMiter.y > 0.992);
            float _tm0 = _tOpen0 ? 0.0 : (aMiter.x * 3.048);
            float _tm1 = _tOpen1 ? 0.0 : (aMiter.y * 3.048);
            bool _tCut0 = false;
            bool _tCut1 = false;
            float _tu0 = 0.0;
            float _tu1 = 1.0;
            float _tt0 = uCutNear + (_tOpen0 ? 0.020 : (0.50 * abs(_tm0) * _tW + 0.025));
            float _tt1 = uCutNear + (_tOpen1 ? 0.020 : (0.50 * abs(_tm1) * _tW + 0.025));
            vec2 _tdu = _tvx.xz / _tLen;
            vec2 _tdp = vec2(-_tdu.y, _tdu.x);
            vec2 _tCamFwdXZ = vec2(-modelViewMatrix[0].z, -modelViewMatrix[2].z);
            if (_td0 <= _td1) {
              if (_td1 <= _tt1) {
                _topCulled = true;
              } else if (_td0 < uCutNear) {
                _tu0 = clamp((uCutNear - _td0) / max(1e-4, _td1 - _td0), 0.0, 0.995);
                _tCut0 = true;
              } else if (_td0 <= _tt0 && !_tOpen0) {
                float _inv = 1.0 / (1.0 + _tm0 * _tm0);
                vec2 _uPrev = ((1.0 - _tm0 * _tm0) * _inv) * _tdu - ((2.0 * _tm0) * _inv) * _tdp;
                if (dot(-_uPrev, _tCamFwdXZ) <= 0.0) _tCut0 = true;
              }
            } else {
              if (_td0 <= _tt0) {
                _topCulled = true;
              } else if (_td1 < uCutNear) {
                _tu1 = 1.0 - clamp((uCutNear - _td1) / max(1e-4, _td0 - _td1), 0.0, 0.995);
                _tCut1 = true;
              } else if (_td1 <= _tt1 && !_tOpen1) {
                float _inv = 1.0 / (1.0 + _tm1 * _tm1);
                vec2 _uNext = ((1.0 - _tm1 * _tm1) * _inv) * _tdu - ((2.0 * _tm1) * _inv) * _tdp;
                if (dot(_uNext, _tCamFwdXZ) <= 0.0) _tCut1 = true;
              }
            }
            if (!_topCulled) {
              if (_tCut0) _tm0 = 0.0;
              if (_tCut1) _tm1 = 0.0;
              // Hide internal end-cap triangles (normal.x = +-1) at intact welded joints on topMesh too!
              if ((normal.x < -0.5 && !_tCut0 && !_tOpen0) || (normal.x > 0.5 && !_tCut1 && !_tOpen1)) {
                _topCulled = true;
              }
            }
            if (!_topCulled) {
              float _tlz = position.z * _tW;
              float _tOv0 = (!_tCut0 && !_tOpen0) ? -0.004 : 0.0;
              float _tOv1 = (!_tCut1 && !_tOpen1) ?  0.004 : 0.0;
              float _tx0 = (_tu0 - 0.5) * _tLen + _tm0 * _tlz;
              float _tx1 = (_tu1 - 0.5) * _tLen + _tm1 * _tlz;
              // Clamp ONLY the retracting concave inner side so short corner bridge segments stay
              // 100% vertex-welded on their outer convex edge (zero miter cracks!) with zero bow-tie flip!
              if (_tx0 > _tx1) {
                float _txm = 0.5 * (_tx0 + _tx1);
                _tx0 = _txm - 0.0005;
                _tx1 = _txm + 0.0005;
              }
              float _tlx = (position.x < 0.0) ? (_tx0 + _tOv0) : (_tx1 + _tOv1);
              transformed.x = _tlx / _tLen;
            }
          #endif`
        )
        .replace(
          '#include <project_vertex>',
          `#include <project_vertex>
          if (_topCulled) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); }`
        );
    };
    topMat.customProgramCacheKey = () => 'top-bead-miter-v3';
    const topMiterAttr = new THREE.InstancedBufferAttribute(new Int8Array(maxLaySegs * 2), 2, true);
    beadGeo.setAttribute('aMiter', topMiterAttr);
    const topMesh = new THREE.InstancedMesh(beadGeo, topMat, maxLaySegs);
    topMesh.frustumCulled = false;
    topMesh.castShadow = false;
    topMesh.receiveShadow = false;
    topMesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(maxLaySegs * 3), 3);
    topMesh.count = 0;
    this.slice3dGroup.add(topMesh);

    const topJointMat = new THREE.MeshPhysicalMaterial({
      color: 0xffffff, vertexColors: true, roughness: 0.34, metalness: 0.04,
      clearcoat: 0.38, clearcoatRoughness: 0.22,
    });
    topJointMat.onBeforeCompile = (shader) => {
      shader.uniforms.uCutNear = sliceCutUniforms.uCutNear;
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
          attribute vec4 aJointAdj;
          uniform float uCutNear;`
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
          bool _jointCulled = false;
          bool _jointNearCut = false;
          #ifdef USE_INSTANCING
            vec3 _jc = instanceMatrix[3].xyz;
            float _jw = max(0.05, length(instanceMatrix[0].xyz));
            float _jd = -(modelViewMatrix[0].z * _jc.x + modelViewMatrix[1].z * _jc.y + modelViewMatrix[2].z * _jc.z + modelViewMatrix[3].z);
            if (_jd <= uCutNear + 0.005) {
              _jointCulled = true;
            } else {
              float _dPrev = -(modelViewMatrix[0].z * aJointAdj.x + modelViewMatrix[1].z * _jc.y + modelViewMatrix[2].z * aJointAdj.y + modelViewMatrix[3].z);
              float _dNext = -(modelViewMatrix[0].z * aJointAdj.z + modelViewMatrix[1].z * _jc.y + modelViewMatrix[2].z * aJointAdj.w + modelViewMatrix[3].z);
              if (min(_dPrev, _dNext) < uCutNear) {
                float _minRem = 1e6;
                if (_dPrev < uCutNear) {
                  float _lP = length(_jc.xz - aJointAdj.xy);
                  float _tP = clamp((_jd - uCutNear) / max(1e-4, _jd - _dPrev), 0.0, 1.0);
                  _minRem = min(_minRem, _lP * _tP);
                }
                if (_dNext < uCutNear) {
                  float _lN = length(aJointAdj.zw - _jc.xz);
                  float _tN = clamp((_jd - uCutNear) / max(1e-4, _jd - _dNext), 0.0, 1.0);
                  _minRem = min(_minRem, _lN * _tN);
                }
                if (_minRem < _jw * 0.50) {
                  _jointCulled = true;
                } else {
                  _jointNearCut = true;
                  float _jScale = clamp(_minRem / max(0.05, _jw * 0.65), 0.0, 1.0);
                  transformed.xz *= _jScale;
                }
              }
            }
          #endif`
        )
        .replace(
          '#include <project_vertex>',
          `vec4 mvPosition = vec4( transformed, 1.0 );
          #ifdef USE_INSTANCING
            mvPosition = instanceMatrix * mvPosition;
          #endif
          mvPosition = modelViewMatrix * mvPosition;
          // Only clamp joint vertices onto uCutNear when an adjacent bead is actually cut; intact bends never retract!
          if (_jointNearCut && mvPosition.z > -uCutNear) {
            mvPosition.z = -uCutNear;
          }
          gl_Position = _jointCulled ? vec4(2.0, 2.0, 2.0, 1.0) : (projectionMatrix * mvPosition);`
        );
    };
    topJointMat.customProgramCacheKey = () => 'top-joint-cut-v6';
    const maxTopJoints = Math.max(1, Math.min(maxLaySegs * 2, isMob ? 75000 : 180000));
    const topJointAdjAttr = new THREE.InstancedBufferAttribute(new Float32Array(maxTopJoints * 4), 4);
    jointGeo.setAttribute('aJointAdj', topJointAdjAttr);
    const topJointMesh = new THREE.InstancedMesh(jointGeo, topJointMat, maxTopJoints);
    topJointMesh.frustumCulled = false;
    topJointMesh.castShadow = false;
    topJointMesh.receiveShadow = false;
    topJointMesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(maxTopJoints * 3), 3);
    topJointMesh.count = 0;
    this.slice3dGroup.add(topJointMesh);
    const topSegJointCount = new Int32Array(maxLaySegs);

    // Compact 1-byte scarf progress per segment (0 = not scarf, 1..255 = normalized 0..1 gradient)
    const scarfU8 = new Uint8Array(n);
    const computeScarfRuns = (flagMask) => {
      for (const lay of hdr.layers) {
        const end = lay.start + lay.count;
        let i = lay.start;
        while (i < end) {
          if ((dims[i * 2] & flagMask) === 0) { i += 1; continue; }
          const run = [];
          let cumLen = 0;
          let prevX = null, prevY = null;
          while (i < end && (dims[i * 2] & flagMask) !== 0) {
            const c4 = i * 4;
            const x0 = coordScale ? (coordOx + coords[c4] * coordScale) : coords[c4];
            const y0 = coordScale ? (coordOy + coords[c4 + 1] * coordScale) : coords[c4 + 1];
            const x1 = coordScale ? (coordOx + coords[c4 + 2] * coordScale) : coords[c4 + 2];
            const y1 = coordScale ? (coordOy + coords[c4 + 3] * coordScale) : coords[c4 + 3];
            if (prevX !== null && Math.hypot(x0 - prevX, y0 - prevY) > 2.5) break;
            const segLen = Math.hypot(x1 - x0, y1 - y0);
            run.push({ idx: i, mid: cumLen + segLen * 0.5 });
            cumLen += segLen;
            prevX = x1; prevY = y1;
            i += 1;
          }
          const denom = cumLen > 1e-4 ? cumLen : 1;
          for (const item of run) {
            const t = run.length === 1 ? 0.5 : Math.max(0, Math.min(1, item.mid / denom));
            scarfU8[item.idx] = 1 + Math.round(t * 254);
          }
        }
      }
    };
    computeScarfRuns(0x8000);
    computeScarfRuns(0x4000);

    // Refined small 3D Z-seam dots for regular seams (pearl-ivory, 0.32mm) & true open gaps (red, 0.44mm).
    let seamMesh = null;
    let topSeamMesh = null;
    const seamScaleUniform = { value: 1.0 };
    const applySeamScaleShader = (mat, cacheKey, clipRange = false) => {
      mat.onBeforeCompile = (shader) => {
        shader.uniforms.uSeamScale = seamScaleUniform;
        if (clipRange) {
          shader.uniforms.uMinLayer = sliceCutUniforms.uMinLayer;
          shader.uniforms.uMaxLayer = sliceCutUniforms.uMaxLayer;
          shader.vertexShader = 'uniform float uSeamScale;\nuniform float uMinLayer;\nuniform float uMaxLayer;\nattribute float aSeamLay;\n' + shader.vertexShader;
          shader.vertexShader = shader.vertexShader
            .replace('#include <begin_vertex>', '#include <begin_vertex>\n  bool _seamCut = (aSeamLay < uMinLayer) || (aSeamLay >= uMaxLayer);\n  transformed *= (_seamCut ? 0.0 : uSeamScale);')
            .replace('#include <project_vertex>', '#include <project_vertex>\n  if (_seamCut) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); }');
        } else {
          shader.vertexShader = 'uniform float uSeamScale;\n' + shader.vertexShader;
          shader.vertexShader = shader.vertexShader.replace(
            '#include <begin_vertex>',
            '#include <begin_vertex>\n  transformed *= uSeamScale;'
          );
        }
      };
      mat.customProgramCacheKey = () => cacheKey;
    };
    const seamSegs = seamN > 0 ? new Int32Array(seamN) : null;
    if (seamN > 0) {
      const sGeo = new THREE.SphereGeometry(0.32, 12, 12);
      const seamLayArr = new Float32Array(seamN);
      for (let li = 0; li < hdr.layers.length; li++) {
        const lay = hdr.layers[li];
        const ss = lay.seam_start || 0;
        const sc = lay.seam_count || 0;
        seamLayArr.fill(li, ss, ss + sc);
      }
      const sGeoBelow = sGeo.clone();
      sGeoBelow.setAttribute('aSeamLay', new THREE.InstancedBufferAttribute(seamLayArr, 1));
      const sMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.34, metalness: 0.05 });
      applySeamScaleShader(sMat, 'seam_zoom_clip_v1', true);
      seamMesh = new THREE.InstancedMesh(sGeoBelow, sMat, seamN);
      seamMesh.frustumCulled = false;
      const smArr = seamMesh.instanceMatrix.array;
      const scArr = new Float32Array(seamN * 3);
      const tmp = new THREE.Color();
      for (let i = 0; i < seamN; i++) {
        const s4 = i * 4;
        const sx = (seams[s4] + adx) - cx;
        const sz = -((seams[s4 + 1] + ady) - cy);
        const sy = seams[s4 + 2] - cz;
        const rawFlag = Math.round(seams[s4 + 3]);
        const flags = rawFlag & 7;
        seamSegs[i] = rawFlag >> 3;
        const isScarf = (flags & 1) !== 0 || (flags & 4) !== 0;
        const isOpen = !isScarf && (flags & 2) !== 0;
        const sc = isScarf ? 0.0 : (isOpen ? 1.35 : 1.0);
        const m16 = i * 16;
        if (sc <= 0) {
          smArr.fill(0, m16, m16 + 16);
          smArr[m16 + 15] = 1;
        } else {
          smArr[m16 + 0] = sc; smArr[m16 + 5] = sc; smArr[m16 + 10] = sc; smArr[m16 + 15] = 1;
          smArr[m16 + 12] = sx; smArr[m16 + 13] = sy; smArr[m16 + 14] = sz;
        }
        tmp.set(isOpen ? '#ff2434' : '#d6dce6');
        scArr[i * 3] = tmp.r; scArr[i * 3 + 1] = tmp.g; scArr[i * 3 + 2] = tmp.b;
      }
      seamMesh.instanceMatrix.needsUpdate = true;
      seamMesh.instanceColor = new THREE.InstancedBufferAttribute(scArr, 3);
      seamMesh.count = seamN;
      seamMesh.visible = false;
      this.slice3dGroup.add(seamMesh);

      const tsMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.32, metalness: 0.05 });
      applySeamScaleShader(tsMat, 'seam_zoom_scale_v1', false);
      topSeamMesh = new THREE.InstancedMesh(sGeo, tsMat, maxLaySeams);
      topSeamMesh.frustumCulled = false;
      topSeamMesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(maxLaySeams * 3), 3);
      topSeamMesh.count = 0;
      topSeamMesh.visible = false;
      this.slice3dGroup.add(topSeamMesh);
    }

    const bboxBox = isFinite(minX)
      ? new THREE.Box3(new THREE.Vector3(minX, Math.max(0, minY - 0.5), minZ), new THREE.Vector3(maxX, maxY + 0.5, maxZ))
      : null;

    const topIdx = Math.max(0, hdr.layers.length - 1);
    this.slice3d = {
      hdr, coords, coordScale, coordOx, coordOy, attrs, dims, env, seams, scarfU8,
      belowGeo: fastBeadGeo,
      baseBelowGeo,
      makeCompactBeadMat,
      shellMat, interiorMat, patchMaskTex,
      shellChunks, shellCount,
      interiorChunks, interiorCount,
      hiResPatch: null, // Optional zoom-adaptive high-res surface-hugging patch
      sliceCutUniforms,
      topMesh, topMiterAttr, topJointMesh, topJointAdjAttr, topSegJointCount, maxTopJoints,
      seamMesh, topSeamMesh, seamSegs, seamScaleUniform, bboxBox,
      rawActiveLayer: null, // Optional 100% raw unsimplified active layer override when hdr.simplified is true
      colorMode: 'feature',
      showSeams: true,
      belowMode: 'solid', // 'solid' (range minLayerIdx..layerIdx) | 'single' (active layer only)
      minLayerIdx: 0,
      layerIdx: topIdx,
      segInLayer: hdr.layers[topIdx]?.count || 0,
      _copiedTopIdx: -1,
      _colorFn: null,
      _colorFnSrc: null,
    };
    this._updateSeamScale();
    this.setSlice3DColorMode('feature');
    this.setBelowLayerMode('solid');
    this.setSlice3DLayerIndex(topIdx);
    this.setView3DMode(this.view3dMode);
    this._syncSliceCutawayState();
    if (!skipFit && this.partMeshes.size === 0 && bboxBox) {
      this.fitCamera('iso', false);
    }

    reportTelemetry('slice_3d_loaded', {
      segs: n,
      raw_segs: hdr.raw_seg_total || n,
      simplified: Boolean(hdr.simplified),
      shell_segs: shellCount,
      interior_segs: interiorCount,
      layers: hdr.layers?.length || 0,
      payload_mb: Math.round((arrayBuffer.byteLength / (1024 * 1024)) * 10) / 10,
      est_vram_mb: estVramMb,
      build_ms: Math.round(performance.now() - _loadT0),
    });
    setTelemetryBreadcrumb({ phase: 'slice_3d_ready', active_layer: topIdx, min_layer: 0 });
    return hdr;
  }

  /** Resolve active segment arrays for a layer (returns 100% raw unsimplified layer when loaded for active layer). */
  _layerSource(layerIdx) {
    const s = this.slice3d;
    const lay = s?.hdr?.layers?.[layerIdx];
    if (!lay) return null;
    if (s.rawActiveLayer && s.rawActiveLayer.layer === lay.layer) {
      const r = s.rawActiveLayer;
      return {
        lay,
        count: r.count,
        start: 0,
        isRaw: true,
        coords: r.coords,
        coordScale: 0,
        coordOx: 0,
        coordOy: 0,
        attrs: r.attrs,
        dims: r.dims,
        env: r.env,
        scarfU8: r.scarfU8,
      };
    }
    return {
      lay,
      count: lay.count || 0,
      start: lay.start || 0,
      isRaw: false,
      coords: s.coords,
      coordScale: s.coordScale || 0,
      coordOx: s.coordOx || 0,
      coordOy: s.coordOy || 0,
      attrs: s.attrs,
      dims: s.dims,
      env: s.env,
      scarfU8: s.scarfU8,
    };
  }

  /** Apply 100% raw unsimplified G-code segments for the active inspection layer (when stack is simplified). */
  applyRawActiveLayer3D(layerNum, arrayBuffer) {
    if (!this.slice3d || !arrayBuffer) return null;
    const s = this.slice3d;
    const curLay = s.hdr.layers?.[s.layerIdx];
    if (!curLay || curLay.layer !== layerNum) return null;
    const dv = new DataView(arrayBuffer);
    const hdrLen = dv.getUint32(0, true);
    const lhdr = JSON.parse(new TextDecoder().decode(new Uint8Array(arrayBuffer, 4, hdrLen)));
    const cap = s.topMesh?.instanceMatrix?.count || 0;
    const cnt = Math.min(lhdr.count || 0, cap > 0 ? cap : (lhdr.count || 0));
    const offCoords = 4 + hdrLen;
    const offAttrs = offCoords + (lhdr.count || 0) * 16;
    const offDims = offAttrs + (lhdr.count || 0) * 4;
    const offEnv = offDims + (lhdr.count || 0) * 4;
    const coords = new Float32Array(arrayBuffer, offCoords, cnt * 4);
    const attrs = new Uint8Array(arrayBuffer, offAttrs, cnt * 4);
    const dims = new Uint16Array(arrayBuffer, offDims, cnt * 2);
    const env = new Uint16Array(arrayBuffer, offEnv, cnt * 2);
    const scarfU8 = new Uint8Array(cnt);
    const markRuns = (flagMask) => {
      let i = 0;
      while (i < cnt) {
        if ((dims[i * 2] & flagMask) === 0) { i += 1; continue; }
        const run = [];
        let cumLen = 0, prevX = null, prevY = null;
        while (i < cnt && (dims[i * 2] & flagMask) !== 0) {
          const c4 = i * 4;
          const x0 = coords[c4], y0 = coords[c4 + 1], x1 = coords[c4 + 2], y1 = coords[c4 + 3];
          if (prevX !== null && Math.hypot(x0 - prevX, y0 - prevY) > 2.5) break;
          const sl = Math.hypot(x1 - x0, y1 - y0);
          run.push({ idx: i, mid: cumLen + sl * 0.5 });
          cumLen += sl; prevX = x1; prevY = y1; i += 1;
        }
        const denom = cumLen > 1e-4 ? cumLen : 1;
        for (const it of run) {
          const t = run.length === 1 ? 0.5 : Math.max(0, Math.min(1, it.mid / denom));
          scarfU8[it.idx] = 1 + Math.round(t * 254);
        }
      }
    };
    markRuns(0x8000);
    markRuns(0x4000);
    const prevCount = s.rawActiveLayer?.layer === layerNum ? s.rawActiveLayer.count : (curLay.count || 0);
    const wasAtEnd = (s.segInLayer == null || s.segInLayer >= prevCount);
    const frac = prevCount > 0 ? Math.max(0, Math.min(1, (s.segInLayer ?? prevCount) / prevCount)) : 1;
    s.rawActiveLayer = { layer: layerNum, count: cnt, coords, attrs, dims, env, scarfU8 };
    this._syncTopLayerBuffers(true);
    const nextSeg = wasAtEnd ? cnt : Math.max(0, Math.min(cnt, Math.round(frac * cnt)));
    s.segInLayer = nextSeg;
    this._refreshBelowLayerVisibility();
    s.topMesh.count = nextSeg;
    if (s.topJointMesh && s.topSegJointCount) {
      s.topJointMesh.count = nextSeg > 0 ? (s.topSegJointCount[Math.min(cnt - 1, nextSeg - 1)] || 0) : 0;
    }
    this._updateNozzleMarker(curLay, nextSeg);
    this.markDirty(2);
    return { count: cnt, segInLayer: nextSeg };
  }

  _clearFindingOutline() {
    while (this.findingHighlightGroup.children.length) {
      const ch = this.findingHighlightGroup.children.pop();
      ch.geometry?.dispose();
      ch.material?.dispose();
    }
    this.findingHighlightGroup.visible = false;
  }

  _matchedFindingSegSet(lay, srcOverride = null) {
    const f = this.highlightedFinding;
    if (!f || !lay || !this.slice3d || f.layer !== lay.layer) return null;
    const src = srcOverride || {
      count: lay.count || 0, start: lay.start || 0, coords: this.slice3d.coords,
      coordScale: this.slice3d.coordScale || 0, coordOx: this.slice3d.coordOx || 0, coordOy: this.slice3d.coordOy || 0,
    };
    const matched = new Set();
    if (Array.isArray(f.seg_indices) && f.seg_indices.length > 0 && (!this.slice3d.hdr.simplified || src.isRaw)) {
      for (const ix of f.seg_indices) {
        if (ix >= 0 && ix < src.count) matched.add(ix);
      }
    } else if (Array.isArray(f.bbox) && f.bbox.length === 4) {
      const [bx0, by0, bx1, by1] = f.bbox;
      const pad = 0.5;
      const coords = src.coords;
      const cSc = src.coordScale || 0;
      const cOx = src.coordOx || 0;
      const cOy = src.coordOy || 0;
      const start = src.start;
      for (let si = 0; si < src.count; si++) {
        const c4 = (start + si) * 4;
        const x0 = cSc ? (cOx + coords[c4] * cSc) : coords[c4];
        const y0 = cSc ? (cOy + coords[c4 + 1] * cSc) : coords[c4 + 1];
        const x1 = cSc ? (cOx + coords[c4 + 2] * cSc) : coords[c4 + 2];
        const y1 = cSc ? (cOy + coords[c4 + 3] * cSc) : coords[c4 + 3];
        const mx = (x0 + x1) * 0.5;
        const my = (y0 + y1) * 0.5;
        if (mx >= bx0 - pad && mx <= bx1 + pad && my >= by0 - pad && my <= by1 + pad) {
          matched.add(si);
        }
      }
    }
    return matched;
  }

  _rebuildFindingOutline(lay) {
    this._clearFindingOutline();
    const f = this.highlightedFinding;
    if (!f || !lay || f.layer !== lay.layer || !Array.isArray(f.bbox) || f.bbox.length !== 4) return;
    if (this.view3dMode === 'model') return;
    const { cx, cy, cz } = this.originOffset;
    const adx = this.sliceAlign?.dx || 0;
    const ady = this.sliceAlign?.dy || 0;
    const pad = 0.65;
    const x0 = (f.bbox[0] - pad + adx) - cx;
    const x1 = (f.bbox[2] + pad + adx) - cx;
    const z0 = -((f.bbox[1] - pad + ady) - cy);
    const z1 = -((f.bbox[3] + pad + ady) - cy);
    const yTop = (lay.z - cz) + 0.14;
    const yBot = Math.max(-0.02, (lay.z - (lay.height || 0.2) - cz) - 0.04);

    // Crisp neon-magenta 3D callout frame around the offending extrusion region
    const verts = new Float32Array([
      // Top loop
      x0, yTop, z0,  x1, yTop, z0,
      x1, yTop, z0,  x1, yTop, z1,
      x1, yTop, z1,  x0, yTop, z1,
      x0, yTop, z1,  x0, yTop, z0,
      // Subtle vertical corner ticks
      x0, yBot, z0,  x0, yTop, z0,
      x1, yBot, z0,  x1, yTop, z0,
      x1, yBot, z1,  x1, yTop, z1,
      x0, yBot, z1,  x0, yTop, z1,
    ]);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(verts, 3));
    const mat = new THREE.LineBasicMaterial({
      color: 0xff2436, transparent: true, opacity: 0.95, depthTest: false,
    });
    const lines = new THREE.LineSegments(geo, mat);
    lines.renderOrder = 15;
    this.findingHighlightGroup.add(lines);
    this.findingHighlightGroup.visible = true;
  }

  setHighlightedFinding(finding) {
    this.highlightedFinding = finding || null;
    if (this.slice3d) {
      this._syncTopLayerBuffers(true);
    } else {
      this._clearFindingOutline();
    }
  }

  _syncTopLayerBuffers(force = false) {
    if (!this.slice3d || !this.slice3d.hdr.layers.length) return;
    const s = this.slice3d;
    const src = this._layerSource(s.layerIdx);
    if (!src) return;
    const lay = src.lay;
    if (force || s._copiedTopIdx !== s.layerIdx) {
      s._copiedTopIdx = s.layerIdx;
      const { cx, cy, cz } = this.originOffset;
      const adx = this.sliceAlign?.dx || 0;
      const ady = this.sliceAlign?.dy || 0;
      const coords = src.coords;
      const dims = src.dims;
      const colorFnSrc = s._colorFnSrc;
      const layH = lay.height || 0.2;
      const cnt = src.count;
      const start = src.start;

      if (cnt > 0 && colorFnSrc) {
        const topMat = s.topMesh.instanceMatrix.array;
        const topCol = s.topMesh.instanceColor.array;
        const topJMat = s.topJointMesh.instanceMatrix.array;
        const topJCol = s.topJointMesh.instanceColor.array;
        const topJAdj = s.topJointAdjAttr ? s.topJointAdjAttr.array : null;
        const topJCap = s.maxTopJoints || 1;
        const topSegJ = s.topSegJointCount;
        const matched = this._matchedFindingSegSet(lay, src);
        const hasMatch = !!(matched && matched.size > 0);
        const hiCol = hasMatch ? new THREE.Color('#ff1f2d') : null;

        let jCur = 0;
        let prevX0 = NaN, prevZ0 = NaN;
        let prevX1 = NaN, prevZ1 = NaN;
        let prevUx = 0, prevUz = 0;
        const pushTopJoint = (jx, jy, jz, jw, jhy, r, g, b, isHi, ax0, az0, ax1, az1) => {
          if (jCur >= topJCap) return;
          const sc = isHi ? 1.32 : 1.0;
          const jm = jCur * 16;
          topJMat[jm + 0] = jw * sc;  topJMat[jm + 1] = 0;        topJMat[jm + 2] = 0;        topJMat[jm + 3] = 0;
          topJMat[jm + 4] = 0;        topJMat[jm + 5] = jhy * sc; topJMat[jm + 6] = 0;        topJMat[jm + 7] = 0;
          topJMat[jm + 8] = 0;        topJMat[jm + 9] = 0;        topJMat[jm + 10] = jw * sc; topJMat[jm + 11] = 0;
          topJMat[jm + 12] = jx;      topJMat[jm + 13] = jy;      topJMat[jm + 14] = jz;      topJMat[jm + 15] = 1;
          const jc3 = jCur * 3;
          topJCol[jc3] = r; topJCol[jc3 + 1] = g; topJCol[jc3 + 2] = b;
          if (topJAdj) {
            const ja4 = jCur * 4;
            topJAdj[ja4] = ax0; topJAdj[ja4 + 1] = az0; topJAdj[ja4 + 2] = ax1; topJAdj[ja4 + 3] = az1;
          }
          jCur += 1;
        };

        const end = start + cnt;
        const cSc = src.coordScale || 0;
        const cOx = src.coordOx || 0;
        const cOy = src.coordOy || 0;
        const tx0 = new Float32Array(cnt), tz0 = new Float32Array(cnt);
        const tx1 = new Float32Array(cnt), tz1 = new Float32Array(cnt);
        const tyM = new Float32Array(cnt);
        const tMatchedS = new Uint8Array(cnt), tMatchedE = new Uint8Array(cnt);
        for (let si = 0; si < cnt; si++) {
          const i = start + si;
          const c4 = i * 4;
          const rx0 = cSc ? (cOx + coords[c4] * cSc) : coords[c4];
          const ry0 = cSc ? (cOy + coords[c4 + 1] * cSc) : coords[c4 + 1];
          const rx1 = cSc ? (cOx + coords[c4 + 2] * cSc) : coords[c4 + 2];
          const ry1 = cSc ? (cOy + coords[c4 + 3] * cSc) : coords[c4 + 3];
          tx0[si] = (rx0 + adx) - cx;
          tz0[si] = -((ry0 + ady) - cy);
          tx1[si] = (rx1 + adx) - cx;
          tz1[si] = -((ry1 + ady) - cy);
          const d2 = i * 2;
          const isScarfFloor = (dims[d2] & 0x8000) !== 0;
          const hRaw = dims[d2 + 1] || 40;
          const physH = Math.max(0.015, (hRaw & 0xff) / 200.0);
          const zOff = ((hRaw >> 8) & 0xff) / 200.0;
          const segZTop = lay.z - zOff;
          tyM[si] = isScarfFloor ? ((segZTop - layH) + physH * 0.5) - cz : (segZTop - physH * 0.5) - cz;
        }
        const topMiters = s.topMiterAttr ? s.topMiterAttr.array : new Int8Array(cnt * 2);
        computeLayerMitersFromCoords(tx0, tz0, tx1, tz1, tyM, cnt, topMiters, tMatchedS, tMatchedE);

        for (let si = 0; si < cnt; si++) {
          const i = start + si;
          const x0 = tx0[si], z0 = tz0[si], x1 = tx1[si], z1 = tz1[si];
          const dx = x1 - x0;
          const dz = z1 - z0;
          const len = Math.hypot(dx, dz);
          const m16 = si * 16;
          const c3 = si * 3;
          const rgb = colorFnSrc(src, i);
          let r = rgb[0], g = rgb[1], b = rgb[2];
          let isHi = false;
          if (hasMatch) {
            if (matched.has(si)) {
              r = hiCol.r; g = hiCol.g; b = hiCol.b; isHi = true;
            } else {
              const lum = 0.25 * r + 0.65 * g + 0.10 * b;
              const dim = lum * 0.28 + 0.035;
              r = r * 0.24 + dim * 0.76;
              g = g * 0.24 + dim * 0.76;
              b = b * 0.24 + dim * 0.76;
            }
          }
          topCol[c3] = r; topCol[c3 + 1] = g; topCol[c3 + 2] = b;

          if (len < 1e-4) {
            topMat.fill(0, m16, m16 + 16);
            topMat[m16 + 15] = 1;
            topSegJ[si] = jCur;
            continue;
          }
          const ux = dx / len, uz = dz / len;
          const px = -uz, pz = ux;
          const d2 = i * 2;
          const isScarfFloor = (dims[d2] & 0x8000) !== 0;
          const isScarfTop = (dims[d2] & 0x4000) !== 0;
          const isScarfAny = isScarfFloor || isScarfTop;
          const w = Math.max(0.15, (dims[d2] & 0x3fff) / 100.0);
          const hRaw = dims[d2 + 1] || 40;
          const physH = Math.max(0.015, (hRaw & 0xff) / 200.0);
          const yMid = tyM[si];
          const fiTop = src.attrs ? src.attrs[i * 4] : 0;
          const hy = Math.max(0.01, (isScarfAny ? (physH * 0.96) : (physH * 1.02)) + _featHyBias(fiTop));
          const puff = isHi ? 1.32 : 1.0;
          const mx = (x0 + x1) * 0.5;
          const mz = (z0 + z1) * 0.5;
          topMat[m16 + 0] = ux * len; topMat[m16 + 1] = 0;         topMat[m16 + 2] = uz * len; topMat[m16 + 3] = 0;
          topMat[m16 + 4] = 0;        topMat[m16 + 5] = hy * puff; topMat[m16 + 6] = 0;        topMat[m16 + 7] = 0;
          topMat[m16 + 8] = px * w * puff; topMat[m16 + 9] = 0;   topMat[m16 + 10] = pz * w * puff; topMat[m16 + 11] = 0;
          topMat[m16 + 12] = mx;      topMat[m16 + 13] = yMid;    topMat[m16 + 14] = mz;       topMat[m16 + 15] = 1;

          // Curves & sharp corners (<=143 deg) are seamlessly miter-welded by aMiter -> only emit rounded
          // joint pucks on true open non-scarf extrusion ends and extreme >143 deg foldback hairpins!
          // (Skipping scarf ramp endpoints stops buried white scarf floor pucks from poking through miter walls!)
          const disconnected = Number.isNaN(prevX1) || Math.hypot(x0 - prevX1, z0 - prevZ1) > 0.08;
          if (!isScarfAny) {
            if (!tMatchedS[si]) {
              pushTopJoint(x0, yMid, z0, w, hy, r, g, b, isHi, x0, z0, x1, z1);
            } else if (!disconnected) {
              const dot = prevUx * ux + prevUz * uz;
              if (dot <= _MITER_COS_LIMIT) {
                pushTopJoint(x0, yMid, z0, w, hy, r, g, b, isHi, prevX0, prevZ0, x1, z1);
              }
            }
            if (!tMatchedE[si]) {
              pushTopJoint(x1, yMid, z1, w, hy, r, g, b, isHi, x0, z0, x1, z1);
            }
          }
          prevX0 = x0; prevZ0 = z0; prevX1 = x1; prevZ1 = z1; prevUx = ux; prevUz = uz;
          topSegJ[si] = jCur;
        }
        s.topMesh.instanceMatrix.needsUpdate = true;
        s.topMesh.instanceColor.needsUpdate = true;
        if (s.topMiterAttr) s.topMiterAttr.needsUpdate = true;
        s.topJointMesh.instanceMatrix.needsUpdate = true;
        s.topJointMesh.instanceColor.needsUpdate = true;
        if (s.topJointAdjAttr) s.topJointAdjAttr.needsUpdate = true;
      }
      if (s.seamMesh && s.topSeamMesh && (lay.seam_count || 0) > 0) {
        const ss = lay.seam_start || 0;
        const sc = lay.seam_count || 0;
        s.topSeamMesh.instanceMatrix.array.set(
          s.seamMesh.instanceMatrix.array.subarray(ss * 16, (ss + sc) * 16)
        );
        s.topSeamMesh.instanceMatrix.needsUpdate = true;
        s.topSeamMesh.instanceColor.array.set(
          s.seamMesh.instanceColor.array.subarray(ss * 3, (ss + sc) * 3)
        );
        s.topSeamMesh.instanceColor.needsUpdate = true;
      }
      this._rebuildFindingOutline(lay);
    }
  }

  _refreshSeamVisibility() {
    if (!this.slice3d) return;
    const s = this.slice3d;
    const wantSeams = !!s.showSeams;
    if (s.seamMesh) {
      s.seamMesh.visible = wantSeams && s.belowMode !== 'single' && s.layerIdx > (s.minLayerIdx || 0);
    }
    if (s.topSeamMesh) {
      s.topSeamMesh.visible = wantSeams;
    }
  }

  /** Compute tight visible CAD frustum region for zoom-adaptive high-res streaming (null when zoomed out). */
  getVisibleSliceRegionQuery() {
    const s = this.slice3d;
    if (!s || !s.hdr?.simplified || this.view3dMode === 'model' || s.belowMode === 'single') return null;
    const layers = s.hdr.layers || [];
    if (!layers.length || s.layerIdx <= (s.minLayerIdx || 0)) return null;

    const minIdx = s.minLayerIdx || 0;
    const maxBelowIdx = Math.max(minIdx, s.layerIdx - 1);
    const zMin = layers[minIdx]?.z ?? 0;
    const zMax = layers[maxBelowIdx]?.z ?? (zMin + 1);
    const { cx, cy, cz } = this.originOffset;
    const adx = this.sliceAlign?.dx || 0;
    const ady = this.sliceAlign?.dy || 0;
    const bb = s.hdr.bbox || [0, 0, 256, 256];
    const wBox = new THREE.Box3(
      new THREE.Vector3((bb[0] + adx) - cx - 1, Math.max(-1, zMin - cz - 1), -((bb[3] + ady) - cy) - 1),
      new THREE.Vector3((bb[2] + adx) - cx + 1, (zMax - cz) + 1, -((bb[1] + ady) - cy) + 1)
    );

    const distTgt = this.camera.position.distanceTo(this.controls.target);
    const nearPt = wBox.clampPoint(this.camera.position, new THREE.Vector3());
    const effDist = Math.max(4, Math.min(distTgt, this.camera.position.distanceTo(nearPt) + 16));
    const visH = 2 * effDist * Math.tan(THREE.MathUtils.degToRad(this.camera.fov * 0.5));
    const visW = visH * (this.camera.aspect || 1);
    const visSpan = Math.min(visH, visW);
    // Trigger per-ray surface-hugging close-up detail when zoomed in <= ~115mm across narrow screen edge
    if (visSpan > 115) return null;

    this.camera.updateMatrixWorld();
    const isCut = Boolean(s.hdr.has_open_shell) || (s.layerIdx < layers.length - 1) || (minIdx > 0) || Boolean(this._camCutting);
    // Exact camera frustum basis in CAD coordinates for server-side 3D per-ray surface-hugging DDA!
    const wDir = new THREE.Vector3();
    this.camera.getWorldDirection(wDir);
    const wRight = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0).normalize();
    const wUp = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 1).normalize();
    const camPos = [
      +(((this.camera.position.x + cx) - adx).toFixed(2)),
      +(((cy - this.camera.position.z) - ady).toFixed(2)),
      +((this.camera.position.y + cz).toFixed(2)),
    ];
    const camDir = [+(wDir.x.toFixed(4)), +((-wDir.z).toFixed(4)), +(wDir.y.toFixed(4))];
    const camRight = [+(wRight.x.toFixed(4)), +((-wRight.z).toFixed(4)), +(wRight.y.toFixed(4))];
    const camUp = [+(wUp.x.toFixed(4)), +((-wUp.z).toFixed(4)), +(wUp.y.toFixed(4))];
    return {
      x0: +(bb[0].toFixed(1)),
      y0: +(bb[1].toFixed(1)),
      x1: +(bb[2].toFixed(1)),
      y1: +(bb[3].toFixed(1)),
      lmin: minIdx,
      lmax: maxBelowIdx,
      includeInterior: isCut,
      camPos,
      camDir,
      camRight,
      camUp,
      fov: +(this.camera.fov.toFixed(2)),
      aspect: +((this.camera.aspect || 1).toFixed(4)),
      near: +((this.camera.near || 0).toFixed(2)),
      visSpan: +(visSpan.toFixed(1)),
    };
  }

  /** Returns true if an active high-res patch already covers the requested camera pose & layer range. */
  isRegionPatchCovering(q) {
    const p = this.slice3d?.hiResPatch;
    if (!p || !q || !p.hdr || p.hdr.truncated) return false;
    if (Boolean(p.hdr.include_interior) !== Boolean(q.includeInterior)) return false;
    // Allow scrubbing down up to 45 layers inside an already-loaded patch with ZERO re-fetch!
    if (q.lmin < p.hdr.lmin || q.lmax > p.hdr.lmax || (p.hdr.lmax - q.lmax) > 45) return false;
    if (p.camPos && q.camPos) {
      const moved = Math.hypot(q.camPos[0] - p.camPos[0], q.camPos[1] - p.camPos[1], q.camPos[2] - p.camPos[2]);
      const maxMove = Math.max(1.2, Math.min(8.0, (q.visSpan || 20) * 0.14));
      if (moved > maxMove) return false;
    }
    if (p.camDir && q.camDir) {
      const dot = p.camDir[0] * q.camDir[0] + p.camDir[1] * q.camDir[1] + p.camDir[2] * q.camDir[2];
      if (dot < 0.9985) return false;
    }
    if (p.near != null && q.near != null && Math.abs(q.near - p.near) > 0.6) return false;
    if (p.visSpan && q.visSpan) {
      const ratio = q.visSpan / Math.max(1e-3, p.visSpan);
      if (ratio < 0.91 || ratio > 1.10) return false;
    }
    return true;
  }

  clearRegionPatch() {
    const s = this.slice3d;
    if (!s) return;
    if (s.hiResPatch) {
      this.slice3dGroup.remove(s.hiResPatch.mesh);
      s.hiResPatch.mesh.geometry?.dispose();
      s.hiResPatch.mesh.material?.dispose();
      s.hiResPatch = null;
    }
    if (s.sliceCutUniforms && (s.sliceCutUniforms.uPatchActive.value !== 0.0 || s.sliceCutUniforms.uPatchUseMask.value !== 0.0)) {
      s.sliceCutUniforms.uPatchActive.value = 0.0;
      s.sliceCutUniforms.uPatchUseMask.value = 0.0;
      this.markDirty(2);
    }
  }

  /** Apply a zoom-adaptive per-ray surface-hugging patch and update the 3D brick blend mask. */
  applyRegionPatch3D(arrayBuffer, qMeta = null) {
    const s = this.slice3d;
    if (!s || !arrayBuffer) return false;
    const dv = new DataView(arrayBuffer);
    const hdrLen = dv.getUint32(0, true);
    const phdr = JSON.parse(new TextDecoder().decode(new Uint8Array(arrayBuffer, 4, hdrLen)));
    const cnt = phdr.count || 0;
    if (cnt <= 0 || phdr.truncated) {
      this.clearRegionPatch();
      return false;
    }
    const offCoords = 4 + hdrLen;
    const offAttrs = offCoords + cnt * 16;
    const offDims = offAttrs + cnt * 4;
    const offEnv = offDims + cnt * 4;
    const offLay = offEnv + cnt * 4;
    const coords = new Float32Array(arrayBuffer, offCoords, cnt * 4);
    const attrs = new Uint8Array(arrayBuffer, offAttrs, cnt * 4);
    const dims = new Uint16Array(arrayBuffer, offDims, cnt * 2);
    const env = new Uint16Array(arrayBuffer, offEnv, cnt * 2);
    const layIdx = new Uint16Array(arrayBuffer, offLay, cnt);

    const { cx, cy, cz } = this.originOffset;
    const adx = this.sliceAlign?.dx || 0;
    const ady = this.sliceAlign?.dy || 0;
    const layers = s.hdr.layers || [];
    const clampI16 = (v) => (v < -32767 ? -32767 : (v > 32767 ? 32767 : (v | 0)));

    const seg0 = new Float32Array(cnt * 4);
    const seg1 = new Int16Array(cnt * 4);
    const miter = new Int8Array(cnt * 2);
    const col = new Uint8Array(cnt * 4);
    const px0 = new Float32Array(cnt), pz0 = new Float32Array(cnt);
    const px1 = new Float32Array(cnt), pz1 = new Float32Array(cnt);
    const pyM = new Float32Array(cnt);
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
    const colorFnSrc = s._colorFnSrc;
    const patchSrc = { attrs, dims, env, scarfU8: null };

    for (let k = 0; k < cnt; k++) {
      const li = layIdx[k];
      const lay = layers[li];
      if (!lay) continue;
      const c4 = k * 4;
      const x0 = (coords[c4] + adx) - cx;
      const z0 = -((coords[c4 + 1] + ady) - cy);
      const x1 = (coords[c4 + 2] + adx) - cx;
      const z1 = -((coords[c4 + 3] + ady) - cy);
      const d2 = k * 2;
      const isScarfFloor = (dims[d2] & 0x8000) !== 0;
      const isScarfTop = (dims[d2] & 0x4000) !== 0;
      const w = Math.max(0.15, (dims[d2] & 0x3fff) / 100.0);
      const hRaw = dims[d2 + 1] || 40;
      const physH = Math.max(0.015, (hRaw & 0xff) / 200.0);
      const zOff = ((hRaw >> 8) & 0xff) / 200.0;
      const segZTop = lay.z - zOff;
      const layH = lay.height || 0.2;
      const yMid = isScarfFloor ? ((segZTop - layH) + physH * 0.5) - cz : (segZTop - physH * 0.5) - cz;
      const fiP = attrs[c4];
      const hy = Math.max(0.01, ((isScarfFloor || isScarfTop) ? (physH * 0.96) : (physH * 1.02)) + _featHyBias(fiP));
      px0[k] = x0; pz0[k] = z0; px1[k] = x1; pz1[k] = z1; pyM[k] = yMid;
      seg1[c4 + 0] = clampI16(Math.round(yMid * 100));
      seg1[c4 + 1] = clampI16(Math.round(w * 200));
      seg1[c4 + 2] = clampI16(Math.round(hy * 200));
      seg1[c4 + 3] = clampI16(li);
      if (colorFnSrc) {
        const rgb = colorFnSrc(patchSrc, k);
        col[c4 + 0] = Math.max(0, Math.min(255, Math.round(rgb[0] * 255)));
        col[c4 + 1] = Math.max(0, Math.min(255, Math.round(rgb[1] * 255)));
        col[c4 + 2] = Math.max(0, Math.min(255, Math.round(rgb[2] * 255)));
        col[c4 + 3] = 255;
      }
      if (x0 < minX) minX = x0; if (x0 > maxX) maxX = x0;
      if (x1 < minX) minX = x1; if (x1 > maxX) maxX = x1;
      if (yMid < minY) minY = yMid; if (yMid > maxY) maxY = yMid;
      if (z0 < minZ) minZ = z0; if (z0 > maxZ) maxZ = z0;
      if (z1 < minZ) minZ = z1; if (z1 > maxZ) maxZ = z1;
    }

    // Compute exact per-layer miters (and snap closed-loop Z-seams) BEFORE packing Float32 seg0
    let pStart = 0;
    while (pStart < cnt) {
      const li = layIdx[pStart];
      let pEnd = pStart + 1;
      while (pEnd < cnt && layIdx[pEnd] === li) pEnd += 1;
      const pLen = pEnd - pStart;
      if (pLen > 1) {
        computeLayerMitersFromCoords(
          px0.subarray(pStart, pEnd),
          pz0.subarray(pStart, pEnd),
          px1.subarray(pStart, pEnd),
          pz1.subarray(pStart, pEnd),
          pyM.subarray(pStart, pEnd),
          pLen,
          miter.subarray(pStart * 2, pEnd * 2)
        );
      } else {
        miter[pStart * 2] = _MITER_OPEN_I8;
        miter[pStart * 2 + 1] = _MITER_OPEN_I8;
      }
      pStart = pEnd;
    }
    for (let k = 0; k < cnt; k++) {
      const c4 = k * 4;
      seg0[c4 + 0] = px0[k];
      seg0[c4 + 1] = pz0[k];
      seg0[c4 + 2] = px1[k];
      seg0[c4 + 3] = pz1[k];
    }

    this.clearRegionPatch();
    const g = new THREE.InstancedBufferGeometry();
    g.index = s.belowGeo.index;
    g.setAttribute('position', s.belowGeo.attributes.position);
    g.setAttribute('normal', s.belowGeo.attributes.normal);
    g.setAttribute('color', s.belowGeo.attributes.color);
    g.setAttribute('aCapX', s.belowGeo.attributes.aCapX);
    g.setAttribute('aSeg0', new THREE.InstancedBufferAttribute(seg0, 4));
    g.setAttribute('aSeg1', new THREE.InstancedBufferAttribute(seg1, 4));
    g.setAttribute('aMiter', new THREE.InstancedBufferAttribute(miter, 2, true));
    g.setAttribute('aCol', new THREE.InstancedBufferAttribute(col, 4, true));
    g.instanceCount = cnt;
    const pad = 1.6;
    g.boundingBox = new THREE.Box3(
      new THREE.Vector3(minX - pad, minY - pad, minZ - pad),
      new THREE.Vector3(maxX + pad, maxY + pad, maxZ + pad)
    );
    g.boundingSphere = new THREE.Sphere();
    g.boundingBox.getBoundingSphere(g.boundingSphere);

    const mat = s.makeCompactBeadMat(false, true);
    const mesh = new THREE.Mesh(g, mat);
    mesh.frustumCulled = true;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.visible = (s.belowMode !== 'single' && s.layerIdx > (s.minLayerIdx || 0));
    this.slice3dGroup.add(mesh);
    const meta = (qMeta && typeof qMeta === 'object' && !Array.isArray(qMeta)) ? qMeta : { camPos: qMeta };
    s.hiResPatch = {
      mesh, hdr: phdr, attrs, dims, env, count: cnt,
      camPos: meta.camPos || null,
      camDir: meta.camDir || null,
      visSpan: meta.visSpan || null,
      near: meta.near ?? null,
    };

    const layPad = ((cnt * 2) & 3) ? 2 : 0;
    const offMask = offLay + cnt * 2 + layPad;
    if (phdr.has_mask && s.patchMaskTex && Array.isArray(phdr.grid_bounds) && phdr.grid_bounds.length === 6 && arrayBuffer.byteLength >= offMask + 4096) {
      const maskBytes = new Uint8Array(arrayBuffer, offMask, 4096);
      const texData = s.patchMaskTex.image.data;
      for (let i = 0; i < 4096; i++) {
        const o = i * 4;
        texData[o] = maskBytes[i];
        texData[o + 1] = 0;
        texData[o + 2] = 0;
        texData[o + 3] = 255;
      }
      s.patchMaskTex.needsUpdate = true;
      const gb = phdr.grid_bounds;
      const gn = (phdr.mask_grid && phdr.mask_grid[0]) || 16;
      s.sliceCutUniforms.uPatchCadOffset.value.set(cx - adx, cy - ady, cz);
      s.sliceCutUniforms.uPatchGridMin.value.set(gb[0], gb[1], gb[2]);
      s.sliceCutUniforms.uPatchGridInv.value.set(
        gn / Math.max(1e-3, gb[3] - gb[0]),
        gn / Math.max(1e-3, gb[4] - gb[1]),
        gn / Math.max(1e-3, gb[5] - gb[2])
      );
      // Tight world XZ bounding box of active patch segments so base chunks outside the patch skip all vertex texture2D fetches!
      s.sliceCutUniforms.uPatchBox.value.set(minX - 2.0, minZ - 2.0, maxX + 2.0, maxZ + 2.0);
      s.sliceCutUniforms.uPatchUseMask.value = 1.0;
    } else {
      const [bx0, by0, bx1, by1] = phdr.box;
      const wxA = (bx0 + adx) - cx, wxB = (bx1 + adx) - cx;
      const wzA = -((by0 + ady) - cy), wzB = -((by1 + ady) - cy);
      s.sliceCutUniforms.uPatchBox.value.set(
        Math.min(wxA, wxB), Math.min(wzA, wzB),
        Math.max(wxA, wxB), Math.max(wzA, wzB)
      );
      s.sliceCutUniforms.uPatchUseMask.value = 0.0;
    }
    s.sliceCutUniforms.uPatchLayers.value.set(phdr.lmin, phdr.lmax);
    s.sliceCutUniforms.uPatchActive.value = 1.0;
    this._refreshBelowLayerVisibility();
    this.markDirty(2);
    return true;
  }

  _refreshBelowLayerVisibility() {
    if (!this.slice3d) return;
    const s = this.slice3d;
    const curIdx = s.layerIdx;
    const minIdx = s.minLayerIdx || 0;
    const lastIdx = Math.max(0, (s.hdr.layers?.length || 1) - 1);
    const showBelow = s.belowMode !== 'single' && curIdx > minIdx;
    const isCut = Boolean(s.hdr.has_open_shell) || (curIdx < lastIdx) || (minIdx > 0) || Boolean(this._camCutting);
    const curLay = s.hdr.layers?.[curIdx];
    const hasRawTop = Boolean(curLay && s.rawActiveLayer && s.rawActiveLayer.layer === curLay.layer);
    const segTotal = curLay ? (hasRawTop ? s.rawActiveLayer.count : (curLay.count || 0)) : 0;
    const atFullLayer = (s.segInLayer == null || s.segInLayer >= segTotal);
    const pHdr = s.hiResPatch?.hdr;
    const hasFindingOnCur = Boolean(this.highlightedFinding && curLay && this.highlightedFinding.layer === curLay.layer);
    // When scrolling down into a layer ALREADY smoothed inside hiResPatch (before /api/slice/layer/<N>/3d arrives),
    // let hiResPatch + masked base draw curIdx smoothly at 60fps instead of flashing coarse base topMesh!
    const patchCoversTop = Boolean(
      showBelow && s.hdr.simplified && !hasRawTop && atFullLayer && !hasFindingOnCur
      && pHdr && !pHdr.truncated && curIdx >= pHdr.lmin && curIdx <= pHdr.lmax
    );
    if (s.sliceCutUniforms) {
      s.sliceCutUniforms.uMinLayer.value = minIdx;
      s.sliceCutUniforms.uMaxLayer.value = curIdx;
      s.sliceCutUniforms.uPatchTopInclusive.value = patchCoversTop ? 1.0 : 0.0;
      s.sliceCutUniforms.uIsCut.value = isCut ? 1.0 : 0.0;
    }
    if (s.topMesh) s.topMesh.visible = !patchCoversTop;
    if (s.topJointMesh) s.topJointMesh.visible = !patchCoversTop;
    const maxBelow = patchCoversTop ? curIdx : (curIdx - 1);
    const applyChunks = (chunks) => {
      for (const ch of (chunks || [])) {
        if (!showBelow || maxBelow < ch.minLi || minIdx > ch.maxLi) {
          ch.mesh.visible = false;
          ch.mesh.geometry.instanceCount = 0;
        } else {
          ch.mesh.visible = true;
          ch.mesh.geometry.instanceCount = (maxBelow >= ch.maxLi)
            ? ch.count
            : (ch.layerEnd[maxBelow - ch.minLi] || 0);
        }
      }
    };
    applyChunks(s.shellChunks);
    applyChunks(s.interiorChunks);
    if (s.hiResPatch?.mesh) {
      s.hiResPatch.mesh.visible = showBelow;
    }
    this.markDirty(2);
  }

  setBelowLayerMode(mode) {
    if (!this.slice3d) return;
    const next = (mode === 'single') ? 'single' : 'solid';
    this.slice3d.belowMode = next;
    this._refreshBelowLayerVisibility();
    this._refreshSeamVisibility();
    this._updatePinScales();
    this.markDirty(2);
  }

  setSlice3DMinLayerIndex(minIdx) {
    if (!this.slice3d || !this.slice3d.hdr.layers.length) return 0;
    const s = this.slice3d;
    const clamped = Math.max(0, Math.min(s.layerIdx, Math.round(minIdx || 0)));
    s.minLayerIdx = clamped;
    this._refreshBelowLayerVisibility();
    this._refreshSeamVisibility();
    this._updatePinScales();
    setTelemetryBreadcrumb({ min_layer: clamped });
    return clamped;
  }

  // Ultra-fast (<3ms) analytical ray-plane + 2D segment hit-test across visible sliced layers.
  // When opts.currentLayerOnly is true (e.g. timeline < 100%), intersects ONLY the active layer
  // across ALL segments 0..src.count so tapping positions the print head as closely as possible
  // without ever switching layers!
  pickSliceMoveAtClient(clientX, clientY, opts = {}) {
    if (!this.slice3d || !this.slice3d.hdr.layers.length) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) return null;
    this._raycaster.setFromCamera(this._ndcFromClient(clientX, clientY), this.camera);
    const { origin: O, direction: D } = this._raycaster.ray;
    const { hdr, belowMode, layerIdx, minLayerIdx, segInLayer } = this.slice3d;
    const { cx, cy, cz } = this.originOffset;
    const bbox = hdr.bbox || [0, 0, 256, 256];
    const onlyCur = !!opts.currentLayerOnly;
    const minIdx = (onlyCur || belowMode === 'single') ? layerIdx : Math.max(0, Math.min(layerIdx, minLayerIdx || 0));

    let bestT = Infinity;
    let bestHit = null;
    // Screen-space consistent pick tolerance (~18px touch / ~12px mouse) so tapping beads works at every zoom
    // while tapping clear empty air beside the model cleanly toggles the HUD!
    const distCam = this.camera.position.distanceTo(this.controls.target);
    const worldH = 2 * distCam * Math.tan(THREE.MathUtils.degToRad(this.camera.fov * 0.5));
    const mmPerPx = worldH / Math.max(1, rect.height);
    const pxTol = onlyCur ? 18 : 11;
    const tol = THREE.MathUtils.clamp(mmPerPx * pxTol, 0.55, onlyCur ? 4.5 : 2.2);
    const tolSq = tol * tol;

    if (Math.abs(D.y) > 1e-4) {
      for (let li = layerIdx; li >= minIdx; li--) {
        const src = this._layerSource(li);
        if (!src) continue;
        const lay = src.lay;
        const segLimit = (!onlyCur && li === layerIdx) ? Math.max(0, Math.min(src.count, segInLayer ?? src.count)) : src.count;
        if (segLimit <= 0) continue;
        const yPlane = (lay.z - (lay.height || 0.2) * 0.5) - cz;
        const t = (yPlane - O.y) / D.y;
        if (t < (this.camera.near || 0.2) || t >= bestT) continue;
        const cadX = ((O.x + D.x * t) + cx) - (this.sliceAlign?.dx || 0);
        const cadY = (cy - (O.z + D.z * t)) - (this.sliceAlign?.dy || 0);
        if (cadX < bbox[0] - tol - 1 || cadX > bbox[2] + tol + 1 || cadY < bbox[1] - tol - 1 || cadY > bbox[3] + tol + 1) continue;

        let layBestD2 = tolSq;
        let layBestSeg = -1;
        const start = src.start;
        const coords = src.coords;
        const cSc = src.coordScale || 0;
        const cOx = src.coordOx || 0;
        const cOy = src.coordOy || 0;
        for (let s = 0; s < segLimit; s++) {
          const c4 = (start + s) * 4;
          const x0 = cSc ? (cOx + coords[c4] * cSc) : coords[c4];
          const y0 = cSc ? (cOy + coords[c4 + 1] * cSc) : coords[c4 + 1];
          const x1 = cSc ? (cOx + coords[c4 + 2] * cSc) : coords[c4 + 2];
          const y1 = cSc ? (cOy + coords[c4 + 3] * cSc) : coords[c4 + 3];
          const minX = x0 < x1 ? x0 : x1, maxX = x0 > x1 ? x0 : x1;
          if (cadX < minX - tol - 0.1 || cadX > maxX + tol + 0.1) continue;
          const minY = y0 < y1 ? y0 : y1, maxY = y0 > y1 ? y0 : y1;
          if (cadY < minY - tol - 0.1 || cadY > maxY + tol + 0.1) continue;
          const d2 = pointToSegDistSq2D(cadX, cadY, x0, y0, x1, y1);
          if (d2 < layBestD2) {
            layBestD2 = d2;
            layBestSeg = s;
          }
        }
        if (layBestSeg >= 0) {
          bestT = t;
          bestHit = {
            layerIdx: li,
            layer: lay.layer,
            segInLayer: layBestSeg + 1,
            worldPt: new THREE.Vector3(O.x + D.x * t, yPlane, O.z + D.z * t),
          };
        }
      }
    }
    return bestHit;
  }

  // Paint an Ableton-style feature/debug color minimap strip of the active layer into a 2D <canvas>
  paintLayerMinimap(canvas, layerIdx) {
    if (!canvas || !this.slice3d) return;
    const src = this._layerSource(layerIdx);
    const w = Math.max(120, Math.round(canvas.clientWidth || 400));
    const h = Math.max(8, Math.round(canvas.clientHeight || 10));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, w, h);
    if (!src || !src.count) return;
    const lay = src.lay;
    const colorFnSrc = this.slice3d._colorFnSrc;
    const useTopCol = (layerIdx === this.slice3d.layerIdx) && this.slice3d.topMesh?.instanceColor;
    const topColArr = useTopCol ? this.slice3d.topMesh.instanceColor.array : null;
    const start = src.start;
    const count = src.count;
    const img = ctx.createImageData(w, 1);
    const data = img.data;
    const matched = this._matchedFindingSegSet(lay, src);
    for (let x = 0; x < w; x++) {
      const si = Math.min(count - 1, Math.floor((x / w) * count));
      const o = x * 4;
      if (matched && matched.has(si)) {
        data[o] = 255; data[o + 1] = 36; data[o + 2] = 54; data[o + 3] = 255;
      } else {
        let lr, lg, lb;
        if (topColArr) {
          const c3 = si * 3;
          lr = topColArr[c3]; lg = topColArr[c3 + 1]; lb = topColArr[c3 + 2];
        } else if (colorFnSrc) {
          const rgb = colorFnSrc(src, start + si);
          lr = rgb[0]; lg = rgb[1]; lb = rgb[2];
        } else {
          lr = 0.6; lg = 0.65; lb = 0.7;
        }
        // Convert linear RGB back to sRGB for crisp 2D canvas display
        const r = Math.min(255, Math.round(Math.pow(Math.max(0, lr), 1 / 2.2) * 255));
        const g = Math.min(255, Math.round(Math.pow(Math.max(0, lg), 1 / 2.2) * 255));
        const b = Math.min(255, Math.round(Math.pow(Math.max(0, lb), 1 / 2.2) * 255));
        data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = 215;
      }
    }
    for (let y = 0; y < h; y++) ctx.putImageData(img, 0, y);
  }

  setShowSeams3D(show) {
    if (!this.slice3d) return;
    this.slice3d.showSeams = !!show;
    // Re-apply colors so scarf seam start->end gradient toggles cleanly together with Z-seam dots
    this.setSlice3DColorMode(this.slice3d.colorMode || 'feature');
  }

  setSlice3DLayerIndex(idx, segInLayer = null, opts = {}) {
    if (!this.slice3d || !this.slice3d.hdr.layers.length) return;
    const s = this.slice3d;
    const layers = s.hdr.layers;
    const prevIdx = s.layerIdx;
    const clamped = Math.max(0, Math.min(layers.length - 1, idx));
    const lay = layers[clamped];
    if (s.rawActiveLayer && s.rawActiveLayer.layer !== lay.layer) {
      s.rawActiveLayer = null;
    }
    if ((s.minLayerIdx || 0) > clamped) {
      s.minLayerIdx = clamped;
    }
    const src = this._layerSource(clamped);
    const totalCnt = src ? src.count : (lay.count || 0);
    const segN = segInLayer == null ? totalCnt : Math.max(0, Math.min(totalCnt, segInLayer));
    s.layerIdx = clamped;
    s.segInLayer = segN;
    this._syncTopLayerBuffers(false);
    // Below layers live in compact 2-draw-call GPU buffers clipped by [uMinLayer, uMaxLayer); active layer lives in topMesh + topJointMesh
    this._refreshBelowLayerVisibility();
    this._refreshSeamVisibility();
    s.topMesh.count = segN;
    if (s.topJointMesh && s.topSegJointCount) {
      const topJCount = (segN > 0 && totalCnt > 0) ? (s.topSegJointCount[Math.min(totalCnt - 1, segN - 1)] || 0) : 0;
      s.topJointMesh.count = topJCount;
    }
    if (s.seamMesh) {
      s.seamMesh.count = lay.seam_start || 0;
    }
    if (s.topSeamMesh) {
      const ss = lay.seam_start || 0;
      const sc = lay.seam_count || 0;
      const sSegs = s.seamSegs;
      let visSeams = 0;
      if (segN > 0 && sc > 0 && sSegs) {
        const scaleRatio = (lay.raw_count && totalCnt > 0 && !src?.isRaw) ? (lay.raw_count / totalCnt) : 1;
        const cmpSeg = segN * scaleRatio;
        for (let k = 0; k < sc; k++) {
          const triggerSeg = sSegs[ss + k];
          if (triggerSeg <= cmpSeg) visSeams = k + 1;
          else break;
        }
      }
      s.topSeamMesh.count = visSeams;
    }
    this._updateNozzleMarker(lay, segN);
    this._updatePinScales();
    this.markDirty(2);
    setTelemetryBreadcrumb({ active_layer: clamped, min_layer: s.minLayerIdx || 0 });
  }

  setNozzleKeepVisibleAtEnd(keep) {
    this._nozzleKeepVisibleAtEnd = !!keep;
    if (this.slice3d) {
      const lay = this.slice3d.hdr.layers?.[this.slice3d.layerIdx];
      const src = this._layerSource(this.slice3d.layerIdx);
      if (lay) this._updateNozzleMarker(lay, this.slice3d.segInLayer ?? src?.count ?? lay.count);
    }
  }

  setNozzlePose(pose = null) {
    this._nozzlePoseOverride = pose;
    if (this.slice3d) {
      const lay = this.slice3d.hdr.layers?.[this.slice3d.layerIdx];
      const src = this._layerSource(this.slice3d.layerIdx);
      if (lay) this._updateNozzleMarker(lay, this.slice3d.segInLayer ?? src?.count ?? lay.count);
    }
  }

  _updateNozzleMarker(lay, segN) {
    const pose = this._nozzlePoseOverride;
    const keepAtEnd = this._nozzleKeepVisibleAtEnd || !!(pose && pose.forceVisible);
    const src = this.slice3d ? this._layerSource(this.slice3d.layerIdx) : null;
    const totalCnt = src ? src.count : (lay?.count || 0);
    if (!this.slice3d || !lay || !src || this.view3dMode === 'model' || (segN >= totalCnt && !keepAtEnd)) {
      this.nozzleGroup.visible = false;
      if (this._transitionTrail) this._transitionTrail.visible = false;
      if (this._amsStations) this._amsStations.visible = false;
      return;
    }
    const segAbs = segN > 0 ? Math.min(src.start + totalCnt - 1, src.start + segN - 1) : src.start;
    if (!src.isRaw && segAbs >= (this.slice3d.hdr.seg_total || 0)) {
      this.nozzleGroup.visible = false;
      return;
    }
    const { cx, cy, cz } = this.originOffset;
    const adx = this.sliceAlign?.dx || 0;
    const ady = this.sliceAlign?.dy || 0;
    let x, y, z;
    if (pose && Array.isArray(pose.pos) && pose.pos.length >= 3) {
      x = (pose.pos[0] + adx) - cx;
      y = pose.pos[2] - cz;
      z = -((pose.pos[1] + ady) - cy);
    } else {
      const c4 = segAbs * 4;
      const cSc = src.coordScale || 0;
      const cOx = src.coordOx || 0;
      const cOy = src.coordOy || 0;
      const rx = segN > 0 ? src.coords[c4 + 2] : src.coords[c4];
      const ry = segN > 0 ? src.coords[c4 + 3] : src.coords[c4 + 1];
      x = ((cSc ? (cOx + rx * cSc) : rx) + adx) - cx;
      z = -(((cSc ? (cOy + ry * cSc) : ry) + ady) - cy);
      y = lay.z - cz;
    }
    this.nozzleGroup.position.set(x, y, z);
    const isRetracted = !!(pose && pose.retracted);
    // Match the molten filament puddle & stream color, width, and bead cross-section dynamically — hide when retracted!
    if (this._nozFilamentMat && this.slice3d.topMesh?.instanceColor) {
      const colArr = this.slice3d.topMesh.instanceColor.array;
      const localSi = Math.max(0, Math.min(totalCnt - 1, segAbs - src.start));
      const c3 = localSi * 3;
      const r = colArr[c3] ?? 0.9;
      const g = colArr[c3 + 1] ?? 0.6;
      const b = colArr[c3 + 2] ?? 0.2;
      this._nozFilamentMat.color.setRGB(r, g, b);
    }
    if (this._nozFilamentMesh) {
      this._nozFilamentMesh.visible = !isRetracted;
      if (!isRetracted && src.dims) {
        const d2 = segAbs * 2;
        const dim0 = src.dims[d2] || 0;
        const isScarfFloor = (dim0 & 0x8000) !== 0;
        const isScarfTop = (dim0 & 0x4000) !== 0;
        const wMm = Math.max(0.15, (dim0 & 0x3fff) / 100.0);
        const ws = THREE.MathUtils.clamp(wMm / 0.42, 0.72, 1.24);
        const layH = lay.height || 0.2;
        const hRaw = src.dims[d2 + 1] || 40;
        const physH = Math.max(0.015, (hRaw & 0xff) / 200.0);
        const zOff = ((hRaw >> 8) & 0xff) / 200.0;
        const hy = (isScarfFloor || isScarfTop) ? (physH * 0.96) : (physH * 1.02);
        const localYMid = (isScarfFloor ? (-layH + physH * 0.5) : (-physH * 0.5)) - zOff;
        if (this._nozPuddleMesh) {
          this._nozPuddleMesh.position.y = localYMid;
          this._nozPuddleMesh.scale.set(wMm * 1.003, hy, wMm * 1.003);
        }
        if (this._nozNeckMesh) {
          const neckBotY = (localYMid + 0.50 * hy) - 0.025;
          this._nozNeckMesh.position.y = neckBotY;
          this._nozNeckMesh.scale.set(ws, Math.max(0.05, 0.44 - neckBotY), ws);
        }
      }
    }
    this.nozzleGroup.visible = true;

    // Update optional active transition trail (wipe / Z-hop / travel / AMS) & perimeter AMS station indicators
    if (this._transitionTrail) {
      const trail = pose && Array.isArray(pose.trail) && pose.trail.length >= 2 ? pose.trail : null;
      if (trail) {
        const pts = trail.map((pt) => new THREE.Vector3((pt[0] + adx) - cx, pt[2] - cz + 0.04, -((pt[1] + ady) - cy)));
        this._transitionTrail.geometry?.dispose();
        this._transitionTrail.geometry = new THREE.BufferGeometry().setFromPoints(pts);
        this._transitionTrail.computeLineDistances();
        const tag = pose.tag || '';
        const col = tag === 'wipe' ? 0xf5b942 : (tag === 'ams' ? 0xda7eff : 0x5cc4ff);
        this._transitionTrailMat.color.setHex(col);
        this._transitionTrail.visible = true;
      } else {
        this._transitionTrail.visible = false;
      }
    }
    if (this._amsStations) {
      const showAms = !!(pose && pose.tag === 'ams' && this.buildPlateMode);
      this._amsStations.visible = showAms;
      if (showAms && pose.pos) {
        const [pxMm, pyMm] = pose.pos;
        const atCutter = pxMm <= 12 && pyMm <= 24;
        const atWiper = pyMm >= 245 && pxMm >= 78;
        const atChute = pyMm >= 245 && pxMm < 78;
        this._amsCutterMesh.material.opacity = atCutter ? 0.92 : 0.30;
        this._amsChuteMesh.material.opacity = atChute ? 0.92 : 0.30;
        this._amsWiperMesh.material.opacity = atWiper ? 0.92 : 0.30;
      }
    }
  }

  setSlice3DColorMode(colorMode) {
    if (!this.slice3d) return;
    const s = this.slice3d;
    s.colorMode = colorMode || 'feature';
    const { hdr, attrs, dims, env, scarfU8, shellChunks, interiorChunks, hiResPatch, showSeams } = s;
    const tmp = new THREE.Color();

    const featRgb = (hdr.feat_colors || []).map((hx) => { tmp.set(hx || '#bbbbbb'); return [tmp.r, tmp.g, tmp.b]; });
    const filRgb = (hdr.filament_colours || ['#DCDCDC']).map((hx) => {
      const c = (hx || '#DCDCDC').toLowerCase();
      tmp.set((c === '#000000' || c === '#161616') ? '#3a3f4a' : hx);
      return [tmp.r, tmp.g, tmp.b];
    });
    const fallbackRgb = [0.62, 0.65, 0.70];
    const seamOuterRgb = (() => { tmp.set('#6d788c'); return [tmp.r, tmp.g, tmp.b]; })();
    const dimRgb = (() => { tmp.set('#3b414d'); return [tmp.r, tmp.g, tmp.b]; })();
    // Harmonious scarf seam gradient (complements warm amber outer walls):
    // Start = Frost White (#eef2f6) -> Mid = Glacier Steel (#7baed6) -> End = Deep Slate-Indigo (#3f569c)
    const scStart = new THREE.Color('#eef2f6');
    const scMid = new THREE.Color('#7baed6');
    const scEnd = new THREE.Color('#3f569c');
    const scarfGrad = (t) => {
      const u = Math.max(0, Math.min(1, t));
      if (u <= 0.5) tmp.copy(scStart).lerp(scMid, u * 2);
      else tmp.copy(scMid).lerp(scEnd, (u - 0.5) * 2);
      return [tmp.r, tmp.g, tmp.b];
    };
    const paintScarfOverlay = colorMode === 'seam' || !!showSeams;

    const [tLo, tHi] = hdr.temp_range || [190, 230];
    const tSpan = tHi > tLo + 0.5 ? (tHi - tLo) : 40;
    const tBase = tHi > tLo + 0.5 ? tLo : (tLo - 20);
    const [hLo, hHi] = hdr.height_range || [0.08, 0.24];
    const hSpan = hHi > hLo + 0.005 ? (hHi - hLo) : 0.16;
    const [wLo, wHi] = hdr.width_range || [0.35, 0.55];
    const wSpan = wHi > wLo + 0.005 ? (wHi - wLo) : 0.20;

    const colorFnSrc = (src, i) => {
      const a4 = i * 4;
      const fi = src.attrs[a4];
      const fil = src.attrs[a4 + 1];
      const spU8 = src.attrs[a4 + 2];
      const flU8 = src.attrs[a4 + 3];
      const sv = src.scarfU8 ? src.scarfU8[i] : 0;
      if (paintScarfOverlay && sv > 0) return scarfGrad((sv - 1) / 254);
      if (colorMode === 'filament') return filRgb[fil] || filRgb[0] || fallbackRgb;
      if (colorMode === 'speed') {
        const [r, g, b] = heatRgb(spU8 / 255);
        tmp.setRGB(r, g, b, THREE.SRGBColorSpace);
        return [tmp.r, tmp.g, tmp.b];
      }
      if (colorMode === 'flow') {
        const [r, g, b] = heatRgb(flU8 / 255);
        tmp.setRGB(r, g, b, THREE.SRGBColorSpace);
        return [tmp.r, tmp.g, tmp.b];
      }
      if (colorMode === 'temp') {
        const tempC = (src.env[i * 2] || 2200) / 10.0;
        const [r, g, b] = heatRgb((tempC - tBase) / tSpan);
        tmp.setRGB(r, g, b, THREE.SRGBColorSpace);
        return [tmp.r, tmp.g, tmp.b];
      }
      if (colorMode === 'fan') {
        const fanPct = (src.env[i * 2 + 1] || 0) / 10.0;
        const [r, g, b] = heatRgb(fanPct / 100.0);
        tmp.setRGB(r, g, b, THREE.SRGBColorSpace);
        return [tmp.r, tmp.g, tmp.b];
      }
      if (colorMode === 'height') {
        const physH = ((src.dims[i * 2 + 1] || 40) & 0xff) / 200.0;
        const [r, g, b] = heatRgb((physH - hLo) / hSpan);
        tmp.setRGB(r, g, b, THREE.SRGBColorSpace);
        return [tmp.r, tmp.g, tmp.b];
      }
      if (colorMode === 'width') {
        const wMm = (src.dims[i * 2] & 0x3fff) / 100.0;
        const [r, g, b] = heatRgb((wMm - wLo) / wSpan);
        tmp.setRGB(r, g, b, THREE.SRGBColorSpace);
        return [tmp.r, tmp.g, tmp.b];
      }
      if (colorMode === 'seam') return fi === 0 ? seamOuterRgb : dimRgb;
      return featRgb[fi] || fallbackRgb;
    };
    const baseSrc = { attrs, dims, env, scarfU8 };
    const colorFn = (i) => colorFnSrc(baseSrc, i);
    s._colorFnSrc = colorFnSrc;
    s._colorFn = colorFn;

    const paintPacked = (mesh, srcIdxArr, count) => {
      if (!mesh || count <= 0) return;
      const colAttr = mesh.geometry.attributes.aCol;
      const arr = colAttr.array;
      for (let k = 0; k < count; k++) {
        const rgb = colorFn(srcIdxArr[k]);
        const o4 = k * 4;
        arr[o4 + 0] = Math.max(0, Math.min(255, Math.round(rgb[0] * 255)));
        arr[o4 + 1] = Math.max(0, Math.min(255, Math.round(rgb[1] * 255)));
        arr[o4 + 2] = Math.max(0, Math.min(255, Math.round(rgb[2] * 255)));
        arr[o4 + 3] = 255;
      }
      colAttr.needsUpdate = true;
    };
    for (const ch of (shellChunks || [])) paintPacked(ch.mesh, ch.srcIdx, ch.count);
    for (const ch of (interiorChunks || [])) paintPacked(ch.mesh, ch.srcIdx, ch.count);
    if (hiResPatch && hiResPatch.count > 0) {
      const colAttr = hiResPatch.mesh.geometry.attributes.aCol;
      const arr = colAttr.array;
      const patchSrc = { attrs: hiResPatch.attrs, dims: hiResPatch.dims, env: hiResPatch.env, scarfU8: null };
      for (let k = 0; k < hiResPatch.count; k++) {
        const rgb = colorFnSrc(patchSrc, k);
        const o4 = k * 4;
        arr[o4 + 0] = Math.max(0, Math.min(255, Math.round(rgb[0] * 255)));
        arr[o4 + 1] = Math.max(0, Math.min(255, Math.round(rgb[1] * 255)));
        arr[o4 + 2] = Math.max(0, Math.min(255, Math.round(rgb[2] * 255)));
        arr[o4 + 3] = 255;
      }
      colAttr.needsUpdate = true;
    }

    this._syncTopLayerBuffers(true);
    this._refreshSeamVisibility();
    const curLay = hdr.layers?.[s.layerIdx];
    const curSrc = this._layerSource(s.layerIdx);
    if (curLay) this._updateNozzleMarker(curLay, s.segInLayer ?? curSrc?.count ?? curLay.count);
    this.markDirty(2);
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
      const selOids = new Set();
      for (const id of raw) {
        const oid = this.partMeshes.get(id)?.meta?.object_id;
        if (oid != null && String(oid) !== '') selOids.add(String(oid));
      }
      if (selOids.size) {
        const expanded = new Set(raw);
        for (const [sid, rec] of this.partMeshes) {
          const oid = rec.meta?.object_id;
          if (oid != null && selOids.has(String(oid))) expanded.add(sid);
        }
        this.selectedIds = expanded;
      } else {
        this.selectedIds = new Set(raw);
      }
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

  _pinWorldPos(pin) {
    return new THREE.Vector3(pin.x, pin.z, -pin.y);
  }

  _pinWorldNormal(pin) {
    if (pin && pin.nx != null && pin.ny != null && pin.nz != null) {
      const v = new THREE.Vector3(pin.nx, pin.nz, -pin.ny);
      if (v.lengthSq() > 0.01) return v.normalize();
    }
    return new THREE.Vector3(0, 1, 0);
  }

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
  }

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
  }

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
  }

  setActivePin(pinId) {
    this._activePinId = pinId || null;
    this.markDirty(2);
  }

  clearMovingPin() {
    if (!this._movingPinId) return;
    this._movingPinId = null;
    this._updatePinScales();
    this.markDirty(2);
  }

  zoomToPin(pin, spanMm = 18, animate = true) {
    if (!pin || pin.x == null || pin.y == null || pin.z == null) return;
    const target = this._pinWorldPos(pin);
    const dir = this.camera.position.clone().sub(this.controls.target);
    if (dir.lengthSq() < 1e-4) dir.set(0.65, 0.72, 0.65);
    dir.normalize();
    const hVis1 = Math.max(5, spanMm) * 0.62;
    this._startSphericalAnim({ target1: target, dir1: dir, fov1: this.camera.fov, hVis1, dur: 320, animate });
    this._showPivotDot(target, 700);
  }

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
  }

  getSliceMoveInfo(layerIdx, segInLayer) {
    if (!this.slice3d) return null;
    const src = this._layerSource(layerIdx);
    if (!src || !src.count) return null;
    const lay = src.lay;
    const idx = Math.max(0, Math.min(src.count - 1, Math.round(segInLayer) - 1));
    const fi = src.attrs?.[(src.start + idx) * 4];
    const featName = this.slice3d.hdr.feat_names?.[fi] || 'Extrusion';
    const featHex = this.slice3d.hdr.feat_colors?.[fi] || '#3da5ff';
    return { layer: lay.layer, z: lay.z, seg: idx + 1, total: src.count, feature: featName, hex: featHex };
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
    if (!this._cutterFillMat || !this._cutterEdgeMat) return;
    const col = alert ? 0xff4848 : 0xf4c244;
    this._cutterFillMat.color.setHex(col);
    this._cutterFillMat.opacity = alert ? 0.34 : 0.14;
    this._cutterEdgeMat.color.setHex(col);
    this._cutterEdgeMat.opacity = alert ? 0.96 : 0.72;
    this.markDirty(2);
  }

  clearViolationHighlight() {
    if (!this.violationGroup) return;
    while (this.violationGroup.children.length) {
      const ch = this.violationGroup.children.pop();
      if (ch.geometry) ch.geometry.dispose();
      if (ch.material) ch.material.dispose();
    }
    this.setCutterZoneAlert(false);
    this.markDirty(2);
  }

  highlightViolation(partId, clipBbox, kind = 'out_of_bounds') {
    this.clearViolationHighlight();
    if (!this.violationGroup || !clipBbox || clipBbox.length < 6) return;
    if (kind === 'cutter_zone') this.setCutterZoneAlert(true);
    const [x0, y0, z0, x1, y1, z1] = clipBbox.map(Number);
    const { cx, cy, cz } = this.originOffset;
    const w = Math.max(2.0, x1 - x0);
    const d = Math.max(2.0, y1 - y0);
    const h = Math.max(2.0, z1 - z0);
    const mx = (x0 + x1) * 0.5 - cx;
    const my = (z0 + z1) * 0.5 - cz;
    const mz = -((y0 + y1) * 0.5 - cy);

    const boxGeo = new THREE.BoxGeometry(w + 0.8, h + 0.8, d + 0.8);
    const fill = new THREE.Mesh(
      boxGeo,
      new THREE.MeshBasicMaterial({ color: 0xff3a3a, transparent: true, opacity: 0.42, depthTest: false })
    );
    fill.position.set(mx, my, mz);
    fill.renderOrder = 950;
    const edge = new THREE.LineSegments(
      new THREE.EdgesGeometry(boxGeo),
      new THREE.LineBasicMaterial({ color: 0xffb4b4, transparent: true, opacity: 0.98, depthTest: false })
    );
    edge.position.set(mx, my, mz);
    edge.renderOrder = 951;
    this.violationGroup.add(fill, edge);

    if (partId && this.partMeshes.has(partId)) {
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
        this.plateGroup,
      ]) {
        this._disposeObject3D(obj, { disposeGeos: true, skipGeos: sharedPinGeoSet });
      }
      for (const g of sharedPinGeoSet) g?.dispose?.();
      this._pinGeos = null;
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
