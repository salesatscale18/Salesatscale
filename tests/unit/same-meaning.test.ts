/**
 * The same-meaning check after stage 2 (lib/pipeline/same-meaning.ts): field-key reuse, punctuation in keys,
 * candidate picking, vote rules, each outcome, failures keep both, a company's variants stay separate. Scripted
 * answers only: no model is called.
 */
import { describe, expect, it } from "vitest";
import type { PlayKey, Playbook } from "@/db/schema";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { contentKey, targetKey } from "@/lib/pipeline/identity";
import {
  checkSameMeaning, pairVerdict, SAME_MEANING_MAX_PAIRS, SAME_MEANING_MAX_TOKENS, playbookItems, readVote, retarget, reuseFieldKeys, SAME_MEANING_QUESTION, sameMeaningPairs, sameMeaningPrompt,
  type ExistingItem,
} from "@/lib/pipeline/same-meaning";
import { mainScript, overlapScore } from "@/lib/pipeline/similarity";
import { buildPlainParams, ScriptedPipelineLlm } from "@/lib/pipeline/llm";
import { estimateAnalysis } from "@/lib/pipeline/corpus";
import { suggestionRisk } from "@/lib/pipeline/risk";
import { normalizeStatement, type CleanSuggestion, type SuggestionPayload } from "@/lib/pipeline/validate";

const ev = [{ sourceId: "s1", locator: "p.1", quote: "q" }];
const sg = (payload: SuggestionPayload): CleanSuggestion => ({ payload, evidence: ev });
const never = (rule: string, updates?: string): SuggestionPayload => ({ kind: "never", rule, ruleHe: "", ...(updates ? { updates } : {}) });
const dq = (question: string): SuggestionPayload => ({ kind: "discovery_question", label: "L", question, questionHe: "", askedInCalls: 0, stage: "optional" });
const fact = (play: PlayKey, content: string, updates?: string): SuggestionPayload => ({ kind: "play_content", play, content, ...(updates ? { updates } : {}) });
const field = (key: string, label: string, example = ""): SuggestionPayload => ({ kind: "field", key, label, labelHe: "", stage: "optional", example, exampleHe: "", askedInCalls: 0 });
const objection = (o: string, answer: string): SuggestionPayload => ({ kind: "objection", objection: o, objectionHe: "", answer, answerHe: "", outcome: "" });
const exception = (rule: string): SuggestionPayload => ({ kind: "limit", rule, ruleHe: "", maxDiscountPercent: 0, setting: "exception" });
const pb = (over: Partial<Playbook> = {}): Playbook => ({ ...defaultPlaybook("Acme", 500), ...over });

/** A scripted answerer: "yes" for the listed pairs (either order), "no" otherwise; records every prompt. */
function answerer(yes: [string, string][] = [], reply: (prompt: string) => string | Error | undefined = () => undefined) {
  const asked: string[] = [];
  const has = (p: string, a: string, b: string) => p.includes(`A: ${a}\nB: ${b}`) || p.includes(`A: ${b}\nB: ${a}`);
  return {
    asked,
    ask: async (prompt: string) => {
      asked.push(prompt);
      const r = reply(prompt);
      if (r instanceof Error) throw r;
      if (r !== undefined) return r;
      return yes.some(([a, b]) => has(prompt, a, b)) ? "yes" : "no";
    },
  };
}

describe("normalizeStatement: punctuation inside a text never makes two keys differ", () => {
  it("commas, full stops, dashes and quotes are ignored; numbers keep their meaning", () => {
    expect(normalizeStatement("Roof rental contract is 25 years, with the property owner, rent paid yearly.")).toBe(normalizeStatement("Roof rental contract is 25 years with the property owner; rent paid yearly"));
    expect(normalizeStatement("What is the roof made of, and what condition is it in?")).toBe(normalizeStatement("What is the roof made of and what condition is it in"));
    expect(normalizeStatement("follow-up call")).toBe(normalizeStatement("follow up call"));
    expect(normalizeStatement("1,000 users")).toBe(normalizeStatement("1000 users"));
    expect(normalizeStatement("2.5 kW")).not.toBe(normalizeStatement("25 kW"));
    expect(normalizeStatement("5% off")).not.toBe(normalizeStatement("5 off"));
    expect(normalizeStatement("-40 degrees")).not.toBe(normalizeStatement("40 degrees"));
    expect(normalizeStatement("עד 10 ש״ח")).toBe(normalizeStatement('עד 10 ש"ח'));
    expect(normalizeStatement("  The “Range” is 50 M. ")).toBe("the range is 50 m");
  });

  it("the identity keys follow: a play fact differing only by commas and full stops is the same target", () => {
    const a = fact("locked_in", "Roof rental contract is 25 years with the property owner, rent paid yearly. It stays with the building.");
    const b = fact("locked_in", "Roof rental contract is 25 years, with the property owner, rent paid yearly, it stays with the building");
    expect(targetKey(a)).toBe(targetKey(b));
    expect(contentKey(a)).toBe(contentKey(b));
  });
});

