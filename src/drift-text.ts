import { spawnSync } from 'node:child_process';
import { resolveExecutable } from './executable-resolver.js';

/**
 * Judges a static finding's PR by comparing the PR's own hunks (base..head) with the upstream and merged
 * trees. Trimmed lines are compared and line numbers are ignored, so code that moved is still found.
 * Nothing is executed and no frozen text search is replayed on another commit.
 */
export interface TextComparison {
  readonly verdict: 'still_valid' | 'inconclusive';
  readonly reason: string;
  readonly detail: {
    readonly filesCompared: readonly string[];
    readonly removedLinesChecked: number;
    readonly addedLinesChecked: number;
  };
}

export const TEXT_STILL_VALID_REASON =
  'the flagged code is still upstream and the merge still replaces it (text comparison, nothing was executed)';
export const TEXT_CHANGED_REASON =
  'the flagged code changed upstream; a person should check whether this PR is still needed';

function gitText(gitDir: string, args: readonly string[]): { status: number; stdout: string } {
  const res = spawnSync(
    resolveExecutable('git'),
    [...(process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : []), '--git-dir', gitDir, ...args],
    { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
  );
  if (res.error) throw res.error;
  return { status: res.status ?? -1, stdout: res.stdout ?? '' };
}

/** A line worth comparing: punctuation-only lines such as `}` or `});` occur everywhere and prove nothing. */
function meaningful(trimmed: string): boolean {
  return /[A-Za-z0-9_]/.test(trimmed);
}

interface FileLines {
  readonly removed: Map<string, number>;
  readonly added: Map<string, number>;
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

/** Per-file multisets of trimmed removed and added lines from `git diff -U0 base head`. */
function parseHunks(gitDir: string, base: string, head: string): Map<string, FileLines> {
  const out = gitText(gitDir, ['diff', '-U0', '--no-renames', '--no-color', base, head]);
  if (out.status !== 0) throw new Error(`git diff ${base}..${head} failed`);
  const files = new Map<string, FileLines>();
  let current: FileLines | null = null;
  let inHunk = false;
  for (const raw of out.stdout.split(/\r?\n/)) {
    const header = /^diff --git a\/(.+) b\/(.+)$/.exec(raw);
    if (header) {
      const file = header[2].replaceAll('\\', '/');
      current = { removed: new Map(), added: new Map() };
      files.set(file, current);
      inHunk = false;
      continue;
    }
    if (!current) continue;
    if (raw.startsWith('@@')) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (raw.startsWith('-')) {
      const t = raw.slice(1).trim();
      if (meaningful(t)) bump(current.removed, t);
    } else if (raw.startsWith('+')) {
      const t = raw.slice(1).trim();
      if (meaningful(t)) bump(current.added, t);
    }
  }
  return files;
}

function countLines(content: string | null): Map<string, number> {
  const m = new Map<string, number>();
  if (content === null) return m;
  for (const l of content.split(/\r?\n/)) {
    const t = l.trim();
    if (meaningful(t)) bump(m, t);
  }
  return m;
}

function fileAt(gitDir: string, commit: string, file: string): string | null {
  const r = gitText(gitDir, ['show', `${commit}:${file}`]);
  return r.status === 0 ? r.stdout : null;
}

export function compareByText(params: {
  readonly gitDir: string;
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly upstream: string;
  readonly merged: string;
}): TextComparison {
  const hunks = parseHunks(params.gitDir, params.baseCommit, params.headCommit);
  const filesCompared: string[] = [];
  let removedChecked = 0;
  let addedChecked = 0;
  const changed = (reason: string): TextComparison => ({
    verdict: 'inconclusive',
    reason,
    detail: { filesCompared, removedLinesChecked: removedChecked, addedLinesChecked: addedChecked },
  });

  for (const [file, lines] of hunks) {
    // Lines the PR only moved inside the file cancel out; what is left is the net removal and addition.
    const netRemoved = new Map<string, number>();
    const netAdded = new Map<string, number>();
    for (const [l, n] of lines.removed) if (n > (lines.added.get(l) ?? 0)) netRemoved.set(l, n);
    for (const [l, n] of lines.added) if (n > (lines.removed.get(l) ?? 0)) netAdded.set(l, n);
    if (netRemoved.size === 0 && netAdded.size === 0) continue;
    filesCompared.push(file);

    const up = countLines(fileAt(params.gitDir, params.upstream, file));
    const merged = countLines(fileAt(params.gitDir, params.merged, file));

    for (const l of netRemoved.keys()) {
      removedChecked += 1;
      const u = up.get(l) ?? 0;
      if (u === 0 || (merged.get(l) ?? 0) >= u) {
        return changed(`${TEXT_CHANGED_REASON} (${file})`);
      }
    }
    for (const l of netAdded.keys()) {
      addedChecked += 1;
      const m = merged.get(l) ?? 0;
      // A pure addition must add an occurrence that upstream does not already have.
      if (m === 0 || (netRemoved.size === 0 && m <= (up.get(l) ?? 0))) {
        return changed(`${TEXT_CHANGED_REASON} (${file})`);
      }
    }
  }

  if (filesCompared.length === 0) {
    return changed('the PR has no comparable lines (only blank or punctuation-only changes); nothing could be judged');
  }
  return {
    verdict: 'still_valid',
    reason: TEXT_STILL_VALID_REASON,
    detail: { filesCompared, removedLinesChecked: removedChecked, addedLinesChecked: addedChecked },
  };
}
