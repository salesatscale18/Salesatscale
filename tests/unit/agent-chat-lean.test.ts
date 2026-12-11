/**
 * Chat lean (4 Dec 2026): the V2 chat's stable prompt with the shared sales rules (lib/sales-core), the server's count
 * of the buyer's price questions and the step it opens (lib/agent/v2/price-ask.ts), unit prices before VAT, and the
 * "Too expensive" default card in the value-first order. Pure: no database, no model.
 */
import { describe, expect, it } from "vitest";
import type { DealFieldValue, PriceListEntry } from "@/db/schema";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { stableSystemPrompt } from "@/lib/agent/prompt";
import { DEFAULT_PLAYS } from "@/lib/agent/core/plays";
import { PRICE_ASKED_KEY } from "@/lib/agent/core/facts";
import { chatStablePromptV2, ownObjectionCards, stableSystemPromptV2, turnContextV2, CHAT_NO_ANSWER_CARD, CHAT_PRICE_EARLY_HEAD, CHAT_PRICES_LINE } from "@/lib/agent/v2/prompt";
import { CARD_STEP_WHEN, cardOrder, withMethod } from "@/lib/agent/v2/card-steps";
import { chatPriceAsks, chatPriceNext, chatPriceStep, priceQuestionBlock, recordThisLine, unitPricesOf, volumeAskOf, CHAT_PRICE_NEXT, PRICE_VAT_LINE } from "@/lib/agent/v2/price-ask";
import { quoteNext } from "@/lib/agent/v2/turn";
import { quotePriceLogic } from "@/lib/agent/v2/price-logic";
import { totalsBeforeVat, v2ResultForModel, VAT_MENTION } from "@/lib/agent/v2/tools";
import { OBJECTION_ALREADY_SAVED, TurnObjectionSaves } from "@/lib/agent/v2/objection-once";
import { amountBeforeVat, BEFORE_VAT_KEY, beforeVatFigures, minorOf, moneyIn, textBeforeVat } from "@/lib/agent/v2/vat-view";
import { NO_DONE } from "@/lib/agent/v2/stage";
import { NO_STAGE_FACTS } from "@/lib/agent/core/stage";
import { leanStable } from "@/lib/voice-guarded/lean";
import { CALL_MOVES, CALL_MOVES_WHEN } from "@/lib/voice-guarded/objection-card";
import { CALLBACK_WHEN_STUCK, PRICE_ASKED_AGAIN, PRICE_BEFORE_QUOTE, ruleLine, TOO_EXPENSIVE_VALUE_FIRST } from "@/lib/sales-core";
import { REALISTIC } from "./agent-lean-prompt.test";

const seller = { tradeName: "Acme", currency: "ILS", languages: ["en", "he"] };
const pb = defaultPlaybook("Acme", 500);

