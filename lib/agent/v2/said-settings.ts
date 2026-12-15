/**
 * Chat's sentences for the "said" sales settings (design "Write your own", 15 Dec 2026; wording approved by the owner,
 * 15 Dec): a said setting only changes a sentence the agent reads. Each ready option has chat's own sentence here; an
 * own text is wrapped in the shared frame (lib/sales-core/said.ts ownTextFrame); the platform's fixed part of the same
 * rule follows unchanged for every option. Calls keep their own sentences (Voice's files) and read none of this.
 * Pure.
 */
import { ownTextFrame, salesSettingDef, settingTextOf } from "@/lib/sales-core";
import { salesSettingsWithTextsOf, settingTextsOf } from "../sales-settings";

/** "Questions in one message" (questions_per_message), chat: the packing part of each ready option. */
export const CHAT_QUESTIONS_PACKING = {
  /** The default (owner: "one at a time as default for chat and calls"). */
  one: "One question in a message, at the end; anything else that is open waits for a later message. A short fact or an answer can come before the question, as long as the message stays short enough for a natural sales chat.",
  /** The line chat read from 13 to 15 Dec 2026 (its first two sentences), byte for byte. */
  one_or_two: "In most cases one or two questions in a message is right; two only when they belong together (the same topic, such as two facts the quote needs). A short fact or an answer can come with the question, as long as the message stays short enough for a natural sales chat.",
} as const;

/** The fixed part of the Questions line, the same bytes after every option (the platform's rule; it wins over an own text). */
export const CHAT_QUESTIONS_TAIL = "Ask only what changes what you recommend or quote. What \"Stage now\" or a result lists as open is the whole picture, not an order to ask it all at once: you choose what to ask now. Until the order form is sent, end with a question or a clear next step.";

/**
 * The Principles line "- Questions." of chat's stable prompt (lib/agent/v2/prompt.ts chatStablePromptV2), by the
 * version's questions_per_message: the option's packing part (an own text: in its frame), then CHAT_QUESTIONS_TAIL.
 */
export function chatQuestionsLine(p: object): string {
  const value = salesSettingsWithTextsOf(p).questions_per_message;
  const own = value === "custom" ? settingTextOf((p as { settings?: unknown }).settings, settingTextsOf(p), "questions_per_message") : null;
  const packing = own !== null ? ownTextFrame(salesSettingDef("questions_per_message")!, own) : CHAT_QUESTIONS_PACKING[value === "one_or_two" ? "one_or_two" : "one"];
  return `- Questions. ${packing} ${CHAT_QUESTIONS_TAIL}`;
}
