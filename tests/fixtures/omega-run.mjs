/**
 * Writes the run transitions the removed single-loop controller made, so tests can still build the state
 * directories that `recovery-proof` and the Morning Report read.
 */

/** Claims a queued run; a `running` one is first recovered as stale, as after a crash. */
export async function claimRun(engine, id, worker) {
  const store = engine.runStore;
  const current = await store.get(id);
  if (current.status === 'running') {
    const recoveredAt = new Date().toISOString();
    await store.recoverStale(
      id,
      current.startedAt,
      { status: 'queued', reason: `recovered_stale:${worker}`, metadata: { recoveredBy: worker, recoveredAt } },
      { status: 'queued', metadata: { ...current.metadata, recoveredBy: worker, recoveredAt } },
    );
  }
  await store.claim(
    id,
    { status: 'running', startedAt: new Date().toISOString(), metadata: { ...current.metadata, activeWorkerId: worker } },
    'queued',
  );
}

export async function succeedRun(engine, id, summary) {
  await engine.runStore.checkpoint(id, { status: 'succeeded', reason: 'run:completed', metadata: summary });
  await engine.runStore.update(id, { status: 'succeeded', endedAt: new Date().toISOString() });
}
