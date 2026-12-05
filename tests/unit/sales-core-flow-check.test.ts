/**
 * The flow check (lib/sales-core/flow.ts validateFlow, flow engine phase 2, push 2a): one case per rule of the plan's
 * section B that applies to the steps and endings built so far, and the refusal of everything not built yet.
 * Pure; no model, no database.
 */
import { describe, expect, it } from "vitest";
import { FLOW_CHECK_MESSAGES as M, quoteOnlyProblem, SALES_STAGE_IDS, validateFlow, type FlowCheck } from "@/lib/sales-core";

type Step = { id: string; kind: string; on?: boolean; params?: Record<string, unknown>; [k: string]: unknown };
/** The standard flow's six steps, stored in full, with changes by id. */
const steps = (over: Record<string, Partial<Step>> = {}): Step[] => SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...over[id] }));
const flow = (s: Step[] = steps(), extra: Record<string, unknown> = {}) => ({ v: 1, steps: s, ...extra });
const errorsOf = (r: FlowCheck) => (r.ok ? {} : r.errors);
const order = (ids: string[]) => ids.map((id) => ({ id, kind: id }));

describe("validateFlow: accepted flows", () => {
  it("absent is the standard flow", () => {
    expect(validateFlow(undefined)).toEqual({ ok: true, value: undefined, notes: [] });
    expect(validateFlow(null)).toEqual({ ok: true, value: undefined, notes: [] });
  });

  it("the standard flow stored explicitly is stored as nothing (on: true, default params, the default ending)", () => {
    expect(validateFlow(flow())).toEqual({ ok: true, value: undefined, notes: [] });
    const explicit = flow(steps({
      open: { on: true }, understand: { params: { questionsWhenNothingMissing: 1, exchangesWhenNothingMissing: 2, afterQuestions: "budget", factsKnown: true, ceiling: 6 } },
      recommend: { params: { buyerConfirmed: true } }, quote_close: { params: { enterOnPriceAsked: true } },
    }), { outcome: "paid_on_call" });
    expect(validateFlow(explicit)).toEqual({ ok: true, value: undefined, notes: [] });
  });

  it("Understand and Recommend may be off; params that act are kept, only where they differ", () => {
    const r = validateFlow(flow(steps({
      recommend: { on: false }, understand: { params: { questionsWhenNothingMissing: 2, exchangesWhenNothingMissing: 2 } }, quote_close: { params: { enterOnPriceAsked: false } },
    })));
    expect(r).toEqual({
      ok: true,
      notes: [M.noteNoRecommend],
      value: {
        v: 1,
        steps: [
          { id: "open", kind: "open" },
          { id: "understand", kind: "understand", params: { questionsWhenNothingMissing: 2 } },
          { id: "recommend", kind: "recommend", on: false },
          { id: "quote_close", kind: "quote_close", params: { enterOnPriceAsked: false } },
          { id: "order_form", kind: "order_form" },
          { id: "after", kind: "after" },
        ],
      },
    });
  });

  it("Understand's exchanges: 2 or the tied N + 1 count as the default (not stored); another value is refused for now", () => {
    const und = (params: Record<string, unknown>) => {
      const r = validateFlow(flow(steps({ understand: { params } })));
      return r.ok ? r.value?.steps.find((s) => s.id === "understand")?.params : r.errors;
    };
    expect(und({ questionsWhenNothingMissing: 3, exchangesWhenNothingMissing: 4 })).toEqual({ questionsWhenNothingMissing: 3 });
    expect(und({ questionsWhenNothingMissing: 3, exchangesWhenNothingMissing: 2 })).toEqual({ questionsWhenNothingMissing: 3 });
    expect(und({ questionsWhenNothingMissing: 3, exchangesWhenNothingMissing: 5 })).toEqual({ "steps.understand.exchangesWhenNothingMissing": M.settingNotYet });
    expect(und({ questionsWhenNothingMissing: 1, exchangesWhenNothingMissing: 3 })).toEqual({ "steps.understand.exchangesWhenNothingMissing": M.settingNotYet });
  });

  it("push 2b: Understand's number of questions is the question budget, returned for the save and never stored in the flow", () => {
    expect(validateFlow(flow(steps({ understand: { params: { afterQuestions: 4 } } })))).toEqual({ ok: true, value: undefined, notes: [], questionBudget: 4 });
    expect(validateFlow(flow(steps({ recommend: { on: false }, understand: { params: { afterQuestions: 2, questionsWhenNothingMissing: 2 } } })))).toEqual({
      ok: true,
      notes: [M.noteNoRecommend],
      questionBudget: 2,
      value: {
        v: 1,
        steps: [
          { id: "open", kind: "open" },
          { id: "understand", kind: "understand", params: { questionsWhenNothingMissing: 2 } },
          { id: "recommend", kind: "recommend", on: false },
          { id: "quote_close", kind: "quote_close" },
          { id: "order_form", kind: "order_form" },
          { id: "after", kind: "after" },
        ],
      },
    });
    // "budget" (the default) gives no number.
    expect(validateFlow(flow(steps({ understand: { params: { afterQuestions: "budget" } } })))).toEqual({ ok: true, value: undefined, notes: [] });
  });

  it("notes: both off, and Recommend off", () => {
    expect(validateFlow(flow(steps({ understand: { on: false }, recommend: { on: false } }))).notes).toEqual([M.noteNoQuestions]);
    expect(validateFlow(flow(steps({ recommend: { on: false } }))).notes).toEqual([M.noteNoRecommend]);
    expect(validateFlow(flow(steps({ understand: { on: false } }))).notes).toEqual([]);
  });
});

