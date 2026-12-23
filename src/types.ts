export const VERIFIER_VERSION = 'nightwatch-replay/0.3.0' as const;

export type EvidenceKind = 'behavioral_replay' | 'static_recheck' | 'rerun_statistics';

export type WorkLane = 'sonar_public_test' | 'lane_a_additive_test' | 'lane_b_flaky_test';

export type AdditiveTestExpectedBehaviorSource =
  | 'documented_contract'
  | 'consumer_contract'
  | 'type_contract'
  | 'sonar_rule_semantics'
  | 'base_non_defect_behavior';

export interface IndependentBehaviorSourceRef {
  readonly kind: 'documented_contract' | 'consumer_contract';
  readonly reference: string;
  readonly statement: string;
}

export type AdditiveTestAuthoringMethod =
  | 'template_generated'
  | 'tirion_authored'
  | 'human_authored'
  | 'developer_agent_authored';

export type BaseDefectFailureKind =
  | 'assertion'
  | 'import_error'
  | 'timeout'
  | 'environment_error'
  | 'no_failure'
  | 'other_error';

export interface AdditiveTestValidationResult {
  readonly passed: boolean;
  readonly negativeControlPassed: boolean;
  readonly negativeControlDetail: string;
  readonly baseDefectFailed: boolean;
  readonly baseDefectFailureKind: BaseDefectFailureKind;
  readonly baseDefectDetail: string;
  readonly sourceTextReadDetected: boolean;
  readonly sourceTextReadMatches: readonly string[];
  readonly coverageConfirmed: boolean;
  readonly coverageLineHits: number | null;
  readonly coverageDetail: string;
  readonly rejectionReason: string | null;
  readonly validatedAt: string;
}

export interface AdditiveTestProvenance {
  readonly lane: 'lane_a_additive_test';
  readonly authoringMethod: AdditiveTestAuthoringMethod;
  readonly templateId?: string | null;
  readonly templateVersion?: string | null;
  readonly authorName?: string | null;
  readonly authoringSessionId: string | null;
  readonly authoringCostUsd: number;
  readonly expectedBehaviorSources: readonly AdditiveTestExpectedBehaviorSource[];
  readonly expectedBehaviorRationale: string;
  readonly independentBehaviorSource?: IndependentBehaviorSourceRef | null;
  readonly expectedBehaviorSufficient?: boolean;
  readonly commitToPr: boolean;
  readonly prTestOmittedReason?: string | null;
  readonly targetFile: string;
  readonly targetSymbol: string;
  readonly flaggedLines: readonly number[];
  readonly proposedPrTestPath: string;
  readonly frozenTestPath: string;
  readonly frozenTestSha256: string;
  readonly testLineCount: number;
  readonly validation: AdditiveTestValidationResult;
  readonly authoredAt: string;
}

export type FlakyClassification =
  | 'flaky'
  | 'consistently_passing'
  | 'consistently_failing'
  | 'inconclusive';

export type FlakyRootCauseLocation =
  | 'source_code'
  | 'test_setup'
  | 'existing_test_file'
  | 'external_environment'
  | 'unknown';

export interface FlakyStatisticalRule {
  readonly ruleName: string;
  readonly description: string;
  readonly minFailures: number;
  readonly minPasses: number;
  readonly confidenceLevel: number;
}

export interface FlakyRerunTrial {
  readonly runIndex: number;
  readonly tz: string;
  readonly shuffleSeed: number | null;
  readonly passed: boolean;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly failingTests: readonly string[];
  readonly failingAssertions: readonly string[];
  readonly errorExcerpt: string | null;
}

export interface FlakyTzVariantResult {
  readonly tz: string;
  readonly passed: boolean;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly failingTests: readonly string[];
  readonly failingAssertions: readonly string[];
}

