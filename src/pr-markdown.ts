/** Renders the PR description from stored evidence, replay and Sonar results. */
import { outcomeWord, publicOutcome } from './crew/honest.js';
import { inferLegacyEvidenceKind } from './evidence-freezer.js';
import type {
  AnalysisResult,
  DifferentialReplayResult,
  FrozenEvidenceBundle,
  RepairOutcome,
  SonarGateResult,
} from './types.js';

type Provenance = NonNullable<FrozenEvidenceBundle['additiveTestProvenance']>;
type RerunStats = NonNullable<FrozenEvidenceBundle['rerunStatistics']>;
type Minimization = NonNullable<FrozenEvidenceBundle['minimization']>;

export interface PrBodyParams {
  readonly runId: string;
  readonly analysis: AnalysisResult;
  readonly evidence: FrozenEvidenceBundle;
  readonly repair: RepairOutcome;
  readonly replay: DifferentialReplayResult;
  readonly sonar: SonarGateResult;
  readonly prState: 'draft' | 'ready';
}

const percent = (rate: number): string => `${(rate * 100).toFixed(1)}%`;
const percentOrNa = (rate: number | null): string => (rate === null ? 'n/a' : percent(rate));

function laneAAuthoringDetail(prov: Provenance): string {
  if (prov.authoringMethod === 'template_generated') {
    const template = `${prov.templateId ?? 'unknown'}@${prov.templateVersion ?? '0.0.0'}`;
    return ` (template \`${template}\`)`;
  }
  if (prov.authoringMethod === 'tirion_authored') {
    return ` (session \`${prov.authoringSessionId ?? 'unknown'}\`, cost $${prov.authoringCostUsd.toFixed(4)})`;
  }
  if (prov.authoringMethod === 'human_authored' || prov.authoringMethod === 'developer_agent_authored') {
    return prov.authorName ? ` (author: ${prov.authorName})` : '';
  }
  return '';
}

function laneASection(prov: Provenance): string[] {
  const sources = prov.expectedBehaviorSources.map((s) => '`' + s + '`').join(', ');
  const lines = [
    '',
    '### Lane A — Additive Regression Test Provenance',
    `- **Authoring Method:** \`${prov.authoringMethod}\`${laneAAuthoringDetail(prov)}`,
    `- **Expected Behavior Sources:** ${sources}`,
  ];
  const independent = prov.independentBehaviorSource;
  if (independent) {
    lines.push(
      `- **Independent Behavior Source:** \`${independent.kind}\` — \`${independent.reference}\` (${independent.statement})`,
    );
  }
  lines.push(`- **Contract Rationale:** ${prov.expectedBehaviorRationale}`);
  const sha = prov.frozenTestSha256.slice(0, 16);
  if (prov.commitToPr) {
    lines.push(
      `- **Additive Test File (Committed to PR):** \`${prov.proposedPrTestPath}\` (${prov.testLineCount} lines, SHA-256 \`${sha}\`)`,
    );
  } else {
    const omitted =
      prov.prTestOmittedReason ??
      'No deterministic additive test exists; timing-based check is retained as frozen controller evidence only.';
    lines.push(
      `- **Additive Test File (PR Diff):** None committed — ${omitted}`,
      `- **Frozen Controller Evidence SHA-256:** \`${sha}\` (${prov.testLineCount} lines, controller-only)`,
    );
  }
  const v = prov.validation;
  lines.push(
    `- **Pre-Freeze Validation:** negative control=${v.negativeControlPassed}, base failure kind=\`${v.baseDefectFailureKind}\`, V8 flagged-line hits=${v.coverageLineHits ?? 0}, source-text read detected=${v.sourceTextReadDetected}`,
  );
  return lines;
}

function staticResult(replay: DifferentialReplayResult): string {
  if (replay.differentialVerdict === 'fixed' && replay.head.independentEvidencePassed) return 'flagged construct removed';
  return `verdict ${replay.differentialVerdict}`;
}

function verificationLine(params: PrBodyParams, evidenceKind: string, stats: RerunStats | undefined): string {
  const { replay, sonar } = params;
  const outcome = publicOutcome(replay.head);
  const publicTests = outcomeWord(outcome);
  if (evidenceKind === 'behavioral_replay') {
    const notRun = outcome === 'not_run' ? ' (not run, so they are not evidence of a pass)' : '';
    return `- **Differential Replay Verdict:** \`${replay.differentialVerdict}\` (base reproduced defect: ${!replay.base.independentEvidencePassed}, head fixed: ${replay.head.independentEvidencePassed}, public protected tests: ${publicTests}${notRun})`;
  }
  if (evidenceKind === 'rerun_statistics' && stats) {
    return `- **Rerun Statistics Verdict:** base flake rate ${stats.baseFailures}/${stats.baseRuns} (${percent(stats.baseFlakeRate)}) vs candidate ${stats.candidateFailures}/${stats.candidateRuns} (${percentOrNa(stats.candidateFlakeRate)}); 95% upper bound <= ${percentOrNa(stats.zeroFailureUpperBound95)}; p-value under base rate = ${stats.pValueUnderBaseRate ?? 'n/a'}; public tests ${publicTests}`;
  }
  const gate = sonar.status === 'passed' ? 'OK' : sonar.status;
  return `- **Verification Result:** static re-check: ${staticResult(replay)}; public tests ${publicTests}; Sonar gate ${gate}`;
}

