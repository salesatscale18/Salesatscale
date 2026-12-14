/**
 * Can calls run THIS conversation flow (lib/voice/flow-support.ts callRunsFlow) and voiceRunsFlows given a flow
 * (lib/voice/settings.ts). Pure; no model, no database.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_FLOW, FLOW_OUTCOMES, resolveFlow, STEP_KINDS, validateFlow } from "@/lib/sales-core/flow";
import { SALES_STAGE_IDS } from "@/lib/sales-core/stages";
import { CALL_WORDED_KINDS } from "@/lib/voice/call-steps";
import {
  CALL_FLOW_KINDS, CALL_FLOW_OUTCOME, CALL_FLOW_PARAMS, CALL_OPTIONAL_KINDS, callRunsFlow, type CallFlowProblem,
} from "@/lib/voice/flow-support";
import { voiceRunsFlows } from "@/lib/voice/settings";
import { BEFORE_QUOTE_KINDS } from "@/lib/voice-guarded/quote-flow";

type Step = Record<string, unknown>;
/** A stored flow of the six steps in the standard order, with `over` per step id. */
const stored = (over: Record<string, Step> = {}, extra: Record<string, unknown> = {}) => ({
  v: 1, ...extra, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...over[id] })),
});
const codes = (flow: unknown) => {
  const r = callRunsFlow(flow);
  return r.ok ? [] : r.reasons.map((p) => p.code);
};
const problems = (flow: unknown): CallFlowProblem[] => {
  const r = callRunsFlow(flow);
  return r.ok ? [] : r.reasons;
};
/** One short plain sentence, no jargon. */
const plain = (m: string) => {
  expect(m).toMatch(/^[A-Z][^\n]*\.$/);
  expect(m.split(/\. /).length).toBe(1);
  expect(m).not.toMatch(/[{}_]|undefined|null|\bkind\b|\bparam/);
};

describe("what calls support (derived from the code)", () => {
  it("the kinds: the six built-in steps; every call-worded kind and every before-quote kind among them", () => {
    expect(CALL_FLOW_KINDS).toEqual(SALES_STAGE_IDS);
    for (const k of CALL_WORDED_KINDS) expect(CALL_FLOW_KINDS).toContain(k);
    // BEFORE_QUOTE_KINDS (lib/voice-guarded/quote-flow.ts) are the steps up to Quote and close in the standard order.
    const quoteAt = CALL_FLOW_KINDS.indexOf("quote_close");
    for (const k of BEFORE_QUOTE_KINDS) expect(CALL_FLOW_KINDS.indexOf(k as never)).toBeLessThanOrEqual(quoteAt);
    expect(CALL_OPTIONAL_KINDS).toEqual(["understand", "recommend"]);
    expect(CALL_FLOW_PARAMS).toEqual({ understand: ["afterQuestions", "questionsWhenNothingMissing"], quote_close: ["enterOnPriceAsked"] });
    expect(CALL_FLOW_OUTCOME).toBe("paid_on_call");
  });
});

