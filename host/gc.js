import { randomUUID } from 'node:crypto';
import { DEFAULT_GC_PROMPT } from './prompts.js';
import { assertModelSchema } from './schema-check.js';
import { startActivation } from './subagent-compat.js';
import { resolveModelSelection } from './models.js';

/**
 * GC (after-care) runner: after a deterministic termination, spawn one cheap
 * lab-gc agent to explain what happened and flag leftovers. It never participates
 * in killing or resource release — those happen in runtime.terminate().
 */
export const GC_SCHEMA = {
  type: 'object',
  properties: {
    cause: { type: 'string' },
    leftovers: { type: 'array', items: { type: 'string' } },
    cleanupRequested: { type: 'boolean' },
    recommendation: {
      type: 'string',
      enum: ['retry', 'split_into_smaller_nodes', 'extend_timebox', 'abandon_branch', 'none'],
    },
    summary: { type: 'string' },
  },
  required: ['cause', 'leftovers', 'cleanupRequested', 'recommendation', 'summary'],
  additionalProperties: false,
};

function blocksText(blocks) {
  if (!Array.isArray(blocks)) return '';
  return blocks
    .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

function gcPrompt(project, node, termination) {
  const payload = {
    project: { name: project.name, brief: project.brief },
    node: {
      id: node.id,
      title: node.title,
      prompt: node.prompt,
      timeboxMinutes: Math.round((node.timeboxMs ?? 0) / 60_000),
      needs: node.needs ?? {},
      worktreePath: node.git?.worktreePath,
      lastReport: node.report?.summary ?? node.reportText ?? null,
      error: node.error ?? null,
      followUps: node.followUps?.length ?? 0,
    },
    termination,
  };
  const custom = project.config?.prompts?.gc;
  return [
    custom && custom.trim() ? custom.trim() : DEFAULT_GC_PROMPT,
    'The deterministic watchdog already killed this node\'s agent tree and processes; the Host has',
    'already released its resources. You never decide whether to kill anything. Read the report below,',
    'inspect the worktree read-only if useful, and produce a short postmortem.',
    '',
    'Rules:',
    '1. Explain the likely cause (task too large, wrong approach, tool hang, environment issue).',
    '2. Report leftovers from the Reaper report; if something still looks leaked, say exactly what.',
    '3. Recommend one of: retry / split_into_smaller_nodes / extend_timebox / abandon_branch / none.',
    '4. Keep it factual and short; submit via structured_output.',
    '',
    '# Report',
    JSON.stringify(payload, null, 2),
  ].join('\n');
}

/**
 * @param {{ctx: object, store: object, orchestrator: object}} deps
 */
export function createGcRunner({ ctx, store, orchestrator, kernel, start = startActivation }) {
  const inFlight = new Set();
  const lifetime = new AbortController();

  async function run(projectId, nodeId, termination) {
    const key = `${projectId}__${nodeId}`;
    if (inFlight.has(key)) return null;
    inFlight.add(key);
    try {
      const project = store.getProject(projectId);
      const node = store.getNode(projectId, nodeId);
      if (!project || !node) return null;
      const controller = await orchestrator.ensureController(project);
      // The DSH subagent API now requires an explicit provider/model. Every other
      // spawn (worker, merge, dashboard) passes them; gc did not, so every
      // postmortem died in 1-8s with "gc stopped: error" and was never noticed
      // because the breaker only counts planning roles (bug #27, reported by 08).
      const selection = resolveModelSelection(ctx, project, null, 'gc');
      const id = `run-${Math.random().toString(36).slice(2, 10)}`;
      const sessionId = `session-${randomUUID()}`;
      const record = {
        id,
        projectId,
        cycleId: null,
        role: 'gc',
        sessionId,
        // Same shape as worker/lead runs (beginAttempt): provider+model (+ effort),
        // so a gc run is indistinguishable in form from the run it postmortems.
        model: {
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
          source: selection.source ?? 'default',
        },
        status: 'running',
        inputSnapshot: { nodeId, termination },
        startedAt: Date.now(),
      };
      // WP P1.7: run records and the postmortem node update are one commit.
      if (!kernel?.executor) throw new Error('gc requires kernel.executor');
      const commit = (mutations, causeId) => kernel.executor.commit(projectId, {
        actor: { kind: 'system', id: 'gc' },
        causeId,
        mutations,
      });
      const startCommit = await commit([{ op: 'run.put', run: record, eventType: 'gc/started' }], `${nodeId}-gc-${id}`);
      if (startCommit.ok !== true) throw new Error(startCommit.message ?? 'gc start commit failed');
      let result = null;
      let failure = null;
      let activation;
      try {
        assertModelSchema(GC_SCHEMA, 'gc');
        activation = await start(ctx, {
          provider: 'spawn',
          label: `mirl-gc/${projectId}/${nodeId}`,
          delivery: 'caller',
          signal: lifetime.signal,
          childId: sessionId,
          request: {
            parent: controller,
            cwd: project.repo.path,
            prompt: [{ type: 'text', text: gcPrompt(project, node, termination) }],
            agentPreset: 'lab-gc',
            outputSchema: GC_SCHEMA,
            agentOptions: {
              provider: selection.provider,
              model: selection.model,
              ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
            },
          },
        });
        result = await Promise.race([
          activation.result,
          new Promise((_, reject) => {
            // Postmortem GC runs go through the reasoning model and routinely
            // exceed two minutes; the old 120s cap failed 5/5 attempts in a
            // 30-minute window (#43). Give the run a real chance to finish.
            const timer = setTimeout(() => reject(new Error('gc run timed out')), 300_000);
            timer.unref?.();
          }),
        ]);
        if (result?.stopReason !== 'completed') failure = new Error(`gc stopped: ${result?.stopReason}`);
      } catch (error) {
        failure = error;
      } finally {
        if (activation) {
          try {
            await activation.dispose();
          } catch {
            // already settled
          }
        }
      }
      record.endedAt = Date.now();
      if (failure) {
        record.status = 'failed';
        record.error = failure instanceof Error ? failure.message : String(failure);
      } else {
        record.status = 'completed';
        record.output = result?.structured ?? null;
        if (!record.output) record.rawText = blocksText(result?.output);
      }
      const current = store.getNode(projectId, nodeId);
      const mutations = [{ op: 'run.put', run: record, eventType: 'gc/finished' }];
      if (current) {
        current.termination = { ...(current.termination ?? termination), gcRunId: id, gcPostmortem: record.output ?? null };
        mutations.push({
          op: 'node.put',
          node: current,
          eventType: 'gc/finished',
          eventData: { runId: id, status: record.status, recommendation: record.output?.recommendation ?? null },
        });
      }
      const endCommit = await commit(mutations, `${nodeId}-gc-${id}`);
      if (endCommit.ok !== true) throw new Error(endCommit.message ?? 'gc finish commit failed');
      return record;
    } catch {
      return null;
    } finally {
      inFlight.delete(key);
    }
  }

  function dispose() {
    lifetime.abort();
  }

  return { run, dispose };
}
