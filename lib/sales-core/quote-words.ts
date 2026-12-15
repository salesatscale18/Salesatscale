/**
 * A quote said as its price logic (owner, 4 Dec 2026; first on lean voice test calls, lib/voice-guarded/quote-spoken.ts
 * short quote and check_offer's offer): not every line and not the total alone, but
 * 1. the unit price of each main priced product (products, not services or zero-price items; a quote with only
 *    services: its priced items), its one-time price and its fee per period;
 * 2. the quantities: the whole set in plain words (a single service by its name alone);
 * 3. a total per charge type (one-time, monthly or yearly);
 * in the seller's order ("how we present a quote": items then totals, totals first, monthly first), with the discount
 * worded on the first total. Every amount BEFORE VAT (a price list that includes VAT: the VAT taken out) and no VAT
 * word in what is said; the VAT stays as facts (`vat`) for a buyer who asks. That is the default of the sales settings
 * (`sales`, Dec 2026): `amounts_said: including_vat` says every amount including VAT (unit prices: the VAT added when
 * the list excludes it, as they are when it includes it; totals: the quote's totals, which include the VAT in each),
 * the facts then giving each total before VAT; `mention_vat: always` adds one last part that states the basis
 * (lib/sales-core/vat-words.ts vatBasisPart).
 *
 * `priceParts` (Dec 2026, "How the agent presents the price"): the same figures as labelled groups with no order between
 * them (the order and the amount of detail then come from the company's text or the platform default, given next to
 * them by the channel): each item with its price for the quantity (`lines`, on the basis `amounts_said` gives), the
 * main products' unit prices, the quantities, and the totals (the discount worded on the first; with `mention_vat:
 * always`, the basis last). The same phrases `parts` uses, whatever the seller's order; `parts` is unchanged.
 *
 * Pure: no database, no engine, no React. Amounts and quantities are formatted by the caller (`money`, `count`): voice
 * passes words ("five hundred and ninety shekels"), chat may pass digits ("₪590"). The labels are English or Hebrew.
 */
import type { QuoteOrder } from "@/lib/agent/quote-presentation";
import { amountsIncludeVat, vatBasisPart, vatMentionFact, type VatSettings } from "./vat-words";

export type QuoteWordsLanguage = "en" | "he";

/** One quote line as this needs it (`name`: the name to say, e.g. the catalog's plain name). */
export type QuoteWordsLine = {
  sku: string;
  name: string;
  qty: number;
  charge: "one_time" | "recurring";
  /** Unit price in minor units, as the quote stores it (null: not priced). */
  unitMinor: number | null;
  /** Line total in minor units (null: not priced). */
  totalMinor: number | null;
  /** A service (catalog kind): not a main product. */
  service?: boolean;
};

/** An item: the lines of one SKU (one-time and recurring together), in the quote's order. */
export type QuoteItem = {
  sku: string; name: string; qty: number;
  oneUnit: number | null; recUnit: number | null; oneTotal: number | null; recTotal: number | null;
  one: boolean; rec: boolean; service: boolean;
};

/** An amount as before VAT (a list that includes VAT: the VAT taken out, rounded to the minor unit). */
export const beforeVat = (minor: number, list: { pricesIncludeTax: boolean; taxRateBp: number }): number =>
  list.pricesIncludeTax && list.taxRateBp > 0 ? Math.round((minor * 10_000) / (10_000 + list.taxRateBp)) : minor;

/**
 * An amount as including VAT (a list that excludes VAT: the VAT added, rounded to the minor unit; a list that includes
 * VAT, or no VAT: as it is). Never applied twice.
 */
export const includingVat = (minor: number, list: { pricesIncludeTax: boolean; taxRateBp: number }): number =>
  !list.pricesIncludeTax && list.taxRateBp > 0 ? Math.round((minor * (10_000 + list.taxRateBp)) / 10_000) : minor;

/** An amount of the list as said under `amounts_said` (before VAT, the default; or including VAT). */
export const amountSaid = (minor: number, list: { pricesIncludeTax: boolean; taxRateBp: number }, s?: VatSettings): number =>
  amountsIncludeVat(s) ? includingVat(minor, list) : beforeVat(minor, list);

