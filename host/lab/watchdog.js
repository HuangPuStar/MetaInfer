/**
 * External Autonomous Watchdog manager.
 *
 * Manages one persistent, top-level, user-visible DSH conversation per project
 * (`project.watchdog.sessionId`, preset `lab-watchdog`) that continuously
 * supervises Full-Permission Autonomous mode outside the MetaInfer plugin:
 *
 *   - 1:1 per project: first autonomous+watchdog run creates a visible external
 *     DSH conversation (`[Watchdog] <project.name>`); subsequent autonomous runs
 *     on the same project reuse that exact conversation and history.
 *   - Model selection defaults to the project's default model and can be
 *     overridden at start time or switched live.
 *   - Event-driven + periodic supervision (low token cost):
 *       * During normal healthy execution the Watchdog finishes its turn and
 *         sleeps at zero LLM token cost while this Host companion supervisor
 *         monitors MetaInfer events deterministically.
 *       * Real problems (auto pauses, pending approvals/disputes, repeated
 *         failures or launch holds, observer stalls/starvation, and wall-clock
 *         wrap-up thresholds) push an immediate wakeup to the Watchdog.
 *       * Otherwise a routine check fires once every `checkIntervalMinutes`
 *         (default 10 minutes) of genuine quiet time.
 */
import { randomUUID } from 'node:crypto';
import { LabError } from '../git-engine.js';
import { cleanModelRef, resolveModelSelection, validateModelSelection } from '../models.js';
import { newSessionId } from '../store.js';
import { reportFault } from '../observability/faults.js';
import { effectiveDispute } from '../kernel/disputes.js';
import { hasUnsettledOwner } from '../autonomy.js';
import { hasActiveLease, hasPositiveResourcesHeld } from '../runtime/retry-lifecycle.js';
import { isDeferredNode } from '../kernel/runnable.js';

export const WATCHDOG_PRESET = 'lab-watchdog';
export const WATCHDOG_DEFAULT_WRAPUP_MINUTES = 30;
export const WATCHDOG_MIN_WRAPUP_MINUTES = 5;
export const WATCHDOG_MAX_WRAPUP_MINUTES = 240;
export const WATCHDOG_DEFAULT_CHECK_INTERVAL_MINUTES = 10;
export const WATCHDOG_MIN_CHECK_INTERVAL_MINUTES = 1;
export const WATCHDOG_MAX_CHECK_INTERVAL_MINUTES = 120;
export const WATCHDOG_CHECK_INTERVAL_MS = WATCHDOG_DEFAULT_CHECK_INTERVAL_MINUTES * 60_000;
export const WATCHDOG_WAIT_MIN_SECONDS = 0;
export const WATCHDOG_WAIT_MAX_SECONDS = 60;
export const WATCHDOG_WAIT_DEFAULT_SECONDS = 0;
const WATCHDOG_URGENT_COOLDOWN_MS = 20_000;
const WATCHDOG_FINAL_WRAPUP_MINUTES = 5;
const WATCHDOG_HEALTHY_BACKOFF_MAX_MULT = 3;
export const WATCHDOG_PAUSE_MAX_RETRIES = 2;
export const WATCHDOG_PAUSE_MAX_POST_DRAIN = 3;
export const WATCHDOG_PAUSE_SCAN_LIMIT = 4096;
const WATCHDOG_PAUSE_RETRY_MIN_MS = 60_000;
export const WATCHDOG_STOP_USAGE_FLUSH_TIMEOUT_MS = 1_500;
const SUCCESS_TURN_END_KINDS = Object.freeze(new Set(['completed', 'complete', 'done', 'ok']));
const TERMINAL_PAUSE_REASONS = Object.freeze(new Set([
  'goalReached',
  'goalPlateau',
  'goalInfeasible',
  'maxCycles',
  'maxWallClock',
  'maxTotalWallClock',
  'maxTokens',
  'maxCost',
  'idleLimit',
  'noProgress',
  'recoveryExhausted',
]));

/**
 * High-signal event types that justify returning early from an explicit
 * blocking `watchdog_wait(timeoutSeconds > 0)`. Routine 15s `node/activity`
 * heartbeats and background hygiene events are intentionally excluded so the
 * Watchdog never spins on heartbeats.
 */
export const WATCHDOG_SIGNIFICANT_EVENT_TYPES = Object.freeze(new Set([
  'auto/paused',
  'auto/stopped',
  'auto/tick_error',
  'auto/wait_timeout',
  'auto/goal_reached',
  'auto/goal_infeasible',
  'auto/goal_plateau',
  'auto/watchdog_wrapup',
  'auto/watchdog_guidance',
  'node/failed',
  'node/completed',
  'node/high_review_unreviewed',
  'dispute/opened',
  'dispute/reopened',
  'dispute/timed_out',
]));

export function isSignificantWatchdogEvent(event) {
  if (!event || typeof event !== 'object') return false;
  const type = typeof event.type === 'string' ? event.type : '';
  if (WATCHDOG_SIGNIFICANT_EVENT_TYPES.has(type)) return true;
  if (type === 'auto/waiting' && event.data?.reason === 'awaitingConfirmation') return true;
  return false;
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

/**
 * Normalize Watchdog start/update options.
 * Preserves existing `wrapUpMinutes` and `model` when omitted; explicit `null`
 * on `model` resets to "inherit project default model".
 */
export function normalizeWatchdogOptions(input, existing = null) {
  if (input === null || input === undefined || input === false) {
    return {
      enabled: false,
      model: existing?.model ?? null,
      wrapUpMinutes: clampInt(existing?.wrapUpMinutes, WATCHDOG_MIN_WRAPUP_MINUTES, WATCHDOG_MAX_WRAPUP_MINUTES, WATCHDOG_DEFAULT_WRAPUP_MINUTES),
    };
  }
  if (input === true) {
    return {
      enabled: true,
      model: existing?.model ?? null,
      wrapUpMinutes: clampInt(existing?.wrapUpMinutes, WATCHDOG_MIN_WRAPUP_MINUTES, WATCHDOG_MAX_WRAPUP_MINUTES, WATCHDOG_DEFAULT_WRAPUP_MINUTES),
    };
  }
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new LabError('bad_request', 'watchdog options must be an object or boolean', 400);
  }
  const enabled = input.enabled === true;
  let model = existing?.model ?? null;
  if (Object.prototype.hasOwnProperty.call(input, 'model')) {
    if (input.model === null || input.model === '') {
      model = null;
    } else {
      const cleaned = cleanModelRef(input.model);
      if (cleaned && ((cleaned.provider && !cleaned.model) || (!cleaned.provider && cleaned.model))) {
        throw new LabError('bad_request', 'watchdog.model requires both provider and model when specified', 400);
      }
      model = cleaned;
    }
  }
  const wrapUpMinutes = Object.prototype.hasOwnProperty.call(input, 'wrapUpMinutes') && input.wrapUpMinutes !== '' && input.wrapUpMinutes !== null
    ? clampInt(input.wrapUpMinutes, WATCHDOG_MIN_WRAPUP_MINUTES, WATCHDOG_MAX_WRAPUP_MINUTES, WATCHDOG_DEFAULT_WRAPUP_MINUTES)
    : clampInt(existing?.wrapUpMinutes, WATCHDOG_MIN_WRAPUP_MINUTES, WATCHDOG_MAX_WRAPUP_MINUTES, WATCHDOG_DEFAULT_WRAPUP_MINUTES);
  return { enabled, model, wrapUpMinutes };
}

function modelSummaryOf(selection) {
  if (!selection || typeof selection !== 'object') return null;
  const out = {
    ...(selection.profileId ? { profileId: selection.profileId } : {}),
    ...(selection.provider ? { provider: selection.provider } : {}),
    ...(selection.model ? { model: selection.model } : {}),
    ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
  };
  return Object.keys(out).length > 0 ? out : null;
}

function makeDshUserMessage(text, rpcPrefix = 'wd') {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text: String(text ?? '') })]),
    source: Object.freeze({ kind: 'user', rpcId: `${rpcPrefix}-${randomUUID()}` }),
  });
}

function isAgentRunning(agent) {
  if (!agent || typeof agent !== 'object') return false;
  // Official DSH ReactLoopAgent contract (`Agent.status`: 'idle' | 'running').
  if (agent.status === 'running') return true;
  if (agent.isRunning === true || agent.running === true) return true;
  if (agent.phase && typeof agent.phase === 'object' && agent.phase.kind && agent.phase.kind !== 'idle') {
    return true;
  }
  if (typeof agent.state === 'function') {
    try {
      const s = agent.state();
      if (s && typeof s === 'object' && (s.status === 'running' || s.running === true || (s.phase && s.phase !== 'idle'))) return true;
    } catch { /* ignore */ }
  }
  return false;
}

function hasPendingInbox(agent) {
  const inbox = agent?.inbox;
  if (!inbox || typeof inbox !== 'object') return false;
  return (Array.isArray(inbox.nextTurn) && inbox.nextTurn.length > 0)
    || (Array.isArray(inbox.nextStep) && inbox.nextStep.length > 0);
}

function lastSessionActivityAt(agent) {
  const session = agent?.session;
  if (!session || typeof session !== 'object') return 0;
  try {
    if (typeof session.seq === 'number' && session.seq > 0 && typeof session.eventAt === 'function') {
      const last = session.eventAt(session.seq - 1);
      if (Number.isFinite(Number(last?.time))) return Number(last.time);
    }
  } catch { /* ignore */ }
  return 0;
}

export function extractUserMessageRpcId(event) {
  if (!event || typeof event !== 'object') return '';
  const direct = event?.data?.source?.rpcId;
  if (typeof direct === 'string' && direct) return direct;
  const nested = event?.data?.message?.source?.rpcId;
  if (typeof nested === 'string' && nested) return nested;
  return '';
}

export function classifyTurnEnd(event) {
  if (!event || typeof event !== 'object' || event.type !== 'turn/end') return null;
  const data = event.data && typeof event.data === 'object' ? event.data : null;
  if (data?.error !== undefined && data.error !== null) return 'failed';
  if (data?.ok === false || data?.aborted === true || data?.interrupted === true) return 'failed';
  const rawReason = data?.reason;
  if (rawReason === undefined || rawReason === null) {
    if (data?.ok === true) return 'completed';
    const explicitStatus = typeof data?.status === 'string'
      ? data.status.trim().toLowerCase()
      : (typeof data?.outcome === 'string' ? data.outcome.trim().toLowerCase() : '');
    if (explicitStatus) {
      return SUCCESS_TURN_END_KINDS.has(explicitStatus) ? 'completed' : 'failed';
    }
    // Numbered DSH turn/end events MUST carry an explicit success reason or
    // status marker; fail closed (null -> 'pending') when missing so malformed
    // or truncated numbered events are never assumed completed. Unnumbered
    // legacy stub events retain backward-compatible `'completed'` fallback.
    if (turnNumberOf(event) !== null) return null;
    return 'completed';
  }
  if (typeof rawReason === 'string') {
    return SUCCESS_TURN_END_KINDS.has(rawReason.trim().toLowerCase()) ? 'completed' : 'failed';
  }
  if (typeof rawReason === 'object') {
    if (rawReason.error !== undefined && rawReason.error !== null) return 'failed';
    const kind = typeof rawReason.kind === 'string' ? rawReason.kind.trim().toLowerCase() : '';
    return SUCCESS_TURN_END_KINDS.has(kind) ? 'completed' : 'failed';
  }
  return 'failed';
}

function userMessageSourceKind(event) {
  if (!event || typeof event !== 'object') return '';
  const direct = event?.data?.source?.kind;
  if (typeof direct === 'string' && direct) return direct;
  const nested = event?.data?.message?.source?.kind;
  if (typeof nested === 'string' && nested) return nested;
  return '';
}

function isUserOrHostMessage(event) {
  if (!event || typeof event !== 'object' || event.type !== 'user/message') return false;
  const sourceKind = userMessageSourceKind(event);
  if (sourceKind && sourceKind !== 'user') return false;
  return true;
}

function turnNumberOf(event) {
  const n = event?.data?.turn;
  return Number.isSafeInteger(n) ? n : null;
}

function isInteractiveHumanEvent(ev, lastHostPromptAt) {
  if (!ev || typeof ev !== 'object') return false;
  const ts = Number(ev.time ?? NaN);
  if (ev.type === 'user/message') {
    const sourceKind = userMessageSourceKind(ev);
    // Real DSH 0.2.2-rc.5 injects system `user/message` events (`agent-instructions`,
    // `runtime-context`, `time-context`) without rpcId; only genuine user messages
    // (non-`wd-*`) represent interactive human chat.
    if (sourceKind && sourceKind !== 'user') return false;
    const rpcId = extractUserMessageRpcId(ev);
    if (!rpcId.startsWith('wd-')) {
      return !Number.isFinite(ts) || ts > lastHostPromptAt;
    }
    return false;
  }
  // Untyped test stubs or delayed user interaction well after Host's own prompt.
  if (!ev.type && Number.isFinite(ts) && ts > lastHostPromptAt + 60_000) return true;
  return false;
}

