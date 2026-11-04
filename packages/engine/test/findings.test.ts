import type { Finding } from '@factory/contracts';
import { describe, expect, it } from 'vitest';
import { type RoutingTask, routeFindings } from '../src/findings';

const finding = (file: string, severity: Finding['severity'] = 'major'): Finding => ({
  severity,
  file,
  line: null,
  title: `problem in ${file}`,
  detail: 'd',
  criterion_id: null,
});
const task = (key: string, allowedPaths: string[], over: Partial<RoutingTask> = {}): RoutingTask => ({
  id: key,
  key,
  state: 'accepted',
  allowedPaths,
  filesChanged: [],
  ...over,
});
const reporter = { id: 'qa', allowedPaths: ['tests/greet-edge.test.js'] };

describe('routeFindings (docs/decisions/0028)', () => {
  it('routes a finding to the one accepted task whose allowed paths match the file', () => {
    const r = routeFindings([finding('src/greet.js')], reporter, [
      task('be', ['src/**', 'tests/greet.test.js']),
      task('fe', ['web/**']),
      task('qa', reporter.allowedPaths, { state: 'deciding' }),
    ]);
    expect(r.map((x) => [x.status, x.ownerId])).toEqual([['routed', 'be']]);
  });

  it('routes to a task whose allowed path is a directory written as `dir/` (docs/decisions/0056)', () => {
    const r = routeFindings([finding('site/index.html')], reporter, [task('fe', ['site/'])]);
    expect(r.map((x) => [x.status, x.ownerId])).toEqual([['routed', 'fe']]);
  });

  it('breaks a tie with the files the task changed, and leaves a real tie unrouted', () => {
    const tasks = [
      task('be', ['src/**'], { filesChanged: ['src/greet.js'] }),
      task('be2', ['src/**'], { filesChanged: ['src/other.js'] }),
    ];
    expect(routeFindings([finding('./src/greet.js')], reporter, tasks)[0]).toMatchObject({
      status: 'routed',
      ownerId: 'be',
    });
    expect(routeFindings([finding('src/new.js')], reporter, tasks)[0]).toMatchObject({
      status: 'unrouted',
      ownerId: null,
    });
  });

  it("keeps minor findings open, and leaves the reporter's own files and unowned files unrouted", () => {
    const tasks = [task('be', ['src/**']), task('ar', ['docs/**'], { state: 'running' })];
    const r = routeFindings(
      [finding('src/greet.js', 'minor'), finding('tests/greet-edge.test.js'), finding('docs/contract.md')],
      reporter,
      tasks,
    );
    expect(r.map((x) => x.status)).toEqual(['open', 'unrouted', 'unrouted']);
  });
});
