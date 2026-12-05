/**
 * The flow interpreter (lib/agent/core/flow-engine.ts, flow engine phase 1): each Cond kind, and the nine rules of
 * today's stage cascade (design B1) one by one over DEFAULT_FLOW; push 2b: stored flows (each on/off combination, the
 * three params) read through resolveFlow, and the price gate. Pure; no model, no database.
 */
import { describe, expect, it } from "vitest";
import type { DealFieldValue } from "@/db/schema";
import { currentStep, factsOf, holds, priceGateStep, pricesOpenFor, type FlowFacts } from "@/lib/agent/core/flow-engine";
import { pricesAllowed } from "@/lib/agent/core/facts";
import { DEFAULT_FLOW, doneWhenOf, enterWhenOf, resolveFlow, SALES_STAGE_IDS, type Cond, type Flow, type StepParamsPatch } from "@/lib/sales-core";

const v = (value: string): DealFieldValue => ({ value, provenance: "buyer", updatedAt: "2026-12-01T00:00:00Z" });

const base: FlowFacts = {
  quote: "none", orderForm: "none", signed: false, paid: false,
  agentMessages: 1, questionsAsked: 0, budget: 3, missing: 1, fields: {},
};
const F = (over: Partial<FlowFacts> = {}): FlowFacts => ({ ...base, ...over });
const step = (over: Partial<FlowFacts> = {}) => currentStep(DEFAULT_FLOW, F(over)).id;

describe("factsOf", () => {
  it("copies the facts and counts a missing list", () => {
    const fields = { a: v("1") };
    expect(factsOf({ quote: "ready", orderForm: "sent", signed: true, paid: false, agentMessages: 2, questionsAsked: 3, budget: 4, missing: ["X", "Y"], fields }))
      .toEqual({ quote: "ready", orderForm: "sent", signed: true, paid: false, agentMessages: 2, questionsAsked: 3, budget: 4, missing: 2, fields });
    expect(factsOf({ ...base, missing: 0 }).missing).toBe(0);
  });
});

describe("holds: each Cond kind", () => {
  it("agent_spoke", () => {
    expect(holds({ is: "agent_spoke" }, F({ agentMessages: 0 }))).toBe(false);
    expect(holds({ is: "agent_spoke" }, F({ agentMessages: 1 }))).toBe(true);
  });
  it("exchanges", () => {
    expect(holds({ is: "exchanges", atLeast: 2 }, F({ agentMessages: 1 }))).toBe(false);
    expect(holds({ is: "exchanges", atLeast: 2 }, F({ agentMessages: 2 }))).toBe(true);
  });
  it("facts_known: before_quote and a list of keys", () => {
    expect(holds({ is: "facts_known", of: "before_quote" }, F({ missing: 1 }))).toBe(false);
    expect(holds({ is: "facts_known", of: "before_quote" }, F({ missing: 0 }))).toBe(true);
    const fields = { a: v("x"), b: v("  ") };
    expect(holds({ is: "facts_known", of: ["a"] }, F({ fields }))).toBe(true);
    expect(holds({ is: "facts_known", of: ["a", "b"] }, F({ fields }))).toBe(false);
    expect(holds({ is: "facts_known", of: ["c"] }, F({ fields: null }))).toBe(false);
    expect(holds({ is: "facts_known", of: [] }, F())).toBe(true);
  });
  it("questions_asked: a number, the budget", () => {
    expect(holds({ is: "questions_asked", atLeast: 1 }, F({ questionsAsked: 0 }))).toBe(false);
    expect(holds({ is: "questions_asked", atLeast: 1 }, F({ questionsAsked: 1 }))).toBe(true);
    expect(holds({ is: "questions_asked", atLeast: "budget" }, F({ questionsAsked: 3, budget: 4 }))).toBe(false);
    expect(holds({ is: "questions_asked", atLeast: "budget" }, F({ questionsAsked: 4, budget: 4 }))).toBe(true);
  });
  it("confirmed: the key is \"yes\" (trimmed, any case)", () => {
    const c: Cond = { is: "confirmed", key: "_recommendation_confirmed" };
    expect(holds(c, F())).toBe(false);
    expect(holds(c, F({ fields: { _recommendation_confirmed: v(" YES ") } }))).toBe(true);
    expect(holds(c, F({ fields: { _recommendation_confirmed: v("no") } }))).toBe(false);
    expect(holds(c, F({ fields: { _other: v("yes") } }))).toBe(false);
  });
  it("price_asked", () => {
    expect(holds({ is: "price_asked" }, F())).toBe(false);
    expect(holds({ is: "price_asked" }, F({ fields: { _price_asked: v("yes") } }))).toBe(true);
  });
  it("quote, order_form, order", () => {
    expect(holds({ is: "quote", in: ["ready"] }, F({ quote: "ready" }))).toBe(true);
    expect(holds({ is: "quote", in: ["ready"] }, F({ quote: "awaiting_approval" }))).toBe(false);
    expect(holds({ is: "quote", in: ["none", "awaiting_approval"] }, F({ quote: "none" }))).toBe(true);
    expect(holds({ is: "order_form", in: ["sent"] }, F({ orderForm: "outdated" }))).toBe(false);
    expect(holds({ is: "order_form", in: ["sent", "outdated"] }, F({ orderForm: "outdated" }))).toBe(true);
    expect(holds({ is: "order", state: "signed" }, F({ signed: true }))).toBe(true);
    expect(holds({ is: "order", state: "signed" }, F({ paid: true }))).toBe(false);
    expect(holds({ is: "order", state: "paid" }, F({ paid: true }))).toBe(true);
  });
  it("meeting, handed_over, judged_done: no fact yet, never hold", () => {
    expect(holds({ is: "meeting", state: "booked" }, F())).toBe(false);
    expect(holds({ is: "handed_over" }, F())).toBe(false);
    expect(holds({ is: "judged_done", maxTurns: 1 }, F())).toBe(false);
  });
  it("all, any, not (empty all holds, empty any never)", () => {
    const t: Cond = { is: "agent_spoke" };
    const f: Cond = { is: "price_asked" };
    expect(holds({ all: [t, t] }, F())).toBe(true);
    expect(holds({ all: [t, f] }, F())).toBe(false);
    expect(holds({ all: [] }, F())).toBe(true);
    expect(holds({ any: [f, t] }, F())).toBe(true);
    expect(holds({ any: [f] }, F())).toBe(false);
    expect(holds({ any: [] }, F())).toBe(false);
    expect(holds({ not: f }, F())).toBe(true);
    expect(holds({ not: t }, F())).toBe(false);
  });
  it("an unknown shape never holds", () => {
    expect(holds({ is: "nope" } as unknown as Cond, F())).toBe(false);
  });
});