describe("chat lean: the V2 chat's stable prompt", () => {
  const chat = chatStablePromptV2(REALISTIC, seller);

  // The two seller sections of owner, 10 Dec 2026, as rendered for REALISTIC (price_early facts; too_expensive and
  // proof facts): "Price asked early" under CHAT_PRICE_EARLY_HEAD in "## Sales plays", and "## This seller's own
  // objection cards" at the end.
  const priceEarlyBlock = chat.slice(chat.indexOf(CHAT_PRICE_EARLY_HEAD), chat.indexOf("- Buyer wants more or less than they need"));
  const ownCards = ownObjectionCards(REALISTIC);
  /** REALISTIC with the edits behind those two sections removed (price_early, too_expensive, proof): the prompt before 10 Dec. */
  const { price_early: _pe, too_expensive: _te, proof: _pr, ...otherPlays } = REALISTIC.plays ?? {};
  const withoutNewSections = chatStablePromptV2({ ...REALISTIC, plays: otherPlays }, seller);
  /**
   * What a realistic edited card adds, as rendered (its When, a few steps, an example, a not-this and a fact or two):
   * about 700 characters. A budget for THIS fixture, fixed on purpose: an own card is never shortened for the agent
   * (its limit is enforced at save, lib/agent/play-limits.ts; owner, 11 Dec 2026), so this checks that a realistic
   * edited company does not add much, not what the largest allowed card would add.
   */
  const REALISTIC_CARD_CHARS = 700;
  /**
   * The budget of the two seller sections for a playbook that edited price_early and two objection plays (REALISTIC):
   * the approved price_early head line plus a realistic card's lines under it, the objection section's head and intro
   * (300), and per own objection card its title line (60) plus a realistic card. 299 + 700 + 300 + 2 * 760 = 2,819
   * characters; this fixture's two sections are 1,032.
   */
  const SELLER_SECTIONS_BUDGET = CHAT_PRICE_EARLY_HEAD.length + REALISTIC_CARD_CHARS + 300 + 2 * (60 + REALISTIC_CARD_CHARS);

  // Owner, 10 Dec 2026: an edited playbook now also shows its "Price asked early" lines and its own objection cards, so
  // the old "chatLean < v2Before and < 10,000" is checked on the prompt without those two seller sections, and the
  // sections themselves get their own budget. An unedited playbook is unchanged (7,801 characters, as before).
  it("is shorter than the V2 text before it, and a fraction of today's prompt (the seller's own sections on their own budget)", () => {
    const sizes = {
      old: stableSystemPrompt(REALISTIC, seller, []).length,
      v2Before: stableSystemPromptV2(REALISTIC, seller).length,
      chatLean: chat.length,
      chatLeanWithoutSellerSections: withoutNewSections.length,
      priceEarly: priceEarlyBlock.length,
      ownObjectionCards: ownCards.length,
      chatLeanDefault: chatStablePromptV2(pb, seller).length,
    };
    console.log(`[chat-lean] stable prompt chars: ${JSON.stringify(sizes)}`);
    // The two sections are exactly what the edits add: the price_early block, and the own cards after a blank line.
    expect(withoutNewSections).toBe(chat.replace(priceEarlyBlock, "").replace(`\n\n${ownCards}`, ""));
    expect(chat.endsWith(`\n\n${ownCards}`)).toBe(true);
    // (a) Without the seller's two sections: still shorter than the V2 text before it, and under 10,000.
    expect(sizes.chatLeanWithoutSellerSections).toBeLessThan(sizes.v2Before);
    expect(sizes.chatLeanWithoutSellerSections).toBeLessThan(10_000);
    // (b) The two sections together stay within their budget; each own objection card within its title and a realistic card.
    expect(SELLER_SECTIONS_BUDGET).toBe(2_819);
    expect(sizes.priceEarly + 2 + sizes.ownObjectionCards).toBeLessThan(SELLER_SECTIONS_BUDGET);
    const cards = ownCards.split("\n\n### ").slice(1);
    expect(cards).toHaveLength(2);
    for (const c of cards) expect(c.length, c).toBeLessThanOrEqual(60 + REALISTIC_CARD_CHARS);
    // Unedited: unchanged, and neither section.
    expect(sizes.chatLeanDefault).toBeLessThan(8_000);
    expect(ownObjectionCards(pb)).toBe("");
  });

  it("states the shared price and callback rules from lib/sales-core, word for word, once each", () => {
    for (const r of [PRICE_BEFORE_QUOTE, PRICE_ASKED_AGAIN, CALLBACK_WHEN_STUCK]) {
      expect(chat.split(ruleLine(r)).length - 1, r.key).toBe(1);
    }
    expect(chat).toContain(CHAT_PRICES_LINE);
    expect(chat).toContain(CHAT_NO_ANSWER_CARD);
    // "Too expensive" comes with its card (cardOrder), not up front.
    expect(chat).not.toContain(TOO_EXPENSIVE_VALUE_FIRST.text);
  });

  it("drops what contradicts the shared rules or is said elsewhere", () => {
    for (const gone of [
      "Prices reach you only once", // the old price line
      "answer it now with a number or a from-price", // stage line of the old order
      "check_offer works only once", // check_offer's description says it
      "Enforced by the app", // code-side guards
      "At most 4 of your own questions", // the stage block counts them
      "provenance \"buyer\"", // update_deal_state's description says it
      "\"I already have something\": The buyer names", // objection index: objection.play names them
      "An approved exception is not in the price until", // said once, in the exceptions line
    ]) expect(chat, gone).not.toContain(gone);
    // The seller's own words for a sale play stay, as written.
    expect(chat).toContain("This seller's facts: Most kitchens have 1 fridge sensor per fridge and 1 gateway per site.");
    expect(chat).toContain("Buyer wants more or less than they need");
    expect(chat).toContain("never say the price already includes it");
  });

  // Owner, 10 Dec 2026: "Price asked early" used to be dropped always (the shared price rules replace it). Now an
  // unedited playbook still drops it, and an edited one shows it once, as CHAT_PRICE_EARLY_HEAD (which defers to the
  // shared price rules), followed by the seller's own lines; the default card's own text is never in the prompt. The
  // facts' amounts are said only when priceEarlyFiguresOpen allows (tests/integration/price-early-gate.test.ts).
  it("\"Price asked early\": only with the seller's own lines, under its head line; the default card never", () => {
    const unedited = chatStablePromptV2(pb, seller);
    expect(unedited).not.toContain("Price asked early");
    expect(chat.split("Price asked early").length - 1).toBe(1);
    expect(chat).toContain(`${CHAT_PRICE_EARLY_HEAD}\n  This seller's facts: A fridge sensor is from ₪590; the monthly plan is ₪90 per site.\n`);
    const d = DEFAULT_PLAYS.price_early;
    expect(d.do[0]).toBe("Answer at once with a real number or range, in one or two plain sentences, no list.");
    for (const p of [unedited, chat]) {
      for (const line of [...d.do, d.example, d.notThis]) expect(p, line).not.toContain(line);
    }
  });

  it("the V2 base text the voice lean call is built from is unchanged (every voice swap still finds its sentence)", () => {
    expect(leanStable(stableSystemPromptV2(REALISTIC, seller)).missing).toEqual([]);
    expect(leanStable(stableSystemPromptV2(pb, seller)).missing).toEqual([]);
  });
});

