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
import { beforeVat, looksLikePriceQuestion, PriceAskCounter, priceAskStep, type SalesSettingValue } from "@/lib/sales-core";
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
  /** When volume prices are relevant (owner, 4 Dec 2026): the buyer's quantity reaches a tier, or they asked. */
  readonly volume: VolumeAsk;
};

/** What the buyer said about quantity: the largest quantity named (not an amount of money), and a volume-price question. */
export type VolumeAsk = { quantity: number | null; asked: boolean };

/** A question about volume, bulk or quantity prices (English and Hebrew). */
const VOLUME_WORDS = /\b(volume|bulk|wholesale|quantity discount|discount for (?:more|quantity)|price (?:per|for) (?:more|larger)|tier(?:s|ed)?)\b|כמות|סיטונא|בכמויות/i;
/** A number that is money or a share, not a quantity (₪500, 500 ₪, $5, 500 NIS, 10%). */
const MONEY_BEFORE = /[₪$€£]\s?$/;
const MONEY_AFTER = /^\s*(?:₪|\$|€|£|%|nis\b|ils\b|shekel|ש"ח|ש״ח|שח|שקל)/i;
/** A number that is part of a date, a time or a phone number (15/12, 10:30, 050-1234567). */
const PART_BEFORE = /[/:.\-]$/;
const PART_AFTER = /^(?:[/:\-]|\.\d)/;

/** The buyer's quantity and volume question in their recent lines (pure; the largest whole number that is not money). */
export function volumeAskOf(lines: readonly string[]): VolumeAsk {
  let quantity: number | null = null;
  let asked = false;
  for (const body of lines) {
    if (VOLUME_WORDS.test(body)) asked = true;
    for (const m of body.matchAll(/\d[\d,]*(?:\.\d+)?/g)) {
      const at = m.index ?? 0;
      const before = body.slice(Math.max(0, at - 2), at);
      const after = body.slice(at + m[0].length);
      if (MONEY_BEFORE.test(before) || MONEY_AFTER.test(after) || PART_BEFORE.test(before) || PART_AFTER.test(after) || m[0].startsWith("0")) continue;
      const n = Number(m[0].replace(/,/g, ""));
      // A year (2027) is not a quantity either.
      if (!Number.isInteger(n) || n <= 0 || n >= 100_000 || (n >= 1900 && n <= 2100)) continue;
      if (quantity === null || n > quantity) quantity = n;
    }
  }
  return { quantity, asked };
}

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
  unitPrices: (missing: readonly string[]) =>
    `give the unit prices (price_question.unit_prices) as plain amounts, with no VAT words (not even "before VAT") unless the buyer asked about VAT, and briefly how a total is built from them, then ask for ${list(missing)}`,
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

/** The VAT line of the per-turn price block (owner, 4 Dec 2026; PRICE_ASKED_AGAIN, lib/sales-core). */
export const PRICE_VAT_LINE = "Every amount is said before VAT, with no VAT words unless the buyer asks about VAT.";

/** The per-turn "## Price question" block (pure): only while there is no quote and the buyer has asked the price. */
export function priceQuestionBlock(asks: number, counted: boolean, missing: readonly MissingField[]): string {
  if (asks < 1) return "";
  const times = (n: number) => `${n} time${n === 1 ? "" : "s"}`;
  if (counted) {
    const step = chatPriceStep(asks, missing);
    const unit = step.kind === "unit_prices" ? " (record price_asked with update_deal_state: its result gives them)" : "";
    return `## Price question\nThe buyer asked the price ${times(asks)}, this message included (counted by the app). Now: ${chatPriceNext(step)}${unit}. ${PRICE_VAT_LINE}`;
  }
  return `## Price question\nThe buyer asked the price ${times(asks)} before this message (counted by the app). If they ask again now: ${chatPriceNext(chatPriceStep(asks + 1, missing))}. ${PRICE_VAT_LINE}`;
}

/** One item's unit prices before VAT, as figures (chat writes amounts as figures). */
export type ChatUnitPrice = { item: string; per: string; price?: string; fee?: string; volume?: string[] };
/** The VAT as a fact apart from the amounts (as Voice's quote results give it), to use only if the buyer asks. */
export type ChatVatFact = { amounts: "before VAT"; rate: string; mention: string } | { applies: "no VAT"; mention: string };
export type ChatUnitPrices = { items: ChatUnitPrice[]; total_built_from: string; vat: ChatVatFact };

/** When the VAT may be mentioned (the same words as the V2 tool results: lib/agent/v2/tools.ts VAT_MENTION). */
const VAT_MENTION = "only if the buyer asks about VAT";


/** The `volume_prices` sales setting (lib/sales-core/settings.ts): never, when_relevant (the default) or always. */
export type VolumePricesMode = SalesSettingValue<"volume_prices">;

/**
 * Which volume tiers a chat price answer gives (pure), by the `volume_prices` setting: `never` none, `always` every
 * tier, `when_relevant` (the default; chat's rule since 4 Dec 2026): every tier when the buyer asked about volume
 * prices, else the tiers the buyer's quantity reaches.
 * TODO(sales settings): switch `when_relevant` to sales-core's `volumeRelevant` once Voice adds it (the owner's
 * definition: the quantity within about 20% of a tier, or the buyer asks for a better price or a discount). Until then
 * chat keeps today's rule, so its output does not change by default.
 */
export function volumeTierFilter(mode: VolumePricesMode, volume: VolumeAsk): (t: { minQty: number }) => boolean {
  if (mode === "never") return () => false;
  if (mode === "always") return () => true;
  return (t) => volume.asked || (volume.quantity !== null && volume.quantity >= t.minQty);
}

/**
 * The unit prices before VAT of the items sold in this market (active, priced), in the catalog's order (pure); null
 * when none has a price. The amounts carry no VAT words (owner, 4 Dec 2026); the VAT is a fact apart, to use only if
 * the buyer asks (`vat`). Volume prices by the `volume_prices` setting (volumeTierFilter; default when_relevant).
 */
export function unitPricesOf(
  items: readonly { sku: string; name: string; plainName?: string | null; unit: string; active: boolean }[],
  entries: readonly PriceListEntry[], l: Pick<PriceList, "currency" | "pricesIncludeTax" | "taxRateBp">,
  volume: VolumeAsk = { quantity: null, asked: false },
  mode: VolumePricesMode = "when_relevant",
): ChatUnitPrices | null {
  const relevant = volumeTierFilter(mode, volume);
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
      ...(e.oneTimeCharged ? [...e.oneTimeTiers].filter(relevant).sort((a, b) => a.minQty - b.minQty).map((t) => `from ${t.minQty}: ${money(t.priceMinor)}`) : []),
      ...(e.recurringCharged ? [...e.recurringTiers].filter(relevant).sort((a, b) => a.minQty - b.minQty).map((t) => `from ${t.minQty}: ${money(t.priceMinor, period)}`) : []),
    ];
    if (volume.length) line.volume = volume;
    out.push(line);
  }
  if (!out.length) return null;
  return {
    items: out,
    total_built_from: `each item's unit price times how many${out.some((x) => x.fee) ? ", plus the fees for each period" : ""}`,
    vat: l.taxRateBp > 0 ? { amounts: "before VAT", rate: `${l.taxRateBp / 100}%`, mention: VAT_MENTION } : { applies: "no VAT", mention: VAT_MENTION },
  };
}