function headerLines(params: PrBodyParams, evidenceKind: string, stats: RerunStats | undefined): string[] {
  const { analysis, evidence, repair, replay, sonar } = params;
  const f = analysis.selectedFinding;
  const isFixtureRepair = repair.attempts.some((a) => a.usage?.provider === 'deterministic_test_patch');
  const fixtureWarning = [
    '> **FIXTURE REPAIR (ZERO-SPEND SMOKE TEST ONLY):** This repair was applied by the deterministic local smoke fixture (`deterministic_test_patch`), NOT a live Tirion LLM session. Do not count this as a real repair.',
    '',
  ];
  const bound =
    sonar.commitBound && sonar.analyzedCommitSha ? ` (SHA-bound to \`${sonar.analyzedCommitSha.slice(0, 12)}\`)` : '';
  const audit = replay.protectedTestsAudit;
  return [
    `## Nightwatch Replay Candidate (${params.prState.toUpperCase()})`,
    '',
    ...(isFixtureRepair ? fixtureWarning : []),
    `- **Run ID:** \`${params.runId}\``,
    `- **Evidence Kind:** \`${evidenceKind}\``,
    ...(f.workLane ? [`- **Work Lane:** \`${f.workLane}\``] : []),
    `- **Finding:** \`${f.findingId}\` — ${f.title}`,
    `- **File / Symbol:** \`${f.file}:${f.line}\` (\`${f.symbol}\`)`,
    `- **Commits:** \`${analysis.baseCommit.slice(0, 12)}\` -> \`${(repair.headCommit ?? '').slice(0, 12)}\``,
    `- **Frozen Evidence SHA-256:** \`${evidence.evidenceSha256}\``,
    verificationLine(params, evidenceKind, stats),
    `- **Protected Tests Preserved:** ${audit.passed} (+${audit.additiveTestFiles.length} additive)`,
    '- **Diff Policy:** production <= 150 lines; additive regression test lines counted separately (<= 300 lines)',
    `- **Sonar PR Candidate Gate:** \`${sonar.status}\`${bound} — ${sonar.reason}`,
  ];
}

function flakySection(stats: RerunStats): string[] {
  const [low, high] = stats.baseWilsonCi95;
  const lines = [
    '',
    '### Lane B — Flaky Test Rerun Statistics & Diagnosis',
    `- **Suite:** \`${stats.suiteFile}\``,
    `- **Statistical Rule:** \`${stats.statisticalRule.ruleName}\` (${stats.statisticalRule.description})`,
    `- **Base Rerun Rate (TZ=${stats.timezone ?? 'UTC'}):** ${stats.baseFailures}/${stats.baseRuns} (${percent(stats.baseFlakeRate)}, 95% Wilson CI [${percent(low)}, ${percent(high)}])`,
    `- **Candidate Rerun Rate (TZ=${stats.timezone ?? 'UTC'}):** ${stats.candidateFailures}/${stats.candidateRuns} (${percentOrNa(stats.candidateFlakeRate)})`,
  ];
  if (stats.zeroFailureUpperBound95 !== null) {
    lines.push(
      `- **95% Upper Bound on Remaining Flake Rate:** <= ${percent(stats.zeroFailureUpperBound95)} (p-value under base rate: ${stats.pValueUnderBaseRate ?? 'n/a'})`,
    );
  }
  lines.push(
    `- **Root Cause Location:** \`${stats.diagnosis.rootCauseLocation}\``,
    `- **Diagnosis Summary:** ${stats.diagnosis.summary}`,
  );
  return lines;
}

function sonarSection(analysis: AnalysisResult): string[] {
  const f = analysis.selectedFinding;
  const lines = ['', '### SonarCloud Metadata', `- **Rule ID:** \`${f.ruleId}\``];
  if (f.sonarIssueKey) lines.push(`- **SonarCloud Issue:** \`${f.sonarIssueKey}\``);
  if (f.relatedSonarIssueKeys?.length) {
    const related = f.relatedSonarIssueKeys.map((k) => '`' + k + '`').join(', ');
    lines.push(`- **Related Issues:** ${related}`);
  }
  if (f.sonarIssueUrl) lines.push(`- **SonarCloud URL:** ${f.sonarIssueUrl}`);
  const scout = analysis.sonarScout;
  if (scout) {
    lines.push(
      `- **Scout Triage:** ${scout.totalOpenIssues} total open issues, ${scout.rejected.securityOrHotspot} security/hotspot rejected, ${scout.rejected.sensitiveFile} sensitive file rejected`,
    );
  }
  return lines;
}

