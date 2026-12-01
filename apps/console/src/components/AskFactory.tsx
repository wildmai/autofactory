// Docs/decisions/0060: Ask the factory, on the Monitor. A question about the project ("what is waiting on me?") or a
// request for new work, answered by the factory's liaison from what it knows about every work item. A request becomes
// an issue on the project's tracker, and its exchange moves to that work item's conversation.
import { type FormEvent, useState } from 'react';
import { ask, clock, useProjectConversation } from '../api';
import { uuid } from './Conversation';
import { ExpandableText } from './ExpandableText';
import { useProject } from './Layout';
import { act } from './Toast';
import { channelName } from './ui';

export function AskFactory() {
  const { project } = useProject();
  const q = useProjectConversation(project?.id);
  const [text, setText] = useState('');
  const [messageId, setMessageId] = useState(uuid);
  const [busy, setBusy] = useState(false);
  if (!project) return null;
  const entries = (q.data ?? []).slice(-6);
  const last = entries.at(-1);
  const waiting = last?.from === 'person';

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!text.trim() || busy) return;
    setBusy(true);
    const ok = await act('Sent; the factory answers here', () => ask(project.id, text, messageId));
    setBusy(false);
    if (ok) {
      setText('');
      setMessageId(uuid());
    }
  };

  return (
    <section aria-labelledby="ask-h" className="card" style={{ gap: 10 }} data-testid="ask-panel">
      <h2 id="ask-h">Ask the factory</h2>
      {entries.length === 0 && (
        <p className="s13 muted">
          Ask what it is working on or what waits on you, or describe new work and it opens the issue.
        </p>
      )}
      <ol className="conversation">
        {entries.map((e) => (
          <li key={e.id} className={`msg ${e.from}`} data-testid={`ask-${e.from}`}>
            <div className="spread" style={{ alignItems: 'center' }}>
              <span className="s13">
                <span className="strong">{e.from === 'factory' ? 'Factory' : e.author}</span>
                {e.from === 'person' && e.channel !== 'console' && (
                  <span className="muted"> on {channelName(e.channel)}</span>
                )}
              </span>
              <span className="small muted">{clock(e.at)}</span>
            </div>
            <ExpandableText text={e.text} />
          </li>
        ))}
      </ol>
      {waiting && <p className="small muted">The factory is reading it…</p>}
      <form className="stack" style={{ gap: 8 }} onSubmit={send}>
        <textarea
          className="textarea prose"
          aria-label="Message to the factory"
          data-testid="ask-text"
          rows={2}
          value={text}
          placeholder="What is waiting on me?"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void send();
          }}
        />
        <div className="spread" style={{ alignItems: 'center' }}>
          <span className="small muted">Ctrl+Enter sends.</span>
          <button type="submit" className="btn primary" disabled={busy || !text.trim()}>
            Ask
          </button>
        </div>
      </form>
    </section>
  );
}
