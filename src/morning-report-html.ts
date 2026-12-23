import fs from 'node:fs';
import { renderCrewActivity } from './crew/report-html.js';
import path from 'node:path';
import { redactSecrets } from './isolation.js';
import type { FlakyDiagnosisRecord } from './types.js';
import { CLIENT_PUBLIC_WORD } from './crew/honest.js';
import { MORNING_REPORT_CSS } from './morning-report-css.js';
import { renderAlso, renderEarlierPrs, renderFlakyTable, renderGates, renderNight, renderQueueHead, renderVerdict, sharedGates, sharedRule } from './morning-report-front.js';
import type { MorningTimeAccounting, MorningWatchFlaky } from './morning-drift.js';
import {
  buildMorningReport,
  sanitizeMorningReportForExport,
  type MorningCandidateCard,
  type MorningReportBuildOptions,
  type MorningReportData,
  type RejectedAttemptEntry,
  type ShiftSummary,
} from './morning-report.js';

export interface MorningReportRenderOptions {
  readonly mode?: 'live' | 'static';
  readonly csrfToken?: string;
}

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeText(value: unknown): string {
  return escapeHtml(redactSecrets(String(value ?? '')));
}

export function sanitizeExternalUrl(raw: string | null | undefined): string | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 10) : 'Missing';
}

function formatUsd(val: number | null | undefined): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return 'Missing';
  const fixed6 = Number(val.toFixed(6));
  if (Math.abs(fixed6 * 10_000 - Math.round(fixed6 * 10_000)) < 1e-6) {
    return `$${fixed6.toFixed(4)}`;
  }
  // Not a multiple of 0.0001, so six decimals end in at most one zero.
  return `$${fixed6.toFixed(6).replace(/0$/, '')}`;
}

