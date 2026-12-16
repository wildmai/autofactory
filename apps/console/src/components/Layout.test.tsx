import { describe, expect, it } from 'vitest';
import { liveText } from './Layout';

describe('the live-updates line', () => {
  it('does not claim to reconnect before any project exists', () => {
    expect(liveText(undefined, false)).toBe('Live updates start once a project is added');
    expect(liveText('p1', false)).toBe('Reconnecting to live updates…');
    expect(liveText('p1', true)).toBe('Updates in real time');
  });
});
