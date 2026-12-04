/**
 * Call wiring v2 (test calls; CALL_WIRING_V2_FOR_BUYER_CALLS, lib/voice/settings.ts), the owner's live test call of
 * 28 Nov 2026: "first mention how much each sensor costs a month and the one-off, and only then the totals; totals are
 * always at the end of the answer". The spoken quote of a test call, for ANY catalog:
 * - each quote line in the quote's order (lines of one SKU are one item: its one-time and recurring charge together):
 *   its quantity, plain name and unit price in words as it is charged ("at five hundred and ninety shekels each, one
 *   time", "at ninety shekels a month each", both when it has both; a free line is "free"; an auto-added line such as
 *   installation is named with its price like the others);
 * - "These prices are before VAT." once, when the quote card shows its lines before VAT (prices not including VAT);
 * - the totals LAST ("That's … today and … a month, including VAT"), then delivery and "the exact figures are in the chat".
 * More than MAX_FULL_ITEMS items: every item with its unit price, in shorter words; the totals are never dropped.
 * English and Hebrew (as say_this). Whole currency units in words (wholeMoneyWords), as the buyer calls' summary.
 *
 * The same data gives the model, on the create_quote result, each line's price as fixed phrases (`lines_spoken`, C2:
 * "how much is each sensor?" after the quote) and the amount phrases a framed reply may use (`say_exactly`, B3).
 * Buyer calls keep lib/voice-guarded/quote-summary.ts quoteSummaryText, unchanged.
 *
 * The SHORT spoken quote (`short`, lean test calls; owner, 4 Dec 2026): the price logic at a high level, not every
 * line and not the total alone: the unit price of each main priced product (no installation or small add-on), then the
 * quantities, then a total per charge type (one-time, monthly). Every amount BEFORE VAT and no VAT word at all (before
 * VAT is the norm; the details are on the quote card). The VAT figures stay as facts (`vat`) for a buyer who asks, and
 * each item's price stays in `linesSpoken` for a later "how much is each one?".
 */
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db/types";
import { catalogItems, quoteLines, quoteVersions, type SellerAccount } from "@/db/schema";
import { estimateDelivery } from "@/lib/delivery/eta";
import { deliveryPlanFor } from "@/lib/delivery/plan";
import { resolveMarket } from "@/lib/markets/service";
import { deliveryByPhrase } from "@/lib/agent/quote-message";
import { minorDigits, quantityWords, wholeMoneyWords, type WordsLanguage } from "./money-words";
import { EXACT_IN_CHAT, pluralName } from "./quote-summary";
import { beforeVat } from "./unit-prices";
import { DEFAULT_QUOTE_ORDER, quotePresentationOf, type QuoteOrder, type QuotePresentation } from "@/lib/agent/quote-presentation";

/**
 * Q (call wiring v2, test calls): "how we present a quote", the seller's setting on the agent version's playbook
 * (`playbook.quotePresentation`, read by lib/agent/quote-presentation.ts quotePresentationOf; absent: items then
 * totals, the order of the owner's 28 Nov call). The one place a call reads it. `order` builds say_this; `note`
 * (the seller's own words, at most 200 characters) goes on the quote result as data (seller_note, read_aloud false).
 */
export function quotePresentationForCall(playbook: object | null | undefined): QuotePresentation {
  return quotePresentationOf(playbook);
}

/** Above this many items, each is named with its unit price in shorter words. */
export const MAX_FULL_ITEMS = 4;

/** One stored quote line: its charge, unit price and line total (null: not priced). */
export type SpokenLine = {
  sku: string; name: string; plainName?: string | null; qty: number; recurring: boolean;
  unitMinor: number | null; totalMinor: number | null;
  /** A service (catalog kind): not a main product in the short quote; one of it is said by its name alone ("installation"). */
  service?: boolean;
};

export type SpokenInput = {
  lines: readonly SpokenLine[];
  currency: string;
  /** The quote card shows lines including VAT (prices include tax): no "before VAT". */
  pricesIncludeTax: boolean;
  taxRateBp: number;
  discountBp: number;
  oneTimeTotalMinor: number;
  recurringTotalMinor: number;
  period: "month" | "year";
  deliveryBy: string | null;
  language: WordsLanguage;
  /** Q: the seller's order (absent: DEFAULT_QUOTE_ORDER, items then totals). */
  order?: QuoteOrder;
  /**
   * The short spoken quote (lean test calls, 4 Dec 2026): the price logic (main products' unit prices, the quantities,
   * the totals), before VAT and with no VAT words. Needs the VAT in each total (`oneTimeTaxMinor`, `recurringTaxMinor`).
   */
  short?: boolean;
  oneTimeTaxMinor?: number;
  recurringTaxMinor?: number;
};

