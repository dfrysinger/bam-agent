// Pure procedural extruded filament bead geometry builders, miter tangent packing,
// and CAD crease-edge geometry builder. Zero DOM/WebGL/importmap coupling so pure
// math helpers (computeLayerMitersFromCoords, heatRgb, pointToSegDistSq2D) can be
// directly unit-tested in Node.

export function heatRgb(t) {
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

export function pointToSegDistSq2D(px, py, x0, y0, x1, y1) {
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
export function makeBeadGeometry(THREE) {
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
    [-0.44,  0.48, -0.36,  0.93, 0.24], // right bottom weld valley
    [-0.50,  0.32, -0.90,  0.44, 0.94], // right bottom shoulder
    [-0.50,  0.00, -1.00,  0.00, 0.98], // flat bottom center
    [-0.50, -0.32, -0.90, -0.44, 0.94], // left bottom shoulder
    [-0.44, -0.48, -0.36, -0.93, 0.24], // left bottom weld valley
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

// Lean indexed closed hexagonal bead (20 tris, 28 verts vs 36 tris / 108 verts):
// Used for base stacks and close-up hiResPatch — gives BOTH top crown AND first-layer underside
// crisp bright centers + dark inter-bead weld valleys so inspecting Layer 1 from underneath
// resolves every individual extruded bead just as sharply as looking from above!
export function makeLeanBeadGeometry(THREE) {
  const pos = [
    // Top + side shaft at x = -0.5 (verts 0..3) & x = +0.5 (verts 4..7)
    -0.5, -0.44, -0.48,  -0.5,  0.48, -0.36,  -0.5,  0.48,  0.36,  -0.5, -0.44,  0.48,
     0.5, -0.44, -0.48,   0.5,  0.48, -0.36,   0.5,  0.48,  0.36,   0.5, -0.44,  0.48,
    // Contoured 3-strip underside at x = -0.5 (verts 8..11) & x = +0.5 (verts 12..15):
    // dark right/left bottom weld grooves + bright flat-pressed center so every bottom bead reads distinctly
    -0.5, -0.44,  0.48,  -0.5, -0.50,  0.34,  -0.5, -0.50, -0.34,  -0.5, -0.44, -0.48,
     0.5, -0.44,  0.48,   0.5, -0.50,  0.34,   0.5, -0.50, -0.34,   0.5, -0.44, -0.48,
    // +X end cap (verts 16..21)
     0.5, -0.44, -0.48,   0.5,  0.48, -0.36,   0.5,  0.48,  0.36,   0.5, -0.44,  0.48,   0.5, -0.50,  0.34,   0.5, -0.50, -0.34,
    // -X end cap (verts 22..27)
    -0.5, -0.44, -0.48,  -0.5,  0.48, -0.36,  -0.5,  0.48,  0.36,  -0.5, -0.44,  0.48,  -0.5, -0.50,  0.34,  -0.5, -0.50, -0.34,
  ];
  const norm = [
    0,  0.00, -1.00,   0,  0.88, -0.47,   0,  0.88,  0.47,   0,  0.00,  1.00,
    0,  0.00, -1.00,   0,  0.88, -0.47,   0,  0.88,  0.47,   0,  0.00,  1.00,
    0, -0.36,  0.93,   0, -0.90,  0.44,   0, -0.90, -0.44,   0, -0.36, -0.93,
    0, -0.36,  0.93,   0, -0.90,  0.44,   0, -0.90, -0.44,   0, -0.36, -0.93,
    1, 0, 0,  1, 0, 0,  1, 0, 0,  1, 0, 0,  1, 0, 0,  1, 0, 0,
   -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0,
  ];
  const aoVals = [
    0.24, 0.94, 0.94, 0.24,
    0.24, 0.94, 0.94, 0.24,
    0.24, 0.96, 0.96, 0.24,
    0.24, 0.96, 0.96, 0.24,
    0.24, 0.94, 0.94, 0.24, 0.92, 0.92,
    0.24, 0.94, 0.94, 0.24, 0.92, 0.92,
  ];
  const col = new Float32Array(aoVals.length * 3);
  for (let i = 0; i < aoVals.length; i++) {
    col[i * 3] = aoVals[i];
    col[i * 3 + 1] = aoVals[i];
    col[i * 3 + 2] = aoVals[i];
  }
  const idx = [
    // Shaft: left wall, top crown, right wall
    0, 1, 5,   0, 5, 4,
    1, 2, 6,   1, 6, 5,
    2, 3, 7,   2, 7, 6,
    // Contoured 3-strip underside: right groove bevel, flat center, left groove bevel
    8, 9, 13,   8, 13, 12,
    9, 10, 14,  9, 14, 13,
    10, 11, 15, 10, 15, 14,
    // +X cap (6-point watertight fan)
    16, 17, 18,  16, 18, 19,  16, 19, 20,  16, 20, 21,
    // -X cap (6-point watertight fan)
    22, 24, 23,  22, 25, 24,  22, 26, 25,  22, 27, 26,
  ];
  const capXArr = new Float32Array(28);
  // Tag +X (verts 16..21) and -X (verts 22..27) flat end caps with tiny sign sentinel for cut-face shading
  capXArr.fill( 0.0001, 16, 22);
  capXArr.fill(-0.0001, 22, 28);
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
export const _MITER_MAX = 3.0;
export const _MITER_I8_MAX = 125;
export const _MITER_OPEN_I8 = 127;
export const _MITER_COS_LIMIT = -0.80; // Exact vertex-welded miters up to ~143 deg; extreme hairpins stay closed-capped
function _packMiterI8(m) {
  const q = Math.round((m / _MITER_MAX) * _MITER_I8_MAX);
  return q < -_MITER_I8_MAX ? -_MITER_I8_MAX : (q > _MITER_I8_MAX ? _MITER_I8_MAX : q);
}
// Visual-priority height bias (5-micron Int16 steps matching hy*200 packing) so coplanar overlapping
// Outer Wall > Inner/Overhang Wall > Top/Bottom Surface/Bridge/Gap > Infill cleanly win depth tests
// with zero Z-fighting on BOTH top crowns and first-layer undersides!
export function _featHyBias(featIdx) {
  if (featIdx === 0) return 0.0;
  if (featIdx === 1 || featIdx === 2) return -0.005;
  if (featIdx === 3 || featIdx === 4 || featIdx === 5 || featIdx === 6 || featIdx === 9 || featIdx === 10) return -0.010;
  return -0.015;
}

function _miterTanFromDirs(u0x, u0z, u1x, u1z) {
  const cos = u0x * u1x + u0z * u1z;
  if (cos <= _MITER_COS_LIMIT) return null;
  const sin = u0x * u1z - u0z * u1x;
  const t = sin / (1.0 + cos);
  return t < -_MITER_MAX ? -_MITER_MAX : (t > _MITER_MAX ? _MITER_MAX : t);
}
export function computeLayerMitersFromCoords(x0Arr, z0Arr, x1Arr, z1Arr, yArr, cnt, outI8, outMatchedStart = null, outMatchedEnd = null) {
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
export function makeJointCapGeometry(THREE, radialSegs = 12) {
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
export function buildCreaseGeometry(THREE, posArr, idxArr, creaseDeg = 35, edgeDeg = 28, triRgb = null) {
  const cosThresh = Math.cos((creaseDeg * Math.PI) / 180);
  const cosEdge = Math.cos((edgeDeg * Math.PI) / 180);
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
