#!/usr/bin/env node
/**
 * verify-sonar-ci.mjs
 * Waits for the SonarCloud Compute Engine task emitted by sonarqube-scan-action
 * (.scannerwork/report-task.txt), then queries the SonarCloud Web API to capture
 * CI-based analysis proof, coverage, quality gate status, open issues, and
 * security hotspots (strictly read-only; never marks hotspots as safe).
 *
 * Never prints or writes SONAR_TOKEN.
 */

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const REPORT_TASK_PATH = path.resolve(process.cwd(), '.scannerwork', 'report-task.txt');
const OUTPUT_JSON_PATH = path.resolve(process.cwd(), 'sonar-ci-report.json');
const MAX_WAIT_MS = 120_000;
const POLL_INTERVAL_MS = 3_000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseProperties(content) {
  const result = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    result[line.slice(0, eqIndex).trim()] = line.slice(eqIndex + 1).trim();
  }
  return result;
}

async function sonarGetJson(url, token) {
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`SonarCloud API GET ${url.pathname} failed with HTTP ${response.status}`);
  }
  return response.json();
}

async function waitForCeTask(serverOrigin, ceTaskId, token) {
  const deadline = Date.now() + MAX_WAIT_MS;
  const taskUrl = new URL('/api/ce/task', serverOrigin);
  taskUrl.searchParams.set('id', ceTaskId);
  taskUrl.searchParams.set('additionalFields', 'warnings,scannerContext');

  while (Date.now() < deadline) {
    const payload = await sonarGetJson(taskUrl, token);
    const task = payload.task;
    if (!task) {
      throw new Error('SonarCloud /api/ce/task returned no task object.');
    }
    if (task.status === 'SUCCESS') {
      return task;
    }
    if (task.status === 'FAILED' || task.status === 'CANCELED') {
      throw new Error(`SonarCloud CE task ${ceTaskId} ended with status ${task.status}: ${task.errorMessage ?? 'unknown error'}`);
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(`Timed out waiting for SonarCloud CE task ${ceTaskId} after ${MAX_WAIT_MS}ms.`);
}

function extractScannerIdentity(scannerContext) {
  if (typeof scannerContext !== 'string') return [];
  const allowedPrefixes = ['SonarScanner', 'SonarCloud', 'SonarQube', 'sonar.scanner.', 'Operating System:'];
  return scannerContext
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => allowedPrefixes.some((prefix) => line.startsWith(prefix)))
    .slice(0, 12);
}

function buildScopeParams(url, task) {
  if (task.pullRequest) {
    url.searchParams.set('pullRequest', String(task.pullRequest));
  } else if (task.branch) {
    url.searchParams.set('branch', String(task.branch));
  }
}

function formatSummaryMarkdown(report) {
  const lines = [
    '## SonarCloud CI Verification',
    '',
    `- **Project:** \`${report.projectKey}\` (${report.scopeType}: \`${report.scopeName}\`)`,
    `- **Analysis mode:** ${report.analysisMode} (CE task \`${report.ceTask.id}\`, type \`${report.ceTask.type}\`, status \`${report.ceTask.status}\`)`,
    `- **Quality Gate:** \`${report.qualityGate.status}\``,
    `- **Coverage:** ${report.measures.coverage ?? 'N/A'}% (line: ${report.measures.line_coverage ?? 'N/A'}%, lines to cover: ${report.measures.lines_to_cover ?? 'N/A'}, uncovered: ${report.measures.uncovered_lines ?? 'N/A'})`,
    `- **Open Issues:** ${report.openIssues.total}`,
    `- **Security Hotspots (read-only, awaiting human review):** ${report.securityHotspots.total}`,
  ];
  return `${lines.join('\n')}\n`;
}

async function main() {
  const token = process.env.SONAR_TOKEN?.trim();
  if (!token) {
    throw new Error('SONAR_TOKEN environment variable is required to verify SonarCloud CI analysis.');
  }
  if (!existsSync(REPORT_TASK_PATH)) {
    throw new Error(`Sonar scanner report not found at ${REPORT_TASK_PATH}`);
  }

  const reportProps = parseProperties(readFileSync(REPORT_TASK_PATH, 'utf8'));
  const projectKey = reportProps.projectKey;
  const ceTaskId = reportProps.ceTaskId;
  const serverUrlRaw = reportProps.serverUrl ?? 'https://sonarcloud.io';
  if (!projectKey || !ceTaskId) {
    throw new Error('report-task.txt is missing projectKey or ceTaskId.');
  }

  const serverUrl = new URL(serverUrlRaw);
  if (serverUrl.protocol !== 'https:') {
    throw new Error(`Refusing non-HTTPS Sonar serverUrl: ${serverUrl.protocol}`);
  }
  const serverOrigin = serverUrl.origin;
  const task = await waitForCeTask(serverOrigin, ceTaskId, token);

  const scopeType = task.pullRequest ? 'pullRequest' : 'branch';
  const scopeName = String(task.pullRequest ?? task.branch ?? 'main');

  const gateUrl = new URL('/api/qualitygates/project_status', serverOrigin);
  gateUrl.searchParams.set('projectKey', projectKey);
  buildScopeParams(gateUrl, task);
  const gateData = await sonarGetJson(gateUrl, token);

  const measuresUrl = new URL('/api/measures/component', serverOrigin);
  measuresUrl.searchParams.set('component', projectKey);
  measuresUrl.searchParams.set(
    'metricKeys',
    [
      'alert_status',
      'coverage',
      'line_coverage',
      'branch_coverage',
      'lines_to_cover',
      'uncovered_lines',
      'new_coverage',
      'bugs',
      'vulnerabilities',
      'code_smells',
      'security_hotspots',
      'security_hotspots_reviewed',
      'ncloc',
    ].join(','),
  );
  buildScopeParams(measuresUrl, task);
  const measuresData = await sonarGetJson(measuresUrl, token);

  const measures = {};
  for (const m of measuresData.component?.measures ?? []) {
    measures[m.metric] = m.value ?? m.period?.value ?? null;
  }

  const issuesUrl = new URL('/api/issues/search', serverOrigin);
  issuesUrl.searchParams.set('componentKeys', projectKey);
  issuesUrl.searchParams.set('resolved', 'false');
  issuesUrl.searchParams.set('ps', '100');
  buildScopeParams(issuesUrl, task);
  const issuesData = await sonarGetJson(issuesUrl, token);

  const hotspotsUrl = new URL('/api/hotspots/search', serverOrigin);
  hotspotsUrl.searchParams.set('projectKey', projectKey);
  hotspotsUrl.searchParams.set('ps', '100');
  buildScopeParams(hotspotsUrl, task);
  const hotspotsData = await sonarGetJson(hotspotsUrl, token);

  const branchesUrl = new URL('/api/project_branches/list', serverOrigin);
  branchesUrl.searchParams.set('project', projectKey);
  const branchesData = await sonarGetJson(branchesUrl, token);
  const matchingBranch = (branchesData.branches ?? []).find((b) => b.name === scopeName) ?? null;

  const report = {
    verifiedAt: new Date().toISOString(),
    projectKey,
    serverOrigin,
    dashboardUrl: reportProps.dashboardUrl ?? null,
    scopeType,
    scopeName,
    analysisMode: task.type === 'REPORT' ? 'CI-based' : String(task.type),
    ceTask: {
      id: task.id,
      type: task.type,
      status: task.status,
      analysisId: task.analysisId ?? null,
      submittedAt: task.submittedAt ?? null,
      executedAt: task.executedAt ?? null,
      warnings: task.warnings ?? [],
      scannerIdentity: extractScannerIdentity(task.scannerContext),
    },
    branchInfo: matchingBranch
      ? {
          name: matchingBranch.name,
          isMain: matchingBranch.isMain,
          analysisDate: matchingBranch.analysisDate ?? null,
          commitSha: matchingBranch.commit?.sha ?? null,
          qualityGateStatus: matchingBranch.status?.qualityGateStatus ?? null,
        }
      : null,
    qualityGate: {
      status: gateData.projectStatus?.status ?? null,
      conditions: gateData.projectStatus?.conditions ?? [],
    },
    measures,
    openIssues: {
      total: issuesData.total ?? 0,
      items: (issuesData.issues ?? []).map((issue) => ({
        key: issue.key,
        rule: issue.rule,
        severity: issue.severity,
        type: issue.type,
        status: issue.status,
        component: issue.component,
        line: issue.line ?? issue.textRange?.startLine ?? null,
        message: issue.message,
      })),
    },
    securityHotspots: {
      total: hotspotsData.paging?.total ?? (hotspotsData.hotspots?.length ?? 0),
      items: (hotspotsData.hotspots ?? []).map((hotspot) => ({
        key: hotspot.key,
        securityCategory: hotspot.securityCategory,
        vulnerabilityProbability: hotspot.vulnerabilityProbability,
        status: hotspot.status,
        resolution: hotspot.resolution ?? null,
        component: hotspot.component,
        line: hotspot.line ?? hotspot.textRange?.startLine ?? null,
        message: hotspot.message,
      })),
    },
  };

  writeFileSync(OUTPUT_JSON_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify(report, null, 2));

  const stepSummaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (stepSummaryPath) {
    appendFileSync(stepSummaryPath, formatSummaryMarkdown(report), 'utf8');
  }
}

try {
  await main();
} catch (err) {
  const errorMsg = String(err instanceof Error ? err.message : err).replace(/[\r\n\t]+/g, ' ');
  console.error(errorMsg);
  process.exit(1);
}
