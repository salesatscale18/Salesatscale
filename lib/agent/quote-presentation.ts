/**
 * "How we present a quote" (Playbook › How a deal closes; owner-approved in the
 * Voice session, 28 Nov). Pure; unit-tested; safe in the browser.
 *
 * Stored on the agent version's playbook (jsonb) as `quotePresentation`:
 * `{ order, note? }`. No migration: a playbook without the key reads as the
 * default (items first, then totals). The voice agent reads it
 * (`playbook.quotePresentation`, with its own fallback when absent).
 */
import type { Playbook } from "@/db/schema";

export const QUOTE_ORDERS = ["items_then_totals", "totals_then_items", "monthly_first"] as const;
export type QuoteOrder = (typeof QUOTE_ORDERS)[number];

/** Absent = this: each item with its unit price (one-time and monthly), then the totals last. */
export const DEFAULT_QUOTE_ORDER: QuoteOrder = "items_then_totals";
export const QUOTE_NOTE_MAX = 200;

/**
 * How the agent walks the buyer through a quote on a CALL. `note`: the seller's
 * own words (plain text, trimmed, at most 200 characters; empty is not stored).
 *
 * CHAT is unchanged: the chat quote is a card, and nothing in chat reads this
 * field now. Only the voice side uses it.
 */
export type QuotePresentation = { order: QuoteOrder; note?: string };

/** A playbook as stored, with its quote presentation (no column: jsonb on the version). */
export type PlaybookWithQuotePresentation = Playbook & { quotePresentation?: QuotePresentation };

export const isQuoteOrder = (v: unknown): v is QuoteOrder => typeof v === "string" && (QUOTE_ORDERS as readonly string[]).includes(v);

/** The stored setting, or the default when absent (or not readable). */
export function quotePresentationOf(p: object | null | undefined): QuotePresentation {
  const raw = (p as { quotePresentation?: unknown } | null | undefined)?.quotePresentation;
  if (!raw || typeof raw !== "object") return { order: DEFAULT_QUOTE_ORDER };
  const r = raw as Record<string, unknown>;
  const order = isQuoteOrder(r.order) ? r.order : DEFAULT_QUOTE_ORDER;
  const note = typeof r.note === "string" ? r.note.replace(/\s+/g, " ").trim().slice(0, QUOTE_NOTE_MAX) : "";
  return { order, ...(note ? { note } : {}) };
}

/** True when the setting is the default (no key needs to be stored). */
export const isDefaultQuotePresentation = (q: QuotePresentation): boolean => q.order === DEFAULT_QUOTE_ORDER && !q.note;

/** What the editor sends, as typed. */
export type QuotePresentationInput = { order: string; note: string };

/**
 * Checks the editor's values (errors keyed `quotePresentation.order` /
 * `quotePresentation.note`). Returns the value to store, or undefined for
 * the default (the key is then left out).
 */
export function parseQuotePresentation(input: QuotePresentationInput, errors: Record<string, string>): QuotePresentation | undefined {
  const order = input.order.trim();
  const note = input.note.replace(/\s+/g, " ").trim();
  if (!isQuoteOrder(order)) errors["quotePresentation.order"] = "Choose how the agent presents a quote.";
  if (note.length > QUOTE_NOTE_MAX) errors["quotePresentation.note"] = `Use ${QUOTE_NOTE_MAX} characters or fewer.`;
  if (!isQuoteOrder(order) || note.length > QUOTE_NOTE_MAX) return undefined;
  const value: QuotePresentation = { order, ...(note ? { note } : {}) };
  return isDefaultQuotePresentation(value) ? undefined : value;
}