export interface FlakyDetectionResult {
  readonly suiteFile: string;
  readonly repoRoot: string;
  readonly baseCommit: string;
  readonly tz: string;
  readonly tzVariantsChecked: readonly string[];
  readonly runs: number;
  readonly passedRuns: number;
  readonly failedRuns: number;
  readonly flakeRate: number;
  readonly wilsonCi95: readonly [number, number];
  readonly classification: FlakyClassification;
  readonly statisticalRule: FlakyStatisticalRule;
  readonly failingTestNames: readonly string[];
  readonly failingAssertions: readonly string[];
  readonly meanDurationMs: number;
  readonly minDurationMs: number;
  readonly maxDurationMs: number;
  readonly trials: readonly FlakyRerunTrial[];
  readonly tzVariantResults: readonly FlakyTzVariantResult[];
  readonly detectedAt: string;
}

export interface FlakyDiagnosisResult {
  readonly suiteFile: string;
  readonly classification: FlakyClassification;
  readonly rootCauseLocation: FlakyRootCauseLocation;
  readonly repairEligible: boolean;
  readonly targetSourceFiles: readonly string[];
  readonly failingAssertions: readonly string[];
  readonly sharedStateSignals: readonly string[];
  readonly timerSignals: readonly string[];
  readonly orderDependenceChecked: boolean;
  readonly orderDependenceObserved: boolean;
  readonly orderDependenceDetail: string;
  readonly environmentDependenceDetail: string;
  readonly summary: string;
  readonly recommendedAction: 'tirion_repair' | 'diagnosis_only_human_review' | 'no_action';
  readonly diagnosedAt: string;
}

export interface RerunStatisticsEvidence {
  readonly evidenceKind: 'rerun_statistics';
  /** Omitted by legacy receipts, which always measured UTC. */
  readonly timezone?: string;
  readonly suiteFile: string;
  readonly baseRuns: number;
  readonly baseFailures: number;
  readonly baseFlakeRate: number;
  readonly baseWilsonCi95: readonly [number, number];
  readonly candidateRuns: number;
  readonly candidateFailures: number;
  readonly candidateFlakeRate: number | null;
  readonly confidenceLevel: number;
  readonly zeroFailureUpperBound95: number | null;
  readonly pValueUnderBaseRate: number | null;
  readonly confidenceReduction: number | null;
  readonly diagnosisOnly: boolean;
  readonly diagnosis: FlakyDiagnosisResult;
  readonly statisticalRule: FlakyStatisticalRule;
}

export interface FlakyDiagnosisRecord {
  readonly diagnosisId: string;
  readonly runId: string;
  readonly suiteFile: string;
  readonly baseCommit: string;
  readonly classification: FlakyClassification;
  readonly rootCauseLocation: FlakyRootCauseLocation;
  readonly repairEligible: boolean;
  readonly diagnosisOnly: boolean;
  readonly evidenceKind: 'rerun_statistics';
  readonly rerunStatistics: RerunStatisticsEvidence;
  readonly diagnosisMarkdownPath: string | null;
  readonly createdAt: string;
}

export type MinimizationStatus = 'minimized' | 'not_applicable';

export type S8786ProbeMode = 'target_function' | 'extracted_regex';

export interface S8786SizeMeasurement {
  readonly inputLength: number;
  readonly medianMs: number;
  readonly runsMs: readonly number[];
  readonly threw?: boolean;
}

export interface S8786GrowthResult {
  readonly probeMode: S8786ProbeMode;
  readonly targetLabel: string;
  readonly regexLiteral: string;
  readonly inputTemplate: string;
  readonly ladderKind: 'exponential' | 'polynomial';
  readonly measurements: readonly S8786SizeMeasurement[];
  readonly growthRatios: readonly number[];
  readonly medianGrowthRatio: number;
  readonly superLinear: boolean;
  readonly timedOut: boolean;
  readonly reason: string;
}

export interface S8786DifferentialBenchmark {
  readonly reproduced: boolean;
  readonly evidenceKind: EvidenceKind;
  readonly probeMode: S8786ProbeMode;
  readonly targetLabel: string;
  readonly regexLiteral: string;
  readonly inputTemplate: string;
  readonly base: S8786GrowthResult;
  readonly candidate: S8786GrowthResult | null;
  readonly candidateRegexRemoved: boolean;
  readonly summary: string;
}

export type FindingSource = 'sonarcloud' | 'local_static';

export type PublishTargetMode = 'local' | 'github';

