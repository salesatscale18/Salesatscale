/**
 * playbook-v8 `no_longer_true` (validate.ts parseNoLongerTrue): an entry is kept only when its kind and text name an
 * item of the working playbook (service.ts playbookItemTargets) and a quote from a new or changed source backs it.
 * Each keep and drop reason. Pure: no database, no model.
 */
import { describe, expect, it } from "vitest";
import type { Playbook } from "@/db/schema";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { corpusIndex, playbookItemTargets, updateTargets } from "@/lib/pipeline/service";
import { matchPlaybookItem, parseNoLongerTrue, parsePlaybookOutput } from "@/lib/pipeline/validate";

const NOTE = "11111111-1111-4111-8111-111111111111";
const CALL = "22222222-2222-4222-8222-222222222222";
const index = corpusIndex([
  { id: NOTE, kind: "note", title: "Owner note", language: "en", sections: [{ position: 0, locator: "note", heading: null, text: "A monthly plan of three or more locations may get 5% off. A quote follows within 7 working days." }] },
  { id: CALL, kind: "call", title: "Call 1", language: "en", sections: [{ position: 0, locator: "00:10", heading: "Rep", text: "We never give a discount on a monthly plan." }] },
]);
const pb: Playbook = {
  ...defaultPlaybook("Clearline", 1000),
  goal: "Sell online booking to appointment businesses.",
  fields: [{ key: "locations", label: "Number of locations", stage: "before_quote", example: "How many locations do you have?" }],
  objections: [{ objection: "It is too expensive.", answer: "Compare it with one no-show a month." }],
  neverDo: ["promise a date", "offer a discount on a monthly plan"],
  plays: { price_early: { facts: [{ text: "No price before the survey." }, { text: "A structured quote follows within 10 working days." }], own: { when: "The buyer asks for a price first.", do: ["Ask about the sites.", "Give the range."], example: "e", notThis: "n" } } },
  exceptions: [{ id: "ex-1", text: "Free installation from 3 sites", approvedAt: "2026-12-01T00:00:00Z", approvedBy: null }],
};
const current = playbookItemTargets(pb);
const note = (quote: string) => ({ source_id: NOTE, locator: "note", quote });
const call = (quote: string) => ({ source_id: CALL, locator: "00:10", quote });
const changed = new Set([NOTE]);

describe("the items of the working playbook, with their references", () => {
  it("every kind can be named; fields, plays and exceptions by their stable keys; list items by position", () => {
    const find = (kind: Parameters<typeof matchPlaybookItem>[1], text: string) => matchPlaybookItem(current, kind, text)?.ref ?? null;
    expect(find("goal", "Sell online booking to appointment businesses")).toEqual({ kind: "goal" });
    expect(find("tone", pb.tone)).toEqual({ kind: "tone" });
    expect(find("field", "Number of locations")).toEqual({ kind: "field", key: "locations" });
    expect(find("field", "How many locations do you have?")).toEqual({ kind: "field", key: "locations" });
    expect(find("discovery_question", "How many locations do you have")).toEqual({ kind: "discovery_question", key: "locations" });
    expect(find("objection", "Compare it with one no-show a month.")).toEqual({ kind: "objection", index: 0 });
    expect(find("never", "Never offer a discount on a monthly plan.")).toEqual({ kind: "never", index: 1 });
    expect(find("play_content", "A structured quote follows within 10 working days")).toEqual({ kind: "play_content", play: "price_early", index: 1 });
    expect(find("play_card", "Give the range.")).toEqual({ kind: "play_card", play: "price_early" });
    expect(find("limit", "Free installation from 3 sites")).toEqual({ kind: "limit", setting: "exception", id: "ex-1" });
    expect(find("limit", pb.handOffWhen)).toEqual({ kind: "limit", setting: "hand_off" });
    // Same text, another kind: not that item.
    expect(find("never", "Number of locations")).toBeNull();
  });

  it("updateTargets still offers the playbook's never-do rules, example questions and play facts", () => {
    expect(updateTargets(pb, []).map((t) => `${t.kind}|${t.target}`)).toEqual([
      "discovery_question|How many locations do you have?", "never|promise a date", "never|offer a discount on a monthly plan",
      "play_content|No price before the survey.", "play_content|A structured quote follows within 10 working days.",
    ]);
  });
});

