import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/** The built CLI's stderr for a shift that must be refused before it runs. */
function refusal(args: string[]): string {
  try {
    execFileSync(process.execPath, [path.resolve('dist', 'cli.js'), 'shift', ...args], { encoding: 'utf8', stdio: 'pipe' });
  } catch (error) {
    return String((error as { stderr?: string }).stderr);
  }
  return '';
}

describe('shift cutover', () => {
  it('runs the crew by default, so a legacy-only flag is refused with a pointer to --legacy', () => {
    expect(refusal(['--lane-schedule', 'priority'])).toContain('--lane-schedule: not supported by the crew shift (use --legacy)');
    expect(refusal(['--crew', '--source', 'local_static'])).toContain('--source: not supported');
  });

  it('refuses --crew together with --legacy', () => {
    expect(refusal(['--crew', '--legacy'])).toContain('cannot be combined');
  });

  it('--legacy reaches the old shift runner, which accepts its own flags', () => {
    const stderr = refusal(['--legacy', '--lane-schedule', 'priority', '--duration', 'nonsense']);
    expect(stderr).not.toContain('not supported');
    expect(stderr).toMatch(/duration/i);
  });
});