describe("chat lean: the price question, counted by the app", () => {
  const at = (min: number) => new Date(Date.UTC(2026, 11, 4, 10, min));
  const lines = (...bodies: string[]) => bodies.map((body, i) => ({ body, at: at(i * 2) }));

  it("counts the buyer's price questions from their words, one per line", () => {
    const a = chatPriceAsks(lines("Hi, we run a bakery.", "How much does it cost?", "OK.", "What's the price?"), {});
    expect(a.counter.count).toBe(2);
    expect(a.thisLine).toBe(true);
    // A save with price_asked true on the same line does not count it twice.
    expect(recordThisLine(a)).toBe(2);
  });

  it("counts the line the agent last recorded price_asked on, when its words did not say it", () => {
    const fields: Record<string, DealFieldValue> = { [PRICE_ASKED_KEY]: { value: "yes", provenance: "buyer", updatedAt: at(1).toISOString() } };
    const a = chatPriceAsks(lines("Send me a quote", "Hmm.", "How much is it?"), fields);
    expect(a.counter.count).toBe(2);
    // Not a price question now: a save of this turn with price_asked true counts it.
    const b = chatPriceAsks(lines("Send me a quote", "I want it for two sites."), fields);
    expect(b.counter.count).toBe(1);
    expect(b.thisLine).toBe(false);
    expect(recordThisLine(b)).toBe(2);
    expect(b.thisLine).toBe(true);
  });

  it("the step: ask what is missing, then unit prices, then the quote on a stated assumption; the quote when nothing is missing", () => {
    expect(chatPriceStep(1, [])).toEqual({ kind: "quote" });
    expect(chatPriceStep(1, [{ label: "Number of sites", asked: 0 }])).toEqual({ kind: "ask_missing", missing: ["Number of sites"] });
    expect(chatPriceStep(2, [{ label: "Number of sites", asked: 1 }])).toEqual({ kind: "unit_prices", missing: ["Number of sites"] });
    expect(chatPriceStep(3, [{ label: "Number of sites", asked: 2 }])).toEqual({ kind: "assume", missing: ["Number of sites"] });
    expect(chatPriceNext({ kind: "unit_prices", missing: ["Number of sites"] }, false)).toBe(CHAT_PRICE_NEXT.ask(["Number of sites"]));
  });

  it("the per-turn block says the count and the step; none while there is no question or there is a quote", () => {
    expect(priceQuestionBlock(0, false, [])).toBe("");
    expect(priceQuestionBlock(1, true, [{ label: "Number of sites", asked: 0 }]))
      .toBe(`## Price question\nThe buyer asked the price 1 time, this message included (counted by the app). Now: ask for Number of sites in your own words, saying it is so you can give the price. ${PRICE_VAT_LINE}`);
    expect(PRICE_VAT_LINE).toBe("Every amount is said before VAT, with no VAT words unless the buyer asks about VAT.");
    expect(priceQuestionBlock(1, false, [{ label: "Number of sites", asked: 1 }])).toContain(PRICE_VAT_LINE);
    expect(priceQuestionBlock(2, true, [{ label: "Number of sites", asked: 1 }])).toContain("Now: give the unit prices (price_question.unit_prices)");
    expect(priceQuestionBlock(1, false, [{ label: "Number of sites", asked: 1 }])).toContain("1 time before this message (counted by the app). If they ask again now: give the unit prices");
    const a = chatPriceAsks(lines("How much is it?"), {});
    expect(turnContextV2(REALISTIC, null, { agentMessages: 1, done: NO_DONE, stage: NO_STAGE_FACTS, priceAsks: a })).toContain("## Price question\nThe buyer asked the price 1 time");
    expect(turnContextV2(REALISTIC, null, { agentMessages: 1, done: NO_DONE, stage: { ...NO_STAGE_FACTS, quote: "ready" }, priceAsks: a })).not.toContain("## Price question");
  });

  const entry = (sku: string, e: Partial<PriceListEntry>) => ({
    sku, oneTimeCharged: false, oneTimeMinor: null, oneTimeTiers: [], recurringCharged: false, recurringMinor: null, recurringTiers: [], recurringPeriod: "month", ...e,
  }) as unknown as PriceListEntry;
  const catalog = [
    { sku: "SNS-200", name: "Sensor", plainName: "fridge sensor", unit: "device", active: true },
    { sku: "PLAN-M", name: "Plan", plainName: "monitoring plan", unit: "site", active: true },
    { sku: "OLD", name: "Old", unit: "device", active: false },
  ];
  const entries = [
    entry("SNS-200", { oneTimeCharged: true, oneTimeMinor: 59_000, oneTimeTiers: [{ minQty: 10, priceMinor: 53_100 }, { minQty: 50, priceMinor: 47_200 }] }),
    entry("PLAN-M", { recurringCharged: true, recurringMinor: 9_000 }),
    entry("OLD", { oneTimeCharged: true, oneTimeMinor: 100 }),
  ];
  const list = { currency: "ILS", pricesIncludeTax: true, taxRateBp: 1800 };

  it("unit prices are before VAT, from the price list, plain amounts; the VAT a fact apart, only if the buyer asks", () => {
    const u = unitPricesOf(catalog, entries, list)!;
    expect(u.items).toEqual([
      { item: "fridge sensor", per: "device", price: "₪500.00" },
      { item: "monitoring plan", per: "site", fee: "₪76.27/month" },
    ]);
    expect(JSON.stringify(u.items)).not.toMatch(/VAT/);
    expect(u.total_built_from).not.toMatch(/VAT/);
    // Voice's pattern: the VAT as a separate fact, marked use-only-if-asked; no sentence that invites VAT words.
    expect(u.vat).toEqual({ amounts: "before VAT", rate: "18%", mention: "only if the buyer asks about VAT" });
    expect(unitPricesOf(catalog, entries, { ...list, taxRateBp: 0 })!.vat).toEqual({ applies: "no VAT", mention: "only if the buyer asks about VAT" });
  });

  it("volume prices only when relevant: the buyer's quantity is near a tier (80% of it, or above), or the buyer asked", () => {
    const sensor = (q: number | null, asked = false) => unitPricesOf(catalog, entries, list, { quantity: q, asked })!.items[0];
    expect(sensor(null)).not.toHaveProperty("volume");
    expect(sensor(3)).not.toHaveProperty("volume");
    expect(sensor(7)).not.toHaveProperty("volume");
    expect(sensor(9).volume).toEqual(["from 10: ₪450.00"]);
    expect(sensor(12).volume).toEqual(["from 10: ₪450.00"]);
    expect(sensor(60).volume).toEqual(["from 10: ₪450.00", "from 50: ₪400.00"]);
    expect(sensor(2, true).volume).toEqual(["from 10: ₪450.00", "from 50: ₪400.00"]);
  });

  it("the buyer's quantity and volume question, from their lines (money, dates, times, phones and years are not quantities)", () => {
    expect(volumeAskOf(["How much is it?"])).toEqual({ quantity: null, asked: false });
    expect(volumeAskOf(["We have 3 fridges", "How much for 12 sensors?"])).toEqual({ quantity: 12, asked: false });
    expect(volumeAskOf(["Budget is ₪5,000 and 500 NIS a month, 10% off?"])).toEqual({ quantity: null, asked: false });
    expect(volumeAskOf(["Call me 050-1234567 on 15/12 at 10:30, before 2027"])).toEqual({ quantity: null, asked: false });
    expect(volumeAskOf(["I need 10."])).toEqual({ quantity: 10, asked: false });
    expect(volumeAskOf(["Is there a bulk price?"]).asked).toBe(true);
    expect(volumeAskOf(["יש הנחת כמות?"]).asked).toBe(true);
    expect(chatPriceAsks(lines("We need 20 sensors", "How much?"), {}).volume).toEqual({ quantity: 20, asked: false });
  });
});

