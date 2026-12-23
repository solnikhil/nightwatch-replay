import { ChildProcess, execFile, type ExecFileException } from 'node:child_process';
import { describe, expect, test, vi } from 'vitest';
import { classifyTaskkillResult, terminateProcessTree } from '../src/win-process-tree.js';

vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFile: vi.fn(),
}));
vi.mock('../src/executable-resolver.js', () => ({ resolveExecutable: () => 'taskkill' }));

const pid = 18676;
const reason = 'recovery-proof';
const exit128 = Object.assign(new Error('Command failed'), { code: 128 });
const childMissing = 'ERROR: The process with PID 22340 (child process of PID 18676) was not found.';
const targetSuccess = 'SUCCESS: The process with PID 18676 (child process of PID 42) has been terminated.';

function classify(error: ExecFileException | null, stdout: string, stderr: string, alive: boolean) {
  return classifyTaskkillResult(pid, reason, error, stdout, stderr, alive);
}

describe('classifyTaskkillResult', () => {
  test('accepts a clean exit without relying on stdout', () => {
    expect(classify(null, '', '', false)).toMatchObject({ pid, method: 'taskkill', terminated: true });
  });

  test('credits termination of the target despite exit 128 for a vanished child', () => {
    const stdout = `SUCCESS: The process with PID 555 has been terminated.\r\n${targetSuccess}\r\n`;
    expect(classify(exit128, stdout, childMissing, false)).toMatchObject({ pid, method: 'taskkill', terminated: true });
  });

  test('reports already-exited only when the target is gone without a termination line', () => {
    expect(classify(exit128, '', childMissing, false)).toMatchObject({ pid, method: 'already-exited', terminated: true });
    expect(classify(exit128, '', childMissing, true)).toBeUndefined();
  });

  test('does not credit a success for a child or a PID that only shares the target prefix', () => {
    const stdout = [
      'SUCCESS: The process with PID 22340 (child process of PID 18676) has been terminated.',
      'SUCCESS: The process with PID 186760 has been terminated.',
    ].join('\n');
    expect(classify(exit128, stdout, childMissing, true)).toBeUndefined();
  });

  test('recognizes a not-found error in either error message or stderr without exit 128', () => {
    const missing = { pid, method: 'already-exited', terminated: true };
    expect(classify(new Error('Command failed: NOT FOUND'), '', '', false)).toMatchObject(missing);
    expect(classify(new Error('Command failed'), '', childMissing, false)).toMatchObject(missing);
    expect(classify(new Error('Access denied'), '', '', false)).toBeUndefined();
  });
});

describe('Windows taskkill fallback', () => {
  test.each([
    { stdout: targetSuccess, alive: false, method: 'taskkill' },
    { stdout: '', alive: false, method: 'already-exited' },
    { stdout: '', alive: true, method: 'sigkill' },
  ])('returns $method after exit 128', async ({ stdout, alive, method }) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    if (!alive) {
      kill.mockImplementationOnce(() => true);
      kill.mockImplementationOnce(() => { throw Object.assign(new Error('No such process'), { code: 'ESRCH' }); });
    }
    vi.mocked(execFile).mockImplementationOnce((...args) => {
      const callback = args.at(-1) as (error: ExecFileException, stdout: string, stderr: string) => void;
      callback(exit128, stdout, childMissing);
      return new ChildProcess();
    });
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      await expect(terminateProcessTree(pid, { reason })).resolves.toMatchObject({ pid, method, terminated: true });
      expect(execFile).toHaveBeenCalledWith('taskkill', ['/PID', String(pid), '/T', '/F'], expect.anything(), expect.any(Function));
      expect(kill.mock.calls).toEqual(method === 'sigkill' ? [[pid, 0], [pid, 0], [pid, 'SIGKILL']] : [[pid, 0], [pid, 0]]);
    } finally {
      Object.defineProperty(process, 'platform', platform);
      vi.restoreAllMocks();
      vi.mocked(execFile).mockClear();
    }
  });
});
