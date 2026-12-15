/**
 * V2 chat (lib/agent/v2/switch.ts): the buyer's price questions, counted by the server, and the step a price question
 * opens (lib/sales-core: price_before_quote, price_asked_again), as the voice lean call does it (lib/voice/engine.ts)
 * but for chat. No schema change: the count is derived each turn from the conversation's recent buyer messages
 * (looksLikePriceQuestion) plus the buyer line the agent last recorded price_asked on (the reserved deal-state fact's
 * updatedAt), one ask per buyer line (PriceAskCounter). A save with price_asked true in this turn counts this line too.
 *
 * Conflicts with the older V2 chat rules, resolved here (4 Dec 2026, "chat lean"):
 * - "Price asked early" (answer at once with a number or a from-price) is replaced by the shared order: the first
 *   price question asks for what the quote needs; the second, with something still missing, gives the unit prices
 *   (before VAT, no VAT words) and how a total is built; nothing missing: the quote now.
 * - create_quote's "quote on an assumption" stays and comes after that: a field needed for the quote is asked at
 *   most twice (create_quote refuses before), so once every missing field was asked twice, the price step is the quote
 *   on a stated assumption, not a third ask (PRICE_ASKED_AGAIN: never stall a buyer who wants to move ahead).
 *
 * The sales setting `unit_prices_when` (Dec 2026, plan step 4; as on a voice call, lib/voice-guarded/price-question.ts)
 * moves the unit prices: `second_ask` (the default) as above; `up_front` from the first price question; `with_quote_only`
 * never before the quote (each ask: the exact price comes with the quote, ask for what is missing; from the second also
 * offer a call back or to carry on; lookups show no prices before the quote: lib/agent/tools.ts pricesOpen). Nothing
 * missing: the quote now, in every option.
 * Pure (lib/agent/v2/turn.ts reads the price list and the messages).
 */
import type { DealFieldValue, Playbook, PriceList, PriceListEntry } from "@/db/schema";
import {
  amountSaid, amountsIncludeVat, beforeVat, looksLikePriceQuestion, PriceAskCounter, priceAskStep, vatAlwaysMentioned, vatBasisPart, vatMentionFact, volumeAskOf, volumeRelevant,
  type SalesSettingValue, type UnitPricesWhen, type VatSettings, type VolumeAsk,
} from "@/lib/sales-core";
import { formatMoney } from "@/lib/domain/money";
import { askedCount, PRICE_ASKED_KEY, priceAsked } from "../core/facts";
import { effectivePlay } from "../core/plays";
import { callRoleOf, withCallRole } from "../core/call-role";
import { deriveStage, missingForQuote, type StageInput } from "../core/stage";

/** The buyer's price questions of this chat: the server's count, and whether this turn's buyer line is in it. */
export type PriceAsks = {
  readonly counter: PriceAskCounter;
  /** The index of this turn's buyer line (the latest), for an ask recorded during the turn. */
  readonly line: number;
  /** Whether this turn's buyer line is counted (its words ask the price, or a save of this turn recorded it). */
  thisLine: boolean;
  /** When volume prices are relevant (owner, 4 Dec 2026): the buyer's quantity reaches a tier, or they asked. */
  readonly volume: VolumeAsk;
};

/**
 * What the buyer said about quantity and volume (moved to lib/sales-core/volume.ts, shared with voice); re-exported
 * here for existing importers.
 */
export { BETTER_PRICE_WORDS, VOLUME_WORDS, volumeAskOf, type VolumeAsk } from "@/lib/sales-core";

/** A price question recorded on this turn's buyer line (update_deal_state price_asked true): counted once; returns the count. */
export function recordThisLine(a: PriceAsks): number {
  a.thisLine = true;
  return a.counter.ask(a.line);
}

/**
 * The count at the start of a turn. `buyerLines`: the buyer's messages of the recent history, oldest first (the last
 * is this turn's); `fields`: the deal state, whose price_asked fact's updatedAt names the line the agent last
 * recorded a price question on (an older one than the history counts as one ask before it).
 */
