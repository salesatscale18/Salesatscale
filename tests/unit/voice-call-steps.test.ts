/**
 * Flow engine, phase 2, the voice half (lib/voice/call-steps.ts): a call's stage wording keyed on the step's KIND (not
 * its title), stage blocks read through the call's steps (resolveSteps), the header's number kept by
 * withStageDefinitions (lib/sales-core/stages.ts), sentences that name a stage number rewritten for the call's steps,
 * voiceRunsFlows (lib/voice/settings.ts) and the flow map hook (lib/voice-guarded/lean.ts withFlowMap). Pure; no
 * model call.
 */
import { describe, expect, it } from "vitest";
import type { Playbook } from "@/db/schema";
import { DEFAULT_FLOW, resolveSteps, resolveStages, SALES_STAGE_IDS, withStageDefinitions, type Flow, type StepKind } from "@/lib/sales-core";
import {
  blockKind, callStepsOf, CALL_WORDED_KINDS, DEFAULT_CALL_STEPS, defaultNumbering, STAGE_NUMBER_SENTENCES, stepLabelOf, stepOfHeader, stepsSummary, withStepNumbers,
} from "@/lib/voice/call-steps";
import { callStageText } from "@/lib/voice/call-stage";
import { deriveStage, NO_STAGE_FACTS } from "@/lib/agent/core/stage";
import { defaultPlaybook } from "@/lib/agent/playbook";
import {
  applySwaps, orderFormPrices, PRICES_ALLOWED_LINE, PRICES_FROM_QUOTE_LINE, pricesAfterQuoteLine, QUOTE_STRAIGHT_LINE, quoteFlowInstructions, quoteFlowStage, RECOMMEND_LINE, STAGE_SWAPS,
} from "@/lib/voice-guarded/quote-flow";
import { guardedStageHints, QUOTE_NEEDS_LINE } from "@/lib/voice-guarded/stage-hints";
import { plainPausedLine } from "@/lib/voice-guarded/objection-card";
import { describedStage } from "@/lib/voice-guarded/wording";
import { LEAN_V2_SWAPS, leanCallInstructions, withFlowMap } from "@/lib/voice-guarded/lean";
import { FLOW_CALL_ENGINES, LEAN_BUYER_CALLS, voiceRunsFlows } from "@/lib/voice/settings";
import { BUYER_VOICE_ENGINE, VOICE_ENGINES } from "@/lib/voice-classic/engine-choice";
import { GUARDED_PROFILE, GUARDED_SILENT_PROFILE } from "@/lib/voice-guarded/profile";
import { loadCallInstructions } from "@/lib/voice-guarded/lean";
import { rtElevenProfile } from "@/lib/voice-rt-eleven";
import { PRACTICE_PROFILE } from "@/lib/practice/voice-profile";

/** The default flow with some steps off (a hand-built Flow: resolveFlow still ignores a stored flow). */
const flowWithout = (...off: string[]): Flow => ({ ...DEFAULT_FLOW, steps: DEFAULT_FLOW.steps.map((s) => (off.includes(s.id) ? { ...s, on: false } : s)) });
const NO_RECOMMEND = resolveSteps(flowWithout("recommend"), undefined);
const NO_UNDERSTAND = resolveSteps(flowWithout("understand"), undefined);
const OVERRIDES = { understand: { title: "Discovery" }, quote_close: { title: "Price and close", goal: "Give the price as a quote." } };

const needs = async () => ({ known: false, notGiven: [], perSiteAdded: [] });

