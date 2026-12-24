// Realistic procedural 3D 256×256 spring-steel build plates (Textured PEI, Smooth PEI,
// Cool Plate SuperTack, Engineering Plate) matching the X1/P1 plate silhouette and ink footprint:
// - Thin 0.55mm flexible spring-steel sheet
// - Centered rear nozzle-wiper tab with horizontal cutout slot
// - Iconic front-right stepped silkscreen lip (3-layer stack mark, glue icon, PLA/ABS/PETG + HOT SURFACE bar,
//   insertion arrows, and punched-through slanted cutouts)
// - Vertical left plate title calibrated to match the real physical silkscreen footprint
// - Zero-lag underside dissolve (permanent transparent shader state -> zero WebGL recompile stutter)
import * as THREE from 'three';

const PLATE_HALF = 128.0;       // 256x256 printable area -> [-128, +128]
const SHEET_HALF = 129.0;       // real Bambu sheet outer edge (~258x258mm)
const CORNER_R = 4.5;
const FRONT_LIP_D = 9.5;        // wide front-right silkscreen lip extension (+Z)
const BACK_TAB_D = 8.0;         // rear nozzle-wiper tab extension (-Z)
const PLATE_TOP_Y = -0.16;      // cleanly below y=0 so first-layer beads never compete with plate depth
const PLATE_THICK = 0.55;       // authentic thin flexible spring-steel sheet

// Texture UV bounding box covering the entire plate including front lip & rear wiper tab
const UV_X0 = -SHEET_HALF - 1.0;
const UV_X1 = SHEET_HALF + 1.0;
const UV_Z0 = -(SHEET_HALF + BACK_TAB_D + 1.0);
const UV_Z1 = SHEET_HALF + FRONT_LIP_D + 1.0;

const PLATE_PRESETS = {
  'Textured PEI Plate': {
    label: 'Build Textured PEI Plate',
    refLabel: 'Bambu Textured PEI Plate',
    matsLabel: 'PLA/ABS/PETG',
    baseColor: '#b7935d',       // rich warm bronze-gold matching darker Textured PEI corners (#b9955f / #bf9a61)
    edgeTint: '#a6824d',
    rimColor: 0xa48554,
    underColor: 0x524530,
    roughness: 0.46,            // soft satin powder coat so gentle light reflection reveals the rounded grains
    metalness: 0.36,
    normalScale: 0.42,
    envMapIntensity: 0.38,
    textureKind: 'pei_pebble',
    gridColor: 'rgba(255, 250, 236, 0.032)',
    majorGridColor: 'rgba(255, 250, 236, 0.058)',
    borderColor: null,
    inkColor: 'rgba(248, 245, 236, 0.84)',
    lipBarBg: 'rgba(246, 243, 234, 0.72)',
    lipBarInk: 'rgba(136, 108, 62, 0.98)',
    noGlue: true,
    heatIcon: 'waves',
    accentBorder: null,
    ghostColor: 0xd9be82,
  },
  'High Temp Plate': {
    label: 'Build Smooth PEI Plate',
    refLabel: 'Bambu Smooth PEI Plate',
    matsLabel: 'PLA/ABS/PETG',
    baseColor: '#25282e',       // authentic matte-satin dark charcoal Smooth PEI
    edgeTint: '#1e2126',
    rimColor: 0x68707c,
    underColor: 0x1e2126,
    roughness: 0.36,
    metalness: 0.14,
    normalScale: 0.06,
    envMapIntensity: 0.28,
    textureKind: 'smooth_satin',
    gridColor: 'rgba(168, 178, 194, 0.028)',
    majorGridColor: 'rgba(168, 178, 194, 0.050)',
    borderColor: null,
    inkColor: 'rgba(76, 81, 90, 0.86)',     // subtle stealthy dark-grey tone-on-tone silkscreen
    lipBarBg: 'rgba(64, 68, 76, 0.68)',
    lipBarInk: 'rgba(26, 29, 34, 0.96)',
    noGlue: false,
    heatIcon: 'triangle',
    accentBorder: null,
    ghostColor: 0x8ea0ba,
  },
  'Supertack Plate': {
    label: 'Build Cool Plate SuperTack',
    refLabel: 'Bambu Cool Plate SuperTack',
    matsLabel: 'PLA/PETG',
    baseColor: '#2b3440',
    edgeTint: '#232b36',
    rimColor: 0x768291,
    underColor: 0x202731,
    roughness: 0.78,
    metalness: 0.08,
    normalScale: 0.14,
    envMapIntensity: 0.12,
    textureKind: 'matte_fine',
    gridColor: 'rgba(176, 214, 232, 0.045)',
    majorGridColor: 'rgba(176, 214, 232, 0.09)',
    borderColor: 'rgba(56, 188, 210, 0.86)',
    inkColor: 'rgba(218, 238, 246, 0.84)',
    lipBarBg: 'rgba(56, 188, 210, 0.32)',
    lipBarInk: 'rgba(222, 244, 250, 0.92)',
    noGlue: true,
    heatIcon: 'triangle',
    accentBorder: '#38bcd2',
    ghostColor: 0x45c0d4,
  },
  'Engineering Plate': {
    label: 'Build Engineering Plate',
    refLabel: 'Bambu Engineering Plate',
    matsLabel: 'ABS/ASA/PA/PC/PETG',
    baseColor: '#666d76',
    edgeTint: '#555c65',
    rimColor: 0x969da8,
    underColor: 0x3b4048,
    roughness: 0.38,
    metalness: 0.48,
    normalScale: 0.24,
    envMapIntensity: 0.42,
    textureKind: 'brushed_steel',
    gridColor: 'rgba(236, 240, 248, 0.045)',
    majorGridColor: 'rgba(236, 240, 248, 0.09)',
    borderColor: null,
    inkColor: 'rgba(240, 244, 250, 0.82)',
    lipBarBg: 'rgba(240, 244, 250, 0.32)',
    lipBarInk: 'rgba(64, 70, 78, 0.96)',
    noGlue: false,
    heatIcon: 'triangle',
    accentBorder: null,
    ghostColor: 0x9aa4b2,
  },
};

