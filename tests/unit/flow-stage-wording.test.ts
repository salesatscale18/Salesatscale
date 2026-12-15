/**
 * Flow engine phase 2, push 2b: the stage blocks of a stored flow that is not the standard one, read through
 * resolveFlow, in both channels ("calls and old chat": lib/agent/core/stage.ts deriveStage; chat:
 * lib/agent/v2/stage.ts stageBlockV2) and the chat's stable prompt (lib/agent/v2/prompt.ts chatStablePromptV2). The
 * owner-approved wording W1 to W5, each asserted verbatim, the step's text variant (StageResult.step.variant), and the
 * standard flow's texts unchanged. Pure; no model, no database.
 */
import { describe, expect, it } from "vitest";
import type { DealFieldValue, Playbook } from "@/db/schema";
import { deriveStage, NO_STAGE_FACTS, type StageInput } from "@/lib/agent/core/stage";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { chatStablePromptV2 } from "@/lib/agent/v2/prompt";
import { doneBlock, NO_DONE, PRICES_NOT_YET_FLOW_LINE, PRICES_WITH_QUOTE_LINE, stageBlockV2 } from "@/lib/agent/v2/stage";
import { SALES_STAGE_IDS } from "@/lib/sales-core";

const val = (value: string): DealFieldValue => ({ value, provenance: "buyer", updatedAt: "2026-12-01T00:00:00Z" });
const stored = (over: Record<string, Record<string, unknown>>) => ({ v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...over[id] })) });
const NO_RECOMMEND = stored({ recommend: { on: false } });
const NO_UNDERSTAND = stored({ understand: { on: false } });
const BOTH_OFF = stored({ understand: { on: false }, recommend: { on: false } });

const base = defaultPlaybook("Acme", 700);
const withFlow = (flow: unknown, extra: Record<string, unknown> = {}) => ({ ...base, flow, ...extra }) as unknown as Playbook;
/** Nothing missing for the quote (business type and sites known), one question asked. */
const KNOWN = { business_type: val("Restaurant"), sites: val("2"), _asked_sites: val("1") };
const input = (playbook: Playbook, over: Partial<StageInput> = {}): StageInput =>
  ({ ...NO_STAGE_FACTS, playbook, fields: {}, objections: null, agentMessages: 1, ...over });
const v2 = (playbook: Playbook, over: Partial<StageInput> = {}, done = NO_DONE, unitPricesWhen?: "with_quote_only") =>
  stageBlockV2({ ...input(playbook, over), done, ...(unitPricesWhen ? { unitPricesWhen } : {}) }).block;
const lines = (text: string) => text.split("\n");

// W1 to W4, verbatim (lib/agent/core/stage.ts, lib/agent/v2/stage.ts, lib/agent/tools.ts).
const W1_MOVES = "Moves on when: nothing is missing for a quote, or the questions are used up.";
const W2_MOVES = "Moves on when: nothing is missing for a quote, or the questions are used up. Then go on to the quote.";
const W3_CALLS = "The questions are done.";
const W3_CHAT = "The questions are done. Make the quote now (check_fit, then create_quote), in this turn. A quantity the buyer has not given: ask for it first.";
const W4_CHAT = "Prices: not yet (lookups withhold them until the quote step or a price question).";

