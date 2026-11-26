// Docs/decisions/0070: HTTPS with Caddy in front of the factory, for a domain or a bare IP.
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type Gateway,
  caddyCheck,
  caddyfile,
  classifyAddress,
  explainExit,
  gatewayFrom,
  publicUrlOf,
  runGateway,
  startGateway,
} from '../src/gateway';
import { readEnvFile } from '../src/home';
import { parseCli } from '../src/main';
import { printer } from '../src/print';

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

describe('addresses', () => {
  it('tells a domain, a public IP and a private IP apart', () => {
    expect(classifyAddress('factory.example.com')).toBe('domain');
    expect(classifyAddress('54.12.3.4')).toBe('public-ip');
    expect(classifyAddress('2600:1f18::5')).toBe('public-ip');
    expect(classifyAddress('[2600:1f18::5]')).toBe('public-ip');
    for (const a of ['10.0.0.7', '192.168.1.20', '172.16.4.4', '100.64.1.1', '127.0.0.1', 'fd12::1', '::1'])
      expect(classifyAddress(a)).toBe('private-ip');
    for (const a of ['localhost', 'not a host', '1.2.3', '-bad.example.com', '999.1.1.1'])
      expect(classifyAddress(a)).toBeNull();
  });

  it('reads the gateway from factory.env; a private address always uses Caddy’s own CA', () => {
    expect(gatewayFrom({})).toBeNull();
    expect(gatewayFrom({ FACTORY_GATEWAY_ADDRESS: '54.12.3.4' })).toEqual({
      address: '54.12.3.4',
      kind: 'public-ip',
      tls: 'acme',
      email: null,
      bin: 'caddy',
    });
    expect(gatewayFrom({ FACTORY_GATEWAY_ADDRESS: '192.168.1.20' })?.tls).toBe('internal');
    expect(
      gatewayFrom({ FACTORY_GATEWAY_ADDRESS: 'f.example.com', FACTORY_GATEWAY_TLS: 'internal' })?.tls,
    ).toBe('internal');
    expect(gatewayFrom({ FACTORY_GATEWAY_ADDRESS: 'x.y', FACTORY_CADDY_BIN: 'C:\\caddy.exe' })?.bin).toBe(
      'C:\\caddy.exe',
    );
    expect(() => gatewayFrom({ FACTORY_GATEWAY_ADDRESS: 'not a host' })).toThrow(/neither a domain/);
    expect(publicUrlOf({ address: '2600:1f18::5' })).toBe('https://[2600:1f18::5]');
  });
});

describe('the Caddyfile', () => {
  const base = { email: null, tls: 'acme' as const };
  it('asks Let’s Encrypt for a short-lived certificate for a public IP', () => {
    const text = caddyfile({ ...base, address: '54.12.3.4', kind: 'public-ip' }, '127.0.0.1:7300', {
      managed: true,
    });
    expect(text).toContain('\tadmin off');
    expect(text).toContain('54.12.3.4 {');
    expect(text).toContain('\t\tissuer acme {\n\t\t\tprofile shortlived\n\t\t}');
    expect(text).toContain('\treverse_proxy 127.0.0.1:7300');
  });

  it('leaves a domain to Caddy’s automatic HTTPS, with the contact email', () => {
    const text = caddyfile(
      { ...base, email: 'ops@example.com', address: 'f.example.com', kind: 'domain' },
      '127.0.0.1:7300',
      { managed: true },
    );
    expect(text).toContain('\temail ops@example.com');
    expect(text).not.toContain('tls');
    expect(text).toMatch(/f\.example\.com \{\n\treverse_proxy 127\.0\.0\.1:7300\n\}/);
  });

  it('uses Caddy’s own CA for a private address, and brackets IPv6', () => {
    expect(
      caddyfile({ ...base, tls: 'internal', address: '192.168.1.20', kind: 'private-ip' }, 'h:1', {
        managed: true,
      }),
    ).toContain('\ttls internal');
    expect(
      caddyfile({ ...base, address: '2600:1f18::5', kind: 'public-ip' }, 'h:1', { managed: true }),
    ).toContain('[2600:1f18::5] {');
  });

  it('keeps the admin API on for a Caddy the factory does not run', () => {
    expect(
      caddyfile({ ...base, address: 'f.example.com', kind: 'domain' }, '10.0.0.5:7300', { managed: false }),
    ).not.toContain('admin off');
  });
});

describe('caddyCheck', () => {
  const g = gatewayFrom({ FACTORY_GATEWAY_ADDRESS: '54.12.3.4' })!;
  it('fails without Caddy, and with one too old for an IP certificate', async () => {
    expect(await caddyCheck(g, async () => null)).toMatchObject({ status: 'fail', detail: /not found/ });
    expect(await caddyCheck(g, async () => 'v2.6.2 h1:x')).toMatchObject({
      status: 'fail',
      detail: /2\.10\.0 or newer/,
    });
    expect(await caddyCheck(g, async () => 'v2.10.2 h1:x')).toMatchObject({
      status: 'ok',
      detail: /short-lived/,
    });
    // A domain does not need the ACME profile.
    const d = gatewayFrom({ FACTORY_GATEWAY_ADDRESS: 'f.example.com' })!;
    expect((await caddyCheck(d, async () => 'v2.6.2 h1:x')).status).toBe('ok');
  });

  it('explains why Caddy stopped', () => {
    expect(explainExit('Error: listen tcp :443: bind: permission denied')).toMatch(/ports 80 and 443/);
    expect(explainExit('listen tcp :80: bind: address already in use')).toMatch(/Another program/);
    expect(explainExit('something else')).toBeNull();
  });
});

