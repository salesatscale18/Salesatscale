/**
 * The lean chat agent's switch (plan "Lean chat agent"): which chat turns run on the V2 prompt and tool results
 * (lib/agent/v2/*). Calls never do: a call turn (a voice session's own turn) and every voice prompt keep today's text
 * exactly.
 *
 * - AGENT_PROMPT_V2_CHAT: a constant, ON since the owner's "go" (4 Dec 2026, after the test chats): every chat turn
 *   (buyer chats, test-lab chats, the written reply after a call) runs V2. The old prompt stays in place as the
 *   rollback path: set the constant back to false (a code change) and every chat runs today's old prompt again.
 *   The test lab's "Prompt" selector is gone (4 Dec 2026): a chat no longer picks its prompt.
 * - PROMPT_V2_EVENT / hasPromptV2Marker: the `testlab.prompt_v2` lead event a super admin's lean test call still
 *   writes (lib/voice/service.ts markVoicePromptV2) and the voice engine reads (lib/voice-guarded/lean.ts). Voice
 *   owns that use; chat no longer writes or reads the marker. Old chat markers in the database are harmless.
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db/types";
import { leadEvents } from "@/db/schema";

/** ON (owner "go", 4 Dec 2026): every chat turn runs V2. false is the rollback path: every chat on the old prompt. */
export const AGENT_PROMPT_V2_CHAT = true as boolean;

/** The lead event that marks a voice test call as lean (written and read by Voice; see the header). */
export const PROMPT_V2_EVENT = "testlab.prompt_v2";

/** Whether a marker names this conversation (read by the voice engine, lib/voice-guarded/lean.ts). */
export async function hasPromptV2Marker(db: Db, accountId: string, conv: { id: string; leadId: string }): Promise<boolean> {
  const rows = await db.select({ data: leadEvents.data }).from(leadEvents)
    .where(and(eq(leadEvents.accountId, accountId), eq(leadEvents.leadId, conv.leadId), eq(leadEvents.type, PROMPT_V2_EVENT)));
  return rows.some((r) => r.data?.conversationId === conv.id);
}

/** Whether this chat turn runs on V2: every chat turn while AGENT_PROMPT_V2_CHAT is on; never a call turn. */
export function chatRunsPromptV2(callTurn: boolean): boolean {
  return !callTurn && AGENT_PROMPT_V2_CHAT;
}