function coverageSection(analysis: AnalysisResult): string[] {
  const cov = analysis.liveV8Coverage;
  if (!cov?.available) return [];
  return [
    '',
    '### Live V8 Coverage',
    `- **Target File:** \`${cov.targetFile}\``,
    `- **Finding Line:** ${cov.findingLine} (line hits: ${cov.lineHits ?? 0})`,
    `- **Statements:** ${cov.coveredStatements}/${cov.totalStatements} covered`,
    `- **Detail:** ${cov.detail}`,
  ];
}

/** Records from verifier 0.1.0 that timed a proxy instead of the target repository's code. */
function isLegacyProxyTiming(m: Minimization): boolean {
  if ((m.strategy as string) === 'binary_search_string_length') return true;
  const observed = m.seedInput === '30000' && typeof m.baseObservedFailure === 'string' ? m.baseObservedFailure : '';
  return observed.includes('"repeatCount"') && observed.includes('"threshold":10');
}

function minimizationLines(m: Minimization): string[] {
  if (isLegacyProxyTiming(m)) {
    return [
      '- **Status:** `not_applicable`',
      '- **Reason:** Legacy proxy-timing record (verifier 0.1.0) discarded; not measured against target repository code.',
    ];
  }
  if (m.status === 'not_applicable' || m.strategy === 'not_applicable') {
    return ['- **Status:** `not_applicable`', `- **Reason:** ${m.notApplicableReason ?? m.oracleDescription}`];
  }
  if (m.strategy === 's8786_superlinear_growth' && m.s8786Growth) {
    const g = m.s8786Growth;
    const ladder = g.measurements.map((pt) => `n=${pt.inputLength}: ${pt.medianMs.toFixed(2)}ms`).join(', ');
    const ratios = g.growthRatios.map((r) => `${r}x`).join(', ');
    return [
      `- **Strategy:** \`${m.strategy}\` (probe mode: \`${g.probeMode}\`)`,
      `- **Target:** \`${g.targetLabel}\` (regex \`${g.regexLiteral}\`)`,
      `- **Adversarial Input Template:** \`${g.inputTemplate}\``,
      `- **Measured Timing Ladder (5-run medians):** ${ladder}`,
      `- **Median Growth Ratio:** ${g.medianGrowthRatio}x (ratios: [${ratios}])`,
      `- **Evaluations:** ${m.evaluationsCount}`,
    ];
  }
  const neighbor = m.minimalBoundaryNeighbor === null ? [] : [`- **Boundary Neighbor:** \`${m.minimalBoundaryNeighbor}\``];
  return [
    `- **Strategy:** \`${m.strategy}\``,
    `- **Seed \u2192 Minimal:** \`${m.seedInput}\` \u2192 \`${m.minimalInput}\``,
    ...neighbor,
    `- **Evaluations:** ${m.evaluationsCount}`,
    `- **Path Lines Hit:** ${m.pathLinesHit.join(', ')}`,
  ];
}

export function buildPrBodyMarkdown(params: PrBodyParams): string {
  const { analysis, evidence, replay } = params;
  const f = analysis.selectedFinding;
  const evidenceKind = inferLegacyEvidenceKind({
    evidenceKind: replay.evidenceKind ?? evidence.evidenceKind,
    ruleId: f.ruleId,
    findingId: f.findingId,
    replayOutput: replay.base.independentEvidenceOutput,
  });
  const stats = replay.rerunStatistics ?? evidence.rerunStatistics;
  const prov = replay.additiveTestProvenance ?? evidence.additiveTestProvenance ?? f.additiveTestProvenance;

  const lines = headerLines(params, evidenceKind, stats);
  if (prov) {
    lines.push(...laneASection(prov));
  } else if (f.workLane === 'lane_a_additive_test') {
    lines.push(
      '',
      '### Lane A — Additive Test Status',
      '- **Additive Test File (PR Diff):** None committed — no deterministic additive test passed independent validation; shipped with static re-check verification only.',
    );
  }
  if (stats) lines.push(...flakySection(stats));
  if (f.source === 'sonarcloud') lines.push(...sonarSection(analysis));
  lines.push(...coverageSection(analysis));
  if (evidence.minimization) lines.push('', '### Automatic Input Minimization', ...minimizationLines(evidence.minimization));
  if (analysis.timezoneAudit) lines.push('', '### Independent Timezone Audit Note', analysis.timezoneAudit.rationale);
  return lines.join('\n');
}
