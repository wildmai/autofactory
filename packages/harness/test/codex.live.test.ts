// Contract test against the installed `codex` CLI (section 8.2, "verify in M0").
import { execFileSync } from 'node:child_process';
import { getSchema } from '@factory/contracts';
import { describe, expect, it } from 'vitest';
import { CodexAdapter } from '../src/index';
import { gitRepo, request, role, tmp } from './helpers';

const live = process.env.FACTORY_LIVE_TESTS === '1';
const installed = (() => {
  try {
    execFileSync('codex', ['--version']);
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!live || !installed)(
  'codex live contract (skipped: needs FACTORY_LIVE_TESTS=1 and codex on PATH)',
  () => {
    const adapter = new CodexAdapter({
      bin: 'codex',
      factoryHome: tmp(),
      baseEnv: process.env.CODEX_API_KEY ? { CODEX_API_KEY: process.env.CODEX_API_KEY } : {},
    });
    const reviewer = role({
      id: 'reviewer',
      harness: 'codex',
      outputSchema: 'decision',
      prompt: 'Answer exactly as asked.',
    });

    it('accepts a stdin prompt, --output-schema and -o, then resumes the thread', async () => {
      const cwd = gitRepo();
      const first = await adapter.run(
        request(cwd, {
          role: reviewer,
          outputSchema: getSchema('decision'),
          prompt: 'Return action "accept", reason "contract test", nulls otherwise.',
          timeoutMs: 300_000,
        }),
        () => {},
        new AbortController().signal,
      );
      expect(first.status, first.error ?? '').toBe('succeeded');
      expect(first.sessionId).toBeTruthy();
      const second = await adapter.run(
        request(cwd, {
          role: reviewer,
          outputSchema: getSchema('decision'),
          prompt: 'Now return action "retry".',
          resumeSessionId: first.sessionId!,
          timeoutMs: 300_000,
        }),
        () => {},
        new AbortController().signal,
      );
      expect(second.status, second.error ?? '').toBe('succeeded');
      expect(second.output).toMatchObject({ action: 'retry' });
    });
  },
);
