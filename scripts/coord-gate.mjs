#!/usr/bin/env node
/**
 * coord-gate — 把"维护员纪律"变成硬门禁。
 *
 * 用法：
 *   node scripts/coord-gate.mjs --run run.json      # 校验一次派发/交付记录
 *   node scripts/coord-gate.mjs --self-test         # 跑内置用例
 *
 * run.json 形如：
 * {
 *   "task": "fix-avatar-upload",
 *   "base": "<commit sha>",
 *   "executor": { "agentId": "agt_...", "sessionId": "..." },
 *   "verifier": { "agentId": "agt_...", "verdict": "PASS", "evidence": [{"cmd":"...","out":"..."}], "reverseCheck": true },
 *   "tasks": [{ "id": "a", "scope": ["src/a/**"] }, { "id": "b", "scope": ["src/b/**"] }],
 *   "changedFiles": ["src/a/x.ts"],
 *   "commits": ["<sha>"],
 *   "pushed": false
 * }
 *
 * 退出码：0 通过；1 拒绝（stdout 给出未通过项）。
 */
import { readFileSync } from 'node:fs';

const EXIT_PASS = 0;
const EXIT_REJECT = 1;

/** glob → RegExp：支持 **、* 与字面量。 */
export function globToRegExp(glob) {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '.*');
  return new RegExp(`^${escaped}$`);
}
export function normalizePath(file) {
  const raw = String(file);
  const parts = [];
  for (const seg of raw.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (!parts.length) return null;      // 逃出根，直接非法
      parts.pop();
      return null;                          // 含 .. 一律拒绝：合法交付不应出现
    }
    parts.push(seg);
  }
  return parts.join('/');
}
export function inScope(file, scopes) {
  return scopes.some((s) => globToRegExp(s).test(file));
}

/** 返回 {ok, failures:[{code,detail}]}。纯函数，便于测试。 */
export function evaluate(run) {
  const failures = [];
  const fail = (code, detail) => failures.push({ code, detail });

  if (!run || typeof run !== 'object') return { ok: false, failures: [{ code: 'S1', detail: 'run.json 不是对象' }] };
  if (typeof run.task !== 'string' || !run.task.trim()) fail('S1', 'task 缺失');
  if (typeof run.base !== 'string' || !/^[0-9a-f]{7,40}$/.test(run.base)) fail('S1', 'base 不是合法 commit sha');

  const tasks = Array.isArray(run.tasks) ? run.tasks : [];
  // S2：同一批次内写作用域两两不相交
  for (let i = 0; i < tasks.length; i += 1) {
    for (let j = i + 1; j < tasks.length; j += 1) {
      const a = tasks[i]?.scope ?? [];
      const b = tasks[j]?.scope ?? [];
      for (const sa of a) {
        for (const sb of b) {
          const probe = sa.replace(/\*\*?/g, 'x');
          if (inScope(probe, [sb]) || inScope(sb.replace(/\*\*?/g, 'x'), [sa])) {
            fail('S2', `作用域重叠：${tasks[i]?.id}(${sa}) 与 ${tasks[j]?.id}(${sb})`);
          }
        }
      }
    }
  }

  // S4：改动文件必须落在声明作用域内
  const allScopes = tasks.flatMap((t) => t?.scope ?? []);
  const rawChanged = Array.isArray(run.changedFiles) ? run.changedFiles : [];
  if (!allScopes.length) fail('S4', '没有任何 tasks[].scope，无法判定越界');
  if (!rawChanged.length && run.noChange !== true) fail('S4', '没有改动也没有声明 noChange=true');
  const changed = [];
  for (const file of rawChanged) {
    if (typeof file !== 'string' || !file) { fail('S4', 'changedFiles 含非字符串或空值'); continue; }
    const norm = normalizePath(file);
    if (norm === null) { fail('S4', `非法路径（含 .. 或逃出根）：${file}`); continue; }
    changed.push(norm);
    if (!inScope(norm, allScopes)) fail('S4', `越界改动：${file}`);
  }
  if (changed.length && !(Array.isArray(run.commits) && run.commits.length)) {
    fail('S4', '有改动但没有 commit（应提交后再交付）');
  }

  // S5：独立验收
  const ex = run.executor ?? {};
  const ve = run.verifier ?? {};
  if (!ve || typeof ve !== 'object') fail('S5', '缺少 verifier 记录');
  else {
    if (!ve.agentId) fail('S5', 'verifier.agentId 缺失');
    else if (ex.agentId && ve.agentId === ex.agentId) fail('S5', '执行者与验收者是同一个 agent');
    if (!['PASS', 'FAIL', 'PARTIAL'].includes(ve.verdict)) fail('S5', 'verdict 必须是 PASS/FAIL/PARTIAL');
    const evidence = Array.isArray(ve.evidence) ? ve.evidence : [];
    if (!evidence.length) fail('S5', '验收没有证据（命令输出/探针值）');
    for (const e of evidence) {
      if (!e || typeof e.cmd !== 'string' || typeof e.out !== 'string' || !e.out.trim()) {
        fail('S5', '证据条目必须含非空 cmd 与 out');
      }
    }
    if (ve.reverseCheck !== true) fail('S5', '缺少反向下拉（去掉修复必须能复现缺陷）');
    if (ve.verdict !== 'PASS') fail('S5', `验收结论为 ${ve.verdict}，不能作为交付`);
  }

  // S6：不许 push
  if (run.pushed === true) fail('S6', '记录显示已 push；交付流程禁止 push');

  return { ok: failures.length === 0, failures };
}

