import fs from 'node:fs';
import path from 'node:path';

/** Well-known executables that the nightwatch tools may invoke. */
export type KnownExecutable = 'git' | 'tirion' | 'gh' | 'taskkill';

/** Cache of already-resolved paths to avoid repeated `statSync` calls. */
const resolvedCache = new Map<string, string>();

/** Clear the internal cache; intended for unit tests only. */
export function clearExecutableResolverCache(): void {
  resolvedCache.clear();
}

function isRegularFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function tryResolveFromEnvOverride(envVar: string): string | null {
  const v = process.env[envVar];
  if (v && path.isAbsolute(v) && isRegularFile(v)) return v;
  return null;
}

function trustedWindowsLocations(name: KnownExecutable): string[] {
  const localAppData = process.env.LOCALAPPDATA ?? '';
  switch (name) {
    case 'git':
      return [
        'C:\\Program Files\\Git\\cmd\\git.exe',
        'C:\\Program Files\\Git\\bin\\git.exe',
        'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
      ];
    case 'tirion':
      return [
        path.join(localAppData, 'Programs', 'tirion', 'tirion.exe'),
      ];
    case 'gh':
      return [
        'C:\\Program Files\\GitHub CLI\\gh.exe',
        path.join(localAppData, 'Programs', 'GitHub CLI', 'gh.exe'),
      ];
    default:
      return [];
  }
}

function trustedPosixLocations(name: KnownExecutable): string[] {
  return [
    `/usr/bin/${name}`,
    `/usr/local/bin/${name}`,
    `/opt/homebrew/bin/${name}`,
  ];
}

function scanPathDirs(name: KnownExecutable): string | null {
  const isWin = process.platform === 'win32';
  const rawPath = process.env.PATH ?? '';
  for (const dir of rawPath.split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const candidates = isWin
      ? [path.join(dir, `${name}.exe`), path.join(dir, name)]
      : [path.join(dir, name)];
    for (const candidate of candidates) {
      if (isRegularFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Resolves a verified absolute path to a known executable.
 * Uses trusted static locations first, then absolute PATH entries.
 * Caches the result; call `clearExecutableResolverCache()` to reset.
 */
export function resolveExecutable(name: KnownExecutable): string {
  const cached = resolvedCache.get(name);
  if (cached !== undefined) return cached;

  const isWin = process.platform === 'win32';
  let resolved: string | null = null;

  if (name === 'taskkill') {
    if (!isWin) throw new Error(`resolveExecutable: 'taskkill' is only available on Windows`);
    const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows';
    const candidate = path.join(systemRoot, 'System32', 'taskkill.exe');
    if (!isRegularFile(candidate)) {
      throw new Error(`resolveExecutable: taskkill not found at ${candidate}`);
    }
    resolved = candidate;
  } else {
    const envOverrideVars: Record<string, string> = {
      git: 'NIGHTWATCH_GIT_PATH',
      tirion: 'NIGHTWATCH_TIRION_PATH',
      gh: 'NIGHTWATCH_GH_PATH',
    };
    resolved = tryResolveFromEnvOverride(envOverrideVars[name]);

    if (resolved === null) {
      const trusted = isWin ? trustedWindowsLocations(name) : trustedPosixLocations(name);
      for (const loc of trusted) {
        if (isRegularFile(loc)) {
          resolved = loc;
          break;
        }
      }
    }

    if (resolved === null) {
      resolved = scanPathDirs(name);
    }

    if (resolved === null) {
      throw new Error(
        `resolveExecutable: '${name}' not found in trusted locations or absolute PATH entries`,
      );
    }
  }

  if (!path.isAbsolute(resolved)) {
    throw new Error(`resolveExecutable: resolved path is not absolute: ${resolved}`);
  }

  resolvedCache.set(name, resolved);
  return resolved;
}
