import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Database,
  channelMessages,
  channelThreads,
  eq,
  newId,
  outbox,
  projects,
  workItems,
} from '@factory/db';
import { resetTestDb, truncateAll } from '@factory/db/testing';
import { parseFactoryConfig } from '@factory/registry';
import { parseMarker } from '@factory/trackers';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/commands', () => ({
  applyCommand: vi.fn(async () => ({ id: 'c', accepted: true, reason: null, duplicate: false })),
}));
// Docs/decisions/0060: the liaison reads a message that names no item; here it says what each test needs.
vi.mock('../src/strategies/role-run', () => ({
  runRole: vi.fn(async () => ({ ok: true, output: null, runId: 'r', costUsd: 0, error: null })),
}));
import { channelJob, feishuChannel, handleFeishuEvent } from '../src/channels/feishu';
import { type Lark, LarkCli, LarkError, plainText } from '../src/channels/lark';
import { applyCommand } from '../src/commands';
import type { AppContext } from '../src/context';
import {
  channelRequest,
  chatText,
  messageKey,
  messageOf,
  peopleComments,
  postMessage,
  requestPickedUp,
} from '../src/conversation';
import { type InteractData, interactJob } from '../src/interaction';
import { runRole } from '../src/strategies/role-run';

const CHAT = 'oc_team';
const ALICE = 'ou_alice';

let database: Database;
let projectId: string;

/** A stub bot: records each command, answers `+messages-send` with a new message id. */
class StubLark implements Lark {
  calls: Array<{ args: string[]; input?: string }> = [];
  fail: Error | null = null;
  private n = 0;
  async run<T>(args: string[], input?: string): Promise<T> {
    this.calls.push({ args, input });
    if (this.fail) throw this.fail;
    this.n += 1;
    return { message_id: `om_${this.n}` } as T;
  }
  async consume(): Promise<void> {}
}

const config = (feishu: Record<string, unknown> = {}) =>
  parseFactoryConfig({
    project: { slug: 'site', name: 'Site', timezone: 'UTC', default_branch: 'main' },
    bindings: { github: { owner: 'acme', repo: 'site' } },
    channels: {
      feishu: { enabled: true, chat_id: CHAT, allowed: [{ id: ALICE, name: 'Alice' }], ...feishu },
    },
  });

