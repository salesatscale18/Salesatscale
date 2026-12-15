/**
 * Playbook questions marked "Must have" on calls (design 2C: chat never quotes without the answer; calls have no wording
 * for that refusal yet, so a version that marks one is refused for a company that takes calls): lib/voice/flow-support.ts
 * mustHaveProblems, voiceRunsFlows' `mustHaveQuestions` (lib/voice/settings.ts) and the gates' read of a playbook's
 * fields (lib/voice/flow-gate.ts mustHaveQuestionsOf: Make live's definition, failing closed). Pure; no model, no database.
 */
import { describe, expect, it } from "vitest";
import en from "@/lib/i18n/messages/en.json";
import he from "@/lib/i18n/messages/he.json";
import { translator } from "@/lib/i18n";
import { SALES_STAGE_IDS } from "@/lib/sales-core/stages";
import { callFlowProblemsText, callFlowProblemText, movedQuestionProblems, mustHaveProblems, type MovedQuestion } from "@/lib/voice/flow-support";
import { callFlowProblems, mustHaveQuestionsOf } from "@/lib/voice/flow-gate";
import { voiceRunsFlows } from "@/lib/voice/settings";
import { makeLiveCallsProblem, mustHaveQuestions, usesMustHave } from "@/lib/agent/service";
import { defaultPlaybook } from "@/lib/agent/playbook";

const EN = translator("en");
const HE = translator("he");
const steps = () => SALES_STAGE_IDS.map((id) => ({ id, kind: id }));
const SITES = 'Calls cannot treat "Number of sites" as a must-have question yet.';

describe("mustHaveProblems", () => {
  it("a label: the sentence with it, by key, in English and Hebrew", () => {
    const [p, ...rest] = mustHaveProblems(["Number of sites"]);
    expect(rest).toEqual([]);
    expect(p).toEqual({
      code: "must_have_not_on_calls", field: "questions", message: SITES,
      key: "voice.flow.must_have_not_on_calls", params: { question: "Number of sites" },
    });
    expect(en["voice.flow.must_have_not_on_calls"]).toBe('Calls cannot treat "{question}" as a must-have question yet.');
    expect(callFlowProblemText(p, EN)).toBe(p.message);
    expect(callFlowProblemText(p, HE)).toBe('שיחות קוליות עדיין לא יכולות להתייחס לשאלה "Number of sites" כשאלת חובה.');
  });

  it("no label (empty, blank or not a string): the sentence without one", () => {
    for (const q of ["", "  ", 3, null] as unknown as string[]) {
      const [p] = mustHaveProblems([q]);
      expect(p).toEqual({ code: "must_have_not_on_calls", field: "questions", message: "Calls cannot treat a question as must-have yet.", key: "voice.flow.must_have_not_on_calls_other", params: {} });
      expect(callFlowProblemText(p, EN)).toBe(p.message);
      expect(callFlowProblemText(p, HE)).toBe("שיחות קוליות עדיין לא יכולות להתייחס לשאלה כשאלת חובה.");
      expect(he["voice.flow.must_have_not_on_calls_other"]).toBe(callFlowProblemText(p, HE));
    }
  });

  it("one problem per label, in order, trimmed; a long label clipped to 39 characters and \"…\"", () => {
    const long = "x".repeat(50);
    const ps = mustHaveProblems([" Budget ", "Seats", long]);
    expect(ps.map((p) => p.params.question)).toEqual(["Budget", "Seats", `${"x".repeat(39)}…`]);
    expect(ps[2].message).toBe(`Calls cannot treat "${"x".repeat(39)}…" as a must-have question yet.`);
    expect(callFlowProblemText(ps[2], EN)).toBe(ps[2].message);
    expect(mustHaveProblems(["x".repeat(40)])[0].params.question).toBe("x".repeat(40));
  });

  it("total on junk", () => {
    expect(mustHaveProblems([])).toEqual([]);
    expect(mustHaveProblems(undefined)).toEqual([]);
    expect(mustHaveProblems(null)).toEqual([]);
  });
});

