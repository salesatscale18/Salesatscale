/**
 * Quote numbers (owner decision, Dec 2026): a test lead's quote (the test lab, "Test this agent") is numbered in a
 * sequence of its own (quotes.is_test), so the account's real quote numbers stay continuous.
 *
 * - Real quotes: the highest real number + 1, starting at 1001, as before.
 * - Test quotes: the highest test number + 1, also starting at 1001; shown to people as "T-1", "T-2" (quoteNumberLabel).
 *
 * quotes_account_number_uq is unique per (account, is_test, number). Quotes made before this change keep their
 * numbers and is_test = false (test quotes made before took real numbers; they stay as they are). Inside a chat a
 * test quote is named "Q-<number>" like any quote: the agent and the call reference quotes that way, a test chat
 * behaves exactly as a real one, and every lookup by number inside a chat is scoped to the lead, whose quotes are
 * all test or all real.
 */

/** Both sequences start after this one (1001 is the first). */
export const FIRST_QUOTE_TOP = 1000;

/** The next number of a sequence, from the highest number already taken in it (null: none yet). */
export function nextQuoteNumber(top: number | null): number {
  return (top ?? FIRST_QUOTE_TOP) + 1;
}

/** How a person reads a quote number: "Q-1003" for a real quote, "T-3" for the third test quote. */
export function quoteNumberLabel(n: number, isTest: boolean): string {
  return isTest ? `T-${n - FIRST_QUOTE_TOP}` : `Q-${n}`;
}
