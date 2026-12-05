/**
 * check_offer's offer, spoken as a quote is (voice TEST calls, the result contract; live Gemini, 3 Dec 2026): the
 * tool's result gives the offer's lines as SKUs and quantities and its totals, but no item prices, so the model worked
 * an amount out itself ("one thousand six hundred and eighty shekels before VAT" for 2,680). The offer's own lines are
 * priced again here exactly as check_offer priced them (lib/agent/offers.ts: the same price list, catalog, sites,
 * discount and removed lines), and said as create_quote's are (lib/voice-guarded/quote-spoken.ts quoteSpokenText):
 * each item by its plain name with its quantity and unit price, "these prices are before VAT", then the totals, in
 * the seller's order. Used only when the re-priced totals are the offer's own (else null: the result stays as the
 * tool gave it). No figure is computed for the model; nothing here reaches a buyer call.
 * `short` (lean test calls, owner 4 Dec 2026): said as the short quote is (quoteSpokenText short): the price logic
 * (each main product's unit price, the quantities, a total per charge type), before VAT and with no VAT words; the
 * offer's figures with VAT stay in facts.offer.totals.
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db/types";
import { leads } from "@/db/schema";
import type { OfferRecord } from "@/lib/agent/offer-records";
import type { QuoteOrder } from "@/lib/agent/quote-presentation";
import type { VatSettings } from "@/lib/sales-core/vat-words";
import { priceWithList, type EngineResult } from "@/lib/pricing/engine";
import { catalogAutoAdd, engineItems, enginePriceList, pricingContext } from "@/lib/quotes/pricing";
import type { WordsLanguage } from "./money-words";
import { quoteSpokenText, type QuoteSpoken } from "./quote-spoken";

type Priced = Extract<EngineResult, { ok: true }>;

/**
 * The offer said item by item (pure): its priced lines, by plain name where the catalog has one. Null when the lines
 * are not all priced or the totals differ from the offer's own (`after`): then nothing is said from here.
 */
export function offerSpokenText(
  priced: Priced,
  o: { record: Pick<OfferRecord, "percentBp" | "after">; plainNames: ReadonlyMap<string, string>; language: WordsLanguage; order?: QuoteOrder; short?: boolean; sales?: VatSettings },
): QuoteSpoken | null {
  if (!priced.complete) return null;
  if (priced.oneTime.totalMinor !== o.record.after.todayMinor || priced.recurring.totalMinor !== o.record.after.recurringMinor) return null;
  return quoteSpokenText({
    lines: priced.lines.map((l) => ({
      sku: l.sku, name: l.name, plainName: o.plainNames.get(l.sku) ?? null, qty: l.qty, recurring: l.charge !== "one_time",
      unitMinor: l.unitPriceMinor, totalMinor: l.lineTotalMinor, ...(o.short && l.kind === "service" ? { service: true } : {}),
    })),
    currency: priced.currency, pricesIncludeTax: priced.pricesIncludeTax, taxRateBp: priced.taxRateBp, discountBp: o.record.percentBp,
    oneTimeTotalMinor: priced.oneTime.totalMinor, recurringTotalMinor: priced.recurring.totalMinor,
    period: priced.recurringPeriod === "year" ? "year" : "month", deliveryBy: null, language: o.language, ...(o.order ? { order: o.order } : {}),
    ...(o.short ? { short: true, oneTimeTaxMinor: priced.oneTime.taxMinor, recurringTaxMinor: priced.recurring.taxMinor } : {}),
    ...(o.sales ? { sales: o.sales } : {}),
  });
}

/**
 * The offer of a check_offer result (its binding record, which never reaches the model), priced again with the
 * buyer's market's live price list and the published catalog. Null when the price list or the catalog is not the one
 * the offer was made with, or the pricing does not match the offer.
 */
export async function loadOfferSpoken(
  db: Db, a: { accountId: string; leadId: string; record: OfferRecord; language: WordsLanguage; order?: QuoteOrder; short?: boolean; sales?: VatSettings },
): Promise<QuoteSpoken | null> {
  const [lead] = await db.select({ marketId: leads.marketId }).from(leads).where(and(eq(leads.id, a.leadId), eq(leads.accountId, a.accountId)));
  if (!lead) return null;
  const p = await pricingContext(db, a.accountId, lead.marketId);
  if (!p.catalog || !p.priceList || p.priceList.list.id !== a.record.priceListId || p.catalog.version.id !== a.record.catalogVersionId) return null;
  const priced = priceWithList({
    items: engineItems(p.catalog), entries: p.priceList.entries, priceList: enginePriceList(p.priceList.list), lines: a.record.lines,
    sites: a.record.sites, discountBp: a.record.percentBp, maxDiscountBp: 10_000, autoAdd: catalogAutoAdd(p.catalog), removedByBuyer: a.record.removedAutoAdd,
  });
  if (!priced.ok) return null;
  const plainNames = new Map(p.catalog.items.map((i) => [i.sku, i.plainName?.trim() || i.name]));
  return offerSpokenText(priced, {
    record: a.record, plainNames, language: a.language, ...(a.order ? { order: a.order } : {}), ...(a.short ? { short: true } : {}), ...(a.sales ? { sales: a.sales } : {}),
  });
}
