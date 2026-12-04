import { and, count, desc, eq, inArray, ne } from "drizzle-orm";
import type { Db } from "@/db/types";
import { catalogItems, catalogVersions, messages, priceLists, voiceSessions } from "@/db/schema";
import type { PriceListFact } from "./panel-facts";

/**
 * The few figures the test lab's side panel needs beyond what the page already loads (four small queries, in parallel):
 * the price lists as they stand, the published catalog's active items, and the last recent chat or call's length.
 */
export async function labPanelData(db: Db, accountId: string, last: { id: string; channel: string } | null): Promise<{
  priceLists: PriceListFact[]; catalogItems: number | null; lastLength: { durationSec?: number | null; messages?: number | null } | null;
}> {
  const [lists, catalog, published, length] = await Promise.all([
    db.select({ lineageId: priceLists.lineageId, name: priceLists.name, status: priceLists.status }).from(priceLists)
      .where(and(eq(priceLists.accountId, accountId), ne(priceLists.status, "archived"))).orderBy(priceLists.createdAt),
    db.select({ n: count(catalogItems.id) }).from(catalogItems)
      .innerJoin(catalogVersions, eq(catalogVersions.id, catalogItems.catalogVersionId))
      .where(and(eq(catalogItems.accountId, accountId), eq(catalogVersions.accountId, accountId), eq(catalogVersions.status, "published"), eq(catalogItems.active, true))),
    db.select({ id: catalogVersions.id }).from(catalogVersions)
      .where(and(eq(catalogVersions.accountId, accountId), eq(catalogVersions.status, "published"))).limit(1),
    !last ? Promise.resolve(null)
      : last.channel === "voice"
        ? db.select({ durationSec: voiceSessions.durationSec }).from(voiceSessions)
          .where(and(eq(voiceSessions.accountId, accountId), eq(voiceSessions.conversationId, last.id))).orderBy(desc(voiceSessions.createdAt)).limit(1)
          .then(([s]) => (s ? { durationSec: s.durationSec ?? 0 } : null))
        : db.select({ n: count(messages.id) }).from(messages)
          .where(and(eq(messages.accountId, accountId), eq(messages.conversationId, last.id), inArray(messages.actor, ["buyer", "agent", "human"])))
          .then(([r]) => ({ messages: Number(r?.n ?? 0) })),
  ]);
  const byLineage = new Map<string, PriceListFact>();
  for (const l of lists) {
    const e = byLineage.get(l.lineageId) ?? { name: l.name, live: false, draft: false };
    if (l.status === "live") { e.live = true; e.name = l.name; } else e.draft = true;
    byLineage.set(l.lineageId, e);
  }
  return { priceLists: [...byLineage.values()], catalogItems: published.length ? Number(catalog[0]?.n ?? 0) : null, lastLength: length };
}
