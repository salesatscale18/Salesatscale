/**
 * Whether a volume price is relevant to the buyer now (the sales setting `volume_prices: when_relevant`; owner, Dec
 * 2026). Used later by chat (the MVP session plugs it in) and by voice in plan step 5; no caller on voice yet.
 *
 * Pure: no database, no I/O, no channel code.
 */

/** A known quantity at least this share of a tier's minimum is "close" to it (within about 20% below it, or above). */
export const VOLUME_NEAR_SHARE = 0.8;

/**
 * True when the buyer asked for a better price or a discount, or when a known quantity is at least 80% of the tier's
 * minimum quantity (within about 20% below it, or above it). An unknown quantity with no such ask: false.
 */
export function volumeRelevant(o: { qty?: number | null; tierMinQty: number; askedForBetterPrice?: boolean }): boolean {
  if (o.askedForBetterPrice) return true;
  if (o.qty === null || o.qty === undefined || !Number.isFinite(o.qty) || o.qty <= 0) return false;
  if (!Number.isFinite(o.tierMinQty) || o.tierMinQty <= 0) return false;
  return o.qty >= o.tierMinQty * VOLUME_NEAR_SHARE;
}
