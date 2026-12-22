/** Real Scout tools: SonarQube issues and flaky suites in, open crew or earlier PRs out. Reads only. */
import fs from 'node:fs';
import path from 'node:path';
import { determineEvidenceKind } from '../../evidence-freezer.js';
import { findMatchingOpenPrForFinding, listOpenGitHubPrs } from '../../github-publisher.js';
import { buildFlakyTestFinding, buildRerunStatisticsEvidence, diagnoseFlakySuite } from '../../lane-b-flaky-test.js';
import { flakyHandoffId } from '../../watch-shift.js';
import { deriveDeterministicTaskId } from './task-id.js';
import { fetchSonarIssuePage, rankAllSonarIssues, SONAR_ISSUE_PAGE_SIZE } from '../../sonar-scout.js';
import type { AnalysisResult, SonarFullRankingReport, StaticFinding, WorkLane as ShiftLane } from '../../types.js';
import { mapPublicTestCoverage } from '../../umami-analyzer.js';
import { limited, limitedSync } from '../limits.js';
import type { Finding, WorkLane } from '../roles/role.js';
import { jobIdFor, type ScoutTools } from '../roles/scout.js';
import { abortable, crewNetworkRunner, git, publishBranch, publishesToGitHub, type CrewToolsConfig, type ToolState } from './shared.js';

export interface ScoutDeps {
  readonly scoutLoader?: (config: CrewToolsConfig, signal: AbortSignal) => Promise<SonarFullRankingReport>;
  readonly flakyDiagnoser?: typeof diagnoseFlakySuite;
  readonly flakyTrialRunner?: NonNullable<Parameters<typeof diagnoseFlakySuite>[0]['trialRunner']>;
  readonly ghRunner?: (args: string[], cwd: string) => string;
}

const LANES: Record<ShiftLane, WorkLane> = {
  sonar_public_test: 'repair',
  lane_a_additive_test: 'additive_test',
  lane_b_flaky_test: 'flaky',
};

function rankingLoader(): NonNullable<ScoutDeps['scoutLoader']> {
  let page = 1;
  return async (config, signal) => {
    if (config.scoutRankingPath && fs.existsSync(config.scoutRankingPath)) {
      return JSON.parse(fs.readFileSync(config.scoutRankingPath, 'utf8')) as SonarFullRankingReport;
    }
    const hostUrl = (config.sonarHostUrl ?? 'https://sonarcloud.io').replace(/\/$/, '');
    const projectKey = config.sonarProjectKey ?? 'solnikhil_umami';
    const fetched = await fetchSonarIssuePage({
      hostUrl, projectKey, branch: config.sonarBranch, token: config.sonarToken, fetchImpl: config.fetchImpl, signal, page,
    });
    const report = rankAllSonarIssues({
      repoRoot: path.resolve(config.repoRoot), hostUrl, projectKey, branch: config.sonarBranch ?? 'main',
      analyzedBranchSha: null, rawIssues: fetched.issues,
      preferredRule: config.preferredSonarRule, preferredFile: config.preferredTargetFile,
    });
    // Keep the existing 1,000-issue ceiling, but spread the reads across separate ticks.
    page = page === 1 && fetched.total > SONAR_ISSUE_PAGE_SIZE ? 2 : 1;
    return report;
  };
}

function toFinding(repoRoot: string, repoBase: string, lane: ShiftLane, found: StaticFinding): Finding {
  const target = path.basename(found.file, path.extname(found.file));
  const selected: StaticFinding = lane === 'sonar_public_test' ? found : { ...found, workLane: lane };
  const analysis: AnalysisResult = {
    repoRoot,
    baseCommit: repoBase,
    analyzedAt: new Date().toISOString(),
    findings: [selected],
    selectedFinding: selected,
    publicTestCoverage: mapPublicTestCoverage(repoRoot, target, selected.symbol),
    source: selected.source ?? 'sonarcloud',
  };
  return {
    lane: LANES[lane],
    findingId: selected.findingId,
    ruleId: selected.ruleId,
    file: selected.file,
    symbol: selected.symbol,
    title: selected.title,
    // An estimate until the evidence is frozen; the Verifier records the real kind.
    evidenceKind: determineEvidenceKind(analysis),
    provenance: lane === 'lane_b_flaky_test' ? 'flaky detection' : 'sonarqube',
    data: { analysis },
  };
}