describe("Recommend off: Understand (W1, W2) and the price state (W4)", () => {
  const p = withFlow(NO_RECOMMEND);

  it("calls and old chat (W2): the questions lead to the quote", () => {
    const s = deriveStage(input(p));
    expect(s.step).toEqual({ id: "understand", kind: "understand", number: 2, label: "2 Understand", variant: "recommend_off" });
    expect(lines(s.instruction)).toEqual([
      "## Stage now: 2 Understand",
      "Do: react to the buyer's last answer, then ask one question that changes which products you recommend. You have 3 questions left before the quote. Answering the buyer's own questions does not use them.",
      lines(deriveStage(input(base)).instruction)[2],
      W2_MOVES,
      "Still missing for a quote: Business type, Number of sites.",
      lines(deriveStage(input(base)).instruction)[5],
    ]);
    expect(deriveStage(input(p, { fields: { _asked_sites: val("2") } })).instruction).toContain("You have 1 question left before the quote.");
    expect(s.pricesAllowed).toBe(false);
  });

  it("chat (W1, W4): questions left before the quote; prices until the quote step or a price question", () => {
    const block = v2(p);
    expect(block).toContain("## Stage now: 2 Understand\n");
    expect(block).toContain("Find what decides which products and how many. Questions left before the quote: 3 (answering the buyer's own questions uses none). Fields needed for the quote come first.");
    expect(block).toContain(`\n${W1_MOVES}\n`);
    expect(block).not.toContain("before you recommend");
    expect(block).toContain(`\n${W4_CHAT}\n`);
    expect(PRICES_NOT_YET_FLOW_LINE).toBe(W4_CHAT);
    // No "Recommendation given" line: there is no Recommend step. Even when the done flag is set, the W1 text.
    expect(block).not.toContain("Recommendation given");
    const given = v2(p, {}, { ...NO_DONE, recommendationGiven: true });
    expect(given).toContain(W1_MOVES);
    expect(given).not.toContain("Your recommendation is in the chat");
  });

  it("the price question keeps today's price-step text (no variant), and opens prices", () => {
    const asked = { _price_asked: val("yes") };
    const s = deriveStage(input(p, { fields: asked }));
    expect(s.step.variant).toBeUndefined();
    expect(s.instruction).toBe(deriveStage(input(base, { fields: asked })).instruction);
    expect(s.pricesAllowed).toBe(true);
  });

  it("the questions done: Quote and close as step 3 (W3), prices open", () => {
    const s = deriveStage(input(p, { fields: KNOWN, agentMessages: 2 }));
    expect(s.step).toEqual({ id: "quote_close", kind: "quote_close", number: 3, label: "3 Quote and close", variant: "questions_done" });
    expect(lines(s.instruction).slice(0, 2)).toEqual(["## Stage now: 3 Quote and close", W3_CALLS]);
    expect(s.pricesAllowed).toBe(true);
    const block = v2(p, { fields: KNOWN, agentMessages: 2 });
    expect(lines(block).slice(0, 3)).toEqual(["## Stage now: 3 Quote and close", W3_CHAT, "Moves on when: the quote is in the chat."]);
    expect(block).toContain("Prices: allowed (from the tools).");
    // The questions used up with something missing: the same reason, then today's "as soon as nothing is left to ask".
    const spent = { business_type: val("Restaurant"), _asked_sites: val("2"), _asked_business_type: val("1") };
    expect(lines(v2(p, { fields: spent, agentMessages: 3 }))[1]).toBe("The questions are done. Make the quote as soon as nothing is left to ask.");
    // A confirmation or a price question keeps today's reason (no variant).
    const confirmed = deriveStage(input(p, { fields: { ...KNOWN, _recommendation_confirmed: val("yes") }, agentMessages: 2 }));
    expect(confirmed.step.variant).toBeUndefined();
    expect(lines(confirmed.instruction)[1]).toBe("The buyer confirmed the recommendation.");
  });

  it("'Prices only with a quote' keeps its meaning", () => {
    expect(v2(p, { fields: KNOWN, agentMessages: 2 }, NO_DONE, "with_quote_only")).toContain(`\n${PRICES_WITH_QUOTE_LINE}\n`);
    expect(v2(p, {}, NO_DONE, "with_quote_only")).toContain(`\n${PRICES_WITH_QUOTE_LINE}\n`);
  });

  it("the company's names: applied through the flow's steps (numbered by position)", () => {
    const named = withFlow(NO_RECOMMEND, { stages: { quote_close: { title: "Price it" } } });
    expect(v2(named, { fields: KNOWN, agentMessages: 2 })).toContain("## Stage now: 3 Price it\n");
    expect(deriveStage(input(named, { fields: KNOWN, agentMessages: 2 })).step.label).toBe("3 Price it");
  });

  it("the question budget is the number of questions (one value)", () => {
    const p5 = withFlow(NO_RECOMMEND, { questionBudget: 5 });
    expect(v2(p5)).toContain("Questions left before the quote: 5 ");
    expect(deriveStage(input(p5)).instruction).toContain("You have 5 questions left before the quote.");
  });
});

