// Realistic procedural 3D Bambu Lab 256×256 spring-steel build plates (Textured PEI, Smooth PEI,
// Cool Plate SuperTack, Engineering Plate) matching the real Bambu X1/P1 plate silhouette:
// - Thin 0.55mm flexible spring-steel sheet
// - Centered rear nozzle-wiper tab with horizontal cutout slot
// - Iconic front-right stepped silkscreen lip (HOT SURFACE, material bar, alignment notch)
// - Vertical left plate title + centered Bambu 4-pane window logo
// - Zero-lag underside dissolve (permanent transparent shader state -> zero WebGL recompile stutter)
import * as THREE from 'three';

const PLATE_HALF = 128.0;       // 256x256 printable area -> [-128, +128]
const SHEET_HALF = 129.0;       // real Bambu sheet outer edge (~258x258mm)
const CORNER_R = 4.5;
const FRONT_LIP_D = 9.5;        // wide front-right silkscreen lip extension (+Z)
const BACK_TAB_D = 8.0;         // rear nozzle-wiper tab extension (-Z)
const PLATE_TOP_Y = -0.10;      // cleanly below y=0 so first-layer beads & bottom chamfers never Z-fight
const PLATE_THICK = 0.55;       // authentic thin flexible spring-steel sheet

// Texture UV bounding box covering the entire plate including front lip & rear wiper tab
const UV_X0 = -SHEET_HALF - 1.0;
const UV_X1 = SHEET_HALF + 1.0;
const UV_Z0 = -(SHEET_HALF + BACK_TAB_D + 1.0);
const UV_Z1 = SHEET_HALF + FRONT_LIP_D + 1.0;

const PLATE_PRESETS = {
  'Textured PEI Plate': {
    label: 'Bambu Textured PEI Plate',
    matsLabel: 'PLA / ABS / PETG / TPU',
    baseColor: '#c7aa6c',       // authentic champagne-gold PEI (not amber/orange)
    edgeTint: '#b99c5e',
    rimColor: 0xb6a174,
    underColor: 0x5c523e,
    roughness: 0.48,
    metalness: 0.36,
    bumpScale: 0.32,
    textureKind: 'pei_pebble',
    gridColor: 'rgba(255, 250, 236, 0.08)',
    majorGridColor: 'rgba(255, 250, 236, 0.15)',
    borderColor: 'rgba(252, 248, 238, 0.34)',
    logoColor: 'rgba(252, 248, 238, 0.56)',
    inkColor: 'rgba(252, 248, 238, 0.88)',
    inkSubtle: 'rgba(252, 248, 238, 0.62)',
    lipBarBg: 'rgba(252, 248, 238, 0.44)',
    lipBarInk: 'rgba(132, 108, 60, 0.92)',
    accentBorder: null,
    ghostColor: 0xd9be82,
  },
  'High Temp Plate': {
    label: 'Bambu Smooth PEI Plate',
    matsLabel: 'PLA / PETG / ABS / ASA',
    baseColor: '#2a2e36',
    edgeTint: '#21252c',
    rimColor: 0x868e9b,
    underColor: 0x242830,
    roughness: 0.32,
    metalness: 0.18,
    bumpScale: 0.06,
    textureKind: 'smooth_satin',
    gridColor: 'rgba(224, 232, 244, 0.08)',
    majorGridColor: 'rgba(224, 232, 244, 0.16)',
    borderColor: 'rgba(224, 232, 244, 0.42)',
    logoColor: 'rgba(228, 234, 244, 0.32)',
    inkColor: 'rgba(232, 238, 246, 0.84)',
    inkSubtle: 'rgba(206, 214, 228, 0.54)',
    lipBarBg: 'rgba(228, 234, 244, 0.22)',
    lipBarInk: 'rgba(234, 238, 246, 0.88)',
    accentBorder: null,
    ghostColor: 0x8ea0ba,
  },
  'Supertack Plate': {
    label: 'Bambu Cool Plate SuperTack',
    matsLabel: 'PLA / PETG',
    baseColor: '#2b3440',
    edgeTint: '#232b36',
    rimColor: 0x768291,
    underColor: 0x202731,
    roughness: 0.78,
    metalness: 0.08,
    bumpScale: 0.12,
    textureKind: 'matte_fine',
    gridColor: 'rgba(176, 214, 232, 0.065)',
    majorGridColor: 'rgba(176, 214, 232, 0.13)',
    borderColor: 'rgba(56, 188, 210, 0.86)',
    logoColor: 'rgba(140, 212, 228, 0.30)',
    inkColor: 'rgba(218, 238, 246, 0.86)',
    inkSubtle: 'rgba(124, 206, 222, 0.65)',
    lipBarBg: 'rgba(56, 188, 210, 0.24)',
    lipBarInk: 'rgba(222, 244, 250, 0.90)',
    accentBorder: '#38bcd2',
    ghostColor: 0x45c0d4,
  },
  'Engineering Plate': {
    label: 'Bambu Engineering Plate',
    matsLabel: 'ABS / ASA / PA / PC / PETG',
    baseColor: '#666d76',
    edgeTint: '#555c65',
    rimColor: 0x969da8,
    underColor: 0x3b4048,
    roughness: 0.40,
    metalness: 0.48,
    bumpScale: 0.20,
    textureKind: 'brushed_steel',
    gridColor: 'rgba(236, 240, 248, 0.09)',
    majorGridColor: 'rgba(236, 240, 248, 0.18)',
    borderColor: 'rgba(236, 240, 248, 0.48)',
    logoColor: 'rgba(240, 244, 250, 0.38)',
    inkColor: 'rgba(242, 245, 250, 0.88)',
    inkSubtle: 'rgba(222, 228, 238, 0.58)',
    lipBarBg: 'rgba(240, 244, 250, 0.26)',
    lipBarInk: 'rgba(246, 248, 252, 0.92)',
    accentBorder: null,
    ghostColor: 0x9aa4b2,
  },
};

