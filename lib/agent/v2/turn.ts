/**
 * V2 chat (lib/agent/v2/switch.ts): what a V2 chat turn adds to lib/agent/turn.ts, kept here so the turn only
 * branches. Reads only, except storeDone (the `done` flags on the deal state).
 * - doneFlagsOf: the "Already done" facts (lib/agent/v2/stage.ts).
 * - liveResult: a tool result as the V2 model reads it in the turn, with the stage as it is now and the card of an
 *   open objection saved by update_deal_state.
 * - replayHistory: the earlier tool results of the history in their V2 view (the stored rows stay today's).
 */
import type Anthropic from "@anthropic-ai/sdk";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db/types";
import { catalogItems, quoteLines, quoteVersions, type DealFieldValue, type Playbook, type PlayKey } from "@/db/schema";
import { readDealState, applyAgentUpdates } from "../service";
import { loadStageFacts } from "../core/stage-facts";
import { priceAsked, recommendationConfirmed } from "../core/facts";
import { deriveStage, type StageInput } from "../core/stage";
import { resolveFlow, stepOn } from "@/lib/sales-core/flow";
import { callRoleOf } from "../core/call-role";
import type { ConversationFacts } from "../conversation-facts";
import { historyToolUseId, replayedResult, type StoredCall } from "../history";
import { MUST_HAVE_MISSING, pricingOf, resultForModel, type ToolContext, type ToolResult } from "../tools";
import { dealItemCounts } from "@/lib/leads/deal-estimate";
import { catalogAutoAdd, type PricingContext } from "@/lib/quotes/pricing";
import { latestBookingOffer } from "@/lib/team-calls/service";
import { chatCardForSave, latestQuoteOf, objectionArg, type LatestQuote } from "@/lib/voice-guarded/objection-card";
import { cardOrder, isOwnCard, stepWhen, withMethod } from "./card-steps";
import { DONE_KEYS, doneFlag, replyGaveRecommendation, stageBlockV2, type DoneFlags, type DoneKey } from "./stage";
import { v2ResultForModel } from "./tools";
import { chatPriceCard, chatPriceNext, chatPriceStep, missingFieldsOf, mustHaveNext, PRICE_CARD_NEXT, priceEarlyFiguresOpen, recordThisLine, type ChatPriceCard, unitPricesOf, volumeTierFilter, type ChatUnitPrices, type ChatVolume, type PriceAsks, type VolumeAsk } from "./price-ask";
import { quotePriceLogic, type QuotePriceLogic } from "./price-logic";
import { pricePresentationOf } from "../quote-presentation";
import { BEFORE_VAT_KEY, beforeVatFigures, INCLUDING_VAT_KEY, includingVatFigures, VOLUME_SHOWN_KEY, volumeShownOf } from "./vat-view";
import { amountsIncludeVat, DEFAULT_SALES_SETTINGS, vatAlwaysMentioned, type VatSettings } from "@/lib/sales-core";

/** The results that can carry list amounts including VAT (lib/agent/v2/vat-view.ts). */
const VAT_FIGURE_TOOLS = new Set(["search_catalog", "check_fit", "check_offer", "create_quote"]);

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
 * the model's own `done` mark, so the next turn's "Already done" shows it. Only in a flow with a Recommend step.
 */
export async function afterReplyV2(
  db: Db, ctx: ToolContext,
  i: { atStart: Omit<StageInput, "playbook">; text: string; catalog: readonly { sku: string; plainName?: string | null }[] },
): Promise<void> {
  // A flow with Recommend off has no recommendation to give: nothing to record.
  if (!stepOn(resolveFlow((ctx.playbook as { flow?: unknown }).flow), "recommend")) return;
  const deal = await readDealState(db, ctx.accountId, ctx.leadId);
  if (doneFlag(deal?.fields, "recommendation_given")) return;
  const atStart = deriveStage({ ...i.atStart, playbook: ctx.playbook, stepQuestions: true }).stage;
  const stageFacts = await loadStageFacts(db, ctx.accountId, ctx.leadId);
  const now = deriveStage({ ...stageFacts, playbook: ctx.playbook, fields: deal?.fields ?? {}, objections: deal?.objections, agentMessages: i.atStart.agentMessages, stepQuestions: true }).stage;
  if (!replyGaveRecommendation({ stages: [atStart, now], text: i.text, priceAsked: priceAsked(deal?.fields), catalog: i.catalog })) return;
  await applyAgentUpdates(db, ctx.accountId, ctx.leadId, ctx.playbook, [], { done: { [DONE_KEYS.recommendation_given]: true } });
}

