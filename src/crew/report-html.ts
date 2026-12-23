import { groupProblems, type CrewActivity, type ProblemGroup } from './roles/reporter.js';
import { formatDurationCompact, timeSummary, watcherSummary } from './report-runtime.js';

type Text = (value: unknown) => string;

function renderPr(pr: CrewActivity['prs'][number], text: Text): string {
  return `<article class="panel">
    <h4>PR #${text(pr.pr)} — ${text(pr.state)}</h4>
    <p><code>${text(pr.commit)}</code> · SonarQube: <strong>${text(pr.sonar)}</strong> · ${text(pr.reason)}</p>
    ${pr.publicTests ? `<p>Public tests: ${text(pr.publicTests.outcome)} · Additive tests: ${text(pr.additiveTests?.outcome)}</p>` : ''}
    <details><summary>SonarQube and Publisher history</summary>
      <ul>${pr.history.map((row) => `<li>${text(row.at)} · <code>${text(row.commit)}</code> · evaluation ${text(row.sequence)}: ${text(row.sonar)} — ${text(row.reason)}</li>`).join('')}</ul>
      <ul>${pr.outcomes.map((row) => `<li>${text(row.at)} · <code>${text(row.commit)}</code> · ${text(row.kind)} — ${text(row.reason)}</li>`).join('')}</ul>
    </details>
  </article>`;
}

function renderJob(job: CrewActivity['jobs'][number], text: Text): string {
  return `<details class="panel"><summary>${text(job.jobId)}${job.title ? ` · ${text(job.title)}` : ''}</summary>
    <ol>${job.handoffs.map((h) => `<li>${text(h.from)} → ${text(h.to)}: <strong>${text(h.kind)}</strong> · attempt ${text(h.attempt)} (${text(h.status)}) — ${text(h.why)}${h.detail && h.detail !== h.why ? `; ${text(h.detail)}` : ''}${h.acknowledgement ? `; ${text(h.acknowledgement)}` : ''}</li>`).join('')}</ol>
    <details><summary>Journal steps</summary><ul>${job.journal.map((row) => `<li>${text(row.at)} · ${text(row.stepId)}: ${text(row.status)}</li>`).join('')}</ul></details>
  </details>`;
}

function renderProblem(problem: ProblemGroup, text: Text): string {
  const full = problem.reasons.join('\n\n');
  return `<li><strong>${text(problem.kind)}</strong> · ${text(problem.target)} — ${text(problem.headline)}${full === problem.headline ? '' : `<details><summary>Recorded output</summary><pre style="white-space:pre-wrap">${text(full)}</pre></details>`}</li>`;
}

export function renderCrewActivity(activity: CrewActivity, text: Text): string {
  const { runId, ended, problems, jobs, prs, pauses, budget } = activity;
  const elapsedMs = activity.endedAtMs === undefined ? undefined : Math.max(0, activity.endedAtMs - activity.startedAtMs);
  const elapsedPart = elapsedMs === undefined ? '' : ` · elapsed ${text(formatDurationCompact(elapsedMs))}`;
  const repairPart =
    activity.repairWindow?.durationMs !== null && activity.repairWindow?.durationMs !== undefined
      ? ` · repair window ${text(formatDurationCompact(activity.repairWindow.durationMs))}`
      : '';
  const restartsHtml =
    activity.recoveries && activity.recoveries.totalCount > 0
      ? `<h3>Controller restarts &amp; recovery</h3>
    <p>${text(activity.recoveries.summaryLine)}</p>
    <ul>${activity.recoveries.events.map((ev) => `<li>${text(ev.timestamp)} · <strong>${text(ev.kind)}</strong> · ${text(ev.reason)}</li>`).join('')}</ul>`
      : '';
  return `<section aria-label="Crew Activity">
    <h2>Crew Activity</h2>
    <p>Run ${text(runId)} · ended: ${text(ended)} · started ${text(new Date(activity.startedAtMs).toISOString())} · deadline ${text(new Date(activity.deadlineMs).toISOString())}${elapsedPart}${repairPart}</p>
    <h3>Problems first</h3>
    ${problems.length ? `<details><summary>Every recorded problem (${text(groupProblems(problems).length)})</summary><ul>${groupProblems(problems).map((p) => renderProblem(p, text)).join('')}</ul></details>` : '<p>No problems recorded.</p>'}
    ${activity.time ? `<h3>Time totals</h3><p>${text(timeSummary(activity.time, elapsedMs))}</p>` : ''}
    ${restartsHtml}
    ${activity.watcher ? `<h3>Watcher activity</h3><p>${text(watcherSummary(activity.watcher))}</p>` : ''}
    <h3>Pull requests — latest recorded state</h3>
    ${prs.map((pr) => renderPr(pr, text)).join('') || '<p>No PRs recorded.</p>'}
    <h3>Service-limit pauses</h3>
    ${pauses.length ? `<ul>${pauses.map((p) => `<li>${text(new Date(p.since).toISOString())} · ${text(p.service)} paused until ${text(new Date(p.notBefore).toISOString())} — ${text(p.reason)}</li>`).join('')}</ul>` : '<p>No service-limit pauses recorded.</p>'}
    <details><summary>Job handoffs (${text(jobs.length)})</summary>
    ${jobs.map((job) => renderJob(job, text)).join('') || '<p>No jobs recorded.</p>'}</details>
    <p>Budget: $${text(budget.committedUsd)} committed of $${text(budget.capUsd)}; ${text(budget.unsettled)} unsettled reservations.</p>
    <p>PR states above include later evaluations. Evidence receipts in the decision queue remain as originally issued.</p>
  </section>`;
}
