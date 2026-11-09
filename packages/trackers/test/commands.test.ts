import { describe, expect, it } from 'vitest';
import { parseCommands } from '../src/commands';

describe('parseCommands', () => {
  it('reads every /factory line with its arguments', () => {
    const body = 'Thanks!\n/factory type bug\n/factory replan split the API task\n /factory budget $25';
    expect(parseCommands(body)).toEqual([
      { ok: true, command: 'type', args: ['bug'] },
      { ok: true, command: 'replan', args: ['split the API task'] },
      { ok: true, command: 'budget', args: ['25'] },
    ]);
  });

  it('reads `budget unlimited` (0064)', () => {
    expect(parseCommands('/factory budget unlimited')).toEqual([
      { ok: true, command: 'budget', args: ['unlimited'] },
    ]);
  });

  it('rejects unknown commands and bad arguments with a reason', () => {
    const [a, b, c] = parseCommands('/factory deploy\n/factory type nonsense\n/factory budget -3');
    expect(a).toMatchObject({ ok: false, command: 'deploy' });
    expect(b).toMatchObject({ ok: false, command: 'type' });
    expect(c).toMatchObject({ ok: false, command: 'budget' });
  });

  it('ignores mentions mid-line and lines inside code fences', () => {
    expect(parseCommands('please run /factory stop\n```\n/factory stop\n```\n/factorystop')).toEqual([]);
  });

  it('reads a colon after the command as a space (0036)', () => {
    expect(parseCommands('/factory replan: #112 has closed by user')).toEqual([
      { ok: true, command: 'replan', args: ['#112 has closed by user'] },
    ]);
  });

  it('normalizes case', () => {
    expect(parseCommands('/factory APPROVE')).toEqual([{ ok: true, command: 'approve', args: [] }]);
  });
});
