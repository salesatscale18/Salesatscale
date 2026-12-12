/**
 * Loading what the conversation pages show of agent traces (WP2). Every read is scoped by account id; the callers
 * (app/app/[account]/trace-actions.ts and the pages) resolve the account and the viewer's role on the server.
 *
 * - The thread loads only the small `record` of its replies (one query by conversation), and only while
 *   "Show agent steps" is on.
 * - A reply's details load on demand: the fact texts it names, its version's current playbook hash, and for
 *   platform staff the cost, the raw tool names and what the agent read (heavy) while kept.
 * - The instructions text loads on its own, platform staff only.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { agentVersions, conversations, knowledgeFacts, sources, toolCalls, turnRecords } from "@/db/schema";
import { writeAudit, type Actor } from "@/lib/accounts/audit";
import { estimateCostMicros } from "@/lib/ai/models";
import { messages as i18n, type MessageKey } from "@/lib/i18n";
import { playbookText } from "./build";
import { deleteTraceHeavy } from "./retention";
import { traceTextOf } from "./store";
import type { TurnHeavy } from "./types";
import { heavyStateOf, turnDetail, turnLine, type FactNow, type Translate, type TurnDetailView, type TurnLineView } from "./view";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isTraceId = (v: unknown): v is string => typeof v === "string" && UUID.test(v);

/** A tool's plain label, as the thread's chips name it ("Looked up knowledge"); never its internal name. */
export function traceToolLabel(name: string, t: Translate): string {
  return i18n.en[`conv.tool.${name}` as MessageKey] ?? t("conv.tool.other");
}

/**
 * The collapsed lines of one of this account's conversations, by message id, and whether any reply still keeps what
 * the agent read. One query; `heavy` itself is never read (only whether it is set).
 */
export async function turnLinesFor(db: Db, accountId: string, conversationId: string, t: Translate): Promise<{ lines: Record<string, TurnLineView>; anyHeld: boolean }> {
  const rows = await db.select({ messageId: turnRecords.messageId, record: turnRecords.record, heavyHeld: sql<boolean>`${turnRecords.heavy} is not null` })
    .from(turnRecords)
    .where(and(eq(turnRecords.accountId, accountId), eq(turnRecords.conversationId, conversationId)))
    .orderBy(asc(turnRecords.createdAt));
  const lines: Record<string, TurnLineView> = {};
  for (const r of rows) lines[r.messageId] = turnLine(r.record, t);
  return { lines, anyHeld: rows.some((r) => r.heavyHeld === true) };
}

export type TraceViewer = { accountId: string; slug: string; platform: boolean };

/**
 * The opened view of one of this account's replies, or null when the account has no such record (another account's
 * message reads as not found). Platform fields and what the agent read are only loaded and built for platform staff.
 */
