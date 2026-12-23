import fs from 'node:fs';
import { renderCrewActivity } from './crew/report-html.js';
import path from 'node:path';
import { redactSecrets } from './isolation.js';
import type { FlakyDiagnosisRecord } from './types.js';
import { CLIENT_PUBLIC_WORD } from './crew/honest.js';
import type { MorningAttention } from './morning-attention.js';
import type { MorningDriftEntry, MorningDriftSection, MorningTimeAccounting, MorningWatchFlaky } from './morning-drift.js';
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

function priorityBadge(card: MorningCandidateCard): { cls: string; text: string } {
  if (card.latestDecision?.action === 'approved') {
    return { cls: 'badge-pass', text: 'Approved · Ready' };
  }
  if (card.latestDecision?.action === 'rejected') {
    return { cls: 'badge-fail', text: 'Rejected · Draft' };
  }
  if (card.priorityBucket === 'action_needed') {
    return { cls: 'badge-action', text: 'Action Needed' };
  }
  return { cls: 'badge-warn', text: 'Review / Blocked' };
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

function renderCandidateCard(card: MorningCandidateCard, mode: 'live' | 'static'): string {
  const badge = priorityBadge(card);
  const titleText =
    card.finding.title ?? `${card.finding.findingId} (${card.runId})`;
  let evidenceBadge = '<span class="pill badge-draft">Static Re-check</span>';
  if (card.evidenceKind === 'behavioral_replay') {
    evidenceBadge = '<span class="pill badge-pass">Behavioral Replay</span>';
  } else if (card.evidenceKind === 'rerun_statistics') {
    evidenceBadge = '<span class="pill badge-warn">Rerun Statistics</span>';
  }

  return `
  <article class="panel candidate-card" data-bucket="${escapeHtml(card.priorityBucket)}" data-evidence-kind="${escapeHtml(card.evidenceKind)}" data-candidate-key="${escapeHtml(card.candidateKey)}">
    <div class="card-head">
      <div class="card-title-wrap">
        <div class="pill-row">
          <span class="rank-chip">#${card.priorityRank}</span>
          <span class="pill ${badge.cls}">${safeText(badge.text)}</span>
          ${evidenceBadge}
          ${card.workLane ? `<span class="mini-pill">lane: ${safeText(card.workLane)}</span>` : ''}
          ${card.isFixtureRepair ? '<span class="pill badge-warn">Fixture Smoke Only</span>' : ''}
          ${
            card.supersededByRunId
              ? `<span class="pill badge-neutral">Superseded by ${safeText(card.supersededByRunId)}</span>`
              : ''
          }
          <span class="mini-pill">run: <code>${safeText(card.runId)}</code></span>
          <span class="mini-pill">state: ${safeText(card.stateLabel)}</span>
        </div>
        <h2 class="card-title">${safeText(titleText)}</h2>
        <div class="subline">${safeText(card.priorityReason)}</div>
      </div>
    </div>

    ${renderFindingAndMinimization(card)}
    ${renderLaneAProvenanceBox(card)}
    ${renderReplayAndTests(card)}
    ${renderGateReceiptDiff(card)}
    ${renderAuditHistory(card)}
    ${renderCardActions(card, mode)}
  </article>`;
}

function renderAttention(attention: MorningAttention | undefined): string {
  if (!attention || attention.items.length === 0) return '';
  return `
  <section class="panel attention" aria-label="What needs you">
    <h2>${safeText(attention.headline)}</h2>
    ${attention.facts ? `<p class="attention-facts">${safeText(attention.facts)}</p>` : ''}
    <ul>${attention.items.map((item) => `<li class="attention-${item.tone}"><strong>${safeText(item.title)}</strong><span>${safeText(item.detail)}</span></li>`).join('')}</ul>
  </section>`;
}

function renderDriftEntry(e: MorningDriftEntry): string {
  const cause = e.causedByUpstreamCommit
    ? `caused by upstream commit <code>${safeText(shortSha(e.causedByUpstreamCommit))}</code>`
    : 'no upstream commit recorded';
  const files =
    e.conflictFiles.length > 0 ? ` · conflict files: ${e.conflictFiles.map((f) => `<code>${safeText(f)}</code>`).join(', ')}` : '';
  return `
      <div class="detail-box" style="margin-bottom: 10px;">
        <div class="pill-row">
          <span class="pill ${e.outcome === 'still_valid' ? 'badge-pass' : 'badge-warn'}">${safeText(e.outcome.replaceAll('_', ' '))}</span>
          <span class="mini-pill">${safeText(e.prId)}</span>
          <span class="mini-pill">head <code>${safeText(shortSha(e.headCommit))}</code></span>
        </div>
        <div class="kv-list">
          <div><span class="kv-k">What happened</span><span>${safeText(e.description)} — ${cause}${files}</span></div>
          ${e.reason ? `<div><span class="kv-k">Reason</span><span>${safeText(e.reason)}</span></div>` : ''}
          ${e.method ? `<div><span class="kv-k">Method</span><span>${safeText(e.method)}</span></div>` : ''}
        </div>
      </div>`;
}

function renderDriftSection(drift: MorningDriftSection | undefined): string {
  if (!drift) return '';
  const human =
    drift.needsHuman.length > 0
      ? `<h3>Needs a human (${drift.needsHuman.length})</h3>${drift.needsHuman.map(renderDriftEntry).join('')}`
      : '';
  const valid =
    drift.stillValid.length > 0
      ? `<h3>Still valid (${drift.stillValid.length})</h3>${drift.stillValid.map(renderDriftEntry).join('')}`
      : '';
  return `
  <section class="panel" aria-label="Upstream Drift">
    <div class="section-head">
      <div>
        <h2>Upstream Drift${drift.needsHuman.length > 0 ? ' — action needed' : ''}</h2>
        <div class="subline">Upstream commits checked: ${drift.backlogSteps} backlog (already upstream when the shift began), ${drift.arrivedSteps} arrived during the shift. ${safeText(drift.note)}</div>
      </div>
    </div>
    ${human}
    ${valid}
    <div class="subline">${safeText(drift.unchanged.line)}</div>
  </section>`;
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
        for (const b of filterBtns) b.classList.toggle('is-active', b === btn);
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

const MORNING_REPORT_CSS = `
  :root {
    --bg: #0a0f1d;
    --panel: #11182c;
    --panel-alt: #16203a;
    --border: #253459;
    --text: #e8eefb;
    --muted: #98a7c7;
    --accent: #60a5fa;
    --action: #38bdf8;
    --pass: #22c55e;
    --warn: #f59e0b;
    --fail: #ef4444;
    --draft: #a78bfa;
  }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  html { -webkit-text-size-adjust: 100%; max-width: 100%; }
  body {
    margin: 0;
    max-width: 100%;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
    background: var(--bg);
    color: var(--text);
    line-height: 1.5;
    font-size: 14px;
  }
  .wrap { width: 100%; max-width: 1220px; margin: 0 auto; padding: 16px 12px 48px; overflow-wrap: anywhere; }
  .topbar {
    display: flex; flex-direction: column; gap: 12px;
    border-bottom: 1px solid var(--border); padding-bottom: 16px; margin-bottom: 16px;
    min-width: 0; max-width: 100%;
  }
  .topbar > div, .section-head > div, .card-title-wrap { min-width: 0; max-width: 100%; }
  h1 { margin: 0 0 4px; font-size: 22px; letter-spacing: -0.02em; line-height: 1.25; overflow-wrap: anywhere; }
  h2 { margin: 0 0 8px; font-size: 16px; color: #dbeafe; overflow-wrap: anywhere; }
  h3 { margin: 0 0 8px; font-size: 13px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
  .subline { color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
  .muted { color: var(--muted); }
  .small { font-size: 12px; }
  .missing { color: #cbd5e1; font-style: italic; opacity: 0.85; }
  .text-fail { color: #fca5a5; }
  .panel {
    background: var(--panel); border: 1px solid var(--border); border-radius: 12px;
    padding: 14px; margin-bottom: 16px; min-width: 0; max-width: 100%;
  }
  .attention { border-color: var(--accent); padding: 18px; }
  .attention h2 { font-size: 22px; line-height: 1.3; margin: 0 0 12px; }
  .attention .attention-facts { margin: -6px 0 14px; color: var(--muted); }
  .attention ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
  .attention li { border-left: 4px solid var(--muted); padding: 4px 0 4px 12px; }
  .attention li span { display: block; color: var(--muted); }
  .attention .attention-stop { border-left-color: var(--fail); }
  .attention .attention-look { border-left-color: var(--warn); }
  .section-head { display: flex; flex-direction: column; gap: 8px; margin-bottom: 12px; min-width: 0; max-width: 100%; }
  .kpi-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; margin-bottom: 12px; min-width: 0; }
  .kpi-card {
    background: var(--panel-alt); border: 1px solid var(--border); border-radius: 10px; padding: 12px;
    min-width: 0; max-width: 100%; overflow-wrap: anywhere;
  }
  .kpi-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.07em; color: var(--muted); }
  .kpi-val { font-size: 20px; font-weight: 700; margin-top: 4px; overflow-wrap: anywhere; }
  .kpi-sub { font-size: 12px; color: var(--muted); margin-top: 2px; overflow-wrap: anywhere; }
  .meter { height: 5px; background: #0a1224; border-radius: 999px; overflow: hidden; margin-top: 8px; }
  .meter > span { display: block; height: 100%; background: linear-gradient(90deg, #38bdf8, #22c55e); }
  .filter-bar { display: flex; flex-wrap: wrap; gap: 8px; min-width: 0; max-width: 100%; }
  .filter-btn {
    background: var(--panel-alt); color: var(--text); border: 1px solid var(--border);
    border-radius: 999px; padding: 8px 14px; font-size: 13px; font-weight: 600;
    cursor: pointer; min-height: 40px; max-width: 100%; white-space: normal; text-align: center;
  }
  .filter-btn.is-active { background: #1d4ed8; border-color: #60a5fa; color: #fff; }
  .pill-row, .source-chips { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; min-width: 0; max-width: 100%; }
  .pill {
    display: inline-block; padding: 3px 9px; border-radius: 999px;
    font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em;
    max-width: 100%; overflow-wrap: anywhere;
  }
  .mini-pill {
    display: inline-block; padding: 2px 8px; border-radius: 6px; font-size: 11px;
    background: rgba(148, 163, 184, 0.12); border: 1px solid var(--border); color: var(--muted);
    max-width: 100%; overflow-wrap: anywhere;
  }
  .rank-chip {
    display: inline-block; padding: 2px 8px; border-radius: 6px; font-size: 12px; font-weight: 700;
    background: rgba(96, 165, 250, 0.2); color: #bfdbfe; border: 1px solid rgba(96, 165, 250, 0.45);
  }
  .badge-action { background: rgba(56, 189, 248, 0.18); color: #7dd3fc; border: 1px solid rgba(56, 189, 248, 0.45); }
  .badge-pass { background: rgba(34, 197, 94, 0.18); color: #86efac; border: 1px solid rgba(34, 197, 94, 0.42); }
  .badge-warn { background: rgba(245, 158, 11, 0.18); color: #fcd34d; border: 1px solid rgba(245, 158, 11, 0.42); }
  .badge-fail { background: rgba(239, 68, 68, 0.18); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.42); }
  .badge-draft { background: rgba(167, 139, 250, 0.18); color: #ddd6fe; border: 1px solid rgba(167, 139, 250, 0.42); }
  .badge-neutral { background: rgba(148, 163, 184, 0.16); color: #cbd5e1; border: 1px solid rgba(148, 163, 184, 0.35); }
  .card-head { margin-bottom: 12px; min-width: 0; }
  .card-title { margin: 8px 0 4px; font-size: 17px; color: #f8fafc; overflow-wrap: anywhere; }
  .detail-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; margin-bottom: 10px; min-width: 0; }
  .detail-box {
    background: var(--panel-alt); border: 1px solid var(--border); border-radius: 10px; padding: 12px;
    overflow-wrap: anywhere; min-width: 0; max-width: 100%;
  }
  .kv-list { display: flex; flex-direction: column; gap: 6px; font-size: 13px; margin-top: 6px; min-width: 0; }
  .kv-list > div { display: flex; flex-wrap: wrap; gap: 6px; align-items: baseline; min-width: 0; max-width: 100%; }
  .kv-list > div > * { min-width: 0; max-width: 100%; }
  .kv-k { color: var(--muted); min-width: 0; flex: 0 0 auto; font-size: 12px; }
  .replay-compare { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; margin: 6px 0 8px; min-width: 0; }
  .replay-col { background: #0c1324; border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; min-width: 0; max-width: 100%; }
  .replay-role { font-size: 12px; font-weight: 600; margin-bottom: 4px; overflow-wrap: anywhere; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; overflow-wrap: anywhere; word-break: break-word; }
  pre { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; max-width: 100%; overflow-x: auto; }
  .code-fail { color: #fca5a5; background: rgba(239, 68, 68, 0.12); padding: 1px 5px; border-radius: 4px; }
  .code-pass { color: #86efac; background: rgba(34, 197, 94, 0.12); padding: 1px 5px; border-radius: 4px; }
  .code-pre {
    background: #080d1a; border: 1px solid var(--border); border-radius: 8px;
    padding: 10px; max-width: 100%; overflow-x: auto; white-space: pre; word-break: normal;
    margin: 8px 0 0; color: #cfe2ff;
  }
  .mono-excerpt {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    margin-top: 8px; padding: 6px 8px; background: #0c1324; border-radius: 6px;
    border: 1px solid var(--border); max-width: 100%; overflow-x: auto; overflow-wrap: anywhere;
  }
  a.ext-link { color: #93c5fd; text-decoration: none; font-weight: 600; overflow-wrap: anywhere; }
  a.ext-link:hover { text-decoration: underline; }
  .disclosure {
    margin-top: 8px; border: 1px solid var(--border); border-radius: 8px;
    background: rgba(10, 15, 29, 0.5); padding: 8px 10px; min-width: 0; max-width: 100%;
  }
  .disclosure.compact { margin-top: 8px; padding: 6px 8px; }
  .disclosure summary { cursor: pointer; font-weight: 600; font-size: 13px; color: #cbd5e1; overflow-wrap: anywhere; }
  .disclosure-body { margin-top: 8px; min-width: 0; max-width: 100%; overflow-wrap: anywhere; }
  .event-list { margin: 4px 0 0; padding-left: 18px; display: flex; flex-direction: column; gap: 6px; font-size: 13px; min-width: 0; }
  .event-list li { min-width: 0; max-width: 100%; overflow-wrap: anywhere; }
  .audit-box {
    background: rgba(56, 189, 248, 0.06); border: 1px solid rgba(56, 189, 248, 0.3);
    border-radius: 8px; padding: 10px 12px; margin-bottom: 10px; min-width: 0; max-width: 100%;
  }
  .audit-title { font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: #7dd3fc; margin-bottom: 4px; }
  .card-actions { border-top: 1px solid var(--border); padding-top: 12px; margin-top: 10px; display: flex; flex-direction: column; gap: 10px; min-width: 0; max-width: 100%; }
  .action-buttons { display: flex; flex-direction: column; gap: 8px; min-width: 0; max-width: 100%; }
  .btn {
    display: inline-flex; align-items: center; justify-content: center;
    min-height: 44px; padding: 10px 16px; border-radius: 8px; font-weight: 600; font-size: 14px;
    cursor: pointer; border: 1px solid transparent; text-decoration: none;
    max-width: 100%; white-space: normal; text-align: center;
  }
  .btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .btn-primary { background: linear-gradient(135deg, #2563eb, #4f46e5); color: #fff; }
  .btn-approve { background: #15803d; color: #fff; border-color: #22c55e; }
  .btn-reject { background: rgba(239, 68, 68, 0.16); color: #fecaca; border-color: rgba(239, 68, 68, 0.45); }
  .btn-ghost { background: var(--panel-alt); color: var(--text); border-color: var(--border); }
  .blockers-note { font-size: 12px; color: #fcd34d; overflow-wrap: anywhere; }
  .confirm-drawer {
    background: #0c1324; border: 1px solid #3b82f6; border-radius: 10px; padding: 12px;
    display: flex; flex-direction: column; gap: 10px; min-width: 0; max-width: 100%;
  }
  .drawer-title { font-weight: 700; font-size: 14px; color: #dbeafe; overflow-wrap: anywhere; }
  .warning-line { font-size: 12px; color: #fcd34d; background: rgba(245, 158, 11, 0.12); padding: 6px 8px; border-radius: 6px; overflow-wrap: anywhere; }
  .field-label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--muted); min-width: 0; max-width: 100%; }
  .text-input {
    width: 100%; max-width: 100%; background: var(--panel); color: var(--text); border: 1px solid var(--border);
    border-radius: 6px; padding: 8px 10px; font-size: 14px; font-family: inherit;
  }
  .check-row { display: flex; align-items: flex-start; gap: 8px; font-size: 13px; cursor: pointer; min-width: 0; max-width: 100%; }
  .check-row > span { min-width: 0; max-width: 100%; overflow-wrap: anywhere; }
  .drawer-btns { display: flex; flex-wrap: wrap; gap: 8px; min-width: 0; max-width: 100%; }
  .action-status { padding: 10px 12px; border-radius: 8px; font-size: 13px; overflow-wrap: anywhere; max-width: 100%; }
  .status-ok { background: rgba(34, 197, 94, 0.12); border: 1px solid rgba(34, 197, 94, 0.4); color: #bbf7d0; }
  .status-err { background: rgba(239, 68, 68, 0.14); border: 1px solid rgba(239, 68, 68, 0.45); color: #fecaca; }
  .rejected-list { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
  .rejected-item {
    background: var(--panel-alt); border: 1px solid var(--border); border-left: 3px solid var(--fail);
    border-radius: 8px; padding: 10px 12px; display: flex; flex-direction: column; gap: 6px;
    min-width: 0; max-width: 100%;
  }
  .rejected-head { display: flex; flex-direction: column; gap: 6px; min-width: 0; max-width: 100%; }
  .rejected-head > * { min-width: 0; max-width: 100%; }
  .rejected-cause { font-size: 13px; color: #f1f5f9; overflow-wrap: anywhere; }
  .empty-queue { text-align: center; padding: 28px 14px; color: var(--muted); }

  @media (min-width: 640px) {
    .wrap { padding: 20px 18px 56px; }
    h1 { font-size: 26px; }
    .kv-k { min-width: 112px; }
    .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .replay-compare { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .action-buttons { flex-direction: row; flex-wrap: wrap; }
    .section-head { flex-direction: row; justify-content: space-between; align-items: flex-start; }
    .rejected-head { flex-direction: row; justify-content: space-between; align-items: center; }
  }

  @media (min-width: 1024px) {
    .wrap { padding: 28px 24px 64px; }
    .topbar { flex-direction: row; justify-content: space-between; align-items: flex-end; }
    .kpi-grid { grid-template-columns: repeat(5, minmax(0, 1fr)); }
    .detail-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .detail-grid-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  }
`;

export function renderMorningReportHtml(
  data: MorningReportData,
  options: MorningReportRenderOptions = {},
): string {
  const mode = options.mode ?? 'static';
  const csrfMetaTag =
    mode === 'live' && options.csrfToken
      ? `<meta name="nightwatch-csrf" content="${escapeHtml(options.csrfToken)}" />`
      : '';
  const modeBadge =
    mode === 'live'
      ? '<span class="pill badge-pass">Live Local Dashboard · 127.0.0.1</span>'
      : '<span class="pill badge-neutral">Static Export · Self-Contained · No Secrets</span>';

  const queueCardsHtml =
    data.decisionQueue.length > 0
      ? data.decisionQueue.map((card) => renderCandidateCard(card, mode)).join('\n')
      : '<div class="panel empty-queue">No verified repair candidates in the decision queue yet.</div>';

  const counts = data.shiftSummary.counts;
  const totalCount = data.decisionQueue.length;
  const decidedCount = counts.humanApproved + counts.humanRejected;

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
  <div class="wrap">
    <header class="topbar">
      <div>
        <div class="pill-row">
          ${modeBadge}
          <span class="mini-pill">Generated ${safeText(formatIsoCompact(data.generatedAt))}</span>
        </div>
        <h1>Nightwatch Replay — 9 AM Morning Report</h1>
        <div class="subline">Autonomous repair decision queue · commit-bound Replay Receipts · human-in-the-loop approval (never merges)</div>
      </div>
      <nav class="filter-bar" aria-label="Filter decision queue">
        <button type="button" class="filter-btn is-active js-filter-btn" data-filter="all">All (${totalCount})</button>
        <button type="button" class="filter-btn js-filter-btn" data-filter="action_needed">Action Needed (${counts.readyForApproval})</button>
        <button type="button" class="filter-btn js-filter-btn" data-filter="review_or_blocked">Review / Blocked (${counts.needsReviewOrBlocked})</button>
        <button type="button" class="filter-btn js-filter-btn" data-filter="decided">Decided (${decidedCount})</button>
        <button type="button" class="filter-btn js-filter-btn" data-filter-kind="behavioral_replay">Behavioral Replay (${counts.behavioralReplayCandidates})</button>
        <button type="button" class="filter-btn js-filter-btn" data-filter-kind="static_recheck">Static Re-check (${counts.staticRecheckCandidates})</button>
        <button type="button" class="filter-btn js-filter-btn" data-filter-kind="rerun_statistics">Rerun Statistics (${counts.rerunStatisticsCandidates})</button>
      </nav>
    </header>

    ${renderAttention(data.attention)}

    ${data.crewActivity ? renderCrewActivity(data.crewActivity, safeText) : ''}

    ${(data.drift?.needsHuman.length ?? 0) > 0 ? renderDriftSection(data.drift) : ''}

    ${renderShiftSummarySection(data.shiftSummary)}

    ${renderTimeAccountingSection(data.timeAccounting, data.watchFlaky)}

    <section aria-label="Decision Queue">
      <div class="section-head">
        <div>
          <h2>Decision Queue (${totalCount})</h2>
          <div class="subline">Ordered by what needs a human decision first: SHA-bound ready candidates before blocked/local drafts and settled decisions.</div>
        </div>
      </div>
      ${queueCardsHtml}
    </section>

    ${(data.drift?.needsHuman.length ?? 0) > 0 ? '' : renderDriftSection(data.drift)}

    ${renderFlakyDiagnosesSection(data.flakyDiagnoses, data.watchFlaky)}

    ${renderRejectedSection(data.rejectedAttempts)}
  </div>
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