export function hasInteractiveWatchdogActivity(agent, lastHostPromptAt, cursorState = null) {
  const session = agent?.session;
  if (!session || typeof session !== 'object') return false;
  try {
    const seqLen = Number(session.seq ?? 0);
    if (!Number.isFinite(seqLen) || seqLen <= 0 || typeof session.eventAt !== 'function') return false;

    // Incremental cursor path: advance monotonically by `seq` so even >1,024
    // streaming/tool events after a human message never scroll past a fixed cap.
    if (cursorState && typeof cursorState === 'object') {
      const sid = typeof session.id === 'string' ? session.id : null;
      if (cursorState.sessionId !== sid || (cursorState.lastScannedSeq ?? 0) > seqLen) {
        cursorState.sessionId = sid;
        cursorState.lastScannedSeq = 0;
        cursorState.lastHumanTs = 0;
        cursorState.sawUntimedHumanAfterSeq = -1;
      }
      const start = Math.max(0, Math.trunc(cursorState.lastScannedSeq ?? 0));
      for (let i = start; i < seqLen; i += 1) {
        const ev = session.eventAt(i);
        if (!ev || typeof ev !== 'object') continue;
        const ts = Number(ev.time ?? NaN);
        if (ev.type === 'user/message') {
          const sourceKind = userMessageSourceKind(ev);
          if (sourceKind && sourceKind !== 'user') continue;
          const rpcId = extractUserMessageRpcId(ev);
          if (!rpcId.startsWith('wd-')) {
            if (Number.isFinite(ts)) {
              cursorState.lastHumanTs = Math.max(cursorState.lastHumanTs ?? 0, ts);
            } else {
              cursorState.sawUntimedHumanAfterSeq = i;
            }
          }
        } else if (!ev.type && Number.isFinite(ts) && ts > lastHostPromptAt + 60_000) {
          cursorState.lastHumanTs = Math.max(cursorState.lastHumanTs ?? 0, ts);
        }
      }
      cursorState.lastScannedSeq = seqLen;
      return (cursorState.lastHumanTs ?? 0) > lastHostPromptAt
        || (cursorState.sawUntimedHumanAfterSeq ?? -1) >= 0;
    }

    // Direct stateless scan: walk backwards without a fixed 1,024-event cap,
    // stopping as soon as event timestamps fall at/before `lastHostPromptAt`.
    for (let i = seqLen - 1; i >= 0; i -= 1) {
      const ev = session.eventAt(i);
      if (!ev || typeof ev !== 'object') continue;
      const ts = Number(ev.time ?? NaN);
      if (Number.isFinite(ts) && ts <= lastHostPromptAt) break;
      if (isInteractiveHumanEvent(ev, lastHostPromptAt)) return true;
    }
  } catch { /* ignore */ }
  return false;
}

/**
 * Inspect the Watchdog session event stream for the exact pause-notification
 * turn recorded in `prevPause`, correlated strictly by `rpcId` and DSH
 * `turn/start.data.turn` / `turn/end.data.turn`.
 *
 * Fail-closed guarantees:
 *   - Scan-window overflow, missing turn, duplicate `turn/start` or `turn/end`
 *     for the same turn number, intervening user/Host messages inside the turn,
 *     or missing target RPC in a real DSH event log return `'pending'` (never
 *     borrowing another turn's `turn/end`).
 *   - Forward `turn/start` lookup NEVER borrows a subsequent turn whose own
 *     `user/message` follows it or after substantive output already occurred.
 *   - If the pause turn fails (`error`/`aborted`/`blocked`/`max-tokens`/etc.)
 *     and Host later sends a wrap-up reminder whose turn completes cleanly,
 *     this function returns `'failed'` for the pause turn and NEVER mistakes
 *     the reminder's `turn/end(completed)` for pause inspection success.
 *   - Returns `'completed'` ONLY when the exact pause turn's `turn/end`
 *     finished cleanly.
 */
export function inspectPauseTurnOutcome(agent, prevPause) {
  const session = agent?.session;
  if (!session || typeof session !== 'object' || !prevPause || typeof prevPause !== 'object') return 'pending';
  try {
    const seqLen = Number(session.seq ?? 0);
    if (!Number.isFinite(seqLen) || seqLen <= 0 || typeof session.eventAt !== 'function') return 'pending';
    const beforeSeq = Number.isFinite(Number(prevPause.beforeSeq)) ? Math.max(0, Math.trunc(Number(prevPause.beforeSeq))) : 0;
    const postSeq = Number.isFinite(Number(prevPause.postSeq)) ? Math.max(beforeSeq, Math.trunc(Number(prevPause.postSeq))) : beforeSeq;
    // Fail closed if the log grew past our scan window since the wakeup was sent:
    // never risk borrowing a later turn's `turn/end` when the original wakeup may
    // have scrolled outside the scan window.
    if (seqLen - beforeSeq > WATCHDOG_PAUSE_SCAN_LIMIT) return 'pending';
    const scanStart = Math.max(0, Math.min(beforeSeq, seqLen - 1));
    const events = [];
    for (let i = scanStart; i < seqLen; i += 1) {
      const ev = session.eventAt(i);
      if (ev && typeof ev === 'object') events.push({ idx: i, ev });
    }
    if (events.length === 0) return 'pending';

    const targetRpcId = typeof prevPause.rpcId === 'string' && prevPause.rpcId ? prevPause.rpcId : '';

    // 1. Exact rpcId correlation for Host's pause wakeup `user/message`.
    let wakeupPos = -1;
    if (targetRpcId) {
      const rpcMatches = [];
      for (let k = 0; k < events.length; k += 1) {
        const { ev } = events[k];
        if (ev.type === 'user/message' && extractUserMessageRpcId(ev) === targetRpcId) {
          rpcMatches.push(k);
        }
      }
      if (rpcMatches.length > 1) return 'pending'; // ambiguous duplicate rpcId -> fail closed
      if (rpcMatches.length === 1) wakeupPos = rpcMatches[0];
    }

    // 2. When rpcId was omitted (legacy callers only), match a unique new `wd-*`
    //    `user/message` at/after `beforeSeq`. When rpcId WAS provided but not
    //    found, NEVER silently fall back to a different `wd-*` message (e.g. a
    //    subsequent wrap-up reminder).
    if (wakeupPos < 0 && !targetRpcId) {
      const wdMatches = [];
      for (let k = 0; k < events.length; k += 1) {
        const { idx, ev } = events[k];
        if (ev.type !== 'user/message') continue;
        const rpcId = extractUserMessageRpcId(ev);
        if (!rpcId.startsWith('wd-')) continue;
        const ts = Number(ev.time ?? NaN);
        const isNewStubTime = seqLen <= beforeSeq
          && Number.isFinite(ts)
          && ts > prevPause.at
          && ts > Number(prevPause.beforeLastEventTime ?? 0);
        if (idx >= beforeSeq || isNewStubTime) {
          wdMatches.push(k);
        }
      }
      if (wdMatches.length > 1) return 'pending';
      if (wdMatches.length === 1) wakeupPos = wdMatches[0];
    }

    if (wakeupPos >= 0) {
      const wakeupIdx = events[wakeupPos].idx;
      // Determine the exact DSH turn number owning `wakeupPos`:
      // Real DSH 0.2.2-rc.5 emits `turn/start { turn: T }` BEFORE `user/message`.
      let targetTurn = null;
      let targetTurnStartIdx = -1;
      const backFloor = Math.max(0, wakeupIdx - 32);
      for (let i = wakeupIdx - 1; i >= backFloor; i -= 1) {
        const ev = session.eventAt(i);
        if (!ev || typeof ev !== 'object') continue;
        if (ev.type === 'turn/end' || isUserOrHostMessage(ev)) break;
        if (ev.type === 'turn/start') {
          targetTurn = turnNumberOf(ev);
          targetTurnStartIdx = i;
          break;
        }
      }
      // Some mocks emit `user/message` IMMEDIATELY BEFORE `turn/start { turn: T }`.
      // Only accept a forward `turn/start` if ZERO substantive turn output
      // (`assistant/*`, `tool/*`, `turn/end`, `user/message`) appeared before it
      // AND no other `user/message` follows it inside that turn (which would
      // mean the forward `turn/start` actually opened the NEXT turn!).
      if (targetTurn === null && targetTurnStartIdx < 0) {
        for (let k = wakeupPos + 1; k < events.length; k += 1) {
          const { idx, ev } = events[k];
          if (ev.type === 'turn/end' || isUserOrHostMessage(ev)) break;
          if (ev.type === 'turn/start') {
            const candidateTurn = turnNumberOf(ev);
            if (candidateTurn === null) return 'pending';
            // Verify the forward `turn/start` is not immediately starting a new
            // turn owned by a subsequent user/Host message (real DSH ordering).
            let ownedByNextUserMsg = false;
            for (let m = k + 1; m < events.length; m += 1) {
              const nextEv = events[m].ev;
              if (nextEv.type === 'turn/end' && turnNumberOf(nextEv) === candidateTurn) break;
              if (nextEv.type === 'turn/start') break;
              if (isUserOrHostMessage(nextEv)) {
                ownedByNextUserMsg = true;
                break;
              }
            }
            if (ownedByNextUserMsg) return 'pending';
            targetTurn = candidateTurn;
            targetTurnStartIdx = idx;
            break;
          }
          // Stop forward search as soon as real turn output begins (meaning this
          // turn had no `turn/start` — any later `turn/start` belongs to another turn).
          if (typeof ev.type === 'string' && (ev.type.startsWith('assistant/') || ev.type.startsWith('tool/'))) {
            break;
          }
        }
      }

      if (targetTurn !== null) {
        // Guard against duplicate `turn/start` with the same `targetTurn` number
        // across the visible window (ambiguous turn numbering -> fail closed).
        let startMatches = 0;
        const startCheckFloor = Math.max(0, Math.min(scanStart, targetTurnStartIdx >= 0 ? targetTurnStartIdx : scanStart) - 32);
        for (let i = startCheckFloor; i < seqLen; i += 1) {
          const ev = session.eventAt(i);
          if (ev && ev.type === 'turn/start' && turnNumberOf(ev) === targetTurn) {
            startMatches += 1;
          }
        }
        if (startMatches !== 1) return 'pending';

        const matchingEnds = [];
        for (let k = wakeupPos + 1; k < events.length; k += 1) {
          const { idx, ev } = events[k];
          if (ev.type === 'turn/end' && turnNumberOf(ev) === targetTurn) {
            matchingEnds.push({ idx, ev });
          }
        }
        if (matchingEnds.length !== 1) return 'pending';
        const endIdx = matchingEnds[0].idx;
        // Guard against intervening user/Host messages injected inside the same
        // turn span `[targetTurnStartIdx..endIdx]`.
        const spanStart = targetTurnStartIdx >= 0 ? targetTurnStartIdx : wakeupIdx;
        for (let i = spanStart; i < endIdx; i += 1) {
          if (i === wakeupIdx) continue;
          const ev = session.eventAt(i);
          if (isUserOrHostMessage(ev)) return 'pending';
        }
        return classifyTurnEnd(matchingEnds[0].ev) ?? 'pending';
      }

      // Fallback when session omits `turn/start` turn numbers: accept ONLY the
      // immediate unnumbered `turn/end` for this wakeup before any subsequent
      // user/Host message or new `turn/start`. If a numbered `turn/end` appears
      // without a correlated `turn/start`, fail closed (`'pending'`).
      for (let k = wakeupPos + 1; k < events.length; k += 1) {
        const { ev } = events[k];
        if (ev.type === 'turn/start' || isUserOrHostMessage(ev)) return 'pending';
        if (ev.type === 'turn/end') {
          if (turnNumberOf(ev) !== null) return 'pending';
          return classifyTurnEnd(ev) ?? 'pending';
        }
      }
      return 'pending';
    }

    // 3. Minimal stub fallback when `followup()` does not append `user/message`
    //    into `session.eventAt`. If ANY numbered turn event, `turn/start`, or
    //    user/Host `user/message` exists in `[beforeSeq..]`, this is a structured
    //    stream missing the target RPC wakeup -> fail closed (`'pending'`).
    const hasStructuredOrOtherTurn = events.some(({ idx, ev }) => {
      if (turnNumberOf(ev) !== null) return true;
      if (ev.type === 'turn/start') return true;
      if (!isUserOrHostMessage(ev)) return false;
      const ts = Number(ev.time ?? NaN);
      return idx >= beforeSeq || (seqLen <= beforeSeq && Number.isFinite(ts) && ts > prevPause.at);
    });
    if (hasStructuredOrOtherTurn) return 'pending';

    // Accept ONLY the first strictly new unnumbered `turn/end` (never skip a
    // failed turn to read a later completed turn).
    let firstNewTurnEnd = null;
    for (const { idx, ev } of events) {
      if (ev.type !== 'turn/end') continue;
      const ts = Number(ev.time ?? NaN);
      const isNewSeq = idx >= postSeq;
      const isNewStubTime = Number.isFinite(ts)
        && ts > prevPause.at
        && ts > Number(prevPause.beforeLastEventTime ?? 0);
      if (isNewSeq || isNewStubTime) {
        firstNewTurnEnd = ev;
        break;
      }
    }
    if (!firstNewTurnEnd) return 'pending';
    return classifyTurnEnd(firstNewTurnEnd) ?? 'pending';
  } catch { /* ignore */ }
  return 'pending';
}

function hasResidualGpuJobResources(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.termination?.verifiedClean === false
    || node.cleanup?.verifiedClean === false
    || node.hostBudgetCleanup?.verifiedClean === false
    || node.gpuJob?.killSurvived === true
    || node.gpuJob?.releaseUnconfirmed === true) {
    return true;
  }
  if (hasActiveLease(node.lease)) return true;
  if (hasPositiveResourcesHeld(node.resourcesHeld)) return true;
  return false;
}

export function hasUnsettledWatchdogWork(project, nodes, now = Date.now()) {
  const list = Array.isArray(nodes) ? nodes : [];
  for (const n of list) {
    if (!n || n.archivedAt) continue;
    // Check unsettled host ownership FIRST for ALL non-archived nodes,
    // including terminal (failed/cancelled/completed) `gpu_job` children.
    if (hasUnsettledOwner(n)) return true;
    if (n.kind === 'gpu_job') {
      if (n.status === 'running' || n.status === 'planned' || hasResidualGpuJobResources(n)) return true;
      continue;
    }
    if (n.status === 'running') return true;
    if (n.status === 'planned' && !isDeferredNode(n)) return true;
    if (n.status === 'proposed' || Boolean(n.pendingHighReview)) return true;
  }
  const disputes = Array.isArray(project?.disputes) ? project.disputes : [];
  for (const record of disputes) {
    if (effectiveDispute(record, now).status === 'pending') return true;
  }
  return false;
}

