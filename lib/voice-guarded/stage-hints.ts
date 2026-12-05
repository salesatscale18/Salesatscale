/**
 * Call wiring v2 (test calls; CALL_WIRING_V2_FOR_BUYER_CALLS, lib/voice/settings.ts): what a quote needs, said
 * BEFORE the agent tries create_quote, in the stage block a call's tool result carries (the profile's `stageHints`,
 * after Classic's stage wording; never in the up-front instructions). Built from the quote-quantities guard's own
 * checks (lib/voice/quote-quantities.ts, read by the engine): stages 2 Understand, 3 Recommend and 4 Quote and close
 * (not while a quote waits for the team's approval).
 * - "Before create_quote: every quantity must be a number the buyer said or agreed to." Then, when the model already
 *   named items whose quantity is not grounded yet: "Not given yet: how many <items>. Ask that before you quote."
 * - For each item the catalog adds once per site (an installation): keep it, and do not offer to remove it unless
 *   the buyer asks (a test call offered to take the installation off).
 */
import type { QuoteNeeds } from "@/lib/voice/call-stage";
import { blockKind, type StepAt } from "@/lib/voice/call-steps";
import { BEFORE_QUOTE_KINDS, quoteFlowStage } from "./quote-flow";

/** A stage block of a step before the quote (by its kind: the default flow's stages 2-4), where what it needs is said. */
const beforeQuote = (block: string, at: StepAt) => {
  const kind = blockKind(block, at);
  return kind !== null && BEFORE_QUOTE_KINDS.includes(kind) && /^## Stage now: /m.test(block);
};
/** Quote and close while a quote waits for the team: nothing to quote. */
const HELD = /waits for the seller's approval/;

export const QUOTE_NEEDS_LINE = "Before create_quote: every quantity must be a number the buyer said or agreed to.";

const listOf = (items: readonly string[]) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The lines for what a quote needs (pure). */
export function quoteNeedsLines(n: QuoteNeeds): string[] {
  const lines = [n.notGiven.length ? `${QUOTE_NEEDS_LINE} Not given yet: how many ${listOf(n.notGiven)}. Ask that before you quote.` : QUOTE_NEEDS_LINE];
  for (const item of n.perSiteAdded) lines.push(`${capital(item)} is added automatically for each site: keep it; do not offer to remove it unless the buyer asks.`);
  return lines;
}

/**
 * The lines after a stage block of a step before the quote (Understand, Recommend, Quote and close: by the step's kind,
 * `at.kind`, else the header's number through `at.steps`); none otherwise (and no database read). A kind with no call
 * wording (lib/voice/call-steps.ts CALL_WORDED_KINDS) gets none.
 */
export async function guardedStageHints(block: string, needs: () => Promise<QuoteNeeds>, at: StepAt = {}): Promise<string[]> {
  if (!beforeQuote(block, at) || HELD.test(block)) return [];
  return quoteNeedsLines(await needs());
}

/**
 * The guarded profile's hook (VoiceProfile.stageForCall): the block with the quote flow's swaps
 * (lib/voice-guarded/quote-flow.ts), then its lines, then what a quote needs. `at`: the step's kind and the call's
 * steps (lib/voice/call-steps.ts StepAt); absent, the header read against the default flow.
 */
export async function guardedCallStage(block: string, needs: () => Promise<QuoteNeeds>, at: StepAt = {}): Promise<string> {
  const flow = quoteFlowStage(block, at);
  const lines = [...flow.lines, ...(await guardedStageHints(flow.block, needs, at))];
  return lines.length ? `${flow.block}\n${lines.join("\n")}` : flow.block;
}

/** The latest ready quote on a test call's stage block: its number and each line (item as the agent says it, quantity). */
export type LatestQuoteLines = { number: string; lines: readonly { item: string; qty: number }[] };

/**
 * One line of facts for the stage block (test calls; lib/voice/engine.ts callStage): the latest ready quote's lines,
 * so a smaller start ("just one site") is worked out from what was quoted, without asking again for a number the
 * buyer gave (live call, 1 Dec 2026: "three fridges in each site", then "How many fridges at this first location?").
 * Null when there is no line. Pure.
 */
export function latestQuoteLine(q: LatestQuoteLines | null): string | null {
  if (!q || !q.lines.length) return null;
  const lines = q.lines.map((l) => `${l.qty} × ${l.item}`).join(", ");
  return `Latest quote ${q.number}: ${lines}.`;
}
