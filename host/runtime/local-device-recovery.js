// Cold recovery is read-only. Never kill a PID, stop a unit or create a
// runnable lease based on a journal entry. Only an exact, local DSH attempt
// with fresh process AND device evidence can use this path.
import { existsSync } from 'node:fs';
import { isDeepStrictEqual as equal } from 'node:util';
import { deviceScopePattern } from '../dispatch/device-worker.js';
import { containerOwnershipLabels, containerRuntime } from '../dispatch/local-container.js';
import { HYGON_SHOWPIDS_PARSER } from '../fleet-cleanup.js';

export function isPreEffectRestartGate(node) {
  const gate = node?.hostBudgetGate;
  const record = node?.hostBudgetReservation;
  if (!gate || !record) return false;
  const boundMatches = (record.bound?.attempt === undefined && record.bound?.sessionId === undefined)
    || (record.bound?.attempt === node.currentAttempt && record.bound?.sessionId === node.sessionId);
  return node.status === 'failed'
    && node.termination?.reconciledAfterRestart === true
    && gate.code === 'HOST_EFFECTS_UNCONFIRMED'
    && gate.attempt === node.currentAttempt
    && gate.sessionId === node.sessionId
    && record.brokerId === 'local-pool'
    && record.state === 'bound'
    && record.effectStarted === false
    && record.forAttempt === node.currentAttempt
    && record.bound?.brokerId === 'local-pool'
    && record.bound?.leaseId === node.lease?.leaseId
    && boundMatches;
}

function isValidContainerRecoveryProfile(execution, lease) {
  if (execution?.runner !== 'container') return false;
  if (typeof execution.containerImage !== 'string' || !execution.containerImage.trim()) return false;
  try {
    containerRuntime(execution);
  } catch {
    return false;
  }
  const inv = Array.isArray(lease?.physicalInventory) ? lease.physicalInventory : [];
  return inv.length > 0 && inv.every((row) => row?.kind === 'dcu');
}

export function localRecoveryCandidate(node) {
  const {lease, claim, execution, currentAttempt, sessionId, termination, hostBudgetCleanup} = node;
  const last = node.attempts?.at(-1);
  const supportedRunner = !execution?.runner || isValidContainerRecoveryProfile(execution, lease);
  return ['failed','cancelled','completed'].includes(node.status) && !node.remote && !node.admission
    && !node.sandbox && !node.sandboxGate && !node.dispatchHold && (!node.hostBudgetGate || isPreEffectRestartGate(node))
    && execution?.driver === 'dsh' && supportedRunner && !execution.sandboxProfile
    && lease?.broker === 'local-pool' && /^local-[0-9a-f]{8}$/.test(lease.leaseId)
    && claim?.broker === lease.broker && claim.leaseId === lease.leaseId && claim.decisionId
    && Number.isSafeInteger(currentAttempt) && currentAttempt > 0 && !!sessionId
    && last?.sessionId === sessionId && last.attempt === currentAttempt && last.index === currentAttempt
    && last.status === node.status && Number.isFinite(last.endedAt)
    && (hostBudgetCleanup ? hostBudgetCleanup.attempt === currentAttempt && hostBudgetCleanup.sessionId === sessionId
        && ['cleanup-pending','release-pending'].includes(hostBudgetCleanup.phase)
      : termination?.reconciledAfterRestart === true)
    && Array.isArray(lease.physicalDevices)
    && (lease.physicalDevices.length > 0
      ? equal(lease.physicalInventory?.map(d => d.index), lease.physicalDevices)
      : ((lease.physicalInventory?.length ?? 0) === 0
        && (lease.resources?.gpu ?? 0) === 0
        && (node.needs?.gpu ?? 0) === 0));
}

// Some DTK builds open all render nodes at startup. Only discount a descriptor
// if that PID is positively mapped to other cards by BOTH KFD and PCI topology.
export const LOCAL_DCU_CHECK = String.raw`import ast
${HYGON_SHOWPIDS_PARSER}
def idle(text,leased,open_pids,pci):
 try:
  if _hygon_parse(text) & leased: return False
  if not open_pids: return True
  pids=set()
  blocks=re.split(r'(?mi)^\s*PID\s*:\s*(\d+)\s*$',text)
  for pid,block in zip(blocks[1::2],blocks[2::2]):
   if int(pid) not in open_pids: continue
   fields=re.findall(r'(?mi)^\s*HCU Index\s*:\s*(\[.*?\])\s*$',block)
   buses=re.findall(r'(?mi)^\s*PCI BUS\s*:\s*(\[.*?\])\s*$',block)
   if len(fields)!=1 or len(buses)!=1: return False
   cards=_hygon_indices(fields[0]); ports=ast.literal_eval(buses[0])
   if not cards or cards & leased or not isinstance(ports,list) or len(ports)!=len(cards): return False
   if {pci(i) for i in cards}!={p.lower() for p in ports}: return False
   pids.add(int(pid))
  return open_pids <= pids
 except (ValueError,SyntaxError,TypeError,AttributeError): return False
`;

