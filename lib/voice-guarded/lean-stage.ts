/**
 * The stage wording of a lean test call (lib/voice-guarded/lean.ts), in a module of its own with no heavy imports:
 * the engine (lib/voice/engine.ts) words the stage of a lean call's tool results with it too.
 */
import type { UnitPricesWhen } from "@/lib/sales-core/price-ask";

/** A sentence in its lean call form. `find` is literal unless it is a RegExp. */
export type LeanSwap = { readonly label: string; readonly find: string | RegExp; readonly to: string };

/**
 * The stage block of a lean call (pure; the tail's and, on a lean call, every tool result's: lib/voice/engine.ts),
 * worded for the shared price rules: a price question goes through update_deal_state's result (no "no number before
 * the quote" against price_asked_again), no quote on an assumption (audit C3: the unit prices take its place), and the
 * pitch-question rule said once (the deal-state fields line has it).
 *
 * Flow engine (phase 2): these are generic call swaps, keyed on SENTENCES, never on a step's title or number. Each
 * sentence is written by one step kind's wording (lib/agent/core/stage.ts stageLines, then the quote flow's swaps), so
 * a swap applies wherever its sentence is, whatever the step's place or name; a step kind with no call wording
 * (explore_needs, size_solution, qualify, present, book_meeting, next_step, custom) writes none of them, and its block
 * passes through unchanged. The step-specific swaps are keyed on the step's kind (quote-flow.ts, stage-hints.ts).
 */
export const LEAN_STAGE_SWAPS: readonly LeanSwap[] = [
  { label: "prices not yet", find: /^Prices: not yet\. [^\n]*$/m, to: "Prices: not yet. A price question: update_deal_state with price_asked true, then as its result says." },
  { label: "prices from the quote", find: "Prices: only from create_quote. State no price and no total before the quote is made.", to: "Prices: totals only from create_quote; before it, only the unit prices update_deal_state gives after a second price question." },
  { label: "price asked do", find: /^Do: give no number yet: [^\n]*$/m, to: "Do: as \"Price before the quote\" says: ask only what the quote still needs, or call create_quote." },
  { label: "pitch question", find: / A question that helps the pitch is asked once, without insisting\.[^\n]*? Drop it when the buyer shows a buying signal\./, to: "" },
  // The close is in either form: the core's example (`, e.g. "…"`), or the description a call's stage block has by the
  // time leanStage runs (lib/voice-guarded/wording.ts STAGE_EXAMPLE_SWAPS, applied first by describedStage on tool
  // results and by describedInstructions up front; tests/unit/voice-lean-stage-order.test.ts pins both).
  {
    label: "assumption",
    find: /quote on an assumption for ([^\n]+?) \(create_quote with assumed\) and say it in the close(?:, e\.g\. "[^"\n]*"|: the value you assumed, and that they can tell you if it is different)/,
    to: "do not ask again for $1",
  },
  { label: "assumption asked", find: /; quote on a stated assumption\)/g, to: ")" },
  { label: "never hold", find: " Never hold the quote back for a question the buyer skipped twice.", to: "" },
];

/**
 * LEAN_STAGE_SWAPS for the call's `unit_prices_when` (lib/sales-core settings; absent: `second_ask`, LEAN_STAGE_SWAPS):
 * the stage lines that say when unit prices come are generated from it.
 */
export function leanStageSwaps(when?: UnitPricesWhen): readonly LeanSwap[] {
  const to = STAGE_BY_WHEN[when ?? "second_ask"];
  if (!to) return LEAN_STAGE_SWAPS;
  return LEAN_STAGE_SWAPS.map((s) => (to[s.label] !== undefined ? { ...s, to: to[s.label]! } : s));
}

/** The stage lines `unit_prices_when` words differently from the default (by swap label). */
const STAGE_BY_WHEN: Partial<Record<UnitPricesWhen, Readonly<Record<string, string>>>> = {
  up_front: {
    "prices from the quote": "Prices: totals only from create_quote; before it, only the unit prices update_deal_state gives for a price question.",
    "price asked do": "Do: as \"Price before the quote\" says: the unit prices update_deal_state gives, then ask only what the quote still needs; or call create_quote.",
  },
  // No unit prices before the quote: the stage's own line stands as it is.
  with_quote_only: {
    "prices from the quote": "Prices: only from create_quote. State no price and no total before the quote is made.",
  },
};

/**
 * A stage block (or any text holding one) worded for a lean call (pure; a swap that finds nothing changes nothing).
 * `when`: the call's `unit_prices_when` (absent: the default).
 */
export function leanStage(text: string, when?: UnitPricesWhen): string {
  let out = text;
  for (const s of leanStageSwaps(when)) out = typeof s.find === "string" ? out.split(s.find).join(s.to) : out.replace(s.find, s.to);
  return out;
}
