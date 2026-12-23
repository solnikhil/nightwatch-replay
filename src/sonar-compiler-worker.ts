import { json } from 'node:stream/consumers';
import { observeCompiler } from './sonar-compiler.js';
import type { StaticFinding } from './types.js';

// The Verifier reads frozen evidence; this worker receives data, not an evidence path.
const { finding, base, changedFiles } = await json(process.stdin) as {
  finding: StaticFinding;
  base: boolean;
  changedFiles: readonly string[];
};
const result = observeCompiler(process.cwd(), finding, base, changedFiles);
process.stdout.write(JSON.stringify(result));