describe('factory gateway', () => {
  const quiet = () => {
    const lines: string[] = [];
    return { lines, out: printer((s) => lines.push(s)) };
  };
  const exec = async () => 'v2.10.2 h1:x';

  it('records a public IP with its public URL, and turns it off again', async () => {
    const home = tmp('gw-');
    const { lines, out } = quiet();
    expect(parseCli(['gateway', '54.12.3.4', '--email', 'a@b.co'])).toMatchObject({
      command: 'gateway',
      action: '54.12.3.4',
    });
    await runGateway({ home, action: 'https://54.12.3.4/', email: 'a@b.co', exec, out });
    expect(readEnvFile(join(home, 'factory.env'))).toMatchObject({
      FACTORY_GATEWAY_ADDRESS: '54.12.3.4',
      FACTORY_GATEWAY_EMAIL: 'a@b.co',
      FACTORY_PUBLIC_URL: 'https://54.12.3.4',
    });
    expect(lines.join('\n')).toMatch(/short-lived IP certificate[\s\S]*Ports 80 and 443/);
    expect(lines.join('\n')).toContain('https://54.12.3.4/webhooks/github');

    await runGateway({ home, action: 'off', exec, out });
    const env = readEnvFile(join(home, 'factory.env'));
    expect(env.FACTORY_GATEWAY_ADDRESS).toBeUndefined();
    expect(env.FACTORY_PUBLIC_URL).toBeUndefined();
  });

  it('prints a Caddyfile for a gateway on another machine, and refuses what is not an address', async () => {
    const home = tmp('gw-');
    const { out } = quiet();
    let printed = '';
    await runGateway({
      home,
      action: 'f.example.com',
      upstream: '10.0.0.5:7300',
      write: (s) => {
        printed += s;
      },
      exec,
      out,
    });
    expect(printed).toMatch(/f\.example\.com \{\n\treverse_proxy 10\.0\.0\.5:7300\n\}/);
    expect(readEnvFile(join(home, 'factory.env'))).toMatchObject({
      FACTORY_PUBLIC_URL: 'https://f.example.com',
    });
    expect(readEnvFile(join(home, 'factory.env')).FACTORY_GATEWAY_ADDRESS).toBeUndefined();
    await expect(runGateway({ home, action: 'not a host', exec, out })).rejects.toThrow(/neither a domain/);
    await expect(runGateway({ home, action: 'x.example.com', upstream: 'nope', exec, out })).rejects.toThrow(
      /host:port/,
    );
  });
});

describe('startGateway', () => {
  let gw: Gateway | null = null;
  afterEach(async () => {
    await gw?.stop();
    gw = null;
  });

  /** A stand-in for caddy: records how it was started, fails once like a port it may not bind, then keeps running. */
  function fakeCaddy(dir: string): { bin: string; calls: string } {
    const bin = join(dir, 'caddy.mjs');
    const calls = join(dir, 'calls.jsonl');
    writeFileSync(
      bin,
      `#!/usr/bin/env node
import * as fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ argv: process.argv.slice(2), data: process.env.XDG_DATA_HOME }) + '\\n');
const once = ${JSON.stringify(join(dir, 'crashed'))};
if (!fs.existsSync(once)) { fs.writeFileSync(once, ''); console.error('Error: listen tcp :443: bind: permission denied'); process.exit(1); }
setInterval(() => {}, 1000);
`,
    );
    chmodSync(bin, 0o755);
    return { bin, calls };
  }

  it('writes the Caddyfile, runs Caddy with its data in the home, restarts it after a crash and stops it', async () => {
    const home = tmp('gw-home-');
    const { bin, calls } = fakeCaddy(tmp('gw-bin-'));
    const lines: string[] = [];
    const config = { ...gatewayFrom({ FACTORY_GATEWAY_ADDRESS: '54.12.3.4' })!, bin };
    gw = await startGateway({
      home,
      config,
      upstream: '127.0.0.1:7300',
      out: printer((s) => lines.push(s)),
      settleMs: 1500,
      restartMs: 200,
    });
    expect(gw.publicUrl).toBe('https://54.12.3.4');
    expect(readFileSync(join(home, 'gateway', 'Caddyfile'), 'utf8')).toContain('profile shortlived');
    const started = readFileSync(calls, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(started.length).toBe(2);
    expect(started[0]).toEqual({
      argv: ['run', '--config', join(home, 'gateway', 'Caddyfile'), '--adapter', 'caddyfile'],
      data: join(home, 'gateway', 'data'),
    });
    expect(lines.join('\n')).toMatch(/Caddy stopped \(exit 1\): Caddy may not open ports 80 and 443/);
    expect(readFileSync(join(home, 'logs', 'caddy.log'), 'utf8')).toContain('permission denied');
    await gw.stop();
    gw = null;
  }, 15_000);

  it('warns and goes on serving locally when Caddy is not installed', async () => {
    const home = tmp('gw-home-');
    const lines: string[] = [];
    gw = await startGateway({
      home,
      config: { ...gatewayFrom({ FACTORY_GATEWAY_ADDRESS: 'f.example.com' })!, bin: join(home, 'no-caddy') },
      upstream: '127.0.0.1:7300',
      out: printer((s) => lines.push(s)),
      settleMs: 300,
    });
    expect(lines.join('\n')).toMatch(/Caddy not found .*serves only on http:\/\/127\.0\.0\.1:7300/);
    expect(existsSync(join(home, 'gateway', 'Caddyfile'))).toBe(true);
  });
});
