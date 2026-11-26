// Docs/decisions/0070: HTTPS in front of the factory with Caddy. `factory gateway <domain or IP>` records the address in
// factory.env; `factory start` then writes a Caddyfile and runs Caddy beside the factory, which gets and renews the
// certificate by itself: a domain the usual way, a public IP from Let's Encrypt's short-lived profile, a private
// address from Caddy's own CA. The factory itself keeps listening on 127.0.0.1 only.
import { type ChildProcess, spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { cliCommand } from '@factory/harness';
import type { EnvCheck, Exec } from '@factory/orchestrator/doctor';
import { execVersion } from '@factory/orchestrator/doctor';
import { ENV_FILE, readEnvFile, writeEnvValues } from './home';
import type { Printer } from './print';

export type AddressKind = 'domain' | 'public-ip' | 'private-ip';

export type GatewayConfig = {
  /** A domain name or an IP address, as the person gave it (an IPv6 address without brackets). */
  address: string;
  kind: AddressKind;
  /** acme: a public CA (Let's Encrypt); internal: Caddy's own CA, trusted only where its root is installed. */
  tls: 'acme' | 'internal';
  email: string | null;
  bin: string;
};

/** Settings keys in factory.env. */
export const GATEWAY_KEYS = {
  address: 'FACTORY_GATEWAY_ADDRESS',
  email: 'FACTORY_GATEWAY_EMAIL',
  tls: 'FACTORY_GATEWAY_TLS',
  bin: 'FACTORY_CADDY_BIN',
} as const;

/** Caddy asks Let's Encrypt for an IP certificate with an ACME profile, which it supports since 2.10. */
export const MIN_CADDY_FOR_IP = '2.10.0';

const DOMAIN = /^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/i;

/** What an address is, or null when it is neither a domain name nor an IP address. */
export function classifyAddress(raw: string): AddressKind | null {
  const a = raw.trim().replace(/^\[|\]$/g, '');
  const v = isIP(a);
  if (v === 4) return privateIPv4(a) ? 'private-ip' : 'public-ip';
  if (v === 6) return privateIPv6(a) ? 'private-ip' : 'public-ip';
  return DOMAIN.test(a) && !/^\d+(\.\d+)*$/.test(a) ? 'domain' : null;
}

function privateIPv4(a: string): boolean {
  const [x, y] = a.split('.').map(Number) as [number, number];
  return (
    x === 10 ||
    x === 127 ||
    x === 0 ||
    (x === 172 && y >= 16 && y <= 31) ||
    (x === 192 && y === 168) ||
    (x === 169 && y === 254) ||
    (x === 100 && y >= 64 && y <= 127)
  );
}

function privateIPv6(a: string): boolean {
  const s = a.toLowerCase();
  return s === '::1' || s === '::' || /^f[cd]/.test(s) || /^fe[89ab]/.test(s);
}

/** The gateway factory.env asks for, or null. A private address always uses Caddy's own CA. */
export function gatewayFrom(settings: Record<string, string | undefined>): GatewayConfig | null {
  const address = settings[GATEWAY_KEYS.address]?.trim().replace(/^\[|\]$/g, '');
  if (!address) return null;
  const kind = classifyAddress(address);
  if (!kind)
    throw new Error(`${GATEWAY_KEYS.address}=${address} is neither a domain name nor an IP address.`);
  const tls = kind === 'private-ip' || settings[GATEWAY_KEYS.tls] === 'internal' ? 'internal' : 'acme';
  return {
    address,
    kind,
    tls,
    email: settings[GATEWAY_KEYS.email]?.trim() || null,
    bin: settings[GATEWAY_KEYS.bin]?.trim() || 'caddy',
  };
}

/** How the address appears in a URL or a Caddyfile site address: an IPv6 address in brackets. */
export const hostOf = (address: string): string => (isIP(address) === 6 ? `[${address}]` : address);

export const publicUrlOf = (g: Pick<GatewayConfig, 'address'>): string => `https://${hostOf(g.address)}`;

/** The Caddyfile for the gateway, proxying to `upstream` (host:port). */
export function caddyfile(
  g: Omit<GatewayConfig, 'bin'>,
  upstream: string,
  opts: { managed: boolean },
): string {
  const global = [
    // The factory starts and stops this Caddy; nothing needs its admin API (and another Caddy may hold :2019).
    ...(opts.managed ? ['\tadmin off'] : []),
    ...(g.email ? [`\temail ${g.email}`] : []),
  ];
  const tls =
    g.tls === 'internal'
      ? ['\ttls internal']
      : g.kind === 'public-ip'
        ? // Let's Encrypt issues IP certificates only under its short-lived profile (about 6 days; Caddy renews them).
          ['\ttls {', '\t\tissuer acme {', '\t\t\tprofile shortlived', '\t\t}', '\t}']
        : [];
  return [
    `# Software Factory gateway (docs/decisions/0070): HTTPS for ${hostOf(g.address)}, proxied to the factory.`,
    opts.managed
      ? '# Written by `factory start` from factory.env (`factory gateway`); edits here are overwritten.'
      : null,
    ...(global.length ? ['{', ...global, '}', ''] : ['']),
    `${hostOf(g.address)} {`,
    ...tls,
    `\treverse_proxy ${upstream}`,
    '}',
    '',
  ]
    .filter((l) => l !== null)
    .join('\n');
}

const INSTALL =
  process.platform === 'win32'
    ? 'winget install CaddyServer.Caddy (or https://caddyserver.com/download), then open a new terminal'
    : process.platform === 'darwin'
      ? 'brew install caddy'
      : 'install Caddy (https://caddyserver.com/docs/install), e.g. sudo apt install caddy, then sudo systemctl disable --now caddy so the factory runs it';

const BIND_FIX =
  process.platform === 'linux' ? 'sudo setcap cap_net_bind_service=+ep "$(command -v caddy)"' : null;

const versionOf = (out: string | null): string | null => out?.match(/v?(\d+\.\d+\.\d+)/)?.[1] ?? null;

function older(a: string, b: string): boolean {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
}

/** `factory doctor`: Caddy is there, new enough for an IP certificate. */
export async function caddyCheck(g: GatewayConfig, exec: Exec = execVersion): Promise<EnvCheck> {
  const out = await exec(g.bin, ['version']);
  const version = versionOf(out);
  if (!out)
    return {
      id: 'caddy',
      label: 'Caddy',
      status: 'fail',
      detail: `${g.bin} not found; HTTPS for ${hostOf(g.address)} needs it`,
      fix: `${INSTALL}; or set ${GATEWAY_KEYS.bin} to its path.`,
    };
  if (g.kind === 'public-ip' && g.tls === 'acme' && version && older(version, MIN_CADDY_FOR_IP))
    return {
      id: 'caddy',
      label: 'Caddy',
      status: 'fail',
      detail: `caddy ${version}: a certificate for an IP address needs Caddy ${MIN_CADDY_FOR_IP} or newer`,
      fix: `Upgrade Caddy (${INSTALL}).`,
    };
  return {
    id: 'caddy',
    label: 'Caddy',
    status: 'ok',
    detail: `caddy ${version ?? out.trim().split('\n')[0]}; HTTPS for ${hostOf(g.address)} (${describeTls(g)})`,
    fix: null,
  };
}

function describeTls(g: Pick<GatewayConfig, 'kind' | 'tls'>): string {
  if (g.tls === 'internal') return "Caddy's own certificate authority";
  return g.kind === 'public-ip' ? "Let's Encrypt, short-lived IP certificate" : "Let's Encrypt";
}

export type Gateway = {
  config: GatewayConfig;
  publicUrl: string;
  caddyfile: string;
  logFile: string;
  stop(): Promise<void>;
};

export type GatewayOptions = {
  home: string;
  config: GatewayConfig;
  /** host:port of the factory, as Caddy reaches it. */
  upstream: string;
  out: Printer;
  /** Milliseconds to watch Caddy start before the factory reports it running (default 2000). */
  settleMs?: number;
  /** First restart delay after Caddy exits (default 2000; doubles up to a minute). */
  restartMs?: number;
};

/** The last lines of Caddy's log, for the reason it stopped. */
function tail(file: string, bytes = 4000): string {
  try {
    const size = statSync(file).size;
    const text = readFileSync(file, 'utf8');
    return text.slice(Math.max(0, text.length - Math.min(bytes, size)));
  } catch {
    return '';
  }
}

/** Why Caddy stopped, in a person's words, from its log. */
export function explainExit(log: string): string | null {
  if (/permission denied/i.test(log) && /:(80|443)\b/.test(log))
    return `Caddy may not open ports 80 and 443${BIND_FIX ? `; allow it with: ${BIND_FIX}` : ' (run it with the rights to)'}.`;
  if (/address already in use|only one usage of each socket address/i.test(log))
    return "Another program already listens on port 80 or 443 (a web server, or Caddy's own system service): stop it, or let the factory be the only one.";
  return null;
}

/**
 * Runs Caddy beside the factory until stop(): writes `<home>/gateway/Caddyfile`, keeps the certificates in
 * `<home>/gateway/data`, logs to `<home>/logs/caddy.log`, and starts Caddy again when it exits. A missing Caddy is a
 * warning: the factory still serves locally.
 */
export async function startGateway(o: GatewayOptions): Promise<Gateway> {
  const dir = join(o.home, 'gateway');
  mkdirSync(join(dir, 'data'), { recursive: true, mode: 0o700 });
  mkdirSync(join(dir, 'config'), { recursive: true, mode: 0o700 });
  mkdirSync(join(o.home, 'logs'), { recursive: true, mode: 0o700 });
  const file = join(dir, 'Caddyfile');
  const text = caddyfile(o.config, o.upstream, { managed: true });
  writeFileSync(file, text);
  const logFile = join(o.home, 'logs', 'caddy.log');
  const env = {
    ...process.env,
    // Caddy keeps its certificates, keys and ACME account under XDG_DATA_HOME on every platform.
    XDG_DATA_HOME: join(dir, 'data'),
    XDG_CONFIG_HOME: join(dir, 'config'),
  };

  let child: ChildProcess | null = null;
  let stopping = false;
  let missing = false;
  let delay = o.restartMs ?? 2000;
  let timer: NodeJS.Timeout | null = null;

  const launch = () => {
    const fd = openSync(logFile, 'a');
    const startedAt = Date.now();
    const c = spawn(...cliCommand(o.config.bin, ['run', '--config', file, '--adapter', 'caddyfile']), {
      env,
      stdio: ['ignore', fd, fd],
      windowsHide: true,
    });
    closeSync(fd);
    child = c;
    c.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        missing = true;
        o.out.warn(
          `Caddy not found (${o.config.bin}): ${INSTALL}. Until then the factory serves only on http://${o.upstream}.`,
        );
      } else o.out.warn(`Caddy did not start: ${err.message}`);
    });
    c.once('exit', (code, signal) => {
      if (child === c) child = null;
      if (stopping || missing) return;
      const why = explainExit(tail(logFile));
      o.out.warn(
        `Caddy stopped (${signal ?? `exit ${code}`})${why ? `: ${why}` : ''} See ${logFile}. Starting it again in ${Math.round(delay / 1000)} s.`,
      );
      // A Caddy that ran for a while gets the short delay again.
      if (Date.now() - startedAt > 60_000) delay = o.restartMs ?? 2000;
      timer = setTimeout(() => {
        timer = null;
        if (!stopping) launch();
      }, delay);
      delay = Math.min(delay * 2, 60_000);
    });
  };

  launch();
  // Most failures (a port in use, no right to bind it, a bad config) show in the first moments.
  await new Promise((r) => setTimeout(r, o.settleMs ?? 2000));

  return {
    config: o.config,
    publicUrl: publicUrlOf(o.config),
    caddyfile: file,
    logFile,
    async stop() {
      stopping = true;
      if (timer) clearTimeout(timer);
      const c = child as ChildProcess | null;
      if (!c || c.exitCode !== null) return;
      await new Promise<void>((done) => {
        const force = setTimeout(() => c.kill('SIGKILL'), 5000);
        c.once('exit', () => {
          clearTimeout(force);
          done();
        });
        c.kill('SIGTERM');
      });
    },
  };
}

