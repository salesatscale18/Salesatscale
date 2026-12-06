/**
 * The price list's next volume tier on a CALL (lean calls: test calls, and buyer calls with the lean prompt; Dec 2026).
 * create_quote and check_offer carry the tier (lib/agent/tools.ts nextTiersOf): `next_tier`, the structured data (minor
 * units before VAT), and `next_tier_facts`, the owner-approved chat line in FIGURES ("Price list: from 10 units,
 * ₪550.00 each; 1 more unit reaches it."). Figures on a call make the model read "₪550.00" aloud or mix bases, so on a
 * call both keys are replaced by the same meaning in WORDS (`volume_price`), built from the structured data, never by
 * parsing the figures line:
 * - "price list: from ten units, five hundred and fifty shekels each; one more unit reaches it" (plural: "five more
 *   units reach it"); several products: "price list for <plain name>: …"; a recurring tier: "… a month each";
 * - Hebrew: "מחירון: החל מ־עשר יחידות, חמש מאות וחמישים שקלים ליחידה; עם עוד יחידה אחת מגיעים אליו";
 * - the amount as amounts are said on the call (`amounts_said`), from the price list's own amount through the same
 *   helper the unit prices use (lib/sales-core amountSaid: VAT added to a list that excludes it, a list that includes it
 *   as it is; never applied twice);
 * - the price list's unit price from N units and how many more units reach it: never a saving on the total (reaching a
 *   tier can raise it).
 * Where it goes (lib/voice-guarded/result-contract.ts): a FACT the agent may mention once (the quote is said as its
 * price logic; the tier is an extra), except on check_offer with no offer, where it is the answer (say.parts).
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db/types";
import { leads, type PriceList, type PriceListEntry } from "@/db/schema";
import { pricingContext } from "@/lib/quotes/pricing";
import { amountSaid, beforeVat } from "@/lib/sales-core/quote-words";
import type { VatSettings } from "@/lib/sales-core/vat-words";
import type { NextTier } from "@/lib/sales-core/volume";
import { englishNumber, minorDigits, moneyWords, quantityWords, type WordsLanguage } from "./money-words";

/** The fact's key on a call's create_quote / check_offer result (in place of next_tier and next_tier_facts). */
export const VOLUME_PRICE_KEY = "volume_price";

/** One product's next tier as it is said: its spoken name, the tier's minimum, the units to reach it, the amount as said. */
export type SpokenTierItem = { name: string; fromQty: number; unitsToReach: number; amountMinor: number; period?: "month" | "year" };

/** The tier in words (`facts`), and what the after-quote checks accept: each amount phrase and its value (major units). */
export type NextTierSpoken = { facts: string[]; phrases: string[]; values: number[] };

const PERIOD: Record<WordsLanguage, Record<"month" | "year", string>> = {
  en: { month: "a month", year: "a year" },
  he: { month: "לחודש", year: "לשנה" },
};

/** "N units" in Hebrew (יחידות, feminine): "יחידה אחת", "שתי יחידות", "חמש יחידות". */
function heUnits(n: number): string {
  if (n === 1) return "יחידה אחת";
  if (n === 2) return "שתי יחידות";
  return `${quantityWords(n, "he")} יחידות`;
}

/** One product's tier in words, in the call's language (pure). `several`: the product is named. */
export function tierWords(i: SpokenTierItem, currency: string, language: WordsLanguage, several: boolean): { text: string; phrase: string } {
  const phrase = moneyWords(i.amountMinor, currency, language);
  const per = i.period ? ` ${PERIOD[language][i.period]}` : "";
  const n = i.unitsToReach;
  if (language === "he") {
    const reach = `עם עוד ${heUnits(n)} מגיעים אליו`;
    return { text: `מחירון${several ? ` עבור ${i.name}` : ""}: החל מ־${heUnits(i.fromQty)}, ${phrase}${per} ליחידה; ${reach}`, phrase };
  }
  const reach = n === 1 ? "one more unit reaches it" : `${englishNumber(n)} more units reach it`;
  return { text: `price list${several ? ` for ${i.name}` : ""}: from ${englishNumber(i.fromQty)} units, ${phrase}${per} each; ${reach}`, phrase };
}

