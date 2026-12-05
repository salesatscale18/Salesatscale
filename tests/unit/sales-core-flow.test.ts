/**
 * The conversation flow as data (lib/sales-core/flow.ts, flow engine phase 1 and 2): the default flow, the resolver
 * (push 2b: it reads a stored flow), the price hold's context and the flow map sentence. Pure; no model, no database.
 */
import { describe, expect, it } from "vitest";
import { QUESTION_BUDGET, QUESTION_CEILING } from "@/lib/agent/core/stage";
import {
  ACTION_IDS, DEFAULT_FLOW, DEFAULT_STEP_PARAMS, doneWhenOf, enterWhenOf, exchangesForQuestions, FLOW_QUESTION_BUDGET, flowMapSentence, resolveFlow, resolveStages, resolveSteps, SALES_STAGE_IDS,
  SALES_STAGES, STEP_DEFAULTS, stepOn, stepParamsOf, validateFlowParams,
  type Flow, type FlowOutcome, type StoredFlow,
} from "@/lib/sales-core";

/** The standard flow's six steps, stored in full, with changes by id. */
const stored = (over: Record<string, Record<string, unknown>> = {}): StoredFlow =>
  ({ v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...over[id] })) }) as StoredFlow;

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

  it("Understand's exchanges follow its questions: N given and exchanges not, exchanges = N + 1; the default unchanged", () => {
    // The default pair already follows the tie; no params, or junk, give exactly today's values.
    expect(exchangesForQuestions(DEFAULT_STEP_PARAMS.understand.questionsWhenNothingMissing)).toBe(DEFAULT_STEP_PARAMS.understand.exchangesWhenNothingMissing);
    expect(stepParamsOf("understand")).toEqual({ factsKnown: true, afterQuestions: "budget", ceiling: 6, questionsWhenNothingMissing: 1, exchangesWhenNothingMissing: 2 });
    expect(stepParamsOf("understand", { questionsWhenNothingMissing: 0 })).toEqual(DEFAULT_STEP_PARAMS.understand);
    expect(stepParamsOf("understand", { questionsWhenNothingMissing: 7 })).toEqual(DEFAULT_STEP_PARAMS.understand);
    expect(stepParamsOf("understand", { ceiling: 5 })).toEqual({ ...DEFAULT_STEP_PARAMS.understand, ceiling: 5 });
    for (const n of [1, 3, 5, 6]) {
      expect(stepParamsOf("understand", { questionsWhenNothingMissing: n })).toEqual({
        ...DEFAULT_STEP_PARAMS.understand, questionsWhenNothingMissing: n, exchangesWhenNothingMissing: n + 1,
      });
      // Junk exchanges are not given: the tie applies.
      expect(stepParamsOf("understand", { questionsWhenNothingMissing: n, exchangesWhenNothingMissing: "x" }).exchangesWhenNothingMissing).toBe(n + 1);
    }
    // An explicit valid exchanges wins.
    expect(stepParamsOf("understand", { questionsWhenNothingMissing: 3, exchangesWhenNothingMissing: 2 }).exchangesWhenNothingMissing).toBe(2);
    expect(stepParamsOf("understand", { questionsWhenNothingMissing: 3, exchangesWhenNothingMissing: 6 }).exchangesWhenNothingMissing).toBe(6);
    expect(stepParamsOf("understand", { exchangesWhenNothingMissing: 5 }).exchangesWhenNothingMissing).toBe(5);
    // The default flow's Understand is unchanged; a stored N gives N + 1 in its condition (chat and voice read it).
    expect(resolveFlow(undefined)).toBe(DEFAULT_FLOW);
    expect(resolveFlow(stored({ understand: { params: { questionsWhenNothingMissing: 1 } } }))).toBe(DEFAULT_FLOW);
    for (const n of [3, 5]) {
      const u = resolveFlow(stored({ understand: { params: { questionsWhenNothingMissing: n } } })).steps.find((s) => s.id === "understand")!;
      expect(u.doneWhen).toEqual(doneWhenOf("understand", { questionsWhenNothingMissing: n, exchangesWhenNothingMissing: n + 1 }));
      expect(JSON.stringify(u.doneWhen)).toContain(`{"is":"exchanges","atLeast":${n + 1}}`);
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

describe("resolveFlow (push 2b: reads playbook.flow)", () => {
  it("returns DEFAULT_FLOW for undefined and null", () => {
    expect(resolveFlow(undefined)).toBe(DEFAULT_FLOW);
    expect(resolveFlow(null)).toBe(DEFAULT_FLOW);
  });

  it("the standard flow stored explicitly is DEFAULT_FLOW itself", () => {
    expect(resolveFlow(stored())).toBe(DEFAULT_FLOW);
    expect(resolveFlow({ ...stored({ open: { on: true }, understand: { params: { questionsWhenNothingMissing: 1, afterQuestions: "budget" } }, quote_close: { params: { enterOnPriceAsked: true } } }), outcome: "paid_on_call" }))
      .toBe(DEFAULT_FLOW);
    // Understand's number of questions is the question budget, never read from the flow.
    expect(resolveFlow(stored({ understand: { params: { afterQuestions: 5 } } }))).toBe(DEFAULT_FLOW);
  });

  it("Recommend off: the steps that are on, in order; the others as the default", () => {
    const f = resolveFlow(stored({ recommend: { on: false } }));
    expect(f).not.toBe(DEFAULT_FLOW);
    expect(f.outcome).toBe("paid_on_call");
    expect(f.steps.map((s) => [s.id, s.on])).toEqual([["open", true], ["understand", true], ["recommend", false], ["quote_close", true], ["order_form", true], ["after", true]]);
    for (const s of f.steps) {
      const d = DEFAULT_FLOW.steps.find((x) => x.id === s.id)!;
      expect(s.doneWhen).toEqual(d.doneWhen);
      expect(s.enterWhen).toEqual(d.enterWhen);
      expect(s.allow).toEqual(d.allow);
      expect(s.params).toBeUndefined();
    }
    expect(stepOn(f, "recommend")).toBe(false);
    expect(stepOn(f, "understand")).toBe(true);
    expect(stepOn(DEFAULT_FLOW, "recommend")).toBe(true);
    expect(Object.isFrozen(f)).toBe(true);
    expect(Object.isFrozen(f.steps[1]!.doneWhen)).toBe(true);
  });

  it("Understand off, both off", () => {
    expect(resolveFlow(stored({ understand: { on: false } })).steps.filter((s) => s.on).map((s) => s.id)).toEqual(["open", "recommend", "quote_close", "order_form", "after"]);
    expect(resolveFlow(stored({ understand: { on: false }, recommend: { on: false } })).steps.filter((s) => s.on).map((s) => s.id)).toEqual(["open", "quote_close", "order_form", "after"]);
  });

  it("the three params act: questionsWhenNothingMissing, enterOnPriceAsked (with the narrowed price hold)", () => {
    const f = resolveFlow(stored({ understand: { params: { questionsWhenNothingMissing: 3 } }, quote_close: { params: { enterOnPriceAsked: false } } }));
    const by = Object.fromEntries(f.steps.map((s) => [s.id, s]));
    expect(by.understand!.params).toEqual({ questionsWhenNothingMissing: 3 });
    expect(by.understand!.doneWhen).toEqual(doneWhenOf("understand", { questionsWhenNothingMissing: 3 }, { hasQuote: true, quoteOnPriceAsked: false }));
    expect(by.quote_close!.enterWhen).toEqual({ is: "quote", in: ["awaiting_approval"] });
    expect(by.quote_close!.params).toEqual({ enterOnPriceAsked: false });
  });

  it("a flow the check refuses is DEFAULT_FLOW as a whole (never half applied)", () => {
    // Recommend off, but a param refused for now: nothing of it applies.
    expect(resolveFlow(stored({ recommend: { on: false }, understand: { params: { ceiling: 4 } } }))).toBe(DEFAULT_FLOW);
    expect(resolveFlow(stored({ recommend: { on: false }, open: { on: false } }))).toBe(DEFAULT_FLOW);
    expect(resolveFlow({ ...stored({ recommend: { on: false } }), outcome: "quote_given" })).toBe(DEFAULT_FLOW);
  });

  it("resolves a stored value once (the same object: the same flow)", () => {
    const s = stored({ recommend: { on: false } });
    expect(resolveFlow(s)).toBe(resolveFlow(s));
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

  it("a stored flow with kinds, endings or texts not built yet is the default", () => {
    const s: StoredFlow = { v: 1, outcome: "quote_given", steps: [{ id: "open", kind: "open", on: false, title: "Hello" }] };
    expect(resolveFlow(s)).toBe(DEFAULT_FLOW);
  });
});

describe("doneWhenOf(understand): the price hold and the flow around it", () => {
  const B = { is: "facts_known", of: "before_quote" };
  const holdOf = (c: ReturnType<typeof doneWhenOf>) => (((c as { all: unknown[] }).all[1] as { any: unknown[] }).any[1] as { all: unknown[] }).all;
  it("the default (a Quote step entered on a price question): today's hold, the same condition", () => {
    expect(doneWhenOf("understand", undefined, { hasQuote: true, quoteOnPriceAsked: true })).toEqual(doneWhenOf("understand"));
    expect(holdOf(doneWhenOf("understand"))[0]).toEqual({ not: { is: "price_asked" } });
  });
  it("Quote not entered on a price question: the hold applies only while something is missing", () => {
    expect(holdOf(doneWhenOf("understand", undefined, { quoteOnPriceAsked: false }))[0]).toEqual({ not: { all: [{ is: "price_asked" }, { not: B }] } });
  });
  it("no Quote step: no hold", () => {
    const h = holdOf(doneWhenOf("understand", undefined, { hasQuote: false }));
    expect(h).toHaveLength(1);
    expect(JSON.stringify(h)).not.toContain("price_asked");
  });
});

describe("flowMapSentence (W5)", () => {
  const five: Flow = { ...DEFAULT_FLOW, steps: DEFAULT_FLOW.steps.map((s) => (s.id === "recommend" ? { ...s, on: false } : s)) };
  it("null for the standard steps in the standard order, renamed or not", () => {
    expect(flowMapSentence(resolveSteps(DEFAULT_FLOW, undefined))).toBeNull();
    expect(flowMapSentence(resolveSteps(DEFAULT_FLOW, { recommend: { title: "Suggest" }, quote_close: { title: "Price and close" } }))).toBeNull();
    expect(flowMapSentence([])).toBeNull();
  });
  it("another flow: the company's step names, as written, in order", () => {
    expect(flowMapSentence(resolveSteps(five, undefined))).toBe("A sale usually goes: Open, Understand, Quote and close, Order form, After.");
    expect(flowMapSentence(resolveSteps(five, { understand: { title: "Discovery call" }, quote_close: { title: "ROI and price" } })))
      .toBe("A sale usually goes: Open, Discovery call, ROI and price, Order form, After.");
  });
});

describe("FLOW_QUESTION_BUDGET", () => {
  it("is the question budget's range (lib/agent/core/stage.ts QUESTION_BUDGET)", () => {
    expect(FLOW_QUESTION_BUDGET).toEqual({ min: QUESTION_BUDGET.min, max: QUESTION_BUDGET.max });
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