describe("no_longer_true: keep and drop reasons", () => {
  const entry = (kind: string, text: string, evidence: unknown[], why = "The source now says something else.") => ({ kind, text, why, evidence });

  it("kept: a named playbook item and a quote from a new or changed source (the item's stored text, only that evidence)", () => {
    const r = parseNoLongerTrue([
      entry("never", "offer a discount on a monthly plan", [note("A monthly plan of three or more locations may get 5% off"), call("We never give a discount on a monthly plan")], "Monthly plans of three or more locations may now get 5% off."),
      entry("play_content", "A structured quote follows within 10 working days.", [note("A quote follows within 7 working days")]),
    ], index, current, changed);
    expect(r.items).toEqual([
      { kind: "never", ref: { kind: "never", index: 1 }, text: "offer a discount on a monthly plan", why: "Monthly plans of three or more locations may now get 5% off.", evidence: [{ sourceId: NOTE, locator: "note", quote: "A monthly plan of three or more locations may get 5% off" }] },
      { kind: "play_content", ref: { kind: "play_content", play: "price_early", index: 1 }, text: "A structured quote follows within 10 working days.", why: "The source now says something else.", evidence: [{ sourceId: NOTE, locator: "note", quote: "A quote follows within 7 working days" }] },
    ]);
    expect(r.dropped).toEqual({ incomplete: 0, firstAnalysis: 0, unknownItem: 0, notFromChangedSource: 0, duplicate: 0 });
  });

  it("dropped, each reason counted", () => {
    const r = parseNoLongerTrue([
      entry("rule", "offer a discount on a monthly plan", [note("A monthly plan of three or more locations may get 5% off")]), // incomplete: unknown kind
      entry("never", "", [note("A monthly plan of three or more locations may get 5% off")]), // incomplete: no text
      entry("never", "offer a discount on a monthly plan", [note("A monthly plan of three or more locations may get 5% off")], ""), // incomplete: no why
      entry("never", "offer a discount on yearly plans", [note("A monthly plan of three or more locations may get 5% off")]), // unknown item
      entry("objection", "offer a discount on a monthly plan", [note("A monthly plan of three or more locations may get 5% off")]), // unknown item: another kind
      entry("never", "offer a discount on a monthly plan", [call("We never give a discount on a monthly plan")]), // only an unchanged source
      entry("never", "promise a date", [note("words that are not in the note")]), // the quote is nowhere
      entry("never", "offer a discount on a monthly plan", [note("A monthly plan of three or more locations may get 5% off")]),
      entry("never", "Never offer a discount on a monthly plan.", [note("A monthly plan of three or more locations may get 5% off")]), // duplicate
    ], index, current, changed);
    expect(r.items).toHaveLength(1);
    expect(r.dropped).toEqual({ incomplete: 3, firstAnalysis: 0, unknownItem: 2, notFromChangedSource: 2, duplicate: 1 });
  });

  it("a first analysis keeps none (no earlier playbook to contradict); a missing list is not measured", () => {
    const r = parseNoLongerTrue([entry("never", "offer a discount on a monthly plan", [note("A monthly plan of three or more locations may get 5% off")])], index, current, null);
    expect(r.items).toEqual([]);
    expect(r.dropped.firstAnalysis).toBe(1);
    expect(parseNoLongerTrue(undefined, index, current, changed).items).toBeNull();
    expect(parseNoLongerTrue([], index, current, changed).items).toEqual([]);
  });

  it("parsePlaybookOutput returns the list beside the suggestions (none kept without the changed sources)", () => {
    const out = { no_longer_true: [entry("never", "offer a discount on a monthly plan", [note("A monthly plan of three or more locations may get 5% off")])] };
    const kept = parsePlaybookOutput(out, index, { current, changedSources: changed });
    expect(kept.noLongerTrue).toHaveLength(1);
    expect(kept.suggestions).toEqual([]);
    expect(parsePlaybookOutput(out, index, { current }).noLongerTrueDropped.firstAnalysis).toBe(1);
    expect(parsePlaybookOutput({}, index, { current, changedSources: changed }).noLongerTrue).toBeNull();
  });
});
