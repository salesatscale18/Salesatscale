/**
 * Flow engine phase 2, push 2b, the voice half: the step's text variants (StageResult.step.variant,
 * lib/sales-core/flow.ts StepVariant) on a call. deriveStage (lib/agent/core/stage.ts) writes each variant's call
 * wording itself (W2: Understand with Recommend off; W3: Quote and close with the questions done), so the call's
 * swaps need no sentence of their own for it: they are keyed on the step's KIND (StageResult.step.kind where the engine
 * derived the stage, else the header's number through the call's steps), and every kind-keyed swap of Understand and
 * Quote and close applies to the variant's block as to the usual one. Pinned here, through the same chain the engine
 * runs on a lean call's tool result (lib/voice/engine.ts callStage: Classic's stage table, the guarded profile's
 * stageForCall, leanStage, callStageText), on a flow stored as a company stores it (read by the real resolveFlow).
 * The flow map (W5) from the call's steps. The standard flow: no variant, no map. Pure; no model, no database.
 */
import { describe, expect, it } from "vitest";
import type { DealFieldValue, Playbook } from "@/db/schema";
import { deriveStage, NO_STAGE_FACTS, type StageInput, type StageResult } from "@/lib/agent/core/stage";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { flowMapSentence, SALES_STAGE_IDS } from "@/lib/sales-core";
import { callStepsOf, type CallSteps } from "@/lib/voice/call-steps";
import { callStageResult, callStageText, conflictsWithSayThis, trimmedStage } from "@/lib/voice/call-stage";
import { classicStageText } from "@/lib/voice-classic/instructions";
import { LEAN_V2_SWAPS, leanCallInstructions, leanStage } from "@/lib/voice-guarded/lean";
import { QUOTE_STRAIGHT_LINE, quoteFlowStage, RECOMMEND_LINE } from "@/lib/voice-guarded/quote-flow";
import { guardedCallStage, QUOTE_NEEDS_LINE } from "@/lib/voice-guarded/stage-hints";

const val = (value: string): DealFieldValue => ({ value, provenance: "buyer", updatedAt: "2026-12-01T00:00:00Z" });
const stored = (over: Record<string, Record<string, unknown>> = {}) => ({ v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...over[id] })) });
const base = defaultPlaybook("Acme", 700);
const withFlow = (flow: unknown, extra: Record<string, unknown> = {}) => ({ ...base, flow, ...extra }) as unknown as Playbook;
const NO_RECOMMEND = withFlow(stored({ recommend: { on: false } }));
const BOTH_OFF = withFlow(stored({ understand: { on: false }, recommend: { on: false } }));
/** Nothing missing for the quote (business type and sites known), one question asked. */
const KNOWN = { business_type: val("Restaurant"), sites: val("2"), _asked_sites: val("1") };
/** The questions used up with something still missing. */
const SPENT = { business_type: val("Restaurant"), _asked_sites: val("1"), _asked_business_type: val("2") };
const stage = (playbook: Playbook, over: Partial<StageInput> = {}): StageResult =>
  deriveStage({ ...NO_STAGE_FACTS, playbook, fields: {}, objections: null, agentMessages: 1, ...over });

const needs = async () => ({ known: false, notGiven: [], perSiteAdded: [] });
/**
 * A stage block as a lean call's tool result carries it (lib/voice/engine.ts callStage): `kind` given (the engine
 * derived it: StageResult.step.kind), or null (update_deal_state's own block: read from its header through `steps`).
 */
async function onCall(st: StageResult, steps: CallSteps, kind: StageResult["step"]["kind"] | null): Promise<string> {
  const called = await guardedCallStage(classicStageText(st.instruction), needs, { kind, steps });
  return callStageText(leanStage(called), steps);
}
const lines = (text: string) => text.split("\n");

const W2_DO = (n: number) => `Do: react to the buyer's last answer, then ask one question that changes which products you recommend. You have ${n} question${n === 1 ? "" : "s"} left before the quote. Answering the buyer's own questions does not use them.`;
const W2_MOVES = "Moves on when: nothing is missing for a quote, or the questions are used up. Then go on to the quote.";
const W3 = "The questions are done.";
const CALL_QUOTE_DO = "Do: call create_quote now. Do not call check_fit first: create_quote checks the fit itself. Save new facts with update_deal_state in the same step. Do not ask whether to prepare a quote. If you do not yet know which items or how many, ask that one question first.";
const LEAN_PRICES_NOT_YET = "Prices: not yet. A price question: update_deal_state with price_asked true, then as its result says.";
const LEAN_PRICES_FROM_QUOTE = "Prices: totals only from create_quote; before it, only the unit prices update_deal_state gives after a second price question.";

