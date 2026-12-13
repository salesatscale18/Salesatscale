/**
 * Updating an existing playbook from suggestions: every item gets an outcome
 * (added, the same, replaces the company's text, does not fit), items keep a
 * stable identity from one analysis to the next, and an item that replaces
 * the company's own text is never low risk. Pure functions only.
 */
import { describe, expect, it } from "vitest";
import type { Playbook } from "@/db/schema";
import { contentKey, targetKey } from "@/lib/pipeline/identity";
import { MAX_NEVER, MAX_OBJECTIONS, mergeSuggestionsReport, notMerged, type MergeItem } from "@/lib/pipeline/merge";
import { groupByRisk, suggestionRisk } from "@/lib/pipeline/risk";
import type { SuggestionKind, SuggestionPayload } from "@/lib/pipeline/validate";

const base: Playbook = {
  agentName: "A", goal: "Default goal", tone: "Our own tone", outcomes: { orderForm: true, bankTransfer: true, meeting: true },
  fields: [{ key: "sites", label: "Number of sites", stage: "before_quote" }],
  objections: [{ objection: "Too expensive", answer: "Seller answer", source: "Call 01:00" }], maxDiscountBp: 500, offerMeetingWhen: "", handOffWhen: "", neverDo: ["promise dates"],
};
const goal = (text: string): SuggestionPayload => ({ kind: "goal", text, textHe: "" });
const tone = (text: string): SuggestionPayload => ({ kind: "tone", text, textHe: "" });
const objection = (o: string, answer: string): SuggestionPayload => ({ kind: "objection", objection: o, objectionHe: "", answer, answerHe: "", outcome: "" });
const never = (rule: string): SuggestionPayload => ({ kind: "never", rule, ruleHe: "" });
const report = (p: Playbook, payloads: SuggestionPayload[], defaults = {}) => mergeSuggestionsReport(p, payloads.map((payload): MergeItem => ({ payload })), defaults);

describe("merge outcomes", () => {
  it("says which text a goal or tone replaces; a starting text is not the company's own", () => {
    const r = report(base, [goal("New goal"), tone("New tone"), tone("new tone.")], { goal: "Default goal", tone: "Another default" });
    expect(r.outcomes).toEqual([{ result: "added" }, { result: "replaces", before: "Our own tone" }, { result: "same" }]);
    expect(r.playbook).toMatchObject({ goal: "New goal", tone: "New tone" });
    expect(report(base, [goal("  ")]).outcomes).toEqual([{ result: "empty" }]);
    // No defaults known: any text there counts as the company's.
    expect(report(base, [goal("New goal")]).outcomes).toEqual([{ result: "replaces", before: "Default goal" }]);
  });

  it("an opening: replaces the topics and question that are there; the same opening changes nothing", () => {
    const opener: SuggestionPayload = { kind: "opener", leadsAskAbout: "Cold rooms", openingQuestion: "What do you store?", topics: [{ en: "Cold rooms" }] };
    const first = report(base, [opener]);
    expect(first.outcomes).toEqual([{ result: "added" }]);
    expect(report(first.playbook, [opener]).outcomes).toEqual([{ result: "same" }]);
    const next: SuggestionPayload = { kind: "opener", leadsAskAbout: "Freezers", openingQuestion: "", topics: [{ en: "Freezers" }] };
    expect(report(first.playbook, [next]).outcomes).toEqual([{ result: "replaces", before: "Cold rooms — What do you store?" }]);
  });

  it("an objection the playbook has keeps its wording; a new answer replaces the answer and names it", () => {
    const r = report(base, [objection("too expensive!", "Value first."), objection("Too expensive", "Value first"), objection("It is too expensive", "Other")]);
    expect(r.outcomes).toEqual([
      { result: "replaces", before: "Seller answer", target: "Too expensive" },
      { result: "same" },
      // Other words: a new objection, not an update.
      { result: "added" },
    ]);
    expect(r.playbook.objections[0]).toEqual({ objection: "Too expensive", answer: "Value first." });
    expect(base.objections[0].answer).toBe("Seller answer"); // input not changed
  });

  it("a full list: the item is not merged and says the limit", () => {
    const full: Playbook = {
      ...base,
      objections: Array.from({ length: MAX_OBJECTIONS }, (_, i) => ({ objection: `Objection ${i}`, answer: "a" })),
      neverDo: Array.from({ length: MAX_NEVER }, (_, i) => `rule ${i}`),
    };
    const r = report(full, [objection("Something new", "x"), objection("Objection 3", "better"), never("another rule"), never("Rule 4")]);
    expect(r.outcomes).toEqual([
      { result: "full", limit: MAX_OBJECTIONS },
      // Updating an item that is there needs no room.
      { result: "replaces", before: "a", target: "Objection 3" },
      { result: "full", limit: MAX_NEVER },
      { result: "same" },
    ]);
    expect(r.outcomes.map(notMerged)).toEqual([true, false, true, false]);
    expect(r.playbook.objections).toHaveLength(MAX_OBJECTIONS);
    expect(r.playbook.neverDo).toHaveLength(MAX_NEVER);
  });

  it("limits and item texts are applied where they live, never merged", () => {
    const r = report(base, [{ kind: "limit", rule: "Up to 8% off", ruleHe: "", maxDiscountPercent: 8 }, { kind: "catalog_item", sku: "S-1", plainName: "Sensor", valueLine: "" }]);
    expect(r.outcomes).toEqual([{ result: "elsewhere" }, { result: "elsewhere" }]);
    expect(r.playbook).toEqual(base);
  });
});

