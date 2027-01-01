import { reportFault } from '../observability/faults.js';
import { LabError } from '../git-engine.js';
import { registeredProviderIds } from '../models.js';
import { rejection } from '../kernel/errors.js';
import { DEFAULT_ROTATION_DAYS, branchIdOf, rotationPlan } from '../experts/rotation.js';
import { actorForSession, actorFromToolExecution } from '../kernel/policy.js';
import { publicView } from '../kernel/actors.js';
import { basisFor, createIntent, intentId, intentMutation } from '../kernel/intent.js';
import { EXPERT_TEMPLATE_CATALOG, EXPERT_TOOL_CATALOG, EXPERT_TRIGGER_CATALOG, EXPERT_TOOL_NAMES as REGISTRY_TOOL_NAMES, listExpertDescriptors, getExpertDescriptor, getExpertTemplateDescriptor, computeExpertMetrics } from '../experts/registry.js';
import { recallExperts } from '../experts/similarity.js';
import { applyNomination } from '../experts/curator.js';
import { filterVisibleExperts } from '../experts/hierarchy.js';
import { windowWallBudgetOf } from '../experts/planning.js';
import { text, integer, actorFromDisputeExecution } from './config.js';

export function createExperts({
  requireProject, commitMutations, commitProjectFields, copilotEntriesOf, curator, ctx,
  store, git, orchestrator, kernel,
  }) {


  const EXPERT_LIFECYCLE_STATUSES = Object.freeze(['active', 'draining', 'retired']);

  function expertRosterOf(project) {
    const raw = project?.config?.experts;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((row) => row && typeof row === 'object' && typeof row.expertId === 'string')
      .map((row) => structuredClone(row));
  }

  function expertRosterRow(project, expertId) {
    return expertRosterOf(project).find((row) => row.expertId === expertId) ?? null;
  }

  function expertLifecycleOf(project, expertId) {
    const row = expertRosterRow(project, expertId);
    if (!row) return { status: 'catalog', active: false };
    const lifecycle = {
      status: EXPERT_LIFECYCLE_STATUSES.includes(row.status) ? row.status : 'retired',
      active: row.status === 'active' && !(row.temporary === true && Number(row.expiresAt) > 0 && Number(row.expiresAt) <= Date.now()),
      hiredAt: row.hiredAt ?? null,
      hiredBy: row.hiredBy ?? null,
      drainedAt: row.drainedAt ?? null,
      retiredAt: row.retiredAt ?? null,
      temporary: row.temporary === true,
      invitedAt: row.invitedAt ?? null,
      expiresAt: row.expiresAt ?? null,
      expired: row.temporary === true && Number(row.expiresAt) > 0 && Number(row.expiresAt) <= Date.now(),
    };
    return lifecycle;
  }

  /** An empty roster means the catalog is available; a non-empty roster is the source of truth. */
  function recruitabilityOf(project) {
    const roster = expertRosterOf(project);
    if (roster.length === 0) return allExpertDescriptorsOf(project).map((descriptor) => effectiveExpertDescriptor(project, descriptor.id));
    const now = Date.now();
    const active = new Set(roster
      .filter((row) => row.status === 'active' && !(row.temporary === true && Number(row.expiresAt) > 0 && Number(row.expiresAt) <= now))
      .map((row) => row.expertId));
    return allExpertDescriptorsOf(project)
      .filter((descriptor) => active.has(descriptor.id))
      .map((descriptor) => effectiveExpertDescriptor(project, descriptor.id));
  }

  // ---- project-level expert overrides ---------------------------------------
  // The catalog stays immutable. A project edits these seven fields; mayExecute
  // is deliberately absent because only the Host may commit mutations.
  const EXPERT_EDITABLE_FIELDS = Object.freeze(['persona', 'model', 'tools', 'budget', 'triggers', 'mayVeto', 'level']);
  const EXPERT_LEVELS = Object.freeze(['branch', 'lead', 'chief']);
  const EXPERT_TOOL_NAMES = new Set(REGISTRY_TOOL_NAMES);
  const EXPERT_TRIGGER_NAMES = new Set(EXPERT_TRIGGER_CATALOG.map((trigger) => trigger.name));
  const EXPERT_BUDGET_KEYS = Object.freeze(['queriesPerRun', 'tokensPerHour', 'wallClockMs', 'childVotesPerHour']);
  const EXPERT_TEMPLATE_BY_ID = new Map(EXPERT_TEMPLATE_CATALOG.map((template) => [template.id, template]));
  const EXPERT_ID_PATTERN = /^custom:[a-z0-9-]{2,32}$/;
  const CUSTOM_EXPERT_LIMIT = 32;

  function expertOverridesOf(project) {
    const raw = project?.config?.expertOverrides;
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  }

  function expertOverrideOf(project, expertId) {
    const row = expertOverridesOf(project)[expertId];
    return row && typeof row === 'object' && !Array.isArray(row) ? structuredClone(row) : null;
  }

  function customExpertsOf(project) {
    const raw = project?.config?.customExperts;
    return Array.isArray(raw) ? raw.filter((row) => row && typeof row === 'object' && !Array.isArray(row)) : [];
  }

  function customExpertRecordOf(project, expertId) {
    const row = customExpertsOf(project).find((entry) => entry.id === expertId);
    return row ? structuredClone(row) : null;
  }

  function customExpertDescriptorOf(project, expertId) {
    const record = customExpertRecordOf(project, expertId);
    if (record === null) return null;
    const template = EXPERT_TEMPLATE_BY_ID.get(record.template);
    const base = template === undefined ? null : getExpertTemplateDescriptor(record.template);
    if (!template || !base) return null;
    return {
      ...base,
      id: expertId,
      name: typeof record.name === 'string' ? record.name : expertId,
      persona: typeof record.persona === 'string' ? record.persona : base.persona,
      model: record.model && typeof record.model === 'object' ? structuredClone(record.model) : structuredClone(base.model),
      tools: Array.isArray(record.tools) ? [...record.tools] : [...base.tools],
      triggers: Array.isArray(record.triggers) ? [...record.triggers] : [...base.triggers],
      budget: record.budget && typeof record.budget === 'object' ? structuredClone(record.budget) : structuredClone(base.budget),
      level: EXPERT_LEVELS.includes(record.level) ? record.level : template.defaultLevel,
      mayPropose: Object.freeze([...template.mayPropose]),
      mayExecute: Object.freeze([]),
      schema: Object.freeze({ ...base.schema }),
      mayCreate: template.mayCreate === true,
      mayVeto: template.mayVeto === true,
      custom: true,
      template: record.template,
      createdAt: Number(record.createdAt) || null,
      createdBy: typeof record.createdBy === 'string' ? record.createdBy : null,
    };
  }

  function expertBaseDescriptorOf(project, expertId) {
    return customExpertDescriptorOf(project, expertId) ?? getExpertDescriptor(expertId);
  }

  function allExpertDescriptorsOf(project) {
    return [
      ...listExpertDescriptors(),
      ...customExpertsOf(project).map((record) => customExpertDescriptorOf(project, record.id)).filter(Boolean),
    ];
  }

  function expertEditableFieldsOf(descriptor, override = null) {
    const source = override && typeof override === 'object' ? override : {};
    return {
      persona: typeof source.persona === 'string' ? source.persona : descriptor.persona,
      model: (() => {
        const merged = { ...(descriptor.model ?? {}), ...(source.model && typeof source.model === 'object' ? source.model : {}) };
        return merged.provider || merged.model ? merged : null;
      })(),
      tools: Array.isArray(source.tools) ? [...source.tools] : [...(descriptor.tools ?? [])],
      budget: { ...(descriptor.budget ?? {}), ...(source.budget && typeof source.budget === 'object' ? source.budget : {}) },
      triggers: Array.isArray(source.triggers) ? [...source.triggers] : [...(descriptor.triggers ?? [])],
      mayVeto: typeof source.mayVeto === 'boolean' ? source.mayVeto : descriptor.mayVeto === true,
      level: EXPERT_LEVELS.includes(source.level) ? source.level : descriptor.level,
    };
  }

  /** Merge a project override into a catalog/custom descriptor without mutating it. */
  function effectiveExpertDescriptor(project, expertId) {
    const descriptor = expertBaseDescriptorOf(project, expertId);
    if (!descriptor) return null;
    const override = expertOverrideOf(project, expertId);
    const fields = expertEditableFieldsOf(descriptor, override);
    // The role template owns these capabilities. A project override may edit
    // persona/tools/budget, but never grant a veto the template did not grant.
    if (descriptor.custom === true) fields.mayVeto = descriptor.mayVeto === true;
    const overriddenFields = EXPERT_EDITABLE_FIELDS.filter((field) => JSON.stringify(fields[field]) !== JSON.stringify(descriptor[field]));
    const visibleToPeers = fields.level === 'chief'
      ? false
      : (descriptor.level === 'chief' ? true : descriptor.visibleToPeers !== false);
    return {
      ...descriptor,
      ...fields,
      visibleToPeers,
      mayExecute: Object.freeze([...(descriptor.mayExecute ?? [])]),
      override,
      overriddenFields,
      source: descriptor.custom === true ? (override === null ? 'custom' : 'custom-override') : (override === null ? 'catalog' : 'project'),
    };
  }

  function expertRecentDecisionsOf(events, expertId) {
    return events
      .filter((event) => event && typeof event.type === 'string' && event.type.startsWith('expert/')
        && (event.data?.expertId === expertId || event.type === 'expert/updated' && event.data?.expertId === expertId))
      .slice(-8)
      .reverse()
      .map((event) => {
        const data = event.data && typeof event.data === 'object' ? event.data : {};
        return {
          seq: event.seq,
          type: event.type,
          at: event.at,
          causeId: event.causeId ?? null,
          reason: typeof data.reason === 'string' ? data.reason : '',
          changedFields: Array.isArray(data.changedFields) ? data.changedFields : [],
          targetEventSeq: Number.isInteger(data.targetEventSeq) ? data.targetEventSeq : null,
        };
      });
  }

  function expertUpdateDraftOf(descriptor, override, patch) {
    const source = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
    const draft = expertEditableFieldsOf(descriptor, override);
    if (source.persona !== undefined) {
      draft.persona = text(source.persona, 'expert.persona', { required: true, max: 4000 });
    }
    if (source.model !== undefined) {
      if (!source.model || typeof source.model !== 'object' || Array.isArray(source.model)) {
        throw new LabError('bad_request', 'expert.model must be an object', 400);
      }
      const provider = text(source.model.provider, 'expert.model.provider', { required: true, max: 120 });
      const model = text(source.model.model, 'expert.model.model', { required: true, max: 200 });
      const reasoningEffort = source.model.reasoningEffort === undefined
        ? undefined
        : text(source.model.reasoningEffort, 'expert.model.reasoningEffort', { max: 40 });
      draft.model = { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) };
    }
    if (source.tools !== undefined) {
      if (!Array.isArray(source.tools) || source.tools.length > 32) {
        throw new LabError('bad_request', 'expert.tools must be an array of at most 32 tool names', 400);
      }
      const tools = [];
      for (const raw of source.tools) {
        const tool = text(raw, 'expert.tools[]', { required: true, max: 64 });
        if (!EXPERT_TOOL_NAMES.has(tool)) {
          throw new LabError('expert_tool_unknown', `unknown expert tool: ${tool}`, 400);
        }
        if (!tools.includes(tool)) tools.push(tool);
      }
      draft.tools = tools;
    }
    if (source.budget !== undefined) {
      if (!source.budget || typeof source.budget !== 'object' || Array.isArray(source.budget)) {
        throw new LabError('bad_request', 'expert.budget must be an object', 400);
      }
      const budget = { ...draft.budget };
      for (const key of Object.keys(source.budget)) {
        if (!EXPERT_BUDGET_KEYS.includes(key)) {
          throw new LabError('expert_budget_unknown', `unknown expert budget field: ${key}`, 400);
        }
      }
      if (source.budget.queriesPerRun !== undefined) {
        budget.queriesPerRun = integer(source.budget.queriesPerRun, 'expert.budget.queriesPerRun', 1, 1, 1000);
      }
      if (source.budget.tokensPerHour !== undefined) {
        budget.tokensPerHour = integer(source.budget.tokensPerHour, 'expert.budget.tokensPerHour', 1, 1, 1_000_000_000);
      }
      if (source.budget.wallClockMs !== undefined) {
        budget.wallClockMs = integer(source.budget.wallClockMs, 'expert.budget.wallClockMs', 1000, 1000, 86_400_000);
      }
      if (source.budget.childVotesPerHour !== undefined) {
        budget.childVotesPerHour = integer(source.budget.childVotesPerHour, 'expert.budget.childVotesPerHour', 0, 0, 1000);
      }
      draft.budget = budget;
    }
    if (source.triggers !== undefined) {
      if (!Array.isArray(source.triggers) || source.triggers.length > 32) {
        throw new LabError('bad_request', 'expert.triggers must be an array of at most 32 codes', 400);
      }
      draft.triggers = [];
      for (const raw of source.triggers) {
        const trigger = text(raw, 'expert.triggers[]', { required: true, max: 120 });
        if (!EXPERT_TRIGGER_NAMES.has(trigger)) {
          throw new LabError('expert_trigger_invalid', `invalid expert trigger: ${trigger}; choose one of ${[...EXPERT_TRIGGER_NAMES].join(', ')}`, 400);
        }
        if (!draft.triggers.includes(trigger)) draft.triggers.push(trigger);
      }
    }
    if (source.mayCreate !== undefined && source.mayCreate !== (descriptor.mayCreate === true)) {
      throw new LabError('expert_template_capability_locked', `mayCreate is fixed by the role template (${descriptor.mayCreate === true})`, 400);
    }
    if (source.mayVeto !== undefined) {
      if (typeof source.mayVeto !== 'boolean') throw new LabError('bad_request', 'expert.mayVeto must be boolean', 400);
      if (descriptor.custom === true && source.mayVeto !== (descriptor.mayVeto === true)) {
        throw new LabError('expert_template_capability_locked', `template "${descriptor.template}" fixes mayVeto=${descriptor.mayVeto === true}; it cannot be overridden`, 400);
      }
      draft.mayVeto = source.mayVeto;
    }
    if (source.template !== undefined) {
      throw new LabError('expert_template_locked', 'template is fixed when the custom expert is created', 400);
    }
    if (source.level !== undefined) {
      if (!EXPERT_LEVELS.includes(source.level)) {
        throw new LabError('bad_request', `expert.level must be one of ${EXPERT_LEVELS.join(', ')}`, 400);
      }
      draft.level = source.level;
    }
    // Read-only invariant: the field is not writable at all. Even an empty list
    // is rejected so a caller cannot mistake it for a supported mutation.
    if (Object.prototype.hasOwnProperty.call(source, 'mayExecute')) {
      throw new LabError('expert_may_execute_readonly', 'mayExecute is Host-owned and cannot be written; remove the field from the request', 400);
    }
    return draft;
  }

  function expertChangedFields(descriptor, before, after) {
    return EXPERT_EDITABLE_FIELDS.filter((field) => {
      const left = before === null ? descriptor[field] : before[field];
      const right = after === null ? descriptor[field] : after[field];
      return JSON.stringify(left) !== JSON.stringify(right);
    });
  }

  function assertOperator(actor, action) {
    if (actor?.kind === 'expert') {
      throw new LabError('forbidden_expert_action', `experts may not ${action}; the Host owns the roster`, 403);
    }
    if (actor?.kind !== 'human' && actor?.kind !== 'system') {
      throw new LabError('forbidden_action', `only an operator may ${action}; actor kind "${String(actor?.kind ?? 'unknown')}" is not allowed`, 403);
    }
  }

  function resolveOperatorActor(exec, action) {
    const actor = actorFromDisputeExecution(exec);
    if (!actor) {
      throw new LabError('actor_required', `${action} requires an authenticated operator actor; an absent exec is not the operator`, 401);
    }
    assertOperator(actor, action);
    return actor;
  }

  function rotationMaxDays(project) {
    const value = Number(project?.config?.scheduling?.rotationDays ?? project?.config?.rotationDays ?? DEFAULT_ROTATION_DAYS);
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_ROTATION_DAYS;
  }

  function rotationExperts(project) {
    return recruitabilityOf(project).map((descriptor) => descriptor.id).filter((id) => typeof id === 'string');
  }

  /** B23: same expert + same branch beyond N days is a deterministic rotation. */
  function rotationStatus(projectId) {
    const project = requireProject(projectId);
    const plan = rotationPlan({
      nodes: store.listNodes(projectId),
      experts: rotationExperts(project),
      rotations: project.expertRotations ?? {},
      now: Date.now(),
      maxDays: rotationMaxDays(project),
    });
    return publicView({
      ok: true,
      projectId,
      maxDays: rotationMaxDays(project),
      policy: { maxDays: rotationMaxDays(project), defaultDays: DEFAULT_ROTATION_DAYS, minDays: 1, maxDaysLimit: 365, unit: 'days' },
      rotations: project.expertRotations ?? {},
      assignments: plan.assignments,
      due: plan.due,
    });
  }

  async function commitRotation(projectId, decision, actor, now = Date.now()) {
    const project = requireProject(projectId);
    const record = {
      branchId: decision.branchId,
      expertId: decision.expertId,
      nextExpertId: decision.nextExpertId,
      rotatedAt: now,
      rotatedBy: { kind: actor?.kind ?? 'system', id: actor?.id ?? 'rotator' },
      reason: decision.reason,
      assignedNodeIds: [],
    };
    // 5.3.12: consuming nextExpertId is a real assignment change, not just an
    // audit row. Move createdBy for this branch and stamp the rotation epoch so
    // the same branch is not immediately due again for the new expert.
    const updates = [];
    for (const nodeId of Array.isArray(decision.nodeIds) ? decision.nodeIds : []) {
      const node = store.getNode(projectId, nodeId);
      if (!node || node.archivedAt || node.createdBy !== record.expertId) continue;
      updates.push({
        op: 'node.update',
        nodeId,
        set: { createdBy: record.nextExpertId, expertAssignedAt: now },
        eventType: 'node/expert_assigned',
        eventData: { branchId: record.branchId, from: record.expertId, to: record.nextExpertId, at: now },
      });
      record.assignedNodeIds.push(nodeId);
    }
    const result = await commitMutations(projectId, [
      ...updates,
      {
        op: 'project.update',
        set: { expertRotations: { ...(project.expertRotations ?? {}), [record.branchId]: record } },
        eventType: 'expert/rotated',
        eventData: { ...record, title: `expert rotation: ${record.expertId} -> ${record.nextExpertId}` },
      },
    ], { actor, causeId: `rotation:${record.branchId}:${now}` });
    return publicView({ ok: true, projectId, rotation: record, revision: store.getProject(projectId)?.revision ?? null, commitRevision: result.revision ?? null });
  }

  /** Explicit operator rotation (the production path also rotates automatically). */
  async function rotateExpert(projectId, input = {}, exec = null) {
    const project = requireProject(projectId);
    const actor = actorFromDisputeExecution(exec);
    if (!actor) return rejection('actor_required', 'rotateExpert requires an authenticated operator actor; an absent exec is not the operator');
    if (actor.kind === 'expert') return rejection('forbidden_expert_action', 'experts may not rotate experts; the Host owns the roster');
    if (actor.kind !== 'human' && actor.kind !== 'system') {
      return rejection('forbidden_action', `only an operator may rotate experts; actor kind "${String(actor.kind ?? 'unknown')}" is not allowed`);
    }
    const branchId = typeof input.branchId === 'string' ? input.branchId : '';
    if (!branchId) return rejection('bad_request', 'branchId is required');
    const experts = rotationExperts(project);
    const nodes = store.listNodes(projectId);
    const byId = new Map(nodes.filter((row) => row?.id).map((row) => [row.id, row]));
    const branchNodes = nodes.filter((node) => !node?.archivedAt && (branchIdOf(node, byId) ?? node.id) === branchId);
    const rotationRecord = project.expertRotations?.[branchId] ?? null;
    const current = typeof input.expertId === 'string' && input.expertId
      ? input.expertId
      : rotationRecord?.nextExpertId
        ?? rotationRecord?.expertId
        ?? branchNodes.find((node) => typeof node.createdBy === 'string' && experts.includes(node.createdBy))?.createdBy
        ?? nodes.find((node) => node.id === branchId)?.createdBy
        ?? null;
    const next = typeof input.nextExpertId === 'string' && input.nextExpertId
      ? input.nextExpertId
      : experts.filter((id) => id !== current).sort()[0] ?? null;
    if (!current || !next) return rejection('rotation_unavailable', 'need a current expert and one different active expert');
    if (next === current) return rejection('rotation_same_expert', 'rotation must assign a different expert');
    if (experts.length > 0 && (!experts.includes(next) || !experts.includes(current))) {
      return rejection('rotation_unknown_expert', 'both experts must be active in this project roster');
    }
    const nodeIds = Array.isArray(input.nodeIds)
      ? input.nodeIds.filter((id) => typeof id === 'string' && id)
      : branchNodes.filter((node) => node.createdBy === current).map((node) => node.id);
    return commitRotation(projectId, {
      branchId,
      expertId: current,
      nextExpertId: next,
      nodeIds,
      reason: typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim().slice(0, 500) : 'explicit operator rotation',
    }, actor);
  }

  /**
   * C1: archive deferred nodes past their TTL. The sweep is called by the same
   * dispatch tick that rotates experts, so it cannot depend on a human click.
   * A bounded batch keeps one tick from writing hundreds of events.
   */
  async function archiveDeferred(projectId, { now = Date.now() } = {}) {
    const project = requireProject(projectId);
    const ttlDays = Number(project?.config?.scheduling?.deferredTtlDays ?? 7);
    const ttlMs = Math.max(1, Number.isFinite(ttlDays) ? ttlDays : 7) * 86_400_000;
    const candidates = store.listNodes(projectId)
      .filter((node) => node.status === 'planned'
        && node.priority?.class === 'deferred'
        && !node.archivedAt)
      .map((node) => {
        const since = Number(node.priority?.at ?? node.timestamps?.createdAt ?? 0);
        return { node, since, ageMs: now - since };
      })
      .filter((row) => Number.isFinite(row.since) && row.since > 0 && row.ageMs > ttlMs)
      .slice(0, 50);
    const archived = [];
    for (const row of candidates) {
      const commit = await commitMutations(projectId, [{
        op: 'node.archive',
        nodeId: row.node.id,
        reason: `deferred_ttl:${ttlDays}d`,
      }], { actor: { kind: 'system', id: 'deferred-archiver' }, causeId: `deferred-ttl:${row.node.id}:${now}` });
      if (commit.ok !== false) archived.push(row.node.id);
    }
    return { ok: true, projectId, ttlDays, archived };
  }

  /**
   * 5.3.7: a true join primitive. When all direct children of a completed node
   * have committed branches, create the merge node deterministically instead of
   * waiting for a human to run `finish_merge`. The merge still runs as a normal
   * node; `finish_merge` remains the conflict-safe fallback.
   *
   * Only one join per tick is created, and an existing merge with the exact
   * parent set suppresses a duplicate.
   */
  async function autoJoinCompleted(projectId) {
    const project = requireProject(projectId);
    if (project.config?.scheduling?.autoJoin === false) return { ok: true, projectId, created: [] };
    if (!orchestrator || typeof orchestrator.createMergeNode !== 'function') return { ok: true, projectId, created: [] };
    if (!git) return { ok: true, projectId, created: [] };
    const nodes = store.listNodes(projectId);
    const byId = new Map(nodes.filter((node) => node?.id).map((node) => [node.id, node]));
    // Exclude nodes that were superseded by a completed non-failed replacement or
    // recovery node so Host never merges a broken node with its own fix or folds
    // into a superseded merge.
    const supersededIds = new Set();
    for (const node of nodes) {
      if (!node || node.archivedAt || node.kind === 'gpu_job') continue;
      if (node.status !== 'completed' || node.report?.success === false) continue;
      if (node.replacesNodeId) supersededIds.add(node.replacesNodeId);
      if (node.recovery?.sourceId) supersededIds.add(node.recovery.sourceId);
    }
    const merges = nodes.filter((node) => node && !node.archivedAt && node.kind === 'merge' && Array.isArray(node.parentIds));
    const existing = new Set(merges.map((node) => [...node.parentIds].sort().join(',')));
    const completedMerges = merges
      .filter((node) => node.status === 'completed'
        && node.parentIds.length >= 2
        && Boolean(node.git?.headCommit)
        && node.report?.success !== false
        && !supersededIds.has(node.id))
      .sort((left, right) => right.parentIds.length - left.parentIds.length || String(left.id).localeCompare(String(right.id)));
    // #21 (08): a duplicate join is not an identical set, it is an INCREASING set --
    // siblings complete one by one, so {a,b} becomes {a,b,c} then {a,b,c,d}, and the
    // exact-set check lets every increment through. Require at least TWO unmerged
    // children before creating a new join; once >= 2 new siblings complete, fold any
    // previously-completed merge subsets into their merge node so {a,b,c,d} merges
    // {m-ab, c, d} instead of re-merging {a,b} from scratch, and never re-include
    // parents whose earlier merge failed/cancelled.
    const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
    const inFlight = merges.filter((node) => !TERMINAL.has(node.status));
    const mergedChildren = new Set(merges.flatMap((node) => node.parentIds));
    const canonicaliseParents = (ids, unmergedNewSet) => {
      let current = [...new Set(ids)].sort();
      let changed = true;
      while (changed) {
        changed = false;
        for (const merged of completedMerges) {
          const parents = merged.parentIds;
          if (!parents.every((id) => current.includes(id))) continue;
          if (current.length === parents.length) return [merged.id];
          if (current.includes(merged.id)) continue;
          current = [...current.filter((id) => !parents.includes(id)), merged.id].sort();
          changed = true;
          break;
        }
      }
      // Drop any parent that belonged only to a failed/cancelled/non-reusable
      // merge (still in mergedChildren after completed-merge folding) so we
      // never drag a previously failed merge subset into a fresh join.
      const completedMergeIds = new Set(completedMerges.map((node) => node.id));
      return current.filter((id) => unmergedNewSet.has(id) || completedMergeIds.has(id));
    };
    // A single-slot arm must never hold two joins at once; configurable for multi-GPU.
    const maxActiveJoins = Number(project.config?.scheduling?.maxActiveJoins ?? 1);
    if (inFlight.length >= Math.max(1, maxActiveJoins)) return { ok: true, projectId, created: [], skipped: 'join_in_flight' };
    // In autonomous optimize mode, parallel branches frequently explore mutually
    // incompatible kernel/algorithm families (e.g. direct vs MMAC vs Winograd) in
    // the same source file; mechanical autoJoin causes merge storms, file bloat,
    // and regression overwrites. Disable autoJoin by default in autonomous
    // optimize unless explicitly opted in (`scheduling.autoJoin === true`), and
    // even when opted in, skip speculative late joins (final 20% wall clock) and
    // cap total auto-joins.
    const isAutonomousOptimize = project.mode === 'auto'
      && project.autoState?.strategy === 'autonomous'
      && project.autoState?.autonomy?.goalPolicy === 'optimize';
    if (isAutonomousOptimize) {
      if (project.config?.scheduling?.autoJoin !== true) {
        return { ok: true, projectId, created: [], skipped: 'optimize_auto_join_disabled' };
      }
      const wallBudget = windowWallBudgetOf(project);
      if (wallBudget && wallBudget.remainingRatio <= 0.20) {
        return { ok: true, projectId, created: [], skipped: 'late_convergence_window' };
      }
      const rawMaxAutoJoins = project.config?.scheduling?.maxAutoJoins;
      const maxAutoJoins = rawMaxAutoJoins === 0
        ? 0
        : (Number.isInteger(Number(rawMaxAutoJoins)) && Number(rawMaxAutoJoins) > 0 ? Number(rawMaxAutoJoins) : 4);
      if (maxAutoJoins > 0 && completedMerges.length >= maxAutoJoins) {
        return { ok: true, projectId, created: [], skipped: 'max_auto_joins_reached' };
      }
    }
    const byParent = new Map();
    for (const node of nodes) {
      if (!node || node.archivedAt) continue;
      if (node.status !== 'completed' || !node.git?.headCommit) continue;
      if (node.kind === 'merge' || node.kind === 'gpu_job') continue;
      if (node.report?.success === false) continue;
      if (supersededIds.has(node.id)) continue;
      if (node.git?.baseCommit && node.git.headCommit === node.git.baseCommit) continue;
      const parentId = node.parentId;
      if (!parentId) continue;
      if (!byParent.has(parentId)) byParent.set(parentId, []);
      byParent.get(parentId).push(node);
    }
    for (const [parentId, children] of byParent) {
      if (children.length < 2) continue;
      const rawIds = children.map((node) => node.id).sort();
      if (existing.has(rawIds.join(','))) continue;
      // Preserve #21 (08): require at least two newly completed children that
      // have never been part of a live or finished join before spawning a join.
      const unmergedNew = rawIds.filter((id) => !mergedChildren.has(id));
      if (unmergedNew.length < 2) continue;
      const ids = canonicaliseParents(rawIds, new Set(unmergedNew));
      if (ids.length < 2 || existing.has(ids.join(','))) continue;
      const idNodes = ids.map((id) => byId.get(id)).filter(Boolean);
      if (idNodes.length < 2) continue;
      if (new Set(idNodes.map((node) => node.git?.headCommit).filter(Boolean)).size < 2) continue;
      try {
        const result = await orchestrator.createMergeNode(projectId, {
          parentIds: ids,
          title: `Join ${idNodes.map((node) => node.title).join(' + ').slice(0, 120)}`,
        });
        return { ok: true, projectId, created: [result?.node?.id ?? result?.id ?? null], parentId, parentIds: ids };
      } catch (error) {
        return { ok: false, projectId, created: [], code: error?.code ?? 'auto_join_failed', message: error?.message ?? String(error) };
      }
    }
    return { ok: true, projectId, created: [] };
  }

  /**
   * 5.4.2: one read model for session/transcript/event retention. It classifies
   * Copilot sessions into hot/cold/prune and reports the event segments already
   * cold-archived by the store. It is deliberately a plan: the Host never
   * deletes a session behind the operator's back.
   */
  async function retentionPlan(projectId, { now = Date.now() } = {}) {
    const project = requireProject(projectId);
    const policy = {
      sessionDays: Number(project.config?.retention?.sessionDays ?? 90),
      coldAfterDays: Number(project.config?.retention?.coldAfterDays ?? 7),
      transcriptDays: Number(project.config?.retention?.transcriptDays ?? 180),
      hotEvents: Number(project.config?.storage?.hotEvents ?? store.hotEvents ?? 0),
    };
    const sessions = copilotEntriesOf(project).map((entry) => {
      const ageMs = Math.max(0, now - Number(entry.updatedAt || entry.createdAt || now));
      const ageDays = Math.floor(ageMs / 86_400_000);
      const action = ageDays >= policy.sessionDays ? 'prune' : ageDays >= policy.coldAfterDays ? 'cold' : 'hot';
      return { id: entry.id, title: entry.title, ageDays, updatedAt: entry.updatedAt || null, action };
    });
    const segments = typeof store.listEventSegments === 'function' ? await store.listEventSegments(projectId) : [];
    const archivedSegTo = segments.reduce((max, row) => {
      const to = Number(row?.to);
      return Number.isFinite(to) ? Math.max(max, to) : max;
    }, 0);
    return publicView({
      ok: true,
      projectId,
      now,
      policy,
      sessions,
      summary: {
        hot: sessions.filter((row) => row.action === 'hot').length,
        cold: sessions.filter((row) => row.action === 'cold').length,
        prune: sessions.filter((row) => row.action === 'prune').length,
      },
      events: {
        segments: segments.length,
        // wave16: the "hot" part is no longer a DSH table slice; it is the
        // per-project store plus the un-compacted legacy tail.
        ...(typeof store.eventBounds === 'function'
          ? ((bounds) => {
              const total = Number.isFinite(Number(bounds?.total)) ? Math.max(0, Number(bounds.total)) : 0;
              const legacyTo = Number.isFinite(Number(bounds?.legacyTo)) ? Math.max(0, Number(bounds.legacyTo)) : 0;
              const segTo = Number.isFinite(Number(bounds?.segTo)) ? Math.max(0, Number(bounds.segTo)) : archivedSegTo;
              return {
                total,
                legacy: Math.max(0, legacyTo - segTo),
                store: Math.max(0, total - Math.max(legacyTo, segTo)),
              };
            })(store.eventBounds(projectId))
          : { hotEvents: Math.max(0, store.maxEventSeq(projectId) - segments.reduce((sum, row) => sum + Number(row.count ?? row.events ?? 0), 0)) }),
      },
      destructive: false,
    });
  }

  /** Called by the dispatch tick, so rotation does not depend on a human click. */
  async function rotateDueExperts(projectId, { now = Date.now() } = {}) {
    const status = rotationStatus(projectId);
    if (status.due.length === 0) return { ok: true, projectId, rotated: [] };
    const rotated = [];
    for (const decision of status.due) {
      const result = await commitRotation(projectId, decision, { kind: 'system', id: 'rotation' }, now);
      if (result.ok === true) rotated.push(result.rotation);
    }
    return publicView({ ok: true, projectId, rotated });
  }

  /** C13 performance: disputes raised/won, not proposal acceptance rate. */
  function disputePerformance(project, expertId) {
    const rows = (Array.isArray(project.disputes) ? project.disputes : []).filter((record) => record?.raiser?.id === expertId);
    return {
      disputesRaised: rows.length,
      disputesWon: rows.filter((record) => record.status === 'resolved' && ['apply_change', 'upheld'].includes(record.resolution)).length,
      disputesLost: rows.filter((record) => record.status === 'resolved' && ['keep_current', 'rejected'].includes(record.resolution)).length,
    };
  }

  /** Expert descriptors plus Host-computed performance metrics (Stage 4.1). */
  function listExperts(projectId, { actor = null } = {}) {
    const project = requireProject(projectId);
    const nodes = store.listNodes(projectId);
    const runs = store.listRuns(projectId);
    const recentEvents = store.recentEvents(projectId, 200);
    const effectiveDescriptors = allExpertDescriptorsOf(project)
      .map((catalogDescriptor) => effectiveExpertDescriptor(project, catalogDescriptor.id))
      .filter(Boolean);
    const experts = filterVisibleExperts(effectiveDescriptors, actor).map((descriptor) => {
        const rosterRow = expertRosterRow(project, descriptor.id);
        const decisions = expertRecentDecisionsOf(recentEvents, descriptor.id);
        const lastUpdate = decisions.find((event) => event.type === 'expert/updated') ?? null;
        // Q4: budget is a descriptor contract, so expose its measured usage and
        // whether this project is still inside it. `runs` is the same bounded
        // list the performance metrics use.
        const expertRuns = runs.filter((run) => run.expertId === descriptor.id || run.preset === descriptor.id || run.createdBy === descriptor.id);
        // Q4 windows: queries are per run, tokens are per rolling hour, and
        // wall clock is a single-run maximum. Summing all history makes every
        // long-lived project look over budget even when each run is small.
        const runQueries = (run) => Number(run.queries ?? run.usage?.queries ?? run.usage?.queryCount ?? 0);
        const runTokens = (run) => Number(run.usage?.totalTokens ?? run.usage?.tokens ?? 0);
        const runStarted = (run) => Number(run.startedAt ?? run.endedAt ?? run.finishedAt ?? 0);
        const runWall = (run) => {
          const started = Number(run.startedAt ?? 0);
          const ended = Number(run.endedAt ?? run.finishedAt ?? 0);
          return started > 0 && ended >= started ? ended - started : 0;
        };
        const maxQueriesPerRun = expertRuns.reduce((max, run) => Math.max(max, runQueries(run)), 0);
        const hourAgo = Date.now() - 60 * 60_000;
        const recentRuns = expertRuns.filter((run) => runStarted(run) >= hourAgo);
        const tokensLastHour = recentRuns.reduce((sum, run) => sum + runTokens(run), 0);
        const maxRunWallClockMs = expertRuns.reduce((max, run) => Math.max(max, runWall(run)), 0);
        const queryLimit = Number(descriptor.budget.queriesPerRun ?? Number.MAX_SAFE_INTEGER);
        const tokenLimit = Number(descriptor.budget.tokensPerHour ?? Number.MAX_SAFE_INTEGER);
        const wallLimit = Number(descriptor.budget.wallClockMs ?? Number.MAX_SAFE_INTEGER);
        const budgetUsage = {
          runs: expertRuns.length,
          windows: { query: 'per_run', token: 'per_hour', wallClock: 'per_run' },
          queryWindow: { maxPerRun: maxQueriesPerRun, limit: queryLimit, within: maxQueriesPerRun <= queryLimit },
          tokenWindow: { lastHourTokens: tokensLastHour, limit: tokenLimit, within: tokensLastHour <= tokenLimit, runs: recentRuns.length },
          wallClockWindow: { maxRunMs: maxRunWallClockMs, limit: wallLimit, within: maxRunWallClockMs <= wallLimit },
          tokens: tokensLastHour,
          wallClockMs: maxRunWallClockMs,
          withinQueries: maxQueriesPerRun <= queryLimit,
          withinTokens: tokensLastHour <= tokenLimit,
          withinWallClock: maxRunWallClockMs <= wallLimit,
        };
        return {
          ...descriptor,
          lens: typeof rosterRow?.lens === 'string' ? rosterRow.lens : '',
          roster: rosterRow === null ? null : {
            temporary: rosterRow.temporary === true,
            expiresAt: rosterRow.expiresAt ?? null,
            invitedAt: rosterRow.invitedAt ?? null,
            hiredBy: rosterRow.hiredBy ?? null,
          },
          lifecycle: expertLifecycleOf(project, descriptor.id),
          budgetUsage,
          recentDecisions: decisions,
          lastUpdate,
          metrics: {
            ...computeExpertMetrics({ expertId: descriptor.id, nodes, runs }),
            ...disputePerformance(project, descriptor.id),
          },
        };
      });
    const templates = EXPERT_TEMPLATE_CATALOG.map((template) => {
      const base = getExpertTemplateDescriptor(template.id);
      return {
        ...template,
        defaults: {
          model: structuredClone(base.model),
          tools: [...base.tools],
          triggers: [...base.triggers],
          budget: structuredClone(base.budget),
          level: template.defaultLevel,
        },
      };
    });
    return publicView({
      ok: true,
      projectId,
      revision: project.revision,
      experts,
      catalog: experts.filter((expert) => expert.custom !== true),
      custom: experts.filter((expert) => expert.custom === true),
      toolCatalog: EXPERT_TOOL_CATALOG.map((tool) => ({ ...tool })),
      triggerCatalog: EXPERT_TRIGGER_CATALOG.map((trigger) => ({ ...trigger })),
      templates,
      levels: [...EXPERT_LEVELS],
      curator: curator.status(),
    });
  }

  /** Deterministic expert recall for a task (Stage 4.2 production call site). */
  function recallExpertFor(projectId, task, { limit = 3, actor = null } = {}) {
    const project = requireProject(projectId);
    const descriptors = filterVisibleExperts(recruitabilityOf(project), actor);
    const recall = recallExperts(descriptors, typeof task === 'string' ? task : '', { limit });
    const nodes = store.listNodes(projectId);
    const runs = store.listRuns(projectId);
    return {
      ok: true,
      projectId,
      task: typeof task === 'string' ? task : '',
      experts: recall.experts.map((row) => ({
        ...row,
        descriptor: effectiveExpertDescriptor(project, row.id),
        lifecycle: expertLifecycleOf(project, row.id),
        metrics: {
          ...computeExpertMetrics({ expertId: row.id, nodes, runs }),
          ...disputePerformance(project, row.id),
        },
      })),
      total: recall.total,
      _truncated: recall.total > recall.experts.length ? { shown: recall.experts.length, total: recall.total } : null,
    };
  }

  /**
   * Edit one expert's project-level override. The catalog descriptor remains
   * immutable; this writes a full editable snapshot plus before/after trace so
   * a later rollback is a pure data operation.
   */
  async function updateExpert(projectId, input = {}, exec = null) {
    const project = requireProject(projectId);
    const actor = resolveOperatorActor(exec, 'edit experts');
    if (Object.prototype.hasOwnProperty.call(input, 'mayExecute')) {
      throw new LabError('expert_may_execute_readonly', 'mayExecute is Host-owned and cannot be written; remove the field from the request', 400);
    }
    const expertId = text(input.expertId, 'expertId', { required: true, max: 120 });
    const descriptor = expertBaseDescriptorOf(project, expertId);
    if (!descriptor) throw new LabError('expert_not_found', `unknown expert: ${expertId}`, 404);
    const patch = input.expert && typeof input.expert === 'object' && !Array.isArray(input.expert)
      ? input.expert
      : input.fields && typeof input.fields === 'object' && !Array.isArray(input.fields)
        ? input.fields
        : input;
    const current = expertOverrideOf(project, expertId);
    const draft = expertUpdateDraftOf(descriptor, current, patch);
    const changedFields = expertChangedFields(descriptor, current, draft);
    if (changedFields.length === 0) {
      return {
        ok: true,
        projectId,
        changed: false,
        expert: effectiveExpertDescriptor(project, expertId),
        event: null,
        readonlyFields: ['mayExecute'],
      };
    }
    const now = Date.now();
    const entry = {
      ...draft,
      updatedAt: now,
      updatedBy: actor.id,
    };
    const reason = text(input.reason, 'reason', { max: 500 }) || '';
    const nextOverrides = { ...expertOverridesOf(project), [expertId]: entry };
    const result = await commitProjectFields(projectId, {
      config: { ...project.config, expertOverrides: nextOverrides },
    }, {
      actor,
      eventType: 'expert/updated',
      eventData: {
        expertId,
        before: current,
        after: entry,
        changedFields,
        ...(reason !== '' ? { reason } : {}),
      },
      causeId: `expert:${projectId}:${expertId}:updated`,
    });
    const event = Array.isArray(result.events) ? result.events[0] : null;
    return {
      ok: true,
      projectId,
      changed: true,
      expert: effectiveExpertDescriptor(requireProject(projectId), expertId),
      event: event ? { seq: event.seq, type: event.type } : null,
      readonlyFields: ['mayExecute'],
    };
  }

  /** Roll one expert override back to the before state recorded by a trace event. */
  async function rollbackExpert(projectId, input = {}, exec = null) {
    const project = requireProject(projectId);
    const actor = resolveOperatorActor(exec, 'roll back experts');
    const expertId = text(input.expertId, 'expertId', { required: true, max: 120 });
    if (!expertBaseDescriptorOf(project, expertId)) throw new LabError('expert_not_found', `unknown expert: ${expertId}`, 404);
    const requestedSeq = input.eventSeq === undefined || input.eventSeq === null
      ? null
      : Number(input.eventSeq);
    // Fast path: the indexed store. Only when the requested update is older than
    // the migration boundary do we widen to the legacy log (an explicit action).
    const narrow = (list) => list.filter((event) => event?.type === 'expert/updated' && event?.data?.expertId === expertId);
    let updates = narrow(store.queryEvents(projectId, { types: ['expert/updated'], limit: 500, order: 'asc' }));
    if (requestedSeq === null ? updates.length === 0 : !updates.some((event) => Number(event.seq) === requestedSeq)) {
      updates = narrow(store.queryEvents(projectId, { types: ['expert/updated'], limit: 5_000, order: 'asc', includeLegacy: true }));
    }
    const target = requestedSeq === null
      ? updates[updates.length - 1] ?? null
      : updates.find((event) => Number(event.seq) === requestedSeq) ?? null;
    if (!target) {
      throw new LabError('expert_update_not_found', 'no matching expert/updated event to roll back', 404);
    }
    const current = expertOverrideOf(project, expertId);
    const before = target.data?.before && typeof target.data.before === 'object' && !Array.isArray(target.data.before)
      ? structuredClone(target.data.before)
      : null;
    if (JSON.stringify(current) === JSON.stringify(before)) {
      return {
        ok: true,
        projectId,
        changed: false,
        expert: effectiveExpertDescriptor(project, expertId),
        event: null,
        targetEventSeq: target.seq,
      };
    }
    const nextOverrides = { ...expertOverridesOf(project) };
    if (before === null) delete nextOverrides[expertId];
    else nextOverrides[expertId] = before;
    const baseDescriptor = expertBaseDescriptorOf(project, expertId);
    const changedFields = expertChangedFields(baseDescriptor, current, before ?? expertEditableFieldsOf(baseDescriptor));
    const reason = text(input.reason, 'reason', { max: 500 }) || '';
    const result = await commitProjectFields(projectId, {
      config: { ...project.config, expertOverrides: nextOverrides },
    }, {
      actor,
      eventType: 'expert/update_rolled_back',
      eventData: {
        expertId,
        before: current,
        after: before,
        changedFields,
        targetEventSeq: target.seq,
        ...(reason !== '' ? { reason } : {}),
      },
      causeId: `expert:${projectId}:${expertId}:rolled_back`,
    });
    const event = Array.isArray(result.events) ? result.events[0] : null;
    return {
      ok: true,
      projectId,
      changed: true,
      expert: effectiveExpertDescriptor(requireProject(projectId), expertId),
      event: event ? { seq: event.seq, type: event.type } : null,
      targetEventSeq: target.seq,
    };
  }

  function slugifyExpertName(value) {
    return String(value ?? '')
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32)
      .replace(/-+$/g, '');
  }

  function customExpertDefinitionOf(input) {
    const source = input?.expert && typeof input.expert === 'object' && !Array.isArray(input.expert)
      ? input.expert
      : input;
    if (!source || typeof source !== 'object' || Array.isArray(source)) {
      throw new LabError('bad_request', 'expert_create requires an expert object', 400);
    }
    if (Object.prototype.hasOwnProperty.call(source, 'mayExecute')) {
      throw new LabError('expert_may_execute_readonly', 'mayExecute is Host-owned and cannot be written; remove the field from the request', 400);
    }
    const templateId = text(source.template, 'expert.template', { required: true, max: 40 });
    const template = EXPERT_TEMPLATE_BY_ID.get(templateId);
    if (!template) {
      throw new LabError('expert_template_unknown', `unknown expert template: ${templateId}; choose one of ${[...EXPERT_TEMPLATE_BY_ID.keys()].join(', ')}`, 400);
    }
    if (source.mayCreate !== undefined && source.mayCreate !== template.mayCreate) {
      throw new LabError('expert_template_capability_locked', `template "${templateId}" fixes mayCreate=${template.mayCreate}`, 400);
    }
    if (source.mayVeto !== undefined && source.mayVeto !== template.mayVeto) {
      throw new LabError('expert_template_capability_locked', `template "${templateId}" fixes mayVeto=${template.mayVeto}`, 400);
    }
    const name = text(source.name, 'expert.name', { max: 120 }) || text(source.id, 'expert.id', { max: 120 });
    if (name === '') throw new LabError('bad_request', 'expert.name is required', 400);
    const rawId = text(source.id, 'expert.id', { max: 120 });
    const id = rawId === '' ? `custom:${slugifyExpertName(name)}` : rawId;
    if (!EXPERT_ID_PATTERN.test(id)) {
      throw new LabError('expert_id_invalid', `custom expert id must match custom:<slug> with [a-z0-9-]{2,32}; got "${id}"`, 400);
    }
    const persona = text(source.persona, 'expert.persona', { required: true, max: 400 });
    const modelSource = source.model;
    if (!modelSource || typeof modelSource !== 'object' || Array.isArray(modelSource)) {
      throw new LabError('bad_request', 'expert.model must be an object with provider and model', 400);
    }
    const provider = text(modelSource.provider, 'expert.model.provider', { required: true, max: 120 });
    const model = text(modelSource.model, 'expert.model.model', { required: true, max: 200 });
    const reasoningEffort = modelSource.reasoningEffort === undefined
      ? ''
      : text(modelSource.reasoningEffort, 'expert.model.reasoningEffort', { max: 40 });
    if (!Array.isArray(source.tools) || source.tools.length > 32) {
      throw new LabError('bad_request', 'expert.tools must be an array of at most 32 tool names', 400);
    }
    const tools = [];
    for (const raw of source.tools) {
      const tool = text(raw, 'expert.tools[]', { required: true, max: 64 });
      if (!EXPERT_TOOL_NAMES.has(tool)) {
        throw new LabError('expert_tool_unknown', `unknown expert tool: ${tool}; allowed: ${[...EXPERT_TOOL_NAMES].join(', ')}`, 400);
      }
      if (!tools.includes(tool)) tools.push(tool);
    }
    if (!Array.isArray(source.triggers) || source.triggers.length > 32) {
      throw new LabError('bad_request', 'expert.triggers must be an array of at most 32 codes', 400);
    }
    const triggers = [];
    for (const raw of source.triggers) {
      const trigger = text(raw, 'expert.triggers[]', { required: true, max: 120 });
      if (!EXPERT_TRIGGER_NAMES.has(trigger)) {
        throw new LabError('expert_trigger_invalid', `invalid expert trigger: ${trigger}; choose one of ${[...EXPERT_TRIGGER_NAMES].join(', ')}`, 400);
      }
      if (!triggers.includes(trigger)) triggers.push(trigger);
    }
    if (!source.budget || typeof source.budget !== 'object' || Array.isArray(source.budget)) {
      throw new LabError('bad_request', 'expert.budget must be an object', 400);
    }
    for (const key of Object.keys(source.budget)) {
      if (!EXPERT_BUDGET_KEYS.includes(key)) throw new LabError('expert_budget_unknown', `unknown expert budget field: ${key}`, 400);
    }
    const base = getExpertTemplateDescriptor(templateId);
    const budget = {
      queriesPerRun: integer(source.budget.queriesPerRun, 'expert.budget.queriesPerRun', base.budget.queriesPerRun, 1, 1000),
      tokensPerHour: integer(source.budget.tokensPerHour, 'expert.budget.tokensPerHour', base.budget.tokensPerHour, 1, 1_000_000_000),
      wallClockMs: integer(source.budget.wallClockMs, 'expert.budget.wallClockMs', base.budget.wallClockMs, 1000, 86_400_000),
      childVotesPerHour: integer(source.budget.childVotesPerHour, 'expert.budget.childVotesPerHour', Number(base.budget.childVotesPerHour ?? 0), 0, 1000),
    };
    const level = source.level === undefined ? template.defaultLevel : source.level;
    if (!EXPERT_LEVELS.includes(level)) {
      throw new LabError('bad_request', `expert.level must be one of ${EXPERT_LEVELS.join(', ')}`, 400);
    }
    return {
      id,
      name,
      template: templateId,
      persona,
      model: { provider, model, ...(reasoningEffort === '' ? {} : { reasoningEffort }) },
      tools,
      triggers,
      budget,
      level,
    };
  }

  /** Create one project-scoped custom expert from a role template. */
  async function createExpert(projectId, input = {}, exec = null) {
    const project = requireProject(projectId);
    const actor = resolveOperatorActor(exec, 'create experts');
    if (Object.prototype.hasOwnProperty.call(input, 'mayExecute')) {
      throw new LabError('expert_may_execute_readonly', 'mayExecute is Host-owned and cannot be written; remove the field from the request', 400);
    }
    const definition = customExpertDefinitionOf(input);
    if (getExpertDescriptor(definition.id) || customExpertRecordOf(project, definition.id)) {
      throw new LabError('expert_id_taken', `expert id already exists: ${definition.id}`, 409);
    }
    if (customExpertsOf(project).length >= CUSTOM_EXPERT_LIMIT) {
      throw new LabError('expert_custom_limit', `custom expert limit reached (${CUSTOM_EXPERT_LIMIT})`, 409);
    }
    const record = {
      ...definition,
      createdAt: Date.now(),
      createdBy: actor.id,
    };
    await commitProjectFields(projectId, {
      config: { ...project.config, customExperts: [...customExpertsOf(project), record] },
    }, {
      actor,
      eventType: 'expert/created',
      eventData: { expertId: definition.id, template: definition.template, name: definition.name },
      causeId: `expert:${projectId}:${definition.id}:created`,
    });
    return {
      ok: true,
      projectId,
      expert: effectiveExpertDescriptor(requireProject(projectId), definition.id),
      template: definition.template,
    };
  }

  /** Delete a custom expert definition once it is no longer on duty. */
  async function deleteExpert(projectId, input = {}, exec = null) {
    const project = requireProject(projectId);
    const actor = resolveOperatorActor(exec, 'delete experts');
    const expertId = text(input.expertId, 'expertId', { required: true, max: 120 });
    if (!customExpertRecordOf(project, expertId)) {
      throw new LabError('expert_not_custom', `not a custom expert: ${expertId}; catalog experts cannot be deleted`, 404);
    }
    const row = expertRosterRow(project, expertId);
    if (row && row.status !== 'retired') {
      throw new LabError('expert_in_use', `expert is ${row.status}; drain and retire it before deleting the definition`, 409);
    }
    const running = store.listNodes(projectId).filter((node) => node.createdBy === expertId && node.status === 'running');
    if (running.length > 0) {
      throw new LabError('expert_in_use', `expert owns ${running.length} running node(s); wait for them to finish before deleting`, 409);
    }
    const nextCustom = customExpertsOf(project).filter((entry) => entry.id !== expertId);
    const nextOverrides = { ...expertOverridesOf(project) };
    delete nextOverrides[expertId];
    const nextConfig = { ...project.config, customExperts: nextCustom, expertOverrides: nextOverrides };
    if (Array.isArray(project.config?.experts)) {
      nextConfig.experts = expertRosterOf(project).filter((entry) => entry.expertId !== expertId);
    }
    await commitProjectFields(projectId, {
      config: nextConfig,
    }, {
      actor,
      eventType: 'expert/deleted',
      eventData: { expertId, template: customExpertRecordOf(project, expertId)?.template ?? null },
      causeId: `expert:${projectId}:${expertId}:deleted`,
    });
    return { ok: true, projectId, deleted: true, expertId };
  }

  /** Hire one catalog expert into the project roster. */

  /** Reject expert models whose provider route is not registered on this install. */
  async function assertExpertProvider(ctx, model) {
    if (!model || typeof model !== 'object' || !model.provider) return;
    let ids = [];
    try { ids = await registeredProviderIds(ctx); } catch (fault) { reportFault('lab/experts.assertExpertProvider:978', fault); ids = []; }
    if (ids.length === 0) return; // cannot enumerate: do not block the edit
    if (ids.includes(model.provider)) return;
    throw new LabError('bad_request',
      `expert.model.provider "${model.provider}" is not a registered provider route on this install; available: ${ids.join(', ')}`, 400);
  }
  async function hireExpert(projectId, input = {}, exec = null) {
    const project = requireProject(projectId);
    const actor = actorFromDisputeExecution(exec);
    if (!actor) {
      throw new LabError('actor_required', 'hire experts requires an authenticated operator actor; an absent exec is not the operator', 401);
    }
    const expertId = text(input.expertId, 'expertId', { required: true, max: 120 });
    if (actor.kind === 'expert' && (actor.id === expertId || actor.preset === expertId)) {
      throw new LabError('self_hire_forbidden', 'an expert cannot hire itself', 403);
    }
    assertOperator(actor, 'hire experts');
    const descriptor = effectiveExpertDescriptor(project, expertId);
    if (!descriptor) throw new LabError('expert_not_found', `unknown expert: ${expertId}`, 404);
    if (descriptor.mayExecute.length > 0) {
      throw new LabError('expert_may_execute', 'an executing expert cannot be hired into the advisory roster', 409);
    }
    const nowCheck = Date.now();
    const roster = expertRosterOf(project);
    const existing = roster.find((row) => row.expertId === expertId);
    const isExpired = (row) => row?.temporary === true && Number(row.expiresAt) > 0 && Number(row.expiresAt) <= nowCheck;
    const isLiveRow = (row) => row && row.status !== 'retired' && !isExpired(row);
    const existingExpired = isExpired(existing);
    if (existing && !existingExpired && (existing.status === 'active' || existing.status === 'draining')) {
      throw new LabError('expert_already_hired', `expert is already ${existing.status}: ${expertId}`, 409);
    }
    const liveCount = roster.filter(isLiveRow).length;
    if ((!existing || !isLiveRow(existing)) && liveCount >= 8) {
      throw new LabError('expert_roster_full', 'the expert roster is full (8)', 409);
    }
    // Built-in experts inherit the install's model (providers differ per relay),
    // so a missing model here is normal, not an error.
    const provider = text(input.provider, 'provider', { max: 120 }) || descriptor.model?.provider || '';
    const model = text(input.model, 'model', { max: 200 }) || descriptor.model?.model || '';
    if (provider !== '') await assertExpertProvider(ctx, { provider });
    const lens = text(input.lens, 'lens', { max: 120 }) || '';
    const now = Date.now();
    const temporary = input?.temporary === true;
    const ttlHours = temporary
      ? Math.max(1, Math.min(168, Number.isInteger(input?.ttlHours) ? input.ttlHours : 24))
      : null;
    const entry = {
      expertId,
      status: 'active',
      ...(provider && model ? { provider, model } : {}),
      ...(lens ? { lens } : {}),
      hiredAt: now,
      hiredBy: actor.id,
      ...(temporary ? { temporary: true, invitedAt: now, expiresAt: now + ttlHours * 3_600_000 } : {}),
      ...(existing?.history ? { history: [...existing.history, { event: 'rehired', at: now }] } : {}),
    };
    const next = existing
      ? roster.map((row) => row.expertId === expertId ? entry : row)
      : [...roster, entry];
    await commitProjectFields(projectId, {
      config: { ...project.config, experts: next },
    }, {
      actor,
      eventType: 'expert/hired',
      eventData: { expertId, provider, model, lens },
      causeId: `expert:${projectId}:${expertId}:hired`,
    });
    return {
      ok: true,
      projectId,
      expert: { ...descriptor, lifecycle: expertLifecycleOf(requireProject(projectId), expertId) },
    };
  }

  /** Start draining: never cancels a running node, and never pretends it is a fire. */
  /**
   * 5.3.5: temporary invited experts. They use the same roster/lifecycle as a
   * hired expert but carry `temporary` + `expiresAt`; recruitability and
   * rotation exclude an expired invite without deleting its history.
   */
  async function inviteExpert(projectId, input = {}, exec = null) {
    const ttlHours = Math.max(1, Math.min(168, Number.isInteger(input?.ttlHours) ? input.ttlHours : 24));
    const result = await hireExpert(projectId, { ...input, temporary: true, ttlHours }, exec);
    return { ...result, invited: true, ttlHours, expiresAt: result?.expert?.lifecycle?.expiresAt ?? null };
  }

  async function drainExpert(projectId, input = {}, exec = null) {
    const project = requireProject(projectId);
    const actor = resolveOperatorActor(exec, 'drain experts');
    const expertId = text(input.expertId, 'expertId', { required: true, max: 120 });
    const row = expertRosterRow(project, expertId);
    if (!row) throw new LabError('expert_not_hired', `expert is not on the roster: ${expertId}`, 409);
    if (row.status === 'retired') throw new LabError('expert_retired', `expert is retired: ${expertId}`, 409);
    if (row.status !== 'active') throw new LabError('expert_not_active', `expert is already ${row.status}: ${expertId}`, 409);
    const running = store.listNodes(projectId).filter((node) => node.createdBy === expertId && node.status === 'running');
    const now = Date.now();
    const next = expertRosterOf(project).map((candidate) => candidate.expertId === expertId
      ? { ...candidate, status: 'draining', drainedAt: now, drainingBy: actor.id, runningPreserved: running.length }
      : candidate);
    await commitProjectFields(projectId, {
      config: { ...project.config, experts: next },
    }, {
      actor,
      eventType: 'expert/draining',
      eventData: { expertId, runningPreserved: running.length },
      causeId: `expert:${projectId}:${expertId}:draining`,
    });
    return {
      ok: true,
      projectId,
      expert: { id: expertId, lifecycle: expertLifecycleOf(requireProject(projectId), expertId) },
      runningPreserved: running.map((node) => node.id),
    };
  }

  /**
   * Retire a drained expert. Running nodes must finish first (drain is not a
   * kill), and every unfinished node is handed back to the human owner.
   */
  async function fireExpert(projectId, input = {}, exec = null) {
    const project = requireProject(projectId);
    const actor = resolveOperatorActor(exec, 'fire experts');
    const expertId = text(input.expertId, 'expertId', { required: true, max: 120 });
    const row = expertRosterRow(project, expertId);
    if (!row) throw new LabError('expert_not_hired', `expert is not on the roster: ${expertId}`, 409);
    if (row.status === 'retired') throw new LabError('expert_retired', `expert is retired: ${expertId}`, 409);
    if (row.status !== 'draining') throw new LabError('expert_must_drain', 'drain the expert before firing it', 409);
    const nodes = store.listNodes(projectId);
    const running = nodes.filter((node) => node.createdBy === expertId && node.status === 'running');
    if (running.length > 0) {
      throw new LabError('expert_busy', `expert still owns ${running.length} running node(s); drain preserves them`, 409);
    }
    const now = Date.now();
    const orphans = nodes.filter((node) => node.createdBy === expertId && !['completed', 'cancelled'].includes(node.status));
    const next = expertRosterOf(project).map((candidate) => candidate.expertId === expertId
      ? { ...candidate, status: 'retired', retiredAt: now, retiredBy: actor.id, handoverTo: 'human' }
      : candidate);
    const mutations = [{
      op: 'project.update',
      set: { config: { ...project.config, experts: next } },
      eventType: 'expert/retired',
      eventData: { expertId, reassigned: orphans.length, handoverTo: 'human' },
    }];
    for (const node of orphans) {
      mutations.push({
        op: 'node.update',
        nodeId: node.id,
        set: { createdBy: 'human', orphanedFrom: expertId },
      });
    }
    await commitMutations(projectId, mutations, {
      actor,
      causeId: `expert:${projectId}:${expertId}:retired`,
    });
    return {
      ok: true,
      projectId,
      expert: { id: expertId, lifecycle: expertLifecycleOf(requireProject(projectId), expertId) },
      reassigned: orphans.map((node) => node.id),
    };
  }

  /** Curator nominations: code recalls, curator only judges and proposes. */
  async function nominateDuplicates(projectId, input = {}, exec = null) {
    const project = requireProject(projectId);
    if (!kernel?.executor) return rejection('internal_error', 'kernel executor is not wired');
    const nodes = store.listNodes(projectId);
    const reviewClaims = typeof orchestrator?.reviewClaims?.list === 'function' ? orchestrator.reviewClaims.list(projectId) : [];
    const claims = [
      ...nodes.filter((node) => node.claim).map((node) => ({ nodeId: node.id, expiresAt: null })),
      ...reviewClaims.map((claim) => ({ nodeId: claim.nodeId, expiresAt: claim.expiresAt ?? null })),
    ];
    const reviews = reviewClaims.map((claim) => ({ nodeId: claim.nodeId, status: claim.intent === 'review' ? 'claimed' : 'pending' }));
    const result = curator.nominate({ nodes, claims, reviews });
    const actor = actorFromToolExecution(exec) ?? actorForSession({ sessionId: 'operator' });
    if (result.nominations.length > 0 && result.circuitOpen !== true) {
      const intent = createIntent({
        id: intentId('curate', project.revision + 1, actor.id),
        kind: 'curate',
        actor,
        claim: {
          action: 'nominate_close',
          candidates: result.candidates,
          nominations: result.nominations.map((row) => ({ nodeId: row.nodeId, duplicateOf: row.duplicateOf, kind: row.kind, confidence: row.confidence })),
        },
        basis: basisFor(project.revision, nodes.length),
        target: { nodeId: result.nominations[0].nodeId },
        rationale: `deterministic recall produced ${result.candidates} candidate pair(s)`,
      });
      const commit = await commitMutations(projectId, [intentMutation(intent)], { actor, causeId: `intent:${intent.id}` });
      if (commit.ok !== true) return rejection(commit.code ?? 'internal_error', commit.message ?? 'curator intent failed');
      return { ok: true, projectId, ...result, intent: { id: intent.id }, canExecute: false };
    }
    return { ok: true, projectId, ...result, canExecute: false };
  }

  /** Human feedback that drives the false-close circuit breaker. */
  function recordCuratorOutcome(input = {}) {
    if (input?.apply === true) return rejection('curator_cannot_execute', applyNomination().message);
    return { ok: true, ...curator.recordOutcome({ falseClose: input?.falseClose === true }) };
  }

  return {
  rotationStatus, rotateExpert, archiveDeferred, autoJoinCompleted, retentionPlan,
  rotateDueExperts, listExperts, recallExpertFor, updateExpert, rollbackExpert,
  createExpert, deleteExpert, hireExpert, inviteExpert, drainExpert, fireExpert,
  nominateDuplicates, recordCuratorOutcome,
  };
}
