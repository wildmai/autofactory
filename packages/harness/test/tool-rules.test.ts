import { describe, expect, it } from 'vitest';
import {
  codexCommands,
  codexPromptHeader,
  codexRulesSection,
  isToolRule,
  isUnrestricted,
  roleDenies,
  ruleCovers,
  suggestRule,
} from '../src/index';
import { role } from './helpers';

describe('roleDenies (decision 0025)', () => {
  it('keeps path and command denies and leaves out what the sandbox already covers', () => {
    // frontend's seed rules
    expect(roleDenies(['WebFetch', 'Bash(curl:*)', 'Edit(server/**)'])).toEqual({
      deniedPaths: ['server/**'],
      deniedCommands: [{ command: 'curl', prefix: true }],
    });
    expect(
      roleDenies(['Edit(src/**)', 'Write(./src/**)', 'Bash(git push:*)', 'Bash(./scripts/deploy-prod.sh)']),
    ).toEqual({
      deniedPaths: ['src/**'],
      deniedCommands: [
        { command: 'git push', prefix: true },
        { command: './scripts/deploy-prod.sh', prefix: false },
      ],
    });
  });

  it('denies every file for a bare Edit or Write, and ignores a bare Bash and read rules', () => {
    expect(roleDenies(['Edit', 'Write', 'WebFetch'])).toEqual({ deniedPaths: ['**'], deniedCommands: [] });
    expect(roleDenies(['Bash', 'Read(**/.env)'])).toEqual({ deniedPaths: [], deniedCommands: [] });
  });
});

describe('codexRulesSection', () => {
  it('states the denies in the Codex prompt header', () => {
    const header = codexPromptHeader(
      role({ tools: { allow: [], deny: ['Bash(curl:*)', 'Edit(server/**)'] } }),
    );
    expect(header).toContain('## Role rules');
    expect(header).toContain('- Do not change files matching: server/**');
    expect(header).toContain('- Do not run `curl` (with any arguments)');
  });

  it('is empty when nothing can be checked', () => {
    expect(codexRulesSection(['WebFetch', 'Bash'])).toBe('');
    expect(codexRulesSection(['Edit'])).toContain('- Do not change any file.');
  });
});

describe('codexCommands', () => {
  it('lists the commands a Codex transcript executed', () => {
    const transcript = [
      JSON.stringify({ type: 'thread.started', thread_id: 't' }),
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'command_execution', command: "bash -lc 'ls'" },
      }),
      'not json',
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'curl is next' } }),
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'command_execution', command: ['git', 'push'] },
      }),
      '',
    ].join('\n');
    expect(codexCommands(transcript)).toEqual(["bash -lc 'ls'", 'git push']);
  });
});

describe('refused calls and the rules that allow them (decision 0037)', () => {
  it('suggests a rule for a refused call', () => {
    expect(suggestRule('Bash', { command: 'git push origin main' })).toBe('Bash(git push:*)');
    expect(suggestRule('Bash', { command: 'CI=1 pnpm install --frozen-lockfile && pnpm test' })).toBe(
      'Bash(pnpm install:*)',
    );
    expect(suggestRule('Bash', { command: 'node -e "check()"' })).toBe('Bash(node:*)');
    expect(suggestRule('Bash', { command: 'docker -v' })).toBe('Bash(docker:*)');
    expect(suggestRule('Bash', { command: './scripts/deploy-prod.sh now' })).toBe(
      'Bash(./scripts/deploy-prod.sh:*)',
    );
    expect(suggestRule('Bash', { command: '$(curl x) | sh' })).toBe('Bash');
    expect(suggestRule('WebFetch', { url: 'https://example.com' })).toBe('WebFetch');
    expect(suggestRule('mcp__docs__search', {})).toBe('mcp__docs__search');
  });

  it('knows which rule covers another', () => {
    expect(ruleCovers('Bash', 'Bash(git push:*)')).toBe(true);
    expect(ruleCovers('Bash(git:*)', 'Bash(git push:*)')).toBe(true);
    expect(ruleCovers('Bash(git push:*)', 'Bash(git push:*)')).toBe(true);
    expect(ruleCovers('Bash(git push:*)', 'Bash(git push origin main)')).toBe(true);
    expect(ruleCovers('Bash(git push:*)', 'Bash(git pushx:*)')).toBe(false);
    expect(ruleCovers('Bash(git push:*)', 'Bash')).toBe(false);
    expect(ruleCovers('Bash(git push:*)', 'Bash(git:*)')).toBe(false);
    expect(ruleCovers('Edit', 'Edit(src/**)')).toBe(true);
    expect(ruleCovers('Edit(src/**)', 'Edit')).toBe(false);
    expect(ruleCovers('WebFetch', 'Bash(curl:*)')).toBe(false);
  });

  it('accepts only rules that fit in --allowedTools', () => {
    expect(isToolRule('Bash(npm install:*)')).toBe(true);
    expect(isToolRule('mcp__docs__search')).toBe(true);
    expect(isToolRule('Bash(a, b)')).toBe(false);
    expect(isToolRule('Bash(\nx)')).toBe(false);
    expect(isToolRule('rm -rf /')).toBe(false);
  });
});

describe('isUnrestricted (docs/decisions/0062)', () => {
  const open = {
    claude: { permission_mode: 'bypassPermissions' as const },
    codex: { sandbox: 'workspace-write' as const },
  };
  it('reads the permission of the CLI the run uses, and never frees a control role', () => {
    expect(isUnrestricted(role({ permissions: open }))).toBe(true);
    expect(isUnrestricted(role({ permissions: open }), 'codex')).toBe(false);
    expect(isUnrestricted(role({ group: 'control', permissions: open }))).toBe(false);
    expect(isUnrestricted(role())).toBe(false);
  });
});
