import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Readers get the previous complete file or the new complete file, even if the writer is killed. */
export function writeAtomic(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', flush: true });
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}
