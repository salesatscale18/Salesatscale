/**
 * Simulation room sessions (lib/practice): starting one, reading one or the account's list, storing a line and
 * ending. Every query is scoped by account id. A session is a hidden test lead plus a conversation on channel
 * "practice" (as lib/agent/service.ts startTestConversation makes a test-lab chat), with one practice_sessions row.
 * The person's lines are messages with actor "human" (and actorUserId), the AI buyer's with actor "buyer"; model
 * usage goes on `messages.usage`, so lib/ai/usage.ts counts it with no change there.
 * Shared by chat (phase 1) and voice (phase 2: the voice engine stores a call's lines itself, with voiceSessionId).
 */
import { randomBytes, randomUUID } from "node:crypto";
import { and, asc, count, desc, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db/types";
import { atomic } from "@/db/atomic";
import {
  agentVersions, conversations, leads, messages, practiceSessions, sellerAccounts,
  type AgentVersion, type Conversation, type PracticeSession,
} from "@/db/schema";
import { ensureDraftVersion } from "@/lib/agent/service";
import { publishedCatalog } from "@/lib/catalog/service";
import { PRACTICE_CHANNEL } from "./channel";
import { buildBuyerPersona } from "./personas";
import { companyPersonaId, resolveSessionBuyer } from "./company-buyers";
import type { PracticeMode } from "./types";

/** Model usage stored on a line, the shape lib/agent/turn.ts writes (lib/ai/usage.ts sums it). */
export type LineUsage = { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; model: string };

export type StartPracticeResult =
  | { ok: true; sessionId: string; conversationId: string; version: AgentVersion }
  | { ok: false; reason: "unknown_persona" | "bad_language" | "no_version" | "bad_mode" | "buyer_language" };

/**
 * Starts a session: builds the persona from the tested version's playbook (the draft by default, else the chosen
 * version of this account) and the published catalog, then writes the test lead, the conversation and the session
 * row in one batch. No model call: the person writes first. The buyer is a platform buyer the company has on
 * (`persona_id` = its template id) or one of its active company buyers (`persona_id` = "buyer:<id>";
 * lib/practice/company-buyers.ts); a company buyer written for one language starts only in that language.
 */
export async function startPracticeSession(
  db: Db, accountId: string, userId: string | null,
  opts: { personaId: string; language: string; versionId?: string; mode?: PracticeMode },
): Promise<StartPracticeResult> {
  const buyer = await resolveSessionBuyer(db, accountId, opts.personaId);
  if (!buyer) return { ok: false, reason: "unknown_persona" };
  if (buyer.kind === "company" && buyer.buyer.language && buyer.buyer.language !== opts.language) return { ok: false, reason: "buyer_language" };
  const personaId = buyer.kind === "platform" ? buyer.template.id : companyPersonaId(buyer.buyer.id);
  const mode = opts.mode ?? "chat";
  // Chat (phase 1) or voice (phase 2: a call on the voice relay, lib/practice/voice-profile.ts).
  if (mode !== "chat" && mode !== "voice") return { ok: false, reason: "bad_mode" };
  const [account] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, accountId));
  if (!account) return { ok: false, reason: "no_version" };
  if (!account.languages.includes(opts.language)) return { ok: false, reason: "bad_language" };
  const version = opts.versionId
    ? (await db.select().from(agentVersions).where(and(eq(agentVersions.id, opts.versionId), eq(agentVersions.accountId, accountId))))[0]
    : await ensureDraftVersion(db, accountId);
  if (!version) return { ok: false, reason: "no_version" };
  const catalog = await publishedCatalog(db, accountId).catch(() => null);
  const persona = buildBuyerPersona(buyer, { account, playbook: version.playbook, catalog: catalog?.items ?? null, language: opts.language });
  const leadId = randomUUID();
  const conversationId = randomUUID();
  const sessionId = randomUUID();
  // Unique fake number in the reserved +999 range: no real phone, never contacted (as test-lab leads).
  const phone = `+999${BigInt(`0x${randomBytes(5).toString("hex")}`).toString().padStart(12, "0").slice(0, 11)}`;
  await atomic(db, (q) => [
    q.insert(leads).values({
      id: leadId, accountId, fullName: `Practice buyer · ${persona.title}`, phone, language: opts.language,
      origin: "manual", sourceLabel: "Simulation room", isTest: true, createdByUserId: userId,
    }),
    q.insert(conversations).values({
      id: conversationId, accountId, leadId, channel: PRACTICE_CHANNEL, isTest: true,
      agentVersionId: version.id, language: opts.language, scenario: null, createdByUserId: userId,
    }),
    q.insert(practiceSessions).values({
      id: sessionId, accountId, conversationId, userId, personaId, persona, mode, language: opts.language, status: "open",
    }),
  ]);
  return { ok: true, sessionId, conversationId, version };
}

export type PracticeLineRow = typeof messages.$inferSelect;

