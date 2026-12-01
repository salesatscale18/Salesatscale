/**
 * "Prices": the home market sells from a price list that has a live version.
 * One query shared by the setup progress (lib/overview/setup.ts) and the
 * go-live checks (lib/accounts/go-live.ts), so both always agree.
 * Read only: an account without a home market yet is simply not done.
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db/types";
import { markets, priceLists } from "@/db/schema";

export async function homePriceListLive(db: Db, accountId: string): Promise<boolean> {
  const [row] = await db.select({ id: priceLists.id }).from(markets)
    .innerJoin(priceLists, and(eq(priceLists.accountId, markets.accountId), eq(priceLists.lineageId, markets.priceListLineageId), eq(priceLists.status, "live")))
    .where(and(eq(markets.accountId, accountId), eq(markets.isHome, true))).limit(1);
  return !!row;
}