describe("Step A: one field, one key", () => {
  it("a field with the label or the example question of a known field takes its key, whatever key the model chose", () => {
    const r = reuseFieldKeys([
      sg(field("daytime_usage", "Daytime electricity use", "What does your electricity use look like during the day?")),
      sg(field("roof_material", "Roof material and condition", "What is the roof made of, and what condition is it in?")),
      sg(field("sites", "Number of sites", "How many sites?")),
      sg(field("company_name", "Legal company name", "")),
    ], [
      { key: "daytime_consumption", label: "Daytime electricity use", example: "What does your electricity use look like during the day?" },
      { key: "roof_type", label: "Roof type and condition", example: "What is the roof made of and what condition is it in?" },
      { key: "company_name", label: "Company name", example: "" },
    ]);
    expect(r.suggestions.map((s) => (s.payload as { key: string }).key)).toEqual(["daytime_consumption", "roof_type", "sites", "company_name"]);
    expect(r.reused).toBe(2);
  });

  it("an empty example never matches another empty example", () => {
    expect(reuseFieldKeys([sg(field("a", "Budget"))], [{ key: "b", label: "Timeline", example: "" }]).reused).toBe(0);
  });
});

describe("Step B: which pairs are asked", () => {
  it("same kind only; a play fact: same play; a limit: same setting; at most 3 closest per suggestion", () => {
    const existing: ExistingItem[] = [
      { origin: "waiting", payload: fact("proof", "Harbour Physio cut no-shows by half in three months.") },
      { origin: "waiting", payload: fact("value", "Harbour Physio cut no-shows by half in three months.") },
      { origin: "playbook", payload: never("promise no-shows will halve") },
      { origin: "removed", payload: exception("Setup fee waived for a trial salon") },
      { origin: "removed", payload: { kind: "limit", rule: "Offer a meeting for three salons", ruleHe: "", maxDiscountPercent: 0, setting: "offer_meeting", when: "three salons" } },
    ];
    const { pairs } = sameMeaningPairs([
      sg(fact("proof", "Harbour Physio: no-shows fell by half in three months.")),
      sg(exception("Setup fee is waived for a salon that stays after the trial")),
    ], existing, new Set());
    expect(pairs.map((p) => [p.index, p.item.origin, p.b])).toEqual([
      [1, "removed", "Setup fee waived for a trial salon"],
      [0, "waiting", "Harbour Physio cut no-shows by half in three months."],
    ]);
    const many = sameMeaningPairs([sg(never("call a buyer at night"))], ["call buyers at night", "call a buyer late at night", "phone a buyer at night", "call a buyer at dinner"].map((r) => ({ origin: "removed" as const, payload: never(r) })), new Set());
    expect(many.pairs).toHaveLength(3);
    expect(many.pairs.map((p) => p.b)).not.toContain("call a buyer at dinner");
  });

  it("not asked: identical texts, a waiting item with the same target, the item a valid updates names, a suggestion already removed by its content", () => {
    const existing: ExistingItem[] = [
      { origin: "playbook", payload: never("offer a discount on a monthly plan.") },
      { origin: "waiting", payload: never("give a discount on a monthly plan of one location", "offer a discount on a monthly plan") },
      { origin: "removed", payload: never("call during the busy season") },
    ];
    const { pairs } = sameMeaningPairs([
      sg(never("Offer a discount on a monthly plan")),
      sg(never("give a discount on monthly plans of one or two locations", "offer a discount on a monthly plan")),
      sg(never("call during the busy season")),
      sg(never("give discounts on monthly plans for one site")),
    ], existing, new Set([contentKey(never("call during the busy season"))]));
    expect(pairs.map((p) => p.index)).toEqual([3, 3]);
    expect(pairs.map((p) => p.item.origin).sort()).toEqual(["playbook", "waiting"]);
  });

  it("pairs over the limit are left unchecked and counted, closest first; another script is kept with a minimal score", () => {
    const sugs = Array.from({ length: 5 }, (_, i) => sg(never(`promise delivery in ${i + 1} days to every buyer`)));
    const existing: ExistingItem[] = Array.from({ length: 5 }, (_, i) => ({ origin: "removed", payload: never(`promise delivery within ${i + 1} weeks`) }));
    const r = sameMeaningPairs(sugs, existing, new Set(), { maxPairs: 4 });
    expect(r.pairs).toHaveLength(4);
    expect(r.skipped).toBe(11);
    expect(r.pairs[0].score).toBeGreaterThanOrEqual(r.pairs[3].score);
    const he = sameMeaningPairs([sg(never("quote prices of the gas company"))], [{ origin: "removed", payload: never("לצטט מחירים של חברת הגז") }], new Set());
    expect(he.pairs).toHaveLength(1);
    expect(mainScript("לצטט מחירים")).toBe("hebrew");
    expect(overlapScore("quote prices", "לצטט מחירים")).toBe(0);
  });

  it("the playbook's items, as the suggestions that would make them", () => {
    const items = playbookItems(pb({
      goal: "Sell X", fields: [{ key: "sites", label: "Sites", stage: "before_quote", example: "How many sites?" }], neverDo: ["promise dates"],
      objections: [{ objection: "Too expensive", answer: "Compare" }], offerMeetingWhen: "", handOffWhen: "When asked for a person",
      plays: { value: { facts: [{ text: "Saves an hour a day." }] } },
      exceptions: [{ id: "x", text: "Free install from 3 sites", approvedAt: "2026-12-01", approvedBy: null }],
    }));
    expect(items.map((p) => `${p.kind}${p.kind === "limit" ? `/${p.setting}` : ""}`)).toEqual(
      expect.arrayContaining(["goal", "field", "discovery_question", "objection", "never", "play_content", "limit/hand_off", "limit/exception"]),
    );
    expect(items.some((p) => p.kind === "limit" && p.setting === "offer_meeting")).toBe(false);
  });
});