describe("voiceRunsFlows with \"Must have\" questions", () => {
  const moved: MovedQuestion[] = [{ label: "Budget", stepId: "recommend", stepKind: "recommend" }];

  it("must-have only (no flow): refused with the sentence", () => {
    for (const o of [{}, { flow: undefined }]) {
      expect(voiceRunsFlows(null, { ...o, mustHaveQuestions: ["Number of sites"] })).toEqual({ ok: false, reason: SITES, problems: mustHaveProblems(["Number of sites"]) });
    }
    // A flow calls can run: only the must-have question.
    expect(voiceRunsFlows(null, { flow: { v: 1, steps: steps() }, mustHaveQuestions: ["Number of sites"] })).toEqual({ ok: false, reason: SITES, problems: mustHaveProblems(["Number of sites"]) });
  });

  it("with a flow calls cannot run and a moved question: flow problems, then moved questions, then must-have", () => {
    const flow = { v: 1, steps: [...steps(), { id: "book_meeting", kind: "book_meeting" }] };
    const r = voiceRunsFlows(null, { flow, movedQuestions: moved, mustHaveQuestions: ["Number of sites", "Business type"] });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe('Calls cannot run the step "Book a meeting" yet.');
      expect(r.problems?.map((p) => p.code)).toEqual(["kind_not_on_calls", "question_home_not_on_calls", "must_have_not_on_calls", "must_have_not_on_calls"]);
      expect(r.problems?.slice(1)).toEqual([...movedQuestionProblems(moved), ...mustHaveProblems(["Number of sites", "Business type"])]);
      expect(callFlowProblemsText(r.problems!, EN)).toBe('Calls cannot run the step "Book a meeting" yet. (and 3 more)');
    }
  });

  it("an older engine or the older instructions: their own reason, as before (no problems)", () => {
    const r = voiceRunsFlows({}, { engine: "classic", mustHaveQuestions: ["Number of sites"] });
    expect(r).toEqual(voiceRunsFlows({}, { engine: "classic" }));
    expect(!r.ok && r.problems).toBeUndefined();
    const off = voiceRunsFlows({}, { leanBuyerCalls: false, mustHaveQuestions: ["Number of sites"] });
    expect(!off.ok && off.reason).toMatch(/older call instructions/);
  });

  it("absent or empty: exactly today's results", () => {
    expect(voiceRunsFlows(null, { mustHaveQuestions: [] })).toEqual({ ok: true });
    expect(voiceRunsFlows(null, { flow: { v: 1, steps: steps() }, mustHaveQuestions: [] })).toEqual({ ok: true });
    expect(voiceRunsFlows(null, { movedQuestions: moved, mustHaveQuestions: [] })).toEqual(voiceRunsFlows(null, { movedQuestions: moved }));
  });
});

