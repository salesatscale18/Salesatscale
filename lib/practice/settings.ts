/**
 * Settings › Simulation room: the company's switch (seller_accounts.practice_room_off, an opt-out: on by default).
 * Audited. The caller checks access (requireAccount, as the other settings on that page).
 */
import { eq } from "drizzle-orm";
import type { Db } from "@/db/types";
import { sellerAccounts } from "@/db/schema";
import { writeAudit, type Actor } from "@/lib/accounts/audit";

export async function setPracticeRoom(db: Db, actor: Actor, accountId: string, on: boolean): Promise<void> {
  await db.update(sellerAccounts).set({ practiceRoomOff: !on }).where(eq(sellerAccounts.id, accountId));
  await writeAudit(db, actor, { accountId, action: "practice.room_changed", targetType: "account", targetId: accountId, details: { practiceRoom: on, practiceRoomOff: !on } });
}
