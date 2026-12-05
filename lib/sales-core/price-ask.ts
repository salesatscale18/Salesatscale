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
 * - "quote": nothing the quote needs is missing: make the quote now (every option of `unit_prices_when`);
 * - "ask_missing": something is missing and the unit prices are not open yet (the default: the first ask; with
 *   `with_quote_only`: every ask): ask for exactly that, to give the price;
 * - "unit_prices": something is still missing and the unit prices are open (the default: from the second ask; with
 *   `up_front`: from the first): the unit prices before VAT are released.
 */
export type PriceAskStep =
  | { kind: "quote" }
  | { kind: "ask_missing"; missing: string[] }
  | { kind: "unit_prices"; missing: string[] };

/** The price questions after which unit prices before VAT may be given (price_asked_again). */
export const UNIT_PRICES_FROM_ASK = 2;

/**
 * The price question from which unit prices are given while the quote still lacks something, by `unit_prices_when`:
 * `up_front` the first, `second_ask` (absent: the default) UNIT_PRICES_FROM_ASK, `with_quote_only` never (Infinity: the
 * prices come only with the quote).
 */
export function unitPricesFromAsk(when?: UnitPricesWhen): number {
  if (when === "up_front") return 1;
  if (when === "with_quote_only") return Number.POSITIVE_INFINITY;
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
