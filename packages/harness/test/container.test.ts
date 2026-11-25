import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { FAKE_HARNESS_DIR, fakeBin } from '@factory/fake-harness';
import { describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/claude';
import { containerCommand, worktreeGitDir } from '../src/container';
import { gitRepo, request, role, scenario, tmp, validReport } from './helpers';

const FAKE_DOCKER = join(import.meta.dirname, 'fixtures', 'fake-docker.mjs');

describe('containerCommand', () => {
  it('mounts the worktree, run dir and git dir at the same paths and passes env by name', () => {
    const repo = gitRepo();
    const wt = join(tmp(), 'wt');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'f', wt], { cwd: repo });
    expect(worktreeGitDir(wt)).toBe(join(repo, '.git'));
    expect(worktreeGitDir(repo)).toBeNull();

    const c = containerCommand(
      { image: 'factory-runner:2.1.309', network: 'factory-egress', proxy: 'http://egress:3128' },
      {
        bin: '/usr/local/bin/claude',
        argv: ['-p', '--output-format', 'stream-json'],
        cwd: wt,
        runDir: '/f/runs/r1',
        env: { ANTHROPIC_API_KEY: 'sk-secret', CLAUDE_CONFIG_DIR: '/f/runs/r1/c' },
        readOnlyMounts: ['/f/memory/issue1'],
      },
    );
    expect(c.bin).toBe('docker');
    expect(c.argv.slice(0, 4)).toEqual(['run', '--rm', '-i', '--read-only']);
    expect(c.argv).toEqual(expect.arrayContaining(['--network', 'factory-egress', '--cap-drop', 'ALL']));
    for (const m of [wt, '/f/runs/r1', join(repo, '.git')]) expect(c.argv).toContain(`${m}:${m}`);
    expect(c.argv.join(' ')).toContain(`-w ${wt}`);
    expect(c.argv).toContain('/f/memory/issue1:/f/memory/issue1:ro');
    expect(c.argv.join(' ')).toContain('-e ANTHROPIC_API_KEY');
    expect(c.argv.join(' ')).toContain('-e HTTPS_PROXY');
    expect(c.argv.join(' ')).not.toContain('sk-secret');
    expect(c.argv.slice(-4)).toEqual(['claude', '-p', '--output-format', 'stream-json']);
    expect(c.env).toMatchObject({
      ANTHROPIC_API_KEY: 'sk-secret',
      HOME: '/tmp/home',
      HTTPS_PROXY: 'http://egress:3128',
    });
  });
});

describe('ClaudeCodeAdapter with workspace: container', () => {
  it('runs the CLI through the container runtime', async () => {
    const log = join(tmp(), 'docker.log');
    const memory = tmp();
    const adapter = new ClaudeCodeAdapter({
      bin: fakeBin('claude'),
      factoryHome: tmp(),
      container: { image: 'factory-runner:test', network: 'none', runtime: FAKE_DOCKER },
      baseEnv: { FAKE_DOCKER_LOG: log, FAKE_DOCKER_BIN_DIR: FAKE_HARNESS_DIR },
    });
    const sc = scenario({ turns: [{ report: validReport }] });
    const r = await adapter.run(
      request(gitRepo(), {
        memoryDir: memory,
        role: role({ workspace: 'container' }),
        env: { FAKE_SCENARIO: sc },
      }),
      () => {},
      new AbortController().signal,
    );
    expect(r.status, r.error ?? 'container invocation').toBe('succeeded');
    expect(r.output).toEqual(validReport);
    expect(r.argv[0]).toBe(FAKE_DOCKER);
    const argv = JSON.parse(readFileSync(log, 'utf8').trim()) as string[];
    expect(argv).toEqual(
      expect.arrayContaining(['--read-only', 'factory-runner:test', basename(fakeBin('claude'))]),
    );
    expect(argv).toContain(`${memory}:${memory}:ro`);
  });

  it('names the missing container runtime', async () => {
    const adapter = new ClaudeCodeAdapter({
      bin: fakeBin('claude'),
      factoryHome: tmp(),
      container: { image: 'factory-runner:test', network: 'none', runtime: 'no-such-runtime' },
    });
    const r = await adapter.run(
      request(gitRepo(), { role: role({ workspace: 'container' }) }),
      () => {},
      new AbortController().signal,
    );
    expect(r).toMatchObject({ status: 'failed' });
    expect(r.error).toMatch(/^container runtime no-such-runtime not found/);
  });

  it('fails clearly when no runner image is configured', async () => {
    const adapter = new ClaudeCodeAdapter({ bin: fakeBin('claude'), factoryHome: tmp() });
    const r = await adapter.run(
      request(gitRepo(), { role: role({ workspace: 'container' }) }),
      () => {},
      new AbortController().signal,
    );
    expect(r.status).toBe('failed');
    expect(r.error).toMatch(/no runner image is configured/);
  });
});