describe("chat lean: VAT in the V2 view of quote and price results (stored results unchanged)", () => {
  const totals = {
    subtotal_before_vat: "₪5,360.00", vat_rate: "18%", vat_amount: "₪964.80", total_today_including_vat: "₪6,324.80",
    recurring_before_vat: "₪180.00/month", recurring_vat_amount: "₪32.40/month", recurring_total_including_vat: "₪212.40/month",
  };
  const VAT_WORDS = /VAT|including/i;

  it("totals: before-VAT amounts to say under keys with no VAT words; every VAT figure only under the only-if-asked fact", () => {
    const t = totalsBeforeVat(totals);
    expect(t.totals).toEqual({ one_time: "₪5,360.00", recurring: "₪180.00/month" });
    expect(JSON.stringify(t.totals)).not.toMatch(VAT_WORDS);
    expect(t.vat).toEqual({
      amounts_in_totals: "before VAT", rate: "18%", one_time_vat: "₪964.80", one_time_including_vat: "₪6,324.80",
      recurring_vat: "₪32.40/month", recurring_including_vat: "₪212.40/month", mention: VAT_MENTION,
    });
    expect(VAT_MENTION).toBe("only if the buyer asks about VAT");
    expect(totalsBeforeVat({ ...totals, vat_rate: "no VAT", vat_amount: "₪0.00" }).vat).toEqual({ applies: "no VAT", mention: VAT_MENTION });
    expect(totalsBeforeVat("not final: the seller must approve this quote first")).toEqual({ totals: "not final: the seller must approve this quote first", vat: null });
  });

  it("create_quote and check_fit: no price_basis, totals before VAT, the VAT apart; the stored result keeps the including-VAT total", () => {
    const stored = { ok: true, status: "ready", price_basis: "Prices include VAT 18%.", totals, quote_id: "q", quote_version: 1 };
    for (const name of ["create_quote", "check_fit"]) {
      const v = v2ResultForModel(name, stored);
      expect(v).not.toHaveProperty("price_basis");
      expect(v.totals).toEqual({ one_time: "₪5,360.00", recurring: "₪180.00/month" });
      expect((v.vat as Record<string, unknown>).mention).toBe(VAT_MENTION);
    }
    // The figure check reads the stored result: the total including VAT is still there for a buyer who asks.
    expect(stored.totals.total_today_including_vat).toBe("₪6,324.80");
  });

  it("check_offer: the offer's totals before VAT; its saving and the current totals (including VAT) only under the fact", () => {
    const stored = {
      ok: true, quote: "Q-1 v1", price_basis: "Prices include VAT 18%.", now: { total_today_including_vat: "₪6,324.80", recurring_total_including_vat: "₪212.40/month" },
      offer: { offer_id: "OF-1", trade: "decide_now", discount_percent: 8, totals, saving_today_including_vat: "₪505.98" },
    };
    const v = v2ResultForModel("check_offer", stored);
    expect(v).not.toHaveProperty("now");
    expect(v).not.toHaveProperty("price_basis");
    expect(v.offer).toEqual({ offer_id: "OF-1", trade: "decide_now", discount_percent: 8, totals: { one_time: "₪5,360.00", recurring: "₪180.00/month" } });
    expect(v.vat).toMatchObject({ offer_saving_today_including_vat: "₪505.98", current_quote: stored.now, mention: VAT_MENTION });
    const none = v2ResultForModel("check_offer", { ok: true, offer: null, now: stored.now, tried: "next" });
    expect(none).toEqual({ ok: true, offer: null, tried: "next", vat: { current_quote: stored.now, mention: VAT_MENTION } });
  });

  it("search_catalog: the VAT basis is a fact apart", () => {
    const v = v2ResultForModel("search_catalog", { ok: true, items: [], currency: "ILS", prices_include_tax: true, price_basis: "Prices include VAT 18%." });
    expect(v).not.toHaveProperty("price_basis");
    expect(v.vat).toEqual({ listed_prices: "Prices include VAT 18%.", mention: VAT_MENTION });
  });
});