function selfTest() {
  const ok = {
    task: 'demo', base: 'a135bab',
    executor: { agentId: 'agt_a' },
    verifier: { agentId: 'agt_b', verdict: 'PASS', reverseCheck: true, evidence: [{ cmd: 'node --test', out: 'ok 1..3' }] },
    tasks: [{ id: 'a', scope: ['src/a/**'] }],
    changedFiles: ['src/a/x.ts'], commits: ['deadbee'], pushed: false,
  };
  const cases = [
    ['通过', ok, true],
    ['越界', { ...ok, changedFiles: ['src/b/y.ts'] }, false],
    ['同人验收', { ...ok, verifier: { ...ok.verifier, agentId: 'agt_a' } }, false],
    ['无证据', { ...ok, verifier: { ...ok.verifier, evidence: [] } }, false],
    ['无反向', { ...ok, verifier: { ...ok.verifier, reverseCheck: false } }, false],
    ['push 了', { ...ok, pushed: true }, false],
    ['作用域重叠', { ...ok, tasks: [{ id: 'a', scope: ['src/**'] }, { id: 'b', scope: ['src/a/**'] }], changedFiles: ['src/a/x.ts'] }, false],
    ['路径穿越', { ...ok, changedFiles: ['src/a/../b/x.ts'] }, false],
    ['空交付', { ...ok, changedFiles: [], commits: [] }, false],
  ];
  let bad = 0;
  for (const [name, run, expect] of cases) {
    const r = evaluate(run);
    const pass = r.ok === expect;
    if (!pass) bad += 1;
    console.log(`${pass ? 'ok  ' : 'FAIL'} ${name} → ${r.ok ? 'PASS' : r.failures.map((f) => f.code).join(',')}`);
  }
  process.exit(bad ? 1 : 0);
}

const argv = process.argv.slice(2);
if (argv.includes('--self-test')) selfTest();
else {
  const i = argv.indexOf('--run');
  const file = i >= 0 ? argv[i + 1] : null;
  if (!file) {
    console.error('usage: node scripts/coord-gate.mjs --run run.json | --self-test');
    process.exit(2);
  }
  let run;
  try { run = JSON.parse(readFileSync(file, 'utf8')); }
  catch (e) { console.error(`run.json 读取失败：${e.message}`); process.exit(EXIT_REJECT); }
  const result = evaluate(run);
  if (result.ok) { console.log('GATE PASS'); process.exit(EXIT_PASS); }
  console.log('GATE REJECT');
  for (const f of result.failures) console.log(`- [${f.code}] ${f.detail}`);
  process.exit(EXIT_REJECT);
}
