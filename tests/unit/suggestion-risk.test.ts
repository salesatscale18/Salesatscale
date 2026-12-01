import { describe, expect, it } from "vitest";
import { groupByRisk, mentionsMoneyOrLegal, suggestionRisk } from "@/lib/pipeline/risk";
import type { SuggestionKind, SuggestionPayload } from "@/lib/pipeline/validate";

const s = (payload: SuggestionPayload, status = "suggested") => ({ kind: payload.kind as SuggestionKind, payload, status });

describe("approve by risk", () => {
  it("keeps limits and own play cards out of the low-risk group", () => {
    expect(suggestionRisk(s({ kind: "limit", rule: "Up to 5% off", ruleHe: "", maxDiscountPercent: 5, setting: "discount" }))).toBe("money_legal");
    expect(suggestionRisk(s({ kind: "play_card", play: "too_expensive", when: "Over budget", do: ["Ask"], example: "Okay", notThis: "No" } as unknown as SuggestionPayload))).toBe("alone");
  });

  it("treats tone, questions, fields, goal, opener, play facts, item texts and never-do rules as low risk", () => {
    const low: SuggestionPayload[] = [
      { kind: "tone", text: "Warm and short", textHe: "" },
      { kind: "goal", text: "Book a site visit", textHe: "" },
      { kind: "field", key: "sites", label: "Sites", labelHe: "", stage: "before_quote", example: "3 sites", exampleHe: "", askedInCalls: 4 },
      { kind: "discovery_question", label: "Sites", question: "How many sites?", questionHe: "", askedInCalls: 3 },
      { kind: "never", rule: "Never promise a delivery date", ruleHe: "" },
      { kind: "play_content", play: "too_expensive", content: "Sensors last ten years." } as unknown as SuggestionPayload,
      { kind: "catalog_item", sku: "SEN-1", plainName: "Door sensor", valueLine: "Knows when a door opens." } as unknown as SuggestionPayload,
      // The call outcome is not seller text: "lost on price" does not make it money.
      { kind: "objection", objection: "We already have a system", answer: "Ours adds remote alerts.", objectionHe: "", answerHe: "", outcome: "Lost, 10% cheaper elsewhere" },
    ];
    for (const p of low) expect(suggestionRisk(s(p)), p.kind).toBe("low");
  });

  it("sends any text that names money or a legal promise to one-by-one", () => {
    expect(suggestionRisk(s({ kind: "objection", objection: "Too expensive", answer: "We can give 10% off the first year.", objectionHe: "", answerHe: "", outcome: "" }))).toBe("money_legal");
    expect(suggestionRisk(s({ kind: "never", rule: "Never offer a refund", ruleHe: "" }))).toBe("money_legal");
    expect(suggestionRisk(s({ kind: "catalog_item", sku: "SEN-1", plainName: "Sensor", valueLine: "Only ₪99 a month" } as unknown as SuggestionPayload))).toBe("money_legal");
    expect(suggestionRisk(s({ kind: "tone", text: "Mention the 5-year warranty", textHe: "" }))).toBe("money_legal");
    expect(suggestionRisk(s({ kind: "goal", text: "Close the deal", textHe: "לתת הנחה רק באישור" }))).toBe("money_legal");
    expect(mentionsMoneyOrLegal("Feel free to ask about sizes")).toBe(false);
    expect(mentionsMoneyOrLegal("Installation is free of charge")).toBe(true);
    expect(mentionsMoneyOrLegal("$1,200 per site")).toBe(true);
  });

  it("groups only open suggestions", () => {
    const g = groupByRisk([
      s({ kind: "tone", text: "Warm", textHe: "" }),
      s({ kind: "tone", text: "Short", textHe: "" }, "accepted"),
      s({ kind: "limit", rule: "Exception", ruleHe: "", maxDiscountPercent: 0 }),
    ]);
    expect(g.low).toHaveLength(1);
    expect(g.money_legal).toHaveLength(1);
    expect(g.alone).toHaveLength(0);
  });
});