describe("Understand off: Open and Recommend read as they are", () => {
  const p = withFlow(NO_UNDERSTAND);
  it("after the opener: Recommend as step 2, today's text, no variant; prices as today", () => {
    const s = deriveStage(input(p));
    expect(s.step).toEqual({ id: "recommend", kind: "recommend", number: 2, label: "2 Recommend" });
    // The default's Recommend block, but for the number.
    const def = deriveStage(input(base, { fields: KNOWN, agentMessages: 2 }));
    expect(def.stage).toBe("recommend");
    expect(deriveStage(input(p, { fields: KNOWN })).instruction).toBe(def.instruction.replace("## Stage now: 3 Recommend", "## Stage now: 2 Recommend"));
    expect(v2(p)).toContain("## Stage now: 2 Recommend\n");
    expect(v2(p)).toContain("Prices: not yet (lookups withhold them until the buyer confirms or asks the price).");
    expect(v2(p)).toContain("- Recommendation given: no");
  });
  it("the first turn: Open, as today", () => {
    expect(deriveStage(input(p, { agentMessages: 0 })).instruction).toBe(deriveStage(input(base, { agentMessages: 0 })).instruction);
  });
});

describe("both off: Open, then the quote (W3)", () => {
  const p = withFlow(BOTH_OFF);
  it("after the opener: Quote and close as step 2; the questions are done; prices open", () => {
    const s = deriveStage(input(p));
    expect(s.step).toEqual({ id: "quote_close", kind: "quote_close", number: 2, label: "2 Quote and close", variant: "questions_done" });
    expect(lines(s.instruction)[1]).toBe(W3_CALLS);
    expect(s.pricesAllowed).toBe(true);
    const block = v2(p);
    expect(lines(block)[1]).toBe("The questions are done. Make the quote as soon as nothing is left to ask.");
    expect(v2(p, { fields: KNOWN })).toContain(`\n${W3_CHAT}\n`);
    expect(block).toContain("Prices: allowed (from the tools).");
    expect(block).not.toContain("Recommendation given");
  });
  it("the first turn: Open, prices not yet (W4)", () => {
    expect(deriveStage(input(p, { agentMessages: 0 })).pricesAllowed).toBe(false);
    expect(v2(p, { agentMessages: 0 })).toContain(W4_CHAT);
  });
});

describe("the standard flow: no variant, no change", () => {
  it("stored explicitly or not, the blocks and the stable prompt are the same", () => {
    const explicit = withFlow(stored({}));
    for (const over of [{}, { fields: KNOWN, agentMessages: 2 }, { fields: { ...KNOWN, _recommendation_confirmed: val("yes") }, agentMessages: 2 }]) {
      expect(deriveStage(input(explicit, over))).toEqual(deriveStage(input(base, over)));
      expect(v2(explicit, over)).toBe(v2(base, over));
    }
    expect(doneBlock(NO_DONE)).toBe(doneBlock(NO_DONE, { recommend: true }));
  });
});

describe("the chat's stable prompt: the flow map (W5)", () => {
  const seller = { tradeName: "Acme", currency: "ILS", languages: ["en"] };
  it("the standard flow, renamed or not: no map, the same bytes", () => {
    const def = chatStablePromptV2(base, seller);
    expect(def).not.toContain("A sale usually goes");
    expect(chatStablePromptV2(withFlow(stored({})), seller)).toBe(def);
    expect(chatStablePromptV2(withFlow(undefined, { stages: { recommend: { title: "Suggest" } } }), seller)).toBe(def);
  });
  it("another flow: the company's step names after 'The buyer asked to hear from …'", () => {
    const def = chatStablePromptV2(base, seller);
    const map = "A sale usually goes: Open, Understand, Quote and close, Order form, After.";
    const p = chatStablePromptV2(withFlow(NO_RECOMMEND), seller);
    expect(p).toContain(`The buyer asked to hear from Acme. ${map} The buyer leads:`);
    expect(p.replace(` ${map}`, "")).toBe(def);
    expect(chatStablePromptV2(withFlow(BOTH_OFF, { stages: { quote_close: { title: "Price and close" } } }), seller))
      .toContain("A sale usually goes: Open, Price and close, Order form, After.");
  });
});
