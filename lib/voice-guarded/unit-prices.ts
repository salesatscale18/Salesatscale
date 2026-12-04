/**
 * Unit prices before VAT for a call (price_asked_again, lib/sales-core/rules.ts; voice TEST calls only, lib/voice/
 * engine.ts): released by update_deal_state's result when the buyer asks the price a second time and the quote still
 * lacks what it needs. Every amount comes from the market's live price list, by the server: each item by its plain
 * name and unit, the one-time price and any recurring fee with its period, the volume prices, all before VAT and in
 * words in the call's language, and how a total is built. Pure (the engine reads the price list and passes it in).
 * Owner, 4 Dec 2026: amounts said aloud are before VAT (the norm) and the agent never says "VAT" unless the buyer asks.
 * So what is said (each item's `price`, `fee`, `volume` and `total_built_from`) carries no VAT words; the VAT basis
 * and rate stay as a fact (`vat`), for a buyer who asks.
 */
import type { PriceList, PriceListEntry } from "@/db/schema";
import { moneyWords, quantityWords, type WordsLanguage } from "./money-words";

/** A catalog item as this needs it. */
export type UnitPriceItem = { sku: string; name: string; plainName?: string | null; unit: string; active: boolean };

/** One item's unit prices (before VAT), in words. */
export type UnitPriceLine = {
  item: string;
  per: string;
  price?: string;
  fee?: string;
  volume?: string[];
};

/** `vat`: a fact for a buyer who asks about VAT (never said otherwise). */
export type UnitPrices = { items: UnitPriceLine[]; total_built_from: string; vat: string };

const roundDiv = (a: number, b: number) => Math.round(a / b);

/** An amount of the list as before VAT (a list that includes VAT: the VAT taken out, rounded to the minor unit). */
export const beforeVat = (minor: number, list: Pick<PriceList, "pricesIncludeTax" | "taxRateBp">): number =>
  list.pricesIncludeTax && list.taxRateBp > 0 ? roundDiv(minor * 10_000, 10_000 + list.taxRateBp) : minor;

const PERIOD: Record<WordsLanguage, Record<"month" | "year", string>> = {
  en: { month: "a month", year: "a year" },
  he: { month: "לחודש", year: "לשנה" },
};
const ON_REQUEST: Record<WordsLanguage, string> = { en: "priced by the seller on request", he: "במחיר שהמוכר קובע לפי בקשה" };
const FROM: Record<WordsLanguage, (n: string) => string> = { en: (n) => `from ${n}`, he: (n) => `החל מ־${n}` };

const percent = (bp: number) => `${bp / 100}%`;

/**
 * The unit prices of the items sold in this market (active, with a price-list entry), in the catalog's order, before
 * VAT and in words; null when none has a price.
 */
export function unitPricesBeforeVat(
  items: readonly UnitPriceItem[], entries: readonly PriceListEntry[], list: Pick<PriceList, "currency" | "pricesIncludeTax" | "taxRateBp">, language: WordsLanguage,
): UnitPrices | null {
  const bySku = new Map(entries.map((e) => [e.sku, e]));
  const money = (minor: number) => moneyWords(beforeVat(minor, list), list.currency, language);
  const lines: UnitPriceLine[] = [];
  for (const i of items) {
    const e = bySku.get(i.sku);
    if (!i.active || !e || (!e.oneTimeCharged && !e.recurringCharged)) continue;
    const period = e.recurringPeriod === "year" ? "year" : "month";
    const line: UnitPriceLine = { item: i.plainName?.trim() || i.name, per: i.unit };
    if (e.oneTimeCharged) line.price = e.oneTimeMinor === null ? ON_REQUEST[language] : money(e.oneTimeMinor);
    if (e.recurringCharged) line.fee = e.recurringMinor === null ? ON_REQUEST[language] : `${money(e.recurringMinor)} ${PERIOD[language][period]}`;
    const volume = [
      ...(e.oneTimeCharged ? [...e.oneTimeTiers].sort((a, b) => a.minQty - b.minQty).map((t) => `${FROM[language](quantityWords(t.minQty, language))}: ${money(t.priceMinor)}`) : []),
      ...(e.recurringCharged ? [...e.recurringTiers].sort((a, b) => a.minQty - b.minQty).map((t) => `${FROM[language](quantityWords(t.minQty, language))}: ${money(t.priceMinor)} ${PERIOD[language][period]}`) : []),
    ];
    if (volume.length) line.volume = volume;
    lines.push(line);
  }
  if (!lines.length) return null;
  const vat = list.taxRateBp > 0
    ? `the prices above are before VAT; VAT ${percent(list.taxRateBp)} is added on the quote. Mention VAT only if the buyer asks about it`
    : "no VAT applies. Mention VAT only if the buyer asks about it";
  const per = lines.map((l) => `${l.item}: per ${l.per}`).join("; ");
  const fees = lines.some((l) => l.fee) ? ", plus the fees for each period" : "";
  return { items: lines, total_built_from: `each item's unit price times how many (${per})${fees}`, vat };
}