describe("chat lean: list amounts including VAT, before VAT in the V2 view", () => {
  const inc = { currency: "ILS", pricesIncludeTax: true, taxRateBp: 1800 };

  it("reads back formatMoney's amounts exactly, and takes the VAT out as the quote does", () => {
    expect(minorOf("₪1,770.00", "ILS")).toEqual({ minor: 177_000 });
    expect(minorOf("₪90.00/month", "ILS")).toEqual({ minor: 9_000, period: "month" });
    expect(minorOf("about 1,770", "ILS")).toBeNull();
    expect(amountBeforeVat("₪1,770.00", inc)).toBe("₪1,500.00");
    expect(amountBeforeVat("₪90.00/month", inc)).toBe("₪76.27/month");
    expect(moneyIn("3 × SNS-200 at ₪531.00 each instead of ₪590.00 (now 3)", "ILS")).toEqual(["₪531.00", "₪590.00"]);
    expect(textBeforeVat("12 × SNS-200 at ₪531.00 each instead of ₪590.00 (now 3)", inc)).toBe("12 × SNS-200 at ₪450.00 each instead of ₪500.00 (now 3)");
  });

  it("the before-VAT figures of each result, only on a list that includes VAT", () => {
    const entries = [{ sku: "SNS-200", oneTimeCharged: true, oneTimeMinor: 59_000, oneTimeTiers: [{ minQty: 10, priceMinor: 53_100 }], recurringCharged: false, recurringMinor: null, recurringTiers: [], recurringPeriod: null }] as unknown as PriceListEntry[];
    const search = { ok: true, items: [{ sku: "SNS-200", one_time_price: "₪590.00", recurring_price: null, volume_prices: ["one-time from 10: ₪531.00"] }, { sku: "X", sold_here: false }] };
    expect(beforeVatFigures("search_catalog", search, inc, entries)).toEqual({ items: { "SNS-200": { one_time_price: "₪500.00", recurring_price: null, volume_prices: ["one-time from 10: ₪450.00"] } } });
    expect(beforeVatFigures("search_catalog", search, { ...inc, pricesIncludeTax: false }, entries)).toBeNull();
    expect(beforeVatFigures("search_catalog", { ok: true, items: [{ sku: "SNS-200" }], prices: "withheld" }, inc, entries)).toBeNull();
    expect(beforeVatFigures("check_fit", { lines: [{ sku: "SNS-200", total_including_vat: "₪1,770.00" }, { sku: "SVC", total_including_vat: "included" }] }, inc)).toEqual({ lines: ["₪1,500.00", null] });
    expect(beforeVatFigures("check_offer", { offer: { terms: "The volume price for more units: 12 × SNS-200 at ₪531.00 each instead of ₪590.00 (now 3). No discount on top." } }, inc))
      .toEqual({ terms: "The volume price for more units: 12 × SNS-200 at ₪450.00 each instead of ₪500.00 (now 3). No discount on top." });
    expect(beforeVatFigures("check_offer", { offer: { terms: "8% off the one-time charges if the buyer signs within 14 days." } }, inc)).toBeNull();
  });

  it("search_catalog's view: the before-VAT prices in place, the list's own prices only under vat; an older row: under vat only", () => {
    const stored = {
      ok: true, currency: "ILS", prices_include_tax: true, price_basis: "Prices include VAT 18%.",
      items: [{ sku: "SNS-200", one_time_price: "₪590.00", recurring_price: null, volume_prices: [] }],
    };
    const v = v2ResultForModel("search_catalog", { ...stored, [BEFORE_VAT_KEY]: { items: { "SNS-200": { one_time_price: "₪500.00", recurring_price: null, volume_prices: [] } } } });
    expect(v).toEqual({
      ok: true, currency: "ILS",
      items: [{ sku: "SNS-200", one_time_price: "₪500.00", recurring_price: null, volume_prices: [] }],
      vat: { listed_prices: "Prices include VAT 18%.", list_prices_including_vat: { "SNS-200": { one_time_price: "₪590.00", recurring_price: null, volume_prices: [] } }, mention: VAT_MENTION },
    });
    const old = v2ResultForModel("search_catalog", stored);
    expect((old.items as Record<string, unknown>[])[0]).toEqual({ sku: "SNS-200" });
    expect(JSON.stringify(old.items)).not.toContain("590");
    // A list before VAT: its prices are already the ones to say.
    const net = v2ResultForModel("search_catalog", { ...stored, prices_include_tax: false, price_basis: "Prices are before VAT; VAT 18% is added on the quote." });
    expect((net.items as Record<string, unknown>[])[0].one_time_price).toBe("₪590.00");
    expect(net.vat).toEqual({ listed_prices: "Prices are before VAT; VAT 18% is added on the quote.", mention: VAT_MENTION });
  });

  it("check_fit's view: lines before VAT under `total`, the amounts including VAT under vat; a list before VAT: `total` as it is", () => {
    const lines = [{ sku: "SNS-200", qty: 3, charge: "one-time", total_including_vat: "₪1,770.00" }];
    const v = v2ResultForModel("check_fit", { ok: true, lines, [BEFORE_VAT_KEY]: { lines: ["₪1,500.00"] } });
    expect(v.lines).toEqual([{ sku: "SNS-200", qty: 3, charge: "one-time", total: "₪1,500.00" }]);
    expect(v.vat).toEqual({ lines_including_vat: [{ sku: "SNS-200", total: "₪1,770.00" }], mention: VAT_MENTION });
    expect(v2ResultForModel("check_fit", { ok: true, lines }).lines).toEqual([{ sku: "SNS-200", qty: 3, charge: "one-time" }]);
    expect(v2ResultForModel("check_fit", { ok: true, lines: [{ sku: "SNS-200", total_before_vat: "₪1,500.00" }] }).lines).toEqual([{ sku: "SNS-200", total: "₪1,500.00" }]);
  });

  it("check_offer's view: a volume offer's terms before VAT, the terms including VAT under vat; terms with no amount stay", () => {
    const terms = "The volume price for more units: 12 × SNS-200 at ₪531.00 each instead of ₪590.00 (now 3). No discount on top.";
    const stored = { ok: true, price_basis: "Prices include VAT 18%.", offer: { offer_id: "OF-1", trade: "more_units", terms } };
    const v = v2ResultForModel("check_offer", { ...stored, [BEFORE_VAT_KEY]: { terms: "The volume price for more units: 12 × SNS-200 at ₪450.00 each instead of ₪500.00 (now 3). No discount on top." } });
    expect((v.offer as { terms: string }).terms).toBe("The volume price for more units: 12 × SNS-200 at ₪450.00 each instead of ₪500.00 (now 3). No discount on top.");
    expect(v.vat).toEqual({ offer_terms_including_vat: terms, mention: VAT_MENTION });
    expect(v2ResultForModel("check_offer", stored).offer).toEqual({ offer_id: "OF-1", trade: "more_units" });
    const pct = { ok: true, price_basis: "Prices include VAT 18%.", offer: { offer_id: "OF-2", terms: "8% off the one-time charges." } };
    expect(v2ResultForModel("check_offer", pct)).toEqual({ ok: true, offer: { offer_id: "OF-2", terms: "8% off the one-time charges." } });
  });
});