// Fixed arguments only, running outside the checkout. Scope absence alone is
// insufficient: a detached process can leave the original cwd or keep an open
// render descriptor. Fail closed on inaccessible procfs or ambiguous SMI data.
const PROBE = String.raw`import os,sys,subprocess,json,stat
${LOCAL_DCU_CHECK}
lease,pattern,worktree,inventory,allow_missing=sys.argv[1:]
worktree_exists=bool(worktree) and os.path.exists(worktree)
if os.geteuid()!=0: sys.exit(2)
if worktree_exists:
 if os.path.realpath(worktree)!=worktree or not os.path.isdir(worktree): sys.exit(2)
elif allow_missing!='1':
 sys.exit(2)
devices=json.loads(inventory)
indices={d['index'] for d in devices}
rdevs={d['rdev'] for d in devices}
for d in devices:
 s=os.stat(d['file'],follow_symlinks=False)
 if not stat.S_ISCHR(s.st_mode) or s.st_rdev!=d['rdev']: sys.exit(2)
def run(argv):
 result=subprocess.run(argv,stdin=subprocess.DEVNULL,capture_output=True,timeout=6,env={'PATH':'/usr/sbin:/usr/bin:/sbin:/bin','LC_ALL':'C'})
 if result.returncode or result.stderr.strip(): sys.exit(3)
 return result.stdout.decode().strip()
if pattern and run(['/usr/bin/systemctl','--system','list-units','--all','--plain','--full','--no-pager','--no-legend',pattern]): sys.exit(4)
open_pids=set()
for p in os.scandir('/proc'):
 if not p.name.isdigit(): continue
 if worktree_exists:
  try:
   cwd=os.readlink(p.path+'/cwd')
   if cwd==worktree or cwd.startswith(worktree+'/'): sys.exit(5)
  except (ProcessLookupError,FileNotFoundError): pass
 if rdevs:
  try:
   with os.scandir(p.path+'/fd') as files:
    for fd in files:
     try: s=os.stat(fd.path)
     except (ProcessLookupError,FileNotFoundError): continue
     if stat.S_ISCHR(s.st_mode) and s.st_rdev in rdevs: open_pids.add(int(p.name))
  except (ProcessLookupError,FileNotFoundError): pass
if devices:
 if all(d['kind']=='dcu' for d in devices):
  smi='/opt/hyhal/bin/hy-smi' if devices[0].get('hygon') else '/opt/rocm/bin/rocm-smi'
  def pci(i): return os.path.basename(os.path.realpath('/sys/class/drm/renderD'+str(i+128)+'/device')).lower()
  if not idle(run([smi,'--showpids']),indices,open_pids,pci): sys.exit(7)
 elif all(d['kind']=='nvidia' for d in devices):
  if open_pids: sys.exit(6)
  for d in devices:
   if run(['/usr/bin/nvidia-smi','-i',str(d['index']),'--query-compute-apps=pid','--format=csv,noheader,nounits']): sys.exit(7)
 else: sys.exit(8)
print(lease)`;

async function verifyNoOwnedContainers(ctx, node, signal) {
  let runtime;
  let labels;
  try {
    runtime = containerRuntime(node.execution);
    labels = containerOwnershipLabels({
      projectId: node.projectId,
      nodeId: node.id,
      attempt: node.currentAttempt,
      sessionId: node.sessionId,
      leaseId: node.lease?.leaseId,
    });
  } catch {
    return false;
  }
  const filterArgs = labels.flatMap((label) => ['--filter', `label=${label}`]);
  const handle = ctx.subprocess.spawn({
    argv: [`/usr/bin/${runtime}`, 'ps', '-aq', ...filterArgs],
    cwd: '/',
    signal,
    graceMs: 500,
    stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 2048 } },
  });
  const exit = await handle.done;
  const out = handle.collected.stdout?.readFrom(0);
  const err = handle.collected.stderr?.readFrom(0);
  return exit.exitCode === 0 && !exit.signal && !signal.aborted
    && Boolean(out && err && !out.lossy && !out.truncated && !err.lossy && !err.truncated)
    && out.text.trim() === '' && err.text.trim() === '';
}

export async function inspectLocalDevice(ctx, node) {
  const {lease,sessionId} = node;
  const jobs = ctx.get?.('jobs');
  const busy = () => jobs?.list(sessionId).some(job => job.owner === sessionId && ['running','stopping'].includes(job.status));
  const held = {verifiedClean:false,code:'LOCAL_DEVICE_UNCONFIRMED'};
  if (process.platform !== 'linux' || busy()) return held;
  const isContainer = node.execution?.runner === 'container';
  const pattern = isContainer ? '' : deviceScopePattern(lease.deviceScopeId);
  const signal = AbortSignal.timeout(16000);
  if (isContainer) {
    const containersGone = await verifyNoOwnedContainers(ctx, node, signal);
    if (!containersGone || busy()) return held;
  }
  const worktreePath = node.git?.worktreePath ?? '';
  const allowMissing = isPreEffectRestartGate(node) && (!worktreePath || !existsSync(worktreePath)) ? '1' : '0';
  const inventory = Array.isArray(lease.physicalInventory) ? lease.physicalInventory : [];
  const handle = ctx.subprocess.spawn({argv:['/usr/bin/python3','-I','-B','-c',PROBE,lease.leaseId,pattern,
    worktreePath,JSON.stringify(inventory),allowMissing],cwd:'/',signal,graceMs:500,
    stdio:{stdin:'ignore',stdout:{maxBytes:1024},stderr:{maxBytes:2048}}});
  const exit = await handle.done;
  const out = handle.collected.stdout?.readFrom(0), err = handle.collected.stderr?.readFrom(0);
  if (exit.exitCode !== 0 || exit.signal || signal.aborted || !out || !err || out.lossy || out.truncated
    || err.lossy || err.truncated || err.text.trim() || out.text.trim() !== lease.leaseId || busy()) return held;
  return {verifiedClean:true,at:Date.now(),gpuFreed:true,leftover:[],
    deviceRecovery:{leaseId:lease.leaseId,physicalDevices:lease.physicalDevices,scope:pattern || 'container-labels',attempt:node.currentAttempt}};
}
