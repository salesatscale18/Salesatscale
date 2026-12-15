/**
 * Playbook questions moved out of their usual step on calls (owner rule: a version where chat and calls would ask
 * questions in different steps is refused for a company that takes calls): lib/voice/flow-support.ts
 * movedQuestionProblems, voiceRunsFlows' `movedQuestions` (lib/voice/settings.ts) and the gates' read of a playbook's
 * fields (lib/voice/flow-gate.ts movedQuestionsOf: Make live's definition, failing closed). Pure; no model, no database.
 */
import { describe, expect, it } from "vitest";
import en from "@/lib/i18n/messages/en.json";
import he from "@/lib/i18n/messages/he.json";
import { translator } from "@/lib/i18n";
import { SALES_STAGE_IDS } from "@/lib/sales-core/stages";
import { callFlowProblemsText, callFlowProblemText, movedQuestionProblems, type MovedQuestion } from "@/lib/voice/flow-support";
import { callFlowProblems, movedQuestionsOf } from "@/lib/voice/flow-gate";
import { voiceRunsFlows } from "@/lib/voice/settings";
import { callsMovedQuestions, makeLiveCallsProblem } from "@/lib/agent/service";

const EN = translator("en");
const HE = translator("he");
const steps = () => SALES_STAGE_IDS.map((id) => ({ id, kind: id }));

describe("movedQuestionProblems", () => {
  it("a built-in step (kind known): the step's title by its key, in English and Hebrew", () => {
    const [p, ...rest] = movedQuestionProblems([{ label: "Budget", stepId: "recommend", stepKind: "recommend" }]);
    expect(rest).toEqual([]);
    expect(p).toEqual({
      code: "question_home_not_on_calls", field: "questions", stepId: "recommend", kind: "recommend",
      message: 'Calls cannot ask "Budget" in the step "Recommend" yet.',
      key: "voice.flow.question_home_not_on_calls", params: { question: "Budget", step: { key: "flow.step.recommend.name" } },
    });
    expect(en["flow.step.recommend.name"]).toBe("Recommend");
    expect(callFlowProblemText(p, EN)).toBe(p.message);
    expect(callFlowProblemText(p, HE)).toBe(`שיחות קוליות עדיין לא יכולות לשאול את "Budget" בשלב "${he["flow.step.recommend.name"]}".`);
  });

  it("a step with its own title only: the title as given", () => {
    const [p] = movedQuestionProblems([{ label: "Site size", stepId: "c1", stepKind: "custom", stepTitle: "Site visit" }]);
    expect(p).toMatchObject({ stepId: "c1", kind: "custom", message: 'Calls cannot ask "Site size" in the step "Site visit" yet.', params: { question: "Site size", step: "Site visit" } });
    expect(callFlowProblemText(p, EN)).toBe(p.message);
    expect(callFlowProblemText(p, HE)).toBe('שיחות קוליות עדיין לא יכולות לשאול את "Site size" בשלב "Site visit".');
    const [titled] = movedQuestionProblems([{ label: "Q", stepTitle: "Discovery" }]);
    expect(titled.message).toBe('Calls cannot ask "Q" in the step "Discovery" yet.');
    expect(titled).not.toHaveProperty("stepId");
  });

  it("no step known (none, or an id the flow does not have): outside its usual step; never an id", () => {
    for (const m of [{ label: "Budget" }, { label: "Budget", stepId: "gone_1" }] as MovedQuestion[]) {
      const [p] = movedQuestionProblems([m]);
      expect(p).toMatchObject({ code: "question_home_not_on_calls", field: "questions", message: 'Calls cannot ask "Budget" outside its usual step yet.', key: "voice.flow.question_home_not_on_calls_other", params: { question: "Budget" } });
      expect(p).not.toHaveProperty("kind");
      expect(callFlowProblemText(p, EN)).toBe(p.message);
      expect(callFlowProblemText(p, HE)).toBe('שיחות קוליות עדיין לא יכולות לשאול את "Budget" מחוץ לשלב הרגיל שלה.');
    }
  });

  it("one problem per question, in order; total on junk", () => {
    const ps = movedQuestionProblems([{ label: "A", stepKind: "open", stepId: "open" }, { label: "B" }]);
    expect(ps.map((p) => p.message)).toEqual(['Calls cannot ask "A" in the step "Open" yet.', 'Calls cannot ask "B" outside its usual step yet.']);
    expect(movedQuestionProblems([])).toEqual([]);
    expect(movedQuestionProblems(undefined)).toEqual([]);
    expect(movedQuestionProblems([null, 3, "x"] as unknown as MovedQuestion[])).toEqual([]);
  });
});

