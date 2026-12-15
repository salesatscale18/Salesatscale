/**
 * The lean stage swaps (lib/voice-guarded/lean-stage.ts LEAN_STAGE_SWAPS) on the text they really get: a lean call's
 * tool-result stage block AFTER the guarded profile's call wording (classicStageText), the quote flow, the described
 * example (describedStage) and the stage hints (guardedCallStage), as lib/voice/engine.ts callStage runs them; and the
 * stage block of the up-front instructions after the quote flow and the described examples (describedInstructions), as
 * loadGuardedInstructions runs them before leanCallInstructions (on the first connection and on a reconnect alike). Both
 * blocks say the same prices line at every step, for each `unit_prices_when` (quote-flow.ts beforeQuotePrices on both;
 * a real reconnect: tests/integration/voice-lean-buyers.test.ts). Pure; no model call.
 */
import { describe, expect, it } from "vitest";
import type { DealFieldValue, Playbook } from "@/db/schema";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { askedKey, PRICE_ASKED_KEY, RECOMMENDATION_CONFIRMED_KEY } from "@/lib/agent/core/facts";
import { deriveStage, NO_STAGE_FACTS, type StageInput } from "@/lib/agent/core/stage";
import { GUARDED_PROFILE } from "@/lib/voice-guarded/profile";
import { LEAN_STAGE_SWAPS, leanStage } from "@/lib/voice-guarded/lean-stage";
import type { UnitPricesWhen } from "@/lib/sales-core/price-ask";
import { PRICES_ALLOWED_LINE, QUOTE_STRAIGHT_LINE, quoteFlowInstructions, RECOMMEND_LINE } from "@/lib/voice-guarded/quote-flow";
import { QUOTE_NEEDS_LINE } from "@/lib/voice-guarded/stage-hints";
import { describedInstructions, STAGE_EXAMPLE_SWAPS } from "@/lib/voice-guarded/wording";
import { callStageText } from "@/lib/voice/call-stage";
import { callStepsOf, DEFAULT_CALL_STEPS } from "@/lib/voice/call-steps";
import { SALES_STAGE_IDS } from "@/lib/sales-core";

const at = "2026-11-17T10:00:00.000Z";
const said = (value: string): DealFieldValue => ({ value, provenance: "buyer", updatedAt: at });
const askedTimes = (key: string, n: number) => ({ [askedKey(key)]: { value: String(n), provenance: "inferred", updatedAt: at } as DealFieldValue });
const pb: Playbook = {
  ...defaultPlaybook("Polar", 500),
  fields: [
    { key: "sites", label: "Number of sites", stage: "before_quote" },
    { key: "current", label: "How they check today", stage: "optional" },
  ],
};
const stage = (patch: Partial<StageInput>) => deriveStage({ ...NO_STAGE_FACTS, playbook: pb, fields: {}, agentMessages: 2, ...patch });
const noNeeds = async () => ({ known: false, notGiven: [], perSiteAdded: [] });

/** A lean call's tool-result stage block, as lib/voice/engine.ts callStage builds it (no latest quote line). */
async function toolResultBlock(patch: Partial<StageInput>, lean = true, when?: UnitPricesWhen): Promise<string> {
  const st = stage(patch);
  const called = await GUARDED_PROFILE.stageForCall!(GUARDED_PROFILE.stageText(st.instruction), noNeeds, { kind: st.step.kind, steps: DEFAULT_CALL_STEPS });
  return callStageText(lean ? leanStage(called, when) : called, DEFAULT_CALL_STEPS);
}
/** The stage block of a lean call's up-front instructions (loadGuardedInstructions' order, then leanCallInstructions' leanStage). */
function instructionsBlock(patch: Partial<StageInput>, lean = true, when?: UnitPricesWhen): string {
  const block = describedInstructions(quoteFlowInstructions(GUARDED_PROFILE.stageText(stage(patch).instruction)), pb);
  return lean ? leanStage(block, when) : block;
}
/** The lines only a tool result's stage block has: the quote flow's lines and what a quote needs (stage-hints.ts). */
const toolResultOnly = (l: string) => l === RECOMMEND_LINE || l === QUOTE_STRAIGHT_LINE || l.startsWith(QUOTE_NEEDS_LINE);
const pricesLines = (block: string) => block.split("\n").filter((l) => l.startsWith("Prices: "));

/** Quote and close, the recommendation confirmed, Number of sites asked twice and still missing. */
const ASKED_TWICE: Partial<StageInput> = { agentMessages: 3, fields: { [RECOMMENDATION_CONFIRMED_KEY]: said("yes"), ...askedTimes("sites", 2) } };
/** Understand, the price asked. */
const PRICE_ASKED: Partial<StageInput> = { fields: { [PRICE_ASKED_KEY]: said("yes") } };
/** Understand, nothing asked yet (the pitch-question rule, "Prices: not yet"). */
const UNDERSTAND: Partial<StageInput> = { fields: { ...askedTimes("current", 1) } };
const CONFIRMED = { sites: said("3"), [RECOMMENDATION_CONFIRMED_KEY]: said("yes") };

