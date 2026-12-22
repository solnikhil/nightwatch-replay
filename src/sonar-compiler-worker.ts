import path from 'node:path';
import fs from 'node:fs';
import { observeCompiler } from './sonar-compiler.js';
import type { StaticFinding } from './types.js';

// A trusted, bounded Verifier subprocess; arguments do not select executable project code.
const [, , evidenceDir, phase, changed] = process.argv;
const payload = JSON.parse(fs.readFileSync(path.join(evidenceDir!, 'finding.json'), 'utf8')) as { selectedFinding: StaticFinding };
const result = observeCompiler(process.cwd(), payload.selectedFinding, phase === 'base', JSON.parse(changed!));
process.stdout.write(JSON.stringify(result));
