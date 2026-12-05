/**
 * Unit prices before VAT for a call (price_asked_again, lib/sales-core/rules.ts; voice TEST calls only, lib/voice/
 * engine.ts): released by update_deal_state's result when the buyer asks the price a second time and the quote still
 * lacks what it needs. Every amount comes from the market's live price list, by the server: each item by its plain
 * name and unit, the one-time price and any recurring fee with its period, the volume prices, all before VAT and in
 * words in the call's language, and how a total is built. The volume prices follow the `volume_prices` setting
 * (volumeTierShown; the default when_relevant: only a tier the buyer's quantity is close to, or all on an ask for a
 * better price; a tier that is given keeps its wording). Pure (the engine reads the price list and passes it in).
 * Owner, 4 Dec 2026: amounts said aloud are before VAT (the norm) and the agent never says "VAT" unless the buyer asks.
 * So what is said (each item's `price`, `fee`, `volume` and `total_built_from`) carries no VAT words; the VAT basis
 * and rate stay as a fact (`vat`), for a buyer who asks.
 * That is the default of the sales settings (Dec 2026; lib/sales-core/vat-words.ts): `amounts_said: including_vat`
 * says every amount including VAT (the VAT added when the list excludes it; as it is when it includes it, never
 * twice); `mention_vat: always` adds `say_basis`, the one short part that states the basis, said once with the prices.
 */
import type { PriceList, PriceListEntry } from "@/db/schema";
import { amountSaid, beforeVat } from "@/lib/sales-core/quote-words";
import { amountsIncludeVat, vatBasisPart, type VatSettings } from "@/lib/sales-core/vat-words";
import type { SalesSettingValue } from "@/lib/sales-core/settings";
import { volumeRelevant } from "@/lib/sales-core/volume";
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

/**
 * `vat`: a fact for a buyer who asks about VAT (never said otherwise); `say_basis` (mention_vat always): the one part
 * that states the basis, said once with the prices.
 */
export type UnitPrices = { items: UnitPriceLine[]; say_basis?: string; total_built_from: string; vat: string };

/** An amount of the list as before VAT (lib/sales-core/quote-words.ts, the one source). */
export { beforeVat };

const PERIOD: Record<WordsLanguage, Record<"month" | "year", string>> = {
  en: { month: "a month", year: "a year" },
  he: { month: "לחודש", year: "לשנה" },
};
const ON_REQUEST: Record<WordsLanguage, string> = { en: "priced by the seller on request", he: "במחיר שהמוכר קובע לפי בקשה" };
const FROM: Record<WordsLanguage, (n: string) => string> = { en: (n) => `from ${n}`, he: (n) => `החל מ־${n}` };

/**
 * What the buyer said that decides which volume prices a call gives (the `volume_prices` setting; plan step 5, Dec
 * 2026): the buyer's known quantity of each item (`qty`, by SKU: the deal state's count for the item first, else the
 * largest quantity the buyer named, as chat reads it), whether they asked about volume / bulk prices (`asked`) and
 * whether they asked for a better price or a discount (`betterPrice`). Chat reads the same words (lib/agent/v2/
 * price-ask.ts volumeAskOf).
 */
export type VolumeContext = { qty: (sku: string) => number | null; asked: boolean; betterPrice: boolean };

/** No quantity known, nothing asked. */
export const NO_VOLUME_CONTEXT: VolumeContext = { qty: () => null, asked: false, betterPrice: false };

/**
 * Whether a unit-price answer on a call gives one item's volume tier (pure), by the `volume_prices` setting:
 * - `always`: every tier (the call's output before plan step 5);
 * - `never`: none, unless the buyer explicitly asked about volume or bulk prices;
 * - `when_relevant` (the default; owner, Dec 2026): when the buyer asked about volume prices, or lib/sales-core
 *   volumeRelevant says so for this item and tier (the buyer's quantity of the item at least 80% of the tier's
 *   minimum, or the buyer asked for a better price or a discount). As chat does (lib/agent/v2 volumeTierFilter).
 */
