// Throwaway check, kept as evidence for docs/omega-crew-plan.md section 0a.
// A child appends mailbox deliveries and is hard-killed mid-run; the parent reopens the store and checks that no
// delivery the child recorded as written is missing. Run from the repo root: node tools/verify/mailbox-kill.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const log = (m) => console.log(`${Date.now() % 100000} ${m}`);
setTimeout(() => { log('WATCHDOG'); process.exit(3); }, 20000).unref();
const { FileAgentMailboxStore, createAgentMailboxSession } = await import(
  pathToFileURL(resolve('node_modules/@future-agi/omega-core/dist/agent-mailbox.js')).href
);
const ep = (id) => ({ id, kind: 'agent' });

if (process.argv[2] === 'child') {
  const dirName = process.argv[3];
  if (!dirName || !/^mbox-[A-Za-z0-9_-]+$/.test(dirName)) {
    throw new Error('Invalid mailbox temp directory name');
  }
  const tempRoot = resolve(tmpdir());
  const safeDir = resolve(tempRoot, dirName);
  const tempPrefix = tempRoot.endsWith(sep) ? tempRoot : tempRoot + sep;
  if (!safeDir.startsWith(tempPrefix) || safeDir === tempRoot) {
    throw new Error('Mailbox directory must be inside the temp directory');
  }
  const file = join(safeDir, 'mailbox.json');
  const ackFile = join(safeDir, 'acks.txt');
  const store = new FileAgentMailboxStore(file);
  if (!(await store.getSession('s1'))) {
    await store.saveSession(createAgentMailboxSession({
      id: 's1', objective: 'x',
      participants: [{ endpoint: ep('scout'), role: 'worker' }, { endpoint: ep('fixer'), role: 'worker' }],
    }));
  }
  for (let i = 0; i < 100000; i++) {
    const d = await store.appendDelivery({
      sessionId: 's1',
      message: { from: ep('scout'), to: ep('fixer'), intent: 'request', content: JSON.stringify({ i, pad: 'x'.repeat(2000) }) },
    });
    appendFileSync(ackFile, d.id + '\n');
  }
} else {
  const dir = mkdtempSync(join(tmpdir(), 'mbox-'));
  const file = join(dir, 'mailbox.json');
  const ackFile = join(dir, 'acks.txt');
  appendFileSync(ackFile, '');
  for (let round = 0; round < 3; round++) {
    const child = spawn(process.execPath, [process.argv[1], 'child', basename(dir)], { stdio: 'inherit' });
    await new Promise((r) => setTimeout(r, 1500));
    child.kill('SIGKILL');
    await new Promise((r) => child.once('exit', r));
    log(`round ${round} killed; files ${readdirSync(dir).join(',')}`);
    const store = new FileAgentMailboxStore(file);
    const all = await store.listDeliveries({ sessionId: 's1' });
    const acked = readFileSync(ackFile, 'utf8').split('\n').filter(Boolean);
    const ids = new Set(all.map((d) => d.id));
    log(`round ${round} deliveries=${all.length} recorded=${acked.length} recordedButLost=${acked.filter((x) => !ids.has(x)).length}`);
  }
}
