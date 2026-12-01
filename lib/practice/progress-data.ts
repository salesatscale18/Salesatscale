/**
 * The rows the "Your practice" and "Past sessions" tabs read (lib/practice/progress.ts computes everything from them):
 * the person's sessions on this account, their calls' durations and their chats' first and last message. Reads only.
 */
import { and, desc, eq, inArray, max, min, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { messages, practiceSessions, voiceSessions } from "@/db/schema";
import type { ProgressSession, ProgressTimes } from "./progress";

/** Most sessions a tab reads. */
export const PROGRESS_LIMIT = 1000;

/** The sessions, newest first, with the number of lines the person wrote. `userId` null: all of the account's. */
export async function progressSessions(db: Db, accountId: string, userId: string | null): Promise<(ProgressSession & { messages: number; userId: string | null; language: string })[]> {
  const rows = await db.select({
    id: practiceSessions.id, conversationId: practiceSessions.conversationId, mode: practiceSessions.mode, status: practiceSessions.status,
    persona: practiceSessions.persona, personaId: practiceSessions.personaId, scorecard: practiceSessions.scorecard,
    createdAt: practiceSessions.createdAt, scoredAt: practiceSessions.scoredAt, language: practiceSessions.language, userId: practiceSessions.userId,
  }).from(practiceSessions)
    .where(and(eq(practiceSessions.accountId, accountId), userId ? eq(practiceSessions.userId, userId) : undefined))
    .orderBy(desc(practiceSessions.createdAt))
    .limit(PROGRESS_LIMIT);
  if (!rows.length) return [];
  const counts = await db.select({ conversationId: messages.conversationId, n: sql<number>`count(*)` }).from(messages)
    .where(and(eq(messages.accountId, accountId), inArray(messages.conversationId, rows.map((r) => r.conversationId)), eq(messages.actor, "human")))
    .groupBy(messages.conversationId);
  const byConv = new Map(counts.map((c) => [c.conversationId, Number(c.n)]));
  return rows.map((r) => ({ ...r, messages: byConv.get(r.conversationId) ?? 0 }));
}

/** The calls' voice sessions (duration and start) and the chats' first and last line, by conversation. */
export async function progressTimes(db: Db, accountId: string, sessions: readonly Pick<ProgressSession, "conversationId" | "mode">[]): Promise<ProgressTimes> {
  const callConvs = sessions.filter((s) => s.mode === "voice").map((s) => s.conversationId);
  const chatConvs = sessions.filter((s) => s.mode !== "voice").map((s) => s.conversationId);
  const [calls, chats] = await Promise.all([
    callConvs.length
      ? db.select({ conversationId: voiceSessions.conversationId, sec: voiceSessions.durationSec, at: voiceSessions.createdAt }).from(voiceSessions)
        .where(and(eq(voiceSessions.accountId, accountId), inArray(voiceSessions.conversationId, callConvs)))
      : Promise.resolve([]),
    chatConvs.length
      ? db.select({ conversationId: messages.conversationId, first: min(messages.createdAt), last: max(messages.createdAt) }).from(messages)
        .where(and(eq(messages.accountId, accountId), inArray(messages.conversationId, chatConvs), inArray(messages.actor, ["human", "buyer"])))
        .groupBy(messages.conversationId)
      : Promise.resolve([]),
  ]);
  const callMap = new Map<string, { sec: number; at: Date }[]>();
  for (const c of calls) callMap.set(c.conversationId, [...(callMap.get(c.conversationId) ?? []), { sec: c.sec ?? 0, at: c.at }]);
  const chatMap = new Map<string, { first: Date; last: Date }>();
  for (const c of chats) if (c.first && c.last) chatMap.set(c.conversationId, { first: new Date(c.first), last: new Date(c.last) });
  return { calls: callMap, chats: chatMap };
}
