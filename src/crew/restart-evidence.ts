/** What the run log proves about each controller restart: when it came back, and which steps the stop cut off. */
import type { RunLogEvent } from './runlog.js';

export interface InterruptedStep {
  readonly role: string;
  readonly jobId: string;
  readonly detail: string;
  /** The restarted controller started the same step again. */
  readonly startedAgain: boolean;
}

export interface RestartEvidence {
  readonly restartedAt: string;
  readonly interrupted: readonly InterruptedStep[];
}

const stepKey = (event: RunLogEvent): string => JSON.stringify([event.role, event.jobId]);

export function restartEvidence(events: readonly RunLogEvent[]): RestartEvidence[] {
  const restarts: RestartEvidence[] = [];
  let open = new Map<string, RunLogEvent>();
  let started = false;
  events.forEach((event, index) => {
    if (event.role === 'controller' && event.event === 'start') {
      if (started) {
        const later = events.slice(index + 1);
        const at = Date.parse(event.at);
        restarts.push({
          restartedAt: Number.isFinite(at) ? new Date(at).toISOString() : event.at,
          interrupted: [...open.values()].map(({ role, jobId, detail }) => ({
            role,
            jobId,
            detail,
            startedAgain: later.some((e) => e.event === 'step_start' && e.role === role && e.jobId === jobId && e.detail === detail),
          })),
        });
      }
      started = true;
      open = new Map();
    } else if (event.event === 'step_start') {
      open.set(stepKey(event), event);
    } else if (event.event === 'step_end') {
      open.delete(stepKey(event));
    }
  });
  return restarts;
}

export function describeInterrupted(steps: readonly InterruptedStep[]): string {
  if (steps.length === 0) return 'the run log shows no unfinished step, so what it interrupted is unknown';
  return steps
    .map((s) => `cut off ${s.role} step "${s.detail}", which ${s.startedAgain ? 'was started again after the restart' : 'the log does not show starting again'}`)
    .join('; ');
}
