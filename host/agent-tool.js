/**
 * The `metainfer_lab` agent tool (fix for docs/issues/0001-agent-tool-scope-drift).
 *
 * DSH tool schemas are static and global, so the action enum cannot be narrowed
 * per preset. The allowlist is therefore enforced here and in the service: the
 * actor is derived from the DSH session (`exec.agent.session.header.meta.
 * agentPreset`), never from model arguments, and a disallowed action returns
 * `forbidden_action` with an actionable next step instead of silently exposing
 * the full surface to a worker.
 */
import { actorFromToolExecution, authorizeAction, authorizeWatchdogRequest } from './kernel/policy.js';
import { rejection, toActionable } from './kernel/errors.js';
import { publicView } from './kernel/actors.js';
import { sanitizePayloadForModel } from './redaction.js';
import { ESCALATION_REASON_CODES } from './kernel/intent.js';
import { DISPUTE_REASON_CODES, DISPUTE_RESOLUTIONS } from './kernel/disputes.js';
const ACTION_ENUM = [
  'dag_map',
  'dag_query',
  'dag_walk',
  'dag_get',
  'dag_diff',
  'ledger_read',
  'ledger_update',
  'claim_review',
  'release_review',
  'review_claims',
  'observe',
  'watchdog_wait',
  'watchdog_guidance',
  'disputes',
  'dispute_open',
  'arbitrate',
  'status_facts',
  'resource_status',
  'metrics',
  'explain_node',
  'trace_explain',
  'changes_since',
  'wal_query',
  'wal_latest',
  'collection_list',
  'collection_get',
  'collection_create',
  'collection_add',
  'collection_remove',
  'attribute_list',
  'attribute_set',
  'attribute_remove',
  'namespace_list',
  'namespace_register',
  'question_list',
  'question_get',
  'question_ask',
  'question_answer',
  'question_message',
  'question_resolve',
  'node_query',
  'slice_list',
  'slice_create',
  'slice_update',
  'slice_delete',
  'nodes_page',
  'disk_report',
  'disk_prune',
  'events_page',
  'runs_page',
  'set_priority',
  'resolve_high_review',
  'resident_open',
  'resident_call',
  'resident_close',
  'intent_submit',
  'intent_list',
  'intent_withdraw',
  'curator_reset',
  'expert_list',
  'expert_recall',
  'expert_create',
  'expert_delete',
  'expert_hire',
  'expert_invite',
  'expert_update',
  'expert_rollback',
  'expert_drain',
  'expert_fire',
  'curator_nominate',
  'curator_outcome',
  'dispatch_once',
  'health',
  'projects',
  'status',
  'create_project',
  'state',
  'get_node',
  'update_project',
  'update_node',
  'start_node',
  'retry_node',
  'escalate_node',
  'models',
  'cluster',
  'cluster_config',
  'cluster_config_update',
  'compile_placement',
  'validate_model',
  'delete_project',
  'cancel_node',
  'message_node',
  'node_files',
  'replay',
  'dashboard_get',
  'dashboard_update',
  'dashboard_refresh',
  'dashboard_chat',
  'dashboard_layout',
  'transcript',
  'successor',
  'create_merge',
  'finish_merge',
  'push_project',
  'gpu_job_run',
  'approve_node',
  'reject_node',
  'auto_start',
  'auto_stop',
  'auto_resume',
  'auto_status',
  'advance_migration',
  'deliver_to_main',
  'notify_test',
  'retention_plan',
  'runs',
  'run',
  'chat',
  'clear_chat',
  'copilot',
  'copilot_retune',
  'intake_read',
  'intake_patch',
  'intake_ready',
  'intake_start',
  'intake_message',
  'intake_confirm',
  'intake_discard',
];