describe("Step B: votes", () => {
  it("the user message is the approved question, then A and B", () => {
    expect(sameMeaningPrompt("x", "y")).toBe(`${SAME_MEANING_QUESTION}\n\nA: x\nB: y`);
    expect(SAME_MEANING_QUESTION).toBe("A and B are two items of the same kind from one company's sales playbook. Do they say the same thing? They may be worded differently or be in different languages. If a number, a duration, an amount or a condition appears in one and is missing or different in the other, answer no. If they are about different subjects, answer no. Answer yes or no.");
  });

  it("a reply is a vote; only unanimous votes decide; split is unsure; a failed vote fails the pair", () => {
    expect(["Yes.", " yes", "No", "no, they differ", "Maybe", "**Yes**"].map(readVote)).toEqual(["yes", "yes", "no", "no", "other", "yes"]);
    expect(pairVerdict(["yes", "yes", "yes"])).toBe("same");
    expect(pairVerdict(["no", "no", "no"])).toBe("different");
    expect(pairVerdict(["yes", "yes", "no"])).toBe("unsure");
    expect(pairVerdict(["yes", "other", "yes"])).toBe("unsure");
    expect(pairVerdict(["yes", "failed", "yes"])).toBe("failed");
  });
});

describe("Step B: outcomes", () => {
  const removedRule = "contact a buyer who asked not to be called during their busy season";
  const waitingQ = "Tell me about the business and the building.";
  const pbRule = "quote prices, promotions or warranties of the gas company; refer to that company";
  const ctx = {
    removed: [never(removedRule)],
    waiting: [dq(waitingQ), objection("What if the owner sells the building?", "The contract stays with the building."), exception("Roof rental contract is 25 years, rent paid once a year.")],
    playbook: pb({ neverDo: [pbRule] }),
  };

  it("same as removed: arrives as removed; same as waiting: takes its target; same as playbook: dropped", async () => {
    const newRemoved = sg(never("call a buyer during a period they asked not to be contacted"));
    const newWaiting = sg(dq("Tell me a bit about the business and the building."));
    const newObjection = sg(objection("What happens when the owner sells the building?", "The rental contract stays with the building."));
    const newLimit = sg(exception("Roof rental contract runs 25 years, with rent paid once a year."));
    const newPb = sg(never("quote prices, promotions or warranties of the gas company; refer the buyer to that company"));
    const other = sg(never("promise a connection date"));
    const a = answerer([
      ["call a buyer during a period they asked not to be contacted", removedRule],
      ["Tell me a bit about the business and the building.", waitingQ],
      ["What happens when the owner sells the building? — The rental contract stays with the building.", "What if the owner sells the building? — The contract stays with the building."],
      ["Roof rental contract runs 25 years, with rent paid once a year.", "Roof rental contract is 25 years, rent paid once a year."],
      ["quote prices, promotions or warranties of the gas company; refer the buyer to that company", pbRule],
    ]);
    const r = await checkSameMeaning([newRemoved, newWaiting, newObjection, newLimit, newPb, other], ctx, a.ask);
    expect(r.suggestions).toHaveLength(5);
    expect(r.removed.size).toBe(1);
    expect([...r.removed][0].payload).toEqual(newRemoved.payload);
    const byKind = (k: string) => r.suggestions.filter((s) => s.payload.kind === k).map((s) => s.payload);
    expect(targetKey(byKind("discovery_question")[0])).toBe(targetKey(ctx.waiting[0]));
    expect(byKind("discovery_question")[0]).toMatchObject({ question: "Tell me a bit about the business and the building.", updates: waitingQ });
    expect(targetKey(byKind("objection")[0])).toBe(targetKey(ctx.waiting[1]));
    expect(targetKey(byKind("limit")[0])).toBe(targetKey(ctx.waiting[2]));
    // contentKey stays the suggestion's own content: removing it later catches an exact repeat.
    expect(contentKey(byKind("limit")[0])).toBe(contentKey(newLimit.payload));
    expect(r.suggestions.map((s) => s.payload)).not.toContainEqual(newPb.payload);
    expect(r.stats).toMatchObject({ sameAsRemoved: 1, sameAsWaiting: 3, sameAsPlaybook: 1, unsure: 0, failed: 0, skippedOverLimit: 0 });
    expect(r.stats.calls).toBe(r.stats.pairsAsked * 3);
  });

  it("a company's variants stay separate: another number or condition is a scripted no, both kept", async () => {
    const pbx = pb({ neverDo: ["offer a discount on a monthly plan"], plays: { price_early: { facts: [{ text: "A structured quote follows within 10 working days." }] } } });
    const a = answerer();
    const r = await checkSameMeaning([
      sg(never("offer a discount on a monthly plan of one or two locations")),
      sg(fact("price_early", "A structured quote follows within 7 working days.")),
    ], { removed: [], waiting: [], playbook: pbx }, a.ask);
    expect(a.asked.length).toBe(6);
    expect(r.suggestions).toHaveLength(2);
    expect(r.stats).toMatchObject({ pairsAsked: 2, sameAsPlaybook: 0, sameAsWaiting: 0, sameAsRemoved: 0 });
  });

  it("unsure, a model error or a timeout keeps both; the check never throws", async () => {
    const s = [sg(never("call a buyer during a period they asked not to be contacted"))];
    const c = { removed: [never(removedRule)], waiting: [], playbook: null };
    let n = 0;
    const split = await checkSameMeaning(s, c, answerer([], () => (n++ % 3 === 2 ? "no" : "yes")).ask);
    expect(split.removed.size).toBe(0);
    expect(split.stats).toMatchObject({ pairsAsked: 1, unsure: 1, sameAsRemoved: 0 });
    const err = await checkSameMeaning(s, c, answerer([], () => new Error("overloaded")).ask);
    expect(err.removed.size).toBe(0);
    expect(err.suggestions).toEqual(s);
    expect(err.stats).toMatchObject({ pairsAsked: 1, failed: 1 });
    const slow = await checkSameMeaning(s, c, () => new Promise<string>(() => {}), { callTimeoutMs: 5 });
    expect(slow.stats).toMatchObject({ failed: 1, sameAsRemoved: 0 });
    let t = 0;
    const late = await checkSameMeaning(s, c, async () => "yes", { deadlineMs: 10, now: () => (t += 100) });
    expect(late.stats).toMatchObject({ failed: 1, calls: 0 });
  });

  it("over the pair limit: unchecked and kept", async () => {
    const s = [sg(never("call a buyer at night")), sg(never("phone buyers late in the evening"))];
    const r = await checkSameMeaning(s, { removed: [never("call buyers at night")], waiting: [], playbook: null }, answerer([["call a buyer at night", "call buyers at night"]]).ask, { maxPairs: 1 });
    expect(r.stats).toMatchObject({ pairsAsked: 1, skippedOverLimit: 1, sameAsRemoved: 1 });
    expect(r.suggestions).toHaveLength(2);
  });

  it("Step A runs first: a field with a known example takes the key and is not asked about", async () => {
    const a = answerer();
    const r = await checkSameMeaning([sg(field("daytime_usage", "Daytime electricity use", "What does your electricity use look like during the day?"))], {
      removed: [], waiting: [field("daytime_consumption", "Daytime electricity use", "What does your electricity use look like during the day?")], playbook: null,
    }, a.ask);
    expect((r.suggestions[0].payload as { key: string }).key).toBe("daytime_consumption");
    expect(r.stats).toMatchObject({ fieldKeysReused: 1, pairsAsked: 0 });
    expect(a.asked).toEqual([]);
  });

  it("retarget: a field its key, a rule its updates, an objection its sameAs", () => {
    expect(retarget(field("b", "B"), field("a", "A"))).toMatchObject({ key: "a" });
    expect(retarget(never("x"), never("y", "z"))).toMatchObject({ updates: "z" });
    expect(retarget(fact("proof", "x"), fact("proof", "y"))).toMatchObject({ updates: "y" });
    const o = retarget(objection("a", "b"), objection("c", "d"));
    expect(targetKey(o)).toBe(targetKey(objection("c", "d")));
  });
});

