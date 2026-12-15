/**
 * playbook-v8 (pure parts): the seller's earlier decisions and the new or changed sources in stage 2's data, and the
 * optional `updates` field (the item a suggestion is a newer version of): validation, identity, in-place merge and
 * risk. No database, no model.
 */
import { describe, expect, it } from "vitest";
import type { PlayKey, Playbook } from "@/db/schema";
import { contentKey, cutAtWord, suggestionItemText, targetKey } from "@/lib/pipeline/identity";
import { MAX_NEVER, mergeSuggestionsReport, type MergeItem } from "@/lib/pipeline/merge";
import {
  PLAYBOOK_INSTRUCTION, PLAYBOOK_INSTRUCTION_V7, playbookInstruction, playbookInstructionV7, PROMPT_VERSION,
  V8_DATA_LIST_ADDITION, V8_DATA_KEYS, V8_EARLIER_SUGGESTIONS_LINE, V8_NEW_OR_CHANGED_LINE, V8_NO_LONGER_TRUE_LINE, V8_UPDATES_LINE, type PlaybookStageData,
} from "@/lib/pipeline/prompts/playbook";
import { PIPELINE_TOOLS, PLAYBOOK_TOOL, UPDATES_DESCRIPTION } from "@/lib/pipeline/prompts/system";
import { suggestionRisk } from "@/lib/pipeline/risk";
import { EARLIER_MAX, EARLIER_TEXT_MAX, earlierSuggestions, newOrChangedSources, updateTargets } from "@/lib/pipeline/service";
import { matchUpdateTarget, parsePlaybookOutput, type CorpusIndex, type SuggestionKind, type SuggestionPayload } from "@/lib/pipeline/validate";
import { PLAY_CONTENT_MAX } from "@/lib/agent/play-limits";

const never = (rule: string, updates?: string): SuggestionPayload => ({ kind: "never", rule, ruleHe: "", ...(updates ? { updates } : {}) });
const dq = (question: string, updates?: string): SuggestionPayload => ({ kind: "discovery_question", label: "L", question, questionHe: "", askedInCalls: 0, stage: "optional", ...(updates ? { updates } : {}) });
const fact = (play: PlayKey, content: string, updates?: string): SuggestionPayload => ({ kind: "play_content", play, content, ...(updates ? { updates } : {}) });

const base: Playbook = {
  agentName: "A", goal: "G", tone: "T", outcomes: { orderForm: true, bankTransfer: true, meeting: true },
  fields: [{ key: "sites", label: "Number of sites", stage: "before_quote", example: "How many sites do you have?" }, { key: "today", label: "Today", stage: "optional", example: "How do you book today?" }],
  objections: [], maxDiscountBp: 0, offerMeetingWhen: "", handOffWhen: "",
  neverDo: ["promise dates", "give a discount on a monthly plan", "name other customers"],
  plays: { value: { facts: [{ text: "Reminders halve no-shows in two months.", source: "Sheet p.1" }, { text: "Deposits pay for a no-show." }] } },
};
const merge = (p: Playbook, items: MergeItem[]) => mergeSuggestionsReport(p, items);

// ---------------------------------------------------------------------------
// The prompt and the tool
// ---------------------------------------------------------------------------

