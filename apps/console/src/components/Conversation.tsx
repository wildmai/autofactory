// Docs/decisions/0058: a work item's conversation on its run page. What the factory asked or reported and what people
// answered, on every channel (the issue, Feishu, this console), with a reply box: an answer to needs_info, or
// `/factory` commands, as the operator. The reply is mirrored onto the issue, like a Feishu reply.
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { type ConversationEntry, type WorkItem, clock, reply, useConversation } from '../api';
import { act } from './Toast';
import { channelName, label } from './ui';

/** An id for one submission, so a retry is handled once; also outside a secure context (no crypto.randomUUID). */
export function uuid(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const ASKING: Record<string, string> = {
  needs_info:
    'The factory needs more detail before it can start. Answer its questions here, on the issue, or in Feishu.',
  awaiting_human:
    'The factory is not sure what kind of work this is. Reply with /factory type <kind>, or pick one on the Monitor.',
  escalated:
    'The factory needs a decision. Reply with what to do, or with /factory retry or /factory replan <note>.',
};

function Deliveries({ e }: { e: Extract<ConversationEntry, { from: 'factory' }> }) {
  return (
    <span className="row" style={{ gap: 6 }}>
      {e.deliveries.map((d) => (
        <span
          key={d.channel}
          className={`chip small ${d.status === 'failed' ? 'tone-fail' : d.status === 'sent' ? '' : 'tone-idle'}`}
          title={d.note ?? undefined}
        >
          {channelName(d.channel)}
          {d.status === 'sent' ? '' : ` · ${label(d.status)}`}
        </span>
      ))}
    </span>
  );
}

export function Conversation({ item, open }: { item: WorkItem; open: boolean }) {
  const q = useConversation(item.id);
  const [text, setText] = useState('');
  const [messageId, setMessageId] = useState(uuid);
  const [busy, setBusy] = useState(false);
  const entries = q.data ?? [];
  const asking = ASKING[item.state];

  // The list scrolls on its own (the run page's Conversation tab fits one screen); keep the newest message in view.
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    if (entries.length && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [entries.length]);

  if (!entries.length && !open) return <p className="muted">No messages for this work item.</p>;

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!text.trim() || busy) return;
    setBusy(true);
    const ok = await act(
      item.state === 'needs_info' ? 'Answer sent; the factory triages again' : 'Reply sent',
      () => reply(item.id, text, messageId),
    );
    setBusy(false);
    if (ok) {
      setText('');
      setMessageId(uuid());
    }
  };

  return (
    <section
      id="conversation"
      aria-labelledby="conv-h"
      className={`card${asking ? ' attention' : ''}`}
      style={{ gap: 12 }}
    >
      <div className="spread">
        <h2 id="conv-h">Conversation</h2>
        <span className="small muted">
          Everything here is on {item.externalKey} too, so the issue keeps the whole conversation.
        </span>
      </div>
      {asking && (
        <p className="s13" data-testid="asking">
          <span className="tag tone-warn">{label(item.state)}</span> {asking}
        </p>
      )}
      <details className="s13">
        <summary className="ink-2">Issue description</summary>
        <p className="msg-body" style={{ marginTop: 8 }}>
          {item.body.replace(/^<!-- factory:v1 [^>]*-->\n?/, '').trim() || 'No description.'}
        </p>
      </details>
      {entries.length === 0 && <p className="s13 muted">No messages yet.</p>}
      <ol className="conversation" ref={list}>
        {entries.map((e) => (
          <li key={e.id} className={`msg ${e.from}`} data-testid={`msg-${e.from}`}>
            <div className="spread" style={{ alignItems: 'center' }}>
              <span className="s13">
                <span className="strong">{e.from === 'factory' ? 'Factory' : e.author}</span>
                <span className="muted">
                  {e.from === 'person'
                    ? ` on ${channelName(e.channel)}${e.note === 'opened an issue' ? ', asking for this work' : ''}`
                    : ''}
                </span>
              </span>
              <span className="row" style={{ gap: 8 }}>
                {e.from === 'factory' && <Deliveries e={e} />}
                <span className="small muted">{clock(e.at)}</span>
              </span>
            </div>
            <p className="msg-body">{e.text}</p>
          </li>
        ))}
      </ol>
      {open && (
        <form className="stack" style={{ gap: 8 }} onSubmit={send}>
          <label className="field">
            Reply
            <textarea
              className="textarea prose"
              data-testid="reply"
              value={text}
              placeholder={
                item.state === 'needs_info' ? 'Answer the questions above…' : 'Write to the factory…'
              }
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void send();
              }}
            />
          </label>
          <div className="spread" style={{ alignItems: 'center' }}>
            <span className="small muted">
              Posted to the issue as yours. Write as you would to a colleague: the factory answers here and
              does what you ask (change the plan, pause, stop, approve). Ctrl+Enter sends.
            </span>
            <button type="submit" className="btn primary" disabled={busy || !text.trim()}>
              {item.state === 'needs_info' ? 'Send answer' : 'Send'}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
