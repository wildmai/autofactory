import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateAgainst } from '@factory/contracts';
import { fakeBin } from '@factory/fake-harness';
import { describe, expect, it } from 'vitest';
import {
  ClaudeCodeAdapter,
  WORKER_UTILITIES,
  buildClaudeArgv,
  checkCommandRules,
  parseClaudeLine,
  runPaths,
  runtimeRules,
  throttleEvents,
  withTempDir,
} from '../src/index';
import type { HarnessEvent } from '../src/types';
import { gitRepo, request, role, scenario, tmp, validReport } from './helpers';

const paths = runPaths('/fh', 'r1');

describe('runPaths (docs/decisions/0057)', () => {
  it("puts a project's run in its folder, the CLI's inputs in run/ and the transcript beside them", () => {
    const p = runPaths('/fh', 'r9', 'shop');
    expect(p.artifactDir).toBe(join('/fh', 'projects', 'shop', 'runs', 'r9'));
    expect(p.transcriptPath).toBe(join('/fh', 'projects', 'shop', 'runs', 'r9', 'transcript.jsonl'));
    expect(p.runDir).toBe(join('/fh', 'projects', 'shop', 'runs', 'r9', 'run'));
    expect(p.mcpPath).toBe(join(p.runDir, 'mcp.json'));
    expect(runPaths('/fh', 'r9').artifactDir).toBe(join('/fh', 'artifacts', 'r9'));
  });
});

