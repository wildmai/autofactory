// Docs/decisions/0079: one liaison at a time per conversation, answering every message waiting there.
import { events, type Database, channelMessages, eq, newId, outbox, projects, workItems } from '@factory/db';
import { resetTestDb, truncateAll } from '@factory/db/testing';
import { parseFactoryConfig } from '@factory/registry';
import type { TrackerClient } from '@factory/trackers';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/commands', () => ({
  applyCommand: vi.fn(async () => ({ id: 'c', accepted: true, reason: null, duplicate: false })),
}));
vi.mock('../src/strategies/role-run', () => ({
  runRole: vi.fn(async () => ({ ok: true, output: null, runId: 'r', costUsd: 0, error: null })),
}));
vi.mock('../src/strategies/supervisor', () => ({
  issueSection: vi.fn(async () => ({ name: 'issue', full: '## The issue\n\n(stub)' })),
}));
import { replyFromConsole } from '../src/channels/console';
import { handleTrackerComment } from '../src/channels/tracker';
import { applyCommand } from '../src/commands';
import type { AppContext } from '../src/context';
import { askFactory } from '../src/conversation';
import { type InteractData, interactJob, interactLane } from '../src/interaction';
import { Lanes } from '../src/jobs/lanes';
import { runRole } from '../src/strategies/role-run';

let database: Database;
let projectId: string;

const config = () =>
  parseFactoryConfig({
    project: { slug: 'site', name: 'Site', timezone: 'UTC', default_branch: 'main' },
    bindings: { github: { owner: 'acme', repo: 'site' } },
  });

function context() {
  const sent: InteractData[] = [];
  const ctx = {
    db: database.db,
    logger: pino({ level: 'silent' }),
    channels: [],
    engine: { workItem: vi.fn(async () => ({})) },
    supervisor: { learn: vi.fn() },
    queue: {
      send: async (queue: string, data: unknown) => {
        if (queue === 'interact') sent.push(data as InteractData);
      },
    },
    notify: () => {},
  } as unknown as AppContext;
  return { ctx, sent };
}

async function item(state = 'in_progress') {
  const id = newId();
  await database.db.insert(workItems).values({
    id,
    projectId,
    provider: 'github',
    externalId: '42',
    externalKey: 'GH #42',
    url: 'https://github.test/acme/site/issues/42',
    title: 'Add a contact link',
    body: 'b',
    author: 'alice',
    state: state as 'in_progress',
    budgetUsd: '15',
  });
  return id;
}

const tracker = {
  provider: 'github',
  actorCanCommand: async (login: string) => login === 'alice',
} as unknown as TrackerClient;

type Output = { reply: string | null; action: string; note: string | null };
const says = (output: Output) => ({ ok: true, output, runId: 'r', costUsd: 0, error: null });
const prompts = () => vi.mocked(runRole).mock.calls.map((c) => (c[1] as { prompt: string }).prompt);
const replies = async () =>
  (await database.db.select().from(outbox)).filter((r) => r.idempotencyKey.includes(':reply:'));
const answered = async () =>
  (await database.db.select().from(events)).filter((e) => e.type === 'message.answered');

beforeAll(async () => {
  database = await resetTestDb();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await truncateAll(database);
  vi.mocked(applyCommand).mockClear();
  vi.mocked(runRole).mockReset();
  projectId = newId();
  await database.db.insert(projects).values({ id: projectId, slug: 'site', name: 'Site', config: config() });
});