/** The quote's lines as items, one per SKU in the quote's order. */
export function quoteItems(lines: readonly QuoteWordsLine[]): QuoteItem[] {
  const out = new Map<string, QuoteItem & { oneQty: number; recQty: number; oneUnits: Set<number | null>; recUnits: Set<number | null> }>();
  for (const l of lines) {
    const it = out.get(l.sku) ?? {
      sku: l.sku, name: l.name, qty: 0, oneUnit: null, recUnit: null, oneTotal: null, recTotal: null, one: false, rec: false,
      oneQty: 0, recQty: 0, oneUnits: new Set(), recUnits: new Set(), service: false,
    };
    if (l.service) it.service = true;
    const add = (a: number | null, b: number | null) => (a === null && b === null ? null : (a ?? 0) + (b ?? 0));
    if (l.charge === "recurring") {
      it.rec = true; it.recQty += l.qty; it.recUnits.add(l.unitMinor); it.recTotal = add(it.recTotal, l.totalMinor);
    } else {
      it.one = true; it.oneQty += l.qty; it.oneUnits.add(l.unitMinor); it.oneTotal = add(it.oneTotal, l.totalMinor);
    }
    out.set(l.sku, it);
  }
  return [...out.values()].map((it) => {
    // One unit price per charge; lines of one SKU at different unit prices are said by their total only.
    const unit = (s: Set<number | null>) => (s.size === 1 ? [...s][0] : null);
    return {
      sku: it.sku, name: it.name, qty: it.one ? it.oneQty : it.recQty, one: it.one, rec: it.rec, service: it.service,
      oneUnit: it.one ? unit(it.oneUnits) : null, recUnit: it.rec ? unit(it.recUnits) : null, oneTotal: it.oneTotal, recTotal: it.recTotal,
    };
  });
}

/** An item at no charge: every one of its prices is zero. */
export const isFreeItem = (i: QuoteItem): boolean => (i.oneTotal ?? 0) === 0 && (i.recTotal ?? 0) === 0 && (i.oneTotal !== null || i.recTotal !== null);

/**
 * The main priced products of a quote (their unit prices are said): items that are not a service, have a price above
 * zero and one unit price per charge. A quote with only services: its priced items.
 */
export function mainProducts(all: readonly QuoteItem[]): QuoteItem[] {
  const priced = all.filter((i) => !isFreeItem(i) && ((i.oneUnit ?? 0) > 0 || (i.recUnit ?? 0) > 0));
  const products = priced.filter((i) => !i.service);
  return products.length ? products : priced;
}