describe('buildClaudeArgv', () => {
  it('builds the section 8.1 command line for a worker', () => {
    const argv = buildClaudeArgv(request('/w'), paths, null);
    expect(argv.slice(0, 4)).toEqual(['-p', '--output-format', 'stream-json', '--verbose']);
    const at = (f: string) => argv[argv.indexOf(f) + 1];
    expect(JSON.parse(at('--json-schema')!).title).toBe('WorkReport');
    expect(JSON.parse(at('--json-schema')!).$schema).toBeUndefined();
    expect(at('--permission-mode')).toBe('acceptEdits');
    expect(at('--allowedTools')).toBe(['Read', 'Edit', 'Bash(npm test:*)', ...WORKER_UTILITIES].join(','));
    expect(at('--disallowedTools')).toBe('Bash(git push:*),WebFetch');
    expect(at('--mcp-config')).toBe(join('/fh', 'runs', 'r1', 'mcp.json'));
    expect(argv).toContain('--strict-mcp-config');
    expect(at('--settings')).toBe(join('/fh', 'runs', 'r1', 'settings.json'));
    // Docs/decisions/0063: no turn limit; the run ends by time (the timeout) or cost (--max-budget-usd).
    expect(argv).not.toContain('--max-turns');
    expect(argv).not.toContain('--max-budget-usd');
    expect(at('--add-dir')).toBe(join('/fh', 'runs', 'r1', 'scratch'));
    expect(at('--append-system-prompt')).toContain(
      `use ${join('/fh', 'runs', 'r1', 'scratch')} (also $TMPDIR), not /tmp`,
    );
    expect(argv).not.toContain('--resume');
    expect(argv).not.toContain('--model');
  });

  it('forces plan mode and read-only tools for control roles', () => {
    const argv = buildClaudeArgv(
      request('/w', { role: role({ group: 'control', tools: { allow: ['Edit'], deny: [] } }) }),
      paths,
      null,
    );
    expect(argv[argv.indexOf('--permission-mode') + 1]).toBe('plan');
    expect(argv[argv.indexOf('--allowedTools') + 1]).toBe('Read,Grep,Glob');
    expect(argv[argv.indexOf('--disallowedTools') + 1]).toBe('Edit,Write,MultiEdit,NotebookEdit');
    expect(argv).not.toContain('--add-dir');
  });

  it('gives a control role the rules it is configured with, except write tools (0035)', () => {
    const tools = {
      allow: [
        'Read',
        'Bash(gh repo view:*)',
        'WebSearch',
        'Write(docs/**)',
        'MultiEdit',
        'mcp__docs__search',
      ],
      deny: ['Bash(gh api:*)'],
    };
    const argv = buildClaudeArgv(request('/w', { role: role({ group: 'control', tools }) }), paths, null);
    expect(argv[argv.indexOf('--permission-mode') + 1]).toBe('plan');
    expect(argv[argv.indexOf('--allowedTools') + 1]).toBe(
      'Read,Grep,Glob,Bash(gh repo view:*),WebSearch,mcp__docs__search',
    );
    expect(argv[argv.indexOf('--disallowedTools') + 1]).toBe(
      'Bash(gh api:*),Edit,Write,MultiEdit,NotebookEdit',
    );
  });

  it("lets workers run the project's check commands as they are, never control roles", () => {
    const checkCommands = ['[ ! -d tests ] || node --test tests/*.test.mjs', 'test -f site/index.html'];
    const worker = buildClaudeArgv(request('/w', { checkCommands }), paths, null);
    expect(worker[worker.indexOf('--allowedTools') + 1]!.split(',').slice(0, 9)).toEqual([
      'Read',
      'Edit',
      'Bash(npm test:*)',
      'Bash([ ! -d tests ] || node --test tests/*.test.mjs)',
      'Bash([ ! -d tests ])',
      'Bash(node --test tests/*.test.mjs)',
      'Bash(test -f site/index.html)',
      // 0023: the programs those checks run, with any arguments.
      'Bash(node:*)',
      'Bash(test:*)',
    ]);
    const control = buildClaudeArgv(
      request('/w', {
        checkCommands,
        role: role({ group: 'control', tools: { allow: ['Read'], deny: [] } }),
      }),
      paths,
      null,
    );
    expect(control[control.indexOf('--allowedTools') + 1]).toBe('Read,Grep,Glob');
    expect(checkCommandRules(['echo a,b', 'npm test'])).toEqual(['Bash(npm test)']);
  });

  it('allows only the plain programs that check commands run (0023)', () => {
    expect(
      runtimeRules([
        'CI=1 pnpm -s test && ./scripts/x.sh',
        'python3 -m pytest | tee out',
        'node a.js; $(rm)',
      ]),
    ).toEqual(['Bash(pnpm:*)', 'Bash(python3:*)', 'Bash(tee:*)', 'Bash(node:*)']);
  });

  it('gives a read-only (plan mode) worker no runtime, utilities or scratch dir (0023)', () => {
    const argv = buildClaudeArgv(
      request('/w', {
        checkCommands: ['node --test'],
        role: role({ permissions: { claude: { permission_mode: 'plan' }, codex: { sandbox: 'read-only' } } }),
      }),
      paths,
      null,
    );
    const allow = argv[argv.indexOf('--allowedTools') + 1]!;
    expect(allow).not.toContain('Bash(node:*)');
    expect(allow).not.toContain('Bash(ls:*)');
    expect(argv).not.toContain('--add-dir');
  });

  it('runs an unrestricted worker with bypassPermissions and no tool rules (0062)', () => {
    const open = {
      claude: { permission_mode: 'bypassPermissions' as const },
      codex: { sandbox: 'danger-full-access' as const },
    };
    const argv = buildClaudeArgv(
      request('/w', { checkCommands: ['npm test'], role: role({ permissions: open }) }),
      paths,
      null,
    );
    expect(argv[argv.indexOf('--permission-mode') + 1]).toBe('bypassPermissions');
    expect(argv).not.toContain('--allowedTools');
    expect(argv).not.toContain('--disallowedTools');
    expect(argv).toContain('--add-dir');
    // A control role stays read-only whatever its permissions say.
    const control = buildClaudeArgv(
      request('/w', { role: role({ group: 'control', permissions: open }) }),
      paths,
      null,
    );
    expect(control[control.indexOf('--permission-mode') + 1]).toBe('plan');
    expect(control[control.indexOf('--disallowedTools') + 1]).toContain('Edit');
  });

  it('adds --model and --resume when given', () => {
    const argv = buildClaudeArgv(request('/w', { role: role({ model: 'opus' }) }), paths, 'sess-1');
    expect(argv[argv.indexOf('--model') + 1]).toBe('opus');
    expect(argv[argv.indexOf('--resume') + 1]).toBe('sess-1');
  });

  it('enables a role-assigned MCP server while retaining explicit denials and tool-free scope', () => {
    const req = request('/w', {
      role: role({
        mcpServers: [{ name: 'browser-preview', command: 'browser', args: [], env: {} }],
        tools: { allow: ['Read'], deny: ['mcp__browser-preview__browser_install'] },
      }),
    });
    const argv = buildClaudeArgv(req, paths, null);
    expect(argv[argv.indexOf('--allowedTools') + 1]).toContain('mcp__browser-preview__*');
    expect(argv[argv.indexOf('--disallowedTools') + 1]).toContain('mcp__browser-preview__browser_install');
    const report = buildClaudeArgv(req, paths, null, { agents: false }, true);
    expect(report[report.indexOf('--tools') + 1]).toBe('');
    expect(report[report.indexOf('--mcp-config') + 1]).toBe('{"mcpServers":{}}');
  });
});

