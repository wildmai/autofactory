// Docs/decisions/0080: approval rules. A role's ask rules are PreToolUse hooks; a matching call defers the run until
// a person decides, and a resumed run hands the hook the decision.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fakeBin } from '@factory/fake-harness';
import { describe, expect, it } from 'vitest';
import {
  ClaudeCodeAdapter,
  CodexAdapter,
  type ToolApproval,
  approvalHookCommand,
  approvalHooks,
  matchingAskRule,
  materializeClaude,
  parseClaudeLine,
  runPaths,
} from '../src/index';
import { gitRepo, request, role, scenario, tmp, validReport } from './helpers';

/** Runs the hook's command as Claude Code would, in a shell: the call on stdin, the decision on stdout. */
function hook(call: object, decisions: ToolApproval[] | null, mode: 'defer' | 'deny' = 'defer') {
  const out = execFileSync('sh', ['-c', approvalHookCommand(decisions ?? [], mode, process.execPath)], {
    input: JSON.stringify(call),
  }).toString();
  return JSON.parse(out).hookSpecificOutput as {
    permissionDecision: string;
    permissionDecisionReason: string;
  };
}

const publish = {
  tool_use_id: 'toolu_1',
  tool_name: 'Bash',
  tool_input: { command: 'npm publish --tag next', description: 'Publish the package' },
};
const decided = (over: Partial<ToolApproval> = {}): ToolApproval => ({
  id: 'toolu_1',
  tool: 'Bash',
  input: { command: 'npm publish --tag next' },
  behavior: 'allow',
  reason: null,
  ...over,
});

describe('the approval hook', () => {
  it('defers a call nobody decided, or denies it in a run that cannot wait', () => {
    expect(hook(publish, null).permissionDecision).toBe('defer');
    expect(hook(publish, []).permissionDecision).toBe('defer');
    const denied = hook(publish, [], 'deny');
    expect(denied.permissionDecision).toBe('deny');
    expect(denied.permissionDecisionReason).toMatch(/cannot wait/);
  });

  it('answers the decided call, and the same call issued again, by its tool and input', () => {
    expect(hook(publish, [decided()]).permissionDecision).toBe('allow');
    // Issued again after a parallel batch: a new id, other words in the description, the same command.
    const again = {
      ...publish,
      tool_use_id: 'toolu_2',
      tool_input: { command: 'npm publish --tag next', description: 'Retry' },
    };
    expect(hook(again, [decided()]).permissionDecision).toBe('allow');
    const other = { ...publish, tool_use_id: 'toolu_3', tool_input: { command: 'npm publish' } };
    expect(hook(other, [decided()]).permissionDecision).toBe('defer');
    // Docs/decisions/0086: the id alone decides nothing; the input must be the one the person saw.
    const changed = { ...publish, tool_input: { command: 'npm publish --tag latest' } };
    expect(hook(changed, [decided()]).permissionDecision).toBe('defer');
  });

  it('fails closed: a call it cannot read, or decisions it cannot read, is blocked (exit 2)', () => {
    const bad = spawnSync('sh', ['-c', approvalHookCommand([], 'defer', process.execPath)], {
      input: 'not json',
    });
    expect(bad.status).toBe(2);
    expect(String(bad.stderr)).toMatch(/blocked/);
    const broken = approvalHookCommand([], 'defer', process.execPath).replace(
      / \S+ defer$/,
      ' bm90IGpzb24= defer',
    );
    expect(spawnSync('sh', ['-c', broken], { input: JSON.stringify(publish) }).status).toBe(2);
  });

  it('reads nothing from the run folder: its decisions are in its command', () => {
    const command = approvalHookCommand([decided()], 'defer', '/usr/bin/node');
    expect(command).toMatch(/^"\/usr\/bin\/node" -e "eval\(/);
    expect(command).not.toMatch(/approvals\.json|\.mjs/);
  });

  it("hands the agent a person's reason to decline", () => {
    const d = hook(publish, [decided({ behavior: 'deny', reason: 'not on a Friday' })]);
    expect(d).toMatchObject({
      permissionDecision: 'deny',
      permissionDecisionReason: 'A person declined this call: not on a Friday',
    });
  });
});

describe('approvalHooks', () => {
  it('gives each ask rule a handler: its tool as the matcher, the rule as `if`', () => {
    const h = approvalHooks(
      ['Bash(npm publish:*)', 'Bash(./deploy prod*)', 'mcp__deploy__promote', ' '],
      'defer',
    ) as {
      PreToolUse: Array<{ matcher: string; hooks: Array<{ if?: string; command: string }> }>;
    };
    expect(h.PreToolUse.map((g) => g.matcher)).toEqual(['Bash', 'mcp__deploy__promote']);
    expect(h.PreToolUse[0]!.hooks.map((x) => x.if)).toEqual(['Bash(npm publish:*)', 'Bash(./deploy prod*)']);
    // A bare tool name needs no `if`: every call of the tool asks.
    expect(h.PreToolUse[1]!.hooks[0]!.if).toBeUndefined();
    expect(h.PreToolUse[0]!.hooks[0]!.command).toBe(approvalHookCommand([], 'defer'));
    expect(approvalHooks([], 'defer')).toBeNull();
  });

  it('names the ask rule a call matched', () => {
    const ask = ['Bash(npm publish:*)', 'Bash(./scripts/deploy-prod.sh:*)', 'Edit(infra/**)'];
    expect(matchingAskRule(ask, { tool: 'Bash', input: { command: './scripts/deploy-prod.sh --now' } })).toBe(
      'Bash(./scripts/deploy-prod.sh:*)',
    );
    expect(matchingAskRule(ask, { tool: 'Bash', input: { command: 'npm publish' } })).toBe(
      'Bash(npm publish:*)',
    );
    expect(matchingAskRule(ask, { tool: 'Write', input: {} })).toBeNull();
  });
});

describe('a deferred result', () => {
  it('is read as the call that waits, not as an error', () => {
    const info = parseClaudeLine(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        stop_reason: 'tool_deferred',
        session_id: 's1',
        result: '',
        deferred_tool_use: { id: 'toolu_9', name: 'Bash', input: { command: 'npm publish' } },
      }),
    );
    expect(info.deferred).toEqual({ id: 'toolu_9', tool: 'Bash', input: { command: 'npm publish' } });
    expect(info.final?.isError).toBe(false);
  });

  it('fails when the held call’s tool is gone in the resumed session', () => {
    const info = parseClaudeLine(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        stop_reason: 'tool_deferred_unavailable',
        result: "mcp__deploy__promote isn't available, so its deferred call didn't run.",
        deferred_tool_use: { id: 'toolu_9', name: 'mcp__deploy__promote', input: {} },
      }),
    );
    expect(info.deferred).toBeUndefined();
    expect(info.final).toMatchObject({ isError: true });
    expect(info.final?.reason).toMatch(/not available/);
  });
});

