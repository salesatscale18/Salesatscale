/**
 * The problems of lib/voice/flow-support.ts callRunsFlow by message key (`voice.flow.*`): every code has its English
 * and Hebrew keys, the English rendering through the key equals the problem's `message` (which Make live shows
 * verbatim), and a built-in step's name is the viewer's language's step title. Pure.
 */
import { describe, expect, it } from "vitest";
import en from "@/lib/i18n/messages/en.json";
import he from "@/lib/i18n/messages/he.json";
import { translator, type MessageKey } from "@/lib/i18n";
import { SALES_STAGE_IDS } from "@/lib/sales-core/stages";
import { STEP_DEFAULTS } from "@/lib/sales-core/flow";
import { callFlowProblemText, callFlowProblemsText, callRunsFlow, movedQuestionProblems, mustHaveProblems, type CallFlowProblem, type CallFlowProblemCode, type CallFlowText } from "@/lib/voice/flow-support";

const CODES: CallFlowProblemCode[] = [
  "flow_unreadable", "flow_invalid", "ending_not_on_calls", "kind_not_on_calls", "custom_step", "step_field_not_on_calls",
  "step_param_not_on_calls", "step_needed_on_calls", "order_not_on_calls", "question_home_not_on_calls",
  "must_have_not_on_calls",
];

type Step = Record<string, unknown>;
const stored = (over: Record<string, Step> = {}, extra: Record<string, unknown> = {}) => ({
  v: 1, ...extra, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...over[id] })),
});
const order = (ids: string[]) => ({ v: 1, steps: ids.map((id) => ({ id, kind: id })) });

/** Flows that between them give every code and every wording of each. */
const FLOWS: unknown[] = [
  "junk",
  stored({ understand: { params: { afterQuestions: 9 } } }),
  ...["quote_given", "meeting_booked", "handed_over", "next_meeting_other_person", "dance"].map((outcome) => stored({}, { outcome })),
  ...["explore_needs", "size_solution", "qualify", "present", "book_meeting", "next_step"].map((k) => ({ v: 1, steps: [...stored().steps, { id: k, kind: k }] })),
  { v: 1, steps: [...stored().steps, { id: "x1", kind: "dance" }] },
  { v: 1, steps: [...stored().steps, { id: "c1", kind: "custom", title: "Site visit" }] },
  { v: 1, steps: [...stored().steps, { id: "c2", kind: "custom" }] },
  { v: 1, steps: [...stored().steps, { id: "c3", kind: "understand" }] },
  stored({ understand: { title: "Discovery", goal: "g", guidance: "b", questions: ["q"], finds: ["f"], colour: "red" } }),
  stored({ recommend: { params: { buyerConfirmed: false } } }),
  stored({ order_form: { on: false } }),
  { v: 1, steps: [] },
  order(["open", "recommend", "understand", "quote_close", "order_form", "after"]),
];
const ALL: CallFlowProblem[] = [
  ...FLOWS.flatMap((f) => {
    const r = callRunsFlow(f);
    return r.ok ? [] : r.reasons;
  }),
  // Playbook questions moved out of their usual step: a built-in step, a step's own title, a later kind, no step.
  ...movedQuestionProblems([
    { label: "Budget", stepId: "recommend", stepKind: "recommend" }, { label: "Site size", stepId: "c1", stepKind: "custom", stepTitle: "Site visit" },
    { label: "Team", stepId: "qualify", stepKind: "qualify" }, { label: "Budget" },
  ]),
  // Playbook questions marked "Must have": by label, and with no label.
  ...mustHaveProblems(["Number of sites", ""]),
];

const EN = translator("en");
const HE = translator("he");
const keysOf = (p: CallFlowProblem): string[] => [p.key, ...Object.values(p.params).flatMap((v: CallFlowText) => (typeof v === "string" ? [] : [v.key]))];

describe("call flow problems by key", () => {
  it("the table covers every code", () => {
    expect(new Set(ALL.map((p) => p.code))).toEqual(new Set(CODES));
    expect(ALL.length).toBeGreaterThanOrEqual(30);
  });

  it("every problem's key and word keys exist in English and Hebrew", () => {
    for (const p of ALL) {
      for (const k of keysOf(p)) {
        expect(k in en, `en ${k}`).toBe(true);
        expect(k in he, `he ${k}`).toBe(true);
      }
    }
  });

  it("the English rendering through the key equals the message, for every problem in the table", () => {
    for (const p of ALL) expect(callFlowProblemText(p, EN), p.key).toBe(p.message);
  });

  it("Hebrew: the sentence in Hebrew, with the Hebrew step title; a step's own title as given", () => {
    for (const p of ALL) {
      const text = callFlowProblemText(p, HE);
      expect(text, p.key).not.toBe(p.message);
      expect(text).not.toMatch(/[{}]/);
    }
    const swapped = ALL.find((p) => p.code === "order_not_on_calls")!;
    expect(callFlowProblemText(swapped, HE)).toBe(`שיחות קוליות עדיין לא יכולות להריץ את "${he["flow.step.understand.name"]}" אחרי "${he["flow.step.recommend.name"]}".`);
    const own = ALL.find((p) => p.code === "custom_step" && p.params.step === "Site visit")!;
    expect(callFlowProblemText(own, HE)).toContain('"Site visit"');
  });

  it("a built-in step's English title key is the flow's own step title", () => {
    for (const k of SALES_STAGE_IDS) expect(en[`flow.step.${k}.name` as MessageKey]).toBe(STEP_DEFAULTS[k].title);
  });

  it("a problem without a key: its English message", () => {
    expect(callFlowProblemText({ message: "As is." }, HE)).toBe("As is.");
  });

  it("a field written on a built-in step: \"you wrote for\", in English and Hebrew", () => {
    const field = ALL.find((p) => p.code === "step_field_not_on_calls" && p.key === "voice.flow.step_field_not_on_calls" && p.stepId === "understand" && p.field === "title");
    expect(field).toBeDefined();
    expect(field!.message).toBe(`Calls cannot use the name you wrote for "${en["flow.step.understand.name"]}" yet.`);
    expect(callFlowProblemText(field!, HE)).toBe(`שיחות קוליות עדיין לא משתמשות ב${he["voice.flow.field.title"]} שכתבת עבור "${he["flow.step.understand.name"]}".`);
  });
});

describe("one sentence for a screen: the first problem, then \" (and n more)\"", () => {
  const one: Pick<CallFlowProblem, "message"> = { message: "First." };
  const more = (n: number) => [one, ...Array.from({ length: n }, (_, i) => ({ message: `Other ${i}.` }))];
  it("one problem: its sentence only", () => {
    expect(callFlowProblemsText([one], EN)).toBe("First.");
    expect(callFlowProblemsText([], EN)).toBe("");
  });
  it("two or more: \" (and n more)\" after the first sentence, in English and Hebrew", () => {
    expect(callFlowProblemsText(more(1), EN)).toBe("First. (and 1 more)");
    expect(callFlowProblemsText(more(3), EN)).toBe("First. (and 3 more)");
    expect(callFlowProblemsText(more(1), HE)).toBe("First. (ועוד 1)");
    expect(callFlowProblemsText(more(2), HE)).toBe("First. (ועוד 2)");
  });
});