describe("callRunsFlow: ok", () => {
  it("no flow, and the default flow", () => {
    expect(callRunsFlow(undefined)).toEqual({ ok: true });
    expect(callRunsFlow(null)).toEqual({ ok: true });
    expect(callRunsFlow(DEFAULT_FLOW)).toEqual({ ok: true });
    expect(callRunsFlow(stored())).toEqual({ ok: true });
    expect(callRunsFlow(stored({}, { outcome: "paid_on_call" }))).toEqual({ ok: true });
  });

  // Every toggle and param value the call path honours today (lib/voice/flow-support.ts, points 4 and 7).
  const SUPPORTED: [string, ReturnType<typeof stored>][] = [
    ["Understand off", stored({ understand: { on: false } })],
    ["Recommend off", stored({ recommend: { on: false } })],
    ["Understand and Recommend off", stored({ understand: { on: false }, recommend: { on: false } })],
    ["explicit on: true", stored({ open: { on: true }, after: { on: true } })],
    ["Understand: 2 questions (question budget)", stored({ understand: { params: { afterQuestions: 2 } } })],
    ["Understand: 6 questions (question budget)", stored({ understand: { params: { afterQuestions: 6 } } })],
    ["Understand: ask at least 1 even when nothing is missing", stored({ understand: { params: { questionsWhenNothingMissing: 1 } } })],
    ["Understand: ask at least 3 even when nothing is missing", stored({ understand: { params: { questionsWhenNothingMissing: 3 } } })],
    ["Understand: ask at least 6 even when nothing is missing", stored({ understand: { params: { questionsWhenNothingMissing: 6 } } })],
    ["Understand: params at their defaults", stored({ understand: { params: { factsKnown: true, ceiling: 6, exchangesWhenNothingMissing: 2 } } })],
    ["Understand: exchanges tied to the questions", stored({ understand: { params: { questionsWhenNothingMissing: 3, exchangesWhenNothingMissing: 4 } } })],
    ["Recommend: needs the buyer's yes (default)", stored({ recommend: { params: { buyerConfirmed: true } } })],
    ["Quote: no entry on a price question", stored({ quote_close: { params: { enterOnPriceAsked: false } } })],
    ["Quote: entry on a price question (default)", stored({ quote_close: { params: { enterOnPriceAsked: true } } })],
    ["Recommend off and Quote without price entry", stored({ recommend: { on: false }, quote_close: { params: { enterOnPriceAsked: false } } })],
  ];
  it.each(SUPPORTED)("%s", (_, flow) => {
    expect(validateFlow(flow).ok).toBe(true); // chat accepts it too
    expect(callRunsFlow(flow)).toEqual({ ok: true });
  });
});