/** The set in plain words: "a, b and c" ("א, ב וג"). */
export function setWords(xs: readonly string[], he: boolean): string {
  if (xs.length < 2) return xs.join("");
  return he ? `${xs.slice(0, -1).join(", ")} ו${xs.at(-1)}` : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`;
}

/** The order labels of `parts` (the order actually used: monthly_first with nothing monthly is items first). */
export const QUOTE_WORDS_ORDER_LABEL: Readonly<Record<QuoteOrder, string>> = {
  items_then_totals: "the price logic: each main product's unit price, then the quantities, then each total",
  totals_then_items: "the totals, then the price logic: each main product's unit price, then the quantities",
  monthly_first: "the monthly total, then the price logic: each main product's unit price, then the quantities, then the one-time total",
};

export type QuoteWordsInput = {
  lines: readonly QuoteWordsLine[];
  /** The price list includes VAT (each unit price has the VAT taken out before it is said). */
  pricesIncludeTax: boolean;
  taxRateBp: number;
  discountBp: number;
  /** The totals as the quote has them (including VAT), and the VAT in each. */
  oneTimeTotalMinor: number;
  recurringTotalMinor: number;
  oneTimeTaxMinor?: number;
  recurringTaxMinor?: number;
  period: "month" | "year";
  language: QuoteWordsLanguage;
  /** The seller's order (absent: items then totals). */
  order?: QuoteOrder;
  /** An amount in minor units, as said ("five hundred and ninety shekels", "₪590"). */
  money: (minor: number) => string;
  /** An item with its quantity ("three wireless fridge sensors", "3 × sensor"); a single service is said by its name. */
  count: (qty: number, name: string) => string;
  /** The VAT settings (amounts_said, mention_vat; lib/sales-core/settings.ts). Absent: the defaults. */
  sales?: VatSettings;
};

/** The quote's figures as labelled groups, in no order between them (QuoteWords.priceParts). */
export type QuotePriceParts = {
  /** Each item with its price for the quantity ("<quantity>: <amount>", "…, plus <amount> a month"; "<item>: included" at no charge). */
  lines: string[];
  /** The main products' unit prices (the "each …" parts). */
  unitPrices: string[];
  /** The quantities (the "for …" part). */
  set: string;
  /** The totals (the discount worded on the first; "free of charge" when there is nothing to pay), then the basis part with mention_vat always. */
  totals: string[];
};

export type QuoteWords = {
  /** The order used (the seller's order where it applies), and its label. */
  order: QuoteOrder;
  orderLabel: string;
  /** What to say, as short labelled phrases in that order (the speaker says them in its own words). */
  parts: string[];
  /** The VAT as facts for a buyer who asks (the rate and each total including VAT); never said otherwise. */
  vat: Record<string, string>;
  /** The same as one fixed sentence, in the same order (no delivery or closing line). */
  sentence: string;
  /** The totals' amount phrases (one-time, then recurring), and both as one phrase ("" when nothing to pay). */
  totals: string[];
  totalsSay: string;
  nothingToPay: boolean;
  /** Every amount phrase made, in the order made, with its amount in minor units. */
  amounts: Map<string, number>;
  /** The main products' unit prices said (before VAT, or including VAT under `amounts_said: including_vat`; minor units). */
  unitMinors: number[];
  /** The same figures as labelled groups, in no order between them (each item's price for its quantity added). */
  priceParts: QuotePriceParts;
};

const capFirst = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** A quote said as its price logic (pure). */
export function quoteWords(q: QuoteWordsInput): QuoteWords {
  const he = q.language === "he";
  const all = quoteItems(q.lines);
  const amounts = new Map<string, number>();
  const money = (m: number) => {
    const p = q.money(m);
    amounts.set(p, m);
    return p;
  };
  // amounts_said: before VAT (the default) or including VAT; a market with no VAT says its amounts as they are.
  const incl = amountsIncludeVat(q.sales) && q.taxRateBp > 0;
  const net = (m: number) => amountSaid(m, q, incl ? q.sales : undefined);
  const perWord = q.period === "year" ? (he ? "לשנה" : "a year") : (he ? "לחודש" : "a month");
  // Before VAT: the total less its VAT (a list that includes VAT: the VAT taken out; else the total before it was added).
  const todayNet = q.oneTimeTotalMinor - (q.oneTimeTaxMinor ?? 0);
  const recNet = q.recurringTotalMinor - (q.recurringTaxMinor ?? 0);
  // Including VAT: the quote's totals as they are (they include the VAT in each).
  const recurring = q.recurringTotalMinor > 0 ? money(incl ? q.recurringTotalMinor : recNet) : null;
  const today = money(incl ? q.oneTimeTotalMinor : todayNet);
  const nothingToPay = q.oneTimeTotalMinor === 0 && !recurring;
  const oneTimePart = q.oneTimeTotalMinor > 0 || !recurring;
  const totals: string[] = [];
  if (!nothingToPay && oneTimePart) totals.push(today);
  if (recurring) totals.push(recurring);
  const discount = q.discountBp > 0;
  // 1. Each main product's unit price (before VAT), its one-time price and its fee per period.
  const unitMinors: number[] = [];
  const unitEntries = mainProducts(all).map((i) => {
    const one = i.oneUnit !== null && i.oneUnit > 0 ? net(i.oneUnit) : null;
    const rec = i.recUnit !== null && i.recUnit > 0 ? net(i.recUnit) : null;
    for (const m of [one, rec]) if (m !== null) unitMinors.push(m);
    const price = [one !== null ? money(one) : "", rec !== null ? `${money(rec)} ${perWord}` : ""].filter(Boolean).join(he ? ", ועוד " : ", plus ");
    return he ? `כל ${i.name}: ${price}` : `each ${i.name}: ${price}`;
  });
  // 2. The quantities: the whole set in plain words (a single service by its name).
  const set = setWords(all.map((i) => (i.service && i.qty === 1 ? i.name : q.count(i.qty, i.name))), he);
  const setEntry = he ? `עבור ${set}` : `for ${set}`;
  // 3. A total per charge type.
  const oneTimeLabel = recurring ? (he ? "סך הכול חד-פעמי" : "the one-time total") : (he ? "סך הכול" : "the total");
  const todayEntry = oneTimePart && !nothingToPay ? `${oneTimeLabel}: ${today}` : null;
  const monthEntry = recurring
    ? (he ? `סך הכול ${perWord}: ${recurring} ${perWord}` : `the ${q.period === "year" ? "yearly" : "monthly"} total: ${recurring} ${perWord}`)
    : null;
  const freeEntry = he ? "ללא עלות" : "free of charge";
  const discountWords = discount ? (he ? "אחרי ההנחה, " : "with the discount, ") : "";
  const firstWithDiscount = (xs: (string | null)[]) => {
    const out = xs.filter((x): x is string => !!x);
    const at = out.findIndex((x) => x === todayEntry || x === monthEntry);
    if (discountWords && at >= 0) out[at] = `${discountWords}${out[at]}`;
    return out;
  };
  const order = q.order ?? "items_then_totals";
  const used: QuoteOrder = order === "totals_then_items" && !nothingToPay ? order : order === "monthly_first" && recurring && !nothingToPay ? order : "items_then_totals";
  // mention_vat always: one short part that states the basis, last (once per quote; none with nothing to pay or no VAT).
  const basis = !nothingToPay && q.taxRateBp > 0 ? vatBasisPart(q.sales, q.language) : null;
  const ordered = used === "totals_then_items"
    ? firstWithDiscount([todayEntry, monthEntry, ...unitEntries, setEntry])
    : used === "monthly_first"
      ? firstWithDiscount([monthEntry, ...unitEntries, setEntry, todayEntry])
      : firstWithDiscount([...unitEntries, setEntry, ...(nothingToPay ? [freeEntry] : [todayEntry, monthEntry])]);
  const parts = basis ? [...ordered, basis] : ordered;
  // The labelled groups: each item with its price for the quantity (on the basis said, as a unit price is converted),
  // the unit prices, the quantities and the totals as the default order words them.
  const lines = all.map((i) => {
    const name = i.service && i.qty === 1 ? i.name : q.count(i.qty, i.name);
    if (isFreeItem(i)) return `${name}: ${he ? "כלול" : "included"}`;
    const price = [
      i.oneTotal !== null && i.oneTotal > 0 ? money(net(i.oneTotal)) : "",
      i.recTotal !== null && i.recTotal > 0 ? `${money(net(i.recTotal))} ${perWord}` : "",
    ].filter(Boolean).join(he ? ", ועוד " : ", plus ");
    return `${name}: ${price || (he ? "המחיר לפי המוכר" : "priced by the seller")}`;
  });
  const totalParts = nothingToPay ? [freeEntry] : firstWithDiscount([todayEntry, monthEntry]);
  const priceParts: QuotePriceParts = { lines, unitPrices: unitEntries, set: setEntry, totals: basis ? [...totalParts, basis] : totalParts };
  // The fixed sentence, in the same order.
  const unitLine = unitEntries.length ? `${capFirst(setWords(unitEntries.map((e) => e.replace(/^(each|כל) ([^:]+): /, he ? "כל $2 עולה " : "each $2 is ")), he))}.` : "";
  const todayWords = he ? `${today} בתשלום חד-פעמי` : recurring ? `${today} one time` : today;
  const monthWords = recurring ? `${recurring} ${perWord}` : "";
  const totalsSay = nothingToPay ? "" : [oneTimePart ? todayWords : "", monthWords].filter(Boolean).join(he ? " ו" : " and ");
  const forSet = he ? `עבור ${set}` : `For ${set}`;
  const sum = nothingToPay ? (he ? "זה ללא עלות." : "That's free of charge.") : `${forSet}, ${discount ? (he ? "אחרי ההנחה, " : "with the discount, ") : ""}${he ? "זה" : "that's"} ${totalsSay}.`;
  const sentence = [...(used === "items_then_totals" ? [unitLine, sum] : [sum, unitLine]), basis ? `${capFirst(basis)}.` : ""].filter(Boolean).join(" ");
  // The VAT, as facts (a buyer who asks): the rate and each total on the other basis (amounts said before VAT: each
  // total including VAT; said including VAT: each total before VAT), and when the VAT is mentioned.
  const periodKey = q.period === "year" ? "yearly" : "monthly";
  const vat: Record<string, string> = q.taxRateBp > 0
    ? incl
      ? {
        amounts_said: "including VAT",
        rate: `${q.taxRateBp / 100}%`,
        ...(oneTimePart && !nothingToPay ? { one_time_total_before_vat: money(todayNet) } : {}),
        ...(recurring ? { [`${periodKey}_total_before_vat`]: `${money(recNet)} ${perWord}` } : {}),
        mention: vatMentionFact(q.sales),
      }
      : {
        amounts_said: "before VAT",
        rate: `${q.taxRateBp / 100}%`,
        ...(oneTimePart && !nothingToPay ? { one_time_total_including_vat: money(q.oneTimeTotalMinor) } : {}),
        ...(recurring ? { [`${periodKey}_total_including_vat`]: `${money(q.recurringTotalMinor)} ${perWord}` } : {}),
        mention: vatMentionFact(q.sales),
      }
    : { applies: "no VAT", mention: "only if the buyer asks about VAT" };
  return { order: used, orderLabel: QUOTE_WORDS_ORDER_LABEL[used], parts, vat, sentence, totals, totalsSay, nothingToPay, amounts, unitMinors, priceParts };
}
