/** V2 fixes (owner "go", 1 Dec 2026), pure parts: the derived "recommendation given" and the card's taken steps. */
import { describe, expect, it } from "vitest";
import { doneBlock, NO_DONE, replyGaveRecommendation } from "@/lib/agent/v2/stage";
import { withMethod } from "@/lib/agent/v2/card-steps";

const catalog = [{ sku: "SNS-200", plainName: "fridge sensor" }, { sku: "GW-10", plainName: null }];
const base = { text: "One gateway per bar and a fridge sensor for each fridge. Does that sound right?", priceAsked: false, catalog };

describe("replyGaveRecommendation", () => {
  it("counts any reply once the stage asked for the recommendation (at the start or after the tools)", () => {
    expect(replyGaveRecommendation({ ...base, text: "Here is what fits.", stages: ["recommend", "recommend"] })).toBe(true);
    expect(replyGaveRecommendation({ ...base, text: "Here is what fits.", stages: ["understand", "recommend"] })).toBe(true);
    expect(replyGaveRecommendation({ ...base, text: " ", stages: ["recommend", "recommend"] })).toBe(false);
  });

  it("in Understand: only a reply that names a catalog product, before any price question", () => {
    expect(replyGaveRecommendation({ ...base, stages: ["understand", "understand"] })).toBe(true);
    expect(replyGaveRecommendation({ ...base, text: "You need the GW-10 per site.", stages: ["understand", "understand"] })).toBe(true);
    expect(replyGaveRecommendation({ ...base, text: "How many fridges do you have?", stages: ["understand", "understand"] })).toBe(false);
    expect(replyGaveRecommendation({ ...base, text: "Is it model GW-100?", stages: ["understand", "understand"] })).toBe(false);
    expect(replyGaveRecommendation({ ...base, priceAsked: true, stages: ["understand", "understand"] })).toBe(false);
  });

  it("never in the other stages", () => {
    for (const s of ["open", "quote_close", "order_form", "after"] as const) expect(replyGaveRecommendation({ ...base, stages: [s, s] })).toBe(false);
  });
});

describe("the Already done block", () => {
  it("says whether a quote was made", () => {
    expect(doneBlock(NO_DONE)).toContain("- Quote made: no");
    expect(doneBlock({ ...NO_DONE, quote: "Q-1074" })).toContain("- Quote made: yes (Q-1074)");
  });
});

describe("withMethod: taken steps", () => {
  it("moves the taken steps out of the options, without their when, keeping the card's key order", () => {
    const card = withMethod({ concern: "c", steps: [{ step: 1, move: "a", when: "w1", done: true }, { step: 2, move: "b", when: "w2", done: false }], price_offer: "p" });
    expect(card.steps).toEqual([{ step: 2, move: "b", when: "w2" }]);
    expect(card.taken).toEqual([{ step: 1, move: "a" }]);
    expect(Object.keys(card)).toEqual(["method", "concern", "steps", "taken", "price_offer"]);
  });
});
