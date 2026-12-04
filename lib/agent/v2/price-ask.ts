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
 * Pure (lib/agent/v2/turn.ts reads the price list and the messages).
 */
import type { DealFieldValue, Playbook, PriceList, PriceListEntry } from "@/db/schema";
import { looksLikePriceQuestion, PriceAskCounter, priceAskStep } from "@/lib/sales-core";
import { formatMoney } from "@/lib/domain/money";
import { askedCount, PRICE_ASKED_KEY, priceAsked } from "../core/facts";
import { missingForQuote } from "../core/stage";

/** The buyer's price questions of this chat: the server's count, and whether this turn's buyer line is in it. */
export type PriceAsks = {
  readonly counter: PriceAskCounter;
  /** The index of this turn's buyer line (the latest), for an ask recorded during the turn. */
  readonly line: number;
  /** Whether this turn's buyer line is counted (its words ask the price, or a save of this turn recorded it). */
  thisLine: boolean;
};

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
  return { counter, line, thisLine: line >= 0 && lines.has(line) };
}

/** A field still needed for the quote, with how often it was asked. */
export type MissingField = { label: string; asked: number };

/** The fields still needed for the quote, each with how often it was asked (lib/agent/core/stage.ts missingForQuote). */
export const missingFieldsOf = (playbook: Pick<Playbook, "fields">, fields: Record<string, DealFieldValue> | null | undefined): MissingField[] =>
  missingForQuote(playbook, fields).map((f) => ({ label: f.label, asked: askedCount(fields, f.key) }));

/**
 * What a price question opens on a chat: priceAskStep (lib/sales-core), and "assume" when every field still missing
 * was asked twice already (create_quote then quotes on a stated assumption; a field is never asked a third time).
 */
export type ChatPriceStep =
  | { kind: "quote" }
  | { kind: "ask_missing"; missing: string[] }
  | { kind: "unit_prices"; missing: string[] }
  | { kind: "assume"; missing: string[] };

export function chatPriceStep(asks: number, missing: readonly MissingField[]): ChatPriceStep {
  const step = priceAskStep(asks, missing.map((m) => m.label));
  if (step.kind !== "quote" && missing.length && missing.every((m) => m.asked >= 2)) return { kind: "assume", missing: step.missing };
  return step;
}

const list = (xs: readonly string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

/** The one action a price step leaves open, as a result's `next` and the per-turn "Price question" line say it. */
export const CHAT_PRICE_NEXT = {
  quote: "say you will give the exact price now, then make the quote in this turn (check_fit, then create_quote)",
  ask: (missing: readonly string[]) => `ask for ${list(missing)} in your own words, saying it is so you can give the price`,
  unitPrices: (missing: readonly string[]) => `give the unit prices (price_question.unit_prices) and briefly how a total is built from them, then ask for ${list(missing)}`,
  assume: (missing: readonly string[]) => `make the quote now on a stated assumption for ${list(missing)} (create_quote with assumed), and say the assumption in one short clause`,
} as const;

/** The `next` of a step. `unitPrices`: whether price_question carries them (none in the price list: ask instead). */
export function chatPriceNext(step: ChatPriceStep, unitPrices = true): string {
  switch (step.kind) {
    case "quote":
      return CHAT_PRICE_NEXT.quote;
    case "ask_missing":
      return CHAT_PRICE_NEXT.ask(step.missing);
    case "unit_prices":
      return unitPrices ? CHAT_PRICE_NEXT.unitPrices(step.missing) : CHAT_PRICE_NEXT.ask(step.missing);
    case "assume":
      return CHAT_PRICE_NEXT.assume(step.missing);
  }
}

/** The per-turn "## Price question" block (pure): only while there is no quote and the buyer has asked the price. */
export function priceQuestionBlock(asks: number, counted: boolean, missing: readonly MissingField[]): string {
  if (asks < 1) return "";
  const times = (n: number) => `${n} time${n === 1 ? "" : "s"}`;
  if (counted) {
    const step = chatPriceStep(asks, missing);
    const unit = step.kind === "unit_prices" ? " (record price_asked with update_deal_state: its result gives them)" : "";
    return `## Price question\nThe buyer asked the price ${times(asks)}, this message included (counted by the app). Now: ${chatPriceNext(step)}${unit}.`;
  }
  return `## Price question\nThe buyer asked the price ${times(asks)} before this message (counted by the app). If they ask again now: ${chatPriceNext(chatPriceStep(asks + 1, missing))}.`;
}

/** One item's unit prices before VAT, as figures (chat writes amounts as figures). */
export type ChatUnitPrice = { item: string; per: string; price?: string; fee?: string; volume?: string[] };
export type ChatUnitPrices = { items: ChatUnitPrice[]; total_built_from: string; vat: string };

/** An amount of the list before VAT (a list that includes VAT: the VAT taken out, rounded to the minor unit). */
const beforeVat = (minor: number, l: Pick<PriceList, "pricesIncludeTax" | "taxRateBp">) =>
  (l.pricesIncludeTax && l.taxRateBp > 0 ? Math.round((minor * 10_000) / (10_000 + l.taxRateBp)) : minor);

/**
 * The unit prices before VAT of the items sold in this market (active, priced), in the catalog's order (pure); null
 * when none has a price. The amounts carry no VAT words (owner, 4 Dec 2026); the VAT basis is a fact for a buyer who
 * asks (`vat`).
 */
export function unitPricesOf(
  items: readonly { sku: string; name: string; plainName?: string | null; unit: string; active: boolean }[],
  entries: readonly PriceListEntry[], l: Pick<PriceList, "currency" | "pricesIncludeTax" | "taxRateBp">,
): ChatUnitPrices | null {
  const bySku = new Map(entries.map((e) => [e.sku, e]));
  const money = (minor: number, period?: "month" | "year") => formatMoney(beforeVat(minor, l), l.currency, period ? { period } : {});
  const out: ChatUnitPrice[] = [];
  for (const i of items) {
    const e = bySku.get(i.sku);
    if (!i.active || !e || (!e.oneTimeCharged && !e.recurringCharged)) continue;
    const period = e.recurringPeriod === "year" ? "year" : "month";
    const line: ChatUnitPrice = { item: i.plainName?.trim() || i.name, per: i.unit };
    if (e.oneTimeCharged) line.price = e.oneTimeMinor === null ? "priced by the seller on request" : money(e.oneTimeMinor);
    if (e.recurringCharged) line.fee = e.recurringMinor === null ? "priced by the seller on request" : money(e.recurringMinor, period);
    const volume = [
      ...(e.oneTimeCharged ? [...e.oneTimeTiers].sort((a, b) => a.minQty - b.minQty).map((t) => `from ${t.minQty}: ${money(t.priceMinor)}`) : []),
      ...(e.recurringCharged ? [...e.recurringTiers].sort((a, b) => a.minQty - b.minQty).map((t) => `from ${t.minQty}: ${money(t.priceMinor, period)}`) : []),
    ];
    if (volume.length) line.volume = volume;
    out.push(line);
  }
  if (!out.length) return null;
  const pct = `${l.taxRateBp / 100}%`;
  return {
    items: out,
    total_built_from: `each item's unit price times how many${out.some((x) => x.fee) ? ", plus the fees for each period" : ""}`,
    vat: l.taxRateBp > 0
      ? `these amounts are before VAT; VAT ${pct} is added on the quote. Mention VAT only if the buyer asks about it`
      : "no VAT applies. Mention VAT only if the buyer asks about it",
  };
}