/** One line's prices as fixed phrases, for the model (C2). */
export type LineSpoken = { item: string; qty: number; unit_price_say: string; total_say: string };

export type QuoteSpoken = {
  /** The fixed spoken quote (say_this): items with their unit prices, then the totals. */
  sayThis: string;
  /** Each item's unit price and line total in words. */
  linesSpoken: LineSpoken[];
  /** "Item prices are before VAT; the totals include VAT." (null: the card shows lines including VAT, or no VAT). */
  linesBasis: string | null;
  /** Every amount phrase say_this uses, in its order (unit prices, then the totals). */
  sayExactly: string[];
  /** The totals' amount phrases (a framed reply must say each). */
  totals: string[];
  /**
   * The totals as one phrase ("… today and … a month, including VAT"; "" when there is nothing to pay): what the
   * corrective note after a mis-framed quote on an audio-out model gives (W1, lib/voice-guarded/quote-framing.ts).
   */
  totalsSay: string;
  /** Every amount phrase the result gives (say_exactly and each line's total). */
  allowed: string[];
  /**
   * W1 (audio output): the values of `allowed` and of `totals`, in major units as the quote has them (9935.6, not
   * rounded): the check of an audio transcript compares amounts by value (lib/voice-guarded/quote-framing.ts
   * checkQuoteAmounts), since a transcript writes "₪9,936" or "five hundred fifty" for what was said right.
   */
  allowedValues: number[];
  totalValues: number[];
  /**
   * W4 (audio output): each item's unit price(s) by value, major units (not the line totals, not the totals); free
   * items and items said by their total only (several unit prices) have none. The check after the reply needs at
   * least one of them said when the seller's order has items (every order does).
   */
  itemValues: number[];
  /**
   * Results as data (owner, 1 Dec 2026; test calls): what to say, as ONE list in the seller's order (`say_in_order` on
   * the model's create_quote result): each item with its unit price, "these prices are before VAT" when the card shows
   * lines before VAT, and the totals, each a short labelled phrase with its fixed amount phrase as it is. Every
   * amount phrase of `totals` stands in it word for word (the reply checks are unchanged).
   */
  sayInOrder: string[];
  /** The order `sayInOrder` follows, as a short label ("items, then totals"). */
  orderLabel: string;
  /** The delivery phrase in the call's language ("by about 15 December"), or null when none is set. */
  deliveryBy: string | null;
  /**
   * The short quote only: the VAT as facts for a buyer who asks (the rate, and each total including VAT, in words);
   * never part of what is said.
   */
  vat?: Record<string, string>;
};

/** The order labels of `sayInOrder` (the order actually used: monthly_first with nothing monthly is items first). */
export const ORDER_LABEL: Readonly<Record<QuoteOrder, string>> = {
  items_then_totals: "items, then totals",
  totals_then_items: "totals, then items",
  monthly_first: "monthly total, then items, then the total today",
};

/** An item: the lines of one SKU (one-time and recurring together), in the quote's order. */
type Item = { sku: string; name: string; qty: number; oneUnit: number | null; recUnit: number | null; oneTotal: number | null; recTotal: number | null; one: boolean; rec: boolean; service: boolean };

const spokenName = (l: { name: string; plainName?: string | null }) => l.plainName?.trim() || l.name;
const capFirst = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

