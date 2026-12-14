/**
 * The seller's "Price asked early" card on a V2 chat (owner, 12 Dec 2026, cards on demand A): chatPriceCard
 * (lib/agent/v2/price-ask.ts) and its trace entry (lib/trace/build.ts cardsOf). The live view itself (in the result,
 * never on the stored result or the replay) is covered in tests/integration/price-early-gate.test.ts. Pure.
 */
import { describe, expect, it } from "vitest";
import type { PlayCard, Playbook } from "@/db/schema";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { chatPriceCard, PRICE_CARD_NEXT } from "@/lib/agent/v2/price-ask";
import { cardsOf, type TraceCall } from "@/lib/trace/build";

const pb = defaultPlaybook("Polar", 500);
const OWN: PlayCard = {
  when: "The buyer asks the price before anything else.",
  do: ["Always give the price at once: 590 ILS per sensor.", "Ask how many fridges they have, then book a call with our <role>."],
  example: "A sensor is 590 ILS. How many fridges do you have?",
  notThis: "I can't say yet.",
};
const withPlays = (plays: Playbook["plays"], extra: Partial<Playbook> = {}): Playbook => ({ ...pb, ...extra, plays });

describe("chatPriceCard", () => {
  it("null for a company with no own card and no facts (whitespace-only facts are none)", () => {
    expect(chatPriceCard(pb, false)).toBeNull();
    expect(chatPriceCard(withPlays({ price_early: { facts: [{ text: "  " }] } }), true)).toBeNull();
    expect(chatPriceCard(withPlays({ value: { facts: [{ text: "A cold room is worth 15,000 ILS." }] } }), true)).toBeNull();
  });
  it("facts only: the facts as written and card_amounts", () => {
    const p = withPlays({ price_early: { facts: [{ text: "A sensor is 590 ILS before VAT." }, { text: "The plan is 90 ILS a month." }] } });
    expect(chatPriceCard(p, false)).toEqual({ seller_facts: "A sensor is 590 ILS before VAT. The plan is 90 ILS a month.", card_amounts: "not yet: say no amount written on this card" });
    expect(chatPriceCard(p, true)).toEqual({ seller_facts: "A sensor is 590 ILS before VAT. The plan is 90 ILS a month.", card_amounts: "allowed" });
  });
  it("own card only: when, do, example, not_this as written (the call role filled in), no seller_facts", () => {
    const p = withPlays({ price_early: { own: OWN } }, { callRole: "installation lead" });
    expect(chatPriceCard(p, false)).toEqual({
      when: OWN.when,
      do: ["Always give the price at once: 590 ILS per sensor.", "Ask how many fridges they have, then book a call with installation lead."],
      example: OWN.example, not_this: OWN.notThis, card_amounts: "not yet: say no amount written on this card",
    });
  });
  it("both, in the key order the result shows", () => {
    const c = chatPriceCard(withPlays({ price_early: { own: OWN, facts: [{ text: "A sensor is 590 ILS before VAT." }] } }), true);
    expect(Object.keys(c!)).toEqual(["when", "do", "example", "not_this", "seller_facts", "card_amounts"]);
    expect(c!.card_amounts).toBe("allowed");
  });
  it("the next clause is exactly the approved words", () => {
    expect(`; ${PRICE_CARD_NEXT}`).toBe("; this seller's card for a price question: price_card");
  });
});

describe("trace: a price_card in the view is a card given (cardsOf)", () => {
  const ok = (view: Record<string, unknown> | null, result: Record<string, unknown> = { ok: true, recorded: ["price_asked"] }): TraceCall =>
    ({ name: "update_deal_state", input: {}, outcome: "ok", result, view: view ? JSON.stringify(view) : null });
  it("own card with facts: price_early, its moves offered, its facts counted; no card in the view: nothing", () => {
    const p = withPlays({ price_early: { own: OWN, facts: [{ text: "A sensor is 590 ILS before VAT." }] } });
    const view = { ok: true, price_card: chatPriceCard(p, false), next: "x" };
    expect(cardsOf([ok(view), ok({ ok: true, next: "x" }), ok(null)], p)).toEqual([
      { play: "price_early", own: true, stepsOffered: [1, 2], stepsTaken: [], approvedAnswers: 0, playFacts: 1 },
    ]);
  });
  it("facts only: a default card with its facts", () => {
    const p = withPlays({ price_early: { facts: [{ text: "A sensor is 590 ILS." }] } });
    expect(cardsOf([ok({ price_card: chatPriceCard(p, true) })], p)).toEqual([
      { play: "price_early", own: false, stepsOffered: [], stepsTaken: [], approvedAnswers: 0, playFacts: 1 },
    ]);
  });
});