describe("callRunsFlow: refused", () => {
  it("each step kind not built for calls, by name", () => {
    const later = STEP_KINDS.filter((k) => !(SALES_STAGE_IDS as readonly string[]).includes(k) && k !== "custom");
    expect(later.length).toBeGreaterThan(0);
    for (const kind of later) {
      const flow = { v: 1, steps: [...stored().steps.slice(0, 3), { id: kind, kind }, ...stored().steps.slice(3)] };
      const p = problems(flow);
      expect(p.map((x) => x.code), kind).toEqual(["kind_not_on_calls"]);
      expect(p[0]).toMatchObject({ stepId: kind, kind });
      plain(p[0].message);
    }
    expect(problems({ v: 1, steps: [...stored().steps, { id: "book_meeting", kind: "book_meeting" }] })[0].message).toBe('Calls cannot run the step "Book a meeting" yet.');
    // An unknown kind.
    expect(codes({ v: 1, steps: [...stored().steps, { id: "x1", kind: "dance" }] })).toEqual(["kind_not_on_calls"]);
  });

  it("a step kind replacing a built-in one: its kind, and the step calls need", () => {
    const flow = { v: 1, steps: stored().steps.map((s) => (s.id === "quote_close" ? { id: "book_meeting", kind: "book_meeting" } : s)) };
    expect(codes(flow)).toEqual(["kind_not_on_calls", "step_needed_on_calls"]);
    expect(problems(flow)[1].message).toBe('Calls need the step "Quote and close".');
  });

  it("a custom step, and a built-in kind under its own id", () => {
    const custom = { v: 1, steps: [...stored().steps.slice(0, 2), { id: "c_ab12cd34", kind: "custom", title: "Site visit" }, ...stored().steps.slice(2)] };
    expect(problems(custom)).toEqual([{ code: "custom_step", stepId: "c_ab12cd34", kind: "custom", message: 'Calls cannot run your own step "Site visit" yet.', key: "voice.flow.custom_step", params: { step: "Site visit" } }]);
    const copy = { v: 1, steps: [...stored().steps, { id: "c_zz", kind: "understand" }] };
    expect(codes(copy)).toEqual(["custom_step"]);
    plain(problems(copy)[0].message);
  });

  it("a different ending, each one", () => {
    for (const outcome of FLOW_OUTCOMES.filter((o) => o !== "paid_on_call")) {
      const p = problems(stored({}, { outcome }));
      expect(p.map((x) => x.code), outcome).toEqual(["ending_not_on_calls"]);
      plain(p[0].message);
    }
    expect(problems(stored({}, { outcome: "meeting_booked" }))[0].message).toBe("Calls cannot end a conversation by booking a meeting yet.");
    expect(problems(stored({}, { outcome: "dance" }))[0].message).toBe("Calls cannot end a conversation this way yet.");
  });

  it("a step calls need, off", () => {
    for (const id of ["open", "quote_close", "order_form", "after"]) {
      const p = problems(stored({ [id]: { on: false } }));
      expect(p.map((x) => x.code), id).toEqual(["step_needed_on_calls"]);
      plain(p[0].message);
    }
    expect(problems(stored({ order_form: { on: false } }))[0].message).toBe('Calls need the step "Order form" to stay on.');
  });

  it("texts or other fields written on a step", () => {
    const p = problems(stored({ understand: { title: "Discovery", guidance: "Be brief." } }));
    expect(p.map((x) => [x.code, x.field])).toEqual([["step_field_not_on_calls", "title"], ["step_field_not_on_calls", "guidance"]]);
    expect(p[0].message).toBe('Calls cannot use the name written on the step "Understand" yet.');
    expect(problems(stored({ open: { colour: "red" } }))[0].message).toBe('Calls cannot use a setting of the step "Open" yet.');
  });

  it("a param calls do not use, or one away from its default", () => {
    for (const [id, params] of [
      ["understand", { factsKnown: false }], ["understand", { ceiling: 4 }], ["understand", { exchangesWhenNothingMissing: 5 }],
      ["recommend", { buyerConfirmed: false }], ["open", { anything: 1 }], ["quote_close", { unknown: true }],
    ] as const) {
      const p = problems(stored({ [id]: { params } }));
      expect(p.map((x) => x.code), `${id} ${JSON.stringify(params)}`).toEqual(["step_param_not_on_calls"]);
      expect(p[0].field).toBe(Object.keys(params)[0]);
      plain(p[0].message);
    }
  });

  it("order: the steps that are on out of the standard order", () => {
    const swapped = { v: 1, steps: ["open", "recommend", "understand", "quote_close", "order_form", "after"].map((id) => ({ id, kind: id })) };
    expect(problems(swapped)).toEqual([{
      code: "order_not_on_calls", stepId: "understand", kind: "understand", message: 'Calls cannot run "Understand" after "Recommend" yet.',
      key: "voice.flow.order_not_on_calls", params: { step: { key: "flow.step.understand.name" }, before: { key: "flow.step.recommend.name" } },
    }]);
    const quoteFirst = { v: 1, steps: ["open", "quote_close", "understand", "recommend", "order_form", "after"].map((id) => ({ id, kind: id })) };
    expect(codes(quoteFirst)).toEqual(["order_not_on_calls"]);
    // Recommend after the quote: on (refused for its order) …
    const recommendLate = { v: 1, steps: ["open", "understand", "quote_close", "order_form", "recommend", "after"].map((id) => ({ id, kind: id })) };
    expect(codes(recommendLate)).toEqual(["order_not_on_calls"]);
  });

  it("order: a step that is OFF may sit anywhere on a call (only the flow check refuses it today)", () => {
    // … off: calls drop it (callStepsOf/resolveSteps, currentStep), so its place is not a call problem.
    const offLate = { v: 1, steps: [{ id: "open", kind: "open" }, { id: "understand", kind: "understand" }, { id: "quote_close", kind: "quote_close" }, { id: "order_form", kind: "order_form" }, { id: "after", kind: "after" }, { id: "recommend", kind: "recommend", on: false }] };
    expect(validateFlow(offLate).ok).toBe(false);
    const p = problems(offLate);
    expect(p.map((x) => x.code)).toEqual(["flow_invalid"]);
    expect(p.map((x) => x.code)).not.toContain("order_not_on_calls");
    expect(p[0].detail).toBe("Quote, Order form and After always come last, in this order.");
  });

  it("invalid input refused without throwing", () => {
    for (const junk of ["flow", 7, true, [], {}, { v: 2, steps: [] }, { v: 1 }, { v: 1, steps: "x" }, { v: 1, steps: [null] }, { v: 1, steps: [{ id: "", kind: "open" }] }, stored({ understand: { params: "x" } })]) {
      expect(() => callRunsFlow(junk)).not.toThrow();
      expect(codes(junk), JSON.stringify(junk)).toEqual(["flow_unreadable"]);
    }
    const throwing = { v: 1, get steps(): never { throw new Error("boom"); } };
    expect(codes(throwing)).toEqual(["flow_unreadable"]);
    // Readable, but the flow check refuses it (chat and calls would run the standard flow): its own code.
    for (const bad of [
      { v: 1, steps: [] },
      { v: 1, steps: stored().steps.slice(0, 5) }, // no After: a step calls need
      stored({ understand: { params: { afterQuestions: 9 } } }),
      stored({ understand: { on: "no" } }),
      { v: 1, steps: [...stored().steps, { id: "open", kind: "open" }] },
      stored({}, { extra: 1 }),
    ]) {
      expect(() => callRunsFlow(bad)).not.toThrow();
      expect(validateFlow(bad).ok, JSON.stringify(bad)).toBe(false);
      expect(callRunsFlow(bad).ok, JSON.stringify(bad)).toBe(false);
    }
    expect(codes({ v: 1, steps: [] })).toEqual(["step_needed_on_calls", "step_needed_on_calls", "step_needed_on_calls", "step_needed_on_calls"]);
    expect(codes(stored({ understand: { params: { afterQuestions: 9 } } }))).toEqual(["flow_invalid"]);
    expect(problems(stored({ understand: { params: { afterQuestions: 9 } } }))[0].message).toBe("Calls cannot run this conversation flow because it is not valid.");
  });

  it("every flow calls accept resolves to a flow of the six steps in the standard order", () => {
    const flows = [stored({ understand: { on: false } }), stored({ recommend: { on: false }, quote_close: { params: { enterOnPriceAsked: false } } })];
    for (const f of flows) {
      expect(callRunsFlow(f).ok).toBe(true);
      expect(resolveFlow(f).steps.map((s) => s.kind)).toEqual([...SALES_STAGE_IDS]);
      expect(resolveFlow(f).outcome).toBe("paid_on_call");
    }
  });
});

