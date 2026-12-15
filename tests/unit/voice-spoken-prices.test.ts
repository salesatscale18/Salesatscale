/**
 * Spoken prices on lean test calls (owner's live test call, 4 Dec 2026), pure:
 * 1. every amount said is before VAT and no VAT word is said (the VAT stays in the facts for a buyer who asks);
 * 2. the spoken quote is short: the set with quantities, the total today, the monthly total; no price per item;
 * 3. "too expensive": the default card's value case is its own answer move, the smaller first step a concession, so
 *    the concessions gate opens only after the value case (a discount or smaller-option request opens it at once; a
 *    seller's own card is followed as written).
 * Polar demo figures: 3 sensors at 590, 1 kitchen hub at 660 + 90 a month, 1 installation at 250: 2,680 today and 90
 * a month before VAT (3,162.40 and 106.20 with VAT 18%).
 */
import { describe, expect, it } from "vitest";
import { quoteSpokenText, type SpokenInput, type SpokenLine } from "@/lib/voice-guarded/quote-spoken";
import { framedQuoteForModel } from "@/lib/voice-guarded/quote-framing";
import { offerContract, readyQuoteContract, STEP_NAMES, cardNext } from "@/lib/voice-guarded/result-contract";
import { offerSpokenText } from "@/lib/voice-guarded/offer-spoken";
import { CALL_MOVES, callObjectionCard, STEP_KINDS } from "@/lib/voice-guarded/objection-card";
import { priceWithList, type EngineEntry, type EngineItem } from "@/lib/pricing/engine";
import { DEFAULT_PLAYS } from "@/lib/agent/core/plays";
import { TOO_EXPENSIVE_VALUE_FIRST } from "@/lib/sales-core";

const VAT_WORDS = /\bVAT\b|מע״מ|מע"מ/i;

const sensor: SpokenLine = { sku: "SNS-200", name: "Wireless fridge sensor", plainName: "wireless fridge sensor", qty: 3, recurring: false, unitMinor: 59_000, totalMinor: 177_000 };
const hubOne: SpokenLine = { sku: "GW-10", name: "Site gateway", plainName: "kitchen hub", qty: 1, recurring: false, unitMinor: 66_000, totalMinor: 66_000 };
const hubRec: SpokenLine = { sku: "GW-10", name: "Site gateway", plainName: "kitchen hub", qty: 1, recurring: true, unitMinor: 9_000, totalMinor: 9_000 };
const inst: SpokenLine = { sku: "INST-1", name: "Installation", plainName: "installation", qty: 1, recurring: false, unitMinor: 25_000, totalMinor: 25_000, service: true };

const polar: SpokenInput = {
  lines: [sensor, hubOne, hubRec, inst], currency: "ILS", pricesIncludeTax: false, taxRateBp: 1800, discountBp: 0,
  oneTimeTotalMinor: 316_240, recurringTotalMinor: 10_620, period: "month", deliveryBy: "by about 10 December", language: "en",
};
const short: SpokenInput = { ...polar, short: true, oneTimeTaxMinor: 48_240, recurringTaxMinor: 1_620 };

