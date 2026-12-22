import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeAtomic } from '../atomic.js';

interface RunState {
  readonly runId: string;
  readonly startedAtMs: number;
  readonly deadlineMs: number;
  readonly resumeCount: number;
  readonly status: 'initializing' | 'active' | 'finished';
  readonly instance: string;
  readonly budgetCapUsd?: number;
}

/** Must be called while holding the state directory's controller lease. */
export function openRun(stateDir: string, shiftId: string | undefined, durationMs: number, budgetCapUsd?: number): RunState & { finish(): void } {
  if (shiftId !== undefined && !/^[\w.-]+$/.test(shiftId)) throw new Error(`unsafe run id ${JSON.stringify(shiftId)}`);
  const file = path.join(stateDir, 'crew-run.json');
  const marker = path.join(stateDir, 'crew-run-id');
  const clock = path.join(stateDir, 'shift-start');
  const now = Date.now();
  const save = (next: RunState) => writeAtomic(file, `${JSON.stringify(next)}\n`);
  const prior = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as RunState : undefined;
  // Adopt an active marker written by versions that only persisted the pacing clock.
  const legacy = !prior && fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').trim() : undefined;
  const active = prior?.status !== 'finished' ? prior : undefined;
  const runId = shiftId ?? active?.runId ?? (legacy || `crew-${new Date(now).toISOString().replace(/\D/g, '')}`);
  const isResume = active?.runId === runId || legacy === runId;
  let run: RunState;
  if (active?.runId === runId) {
    run = { ...active, resumeCount: active.resumeCount + 1 };
  } else {
    const startedAtMs = isResume && fs.existsSync(clock) ? Number(fs.readFileSync(clock, 'utf8')) || now : now;
    run = { runId, startedAtMs, deadlineMs: startedAtMs + durationMs, resumeCount: isResume ? 1 : 0,
      status: isResume ? 'active' : 'initializing', instance: randomUUID() };
  }
  run = { ...run, budgetCapUsd };
  save(run);
  if (run.status === 'initializing') {
    // Replaying initialization after a kill is safe: no role could have written a new budget yet.
    const budget = path.join(stateDir, 'budget.jsonl');
    if (fs.existsSync(budget)) fs.renameSync(budget, path.join(stateDir, `budget-before-${run.instance}.jsonl`));
  }
  writeAtomic(marker, run.runId);
  writeAtomic(clock, String(run.startedAtMs));
  if (run.status === 'initializing') {
    run = { ...run, status: 'active' };
    save(run);
  }
  return { ...run, finish() {
    save({ ...run, status: 'finished' });
    fs.rmSync(marker, { force: true });
  } };
}