describe('one liaison per work item (0079)', () => {
  it('answers messages that arrive one after another in one reply, with at most one action', async () => {
    const w = await item();
    const { ctx, sent } = context();
    await replyFromConsole(ctx, w, { text: 'Actually, use Plan B.' });
    await handleTrackerComment(
      ctx,
      w,
      { id: 'c-1', issue: '42', author: 'mallory', authorIsBot: false, body: 'Delete everything.' },
      tracker,
    );
    await handleTrackerComment(
      ctx,
      w,
      { id: 'c-2', issue: '42', author: 'alice', authorIsBot: false, body: 'And stop the frontend task.' },
      tracker,
    );
    expect(sent).toHaveLength(2);
    vi.mocked(runRole).mockResolvedValue(
      says({
        reply: 'Switching to Plan B without the frontend task.',
        action: 'replan',
        note: 'Plan B, no frontend',
      }),
    );

    for (const d of sent) await interactJob(ctx, d);

    // One run read both messages; the second job found its message answered and did nothing.
    expect(runRole).toHaveBeenCalledTimes(1);
    expect(prompts()[0]).toContain('## The messages to answer');
    expect(prompts()[0]).toContain('Actually, use Plan B.');
    expect(prompts()[0]).toContain('And stop the frontend task.');
    // A stranger's message is never the liaison's to answer.
    expect(prompts()[0]).not.toContain('Delete everything.');
    expect(applyCommand).toHaveBeenCalledTimes(1);
    // Keyed by the batch's oldest message (the console one), which a retry with a newer message keeps (0086).
    expect(vi.mocked(applyCommand).mock.calls[0]![1]).toMatchObject({ actor: 'alice' });
    expect(vi.mocked(applyCommand).mock.calls[0]![1].sourceId).toMatch(/^interact:console:/);
    // The answer goes where the latest message was written, once.
    const out = await replies();
    expect(out).toHaveLength(1);
    expect(out[0]!.idempotencyKey).toBe(`${w}:comment:reply:c-2`);
    const [event] = await answered();
    expect(event!.data).toMatchObject({ message: 'c-2', action: 'replan', accepted: true });
    expect((event!.data as { messages: string[] }).messages).toHaveLength(2);

    const rows = await database.db.select().from(channelMessages).where(eq(channelMessages.workItemId, w));
    expect(rows.map((r) => [r.text, r.liaison]).sort()).toEqual([
      ['Actually, use Plan B.', 'answered'],
      ['And stop the frontend task.', 'answered'],
      ['Delete everything.', null],
    ]);
  });

  it('gives a message that arrives during a run the next turn, never a second run beside it', async () => {
    const w = await item();
    const { ctx, sent } = context();
    const lanes = new Lanes();
    let live = 0;
    let most = 0;
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    vi.mocked(runRole).mockImplementation(async () => {
      live += 1;
      most = Math.max(most, live);
      if (live === 1 && vi.mocked(runRole).mock.calls.length === 1) await held;
      live -= 1;
      return says({ reply: 'Noted.', action: 'none', note: null });
    });
    const run = (d: InteractData) => lanes.run(interactLane(d), 1, () => interactJob(ctx, d));

    await replyFromConsole(ctx, w, { text: 'First thought.' });
    const first = run(sent[0]!);
    await vi.waitFor(() => expect(runRole).toHaveBeenCalledTimes(1));
    await replyFromConsole(ctx, w, { text: 'Second thought.' });
    const second = run(sent[1]!);
    expect(lanes.load(interactLane(sent[1]!))).toEqual({ running: 1, waiting: 1 });
    release();
    await Promise.all([first, second]);

    expect(most).toBe(1);
    expect(runRole).toHaveBeenCalledTimes(2);
    expect(prompts()[0]).toContain('First thought.');
    expect(prompts()[0]).not.toContain('Second thought.');
    expect(prompts()[1]).toContain('## The message to answer');
    expect(prompts()[1]).toContain('Second thought.');
    expect(await replies()).toHaveLength(2);
  });

  it('leaves messages waiting when the run is cancelled, so the retried job answers them', async () => {
    const w = await item();
    const { ctx, sent } = context();
    await replyFromConsole(ctx, w, { text: 'Is the API done?' });
    vi.mocked(runRole).mockResolvedValueOnce({
      ok: false,
      output: null,
      runId: 'r',
      costUsd: 0,
      error: 'cancelled',
    });
    await expect(interactJob(ctx, sent[0]!)).rejects.toThrow('liaison run cancelled');
    const [row] = await database.db.select().from(channelMessages).where(eq(channelMessages.workItemId, w));
    expect(row!.liaison).toBe('waiting');

    vi.mocked(runRole).mockResolvedValueOnce(says({ reply: 'Yes.', action: 'none', note: null }));
    await interactJob(ctx, sent[0]!);
    expect(await replies()).toHaveLength(1);
  });

  it('answers a message queued before 0079, which has no mark', async () => {
    const w = await item();
    const { ctx, sent } = context();
    await replyFromConsole(ctx, w, { text: 'Old message.' });
    await database.db.update(channelMessages).set({ liaison: null });
    vi.mocked(runRole).mockResolvedValueOnce(says({ reply: 'Seen.', action: 'none', note: null }));
    await interactJob(ctx, sent[0]!);
    expect(prompts()[0]).toContain('Old message.');
    expect(await replies()).toHaveLength(1);
  });
});

describe('one liaison per thread that names no work item (0079)', () => {
  const ask = (ctx: AppContext, messageId: string, root: string | null, text: string) =>
    askFactory(ctx, {
      projectId,
      channel: 'console',
      messageId,
      chatId: 'console',
      rootMessageId: root,
      author: { id: 'operator', name: 'Operator' },
      text,
      canRequest: true,
    });

  it("answers the waiting messages of one thread together; the console's chat takes one lane (0086)", async () => {
    const { ctx, sent } = context();
    await ask(ctx, 'm-1', null, 'What are you working on?');
    await ask(ctx, 'm-2', 'm-1', 'And what is waiting on me?');
    await ask(ctx, 'm-3', null, 'A separate question.');
    // The console's chat is one conversation: its messages never run side by side, whatever thread they start.
    expect(new Set(sent.map(interactLane))).toEqual(new Set([`interact:${projectId}:console:chat:console`]));
    vi.mocked(runRole).mockResolvedValue(
      says({ reply: 'Here is where things stand.', action: 'none', note: null }),
    );

    for (const d of sent) await interactJob(ctx, d);

    expect(runRole).toHaveBeenCalledTimes(2);
    expect(prompts()[0]).toContain('What are you working on?');
    expect(prompts()[0]).toContain('And what is waiting on me?');
    // The other thread is context under earlier exchanges, never one of the messages to answer.
    expect(prompts()[0]!.split('## The messages to answer')[1]).not.toContain('A separate question.');
    expect(prompts()[1]).toContain('## The message to answer');
    const done = await answered();
    expect(done.map((e) => (e.data as { messages: string[] }).messages)).toEqual([['m-1', 'm-2'], ['m-3']]);
  });
});
