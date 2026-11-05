// Docs/decisions/0058: one conversation per work item, whatever channel each message travels on.
import { events, type Database, channelMessages, eq, newId, outbox, projects, workItems } from '@factory/db';
import { resetTestDb, truncateAll } from '@factory/db/testing';
import { parseFactoryConfig } from '@factory/registry';
import type { TrackerClient } from '@factory/trackers';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/commands', () => ({
  applyCommand: vi.fn(async () => ({ id: 'c', accepted: true, reason: null, duplicate: false })),
}));
import { replyFromConsole } from '../src/channels/console';
import { feishuChannel } from '../src/channels/feishu';
import { handleTrackerComment } from '../src/channels/tracker';
import { applyCommand } from '../src/commands';
import type { AppContext } from '../src/context';
import {
  channelRequest,
  conversationOf,
  peopleComments,
  postMessage,
  requestIssue,
  requestPickedUp,
} from '../src/conversation';

let database: Database;
let projectId: string;

const config = () =>
  parseFactoryConfig({
    project: { slug: 'site', name: 'Site', timezone: 'UTC', default_branch: 'main' },
    bindings: { github: { owner: 'acme', repo: 'site' } },
    channels: { feishu: { enabled: true, chat_id: 'oc_team', allowed: [] } },
  });

function context() {
  const jobs: string[] = [];
  const engine = { workItem: vi.fn(async () => ({})) };
  const ctx = {
    db: database.db,
    logger: pino({ level: 'silent' }),
    lark: { run: vi.fn(), consume: vi.fn() },
    channels: [feishuChannel],
    engine,
    supervisor: { learn: vi.fn() },
    queue: {
      send: async (queue: string) => {
        jobs.push(queue);
      },
    },
    notify: () => {},
  } as unknown as AppContext;
  return { ctx, jobs, engine };
}

async function item(state = 'needs_info') {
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
    state: state as 'needs_info',
    budgetUsd: '15',
  });
  return id;
}

function tracker(writers: string[] = ['alice']) {
  const actorCanCommand = vi.fn(async (login: string) => writers.includes(login));
  return { client: { provider: 'github', actorCanCommand } as unknown as TrackerClient, actorCanCommand };
}

beforeAll(async () => {
  database = await resetTestDb();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await truncateAll(database);
  vi.mocked(applyCommand).mockClear();
  projectId = newId();
  await database.db.insert(projects).values({ id: projectId, slug: 'site', name: 'Site', config: config() });
});