export type PipelineStage =
  | 'analyzed'
  | 'evidence_frozen'
  | 'worktree_prepared'
  | 'repaired'
  | 'verified'
  | 'pr_staged'
  | 'sonar_evaluated'
  | 'receipt_bound'
  | 'report_rendered';

export const PIPELINE_STAGE_ORDER: readonly PipelineStage[] = [
  'analyzed',
  'evidence_frozen',
  'worktree_prepared',
  'repaired',
  'verified',
  'pr_staged',
  'sonar_evaluated',
  'receipt_bound',
  'report_rendered',
] as const;

export interface TimezoneFixtureAudit {
  readonly file: string;
  readonly line: number;
  readonly fixtureExpression: string;
  readonly targetFunction: string;
  readonly hostTimezoneChecked: string;
  readonly kolkataInstantIso: string;
  readonly kolkataLosAngelesLocalDate: string;
  readonly utcInstantIso: string;
  readonly utcLosAngelesLocalDate: string;
  readonly productionCodeCorrect: boolean;
  readonly classification: 'test_fixture_tz_bug';
  readonly recommendedProtectedTestTz: 'UTC';
  readonly rationale: string;
}

export interface PublicTestCoverageEntry {
  readonly testFile: string;
  readonly importsTarget: boolean;
  readonly matchedSymbols: readonly string[];
  readonly describeBlocks: readonly string[];
  readonly testCases: readonly {
    readonly name: string;
    readonly line: number;
    readonly mentionsTargetSymbol: boolean;
  }[];
}

export interface StaticFinding {
  readonly findingId: string;
  readonly ruleId: string;
  readonly severity: 'high' | 'medium' | 'low';
  readonly file: string;
  readonly symbol: string;
  readonly line: number;
  readonly column: number;
  readonly title: string;
  readonly summary: string;
  readonly evidenceSnippet: string;
  readonly rootCause: string;
  readonly expectedContract: string;
  readonly fingerprint: string;
  // Extended Milestone 2 fields
  readonly source?: FindingSource;
  readonly sonarIssueKey?: string;
  readonly relatedSonarIssueKeys?: readonly string[];
  readonly sonarLines?: readonly number[];
  readonly bugTarget?: import('./sonar-bug-target.js').BugTarget;
  readonly sonarProjectKey?: string;
  readonly sonarIssueUrl?: string;
  readonly sonarType?: string;
  readonly sonarSeverity?: string;
  readonly targetTestFile?: string;
  readonly workLane?: WorkLane;
  readonly additiveTestProvenance?: AdditiveTestProvenance;
  readonly flakyDetection?: FlakyDetectionResult;
  readonly flakyDiagnosis?: FlakyDiagnosisResult;
}

export interface SonarRawIssue {
  readonly key: string;
  readonly rule: string;
  readonly severity: string;
  readonly component: string;
  readonly project: string;
  readonly line?: number;
  readonly textRange?: { startLine: number; endLine: number; startOffset: number; endOffset: number };
  readonly message: string;
  readonly type: string;
  readonly status: string;
}

export type SonarSkipReasonCode =
  | 'security_or_hotspot'
  | 'sensitive_file'
  | 'test_file'
  | 'non_source_or_script'
  | 'unsupported_rule'
  | 'filtered_by_preference'
  | 'missing_local_file'
  | 'missing_public_test'
  | 'unlocatable_bug_target';

export type ReplayOracleKind = 'behavioral_minimized' | 'static_plus_public_test' | 'static_recheck';

export interface SonarRankedIssue {
  readonly rank: number;
  readonly key: string;
  readonly rule: string;
  readonly type: string;
  readonly severity: string;
  readonly file: string;
  readonly line: number | null;
  readonly symbol: string | null;
  readonly message: string;
  readonly replayable: boolean;
  readonly replayOracleKind: ReplayOracleKind | null;
  readonly score: number;
  readonly scoreBreakdown: string;
  readonly skipReasonCode: SonarSkipReasonCode | null;
  readonly skipReason: string | null;
  readonly publicTestFile: string | null;
  readonly frameworkCoupled: boolean;
  readonly candidateFindingId: string | null;
  readonly sonarIssueUrl: string;
}

