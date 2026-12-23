#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  acceptRevision,
  escHtml,
  expandRigidObjectIds,
  translateCameraTargetRigid,
  safeCssColor,
  safeClassToken,
  fmtDuration,
  fmtBytes,
  fmtRelTime,
} from '../workspace/web/shared/utils.js';
import {
  recordRenderFrame,
  getRenderTelemetrySnapshot,
  resetRenderTelemetry,
} from '../workspace/web/telemetry.js';
import {
  computeLayerMitersFromCoords,
  _MITER_OPEN_I8,
  _MITER_I8_MAX,
  _MITER_MAX,
  heatRgb,
  pointToSegDistSq2D,
} from '../workspace/web/three/bead_geometry.js';
import {
  tokenizeGcodeLine,
  explainGcodeToken,
  buildGcodeChapters,
  summarizeMoveChapter,
} from '../workspace/web/gcode_inspector.js';

// 1. shared/utils.js — escaping & sanitization
{
  assert.equal(
    escHtml(`<script>alert("x" & 'y')</script>`),
    '&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;',
  );
  assert.equal(escHtml(null), '');
  assert.equal(escHtml(undefined), '');

  assert.equal(safeCssColor('#3da5ff'), '#3da5ff');
  assert.equal(safeCssColor('#abc'), '#abc');
  assert.equal(safeCssColor('#112233aa'), '#112233aa');
  assert.equal(
    safeCssColor('linear-gradient(135deg, #888, #3da5ff)'),
    'linear-gradient(135deg, #888, #3da5ff)',
  );
  assert.equal(safeCssColor('red; background:url(javascript:alert(1))'), '#888888');
  assert.equal(safeCssColor('expression(alert(1))', '#000000'), '#000000');
  assert.equal(safeCssColor('url(https://evil.test/x.png)'), '#888888');

  assert.equal(safeClassToken('error active_1-2'), 'erroractive_1-2');
  assert.equal(safeClassToken('bad" onclick="x()'), 'badonclickx');
}

// 2. shared/utils.js — duration, byte, and relative time formatters
{
  assert.equal(fmtDuration(0), '0s');
  assert.equal(fmtDuration(45), '45s');
  assert.equal(fmtDuration(150), '2m 30s');
  assert.equal(fmtDuration(900), '15m');
  assert.equal(fmtDuration(3600), '1h');
  assert.equal(fmtDuration(5400), '1h 30m');
  assert.equal(fmtDuration(null, { empty: '—' }), '—');
  assert.equal(fmtDuration(20, { empty: '—', minMinutes: true }), '1m');

  assert.equal(fmtBytes(0), '0 B');
  assert.equal(fmtBytes(0, { emptyZero: true }), '');
  assert.equal(fmtBytes(512), '512 B');
  assert.equal(fmtBytes(2048), '2 KB');
  assert.equal(fmtBytes(1536, { decimalKb: true }), '1.5 KB');
  assert.equal(fmtBytes(3 * 1024 * 1024), '3.0 MB');

  const nowMs = 1_700_000_000_000;
  const nowSec = nowMs / 1000;
  assert.equal(fmtRelTime(0, nowMs), '');
  assert.equal(fmtRelTime(nowSec - 15, nowMs), 'just now');
  assert.equal(fmtRelTime(nowSec - 300, nowMs), '5m ago');
  assert.equal(fmtRelTime(nowSec - 7200, nowMs), '2h ago');
  assert.equal(fmtRelTime(nowSec - 3 * 86400, nowMs), '3d ago');
}

