// Contract test against the installed `claude` CLI (section 8.1, "verify in M0").
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getSchema } from '@factory/contracts';
import { describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/index';
import { gitRepo, request, role, tmp } from './helpers';

const live = process.env.FACTORY_LIVE_TESTS === '1';
const installed = (() => {
  try {
    execFileSync('claude', ['--version']);
    return true;
  } catch {
    return false;
  }
})();
const model = process.env.FACTORY_LIVE_CLAUDE_MODEL ?? 'haiku';

describe.skipIf(!live || !installed)(
  'claude live contract (skipped: needs FACTORY_LIVE_TESTS=1 and claude on PATH)',
  () => {
    const adapter = new ClaudeCodeAdapter({
      bin: 'claude',
      factoryHome: tmp(),
      baseEnv: process.env.ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY } : {},
    });
    const supervisor = role({
      id: 'supervisor',
      group: 'control',
      model,
      prompt: 'Answer exactly as asked. Do not use tools other than the structured output.',
      budget: { max_minutes: 3, max_cost_usd: 1 },
    });

    it('reports a version', async () => {
      expect(await adapter.version()).toMatch(/^\d+\.\d+\.\d+/);
    });

    it('returns schema-valid structured output with $ref/$defs, a session id and reported cost, then resumes', async () => {
      const cwd = gitRepo();
      const first = await adapter.run(
        request(cwd, {
          role: supervisor,
          outputSchema: getSchema('decision'),
          prompt: 'Return action "accept", reason "contract test", and null for the other two fields.',
          timeoutMs: 180_000,
        }),
        () => {},
        new AbortController().signal,
      );
      expect(first.status, first.error ?? '').toBe('succeeded');
      expect(first.output).toMatchObject({ action: 'accept' });
      expect(first.sessionId).toMatch(/[0-9a-f-]{36}/);
      expect(first.usage.costSource).toBe('reported');
      expect(first.usage.costUsd).toBeGreaterThan(0);

      const second = await adapter.run(
        request(cwd, {
          role: supervisor,
          outputSchema: getSchema('triage'),
          prompt:
            'Return kind {value:"bug",level:"high"}, size {value:"S",level:"medium"}, readiness {value:4,level:"high"}, high_risk {value:false,level:"high"}, areas ["backend"], duplicate_of null, rationale "test".',
          resumeSessionId: first.sessionId!,
          timeoutMs: 180_000,
        }),
        () => {},
        new AbortController().signal,
      );
      expect(second.status, second.error ?? '').toBe('succeeded');
      expect(second.sessionId).toBe(first.sessionId);
      expect(second.output).toMatchObject({ kind: { value: 'bug' } });
    });

    // Docs/decisions/0080: an ask rule in Claude Code's prefix syntax defers the call; the resumed session, with no
    // prompt, runs it once a person allowed it.
    it('defers a call an ask rule matches, then runs it in the same session once allowed', async () => {
      const cwd = gitRepo();
      const worker = role({
        model,
        prompt: 'Do exactly what the task says, one tool call at a time.',
        tools: { allow: ['Read', 'Bash'], deny: [], ask: ['Bash(touch:*)'] },
        budget: { max_minutes: 3, max_cost_usd: 1 },
      });
      const run = (over: Parameters<typeof request>[1]) =>
        adapter.run(
          request(cwd, { role: worker, canDefer: true, timeoutMs: 180_000, ...over }),
          () => {},
          new AbortController().signal,
        );
      const first = await run({
        prompt:
          'Run exactly this one shell command with the Bash tool: touch approved.txt\nThen report status done with the file in files_changed.',
      });
      expect(first.status, first.error ?? '').toBe('deferred');
      expect(first.deferred).toMatchObject({ tool: 'Bash' });
      expect(String(first.deferred!.input.command)).toContain('touch approved.txt');
      expect(existsSync(join(cwd, 'approved.txt'))).toBe(false);

      const second = await run({
        prompt: '',
        resumeSessionId: first.sessionId!,
        approvals: [{ ...first.deferred!, behavior: 'allow', reason: null }],
      });
      expect(second.status, second.error ?? '').toBe('succeeded');
      expect(second.sessionId).toBe(first.sessionId);
      expect(existsSync(join(cwd, 'approved.txt'))).toBe(true);
    });
  },
);
