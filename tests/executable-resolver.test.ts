import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  clearExecutableResolverCache,
  resolveExecutable,
} from '../src/executable-resolver.js';

const tmpDirs: string[] = [];

afterEach(() => {
  clearExecutableResolverCache();
  delete process.env.NIGHTWATCH_GIT_PATH;
  delete process.env.NIGHTWATCH_TIRION_PATH;
  delete process.env.NIGHTWATCH_GH_PATH;
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup issues
    }
  }
});

describe('resolveExecutable', () => {
  test('resolves verified absolute paths for git and taskkill on Windows', () => {
    const gitPath = resolveExecutable('git');
    expect(path.isAbsolute(gitPath)).toBe(true);
    expect(fs.statSync(gitPath).isFile()).toBe(true);
    // Second call hits cache
    expect(resolveExecutable('git')).toBe(gitPath);

    if (process.platform === 'win32') {
      const taskkillPath = resolveExecutable('taskkill');
      expect(path.isAbsolute(taskkillPath)).toBe(true);
      expect(taskkillPath.toLowerCase()).toContain('taskkill.exe');
    }
  });

  test('honors absolute NIGHTWATCH_GIT_PATH override and ignores relative overrides', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-exec-'));
    tmpDirs.push(dir);
    const fakeBin = path.join(dir, 'custom-git.exe');
    fs.writeFileSync(fakeBin, 'stub', 'utf8');

    process.env.NIGHTWATCH_GIT_PATH = fakeBin;
    clearExecutableResolverCache();
    expect(resolveExecutable('git')).toBe(fakeBin);

    process.env.NIGHTWATCH_GIT_PATH = 'relative/git.exe';
    clearExecutableResolverCache();
    expect(resolveExecutable('git')).not.toBe('relative/git.exe');
    expect(path.isAbsolute(resolveExecutable('git'))).toBe(true);
  });
});