describe("the call's steps", () => {
  it("the default: resolveStages' six, item for item, plus the kind; numbered 1..6", () => {
    expect(DEFAULT_CALL_STEPS.map(({ kind, ...s }) => { void kind; return s; })).toEqual(resolveStages(undefined));
    expect(defaultNumbering(DEFAULT_CALL_STEPS)).toBe(true);
    expect(callStepsOf(undefined)).toEqual(DEFAULT_CALL_STEPS);
    expect(callStepsOf({ stages: OVERRIDES }).map((s) => s.label)).toEqual(["1 Open", "2 Discovery", "3 Recommend", "4 Price and close", "5 Order form", "6 After"]);
    // A stored flow is read through resolveFlow (phase 2a: still the default flow for anything).
    expect(callStepsOf({ flow: { v: 1, steps: [{ id: "recommend", kind: "recommend", on: false }] } })).toEqual(DEFAULT_CALL_STEPS);
    expect(stepsSummary(DEFAULT_CALL_STEPS)).toBe("default");
    // A playbook whose getter throws: the defaults.
    expect(callStepsOf(Object.defineProperty({}, "flow", { get: () => { throw new Error("x"); } }))).toEqual(DEFAULT_CALL_STEPS);
  });
  it("a step off: the later steps numbered down", () => {
    expect(NO_RECOMMEND.map((s) => s.defaultLabel)).toEqual(["1 Open", "2 Understand", "3 Quote and close", "4 Order form", "5 After"]);
    expect(defaultNumbering(NO_RECOMMEND)).toBe(false);
    expect(stepsSummary(NO_RECOMMEND)).toBe("open,understand,quote_close,order_form,after");
  });
  it("a block's step: by its header's NUMBER through the steps (any number of digits), or the kind given", () => {
    expect(stepOfHeader("## Stage now: 4 Quote and close\nDo: x.")?.kind).toBe("quote_close");
    expect(stepOfHeader("## Stage now: 3 Quote and close\nDo: x.", NO_RECOMMEND)?.kind).toBe("quote_close");
    expect(stepOfHeader("## Stage now: 3 Quote and close\nDo: x.")?.kind).toBe("recommend");
    // A renamed step keeps its number: the title is never read.
    expect(stepOfHeader("## Stage now: 4 Price and close\nDo: x.")?.kind).toBe("quote_close");
    expect(stepOfHeader("## Stage now: 12 Anything\nDo: x.")).toBeNull();
    expect(stepOfHeader("intro\n## Stage now: 5 Order form\nDo: x.")?.kind).toBe("order_form");
    expect(stepOfHeader("intro\n## Stage now: 5 Order form\nDo: x.", DEFAULT_CALL_STEPS, true)).toBeNull();
    expect(blockKind("## Stage now: 4 Quote and close", { kind: "present" })).toBe("present");
    expect(blockKind("unchanged: 4 Quote and close")).toBeNull();
    expect(stepLabelOf(NO_RECOMMEND, { id: "order_form", label: "?" })).toBe("4 Order form");
    expect(stepLabelOf(callStepsOf({ stages: OVERRIDES }), { id: "quote_close", label: "?" })).toBe("4 Price and close");
  });
});

