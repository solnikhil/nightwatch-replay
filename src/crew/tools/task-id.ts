import path from 'node:path';
import { sha256String } from '../../isolation.js';
import type { StaticFinding } from '../../types.js';

function slugifySegment(raw: string, maxLen: number): string {
  const dashed = raw.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-');
  let start = 0;
  let end = dashed.length;
  while (start < end && dashed[start] === '-') start += 1;
  while (end > start && dashed[end - 1] === '-') end -= 1;
  const cleaned = dashed.slice(start, end);
  return (cleaned || 'item').slice(0, maxLen);
}

/**
 * Derives a deterministic, URL- and filesystem-safe task ID for a finding. Open PRs from earlier runs are on
 * `nightwatch/<taskId>` branches, so Scout uses it to avoid raising the same finding twice.
 */
export function deriveDeterministicTaskId(finding: StaticFinding): string {
  const ruleShort = slugifySegment(finding.ruleId.replace(/^typescript:/i, ''), 12);
  const fileBase = slugifySegment(path.posix.basename(finding.file, path.posix.extname(finding.file)), 20);
  const symbolShort = slugifySegment(finding.symbol === '<module>' ? 'mod' : finding.symbol, 20);
  const hash8 = sha256String(finding.fingerprint).slice(0, 8);
  return `crew-${ruleShort}-${fileBase}-${symbolShort}-${hash8}`;
}
