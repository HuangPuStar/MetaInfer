/**
 * The exact prompt sent to the model when answering a question.
 *
 * Kept in one place so the preview endpoint and the real answer pass cannot drift.
 */
export function buildAnswerPrompt(store, projectId, question) {
  const messages = Array.isArray(question?.messages) ? question.messages.slice(-12) : [];
  const anchorIds = Array.isArray(question?.anchors?.nodes) ? question.anchors.nodes : [];
  const anchors = anchorIds
    .map((nodeId) => store.getNode(projectId, nodeId))
    .filter((node) => node !== undefined)
    .slice(0, 6)
    .map((node) => `- ${node.id} [${node.status}] ${node.title ?? ''}: ${String(node.report?.summary ?? node.reportText ?? '').slice(0, 400)}`);
  const thread = messages.map((message) => `${message.role === 'agent' ? 'Expert' : 'Operator'}: ${String(message.text ?? '').slice(0, 1200)}`);
  // Conversations attached under this question are context too.
  const children = store.listQuestions(projectId)
    .filter((row) => String(row.id) !== String(question?.id)
      && Array.isArray(row.anchors?.refs) && row.anchors.refs.map(String).includes(String(question?.id)))
    .slice(0, 6)
    .map((row) => {
      const childMessages = Array.isArray(row.messages) ? row.messages.slice(-6) : [];
      const lines = childMessages.map((message) => `${message.role === 'agent' ? 'Expert' : 'Operator'}: ${String(message.text ?? '').slice(0, 600)}`);
      if (row.answer !== undefined && typeof row.answer?.text === 'string') lines.push('Answer: ' + row.answer.text.slice(0, 600));
      return `- ${row.id} ${String(row.text ?? '').slice(0, 200)}\n  ${lines.join('\n  ')}`;
    });
  const clusters = Array.isArray(question?.anchors?.clusters) ? question.anchors.clusters : [];
  const clusterLines = clusters.slice(0, 6).map((clusterId) => {
    const collection = store.getCollection(projectId, clusterId);
    if (collection === undefined) return null;
    const memberIds = Array.isArray(collection.members) ? collection.members.filter((member) => member.type === 'node').map((member) => member.id) : [];
    const titles = memberIds.slice(0, 8).map((nodeId) => {
      const node = store.getNode(projectId, nodeId);
      return node === undefined ? nodeId : `${nodeId} ${String(node.title ?? '').slice(0, 80)}`;
    });
    return `- ${clusterId} ${String(collection.name ?? '')} (${memberIds.length} nodes): ${titles.join('; ').slice(0, 600)}`;
  }).filter((line) => line !== null);
  return [
    'You are answering an operator in a research DAG tool. Answer from the evidence below; if it is insufficient, say what is missing.',
    'The conversation so far:',
    thread.length > 0 ? thread.join('\n') : '(empty)',
    '',
    'Anchored nodes:',
    anchors.length > 0 ? anchors.join('\n') : '(none)',
    '',
    'Anchored clusters:',
    clusterLines.length > 0 ? clusterLines.join('\n') : '(none)',
    '',
    'Sub-conversations attached under this question (their content is part of the context):',
    children.length > 0 ? children.join('\n') : '(none)',
    '',
    'Answer the LAST operator message. Return JSON: {"answer": string (<= 800 chars), "evidence": [{"kind":"node"|"commit"|"report","ref": string,"note": string}]}',
  ].join('\n');
}