describe("chat lean: a ready quote's price logic (as the lean voice call gives it)", () => {
  // Polar demo figures (tests/unit/voice-spoken-prices.test.ts): 3 sensors at 590, 1 kitchen hub at 660 + 90 a month,
  // 1 installation at 250: 2,680 today and 90 a month before VAT (3,162.40 and 106.20 with VAT 18%).
  const polar = {
    lines: [
      { sku: "SNS-200", name: "Wireless fridge sensor", plainName: "wireless fridge sensor", qty: 3, recurring: false, unitMinor: 59_000, totalMinor: 177_000 },
      { sku: "GW-10", name: "Site gateway", plainName: "kitchen hub", qty: 1, recurring: false, unitMinor: 66_000, totalMinor: 66_000 },
      { sku: "GW-10", name: "Site gateway", plainName: "kitchen hub", qty: 1, recurring: true, unitMinor: 9_000, totalMinor: 9_000 },
      { sku: "INST-1", name: "Installation", plainName: "installation", qty: 1, recurring: false, unitMinor: 25_000, totalMinor: 25_000, service: true },
    ],
    currency: "ILS", pricesIncludeTax: false, taxRateBp: 1800, discountBp: 0, period: "month" as const,
    oneTimeTotalMinor: 316_240, oneTimeTaxMinor: 48_240, recurringTotalMinor: 10_620, recurringTaxMinor: 1_620,
  };

  it("each main product's unit price, then the quantities, then each total (lib/sales-core quoteWords, chat's figures); before VAT, no VAT words", () => {
    const l = quotePriceLogic(polar);
    expect(l).toEqual({
      order: "the price logic: each main product's unit price, then the quantities, then each total",
      amounts: "before VAT, said with no VAT words",
      parts: [
        "each wireless fridge sensor: ₪590.00",
        "each kitchen hub: ₪660.00, plus ₪90.00 a month",
        "for 3 × wireless fridge sensor, 1 × kitchen hub and installation",
        "the one-time total: ₪2,680.00",
        "the monthly total: ₪90.00 a month",
      ],
    });
    expect(JSON.stringify(l.parts)).not.toMatch(/VAT|3,162|106\.20/);
  });

  it("lines that include VAT: the unit prices with the VAT taken out; the seller's order is followed", () => {
    const inc = { ...polar, pricesIncludeTax: true, lines: polar.lines.map((x) => ({ ...x, unitMinor: Math.round(x.unitMinor * 1.18) })) };
    expect(quotePriceLogic(inc).parts.slice(0, 2)).toEqual(["each wireless fridge sensor: ₪590.00", "each kitchen hub: ₪660.00, plus ₪90.00 a month"]);
    const totalsFirst = quotePriceLogic({ ...polar, order: "totals_then_items" });
    expect(totalsFirst.order).toBe("the totals, then the price logic: each main product's unit price, then the quantities");
    expect(totalsFirst.parts[0]).toBe("the one-time total: ₪2,680.00");
  });
});

