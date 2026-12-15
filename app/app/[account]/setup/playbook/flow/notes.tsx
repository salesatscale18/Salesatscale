import { Icon } from "@/components/sas/icon";
import type { FlowNote } from "@/lib/agent/flow-view";

/**
 * The flow's notes, one per line, each with its own icon (UX review of WP4): a question that will not be asked is an
 * amber warning (the flow check's warning alert style); every other note ("asked at the quote", "Prices open…") is a
 * quiet info line. `className`: where the lines sit (the list row, the step editor's head, "What to find out").
 */
export function FlowNotes({ notes, className, testId, attrs = {} }: {
  notes: readonly Pick<FlowNote, "text" | "tone">[]; className?: string; testId?: string; attrs?: Record<string, string>;
}) {
  if (!notes.length) return null;
  return (
    <span className={`pb-notes${className ? ` ${className}` : ""}`} data-testid={testId} {...attrs}>
      {notes.map((n, i) => n.tone === "warn" ? (
        <span key={i} className="sas-alert sas-alert--warning sas-small pb-note pb-note--warn" data-note="warn">
          <Icon name="alert-triangle" /><span>{n.text}</span>
        </span>
      ) : (
        <span key={i} className="sas-small pb-note pb-note--info" data-note="info">
          <Icon name="info" /><span>{n.text}</span>
        </span>
      ))}
    </span>
  );
}