describe("(a) the call's stage swaps keyed on the step's kind", () => {
  const quoteBlock = (n: number) => `## Stage now: ${n} Quote and close\nThe buyer confirmed the recommendation.\nDo: ask for sites in one short question.\n${PRICES_ALLOWED_LINE}`;
  const orderBlock = (n: number) => `## Stage now: ${n} Order form\nThe quote is with the buyer.\n${PRICES_ALLOWED_LINE}`;

  it("Quote and close as step 3 (Recommend off): prices only from the quote, straight to create_quote", () => {
    const out = quoteFlowStage(quoteBlock(3), { steps: NO_RECOMMEND });
    expect(out.block).toContain(PRICES_FROM_QUOTE_LINE);
    expect(out.lines).toEqual([QUOTE_STRAIGHT_LINE]);
    // The same block, read against the default flow, is the Recommend step's (3): its own line, never Quote's.
    expect(quoteFlowStage(quoteBlock(3)).lines).toEqual([RECOMMEND_LINE]);
    // The kind given by the engine wins over the header.
    expect(quoteFlowStage(quoteBlock(3), { kind: "quote_close" }).lines).toEqual([QUOTE_STRAIGHT_LINE]);
  });
  it("Order form as step 4 (Recommend off): the prices line after the quote; the default flow's 4 is Quote", () => {
    expect(quoteFlowStage(orderBlock(4), { steps: NO_RECOMMEND }).block).toContain(pricesAfterQuoteLine());
    expect(orderFormPrices(orderBlock(4), { steps: NO_RECOMMEND })).toContain(pricesAfterQuoteLine());
    expect(orderFormPrices(orderBlock(4))).toBe(orderBlock(4));
    expect(orderFormPrices(orderBlock(5))).toContain(pricesAfterQuoteLine());
    // The instructions' block, read through the call's steps.
    const text = `## Rules\n${PRICES_ALLOWED_LINE}\n\n${orderBlock(4)}`;
    expect(quoteFlowInstructions(text, NO_RECOMMEND)).toBe(`## Rules\n${PRICES_ALLOWED_LINE}\n\n${orderBlock(4).replace(PRICES_ALLOWED_LINE, pricesAfterQuoteLine())}`);
    // Read against the default flow, step 4 is Quote and close (by its number, never its title): the before-quote
    // prices line, as the tool result's block has it (quoteFlowStage).
    expect(quoteFlowInstructions(text)).toBe(`## Rules\n${PRICES_ALLOWED_LINE}\n\n${orderBlock(4).replace(PRICES_ALLOWED_LINE, PRICES_FROM_QUOTE_LINE)}`);
    expect(quoteFlowStage(orderBlock(4)).block).toBe(orderBlock(4).replace(PRICES_ALLOWED_LINE, PRICES_FROM_QUOTE_LINE));
  });
  it("Open with the price asked and no quote: the before-quote prices line on both blocks, any flow; prices only", async () => {
    const openBlock = (prices: string) => `## Stage now: 1 Open\nDo: this is your first message.\nStill missing for a quote: Number of sites.\n${prices}`;
    const asked = openBlock(PRICES_ALLOWED_LINE);
    const swapped = openBlock(PRICES_FROM_QUOTE_LINE);
    // Open is step 1 in every flow: read by its header (Understand off, Recommend off, the default) or given by its kind.
    for (const at of [{}, { steps: DEFAULT_CALL_STEPS }, { steps: NO_UNDERSTAND }, { steps: NO_RECOMMEND }, { kind: "open" as const, steps: NO_UNDERSTAND }]) {
      expect(quoteFlowStage(asked, at)).toEqual({ block: swapped, lines: [] });
      expect(quoteFlowInstructions(`## Rules\n${PRICES_ALLOWED_LINE}\n\n${asked}`, at.steps)).toBe(`## Rules\n${PRICES_ALLOWED_LINE}\n\n${swapped}`);
    }
    // No price asked ("Prices: not yet"): only the generic sentence swap, the line stays "not yet".
    const notYet = openBlock(`Prices: not yet. State no price and no total. ${STAGE_SWAPS[1].from}`);
    expect(quoteFlowStage(notYet, { steps: NO_UNDERSTAND }).block).toBe(openBlock(`Prices: not yet. State no price and no total. ${STAGE_SWAPS[1].to}`));
    // Prices only: what a quote needs is not said on Open (no read).
    let reads = 0;
    expect(await guardedStageHints(asked, async () => { reads++; return needs(); }, { steps: NO_UNDERSTAND })).toEqual([]);
    expect(reads).toBe(0);
  });
  it("Open as deriveStage writes it (Understand off, the price asked before any agent line): the before-quote prices line", () => {
    const pb = { ...defaultPlaybook("Acme", 700), fields: [{ key: "sites", label: "Number of sites", stage: "before_quote" }] } as Playbook;
    const asked = { _price_asked: { value: "yes", provenance: "buyer" as const, updatedAt: "2026-12-15T00:00:00Z" } };
    const flow = { v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...(id === "understand" ? { on: false } : {}) })) };
    for (const playbook of [pb, { ...pb, flow } as Playbook]) {
      const st = deriveStage({ ...NO_STAGE_FACTS, playbook, fields: asked, objections: null, agentMessages: 0 });
      expect(st.step.kind).toBe("open");
      expect(st.instruction).toContain(PRICES_ALLOWED_LINE);
      const steps = callStepsOf(playbook);
      expect(steps.some((x) => x.kind === "understand")).toBe(playbook === pb);
      const block = GUARDED_PROFILE.stageText(st.instruction);
      for (const out of [quoteFlowStage(block, { kind: st.step.kind, steps }).block, quoteFlowStage(block, { steps }).block, quoteFlowInstructions(block, steps)]) {
        expect(out).toContain(PRICES_FROM_QUOTE_LINE);
        expect(out).not.toContain(PRICES_ALLOWED_LINE);
      }
    }
  });
  it("a renamed step keeps its swaps (the kind, never the title)", () => {
    const renamed = quoteBlock(4).replace("Quote and close", "Price and close");
    expect(quoteFlowStage(renamed).lines).toEqual([QUOTE_STRAIGHT_LINE]);
  });
  it("what a quote needs: on Understand, Recommend and Quote and close by kind; none on other kinds, with no read", async () => {
    let reads = 0;
    const counted = async () => { reads++; return needs(); };
    expect(await guardedStageHints(quoteBlock(3), counted, { steps: NO_RECOMMEND })).toEqual([QUOTE_NEEDS_LINE]);
    expect(await guardedStageHints(orderBlock(4), counted, { steps: NO_RECOMMEND })).toEqual([]);
    expect(await guardedStageHints(orderBlock(4), counted)).toEqual([QUOTE_NEEDS_LINE]);
    expect(reads).toBe(2);
    for (const kind of ["explore_needs", "size_solution", "qualify", "present", "book_meeting", "next_step", "custom"] as StepKind[]) {
      expect(await guardedStageHints(quoteBlock(4), counted, { kind })).toEqual([]);
    }
    expect(reads).toBe(2);
  });
  it("a kind with no call wording: no step-specific swap, only the generic call swaps", () => {
    const later: StepKind[] = ["explore_needs", "size_solution", "qualify", "present", "book_meeting", "next_step", "custom"];
    expect(later.some((k) => CALL_WORDED_KINDS.includes(k))).toBe(false);
    const block = `## Stage now: 3 Present the offer\nDo: answer the price now with a number or range from search_catalog, say in a few words what it depends on, then ask only what the quote cannot be made without.\n${PRICES_ALLOWED_LINE}`;
    const generic = describedStage(plainPausedLine(applySwaps(block, STAGE_SWAPS)));
    for (const kind of later) {
      const out = quoteFlowStage(block, { kind });
      expect(out).toEqual({ block: generic, lines: [] });
      // The prices line is not touched (no "prices only from the quote" for a step voice does not know).
      expect(out.block).toContain(PRICES_ALLOWED_LINE);
    }
    // A generic sentence swap still applied.
    expect(generic).toContain(STAGE_SWAPS[0].to);
  });
  it("the default flow: the same as before, with or without the steps or the kind", async () => {
    for (const [n, kind] of [[2, "understand"], [3, "recommend"], [4, "quote_close"], [5, "order_form"]] as const) {
      const b = quoteBlock(n).replace("Quote and close", ["", "", "Understand", "Recommend", "Quote and close", "Order form"][n]!);
      expect(quoteFlowStage(b, { steps: DEFAULT_CALL_STEPS })).toEqual(quoteFlowStage(b));
      expect(quoteFlowStage(b, { kind, steps: DEFAULT_CALL_STEPS })).toEqual(quoteFlowStage(b));
      expect(await guardedStageHints(b, needs, { kind })).toEqual(await guardedStageHints(b, needs));
    }
  });
});