export interface SonarScoutRejectionCounts {
  securityOrHotspot: number;
  sensitiveFile: number;
  nonSourceOrScript: number;
  unsupportedRule: number;
  missingPublicTest: number;
}

export interface SonarScoutCandidate {
  readonly finding: StaticFinding;
  readonly issueCount: number;
  readonly score: number;
  readonly scoreBreakdown: string;
  readonly publicTestFile: string;
}

export interface SonarScoutReport {
  readonly hostUrl: string;
  readonly projectKey: string;
  readonly branch: string;
  readonly analyzedBranchSha: string | null;
  readonly fetchedAt: string;
  readonly totalOpenIssues: number;
  readonly replayableIssuesCount?: number;
  readonly skippedIssuesCount?: number;
  readonly skipReasonBreakdown?: Readonly<Record<string, number>>;
  readonly rankedIssues?: readonly SonarRankedIssue[];
  readonly rejected: SonarScoutRejectionCounts;
  readonly eligibleCandidates: readonly SonarScoutCandidate[];
  readonly laneACandidates?: readonly SonarScoutCandidate[];
  readonly selectedCandidate: SonarScoutCandidate;
}

export interface SonarFullRankingReport {
  readonly hostUrl: string;
  readonly projectKey: string;
  readonly branch: string;
  readonly analyzedBranchSha: string | null;
  readonly fetchedAt: string;
  readonly totalOpenIssues: number;
  readonly replayableIssuesCount: number;
  readonly skippedIssuesCount: number;
  readonly skipReasonBreakdown: Readonly<Record<string, number>>;
  readonly rejected: SonarScoutRejectionCounts;
  readonly eligibleCandidates: readonly SonarScoutCandidate[];
  readonly laneACandidates?: readonly SonarScoutCandidate[];
  readonly selectedCandidate: SonarScoutCandidate | null;
  readonly rankedIssues: readonly SonarRankedIssue[];
}

export interface MinimizationStep {
  readonly step: number;
  readonly candidateInput: string;
  readonly failedOracle: boolean;
  readonly pathHit: boolean;
  readonly summary: string;
}

export interface MinimizationProvenance {
  readonly status?: MinimizationStatus;
  readonly notApplicableReason?: string | null;
  readonly strategy:
    | 'binary_search_numeric_boundary'
    | 's8786_superlinear_growth'
    | 'ddmin_array'
    | 'binary_search_span_ms'
    | 'not_applicable';
  readonly probeMode?: S8786ProbeMode | null;
  readonly s8786Growth?: S8786GrowthResult | null;
  readonly findingId: string;
  readonly ruleId: string;
  readonly targetFile: string;
  readonly symbol: string;
  readonly seedInput: string;
  readonly minimalInput: string;
  readonly minimalBoundaryNeighbor: string | null;
  readonly evaluationsCount: number;
  readonly steps: readonly MinimizationStep[];
  readonly pathConfirmed: boolean;
  readonly pathLinesHit: readonly number[];
  readonly oracleDescription: string;
  readonly baseObservedFailure: string;
  readonly expectedOracleContract: string;
  readonly durationMs: number;
  readonly minimizedAt: string;
}

export interface LiveV8CoverageEvidence {
  readonly available: boolean;
  readonly targetFile: string;
  readonly findingLine: number;
  readonly lineHits: number | null;
  readonly statementHitsAtLine: number | null;
  readonly coveredStatements: number;
  readonly totalStatements: number;
  readonly reportsDirectory: string;
  readonly detail: string;
}

export interface AnalysisResult {
  readonly repoRoot: string;
  readonly baseCommit: string;
  readonly analyzedAt: string;
  readonly timezoneAudit?: TimezoneFixtureAudit;
  readonly findings: readonly StaticFinding[];
  readonly selectedFinding: StaticFinding;
  readonly publicTestCoverage: readonly PublicTestCoverageEntry[];
  readonly liveV8Coverage?: LiveV8CoverageEvidence;
  readonly source?: FindingSource;
  readonly sonarScout?: SonarScoutReport;
}

