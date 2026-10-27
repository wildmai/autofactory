import { describe, expect, it } from 'vitest';
import { codexCommands, codexPromptHeader, codexRulesSection, roleDenies } from '../src/index';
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
