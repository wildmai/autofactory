import { describe, expect, it } from 'vitest';
import { pickHarness } from '../src/effects';

const task = (key: string, depends_on: string[] = []) => ({
  key,
  title: key,
  role: 'x',
  harness: null,
  goal: key,
  depends_on,
  allowed_paths: [],
  acceptance: [],
  estimate_minutes: 10,
});
const both = () => true;

describe('pickHarness', () => {
  it('runs a reviewer on the other harness from the work it reviews', () => {
    const chosen = new Map<string, 'claude_code' | 'codex'>([
      ['be', 'claude_code'],
      ['fe', 'codex'],
      ['qa', 'claude_code'],
    ]);
    expect(pickHarness(task('rv', ['be', 'qa']), { id: 'reviewer', harness: 'codex' }, chosen, both)).toBe(
      'codex',
    );
    expect(pickHarness(task('rv', ['fe']), { id: 'reviewer', harness: 'codex' }, chosen, both)).toBe(
      'claude_code',
    );
  });

  it('keeps the role default for other roles', () => {
    expect(pickHarness(task('be'), { id: 'backend', harness: 'claude_code' }, new Map(), both)).toBe(
      'claude_code',
    );
  });

  it('falls back to the other harness when the preferred one is not available', () => {
    const onlyClaude = (h: string) => h === 'claude_code';
    expect(pickHarness(task('rv'), { id: 'reviewer', harness: 'codex' }, new Map(), onlyClaude)).toBe(
      'claude_code',
    );
    expect(pickHarness(task('be'), { id: 'backend', harness: 'claude_code' }, new Map(), () => false)).toBe(
      'claude_code',
    );
  });
});