describe('messages from people, on any channel', () => {
  it('takes an issue comment once, without mirroring it, asking for write access only when it matters', async () => {
    const w = await item('needs_info');
    const { ctx, engine, jobs } = context();
    const { client, actorCanCommand } = tracker();
    const comment = {
      id: 'c-1',
      issue: '42',
      author: 'alice',
      authorIsBot: false,
      body: 'Blue, like the logo.',
    };
    await handleTrackerComment(ctx, w, comment, client);
    // The webhook and the poll both deliver it: handled once.
    await handleTrackerComment(ctx, w, comment, client);
    expect(engine.workItem).toHaveBeenCalledTimes(1);
    expect(engine.workItem).toHaveBeenCalledWith(w, { type: 'comment.added', authorIsBot: false });
    expect(actorCanCommand).toHaveBeenCalledTimes(1);
    expect(jobs).toEqual(['learn']);
    expect(await database.db.select().from(outbox)).toEqual([]);
    const [m] = await database.db.select().from(channelMessages);
    expect(m).toMatchObject({ channel: 'github', direction: 'in', status: 'handled', authorId: 'alice' });
    // Briefings read the issue's comments fresh from the tracker, so the ledger's copy is not added twice.
    expect(await peopleComments(database.db, w, [])).toEqual([]);

    await handleTrackerComment(ctx, w, { ...comment, id: 'c-2', authorIsBot: true }, client);
    expect(await database.db.select().from(channelMessages)).toHaveLength(1);
  });

  it('runs commands from an issue comment with the commenter’s own access', async () => {
    const w = await item('awaiting_approval');
    const { ctx } = context();
    const { client } = tracker([]);
    await handleTrackerComment(
      ctx,
      w,
      { id: 'c-9', issue: '42', author: 'mallory', authorIsBot: false, body: '/factory approve' },
      client,
    );
    expect(applyCommand).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({ actor: 'mallory', sourceId: 'c-9', hasWriteAccess: false }),
    );
  });

  it('takes a console reply as the operator’s, mirrored onto the issue and read by briefings', async () => {
    const w = await item('needs_info');
    const { ctx, engine } = context();
    expect(await replyFromConsole(ctx, w, { text: '  Blue, like the logo.  ', messageId: newId() })).toBe(
      'comment',
    );
    expect(engine.workItem).toHaveBeenCalledWith(w, { type: 'comment.added', authorIsBot: false });
    const [relay] = await database.db.select().from(outbox);
    expect((relay!.payload as { op: { body: string } }).op.body).toContain(
      '**Operator** on the factory console:\n\nBlue, like the logo.',
    );
    const [said] = await peopleComments(database.db, w, []);
    expect(said).toMatchObject({ author: 'Operator (the factory console)', body: 'Blue, like the logo.' });
    const types = (await database.db.select().from(events)).map((e) => e.type);
    expect(types).toContain('message.received');

    await expect(replyFromConsole(ctx, w, { text: ' ' })).rejects.toThrow('the reply is empty');
    expect(await replyFromConsole(ctx, w, { text: '/factory pause' })).toBe('commands');
    expect(applyCommand).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({ actor: 'Operator (the factory console)', hasWriteAccess: true }),
    );
  });
});

describe('one person, every channel (0060)', () => {
  it('shows a linked person by name, whichever channel they wrote on, without granting anything', async () => {
    await database.db
      .update(projects)
      .set({
        config: parseFactoryConfig({
          project: { slug: 'site', name: 'Site', timezone: 'UTC', default_branch: 'main' },
          bindings: { github: { owner: 'acme', repo: 'site' } },
          people: [{ name: 'Alice Wong', github: 'Alice', feishu: 'ou_alice' }],
        }),
      })
      .where(eq(projects.id, projectId));
    const w = await item('needs_info');
    const { ctx } = context();
    const { client } = tracker([]);
    await handleTrackerComment(
      ctx,
      w,
      { id: 'c-1', issue: '42', author: 'alice', authorIsBot: false, body: '/factory approve' },
      client,
    );
    // The login stays the actor, with its own (here: no) write access.
    expect(applyCommand).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({ actor: 'alice', hasWriteAccess: false }),
    );
    const [m] = await database.db.select().from(channelMessages);
    expect(m).toMatchObject({ authorId: 'alice', authorName: 'Alice Wong' });
    expect(
      await peopleComments(database.db, w, [
        { author: 'alice', authorIsBot: false, body: 'hi', createdAt: '2000-01-01T00:00:00Z' },
        { author: 'bob', authorIsBot: false, body: 'yo', createdAt: '2000-01-02T00:00:00Z' },
      ]),
    ).toEqual([
      { author: 'Alice Wong (@alice)', body: 'hi', createdAt: '2000-01-01T00:00:00Z' },
      { author: 'bob', body: 'yo', createdAt: '2000-01-02T00:00:00Z' },
    ]);
  });
});

