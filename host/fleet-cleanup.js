/** A local SSH exit is not proof of remote cleanup. Recheck the machine
 * from the current administrator inventory, never a worker-written script. */
import { isDeepStrictEqual } from 'node:util';
import { reportFault } from './observability/faults.js';

// Executed by the authenticated machine administrator, not a task container.
// Do not print process details or environment. A failed probe is not 'free'.
const PROCESS_CHECK = `import os,subprocess,sys
assert os.geteuid()==0
lease=sys.argv[1]
marker=('DSHEX_LEASE_ID='+lease).encode()
for entry in os.scandir('/proc'):
 if not entry.name.isdigit(): continue
 try:
  with open(entry.path+'/environ','rb') as f:
   data=f.read(4194305)
   if len(data)>4194304 or marker in data.split(b'\\0'): sys.exit(2)
 except (FileNotFoundError,ProcessLookupError): pass`;
const REMOTE_CONFIRM = `${PROCESS_CHECK}
for device in sys.argv[2:]:
 result=subprocess.run(['nvidia-smi','-i',device,'--query-compute-apps=pid','--format=csv,noheader,nounits'],capture_output=True,timeout=6)
 if result.returncode or result.stdout.strip() or result.stderr.strip(): sys.exit(3)
print(lease)`;
// Hygon DCU hosts report PIDs per card through hy-smi/rocm-smi. The output must
// carry an explicit listing header and every device index must parse; empty,
// truncated, or authority-free output is never proof that a leased card is free.
// Exported so tests can exercise the parser on fixture text without a device.
export const HYGON_SHOWPIDS_PARSER = String.raw`import re
def _hygon_indices(value):
 value=value.strip()
 if value=='[]': return set()
 if value.startswith('[') and value.endswith(']'): value=value[1:-1]
 value=value.replace("'",'').replace('"','').strip()
 if not value: raise ValueError('empty HCU index')
 parts=[part for part in re.split(r'[\s,]+',value) if part]
 if not parts or not all(part.isdigit() for part in parts): raise ValueError('bad HCU index')
 return {int(part) for part in parts}

def _hygon_parse_blocks(lines):
 found=set(); pid=None; devices=None; empty_index=False; pci_empty=False; vram_zero=False
 def _flush():
  if pid is None: return
  if devices is not None:
   found.update(devices)
  elif empty_index and pci_empty and vram_zero:
   return
  else:
   raise ValueError('PID without device index')
 for line in lines:
  if re.fullmatch(r'[|+=:\s-]+',line): continue
  match=re.fullmatch(r'PID\s*:\s*(\d+)',line,re.I)
  if match:
   _flush()
   pid=match.group(1); devices=None; empty_index=False; pci_empty=False; vram_zero=False
   continue
  if pid is None: raise ValueError('unexpected line before PID')
  if re.match(r'^GPUID\s*:',line,re.I): continue
  match=re.match(r'^(?:HCU|GPU)\s*(?:Index|ID|\(s\))\s*:\s*(.*)$',line,re.I)
  if match:
   raw=match.group(1).strip()
   if not raw:
    empty_index=True
   else:
    if devices is None: devices=set()
    devices.update(_hygon_indices(raw))
   continue
  m_pci=re.match(r'^PCI\s+BUS\s*:\s*(.*)$',line,re.I)
  if m_pci:
   if not m_pci.group(1).strip() or m_pci.group(1).strip()=='[]': pci_empty=True
   continue
  m_vram=re.match(r'^VRAM\s+USED\s*\(MiB\)\s*:\s*(.*)$',line,re.I)
  if m_vram:
   if m_vram.group(1).strip()=='0': vram_zero=True
   continue
  if re.fullmatch(r'[A-Za-z][A-Za-z0-9 ()\[\]_.%/-]*\s*:.*',line): continue
  raise ValueError('unexpected process line')
 _flush()
 return found

def _hygon_fields(line):
 if '|' in line:
  return [part.strip() for part in line.strip().strip('|').split('|')],True
 parts=re.split(r'\s{2,}',line.strip())
 if len(parts)>1: return parts,True
 return line.split(),False

def _hygon_device_header(name):
 return re.fullmatch(r'(?:HCU|GPU)\s*(?:Index|ID|\(s\))',name,re.I) is not None

def _hygon_parse_table(lines):
 start=None; names=None; pid_col=None; dev_col=None
 for index,line in enumerate(lines):
  if re.fullmatch(r'[|+=:\s-]+',line): continue
  candidate=line.strip().strip('|= ').strip()
  match=re.search(r'\bPID\b',candidate,re.I)
  if not match: raise ValueError('missing table header')
  fields,fixed=_hygon_fields(candidate[match.start():])
  names=[re.sub(r'\s+',' ',part.strip()) for part in fields]
  pids=[i for i,name in enumerate(names) if re.fullmatch(r'PID',name,re.I)]
  devs=[i for i,name in enumerate(names) if _hygon_device_header(name)]
  if not pids or not devs: continue
  if not fixed: continue
  start=index+1; pid_col=pids[0]; dev_col=devs[0]
  break
 if start is None: raise ValueError('missing table header')
 found=set()
 for line in lines[start:]:
  if re.fullmatch(r'[|+=:\s-]+',line): continue
  fields,fixed=_hygon_fields(line)
  if len(fields)!=len(names): raise ValueError('table column mismatch')
  if not re.fullmatch(r'\d+',fields[pid_col].strip()): raise ValueError('bad PID row')
  value=fields[dev_col].strip()
  if not value: raise ValueError('missing device index')
  found.update(_hygon_indices(value))
 return found

def _hygon_parse(text):
 text=re.sub(r'\x1b\[[0-9;]*[A-Za-z]','',text)
 lines=[line.strip() for line in text.splitlines() if line.strip() and not re.fullmatch(r'=+\s*(?:System Management Interface|End of SMI Log)?\s*=+',line.strip())]
 if not lines: raise ValueError('empty showpids output')
 if lines==['No KFD PIDs currently running!']: return set()
 if re.fullmatch(r'PIDs? for KFD processes?:?',lines[0],re.I):
  return _hygon_parse_blocks(lines[1:])
 return _hygon_parse_table(lines)
`;

