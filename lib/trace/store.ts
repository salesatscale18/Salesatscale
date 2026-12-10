/**
 * Writing and reading agent traces (turn_records, trace_texts). Writes happen after the message is stored and never
 * decide anything for the turn: callers wrap them (lib/agent/turn.ts recordTurn) so a failure only logs. Every read is
 * scoped by account id.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { atomic } from "@/db/atomic";
import { traceTexts, turnRecords } from "@/db/schema";
import type { TraceTextInput } from "./build";
import type { TurnHeavy, TurnRecord } from "./types";

/** One record to write: the message it belongs to, the record, what the model read, the keep period, the full texts. */
export type TurnRecordWrite = {
  messageId: string;
  accountId: string;
  conversationId: string;
  voiceSessionId?: string | null;
  isTest: boolean;
  record: TurnRecord;
  heavy: TurnHeavy | null;
  /** The account's keep period for `heavy` when written (lib/trace/retention.ts; 0 = until deleted). */
  heavyKeepDays: number;
  texts: readonly TraceTextInput[];
};

/** Writes one record: the full texts this account does not have yet (deduplicated by hash), then the record, in one batch. */
export async function writeTurnRecord(db: Db, w: TurnRecordWrite): Promise<void> {
  const texts = [...new Map(w.texts.map((t) => [t.hash, t] as const)).values()];
  // Only the texts that are new for this account travel (a stable prompt is 15-40 KB, the same on most turns).
  const have = texts.length
    ? new Set((await db.select({ hash: traceTexts.hash }).from(traceTexts).where(and(eq(traceTexts.accountId, w.accountId), inArray(traceTexts.hash, texts.map((t) => t.hash))))).map((r) => r.hash))
    : new Set<string>();
  const missing = texts.filter((t) => !have.has(t.hash));
  const r = w.record;
  await atomic(db, (q) => [
    ...(missing.length
      ? [q.insert(traceTexts).values(missing.map((t) => ({ accountId: w.accountId, hash: t.hash, kind: t.kind, body: t.body, bytes: Buffer.byteLength(t.body, "utf8") }))).onConflictDoNothing()]
      : []),
    q.insert(turnRecords).values({
      messageId: w.messageId, accountId: w.accountId, conversationId: w.conversationId, voiceSessionId: w.voiceSessionId ?? null, isTest: w.isTest,
      channel: r.channel, kind: r.kind, agentVersionId: r.governed.agentVersionId, playbookHash: r.governed.playbookHash, stableHash: r.governed.stableHash,
      promptCode: r.governed.promptCode, stepId: r.step?.id ?? null, stepVariant: r.step?.variant ?? null, objectionPlay: r.objection?.play ?? null,
      record: r, heavy: w.heavy, heavyKeepDays: w.heavyKeepDays,
    }),
  ]);
}

/** A trace writer: the store's by default; tests pass their own (a no-op one, or one that throws). */
export type TraceRecorder = (db: Db, w: TurnRecordWrite) => Promise<void>;

/** The records of one of this account's conversations, oldest first, without `heavy` (whether it is still held: `heavyHeld`). */
export async function turnRecordsOf(db: Db, accountId: string, conversationId: string) {
  const rows = await db.select({
    messageId: turnRecords.messageId, record: turnRecords.record, createdAt: turnRecords.createdAt, heavyKeepDays: turnRecords.heavyKeepDays,
    heavyHeld: sql<boolean>`${turnRecords.heavy} is not null`,
  }).from(turnRecords)
    .where(and(eq(turnRecords.accountId, accountId), eq(turnRecords.conversationId, conversationId)))
    .orderBy(asc(turnRecords.createdAt));
  return rows.map((r) => ({ ...r, heavyHeld: r.heavyHeld === true }));
}

/** What the model read for one of this account's messages, while retained (null: expired, deleted or none). */
export async function turnHeavyOf(db: Db, accountId: string, messageId: string): Promise<TurnHeavy | null> {
  const [row] = await db.select({ heavy: turnRecords.heavy }).from(turnRecords)
    .where(and(eq(turnRecords.accountId, accountId), eq(turnRecords.messageId, messageId)));
  return row?.heavy ?? null;
}

/** A full text of this account by its hash (the stable prompt or the playbook a record names). */
export async function traceTextOf(db: Db, accountId: string, hash: string): Promise<{ kind: string; body: string } | null> {
  const [row] = await db.select({ kind: traceTexts.kind, body: traceTexts.body }).from(traceTexts)
    .where(and(eq(traceTexts.accountId, accountId), eq(traceTexts.hash, hash)));
  return row ?? null;
}