describe("a suggestion's identity across analyses", () => {
  it("one target for the versions of a text, one content for the same words", () => {
    expect(targetKey(goal("Sell A"))).toBe(targetKey(goal("Sell B")));
    expect(contentKey(goal("Sell A"))).not.toBe(contentKey(goal("Sell B")));
    expect(contentKey(goal("Sell A."))).toBe(contentKey(goal("sell a")));
    expect(targetKey(objection("Too expensive!", "x"))).toBe(targetKey(objection("too expensive", "y")));
    expect(contentKey(objection("Too expensive", "x"))).not.toBe(contentKey(objection("Too expensive", "y")));
    expect(targetKey(never("Promise dates"))).not.toBe(targetKey(never("Promise prices")));
    const card = (when: string): SuggestionPayload => ({ kind: "play_card", play: "too_expensive", when, do: ["Ask"], example: "e", notThis: "n" } as SuggestionPayload);
    expect(targetKey(card("a"))).toBe(targetKey(card("b")));
    expect(contentKey(card("a"))).not.toBe(contentKey(card("b")));
    const limit = (pct: number): SuggestionPayload => ({ kind: "limit", rule: `Up to ${pct}% off`, ruleHe: "", maxDiscountPercent: pct, setting: "discount" });
    expect(targetKey(limit(5))).toBe(targetKey(limit(7)));
    expect(contentKey(limit(5))).not.toBe(contentKey(limit(7)));
  });
});

describe("risk: replacing the company's own text", () => {
  const s = (id: string, payload: SuggestionPayload, status = "suggested") => ({ id, kind: payload.kind as SuggestionKind, payload, status });
  it("is approved alone, never with the low-risk group", () => {
    expect(suggestionRisk(s("1", tone("Warm")), { result: "replaces" })).toBe("alone");
    expect(suggestionRisk(s("1", tone("Warm")), { result: "added" })).toBe("low");
    expect(suggestionRisk(s("1", tone("Warm")))).toBe("low");
    // Money and legal still comes first.
    expect(suggestionRisk(s("1", tone("Mention the 5-year warranty")), { result: "replaces" })).toBe("money_legal");
    const g = groupByRisk([s("1", tone("Warm")), s("2", goal("Sell"))], new Map([["1", { result: "replaces", before: "Old" } as const], ["2", { result: "added" } as const]]));
    expect(g.alone.map((x) => x.id)).toEqual(["1"]);
    expect(g.low.map((x) => x.id)).toEqual(["2"]);
  });
});