describe("voiceRunsFlows with moved questions", () => {
  const moved: MovedQuestion[] = [{ label: "Budget", stepId: "recommend", stepKind: "recommend" }];
  const SENTENCE = 'Calls cannot ask "Budget" in the step "Recommend" yet.';

  it("no flow: refused with the sentence", () => {
    for (const o of [{}, { flow: undefined }, { flow: null }]) {
      const r = voiceRunsFlows(null, { ...o, movedQuestions: moved });
      expect(r).toEqual({ ok: false, reason: SENTENCE, problems: movedQuestionProblems(moved) });
    }
  });

  it("with a flow calls cannot run: the flow's problems first, then the moved questions", () => {
    const flow = { v: 1, steps: [...steps(), { id: "book_meeting", kind: "book_meeting" }] };
    const r = voiceRunsFlows(null, { flow, movedQuestions: moved });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe('Calls cannot run the step "Book a meeting" yet.');
      expect(r.problems?.map((p) => p.code)).toEqual(["kind_not_on_calls", "question_home_not_on_calls"]);
      expect(callFlowProblemsText(r.problems!, EN)).toBe('Calls cannot run the step "Book a meeting" yet. (and 1 more)');
    }
    // A flow calls can run: only the moved question.
    const ok = voiceRunsFlows(null, { flow: { v: 1, steps: steps() }, movedQuestions: moved });
    expect(ok).toEqual({ ok: false, reason: SENTENCE, problems: movedQuestionProblems(moved) });
  });

  it("an older engine: its own reason first, as before (no problems)", () => {
    const r = voiceRunsFlows({}, { engine: "classic", movedQuestions: moved });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toContain("only the standard steps");
      expect(r.problems).toBeUndefined();
    }
    const off = voiceRunsFlows({}, { leanBuyerCalls: false, movedQuestions: moved });
    expect(!off.ok && off.reason).toMatch(/older call instructions/);
  });

  it("an empty list: exactly today's results", () => {
    expect(voiceRunsFlows(null, { movedQuestions: [] })).toEqual({ ok: true });
    expect(voiceRunsFlows(null, { flow: { v: 1, steps: steps() }, movedQuestions: [] })).toEqual({ ok: true });
    expect(voiceRunsFlows({}, { engine: "classic", movedQuestions: [] })).toEqual(voiceRunsFlows({}, { engine: "classic" }));
  });
});