describe("chat lean: an objection is saved once per turn", () => {
  const save = (step: number | null, status = "open", play = "too_expensive") => ({ facts: null, objection: { play, buyer_words: "too much", step, attempt: true, status } });

  it("a second save of the same open objection is a no-op (taken off the input); a step after a save without one, or a new status, still saves", () => {
    const t = new TurnObjectionSaves();
    expect(t.check(save(null))).toEqual({ input: save(null), repeat: false });
    expect(t.check(save(1))).toEqual({ input: save(1), repeat: false });
    expect(t.check(save(1))).toEqual({ input: { ...save(1), objection: null }, repeat: true });
    expect(t.check(save(2))).toEqual({ input: { ...save(2), objection: null }, repeat: true });
    expect(t.check(save(null, "settled"))).toEqual({ input: save(null, "settled"), repeat: false });
    expect(t.check(save(1, "open", "need_time")).repeat).toBe(false);
    expect(t.check({ facts: null, objection: null })).toEqual({ input: { facts: null, objection: null }, repeat: false });
    expect(OBJECTION_ALREADY_SAVED).toBe("already saved in this turn: nothing changed");
  });
});

describe("chat lean: create_quote's next", () => {
  it("a refusal for missing fields: the ask; a ready quote: the close", () => {
    expect(quoteNext({ rule: "Before-quote fields missing", not_asked_yet: ["Number of sites"] })).toBe("ask for Number of sites in one short question, and record it in update_deal_state asked");
    expect(quoteNext({ rule: "Before-quote fields missing", asked_once: ["Number of sites"] })).toContain("ask once more for Number of sites, in other words");
    expect(quoteNext({ status: "ready" })).toContain("offer the order form as the next step");
    // With the price logic: it leads, before VAT and with no VAT words; then the close.
    expect(quoteNext({ status: "ready", price_logic: {} })).toBe(
      "lead with the price logic (price_logic, in its order and in your own words), every amount before VAT, with no VAT words unless the buyer asked about VAT; then your reply is the close: offer the order form as the next step, with the delivery from delivery_by; the quote card gives every line",
    );
    expect(quoteNext({ status: "ready", quoted_on_assumption: [{ field: "Number of sites", value: "1" }] })).toContain("what you assumed");
    expect(quoteNext({ status: "awaiting_seller_approval" })).toBeNull();
  });
});

