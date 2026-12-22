import fs from 'node:fs';
import path from 'node:path';
import type { DurableRunCheckpoint } from '@future-agi/omega-core';
import { inferLegacyEvidenceKind } from './evidence-freezer.js';
import type {
  AnalysisResult,
  CommitBoundReceipt,
  DifferentialReplayResult,
  FrozenEvidenceBundle,
  PrCandidateRecord,
  RepairOutcome,
  SonarGateResult,
} from './types.js';
import {
  additiveOutcome,
  CLIENT_PUBLIC_WORD,
  outcomeBadge,
  outcomeBadgeClass,
  outcomeWord,
  publicOutcome,
} from './crew/honest.js';

export interface NineAmReportData {
  readonly runId: string;
  readonly omegaRunId: string;
  readonly generatedAt: string;
  readonly stateDir: string;
  readonly analysis: AnalysisResult;
  readonly evidence: FrozenEvidenceBundle;
  readonly repair: RepairOutcome;
  readonly replay: DifferentialReplayResult;
  readonly replayHistory: readonly DifferentialReplayResult[];
  readonly sonar: SonarGateResult;
  readonly prCandidate: PrCandidateRecord;
  readonly receipt: CommitBoundReceipt;
  readonly omegaCheckpoints: readonly DurableRunCheckpoint[];
}

function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 12) : 'n/a';
}

