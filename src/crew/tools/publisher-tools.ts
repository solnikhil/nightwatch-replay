/**
 * Real Publisher tools. In local mode nothing reaches GitHub: the candidate is written to the state directory.
 * In GitHub mode only PRs on allowed forks that carry this job's crew marker are edited.
 */
import path from 'node:path';
import {
  assertAllowedPublishTarget,
  listOpenGitHubPrs,
  promoteGitHubDraftPrIfReady,
  publishOrReconcileGitHubDraftPr,
  updateGitHubPrBody,
} from '../../github-publisher.js';
import { sha256String } from '../../isolation.js';
import { evaluateCandidateReadiness } from '../../receipt.js';
import { resolveSonarSettings, type SonarSettings } from '../../sonar-settings.js';
import { evaluateSonarPrCandidateGate } from '../../sonar-gate.js';
import { limitedSync, limitFrom } from '../limits.js';
import { SonarGateStore } from '../sonar-gates.js';
import { crewMarker, type PublisherTools } from '../roles/publisher.js';
import { crewNetworkRunner, publishBranch, publishesToGitHub, type CrewToolsConfig, type ToolState } from './shared.js';
import type { Verification } from './verifier-tools.js';

export interface PublisherDeps {
  readonly ghRunner?: (args: string[], cwd: string) => string;
  readonly gitRunner?: (args: string[], cwd: string) => string;
}