describe("(b) withStageDefinitions: the number in the text, matched on the default title", () => {
  const stages = resolveStages(OVERRIDES);
  it("no overrides: the text itself", () => {
    const text = "## Stage now: 3 Quote and close\nDo: x.\nMoves on when: y.";
    expect(withStageDefinitions(text, resolveStages(undefined))).toBe(text);
    expect(withStageDefinitions(text, NO_RECOMMEND)).toBe(text);
  });
  it("the default flow: the label as before", () => {
    expect(withStageDefinitions("## Stage now: 4 Quote and close\nDo: x.", stages)).toBe("## Stage now: 4 Price and close\nGoal of this stage: Give the price as a quote.\nDo: x.");
    expect(withStageDefinitions("## Stage now: 2 Understand\nDo: x.", stages)).toBe("## Stage now: 2 Discovery\nDo: x.");
  });
  it("a step's number from the text (a flow with a step off), with the six stages or the flow's steps", () => {
    const text = "## Stage now: 3 Quote and close\nDo: x.";
    const want = "## Stage now: 3 Price and close\nGoal of this stage: Give the price as a quote.\nDo: x.";
    expect(withStageDefinitions(text, stages)).toBe(want);
    expect(withStageDefinitions(text, resolveSteps(flowWithout("recommend"), OVERRIDES))).toBe(want);
    // Multi-digit numbers.
    expect(withStageDefinitions("## Stage now: 12 Understand\nDo: x.", stages)).toBe("## Stage now: 12 Discovery\nDo: x.");
    // Twice: nothing more.
    expect(withStageDefinitions(withStageDefinitions(text, stages), stages)).toBe(want);
  });
  it("a company title equal to another step's default title is not rewritten again", () => {
    const swapped = resolveStages({ understand: { title: "Recommend" }, recommend: { title: "Suggest" } });
    const once = withStageDefinitions("## Stage now: 2 Understand\nDo: x.", swapped);
    expect(once).toBe("## Stage now: 2 Recommend\nDo: x.");
    expect(withStageDefinitions(once, swapped)).toBe(once);
    expect(withStageDefinitions("## Stage now: 3 Recommend\nDo: x.", swapped)).toBe("## Stage now: 3 Suggest\nDo: x.");
  });
});

