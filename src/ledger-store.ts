import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  ActiveWorkerLeaseRecord,
  CommitBoundReceipt,
  DifferentialReplayResult,
  DriftCursorRecord,
  DriftOutcomeRecord,
  FlakyDiagnosisRecord,
  FrozenEvidenceBundle,
  HumanDecisionAction,
  HumanDecisionAuditRecord,
  PrCandidateRecord,
  RepairAttemptRecord,
  ShiftEventRecord,
  ShiftHeartbeatRecord,
  ShiftPhase,
  ShiftRunRecord,
  ShiftStatus,
  SonarGateResult,
  SpendReservation,
  TaskStateRecord,
  TaskStateStatus,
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
  /** Optional hard shift-wide spend cap enforced atomically across all runs in this ledger. */
  readonly shiftBudgetCapUsd?: number;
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

  /**
   * `readOnly` opens an existing ledger without creating directories, changing pragmas or
   * migrating the schema, so earlier state directories are never written to.
   */
  constructor(dbPath: string, options?: { readOnly?: boolean }) {
    this.dbPath = path.resolve(dbPath);
    if (options?.readOnly) {
      if (!fs.existsSync(this.dbPath)) throw new Error(`Ledger not found: ${this.dbPath}`);
      this.db = new DatabaseSync(this.dbPath, { readOnly: true });
      this.db.exec('PRAGMA busy_timeout = 5000;');
      return;
    }
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    // Set busy_timeout FIRST so concurrent readers/writers (e.g. recovery-proof polling)
    // wait cleanly instead of failing immediately with SQLITE_BUSY during WAL initialization.
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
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

      CREATE TABLE IF NOT EXISTS shift_runs (
        shift_id TEXT PRIMARY KEY,
        repo_root TEXT NOT NULL,
        state_dir TEXT NOT NULL,
        status TEXT NOT NULL,
        stop_reason TEXT,
        started_at TEXT NOT NULL,
        deadline_at TEXT NOT NULL,
        ended_at TEXT,
        duration_ms INTEGER NOT NULL,
        budget_cap_usd REAL NOT NULL,
        per_session_cap_usd REAL NOT NULL,
        pacing_waits_count INTEGER NOT NULL DEFAULT 0,
        total_pacing_wait_ms INTEGER NOT NULL DEFAULT 0,
        provider_cap_count INTEGER NOT NULL DEFAULT 0,
        last_provider_cap_reason TEXT,
        last_provider_cap_at TEXT,
        tasks_attempted INTEGER NOT NULL DEFAULT 0,
        tasks_verified INTEGER NOT NULL DEFAULT 0,
        tasks_rejected INTEGER NOT NULL DEFAULT 0,
        tasks_reused_pr INTEGER NOT NULL DEFAULT 0,
        resume_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS shift_heartbeats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        shift_id TEXT NOT NULL,
        pid INTEGER NOT NULL,
        status TEXT NOT NULL,
        phase TEXT NOT NULL,
        active_run_id TEXT,
        active_finding_id TEXT,
        committed_usd REAL NOT NULL,
        remaining_usd REAL NOT NULL,
        paced_allowance_usd REAL NOT NULL,
        next_launch_at TEXT,
        detail TEXT,
        heartbeat_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_shift_heartbeats_shift ON shift_heartbeats(shift_id, heartbeat_at DESC);

      CREATE TABLE IF NOT EXISTS task_states (
        finding_key TEXT PRIMARY KEY,
        finding_id TEXT NOT NULL,
        rule_id TEXT NOT NULL,
        file TEXT NOT NULL,
        symbol TEXT NOT NULL,
        status TEXT NOT NULL,
        failure_count INTEGER NOT NULL DEFAULT 0,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        last_failure_category TEXT,
        next_eligible_at TEXT,
        quarantined_at TEXT,
        quarantine_reason TEXT,
        last_run_id TEXT,
        pr_number INTEGER,
        pr_url TEXT,
        branch_name TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_task_states_status ON task_states(status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS active_worker_leases (
        lease_id TEXT PRIMARY KEY,
        pid INTEGER NOT NULL,
        run_id TEXT NOT NULL,
        started_at TEXT NOT NULL,
        released_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_worker_leases_open ON active_worker_leases(released_at, pid);

      CREATE TABLE IF NOT EXISTS shift_events (
        event_id TEXT PRIMARY KEY,
        shift_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        run_id TEXT,
        finding_id TEXT,
        detail TEXT NOT NULL,
        metadata_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_shift_events_shift ON shift_events(shift_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS flaky_diagnoses (
        diagnosis_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        suite_file TEXT NOT NULL,
        base_commit TEXT NOT NULL,
        classification TEXT NOT NULL,
        root_cause_location TEXT NOT NULL,
        repair_eligible INTEGER NOT NULL DEFAULT 0,
        diagnosis_only INTEGER NOT NULL DEFAULT 1,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_flaky_diagnoses_suite ON flaky_diagnoses(suite_file, created_at DESC);

      CREATE TABLE IF NOT EXISTS drift_outcomes (
        pr_id TEXT NOT NULL,
        pr_head TEXT NOT NULL,
        upstream_commit TEXT NOT NULL,
        outcome TEXT NOT NULL,
        evidence_kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        checked_at TEXT NOT NULL,
        UNIQUE (pr_id, pr_head, upstream_commit)
      );

      CREATE TABLE IF NOT EXISTS drift_cursors (
        pr_id TEXT NOT NULL,
        pr_head TEXT NOT NULL,
        last_commit TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (pr_id, pr_head)
      );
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

      if (
        typeof input.shiftBudgetCapUsd === 'number' &&
        Number.isFinite(input.shiftBudgetCapUsd)
      ) {
        const shiftTotals = this.db
          .prepare(
            `SELECT
               COALESCE(SUM(CASE WHEN status = 'reserved' THEN reserved_usd ELSE 0 END), 0) AS active_reserved,
               COALESCE(SUM(CASE WHEN status IN ('settled', 'failed') THEN COALESCE(settled_usd, reserved_usd) ELSE 0 END), 0) AS total_settled
             FROM spend_reservations`,
          )
          .get() as {
          active_reserved: number;
          total_settled: number;
        };
        const shiftCommitted = shiftTotals.active_reserved + shiftTotals.total_settled;
        const shiftAvailable = input.shiftBudgetCapUsd - shiftCommitted;
        if (input.reserveUsd > shiftAvailable + 1e-9) {
          throw new BudgetExceededError(
            input.runId,
            input.reserveUsd,
            Math.max(0, shiftAvailable),
            `Shift budget cap ($${input.shiftBudgetCapUsd.toFixed(2)}) exceeded: requested reservation $${input.reserveUsd.toFixed(4)} exceeds remaining shift budget $${Math.max(0, shiftAvailable).toFixed(4)} (committed $${shiftCommitted.toFixed(4)}).`,
          );
        }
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

  getTotalCommittedSpendSummary(): {
    readonly totalReservedUsd: number;
    readonly totalSettledUsd: number;
    readonly activeUnsettledUsd: number;
    readonly committedUsd: number;
    readonly reservationCount: number;
    readonly unsettledReservationCount: number;
  } {
    const row = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(reserved_usd), 0) AS total_reserved,
           COALESCE(SUM(CASE WHEN status IN ('settled', 'failed') THEN COALESCE(settled_usd, reserved_usd) ELSE 0 END), 0) AS total_settled,
           COALESCE(SUM(CASE WHEN status = 'reserved' THEN reserved_usd ELSE 0 END), 0) AS active_unsettled,
           COUNT(*) AS reservation_count,
           COALESCE(SUM(CASE WHEN status = 'reserved' THEN 1 ELSE 0 END), 0) AS unsettled_count
         FROM spend_reservations`,
      )
      .get() as {
      total_reserved: number;
      total_settled: number;
      active_unsettled: number;
      reservation_count: number;
      unsettled_count: number;
    };

    const committedUsd = Number((row.total_settled + row.active_unsettled).toFixed(6));
    return {
      totalReservedUsd: Number(row.total_reserved.toFixed(6)),
      totalSettledUsd: Number(row.total_settled.toFixed(6)),
      activeUnsettledUsd: Number(row.active_unsettled.toFixed(6)),
      committedUsd,
      reservationCount: row.reservation_count,
      unsettledReservationCount: row.unsettled_count,
    };
  }

  // --- Shift Runs, Heartbeats, Quarantine, Worker Leases & Events ---

  upsertShiftRun(record: ShiftRunRecord): void {
    this.withImmediateTx(() => {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO shift_runs
           (shift_id, repo_root, state_dir, status, stop_reason, started_at, deadline_at, ended_at,
            duration_ms, budget_cap_usd, per_session_cap_usd, pacing_waits_count, total_pacing_wait_ms,
            provider_cap_count, last_provider_cap_reason, last_provider_cap_at, tasks_attempted,
            tasks_verified, tasks_rejected, tasks_reused_pr, resume_count, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.shiftId,
          record.repoRoot,
          record.stateDir,
          record.status,
          record.stopReason,
          record.startedAt,
          record.deadlineAt,
          record.endedAt,
          record.durationMs,
          record.budgetCapUsd,
          record.perSessionCapUsd,
          record.pacingWaitsCount,
          record.totalPacingWaitMs,
          record.providerCapCount,
          record.lastProviderCapReason,
          record.lastProviderCapAt,
          record.tasksAttempted,
          record.tasksVerified,
          record.tasksRejected,
          record.tasksReusedPr,
          record.resumeCount,
          record.updatedAt,
        );
    });
  }

  private mapShiftRunRow(r: Record<string, unknown>): ShiftRunRecord {
    return {
      shiftId: String(r.shift_id),
      repoRoot: String(r.repo_root),
      stateDir: String(r.state_dir),
      status: String(r.status) as ShiftStatus,
      stopReason: r.stop_reason === null ? null : String(r.stop_reason),
      startedAt: String(r.started_at),
      deadlineAt: String(r.deadline_at),
      endedAt: r.ended_at === null ? null : String(r.ended_at),
      durationMs: Number(r.duration_ms),
      budgetCapUsd: Number(r.budget_cap_usd),
      perSessionCapUsd: Number(r.per_session_cap_usd),
      pacingWaitsCount: Number(r.pacing_waits_count),
      totalPacingWaitMs: Number(r.total_pacing_wait_ms),
      providerCapCount: Number(r.provider_cap_count),
      lastProviderCapReason:
        r.last_provider_cap_reason === null ? null : String(r.last_provider_cap_reason),
      lastProviderCapAt: r.last_provider_cap_at === null ? null : String(r.last_provider_cap_at),
      tasksAttempted: Number(r.tasks_attempted),
      tasksVerified: Number(r.tasks_verified),
      tasksRejected: Number(r.tasks_rejected),
      tasksReusedPr: Number(r.tasks_reused_pr),
      resumeCount: Number(r.resume_count),
      updatedAt: String(r.updated_at),
    };
  }

  getShiftRun(shiftId: string): ShiftRunRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM shift_runs WHERE shift_id = ?')
      .get(shiftId) as Record<string, unknown> | undefined;
    return row ? this.mapShiftRunRow(row) : undefined;
  }

  getLatestShiftRun(): ShiftRunRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM shift_runs ORDER BY started_at DESC LIMIT 1')
      .get() as Record<string, unknown> | undefined;
    return row ? this.mapShiftRunRow(row) : undefined;
  }

  getActiveShiftRun(): ShiftRunRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM shift_runs
         WHERE status IN ('running', 'interrupted')
         ORDER BY started_at DESC LIMIT 1`,
      )
      .get() as Record<string, unknown> | undefined;
    return row ? this.mapShiftRunRow(row) : undefined;
  }

  recordShiftHeartbeat(hb: ShiftHeartbeatRecord): void {
    this.withImmediateTx(() => {
      this.db
        .prepare(
          `INSERT INTO shift_heartbeats
           (shift_id, pid, status, phase, active_run_id, active_finding_id, committed_usd,
            remaining_usd, paced_allowance_usd, next_launch_at, detail, heartbeat_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          hb.shiftId,
          hb.pid,
          hb.status,
          hb.phase,
          hb.activeRunId,
          hb.activeFindingId,
          hb.committedUsd,
          hb.remainingUsd,
          hb.pacedAllowanceUsd,
          hb.nextLaunchAt,
          hb.detail,
          hb.heartbeatAt,
        );
    });
  }

  getLatestShiftHeartbeat(shiftId?: string): ShiftHeartbeatRecord | undefined {
    const stmt = shiftId
      ? this.db.prepare(
          'SELECT * FROM shift_heartbeats WHERE shift_id = ? ORDER BY id DESC LIMIT 1',
        )
      : this.db.prepare('SELECT * FROM shift_heartbeats ORDER BY id DESC LIMIT 1');
    const row = (shiftId ? stmt.get(shiftId) : stmt.get()) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      shiftId: String(row.shift_id),
      pid: Number(row.pid),
      status: String(row.status) as ShiftStatus,
      phase: String(row.phase) as ShiftPhase,
      activeRunId: row.active_run_id === null ? null : String(row.active_run_id),
      activeFindingId: row.active_finding_id === null ? null : String(row.active_finding_id),
      committedUsd: Number(row.committed_usd),
      remainingUsd: Number(row.remaining_usd),
      pacedAllowanceUsd: Number(row.paced_allowance_usd),
      nextLaunchAt: row.next_launch_at === null ? null : String(row.next_launch_at),
      detail: row.detail === null ? null : String(row.detail),
      heartbeatAt: String(row.heartbeat_at),
    };
  }

  listShiftHeartbeats(shiftId: string, limit = 100): ShiftHeartbeatRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM shift_heartbeats WHERE shift_id = ? ORDER BY id DESC LIMIT ?')
      .all(shiftId, limit) as Record<string, unknown>[];
    return rows.map((row) => ({
      shiftId: String(row.shift_id),
      pid: Number(row.pid),
      status: String(row.status) as ShiftStatus,
      phase: String(row.phase) as ShiftPhase,
      activeRunId: row.active_run_id === null ? null : String(row.active_run_id),
      activeFindingId: row.active_finding_id === null ? null : String(row.active_finding_id),
      committedUsd: Number(row.committed_usd),
      remainingUsd: Number(row.remaining_usd),
      pacedAllowanceUsd: Number(row.paced_allowance_usd),
      nextLaunchAt: row.next_launch_at === null ? null : String(row.next_launch_at),
      detail: row.detail === null ? null : String(row.detail),
      heartbeatAt: String(row.heartbeat_at),
    }));
  }

  upsertTaskState(record: TaskStateRecord): void {
    this.withImmediateTx(() => {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO task_states
           (finding_key, finding_id, rule_id, file, symbol, status, failure_count, consecutive_failures,
            last_error, last_failure_category, next_eligible_at, quarantined_at, quarantine_reason,
            last_run_id, pr_number, pr_url, branch_name, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.findingKey,
          record.findingId,
          record.ruleId,
          record.file,
          record.symbol,
          record.status,
          record.failureCount,
          record.consecutiveFailures,
          record.lastError,
          record.lastFailureCategory,
          record.nextEligibleAt,
          record.quarantinedAt,
          record.quarantineReason,
          record.lastRunId,
          record.prNumber,
          record.prUrl,
          record.branchName,
          record.updatedAt,
        );
    });
  }

  private mapTaskStateRow(r: Record<string, unknown>): TaskStateRecord {
    return {
      findingKey: String(r.finding_key),
      findingId: String(r.finding_id),
      ruleId: String(r.rule_id),
      file: String(r.file),
      symbol: String(r.symbol),
      status: String(r.status) as TaskStateStatus,
      failureCount: Number(r.failure_count),
      consecutiveFailures: Number(r.consecutive_failures),
      lastError: r.last_error === null ? null : String(r.last_error),
      lastFailureCategory:
        r.last_failure_category === null ? null : String(r.last_failure_category),
      nextEligibleAt: r.next_eligible_at === null ? null : String(r.next_eligible_at),
      quarantinedAt: r.quarantined_at === null ? null : String(r.quarantined_at),
      quarantineReason: r.quarantine_reason === null ? null : String(r.quarantine_reason),
      lastRunId: r.last_run_id === null ? null : String(r.last_run_id),
      prNumber: r.pr_number === null ? null : Number(r.pr_number),
      prUrl: r.pr_url === null ? null : String(r.pr_url),
      branchName: r.branch_name === null ? null : String(r.branch_name),
      updatedAt: String(r.updated_at),
    };
  }

  getTaskState(findingKey: string): TaskStateRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM task_states WHERE finding_key = ?')
      .get(findingKey) as Record<string, unknown> | undefined;
    return row ? this.mapTaskStateRow(row) : undefined;
  }

  listTaskStates(): TaskStateRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM task_states ORDER BY updated_at DESC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapTaskStateRow(r));
  }

  recordWorkerLease(pid: number, runId: string): ActiveWorkerLeaseRecord {
    return this.withImmediateTx(() => {
      const leaseId = `lease_${crypto.randomUUID().replaceAll('-', '').slice(0, 14)}`;
      const startedAt = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO active_worker_leases (lease_id, pid, run_id, started_at, released_at)
           VALUES (?, ?, ?, ?, NULL)`,
        )
        .run(leaseId, pid, runId, startedAt);
      return { leaseId, pid, runId, startedAt, releasedAt: null };
    });
  }

  releaseWorkerLeaseByPid(pid: number): number {
    return this.withImmediateTx(() => {
      const now = new Date().toISOString();
      const info = this.db
        .prepare('UPDATE active_worker_leases SET released_at = ? WHERE pid = ? AND released_at IS NULL')
        .run(now, pid);
      return Number(info.changes);
    });
  }

  listUnreleasedWorkerLeases(): ActiveWorkerLeaseRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM active_worker_leases WHERE released_at IS NULL ORDER BY started_at ASC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => ({
      leaseId: String(r.lease_id),
      pid: Number(r.pid),
      runId: String(r.run_id),
      startedAt: String(r.started_at),
      releasedAt: null,
    }));
  }

  recordShiftEvent(input: {
    readonly shiftId: string;
    readonly eventType: string;
    readonly runId?: string | null;
    readonly findingId?: string | null;
    readonly detail: string;
    readonly metadata?: Record<string, unknown> | null;
  }): ShiftEventRecord {
    return this.withImmediateTx(() => {
      const eventId = `ev_${crypto.randomUUID().replaceAll('-', '').slice(0, 14)}`;
      const createdAt = new Date().toISOString();
      const metadataJson = input.metadata ? JSON.stringify(input.metadata) : null;
      this.db
        .prepare(
          `INSERT INTO shift_events
           (event_id, shift_id, event_type, run_id, finding_id, detail, metadata_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          eventId,
          input.shiftId,
          input.eventType,
          input.runId ?? null,
          input.findingId ?? null,
          input.detail,
          metadataJson,
          createdAt,
        );
      return {
        eventId,
        shiftId: input.shiftId,
        eventType: input.eventType,
        runId: input.runId ?? null,
        findingId: input.findingId ?? null,
        detail: input.detail,
        metadataJson,
        createdAt,
      };
    });
  }

  listShiftEvents(shiftId?: string): ShiftEventRecord[] {
    const stmt = shiftId
      ? this.db.prepare('SELECT * FROM shift_events WHERE shift_id = ? ORDER BY created_at ASC')
      : this.db.prepare('SELECT * FROM shift_events ORDER BY created_at ASC');
    const rows = (shiftId ? stmt.all(shiftId) : stmt.all()) as Record<string, unknown>[];
    return rows.map((r) => ({
      eventId: String(r.event_id),
      shiftId: String(r.shift_id),
      eventType: String(r.event_type),
      runId: r.run_id === null ? null : String(r.run_id),
      findingId: r.finding_id === null ? null : String(r.finding_id),
      detail: String(r.detail),
      metadataJson: r.metadata_json === null ? null : String(r.metadata_json),
      createdAt: String(r.created_at),
    }));
  }

  saveFlakyDiagnosis(record: FlakyDiagnosisRecord): void {
    this.withImmediateTx(() => {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO flaky_diagnoses
           (diagnosis_id, run_id, suite_file, base_commit, classification, root_cause_location, repair_eligible, diagnosis_only, payload_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.diagnosisId,
          record.runId,
          record.suiteFile,
          record.baseCommit,
          record.classification,
          record.rootCauseLocation,
          record.repairEligible ? 1 : 0,
          record.diagnosisOnly ? 1 : 0,
          JSON.stringify(record),
          record.createdAt,
        );
    });
  }

  listFlakyDiagnoses(): FlakyDiagnosisRecord[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM flaky_diagnoses ORDER BY created_at DESC')
      .all() as { payload_json: string }[];
    return rows.map((r) => JSON.parse(r.payload_json) as FlakyDiagnosisRecord);
  }

  // --- Drift lane ---

  /**
   * Atomically records a drift outcome and advances the per-PR cursor. Idempotent on
   * (pr, pr head, upstream commit): an existing row is returned unchanged.
   */
  recordDriftOutcome(record: DriftOutcomeRecord): { record: DriftOutcomeRecord; inserted: boolean } {
    if (record.claimsBehavioralReplay && record.evidenceKind !== 'behavioral_replay') {
      throw new Error(
        `Drift record for evidence kind ${record.evidenceKind} must not claim behavioral replay.`,
      );
    }
    return this.withImmediateTx(() => {
      const res = this.db
        .prepare(
          `INSERT OR IGNORE INTO drift_outcomes
           (pr_id, pr_head, upstream_commit, outcome, evidence_kind, payload_json, checked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.prId,
          record.prHead,
          record.upstreamCommit,
          record.outcome,
          record.evidenceKind,
          JSON.stringify(record),
          record.checkedAt,
        );
      this.db
        .prepare(
          `INSERT INTO drift_cursors (pr_id, pr_head, last_commit, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(pr_id, pr_head) DO UPDATE SET last_commit = excluded.last_commit, updated_at = excluded.updated_at`,
        )
        .run(record.prId, record.prHead, record.upstreamCommit, record.checkedAt);
      const existing = this.getDriftOutcome(record.prId, record.prHead, record.upstreamCommit);
      return { record: existing ?? record, inserted: Number(res.changes) > 0 };
    });
  }

  getDriftOutcome(prId: string, prHead: string, upstreamCommit: string): DriftOutcomeRecord | null {
    const row = this.db
      .prepare(
        'SELECT payload_json FROM drift_outcomes WHERE pr_id = ? AND pr_head = ? AND upstream_commit = ?',
      )
      .get(prId, prHead, upstreamCommit) as { payload_json: string } | undefined;
    return row ? (JSON.parse(row.payload_json) as DriftOutcomeRecord) : null;
  }

  listDriftOutcomes(prId?: string): DriftOutcomeRecord[] {
    const rows = (
      prId === undefined
        ? this.db.prepare('SELECT payload_json FROM drift_outcomes ORDER BY rowid ASC').all()
        : this.db
            .prepare('SELECT payload_json FROM drift_outcomes WHERE pr_id = ? ORDER BY rowid ASC')
            .all(prId)
    ) as { payload_json: string }[];
    return rows.map((r) => JSON.parse(r.payload_json) as DriftOutcomeRecord);
  }

  getDriftCursor(prId: string, prHead: string): DriftCursorRecord | null {
    const row = this.db
      .prepare('SELECT * FROM drift_cursors WHERE pr_id = ? AND pr_head = ?')
      .get(prId, prHead) as Record<string, unknown> | undefined;
    return row
      ? {
          prId: String(row.pr_id),
          prHead: String(row.pr_head),
          lastCommit: String(row.last_commit),
          updatedAt: String(row.updated_at),
        }
      : null;
  }

  close(): void {
    this.db.close();
  }
}