/** Most lines a session reads (the thread, the buyer's history and the judge's transcript). */
export const MAX_PRACTICE_LINES = 200;

/** The session's lines, oldest first. */
export async function practiceLines(db: Db, accountId: string, conversationId: string): Promise<PracticeLineRow[]> {
  return db.select().from(messages)
    .where(and(eq(messages.accountId, accountId), eq(messages.conversationId, conversationId)))
    .orderBy(asc(messages.createdAt), asc(messages.id))
    .limit(MAX_PRACTICE_LINES);
}

/** One session of this account with its conversation (null when not found, or not a practice conversation). */
export async function loadPracticeSession(db: Db, accountId: string, sessionId: string): Promise<{ session: PracticeSession; conversation: Conversation } | null> {
  const [row] = await db.select({ session: practiceSessions, conversation: conversations }).from(practiceSessions)
    .innerJoin(conversations, and(eq(conversations.id, practiceSessions.conversationId), eq(conversations.accountId, accountId)))
    .where(and(eq(practiceSessions.id, sessionId), eq(practiceSessions.accountId, accountId), eq(conversations.channel, PRACTICE_CHANNEL)));
  return row ?? null;
}

/** The session that owns a conversation of this account (phase 2: the voice relay knows the conversation). */
export async function practiceSessionByConversation(db: Db, accountId: string, conversationId: string): Promise<PracticeSession | null> {
  const [row] = await db.select().from(practiceSessions)
    .where(and(eq(practiceSessions.conversationId, conversationId), eq(practiceSessions.accountId, accountId)));
  return row ?? null;
}

export type PracticeSessionSummary = PracticeSession & { messages: number };

/**
 * The account's sessions, newest first, with the number of lines the person wrote. `userId`: only that person's
 * (everyone but a super admin sees only their own, lib/practice/access.ts); absent: all of the account's.
 */
export async function listPracticeSessions(db: Db, accountId: string, limit = 50, o: { userId?: string } = {}): Promise<PracticeSessionSummary[]> {
  const rows = await db.select().from(practiceSessions)
    .where(and(eq(practiceSessions.accountId, accountId), o.userId ? eq(practiceSessions.userId, o.userId) : undefined))
    .orderBy(desc(practiceSessions.createdAt))
    .limit(limit);
  if (!rows.length) return [];
  const counts = await db.select({ conversationId: messages.conversationId, n: count() }).from(messages)
    .where(and(eq(messages.accountId, accountId), inArray(messages.conversationId, rows.map((r) => r.conversationId)), eq(messages.actor, "human")))
    .groupBy(messages.conversationId);
  const byConv = new Map(counts.map((c) => [c.conversationId, Number(c.n)]));
  return rows.map((r) => ({ ...r, messages: byConv.get(r.conversationId) ?? 0 }));
}

/**
 * Stores one line of a session: the person's ("human", with their user id) or the AI buyer's ("buyer", with the
 * model usage of that reply), or a "system" note (a failed reply or the judge's call, with its usage). `at` keeps
 * the order when two lines are written in the same instant. Phase 2 adds voiceSessionId / spokenAtMs.
 */
export async function storePracticeLine(
  db: Db,
  line: {
    accountId: string; conversationId: string; actor: "human" | "buyer" | "system"; body: string; language: string;
    userId?: string | null; usage?: LineUsage | null; at?: Date; voiceSessionId?: string | null; spokenAtMs?: number | null;
  },
): Promise<PracticeLineRow> {
  const [m] = await db.insert(messages).values({
    accountId: line.accountId, conversationId: line.conversationId, actor: line.actor, body: line.body, language: line.language,
    actorUserId: line.actor === "human" ? line.userId ?? null : null,
    ...(line.usage ? { usage: line.usage } : {}),
    ...(line.at ? { createdAt: line.at } : {}),
    ...(line.voiceSessionId ? { voiceSessionId: line.voiceSessionId, spokenAtMs: line.spokenAtMs ?? null } : {}),
  }).returning();
  return m;
}

/** How many lines the person wrote (the judge needs at least MIN_SALESPERSON_MESSAGES). */
export async function salespersonLineCount(db: Db, accountId: string, conversationId: string): Promise<number> {
  const [{ n }] = await db.select({ n: count() }).from(messages)
    .where(and(eq(messages.accountId, accountId), eq(messages.conversationId, conversationId), eq(messages.actor, "human")));
  return Number(n);
}

/** Ends an open session (no model call). Returns false when it was not open. */
export async function endPracticeSession(db: Db, accountId: string, sessionId: string, now = new Date()): Promise<boolean> {
  const r = await db.update(practiceSessions).set({ status: "ended", endedAt: now })
    .where(and(eq(practiceSessions.id, sessionId), eq(practiceSessions.accountId, accountId), eq(practiceSessions.status, "open")))
    .returning({ id: practiceSessions.id });
  return r.length > 0;
}