describe("(e) sentences that name a stage number", () => {
  const understand = "## Stage now: 2 Understand\nMoves on when: you know enough to recommend one set. If you already do, recommend now (stage 3) and ask nothing more.";
  const core = "- One or two short spoken sentences per turn; only the recommendation (stage 3) has 4, one per part.\nNo second question: if something is unclear, ask it in stage 2 first.";
  it("the default flow (renamed or not): the text itself", () => {
    for (const s of [DEFAULT_CALL_STEPS, callStepsOf({ stages: OVERRIDES })]) {
      expect(withStepNumbers(understand, s)).toBe(understand);
      expect(withStepNumbers(core, s)).toBe(core);
    }
    expect(Object.values(STAGE_NUMBER_SENTENCES).every((t) => `${understand}\n${core}`.includes(t))).toBe(true);
  });
  it("Recommend off: the core's Understand block names no stage (its own \"Moves on when\"), so it is left as it is; no stage 3 meant as Recommend", () => {
    // The real Understand block of a stored flow with Recommend off (lib/agent/core/stage.ts, the recommend_off variant).
    const STORED_NO_RECOMMEND = { v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...(id === "recommend" ? { on: false } : {}) })) };
    const off = deriveStage({ ...NO_STAGE_FACTS, playbook: { ...defaultPlaybook("Acme", 700), flow: STORED_NO_RECOMMEND } as unknown as Playbook, fields: {}, agentMessages: 1 }).instruction;
    expect(off.split("\n")[0]).toBe("## Stage now: 2 Understand");
    expect(off).toContain("Moves on when: nothing is missing for a quote, or the questions are used up. Then go on to the quote.");
    expect(off).not.toContain(STAGE_NUMBER_SENTENCES.recommendNow);
    expect(withStepNumbers(off, NO_RECOMMEND)).toBe(off);
    expect(withStepNumbers(core, NO_RECOMMEND)).toBe("- One or two short spoken sentences per turn; only the recommendation has 4, one per part.\nNo second question: if something is unclear, ask it in stage 2 first.");
  });
  it("Understand off: Recommend is stage 2; the Understand step is not named", () => {
    expect(withStepNumbers(core, NO_UNDERSTAND)).toBe("- One or two short spoken sentences per turn; only the recommendation (stage 2) has 4, one per part.\nNo second question: if something is unclear, ask it first.");
    expect(withStepNumbers(understand, NO_UNDERSTAND)).toContain("recommend now (stage 2)");
  });
  it("callStageText: the definitions, then the numbers; the default: the text itself", () => {
    expect(callStageText(understand, DEFAULT_CALL_STEPS)).toBe(understand);
    expect(callStageText(understand, callStepsOf({ stages: OVERRIDES }))).toBe(withStageDefinitions(understand, resolveStages(OVERRIDES)));
    const off = "## Stage now: 2 Understand\nMoves on when: nothing is missing for a quote, or the questions are used up. Then go on to the quote.";
    expect(callStageText(off, resolveSteps(flowWithout("recommend"), OVERRIDES))).toBe(
      "## Stage now: 2 Discovery\nMoves on when: nothing is missing for a quote, or the questions are used up. Then go on to the quote.",
    );
  });
});