// 2b. shared/utils.js — acceptRevision monotonic fencing & server-restart reset
{
  const tracker = { bootId: null, rev: -1 };
  // Monotonic accept
  assert.equal(acceptRevision(tracker, 'boot-a', 0), true);
  assert.deepEqual(tracker, { bootId: 'boot-a', rev: 0 });
  assert.equal(acceptRevision(tracker, 'boot-a', 1), true);
  assert.equal(acceptRevision(tracker, 'boot-a', 5), true);
  assert.deepEqual(tracker, { bootId: 'boot-a', rev: 5 });

  // Stale out-of-order drop
  assert.equal(acceptRevision(tracker, 'boot-a', 3), false);
  assert.equal(acceptRevision(tracker, 'boot-a', 0), false);
  assert.deepEqual(tracker, { bootId: 'boot-a', rev: 5 });

  // Same-rev accept (allows forceReload / duplicate SSE+HTTP at latest rev)
  assert.equal(acceptRevision(tracker, 'boot-a', 5), true);
  assert.deepEqual(tracker, { bootId: 'boot-a', rev: 5 });

  // Server restart (different bootId) resets tracker cleanly even if rev starts back at 0
  assert.equal(acceptRevision(tracker, 'boot-b', 0), true);
  assert.deepEqual(tracker, { bootId: 'boot-b', rev: 0 });
  assert.equal(tracker.retiredBoots instanceof Set, true);
  assert.equal(tracker.retiredBoots.has('boot-a'), true);
  assert.equal(acceptRevision(tracker, 'boot-b', 2), true);
  assert.equal(acceptRevision(tracker, 'boot-b', 1), false);
  assert.deepEqual(tracker, { bootId: 'boot-b', rev: 2 });

  // Late HTTP response from retired boot-a MUST be rejected even with a higher rev
  assert.equal(acceptRevision(tracker, 'boot-a', 99), false);
  assert.equal(acceptRevision(tracker, 'boot-a', 0), false);
  assert.deepEqual(tracker, { bootId: 'boot-b', rev: 2 });

  // Second restart to boot-c retires boot-b too; both boot-a and boot-b stay rejected
  assert.equal(acceptRevision(tracker, 'boot-c', 0), true);
  assert.equal(acceptRevision(tracker, 'boot-a', 100), false);
  assert.equal(acceptRevision(tracker, 'boot-b', 100), false);
  assert.deepEqual(tracker, { bootId: 'boot-c', rev: 0 });

  // Backwards-safe when nextRev is missing or non-finite
  assert.equal(acceptRevision(tracker, 'boot-c', undefined), true);
  assert.equal(acceptRevision(tracker, 'boot-c', null), true);
  assert.equal(acceptRevision(tracker, 'boot-c', Number.NaN), true);
  assert.equal(acceptRevision(tracker, 'boot-c', '1'), true);
  assert.deepEqual(tracker, { bootId: 'boot-c', rev: 0 });
}

// 2c. shared/utils.js — expandRigidObjectIds SSOT rigid object_id expansion
{
  const parts = [
    { id: 'base_1', object_id: '5' },
    { id: 'base_stripe', object_id: '5' },
    { id: 'base_ring', object_id: 5 },
    { id: 'lid_1', object_id: '9' },
    { id: 'loose_null', object_id: null },
    { id: 'loose_undef', object_id: undefined },
    { id: 'loose_empty', object_id: '' },
  ];

  // Multi-subpart object expands to all siblings sharing object_id (deduped, handles numeric/string)
  assert.deepEqual(expandRigidObjectIds(['base_stripe'], parts), ['base_stripe', 'base_1', 'base_ring']);
  assert.deepEqual(expandRigidObjectIds(['base_1', 'base_1', 'base_ring'], parts), ['base_1', 'base_ring', 'base_stripe']);

  // Standalone single-part object preserves itself without pulling unrelated objects
  assert.deepEqual(expandRigidObjectIds(['lid_1'], parts), ['lid_1']);

  // Multi-object selection expands each selected object_id cleanly
  assert.deepEqual(expandRigidObjectIds(['base_1', 'lid_1'], parts), ['base_1', 'lid_1', 'base_stripe', 'base_ring']);

  // null / undefined / empty object_id parts never get grouped together
  assert.deepEqual(expandRigidObjectIds(['loose_null'], parts), ['loose_null']);
  assert.deepEqual(expandRigidObjectIds(['loose_undef'], parts), ['loose_undef']);
  assert.deepEqual(expandRigidObjectIds(['loose_empty'], parts), ['loose_empty']);

  // Map<partId, { meta: { id, object_id } }> (exact shape of AssemblyView.partMeshes)
  const partMeshesMap = new Map(parts.map((p) => [p.id, { meta: p }]));
  assert.deepEqual(expandRigidObjectIds(['base_ring'], partMeshesMap), ['base_ring', 'base_1', 'base_stripe']);
  assert.deepEqual(expandRigidObjectIds(['loose_null'], partMeshesMap), ['loose_null']);

  // Empty / null safety
  assert.deepEqual(expandRigidObjectIds([], parts), []);
  assert.deepEqual(expandRigidObjectIds(null, parts), []);
  assert.deepEqual(expandRigidObjectIds(['only_id'], null), ['only_id']);
}

