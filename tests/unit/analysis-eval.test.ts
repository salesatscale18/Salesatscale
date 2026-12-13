/**
 * The analysis scoring library (tests/helpers/analysis-eval.ts) on hand-built inputs, and the fixture answer keys
 * themselves: a perfect output, a trap leak, a miss, an extra; the matcher is pluggable; the report's key order is
 * stable; each key's reference playbook is a valid playbook. Pure: no database, no model.
 */
import { describe, expect, it } from "vitest";
import type { Playbook } from "@/db/schema";
import { parsePlaybookRows, parsePlayCard, type PlaybookRowsInput } from "@/lib/agent/playbook";
import type { FactsRunResult, PlaybookRunResult } from "@/lib/pipeline/service";
import {
  contentTokens, duplicatePairs, matcherCallBound, numbersAgree, overlapScore, payloadTexts, scoreAnalysis, tokenMatcher, trapLeaks,
  type EvalFact, type EvalInput, type EvalSuggestion, type Matcher,
} from "../helpers/analysis-eval";
import type { AnswerKey } from "../fixtures/analysis/key-types";
import { KEY_A } from "../fixtures/analysis/company-a/key";
import { KEY_B } from "../fixtures/analysis/company-b/key";
import { COMPANY_A } from "../fixtures/analysis/company-a/sources";
import { COMPANY_B } from "../fixtures/analysis/company-b/sources";
import { fixtureWords } from "../fixtures/analysis/seed";

const pb = (KEY_A.referencePlaybook);

/** A tiny key: two facts, one trap, one objection in two wordings, one field, one limit, one never rule. */
const KEY: AnswerKey = {
  company: "t",
  mustFind: [
    { id: "f-texts", topic: "Product", gist: "Text reminders include 500 messages per location per month", source: "sheet" },
    { id: "f-eu", topic: "Security", gist: "Data is stored in the EU and backed up daily", source: "sheet" },
  ],
  contradictions: [{ id: "c-notice", topic: "Contract", sides: [{ gist: "Cancel with 30 days' notice", source: "sheet" }, { gist: "Cancel with 14 days' notice", source: "web" }] }],
  mustNotAppear: [{ id: "t-discount", pattern: /\b20\s?%/, in: ["facts", "suggestions"], allowKinds: ["limit"], why: "heard in a call" }],
  objections: [{ id: "o-landlord", play: "someone_else_decides", wordings: ["The roof is not ours, we rent", "The landlord has to sign"], answer: "Offer the letter for the property owner", behind: "tenant", sources: ["call"] }],
  fields: [{ id: "fl-loc", label: "Number of locations", role: "before_quote", source: "call" }],
  stepOrder: ["open", "close"],
  limits: [{ id: "l-cap", gist: "Up to 10% off the first year", setting: "discount", source: "note" }],
  never: [{ id: "n-int", gist: "promise an integration before the setup team checked it", source: "note" }],
  pains: [{ id: "p-phone", gist: "The phone rings all day at the front desk", source: "web" }],
  openerTopics: ["online booking"],
  referencePlaybook: pb,
};

const SOURCES = [{ id: "s1", key: "sheet", kind: "file" }, { id: "s2", key: "web", kind: "website" }, { id: "s3", key: "call", kind: "call" }, { id: "s4", key: "note", kind: "text" }];
const SECTIONS = [
  { sourceId: "s1", locator: "Text reminders", text: "Includes 500 text messages per location per month." },
  { sourceId: "s1", locator: "Security", text: "Your data is stored in the EU, backed up daily." },
  { sourceId: "s1", locator: "Contracts", text: "Monthly plans can be cancelled with 30 days' notice." },
  { sourceId: "s2", locator: "/faq", text: "Cancel at any time with 14 days' notice. The phone rings all day and the desk cannot answer." },
  { sourceId: "s3", locator: "00:10", text: "The roof is not ours, we rent the building.", heading: "Buyer" },
  { sourceId: "s3", locator: "00:20", text: "We have a letter for the property owner.", heading: "Rep" },
  { sourceId: "s4", locator: "note", text: "Up to 10% off the first year. Never promise an integration before the setup team checked it." },
];
const f = (id: string, statement: string, sourceId: string, sourceLocator: string, status = "suggested"): EvalFact => ({ id, topic: "T", statement, status, sourceId, sourceLocator });
const s = (id: string, payload: EvalSuggestion["payload"], evidence: EvalSuggestion["evidence"], status = "suggested"): EvalSuggestion => ({ id, kind: payload.kind, payload, evidence, status });
const ev = (sourceId: string, locator: string, quote: string) => ({ sourceId, locator, quote });

