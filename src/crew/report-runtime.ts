import path from 'node:path';
import { readWatchState, type TimeAccounting, type WatchStateFile } from '../watch-shift.js';
import { readRunLogEvents } from './runlog.js';

export function readCrewRuntime(stateDir: string, runId: string) {
  const watch = readWatchState(stateDir);
  const own = watch?.shiftId === runId ? watch : undefined;
  const { events } = readRunLogEvents(path.join(stateDir, 'runs', `${runId}.jsonl`));
  const lastSteps = new Map<string, string>();
  const counts = { scansQueued: 0, sonarRechecks: 0, flakyDiagnosesQueued: 0, driftAlarms: 0 };
  for (const event of events) {
    if (event.event === 'step_start' || event.event === 'step_end') {
      lastSteps.set(event.jobId, `${event.role}: ${event.detail || event.event}${event.event === 'step_start' ? ' (no recorded completion)' : ''}`);
    }
    if (event.role !== 'watcher') continue;
    if (event.event === 'recheck') counts.sonarRechecks++;
    else if (event.event === 'handoff') {
      if (event.detail.includes('scout: tick')) counts.scansQueued++;
      else if (event.detail.includes('scout: flaky_detected')) counts.flakyDiagnosesQueued++;
      else if (event.detail.includes('reporter: needs_human')) counts.driftAlarms++;
    }
  }
  return {
    lastSteps,
    time: own?.accounting ?? { repairMs: 0, driftMs: 0, flakyMs: 0, idleMs: 0 },
    watcher: { ...counts, flakyRounds: own?.doneRounds.length ?? 0, drift: own?.drift },
  };
}

export type WatcherActivity = ReturnType<typeof readCrewRuntime>['watcher'];

export function timeSummary(time: TimeAccounting): string {
  return `Repair ${time.repairMs} ms; drift ${time.driftMs} ms; flaky ${time.flakyMs} ms; idle ${time.idleMs} ms.`;
}

export function watcherSummary(watch: WatcherActivity): string {
  return `${watch.scansQueued} Scout refreshes, ${watch.sonarRechecks} SonarQube rechecks, ${watch.flakyRounds} flaky rounds, ` +
    `${watch.flakyDiagnosesQueued} flaky diagnoses queued, ${watch.driftAlarms} drift alarms; ${driftSummary(watch.drift)}.`;
}

function driftSummary(drift: WatchStateFile['drift'] | undefined): string {
  return `${drift?.fetches ?? 0} upstream fetches (${drift?.fetchFailures ?? 0} failed), ` +
    `${drift?.backlogSteps ?? 0} backlog and ${drift?.arrivedSteps ?? 0} new drift steps`;
}