export function chatPriceAsks(buyerLines: readonly { body: string; at: Date }[], fields: Record<string, DealFieldValue> | null | undefined): PriceAsks {
  const lines = new Set<number>();
  buyerLines.forEach((l, i) => {
    if (looksLikePriceQuestion(l.body)) lines.add(i);
  });
  const recorded = priceAsked(fields) ? Date.parse(fields?.[PRICE_ASKED_KEY]?.updatedAt ?? "") : Number.NaN;
  if (Number.isFinite(recorded)) {
    let at = -1;
    buyerLines.forEach((l, i) => {
      if (l.at.getTime() <= recorded) at = i;
    });
    lines.add(at);
  }
  const counter = new PriceAskCounter();
  for (const i of [...lines].sort((a, b) => a - b)) counter.ask(i);
  const line = buyerLines.length - 1;
  return { counter, line, thisLine: line >= 0 && lines.has(line), volume: volumeAskOf(buyerLines.map((l) => l.body)) };
}

/** A field still needed for the quote, with how often it was asked; `mustHave`: marked "Must have" (design 2C). */
export type MissingField = { label: string; asked: number; mustHave?: true };

/** The fields still needed for the quote, each with how often it was asked (lib/agent/core/stage.ts missingForQuote). */
export const missingFieldsOf = (playbook: Pick<Playbook, "fields">, fields: Record<string, DealFieldValue> | null | undefined): MissingField[] =>
  missingForQuote(playbook, fields).map((f) => ({ label: f.label, asked: askedCount(fields, f.key), ...(f.ifNoAnswer === "must_have" ? { mustHave: true as const } : {}) }));

/**
 * What a price question opens on a chat: priceAskStep (lib/sales-core) with the setting `unit_prices_when` (`when`;
 * absent: `second_ask`, the default), and "assume" when every field still missing was asked twice already (create_quote
 * then quotes on a stated assumption; a field is never asked a third time). In every option: nothing missing, the quote.
 */
export type ChatPriceStep =
  | { kind: "quote" }
  | { kind: "ask_missing"; missing: string[] }
  | { kind: "unit_prices"; missing: string[] }
  | { kind: "assume"; missing: string[] }
  /** Every missing field was asked twice and one is marked "Must have" (design 2C): no quote without it. `missing`: those. */
  | { kind: "must_have"; missing: string[] };

export function chatPriceStep(asks: number, missing: readonly MissingField[], when?: UnitPricesWhen): ChatPriceStep {
  const step = priceAskStep(asks, missing.map((m) => m.label), when);
  if (step.kind !== "quote" && missing.length && missing.every((m) => m.asked >= 2)) {
    // "assume" only when every missing field allows it (2C); a "Must have" field asked twice ends in no quote.
    const must = missing.filter((m) => m.mustHave).map((m) => m.label);
    return must.length ? { kind: "must_have", missing: must } : { kind: "assume", missing: step.missing };
  }
  return step;
}

/**
 * M3 and M4 (owner-approved wording, 15 Dec 2026): a "Must have" field still unknown after two asks: no quote, a call
 * with the seller's call role (request_callback) or a hand-over. `callWith`: lib/agent/core/call-role.ts callRoleOf.
 */
export const mustHaveNext = (labels: readonly string[], callWith: string) =>
  `no quote without it: say plainly that you cannot give an exact price without it, and offer a call with ${callWith} (request_callback), or hand over if this seller's rules say so (must have, asked twice: ${labels.join(", ")})`;

/**
 * One price gate for a V2 chat (owner, 14 Dec 2026, P1 of the paid check): a recorded price question alone (no quote,
 * no other reason the flow opens prices) opens the unit prices only when the price step does (chatPriceStep, by
 * `unit_prices_when`). While the step is still "ask for what the quote needs" (the default `second_ask`, the buyer
 * asked once, something missing), the stage line says PRICES_ASKED_ONCE_LINE and the lookups (lib/agent/tools.ts
 * pricesOpen, through ToolContext.chatPriceAsks) withhold prices with PRICES_WITHHELD_ASKED_ONCE. `up_front` opens on
 * the first ask; `with_quote_only` keeps its own rule. Calls and the old chat path never read this. Pure.
 * `asks`: the buyer's price questions counted by the app (lib/agent/v2/price-ask.ts chatPriceAsks; at least one once
 * price_asked is recorded).
 */