const _texCache = new Map(); // bedType -> { map, bumpMap }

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

function drawBambuWindowLogo(ctx, cx, cy, w, h, strokeStyle, lineWidth) {
  // Authentic Bambu Lab 4-pane window outline: left & right columns with opposite diagonal cuts
  const gap = w * 0.085;
  const colW = (w - gap) * 0.5;
  const xL = cx - w * 0.5;
  const xR = xL + colW + gap;
  const yTop = cy - h * 0.5;
  const yBot = cy + h * 0.5;
  const cutDrop = h * 0.095;

  // Left column splits slightly below center (sloping up-right); right column splits slightly above center (sloping down-right)
  const lSplitL = cy + h * 0.14;
  const lSplitR = lSplitL - cutDrop;
  const rSplitL = cy - h * 0.14;
  const rSplitR = rSplitL + cutDrop;
  const slashGap = gap * 1.15;

  ctx.save();
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.lineJoin = 'miter';

  // Top-left pane
  ctx.beginPath();
  ctx.moveTo(xL, yTop);
  ctx.lineTo(xL + colW, yTop);
  ctx.lineTo(xL + colW, lSplitR - slashGap * 0.5);
  ctx.lineTo(xL, lSplitL - slashGap * 0.5);
  ctx.closePath();
  ctx.stroke();

  // Bottom-left pane
  ctx.beginPath();
  ctx.moveTo(xL, lSplitL + slashGap * 0.5);
  ctx.lineTo(xL + colW, lSplitR + slashGap * 0.5);
  ctx.lineTo(xL + colW, yBot);
  ctx.lineTo(xL, yBot);
  ctx.closePath();
  ctx.stroke();

  // Top-right pane
  ctx.beginPath();
  ctx.moveTo(xR, yTop);
  ctx.lineTo(xR + colW, yTop);
  ctx.lineTo(xR + colW, rSplitR - slashGap * 0.5);
  ctx.lineTo(xR, rSplitL - slashGap * 0.5);
  ctx.closePath();
  ctx.stroke();

  // Bottom-right pane
  ctx.beginPath();
  ctx.moveTo(xR, rSplitL + slashGap * 0.5);
  ctx.lineTo(xR + colW, rSplitR + slashGap * 0.5);
  ctx.lineTo(xR + colW, yBot);
  ctx.lineTo(xR, yBot);
  ctx.closePath();
  ctx.stroke();

  ctx.restore();
}

