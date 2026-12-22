import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CrewBudget } from '../src/crew/budget.js';
import { CrewJournal } from '../src/crew/journal.js';
import { CrewMailbox } from '../src/crew/mailbox.js';
import { validateMessage } from '../src/crew/messages.js';
import { activateRechecks, crewMarker, handle, poll, WaitStore, type PublisherTools } from '../src/crew/roles/publisher.js';
import { record, recorded, type JobRecord, type Outgoing, type VerifiedMessage } from '../src/crew/roles/role.js';
import { SonarGateStore } from '../src/crew/sonar-gates.js';
import { publisherTools } from '../src/crew/tools/publisher-tools.js';
import { ToolState, type CrewToolsConfig } from '../src/crew/tools/shared.js';

const commit = 'c'.repeat(40);
const older = 'd'.repeat(40);
const jobId = 'job-1';
const pr = 19;
const signal = new AbortController().signal;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function temp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-sonar-recheck-'));
  dirs.push(dir);
  return dir;
}

const job: JobRecord = {
  finding: { lane: 'repair', findingId: 'f1', ruleId: 'r1', file: 'src/a.ts', symbol: 'a', title: 'Fix a',
    evidenceKind: 'behavioral_replay', provenance: 'sonarqube' },
  repoBase: 'b'.repeat(40),
};
const message: VerifiedMessage = {
  kind: 'verified', jobId, commit, attempt: 1, evidence: { publicTestFiles: ['src/a.test.ts'] },
  publicTests: { outcome: 'pass' }, additiveTests: { outcome: 'not_run', reason: 'none added' },
};

describe('persisted Sonar evaluations', () => {
  it('keeps the full history and promotes only from the latest evaluation of the exact PR and head', async () => {
    const stateDir = temp();
    const state = new ToolState(stateDir);
    const cfg: CrewToolsConfig = {
      stateDir, repoRoot: stateDir, publishMode: 'github', githubPublishRepo: 'solnikhil/umami',
      repairDriver: 'deterministic_test_patch', tirionProviderProfile: 'test', tirionModel: 'test',
      maxModelRequests: 1, attemptTimeoutSec: 1, lanes: [],
      sonarHostUrl: 'https://example.invalid', sonarProjectKey: 'project', sonarToken: 'test-token',
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/project_status')) {
          if (gate === 'limited') return new Response(null, { status: 429, headers: { 'Retry-After': '0' } });
          return Response.json({ projectStatus: { status: gate }, revision: analyzed });
        }
        return Response.json({});
      },
    };
    let gate = 'NONE';
    let analyzed: string | undefined;
    let head = commit;
    let isDraft = true;
    const promoted: string[] = [];
    const ghRunner = (args: string[]) => {
      if (args[1] === 'view') return JSON.stringify({ body: crewMarker(jobId), headRefName: `nightwatch/${jobId}`, headRefOid: head, isDraft });
      if (args[1] !== 'ready') throw new Error(`unexpected gh invocation: ${args[1]}`);
      promoted.push(args[2]!);
      isDraft = false;
      return '';
    };
    state.write('verified', jobId, { commit, replay: {
      baseCommit: job.repoBase, headCommit: commit, differentialVerdict: 'fixed', protectedTestsAudit: { passed: true },
    } });
    const tools = publisherTools(cfg, state, { ghRunner });
    const reopened = () => publisherTools(cfg, new ToolState(stateDir), { ghRunner });
    const history = new SonarGateStore(stateDir);
    expect(history.history(pr, commit)).toEqual([]);
    expect(await tools.gate(pr, commit, signal)).toMatchObject({ status: 'unavailable' });
    const first = history.latest(pr, commit);
    gate = 'OK';
    analyzed = older;
    expect(await tools.gate(pr, older, signal)).toMatchObject({ status: 'passed' });
    expect(await tools.gate(pr + 1, older, signal)).toMatchObject({ status: 'passed' });
    expect(await tools.gate(pr, commit, signal)).toMatchObject({ status: 'unavailable', analyzedCommitSha: older });
    await expect(reopened().markReady(pr + 1, commit)).rejects.toThrow('no SonarQube result');
    await expect(reopened().markReady(pr, commit)).rejects.toThrow('not ready');
    expect(promoted).toEqual([]);

    analyzed = commit;
    expect(await tools.gate(pr, commit, signal)).toMatchObject({ status: 'passed', evaluationSequence: 3 });
    head = older;
    await expect(reopened().markReady(pr, commit)).rejects.toThrow('no longer points at');
    head = commit;
    await reopened().markReady(pr, commit);
    await reopened().markReady(pr, commit);
    expect(promoted).toEqual([String(pr)]);

    gate = 'ERROR';
    expect(await tools.gate(pr, commit, signal)).toMatchObject({ status: 'failed' });
    await expect(reopened().markReady(pr, commit)).rejects.toThrow('not ready');
    const all = new SonarGateStore(stateDir).history(pr, commit);
    expect(all.map((r) => [r.sequence, r.result.status])).toEqual([[1, 'unavailable'], [2, 'unavailable'], [3, 'passed'], [4, 'failed']]);
    expect(all[0]).toEqual(first);
    expect(history.history(pr, older)).toHaveLength(1);
    expect(history.history(pr + 1, older)).toHaveLength(1);

    gate = 'limited';
    await expect(tools.gate(pr, commit, signal)).rejects.toMatchObject({ name: 'ServiceLimitError', service: 'sonarqube' });
    expect(history.latest(pr, commit)).toMatchObject({ sequence: 5, result: { status: 'not_checked' } });
    expect(fs.readFileSync(path.join(stateDir, 'sonar-gates', String(pr), Buffer.from(commit).toString('hex'), '1.json'), 'utf8'))
      .not.toContain('test-token');
  });
});

