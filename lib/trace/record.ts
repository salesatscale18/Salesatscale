/**
 * Writing traces from the app's send sites without ever failing them: the opener record (lib/simulator/service.ts,
 * lib/channels/whatsapp.ts) and the guarded writer the chat turn uses (lib/agent/turn.ts). A failure logs and returns.
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db/types";
import { agentVersions, conversations, sellerAccounts, type AgentVersion } from "@/db/schema";
import { buildId, buildTurnRecord, type TraceVersion } from "./build";
import { resolveTraceKeepDays } from "./retention";
import { writeTurnRecord, type TraceRecorder, type TurnRecordWrite } from "./store";
import type { TurnRecord } from "./types";

/** A version row as the trace reads it. */
export function traceVersionOf(v: Pick<AgentVersion, "id" | "version" | "status" | "playbook" | "model" | "effort" | "voiceSettings">): TraceVersion {
  return { id: v.id, number: v.version, status: v.status, playbook: v.playbook, model: v.model, effort: v.effort, voiceSettings: v.voiceSettings };
}

/** Writes with `recorder` (the store's by default); a failure logs and returns false. Never throws. */
export async function recordSafely(db: Db, build: () => TurnRecordWrite | null, recorder: TraceRecorder = writeTurnRecord, label = "turn"): Promise<boolean> {
  try {
    const w = build();
    if (!w) return false;
    await recorder(db, w);
    return true;
  } catch (e) {
    console.error(`[trace] ${label} not recorded`, e);
    return false;
  }
}

/**
 * The record of a fixed opener just stored as `messageId` (kind "opener", no model call): where its question came from
 * and the question used. Reads the conversation's version and the account's keep period. Never throws.
 */
export async function recordOpener(
  db: Db, o: { accountId: string; conversationId: string; messageId: string; opening: NonNullable<TurnRecord["parts"]["opening"]>; recorder?: TraceRecorder },
): Promise<boolean> {
  try {
    const [row] = await db.select({ conv: { isTest: conversations.isTest }, version: agentVersions, keep: sellerAccounts.traceKeepDays })
      .from(conversations)
      .innerJoin(agentVersions, and(eq(agentVersions.id, conversations.agentVersionId), eq(agentVersions.accountId, o.accountId)))
      .innerJoin(sellerAccounts, eq(sellerAccounts.id, conversations.accountId))
      .where(and(eq(conversations.id, o.conversationId), eq(conversations.accountId, o.accountId)));
    if (!row) return false;
    return await recordSafely(db, () => {
      const built = buildTurnRecord({ kind: "opener", channel: "chat", version: traceVersionOf(row.version), promptCode: "opener", build: buildId(), opening: o.opening });
      return {
        messageId: o.messageId, accountId: o.accountId, conversationId: o.conversationId, isTest: row.conv.isTest,
        record: built.record, heavy: null, heavyKeepDays: resolveTraceKeepDays(row.keep), texts: built.texts,
      };
    }, o.recorder, "opener");
  } catch (e) {
    console.error("[trace] opener not recorded", e);
    return false;
  }
}
