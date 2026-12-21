import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { NightwatchLedgerStore } from './ledger-store.js';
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

/**
 * Re-executes a verified differential replay for a stored run ID, verifies receipt integrity,
 * records the new replay in SQLite WAL `replay_history`, and refreshes the 9AM HTML report.
 */
export async function replayStoredRun(
  stateDir: string,
  runId: string,
  processRegistry = new ProcessTreeRegistry(),
): Promise<ReplayExecutionResponse> {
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

export interface ReportServerHandle {
  readonly port: number;
  readonly baseUrl: string;
  readonly server: http.Server;
  close(): Promise<void>;
}

/**
 * Lightweight local HTTP server powering the 9AM HTML report and its live Replay button.
 */
export async function startReportServer(options: {
  readonly stateDir: string;
  readonly port?: number;
  readonly host?: string;
}): Promise<ReportServerHandle> {
  const resolvedState = path.resolve(options.stateDir);
  const host = options.host ?? '127.0.0.1';
  if (host !== '127.0.0.1') throw new Error('Report server requires IPv4 loopback');
  let replaying = false;
  const requestedPort = options.port ?? 4319;
  const processRegistry = new ProcessTreeRegistry();

  const sendJson = (res: http.ServerResponse, status: number, body: unknown) => {
    const payload = JSON.stringify(body, null, 2);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(payload);
  };

  const server = http.createServer(async (req, res) => {
    try {
      const portStr = String(req.socket.localPort);
      const authority = `127.0.0.1:${portStr}`;
      const origin = `http://127.0.0.1:${portStr}`;
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
      res.setHeader('Cache-Control', 'no-store');
      if (req.headers.host !== authority ||
          (req.headers.origin !== undefined && req.headers.origin !== origin) ||
          (req.method === 'POST' && req.headers['sec-fetch-site'] !== undefined &&
           req.headers['sec-fetch-site'] !== 'same-origin')) {
        return sendJson(res, 403, {error:'Local requests only'});
      }
      const url = new URL(req.url ?? '/', origin);
      if (url.origin !== origin || !/^\/[a-zA-Z0-9_/-]*$/.test(url.pathname)) {
        return sendJson(res, 400, {error:'Invalid report path'});
      }
      const method = req.method ?? 'GET';

      if (method === 'GET' && url.pathname === '/api/health') {
        sendJson(res, 200, { ok: true, stateDir: resolvedState });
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

      const runMatch = url.pathname.match(/^\/api\/runs\/([^/]+)$/);
      if (method === 'GET' && runMatch) {
        const runId = decodeURIComponent(runMatch[1]);
        const reportJsonPath = path.join(resolvedState, 'reports', runId, 'report.json');
        if (!fs.existsSync(reportJsonPath)) {
          sendJson(res, 404, { error: `Run "${runId}" not found.` });
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(fs.readFileSync(reportJsonPath, 'utf8'));
        return;
      }

      const replayMatch = url.pathname.match(/^\/api\/replay\/([^/]+)$/);
      if (method === 'POST' && replayMatch) {
        const runId = decodeURIComponent(replayMatch[1]);
        if (replaying) return sendJson(res, 409, {error:'Replay in progress'});
        replaying = true;
        try {
          const result = await replayStoredRun(resolvedState, runId, processRegistry);
          sendJson(res, 200, result);
        } finally {
          replaying = false;
        }
        return;
      }

      const htmlMatch = url.pathname.match(/^\/reports\/([^/]+)$/);
      if (method === 'GET' && (url.pathname === '/' || htmlMatch)) {
        let runId = htmlMatch ? decodeURIComponent(htmlMatch[1]) : null;
        if (!runId) {
          const ledger = new NightwatchLedgerStore(path.join(resolvedState, 'nightwatch-ledger.sqlite'));
          try {
            const receipts = ledger.listReceipts();
            runId = receipts[0]?.runId ?? null;
          } finally {
            ledger.close();
          }
        }
        if (!runId) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('No Nightwatch Replay runs found yet.');
          return;
        }
        const reportJsonPath = path.join(resolvedState, 'reports', runId, 'report.json');
        if (!fs.existsSync(reportJsonPath)) {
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
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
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
    server,
    async close() {
      await processRegistry.terminateAll('report-server-shutdown');
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
