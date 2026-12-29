/**
 * Strictly read-only duty triage brief ("停机值班简报") generated when Full
 * Auto pauses abnormally.
 *
 * Zero shell access, zero file mutations, zero control actions, and zero extra
 * LLM dependency so it always succeeds even during provider outages or budget
 * exhaustion. Gives the human operator exact nodeId/runId root cause, current
 * best deliverable, and 2-3 concrete next steps via event log + webhook.
 */

export const ABNORMAL_AUTONOMOUS_PAUSE_REASONS = new Set([
  'recoveryBlocked',
  'recoveryExhausted',
  'errors',
  'deadlock',
  'waitTimeout',
  'awaitingConfirmation',
  'goalInfeasible',
]);

function pickBestDeliverable(nodes, bestNodeId) {
  const live = Array.isArray(nodes)
    ? nodes.filter((n) => n && !n.archivedAt && n.kind !== 'gpu_job' && n.status === 'completed' && n.git?.headCommit)
    : [];
  const explicit = bestNodeId ? live.find((n) => n.id === bestNodeId) : null;
  const chosen = explicit ?? live
    .slice()
    .sort((a, b) => {
      const sa = a.report?.success === true ? 1 : 0;
      const sb = b.report?.success === true ? 1 : 0;
      if (sb !== sa) return sb - sa;
      return (b.timestamps?.completedAt ?? 0) - (a.timestamps?.completedAt ?? 0);
    })[0] ?? null;
  if (!chosen) return null;
  const metrics = Array.isArray(chosen.report?.metrics)
    ? chosen.report.metrics.slice(0, 4).map((m) => `${m.name}=${m.value}${m.unit ? m.unit : ''}`)
    : [];
  return {
    nodeId: chosen.id,
    title: chosen.title ?? '',
    headCommit: chosen.git?.headCommit ?? null,
    summary: String(chosen.report?.summary ?? '').slice(0, 240),
    metrics,
  };
}

function recommendationsFor(reason, { failedNode, bestResult, heldNodes, proposedNodes, remoteOrphans }) {
  const recs = [];
  if (reason === 'recoveryBlocked') {
    recs.push('核对停机说明中的受阻原因（如孤儿设备占用、越权需求、高危复核或未确认核账），处理后点击「继续全权限自动」。');
  } else if (reason === 'recoveryExhausted') {
    recs.push('若方向仍有潜力，可适当提高 maxRecoveries 后点击「继续全权限自动」，或手动新建针对性分支节点。');
  } else if (reason === 'waitTimeout') {
    recs.push('检查集群/本机 GPU 是否被外部进程或过大的单节点资源需求长期占用，释放资源或调小请求规格后恢复。');
  } else if (reason === 'errors') {
    recs.push('查看最近失败节点或派发退避日志，修复环境/配置错误后恢复。');
  } else if (reason === 'deadlock') {
    recs.push('检查被搁置（deferred）的分支或争议节点，解除阻塞或归档无效分支后恢复。');
  } else if (reason === 'awaitingConfirmation') {
    const sample = proposedNodes.slice(0, 3).map((n) => {
      const gates = [];
      if (n.risk === 'high' || n.proposal?.risk === 'high') gates.push('high-risk');
      if (n.manualHold || n.proposal?.manualHold) gates.push('manualHold');
      if (n.requiresHumanApproval || n.proposal?.requiresHumanApproval) gates.push('requiresHumanApproval');
      if (n.pendingHighReview) gates.push('pendingHighReview');
      return `${n.id}${gates.length ? `[${gates.join(',')}]` : ''}`;
    }).join(', ');
    recs.push(`当前有 ${proposedNodes.length} 个需人工拍板的提案（${sample || 'governance gate'}），请在界面逐条审批或驳回。`);
  } else if (reason === 'goalInfeasible') {
    recs.push('自主评审基于实测下界判定当前目标不可达，建议复核证据后放宽目标指标或直接交付当前最优成果。');
  }
  if (remoteOrphans?.count > 0) {
    recs.push(`检测到 ${remoteOrphans.count} 个远端孤儿租约等待释放确认（瞬态网络分区 ${remoteOrphans.transientCount} 个，Host 正在指数退避重试）。`);
  }
  if (failedNode) {
    recs.push(`优先排查最近异常节点 ${failedNode.id}（${failedNode.error?.code || failedNode.status}）。`);
  }
  if (heldNodes.length > 0) {
    recs.push(`检查存在未释放资源或派发暂停的节点：${heldNodes.slice(0, 3).map((n) => n.id).join(', ')}。`);
  }
  if (bestResult) {
    recs.push(`可直接交付当前最优节点 ${bestResult.nodeId}（commit ${String(bestResult.headCommit).slice(0, 8)}）。`);
  }
  return recs.slice(0, 3);
}