export const AGENT_TOOL_PARAMETERS = {
  type: 'object',
  properties: {
        action: { type: 'string', enum: ACTION_ENUM },
        projectId: { type: 'string', description: 'the lab project id, e.g. "prj-0140a8b2" (call `projects` when unsure; a display label like "E0" is NOT accepted)' },
        project_id: { type: 'string', description: 'deprecated snake_case alias of projectId; prefer projectId' },
        node_id: { type: 'string', description: 'deprecated snake_case alias of nodeId; prefer nodeId' },
        run_id: { type: 'string', description: 'deprecated snake_case alias of runId; prefer runId' },
        session_id: { type: 'string', description: 'deprecated snake_case alias of sessionId; prefer sessionId' },
        intent_id: { type: 'string', description: 'deprecated snake_case alias of intentId; prefer intentId' },
        nodeId: { type: 'string' },
        text: { type: 'string', description: 'message text for message_node, or natural-language placement policy for compile_placement' },
        afterSeq: { type: 'number', description: 'transcript cursor' },
        after: { type: 'number', description: 'event sequence cursor for events_page' },
        timeoutSeconds: { type: 'number', description: 'for watchdog_wait: optional wait in seconds (default 0 for instant snapshot; max 60, ignores routine heartbeats)' },
        guidance: { type: 'string', description: 'for watchdog_guidance: active wrap-up or direction guidance injected into MetaInfer planning (empty string clears)' },
        wrapUp: { type: 'boolean', description: 'for watchdog_guidance: mark project as entering/exiting time-budget wrap-up convergence mode' },
        limit: { type: 'number', description: 'page size for transcript/replay/dag_query/nodes_page/events_page/runs_page (bounded by the Host)' },
        nodeLimit: { type: 'number', description: 'node page size for replay (bounded by the Host)' },
        config: { type: 'object', additionalProperties: true, description: 'config object: project config for create_project/update_project; set executionMode at creation only (local | cluster | opensandbox); devicePolicy: {allowedPhysicalDevices?: number[], physicalDevices?: number[]} at creation only, IDs are physical not logical; later changes require operator settings, cluster config patch for cluster_config_update' },
        force: { type: 'boolean', description: 'for cluster_config_update (apply while a GPU lease is active), deliver_to_main (allow merging when working tree has local edits, default false), or dashboard_refresh (refresh even if disabled)' },
        model: {
          anyOf: [
            { type: 'object', additionalProperties: true },
            { type: 'string' },
          ],
          description: 'model selection {profileId} or {provider,model,reasoningEffort?} for node edit/retry/escalate/successor/merge/validate_model, or model id string override for expert_hire',
        },
        upgrade: { type: 'boolean', description: 'for retry_node: escalate to the next stronger model attempt' },
        runId: { type: 'string', description: 'advisor/scheduler run id for action=run' },
        phase: { type: 'number', description: 'for advance_migration: target migration phase 1..3' },
        parity: { type: 'object', additionalProperties: true, description: 'for advance_migration: S14 parity result; {ok:true} is required for phase 2/3' },
        expertsMode: { type: 'string', enum: ['hierarchy', 'resident'], description: 'for advance_migration: expert topology' },
        contestMode: { type: 'string', enum: ['off', 'shadow', 'consensus'], description: 'for advance_migration: contest mode at phase 3' },
        dispatchStrategy: { type: 'string', enum: ['deterministic'], description: 'for advance_migration: dispatch strategy' },
        decision: { type: 'string', enum: ['defer', 'withdraw', 'keep'], description: 'chief high-review decision for action=resolve_high_review' },
        rationale: { type: 'string', description: 'rationale for resolve_high_review, intent_submit, or dispute_open (≤2,000 characters)' },
        ruleName: { type: 'string', description: 'automatic rule/policy name when a policy resolved the high review' },
        policyName: { type: 'string', description: 'alias for ruleName on a high-review policy decision' },
        whyNotDefer: { type: 'string', description: 'for withdraw: why this is a removal rather than a priority defer' },
        tool: { type: 'string', description: 'resident tool name for action=resident_call' },
        args: { type: 'object', additionalProperties: true, description: 'resident tool arguments for action=resident_call' },
        verifiedEvidence: { type: 'array', description: 'chief raw-data evidence pointers for action=resolve_high_review', items: { type: 'object', additionalProperties: true } },
        evidenceChain: { type: 'array', description: 'evidence chain for action=resolve_high_review', items: { type: 'object', additionalProperties: true } },
        name: { type: 'string' },
        repoPath: { type: 'string', description: 'absolute local directory; creation initializes Git and a local baseline if needed' },
        brief: { type: 'string' },
        initialPrompt: { type: 'string' },
        initialNodes: {
          type: 'array',
          description:
            'for create_project: 1..8 independent root nodes (no parent/child edge). Each item {title, prompt, needs?, cpuOnly?, timeboxMinutes?, executionProfile?, taskType?}; overrides initialPrompt when present.',
          items: {
            type: 'object',
            additionalProperties: true,
            properties: {
              title: { type: 'string' },
              prompt: { type: 'string' },
              needs: {
                anyOf: [
                  { type: 'object', additionalProperties: true },
                  { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'object', additionalProperties: true }] } },
                ],
              },
              cpuOnly: { type: 'boolean' },
              timeboxMinutes: { type: 'number' },
              executionProfile: { type: 'string' },
              taskType: { type: 'string' },
            },
            required: ['title', 'prompt'],
          },
        },
        baseBranch: { type: 'string' },
        executionProfile: { type: 'string', description: 'named execution profile for create_project/update_node/successor/create_merge' },
        taskType: { type: 'string', description: 'task type tag for execution profile routing' },
        successCriteria: { type: 'string', description: 'success criteria for node creation or edits' },
        createIfMissing: { type: 'boolean', description: 'for create_project/intake_confirm: create repoPath directory if missing' },
        allowNestedRepo: { type: 'boolean', description: 'for create_project/intake_confirm: allow initializing inside a nested git repo' },
        prompt: { type: 'string', description: 'for successor/continue/create: the node prompt (10..8000 chars). successor reads this field; text/initialPrompt are not aliases.' },
        timeboxMinutes: { type: 'integer', minimum: 1, maximum: 1440, description: 'for node edits, successor and merge; fixed sandbox limit 118 minutes' },
        cpuOnly: { type: 'boolean', description: 'for advisor-created or manual nodes: declare that the node needs no accelerator resources' },
        needs: {
          anyOf: [
            { type: 'object', additionalProperties: true },
            {
              type: 'array',
              items: {
                anyOf: [
                  { type: 'string' },
                  {
                    type: 'object',
                    properties: { key: { type: 'string' }, amount: { type: 'number' } },
                    required: ['key', 'amount'],
                    additionalProperties: false,
                  },
                ],
              },
            },
          ],
          description: 'node resource needs as {"gpu":2,"machines":2} or [{"key":"gpu","amount":2}]',
        },
        parentIds: { type: 'array', items: { type: 'string' }, description: 'for create_merge: 2 or more completed parent node ids' },
        summary: { type: 'string', description: 'for finish_merge: merge summary' },
        remote: { type: 'string', description: 'for push_project: remote name, default origin' },
        command: { type: 'string', description: 'for gpu_job_run: deterministic GPU shell command to run inside the node worktree' },
        cwd: { type: 'string', description: 'for gpu_job_run: optional relative working directory inside the node worktree' },
        gpu: { type: 'integer', minimum: 1, maximum: 64, description: 'for gpu_job_run: number of GPUs to borrow exclusively for this command (default 1)' },
        timeoutMinutes: { type: 'number', minimum: 0.1, maximum: 120, description: 'for gpu_job_run: strict command timeout in minutes (default 10)' },
        label: { type: 'string', description: 'for gpu_job_run: short human-readable label for the GPU job' },
        targetBranch: { type: 'string', description: 'for deliver_to_main: target branch in the main repository (default project baseBranch)' },
        deliveryBranchName: { type: 'string', description: 'for deliver_to_main: target git branch name to create/update (default "metainfer/deliver")' },
        applyToWorkdir: { type: 'boolean', description: 'for deliver_to_main: apply winning commit directly to the main repository directory (default true)' },
        writeManifest: { type: 'boolean', description: 'for deliver_to_main: whether to write METAINFER_DELIVERY.md manifest (default true)' },
        notifications: { type: 'object', additionalProperties: true, description: 'for notify_test: optional notification config override {enabled?, webhooks?: [{url, kind?, secret?}], allowPrivateNetwork?}' },
        removeWorktrees: { type: 'boolean', description: 'for delete_project: remove node worktree directories (branches/tags kept)' },
        removeGitRefs: { type: 'boolean', description: 'for delete_project: explicitly opt in to removing verified project-owned local branches and seal tags (default false; removeWorktrees alone never removes refs). Never affects remote refs.' },
        create: { type: 'boolean', description: 'for copilot: create a new private Copilot session instead of reusing the active one' },
        title: { type: 'string', description: 'for copilot: display title of a newly created Copilot session' },
        sessionId: { type: 'string', description: 'for copilot: switch to this existing private Copilot session id' },
        dashboardSpec: { type: 'object', additionalProperties: true, description: 'for dashboard_update: {title,prompt,mode,script,intervalMinutes,enabled}' },
        layouts: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'for dashboard_layout: [{id,x,y,w,h}]' },
        intakeId: { type: 'string', description: 'for intake_read/intake_patch/intake_ready: the new-project intake draft id' },
        filter: { type: 'object', additionalProperties: true, description: 'for dag_query: {status, subtreeOf, depth:{min,max}, since, text, parentId}' },
        select: { type: 'array', items: { type: 'string' }, description: 'for dag_query/dag_get: node fields to return (default compact)' },
        full: { type: 'boolean', description: 'for nodes_page: return full node records (default returns planning fields only)' },
        dryRun: { type: 'boolean', description: 'for disk_prune: preview the files that would move instead of moving them' },
        humanConfirmed: { type: 'boolean', description: 'for disk_prune: explicit operator confirmation required to move files' },
        cursor: { type: 'string', description: 'opaque cursor from a previous page; do not invent one' },
        order: { type: 'string', enum: ['created', 'recent', 'priority'], description: 'for dag_query: stable ordering' },
        from: { type: 'string', description: 'for dag_walk: starting node id' },
        direction: { type: 'string', enum: ['up', 'down', 'both', 'ancestors', 'descendants'], description: 'for dag_walk: traversal direction' },
        depth: { type: 'number', description: 'for dag_walk: maximum traversal hops' },
        by: { type: 'string', description: 'for dag_map: grouping key (e.g. status, depth, owner)' },
        sample: { type: 'number', description: 'for dag_map: sample node count per group' },
        limits: { type: 'object', additionalProperties: true, description: 'for ledger_read: optional per-section limits' },
        ttlMs: { type: 'number', description: 'for claim_review: review claim lease TTL in ms' },
        status: { type: 'string', description: 'for disputes: filter disputes by status' },
        disputeId: { type: 'string', description: 'for arbitrate: dispute id to resolve' },
        resolution: { type: 'string', enum: [...DISPUTE_RESOLUTIONS], description: 'for arbitrate: dispute resolution verdict' },
        type: { type: 'string', enum: [...DISPUTE_REASON_CODES], description: 'for dispute_open: dispute conflict class' },
        reasonCode: { type: 'string', description: 'for dispute_open: structured reason code (required when type=priority_inversion)' },
        position: { type: 'object', additionalProperties: true, description: 'for dispute_open: structured position claimed by the raiser' },
        subject: { type: 'object', additionalProperties: true, description: 'deprecated legacy alias ignored by dispute_open; use target and position' },
        parties: { type: 'array', items: { type: 'string' }, description: 'deprecated legacy alias ignored by dispute_open; raiser is derived from session actor' },
        authority: { type: 'string', description: 'deprecated legacy alias ignored by dispute_open; authority is derived by Host from type' },
        nodeIds: { type: 'array', items: { type: 'string' }, description: 'for dag_get: node ids (max 50)' },
        neighbors: { type: 'boolean', description: 'for dag_get: include direct parents/children (default true)' },
        op: { type: 'string', enum: ['open', 'confirm', 'rule_out'], description: 'for ledger_update' },
        id: { type: 'string', description: 'for ledger_update: claim id to confirm/rule_out; omit on open and one is minted' },
        hypothesis: { type: 'string', description: 'for ledger_update op=open' },
        evidence: { type: 'array', items: { type: 'object', additionalProperties: true, properties: { nodeId: { type: 'string' }, field: { type: 'string' }, quote: { type: 'string' }, kind: { type: 'string' }, ref: { type: 'string' }, note: { type: 'string' } } }, description: 'for dispute_open: evidence pointers {nodeId, field, quote?}; for ledger_update: evidence pointers {kind, ref, note?}; never log bodies' },
        reason: { type: 'string', description: 'for ledger_update op=rule_out or set_priority' },
        kind: { type: 'string', enum: ['dispatch', 'priority', 'proposal', 'review', 'curate', 'note', 'escalate'], description: 'for intent_submit/intent_list; escalate requires claim.reasonCode' },
        claim: {
          type: 'object',
          additionalProperties: true,
          description: 'for intent_submit: {action, strategy?, reason?, reasonCode?, evidence?}; reasonCode is required for action escalate and must be one of the checklist escalation codes',
          properties: {
            reasonCode: { type: 'string', enum: [...ESCALATION_REASON_CODES], description: 'B13 escalation reason; required when action=escalate' },
          },
        },
        chiefConfirmed: { type: 'boolean', description: 'for intent_submit: chief confirmation of a level-2/3 irreversible action; only a human or the chief preset may set it' },
        target: { type: 'object', additionalProperties: true, description: 'for intent_submit/dispute_open: {nodeId?, parentId?, action?}' },
        intentId: { type: 'string', description: 'for intent_withdraw: the pending intent to withdraw' },
        basis: {
          type: 'object',
          description: 'for intent_submit: {projectRevision, snapshotAgeMs, nodesSeen} the judgement read (default current revision with a fresh snapshot)',
          properties: {
            projectRevision: { type: 'integer', minimum: 0 },
            snapshotAgeMs: { type: 'integer', minimum: 0 },
            nodesSeen: { type: 'integer', minimum: 0 },
          },
          required: ['projectRevision', 'snapshotAgeMs', 'nodesSeen'],
          additionalProperties: false,
        },
        task: { type: 'string', description: 'for expert_recall: the task to match against expert descriptors' },
        expertId: { type: 'string', description: 'for expert_delete/expert_hire/expert_invite/expert_update/expert_rollback/expert_drain/expert_fire: the expert id (catalog or custom:<slug>)' },
        provider: { type: 'string', description: 'for expert_hire: optional provider override' },
        lens: { type: 'string', description: 'for expert_hire: optional review perspective' },
        ttlHours: { type: 'number', description: 'for expert_invite: temporary invite lifetime in hours (1..168)' },
        expert: { type: 'object', additionalProperties: true, description: 'for expert_create: {name, id, template, persona, model, tools, triggers, budget, level}; for expert_update: {persona, model, tools, budget, triggers, mayVeto, level}; mayExecute is read-only' },
        eventSeq: { type: 'number', description: 'for expert_rollback: the expert/updated event seq to undo; defaults to the latest update' },
        falseClose: { type: 'boolean', description: 'for curator_outcome: the applied nomination was a false close' },
        apply: { type: 'boolean', description: 'for curator_outcome: must be false; the curator never executes' },
        note: { type: 'string', description: 'for ledger_update op=confirm' },
        priority: { type: 'object', additionalProperties: true, description: 'for set_priority: {class, score?}' },
        class: { type: 'string', enum: ['p0', 'p1', 'p2', 'p3', 'deferred'], description: 'for set_priority' },
        score: { type: 'number', description: 'for set_priority: tie-breaker score' },
        sinceRevision: { type: 'number', description: 'for changes_since: return only records changed after this revision' },
        fromSeq: { type: 'number', description: 'for wal_query: exclusive lower bound — pass the last projectSeq (or public entry seq) you handled (cursor semantics)' },
        toSeq: { type: 'number', description: 'for wal_query: inclusive upper bound' },
        kinds: { type: 'array', items: { type: 'string' }, description: 'for wal_query: only these kinds (node.created / node.status / node.priority / node.title / node.updated / node.removed / node.snapshot)' },
        window: { type: 'number', description: 'for explain_node/trace_explain: event window size (bounded by the Host)' },
        values: { type: 'object', additionalProperties: true, description: 'for intake_patch: {fieldId: value} patch' },
        schema: { type: 'object', additionalProperties: true, description: 'for intake_start: the new-project form schema (fields with id/path/type/default/required)' },
        start: { type: 'boolean', description: 'for intake_confirm: start the root node after creating the project' },
      },
      required: ['action'],
      additionalProperties: false,
};

