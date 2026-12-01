import { Markdown } from './Markdown';

/** Long reports keep a short preview; the complete original is always available. */
export function ExpandableText({ text, title = 'Read full details' }: { text: string; title?: string }) {
  if (text.length <= 240) return <Markdown>{text}</Markdown>;
  return (
    <div className="expandable-text">
      <p className="text-preview">{text.slice(0, 240)}…</p>
      <details>
        <summary>{title}</summary>
        <Markdown>{text}</Markdown>
      </details>
    </div>
  );
}