export function publisherTools(config: CrewToolsConfig, state: ToolState, deps: PublisherDeps = {}, settings: SonarSettings = resolveSonarSettings(config)): PublisherTools {
  if (!publishesToGitHub(config)) return localPublisher(state, path.basename(path.resolve(config.repoRoot)));
  const repo = config.githubPublishRepo!;
  assertAllowedPublishTarget(repo);
  const raw = deps.ghRunner ?? crewNetworkRunner('gh', config.deadlineMs);
  const gitRunner = deps.gitRunner ?? crewNetworkRunner('git', config.deadlineMs);
  const gh = (args: string[], cwd: string): string => limitedSync('github', () => raw(args, cwd));
  const cwd = state.mirrorDir;
  const gates = new SonarGateStore(state.stateDir);

  const view = (pr: number) =>
    JSON.parse(gh(['pr', 'view', String(pr), '--repo', repo, '--json', 'body,headRefOid,headRefName,isDraft'], cwd)) as {
      body: string;
      isDraft: boolean;
      headRefOid: string;
      headRefName: string;
    };

  /** The PR, only if the crew opened it for the branch it is on. */
  const ours = (pr: number) => {
    const found = view(pr);
    const jobId = found.headRefName.replace(/^nightwatch\//, '');
    if (publishBranch(jobId) !== found.headRefName || !found.body.includes(crewMarker(jobId))) {
      throw new Error(`PR #${pr} does not carry the crew marker; left untouched`);
    }
    return { ...found, jobId };
  };

  const verified = (jobId: string, commit: string): Verification => {
    const stored = state.read<Verification>('verified', jobId);
    if (!stored || stored.commit !== commit) throw new Error(`no verification of ${commit} for ${jobId}`);
    if (stored.publishBlocked) throw new Error(`publishing blocked: ${stored.publishBlocked}`);
    return stored;
  };

  const onBranch = (jobId: string) =>
    listOpenGitHubPrs({ repoFullName: repo, cwd, ghRunner: gh }).find((p) => p.headRefName === publishBranch(jobId));

  /** `drift` finds its subjects through the ledger's PR candidates. */
  const recordCandidate = (
    { jobId, job, commit, title, body }: Parameters<PublisherTools['publish']>[0],
    pr: { prNumber: number; prUrl: string; isDraft: boolean; reconciled: boolean; repoFullName: string },
  ): void => {
    state.ledger.stagePrCandidateIdempotent({
      idempotencyKey: sha256String(`${repo}|${jobId}|${commit}`),
      runId: jobId,
      findingId: job.finding.findingId,
      baseCommit: job.repoBase,
      headCommit: commit,
      branchName: publishBranch(jobId),
      prState: pr.isDraft ? 'draft' : 'ready',
      sonarStatus: 'not_checked',
      title,
      bodyMarkdown: body,
      publishMode: 'github_draft_pr',
      prNumber: pr.prNumber,
      prUrl: pr.prUrl,
      repoFullName: pr.repoFullName,
      reconciled: pr.reconciled,
    });
  };

  return {
    projectName: repo.split('/').at(-1),
    async findPr(jobId) {
      const found = onBranch(jobId);
      return found ? { pr: found.number, body: found.body, headCommit: found.headRefOid } : null;
    },

    async recordReused(input) {
      verified(input.jobId, input.commit);
      const open = onBranch(input.jobId);
      if (!open?.body.includes(crewMarker(input.jobId)) || open.headRefOid !== input.commit) {
        throw new Error(`no crew PR at ${input.commit} on ${publishBranch(input.jobId)}`);
      }
      recordCandidate(input, { prNumber: open.number, prUrl: open.url, isDraft: open.isDraft, reconciled: true, repoFullName: repo });
    },

    async publish(input) {
      const { jobId, job, commit, title, body } = input;
      verified(jobId, commit);
      const open = onBranch(jobId);
      if (open && !open.body.includes(crewMarker(jobId))) throw new Error(`PR #${open.number} is not the crew's`);
      const result = publishOrReconcileGitHubDraftPr({
        repoFullName: repo,
        baseBranch: config.githubBaseBranch ?? 'master',
        branchName: publishBranch(jobId),
        worktreeDir: cwd,
        baseCommit: job.repoBase,
        headCommit: commit,
        title,
        bodyMarkdown: body,
        ghRunner: gh,
        gitRunner,
      });
      recordCandidate(input, result);
      return { pr: result.prNumber };
    },

    async updateBody(pr, body, commit) {
      const found = ours(pr);
      if (commit !== undefined && found.headRefOid !== commit) throw new Error(`PR #${pr} no longer points at ${commit}`);
      if (found.body !== body) updateGitHubPrBody({ repoFullName: repo, prNumber: pr, bodyMarkdown: body, cwd, ghRunner: gh });
    },

    async markReady(pr, commit) {
      const found = ours(pr);
      if (found.headRefOid !== commit) throw new Error(`PR #${pr} no longer points at ${commit}`);
      const { replay } = verified(found.jobId, commit);
      const sonar = gates.latest(pr, commit)?.result;
      if (sonar?.expectedHeadCommit !== commit || sonar.pullRequestKey !== String(pr)) {
        throw new Error(`no SonarQube result for PR #${pr} at ${commit}`);
      }
      const readiness = evaluateCandidateReadiness({
        replay,
        sonar,
        baseCommit: replay.baseCommit,
        headCommit: found.headRefOid,
      });
      if (readiness.ready && found.isDraft === false) return; // A previous attempt already promoted it.
      const promoted = promoteGitHubDraftPrIfReady({ repoFullName: repo, prNumber: pr, readiness, cwd, ghRunner: gh });
      if (!promoted.promoted) throw new Error(`not ready: ${promoted.reason}`);
    },

    async gate(pr, commit, signal) {
      const result = await evaluateSonarPrCandidateGate({
        settings,
        pullRequestKey: String(pr),
        expectedHeadCommit: commit,
        fetchImpl: config.fetchImpl,
        signal,
      });
      // A pass for some other commit is not a pass, including in the persisted history.
      const bound = result.commitBound && result.analyzedCommitSha === commit;
      const gate = result.status === 'passed' && !bound
        ? { ...result, status: 'unavailable' as const, recommendedPrState: 'draft' as const }
        : result;
      const { sequence } = gates.append(pr, commit, gate);
      const limit = gate.status === 'not_checked' ? limitFrom('sonarqube', gate.reason) : undefined;
      if (limit) throw limit;
      return { ...gate, evaluationSequence: sequence };
    },
  };
}

/** No gh, no push, no GitHub API: nothing here can write outside the state directory. */
function localPublisher(state: ToolState, projectName: string): PublisherTools {
  const refuse = async (): Promise<never> => {
    throw new Error('local publish mode writes nothing to GitHub');
  };
  return {
    localOnly: true,
    projectName,
    findPr: async () => null,
    recordReused: refuse,
    async publish({ jobId, commit, title, body }) {
      state.write('local-candidate', path.basename(jobId), { commit, title, body });
      return { pr: 0 };
    },
    updateBody: refuse,
    markReady: refuse,
    gate: refuse,
  };
}