const _texCache = new Map(); // bedType -> { map, normalMap }

function normalizeBedType(bedType) {
  const s = String(bedType || '').trim();
  if (PLATE_PRESETS[s]) return s;
  const low = s.toLowerCase();
  if (low.includes('supertack') || low.includes('cool')) return 'Supertack Plate';
  if (low.includes('eng')) return 'Engineering Plate';
  if (low.includes('smooth') || low.includes('high temp')) return 'High Temp Plate';
  return 'Textured PEI Plate';
}

// Build exact 2D silhouette of the real Bambu Lab X1/P1 256×256 build plate in (x, y)
// where shape x = Three.X and shape y = -Three.Z (after rotateX(-PI/2): y=-h is +Z front, y=+h is -Z back!)
function buildBambuPlateShape() {
  const s = new THREE.Shape();
  const h = SHEET_HALF;
  const r = CORNER_R;

  // Front-right wide stepped lip (-y => +Z front edge):
  // Left ~29% stays flush at y=-h; steps out diagonally by FRONT_LIP_D across the right ~71% to front-right corner!
  const stepX0 = -56.0;
  const stepX1 = -46.5;
  const flY = -(h + FRONT_LIP_D);

  // Rear centered nozzle-wiper tab (+y => -Z back edge)
  const btHalf = 34.0;
  const btTipHalf = 26.5;
  const btY = h + BACK_TAB_D;

  // Counter-clockwise starting at front-left after rounded corner
  s.moveTo(-h + r, -h);

  // Front edge: recessed left section -> diagonal step -> wide right info lip
  s.lineTo(stepX0, -h);
  s.quadraticCurveTo(stepX0 + 2.5, -h, stepX0 + 4.5, -h - 2.0);
  s.lineTo(stepX1 - 2.0, flY + 2.0);
  s.quadraticCurveTo(stepX1, flY, stepX1 + 3.0, flY);
  s.lineTo(h - r, flY);

  // Front-right rounded corner (on the extended lip)
  s.quadraticCurveTo(h, flY, h, flY + r);

  // Right edge
  s.lineTo(h, h - r);

  // Back-right rounded corner
  s.quadraticCurveTo(h, h, h - r, h);

  // Back edge with centered trapezoidal nozzle-wiper tab
  s.lineTo(btHalf, h);
  s.quadraticCurveTo(btHalf - 2.0, h, btHalf - 3.5, h + 1.8);
  s.lineTo(btTipHalf + 1.8, btY - 1.8);
  s.quadraticCurveTo(btTipHalf, btY, btTipHalf - 2.5, btY);
  s.lineTo(-btTipHalf + 2.5, btY);
  s.quadraticCurveTo(-btTipHalf, btY, -btTipHalf - 1.8, btY - 1.8);
  s.lineTo(-btHalf + 3.5, h + 1.8);
  s.quadraticCurveTo(-btHalf + 2.0, h, -btHalf, h);
  s.lineTo(-h + r, h);

  // Back-left rounded corner
  s.quadraticCurveTo(-h, h, -h, h - r);

  // Left edge + front-left rounded corner
  s.lineTo(-h, -h + r);
  s.quadraticCurveTo(-h, -h, -h + r, -h);

  // Iconic horizontal pill cutout slot through the rear nozzle-wiper tab!
  const slot = new THREE.Path();
  const slW = 22.0;
  const slR = 0.9;
  const slY = h + 1.6;
  slot.moveTo(-slW + slR, slY - slR);
  slot.lineTo(slW - slR, slY - slR);
  slot.absarc(slW - slR, slY, slR, -Math.PI / 2, Math.PI / 2, false);
  slot.lineTo(-slW + slR, slY + slR);
  slot.absarc(-slW + slR, slY, slR, Math.PI / 2, (3 * Math.PI) / 2, false);
  s.holes.push(slot);

  // Iconic front-right pair of slanted alignment/recognition cutout holes punched through the lip!
  // (Shape y is -Three.Z, so front lip spans y = -(SHEET_HALF + FRONT_LIP_D) .. -SHEET_HALF)
  const cutY0 = -(h + FRONT_LIP_D - 1.5); // front-most edge of cutout
  const cutY1 = -(h + 1.4);               // inner edge of cutout
  const cutX0 = 90.0;
  const cutX1 = 119.0;
  const cutW = cutX1 - cutX0;
  // Left slanted hole (trapezoid wider at front-bottom, matching Bambu reference photo)
  const holeL = new THREE.Path();
  holeL.moveTo(cutX0, cutY0);
  holeL.lineTo(cutX0 + cutW * 0.50, cutY0);
  holeL.lineTo(cutX0 + cutW * 0.34, cutY1);
  holeL.lineTo(cutX0, cutY1);
  holeL.closePath();
  s.holes.push(holeL);

  // Right slanted hole (complementary trapezoid separated by a diagonal steel bridge)
  const holeR = new THREE.Path();
  holeR.moveTo(cutX0 + cutW * 0.62, cutY0);
  holeR.lineTo(cutX1, cutY0);
  holeR.lineTo(cutX1, cutY1);
  holeR.lineTo(cutX0 + cutW * 0.46, cutY1);
  holeR.closePath();
  s.holes.push(holeR);

  return s;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function drawMiniLayerStackMark(ctx, x, y, w, h, fillStyle) {
  // Clean 3-layer stack mark (3 bold rounded horizontal bars) occupying the exact front-lip badge slot
  const gap = h * 0.14;
  const barH = (h - gap * 2) / 3;
  const r = barH * 0.38;

  ctx.save();
  ctx.fillStyle = fillStyle;
  // Top bar slightly inset on right (freshly extruding top layer), middle & bottom full-width
  const widths = [w * 0.78, w, w];
  for (let i = 0; i < 3; i++) {
    const by = y + i * (barH + gap);
    ctx.beginPath();
    ctx.roundRect(x, by, widths[i], barH, r);
    ctx.fill();
  }
  ctx.restore();
}

function drawGluePrepIcon(ctx, x, y, sz, boxFill, cutoutColor, noGlue) {
  // Small rounded square icon: glue stick/bottle silhouette, with diagonal slash when no glue required
  ctx.save();
  ctx.fillStyle = boxFill;
  ctx.beginPath();
  ctx.roundRect(x, y, sz, sz, sz * 0.14);
  ctx.fill();

  // Inner glue-stick silhouette (cap + cylindrical body)
  const cx = x + sz * 0.5;
  const bodyW = sz * 0.28;
  const bodyH = sz * 0.44;
  const bodyY = y + sz * 0.36;
  ctx.fillStyle = cutoutColor;
  ctx.beginPath();
  ctx.roundRect(cx - bodyW * 0.5, bodyY, bodyW, bodyH, bodyW * 0.18);
  ctx.fill();
  // Cap / tip above body
  const capW = bodyW * 0.56;
  ctx.beginPath();
  ctx.roundRect(cx - capW * 0.5, bodyY - sz * 0.16, capW, sz * 0.14, capW * 0.25);
  ctx.fill();

  if (noGlue) {
    // Crisp diagonal "no glue" slash across the square (matches Textured PEI photo)
    ctx.strokeStyle = cutoutColor;
    ctx.lineWidth = Math.max(2.0, sz * 0.11);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(x + sz * 0.16, y + sz * 0.16);
    ctx.lineTo(x + sz * 0.84, y + sz * 0.84);
    ctx.stroke();
  }
  ctx.restore();
}

function drawHeatWavesIcon(ctx, cx, cy, h, strokeColor) {
  // Three vertical wavy steam lines (matches Textured PEI HOT SURFACE icon)
  const w = h * 0.82;
  const xs = [cx - w * 0.34, cx, cx + w * 0.34];
  const amp = h * 0.085;
  const y0 = cy + h * 0.38;
  const y1 = cy - h * 0.38;
  const span = y0 - y1;

  ctx.save();
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = Math.max(1.8, h * 0.08);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const x of xs) {
    ctx.beginPath();
    ctx.moveTo(x, y0);
    ctx.bezierCurveTo(x - amp, y0 - span * 0.28, x + amp, y0 - span * 0.52, x, cy);
    ctx.bezierCurveTo(x - amp, cy - span * 0.22, x + amp, y1 + span * 0.12, x, y1);
    ctx.stroke();
  }
  ctx.restore();
}

