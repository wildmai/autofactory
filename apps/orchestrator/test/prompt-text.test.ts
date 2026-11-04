// Agents run in other people's repositories. A prompt that names this repository's decision records sends them
// looking for files that are not there: one went searching the installed factory for "0048", and Claude Code's auto
// mode classifier refused it as credential exploration. String literals in the orchestrator and the seed role prompts
// must not mention docs/decisions; comments may.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..', '..', '..');

function files(dir: string, ext: RegExp): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p, ext) : ext.test(name) ? [p] : [];
  });
}

/** Lines of code (not comments) with a quoted string that mentions docs/decisions. */
function leaks(path: string): string[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .map((line, i) => ({ line: line.trim(), n: i + 1 }))
    .filter(({ line }) => !line.startsWith('//') && !line.startsWith('*') && !line.startsWith('/*'))
    .filter(({ line }) => /(['"`])[^'"`]*docs\/decisions[^'"`]*\1?/.test(line))
    .map(({ line, n }) => `${path.slice(root.length + 1)}:${n}: ${line}`);
}

describe('agent-facing text', () => {
  it('never points agents at the factory’s own decision records', () => {
    const code = files(join(root, 'apps', 'orchestrator', 'src'), /\.ts$/);
    const prompts = files(join(root, 'config', 'roles'), /\.md$/);
    // A role's description is listed in the supervisor's plan briefing; comments in role.yaml may cite decisions.
    const descriptions = files(join(root, 'config', 'roles'), /^role\.yaml$/).flatMap((p) =>
      readFileSync(p, 'utf8')
        .split('\n')
        .filter((l) => l.startsWith('description:') && l.includes('decisions/'))
        .map((l) => `${p}: ${l}`),
    );
    const found = [
      ...code.flatMap(leaks),
      ...descriptions,
      ...prompts.flatMap((p) => (/decisions\//.test(readFileSync(p, 'utf8')) ? [p] : [])),
    ];
    expect(found).toEqual([]);
  });
});