describe("chat lean: \"Too expensive\" in the value-first order (owner-approved split)", () => {
  const card = DEFAULT_PLAYS.too_expensive;

  it("move 2 is the value case only; move 4 holds the smaller first step and the discount as a trade", () => {
    expect(card.do[1]).toContain("with the value case");
    expect(card.do[1]).toContain("No smaller step or discount in this move.");
    expect(card.do[1]).not.toContain("check_offer");
    expect(card.do[3]).toMatch(/^Only if they still object after the value case: offer a smaller first step .*\(check_offer smaller_start\), or a discount only as a trade/);
  });

  it("when each move fits matches the call's wording (lib/voice-guarded CALL_MOVES_WHEN)", () => {
    expect(CARD_STEP_WHEN.too_expensive?.[1]).toBe(CALL_MOVES_WHEN.too_expensive?.[2]);
    expect(CARD_STEP_WHEN.too_expensive?.[3]).toBe(CALL_MOVES_WHEN.too_expensive?.[4]);
    expect(CALL_MOVES.too_expensive?.[4]).toContain("Only if they still object after the value case");
  });

  it("the default card carries the shared order; a seller's own card does not", () => {
    expect(cardOrder("too_expensive", pb)).toBe(TOO_EXPENSIVE_VALUE_FIRST.text);
    expect(cardOrder("competitor", pb)).toBeNull();
    const own = { ...pb, plays: { too_expensive: { own: { when: "w", do: ["a"], example: "e", notThis: "n" } } } };
    expect(cardOrder("too_expensive", own)).toBeNull();
    const c = withMethod({ concern: "c", steps: [{ step: 1, move: "a", when: "w", done: false }] }, cardOrder("too_expensive", pb));
    expect(Object.keys(c).slice(0, 2)).toEqual(["method", "order"]);
  });
});
