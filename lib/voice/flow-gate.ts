/**
 * Whether a call may start on a version's stored conversation flow (`playbook.flow`), for the places that start or
 * allow calls: Settings › Voice turning buyer calls on (lib/voice/buyer.ts setVoiceBuyerCalls, the live version), the
 * buyer call gate (buyerVoiceGate, the version the call runs on) and the test lab's Start call
 * (app/app/[account]/setup/test-lab/voice-actions.ts, the chosen version). Voice's one answer: voiceRunsFlows with the
 * flow (lib/voice/settings.ts; the problems from lib/voice/flow-support.ts callRunsFlow).
 *
 * Also a playbook question moved out of its usual step (movedQuestionsOf): chat would ask it there, calls would not.
 *
 * Only a problem WITH THE FLOW refuses here: no stored flow, or a flow calls can run, is never a problem, and an engine
 * that follows only the standard steps (voiceRunsFlows' engine reason, no `problems`) keeps its existing path (it runs
 * the standard steps, as before). Server-only callers; the check itself is pure.
 */
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { agentVersions } from "@/db/schema";
import { resolveFlow } from "@/lib/sales-core/flow";
import { voiceRunsFlows } from "./settings";
import type { CallFlowProblem, MovedQuestion } from "./flow-support";

/**
 * The playbook questions (`playbook.fields`, read as unknown) a company moved out of their usual step: every field that
 * carries a non-empty string `step` key (the step id chat asks it in). `label`: the field's label (else its key);
 * `stepId`: that id; `stepKind` / `stepTitle`: the step's kind and own title when the version's flow
 * (`resolveFlow(flow)`, off steps included) has a step with that id, else undefined. Pure and total: never throws;
 * anything that is not a list of objects gives [].
 *
 * INTERIM: "any field with a `step`" is the voice side's own read, so the gates do not depend on code not on main yet.
 * Replace it with the playbook session's `movedFields(p.fields, resolveFlow(p.flow))` once that is on main (it knows
 * which `step` values are a move and which are the question's default home).
 */
export function movedQuestionsOf(fields: unknown, flow: unknown): MovedQuestion[] {
  const out: MovedQuestion[] = [];
  try {
    if (!Array.isArray(fields)) return out;
    let steps: readonly unknown[] = [];
    try {
      steps = resolveFlow(flow).steps;
    } catch {
      steps = [];
    }
    for (const f of fields as unknown[]) {
      if (typeof f !== "object" || f === null || Array.isArray(f)) continue;
      const field = f as Record<string, unknown>;
      if (typeof field.step !== "string" || !field.step.trim()) continue;
      const stepId = field.step;
      const label = typeof field.label === "string" && field.label.trim() ? field.label : typeof field.key === "string" ? field.key : "";
      const step = steps.find((s): s is Record<string, unknown> => typeof s === "object" && s !== null && (s as { id?: unknown }).id === stepId);
      out.push({
        label, stepId,
        ...(step && typeof step.kind === "string" ? { stepKind: step.kind } : {}),
        ...(step && typeof step.title === "string" && step.title.trim() ? { stepTitle: step.title } : {}),
      });
    }
  } catch {
    // Malformed data: what was read so far.
  }
  return out;
}

/** A playbook's stored flow and fields, read defensively (the playbook type may not declare them). */
export function playbookFlowFacts(playbook: unknown): { flow: unknown; fields: unknown } {
  try {
    const p = playbook as { flow?: unknown; fields?: unknown } | null;
    return { flow: p?.flow, fields: p?.fields };
  } catch {
    return { flow: undefined, fields: undefined };
  }
}

/**
 * The flow problems that keep calls off a version, or null. `flow`: the version's `playbook.flow` as stored; `fields`:
 * its `playbook.fields` (or only those carrying a `step`, as versionFlowFacts reads them), for the moved questions
 * (movedQuestionsOf); `engine`: the engine the call runs on (default: what voiceRunsFlows reads from the version, as
 * Make live asks).
 */
export function callFlowProblems(version: { voiceSettings: unknown; flow: unknown; fields?: unknown }, engine?: string): CallFlowProblem[] | null {
  const movedQuestions = movedQuestionsOf(version.fields, version.flow);
  const flow = version.flow === null ? undefined : version.flow;
  if (flow === undefined && !movedQuestions.length) return null;
  const r = voiceRunsFlows(version.voiceSettings, { flow, movedQuestions, ...(engine ? { engine } : {}) });
  return !r.ok && r.problems?.length ? r.problems : null;
}

/**
 * A version's voice settings, stored flow and moved questions only (not the whole playbook: the buyer gate runs on
 * every chat poll): by id, or the account's live version (`"live"`). `fields` holds only the playbook fields that carry
 * a `step` key (a JSON path filter in the database; [] when none), which is all callFlowProblems reads from them.
 * Null when there is none.
 */
export async function versionFlowFacts(db: Db, accountId: string, version: { id: string } | "live"): Promise<{ id: string; voiceSettings: unknown; flow: unknown; fields: unknown } | null> {
  const [v] = await db.select({
    id: agentVersions.id,
    voiceSettings: agentVersions.voiceSettings,
    flow: sql<unknown>`${agentVersions.playbook}->'flow'`,
    fields: sql<unknown>`jsonb_path_query_array(${agentVersions.playbook}, '$.fields[*] ? (exists(@.step))')`,
  })
    .from(agentVersions)
    .where(and(eq(agentVersions.accountId, accountId), version === "live" ? eq(agentVersions.status, "live") : eq(agentVersions.id, version.id)))
    .limit(1);
  return v ?? null;
}
