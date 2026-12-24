// Fast 60-FPS client-side plate layout violation detector (exact mirror of workspace/layout.py).
// Uses Sutherland-Hodgman 2D convex-hull polygon clipping against bed bounds, front-left cutter
// exclusion zone, and active prime tower footprint so drags, rotations, and scales give instant
// 0ms feedback without waiting on a server round-trip.

const DEFAULT_BED_MM = [256.0, 256.0];
const DEFAULT_EXCLUDE_MM = [0.0, 0.0, 18.0, 28.0];

function clipPolyHalfPlane(poly, isInside, intersect) {
  if (!poly || !poly.length) return [];
  const out = [];
  let prev = poly[poly.length - 1];
  let prevIn = isInside(prev);
  for (let i = 0; i < poly.length; i++) {
    const cur = poly[i];
    const curIn = isInside(cur);
    if (curIn) {
      if (!prevIn) out.push(intersect(prev, cur));
      out.push(cur);
    } else if (prevIn) {
      out.push(intersect(prev, cur));
    }
    prev = cur;
    prevIn = curIn;
  }
  return out;
}

function clipPolyToRect(poly, rx0, ry0, rx1, ry1) {
  let out = poly;
  out = clipPolyHalfPlane(
    out,
    (p) => p[0] >= rx0,
    (a, b) => {
      const dx = b[0] - a[0];
      const t = Math.abs(dx) > 1e-12 ? (rx0 - a[0]) / dx : 0.0;
      return [rx0, a[1] + t * (b[1] - a[1])];
    },
  );
  out = clipPolyHalfPlane(
    out,
    (p) => p[0] <= rx1,
    (a, b) => {
      const dx = b[0] - a[0];
      const t = Math.abs(dx) > 1e-12 ? (rx1 - a[0]) / dx : 0.0;
      return [rx1, a[1] + t * (b[1] - a[1])];
    },
  );
  out = clipPolyHalfPlane(
    out,
    (p) => p[1] >= ry0,
    (a, b) => {
      const dy = b[1] - a[1];
      const t = Math.abs(dy) > 1e-12 ? (ry0 - a[1]) / dy : 0.0;
      return [a[0] + t * (b[0] - a[0]), ry0];
    },
  );
  out = clipPolyHalfPlane(
    out,
    (p) => p[1] <= ry1,
    (a, b) => {
      const dy = b[1] - a[1];
      const t = Math.abs(dy) > 1e-12 ? (ry1 - a[1]) / dy : 0.0;
      return [a[0] + t * (b[0] - a[0]), ry1];
    },
  );
  return out;
}

function polyArea(poly) {
  if (!poly || poly.length < 3) return 0.0;
  let s = 0.0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(s) * 0.5;
}

function r2(v) {
  return Math.round(v * 100) / 100;
}

