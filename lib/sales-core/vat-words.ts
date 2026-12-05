/**
 * The VAT wording of the sales settings `amounts_said` and `mention_vat` (lib/sales-core/settings.ts; owner, Dec 2026).
 * A setting changes TOOL ANSWERS at the moment they matter and never adds free text to the standing instructions; the
 * one exception is a money rule's single fallback line, generated here from the settings:
 * - `vatLine`: the prompt's VAT sentence (a call's prices line);
 * - `unitPricesVatClause`: the VAT clause of the shared rule `price_asked_again` (rules.ts priceAskedAgainRule).
 * With the defaults each returns today's text, byte for byte. The tool answers' own VAT words come from here too:
 * `vatBasisPart` (the one part that states the basis, `mention_vat: always`) and `vatMentionFact`.
 *
 * The four combinations:
 * | amounts_said  | mention_vat   | amounts said       | the basis                                          |
 * | before_vat    | only_if_asked | before VAT (today) | only if the buyer asks (from the facts)            |
 * | before_vat    | always        | before VAT         | "these prices are before VAT", once per answer     |
 * | including_vat | only_if_asked | including VAT      | only if the buyer asks (from the facts)            |
 * | including_vat | always        | including VAT      | "these prices include VAT", once per answer        |
 *
 * Pure: no database, no I/O, no channel code.
 */
import type { SalesSettings } from "./settings";

/** The two VAT settings (a full SalesSettings fits). */
export type VatSettings = Pick<SalesSettings, "amounts_said" | "mention_vat">;

/** Amounts are said including VAT (`amounts_said: including_vat`). */
export const amountsIncludeVat = (s?: VatSettings): boolean => s?.amounts_said === "including_vat";
/** The basis is stated with every quote or price answer (`mention_vat: always`). */
export const vatAlwaysMentioned = (s?: VatSettings): boolean => s?.mention_vat === "always";

/** The prompt's VAT sentence, generated from the settings (defaults: today's text). */
export function vatLine(s?: VatSettings): string {
  const basis = amountsIncludeVat(s) ? "Amounts include VAT" : "Amounts are before VAT";
  return vatAlwaysMentioned(s)
    ? `${basis}; when you give amounts, say once that they ${amountsIncludeVat(s) ? "include VAT" : "are before VAT"} (the result gives that part).`
    : `${basis}; mention VAT only if the buyer asks (from the result's facts).`;
}

/** The VAT clause of `price_asked_again` (inside "(each item and any monthly fee; …)"), from the settings. */
export function unitPricesVatClause(s?: VatSettings): string {
  const basis = amountsIncludeVat(s) ? "they include VAT" : "they are before VAT";
  return vatAlwaysMentioned(s) ? `${basis}, and you say so once` : `${basis}, and VAT is not mentioned unless the buyer asks`;
}

/**
 * The one short part that states the basis of the amounts (`mention_vat: always`), in the answer's language; null when
 * the basis is said only if the buyer asks (the default).
 */
export function vatBasisPart(s: VatSettings | undefined, language: "en" | "he"): string | null {
  if (!vatAlwaysMentioned(s)) return null;
  const incl = amountsIncludeVat(s);
  if (language === "he") return incl ? "המחירים כוללים מע״מ" : "המחירים לפני מע״מ";
  return incl ? "these prices include VAT" : "these prices are before VAT";
}

/** When the VAT is mentioned, as a fact of a tool answer (the default: today's words). */
export function vatMentionFact(s?: VatSettings): string {
  return vatAlwaysMentioned(s) ? "once with the amounts, as the part that states it says" : "only if the buyer asks about VAT";
}
