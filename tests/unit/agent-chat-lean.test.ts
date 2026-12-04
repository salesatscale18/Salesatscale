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
import { chatStablePromptV2, stableSystemPromptV2, turnContextV2, CHAT_NO_ANSWER_CARD, CHAT_PRICES_LINE } from "@/lib/agent/v2/prompt";
import { CARD_STEP_WHEN, cardOrder, withMethod } from "@/lib/agent/v2/card-steps";
import { chatPriceAsks, chatPriceNext, chatPriceStep, priceQuestionBlock, recordThisLine, unitPricesOf, CHAT_PRICE_NEXT } from "@/lib/agent/v2/price-ask";
import { quoteNext } from "@/lib/agent/v2/turn";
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

  it("is shorter than the V2 text before it, and a fraction of today's prompt", () => {
    const sizes = {
      old: stableSystemPrompt(REALISTIC, seller, []).length,
      v2Before: stableSystemPromptV2(REALISTIC, seller).length,
      chatLean: chat.length,
      chatLeanDefault: chatStablePromptV2(pb, seller).length,
    };
    console.log(`[chat-lean] stable prompt chars: ${JSON.stringify(sizes)}`);
    expect(sizes.chatLean).toBeLessThan(sizes.v2Before);
    expect(sizes.chatLean).toBeLessThan(10_000);
    expect(sizes.chatLeanDefault).toBeLessThan(8_000);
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
      "Price asked early", // the shared price rules replace it
      "A fridge sensor is from ₪590", // the seller's price-play facts: prices come from the tools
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
      .toBe("## Price question\nThe buyer asked the price 1 time, this message included (counted by the app). Now: ask for Number of sites in your own words, saying it is so you can give the price.");
    expect(priceQuestionBlock(2, true, [{ label: "Number of sites", asked: 1 }])).toContain("Now: give the unit prices (price_question.unit_prices)");
    expect(priceQuestionBlock(1, false, [{ label: "Number of sites", asked: 1 }])).toContain("1 time before this message (counted by the app). If they ask again now: give the unit prices");
    const a = chatPriceAsks(lines("How much is it?"), {});
    expect(turnContextV2(REALISTIC, null, { agentMessages: 1, done: NO_DONE, stage: NO_STAGE_FACTS, priceAsks: a })).toContain("## Price question\nThe buyer asked the price 1 time");
    expect(turnContextV2(REALISTIC, null, { agentMessages: 1, done: NO_DONE, stage: { ...NO_STAGE_FACTS, quote: "ready" }, priceAsks: a })).not.toContain("## Price question");
  });

  it("unit prices are before VAT, from the price list, with no VAT words in the amounts", () => {
    const entry = (sku: string, e: Partial<PriceListEntry>) => ({
      sku, oneTimeCharged: false, oneTimeMinor: null, oneTimeTiers: [], recurringCharged: false, recurringMinor: null, recurringTiers: [], recurringPeriod: "month", ...e,
    }) as unknown as PriceListEntry;
    const u = unitPricesOf(
      [
        { sku: "SNS-200", name: "Sensor", plainName: "fridge sensor", unit: "device", active: true },
        { sku: "PLAN-M", name: "Plan", plainName: "monitoring plan", unit: "site", active: true },
        { sku: "OLD", name: "Old", unit: "device", active: false },
      ],
      [entry("SNS-200", { oneTimeCharged: true, oneTimeMinor: 59_000, oneTimeTiers: [{ minQty: 10, priceMinor: 53_100 }] }), entry("PLAN-M", { recurringCharged: true, recurringMinor: 9_000 }), entry("OLD", { oneTimeCharged: true, oneTimeMinor: 100 })],
      { currency: "ILS", pricesIncludeTax: true, taxRateBp: 1800 },
    )!;
    expect(u.items).toEqual([
      { item: "fridge sensor", per: "device", price: "₪500.00", volume: ["from 10: ₪450.00"] },
      { item: "monitoring plan", per: "site", fee: "₪76.27/month" },
    ]);
    expect(JSON.stringify(u.items)).not.toMatch(/VAT/);
    expect(u.vat).toContain("before VAT; VAT 18% is added on the quote");
  });
});

describe("chat lean: create_quote's next", () => {
  it("a refusal for missing fields: the ask; a ready quote: the close", () => {
    expect(quoteNext({ rule: "Before-quote fields missing", not_asked_yet: ["Number of sites"] })).toBe("ask for Number of sites in one short question, and record it in update_deal_state asked");
    expect(quoteNext({ rule: "Before-quote fields missing", asked_once: ["Number of sites"] })).toContain("ask once more for Number of sites, in other words");
    expect(quoteNext({ status: "ready" })).toContain("offer the order form as the next step");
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
