import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDurableRunStore } from '@future-agi/omega-core';

// Store durability only. No PR, model session or production worker is involved.
if (process.send) {
  const store = await SqliteDurableRunStore.open(process.argv[2]);
  const run = await store.create({agent:{id:'durability-probe'}, input:{prompt:'probe'}, status:'running'});
  await store.checkpoint(run.id, {name:'freeze', metadata:{revision:'probe'}});
  setInterval(()=>{}, 1000);
  process.send(run.id);
} else {
  const db = join(mkdtempSync(join(tmpdir(),'nightwatch-probe-')), 'omega.db');
  const child = fork(new URL(import.meta.url), [db]);
  const exited = once(child, 'exit');
  try {
    const [id] = await Promise.race([
      once(child, 'message', {signal:AbortSignal.timeout(90000)}),
      exited.then(()=>{throw Error('Probe exited before checkpoint')})
    ]);
    assert(child.kill('SIGKILL'));
    await exited;
    const reopened = await SqliteDurableRunStore.open(db);
    try {
      const run = await reopened.get(id);
      assert.equal(run.status,'running');
      assert.equal(run.checkpoints.length,1);
      assert.equal(run.checkpoints[0].metadata.revision,'probe');
      console.log('Checkpoint survived forced termination', {id,db});
    } finally { await reopened.close(); }
  } finally { if (!child.killed && child.exitCode === null) child.kill(); }
}
