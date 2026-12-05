/**
 * The conversation flow as data (lib/sales-core/flow.ts, flow engine phase 1): the default flow and the resolver.
 * Pure; no model, no database.
 */
import { describe, expect, it } from "vitest";
import { QUESTION_CEILING } from "@/lib/agent/core/stage";
import {
  ACTION_IDS, DEFAULT_FLOW, DEFAULT_STEP_PARAMS, doneWhenOf, enterWhenOf, resolveFlow, resolveStages, resolveSteps, SALES_STAGE_IDS, SALES_STAGES,
  STEP_DEFAULTS, stepParamsOf, validateFlowParams,
  type Flow, type FlowOutcome, type StoredFlow,
} from "@/lib/sales-core";

describe("step params", () => {
  it("the defaults map today's literals: the ceiling is QUESTION_CEILING, one question or two exchanges, the budget", () => {
    expect(DEFAULT_STEP_PARAMS.understand).toEqual({
      factsKnown: true, afterQuestions: "budget", ceiling: QUESTION_CEILING, questionsWhenNothingMissing: 1, exchangesWhenNothingMissing: 2,
    });
    expect(DEFAULT_STEP_PARAMS.recommend).toEqual({ buyerConfirmed: true });
    expect(DEFAULT_STEP_PARAMS.quote_close).toEqual({ enterOnPriceAsked: true });
    expect(Object.keys(DEFAULT_STEP_PARAMS)).toEqual([...SALES_STAGE_IDS]);
    expect(Object.isFrozen(DEFAULT_STEP_PARAMS.understand)).toBe(true);
  });

  it("DEFAULT_FLOW is built from the default params, none stored on the steps", () => {
    for (const s of DEFAULT_FLOW.steps) {
      expect(s.doneWhen).toEqual(doneWhenOf(s.kind));
      expect(s.doneWhen).toEqual(doneWhenOf(s.kind, DEFAULT_STEP_PARAMS[s.id as keyof typeof DEFAULT_STEP_PARAMS] as never));
      expect(s.enterWhen).toEqual(enterWhenOf(s.kind));
      expect(s.params).toBeUndefined();
    }
  });

  it("stepParamsOf: valid params over the defaults; junk keeps the default; never throws", () => {
    expect(stepParamsOf("understand", { ceiling: 4, afterQuestions: 2 })).toEqual({ ...DEFAULT_STEP_PARAMS.understand, ceiling: 4, afterQuestions: 2 });
    expect(stepParamsOf("understand", { ceiling: 0, afterQuestions: "x", factsKnown: "yes", extra: 1 })).toEqual(DEFAULT_STEP_PARAMS.understand);
    expect(stepParamsOf("recommend", { buyerConfirmed: false })).toEqual({ buyerConfirmed: true });
    for (const j of [undefined, null, 3, "x", [], new Proxy({}, { has() { throw new Error("boom"); }, getOwnPropertyDescriptor() { throw new Error("boom"); } })]) {
      expect(stepParamsOf("understand", j)).toEqual(DEFAULT_STEP_PARAMS.understand);
    }
  });

  it("doneWhenOf / enterWhenOf: params change the conditions; later kinds are never done", () => {
    expect(doneWhenOf("understand", { factsKnown: false })).toEqual({
      all: [{ is: "agent_spoke" }, { any: [{ is: "questions_asked", atLeast: 6 }, { all: [{ not: { is: "price_asked" } }, { is: "questions_asked", atLeast: "budget" }] }] }],
    });
    expect(enterWhenOf("quote_close", { enterOnPriceAsked: false })).toEqual({ is: "quote", in: ["awaiting_approval"] });
    expect(enterWhenOf("understand")).toBeUndefined();
    expect(doneWhenOf("custom")).toEqual({ any: [] });
    expect(doneWhenOf("book_meeting")).toEqual({ any: [] });
  });

  it("validateFlowParams: toggles and numbers only", () => {
    expect(validateFlowParams("understand", undefined)).toEqual({});
    expect(validateFlowParams("understand", { ceiling: 5, afterQuestions: "budget", factsKnown: false })).toEqual({});
    expect(validateFlowParams("understand", "x")).toEqual({ params: "must be an object" });
    expect(Object.keys(validateFlowParams("understand", { ceiling: 7, afterQuestions: 1.5, factsKnown: 1, when: "the buyer is happy" })).sort())
      .toEqual(["afterQuestions", "ceiling", "factsKnown", "when"]);
    expect(validateFlowParams("understand", { ceiling: 3, afterQuestions: 4 })).toEqual({ afterQuestions: "must not be above the ceiling" });
    expect(validateFlowParams("recommend", { buyerConfirmed: false })).toEqual({ buyerConfirmed: "must be true" });
    expect(validateFlowParams("open", { anything: true })).toEqual({ anything: "unknown" });
    expect(validateFlowParams("custom", { maxTurns: 2 })).toEqual({ maxTurns: "unknown" });
  });

  it("the outcomes include the next meeting with another person", () => {
    const o: FlowOutcome[] = ["paid_on_call", "quote_given", "meeting_booked", "handed_over", "next_meeting_other_person"];
    expect(o).toHaveLength(5);
    expect(DEFAULT_FLOW.outcome).toBe("paid_on_call");
  });
});