export interface FrozenEvidenceBundle {
  readonly bundleId: string;
  readonly runId: string;
  readonly findingId: string;
  readonly evidenceKind?: EvidenceKind;
  readonly repoRoot: string;
  readonly baseCommit: string;
  readonly evidenceDir: string;
  readonly reproTestPath: string;
  readonly findingJsonPath: string;
  readonly manifestPath: string;
  readonly evidenceSha256: string;
  readonly files: readonly {
    readonly relativePath: string;
    readonly sha256: string;
    readonly bytes: number;
  }[];
  readonly frozenAt: string;
  readonly workLane?: WorkLane;
  readonly minimizationJsonPath?: string;
  readonly minimization?: MinimizationProvenance;
  readonly additiveTestProvenance?: AdditiveTestProvenance;
  readonly rerunStatistics?: RerunStatisticsEvidence;
}

export interface ProtectedTestSnapshot {
  readonly worktreeDir: string;
  readonly capturedAt: string;
  readonly files: Readonly<Record<string, string>>; // relative posix path -> sha256
  readonly digest: string;
}

export interface ProtectedTestAudit {
  readonly passed: boolean;
  readonly preExistingCount: number;
  readonly modifiedFiles: readonly string[];
  readonly deletedFiles: readonly string[];
  readonly additiveTestFiles: readonly string[];
  readonly snapshotDigest: string;
}

