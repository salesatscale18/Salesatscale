/**
 * The lean chat agent's switch (owner "go", 29 Nov 2026; plan "Lean chat agent"): which chat turns run on the V2
 * prompt and tool results (lib/agent/v2/*). Calls never do: a call turn (a voice session's own turn) and every voice
 * prompt keep today's text exactly.
 *
 * - AGENT_PROMPT_V2_CHAT: a constant, OFF. While it is off no buyer chat can run V2: only a test-lab chat a super
 *   admin started on V2 does. Turning it on is a code change, after the owner approved the wording and the measurement.
 * - The test-lab marker: a `testlab.prompt_v2` lead event on the test chat's own test lead, written when a super
 *   admin starts the chat with "V2" (no schema change). The turn runs V2 only when the conversation is a test-lab
 *   chat (`isTest`, channel "testlab") of a test lead and that marker names it, so a buyer conversation never does.
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db/types";
import { conversations, leadEvents, leads } from "@/db/schema";

/** OFF: buyer chats keep today's prompt. Only a V2-marked test-lab chat runs V2. */
export const AGENT_PROMPT_V2_CHAT = false as boolean;

/** The lead event that marks a test-lab chat as V2. */
export const PROMPT_V2_EVENT = "testlab.prompt_v2";

type Conv = { id: string; accountId: string; leadId: string; isTest: boolean; channel: string };

/** A test-lab chat (never a buyer's): the only kind a marker can turn to V2. */
const isLabChat = (c: Pick<Conv, "isTest" | "channel">, lead: { isTest: boolean }) => c.isTest && c.channel === "testlab" && lead.isTest;

/**
 * Marks a test-lab chat as V2. Only a super admin, and only on a test-lab chat of a test lead; returns whether it was
 * marked. Called right after the chat is created (lib/chat/start.ts startTestLabChat).
 */
export async function markPromptV2(db: Db, accountId: string, conversationId: string, user: { id: string; role: string }): Promise<boolean> {
  if (user.role !== "super_admin") return false;
  const [row] = await db.select({ conv: conversations, lead: leads }).from(conversations)
    .innerJoin(leads, eq(leads.id, conversations.leadId))
    .where(and(eq(conversations.id, conversationId), eq(conversations.accountId, accountId), eq(leads.accountId, accountId)));
  if (!row || !isLabChat(row.conv, row.lead)) return false;
  await db.insert(leadEvents).values({ accountId, leadId: row.lead.id, type: PROMPT_V2_EVENT, actor: "human", actorUserId: user.id, data: { conversationId } });
  return true;
}

/** Whether a marker names this conversation (the test lab's "V2" tag reads it too). */
export async function hasPromptV2Marker(db: Db, accountId: string, conv: Pick<Conv, "id" | "leadId">): Promise<boolean> {
  const rows = await db.select({ data: leadEvents.data }).from(leadEvents)
    .where(and(eq(leadEvents.accountId, accountId), eq(leadEvents.leadId, conv.leadId), eq(leadEvents.type, PROMPT_V2_EVENT)));
  return rows.some((r) => r.data?.conversationId === conv.id);
}

/**
 * Whether this chat turn runs on V2. Never a call turn. A buyer chat only once AGENT_PROMPT_V2_CHAT is on (it is
 * off); a test-lab chat of a test lead when it is on or when its marker names it.
 */
export async function chatRunsPromptV2(db: Db, accountId: string, conv: Conv, lead: { isTest: boolean }, callTurn: boolean): Promise<boolean> {
  if (callTurn) return false;
  if (!isLabChat(conv, lead)) return AGENT_PROMPT_V2_CHAT;
  return AGENT_PROMPT_V2_CHAT || hasPromptV2Marker(db, accountId, conv);
}