/**
 * Compact deterministic digest of every non-archived node's lifecycle &
 * settlement state. Used to detect work that started and finished during a
 * Watchdog busy turn (or between ticks / during stopWatchdog flush) so Host
 * never skips post-drain re-verification.
 */
function nodeSettlementDigest(nodes) {
  const rows = [];
  for (const n of Array.isArray(nodes) ? nodes : []) {
    if (!n || n.archivedAt) continue;
    rows.push([
      n.id ?? '',
      n.kind ?? 'experiment',
      n.status ?? '',
      n.currentAttempt ?? 0,
      n.timestamps?.startedAt ?? 0,
      n.timestamps?.completedAt ?? 0,
      n.git?.headCommit ?? '',
      n.report?.success === true ? 1 : (n.report?.success === false ? 0 : -1),
      n.error?.code ?? '',
      n.gpuJob?.status ?? '',
      n.termination?.verifiedClean === false ? 'tu' : 'tc',
      n.cleanup?.verifiedClean === false ? 'cu' : 'cc',
      n.hostBudgetCleanup?.verifiedClean === false ? 'hu' : 'hc',
      hasActiveLease(n.lease) ? 'la' : 'lc',
      hasPositiveResourcesHeld(n.resourcesHeld) ? 'ra' : 'rc',
      n.priority?.class ?? '',
    ].join(':'));
  }
  rows.sort();
  return rows.join('|');
}

function pauseNotificationKey(autoStatus, fallbackGeneration = null) {
  const pauseReason = autoStatus?.pauseReason || 'paused';
  const lastPauseAt = autoStatus?.lastPauseAt ?? 0;
  const generation = autoStatus?.startedAt ?? fallbackGeneration ?? 0;
  return `paused:${pauseReason}:${lastPauseAt}:${generation}`;
}

function watchdogTitleFor(project) {
  const name = typeof project?.name === 'string' && project.name.trim() ? project.name.trim() : project?.id || 'Project';
  return `[Watchdog] ${name}`.slice(0, 120);
}