const REMOTE_CONFIRM_HYGON = String.raw`${PROCESS_CHECK}
import glob,shutil
${HYGON_SHOWPIDS_PARSER}
def _hygon_candidates():
 paths=[]
 for pattern in ('/opt/dtk-*/.hyhal/bin/hy-smi','/opt/dtk-*/bin/hy-smi','/opt/dtk-*/hyhal/bin/hy-smi'):
  paths.extend(sorted(glob.glob(pattern),reverse=True))
 which=shutil.which('hy-smi')
 if which: paths.append(which)
 paths.extend(('/usr/bin/hy-smi','/opt/hyhal/bin/hy-smi','/opt/rocm/bin/rocm-smi','rocm-smi'))
 seen=set()
 out=[]
 for path in paths:
  if path not in seen:
   seen.add(path)
   out.append(path)
 return out
result=None
for exe in _hygon_candidates():
 try:
  result=subprocess.run([exe,'--showpids'],capture_output=True,timeout=8)
 except FileNotFoundError:
  continue
 except (OSError,subprocess.SubprocessError):
  sys.exit(4)
 break
if result is None or result.returncode or result.stderr.strip(): sys.exit(4)
text=re.sub(r'\x1b\[[0-9;]*[A-Za-z]','',result.stdout.decode('utf-8','replace'))
leased={int(arg) for arg in sys.argv[2:]}
try:
 found=_hygon_parse(text)
except ValueError:
 sys.exit(5)
if found & leased: sys.exit(3)
print(lease)`;
const quote = text => "'" + text.replaceAll("'", "'\\''") + "'";

