/**
 * How long an agent trace keeps what the model read (`turn_records.heavy`: the per-turn context and the tool results
 * as the model got them; it holds buyer data). Owner, 10 Dec 2026: 90 days by default, a company setting for the
 * period (with "never expire"), and manual deletion. The same pattern as call recordings (lib/voice/recording-settings.ts
 * and recording-playback.ts):
 * - the same periods (30, 90, 180, 365 days, 0 = until deleted), stored on the account (seller_accounts.trace_keep_days;
 *   null = the default);
 * - the period is stamped on each row when it is written (turn_records.heavy_keep_days), so a change applies to new
 *   replies only, as a recording keeps the period it was recorded with;
 * - a sweep nulls `heavy` once the stamped period has passed (never with 0); the record itself stays;
 * - a manual delete nulls `heavy` and the stamped period (as a deleted recording: "deleted", not "kept N days").
 * Test conversations use the same company setting.
 */
import { and, asc, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import type { Db } from "@/db/types";
import { sellerAccounts, turnRecords } from "@/db/schema";
import { writeAudit, type Actor } from "@/lib/accounts/audit";

export const TRACE_KEEP_DAYS = [30, 90, 180, 365, 0] as const;
export type TraceKeepDays = (typeof TRACE_KEEP_DAYS)[number];
/** Kept until deleted when the period is this. */
export const TRACE_KEEP_UNTIL_DELETED = 0;
export const DEFAULT_TRACE_KEEP_DAYS: TraceKeepDays = 90;

/**
 * One of TRACE_KEEP_DAYS, or null for anything else. Only an integer number or a string of digits only counts
 * ("90", 90); whitespace, "", " 90", "090", "90.0", "0.0", "1e2", [], [90], booleans and null are not a value.
 */
export function traceKeepDaysOf(v: unknown): TraceKeepDays | null {
  let n: number;
  if (typeof v === "number") n = v;
  else if (typeof v === "string" && /^\d+$/.test(v) && String(Number(v)) === v) n = Number(v);
  else return null;
  return Number.isInteger(n) && (TRACE_KEEP_DAYS as readonly number[]).includes(n) ? (n as TraceKeepDays) : null;
}

/** The company's keep period with the default filled in (pure). */
export function resolveTraceKeepDays(stored: number | null | undefined): TraceKeepDays {
  return traceKeepDaysOf(stored) ?? DEFAULT_TRACE_KEEP_DAYS;
}

/** A form value (Settings, WP2): one of TRACE_KEEP_DAYS, anything else the default. */
export function parseTraceKeepDays(form: { get(name: string): unknown }, name = "traceKeepDays"): TraceKeepDays {
  return traceKeepDaysOf(form.get(name)) ?? DEFAULT_TRACE_KEEP_DAYS;
}

/**
 * Saves the company's keep period. Audited. Refuses a value outside TRACE_KEEP_DAYS ("invalid"). The caller checks
 * access (as the other company settings). A change applies to replies written from now on.
 */
export async function saveTraceKeepDays(db: Db, actor: Actor, accountId: string, days: unknown): Promise<"saved" | "unchanged" | "invalid" | "not_found"> {
  const next = traceKeepDaysOf(days);
  if (next === null) return "invalid";
  const [row] = await db.select({ d: sellerAccounts.traceKeepDays }).from(sellerAccounts).where(eq(sellerAccounts.id, accountId));
  if (!row) return "not_found";
  if (row.d !== null && resolveTraceKeepDays(row.d) === next) return "unchanged";
  await db.update(sellerAccounts).set({ traceKeepDays: next }).where(eq(sellerAccounts.id, accountId));
  await writeAudit(db, actor, { accountId, action: "trace.keep_days_changed", targetType: "account", targetId: accountId, details: { keepDays: next } });
  return "saved";
}

/** The rows whose `heavy` is due to expire at `now` (pure): still held, a period above 0, written longer ago than it. */
export function traceHeavyExpiredWhere(now: Date): SQL {
  return and(
    isNotNull(turnRecords.heavy),
    sql`coalesce(${turnRecords.heavyKeepDays}, ${DEFAULT_TRACE_KEEP_DAYS}) > 0`,
    sql`${turnRecords.createdAt} + make_interval(days => coalesce(${turnRecords.heavyKeepDays}, ${DEFAULT_TRACE_KEEP_DAYS})) < ${now.toISOString()}::timestamptz`,
  )!;
}

/**
 * The keep period ran out: `heavy` is set to null (the record stays, and the stamped period, so the UI can say "kept
 * N days"). With `limit`, at most that many rows (oldest first). The daily cron uses sweepTraceHeavy. Returns how many rows.
 */
export async function expireTraceHeavy(db: Db, now = new Date(), limit?: number): Promise<number> {
  // With a limit: at most that many rows in this statement (the oldest first), so one run's work is bounded.
  const where = limit === undefined ? traceHeavyExpiredWhere(now)
    : inArray(turnRecords.messageId, db.select({ id: turnRecords.messageId }).from(turnRecords).where(traceHeavyExpiredWhere(now))
      .orderBy(asc(turnRecords.createdAt)).limit(Math.max(1, Math.floor(limit))));
  const rows = await db.update(turnRecords).set({ heavy: null }).where(where).returning({ id: turnRecords.messageId });
  return rows.length;
}

/** One cron run's bound: batches of TRACE_EXPIRE_BATCH rows, at most TRACE_EXPIRE_MAX_BATCHES of them. */
export const TRACE_EXPIRE_BATCH = 2000;
export const TRACE_EXPIRE_MAX_BATCHES = 10;

/**
 * The daily sweep (app/api/cron/trace-retention): expireTraceHeavy in bounded batches until a batch comes back short
 * or the run's bound is reached; what is left goes on the next run. Idempotent: a row already expired is not matched
 * again. Returns counts only (rows expired, batches run, whether more may be waiting).
 */
export async function sweepTraceHeavy(db: Db, now = new Date(), opts: { batch?: number; maxBatches?: number } = {}): Promise<{ expired: number; batches: number; more: boolean }> {
  const batch = Math.max(1, Math.floor(opts.batch ?? TRACE_EXPIRE_BATCH));
  const maxBatches = Math.max(1, Math.floor(opts.maxBatches ?? TRACE_EXPIRE_MAX_BATCHES));
  let expired = 0;
  for (let batches = 1; batches <= maxBatches; batches++) {
    const n = await expireTraceHeavy(db, now, batch);
    expired += n;
    if (n < batch) return { expired, batches, more: false };
  }
  return { expired, batches: maxBatches, more: true };
}

/**
 * Manual deletion (the button comes with WP2, which checks the role): what the model read is removed from every reply of
 * this account's conversation; the records stay. The stamped period is cleared, as a deleted recording's. Returns how many rows.
 */
export async function deleteTraceHeavy(db: Db, accountId: string, conversationId: string): Promise<number> {
  const rows = await db.update(turnRecords).set({ heavy: null, heavyKeepDays: null })
    .where(and(eq(turnRecords.accountId, accountId), eq(turnRecords.conversationId, conversationId), isNotNull(turnRecords.heavy)))
    .returning({ id: turnRecords.messageId });
  return rows.length;
}
