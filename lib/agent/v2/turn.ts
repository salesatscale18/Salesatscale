/**
 * V2 chat (lib/agent/v2/switch.ts): what a V2 chat turn adds to lib/agent/turn.ts, kept here so the turn only
 * branches. Reads only, except storeDone (the `done` flags on the deal state).
 * - doneFlagsOf: the "Already done" facts (lib/agent/v2/stage.ts).
 * - liveResult: a tool result as the V2 model reads it in the turn, with the stage as it is now and the card of an
 *   open objection saved by update_deal_state.
 * - replayHistory: the earlier tool results of the history in their V2 view (the stored rows stay today's).
 */
import type Anthropic from "@anthropic-ai/sdk";
import type { Db } from "@/db/types";
import type { Playbook } from "@/db/schema";
import { readDealState, applyAgentUpdates } from "../service";
import { loadStageFacts } from "../core/stage-facts";
import { priceAsked, recommendationConfirmed } from "../core/facts";
import { deriveStage, type StageInput } from "../core/stage";
import { callRoleOf } from "../core/call-role";
import type { ConversationFacts } from "../conversation-facts";
import { historyToolUseId, replayedResult, type StoredCall } from "../history";
import { resultForModel, type ToolContext, type ToolResult } from "../tools";
import { latestBookingOffer } from "@/lib/team-calls/service";
import { chatCardForSave, latestQuoteOf, objectionArg, type LatestQuote } from "@/lib/voice-guarded/objection-card";
import { stepWhen, withMethod } from "./card-steps";
import { DONE_KEYS, doneFlag, replyGaveRecommendation, stageBlockV2, type DoneFlags, type DoneKey } from "./stage";
import { v2ResultForModel } from "./tools";

/** The "Already done" facts of the conversation now. */
export async function doneFlagsOf(
  db: Db, accountId: string, leadId: string, fields: Parameters<typeof doneFlag>[0], facts: ConversationFacts,
): Promise<DoneFlags> {
  const booking = await latestBookingOffer(db, accountId, leadId);
  const offer = facts.offers.at(-1);
  const quote = facts.quotes[0] ?? null;
  return {
    // Derived from what happened too (owner "go", 1 Dec 2026): a confirmed recommendation or a quote means it was given.
    recommendationGiven: doneFlag(fields, "recommendation_given") || recommendationConfirmed(fields) || !!quote,
    quote: quote?.number ?? null,
    offer: offer ? { id: offer.id, outcome: offer.outcome } : null,
    orderFormOffered: doneFlag(fields, "order_form_offered") || (!!facts.orderForm && !facts.orderForm.outdated),
    orderFormSent: !!facts.orderForm && !facts.orderForm.outdated,
    bookingCard: !!booking,
  };
}

/**
 * After a tool of a V2 turn ran (ok): update_deal_state's `done` flags are stored under their reserved keys, and a
 * new ready quote clears "order form offered" (the close is for that quote, not for the one before).
 */
export async function afterToolV2(db: Db, ctx: ToolContext, name: string, r: ToolResult, done: readonly string[]): Promise<void> {
  if (r.outcome !== "ok") return;
  const set: Record<string, boolean> = {};
  for (const k of done) if (k in DONE_KEYS) set[DONE_KEYS[k as DoneKey]] = true;
  if (name === "create_quote" && r.result.status === "ready") set[DONE_KEYS.order_form_offered] = false;
  if (Object.keys(set).length) await applyAgentUpdates(db, ctx.accountId, ctx.leadId, ctx.playbook, [], { done: set });
}

/**
 * After a V2 turn replied: "recommendation given" from what happened (lib/agent/v2/stage.ts replyGaveRecommendation),
 * read with the stage the turn started in and the stage after its tools ran. Stored under the same reserved key as
 * the model's own `done` mark, so the next turn's "Already done" shows it.
 */
export async function afterReplyV2(
  db: Db, ctx: ToolContext,
  i: { atStart: Omit<StageInput, "playbook">; text: string; catalog: readonly { sku: string; plainName?: string | null }[] },
): Promise<void> {
  const deal = await readDealState(db, ctx.accountId, ctx.leadId);
  if (doneFlag(deal?.fields, "recommendation_given")) return;
  const atStart = deriveStage({ ...i.atStart, playbook: ctx.playbook }).stage;
  const stageFacts = await loadStageFacts(db, ctx.accountId, ctx.leadId);
  const now = deriveStage({ ...stageFacts, playbook: ctx.playbook, fields: deal?.fields ?? {}, objections: deal?.objections, agentMessages: i.atStart.agentMessages }).stage;
  if (!replyGaveRecommendation({ stages: [atStart, now], text: i.text, priceAsked: priceAsked(deal?.fields), catalog: i.catalog })) return;
  await applyAgentUpdates(db, ctx.accountId, ctx.leadId, ctx.playbook, [], { done: { [DONE_KEYS.recommendation_given]: true } });
}

/** The lead's facts reader, passed in by the turn (lib/agent/conversation-facts.ts leadFacts). */
type FactsOf = (db: Db, accountId: string, leadId: string) => Promise<ConversationFacts>;

/** A result of this turn as the V2 model reads it. */
export async function liveResult(db: Db, ctx: ToolContext, name: string, input: unknown, r: ToolResult, factsOf: FactsOf): Promise<Record<string, unknown>> {
  const extras: Record<string, unknown> = {};
  if (name === "request_callback" && r.outcome === "ok") extras.call_with = callRoleOf(ctx.playbook);
  if (name === "update_deal_state" && r.outcome === "ok") {
    const [deal, stage, facts, quote] = await Promise.all([
      readDealState(db, ctx.accountId, ctx.leadId),
      loadStageFacts(db, ctx.accountId, ctx.leadId),
      factsOf(db, ctx.accountId, ctx.leadId),
      latestQuoteOf(db, ctx.accountId, ctx.leadId),
    ]);
    const done = await doneFlagsOf(db, ctx.accountId, ctx.leadId, deal?.fields, facts);
    extras.stage = stageBlockV2({ ...stage, playbook: ctx.playbook, fields: deal?.fields ?? {}, objections: deal?.objections, agentMessages: ctx.agentMessages ?? 1, done }).block;
    const card = cardOf(r.result, input, ctx.playbook, quote);
    if (card) extras.objection_card = withMethod(card);
  }
  if (r.outcome === "failed" && typeof r.result.error === "string" && r.result.error.startsWith("The tool failed.")) {
    return { ...r.result, error: "The tool failed." };
  }
  return v2ResultForModel(name, resultForModel(r.result), extras);
}

function cardOf(result: Record<string, unknown>, input: unknown, playbook: Playbook, quote: LatestQuote) {
  const arg = objectionArg(input);
  if (!arg || !result.objection_recorded) return null;
  return chatCardForSave(result, arg, playbook, quote, stepWhen);
}

/**
 * The history with every replayed tool result in its V2 view (pure; the tool_use ids are the stored rows' ids, as
 * lib/agent/history.ts makes them). Today's replay (replayedResult) first, then the V2 view of it.
 */
export function replayHistory(history: Anthropic.Beta.BetaMessageParam[], replayed: readonly StoredCall[]): void {
  const byId = new Map(replayed.map((c) => [historyToolUseId(c.id), c] as const));
  for (const m of history) {
    if (m.role !== "user" || !Array.isArray(m.content)) continue;
    m.content = m.content.map((b) => {
      if (b.type !== "tool_result") return b;
      const c = byId.get(b.tool_use_id);
      return c ? { ...b, content: JSON.stringify(v2ResultForModel(c.name, replayedResult(c))) } : b;
    });
  }
}
