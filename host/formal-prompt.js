/**
 * Prompts for the formal review workbench agent.
 *
 * The human reviews a snapshot (source, disassembly, current drafts). The agent
 * is expected to fetch the sections it needs through its `lab_formal` tool; the
 * excerpts below only seed the turn so a first call is useful even if the model
 * never asks for more.
 */
const clip = (value, max) => {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]` : text;
};

const checkpointLines = (target, statuses = null) => {
  const rows = Array.isArray(target.checkpoints) ? target.checkpoints : [];
  const selected = statuses === null ? rows : rows.filter((row) => statuses.includes(String(row.status ?? '')));
  return selected.slice(0, 30).map((row) => `- [${String(row.status ?? 'proposed')}/${String(row.kind ?? 'risk')}] ${String(row.title ?? '')}${row.suggestedObligation ? ' — ' + String(row.suggestedObligation) : ''}`);
};

const header = (target) => [
  `Formal review target: ${String(target.id)}`,
  `Node: ${String(target.nodeId)}${target.nodeTitle ? ' — ' + String(target.nodeTitle) : ''}`,
  `Checkout commit: ${String(target.commit ?? '')}`,
  `Status: ${String(target.status ?? 'draft')}`,
];

export function buildFormalDraftPrompt(target) {
  return [
    ...header(target),
    '',
    'The human wants a first draft for human review of this checkout. Use the lab_formal tool',
    '(`target`, `source`, `disasm`, `spec`, `model`, `requirement`) to read only what you need.',
    'Then submit exactly two drafts with lab_formal action=submit:',
    '  - kind=model: a formal model of the relevant hardware/ISA/algorithm semantics, as Lean-style',
    '    declarations with explicit assumptions and definitions; mark what is out of scope.',
    '  - kind=spec: the functional specification this checkout should satisfy, stated over the',
    '    model (preconditions, functional result, tolerance if relevant).',
    'Both drafts must be complete, self-contained text a human can review. Keep proof sketches out',
    'of the drafts unless they clarify an assumption. Add a short rationale in the submit call.',
    'You are not verifying anything and must not approve the target.',
    '',
    'Operator requirement:',
    clip(target.requirement || '(none given)', 4000),
    (() => {
      const accepted = checkpointLines(target, ['accepted']);
      return accepted.length === 0 ? '' : `\nAccepted checkpoints that the drafts must address:\n${accepted.join('\n')}`;
    })(),
    target.source?.path ? `\nSource path: ${target.source.path}` : '',
    target.source?.text ? `\nSource excerpt:\n${clip(target.source.text, 3000)}` : '',
    target.disasm?.text ? `\nDisassembly excerpt:\n${clip(target.disasm.text, 3000)}` : '',
  ].filter((line) => line !== '').join('\n');
}

export function buildFormalExplainPrompt(target, payload = {}) {
  const mode = typeof payload.mode === 'string' ? payload.mode : 'explain';
  const pane = typeof payload.pane === 'string' ? payload.pane : '';
  const selection = typeof payload.selection === 'string' ? payload.selection : '';
  const question = typeof payload.question === 'string' ? payload.question.trim() : '';
  const lines = [...header(target)];

  if (mode === 'directions') {
    lines.push(
      '',
      'The human asked for suggested verification directions for this target. Read the target context',
      'and search the pattern library for relevant failure modes, then reply with 3-5 concrete',
      'directions (most relevant first). For each: the risk area, why it applies to this code, the',
      'relevant pattern ids, and at most one sentence of suggested first check. Do not submit',
      'checkpoints or edit drafts in this turn. Answer in the operator\'s language.',
    );
  } else if (mode === 'decision') {
    lines.push(
      '',
      'The human asked for a pre-review briefing. Read the current drafts with lab_formal',
      '(`target`, `spec`, `model`, `requirement`, and source/disasm if needed), then reply with:',
      '1. what the model defines and which assumptions it makes;',
      '2. what the specification claims and any mismatch with the requirement or source it claims to describe;',
      '3. coverage gaps and concrete questions the human must resolve;',
      '4. a recommendation: approve / needs changes / reject, with reasons.',
      'Do not approve the target yourself and do not claim a proof was checked. Be concise; cite',
      'declaration names or instruction lines. Answer in the operator\'s language.',
    );
  } else if (mode === 'ask' || selection === '') {
    lines.push(
      '',
      'The human asks:',
      clip(question || '请审阅当前的形式化模型与规范，指出最需要人工确认的问题。', 8000),
      '',
      'Use lab_formal to inspect the sections you need. Do not modify the drafts unless the human',
      'explicitly asked for a new draft. Answer in the operator\'s language, concretely.',
    );
  } else {
    lines.push(
      '',
      `The human selected text in the ${pane || 'formal'} pane:`,
      '------------',
      clip(selection, 12000),
      '------------',
      '',
      `Question: ${clip(question || '请解释这段内容：它在做什么？对应形式化模型/规范中的什么？有哪些假设或风险？', 8000)}`,
      '',
      'Use lab_formal for surrounding source/disassembly/spec/model when needed. Explain what the',
      'selection is doing at the instruction/declaration level, how it maps to the formal model or',
      'specification, and what assumptions, coverage gaps or review risks follow. Cite exact',
      'instruction lines or declaration names. Do not edit drafts unless explicitly asked.',
      'Answer in the operator\'s language.',
    );
  }

  lines.push(
    target.spec?.text ? `\nCurrent spec excerpt:\n${clip(target.spec.text, 2500)}` : '',
    target.model?.text ? `\nCurrent model excerpt:\n${clip(target.model.text, 2500)}` : '',
  );
  return lines.filter((line) => line !== '').join('\n');
}

export function buildFormalAskPrompt(target, text) {
  return buildFormalExplainPrompt(target, { mode: 'ask', question: text });
}
