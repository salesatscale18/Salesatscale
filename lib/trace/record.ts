/**
 * Writing traces from the app's send sites without ever failing or delaying them: the opener record
 * (lib/simulator/service.ts, lib/channels/whatsapp.ts) and the guarded writer the chat turn uses (lib/agent/turn.ts).
 * A failure logs and returns; the write runs off the reply's path (lib/trace/defer.ts).
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db/types";
import { agentVersions, conversations, sellerAccounts, type AgentVersion } from "@/db/schema";
import { buildId, buildTurnRecord, type TraceVersion } from "./build";
import { resolveTraceKeepDays } from "./retention";
import { deferTrace, hostWaitUntil, type WaitUntil } from "./defer";
import { writeTurnRecord, type TraceRecorder, type TurnRecordWrite } from "./store";
import type { TurnRecord } from "./types";

/** A version row as the trace reads it. */
export function traceVersionOf(v: Pick<AgentVersion, "id" | "version" | "status" | "playbook" | "model" | "effort" | "voiceSettings">): TraceVersion {
  return { id: v.id, number: v.version, status: v.status, playbook: v.playbook, model: v.model, effort: v.effort, voiceSettings: v.voiceSettings };
}

/**
 * Builds the record now, inside the guard (a throw while building, the caller's inputs included, is caught and logged),
 * then writes it off the reply's path (lib/trace/defer.ts: the host's waitUntil when there is one, else awaited).
 * Never throws. Returns false when nothing was built or an awaited write failed; true when written or handed to the host.
 * `waitUntil`: tests only (undefined = the host's).
 */
export async function recordSafely(
  db: Db, build: () => TurnRecordWrite | null, recorder: TraceRecorder = writeTurnRecord, label = "turn", waitUntil?: WaitUntil | null,
): Promise<boolean> {
  let w: TurnRecordWrite | null;
  try {
    w = build();
  } catch (e) {
    console.error(`[trace] ${label} not recorded (build failed)`, e);
    return false;
  }
  if (!w) return false;
  const write = w;
  return (await deferTrace(() => recorder(db, write), waitUntil === undefined ? hostWaitUntil() : waitUntil, label)) !== "failed";
}

/**
 * The record of a fixed opener just stored as `messageId` (kind "opener", no model call): where its question came from
 * and the question used. Reads the conversation's version and the account's keep period, then writes, all off the
 * send's path (deferTrace; the inputs are this call's arguments). Never throws.
 */
export async function recordOpener(
  db: Db, o: { accountId: string; conversationId: string; messageId: string; opening: NonNullable<TurnRecord["parts"]["opening"]>; recorder?: TraceRecorder; waitUntil?: WaitUntil | null },
): Promise<boolean> {
  const out = await deferTrace(async () => {
    const [row] = await db.select({ conv: { isTest: conversations.isTest }, version: agentVersions, keep: sellerAccounts.traceKeepDays })
      .from(conversations)
      .innerJoin(agentVersions, and(eq(agentVersions.id, conversations.agentVersionId), eq(agentVersions.accountId, o.accountId)))
      .innerJoin(sellerAccounts, eq(sellerAccounts.id, conversations.accountId))
      .where(and(eq(conversations.id, o.conversationId), eq(conversations.accountId, o.accountId)));
    if (!row) throw new Error("conversation not found");
    const built = buildTurnRecord({ kind: "opener", channel: "chat", version: traceVersionOf(row.version), promptCode: "opener", build: buildId(), opening: o.opening });
    await (o.recorder ?? writeTurnRecord)(db, {
      messageId: o.messageId, accountId: o.accountId, conversationId: o.conversationId, isTest: row.conv.isTest,
      record: built.record, heavy: null, heavyKeepDays: resolveTraceKeepDays(row.keep), texts: built.texts,
    });
  }, o.waitUntil === undefined ? hostWaitUntil() : o.waitUntil, "opener");
  return out !== "failed";
}