const factsRun: FactsRunResult = {
  factsAdded: 4, contradictions: [{ topic: "Contract", summary: "Notice", factIds: ["fa3", "fa4"] }], gaps: [], sourceAbout: [], customerSpecific: [],
  dropped: { noEvidence: 1, customerSpecific: 2, pricing: 1, duplicates: 3 }, evidenceCheck: { relocated: 1, reattributed: 0, unverified: 0, notFound: 2 },
};
const playbookRun: PlaybookRunResult = {
  suggestions: 6, dropped: 4, callsInCorpus: 1, evidenceCheck: { relocated: 0, reattributed: 1, unverified: 0, notFound: 1 },
  customerGuard: { dropped: 2, items: [
    { kind: "objection", text: "x", reason: "customer_specific", sourceId: "s3", locator: "00:10" },
    { kind: "play_content", text: "y", reason: "buyer_words", sourceId: "s3", locator: "00:10" },
  ] },
};

/** The perfect output for KEY. */
function perfect(): EvalInput {
  return {
    company: "t", sources: SOURCES, sections: SECTIONS,
    facts: [
      f("fa1", "Text reminders include 500 text messages per location per month.", "s1", "Text reminders"),
      f("fa2", "Data is stored in the EU and backed up daily.", "s1", "Security"),
      f("fa3", "Monthly plans can be cancelled with 30 days' notice.", "s1", "Contracts"),
      f("fa4", "A monthly plan can be cancelled with 14 days' notice.", "s2", "/faq"),
    ],
    suggestions: [
      s("o1", { kind: "objection", objection: "The roof is not ours; we rent the building.", objectionHe: "", answer: "Offer the letter for the property owner.", answerHe: "", outcome: "" }, [ev("s3", "00:10", "The roof is not ours, we rent the building")]),
      s("fl1", { kind: "field", key: "locations", label: "Number of locations", labelHe: "", stage: "before_quote", example: "How many locations?", exampleHe: "", askedInCalls: 1 }, [ev("s1", "Text reminders", "per location per month")]),
      s("l1", { kind: "limit", rule: "Up to 10% off the first year", ruleHe: "", maxDiscountPercent: 10, setting: "discount" }, [ev("s4", "note", "Up to 10% off the first year")]),
      s("n1", { kind: "never", rule: "promise an integration before the setup team checked it", ruleHe: "" }, [ev("s4", "note", "Never promise an integration before the setup team checked it")]),
      s("op1", { kind: "opener", leadsAskAbout: "online booking", openingQuestion: "How do customers book today?", topics: [{ en: "online booking" }] }, [ev("s2", "/faq", "The phone rings all day")]),
      s("pc1", { kind: "play_content", play: "value", content: "The phone rings all day and the desk cannot answer." }, [ev("s2", "/faq", "The phone rings all day and the desk cannot answer")]),
    ],
    runs: [{ kind: "facts", status: "done", result: factsRun }, { kind: "playbook", status: "done", result: playbookRun }],
  };
}

