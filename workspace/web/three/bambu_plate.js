// Realistic procedural 3D Bambu Lab 256×256 spring-steel build plates (Textured PEI, Smooth PEI,
// Cool Plate SuperTack, Engineering Plate) with authentic pull tab, rear nozzle-wiper tab,
// silkscreen graphics, PBR micro-grain/brushed bump maps, and smooth dissolve when orbiting underneath.
import * as THREE from 'three';

const PLATE_HALF = 128;         // 256x256 printable area -> [-128, +128]
const SHEET_HALF = 130.5;       // spring steel sheet extends 2.5mm past printable area
const CORNER_R = 6.0;
const FRONT_TAB_D = 12.5;       // front grip pull tab (+Z)
const BACK_TAB_D = 8.5;         // rear nozzle-wiper tab (-Z)
const PLATE_TOP_Y = -0.14;      // slightly below y=0 so bottom chamfers / first-layer beads never Z-fight
const PLATE_THICK = 1.65;

// Texture UV bounding box covering the entire plate including front & back tabs
const UV_X0 = -SHEET_HALF - 1.0;
const UV_X1 = SHEET_HALF + 1.0;
const UV_Z0 = -(SHEET_HALF + BACK_TAB_D + 1.0);
const UV_Z1 = SHEET_HALF + FRONT_TAB_D + 1.0;