async function context(dir: string, tools: PublisherTools, at: number) {
  const journal = CrewJournal.open(path.join(dir, 'journal.json'));
  const mailbox = await CrewMailbox.open(path.join(dir, 'mailbox.json'), 'r1');
  const now = () => at;
  return {
    journal, mailbox, now, tools, signal,
    budget: new CrewBudget(path.join(dir, 'budget.jsonl'), { nightCapUsd: 1, perJobCapUsd: 1, startedAtMs: 0, durationMs: 1000, now }),
    waits: new WaitStore(path.join(dir, 'sonar-waits.json')),
    rechecks: new WaitStore(path.join(dir, 'sonar-rechecks.json')),
    policy: { maxPolls: 1, limitMs: 100, intervalMs: 20 },
    async send(out: readonly Outgoing[]) {
      for (const next of out) await mailbox.send('publisher', next.to, next.message);
    },
  };
}

describe('Publisher rechecks', () => {
  it('replays killed handoffs and promotions without losing or overwriting an outcome', async () => {
    const dir = temp();
    const gate = vi.fn<PublisherTools['gate']>()
      .mockResolvedValueOnce({ status: 'unavailable', qualityGateStatus: 'NONE' })
      .mockResolvedValueOnce({ status: 'unavailable', qualityGateStatus: 'OK', analyzedCommitSha: older })
      .mockResolvedValueOnce({ status: 'passed', commitBound: true, analyzedCommitSha: commit });
    const updateBody = vi.fn<PublisherTools['updateBody']>().mockResolvedValue(undefined);
    const markReady = vi.fn<PublisherTools['markReady']>()
      .mockRejectedValueOnce(new Error('interrupted after promotion'))
      .mockResolvedValue(undefined);
    const publish = vi.fn<PublisherTools['publish']>().mockResolvedValue({ pr });
    const tools = { findPr: async () => null, recordReused: async () => {}, publish, updateBody, markReady, gate };
    const first = await context(dir, tools, 10);
    await record(first, jobId, 'job', job);
    await handle(message, first);
    const initial = first.waits.due(10)!;
    await expect(poll(initial, { ...first, async send(out) {
      await first.send(out);
      throw new Error('interrupted after mailbox send');
    } })).rejects.toThrow('interrupted after mailbox send');
    expect(first.waits.due(10)).toEqual(initial);
    expect(first.rechecks.all()).toEqual({});
    expect(updateBody).toHaveBeenCalledTimes(1);

    const resumed = await context(dir, tools, 20);
    await poll(resumed.waits.due(20)!, resumed);
    expect(updateBody).toHaveBeenCalledTimes(1);
    expect(gate).toHaveBeenCalledTimes(1);
    expect(resumed.waits.due(20)).toBeUndefined();
    const [second] = activateRechecks(resumed.waits, resumed.rechecks, 30);
    expect(second?.waitId).not.toBe(initial.waitId);
    await poll(second!, { ...resumed, now: () => 30 });
    const [third] = activateRechecks(resumed.waits, resumed.rechecks, 40);
    expect(third?.waitId).not.toBe(second?.waitId);
    await expect(poll(third!, { ...resumed, now: () => 40, allowPromoteReady: true }))
      .rejects.toThrow('interrupted after promotion');
    const restarted = await context(dir, tools, 50);
    await poll(restarted.waits.due(50)!, { ...restarted, allowPromoteReady: true });
    expect(gate).toHaveBeenCalledTimes(3);
    expect(markReady).toHaveBeenCalledTimes(2);
    expect(restarted.waits.all()).toEqual({});
    expect(restarted.rechecks.all()).toEqual({});
    await handle(message, restarted);
    expect(publish).toHaveBeenCalledTimes(1);

    const deliveries = (await restarted.mailbox.deliveries()).map((d) => validateMessage(d.message.content));
    expect(deliveries).toHaveLength(3);
    expect(deliveries).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'pr_blocked', reason: 'sonar_never_analysed', outcomeId: initial.waitId }),
      expect.objectContaining({ kind: 'pr_blocked', reason: 'sonar_still_pending_after_limit', outcomeId: second?.waitId }),
      expect.objectContaining({ kind: 'pr_ready', outcomeId: third?.waitId }),
    ]));
    for (const [wait, sonar] of [[initial, 'never_analysed'], [second, 'pending'], [third, 'passed']] as const) {
      await expect(recorded(restarted, jobId, `outcome:${wait?.waitId}`)).resolves.toMatchObject({ pr, commit, sonar });
    }
  });

  it('does not replace an active wait or reset a recheck after interruption during the scheduled transfer', () => {
    const dir = temp();
    const waits = new WaitStore(path.join(dir, 'sonar-waits.json'));
    const queued = new WaitStore(path.join(dir, 'sonar-rechecks.json'));
    const previous = { pr, message, waitId: 'initial', polls: 1, firstPollAt: 5, nextPollAt: 10 };
    const next = { ...previous, waitId: 'recheck' };
    waits.set(jobId, previous);
    queued.set(jobId, next);
    expect(activateRechecks(waits, queued, 20)).toEqual([]);
    expect(waits.all()[jobId]).toEqual(previous);
    expect(queued.all()[jobId]).toEqual(next);
    waits.set(jobId, undefined);

    vi.spyOn(queued, 'set').mockImplementationOnce(() => { throw new Error('interrupted before clearing queue'); });
    expect(() => activateRechecks(waits, queued, 30)).toThrow('interrupted before clearing queue');
    const reopened = new WaitStore(queued.file);
    expect(activateRechecks(waits, reopened, 60)).toEqual([]);
    expect(reopened.all()).toEqual({});
    expect(waits.all()[jobId]).toEqual({ ...next, polls: 0, firstPollAt: 30, nextPollAt: 30 });
  });
});