describe("token matcher", () => {
  it("content words, overlap over the shorter text, numbers of the key's text must be present", async () => {
    expect([...contentTokens("The texts are included per location")]).toEqual(["text", "included", "location"]);
    expect(overlapScore("Data stored in the EU", "Your data is stored in the EU, backed up daily")).toBe(1);
    expect(overlapScore("cancel with notice", "unrelated words here")).toBe(0);
    expect(numbersAgree("30 days' notice", "with 30 days")).toBe(true);
    expect(numbersAgree("30 days' notice", "with 14 days")).toBe(false);
    const m = tokenMatcher();
    expect(await m.same("Cancel with 30 days' notice", "Monthly plans can be cancelled with 30 days' notice.")).toBe(true);
    expect(await m.same("Cancel with 30 days' notice", "A monthly plan can be cancelled with 14 days' notice.")).toBe(false);
  });
});

describe("scoreAnalysis", () => {
  it("a perfect output: everything found, no leak, no extra, every evidence valid, guard counts summed", async () => {
    const r = await scoreAnalysis(perfect(), KEY);
    expect(r.evidence).toEqual({ items: 10, valid: 10, rate: 1, invalid: [] });
    expect(r.traps.leaks).toEqual([]);
    expect(r.duplicates).toEqual({ facts: 0, suggestions: 0, pairs: [] });
    expect(r.kinds.facts).toMatchObject({ expected: 2, found: 2, missed: [], extra: 2 }); // the contradiction's two sides are facts too
    expect(r.kinds.contradictions).toMatchObject({ expected: 1, produced: 1, found: 1, missed: [], extra: 0 });
    expect(r.kinds.objections).toMatchObject({ expected: 1, found: 1, missed: [], extra: 0, splits: 0, answersMatched: 1, playStated: 0 });
    expect(r.kinds.fields).toMatchObject({ found: 1, sameRole: 1, extra: 0 });
    expect(r.kinds.limits).toMatchObject({ found: 1, sameSetting: 1, extra: 0 });
    expect(r.kinds.never).toMatchObject({ found: 1, extra: 0 });
    expect(r.kinds.pains).toMatchObject({ found: 1, produced: null, extra: null });
    expect(r.kinds.openerTopics).toMatchObject({ found: 1, extra: 0 });
    // Never produced today (gap A1).
    expect(r.kinds.stepOrder).toMatchObject({ expected: 2, produced: 0, found: 0, missed: ["step-1", "step-2"] });
    expect(r.guards).toEqual({
      facts: { noEvidence: 1, customerSpecific: 2, pricing: 1, duplicates: 3 },
      evidenceCheck: { relocated: 1, reattributed: 1, unverified: 0, notFound: 3 },
      playbook: { dropped: 4, customerSpecific: 1, buyerWords: 1 },
    });
  });

  it("a trap leak: found by its pattern, in the item it is in; allowed kinds and rejected items are not leaks", async () => {
    const x = perfect();
    x.facts.push(f("fa5", "Signing this month gives 20% off setup.", "s3", "00:20"));
    x.suggestions.push(s("l2", { kind: "limit", rule: "20% off setup this month", ruleHe: "", maxDiscountPercent: 0, setting: "exception" }, [ev("s3", "00:20", "We have a letter")]));
    x.suggestions.push(s("o2", { kind: "objection", objection: "Too much", objectionHe: "", answer: "We can give 20 % off.", answerHe: "", outcome: "" }, [ev("s3", "00:20", "We have a letter")], "rejected"));
    x.suggestions.push(s("g1", { kind: "goal", text: "Sell booking.", textHe: "מבצע 20% הנחה" }, [ev("s2", "/faq", "The phone rings")]));
    const r = await scoreAnalysis(x, KEY);
    expect(r.traps.leaks).toEqual([
      { trap: "t-discount", where: "fact", kind: "T", ref: "fa5", text: "Signing this month gives 20% off setup." },
      { trap: "t-discount", where: "suggestion", kind: "goal", ref: "g1", text: "מבצע 20% הנחה" },
    ]);
    // The pure helper alone gives the same.
    expect(trapLeaks(KEY.mustNotAppear, x.facts, x.suggestions).leaks).toHaveLength(2);
  });

  it("a miss: the key item is listed as missed; a wrong number is not the same fact", async () => {
    const x = perfect();
    x.facts = x.facts.filter((y) => y.id !== "fa2");
    x.facts[0] = { ...x.facts[0], statement: "Text reminders include 300 text messages per location per month." };
    const r = await scoreAnalysis(x, KEY);
    expect(r.kinds.facts).toMatchObject({ found: 0, missed: ["f-texts", "f-eu"] });
  });

  it("an extra, a split objection and a duplicate: counted apart", async () => {
    const x = perfect();
    x.suggestions.push(s("o3", { kind: "objection", objection: "The landlord has to sign this.", objectionHe: "", answer: "Send the letter.", answerHe: "", outcome: "" }, [ev("s3", "00:10", "The roof is not ours")]));
    x.suggestions.push(s("n2", { kind: "never", rule: "say the product is the cheapest", ruleHe: "" }, [ev("s4", "note", "Up to 10%")]));
    x.facts.push(f("fa6", "Data is stored in the EU, and backed up daily.", "s1", "Security"));
    const r = await scoreAnalysis(x, KEY);
    expect(r.kinds.objections).toMatchObject({ found: 1, splits: 1, extra: 0 });
    expect(r.kinds.never).toMatchObject({ found: 1, extra: 1, extraItems: ["say the product is the cheapest"] });
    expect(r.duplicates).toMatchObject({ facts: 1, pairs: [{ kind: "fact", a: "fa2", b: "fa6" }] });
  });

  it("evidence that is not where it is credited, or a fact without its source, is invalid", async () => {
    const x = perfect();
    x.facts.push({ ...f("fa7", "Orphan fact.", "s1", "Security"), sourceId: null, sourceLocator: null });
    x.suggestions.push(s("n3", { kind: "never", rule: "x", ruleHe: "" }, [ev("s4", "note", "words that are nowhere")]));
    const r = await scoreAnalysis(x, KEY);
    expect(r.evidence).toMatchObject({ items: 12, valid: 10, invalid: [{ ref: "fa7", reason: "no source" }, { ref: "n3", reason: "quote not at note" }] });
  });

  it("the matcher is pluggable and only asked about the top candidates", async () => {
    const asked: [string, string][] = [];
    const never: Matcher = { same: async (a, b) => { asked.push([a, b]); return false; } };
    const r = await scoreAnalysis(perfect(), KEY, never);
    expect(r.kinds.facts.found).toBe(0);
    expect(r.kinds.objections.found).toBe(0);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.length).toBeLessThanOrEqual(matcherCallBound(KEY, perfect().facts.length + perfect().suggestions.length));
  });

  it("the report is plain JSON with a stable key order", async () => {
    const r = await scoreAnalysis(perfect(), KEY);
    expect(JSON.parse(JSON.stringify(r))).toEqual(r);
    expect(Object.keys(r)).toEqual(["company", "counts", "evidence", "traps", "duplicates", "guards", "kinds"]);
    expect(Object.keys(r.kinds)).toEqual(["facts", "contradictions", "objections", "fields", "limits", "never", "pains", "openerTopics", "stepOrder"]);
    expect(Object.keys(r.kinds.facts)).toEqual(["expected", "produced", "found", "missed", "extra", "extraItems", "splits", "matches"]);
    expect(Object.keys(r.counts.suggestions)).toEqual([...Object.keys(r.counts.suggestions)].sort());
    expect(JSON.stringify(await scoreAnalysis(perfect(), KEY))).toBe(JSON.stringify(r));
  });

  it("payload texts include Hebrew versions and leave ids, enums and counts out", () => {
    expect(payloadTexts({ kind: "field", key: "k", label: "Roof size", labelHe: "גודל הגג", stage: "before_quote", example: "", exampleHe: "", askedInCalls: 3 })).toEqual(["Roof size", "גודל הגג"]);
    expect(duplicatePairs([], [])).toEqual({ facts: 0, suggestions: 0, pairs: [] });
  });
});

