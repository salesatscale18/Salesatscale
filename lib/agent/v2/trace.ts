/**
 * V2 chat (lib/agent/v2/switch.ts): what the model of a V2 turn actually read, for the test lab's trace. The stored
 * tool calls keep today's results (the trace, offers and the figure check read them), and the model reads a V2 view
 * of each (lib/agent/v2/turn.ts liveResult) plus a V2 per-turn context: neither is in the tool_calls rows. So a V2
 * test-lab turn stores both as one hidden lead event per agent reply (no schema change; never on the timeline:
 * lib/leads/event-icons.ts HIDDEN_LEAD_EVENTS), and the test lab shows them next to the stored results.
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db/types";
import { leadEvents } from "@/db/schema";
import { V2_VIEW_EVENT } from "@/lib/leads/event-icons";

export { V2_VIEW_EVENT };

/** One V2 turn as the model read it: the per-turn context, and each tool result by its call's sequence. */
export type V2TurnView = { context: string; results: { sequence: number; name: string; view: unknown }[] };

const parsed = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
};

/** Stores what the model of this V2 turn read, for the agent reply `messageId`. */
export async function storeV2View(
  db: Db, a: { accountId: string; leadId: string; conversationId: string; messageId: string },
  // content null: the app's own step (a figure check that cut a sentence, a hand-off): the model read nothing for it.
  view: { context: string; results: { name: string; content: string | null }[] },
): Promise<void> {
  const data = {
    conversationId: a.conversationId, messageId: a.messageId, context: view.context,
    results: view.results.map((r, i) => ({ sequence: i + 1, name: r.name, view: r.content === null ? null : parsed(r.content) })),
  };
  await db.insert(leadEvents).values({ accountId: a.accountId, leadId: a.leadId, type: V2_VIEW_EVENT, actor: "agent", data });
}

/** The stored V2 views of a conversation, by agent message id. */
export async function v2ViewsOf(db: Db, accountId: string, conv: { id: string; leadId: string }): Promise<Map<string, V2TurnView>> {
  const rows = await db.select({ data: leadEvents.data }).from(leadEvents)
    .where(and(eq(leadEvents.accountId, accountId), eq(leadEvents.leadId, conv.leadId), eq(leadEvents.type, V2_VIEW_EVENT)));
  const out = new Map<string, V2TurnView>();
  for (const { data } of rows) {
    const d = data as { conversationId?: unknown; messageId?: unknown; context?: unknown; results?: unknown } | null;
    if (!d || d.conversationId !== conv.id || typeof d.messageId !== "string") continue;
    out.set(d.messageId, { context: typeof d.context === "string" ? d.context : "", results: Array.isArray(d.results) ? (d.results as V2TurnView["results"]) : [] });
  }
  return out;
}
