/**
 * Shared runtime worker safety guards:
 *  1. Livelock detection policy for both autonomous and non-autonomous projects.
 *  2. Soft-warning + hard-cap step guard so a stuck worker cannot burn 1-4 hours
 *     of LLM turns before hitting its wall-clock deadline.
 */
import { randomUUID } from 'node:crypto';
import { createLivelockDetector, DEFAULT_LIVELOCK_WINDOW_MS } from './activity.js';

/** Default lightweight livelock window (15 min) for manual and standard auto projects. */
export const DEFAULT_NON_AUTONOMOUS_LIVELOCK_WINDOW_MS = 15 * 60_000;

/** Default per-attempt step limit for experiment/merge workers (0 disables).
 * 260 steps gives deep kernel/algorithmic workers enough continuous context
 * depth (~208-step soft warning, 260 hard stop) to match single-agent deep
 * optimization loops without premature mid-flight termination. */
export const DEFAULT_MAX_WORKER_STEPS = 260;
export const MIN_MAX_WORKER_STEPS = 10;
export const MAX_MAX_WORKER_STEPS = 1000;
export const WORKER_STEP_SOFT_RATIO = 0.8;

/**
 * Resolve livelock detector parameters for a project.
 * - Explicit `config.auto.livelockWindowMs === 0` disables detection.
 * - Explicit positive `livelockWindowMs` uses that exact window.
 * - Autonomous mode defaults to 10 min (`DEFAULT_LIVELOCK_WINDOW_MS`).
 * - Non-autonomous modes (manual / standard auto) default to a lightweight
 *   15-min window with conservative thresholds so legitimate long edits never
 *   false-positive while repetitive loops are still caught early.
 */
export function resolveLivelockOptions(project) {
  const raw = project?.config?.auto?.livelockWindowMs;
  if (raw === 0) return { windowMs: 0 };
  const isAutonomous = project?.mode === 'auto' && project?.autoState?.strategy === 'autonomous';
  const configured = Number(raw);
  if (Number.isFinite(configured) && configured > 0) {
    return {
      windowMs: configured,
      minEvents: 12,
      maxWindowSize: 32,
      maxUniqueSignatures: 2,
      dominanceRatio: 0.85,
    };
  }
  if (isAutonomous) {
    return {
      windowMs: DEFAULT_LIVELOCK_WINDOW_MS,
      minEvents: 12,
      maxWindowSize: 32,
      maxUniqueSignatures: 2,
      dominanceRatio: 0.85,
    };
  }
  return {
    windowMs: DEFAULT_NON_AUTONOMOUS_LIVELOCK_WINDOW_MS,
    minEvents: 14,
    maxWindowSize: 36,
    maxUniqueSignatures: 2,
    dominanceRatio: 0.88,
  };
}

export function createWorkerLivelockDetector(project) {
  const opts = resolveLivelockOptions(project);
  if (!opts.windowMs || opts.windowMs <= 0) return null;
  const detector = createLivelockDetector(opts);
  detector.windowMs = opts.windowMs;
  return detector;
}

/**
 * Resolve soft-warning and hard-cap worker step thresholds.
 * `config.maxWorkerSteps === 0` disables the guard.
 */
export function resolveWorkerStepLimits(project) {
  const raw = project?.config?.maxWorkerSteps;
  if (raw === 0) return { enabled: false, softSteps: 0, hardSteps: 0 };
  const parsed = Number(raw);
  const hardSteps = Number.isFinite(parsed) && parsed >= MIN_MAX_WORKER_STEPS
    ? Math.min(MAX_MAX_WORKER_STEPS, Math.trunc(parsed))
    : DEFAULT_MAX_WORKER_STEPS;
  const softSteps = Math.max(1, Math.min(hardSteps - 1, Math.floor(hardSteps * WORKER_STEP_SOFT_RATIO)));
  return { enabled: true, softSteps, hardSteps };
}

/**
 * Pure per-attempt step counter with one-shot soft warning and hard stop.
 * Counts `step/start` events when emitted; falls back to `assistant/message`
 * when a runtime/driver does not emit `step/start`, preventing double counting.
 */
export function createWorkerStepGuard(project) {
  const { enabled, softSteps, hardSteps } = resolveWorkerStepLimits(project);
  if (!enabled) return null;

  let steps = 0;
  let sawStepStart = false;
  let warned = false;
  let stopped = false;

  function observe(event) {
    if (stopped || !event || typeof event !== 'object') {
      return { action: 'none', steps, softSteps, hardSteps };
    }
    const type = typeof event.type === 'string' ? event.type : '';
    if (type === 'step/start') {
      if (!sawStepStart) {
        sawStepStart = true;
        // Reconcile if a preceding assistant/message was counted before the first step/start.
        steps = Math.max(steps, 1);
      } else {
        steps += 1;
      }
    } else if (type === 'assistant/message' && !sawStepStart) {
      steps += 1;
    } else {
      return { action: 'none', steps, softSteps, hardSteps };
    }

    if (steps > hardSteps) {
      stopped = true;
      return {
        action: 'hard_stop',
        steps,
        softSteps,
        hardSteps,
        code: 'worker_step_limit',
        message: `experiment worker exceeded the maximum step limit (${steps}/${hardSteps} steps); terminated early to prevent unbounded token spend`,
      };
    }
    if (!warned && steps >= softSteps) {
      warned = true;
      return {
        action: 'soft_warn',
        steps,
        softSteps,
        hardSteps,
        message: `Step budget warning (${steps}/${hardSteps} steps used): stop broad exploration, verify your current best changes, and submit your final report via structured_output before reaching ${hardSteps} steps.`,
      };
    }
    return { action: 'none', steps, softSteps, hardSteps };
  }

  return {
    observe,
    state: () => ({ steps, softSteps, hardSteps, warned, stopped }),
  };
}

/**
 * Best-effort delivery of a one-shot soft-warning nudge to a running DSH worker.
 * Prefers direct `agent.followup` when loaded in memory and falls back to
 * `ctx.subagents.sendMessage` through the node's anchor session.
 */
export async function deliverWorkerStepWarning({ ctx, sessionId, anchor = null, getAnchor = null, signal = undefined, message }) {
  if (!sessionId || !message) return false;
  const liveAgent = typeof ctx?.agents?.get === 'function'
    ? (ctx.agents.get(sessionId)?.agent ?? ctx.agents.get(sessionId) ?? null)
    : null;
  if (liveAgent && typeof liveAgent.followup === 'function') {
    liveAgent.followup({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: message }],
      source: { kind: 'user' },
    });
    return true;
  }
  if (typeof ctx?.subagents?.sendMessage === 'function') {
    const resolvedAnchor = anchor ?? (typeof getAnchor === 'function' ? await getAnchor() : null);
    if (!resolvedAnchor) return false;
    await ctx.subagents.sendMessage(resolvedAnchor, sessionId, [{ type: 'text', text: message }], { signal });
    return true;
  }
  return false;
}
