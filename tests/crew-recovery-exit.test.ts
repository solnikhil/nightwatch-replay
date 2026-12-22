import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

it('recovery-proof run reports FAIL and exits nonzero if the planned kill did not happen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-recovery-exit-'));
  try {
    const repo = path.join(dir, 'repo');
    const stateDir = path.join(dir, 'state');
    const ranking = path.join(dir, 'ranking.json');
    fs.mkdirSync(repo);
    fs.writeFileSync(ranking, JSON.stringify({ eligibleCandidates: [], laneACandidates: [] }));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
    git('init', '-q');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'base');

    // The empty once-only local shift exits before the late, minute-mode kill window opens.
    const result = spawnSync(process.execPath, [path.resolve('dist', 'cli.js'), 'recovery-proof', 'run',
      '--repo', repo, '--state-dir', stateDir, '--duration', '5s', '--publish', 'local', '--lanes', 'sonar',
      '--scout-ranking', ranking, '--allow-fixture-smoke', '--kills', '1',
      '--min-kill-delay-min', '1', '--max-kill-delay-min', '2'], { encoding: 'utf8', timeout: 45_000, windowsHide: true });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ passed: false, plannedKills: 1, executedKills: 0 });
    expect(fs.readFileSync(path.join(stateDir, 'recovery-proof-report.md'), 'utf8')).toContain('Overall Verdict:** **FAIL**');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}, 60_000);