describe('parseClaudeLine against a real 2.1.309 stream', () => {
  const lines = readFileSync(join(__dirname, 'fixtures/claude-2.1.309-stream.jsonl'), 'utf8')
    .trim()
    .split('\n');
  const infos = lines.map(parseClaudeLine);

  it('reads permission_denials from the result event, with the rule that would allow each (0023, 0037)', () => {
    const info = parseClaudeLine(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'ok',
        usage: {},
        permission_denials: [
          { tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'node -e "1"\n  && ls' } },
          { tool_name: 'Write', tool_use_id: 't2', tool_input: { file_path: '/tmp/x.mjs', content: 'x' } },
        ],
      }),
    );
    expect(info.refusals).toEqual([
      { tool: 'Bash', detail: 'node -e "1" && ls', rule: 'Bash(node:*)' },
      { tool: 'Write', detail: '/tmp/x.mjs', rule: 'Write' },
    ]);
    expect(parseClaudeLine(JSON.stringify({ type: 'result', usage: {} })).refusals).toBeUndefined();
  });

  it('takes the session id from the first event', () => {
    expect(infos[0]!.sessionId).toBe('932137fc-5ca9-4c99-916c-b67033879b36');
  });

  it('reads structured_output, cost and usage from the result event', () => {
    const final = infos.find((i) => i.final)!;
    expect(final.final!.output).toEqual({ ok: true, word: 'pong' });
    expect(final.final!.isError).toBe(false);
    expect(final.usage!.costUsd).toBeCloseTo(0.080884);
    expect(final.usage!.outputTokens).toBe(74);
  });

  it('maps tool use to a tool event', () => {
    expect(
      infos.flatMap((i) => i.events).some((e) => e.kind === 'tool' && e.text.startsWith('StructuredOutput')),
    ).toBe(true);
  });
});

describe('parseClaudeLine on resumed sessions (2.1.311, docs/decisions/0030)', () => {
  // r1 then r2..r6 resume one session; f5 and f7 are fresh. A resumed result reports the whole session's cost.
  const results = JSON.parse(
    readFileSync(join(__dirname, 'fixtures/claude-2.1.311-resume-results.json'), 'utf8'),
  ) as Array<{ _name: string; total_cost_usd: number }>;
  const byName = new Map(results.map((r) => [r._name, r]));
  const cost = (name: string) => parseClaudeLine(JSON.stringify(byName.get(name))).usage!.costUsd!;
  const total = (name: string) => byName.get(name)!.total_cost_usd;

  it('takes the reported cost of a fresh session as it is', () => {
    expect(cost('r1')).toBe(total('r1'));
    expect(cost('f5')).toBe(total('f5'));
    expect(cost('f7')).toBe(total('f7'));
  });

  it("counts only this invocation's share of a resumed session", () => {
    for (const [now, before] of [
      ['r2', 'r1'],
      ['r3', 'r2'],
      ['r4', 'r3'],
      ['r5', 'r4'],
      ['r6', 'r5'],
    ] as const) {
      const truth = total(now) - total(before);
      expect(cost(now)).toBeLessThan(total(now));
      expect(Math.abs(cost(now) - truth) / truth).toBeLessThan(0.02);
    }
  });

  it('adds up to the session total over the whole session', () => {
    const sum = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'].reduce((s, n) => s + cost(n), 0);
    expect(sum).toBeCloseTo(total('r6'), 4);
  });
});

