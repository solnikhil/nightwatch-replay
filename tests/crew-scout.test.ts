import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { CrewBudget } from '../src/crew/budget.js';
import { CrewJournal } from '../src/crew/journal.js';
import { handle, jobIdFor } from '../src/crew/roles/scout.js';
import { finding } from './crew-fakes.js';

it('admits new findings on later ticks, replays interrupted handoffs, and caps the whole run', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-scout-'));
  try {
    const file = path.join(dir, 'journal.json');
    const now = Date.now;
    const first = finding;
    const second = { ...finding, findingId: 'second' };
    const third = { ...finding, findingId: 'third' };
    let findings = [first];
    const tick = (jobId: string, runId = 'run') => handle({ kind: 'tick', jobId, attempt: 1, reason: 'test' }, {
      journal: CrewJournal.open(file), now, signal: new AbortController().signal, runId, maxJobs: 2,
      budget: new CrewBudget(path.join(dir, 'budget'), { nightCapUsd: 1, perJobCapUsd: 0.5, startedAtMs: now(), durationMs: 1000 }),
      note: () => {}, tools: { listFindings: async () => ({ repoBase: 'base', findings }), openPrFor: async () => null },
    });
    const ids = async (out: ReturnType<typeof tick>) => (await out).map(({ message }) => message.jobId);
    expect(await ids(tick('start'))).toEqual([jobIdFor(first)]);
    findings = [first, second, third];
    expect(await ids(tick('start'))).toEqual([jobIdFor(first)]);
    expect(await ids(tick('scheduled-1'))).toEqual([jobIdFor(second)]);
    expect(await ids(tick('scheduled-2'))).toEqual([]);
    expect(await ids(tick('another-start', 'another-run'))).toEqual([jobIdFor(third)]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
