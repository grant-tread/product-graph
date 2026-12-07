import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const made: string[] = [];
// node --test runs each test file in its own process, so this removes every dir that file made, pass or fail.
process.on('exit', () => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true }); // removes symlinks inside, never follows them
});

/** A fresh directory under the OS temp dir, removed when the test process exits. */
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}