function drawHotTriangleIcon(ctx, cx, cy, h, strokeColor) {
  // Equilateral warning triangle with tiny wavy heat mark inside (matches Smooth PEI HOT SURFACE icon)
  const triH = h * 0.78;
  const halfW = triH * 0.58;
  const yTop = cy - triH * 0.52;
  const yBot = cy + triH * 0.48;

  ctx.save();
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = Math.max(2.0, h * 0.085);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(cx, yTop);
  ctx.lineTo(cx + halfW, yBot);
  ctx.lineTo(cx - halfW, yBot);
  ctx.closePath();
  ctx.stroke();

  // Subtle vertical heat mark inside triangle
  const wy0 = yBot - triH * 0.16;
  const wy1 = yTop + triH * 0.36;
  ctx.lineWidth = Math.max(1.5, h * 0.065);
  for (const dx of [-halfW * 0.22, 0, halfW * 0.22]) {
    ctx.beginPath();
    ctx.moveTo(cx + dx, wy0);
    ctx.lineTo(cx + dx, wy1 + (dx === 0 ? 0 : triH * 0.12));
    ctx.stroke();
  }
  ctx.restore();
}

function drawUpArrowIcon(ctx, cx, cy, h, color) {
  // Crisp solid upward insertion arrow (matches front-right alignment arrows on both plates)
  const shaftW = h * 0.26;
  const headW = h * 0.62;
  const yTop = cy - h * 0.42;
  const yMid = cy - h * 0.04;
  const yBot = cy + h * 0.42;

  ctx.save();
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(cx, yTop);
  ctx.lineTo(cx + headW * 0.5, yMid);
  ctx.lineTo(cx + shaftW * 0.5, yMid);
  ctx.lineTo(cx + shaftW * 0.5, yBot);
  ctx.lineTo(cx - shaftW * 0.5, yBot);
  ctx.lineTo(cx - shaftW * 0.5, yMid);
  ctx.lineTo(cx - headW * 0.5, yMid);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawMiniPlateOrientationIcon(ctx, cx, cy, h, color) {
  // Tiny build-plate outline icon flanked by the two upward arrows
  const w = h * 0.78;
  const bh = h * 0.78;
  const x0 = cx - w * 0.5;
  const y0 = cy - bh * 0.44;
  const lw = Math.max(1.8, h * 0.08);

  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = lw;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.roundRect(x0, y0, w, bh, lw * 0.8);
  ctx.stroke();
  // Tiny rear nozzle-wiper tab on top edge of mini plate icon
  const tabW = w * 0.36;
  ctx.fillRect(cx - tabW * 0.5, y0 - lw * 1.4, tabW, lw * 1.4);
  ctx.restore();
}

function getPlateTextures(bedType) {
  const key = normalizeBedType(bedType);
  const cached = _texCache.get(key);
  if (cached) return cached;

  const preset = PLATE_PRESETS[key];
  const size = 2048;
  const colCanvas = document.createElement('canvas');
  colCanvas.width = size;
  colCanvas.height = size;
  const ctx = colCanvas.getContext('2d');

  const normCanvas = document.createElement('canvas');
  normCanvas.width = size;
  normCanvas.height = size;
  const nctx = normCanvas.getContext('2d');

  const worldToPxX = (wx) => ((wx - UV_X0) / (UV_X1 - UV_X0)) * size;
  const worldToPxY = (wz) => ((wz - UV_Z0) / (UV_Z1 - UV_Z0)) * size;
  const pxPerMm = size / (UV_X1 - UV_X0);

  // 1. Base coat with gentle studio gradient
  const grad = ctx.createRadialGradient(
    size * 0.46, size * 0.42, size * 0.05,
    size * 0.50, size * 0.50, size * 0.76
  );
  grad.addColorStop(0, preset.baseColor);
  grad.addColorStop(1, preset.edgeTint);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  nctx.fillStyle = 'rgb(128, 128, 255)';
  nctx.fillRect(0, 0, size, size);

  // 2. High-frequency physical micro-texture (512x512 seamless tile repeated 4x4 onto 2048x2048)
  const tileSz = 512;
  const grainCol = document.createElement('canvas');
  grainCol.width = tileSz;
  grainCol.height = tileSz;
  const gctx = grainCol.getContext('2d');
  const grainNorm = document.createElement('canvas');
  grainNorm.width = tileSz;
  grainNorm.height = tileSz;
  const gnctx = grainNorm.getContext('2d');

  const gImg = gctx.createImageData(tileSz, tileSz);
  const nImg = gnctx.createImageData(tileSz, tileSz);
  const gd = gImg.data;
  const nd = nImg.data;
  const heightField = new Float32Array(tileSz * tileSz);
  const rand = mulberry32(key === 'Textured PEI Plate' ? 2026 : (key === 'Engineering Plate' ? 4242 : 9001));
  let slopeGain = 2.6;

  if (preset.textureKind === 'pei_pebble') {
    // Smooth, large-grained powder-coated PEI domes (~0.40mm rounded pebbles, zero sandpaper grit & zero speckles):
    // Uniform bronze-gold albedo; texture is revealed organically through smooth tangent-space light reflection!
    const gA = 160; // ~3.2px smooth primary pebble domes (~0.41mm physical grain)
    const gB = 224; // ~2.3px gentle organic secondary undulation (breaks grid regularity without grit)
    const fldA = new Float32Array(gA * gA);
    const fldB = new Float32Array(gB * gB);
    for (let i = 0; i < gA * gA; i++) fldA[i] = rand();
    for (let i = 0; i < gB * gB; i++) fldB[i] = rand();
    // Quintic C2 Hermite smoothstep -> buttery smooth rounded domes with zero grid creases
    const sampleQuintic = (fld, g, x, y) => {
      const gx = (x * g) / tileSz;
      const gy = (y * g) / tileSz;
      const x0 = Math.floor(gx) % g;
      const y0 = Math.floor(gy) % g;
      const x1 = (x0 + 1) % g;
      const y1 = (y0 + 1) % g;
      let fx = gx - Math.floor(gx);
      let fy = gy - Math.floor(gy);
      fx = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
      fy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
      const n00 = fld[y0 * g + x0], n10 = fld[y0 * g + x1];
      const n01 = fld[y1 * g + x0], n11 = fld[y1 * g + x1];
      return (n00 * (1 - fx) + n10 * fx) * (1 - fy) + (n01 * (1 - fx) + n11 * fx) * fy;
    };
    slopeGain = 1.75;
    for (let y = 0; y < tileSz; y++) {
      for (let x = 0; x < tileSz; x++) {
        const pA = sampleQuintic(fldA, gA, x, y);
        const pB = sampleQuintic(fldB, gB, x, y);
        const raw = pA * 0.78 + pB * 0.22;
        // Gently round dome peaks like melted/baked PEI powder coat
        const dome = raw + 0.10 * Math.sin(raw * Math.PI);
        heightField[y * tileSz + x] = dome;
        // Pure uniform bronze-gold albedo (no speckles, no noisy grit — soft light reflection shows the grain!)
        const delta = Math.round((raw - 0.5) * 8);
        const i = (y * tileSz + x) * 4;
        gd[i]     = Math.max(0, Math.min(255, 183 + delta));
        gd[i + 1] = Math.max(0, Math.min(255, 147 + Math.round(delta * 0.85)));
        gd[i + 2] = Math.max(0, Math.min(255,  93 + Math.round(delta * 0.65)));
        gd[i + 3] = 16;
      }
    }
  } else if (preset.textureKind === 'brushed_steel') {
    const rowBias = new Float32Array(tileSz);
    for (let y = 0; y < tileSz; y++) rowBias[y] = (rand() - 0.5) * 22;
    slopeGain = 1.8;
    for (let y = 0; y < tileSz; y++) {
      let streak = rowBias[y];
      for (let x = 0; x < tileSz; x++) {
        streak = streak * 0.92 + (rand() - 0.5) * 10;
        heightField[y * tileSz + x] = 0.5 + streak * 0.025;
        const i = (y * tileSz + x) * 4;
        const v = Math.max(0, Math.min(255, Math.round(128 + streak)));
        gd[i] = gd[i + 1] = gd[i + 2] = v;
        gd[i + 3] = 30;
      }
    }
  } else {
    const amp = preset.textureKind === 'matte_fine' ? 14 : 7;
    slopeGain = preset.textureKind === 'matte_fine' ? 1.4 : 0.8;
    for (let y = 0; y < tileSz; y++) {
      for (let x = 0; x < tileSz; x++) {
        const n = (rand() - 0.5) * amp;
        heightField[y * tileSz + x] = 0.5 + n * 0.015;
        const i = (y * tileSz + x) * 4;
        const v = Math.max(0, Math.min(255, Math.round(128 + n)));
        gd[i] = gd[i + 1] = gd[i + 2] = v;
        gd[i + 3] = 18;
      }
    }
  }

  // Convert floating-point heightfield directly into a smooth tangent-space normal map (zero 8-bit bump stair-stepping!)
  const mask = tileSz - 1;
  for (let y = 0; y < tileSz; y++) {
    const ym = ((y - 1) & mask) * tileSz;
    const y0 = y * tileSz;
    const yp = ((y + 1) & mask) * tileSz;
    for (let x = 0; x < tileSz; x++) {
      const xm = (x - 1) & mask;
      const xp = (x + 1) & mask;
      // 3x3 Sobel gradient for ultra-smooth isotropic pebble normals
      const dx = (
        (heightField[ym + xp] + 2 * heightField[y0 + xp] + heightField[yp + xp]) -
        (heightField[ym + xm] + 2 * heightField[y0 + xm] + heightField[yp + xm])
      ) * 0.25;
      const dy = (
        (heightField[yp + xm] + 2 * heightField[yp + x] + heightField[yp + xp]) -
        (heightField[ym + xm] + 2 * heightField[ym + x] + heightField[ym + xp])
      ) * 0.25;
      let nx = -dx * slopeGain;
      let ny =  dy * slopeGain; // +V in UV corresponds to -y in canvas coordinates
      let nz = 1.0;
      const invLen = 1.0 / Math.hypot(nx, ny, nz);
      nx *= invLen;
      ny *= invLen;
      nz *= invLen;
      const i = (y0 + x) * 4;
      nd[i]     = Math.round((nx * 0.5 + 0.5) * 255);
      nd[i + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      nd[i + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      nd[i + 3] = 255;
    }
  }

  gctx.putImageData(gImg, 0, 0);
  gnctx.putImageData(nImg, 0, 0);

  const colPat = ctx.createPattern(grainCol, 'repeat');
  if (colPat) {
    ctx.fillStyle = colPat;
    ctx.fillRect(0, 0, size, size);
  }
  const normPat = nctx.createPattern(grainNorm, 'repeat');
  if (normPat) {
    nctx.fillStyle = normPat;
    nctx.fillRect(0, 0, size, size);
  }

  // 3. Ultra-subtle 256×256 coordinate grid & optional accent perimeter (clean surface, no center logo)
  const px0 = worldToPxX(-PLATE_HALF);
  const px1 = worldToPxX(PLATE_HALF);
  const pz0 = worldToPxY(-PLATE_HALF);
  const pz1 = worldToPxY(PLATE_HALF);
  const pW = px1 - px0;
  const pH = pz1 - pz0;

  ctx.save();
  for (let i = 1; i < 16; i++) {
    const isMajor = (i % 4 === 0);
    const gx = px0 + (pW * i) / 16;
    const gz = pz0 + (pH * i) / 16;
    ctx.strokeStyle = isMajor ? preset.majorGridColor : preset.gridColor;
    ctx.lineWidth = isMajor ? 1.8 : 1.1;
    ctx.beginPath();
    ctx.moveTo(gx, pz0); ctx.lineTo(gx, pz1);
    ctx.moveTo(px0, gz); ctx.lineTo(px1, gz);
    ctx.stroke();
  }

  // Only draw printable perimeter border on plates that actually have one (e.g. SuperTack teal border)
  if (preset.borderColor) {
    ctx.strokeStyle = preset.borderColor;
    ctx.lineWidth = preset.accentBorder ? 6.0 : 2.6;
    ctx.beginPath();
    ctx.roundRect(px0, pz0, pW, pH, 16);
    ctx.stroke();
  }

  // 4. Left-edge vertical silkscreen title calibrated to the exact millimeter span of the physical plate lettering
  ctx.save();
  ctx.translate(worldToPxX(-PLATE_HALF + 7.4), worldToPxY(-PLATE_HALF + 14.0));
  ctx.rotate(Math.PI / 2);
  ctx.fillStyle = preset.inkColor;
  ctx.font = `700 ${Math.round(5.4 * pxPerMm)}px "Eurostile", "Microgramma", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  const curTextW = Math.max(1, ctx.measureText(preset.label).width);
  const refTextW = preset.refLabel ? ctx.measureText(preset.refLabel).width : curTextW;
  const spanRatio = Math.max(0.95, Math.min(1.16, refTextW / curTextW));
  ctx.scale(1.10 * spanRatio, 0.90);
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText(preset.label, 0, 0);
  ctx.restore();

  // 5. Front-right stepped lip silkscreen strip (left-to-right):
  //    [3-layer stack mark] [glue-prep icon] [ PLA/ABS/PETG    (waves|△) HOT / SURFACE ] [ ↑ □ ↑ ] [cutouts]
  const lipY0 = worldToPxY(SHEET_HALF + 1.5);
  const lipY1 = worldToPxY(SHEET_HALF + FRONT_LIP_D - 1.6);
  const lipH = Math.max(24, lipY1 - lipY0);
  const lipMidY = (lipY0 + lipY1) * 0.5;

  // 5a. Mini 3-layer stack mark
  const markX = worldToPxX(-44.0);
  const markW = 5.4 * pxPerMm;
  drawMiniLayerStackMark(ctx, markX, lipY0 + lipH * 0.06, markW, lipH * 0.88, preset.inkColor);

  // 5b. Square glue-prep icon (with diagonal slash on no-glue plates)
  const glueX = worldToPxX(-36.4);
  const glueSz = lipH * 0.94;
  drawGluePrepIcon(ctx, glueX, lipMidY - glueSz * 0.5, glueSz, preset.inkColor, preset.lipBarInk, preset.noGlue);

  // 5c. Main horizontal info bar pill
  const barX0 = worldToPxX(-27.6);
  const barX1 = worldToPxX(68.2);
  const barW = barX1 - barX0;
  ctx.fillStyle = preset.lipBarBg;
  ctx.beginPath();
  ctx.roundRect(barX0, lipY0, barW, lipH, 6);
  ctx.fill();

  // Filament list on left of bar (wide industrial uppercase matching Bambu silkscreen)
  ctx.save();
  ctx.translate(barX0 + 3.2 * pxPerMm, lipMidY + 0.5);
  ctx.scale(1.08, 0.92);
  ctx.fillStyle = preset.lipBarInk;
  ctx.font = `700 ${Math.round(3.6 * pxPerMm)}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText(preset.matsLabel, 0, 0);
  ctx.restore();

  // Stacked two-line HOT / SURFACE + heat icon on right of bar
  const hotTextX = barX1 - 21.5 * pxPerMm;
  const heatIconCx = hotTextX - 4.2 * pxPerMm;
  if (preset.heatIcon === 'waves') {
    drawHeatWavesIcon(ctx, heatIconCx, lipMidY, lipH * 0.78, preset.lipBarInk);
  } else {
    drawHotTriangleIcon(ctx, heatIconCx, lipMidY, lipH * 0.78, preset.lipBarInk);
  }

  ctx.save();
  ctx.fillStyle = preset.lipBarInk;
  const hotFontPx = Math.round(2.35 * pxPerMm);
  ctx.font = `700 ${hotFontPx}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText('HOT', hotTextX, lipMidY - lipH * 0.19);
  ctx.fillText('SURFACE', hotTextX, lipMidY + lipH * 0.21);
  ctx.restore();

  // 5d. Three alignment / insertion symbols (↑ [plate] ↑) between info bar and slanted cutouts
  const alignH = lipH * 0.86;
  drawUpArrowIcon(ctx, worldToPxX(73.4), lipMidY, alignH, preset.inkColor);
  drawMiniPlateOrientationIcon(ctx, worldToPxX(79.0), lipMidY, alignH, preset.inkColor);
  drawUpArrowIcon(ctx, worldToPxX(84.6), lipMidY, alignH, preset.inkColor);

  ctx.restore();

  const map = new THREE.CanvasTexture(colCanvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 8;
  map.wrapS = THREE.ClampToEdgeWrapping;
  map.wrapT = THREE.ClampToEdgeWrapping;
  map.needsUpdate = true;

  const normalMap = new THREE.CanvasTexture(normCanvas);
  normalMap.colorSpace = THREE.NoColorSpace;
  normalMap.anisotropy = 8;
  normalMap.wrapS = THREE.ClampToEdgeWrapping;
  normalMap.wrapT = THREE.ClampToEdgeWrapping;
  normalMap.needsUpdate = true;

  const entry = { map, normalMap };
  _texCache.set(key, entry);
  return entry;
}

export function createBambuBuildPlate(initialBedType = 'Textured PEI Plate') {
  const group = new THREE.Group();
  group.name = 'BambuBuildPlate';

  const shape = buildBambuPlateShape();

  // 1. Planar top PEI/steel surface with exact mm-to-UV mapping & crisp shadow reception.
  // Keep `transparent: true` permanently (toggling only `opacity` & `depthWrite`) so orbiting
  // underneath NEVER triggers a mid-frame WebGL PBR shader recompilation stutter!
  const topGeo = new THREE.ShapeGeometry(shape, 14);
  topGeo.rotateX(-Math.PI / 2);
  const posAttr = topGeo.attributes.position;
  const uvs = new Float32Array(posAttr.count * 2);
  for (let i = 0; i < posAttr.count; i++) {
    const wx = posAttr.getX(i);
    const wz = posAttr.getZ(i);
    uvs[i * 2] = (wx - UV_X0) / (UV_X1 - UV_X0);
    uvs[i * 2 + 1] = 1.0 - (wz - UV_Z0) / (UV_Z1 - UV_Z0);
  }
  topGeo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));

  const topMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.34,
    metalness: 0.42,
    normalScale: new THREE.Vector2(0.52, 0.52),
    envMapIntensity: 0.55,
    side: THREE.FrontSide,
    transparent: true,
    opacity: 1.0,
    depthWrite: true,
    polygonOffset: true,
    // POSITIVE polygonOffset pushes the build plate AWAY from the camera in depth so Layer 1/2 beads
    // at y >= 0 ALWAYS win depth tests even at grazing angles & 1.0x mobile drag DPR!
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  });
  const topMesh = new THREE.Mesh(topGeo, topMat);
  topMesh.position.y = PLATE_TOP_Y;
  topMesh.receiveShadow = true;
  topMesh.castShadow = false;
  topMesh.renderOrder = -1;

  // 2. Thin 0.55mm spring-steel sheet body (delicate 0.08mm micro-bevel + steel underside)
  const bodyGeo = new THREE.ExtrudeGeometry(shape, {
    depth: PLATE_THICK,
    bevelEnabled: true,
    bevelThickness: 0.08,
    bevelSize: 0.08,
    bevelSegments: 2,
    curveSegments: 14,
  });
  bodyGeo.rotateX(-Math.PI / 2);
  bodyGeo.translate(0, -PLATE_THICK, 0);
  const underMat = new THREE.MeshStandardMaterial({
    color: 0x5c523e,
    roughness: 0.62,
    metalness: 0.48,
    side: THREE.FrontSide,
    transparent: true,
    opacity: 1.0,
    depthWrite: true,
    polygonOffset: true,
    polygonOffsetFactor: 3,
    polygonOffsetUnits: 3,
  });
  const rimMat = new THREE.MeshStandardMaterial({
    color: 0xb6a174,
    roughness: 0.32,
    metalness: 0.76,
    side: THREE.FrontSide,
    transparent: true,
    opacity: 1.0,
    depthWrite: true,
    polygonOffset: true,
    polygonOffsetFactor: 3,
    polygonOffsetUnits: 3,
  });
  const bodyMesh = new THREE.Mesh(bodyGeo, [underMat, rimMat]);
  bodyMesh.position.y = PLATE_TOP_Y - 0.18;
  bodyMesh.receiveShadow = false;
  bodyMesh.castShadow = false;
  bodyMesh.renderOrder = -2;

  // 3. Feather-light ghost perimeter silhouette shown ONLY when orbiting underneath (y < 0)
  const pts2d = shape.getSpacedPoints(140);
  const ghostVerts = new Float32Array((pts2d.length + 1) * 3);
  for (let i = 0; i <= pts2d.length; i++) {
    const pt = pts2d[i % pts2d.length];
    ghostVerts[i * 3] = pt.x;
    ghostVerts[i * 3 + 1] = PLATE_TOP_Y;
    ghostVerts[i * 3 + 2] = -pt.y;
  }
  const ghostGeo = new THREE.BufferGeometry();
  ghostGeo.setAttribute('position', new THREE.BufferAttribute(ghostVerts, 3));
  const ghostMat = new THREE.LineBasicMaterial({
    color: 0xd9be82,
    transparent: true,
    opacity: 0.0,
    depthWrite: false,
  });
  const ghostOutline = new THREE.Line(ghostGeo, ghostMat);
  ghostOutline.visible = false;
  ghostOutline.renderOrder = 5;

  const innerVerts = new Float32Array([
    -PLATE_HALF, PLATE_TOP_Y, -PLATE_HALF,  PLATE_HALF, PLATE_TOP_Y, -PLATE_HALF,
     PLATE_HALF, PLATE_TOP_Y, -PLATE_HALF,  PLATE_HALF, PLATE_TOP_Y,  PLATE_HALF,
     PLATE_HALF, PLATE_TOP_Y,  PLATE_HALF, -PLATE_HALF, PLATE_TOP_Y,  PLATE_HALF,
    -PLATE_HALF, PLATE_TOP_Y,  PLATE_HALF, -PLATE_HALF, PLATE_TOP_Y, -PLATE_HALF,
  ]);
  const innerGeo = new THREE.BufferGeometry();
  innerGeo.setAttribute('position', new THREE.BufferAttribute(innerVerts, 3));
  const innerMat = new THREE.LineBasicMaterial({
    color: 0x8ea0ba,
    transparent: true,
    opacity: 0.0,
    depthWrite: false,
  });
  const innerOutline = new THREE.LineSegments(innerGeo, innerMat);
  innerOutline.visible = false;
  innerOutline.renderOrder = 5;

  group.add(bodyMesh, topMesh, ghostOutline, innerOutline);

  let currentBedType = null;
  let lastSolidOp = 1.0;

  function setBedType(bedType) {
    const key = normalizeBedType(bedType);
    if (key === currentBedType) return;
    currentBedType = key;
    const preset = PLATE_PRESETS[key];
    const tex = getPlateTextures(key);
    topMat.map = tex.map;
    topMat.normalMap = tex.normalMap;
    topMat.normalScale.set(preset.normalScale ?? 0.35, preset.normalScale ?? 0.35);
    topMat.roughness = preset.roughness;
    topMat.metalness = preset.metalness;
    topMat.envMapIntensity = preset.envMapIntensity ?? 0.35;
    topMat.needsUpdate = true;
    rimMat.color.setHex(preset.rimColor);
    underMat.color.setHex(preset.underColor);
    ghostMat.color.setHex(preset.ghostColor);
  }

  function updateForCamera(camY, backdropName = 'studio') {
    // Pure opacity + depthWrite update (zero `needsUpdate` -> zero shader recompile lag!)
    const belowT = THREE.MathUtils.smoothstep(-camY, -3, 12);
    const solidOp = 1.0 - belowT;
    const isSolid = solidOp > 0.995;
    const isHidden = solidOp < 0.01;

    topMesh.visible = !isHidden;
    bodyMesh.visible = !isHidden;

    if (!isHidden) {
      topMat.depthWrite = isSolid;
      rimMat.depthWrite = isSolid;
      underMat.depthWrite = isSolid;
      topMat.opacity = solidOp;
      rimMat.opacity = solidOp;
      underMat.opacity = solidOp;
    }

    const ghostOp = belowT * (backdropName === 'light' ? 0.42 : 0.34);
    ghostOutline.visible = ghostOp > 0.01;
    innerOutline.visible = ghostOp > 0.01;
    ghostMat.opacity = ghostOp;
    innerMat.opacity = ghostOp * 0.55;
    innerMat.color.setHex(backdropName === 'light' ? 0x4a5568 : 0x8ea0ba);

    lastSolidOp = solidOp;
    return { belowT, solidOp };
  }

  function setEnvMap(envMap) {
    topMat.envMap = envMap || null;
    rimMat.envMap = envMap || null;
    topMat.needsUpdate = true;
    rimMat.needsUpdate = true;
  }

  function setBackdrop(backdropName) {
    innerMat.color.setHex(backdropName === 'light' ? 0x4a5568 : 0x8ea0ba);
  }

  function dispose() {
    topGeo.dispose();
    bodyGeo.dispose();
    ghostGeo.dispose();
    innerGeo.dispose();
    topMat.dispose();
    underMat.dispose();
    rimMat.dispose();
    ghostMat.dispose();
    innerMat.dispose();
  }

  setBedType(initialBedType);

  return {
    group,
    topMesh,
    setBedType,
    getBedType: () => currentBedType,
    getSolidOpacity: () => lastSolidOp,
    updateForCamera,
    setEnvMap,
    setBackdrop,
    dispose,
  };
}
