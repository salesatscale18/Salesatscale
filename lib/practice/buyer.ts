/**
 * The AI buyer's chat turn in the Simulation room (lib/practice). The person is the seller and writes first; the
 * buyer never opens. One model call per turn (role practice_buyer), no tools, the session's stable prompt cached (a
 * version 2 recipe's or a version 1 persona's, lib/practice/recipe-prompts.ts sessionBuyerPrompt).
 * Gates, as the test lab's sendTestMessageAction: the session open and of this account, a rate limit
 * (practice:<accountId>, 120 per hour), the account's spend cap and the platform budget. The model is only called
 * from a click by the person (the page's Send button).
 */
import type { Db } from "@/db/types";
import type { Block, LlmClient } from "@/lib/agent/llm";
import { plainChatText } from "@/lib/agent/core/plain-text";
import { modelFor } from "@/lib/ai/models";
import { AiBudgetError, budgetGuarded, spendCapped } from "@/lib/ai/usage";
import { rateLimit } from "@/lib/security/rate-limit";
import { buyerHistory } from "./prompts";
import { sessionBuyerPrompt } from "./recipe-prompts";
import { practiceLines, practiceSessionByConversation, storePracticeLine, type LineUsage } from "./service";
import { getConversation } from "@/lib/agent/service";
import { isPracticeChannel } from "./channel";

/** Turns per account per hour (each one model call). */
export const PRACTICE_TURNS_PER_HOUR = 120;
/** A buyer reply is one to three sentences: a small output cap. */
export const BUYER_MAX_TOKENS = 1000;
/** Most characters of one line the person writes. */
export const PRACTICE_TEXT_MAX = 4000;

export type PracticeTurnResult =
  | { status: "replied"; messageId: string; text: string }
  | { status: "not_found" | "not_open" | "empty" | "rate_limited" | "spend_cap" | "budget" | "error" };

export const rateKey = (accountId: string) => `practice:${accountId}`;

const textOf = (content: readonly Block[]) => plainChatText(content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("\n"));

/**
 * Stores the person's line (when `text` is given) and the buyer's reply. With no `text`, the buyer answers the
 * person's last line again (after a failed reply, which keeps the person's line). The person's line is kept when the
 * model fails; the failure is a system line ("could not reply").
 */
export async function runPracticeTurn(
  db: Db, llm: LlmClient,
  args: { accountId: string; conversationId: string; userId: string | null; text?: string; now?: Date },
): Promise<PracticeTurnResult> {
  const conv = await getConversation(db, args.accountId, args.conversationId);
  if (!conv || !isPracticeChannel(conv.channel)) return { status: "not_found" };
  const session = await practiceSessionByConversation(db, args.accountId, conv.id);
  if (!session) return { status: "not_found" };
  if (session.status !== "open") return { status: "not_open" };
  // A voice session's buyer is the voice model on a call (lib/practice/voice-profile.ts): no chat turns on it.
  if (session.mode === "voice") return { status: "not_open" };
  const text = (args.text ?? "").trim().slice(0, PRACTICE_TEXT_MAX);
  const lines = await practiceLines(db, args.accountId, conv.id);
  const lastPerson = [...lines].reverse().find((l) => l.actor === "human" || l.actor === "buyer");
  // A retry needs an unanswered line of the person's.
  if (!text && lastPerson?.actor !== "human") return { status: "empty" };
  const now = args.now ?? new Date();
  if (!(await rateLimit(db, rateKey(args.accountId), { limit: PRACTICE_TURNS_PER_HOUR, windowSeconds: 3600 }, now)).ok) return { status: "rate_limited" };
  if (await spendCapped(db, args.accountId, now)) return { status: "spend_cap" };

  const line = (actor: "human" | "buyer" | "system", body: string, extra: { usage?: LineUsage; at?: Date } = {}) =>
    storePracticeLine(db, { accountId: args.accountId, conversationId: conv.id, actor, body, language: session.language, userId: args.userId, ...extra });
  const mine = text ? await line("human", text, { at: now }) : null;
  const history = buyerHistory([...lines, ...(mine ? [mine] : [])]);
  if (!history) return { status: "empty" };

  const model = modelFor("practice_buyer");
  const usage: LineUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, model };
  // After the person's line, whatever the clock says (the thread is ordered by time).
  const after = () => new Date(Math.max(Date.now(), now.getTime() + 1));
  try {
    const res = await budgetGuarded(db, llm).create({
      model, effort: "low", maxTokens: BUYER_MAX_TOKENS,
      system: [sessionBuyerPrompt(session.persona), ""], tools: [], messages: history,
    });
    usage.inputTokens = res.usage.inputTokens;
    usage.outputTokens = res.usage.outputTokens;
    usage.cacheReadTokens = res.usage.cacheReadTokens;
    usage.cacheWriteTokens = res.usage.cacheWriteTokens ?? 0;
    usage.model = res.model;
    const reply = res.stopReason === "refusal" ? "" : textOf(res.content);
    if (!reply) throw new Error(`no reply text (${res.stopReason ?? "no stop reason"})`);
    const m = await line("buyer", reply, { usage, at: after() });
    return { status: "replied", messageId: m.id, text: m.body };
  } catch (e) {
    if (e instanceof AiBudgetError) {
      await line("system", "The buyer did not reply: the platform's monthly AI budget is used up.", { at: after() });
      return { status: "budget" };
    }
    console.error("[practice] buyer turn failed", e);
    // Usage of a call that did run (no text) still counts toward spend.
    const spent = usage.inputTokens || usage.outputTokens ? { usage } : {};
    await line("system", "The buyer could not reply (model error). Try again.", { ...spent, at: after() });
    return { status: "error" };
  }
}