/** Every product's tier in words (pure); several products (`several`, default: more than one item): each named. Null with none. */
export function nextTierWords(items: readonly SpokenTierItem[], currency: string, language: WordsLanguage, several = items.length > 1): NextTierSpoken | null {
  if (!items.length) return null;
  const said = items.map((i) => tierWords(i, currency, language, several));
  const scale = 10 ** minorDigits(currency);
  return {
    facts: said.map((s) => s.text),
    phrases: [...new Set(said.map((s) => s.phrase))],
    values: [...new Set(items.map((i) => i.amountMinor / scale))],
  };
}

/** The tool's structured `next_tier` (unknown input: anything not a valid entry is skipped). */
export function nextTierOf(raw: unknown): NextTier[] {
  if (!Array.isArray(raw)) return [];
  const whole = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  return raw.filter((t): t is NextTier => !!t && typeof t === "object" && typeof (t as NextTier).sku === "string"
    && whole((t as NextTier).fromQty) && (t as NextTier).fromQty > 0 && whole((t as NextTier).unitMinor)
    && whole((t as NextTier).unitsToReach) && (t as NextTier).unitsToReach > 0);
}

/**
 * The spoken tier of each `next_tier` entry (pure), from the price list it came from: the tier is found again on the
 * entry (one-time tiers first, then recurring) by its minimum and its before-VAT amount, and its own amount is said by
 * `amounts_said` (amountSaid). An entry not found on the list (changed since): left out. Null with none left.
 */
export function nextTierSpokenFrom(
  tiers: readonly NextTier[],
  p: { list: Pick<PriceList, "currency" | "pricesIncludeTax" | "taxRateBp">; entries: readonly PriceListEntry[]; names: ReadonlyMap<string, string> },
  language: WordsLanguage, sales?: VatSettings,
): NextTierSpoken | null {
  const bySku = new Map(p.entries.map((e) => [e.sku, e]));
  const items: SpokenTierItem[] = [];
  for (const t of tiers) {
    const e = bySku.get(t.sku);
    if (!e) continue;
    const match = (list: readonly { minQty: number; priceMinor: number }[]) => list.find((x) => x.minQty === t.fromQty && beforeVat(x.priceMinor, p.list) === t.unitMinor);
    const one = e.oneTimeCharged ? match(e.oneTimeTiers) : undefined;
    const rec = !one && e.recurringCharged ? match(e.recurringTiers) : undefined;
    const tier = one ?? rec;
    if (!tier) continue;
    items.push({
      name: p.names.get(t.sku) ?? t.sku, fromQty: t.fromQty, unitsToReach: t.unitsToReach, amountMinor: amountSaid(tier.priceMinor, p.list, sales),
      ...(rec ? { period: e.recurringPeriod === "year" ? "year" as const : "month" as const } : {}),
    });
  }
  // The product is named when several have a tier, as in the chat line (judged on what the tool gave).
  return nextTierWords(items, p.list.currency, language, tiers.length > 1);
}

/** The buyer's market's live price list and the published catalog's plain names, then nextTierSpokenFrom. */
export async function loadNextTierSpoken(
  db: Db, a: { accountId: string; leadId: string; nextTier: unknown; language: WordsLanguage; sales?: VatSettings },
): Promise<NextTierSpoken | null> {
  const tiers = nextTierOf(a.nextTier);
  if (!tiers.length) return null;
  const [lead] = await db.select({ marketId: leads.marketId }).from(leads).where(and(eq(leads.id, a.leadId), eq(leads.accountId, a.accountId)));
  if (!lead) return null;
  const p = await pricingContext(db, a.accountId, lead.marketId);
  if (!p.priceList) return null;
  const names = new Map((p.catalog?.items ?? []).map((i) => [i.sku, i.plainName?.trim() || i.name]));
  return nextTierSpokenFrom(tiers, { list: p.priceList.list, entries: p.priceList.entries, names }, a.language, a.sales);
}

/**
 * A call's result with the tier in words: `next_tier` and `next_tier_facts` taken off (the figures never reach the
 * call model), `volume_price` added when there is a spoken tier. A result without them: as it is.
 */
export function withSpokenTier(forModel: Record<string, unknown>, spoken: Pick<NextTierSpoken, "facts"> | null): Record<string, unknown> {
  if (!("next_tier" in forModel) && !("next_tier_facts" in forModel)) return forModel;
  const rest = Object.fromEntries(Object.entries(forModel).filter(([k]) => k !== "next_tier" && k !== "next_tier_facts"));
  return spoken?.facts.length ? { ...rest, [VOLUME_PRICE_KEY]: [...spoken.facts] } : rest;
}
