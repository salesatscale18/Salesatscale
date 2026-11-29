/**
 * Call wiring v2 (test calls; CALL_WIRING_V2_FOR_BUYER_CALLS, lib/voice/settings.ts), B2 (owner-approved, 28 Nov 2026):
 * the whole conversation and its facts at call start. Classic's recap ("Conversation so far (latest last)": the last
 * 10 or 20 lines, 400 characters each, text only) is replaced in the guarded profile's own output by:
 * - "## Facts of this conversation": the chat agent's own facts (lib/agent/conversation-facts.ts conversationFacts +
 *   renderConversationFacts): the latest quotes with their lines, totals and valid-until, the offers made and how each
 *   stands, the order form's state;
 * - "## Conversation so far": the whole conversation, up to its last CALL_HISTORY_MESSAGES messages, unclipped, as the
 *   chat agent's history renders it (lib/agent/history.ts historySources + renderHistoryText: every message, and every
 *   tool call with its input and the result the model got, as lines), with the messages before the buyer's first
 *   (the opener) kept. The stale "## Stage now" never appears (renderHistoryText drops update_deal_state's stage; any
 *   other is cut here), internal ids (uuids) are stripped, links are masked (the order form's link message, a link in
 *   a tool result) and card numbers are masked.
 * The same on a reconnect or wake: the conversation from the database (every finished line of the call is stored as
 * it happens), plus this call's lines the database does not have yet. Reads only; nothing in lib/agent or
 * lib/voice-classic is edited.
 */
import type { Db } from "@/db/types";
import { historySources, renderHistoryText } from "@/lib/agent/history";
import { conversationFacts, renderConversationFacts } from "@/lib/agent/conversation-facts";
import { maskCardNumbers } from "@/lib/agent/safety";
import type { TranscriptLine } from "@/lib/voice-classic/instructions";
import { plainDealStateResult } from "./plain-notes";

/** At most this many of the latest messages at call start (owner, 28 Nov 2026). */
export const CALL_HISTORY_MESSAGES = 80;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const URL = /\bhttps?:\/\/[^\s"'<>)\]]+/gi;
/** A relative order-form path ("/f/<token>"). */
const FORM_PATH = /(^|[\s"'(])\/f\/[A-Za-z0-9_-]+/g;
/** A JSON field whose whole value is a uuid, with the comma before or after it. */
const ID_FIELD = /(,?)"[A-Za-z_]+":"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"(,?)/gi;
/** A JSON "stage" field holding a stage block (never shown: the stage now is in "Stage now"). */
const STAGE_FIELD = /,?"stage":"(?:[^"\\]|\\.)*"/g;

/** Masks and strips (pure): links, internal ids, card numbers, stale stage blocks. */
export function cleanHistoryText(text: string): string {
  return maskCardNumbers(text).text
    .replace(STAGE_FIELD, (m) => (m.includes("## Stage now") || m.includes("Stage now:") ? "" : m))
    // A JSON field whose value is an internal id ("quote_id", "quote_message_id"): out whole.
    .replace(ID_FIELD, (_m, lead: string, trail: string) => (lead && trail ? "," : ""))
    .replace(URL, "(link in the chat)")
    .replace(FORM_PATH, (_m, pre: string) => `${pre}(link in the chat)`)
    .replace(UUID, "(id)");
}

const LABEL: Record<TranscriptLine["role"], string> = { buyer: "Buyer", agent: "Agent", human: "A person from the team" };

/** The header of the conversation block. */
export const HISTORY_HEAD = "## Conversation so far (oldest first; \"Agent\" lines are yours; \"(On the voice call)\" marks a line said on a call; \"Tool call\" lines are the tools you called and what they returned)";

/**
 * The conversation as text for a call's start (reads): the latest CALL_HISTORY_MESSAGES messages with their tool
 * calls, the opener included; `pending`: this call's lines the database may not have yet (a reconnect), added at the
 * end when their text is not there. "" for an empty conversation.
 */
export async function callHistoryText(db: Db, accountId: string, conversationId: string, pending: readonly TranscriptLine[] = []): Promise<string> {
  const { recent, calls } = await historySources(db, accountId, conversationId, { limit: CALL_HISTORY_MESSAGES, withCalls: true });
  // The objection saves in plain words, no counts (the MVP renderer is used as it is, on a cleaned copy of the calls).
  const body = renderHistoryText(recent, calls.map(plainCall));
  // renderHistoryText starts at the buyer's first message: the messages before it (the opener) as their lines.
  const first = recent.findIndex(({ m }) => m.actor === "buyer");
  const before = (first < 0 ? recent : recent.slice(0, first))
    .filter(({ m }) => m.actor === "agent" || m.actor === "human")
    .map(({ m, u }) => (m.actor === "human" ? `Agent: [${u?.firstName ?? "A person"} from the team]: ${m.body}` : `Agent: ${m.body}`));
  const lines = [...before, ...(first < 0 ? [] : [body])].filter(Boolean);
  const joined = lines.join("\n");
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  const known = norm(joined);
  const extra = pending.filter((l) => norm(l.text) && !known.includes(norm(l.text))).map((l) => `${LABEL[l.role]} (this call): ${l.text}`);
  const all = [joined, ...extra].filter(Boolean).join("\n");
  return all ? cleanHistoryText(all) : "";
}

/**
 * A stored call as a call's history shows it (pure; a copy, the row is never changed): update_deal_state's objection
 * with no counts (owner's rule: never numbers, attempts or steps): the input's `step` and `attempt` out, the result's
 * `steps_used` and `attempts` out of objection_recorded, and its objection_note in plain words (plainDealStateResult).
 */
export function plainCall<C extends { name: string; input: Record<string, unknown>; result: Record<string, unknown> }>(c: C): C {
  if (c.name !== "update_deal_state") return c;
  const input = c.input ?? {};
  const obj = input.objection;
  const inputOut = obj && typeof obj === "object"
    ? { ...input, objection: Object.fromEntries(Object.entries(obj as Record<string, unknown>).filter(([k]) => k !== "step" && k !== "attempt")) }
    : input;
  let result = plainDealStateResult(c.result ?? {});
  const rec = result.objection_recorded;
  if (rec && typeof rec === "object") {
    result = { ...result, objection_recorded: Object.fromEntries(Object.entries(rec as Record<string, unknown>).filter(([k]) => k !== "steps_used" && k !== "attempts")) };
  }
  return { ...c, input: inputOut, result };
}

/** The facts block (reads): "" when there is nothing (no quote, offer or order form). */
export async function callFactsText(db: Db, accountId: string, conversationId: string): Promise<string> {
  return cleanHistoryText(renderConversationFacts(await conversationFacts(db, accountId, conversationId)));
}

/** Classic's recap block (its heading and its "- " lines), as buildVoiceInstructions writes it. */
const CLASSIC_RECAP = /\nConversation so far \(latest last\):\n(?:- [^\n]*(?:\n|$))*/;

/**
 * The instructions with Classic's recap out and the facts and the whole conversation in, right before "## This call"
 * (pure). Nothing to add: only the recap out.
 */
export function withWholeConversation(instructions: string, o: { facts: string; history: string }): string {
  let out = instructions.replace(CLASSIC_RECAP, "\n");
  const blocks = [o.facts, o.history ? `${HISTORY_HEAD}\n${o.history}` : ""].filter(Boolean).join("\n");
  if (!blocks) return out;
  const at = out.lastIndexOf("\n## This call\n");
  out = at < 0 ? `${out}\n${blocks}` : `${out.slice(0, at)}\n${blocks}${out.slice(at)}`;
  return out;
}
