/**
 * The lean stage swaps (lib/voice-guarded/lean-stage.ts LEAN_STAGE_SWAPS) on the text they really get: a lean call's
 * tool-result stage block AFTER the guarded profile's call wording (classicStageText), the quote flow, the described
 * example (describedStage) and the stage hints (guardedCallStage), as lib/voice/engine.ts callStage runs them; and the
 * stage block of the up-front instructions after the quote flow and the described examples (describedInstructions), as
 * loadGuardedInstructions runs them before leanCallInstructions. Pure; no model call.
 */
import { describe, expect, it } from "vitest";
import type { DealFieldValue, Playbook } from "@/db/schema";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { askedKey, PRICE_ASKED_KEY, RECOMMENDATION_CONFIRMED_KEY } from "@/lib/agent/core/facts";
import { deriveStage, NO_STAGE_FACTS, type StageInput } from "@/lib/agent/core/stage";
import { GUARDED_PROFILE } from "@/lib/voice-guarded/profile";
import { LEAN_STAGE_SWAPS, leanStage } from "@/lib/voice-guarded/lean-stage";
import { quoteFlowInstructions } from "@/lib/voice-guarded/quote-flow";
import { describedInstructions, STAGE_EXAMPLE_SWAPS } from "@/lib/voice-guarded/wording";
import { callStageText } from "@/lib/voice/call-stage";
import { DEFAULT_CALL_STEPS } from "@/lib/voice/call-steps";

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
async function toolResultBlock(patch: Partial<StageInput>, lean = true): Promise<string> {
  const st = stage(patch);
  const called = await GUARDED_PROFILE.stageForCall!(GUARDED_PROFILE.stageText(st.instruction), noNeeds, { kind: st.step.kind, steps: DEFAULT_CALL_STEPS });
  return callStageText(lean ? leanStage(called) : called, DEFAULT_CALL_STEPS);
}
/** The stage block of a lean call's up-front instructions (loadGuardedInstructions' order, then leanCallInstructions' leanStage). */
function instructionsBlock(patch: Partial<StageInput>, lean = true): string {
  const block = describedInstructions(quoteFlowInstructions(GUARDED_PROFILE.stageText(stage(patch).instruction)), pb);
  return lean ? leanStage(block) : block;
}

/** Quote and close, the recommendation confirmed, Number of sites asked twice and still missing. */
const ASKED_TWICE: Partial<StageInput> = { agentMessages: 3, fields: { [RECOMMENDATION_CONFIRMED_KEY]: said("yes"), ...askedTimes("sites", 2) } };
/** Understand, the price asked. */
const PRICE_ASKED: Partial<StageInput> = { fields: { [PRICE_ASKED_KEY]: said("yes") } };
/** Understand, nothing asked yet (the pitch-question rule, "Prices: not yet"). */
const UNDERSTAND: Partial<StageInput> = { fields: { ...askedTimes("current", 1) } };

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
    // "Prices: only from create_quote" is written only on tool results (quote-flow.ts quoteFlowStage, before a quote);
    // the instructions' stage block keeps the core's prices line, so that swap has nothing to find there.
    expect(silent).toEqual(["prices from the quote (instructions)"]);
  });
});
