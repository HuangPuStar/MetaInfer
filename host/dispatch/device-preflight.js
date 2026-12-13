// Use exactly the worker’s leased device set and Python interpreter.
// No installs, GPU kernels or worker-controlled shell fragments.
export function deviceProbe(hygon, modules) {
  const names = Buffer.from(JSON.stringify(modules)).toString('base64');
  return `ulimit -c 0; python3 -I -B - <<'METAINFER_PROBE'
import base64, ctypes as c, importlib, json, sys
buses = []
if ${hygon ? 'True' : 'False'}:
    hip = c.CDLL('libamdhip64.so')
    count = c.c_int()
    if hip.hipGetDeviceCount(c.byref(count)) or not 0 < count.value <= 64:
        sys.exit(41)
    for ordinal in range(count.value):
        bus = c.create_string_buffer(64)
        if hip.hipDeviceGetPCIBusId(bus, len(bus), ordinal):
            sys.exit(41)
        buses.append(bus.value.decode('ascii').lower())
missing = []
for name in json.loads(base64.b64decode('${names}')):
    try:
        module = importlib.import_module(name)
        if name == 'torch' and buses and module.cuda.device_count() != len(buses):
            missing.append(name)
    except Exception:
        missing.append(name)
print(json.dumps(missing or buses))
sys.exit(42 if missing else 0)
METAINFER_PROBE`;
}

export function checkProbe(result, inventory, modules) {
  const fail = message => { throw Object.assign(new Error(message), {code:'device_isolation_unavailable'}); };
  if (result.truncated || result.aborted) fail('设备预检被中止或输出不完整，未启动 worker。');
  // Library imports may print banners. Only the last line is our bounded result.
  let values;
  try { values = JSON.parse(result.stdout.trim().split('\n').at(-1)); } catch { values = null; }
  if (result.exitCode === 42 && Array.isArray(values) && values.length && values.every(name => modules.includes(name))) {
    fail(`当前 Python 环境无法加载所需依赖或设备不可用：${values.join(', ')}。请检查运行机器上的 Python 环境和驱动。`);
  }
  if (result.exitCode !== 0) fail('设备预检失败，请检查运行机器的 systemd 设备授权、Python 3 和 HIP 驱动路径。');
  const expected = inventory.filter(row => row.hygon).map(row => row.bdf.toLowerCase()).sort();
  if (!Array.isArray(values) || values.length !== expected.length || values.sort().some((bus,i) => bus !== expected[i])) {
    fail('HIP 设备数量或 PCI 地址与租约不符，未启动 worker。请检查设备映射。');
  }
}
