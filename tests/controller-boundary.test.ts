import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { runNightwatchPipeline } from '../src/pipeline.js';

it('prevents another live controller from recovering a running shift', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'nw-lock-'));
  const db = new DatabaseSync(join(stateDir, 'controller-lock.sqlite'));
  try {
    db.exec('BEGIN IMMEDIATE');
    await expect(runNightwatchPipeline({repoRoot: '.', stateDir})).rejects.toThrow(/exclusive controller lock/);
  } finally {
    db.close();
  }
});

it('rejects ambiguous run paths before creating any state', async () => {
  for (const runId of ['..', '.', '', 'nested/run', 'a\\b']) {
    await expect(runNightwatchPipeline({repoRoot: '.', stateDir: '.', runId})).rejects.toThrow(/Invalid run identifier/);
  }
});
