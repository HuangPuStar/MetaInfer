/**
 * Proof-first deadline sweep contract guard.
 *
 * `sweepOverdueNodes` deliberately has no store-only fallback that can declare
 * an attempt clean without terminating it through the active Host runtime. It
 * must refuse missing/incomplete runtime objects, tick the active runtime
 * before sweeping ghost attempts, and return the ghost-sweep outcomes.
 *
 * Run: node scripts/deadline-sweep-selftest.mjs
 */
import { sweepOverdueNodes } from '../host/reconcile.js';

let failed = 0;
function check(name, condition, detail = '') {
  if (condition) console.log(`ok   ${name}`);
  else { failed += 1; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
}

const now = 1_000_000_000_000;

// 1. refuses store-only callers that do not provide an active runtime
{
  let threw = false;
  let message = '';
  try {
    await sweepOverdueNodes({ store: {}, kernel: {}, now });
  } catch (error) {
    threw = true;
    message = error?.message ?? '';
  }
  check('refuses store-only fallback without active runtime',
    threw && /active Host runtime is required/i.test(message),
    JSON.stringify({ threw, message }));
}

// 2. refuses incomplete runtime objects missing tick or sweepGhostAttempts
{
  let missingTick = false;
  let missingSweep = false;
  try { await sweepOverdueNodes({ runtime: { sweepGhostAttempts: async () => [] }, now }); } catch { missingTick = true; }
  try { await sweepOverdueNodes({ runtime: { tick: async () => {} }, now }); } catch { missingSweep = true; }
  check('refuses incomplete runtime missing tick or sweepGhostAttempts',
    missingTick && missingSweep,
    JSON.stringify({ missingTick, missingSweep }));
}

// 3. ticks active runtime before sweeping ghost attempts and forwards `now`
{
  const order = [];
  let sweptAt = null;
  const expected = [{ projectId: 'p1', nodeId: 'n-over', action: 'freed', idleMs: 60_000 }];
  const runtime = {
    async tick() { order.push('tick'); },
    async sweepGhostAttempts(ts) {
      order.push('sweepGhostAttempts');
      sweptAt = ts;
      return expected;
    },
  };
  const result = await sweepOverdueNodes({ runtime, now });
  check('calls runtime.tick before runtime.sweepGhostAttempts',
    order.join('->') === 'tick->sweepGhostAttempts',
    JSON.stringify(order));
  check('forwards explicit now timestamp to sweepGhostAttempts',
    sweptAt === now,
    JSON.stringify({ sweptAt, now }));
  check('returns ghost-sweep outcomes directly',
    result === expected,
    JSON.stringify(result));
}

// 4. propagates tick failures without running ghost sweep
{
  let sweepCalled = false;
  let caught = '';
  const runtime = {
    async tick() { throw new Error('tick_failed'); },
    async sweepGhostAttempts() { sweepCalled = true; return []; },
  };
  try {
    await sweepOverdueNodes({ runtime, now });
  } catch (error) {
    caught = error?.message ?? '';
  }
  check('propagates tick failure without invoking sweepGhostAttempts',
    caught === 'tick_failed' && !sweepCalled,
    JSON.stringify({ caught, sweepCalled }));
}

if (failed > 0) {
  console.log(`\ndeadline-sweep-selftest: ${failed} failed`);
  process.exit(1);
}
console.log('\ndeadline-sweep-selftest: all checks passed');