/** One scenario per step a call words (Open, Understand, Recommend, Quote and close, Order form), with and without a price question. */
const STEPS: Record<string, Partial<StageInput>> = {
  "open": { agentMessages: 0 },
  "open, price asked": { agentMessages: 0, fields: { [PRICE_ASKED_KEY]: said("yes") } },
  "understand": UNDERSTAND,
  "understand, price asked": PRICE_ASKED,
  "recommend": { agentMessages: 3, fields: { sites: said("3") } },
  "recommend, price asked": { agentMessages: 3, fields: { sites: said("3"), [PRICE_ASKED_KEY]: said("yes") } },
  "quote, a field asked twice": ASKED_TWICE,
  "quote, nothing missing": { agentMessages: 3, fields: CONFIRMED },
  "quote waiting for approval": { agentMessages: 3, quote: "awaiting_approval", fields: CONFIRMED },
  "order form": { agentMessages: 3, quote: "ready", fields: CONFIRMED },
};
/** The prices line a lean call's block says before a quote with prices open, by `unit_prices_when`. */
const LEAN_FROM_QUOTE: Record<UnitPricesWhen, string> = {
  second_ask: "Prices: totals only from create_quote; before it, only the unit prices update_deal_state gives after a second price question.",
  up_front: "Prices: totals only from create_quote; before it, only the unit prices update_deal_state gives for a price question.",
  with_quote_only: "Prices: only from create_quote. State no price and no total before the quote is made.",
};

/** For each lean stage swap: a scenario whose stage block carries the swap's sentence. */
const SCENARIO_OF: Record<string, Partial<StageInput>> = {
  "prices not yet": UNDERSTAND,
  "prices from the quote": ASKED_TWICE,
  "price asked do": PRICE_ASKED,
  "pitch question": UNDERSTAND,
  assumption: ASKED_TWICE,
  "assumption asked": ASKED_TWICE,
  "never hold": ASKED_TWICE,
};

const matches = (text: string, find: string | RegExp) => (typeof find === "string" ? text.includes(find) : new RegExp(find.source, find.flags.replace("g", "")).test(text));

