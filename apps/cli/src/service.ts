// `factory service`: run the factory as a systemd user service that restarts itself (docs/decisions/0024).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Printer } from './print';

export const SERVICE_NAME = 'software-factory.service';

/** systemd splits ExecStart on spaces and expands `%`; quote what needs it. */
const quote = (a: string): string => {
  const v = a.replace(/%/g, '%%');
  return /[\s"'\\]/.test(v) ? `"${v.replace(/(["\\])/g, '\\$1')}"` : v;
};

/**
 * The command that started this CLI, so the service runs the same node, loader and script: the npm bundle, or
 * the source through tsx (whose loader is in execArgv).
 */
export function currentCommand(): string[] {
  return [process.execPath, ...process.execArgv, resolve(process.argv[1]!)];
}

export function serviceUnit(o: { command: string[]; home: string; path: string }): string {
  return [
    '[Unit]',
    'Description=Software Factory (orchestrator and console)',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${[...o.command, 'start', '--no-open', '--log-format', 'json'].map(quote).join(' ')}`,
    `Environment=${quote(`FACTORY_HOME=${o.home}`)}`,
    // The agents' CLIs (claude, codex, gh, git) resolve through the PATH the service was installed with.
    `Environment=${quote(`PATH=${o.path}`)}`,
    `WorkingDirectory=${quote(o.home)}`,
    'Restart=always',
    'RestartSec=5',
    'TimeoutStopSec=60',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export const unitPath = (): string => join(homedir(), '.config', 'systemd', 'user', SERVICE_NAME);

/** The FACTORY_HOME a unit written by serviceUnit runs, or null when it names none. */
export function unitHome(unit: string): string | null {
  const m = /^Environment=("?)FACTORY_HOME=(.*)\1$/m.exec(unit);
  if (!m) return null;
  return m[2]!.replace(/\\(["\\])/g, '$1').replace(/%%/g, '%');
}

export type Run = (cmd: string, args: string[]) => string;
const exec: Run = (cmd, args) =>
  execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

export function runService(
  action: string,
  o: { home: string; out: Printer; run?: Run; unitFile?: string; command?: string[] },
): number {
  const run = o.run ?? exec;
  const file = o.unitFile ?? unitPath();
  const ctl = (...args: string[]) => run('systemctl', ['--user', ...args]);
  switch (action) {
    case 'install': {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        file,
        serviceUnit({ command: o.command ?? currentCommand(), home: o.home, path: process.env.PATH ?? '' }),
      );
      ctl('daemon-reload');
      ctl('enable', '--now', SERVICE_NAME);
      o.out.note(`Installed and started ${SERVICE_NAME} (${file}).`);
      o.out.note(
        'It restarts on failure and starts at login. To keep it running after you log out, run `loginctl enable-linger`.',
      );
      o.out.note('Logs: `factory logs -f`. Stop it with `factory service uninstall`.');
      return 0;
    }
    case 'uninstall':
      if (existsSync(file)) {
        ctl('disable', '--now', SERVICE_NAME);
        rmSync(file);
        ctl('daemon-reload');
      }
      o.out.note(`Removed ${SERVICE_NAME}.`);
      return 0;
    case 'status':
      try {
        process.stdout.write(ctl('status', '--no-pager', SERVICE_NAME));
        return 0;
      } catch (err) {
        process.stdout.write(String((err as { stdout?: string }).stdout ?? ''));
        return 3;
      }
    default:
      throw new Error(`Unknown service action "${action}". Use install, uninstall or status.`);
  }
}