// 2d. shared/utils.js — translateCameraTargetRigid preserves exact Euclidean zoom distance
{
  const dist3 = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  const cases = [
    [{ x: 100, y: 80, z: 120 }, { x: 0, y: 0, z: 0 }, { x: 42.5, y: 12.25, z: -31.75 }],
    [{ x: -45.2, y: 190.4, z: 62.8 }, { x: 15.1, y: 4.3, z: -22.9 }, { x: -120.7, y: 65.0, z: 98.4 }],
    [{ x: 12.345, y: 0.5, z: -8.765 }, { x: 12.345, y: 0.5, z: -18.765 }, { x: 256.0, y: 128.0, z: 256.0 }],
    [{ x: 50, y: 50, z: 50 }, { x: 10, y: 20, z: 30 }, { x: 10, y: 20, z: 30 }], // zero translation
  ];
  for (const [camPos, target, nextTarget] of cases) {
    const beforeDist = dist3(camPos, target);
    const res = translateCameraTargetRigid(camPos, target, nextTarget);
    const afterDist = dist3(res.pos, res.target);
    assert(Math.abs(afterDist - beforeDist) < 1e-9, `Distance drifted: ${beforeDist} -> ${afterDist}`);
    assert.deepEqual(res.target, nextTarget);
    assert(Math.abs((res.pos.x - res.target.x) - (camPos.x - target.x)) < 1e-9);
    assert(Math.abs((res.pos.y - res.target.y) - (camPos.y - target.y)) < 1e-9);
    assert(Math.abs((res.pos.z - res.target.z) - (camPos.z - target.z)) < 1e-9);
  }

  // Repeated chained translations (100 nozzle steps) must exhibit zero cumulative zoom drift
  let curPos = { x: 85.5, y: 64.25, z: 112.75 };
  let curTgt = { x: 10.0, y: 2.4, z: -15.0 };
  const initialDist = dist3(curPos, curTgt);
  for (let step = 1; step <= 100; step++) {
    const nxt = {
      x: Math.sin(step * 0.37) * 90,
      y: 2.4 + step * 0.2,
      z: Math.cos(step * 0.29) * 90,
    };
    const r = translateCameraTargetRigid(curPos, curTgt, nxt);
    curPos = r.pos;
    curTgt = r.target;
  }
  assert(Math.abs(dist3(curPos, curTgt) - initialDist) < 1e-9, 'Chained rigid reframes drifted zoom distance');
}

