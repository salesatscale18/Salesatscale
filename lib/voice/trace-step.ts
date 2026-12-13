/**
 * The step a call's stage block names, as the turn record keeps it (lib/trace/types.ts TurnStep), for the per-line
 * trace of a realtime call (lib/voice/engine.ts, WP5). PURE: it only reads a text the engine already sent to the
 * model (the instructions' "## Stage now" block, or a tool result's own block); nothing here is ever sent.
 *
 * The block is read as lib/agent/core/stage.ts deriveStage writes it: the header's number gives the step (through the
 * call's steps, lib/voice/call-steps.ts), a "Paused:" line an open objection, a "Prices:" line other than "not yet"
 * that prices are open, and "Still missing for a quote:" what a quote still needs (unless the caller has the list).
 * The step's variant is not in the text and is left out. Null when the text has no stage header the steps know.
 */
import type { TurnStep } from "@/lib/trace/types";
import { stepLabelOf, stepOfHeader, type CallSteps } from "./call-steps";

const HEADER = /^## Stage now: /m;
const NEXT_HEADING = /\n#{1,3} /;

export function stepOfStageText(text: string, steps: CallSteps, o: { anchored?: boolean; missing?: readonly unknown[] | null } = {}): TurnStep | null {
  const step = stepOfHeader(text, steps, o.anchored ?? false);
  if (!step) return null;
  // The block alone: from its header to the next heading (instructions hold other sections after it).
  const from = text.slice(Math.max(0, text.search(HEADER)));
  const end = from.slice(1).search(NEXT_HEADING);
  const block = end < 0 ? from : from.slice(0, end + 1);
  const listed = /^Still missing for a quote: ([^\n]*?)\.?$/m.exec(block)?.[1]?.trim() ?? "";
  const missing = Array.isArray(o.missing)
    ? o.missing.map(String)
    : listed && listed !== "nothing" ? listed.split(", ").map((s) => s.trim()).filter(Boolean) : [];
  return {
    id: step.id, kind: step.kind, number: step.number, label: stepLabelOf(steps, step),
    paused: /^Paused: /m.test(block), pricesAllowed: /^Prices: (?!not yet)/m.test(block), missingForQuote: missing,
  };
}