describe("movedQuestionsOf (Make live's definition: movedFields; fails closed where Make live fails open)", () => {
  const fields = [
    { key: "seats", label: "Seats", stage: "before_quote" },
    { key: "budget", label: " Budget ", stage: "optional", step: "recommend" },
    { key: "home", label: "Home", stage: "optional", step: "understand" },
    { key: "gone", label: "Gone", stage: "optional", step: "nowhere" },
    { key: "opener", label: "Opener", stage: "before_quote", step: "open" },
    { key: "late", label: "Late", stage: "optional", step: "quote_close" },
    { key: "form", label: "Form", stage: "before_order_form", step: "recommend" },
    { key: "blank", label: "Blank", stage: "optional", step: "  " },
    { key: "num", label: "Num", stage: "optional", step: 3 },
  ];
  const custom = { v: 1, steps: [...steps().slice(0, 2), { id: "c1", kind: "understand", title: " Site visit " }, ...steps().slice(2)] };

  it("exactly Make live's list (lib/agent/service.ts callsMovedQuestions) on readable fields, any flow", () => {
    for (const flow of [undefined, null, "junk", { v: 1, steps: steps() }, custom, { v: 1, steps: [] }]) {
      expect(movedQuestionsOf(fields, flow), JSON.stringify(flow)).toEqual(callsMovedQuestions(fields, flow));
    }
    expect(movedQuestionsOf(fields, undefined)).toEqual([
      { label: "Budget", stepId: "recommend", stepKind: "recommend" },
      { label: "Opener", stepId: "open", stepKind: "open" },
    ]);
  });

  it("the default home, an id the flow does not have, a step after the quote, an order-form field, a non-string step: not moved", () => {
    for (const f of fields.filter((x) => !["budget", "opener"].includes(x.key))) {
      expect(movedQuestionsOf([f], undefined), f.key).toEqual([]);
      expect(callFlowProblems({ voiceSettings: null, flow: undefined, fields: [f] }), f.key).toBeNull();
    }
  });

  it("only the fields that carry a `step` (the buyer gate's read) give the same answer as all of them", () => {
    const subset = fields.filter((f) => "step" in f);
    for (const flow of [undefined, custom]) expect(movedQuestionsOf(subset, flow)).toEqual(movedQuestionsOf(fields, flow));
  });

  it("a truly moved question: the same sentence as Make live", () => {
    const one = [{ key: "budget", label: "Budget", stage: "optional", step: "recommend" }];
    const reason = makeLiveCallsProblem({ flow: undefined, fields: one, voiceSettings: null, takesCalls: true });
    expect(reason).toBe('Calls cannot ask "Budget" in the step "Recommend" yet.');
    expect(callFlowProblems({ voiceSettings: null, flow: undefined, fields: one })?.[0].message).toBe(reason);
  });

  it("fails closed: a field with a `step` it cannot read, `fields` not a list but carrying a `step`, or a throwing read", () => {
    const OUTSIDE = 'Calls cannot ask "Budget" outside its usual step yet.';
    const noStage = [{ key: "budget", label: "Budget", step: "recommend" }];
    expect(callsMovedQuestions(noStage, undefined)).toEqual([]); // Make live: open
    expect(movedQuestionsOf(noStage, undefined)).toEqual([{ label: "Budget" }]);
    expect(callFlowProblems({ voiceSettings: null, flow: undefined, fields: noStage })?.map((p) => p.message)).toEqual([OUTSIDE]);
    // Even with a `step` that would not be a move: the gate cannot tell, so it refuses.
    expect(movedQuestionsOf([{ key: "k", step: "understand" }], undefined)).toEqual([{ label: "k" }]);
    // Readable moved fields first, then the unreadable ones.
    expect(movedQuestionsOf([...noStage, fields[1]], undefined)).toEqual([{ label: "Budget", stepId: "recommend", stepKind: "recommend" }, { label: "Budget" }]);
    // Not a list, carrying a step.
    expect(movedQuestionsOf({ key: "budget", label: "Budget", stage: "optional", step: "recommend" }, undefined)).toEqual([{ label: "Budget" }]);
    // A throwing read: refused (never throws).
    const hostile = [new Proxy({}, { get() { throw new Error("boom"); } })];
    expect(() => movedQuestionsOf(hostile, null)).not.toThrow();
    expect(callFlowProblems({ voiceSettings: null, flow: undefined, fields: hostile })?.map((p) => p.message)).toEqual([
      'Calls cannot ask "question" outside its usual step yet.',
      // The "Must have" read fails closed on it too (lib/voice/flow-gate.ts mustHaveQuestionsOf).
      "Calls cannot treat a question as must-have yet.",
    ]);
  });

  it("no field with a step, or junk with none: [] (callFlowProblems as before)", () => {
    for (const junk of [undefined, null, "x", 3, {}, [null, 1, "s", []], { key: "k" }]) expect(movedQuestionsOf(junk, "junk")).toEqual([]);
    expect(movedQuestionsOf([{ key: "seats", label: "Seats" }], null)).toEqual([]);
    expect(callFlowProblems({ voiceSettings: null, flow: undefined, fields: [{ key: "seats", label: "Seats" }] })).toBeNull();
    expect(callFlowProblems({ voiceSettings: null, flow: null })).toBeNull();
    expect(callFlowProblems({ voiceSettings: null, flow: undefined, fields })?.map((p) => p.message)).toEqual([
      'Calls cannot ask "Budget" in the step "Recommend" yet.',
      'Calls cannot ask "Opener" in the step "Open" yet.',
    ]);
  });
});
