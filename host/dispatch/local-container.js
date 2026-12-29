/** Host-side local container runner for a device-restricted DSH worker.
 *
 * The image is a normal OCI image and the command runs inside it. Only the
 * leased DCU render nodes and /dev/kfd are passed to the container; the
 * worktree is the only host path mounted read-write. This is deliberately
 * separate from the bwrap fallback: Docker/Podman must run on the Host, never
 * inside the worker's own /dev mount.
 */
import path from 'node:path';

const RUNTIME_ENV = 'METAINFER_CONTAINER_RUNTIME';
const RUNTIMES = new Set(['docker', 'podman']);
const NETWORKS = new Set(['none', 'host']);
const IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,511}$/;
const SHM_RE = /^[1-9][0-9]{0,3}[mg]$/i;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const LABEL_VAL_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

function fail(message) {
  throw Object.assign(new Error(message), { code: 'device_isolation_unavailable' });
}
function check(ok, message) {
  if (!ok) fail(message);
}
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function containerRuntime(execution, env = process.env) {
  const runtime = text(execution?.containerRuntime) || text(env?.[RUNTIME_ENV]) || 'docker';
  check(RUNTIMES.has(runtime), 'Container runtime must be docker or podman.');
  return runtime;
}

// Use the binary and unguessable name from this call's original argv. A
// revoked worker signal must not abort its own cleanup. --rm can win the race,
// so an authoritative empty listing is required even if `rm` returned nonzero.
export async function removeOwnedContainer(subprocess, runtime, name, { timeoutMs = 15_000 } = {}) {
  check(RUNTIMES.has(runtime) && NAME_RE.test(name) && name.startsWith('metainfer-'), 'Invalid cleanup identity.');
  const safeTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Math.round(Number(timeoutMs)) : 15_000;
  const signal = AbortSignal.timeout(safeTimeout);
  const spawn = args => subprocess.spawn({argv:[runtime,...args], cwd:'/', signal, graceMs:500,
    stdio:{stdin:'ignore',stdout:{maxBytes:4096},stderr:{maxBytes:4096}}});
  await spawn(['rm','-f',name]).done;
  const listing = spawn(['ps','-a','--filter',`name=${name}`,'--format','{{.Names}}']);
  const status = await listing.done;
  const out = listing.collected.stdout?.readFrom(0);
  check(!signal.aborted && status.exitCode === 0 && out && !out.lossy && !out.truncated && out.text.trim() === '',
    '无法确认容器已清理，保留设备租约。请检查容器服务并重试清理。');
}

/**
 * Canonical 6-label ownership tuple applied to MetaInfer-managed containers
 * and matched by cold orphan reclamation.
 */
export function containerOwnershipLabels(owner) {
  if (!owner || typeof owner !== 'object') return [];
  const projectId = text(owner.projectId);
  const nodeId = text(owner.nodeId);
  const sessionId = text(owner.sessionId);
  const leaseId = text(owner.leaseId);
  const attempt = owner.attempt;
  check(
    LABEL_VAL_RE.test(projectId) && LABEL_VAL_RE.test(nodeId)
      && LABEL_VAL_RE.test(sessionId) && LABEL_VAL_RE.test(leaseId)
      && Number.isSafeInteger(attempt) && attempt >= 1,
    'Invalid container ownership labels.',
  );
  return [
    'metainfer.managed=true',
    `metainfer.project_id=${projectId}`,
    `metainfer.node_id=${nodeId}`,
    `metainfer.attempt=${attempt}`,
    `metainfer.session_id=${sessionId}`,
    `metainfer.lease_id=${leaseId}`,
  ];
}

/**
 * Build the argv for one containerised device command.
 *
 * @param {string} worktree absolute Host worktree path.
 * @param {Array<{index:number,kind:string,file:string}>} inventory leased devices.
 * @param {string} command shell command executed inside the container.
 * @param {object} execution immutable node execution profile.
 * @param {{name?: string, owner?: object, env?: object}} [options]
 * @returns {string[]}
 */
export function containerCommand(worktree, inventory, command, execution, { name, owner = null, env = process.env } = {}) {
  check(execution?.runner === 'container', 'Not a container execution profile.');
  const image = text(execution.containerImage);
  check(IMAGE_RE.test(image), 'Invalid container image reference.');
  const runtime = containerRuntime(execution, env);
  const network = text(execution.containerNetwork) || 'none';
  check(NETWORKS.has(network), 'Container network must be none or host.');
  const shmSize = text(execution.containerShmSize) || '8g';
  check(SHM_RE.test(shmSize), 'Invalid container shared-memory size.');
  check(path.isAbsolute(worktree) && !worktree.includes(':') && !worktree.includes('\0'),
    'Unsupported worktree path for a container mount.');
  check(Array.isArray(inventory) && inventory.length > 0, 'Container execution requires a leased device.');
  check(inventory.every(row => row.kind === 'dcu'), 'Container execution supports DCU devices only.');
  const seen = new Set();
  for (const row of inventory) {
    check(Number.isSafeInteger(row.index) && row.index >= 0 && row.index <= 1023,
      'Invalid card identity.');
    check(row.file === `/dev/dri/renderD${128 + row.index}`, 'Device mapping changed.');
    check(!seen.has(row.index), 'Duplicate leased device.');
    seen.add(row.index);
  }
  check(typeof command === 'string' && command.trim() && !command.includes('\0'), 'Invalid container command.');
  const containerName = name || `metainfer-${process.pid}-${Date.now()}`;
  check(NAME_RE.test(containerName), 'Invalid container name.');
  const labelArgs = owner ? containerOwnershipLabels(owner).flatMap(label => ['--label', label]) : [];
  const devices = inventory.flatMap(row => ['--device', row.file]);
  return [
    runtime, 'run', '--rm', '--name', containerName, ...labelArgs, '--pull=never',
    '--network', network, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--device', '/dev/kfd', ...devices,
    '--volume', `${worktree}:/workspace`, '--workdir', '/workspace',
    // Device isolation is the mounted renderD* set. HIP sees only that set, so
    // its ordinals are container-local (0..n-1); physical card numbers would
    // filter the only visible card back out.
    '--env', `HIP_VISIBLE_DEVICES=${inventory.map((_, index) => index).join(',')}`,
    '--env', 'HOME=/tmp', '--env', 'LANG=C.UTF-8',
    '--shm-size', shmSize,
    '--entrypoint', '/bin/bash', image, '-lc', command,
  ];
}