export async function turnDetailFor(db: Db, viewer: TraceViewer, messageId: string, t: Translate): Promise<TurnDetailView | null> {
  if (!isTraceId(messageId)) return null;
  const [row] = await db.select({
    record: turnRecords.record, heavyKeepDays: turnRecords.heavyKeepDays, heavyHeld: sql<boolean>`${turnRecords.heavy} is not null`,
    // What the agent read: only selected for platform staff.
    ...(viewer.platform ? { heavy: turnRecords.heavy } : {}),
  }).from(turnRecords)
    .where(and(eq(turnRecords.accountId, viewer.accountId), eq(turnRecords.messageId, messageId)));
  if (!row) return null;
  const record = row.record;
  const factIds = [...new Set(record.knowledge.flatMap((k) => k.facts.map((f) => f.id)).filter(isTraceId))];
  const versionId = record.governed.agentVersionId;
  const [facts, version, calls] = await Promise.all([
    factIds.length
      ? db.select({ id: knowledgeFacts.id, statement: knowledgeFacts.statement, sourceTitle: sources.title }).from(knowledgeFacts)
        .leftJoin(sources, and(eq(sources.id, knowledgeFacts.sourceId), eq(sources.accountId, viewer.accountId)))
        .where(and(eq(knowledgeFacts.accountId, viewer.accountId), inArray(knowledgeFacts.id, factIds)))
      : Promise.resolve([]),
    versionId && isTraceId(versionId)
      ? db.select({ playbook: agentVersions.playbook, model: agentVersions.model, effort: agentVersions.effort, voiceSettings: agentVersions.voiceSettings }).from(agentVersions)
        .where(and(eq(agentVersions.accountId, viewer.accountId), eq(agentVersions.id, versionId))).then((r) => r[0] ?? null)
      : Promise.resolve(null),
    viewer.platform
      ? db.select({ name: toolCalls.name }).from(toolCalls).where(and(eq(toolCalls.accountId, viewer.accountId), eq(toolCalls.messageId, messageId))).orderBy(asc(toolCalls.sequence))
      : Promise.resolve([]),
  ]);
  const factMap: Record<string, FactNow> = {};
  for (const f of facts) factMap[f.id] = { statement: f.statement, sourceTitle: f.sourceTitle };
  // The hash the version's playbook has now, computed the way the record's was (calls include the voice settings).
  const editedSince = version ? playbookText(version, { call: record.channel === "call" }).hash !== record.governed.playbookHash : null;
  const tokens = record.model.tokens;
  const base = `/app/${viewer.slug}`;
  return turnDetail(record, {
    platform: viewer.platform,
    facts: factMap,
    playbookEditedSince: editedSince,
    links: { fact: (id) => `${base}/setup/knowledge?panel=${id}`, source: (id) => `${base}/setup/sources/${id}` },
    ...(viewer.platform ? {
      costMicros: tokens ? estimateCostMicros(record.model.id, { inputTokens: tokens.in, outputTokens: tokens.out, cacheReadTokens: tokens.cacheRead, cacheWriteTokens: tokens.cacheWrite }) : null,
      heavy: "heavy" in row ? (row.heavy as TurnHeavy | null) : null,
      heavyState: heavyStateOf({ heavyHeld: row.heavyHeld === true, heavyKeepDays: row.heavyKeepDays }, record),
      keptDays: row.heavyKeepDays,
      rawTools: calls.map((c) => c.name),
    } : {}),
  }, t, (name) => traceToolLabel(name, t));
}

/** The instructions text a reply was written with (platform staff only; the caller checks the role). Null: none stored. */
export async function traceInstructionsFor(db: Db, accountId: string, messageId: string): Promise<string | null> {
  if (!isTraceId(messageId)) return null;
  const [row] = await db.select({ hash: turnRecords.stableHash }).from(turnRecords)
    .where(and(eq(turnRecords.accountId, accountId), eq(turnRecords.messageId, messageId)));
  if (!row?.hash) return null;
  const text = await traceTextOf(db, accountId, row.hash);
  return text?.kind === "instructions" ? text.body : null;
}

/**
 * Who may delete what the agent read in a conversation: the same gate as deleting a call recording
 * (lib/voice/recording-playback.ts mayDeleteRecordings): account admins and a super admin acting in the account.
 * Today every member is seller_admin (the member_role enum has only that value).
 */
export const mayDeleteTraceRead = (access: { role: string }) => access.role === "seller_admin" || access.role === "platform_admin";

/**
 * "Delete what the agent read" on a conversation: `heavy` is removed from every reply of it (the records stay) and
 * the deletion is audited. "forbidden" for a role that may not delete; "not_found" when this account has no such
 * conversation.
 */
export async function deleteTraceRead(
  db: Db, access: { role: string; actor: Actor }, accountId: string, conversationId: string,
): Promise<{ ok: true; rows: number } | { ok: false; reason: "forbidden" | "not_found" }> {
  if (!mayDeleteTraceRead(access)) return { ok: false, reason: "forbidden" };
  if (!isTraceId(conversationId)) return { ok: false, reason: "not_found" };
  const [conv] = await db.select({ id: conversations.id, leadId: conversations.leadId }).from(conversations)
    .where(and(eq(conversations.id, conversationId), eq(conversations.accountId, accountId)));
  if (!conv) return { ok: false, reason: "not_found" };
  const rows = await deleteTraceHeavy(db, accountId, conversationId);
  await writeAudit(db, access.actor, { accountId, action: "trace.heavy_deleted", targetType: "conversation", targetId: conversationId, details: { replies: rows } });
  return { ok: true, rows };
}