export function createWatchdogManager({
  ctx,
  store,
  kernel,
  auto,
  requireProject,
  commitProjectFields,
  observerSnapshot,
  waitForEvents,
  recordSessionUsage = null,
  checkIntervalMs = undefined,
  reengageIdleMs = undefined,
  urgentCooldownMs = WATCHDOG_URGENT_COOLDOWN_MS,
  tickIntervalMs = 15_000,
  stopUsageFlushTimeoutMs = WATCHDOG_STOP_USAGE_FLUSH_TIMEOUT_MS,
}) {
  const effectiveCheckIntervalMs = Number.isFinite(Number(checkIntervalMs))
    ? Math.max(1_000, Math.trunc(Number(checkIntervalMs)))
    : (Number.isFinite(Number(reengageIdleMs))
      ? Math.max(1_000, Math.trunc(Number(reengageIdleMs)))
      : WATCHDOG_CHECK_INTERVAL_MS);
  const effectiveStopUsageFlushTimeoutMs = Number.isFinite(Number(stopUsageFlushTimeoutMs)) && Number(stopUsageFlushTimeoutMs) > 0
    ? Math.trunc(Number(stopUsageFlushTimeoutMs))
    : WATCHDOG_STOP_USAGE_FLUSH_TIMEOUT_MS;
  const checkIntervalMinutes = Math.max(1, Math.round(effectiveCheckIntervalMs / 60_000));
  const sessionLocks = new Map(); // projectId -> Promise
  const lastPromptAt = new Map(); // projectId -> epoch ms
  const lastUrgentKey = new Map(); // projectId -> { key, at }
  const notifiedIssueKeys = new Map(); // projectId -> Set<string>
  const baselineFailureIds = new Map(); // projectId -> Set<string>
  const healthyScheduledStreak = new Map(); // projectId -> consecutive healthy scheduled checks
  const notifiedTerminalPause = new Map(); // projectId -> { key, at }
  const lifecycleRev = new Map(); // projectId -> monotonic lifecycle revision
  const startRev = new Map(); // projectId -> monotonic revision bumped ONLY by startWatchdog
  const stoppingFence = new Map(); // projectId -> active synchronous stop fence refcount
  const interactiveScanState = new Map(); // projectId -> { sessionId, lastScannedSeq, lastHumanTs, sawUntimedHumanAfterSeq }
  let timer = null;
  let unsubscribeAuto = null;
  let disposed = false;

  const getLifecycleRev = (projectId) => lifecycleRev.get(projectId) ?? 0;
  const bumpLifecycleRev = (projectId) => {
    const next = getLifecycleRev(projectId) + 1;
    lifecycleRev.set(projectId, next);
    return next;
  };
  const getStartRev = (projectId) => startRev.get(projectId) ?? 0;
  const bumpStartRev = (projectId) => {
    const next = getStartRev(projectId) + 1;
    startRev.set(projectId, next);
    return next;
  };
  const isStopping = (projectId) => (stoppingFence.get(projectId) ?? 0) > 0;
  const acquireStoppingFence = (projectId) => {
    stoppingFence.set(projectId, (stoppingFence.get(projectId) ?? 0) + 1);
  };
  const releaseStoppingFence = (projectId) => {
    const cur = stoppingFence.get(projectId) ?? 0;
    if (cur <= 1) stoppingFence.delete(projectId);
    else stoppingFence.set(projectId, cur - 1);
  };

  function safeCancelAgent(live, cause, faultOp = 'lab/watchdog.cancelAgent') {
    if (!live || typeof live.cancel !== 'function') return false;
    try {
      const res = live.cancel(cause);
      if (res && typeof res.then === 'function') {
        res.catch((fault) => reportFault(faultOp, fault));
      }
      return true;
    } catch (fault) {
      reportFault(faultOp, fault);
      return false;
    }
  }

  function failedNodeIdsOf(projectId) {
    return new Set(
      store.listNodes(projectId)
        .filter((n) => n && !n.archivedAt && n.kind !== 'gpu_job' && (n.status === 'failed' || (n.status === 'completed' && n.report?.success === false)))
        .map((n) => n.id),
    );
  }

  function resetIssueTracking(projectId) {
    lastUrgentKey.delete(projectId);
    notifiedIssueKeys.set(projectId, new Set());
    baselineFailureIds.set(projectId, failedNodeIdsOf(projectId));
    healthyScheduledStreak.set(projectId, 0);
    notifiedTerminalPause.delete(projectId);
    interactiveScanState.delete(projectId);
  }

  function hasNotifiedIssue(projectId, key) {
    return notifiedIssueKeys.get(projectId)?.has(key) === true;
  }

  function markIssueNotified(projectId, key) {
    if (!notifiedIssueKeys.has(projectId)) notifiedIssueKeys.set(projectId, new Set());
    notifiedIssueKeys.get(projectId).add(key);
  }

  async function withSessionLock(projectId, fn) {
    const prior = sessionLocks.get(projectId) ?? Promise.resolve();
    const task = prior.catch(() => {}).then(fn);
    sessionLocks.set(projectId, task);
    try {
      return await task;
    } finally {
      if (sessionLocks.get(projectId) === task) sessionLocks.delete(projectId);
    }
  }

  async function resolveWatchdogSelection(project, overrideModel = null) {
    const raw = overrideModel
      ? resolveModelSelection(ctx, project, { model: overrideModel }, 'worker')
      : resolveModelSelection(ctx, project, null, 'worker');
    if (raw.provider && raw.model && ctx?.llm) {
      return validateModelSelection(ctx, project, raw);
    }
    return raw;
  }

  function toAgentOptions(selection) {
    return {
      ...(selection?.provider ? { provider: selection.provider } : {}),
      ...(selection?.model ? { model: selection.model } : {}),
      ...(selection?.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
    };
  }

  async function attachToWorkspace(project, sessionId) {
    const registry = typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : ctx?.workspaceRegistry;
    if (!registry || typeof registry.list !== 'function') return;
    try {
      const workspaces = registry.list();
      if (!Array.isArray(workspaces) || workspaces.length === 0) return;
      const repoPath = project?.repo?.path;
      const already = workspaces.find((ws) => Array.isArray(ws?.sessionIds) && ws.sessionIds.includes(sessionId));
      if (already) return;
      const target = (repoPath && workspaces.find((ws) => ws?.path === repoPath)) || workspaces[0];
      if (target && typeof target.attachSession === 'function') {
        await target.attachSession(sessionId);
      }
    } catch (fault) {
      reportFault('lab/watchdog.attachToWorkspace', fault);
    }
  }

  function renameWatchdogSession(agent, project) {
    const titles = typeof ctx?.get === 'function' ? ctx.get('sessionTitle') : ctx?.sessionTitle;
    if (!titles || typeof titles.rename !== 'function' || !agent?.session) return;
    try {
      titles.rename(agent.session, watchdogTitleFor(project));
    } catch (fault) {
      reportFault('lab/watchdog.rename', fault);
    }
  }

  function applyLiveModel(agent, selection) {
    if (!agent?.model || typeof agent.model.select !== 'function') return false;
    if (!selection?.provider || !selection?.model) return false;
    try {
      agent.model.select({
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      });
      return true;
    } catch (fault) {
      reportFault('lab/watchdog.applyLiveModel', fault);
      return false;
    }
  }

  async function mountWatchdogPreset(agentCtx) {
    if (typeof ctx?.agentPresets?.mount === 'function') {
      await ctx.agentPresets.mount(agentCtx, WATCHDOG_PRESET);
    }
  }

  /**
   * Ensure the project's single external top-level DSH Watchdog conversation
   * exists and is loaded. Reuses `project.watchdog.sessionId` whenever present.
   */
  async function ensureWatchdogSession(projectId, options = {}) {
    const expectedRev = options.expectedRev;
    const forceEnable = options.forceEnable === true;
    if (disposed || isStopping(projectId)) {
      const cur = store.getProject(projectId);
      return { agent: null, sessionId: cur?.watchdog?.sessionId ?? null, reused: true, watchdog: cur?.watchdog ?? null, selection: null, stale: true };
    }
    return withSessionLock(projectId, async () => {
      const effectiveExpectedRev = expectedRev !== undefined ? expectedRev : getLifecycleRev(projectId);
      if (disposed || isStopping(projectId) || getLifecycleRev(projectId) !== effectiveExpectedRev) {
        const cur = store.getProject(projectId);
        return { agent: null, sessionId: cur?.watchdog?.sessionId ?? null, reused: true, watchdog: cur?.watchdog ?? null, selection: null, stale: true };
      }
      const project = requireProject(projectId);
      const existing = project.watchdog && typeof project.watchdog === 'object' ? project.watchdog : null;
      if (!forceEnable && (options.requireEnabled === true || options.watchdog?.enabled === true) && existing?.enabled === false) {
        return { agent: null, sessionId: existing.sessionId ?? null, reused: true, watchdog: existing, selection: null, stale: true };
      }
      const normalized = normalizeWatchdogOptions(
        options.watchdog !== undefined ? options.watchdog : { ...(existing ?? {}), enabled: options.enabled ?? existing?.enabled ?? true },
        existing,
      );
      const selection = await resolveWatchdogSelection(project, normalized.model);
      if (disposed || isStopping(projectId) || getLifecycleRev(projectId) !== effectiveExpectedRev) {
        const cur = store.getProject(projectId);
        return { agent: null, sessionId: cur?.watchdog?.sessionId ?? null, reused: true, watchdog: cur?.watchdog ?? null, selection: null, stale: true };
      }
      const agentOptions = toAgentOptions(selection);
      const title = watchdogTitleFor(project);

      let sessionId = typeof existing?.sessionId === 'string' && existing.sessionId.trim()
        ? existing.sessionId.trim()
        : null;
      let agent = null;
      let reused = false;

      if (sessionId) {
        agent = typeof ctx?.agents?.get === 'function' ? (ctx.agents.get(sessionId)?.agent ?? ctx.agents.get(sessionId) ?? null) : null;
        if (agent) {
          reused = true;
          applyLiveModel(agent, selection);
        } else if (typeof ctx?.agents?.resume === 'function') {
          try {
            const handle = await ctx.agents.resume({
              resumeSessionId: sessionId,
              agentOptions,
              setup: mountWatchdogPreset,
            });
            agent = handle?.agent ?? handle ?? null;
            if (agent) {
              reused = true;
              applyLiveModel(agent, selection);
            }
          } catch (fault) {
            // If DSH's own session controller concurrently resumed this same
            // Watchdog conversation (e.g. user clicked it in the sidebar),
            // reuse the live agent rather than splitting into a second session.
            const raced = typeof ctx?.agents?.get === 'function'
              ? (ctx.agents.get(sessionId)?.agent ?? ctx.agents.get(sessionId) ?? null)
              : null;
            if (raced) {
              agent = raced;
              reused = true;
              applyLiveModel(agent, selection);
            } else if (fault && typeof fault === 'object' && fault.name === 'SessionAlreadyOwnedError') {
              throw new LabError('watchdog_busy', `Watchdog session "${sessionId}" is currently being resumed by another handler; retry shortly`, 409);
            } else {
              reportFault('lab/watchdog.resume', fault);
              sessionId = null;
              agent = null;
            }
          }
        }
      }

      if (disposed || isStopping(projectId) || getLifecycleRev(projectId) !== effectiveExpectedRev) {
        const cur = store.getProject(projectId);
        return { agent: null, sessionId: cur?.watchdog?.sessionId ?? null, reused: true, watchdog: cur?.watchdog ?? null, selection: null, stale: true };
      }

      if (!agent) {
        if (typeof ctx?.agents?.create !== 'function') {
          throw new LabError('unavailable', 'DSH agents service is unavailable; cannot start external Watchdog conversation', 503);
        }
        sessionId = newSessionId();
        const handle = await ctx.agents.create({
          sessionId,
          // Top-level external DSH conversation (intentionally NO origin:'subagent' and NO parentSession)
          // so it appears in DSH's main sidebar outside the MetaInfer plugin.
          // Project binding is persisted durably on `project.watchdog.sessionId`
          // in MetaInfer's store because DSH SessionHeader only retains fixed fields.
          meta: {
            cwd: project.repo?.path,
            agentPreset: WATCHDOG_PRESET,
          },
          agentOptions,
          setup: mountWatchdogPreset,
        });
        agent = handle?.agent ?? handle;
        reused = false;
        if (disposed || isStopping(projectId) || getLifecycleRev(projectId) !== effectiveExpectedRev) {
          safeCancelAgent(agent, { kind: 'hook', reason: 'watchdog_stopped:stale_create' }, 'lab/watchdog.cancelOrphan');
          const cur = store.getProject(projectId);
          return { agent: null, sessionId: cur?.watchdog?.sessionId ?? null, reused: false, watchdog: cur?.watchdog ?? null, selection: null, stale: true };
        }
        renameWatchdogSession(agent, project);
      }

      await attachToWorkspace(project, sessionId);

      const autoStatus = auto?.statusOf?.(projectId) ?? null;
      const explicitModelProvided = options.watchdog?.model !== undefined;
      const explicitWrapUpProvided = options.watchdog?.wrapUpMinutes !== undefined;
      const existingModelKey = JSON.stringify(existing?.model ?? null);
      let committedWatchdog = null;
      let stale = false;
      await store.withProjectLock(projectId, async () => {
        const locked = store.getProject(projectId);
        const revChanged = getLifecycleRev(projectId) !== effectiveExpectedRev;
        const stoppedDuringAwait = !forceEnable && (options.requireEnabled === true || normalized.enabled === true) && locked?.watchdog?.enabled === false;
        if (disposed || isStopping(projectId) || revChanged || stoppedDuringAwait || !locked) {
          stale = true;
          committedWatchdog = locked?.watchdog ?? null;
          return;
        }
        const current = locked.watchdog && typeof locked.watchdog === 'object' ? locked.watchdog : null;
        const commitNow = Date.now();
        const concurrentModelUpdate = !explicitModelProvided
          && current !== null
          && JSON.stringify(current.model ?? null) !== existingModelKey;
        const nextWatchdog = {
          ...(current ?? {}),
          sessionId,
          title,
          enabled: forceEnable ? normalized.enabled : (current?.enabled ?? normalized.enabled),
          model: concurrentModelUpdate ? current.model : normalized.model,
          resolvedModel: concurrentModelUpdate ? (current.resolvedModel ?? modelSummaryOf(selection)) : modelSummaryOf(selection),
          wrapUpMinutes: explicitWrapUpProvided ? normalized.wrapUpMinutes : (current?.wrapUpMinutes ?? normalized.wrapUpMinutes),
          wrapUpNotifiedWindow: current?.wrapUpNotifiedWindow ?? null,
          finalWrapUpNotifiedWindow: current?.finalWrapUpNotifiedWindow ?? null,
          createdAt: current?.createdAt ?? existing?.createdAt ?? commitNow,
          updatedAt: commitNow,
          lastStartedAt: (forceEnable && normalized.enabled)
            ? commitNow
            : (current?.lastStartedAt ?? (normalized.enabled ? commitNow : null)),
          lastAutoGeneration: autoStatus?.startedAt ?? current?.lastAutoGeneration ?? existing?.lastAutoGeneration ?? null,
        };
        await commitProjectFields(projectId, { watchdog: nextWatchdog });
        committedWatchdog = nextWatchdog;
      });
      if (stale && !reused && agent) {
        safeCancelAgent(agent, { kind: 'hook', reason: 'watchdog_stopped:stale_create' }, 'lab/watchdog.cancelOrphan');
      }

      return { agent: stale ? null : agent, sessionId, reused, watchdog: committedWatchdog, selection, stale };
    });
  }

  function buildWallBudgetView(projectId, now = Date.now()) {
    const project = requireProject(projectId);
    const wd = project.watchdog && typeof project.watchdog === 'object' ? project.watchdog : null;
    const wrapUpMinutes = clampInt(wd?.wrapUpMinutes, WATCHDOG_MIN_WRAPUP_MINUTES, WATCHDOG_MAX_WRAPUP_MINUTES, WATCHDOG_DEFAULT_WRAPUP_MINUTES);
    const raw = auto?.wallBudgetStatus ? auto.wallBudgetStatus(projectId, now) : { configured: false };
    if (!raw?.configured) {
      return {
        configured: false,
        wrapUpMinutes,
        inWrapUpWindow: false,
        wrapUpActive: project.autoState?.autonomy?.watchdogGuidance?.wrapUp === true,
      };
    }
    const remainingMinutes = Math.max(0, Math.round((raw.remainingWallMs ?? 0) / 60_000));
    const elapsedMinutes = Math.max(0, Math.round((raw.elapsedWallMs ?? 0) / 60_000));
    const maxWallClockMinutes = Math.max(0, Math.round((raw.maxWallClockMs ?? 0) / 60_000));
    const inWrapUpWindow = (raw.remainingWallMs ?? Infinity) <= wrapUpMinutes * 60_000;
    return {
      configured: true,
      limitingBudget: raw.limitingBudget ?? 'window',
      maxWallClockMs: raw.maxWallClockMs,
      elapsedWallMs: raw.elapsedWallMs,
      remainingWallMs: raw.remainingWallMs,
      remainingRatio: Number((raw.remainingRatio ?? 0).toFixed(3)),
      ...(Number.isFinite(Number(raw.totalMaxWallClockMs)) ? {
        totalMaxWallClockMs: raw.totalMaxWallClockMs,
        totalElapsedWallMs: raw.totalElapsedWallMs,
        totalRemainingWallMs: raw.totalRemainingWallMs,
      } : {}),
      maxWallClockMinutes,
      elapsedMinutes,
      remainingMinutes,
      wrapUpMinutes,
      inWrapUpWindow,
      wrapUpActive: project.autoState?.autonomy?.watchdogGuidance?.wrapUp === true,
    };
  }

  function buildWatchdogStateView(projectId, now = Date.now()) {
    const project = requireProject(projectId);
    const nodes = store.listNodes(projectId).filter((n) => n && !n.archivedAt && n.kind !== 'gpu_job');
    const autoStatus = auto?.statusOf?.(projectId) ?? { status: 'off', strategy: 'standard', pauseReason: null };
    const autonomy = autoStatus.autonomy ?? project.autoState?.autonomy ?? null;
    const wallBudget = buildWallBudgetView(projectId, now);
    const wd = project.watchdog && typeof project.watchdog === 'object' ? project.watchdog : null;
    const runningNodes = nodes
      .filter((n) => n.status === 'running')
      .map((n) => {
        const startedAt = Number(n.timestamps?.startedAt ?? 0);
        const lastActivity = Math.max(Number(n.timestamps?.lastActivityAt ?? 0), startedAt);
        const deadlineAt = Number(n.deadlineAt ?? 0);
        return {
          id: n.id,
          title: String(n.title ?? '').slice(0, 120),
          elapsedMinutes: startedAt > 0 ? Math.max(0, Math.round((now - startedAt) / 60_000)) : 0,
          idleMinutes: lastActivity > 0 ? Math.max(0, Math.round((now - lastActivity) / 60_000)) : 0,
          deadlineInMinutes: deadlineAt > 0 ? Math.round((deadlineAt - now) / 60_000) : null,
        };
      });
    const plannedNodes = nodes
      .filter((n) => n.status === 'planned' && !isDeferredNode(n))
      .slice(0, 12)
      .map((n) => ({
        id: n.id,
        title: String(n.title ?? '').slice(0, 120),
        parentId: n.parentId ?? null,
      }));
    const pendingProposals = nodes
      .filter((n) => n.status === 'proposed' || Boolean(n.pendingHighReview))
      .slice(0, 12)
      .map((n) => ({
        id: n.id,
        title: String(n.title ?? '').slice(0, 120),
        status: n.status,
        parentId: n.parentId ?? null,
        parentIds: Array.isArray(n.parentIds) ? n.parentIds : undefined,
        pendingHighReview: Boolean(n.pendingHighReview),
        risk: n.proposal?.risk ?? null,
      }));
    const recentFailures = nodes
      .filter((n) => n.status === 'failed' || (n.status === 'completed' && n.report?.success === false))
      .sort((a, b) => Number(b.timestamps?.completedAt ?? b.timestamps?.updatedAt ?? 0) - Number(a.timestamps?.completedAt ?? a.timestamps?.updatedAt ?? 0))
      .slice(0, 5)
      .map((n) => ({
        id: n.id,
        title: String(n.title ?? '').slice(0, 120),
        error: String(n.error?.message ?? n.report?.summary ?? '').slice(0, 240),
        errorCode: n.error?.code ?? null,
      }));
    const openDisputes = (Array.isArray(project.disputes) ? project.disputes : [])
      .map((record) => effectiveDispute(record, now))
      .filter((record) => record.status === 'pending')
      .slice(0, 8)
      .map((record) => ({ id: record.id, type: record.type, authority: record.authority, deadlineAt: record.deadlineAt }));
    const autoOff = autoStatus.status === 'off' || autoStatus.status === 'stopped';
    const shouldStopWatching = autoOff || wd?.enabled === false;
    return {
      ok: true,
      projectId: project.id,
      projectName: project.name,
      goal: autonomy?.goal || project.brief || '',
      goalPolicy: autonomy?.goalPolicy || 'stop',
      goalReached: autonomy?.goalReached === true,
      bestNodeId: autonomy?.bestNodeId ?? null,
      watchdogGuidance: autonomy?.watchdogGuidance ?? null,
      autoStatus: {
        status: autoStatus.status,
        strategy: autoStatus.strategy,
        pauseReason: autoStatus.pauseReason ?? null,
        pauseNote: autoStatus.pauseNote ?? null,
        cycles: autoStatus.cycles ?? 0,
        idleStreak: autoStatus.idleStreak ?? 0,
        errorStreak: autoStatus.errorStreak ?? 0,
        recoveries: autonomy?.recoveries ?? 0,
        maxRecoveries: autonomy?.maxRecoveries ?? 0,
      },
      wallBudget,
      runningNodes,
      plannedNodes,
      pendingProposals,
      openDisputes,
      recentFailures,
      shouldStopWatching,
    };
  }

  function hasImmediateAttention(view) {
    if (view.shouldStopWatching) return true;
    if (view.autoStatus.status === 'paused') return true;
    if (view.pendingProposals.length > 0 || view.openDisputes.length > 0) return true;
    if (view.wallBudget.inWrapUpWindow && !view.wallBudget.wrapUpActive) return true;
    return false;
  }

  /**
   * Rich live telemetry snapshot (default `timeoutSeconds: 0`) or bounded
   * significant-event wait (`timeoutSeconds: 1..60`). Routine 15-second
   * `node/activity` heartbeats are filtered out so the Watchdog never spins
   * on low-signal heartbeats; when healthy, `sleepRecommended: true` instructs
   * the Watchdog to finish its turn and let the Host supervisor wake it on
   * real problems or the next scheduled 10-minute check.
   */
  async function flushWatchdogUsage(projectId, { timeoutMs = 0 } = {}) {
    if (typeof recordSessionUsage !== 'function') return { ok: true, timedOut: false };
    const project = store.getProject(projectId);
    const wd = project?.watchdog;
    const sid = typeof wd?.sessionId === 'string' && wd.sessionId.trim() ? wd.sessionId.trim() : null;
    if (!sid) return { ok: true, timedOut: false };
    const liveAgent = typeof ctx?.agents?.get === 'function'
      ? (ctx.agents.get(sid)?.agent ?? ctx.agents.get(sid) ?? null)
      : null;
    const model = wd.resolvedModel ?? wd.model ?? resolveModelSelection(ctx, project, null, 'worker');
    const work = Promise.resolve().then(() => recordSessionUsage({
      projectId,
      role: 'watchdog',
      sessionId: sid,
      session: liveAgent?.session ?? null,
      model,
      startedAt: wd.createdAt ?? project.createdAt ?? Date.now(),
      status: 'completed',
    }));
    const limitMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Math.trunc(Number(timeoutMs)) : 0;
    if (limitMs <= 0) {
      await work;
      return { ok: true, timedOut: false };
    }
    let timerId = null;
    let timedOut = false;
    try {
      await Promise.race([
        work,
        new Promise((resolve) => {
          timerId = setTimeout(() => {
            timedOut = true;
            resolve();
          }, limitMs);
          timerId.unref?.();
        }),
      ]);
    } finally {
      if (timerId) clearTimeout(timerId);
    }
    if (timedOut) {
      work.catch((fault) => reportFault('lab/watchdog.flushUsageLate', fault));
      reportFault('lab/watchdog.flushUsageTimeout', new Error(`flushWatchdogUsage timed out after ${limitMs}ms for project ${projectId}`));
      return { ok: false, timedOut: true };
    }
    return { ok: true, timedOut: false };
  }

  async function watchdogWait(projectId, input = {}) {
    requireProject(projectId);
    await flushWatchdogUsage(projectId).catch((fault) => reportFault('lab/watchdog.waitUsage', fault));
    const requestedSec = input?.timeoutSeconds !== undefined ? input.timeoutSeconds : WATCHDOG_WAIT_DEFAULT_SECONDS;
    const timeoutMs = clampInt(requestedSec, WATCHDOG_WAIT_MIN_SECONDS, WATCHDOG_WAIT_MAX_SECONDS, WATCHDOG_WAIT_DEFAULT_SECONDS) * 1000;
    const afterSeq = Number.isFinite(Number(input?.afterSeq))
      ? Math.max(0, Math.trunc(Number(input.afterSeq)))
      : (Number.isFinite(Number(input?.after)) ? Math.max(0, Math.trunc(Number(input.after))) : null);

    const decorate = (view, events, nextSeq, timedOut, escalation) => {
      const needsAction = hasImmediateAttention(view);
      const sleepRecommended = !needsAction;
      return {
        ...view,
        events,
        nextSeq,
        timedOut,
        escalation,
        checkIntervalMinutes,
        sleepRecommended,
        pollingHint: sleepRecommended
          ? `Project is healthy. End your turn now to sleep at 0 token cost; MetaInfer Host will immediately push urgent issues (pause/approval/dispute/failure/stall/wrap-up) and schedule the next routine check in ${checkIntervalMinutes} minutes.`
          : 'Immediate attention required; diagnose and act now, then end your turn once resolved.',
      };
    };

    const immediate = buildWatchdogStateView(projectId);
    const currentCursor = store.maxEventSeq(projectId);
    if (timeoutMs === 0 || hasImmediateAttention(immediate)) {
      const waitRes = (afterSeq !== null && afterSeq < currentCursor && typeof waitForEvents === 'function')
        ? await waitForEvents(projectId, { after: afterSeq, timeoutMs: 0 })
        : { events: [], next: currentCursor, cursor: currentCursor, timedOut: false, escalation: null };
      const significant = (waitRes.events ?? []).filter(isSignificantWatchdogEvent);
      return decorate(immediate, significant, waitRes.next ?? currentCursor, false, waitRes.escalation ?? null);
    }

    // Explicit blocking wait (`timeoutSeconds > 0`): skip routine `node/activity`
    // heartbeats instead of waking early every ~15 seconds.
    const deadline = Date.now() + timeoutMs;
    let cursor = afterSeq ?? currentCursor;
    let lastEscalation = null;
    while (true) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      const waitRes = typeof waitForEvents === 'function'
        ? await waitForEvents(projectId, { after: cursor, timeoutMs: remainingMs })
        : { events: [], next: cursor, cursor, timedOut: true, escalation: null };
      const nextCursor = waitRes.next ?? store.maxEventSeq(projectId);
      const significant = (waitRes.events ?? []).filter(isSignificantWatchdogEvent);
      lastEscalation = waitRes.escalation ?? null;
      const view = buildWatchdogStateView(projectId);
      if (significant.length > 0 || lastEscalation || hasImmediateAttention(view)) {
        return decorate(view, significant, nextCursor, false, lastEscalation);
      }
      if (waitRes.timedOut === true || nextCursor <= cursor) {
        return decorate(view, [], nextCursor, true, null);
      }
      cursor = nextCursor;
    }
    const finalView = buildWatchdogStateView(projectId);
    return decorate(finalView, [], store.maxEventSeq(projectId), true, lastEscalation);
  }

  async function setWatchdogGuidance(projectId, input = {}, exec = null) {
    requireProject(projectId);
    if (!auto?.setWatchdogGuidance) {
      throw new LabError('unavailable', 'auto controller does not support watchdog guidance', 503);
    }
    const by = exec?.agent?.session?.id ? `watchdog:${exec.agent.session.id}` : 'watchdog';
    return auto.setWatchdogGuidance(projectId, {
      guidance: input?.guidance,
      wrapUp: typeof input?.wrapUp === 'boolean' ? input.wrapUp : undefined,
      by,
    });
  }

  function buildMissionPrompt(project, view, { reason = 'started', detail = '', reused = false } = {}) {
    const budgetLine = view.wallBudget.configured
      ? `墙钟时间预算：总计 ${view.wallBudget.maxWallClockMinutes} 分钟，剩余约 ${view.wallBudget.remainingMinutes} 分钟，提前收尾提醒阈值：剩余 ${view.wallBudget.wrapUpMinutes} 分钟。`
      : '墙钟时间预算：未设置固定上限（仍请按周期关注进度、质量与收敛）。';
    const header = reason === 'started'
      ? (reused
        ? `[MetaInfer Watchdog 续接监护] 项目「${project.name}」（${project.id}）已重新开启全权限运行，请在本对话中做一次启动检查。`
        : `[MetaInfer Watchdog 启动] 你现在是项目「${project.name}」（${project.id}）的外部监护 Watchdog。`)
      : reason === 'wrapup'
        ? `[MetaInfer Watchdog 时间收尾提醒] 项目「${project.name}」（${project.id}）已进入收尾窗口！${detail}`
        : reason === 'paused'
          ? `[MetaInfer Watchdog 暂停介入提醒] 项目「${project.name}」（${project.id}）全权限运行已暂停，需要你代班分析并解决：${detail}`
          : reason === 'problem'
            ? `[MetaInfer Watchdog 异常反馈提醒] MetaInfer 检测到项目「${project.name}」（${project.id}）出现需要关注的问题：${detail}`
            : `[MetaInfer Watchdog 定时巡检（每 ${checkIntervalMinutes} 分钟）] 请对项目「${project.name}」（${project.id}）做一次例行状态检查。${detail}`;

    const runningBrief = view.runningNodes.length > 0
      ? view.runningNodes.slice(0, 6).map((n) => `${n.id}(${n.elapsedMinutes}m/idle ${n.idleMinutes}m)`).join(', ')
      : '无';
    const failuresBrief = view.recentFailures.length > 0
      ? view.recentFailures.slice(0, 3).map((n) => `${n.id}:${n.errorCode || 'failed'}`).join(', ')
      : '无';
    const healthyScheduled = reason === 'scheduled' && !hasImmediateAttention(view);

    return [
      header,
      '',
      `目标（goalPolicy=${view.goalPolicy}）：${view.goal}`,
      budgetLine,
      `实时快照（seq=${store.maxEventSeq(project.id)}）：auto=${view.autoStatus.status}${view.autoStatus.pauseReason ? ` (pauseReason=${view.autoStatus.pauseReason})` : ''}，cycles=${view.autoStatus.cycles}，bestNode=${view.bestNodeId || '暂无'}，在跑节点(${view.runningNodes.length})=[${runningBrief}]，待审批=${view.pendingProposals.length}，开放争议=${view.openDisputes.length}，近期失败=[${failuresBrief}]。`,
      '',
      '执行要求：',
      healthyScheduled
        ? `1. 上方已附最新实时快照且当前无待处理问题：**请勿调用 watchdog_wait 或其他只读查询工具**（避免多轮调用膨胀会话上下文），直接用 1–2 句话确认状态并**立刻结束本轮回复进入休眠**。`
        : `1. 本轮只做**一次**必要核查（如需事件明细再调用 metainfer_lab({ action: "watchdog_wait", projectId: "${project.id}", afterSeq: ${store.maxEventSeq(project.id)} })，默认 timeoutSeconds=0，禁止循环轮询）；处理完毕后简短汇报现状并**立刻结束本轮回复进入休眠**。`,
      `2. 休眠期间由 MetaInfer Host 零 token 盯盘：一旦发生暂停、待审批/高风险复核/争议、连续失败/启动卡死、节点卡住或进入收尾窗口，Host 会第一时间唤醒你；一切健康正常时每隔 ${checkIntervalMinutes} 分钟起做低频定时巡检。`,
      '3. 禁止在本对话的 bash/shell 中直接启动占 GPU/显存的训练或评测进程（不得与 MetaInfer 节点抢卡）；禁止用 bash/shell 搜查、阅读或逆向 MetaInfer/DSH 宿主源码或项目仓库之外的目录，优先仅通过 metainfer_lab 工具决策，单轮工具调用保持精简（通常 <= 6 次）以防上下文暴涨。',
      reason === 'paused'
        ? '4. 项目已暂停，你必须做出明确动作：若仍有明显优化空间且剩余墙钟充足，请先定位根因/调整策略并调用 auto_resume 恢复（注：maxCycles / idleLimit / noProgress 属于单窗口检查点而非硬性总预算上限，剩余墙钟充足时调用 auto_resume 开启新窗口是合规且推荐的）；若已收敛或总时间将尽，请确认最终交付后调用 auto_stop 结束运行，切勿在暂停态直接休眠空转。'
        : '4. 遇到暂停/待审批/连续失败时，务必先查日志/节点报告/代码定位根因再给出针对性修复方案，不要盲目原样重试；只有确认为外部不可自愈硬故障时才停机向人类汇报。',
      '5. 进入收尾窗口（或临近截止）时，立即通过 metainfer_lab({ action: "watchdog_guidance", projectId, wrapUp: true, guidance: "..." }) 通知 MetaInfer 规划层进入收尾收敛，同时用 message_node 提醒在跑节点收尾提交并推进 deliver_to_main 交付最优成果。',
    ].join('\n');
  }

  async function enqueueWatchdogMessage(agent, projectId, text, { forceFollowup = false, now = Date.now() } = {}) {
    const empty = { sent: false, rpcId: null, beforeSeq: 0, postSeq: 0, beforeLastEventTime: 0, sentAt: now };
    if (disposed || isStopping(projectId)) return empty;
    if (!agent || typeof agent.followup !== 'function') return empty;
    if (!forceFollowup && (isAgentRunning(agent) || hasPendingInbox(agent))) return empty;
    const beforeSeq = Number(agent?.session?.seq ?? 0);
    const beforeLastEventTime = lastSessionActivityAt(agent);
    const msg = makeDshUserMessage(text);
    try {
      const res = agent.followup(msg);
      if (res && typeof res.then === 'function') {
        await res;
      }
    } catch (fault) {
      reportFault('lab/watchdog.followup', fault);
      return empty;
    }
    const postSeq = Number(agent?.session?.seq ?? beforeSeq);
    lastPromptAt.set(projectId, now);
    const scanCur = interactiveScanState.get(projectId);
    if (scanCur) scanCur.sawUntimedHumanAfterSeq = -1;
    return {
      sent: true,
      rpcId: msg.source.rpcId,
      beforeSeq: Number.isFinite(beforeSeq) ? beforeSeq : 0,
      postSeq: Number.isFinite(postSeq) ? postSeq : 0,
      beforeLastEventTime,
      sentAt: now,
    };
  }

  /**
   * Authoritative Host-side session -> project binding lookup.
   * Returns the unique projectId whose `project.watchdog.sessionId` matches
   * `sessionId`, or `null` when unbound or ambiguous (fail closed).
   */
  function projectIdForSession(sessionId) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return null;
    const matches = store.listProjects().filter(
      (project) => typeof project?.watchdog?.sessionId === 'string'
        && project.watchdog.sessionId.trim() === sid,
    );
    return matches.length === 1 ? matches[0].id : null;
  }

  async function startWatchdog(projectId, options = {}) {
    if (disposed || isStopping(projectId)) {
      const cur = store.getProject(projectId);
      return {
        ok: true,
        projectId,
        sessionId: cur?.watchdog?.sessionId ?? null,
        reused: false,
        dispatched: false,
        aborted: true,
        watchdog: cur?.watchdog ?? null,
      };
    }
    const currentStartRev = bumpStartRev(projectId);
    const startLifecycleRev = bumpLifecycleRev(projectId);
    const { agent, sessionId, reused, watchdog, stale } = await ensureWatchdogSession(projectId, {
      watchdog: { ...(options && typeof options === 'object' ? options : {}), enabled: true },
      expectedRev: startLifecycleRev,
      forceEnable: true,
    });
    if (disposed || isStopping(projectId) || stale || getLifecycleRev(projectId) !== startLifecycleRev || getStartRev(projectId) !== currentStartRev) {
      return {
        ok: true,
        projectId,
        sessionId,
        reused,
        dispatched: false,
        aborted: true,
        watchdog,
      };
    }
    resetIssueTracking(projectId);
    const project = requireProject(projectId);
    const view = buildWatchdogStateView(projectId);
    const prompt = buildMissionPrompt(project, view, { reason: 'started', reused });
    const dispatched = (await enqueueWatchdogMessage(agent, projectId, prompt, { forceFollowup: true })).sent;
    return {
      ok: true,
      projectId,
      sessionId,
      reused,
      dispatched,
      watchdog,
    };
  }

  async function cancelLiveWatchdogAgent(sessionId, { reason = 'stopped', callerSessionId = null, waitIdleMs = 0 } = {}) {
    if (!sessionId || typeof ctx?.agents?.get !== 'function') return false;
    const live = ctx.agents.get(sessionId)?.agent ?? ctx.agents.get(sessionId) ?? null;
    if (!live) return false;
    const cause = reason === 'disposed'
      ? { kind: 'disposed' }
      : { kind: 'hook', reason: `watchdog_stopped:${String(reason || 'stopped')}` };
    const cancelled = safeCancelAgent(live, cause, 'lab/watchdog.cancelAgent');
    const isSelf = Boolean(
      callerSessionId
      && (live.id === callerSessionId || live.session?.id === callerSessionId || sessionId === callerSessionId),
    );
    if (!isSelf && waitIdleMs > 0 && typeof live.whenIdle === 'function') {
      let idleTimer = null;
      try {
        await Promise.race([
          Promise.resolve().then(() => live.whenIdle()).catch(() => {}),
          new Promise((resolve) => {
            idleTimer = setTimeout(resolve, waitIdleMs);
            idleTimer.unref?.();
          }),
        ]);
      } finally {
        if (idleTimer) clearTimeout(idleTimer);
      }
    }
    return cancelled;
  }

  function clearProjectWatchdogTracking(projectId) {
    lastUrgentKey.delete(projectId);
    notifiedIssueKeys.delete(projectId);
    baselineFailureIds.delete(projectId);
    healthyScheduledStreak.delete(projectId);
    notifiedTerminalPause.delete(projectId);
    interactiveScanState.delete(projectId);
  }

  /**
   * Phase 1 of an unconditional Watchdog shutdown (used by `lab-service.autoStop`
   * and unconditional `stopWatchdog`).
   *
   * Synchronously installs the per-project stopping fence, bumps `lifecycleRev`
   * (blocking in-flight first-time session creation even when `project.watchdog`
   * is still `null`), cancels any live Watchdog agent, and awaits bounded
   * `whenIdle()` drain WITHOUT blocking on usage flush (`readSurface()`).
   * Callers MUST pair every `beginWatchdogStop` with `finishWatchdogStop` in a
   * `finally` block so the stopping fence is always released.
   */
  async function beginWatchdogStop(
    projectId,
    {
      reason = 'stopped',
      cancelAgent = true,
      callerSessionId = null,
      waitIdleMs = 0,
    } = {},
  ) {
    acquireStoppingFence(projectId);
    bumpLifecycleRev(projectId);
    const capturedStartRev = getStartRev(projectId);
    const preProject = store.getProject(projectId);
    const sid = preProject?.watchdog?.sessionId ?? null;
    const handle = {
      projectId,
      reason,
      capturedStartRev,
      sessionId: sid,
      released: false,
    };
    try {
      if (cancelAgent && sid) {
        await cancelLiveWatchdogAgent(sid, { reason, callerSessionId, waitIdleMs });
      }
      return handle;
    } catch (fault) {
      handle.released = true;
      releaseStoppingFence(projectId);
      throw fault;
    }
  }

  /**
   * Phase 2 of an unconditional Watchdog shutdown: commits `watchdog.enabled = false`
   * (immune to same-generation `auto/resumed` and `dispose()`), performs bounded
   * best-effort usage flush, clears tracking maps, and always releases the fence.
   */
  async function finishWatchdogStop(
    handle,
    {
      flushTimeoutMs = effectiveStopUsageFlushTimeoutMs,
      skipCommit = false,
    } = {},
  ) {
    const projectId = handle?.projectId;
    if (!projectId) return { ok: true, projectId: null, watchdog: null };
    try {
      if (skipCommit) {
        return {
          ok: true,
          projectId,
          aborted: true,
          watchdog: store.getProject(projectId)?.watchdog ?? null,
        };
      }
      let aborted = false;
      let finalWatchdog = null;
      await store.withProjectLock(projectId, async () => {
        const lockedProject = store.getProject(projectId);
        if (!lockedProject?.watchdog) {
          finalWatchdog = null;
          return;
        }
        // Only a newer explicit `startWatchdog` may supersede an unconditional
        // stop; same-gen `auto/resumed` or `dispose()` must NEVER abort it.
        if (!disposed && getStartRev(projectId) !== handle.capturedStartRev) {
          aborted = true;
          finalWatchdog = lockedProject.watchdog;
          return;
        }
        const stopNow = Date.now();
        const nextWatchdog = {
          ...lockedProject.watchdog,
          enabled: false,
          updatedAt: stopNow,
          lastStoppedAt: stopNow,
          lastStopReason: handle.reason,
        };
        await commitProjectFields(projectId, { watchdog: nextWatchdog });
        finalWatchdog = nextWatchdog;
      });
      if (aborted) {
        return { ok: true, projectId, aborted: true, watchdog: finalWatchdog };
      }
      clearProjectWatchdogTracking(projectId);
      if (finalWatchdog?.sessionId) {
        await flushWatchdogUsage(projectId, { timeoutMs: flushTimeoutMs })
          .catch((fault) => reportFault('lab/watchdog.stopUsage', fault));
      }
      return { ok: true, projectId, watchdog: finalWatchdog };
    } finally {
      if (!handle.released) {
        handle.released = true;
        releaseStoppingFence(projectId);
      }
    }
  }

  async function stopWatchdog(
    projectId,
    {
      reason = 'stopped',
      expectedPause = null,
      expectedInactive = false,
      expectedGeneration = null,
      expectedRev = null,
      cancelAgent = undefined,
      callerSessionId = null,
      waitIdleMs = 0,
      flushTimeoutMs = effectiveStopUsageFlushTimeoutMs,
    } = {},
  ) {
    const isGuarded = Boolean(expectedPause || expectedInactive || expectedGeneration !== null);
    const shouldCancelAgent = cancelAgent !== undefined ? Boolean(cancelAgent) : reason !== 'paused_concluded';
    // Unconditional stops (explicit operator stopWatchdog / autoStop) ALWAYS
    // arm the synchronous stopping fence + bump lifecycleRev even when
    // `preProject.watchdog` is null (preventing first-time session creation races),
    // cancel any active turn/inbox, commit `enabled: false`, and run bounded
    // best-effort usage flush.
    if (!isGuarded) {
      const handle = await beginWatchdogStop(projectId, {
        reason,
        cancelAgent: shouldCancelAgent,
        callerSessionId,
        waitIdleMs,
      });
      return finishWatchdogStop(handle, { flushTimeoutMs });
    }

    const preProject = store.getProject(projectId);
    if (!preProject?.watchdog) return { ok: true, projectId, watchdog: null };
    const capturedRev = expectedRev ?? getLifecycleRev(projectId);
    await flushWatchdogUsage(projectId, { timeoutMs: flushTimeoutMs })
      .catch((fault) => reportFault('lab/watchdog.stopUsage', fault));
    let aborted = false;
    let finalWatchdog = null;
    await store.withProjectLock(projectId, async () => {
      const lockedProject = store.getProject(projectId);
      if (!lockedProject?.watchdog) {
        finalWatchdog = null;
        return;
      }
      if (getLifecycleRev(projectId) !== capturedRev) {
        aborted = true;
        finalWatchdog = lockedProject.watchdog;
        return;
      }
      if (expectedPause) {
        const checkNow = Date.now();
        const lockedAuto = auto?.statusOf?.(projectId) ?? lockedProject.autoState ?? null;
        const lockedNodes = store.listNodes(projectId);
        const lockedGeneration = lockedAuto?.startedAt ?? lockedProject.autoState?.startedAt ?? null;
        const lockedPauseReason = lockedAuto?.pauseReason ?? null;
        const lockedLastPauseAt = lockedAuto?.lastPauseAt ?? 0;
        const lockedAgent = lockedProject.watchdog.sessionId && typeof ctx?.agents?.get === 'function'
          ? (ctx.agents.get(lockedProject.watchdog.sessionId)?.agent ?? ctx.agents.get(lockedProject.watchdog.sessionId) ?? null)
          : null;
        const pauseStillMatches = lockedProject.watchdog.enabled === true
          && lockedProject.mode === 'auto'
          && lockedAuto?.status === 'paused'
          && (!lockedProject.autoState || lockedProject.autoState.status === 'paused')
          && TERMINAL_PAUSE_REASONS.has(lockedPauseReason)
          && lockedGeneration === expectedPause.generation
          && lockedPauseReason === expectedPause.pauseReason
          && lockedLastPauseAt === expectedPause.lastPauseAt
          && !isAgentRunning(lockedAgent)
          && !hasPendingInbox(lockedAgent)
          && !hasUnsettledWatchdogWork(lockedProject, lockedNodes, checkNow)
          && (typeof expectedPause.nodeDigest !== 'string' || nodeSettlementDigest(lockedNodes) === expectedPause.nodeDigest);
        if (!pauseStillMatches) {
          aborted = true;
          finalWatchdog = lockedProject.watchdog;
          return;
        }
      } else if (expectedInactive || expectedGeneration !== null) {
        const lockedAuto = auto?.statusOf?.(projectId) ?? lockedProject.autoState ?? null;
        const stillInactive = !lockedAuto || lockedAuto.status === 'off' || lockedAuto.status === 'stopped';
        const lockedGen = lockedAuto?.startedAt ?? lockedProject.autoState?.startedAt ?? null;
        const genMatches = expectedGeneration === null || lockedGen === null || lockedGen === expectedGeneration;
        if (!stillInactive || !genMatches || lockedProject.watchdog.enabled !== true) {
          aborted = true;
          finalWatchdog = lockedProject.watchdog;
          return;
        }
      }
      bumpLifecycleRev(projectId);
      const stopNow = Date.now();
      const nextWatchdog = {
        ...lockedProject.watchdog,
        enabled: false,
        updatedAt: stopNow,
        lastStoppedAt: stopNow,
        lastStopReason: reason,
      };
      await commitProjectFields(projectId, { watchdog: nextWatchdog });
      finalWatchdog = nextWatchdog;
    });
    if (aborted) {
      return { ok: true, projectId, aborted: true, watchdog: finalWatchdog };
    }
    // For guarded stops (e.g. auto/stopped event), cancel the live Watchdog agent
    // ONLY AFTER lock verification succeeds so stale Gen-1 events never abort Gen-2.
    if (shouldCancelAgent && finalWatchdog?.sessionId) {
      acquireStoppingFence(projectId);
      try {
        await cancelLiveWatchdogAgent(finalWatchdog.sessionId, { reason, callerSessionId, waitIdleMs });
      } finally {
        releaseStoppingFence(projectId);
      }
    }
    clearProjectWatchdogTracking(projectId);
    return { ok: true, projectId, watchdog: finalWatchdog };
  }

  async function updateWatchdogModel(projectId, rawModel = null) {
    const project = requireProject(projectId);
    const existing = project.watchdog && typeof project.watchdog === 'object' ? project.watchdog : null;
    const normalized = normalizeWatchdogOptions({
      enabled: existing?.enabled === true,
      wrapUpMinutes: existing?.wrapUpMinutes,
      model: rawModel,
    }, existing);
    const selection = await resolveWatchdogSelection(project, normalized.model);
    let liveApplied = false;
    if (existing?.sessionId) {
      const live = typeof ctx?.agents?.get === 'function'
        ? (ctx.agents.get(existing.sessionId)?.agent ?? ctx.agents.get(existing.sessionId) ?? null)
        : null;
      if (live) liveApplied = applyLiveModel(live, selection);
    }
    let committedWatchdog = null;
    await store.withProjectLock(projectId, async () => {
      const locked = requireProject(projectId);
      const current = locked.watchdog && typeof locked.watchdog === 'object' ? locked.watchdog : null;
      const commitNow = Date.now();
      const nextWatchdog = {
        ...(current ?? { sessionId: null, title: watchdogTitleFor(locked), enabled: false, createdAt: commitNow }),
        model: normalized.model,
        resolvedModel: modelSummaryOf(selection),
        updatedAt: commitNow,
      };
      await commitProjectFields(projectId, { watchdog: nextWatchdog });
      committedWatchdog = nextWatchdog;
    });
    if (!liveApplied && committedWatchdog?.sessionId && committedWatchdog.sessionId !== existing?.sessionId) {
      const live = typeof ctx?.agents?.get === 'function'
        ? (ctx.agents.get(committedWatchdog.sessionId)?.agent ?? ctx.agents.get(committedWatchdog.sessionId) ?? null)
        : null;
      if (live) liveApplied = applyLiveModel(live, selection);
    }
    return { ok: true, projectId, liveApplied, watchdog: committedWatchdog, selection };
  }

  function getWatchdog(projectId) {
    const project = requireProject(projectId);
    const existing = project.watchdog && typeof project.watchdog === 'object' ? project.watchdog : null;
    const defaultModel = resolveModelSelection(ctx, project, null, 'worker');
    const liveAgent = existing?.sessionId && typeof ctx?.agents?.get === 'function'
      ? (ctx.agents.get(existing.sessionId)?.agent ?? ctx.agents.get(existing.sessionId) ?? null)
      : null;
    return {
      projectId,
      sessionId: existing?.sessionId ?? null,
      title: existing?.title ?? watchdogTitleFor(project),
      enabled: existing?.enabled === true,
      running: isAgentRunning(liveAgent),
      model: existing?.model ?? null,
      resolvedModel: existing?.resolvedModel ?? modelSummaryOf(defaultModel),
      defaultModel: modelSummaryOf(defaultModel),
      wrapUpMinutes: clampInt(existing?.wrapUpMinutes, WATCHDOG_MIN_WRAPUP_MINUTES, WATCHDOG_MAX_WRAPUP_MINUTES, WATCHDOG_DEFAULT_WRAPUP_MINUTES),
      checkIntervalMinutes,
      wallBudget: buildWallBudgetView(projectId),
      watchdogGuidance: project.autoState?.autonomy?.watchdogGuidance ?? null,
    };
  }

  async function nudgeIfIdle(projectId, { reason, detail = '', urgentKey = null, now = Date.now() } = {}) {
    const empty = { sent: false, rpcId: null, beforeSeq: 0, postSeq: 0, beforeLastEventTime: 0, sentAt: now };
    const project = store.getProject(projectId);
    const wd = project?.watchdog;
    if (disposed || isStopping(projectId) || !project || !wd?.enabled || !wd.sessionId) return empty;
    if (urgentKey) {
      const prev = lastUrgentKey.get(projectId);
      if (prev && prev.key === urgentKey && now - prev.at < urgentCooldownMs) return empty;
    }
    const nudgeRev = getLifecycleRev(projectId);
    const ensured = await ensureWatchdogSession(projectId, { expectedRev: nudgeRev, forceEnable: false, requireEnabled: true });
    if (disposed || isStopping(projectId) || ensured.stale || !ensured.agent || getLifecycleRev(projectId) !== nudgeRev) return empty;
    const freshProject = store.getProject(projectId);
    if (!freshProject?.watchdog?.enabled) return empty;
    const { agent } = ensured;
    if (isAgentRunning(agent) || hasPendingInbox(agent)) return empty;
    const view = buildWatchdogStateView(projectId, now);
    if (view.shouldStopWatching) return empty;
    const prompt = buildMissionPrompt(freshProject, view, { reason, detail, reused: true });
    const res = await enqueueWatchdogMessage(agent, projectId, prompt, { forceFollowup: false, now });
    if (res.sent && urgentKey) lastUrgentKey.set(projectId, { key: urgentKey, at: now });
    return res;
  }

  /**
   * Deterministically detect actionable MetaInfer problems during the quiet
   * interval between scheduled 10-minute checks (0 LLM tokens). Each distinct
   * problem fingerprint notifies Watchdog once instead of spamming.
   */
  function detectUrgentIssue(projectId, view, now, { ignorePaused = false } = {}) {
    if (!baselineFailureIds.has(projectId)) {
      baselineFailureIds.set(projectId, failedNodeIdsOf(projectId));
    }
    if (!ignorePaused && view.autoStatus.status === 'paused') {
      const pauseReason = view.autoStatus.pauseReason || 'paused';
      const project = store.getProject(projectId);
      const autoStatus = auto?.statusOf?.(projectId);
      const key = pauseNotificationKey(autoStatus ?? view.autoStatus, project?.autoState?.startedAt ?? null);
      if (!hasNotifiedIssue(projectId, key)) {
        return {
          key,
          reason: 'paused',
          detail: `原因=${pauseReason}${view.autoStatus.pauseNote ? `；详情=${view.autoStatus.pauseNote}` : ''}`,
        };
      }
    }
    if (view.pendingProposals.length > 0) {
      const ids = view.pendingProposals.map((n) => n.id).sort();
      const key = `pending:${ids.join(',')}`;
      if (!hasNotifiedIssue(projectId, key)) {
        return {
          key,
          reason: 'problem',
          detail: `有 ${ids.length} 个待审批/高风险复核提案（${ids.slice(0, 4).join(', ')}），请及时审阅并决策。`,
        };
      }
    }
    if (view.openDisputes.length > 0) {
      const ids = view.openDisputes.map((d) => d.id).sort();
      const key = `disputes:${ids.join(',')}`;
      if (!hasNotifiedIssue(projectId, key)) {
        return {
          key,
          reason: 'problem',
          detail: `有 ${ids.length} 个开放争议待仲裁（${ids.slice(0, 4).join(', ')}）。`,
        };
      }
    }
    const nodes = store.listNodes(projectId).filter((n) => n && !n.archivedAt && n.kind !== 'gpu_job');
    const launchHolds = nodes.filter((n) => n.dispatchHold?.code === 'launch_failed').map((n) => n.id).sort();
    if (launchHolds.length > 0) {
      const key = `launch_hold:${launchHolds.join(',')}`;
      if (!hasNotifiedIssue(projectId, key)) {
        return {
          key,
          reason: 'problem',
          detail: `节点启动连续失败被挂起（launch_failed：${launchHolds.slice(0, 4).join(', ')}），请排查日志与根因。`,
        };
      }
    }
    const baseline = baselineFailureIds.get(projectId) ?? new Set();
    const newFailed = nodes
      .filter((n) => !baseline.has(n.id) && (n.status === 'failed' || (n.status === 'completed' && n.report?.success === false)))
      .map((n) => n.id)
      .sort();
    if (newFailed.length >= 2 || (view.autoStatus.errorStreak >= 2 && newFailed.length >= 1)) {
      const key = `failures:${newFailed.join(',')}`;
      if (!hasNotifiedIssue(projectId, key)) {
        return {
          key,
          reason: 'problem',
          detail: `出现连续/多起失败节点（${newFailed.slice(-4).join(', ')}，errorStreak=${view.autoStatus.errorStreak}），请排查根因并修复，避免盲目原样重试。`,
        };
      }
    }
    if (typeof observerSnapshot === 'function') {
      try {
        const snap = observerSnapshot(projectId, { now });
        const stalled = Array.isArray(snap?.stalled) ? snap.stalled : [];
        if (stalled.length > 0) {
          const ids = stalled.map((row) => row?.nodeId ?? row?.id ?? String(row)).filter(Boolean).sort();
          const key = `stalled:${ids.join(',')}`;
          if (!hasNotifiedIssue(projectId, key)) {
            return {
              key,
              reason: 'problem',
              detail: `观测到在跑节点长时间无进展/卡死（${ids.slice(0, 4).join(', ')}），请查 transcript 与节点状态决定提醒或取消重来。`,
            };
          }
        }
        const starving = Array.isArray(snap?.starving) ? snap.starving : [];
        if (starving.length > 0) {
          const ids = starving.map((row) => row?.nodeId ?? row?.id ?? String(row)).filter(Boolean).sort();
          const key = `starving:${ids.join(',')}`;
          if (!hasNotifiedIssue(projectId, key)) {
            return {
              key,
              reason: 'problem',
              detail: `观测到可执行节点长时间饥饿未调度（${ids.slice(0, 4).join(', ')}），请排查资源池或调度阻塞。`,
            };
          }
        }
      } catch (fault) {
        reportFault('lab/watchdog.observerCheck', fault);
      }
    }
    return null;
  }

  async function recordWrapUpEvent(projectId, stage, wallBudget) {
    if (!kernel?.executor) return;
    await kernel.executor.commit(projectId, {
      actor: { kind: 'system', id: 'watchdog-supervisor' },
      causeId: `watchdog-wrapup:${projectId}:${stage}:${wallBudget.remainingMinutes}`,
      mutations: [{
        op: 'event.record',
        type: 'auto/watchdog_wrapup',
        data: {
          stage,
          remainingMinutes: wallBudget.remainingMinutes,
          wrapUpMinutes: wallBudget.wrapUpMinutes,
          maxWallClockMinutes: wallBudget.maxWallClockMinutes,
        },
      }],
    });
  }

  async function handleAutoEvent(evt) {
    if (disposed || !evt?.projectId || isStopping(evt.projectId)) return;
    const project = store.getProject(evt.projectId);
    const wd = project?.watchdog;
    if (!wd?.enabled) return;
    if (evt.type === 'auto/stopped') {
      const eventRev = getLifecycleRev(evt.projectId);
      const expectedGeneration = evt.status?.startedAt ?? evt.data?.generation ?? null;
      await stopWatchdog(evt.projectId, {
        reason: 'auto_stopped',
        expectedInactive: true,
        expectedGeneration,
        expectedRev: eventRev,
      });
      return;
    }
    if (evt.type === 'auto/resumed' || evt.type === 'auto/started') {
      bumpLifecycleRev(evt.projectId);
      notifiedTerminalPause.delete(evt.projectId);
      return;
    }
    if (evt.type === 'auto/paused') {
      const liveAuto = auto?.statusOf?.(evt.projectId) ?? evt.status ?? null;
      const pauseReason = evt.data?.reason ?? liveAuto?.pauseReason ?? 'paused';
      const lastPauseAt = liveAuto?.lastPauseAt ?? evt.status?.lastPauseAt ?? 0;
      const generation = liveAuto?.startedAt ?? evt.status?.startedAt ?? project.autoState?.startedAt ?? null;
      const detail = `原因=${pauseReason}${liveAuto?.pauseNote ? `；详情=${liveAuto.pauseNote}` : ''}`;
      const key = pauseNotificationKey({ startedAt: generation, pauseReason, lastPauseAt });
      const now = Date.now();
      const sentRes = await nudgeIfIdle(evt.projectId, {
        reason: 'paused',
        detail,
        urgentKey: key,
        now,
      });
      if (sentRes.sent) {
        markIssueNotified(evt.projectId, key);
        healthyScheduledStreak.set(evt.projectId, 0);
        if (TERMINAL_PAUSE_REASONS.has(pauseReason)) {
          const allNodesNow = store.listNodes(evt.projectId);
          const hadUnsettledWork = hasUnsettledWatchdogWork(project, allNodesNow, now);
          notifiedTerminalPause.set(evt.projectId, {
            key,
            at: Math.max(now, sentRes.sentAt),
            beforeSeq: sentRes.beforeSeq,
            postSeq: sentRes.postSeq,
            beforeLastEventTime: sentRes.beforeLastEventTime,
            rpcId: sentRes.rpcId,
            generation,
            pauseReason,
            lastPauseAt,
            retries: 0,
            exhausted: false,
            hadUnsettledWork,
            deferredForUnsettled: false,
            postDrainCount: 0,
            postDrainExhausted: false,
            nodeDigestAtNudge: nodeSettlementDigest(allNodesNow),
          });
        }
      }
      return;
    }
    if (evt.type === 'auto/waiting' && evt.data?.reason === 'awaitingConfirmation') {
      await nudgeIfIdle(evt.projectId, {
        reason: 'paused',
        detail: '有待人工审批的提案或高风险复核，请及时审阅决策。',
        urgentKey: `waiting:awaitingConfirmation:${project.revision ?? 0}`,
      });
    }
  }

  /**
   * Periodic lightweight companion supervisor (pure JS, 0 LLM tokens while idle):
   *  1. Emits `auto/watchdog_wrapup` & immediately wakes Watchdog when entering
   *     the configured wrap-up window (and final 5-minute countdown).
   *  2. Immediately wakes Watchdog on actionable MetaInfer problems (pauses,
   *     pending approvals/disputes, launch holds / repeated failures, stalls).
   *  3. Otherwise triggers one routine check every `checkIntervalMs` (default
   *     10 minutes) of genuine silence since the last Watchdog/user activity.
   */
  async function tick(now = Date.now()) {
    if (disposed) return;
    for (const project of store.listProjects()) {
      if (disposed || isStopping(project.id)) continue;
      const wd = project?.watchdog;
      if (!wd?.enabled || !wd.sessionId) continue;
      const autoStatus = auto?.statusOf?.(project.id);
      if (!autoStatus || autoStatus.status === 'off' || autoStatus.status === 'stopped') {
        await stopWatchdog(project.id, { reason: 'auto_inactive', expectedInactive: true }).catch((fault) => reportFault('lab/watchdog.tickStop', fault));
        continue;
      }
      const windowId = autoStatus.startedAt ?? project.autoState?.startedAt ?? 0;
      const wallBudget = buildWallBudgetView(project.id, now);

      const tickRev = getLifecycleRev(project.id);
      if (wallBudget.configured && wallBudget.inWrapUpWindow && wd.wrapUpNotifiedWindow !== windowId) {
        const nudgeRes = await nudgeIfIdle(project.id, {
          reason: 'wrapup',
          detail: `剩余约 ${wallBudget.remainingMinutes} 分钟（阈值 ${wallBudget.wrapUpMinutes} 分钟），请立刻调用 watchdog_guidance(wrapUp:true) 通知规划层收敛并提醒在跑节点尽快收尾提交。`,
          urgentKey: `wrapup:${windowId}`,
          now,
        }).catch((fault) => {
          reportFault('lab/watchdog.wrapUpNudge', fault);
          return { sent: false };
        });
        if (nudgeRes.sent) {
          await store.withProjectLock(project.id, async () => {
            const locked = store.getProject(project.id);
            if (disposed || isStopping(project.id) || !locked?.watchdog?.enabled || getLifecycleRev(project.id) !== tickRev) return;
            await commitProjectFields(project.id, {
              watchdog: { ...locked.watchdog, wrapUpNotifiedWindow: windowId, updatedAt: now },
            });
          }).catch((fault) => reportFault('lab/watchdog.wrapUpSave', fault));
          await recordWrapUpEvent(project.id, 'wrapup_window', wallBudget).catch((fault) => reportFault('lab/watchdog.wrapUpEvent', fault));
        }
        continue;
      }

      if (wallBudget.configured
        && wallBudget.wrapUpMinutes > WATCHDOG_FINAL_WRAPUP_MINUTES + 2
        && wallBudget.remainingWallMs <= WATCHDOG_FINAL_WRAPUP_MINUTES * 60_000
        && wd.finalWrapUpNotifiedWindow !== windowId) {
        const nudgeRes = await nudgeIfIdle(project.id, {
          reason: 'wrapup',
          detail: `仅剩约 ${wallBudget.remainingMinutes} 分钟！请确认最优提交已通过 deliver_to_main 落地交付。`,
          urgentKey: `final-wrapup:${windowId}`,
          now,
        }).catch((fault) => {
          reportFault('lab/watchdog.finalWrapUpNudge', fault);
          return { sent: false };
        });
        if (nudgeRes.sent) {
          await store.withProjectLock(project.id, async () => {
            const locked = store.getProject(project.id);
            if (disposed || isStopping(project.id) || !locked?.watchdog?.enabled || getLifecycleRev(project.id) !== tickRev) return;
            await commitProjectFields(project.id, {
              watchdog: { ...locked.watchdog, finalWrapUpNotifiedWindow: windowId, updatedAt: now },
            });
          }).catch((fault) => reportFault('lab/watchdog.finalWrapUpSave', fault));
          await recordWrapUpEvent(project.id, 'final_countdown', wallBudget).catch((fault) => reportFault('lab/watchdog.finalWrapUpEvent', fault));
        }
        continue;
      }

      const view = buildWatchdogStateView(project.id, now);
      const liveAgent = typeof ctx?.agents?.get === 'function'
        ? (ctx.agents.get(wd.sessionId)?.agent ?? ctx.agents.get(wd.sessionId) ?? null)
        : null;
      let suppressPeriodicPaused = false;

      if (autoStatus.status === 'running') {
        notifiedTerminalPause.delete(project.id);
      } else if (autoStatus.status === 'paused' && TERMINAL_PAUSE_REASONS.has(autoStatus.pauseReason)) {
        const pausedKey = pauseNotificationKey(autoStatus, project.autoState?.startedAt ?? null);
        const prevPause = notifiedTerminalPause.get(project.id);
        if (prevPause && prevPause.key === pausedKey) {
          // Always observe unsettled work AND latest node settlement state BEFORE
          // returning early on a busy agent so work that starts & finishes during
          // a Watchdog turn is never missed! Note: empty DAG digest is `""` so
          // check `typeof === 'string'` rather than truthiness!
          const allNodes = store.listNodes(project.id);
          const unsettledWork = hasUnsettledWatchdogWork(project, allNodes, now);
          const currentDigest = nodeSettlementDigest(allNodes);
          const digestChanged = typeof prevPause.nodeDigestAtNudge === 'string' && currentDigest !== prevPause.nodeDigestAtNudge;
          if (unsettledWork || digestChanged) {
            prevPause.deferredForUnsettled = true;
          }
          if (isAgentRunning(liveAgent) || hasPendingInbox(liveAgent)) {
            continue;
          }
          const outcome = inspectPauseTurnOutcome(liveAgent, prevPause);
          if (outcome === 'completed') {
            if (!unsettledWork) {
              // If Watchdog's completed pause turn happened WHILE running/planned/unsettled
              // work was in flight OR new node activity settled during/after that turn,
              // wake Watchdog after drain so it inspects the newly settled results.
              // If post-drain retries are exhausted, NEVER silently treat unverified work
              // as approved/concluded: keep Watchdog enabled and emit a warning fault.
              const needsPostDrain = Boolean(
                prevPause.hadUnsettledWork
                || prevPause.deferredForUnsettled
                || digestChanged,
              );
              if (needsPostDrain) {
                if ((prevPause.postDrainCount ?? 0) < WATCHDOG_PAUSE_MAX_POST_DRAIN) {
                  const nextPostDrain = (prevPause.postDrainCount ?? 0) + 1;
                  const postDrainRes = await nudgeIfIdle(project.id, {
                    reason: 'paused',
                    detail: `此前在跑/待执行的节点已全部结清，项目仍处于暂停状态（原因=${autoStatus.pauseReason}）。请核查最新完成的节点结果：若仍有优化空间且总墙钟充足，请调用 auto_resume 开启新窗口继续推进；若已收敛或时间将尽，请确认最终交付后结束。`,
                    urgentKey: `${pausedKey}:post-drain:${nextPostDrain}`,
                    now,
                  }).catch((fault) => {
                    reportFault('lab/watchdog.pausePostDrain', fault);
                    return { sent: false };
                  });
                  if (postDrainRes.sent) {
                    const postNodes = store.listNodes(project.id);
                    notifiedTerminalPause.set(project.id, {
                      ...prevPause,
                      at: now,
                      beforeSeq: postDrainRes.beforeSeq,
                      postSeq: postDrainRes.postSeq,
                      beforeLastEventTime: postDrainRes.beforeLastEventTime,
                      rpcId: postDrainRes.rpcId,
                      retries: 0,
                      exhausted: false,
                      hadUnsettledWork: hasUnsettledWatchdogWork(project, postNodes, now),
                      deferredForUnsettled: false,
                      postDrainCount: nextPostDrain,
                      postDrainExhausted: false,
                      unsettledWarnedDigest: null,
                      nodeDigestAtNudge: nodeSettlementDigest(postNodes),
                    });
                  }
                  continue;
                }
                if (!prevPause.postDrainExhausted) {
                  prevPause.postDrainExhausted = true;
                  reportFault(
                    'lab/watchdog.pausePostDrainExhausted',
                    new Error(`Watchdog post-drain re-check limit (${WATCHDOG_PAUSE_MAX_POST_DRAIN}) reached for ${pausedKey} with unverified settled work; keeping watchdog enabled`),
                  );
                }
                suppressPeriodicPaused = true;
              } else {
                // Watchdog cleanly completed its settled pause-inspection turn without calling
                // auto_resume and zero running/planned/pending/unsettled work or new settlements
                // remain. Re-verify inside the project lock before concluding supervision.
                await stopWatchdog(project.id, {
                  reason: 'paused_concluded',
                  expectedRev: tickRev,
                  expectedPause: {
                    generation: prevPause.generation,
                    pauseReason: prevPause.pauseReason,
                    lastPauseAt: prevPause.lastPauseAt,
                    nodeDigest: currentDigest,
                  },
                }).catch((fault) => reportFault('lab/watchdog.tickStopPaused', fault));
                continue;
              }
            } else {
              // Terminal pause has already been inspected cleanly by Watchdog,
              // while unsettled work remains. Suppress repeated periodic `paused`
              // reminders while budget is exhausted or settlement state is static,
              // but STILL allow genuinely new non-paused urgent issues (approvals,
              // disputes, launch holds, new failure fingerprints) to wake Watchdog!
              if (prevPause.unsettledWarnedDigest !== currentDigest) {
                prevPause.unsettledWarnedDigest = currentDigest;
                const budgetExhausted = (wallBudget.configured && (wallBudget.remainingWallMs ?? Infinity) <= 0)
                  || autoStatus.pauseReason === 'maxTotalWallClock'
                  || autoStatus.pauseReason === 'maxWallClock';
                if (budgetExhausted) {
                  reportFault(
                    'lab/watchdog.pauseUnsettledBudgetExhausted',
                    new Error(`Terminal pause (${pausedKey}) has exhausted budget with unsettled work; suppressing periodic paid prompts until settlement state changes`),
                  );
                }
              }
              suppressPeriodicPaused = true;
            }
          } else {
            const retryAfterMs = Math.max(effectiveCheckIntervalMs, WATCHDOG_PAUSE_RETRY_MIN_MS);
            const shouldRetry = outcome === 'failed' || (now - prevPause.at >= retryAfterMs);
            if (shouldRetry) {
              if (prevPause.retries < WATCHDOG_PAUSE_MAX_RETRIES) {
                const nextRetry = prevPause.retries + 1;
                const retryDetail = outcome === 'failed'
                  ? `上次暂停核查轮次异常结束（第 ${nextRetry}/${WATCHDOG_PAUSE_MAX_RETRIES} 次重试），请重新核查暂停原因（${autoStatus.pauseReason}）并决定 auto_resume 或 auto_stop。`
                  : `上次暂停唤醒后尚未收到完成回报（第 ${nextRetry}/${WATCHDOG_PAUSE_MAX_RETRIES} 次重试），请核查暂停原因（${autoStatus.pauseReason}）并明确决策。`;
                const retryRes = await nudgeIfIdle(project.id, {
                  reason: 'paused',
                  detail: retryDetail,
                  urgentKey: `${pausedKey}:retry:${nextRetry}`,
                  now,
                }).catch((fault) => {
                  reportFault('lab/watchdog.pauseRetry', fault);
                  return { sent: false };
                });
                if (retryRes.sent) {
                  const retryNodes = store.listNodes(project.id);
                  notifiedTerminalPause.set(project.id, {
                    ...prevPause,
                    at: now,
                    beforeSeq: retryRes.beforeSeq,
                    postSeq: retryRes.postSeq,
                    beforeLastEventTime: retryRes.beforeLastEventTime,
                    rpcId: retryRes.rpcId,
                    retries: nextRetry,
                    exhausted: false,
                    hadUnsettledWork: hasUnsettledWatchdogWork(project, retryNodes, now),
                    deferredForUnsettled: false,
                    unsettledWarnedDigest: null,
                    nodeDigestAtNudge: nodeSettlementDigest(retryNodes),
                  });
                }
                continue;
              }
              if (!prevPause.exhausted) {
                prevPause.exhausted = true;
                reportFault(
                  'lab/watchdog.pauseTurnExhausted',
                  new Error(`Watchdog pause turn (${pausedKey}) did not complete cleanly after ${WATCHDOG_PAUSE_MAX_RETRIES} retries; keeping watchdog enabled`),
                );
              }
            }
            // Suppress periodic paid `paused` reminders while already tracked,
            // while still allowing genuinely new non-paused urgent issues.
            suppressPeriodicPaused = true;
          }
        }
      }

      const urgentIssue = detectUrgentIssue(project.id, view, now, { ignorePaused: suppressPeriodicPaused });
      if (urgentIssue) {
        const sentRes = await nudgeIfIdle(project.id, {
          reason: urgentIssue.reason,
          detail: urgentIssue.detail,
          urgentKey: urgentIssue.key,
          now,
        }).catch((fault) => {
          reportFault('lab/watchdog.urgentIssue', fault);
          return { sent: false };
        });
        if (sentRes.sent) {
          markIssueNotified(project.id, urgentIssue.key);
          healthyScheduledStreak.set(project.id, 0);
          if (urgentIssue.reason === 'paused' && TERMINAL_PAUSE_REASONS.has(autoStatus.pauseReason)) {
            const allNodesNow = store.listNodes(project.id);
            const hadUnsettledWork = hasUnsettledWatchdogWork(project, allNodesNow, now);
            notifiedTerminalPause.set(project.id, {
              key: urgentIssue.key,
              at: now,
              beforeSeq: sentRes.beforeSeq,
              postSeq: sentRes.postSeq,
              beforeLastEventTime: sentRes.beforeLastEventTime,
              rpcId: sentRes.rpcId,
              generation: autoStatus.startedAt ?? project.autoState?.startedAt ?? null,
              pauseReason: autoStatus.pauseReason ?? null,
              lastPauseAt: autoStatus.lastPauseAt ?? 0,
              retries: 0,
              exhausted: false,
              hadUnsettledWork,
              deferredForUnsettled: false,
              postDrainCount: 0,
              postDrainExhausted: false,
              nodeDigestAtNudge: nodeSettlementDigest(allNodesNow),
            });
          }
        }
        continue;
      }
      if (suppressPeriodicPaused || isStopping(project.id)) continue;

      const sessionActivity = lastSessionActivityAt(liveAgent);
      const lastHostPrompt = lastPromptAt.get(project.id) ?? 0;
      let cursor = interactiveScanState.get(project.id);
      if (!cursor) {
        cursor = { sessionId: wd.sessionId, lastScannedSeq: 0, lastHumanTs: 0, sawUntimedHumanAfterSeq: -1 };
        interactiveScanState.set(project.id, cursor);
      }
      // Human chat or interactive activity inside the Watchdog conversation
      // resets the adaptive healthy check backoff back to base cadence, while
      // Watchdog's own routine reply preserves backoff. Incremental `cursor`
      // tracks `seq` monotonically so long tool turns never scroll past a cap.
      if (hasInteractiveWatchdogActivity(liveAgent, lastHostPrompt, cursor)) {
        healthyScheduledStreak.set(project.id, 0);
      }
      const lastAt = Math.max(lastHostPrompt, wd.lastStartedAt ?? 0, sessionActivity);
      const healthyRunning = autoStatus.status === 'running'
        && view.runningNodes.length > 0
        && !hasImmediateAttention(view);
      const streak = healthyRunning ? (healthyScheduledStreak.get(project.id) ?? 0) : 0;
      const adaptiveMultiplier = Math.min(WATCHDOG_HEALTHY_BACKOFF_MAX_MULT, 1 + streak);
      const nextCheckIntervalMs = effectiveCheckIntervalMs * adaptiveMultiplier;
      if (now - lastAt >= nextCheckIntervalMs) {
        const reason = autoStatus.status === 'paused' ? 'paused' : 'scheduled';
        const detail = autoStatus.status === 'paused'
          ? `当前处于暂停状态（${autoStatus.pauseReason || 'paused'}），请核查并处理。`
          : '';
        const sentRes = await nudgeIfIdle(project.id, { reason, detail, now }).catch((fault) => {
          reportFault('lab/watchdog.scheduledCheck', fault);
          return { sent: false };
        });
        if (sentRes.sent) {
          if (reason === 'paused' && TERMINAL_PAUSE_REASONS.has(autoStatus.pauseReason)) {
            const pausedKey = pauseNotificationKey(autoStatus, project.autoState?.startedAt ?? null);
            const existingPause = notifiedTerminalPause.get(project.id);
            const allNodesNow = store.listNodes(project.id);
            const hadUnsettledWork = hasUnsettledWatchdogWork(project, allNodesNow, now);
            notifiedTerminalPause.set(project.id, {
              key: pausedKey,
              at: now,
              beforeSeq: sentRes.beforeSeq,
              postSeq: sentRes.postSeq,
              beforeLastEventTime: sentRes.beforeLastEventTime,
              rpcId: sentRes.rpcId,
              generation: autoStatus.startedAt ?? project.autoState?.startedAt ?? null,
              pauseReason: autoStatus.pauseReason ?? null,
              lastPauseAt: autoStatus.lastPauseAt ?? 0,
              retries: existingPause && existingPause.key === pausedKey ? existingPause.retries : 0,
              exhausted: false,
              hadUnsettledWork,
              deferredForUnsettled: false,
              postDrainCount: existingPause && existingPause.key === pausedKey ? (existingPause.postDrainCount ?? 0) : 0,
              postDrainExhausted: false,
              nodeDigestAtNudge: nodeSettlementDigest(allNodesNow),
            });
          }
          if (reason === 'scheduled' && healthyRunning) {
            healthyScheduledStreak.set(project.id, Math.min(WATCHDOG_HEALTHY_BACKOFF_MAX_MULT - 1, streak + 1));
          } else {
            healthyScheduledStreak.set(project.id, 0);
          }
        }
      }
    }
  }

  function startSupervisor() {
    if (!unsubscribeAuto && typeof auto?.onEvent === 'function') {
      unsubscribeAuto = auto.onEvent((evt) => {
        handleAutoEvent(evt).catch((fault) => reportFault('lab/watchdog.onAutoEvent', fault));
      });
    }
    if (!timer && tickIntervalMs > 0) {
      timer = setInterval(() => {
        tick().catch((fault) => reportFault('lab/watchdog.timer', fault));
      }, tickIntervalMs);
      timer.unref?.();
    }
  }

  function dispose() {
    disposed = true;
    if (timer) clearInterval(timer);
    timer = null;
    if (unsubscribeAuto) {
      try { unsubscribeAuto(); } catch { /* ignore */ }
      unsubscribeAuto = null;
    }
    if (typeof ctx?.agents?.get === 'function') {
      try {
        for (const project of store.listProjects()) {
          const sid = project?.watchdog?.enabled === true ? project.watchdog.sessionId : null;
          if (!sid) continue;
          const live = ctx.agents.get(sid)?.agent ?? ctx.agents.get(sid) ?? null;
          if (live) safeCancelAgent(live, { kind: 'disposed' }, 'lab/watchdog.disposeCancel');
        }
      } catch { /* ignore */ }
    }
    sessionLocks.clear();
    lastPromptAt.clear();
    lastUrgentKey.clear();
    notifiedIssueKeys.clear();
    baselineFailureIds.clear();
    healthyScheduledStreak.clear();
    notifiedTerminalPause.clear();
    lifecycleRev.clear();
    interactiveScanState.clear();
  }

  return {
    ensureWatchdogSession,
    projectIdForSession,
    startWatchdog,
    beginWatchdogStop,
    finishWatchdogStop,
    stopWatchdog,
    updateWatchdogModel,
    getWatchdog,
    watchdogWait,
    setWatchdogGuidance,
    tick,
    startSupervisor,
    dispose,
  };
}
