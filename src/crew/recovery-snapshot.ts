/** Reads the crew's state files into the shapes the recovery proof checks. Reads only. */
import fs from 'node:fs';
import path from 'node:path';
import { FileAgentMailboxStore } from '@future-agi/omega-core';
import type { ActiveWorkerLeaseRecord, PrCandidateRecord, ShiftRunRecord, SpendReservation } from '../types.js';
import { CrewJournal } from './journal.js';
import { validateMessage } from './messages.js';
import { publishBranch } from './tools/shared.js';
import type { Verification } from './tools/verifier-tools.js';

/** Marks the controller lease among the worker leases; it is held for the whole run, so it is not in-flight work. */
export const CREW_LEASE_RUN_ID = 'crew-controller';

export interface CrewWorkItem {
  readonly omegaRunId: string;
  readonly nightwatchRunId: string;
  readonly status: string;
  readonly lastCompletedStage: null;
  readonly checkpointReasons: string[];
  readonly activeCrewFix?: { readonly jobId: string; readonly attempt: number };
}

type CrewReservation = SpendReservation & { readonly crewEnvelope: true };

export interface CrewSnapshot {
  readonly shiftRun: ShiftRunRecord;
  readonly spendReservations: CrewReservation[];
  readonly work: CrewWorkItem[];
  readonly prCandidates: PrCandidateRecord[];
  readonly leases: ActiveWorkerLeaseRecord[];
}

function readJson<T>(file: string): T | undefined {
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as T) : undefined;
}

function reservations(file: string): CrewReservation[] {
  if (!fs.existsSync(file)) return [];
  const rows = fs.readFileSync(file, 'utf8').split('\n').flatMap((line) => {
    try {
      return [JSON.parse(line) as { t: string; id: string; jobId: string; attempt: number; usd: number; at: string }];
    } catch {
      return []; // A torn line; CrewBudget ignores it too.
    }
  });
  return rows.filter((r) => r.t === 'reserve').map((r) => {
    const settled = rows.find((s) => s.t === 'settle' && s.id === r.id);
    return {
      reservationId: r.id,
      crewEnvelope: true,
      runId: r.jobId,
      attemptIndex: r.attempt,
      reservedUsd: r.usd,
      settledUsd: settled ? settled.usd : null,
      status: settled ? 'settled' : 'reserved',
      createdAt: r.at,
      updatedAt: settled?.at ?? r.at,
    };
  });
}

/** Each verified job is one PR candidate on its own branch. */
function candidates(dir: string): PrCandidateRecord[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => {
    const jobId = name.slice(0, -'.json'.length);
    const v = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as Verification;
    return {
      branchName: publishBranch(jobId),
      findingId: v.findingId ?? jobId,
      baseCommit: v.replay.baseCommit,
      headCommit: v.commit,
    } as PrCandidateRecord;
  });
}

/** A step or delivery that was claimed and has no outcome is `running`; with one, it counts as recovered. */
function item(id: string, inFlight: boolean): CrewWorkItem {
  return {
    omegaRunId: id,
    nightwatchRunId: id,
    status: inFlight ? 'running' : 'succeeded',
    lastCompletedStage: null,
    checkpointReasons: inFlight ? [] : ['recovered_stale:crew'],
  };
}

export async function readCrewSnapshot(stateDir: string): Promise<CrewSnapshot | undefined> {
  const file = (name: string) => path.join(stateDir, name);
  const run = readJson<{
    runId: string; startedAtMs: number; deadlineMs: number; resumeCount: number; status: string; budgetCapUsd?: number;
  }>(file('crew-run.json'));
  if (!run) return undefined;

  const work: CrewWorkItem[] = [];
  if (fs.existsSync(file('journal.json'))) {
    for (const r of await CrewJournal.open(file('journal.json')).records()) {
      work.push(item(`journal:${r.jobId}/${r.stepId}`, r.status !== 'succeeded' && r.status !== 'failed'));
    }
  }
  if (fs.existsSync(file('mailbox.json'))) {
    const deliveries = await new FileAgentMailboxStore(file('mailbox.json')).listDeliveries({ sessionId: `crew-${run.runId}` });
    const ids = new Set(deliveries.map((d) => d.id));
    const replacement = new Map(deliveries.filter((d) => d.parentDeliveryId).map((d) => [d.parentDeliveryId, d]));
    for (const d of deliveries) {
      if (d.parentDeliveryId && ids.has(d.parentDeliveryId)) continue;
      let latest = d;
      while (replacement.has(latest.id)) latest = replacement.get(latest.id)!;
      // Releasing a claim is not completion. The same work must reach a terminal acknowledgement.
      const row = item(`mailbox:${d.id}`, latest.status === 'claimed' || (latest !== d && latest.status === 'queued'));
      let activeCrewFix: CrewWorkItem['activeCrewFix'];
      if (latest.status === 'claimed') {
        try {
          const message = validateMessage(latest.message.content);
          if (message.kind === 'fix_job' || message.kind === 'retry_job') {
            activeCrewFix = { jobId: message.jobId, attempt: message.attempt };
          }
        } catch { /* A malformed delivery is not evidence of an active fix. */ }
      }
      work.push(activeCrewFix ? { ...row, activeCrewFix } : row);
    }
  }

  const lease = readJson<{ owner: string; pid: number }>(file('controller.lease'));
  return {
    shiftRun: {
      shiftId: run.runId,
      status: run.status === 'finished' ? 'completed' : 'running',
      startedAt: new Date(run.startedAtMs).toISOString(),
      deadlineAt: new Date(run.deadlineMs).toISOString(),
      resumeCount: run.resumeCount,
      budgetCapUsd: run.budgetCapUsd ?? null,
    } as unknown as ShiftRunRecord,
    spendReservations: reservations(file('budget.jsonl')),
    work,
    prCandidates: candidates(path.join(stateDir, 'crew-tools', 'verified')),
    leases: lease ? [{ pid: lease.pid, runId: CREW_LEASE_RUN_ID } as unknown as ActiveWorkerLeaseRecord] : [],
  };
}
