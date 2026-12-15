/**
 * Call wiring v2 (test calls; CALL_WIRING_V2_FOR_BUYER_CALLS, lib/voice/settings.ts), owner, 27 Nov 2026: the quote
 * flow on a call. Recommend first; prices come only from the quote; straight to create_quote (it checks the fit
 * itself), with new facts saved in the same step. A buyer who asks the price before a quote exists gets no number:
 * the agent says in one short sentence that it will give the exact price in a moment, asks the one thing still
 * missing (or confirms the set), then quotes.
 *
 * Nothing here edits lib/agent or lib/voice-classic: the guarded profile swaps whole sentences in ITS OWN output (the
 * call-worded stage block of a tool result, and the guarded up-front instructions of a test call). A sentence that is
 * not there (another playbook, another version of the text) is simply not swapped; tests pin that every swap applies
 * to the golden inputs. Buyer calls get none of it while the constant is off.
 */
import { RESULT_CONTRACT_PILOT } from "@/lib/voice/settings";
import { blockKind, type CallSteps, type StepAt } from "@/lib/voice/call-steps";
import type { StepKind } from "@/lib/sales-core/flow";
import { plainPausedLine } from "./objection-card";
import { describedStage } from "./wording";

export type Swap = { readonly from: string; readonly to: string };

/** "Say you will give the exact price in a moment" (the words the owner asked for), shared by the swaps below. */
const PRICE_IN_A_MOMENT = "give no number before the quote: say in one short sentence that you will give the exact price in a moment, ask the one thing still missing (or confirm the set), then call create_quote";

/** Sentences of the stage block (call wording, lib/agent/core/stage.ts through classicStageText) swapped on a call. */
export const STAGE_SWAPS: readonly Swap[] = [
  {
    // 2 Understand, price asked.
    from: "Do: answer the price now with a number or range from search_catalog, say in a few words what it depends on, then ask only what the quote cannot be made without.",
    to: "Do: give no number yet: say in one short sentence that you will give the exact price in a moment, then ask only the one thing the quote still cannot be made without (or confirm the set), then call create_quote.",
  },
  {
    // "Prices: not yet" (stages 1-3, and the instructions' own stage block).
    from: "If the buyer asks the price, call update_deal_state with price_asked true, then answer with a number or range from search_catalog.",
    to: `If the buyer asks the price, call update_deal_state with price_asked true and ${PRICE_IN_A_MOMENT}.`,
  },
  {
    // 4 Quote and close, nothing missing.
    from: "Do: call create_quote now (check_fit first).",
    to: "Do: call create_quote now. Do not call check_fit first: create_quote checks the fit itself. Save new facts with update_deal_state in the same step.",
  },
];

/** The prices line before a quote exists (stages 2-4): prices only from the quote. */
export const PRICES_ALLOWED_LINE = "Prices: allowed. Take every number from the tools.";
export const PRICES_FROM_QUOTE_LINE = "Prices: only from create_quote. State no price and no total before the quote is made.";

/**
 * The prices line once a quote exists (5 Order form), C2 (owner's live call, 28 Nov 2026: asked "how much is each
 * sensor?", the agent said it could not break down per unit costs, since search_catalog gives no prices on a call).
 */
export const PRICES_AFTER_QUOTE_LINE = "Prices: state a price only from the quote result: each item's price as lines_spoken gives it, the totals as say_in_order gives them, or an offer from check_offer. Never work a price out yourself.";
/**
 * The same line with the result contract pilot on (the quote's fields are facts.lines and say.totals there; say.totals
 * since 15 Dec 2026, when a lean call's quote is presented by the text: lib/voice-guarded/present-price.ts).
 */
export const PRICES_AFTER_QUOTE_LINE_CONTRACT = "Prices: state a price only from the quote result: each item's price as its facts.lines give it, the totals as its say.totals give them, or an offer from check_offer. Never work a price out yourself.";
/** The prices line once a quote exists, by the result contract pilot (RESULT_CONTRACT_PILOT; test calls only reach here). */
export const pricesAfterQuoteLine = (pilot: boolean = RESULT_CONTRACT_PILOT) => (pilot ? PRICES_AFTER_QUOTE_LINE_CONTRACT : PRICES_AFTER_QUOTE_LINE);

/**
 * The Order form block's prices line, swapped (pure; any other block as it is). Which block it is comes from the step's
 * kind (`at.kind`, or the header's number through `at.steps`: the default flow's "5 Order form"), never its title.
 */
