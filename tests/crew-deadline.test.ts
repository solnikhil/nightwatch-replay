import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCrew } from '../src/crew/crew.js';
import { CrewMailbox } from '../src/crew/mailbox.js';
import { abortable } from '../src/crew/tools/shared.js';
import { isProcessAlive } from '../src/win-process-tree.js';
import { fakeTools } from './crew-fakes.js';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-deadline-'));
  return { dir, config: {
    stateDir: path.join(dir, 'state'), runId: 'deadline', deadlineMs: Date.now() + 1500, graceMs: 0,
    nightCapUsd: 2, perJobCapUsd: 1, maxJobs: 1, stopWhenIdle: true,
  } };
}

describe('crew deadline', () => {
  it('aborts the active repair process, returns the claim, and writes the report', async () => {
    const { dir, config } = setup();
    const tools = fakeTools(dir);
    let pid: number | undefined;
    const result = await runCrew(config, { ...tools, fixer: { ...tools.fixer, repair: async ({ signal }) => {
      await abortable(signal, async (registry) => {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        pid = child.pid;
        registry.register(child);
        await new Promise<void>((resolve, reject) => {
          child.once('close', () => resolve());
          child.once('error', reject);
        });
      });
      return { failed: 'interrupted', spendUsd: 0 };
    } } });
    expect(result.reason).toBe('deadline');
    expect(pid).toBeDefined();
    expect(isProcessAlive(pid!)).toBe(false);
    const box = await CrewMailbox.open(path.join(config.stateDir, 'mailbox.json'), config.runId);
    expect((await box.deliveries()).filter((d) => d.message.to.id === 'fixer').map((d) => d.status))
      .toEqual(['cancelled', 'queued']);
    expect(fs.readFileSync(result.reportPath, 'utf8')).toContain('ended: deadline');
  }, 15_000);

  it('writes the report even if the step ignores abort, without accepting its late result', async () => {
    const { dir, config } = setup();
    const tools = fakeTools(dir);
    let signal: AbortSignal | undefined;
    let complete!: () => void;
    const blocker = new Promise<void>((resolve) => { complete = resolve; });
    const result = await runCrew({ ...config, abortCleanupMs: 50 }, { ...tools, fixer: { ...tools.fixer, repair: async (input) => {
      signal = input.signal;
      await blocker;
      return { commit: 'a'.repeat(40), worktree: dir, spendUsd: 0 };
    } } });
    expect(signal?.aborted).toBe(true);
    expect(result.reason).toBe('deadline');
    expect(fs.readFileSync(result.reportPath, 'utf8')).toContain('ended: deadline');
    expect(fs.readFileSync(result.logPath, 'utf8')).toContain('step_abandoned');
    const watchFile = path.join(config.stateDir, 'watch-state.json');
    const watch = fs.readFileSync(watchFile, 'utf8');
    expect(JSON.parse(watch).accounting.repairMs).toBeGreaterThan(100);
    complete();
    await new Promise((resolve) => setImmediate(resolve));
    const box = await CrewMailbox.open(path.join(config.stateDir, 'mailbox.json'), config.runId);
    expect((await box.deliveries()).some((d) => d.message.to.id === 'verifier')).toBe(false);
    expect(fs.readFileSync(watchFile, 'utf8')).toBe(watch);
  }, 15_000);
});
