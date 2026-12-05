/**
 * The server's side of price_before_quote and price_asked_again (lib/sales-core/rules.ts): what a price question
 * opens, decided from the count of the buyer's price questions (counted by the server, never by the model's memory),
 * what the quote still needs and the setting `unit_prices_when` (settings.ts; absent: its default, `second_ask`). Pure.
 */
import type { SalesSettingValue } from "./settings";

/** The setting `unit_prices_when`: when unit prices are given before a quote. */
export type UnitPricesWhen = SalesSettingValue<"unit_prices_when">;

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

/**
 * The price question from which unit prices are given while the quote still lacks something, by `unit_prices_when`
 * (absent: `second_ask`, UNIT_PRICES_FROM_ASK).
 */
export function unitPricesFromAsk(_when?: UnitPricesWhen): number {
  return UNIT_PRICES_FROM_ASK;
}

/**
 * The step a price question opens. `asks`: the buyer's price questions so far, this one included; `when`: the setting
 * `unit_prices_when` (absent: `second_ask`, today's steps).
 */
export function priceAskStep(asks: number, missing: readonly string[], when?: UnitPricesWhen): PriceAskStep {
  const need = [...new Set(missing.map((m) => m.trim()).filter(Boolean))];
  if (!need.length) return { kind: "quote" };
  return asks >= unitPricesFromAsk(when) ? { kind: "unit_prices", missing: need } : { kind: "ask_missing", missing: need };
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