const PLATE_PRESETS = {
  'Textured PEI Plate': {
    label: 'Bambu Textured PEI Plate',
    shortTag: 'PEI',
    baseColor: '#a68243',
    edgeTint: '#8e6c32',
    rimColor: 0x9b8967,
    underColor: 0x3b352c,
    roughness: 0.58,
    metalness: 0.30,
    bumpScale: 0.42,
    textureKind: 'pei_pebble',
    gridColor: 'rgba(34, 24, 9, 0.22)',
    majorGridColor: 'rgba(34, 24, 9, 0.36)',
    borderColor: 'rgba(38, 26, 8, 0.72)',
    inkColor: 'rgba(34, 23, 8, 0.78)',
    inkSubtle: 'rgba(34, 23, 8, 0.46)',
    accentBorder: null,
    ghostColor: 0xd4ad63,
  },
  'High Temp Plate': {
    label: 'Bambu Smooth PEI Plate',
    shortTag: 'SMOOTH',
    baseColor: '#2a2e36',
    edgeTint: '#20242b',
    rimColor: 0x7a818d,
    underColor: 0x22262d,
    roughness: 0.34,
    metalness: 0.16,
    bumpScale: 0.08,
    textureKind: 'smooth_satin',
    gridColor: 'rgba(218, 226, 240, 0.09)',
    majorGridColor: 'rgba(218, 226, 240, 0.18)',
    borderColor: 'rgba(218, 226, 240, 0.48)',
    inkColor: 'rgba(226, 232, 242, 0.74)',
    inkSubtle: 'rgba(200, 210, 225, 0.42)',
    accentBorder: null,
    ghostColor: 0x8ea0ba,
  },
  'Supertack Plate': {
    label: 'Bambu Cool Plate SuperTack',
    shortTag: 'TACK',
    baseColor: '#2a333f',
    edgeTint: '#222a34',
    rimColor: 0x6e7885,
    underColor: 0x1e252e,
    roughness: 0.78,
    metalness: 0.08,
    bumpScale: 0.14,
    textureKind: 'matte_fine',
    gridColor: 'rgba(180, 210, 228, 0.075)',
    majorGridColor: 'rgba(180, 210, 228, 0.15)',
    borderColor: 'rgba(56, 186, 206, 0.88)',
    inkColor: 'rgba(210, 234, 242, 0.78)',
    inkSubtle: 'rgba(120, 202, 218, 0.55)',
    accentBorder: '#38bace',
    ghostColor: 0x45c0d4,
  },
  'Engineering Plate': {
    label: 'Bambu Engineering Plate',
    shortTag: 'ENG',
    baseColor: '#5d636c',
    edgeTint: '#4b515a',
    rimColor: 0x8b929d,
    underColor: 0x353940,
    roughness: 0.42,
    metalness: 0.48,
    bumpScale: 0.24,
    textureKind: 'brushed_steel',
    gridColor: 'rgba(232, 238, 246, 0.11)',
    majorGridColor: 'rgba(232, 238, 246, 0.22)',
    borderColor: 'rgba(232, 238, 246, 0.56)',
    inkColor: 'rgba(236, 240, 246, 0.82)',
    inkSubtle: 'rgba(218, 226, 236, 0.48)',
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

// Build 2D outline of the authentic Bambu Lab P1S/X1C spring-steel plate in (x, y)
// where shape x = Three.X and shape y = -Three.Z (so after rotateX(-PI/2), y=-130 maps to +Z front door!)
function buildBambuPlateShape() {
  const s = new THREE.Shape();
  const h = SHEET_HALF;
  const r = CORNER_R;
  const ftHalf = 35.0;        // front pull tab half-width at base
  const ftTipHalf = 27.5;     // front pull tab half-width at tip
  const ftY = -(h + FRONT_TAB_D);
  const btHalf = 23.0;        // back wiper tab half-width at base
  const btTipHalf = 18.0;     // back wiper tab half-width at tip
  const btY = h + BACK_TAB_D;

  // Start at front-left after corner arc, go counter-clockwise around the plate
  s.moveTo(-h + r, -h);

  // Front edge (-y => +Z front door) with centered trapezoid grip tab
  s.lineTo(-ftHalf, -h);
  s.quadraticCurveTo(-ftHalf + 2.5, -h, -ftTipHalf - 2.0, ftY + 2.2);
  s.quadraticCurveTo(-ftTipHalf, ftY, -ftTipHalf + 3.0, ftY);
  s.lineTo(ftTipHalf - 3.0, ftY);
  s.quadraticCurveTo(ftTipHalf, ftY, ftTipHalf + 2.0, ftY + 2.2);
  s.quadraticCurveTo(ftHalf - 2.5, -h, ftHalf, -h);
  s.lineTo(h - r, -h);

  // Front-right rounded corner
  s.quadraticCurveTo(h, -h, h, -h + r);

  // Right edge
  s.lineTo(h, h - r);

  // Back-right rounded corner
  s.quadraticCurveTo(h, h, h - r, h);

  // Back edge (+y => -Z back of printer) with small alignment notches + center nozzle wiper tab
  s.lineTo(btHalf, h);
  s.quadraticCurveTo(btHalf - 2.0, h, btTipHalf + 1.5, btY - 1.8);
  s.quadraticCurveTo(btTipHalf, btY, btTipHalf - 2.5, btY);
  s.lineTo(-btTipHalf + 2.5, btY);
  s.quadraticCurveTo(-btTipHalf, btY, -btTipHalf - 1.5, btY - 1.8);
  s.quadraticCurveTo(-btHalf + 2.0, h, -btHalf, h);
  s.lineTo(-h + r, h);

  // Back-left rounded corner
  s.quadraticCurveTo(-h, h, -h, h - r);

  // Left edge + front-left rounded corner
  s.lineTo(-h, -h + r);
  s.quadraticCurveTo(-h, -h, -h + r, -h);
  return s;
}

// Fast deterministic PRNG so every plate texture renders cleanly with zero Math.random jitter
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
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

  // 1. Base coat with subtle studio radial sheen
  const grad = ctx.createRadialGradient(
    size * 0.44, size * 0.40, size * 0.06,
    size * 0.50, size * 0.50, size * 0.72
  );
  grad.addColorStop(0, preset.baseColor);
  grad.addColorStop(1, preset.edgeTint);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  bctx.fillStyle = '#808080';
  bctx.fillRect(0, 0, size, size);

  // 2. Procedural physical surface micro-texture (PEI powder grain / brushed steel / fine satin)
  const tileSz = 256;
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
  const rand = mulberry32(key === 'Textured PEI Plate' ? 1337 : (key === 'Engineering Plate' ? 4242 : 9001));

  if (preset.textureKind === 'pei_pebble') {
    // Authentic Bambu Gold Textured PEI powder-coat micro-pebble + subtle golden sparkle flecks
    for (let y = 0; y < tileSz; y++) {
      for (let x = 0; x < tileSz; x++) {
        const i = (y * tileSz + x) * 4;
        const n1 = rand();
        const n2 = rand();
        const spark = n1 > 0.965 ? 34 : 0;
        const delta = Math.round((n1 - 0.5) * 32 + (n2 - 0.5) * 18) + spark;
        // Tint color noise gently warm gold
        gd[i]     = Math.max(0, Math.min(255, 134 + delta));
        gd[i + 1] = Math.max(0, Math.min(255, 128 + Math.round(delta * 0.88)));
        gd[i + 2] = Math.max(0, Math.min(255, 118 + Math.round(delta * 0.62)));
        gd[i + 3] = 44;

        const bv = Math.max(0, Math.min(255, Math.round(128 + (n1 - 0.5) * 150 + (n2 - 0.5) * 60)));
        bd[i] = bd[i + 1] = bd[i + 2] = bv;
        bd[i + 3] = 255;
      }
    }
  } else if (preset.textureKind === 'brushed_steel') {
    // Horizontal brushed spring-steel streaks for Engineering Plate
    const rowBias = new Float32Array(tileSz);
    for (let y = 0; y < tileSz; y++) rowBias[y] = (rand() - 0.5) * 26;
    for (let y = 0; y < tileSz; y++) {
      let streak = rowBias[y];
      for (let x = 0; x < tileSz; x++) {
        streak = streak * 0.90 + (rand() - 0.5) * 12;
        const i = (y * tileSz + x) * 4;
        const v = Math.max(0, Math.min(255, Math.round(128 + streak)));
        gd[i] = gd[i + 1] = gd[i + 2] = v;
        gd[i + 3] = 36;
        const bv = Math.max(0, Math.min(255, Math.round(128 + streak * 3.0)));
        bd[i] = bd[i + 1] = bd[i + 2] = bv;
        bd[i + 3] = 255;
      }
    }
  } else {
    // Fine matte / satin PEI coating
    const amp = preset.textureKind === 'matte_fine' ? 18 : 10;
    for (let i = 0; i < tileSz * tileSz * 4; i += 4) {
      const n = (rand() - 0.5) * amp;
      const v = Math.max(0, Math.min(255, Math.round(128 + n)));
      gd[i] = gd[i + 1] = gd[i + 2] = v;
      gd[i + 3] = 24;
      const bv = Math.max(0, Math.min(255, Math.round(128 + n * 3.5)));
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

  // 3. Printable 256×256 coordinate grid + perimeter border + tick marks
  const px0 = worldToPxX(-PLATE_HALF);
  const px1 = worldToPxX(PLATE_HALF);
  const pz0 = worldToPxY(-PLATE_HALF);
  const pz1 = worldToPxY(PLATE_HALF);
  const pW = px1 - px0;
  const pH = pz1 - pz0;

  // Subtle 16mm coordinate grid (16 divisions across 256mm, matching BamStudio's 16mm scale)
  ctx.save();
  for (let i = 1; i < 16; i++) {
    const isMajor = (i % 4 === 0);
    const gx = px0 + (pW * i) / 16;
    const gz = pz0 + (pH * i) / 16;
    ctx.strokeStyle = isMajor ? preset.majorGridColor : preset.gridColor;
    ctx.lineWidth = isMajor ? 1.4 : 0.9;
    ctx.beginPath();
    ctx.moveTo(gx, pz0);
    ctx.lineTo(gx, pz1);
    ctx.moveTo(px0, gz);
    ctx.lineTo(px1, gz);
    ctx.stroke();
  }

  // Crisp 256×256 printable area border (rounded slightly like real Bambu silkscreen)
  const rad = 10;
  ctx.strokeStyle = preset.borderColor;
  ctx.lineWidth = preset.accentBorder ? 3.2 : 2.0;
  ctx.beginPath();
  ctx.roundRect(px0, pz0, pW, pH, rad);
  ctx.stroke();

  // Precision millimeter ruler ticks around the perimeter (every 10mm minor, every 50mm major)
  ctx.strokeStyle = preset.inkSubtle;
  ctx.lineWidth = 1.2;
  for (let mm = 10; mm < 256; mm += 10) {
    const maj = (mm % 50 === 0);
    const tick = maj ? 8.5 : 4.2;
    const tx = worldToPxX(-PLATE_HALF + mm);
    const tz = worldToPxY(-PLATE_HALF + mm);
    ctx.beginPath();
    // Top & bottom edges
    ctx.moveTo(tx, pz0); ctx.lineTo(tx, pz0 + tick);
    ctx.moveTo(tx, pz1); ctx.lineTo(tx, pz1 - tick);
    // Left & right edges
    ctx.moveTo(px0, tz); ctx.lineTo(px0 + tick, tz);
    ctx.moveTo(px1, tz); ctx.lineTo(px1 - tick, tz);
    ctx.stroke();
  }

  // Center crosshair fiducial (very subtle)
  const midX = worldToPxX(0);
  const midZ = worldToPxY(0);
  ctx.strokeStyle = preset.inkSubtle;
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(midX - 10, midZ); ctx.lineTo(midX + 10, midZ);
  ctx.moveTo(midX, midZ - 10); ctx.lineTo(midX, midZ + 10);
  ctx.stroke();

  // 4. Authentic Bambu Lab front-edge silkscreen typography & plate ID marker
  ctx.fillStyle = preset.inkColor;
  ctx.font = '600 18px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.textBaseline = 'bottom';
  ctx.textAlign = 'left';
  ctx.fillText(preset.label, px0 + 82, pz1 - 12);

  // Subtle dimension tag on front-right inside perimeter
  ctx.fillStyle = preset.inkSubtle;
  ctx.font = '600 13px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'right';
  ctx.fillText('256 × 256 mm', px1 - 46, pz1 - 14);

  // Tiny Bambu-style 5x5 ArUco calibration fiducial near front-right corner
  const arX = px1 - 36;
  const arY = pz1 - 36;
  const cell = 4.4;
  ctx.fillStyle = preset.inkColor;
  ctx.fillRect(arX, arY, cell * 5, cell * 5);
  ctx.fillStyle = preset.baseColor;
  const bits = key === 'Textured PEI Plate'
    ? [1, 0, 1, 0, 1, 1, 1, 0, 1]
    : (key === 'Supertack Plate'
      ? [0, 1, 1, 1, 0, 1, 0, 1, 0]
      : [1, 1, 0, 0, 1, 0, 1, 0, 1]);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      if (bits[r * 3 + c]) {
        ctx.fillRect(arX + (c + 1) * cell, arY + (r + 1) * cell, cell, cell);
      }
    }
  }

  // Front pull-tab brushed grip accent
  const tabY0 = worldToPxY(SHEET_HALF + 2.0);
  const tabY1 = worldToPxY(SHEET_HALF + FRONT_TAB_D - 2.0);
  const tabX0 = worldToPxX(-22);
  const tabX1 = worldToPxX(22);
  ctx.fillStyle = preset.accentBorder ? 'rgba(56, 186, 206, 0.22)' : 'rgba(255, 255, 255, 0.08)';
  ctx.beginPath();
  ctx.roundRect(tabX0, tabY0, tabX1 - tabX0, tabY1 - tabY0, 6);
  ctx.fill();
  ctx.fillStyle = preset.inkSubtle;
  ctx.font = '700 11px -apple-system, BlinkMacSystemFont, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('FRONT', (tabX0 + tabX1) * 0.5, (tabY0 + tabY1) * 0.5);

  // Rear nozzle-wiper pad marking on back tab (-Z)
  const wX0 = worldToPxX(-14);
  const wX1 = worldToPxX(14);
  const wY0 = worldToPxY(-(SHEET_HALF + BACK_TAB_D - 1.5));
  const wY1 = worldToPxY(-(SHEET_HALF + 1.2));
  ctx.fillStyle = 'rgba(18, 22, 28, 0.42)';
  ctx.beginPath();
  ctx.roundRect(wX0, wY0, wX1 - wX0, wY1 - wY0, 4);
  ctx.fill();
  ctx.strokeStyle = preset.inkSubtle;
  ctx.lineWidth = 1.1;
  ctx.stroke();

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

  // 1. Planar top PEI/steel surface with exact mm-to-UV mapping & crisp shadow reception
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
    roughness: 0.58,
    metalness: 0.30,
    bumpScale: 0.42,
    side: THREE.FrontSide,
    transparent: false,
    opacity: 1.0,
  });
  const topMesh = new THREE.Mesh(topGeo, topMat);
  topMesh.position.y = PLATE_TOP_Y;
  topMesh.receiveShadow = true;
  topMesh.castShadow = false;
  topMesh.renderOrder = 2;

  // 2. Chamfered spring-steel plate body (side bevel + underside backing)
  // Uses the exact same rotateX(-PI/2) orientation as topGeo so front & rear tabs match 1:1.
  const bodyGeo = new THREE.ExtrudeGeometry(shape, {
    depth: PLATE_THICK,
    bevelEnabled: true,
    bevelThickness: 0.22,
    bevelSize: 0.22,
    bevelSegments: 2,
    curveSegments: 14,
  });
  bodyGeo.rotateX(-Math.PI / 2);
  bodyGeo.translate(0, -PLATE_THICK, 0);
  const underMat = new THREE.MeshStandardMaterial({
    color: 0x3b352c,
    roughness: 0.65,
    metalness: 0.45,
    side: THREE.FrontSide,
    transparent: false,
    opacity: 1.0,
  });
  const rimMat = new THREE.MeshStandardMaterial({
    color: 0x9b8967,
    roughness: 0.34,
    metalness: 0.74,
    side: THREE.FrontSide,
    transparent: false,
    opacity: 1.0,
  });
  const bodyMesh = new THREE.Mesh(bodyGeo, [underMat, rimMat]);
  bodyMesh.position.y = PLATE_TOP_Y - 0.26;
  bodyMesh.receiveShadow = false;
  bodyMesh.castShadow = false;
  bodyMesh.renderOrder = 1;

  // 3. Feather-light ghost perimeter silhouette shown ONLY when orbiting underneath (y < 0)
  // so you can inspect the entire bottom of your print unobstructed while keeping orientation!
  const pts2d = shape.getSpacedPoints(120);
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
    color: 0xd4ad63,
    transparent: true,
    opacity: 0.0,
    depthWrite: false,
  });
  const ghostOutline = new THREE.Line(ghostGeo, ghostMat);
  ghostOutline.visible = false;
  ghostOutline.renderOrder = 5;

  // Subtle printable-area inner ghost box when viewed from underneath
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
    // Above y >= +3mm: 100% solid realistic Bambu build plate.
    // As camera orbits below horizon (+3mm down to -12mm): smoothly dissolve plate to 0 opacity
    // and reveal feather-light ghost perimeter + front tab so underside inspection is 100% unobstructed!
    const belowT = THREE.MathUtils.smoothstep(-camY, -3, 12);
    const solidOp = 1.0 - belowT;
    const isSolid = solidOp > 0.995;
    const isHidden = solidOp < 0.01;

    topMesh.visible = !isHidden;
    bodyMesh.visible = !isHidden;

    if (!isHidden) {
      const needTrans = !isSolid;
      if (topMat.transparent !== needTrans) {
        topMat.transparent = needTrans;
        topMat.depthWrite = isSolid;
        topMat.needsUpdate = true;
      }
      if (rimMat.transparent !== needTrans) {
        rimMat.transparent = needTrans;
        rimMat.depthWrite = isSolid;
        rimMat.needsUpdate = true;
      }
      if (underMat.transparent !== needTrans) {
        underMat.transparent = needTrans;
        underMat.depthWrite = isSolid;
        underMat.needsUpdate = true;
      }
      topMat.opacity = solidOp;
      rimMat.opacity = solidOp;
      underMat.opacity = solidOp;
    }

    const ghostOp = belowT * (backdropName === 'light' ? 0.42 : 0.34);
    ghostOutline.visible = ghostOp > 0.01;
    innerOutline.visible = ghostOp > 0.01;
    ghostMat.opacity = ghostOp;
    innerMat.opacity = ghostOp * 0.55;
    if (backdropName === 'light') {
      innerMat.color.setHex(0x4a5568);
    } else {
      innerMat.color.setHex(0x8ea0ba);
    }

    lastSolidOp = solidOp;
    return { belowT, solidOp };
  }

  function setBackdrop(backdropName) {
    if (backdropName === 'light') {
      innerMat.color.setHex(0x4a5568);
    } else {
      innerMat.color.setHex(0x8ea0ba);
    }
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
