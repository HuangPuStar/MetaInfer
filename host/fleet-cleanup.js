/** A local SSH exit is not proof of remote cleanup. Recheck the machine
 * from the current administrator inventory, never a worker-written script. */
import { isDeepStrictEqual } from 'node:util';
import { reportFault } from './observability/faults.js';

// Executed by the authenticated machine administrator, not a task container.
// Do not print process details or environment. A failed probe is not 'free'.
const REMOTE_CONFIRM = `import os,subprocess,sys
assert os.geteuid()==0
lease=sys.argv[1]
marker=('DSHEX_LEASE_ID='+lease).encode()
for entry in os.scandir('/proc'):
 if not entry.name.isdigit(): continue
 try:
  with open(entry.path+'/environ','rb') as f:
   data=f.read(4194305)
   if len(data)>4194304 or marker in data.split(b'\\0'): sys.exit(2)
 except (FileNotFoundError,ProcessLookupError): pass
for device in sys.argv[2:]:
 result=subprocess.run(['nvidia-smi','-i',device,'--query-compute-apps=pid','--format=csv,noheader,nounits'],capture_output=True,timeout=6)
 if result.returncode or result.stdout.strip() or result.stderr.strip(): sys.exit(3)
print(lease)`;
const quote = text => "'" + text.replaceAll("'", "'\\''") + "'";
export function createFleetVerifier({ctx,cluster,readNode}) {
  return async (projectId,nodeId,lease) => {
    const denied = { verifiedClean:false };
    const current = () => {
      const n = readNode(projectId,nodeId);
      return n && n.remote?.leaseId === lease.leaseId && isDeepStrictEqual(n.lease, lease)
        && cluster?.enabled && !cluster.isReconfiguring?.() && !cluster.isBlocked?.();
    };
    if (!/^lease-[\w-]+$/.test(lease?.leaseId) || lease.placement !== 'fleet'
      || !lease.machines?.length || lease.projectId !== projectId || lease.nodeId !== nodeId || !current()) return denied;
    const machines = cluster.getFleetMachines();
    try {
      for (const group of lease.machines) {
        if (!current() || !group.deviceIds?.length) return denied;
        const machine = machines.find(m => m.machineId === group.machineId);
        const ssh = machine?.ssh;
        if (!ssh?.host || !ssh.user) return denied;
        const ids = group.deviceIds.map(id => {
          const local = machine.devices?.find(d => `${group.machineId}:${d.id}` === id || d.id === id)?.localId;
          return String(local ?? id.slice(group.machineId.length+1)).replace(/^gpu(\d+)$/, '$1');
        });
        if (!ids.every(id => /^(?:\d+|GPU-[\da-fA-F-]+)$/.test(id)) || new Set(ids).size !== ids.length) return denied;
        const remote = ['python3','-I','-B','-c',REMOTE_CONFIRM,lease.leaseId,...ids].map(quote).join(' ');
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