export function orderFormPrices(block: string, at: StepAt = {}): string {
  if (blockKind(block, at) !== "order_form") return block;
  // Only inside the Order form block (the instructions hold other text around it).
  return inStageBlock(block, (stage) => swapPricesLine(stage, pricesAfterQuoteLine()));
}

/** `fn` applied to the stage block only (from "## Stage now: " to the next "## " header); text with none: as it is. */
function inStageBlock(text: string, fn: (stage: string) => string): string {
  const at = text.search(/^## Stage now: /m);
  if (at < 0) return text;
  const end = text.indexOf("\n## ", at + 1);
  const stage = text.slice(at, end < 0 ? undefined : end);
  return `${text.slice(0, at)}${fn(stage)}${end < 0 ? "" : text.slice(end)}`;
}

/** The core's "Prices: allowed" line of a stage block replaced by `to` (pure). */
const swapPricesLine = (stage: string, to: string) => stage.split("\n").map((l) => (l === PRICES_ALLOWED_LINE ? to : l)).join("\n");

/** Added to the 3 Recommend block on a call. */
export const RECOMMEND_LINE = "Present one set in plain words, no prices, and ask if it fits. You have no prices yet.";
/** Added to a 4 Quote and close block that still asks for something first (its Do line has no "call create_quote now"). */
export const QUOTE_STRAIGHT_LINE = "Then call create_quote. Do not call check_fit first: create_quote checks the fit itself. Save new facts with update_deal_state in the same step.";

/** Sentences of the guarded up-front instructions swapped on a test call (the stage swaps apply there too). */
export const INSTRUCTION_SWAPS: readonly Swap[] = [
  {
    // GPT tool rules (lib/voice-guarded/instructions.ts GPT_TOOL_RULES).
    from: "- Order: call dependent tools in order: first save the details with update_deal_state, then check_fit, then create_quote.",
    to: "- Order: call dependent tools in order: first save the details with update_deal_state, then create_quote (it checks the fit itself: no check_fit before it).",
  },
  {
    // Core design, "4. Quote and close".
    from: "call update_deal_state with recommendation_confirmed true, then check_fit and create_quote, all in the same turn.",
    to: "call update_deal_state with recommendation_confirmed true and create_quote, in the same turn (create_quote checks the fit itself: no check_fit before it).",
  },
  {
    // "The buyer asks the price early".
    from: "call update_deal_state with price_asked true, then answer at once in one or two plain sentences: the total for what they described, or the entry price and what it depends on, from search_catalog. Before the quantities are known, word it as a \"from\" price (for example \"from <price> per <unit>\"). No list of items. Then carry on.",
    to: `call update_deal_state with price_asked true and ${PRICE_IN_A_MOMENT}. No list of items.`,
  },
  {
    from: "- Before recommending products, look them up with search_catalog; check combinations with check_fit before quoting.",
    to: "- Before recommending products, look them up with search_catalog (it gives no prices on a call); create_quote checks combinations itself.",
  },
  {
    from: "Never state a price, total or discount you did not get from search_catalog, check_fit, check_offer or create_quote.",
    to: "On a call, state a price, total or discount only from create_quote or check_offer, never before the quote is made.",
  },
  {
    // The card "Price asked early".
    from: "Do: 1) Answer at once with a real number or range, in one or two plain sentences, no list. 2) Say in a few words what it depends on. 3) Ask the one question that makes it exact.",
    to: "Do: 1) Give no number before the quote: say in one short sentence that you will give the exact price in a moment. 2) Ask the one question that makes it exact (or confirm the set). 3) Then call create_quote.",
  },
  {
    from: "Example: \"It starts at <price>, and the total depends on <what drives it>. How many <units> do you need?\"",
    to: "Example: \"I'll give you the exact price in a moment. How many <units> do you need?\"",
  },
];

/** Applies each swap whose sentence is there (every occurrence). */
export function applySwaps(text: string, swaps: readonly Swap[]): string {
  let out = text;
  for (const s of swaps) if (out.includes(s.from)) out = out.split(s.from).join(s.to);
  return out;
}

/** The swaps that would apply to this text (tests: every one on the golden inputs). */
export const swapsFound = (text: string, swaps: readonly Swap[]) => swaps.filter((s) => text.includes(s.from));

/**
 * The up-front instructions of a test call (call wiring v2): the instruction and stage swaps, and the stage block's
 * prices line as a tool result's stage block has it (the Order form's, and before a quote beforeQuotePrices'). `steps`:
 * the call's steps (lib/voice/call-steps.ts), to read which step the instructions' stage block is for (absent: the
 * default flow).
 */
export function quoteFlowInstructions(instructions: string, steps?: CallSteps): string {
  return plainPausedLine(beforeQuotePrices(orderFormPrices(applySwaps(applySwaps(instructions, INSTRUCTION_SWAPS), STAGE_SWAPS), { steps }), { steps }));
}

/**
 * The step kinds before a quote exists whose blocks take prices only from the quote and what a quote needs (the default
 * flow's stages 2-4). Keyed on the step's kind, never its title.
 */
export const BEFORE_QUOTE_KINDS: readonly StepKind[] = ["understand", "recommend", "quote_close"];

/**
 * The step kinds whose stage block takes the before-quote prices line (beforeQuotePrices): BEFORE_QUOTE_KINDS and the
 * Open step. Open's block has "Prices: allowed" only when the buyer asked the price before any agent line (owner, 15
 * Dec 2026: it contradicted update_deal_state's "ask for …"), and never with a quote: every valid flow has the Quote,
 * Order form and After steps on (lib/sales-core/flow.ts, the paid_on_call outcome), so a ready quote puts the
 * conversation in Order form and a held one in Quote and close. Prices only, not what a quote needs (stage-hints.ts
 * reads BEFORE_QUOTE_KINDS).
 */
const PRICES_FROM_QUOTE_KINDS: readonly StepKind[] = ["open", ...BEFORE_QUOTE_KINDS];

const HELD = /waits for the seller's approval/;

/** Whether a stage block (its own text) is for a step before a quote exists, by its kind, and no quote waits for approval. */
const beforeQuoteStep = (stage: string, kind: StepKind | null) => kind !== null && PRICES_FROM_QUOTE_KINDS.includes(kind) && !HELD.test(stage);

/**
 * Before a quote exists (the Open, Understand, Recommend and Quote and close steps, not while one waits for approval): the
 * stage block's "Prices: allowed" line becomes PRICES_FROM_QUOTE_LINE (pure). The one source of that line for both a
 * tool result's stage block (quoteFlowStage) and the up-front instructions' (quoteFlowInstructions; only inside the
 * stage block, read by its header through `at.steps`), so the two say the same; a lean call then words it for the
 * call's `unit_prices_when` (lib/voice-guarded/lean-stage.ts, "prices from the quote") on both.
 */
export function beforeQuotePrices(text: string, at: StepAt = {}): string {
  return inStageBlock(text, (stage) => (beforeQuoteStep(stage, blockKind(stage, at, true)) ? swapPricesLine(stage, PRICES_FROM_QUOTE_LINE) : stage));
}

/**
 * A call-worded stage block on a tool result (call wiring v2): the stage swaps; before a quote exists (the Open, Understand,
 * Recommend and Quote and close steps, not while one waits for approval) prices only from the quote; Recommend: present
 * one set, no prices; Quote and close: straight to create_quote. Returns the block and the lines to add after it.
 *
 * Which step the block is for comes from its KIND (`at.kind`: StageResult.step.kind, given by the engine; else the
 * header's number, which must start the block, through `at.steps`, the call's steps; neither: the default flow), never
 * from its title, so a renumbered or renamed step keeps its swaps. A kind with no call wording here (explore_needs,
 * size_solution, qualify, present, book_meeting, next_step, custom; lib/voice/call-steps.ts CALL_WORDED_KINDS) gets no
 * step-specific swap and no line: its block passes through with only the generic call swaps (the sentence swaps, the
 * plain "Paused" line, the described example), which change only sentences that are there.
 */
export function quoteFlowStage(block: string, at: StepAt = {}): { block: string; lines: string[] } {
  const kind = blockKind(block, at, true);
  // W2: the stage block's example as a description (lib/voice-guarded/wording.ts).
  let out = describedStage(plainPausedLine(orderFormPrices(applySwaps(block, STAGE_SWAPS), { kind, steps: at.steps })));
  const beforeQuote = beforeQuoteStep(block, kind);
  if (beforeQuote) out = swapPricesLine(out, PRICES_FROM_QUOTE_LINE);
  const lines: string[] = [];
  if (kind === "recommend") lines.push(RECOMMEND_LINE);
  if (kind === "quote_close" && beforeQuote && !out.includes("Do not call check_fit first")) lines.push(QUOTE_STRAIGHT_LINE);
  return { block: out, lines };
}
