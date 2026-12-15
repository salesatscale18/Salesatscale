/**
 * Whether a call may start on a version's stored conversation flow (`playbook.flow`), for the places that start or
 * allow calls: Settings › Voice turning buyer calls on (lib/voice/buyer.ts setVoiceBuyerCalls, the live version), the
 * buyer call gate (buyerVoiceGate, the version the call runs on) and the test lab's Start call
 * (app/app/[account]/setup/test-lab/voice-actions.ts, the chosen version). Voice's one answer: voiceRunsFlows with the
 * flow (lib/voice/settings.ts; the problems from lib/voice/flow-support.ts callRunsFlow).
 *
 * Also a playbook question moved out of its usual step (movedQuestionsOf: Make live's definition, failing closed):
 * chat would ask it there, calls would not. And a playbook question marked "Must have" (mustHaveQuestionsOf: Make
 * live's definition, failing closed): chat never quotes without its answer, a call's stage text would still assume.
 *
 * Only a problem WITH THE FLOW refuses here: no stored flow, or a flow calls can run, is never a problem, and an engine
 * that follows only the standard steps (voiceRunsFlows' engine reason, no `problems`) keeps its existing path (it runs
 * the standard steps, as before). Server-only callers; the check itself is pure.
 */
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { agentVersions, type PlaybookField } from "@/db/schema";
import { resolveFlow } from "@/lib/sales-core/flow";
import { movedFields } from "@/lib/agent/step-content";
import { voiceRunsFlows } from "./settings";
import type { CallFlowProblem, MovedQuestion } from "./flow-support";

/** A field read defensively as a playbook field: key, label and stage are strings (lib/agent/service.ts callsMovedQuestions reads them the same way). */
function isReadableField(f: Record<string, unknown>): f is Record<string, unknown> & PlaybookField {
  return typeof f.key === "string" && typeof f.label === "string" && typeof f.stage === "string";
}

/** Whether a stored field carries a home step (a non-empty string `step`, which chat could read as a move). */
function carriesStep(f: Record<string, unknown>): boolean {
  return typeof f.step === "string" && !!f.step.trim();
}

/** The refusal for a question the gate cannot read: "outside its usual step" (no step named), by its label, else its key. */
function unreadableQuestion(f: Record<string, unknown> | null): MovedQuestion {
  try {
    const label = typeof f?.label === "string" && f.label.trim() ? f.label.trim() : typeof f?.key === "string" ? f.key : "";
    return { label };
  } catch {
    return { label: "" };
  }
}

/**
 * The playbook questions (`playbook.fields`, as stored) a company moved out of their default step, for Voice's gates:
 * the same definition as Make live (lib/agent/service.ts callsMovedQuestions): `movedFields(fields, resolveFlow(flow))`
 * (lib/agent/step-content.ts) over the fields readable as playbook fields, each with the step it now lives in (`stepId`;
 * `stepKind` / `stepTitle`: the flow step's kind and own trimmed title). A field whose `step` is its default home, or an
 * id the flow has no question step for, is not moved. movedFields reads each field on its own (and the flow), so the
 * buyer gate's read of only the fields that carry a `step` (versionFlowFacts) gives the same answer as all of them.
 *
 * Imported from step-content.ts directly, not callsMovedQuestions: lib/agent/service.ts reaches lib/voice/buyer.ts
 * (through lib/simulator/service.ts), which imports this file, so importing service.ts here would be a load cycle.
 *
 * FAILS CLOSED where Make live fails open: when a field carries a `step` but cannot be read as a playbook field (or
 * `fields` is not a list and carries one), or reading the fields or the flow throws while a field carries a `step`,
 * that field is returned with no step (movedQuestionProblems: "Calls cannot ask "<label>" outside its usual step yet.")
 * so the gate refuses rather than allowing a call chat would run differently. No field with a `step`: []. Never throws.
 */
export function movedQuestionsOf(fields: unknown, flow: unknown): MovedQuestion[] {
  const unreadable: MovedQuestion[] = [];
  const stepped: Record<string, unknown>[] = [];
  const valid: PlaybookField[] = [];
  try {
    if (!Array.isArray(fields)) {
      const one = typeof fields === "object" && fields !== null ? (fields as Record<string, unknown>) : null;
      return one && carriesStep(one) ? [unreadableQuestion(one)] : [];
    }
    for (const f of fields as unknown[]) {
      if (typeof f !== "object" || f === null || Array.isArray(f)) continue;
      const field = f as Record<string, unknown>;
      if (!carriesStep(field)) continue; // a field with no home step is never moved
      stepped.push(field);
      if (isReadableField(field)) valid.push(field);
      else unreadable.push(unreadableQuestion(field));
    }
  } catch {
    // The fields could not be read: refuse for what carries a `step` so far, else for the read itself.
    return stepped.length ? stepped.map(unreadableQuestion) : [unreadableQuestion(null)];
  }
  if (!valid.length) return unreadable;
  try {
    const resolved = resolveFlow(flow);
    const moved = movedFields(valid, resolved).map((f): MovedQuestion => {
      const stepId = (f as { step?: unknown }).step as string;
      const step = resolved.steps.find((s) => s.id === stepId);
      return {
        label: f.label.trim(), stepId,
        ...(step ? { stepKind: step.kind } : {}),
        ...(step && typeof step.title === "string" && step.title.trim() ? { stepTitle: step.title.trim() } : {}),
      };
    });
    return [...moved, ...unreadable];
  } catch {
    return [...valid.map((f) => unreadableQuestion(f)), ...unreadable];
  }
}

