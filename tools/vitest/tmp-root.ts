// Docs/decisions/0077: every temporary folder a test makes (factory homes, remotes, repos, scenarios) goes under one
// root per vitest run, removed when the run ends. Thousands of them were left in /tmp before.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export default function setup(): () => void {
  if (process.env.FACTORY_KEEP_TEST_TMP) return () => {};
  const root = mkdtempSync(join(tmpdir(), 'factory-tests-'));
  // os.tmpdir() reads TMPDIR on each call, and the test workers inherit this process's environment.
  process.env.TMPDIR = root;
  if (process.platform === 'win32') {
    process.env.TEMP = root;
    process.env.TMP = root;
  }
  return () => {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // A file still held open by a child process; the next cleanup of /tmp takes it.
    }
  };
}
