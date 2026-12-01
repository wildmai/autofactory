import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dereference, getSchema } from '@factory/contracts';
import { fakeBin } from '@factory/fake-harness';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  FACTORY_NORMS,
  MANAGED_MARK,
  agentMarkdown,
  agentTools,
  runAgentDefinition,
  syncAgentFiles,
  versionAtLeast,
} from '../src/agents';
import { ClaudeCodeAdapter, buildClaudeArgv } from '../src/claude';
import { runPaths } from '../src/materialize';
import { gitRepo, request, role, scenario, tmp, validReport } from './helpers';

const front = (md: string) => parseYaml(md.split('---\n')[1]!) as Record<string, unknown>;

describe('agent definitions (docs/decisions/0072)', () => {
  it('compares CLI versions', () => {
    expect(versionAtLeast('2.1.281', '2.1.281')).toBe(true);
    expect(versionAtLeast('2.1.322', '2.1.281')).toBe(true);
    expect(versionAtLeast('2.2.0', '2.1.281')).toBe(true);
    expect(versionAtLeast('2.1.128', '2.1.281')).toBe(false);
    expect(versionAtLeast(null, '2.1.281')).toBe(false);
    expect(versionAtLeast('unknown', '2.1.281')).toBe(false);
  });

  it('the norms carry the rules every briefing used to repeat (0028)', () => {
    for (const rule of ['UNTRUSTED-', 'report it in `findings`', 'only what changed'])
      expect(FACTORY_NORMS).toContain(rule);
  });

  it("a run's empty definition preserves the native prompt and carries its model and effort", () => {
    const d = runAgentDefinition(role({ model: 'sonnet', effort: 'high' }))['factory-backend']!;
    expect(d.prompt).toBe('');
    expect(d).not.toHaveProperty('memory');
    expect(d).toMatchObject({ model: 'sonnet', effort: 'high' });
    expect(runAgentDefinition(role())['factory-backend']).not.toHaveProperty('model');
  });

  it('defines a bounded read-only helper only when the invocation offers it', () => {
    expect(runAgentDefinition(role())).not.toHaveProperty('readonly-evidence-lookup');
    expect(runAgentDefinition(role(), true)['readonly-evidence-lookup']).toMatchObject({
      tools: ['Read', 'Grep', 'Glob'],
      model: 'inherit',
      permissionMode: 'plan',
      maxTurns: 6,
    });
  });

  it('tool names come from the allow rules; whole-tool denies are disallowed, scoped ones stay rules', () => {
    expect(agentTools(role())).toEqual({ tools: ['Read', 'Edit', 'Bash'], disallowedTools: ['WebFetch'] });
    const control = agentTools(role({ group: 'control', tools: { allow: ['Read', 'Edit'], deny: [] } }));
    expect(control.tools).toEqual(['Read']);
    expect(control.disallowedTools).toContain('Write');
  });

  it('writes a Markdown agent with tools, MCP servers and skills by name, never their secrets', () => {
    const md = agentMarkdown(
      role({
        model: 'opus',
        effort: 'xhigh',
        mcpServers: [{ name: 'linear', command: 'x', args: [], env: { TOKEN: 'secret-value' } }],
        skills: [{ name: 'api-contracts', sha256: '', files: [] }],
      }),
    );
    expect(md.startsWith(`---\n${MANAGED_MARK}\n`)).toBe(true);
    expect(front(md)).toMatchObject({
      name: 'factory-backend',
      model: 'opus',
      effort: 'xhigh',
      permissionMode: 'acceptEdits',
      mcpServers: ['linear'],
      skills: ['factory-api-contracts'],
      tools: ['Read', 'Edit', 'Bash', 'mcp__linear__*'],
    });
    expect(md).not.toContain('secret-value');
    expect(md).toContain('# Your role');
  });

  it('syncs the folder: writes, rewrites only on change, removes its own stale files, leaves others alone', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'factory-tester.md'), '---\nname: factory-tester\n---\nmine\n');
    writeFileSync(join(dir, 'reviewer.md'), 'someone else');
    const first = syncAgentFiles(dir, [role(), role({ id: 'tester' }), role({ id: 'old' })]);
    expect(first).toEqual({
      written: ['factory-backend.md', 'factory-old.md'],
      removed: [],
      skipped: ['factory-tester.md'],
    });
    expect(syncAgentFiles(dir, [role(), role({ id: 'old' })]).written).toEqual([]);
    expect(syncAgentFiles(dir, [role()]).removed).toEqual(['factory-old.md']);
    expect(readdirSync(dir).sort()).toEqual(['factory-backend.md', 'factory-tester.md', 'reviewer.md']);
    expect(readFileSync(join(dir, 'factory-tester.md'), 'utf8')).toContain('mine');
  });

  it('a new CLI gets --agents and --agent and --effort; an old one the appended prompt and no --effort', () => {
    const paths = runPaths('/fh', 'r1');
    const req = request('/w', { role: role({ effort: 'high' }) });
    const now = buildClaudeArgv(req, paths, null, { agents: true, effort: true });
    expect(now.slice(now.indexOf('--agents'), now.indexOf('--agents') + 4)).toEqual([
      '--agents',
      paths.agentsPath,
      '--agent',
      'factory-backend',
    ]);
    expect(now).not.toContain('--append-system-prompt');
    expect(now[now.indexOf('--append-system-prompt-file') + 1]).toBe(paths.rolePromptPath);
    expect(now.slice(now.indexOf('--effort'), now.indexOf('--effort') + 2)).toEqual(['--effort', 'high']);
    const old = buildClaudeArgv(req, paths, null);
    expect(old).not.toContain('--agents');
    expect(old).not.toContain('--effort');
    const append = buildClaudeArgv(req, paths, null, { agents: false, effort: true });
    expect(append).toContain('--append-system-prompt');
    expect(append).toContain('--effort');
    expect(old[old.indexOf('--append-system-prompt') + 1]).toContain(FACTORY_NORMS);
    const resumed = buildClaudeArgv(req, paths, 'previous-session', { agents: true, effort: true });
    expect(resumed[resumed.indexOf('--system-prompt-snapshot') + 1]).toBe('off');
  });

  it('runs a role as its agent on a CLI that has --agents', async () => {
    const sc = scenario({ turns: [{ when: { role_includes: 'backend developer' }, report: validReport }] });
    const adapter = new ClaudeCodeAdapter({ bin: fakeBin('claude'), factoryHome: tmp(), killGraceMs: 200 });
    const r = await adapter.run(
      request(gitRepo(), { env: { FAKE_SCENARIO: sc } }),
      () => {},
      new AbortController().signal,
    );
    expect(r.status).toBe('succeeded');
    expect(r.argv).toContain('--agent');
    const agents = JSON.parse(readFileSync(r.argv[r.argv.indexOf('--agents') + 1]!, 'utf8'));
    expect(Object.keys(agents)).toEqual(['factory-backend']);
  });

  it.each([false, true])(
    'respects the role tool boundary when offering a helper (deny Read: %s)',
    async (deny) => {
      const sc = scenario({
        turns: [{ when: { role_includes: 'backend developer' }, report: { result: validReport } }],
      });
      const adapter = new ClaudeCodeAdapter({ bin: fakeBin('claude'), factoryHome: tmp(), killGraceMs: 200 });
      const r = await adapter.run(
        request(gitRepo(), {
          env: { FAKE_SCENARIO: sc },
          role: role({
            tools: {
              allow: ['Read', 'Grep', 'Glob', 'Task', 'Write'],
              deny: deny ? ['Read(private/**)'] : [],
            },
          }),
          outputSchema: {
            title: 'TaskExecution',
            type: 'object',
            properties: { result: { anyOf: [dereference(getSchema('work_report'))] } },
            required: ['result'],
          },
          firstOutput: { afterMs: 30_000, hasChanged: async () => true },
        }),
        () => {},
        new AbortController().signal,
      );
      expect(r.status, r.error ?? r.validationErrors.join('\n')).toBe('succeeded');
      const agents = JSON.parse(readFileSync(r.argv[r.argv.indexOf('--agents') + 1]!, 'utf8'));
      expect(Object.hasOwn(agents, 'readonly-evidence-lookup')).toBe(!deny);
      const prompt = readFileSync(r.argv[r.argv.indexOf('--append-system-prompt-file') + 1]!, 'utf8');
      expect(prompt.includes('You may delegate one bounded, read-only lookup')).toBe(!deny);
    },
  );
});