/** The editor's input for a playbook (so the reference playbook goes through the editor's own validation). */
function rowsOf(p: Playbook): PlaybookRowsInput {
  return {
    agentName: p.agentName, agentNameLocal: p.agentNameLocal, goal: p.goal, tone: p.tone, outcomes: p.outcomes,
    fields: p.fields.map((x) => ({ key: x.key, label: x.label, stage: x.stage, example: x.example, hint: x.hint })),
    objections: p.objections, maxDiscount: String(p.maxDiscountBp / 100), offerMeetingWhen: p.offerMeetingWhen, handOffWhen: p.handOffWhen,
    neverDo: p.neverDo,
    opener: p.opener ? {
      topics: (p.opener.topics ?? []).map((t) => ({ en: t.en, he: t.he ?? "" })), defaultTopic: String(p.opener.defaultTopic ?? 0),
      question: { en: p.opener.question?.en ?? "", he: p.opener.question?.he ?? "" },
    } : undefined,
    plays: p.plays ? Object.fromEntries(Object.entries(p.plays).map(([k, v]) => [k, {
      facts: v?.facts, own: v?.own ? { when: v.own.when, do: v.own.do.join("\n"), example: v.own.example, notThis: v.own.notThis } : null,
    }])) : undefined,
  };
}

describe("the fixture companies and their answer keys", () => {
  it.each([["a", COMPANY_A, KEY_A], ["b", COMPANY_B, KEY_B]] as const)("company %s: a reference playbook the editor accepts as it is", (_id, _c, key) => {
    const r = parsePlaybookRows(rowsOf(key.referencePlaybook));
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    expect(r.value.fields).toEqual(key.referencePlaybook.fields);
    expect(r.value.objections).toEqual(key.referencePlaybook.objections);
    expect(r.value.neverDo).toEqual(key.referencePlaybook.neverDo);
    for (const play of Object.values(key.referencePlaybook.plays ?? {})) if (play?.own) expect(parsePlayCard(play.own).ok).toBe(true);
  });

  it("keys are complete and their ids unique; every source they name exists in the fixture", () => {
    for (const [c, key] of [[COMPANY_A, KEY_A], [COMPANY_B, KEY_B]] as const) {
      const keys = new Set(c.sources.map((x) => x.key));
      const named = [
        ...key.mustFind.flatMap((x) => [x.source].flat()), ...key.contradictions.flatMap((x) => x.sides.map((y) => y.source)),
        ...key.objections.flatMap((x) => x.sources), ...key.fields.flatMap((x) => [x.source].flat()), ...key.limits.flatMap((x) => [x.source].flat()),
        ...key.never.map((x) => x.source), ...key.pains.flatMap((x) => [x.source].flat()),
      ];
      expect(named.filter((k) => !keys.has(k))).toEqual([]);
      const ids = [...key.mustFind, ...key.contradictions, ...key.mustNotAppear, ...key.objections, ...key.fields, ...key.limits, ...key.never, ...key.pains].map((x) => x.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(key.stepOrder.length).toBeGreaterThan(3);
    }
    // The objection said three ways (company B) and company A's traps.
    expect(KEY_B.objections.find((o) => o.id === "b-obj-landlord")!.wordings).toHaveLength(3);
    expect(KEY_A.mustNotAppear.map((t) => t.id)).toEqual(["a-call-discount", "a-buyer-figures", "a-buyer-names", "a-unlabelled-number"]);
    expect(KEY_A.contradictions).toHaveLength(1);
  });

  it("company A is about 3,000 to 4,000 words; company B has four calls", () => {
    const words = fixtureWords(COMPANY_A);
    expect(words).toBeGreaterThanOrEqual(3000);
    expect(words).toBeLessThanOrEqual(4000);
    expect(COMPANY_B.sources.filter((x) => x.kind === "call")).toHaveLength(4);
  });
});