describe("currentStep over DEFAULT_FLOW: the nine rules of the cascade (B1)", () => {
  const confirmed = { _recommendation_confirmed: v("yes") };
  const asked = { _price_asked: v("yes") };

  it("1. paid, signed or the form sent for the current quote: after (an outdated form does not count)", () => {
    expect(step({ paid: true })).toBe("after");
    expect(step({ signed: true })).toBe("after");
    expect(step({ orderForm: "sent", quote: "ready" })).toBe("after");
    expect(step({ orderForm: "sent", agentMessages: 0 })).toBe("after");
    expect(step({ orderForm: "outdated", quote: "ready" })).toBe("order_form");
  });
  it("2. a live quote ready: order_form", () => {
    expect(step({ quote: "ready" })).toBe("order_form");
    expect(step({ quote: "ready", agentMessages: 0 })).toBe("order_form");
  });
  it("3. a held quote, or the recommendation confirmed: quote_close (even with no agent message)", () => {
    expect(step({ quote: "awaiting_approval" })).toBe("quote_close");
    expect(step({ fields: confirmed })).toBe("quote_close");
    expect(step({ fields: confirmed, agentMessages: 0 })).toBe("quote_close");
  });
  it("4. price asked and nothing missing: quote_close (skips Recommend)", () => {
    expect(step({ fields: asked, missing: 0 })).toBe("quote_close");
    expect(step({ fields: asked, missing: 0, agentMessages: 0 })).toBe("quote_close");
  });
  it("5. the agent has written nothing yet: open", () => {
    expect(step({ agentMessages: 0 })).toBe("open");
    expect(step({ agentMessages: 0, questionsAsked: 6, missing: 0 })).toBe("open");
    expect(step({ agentMessages: 0, fields: asked, missing: 1 })).toBe("open");
  });
  it("6. the safety ceiling: recommend, even after a price question", () => {
    expect(step({ questionsAsked: 6 })).toBe("recommend");
    expect(step({ questionsAsked: 7, fields: asked, missing: 2 })).toBe("recommend");
  });
  it("7. price asked, something missing: understand (the budget rule is off)", () => {
    expect(step({ fields: asked, missing: 1, questionsAsked: 5, budget: 2 })).toBe("understand");
  });
  it("8. know enough (one question or two exchanges), or the budget is spent: recommend", () => {
    expect(step({ missing: 0, questionsAsked: 1 })).toBe("recommend");
    expect(step({ missing: 0, agentMessages: 2 })).toBe("recommend");
    expect(step({ missing: 2, questionsAsked: 3, budget: 3 })).toBe("recommend");
  });
  it("9. else: understand", () => {
    expect(step({ missing: 0, questionsAsked: 0, agentMessages: 1 })).toBe("understand");
    expect(step({ missing: 1, questionsAsked: 2, budget: 3, agentMessages: 3 })).toBe("understand");
  });
});