/** The lead's facts reader, passed in by the turn (lib/agent/conversation-facts.ts leadFacts). */
type FactsOf = (db: Db, accountId: string, leadId: string) => Promise<ConversationFacts>;

/**
 * What decides the volume tiers of a chat answer (pure; as a call's volumeContext, lib/voice/engine.ts): the buyer's
 * quantity of each item from the deal state first (lib/leads/deal-estimate.ts dealItemCounts: a field that counts the
 * item, or the site count for the one product charged per site), else what the buyer said (`said`, volumeAskOf).
 */
export function chatVolumeOf(p: Pick<PricingContext, "catalog" | "priceList">, playbook: Pick<Playbook, "fields">, fields: Record<string, DealFieldValue> | null | undefined, said: VolumeAsk): ChatVolume {
  if (!p.catalog) return said;
  const { counts } = dealItemCounts({
    fields: playbook.fields ?? [], values: fields ?? {}, items: p.catalog.items, autoAdd: catalogAutoAdd(p.catalog),
    sold: new Set((p.priceList?.entries ?? []).map((e) => e.sku)),
  });
  return counts.size ? { ...said, counts } : said;
}

/**
 * The lead's unit prices before VAT (its market's live price list, through the turn's memo); null when none. Volume
 * prices follow the turn's `volume_prices` setting (ctx.salesSettings; absent = the default, when_relevant), with each
 * item's quantity from the deal state (`fields`) first, else what the buyer said (`said`).
 */
async function chatUnitPrices(ctx: ToolContext, said: VolumeAsk, fields: Record<string, DealFieldValue> | null | undefined): Promise<ChatUnitPrices | null> {
  const p = await pricingOf(ctx);
  if (!p.catalog || !p.priceList) return null;
  const s = ctx.salesSettings ?? DEFAULT_SALES_SETTINGS;
  return unitPricesOf(p.catalog.items, p.priceList.entries, p.priceList.list, chatVolumeOf(p, ctx.playbook, fields, said), s.volume_prices, s);
}

/** A stored quote version's price logic (lib/agent/v2/price-logic.ts); null when the version is not found. */
export async function loadQuotePriceLogic(db: Db, accountId: string, quoteId: string, version: number, sales?: VatSettings): Promise<QuotePriceLogic | null> {
  const [v] = await db.select().from(quoteVersions)
    .where(and(eq(quoteVersions.accountId, accountId), eq(quoteVersions.quoteId, quoteId), eq(quoteVersions.version, version)));
  if (!v) return null;
  const rows = await db.select().from(quoteLines).where(and(eq(quoteLines.accountId, accountId), eq(quoteLines.quoteVersionId, v.id))).orderBy(asc(quoteLines.sortOrder));
  const ids = [...new Set(rows.map((l) => l.catalogItemId).filter((x): x is string => !!x))];
  const found = ids.length
    ? await db.select({ id: catalogItems.id, plainName: catalogItems.plainName, kind: catalogItems.kind }).from(catalogItems)
      .where(and(eq(catalogItems.accountId, accountId), inArray(catalogItems.id, ids)))
    : [];
  const byId = new Map(found.map((i) => [i.id, i]));
  return quotePriceLogic({
    lines: rows.map((l) => {
      const c = l.catalogItemId ? byId.get(l.catalogItemId) : undefined;
      return {
        sku: l.sku, name: l.name, plainName: c?.plainName ?? null, qty: l.qty, recurring: l.chargeType !== "one_time",
        unitMinor: l.unitPriceMinor, totalMinor: l.lineTotalMinor, ...(c?.kind === "service" ? { service: true } : {}),
      };
    }),
    currency: v.currency, pricesIncludeTax: v.pricesIncludeTax, taxRateBp: v.taxRateBp, discountBp: v.discountBp,
    period: v.recurringPeriod === "year" ? "year" : "month",
    oneTimeTotalMinor: v.oneTimeTotalMinor, oneTimeTaxMinor: v.oneTimeTaxMinor,
    recurringTotalMinor: v.recurringTotalMinor, recurringTaxMinor: v.recurringTaxMinor,
    ...(sales ? { sales } : {}),
  });
}