export function renderNineAmHtmlReport(data: NineAmReportData): string {
  const evidenceKind = inferLegacyEvidenceKind({
    evidenceKind: data.receipt.evidenceKind ?? data.replay.evidenceKind ?? data.evidence.evidenceKind,
    ruleId: data.analysis.selectedFinding.ruleId,
    findingId: data.analysis.selectedFinding.findingId,
    replayOutput: data.replay.base.independentEvidenceOutput,
  });
  const isBehavioral = evidenceKind === 'behavioral_replay';
  const isRerunStats = evidenceKind === 'rerun_statistics';
  const verdictOk = data.replay.differentialVerdict === 'fixed';
  const badgeClass = verdictOk ? 'badge-pass' : 'badge-fail';
  const prBadgeClass = data.prCandidate.prState === 'ready' ? 'badge-pass' : 'badge-draft';
  const sonarBadgeClass =
    data.sonar.status === 'passed'
      ? 'badge-pass'
      : data.sonar.status === 'unavailable'
        ? 'badge-warn'
        : 'badge-fail';
  const rerunStats = data.receipt.rerunStatistics ?? data.replay.rerunStatistics ?? data.evidence.rerunStatistics;
  let verificationCardTitle = 'Static Re-check Verification';
  let verificationVerdictLabel: string = verdictOk ? 'static re-check OK' : data.replay.differentialVerdict;
  let verificationSubline = `Evidence kind: static_recheck · ${data.replay.head.independentEvidencePassed ? 'flagged construct removed' : 'flagged construct still present'}; public tests ${outcomeWord(publicOutcome(data.replay.head))}; Sonar gate ${data.sonar.status === 'passed' ? 'OK' : data.sonar.status}`;
  if (isBehavioral) {
    verificationCardTitle = 'Behavioral Differential Replay';
    verificationVerdictLabel = data.replay.differentialVerdict;
    verificationSubline = 'Evidence kind: behavioral_replay · Base FAIL -> Head PASS';
  } else if (isRerunStats) {
    verificationCardTitle = 'Rerun Statistics Verification';
    verificationVerdictLabel = verdictOk ? 'rerun_statistics OK' : data.replay.differentialVerdict;
    verificationSubline = rerunStats
      ? `Evidence kind: rerun_statistics · Base ${rerunStats.baseFailures}/${rerunStats.baseRuns} failed vs Candidate ${rerunStats.candidateFailures}/${rerunStats.candidateRuns} failed (95% upper bound <= ${rerunStats.zeroFailureUpperBound95 === null ? 'n/a' : `${(rerunStats.zeroFailureUpperBound95 * 100).toFixed(1)}%`})`
      : 'Evidence kind: rerun_statistics';
  }

  let matrixTitle = 'Static Re-check Matrix';
  let matrixColHeader = 'Static Construct Check';
  let baseCellLabel = data.replay.base.independentEvidencePassed ? 'NOT FOUND' : 'FLAGGED CONSTRUCT PRESENT';
  let headCellLabel = data.replay.head.independentEvidencePassed ? 'CONSTRUCT REMOVED' : 'STILL PRESENT';
  if (isBehavioral) {
    matrixTitle = 'Differential Replay Matrix';
    matrixColHeader = 'Frozen Independent Evidence';
    baseCellLabel = data.replay.base.independentEvidencePassed ? 'PASS' : 'FAIL (Reproduced)';
    headCellLabel = data.replay.head.independentEvidencePassed ? 'PASS (Fixed)' : 'FAIL';
  } else if (isRerunStats) {
    matrixTitle = 'Rerun Statistics Matrix';
    matrixColHeader = 'Rerun Statistics Check';
    baseCellLabel = rerunStats ? `${rerunStats.baseFailures}/${rerunStats.baseRuns} FAILED` : 'BASE FLAKY';
    headCellLabel = rerunStats ? `${rerunStats.candidateFailures}/${rerunStats.candidateRuns} FAILED` : 'RERUNS OK';
  }
  const baseBadgeCls = data.replay.base.independentEvidencePassed
    ? 'badge-warn'
    : isBehavioral
      ? 'badge-fail'
      : 'badge-warn';

  const cliReplayCommand = `npx tsx src/cli.ts replay --run-id ${data.runId} --state-dir "${data.stateDir}"`;

  const attemptsRows = data.repair.attempts
    .map(
      (a) => `
      <tr>
        <td>#${a.attemptIndex}</td>
        <td><code>${esc(a.reservationId)}</code></td>
        <td><code>${esc(a.tirionSessionId ?? 'n/a')}</code></td>
        <td><span class="pill ${a.status === 'succeeded' ? 'badge-pass' : 'badge-fail'}">${esc(a.status)}</span></td>
        <td>${a.usage ? `${a.usage.inputTokens.toLocaleString()} / ${a.usage.outputTokens.toLocaleString()}` : 'n/a'}</td>
        <td>${a.usage ? `$${a.usage.estimatedUsd.toFixed(4)}` : '$0.0000'}</td>
        <td>${a.usage ? (a.usage.sandboxDegraded ? 'degraded' : 'required/ok') : 'n/a'}</td>
        <td>${a.durationMs} ms</td>
      </tr>`,
    )
    .join('\n');

  const checkpointsRows = data.omegaCheckpoints
    .map(
      (cp, idx) => `
      <tr>
        <td>${idx + 1}</td>
        <td><code>${esc(cp.id)}</code></td>
        <td><strong>${esc(cp.reason)}</strong></td>
        <td><span class="pill badge-neutral">${esc(cp.status)}</span></td>
        <td>${esc(cp.createdAt)}</td>
      </tr>`,
    )
    .join('\n');

  const coverageRows = data.analysis.publicTestCoverage
    .map(
      (c) => `
      <tr>
        <td><code>${esc(c.testFile)}</code></td>
        <td>${c.matchedSymbols.length} symbols (${esc(c.matchedSymbols.slice(0, 6).join(', '))}${c.matchedSymbols.length > 6 ? ', ...' : ''})</td>
        <td>${c.testCases.length} tests (${c.testCases.filter((t) => t.mentionsTargetSymbol).length} touching <code>${esc(data.analysis.selectedFinding.symbol)}</code>)</td>
      </tr>`,
    )
    .join('\n');

  const replayHistoryRows = data.replayHistory
    .map(
      (r) => `
      <tr>
        <td><code>${esc(r.replayId)}</code></td>
        <td>${esc(r.executedAt)}</td>
        <td><code>${esc(shortSha(r.baseCommit))}</code> -> <code>${esc(shortSha(r.headCommit))}</code></td>
        <td>${isBehavioral ? (r.base.independentEvidencePassed ? 'PASS (unexpected)' : 'FAIL (reproduced)') : (r.base.independentEvidencePassed ? 'NOT FOUND' : 'FLAGGED CONSTRUCT PRESENT')}</td>
        <td>${isBehavioral ? (r.head.independentEvidencePassed ? 'PASS (fixed)' : 'FAIL') : (r.head.independentEvidencePassed ? 'CONSTRUCT REMOVED' : 'STILL PRESENT')}</td>
        <td>${outcomeBadge(publicOutcome(r.head))}</td>
        <td><span class="pill ${r.differentialVerdict === 'fixed' ? 'badge-pass' : 'badge-fail'}">${esc(isBehavioral ? r.differentialVerdict : (r.differentialVerdict === 'fixed' ? 'static_recheck_ok' : r.differentialVerdict))}</span></td>
      </tr>`,
    )
    .join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Nightwatch Replay — 9AM Verification Report (${esc(data.runId)})</title>
  <style>
    :root {
      --bg: #0b1020;
      --panel: #131a2e;
      --panel-alt: #18223d;
      --border: #263356;
      --text: #e6ecf8;
      --muted: #9aa8c7;
      --accent: #60a5fa;
      --pass: #22c55e;
      --warn: #f59e0b;
      --fail: #ef4444;
      --draft: #a78bfa;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .container { max-width: 1180px; margin: 0 auto; padding: 28px 20px 64px; }
    header {
      display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start;
      gap: 16px; border-bottom: 1px solid var(--border); padding-bottom: 20px; margin-bottom: 24px;
    }
    h1 { margin: 0 0 6px; font-size: 26px; letter-spacing: -0.02em; }
    h2 { margin: 0 0 12px; font-size: 17px; color: #dbeafe; }
    .subtitle { color: var(--muted); font-size: 13px; }
    .actions { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
    button.replay-btn {
      background: linear-gradient(135deg, #2563eb, #4f46e5);
      color: #fff; border: none; border-radius: 8px; padding: 11px 18px;
      font-weight: 600; font-size: 14px; cursor: pointer;
      box-shadow: 0 4px 14px rgba(37, 99, 235, 0.35);
      transition: transform 0.12s ease, opacity 0.12s ease;
    }
    button.replay-btn:hover { transform: translateY(-1px); }
    button.replay-btn:disabled { opacity: 0.6; cursor: wait; transform: none; }
    button.secondary-btn {
      background: var(--panel-alt); color: var(--text);
      border: 1px solid var(--border); border-radius: 8px; padding: 10px 14px;
      font-size: 13px; cursor: pointer;
    }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 14px; margin-bottom: 22px; }
    .card {
      background: var(--panel); border: 1px solid var(--border); border-radius: 12px;
      padding: 16px 18px;
    }
    .section { margin-bottom: 22px; }
    .metric-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); }
    .metric-val { font-size: 20px; font-weight: 700; margin-top: 6px; word-break: break-word; }
    .pill {
      display: inline-block; padding: 3px 9px; border-radius: 999px;
      font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em;
    }
    .badge-pass { background: rgba(34, 197, 94, 0.18); color: #86efac; border: 1px solid rgba(34, 197, 94, 0.4); }
    .badge-warn { background: rgba(245, 158, 11, 0.18); color: #fcd34d; border: 1px solid rgba(245, 158, 11, 0.4); }
    .badge-fail { background: rgba(239, 68, 68, 0.18); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.4); }
    .badge-draft { background: rgba(167, 139, 250, 0.18); color: #ddd6fe; border: 1px solid rgba(167, 139, 250, 0.4); }
    .badge-neutral { background: rgba(148, 163, 184, 0.18); color: #cbd5e1; border: 1px solid rgba(148, 163, 184, 0.35); }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { color: var(--muted); font-weight: 600; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; }
    code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
    pre {
      background: #080d1a; border: 1px solid var(--border); border-radius: 8px;
      padding: 12px; overflow-x: auto; white-space: pre-wrap; margin: 8px 0 0; color: #cfe2ff;
    }
    .callout {
      border-left: 3px solid var(--warn); background: rgba(245, 158, 11, 0.08);
      padding: 12px 14px; border-radius: 6px; font-size: 13px; margin-bottom: 14px;
    }
    #replay-live-box {
      display: none; margin-bottom: 22px; border: 1px solid #3b82f6;
      background: rgba(37, 99, 235, 0.1);
    }
    .kv-grid { display: grid; grid-template-columns: 200px 1fr; gap: 6px 14px; font-size: 13px; }
    .kv-key { color: var(--muted); }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div>
        <h1>Nightwatch Replay — 9AM Verification Report</h1>
        <div class="subtitle">
          Run <code>${esc(data.runId)}</code> · Omega <code>${esc(data.omegaRunId)}</code> · Verifier <code>${esc(data.receipt.verifierVersion)}</code> · Generated ${esc(data.generatedAt)}
        </div>
      </div>
      <div class="actions">
        <button id="replay-btn" class="replay-btn" data-run-id="${esc(data.runId)}">▶ Replay Verification</button>
        <button id="copy-cli-btn" class="secondary-btn" data-cmd="${esc(cliReplayCommand)}">Copy CLI Replay Cmd</button>
      </div>
    </header>

    <div id="replay-live-box" class="card">
      <h2 id="replay-live-title">${isBehavioral ? 'Live Differential Replay' : 'Live Static Re-check'}</h2>
      <div id="replay-live-status" class="subtitle">Ready</div>
      <pre id="replay-live-output"></pre>
    </div>

    <div class="grid">
      <div class="card">
        <div class="metric-label">${verificationCardTitle}</div>
        <div class="metric-val"><span id="verdict-pill" class="pill ${badgeClass}">${esc(verificationVerdictLabel)}</span></div>
        <div class="subtitle">${esc(verificationSubline)}</div>
      </div>
      <div class="card">
        <div class="metric-label">PR Candidate State</div>
        <div class="metric-val"><span class="pill ${prBadgeClass}">${esc(data.prCandidate.prState)}</span></div>
        <div class="subtitle">
          ${
            data.prCandidate.publishMode === 'github_draft_pr' && data.prCandidate.prUrl
              ? `<a href="${esc(data.prCandidate.prUrl)}" target="_blank" rel="noopener noreferrer">#${data.prCandidate.prNumber} (${esc(data.prCandidate.repoFullName || '')})</a> · ${esc(data.prCandidate.reconciled ? 'reconciled' : 'created')} · Key <code>${esc(data.prCandidate.idempotencyKey.slice(0, 12))}</code>`
              : `Local staged · Key <code>${esc(data.prCandidate.idempotencyKey.slice(0, 12))}</code>`
          }
        </div>
      </div>
      <div class="card">
        <div class="metric-label">Sonar Analysis Graph</div>
        <div class="metric-val"><span class="pill ${sonarBadgeClass}">${esc(data.sonar.status)}</span></div>
        <div class="subtitle">${esc(data.sonar.commitBound ? 'SHA-bound' : 'Unbound/unavailable -> stays draft')} · <code>${esc(shortSha(data.sonar.analyzedCommitSha))}</code></div>
      </div>
      <div class="card">
        <div class="metric-label">Protected Tests</div>
        <div class="metric-val"><span class="pill ${data.replay.protectedTestsAudit.passed ? 'badge-pass' : 'badge-fail'}">${data.replay.protectedTestsAudit.passed ? 'PRESERVED' : 'VIOLATED'}</span></div>
        <div class="subtitle">${data.replay.protectedTestsAudit.preExistingCount} protected · +${data.replay.protectedTestsAudit.additiveTestFiles.length} additive</div>
      </div>
      <div class="card">
        <div class="metric-label">Spend &amp; Retries</div>
        <div class="metric-val">$${data.receipt.spendSummary.totalSettledUsd.toFixed(4)}</div>
        <div class="subtitle">Budget $${data.receipt.spendSummary.maxBudgetUsd.toFixed(2)} · ${data.receipt.spendSummary.attemptsUsed}/${data.receipt.spendSummary.maxAttempts} attempts</div>
      </div>
    </div>

    <div class="card section">
      <h2>Commit-Bound Receipt</h2>
      <div class="kv-grid">
        <div class="kv-key">Receipt ID</div><div><code>${esc(data.receipt.receiptId)}</code></div>
        <div class="kv-key">Omega Proof Receipt ID</div><div><code>${esc(data.receipt.omegaProofReceiptId)}</code></div>
        <div class="kv-key">Base Commit</div><div><code>${esc(data.receipt.baseCommit)}</code></div>
        <div class="kv-key">Head Commit</div><div><code>${esc(data.receipt.headCommit)}</code></div>
        <div class="kv-key">Verifier Version</div><div><code>${esc(data.receipt.verifierVersion)}</code></div>
        <div class="kv-key">Frozen Evidence SHA-256</div><div><code>${esc(data.receipt.evidenceSha256)}</code> (outside worktree: <code>${esc(data.evidence.evidenceDir)}</code>)</div>
        <div class="kv-key">Patch SHA-256</div><div><code>${esc(data.receipt.patchSha256)}</code></div>
        <div class="kv-key">Protected Tests Digest</div><div><code>${esc(data.receipt.protectedTestsDigest)}</code></div>
        <div class="kv-key">Receipt Canonical Digest</div><div><code>${esc(data.receipt.receiptDigest)}</code></div>
      </div>
    </div>

    <div class="card section">
      <h2>${data.analysis.timezoneAudit ? 'Independent Timezone Audit &amp; Selected Static Finding' : 'Selected Static Finding'}</h2>
      ${
        data.analysis.timezoneAudit
          ? `<div class="callout">
        <strong>Independent TZ Verification (${esc(data.analysis.timezoneAudit.file)}:${data.analysis.timezoneAudit.line}):</strong>
        ${esc(data.analysis.timezoneAudit.rationale)}
      </div>`
          : ''
      }
      <div class="kv-grid">
        <div class="kv-key">Finding ID</div><div><strong>${esc(data.analysis.selectedFinding.findingId)}</strong> (<code>${esc(data.analysis.selectedFinding.ruleId)}</code>)</div>
        <div class="kv-key">Location</div><div><code>${esc(data.analysis.selectedFinding.file)}:${data.analysis.selectedFinding.line}:${data.analysis.selectedFinding.column}</code> · symbol <code>${esc(data.analysis.selectedFinding.symbol)}</code></div>
        <div class="kv-key">Summary</div><div>${esc(data.analysis.selectedFinding.summary)}</div>
        <div class="kv-key">Root Cause</div><div>${esc(data.analysis.selectedFinding.rootCause)}</div>
        <div class="kv-key">Sonar Gate Detail</div><div>${esc(data.sonar.reason)}</div>
      </div>
      <pre>${esc(data.analysis.selectedFinding.evidenceSnippet)}</pre>
    </div>

    <div class="card section">
      <h2>Public Test Coverage Map</h2>
      ${
        data.analysis.liveV8Coverage
          ? `<div class="callout" style="border-left-color: var(--pass); background: rgba(34, 197, 94, 0.08);">
        <strong>Live V8 Coverage:</strong> ${esc(data.analysis.liveV8Coverage.detail)}
      </div>`
          : ''
      }
      <table>
        <thead>
          <tr><th>Test File</th><th>Imported Symbols</th><th>Coverage</th></tr>
        </thead>
        <tbody>${coverageRows}</tbody>
      </table>
    </div>

    ${
      data.analysis.sonarScout
        ? `<div class="card section">
      <h2>Live SonarCloud Scout Triage</h2>
      <div class="kv-grid">
        <div class="kv-key">Host URL</div><div>${esc(data.analysis.sonarScout.hostUrl)}</div>
        <div class="kv-key">Project Key</div><div><code>${esc(data.analysis.sonarScout.projectKey)}</code></div>
        <div class="kv-key">Branch</div><div>${esc(data.analysis.sonarScout.branch)}</div>
        <div class="kv-key">Analyzed Branch SHA</div><div><code>${esc(shortSha(data.analysis.sonarScout.analyzedBranchSha))}</code></div>
        <div class="kv-key">Total Open Issues</div><div>${data.analysis.sonarScout.totalOpenIssues}</div>
        <div class="kv-key">Rejected (Security/Hotspot)</div><div>${data.analysis.sonarScout.rejected.securityOrHotspot}</div>
        <div class="kv-key">Rejected (Sensitive File)</div><div>${data.analysis.sonarScout.rejected.sensitiveFile}</div>
        <div class="kv-key">Rejected (Non-Source/Script)</div><div>${data.analysis.sonarScout.rejected.nonSourceOrScript}</div>
        <div class="kv-key">Rejected (Unsupported Rule)</div><div>${data.analysis.sonarScout.rejected.unsupportedRule}</div>
        <div class="kv-key">Rejected (Missing Public Test)</div><div>${data.analysis.sonarScout.rejected.missingPublicTest}</div>
        <div class="kv-key">Eligible Candidates</div><div>${data.analysis.sonarScout.eligibleCandidates.length}</div>
        <div class="kv-key">Selected Issue Key</div><div><code>${esc(data.analysis.sonarScout.selectedCandidate.finding.sonarIssueKey || '')}</code></div>
        <div class="kv-key">Related Issue Keys</div><div><code>${esc((data.analysis.sonarScout.selectedCandidate.finding.relatedSonarIssueKeys || []).join(', '))}</code></div>
        <div class="kv-key">SonarCloud Link</div><div><a href="${esc(data.analysis.sonarScout.selectedCandidate.finding.sonarIssueUrl || '')}" target="_blank" rel="noopener noreferrer">Open Issue</a></div>
        <div class="kv-key">Score Breakdown</div><div>${esc(data.analysis.sonarScout.selectedCandidate.scoreBreakdown)}</div>
      </div>
    </div>`
        : ''
    }

    <div class="card section">
      <h2>${matrixTitle}</h2>
      <table>
        <thead>
          <tr><th>Commit</th><th>Role</th><th>${matrixColHeader}</th><th>Public Protected Tests (TZ=UTC)</th><th>Additive Tests</th><th>Duration</th></tr>
        </thead>
        <tbody>
          <tr>
            <td><code>${esc(shortSha(data.replay.baseCommit))}</code></td>
            <td><strong>BASE</strong></td>
            <td><span class="pill ${baseBadgeCls}">${esc(baseCellLabel)}</span></td>
            <td><span class="pill ${outcomeBadgeClass(publicOutcome(data.replay.base))}">${outcomeBadge(publicOutcome(data.replay.base))}</span></td>
            <td>n/a</td>
            <td>${data.replay.base.durationMs} ms</td>
          </tr>
          <tr>
            <td><code>${esc(shortSha(data.replay.headCommit))}</code></td>
            <td><strong>HEAD</strong></td>
            <td><span class="pill ${data.replay.head.independentEvidencePassed ? 'badge-pass' : 'badge-fail'}">${esc(headCellLabel)}</span></td>
            <td><span class="pill ${outcomeBadgeClass(publicOutcome(data.replay.head))}">${outcomeBadge(publicOutcome(data.replay.head))}</span></td>
            <td><span class="pill ${outcomeBadgeClass(additiveOutcome(data.replay.head))}">${data.replay.head.additiveTestsRun.length} (${outcomeBadge(additiveOutcome(data.replay.head))})</span></td>
            <td>${data.replay.head.durationMs} ms</td>
          </tr>
        </tbody>
      </table>
      <pre>--- BASE Independent Evidence Output ---
${esc(data.replay.base.independentEvidenceOutput)}

--- HEAD Independent Evidence Output ---
${esc(data.replay.head.independentEvidenceOutput)}</pre>
    </div>

    <div class="card section">
      <h2>Bounded Tirion Repair Attempts &amp; SQLite WAL Spend Ledger</h2>
      <table>
        <thead>
          <tr><th>Attempt</th><th>Reservation ID</th><th>Tirion Session</th><th>Status</th><th>Tokens (In/Out)</th><th>Cost (USD)</th><th>Shell Sandbox</th><th>Duration</th></tr>
        </thead>
        <tbody>${attemptsRows}</tbody>
      </table>
      <pre>${esc(data.repair.diffStat || '(no diff stat)')}</pre>
    </div>

    ${
      data.evidence.minimization
        ? (() => {
            const m = data.evidence.minimization;
            const isLegacyProxy =
              (m.strategy as string) === 'binary_search_string_length' ||
              (m.seedInput === '30000' &&
                typeof m.baseObservedFailure === 'string' &&
                m.baseObservedFailure.includes('"repeatCount"') &&
                m.baseObservedFailure.includes('"threshold":10'));
            const isNotApplicable =
              isLegacyProxy || m.status === 'not_applicable' || m.strategy === 'not_applicable';
            const naReason = isLegacyProxy
              ? 'Discarded legacy proxy-timing record (verifier 0.1.0); value was produced by a synthetic loop, not target repository code.'
              : (m.notApplicableReason ?? m.oracleDescription);
            return `<div class="card section">
      <h2>Automatic Input Minimization Provenance</h2>
      <div class="kv-grid">
        <div class="kv-key">Status</div><div>${esc(isNotApplicable ? 'not_applicable' : (m.status ?? 'minimized'))}</div>
        <div class="kv-key">Strategy</div><div>${esc(isNotApplicable ? 'not_applicable' : m.strategy)}</div>
        ${
          isNotApplicable
            ? `<div class="kv-key">Reason</div><div>${esc(naReason)}</div>`
            : `${m.probeMode ? `<div class="kv-key">Probe Mode</div><div><code>${esc(m.probeMode)}</code></div>` : ''}<div class="kv-key">Seed Input</div><div><code>${esc(m.seedInput)}</code></div>
        <div class="kv-key">Minimal Input</div><div><code>${esc(m.minimalInput)}</code></div>
        <div class="kv-key">Minimal Boundary Neighbor</div><div><code>${esc(m.minimalBoundaryNeighbor || 'n/a')}</code></div>
        <div class="kv-key">Evaluations Count</div><div>${m.evaluationsCount}</div>
        <div class="kv-key">Path Confirmed</div><div>${m.pathConfirmed ? 'Yes' : 'No'}</div>
        <div class="kv-key">Path Lines Hit</div><div><code>${esc(m.pathLinesHit.join(', '))}</code></div>
        <div class="kv-key">Oracle Description</div><div>${esc(m.oracleDescription)}</div>
        <div class="kv-key">Base Observed Failure</div><div>${esc(m.baseObservedFailure)}</div>
        <div class="kv-key">Expected Oracle Contract</div><div>${esc(m.expectedOracleContract)}</div>
        <div class="kv-key">Duration (ms)</div><div>${m.durationMs}</div>`
        }
      </div>
    </div>`;
          })()
        : ''
    }

    <div class="card section">
      <h2>Omega Authoritative Checkpoints (SqliteDurableRunStore)</h2>
      <table>
        <thead>
          <tr><th>#</th><th>Checkpoint ID</th><th>Reason / Stage</th><th>Status</th><th>Timestamp</th></tr>
        </thead>
        <tbody>${checkpointsRows}</tbody>
      </table>
    </div>

    <div class="card section">
      <h2>Replay History</h2>
      <table>
        <thead>
          <tr><th>Replay ID</th><th>Executed At</th><th>Commits</th><th>Base Evidence</th><th>Head Evidence</th><th>Public Tests</th><th>Verdict</th></tr>
        </thead>
        <tbody id="replay-history-body">${replayHistoryRows}</tbody>
      </table>
    </div>
  </div>

  <script>
    (function () {
      const replayBtn = document.getElementById('replay-btn');
      const copyBtn = document.getElementById('copy-cli-btn');
      const liveBox = document.getElementById('replay-live-box');
      const liveTitle = document.getElementById('replay-live-title');
      const liveStatus = document.getElementById('replay-live-status');
      const liveOutput = document.getElementById('replay-live-output');
      const historyBody = document.getElementById('replay-history-body');

      if (copyBtn) {
        copyBtn.addEventListener('click', async () => {
          const cmd = copyBtn.getAttribute('data-cmd') || '';
          try {
            await navigator.clipboard.writeText(cmd);
            copyBtn.textContent = 'Copied!';
            setTimeout(() => { copyBtn.textContent = 'Copy CLI Replay Cmd'; }, 1500);
          } catch {
            liveBox.style.display = 'block';
            liveTitle.textContent = 'CLI Replay Command';
            liveStatus.textContent = 'Copy and run in terminal:';
            liveOutput.textContent = cmd;
          }
        });
      }

      if (replayBtn) {
        replayBtn.addEventListener('click', async () => {
          const runId = replayBtn.getAttribute('data-run-id');
          liveBox.style.display = 'block';
          if (window.location.protocol === 'file:') {
            const cmd = copyBtn ? copyBtn.getAttribute('data-cmd') : '';
            liveTitle.textContent = 'Offline File Mode — Start Replay Server or Run CLI';
            liveStatus.textContent = 'To trigger live browser replay, serve this report via "npx tsx src/cli.ts serve --state-dir <dir>". CLI equivalent:';
            liveOutput.textContent = cmd;
            return;
          }

          replayBtn.disabled = true;
          replayBtn.textContent = ${isBehavioral ? "'Replaying...'" : "'Re-checking...'"};
          liveTitle.textContent = ${isBehavioral ? "'Executing Live Differential Replay...'" : "'Executing Live Static Re-check...'"};
          liveStatus.textContent = 'Checking receipt integrity and running frozen independent evidence on baseCommit and headCommit...';
          liveOutput.textContent = '';

          try {
            const resp = await fetch('/api/replay/' + encodeURIComponent(runId), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
            });
            const data = await resp.json();
            if (!resp.ok) {
              throw new Error(data.error || ('HTTP ' + resp.status));
            }
            const r = data.replay;
            const isBeh = (r.evidenceKind || ${JSON.stringify(evidenceKind)}) === 'behavioral_replay';
            liveTitle.textContent = (isBeh ? 'Live Replay Complete — Verdict: ' : 'Live Static Re-check Complete — Verdict: ') + r.differentialVerdict.toUpperCase();
            liveStatus.textContent =
              'Replay ID ' + r.replayId +
              ' | Kind: ' + (r.evidenceKind || ${JSON.stringify(evidenceKind)}) +
              ' | Receipt Valid: ' + String(data.receiptVerification.valid) +
              ' | Base: ' + (isBeh ? (r.base.independentEvidencePassed ? 'PASS' : 'FAIL (reproduced)') : (r.base.independentEvidencePassed ? 'NOT FOUND' : 'FLAGGED CONSTRUCT PRESENT')) +
              ' | Head: ' + (isBeh ? (r.head.independentEvidencePassed ? 'PASS (fixed)' : 'FAIL') : (r.head.independentEvidencePassed ? 'CONSTRUCT REMOVED' : 'STILL PRESENT')) +
              ' | Public Tests: ' + ${CLIENT_PUBLIC_WORD};
            liveOutput.textContent = JSON.stringify({
              replayId: r.replayId,
              evidenceKind: r.evidenceKind || ${JSON.stringify(evidenceKind)},
              verdict: r.differentialVerdict,
              receiptValid: data.receiptVerification.valid,
              baseEvidenceExitCode: r.base.independentEvidenceExitCode,
              headEvidenceExitCode: r.head.independentEvidenceExitCode,
              headPublicTestsPassed: r.head.publicTestsPassed,
              headOutput: r.head.independentEvidenceOutput,
            }, null, 2);

            if (historyBody) {
              const tr = document.createElement('tr');
              tr.innerHTML =
                '<td><code>' + r.replayId + '</code></td>' +
                '<td>' + r.executedAt + '</td>' +
                '<td><code>' + r.baseCommit.slice(0, 12) + '</code> -&gt; <code>' + r.headCommit.slice(0, 12) + '</code></td>' +
                '<td>' + (isBeh ? (r.base.independentEvidencePassed ? 'PASS (unexpected)' : 'FAIL (reproduced)') : (r.base.independentEvidencePassed ? 'NOT FOUND' : 'FLAGGED CONSTRUCT PRESENT')) + '</td>' +
                '<td>' + (isBeh ? (r.head.independentEvidencePassed ? 'PASS (fixed)' : 'FAIL') : (r.head.independentEvidencePassed ? 'CONSTRUCT REMOVED' : 'STILL PRESENT')) + '</td>' +
                '<td>' + ${CLIENT_PUBLIC_WORD} + '</td>' +
                '<td><span class="pill ' + (r.differentialVerdict === 'fixed' ? 'badge-pass' : 'badge-fail') + '">' + (isBeh ? r.differentialVerdict : (r.differentialVerdict === 'fixed' ? 'static_recheck_ok' : r.differentialVerdict)) + '</span></td>';
              historyBody.prepend(tr);
            }
          } catch (err) {
            liveTitle.textContent = 'Live Replay Failed';
            liveStatus.textContent = err instanceof Error ? err.message : String(err);
          } finally {
            replayBtn.disabled = false;
            replayBtn.textContent = '▶ Replay Verification';
          }
        });
      }
    })();
  </script>
</body>
</html>
`;
}

export function writeNineAmReportArtifacts(
  stateDir: string,
  data: NineAmReportData,
): { htmlPath: string; jsonPath: string } {
  const reportsDir = path.resolve(stateDir, 'reports', data.runId);
  fs.mkdirSync(reportsDir, { recursive: true });
  const htmlPath = path.join(reportsDir, 'report.html');
  const jsonPath = path.join(reportsDir, 'report.json');

  fs.writeFileSync(htmlPath, renderNineAmHtmlReport(data), 'utf8');
  fs.writeFileSync(jsonPath, JSON.stringify(data, null, 2) + '\n', 'utf8');

  return { htmlPath, jsonPath };
}
