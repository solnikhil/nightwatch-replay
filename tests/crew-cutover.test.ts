import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/** The built CLI's stderr for a command that must be refused before it runs. */
function refusal(args: string[], command = 'shift'): string {
  try {
    execFileSync(process.execPath, [path.resolve('dist', 'cli.js'), command, ...args], { encoding: 'utf8', stdio: 'pipe' });
  } catch (error) {
    return String((error as { stderr?: string }).stderr);
  }
  return '';
}

describe('shift cutover', () => {
  it('refuses settings only the removed single-loop core had, rather than ignoring them', () => {
    expect(refusal(['--lane-schedule', 'priority'])).toContain('--lane-schedule: not supported by the crew');
    expect(refusal(['--crew', '--source', 'local_static'])).toContain('--source: not supported');
    expect(refusal(['--legacy'])).toContain('--legacy: not supported');
  });

  it('still accepts --crew as a no-op', () => {
    const stderr = refusal(['--crew', '--duration', 'nonsense']);
    expect(stderr).not.toContain('not supported');
    expect(stderr).toMatch(/duration/i);
  });

  it('routes run and resume through the crew, refusing stage controls it does not have', () => {
    expect(refusal(['--stop-after', 'analyzed'], 'run')).toContain('--stop-after: not supported by the crew');
    expect(refusal([], 'resume')).toContain('resume requires --run-id');
    expect(refusal(['--duration', 'nonsense'], 'run')).toMatch(/duration/i);
  });
});