/**
 * The price step after an update_deal_state of a V2 turn (lib/agent/v2/price-ask.ts), while there is no quote: a
 * save with price_asked true counts this buyer line (once) and gets the facts under price_question (on the stored
 * result too: the figure check and the replay read the unit prices there) and the step as `next`; a plain save that
 * leaves nothing missing after the buyer asked the price gets the quote step as `next`. Null: no price step.
 * A recorded price question of a company with its own "Price asked early" card or facts also gets `card` (chatPriceCard,
 * for the live view only) and the PRICE_CARD_NEXT clause at the end of `next` (owner, 12 Dec 2026, cards on demand A).
 */
export async function priceQuestionV2(db: Db, ctx: ToolContext, input: unknown, r: ToolResult, asks: PriceAsks | null | undefined): Promise<{ next: string; card?: ChatPriceCard } | null> {
  if (!asks || r.outcome !== "ok") return null;
  const recorded = !!input && typeof input === "object" && (input as { price_asked?: unknown }).price_asked === true;
  const [deal, stage] = await Promise.all([readDealState(db, ctx.accountId, ctx.leadId), loadStageFacts(db, ctx.accountId, ctx.leadId)]);
  if (stage.quote !== "none") return null;
  if (!recorded && !priceAsked(deal?.fields)) return null;
  const n = recorded ? recordThisLine(asks) : asks.counter.count;
  // unit_prices_when (absent: second_ask) decides from which ask the unit prices come (never: with_quote_only).
  const step = chatPriceStep(Math.max(1, n), missingFieldsOf(ctx.playbook, deal?.fields), ctx.salesSettings?.unit_prices_when);
  if (!recorded) return step.kind === "quote" ? { next: chatPriceNext(step) } : null;
  const unit = step.kind === "unit_prices" ? await chatUnitPrices(ctx, asks.volume, deal?.fields) : null;
  r.result.price_question = { asks: Math.max(1, n), ...(step.kind === "quote" ? {} : { missing: step.missing }), ...(unit ? { unit_prices: unit } : {}) };
  const next = chatPriceNext(step, !!unit, { ...(ctx.salesSettings ?? DEFAULT_SALES_SETTINGS), callWith: callRoleOf(ctx.playbook) }, Math.max(1, n));
  // No quote here (returned above): the card's amounts are open exactly when the figure gate opens them.
  const card = chatPriceCard(ctx.playbook, priceEarlyFiguresOpen(false, Math.max(1, n), missingFieldsOf(ctx.playbook, deal?.fields), ctx.salesSettings?.unit_prices_when));
  return card ? { next: `${next}; ${PRICE_CARD_NEXT}`, card } : { next };
}

const listed = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);

/**
 * How a ready quote's price logic is said about VAT, by the VAT settings (the defaults: today's words): every amount
 * before (or including) VAT, with no VAT words unless asked, or (mention_vat always) its last part saying the basis.
 */
export function quoteLogicVatWords(s?: VatSettings): string {
  const basis = amountsIncludeVat(s) ? "including VAT" : "before VAT";
  return vatAlwaysMentioned(s) ? `every amount ${basis}, saying so once (its last part)` : `every amount ${basis}, with no VAT words unless the buyer asked about VAT`;
}

/**
 * create_quote's next action, from its result (pure): the ask a refusal leaves open, or the close of a ready quote.
 * `callWith`: the seller's call role (a "Must have" refusal offers a call with it; absent: the default role).
 */