describe("the votes go through the pipeline model interface (plain requests) and are estimated", () => {
  it("a plain request: one user message, thinking disabled, a small max_tokens; no tools, system prompt or corpus", () => {
    expect(buildPlainParams({ model: "m", effort: "low", corpus: "", cacheCorpus: false, instruction: "Q", maxTokens: SAME_MEANING_MAX_TOKENS, fallbacks: false, plain: true })).toEqual({
      model: "m", max_tokens: SAME_MEANING_MAX_TOKENS, thinking: { type: "disabled" }, messages: [{ role: "user", content: "Q" }],
    });
  });

  it("ScriptedPipelineLlm answers plain requests apart from its script, and fails them without an answerer", async () => {
    const req = { model: "m", effort: "low" as const, corpus: "", cacheCorpus: false, instruction: "Q", maxTokens: 5, fallbacks: false, plain: true as const };
    const llm = new ScriptedPipelineLlm([() => ({ tool: { name: "t", input: {} } })], () => "yes");
    expect((await llm.create(req)).text).toBe("yes");
    expect(llm.requests).toHaveLength(0);
    expect(llm.plainRequests).toHaveLength(1);
    expect((await llm.create({ ...req, plain: undefined })).tool?.name).toBe("t");
    await expect(new ScriptedPipelineLlm([]).create(req)).rejects.toThrow(/no scripted answer/);
  });

  it("the estimate adds the check on the light model at its most pairs, only when stage 2 runs", () => {
    const base = { corpusTokens: 10_000, runFacts: true, runPlaybook: true, dataTokens: 1_000, model: "claude-sonnet-5-5" };
    const e = estimateAnalysis({ ...base, lightModel: "claude-haiku-5-5" });
    const check = e.stages.find((x) => x.stage === "same_meaning")!;
    expect(check).toMatchObject({ model: "claude-haiku-5-5", calls: SAME_MEANING_MAX_PAIRS * 3 });
    expect(check.costMicros).toBeGreaterThan(0);
    expect(check.costMicros).toBeLessThan(10_000); // under one cent
    expect(e.costMicros).toBe(estimateAnalysis(base).costMicros + check.costMicros);
    expect(estimateAnalysis({ ...base, runPlaybook: false, lightModel: "claude-haiku-5-5" }).stages.map((x) => x.stage)).toEqual(["facts"]);
  });
});

describe("sameAs is never seller text", () => {
  it("the risk check does not read it (a waiting item's key may name money)", () => {
    const o = { ...objection("Not now", "Call after the season"), sameAs: "objection|is there a discount of 10%" } as SuggestionPayload;
    expect(suggestionRisk({ kind: "objection", payload: o })).toBe("low");
  });
});
