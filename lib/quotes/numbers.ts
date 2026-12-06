/**
 * Quote numbers (owner decision, Dec 2026): a test lead's quote (the test lab, "Test this agent") is numbered in a
 * sequence of its own (quotes.is_test), so the account's real quote numbers stay continuous.
 *
 * - Real quotes: the highest real number + 1, starting at 1001, as before.
 * - Test quotes: the highest test number + 1, also starting at 1001; named "T-1", "T-2" (quoteNumberLabel).
 *
 * quotes_account_number_uq is unique per (account, is_test, number). Quotes made before this change keep their
 * numbers and is_test = false (test quotes made before took real numbers; they stay "Q-…").
 *
 * One name everywhere (owner, Dec 2026): a test quote is "T-<n>" for people, for the agent (tool results, facts) and
 * on the buyer's side (quote message, card, order form, signed document), because test T-1 (stored 1001) and the
 * first real quote (also 1001) would otherwise both read "Q-1001". Every label is built by quoteNumberLabel /
 * quoteRefLabel and every label read back (a tool input, a stored result) by parseQuoteRef, which keeps is_test, so a
 * lookup by label never mixes the two sequences.
 */

/** Both sequences start after this one (1001 is the first). */
export const FIRST_QUOTE_TOP = 1000;

/** The next number of a sequence, from the highest number already taken in it (null: none yet). */
export function nextQuoteNumber(top: number | null): number {
  return (top ?? FIRST_QUOTE_TOP) + 1;
}

/** How a quote number reads: "Q-1003" for a real quote, "T-3" for the third test quote. */
export function quoteNumberLabel(n: number, isTest: boolean): string {
  return isTest ? `T-${n - FIRST_QUOTE_TOP}` : `Q-${n}`;
}

/** The label with its version: "Q-1003 v2", "T-3 v1". */
export function quoteRefLabel(n: number, version: number, isTest: boolean): string {
  return `${quoteNumberLabel(n, isTest)} v${version}`;
}

/** A parsed quote reference: the stored number, which sequence (null: a bare number, either), and the version if given. */
export type ParsedQuoteRef = { number: number; isTest: boolean | null; version: number | null };

/**
 * Reads "Q-1001", "Q-1001 v2", "T-1", "t1 v2" (case and the dash optional) or a bare "1001" back to the stored number:
 * "T-1" is test number 1001. Null for anything else.
 */
export function parseQuoteRef(ref: string): ParsedQuoteRef | null {
  const m = /^\s*(?:([QT])\s*-?\s*)?(\d{1,9})(?:\s*v(\d+))?\s*$/i.exec(ref);
  if (!m) return null;
  const isTest = m[1] ? m[1].toUpperCase() === "T" : null;
  const n = Number(m[2]);
  return { number: isTest ? n + FIRST_QUOTE_TOP : n, isTest, version: m[3] ? Number(m[3]) : null };
}

/** A quote reference found in free text: the parsed reference plus the exact label as written. */
export type FoundQuoteRef = ParsedQuoteRef & { label: string; index: number };

/**
 * Every "Q-1001", "Q-1001 v2", "T-1", "T-1 v2" in a text (the dash required, as quoteNumberLabel writes it), in
 * order. For reading quote names back out of stored tool results and messages.
 */
export function findQuoteRefs(text: string): FoundQuoteRef[] {
  const out: FoundQuoteRef[] = [];
  for (const m of text.matchAll(/(?<![A-Za-z0-9])([QT])-(\d{1,9})(?:\s+v(\d+))?(?![0-9])/g)) {
    const isTest = m[1] === "T";
    const n = Number(m[2]);
    out.push({
      number: isTest ? n + FIRST_QUOTE_TOP : n,
      isTest,
      version: m[3] ? Number(m[3]) : null,
      label: m[0],
      index: m.index ?? 0,
    });
  }
  return out;
}

/** Whether a quote row matches a parsed reference (same number; same sequence when the reference names one). */
export function matchesQuoteRef(q: { number: number; isTest: boolean }, ref: ParsedQuoteRef): boolean {
  return q.number === ref.number && (ref.isTest === null || q.isTest === ref.isTest);
}