describe("the short spoken quote (lean test calls): the price logic", () => {
  it("the Polar demo: each main product's unit price, then the quantities, then a total per charge type, before VAT", () => {
    const s = quoteSpokenText(short);
    expect(s.sayInOrder).toEqual([
      "each wireless fridge sensor: five hundred and ninety shekels",
      "each kitchen hub: six hundred and sixty shekels, plus ninety shekels a month",
      "for three wireless fridge sensors, one kitchen hub and installation",
      "the one-time total: two thousand six hundred and eighty shekels",
      "the monthly total: ninety shekels a month",
    ]);
    expect(s.sayThis).toBe(
      "Each wireless fridge sensor is five hundred and ninety shekels and each kitchen hub is six hundred and sixty shekels, plus ninety shekels a month. For three wireless fridge sensors, one kitchen hub and installation, that's two thousand six hundred and eighty shekels one time and ninety shekels a month. Delivery by about 10 December. The exact figures are in the chat.",
    );
    expect(s.totals).toEqual(["two thousand six hundred and eighty shekels", "ninety shekels"]);
    expect(s.totalValues).toEqual([2680, 90]);
    // W4: the unit prices, and each line's price that is not a total (15 Dec 2026: a line price covers its item).
    expect(s.itemValues).toEqual([590, 660, 90, 1770, 250]);
    expect(s.orderLabel).toBe("the price logic: each main product's unit price, then the quantities, then each total");
  });

  it("main products only (no installation price), no line by line, no VAT word in what is said; the VAT stays in the facts", () => {
    const s = quoteSpokenText(short);
    for (const said of [...s.sayInOrder, s.sayThis, s.totalsSay, ...s.sayExactly]) {
      expect(said).not.toMatch(VAT_WORDS);
      expect(said).not.toMatch(/two hundred and fifty|three thousand|one hundred and six/);
    }
    expect(s.vat).toEqual({
      amounts_said: "before VAT", rate: "18%", one_time_total_including_vat: "three thousand one hundred and sixty-two shekels",
      monthly_total_including_vat: "one hundred and six shekels a month", mention: "only if the buyer asks about VAT",
    });
    // Each item's price stays for a later "how much is each one?".
    expect(s.linesSpoken.map((l) => l.unit_price_say)).toEqual(["five hundred and ninety shekels each, one time", "six hundred and sixty shekels, one time, plus ninety shekels a month", "two hundred and fifty shekels, one time"]);
    // An item price or the VAT total said later is still an amount from the quote.
    expect(s.allowed).toEqual(expect.arrayContaining(["two hundred and fifty shekels", "two thousand six hundred and eighty shekels", "three thousand one hundred and sixty-two shekels"]));
  });

  it("the model's create_quote result: say.parts the price logic, the VAT under facts.vat", () => {
    const s = quoteSpokenText(short);
    const forModel = framedQuoteForModel({ ok: true, status: "ready", quote: "Q-1001", totals: { total_today_including_vat: "₪3,162.40" }, price_basis: "Prices are before VAT; VAT 18% is added on the quote." }, s);
    const c = readyQuoteContract(forModel);
    expect(c.say).toEqual({ order: s.orderLabel, parts: s.sayInOrder, then: "one closing question" });
    expect(JSON.stringify(c.say)).not.toMatch(VAT_WORDS);
    expect(c.facts.vat).toEqual(s.vat);
    expect(c.facts.lines_basis).toBe("item prices and totals are before VAT");
  });

  it("the seller's order (ignored since 15 Dec 2026), a discount, a list that includes VAT, nothing monthly, only services, Hebrew", () => {
    // The short quote is presented by the text (lib/voice-guarded/present-price.ts): the seller's order does not steer it.
    expect(quoteSpokenText({ ...short, order: "totals_then_items" }).sayInOrder).toEqual(quoteSpokenText(short).sayInOrder);
    expect(quoteSpokenText({ ...short, order: "monthly_first" }).sayInOrder[0]).toBe("each wireless fridge sensor: five hundred and ninety shekels");
    expect(quoteSpokenText({ ...short, order: "monthly_first" }).sayThis).toBe(quoteSpokenText(short).sayThis);
    expect(quoteSpokenText({ ...short, discountBp: 500 }).sayInOrder[3]).toBe("with the discount, the one-time total: two thousand six hundred and eighty shekels");
    // Prices include VAT: the VAT is taken out of the unit prices and the totals said.
    const incl = quoteSpokenText({
      ...short, pricesIncludeTax: true, lines: [{ ...sensor, unitMinor: 69_620 }, hubOne, hubRec, inst], oneTimeTotalMinor: 316_240, oneTimeTaxMinor: 48_240,
    });
    expect(incl.totals[0]).toBe("two thousand six hundred and eighty shekels");
    expect(incl.sayInOrder[0]).toBe("each wireless fridge sensor: five hundred and ninety shekels");
    const once = quoteSpokenText({ ...short, lines: [sensor, hubOne, inst], recurringTotalMinor: 0, recurringTaxMinor: 0 });
    expect(once.sayInOrder).toEqual([
      "each wireless fridge sensor: five hundred and ninety shekels", "each kitchen hub: six hundred and sixty shekels",
      "for three wireless fridge sensors, one kitchen hub and installation", "the total: two thousand six hundred and eighty shekels",
    ]);
    const services = quoteSpokenText({ ...short, lines: [inst], oneTimeTotalMinor: 29_500, oneTimeTaxMinor: 4_500, recurringTotalMinor: 0, recurringTaxMinor: 0 });
    expect(services.sayInOrder[0]).toBe("each installation: two hundred and fifty shekels");
    const he = quoteSpokenText({ ...short, language: "he" });
    for (const said of [...he.sayInOrder, he.sayThis]) expect(said).not.toMatch(VAT_WORDS);
    expect(he.sayInOrder).toHaveLength(5);
  });

  it("without `short` (every call but a lean test call): the quote as before, item prices and VAT words", () => {
    const s = quoteSpokenText(polar);
    expect(s.sayThis).toContain("These prices are before VAT.");
    expect(s.sayThis).toContain("including VAT");
    expect(s.vat).toBeUndefined();
  });
});