// 2e. telemetry.js — real wall-clock rAF deltas (p50, p95, max, jankFrames > 33.4ms) & renderer.info capture
{
  resetRenderTelemetry();
  // Even when synchronous JS submit time is tiny (2ms), real 42ms / 58ms rAF stalls must be captured as jank!
  const samples = [16.5, 16.7, 16.6, 16.8, 17.0, 16.7, 16.9, 33.4, 33.5, 44.2, 58.6];
  for (let i = 0; i < samples.length; i++) {
    recordRenderFrame(2.1, samples[i], {
      rendererInfo: {
        render: { calls: 14 + i, triangles: 120000 + i * 100 },
        memory: { geometries: 9, textures: 3 },
      },
    });
  }
  const snap = getRenderTelemetrySnapshot();
  assert.equal(snap.frames, samples.length);
  assert.equal(snap.rafSamples, samples.length);
  assert.equal(snap.jankFrames, 3, 'Only deltas strictly > 33.4ms (33.5, 44.2, 58.6) count as jank');
  assert.equal(snap.p50Ms, 16.9);
  assert.equal(snap.p95Ms, 58.6);
  assert.equal(snap.maxMs, 58.6);
  assert.equal(snap.lastRenderMs, 2.1);
  assert.deepEqual(snap.render, { calls: 24, triangles: 121000 });
  assert.deepEqual(snap.memory, { geometries: 9, textures: 3 });
  resetRenderTelemetry();
}

// 3. three/bead_geometry.js — pure miter math (open corner, closed loop, Z-seam snap, hairpin guard)
{
  // 3a. Open 90-degree L-corner: (0,0)->(10,0) then (10,0)->(10,10)
  const x0 = new Float32Array([0, 10]);
  const z0 = new Float32Array([0, 0]);
  const x1 = new Float32Array([10, 10]);
  const z1 = new Float32Array([0, 10]);
  const y = new Float32Array([0.2, 0.2]);
  const out = new Int8Array(4);
  const mStart = new Uint8Array(2);
  const mEnd = new Uint8Array(2);
  computeLayerMitersFromCoords(x0, z0, x1, z1, y, 2, out, mStart, mEnd);

  assert.equal(out[0], _MITER_OPEN_I8, 'Open start of polyline must remain open-capped');
  assert.equal(out[3], _MITER_OPEN_I8, 'Open end of polyline must remain open-capped');
  const expectedTan90 = Math.round((1.0 / _MITER_MAX) * _MITER_I8_MAX); // tan(45 deg) = 1.0 -> 42
  assert.equal(out[1], -expectedTan90, 'End miter of seg 0 at 90° left turn should be -42');
  assert.equal(out[2], expectedTan90, 'Start miter of seg 1 at 90° left turn should be +42');
  assert.deepEqual([...mStart], [0, 1]);
  assert.deepEqual([...mEnd], [1, 0]);

  // 3b. Closed 10x10 square loop with a 0.08mm Z-seam coast gap between seg 3 end and seg 0 start
  const sqX0 = new Float32Array([0, 10, 10, 0]);
  const sqZ0 = new Float32Array([0, 0, 10, 10]);
  const sqX1 = new Float32Array([10, 10, 0, 0]);
  const sqZ1 = new Float32Array([0, 10, 10, 0.08]); // 0.08mm seam gap <= 0.12mm tolerance
  const sqY = new Float32Array([0.2, 0.2, 0.2, 0.2]);
  const sqOut = new Int8Array(8);
  const sqMS = new Uint8Array(4);
  const sqME = new Uint8Array(4);
  computeLayerMitersFromCoords(sqX0, sqZ0, sqX1, sqZ1, sqY, 4, sqOut, sqMS, sqME);

  assert.deepEqual([...sqMS], [1, 1, 1, 1], 'Every segment start in closed square must weld');
  assert.deepEqual([...sqME], [1, 1, 1, 1], 'Every segment end in closed square must weld');
  for (let i = 0; i < 8; i++) {
    assert.notEqual(sqOut[i], _MITER_OPEN_I8, `Closed square corner ${i} must be mitered, not open`);
  }
  // Seam endpoints must have been snapped to their midpoint z = 0.04
  assert(Math.abs(sqZ0[0] - 0.04) < 1e-4 && Math.abs(sqZ1[3] - 0.04) < 1e-4, 'Seam gap should snap to midpoint');

  // 3c. Extreme 180-degree hairpin reversal must stay open-capped (no spike)
  const hpX0 = new Float32Array([0, 10]);
  const hpZ0 = new Float32Array([0, 0]);
  const hpX1 = new Float32Array([10, 0]);
  const hpZ1 = new Float32Array([0, 0]);
  const hpOut = new Int8Array(4);
  computeLayerMitersFromCoords(hpX0, hpZ0, hpX1, hpZ1, null, 2, hpOut);
  assert.equal(hpOut[1], _MITER_OPEN_I8, '180° hairpin end must stay open-capped');
  assert.equal(hpOut[2], _MITER_OPEN_I8, '180° hairpin start must stay open-capped');

  // 3d. Pure math helpers sanity
  const [r0, g0, b0] = heatRgb(0);
  const [r1, g1, b1] = heatRgb(1);
  assert(b0 > r0 && r1 > b1, 'heatRgb must transition from cool blue to hot red');
  assert.equal(pointToSegDistSq2D(5, 3, 0, 0, 10, 0), 9);
}