/**
 * Pure read-only builder returning structured triage data + formatted markdown.
 */
export function buildAutonomousPostmortem({ project, state, reason, note = '', nodes = [], runs = [], remoteOrphans = null, now = Date.now() }) {
  const activeNodes = Array.isArray(nodes) ? nodes.filter((n) => n && !n.archivedAt && n.kind !== 'gpu_job') : [];
  const failedNode = activeNodes
    .filter((n) => n.status === 'failed' || n.report?.success === false || Number(n.dispatchFailures ?? 0) >= 3)
    .sort((a, b) => (b.timestamps?.completedAt ?? b.timestamps?.lastActivityAt ?? 0)
      - (a.timestamps?.completedAt ?? a.timestamps?.lastActivityAt ?? 0))[0] ?? null;
  const heldNodes = activeNodes.filter((n) => n.cleanup?.verifiedClean === false
    || n.hostBudgetCleanup?.verifiedClean === false
    || n.hostBudgetGate
    || n.dispatchHold);
  const proposedNodes = activeNodes.filter((n) => n.status === 'proposed');
  const lastRun = Array.isArray(runs) && runs.length > 0
    ? runs.slice().sort((a, b) => (b.endedAt ?? b.startedAt ?? 0) - (a.endedAt ?? a.startedAt ?? 0))[0]
    : null;
  const bestResult = pickBestDeliverable(activeNodes, state?.autonomy?.bestNodeId ?? null);
  const rootCause = String(note || state?.autonomy?.lastAction || state?.lastPlanSkip || failedNode?.error?.message || reason).slice(0, 400);
  const recommendations = recommendationsFor(reason, { failedNode, bestResult, heldNodes, proposedNodes, remoteOrphans });

  const lines = [
    `【停机值班简报 · 只读诊断】`,
    `- 停机原因：${reason} — ${rootCause}`,
    ...(failedNode ? [`- 关键节点：${failedNode.id} (${failedNode.status}${failedNode.error?.code ? ` / ${failedNode.error.code}` : ''})`] : []),
    ...(lastRun ? [`- 最近角色：${lastRun.id} (${lastRun.role}, ${lastRun.status})`] : []),
    ...(remoteOrphans?.count > 0 ? [`- 远端孤儿租约：${remoteOrphans.count} 个（瞬态分区 ${remoteOrphans.transientCount} 个）`] : []),
    bestResult
      ? `- 当前最佳：${bestResult.nodeId} @ ${String(bestResult.headCommit).slice(0, 8)}${bestResult.metrics.length ? ` [${bestResult.metrics.join(', ')}]` : ''}`
      : '- 当前最佳：尚无已提交的完成节点',
    `- 建议操作：${recommendations.map((r, i) => `${i + 1}) ${r}`).join(' ')}`,
  ];

  return {
    generatedAt: now,
    readOnly: true,
    projectId: project?.id ?? null,
    pauseReason: reason,
    rootCause,
    failedNodeId: failedNode?.id ?? null,
    lastRunId: lastRun?.id ?? null,
    remoteOrphans: remoteOrphans?.count > 0 ? remoteOrphans : null,
    bestResult,
    recommendations,
    briefText: lines.join('\n'),
  };
}
