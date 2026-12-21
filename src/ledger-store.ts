import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  CommitBoundReceipt,
  DifferentialReplayResult,
  FrozenEvidenceBundle,
  HumanDecisionAction,
  HumanDecisionAuditRecord,
  PrCandidateRecord,
  RepairAttemptRecord,
  SonarGateResult,
  SpendReservation,
} from './types.js';

export class BudgetExceededError extends Error {
  readonly runId: string;
  readonly requestedUsd: number;
  readonly availableUsd: number;
  constructor(runId: string, requestedUsd: number, availableUsd: number, reason?: string) {
    super(
      reason ??
        `Prelaunch spend reservation refused for run ${runId}: requested $${requestedUsd.toFixed(4)} exceeds available $${availableUsd.toFixed(4)}.`,
    );
    this.name = 'BudgetExceededError';
    this.runId = runId;
    this.requestedUsd = requestedUsd;
    this.availableUsd = availableUsd;
  }
}

export interface ReserveAttemptInput {
  readonly runId: string;
  readonly attemptIndex: number;
  readonly reserveUsd: number;
  readonly maxBudgetUsd: number;
  readonly maxAttempts: number;
}

export interface PrStageInput {
  readonly idempotencyKey: string;
  readonly runId: string;
  readonly findingId: string;
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly branchName: string;
  readonly prState: 'draft' | 'ready';
  readonly sonarStatus: SonarGateResult['status'];
  readonly title: string;
  readonly bodyMarkdown: string;
  readonly publishMode?: 'local_staged' | 'github_draft_pr';
  readonly prNumber?: number | null;
  readonly prUrl?: string | null;
  readonly repoFullName?: string | null;
  readonly reconciled?: boolean;
}

/**
 * SQLite WAL evidence, spend reservation, repair attempt, PR idempotency, and replay store.
 * Uses Node 24's built-in `node:sqlite` (`DatabaseSync`) in WAL mode with `BEGIN IMMEDIATE`
 * transactions for cross-process safety on Windows.
 */
