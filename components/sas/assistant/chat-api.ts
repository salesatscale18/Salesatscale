/**
 * The setup assistant's typed chat API for client code (the panel, and the Voice session's microphone and voice
 * mode): see lib/assistant/README.md. `send` streams one turn's events from the route handler.
 */
import {
  assistantStateAction, confirmChangeAction, confirmChangesAction, discardChangeAction, openAssistantAction, proposePublishAction,
} from "@/app/app/[account]/assistant-actions";
import type { AssistantChatApi, SendOptions, TurnDone, TurnEvent } from "@/lib/assistant/types";
import { spokenText, turnLanguage } from "@/lib/assistant/spoken";

/** Reads newline-delimited JSON events from a response body. */
export async function readTurnEvents(body: ReadableStream<Uint8Array>, onEvent: (e: TurnEvent) => void): Promise<void> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buf += dec.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const raw = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (raw) {
        try { onEvent(JSON.parse(raw) as TurnEvent); } catch { /* skip a broken line */ }
      }
    }
    if (done) break;
  }
}

/**
 * The chat API of one account. A cancelled `send` (its signal aborted) resolves with `done` and `cancelled: true`,
 * holding the text that had arrived; the server stops the turn when the request closes.
 */
export function assistantChatApi(slug: string, conversationIdOf: () => string | null = () => null): AssistantChatApi {
  const conv = (id?: string) => id ?? conversationIdOf() ?? "";
  return {
    open: (scope, opts) => openAssistantAction(slug, scope, !!opts?.fresh),
    state: (conversationId) => assistantStateAction(slug, conversationId),
    confirm: (changeId) => confirmChangeAction(slug, conv(), changeId),
    confirmAll: (changeIds) => confirmChangesAction(slug, conv(), changeIds),
    discard: (changeId) => discardChangeAction(slug, conv(), changeId),
    proposePublish: (changeId) => proposePublishAction(slug, conv(), changeId),
    async send(conversationId: string, text: string, opts: SendOptions = {}): Promise<TurnDone> {
      let reply = "";
      const changeIds: string[] = [];
      let final: TurnDone | null = null;
      const language = turnLanguage(opts.language, text);
      try {
        const res = await fetch(`/app/${encodeURIComponent(slug)}/assistant/turn`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ conversationId, text, language: opts.language, page: opts.page }), signal: opts.signal,
        });
        if (!res.body) return { type: "error", error: `HTTP ${res.status}` };
        await readTurnEvents(res.body, (e) => {
          if (e.type === "text_delta") reply += e.text;
          if (e.type === "change") changeIds.push(e.card.id);
          if (e.type === "done" || e.type === "error") final = e;
          opts.onEvent?.(e);
        });
      } catch (e) {
        if (!opts.signal?.aborted) return { type: "error", error: e instanceof Error ? e.message : "Network error" };
      }
      if (final) return final;
      const cancelled: TurnDone = { type: "done", reply, spoken: spokenText(reply), language, changeIds, cancelled: true };
      opts.onEvent?.(cancelled);
      return cancelled;
    },
  };
}