describe("voiceRunsFlows with a flow", () => {
  it("without a flow: exactly today's results", () => {
    expect(voiceRunsFlows(null)).toEqual({ ok: true });
    expect(voiceRunsFlows({}, { engine: "guarded_silent" })).toEqual({ ok: true });
    expect(voiceRunsFlows({}, { flow: undefined })).toEqual({ ok: true });
    const r = voiceRunsFlows({}, { engine: "classic" });
    expect(r).toEqual({ ok: false, reason: expect.stringContaining("only the standard steps") });
    expect("problems" in r).toBe(false);
  });

  it("a flow calls can run: ok", () => {
    expect(voiceRunsFlows(null, { flow: stored({ recommend: { on: false } }) })).toEqual({ ok: true });
    expect(voiceRunsFlows(null, { flow: DEFAULT_FLOW })).toEqual({ ok: true });
  });

  it("a flow calls cannot run: the first problem's message as the reason, all problems listed", () => {
    const flow = { v: 1, outcome: "meeting_booked", steps: [...stored().steps, { id: "book_meeting", kind: "book_meeting" }] };
    const r = voiceRunsFlows(null, { flow });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("Calls cannot end a conversation by booking a meeting yet.");
      expect(r.problems?.map((p) => p.code)).toEqual(["ending_not_on_calls", "kind_not_on_calls"]);
    }
  });

  it("the engine check comes first: an engine that follows only the standard steps says so, whatever the flow", () => {
    const r = voiceRunsFlows({}, { engine: "classic", flow: stored({ recommend: { on: false } }) });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toContain("only the standard steps");
      expect(r.problems).toBeUndefined();
    }
    const off = voiceRunsFlows({}, { leanBuyerCalls: false, flow: { v: 1, steps: [] } });
    expect(off.ok).toBe(false);
    if (!off.ok) expect(off.reason).toMatch(/older call instructions/);
  });
});
