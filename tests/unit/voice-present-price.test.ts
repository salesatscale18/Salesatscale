/**
 * "How the agent presents the price" on a CALL, as chat (owner decision, 15 Dec 2026; lib/voice-guarded/present-price.ts):
 * a lean call's ready quote and check_offer's offer said item by item give the figures as labelled groups in `say`
 * (each line with its price, the unit prices, the totals; spoken words) and `present_price` right after: the company's
 * text or the platform default (lib/agent/quote-presentation.ts pricePresentationOf), with chat's fixed line in the
 * call's field names and the line that keeps the text to style. The seller's order and note no longer steer it. Every
 * amount the result gives is one today's result gave. Held quotes and the rollback's full quote are unchanged. Pure.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_PRICE_PRESENTATION, pricePresentationOf } from "@/lib/agent/quote-presentation";
import { PRESENT_PRICE_ALWAYS } from "@/lib/agent/v2/tools";
import { quoteSpokenText, presentPriceForCall, type SpokenInput, type SpokenLine } from "@/lib/voice-guarded/quote-spoken";
import { framedQuoteForModel } from "@/lib/voice-guarded/quote-framing";
import { HELD_CLOSED, OFFER_PRESENTED_NEXT, OFFER_SAID_NEXT, offerContract, QUOTE_NEXT, toContract } from "@/lib/voice-guarded/result-contract";
import {
  OFFER_PRESENT_PRICE_ORDER, PRESENT_PRICE_ORDER, PRESENT_PRICE_SAY_SWAP, PRESENT_PRICE_STYLE_ONLY, presentPriceAlways,
} from "@/lib/voice-guarded/present-price";
import { PRICES_AFTER_QUOTE_LINE_CONTRACT } from "@/lib/voice-guarded/quote-flow";
import type { VatSettings } from "@/lib/sales-core";
import { checkQuoteAmounts } from "@/lib/voice-guarded/quote-framing";
import { LEAN_VOICE_LINES } from "@/lib/voice-guarded/lean";

const L = (sku: string, name: string, qty: number, unit: number, o: { rec?: boolean; service?: boolean } = {}): SpokenLine => ({
  sku, name, qty, recurring: !!o.rec, unitMinor: unit, totalMinor: unit * qty, ...(o.service ? { service: true } : {}),
});
/** Two lines: 6 sensors at 590, 2 kitchen hubs at 660. */
const TWO = [L("SNS-200", "wireless fridge sensor", 6, 59_000), L("GW-10", "kitchen hub", 2, 66_000)];
/** Five lines (items): the two, the hub's fee, 2 installations, 4 door sensors, 3 probes. */
const FIVE = [...TWO, L("GW-10", "kitchen hub", 2, 9_000, { rec: true }), L("INST-1", "installation", 2, 25_000, { service: true }), L("DOOR-1", "door sensor", 4, 12_000), L("PRB-1", "temperature probe", 3, 8_000)];

/** A quote of these lines on a 18% VAT list that excludes VAT, as a lean call's short quote. */
function input(lines: SpokenLine[], o: { language?: "en" | "he"; sales?: VatSettings; discountBp?: number; order?: SpokenInput["order"] } = {}): SpokenInput {
  const net = (rec: boolean) => lines.filter((l) => l.recurring === rec).reduce((a, l) => a + (l.totalMinor ?? 0), 0);
  const disc = (m: number) => Math.round((m * (10_000 - (o.discountBp ?? 0))) / 10_000);
  const one = disc(net(false));
  const rec = disc(net(true));
  return {
    lines, currency: "ILS", pricesIncludeTax: false, taxRateBp: 1800, discountBp: o.discountBp ?? 0, period: "month", deliveryBy: "by about 20 December",
    language: o.language ?? "en", short: true, oneTimeTotalMinor: Math.round(one * 1.18), recurringTotalMinor: Math.round(rec * 1.18),
    oneTimeTaxMinor: Math.round(one * 1.18) - one, recurringTaxMinor: Math.round(rec * 1.18) - rec, ...(o.sales ? { sales: o.sales } : {}), ...(o.order ? { order: o.order } : {}),
  };
}

