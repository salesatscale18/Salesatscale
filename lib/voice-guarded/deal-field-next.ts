/**
 * Call wiring v2 (test calls; CALL_WIRING_V2_FOR_BUYER_CALLS, lib/voice/settings.ts), owner's live call of 28 Nov 2026:
 * the model called update_deal_state with a catalog SKU as the key (`SNS-200 = 4`) and got "Saved 0". When an update
 * names an unknown key that is (or looks like) a catalog SKU or item, the result's next-action line says that quantities
 * are not deal fields and go on the create_quote lines. Pure: the engine reads the unknown keys and the catalog.
 */

export type CatalogName = { sku: string; name: string; plainName?: string | null };

/** "SNS-200", "sns 200", "sns_200" → "sns200"; "Wireless fridge sensors" → "wirelessfridgesensor". */
const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[^\p{L}\d]+/gu, "").replace(/(?<=\p{L})(es|s)$/u, "");

/** A key shaped like a SKU: letters, a dash or underscore, digits ("SNS-200", "GW_10"). */
const SKU_SHAPE = /^[A-Za-z]{1,6}[-_ ]?\d{1,6}[A-Za-z]?$/;

/** The unknown keys of an update_deal_state result (refused "Unknown deal-state fields" or ok with ignored_unknown). */
export function unknownDealKeys(result: Record<string, unknown>): string[] {
  const raw = Array.isArray(result.ignored_unknown) ? result.ignored_unknown : Array.isArray(result.unknown) ? result.unknown : [];
  return raw.map((k) => String(k ?? "").trim()).filter(Boolean);
}

/** The keys that are a catalog SKU or item name (or shaped like a SKU). */
export function itemKeys(keys: readonly string[], catalog: readonly CatalogName[]): string[] {
  const known = new Set(catalog.flatMap((i) => [i.sku, i.name, i.plainName ?? ""]).map(norm).filter(Boolean));
  return keys.filter((k) => known.has(norm(k)) || SKU_SHAPE.test(k.trim()));
}

/** The next-action line for those keys. */
export const itemKeyNext = (keys: readonly string[]) =>
  `${keys.join(", ")} ${keys.length === 1 ? "is" : "are"} not a deal field: quantities are not saved with update_deal_state. Put each item and its quantity on the create_quote lines (sku and qty) instead.`;

/** The line for this tool's own result, or null (another tool, or no unknown key that is an item). */
export function dealFieldNextLine(name: string, result: Record<string, unknown>, catalog: readonly CatalogName[]): string | null {
  if (name !== "update_deal_state") return null;
  const keys = itemKeys(unknownDealKeys(result), catalog);
  return keys.length ? itemKeyNext(keys) : null;
}