export function pricesHeldByAsk(input: StageInput, asks: number, when?: UnitPricesWhen): boolean {
  if (!priceAsked(input.fields) || when === "with_quote_only") return false;
  if (chatPriceStep(Math.max(1, asks), missingFieldsOf(input.playbook, input.fields), when).kind !== "ask_missing") return false;
  // Held only when the recorded question is the one reason prices are open (no quote, no confirmation, no step done).
  const { [PRICE_ASKED_KEY]: _asked, ...rest } = input.fields ?? {};
  void _asked;
  return !deriveStage({ ...input, fields: rest }).pricesAllowed;
}

/** The stage block's price line while pricesHeldByAsk (owner-approved wording, 14 Dec 2026). */
export const PRICES_ASKED_ONCE_LINE = "Prices: not yet (the buyer asked once: ask for what the quote needs first; lookups give unit prices if they ask again, and the quote gives the exact price).";
/** search_catalog's and check_fit's `prices` while pricesHeldByAsk (owner-approved wording, 14 Dec 2026). */
export const PRICES_WITHHELD_ASKED_ONCE = "withheld until the buyer asks the price again or the quote is made";

/**
 * Whether a V2 chat reply may state the figures of the seller's "Price asked early" facts (owner, 10 Dec 2026: an
 * amount written there is said only when the unit-price setting allows): once a quote exists, or when the buyer's price
 * question opens the unit prices (chatPriceStep "unit_prices", by `unit_prices_when`). Otherwise the reply figure
 * check (lib/agent/turn.ts) counts them as figures no tool gave. `asks`: the buyer's price questions so far.
 */
export function priceEarlyFiguresOpen(quoteExists: boolean, asks: number, missing: readonly MissingField[], when?: UnitPricesWhen): boolean {
  if (quoteExists) return true;
  return asks >= 1 && chatPriceStep(asks, missing, when).kind === "unit_prices";
}

/**
 * The seller's "Price asked early" card on a V2 chat (owner, 12 Dec 2026, cards on demand A): it comes with every
 * recorded price question, in the live view of update_deal_state's result only (`price_card`, lib/agent/v2/turn.ts
 * liveResult; never on the stored result, so its amounts are not allowed figures and it is not replayed). The company's
 * own card (as the "Sales plays" lines write it: withCallRole on when, moves and example) and its facts, as written;
 * `card_amounts`: whether the amounts written on this card may be said now (priceEarlyFiguresOpen, the figure gate of
 * lib/agent/turn.ts); about this card only (owner, 14 Dec 2026: was `amounts`, read as the stage's price state). Null
 * when the company wrote neither: a company with no own card and no facts gets nothing new.
 */
export type ChatPriceCard = { when?: string; do?: string[]; example?: string; not_this?: string; seller_facts?: string; card_amounts: typeof CARD_AMOUNTS_OPEN | typeof CARD_AMOUNTS_NOT_YET };

/** The price card's `card_amounts` (owner-approved wording, 14 Dec 2026). */
export const CARD_AMOUNTS_OPEN = "allowed";
export const CARD_AMOUNTS_NOT_YET = "not yet: say no amount written on this card";

export function chatPriceCard(playbook: Pick<Playbook, "plays" | "callRole">, open: boolean): ChatPriceCard | null {
  const { card, own, content } = effectivePlay(playbook, "price_early");
  if (!own && !content) return null;
  const role = callRoleOf(playbook);
  return {
    ...(own ? { when: withCallRole(card.when, role), do: card.do.map((s) => withCallRole(s, role)), example: withCallRole(card.example, role), not_this: card.notThis } : {}),
    ...(content ? { seller_facts: content } : {}),
    card_amounts: open ? CARD_AMOUNTS_OPEN : CARD_AMOUNTS_NOT_YET,
  };
}

/** The clause appended to a recorded price question's `next` when the result carries the seller's price_card. */
export const PRICE_CARD_NEXT = "this seller's card for a price question: price_card";