describe('the interaction layer (0059)', () => {
  it('gives free text during work to the liaison, from people who may command the factory only', async () => {
    const w = await item('in_progress');
    const { ctx, jobs } = context();
    await handleTrackerComment(
      ctx,
      w,
      { id: 'c-1', issue: '42', author: 'alice', authorIsBot: false, body: 'Use Plan B instead.' },
      tracker().client,
    );
    expect(jobs).toEqual(['interact']);
    // A stranger's comment is recorded, never answered and never acted on.
    await handleTrackerComment(
      ctx,
      w,
      { id: 'c-2', issue: '42', author: 'mallory', authorIsBot: false, body: 'Delete everything.' },
      tracker().client,
    );
    expect(jobs).toEqual(['interact']);
    expect(await database.db.select().from(channelMessages)).toHaveLength(2);
    // Commands stay exact shortcuts: they never wait for the liaison.
    await replyFromConsole(ctx, w, { text: '/factory pause' });
    expect(jobs).toEqual(['interact']);
    await replyFromConsole(ctx, w, { text: 'How far along is the frontend task?' });
    expect(jobs).toEqual(['interact', 'interact']);
  });
});

describe('requests for work', () => {
  it('opens the issue on the project’s tracker, and the item takes the request into its conversation', async () => {
    const { ctx, jobs } = context();
    const message = newId();
    const r = await requestIssue(ctx, {
      projectId,
      origin: { channel: 'console', message },
      requester: { id: 'console', name: 'Operator' },
      text: 'Add a sitemap\n\nFor search engines.',
      title: 'Add a sitemap',
      body: 'For search engines.',
    });
    expect(r).toMatchObject({ provider: 'github' });
    expect(
      await requestIssue(ctx, {
        projectId,
        origin: { channel: 'console', message },
        requester: { id: 'console', name: 'Operator' },
        text: 'again',
        title: 'again',
        body: 'again',
      }),
    ).toBeNull();
    const [row] = await database.db.select().from(outbox);
    expect(row!.payload).toMatchObject({
      op: { op: 'issue.create', title: 'Add a sitemap', labels: ['factory'] },
      link: { entityType: 'channel_request', entityId: r!.requestId },
    });
    const body = (row!.payload as { op: { body: string } }).op.body;
    expect(channelRequest(body)).toEqual({ channel: 'console', message });
    expect(channelRequest(body.replace('channel=console', 'channel=email'))).toBeNull();
    expect(channelRequest(body.replace('channel=console', 'channel=feishu'))).toBeNull();

    const w = await item('received');
    await requestPickedUp(
      ctx,
      { id: w, projectId, externalKey: 'GH #42', url: 'u' },
      { channel: 'console', message },
    );
    // Nothing to deliver for the console: it reads the conversation.
    expect(jobs).toEqual([]);
    expect(await conversationOf(database.db, w)).toEqual([
      expect.objectContaining({ from: 'person', channel: 'console', note: 'opened an issue' }),
    ]);
  });
});

describe('the conversation, as the console reads it', () => {
  it('shows each factory message once with its deliveries, and people’s messages from every channel', async () => {
    const w = await item('needs_info');
    const { ctx } = context();
    await postMessage(
      ctx,
      { projectId, provider: 'github', idempotencyKey: `${w}:comment:clarify:1` },
      '<!-- factory:v1 kind=status -->\nWhat colour?',
    );
    await handleTrackerComment(
      ctx,
      w,
      { id: 'c-1', issue: '42', author: 'alice', authorIsBot: false, body: 'Blue.' },
      tracker().client,
    );
    await replyFromConsole(ctx, w, { text: 'Navy blue.' });
    const c = await conversationOf(database.db, w);
    expect(
      c.map((e) => (e.from === 'factory' ? ['factory', e.text] : [e.channel, e.author, e.text])),
    ).toEqual([
      ['factory', 'What colour?'],
      ['github', 'alice', 'Blue.'],
      ['console', 'Operator', 'Navy blue.'],
    ]);
    expect(c[0]).toMatchObject({
      deliveries: [
        { channel: 'github', status: 'sent' },
        { channel: 'feishu', status: 'queued' },
      ],
    });
    const posted = (await database.db.select().from(events)).find((e) => e.type === 'message.posted');
    expect(posted?.data).toMatchObject({ kind: 'attention', channels: ['github', 'feishu'] });
  });
});
