/**
 * Prompt for the global verification-library workbench.
 *
 * The library is project-independent; a target can be selected as a source for
 * this turn, but it is provenance/context, not the owner of the resulting points.
 */
const clip = (value, max) => {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]` : text;
};

export function buildLibraryChatPrompt({ project, text, sourceTargetId = '' }) {
  return [
    `Project: ${String(project?.id ?? '')}${project?.name ? ' — ' + String(project.name) : ''}`,
    '',
    'You are the assistant in the global Verification Library Workbench. The library is shared',
    'across targets and projects: a verification point (vpt-*) is a reusable, evidence-backed',
    'thing to check, not an artifact owned by one checkout. The source target below is context and',
    'provenance only, not the owner of the output.',
    '',
    'Available lab_library actions:',
    '- search_points{query,kind?,status?,limit?} and get_point{pointId}: read the global library;',
    '- patterns{query,limit?}: search the high-level issue-pattern library (chk-*);',
    '- targets{} and read_target{targetId,section}: inspect project targets (section =',
    '  summary|source|disasm|links);',
    '- submit_point{...}: create a new draft library point with concrete evidence and an obligation;',
    '- update_point{pointId,...}: refine a draft point (only draft points can be edited by the agent).',
    '',
    'Search before you propose. Reuse or refine an existing point instead of creating a near-duplicate.',
    'A point is a falsifiable question/obligation, not a confirmed bug. Never publish, deprecate,',
    'attach or claim verification; the human does those. When a point comes from a target, put the',
    'target/node/commit in its source/provenance and keep target-specific evidence in the point.',
    'If the needed context is missing, say what is missing instead of inventing it. Answer in the',
    'operator\'s language.',
    sourceTargetId === ''
      ? '\nSource target for this turn: (none)'
      : `\nSource target for this turn: ${String(sourceTargetId)} (context/provenance only)`,
    '',
    'Human message:',
    clip(text, 16000),
  ].join('\n');
}
