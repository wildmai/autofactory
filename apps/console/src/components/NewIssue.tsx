// Docs/decisions/0058: open an issue from the console. The factory creates it on the project's tracker (GitHub or
// Linear, whichever the project uses) with the trigger label, and picks it up as soon as the tracker has it, so a
// person never has to leave the console to start work.
import { type FormEvent, useRef, useState } from 'react';
import { issueTarget, openIssue, queryClient } from '../api';
import { uuid } from './Conversation';
import { useProject } from './Layout';
import { act } from './Toast';

const TRACKER = { github: 'GitHub', linear: 'Linear' } as const;

export function NewIssue() {
  const { project } = useProject();
  const target = issueTarget(project);
  const dialog = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  // One id per draft: submitting twice, or retrying after a network error, opens one issue.
  const [requestId, setRequestId] = useState(uuid);
  const [busy, setBusy] = useState(false);
  const label = (project?.config.triggers?.label as string | undefined) ?? 'factory';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!project || !target || !title.trim() || busy) return;
    setBusy(true);
    const ok = await act(
      `Opening it on ${TRACKER[target.provider]}; it appears on the board in a moment`,
      () => openIssue(project.id, { title, body, requestId }),
    );
    setBusy(false);
    if (!ok) return;
    setTitle('');
    setBody('');
    setRequestId(uuid());
    dialog.current?.close();
    await queryClient.invalidateQueries({ queryKey: ['work-items', project.id] });
  };

  return (
    <>
      <button
        type="button"
        className="btn primary"
        disabled={!target}
        title={target ? undefined : 'Connect GitHub or Linear in Settings first'}
        onClick={() => dialog.current?.showModal()}
      >
        New issue
      </button>
      <dialog ref={dialog} className="dialog" aria-labelledby="new-issue-h">
        <form onSubmit={submit}>
          <div className="stack" style={{ gap: 6 }}>
            <h2 id="new-issue-h">New issue</h2>
            {target && (
              <p className="s13 muted">
                Opens an issue in {target.name} on {TRACKER[target.provider]} with the <code>{label}</code>{' '}
                label, as the factory. It starts work right away; if it needs more detail, it asks on the run
                page, on the issue and in Feishu.
              </p>
            )}
          </div>
          <label className="field">
            Title
            <input
              className="input"
              data-testid="new-issue-title"
              required
              maxLength={256}
              value={title}
              placeholder="Add a dark mode toggle"
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <label className="field">
            Description
            <textarea
              className="textarea prose"
              data-testid="new-issue-body"
              value={body}
              placeholder="What should change, and how will you know it works?"
              onChange={(e) => setBody(e.target.value)}
            />
          </label>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="btn" onClick={() => dialog.current?.close()}>
              Cancel
            </button>
            <button type="submit" className="btn primary" disabled={busy || !title.trim()}>
              {target ? `Open on ${TRACKER[target.provider]}` : 'Open issue'}
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
}