export interface SpendReservation {
  readonly reservationId: string;
  readonly runId: string;
  readonly attemptIndex: number;
  readonly reservedUsd: number;
  readonly settledUsd: number | null;
  readonly status: 'reserved' | 'settled' | 'released' | 'failed';
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TirionUsageMetrics {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly estimatedUsd: number;
  readonly estimatedUsdMicros: number;
  readonly modelSteps: number;
  readonly toolCalls: number;
  readonly provider: string;
  readonly model: string;
  readonly sandboxDegraded: boolean;
  readonly approvalBypass: boolean;
}

export interface RepairAttemptRecord {
  readonly attemptIndex: number;
  readonly reservationId: string;
  readonly tirionSessionId: string | null;
  readonly status: 'succeeded' | 'failed' | 'timeout' | 'aborted' | 'policy_blocked';
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly usage: TirionUsageMetrics | null;
  readonly worktreeHead: string | null;
  readonly changedFiles: readonly string[];
  readonly errorSummary: string | null;
  readonly resultJsonPath: string | null;
  readonly startedAt: string;
  readonly endedAt: string;
}

export interface RepairOutcome {
  readonly succeeded: boolean;
  readonly baseCommit: string;
  readonly headCommit: string | null;
  readonly branchName: string;
  readonly worktreeDir: string;
  readonly patchSha256: string | null;
  readonly diffStat: string;
  readonly attempts: readonly RepairAttemptRecord[];
  readonly totalCostUsd: number;
  readonly protectedTestsAudit: ProtectedTestAudit;
}

export interface ReplayCheckResult {
  readonly commit: string;
  readonly role: 'base' | 'head';
  readonly independentEvidencePassed: boolean;
  readonly independentEvidenceExitCode: number;
  readonly independentEvidenceOutput: string;
  readonly compilerObservation?: import('./sonar-compiler.js').CompilerObservation;
  /** True only when the outcome is `pass`. `not_run` is false here; read `publicTestsOutcome` (or `publicOutcome()`). */
  readonly publicTestsPassed: boolean;
  /** Tri-state outcome. Absent on rows written before the honesty fix; `publicOutcome()` reads those. */
  readonly publicTestsOutcome?: 'pass' | 'fail' | 'not_run';
  readonly publicTestsNotRunReason?: string;
  readonly publicTestsExitCode: number;
  readonly publicTestsSummary: string;
  readonly additiveTestsRun: readonly string[];
  readonly additiveTestsPassed: boolean;
  readonly additiveTestsOutcome?: 'pass' | 'fail' | 'not_run';
  readonly additiveTestsOutput: string;
  readonly durationMs: number;
  readonly executedAt: string;
}

export interface DifferentialReplayResult {
  readonly replayId: string;
  readonly runId: string;
  readonly verifierVersion: string;
  readonly evidenceKind?: EvidenceKind;
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly evidenceSha256: string;
  readonly base: ReplayCheckResult;
  readonly head: ReplayCheckResult;
  readonly typeScriptCheck?: import('./sonar-compiler.js').CompilerComparison;
  readonly differentialVerdict: 'fixed' | 'unfixed' | 'not_reproduced_on_base' | 'regressed' | 'integrity_failed';
  readonly protectedTestsAudit: ProtectedTestAudit;
  readonly workLane?: WorkLane;
  readonly additiveTestProvenance?: AdditiveTestProvenance;
  readonly rerunStatistics?: RerunStatisticsEvidence;
  readonly executedAt: string;
}

export interface SonarGateResult {
  readonly status: 'passed' | 'failed' | 'unavailable' | 'not_checked';
  readonly graphAvailable: boolean;
  readonly commitBound: boolean;
  readonly expectedHeadCommit: string | null;
  readonly analyzedCommitSha: string | null;
  readonly hostUrl: string | null;
  readonly projectKey: string | null;
  readonly pullRequestKey: string | null;
  readonly qualityGateStatus: string | null;
  readonly reason: string;
  readonly recommendedPrState: 'ready' | 'draft';
  readonly checkedAt: string;
  readonly newIssuesCount?: number | null;
  readonly targetIssueResolved?: boolean | null;
  readonly analysisDate?: string | null;
}

export interface PrCandidateRecord {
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
  readonly createdNew: boolean;
  readonly publishMode: 'local_staged' | 'github_draft_pr';
  readonly prNumber?: number | null;
  readonly prUrl?: string | null;
  readonly repoFullName?: string | null;
  readonly reconciled?: boolean;
  readonly createdAt: string;
}

export interface CommitBoundReceipt {
  readonly receiptId: string;
  readonly schemaVersion: 1;
  readonly verifierVersion: string;
  readonly evidenceKind?: EvidenceKind;
  readonly runId: string;
  readonly omegaRunId: string;
  readonly omegaProofReceiptId: string;
  readonly findingId: string;
  readonly findingFingerprint: string;
  readonly repoRoot: string;
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly evidenceBundleId: string;
  readonly evidenceSha256: string;
  readonly patchSha256: string;
  readonly protectedTestsDigest: string;
  readonly protectedTestsPreserved: boolean;
  readonly additiveTestFiles: readonly string[];
  readonly differentialVerdict: DifferentialReplayResult['differentialVerdict'];
  readonly baseReproducedDefect: boolean;
  readonly headFixedDefect: boolean;
  readonly headPublicTestsPassed: boolean;
  /** Tri-state outcome; absent on receipts written before the honesty fix (read with `receiptPublicOutcome`). */
  readonly headPublicTestsOutcome?: 'pass' | 'fail' | 'not_run';
  readonly sonarGate: SonarGateResult;
  readonly prState: 'draft' | 'ready';
  readonly prIdempotencyKey: string;
  readonly spendSummary: {
    readonly maxBudgetUsd: number;
    readonly totalReservedUsd: number;
    readonly totalSettledUsd: number;
    readonly attemptsUsed: number;
    readonly maxAttempts: number;
  };
  readonly issuedAt: string;
  readonly workLane?: WorkLane;
  readonly additiveTestProvenance?: AdditiveTestProvenance;
  readonly rerunStatistics?: RerunStatisticsEvidence;
  readonly diagnosisOnly?: boolean;
  readonly isFixtureRepair?: boolean;
  readonly receiptDigest: string;
}

export interface PipelineConfig {
  readonly repoRoot: string;
  readonly stateDir: string;
  readonly runId?: string;
  readonly maxBudgetUsd?: number;
  readonly perAttemptReserveUsd?: number;
  readonly maxAttempts?: number;
  readonly maxModelRequests?: number;
  readonly attemptTimeoutSec?: number;
  readonly tirionModel?: string;
  readonly tirionProviderProfile?: string;
  readonly sonarHostUrl?: string;
  readonly sonarProjectKey?: string;
  readonly sonarToken?: string;
  /** Optional test hook: pause/crash right after a specific stage completes (used in kill/resume tests). */
  readonly stopAfterStage?: PipelineStage;
  /** Optional test hook: delay ms inside a stage (for real external SIGKILL tests). */
  readonly stageDelayMs?: Partial<Record<PipelineStage, number>>;
  /** Optional custom repair driver for deterministic unit tests; default uses real headless Tirion. */
  readonly repairDriver?: 'tirion' | 'deterministic_test_patch';
  /** Explicitly allow deterministic_test_patch outside Vitest for clearly-labeled zero-spend smoke runs. */
  readonly allowFixtureSmokeMode?: boolean;
  /** Optional pre-authored additive test source + provenance for Lane A. */
  readonly laneAAuthoredTest?: {
    readonly testSource: string;
    readonly authoringMethod: AdditiveTestAuthoringMethod;
    readonly templateId?: string | null;
    readonly templateVersion?: string | null;
    readonly authorName?: string | null;
    readonly authoringSessionId?: string | null;
    readonly authoringCostUsd?: number;
    readonly expectedBehaviorSources: readonly AdditiveTestExpectedBehaviorSource[];
    readonly expectedBehaviorRationale: string;
    readonly independentBehaviorSource?: IndependentBehaviorSourceRef | null;
    readonly commitToPr?: boolean;
    readonly prTestOmittedReason?: string | null;
    readonly proposedPrTestPath?: string;
  };
  /** Optional Lane B candidate rerun count M (default 20). */
  readonly laneBCandidateReruns?: number;
  // Milestone 2 extended fields
  readonly findingSource?: FindingSource;
  readonly publishMode?: PublishTargetMode;
  readonly sonarBranch?: string;
  readonly githubPublishRepo?: string;
  readonly githubBaseBranch?: string;
  readonly githubReconcileOnly?: boolean;
  readonly sonarPollAttempts?: number;
  readonly sonarPollIntervalMs?: number;
  readonly sonarInitialDelayMs?: number;
  readonly allowPromoteReady?: boolean;
  readonly preferredSonarRule?: string;
  readonly preferredTargetFile?: string;
  readonly fetchImpl?: typeof fetch;
  // Overnight scheduler extensions (optional, backwards-compatible)
  readonly shiftBudgetCapUsd?: number;
  readonly preselectedAnalysis?: AnalysisResult;
  readonly abortSignal?: AbortSignal;
  readonly manageProcessSignals?: boolean;
  readonly onProcessRegistered?: (pid: number) => void;
  readonly onProcessUnregistered?: (pid: number) => void;
}

export type ShiftStatus =
  | 'running'
  | 'completed'
  | 'stopped_by_user'
  | 'stopped_budget_exhausted'
  | 'stopped_provider_cap'
  | 'stopped_queue_exhausted'
  | 'interrupted'
  | 'failed';

export type ShiftPhase =
  | 'starting'
  | 'recovering'
  | 'scouting'
  | 'running_task'
  | 'pacing_wait'
  | 'rate_limit_wait'
  | 'backoff_wait'
  | 'watch_idle'
  | 'reporting'
  | 'completed'
  | 'stopped';

export interface ShiftRunRecord {
  readonly shiftId: string;
  readonly repoRoot: string;
  readonly stateDir: string;
  readonly status: ShiftStatus;
  readonly stopReason: string | null;
  readonly startedAt: string;
  readonly deadlineAt: string;
  readonly endedAt: string | null;
  readonly durationMs: number;
  readonly budgetCapUsd: number;
  readonly perSessionCapUsd: number;
  readonly pacingWaitsCount: number;
  readonly totalPacingWaitMs: number;
  readonly providerCapCount: number;
  readonly lastProviderCapReason: string | null;
  readonly lastProviderCapAt: string | null;
  readonly tasksAttempted: number;
  readonly tasksVerified: number;
  readonly tasksRejected: number;
  readonly tasksReusedPr: number;
  readonly resumeCount: number;
  readonly updatedAt: string;
}

export interface ShiftHeartbeatRecord {
  readonly shiftId: string;
  readonly pid: number;
  readonly status: ShiftStatus;
  readonly phase: ShiftPhase;
  readonly activeRunId: string | null;
  readonly activeFindingId: string | null;
  readonly committedUsd: number;
  readonly remainingUsd: number;
  readonly pacedAllowanceUsd: number;
  readonly nextLaunchAt: string | null;
  readonly detail: string | null;
  readonly heartbeatAt: string;
}

export type TaskStateStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'reused_existing_pr'
  | 'backoff'
  | 'quarantined'
  | 'skipped';

export interface TaskStateRecord {
  readonly findingKey: string;
  readonly findingId: string;
  readonly ruleId: string;
  readonly file: string;
  readonly symbol: string;
  readonly status: TaskStateStatus;
  readonly failureCount: number;
  readonly consecutiveFailures: number;
  readonly lastError: string | null;
  readonly lastFailureCategory: string | null;
  readonly nextEligibleAt: string | null;
  readonly quarantinedAt: string | null;
  readonly quarantineReason: string | null;
  readonly lastRunId: string | null;
  readonly prNumber: number | null;
  readonly prUrl: string | null;
  readonly branchName: string | null;
  readonly updatedAt: string;
}

export interface ActiveWorkerLeaseRecord {
  readonly leaseId: string;
  readonly pid: number;
  readonly runId: string;
  readonly startedAt: string;
  readonly releasedAt: string | null;
}

export interface ShiftEventRecord {
  readonly eventId: string;
  readonly shiftId: string;
  readonly eventType: string;
  readonly runId: string | null;
  readonly findingId: string | null;
  readonly detail: string;
  readonly metadataJson: string | null;
  readonly createdAt: string;
}

export interface PipelineRunSummary {
  readonly runId: string;
  readonly omegaRunId: string;
  readonly status: 'succeeded' | 'failed' | 'interrupted';
  readonly resumedFromStage: PipelineStage | null;
  readonly completedStages: readonly PipelineStage[];
  readonly analysis?: AnalysisResult;
  readonly evidence?: FrozenEvidenceBundle;
  readonly repair?: RepairOutcome;
  readonly replay?: DifferentialReplayResult;
  readonly sonar?: SonarGateResult;
  readonly prCandidate?: PrCandidateRecord;
  readonly receipt?: CommitBoundReceipt;
  readonly reportHtmlPath?: string;
  readonly reportJsonPath?: string;
}

export type HumanDecisionAction = 'approved' | 'rejected' | 'approve_refused';

export interface HumanDecisionAuditRecord {
  readonly decisionId: string;
  readonly runId: string;
  readonly receiptId: string | null;
  readonly prIdempotencyKey: string | null;
  readonly action: HumanDecisionAction;
  readonly reason: string;
  readonly headCommit: string | null;
  readonly observedRemoteHead: string | null;
  readonly prUrl: string | null;
  readonly prNumber: number | null;
  readonly actor: string;
  readonly createdAt: string;
}

export type DriftOutcome =
  | 'carried_forward'
  | 'conflict'
  | 'obsolete'
  | 'still_valid'
  | 'broken'
  | 'inconclusive';

export interface DriftOutcomeRecord {
  readonly prId: string;
  readonly prHead: string;
  readonly baseCommit: string;
  readonly upstreamCommit: string;
  readonly outcome: DriftOutcome;
  readonly evidenceKind: EvidenceKind;
  /** True only when the frozen evidence was actually executed for this record. */
  readonly executed: boolean;
  /** True only for executed behavioral_replay evidence; always false for static_recheck. */
  readonly claimsBehavioralReplay: boolean;
  readonly reason: string | null;
  readonly conflictFiles: readonly string[];
  readonly carriedFromCommit: string | null;
  readonly carriedFromOutcome: DriftOutcome | null;
  /** For inconclusive outcomes: transient reasons are retried, settled ones carry forward. */
  readonly inconclusiveKind?: 'transient' | 'settled' | null;
  readonly detail: Readonly<Record<string, unknown>>;
  readonly checkedAt: string;
}

export interface DriftCursorRecord {
  readonly prId: string;
  readonly prHead: string;
  readonly lastCommit: string;
  readonly updatedAt: string;
}