describe('parseClaudeLine on a usage limit', () => {
  const resetsAt = 1792993200; // 2026-10-26T05:40:00Z
  const info = { status: 'rejected', resetsAt, rateLimitType: 'five_hour' };

  it('reads the reset time from a rejected rate_limit_event and the 429 message', () => {
    const event = parseClaudeLine(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: info }));
    expect(event.usageLimit).toEqual({ resetsAt: '2026-10-26T05:40:00.000Z' });
    const message = parseClaudeLine(
      JSON.stringify({
        type: 'assistant',
        error: 'rate_limit',
        api_error_status: 429,
        api_error: 'usage_limit_reached',
        api_error_params: { rate_limit_info: info },
        message: { content: [{ type: 'text', text: "You've hit your session limit" }] },
      }),
    );
    expect(message.usageLimit).toEqual({ resetsAt: '2026-10-26T05:40:00.000Z' });
  });

  it('ignores accepted calls', () => {
    const allowed = { type: 'rate_limit_event', rate_limit_info: { ...info, status: 'allowed' } };
    expect(parseClaudeLine(JSON.stringify(allowed)).usageLimit).toBeUndefined();
  });
});

describe('ClaudeCodeAdapter with the fake harness', () => {
  const adapter = () =>
    new ClaudeCodeAdapter({ bin: fakeBin('claude'), factoryHome: tmp(), killGraceMs: 200 });

  it('reports its version', async () => {
    expect(await adapter().version()).toBe('2.1.326');
  });

  it('reports a usage limit with its reset time instead of a crash', async () => {
    const sc = scenario({ turns: [{ usage_limit: { resets_at: 1792993200 } }] });
    const r = await adapter().run(
      request(gitRepo(), { env: { FAKE_SCENARIO: sc } }),
      () => {},
      new AbortController().signal,
    );
    expect(r).toMatchObject({
      status: 'failed',
      exitCode: 1,
      usageLimit: { resetsAt: '2026-10-26T05:40:00.000Z' },
    });
    expect(r.error).toMatch(/^usage_limit: .*resets at 2026-10-26T05:40:00.000Z/);
  });

  it('runs, streams events, writes files and returns a valid report', async () => {
    const cwd = gitRepo();
    const sc = scenario({
      turns: [
        {
          events: [
            { type: 'text', text: 'working' },
            { type: 'tool', name: 'Edit', input: { file_path: 'src/a.ts' } },
          ],
          files: { 'src/a.ts': 'export const a = 1;\n' },
          report: validReport,
          cost_usd: 0.25,
        },
      ],
    });
    const events: HarnessEvent[] = [];
    const r = await adapter().run(
      request(cwd, { env: { FAKE_SCENARIO: sc } }),
      (e) => events.push(e),
      new AbortController().signal,
    );
    expect(r.status).toBe('succeeded');
    expect(r.output).toEqual(validReport);
    expect(r.sessionId).toMatch(/[0-9a-f-]{36}/);
    expect(r.usage).toMatchObject({ costUsd: 0.25, costSource: 'reported' });
    expect(readFileSync(join(cwd, 'src/a.ts'), 'utf8')).toContain('a = 1');
    expect(events.map((e) => e.kind)).toEqual(['message', 'message', 'tool', 'usage', 'result']);
    expect(readFileSync(r.transcriptPath, 'utf8').trim().split('\n')).toHaveLength(5); // init, text, tool call, its result, result
    expect(r.argv[0]).toBe(fakeBin('claude'));
  });

  it('keeps running through a failing tool, NULs in the output and an event sink that throws (0034)', async () => {
    const cwd = gitRepo();
    const sc = scenario({
      turns: [
        {
          events: [
            {
              type: 'tool_error',
              name: 'Bash',
              input: { command: 'cat logo.png' },
              error: 'exit 1: bin\u0000ary',
            },
            { type: 'text', text: 'the file is bin\u0000ary; moving on' },
          ],
          files: { 'src/a.ts': 'export const a = 1;\n' },
          report: { ...validReport, summary: 'Implemented\u0000 it' },
        },
      ],
    });
    const seen: HarnessEvent[] = [];
    const r = await adapter().run(
      request(cwd, { env: { FAKE_SCENARIO: sc } }),
      (e) => {
        seen.push(e);
        throw new Error('the log is full');
      },
      new AbortController().signal,
    );
    expect(r.status).toBe('succeeded');
    expect((r.output as { summary: string }).summary).toBe('Implemented it');
    expect(seen.map((e) => e.kind)).toEqual(['message', 'tool', 'tool', 'message', 'usage', 'result']);
    expect(seen[2]!.text).toBe('tool failed: exit 1: binary');
    expect(seen.every((e) => !e.text.includes('\u0000'))).toBe(true);
  });

  it('repairs invalid output in the same session even above the cost reference', async () => {
    const sc = scenario({
      turns: [
        { report: { status: 'done' } },
        {
          when: { resume: true, prompt_includes: '"required":["next_step","status","summary"' },
          report_raw: JSON.stringify(validReport),
        },
      ],
    });
    const r = await adapter().run(
      request(gitRepo(), {
        env: { FAKE_SCENARIO: sc },
        role: role({ budget: { max_minutes: 30, max_cost_usd: 0.001 } }),
      }),
      () => {},
      new AbortController().signal,
    );
    expect(r.status).toBe('succeeded');
    expect(r.argv).not.toContain('--max-budget-usd');
    expect(r.argv).toContain('&&');
    const repair = r.argv.slice(r.argv.indexOf('&&'));
    expect(repair).toContain('--resume');
    expect(repair[repair.indexOf('--permission-mode') + 1]).toBe('default');
    expect(repair[repair.indexOf('--tools') + 1]).toBe('');
    expect(repair[repair.indexOf('--mcp-config') + 1]).toBe('{"mcpServers":{}}');
    expect(r.usage.costUsd).toBeCloseTo(0.02);
  });

  it('accepts the empty wait object sent by StructuredOutput and preserves canonical report validation', async () => {
    const wire = { ...validReport, next_step: null, wait: {} };
    const req = request(gitRepo(), { env: { FAKE_SCENARIO: scenario({ turns: [{ report: wire }] }) } });
    const argv = buildClaudeArgv(req, paths, null);
    const schema = JSON.parse(argv[argv.indexOf('--json-schema') + 1]!);
    expect(validateAgainst(schema, wire).ok).toBe(true);
    expect(validateAgainst(schema, { ...wire, wait: { minutes: 1 } }).ok).toBe(false);
    const result = await adapter().run(req, () => {}, new AbortController().signal);
    expect(result.status).toBe('succeeded');
    expect(result.output).toEqual({ ...validReport, next_step: null });
    expect(result.argv).not.toContain('--resume');
  });

  it('returns invalid_output when the repair turn is still invalid', async () => {
    const sc = scenario({ turns: [{ report: { status: 'done' }, times: 5 }] });
    const r = await adapter().run(
      request(gitRepo(), { env: { FAKE_SCENARIO: sc } }),
      () => {},
      new AbortController().signal,
    );
    expect(r.status).toBe('invalid_output');
    expect(r.validationErrors.join()).toContain('summary');
    expect(r.output).toEqual({ status: 'done' });
    expect(r.argv.filter((arg) => arg === '&&')).toHaveLength(1);
  });

  it('falls back to JSON in the result text when there is no structured output', async () => {
    const sc = scenario({
      turns: [
        {
          when: { resume: false, prompt_includes: '"required":["next_step","status","summary"' },
          report_raw: `Here you go:\n\`\`\`json\n${JSON.stringify(validReport)}\n\`\`\``,
        },
      ],
    });
    const r = await adapter().run(
      request(gitRepo(), { env: { FAKE_SCENARIO: sc } }),
      () => {},
      new AbortController().signal,
    );
    expect(r.status).toBe('succeeded');
    expect(r.output).toEqual(validReport);
  });

  it('passes the previous text answer as evidence to the report-only turn', async () => {
    const summary = 'The default branch has no tracked files.';
    const sc = scenario({
      turns: [
        { when: { resume: false }, report_raw: summary },
        {
          when: { resume: true, prompt_includes: JSON.stringify(summary) },
          report_raw: JSON.stringify({ ...validReport, summary }),
        },
      ],
    });
    const r = await adapter().run(
      request(gitRepo(), { env: { FAKE_SCENARIO: sc } }),
      () => {},
      new AbortController().signal,
    );
    expect(r.status).toBe('succeeded');
    expect(r.output).toEqual({ ...validReport, summary });
  });

  it('starts a briefing-only run with tools disabled and no plan mode', async () => {
    const sc = scenario({ turns: [{ report: validReport }] });
    const r = await adapter().run(
      request(gitRepo(), { briefingOnly: true, env: { FAKE_SCENARIO: sc } }),
      () => {},
      new AbortController().signal,
    );
    expect(r.status).toBe('succeeded');
    expect(r.argv[r.argv.indexOf('--tools') + 1]).toBe('');
    expect(r.argv[r.argv.indexOf('--permission-mode') + 1]).toBe('default');
  });

  it('kills the process group on timeout', async () => {
    const sc = scenario({ turns: [{ sleep_ms: 10_000, report: validReport }] });
    const started = Date.now();
    const r = await adapter().run(
      request(gitRepo(), { env: { FAKE_SCENARIO: sc }, timeoutMs: 500 }),
      () => {},
      new AbortController().signal,
    );
    expect(r.status).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('reports a crash as failed', async () => {
    const sc = scenario({ turns: [{ exit_code: 1, is_error: true }] });
    const r = await adapter().run(
      request(gitRepo(), { env: { FAKE_SCENARIO: sc } }),
      () => {},
      new AbortController().signal,
    );
    expect(r.status).toBe('failed');
    expect(r.exitCode).toBe(1);
  });

  it('repairs a schema-valid report that fails its caller-defined exit gate in the same session', async () => {
    const sc = scenario({
      turns: [
        { when: { resume: false }, report: { ...validReport, summary: '' } },
        { when: { prompt_includes: 'failed the required exit gate' }, report: validReport },
      ],
    });
    const r = await adapter().run(
      request(gitRepo(), {
        env: { FAKE_SCENARIO: sc },
        validateOutput: (output) =>
          (output as { summary: string }).summary.trim() ? [] : ['Provide the observed result.'],
      }),
      () => {},
      new AbortController().signal,
    );
    expect(r.status).toBe('succeeded');
    expect(r.argv).toContain('--resume');
    expect(r.output).toMatchObject({ summary: validReport.summary });
  });

  it('fails provider admission after three initial retries without starting report repair', async () => {
    const sc = scenario({
      turns: [
        {
          events: [1, 2, 3].map((attempt) => ({ type: 'api_retry', attempt, retry_delay_ms: 1000 })),
          sleep_ms: 2000,
          report: validReport,
        },
      ],
    });
    const seen: HarnessEvent[] = [];
    const r = await adapter().run(
      request(gitRepo(), { env: { FAKE_SCENARIO: sc } }),
      (e) => seen.push(e),
      new AbortController().signal,
    );
    expect(r.status).toBe('failed');
    expect(r.error).toContain('harness_api_unavailable');
    expect(r.argv).not.toContain('&&');
    expect(seen.filter((e) => e.kind === 'error' && e.text.includes('API retry'))).toHaveLength(3);
  });

  it('admits a recovered transient request and preserves retries after model output', async () => {
    for (const events of [
      [1, 2].map((attempt) => ({ type: 'api_retry' as const, attempt })),
      [
        { type: 'text' as const, text: 'Examining the assigned behavior.' },
        ...[1, 2, 3].map((attempt) => ({ type: 'api_retry' as const, attempt })),
      ],
    ]) {
      const sc = scenario({ turns: [{ events, report: validReport }] });
      const r = await adapter().run(
        request(gitRepo(), { env: { FAKE_SCENARIO: sc } }),
        () => {},
        new AbortController().signal,
      );
      expect(r.status).toBe('succeeded');
    }
  });

  it('stops when aborted', async () => {
    const sc = scenario({ turns: [{ sleep_ms: 10_000, report: validReport }] });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const r = await adapter().run(request(gitRepo(), { env: { FAKE_SCENARIO: sc } }), () => {}, ac.signal);
    expect(r.status).toBe('failed');
    expect(r.error).toBe('cancelled');
  });

  it('preserves incomplete accounting when productive output is interrupted before its receipt', async () => {
    const sc = scenario({
      turns: [
        {
          events: [{ type: 'text', text: 'H00 observed investigation' }],
          sleep_ms: 5000,
          report: validReport,
        },
      ],
    });
    const controller = new AbortController();
    const result = await adapter().run(
      request(gitRepo(), { env: { FAKE_SCENARIO: sc } }),
      (event) => {
        if (event.text === 'H00 observed investigation') controller.abort();
      },
      controller.signal,
    );
    expect(result.error).toBe('cancelled');
    expect(result.usage).toMatchObject({ incomplete: true, costKnown: false, costUsd: 0 });
  });

  it('resumes a stored session', async () => {
    const sc = scenario({ turns: [{ report: validReport }] });
    const r = await adapter().run(
      request(gitRepo(), { env: { FAKE_SCENARIO: sc }, resumeSessionId: 'abc-session' }),
      () => {},
      new AbortController().signal,
    );
    expect(r.sessionId).toBe('abc-session');
  });

  it("counts only a resumed run's own cost, not the session's earlier runs (0030)", async () => {
    const sc = scenario({ turns: [{ report: validReport, cost_usd: 0.5 }] });
    const run = (resumeSessionId?: string, resumeSessionCostUsd?: number) =>
      adapter().run(
        request(gitRepo(), { env: { FAKE_SCENARIO: sc }, resumeSessionId, resumeSessionCostUsd }),
        () => {},
        new AbortController().signal,
      );
    const first = await run();
    expect(first.usage).toMatchObject({ costUsd: 0.5, sessionCostUsd: 0.5 });
    const second = await run(first.sessionId!, first.usage.sessionCostUsd);
    expect(second.usage).toMatchObject({ costUsd: 0.5, sessionCostUsd: 1 });
  });

  it('subtracts the earlier session cost when --max-budget-usd stops a resumed run (0030)', async () => {
    const sc = scenario({
      turns: [
        { when: { resume: false }, report: validReport, cost_usd: 1.4 },
        { when: { resume: true }, max_budget_stop: true, cost_usd: 1.6 },
      ],
    });
    const run = (resumeSessionId?: string, resumeSessionCostUsd?: number) =>
      adapter().run(
        request(gitRepo(), { env: { FAKE_SCENARIO: sc }, resumeSessionId, resumeSessionCostUsd }),
        () => {},
        new AbortController().signal,
      );
    const first = await run();
    const stopped = await run(first.sessionId!, first.usage.sessionCostUsd);
    expect(stopped.status).toBe('failed');
    expect(stopped.error).toBe('provider_budget_exceeded');
    expect(stopped.usage.costUsd).toBeCloseTo(1.6);
    expect(stopped.usage.sessionCostUsd).toBeCloseTo(3);
  });

  it('deletes the per-run MCP config after the run', async () => {
    const home = tmp();
    const a = new ClaudeCodeAdapter({
      bin: fakeBin('claude'),
      factoryHome: home,
      resolveSecret: async () => 'pg-password',
    });
    const sc = scenario({ turns: [{ report: validReport }] });
    const req = request(gitRepo(), {
      env: { FAKE_SCENARIO: sc },
      role: role({
        mcpServers: [{ name: 'pg', command: 'pg-mcp', args: [], env: { PGPASSWORD: 'secret:pg' } }],
      }),
    });
    const r = await a.run(req, () => {}, new AbortController().signal);
    expect(r.status).toBe('succeeded');
    expect(existsSync(runPaths(home, req.runId).mcpPath)).toBe(false);
    // Docs/decisions/0069: the run's temporary files go with it; its prompt stays for the record.
    expect(existsSync(runPaths(home, req.runId).scratchDir)).toBe(false);
    expect(existsSync(runPaths(home, req.runId).promptPath)).toBe(true);
  });

  it('points TMPDIR, TEMP and TMP at the scratch folder, whatever case the operator used (0069)', () => {
    expect(withTempDir({ PATH: '/bin', Temp: 'C:\\T', tmp: 'x', TMPDIR: '/tmp' }, '/s')).toEqual({
      PATH: '/bin',
      TMPDIR: '/s',
      TEMP: '/s',
      TMP: '/s',
    });
  });
});

describe('throttleEvents', () => {
  it('passes at most 2 per second but always passes results and errors', () => {
    let t = 0;
    const got: string[] = [];
    const send = throttleEvents(
      (e) => got.push(e.text),
      2,
      () => t,
    );
    const ev = (kind: HarnessEvent['kind'], text: string) => send({ ts: '', kind, text });
    ev('message', 'a');
    ev('message', 'b');
    ev('message', 'c');
    ev('result', 'r');
    t = 1000;
    ev('tool', 'd');
    expect(got).toEqual(['a', 'b', 'r', 'd']);
  });
});
