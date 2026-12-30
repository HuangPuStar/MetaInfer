/**
 * Prompt used for one question turn.
 *
 * Deliberately small: the model gets ids, a tool contract and the operator text —
 * never pre-assembled node contents. It must explore the DAG itself through the
 * `lab_explore` tool, which keeps context and cache use bounded.
 */

export const QUESTION_SYSTEM_PROMPT = [
  'You answer questions about a research DAG (experiments, clusters, conversations).',
  'Do NOT assume node contents. Use the `lab_explore` tool to look things up:',
  '  node_get{ids:[...]}, node_search{text?,status?,tag?,parentId?,limit?,cursor?},',
  '  node_expand{ids:[...],depth?:1|2,direction?:both|up|down} (local subgraph in one call),',
  '  cluster_get{ids:[...],includeMembers?}, commit_get{commits:[...]},',
  '  question_get{ids:[...]} (includes parent/children), question_tree{id?,depth?} for the conversation hierarchy,',
  '  question_search{text?,status?,limit?,cursor?}.',
  'Hierarchy rules: a child conversation references its parent through anchors.refs; a question\'s',
  'anchors.nodes are DAG nodes and anchors.clusters are clusters. To draw or reason about the',
  'conversation tree, call question_tree — never infer children from anchors.',
  'Batch aggressively: resolve several ids or a whole neighbourhood per call instead of',
  'one id per round trip. Watch returned/truncated/nextCursor fields and keep limits small.',
  'Start from the anchor ids in the turn. Fetch only what the question needs, then answer.',
  'Answer in the operator\'s language, concise and concrete, citing node ids where useful.',
  'If the evidence is insufficient, say what is missing instead of inventing.',
].join('\n');

/** The exact user message sent for the next turn (session history is kept by the agent). */
export function buildQuestionTurnPrompt(projectId, question, text) {
  const anchors = Array.isArray(question?.anchors?.nodes) ? question.anchors.nodes.map(String) : [];
  const clusters = Array.isArray(question?.anchors?.clusters) ? question.anchors.clusters.map(String) : [];
  const refs = Array.isArray(question?.anchors?.refs) ? question.anchors.refs.map(String) : [];
  const lines = [
    `Project: ${projectId}`,
    `Question: ${String(question?.id ?? 'new')}`,
    `Anchor nodes: ${anchors.length === 0 ? '(none)' : anchors.join(', ')}`,
    `Anchor clusters: ${clusters.length === 0 ? '(none)' : clusters.join(', ')}`,
    `Referenced questions: ${refs.length === 0 ? '(none)' : refs.join(', ')}`,
    '',
    'Operator message:',
    String(text ?? '').trim(),
  ];
  return lines.join('\n');
}