describe("DEFAULT_FLOW", () => {
  it("has the six stage ids, in SALES_STAGE_IDS order, id equal to kind, all on", () => {
    expect(DEFAULT_FLOW.v).toBe(1);
    expect(DEFAULT_FLOW.steps.map((s) => s.id)).toEqual([...SALES_STAGE_IDS]);
    for (const s of DEFAULT_FLOW.steps) {
      expect(s.kind).toBe(s.id);
      expect(s.on).toBe(true);
      expect(s.allow).toEqual([...ACTION_IDS]);
      // No company text: titles and goals come from the stage definitions.
      expect(s.title).toBeUndefined();
      expect(s.goal).toBeUndefined();
    }
  });

  it("only Quote and close has an enterWhen; After is never done", () => {
    expect(DEFAULT_FLOW.steps.filter((s) => s.enterWhen).map((s) => s.id)).toEqual(["quote_close"]);
    expect(DEFAULT_FLOW.steps.at(-1)?.doneWhen).toEqual({ any: [] });
  });

  it("the conditions of the B3 table", () => {
    const B = { is: "facts_known", of: "before_quote" };
    const by = Object.fromEntries(DEFAULT_FLOW.steps.map((s) => [s.id, s]));
    expect(by.open.doneWhen).toEqual({ is: "agent_spoke" });
    expect(by.understand.doneWhen).toEqual({
      all: [
        { is: "agent_spoke" },
        {
          any: [
            { is: "questions_asked", atLeast: 6 },
            {
              all: [
                { not: { is: "price_asked" } },
                {
                  any: [
                    { all: [B, { any: [{ is: "questions_asked", atLeast: 1 }, { is: "exchanges", atLeast: 2 }] }] },
                    { all: [{ not: B }, { is: "questions_asked", atLeast: "budget" }] },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    expect(by.recommend.doneWhen).toEqual({ is: "confirmed", key: "_recommendation_confirmed" });
    expect(by.quote_close.doneWhen).toEqual({ is: "quote", in: ["ready"] });
    expect(by.quote_close.enterWhen).toEqual({ any: [{ is: "quote", in: ["awaiting_approval"] }, { all: [{ is: "price_asked" }, B] }] });
    expect(by.order_form.doneWhen).toEqual({ any: [{ is: "order_form", in: ["sent"] }, { is: "order", state: "signed" }, { is: "order", state: "paid" }] });
  });

  it("is frozen, steps and conditions included", () => {
    expect(Object.isFrozen(DEFAULT_FLOW)).toBe(true);
    expect(Object.isFrozen(DEFAULT_FLOW.steps)).toBe(true);
    for (const s of DEFAULT_FLOW.steps) {
      expect(Object.isFrozen(s)).toBe(true);
      expect(Object.isFrozen(s.doneWhen)).toBe(true);
    }
  });
});

describe("resolveFlow (phase 1: does not read playbook.flow)", () => {
  it("returns DEFAULT_FLOW for undefined and null", () => {
    expect(resolveFlow(undefined)).toBe(DEFAULT_FLOW);
    expect(resolveFlow(null)).toBe(DEFAULT_FLOW);
  });

  it("never throws on junk, and returns DEFAULT_FLOW", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const junk: unknown[] = [
      0, 1, NaN, "", "flow", true, false, [], [1, 2], {}, { v: 2 }, { v: 1, steps: "x" }, { v: 1, steps: [null, 3] },
      { v: 1, steps: [{ id: "open", kind: "nope" }] }, Symbol("s"), () => 1, cyclic, Object.create(null),
      new Proxy({}, { get() { throw new Error("boom"); } }),
    ];
    for (const j of junk) expect(resolveFlow(j)).toBe(DEFAULT_FLOW);
  });

  it("a valid-looking stored flow is not read yet", () => {
    const stored: StoredFlow = { v: 1, outcome: "quote_given", steps: [{ id: "open", kind: "open", on: false, title: "Hello" }] };
    expect(resolveFlow(stored)).toBe(DEFAULT_FLOW);
  });
});

describe("resolveSteps (phase 2, push 1)", () => {
  it("STEP_DEFAULTS: the default title and goal of the six kinds, from SALES_STAGES", () => {
    expect(Object.keys(STEP_DEFAULTS)).toEqual([...SALES_STAGE_IDS]);
    for (const s of SALES_STAGES) expect(STEP_DEFAULTS[s.id]).toEqual({ title: s.title, goal: s.goal });
    expect(Object.isFrozen(STEP_DEFAULTS.open)).toBe(true);
  });

  it("for DEFAULT_FLOW: resolveStages item for item, plus kind (no overrides, a rename, junk)", () => {
    const cases: unknown[] = [
      undefined, null, { recommend: { title: "Suggest" } }, { understand: { title: "Discover", goal: "Learn what they run.", questions: ["Which brand?"] } },
      "junk", 3, [], { open: "x", nope: { title: "Y" }, recommend: { title: "" } },
    ];
    for (const stages of cases) {
      expect(resolveSteps(DEFAULT_FLOW, stages)).toEqual(resolveStages(stages).map((s) => ({ ...s, kind: s.id })));
    }
    const renamed = resolveSteps(DEFAULT_FLOW, { recommend: { title: "Suggest" } });
    expect(renamed[2]).toMatchObject({ id: "recommend", kind: "recommend", number: 3, label: "3 Suggest", defaultLabel: "3 Recommend" });
  });

  it("numbers the steps that are on by position; texts come from the stage definitions by id", () => {
    const five: Flow = { ...DEFAULT_FLOW, steps: DEFAULT_FLOW.steps.map((s) => (s.id === "recommend" ? { ...s, on: false } : s)) };
    const steps = resolveSteps(five, { quote_close: { title: "Price it" } });
    expect(steps.map((s) => [s.id, s.number, s.label, s.defaultLabel])).toEqual([
      ["open", 1, "1 Open", "1 Open"],
      ["understand", 2, "2 Understand", "2 Understand"],
      ["quote_close", 3, "3 Price it", "3 Quote and close"],
      ["order_form", 4, "4 Order form", "4 Order form"],
      ["after", 5, "5 After", "5 After"],
    ]);
  });

  it("is total: a flow with no step on, or junk, gives the default steps; never throws", () => {
    const none: Flow = { ...DEFAULT_FLOW, steps: DEFAULT_FLOW.steps.map((s) => ({ ...s, on: false })) };
    const def = resolveSteps(DEFAULT_FLOW, undefined);
    expect(resolveSteps(none, undefined)).toEqual(def);
    for (const j of [undefined, null, {}, { steps: "x" }, { steps: [null, 3] }, new Proxy({}, { get() { throw new Error("boom"); } })]) {
      expect(resolveSteps(j as unknown as Flow, undefined)).toEqual(def);
    }
  });
});