export function registerAgentTool(ctx, service) {
  return ctx.tools.register({
    name: 'metainfer_lab',
    description:
      'Drive the MetaInfer Research Lab: list projects, inspect node state, create a project bound to a git repo, start/cancel experiment nodes, continue a completed node, read a transcript, run one manual Step cycle, add a successor node, or inspect advisor/scheduler runs. Returns compact JSON as a string.',
    parameters: AGENT_TOOL_PARAMETERS,
    output: {
      schema: {
        type: 'object',
        properties: { result: { type: 'string' } },
        required: ['result'],
        additionalProperties: false,
      },
      render: (args, value) => {
        const text = value && typeof value.result === 'string' ? value.result : JSON.stringify(value);
        return [{ type: 'text', text: text.length > 20_000 ? `${text.slice(0, 20_000)}\n…[truncated]` : text }];
      },
    },
    // Outer envelope covers max `gpu_job_run` (120m command + queue wait +
    // cleanup margin = 127m), while every ordinary action enforces a strict
    // 300s per-action timeout inside `execute` so hung non-GPU calls never hide.
    timeoutMs: 7_620_000,
    async execute(args, exec) {
      const action = args?.action;
      let actor;
      try {
        actor = actorFromToolExecution(exec);
      } catch (error) {
        return { result: JSON.stringify(sanitizePayloadForModel(rejection(error?.code ?? 'caller_supplied_actor_key', error?.message ?? String(error)))) };
      }
      const verdict = authorizeAction(actor, action);
      if (!verdict.ok) {
        return { result: JSON.stringify(sanitizePayloadForModel(rejection(verdict.code, verdict.message, { allowed: verdict.allowed, preset: actor.preset }))) };
      }
      const watchdogVerdict = authorizeWatchdogRequest(actor, args, exec, {
        resolveBoundProjectId: (sessionId) => service.watchdogProjectIdForSession?.(sessionId) ?? null,
      });
      if (!watchdogVerdict.ok) {
        return { result: JSON.stringify(sanitizePayloadForModel(rejection(watchdogVerdict.code, watchdogVerdict.message, { preset: actor.preset }))) };
      }
      const DEFAULT_ACTION_TIMEOUT_MS = 300_000;
      let timer = null;
      try {
        const call = Promise.resolve().then(() => service.agentTool(args ?? {}, exec));
        const data = action === 'gpu_job_run'
          ? await call
          : await Promise.race([
              call,
              new Promise((_, reject) => {
                timer = setTimeout(() => {
                  const err = new Error(`metainfer_lab action "${String(action)}" timed out after ${DEFAULT_ACTION_TIMEOUT_MS / 1000}s`);
                  err.code = 'tool_timeout';
                  reject(err);
                }, DEFAULT_ACTION_TIMEOUT_MS);
                timer.unref?.();
              }),
            ]);
        return { result: JSON.stringify(sanitizePayloadForModel(publicView(data))) };
      } catch (error) {
        return { result: JSON.stringify(sanitizePayloadForModel(publicView(toActionable(error, { action })))) };
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  });
}
