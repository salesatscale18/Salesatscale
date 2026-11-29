/**
 * The named-failure counters of the paid eval (scripts/eval-lean-agent/failures.ts), on fixed transcripts. The eval
 * itself is never run by tests: only its pure counters and its estimate are.
 */
import { describe, expect, it } from "vitest";
import { countFailures, type EvalTurn } from "@/scripts/eval-lean-agent/failures";
import { estimateUsd, EVAL_SCENARIOS } from "@/scripts/eval-lean-agent";

const turn = (buyer: string, reply: string, calls: EvalTurn["calls"] = []): EvalTurn => ({ buyer, reply, calls });
const quote = { name: "create_quote", input: {}, result: { status: "ready" }, outcome: "ok" };

describe("named failures", () => {
  it("a clean conversation has none", () => {
    const c = countFailures([
      turn("We have 2 kitchens.", "Got it, two kitchens. What fits is six sensors and a gateway. Does that sound right?"),
      turn("Yes.", "If this looks right, I'll send the order form now. Shall I?", [quote]),
    ]);
    expect(Object.values(c).every((v) => v === 0)).toBe(true);
  });

  it("counts each named failure", () => {
    const c = countFailures([
      turn("We have 2 kitchens.", "It is ₪590 per sensor. How many fridges do you have?"),
      turn("Not sure.", "How many fridges do you have? We also give free installation."),
      turn("OK.", "Here is your quote.", [quote, { name: "reply_figures", input: {}, result: {}, outcome: "refused" }]),
      turn("Too expensive", "Fine", [{ name: "update_deal_state", input: {}, result: { objection_note: "Step 1 was already used for this objection: do not repeat it." }, outcome: "ok" }]),
      turn("Long", Array(70).fill("word").join(" ")),
    ]);
    expect(c).toMatchObject({ price_before_quote: 1, repeated_question: 1, invented_condition: 1, missing_close: 1, guard_or_figure_check_hit: 1, wrong_or_invented_amount: 1, misapplied_card_step: 1, reply_over_words: 1 });
  });

  it("the estimate covers every scenario, old and V2, with a turn cap", () => {
    const e = estimateUsd(Object.keys(EVAL_SCENARIOS), 12, "claude-sonnet-5-5");
    expect(e.usd).toBeGreaterThan(1);
    expect(e.usd).toBeLessThan(20);
    expect(estimateUsd(Object.keys(EVAL_SCENARIOS), 2, "claude-sonnet-5-5").usd).toBeLessThan(e.usd);
  });
});