describe("(f) voiceRunsFlows", () => {
  it("ok on the lean call path (today: every call)", () => {
    expect(LEAN_BUYER_CALLS).toBe(true);
    expect(voiceRunsFlows(null)).toEqual({ ok: true });
    expect(voiceRunsFlows({ model: "openai/gpt-realtime-2.1", salesProfile: "closer" })).toEqual({ ok: true });
    expect(voiceRunsFlows("junk")).toEqual({ ok: true });
    expect(voiceRunsFlows({}, { engine: "guarded_silent" })).toEqual({ ok: true });
  });
  it("not ok, in plain words, when the buyer switches are rolled back", () => {
    const r = voiceRunsFlows({}, { leanBuyerCalls: false });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/older call instructions, which follow only the standard steps/);
  });
  it("not ok on an engine or profile that follows only the standard steps", () => {
    for (const engine of ["classic", "current", "practice", "pipeline", "pipeline_chat", "unknown"]) {
      const r = voiceRunsFlows({}, { engine });
      expect(r.ok, engine).toBe(false);
      if (!r.ok) {
        expect(r.reason).toContain("only the standard steps");
        expect(r.reason).not.toMatch(/[{}]|undefined|lean|wiring/);
      }
    }
    expect(voiceRunsFlows({ engine: "classic" }).ok).toBe(false);
  });
  it("the engine names: the buyers' engine is one of them; each is a known engine whose profile loads the lean call path", () => {
    expect(FLOW_CALL_ENGINES).toContain(BUYER_VOICE_ENGINE);
    for (const e of FLOW_CALL_ENGINES) expect(VOICE_ENGINES as readonly string[]).toContain(e);
    expect(GUARDED_PROFILE.loadInstructions).toBe(loadCallInstructions);
    expect(GUARDED_SILENT_PROFILE.loadInstructions).toBe(loadCallInstructions);
    expect(rtElevenProfile("rt_eleven").loadInstructions).toBe(loadCallInstructions);
    expect(rtElevenProfile("rt_eleven_mini").loadInstructions).toBe(loadCallInstructions);
    expect(PRACTICE_PROFILE.loadInstructions).not.toBe(loadCallInstructions);
  });
});

describe("(g) the flow map hook", () => {
  const stageNow = LEAN_V2_SWAPS.find((s) => s.label === "stage now")!.to;
  const stable = `Intro.\n${stageNow}\nMore.`;
  it("no sentence: the text itself; a sentence: right after the Stage now sentence", () => {
    for (const none of [undefined, null, "", "  "]) expect(withFlowMap(stable, none)).toEqual({ text: stable, placed: true });
    expect(withFlowMap(stable, "The steps: Open, Understand, Quote, Order form, After.")).toEqual({
      text: `Intro.\n${stageNow} The steps: Open, Understand, Quote, Order form, After.\nMore.`, placed: true,
    });
    expect(withFlowMap("no anchor", "x")).toEqual({ text: "no anchor", placed: false });
  });
  it("leanCallInstructions without a map sentence (the standard flow): as before", () => {
    const v2 = `You are X.\nEach turn, after these instructions, "Stage now" says where this conversation stands, the detail of that step, what is already done and what is still missing.\n## Seller playbook\nP.`;
    const current = "## Voice\n- Language: this call is in English. This seller sells in English.\n## Stage now: 2 Understand\nDo: x.";
    const before = leanCallInstructions(v2, current);
    expect(leanCallInstructions(v2, current, undefined, undefined, null)).toEqual(before);
    const mapped = leanCallInstructions(v2, current, undefined, undefined, "The steps: one, two.");
    expect(mapped.text).toBe(before.text.replace(stageNow, `${stageNow} The steps: one, two.`));
    expect(mapped.missing).toEqual(before.missing);
  });
});
