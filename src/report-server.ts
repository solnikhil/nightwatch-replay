import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { NightwatchLedgerStore } from './ledger-store.js';
import {
  approveMorningCandidate,
  buildMorningReport,
  rejectMorningCandidate,
  sanitizeMorningReportForExport,
  type ApproveCandidateParams,
} from './morning-report.js';
import { renderMorningReportHtml } from './morning-report-html.js';
import { OmegaCheckpointEngine } from './omega-checkpoints.js';
import { verifyCommitBoundReceipt } from './receipt.js';
import {
  renderNineAmHtmlReport,
  writeNineAmReportArtifacts,
  type NineAmReportData,
} from './report-html.js';
import { runDifferentialReplay } from './verifier.js';
import { ProcessTreeRegistry } from './win-process-tree.js';
import { ensureLocalMirror } from './worktree-manager.js';

export interface ReplayExecutionResponse {
  readonly replay: Awaited<ReturnType<typeof runDifferentialReplay>>;
  readonly receiptVerification: ReturnType<typeof verifyCommitBoundReceipt>;
}

const SAFE_ID_PATTERN = /^[A-Za-z0-9_-]{1,160}$/;
const MAX_JSON_BODY_BYTES = 32 * 1024;

function assertSafeIdentifier(value: string, label: string): string {
  if (!SAFE_ID_PATTERN.test(value)) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

/**
 * Re-executes a verified differential replay for a stored run ID, verifies receipt integrity,
 * records the new replay in SQLite WAL `replay_history`, and refreshes the 9AM HTML report.
 */
export async function replayStoredRun(
  stateDir: string,
  runId: string,
  processRegistry = new ProcessTreeRegistry(),
): Promise<ReplayExecutionResponse> {
  assertSafeIdentifier(runId, 'runId');
  const resolvedState = path.resolve(stateDir);
  const ledger = new NightwatchLedgerStore(path.join(resolvedState, 'nightwatch-ledger.sqlite'));
  const omega = await OmegaCheckpointEngine.open(resolvedState);

  try {
    const receipt = ledger.getReceiptByRun(runId);
    if (!receipt) {
      throw new Error(`No commit-bound receipt found for runId "${runId}" in ${resolvedState}`);
    }

    const evidence = ledger.getEvidenceBundleByRun(runId);
    if (!evidence) {
      throw new Error(`No frozen evidence bundle found for runId "${runId}"`);
    }

    const reportJsonPath = path.join(resolvedState, 'reports', runId, 'report.json');
    if (!fs.existsSync(reportJsonPath)) {
      throw new Error(`Report metadata not found at ${reportJsonPath}`);
    }
    const existingReport = JSON.parse(fs.readFileSync(reportJsonPath, 'utf8')) as NineAmReportData;

    const mirrorDir = ensureLocalMirror(receipt.repoRoot, resolvedState);
    const receiptVerification = verifyCommitBoundReceipt(receipt, mirrorDir);
    if (!receiptVerification.valid) throw new Error('Receipt failed validation. Replay refused.');

    const publicTestFiles = Array.from(
      new Set([
        ...(existingReport.analysis.selectedFinding.targetTestFile
          ? [existingReport.analysis.selectedFinding.targetTestFile]
          : []),
        ...existingReport.analysis.publicTestCoverage.map((c) => c.testFile),
      ]),
    );

    const replay = await runDifferentialReplay({
      runId,
      mirrorDir,
      repoRoot: receipt.repoRoot,
      stateDir: resolvedState,
      baseCommit: receipt.baseCommit,
      headCommit: receipt.headCommit,
      evidence,
      protectedTestsAudit: existingReport.replay.protectedTestsAudit,
      publicTestFiles,
      processRegistry,
    });

    ledger.recordReplay(replay);

    const omegaRec = await omega.findByNightwatchRunId(runId);
    const updatedReport: NineAmReportData = {
      ...existingReport,
      generatedAt: new Date().toISOString(),
      replay,
      replayHistory: ledger.listReplays(runId),
      omegaCheckpoints: omegaRec?.checkpoints ?? existingReport.omegaCheckpoints,
    };
    writeNineAmReportArtifacts(resolvedState, updatedReport);

    return { replay, receiptVerification };
  } finally {
    ledger.close();
    omega.close();
  }
}

export interface ReportServerOptions {
  readonly stateDir: string;
  readonly extraStateDirs?: readonly string[];
  readonly scoutRankingPath?: string;
  readonly shiftBudgetCapUsd?: number;
  readonly port?: number;
  readonly host?: string;
  readonly allowedRepos?: ReadonlySet<string>;
  readonly prHeadFetcher?: ApproveCandidateParams['prHeadFetcher'];
  readonly promotePr?: ApproveCandidateParams['promotePr'];
}

export interface ReportServerHandle {
  readonly port: number;
  readonly baseUrl: string;
  readonly csrfToken: string;
  readonly server: http.Server;
  close(): Promise<void>;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function isSameOriginAllowed(
  req: http.IncomingMessage,
  authority: string,
  origin: string,
): boolean {
  if (req.headers.host !== authority) return false;
  if (req.headers.origin !== undefined && req.headers.origin !== origin) return false;
  const referer = req.headers.referer;
  if (referer !== undefined && referer !== origin && !referer.startsWith(`${origin}/`)) {
    return false;
  }
  const secFetchSite = req.headers['sec-fetch-site'];
  if (req.method === 'POST' && secFetchSite !== undefined && secFetchSite !== 'same-origin') {
    return false;
  }
  return true;
}

function verifyCsrfHeader(req: http.IncomingMessage, expectedToken: string): boolean {
  const raw = req.headers['x-nightwatch-csrf'];
  const provided = Array.isArray(raw) ? raw[0] : raw;
  if (!provided || provided.length !== expectedToken.length) return false;
  return crypto.timingSafeEqual(Buffer.from(provided, 'utf8'), Buffer.from(expectedToken, 'utf8'));
}

function hasJsonContentType(req: http.IncomingMessage): boolean {
  const ct = req.headers['content-type'];
  if (!ct) return false;
  return ct.toLowerCase().startsWith('application/json');
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new Error('Request body too large');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON object body required');
  }
  return parsed as Record<string, unknown>;
}

function findReportJsonAcrossDirs(
  stateDirs: readonly string[],
  runId: string,
): string | null {
  assertSafeIdentifier(runId, 'runId');
  for (const dir of stateDirs) {
    const candidate = path.resolve(dir, 'reports', runId, 'report.json');
    const reportsRoot = path.resolve(dir, 'reports');
    if (!candidate.startsWith(reportsRoot + path.sep)) continue;
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Lightweight local HTTP server powering the 9AM Morning Report decision queue,
 * individual run reports, and live Replay / Approve / Reject actions.
 * Strictly binds to IPv4 loopback (127.0.0.1) with same-origin & CSRF enforcement.
 */
export async function startReportServer(
  options: ReportServerOptions,
): Promise<ReportServerHandle> {
  const resolvedState = path.resolve(options.stateDir);
  const allStateDirs = Array.from(
    new Set([resolvedState, ...(options.extraStateDirs ?? []).map((d) => path.resolve(d))]),
  );
  const host = options.host ?? '127.0.0.1';
  if (host !== '127.0.0.1') throw new Error('Report server requires IPv4 loopback');

  let replaying = false;
  const requestedPort = options.port ?? 4319;
  const csrfToken = crypto.randomBytes(24).toString('hex');
  const processRegistry = new ProcessTreeRegistry();

  const loadMorning = () =>
    buildMorningReport({
      stateDir: resolvedState,
      extraStateDirs: options.extraStateDirs,
      scoutRankingPath: options.scoutRankingPath,
      shiftBudgetCapUsd: options.shiftBudgetCapUsd,
    });

  const resolveCandidate = async (
    candidateKey: string,
  ): Promise<{ stateDir: string; runId: string } | null> => {
    assertSafeIdentifier(candidateKey, 'candidateKey');
    const report = await loadMorning();
    const exact = report.decisionQueue.find((c) => c.candidateKey === candidateKey);
    if (exact) return { stateDir: exact.stateDir, runId: exact.runId };
    const byRun = report.decisionQueue.filter((c) => c.runId === candidateKey);
    if (byRun.length === 1) return { stateDir: byRun[0].stateDir, runId: byRun[0].runId };
    return null;
  };

  const handleMorningPost = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
  ): Promise<boolean> => {
    const match = /^\/api\/morning\/(replay|approve|reject)\/([^/]+)$/.exec(pathname);
    if (!match) return false;

    if (!verifyCsrfHeader(req, csrfToken)) {
      sendJson(res, 403, { error: 'Invalid or missing CSRF token' });
      return true;
    }
    if (!hasJsonContentType(req)) {
      sendJson(res, 415, { error: 'Content-Type: application/json required' });
      return true;
    }

    const action = match[1];
    const key = decodeURIComponent(match[2]);
    const target = await resolveCandidate(key);
    if (!target) {
      sendJson(res, 404, { error: `Candidate "${key}" not found.` });
      return true;
    }

    const body = await readJsonBody(req);

    if (action === 'replay') {
      if (replaying) {
        sendJson(res, 409, { error: 'Replay in progress' });
        return true;
      }
      replaying = true;
      try {
        const result = await replayStoredRun(target.stateDir, target.runId, processRegistry);
        sendJson(res, 200, result);
      } finally {
        replaying = false;
      }
      return true;
    }

    if (action === 'approve') {
      const result = approveMorningCandidate({
        stateDir: target.stateDir,
        runId: target.runId,
        confirm: body.confirm === true,
        expectedHeadCommit:
          typeof body.expectedHeadCommit === 'string' ? body.expectedHeadCommit : undefined,
        note: typeof body.note === 'string' ? body.note : undefined,
        actor: 'human-dashboard',
        allowedRepos: options.allowedRepos,
        prHeadFetcher: options.prHeadFetcher,
        promotePr: options.promotePr,
      });
      sendJson(res, result.statusCode, result);
      return true;
    }

    const rejectResult = rejectMorningCandidate({
      stateDir: target.stateDir,
      runId: target.runId,
      reason: typeof body.reason === 'string' ? body.reason : '',
      actor: 'human-dashboard',
    });
    sendJson(res, rejectResult.statusCode, rejectResult);
    return true;
  };

  const server = http.createServer(async (req, res) => {
    try {
      const portStr = String(req.socket.localPort);
      const authority = `127.0.0.1:${portStr}`;
      const origin = `http://127.0.0.1:${portStr}`;
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      );
      res.setHeader('Cache-Control', 'no-store');

      if (!isSameOriginAllowed(req, authority, origin)) {
        sendJson(res, 403, { error: 'Local requests only' });
        return;
      }

      const url = new URL(req.url ?? '/', origin);
      if (url.origin !== origin || !/^\/[a-zA-Z0-9_/-]*$/.test(url.pathname)) {
        sendJson(res, 400, { error: 'Invalid report path' });
        return;
      }
      const method = req.method ?? 'GET';

      if (method === 'GET' && url.pathname === '/api/health') {
        sendJson(res, 200, { ok: true, stateDir: resolvedState });
        return;
      }

      if (method === 'GET' && url.pathname === '/api/morning') {
        const report = await loadMorning();
        sendJson(res, 200, {
          csrfToken,
          report: sanitizeMorningReportForExport(report),
        });
        return;
      }

      if (method === 'GET' && (url.pathname === '/' || url.pathname === '/morning')) {
        const report = await loadMorning();
        const html = renderMorningReportHtml(sanitizeMorningReportForExport(report), {
          mode: 'live',
          csrfToken,
        });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      if (method === 'POST' && (await handleMorningPost(req, res, url.pathname))) {
        return;
      }

      if (method === 'GET' && url.pathname === '/api/runs') {
        const ledger = new NightwatchLedgerStore(path.join(resolvedState, 'nightwatch-ledger.sqlite'));
        try {
          const receipts = ledger.listReceipts();
          sendJson(res, 200, { runs: receipts });
        } finally {
          ledger.close();
        }
        return;
      }

      const runMatch = /^\/api\/runs\/([^/]+)$/.exec(url.pathname);
      if (method === 'GET' && runMatch) {
        const runId = decodeURIComponent(runMatch[1]);
        const reportJsonPath = findReportJsonAcrossDirs(allStateDirs, runId);
        if (!reportJsonPath) {
          sendJson(res, 404, { error: `Run "${runId}" not found.` });
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(fs.readFileSync(reportJsonPath, 'utf8'));
        return;
      }

      const replayMatch = /^\/api\/replay\/([^/]+)$/.exec(url.pathname);
      if (method === 'POST' && replayMatch) {
        if (req.headers['x-nightwatch-csrf'] !== undefined && !verifyCsrfHeader(req, csrfToken)) {
          sendJson(res, 403, { error: 'Invalid CSRF token' });
          return;
        }
        const runId = decodeURIComponent(replayMatch[1]);
        if (replaying) {
          sendJson(res, 409, { error: 'Replay in progress' });
          return;
        }
        replaying = true;
        try {
          const result = await replayStoredRun(resolvedState, runId, processRegistry);
          sendJson(res, 200, result);
        } finally {
          replaying = false;
        }
        return;
      }

      const htmlMatch = /^\/reports\/([^/]+)$/.exec(url.pathname);
      if (method === 'GET' && htmlMatch) {
        const runId = decodeURIComponent(htmlMatch[1]);
        const reportJsonPath = findReportJsonAcrossDirs(allStateDirs, runId);
        if (!reportJsonPath) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(`Report not found for run "${runId}".`);
          return;
        }
        const data = JSON.parse(fs.readFileSync(reportJsonPath, 'utf8')) as NineAmReportData;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderNineAmHtmlReport(data));
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = msg.startsWith('Invalid ') ? 400 : 500;
      sendJson(res, status, { error: msg });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : requestedPort;

  return {
    port: actualPort,
    baseUrl: `http://127.0.0.1:${actualPort}`,
    csrfToken,
    server,
    async close() {
      await processRegistry.terminateAll('report-server-shutdown');
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
