// Run only on a trusted, installed baseline. Candidate isolation belongs to the worker.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve, join, isAbsolute, delimiter } from 'node:path';
import { randomUUID } from 'node:crypto';

function resolveGitExecutable() {
  const isWin = process.platform === 'win32';
  const trusted = isWin
    ? ['C:\\Program Files\\Git\\cmd\\git.exe', 'C:\\Program Files\\Git\\bin\\git.exe']
    : ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'];
  for (const p of trusted) {
    try { if (statSync(p).isFile()) return p; } catch { /* not found */ }
  }
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const candidates = isWin ? [dir + '\\git.exe', dir + '\\git'] : [dir + '/git'];
    for (const c of candidates) {
      try { if (statSync(c).isFile()) return c; } catch { /* not found */ }
    }
  }
  throw new Error('resolveGitExecutable: git not found in trusted locations or PATH');
}
const GIT_BIN = resolveGitExecutable();

const [target, output] = process.argv.slice(2);
if (!target || !output) throw Error('Usage: node tools/verify-umami.mjs <baseline> <evidence-parent>');
const cwd = resolve(target);
const git = (...args) => execFileSync(GIT_BIN, args, {cwd, encoding:'utf8'}).trim();
const base = git('rev-parse', 'HEAD');
const check = () => {
  if (git('rev-parse','HEAD') !== base || git('status','--porcelain','--untracked-files=no'))
    throw Error('Baseline revision or tracked files changed');
};
check();
const dir = join(resolve(output), randomUUID());
mkdirSync(dir, {recursive:true});
console.log(dir);
const matrix = {UTC:[0,0], 'Asia/Kolkata':[-330,-330], 'America/New_York':[300,240]};
const summary = {base, node:process.version, started:new Date(), results:[]};
for (const [TZ, expected] of Object.entries(matrix)) {
  const env = {TZ, CI:'true', SKIP_DB_CHECK:'1', DATABASE_URL:'postgresql://dummy:dummy@127.0.0.1:1/unused'};
  for (const k of ['PATH','SystemRoot','COMSPEC','TEMP','TMP','PATHEXT','USERPROFILE','LOCALAPPDATA','APPDATA','HOME'])
    if (process.env[k]) env[k] = process.env[k];
  const offsets = JSON.parse(execFileSync(process.execPath, ['-p',
    'JSON.stringify([0,6].map(m=>new Date(Date.UTC(2026,m,15)).getTimezoneOffset()))'], {env,cwd}));
  if (String(offsets) !== String(expected)) throw Error('Timezone mismatch: '+TZ);
  const report = join(dir,TZ.replaceAll('/','-')+'.json');
  const result = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs','run','--reporter=json',
    '--outputFile='+report], {env,cwd,stdio:'inherit'});
  if (result.error || result.status === null) throw result.error ?? Error('Interrupted');
  check();
  const data = JSON.parse(readFileSync(report,'utf8'));
  const files = data.testResults.length;
  const failures = data.testResults.filter(f=>f.status==='failed').map(f=>f.name);
  const row = {TZ,offsets,files,passed:data.numPassedTests,failed:data.numFailedTests,failures,exit:result.status};
  if (!files || !row.passed) throw Error('No baseline test evidence');
  summary.results.push(row);
  console.log(row);
  writeFileSync(join(dir,'summary.json'),JSON.stringify(summary,null,2));
  if (result.status || failures.length || row.failed) process.exitCode = 1;
}