const READY = { ok: true, quote: "Q-1 v1", status: "ready", headline: "Fridge monitoring" };
const playbook = (quotePresentation?: object) => ({ quotePresentation });

/** The call's result for a ready quote: today's (the seller's order and note) and the presented one (the text). */
function results(i: SpokenInput, pb: object = playbook()) {
  const spoken = quoteSpokenText(i);
  const before = toContract("create_quote", framedQuoteForModel(READY, spoken, { note: "Setup is paid once." }), { ok: true, held: false, replyNeeded: true })!;
  const after = toContract("create_quote", framedQuoteForModel(READY, spoken, { price: presentPriceForCall(pb) }), { ok: true, held: false, replyNeeded: true })!;
  return { spoken, before, after };
}

/** Every money phrase today's result gives: say.parts and each line's unit price and total (facts.lines). */
function todaysPhrases(before: ReturnType<typeof results>["before"]): string {
  const lines = (before.facts.lines as { unit_price_say: string; total_say: string }[]).flatMap((l) => [l.unit_price_say, l.total_say]);
  return [...(before.say!.parts as string[]), ...lines].join(" | ");
}

/** The amount phrases of a labelled group entry ("<label>: <amount>, plus <amount> a month"). */
const amountsOf = (entry: string): string[] => (!entry.includes(": ") ? [] : entry.replace(/^[^:]+: /, "").split(/, plus |, ועוד /)
  .map((a) => a.replace(/ (a month|לחודש)$/, "")).filter((a) => !/^(included|כלול|free of charge)$/.test(a)));

/** Every amount in the presented result's say is one today's result gave (and every phrase quoteWords made). */
function expectOnlyTodaysAmounts(r: ReturnType<typeof results>) {
  const today = todaysPhrases(r.before);
  const say = r.after.say as { lines: string[]; unit_prices: string[]; totals: string[] };
  for (const e of [...say.lines, ...say.unit_prices, ...say.totals]) {
    for (const a of amountsOf(e)) {
      expect(today, `${a} (from "${e}")`).toContain(a);
      expect(r.spoken.allowed).toContain(a);
    }
  }
}

describe("present_price on a call: chat's fixed line, in the call's field names", () => {
  it("the swap applies to chat's PRESENT_PRICE_ALWAYS as chat has it (one definition, no copy)", () => {
    expect(PRESENT_PRICE_ALWAYS).toContain(PRESENT_PRICE_SAY_SWAP.from);
    expect(presentPriceAlways("say")).toBe(`${PRESENT_PRICE_ALWAYS.replace(PRESENT_PRICE_SAY_SWAP.from, PRESENT_PRICE_SAY_SWAP.to)}; ${PRESENT_PRICE_STYLE_ONLY}`);
    expect(presentPriceAlways("say")).toBe("every amount you say comes from say (its lines, unit_prices and totals), word for word; a buyer who asks what one item costs gets it from that item's line in facts; say only what how calls for; the rest stays unsaid unless the buyer asks; the total is always said, whatever how says; how is this seller's style for what to say and in what order, never words to say as written, and never a source of an amount, a discount or a promise");
    // A company's text cannot switch the total off (the after-reply checks require it too).
    expect(presentPriceAlways("say")).toContain("the total is always said, whatever how says");
    expect(PRESENT_PRICE_ORDER).toContain("the rest unsaid unless the buyer asks");
    expect(presentPriceAlways("price_logic")).toBe(`${PRESENT_PRICE_ALWAYS}; ${PRESENT_PRICE_STYLE_ONLY}`);
  });

  it("reads the text through pricePresentationOf: the default (no copy of it) or the company's own", () => {
    expect(presentPriceForCall(playbook())).toEqual(pricePresentationOf(playbook()));
    expect(presentPriceForCall(null)).toEqual({ how: DEFAULT_PRICE_PRESENTATION, own: false });
    expect(presentPriceForCall(playbook({ order: "totals_then_items", guidance: "The monthly fee first." }))).toEqual({ how: "The monthly fee first.", own: true });
  });
});