function context(lark: Lark | null = new StubLark()) {
  const sent: Array<{ queue: string; data: unknown; key: string }> = [];
  const engine = { workItem: vi.fn(async () => ({})) };
  const ctx = {
    db: database.db,
    logger: pino({ level: 'silent' }),
    lark,
    channels: [feishuChannel],
    engine,
    supervisor: { learn: vi.fn() },
    queue: {
      send: async (queue: string, data: unknown, o: { singletonKey: string }) => {
        sent.push({ queue, data, key: o.singletonKey });
      },
    },
    notify: () => {},
  } as unknown as AppContext;
  return { ctx, sent, engine, lark: lark as StubLark };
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

const event = (over: Record<string, unknown> = {}) => ({
  message_id: `om_in_${Math.random().toString(36).slice(2)}`,
  chat_id: CHAT,
  chat_type: 'group',
  sender_id: ALICE,
  sender_type: 'user',
  content: 'hello',
  mentions: [],
  ...over,
});

/** What the liaison answers to the next message that names no item. */
function liaisonSays(output: { reply: string | null; action: string; note: string | null }) {
  vi.mocked(runRole).mockResolvedValueOnce({ ok: true, output, runId: 'r', costUsd: 0, error: null });
}

/** Runs the interact job the message queued. */
async function answer(ctx: AppContext, sent: Array<{ queue: string; data: unknown }>) {
  const job = sent.filter((x) => x.queue === 'interact').at(-1)!;
  await interactJob(ctx, job.data as InteractData);
}

async function thread(workItemId: string, root = 'om_root') {
  await database.db.insert(channelThreads).values({
    id: newId(),
    projectId,
    workItemId,
    channel: 'feishu',
    chatId: CHAT,
    rootMessageId: root,
  });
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

describe('what goes to Feishu (docs/decisions/0054, 0058)', () => {
  const id = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
  const sent = (key: string) => ({ projectId, provider: 'github' as const, idempotencyKey: key });
  it('posts what asks or tells a person as a message, not progress noise', () => {
    for (const k of [
      'comment:clarify:1',
      'comment:questions:1',
      'comment:approval:9',
      'comment:escalation:a:1:2',
      'command:abc',
      'preferences:c1',
      'autonomy:sha',
      'comment:done:3',
      'comment:pr_closed:3',
    ])
      expect(messageOf(`${id}:${k}`)).toEqual({ workItemId: id, kind: 'attention' });
    for (const k of ['comment:picked_up', 'comment:triaged:1', 'labels:x:1', 'comment:check:1', 'relay:om_1'])
      expect(messageOf(`${id}:${k}`)).toBeNull();
    expect(messageOf(`${id}:plan-comment:h`)).toEqual({ workItemId: id, kind: 'plan' });
    expect(messageOf('main-health:p:sha')).toBeNull();
  });

  it('drops the marker and keeps idempotency keys within Feishu’s 50 characters', () => {
    expect(chatText('<!-- factory:v1 kind=status item=GH_#1 step=done -->\n**Factory** is done.')).toBe(
      '**Factory** is done.',
    );
    expect(messageKey(`${id}:comment:escalation:task-1:2:3`).length).toBeLessThanOrEqual(50);
    expect(messageKey('a')).toBe(messageKey('a'));
    expect(messageKey('a')).not.toBe(messageKey('b'));
  });

  it('queues a posted question once, and nothing for a project without Feishu or without a bot', async () => {
    const w = await item();
    const { ctx, sent: jobs } = context();
    const row = sent(`${w}:comment:clarify:1`);
    expect(await postMessage(ctx, row, '<!-- factory:v1 kind=status -->\nWhat colour?')).toEqual([
      'github',
      'feishu',
    ]);
    expect(await postMessage(ctx, row, '<!-- factory:v1 kind=status -->\nWhat colour?')).toBeNull();
    const rows = await database.db.select().from(channelMessages).orderBy(channelMessages.channel);
    expect(rows.map((r) => [r.channel, r.direction, r.status, r.text, r.idempotencyKey])).toEqual([
      ['feishu', 'out', 'queued', 'What colour?', messageKey(row.idempotencyKey)],
      ['github', 'out', 'sent', 'What colour?', messageKey(row.idempotencyKey)],
    ]);
    expect(rows[0]!.chatId).toBe(CHAT);
    expect(jobs).toEqual([
      {
        queue: 'channel',
        data: { workItemId: w, key: messageKey(row.idempotencyKey) },
        key: `channel:${messageKey(row.idempotencyKey)}`,
      },
    ]);

    expect(await postMessage(ctx, sent(`${w}:comment:picked_up`), 'x')).toBeNull();
    // A plan goes to Feishu only with `forward: all`; the tracker has it either way.
    expect(await postMessage(ctx, sent(`${w}:plan-comment:1`), 'plan')).toEqual(['github']);
    expect(await postMessage(context(null).ctx, sent(`${w}:comment:approval:1`), 'x')).toEqual(['github']);
    await database.db.update(projects).set({ config: config({ enabled: false }) });
    expect(await postMessage(ctx, sent(`${w}:comment:approval:2`), 'x')).toEqual(['github']);
    await database.db.update(projects).set({ config: config({ forward: 'all' }) });
    expect(await postMessage(ctx, sent(`${w}:plan-comment:2`), 'plan')).toEqual(['github', 'feishu']);
  });

  it('starts one thread per item and replies in it after that', async () => {
    const w = await item();
    const { ctx, lark } = context();
    await postMessage(ctx, sent(`${w}:comment:clarify:1`), 'What colour?');
    await postMessage(ctx, sent(`${w}:comment:approval:2`), 'Ready for review.');
    const [first, second] = await database.db
      .select()
      .from(channelMessages)
      .where(eq(channelMessages.channel, 'feishu'))
      .orderBy(channelMessages.createdAt);
    await channelJob(ctx, { workItemId: w, key: first!.idempotencyKey! });
    await channelJob(ctx, { workItemId: w, key: second!.idempotencyKey! });
    await channelJob(ctx, { workItemId: w, key: second!.idempotencyKey! }); // a retry after success: nothing

    expect(lark.calls).toHaveLength(2);
    expect(lark.calls[0]!.args).toEqual([
      'im',
      '+messages-send',
      '--chat-id',
      CHAT,
      '--markdown',
      '-',
      '--idempotency-key',
      first!.idempotencyKey,
    ]);
    expect(lark.calls[0]!.input).toContain('**GH #42** Add a contact link');
    expect(lark.calls[0]!.input).toContain('What colour?');
    expect(lark.calls[1]!.args).toEqual([
      'im',
      '+messages-reply',
      '--message-id',
      'om_1',
      '--reply-in-thread',
      '--markdown',
      '-',
      '--idempotency-key',
      second!.idempotencyKey,
    ]);
    const [t] = await database.db.select().from(channelThreads);
    expect(t).toMatchObject({ workItemId: w, chatId: CHAT, rootMessageId: 'om_1' });
    const after = await database.db
      .select()
      .from(channelMessages)
      .where(eq(channelMessages.channel, 'feishu'))
      .orderBy(channelMessages.createdAt);
    expect(after.map((m) => [m.status, m.messageId, m.rootMessageId])).toEqual([
      ['sent', 'om_1', 'om_1'],
      ['sent', 'om_2', 'om_1'],
    ]);
  });

  it('marks a message failed and lets the job retry', async () => {
    const w = await item();
    const { ctx, lark } = context();
    await postMessage(ctx, sent(`${w}:comment:clarify:1`), 'Q');
    const [m] = await database.db.select().from(channelMessages).where(eq(channelMessages.channel, 'feishu'));
    lark.fail = new LarkError('lark-cli im +messages-send: bot is not in the chat', 230002);
    await expect(channelJob(ctx, { workItemId: w, key: m!.idempotencyKey! })).rejects.toThrow(
      /not in the chat/,
    );
    const feishu = () => database.db.select().from(channelMessages).where(eq(channelMessages.id, m!.id));
    expect((await feishu())[0]).toMatchObject({ status: 'failed' });
    lark.fail = null;
    await channelJob(ctx, { workItemId: w, key: m!.idempotencyKey! });
    expect((await feishu())[0]).toMatchObject({ status: 'sent' });
  });
});

describe('what comes from Feishu (docs/decisions/0054)', () => {
  it('takes an allowed person’s reply in an item’s thread as a comment, mirrored onto the issue', async () => {
    const w = await item('needs_info');
    await thread(w);
    const { ctx, engine, sent } = context();
    const e = event({ root_id: 'om_root', content: 'Blue, like the logo.' });
    expect(await handleFeishuEvent(ctx, e)).toBe('comment');
    expect(await handleFeishuEvent(ctx, e)).toBe('duplicate');

    expect(engine.workItem).toHaveBeenCalledTimes(1);
    expect(engine.workItem).toHaveBeenCalledWith(w, { type: 'comment.added', authorIsBot: false });
    const [relay] = await database.db.select().from(outbox);
    const op = (relay!.payload as { op: { op: string; issue: string; body: string } }).op;
    expect(op).toMatchObject({ op: 'comment.upsert', issue: '42' });
    expect(parseMarker(op.body)).toEqual({
      kind: 'relay',
      attrs: { channel: 'feishu', message: e.message_id },
    });
    expect(op.body).toContain('**Alice** on Feishu:\n\nBlue, like the logo.');
    // A reply to a question may decide something for later work too (0048).
    expect(sent.map((s) => s.queue)).toEqual(['learn']);
    const [m] = await database.db.select().from(channelMessages);
    expect(m).toMatchObject({ direction: 'in', status: 'handled', workItemId: w, authorName: 'Alice' });

    expect(
      await peopleComments(database.db, w, [
        { author: 'bob', authorIsBot: false, body: 'earlier', createdAt: '2000-01-01T00:00:00Z' },
        { author: 'factory', authorIsBot: true, body: 'mirror', createdAt: '2000-01-02T00:00:00Z' },
      ]),
    ).toEqual([
      { author: 'bob', body: 'earlier', createdAt: '2000-01-01T00:00:00Z' },
      { author: 'Alice (Feishu)', body: 'Blue, like the logo.', createdAt: m!.createdAt.toISOString() },
    ]);
  });

  it('runs `/factory` commands as the person, with write access', async () => {
    const w = await item('awaiting_approval');
    await thread(w);
    const { ctx, engine } = context();
    const e = event({
      root_id: 'om_root',
      content: '@_user_1 /factory approve',
      mentions: [{ key: '@_user_1', name: 'bot' }],
    });
    expect(await handleFeishuEvent(ctx, e)).toBe('commands');
    expect(applyCommand).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({
        actor: 'Alice (Feishu)',
        sourceId: `feishu:${e.message_id}`,
        parsed: expect.objectContaining({ ok: true, command: 'approve' }),
        hasWriteAccess: true,
        reply: true,
      }),
    );
    expect(engine.workItem).not.toHaveBeenCalled();
  });

  it('ignores strangers, bots, other chats and threads it did not start, recording each', async () => {
    const w = await item();
    await thread(w);
    const { ctx, engine } = context();
    expect(await handleFeishuEvent(ctx, event({ chat_id: 'oc_other' }))).toBe('not_a_project_chat');
    expect(await handleFeishuEvent(ctx, event({ root_id: 'om_root', sender_id: 'ou_mallory' }))).toBe(
      'not_allowed',
    );
    expect(await handleFeishuEvent(ctx, event({ root_id: 'om_root', sender_type: 'app' }))).toBe(
      'not_a_person',
    );
    expect(await handleFeishuEvent(ctx, event({ root_id: 'om_elsewhere' }))).toBe('not_a_factory_thread');
    expect(await handleFeishuEvent(ctx, event({ content: 'chatting' }))).toBe('ignored');
    expect(engine.workItem).not.toHaveBeenCalled();
    expect(applyCommand).not.toHaveBeenCalled();
    expect(await database.db.select().from(outbox)).toEqual([]);
    const rows = await database.db.select().from(channelMessages);
    expect(rows.map((r) => r.status)).toEqual(['ignored', 'ignored', 'ignored', 'ignored']);
  });

  it('opens an issue for a top-level request the liaison reads as work, and binds its item to the thread (0060)', async () => {
    const { ctx, sent, lark } = context();
    const e = event({
      content: '@_user_1 Add a dark mode toggle\nIt should remember the choice.',
      mentions: [{ key: '@_user_1', name: 'Factory' }],
    });
    expect(plainText(e as never)).toBe('Add a dark mode toggle\nIt should remember the choice.');
    expect(await handleFeishuEvent(ctx, e)).toBe('asked');
    expect(await handleFeishuEvent(ctx, e)).toBe('duplicate');
    expect(sent.map((x) => x.data)).toEqual([
      expect.objectContaining({ projectId, workItemId: null, messageId: e.message_id, canRequest: true }),
    ]);
    liaisonSays({
      reply: 'Opening an issue for a dark mode toggle.',
      action: 'request',
      note: 'Add a dark mode toggle\nThe choice is remembered across visits.',
    });
    await answer(ctx, sent);
    await answer(ctx, sent);
    const rows = await database.db.select().from(outbox);
    expect(rows).toHaveLength(1);
    const op = (rows[0]!.payload as { op: { op: string; title: string; body: string; labels: string[] } }).op;
    expect(op).toMatchObject({ op: 'issue.create', title: 'Add a dark mode toggle', labels: ['factory'] });
    expect(op.body).toContain('The choice is remembered across visits.');
    expect(op.body).toContain('Requested on Feishu by Alice');
    expect(channelRequest(op.body)).toEqual({ channel: 'feishu', chat: CHAT, message: e.message_id });
    expect(channelRequest('<!-- factory:v1 kind=status -->')).toBeNull();
    // The answer is a reply in the message's thread.
    const job = sent.find((x) => x.queue === 'channel')!;
    await channelJob(ctx, job.data as never);
    expect(lark.calls.at(-1)!.args.slice(0, 4)).toEqual([
      'im',
      '+messages-reply',
      '--message-id',
      e.message_id,
    ]);
    expect(lark.calls.at(-1)!.input).toBe('Opening an issue for a dark mode toggle.');

    const w = await item('received');
    await requestPickedUp(
      ctx,
      { id: w, projectId, externalKey: 'GH #42', url: 'u' },
      channelRequest(op.body)!,
    );
    const [t] = await database.db.select().from(channelThreads);
    expect(t).toMatchObject({ workItemId: w, rootMessageId: e.message_id });
    const ledger = await database.db.select().from(channelMessages).orderBy(channelMessages.createdAt);
    expect(ledger.map((m) => [m.direction, m.workItemId, m.note])).toEqual([
      ['in', w, 'opened an issue'],
      ['out', null, null],
      ['out', w, null],
    ]);

    // Replies in the request's thread now reach the item.
    expect(
      await handleFeishuEvent(ctx, event({ root_id: e.message_id, content: 'Default to the system theme' })),
    ).toBe('comment');
  });

  it('answers a question about the project in its thread, and a reply there continues the exchange (0060)', async () => {
    const { ctx, sent } = context();
    const q = event({ content: '@_user_1 what is waiting on me?', mentions: [{ key: '@_user_1' }] });
    expect(await handleFeishuEvent(ctx, q)).toBe('asked');
    liaisonSays({ reply: 'Nothing waits on you right now.', action: 'none', note: null });
    await answer(ctx, sent);
    expect(await database.db.select().from(outbox)).toEqual([]);
    const prompt = vi.mocked(runRole).mock.calls.at(-1)![1].prompt;
    expect(prompt).toContain('Mode: project');
    expect(prompt).toContain('what is waiting on me?');
    expect(vi.mocked(runRole).mock.calls.at(-1)![1].item).toBeNull();

    const more = event({ root_id: q.message_id, content: 'and tomorrow?' });
    expect(await handleFeishuEvent(ctx, more)).toBe('asked');
    expect(sent.filter((x) => x.queue === 'interact').at(-1)!.data).toMatchObject({
      messageId: more.message_id,
    });
    liaisonSays({ reply: 'Same.', action: 'pause', note: null });
    await answer(ctx, sent);
    const followUp = vi.mocked(runRole).mock.calls.at(-1)![1].prompt;
    expect(followUp).toContain('Nothing waits on you right now.');
    const out = (await database.db.select().from(channelMessages)).filter((m) => m.direction === 'out');
    expect(out.map((m) => [m.rootMessageId, m.text])).toEqual([
      [q.message_id, 'Nothing waits on you right now.'],
      [q.message_id, 'Same.\n\n_To pause work, name the work item (for example #12)._'],
    ]);
  });

  it('takes a top-level message that names an item as a message to that item, not a new request (0059)', async () => {
    const w = await item('in_progress');
    const { ctx, sent } = context();
    const e = event({
      content: '@_user_1 how is GH #42 going?',
      mentions: [{ key: '@_user_1', name: 'Factory' }],
    });
    expect(await handleFeishuEvent(ctx, e)).toBe('comment');
    expect(await database.db.select().from(outbox).where(eq(outbox.op, 'issue.create'))).toEqual([]);
    const [m] = await database.db.select().from(channelMessages);
    expect(m).toMatchObject({ workItemId: w, status: 'handled' });
    expect(sent.map((s) => s.queue)).toEqual(['interact']);
    expect(sent[0]!.data).toMatchObject({ workItemId: w });
    // Naming nothing it knows, it is for the project.
    expect(
      await handleFeishuEvent(
        ctx,
        event({
          content: '@_user_1 add a sitemap like #7',
          mentions: [{ key: '@_user_1', name: 'Factory' }],
        }),
      ),
    ).toBe('asked');
  });

  it('takes a direct message to the bot, for the one project that lists the sender', async () => {
    const { ctx, sent } = context();
    const dm = event({ chat_id: 'oc_dm_alice', chat_type: 'p2p', content: 'Fix the footer year' });
    expect(await handleFeishuEvent(ctx, dm)).toBe('asked');
    liaisonSays({ reply: 'On it.', action: 'request', note: 'Fix the footer year' });
    await answer(ctx, sent);
    const op = ((await database.db.select().from(outbox))[0]!.payload as { op: { body: string } }).op;
    expect(channelRequest(op.body)).toEqual({
      channel: 'feishu',
      chat: 'oc_dm_alice',
      message: dm.message_id,
    });
    // A stranger's direct message matches no project.
    expect(
      await handleFeishuEvent(ctx, event({ chat_type: 'p2p', chat_id: 'oc_dm_x', sender_id: 'ou_x' })),
    ).toBe('not_a_project_chat');
  });

  it('with bot_open_id set, only a mention of the bot is for the factory', async () => {
    await database.db.update(projects).set({ config: config({ bot_open_id: 'ou_bot' }) });
    const { ctx } = context();
    const other = event({ content: '@_user_1 can you look?', mentions: [{ key: '@_user_1', id: 'ou_bob' }] });
    expect(await handleFeishuEvent(ctx, other)).toBe('ignored');
    const bot = event({ content: '@_user_1 add a sitemap', mentions: [{ key: '@_user_1', id: 'ou_bot' }] });
    expect(await handleFeishuEvent(ctx, bot)).toBe('asked');
  });

  it('answers but opens nothing when intake from Feishu is off', async () => {
    await database.db.update(projects).set({ config: config({ intake: false }) });
    const { ctx, sent } = context();
    const e = event({ content: '@_user_1 do it', mentions: [{ key: '@_user_1' }] });
    expect(await handleFeishuEvent(ctx, e)).toBe('asked');
    expect(sent[0]!.data).toMatchObject({ canRequest: false });
    liaisonSays({ reply: 'I would open an issue.', action: 'request', note: 'Do it' });
    await answer(ctx, sent);
    expect(await database.db.select().from(outbox)).toEqual([]);
    const reply = (await database.db.select().from(channelMessages)).find((m) => m.direction === 'out')!;
    expect(reply.text).toContain('Opening issues from Feishu is not available for this project');
  });
});

describe('the lark-cli wrapper', () => {
  /** A stand-in for the bot's lark-cli: prints what a real one prints for the commands the factory uses. */
  function bin(script: string) {
    const dir = mkdtempSync(join(tmpdir(), 'lark-'));
    const path = join(dir, 'lark-cli.mjs');
    writeFileSync(path, `#!/usr/bin/env node\n${script}`);
    chmodSync(path, 0o755);
    return path;
  }

  it('passes the text on standard input, runs as the bot, and returns data', async () => {
    const lark = new LarkCli(
      bin(
        `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.stringify({ok:true,data:{args:process.argv.slice(2),text:s}})));`,
      ),
    );
    const r = await lark.run<{ args: string[]; text: string }>(
      ['im', '+messages-send', '--markdown', '-'],
      'hi **there**',
    );
    expect(r).toEqual({
      args: ['im', '+messages-send', '--markdown', '-', '--as', 'bot', '--format', 'json'],
      text: 'hi **there**',
    });
  });

  it('rejects with the API error, without echoing the message text', async () => {
    const lark = new LarkCli(
      bin(
        `console.log(JSON.stringify({ok:false,error:{code:230002,message:'Bot/User can NOT be out of the chat.'}}));process.exit(1);`,
      ),
    );
    const err = (await lark
      .run(['im', '+messages-send', '--text', 'secret words'])
      .catch((e: unknown) => e)) as LarkError;
    expect(err).toBeInstanceOf(LarkError);
    expect(err.code).toBe(230002);
    expect(err.message).toBe('lark-cli im +messages-send: Bot/User can NOT be out of the chat.');
  });

  it('streams received messages in order and stops when aborted', async () => {
    const lark = new LarkCli(
      bin(`console.error('[event] ready event_key=im.message.receive_v1');
console.log(JSON.stringify({message_id:'om_1',chat_id:'oc_1',chat_type:'group',sender_id:'ou_1',sender_type:'user',content:'a'}));
console.log(JSON.stringify({message_id:'om_2',chat_id:'oc_1',chat_type:'group',sender_id:'ou_1',sender_type:'user',content:'b'}));
setInterval(()=>{},1000);`),
    );
    const got: string[] = [];
    const ac = new AbortController();
    let ready = false;
    const done = lark.consume(
      async (raw) => {
        await new Promise((r) =>
          setTimeout(r, (raw as { message_id: string }).message_id === 'om_1' ? 30 : 0),
        );
        got.push((raw as { message_id: string }).message_id);
        if (got.length === 2) ac.abort();
      },
      () => {
        ready = true;
      },
      ac.signal,
    );
    await done;
    expect(ready).toBe(true);
    expect(got).toEqual(['om_1', 'om_2']);
  });
});
