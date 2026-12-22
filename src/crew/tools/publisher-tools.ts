/**
 * Real Publisher tools. In local mode nothing reaches GitHub: the candidate is written to the state directory.
 * In GitHub mode only PRs on allowed forks that carry this job's crew marker are edited.
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { resolveExecutable } from '../../executable-resolver.js';
import {
  assertAllowedPublishTarget,
  listOpenGitHubPrs,
  promoteGitHubDraftPrIfReady,
  publishOrReconcileGitHubDraftPr,
  updateGitHubPrBody,
} from '../../github-publisher.js';
import { evaluateCandidateReadiness } from '../../receipt.js';
import { evaluateSonarPrCandidateGate } from '../../sonar-gate.js';
import type { SonarGateResult } from '../../types.js';
import { limitedSync, limitFrom } from '../limits.js';
import { crewMarker, type PublisherTools } from '../roles/publisher.js';
import { publishBranch, publishesToGitHub, type CrewToolsConfig, type ToolState } from './shared.js';
import type { Verification } from './verifier-tools.js';

export interface PublisherDeps {
  readonly ghRunner?: (args: string[], cwd: string) => string;
  readonly gitRunner?: (args: string[], cwd: string) => string;
}

export function publisherTools(config: CrewToolsConfig, state: ToolState, deps: PublisherDeps = {}): PublisherTools {
  if (!publishesToGitHub(config)) return localPublisher(state);
  const repo = config.githubPublishRepo!;
  assertAllowedPublishTarget(repo);
  const raw =
    deps.ghRunner ??
    ((args: string[], cwd: string) =>
      execFileSync(resolveExecutable('gh'), args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 }));
  const gh = (args: string[], cwd: string): string => limitedSync('github', () => raw(args, cwd));
  const cwd = state.mirrorDir;
  const gates = new Map<string, SonarGateResult>();

  const view = (pr: number) =>
    JSON.parse(gh(['pr', 'view', String(pr), '--repo', repo, '--json', 'body,headRefOid,headRefName'], cwd)) as {
      body: string;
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

  return {
    async findPr(jobId) {
      const found = onBranch(jobId);
      return found ? { pr: found.number, body: found.body, headCommit: found.headRefOid } : null;
    },

    async publish({ jobId, job, commit, title, body }) {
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
        gitRunner: deps.gitRunner,
      });
      return { pr: result.prNumber };
    },

    async updateBody(pr, body) {
      ours(pr);
      updateGitHubPrBody({ repoFullName: repo, prNumber: pr, bodyMarkdown: body, cwd, ghRunner: gh });
    },

    async markReady(pr, commit) {
      const found = ours(pr);
      const { replay } = verified(found.jobId, commit);
      const sonar = gates.get(`${pr}:${commit}`);
      if (!sonar) throw new Error(`no SonarQube result for PR #${pr} at ${commit}`);
      const readiness = evaluateCandidateReadiness({
        replay,
        sonar,
        baseCommit: replay.baseCommit,
        headCommit: found.headRefOid,
      });
      const promoted = promoteGitHubDraftPrIfReady({ repoFullName: repo, prNumber: pr, readiness, cwd, ghRunner: gh });
      if (!promoted.promoted) throw new Error(`not ready: ${promoted.reason}`);
    },

    async gate(pr, commit, signal) {
      const result = await evaluateSonarPrCandidateGate({
        hostUrl: config.sonarHostUrl,
        projectKey: config.sonarProjectKey,
        token: config.sonarToken,
        pullRequestKey: String(pr),
        expectedHeadCommit: commit,
        fetchImpl: config.fetchImpl,
        signal,
      });
      const limit = result.status === 'unavailable' ? limitFrom('sonarqube', result.reason ?? '') : undefined;
      if (limit) throw limit;
      gates.set(`${pr}:${commit}`, result);
      // A pass for some other commit is not a pass.
      const bound = result.commitBound && result.analyzedCommitSha === commit;
      return result.status === 'passed' && !bound ? { ...result, status: 'unavailable' } : result;
    },
  };
}

/** No gh, no push, no GitHub API: nothing here can write outside the state directory. */
function localPublisher(state: ToolState): PublisherTools {
  const refuse = async (): Promise<never> => {
    throw new Error('local publish mode writes nothing to GitHub');
  };
  return {
    localOnly: true,
    findPr: async () => null,
    async publish({ jobId, commit, title, body }) {
      state.write('local-candidate', path.basename(jobId), { commit, title, body });
      return { pr: 0 };
    },
    updateBody: refuse,
    markReady: refuse,
    gate: refuse,
  };
}