describe("recommend_off: the Understand block on a call (W2)", () => {
  const steps = callStepsOf(NO_RECOMMEND);
  const st = stage(NO_RECOMMEND);

  it("the step and its variant, as the engine reads them", () => {
    expect(st.step).toEqual({ id: "understand", kind: "understand", number: 2, label: "2 Understand", variant: "recommend_off" });
  });

  it("keyed on the kind: the questions lead to the quote; what a quote needs; no Recommend line, no stage number", async () => {
    const block = await onCall(st, steps, st.step.kind);
    expect(lines(block)).toEqual([
      "## Stage now: 2 Understand",
      W2_DO(3),
      "Ask the questions needed for the quote first. Record each question you start with update_deal_state asked.",
      W2_MOVES,
      "Still missing for a quote: Business type, Number of sites.",
      LEAN_PRICES_NOT_YET,
      QUOTE_NEEDS_LINE,
    ]);
    expect(block).not.toContain("recommend now");
    expect(block).not.toContain("you must recommend");
    expect(block).not.toContain(RECOMMEND_LINE);
    expect(block).not.toMatch(/\bstage \d/);
  });

  it("update_deal_state's own block (text only): its header through the call's steps gives the same", async () => {
    expect(await onCall(st, steps, null)).toBe(await onCall(st, steps, st.step.kind));
  });

  it("next to words to say: cut to its title and its Moves on when line (W2)", async () => {
    const block = await onCall(st, steps, st.step.kind);
    expect(conflictsWithSayThis(block)).toBe(true);
    expect(trimmedStage(block)).toBe(`## Stage now: 2 Understand\n${W2_MOVES}`);
    const r = callStageResult({ forModel: { say_this: "x" }, block, title: null, own: false, last: null });
    expect(r).toMatchObject({ trimmed: true, forModel: { stage: `## Stage now: 2 Understand\n${W2_MOVES}` } });
  });

  it("one question left: the count, before the quote", async () => {
    const one = stage(NO_RECOMMEND, { fields: { _asked_sites: val("2") } });
    expect(one.step.variant).toBe("recommend_off");
    expect(await onCall(one, steps, one.step.kind)).toContain(`\n${W2_DO(1)}\n`);
  });

  it("a renamed Understand: the company's title on the header, the same lines", async () => {
    const named = withFlow(stored({ recommend: { on: false } }), { stages: { understand: { title: "Discovery" } } });
    const s = stage(named);
    const block = await onCall(s, callStepsOf(named), s.step.kind);
    expect(lines(block)[0]).toBe("## Stage now: 2 Discovery");
    expect(lines(block).slice(1)).toEqual(lines(await onCall(st, steps, st.step.kind)).slice(1));
  });
});

