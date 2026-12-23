import path from 'node:path';
import { readWatchState, type TimeAccounting, type WatchStateFile } from '../watch-shift.js';
import { readRunLogEvents } from './runlog.js';

export function readCrewRuntime(stateDir: string, runId: string) {
  const watch = readWatchState(stateDir);
  const own = watch?.shiftId === runId ? watch : undefined;
  const { events } = readRunLogEvents(path.join(stateDir, 'runs', `${runId}.jsonl`));
  const lastSteps = new Map<string, string>();
  const counts = {
    scansQueued: 0,
    totalScoutScans: 0,
    sonarRechecks: 0,
    publisherSonarChecks: 0,
    flakyDiagnosesQueued: 0,
    driftAlarms: 0,
  };
  const driftAlarmPrs = new Set<string>();
  for (const event of events) {
    if (event.event === 'step_start' || event.event === 'step_end') {
      lastSteps.set(event.jobId, `${event.role}: ${event.detail || event.event}${event.event === 'step_start' ? ' (no recorded completion)' : ''}`);
    }
    if (event.role === 'scout' && event.event === 'step_end' && event.detail.startsWith('Scout tick ')) {
      counts.totalScoutScans++;
    }
    if (event.role === 'publisher' && event.event === 'step_end' && event.detail.startsWith('SonarQube poll for PR #')) {
      counts.publisherSonarChecks++;
    }
    if (event.role !== 'watcher') continue;
    if (event.event === 'recheck') counts.sonarRechecks++;
    else if (event.event === 'handoff') {
      if (event.detail.includes('scout: tick')) counts.scansQueued++;
      else if (event.detail.includes('scout: flaky_detected')) counts.flakyDiagnosesQueued++;
      else if (event.detail.includes('reporter: needs_human')) {
        counts.driftAlarms++;
        if (event.jobId.startsWith('drift:')) {
          try {
            const parsed = JSON.parse(event.jobId.slice('drift:'.length)) as unknown;
            if (Array.isArray(parsed) && typeof parsed[0] === 'string') driftAlarmPrs.add(parsed[0]);
          } catch { /* ignore malformed target */ }
        }
      }
    }
  }
  const flakyTrials = own
    ? Object.values(own.flaky).reduce((sum, entry) => sum + (entry.runs ?? 0), 0)
    : 0;
  return {
    lastSteps,
    time: own?.accounting ?? { repairMs: 0, driftMs: 0, flakyMs: 0, idleMs: 0 },
    watcher: {
      ...counts,
      flakyRounds: own?.doneRounds.length ?? 0,
      flakyTrials,
      driftAlarmPrCount: driftAlarmPrs.size,
      drift: own?.drift,
    },
  };
}

export type WatcherActivity = ReturnType<typeof readCrewRuntime>['watcher'];

export function formatDurationCompact(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m ${s % 60}s`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

export function timeSummary(time: TimeAccounting, elapsedMs?: number): string {
  const base = `Repair ${time.repairMs} ms (incl. Scout scans and SonarQube polling); drift ${time.driftMs} ms; flaky ${time.flakyMs} ms; idle ${time.idleMs} ms.`;
  if (typeof elapsedMs !== 'number' || !Number.isFinite(elapsedMs) || elapsedMs < 0) {
    return base;
  }
  const trackedMs = time.repairMs + time.driftMs + time.flakyMs + time.idleMs;
  const overheadMs = Math.max(0, Math.round(elapsedMs) - trackedMs);
  return (
    `${base} Overhead (controller and restarts) ${overheadMs} ms (${formatDurationCompact(overheadMs)}); ` +
    `tracked + overhead = ${trackedMs + overheadMs} ms (${formatDurationCompact(trackedMs + overheadMs)}).`
  );
}

export function watcherSummary(watch: WatcherActivity): string {
  const extraParts: string[] = [];
  if (watch.totalScoutScans && watch.totalScoutScans > watch.scansQueued) {
    extraParts.push(`${watch.totalScoutScans} total Scout scans incl. initial`);
  }
  if (watch.publisherSonarChecks && watch.publisherSonarChecks > 0) {
    extraParts.push(`${watch.publisherSonarChecks} Publisher SonarQube PR checks`);
  }
  if (watch.flakyTrials && watch.flakyTrials > 0) {
    extraParts.push(`${watch.flakyTrials} flaky trials`);
  }
  if (watch.driftAlarmPrCount && watch.driftAlarmPrCount > 0) {
    extraParts.push(`${watch.driftAlarmPrCount} distinct PRs alarmed`);
  }
  const suffix = extraParts.length > 0 ? ` (${extraParts.join('; ')})` : '';
  return `${watch.scansQueued} Scout refreshes, ${watch.sonarRechecks} SonarQube rechecks, ${watch.flakyRounds} flaky rounds, ` +
    `${watch.flakyDiagnosesQueued} flaky diagnoses queued, ${watch.driftAlarms} drift alarms; ${driftSummary(watch.drift)}${suffix}.`;
}

function driftSummary(drift: WatchStateFile['drift'] | undefined): string {
  return `${drift?.fetches ?? 0} upstream fetches (${drift?.fetchFailures ?? 0} failed), ` +
    `${drift?.backlogSteps ?? 0} backlog and ${drift?.arrivedSteps ?? 0} new drift steps`;
}