export function detectPlateViolationsClient(parts, {
  bedMm = DEFAULT_BED_MM,
  excludeMm = DEFAULT_EXCLUDE_MM,
  marginMm = 0.0,
  primeTower = null,
} = {}) {
  const bw = Number(bedMm?.[0] ?? 256.0);
  const bh = Number(bedMm?.[1] ?? 256.0);
  const ex0 = Number(excludeMm?.[0] ?? 0.0);
  const ey0 = Number(excludeMm?.[1] ?? 0.0);
  const ex1 = Number(excludeMm?.[2] ?? 18.0);
  const ey1 = Number(excludeMm?.[3] ?? 28.0);

  let ptRect = null;
  let ptH = 10.0;
  if (primeTower && primeTower.active) {
    const r = primeTower.brim_rect_mm || primeTower.rect_mm;
    if (Array.isArray(r) && r.length >= 4) {
      ptRect = [Number(r[0]), Number(r[1]), Number(r[2]), Number(r[3])];
      ptH = Number(primeTower.height_mm || 10.0);
    }
  }

  const violations = [];
  for (const p of (parts || [])) {
    if (!p || p.hidden || p.parked) continue;
    const bb = p.bbox;
    if (!Array.isArray(bb) || bb.length < 6) continue;
    const x0 = Number(bb[0]), y0 = Number(bb[1]), z0 = Number(bb[2]);
    const x1 = Number(bb[3]), y1 = Number(bb[4]), z1 = Number(bb[5]);
    const pid = p.id;
    const name = p.name || pid;
    const poly = (Array.isArray(p.hull_2d) && p.hull_2d.length >= 3)
      ? p.hull_2d
      : [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];

    // 1. Filament-cutter exclusion zone overlap
    const cix0 = Math.max(x0, ex0), ciy0 = Math.max(y0, ey0);
    const cix1 = Math.min(x1, ex1), ciy1 = Math.min(y1, ey1);
    if (cix1 > cix0 + 0.05 && ciy1 > ciy0 + 0.05) {
      const clipped = clipPolyToRect(poly, ex0, ey0, ex1, ey1);
      if (clipped.length >= 3 && polyArea(clipped) > 0.05) {
        let cx0 = Infinity, cy0 = Infinity, cx1 = -Infinity, cy1 = -Infinity;
        for (const pt of clipped) {
          if (pt[0] < cx0) cx0 = pt[0];
          if (pt[1] < cy0) cy0 = pt[1];
          if (pt[0] > cx1) cx1 = pt[0];
          if (pt[1] > cy1) cy1 = pt[1];
        }
        if (cx1 > cx0 + 0.05 && cy1 > cy0 + 0.05) {
          const overlap = r2(Math.min(cx1 - cx0, cy1 - cy0));
          violations.push({
            id: `viol_cutter_${pid}`,
            severity: 'error',
            blocking: true,
            kind: 'cutter_zone',
            autofix_kind: 'move_inside',
            part_id: pid,
            object_id: p.object_id,
            part_name: name,
            overlap_mm: overlap,
            title: `${name} · In cutter zone`,
            detail: `${overlap.toFixed(1)}mm inside front-left cutter zone`,
            clip_bbox: [r2(cx0), r2(cy0), r2(z0), r2(cx1), r2(cy1), r2(z1)],
            part_bbox: [r2(x0), r2(y0), r2(z0), r2(x1), r2(y1), r2(z1)],
          });
        }
      }
    }

    // 2. Bed boundary clipping
    const overLeft = Math.max(0.0, marginMm - x0);
    const overRight = Math.max(0.0, x1 - (bw - marginMm));
    const overFront = Math.max(0.0, marginMm - y0);
    const overBack = Math.max(0.0, y1 - (bh - marginMm));
    const maxOver = Math.max(overLeft, overRight, overFront, overBack);
    if (maxOver > 0.05) {
      let offPoly, edge, fb;
      if (overLeft >= maxOver - 1e-4) {
        offPoly = clipPolyToRect(poly, x0 - 1.0, y0 - 1.0, marginMm, y1 + 1.0);
        edge = 'left edge';
        fb = [x0, y0, z0, Math.min(x1, marginMm), y1, z1];
      } else if (overRight >= maxOver - 1e-4) {
        offPoly = clipPolyToRect(poly, bw - marginMm, y0 - 1.0, x1 + 1.0, y1 + 1.0);
        edge = 'right edge';
        fb = [Math.max(x0, bw - marginMm), y0, z0, x1, y1, z1];
      } else if (overFront >= maxOver - 1e-4) {
        offPoly = clipPolyToRect(poly, x0 - 1.0, y0 - 1.0, x1 + 1.0, marginMm);
        edge = 'front edge';
        fb = [x0, y0, z0, x1, Math.min(y1, marginMm), z1];
      } else {
        offPoly = clipPolyToRect(poly, x0 - 1.0, bh - marginMm, x1 + 1.0, y1 + 1.0);
        edge = 'back edge';
        fb = [x0, Math.max(y0, bh - marginMm), z0, x1, y1, z1];
      }
      let cb = fb;
      if (offPoly.length >= 3) {
        let ox0 = Infinity, oy0 = Infinity, ox1 = -Infinity, oy1 = -Infinity;
        for (const pt of offPoly) {
          if (pt[0] < ox0) ox0 = pt[0];
          if (pt[1] < oy0) oy0 = pt[1];
          if (pt[0] > ox1) ox1 = pt[0];
          if (pt[1] > oy1) oy1 = pt[1];
        }
        cb = [ox0, oy0, z0, ox1, oy1, z1];
      }
      violations.push({
        id: `viol_bounds_${pid}`,
        severity: 'error',
        blocking: true,
        kind: 'out_of_bounds',
        autofix_kind: 'move_inside',
        part_id: pid,
        object_id: p.object_id,
        part_name: name,
        overlap_mm: r2(maxOver),
        title: `${name} · Off build plate`,
        detail: `${maxOver.toFixed(1)}mm past ${edge}`,
        clip_bbox: cb.map(r2),
        part_bbox: [r2(x0), r2(y0), r2(z0), r2(x1), r2(y1), r2(z1)],
      });
    }

    // 3. Prime tower collision
    if (ptRect) {
      const [px0, py0, px1, py1] = ptRect;
      const pix0 = Math.max(x0, px0), piy0 = Math.max(y0, py0);
      const pix1 = Math.min(x1, px1), piy1 = Math.min(y1, py1);
      if (pix1 > pix0 + 0.05 && piy1 > piy0 + 0.05) {
        const clipped = clipPolyToRect(poly, px0, py0, px1, py1);
        if (clipped.length >= 3 && polyArea(clipped) > 0.05) {
          let cx0 = Infinity, cy0 = Infinity, cx1 = -Infinity, cy1 = -Infinity;
          for (const pt of clipped) {
            if (pt[0] < cx0) cx0 = pt[0];
            if (pt[1] < cy0) cy0 = pt[1];
            if (pt[0] > cx1) cx1 = pt[0];
            if (pt[1] > cy1) cy1 = pt[1];
          }
          if (cx1 > cx0 + 0.05 && cy1 > cy0 + 0.05) {
            const overlap = r2(Math.min(cx1 - cx0, cy1 - cy0));
            violations.push({
              id: `viol_prime_tower_${pid}`,
              severity: 'error',
              blocking: true,
              kind: 'prime_tower_collision',
              autofix_kind: 'move_inside',
              part_id: pid,
              object_id: p.object_id,
              part_name: name,
              overlap_mm: overlap,
              title: `${name} · Collides with prime tower`,
              detail: `${overlap.toFixed(1)}mm overlap with prime tower`,
              clip_bbox: [r2(cx0), r2(cy0), r2(z0), r2(cx1), r2(cy1), r2(Math.max(z0 + 2.0, Math.min(z1, ptH)))],
              part_bbox: [r2(x0), r2(y0), r2(z0), r2(x1), r2(y1), r2(z1)],
            });
          }
        }
      }
    }
  }

  // Deduplicate sub-parts sharing the same rigid object_id
  const deduped = [];
  const byObjKind = new Map();
  for (const v of violations) {
    const oid = v.object_id;
    if (oid == null || oid === '') {
      deduped.push(v);
      continue;
    }
    const key = `${v.kind}|${oid}`;
    const prev = byObjKind.get(key);
    if (!prev) {
      byObjKind.set(key, v);
      deduped.push(v);
    } else {
      if ((v.overlap_mm || 0) > (prev.overlap_mm || 0)) {
        prev.overlap_mm = v.overlap_mm;
        prev.detail = v.detail;
      }
      for (const bk of ['clip_bbox', 'part_bbox']) {
        const a = prev[bk], b = v[bk];
        if (a && b && a.length === 6 && b.length === 6) {
          prev[bk] = [
            Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2]),
            Math.max(a[3], b[3]), Math.max(a[4], b[4]), Math.max(a[5], b[5]),
          ];
        }
      }
    }
  }
  return deduped;
}
