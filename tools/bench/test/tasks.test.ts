import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isRemote, listTaskIds, loadTask, loadTasks, selectTasks, selfCheck, taskRepo } from '../src/tasks';

// Tasks on a local repository; tasks that start from a git repository need the network (`pnpm bench --check`).
const localIds = listTaskIds().filter((id) => !isRemote(taskRepo(id)));

describe('benchmark tasks (docs/decisions/0043)', () => {
  const tasks = loadTasks(localIds);

  it('covers every expectation and the main work kinds', () => {
    expect(tasks.length).toBeGreaterThanOrEqual(8);
    expect(new Set(tasks.map((t) => t.expect))).toEqual(new Set(['change', 'answer', 'no_change']));
    expect(new Set(tasks.map((t) => t.kind))).toEqual(expect.objectContaining({ size: expect.any(Number) }));
    for (const kind of ['feature', 'bug', 'refactor', 'docs', 'question'])
      expect(tasks.some((t) => t.kind === kind)).toBe(true);
    expect(tasks.some((t) => t.must_ask)).toBe(true);
  });

  // Each task without a model: hidden tests fail before and pass with the reference solution.
  it.each(localIds)('%s is well-formed', (id) => {
    expect(selfCheck(loadTask(id)).problems).toEqual([]);
  });

  it('refuses a malformed task', () => {
    const root = mkdtempSync(join(tmpdir(), 'bench-tasks-'));
    mkdirSync(join(root, 'tasks', 'q'), { recursive: true });
    mkdirSync(join(root, 'repos', 'textkit'), { recursive: true });
    writeFileSync(join(root, 'repos', 'textkit', 'README.md'), '# r\n');
    writeFileSync(
      join(root, 'tasks', 'q', 'task.yaml'),
      'title: Q\nbody: why?\nkind: question\nexpect: answer\n',
    );
    expect(() => loadTask('q', { tasksDir: join(root, 'tasks'), reposDir: join(root, 'repos') })).toThrow(
      /answer_contains/,
    );
    writeFileSync(
      join(root, 'tasks', 'q', 'task.yaml'),
      'title: Q\nbody: b\nkind: feature\nexpect: change\nmust_ask: true\n',
    );
    expect(() => loadTask('q', { tasksDir: join(root, 'tasks'), reposDir: join(root, 'repos') })).toThrow(
      /replies.needs_info/,
    );
    writeFileSync(
      join(root, 'tasks', 'q', 'task.yaml'),
      'title: Q\nbody: b\nkind: feature\nexpect: change\nextra: 1\n',
    );
    expect(() => loadTask('q', { tasksDir: join(root, 'tasks'), reposDir: join(root, 'repos') })).toThrow(
      /extra|Unrecognized/,
    );
  });

  it('flags a task whose hidden tests already pass', () => {
    const task = loadTask('feature-slugify');
    const broken = { ...task, solutionFiles: {}, repoFiles: { ...task.repoFiles, ...task.solutionFiles } };
    const problems = selfCheck(broken).problems.join('\n');
    expect(problems).toMatch(/already pass/);
    expect(problems).toMatch(/reference solution/);
  });

  it('selects tasks by id and by prefix', () => {
    const all = ['bug-a', 'wildcode-x', 'wildcode-y'];
    expect(selectTasks(undefined, all)).toEqual(all);
    expect(selectTasks('wildcode-*,bug-a,wildcode-x', all)).toEqual(['wildcode-x', 'wildcode-y', 'bug-a']);
    expect(() => selectTasks('nope', all)).toThrow(/no bench task matches nope/);
    expect(() => selectTasks('zz-*', all)).toThrow(/zz-\*/);
  });
});