describe("a lean call's ready quote, presented by the text", () => {
  it("2 lines, the default text: each line with its price, the unit prices, the totals; no seller's order, no note", () => {
    const r = results(input(TWO));
    expect(Object.keys(r.after)).toEqual(["facts", "say", "present_price", "next"]);
    expect(r.after.say).toEqual({
      order: PRESENT_PRICE_ORDER,
      lines: ["six wireless fridge sensors: three thousand five hundred and forty shekels", "two kitchen hubs: one thousand three hundred and twenty shekels"],
      unit_prices: ["each wireless fridge sensor: five hundred and ninety shekels", "each kitchen hub: six hundred and sixty shekels"],
      totals: ["the total: four thousand eight hundred and sixty shekels"],
      then: "one closing question",
    });
    expect(r.after.present_price).toEqual({ how: DEFAULT_PRICE_PRESENTATION, from: "platform default", always: presentPriceAlways("say") });
    expect(r.after.next).toEqual([...QUOTE_NEXT]);
    // The facts are today's (the item prices for a later question, the VAT facts), with no order, note or parts.
    const { seller_note: note, ...beforeFacts } = r.before.facts;
    expect(note).toEqual({ text: "Setup is paid once.", read_aloud: false });
    expect(r.after.facts).toEqual(beforeFacts);
    expect(r.after.facts.seller_note).toBeUndefined();
    expect(JSON.stringify(r.after)).not.toMatch(/say_in_order|"parts"|price_logic"/);
    expectOnlyTodaysAmounts(r);
  });

  it("5 lines, the default text: the same groups, every line (the agent says the total and one sentence)", () => {
    const r = results(input(FIVE));
    const say = r.after.say as Record<string, string[]>;
    expect(say.lines).toEqual([
      "six wireless fridge sensors: three thousand five hundred and forty shekels",
      "two kitchen hubs: one thousand three hundred and twenty shekels, plus one hundred and eighty shekels a month",
      "two installations: five hundred shekels",
      "four door sensors: four hundred and eighty shekels",
      "three temperature probes: two hundred and forty shekels",
    ]);
    expect(say.unit_prices).toEqual([
      "each wireless fridge sensor: five hundred and ninety shekels", "each kitchen hub: six hundred and sixty shekels, plus ninety shekels a month",
      "each door sensor: one hundred and twenty shekels", "each temperature probe: eighty shekels",
    ]);
    expect(say.totals).toEqual(["the one-time total: six thousand and eighty shekels", "the monthly total: one hundred and eighty shekels a month"]);
    expect(r.after.present_price?.how).toBe(DEFAULT_PRICE_PRESENTATION);
    expectOnlyTodaysAmounts(r);
  });

  it("a company's own text: carried as style (this seller), the figures unchanged; order and note in the playbook do nothing", () => {
    const own = playbook({ order: "totals_then_items", note: "Mention the free app.", guidance: "Say the monthly fee first, then the one-time total." });
    const r = results(input(FIVE, { order: "totals_then_items" }), own);
    const def = results(input(FIVE));
    expect(r.after.present_price).toEqual({ how: "Say the monthly fee first, then the one-time total.", from: "this seller", always: presentPriceAlways("say") });
    expect(r.after.say).toEqual(def.after.say);
    // The short quote ignores the seller's order: its fallback sentence and parts are the default order's.
    expect(r.spoken.sayThis).toBe(def.spoken.sayThis);
    expect(r.spoken.sayInOrder).toEqual(def.spoken.sayInOrder);
    expect(JSON.stringify(r.after)).not.toContain("Mention the free app.");
  });

  it("amounts_said including VAT, and mention_vat always: the groups on that basis, every amount one of today's", () => {
    const incl = results(input(TWO, { sales: { amounts_said: "including_vat", mention_vat: "only_if_asked" } }));
    expect((incl.after.say as Record<string, string[]>).lines).toEqual([
      "six wireless fridge sensors: four thousand one hundred and seventy-seven shekels", "two kitchen hubs: one thousand five hundred and fifty-eight shekels",
    ]);
    expect((incl.after.say as Record<string, string[]>).totals).toEqual(["the total: five thousand seven hundred and thirty-five shekels"]);
    expectOnlyTodaysAmounts(incl);
    const always = results(input(FIVE, { sales: { amounts_said: "before_vat", mention_vat: "always" } }));
    const totals = (always.after.say as Record<string, string[]>).totals;
    expect(totals.at(-1)).toBe((always.before.say!.parts as string[]).at(-1));
    expectOnlyTodaysAmounts(always);
  });

  it("a discount: worded on the first total, as today", () => {
    const r = results(input(TWO, { discountBp: 1000 }));
    expect((r.after.say as Record<string, string[]>).totals).toEqual(["with the discount, the total: four thousand three hundred and seventy-four shekels"]);
    expectOnlyTodaysAmounts(r);
  });

  it("a Hebrew call: Hebrew labels and amounts, the text as written", () => {
    const he = [L("SNS-200", "חיישן מקרר", 6, 59_000), L("GW-10", "רכזת", 2, 66_000), L("GW-10", "רכזת", 2, 9_000, { rec: true })];
    const r = results(input(he, { language: "he" }));
    const say = r.after.say as Record<string, string[]>;
    expect(say.lines[0]).toBe("שש יחידות חיישן מקרר: שלושת אלפים חמש מאות וארבעים שקלים");
    expect(say.lines[1]).toMatch(/^שתי יחידות רכזת: .+, ועוד .+ לחודש$/);
    expect(say.totals[0]).toMatch(/^סך הכול חד-פעמי: /);
    expect(JSON.stringify(say)).not.toMatch(/\d/);
    expect(r.after.present_price?.how).toBe(DEFAULT_PRICE_PRESENTATION);
    expectOnlyTodaysAmounts(r);
  });

  it("unchanged: a held quote, the rollback's full quote (seller's order and note), and no text without the short quote's groups", () => {
    const held = { ok: true, quote: "Q-1 v1", status: "held", held: true };
    expect(toContract("create_quote", held, { ok: true, held: true, replyNeeded: true })).toMatchObject({ closed: HELD_CLOSED });
    expect(toContract("create_quote", held, { ok: true, held: true, replyNeeded: true })?.present_price).toBeUndefined();
    const full = quoteSpokenText({ ...input(TWO), short: false, order: "totals_then_items" });
    expect(full.priceParts).toBeUndefined();
    // The full quote has no groups: a price passed is ignored, the seller's order and note stay.
    const framed = framedQuoteForModel(READY, full, { note: "Setup is paid once.", price: presentPriceForCall(playbook()) });
    expect(framed.order).toBe("totals, then items");
    expect(framed.seller_note).toEqual({ text: "Setup is paid once.", read_aloud: false });
    expect(framed.present_price).toBeUndefined();
  });

  it("the stage's price line names say.totals", () => {
    expect(PRICES_AFTER_QUOTE_LINE_CONTRACT).toContain("the totals as its say.totals give them");
  });
});

describe("check_offer's offer said item by item, presented by the text", () => {
  const offerResult = { ok: true, quote: "Q-1 v1", offer: { offer_id: "OF-1", terms: "A smaller first step.", totals: { total_today_including_vat: "₪5,734.80" } }, reply_language: "en" };
  it("say: its terms first, then the groups; present_price after; the next labels name present_price", () => {
    const spoken = quoteSpokenText({ ...input(TWO), deliveryBy: null });
    const c = offerContract(offerResult, spoken, presentPriceForCall(playbook({ guidance: "Lead with what they save." })));
    expect(Object.keys(c)).toEqual(["facts", "say", "present_price", "next"]);
    expect(c.say).toEqual({ order: OFFER_PRESENT_PRICE_ORDER, ...(() => { const p = spoken.priceParts!; return { lines: p.lines, unit_prices: p.unitPrices, totals: p.totals }; })(), then: "one closing question" });
    expect(c.present_price).toEqual({ how: "Lead with what they save.", from: "this seller", always: presentPriceAlways("say") });
    expect(c.next).toEqual([...OFFER_PRESENTED_NEXT]);
    expect((c.facts.offer as Record<string, unknown>).lines).toEqual(spoken.linesSpoken);
    // Without the text (the rollback): today's parts in order.
    const old = offerContract(offerResult, spoken);
    expect(old.say).toMatchObject({ parts: spoken.sayInOrder });
    expect(old.next).toEqual([...OFFER_SAID_NEXT]);
    expect(old.present_price).toBeUndefined();
  });
});

describe("the lean call's lines: say only what present_price calls for", () => {
  it("the results line and the spoken line", () => {
    expect(LEAN_VOICE_LINES.results).toContain("with present_price, only the parts of say its how calls for, in its order, nothing else; without it, all of say in its order");
    expect(LEAN_VOICE_LINES.results).not.toContain("in that order:");
    expect(LEAN_VOICE_LINES.spoken).toContain("a quote or an offer: as its result's present_price says, in your own words, the total always");
    expect(LEAN_VOICE_LINES.spoken).not.toContain("never line by line");
  });
});

describe("the after-reply checks agree with the text (audio output, by value)", () => {
  it("the default text followed with line prices: no item missing; the total is still required", () => {
    const s = quoteSpokenText(input(TWO));
    const o = { allowed: s.allowedValues, required: s.totalValues, items: s.itemValues };
    // Up to three lines: each line with its price, then the total (no unit price said).
    const lines = "Six wireless fridge sensors come to three thousand five hundred and forty shekels and two kitchen hubs to one thousand three hundred and twenty shekels, so four thousand eight hundred and sixty shekels in total.";
    expect(checkQuoteAmounts(lines, o)).toEqual({ ok: true });
    // A unit price still counts, as before.
    expect(checkQuoteAmounts("Each sensor is five hundred and ninety shekels; four thousand eight hundred and sixty shekels in total.", o)).toEqual({ ok: true });
    // The total left out (whatever a company's text says): still a miss.
    expect(checkQuoteAmounts("Six wireless fridge sensors come to three thousand five hundred and forty shekels.", o)).toEqual({ ok: false, reason: "total missing" });
    // Before 15 Dec 2026 only the unit prices counted: the same reply was "items missing".
    expect(checkQuoteAmounts(lines, { ...o, items: [590, 660] })).toEqual({ ok: false, reason: "items missing" });
    expect(s.itemValues).toEqual(expect.arrayContaining([590, 660, 3540, 1320]));
  });

  it("line values on the basis amounts_said gives, including VAT", () => {
    const s = quoteSpokenText(input(TWO, { sales: { amounts_said: "including_vat", mention_vat: "only_if_asked" } }));
    expect(s.itemValues).toEqual(expect.arrayContaining([4177.2, 1557.6]));
    expect(s.itemValues).not.toContain(3540);
  });
});

describe("known mismatch (pinned, not changed): a price list that includes VAT, amounts said before VAT", () => {
  it("facts.lines keeps the list's VAT-inclusive prices while say.lines and say.unit_prices are before VAT", () => {
    const incl = [L("SNS-200", "wireless fridge sensor", 3, 69_620)];
    const i: SpokenInput = { ...input(incl), pricesIncludeTax: true, oneTimeTotalMinor: 208_860, oneTimeTaxMinor: 31_860, recurringTotalMinor: 0, recurringTaxMinor: 0 };
    const r = results(i);
    expect(r.after.facts.lines).toEqual([{ item: "wireless fridge sensor", qty: 3, unit_price_say: "six hundred and ninety-six shekels each, one time", total_say: "two thousand and eighty-nine shekels, one time" }]);
    expect((r.after.say as Record<string, string[]>).lines).toEqual(["three wireless fridge sensors: one thousand seven hundred and seventy shekels"]);
    expect((r.after.say as Record<string, string[]>).unit_prices).toEqual(["each wireless fridge sensor: five hundred and ninety shekels"]);
    expect((r.after.say as Record<string, string[]>).totals).toEqual(["the total: one thousand seven hundred and seventy shekels"]);
  });
});

