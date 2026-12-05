/**
 * A price question on a lean test call (lib/sales-core: price_before_quote, price_asked_again), as update_deal_state's
 * result carries it (lib/voice/engine.ts): the server's count of the buyer's price questions, what the quote still
 * needs, and with something still missing, on the question the setting `unit_prices_when` opens them on (the default:
 * the second; `up_front`: the first; `with_quote_only`: never), the unit prices (before VAT, said with no VAT words:
 * owner, 4 Dec 2026; lib/voice-guarded/unit-prices.ts). `next` says the one action open, in the result contract's short
 * form. Pure.
 */
import { priceAskStep, type UnitPricesWhen } from "@/lib/sales-core";
import type { UnitPrices } from "./unit-prices";

export type PriceQuestion = {
  asks: number;
  missing?: string[];
  unit_prices?: UnitPrices;
};

/** The key of update_deal_state's result that carries it (a field that asks for words: not a plain save). */
export const PRICE_QUESTION_KEY = "price_question";

const list = (xs: readonly string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

export const PRICE_NEXT = {
  quote: "say you will give the exact price in a moment, then call create_quote now",
  /** A create_quote refused for before-quote fields this buyer turn, and the save that just gave them (no check question first). */
  quoteAgain: "the buyer gave what the quote needed: call create_quote again now with the same items, then give the price",
  ask: (missing: readonly string[]) => `ask for ${list(missing)} in your own words, so you can give the price`,
  /** `basis`: the unit prices carry say_basis (mention_vat always), said once with them. */
  unitPrices: (missing: readonly string[], basis = false) =>
    `give the unit prices as written (price_question.unit_prices)${basis ? ", their say_basis once," : ""} and briefly how the total is built, then ask for ${list(missing)}`,
  /**
   * unit_prices_when with_quote_only: no unit prices before the quote, on any ask. `again`: from the second ask, the
   * buyer may also be offered a call back or to carry on (never a stall).
   */
  withQuote: (missing: readonly string[], again = false) =>
    `say the exact price comes with the quote, and ask for ${list(missing)} in your own words, so you can make it${again ? "; if they would rather not say now, offer a call back from the team or carry on with what they want to know" : ""}`,
} as const;

/**
 * The price question's facts and next action. `asks`: the buyer's price questions so far (this one included);
 * `missing`: what the quote still needs; `unitPrices`: read only when the step gives them (null: none in the price
 * list, then the ask for what is missing stands); `when`: the call's `unit_prices_when` (absent: `second_ask`).
 */
export function priceQuestionResult(
  asks: number, missing: readonly string[], unitPrices: () => UnitPrices | null, when?: UnitPricesWhen,
): { facts: PriceQuestion; next: string } {
  const step = priceAskStep(asks, missing, when);
  if (step.kind === "quote") return { facts: { asks }, next: PRICE_NEXT.quote };
  if (step.kind === "unit_prices") {
    const prices = unitPrices();
    if (prices) return { facts: { asks, missing: step.missing, unit_prices: prices }, next: PRICE_NEXT.unitPrices(step.missing, !!prices.say_basis) };
  }
  if (when === "with_quote_only") return { facts: { asks, missing: step.missing }, next: PRICE_NEXT.withQuote(step.missing, asks >= 2) };
  return { facts: { asks, missing: step.missing }, next: PRICE_NEXT.ask(step.missing) };
}

/** The quiet note's opening: from the system, facts for the reply, never answered aloud as a note. */
export const PRICE_NOTE_HEAD = "(Note from the system, not from the buyer: facts for your answer to the buyer's price question. Do not answer this note aloud as a note; use these facts in your reply.";

/**
 * The buyer's price question, counted from their own words, as one quiet note (lean test calls): when the agent's turn
 * ended with no tool result to carry it. The same facts and next action as on a result.
 */
export function priceQuestionNote(facts: PriceQuestion, next: string): string {
  return `${PRICE_NOTE_HEAD} price_question: ${JSON.stringify(facts)}. next: ${next})`;
}