// 4. gcode_inspector.js — pure G-code tokenizer, plain-English explainer & chapter builder
{
  // G0 rapid travel
  const tG0 = tokenizeGcodeLine('G0 X120.5 Y45.25 F18000 ; travel');
  assert.deepEqual(
    tG0.map((t) => [t.text, t.cls]),
    [['G0', 'cmd'], ['X120.5', 'axis'], ['Y45.25', 'axis'], ['F18000', 'spd'], ['; travel', 'cmt']],
  );
  assert.equal(explainGcodeToken('G0', 'G0').title, 'Rapid Travel');
  assert.match(explainGcodeToken('F18000', 'G0').desc, /300 mm\/s/);

  // G1 extrude & retract
  const tG1 = tokenizeGcodeLine('G1 X10.0 Y20.0 E0.4521 F3600');
  assert.equal(tG1[3].cls, 'ext');
  assert.equal(explainGcodeToken('G1', 'G1').title, 'Linear Move');
  assert.equal(explainGcodeToken('E0.4521', 'G1').title, 'Extrude Filament');
  assert.equal(explainGcodeToken('E-0.8', 'G1').title, 'Retract Filament');

  // M104 / M109 nozzle temperatures
  const tM104 = tokenizeGcodeLine('M104 S220');
  assert.equal(explainGcodeToken(tM104[0].text, tM104[0].cmd).title, 'Set Nozzle Temp');
  assert.match(explainGcodeToken(tM104[1].text, tM104[1].cmd).desc, /220°C/);

  const tM109 = tokenizeGcodeLine('M109 S220');
  assert.equal(explainGcodeToken(tM109[0].text, tM109[0].cmd).title, 'Wait for Nozzle Temp');
  assert.match(explainGcodeToken(tM109[1].text, tM109[1].cmd).desc, /220°C/);

  // M106 fan speed & channel
  const tM106 = tokenizeGcodeLine('M106 P1 S128');
  assert.equal(explainGcodeToken(tM106[0].text, tM106[0].cmd).title, 'Set Fan Speed');
  assert.match(explainGcodeToken(tM106[1].text, tM106[1].cmd).desc, /Part Cooling Fan/);
  assert.match(explainGcodeToken(tM106[2].text, tM106[2].cmd).desc, /50% speed/);

  // G28 home axes & slicer feature comment
  const tG28 = tokenizeGcodeLine('G28 ; TYPE:Outer wall');
  assert.equal(explainGcodeToken(tG28[0].text, tG28[0].cmd).title, 'Home Axes');
  assert.equal(explainGcodeToken(tG28[1].text, tG28[1].cmd).title, 'Feature Tag');
  assert.match(explainGcodeToken(tG28[1].text, tG28[1].cmd).desc, /Outer wall/);

  // Chapter builder groups strokes, transitions, and settings cleanly
  const chapters = buildGcodeChapters([
    { ln: 1, seg: 0, kind: 'setting', tag: 'fan', plain: 'Part fan 100%', sub: 'M106 P1 S255' },
    { ln: 2, seg: 1, kind: 'extrude', tag: 'extrude', feat: 'Outer wall', len: 12.5, st: [120], plain: 'Print Outer wall' },
    { ln: 3, seg: 2, kind: 'extrude', tag: 'extrude', feat: 'Outer wall', len: 8.5, st: [150], plain: 'Print Outer wall' },
    { ln: 4, seg: 2, kind: 'travel', tag: 'retract', len: 0, plain: 'Retract 0.8mm' },
    { ln: 5, seg: 2, kind: 'travel', tag: 'travel', len: 14.2, plain: 'Travel 14.2mm' },
  ]);
  assert.equal(chapters.length, 3);
  assert.equal(chapters[0].type, 'setting');
  assert.equal(chapters[1].type, 'stroke');
  assert.equal(chapters[1].moveCount, 2);
  assert.equal(chapters[1].totalLen, 21.0);
  assert.equal(chapters[2].type, 'move');
  assert.equal(summarizeMoveChapter(chapters[2]), 'Retract, travel · 14.2 mm');
}