describe("questions_done: the Quote and close block on a call (W3)", () => {
  it("Recommend off, nothing missing: W3 first, then the call's quote guidance, the before-quote facts, the prices line", async () => {
    const steps = callStepsOf(NO_RECOMMEND);
    const st = stage(NO_RECOMMEND, { fields: KNOWN, agentMessages: 2 });
    expect(st.step).toEqual({ id: "quote_close", kind: "quote_close", number: 3, label: "3 Quote and close", variant: "questions_done" });
    const block = await onCall(st, steps, st.step.kind);
    const l = lines(block);
    expect(l.slice(0, 3)).toEqual(["## Stage now: 3 Quote and close", W3, CALL_QUOTE_DO]);
    expect(l).toContain("Moves on when: the quote is sent.");
    expect(l).toContain("Still missing for a quote: nothing.");
    expect(l).toContain(LEAN_PRICES_FROM_QUOTE);
    expect(l.at(-1)).toBe(QUOTE_NEEDS_LINE);
    // Straight to the quote already: no second "call create_quote" line.
    expect(block).not.toContain(QUOTE_STRAIGHT_LINE);
    // Not cut next to words to say (its Do asks for a tool, not words).
    expect(conflictsWithSayThis(block)).toBe(false);
    // The header path gives the same.
    expect(await onCall(st, steps, null)).toBe(block);
  });

  it("the same block as a confirmed recommendation's, but for W3", async () => {
    const steps = callStepsOf(NO_RECOMMEND);
    const done = await onCall(stage(NO_RECOMMEND, { fields: KNOWN, agentMessages: 2 }), steps, "quote_close");
    const confirmed = stage(NO_RECOMMEND, { fields: { ...KNOWN, _recommendation_confirmed: val("yes") }, agentMessages: 2 });
    expect(confirmed.step.variant).toBeUndefined();
    expect(done).toBe((await onCall(confirmed, steps, "quote_close")).replace("\nThe buyer confirmed the recommendation.\n", `\n${W3}\n`));
  });

  it("the questions used up with something missing: W3, the ask, then straight to create_quote", async () => {
    const steps = callStepsOf(NO_RECOMMEND);
    const st = stage(NO_RECOMMEND, { fields: SPENT, agentMessages: 3 });
    expect(st.step).toMatchObject({ kind: "quote_close", variant: "questions_done" });
    const l = lines(await onCall(st, steps, st.step.kind));
    expect(l[1]).toBe(W3);
    expect(l[2]).toMatch(/^Do: ask once more for Number of sites, in different words\. As soon as nothing is left to ask, call create_quote\.$/);
    expect(l).toContain(QUOTE_STRAIGHT_LINE);
    expect(l).toContain(LEAN_PRICES_FROM_QUOTE);
    expect(l.at(-1)).toBe(QUOTE_NEEDS_LINE);
  });

  it("Understand and Recommend off: Quote and close as step 2, W3, the same guidance", async () => {
    const steps = callStepsOf(BOTH_OFF);
    const st = stage(BOTH_OFF, { fields: { business_type: val("Restaurant"), sites: val("2") } });
    expect(st.step).toEqual({ id: "quote_close", kind: "quote_close", number: 2, label: "2 Quote and close", variant: "questions_done" });
    const l = lines(await onCall(st, steps, st.step.kind));
    expect(l.slice(0, 3)).toEqual(["## Stage now: 2 Quote and close", W3, CALL_QUOTE_DO]);
    expect(l.at(-1)).toBe(QUOTE_NEEDS_LINE);
  });

  it("the kind-keyed swaps alone (no stage hints): W3 kept, the prices line from the quote", () => {
    const st = stage(NO_RECOMMEND, { fields: KNOWN, agentMessages: 2 });
    const out = quoteFlowStage(classicStageText(st.instruction), { kind: st.step.kind, steps: callStepsOf(NO_RECOMMEND) });
    expect(lines(out.block).slice(0, 3)).toEqual(["## Stage now: 3 Quote and close", W3, CALL_QUOTE_DO]);
    expect(out.block).toContain("\nPrices: only from create_quote. State no price and no total before the quote is made.");
    expect(out.lines).toEqual([]);
  });
});

describe("the flow map on a call (W5)", () => {
  const stageNow = LEAN_V2_SWAPS.find((s) => s.label === "stage now")!.to;
  const v2 = `You are X.\nEach turn, after these instructions, "Stage now" says where this conversation stands, the detail of that step, what is already done and what is still missing.\n## Seller playbook\nP.`;
  const current = "## Voice\n- Language: this call is in English. This seller sells in English.\n## Stage now: 2 Understand\nDo: x.";

  it("from the call's steps: the company's titles; the standard flow (renamed or not): none, the same text", () => {
    expect(flowMapSentence(callStepsOf(NO_RECOMMEND))).toBe("A sale usually goes: Open, Understand, Quote and close, Order form, After.");
    const renamed = withFlow(stored({ recommend: { on: false } }), { stages: { quote_close: { title: "Price and close" } } });
    expect(flowMapSentence(callStepsOf(renamed))).toBe("A sale usually goes: Open, Understand, Price and close, Order form, After.");
    expect(flowMapSentence(callStepsOf(base))).toBeNull();
    expect(flowMapSentence(callStepsOf(withFlow(stored())))).toBeNull();
    expect(flowMapSentence(callStepsOf(withFlow(undefined, { stages: { recommend: { title: "Suggest" } } })))).toBeNull();
    const before = leanCallInstructions(v2, current);
    expect(leanCallInstructions(v2, current, undefined, undefined, flowMapSentence(callStepsOf(base)))).toEqual(before);
    const mapped = leanCallInstructions(v2, current, undefined, undefined, flowMapSentence(callStepsOf(NO_RECOMMEND)));
    expect(mapped.text).toBe(before.text.replace(stageNow, `${stageNow} A sale usually goes: Open, Understand, Quote and close, Order form, After.`));
  });
});

describe("the standard flow: no variant, the call's blocks as before", () => {
  it("stored explicitly or not: the same blocks on a call", async () => {
    const explicit = withFlow(stored());
    for (const over of [{}, { fields: KNOWN, agentMessages: 2 }, { fields: { ...KNOWN, _recommendation_confirmed: val("yes") }, agentMessages: 2 }]) {
      const a = stage(base, over);
      const b = stage(explicit, over);
      expect(a.step.variant).toBeUndefined();
      expect(b).toEqual(a);
      expect(await onCall(b, callStepsOf(explicit), b.step.kind)).toBe(await onCall(a, callStepsOf(base), a.step.kind));
    }
  });
});
