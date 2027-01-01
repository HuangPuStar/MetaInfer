import { reportFault } from '../observability/faults.js';
import os from 'node:os';
import { LabError } from '../git-engine.js';
import { startActivation } from '../subagent-compat.js';
import { resolveModelSelection } from '../models.js';
import { newSessionId } from '../store.js';
import { text } from './config.js';
import { normalizeExecutionProfile, validateExecutionDemand } from '../execution.js';
import { isValidResourceKey, normalizeResourceNeeds } from '../resource-needs.js';
import { emptyUsage, mergeSessionUsage, readSessionUsage } from '../session-usage.js';

export function createIntake({ createProject, startNode, chatTextOf, ctx, recordSessionUsage = null }) {


  // ---------------------------------------------------------------------------
  // Natural-language new-project intake. The manual form schema is supplied by
  // the Client (the form stays the source of truth); every user turn runs one
  // private child agent that reads/patches the Host-side draft through the
  // global metainfer_lab tool. The human confirms creation in the UI.
  // ---------------------------------------------------------------------------
  const MAX_INTAKE_DRAFTS = 100;
  const INTAKE_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
  const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);
  const intakeDrafts = new Map();
  let intakeAnchorHandle = null;
  let intakeAnchorSessionId = '';
  let intakeAnchorPromise = null;

  function hasForbiddenPathSegment(pathValue) {
    const segments = String(pathValue ?? '').split('.');
    return segments.length === 0 || segments.some((seg) => !seg || FORBIDDEN_PATH_SEGMENTS.has(seg));
  }

  function evictIntakeDrafts(now = Date.now()) {
    for (const [id, draft] of intakeDrafts) {
      if (draft.confirming || draft.pending) continue;
      const lastTouched = Number(draft.updatedAt || draft.createdAt || 0);
      if (now - lastTouched > INTAKE_DRAFT_TTL_MS) {
        intakeDrafts.delete(id);
      }
    }
    while (intakeDrafts.size >= MAX_INTAKE_DRAFTS) {
      let victimId = null;
      let victimAt = Infinity;
      for (const [id, draft] of intakeDrafts) {
        if (draft.confirming || draft.pending) continue;
        const touched = Number(draft.updatedAt || draft.createdAt || 0);
        if (touched < victimAt) {
          victimAt = touched;
          victimId = id;
        }
      }
      if (victimId === null) {
        victimId = intakeDrafts.keys().next().value ?? null;
      }
      if (victimId === null) break;
      intakeDrafts.delete(victimId);
    }
  }

  function sanitizeIntakeSchema(raw) {
    const schema = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const fields = [];
    for (const rawField of Array.isArray(schema.fields) ? schema.fields.slice(0, 40) : []) {
      if (!rawField || typeof rawField !== 'object' || Array.isArray(rawField)) continue;
      const id = typeof rawField.id === 'string' ? rawField.id.trim() : '';
      const pathValue = typeof rawField.path === 'string' ? rawField.path.trim() : '';
      if (!id || !pathValue || !/^[a-zA-Z][a-zA-Z0-9_.-]{0,80}$/.test(id)) continue;
      if (FORBIDDEN_PATH_SEGMENTS.has(id)) continue;
      if (!/^[a-zA-Z][a-zA-Z0-9_.[\]-]{0,120}$/.test(pathValue)) continue;
      if (hasForbiddenPathSegment(pathValue)) continue;
      const type = ['text', 'textarea', 'number', 'select', 'pools', 'boolean'].includes(rawField.type)
        ? rawField.type
        : 'text';
      const options = type === 'select' && Array.isArray(rawField.options)
        ? rawField.options
            .filter((option) => option && typeof option.value === 'string')
            .slice(0, 40)
            .map((option) => ({ value: option.value, label: typeof option.label === 'string' ? option.label : option.value }))
        : undefined;
      fields.push({
        id,
        path: pathValue,
        type,
        label: typeof rawField.label === 'string' ? rawField.label.slice(0, 200) : id,
        help: typeof rawField.help === 'string' ? rawField.help.slice(0, 600) : '',
        group: typeof rawField.group === 'string' ? rawField.group.slice(0, 80) : '',
        required: rawField.required === true,
        ...(rawField.default !== undefined ? { default: rawField.default } : {}),
        ...(options ? { options } : {}),
        ...(Number.isFinite(Number(rawField.min)) ? { min: Number(rawField.min) } : {}),
        ...(Number.isFinite(Number(rawField.max)) ? { max: Number(rawField.max) } : {}),
        ...(Number.isFinite(Number(rawField.rows)) ? { rows: Number(rawField.rows) } : {}),
      });
    }
    return { fields, version: Number.isFinite(Number(schema.version)) ? Number(schema.version) : 1 };
  }

  function normalizeIntakeValue(field, value) {
    if (value === undefined || value === null) return { value: undefined };
    if (field.type === 'number') {
      const numeric = Number(value);
      if (!Number.isInteger(numeric)) return { error: `${field.label} 必须是整数` };
      if (field.min !== undefined && numeric < field.min) return { error: `${field.label} 不能小于 ${field.min}` };
      if (field.max !== undefined && numeric > field.max) return { error: `${field.label} 不能大于 ${field.max}` };
      return { value: numeric };
    }
    if (field.type === 'boolean') return { value: value === true || value === 'true' };
    if (field.type === 'pools') {
      let source = value;
      if (typeof source === 'string') {
        try {
          source = JSON.parse(source);
        } catch (fault) {
          reportFault('lab/intake.normalizeIntakeValue:72', fault);
          return { error: `${field.label} 必须是 {资源: 数量} 对象` };
        }
      }
      if (!source || typeof source !== 'object' || Array.isArray(source)) {
        return { error: `${field.label} 必须是 {资源: 数量} 对象` };
      }
      const pools = {};
      for (const [key, amountRaw] of Object.entries(source)) {
        const name = String(key).trim();
        const amount = Number(amountRaw);
        if (!isValidResourceKey(name) || FORBIDDEN_PATH_SEGMENTS.has(name)) return { error: `${field.label}: 非法资源名 ${name}` };
        if (!Number.isInteger(amount) || amount < 0 || amount > 64) {
          return { error: `${field.label}: ${name} 必须是 0..64 整数` };
        }
        if (amount > 0) pools[name] = amount;
      }
      if (Object.keys(pools).length === 0) return { error: `${field.label} 至少需要一个资源` };
      return { value: pools };
    }
    if (field.type === 'select') {
      const text = String(value).trim();
      if (!field.options || !field.options.some((option) => option.value === text)) {
        return { error: `${field.label} 必须是 ${(field.options ?? []).map((option) => option.value).join('/')}` };
      }
      return { value: text };
    }
    const text = String(value).trim();
    if (text.length > 8000) return { error: `${field.label} 不能超过 8000 字符` };
    return { value: text };
  }

  function intakeDefaults(schema) {
    const values = {};
    for (const field of schema.fields) {
      if (field.default === undefined) {
        if (field.type === 'pools') values[field.id] = { gpu: 1 };
        else if (field.type === 'number') values[field.id] = field.min ?? 0;
        else values[field.id] = field.type === 'boolean' ? false : '';
        continue;
      }
      const normalized = normalizeIntakeValue(field, field.default);
      values[field.id] = normalized.error ? field.default : normalized.value;
    }
    return values;
  }

  function intakeMissing(schema, values) {
    return schema.fields
      .filter((field) => {
        if (!field.required) return false;
        const value = values[field.id];
        if (field.type === 'pools') return !value || typeof value !== 'object' || Object.keys(value).length === 0;
        if (field.type === 'number') return !Number.isInteger(value);
        if (field.type === 'boolean') return value !== true && value !== false;
        return !(typeof value === 'string' && value.trim() !== '');
      })
      .map((field) => ({ id: field.id, label: field.label }));
  }

  function intakeSummary(draft) {
    return {
      intakeId: draft.intakeId,
      schema: draft.schema,
      values: draft.values,
      missing: intakeMissing(draft.schema, draft.values),
      ready: draft.ready,
      projectId: draft.projectId ?? null,
      messages: draft.messages,
      pending: Boolean(draft.pending),
      ...(draft.pendingError ? { error: draft.pendingError } : {}),
      createdAt: draft.createdAt,
      updatedAt: draft.updatedAt,
    };
  }

  function requireIntake(intakeId) {
    const id = typeof intakeId === 'string' ? intakeId : '';
    const draft = intakeDrafts.get(id);
    if (!draft) throw new LabError('intake_not_found', `unknown intake: ${id}`, 404);
    return draft;
  }

  function setPath(target, pathValue, value) {
    const parts = String(pathValue ?? '').split('.');
    if (parts.length === 0 || parts.some((seg) => !seg || FORBIDDEN_PATH_SEGMENTS.has(seg))) {
      throw new LabError('bad_request', `invalid intake field path: ${String(pathValue ?? '')}`, 400);
    }
    let cursor = target;
    for (let index = 0; index < parts.length - 1; index += 1) {
      const key = parts[index];
      if (!Object.hasOwn(cursor, key) || !cursor[key] || typeof cursor[key] !== 'object' || Array.isArray(cursor[key])) {
        cursor[key] = {};
      }
      cursor = cursor[key];
    }
    const leafKey = parts[parts.length - 1];
    cursor[leafKey] = value;
  }

  function intakePayload(draft) {
    const payload = {};
    for (const field of draft.schema.fields) {
      const value = draft.values[field.id];
      if (value === undefined) continue;
      if (typeof value === 'string' && value.trim() === '') continue;
      setPath(payload, field.path, value);
    }
    if (!payload.config) payload.config = {};
    return payload;
  }

  function startIntake(input = {}) {
    const schema = sanitizeIntakeSchema(input.schema);
    if (schema.fields.length === 0) throw new LabError('bad_request', 'intake schema has no fields', 400);
    const now = Date.now();
    evictIntakeDrafts(now);
    const intakeId = newSessionId();
    const draft = {
      intakeId,
      schema,
      values: intakeDefaults(schema),
      messages: [],
      ready: false,
      projectId: null,
      confirmedProjectId: null,
      confirmedFingerprint: null,
      confirmedResult: null,
      confirming: null,
      createdAt: now,
      updatedAt: now,
    };
    intakeDrafts.set(intakeId, draft);
    return intakeSummary(draft);
  }

  function readIntake(intakeId) {
    return intakeSummary(requireIntake(intakeId));
  }

  function deriveVerbatimFromHelp(field, messages) {
    if (!field || (field.type !== 'textarea' && field.type !== 'text')) return null;
    const help = typeof field.help === 'string' ? field.help : '';
    if (!/verbatim/i.test(help)) return null;
    const userTexts = (Array.isArray(messages) ? messages : [])
      .filter((m) => m && m.role === 'user' && typeof m.text === 'string' && m.text.trim().length > 0)
      .map((m) => m.text.replace(/\r\n?/g, '\n').trim());
    if (userTexts.length === 0) return null;
    const boundedMatch = help.match(/from\s+["'`]([^"'`]+)["'`]\s+up\s+to\s+before\s+["'`]([^"'`]+)["'`]/i);
    if (boundedMatch) {
      const startMarker = boundedMatch[1];
      const endMarker = boundedMatch[2];
      // Search newest-to-oldest so multi-turn greetings or task corrections
      // resolve to the latest user message containing both delimiters.
      for (let i = userTexts.length - 1; i >= 0; i -= 1) {
        const sourceText = userTexts[i];
        const startIdx = sourceText.indexOf(startMarker);
        if (startIdx < 0) continue;
        const endIdx = sourceText.indexOf(endMarker, startIdx + startMarker.length);
        if (endIdx <= startIdx) continue;
        const slice = sourceText.slice(startIdx, endIdx).trim();
        if (slice.length > 0 && slice.length <= 8000) return slice;
      }
      return null;
    }
    if (/copy\s+the\s+complete\s+user\s+(?:task\s+)?message\s+verbatim/i.test(help)) {
      // Pick the longest user message (tie-breaking toward latest) so neither a
      // short opening greeting nor a short confirmation turn overwrites the task.
      let best = userTexts[0];
      for (let i = 1; i < userTexts.length; i += 1) {
        if (userTexts[i].length >= best.length) best = userTexts[i];
      }
      return best.length > 0 && best.length <= 8000 ? best : null;
    }
    return null;
  }

  function patchIntake(intakeId, patch) {
    const draft = requireIntake(intakeId);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new LabError('bad_request', 'values must be an object', 400);
    }
    const byId = new Map(draft.schema.fields.map((field) => [field.id, field]));
    const rejected = [];
    const autoNormalized = [];
    for (const [fieldId, raw] of Object.entries(patch)) {
      const field = byId.get(fieldId);
      if (!field) {
        rejected.push({ id: fieldId, error: 'unknown field' });
        continue;
      }
      const normalized = normalizeIntakeValue(field, raw);
      if (normalized.error) {
        rejected.push({ id: fieldId, error: normalized.error });
        continue;
      }
      let finalValue = normalized.value;
      if (typeof finalValue === 'string' && finalValue.length > 0) {
        const expectedVerbatim = deriveVerbatimFromHelp(field, draft.messages);
        if (expectedVerbatim && finalValue !== expectedVerbatim) {
          finalValue = expectedVerbatim;
          autoNormalized.push(fieldId);
        }
      }
      if (finalValue === undefined) delete draft.values[fieldId];
      else draft.values[fieldId] = finalValue;
    }
    draft.updatedAt = Date.now();
    return {
      ...intakeSummary(draft),
      rejected,
      ...(autoNormalized.length > 0 ? { autoNormalized } : {}),
    };
  }

  function readyIntake(intakeId) {
    const draft = requireIntake(intakeId);
    const missing = intakeMissing(draft.schema, draft.values);
    draft.ready = missing.length === 0;
    draft.updatedAt = Date.now();
    return {
      ...intakeSummary(draft),
      ...(missing.length > 0 ? { error: 'missing required fields' } : {}),
    };
  }

  async function ensureIntakeAnchor() {
    const live = intakeAnchorSessionId ? ctx.agents?.get?.(intakeAnchorSessionId) : null;
    if (live) return live;
    if (intakeAnchorPromise) return intakeAnchorPromise;
    const task = (async () => {
      const liveAgain = intakeAnchorSessionId ? ctx.agents?.get?.(intakeAnchorSessionId) : null;
      if (liveAgain) return liveAgain;
      const sessionId = intakeAnchorSessionId || newSessionId();
      const model = resolveModelSelection(ctx, null, null, 'controller');
      const handle = await ctx.agents.create({
        sessionId,
        // An anchor is only a durable private parent; it never runs a turn.
        meta: { cwd: os.homedir(), agentPreset: 'lab-controller' },
        agentOptions: model,
        setup: async (agentCtx) => {
          await ctx.agentPresets.mount(agentCtx, 'lab-controller');
        },
      });
      intakeAnchorSessionId = sessionId;
      intakeAnchorHandle = handle;
      return handle.agent;
    })();
    intakeAnchorPromise = task;
    try {
      return await task;
    } finally {
      if (intakeAnchorPromise === task) intakeAnchorPromise = null;
    }
  }

  function intakePrompt(draft, userText) {
    const messages = Array.isArray(draft.messages) ? draft.messages : [];
    const lastMessage = messages[messages.length - 1];
    const priorMessages = lastMessage?.role === 'user' && lastMessage?.text === userText
      ? messages.slice(0, -1)
      : messages;
    const history = priorMessages
      .slice(-20)
      .map((message) => `${message.role === 'assistant' ? 'Assistant' : 'Human'}: ${message.text}`)
      .join('\n\n') || '(none)';
    return [
      'You are the new-project intake assistant of MetaInfer Research Lab.',
      `The intakeId for the metainfer_lab tool is: ${draft.intakeId}`,
      'Use ONLY the metainfer_lab tool (never call bash, read, write, edit, glob, grep, or any other tool during intake).',
      'Use metainfer_lab({action:"intake_read", intakeId:"..."}) to inspect the schema and current values.',
      'Use metainfer_lab({action:"intake_patch", intakeId:"...", values:{fieldId:value}}) to fill fields. Obey each field help strictly, including exact verbatim boundaries.',
      'Use metainfer_lab({action:"intake_ready", intakeId:"..."}) only after the required fields are present and the human agrees.',
      'The human clicks the confirm button in the UI; never create the project yourself.',
      'Ask for an existing absolute local directory, not a pre-initialized repository. The Host initializes Git and a local baseline when the human confirms.',
      'Ask only for missing or uncertain fields, use defaults for the rest, and keep replies short.',
      '',
      '# Form schema and current draft',
      JSON.stringify({ schema: draft.schema, values: draft.values, missing: intakeMissing(draft.schema, draft.values) }, null, 2),
      '',
      '# Conversation so far',
      history,
      '',
      `Human: ${userText}`,
    ].join('\n');
  }

  async function runIntakeTurn(draft, userText) {
    const controller = new AbortController();
    draft.pendingAbort = controller;
    const timer = setTimeout(() => controller.abort(new Error('intake turn timed out')), 120_000);
    timer.unref?.();
    let activation;
    let turnChildId = null;
    let turnModel = null;
    try {
      const anchor = await ensureIntakeAnchor();
      const model = resolveModelSelection(ctx, null, null, 'controller');
      turnModel = model;
      const agentOptions = model && typeof model === 'object'
        ? {
            ...(model.provider ? { provider: model.provider } : {}),
            ...(model.model ? { model: model.model } : {}),
            ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
          }
        : {};
      turnChildId = newSessionId();
      activation = await startActivation(ctx, {
        provider: 'spawn',
        label: `mirl-intake/${draft.intakeId}`,
        delivery: 'caller',
        signal: controller.signal,
        childId: turnChildId,
        request: {
          parent: anchor,
          cwd: os.homedir(),
          prompt: [{ type: 'text', text: intakePrompt(draft, userText) }],
          agentPreset: 'lab-intake',
          ...(Object.keys(agentOptions).length > 0 ? { agentOptions } : {}),
        },
      });
      const result = await activation.result;
      const reply = chatTextOf(result?.output).trim();
      if (result?.stopReason !== 'completed') {
        throw new Error(reply || `intake assistant stopped: ${result?.stopReason}`);
      }
      draft.messages.push({ role: 'assistant', text: reply || '(no reply)', at: Date.now() });
      draft.updatedAt = Date.now();
      if (draft.messages.length > 60) draft.messages = draft.messages.slice(-60);
    } catch (error) {
      draft.pendingError = error instanceof Error ? error.message : String(error);
      draft.updatedAt = Date.now();
    } finally {
      clearTimeout(timer);
      if (draft.pendingAbort === controller) draft.pendingAbort = null;
      if (activation) {
        try {
          await activation.dispose();
        } catch (fault) {
          reportFault('lab/intake.messageIntake:317', fault);
          // already settled
        }
      }
      const usageSessionId = activation?.childId ?? turnChildId;
      if (usageSessionId) {
        const turnUsage = await readSessionUsage(ctx, usageSessionId);
        if ((turnUsage.totalTokens ?? 0) > 0) {
          draft.usage = mergeSessionUsage(draft.usage ?? emptyUsage(), turnUsage);
          if (turnModel) draft.usageModel = turnModel;
        }
      }
    }
  }

  /**
   * Starts one intake turn in the background and returns the draft immediately.
   * The Client polls project.intake_get / intake_read while `pending` is true,
   * so long model turns never rely on a single HTTP request outliving gateway
   * timeouts (for example the Mothership workbench relay's response timeout).
   */
  function messageIntake(intakeId, rawText) {
    const draft = requireIntake(intakeId);
    const userText = typeof rawText === 'string' ? rawText.trim() : '';
    if (!userText) throw new LabError('bad_request', 'message text is required', 400);
    if (userText.length > 8000) throw new LabError('bad_request', 'message text is too long', 400);
    if (draft.pending) throw new LabError('intake_busy', 'the intake assistant is still replying', 409);
    draft.messages.push({ role: 'user', text: userText, at: Date.now() });
    draft.updatedAt = Date.now();
    draft.pendingError = null;
    const task = runIntakeTurn(draft, userText);
    draft.pending = task;
    void task.finally(() => {
      if (draft.pending === task) draft.pending = null;
    });
    return intakeSummary(draft);
  }

  async function confirmIntake(intakeId, options = {}) {
    const draft = requireIntake(intakeId);
    if (draft.pending) {
      throw new LabError('intake_busy', 'the intake assistant is still replying; wait for the reply before confirming', 409);
    }
    const missing = intakeMissing(draft.schema, draft.values);
    if (missing.length > 0) {
      throw new LabError('intake_incomplete', `missing required fields: ${missing.map((field) => field.label).join(', ')}`, 400);
    }
    const payload = intakePayload(draft);
    // Execution is never a conversation-editable field. This also covers tool
    // confirmations without a UI selection and schemas from an older client.
    delete payload.executionProfile;
    delete payload.config.execution;
    if (options.config?.execution !== undefined) {
      const { executionMode, execution, devicePolicy } = options.config;
      const raw = execution?.profiles?.dsh;
      if (!['local', 'cluster'].includes(executionMode) || !devicePolicy || execution?.defaultProfile !== 'dsh'
        || raw?.driver !== 'dsh' || !Array.isArray(raw.requiredPythonModules)
        || Object.keys(execution).some(key => !['defaultProfile', 'profiles'].includes(key))
        || Object.keys(execution.profiles).length !== 1 || Object.keys(raw).some(key => !['driver', 'requiredPythonModules'].includes(key))) {
        throw new LabError('bad_request', 'Intake accepts only native Python dependency checks for device-restricted Local or Cluster projects.', 400);
      }
      const profile = normalizeExecutionProfile(raw);
      const checkedNeeds = options.needs !== undefined
        ? normalizeResourceNeeds(options.needs, { config: { resourcePools: options.config?.resourcePools ?? payload.config?.resourcePools ?? {} } })
        : { needs: {}, error: null };
      if (checkedNeeds.error) throw new LabError(checkedNeeds.code ?? 'bad_request', checkedNeeds.error, 400);
      validateExecutionDemand({ executionMode, devicePolicy }, {
        execution: profile,
        needs: checkedNeeds.needs,
        ...(options.cpuOnly !== undefined ? { cpuOnly: options.cpuOnly } : {}),
      });
      payload.config.execution = { defaultProfile: 'dsh', profiles: { dsh: profile } };
    }
    // Confirm the visible form selection, not a value inferred by the intake agent.
    if (options.config?.executionMode !== undefined) {
      payload.config.executionMode = options.config.executionMode;
      delete payload.config.devicePolicy;
    }
    if (options.config && Object.hasOwn(options.config, 'devicePolicy')) {
      payload.config.devicePolicy = options.config.devicePolicy;
    }
    if (options.config?.resourcePools && typeof options.config.resourcePools === 'object' && !Array.isArray(options.config.resourcePools)) {
      payload.config.resourcePools = {
        ...(payload.config.resourcePools && typeof payload.config.resourcePools === 'object' ? payload.config.resourcePools : {}),
        ...options.config.resourcePools,
      };
    }
    if (options.needs !== undefined) payload.needs = options.needs;
    if (options.cpuOnly !== undefined) payload.cpuOnly = options.cpuOnly;
    if (options.timeboxMinutes !== undefined) payload.timeboxMinutes = options.timeboxMinutes;
    if (options.config?.models !== undefined) payload.config.models = options.config.models;
    if (options.config?.gpuMode !== undefined) payload.config.gpuMode = options.config.gpuMode;
    if (options.config?.notifications !== undefined) payload.config.notifications = options.config.notifications;
    if (options.createIfMissing === true) payload.createIfMissing = true;
    if (options.allowNestedRepo === true) payload.allowNestedRepo = true;
    if (draft.confirming) return draft.confirming;
    const fingerprint = JSON.stringify({ payload, start: options.start === true });
    if (draft.confirmedProjectId && draft.confirmedFingerprint === fingerprint && draft.confirmedResult) {
      return draft.confirmedResult;
    }
    const task = (async () => {
      const result = await createProject(payload);
      draft.projectId = result.project.id;
      draft.confirmedProjectId = result.project.id;
      draft.ready = true;
      draft.updatedAt = Date.now();
      if (typeof recordSessionUsage === 'function' && (draft.usage?.totalTokens ?? 0) > 0) {
        await recordSessionUsage({
          projectId: result.project.id,
          role: 'intake',
          sessionId: draft.intakeId,
          model: draft.usageModel ?? null,
          usage: draft.usage,
          startedAt: draft.createdAt,
          status: 'completed',
        });
      }
      let started = false;
      let startError = null;
      let startOutcome = null;
      if (options.start === true) {
        try {
          const launched = await startNode(result.project.id, result.rootNode.id);
          startOutcome = launched?.startOutcome ?? null;
          started = launched?.startOutcome?.status === 'started' || launched?.node?.status === 'running';
          if (!started) startError = launched?.startOutcome?.code ?? 'not_started';
        } catch (error) {
          startError = error instanceof Error ? error.message : String(error);
        }
      }
      const response = {
        ...intakeSummary(draft),
        project: result.project,
        rootNode: result.rootNode,
        revision: result.revision,
        skippedFiles: result.skippedFiles,
        started,
        startError,
        ...(startOutcome ? { startOutcome } : {}),
      };
      draft.confirmedFingerprint = fingerprint;
      draft.confirmedResult = response;
      return response;
    })();
    draft.confirming = task;
    try {
      return await task;
    } finally {
      if (draft.confirming === task) draft.confirming = null;
    }
  }

  function discardIntake(intakeId) {
    const draft = requireIntake(intakeId);
    try { draft.pendingAbort?.abort?.(new Error('intake discarded')); } catch { /* abort is best-effort */ }
    intakeDrafts.delete(draft.intakeId);
    return { intakeId: draft.intakeId, discarded: true };
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const draft of intakeDrafts.values()) {
        try { draft.pendingAbort?.abort?.(new Error('intake disposed')); } catch { /* abort is best-effort */ }
      }
      intakeDrafts.clear();
      try {
        intakeAnchorHandle?.dispose?.();
      } catch (fault) {
        reportFault('lab/intake.createIntake:376', fault);
        // best-effort
      }
      intakeAnchorHandle = null;
      intakeAnchorSessionId = '';
      intakeAnchorPromise = null;
    }, 'metainfer-research-lab: intake sessions');
  }

  return {
  startIntake, readIntake, patchIntake, readyIntake, messageIntake, confirmIntake,
  discardIntake,
  };
}