describe("playbook-v8 instruction", () => {
  it("is v7 with the four lines after the leave-out line and the data list extended (nothing else changed)", () => {
    expect(PROMPT_VERSION).toBe("playbook-v8");
    expect(PLAYBOOK_INSTRUCTION).toContain(`the current playbook, the order-form field keys, ${V8_DATA_LIST_ADDITION} and the selling situations (plays) the agent has a default card for.`);
    expect(PLAYBOOK_INSTRUCTION).toContain(`- Leave out anything the current playbook already says with the same meaning. Use only items you can support with evidence from the corpus.\n${V8_NEW_OR_CHANGED_LINE}\n${V8_EARLIER_SUGGESTIONS_LINE}\n${V8_UPDATES_LINE}\n${V8_NO_LONGER_TRUE_LINE}\n- Evidence must cite`);
    const back = PLAYBOOK_INSTRUCTION.replace(` ${V8_DATA_LIST_ADDITION}`, "").replace(`\n${V8_NEW_OR_CHANGED_LINE}\n${V8_EARLIER_SUGGESTIONS_LINE}\n${V8_UPDATES_LINE}\n${V8_NO_LONGER_TRUE_LINE}`, "");
    expect(back).toBe(PLAYBOOK_INSTRUCTION_V7);
    // Owner rule: no length-aim sentence in the new wording.
    for (const line of [V8_DATA_LIST_ADDITION, V8_NEW_OR_CHANGED_LINE, V8_EARLIER_SUGGESTIONS_LINE, V8_UPDATES_LINE, UPDATES_DESCRIPTION]) {
      expect(line).not.toMatch(/\b(at most|characters|words|short|brief|length)\b/i);
    }
    // The owner-approved wording (14 Dec 2026), character for character (its "the source's words" is no length aim).
    expect(V8_NO_LONGER_TRUE_LINE).toBe("- no_longer_true: items of the current playbook that a new or changed source now contradicts (a rule that was lifted, a number or a condition that changed, something the company stopped doing). Copy the item's text exactly and give the source's words as evidence. An item the sources only fail to mention is not contradicted. Still return the new version where it belongs. Leave the list empty when nothing is contradicted.");
    expect(PLAYBOOK_INSTRUCTION_V7).not.toContain("no_longer_true");
  });

  it("a first analysis sends no new data key; v7 builds the same data bytes", () => {
    const data: PlaybookStageData = { facts: [{ topic: "T", statement: "S.", status: "approved" }], catalog: [], playbook: null, calls: 2 };
    const v8 = playbookInstruction(data);
    const json = (s: string) => s.slice(s.indexOf("<data>\n") + 7, s.lastIndexOf("\n</data>"));
    for (const k of V8_DATA_KEYS) expect(json(v8)).not.toContain(k);
    expect(json(playbookInstructionV7(data))).toBe(json(v8));
    expect(playbookInstructionV7(data).startsWith(PLAYBOOK_INSTRUCTION_V7)).toBe(true);
  });

  it("the new keys come after current_playbook, in a fixed order; v7 leaves them out", () => {
    const data: PlaybookStageData = {
      facts: [], catalog: [], playbook: { neverDo: [] }, calls: 0, newOrChangedSources: ["s1"],
      earlierSuggestions: { removed: [{ kind: "never", text: "x" }], rewritten: [], waiting: [] },
    };
    const parsed = JSON.parse(playbookInstruction(data).split("<data>\n")[1].split("\n</data>")[0]) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(["calls_in_corpus", "order_form_keys", "facts", "catalog", "current_playbook", "new_or_changed_sources", "earlier_suggestions", "plays"]);
    expect(parsed.earlier_suggestions).toEqual({ removed: [{ kind: "never", text: "x" }], rewritten: [], waiting: [] });
    expect(playbookInstructionV7(data)).not.toMatch(/new_or_changed_sources|earlier_suggestions/);
    expect(playbookInstruction(data)).toBe(playbookInstruction(structuredClone(data)));
  });

  it("the tool: an optional updates string on never, discovery_questions and play_content items only", () => {
    const schema = PIPELINE_TOOLS.find((t) => t.name === PLAYBOOK_TOOL)!.input_schema as unknown as { properties: Record<string, { items?: { properties: Record<string, { description?: string }>; required: string[] } }> };
    for (const k of ["never", "discovery_questions", "play_content"]) {
      const item = schema.properties[k].items!;
      expect(item.properties.updates).toEqual({ type: "string", description: UPDATES_DESCRIPTION });
      expect(item.required).not.toContain("updates");
    }
    for (const k of ["fields", "objections", "limits", "play_cards", "catalog_items"]) expect(schema.properties[k].items!.properties.updates).toBeUndefined();
    expect(UPDATES_DESCRIPTION).toBe("The text of the current playbook item, or waiting suggestion, this is a newer version of, copied exactly; an empty string when the item is new.");
  });

  it("the tool: a required no_longer_true list of {kind, text, why, evidence}, with the owner-approved descriptions", () => {
    type Prop = { type?: string; enum?: string[]; description?: string; items?: { properties: Record<string, Prop>; required: string[] } };
    const schema = PIPELINE_TOOLS.find((t) => t.name === PLAYBOOK_TOOL)!.input_schema as unknown as { properties: Record<string, Prop>; required: string[] };
    const nlt = schema.properties.no_longer_true;
    expect(schema.required).toContain("no_longer_true");
    expect(nlt.description).toBe("Items of the current playbook that a new or changed source now contradicts.");
    expect(nlt.items!.required).toEqual(["kind", "text", "why", "evidence"]);
    expect(nlt.items!.properties.kind).toEqual({
      type: "string", enum: ["goal", "tone", "field", "objection", "limit", "never", "discovery_question", "play_content", "play_card"], description: "The kind of the playbook item.",
    });
    expect(nlt.items!.properties.text).toEqual({ type: "string", description: "The item's text in the current playbook, copied exactly." });
    expect(nlt.items!.properties.why).toEqual({ type: "string", description: "One sentence: what the source now says instead." });
    // The evidence shape and description are the other items' own.
    expect(nlt.items!.properties.evidence).toEqual(schema.properties.never.items!.properties.evidence);
  });
});