export function volumeTierShown(mode: SalesSettingValue<"volume_prices">, v: VolumeContext, sku: string, tierMinQty: number): boolean {
  if (mode === "always") return true;
  if (v.asked) return true;
  if (mode === "never") return false;
  return volumeRelevant({ qty: v.qty(sku), tierMinQty, askedForBetterPrice: v.betterPrice });
}

const percent = (bp: number) => `${bp / 100}%`;

/**
 * The unit prices of the items sold in this market (active, with a price-list entry), in the catalog's order, before
 * VAT and in words; null when none has a price.
 */
export function unitPricesBeforeVat(
  items: readonly UnitPriceItem[], entries: readonly PriceListEntry[], list: Pick<PriceList, "currency" | "pricesIncludeTax" | "taxRateBp">, language: WordsLanguage,
  /** The call's VAT settings (amounts_said, mention_vat; lib/sales-core/settings.ts). Absent: the defaults. */
  sales?: VatSettings & { volume_prices?: SalesSettingValue<"volume_prices"> },
  /** What decides which volume tiers are given (volumeTierShown); absent: nothing known or asked. */
  volume: VolumeContext = NO_VOLUME_CONTEXT,
): UnitPrices | null {
  // volume_prices: absent (a caller that passes only the VAT settings) is the platform default, when_relevant.
  const mode = sales?.volume_prices ?? "when_relevant";
  const bySku = new Map(entries.map((e) => [e.sku, e]));
  // amounts_said: before VAT (the default) or including VAT (lib/sales-core amountSaid: never applied twice).
  const money = (minor: number) => moneyWords(amountSaid(minor, list, sales), list.currency, language);
  const lines: UnitPriceLine[] = [];
  for (const i of items) {
    const e = bySku.get(i.sku);
    if (!i.active || !e || (!e.oneTimeCharged && !e.recurringCharged)) continue;
    const period = e.recurringPeriod === "year" ? "year" : "month";
    const line: UnitPriceLine = { item: i.plainName?.trim() || i.name, per: i.unit };
    if (e.oneTimeCharged) line.price = e.oneTimeMinor === null ? ON_REQUEST[language] : money(e.oneTimeMinor);
    if (e.recurringCharged) line.fee = e.recurringMinor === null ? ON_REQUEST[language] : `${money(e.recurringMinor)} ${PERIOD[language][period]}`;
    const shown = (t: { minQty: number }) => volumeTierShown(mode, volume, i.sku, t.minQty);
    const tiers = [
      ...(e.oneTimeCharged ? [...e.oneTimeTiers].filter(shown).sort((a, b) => a.minQty - b.minQty).map((t) => `${FROM[language](quantityWords(t.minQty, language))}: ${money(t.priceMinor)}`) : []),
      ...(e.recurringCharged ? [...e.recurringTiers].filter(shown).sort((a, b) => a.minQty - b.minQty).map((t) => `${FROM[language](quantityWords(t.minQty, language))}: ${money(t.priceMinor)} ${PERIOD[language][period]}`) : []),
    ];
    if (tiers.length) line.volume = tiers;
    lines.push(line);
  }
  if (!lines.length) return null;
  const basis = list.taxRateBp > 0 ? vatBasisPart(sales, language) : null;
  const mention = basis ? "State it once with the prices (say_basis)" : "Mention VAT only if the buyer asks about it";
  const vat = list.taxRateBp > 0
    ? amountsIncludeVat(sales)
      ? `the prices above include VAT ${percent(list.taxRateBp)}. ${mention}`
      : `the prices above are before VAT; VAT ${percent(list.taxRateBp)} is added on the quote. ${mention}`
    : "no VAT applies. Mention VAT only if the buyer asks about it";
  const per = lines.map((l) => `${l.item}: per ${l.per}`).join("; ");
  const fees = lines.some((l) => l.fee) ? ", plus the fees for each period" : "";
  return { items: lines, ...(basis ? { say_basis: basis } : {}), total_built_from: `each item's unit price times how many (${per})${fees}`, vat };
}
