// Terminal output for the CLI: short status lines on stderr, so stdout stays the log stream.
import type { EnvCheck } from '@factory/orchestrator/doctor';
import type { RunningFactory } from './start';

export type Printer = {
  step(text: string): void;
  note(text: string): void;
  warn(text: string): void;
  checks(lines: string[]): void;
  banner(f: RunningFactory, extra: { envFile: string }): void;
};

const tty = () => process.stderr.isTTY === true && !process.env.NO_COLOR;
const paint = (code: number) => (s: string) => (tty() ? `\x1b[${code}m${s}\x1b[0m` : s);
export const bold = paint(1);
export const dim = paint(2);
export const red = paint(31);
export const green = paint(32);
export const yellow = paint(33);
export const cyan = paint(36);

export function formatChecks(checks: EnvCheck[], all = false): string[] {
  return checks
    .filter((c) => all || c.status !== 'ok')
    .map((c) => {
      const mark = c.status === 'ok' ? green('ok  ') : c.status === 'warn' ? yellow('warn') : red('fail');
      return `  ${mark}  ${c.label.padEnd(12)} ${c.detail}${c.fix && c.status !== 'ok' ? dim(`\n              ${c.fix}`) : ''}`;
    });
}

export function printer(write: (s: string) => void = (s) => process.stderr.write(`${s}\n`)): Printer {
  return {
    step: (t) => write(dim(`› ${t}`)),
    note: (t) => write(cyan(t)),
    warn: (t) => write(yellow(t)),
    checks(lines) {
      if (!lines.length) return;
      write(bold('Environment'));
      for (const l of lines) write(l);
    },
    banner(f, extra) {
      const projects = f.projects.map(
        (p) =>
          `${p.project.slug} (${p.action}${p.bound.length ? `; ${p.bound.join(', ')} bound, verifying` : ''})`,
      );
      const token = f.signInUrl.slice(f.signInUrl.indexOf('#'));
      const rows: Array<[string, string]> = f.publicUrl
        ? [
            ['Console', f.publicUrl],
            ['Local', f.url],
            [
              'HTTPS',
              f.gateway
                ? `Caddy, certificate in ${f.home}/gateway  ${dim(`(${f.gateway.logFile})`)}`
                : 'in front of the factory (FACTORY_PUBLIC_URL)',
            ],
            ['Webhooks', `${f.publicUrl}/webhooks/github  ${dim('(or /webhooks/linear)')}`],
          ]
        : [['Console', f.url]];
      if (f.app.ctx.env.FACTORY_ADMIN_TOKEN)
        rows.splice(1, 0, ['Sign in', f.publicUrl ? `${f.publicUrl}/${token}` : f.signInUrl]);
      rows.push(
        [
          'Database',
          f.database.embedded
            ? `embedded Postgres 16 in ${f.home}/postgres`
            : f.database.url.replace(/:[^:@/]+@/, ':***@'),
        ],
        ['Logs', f.logFile ? `${f.logFile}  ${dim('(factory logs -f)')}` : 'stdout only'],
        ['Settings', extra.envFile],
      );
      projects.forEach((p, i) =>
        rows.push([i === 0 ? (projects.length > 1 ? 'Projects' : 'Project') : '', p]),
      );
      write('');
      write(`${bold(green('Factory is running'))}`);
      for (const [k, v] of rows) write(`  ${dim(k.padEnd(9))} ${v}`);
      const labels = [
        ...new Set(
          f.projects.map(
            (p) => (p.project.config as { triggers?: { label?: string } }).triggers?.label ?? 'factory',
          ),
        ),
      ];
      write(
        `  ${dim('Next'.padEnd(9))} ${
          f.projects.length
            ? `when the binding shows Verified in Settings, label an issue ${labels.map((l) => `"${l}"`).join(' or ')} to start work${pickup(f.app.ctx.env)}`
            : 'open the console link and finish setup in the browser'
        }`,
      );
      write(dim('  Press Ctrl+C to stop.'));
      write('');
    },
  };
}

/** Without webhooks a labelled issue waits for the next reconcile poll (docs/decisions/0017): say how long. */
function pickup(env: { FACTORY_PUBLIC_URL?: string; FACTORY_POLL_SECONDS: number }): string {
  if (env.FACTORY_PUBLIC_URL) return '';
  const s = env.FACTORY_POLL_SECONDS;
  return dim(` (picked up within ${s % 60 === 0 ? `${s / 60} min` : `${s} s`}; FACTORY_POLL_SECONDS)`);
}
