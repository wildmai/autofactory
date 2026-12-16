import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { commandEvidence, observedActions, observedText } from '../src/jobs/command-evidence';

it('pairs shell results with the actual command and preserves failures and provenance', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'step-evidence-')), 'transcript.jsonl');
  const call = (id: string, command: string) => ({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name: 'Bash', id, input: { command } }] },
  });
  const result = (id: string, content: string, is_error = false) => ({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] },
  });
  writeFileSync(
    path,
    [
      call('a', 'node probe; echo $?'),
      call('b', 'unrelated'),
      result('b', 'unrelated output'),
      result('unknown', 'invented'),
      result('a', 'actual-output TOKEN123'),
      call('c', 'never-finished'),
      {
        type: 'item.completed',
        item: { type: 'command_execution', command: 'check', aggregated_output: 'failure', exit_code: 2 },
      },
    ]
      .map((x) => JSON.stringify(x))
      .join('\n'),
  );
  const records = await commandEvidence(
    path,
    [{ cmd: 'node probe  # reported' }, { cmd: 'check' }, { cmd: 'never-finished' }],
    ['TOKEN123'],
  );
  expect(records).toHaveLength(2);
  expect(records[0]).toMatchObject({
    command: 'node probe; echo $?',
    ok: true,
    output: 'actual-output [redacted]',
  });
  expect(records[0]?.invocation).toMatch(/^step-evidence-/);
  expect(records[1]).toMatchObject({ command: 'check', ok: false, output: 'failure' });
  expect(await commandEvidence(join(path, '..', 'missing'), [{ cmd: 'check' }])).toEqual([]);
});

it('lists every command an agent actually ran and the other tools it called (0131)', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'observed-')), 'transcript.jsonl');
  const use = (id: string, name: string, input: object) => ({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name, id, input }] },
  });
  const result = (id: string, content: string, is_error = false) => ({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] },
  });
  writeFileSync(
    path,
    [
      use('a', 'Bash', { command: 'npm test' }),
      result('a', 'sh: 1: vitest: not found SECRET99', true),
      use('b', 'Read', { file_path: 'x' }),
      use('c', 'Read', { file_path: 'y' }),
      use('d', 'mcp__playwright__browser_navigate', { url: 'http://localhost' }),
      use('e', 'Bash', { command: 'git log -1' }),
      result('e', 'abc123 message'),
      use('f', 'Bash', { command: 'never answered' }),
    ]
      .map((x) => JSON.stringify(x))
      .join('\n'),
  );
  const o = await observedActions(path, ['SECRET99']);
  expect(o.commands).toEqual([
    { command: 'npm test', ok: false, tail: 'sh: 1: vitest: not found [redacted]' },
    { command: 'git log -1', ok: true, tail: 'abc123 message' },
  ]);
  expect(o.tools).toEqual({ Read: 2, mcp__playwright__browser_navigate: 1 });
  const text = observedText(o);
  expect(text).toContain('`npm test` → failed');
  expect(text).toContain('Other tools called: Read ×2, mcp__playwright__browser_navigate ×1');
  expect(observedText(await observedActions(null))).toBe('- no shell command was run');
});