export function quoteNext(result: Record<string, unknown>, s?: VatSettings, callWith?: string): string | null {
  // "If the buyer does not answer" (design 2C), M3: a "Must have" field still unknown after two asks.
  if (result.rule === MUST_HAVE_MISSING) return mustHaveNext(listed(result.missing), callWith ?? callRoleOf(null));
  if (result.rule === "Before-quote fields missing") {
    const first = listed(result.not_asked_yet);
    const again = listed(result.asked_once);
    // The whole list, both groups (owner-approved wording W5, W6, 15 Dec 2026): never "A and B" as one ask.
    const groups = [first.length ? `not asked yet: ${first.join(", ")}` : "", again.length ? `asked once: ${again.join(", ")}` : ""].filter(Boolean).join("; ");
    if (first.length) return `ask for what the quote still needs and record it in update_deal_state asked (still missing for the quote: ${groups})`;
    if (again.length) return `ask once more, in other words, and record it in update_deal_state asked (still missing for the quote: ${groups}); not given after that: quote on a stated assumption`;
    return null;
  }
  if (result.status === "ready") {
    const assumed = Array.isArray(result.quoted_on_assumption) && result.quoted_on_assumption.length > 0;
    const logic = !!result.price_logic;
    // The price as the company's text (or the platform default) says, given as present_price next to price_logic in
    // the view (lib/agent/v2/tools.ts v2ResultForModel; owner-approved P3, 15 Dec 2026).
    return `${logic ? `present the price as present_price says, in your own words, ${quoteLogicVatWords(s)}; then ` : ""}your reply is the close: offer the order form as the next step, with the delivery from delivery_by${assumed ? ", and say in one short clause what you assumed (quoted_on_assumption) and that the buyer can correct it" : ""}; the quote card gives every line`;
  }
  return null;
}

/**
 * A result of this turn as the V2 model reads it. `asks`: the buyer's price questions this turn (price step).
 * `stageCards`: the sale plays whose seller lines a stage block already printed this turn (the per-turn block first,
 * lib/agent/v2/prompt.ts turnContextV2): update_deal_state's stage prints only the others (a step reached in the turn
 * that brings a card not given yet), and records them.
 */
