/** The part of the Morning Report a person reads first. Everything here restates recorded fields; nothing is inferred. */
import type { AttentionItem, MorningAttention } from './morning-attention.js';
import type { MorningDriftEntry, MorningDriftSection, MorningTimeAccounting, MorningWatchFlaky } from './morning-drift.js';
import type { MorningCandidateCard, MorningReportData, ShiftSummary } from './morning-report.js';

type Text = (value: unknown) => string;
type GateState = 'ok' | 'bad' | 'gap' | 'wait';

interface Gate {
  readonly name: string;
  readonly state: GateState;
  readonly value: string;
  readonly why?: string;
}

const clock = (iso: string): string => iso.slice(11, 16);
const short = (sha: string | null | undefined): string => (sha ? sha.slice(0, 10) : 'not recorded');

function span(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return ms > 0 ? 'under 1m' : '0m';
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`;
}

function checkGate(card: MorningCandidateCard): Gate {
  const { baseEvidencePassed: base, headEvidencePassed: head } = card.replay;
  if (card.evidenceKind === 'rerun_statistics') {
    const rs = card.rerunStatistics;
    if (!rs) return { name: 'Reruns', state: 'gap', value: 'Not recorded' };
    const clean = rs.candidateRuns > 0 && rs.candidateFailures === 0;
    return {
      name: 'Reruns',
      state: rs.candidateRuns === 0 ? 'gap' : clean ? 'ok' : 'bad',
      value: `${rs.baseFailures}/${rs.baseRuns} → ${rs.candidateFailures}/${rs.candidateRuns} failed`,
    };
  }
  const behavioral = card.evidenceKind === 'behavioral_replay';
  const name = behavioral ? 'Bug replay' : 'Code check';
  if (base === null || head === null || base === undefined || head === undefined) return { name, state: 'gap', value: 'Not recorded' };
  const before = behavioral ? (base ? 'Not reproduced' : 'Reproduced') : base ? 'Not flagged' : 'Flagged';
  const after = behavioral ? (head ? 'passes' : 'still fails') : head ? 'clear' : 'still flagged';
  return { name, state: !base && head ? 'ok' : 'bad', value: `${before} → ${after}` };
}

function sonarGate(card: MorningCandidateCard): Gate {
  const { status, commitBound, newIssuesCount } = card.sonarGate;
  const name = 'SonarQube';
  if (!status || status === 'unavailable') return { name, state: 'gap', value: 'No result' };
  if (!commitBound) return { name, state: 'gap', value: 'Not for this commit' };
  if (status !== 'passed') return { name, state: 'bad', value: String(status).replaceAll('_', ' ') };
  return { name, state: 'ok', value: newIssuesCount === null ? 'Passed' : `Passed, ${newIssuesCount} new issues` };
}

function testsGate(card: MorningCandidateCard): Gate {
  const { outcome, passed } = card.publicTests;
  const name = 'Public tests';
  if (outcome === 'not_run') {
    const why = card.publicTests.summaryExcerpt?.replace(/^Not run:\s*/i, '');
    return { name, state: 'gap', value: 'Not run', ...(why ? { why } : {}) };
  }
  if (outcome === 'unknown') return { name, state: 'gap', value: 'Unknown' };
  if (passed === true) return { name, state: 'ok', value: 'Passed' };
  return passed === false ? { name, state: 'bad', value: 'Failed' } : { name, state: 'gap', value: 'Not recorded' };
}

function humanGate(card: MorningCandidateCard, stopped: boolean): Gate {
  const name = 'You';
  const action = card.latestDecision?.action;
  if (action === 'rejected') return { name, state: 'bad', value: 'Rejected' };
  if (stopped) return { name, state: 'bad', value: 'Do not approve' };
  if (action === 'approved') return { name, state: 'ok', value: 'Approved' };
  return { name, state: 'wait', value: card.approvalEligibility.canApprove ? 'Ready for you' : 'Cannot approve yet' };
}

/** What every repair has in common. The column header says it once, and the rows keep it for screen readers. */
export function sharedGates(cards: readonly MorningCandidateCard[]): (Gate | undefined)[] {
  return [checkGate, sonarGate, testsGate].map((gate) => {
    const [first, ...rest] = cards.map(gate);
    return first && rest.length > 0 && rest.every((g) => g.name === first.name && g.state === first.state && g.value === first.value && g.why === first.why) ? first : undefined;
  });
}

/** Four gates, left to right. A gate without evidence is a wall, never a tick or a cross. */
export function renderGates(card: MorningCandidateCard, stopped: boolean, shared: readonly (Gate | undefined)[], text: Text): string {
  const gates = [checkGate(card), sonarGate(card), testsGate(card), humanGate(card, stopped)];
  return `<ol class="gates">${gates
    .map((g, i) => `<li class="gate gate-${g.state}${shared[i] ? ' gate-said' : ''}"><span class="gate-name">${text(g.name)}</span><span class="gate-value">${text(g.value)}</span>${g.why ? `<small>${text(g.why)}</small>` : ''}</li>`)
    .join('')}</ol>`;
}

const jump = (item: AttentionItem, label: string, text: Text): string =>
  item.anchor ? `<a href="#${text(item.anchor)}">${text(label)}</a>` : '';

export function renderVerdict(attention: MorningAttention | undefined, text: Text): string {
  if (!attention) return '<div class="verdict"><h1>Morning Report</h1></div>';
  const lede = attention.items.find((item) => item.anchor === 'queue');
  const stops = attention.items.filter((item) => item.tone === 'stop');
  return `<div class="verdict"><div>
      <h1>${text(attention.headline.replace(/^Good morning\. /, ''))}</h1>
      ${lede ? `<p>${text(lede.detail)}</p>` : ''}
      ${attention.facts ? `<p class="facts">${text(attention.facts)}</p>` : ''}
    </div>${stops
      .map((item) => `<aside class="stop"><h2>${text(item.title)}</h2><p>${text(item.detail)}</p>${jump(item, 'See its evidence', text)}</aside>`)
      .join('')}</div>`;
}

/** Links only. Each section below states its own facts once. */
export function renderAlso(attention: MorningAttention | undefined, text: Text): string {
  const items = (attention?.items ?? []).filter((item) => item.tone !== 'stop' && item.anchor !== 'queue');
  if (items.length === 0) return '';
  return `<nav class="also" aria-labelledby="also-h"><h2 id="also-h">Also needs you</h2><ul>${items
    .map((item) => `<li>${jump(item, item.title, text) || text(item.title)}</li>`)
    .join('')}</ul></nav>`;
}

function renderClock(summary: ShiftSummary, text: Text): string {
  const { startedAt, endedAt, durationMs } = summary.shiftWindow;
  if (!startedAt || !endedAt || !durationMs) return '';
  const start = Date.parse(startedAt);
  const at = (ms: number): number => Math.min(100, Math.max(0, ((ms - start) / durationMs) * 100));
  const hour = 3_600_000;
  const step = Math.max(1, Math.ceil(durationMs / hour / 7)) * hour;
  const ticks: string[] = [];
  for (let t = Math.ceil(start / step) * step; t <= start + durationMs; t += step) {
    ticks.push(`<span class="tick" style="left:${at(t).toFixed(2)}%">${text(clock(new Date(t).toISOString()))}</span>`);
  }
  const { startedAt: from, endedAt: to } = summary.repairWindow ?? {};
  const left = from ? at(Date.parse(from)) : 0;
  const block = from && to ? `<span class="clock-repair" style="left:${left.toFixed(2)}%;width:${Math.max(0.5, at(Date.parse(to)) - left).toFixed(2)}%"></span>` : '';
  const restarts = summary.recoveries.events
    .flatMap((ev) => (ev.kind === 'controller_restart' && ev.timestamp ? [ev.timestamp] : []))
    .sort((a, b) => a.localeCompare(b));
  const pins = restarts.map((iso) => `<span class="clock-pin" style="left:${at(Date.parse(iso)).toFixed(2)}%"></span>`).join('');
  const key = [
    from && to ? `<li><i class="key-repair"></i>Repairs, ${text(clock(from))} to ${text(clock(to))}</li>` : '',
    restarts.length > 0 ? `<li><i class="key-pin"></i>Process killed and restarted, ${restarts.map((iso) => text(clock(iso))).join(' and ')}</li>` : '',
  ].join('');
  return `<div class="clock" aria-hidden="true">${block}${pins}${ticks.join('')}</div>
    <ul class="key">${key}<li>Times are UTC</li></ul>`;
}

/** Two pictures on purpose: recorded clock times, then time totals. The totals never claim an order. */
export function renderNight(summary: ShiftSummary, time: MorningTimeAccounting | undefined, text: Text): string {
  if (!summary.isShift || !time) return '';
  const parts = [
    { label: 'Rerunning flaky tests', ms: time.flakyMs },
    { label: 'Finding and repairing', ms: time.repairMs },
    { label: 'Checking older PRs', ms: time.driftMs },
    { label: 'Restarts and overhead', ms: time.overheadMs ?? 0 },
    { label: 'Idle', ms: time.idleMs },
  ]
    .filter((p) => p.ms > 0)
    .sort((a, b) => b.ms - a.ms);
  const total = parts.reduce((sum, p) => sum + p.ms, 0);
  const top = parts[0];
  if (!top) return '';
  return `
  <section class="night" aria-labelledby="night-h">
    <h2 id="night-h">${text(span(top.ms))} of ${text(span(time.elapsedMs ?? total))} went on ${text(top.label.toLowerCase())}</h2>
    <dl class="bars">${parts
      .map((p) => `<div><dt>${text(p.label)}</dt><dd><span class="bar" style="width:${((p.ms / top.ms) * 100).toFixed(1)}%" aria-hidden="true"></span><b>${text(span(p.ms))}</b></dd></div>`)
      .join('')}</dl>
    ${renderClock(summary, text)}
  </section>`;
}

/** Failing suites get the picture. Suites that never failed get one sentence. */
export function renderFlakyTable(flaky: MorningWatchFlaky | undefined, text: Text): string {
  const counts = flaky?.counts ?? [];
  if (counts.length === 0) return '';
  const zones = [...new Set(counts.map((c) => c.tz))];
  const rows = new Map<string, (typeof counts)[number][]>();
  for (const c of counts) {
    const key = `${c.suite}@${c.commit}`;
    rows.set(key, [...(rows.get(key) ?? []), c]);
  }
  const all = [...rows.values()];
  const failures = (row: readonly (typeof counts)[number][]): number => row.reduce((n, c) => n + c.failures, 0);
  const failing = all.filter((row) => failures(row) > 0).sort((a, b) => failures(b) - failures(a));
  const clean = all.filter((row) => failures(row) === 0 && row.every((c) => c.runs > 0));
  const cell = (row: readonly (typeof counts)[number][], tz: string): string => {
    const c = row.find((r) => r.tz === tz);
    if (!c || c.runs === 0) return `<td data-l="${text(tz)}">not run</td>`;
    return `<td data-l="${text(tz)}"><span class="rate" aria-hidden="true"><span style="width:${((c.failures / c.runs) * 100).toFixed(1)}%"></span></span>${c.failures} of ${c.runs} failed</td>`;
  };
  const table =
    failing.length === 0
      ? ''
      : `<table class="heat stack"><thead><tr><th scope="col">Test file</th>${zones.map((z) => `<th scope="col">${text(z)}</th>`).join('')}</tr></thead><tbody>${failing
          .map((row) => `<tr><th scope="row"><code>${text(row[0]!.suite)}</code></th>${zones.map((tz) => cell(row, tz)).join('')}</tr>`)
          .join('')}</tbody></table>`;
  const runs = clean.flatMap((row) => row.map((c) => c.runs));
  const [least, most] = [Math.min(...runs), Math.max(...runs)];
  const passed =
    clean.length === 0
      ? ''
      : `<p class="note">Never failed, in ${least === most ? least : `${least} to ${most}`} runs per timezone: ${clean.map((row) => `<code>${text(row[0]!.suite)}</code>`).join(', ')}.</p>`;
  return table + passed;
}

function driftTable(entries: readonly MorningDriftEntry[], text: Text): string {
  return `<table class="stack drift"><thead><tr><th scope="col">PR</th><th scope="col">Result</th><th scope="col">Conflicting file</th><th scope="col">Upstream commit</th></tr></thead><tbody>${entries
    .map(
      (e) => `<tr><th scope="row">${text(e.prId.replace(/^.*#/, '#'))}</th><td data-l="Result">${text(e.reason || e.outcome.replaceAll('_', ' '))}<small>${text(e.description)}</small></td><td data-l="File">${e.conflictFiles.map((f) => `<code>${text(f)}</code>`).join(' ') || 'none recorded'}</td><td data-l="Upstream"><code>${text(short(e.causedByUpstreamCommit))}</code></td></tr>`,
    )
    .join('')}</tbody></table>`;
}

export function renderEarlierPrs(drift: MorningDriftSection | undefined, text: Text): string {
  if (!drift) return '';
  const { needsHuman, stillValid } = drift;
  return `
  <section id="earlier-prs" aria-labelledby="earlier-h">
    <h2 id="earlier-h">${needsHuman.length > 0 ? `${new Set(needsHuman.map((e) => e.prId)).size} earlier PRs need a look after upstream changes` : 'Earlier PRs still fit upstream'}</h2>
    <p class="note">${text(drift.note)} Upstream commits checked: ${drift.backlogSteps} from before the shift, ${drift.arrivedSteps} that arrived during it.</p>
    ${needsHuman.length > 0 ? driftTable(needsHuman, text) : ''}
    ${stillValid.length > 0 ? `<details class="disclosure"><summary>Still valid (${stillValid.length})</summary>${driftTable(stillValid, text)}</details>` : ''}
    <p class="note">${text(drift.unchanged.line)}</p>
  </section>`;
}

export function sharedRule(cards: readonly MorningCandidateCard[]): string | undefined {
  const rule = cards[0]?.finding.ruleId;
  return rule && cards.length > 1 && cards.every((c) => c.finding.ruleId === rule && c.finding.file) ? rule : undefined;
}

/** Filters only appear when they would change what is on screen. The evidence line always states the zeros. */
export function renderQueueHead(data: MorningReportData, text: Text): string {
  const { counts } = data.shiftSummary;
  const total = data.decisionQueue.length;
  if (total === 0) return '';
  const filters = [
    { attr: 'data-filter="action_needed"', label: 'Ready to approve', n: counts.readyForApproval },
    { attr: 'data-filter="review_or_blocked"', label: 'Blocked', n: counts.needsReviewOrBlocked },
    { attr: 'data-filter="decided"', label: 'Decided', n: counts.humanApproved + counts.humanRejected },
    { attr: 'data-filter-kind="behavioral_replay"', label: 'Bug replayed', n: counts.behavioralReplayCandidates },
    { attr: 'data-filter-kind="static_recheck"', label: 'Code check only', n: counts.staticRecheckCandidates },
    { attr: 'data-filter-kind="rerun_statistics"', label: 'Rerun statistics', n: counts.rerunStatisticsCandidates },
  ].filter((f) => f.n > 0 && f.n < total);
  const bar =
    filters.length === 0
      ? ''
      : `<div class="filter-bar" role="group" aria-label="Filter repairs"><button type="button" class="filter-btn is-active js-filter-btn" aria-pressed="true" data-filter="all">All (${total})</button>${filters
          .map((f) => `<button type="button" class="filter-btn js-filter-btn" aria-pressed="false" ${f.attr}>${text(f.label)} (${f.n})</button>`)
          .join('')}</div>`;
  const shared = sharedGates(data.decisionQueue);
  const rule = sharedRule(data.decisionQueue);
  const reads = counts.staticRecheckCandidates > 0 ? ' A code check reads the source. It does not show how the code behaves when it runs.' : '';
  return `
    <p class="evidence-line">Evidence: ${counts.behavioralReplayCandidates} proved by replaying the bug, ${counts.staticRecheckCandidates} by code check only, ${counts.rerunStatisticsCandidates} by rerun statistics.${reads}${rule ? ` All ${total} fix the same rule, <code>${text(rule)}</code>.` : ''}</p>
    ${bar}
    <div class="board-head" aria-hidden="true">${['Evidence', 'SonarQube', 'Public tests', 'You']
      .map((name, i) => {
        const same = shared[i];
        return `<span class="head-${same?.state ?? 'mixed'}">${text(same?.name ?? name)}${same ? `<b>${text(same.value)}</b>${same.why ? `<small>${text(same.why)}</small>` : ''}` : ''}</span>`;
      })
      .join('')}</div>`;
}