// ---------------------------------------------------------------------------
// The data builders
// ---------------------------------------------------------------------------

describe("earlier_suggestions", () => {
  const at = (n: number) => new Date(Date.UTC(2026, 11, 1, 0, n));
  const row = (id: string, payload: SuggestionPayload, created: number, decided?: number) => ({ id, kind: payload.kind as SuggestionKind, payload, createdAt: at(created), decidedAt: decided === undefined ? null : at(decided) });

  it("removed and rewritten newest decision first, waiting newest first; ties by id; omitted when all are empty", () => {
    const out = earlierSuggestions({
      removed: [row("a", never("old rule"), 1, 5), row("b", never("newer rule"), 2, 9), row("c", never("same time"), 3, 9)],
      rewritten: [row("d", { kind: "tone", text: "Plain.", textHe: "" }, 1, 3)],
      waiting: [row("e", dq("First?"), 1), row("f", dq("Second?"), 4)],
    });
    expect(out).toEqual({
      removed: [{ kind: "never", text: "same time" }, { kind: "never", text: "newer rule" }, { kind: "never", text: "old rule" }],
      rewritten: [{ kind: "tone", text: "Plain." }],
      waiting: [{ kind: "discovery_question", text: "Second?" }, { kind: "discovery_question", text: "First?" }],
    });
    expect(earlierSuggestions({ removed: [], rewritten: [], waiting: [] })).toBeUndefined();
    // Same rows in another order: same result.
    expect(earlierSuggestions({ removed: [row("c", never("same time"), 3, 9), row("a", never("old rule"), 1, 5), row("b", never("newer rule"), 2, 9)], rewritten: [], waiting: [] })!.removed)
      .toEqual(out!.removed);
  });

  it("caps each list, keeps one of the same kind and text, and cuts long texts at a word", () => {
    const many = Array.from({ length: 100 }, (_, i) => row(`r${String(i).padStart(3, "0")}`, never(`rule number ${i}`), i, i));
    const out = earlierSuggestions({ removed: many, rewritten: many, waiting: many })!;
    expect([out.removed.length, out.rewritten.length, out.waiting.length]).toEqual([EARLIER_MAX.removed, EARLIER_MAX.rewritten, EARLIER_MAX.waiting]);
    expect(out.removed[0].text).toBe("rule number 99");
    const dup = earlierSuggestions({ removed: [row("x", never("Same rule"), 1, 1), row("y", never("same rule."), 2, 2), row("z", dq("same rule"), 3, 3)], rewritten: [], waiting: [] })!;
    expect(dup.removed).toEqual([{ kind: "discovery_question", text: "same rule" }, { kind: "never", text: "same rule." }]);
    const long = fact("value", `${"word ".repeat(100)}end`);
    const cut = earlierSuggestions({ removed: [], rewritten: [], waiting: [row("l", long, 1)] })!.waiting[0].text;
    expect(cut.length).toBeLessThanOrEqual(EARLIER_TEXT_MAX);
    expect(cut).toMatch(/^word( word)*…$/);
  });

  it("the main text of each kind", () => {
    expect(suggestionItemText({ kind: "objection", objection: "Too dear", objectionHe: "", answer: "Ask why.", answerHe: "", outcome: "" })).toBe("Too dear — Ask why.");
    expect(suggestionItemText({ kind: "field", key: "k", label: "Sites", labelHe: "", stage: "before_quote", example: "How many?", exampleHe: "", askedInCalls: 0 })).toBe("Sites: How many?");
    expect(suggestionItemText(never("x"))).toBe("x");
    expect(cutAtWord("short", 300)).toBe("short");
    expect(cutAtWord("aaaa bbbb cccc", 10)).toBe("aaaa bbbb…");
  });
});

