/**
 * Sales rules shared by every channel (owner, 4 Dec 2026): one source for how the agent sells, worded channel-neutral
 * ("the buyer", "the conversation", "say"). Pure: no database, no I/O, no channel wording. A channel adds only a thin
 * layer of its own (a call says it in spoken style) and never restates a rule here in other words.
 *
 * Today the voice test call's lean prompt (lib/voice-guarded/lean.ts) uses these; chat (lib/agent) adopts them later.
 * README.md lists each rule's key, its text and which channel layers use it; tests/unit/sales-core.test.ts pins them.
 */
import type { UnitPricesWhen } from "./price-ask";
import { unitPricesVatClause, type VatSettings } from "./vat-words";

/** One shared sales rule: a stable key (README, tests, logs), a short title, and its text as a prompt line says it. */
export type SalesRule = { readonly key: string; readonly title: string; readonly text: string };

/**
 * price_before_quote: the buyer asks the price before there is a quote. What the quote needs comes from what the quote
 * requires for this seller's products (the seller's "needed for the quote" fields, the quantities of the items),
 * never from example wording written for one product. The rule at the defaults (`unit_prices_when: second_ask`).
 */
export const PRICE_BEFORE_QUOTE: SalesRule = priceBeforeQuoteRule();

/**
 * `price_before_quote` generated from the settings: `when` is `unit_prices_when` (settings.ts; absent: `second_ask`),
 * `s` the VAT settings. The defaults: PRICE_BEFORE_QUOTE, byte for byte. `when` is passed on its own (never read from
 * `s`), so a channel that does not act on `unit_prices_when` yet keeps today's text whatever is stored.
 * - `up_front`: something missing: the unit prices first (unit prices only, never a typical or example total; owner,
 *   Dec 2026), then the ask for what is missing;
 * - `with_quote_only`: something missing: the exact price comes with the quote; no unit prices or totals before it.
 */
export function priceBeforeQuoteRule(s?: VatSettings, when?: UnitPricesWhen): SalesRule {
  const quoteNow = "When the buyer asks the price and there is no quote yet: if you have what the quote needs, say you will give the exact price in a moment and make the quote right away.";
  const missing = "If something it needs is missing (a field still missing for a quote, or how many of an item),";
  const then = when === "up_front"
    ? `give the unit prices (each item and any monthly fee; ${unitPricesVatClause(s)}) and briefly how the total is built, never a typical or example total; then ask for exactly that, in your own words, saying it is so you can give them the exact price. Unit prices only from a tool result, never from memory or these instructions.`
    : when === "with_quote_only"
      ? "say the exact price comes with the quote and ask for exactly that, in your own words. No unit prices or totals before the quote."
      : "ask for exactly that, in your own words, saying it is so you can give them the price.";
  return { key: "price_before_quote", title: "Price before the quote", text: `${quoteNow} ${missing} ${then}` };
}

/**
 * price_asked_again: the buyer asks the price again without giving what the quote needs. Unit prices (before VAT, the
 * norm, with no VAT words: owner, 4 Dec 2026), only from a tool result; no refusing or stalling a buyer who wants to
 * move ahead. The rule at the defaults.
 */
export const PRICE_ASKED_AGAIN: SalesRule = priceAskedAgainRule();

/**
 * `price_asked_again` with its VAT clause generated from the VAT settings (vat-words.ts unitPricesVatClause; the money
 * rule's one fallback line) and its timing from `when` (`unit_prices_when`, passed on its own; absent: `second_ask`).
 * No settings or the defaults: PRICE_ASKED_AGAIN, byte for byte.
 * - `up_front`: the unit prices again if the buyer wants them (never a typical or example total), then what is missing;
 * - `with_quote_only`: still no unit prices; the price comes with the quote; ask again kindly, or offer a call back or
 *   to carry on (never stall).
 */
export function priceAskedAgainRule(s?: VatSettings, when?: UnitPricesWhen): SalesRule {
  const text = when === "up_front"
    ? `Asked again without that information: give the unit prices again if they want them (each item and any monthly fee; ${unitPricesVatClause(s)}), never a typical or example total, then ask again for what the quote needs; never refuse or stall a buyer who wants to move ahead. Unit prices only from a tool result, never from memory or these instructions.`
    : when === "with_quote_only"
      ? "Asked again without that information: still no unit prices or totals before the quote. Say kindly that the exact price comes with the quote and ask again for what it needs; if they would rather not say now, offer a call back from the team or carry on with what they want to know. Never refuse or stall a buyer who wants to move ahead."
      : `Asked again without that information: you may give the unit prices (each item and any monthly fee; ${unitPricesVatClause(s)}) and briefly how the total is built; never refuse or stall a buyer who wants to move ahead. Unit prices only from a tool result, never from memory or these instructions.`;
  return { key: "price_asked_again", title: "Price asked again", text };
}

/**
 * callback_when_stuck: the conversation hit a wall; a person calling back may save the sale. Booked only with the
 * buyer's yes; the seller's own hand-over rule comes first.
 */
export const CALLBACK_WHEN_STUCK: SalesRule = {
  key: "callback_when_stuck",
  title: "Callback when stuck",
  text: "When the conversation hits a wall and going on without a person would likely lose the sale (the same objection after its steps are used up, clear frustration, or a question with no approved answer that blocks the sale), offer a call back from someone on the team; book it (request_callback) only if the buyer agrees. The seller's own hand-over rule (playbook) comes first. A question with no approved answer: say you will check (ask_team, silent), keep going, and offer the callback only if that answer blocks the sale.",
};

/**
 * too_expensive_value_first (owner, 4 Dec 2026): the platform default ORDER of the "Too expensive" card, as a
 * description, not a mechanism. A channel's card follows it through its moves' order and kinds (on a call: the default
 * card's moves and STEP_KINDS, lib/voice-guarded/objection-card.ts, whose concessions open only after a move to
 * understand and a move to answer). A seller's own card in the Playbook replaces this order and is followed as written.
 */
export const TOO_EXPENSIVE_VALUE_FIRST: SalesRule = {
  key: "too_expensive_value_first",
  title: "Too expensive: the value case first",
  text: "When the buyer says the price is too high: first find which kind of concern it is. Then make the value case: set the price against what the problem costs them, in their own numbers or approved information (another offer: what this price includes that the other may not). Only if they still object after that, a smaller first step or a discount as a trade. A buyer who asks for a discount or a smaller option may get the trade at once. A seller's own card replaces this order.",
};

/** Every shared rule, in the order a prompt states them. */
export const SALES_RULES: readonly SalesRule[] = [PRICE_BEFORE_QUOTE, PRICE_ASKED_AGAIN, CALLBACK_WHEN_STUCK, TOO_EXPENSIVE_VALUE_FIRST];

/** A rule as one prompt line: "- <title>: <text>". */
export const ruleLine = (r: SalesRule): string => `- ${r.title}: ${r.text}`;