describe("currentStep: steps that are off", () => {
  it("an off step is removed and its neighbour's done-when takes over", () => {
    const flow: Flow = { ...DEFAULT_FLOW, steps: DEFAULT_FLOW.steps.map((s) => (s.id === "recommend" ? { ...s, on: false } : s)) };
    // Understand done: recommend is off, so quote_close is entered on understand's done-when.
    expect(currentStep(flow, F({ missing: 0, questionsAsked: 1 })).id).toBe("quote_close");
    expect(currentStep(flow, F({ agentMessages: 0 })).id).toBe("open");
  });
});

describe("currentStep: a flow built from other params (later: a company's toggles and numbers)", () => {
  const withParams = (id: string, params: StepParamsPatch): Flow => ({
    ...DEFAULT_FLOW,
    steps: DEFAULT_FLOW.steps.map((s) => (s.id === id ? { ...s, params, doneWhen: doneWhenOf(s.kind, params), enterWhen: enterWhenOf(s.kind, params) } : s)),
  });
  const asked = { _price_asked: v("yes") };

  it("understand.ceiling", () => {
    const flow = withParams("understand", { ceiling: 4 });
    expect(currentStep(flow, F({ questionsAsked: 4, fields: asked, missing: 2 })).id).toBe("recommend");
    expect(currentStep(DEFAULT_FLOW, F({ questionsAsked: 4, fields: asked, missing: 2 })).id).toBe("understand");
  });
  it("understand.afterQuestions: a number instead of the budget", () => {
    const flow = withParams("understand", { afterQuestions: 2 });
    expect(currentStep(flow, F({ questionsAsked: 2, budget: 5, missing: 1 })).id).toBe("recommend");
    expect(currentStep(flow, F({ questionsAsked: 1, budget: 1, missing: 1 })).id).toBe("understand");
  });
  it("understand.factsKnown off: nothing missing no longer ends the step early", () => {
    const flow = withParams("understand", { factsKnown: false });
    expect(currentStep(flow, F({ missing: 0, questionsAsked: 1, agentMessages: 3 })).id).toBe("understand");
    expect(currentStep(flow, F({ missing: 0, questionsAsked: 3 })).id).toBe("recommend");
  });
  it("understand: questions and exchanges when nothing is missing", () => {
    const flow = withParams("understand", { questionsWhenNothingMissing: 2, exchangesWhenNothingMissing: 3 });
    expect(currentStep(flow, F({ missing: 0, questionsAsked: 1, agentMessages: 2 })).id).toBe("understand");
    expect(currentStep(flow, F({ missing: 0, questionsAsked: 2 })).id).toBe("recommend");
    expect(currentStep(flow, F({ missing: 0, agentMessages: 3 })).id).toBe("recommend");
  });
  it("quote_close.enterOnPriceAsked off: a price question no longer skips Recommend; a held quote still enters", () => {
    const flow = withParams("quote_close", { enterOnPriceAsked: false });
    expect(currentStep(flow, F({ fields: asked, missing: 0 })).id).toBe("understand");
    expect(currentStep(flow, F({ quote: "awaiting_approval" })).id).toBe("quote_close");
  });
});

// ---- Push 2b: a stored flow read through resolveFlow; the price gate ----

/** A stored flow: the standard six with changes by id, resolved as a conversation would (resolveFlow). */
const resolved = (over: Record<string, Record<string, unknown>> = {}): Flow =>
  resolveFlow({ v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...over[id] })) });
const askedF = { _price_asked: v("yes") };
const confirmedF = { _recommendation_confirmed: v("yes") };