describe("new_or_changed_sources", () => {
  const list = [{ id: "c", changed: true }, { id: "a", changed: false }, { id: "b", changed: true }];
  it("the changed ids, sorted; [] when none; omitted on a first analysis and when it would name every source", () => {
    expect(newOrChangedSources(list, false)).toEqual(["b", "c"]);
    expect(newOrChangedSources(list.map((s) => ({ ...s, changed: false })), false)).toEqual([]);
    expect(newOrChangedSources(list, true)).toBeUndefined();
    expect(newOrChangedSources(list.map((s) => ({ ...s, changed: true })), false)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// updates: validation
// ---------------------------------------------------------------------------

describe("updates: kept only when it names an item that exists", () => {
  const index: CorpusIndex = new Map([["s", { kind: "text", title: "t", locators: new Set(["note"]), sections: [{ locator: "note", text: "q" }] }]]);
  const e = [{ source_id: "s", locator: "note", quote: "q" }];
  const waiting = [never("waiting rule", "promise dates"), fact("proof", `Harbour Physio cut no-shows. ${"x ".repeat(200)}end`), dq("What made you look now?")];
  const updatable = updateTargets(base, waiting);
  const parse = (raw: Record<string, unknown>) => parsePlaybookOutput(raw, index, { updatable });

  it("the targets: playbook rules, field examples, play facts, and waiting suggestions (full and cut text)", () => {
    expect(updatable.filter((t) => t.kind === "never").map((t) => t.target)).toEqual(["promise dates", "give a discount on a monthly plan", "name other customers", "promise dates"]);
    expect(updatable.filter((t) => t.kind === "discovery_question").map((t) => t.target)).toEqual(["How many sites do you have?", "How do you book today?", "What made you look now?"]);
    expect(updatable.filter((t) => t.kind === "play_content").map((t) => [t.play, t.target.slice(0, 20)])).toEqual([["value", "Reminders halve no-s"], ["value", "Deposits pay for a n"], ["proof", "Harbour Physio cut n"]]);
    expect(matchUpdateTarget(updatable, "never", "Promise dates.")).toBe("promise dates");
  });

  it("match: kept as the item's text; no match, wrong kind or wrong play: dropped and counted", () => {
    const r = parse({
      never: [
        { rule: "Never give a discount on a monthly plan of one or two locations", rule_he: "", updates: "Never give a discount on a monthly plan.", evidence: e },
        { rule: "promise delivery times", rule_he: "", updates: "promise anything", evidence: e },
        { rule: "talk about rivals", rule_he: "", updates: "", evidence: e },
        // A waiting suggestion that itself updates a playbook rule: the new one keeps that rule as its target.
        { rule: "promise any date", rule_he: "", updates: "waiting rule", evidence: e },
      ],
      discovery_questions: [
        { label: "Sites", question: "How many sites and rooms?", question_he: "", role: "before_quote", asked_in_calls: 1, updates: "How many sites do you have?", evidence: e },
        { label: "Rule", question: "Do you promise dates?", question_he: "", role: "helpful", asked_in_calls: 0, updates: "promise dates", evidence: e },
      ],
      play_content: [
        { play: "value", content: "Reminders cut no-shows by 60% in two months.", updates: "Reminders halve no-shows in two months.", evidence: e },
        { play: "fit", content: "Deposits pay for every no-show.", updates: "Deposits pay for a no-show.", evidence: e },
        // The cut text the model was shown in earlier_suggestions.
        { play: "proof", content: "Harbour Physio cut no-shows by half.", updates: cutAtWord(waiting[1].kind === "play_content" ? waiting[1].content : "", EARLIER_TEXT_MAX), evidence: e },
      ],
    });
    const byText = (t: string) => r.suggestions.find((s) => suggestionItemText(s.payload) === t)!.payload as { updates?: string };
    expect(byText("give a discount on a monthly plan of one or two locations").updates).toBe("give a discount on a monthly plan");
    expect(byText("promise delivery times").updates).toBeUndefined();
    expect(byText("talk about rivals").updates).toBeUndefined();
    expect(byText("promise any date").updates).toBe("promise dates");
    expect(byText("How many sites and rooms?").updates).toBe("How many sites do you have?");
    expect(byText("Do you promise dates?").updates).toBeUndefined(); // a never-do rule's text, not a question's
    expect(byText("Reminders cut no-shows by 60% in two months.").updates).toBe("Reminders halve no-shows in two months.");
    expect(byText("Deposits pay for every no-show.").updates).toBeUndefined(); // a fact of another play
    expect(byText("Harbour Physio cut no-shows by half.").updates).toMatch(/^Harbour Physio cut no-shows\. x x/);
    // One play fact per play and run (validate.ts). Unmatched: "promise anything", the question naming a rule, the fact of another play.
    expect(r.updatesUnmatched).toBe(3);
  });

  it("naming itself is no update, and is not counted", () => {
    const r = parse({ never: [{ rule: "promise dates", rule_he: "", updates: "promise dates", evidence: e }] });
    expect(r.suggestions[0].payload).toEqual({ kind: "never", rule: "promise dates", ruleHe: "" });
    expect(r.updatesUnmatched).toBe(0);
  });

  it("without a list of items (a first analysis), every updates is dropped and counted", () => {
    const r = parsePlaybookOutput({ never: [{ rule: "a", rule_he: "", updates: "b", evidence: e }] }, index);
    expect(r.suggestions[0].payload).toEqual({ kind: "never", rule: "a", ruleHe: "" });
    expect(r.updatesUnmatched).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// updates: identity, merge, risk
// ---------------------------------------------------------------------------

describe("updates: identity", () => {
  it("takes the target of the item it updates; its content key stays its own content", () => {
    expect(targetKey(never("give no discount below three sites", "give a discount on a monthly plan"))).toBe(targetKey(never("give a discount on a monthly plan")));
    expect(contentKey(never("give no discount below three sites", "give a discount on a monthly plan"))).toBe(contentKey(never("give no discount below three sites")));
    expect(targetKey(dq("How many rooms?", "How many sites do you have?"))).toBe(targetKey(dq("How many sites do you have?")));
    expect(contentKey(dq("How many rooms?", "How many sites do you have?"))).toBe(contentKey(dq("How many rooms?")));
    expect(targetKey(fact("value", "New.", "Old."))).toBe(targetKey(fact("value", "Old.")));
    expect(targetKey(fact("value", "New.", "Old."))).not.toBe(targetKey(fact("proof", "Old.")));
    expect(contentKey(fact("value", "New.", "Old."))).toBe(contentKey(fact("value", "New.")));
  });
});

describe("updates: merged in place", () => {
  it("a never-do rule replaces the rule it names at the same position", () => {
    const r = merge(base, [{ payload: never("give a discount on a monthly plan of one or two locations", "give a discount on a monthly plan") }]);
    expect(r.outcomes).toEqual([{ result: "replaces", before: "give a discount on a monthly plan" }]);
    expect(r.playbook.neverDo).toEqual(["promise dates", "give a discount on a monthly plan of one or two locations", "name other customers"]);
    // Without updates: added at the end, unchanged behaviour.
    expect(merge(base, [{ payload: never("give a discount on a monthly plan of one or two locations") }]).playbook.neverDo).toHaveLength(4);
    // The new text already there: the same.
    expect(merge(base, [{ payload: never("name other customers", "promise dates") }]).outcomes).toEqual([{ result: "same" }]);
    // The named item is not in the playbook (a waiting suggestion): added as usual.
    expect(merge(base, [{ payload: never("x", "a rule nobody has") }]).outcomes).toEqual([{ result: "added" }]);
  });

  it("a full never-do list still takes a replacement in place (a new rule does not fit)", () => {
    const full = { ...base, neverDo: Array.from({ length: MAX_NEVER }, (_, i) => `rule ${i}`) };
    expect(merge(full, [{ payload: never("rule five, changed", "rule 5") }]).outcomes).toEqual([{ result: "replaces", before: "rule 5" }]);
    expect(merge(full, [{ payload: never("a new rule") }]).outcomes).toEqual([{ result: "full", limit: MAX_NEVER }]);
  });

  it("a discovery question replaces the example of the field it names; key, label and stage stay", () => {
    const r = merge(base, [{ payload: dq("How many sites and treatment rooms do you have?", "How many sites do you have?") }]);
    expect(r.outcomes).toEqual([{ result: "replaces", before: "How many sites do you have?" }]);
    expect(r.playbook.fields).toEqual([{ key: "sites", label: "Number of sites", stage: "before_quote", example: "How many sites and treatment rooms do you have?" }, base.fields[1]]);
    expect(merge(base, [{ payload: dq("How do you book today?", "How many sites do you have?") }]).outcomes).toEqual([{ result: "same" }]);
  });

  it("a play fact replaces the fact it names at its position, with the new text and source; size limits hold", () => {
    const r = merge(base, [{ payload: fact("value", "Reminders cut no-shows by 60% in two months.", "Reminders halve no-shows in two months."), source: "New sheet p.2" }]);
    expect(r.outcomes).toEqual([{ result: "replaces", before: "Reminders halve no-shows in two months." }]);
    expect(r.playbook.plays?.value?.facts).toEqual([{ text: "Reminders cut no-shows by 60% in two months.", source: "New sheet p.2" }, { text: "Deposits pay for a no-show." }]);
    // Another play's fact is not touched: added to its own play.
    expect(merge(base, [{ payload: fact("proof", "New proof.", "Deposits pay for a no-show.") }]).playbook.plays?.value?.facts).toHaveLength(2);
    // A replacement that takes the play past its size limit is not merged.
    // Seven facts of 570 characters: 3,990 of the 4,000 a play may hold.
    const big: Playbook = { ...base, plays: { value: { facts: Array.from({ length: 7 }, (_, i) => ({ text: `${i} ${"y".repeat(568)}` })) } } };
    const old = big.plays!.value!.facts![0].text;
    expect(merge(big, [{ payload: fact("value", "z".repeat(PLAY_CONTENT_MAX), old) }]).outcomes).toEqual([{ result: "too_big" }]);
    expect(merge(big, [{ payload: fact("value", "short", old) }]).outcomes).toEqual([{ result: "replaces", before: old }]);
  });
});

describe("updates: risk", () => {
  it("a replacement is decided alone; the old text it names is not checked for money words", () => {
    const s = { kind: "never" as const, payload: never("promise any date", "give a 10% discount") };
    expect(suggestionRisk(s, { result: "replaces" })).toBe("alone");
    expect(suggestionRisk(s, { result: "added" })).toBe("low");
  });
});
