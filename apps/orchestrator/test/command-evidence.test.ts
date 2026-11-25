import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { commandEvidence } from '../src/jobs/command-evidence';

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
