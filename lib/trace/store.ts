/**
 * Writing and reading agent traces (turn_records, trace_texts). Writes happen after the message is stored and never
 * decide anything for the turn: callers wrap them (lib/agent/turn.ts recordTurn) so a failure only logs. Every read is
 * scoped by account id.
 */
import { and, asc, eq, sql } from "drizzle-orm";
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

/** How many (account, hash) pairs of stored full texts each process remembers (a stable prompt is 15-40 KB). */
export const KNOWN_TEXTS_MAX = 512;
// Per database handle (the app has one; each test database its own): (account, hash) pairs this process has seen
// stored, least recently used first. Only an optimisation: the insert's conflict clause is the source of truth.
const knownTexts = new WeakMap<object, Map<string, true>>();

function knownOf(db: Db): Map<string, true> {
  let m = knownTexts.get(db);
  if (!m) knownTexts.set(db, (m = new Map()));
  return m;
}

/** Whether this process already saw the text stored (and marks it most recently used). */
function seen(known: Map<string, true>, key: string): boolean {
  if (!known.delete(key)) return false;
  known.set(key, true);
  return true;
}

function remember(known: Map<string, true>, key: string): void {
  known.delete(key);
  known.set(key, true);
  while (known.size > KNOWN_TEXTS_MAX) known.delete(known.keys().next().value!);
}

/**
 * Writes one record in one round trip: the full texts (deduplicated by hash; `insert … on conflict do nothing`, so no
 * prior read) and the record, in one batch. A text this process already saw stored for the account is not sent again
 * (a bounded LRU); a text it has not seen is sent and the conflict clause keeps the stored one.
 */
export async function writeTurnRecord(db: Db, w: TurnRecordWrite): Promise<void> {
  const known = knownOf(db);
  const key = (hash: string) => `${w.accountId}:${hash}`;
  const texts = [...new Map(w.texts.map((t) => [t.hash, t] as const)).values()].filter((t) => !seen(known, key(t.hash)));
  const r = w.record;
  await atomic(db, (q) => [
    ...(texts.length
      ? [q.insert(traceTexts).values(texts.map((t) => ({ accountId: w.accountId, hash: t.hash, kind: t.kind, body: t.body, bytes: Buffer.byteLength(t.body, "utf8") }))).onConflictDoNothing()]
      : []),
    q.insert(turnRecords).values({
      messageId: w.messageId, accountId: w.accountId, conversationId: w.conversationId, voiceSessionId: w.voiceSessionId ?? null, isTest: w.isTest,
      channel: r.channel, kind: r.kind, agentVersionId: r.governed.agentVersionId, playbookHash: r.governed.playbookHash, stableHash: r.governed.stableHash,
      promptCode: r.governed.promptCode, stepId: r.step?.id ?? null, stepVariant: r.step?.variant ?? null, objectionPlay: r.objection?.play ?? null,
      record: r, heavy: w.heavy, heavyKeepDays: w.heavyKeepDays,
    }),
  ]);
  // Stored (or already there): remembered only once the batch committed.
  for (const t of texts) remember(known, key(t.hash));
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

/** The record of one of this account's messages (null: none). */
export async function turnRecordOf(db: Db, accountId: string, messageId: string): Promise<TurnRecord | null> {
  const [row] = await db.select({ record: turnRecords.record }).from(turnRecords)
    .where(and(eq(turnRecords.accountId, accountId), eq(turnRecords.messageId, messageId)));
  return row?.record ?? null;
}

/** Replaces the record of one of this account's messages (a call line's late tools, lib/trace/call.ts), and its objection column. */
export async function updateTurnRecord(db: Db, accountId: string, messageId: string, record: TurnRecord): Promise<boolean> {
  const rows = await db.update(turnRecords).set({ record, objectionPlay: record.objection?.play ?? null })
    .where(and(eq(turnRecords.accountId, accountId), eq(turnRecords.messageId, messageId)))
    .returning({ id: turnRecords.messageId });
  return rows.length > 0;
}