function formatDuration(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return 'Missing';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const totalSec = Math.round(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function formatIsoCompact(iso: string | null | undefined): string {
  if (!iso) return 'Missing';
  return iso.replace('T', ' ').replace(/\.\d+Z$/, ' UTC').replace(/Z$/, ' UTC');
}

function renderExternalLink(url: string | null | undefined, label: string): string {
  const safe = sanitizeExternalUrl(url);
  if (!safe) {
    return `<span class="missing">${safeText(label)}</span>`;
  }
  return `<a class="ext-link" href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${safeText(label)} ↗</a>`;
}

function sonarBadgeClass(status: string | null, commitBound: boolean | null): string {
  if (status === 'passed' && commitBound) return 'badge-pass';
  if (status === 'unavailable' || !commitBound) return 'badge-warn';
  return 'badge-fail';
}

function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function formatSpendSubline(spend: ShiftSummary['spend']): string {
  const capLabel = spend.totalCapUsd === null ? 'Cap missing' : `$${spend.totalCapUsd.toFixed(2)} cap`;
  const parts = [capLabel, `${pluralize(spend.attemptCount, 'Tirion attempt', 'Tirion attempts')}`];
  if (spend.unsettledReservationCount > 0) {
    parts.push(
      `${spend.unsettledReservationCount} unsettled ($${spend.activeUnsettledUsd.toFixed(2)})`,
    );
  }
  return parts.join(' · ');
}

function formatShiftSourcesLine(stateSources: readonly string[]): string {
  if (stateSources.length > 1) {
    return `Aggregated from ${stateSources.length} state dirs (${stateSources.join(', ')})`;
  }
  if (stateSources.length === 1) {
    return `State dir: ${stateSources[0]}`;
  }
  return '';
}

function renderSchedulerTelemetryHtml(summary: ShiftSummary): string {
  const sched = summary.scheduler;
  if (!sched?.available) return '';

  const quarantineItems =
    sched.quarantine.items.length > 0
      ? sched.quarantine.items
          .map(
            (q) =>
              `<li><span class="pill badge-fail">Quarantined</span> <code>${safeText(q.findingId)}</code> (${safeText(q.ruleId)} · <code>${safeText(q.file)}#${safeText(q.symbol)}</code>) · ${q.failureCount} failure(s) · ${safeText(q.reason ?? 'Repeated failures')}</li>`,
          )
          .join('')
      : '<li class="muted">No poison tasks quarantined.</li>';

  const reusedItems =
    sched.reusedExistingPrs.items.length > 0
      ? sched.reusedExistingPrs.items
          .map(
            (r) =>
              `<li><span class="pill badge-neutral">Reused PR</span> <code>${safeText(r.findingId)}</code> · ${r.prUrl ? renderExternalLink(r.prUrl, `#${r.prNumber ?? 'PR'}`) : `<code>${safeText(r.branchName ?? 'existing')}</code>`} (<code>${safeText(r.branchName ?? 'unknown')}</code>)</li>`,
          )
          .join('')
      : '';

  const perSessionLabel =
    sched.pacing.perSessionCapUsd === null
      ? 'Missing'
      : `$${sched.pacing.perSessionCapUsd.toFixed(2)}/session`;
  const providerCapNote =
    sched.pacing.providerCapCount > 0
      ? ` · Provider cap events: <strong>${sched.pacing.providerCapCount}</strong> (${safeText(sched.pacing.lastProviderCapReason ?? 'recorded')})`
      : '';

  return `
    <details class="disclosure" open>
      <summary>Overnight Scheduler &amp; Pacing (status: ${safeText(sched.status ?? 'unknown')} · ${sched.quarantine.count} quarantined · ${sched.pacing.pacingWaitsCount} pacing waits)</summary>
      <div class="disclosure-body">
        <div class="subline">
          Shift ID: <code>${safeText(sched.shiftId ?? 'Missing')}</code> ·
          Resumes: <strong>${sched.resumeCount}</strong> ·
          Last Heartbeat: <strong>${safeText(formatIsoCompact(sched.heartbeat.lastHeartbeatAt))}</strong> (phase: <code>${safeText(sched.heartbeat.phase ?? 'unknown')}</code>)
        </div>
        <div class="subline">
          Pacing: ${safeText(perSessionLabel)} ·
          Pacing Waits: <strong>${sched.pacing.pacingWaitsCount}</strong> (${safeText(formatDuration(sched.pacing.totalPacingWaitMs))})${providerCapNote}
        </div>
        ${sched.stopReason ? `<div class="subline">Stop Reason: ${safeText(sched.stopReason)}</div>` : ''}
        <ul class="event-list">${quarantineItems}${reusedItems}</ul>
      </div>
    </details>`;
}

function renderShiftSummarySection(summary: ShiftSummary): string {
  const { shiftWindow, scout, counts, spend, recoveries } = summary;
  const committedUsd = spend.totalSettledUsd + spend.activeUnsettledUsd;
  const spendPct =
    spend.totalCapUsd && spend.totalCapUsd > 0
      ? Math.min(100, (committedUsd / spend.totalCapUsd) * 100)
      : 0;
  const spendSub = formatSpendSubline(spend);
  const sourcesNote = formatShiftSourcesLine(summary.stateSources);
  const queueTotal =
    counts.readyForApproval +
    counts.needsReviewOrBlocked +
    counts.humanApproved +
    counts.humanRejected;

  const scoutSkipPills =
    scout.available && scout.skipReasonBreakdown
      ? Object.entries(scout.skipReasonBreakdown)
          .sort(([, a], [, b]) => b - a)
          .map(
            ([reason, count]) =>
              `<span class="mini-pill">${safeText(reason.replaceAll('_', ' '))}: <strong>${count}</strong></span>`,
          )
          .join('')
      : '';

  const recoveryItems =
    recoveries.events.length > 0
      ? recoveries.events
          .map((ev) => {
            const kindLabel =
              ev.kind === 'crash_recovery'
                ? 'Crash Recovery'
                : ev.kind === 'controller_restart'
                  ? 'Controller Restart'
                  : 'Requeue';
            const kindClass =
              ev.kind === 'crash_recovery'
                ? 'badge-warn'
                : ev.kind === 'controller_restart'
                  ? 'badge-action'
                  : 'badge-neutral';
            return `<li>
              <span class="pill ${kindClass}">${safeText(kindLabel)}</span>
              <code>${safeText(ev.runId)}</code> (${safeText(ev.stateLabel)}) · <code>${safeText(ev.reason)}</code> · <span class="muted">${safeText(formatIsoCompact(ev.timestamp))}</span>
            </li>`;
          })
          .join('')
      : '<li class="muted">No crash or requeue recoveries recorded.</li>';

  const shiftWindowText =
    shiftWindow.startedAt && shiftWindow.endedAt
      ? `${formatIsoCompact(shiftWindow.startedAt)} → ${formatIsoCompact(shiftWindow.endedAt)}`
      : 'Missing (no runs recorded)';

  const repairWindowHtml =
    summary.repairWindow?.startedAt && summary.repairWindow?.endedAt
      ? ` · Repair Window: ${safeText(formatIsoCompact(summary.repairWindow.startedAt))} → ${safeText(formatIsoCompact(summary.repairWindow.endedAt))} (<strong>${safeText(formatDuration(summary.repairWindow.durationMs))}</strong>)`
      : '';

  const spanLabel =
    summary.stateSources.length > 1
      ? 'Span'
      : summary.isShift === false
        ? 'Time between first and last record (not a shift)'
        : 'Elapsed';

  let scoutMain = 'Missing';
  let scoutSub = 'No scout ranking data found';
  if (scout.available && scout.totalOpenIssues !== null) {
    scoutMain = `${scout.totalOpenIssues} open`;
    scoutSub = `${scout.replayableIssues ?? 'Missing'} eligible · ${scout.skippedIssues ?? 'Missing'} skipped`;
  } else if (scout.available && scout.replayableIssues !== null) {
    scoutMain = `${scout.replayableIssues} candidates`;
    const parts = [
      `${scout.admittedJobs ?? 'Missing'} admitted`,
      scout.skippedIssues === null ? 'skips not recorded' : `${scout.skippedIssues} covered by open PRs`,
    ];
    if (scout.scoutScansCompleted) {
      parts.push(`${scout.scoutScansCompleted} scans`);
    }
    scoutSub = parts.join(' · ');
  }

  const recoverySub =
    recoveries.controllerRestartCount && recoveries.controllerRestartCount > 0
      ? `${recoveries.controllerRestartCount} ${recoveries.proofMode === 'automated_taskkill' ? 'automated ' : ''}restarts · interrupted work recorded for ${recoveries.explainedRestartCount ?? 0}`
      : `${recoveries.crashRecoveryCount} crash stale · ${recoveries.requeueCount} requeues`;

  return `
  <section class="panel summary-section" aria-label="Shift Summary">
    <div class="section-head">
      <div>
        <h2>Shift Summary</h2>
        <div class="subline">Window: ${safeText(shiftWindowText)} · ${spanLabel}: <strong>${safeText(formatDuration(shiftWindow.durationMs))}</strong>${repairWindowHtml}${sourcesNote ? ` · ${safeText(sourcesNote)}` : ''}</div>
      </div>
      <div class="source-chips">
        ${summary.stateSources.map((s) => `<span class="mini-pill">state: ${safeText(s)}</span>`).join('')}
      </div>
    </div>

    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">Scouted Findings</div>
        <div class="kpi-val">${safeText(scoutMain)}</div>
        <div class="kpi-sub">${safeText(scoutSub)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Runs Attempted</div>
        <div class="kpi-val">${safeText(pluralize(counts.attemptedRuns, 'run', 'runs'))}</div>
        <div class="kpi-sub">${counts.verifiedRuns} verified · ${counts.failedOrIncompleteRuns} failed/incomplete</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">9 AM Decision Queue</div>
        <div class="kpi-val">${counts.readyForApproval} ready of ${queueTotal}</div>
        <div class="kpi-sub">${counts.behavioralReplayCandidates} behavioral replay · ${counts.staticRecheckCandidates} static re-check · ${counts.rerunStatisticsCandidates} rerun stats · ${counts.flakyDiagnosesCount} flaky diagnoses · ${counts.needsReviewOrBlocked} blocked/local</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Tirion Spend vs Cap</div>
        <div class="kpi-val">${safeText(formatUsd(spend.totalSettledUsd))}</div>
        <div class="kpi-sub">${safeText(spendSub)}</div>
        <div class="meter" aria-hidden="true"><span style="width:${spendPct.toFixed(1)}%"></span></div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Recoveries Performed</div>
        <div class="kpi-val">${recoveries.totalCount}</div>
        <div class="kpi-sub">${safeText(recoverySub)}</div>
      </div>
    </div>

    ${
      scout.available
        ? `<details class="disclosure">
      <summary>SonarCloud Scout Breakdown (${safeText(scout.projectKey ?? 'Missing')} @ ${safeText(scout.branch ?? 'Missing')} · ${safeText(shortSha(scout.analyzedBranchSha))})</summary>
      <div class="disclosure-body">
        <div class="subline">Source: <code>${safeText(scout.sourceLabel ?? 'Missing')}</code> · Fetched: ${safeText(formatIsoCompact(scout.fetchedAt))}</div>
        <div class="pill-row">${scoutSkipPills || '<span class="muted">No skip breakdown recorded.</span>'}</div>
      </div>
    </details>`
        : ''
    }

    ${renderSchedulerTelemetryHtml(summary)}

    <details class="disclosure">
      <summary>Omega Recovery Events (${recoveries.totalCount})</summary>
      <div class="disclosure-body">
        <ul class="event-list">${recoveryItems}</ul>
      </div>
    </details>
  </section>`;
}

function formatFindingLocation(file: string | null, line: number | null): string {
  if (!file) return 'Missing';
  return line === null ? file : `${file}:${line}`;
}

function renderFindingAndMinimization(card: MorningCandidateCard): string {
  const f = card.finding;
  const m = card.minimization;
  const locText = formatFindingLocation(f.file, f.line);
  const sonarLink = f.sonarIssueUrl
    ? renderExternalLink(f.sonarIssueUrl, f.sonarIssueKey ?? 'Open Sonar Issue')
    : '<span class="missing">Missing (local static finding)</span>';

  let minimizationHtml: string;
  if (m.status === 'not_applicable' && m.notApplicableReason) {
    minimizationHtml = `<div class="kv-list">
        <div><span class="kv-k">Status</span><span class="pill badge-neutral">Not Applicable</span></div>
        <div><span class="kv-k">Reason</span><span>${safeText(m.notApplicableReason)}</span></div>
      </div>`;
  } else if (m.available) {
    const probeLine = m.probeMode
      ? `<div><span class="kv-k">Probe Mode</span><code>${safeText(m.probeMode)}</code></div>`
      : '';
    minimizationHtml = `<div class="kv-list">
        <div><span class="kv-k">Failing Input</span><code class="code-fail">${safeText(m.minimalInput ?? 'Missing')}</code></div>
        <div><span class="kv-k">Passing Neighbor</span><code class="code-pass">${safeText(m.boundaryNeighbor ?? 'Missing')}</code></div>
        <div><span class="kv-k">Strategy</span><span>${safeText(m.strategy ?? 'Missing')} (${m.evaluationsCount ?? 'Missing'} evals)</span></div>
        ${probeLine}
        <div><span class="kv-k">Path Hit</span><span>${m.pathConfirmed ? 'Confirmed' : 'Unconfirmed'}${m.pathLinesHit.length > 0 ? ` · lines ${safeText(m.pathLinesHit.join(', '))}` : ''}</span></div>
      </div>`;
  } else {
    minimizationHtml = '<div class="missing">Missing — no input minimization provenance recorded for this run.</div>';
  }

  return `
  <div class="detail-grid">
    <div class="detail-box">
      <h3>Sonar / Static Finding</h3>
      <div class="kv-list">
        <div><span class="kv-k">Rule</span><code>${safeText(f.ruleId ?? 'Missing')}</code></div>
        <div><span class="kv-k">Location</span><code>${safeText(locText)}</code>${f.symbol ? ` · <code>${safeText(f.symbol)}</code>` : ''}</div>
        <div><span class="kv-k">Finding Link</span><span>${sonarLink}${f.relatedIssueCount > 0 ? ` <span class="muted">(+${f.relatedIssueCount} related)</span>` : ''}</span></div>
        <div><span class="kv-k">Source</span><span>${safeText(f.source ?? 'Missing')} · severity ${safeText(f.severity ?? 'Missing')}</span></div>
      </div>
    </div>
    <div class="detail-box">
      <h3>Minimized Input</h3>
      ${minimizationHtml}
    </div>
  </div>`;
}

function renderLaneAAuthorDetailHtml(prov: NonNullable<MorningCandidateCard['additiveTestProvenance']>): string {
  if (prov.authoringMethod === 'template_generated') {
    return ` · template <code>${safeText(prov.templateId ?? 'unknown')}@${safeText(prov.templateVersion ?? '0.0.0')}</code>`;
  }
  if (prov.authoringMethod === 'tirion_authored') {
    return ` · session <code>${safeText(prov.authoringSessionId ?? 'unknown')}</code> ($${prov.authoringCostUsd.toFixed(4)})`;
  }
  if (prov.authorName) {
    return ` · author <strong>${safeText(prov.authorName)}</strong>`;
  }
  if (prov.authoringSessionId) {
    return ` · session <code>${safeText(prov.authoringSessionId)}</code> ($${prov.authoringCostUsd.toFixed(4)})`;
  }
  return '';
}

function renderLaneAProvenanceBox(card: MorningCandidateCard): string {
  const prov = card.additiveTestProvenance;
  if (!prov) return '';
  if (!Array.isArray(prov.expectedBehaviorSources) || typeof prov.frozenTestSha256 !== 'string' ||
      typeof prov.validation?.negativeControlPassed !== 'boolean' || typeof prov.authoringCostUsd !== 'number') {
    return `<div class="detail-box"><h3>Lane A — Additive Regression Test Provenance</h3>
      <p>${safeText(prov.authoringMethod)} · Incomplete recorded provenance; check details are unavailable.</p></div>`;
  }
  const prFileRow = prov.commitToPr === false
    ? `<div><span class="kv-k">PR Additive File</span><span>None committed (frozen controller evidence only · SHA-256 <code>${safeText(prov.frozenTestSha256.slice(0, 14))}</code>) — ${safeText(prov.prTestOmittedReason ?? 'timing check kept controller-only')}</span></div>`
    : `<div><span class="kv-k">Additive File</span><code>${safeText(prov.proposedPrTestPath)}</code> (${prov.testLineCount} lines · SHA-256 <code>${safeText(prov.frozenTestSha256.slice(0, 14))}</code>)</div>`;
  const independentSourceRow = prov.independentBehaviorSource
    ? `<div><span class="kv-k">Independent Source</span><code>${safeText(prov.independentBehaviorSource.kind)}</code> · <code>${safeText(prov.independentBehaviorSource.reference)}</code> — ${safeText(prov.independentBehaviorSource.statement)}</div>`
    : '';
  return `
  <div class="detail-box" style="margin-bottom: 10px;">
    <h3>Lane A — Additive Regression Test Provenance</h3>
    <div class="kv-list">
      <div><span class="kv-k">Authoring</span><code>${safeText(prov.authoringMethod)}</code>${renderLaneAAuthorDetailHtml(prov)}</div>
      <div><span class="kv-k">Expected Source</span><span>${prov.expectedBehaviorSources.map((s) => `<code>${safeText(s)}</code>`).join(', ')}</span></div>
      ${independentSourceRow}
      <div><span class="kv-k">Rationale</span><span>${safeText(prov.expectedBehaviorRationale)}</span></div>
      ${prFileRow}
      <div><span class="kv-k">Pre-Freeze Checks</span><span>negative control: <strong>${prov.validation.negativeControlPassed ? 'PASS' : 'FAIL'}</strong> · base failure: <code>${safeText(prov.validation.baseDefectFailureKind)}</code> · V8 hits: <strong>${prov.validation.coverageLineHits ?? 0}</strong> · source-read detected: <strong>${prov.validation.sourceTextReadDetected ? 'YES' : 'NO'}</strong></span></div>
    </div>
  </div>`;
}

function renderReplayAndTests(card: MorningCandidateCard): string {
  const r = card.replay;
  const pt = card.publicTests;
  const isBehavioral = card.evidenceKind === 'behavioral_replay';
  const isRerunStats = card.evidenceKind === 'rerun_statistics';

  if (isRerunStats && card.rerunStatistics) {
    const rs = card.rerunStatistics;
    const basePct = (rs.baseFlakeRate * 100).toFixed(1);
    const candPct = rs.candidateFlakeRate === null ? 'n/a' : `${(rs.candidateFlakeRate * 100).toFixed(1)}%`;
    const ubPct = rs.zeroFailureUpperBound95 === null ? 'n/a' : `<= ${(rs.zeroFailureUpperBound95 * 100).toFixed(1)}%`;
    return `
  <div class="detail-grid">
    <div class="detail-box">
      <h3>Rerun Statistics (Base vs Candidate)</h3>
      <div class="replay-compare">
        <div class="replay-col">
          <div class="replay-role">Base Flake Rate <code>${safeText(shortSha(r.baseCommit))}</code></div>
          <span class="pill badge-warn">${rs.baseFailures}/${rs.baseRuns} FAILED (${safeText(basePct)}%)</span>
          <div class="muted small">95% Wilson CI [${(rs.baseWilsonCi95[0] * 100).toFixed(1)}%, ${(rs.baseWilsonCi95[1] * 100).toFixed(1)}%]</div>
        </div>
        <div class="replay-col">
          <div class="replay-role">Candidate Reruns <code>${safeText(shortSha(r.headCommit))}</code></div>
          <span class="pill ${rs.candidateFailures === 0 && rs.candidateRuns > 0 ? 'badge-pass' : 'badge-fail'}">${rs.candidateFailures}/${rs.candidateRuns} FAILED (${safeText(candPct)})</span>
          <div class="muted small">95% upper bound ${safeText(ubPct)} · p-value ${safeText(rs.pValueUnderBaseRate ?? 'n/a')}</div>
        </div>
      </div>
      <div class="small muted">rerun statistics: rule <code>${safeText(rs.statisticalRule.ruleName)}</code> · root cause <code>${safeText(rs.diagnosis.rootCauseLocation)}</code> · ${safeText(rs.diagnosis.summary)}</div>
    </div>
    <div class="detail-box">
      <h3>Protected Tests &amp; Diagnosis</h3>
      <div class="kv-list">
        <div><span class="kv-k">Suite</span><code>${safeText(rs.suiteFile)}</code></div>
        <div><span class="kv-k">Protected Tests</span><span>${pt.protectedPreserved ? 'Preserved' : 'Violated'} (${pt.preExistingCount ?? 'Missing'} protected · +${pt.additiveCount ?? 0} additive)</span></div>
        <div><span class="kv-k">Order / TZ</span><span>${safeText(rs.diagnosis.orderDependenceDetail)} · ${safeText(rs.diagnosis.environmentDependenceDetail)}</span></div>
      </div>
    </div>
  </div>`;
  }

  let baseStatusText = 'Missing';
  let baseBadge = 'badge-neutral';
  if (r.baseEvidencePassed === false) {
    baseStatusText = isBehavioral ? 'FAIL (Reproduced)' : 'FLAGGED CONSTRUCT PRESENT';
    baseBadge = isBehavioral ? 'badge-fail' : 'badge-warn';
  } else if (r.baseEvidencePassed === true) {
    baseStatusText = isBehavioral ? 'PASS (Unexpected)' : 'CONSTRUCT NOT FOUND';
    baseBadge = 'badge-warn';
  }

  let headStatusText = 'Missing';
  let headBadge = 'badge-neutral';
  if (r.headEvidencePassed === true) {
    headStatusText = isBehavioral ? 'PASS (Fixed)' : 'CONSTRUCT REMOVED';
    headBadge = 'badge-pass';
  } else if (r.headEvidencePassed === false) {
    headStatusText = isBehavioral ? 'FAIL (Unfixed)' : 'CONSTRUCT STILL PRESENT';
    headBadge = 'badge-fail';
  }

  let pubCountText = 'Missing';
  if (pt.parsedPassedCount !== null) {
    pubCountText = `${pt.parsedPassedCount} passed${pt.parsedFailedCount ? `, ${pt.parsedFailedCount} failed` : ''}`;
  } else if (pt.passed !== null) {
    pubCountText = pt.passed ? 'Passed' : 'Failed';
  }

  let pubPillClass = 'badge-neutral';
  let pubPillText = 'Missing';
  if (pt.outcome === 'not_run') {
    pubPillClass = 'badge-warn';
    pubPillText = 'NOT RUN';
    pubCountText = 'Not run';
  } else if (pt.outcome === 'unknown') {
    pubPillClass = 'badge-warn';
    pubPillText = 'UNKNOWN';
    pubCountText = 'Unknown (old receipt)';
  } else if (pt.passed === true) {
    pubPillClass = 'badge-pass';
    pubPillText = 'PASS';
  } else if (pt.passed === false) {
    pubPillClass = 'badge-fail';
    pubPillText = 'FAIL';
  }

  const sonarSummary = card.sonarGate.status === 'passed' ? 'OK' : (card.sonarGate.status ?? 'unavailable');
  const verdictFooter = isBehavioral
    ? `Replay <code>${safeText(r.replayId ?? 'Missing')}</code> · verdict <strong>${safeText(r.verdict ?? 'Missing')}</strong> · ${r.historyCount} total runs`
    : `static re-check: flagged construct ${r.headEvidencePassed ? 'removed' : 'still present'}; public tests ${pt.outcome === 'not_run' ? 'not run' : pt.outcome === 'unknown' ? 'unknown (old receipt)' : pt.passed ? 'pass' : 'fail'}; Sonar gate ${safeText(sonarSummary)} · check <code>${safeText(r.replayId ?? 'Missing')}</code>`;

  return `
  <div class="detail-grid">
    <div class="detail-box">
      <h3>${isBehavioral ? 'Baseline vs Candidate Behavioral Replay' : 'Static Re-check (Base vs Candidate)'}</h3>
      <div class="replay-compare">
        <div class="replay-col">
          <div class="replay-role">Baseline <code>${safeText(shortSha(r.baseCommit))}</code></div>
          <span class="pill ${baseBadge}">${safeText(baseStatusText)}</span>
          <div class="muted small">exit ${r.baseExitCode ?? 'n/a'} · ${safeText(formatDuration(r.baseDurationMs))}</div>
        </div>
        <div class="replay-col">
          <div class="replay-role">Candidate <code>${safeText(shortSha(r.headCommit))}</code></div>
          <span class="pill ${headBadge}">${safeText(headStatusText)}</span>
          <div class="muted small">exit ${r.headExitCode ?? 'n/a'} · ${safeText(formatDuration(r.headDurationMs))}</div>
        </div>
      </div>
      <div class="small muted">${verdictFooter}</div>
    </div>
    <div class="detail-box">
      <h3>Public Tests Run</h3>
      <div class="kv-list">
        <div><span class="kv-k">Result</span><span class="pill ${pubPillClass}">${pubPillText}</span> <span>${safeText(pubCountText)}</span></div>
        <div><span class="kv-k">Test Files</span><span>${pt.testFiles.length > 0 ? pt.testFiles.map((tf) => `<code>${safeText(tf)}</code>`).join(', ') : '<span class="missing">Missing</span>'}</span></div>
        <div><span class="kv-k">Protected Tests</span><span>${pt.protectedPreserved ? 'Preserved' : 'Violated'} (${pt.preExistingCount ?? 'Missing'} protected · +${pt.additiveCount ?? 0} additive)</span></div>
      </div>
      ${pt.summaryExcerpt ? `<div class="small muted mono-excerpt">${safeText(pt.summaryExcerpt)}</div>` : ''}
    </div>
  </div>`;
}

function renderGateReceiptDiff(card: MorningCandidateCard): string {
  const sg = card.sonarGate;
  const rc = card.receipt;
  const df = card.diffSize;

  const sonarBoundText = sg.commitBound ? 'SHA-bound' : 'Unbound / Not SHA-bound';
  const newIssuesText = sg.newIssuesCount === null ? 'Missing' : `${sg.newIssuesCount} new issues`;
  const diffHeadline = df.available
    ? `${df.filesChanged ?? '?'} file(s) · +${df.insertions ?? 0} / -${df.deletions ?? 0} (${df.totalChangedLines ?? '?'} lines)`
    : 'Missing';

  return `
  <div class="detail-grid detail-grid-3">
    <div class="detail-box">
      <h3>Sonar PR Gate</h3>
      <div class="pill-row">
        <span class="pill ${sonarBadgeClass(sg.status, sg.commitBound)}">${safeText(sg.status ?? 'Missing')}</span>
        <span class="pill ${sg.commitBound ? 'badge-pass' : 'badge-warn'}">${safeText(sonarBoundText)}</span>
      </div>
      <div class="kv-list">
        <div><span class="kv-k">Gate / Issues</span><span>${safeText(sg.qualityGateStatus ?? 'Missing')} · ${safeText(newIssuesText)}</span></div>
        <div><span class="kv-k">Analyzed SHA</span><code>${safeText(shortSha(sg.analyzedCommitSha))}</code> vs <code>${safeText(shortSha(rc.headCommit))}</code></div>
      </div>
      <div class="small muted">${safeText(sg.reason ?? 'Missing')}</div>
    </div>

    <div class="detail-box">
      <h3>Commit-Bound Receipt</h3>
      <div class="pill-row">
        <span class="pill ${rc.valid ? 'badge-pass' : 'badge-fail'}">${rc.valid ? 'VALID' : 'INVALID'}</span>
        <span class="mini-pill">v: ${safeText(rc.verifierVersion)}</span>
      </div>
      <div class="kv-list">
        <div><span class="kv-k">Receipt ID</span><code>${safeText(rc.receiptId)}</code></div>
        <div><span class="kv-k">Base → Head</span><code>${safeText(shortSha(rc.baseCommit))}</code> → <code>${safeText(shortSha(rc.headCommit))}</code></div>
      </div>
      ${
        rc.issues.length > 0
          ? `<div class="small text-fail">${safeText(rc.issues.join('; '))}</div>`
          : ''
      }
      <details class="disclosure compact">
        <summary>Digests &amp; Proof IDs</summary>
        <div class="disclosure-body small">
          <div>Omega Proof: <code>${safeText(rc.omegaProofReceiptId ?? 'Missing')}</code></div>
          <div>Evidence SHA-256: <code>${safeText(rc.evidenceSha256)}</code></div>
          <div>Patch SHA-256: <code>${safeText(rc.patchSha256)}</code></div>
          <div>Receipt Digest: <code>${safeText(rc.receiptDigest)}</code></div>
        </div>
      </details>
    </div>

    <div class="detail-box">
      <h3>Diff Size &amp; PR</h3>
      <div class="kv-list">
        <div><span class="kv-k">Diff Size</span><strong>${safeText(diffHeadline)}</strong></div>
        <div><span class="kv-k">PR State</span><span class="pill ${card.pr.prState === 'ready' ? 'badge-pass' : 'badge-draft'}">${safeText(card.pr.prState ?? 'Missing')}</span> <span class="muted small">${safeText(card.pr.publishMode ?? 'Missing')}</span></div>
        <div><span class="kv-k">Pull Request</span><span>${
          card.pr.prUrl
            ? renderExternalLink(card.pr.prUrl, `${card.pr.repoFullName ?? 'PR'} #${card.pr.prNumber ?? ''}`)
            : '<span class="missing">Local staged draft (no remote PR)</span>'
        }</span></div>
        <div><span class="kv-k">Spend</span><span>${safeText(formatUsd(card.spendUsd))} (${card.attemptsUsed ?? 'Missing'} attempt(s))</span></div>
      </div>
      ${df.diffStat ? `<details class="disclosure compact"><summary>View diff stat</summary><pre class="code-pre">${safeText(df.diffStat)}</pre></details>` : ''}
    </div>
  </div>`;
}

function renderAuditHistory(card: MorningCandidateCard): string {
  if (card.decisionHistory.length === 0) return '';
  const rows = card.decisionHistory
    .map((d) => {
      let badge = 'badge-neutral';
      if (d.action === 'approved') badge = 'badge-pass';
      else if (d.action === 'rejected' || d.action === 'approve_refused') badge = 'badge-fail';
      return `<li>
        <span class="pill ${badge}">${safeText(d.action)}</span>
        <span>${safeText(d.reason)}</span>
        <span class="muted small">· head <code>${safeText(shortSha(d.headCommit))}</code>${d.observedRemoteHead ? ` (remote <code>${safeText(shortSha(d.observedRemoteHead))}</code>)` : ''} · ${safeText(formatIsoCompact(d.createdAt))}</span>
      </li>`;
    })
    .join('');
  return `
  <div class="audit-box">
    <div class="audit-title">Decision Audit Trail</div>
    <ul class="event-list">${rows}</ul>
  </div>`;
}

function renderCardActions(card: MorningCandidateCard, mode: 'live' | 'static'): string {
  const key = escapeHtml(card.candidateKey);
  const head = escapeHtml(card.receipt.headCommit);
  const prDesc = card.pr.prUrl
    ? `${card.pr.repoFullName ?? ''} #${card.pr.prNumber ?? ''} (${card.pr.prUrl})`
    : 'Local draft (no remote PR)';
  const approveDisabled = mode === 'static' || !card.approvalEligibility.canApprove;
  const blockersNote =
    card.approvalEligibility.blockers.length > 0
      ? `<div class="blockers-note">Approve blocked: ${safeText(card.approvalEligibility.blockers.join(' · '))}</div>`
      : '';

  const isBehavioral = card.evidenceKind === 'behavioral_replay';
  const isRerunStats = card.evidenceKind === 'rerun_statistics';
  let replayBtnLabel = '▶ Re-run Static Check';
  let approvePlaceholder = 'Verified static re-check, public tests, and Sonar PR gate OK';
  if (isBehavioral) {
    replayBtnLabel = '▶ Replay Bundle';
    approvePlaceholder = 'Verified behavioral replay and Sonar PR gate OK';
  } else if (isRerunStats) {
    replayBtnLabel = '▶ Re-run Flaky Statistics';
    approvePlaceholder = 'Verified rerun statistics (0 failures) and Sonar PR gate OK';
  }

  return `
  <div class="card-actions" data-candidate-key="${key}" data-head-commit="${head}" data-run-id="${escapeHtml(card.runId)}" data-evidence-kind="${escapeHtml(card.evidenceKind)}">
    <div class="action-buttons">
      <button type="button" class="btn btn-primary js-replay-btn" data-key="${key}">${replayBtnLabel}</button>
      <button type="button" class="btn btn-approve js-approve-toggle" data-key="${key}" ${approveDisabled ? 'disabled' : ''}>✓ Approve (Mark Ready)</button>
      <button type="button" class="btn btn-reject js-reject-toggle" data-key="${key}" ${mode === 'static' ? 'disabled' : ''}>✕ Reject (Keep Draft)</button>
      ${
        mode === 'live'
          ? `<a class="btn btn-ghost" href="/reports/${encodeURIComponent(card.runId)}">Deep Dive</a>`
          : ''
      }
    </div>
    ${blockersNote}
    ${
      mode === 'static'
        ? `<div class="muted small">Static export mode: start <code>npx tsx src/cli.ts serve --state-dir &lt;dir&gt;</code> on 127.0.0.1 for live Replay, Approve, and Reject actions.</div>`
        : ''
    }

    <div class="confirm-drawer js-approve-drawer" hidden>
      <div class="drawer-title">Confirm Approve — Mark Draft PR Ready for Review</div>
      <div class="small muted">Target: <strong>${safeText(prDesc)}</strong> · Head SHA <code>${safeText(shortSha(card.receipt.headCommit))}</code> · Receipt <code>${safeText(card.receipt.receiptId)}</code>.</div>
      <div class="warning-line">This marks the draft PR ready for human review. Nightwatch never merges pull requests.</div>
      <label class="field-label">Optional review note
        <input type="text" class="text-input js-approve-note" placeholder="${approvePlaceholder}" />
      </label>
      <label class="check-row">
        <input type="checkbox" class="js-approve-check" />
        <span>I confirm marking this draft PR ready for review for commit <code>${safeText(shortSha(card.receipt.headCommit))}</code>.</span>
      </label>
      <div class="drawer-btns">
        <button type="button" class="btn btn-approve js-approve-submit" data-key="${key}" data-head="${head}">Confirm Mark Ready</button>
        <button type="button" class="btn btn-ghost js-drawer-cancel">Cancel</button>
      </div>
    </div>

    <div class="confirm-drawer js-reject-drawer" hidden>
      <div class="drawer-title">Reject Candidate (PR Stays Draft)</div>
      <div class="small muted">Records your rejection reason in the SQLite audit ledger. GitHub PR remains a draft.</div>
      <label class="field-label">Rejection reason (required)
        <textarea class="text-input js-reject-reason" rows="2" placeholder="Explain why this candidate is rejected..."></textarea>
      </label>
      <div class="drawer-btns">
        <button type="button" class="btn btn-reject js-reject-submit" data-key="${key}">Confirm Reject</button>
        <button type="button" class="btn btn-ghost js-drawer-cancel">Cancel</button>
      </div>
    </div>

    <div class="action-status js-action-status" role="status" aria-live="polite" hidden></div>
  </div>`;
}

function renderCandidateCard(card: MorningCandidateCard, mode: 'live' | 'static', stopNote: string | undefined, id: string, queue: readonly MorningCandidateCard[]): string {
  const { finding, pr } = card;
  const fullTitle = finding.title ?? `${finding.findingId} (${card.runId})`;
  const file = finding.file?.split('/').at(-1);
  const prLabel = pr.prNumber === null || pr.prNumber === undefined ? '' : pr.prUrl ? renderExternalLink(pr.prUrl, `PR #${pr.prNumber}`) : `PR #${pr.prNumber}`;
  const line = finding.line === null ? '' : `<span class="line">:${safeText(finding.line)}</span>`;
  const flags = [
    card.isFixtureRepair ? 'Fixture Smoke Only' : '',
    card.supersededByRunId ? `Superseded by ${card.supersededByRunId}` : '',
    card.workLane ? `Lane: ${card.workLane}` : '',
  ].filter(Boolean);
  const actions = renderCardActions(card, mode);
  // Buttons sit on the row only when there is a decision to make. Otherwise they stay with the evidence.
  const upFront = mode === 'live' && card.approvalEligibility.canApprove && stopNote === undefined;
  // The gates already show a missing test run. Any other blocker is spelled out on the row.
  const blockers = card.publicTests.outcome === 'not_run' ? card.approvalEligibility.blockers.filter((b) => !/^Public tests were not run/.test(b)) : card.approvalEligibility.blockers;
  const visible = blockers.length > 0 ? `Blocked: ${safeText(blockers.join(' '))}` : '';

  return `
  <article class="candidate-card" ${id ? `id="${escapeHtml(id)}" tabindex="-1"` : ''} data-bucket="${escapeHtml(card.priorityBucket)}" data-evidence-kind="${escapeHtml(card.evidenceKind)}" data-candidate-key="${escapeHtml(card.candidateKey)}">
    <div class="card-name">
      <h3 class="card-title">${prLabel} ${file ? `${safeText(file)}${line}` : safeText(fullTitle)}</h3>
      ${sharedRule(queue) ? '' : `<p class="card-rule">${safeText(finding.ruleId ?? 'Rule not recorded')}: ${safeText(fullTitle)}</p>`}
      ${flags.length > 0 ? `<p class="card-rule badge-warn">${safeText(flags.join(' · '))}</p>` : ''}
    </div>
    ${renderGates(card, stopNote !== undefined, sharedGates(queue), safeText)}
    ${visible ? `<p class="card-why">${visible}</p>` : ''}
    <details class="evidence">
      <summary>Evidence</summary>
      <div class="sheet">
      <p class="note">${safeText(card.priorityReason)}</p>
      <p class="note">${safeText(fullTitle)} Run <code>${safeText(card.runId)}</code>, state ${safeText(card.stateLabel)}, queue position ${card.priorityRank}.</p>
      ${renderFindingAndMinimization(card)}
      ${renderLaneAProvenanceBox(card)}
      ${renderReplayAndTests(card)}
      ${renderGateReceiptDiff(card)}
      ${renderAuditHistory(card)}
      ${upFront ? '' : actions}
      </div>
    </details>
    ${upFront ? `<div class="sheet">${actions}</div>` : ''}
  </article>`;
}

function renderQueue(data: MorningReportData, mode: 'live' | 'static'): string {
  if (data.decisionQueue.length === 0) {
    return '<p class="note">No verified repair candidates in the decision queue yet.</p>';
  }
  const stops = new Map((data.reviewNotes ?? []).filter((n) => n.verdict === 'do_not_approve').map((n) => [n.pr, n.note]));
  const used = new Set<string>();
  const cards = data.decisionQueue.map((card) => {
    const pr = card.pr.prNumber;
    const id = pr === null || pr === undefined || used.has(`pr-${pr}`) ? '' : `pr-${pr}`;
    used.add(id);
    return renderCandidateCard(card, mode, pr === null || pr === undefined ? undefined : stops.get(pr), id, data.decisionQueue);
  });
  return `<div class="queue-list">${cards.join('')}</div>`;
}

function fmtDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}h ${m}m ${s % 60}s` : m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}

function renderTimeAccountingSection(t: MorningTimeAccounting | undefined, flaky: MorningWatchFlaky | undefined): string {
  if (!t) return '';
  const flakyRows = (flaky?.counts ?? [])
    .map(
      (c) =>
        `<div><span class="kv-k"><code>${safeText(c.suite)}</code> @ ${safeText(shortSha(c.commit))} · TZ=${safeText(c.tz)}</span>${c.failures}/${c.runs} failed over ${c.rounds} round(s) · 95% Wilson CI [${(c.wilsonCi95[0] * 100).toFixed(1)}%, ${(c.wilsonCi95[1] * 100).toFixed(1)}%] · ${safeText(c.classification)}</div>`,
    )
    .join('');
  const elapsedRow =
    t.elapsedMs !== undefined
      ? `<div><span class="kv-k">Elapsed wall time</span><strong>${fmtDuration(t.elapsedMs)}</strong> (${t.elapsedMs} ms)</div>`
      : '';
  const overheadRow =
    t.overheadMs !== undefined
      ? `<div><span class="kv-k">Overhead (controller and restarts)</span>${fmtDuration(t.overheadMs)} (${t.overheadMs} ms)</div>`
      : '';
  return `
  <section class="panel" aria-label="Where the shift time went">
    <div class="section-head"><div><h2>Where the shift time went</h2>
    <div class="subline">${safeText(t.note)}</div></div></div>
    <div class="kv-list">
      ${elapsedRow}
      <div><span class="kv-k">Repairs (incl. Scout scans and SonarQube polling)</span>${fmtDuration(t.repairMs)} (${t.repairMs} ms)</div>
      <div><span class="kv-k">Drift checks</span>${fmtDuration(t.driftMs)} (${t.driftMs} ms)</div>
      <div><span class="kv-k">Flaky reruns</span>${fmtDuration(t.flakyMs)} (${t.flakyMs} ms)</div>
      <div><span class="kv-k">Idle waiting (not work)</span>${fmtDuration(t.idleMs)} (${t.idleMs} ms)</div>
      ${overheadRow}
      ${flakyRows}
    </div>
  </section>`;
}

function finalFlakyCounts(suite: string, flaky: MorningWatchFlaky | undefined): string {
  const rows = (flaky?.counts ?? []).filter((c) => c.suite === suite);
  if (rows.length === 0) return '';
  const counts = rows.map((c) => `${c.tz} ${c.failures}/${c.runs}`).join(', ');
  return `<div><span class="kv-k">Final counts, end of shift</span><strong>${safeText(counts)}</strong> · these replace the smaller sample below</div>`;
}

function renderFlakyDiagnosesSection(diagnoses: readonly FlakyDiagnosisRecord[], flaky: MorningWatchFlaky | undefined): string {
  if (diagnoses.length === 0) return '';
  const items = diagnoses
    .map((d) => {
      const rs = d.rerunStatistics;
      const basePct = (rs.baseFlakeRate * 100).toFixed(1);
      const actionBadge = d.diagnosisOnly
        ? '<span class="pill badge-warn">Diagnosis Only · No Code PR</span>'
        : '<span class="pill badge-pass">Repair Eligible (Source/Setup)</span>';
      return `
      <div class="detail-box" style="margin-bottom: 10px;">
        <div class="pill-row">
          <span class="pill badge-warn">Rerun Statistics</span>
          <span class="pill badge-neutral">${safeText(d.classification)}</span>
          ${actionBadge}
          <span class="mini-pill">suite: <code>${safeText(d.suiteFile)}</code></span>
          <span class="mini-pill">root cause: <code>${safeText(d.rootCauseLocation)}</code></span>
        </div>
        <div class="kv-list">
          ${finalFlakyCounts(d.suiteFile, flaky)}
          <div><span class="kv-k">When diagnosed</span>${safeText(formatIsoCompact(d.createdAt))}. Everything below describes the sample at that time.</div>
          <div><span class="kv-k">Base Reruns (TZ=${safeText(rs.timezone ?? 'UTC')})</span><strong>${rs.baseFailures}/${rs.baseRuns} failed (${safeText(basePct)}%)</strong> · 95% Wilson CI [${(rs.baseWilsonCi95[0] * 100).toFixed(1)}%, ${(rs.baseWilsonCi95[1] * 100).toFixed(1)}%]</div>
          <div><span class="kv-k">Statistical Rule</span><code>${safeText(rs.statisticalRule.ruleName)}</code> — ${safeText(rs.statisticalRule.description)}</div>
          <div><span class="kv-k">Signals</span><span>shared state: ${safeText(rs.diagnosis.sharedStateSignals.join(', ') || 'none')} · timers: ${safeText(rs.diagnosis.timerSignals.join(', ') || 'none')}</span></div>
          <div><span class="kv-k">Order / TZ</span><span>${safeText(rs.diagnosis.orderDependenceDetail)} · ${safeText(rs.diagnosis.environmentDependenceDetail)}</span></div>
          <div><span class="kv-k">Diagnosis</span><span>${safeText(rs.diagnosis.summary)}</span></div>
        </div>
      </div>`;
    })
    .join('');

  return `
  <section class="panel" aria-label="Lane B Flaky Test Diagnoses">
    <div class="section-head">
      <div>
        <h2>Lane B — Flaky Test Diagnoses &amp; Rerun Statistics (${diagnoses.length})</h2>
        <div class="subline">Evidence kind: <code>rerun_statistics</code> (never shown as behavioral replay). Existing test files are never edited; test-file root causes publish diagnosis-only for human review with no code PR.</div>
      </div>
    </div>
    ${items}
  </section>`;
}

function renderRejectedMetaLine(entry: RejectedAttemptEntry): string {
  const parts: string[] = [];
  if (entry.tirionSessionId) {
    parts.push(`Session: <code>${safeText(entry.tirionSessionId)}</code>`);
  }
  if (entry.worktreeHead) {
    parts.push(`Head: <code>${safeText(shortSha(entry.worktreeHead))}</code>`);
  }
  if (parts.length === 0) return '';
  return `<div class="muted small">${parts.join(' · ')}</div>`;
}

function renderRejectedSection(entries: readonly RejectedAttemptEntry[]): string {
  if (entries.length === 0) {
    return `
    <section class="panel" aria-label="Failure and Rejection Events">
      <h2>Failure &amp; Rejection Events</h2>
      <div class="muted">No failed, aborted, interrupted, or rejected events recorded.</div>
    </section>`;
  }

  const cards = entries
    .map(
      (entry) => `
      <div class="rejected-item">
        <div class="rejected-head">
          <div class="pill-row">
            <span class="pill badge-fail">${safeText(entry.categoryLabel)}</span>
            <span class="mini-pill">run: <code>${safeText(entry.runId)}</code></span>
            <span class="mini-pill">state: ${safeText(entry.stateLabel)}</span>
            ${entry.attemptIndex === null ? '' : `<span class="mini-pill">attempt #${entry.attemptIndex}</span>`}
            ${entry.findingId ? `<span class="mini-pill">finding: <code>${safeText(entry.findingId)}</code></span>` : ''}
          </div>
          <div class="muted small">
            ${entry.costUsd === null ? '' : `${safeText(formatUsd(entry.costUsd))} · `}
            ${entry.modelSteps === null ? '' : `${entry.modelSteps} steps · `}
            ${safeText(formatIsoCompact(entry.timestamp))}
          </div>
        </div>
        <div class="rejected-cause">${safeText(entry.rootCause)}</div>
        ${renderRejectedMetaLine(entry)}
      </div>`,
    )
    .join('');

  return `
  <section class="panel" aria-label="Failure and Rejection Events">
    <div class="section-head">
      <div>
        <h2>Failure &amp; Rejection Events (${entries.length})</h2>
        <div class="subline">Per-event failures and rejections across runs (includes intermediate or recovered failures on runs that later verified, terminal run failures, and human rejections).</div>
      </div>
    </div>
    <div class="rejected-list">${cards}</div>
  </section>`;
}

function renderClientScript(mode: 'live' | 'static'): string {
  return `<script>
  (function () {
    const mode = ${JSON.stringify(mode)};
    const csrfMeta = document.querySelector('meta[name="nightwatch-csrf"]');
    const csrfToken = csrfMeta ? csrfMeta.getAttribute('content') || '' : '';

    const filterBtns = Array.from(document.querySelectorAll('.js-filter-btn'));
    const cards = Array.from(document.querySelectorAll('.candidate-card'));
    for (const btn of filterBtns) {
      btn.addEventListener('click', function () {
        const targetBucket = btn.getAttribute('data-filter');
        const targetKind = btn.getAttribute('data-filter-kind');
        for (const b of filterBtns) {
          b.classList.toggle('is-active', b === btn);
          b.setAttribute('aria-pressed', String(b === btn));
        }
        for (const c of cards) {
          const bucket = c.getAttribute('data-bucket') || '';
          const kind = c.getAttribute('data-evidence-kind') || '';
          if (targetKind) {
            c.hidden = kind !== targetKind;
          } else {
            c.hidden = targetBucket !== 'all' && bucket !== targetBucket;
          }
        }
      });
    }

    function reveal(hash) {
      const target = hash.length > 1 ? document.getElementById(decodeURIComponent(hash.slice(1))) : null;
      if (!target) return;
      if (target.hidden && filterBtns[0]) filterBtns[0].click();
      for (let el = target; el; el = el.parentElement) if (el.tagName === 'DETAILS') el.open = true;
      const evidence = target.querySelector(':scope > .evidence');
      if (evidence) {
        evidence.open = true;
        target.focus({ preventScroll: true });
      }
      target.classList.remove('is-target');
      void target.offsetWidth;
      target.classList.add('is-target');
      target.scrollIntoView();
    }
    document.addEventListener('click', function (event) {
      const link = event.target instanceof Element ? event.target.closest('a[href^="#"]') : null;
      if (link) setTimeout(function () { reveal(link.getAttribute('href') || ''); }, 0);
    });
    if (window.location.hash) reveal(window.location.hash);
    window.addEventListener('beforeprint', function () {
      for (const d of Array.from(document.querySelectorAll('.evidence'))) d.open = true;
    });

    function showStatus(actionsEl, message, isError) {
      const box = actionsEl.querySelector('.js-action-status');
      if (!box) return;
      box.hidden = false;
      box.className = 'action-status js-action-status ' + (isError ? 'status-err' : 'status-ok');
      box.textContent = message;
    }

    async function postAction(url, bodyObj) {
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Nightwatch-CSRF': csrfToken,
        },
        body: JSON.stringify(bodyObj),
      });
      const data = await resp.json();
      if (!resp.ok) {
        throw new Error(data.error || ('HTTP ' + resp.status));
      }
      return data;
    }

    for (const actionsEl of Array.from(document.querySelectorAll('.card-actions'))) {
      const approveDrawer = actionsEl.querySelector('.js-approve-drawer');
      const rejectDrawer = actionsEl.querySelector('.js-reject-drawer');
      const replayBtn = actionsEl.querySelector('.js-replay-btn');
      const approveToggle = actionsEl.querySelector('.js-approve-toggle');
      const rejectToggle = actionsEl.querySelector('.js-reject-toggle');
      const approveSubmit = actionsEl.querySelector('.js-approve-submit');
      const rejectSubmit = actionsEl.querySelector('.js-reject-submit');

      for (const cancelBtn of Array.from(actionsEl.querySelectorAll('.js-drawer-cancel'))) {
        cancelBtn.addEventListener('click', function () {
          if (approveDrawer) approveDrawer.hidden = true;
          if (rejectDrawer) rejectDrawer.hidden = true;
        });
      }

      if (approveToggle && approveDrawer) {
        approveToggle.addEventListener('click', function () {
          if (rejectDrawer) rejectDrawer.hidden = true;
          approveDrawer.hidden = !approveDrawer.hidden;
        });
      }

      if (rejectToggle && rejectDrawer) {
        rejectToggle.addEventListener('click', function () {
          if (approveDrawer) approveDrawer.hidden = true;
          rejectDrawer.hidden = !rejectDrawer.hidden;
        });
      }

      if (replayBtn) {
        replayBtn.addEventListener('click', async function () {
          const key = replayBtn.getAttribute('data-key') || '';
          const runId = actionsEl.getAttribute('data-run-id') || key;
          if (mode === 'static' || window.location.protocol === 'file:') {
            showStatus(
              actionsEl,
              'Offline static report. Run locally: npx tsx src/cli.ts replay --state-dir <stateDir> --run-id ' + runId,
              false,
            );
            return;
          }
          replayBtn.disabled = true;
          const cardKind = actionsEl.getAttribute('data-evidence-kind') || 'behavioral_replay';
          showStatus(
            actionsEl,
            cardKind === 'behavioral_replay'
              ? 'Running live behavioral replay on frozen evidence bundle...'
              : 'Running frozen static re-check and public tests...',
            false,
          );
          try {
            const data = await postAction('/api/morning/replay/' + encodeURIComponent(key), {});
            const r = data.replay;
            const isBeh = (r.evidenceKind || 'behavioral_replay') === 'behavioral_replay';
            const summary = isBeh
              ? 'Behavioral replay ' + r.replayId +
                ' complete · verdict: ' + r.differentialVerdict +
                ' · receipt valid: ' + String(data.receiptVerification.valid) +
                ' · base: ' + (r.base.independentEvidencePassed ? 'PASS' : 'FAIL (reproduced)') +
                ' · head: ' + (r.head.independentEvidencePassed ? 'PASS (fixed)' : 'FAIL') +
                ' · public tests: ' + ${CLIENT_PUBLIC_WORD}
              : 'Static re-check ' + r.replayId +
                ' complete · flagged construct ' + (r.head.independentEvidencePassed ? 'removed' : 'still present') +
                ' · receipt valid: ' + String(data.receiptVerification.valid) +
                ' · public tests: ' + ${CLIENT_PUBLIC_WORD};
            showStatus(actionsEl, summary, r.differentialVerdict !== 'fixed');
          } catch (err) {
            showStatus(actionsEl, 'Replay failed: ' + (err instanceof Error ? err.message : String(err)), true);
          } finally {
            replayBtn.disabled = false;
          }
        });
      }

      if (approveSubmit) {
        approveSubmit.addEventListener('click', async function () {
          const check = actionsEl.querySelector('.js-approve-check');
          const noteInput = actionsEl.querySelector('.js-approve-note');
          if (!check || !check.checked) {
            showStatus(actionsEl, 'Please tick the confirmation checkbox before marking the PR ready.', true);
            return;
          }
          const key = approveSubmit.getAttribute('data-key') || '';
          const head = approveSubmit.getAttribute('data-head') || '';
          approveSubmit.disabled = true;
          showStatus(actionsEl, 'Verifying live PR head SHA against receipt and marking draft PR ready...', false);
          try {
            const data = await postAction('/api/morning/approve/' + encodeURIComponent(key), {
              confirm: true,
              expectedHeadCommit: head,
              note: noteInput ? noteInput.value : '',
            });
            showStatus(
              actionsEl,
              'Approved: PR #' + data.prNumber + ' marked ready for review (never merged). Audit ID: ' + data.decision.decisionId,
              false,
            );
            if (approveDrawer) approveDrawer.hidden = true;
            setTimeout(function () { window.location.reload(); }, 900);
          } catch (err) {
            showStatus(actionsEl, 'Approve refused: ' + (err instanceof Error ? err.message : String(err)), true);
          } finally {
            approveSubmit.disabled = false;
          }
        });
      }

      if (rejectSubmit) {
        rejectSubmit.addEventListener('click', async function () {
          const reasonEl = actionsEl.querySelector('.js-reject-reason');
          const reason = reasonEl ? String(reasonEl.value || '').trim() : '';
          if (!reason) {
            showStatus(actionsEl, 'Please enter a rejection reason.', true);
            return;
          }
          const key = rejectSubmit.getAttribute('data-key') || '';
          rejectSubmit.disabled = true;
          showStatus(actionsEl, 'Recording rejection in SQLite audit ledger...', false);
          try {
            const data = await postAction('/api/morning/reject/' + encodeURIComponent(key), {
              reason: reason,
            });
            showStatus(
              actionsEl,
              'Rejected (PR stays ' + data.prState + '). Audit ID: ' + data.decision.decisionId,
              false,
            );
            if (rejectDrawer) rejectDrawer.hidden = true;
            setTimeout(function () { window.location.reload(); }, 900);
          } catch (err) {
            showStatus(actionsEl, 'Reject failed: ' + (err instanceof Error ? err.message : String(err)), true);
          } finally {
            rejectSubmit.disabled = false;
          }
        });
      }
    }
  })();
  </script>`;
}

export function renderMorningReportHtml(
  data: MorningReportData,
  options: MorningReportRenderOptions = {},
): string {
  const mode = options.mode ?? 'static';
  const csrfMetaTag =
    mode === 'live' && options.csrfToken
      ? `<meta name="nightwatch-csrf" content="${escapeHtml(options.csrfToken)}" />`
      : '';
  const { shiftWindow } = data.shiftSummary;
  const when = shiftWindow.startedAt && shiftWindow.endedAt ? `${formatIsoCompact(shiftWindow.startedAt)} to ${formatIsoCompact(shiftWindow.endedAt)}` : `Generated ${formatIsoCompact(data.generatedAt)}`;
  const diagnoses = renderFlakyDiagnosesSection(data.flakyDiagnoses, data.watchFlaky);
  const flakyTable = renderFlakyTable(data.watchFlaky, safeText);
  const about = (anchor: string, field: 'title' | 'detail'): string => {
    const lines = (data.attention?.items ?? []).filter((item) => item.anchor === anchor).map((item) => item[field].replace(/\.$/, ''));
    return lines.length > 0 ? `<p class="note">${safeText(lines.join('. '))}.</p>` : '';
  };
  const failing = new Set((data.watchFlaky?.counts ?? []).filter((c) => c.failures > 0).map((c) => c.suite)).size;
  const flakyTitle = failing > 0 ? `${pluralize(failing, 'test file', 'test files')} failed during reruns` : 'Flaky tests';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="referrer" content="no-referrer" />
  ${csrfMetaTag}
  <title>Nightwatch Replay — 9 AM Morning Report</title>
  <style>${MORNING_REPORT_CSS}</style>
</head>
<body>
  <main>
    <div class="field"><div class="wrap">
      <header class="masthead"><strong>Nightwatch Replay morning report</strong><span>${safeText(when)}</span></header>
      ${renderVerdict(data.attention, safeText)}
      <section id="queue" aria-label="Decision Queue">
        ${renderQueueHead(data, safeText)}
        ${renderQueue(data, mode)}
      </section>
    </div></div>
    <div class="wrap">
      ${renderAlso(data.attention, safeText)}
      ${renderNight(data.shiftSummary, data.timeAccounting, safeText)}
      ${flakyTable || diagnoses ? `<section id="flaky" aria-labelledby="flaky-h"><h2 id="flaky-h">${safeText(flakyTitle)}</h2>${about('flaky', 'title')}${flakyTable}${diagnoses ? `<details class="disclosure"><summary>How the flaky test was diagnosed</summary>${diagnoses}</details>` : ''}</section>` : ''}
      ${renderEarlierPrs(data.drift, safeText)}

      <section class="record" aria-labelledby="record-h">
        <h2 id="record-h">The full record</h2>
        <details><summary>Shift totals and spend</summary>${renderShiftSummarySection(data.shiftSummary)}${renderTimeAccountingSection(data.timeAccounting, data.watchFlaky)}</details>
        <details id="failures"><summary>What failed or was rejected (${data.rejectedAttempts.length})</summary>${about('failures', 'detail')}${renderRejectedSection(data.rejectedAttempts)}</details>
        ${data.crewActivity ? `<details><summary>Everything the crew did</summary>${renderCrewActivity(data.crewActivity, safeText)}</details>` : ''}
      </section>
      <footer>Nightwatch never merges. ${mode === 'live' ? 'Live local report on 127.0.0.1.' : 'Read-only export.'} Generated ${safeText(formatIsoCompact(data.generatedAt))}.</footer>
    </div>
  </main>
  ${renderClientScript(mode)}
</body>
</html>
`;
}

export async function exportMorningReportArtifacts(
  options: MorningReportBuildOptions & {
    readonly outPath?: string;
    readonly jsonOutPath?: string;
  },
): Promise<{
  readonly htmlPath: string;
  readonly jsonPath: string | null;
  readonly data: MorningReportData;
}> {
  const rawData = await buildMorningReport(options);
  const sanitized = sanitizeMorningReportForExport(rawData);
  const html = redactSecrets(renderMorningReportHtml(sanitized, { mode: 'static' }));

  const htmlPath = path.resolve(
    options.outPath ?? path.join(options.stateDir, 'reports', 'morning-report.html'),
  );
  fs.mkdirSync(path.dirname(htmlPath), { recursive: true });
  fs.writeFileSync(htmlPath, html, 'utf8');

  let jsonPath: string | null = null;
  if (options.jsonOutPath) {
    jsonPath = path.resolve(options.jsonOutPath);
    fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
    fs.writeFileSync(jsonPath, `${redactSecrets(JSON.stringify(sanitized, null, 2))}\n`, 'utf8');
  }

  return { htmlPath, jsonPath, data: sanitized };
}
