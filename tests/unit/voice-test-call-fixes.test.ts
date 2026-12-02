/**
 * The pure parts of the voice test-call fixes of 1 Dec 2026 (the engine side: tests/integration/voice-test-call-fixes.test.ts):
 * the gate's pending objections, the person request, a ready quote's short stage, the latest quote's line and its key.
 */
import { describe, expect, it } from "vitest";
import type { StoredObjection } from "@/db/schema";
import { callStageKey } from "@/lib/voice/call-stage";
import { ASKS_FOR_PERSON, buyerAskedForCallOrTime, quoteStage, withPendingObjections } from "@/lib/voice-guarded/result-contract";
import { latestQuoteLine } from "@/lib/voice-guarded/stage-hints";

const playbook = { plays: {}, questionBudget: 3, callRole: "", objectionAttempts: 2, objections: [] } as never;

describe("withPendingObjections", () => {
  it("applies the inputs on top of the stored ones; a step the tool would refuse counts as none; an unknown play is skipped", () => {
    const stored: StoredObjection[] = [];
    const out = withPendingObjections(stored, [
      { play: "too_expensive", buyer_words: "too much", step: 0, attempt: false, status: "open" },
      { play: "nonsense", buyer_words: "x", step: null, attempt: false, status: "open" },
    ], playbook);
    expect(out).toEqual([{ play: "too_expensive", words: "too much", steps: [], status: "open", attempts: 0 }]);
    const later = withPendingObjections(out, [{ play: "need_to_think", buyer_words: "think", step: 99, attempt: true, status: "open" }], playbook);
    expect(later).toEqual([
      { play: "too_expensive", words: "too much", steps: [], status: "dropped", attempts: 0 },
      { play: "need_to_think", words: "think", steps: [], status: "open", attempts: 0 },
    ]);
    expect(withPendingObjections(stored, [], playbook)).toBe(stored);
  });
});

describe("ASKS_FOR_PERSON", () => {
  it("the person parts of the call-or-time match, and those still count as a call request", () => {
    for (const l of ["Can I talk to a real person, please?", "I'd like to speak with someone from your team", "Have someone call me", "אפשר לדבר עם נציג?"]) {
      expect(ASKS_FOR_PERSON.test(l), l).toBe(true);
      expect(buyerAskedForCallOrTime([{ role: "buyer", text: l }]), l).toBe(true);
    }
    for (const l of ["Call me back tomorrow", "Thank you. Goodbye.", "Remind me later"]) expect(ASKS_FOR_PERSON.test(l), l).toBe(false);
  });
});

describe("a ready quote's stage", () => {
  it("keeps the title, Moves on when, Prices and the latest quote; drops Do and If lines", () => {
    const block = ["## Stage now: 5 Order form", "The quote is with the buyer.", "Do: if the buyer agrees, call send_order_form.", "If the buyer has a question: answer it.", "Moves on when: the link is sent.", "Prices: only from the quote result.", "Latest quote Q-1: 6 × sensor."].join("\n");
    expect(quoteStage(block)).toBe(["## Stage now: 5 Order form", "Moves on when: the link is sent.", "Prices: only from the quote result.", "Latest quote Q-1: 6 × sensor."].join("\n"));
  });
});

describe("the latest quote's line", () => {
  it("each item with its quantity; none without lines; a new quote is a new stage key", () => {
    const line = latestQuoteLine({ number: "Q-7", lines: [{ item: "wireless fridge sensor", qty: 6 }, { item: "kitchen hub", qty: 2 }] });
    expect(line).toBe("Latest quote Q-7: 6 × wireless fridge sensor, 2 × kitchen hub.");
    expect(latestQuoteLine(null)).toBeNull();
    expect(latestQuoteLine({ number: "Q-7", lines: [] })).toBeNull();
    const block = "## Stage now: 5 Order form\nMoves on when: the link is sent.";
    expect(callStageKey(`${block}\n${line}`)).not.toBe(callStageKey(block));
    expect(callStageKey(`${block}\nLatest quote Q-8: 3 × wireless fridge sensor.`)).not.toBe(callStageKey(`${block}\n${line}`));
    expect(callStageKey(block)).toBe("5 Order form|");
  });
});