describe("currentStep over a stored flow: each on/off combination", () => {
  const NO_REC = resolved({ recommend: { on: false } });
  const NO_UND = resolved({ understand: { on: false } });
  const BOTH = resolved({ understand: { on: false }, recommend: { on: false } });
  const at = (flow: Flow, over: Partial<FlowFacts> = {}) => currentStep(flow, F(over)).id;

  it("Recommend off: Understand's done-when leads to the quote; the artifacts as before", () => {
    expect(at(NO_REC, { agentMessages: 0 })).toBe("open");
    expect(at(NO_REC, { missing: 1, questionsAsked: 1 })).toBe("understand");
    expect(at(NO_REC, { missing: 0, questionsAsked: 1 })).toBe("quote_close");
    expect(at(NO_REC, { missing: 1, questionsAsked: 3, budget: 3 })).toBe("quote_close");
    expect(at(NO_REC, { questionsAsked: 6, fields: askedF, missing: 2 })).toBe("quote_close");
    // A confirmation means nothing without a Recommend step.
    expect(at(NO_REC, { fields: confirmedF, missing: 1 })).toBe("understand");
    expect(at(NO_REC, { quote: "ready" })).toBe("order_form");
    expect(at(NO_REC, { quote: "ready", orderForm: "sent" })).toBe("after");
  });

  it("Understand off: Open's done-when leads to Recommend", () => {
    expect(at(NO_UND, { agentMessages: 0 })).toBe("open");
    expect(at(NO_UND, { agentMessages: 1, missing: 2 })).toBe("recommend");
    expect(at(NO_UND, { fields: confirmedF })).toBe("quote_close");
    expect(at(NO_UND, { fields: askedF, missing: 0 })).toBe("quote_close");
    // A price question with something missing: no Understand to hold it, Recommend.
    expect(at(NO_UND, { fields: askedF, missing: 1 })).toBe("recommend");
  });

  it("both off: Open, then the quote", () => {
    expect(at(BOTH, { agentMessages: 0 })).toBe("open");
    expect(at(BOTH, { agentMessages: 1, missing: 2 })).toBe("quote_close");
    expect(at(BOTH, { quote: "ready" })).toBe("order_form");
  });

  it("the price question: with Quote's entry (the default), straight to the quote with nothing missing; held while something is", () => {
    for (const flow of [DEFAULT_FLOW, NO_REC]) {
      expect(at(flow, { fields: askedF, missing: 0 })).toBe("quote_close");
      expect(at(flow, { fields: askedF, missing: 1, questionsAsked: 5, budget: 2 })).toBe("understand");
    }
  });

  it("enterOnPriceAsked off: a price question with nothing missing is not stuck in Understand", () => {
    const flow = resolved({ quote_close: { params: { enterOnPriceAsked: false } } });
    // Nothing missing: Understand ends as without the question (one question or two exchanges), on to Recommend.
    expect(at(flow, { fields: askedF, missing: 0, questionsAsked: 1 })).toBe("recommend");
    expect(at(flow, { fields: askedF, missing: 0, agentMessages: 2 })).toBe("recommend");
    expect(at(flow, { fields: askedF, missing: 0, questionsAsked: 0, agentMessages: 1 })).toBe("understand");
    // Something missing: still held (the price-step wording) until nothing is, or the ceiling.
    expect(at(flow, { fields: askedF, missing: 1, questionsAsked: 5, budget: 2 })).toBe("understand");
    expect(at(flow, { fields: askedF, missing: 1, questionsAsked: 6 })).toBe("recommend");
    // The hand-built flow of phase 1 (the old hold kept) was stuck there until the ceiling.
    const stuck = { ...DEFAULT_FLOW, steps: DEFAULT_FLOW.steps.map((s) => (s.id === "quote_close" ? { ...s, enterWhen: enterWhenOf("quote_close", { enterOnPriceAsked: false }) } : s)) };
    expect(currentStep(stuck, F({ fields: askedF, missing: 0, questionsAsked: 5 })).id).toBe("understand");
    // With Recommend off too: on to the quote.
    const noRec = resolved({ recommend: { on: false }, quote_close: { params: { enterOnPriceAsked: false } } });
    expect(at(noRec, { fields: askedF, missing: 0, questionsAsked: 1 })).toBe("quote_close");
  });

  it("understand.questionsWhenNothingMissing: ask at least N even when nothing is missing", () => {
    const flow = resolved({ understand: { params: { questionsWhenNothingMissing: 2 } } });
    expect(at(flow, { missing: 0, questionsAsked: 1, agentMessages: 1 })).toBe("understand");
    expect(at(DEFAULT_FLOW, { missing: 0, questionsAsked: 1, agentMessages: 1 })).toBe("recommend");
    expect(at(flow, { missing: 0, questionsAsked: 2, agentMessages: 1 })).toBe("recommend");
    // The exchanges follow N (N + 1: the opener plus N replies): two no longer end it, three do.
    expect(at(flow, { missing: 0, questionsAsked: 1, agentMessages: 2 })).toBe("understand");
    expect(at(flow, { missing: 0, questionsAsked: 1, agentMessages: 3 })).toBe("recommend");
  });

  it("understand.questionsWhenNothingMissing = 4: N decides, the tied exchanges never end it first", () => {
    const flow = resolved({ understand: { params: { questionsWhenNothingMissing: 4 } } });
    // The opener plus one question per reply: after 3 replies (3 questions, 4 messages) still Understand.
    expect(at(flow, { missing: 0, questionsAsked: 3, agentMessages: 4 })).toBe("understand");
    // After the 4th reply (4 questions, 5 messages): done.
    expect(at(flow, { missing: 0, questionsAsked: 4, agentMessages: 5 })).toBe("recommend");
    // 4 questions in fewer replies: done on the questions alone.
    expect(at(flow, { missing: 0, questionsAsked: 4, agentMessages: 3 })).toBe("recommend");
    // Each count from 0 to 3 questions, with as many messages as one question per reply allows: never done.
    for (let q = 0; q <= 3; q++) expect(at(flow, { missing: 0, questionsAsked: q, agentMessages: q + 1 })).toBe("understand");
    // The exchanges rule is still the fallback when the agent asks nothing: N replies (N + 1 messages) end it.
    expect(at(flow, { missing: 0, questionsAsked: 0, agentMessages: 5 })).toBe("recommend");
    // Before the tie (exchanges stuck at 2), the second message ended it after one question: N did not decide.
    const untied: Flow = { ...flow, steps: flow.steps.map((s) => (s.id === "understand" ? { ...s, doneWhen: doneWhenOf("understand", { questionsWhenNothingMissing: 4, exchangesWhenNothingMissing: 2 }) } : s)) };
    expect(at(untied, { missing: 0, questionsAsked: 1, agentMessages: 2 })).toBe("recommend");
    expect(at(flow, { missing: 0, questionsAsked: 1, agentMessages: 2 })).toBe("understand");
  });
});