describe("validateFlow: one case per rule (section B)", () => {
  it("rule 1: the value is { v: 1, steps: [...] }, each step { id, kind }", () => {
    for (const bad of [3, "x", [], {}, { v: 2, steps: steps() }, { v: 1 }, { v: 1, steps: "x" }, { v: 1, steps: steps(), extra: 1 }, flow([...steps(), null as never]), flow([{ kind: "open" } as never])]) {
      expect(errorsOf(validateFlow(bad))).toMatchObject({ _: M.unreadable });
    }
    expect(errorsOf(validateFlow(flow(steps({ open: { on: "yes" as never } }))))).toEqual({ "steps.open": M.unreadable });
    expect(errorsOf(validateFlow(flow(steps({ open: { when: "always" } }))))).toEqual({ "steps.open": M.unreadable });
    // A step missing from the full list.
    expect(errorsOf(validateFlow(flow(steps().filter((s) => s.id !== "recommend"))))).toEqual({ _: M.unreadable });
    expect(errorsOf(validateFlow(flow(steps(), { outcome: "won" })))).toEqual({ outcome: M.unreadable });
  });

  it("rule 2: known kinds only; a built-in step's id is its kind; no step twice", () => {
    expect(errorsOf(validateFlow(flow([...steps(), { id: "dance", kind: "dance" }])))).toEqual({ "steps.dance": M.unknownStep });
    expect(errorsOf(validateFlow(flow(steps({ recommend: { id: "suggest" } }))))).toMatchObject({ "steps.suggest": M.unknownStep });
    expect(errorsOf(validateFlow(flow([...steps(), { id: "recommend", kind: "recommend" }])))).toEqual({ "steps.recommend": M.stepTwice });
  });

  it("rule 3 (and push 3, 6, phase 3): kinds not built yet are refused", () => {
    for (const kind of ["explore_needs", "size_solution", "qualify", "present", "book_meeting", "next_step", "custom"]) {
      const id = kind === "custom" ? "c_ab12cd34" : kind;
      expect(errorsOf(validateFlow(flow([...steps().slice(0, 3), { id, kind }, ...steps().slice(3)])))).toEqual({ [`steps.${id}`]: M.stepNotYet });
    }
  });

  it("rule 4: Open is there, on, and first", () => {
    expect(errorsOf(validateFlow(flow(steps({ open: { on: false } }))))).toEqual({ "steps.open": M.openFirst });
    expect(errorsOf(validateFlow(flow(order(["understand", "open", "recommend", "quote_close", "order_form", "after"]))))).toEqual({ "steps.open": M.openFirst });
  });

  it("rule 5: Quote, Order form and After come last, in this order; the other steps keep their order (reordering comes later)", () => {
    expect(errorsOf(validateFlow(flow(order(["open", "understand", "quote_close", "recommend", "order_form", "after"]))))).toEqual({ "steps.quote_close": M.closingLast });
    expect(errorsOf(validateFlow(flow(order(["open", "understand", "recommend", "order_form", "quote_close", "after"]))))).toEqual({ "steps.quote_close": M.closingLast });
    expect(errorsOf(validateFlow(flow(order(["open", "recommend", "understand", "quote_close", "order_form", "after"]))))).toEqual({ "steps.recommend": M.orderNotYet });
  });

  it("rule 6: Order form needs Quote; After needs Order form", () => {
    expect(errorsOf(validateFlow(flow(steps({ quote_close: { on: false } }))))).toEqual({ "steps.order_form": M.orderFormNeedsQuote, outcome: M.paidOnCallNeeds });
    expect(errorsOf(validateFlow(flow(steps({ order_form: { on: false } }))))).toEqual({ "steps.after": M.afterNeedsOrderForm, outcome: M.paidOnCallNeeds });
  });

  it("rule 7: paid on the call needs Quote, Order form and After", () => {
    expect(errorsOf(validateFlow(flow(steps({ after: { on: false } }))))).toEqual({ outcome: M.paidOnCallNeeds });
    expect(errorsOf(validateFlow(flow(steps({ quote_close: { on: false }, order_form: { on: false }, after: { on: false } }))))).toEqual({ outcome: M.paidOnCallNeeds });
  });

  it("rules 8 to 10: every ending but paid on the call is refused for now", () => {
    for (const outcome of ["quote_given", "meeting_booked", "handed_over", "next_meeting_other_person"]) {
      expect(errorsOf(validateFlow(flow(steps(), { outcome })))).toEqual({ outcome: M.outcomeNotYet });
    }
  });

  it("rule 11: params are toggles and whole numbers in range; none on a step without params; the ones that need wording are refused", () => {
    const e = (id: string, params: Record<string, unknown>) => errorsOf(validateFlow(flow(steps({ [id]: { params } }))));
    expect(e("understand", { questionsWhenNothingMissing: 7 })).toEqual({ "steps.understand.questionsWhenNothingMissing": M.wholeNumber(1, 6) });
    expect(e("understand", { exchangesWhenNothingMissing: 1.5 })).toEqual({ "steps.understand.exchangesWhenNothingMissing": "Enter a whole number from 1 to 6." });
    expect(e("open", { anything: true })).toEqual({ "steps.open.anything": M.settingNotYet });
    // Push 2b: the params refused for now (only their defaults may be stored).
    expect(e("understand", { factsKnown: false })).toEqual({ "steps.understand.factsKnown": M.settingNotYet });
    expect(e("understand", { ceiling: 5 })).toEqual({ "steps.understand.ceiling": M.settingNotYet });
    expect(e("understand", { exchangesWhenNothingMissing: 3 })).toEqual({ "steps.understand.exchangesWhenNothingMissing": M.settingNotYet });
    // The number of questions is the question budget: 2 to 6.
    expect(e("understand", { afterQuestions: 1 })).toEqual({ "steps.understand.afterQuestions": M.wholeNumber(2, 6) });
    expect(e("understand", { afterQuestions: 7 })).toEqual({ "steps.understand.afterQuestions": M.wholeNumber(2, 6) });
    expect(e("understand", { afterQuestions: 2.5 })).toEqual({ "steps.understand.afterQuestions": M.wholeNumber(2, 6) });
    expect(e("recommend", { buyerConfirmed: false })).toEqual({ "steps.recommend.buyerConfirmed": M.settingNotYet });
    expect(e("quote_close", { enterOnPriceAsked: "no" })).toEqual({ "steps.quote_close.enterOnPriceAsked": M.unreadable });
    expect(e("quote_close", "x" as never)).toEqual({ "steps.quote_close": M.unreadable });
    // Texts on a built-in step live in `stages`, not in the flow.
    expect(errorsOf(validateFlow(flow(steps({ recommend: { title: "Suggest" } }))))).toEqual({ "steps.recommend.title": M.settingNotYet });
  });

  it("rule 12: 'only with a quote' needs a Quote step", () => {
    const quoteOnly = { unit_prices_when: "with_quote_only" };
    expect(quoteOnlyProblem(undefined, quoteOnly)).toBeNull();
    expect(quoteOnlyProblem(flow(), quoteOnly)).toBeNull();
    expect(quoteOnlyProblem(flow(steps({ quote_close: { on: false } })), undefined)).toBeNull();
    expect(quoteOnlyProblem(flow(steps({ quote_close: { on: false } })), quoteOnly)).toBe(M.quoteOnlyNeedsQuote);
    expect(quoteOnlyProblem(flow(steps().filter((s) => s.id !== "quote_close")), quoteOnly)).toBe(M.quoteOnlyNeedsQuote);
    // In the flow check (a flow without Quote is also refused by rule 7 today).
    expect(errorsOf(validateFlow(flow(steps({ quote_close: { on: false }, order_form: { on: false }, after: { on: false } })), { settings: quoteOnly })))
      .toEqual({ _: M.quoteOnlyNeedsQuote, outcome: M.paidOnCallNeeds });
    expect(validateFlow(flow(steps({ recommend: { on: false } })), { settings: quoteOnly }).ok).toBe(true);
  });

  it("rule 13: no two steps that are on share a name (the names in `stages`)", () => {
    const stages = { recommend: { title: "understand " } };
    expect(errorsOf(validateFlow(flow(steps({ quote_close: { params: { enterOnPriceAsked: false } } })), { stages }))).toEqual({ "steps.recommend": M.sameName });
    // An off step's name does not count.
    expect(validateFlow(flow(steps({ understand: { on: false } })), { stages }).ok).toBe(true);
  });

  it("is total: never throws on junk", () => {
    const cyclic: Record<string, unknown> = { v: 1 };
    cyclic.steps = [cyclic];
    for (const j of [NaN, Symbol("s"), () => 1, cyclic, Object.create(null), new Proxy({}, { get() { throw new Error("boom"); }, ownKeys() { throw new Error("boom"); } })]) {
      expect(validateFlow(j).ok).toBe(false);
    }
  });
});
