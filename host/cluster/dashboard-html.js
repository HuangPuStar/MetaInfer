/**
 * Embedded cluster coordinator HTML dashboard renderer (XSS-hardened).
 */
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function safeInlineJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function renderDashboardHtml({ clusterId, coordinatorId, url }) {
  const injected = safeInlineJson({ clusterId, coordinatorId, url });
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>MetaInfer GPU Cluster · ${escapeHtml(clusterId)}</title>
<style>
  :root { color-scheme: dark; --bg:#0f1115; --panel:#171a21; --line:#2a2f3a; --text:#e6e8ee; --muted:#98a0ad; --accent:#7aa2f7; --ok:#7bd88f; --warn:#f6c177; --bad:#f07178; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font:14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif; }
  header { padding:18px 24px; border-bottom:1px solid var(--line); display:flex; gap:16px; align-items:baseline; flex-wrap:wrap; }
  h1 { font-size:18px; margin:0; }
  .muted { color:var(--muted); font-size:12px; }
  .device-list { display:flex; flex-direction:column; gap:2px; }
  .device-row { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px; white-space:nowrap; }
  main { padding:20px 24px; display:grid; gap:18px; }
  section { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:14px 16px; }
  h2 { font-size:14px; margin:0 0 10px; color:var(--accent); font-weight:600; }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  th,td { text-align:left; padding:6px 8px; border-bottom:1px solid var(--line); white-space:nowrap; }
  th { color:var(--muted); font-weight:500; }
  .chips { display:flex; gap:10px; flex-wrap:wrap; }
  .chip { border:1px solid var(--line); border-radius:999px; padding:4px 10px; font-size:12px; color:var(--muted); }
  .chip b { color:var(--text); font-weight:600; }
  .ok { color:var(--ok); } .warn { color:var(--warn); } .bad { color:var(--bad); }
  #err { display:none; margin:0 24px; padding:10px 14px; border:1px solid var(--bad); border-radius:8px; color:var(--bad); }
  form { display:flex; gap:8px; padding:0 24px 12px; }
  input { flex:1; max-width:520px; background:#0c0e13; color:var(--text); border:1px solid var(--line); border-radius:6px; padding:8px 10px; }
  button { background:var(--accent); color:#0b1020; border:0; border-radius:6px; padding:8px 14px; font-weight:600; cursor:pointer; }
</style>
</head>
<body>
<header>
  <h1>MetaInfer GPU Cluster</h1>
  <span class="muted" id="meta"></span>
  <span class="muted" id="stamp"></span>
</header>
<div id="err"></div>
<form id="token-form"><input id="token" placeholder="cluster token" autocomplete="off" /><button type="submit">连接</button></form>
<main>
  <section><h2>总览</h2><div class="chips" id="pools"><span class="muted">等待数据…</span></div></section>
  <section><h2>机器 / GPU</h2><table><thead><tr><th>机器</th><th>在线</th><th>实例</th><th>设备</th></tr></thead><tbody id="machines"></tbody></table></section>
  <section><h2>租约（Leases）</h2><table><thead><tr><th>Lease</th><th>项目 / 节点</th><th>用户</th><th>机器</th><th>设备</th><th>到期</th></tr></thead><tbody id="leases"></tbody></table></section>
  <section><h2>排队（Queue）</h2><table><thead><tr><th>#</th><th>项目 / 节点</th><th>用户</th><th>机器</th><th>卡数</th><th>已等待</th></tr></thead><tbody id="queue"></tbody></table></section>
  <section><h2>用量（GPU-秒）</h2><table><thead><tr><th>用户</th><th>项目</th><th>GPU-秒</th><th>租约次数</th></tr></thead><tbody id="usage"></tbody></table></section>
</main>
<script>
  const FIXED = ${injected};
  const $ = (id) => document.getElementById(id);
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
  function token() {
    const fromUrl = new URLSearchParams(location.search).get('token');
    if (fromUrl) { localStorage.setItem('dsh-cluster-token', fromUrl); return fromUrl; }
    return localStorage.getItem('dsh-cluster-token') ?? '';
  }
  $('token').value = token();
  $('meta').textContent = 'cluster ' + FIXED.clusterId + ' · coordinator ' + FIXED.coordinatorId + ' · ' + FIXED.url;
  $('token-form').addEventListener('submit', (event) => {
    event.preventDefault();
    localStorage.setItem('dsh-cluster-token', $('token').value.trim());
    window.location.search = '?token=' + encodeURIComponent($('token').value.trim());
  });
  function row(cells) {
    return '<tr>' + cells.map((cell) => '<td>' + (cell && typeof cell === 'object' && typeof cell.html === 'string' ? cell.html : esc(cell)) + '</td>').join('') + '</tr>';
  }
  async function refresh() {
    const t = token();
    if (!t) { $('err').style.display = 'block'; $('err').textContent = '需要 cluster token：填写后点“连接”。'; return; }
    try {
      const response = await fetch('/v1/status', { headers: { authorization: 'Bearer ' + t } });
      const body = await response.json().catch(() => null);
      if (!response.ok || !body?.ok) throw new Error(body?.error?.code || ('HTTP ' + response.status));
      const data = body.data;
      $('err').style.display = 'none';
      const gpu = data.pools?.gpu ?? { total: 0, used: 0, free: 0 };
      $('pools').innerHTML =
        '<span class="chip">GPU 总卡 <b>' + gpu.total + '</b></span>' +
        '<span class="chip">已租 <b>' + gpu.used + '</b></span>' +
        '<span class="chip">空闲 <b class="' + (gpu.free > 0 ? 'ok' : 'bad') + '">' + gpu.free + '</b></span>' +
        '<span class="chip">队列 <b>' + (data.queue?.length ?? 0) + '</b></span>' +
        '<span class="chip">机器 <b>' + (data.machines?.length ?? 0) + '</b></span>';
      $('machines').innerHTML = (data.machines ?? []).map((machine) => {
        const devices = machine.devices ?? [];
        const deviceCell = devices.length === 0
          ? '<span class="muted">—</span>'
          : '<div class="device-list">' + devices.map((device) => '<div class="device-row">'
            + esc(device.id) + ' · ' + esc(device.model) + (device.memoryMiB ? ' · ' + esc(device.memoryMiB) + 'MiB' : '')
            + '</div>').join('') + '</div>';
        return row([
          machine.machineId,
          machine.online ? 'online' : 'offline',
          (machine.instances ?? []).join(', '),
          { html: deviceCell },
        ]);
      }).join('') || '<tr><td colspan="4" class="muted">没有注册机器</td></tr>';
      const now = Date.now();
      $('leases').innerHTML = (data.leases ?? []).map((lease) => row([
        lease.leaseId,
        (lease.projectId ?? '-') + ' / ' + (lease.nodeId ?? '-'),
        lease.userId ?? '-',
        lease.machineId,
        (lease.deviceIds ?? []).join(', '),
        Math.max(0, Math.round(((lease.expiresAt ?? now) - now) / 1000)) + 's',
      ])).join('') || '<tr><td colspan="6" class="muted">没有活跃租约</td></tr>';
      $('queue').innerHTML = (data.queue ?? []).map((item) => row([
        item.position,
        (item.projectId ?? '-') + ' / ' + (item.nodeId ?? '-'),
        item.userId ?? '-',
        item.machineId,
        item.amount,
        Math.round((item.waitedMs ?? 0) / 1000) + 's',
      ])).join('') || '<tr><td colspan="6" class="muted">队列为空</td></tr>';
      $('usage').innerHTML = (data.usage ?? []).map((item) => row([
        item.userId ?? '-', item.projectId ?? '-', Math.round(item.gpuSeconds ?? 0), item.leases ?? 0,
      ])).join('') || '<tr><td colspan="4" class="muted">暂无用量</td></tr>';
      $('stamp').textContent = '更新于 ' + new Date().toLocaleTimeString();
    } catch (error) {
      $('err').style.display = 'block';
      $('err').textContent = '连接失败：' + (error?.message || error);
    }
  }
  refresh();
  setInterval(refresh, 3000);
</script>
</body>
</html>`;
}