describe("mustHaveQuestionsOf (Make live's definition, lib/agent/service.ts mustHaveQuestions; fails closed where it fails open)", () => {
  const base = defaultPlaybook("Polar", 500).fields;
  const mark = (keys: string[]) => base.map((f) => (keys.includes(f.key) ? { ...f, ifNoAnswer: "must_have" as const } : f));
  /** Field lists (as stored) both reads must agree on. */
  const TABLE: unknown[] = [
    undefined, null, "x", 3, [], base, mark(["sites"]), mark(["business_type", "sites"]),
    [{ key: "k", label: " Seats ", stage: "before_quote", ifNoAnswer: "must_have" }],
    [{ key: "k", label: "  ", stage: "before_quote", ifNoAnswer: "must_have" }],
    [{ label: "", stage: "before_quote", ifNoAnswer: "must_have" }],
    [{ key: "k", label: "Seats", stage: "optional", ifNoAnswer: "must_have" }],
    [{ key: "k", label: "Seats", stage: "before_order_form", ifNoAnswer: "must_have" }],
    [{ key: "k", label: "Seats", ifNoAnswer: "must_have" }],
    [{ key: "k", label: "Seats", stage: "before_quote", ifNoAnswer: "assume" }],
    [{ key: "k", label: "Seats", stage: "before_quote", ifNoAnswer: "Must_have" }],
    [{ key: "k", label: "Seats", stage: "before_quote", ifNoAnswer: "must_have", step: "recommend" }],
    [null, 1, "s", [], { key: "k", label: "Seats", stage: "before_quote", ifNoAnswer: "must_have" }],
    {}, { key: "k", label: "Seats", stage: "before_quote" },
  ];

  it("exactly Make live's list on a table of fields", () => {
    for (const fields of TABLE) {
      expect(mustHaveQuestionsOf(fields), JSON.stringify(fields)).toEqual(mustHaveQuestions(fields));
      expect(mustHaveQuestionsOf(fields).length > 0).toBe(usesMustHave(fields));
    }
    expect(mustHaveQuestionsOf(mark(["business_type", "sites"]))).toEqual(["Business type", "Number of sites"]);
  });

  it("the gate refuses exactly when Make live does (a company that takes calls; the texts are each their own)", () => {
    for (const fields of TABLE) {
      const gate = callFlowProblems({ voiceSettings: null, flow: undefined, fields });
      const makeLive = makeLiveCallsProblem({ flow: undefined, fields, voiceSettings: null, takesCalls: true });
      expect(gate !== null, JSON.stringify(fields)).toBe(makeLive !== null);
    }
    expect(callFlowProblems({ voiceSettings: null, flow: undefined, fields: mark(["sites"]) })?.map((p) => p.message)).toEqual([SITES]);
  });

  it("only the fields that carry a `step` or are marked \"Must have\" (the buyer gate's read) give the same answer as all of them", () => {
    for (const fields of TABLE.filter(Array.isArray) as Record<string, unknown>[][]) {
      const subset = fields.filter((f) => f && typeof f === "object" && ("step" in f || f.ifNoAnswer === "must_have"));
      expect(mustHaveQuestionsOf(subset)).toEqual(mustHaveQuestionsOf(fields));
    }
  });

  it("fails closed: `fields` not a list but marked \"Must have\", or a throwing read (never throws)", () => {
    const one = { key: "k", label: "Seats", stage: "before_quote", ifNoAnswer: "must_have" };
    expect(mustHaveQuestions(one)).toEqual([]); // Make live: open
    expect(mustHaveQuestionsOf(one)).toEqual(["Seats"]);
    expect(mustHaveQuestionsOf({ key: "k", ifNoAnswer: "must_have" })).toEqual(["k"]);
    expect(callFlowProblems({ voiceSettings: null, flow: undefined, fields: one })?.map((p) => p.message)).toEqual(['Calls cannot treat "Seats" as a must-have question yet.']);
    const hostile = new Proxy({}, { get() { throw new Error("boom"); } });
    expect(() => mustHaveQuestionsOf([hostile])).not.toThrow();
    expect(mustHaveQuestionsOf([one, hostile])).toEqual(["Seats", ""]);
    // Both reads fail closed on it: the moved-question read first (its order), then the "Must have" one.
    expect(callFlowProblems({ voiceSettings: null, flow: undefined, fields: [hostile] })?.map((p) => p.message)).toEqual([
      'Calls cannot ask "question" outside its usual step yet.', "Calls cannot treat a question as must-have yet.",
    ]);
    // A list whose iteration throws: what was read so far, then one unlabelled question.
    const list = [one];
    const throwing = new Proxy(list, { get(t, k) { if (k === Symbol.iterator) throw new Error("boom"); return Reflect.get(t, k); } });
    expect(mustHaveQuestionsOf(throwing)).toEqual([""]);
  });
});
