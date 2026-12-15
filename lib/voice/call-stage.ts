/**
 * Call wiring v2 (test calls; buyer calls when CALL_WIRING_V2_FOR_BUYER_CALLS is on, lib/voice/settings.ts): the
 * current step on EVERY tool result of a guarded call, not only on update_deal_state's. Before, the model saw the
 * stage only at the start of the connection and in update_deal_state results, so after create_quote it acted on the
 * block it last saw ("4 Quote and close: call create_quote now") although the quote was made.
 *
 * - The block is the one update_deal_state gives (loadStageFacts + deriveStage, in the call's wording), derived by
 *   the engine after the tool ran (lib/voice/engine.ts callStage).
 * - Full block when the stage or what is still missing for a quote changed since the last block THIS model
 *   connection received (a reconnect starts with none), else one short line: `unchanged: <N> <title>`.
 * - update_deal_state keeps its own block (never a second one); it counts as delivered. On a test call (`ownShort`,
 *   the engine's test-call fixes) its block too becomes the short line when the key is the one the model last
 *   received (about 1k characters saved per save); buyer calls keep the whole block on every save.
 * - A result with a line to say (`say_this`: a ready quote's summary, a held quote's line; `say_exactly`: the held line as
 *   data on a test call; or `say_in_order`: a quote
 *   the model frames around fixed amount phrases) keeps its message first:
 *   when the block's "Do:" would have the agent say something now, the block is trimmed to its title and its
 *   "Moves on when" line, so the two never ask for different words.
 * - Not on end_call (the goodbye only), record_opt_out (the exact reply only) or hand_off_to_human (no more selling):
 *   their results ask for nothing but that.
 * Pure: the engine reads the database and decides when it applies.
 */

import { stageOf, withStageDefinitions, type ResolvedStage, type SalesStageId } from "@/lib/sales-core/stages";
import { withStepNumbers, type CallSteps } from "./call-steps";

/**
 * A text holding a stage block (instructions, a tool result's `stage`) with the call's steps (lib/voice/call-steps.ts:
 * the flow's steps that are on, with the stage definitions of lib/sales-core/stages.ts, resolved once per call): the
 * step's title after its number in the "## Stage now" header, a goal the company changed under it, the company's extra
 * questions before "Moves on when", and each sentence that names a stage number pointing at the call's steps
 * (withStepNumbers). Applied LAST, after every swap that reads the block's step (quote-flow, stage-hints, leanStage).
 * With the default flow and definitions: `text` itself, byte for byte.
 */
export function callStageText(text: string, steps: CallSteps): string {
  return withStepNumbers(withStageDefinitions(text, steps), steps);
}

/**
 * The six stages' label by stage id ("4 Quote and close", or the company's title with the stage's number): the default
 * flow's numbers only. A call reads the label of the step it is in from its steps (lib/voice/call-steps.ts
 * stepLabelOf, by StageResult.step).
 */
export function stageLabel(stages: readonly ResolvedStage[], id: SalesStageId): string {
  return stageOf(id, stages).label;
}

/** Tools whose result asks for one fixed thing: no stage block on them. */
export const STAGE_SKIP_TOOLS: ReadonlySet<string> = new Set(["end_call", "record_opt_out", "hand_off_to_human", "switch_language"]);

const TITLE = /## Stage now: ([^\n]+)/;
const MISSING = /Still missing for a quote: ([^\n]*)/;

/** The stage title of a block ("5 Order form"), or null when it has none. */
export function stageTitleOf(block: string): string | null {
  return TITLE.exec(block)?.[1]?.trim() ?? null;
}

/** The quote-needs line a profile adds (lib/voice-guarded/stage-hints.ts): what is not grounded yet is part of what is missing. */
const QUOTE_NEEDS = /^Before create_quote: [^\n]*$/m;

/**
 * What makes two blocks different for the model: the title and what is still missing for a quote (as stageKey), with
 * the quantities not given yet when the block says them.
 */
export function callStageKey(block: string): string {
  const missing = MISSING.exec(block)?.[1]?.trim() ?? "";
  const needs = QUOTE_NEEDS.exec(block)?.[0] ?? "";
  const quote = LATEST_QUOTE.exec(block)?.[0] ?? "";
  return `${stageTitleOf(block) ?? block}|${missing}${needs ? `|${needs}` : ""}${quote ? `|${quote}` : ""}`;
}

/** The latest quote's lines a test call's block carries (lib/voice-guarded/stage-hints.ts latestQuoteLine): a new quote is a new block. */
const LATEST_QUOTE = /^Latest quote [^\n]*$/m;

/**
 * What a quote still needs on this call (call wiring v2), from the quote-quantities guard's own checks: `known`, the
 * model named items for a quote; `notGiven`, those (not tied to sites) whose quantity the buyer has not given or
 * agreed to; `perSiteAdded`, the items the catalog adds once per site. Names as the agent says them.
 */
export type QuoteNeeds = { known: boolean; notGiven: string[]; perSiteAdded: string[] };

/** A "Do:" that asks the agent to say something now (it would compete with `say_this`). */
const SPEAK_NOW = /^Do: (tell|say|answer|recommend|react|this is your first)/m;

/** Whether the block's "Do:" asks for words of its own, next to a result that gives the words to say. */
export function conflictsWithSayThis(block: string): boolean {
  return SPEAK_NOW.test(block);
}

/** The block cut to its title and its "Moves on when" line. */
export function trimmedStage(block: string): string {
  const lines = block.split("\n");
  return lines.filter((l, i) => i === 0 || l.startsWith("Moves on when:")).join("\n");
}

/** The short form of a block the model already has. */
export const unchangedStage = (title: string) => `unchanged: ${title}`;

/**
 * The result with its stage, and the key it delivers. `own`: the tool already carries this block (update_deal_state).
 * `ownShort`: that own block is shortened like any other when the model already has it (test calls only).
 * `last`: the key this model connection last received (null: none). `trimmed`: the block went out cut to its title
 * (next to words to say), so the model does not have it whole: the engine does not count it as received.
 */
export function callStageResult(o: { forModel: Record<string, unknown>; block: string; title: string | null; own: boolean; ownShort?: boolean; last: string | null }): { forModel: Record<string, unknown>; key: string; trimmed: boolean } {
  const key = callStageKey(o.block);
  const title = o.title ?? stageTitleOf(o.block) ?? "";
  if (o.own) return { forModel: o.ownShort && key === o.last ? { ...o.forModel, stage: unchangedStage(title) } : o.forModel, key, trimmed: false };
  if (key === o.last) return { forModel: { ...o.forModel, stage: unchangedStage(title) }, key, trimmed: false };
  // A ready quote framed by the model (say_in_order, no say_this: W1 audio output, W3 text output; results as data, 1 Dec
  // 2026) and a line to say as data (say_exactly: a held quote, test calls) give the words just the same; so does a
  // lean call's quote presented by the text (price_logic, 15 Dec 2026: lib/voice-guarded/present-price.ts).
  const presented = !!o.forModel.price_logic && typeof o.forModel.price_logic === "object";
  const saying = typeof o.forModel.say_this === "string" || typeof o.forModel.say_exactly === "string" || Array.isArray(o.forModel.say_exactly) || Array.isArray(o.forModel.say_in_order) || presented;
  const trimmed = saying && conflictsWithSayThis(o.block);
  return { forModel: { ...o.forModel, stage: trimmed ? trimmedStage(o.block) : o.block }, key, trimmed };
}
