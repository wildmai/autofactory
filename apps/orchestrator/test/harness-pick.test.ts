import { describe, expect, it } from 'vitest';
import { pickHarness } from '../src/effects';

const both = () => true;

describe('pickHarness (docs/decisions/0042)', () => {
  it("runs a task on its role's harness", () => {
    expect(pickHarness({ harness: 'claude_code' }, both)).toBe('claude_code');
    expect(pickHarness({ harness: 'codex' }, both)).toBe('codex');
  });

  it('falls back to the other harness when the preferred one is not available', () => {
    const onlyClaude = (h: string) => h === 'claude_code';
    expect(pickHarness({ harness: 'codex' }, onlyClaude)).toBe('claude_code');
    expect(pickHarness({ harness: 'claude_code' }, () => false)).toBe('claude_code');
  });
});