describe("check_offer's offer, short (lean test calls)", () => {
  const items: EngineItem[] = [
    { sku: "SNS-200", name: "Wireless fridge sensor", unit: "device", kind: "product", active: true },
    { sku: "GW-10", name: "Site gateway", unit: "site", kind: "product", active: true },
    { sku: "INST-1", name: "Installation", unit: "site", kind: "service", active: true },
  ];
  const entry = (e: Partial<EngineEntry> & { sku: string }): EngineEntry => ({
    oneTimeCharged: false, oneTimeMinor: null, oneTimeTiers: [], recurringCharged: false, recurringMinor: null, recurringPeriod: null, recurringTiers: [], customPricingFromQty: null, ...e,
  }) as EngineEntry;
  const priced = priceWithList({
    items, entries: [
      entry({ sku: "SNS-200", oneTimeCharged: true, oneTimeMinor: 59_000 }),
      entry({ sku: "GW-10", oneTimeCharged: true, oneTimeMinor: 66_000, recurringCharged: true, recurringMinor: 9_000, recurringPeriod: "month" }),
      entry({ sku: "INST-1", oneTimeCharged: true, oneTimeMinor: 25_000 }),
    ],
    priceList: { currency: "ILS", pricesIncludeTax: false, taxRateBp: 1800 },
    lines: [{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }], sites: 1, discountBp: 0, maxDiscountBp: 10_000,
    autoAdd: [{ kind: "auto_add", sku: "INST-1", whenAnyOf: ["GW-10"], qty: "sites", removable: true }] as never, removedByBuyer: [],
  });
  if (!priced.ok) throw new Error("not priced");
  const o = { record: { percentBp: 0, after: { todayMinor: 316_240, recurringMinor: 10_620 } }, plainNames: new Map([["SNS-200", "fridge sensor"], ["GW-10", "gateway"], ["INST-1", "installation"]]), language: "en" as const };

  it("the price logic of the new set before VAT, no VAT words; the offer's VAT figures stay in facts", () => {
    const s = offerSpokenText(priced, { ...o, short: true })!;
    expect(s.sayInOrder).toEqual([
      "each fridge sensor: five hundred and ninety shekels", "each gateway: six hundred and sixty shekels, plus ninety shekels a month",
      "for three fridge sensors, one gateway and installation", "the one-time total: two thousand six hundred and eighty shekels", "the monthly total: ninety shekels a month",
    ]);
    const forModel = { ok: true, offer: { offer_id: "OF-1", terms: "A smaller first step.", totals: { total_today_including_vat: "₪3,162.40", subtotal_before_vat: "₪2,680.00" } } };
    const c = offerContract(forModel, s);
    expect(JSON.stringify(c.say)).not.toMatch(VAT_WORDS);
    expect((c.facts.offer as { totals: unknown }).totals).toEqual(forModel.offer.totals);
  });

  it("without `short`: item by item as before", () => {
    expect(offerSpokenText(priced, o)!.sayInOrder.join(" ")).toContain("before VAT");
  });
});