/**
 * The labels of the playbook questions (`playbook.fields`, as stored) marked "Must have", for Voice's gates: the same
 * definition as Make live (lib/agent/service.ts mustHaveQuestions / usesMustHave): a field (an object) whose `stage`
 * is "before_quote" and `ifNoAnswer` is "must_have", by its trimmed label, else its key (a string), else "" (the
 * problem then reads "a question"); in the playbook's order. tests/unit/voice-flow-must-have.test.ts pins that both
 * give the same list on a table of fields.
 *
 * The same predicate, not an import: lib/agent/service.ts reaches lib/voice/buyer.ts at load (service.ts →
 * team-questions/service.ts → channels/whatsapp.ts → agent/turn.ts → callbacks/service.ts → agent/conversation.ts →
 * simulator/service.ts → voice/buyer.ts), which imports this file, so importing service.ts here would be a load
 * cycle; the definition lives only in service.ts (lib/agent/**, not edited here).
 *
 * Every such field carries `ifNoAnswer`, so the buyer gate's read of only the fields that carry a `step` or are marked
 * "Must have" (versionFlowFacts) gives the same answer as all of them.
 *
 * FAILS CLOSED where Make live fails open: `fields` that is not a list but is marked "Must have" (any stage) is
 * refused by its label; a field whose read throws is refused with no label, and a throwing read of the list keeps
 * what was found so far plus one unlabelled question. Never throws.
 */
export function mustHaveQuestionsOf(fields: unknown): string[] {
  const out: string[] = [];
  try {
    if (!Array.isArray(fields)) {
      if (typeof fields !== "object" || fields === null) return [];
      const one = fields as Record<string, unknown>;
      return one.ifNoAnswer === "must_have" ? [unreadableQuestion(one).label] : [];
    }
    for (const f of fields as unknown[]) {
      try {
        if (!f || typeof f !== "object") continue;
        const r = f as { key?: unknown; label?: unknown; stage?: unknown; ifNoAnswer?: unknown };
        if (r.stage !== "before_quote" || r.ifNoAnswer !== "must_have") continue;
        const label = typeof r.label === "string" ? r.label.trim() : "";
        out.push(label || (typeof r.key === "string" ? r.key : ""));
      } catch {
        out.push(""); // this field could not be read: refuse for it
      }
    }
    return out;
  } catch {
    return [...out, ""];
  }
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
 * its `playbook.fields` (or only those carrying a `step` or marked "Must have", as versionFlowFacts reads them), for the
 * moved questions (movedQuestionsOf) and the "Must have" questions (mustHaveQuestionsOf), both Make live's definitions,
 * failing closed on what they cannot read; `engine`: the engine the call runs on (default: what voiceRunsFlows reads from the version, as
 * Make live asks).
 */
export function callFlowProblems(version: { voiceSettings: unknown; flow: unknown; fields?: unknown }, engine?: string): CallFlowProblem[] | null {
  const movedQuestions = movedQuestionsOf(version.fields, version.flow);
  const mustHaveQuestions = mustHaveQuestionsOf(version.fields);
  const flow = version.flow === null ? undefined : version.flow;
  if (flow === undefined && !movedQuestions.length && !mustHaveQuestions.length) return null;
  const r = voiceRunsFlows(version.voiceSettings, { flow, movedQuestions, mustHaveQuestions, ...(engine ? { engine } : {}) });
  return !r.ok && r.problems?.length ? r.problems : null;
}

/**
 * A version's voice settings, stored flow, moved and "Must have" questions only (not the whole playbook: the buyer
 * gate runs on every chat poll): by id, or the account's live version (`"live"`). `fields` holds only the playbook
 * fields that carry a `step` key or whose `ifNoAnswer` is "must_have" (a JSON path filter in the database; [] when
 * none, as for most playbooks; `fields` that is not a list comes back as stored), which is all callFlowProblems reads
 * from them: movedFields decides each field on its own, so the subset gives the same moved questions as the full list
 * (movedQuestionsOf), and every field mustHaveQuestionsOf counts is in it, in the playbook's order.
 * Null when there is none.
 */
export async function versionFlowFacts(db: Db, accountId: string, version: { id: string } | "live"): Promise<{ id: string; voiceSettings: unknown; flow: unknown; fields: unknown } | null> {
  const [v] = await db.select({
    id: agentVersions.id,
    voiceSettings: agentVersions.voiceSettings,
    flow: sql<unknown>`${agentVersions.playbook}->'flow'`,
    // A list: only its fields that carry a `step` or are marked "Must have"; anything else as stored (movedQuestionsOf
    // and mustHaveQuestionsOf read it as the full read does).
    fields: sql<unknown>`case when jsonb_typeof(${agentVersions.playbook}->'fields') = 'array' then jsonb_path_query_array(${agentVersions.playbook}, '$.fields[*] ? (exists(@.step) || @.ifNoAnswer == "must_have")') else ${agentVersions.playbook}->'fields' end`,
  })
    .from(agentVersions)
    .where(and(eq(agentVersions.accountId, accountId), version === "live" ? eq(agentVersions.status, "live") : eq(agentVersions.id, version.id)))
    .limit(1);
  return v ?? null;
}
