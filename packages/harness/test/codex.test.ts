import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fakeBin } from '@factory/fake-harness';
import { parse as parseToml } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import {
  CodexAdapter,
  buildCodexArgv,
  codexConfigToml,
  codexPromptHeader,
  estimateCost,
  parseCodexLine,
  runPaths,
} from '../src/index';
import { gitRepo, request, role, scenario, tmp, validReport } from './helpers';

const paths = runPaths('/fh', 'r1');

describe('buildCodexArgv', () => {
  it('builds a fresh run with stdin prompt', () => {
    expect(buildCodexArgv(request('/w', { role: role({ harness: 'codex' }) }), paths, null)).toEqual([
      'exec',
      '--json',
      '--output-schema',
      join('/fh', 'runs', 'r1', 'schema.json'),
      '-o',
      join('/fh', 'runs', 'r1', 'last-message.json'),
      '--sandbox',
      'workspace-write',
      '-C',
      '/w',
      '-',
    ]);
  });

  it('puts resume and the session id before the stdin marker', () => {
    expect(buildCodexArgv(request('/w'), paths, 'th-1').slice(-3)).toEqual(['resume', 'th-1', '-']);
  });

  it('uses a read-only sandbox for reviewers', () => {
    const argv = buildCodexArgv(request('/w', { role: role({ outputSchema: 'review' }) }), paths, null);
    expect(argv[argv.indexOf('--sandbox') + 1]).toBe('read-only');
  });
});

describe('unrestricted Codex roles (docs/decisions/0062)', () => {
  const open = {
    claude: { permission_mode: 'bypassPermissions' as const },
    codex: { sandbox: 'danger-full-access' as const },
  };
  it('runs with full access and leaves the role rules out of the prompt', () => {
    const r = role({ harness: 'codex', permissions: open, tools: { allow: [], deny: ['Bash(git push:*)'] } });
    const argv = buildCodexArgv(request('/w', { role: r }), paths, null);
    expect(argv[argv.indexOf('--sandbox') + 1]).toBe('danger-full-access');
    expect(parseToml(codexConfigToml(r, [], null)).sandbox_mode).toBe('danger-full-access');
    expect(codexPromptHeader(r)).not.toContain('Role rules');
    expect(
      codexPromptHeader({ ...r, permissions: { ...open, codex: { sandbox: 'workspace-write' } } }),
    ).toContain('Role rules');
  });

  it('keeps reviewers read-only', () => {
    const r = role({ harness: 'codex', permissions: open, outputSchema: 'review' });
    const argv = buildCodexArgv(request('/w', { role: r }), paths, null);
    expect(argv[argv.indexOf('--sandbox') + 1]).toBe('read-only');
  });
});

describe('codex config and prompt', () => {
  it('keeps network off and writes MCP servers as TOML tables', () => {
    const toml = codexConfigToml(
      role(),
      [{ name: 'docs', command: 'docs-mcp', args: ['--x'], env: { K: 'v' } }],
      'gpt-x',
    );
    expect(parseToml(toml)).toEqual({
      model: 'gpt-x',
      sandbox_mode: 'workspace-write',
      approval_policy: 'never',
      sandbox_workspace_write: { network_access: false },
      mcp_servers: { docs: { command: 'docs-mcp', args: ['--x'], env: { K: 'v' } } },
    });
  });

  it("starts from the operator's config.toml and layers only the factory's safety settings on it", () => {
    const base = parseToml(`
model = "o4-mini"
model_provider = "gateway"
approval_policy = "on-request"
sandbox_mode = "danger-full-access"
[model_providers.gateway]
name = "Gateway"
base_url = "https://llm.internal/v1"
env_key = "GATEWAY_KEY"
[sandbox_workspace_write]
network_access = true
writable_roots = ["/tmp/x"]
[mcp_servers.personal]
command = "my-mcp"
`) as Record<string, unknown>;
    const merged = parseToml(codexConfigToml(role(), [], null, base)) as Record<string, unknown>;
    expect(merged).toMatchObject({
      model: 'o4-mini',
      model_provider: 'gateway',
      model_providers: { gateway: { base_url: 'https://llm.internal/v1', env_key: 'GATEWAY_KEY' } },
      approval_policy: 'never',
      sandbox_mode: 'workspace-write',
      sandbox_workspace_write: { network_access: false, writable_roots: ['/tmp/x'] },
      mcp_servers: {},
    });
    // A role's model wins over the operator's default.
    expect(parseToml(codexConfigToml(role(), [], 'gpt-5', base)).model).toBe('gpt-5');
  });

  it('caps inlined skills at 20,000 characters', () => {
    const big = 'x'.repeat(15_000);
    const header = codexPromptHeader(
      role({
        skills: [1, 2].map((n) => ({
          name: `s${n}`,
          sha256: '',
          files: [{ path: 'SKILL.md', content: big }],
        })),
      }),
    );
    // Only the skill text counts toward the cap; the folder notes are extra.
    expect(header.match(/x{100,}/g)!.join('').length).toBe(20_000);
    // The cut skill and the one past the cap both point to their folder in the worktree (decision 0026).
    expect(header).toContain(
      "[Cut at the prompt's skill limit. The rest is in .codex/skills/factory-s2/SKILL.md.]",
    );
  });

  it('lists a skill past the cap and its other files instead of dropping them', () => {
    const header = codexPromptHeader(
      role({
        skills: [
          { name: 'big', sha256: '', files: [{ path: 'SKILL.md', content: 'y'.repeat(20_000) }] },
          {
            name: 'late',
            sha256: '',
            files: [
              { path: 'SKILL.md', content: '# Late' },
              { path: 'ref/api.md', content: 'details' },
              { path: 'scripts/check.sh', content: 'echo ok' },
            ],
          },
        ],
      }),
    );
    expect(header).not.toContain('The rest is in .codex/skills/factory-big');
    expect(header).toContain(
      "## Skill: late\n\nNot inlined: the prompt's skill limit is reached. Read .codex/skills/factory-late/SKILL.md before you start.",
    );
    expect(header).toContain(
      "This skill's other files are in .codex/skills/factory-late/: ref/api.md, scripts/check.sh",
    );
    expect(header).not.toContain('details');
  });
});