export class NightwatchLedgerStore {
  private readonly db: DatabaseSync;
  readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS evidence_bundles (
        bundle_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        finding_id TEXT NOT NULL,
        repo_root TEXT NOT NULL,
        base_commit TEXT NOT NULL,
        evidence_dir TEXT NOT NULL,
        evidence_sha256 TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        frozen_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_evidence_run ON evidence_bundles(run_id);

      CREATE TABLE IF NOT EXISTS spend_reservations (
        reservation_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        attempt_index INTEGER NOT NULL,
        reserved_usd REAL NOT NULL,
        settled_usd REAL,
        status TEXT NOT NULL CHECK(status IN ('reserved', 'settled', 'released', 'failed')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(run_id, attempt_index)
      );

      CREATE INDEX IF NOT EXISTS idx_spend_run ON spend_reservations(run_id);

      CREATE TABLE IF NOT EXISTS repair_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        attempt_index INTEGER NOT NULL,
        reservation_id TEXT NOT NULL,
        tirion_session_id TEXT,
        status TEXT NOT NULL,
        exit_code INTEGER,
        duration_ms INTEGER NOT NULL,
        cost_usd REAL NOT NULL DEFAULT 0,
        worktree_head TEXT,
        payload_json TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT NOT NULL,
        UNIQUE(run_id, attempt_index)
      );

      CREATE TABLE IF NOT EXISTS pr_publications (
        idempotency_key TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        finding_id TEXT NOT NULL,
        base_commit TEXT NOT NULL,
        head_commit TEXT NOT NULL,
        branch_name TEXT NOT NULL,
        pr_state TEXT NOT NULL CHECK(pr_state IN ('draft', 'ready')),
        sonar_status TEXT NOT NULL,
        title TEXT NOT NULL,
        body_markdown TEXT NOT NULL,
        publish_mode TEXT NOT NULL DEFAULT 'local_staged',
        pr_number INTEGER,
        pr_url TEXT,
        repo_full_name TEXT,
        reconciled INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_pr_run ON pr_publications(run_id);

      CREATE TABLE IF NOT EXISTS commit_receipts (
        receipt_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL UNIQUE,
        base_commit TEXT NOT NULL,
        head_commit TEXT NOT NULL,
        verifier_version TEXT NOT NULL,
        receipt_digest TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        issued_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS replay_history (
        replay_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        base_commit TEXT NOT NULL,
        head_commit TEXT NOT NULL,
        verdict TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        executed_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_replay_run ON replay_history(run_id, executed_at DESC);

      CREATE TABLE IF NOT EXISTS human_decisions (
        decision_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        receipt_id TEXT,
        pr_idempotency_key TEXT,
        action TEXT NOT NULL CHECK(action IN ('approved', 'rejected', 'approve_refused')),
        reason TEXT NOT NULL,
        head_commit TEXT,
        observed_remote_head TEXT,
        pr_url TEXT,
        pr_number INTEGER,
        actor TEXT NOT NULL DEFAULT 'human',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_human_decisions_run ON human_decisions(run_id, created_at DESC);
    `);
    // Migrate existing tables — safely add missing columns
    const existingCols = (
      this.db.prepare('PRAGMA table_info(pr_publications)').all() as { name: string }[]
    ).map((c) => c.name);
    for (const [col, def] of [
      ['pr_number', 'pr_number INTEGER'],
      ['pr_url', 'pr_url TEXT'],
      ['repo_full_name', 'repo_full_name TEXT'],
      ['reconciled', 'reconciled INTEGER NOT NULL DEFAULT 0'],
    ] as const) {
      if (!existingCols.includes(col)) {
        this.db.exec(`ALTER TABLE pr_publications ADD COLUMN ${def}`);
      }
    }
  }

  getJournalMode(): string {
    const row = this.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    return row.journal_mode;
  }

  private withImmediateTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = fn();
      this.db.exec('COMMIT');
      return res;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  // --- Evidence Bundles ---

  saveEvidenceBundle(bundle: FrozenEvidenceBundle): void {
    this.withImmediateTx(() => {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO evidence_bundles
           (bundle_id, run_id, finding_id, repo_root, base_commit, evidence_dir, evidence_sha256, payload_json, frozen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          bundle.bundleId,
          bundle.runId,
          bundle.findingId,
          bundle.repoRoot,
          bundle.baseCommit,
          bundle.evidenceDir,
          bundle.evidenceSha256,
          JSON.stringify(bundle),
          bundle.frozenAt,
        );
    });
  }

  getEvidenceBundleByRun(runId: string): FrozenEvidenceBundle | undefined {
    const row = this.db
      .prepare('SELECT payload_json FROM evidence_bundles WHERE run_id = ? ORDER BY frozen_at DESC LIMIT 1')
      .get(runId) as { payload_json: string } | undefined;
    return row ? (JSON.parse(row.payload_json) as FrozenEvidenceBundle) : undefined;
  }

  // --- Prelaunch Spend Reservations (SQLite WAL atomic) ---

  reservePrelaunchSpend(input: ReserveAttemptInput): SpendReservation {
    if (input.attemptIndex < 1 || input.attemptIndex > input.maxAttempts) {
      throw new BudgetExceededError(
        input.runId,
        input.reserveUsd,
        0,
        `Attempt ${input.attemptIndex} exceeds bounded retry limit maxAttempts=${input.maxAttempts}.`,
      );
    }

    return this.withImmediateTx(() => {
      // Check if already reserved for this attempt (idempotent retry after crash)
      const existing = this.db
        .prepare('SELECT * FROM spend_reservations WHERE run_id = ? AND attempt_index = ?')
        .get(input.runId, input.attemptIndex) as
        | {
            reservation_id: string;
            run_id: string;
            attempt_index: number;
            reserved_usd: number;
            settled_usd: number | null;
            status: SpendReservation['status'];
            created_at: string;
            updated_at: string;
          }
        | undefined;

      if (existing && existing.status === 'reserved') {
        return {
          reservationId: existing.reservation_id,
          runId: existing.run_id,
          attemptIndex: existing.attempt_index,
          reservedUsd: existing.reserved_usd,
          settledUsd: existing.settled_usd,
          status: existing.status,
          createdAt: existing.created_at,
          updatedAt: existing.updated_at,
        };
      }

      const totals = this.db
        .prepare(
          `SELECT
             COALESCE(SUM(CASE WHEN status = 'reserved' THEN reserved_usd ELSE 0 END), 0) AS active_reserved,
             COALESCE(SUM(CASE WHEN status IN ('settled', 'failed') THEN COALESCE(settled_usd, 0) ELSE 0 END), 0) AS total_settled,
             COUNT(*) AS attempt_count
           FROM spend_reservations
           WHERE run_id = ?`,
        )
        .get(input.runId) as {
        active_reserved: number;
        total_settled: number;
        attempt_count: number;
      };

      if (totals.attempt_count >= input.maxAttempts) {
        throw new BudgetExceededError(
          input.runId,
          input.reserveUsd,
          Math.max(0, input.maxBudgetUsd - (totals.active_reserved + totals.total_settled)),
          `Bounded retry limit reached (${totals.attempt_count}/${input.maxAttempts}) for run ${input.runId}.`,
        );
      }

      const committed = totals.active_reserved + totals.total_settled;
      const available = input.maxBudgetUsd - committed;
      if (input.reserveUsd > available + 1e-9) {
        throw new BudgetExceededError(input.runId, input.reserveUsd, Math.max(0, available));
      }

      const now = new Date().toISOString();
      const reservationId = `res_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

      this.db
        .prepare(
          `INSERT INTO spend_reservations
           (reservation_id, run_id, attempt_index, reserved_usd, settled_usd, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, NULL, 'reserved', ?, ?)`,
        )
        .run(reservationId, input.runId, input.attemptIndex, input.reserveUsd, now, now);

      return {
        reservationId,
        runId: input.runId,
        attemptIndex: input.attemptIndex,
        reservedUsd: input.reserveUsd,
        settledUsd: null,
        status: 'reserved',
        createdAt: now,
        updatedAt: now,
      };
    });
  }

  settleSpendReservation(
    reservationId: string,
    settledUsd: number,
    status: 'settled' | 'released' | 'failed' = 'settled',
  ): SpendReservation {
    return this.withImmediateTx(() => {
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE spend_reservations
           SET settled_usd = ?, status = ?, updated_at = ?
           WHERE reservation_id = ?`,
        )
        .run(settledUsd, status, now, reservationId);

      const row = this.db
        .prepare('SELECT * FROM spend_reservations WHERE reservation_id = ?')
        .get(reservationId) as {
        reservation_id: string;
        run_id: string;
        attempt_index: number;
        reserved_usd: number;
        settled_usd: number | null;
        status: SpendReservation['status'];
        created_at: string;
        updated_at: string;
      };

      return {
        reservationId: row.reservation_id,
        runId: row.run_id,
        attemptIndex: row.attempt_index,
        reservedUsd: row.reserved_usd,
        settledUsd: row.settled_usd,
        status: row.status,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });
  }

  releaseStaleReservations(runId: string): number {
    return this.withImmediateTx(() => {
      const now = new Date().toISOString();
      const info = this.db
        .prepare(
          `UPDATE spend_reservations
           SET settled_usd = 0, status = 'released', updated_at = ?
           WHERE run_id = ? AND status = 'reserved'`,
        )
        .run(now, runId);
      return Number(info.changes);
    });
  }

  getSpendSummary(runId: string): {
    totalReservedUsd: number;
    totalSettledUsd: number;
    attemptsUsed: number;
    reservations: SpendReservation[];
  } {
    const rows = this.db
      .prepare('SELECT * FROM spend_reservations WHERE run_id = ? ORDER BY attempt_index ASC')
      .all(runId) as {
      reservation_id: string;
      run_id: string;
      attempt_index: number;
      reserved_usd: number;
      settled_usd: number | null;
      status: SpendReservation['status'];
      created_at: string;
      updated_at: string;
    }[];

    let totalReservedUsd = 0;
    let totalSettledUsd = 0;
    const reservations: SpendReservation[] = rows.map((r) => {
      totalReservedUsd += r.reserved_usd;
      totalSettledUsd += r.settled_usd ?? 0;
      return {
        reservationId: r.reservation_id,
        runId: r.run_id,
        attemptIndex: r.attempt_index,
        reservedUsd: r.reserved_usd,
        settledUsd: r.settled_usd,
        status: r.status,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      };
    });

    return {
      totalReservedUsd: Number(totalReservedUsd.toFixed(6)),
      totalSettledUsd: Number(totalSettledUsd.toFixed(6)),
      attemptsUsed: rows.length,
      reservations,
    };
  }

  // --- Repair Attempts ---

  recordRepairAttempt(runId: string, attempt: RepairAttemptRecord): void {
    this.withImmediateTx(() => {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO repair_attempts
           (run_id, attempt_index, reservation_id, tirion_session_id, status, exit_code, duration_ms, cost_usd, worktree_head, payload_json, started_at, ended_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          runId,
          attempt.attemptIndex,
          attempt.reservationId,
          attempt.tirionSessionId,
          attempt.status,
          attempt.exitCode,
          attempt.durationMs,
          attempt.usage?.estimatedUsd ?? 0,
          attempt.worktreeHead,
          JSON.stringify(attempt),
          attempt.startedAt,
          attempt.endedAt,
        );
    });
  }

  getRepairAttempts(runId: string): RepairAttemptRecord[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM repair_attempts WHERE run_id = ? ORDER BY attempt_index ASC')
      .all(runId) as { payload_json: string }[];
    return rows.map((r) => JSON.parse(r.payload_json) as RepairAttemptRecord);
  }

  // --- Idempotent PR Candidate Ledger (NO DUPLICATE PRs) ---

  stagePrCandidateIdempotent(input: PrStageInput): PrCandidateRecord {
    return this.withImmediateTx(() => {
      const existing = this.db
        .prepare('SELECT * FROM pr_publications WHERE idempotency_key = ?')
        .get(input.idempotencyKey) as
        | {
            idempotency_key: string;
            run_id: string;
            finding_id: string;
            base_commit: string;
            head_commit: string;
            branch_name: string;
            pr_state: 'draft' | 'ready';
            sonar_status: SonarGateResult['status'];
            title: string;
            body_markdown: string;
            publish_mode: 'local_staged' | 'github_draft_pr';
            pr_number: number | null;
            pr_url: string | null;
            repo_full_name: string | null;
            reconciled: number;
            created_at: string;
          }
        | undefined;

        if (existing) {
          if (existing.finding_id !== input.findingId || existing.base_commit !== input.baseCommit) {
            throw Error('Candidate identity conflict');
          }
          if (existing.head_commit !== input.headCommit || existing.run_id !== input.runId ||
              existing.pr_state !== input.prState || existing.sonar_status !== input.sonarStatus) {
            // The queue holds one current draft per finding and base. Receipts retain history.
            const newPrNumber = input.prNumber ?? existing.pr_number ?? null;
            const newPrUrl = input.prUrl ?? existing.pr_url ?? null;
            const newRepoFullName = input.repoFullName ?? existing.repo_full_name ?? null;
            const newReconciled = input.reconciled !== undefined ? (input.reconciled ? 1 : 0) : existing.reconciled;
            const updatedPublishMode = input.publishMode ?? existing.publish_mode;
            this.db.prepare(`UPDATE pr_publications SET run_id=?,head_commit=?,branch_name=?,
              pr_state=?,sonar_status=?,title=?,body_markdown=?,publish_mode=?,
              pr_number=?,pr_url=?,repo_full_name=?,reconciled=? WHERE idempotency_key=?`).run(
              input.runId, input.headCommit, input.branchName, input.prState, input.sonarStatus,
              input.title, input.bodyMarkdown, updatedPublishMode,
              newPrNumber, newPrUrl, newRepoFullName, newReconciled, input.idempotencyKey);
            return {
              idempotencyKey: input.idempotencyKey,
              runId: input.runId,
              findingId: input.findingId,
              baseCommit: input.baseCommit,
              headCommit: input.headCommit,
              branchName: input.branchName,
              prState: input.prState,
              sonarStatus: input.sonarStatus,
              title: input.title,
              bodyMarkdown: input.bodyMarkdown,
              createdNew: false,
              publishMode: updatedPublishMode,
              prNumber: newPrNumber,
              prUrl: newPrUrl,
              repoFullName: newRepoFullName,
              reconciled: newReconciled === 1,
              createdAt: existing.created_at,
            };
          }
          return {
            idempotencyKey: existing.idempotency_key,
            runId: existing.run_id,
            findingId: existing.finding_id,
            baseCommit: existing.base_commit,
            headCommit: existing.head_commit,
            branchName: existing.branch_name,
            prState: existing.pr_state,
            sonarStatus: existing.sonar_status,
            title: existing.title,
            bodyMarkdown: existing.body_markdown,
            createdNew: false,
            publishMode: existing.publish_mode,
            prNumber: existing.pr_number,
            prUrl: existing.pr_url,
            repoFullName: existing.repo_full_name,
            reconciled: existing.reconciled === 1,
            createdAt: existing.created_at,
          };
        }

      const now = new Date().toISOString();
      const publishMode = input.publishMode ?? 'local_staged';
      this.db
        .prepare(
          `INSERT INTO pr_publications
           (idempotency_key, run_id, finding_id, base_commit, head_commit, branch_name, pr_state, sonar_status, title, body_markdown, publish_mode, pr_number, pr_url, repo_full_name, reconciled, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.idempotencyKey,
          input.runId,
          input.findingId,
          input.baseCommit,
          input.headCommit,
          input.branchName,
          input.prState,
          input.sonarStatus,
          input.title,
          input.bodyMarkdown,
          publishMode,
          input.prNumber ?? null,
          input.prUrl ?? null,
          input.repoFullName ?? null,
          input.reconciled ? 1 : 0,
          now,
        );

      return {
        idempotencyKey: input.idempotencyKey,
        runId: input.runId,
        findingId: input.findingId,
        baseCommit: input.baseCommit,
        headCommit: input.headCommit,
        branchName: input.branchName,
        prState: input.prState,
        sonarStatus: input.sonarStatus,
        title: input.title,
        bodyMarkdown: input.bodyMarkdown,
        createdNew: true,
        publishMode,
        prNumber: input.prNumber ?? null,
        prUrl: input.prUrl ?? null,
        repoFullName: input.repoFullName ?? null,
        reconciled: input.reconciled ?? false,
        createdAt: now,
      };
    });
  }

  listPrCandidates(): PrCandidateRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM pr_publications ORDER BY created_at DESC')
      .all() as {
      idempotency_key: string;
      run_id: string;
      finding_id: string;
      base_commit: string;
      head_commit: string;
      branch_name: string;
      pr_state: 'draft' | 'ready';
      sonar_status: SonarGateResult['status'];
      title: string;
      body_markdown: string;
      publish_mode: 'local_staged' | 'github_draft_pr';
      pr_number: number | null;
      pr_url: string | null;
      repo_full_name: string | null;
      reconciled: number;
      created_at: string;
    }[];

    return rows.map((r) => ({
      idempotencyKey: r.idempotency_key,
      runId: r.run_id,
      findingId: r.finding_id,
      baseCommit: r.base_commit,
      headCommit: r.head_commit,
      branchName: r.branch_name,
      prState: r.pr_state,
      sonarStatus: r.sonar_status,
      title: r.title,
      bodyMarkdown: r.body_markdown,
      createdNew: false,
      publishMode: r.publish_mode,
      prNumber: r.pr_number,
      prUrl: r.pr_url,
      repoFullName: r.repo_full_name,
      reconciled: r.reconciled === 1,
      createdAt: r.created_at,
    }));
  }

  updatePrCandidateEvaluation(
    idempotencyKey: string,
    updates: { prState: 'draft' | 'ready'; sonarStatus: SonarGateResult['status']; bodyMarkdown?: string },
  ): PrCandidateRecord | undefined {
    return this.withImmediateTx(() => {
      if (updates.bodyMarkdown !== undefined) {
        this.db
          .prepare(
            `UPDATE pr_publications SET pr_state = ?, sonar_status = ?, body_markdown = ? WHERE idempotency_key = ?`,
          )
          .run(updates.prState, updates.sonarStatus, updates.bodyMarkdown, idempotencyKey);
      } else {
        this.db
          .prepare(`UPDATE pr_publications SET pr_state = ?, sonar_status = ? WHERE idempotency_key = ?`)
          .run(updates.prState, updates.sonarStatus, idempotencyKey);
      }
      const row = this.db
        .prepare('SELECT * FROM pr_publications WHERE idempotency_key = ?')
        .get(idempotencyKey) as {
        idempotency_key: string;
        run_id: string;
        finding_id: string;
        base_commit: string;
        head_commit: string;
        branch_name: string;
        pr_state: 'draft' | 'ready';
        sonar_status: SonarGateResult['status'];
        title: string;
        body_markdown: string;
        publish_mode: 'local_staged' | 'github_draft_pr';
        pr_number: number | null;
        pr_url: string | null;
        repo_full_name: string | null;
        reconciled: number;
        created_at: string;
      } | undefined;
      if (!row) return undefined;
      return {
        idempotencyKey: row.idempotency_key,
        runId: row.run_id,
        findingId: row.finding_id,
        baseCommit: row.base_commit,
        headCommit: row.head_commit,
        branchName: row.branch_name,
        prState: row.pr_state,
        sonarStatus: row.sonar_status,
        title: row.title,
        bodyMarkdown: row.body_markdown,
        createdNew: false,
        publishMode: row.publish_mode,
        prNumber: row.pr_number,
        prUrl: row.pr_url,
        repoFullName: row.repo_full_name,
        reconciled: row.reconciled === 1,
        createdAt: row.created_at,
      };
    });
  }

  // --- Commit-Bound Receipts ---

  saveReceipt(receipt: CommitBoundReceipt): void {
    this.withImmediateTx(() => {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO commit_receipts
           (receipt_id, run_id, base_commit, head_commit, verifier_version, receipt_digest, payload_json, issued_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          receipt.receiptId,
          receipt.runId,
          receipt.baseCommit,
          receipt.headCommit,
          receipt.verifierVersion,
          receipt.receiptDigest,
          JSON.stringify(receipt),
          receipt.issuedAt,
        );
    });
  }

  getReceiptByRun(runId: string): CommitBoundReceipt | undefined {
    const row = this.db
      .prepare('SELECT payload_json FROM commit_receipts WHERE run_id = ?')
      .get(runId) as { payload_json: string } | undefined;
    return row ? (JSON.parse(row.payload_json) as CommitBoundReceipt) : undefined;
  }

  listReceipts(): CommitBoundReceipt[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM commit_receipts ORDER BY issued_at DESC')
      .all() as { payload_json: string }[];
    return rows.map((r) => JSON.parse(r.payload_json) as CommitBoundReceipt);
  }

  // --- Replay History ---

  recordReplay(replay: DifferentialReplayResult): void {
    this.withImmediateTx(() => {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO replay_history
           (replay_id, run_id, base_commit, head_commit, verdict, payload_json, executed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          replay.replayId,
          replay.runId,
          replay.baseCommit,
          replay.headCommit,
          replay.differentialVerdict,
          JSON.stringify(replay),
          replay.executedAt,
        );
    });
  }

  listReplays(runId: string): DifferentialReplayResult[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM replay_history WHERE run_id = ? ORDER BY executed_at DESC')
      .all(runId) as { payload_json: string }[];
    return rows.map((r) => JSON.parse(r.payload_json) as DifferentialReplayResult);
  }

  listAllReplays(): DifferentialReplayResult[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM replay_history ORDER BY executed_at DESC')
      .all() as { payload_json: string }[];
    return rows.map((r) => JSON.parse(r.payload_json) as DifferentialReplayResult);
  }

  listAllEvidenceBundles(): FrozenEvidenceBundle[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM evidence_bundles ORDER BY frozen_at DESC')
      .all() as { payload_json: string }[];
    return rows.map((r) => JSON.parse(r.payload_json) as FrozenEvidenceBundle);
  }

  listAllSpendReservations(): SpendReservation[] {
    const rows = this.db
      .prepare('SELECT * FROM spend_reservations ORDER BY created_at ASC, attempt_index ASC')
      .all() as {
      reservation_id: string;
      run_id: string;
      attempt_index: number;
      reserved_usd: number;
      settled_usd: number | null;
      status: SpendReservation['status'];
      created_at: string;
      updated_at: string;
    }[];
    return rows.map((r) => ({
      reservationId: r.reservation_id,
      runId: r.run_id,
      attemptIndex: r.attempt_index,
      reservedUsd: r.reserved_usd,
      settledUsd: r.settled_usd,
      status: r.status,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  listAllRepairAttempts(): Array<{ runId: string; attempt: RepairAttemptRecord }> {
    const rows = this.db
      .prepare('SELECT run_id, payload_json FROM repair_attempts ORDER BY started_at ASC, attempt_index ASC')
      .all() as { run_id: string; payload_json: string }[];
    return rows.map((r) => ({
      runId: r.run_id,
      attempt: JSON.parse(r.payload_json) as RepairAttemptRecord,
    }));
  }

  // --- Human Decision Audit Trail (Morning Report Approve / Reject) ---

  recordHumanDecision(input: {
    readonly runId: string;
    readonly receiptId: string | null;
    readonly prIdempotencyKey: string | null;
    readonly action: HumanDecisionAction;
    readonly reason: string;
    readonly headCommit: string | null;
    readonly observedRemoteHead?: string | null;
    readonly prUrl?: string | null;
    readonly prNumber?: number | null;
    readonly actor?: string;
    readonly decisionId?: string;
    readonly createdAt?: string;
  }): HumanDecisionAuditRecord {
    return this.withImmediateTx(() => {
      const decisionId =
        input.decisionId ?? `dec_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
      const createdAt = input.createdAt ?? new Date().toISOString();
      const actor = input.actor ?? 'human';
      const observedRemoteHead = input.observedRemoteHead ?? null;
      const prUrl = input.prUrl ?? null;
      const prNumber = input.prNumber ?? null;

      this.db
        .prepare(
          `INSERT INTO human_decisions
           (decision_id, run_id, receipt_id, pr_idempotency_key, action, reason, head_commit, observed_remote_head, pr_url, pr_number, actor, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          decisionId,
          input.runId,
          input.receiptId,
          input.prIdempotencyKey,
          input.action,
          input.reason,
          input.headCommit,
          observedRemoteHead,
          prUrl,
          prNumber,
          actor,
          createdAt,
        );

      return {
        decisionId,
        runId: input.runId,
        receiptId: input.receiptId,
        prIdempotencyKey: input.prIdempotencyKey,
        action: input.action,
        reason: input.reason,
        headCommit: input.headCommit,
        observedRemoteHead,
        prUrl,
        prNumber,
        actor,
        createdAt,
      };
    });
  }

  listHumanDecisions(runId?: string): HumanDecisionAuditRecord[] {
    const stmt = runId
      ? this.db.prepare('SELECT * FROM human_decisions WHERE run_id = ? ORDER BY created_at DESC')
      : this.db.prepare('SELECT * FROM human_decisions ORDER BY created_at DESC');
    const rows = (runId ? stmt.all(runId) : stmt.all()) as {
      decision_id: string;
      run_id: string;
      receipt_id: string | null;
      pr_idempotency_key: string | null;
      action: HumanDecisionAction;
      reason: string;
      head_commit: string | null;
      observed_remote_head: string | null;
      pr_url: string | null;
      pr_number: number | null;
      actor: string;
      created_at: string;
    }[];

    return rows.map((r) => ({
      decisionId: r.decision_id,
      runId: r.run_id,
      receiptId: r.receipt_id,
      prIdempotencyKey: r.pr_idempotency_key,
      action: r.action,
      reason: r.reason,
      headCommit: r.head_commit,
      observedRemoteHead: r.observed_remote_head,
      prUrl: r.pr_url,
      prNumber: r.pr_number,
      actor: r.actor,
      createdAt: r.created_at,
    }));
  }

  close(): void {
    this.db.close();
  }
}
