// Contract test against the installed `claude` CLI (section 8.1, "verify in M0").
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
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

    // Docs/decisions/0081: the agent's Bash finds the factory's gh shim first, and the shim reaches the broker.
    it("sends the agent's gh to the broker, with no GitHub login in its environment", async () => {
      const seen: string[][] = [];
      const server = createServer((req, res) => {
        let body = '';
        req.on('data', (d) => {
          body += d;
        });
        req.on('end', () => {
          seen.push((JSON.parse(body) as { argv: string[] }).argv);
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ stdout: 'BROKERED-TITLE-42\n', stderr: '', code: 0 }));
        });
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const port = (server.address() as { port: number }).port;
      try {
        const brokered = new ClaudeCodeAdapter({
          bin: 'claude',
          factoryHome: tmp(),
          baseEnv: process.env.ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY } : {},
          ghBroker: {
            open: () => ({ url: `http://127.0.0.1:${port}/internal/gh`, token: 'cap' }),
            close: () => {},
          },
        });
        const r = await brokered.run(
          request(gitRepo(), {
            role: role({
              model,
              prompt: 'Do exactly what the task says.',
              tools: { allow: ['Read', 'Bash'], deny: [] },
              budget: { max_minutes: 3, max_cost_usd: 1 },
            }),
            prompt:
              'Run exactly this shell command with the Bash tool: gh pr view 42 --json title\nThen also run: echo "token=${GH_TOKEN:-none}"\nReport status done, and put both outputs verbatim in summary.',
            timeoutMs: 180_000,
          }),
          () => {},
          new AbortController().signal,
        );
        expect(r.status, r.error ?? '').toBe('succeeded');
        expect(seen).toContainEqual(['pr', 'view', '42', '--json', 'title']);
        expect(JSON.stringify(r.output)).toContain('BROKERED-TITLE-42');
        expect(JSON.stringify(r.output)).toContain('token=none');
      } finally {
        server.close();
      }
    });
  },
);
