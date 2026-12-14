/**
 * Whether a call may start on a version's stored conversation flow (`playbook.flow`), for the places that start or
 * allow calls: Settings › Voice turning buyer calls on (lib/voice/buyer.ts setVoiceBuyerCalls, the live version), the
 * buyer call gate (buyerVoiceGate, the version the call runs on) and the test lab's Start call
 * (app/app/[account]/setup/test-lab/voice-actions.ts, the chosen version). Voice's one answer: voiceRunsFlows with the
 * flow (lib/voice/settings.ts; the problems from lib/voice/flow-support.ts callRunsFlow).
 *
 * Only a problem WITH THE FLOW refuses here: no stored flow, or a flow calls can run, is never a problem, and an engine
 * that follows only the standard steps (voiceRunsFlows' engine reason, no `problems`) keeps its existing path (it runs
 * the standard steps, as before). Server-only callers; the check itself is pure.
 */
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { agentVersions } from "@/db/schema";
import { voiceRunsFlows } from "./settings";
import type { CallFlowProblem } from "./flow-support";

/**
 * The flow problems that keep calls off a version, or null. `flow`: the version's `playbook.flow` as stored;
 * `engine`: the engine the call runs on (default: what voiceRunsFlows reads from the version, as Make live asks).
 */
export function callFlowProblems(version: { voiceSettings: unknown; flow: unknown }, engine?: string): CallFlowProblem[] | null {
  if (version.flow === undefined || version.flow === null) return null;
  const r = voiceRunsFlows(version.voiceSettings, { flow: version.flow, ...(engine ? { engine } : {}) });
  return !r.ok && r.problems?.length ? r.problems : null;
}

/**
 * A version's voice settings and stored flow only (not the whole playbook: the buyer gate runs on every chat poll):
 * by id, or the account's live version (`"live"`). Null when there is none.
 */
export async function versionFlowFacts(db: Db, accountId: string, version: { id: string } | "live"): Promise<{ id: string; voiceSettings: unknown; flow: unknown } | null> {
  const [v] = await db.select({ id: agentVersions.id, voiceSettings: agentVersions.voiceSettings, flow: sql<unknown>`${agentVersions.playbook}->'flow'` })
    .from(agentVersions)
    .where(and(eq(agentVersions.accountId, accountId), version === "live" ? eq(agentVersions.status, "live") : eq(agentVersions.id, version.id)))
    .limit(1);
  return v ?? null;
}