// 5. Dual-review R1 frontend regression guards (Findings 3, 4, 5, 13)
{
  const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../workspace/web');

  // Finding 3 & 13: assembly_view.js gates ground visibility on _groundShadowOn, disposes _pinEnvRT,
  // measures renderMs before onRender, and guards async loads on _disposed / _loadGen.
  const avSrc = fs.readFileSync(path.join(webDir, 'assembly_view.js'), 'utf8');
  assert.match(avSrc, /this\._groundShadowOn\s*=\s*false;/);
  assert.match(avSrc, /this\.ground\.visible\s*=\s*Boolean\(this\._groundShadowOn\)\s*&&\s*this\.camera\.position\.y\s*>\s*-0\.5;/);
  assert.match(avSrc, /this\._pinEnvRT\s*=\s*pmrem\.fromScene\(/);
  assert.match(avSrc, /this\._pinEnvRT\?\.dispose\?\.\(\);/);
  assert.match(avSrc, /const renderMs = performance\.now\(\) - _t0;\s*\n\s*this\.cb\?\.onRender\?\.\(\);/);
  assert.match(avSrc, /if\s*\(this\._disposed\s*\|\|\s*myGen\s*!==\s*this\._loadGen\)\s*return;/);

  // Finding 4: filament / swatch colors interpolated into innerHTML go through safeCssColor
  for (const fn of ['gcode_inspector.js', 'plate_canvas_tools.js', 'plates_ui.js', 'print_ui.js']) {
    const src = fs.readFileSync(path.join(webDir, fn), 'utf8');
    assert.match(src, /\bsafeCssColor\b/, `${fn} must use safeCssColor`);
    assert.doesNotMatch(
      src,
      /style="background:\$\{(?!safeCssColor\()(?:fInfo\?\.hex|p0\?\.color_hex|tray\.color_hex|o\.color_hex|t\.color_hex|m\.model_hex|bf\.hex|f\.color_hex)/,
      `${fn} must not interpolate raw color hex into style="background:..."`,
    );
  }

  // Finding 5: partial HTTP responses in app.js use advanceContiguousStateRev instead of direct acceptRevision
  const appSrc = fs.readFileSync(path.join(webDir, 'app.js'), 'utf8');
  const directCalls = [...appSrc.matchAll(/acceptRevision\(\s*stateRevTracker\b/g)];
  assert.equal(
    directCalls.length,
    3,
    `Expected exactly 3 acceptRevision(stateRevTracker, ...) sites (advanceContiguousStateRev, applyRemoteState, handleLoaded), got ${directCalls.length}`,
  );
  assert.match(appSrc, /function advanceContiguousStateRev\(st\)/);
}

console.log('WEB_MODULES_TESTS_PASS');