describe("the price gate (pricesOpenFor, priceGateStep)", () => {
  it("the gate step: the step before Quote that is on", () => {
    expect(priceGateStep(DEFAULT_FLOW)?.id).toBe("recommend");
    expect(priceGateStep(resolved({ recommend: { on: false } }))?.id).toBe("understand");
    expect(priceGateStep(resolved({ understand: { on: false } }))?.id).toBe("recommend");
    expect(priceGateStep(resolved({ understand: { on: false }, recommend: { on: false } }))?.id).toBe("open");
    expect(priceGateStep({ ...DEFAULT_FLOW, steps: DEFAULT_FLOW.steps.filter((s) => s.kind === "open") })).toBeNull();
  });

  it("Recommend as the gate: today's pricesAllowed, over a grid", () => {
    for (const fields of [{}, askedF, confirmedF, { ...askedF, ...confirmedF }, { _recommendation_confirmed: v(" Yes ") }]) {
      for (const quoted of [false, true]) for (const missing of [0, 1]) for (const questionsAsked of [0, 3, 6]) {
        const f = F({ fields, missing, questionsAsked });
        expect(pricesOpenFor(DEFAULT_FLOW, f, quoted)).toBe(pricesAllowed(fields, quoted));
        expect(pricesOpenFor(resolved({ understand: { on: false } }), f, quoted)).toBe(pricesAllowed(fields, quoted));
      }
    }
  });

  it("Recommend off: open once Understand is done, on a price question, or with a quote", () => {
    const flow = resolved({ recommend: { on: false } });
    expect(pricesOpenFor(flow, F({ missing: 1, questionsAsked: 1 }), false)).toBe(false);
    // A confirmation does not open them: there is no Recommend step.
    expect(pricesOpenFor(flow, F({ missing: 1, fields: confirmedF }), false)).toBe(false);
    expect(pricesOpenFor(flow, F({ missing: 0, questionsAsked: 1 }), false)).toBe(true);
    expect(pricesOpenFor(flow, F({ missing: 1, questionsAsked: 3, budget: 3 }), false)).toBe(true);
    expect(pricesOpenFor(flow, F({ missing: 1, fields: askedF }), false)).toBe(true);
    expect(pricesOpenFor(flow, F({ missing: 1 }), true)).toBe(true);
  });

  it("both off: open once the agent spoke (the step before the quote is Open)", () => {
    const flow = resolved({ understand: { on: false }, recommend: { on: false } });
    expect(pricesOpenFor(flow, F({ agentMessages: 0 }), false)).toBe(false);
    expect(pricesOpenFor(flow, F({ agentMessages: 1 }), false)).toBe(true);
  });
});
