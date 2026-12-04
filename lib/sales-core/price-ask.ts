/**
 * The server's side of price_before_quote and price_asked_again (lib/sales-core/rules.ts): what a price question
 * opens, decided from the count of the buyer's price questions (counted by the server, never by the model's memory)
 * and what the quote still needs. Pure.
 */

/**
 * What a price question opens:
 * - "quote": nothing the quote needs is missing: make the quote now;
 * - "ask_missing": the first ask with something missing: ask for exactly that, to give the price;
 * - "unit_prices": asked again (2 or more) with something still missing: the unit prices before VAT are released.
 */
export type PriceAskStep =
  | { kind: "quote" }
  | { kind: "ask_missing"; missing: string[] }
  | { kind: "unit_prices"; missing: string[] };

/** The price questions after which unit prices before VAT may be given (price_asked_again). */
export const UNIT_PRICES_FROM_ASK = 2;

/** The step a price question opens. `asks`: the buyer's price questions so far, this one included. */
export function priceAskStep(asks: number, missing: readonly string[]): PriceAskStep {
  const need = [...new Set(missing.map((m) => m.trim()).filter(Boolean))];
  if (!need.length) return { kind: "quote" };
  return asks >= UNIT_PRICES_FROM_ASK ? { kind: "unit_prices", missing: need } : { kind: "ask_missing", missing: need };
}

/**
 * Counts the buyer's price questions: one per buyer line, however often the agent records the same question (two
 * saves for one line are one ask). `line`: the index of the buyer's line the question was recorded for.
 */
export class PriceAskCounter {
  private seen = Number.NEGATIVE_INFINITY;
  private n = 0;
  /** Records a price question for buyer line `line`; returns the count, this one included. */
  ask(line: number): number {
    if (line > this.seen) {
      this.seen = line;
      this.n++;
    }
    return this.n;
  }
  get count(): number {
    return this.n;
  }
}
