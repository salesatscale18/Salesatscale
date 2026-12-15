/**
 * "How we present a quote" (Playbook › How a deal closes; owner-approved in the
 * Voice session, 28 Nov). Pure; unit-tested; safe in the browser.
 *
 * Stored on the agent version's playbook (jsonb) as `quotePresentation`:
 * `{ order, note?, guidance? }`. No migration: a playbook without the key reads
 * as the default (items first, then totals; the platform's way of presenting
 * the price). The voice agent reads `order` and `note`
 * (`quotePresentationOf`, with its own fallback when absent); chat reads
 * `guidance` (`pricePresentationOf`; owner, 15 Dec 2026, design 2A).
 */
import type { Playbook } from "@/db/schema";
import { extractFigures } from "@/lib/agent/figure-check";

export const QUOTE_ORDERS = ["items_then_totals", "totals_then_items", "monthly_first"] as const;
export type QuoteOrder = (typeof QUOTE_ORDERS)[number];

/** Absent = this: each item with its unit price (one-time and monthly), then the totals last. */
export const DEFAULT_QUOTE_ORDER: QuoteOrder = "items_then_totals";
export const QUOTE_NOTE_MAX = 200;
/** "How the agent presents the price": at most this many characters. */
export const QUOTE_GUIDANCE_MAX = 400;

/**
 * The platform's way of presenting the price on chat, when the company wrote none (owner-approved P1, 15 Dec 2026).
 * Also the editor's placeholder.
 */
export const DEFAULT_PRICE_PRESENTATION = "Up to three lines on the quote: each line with its price, then the total. More lines: the total, what it includes in one sentence, and that the full breakdown is in the quote.";

/** The save refusal for a text with an amount or a percentage in it (owner-approved P5). */
export const QUOTE_GUIDANCE_AMOUNT_ERROR = "Write how to present the price, not the price. Amounts come from the quote.";

/**
 * How the agent walks the buyer through a quote on a CALL. `note`: the seller's
 * own words (plain text, trimmed, at most 200 characters; empty is not stored).
 * Chat reads neither (since 15 Dec 2026 it reads `guidance`, below).
 */
export type QuotePresentation = { order: QuoteOrder; note?: string };

/**
 * As stored: the call's order and note, and `guidance`, the company's text for how the agent presents the price
 * (chat; plain text, at most 400 characters, no amount; empty is not stored).
 */
export type StoredQuotePresentation = QuotePresentation & { guidance?: string };

/** A playbook as stored, with its quote presentation (no column: jsonb on the version). */
export type PlaybookWithQuotePresentation = Playbook & { quotePresentation?: StoredQuotePresentation };

export const isQuoteOrder = (v: unknown): v is QuoteOrder => typeof v === "string" && (QUOTE_ORDERS as readonly string[]).includes(v);

/**
 * The stored setting, or the default when absent (or not readable). Only `order` and `note`: what a call reads, the
 * same for any stored `guidance` (read by pricePresentationOf).
 */
export function quotePresentationOf(p: object | null | undefined): QuotePresentation {
  const raw = (p as { quotePresentation?: unknown } | null | undefined)?.quotePresentation;
  if (!raw || typeof raw !== "object") return { order: DEFAULT_QUOTE_ORDER };
  const r = raw as Record<string, unknown>;
  const order = isQuoteOrder(r.order) ? r.order : DEFAULT_QUOTE_ORDER;
  const note = typeof r.note === "string" ? r.note.replace(/\s+/g, " ").trim().slice(0, QUOTE_NOTE_MAX) : "";
  return { order, ...(note ? { note } : {}) };
}

/** The guidance as plain text: spaces collapsed, each line trimmed, empty lines dropped (line breaks kept). */
const plainGuidance = (s: string): string => s.split(/\r?\n/).map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");

/** The company's own text for how the agent presents the price, as stored ("" when none). */
export function quoteGuidanceOf(p: object | null | undefined): string {
  const raw = (p as { quotePresentation?: unknown } | null | undefined)?.quotePresentation;
  const g = raw && typeof raw === "object" ? (raw as Record<string, unknown>).guidance : undefined;
  return typeof g === "string" ? plainGuidance(g).slice(0, QUOTE_GUIDANCE_MAX) : "";
}

/** How the agent presents the price (chat): the company's text (`own`), or the platform default. */
export function pricePresentationOf(p: object | null | undefined): { how: string; own: boolean } {
  const own = quoteGuidanceOf(p);
  return own ? { how: own, own: true } : { how: DEFAULT_PRICE_PRESENTATION, own: false };
}

/** True when the setting is the default (no key needs to be stored). */
export const isDefaultQuotePresentation = (q: StoredQuotePresentation): boolean => q.order === DEFAULT_QUOTE_ORDER && !q.note && !q.guidance;

/**
 * What a writer sends, as typed. A field absent: a writer that does not show it (the stored value is kept by the
 * save, lib/agent/playbook-save.ts). Since 15 Dec 2026 the Playbook row sends only `guidance` (calls follow it too);
 * `order` and `note` stay stored for the voice rollback path and are still accepted from a change that sends them.
 */
export type QuotePresentationInput = { order?: string; note?: string; guidance?: string };

/** A text that states an amount or a percentage (the card editor's detector, lib/agent/figure-check.ts). */
export const guidanceStatesAmount = (text: string): boolean => extractFigures(text).length > 0;

/**
 * Checks the editor's values (errors keyed `quotePresentation.order` /
 * `quotePresentation.note` / `quotePresentation.guidance`). Returns the value
 * to store, or undefined for the default (the key is then left out).
 */
export function parseQuotePresentation(input: QuotePresentationInput, errors: Record<string, string>): StoredQuotePresentation | undefined {
  // Not sent: read as the default here; the save keeps the stored value (lib/agent/playbook-save.ts).
  const order = input.order === undefined ? DEFAULT_QUOTE_ORDER : input.order.trim();
  const note = (input.note ?? "").replace(/\s+/g, " ").trim();
  const guidance = plainGuidance(input.guidance ?? "");
  if (!isQuoteOrder(order)) errors["quotePresentation.order"] = "Choose how the agent presents a quote.";
  if (note.length > QUOTE_NOTE_MAX) errors["quotePresentation.note"] = `Use ${QUOTE_NOTE_MAX} characters or fewer.`;
  const guidanceBad = guidance.length > QUOTE_GUIDANCE_MAX ? `Use ${QUOTE_GUIDANCE_MAX} characters or fewer.` : guidanceStatesAmount(guidance) ? QUOTE_GUIDANCE_AMOUNT_ERROR : null;
  if (guidanceBad) errors["quotePresentation.guidance"] = guidanceBad;
  if (!isQuoteOrder(order) || note.length > QUOTE_NOTE_MAX || guidanceBad) return undefined;
  const value: StoredQuotePresentation = { order, ...(note ? { note } : {}), ...(guidance ? { guidance } : {}) };
  return isDefaultQuotePresentation(value) ? undefined : value;
}
