/** Host-side activation adapter. Consumes an already granted envelope only. */
import { LabError } from '../git-engine.js';
import { cleanModelRef, nextTierSelection, validateModelSelection } from '../models.js';
import { EXECUTION_DRIVERS, isDshExecution, supportsOnDemandGpu } from '../execution.js';
import { ExecutionLog, executionLogPath } from '../execution-log.js';
import { newSessionId } from '../store.js';
import { startActivation } from '../subagent-compat.js';
import { prepareRemoteRun } from '../remote-run.js';
import { buildDecoupledGpuInstructions, DEFAULT_WORKER_PREFIX, WORKER_RULES } from '../prompts.js';
import { failureMessage } from '../failure.js';
import { isAutoGenerationCurrent } from '../dispatch/project-request.js';
import { DEFAULT_EXPERIMENT_STALL_MS, DEFAULT_LIVELOCK_WINDOW_MS, createLivelockDetector, experimentAttemptStalled, mergeAttemptStalled } from './activity.js';
import { formatLocalLeaseConstraint } from './merge.js';
import { attemptKey as keyOf, lifecycleFault, openAttempt, scopeOf as hostScope } from './attempt-lifecycle.js';

const hostCopy = structuredClone;
const DEVICE_INSTRUCTION = 'Run directly in this node’s machine worktree. Use only metainfer_device_exec for shell and file operations. The lease controls GPU access; physical IDs are listed in METAINFER_PHYSICAL_DEVICES. Do not override visibility, change device assignments, start containers, or leave background processes.';
const DEVICE_ON_DEMAND_INSTRUCTION = 'Run thinking, code editing, and CPU operations directly in this node’s machine worktree using metainfer_device_exec (which intentionally runs with 0 GPUs under kernel cgroup DevicePolicy=closed). For any GPU computation, call metainfer_lab with action "gpu_job_run" — the Host borrows GPUs from the project physical device policy inside a kernel cgroup and releases them immediately after exit. Never override visibility, start containers, or leave background processes.';
const WIP_CHECKPOINT_MS = 10 * 60_000;
const MERGE_STALL_SWEEP_MS = 60_000;