const list = (xs: readonly string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
/**
 * What a price step's ask still needs, in full (owner-approved wording W2 to W4, 15 Dec 2026): a plain comma list,
 * never "A and B" as one ask. How many to ask in one message is the agent's judgement (the chat prompt's "Questions").
 */
const stillMissing = (xs: readonly string[]) => `(still missing for the quote: ${xs.join(", ")})`;

/**
 * How the unit prices are said about VAT, by the VAT settings (lib/sales-core/vat-words.ts; defaults: today's words):
 * no VAT words unless asked, or (mention_vat always) their say_basis said once.
 */
export function unitPricesVatWords(s?: VatSettings): string {
  if (vatAlwaysMentioned(s)) return "with their say_basis said once";
  return `with no VAT words (not even "${amountsIncludeVat(s) ? "including" : "before"} VAT") unless the buyer asked about VAT`;
}

/** The one action a price step leaves open, as a result's `next` and the per-turn "Price question" line say it. */
export const CHAT_PRICE_NEXT = {
  // Q5 (owner-approved wording, 15 Dec 2026): a quantity the buyer has not given is asked, never invented.
  quote: "say you will give the exact price now, then make the quote in this turn (check_fit, then create_quote); a quantity the buyer has not given: ask for it instead",
  ask: (missing: readonly string[]) => `ask for what the quote still needs, in your own words, saying it is so you can give the price ${stillMissing(missing)}`,
  unitPrices: (missing: readonly string[], s?: VatSettings) =>
    `give the unit prices (price_question.unit_prices) as plain amounts, ${unitPricesVatWords(s)}, and briefly how a total is built from them, then ask for what the quote still needs ${stillMissing(missing)}`,
  assume: (missing: readonly string[]) => `make the quote now on a stated assumption for ${list(missing)} (create_quote with assumed), and say the assumption in one short clause`,
  /**
   * unit_prices_when with_quote_only (the voice call's PRICE_NEXT.withQuote, lib/voice-guarded/price-question.ts): no
   * unit prices before the quote, on any ask. `again`: from the second ask, the buyer may also be offered a call back
   * or to carry on (never a stall).
   */
  withQuote: (missing: readonly string[], again = false) =>
    `say the exact price comes with the quote, and ask for what it still needs, in your own words, so you can make it ${stillMissing(missing)}${again ? "; if they would rather not say now, offer a call back from the team or carry on with what they want to know" : ""}`,
} as const;

/**
 * The settings a chat price step reads: the VAT settings and `unit_prices_when` (absent: the defaults), and `callWith`
 * (the seller's call role, for a "Must have" step; absent: the default role).
 */
export type ChatPriceSettings = VatSettings & { readonly unit_prices_when?: UnitPricesWhen; readonly callWith?: string };

/**
 * The `next` of a step. `unitPrices`: whether price_question carries them (none in the price list: ask instead).
 * `s`: the VAT settings and `unit_prices_when`; `asks`: the buyer's price questions, this one included (with
 * `with_quote_only`, from the second the ask also offers a call back or to carry on).
 */
export function chatPriceNext(step: ChatPriceStep, unitPrices = true, s?: ChatPriceSettings, asks = 1): string {
  switch (step.kind) {
    case "quote":
      return CHAT_PRICE_NEXT.quote;
    case "ask_missing":
      return s?.unit_prices_when === "with_quote_only" ? CHAT_PRICE_NEXT.withQuote(step.missing, asks >= 2) : CHAT_PRICE_NEXT.ask(step.missing);
    case "unit_prices":
      return unitPrices ? CHAT_PRICE_NEXT.unitPrices(step.missing, s) : CHAT_PRICE_NEXT.ask(step.missing);
    case "assume":
      return CHAT_PRICE_NEXT.assume(step.missing);
    case "must_have":
      return mustHaveNext(step.missing, s?.callWith ?? callRoleOf(null));
  }
}

/** The VAT line of the per-turn price block (owner, 4 Dec 2026; PRICE_ASKED_AGAIN, lib/sales-core). */
export const PRICE_VAT_LINE = "Every amount is said before VAT, with no VAT words unless the buyer asks about VAT.";

/** The VAT line of the per-turn price block, by the VAT settings (the defaults: PRICE_VAT_LINE, byte for byte). */
export function priceVatLine(s?: VatSettings): string {
  const basis = amountsIncludeVat(s) ? "including VAT" : "before VAT";
  if (vatAlwaysMentioned(s)) return `Every amount is said ${basis}; say so once with the amounts.`;
  return amountsIncludeVat(s) ? `Every amount is said ${basis}, with no VAT words unless the buyer asks about VAT.` : PRICE_VAT_LINE;
}

/**
 * The per-turn "## Price question" block (pure): only while there is no quote and the buyer has asked the price. `s`:
 * the VAT settings and `unit_prices_when` (the step and its wording; absent: the defaults).
 */
export function priceQuestionBlock(asks: number, counted: boolean, missing: readonly MissingField[], s?: ChatPriceSettings): string {
  if (asks < 1) return "";
  const times = (n: number) => `${n} time${n === 1 ? "" : "s"}`;
  const when = s?.unit_prices_when;
  if (counted) {
    const step = chatPriceStep(asks, missing, when);
    const unit = step.kind === "unit_prices" ? " (record price_asked with update_deal_state: its result gives them)" : "";
    return `## Price question\nThe buyer asked the price ${times(asks)}, this message included (counted by the app). Now: ${chatPriceNext(step, true, s, asks)}${unit}. ${priceVatLine(s)}`;
  }
  return `## Price question\nThe buyer asked the price ${times(asks)} before this message (counted by the app). If they ask again now: ${chatPriceNext(chatPriceStep(asks + 1, missing, when), true, s, asks + 1)}. ${priceVatLine(s)}`;
}

/** One item's unit prices before VAT (or including VAT: `amounts_said`), as figures (chat writes amounts as figures). */
export type ChatUnitPrice = { item: string; per: string; price?: string; fee?: string; volume?: string[] };
/**
 * The VAT as a fact apart from the amounts (as Voice's quote results give it), to use only if the buyer asks (or, with
 * mention_vat always, as `mention` says). Amounts said including VAT: each item's prices before VAT come here.
 */
export type ChatVatFact =
  | { amounts: "before VAT"; rate: string; mention: string }
  | { amounts: "including VAT"; rate: string; prices_before_vat: Omit<ChatUnitPrice, "per" | "volume">[]; mention: string }
  | { applies: "no VAT"; mention: string };
/** `say_basis` (mention_vat always): the one part that states the basis, said once with the prices. */
export type ChatUnitPrices = { items: ChatUnitPrice[]; say_basis?: string; total_built_from: string; vat: ChatVatFact };

/** When the VAT may be mentioned (the same words as the V2 tool results: lib/agent/v2/tools.ts VAT_MENTION). */
const VAT_MENTION = "only if the buyer asks about VAT";


/** The `volume_prices` sales setting (lib/sales-core/settings.ts): never, when_relevant (the default) or always. */
export type VolumePricesMode = SalesSettingValue<"volume_prices">;

/**
 * What decides a chat's volume tiers: what the buyer said (VolumeAsk, lib/sales-core volumeAskOf) and `counts`, the
 * buyer's quantity of each item (by SKU) from the deal state (lib/leads/deal-estimate.ts dealItemCounts, the deal
 * estimate's field to item mapping), as on a call (lib/voice-guarded/unit-prices.ts VolumeContext).
 */
export type ChatVolume = VolumeAsk & { readonly counts?: ReadonlyMap<string, number> };

/** The buyer's quantity of one item: the deal state's count for it first, else the largest quantity they named. */
export const chatVolumeQty = (volume: ChatVolume, sku?: string): number | null =>
  (sku === undefined ? undefined : volume.counts?.get(sku)) ?? volume.quantity;

/**
 * Which volume tiers a chat price answer gives (pure), by the `volume_prices` setting, as a call does (lib/voice-guarded/
 * unit-prices.ts volumeTierShown): `always` every tier; every tier when the buyer explicitly asked about volume or
 * bulk prices (any mode); otherwise `never` none, and `when_relevant` (the default) the owner's rule (lib/sales-core
 * volumeRelevant, Dec 2026): a tier whose minimum the buyer's quantity of the item (chatVolumeQty) is at least 80% of,
 * or every tier when the buyer asked for a better price or a discount. Used by the unit prices and by search_catalog's
 * view; `sku`: the item the tier is of (absent: the quantity the buyer named).
 */
export function volumeTierFilter(mode: VolumePricesMode, volume: ChatVolume): (t: { minQty: number }, sku?: string) => boolean {
  if (mode === "always" || volume.asked) return () => true;
  if (mode === "never") return () => false;
  return (t, sku) => volumeRelevant({ qty: chatVolumeQty(volume, sku), tierMinQty: t.minQty, askedForBetterPrice: !!volume.betterPrice });
}

/**
 * The unit prices before VAT of the items sold in this market (active, priced), in the catalog's order (pure); null
 * when none has a price. The amounts carry no VAT words (owner, 4 Dec 2026); the VAT is a fact apart, to use only if
 * the buyer asks (`vat`). Volume prices by the `volume_prices` setting (volumeTierFilter; default when_relevant), with
 * each item's quantity from `volume` (chatVolumeQty: the deal state's count first).
 * `sales` (the VAT settings; absent: the defaults): `amounts_said: including_vat` gives every amount including VAT
 * (lib/sales-core amountSaid: never twice) with each item's prices before VAT under `vat`; `mention_vat: always`
 * adds `say_basis` (vatBasisPart) and the `mention` of vatMentionFact.
 */
export function unitPricesOf(
  items: readonly { sku: string; name: string; plainName?: string | null; unit: string; active: boolean }[],
  entries: readonly PriceListEntry[], l: Pick<PriceList, "currency" | "pricesIncludeTax" | "taxRateBp">,
  volume: ChatVolume = { quantity: null, asked: false },
  mode: VolumePricesMode = "when_relevant",
  sales?: VatSettings,
): ChatUnitPrices | null {
  const tierShown = volumeTierFilter(mode, volume);
  const bySku = new Map(entries.map((e) => [e.sku, e]));
  const money = (minor: number, period?: "month" | "year") => formatMoney(amountSaid(minor, l, sales), l.currency, period ? { period } : {});
  const net = (minor: number, period?: "month" | "year") => formatMoney(beforeVat(minor, l), l.currency, period ? { period } : {});
  const incl = amountsIncludeVat(sales) && l.taxRateBp > 0;
  const before: Omit<ChatUnitPrice, "per" | "volume">[] = [];
  const out: ChatUnitPrice[] = [];
  for (const i of items) {
    const e = bySku.get(i.sku);
    if (!i.active || !e || (!e.oneTimeCharged && !e.recurringCharged)) continue;
    const period = e.recurringPeriod === "year" ? "year" : "month";
    const line: ChatUnitPrice = { item: i.plainName?.trim() || i.name, per: i.unit };
    if (e.oneTimeCharged) line.price = e.oneTimeMinor === null ? "priced by the seller on request" : money(e.oneTimeMinor);
    if (e.recurringCharged) line.fee = e.recurringMinor === null ? "priced by the seller on request" : money(e.recurringMinor, period);
    const relevant = (t: { minQty: number }) => tierShown(t, i.sku);
    const volume = [
      ...(e.oneTimeCharged ? [...e.oneTimeTiers].filter(relevant).sort((a, b) => a.minQty - b.minQty).map((t) => `from ${t.minQty}: ${money(t.priceMinor)}`) : []),
      ...(e.recurringCharged ? [...e.recurringTiers].filter(relevant).sort((a, b) => a.minQty - b.minQty).map((t) => `from ${t.minQty}: ${money(t.priceMinor, period)}`) : []),
    ];
    if (volume.length) line.volume = volume;
    out.push(line);
    if (incl) {
      const b: Omit<ChatUnitPrice, "per" | "volume"> = { item: line.item };
      if (e.oneTimeCharged) b.price = e.oneTimeMinor === null ? "priced by the seller on request" : net(e.oneTimeMinor);
      if (e.recurringCharged) b.fee = e.recurringMinor === null ? "priced by the seller on request" : net(e.recurringMinor, period);
      before.push(b);
    }
  }
  if (!out.length) return null;
  const basis = l.taxRateBp > 0 ? vatBasisPart(sales, "en") : null;
  const rate = `${l.taxRateBp / 100}%`;
  return {
    items: out,
    ...(basis ? { say_basis: basis } : {}),
    total_built_from: `each item's unit price times how many${out.some((x) => x.fee) ? ", plus the fees for each period" : ""}`,
    vat: l.taxRateBp > 0
      ? incl
        ? { amounts: "including VAT", rate, prices_before_vat: before, mention: vatMentionFact(sales) }
        : { amounts: "before VAT", rate, mention: vatMentionFact(sales) }
      : { applies: "no VAT", mention: VAT_MENTION },
  };
}