export type GatewayCommand = {
  home: string;
  /** A domain or IP, `off`, `status`, or undefined (status). */
  action?: string;
  email?: string;
  internal?: boolean;
  /** Print a Caddyfile for a gateway on another machine that reaches the factory at this host:port. */
  upstream?: string;
  /** Where the Caddyfile goes for --upstream (default stdout). */
  write?: (s: string) => void;
  exec?: Exec;
  out: Printer;
};

/** `factory gateway`: set up, show or turn off HTTPS with Caddy. */
export async function runGateway(o: GatewayCommand): Promise<number> {
  const file = join(o.home, ENV_FILE);
  const current = readEnvFile(file);
  const write = o.write ?? ((s: string) => process.stdout.write(s));
  const action = o.action?.trim();

  if (!action || action === 'status') {
    const g = gatewayFrom(current);
    if (!g) {
      o.out.note(
        current.FACTORY_PUBLIC_URL
          ? `No gateway here; the factory says it is reached at ${current.FACTORY_PUBLIC_URL}.`
          : 'No HTTPS gateway. Set one up: factory gateway <domain or public IP>',
      );
      return 0;
    }
    const check = await caddyCheck(g, o.exec);
    o.out.note(`HTTPS at ${publicUrlOf(g)} through Caddy (${describeTls(g)}).`);
    o.out.checks([
      `  ${check.status === 'ok' ? 'ok  ' : 'fail'}  Caddy        ${check.detail}${check.fix ? `\n              ${check.fix}` : ''}`,
    ]);
    return check.status === 'ok' ? 0 : 1;
  }

  if (action === 'off') {
    const g = gatewayFrom(current);
    writeEnvValues(file, {
      [GATEWAY_KEYS.address]: null,
      [GATEWAY_KEYS.email]: null,
      [GATEWAY_KEYS.tls]: null,
      ...(g && current.FACTORY_PUBLIC_URL === publicUrlOf(g) ? { FACTORY_PUBLIC_URL: null } : {}),
    });
    o.out.note('HTTPS gateway off. Restart the factory; it serves only on 127.0.0.1 again.');
    return 0;
  }

  const address = action
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '')
    .replace(/^\[|\]$/g, '');
  const kind = classifyAddress(address);
  if (!kind) throw new Error(`"${action}" is neither a domain name nor an IP address.`);
  if (o.email !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(o.email))
    throw new Error(`--email ${o.email} is not an email address.`);
  const tls: GatewayConfig['tls'] = o.internal || kind === 'private-ip' ? 'internal' : 'acme';
  const g: GatewayConfig = {
    address,
    kind,
    tls,
    email: o.email ?? null,
    bin: current[GATEWAY_KEYS.bin] || 'caddy',
  };
  const url = publicUrlOf(g);

  // Caddy on another machine (the gateway host): print its Caddyfile; this factory only learns its public URL.
  if (o.upstream) {
    if (!/^[^\s:]+:\d+$/.test(o.upstream) && !/^\[[0-9a-f:]+\]:\d+$/i.test(o.upstream))
      throw new Error(
        `--upstream ${o.upstream} must be host:port, the factory's address as the gateway reaches it.`,
      );
    writeEnvValues(file, {
      FACTORY_PUBLIC_URL: url,
      [GATEWAY_KEYS.address]: null,
      [GATEWAY_KEYS.email]: null,
      [GATEWAY_KEYS.tls]: null,
    });
    write(caddyfile(g, o.upstream, { managed: false }));
    o.out.note(
      [
        'Put the Caddyfile above on the gateway machine (e.g. /etc/caddy/Caddyfile) and run Caddy there (caddy run, or its service).',
        `This factory must listen where the gateway reaches it: factory start --host <its private address> --port ${o.upstream.split(':').pop()}; keep that port closed to everyone else.`,
        `FACTORY_PUBLIC_URL is now ${url} (in ${file}); restart the factory.`,
      ].join('\n'),
    );
    return 0;
  }

  writeEnvValues(file, {
    [GATEWAY_KEYS.address]: address,
    [GATEWAY_KEYS.email]: g.email,
    [GATEWAY_KEYS.tls]: o.internal ? 'internal' : null,
    FACTORY_PUBLIC_URL: url,
  });
  const check = await caddyCheck(g, o.exec);
  const lines = [`HTTPS gateway: ${url} (${describeTls(g)}). Saved in ${file}.`];
  if (check.status !== 'ok') lines.push(`Caddy: ${check.detail}. ${check.fix}`);
  if (g.tls === 'acme')
    lines.push(
      kind === 'domain'
        ? `Point ${address}'s DNS (an A or AAAA record) at this machine.`
        : `${address} must be this machine's public address.`,
      'Ports 80 and 443 must reach this machine from the internet: the certificate authority checks the address through them.',
    );
  else
    lines.push(
      `Browsers trust Caddy's own certificate only where its root is installed: ${join(o.home, 'gateway', 'data', 'caddy', 'pki', 'authorities', 'local', 'root.crt')} (after the first start). GitHub cannot deliver webhooks to it; the factory polls instead.`,
    );
  if (BIND_FIX && check.status === 'ok')
    lines.push(`Caddy opens ports 80 and 443 as your user once allowed: ${BIND_FIX} (install.sh does this).`);
  lines.push(
    `Restart the factory (factory start, or factory service install). Webhook URL: ${url}/webhooks/github`,
  );
  o.out.note(lines.join('\n'));
  return 0;
}
