/** Optional site-source review in DSH, never execute the native adapter.
 * Copy only three reviewed .py files into the private test home. No site writes,
 * container/server access, discovery calls, or bridge invocations. */
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { getSandboxTarget, sha256 } from '../../host/sandbox-targets.js';
export async function reviewPatch(ctx, home) {
  const site = getSandboxTarget('pclab27');
  assert.equal(site.deviceSelection, false);
  const out = path.join(home, 'site-review');
  await mkdir(out);
  await mkdir(path.join(out,'adapter'));
  const expected = {
    'bridge.py':'d08f290d03bae20e71b6f9f8b83851a4da63b3667c7e017661cee575cd0515f1',
    'adapter/dcu_adapter.py':'316989203c14ade35777cde7385caaecaf28a19b0fbf009b672a3ff2f0874872',
    'adapter/launch.py':'72dec85571c143838252197bb963e38448dd64f439c461d9095bf27dcc4bbb6a',
  };
  const names = Object.keys(expected);
  for (const name of names) {
    const bytes = await readFile(path.join(site.remoteRoot,name));
    assert.equal(sha256(bytes), site.codeSha256[name]);
    await writeFile(path.join(out,name),bytes,{flag:'wx'});
  }
  const patch = fileURLToPath(new URL('../../ops/opensandbox-pclab27-device-policy.patch', import.meta.url));
  async function run(argv) {
    const task=ctx.subprocess.spawn({argv,cwd:out,graceMs:1000,signal:AbortSignal.timeout(5000),
      stdio:{stdin:'ignore',stdout:{maxBytes:1024},stderr:{maxBytes:2048}}});
    const res=await task.done;
    assert.equal(res.exitCode,0,task.collected.stderr.readFrom(0).text);
  }
  await run(['patch','-p1','--batch','--fuzz=0','-i',patch]);
  for(const name of names) assert.equal(sha256(await readFile(path.join(out,name))),expected[name]);
  await run(['python3','-I','-B','-c','import ast,sys,pathlib; [ast.parse(pathlib.Path(p).read_bytes()) for p in sys.argv[1:]]',...names]);
  console.log('DSH_CHECK site patch: exact context, pinned SHA256 and syntax OK, not deployed');
}