/** One finding from each lane in turn, so a long backlog in one lane cannot starve the others. */
function interleave(lanes: readonly (readonly Finding[])[]): Finding[] {
  const out: Finding[] = [];
  const seen = new Set<string>();
  for (let i = 0; lanes.some((lane) => i < lane.length); i++) {
    for (const lane of lanes) {
      const finding = lane[i];
      if (finding && !seen.has(finding.findingId)) {
        seen.add(finding.findingId);
        out.push(finding);
      }
    }
  }
  return out;
}

export function scoutTools(config: CrewToolsConfig, state: ToolState, deps: ScoutDeps = {}): ScoutTools {
  const repoRoot = path.resolve(config.repoRoot);
  const currentCommit = () => git(['-C', repoRoot, 'rev-parse', 'HEAD']);
  const loadRanking = deps.scoutLoader ?? rankingLoader();

  return {
    async listFindings(signal) {
      const repoBase = currentCommit();
      const lanes: Finding[][] = [];
      if (config.lanes.some((l) => l !== 'lane_b_flaky_test')) {
        const report = await limited('sonarqube', () => loadRanking(config, signal));
        for (const [lane, candidates] of [
          ['sonar_public_test', report.eligibleCandidates],
          ['lane_a_additive_test', report.laneACandidates ?? []],
        ] as const) {
          if (config.lanes.includes(lane)) {
            lanes.push(candidates.map((c) => toFinding(repoRoot, repoBase, lane, c.finding)));
          }
        }
      }
      return { repoBase, findings: interleave(lanes) };
    },

    diagnoseFlaky: config.lanes.includes('lane_b_flaky_test') ? async (detection, runId, signal) => {
      const { suiteFile, baseCommit, classification } = detection;
      const stale = { summary: `Skipped flaky diagnosis for ${suiteFile}: checkout moved from ${baseCommit}` };
      if (currentCommit() !== baseCommit) return stale;
      const diagnosis = await abortable(signal, (processRegistry) =>
        (deps.flakyDiagnoser ?? diagnoseFlakySuite)({ repoRoot, detection, processRegistry, trialRunner: deps.flakyTrialRunner }));
      signal.throwIfAborted();
      if (currentCommit() !== baseCommit) return stale;
      const diagnosisOnly = !diagnosis.repairEligible;
      const diagnosisId = flakyHandoffId(suiteFile, baseCommit);
      state.ledger.saveFlakyDiagnosis({
        diagnosisId, runId, suiteFile, baseCommit, classification, rootCauseLocation: diagnosis.rootCauseLocation,
        repairEligible: diagnosis.repairEligible, diagnosisOnly, evidenceKind: 'rerun_statistics',
        rerunStatistics: buildRerunStatisticsEvidence({ detection, diagnosis, candidateRuns: 0, candidateFailures: 0, diagnosisOnly }),
        diagnosisMarkdownPath: null, createdAt: diagnosis.diagnosedAt,
      });
      if (diagnosisOnly) return { summary: diagnosis.summary };
      const found = toFinding(repoRoot, baseCommit, 'lane_b_flaky_test', buildFlakyTestFinding(detection, diagnosis));
      return { summary: diagnosis.summary, job: {
        finding: { ...found, data: { ...found.data, flakyDiagnosisId: diagnosisId } },
        repoBase: baseCommit,
      } };
    } : undefined,

    async openPrLookup() {
      if (!publishesToGitHub(config)) return () => null;
      // A failed lookup throws: spending on a finding that may already have a PR is worse than retrying.
      const openPrs = limitedSync('github', () =>
        listOpenGitHubPrs({ repoFullName: config.githubPublishRepo!, cwd: repoRoot,
          ghRunner: deps.ghRunner ?? crewNetworkRunner('gh', config.deadlineMs) }),
      );
      return (finding) => {
        const source = (finding.data?.['analysis'] as AnalysisResult | undefined)?.selectedFinding;
        const branches = [publishBranch(jobIdFor(finding))];
        if (source) branches.push(`nightwatch/${deriveDeterministicTaskId(source)}`);
        for (const expectedBranchName of branches) {
          const match = findMatchingOpenPrForFinding({
            openPrs, expectedBranchName, findingId: finding.findingId, ruleId: finding.ruleId,
            file: finding.file, symbol: finding.symbol, sonarIssueKey: source?.sonarIssueKey,
          });
          if (match) return { pr: match.pr.number };
        }
        return null;
      };
    },
  };
}