describe("\"Too expensive\": the value case first (the default card on a call)", () => {
  const pb = (over: object = {}) => ({ plays: null, questionBudget: 3, callRole: null, objectionAttempts: 3, objections: [], ...over }) as never;
  const quote = { number: "Q-1001", status: "ready" as const };
  const card = (words: string, done: number[], playbook = pb()) => callObjectionCard({ play: "too_expensive", words, done, attempts: done.length, playbook, quote });

  it("move 2 is the value case only (an answer); the smaller first step is in move 4 (a concession)", () => {
    const c = card("just too expensive", [1]);
    expect(STEP_KINDS.too_expensive?.[1]).toBe("answer");
    expect(STEP_KINDS.too_expensive?.[3]).toBe("concession");
    expect(c.steps[1].move).toMatch(/^Make the value case for that kind\. .*what the problem costs them, in their own numbers/);
    expect(c.steps[1].move).not.toMatch(/smaller_start|check_offer/);
    expect(c.steps[3].move).toMatch(/^Only if they still object after the value case: offer a smaller first step .*smaller_start.*a discount only as a trade/);
    expect(c.steps).toHaveLength(DEFAULT_PLAYS.too_expensive.do.length);
    expect(Object.keys(CALL_MOVES.too_expensive ?? {})).toEqual(["2", "4"]);
    expect(c.steps[1].when).toBe("Once you know which kind it is, or when the buyer only repeats that it is too expensive.");
    expect(c.steps[3].when).toMatch(/^The buyer still objects after the value case/);
    expect(STEP_NAMES.too_expensive?.[1]).toBe("the value case: the price against what the problem costs them");
  });

  it("an unclear kind (\"just too expensive\"): after understanding only, concessions are closed (no check_offer yet)", () => {
    const c = card("just too expensive", [1]);
    expect(c.concessions_open).toBe(false);
    expect(c.price_offer).toBe("The price offer is not available yet (first understand and answer the concern).");
    const { next, closed } = cardNext(c, "too_expensive");
    expect(next).toEqual(["the value case: the price against what the problem costs them (step 2)", "ask if anything else is in the way (step 3)"]);
    expect(closed).toEqual({ schedule_follow_up: "after understanding the concern", request_callback: "after understanding the concern" });
  });

  it("once the value case was made and the buyer still objects: concessions open, check_offer allowed", () => {
    const c = card("still too expensive", [1, 2]);
    expect(c.concessions_open).toBe(true);
    expect(c.price_offer).toMatch(/^You may now call check_offer for Q-1001/);
    expect(cardNext(c, "too_expensive").next).toContain("if they still object: a smaller first step or a discount as a trade (check_offer) (step 4)");
  });

  it("the buyer asks for a discount or a smaller option: open at once (the trade path)", () => {
    for (const words of ["can you give me a discount?", "could we start smaller?", "is there a smaller package?"]) {
      expect(card(words, [1]).concessions_open, words).toBe(true);
      expect(card(words, []).concessions_open, words).toBe(true);
    }
  });

  it("over budget or another offer: the value case still comes first (the kind-specific words are in move 2)", () => {
    expect(card("it's over my budget", [1]).concessions_open).toBe(false);
    expect(card("the other company is cheaper", [1]).concessions_open).toBe(true); // "cheaper" asks for a lower price
    expect(card("another company offered less", [1]).concessions_open).toBe(false);
    expect(card("it's over my budget", [1]).steps[1].move).toMatch(/over their budget/);
    expect(card("another company offered less", [1]).steps[1].move).toMatch(/Another offer: say what this price includes that the other may not/);
  });

  it("a seller's own card is followed as written: no call wording of its moves, no kinds, no gate", () => {
    const own = pb({ plays: { too_expensive: { own: { when: "w", do: ["Offer our starter kit (check_offer smaller_start).", "Explain the savings."], example: "e", notThis: "n" } } } });
    const c = card("just too expensive", [], own);
    expect(c.steps.map((s) => s.move)).toEqual(["Offer our starter kit (check_offer smaller_start).", "Explain the savings."]);
    expect(c.concessions_open).toBeUndefined();
    expect(c.steps.every((s) => s.kind === undefined)).toBe(true);
  });

  it("the shared rule states the default order (channel-neutral description)", () => {
    expect(TOO_EXPENSIVE_VALUE_FIRST.key).toBe("too_expensive_value_first");
    expect(TOO_EXPENSIVE_VALUE_FIRST.text).toMatch(/value case.*Only if they still object after that, a smaller first step or a discount as a trade/);
  });
});
