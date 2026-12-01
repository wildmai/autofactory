import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** A step proves its own test changes; the final candidate still runs the configured suite. */
export async function focusedTestCommand(
  cwd: string,
  command: string,
  changed: string[],
): Promise<string | null> {
  const tests = changed.filter((path) => /(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path));
  if (!tests.length || tests.some((path) => !/^[\w./ @+-]+$/.test(path) || path.split('/').includes('..')))
    return null;
  try {
    for (const path of tests) await access(join(cwd, path));
  } catch {
    return null;
  }
  const files = tests.map((path) => `"./${path}"`).join(' ');
  // Node's original glob must be replaced, because appending filenames would still run every original test.
  if (/^node\s+--test(?:\s+(?!-)[\w./*?@+-]+)*$/.test(command.trim())) return `node --test ${files}`;
  let runner = command.trim();
  const script = /^(npm|pnpm|yarn|bun)\s+(?:run\s+)?test$/.exec(runner);
  if (script) {
    try {
      runner = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8')).scripts?.test ?? '';
    } catch {
      return null;
    }
  }
  const prefix = '(?:(?:npx|pnpm exec|yarn exec|bunx)\\s+)?';
  const vitest = new RegExp(`^${prefix}vitest(?:\\s+run)?$`).test(runner);
  const jest = new RegExp(`^${prefix}jest$`).test(runner);
  if (!vitest && !jest) return null;
  return `${command}${script?.[1] === 'npm' ? ' --' : ''}${jest ? ' --runTestsByPath' : ''} ${files}`;
}
