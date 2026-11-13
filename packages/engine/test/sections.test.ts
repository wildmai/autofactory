import { describe, expect, it } from 'vitest';
import { RESUME_INTRO, renderBriefing, resumeBriefing, sectionHashes } from '../src/sections';

const b = (nonce: string, issue = 'body', rework?: string) => ({
  title: '# Task fe: Page',
  nonce,
  sections: [
    { name: 'header', text: `# Task fe: Page\n\ncycle ${rework ? 2 : 1}` },
    { name: 'goal', text: '## Goal\n\nBuild it' },
    { name: 'issue', text: `## The issue\n\n<<<UNTRUSTED-${nonce}\n${issue}\nUNTRUSTED-${nonce}>>>` },
    ...(rework ? [{ name: 'rework', text: `## Rework\n\n${rework}`, fresh: true }] : []),
  ],
});

describe('briefing sections (docs/decisions/0073)', () => {
  it('hashes a section the same whatever nonce fences it', () => {
    expect(sectionHashes(b('aaaa')).issue).toBe(sectionHashes(b('bbbb')).issue);
    expect(sectionHashes(b('aaaa')).issue).not.toBe(sectionHashes(b('aaaa', 'edited')).issue);
  });

  it('a new session gets everything', () => {
    const r = resumeBriefing(b('n1'), null, '# Task fe, cycle 2');
    expect(r.resumed).toBe(false);
    expect(r.text).toBe(renderBriefing(b('n1')));
  });

  it('a resumed session gets the fresh sections and only what changed', () => {
    const before = sectionHashes(b('n1'));
    const same = resumeBriefing(b('n2', 'body', 'the test failed'), before, '# Task fe, cycle 2');
    expect(same.sent).toEqual(['rework']);
    expect(same.text).toContain(RESUME_INTRO);
    expect(same.text).not.toContain('Build it');
    const edited = resumeBriefing(b('n2', 'a person added detail', 'x'), before, '# Task fe, cycle 2');
    expect(edited.sent).toEqual(['issue', 'rework']);
  });
});
