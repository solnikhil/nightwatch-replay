/** Real Scout tools: SonarQube issues and flaky suites in, open crew or earlier PRs out. Reads only. */
import fs from 'node:fs';
import path from 'node:path';
import { determineEvidenceKind } from '../../evidence-freezer.js';
import { findMatchingOpenPrForFinding, listOpenGitHubPrs } from '../../github-publisher.js';
import {
  buildFlakyTestFinding,
  DEFAULT_UMAMI_FLAKY_CANDIDATE_SUITES,
  detectFlakySuite,
  diagnoseFlakySuite,
} from '../../lane-b-flaky-test.js';
import { deriveDeterministicTaskId } from '../../shift-runner.js';
import { fetchSonarOpenIssues, rankAllSonarIssues } from '../../sonar-scout.js';
import type { AnalysisResult, SonarFullRankingReport, StaticFinding, WorkLane as ShiftLane } from '../../types.js';
import { mapPublicTestCoverage } from '../../umami-analyzer.js';
import { limited, limitedSync } from '../limits.js';
import type { Finding, WorkLane } from '../roles/role.js';
import { jobIdFor, type ScoutTools } from '../roles/scout.js';
import { abortable, git, publishBranch, publishesToGitHub, type CrewToolsConfig } from './shared.js';

export interface ScoutDeps {
  readonly scoutLoader?: (config: CrewToolsConfig, signal: AbortSignal) => Promise<SonarFullRankingReport>;
  readonly flakyDetector?: typeof detectFlakySuite;
  readonly flakyDiagnoser?: typeof diagnoseFlakySuite;
  readonly ghRunner?: (args: string[], cwd: string) => string;
}

const LANES: Record<ShiftLane, WorkLane> = {
  sonar_public_test: 'repair',
  lane_a_additive_test: 'additive_test',
  lane_b_flaky_test: 'flaky',
};

async function loadRanking(config: CrewToolsConfig, signal: AbortSignal): Promise<SonarFullRankingReport> {
  if (config.scoutRankingPath && fs.existsSync(config.scoutRankingPath)) {
    return JSON.parse(fs.readFileSync(config.scoutRankingPath, 'utf8')) as SonarFullRankingReport;
  }
  const hostUrl = (config.sonarHostUrl ?? 'https://sonarcloud.io').replace(/\/$/, '');
  const projectKey = config.sonarProjectKey ?? 'solnikhil_umami';
  const fetched = await fetchSonarOpenIssues({
    hostUrl,
    projectKey,
    branch: config.sonarBranch,
    token: config.sonarToken,
    fetchImpl: config.fetchImpl,
    signal,
  });
  return rankAllSonarIssues({
    repoRoot: path.resolve(config.repoRoot),
    hostUrl,
    projectKey,
    branch: fetched.branch,
    analyzedBranchSha: fetched.analyzedBranchSha,
    rawIssues: fetched.issues,
    preferredRule: config.preferredSonarRule,
    preferredFile: config.preferredTargetFile,
  });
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

export function scoutTools(config: CrewToolsConfig, deps: ScoutDeps = {}): ScoutTools {
  const repoRoot = path.resolve(config.repoRoot);

  async function flaky(repoBase: string, signal: AbortSignal): Promise<Finding[]> {
    const out: Finding[] = [];
    for (const suite of config.flakySuites ?? DEFAULT_UMAMI_FLAKY_CANDIDATE_SUITES) {
      if (!fs.existsSync(path.join(repoRoot, suite))) continue;
      const found = await abortable(signal, async (processRegistry) => {
        const detection = await (deps.flakyDetector ?? detectFlakySuite)({
          repoRoot,
          suiteFile: suite,
          baseCommit: repoBase,
          runs: config.flakyRuns,
          processRegistry,
        });
        if (detection.classification !== 'flaky') return null;
        const diagnosis = await (deps.flakyDiagnoser ?? diagnoseFlakySuite)({ repoRoot, detection, processRegistry });
        return buildFlakyTestFinding(detection, diagnosis);
      });
      if (found) out.push(toFinding(repoRoot, repoBase, 'lane_b_flaky_test', found));
    }
    return out;
  }

  return {
    async listFindings(signal) {
      const repoBase = git(['-C', repoRoot, 'rev-parse', 'HEAD']);
      const lanes: Finding[][] = [];
      if (config.lanes.some((l) => l !== 'lane_b_flaky_test')) {
        const report = await limited('sonarqube', () => (deps.scoutLoader ?? loadRanking)(config, signal));
        for (const [lane, candidates] of [
          ['sonar_public_test', report.eligibleCandidates],
          ['lane_a_additive_test', report.laneACandidates ?? []],
        ] as const) {
          if (config.lanes.includes(lane)) {
            lanes.push(candidates.map((c) => toFinding(repoRoot, repoBase, lane, c.finding)));
          }
        }
      }
      if (config.lanes.includes('lane_b_flaky_test')) lanes.push(await flaky(repoBase, signal));
      return { repoBase, findings: interleave(lanes) };
    },

    async openPrFor(finding) {
      if (!publishesToGitHub(config)) return null;
      // A failed lookup throws: spending on a finding that may already have a PR is worse than retrying.
      const openPrs = limitedSync('github', () =>
        listOpenGitHubPrs({ repoFullName: config.githubPublishRepo!, cwd: repoRoot, ghRunner: deps.ghRunner }),
      );
      const source = (finding.data?.['analysis'] as AnalysisResult | undefined)?.selectedFinding;
      const branches = [publishBranch(jobIdFor(finding))];
      if (source) branches.push(`nightwatch/${deriveDeterministicTaskId(source)}`);
      for (const expectedBranchName of branches) {
        const match = findMatchingOpenPrForFinding({
          openPrs,
          expectedBranchName,
          findingId: finding.findingId,
          ruleId: finding.ruleId,
          file: finding.file,
          symbol: finding.symbol,
          sonarIssueKey: source?.sonarIssueKey,
        });
        if (match) return { pr: match.pr.number };
      }
      return null;
    },
  };
}