describe("lean stage swaps after the call wording (tool results and instructions)", () => {
  it("a before-quote field asked twice: the lean sentence, no quote on an assumption, no `assumed`", async () => {
    const lean = "Do: do not ask again for Number of sites. As soon as nothing is left to ask, call create_quote.";
    for (const block of [await toolResultBlock(ASKED_TWICE), instructionsBlock(ASKED_TWICE)]) {
      expect(block).toContain(lean);
      expect(block).not.toContain("assumption");
      expect(block).not.toContain("assumed");
      expect(block).toContain("Asked and not answered: Number of sites (asked twice; needed for the quote: do not ask again).");
    }
    // The tool result's block, whole (the default flow).
    expect(await toolResultBlock(ASKED_TWICE)).toBe([
      "## Stage now: 4 Quote and close",
      "The buyer confirmed the recommendation.",
      lean,
      "With the quote, close in the same turn: say the total once, say the quote is in the chat, then offer to send the order form now, with the delivery phrase from the result.",
      "Moves on when: the quote is sent.",
      "Still missing for a quote: Number of sites.",
      "Asked and not answered: Number of sites (asked twice; needed for the quote: do not ask again).",
      "Prices: totals only from create_quote; before it, only the unit prices update_deal_state gives after a second price question.",
      "Then call create_quote. Do not call check_fit first: create_quote checks the fit itself. Save new facts with update_deal_state in the same step.",
      "Before create_quote: every quantity must be a number the buyer said or agreed to.",
    ].join("\n"));
  });

  it("the lean assumption swap matches the described close (wording.ts STAGE_EXAMPLE_SWAPS) as well as the raw one", () => {
    const swap = LEAN_STAGE_SWAPS.find((s) => s.label === "assumption")!;
    const raw = `then quote on an assumption for Number of sites (create_quote with assumed) ${STAGE_EXAMPLE_SWAPS[0].from}. As soon`;
    const described = `then quote on an assumption for Number of sites (create_quote with assumed) ${STAGE_EXAMPLE_SWAPS[0].to}. As soon`;
    expect(leanStage(raw)).toBe("then do not ask again for Number of sites. As soon");
    expect(leanStage(described)).toBe(leanStage(raw));
    expect(matches(described, swap.find)).toBe(true);
  });

  it("every lean stage swap finds its sentence in the tool-result block and in the instructions' block", async () => {
    expect(Object.keys(SCENARIO_OF).sort()).toEqual(LEAN_STAGE_SWAPS.map((s) => s.label).sort());
    const silent: string[] = [];
    for (const s of LEAN_STAGE_SWAPS) {
      const scenario = SCENARIO_OF[s.label]!;
      for (const [where, block] of [["tool result", await toolResultBlock(scenario, false)], ["instructions", instructionsBlock(scenario, false)]] as const) {
        if (!matches(block, s.find)) silent.push(`${s.label} (${where})`);
      }
    }
    // "Prices: only from create_quote" is written on both (quote-flow.ts beforeQuotePrices, before a quote).
    expect(silent).toEqual([]);
  });

  it("the Quote step before a quote: the instructions' block says the tool result's prices line, not \"Prices: allowed\"", () => {
    expect(instructionsBlock(ASKED_TWICE)).toBe([
      "## Stage now: 4 Quote and close",
      "The buyer confirmed the recommendation.",
      "Do: do not ask again for Number of sites. As soon as nothing is left to ask, call create_quote.",
      "With the quote, close in the same turn: say the total once, say the quote is in the chat, then offer to send the order form now, with the delivery phrase from the result.",
      "Moves on when: the quote is sent.",
      "Still missing for a quote: Number of sites.",
      "Asked and not answered: Number of sites (asked twice; needed for the quote: do not ask again).",
      LEAN_FROM_QUOTE.second_ask,
    ].join("\n"));
    expect(instructionsBlock(ASKED_TWICE)).not.toContain(PRICES_ALLOWED_LINE);
  });

  it("every step, each unit_prices_when: the instructions' block is the tool result's but for the lines only a tool result adds", async () => {
    for (const when of [undefined, "second_ask", "up_front", "with_quote_only"] as const) {
      for (const [name, scenario] of Object.entries(STEPS)) {
        const result = await toolResultBlock(scenario, true, when);
        const upFront = instructionsBlock(scenario, true, when);
        expect(pricesLines(upFront), `${name} (${when})`).toEqual(pricesLines(result));
        expect(upFront.split("\n"), `${name} (${when})`).toEqual(result.split("\n").filter((l) => !toolResultOnly(l)));
      }
      // Before a quote with prices open: the lean "from the quote" line for that setting, on both.
      for (const name of ["open, price asked", "understand, price asked", "recommend, price asked", "quote, a field asked twice", "quote, nothing missing"]) {
        expect(pricesLines(instructionsBlock(STEPS[name]!, true, when)), `${name} (${when})`).toEqual([LEAN_FROM_QUOTE[when ?? "second_ask"]]);
      }
    }
    // with_quote_only names no unit prices; a quote waiting for approval and the Order form keep their own lines.
    expect(instructionsBlock(ASKED_TWICE, true, "with_quote_only")).not.toContain("unit prices");
    expect(pricesLines(instructionsBlock(STEPS["quote waiting for approval"]!))).toEqual([PRICES_ALLOWED_LINE]);
    expect(pricesLines(instructionsBlock(STEPS["order form"]!))[0]).toMatch(/^Prices: state a price only from the quote result/);
  });

  it("Open, the price asked before any agent line (no quote): the setting's before-quote line on both, Understand off too", async () => {
    const noUnderstand = { ...pb, flow: { v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...(id === "understand" ? { on: false } : {}) })) } } as Playbook;
    for (const playbook of [pb, noUnderstand]) {
      const steps = callStepsOf(playbook);
      expect(steps.some((x) => x.kind === "understand")).toBe(playbook === pb);
      const st = deriveStage({ ...NO_STAGE_FACTS, playbook, fields: { [PRICE_ASKED_KEY]: said("yes") }, agentMessages: 0 });
      expect(st.step.kind).toBe("open");
      expect(pricesLines(st.instruction)).toEqual([PRICES_ALLOWED_LINE]);
      for (const when of ["second_ask", "up_front", "with_quote_only"] as const) {
        // The tool result (the engine's kind; update_deal_state's own block: read by its header) and the instructions.
        for (const kind of [st.step.kind, null]) {
          const called = await GUARDED_PROFILE.stageForCall!(GUARDED_PROFILE.stageText(st.instruction), noNeeds, { kind, steps });
          expect(pricesLines(callStageText(leanStage(called, when), steps)), `${when} ${kind}`).toEqual([LEAN_FROM_QUOTE[when]]);
          // Open gets the prices line only: no quote-flow line, nothing on what a quote needs.
          expect(called.split("\n").filter(toolResultOnly)).toEqual([]);
        }
        const upFront = leanStage(describedInstructions(quoteFlowInstructions(GUARDED_PROFILE.stageText(st.instruction), steps), playbook), when);
        expect(pricesLines(upFront), when).toEqual([LEAN_FROM_QUOTE[when]]);
      }
    }
  });

  it("a reconnect's instructions (the stage block, then the conversation so far): only the stage block's prices line changes", () => {
    const block = GUARDED_PROFILE.stageText(stage(ASKED_TWICE).instruction);
    // Text around the block that says "Prices: allowed" or names a held quote is not the stage block: left as it is.
    const head = `## Core\nA quote with a special discount waits for the seller's approval.\n${PRICES_ALLOWED_LINE}\n`;
    const history = `\n\n## Conversation so far\nBuyer: how much?\n${PRICES_ALLOWED_LINE}`;
    const reconnect = leanStage(describedInstructions(quoteFlowInstructions(`${head}${block}${history}`), pb));
    expect(reconnect).toBe(`${head}${instructionsBlock(ASKED_TWICE)}${history}`);
  });
});