describe('parseCodexLine', () => {
  it('maps thread, items and usage', () => {
    expect(parseCodexLine('{"type":"thread.started","thread_id":"t1"}').sessionId).toBe('t1');
    expect(
      parseCodexLine(
        '{"type":"item.completed","item":{"type":"command_execution","command":"npm test","exit_code":0}}',
      ).events[0]!.text,
    ).toBe('Bash: npm test (exit 0)');
    const done = parseCodexLine(
      '{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":5,"output_tokens":3}}',
    );
    expect(done.usage).toEqual({ inputTokens: 15, outputTokens: 3, costKnown: true });
    expect(parseCodexLine('{"type":"turn.failed","error":{"message":"boom"}}').final).toMatchObject({
      isError: true,
      reason: 'boom',
    });
  });

  it('estimates cost from per-million pricing', () => {
    expect(estimateCost({ inputTokens: 1_000_000, outputTokens: 500_000 }, { input: 1.25, output: 10 })).toBe(
      6.25,
    );
    expect(estimateCost({ inputTokens: 5, outputTokens: 5 })).toBe(0);
  });
});

describe('CodexAdapter with the fake harness', () => {
  it.each([undefined, { input: 0, output: 0 }])(
    'distinguishes missing pricing from a known zero price: %j',
    async (pricing) => {
      const adapter = new CodexAdapter({ bin: fakeBin('codex'), factoryHome: tmp(), pricing });
      const result = await adapter.run(
        request(gitRepo(), {
          env: { FAKE_SCENARIO: scenario({ turns: [{ report: validReport }] }) },
          role: role({ harness: 'codex', budget: { max_minutes: 30, max_cost_usd: 0 } }),
        }),
        () => {},
        new AbortController().signal,
      );
      expect(result.status).toBe('succeeded');
      expect(result.usage).toMatchObject({ costUsd: 0, costKnown: pricing !== undefined });
      expect(result.argv).not.toContain('--max-budget-usd');
    },
  );
  it('runs with a per-run CODEX_HOME and reads -o output', async () => {
    const home = tmp();
    const adapter = new CodexAdapter({
      bin: fakeBin('codex'),
      factoryHome: home,
      pricing: { input: 1, output: 2 },
    });
    expect(await adapter.version()).toBe('0.50.0');
    const cwd = gitRepo();
    const sc = scenario({
      turns: [
        {
          files: { 'web/x.ts': 'x' },
          report: validReport,
          input_tokens: 1_000_000,
          output_tokens: 1_000_000,
        },
      ],
    });
    const req = request(cwd, { env: { FAKE_SCENARIO: sc }, role: role({ harness: 'codex' }) });
    const r = await adapter.run(req, () => {}, new AbortController().signal);
    expect(r.status).toBe('succeeded');
    expect(r.output).toEqual(validReport);
    expect(r.usage).toEqual({
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      costUsd: 3,
      costSource: 'estimated',
      costKnown: true,
    });
    expect(readFileSync(join(cwd, 'web/x.ts'), 'utf8')).toBe('x');
    expect(readFileSync(runPaths(home, req.runId).promptPath, 'utf8')).toContain(
      'You are the backend developer.',
    );
  });

  it('repairs through resume', async () => {
    const adapter = new CodexAdapter({ bin: fakeBin('codex'), factoryHome: tmp() });
    const sc = scenario({
      turns: [{ report: { nope: 1 } }, { when: { resume: true }, report: validReport }],
    });
    const r = await adapter.run(
      request(gitRepo(), { env: { FAKE_SCENARIO: sc } }),
      () => {},
      new AbortController().signal,
    );
    expect(r.status).toBe('succeeded');
    const repair = r.argv.slice(r.argv.indexOf('&&'));
    expect(repair).toContain('resume');
    expect(repair[repair.indexOf('--sandbox') + 1]).toBe('read-only');
    expect(repair).toEqual(expect.arrayContaining(['shell_tool', 'unified_exec', 'mcp_servers={}']));
  });
});