function isHygonFleetMachine(machine, group) {
  const leasedModels = (group.deviceIds ?? [])
    .map((id) => machine?.devices?.find(d => `${group.machineId}:${d.id}` === id || d.id === id)?.model ?? '');
  const deviceModels = (machine?.devices ?? []).map(d => d?.model ?? '');
  const model = typeof machine?.model === 'string' ? machine.model : '';
  const text = leasedModels.concat(deviceModels, [model], Object.values(machine?.labels ?? {})).join(' ');
  return /(?:^|[^a-z0-9])(?:hygon|hcu|dcu|dtk|k100|z100|bw(?:\d{2,4})?)(?:$|[^a-z0-9])/i.test(text);
}
export function createFleetVerifier({ctx,cluster,readNode}) {
  return async (projectId,nodeId,lease) => {
    const denied = { verifiedClean:false };
    const current = () => {
      const n = readNode(projectId,nodeId);
      return n && (!n.remote || n.remote.leaseId === lease.leaseId) && isDeepStrictEqual(n.lease, lease)
        && cluster?.enabled && !cluster.isReconfiguring?.() && !cluster.isBlocked?.();
    };
    if (!/^lease-[\w-]+$/.test(lease?.leaseId) || lease.placement !== 'fleet'
      || lease.projectId !== projectId || lease.nodeId !== nodeId || !current()) return denied;
    const initialNode = readNode(projectId, nodeId);
    if (!initialNode?.remote) {
      // Failed/terminated before node/remote_prepared: no remote fleet bundle or worker was started.
      return { verifiedClean: true, leaseId: lease.leaseId };
    }
    if (!lease.machines?.length) return denied;
    const machines = cluster.getFleetMachines();
    try {
      for (const group of lease.machines) {
        if (!current() || !group.deviceIds?.length) return denied;
        const machine = machines.find(m => m.machineId === group.machineId);
        const ssh = machine?.ssh;
        if (!ssh?.host || !ssh.user) return denied;
        const hygon = isHygonFleetMachine(machine, group);
        const ids = [];
        for (const id of group.deviceIds) {
          const known = machine.devices?.find(d => `${group.machineId}:${d.id}` === id || d.id === id);
          if (hygon && !known) return denied;
          let local = known?.localId;
          if (local === undefined || local === null || String(local).trim() === '') {
            if (hygon) return denied;
            local = id.slice(group.machineId.length + 1);
          }
          local = String(local).trim().replace(/^gpu(\d+)$/, '$1');
          if (!local) return denied;
          ids.push(local);
        }
        const accepted = hygon ? /^\d+$/ : /^(?:\d+|GPU-[\da-fA-F-]+)$/;
        if (!ids.every(id => accepted.test(id)) || new Set(ids).size !== ids.length) return denied;
        const probe = hygon ? REMOTE_CONFIRM_HYGON : REMOTE_CONFIRM;
        const remote = ['python3','-I','-B','-c',probe,lease.leaseId,...ids].map(quote).join(' ');
        const handle = ctx.subprocess.spawn({ argv:[ssh.command || 'ssh','-o','BatchMode=yes','-o','ConnectTimeout=5',
          '-p',String(ssh.port ?? 22),...(ssh.keyPath ? ['-i',ssh.keyPath] : []),...(ssh.options ?? []),'--',`${ssh.user}@${ssh.host}`,remote],
          cwd:process.cwd(),signal:AbortSignal.timeout(16000),graceMs:1000,
          stdio:{stdin:'ignore',stdout:{maxBytes:1024},stderr:{maxBytes:2048}} });
        const result = await handle.done;
        if (result.exitCode !== 0 || handle.collected.stdout?.readFrom(0).text.trim() !== lease.leaseId || !current()) return denied;
      }
      return {verifiedClean:true,leaseId:lease.leaseId};
    } catch (error) { reportFault('fleet.cleanup',error,{projectId,nodeId}); return denied; }
  };
}
