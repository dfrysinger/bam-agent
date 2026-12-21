#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createTimeoutProgress, createProgressBarManager } from '../workspace/web/progress_bar.js';

// 1. Single-step linear fill to timeout T (e.g., Printer Boot 100s)
{
  let t = 0;
  const ctrl = createTimeoutProgress({
    steps: [{ id: 'boot', timeoutMs: 100_000 }],
    nowFn: () => t,
  });
  let prev = ctrl.getProgress();
  for (let i = 1; i <= 90; i++) {
    t = i * 1000;
    const p = ctrl.tick(t);
    assert(p > prev, `Progress must strictly increase at ${i}s: ${p} <= ${prev}`);
    prev = p;
  }
  // At 50s of 100s, should be ~0.50; at 90s of 100s, should be ~0.90
  assert(Math.abs(prev - 0.90) < 0.02, `Expected ~0.90 at 90/100s, got ${prev}`);

  // Even past timeout before server error arrives, still gently moves forward without stalling
  t = 105_000;
  const pLate = ctrl.tick(t);
  assert(pLate > prev && pLate < 1.0, `Expected gentle monotonic tail, got ${pLate}`);
}

// 2. Multi-step [100s, 50s]: NO jump on Step 1 completion, smooth speedup on Step 2
{
  let t = 0;
  const ctrl = createTimeoutProgress({
    steps: [
      { id: 'boot', timeoutMs: 100_000 },
      { id: 'slice', timeoutMs: 50_000 },
    ],
    nowFn: () => t,
  });
  // Advance 30s into 150s total -> ~0.20 (rate ~ 0.00667/s)
  for (let s = 1; s <= 30; s++) {
    t = s * 1000;
    ctrl.tick(t);
  }
  const pBeforeComplete = ctrl.getProgress();
  assert(Math.abs(pBeforeComplete - 0.20) < 0.01, `Expected ~0.20 at 30/150s, got ${pBeforeComplete}`);

  // Step 1 finishes early at t=30s -> ZERO jump!
  ctrl.completeStep('boot', t);
  const pAfterComplete = ctrl.getProgress();
  assert.equal(pAfterComplete, pBeforeComplete, 'Completing Step 1 must NOT jump progress forward');

  // Remaining distance is 0.80 over 50s -> new rate is 0.016/s (2.4x faster than 0.00667/s!)
  t += 1000;
  const p1sLater = ctrl.tick(t);
  const step2Rate = p1sLater - pAfterComplete;
  assert(step2Rate > 0.014 && step2Rate < 0.018, `Expected accelerated rate ~0.016/s, got ${step2Rate}`);

  // Step 2 completes -> smoothly ease-out animates to 1.0 over 340..580ms (clearly visible, not instant!)
  ctrl.completeStep('slice', t);
  assert.equal(ctrl.getStatus(), 'completing');
  const pMidFinish = ctrl.tick(t + 150);
  assert(pMidFinish > p1sLater && pMidFinish < 1.0, `Expected smooth mid-finish animation, got ${pMidFinish}`);
  const pDone = ctrl.tick(t + 700);
  assert.equal(pDone, 1.0);
  assert.equal(ctrl.getStatus(), 'done');
}

// 3. Universal manager: multiple UI views binding the same key stay 100% synced & deduplicated
{
  const mgr = createProgressBarManager();
  mgr.ensure('slice:pl_16', { steps: [{ id: 'slice', timeoutMs: 100_000 }], initialElapsedMs: 69_000 });
  const makeEl = () => ({ isConnected: true, dataset: { scaleFill: '1' }, style: {}, textContent: '', classList: { toggle() {} } });
  const cardFill = makeEl(), cardPct = makeEl();
  const pillFill = makeEl(), pillPct = makeEl();
  mgr.bind('slice:pl_16', cardFill, cardPct);
  // Re-ensuring with a stale initialElapsedMs must NEVER reset an active track backward
  mgr.ensure('slice:pl_16', { steps: [{ id: 'slice', timeoutMs: 100_000 }], initialElapsedMs: 10_000 });
  mgr.bind('slice:pl_16', pillFill, pillPct);
  mgr.bind('slice:pl_16', pillFill, pillPct); // duplicate bind
  assert.equal(pillPct.textContent, cardPct.textContent, 'Switching views must show the exact same progress %');
  assert(parseInt(pillPct.textContent, 10) >= 69, `Progress must never jump backward, got ${pillPct.textContent}`);
}

console.log('PROGRESS_BAR_TESTS_PASS');
