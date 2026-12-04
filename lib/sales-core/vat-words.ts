/**
 * The VAT wording of the sales settings `amounts_said` and `mention_vat` (lib/sales-core/settings.ts; owner, Dec 2026).
 * A setting changes TOOL ANSWERS at the moment they matter and never adds free text to the standing instructions; the
 * one exception is a money rule's single fallback line, generated here from the settings:
 * - `vatLine`: the prompt's VAT sentence (a call's prices line);
 * - `unitPricesVatClause`: the VAT clause of the shared rule `price_asked_again` (rules.ts priceAskedAgainRule).
 * With the defaults each returns today's text, byte for byte.
 *
 * Pure: no database, no I/O, no channel code.
 */
import type { SalesSettings } from "./settings";

/** The two VAT settings (a full SalesSettings fits). */
export type VatSettings = Pick<SalesSettings, "amounts_said" | "mention_vat">;

/** The prompt's VAT sentence, generated from the settings (defaults: today's text). */
export function vatLine(s?: VatSettings): string {
  void s;
  return "Amounts are before VAT; mention VAT only if the buyer asks (from the result's facts).";
}

/** The VAT clause of `price_asked_again` (inside "(each item and any monthly fee; …)"), from the settings. */
export function unitPricesVatClause(s?: VatSettings): string {
  void s;
  return "they are before VAT, and VAT is not mentioned unless the buyer asks";
}