function getPlateTextures(bedType) {
  const key = normalizeBedType(bedType);
  const cached = _texCache.get(key);
  if (cached) return cached;

  const preset = PLATE_PRESETS[key];
  const size = 1024;
  const colCanvas = document.createElement('canvas');
  colCanvas.width = size;
  colCanvas.height = size;
  const ctx = colCanvas.getContext('2d');

  const bumpCanvas = document.createElement('canvas');
  bumpCanvas.width = size;
  bumpCanvas.height = size;
  const bctx = bumpCanvas.getContext('2d');

  const worldToPxX = (wx) => ((wx - UV_X0) / (UV_X1 - UV_X0)) * size;
  const worldToPxY = (wz) => ((wz - UV_Z0) / (UV_Z1 - UV_Z0)) * size;

  // 1. Base coat with gentle studio gradient
  const grad = ctx.createRadialGradient(
    size * 0.46, size * 0.42, size * 0.05,
    size * 0.50, size * 0.50, size * 0.76
  );
  grad.addColorStop(0, preset.baseColor);
  grad.addColorStop(1, preset.edgeTint);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  bctx.fillStyle = '#808080';
  bctx.fillRect(0, 0, size, size);

  // 2. High-frequency physical micro-texture (512x512 tile repeated 2x2 for zero visible tiling!)
  const tileSz = 512;
  const grainCol = document.createElement('canvas');
  grainCol.width = tileSz;
  grainCol.height = tileSz;
  const gctx = grainCol.getContext('2d');
  const grainBump = document.createElement('canvas');
  grainBump.width = tileSz;
  grainBump.height = tileSz;
  const gbctx = grainBump.getContext('2d');

  const gImg = gctx.createImageData(tileSz, tileSz);
  const bImg = gbctx.createImageData(tileSz, tileSz);
  const gd = gImg.data;
  const bd = bImg.data;
  const rand = mulberry32(key === 'Textured PEI Plate' ? 2026 : (key === 'Engineering Plate' ? 4242 : 9001));

  if (preset.textureKind === 'pei_pebble') {
    // Authentic fine champagne-gold sandy PEI powder coat with crisp micro-glint highlights & dark pores
    for (let i = 0; i < tileSz * tileSz * 4; i += 4) {
      const n1 = rand();
      const n2 = rand();
      const pore = n1 < 0.08 ? -42 : 0;
      const glint = n1 > 0.94 ? 46 : 0;
      const delta = Math.round((n1 - 0.5) * 44 + (n2 - 0.5) * 20) + pore + glint;
      // Neutral-warm champagne gold noise (keeps G high relative to R so it reads GOLD, never orange!)
      gd[i]     = Math.max(0, Math.min(255, 198 + delta));
      gd[i + 1] = Math.max(0, Math.min(255, 174 + Math.round(delta * 0.94)));
      gd[i + 2] = Math.max(0, Math.min(255, 118 + Math.round(delta * 0.78)));
      gd[i + 3] = 86;

      const bv = Math.max(0, Math.min(255, Math.round(128 + (n1 - 0.5) * 185 + (n2 - 0.5) * 65 + pore * 0.8 + glint * 0.8)));
      bd[i] = bd[i + 1] = bd[i + 2] = bv;
      bd[i + 3] = 255;
    }
  } else if (preset.textureKind === 'brushed_steel') {
    const rowBias = new Float32Array(tileSz);
    for (let y = 0; y < tileSz; y++) rowBias[y] = (rand() - 0.5) * 22;
    for (let y = 0; y < tileSz; y++) {
      let streak = rowBias[y];
      for (let x = 0; x < tileSz; x++) {
        streak = streak * 0.92 + (rand() - 0.5) * 10;
        const i = (y * tileSz + x) * 4;
        const v = Math.max(0, Math.min(255, Math.round(128 + streak)));
        gd[i] = gd[i + 1] = gd[i + 2] = v;
        gd[i + 3] = 34;
        const bv = Math.max(0, Math.min(255, Math.round(128 + streak * 3.0)));
        bd[i] = bd[i + 1] = bd[i + 2] = bv;
        bd[i + 3] = 255;
      }
    }
  } else {
    const amp = preset.textureKind === 'matte_fine' ? 16 : 9;
    for (let i = 0; i < tileSz * tileSz * 4; i += 4) {
      const n = (rand() - 0.5) * amp;
      const v = Math.max(0, Math.min(255, Math.round(128 + n)));
      gd[i] = gd[i + 1] = gd[i + 2] = v;
      gd[i + 3] = 22;
      const bv = Math.max(0, Math.min(255, Math.round(128 + n * 3.2)));
      bd[i] = bd[i + 1] = bd[i + 2] = bv;
      bd[i + 3] = 255;
    }
  }
  gctx.putImageData(gImg, 0, 0);
  gbctx.putImageData(bImg, 0, 0);

  const colPat = ctx.createPattern(grainCol, 'repeat');
  if (colPat) {
    ctx.fillStyle = colPat;
    ctx.fillRect(0, 0, size, size);
  }
  const bumpPat = bctx.createPattern(grainBump, 'repeat');
  if (bumpPat) {
    bctx.fillStyle = bumpPat;
    bctx.fillRect(0, 0, size, size);
  }

  // 3. Printable 256×256 subtle coordinate grid & perimeter border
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
    ctx.lineWidth = isMajor ? 1.2 : 0.8;
    ctx.beginPath();
    ctx.moveTo(gx, pz0); ctx.lineTo(gx, pz1);
    ctx.moveTo(px0, gz); ctx.lineTo(px1, gz);
    ctx.stroke();
  }

  // Crisp 256×256 printable perimeter (bold teal on SuperTack, delicate hairline on PEI/Smooth/Eng)
  ctx.strokeStyle = preset.borderColor;
  ctx.lineWidth = preset.accentBorder ? 3.2 : 1.5;
  ctx.beginPath();
  ctx.roundRect(px0, pz0, pW, pH, 8);
  ctx.stroke();

  // 4. Centered authentic Bambu Lab 4-pane window logo
  drawBambuWindowLogo(ctx, worldToPxX(0), worldToPxY(0), pW * 0.255, pH * 0.345, preset.logoColor, 2.6);

  // 5. Left-edge vertical silkscreen title (matches real Bambu plates: upper-left, reading top-to-bottom)
  ctx.save();
  ctx.translate(worldToPxX(-PLATE_HALF + 8.0), worldToPxY(-PLATE_HALF + 16.0));
  ctx.rotate(Math.PI / 2);
  ctx.fillStyle = preset.inkColor;
  ctx.font = '700 20px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText(preset.label, 0, 0);
  ctx.restore();

  // 6. Front-right stepped lip authentic Bambu silkscreen strip (materials + HOT SURFACE + alignment bar)
  const lipY0 = worldToPxY(SHEET_HALF + 1.4);
  const lipY1 = worldToPxY(SHEET_HALF + FRONT_LIP_D - 1.6);
  const lipH = Math.max(12, lipY1 - lipY0);
  const lipMidY = (lipY0 + lipY1) * 0.5;
  const barX0 = worldToPxX(-41.0);
  const barX1 = worldToPxX(68.0);

  // Main info bar pill
  ctx.fillStyle = preset.lipBarBg;
  ctx.beginPath();
  ctx.roundRect(barX0, lipY0, barX1 - barX0, lipH, 4);
  ctx.fill();

  // Mini Bambu icon + filament list on left of info bar
  ctx.fillStyle = preset.lipBarInk;
  ctx.font = '700 13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText(preset.matsLabel, barX0 + 14, lipMidY + 0.5);

  // HOT SURFACE warning text on right of info bar
  ctx.textAlign = 'right';
  ctx.font = '700 11.5px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText('HOT SURFACE', barX1 - 12, lipMidY + 0.5);

  ctx.restore();

  const map = new THREE.CanvasTexture(colCanvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 8;
  map.wrapS = THREE.ClampToEdgeWrapping;
  map.wrapT = THREE.ClampToEdgeWrapping;
  map.needsUpdate = true;

  const bumpMap = new THREE.CanvasTexture(bumpCanvas);
  bumpMap.anisotropy = 4;
  bumpMap.wrapS = THREE.ClampToEdgeWrapping;
  bumpMap.wrapT = THREE.ClampToEdgeWrapping;
  bumpMap.needsUpdate = true;

  const entry = { map, bumpMap };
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
    roughness: 0.48,
    metalness: 0.36,
    bumpScale: 0.32,
    side: THREE.FrontSide,
    transparent: true,
    opacity: 1.0,
    depthWrite: true,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  const topMesh = new THREE.Mesh(topGeo, topMat);
  topMesh.position.y = PLATE_TOP_Y;
  topMesh.receiveShadow = true;
  topMesh.castShadow = false;
  topMesh.renderOrder = 2;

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
  });
  const rimMat = new THREE.MeshStandardMaterial({
    color: 0xb6a174,
    roughness: 0.32,
    metalness: 0.76,
    side: THREE.FrontSide,
    transparent: true,
    opacity: 1.0,
    depthWrite: true,
  });
  const bodyMesh = new THREE.Mesh(bodyGeo, [underMat, rimMat]);
  bodyMesh.position.y = PLATE_TOP_Y - 0.16;
  bodyMesh.receiveShadow = false;
  bodyMesh.castShadow = false;
  bodyMesh.renderOrder = 1;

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
    topMat.bumpMap = tex.bumpMap;
    topMat.bumpScale = preset.bumpScale;
    topMat.roughness = preset.roughness;
    topMat.metalness = preset.metalness;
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
    setBackdrop,
    dispose,
  };
}
