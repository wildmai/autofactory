// Docs/decisions/0081: agents hold no GitHub login. A local run gets a `gh` first on its PATH that hands the command
// to the orchestrator (the broker), which runs the real `gh` with the operator's login if the command only reads,
// and returns its output. The run's capability opens the broker for that run only, and only while it lives.
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

/** What the orchestrator gives a run: where the broker listens and the run's capability. */
export type GhBrokerGrant = { url: string; token: string };

/** The orchestrator's side: a capability per live run, closed when the run ends. */
export interface GhBrokerLink {
  open(runId: string, cwd: string): GhBrokerGrant | null;
  close(runId: string): void;
}

/** Variables that would hand an agent a GitHub login; never passed to agent runs. */
export const GH_LOGIN_VARS = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GH_CONFIG_DIR',
];

/** The client: sends argv to the broker and prints what the real `gh` printed, with its exit code. */
export const GH_BROKER_CLIENT = `// Written by the software factory for this run: gh commands go to the factory, which reads GitHub for the agent.
import { readFileSync } from 'node:fs';
const { url, token } = JSON.parse(readFileSync(new URL('./gh-broker.json', import.meta.url), 'utf8'));
try {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ argv: process.argv.slice(2) }),
  });
  const out = await r.json().catch(() => ({ stderr: 'the factory gh broker answered ' + r.status + '\\n', code: 1 }));
  if (out.stdout) process.stdout.write(out.stdout);
  if (out.stderr) process.stderr.write(out.stderr);
  process.exitCode = typeof out.code === 'number' ? out.code : 1;
} catch (err) {
  process.stderr.write('gh: the factory gh broker is not reachable (' + (err && err.message) + ')\\n');
  process.exitCode = 1;
}
`;

/** Writes the shim (`gh`, `gh.cmd` on Windows) and its client into the run folder; returns the folder for PATH. */
export function writeGhShim(runDir: string, grant: GhBrokerGrant): string {
  const bin = join(runDir, 'gh-bin');
  mkdirSync(bin, { recursive: true });
  const client = join(bin, 'gh-broker.mjs');
  writeFileSync(client, GH_BROKER_CLIENT);
  writeFileSync(join(bin, 'gh-broker.json'), JSON.stringify(grant), { mode: 0o600 });
  const sh = join(bin, 'gh');
  // This node, by its path: the agent's PATH may not have one.
  writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${client}" "$@"\n`);
  chmodSync(sh, 0o755);
  writeFileSync(join(bin, 'gh.cmd'), `@"${process.execPath}" "${client}" %*\r\n`);
  return bin;
}

/**
 * The agent's environment without a GitHub login: the login variables dropped, `gh` pointed at an empty config
 * folder (so it finds none of the operator's), and the shim first on PATH when the run has a broker.
 */
export function withoutGhLogin(
  env: Record<string, string>,
  runDir: string,
  shimDir: string | null,
): Record<string, string> {
  const out: Record<string, string> = {};
  const drop = new Set(GH_LOGIN_VARS.map((n) => n.toUpperCase()));
  for (const [k, v] of Object.entries(env)) if (!drop.has(k.toUpperCase())) out[k] = v;
  const config = join(runDir, 'gh-config');
  mkdirSync(config, { recursive: true, mode: 0o700 });
  out.GH_CONFIG_DIR = config;
  if (shimDir) {
    // Windows spells it Path; whichever spelling the environment uses is kept.
    const key = Object.keys(out).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
    out[key] = out[key] ? `${shimDir}${delimiter}${out[key]}` : shimDir;
  }
  return out;
}
