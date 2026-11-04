// `pnpm bench`: runs benchmark tasks through the factory with a real model and writes a report
// (docs/decisions/0043). `pnpm bench --check` validates the tasks without any model.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { GithubHost, githubSlug } from './host';
import { type Baseline, compare, renderMarkdown, summarize, toBaseline } from './report';
import { DEFAULT_BENCH_MODEL, REPO_ROOT, type TaskResult, runTask } from './runner';
import { type BenchTask, dotenvValue, isRemote, loadTasks, selectTasks, selfCheck, taskRepo } from './tasks';

const HELP = `usage: pnpm bench [options]

  --tasks a,b,w-*        task ids or prefixes (default: all; --list shows them)
  --model <id>           Claude model for every role (default ${DEFAULT_BENCH_MODEL}; "default" keeps the CLI's)
  --repeat <n>           runs per task (default 1)
  --no-jev               judgments fall back to the supervisor even when JEV_API_KEY is set (environment or .env)
  --item-budget <usd>    work item budget (default 20)
  --agent-budget-scale <x>  multiplies every role's cost and minute caps (default 3)
  --timeout-minutes <n>  overrides each task's timeout
  --out <dir>            results directory (default bench-results/<time>-<model>)
  --baseline <file>      compare with a saved baseline (default tools/bench/baseline.json when present)
  --save-baseline <file> write this run as a baseline
  --strict               exit 1 on any regression against the baseline
  --github <owner/repo>  run on that GitHub repository instead of the fake tracker: real issues, comments, pull
                         requests and branches, with GH_TOKEN (environment or .env); only its tasks without setup/
  --keep                 GitHub: leave each task's issue, pull request and branches open for inspection
  --check                validate the tasks without a model (hidden tests fail before, pass with the solution)
  --list                 list the tasks
`;

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      tasks: { type: 'string' },
      model: { type: 'string' },
      repeat: { type: 'string' },
      'no-jev': { type: 'boolean' },
      'item-budget': { type: 'string' },
      'agent-budget-scale': { type: 'string' },
      'timeout-minutes': { type: 'string' },
      out: { type: 'string' },
      baseline: { type: 'string' },
      'save-baseline': { type: 'string' },
      strict: { type: 'boolean' },
      check: { type: 'boolean' },
      github: { type: 'string' },
      keep: { type: 'boolean' },
      list: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const ids = selectTasks(values.tasks);
  if (values.list) {
    for (const id of ids) {
      const repo = taskRepo(id);
      const from = typeof repo === 'string' ? repo : `${repo.git}@${repo.ref.slice(0, 7)}`;
      process.stdout.write(`${id.padEnd(24)} ${from}\n`);
    }
    return 0;
  }
  let tasks = loadTasks(ids);
  if (values.check) {
    let bad = 0;
    for (const t of tasks) {
      const c = selfCheck(t);
      if (c.problems.length) bad += 1;
      process.stdout.write(`${c.problems.length ? 'FAIL' : 'ok  '} ${t.id}\n`);
      for (const p of c.problems) process.stdout.write(`     ${p.replace(/\n/g, '\n     ')}\n`);
    }
    return bad ? 1 : 0;
  }

  let github: { host: GithubHost; target: { owner: string; repo: string; token: string } } | null = null;
  if (values.github) {
    const [owner, repo] = values.github.split('/');
    const token = process.env.GH_TOKEN ?? dotenvValue('GH_TOKEN');
    if (!owner || !repo || !token) {
      process.stderr.write('bench: --github needs owner/repo and GH_TOKEN in the environment or .env\n');
      return 2;
    }
    const target = { owner, repo, token };
    // Docs/decisions/0053: sandbox tasks run on any repository named *sandbox*, which the bench resets first.
    const sandbox = repo.includes('sandbox');
    const runnable = (t: BenchTask) =>
      t.sandbox
        ? sandbox
        : isRemote(t.repo) && githubSlug(t.repo.git) === values.github && !Object.keys(t.setupFiles).length;
    for (const t of tasks.filter((t) => !runnable(t)))
      process.stdout.write(
        `skip ${t.id}: ${Object.keys(t.setupFiles).length ? 'it changes the repository first (setup/)' : `it runs on ${typeof t.repo === 'string' ? t.repo : t.repo.git}`}\n`,
      );
    tasks = tasks.filter(runnable);
    const refs = [
      ...new Set(tasks.filter((t) => !t.sandbox).map((t) => (isRemote(t.repo) ? t.repo.ref : ''))),
    ];
    const host = new GithubHost(target);
    const problems = [
      ...(tasks.length ? [] : [`no task runs on ${values.github}`]),
      ...(refs.length > 1 ? [`the tasks start from different commits: ${refs.join(', ')}`] : []),
      ...host.preflight(refs[0] ?? null),
    ];
    if (problems.length) {
      for (const p of problems) process.stderr.write(`bench: ${p}\n`);
      return 2;
    }
    github = { host, target };
  }

  const model = values.model === 'default' ? null : (values.model ?? DEFAULT_BENCH_MODEL);
  const repeat = Math.max(1, Number(values.repeat ?? 1));
  // Like a real installation: Jev when a key is configured, the supervisor fallback otherwise (section 10.4).
  const jevKey = values['no-jev'] ? null : (process.env.JEV_API_KEY ?? dotenvValue('JEV_API_KEY') ?? null);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const out = resolve(values.out ?? join(REPO_ROOT, 'bench-results', `${stamp}-${model ?? 'default'}`));
  mkdirSync(out, { recursive: true });
  const log = (line: string) => process.stdout.write(`[${new Date().toISOString().slice(11, 19)}] ${line}\n`);
  log(
    `bench: ${tasks.length} task(s) × ${repeat}, model ${model ?? 'CLI default'}, ${jevKey ? 'Jev' : 'no Jev'}, ${github ? `on GitHub ${values.github}` : 'fake tracker'}, results in ${out}`,
  );

  // Ctrl-C ends the running task's wait; the factory then stops its agents and the report is still written.
  const stop = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM'] as const)
    process.once(sig, () => {
      log(`bench: ${sig}, stopping after the current task is judged`);
      stop.abort();
    });
  const results: TaskResult[] = [];
  for (let i = 0; i < repeat && !stop.signal.aborted; i++) {
    for (const task of tasks) {
      if (stop.signal.aborted) break;
      const dir = join(out, repeat > 1 ? `${task.id}-${i + 1}` : task.id);
      try {
        results.push(
          await runTask(task, {
            model,
            outDir: dir,
            itemBudgetUsd: values['item-budget'] ? Number(values['item-budget']) : undefined,
            agentBudgetScale: values['agent-budget-scale'] ? Number(values['agent-budget-scale']) : undefined,
            timeoutMinutes: values['timeout-minutes'] ? Number(values['timeout-minutes']) : undefined,
            jevKey,
            github: github?.target,
            keep: values.keep,
            signal: stop.signal,
            log,
          }),
        );
      } catch (err) {
        log(`${task.id}: the bench itself failed: ${(err as Error).stack ?? err}`);
      }
      writeReport(out, results, values.baseline);
    }
  }
  const regressions = writeReport(out, results, values.baseline);
  if (values['save-baseline']) {
    writeFileSync(resolve(values['save-baseline']), `${JSON.stringify(toBaseline(results), null, 2)}\n`);
    log(`bench: baseline written to ${values['save-baseline']}`);
  }
  const s = summarize(results);
  log(`bench: ${s.passed}/${s.runs} passed, $${s.costUsd.toFixed(2)}, report ${join(out, 'report.md')}`);
  return values.strict && regressions?.length ? 1 : 0;
}

function writeReport(out: string, results: TaskResult[], baselineArg: string | undefined) {
  const baselinePath = baselineArg ? resolve(baselineArg) : join(REPO_ROOT, 'tools/bench/baseline.json');
  const baseline = existsSync(baselinePath)
    ? (JSON.parse(readFileSync(baselinePath, 'utf8')) as Baseline)
    : null;
  const regressions = baseline ? compare(results, baseline) : null;
  writeFileSync(join(out, 'results.json'), `${JSON.stringify(results, null, 2)}\n`);
  writeFileSync(join(out, 'report.md'), renderMarkdown(results, regressions));
  return regressions;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`${(err as Error).stack ?? err}\n`);
    process.exit(1);
  },
);