describe('a run with ask rules (fake Claude runs the hooks from --settings)', () => {
  const adapter = () =>
    new ClaudeCodeAdapter({ bin: fakeBin('claude'), factoryHome: tmp(), killGraceMs: 200 });
  const asking = role({ tools: { allow: ['Read', 'Edit', 'Bash'], deny: [], ask: ['Bash(npm publish:*)'] } });
  const turn = {
    events: [
      { type: 'tool' as const, name: 'Bash', input: { command: 'npm test' } },
      { type: 'tool' as const, name: 'Bash', input: { command: 'npm publish --tag next' } },
      { type: 'text' as const, text: 'published' },
    ],
    files: { 'PUBLISHED.md': 'yes\n' },
    report: validReport,
    deny_report: { ...validReport, status: 'blocked', summary: 'A person declined the publish' },
  };

  it('fails rather than run with a Claude Code too old to defer a call (0086)', async () => {
    process.env.FAKE_CLAUDE_VERSION = '2.1.309';
    try {
      const cwd = gitRepo();
      const r = await adapter().run(
        request(cwd, { role: asking, canDefer: true, env: { FAKE_SCENARIO: scenario({ turns: [turn] }) } }),
        () => {},
        new AbortController().signal,
      );
      expect(r.status).toBe('failed');
      expect(r.error).toMatch(/need Claude Code 2\.1\.326 or later; this one is 2\.1\.309/);
      expect(existsSync(join(cwd, 'PUBLISHED.md'))).toBe(false);
    } finally {
      Reflect.deleteProperty(process.env, 'FAKE_CLAUDE_VERSION');
    }
  });

  it('ends deferred on the held call, with no repair turn, and goes on in the same session once allowed', async () => {
    const cwd = gitRepo();
    const sc = scenario({ turns: [turn] });
    const a = adapter();
    const first = await a.run(
      request(cwd, { role: asking, canDefer: true, env: { FAKE_SCENARIO: sc } }),
      () => {},
      new AbortController().signal,
    );
    expect(first.status).toBe('deferred');
    expect(first.error).toBeNull();
    expect(first.deferred).toMatchObject({ tool: 'Bash', input: { command: 'npm publish --tag next' } });
    expect(first.argv).not.toContain('&&');
    expect(existsSync(join(cwd, 'PUBLISHED.md'))).toBe(false);
    const settings = JSON.parse(readFileSync(first.argv[first.argv.indexOf('--settings') + 1]!, 'utf8'));
    expect(settings.hooks.PreToolUse[0].hooks[0].if).toBe('Bash(npm publish:*)');
    expect(settings.permissions.deny.length).toBeGreaterThan(0);

    const second = await a.run(
      request(cwd, {
        role: asking,
        canDefer: true,
        prompt: '',
        resumeSessionId: first.sessionId!,
        approvals: [{ ...first.deferred!, behavior: 'allow', reason: null }],
        env: { FAKE_SCENARIO: sc },
      }),
      () => {},
      new AbortController().signal,
    );
    expect(second.status).toBe('succeeded');
    expect(second.sessionId).toBe(first.sessionId);
    expect(second.output).toEqual(validReport);
    expect(readFileSync(join(cwd, 'PUBLISHED.md'), 'utf8')).toBe('yes\n');
  });

  it("hands the agent a person's no, and the run reports without the call", async () => {
    const cwd = gitRepo();
    const sc = scenario({ turns: [turn] });
    const a = adapter();
    const first = await a.run(
      request(cwd, { role: asking, canDefer: true, env: { FAKE_SCENARIO: sc } }),
      () => {},
      new AbortController().signal,
    );
    const second = await a.run(
      request(cwd, {
        role: asking,
        canDefer: true,
        prompt: '',
        resumeSessionId: first.sessionId!,
        approvals: [{ ...first.deferred!, behavior: 'deny', reason: 'not today' }],
        env: { FAKE_SCENARIO: sc },
      }),
      () => {},
      new AbortController().signal,
    );
    expect(second.status).toBe('succeeded');
    expect(second.output).toMatchObject({ status: 'blocked' });
    expect(readFileSync(second.transcriptPath, 'utf8')).toContain('A person declined this call: not today');
  });

  it('denies the call in a run that cannot wait for a person', async () => {
    const sc = scenario({ turns: [turn] });
    const r = await adapter().run(
      request(gitRepo(), { role: asking, env: { FAKE_SCENARIO: sc } }),
      () => {},
      new AbortController().signal,
    );
    expect(r.status).toBe('succeeded');
    expect(r.output).toMatchObject({ status: 'blocked' });
  });

  it('leaves a role without ask rules as it was: no hooks', async () => {
    const sc = scenario({ turns: [turn] });
    const r = await adapter().run(
      request(gitRepo(), { canDefer: true, env: { FAKE_SCENARIO: sc } }),
      () => {},
      new AbortController().signal,
    );
    expect(r.status).toBe('succeeded');
    const settings = JSON.parse(readFileSync(r.argv[r.argv.indexOf('--settings') + 1]!, 'utf8'));
    expect(settings.hooks).toBeUndefined();
  });

  it('refuses to run a role with ask rules on Codex, which cannot hold a call', async () => {
    const codex = new CodexAdapter({ bin: fakeBin('codex'), factoryHome: tmp() });
    const r = await codex.run(
      request(gitRepo(), {
        role: { ...asking, harness: 'codex' },
        env: { FAKE_SCENARIO: scenario({ turns: [turn] }) },
      }),
      () => {},
      new AbortController().signal,
    );
    expect(r.status).toBe('failed');
    expect(r.error).toMatch(/approval rules \(tools\.ask\) need Claude Code/);
  });
});

describe('container runs keep Claude sessions between runs', () => {
  it("links the run's Claude config to one shared sessions folder", async () => {
    const home = tmp();
    const paths = runPaths(home, 'r1');
    await materializeClaude(
      request(gitRepo(), { container: { image: 'factory-runner', network: 'factory-egress' } }),
      paths,
      async () => '',
      undefined,
      { claudeDir: tmp(), claudeJson: join(tmp(), 'none.json') },
    );
    const link = join(paths.claudeConfigDir, 'projects');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(join(home, 'claude', 'projects'));
  });
});
