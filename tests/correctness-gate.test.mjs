/**
 * wave12 numeric gate (j20r1n18): a node that reports SUCCESS with metrics
 * whose rel_rms/cos violate the thresholds must be tagged
 * correctnessSuspect + emit node/correctness_suspect, and may never become a
 * merge parent. The evaluator is imported directly; the wiring through the
 * host-budget terminal path is exercised in the routing-suite style below.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { correctnessSuspectOfReport } from '../host/correctness-gate.js';

test('a fast-but-wrong report (rel_rms over threshold) is flagged', () => {
  const report = {
    success: true,
    metrics: [
      { name: 'latency_us', value: '1665' },
      { name: 'dQ rel_rms', value: '0.294' },
      { name: 'dQ cos', value: '0.967' },
    ],
  };
  const violations = correctnessSuspectOfReport(report, {});
  assert.ok(violations, 'must flag');
  const names = violations.map((v) => v.name).sort();
  assert.deepEqual(names, ['dQ cos', 'dQ rel_rms']);
});

test('a correct fast report passes the gate', () => {
  const report = {
    success: true,
    metrics: [
      { name: 'dQ rel_rms', value: '3e-4' },
      { name: 'dQ cos', value: '0.99999' },
      { name: 'speedup', value: '24.48x' },
    ],
  };
  assert.equal(correctnessSuspectOfReport(report, {}), null);
});

test('a failed report is never suspect (the gate only polices "success")', () => {
  const report = { success: false, metrics: [{ name: 'rel_rms', value: '1.0' }] };
  assert.equal(correctnessSuspectOfReport(report, {}), null);
});

test('"cost" metrics are not misread as cosine values', () => {
  const report = { success: true, metrics: [{ name: 'cost_usd', value: '0.5' }] };
  assert.equal(correctnessSuspectOfReport(report, {}), null);
});

test('project thresholds override the defaults', () => {
  const report = { success: true, metrics: [{ name: 'dQ rel_rms', value: '0.02' }] };
  assert.equal(correctnessSuspectOfReport(report, {}), null);
  const violations = correctnessSuspectOfReport(report, { relRmsMax: 0.01 });
  assert.ok(violations && violations.length === 1);
});