export function createHostLaunch({ ctx, git, store, hostAdmission, cluster, active, deadlines, lifetime, hostNode, hostLive,
  hostResult, hostChange, hostEnd, hostFinish, hostCleanupEntry, hostDisposeHandles, requireProject, requireNode, ensureAnchor,
  NODE_REPORT_SCHEMA, resolveNodeSelection, selectionToAgentOptions, mergePrompt, prepareMerge, onMergeTurnEnd, recordActivity }) {
  function releaseClusterLeaseHold(entry) {
    const hold = entry?.clusterLeaseHold;
    if (!hold) return;
    entry.clusterLeaseHold = null;
    try { hold.release?.(); } catch (error) { lifecycleFault('lease-unpin', error, entry); }
  }
  async function assertClusterHostPermitLive(entry) {
    if (entry.rawAdmissionLease?.broker !== 'cluster' && !entry.rawAdmissionLease?.devicePolicy) return;
    const current = hostLive(entry);
    const verified = await hostAdmission.verify(
      hostCopy(requireProject(entry.projectId)),
      current,
      hostCopy(entry.rawAdmissionLease),
      entry.decisionId,
    );
    hostLive(entry);
    if (verified !== true) {
      throw new LabError('host_budget_permit', 'Cluster lease was invalidated before worker activation', 409);
    }
  }
  /**
   * Append the node session's sandbox-mode override.
   *
   * GPU runtimes open device nodes (e.g. /dev/kfd) read-write; a workspace-write
   * file sandbox denies that open, leaving torch with `device_count() == 0` while
   * the shell itself still works. `auto` lifts only nodes that requested
   * GPU/machine resources, so CPU nodes stay confined by default.
   */
  function resolveNodeSandboxMode(project, node) {
    let mode = project?.config?.workerSandboxMode ?? 'auto';
    if (mode === 'auto') {
      const gpu = Number(node?.needs?.gpu ?? 0);
      const machines = Number(node?.needs?.machines ?? 0);
      mode = gpu > 0 || machines > 1 ? 'danger-full-access' : 'workspace-write';
    }
    return mode;
  }
  function seedNodeSandbox(sessionId, project, node) {
    const mode = resolveNodeSandboxMode(project, node);
    try {
      const session = ctx.agents.get(sessionId)?.session;
      if (session && typeof session.append === 'function') {
        session.append('sandbox/mode', { mode });
      }
    } catch (error) {
      lifecycleFault('sandbox-mode', error, node);
    }
  }
  function attachMonitoringTimers(entry, project, node) {
    // A 4-hour run must not lose everything when the timebox expires: checkpoint
    // the worktree periodically so a timeout still leaves commits behind.
    // Never run generic `git add -A` on merge nodes: an open conflict would be
    // committed with conflict markers still in the files.
    if (node.kind !== 'merge') {
      entry.wipTimer = setInterval(() => {
        if (entry.wipCommit || entry.done || entry.terminating || entry.phase !== 'running') return;
        const job = (async () => {
          try {
            const live = hostLive(entry);
            if (live.status !== 'running' || live.kind === 'merge') return;
            const wip = await git.commitWorktree(requireProject(entry.projectId), live, `wip(${live.id}): checkpoint`);
            if (wip?.committed && wip.head && !entry.done && !entry.terminating && entry.phase === 'running') {
              entry.livelock?.markProgress(Date.now());
              await hostChange(entry, 'node/wip_checkpoint', (n) => {
                if (n.git) n.git.headCommit = wip.head;
              });
            }
          } catch (error) { lifecycleFault('checkpoint', error, entry); }
        })();
        entry.wipCommit = job;
        job.finally(() => { if (entry.wipCommit === job) entry.wipCommit = null; });
      }, WIP_CHECKPOINT_MS);
      entry.wipTimer.unref?.();
    }
    // End a stalled merge or experiment turn early: a dead provider stream or
    // hung process must not hold a GPU past its silence threshold.
    if (node.kind === 'merge') {
      entry.stallTimer = setInterval(() => {
        void (async () => {
          try {
            if (entry.done || entry.terminating || entry.phase !== 'running') return;
            const live = hostLive(entry);
            if (!mergeAttemptStalled({ kind: live.kind ?? node.kind, phase: entry.phase,
              lastActivityAt: live.timestamps?.lastActivityAt ?? live.timestamps?.startedAt })) return;
            const last = Number(live.timestamps?.lastActivityAt ?? live.timestamps?.startedAt ?? 0);
            const idleMinutes = Math.max(1, Math.round((Date.now() - last) / 60_000));
            await hostEnd(entry, 'stall', { message: { code: 'merge_stalled',
              message: `merge turn was silent for ${idleMinutes} min (no session activity); the attempt was ended so the slot is freed and the merge can be retried` } });
          } catch (error) { lifecycleFault('stall', error, entry); }
        })();
      }, MERGE_STALL_SWEEP_MS);
      entry.stallTimer.unref?.();
    } else {
      const rawStallMinutes = project.config?.nodeStallMinutes;
      const parsedStallMinutes = rawStallMinutes !== null && rawStallMinutes !== undefined && rawStallMinutes !== ''
        ? Number(rawStallMinutes) : NaN;
      const workerStallMs = Number.isFinite(parsedStallMinutes)
        ? (parsedStallMinutes <= 0 ? 0 : Math.max(1, parsedStallMinutes) * 60_000)
        : DEFAULT_EXPERIMENT_STALL_MS;
      const rawLivelockMs = project.config?.auto?.livelockWindowMs;
      const isAutonomousProject = project.mode === 'auto' && project.autoState?.strategy === 'autonomous';
      const livelockWindowMs = rawLivelockMs === 0
        ? 0
        : (Number.isFinite(Number(rawLivelockMs)) && Number(rawLivelockMs) > 0
          ? Number(rawLivelockMs)
          : (isAutonomousProject ? DEFAULT_LIVELOCK_WINDOW_MS : 0));
      if (livelockWindowMs > 0) {
        entry.livelock = createLivelockDetector({ windowMs: livelockWindowMs });
      }
      if (workerStallMs > 0 || livelockWindowMs > 0) {
        entry.stallTimer = setInterval(() => {
          void (async () => {
            try {
              if (entry.done || entry.terminating || entry.phase !== 'running' || (entry.activeGpuJobs?.size > 0 || Boolean(entry.activeGpuJob))) return;
              const live = hostLive(entry);
              const now = Date.now();
              if (entry.livelock) {
                const liveCheck = entry.livelock.check(now);
                if (liveCheck.livelocked) {
                  const spanMinutes = Math.max(1, Math.round((liveCheck.spanMs ?? livelockWindowMs) / 60_000));
                  await hostEnd(entry, 'stall', { message: { code: 'worker_livelocked',
                    message: `experiment worker repeated the same no-progress pattern for ${spanMinutes} min (${liveCheck.count} events, ${liveCheck.unique} distinct signature(s), ratio=${liveCheck.ratio}); terminated early so GPU resources are freed` } });
                  return;
                }
              }
              if (workerStallMs <= 0) return;
              const effectiveLastActivity = Math.max(
                Number(live.timestamps?.lastActivityAt ?? 0),
                Number(live.timestamps?.startedAt ?? 0),
                Number(entry.lastGpuJobActivityAt ?? 0),
                Number(entry.lastExternalActivityAt ?? 0),
              );
              if (!experimentAttemptStalled({
                kind: live.kind ?? node.kind,
                phase: entry.phase,
                lastActivityAt: effectiveLastActivity,
                stallMs: workerStallMs,
              })) return;
              const last = effectiveLastActivity;
              const idleMinutes = Math.max(1, Math.round((now - last) / 60_000));
              await hostEnd(entry, 'stall', { message: { code: 'worker_stalled',
                message: `experiment turn was silent for ${idleMinutes} min (exceeded ${Math.round(workerStallMs / 60_000)}m stall threshold); terminated so GPU resources are freed` } });
            } catch (error) { lifecycleFault('stall', error, entry); }
          })();
        }, Math.min(MERGE_STALL_SWEEP_MS, 60_000));
        entry.stallTimer.unref?.();
      }
    }
  }
  function summarizeAncestorNode(parent, { isMergeParent = false } = {}) {
    const report = parent?.report && typeof parent.report === 'object' ? parent.report : null;
    const rawSummary = typeof report?.summary === 'string' && report.summary.trim()
      ? report.summary.trim()
      : (parent?.reportText ?? '').trim().slice(0, 600);
    const metrics = Array.isArray(report?.metrics)
      ? report.metrics
        .filter((item) => item && typeof item.name === 'string' && item.name.trim())
        .slice(0, 8)
        .map((item) => `${item.name.trim()}=${String(item.value ?? '').trim()}${item.unit ? ` ${String(item.unit).trim()}` : ''}`)
      : [];
    const pickList = (list, maxItems, maxChars = 220) => (Array.isArray(list)
      ? list
        .filter((item) => typeof item === 'string' && item.trim())
        .slice(0, maxItems)
        .map((item) => item.trim().slice(0, maxChars))
      : []);
    return {
      id: parent.id,
      title: parent.title,
      status: parent.status ?? null,
      summary: rawSummary,
      headCommit: parent.git?.headCommit ?? null,
      metrics,
      changes: pickList(report?.changes, 5),
      next: pickList(report?.next, 3),
      risks: pickList(report?.risks, 3),
      blockers: pickList(report?.blockers, 3),
      isMergeParent,
    };
  }

  function ancestorSummaries(projectId, nodeOrParentId, depth = 4) {
    const out = [];
    const visited = new Set();
    const startNode = nodeOrParentId && typeof nodeOrParentId === 'object' ? nodeOrParentId : null;
    let cursor = startNode ? startNode.parentId : nodeOrParentId;
    let guard = 0;
    while (cursor && guard < depth && !visited.has(cursor)) {
      visited.add(cursor);
      const parent = store.getNode(projectId, cursor);
      if (!parent) break;
      out.push(summarizeAncestorNode(parent));
      cursor = parent.parentId;
      guard += 1;
    }
    const extraParentIds = Array.isArray(startNode?.parentIds)
      ? startNode.parentIds.filter((id) => typeof id === 'string' && id && !visited.has(id))
      : [];
    for (const extraId of extraParentIds.slice(0, 4)) {
      visited.add(extraId);
      const extraParent = store.getNode(projectId, extraId);
      if (!extraParent) continue;
      out.push(summarizeAncestorNode(extraParent, { isMergeParent: true }));
    }
    return out;
  }

  function formatAncestorContext(ancestors, maxTotalChars = 6_000) {
    if (!Array.isArray(ancestors) || ancestors.length === 0) return '';
    const blocks = [];
    let used = 0;
    for (let index = 0; index < ancestors.length; index += 1) {
      const item = ancestors[index];
      const tag = item.isMergeParent ? ', merge-parent' : '';
      const header = `${index + 1}. [${item.id}${item.status ? `, ${item.status}` : ''}${tag} @ ${item.headCommit ?? 'n/a'}] ${item.title}`;
      const lines = [header, `   Summary: ${item.summary || '(no report)'}`];
      if (item.metrics.length > 0) lines.push(`   Metrics: ${item.metrics.join('; ')}`);
      if (item.changes.length > 0) lines.push(`   Changes: ${item.changes.join(' | ')}`);
      if (item.next.length > 0) lines.push(`   Next: ${item.next.join(' | ')}`);
      const caveats = [...item.risks, ...item.blockers].slice(0, 4);
      if (caveats.length > 0) lines.push(`   Risks/Blockers: ${caveats.join(' | ')}`);
      const block = lines.join('\n');
      if (used > 0 && used + block.length + 1 > maxTotalChars) {
        const remaining = maxTotalChars - used - 4;
        if (remaining > 80) blocks.push(`${block.slice(0, remaining)}...`);
        break;
      }
      blocks.push(block);
      used += block.length + 1;
    }
    return blocks.join('\n');
  }

  function workerPrompt(project, node, selection, remotePrompt = '', external = false) {
    const rawPrefix = typeof project.config?.prompts?.workerPrefix === 'string'
      ? project.config.prompts.workerPrefix.trim()
      : '';
    const customPrefix = rawPrefix || DEFAULT_WORKER_PREFIX;
    const needs = node.needs && Object.keys(node.needs).length > 0
      ? Object.entries(node.needs).map(([key, amount]) => `${key}=${amount}`).join(', ')
      : 'none';
    const requestedGpu = Number.isInteger(node.requestedGpu) && node.requestedGpu > 0 ? node.requestedGpu : 0;
    const hasExplicitZeroGpuPool = Boolean(
      project.config?.resourcePools
      && Object.hasOwn(project.config.resourcePools, 'gpu')
      && Number(project.config.resourcePools.gpu) === 0,
    );
    const poolGpu = Number.isInteger(project.config?.resourcePools?.gpu) && project.config.resourcePools.gpu > 0
      ? project.config.resourcePools.gpu
      : 0;
    const holdsPhysicalDevices = Array.isArray(node.lease?.physicalDevices) && node.lease.physicalDevices.length > 0;
    const onDemandActive = supportsOnDemandGpu(project.config, node.execution, node.kind ?? 'experiment')
      && node.cpuOnly !== true
      && !holdsPhysicalDevices
      && !(Number(node.needs?.gpu ?? 0) > 0 || Number(node.lease?.resources?.gpu ?? 0) > 0)
      && (!hasExplicitZeroGpuPool || requestedGpu > 0);
    const effectiveOnDemandGpuCap = requestedGpu > 0
      ? (poolGpu > 0 ? Math.min(requestedGpu, poolGpu) : requestedGpu)
      : (poolGpu > 0 ? poolGpu : 1);
    const nonGpuNeeds = node.needs && typeof node.needs === 'object'
      ? Object.entries(node.needs)
        .filter(([key, amount]) => key !== 'gpu' && Number(amount) > 0)
        .map(([key, amount]) => `${key}=${amount}`)
        .join(', ')
      : '';
    const resourceConstraintLine = node.cpuOnly === true
      ? `- Resources: CPU-only node (no GPUs allocated${nonGpuNeeds ? `; other needs: ${nonGpuNeeds}` : ''}). Do not launch GPU workloads or call gpu_job_run.`
      : onDemandActive
        ? `- Resources: thinking/coding session holds gpu=0 (on-demand GPU mode); on-demand GPU budget via \`gpu_job_run\`: up to ${effectiveOnDemandGpuCap} GPU${effectiveOnDemandGpuCap === 1 ? '' : 's'}${requestedGpu > 0 ? ` (requestedGpu=${requestedGpu})` : ''}${nonGpuNeeds ? `; other needs: ${nonGpuNeeds}` : ''}. Do not run GPU workloads directly in your shell or exceed this budget.`
        : `- Resources requested: ${needs}. Do not launch work beyond these.`;
    const ancestorList = ancestorSummaries(project.id, node);
    const ancestors = formatAncestorContext(ancestorList);
    const deviceRestricted = Boolean(node.lease?.devicePolicy || project.config?.devicePolicy);
    const baseRules = deviceRestricted
      ? WORKER_RULES.replace(
          /- GPU isolation rule \(hard requirement\):[\s\S]*?(?=\n- Clean up before you finish:)/,
          '- GPU isolation rule (hard requirement): NEVER hardcode, override, or set GPU visibility variables in commands or scripts (including `reproduce.sh`); the host lease enforces device access.',
        )
      : WORKER_RULES;
    const rules = external
      ? baseRules.split('\n').filter((line) => !line.includes('structured_output')).join('\n')
      : baseRules;
    return [
      ...(customPrefix ? ['# Project-specific worker instructions', customPrefix, ''] : []),
      '# Project',
      `Project ID: ${project.id}`,
      `Name: ${project.name}`,
      'Research goal / brief:',
      project.brief,
      '',
      '# Your node',
      `Node: ${node.id}`,
      // The title is a short label for humans and may be clamped for display. It is
      // deliberately NOT an instruction: only the Task and Success criteria sections
      // below define what this node must do.
      `Node title (label only, not an instruction): ${node.title}`,
      `Base commit: ${node.git.baseCommit}`,
      `Model for this attempt: ${selection?.provider ?? 'default'}/${selection?.model ?? 'default'}${selection?.reasoningEffort ? ` (reasoning effort: ${selection.reasoningEffort})` : ''}`,
      `Working directory: ${node.lease?.devicePolicy && node.execution?.runner === 'container' && project.config?.executionMode == null ? '/workspace' : node.git.worktreePath} (this is your isolated git worktree; work and commit ONLY inside it — NEVER write, copy, or mirror files directly into the main repository directory outside this worktree so MetaInfer Deliver can merge cleanly)`,
      '',
      '# Task',
      node.prompt,
      '',
      '# Success criteria',
      node.successCriteria || "The task's code/data/artifacts are written into the working directory and are reproducible.",
      '',
      '# Reference: ancestor experiments (titles are labels; the reports carry the findings)',
      ...(ancestors
        ? [
            'Treat ancestor reports as working notes, not infallible ground truth: if an ancestor claims a hardware instruction, compiler feature, or optimization path is "unsupported" or "impossible" without direct empirical proof (e.g., ISA/disassembly check or minimal microbenchmark), re-verify it directly on the target device instead of inheriting the assumption.',
            ancestors,
          ]
        : ['(this is the root experiment)']),
      '',
      '# Constraints',
      resourceConstraintLine,
      ...(formatLocalLeaseConstraint(node) ? [formatLocalLeaseConstraint(node)] : []),
      ...(node.needs?.machines > 1 ? [`- Placement: ${node.needs.machines} remote machines (fleet lease).`] : []),
      `- Time box: ${Math.round((node.timeboxMs ?? 600000) / 60000)} minutes (hard deadline enforced by the lab).`,
      rules,
      ...(onDemandActive
        ? ['', buildDecoupledGpuInstructions({
            projectId: project.id,
            nodeId: node.id,
            requestedGpu,
            poolGpu,
            devicePolicy: project.config?.devicePolicy ?? null,
          })]
        : []),
      ...(external ? [
        '',
        '# Final response contract',
        'End your final answer with exactly one fenced JSON object:',
        '```json',
        '{"summary":"...","changes":["..."],"metrics":[{"name":"...","value":"...","unit":"..."}],"reproduce":["..."],"success":true,"blockers":[],"next":[],"risks":[]}',
        '```',
        'Do not call structured_output; the Host stores this block as the node report.',
      ] : []),
      remotePrompt,
    ].join('\n');
  }

  async function startExternalNode(project, node, execution, managed) {
    const driver = EXECUTION_DRIVERS[execution.driver];
    if (typeof driver !== 'function') {
      throw new LabError('unavailable', `execution driver "${execution.driver}" is not registered`, 503);
    }
    const runId = `${node.id}-a${node.currentAttempt}`;
    const log = new ExecutionLog(executionLogPath(project.id, node.id, runId));
    await log.init();
    hostLive(managed);
    await log.append({
      type: 'run/started',
      profile: execution.profile,
      driver: execution.driver,
      model: execution.model ?? null,
      reasoningEffort: execution.reasoningEffort ?? null,
      worktreePath: node.git.worktreePath,
    });
    node.executionRun = {
      runId,
      profile: execution.profile,
      driver: execution.driver,
      model: execution.model ?? null,
      reasoningEffort: execution.reasoningEffort ?? null,
      logPath: log.filePath,
      status: 'running',
      startedAt: Date.now(),
    };
    await hostChange(managed, 'node/execution_started', current => { current.executionRun = hostCopy(node.executionRun); });
    hostLive(managed);
    const controller = managed.controller;
    let settled = false;
    const prompt = workerPrompt(project, node, null, '', true);
    const resolvedSandboxMode = execution.sandboxMode || resolveNodeSandboxMode(project, node);
    managed.launchAttempted = true;
    const resultPromise = (async () => {
      try {
        hostLive(managed);
        const result = await driver({
          cwd: node.git.worktreePath,
          prompt,
          outputSchema: NODE_REPORT_SCHEMA,
          model: execution.model,
          reasoningEffort: execution.reasoningEffort,
          codexPath: execution.codexPath,
          sandboxMode: resolvedSandboxMode,
          projectSandboxMode: project.config?.workerSandboxMode,
          needs: node.needs,
          signal: controller.signal,
          threadId: node.executionThreadId,
          onEvent: (event) => {
            const now = Date.now();
            managed.lastExternalActivityAt = now;
            if (event?.usage && typeof event.usage === 'object') {
              managed.lastExternalUsage = event.usage;
            }
            if (typeof recordActivity === 'function' && managed.phase === 'running' && !managed.done && !managed.terminating) {
              Promise.resolve(recordActivity(managed, event ?? { type: 'step/progress' }, now))
                .catch((error) => lifecycleFault('external-activity', error, managed));
            }
            return log.append(event);
          },
        });
        await log.append({
          type: 'run/completed',
          threadId: result.threadId ?? null,
          finalResponse: result.finalResponse ?? '',
          usage: result.usage ?? null,
        });
        return {
          stopReason: 'completed',
          output: [{ type: 'text', text: result.finalResponse ?? '' }],
          structured: result.report ?? null,
          usage: result.usage ?? null,
          threadId: result.threadId ?? null,
        };
      } catch (error) {
        await log.append({
          type: 'run/failed',
          message: error instanceof Error ? error.message : String(error),
        });
        throw error;
      } finally {
        settled = true;
      }
    })();
    const activation = {
      result: resultPromise,
      dispose: async () => {
        if (settled) return;
        controller.abort();
        await log.append({ type: 'run/cancelled' });
        await resultPromise.catch(error => lifecycleFault('external-abort', error, managed));
      },
    };
    const entry = managed;
    Object.assign(entry, { activation, activationSettled: false, phase: 'running', mode: 'experiment', external: true, execution, executionLog: log });
    hostLive(managed);
    attachMonitoringTimers(entry, project, node);
    resultPromise.then(
      result => { entry.activationSettled = true; return hostFinish(entry, result); },
      error => { entry.activationSettled = true; return hostFinish(entry, null, error); },
    ).catch(error => lifecycleFault('external-finish', error, entry));
    return hostResult(entry, 'started');
  }
  async function hostStart(projectId, nodeId, options) {
    const project = hostCopy(requireProject(projectId)), node = hostCopy(requireNode(projectId, nodeId));
    if (node.status !== 'planned') throw new LabError('node_not_startable', 'Host node is not planned', 409);
    const rawAdmissionLease = hostCopy(options.lease);
    if (await hostAdmission.verify(project, node, rawAdmissionLease, options.decisionId) !== true) throw new LabError('host_budget_permit', 'Host admission lease could not be verified', 409);
    const key = keyOf(projectId, nodeId);
    const entry = { projectId, nodeId, rawAdmissionLease, decisionId: options.decisionId,
      autoGeneration: options.autoGeneration ?? rawAdmissionLease.autoGeneration,
      owner: hostScope(node), node, project, phase: 'authorizing', controller: new AbortController() };
    hostNode(entry);
    if (lifetime.signal.aborted) throw new LabError('runtime_disposed', 'Host is shutting down.', 409);
    if (active.has(key)) return hostResult(entry, 'held', 'HOST_ALREADY_ACTIVE');
    active.set(key, entry);
    try {
      const execution = node.execution ?? { driver: 'dsh' }, external = !isDshExecution(execution);
      let selection;
      if (external) selection = { provider: `execution:${execution.profile}`, model: execution.model ?? 'native', source: 'execution-profile' };
      else if (options.model || options.upgrade === true) {
        const requested = options.model ?? nextTierSelection(project, node.modelResolved ?? node.model);
        if (!requested) throw new LabError('no_upgrade', 'No stronger model profile is configured', 409);
        selection = await validateModelSelection(ctx, project, cleanModelRef(requested));
      } else selection = await resolveNodeSelection(project, node, node.kind === 'merge' ? 'merge' : 'worker');
      hostNode(entry);
      if (rawAdmissionLease.broker === 'cluster') {
        const preCommitOk = await hostAdmission.verify(
          hostCopy(requireProject(projectId)),
          hostNode(entry),
          hostCopy(rawAdmissionLease),
          options.decisionId,
        );
        if (preCommitOk !== true) {
          throw new LabError('host_budget_permit', 'Cluster lease was invalidated before start commit', 409);
        }
        if (typeof cluster?.holdLease === 'function') {
          const leaseHold = cluster.holdLease(rawAdmissionLease.leaseId);
          if (leaseHold?.ok !== true) {
            throw new LabError('host_budget_permit', `Cluster lease could not be pinned for launch: ${leaseHold?.reason ?? 'invalid'}`, 409);
          }
          entry.clusterLeaseHold = leaseHold;
        }
      }
      const started = await hostChange(entry, 'node/started', (n, ownerProject) => {
        if (n.status !== 'planned' || entry.phase !== 'authorizing') throw new LabError('host_budget_held', 'Host start was cancelled', 409);
        if (rawAdmissionLease.broker === 'cluster' && typeof cluster?.isLeaseLiveSync === 'function' && cluster.isLeaseLiveSync(rawAdmissionLease.leaseId) !== true) {
          throw new LabError('host_budget_permit', 'Cluster lease was invalidated before start commit', 409);
        }
        openAttempt(n, { project: ownerProject, lease: rawAdmissionLease, sessionId: newSessionId(), anchorSessionId: newSessionId(),
          selection, now: Date.now(), autoGeneration: entry.autoGeneration });
        if (options.model || options.upgrade === true) n.model = cleanModelRef(selection);
        n.lease = hostCopy(rawAdmissionLease);
      }, { ...options, ...(selection?.effortFallbackFrom ? { data: { model_effort_fallback: { from: selection.effortFallbackFrom, to: selection.reasoningEffort, provider: selection.provider, model: selection.model } } } : {}) });
      entry.owner = hostScope(started); entry.node = started; entry.phase = 'preparing';
      deadlines.set(key, started.deadlineAt);
      hostLive(entry);
      let gate;
      try { gate = await hostAdmission.beforeEffects(projectId, nodeId, hostCopy(rawAdmissionLease)); }
      catch (error) { lifecycleFault('before-effects', error, entry); gate = { ok: false, held: true }; }
      hostLive(entry);
      if (gate?.ok !== true) {
        await hostChange(entry, 'node/host_budget_gate', n => { n.hostBudgetGate = { attempt: n.currentAttempt, sessionId: n.sessionId, code: 'HOST_EFFECTS_UNCONFIRMED', at: Date.now() }; });
        entry.phase = 'held';
        releaseClusterLeaseHold(entry);
        if (active.get(key) === entry) {
          active.delete(key);
          deadlines.delete(key);
        }
        return hostResult(entry, 'held', 'HOST_EFFECTS_UNCONFIRMED');
      }
      await git.ensureWorktree(project, hostLive(entry)); hostLive(entry);
      if (!isAutoGenerationCurrent(requireProject(projectId), entry.autoGeneration)) throw new LabError('auto_stopped', 'Automatic run stopped.', 409);
      if (external) {
        if (node.kind === 'merge' || rawAdmissionLease.devicePolicy || rawAdmissionLease.placement === 'fleet') throw new LabError('unsupported', 'External execution requires a local non-merge Host attempt', 409);
        await assertClusterHostPermitLive(entry);
        return await startExternalNode(project, hostLive(entry), execution, entry);
      }
      if (rawAdmissionLease.devicePolicy && hostAdmission.preflightDevice) {
        await assertClusterHostPermitLive(entry);
        await hostAdmission.preflightDevice(hostCopy(hostLive(entry)), entry.controller.signal);
        hostLive(entry);
      }
      const anchor = await ensureAnchor(project, hostLive(entry)); hostLive(entry);
      let remotePrompt = '';
      if (rawAdmissionLease.placement === 'fleet') {
        const remote = await prepareRemoteRun({ project, node: hostLive(entry), lease: rawAdmissionLease, cluster }); hostLive(entry);
        remotePrompt = remote.prompt;
        await hostChange(entry, 'node/remote_prepared', n => { n.remote = { mode: 'fleet', dir: '.dshex-run', leaseId: rawAdmissionLease.leaseId, machineIds: (rawAdmissionLease.machines ?? []).map(group => group.machineId) }; });
      }
      if (node.kind === 'merge') {
        await prepareMerge(project, hostLive(entry), entry);
        const preparedMerge = hostLive(entry).merge;
        if (preparedMerge?.state === 'failed') {
          // Never start a merge worker on a tree that is not in a mergeable
          // state: the old code reported `clean` and the worker had nothing to do.
          throw new LabError('merge_prepare_failed', preparedMerge.error || 'merge preparation failed', 409);
        }
      }
      await assertClusterHostPermitLive(entry);
      const current = hostLive(entry);
      if (!isAutoGenerationCurrent(requireProject(projectId), entry.autoGeneration)) throw new LabError('auto_stopped', 'Automatic run stopped.', 409);
      const restricted = Boolean(rawAdmissionLease.devicePolicy);
      const restrictedOnDemand = restricted
        && supportsOnDemandGpu(project.config, current.execution, current.kind ?? 'experiment')
        && current.cpuOnly !== true
        && !(Array.isArray(rawAdmissionLease.physicalDevices) && rawAdmissionLease.physicalDevices.length > 0)
        && Number(rawAdmissionLease.resources?.gpu ?? 0) === 0;
      const prompt = node.kind === 'merge' ? mergePrompt(project, current, selection, remotePrompt) : workerPrompt(project, current, selection, remotePrompt);
      entry.launchAttempted = true;
      entry.mode = node.kind === 'merge' ? 'merge' : 'experiment';
      const rawStartPromise = startActivation(ctx, { provider: 'spawn', label: `mir/${projectId}/${nodeId}`, delivery: 'caller', signal: entry.controller.signal, childId: current.sessionId,
        request: { parent: anchor, cwd: current.git.worktreePath, prompt: [{ type: 'text', text: restricted ? `${prompt}\n${restrictedOnDemand ? DEVICE_ON_DEMAND_INSTRUCTION : DEVICE_INSTRUCTION}` : prompt }],
          agentPreset: restricted ? 'lab-device-worker' : node.kind === 'merge' ? 'lab-merge' : 'lab-worker',
          agentOptions: selectionToAgentOptions(selection), ...(node.kind === 'merge' ? {} : { outputSchema: NODE_REPORT_SCHEMA }) } });
      const attachedPromise = Promise.resolve(rawStartPromise).then(
        (act) => {
          if (entry.activationPending === attachedPromise) entry.activationPending = null;
          if (act) {
            entry.activation = act;
            entry.activationSettled = false;
            if (act.result && typeof act.result.then === 'function') {
              act.result.then(
                result => {
                  entry.activationSettled = true;
                  return node.kind === 'merge' ? onMergeTurnEnd(entry, result) : hostFinish(entry, result);
                },
                error => {
                  entry.activationSettled = true;
                  return hostFinish(entry, null, error);
                },
              ).catch(error => lifecycleFault('worker-result', error, entry));
            }
          }
          return act;
        },
        (err) => {
          if (entry.activationPending === attachedPromise) entry.activationPending = null;
          throw err;
        },
      );
      entry.activationPending = attachedPromise;
      await attachedPromise;
      hostLive(entry);
      entry.phase = 'running';
      attachMonitoringTimers(entry, project, node);
      if (!restricted) seedNodeSandbox(current.sessionId, project, current);
      return hostResult(entry, 'started');
    } catch (error) {
      if (entry.terminating) {
        try { await entry.terminating; } catch (termError) { lifecycleFault('late-terminate', termError, entry); }
      }
      if (entry.done) {
        try { await hostDisposeHandles(entry); } catch (dispError) { lifecycleFault('late-dispose', dispError, entry); }
        return hostResult(entry, 'held', 'HOST_ATTEMPT_TERMINATED');
      }
      if (entry.stopUnconfirmed) {
        return hostResult(entry, 'held', 'HOST_STOP_UNCONFIRMED');
      }
      try { hostNode(entry); } catch (scopeError) { lifecycleFault('start-owner', scopeError, entry); await hostCleanupEntry(entry); return hostResult(entry, 'held', 'HOST_OWNER_CHANGED'); }
      if (entry.owner.currentAttempt === (node.currentAttempt ?? 0)) {
        releaseClusterLeaseHold(entry);
        if (active.get(key) === entry) {
          active.delete(key);
          deadlines.delete(key);
        }
        throw error;
      }
      const ended = await hostEnd(entry, error.code === 'host_deadline' ? 'timeout' : error.code === 'auto_stopped' ? 'cancel' : 'failure', { message: failureMessage(error) });
      if (!ended?.startOutcome) {
        const code = error.code === 'host_budget_permit'
          ? 'HOST_PERMIT_LOST'
          : error.code === 'host_deadline'
            ? 'HOST_DEADLINE'
            : error.code === 'auto_stopped'
              ? 'AUTO_STOPPED'
              : String(error.code ?? 'HOST_START_FAILED').toUpperCase();
        return {
          ...(ended && typeof ended === 'object' ? ended : {}),
          startOutcome: {
            status: 'held',
            retryable: false,
            code,
            attempt: entry.owner?.currentAttempt ?? null,
            sessionId: entry.owner?.sessionId ?? null,
          },
        };
      }
      return ended;
    }
  }
  return { hostStart, releaseClusterLeaseHold };
}