export async function liveResult(
  db: Db, ctx: ToolContext, name: string, input: unknown, r: ToolResult, factsOf: FactsOf, asks?: PriceAsks | null, stageCards?: Set<PlayKey>,
): Promise<Record<string, unknown>> {
  const extras: Record<string, unknown> = {};
  const sales = ctx.salesSettings ?? DEFAULT_SALES_SETTINGS;
  if (name === "create_quote") {
    // A ready quote's price logic, on the stored result too (the figure check reads its figures there). How the price is
    // presented (present_price) is added in the view only (v2ResultForModel): never stored, never an allowed figure.
    const id = r.result.quote_id;
    const version = r.result.quote_version;
    if (r.outcome === "ok" && r.result.status === "ready" && typeof id === "string" && typeof version === "number" && !r.result.price_logic) {
      const logic = await loadQuotePriceLogic(db, ctx.accountId, id, version, sales).catch(() => null);
      if (logic) r.result.price_logic = logic;
    }
    const next = quoteNext(r.result, sales, callRoleOf(ctx.playbook));
    if (next) extras.next = next;
  }
  if (name === "request_callback" && r.outcome === "ok") extras.call_with = callRoleOf(ctx.playbook);
  if (name === "update_deal_state" && r.outcome === "ok") {
    const [deal, stage, facts, quote] = await Promise.all([
      readDealState(db, ctx.accountId, ctx.leadId),
      loadStageFacts(db, ctx.accountId, ctx.leadId),
      factsOf(db, ctx.accountId, ctx.leadId),
      latestQuoteOf(db, ctx.accountId, ctx.leadId),
    ]);
    const done = await doneFlagsOf(db, ctx.accountId, ctx.leadId, deal?.fields, facts);
    // The price step first: a price question recorded by this save is counted before the stage's price line reads the count.
    const price = await priceQuestionV2(db, ctx, input, r, asks);
    const now = stageBlockV2({
      ...stage, playbook: ctx.playbook, fields: deal?.fields ?? {}, objections: deal?.objections, agentMessages: ctx.agentMessages ?? 1, done,
      unitPricesWhen: ctx.salesSettings?.unit_prices_when, ...(stageCards ? { hideCards: stageCards } : {}),
      ...(asks ? { priceAsks: asks.counter.count } : {}),
    });
    extras.stage = now.block;
    for (const k of now.cards) stageCards?.add(k);
    const card = cardOf(r.result, input, ctx.playbook, quote);
    if (card) {
      const play = (r.result.objection_recorded as { play?: PlayKey } | undefined)?.play;
      extras.objection_card = withMethod(card, cardOrder(play, ctx.playbook), isOwnCard(play, ctx.playbook));
    }
    // The seller's price card: in the live view only (never on the stored result: not an allowed figure, not replayed).
    if (price?.card) extras.price_card = price.card;
    if (price) extras.next = price.next;
  }
  // List amounts including VAT: their before-VAT amounts, stored with the result (lib/agent/v2/vat-view.ts); amounts
  // said including VAT (amounts_said) on a list before VAT: their amounts including VAT too. search_catalog: which
  // volume prices its view shows (the volume_prices setting, from what the buyer said).
  if (r.outcome === "ok" && VAT_FIGURE_TOOLS.has(name)) {
    const wanted = !(BEFORE_VAT_KEY in r.result) || (amountsIncludeVat(sales) && !(INCLUDING_VAT_KEY in r.result)) || (name === "search_catalog" && !(VOLUME_SHOWN_KEY in r.result));
    const p = wanted ? await pricingOf(ctx).catch(() => null) : null;
    if (p?.priceList) {
      const { list, entries } = p.priceList;
      const figures = !(BEFORE_VAT_KEY in r.result) ? beforeVatFigures(name, r.result, list, entries) : null;
      if (figures) r.result[BEFORE_VAT_KEY] = figures;
      const said = amountsIncludeVat(sales) && !(INCLUDING_VAT_KEY in r.result) ? includingVatFigures(name, r.result, list, entries) : null;
      if (said) r.result[INCLUDING_VAT_KEY] = said;
      if (name === "search_catalog" && !(VOLUME_SHOWN_KEY in r.result)) {
        const said = asks?.volume ?? { quantity: null, asked: false };
        // The deal state's per-item counts only matter for when_relevant without an explicit volume ask.
        const fields = sales.volume_prices === "when_relevant" && !said.asked ? (await readDealState(db, ctx.accountId, ctx.leadId).catch(() => null))?.fields : null;
        const shown = volumeShownOf(r.result, entries, volumeTierFilter(sales.volume_prices, chatVolumeOf(p, ctx.playbook, fields, said)));
        if (shown) r.result[VOLUME_SHOWN_KEY] = shown;
      }
    }
  }
  if (r.outcome === "failed" && typeof r.result.error === "string" && r.result.error.startsWith("The tool failed.")) {
    return { ...r.result, error: "The tool failed." };
  }
  return v2ResultForModel(name, resultForModel(r.result), extras, sales, pricePresentationOf(ctx.playbook));
}

function cardOf(result: Record<string, unknown>, input: unknown, playbook: Playbook, quote: LatestQuote) {
  const arg = objectionArg(input);
  if (!arg || !result.objection_recorded) return null;
  return chatCardForSave(result, arg, playbook, quote, stepWhen);
}

/**
 * The history with every replayed tool result in its V2 view (pure; the tool_use ids are the stored rows' ids, as
 * lib/agent/history.ts makes them). Today's replay (replayedResult) first, then the V2 view of it. `playbook`: the
 * version's, for how the agent presents the price (a replayed ready quote's present_price: today's text).
 */
export function replayHistory(history: Anthropic.Beta.BetaMessageParam[], replayed: readonly StoredCall[], sales?: VatSettings, playbook?: object | null): void {
  const price = pricePresentationOf(playbook);
  const byId = new Map(replayed.map((c) => [historyToolUseId(c.id), c] as const));
  for (const m of history) {
    if (m.role !== "user" || !Array.isArray(m.content)) continue;
    m.content = m.content.map((b) => {
      if (b.type !== "tool_result") return b;
      const c = byId.get(b.tool_use_id);
      return c ? { ...b, content: JSON.stringify(v2ResultForModel(c.name, replayedResult(c), {}, sales, price)) } : b;
    });
  }
}