function items(lines: readonly SpokenLine[]): Item[] {
  const out = new Map<string, Item & { oneQty: number; recQty: number; oneUnits: Set<number | null>; recUnits: Set<number | null> }>();
  for (const l of lines) {
    const it = out.get(l.sku) ?? {
      sku: l.sku, name: spokenName(l), qty: 0, oneUnit: null, recUnit: null, oneTotal: null, recTotal: null, one: false, rec: false,
      oneQty: 0, recQty: 0, oneUnits: new Set(), recUnits: new Set(), service: false,
    };
    if (l.service) it.service = true;
    const add = (a: number | null, b: number | null) => (a === null && b === null ? null : (a ?? 0) + (b ?? 0));
    if (l.recurring) {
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
const isFree = (i: Item) => (i.oneTotal ?? 0) === 0 && (i.recTotal ?? 0) === 0 && (i.oneTotal !== null || i.recTotal !== null);

/** An item with its quantity in words ("three wireless fridge sensors"; a single service by its name alone in the short quote). */
function countWords(i: Item, he: boolean, short: boolean): string {
  if (short && i.service && i.qty === 1) return i.name;
  return he
    ? (i.qty === 1 ? i.name : `${i.qty === 2 ? "שתי" : quantityWords(i.qty, "he")} יחידות ${i.name}`)
    : `${quantityWords(i.qty, "en")} ${i.qty === 1 ? i.name : pluralName(i.name)}`;
}

/** The set in plain words: "a, b and c" ("א, ב וג"). */
function setWords(xs: readonly string[], he: boolean): string {
  if (xs.length < 2) return xs.join("");
  return he ? `${xs.slice(0, -1).join(", ")} ו${xs.at(-1)}` : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`;
}

/** The order labels of the short quote's `sayInOrder` (the price logic: unit prices, then quantities, then totals). */
export const SHORT_ORDER_LABEL: Readonly<Record<QuoteOrder, string>> = {
  items_then_totals: "the price logic: each main product's unit price, then the quantities, then each total",
  totals_then_items: "the totals, then the price logic: each main product's unit price, then the quantities",
  monthly_first: "the monthly total, then the price logic: each main product's unit price, then the quantities, then the one-time total",
};

/**
 * The main priced products of a quote (the short quote names their unit prices): items that are not a service, have a
 * price above zero and one unit price per charge. A quote with only services: its priced items.
 */
function mainProducts(all: readonly Item[]): Item[] {
  const priced = all.filter((i) => !isFree(i) && ((i.oneUnit ?? 0) > 0 || (i.recUnit ?? 0) > 0));
  const products = priced.filter((i) => !i.service);
  return products.length ? products : priced;
}

/**
 * The short spoken quote (lean test calls, owner 4 Dec 2026), on top of the full one (`full`: its lines_spoken and
 * allowed phrases stay, for a later question). The price logic at a high level, every amount BEFORE VAT and no VAT
 * word: the unit price of each main priced product (no installation or small add-on), then the quantities (the set in
 * plain words), then a total per charge type (one-time, monthly), in the seller's order. Short labelled phrases (data,
 * no template sentence): the model says them in its own words. The VAT stays as facts (`vat`).
 */
function shortQuoteSpoken(q: SpokenInput, all: readonly Item[], full: QuoteSpoken): QuoteSpoken {
  const lang = q.language;
  const he = lang === "he";
  const scale = 10 ** minorDigits(q.currency);
  const values = new Map<string, number>();
  const money = (m: number) => {
    const p = wholeMoneyWords(m, q.currency, lang);
    values.set(p, m / scale);
    return p;
  };
  const net = (m: number) => beforeVat(m, q);
  const perWord = q.period === "year" ? (he ? "לשנה" : "a year") : (he ? "לחודש" : "a month");
  // Before VAT: the total less its VAT (a list that includes VAT: the VAT taken out; else the total before it was added).
  const todayNet = q.oneTimeTotalMinor - (q.oneTimeTaxMinor ?? 0);
  const recNet = q.recurringTotalMinor - (q.recurringTaxMinor ?? 0);
  const recurring = q.recurringTotalMinor > 0 ? money(recNet) : null;
  const today = money(todayNet);
  const nothingToPay = q.oneTimeTotalMinor === 0 && !recurring;
  const oneTimePart = q.oneTimeTotalMinor > 0 || !recurring;
  const totals: string[] = [];
  if (!nothingToPay && oneTimePart) totals.push(today);
  if (recurring) totals.push(recurring);
  const discount = q.discountBp > 0;
  // 1. Each main product's unit price (before VAT), its one-time price and its fee per period.
  const main = mainProducts(all);
  const itemMinor: number[] = [];
  const unitEntries = main.map((i) => {
    const one = i.oneUnit !== null && i.oneUnit > 0 ? net(i.oneUnit) : null;
    const rec = i.recUnit !== null && i.recUnit > 0 ? net(i.recUnit) : null;
    for (const m of [one, rec]) if (m !== null) itemMinor.push(m);
    const price = [one !== null ? money(one) : "", rec !== null ? `${money(rec)} ${perWord}` : ""].filter(Boolean).join(he ? ", ועוד " : ", plus ");
    return he ? `כל ${i.name}: ${price}` : `each ${i.name}: ${price}`;
  });
  // 2. The quantities: the whole set in plain words (a single service by its name).
  const set = setWords(all.map((i) => countWords(i, he, true)), he);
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
  const order = q.order ?? DEFAULT_QUOTE_ORDER;
  const used: QuoteOrder = order === "totals_then_items" && !nothingToPay ? order : order === "monthly_first" && recurring && !nothingToPay ? order : "items_then_totals";
  const sayInOrder = used === "totals_then_items"
    ? firstWithDiscount([todayEntry, monthEntry, ...unitEntries, setEntry])
    : used === "monthly_first"
      ? firstWithDiscount([monthEntry, ...unitEntries, setEntry, todayEntry])
      : firstWithDiscount([...unitEntries, setEntry, ...(nothingToPay ? [freeEntry] : [todayEntry, monthEntry])]);
  // The fixed sentence (engine-side only: spoken on a text-output fallback), in the same order.
  const unitLine = unitEntries.length ? `${capFirst(setWords(unitEntries.map((e) => e.replace(/^(each|כל) ([^:]+): /, he ? "כל $2 עולה " : "each $2 is ")), he))}.` : "";
  const todayWords = he ? `${today} בתשלום חד-פעמי` : recurring ? `${today} one time` : today;
  const monthWords = recurring ? `${recurring} ${perWord}` : "";
  const totalsSay = nothingToPay ? "" : [oneTimePart ? todayWords : "", monthWords].filter(Boolean).join(he ? " ו" : " and ");
  const forSet = he ? `עבור ${set}` : `For ${set}`;
  const sum = nothingToPay ? (he ? "זה ללא עלות." : "That's free of charge.") : `${forSet}, ${discount ? (he ? "אחרי ההנחה, " : "with the discount, ") : ""}${he ? "זה" : "that's"} ${totalsSay}.`;
  const parts = used === "items_then_totals" ? [unitLine, sum] : [sum, unitLine];
  const tail = [q.deliveryBy ? (he ? `אספקה ${q.deliveryBy}.` : `Delivery ${q.deliveryBy}.`) : "", nothingToPay ? "" : EXACT_IN_CHAT[lang]];
  const sayThis = [...parts, ...tail].filter(Boolean).join(" ");
  // The VAT, as facts only (a buyer who asks): the rate and each total including VAT.
  const vatOn = q.taxRateBp > 0;
  const vat: Record<string, string> = vatOn
    ? {
      amounts_said: "before VAT",
      rate: `${q.taxRateBp / 100}%`,
      ...(oneTimePart && !nothingToPay ? { one_time_total_including_vat: money(q.oneTimeTotalMinor) } : {}),
      ...(recurring ? { [`${q.period === "year" ? "yearly" : "monthly"}_total_including_vat`]: `${money(q.recurringTotalMinor)} ${perWord}` } : {}),
      mention: "only if the buyer asks about VAT",
    }
    : { applies: "no VAT", mention: "only if the buyer asks about VAT" };
  const allowed = [...new Set([...full.allowed, ...values.keys()])];
  return {
    sayThis, linesSpoken: full.linesSpoken,
    linesBasis: vatOn ? (he ? "כל הסכומים לפני מע״מ" : "item prices and totals are before VAT") : null,
    sayExactly: [...new Set(sayInOrder.flatMap((e) => [...values.keys()].filter((p) => e.includes(p))))], totals, totalsSay, allowed,
    allowedValues: [...new Set([...full.allowedValues, ...values.values()])],
    totalValues: totals.map((p) => values.get(p)).filter((v): v is number => v !== undefined),
    // W4: the main products' unit prices are said (by value, major units).
    itemValues: [...new Set(itemMinor.map((m) => m / scale))],
    sayInOrder, orderLabel: SHORT_ORDER_LABEL[used], deliveryBy: q.deliveryBy, vat,
  };
}

/** The spoken quote of a test call (pure); `short`: the short quote of a lean test call (shortQuoteSpoken). */
export function quoteSpokenText(q: SpokenInput): QuoteSpoken {
  if (q.short) return shortQuoteSpoken(q, items(q.lines), quoteSpokenText({ ...q, short: false }));
  const lang = q.language;
  const he = lang === "he";
  const all = items(q.lines);
  const short = all.length > MAX_FULL_ITEMS;
  // Each phrase's value (major units), kept where the phrase is built (W1: the audio check compares by value).
  const scale = 10 ** minorDigits(q.currency);
  const valueOf = new Map<string, Set<number>>();
  const money = (m: number) => {
    const p = wholeMoneyWords(m, q.currency, lang);
    valueOf.set(p, (valueOf.get(p) ?? new Set<number>()).add(m / scale));
    return p;
  };
  const perWord = q.period === "year" ? (he ? "לשנה" : "a year") : (he ? "לחודש" : "a month");
  const phrases: string[] = [];
  const note = (p: string) => {
    if (!phrases.includes(p)) phrases.push(p);
    return p;
  };
  const linesSpoken: LineSpoken[] = [];
  const lineTotals: string[] = [];
  const said = all.map((i) => {
    const count = countWords(i, he, false);
    const each = i.qty > 1 ? (he ? " ליחידה" : " each") : "";
    const one = i.oneUnit !== null && i.oneUnit > 0 ? note(money(i.oneUnit)) : null;
    const rec = i.recUnit !== null && i.recUnit > 0 ? note(money(i.recUnit)) : null;
    const free = isFree(i);
    let price = "";
    let unitSay = "";
    if (free) {
      price = he ? " בחינם" : ", free";
      unitSay = he ? "בחינם" : "free";
    } else if (one && rec) {
      price = he
        ? `, ${one}${each} בתשלום חד-פעמי, ועוד ${rec} ${perWord}${each}`
        : short ? `, ${one}${each} plus ${rec} ${perWord}${each}` : ` at ${one}${each}, one time, plus ${rec} ${perWord}${each}`;
      unitSay = he ? `${one}${each} בתשלום חד-פעמי, ועוד ${rec} ${perWord}${each}` : `${one}${each}, one time, plus ${rec} ${perWord}${each}`;
    } else if (one) {
      price = he ? `, ${one}${each}${short ? "" : " בתשלום חד-פעמי"}` : short ? `, ${one}${each}` : ` at ${one}${each}, one time`;
      unitSay = he ? `${one}${each} בתשלום חד-פעמי` : `${one}${each}, one time`;
    } else if (rec) {
      price = he ? `, ${rec} ${perWord}${each}` : short ? `, ${rec} ${perWord}${each}` : ` at ${rec} ${perWord}${each}`;
      unitSay = he ? `${rec} ${perWord}${each}` : `${rec} ${perWord}${each}`;
    }
    // The line's total (before VAT as the card shows it), for the model only.
    const oneT = i.oneTotal !== null && i.oneTotal > 0 ? money(i.oneTotal) : null;
    const recT = i.recTotal !== null && i.recTotal > 0 ? money(i.recTotal) : null;
    for (const p of [oneT, recT]) if (p && !lineTotals.includes(p)) lineTotals.push(p);
    const totalSay = free ? unitSay
      : oneT && recT ? (he ? `${oneT} בתשלום חד-פעמי, ועוד ${recT} ${perWord}` : `${oneT} one time, plus ${recT} ${perWord}`)
        : oneT ? (he ? `${oneT} בתשלום חד-פעמי` : `${oneT}, one time`) : recT ? `${recT} ${perWord}` : "";
    if (unitSay || totalSay) linesSpoken.push({ item: i.name, qty: i.qty, unit_price_say: unitSay, total_say: totalSay });
    return `${count}${price}`;
  });
  const join = (xs: string[]) => {
    if (xs.length < 2) return xs.join("");
    if (he) return `${xs.slice(0, -1).join("; ")}; ו${xs.at(-1)}`;
    return xs.length === 2 ? `${xs[0]}, and ${xs[1]}` : `${xs.slice(0, -1).join("; ")}; and ${xs.at(-1)}`;
  };
  const vat = q.taxRateBp > 0;
  const beforeVat = vat && !q.pricesIncludeTax && phrases.length > 0;
  const recurring = q.recurringTotalMinor > 0 ? money(q.recurringTotalMinor) : null;
  const today = money(q.oneTimeTotalMinor);
  const nothingToPay = q.oneTimeTotalMinor === 0 && !recurring;
  const totals: string[] = [];
  if (!nothingToPay && (q.oneTimeTotalMinor > 0 || !recurring)) totals.push(note(today));
  if (recurring) totals.push(note(recurring));
  const discount = q.discountBp > 0;
  // Q: the order the seller set ("how we present a quote"; quotePresentationForCall). Every order says the same items,
  // amounts, delivery and "exact figures in the chat"; only where the totals go changes.
  const order = q.order ?? DEFAULT_QUOTE_ORDER;
  const oneTimePart = q.oneTimeTotalMinor > 0 || !recurring;
  const incl = vat ? (he ? ", כולל מע״מ" : ", including VAT") : "";
  const itemsLine = he ? `${join(said)}.` : `${capFirst(join(said))}.`;
  const vatLine = beforeVat ? (he ? "המחירים ליחידה לפני מע״מ." : short ? "Prices before VAT." : "These prices are before VAT.") : "";
  const tail = [q.deliveryBy ? (he ? `אספקה ${q.deliveryBy}.` : `Delivery ${q.deliveryBy}.`) : "", nothingToPay ? "" : EXACT_IN_CHAT[lang]];
  const todayWords = he ? `${today} היום` : `${today} today`;
  const monthWords = recurring ? (he ? `${recurring} ${perWord}` : `${recurring} ${perWord}`) : "";
  const thats = he ? `${discount ? "אחרי ההנחה, " : ""}זה` : discount ? "With the discount, that's" : "That's";
  const free = he ? "זה ללא עלות." : "That's free of charge.";
  const totalsSay = nothingToPay ? "" : `${[oneTimePart ? todayWords : "", monthWords].filter(Boolean).join(he ? " ו" : " and ")}${incl}`;
  const sum = nothingToPay ? free : `${thats} ${totalsSay}.`;
  // Results as data: the same content as one ordered list of short labelled phrases (no sentence to read out).
  const discountWords = discount ? (he ? "אחרי ההנחה, " : "with the discount, ") : "";
  const todayEntry = oneTimePart && !nothingToPay ? (he ? `סך הכול היום: ${today}${incl}` : `the total today: ${today}${incl}`) : null;
  const monthEntry = recurring
    ? (he ? `סך הכול ${perWord}: ${recurring} ${perWord}${incl}` : `the ${q.period === "year" ? "yearly" : "monthly"} total: ${recurring} ${perWord}${incl}`)
    : null;
  const vatEntry = beforeVat ? (he ? "המחירים ליחידה לפני מע״מ" : "these prices are before VAT") : null;
  const freeEntry = he ? "ללא עלות" : "free of charge";
  const firstWithDiscount = (xs: (string | null)[]) => {
    const out = xs.filter((x): x is string => !!x);
    const at = out.findIndex((x) => x === todayEntry || x === monthEntry);
    if (discountWords && at >= 0) out[at] = `${discountWords}${out[at]}`;
    return out;
  };
  const used: QuoteOrder = order === "totals_then_items" && !nothingToPay ? order : order === "monthly_first" && recurring && !nothingToPay ? order : "items_then_totals";
  const sayInOrder = used === "totals_then_items"
    ? firstWithDiscount([todayEntry, monthEntry, ...said, vatEntry])
    : used === "monthly_first"
      ? firstWithDiscount([monthEntry, ...said, vatEntry, todayEntry])
      : firstWithDiscount([...said, vatEntry, ...(nothingToPay ? [freeEntry] : [todayEntry, monthEntry])]);
  let parts: string[];
  if (order === "totals_then_items" && !nothingToPay) {
    parts = [sum, he ? `פירוט: ${itemsLine}` : `Item by item: ${join(said)}.`, vatLine];
  } else if (order === "monthly_first" && recurring && !nothingToPay) {
    // The monthly total first, then the items, then what is paid today.
    const monthly = he ? `${discount ? "אחרי ההנחה, " : ""}זה ${monthWords}${incl}.` : `${discount ? "With the discount, that's" : "That's"} ${monthWords}${incl}.`;
    const todayLine = oneTimePart ? (he ? `ובתשלום חד-פעמי, ${todayWords}${incl}.` : `And ${todayWords}${incl}, one time.`) : "";
    parts = [monthly, he ? `פירוט: ${itemsLine}` : `Item by item: ${join(said)}.`, vatLine, todayLine];
  } else {
    parts = [itemsLine, vatLine, sum];
  }
  const text = [...parts, ...tail].filter(Boolean).join(" ");
  const linesBasis = beforeVat
    ? (he ? "המחירים של הפריטים לפני מע״מ; הסכומים הכוללים כוללים מע״מ." : "Item prices are before VAT; the totals include VAT.")
    : null;
  const allowed = [...new Set([...phrases, ...lineTotals])];
  const values = (ps: string[]) => [...new Set(ps.flatMap((p) => [...(valueOf.get(p) ?? [])]))];
  const itemValues = [...new Set(all.filter((i) => !isFree(i)).flatMap((i) => [i.oneUnit, i.recUnit]).filter((m): m is number => m !== null && m > 0).map((m) => m / scale))];
  return {
    sayThis: text, linesSpoken, linesBasis, sayExactly: phrases, totals, totalsSay, allowed, allowedValues: values(allowed), totalValues: values(totals), itemValues,
    sayInOrder, orderLabel: ORDER_LABEL[used], deliveryBy: q.deliveryBy,
  };
}

/**
 * The spoken quote of a stored quote version (its lines in their order, unit prices and totals), with the delivery
 * phrase as create_quote works it out. Null when the version is not found.
 */
export async function loadQuoteSpoken(
  db: Db, a: { account: SellerAccount; quoteId: string; version: number; language: WordsLanguage; now?: Date; order?: QuoteOrder; short?: boolean },
): Promise<QuoteSpoken | null> {
  const accountId = a.account.id;
  const [v] = await db.select().from(quoteVersions)
    .where(and(eq(quoteVersions.accountId, accountId), eq(quoteVersions.quoteId, a.quoteId), eq(quoteVersions.version, a.version)));
  if (!v) return null;
  const rows = await db.select().from(quoteLines).where(and(eq(quoteLines.accountId, accountId), eq(quoteLines.quoteVersionId, v.id))).orderBy(asc(quoteLines.sortOrder));
  const ids = [...new Set(rows.map((l) => l.catalogItemId).filter((x): x is string => !!x))];
  const found = ids.length
    ? await db.select({ id: catalogItems.id, plainName: catalogItems.plainName, kind: catalogItems.kind }).from(catalogItems)
      .where(and(eq(catalogItems.accountId, accountId), inArray(catalogItems.id, ids)))
    : [];
  const plainOf = new Map(found.map((i) => [i.id, i.plainName]));
  const serviceIds = new Set(found.filter((i) => i.kind === "service").map((i) => i.id));
  let deliveryBy: string | null = null;
  try {
    const market = await resolveMarket(db, accountId, v.marketId);
    const plan = market ? deliveryPlanFor(a.account, market) : null;
    if (plan) deliveryBy = deliveryByPhrase(estimateDelivery({ ...plan, from: a.now ?? new Date() }).latest, a.language);
  } catch {
    deliveryBy = null;
  }
  return quoteSpokenText({
    lines: rows.map((l) => ({
      sku: l.sku, name: l.name, plainName: l.catalogItemId ? plainOf.get(l.catalogItemId) ?? null : null, qty: l.qty, recurring: l.chargeType !== "one_time",
      unitMinor: l.unitPriceMinor, totalMinor: l.lineTotalMinor, ...(l.catalogItemId && serviceIds.has(l.catalogItemId) ? { service: true } : {}),
    })),
    currency: v.currency, pricesIncludeTax: v.pricesIncludeTax, taxRateBp: v.taxRateBp, discountBp: v.discountBp,
    oneTimeTotalMinor: v.oneTimeTotalMinor, recurringTotalMinor: v.recurringTotalMinor,
    period: v.recurringPeriod === "year" ? "year" : "month", deliveryBy, language: a.language, ...(a.order ? { order: a.order } : {}),
    ...(a.short ? { short: true, oneTimeTaxMinor: v.oneTimeTaxMinor, recurringTaxMinor: v.recurringTaxMinor } : {}),
  });
}
