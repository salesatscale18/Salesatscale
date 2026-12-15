/**
 * Agent versions, deal state, knowledge facts and conversations (P4.1, P4.5,
 * P4.7, P4.8). Scoped by account id everywhere.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { cache } from "react";
import { and, asc, count, desc, eq, inArray, isNull, like, max, ne, notLike, or, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { atomic } from "@/db/atomic";
import {
  agentVersions, auditLog, catalogItems, catalogVersions, conversations, dealStates, knowledgeFacts, leadEvents, leads, messages, sellerAccounts, toolCalls,
  type AgentVersion, type DealFieldValue, type Playbook, type PlaybookField,
} from "@/db/schema";
import { writeAudit, type Actor } from "@/lib/accounts/audit";
import { modelFor } from "@/lib/ai/models";
import { defaultPlaybook } from "./playbook";
import { maxDiscountBpOf, syncPlaybookOffers, type PlaybookWithOffers } from "./offer-settings";
import { playsWithStoredActs } from "./core/offer-place";
import { askedCount, askedKey, isReservedFieldKey, PRICE_ASKED_KEY, RECOMMENDATION_CONFIRMED_KEY } from "./core/facts";
import { applyObjection, objectionAttemptsOf, type ObjectionInput } from "./core/objections";
import { answeredQuestionKey, normalizeQuestion, QUESTION_PREFIX, questionSourceLabel, type FactStatus } from "./knowledge";
import { deliverTeamAnswers, openTeamQuestions, recordTeamAnswer } from "@/lib/team-questions/service";
import { defaultTransport, type TwilioTransport } from "@/lib/channels/twilio";
import { PRACTICE_CHANNEL } from "@/lib/practice/channel";
import { homePriceListLive } from "@/lib/accounts/home-prices";
import { cleanVersionName } from "./version-label";
import { resolveFlow, validateFlow } from "@/lib/sales-core/flow";
import { voiceMode, voiceRunsFlows } from "@/lib/voice/settings";
import type { MovedQuestion } from "@/lib/voice/flow-support";
import { movedFields } from "./step-content";
import { flowQuestionFilter } from "@/lib/flow-test/knowledge";
import { FLOW_SCENARIO_PREFIX } from "@/lib/flow-test/config";

/** The agent model for new versions: AGENT_MODEL, else the role default (lib/ai/models.ts). */
export const DEFAULT_MODEL = modelFor("agent");

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------

async function byStatus(db: Db, accountId: string, status: "draft" | "live") {
  const [v] = await db.select().from(agentVersions).where(and(eq(agentVersions.accountId, accountId), eq(agentVersions.status, status)));
  return v ?? null;
}

/** The live version, or null. Cached per request (Overview, Playbook and Go live read it). */
export const liveVersion = cache(async (db: Db, accountId: string) => byStatus(db, accountId, "live"));

/** The playbook the seller's team works against: live, else the draft, else none yet (read-only). One query. */
export async function currentPlaybook(db: Db, accountId: string) {
  const [v] = await db
    .select({ playbook: agentVersions.playbook })
    .from(agentVersions)
    .where(and(eq(agentVersions.accountId, accountId), inArray(agentVersions.status, ["live", "draft"])))
    .orderBy(sql`case when ${agentVersions.status} = 'live' then 0 else 1 end`)
    .limit(1);
  return v?.playbook ?? null;
}

/** The draft to edit and test, created from the live version (or defaults) when missing. */
export async function ensureDraftVersion(db: Db, accountId: string): Promise<AgentVersion> {
  const existing = await byStatus(db, accountId, "draft");
  if (existing) return existing;
  const live = await byStatus(db, accountId, "live");
  const [account] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, accountId));
  const [{ top }] = await db.select({ top: max(agentVersions.version) }).from(agentVersions).where(eq(agentVersions.accountId, accountId));
  try {
    await db.insert(agentVersions).values({
      id: randomUUID(),
      accountId,
      version: (top ?? 0) + 1,
      status: "draft",
      playbook: live?.playbook ?? defaultPlaybook(account.tradeName, account.maxDiscountBp),
      model: live?.model ?? DEFAULT_MODEL,
      effort: live?.effort ?? "medium",
      // Voice settings travel with the playbook (publish and rollback move whole rows, so they keep theirs).
      voiceSettings: live?.voiceSettings ?? null,
    });
  } catch (e) {
    const winner = await byStatus(db, accountId, "draft");
    if (winner) return winner;
    throw e;
  }
  return (await byStatus(db, accountId, "draft"))!;
}

export async function saveDraftPlaybook(db: Db, accountId: string, playbook: PlaybookWithOffers, changeNote?: string) {
  const draft = await ensureDraftVersion(db, accountId);
  // A stored offers list stays in step with the discount limit (a write that only set maxDiscountBp moves the General row).
  // A card's offer move is kept for a writer that sends the card without it (lib/agent/core/offer-place.ts).
  await db.update(agentVersions).set({ playbook: syncPlaybookOffers(playsWithStoredActs(playbook, draft.playbook)), changeNote: changeNote ?? draft.changeNote }).where(and(eq(agentVersions.id, draft.id), eq(agentVersions.status, "draft")));
}

export async function listVersions(db: Db, accountId: string) {
  return db.select().from(agentVersions).where(eq(agentVersions.accountId, accountId)).orderBy(desc(agentVersions.version));
}

/*
 * Saved versions (owner, 4 Dec). Saves to the playbook and Voice settings go to
 * the working draft, as before. "Save version" turns the draft row itself into
 * a saved version (status "retired" in the database; the UI says "Saved") with
 * an optional name (its changeNote) and starts a new draft as a copy of it.
 * "Make live" moves any saved version to live and the old live one back to
 * saved, after the checks that apply to a version. A saved row is never edited
 * after its save except its name and its live state, and those writes keep its
 * `updatedAt`, which is therefore its save date (lib/agent/version-label.ts).
 */

/** Keeps a row's updatedAt as it is (the save date of a saved or live version). */
const keepUpdatedAt = sql`${agentVersions.updatedAt}`;

export type SaveVersionResult = { version: number; versionId: string; draftVersion: number };

/**
 * Saves the working draft as a version and starts a new draft as its copy
 * (playbook, model, effort, voice settings). `name`: undefined keeps the
 * draft's changeNote; a string is cleaned (≤40 characters, empty → no name).
 * Test chats and calls on the draft stay with the saved version. Null when
 * there is no draft (or another save won the race).
 */
export async function saveVersion(db: Db, actor: Actor, accountId: string, name?: string | null, now = new Date()): Promise<SaveVersionResult | null> {
  const draft = await byStatus(db, accountId, "draft");
  if (!draft) return null;
  const changeNote = name === undefined ? draft.changeNote : cleanVersionName(name);
  const [{ top }] = await db.select({ top: max(agentVersions.version) }).from(agentVersions).where(eq(agentVersions.accountId, accountId));
  const next = Math.max(top ?? 0, draft.version) + 1;
  try {
    await atomic(db, (q) => [
      q.update(agentVersions).set({ status: "retired", changeNote, updatedAt: now }).where(and(eq(agentVersions.id, draft.id), eq(agentVersions.status, "draft"))),
      q.insert(agentVersions).values({
        id: randomUUID(), accountId, version: next, status: "draft",
        playbook: draft.playbook, model: draft.model, effort: draft.effort, voiceSettings: draft.voiceSettings ?? null,
      }),
    ]);
  } catch {
    // A save at the same moment took this draft (the version number or the one-draft index): nothing was written.
    return null;
  }
  await writeAudit(db, actor, { accountId, action: "agent.version_saved", targetType: "agent_version", targetId: draft.id, details: { version: draft.version, name: changeNote } });
  return { version: draft.version, versionId: draft.id, draftVersion: next };
}

/**
 * A check that keeps a version from going live: no published catalog with an active product, no live home price list,
 * a stored conversation flow that fails the free flow check (lib/sales-core validateFlow), or (`calls`) a stored flow
 * or a moved question that calls cannot run yet for a company that takes calls (makeLiveCallsProblem).
 */
export type MakeLiveProblem = "catalog" | "prices" | "flow" | "calls";

/**
 * Whether the company takes calls (the Voice session's ruling, 14 Dec 2026): exactly the two facts the buyer call gate
 * starts with (lib/voice/buyer.ts buyerVoiceGate): the platform voice mode is not "off", and the account has not
 * turned buyer calls off (Settings › Voice). No per-lead gate (consent, hours, spend cap, live state).
 */
export function takesCalls(account: { voiceBuyerCallsOff: boolean }, env: Record<string, string | undefined> = process.env): boolean {
  return voiceMode(env) !== "off" && !account.voiceBuyerCallsOff;
}

/**
 * The playbook questions a company moved out of their default step, as Voice's check reads them (lib/voice/flow-support.ts
 * MovedQuestion): `movedFields(fields, resolveFlow(flow))` (lib/agent/step-content.ts), each with the step it now lives
 * in: its id, kind and own stored title (when the flow step has one). `fields` and `flow` as stored (read defensively:
 * anything that is not a playbook field is skipped). Pure and total.
 * On a thrown read it returns [] (fails open at Make live); Voice's own gates at the calls switch and at call start still refuse.
 */
export function callsMovedQuestions(fields: unknown, flow: unknown): MovedQuestion[] {
  try {
    if (!Array.isArray(fields)) return [];
    const valid = (fields as unknown[]).filter((f): f is PlaybookField => {
      if (typeof f !== "object" || f === null || Array.isArray(f)) return false;
      const r = f as Record<string, unknown>;
      return typeof r.key === "string" && typeof r.label === "string" && typeof r.stage === "string";
    });
    if (!valid.length) return [];
    const resolved = resolveFlow(flow);
    return movedFields(valid, resolved).map((f) => {
      const stepId = (f as { step?: unknown }).step as string;
      const step = resolved.steps.find((s) => s.id === stepId);
      return {
        label: f.label.trim(), stepId,
        ...(step ? { stepKind: step.kind } : {}),
        ...(step && typeof step.title === "string" && step.title.trim() ? { stepTitle: step.title.trim() } : {}),
      };
    });
  } catch {
    return [];
  }
}

/**
 * The Make live reason for a version with a "Must have" question while the company takes calls (UX review, 15 Dec
 * 2026): one plain sentence naming the first such question (`questions`, in the playbook's order), with " (and {n}
 * more)" when there are several.
 */
export function mustHaveCallsReason(questions: readonly string[]): string {
  const [first = "", ...rest] = questions;
  const more = rest.length ? ` (and ${rest.length} more)` : "";
  return `The question "${first}"${more} is set to "Must have", which works in chat only for now. Change it to "Quote on a stated assumption after two asks", or turn off buyer calls in Settings > Voice, to make this version live.`;
}

/** The questions (their labels, in order) a version's fields (as stored, read defensively) mark "Must have" (design 2C). */
export function mustHaveQuestions(fields: unknown): string[] {
  if (!Array.isArray(fields)) return [];
  return fields.flatMap((f) => {
    if (!f || typeof f !== "object") return [];
    const r = f as { key?: unknown; label?: unknown; stage?: unknown; ifNoAnswer?: unknown };
    if (r.stage !== "before_quote" || r.ifNoAnswer !== "must_have") return [];
    const label = typeof r.label === "string" ? r.label.trim() : "";
    return [label || (typeof r.key === "string" ? r.key : "")];
  });
}

/** Whether a version's fields (as stored, read defensively) mark a question "Must have" (design 2C). */
export function usesMustHave(fields: unknown): boolean {
  return mustHaveQuestions(fields).length > 0;
}

/**
 * Why a version cannot go live because of calls (owner, 14 Dec 2026: "a version that uses something calls cannot run
 * yet cannot be made live for a company that takes calls, with a plain message"), or null. Asked only for a company
 * that takes calls, and only when a flow other than the standard one is stored (absent, or a stored flow equal to the
 * standard flow, is the standard one) or a playbook question was moved out of its default step (callsMovedQuestions;
 * `fields`: the version's `playbook.fields`). The answer and its reason (one plain sentence) are Voice's own
 * (lib/voice/settings.ts voiceRunsFlows with the flow and the moved questions: the engine, then
 * lib/voice/flow-support.ts callRunsFlow and movedQuestionProblems). A flow that fails the flow check is also the
 * `flow` problem; Voice refuses it too. Pure. The one place Make live asks Voice; the test lab's alert and the
 * Conversation flow screen show the same reason text.
 */
export function makeLiveCallsProblem(o: { flow: unknown; fields?: unknown; voiceSettings: unknown; takesCalls: boolean }): string | null {
  if (!o.takesCalls) return null;
  // "If the buyer does not answer" (design 2C): "Must have" reaches the shared create_quote gate, and calls have no
  // wording for it yet (Voice words the call side), so a version that uses it is not made live while calls are taken.
  const mustHave = mustHaveQuestions(o.fields);
  if (mustHave.length) return mustHaveCallsReason(mustHave);
  const movedQuestions = callsMovedQuestions(o.fields, o.flow);
  const stored = o.flow === undefined || o.flow === null ? null : validateFlow(o.flow);
  const standard = !stored || (stored.ok && stored.value === undefined);
  if (standard && !movedQuestions.length) return null;
  const calls = voiceRunsFlows(o.voiceSettings, { ...(standard ? {} : { flow: o.flow }), movedQuestions });
  return calls.ok ? null : calls.reason;
}

/**
 * The go-live checks that apply to an agent version (lib/accounts/go-live.ts
 * "catalog" and "prices"): the agent needs products to sell and a live price
 * list to quote from. The playbook names no catalog items, so there is no
 * per-version item check beyond these. With the version's playbook: its flow
 * passes the flow check ("flow") and, when a flow other than the standard one
 * is stored and the company takes calls, calls can run it ("calls";
 * `voiceSettings`: the version's own, `env`: for tests).
 */
export async function makeLiveProblems(
  db: Db, accountId: string, playbook?: unknown, version: { voiceSettings?: unknown; env?: Record<string, string | undefined> } = {},
): Promise<MakeLiveProblem[]> {
  return (await makeLiveChecks(db, accountId, playbook, version)).problems;
}

/** makeLiveProblems with the `calls` problem's reason text (Voice's words; null when there is no such problem). */
export async function makeLiveChecks(
  db: Db, accountId: string, playbook?: unknown, version: { voiceSettings?: unknown; env?: Record<string, string | undefined> } = {},
): Promise<{ problems: MakeLiveProblem[]; callsReason: string | null }> {
  const [[items], prices] = await Promise.all([
    db.select({ n: count() }).from(catalogItems)
      .innerJoin(catalogVersions, and(eq(catalogVersions.id, catalogItems.catalogVersionId), eq(catalogVersions.status, "published")))
      .where(and(eq(catalogItems.accountId, accountId), eq(catalogItems.active, true))),
    homePriceListLive(db, accountId),
  ]);
  // The version's own flow (when given): the free flow check against its own settings and stage texts.
  const p = (playbook ?? null) as { flow?: unknown; fields?: unknown; settings?: unknown; stages?: unknown } | null;
  const flowOk = !p || validateFlow(p.flow, { settings: p.settings, stages: p.stages }).ok;
  // Calls: asked only for a stored flow other than the standard one, or a moved question (the account is read only then).
  let callsReason: string | null = null;
  const stored = p && p.flow !== undefined && p.flow !== null ? validateFlow(p.flow) : null;
  if (p && ((stored && !(stored.ok && stored.value === undefined)) || callsMovedQuestions(p.fields, p.flow).length || usesMustHave(p.fields))) {
    const [account] = await db.select({ voiceBuyerCallsOff: sellerAccounts.voiceBuyerCallsOff }).from(sellerAccounts).where(eq(sellerAccounts.id, accountId));
    callsReason = makeLiveCallsProblem({ flow: p.flow, fields: p.fields, voiceSettings: version.voiceSettings, takesCalls: !!account && takesCalls(account, version.env) });
  }
  const problems: MakeLiveProblem[] = [
    ...(Number(items?.n ?? 0) > 0 ? [] : ["catalog" as const]), ...(prices ? [] : ["prices" as const]),
    ...(flowOk ? [] : ["flow" as const]), ...(callsReason === null ? [] : ["calls" as const]),
  ];
  return { problems, callsReason };
}

export type MakeLiveResult =
  | { ok: true; version: number; /** The version that was live before (Undo makes it live again), or null. */ previousId: string | null }
  | { ok: false; reason: "not_found" | "not_saved" }
  | { ok: false; reason: "checks"; problems: MakeLiveProblem[]; /** The `calls` problem's reason text (Voice's words); only with that problem. */ callsReason?: string };

/**
 * A saved version becomes live; the live one goes back to saved; the
 * playbook's discount limit becomes the account's quote limit. Runs the
 * version checks first (makeLiveProblems) unless `checks: false` (the
 * one-step publish of existing callers). Both rows keep their save dates.
 */
export async function makeLive(
  db: Db, actor: Actor, accountId: string, versionId: string, opts: { now?: Date; checks?: boolean } = {},
): Promise<MakeLiveResult> {
  const now = opts.now ?? new Date();
  const [target] = await db.select().from(agentVersions).where(and(eq(agentVersions.id, versionId), eq(agentVersions.accountId, accountId)));
  if (!target) return { ok: false, reason: "not_found" };
  if (target.status !== "retired") return { ok: false, reason: "not_saved" };
  if (opts.checks !== false) {
    const { problems, callsReason } = await makeLiveChecks(db, accountId, target.playbook, { voiceSettings: target.voiceSettings });
    if (problems.length) return { ok: false, reason: "checks", problems, ...(callsReason ? { callsReason } : {}) };
  }
  const old = await byStatus(db, accountId, "live");
  await atomic(db, (q) => [
    q.update(agentVersions).set({ status: "retired", updatedAt: keepUpdatedAt }).where(and(eq(agentVersions.accountId, accountId), eq(agentVersions.status, "live"))),
    q.update(agentVersions).set({ status: "live", publishedAt: now, publishedByUserId: actor.userId, updatedAt: keepUpdatedAt }).where(and(eq(agentVersions.id, target.id), eq(agentVersions.status, "retired"))),
    q.update(sellerAccounts).set({ maxDiscountBp: maxDiscountBpOf(target.playbook) }).where(eq(sellerAccounts.id, accountId)),
  ]);
  await writeAudit(db, actor, { accountId, action: "agent.made_live", targetType: "agent_version", targetId: target.id, details: { version: target.version, previous: old?.version ?? null, previousId: old?.id ?? null } });
  return { ok: true, version: target.version, previousId: old?.id ?? null };
}

/**
 * Undo of Make live: the version that was live just before becomes live again.
 * Allowed only while the account's last Make live is still in place and
 * `versionId` is the version it replaced (from that audit entry). The checks
 * are skipped: that version was live a moment ago, and a refused Undo would
 * leave the seller stuck with the version they meant to take back.
 */
export async function undoMakeLive(
  db: Db, actor: Actor, accountId: string, versionId: string, now = new Date(),
): Promise<MakeLiveResult | { ok: false; reason: "not_undoable" }> {
  const [last] = await db.select({ targetId: auditLog.targetId, details: auditLog.details }).from(auditLog)
    .where(and(eq(auditLog.accountId, accountId), eq(auditLog.action, "agent.made_live")))
    .orderBy(desc(auditLog.createdAt)).limit(1);
  const live = await byStatus(db, accountId, "live");
  if (!last || !live || last.targetId !== live.id || last.details?.previousId !== versionId) return { ok: false, reason: "not_undoable" };
  return makeLive(db, actor, accountId, versionId, { now, checks: false });
}

export type SaveAndMakeLiveResult =
  | { ok: true; version: number; draftVersion: number; previousId: string | null }
  | { ok: false; reason: "no_draft" }
  | { ok: false; reason: "checks"; problems: MakeLiveProblem[]; callsReason?: string };

/**
 * "Save and make live" in one step. With `checks` (default on) nothing is
 * saved when a check fails, so a refusal leaves the draft as it was.
 */
export async function saveAndMakeLive(
  db: Db, actor: Actor, accountId: string, opts: { name?: string | null; now?: Date; checks?: boolean } = {},
): Promise<SaveAndMakeLiveResult> {
  if (opts.checks !== false) {
    const draft = await byStatus(db, accountId, "draft");
    const { problems, callsReason } = await makeLiveChecks(db, accountId, draft?.playbook, { voiceSettings: draft?.voiceSettings });
    if (problems.length) return { ok: false, reason: "checks", problems, ...(callsReason ? { callsReason } : {}) };
  }
  const saved = await saveVersion(db, actor, accountId, opts.name, opts.now);
  if (!saved) return { ok: false, reason: "no_draft" };
  const live = await makeLive(db, actor, accountId, saved.versionId, { now: opts.now, checks: false });
  if (!live.ok) return { ok: false, reason: "no_draft" };
  return { ok: true, version: saved.version, draftVersion: saved.draftVersion, previousId: live.previousId };
}

/**
 * Publishes the draft (existing callers: the demo seed, tests): Save version
 * and Make live in one step, without the version checks, as before. The
 * playbook's discount limit becomes the account's quote limit. A new draft
 * (a copy) is ready afterwards. Returns the published version number.
 */
export async function publishDraftVersion(db: Db, actor: Actor, accountId: string, now = new Date()) {
  const r = await saveAndMakeLive(db, actor, accountId, { now, checks: false });
  return r.ok ? r.version : null;
}

/** One-step rollback (mvp-plan 3.10): Make live for an older saved version, without the checks (existing callers). */
export async function rollbackTo(db: Db, actor: Actor, accountId: string, versionId: string, now = new Date()) {
  const r = await makeLive(db, actor, accountId, versionId, { now, checks: false });
  return r.ok ? r.version : null;
}

/**
 * "Start from this version": the draft takes a saved or live version's
 * playbook, model, effort and voice settings (the draft is made when missing;
 * its unsaved changes are replaced). Returns the version and the draft numbers.
 */
export async function startFromVersion(db: Db, actor: Actor, accountId: string, versionId: string): Promise<{ version: number; draftVersion: number } | null> {
  const [source] = await db.select().from(agentVersions).where(and(eq(agentVersions.id, versionId), eq(agentVersions.accountId, accountId)));
  if (!source || (source.status !== "retired" && source.status !== "live")) return null;
  const draft = await ensureDraftVersion(db, accountId);
  const [row] = await db.update(agentVersions)
    .set({ playbook: source.playbook, model: source.model, effort: source.effort, voiceSettings: source.voiceSettings ?? null, changeNote: null })
    .where(and(eq(agentVersions.id, draft.id), eq(agentVersions.status, "draft")))
    .returning({ id: agentVersions.id });
  if (!row) return null;
  await writeAudit(db, actor, { accountId, action: "agent.draft_from_version", targetType: "agent_version", targetId: draft.id, details: { version: source.version, draftVersion: draft.version } });
  return { version: source.version, draftVersion: draft.version };
}

/** Renames a saved or live version (≤40 characters; empty → no name). Its save date stays. */
export async function renameVersion(db: Db, actor: Actor, accountId: string, versionId: string, name: string | null): Promise<{ version: number; name: string | null } | null> {
  const changeNote = cleanVersionName(name);
  const [row] = await db.update(agentVersions)
    .set({ changeNote, updatedAt: keepUpdatedAt })
    .where(and(eq(agentVersions.id, versionId), eq(agentVersions.accountId, accountId), ne(agentVersions.status, "draft")))
    .returning({ version: agentVersions.version });
  if (!row) return null;
  await writeAudit(db, actor, { accountId, action: "agent.version_renamed", targetType: "agent_version", targetId: versionId, details: { version: row.version, name: changeNote } });
  return { version: row.version, name: changeNote };
}

// ---------------------------------------------------------------------------
// Deal state
// ---------------------------------------------------------------------------

/** Uncached read: the agent's tools re-read after their own writes. */
export async function readDealState(db: Db, accountId: string, leadId: string) {
  const [d] = await db.select().from(dealStates).where(and(eq(dealStates.accountId, accountId), eq(dealStates.leadId, leadId)));
  return d ?? null;
}

/** Deduplicated within one server render (React cache); outside a render it reads every time. */
export const getDealState = cache(readDealState);

async function ensureDealState(db: Db, accountId: string, leadId: string) {
  const existing = await readDealState(db, accountId, leadId);
  if (existing) return existing;
  await db.insert(dealStates).values({ accountId, leadId }).onConflictDoNothing({ target: dealStates.leadId });
  return (await readDealState(db, accountId, leadId))!;
}

export type FieldUpdate = { key: string; value: string; provenance: "buyer" | "inferred" };

/** A value that says nothing ("n/a", "unknown", "-", "?", "לא ידוע", empty): it cannot satisfy a gating field. */
export function isPlaceholderValue(value: string): boolean {
  const t = value.trim().toLowerCase();
  if (/^[\p{P}\p{S}\s]*$/u.test(t)) return true; // empty, "-", "?", "..."
  const core = t.replace(/[.!?\s]+$/g, "");
  return PLACEHOLDERS.has(core);
}
const PLACEHOLDERS = new Set(["n/a", "na", "n.a", "none", "unknown", "tbd", "לא ידוע"]);

/**
 * Agent updates: verified values (set by a person) are never overwritten, and
 * placeholder values are refused for fields that gate a quote or the order form.
 * Returns the keys applied and the keys refused.
 */
export async function applyAgentUpdates(
  db: Db, accountId: string, leadId: string, playbook: Playbook, updates: FieldUpdate[],
  extra: {
    nextStep?: string | null;
    /** One objection, validated (lib/agent/core/objections.ts parseObjectionInput). */
    objection?: ObjectionInput | null;
    /** The conversation facts (P11), stored under reserved keys with provenance "buyer". */
    facts?: { recommendationConfirmed?: boolean; priceAsked?: boolean };
    /** Playbook field keys the agent asks for in this message: each one's `_asked_<key>` count goes up by one (unknown and reserved keys are ignored). */
    asked?: string[];
    /** V2 chat (lib/agent/v2/stage.ts DONE_KEYS): what the agent did, as "yes" or "no" under these reserved `_done_` keys. */
    done?: Record<string, boolean>;
    /**
     * V2 chat's quantity guard (lib/agent/v2/quote-quantities.ts): values under the reserved `_qty_` keys (the app's count
     * of asks per item, a quantity quoted on a stated assumption), stored with provenance "inferred". Other keys are ignored.
     */
    qty?: Record<string, string>;
  } = {}, now = new Date(),
) {
  const state = await ensureDealState(db, accountId, leadId);
  const stageOf = new Map(playbook.fields.map((f) => [f.key, f.stage]));
  const fields = { ...state.fields };
  const applied: string[] = [];
  const unknown: string[] = [];
  const verified: string[] = [];
  const placeholder: string[] = [];
  for (const u of updates) {
    // Reserved keys are written only through `extra.facts`, never as a field update.
    const stage = isReservedFieldKey(String(u.key)) ? undefined : stageOf.get(u.key);
    if (!stage) { unknown.push(u.key); continue; }
    if (fields[u.key]?.provenance === "verified") { verified.push(u.key); continue; }
    if ((stage === "before_quote" || stage === "before_order_form") && isPlaceholderValue(String(u.value ?? ""))) { placeholder.push(u.key); continue; }
    fields[u.key] = { value: u.value.slice(0, 300), provenance: u.provenance, updatedAt: now.toISOString() };
    applied.push(u.key);
  }
  for (const [key, v] of [[RECOMMENDATION_CONFIRMED_KEY, extra.facts?.recommendationConfirmed], [PRICE_ASKED_KEY, extra.facts?.priceAsked]] as const) {
    if (typeof v === "boolean") fields[key] = { value: v ? "yes" : "no", provenance: "buyer", updatedAt: now.toISOString() };
  }
  for (const [k, v] of Object.entries(extra.done ?? {})) {
    if (k.startsWith("_done_") && typeof v === "boolean") fields[k] = { value: v ? "yes" : "no", provenance: "inferred", updatedAt: now.toISOString() };
  }
  for (const [k, v] of Object.entries(extra.qty ?? {})) {
    if (k.startsWith("_qty_") && typeof v === "string") fields[k] = { value: v.slice(0, 40), provenance: "inferred", updatedAt: now.toISOString() };
  }
  const asked: string[] = [];
  for (const k of new Set(extra.asked ?? [])) {
    if (typeof k !== "string" || isReservedFieldKey(k) || !stageOf.has(k)) continue;
    fields[askedKey(k)] = { value: String(askedCount(fields, k) + 1), provenance: "inferred", updatedAt: now.toISOString() };
    asked.push(k);
  }
  // O1: one entry per play, attempts capped at the playbook's attempts per objection. Older rows are rewritten in the new shape.
  const write = extra.objection ? applyObjection(state.objections, extra.objection, objectionAttemptsOf(playbook)) : null;
  const objections = write ? write.objections : state.objections;
  await db
    .update(dealStates)
    .set({ fields, objections, nextStep: extra.nextStep === undefined ? state.nextStep : extra.nextStep?.slice(0, 200) ?? null })
    .where(eq(dealStates.id, state.id));
  return { applied, unknown, verified, placeholder, asked, fields, objections, objection: write ? { entry: write.entry, notes: write.notes } : null };
}

/** A person edits a field: it becomes Verified, and the change is logged (canvas: Main). */
export async function verifyField(db: Db, actor: Actor, accountId: string, leadId: string, key: string, value: string, now = new Date()) {
  // Reserved keys hold conversation facts, not fields a person edits.
  if (isReservedFieldKey(key)) return false;
  const [lead] = await db.select().from(leads).where(and(eq(leads.id, leadId), eq(leads.accountId, accountId)));
  if (!lead) return false;
  const state = await ensureDealState(db, accountId, leadId);
  const fields: Record<string, DealFieldValue> = { ...state.fields };
  if (value.trim()) fields[key] = { value: value.trim().slice(0, 300), provenance: "verified", updatedAt: now.toISOString(), verifiedBy: actor.userId ?? undefined };
  else delete fields[key];
  await atomic(db, (q) => [
    q.update(dealStates).set({ fields }).where(eq(dealStates.id, state.id)),
    q.insert(leadEvents).values({ accountId, leadId, type: "deal.verified", actor: "human", actorUserId: actor.userId, data: { key, value: value.trim() || null } }),
  ]);
  await writeAudit(db, actor, { accountId, action: "deal.field_verified", targetType: "lead", targetId: leadId, details: { key } });
  return true;
}

// ---------------------------------------------------------------------------
// Knowledge (manual facts, review statuses, unanswered questions; sources and extraction come in P8)
// ---------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const factWhere = (accountId: string, factId: string) => and(eq(knowledgeFacts.id, factId), eq(knowledgeFacts.accountId, accountId));

/** All facts of the account (any status), optionally one topic. */
export async function listFacts(db: Db, accountId: string, opts: { topic?: string } = {}) {
  return db
    .select()
    .from(knowledgeFacts)
    .where(opts.topic ? and(eq(knowledgeFacts.accountId, accountId), eq(knowledgeFacts.topic, opts.topic)) : eq(knowledgeFacts.accountId, accountId))
    .orderBy(asc(knowledgeFacts.topic), asc(knowledgeFacts.createdAt));
}

/** Only approved facts: the agent sees nothing else (lookup_knowledge). */
export async function approvedFacts(db: Db, accountId: string) {
  return db
    .select()
    .from(knowledgeFacts)
    .where(and(eq(knowledgeFacts.accountId, accountId), eq(knowledgeFacts.status, "approved")))
    .orderBy(asc(knowledgeFacts.topic), asc(knowledgeFacts.createdAt));
}

export async function getFact(db: Db, accountId: string, factId: string) {
  if (!UUID_RE.test(factId)) return null;
  const [f] = await db.select().from(knowledgeFacts).where(factWhere(accountId, factId));
  return f ?? null;
}

/** Facts typed by a person are approved; `suggested` is for facts found by the system (P8) and tests. */
export async function addFact(
  db: Db, actor: Actor, accountId: string,
  f: {
    topic: string; statement: string; sourceLabel?: string | null; status?: FactStatus;
    /** Where the fact was found: a source of this account and the locator in it (e.g. "note", "01:58"). */
    sourceId?: string | null; sourceLocator?: string | null; language?: string | null;
  },
) {
  const [row] = await db
    .insert(knowledgeFacts)
    .values({
      accountId, topic: f.topic.trim().slice(0, 60) || "General", statement: f.statement.trim().slice(0, 1000),
      sourceLabel: f.sourceLabel?.trim().slice(0, 200) || null, status: f.status ?? "approved", createdByUserId: actor.userId,
      sourceId: f.sourceId ?? null, sourceLocator: f.sourceLocator?.trim().slice(0, 120) || null, language: f.language ?? null,
    })
    .returning();
  return row;
}

/** Edits a fact's wording, topic or source; its status stays. Null when the fact is not this account's. */
export async function updateFact(db: Db, accountId: string, factId: string, f: { topic: string; statement: string; sourceLabel: string | null }) {
  if (!UUID_RE.test(factId)) return null;
  const [row] = await db
    .update(knowledgeFacts)
    .set({ topic: f.topic.trim().slice(0, 60) || "General", statement: f.statement.trim().slice(0, 1000), sourceLabel: f.sourceLabel?.trim().slice(0, 200) || null })
    .where(factWhere(accountId, factId))
    .returning();
  return row ?? null;
}

export async function setFactStatus(db: Db, accountId: string, factId: string, status: FactStatus) {
  if (!UUID_RE.test(factId)) return null;
  const [row] = await db.update(knowledgeFacts).set({ status }).where(factWhere(accountId, factId)).returning();
  return row ?? null;
}

/** Approves every suggested fact of one topic. Returns how many. */
export async function approveAllSuggested(db: Db, accountId: string, topic: string) {
  const rows = await db
    .update(knowledgeFacts)
    .set({ status: "approved" })
    .where(and(eq(knowledgeFacts.accountId, accountId), eq(knowledgeFacts.topic, topic), eq(knowledgeFacts.status, "suggested")))
    .returning({ id: knowledgeFacts.id });
  return rows.length;
}

export async function removeFact(db: Db, accountId: string, factId: string) {
  if (!UUID_RE.test(factId)) return false;
  const rows = await db.delete(knowledgeFacts).where(factWhere(accountId, factId)).returning({ id: knowledgeFacts.id });
  return rows.length > 0;
}

export type TopicSummary = { topic: string; total: number; approved: number; suggested: number; rejected: number };

export async function listTopics(db: Db, accountId: string): Promise<TopicSummary[]> {
  const rows = await db
    .select({ topic: knowledgeFacts.topic, status: knowledgeFacts.status, n: count() })
    .from(knowledgeFacts)
    .where(eq(knowledgeFacts.accountId, accountId))
    .groupBy(knowledgeFacts.topic, knowledgeFacts.status);
  const byTopic = new Map<string, TopicSummary>();
  for (const r of rows) {
    const s = byTopic.get(r.topic) ?? { topic: r.topic, total: 0, approved: 0, suggested: 0, rejected: 0 };
    s[r.status] += Number(r.n);
    s.total += Number(r.n);
    byTopic.set(r.topic, s);
  }
  return [...byTopic.values()].sort((a, b) => a.topic.localeCompare(b.topic));
}

/** A conversation that sent the question to the team (O4, ask_team): the lead, the buyer's words and whether it is a must-have. */
export type QuestionAsk = {
  leadId: string; leadName: string; company: string | null; conversationId: string; isTest: boolean;
  buyerWords: string; mustHave: boolean | null; askedAt: Date;
};
/** The chat an empty knowledge lookup came from (the agent did not ask the team): Knowledge names it under the question. */
export type QuestionChat = { conversationId: string; leadId: string; leadName: string; isTest: boolean };
export type UnansweredQuestion = { question: string; lastAskedAt: Date; times: number; asks: QuestionAsk[]; chats: QuestionChat[] };

/**
 * Questions the agent could not answer, newest first, one per question text:
 * those it sent to the team with ask_team (O4: with the lead, the buyer's
 * words and must-have), and those it looked up and found no approved fact for
 * (tool calls `lookup_knowledge` with an empty result, test-lab conversations
 * included). An empty lookup that an ask_team of the same conversation stands
 * for is not listed twice. A lookup carries the chat it ran in (`chats`: its
 * conversation's lead, one per chat), read through the tool call's own
 * conversation in this account. A question drops off once a fact exists whose
 * source is "Buyer question: <same text>" (answerQuestion).
 */
export async function unansweredQuestions(db: Db, accountId: string, limit = 10, now = new Date()): Promise<UnansweredQuestion[]> {
  const [calls, asks] = await Promise.all([
    // With the chat each lookup ran in (its conversation's lead), both kept to this account.
    db
      .select({
        input: toolCalls.input, createdAt: toolCalls.createdAt, conversationId: toolCalls.conversationId,
        leadId: leads.id, leadName: leads.fullName, isTest: sql<boolean>`coalesce(${conversations.isTest} or ${leads.isTest}, false)`,
      })
      .from(toolCalls)
      .leftJoin(conversations, and(eq(conversations.id, toolCalls.conversationId), eq(conversations.accountId, accountId)))
      .leftJoin(leads, and(eq(leads.id, conversations.leadId), eq(leads.accountId, accountId)))
      .where(and(
        eq(toolCalls.accountId, accountId), eq(toolCalls.name, "lookup_knowledge"), eq(toolCalls.outcome, "ok"),
        sql`${toolCalls.result} -> 'facts' = '[]'::jsonb`,
      ))
      .orderBy(desc(toolCalls.createdAt))
      .limit(500),
    openTeamQuestions(db, accountId, now),
  ]);
  if (calls.length === 0 && asks.length === 0) return [];
  const answered = new Set(
    (await db.select({ s: knowledgeFacts.sourceLabel }).from(knowledgeFacts)
      .where(and(eq(knowledgeFacts.accountId, accountId), like(knowledgeFacts.sourceLabel, `${QUESTION_PREFIX}%`))))
      .map((r) => answeredQuestionKey(r.s))
      .filter((k): k is string => !!k),
  );
  const covered = new Set(asks.flatMap((a) => a.lookups.map((k) => `${a.conversationId}|${k}`)));
  // "Test this agent" chats: their questions stay out of this list until the admin answers one from the report.
  const hidden = await flowQuestionFilter(db, accountId);
  const items: { question: string; key: string; at: Date; ask: QuestionAsk | null; chat: QuestionChat | null }[] = [
    ...asks.map((a) => ({
      question: a.question, key: a.key, at: a.askedAt,
      ask: { leadId: a.leadId, leadName: a.leadName, company: a.company, conversationId: a.conversationId, isTest: a.isTest, buyerWords: a.buyerWords, mustHave: a.mustHave, askedAt: a.askedAt },
      chat: null,
    })),
    ...calls.flatMap((c) => {
      const question = typeof c.input?.query === "string" ? c.input.query.replace(/\s+/g, " ").trim() : "";
      const key = normalizeQuestion(question);
      const chat = c.conversationId && c.leadId ? { conversationId: c.conversationId, leadId: c.leadId, leadName: c.leadName ?? "", isTest: !!c.isTest } : null;
      return key && !covered.has(`${c.conversationId}|${key}`) ? [{ question, key, at: c.createdAt, ask: null, chat }] : [];
    }),
  ].sort((a, b) => b.at.getTime() - a.at.getTime());
  const out = new Map<string, UnansweredQuestion>();
  for (const it of items) {
    if (!it.key || answered.has(it.key)) continue;
    if (hidden(it.ask?.conversationId ?? it.chat?.conversationId, it.key)) continue;
    const seen = out.get(it.key);
    if (seen) {
      seen.times += 1;
      if (it.ask) seen.asks.push(it.ask);
      // One line per chat (newest first): a chat that asked twice is named once.
      if (it.chat && !seen.chats.some((c) => c.conversationId === it.chat!.conversationId)) seen.chats.push(it.chat);
    } else out.set(it.key, { question: it.question.slice(0, 300), lastAskedAt: it.at, times: 1, asks: it.ask ? [it.ask] : [], chats: it.chat ? [it.chat] : [] });
  }
  return [...out.values()].slice(0, limit);
}

/**
 * A person answers an unanswered question: the answer becomes an approved
 * fact sourced to the question. O4: each conversation that sent it to the
 * team gets the answer (the agent's context), and a buyer who went quiet gets
 * it as a message now (at any hour: a reply to their question), or later from the scheduler.
 */
export async function answerQuestion(
  db: Db, actor: Actor, accountId: string, a: { question: string; answer: string; topic?: string },
  opts: { transport?: TwilioTransport | null; now?: Date } = {},
) {
  const question = a.question.replace(/\s+/g, " ").trim();
  const answer = a.answer.trim();
  if (!normalizeQuestion(question) || !answer) return null;
  const fact = await addFact(db, actor, accountId, { topic: a.topic?.trim() || "General", statement: answer, sourceLabel: questionSourceLabel(question), status: "approved" });
  await writeAudit(db, actor, { accountId, action: "knowledge.question_answered", targetType: "knowledge_fact", targetId: fact.id, details: { question: question.slice(0, 200) } });
  const now = opts.now ?? new Date();
  const answers = await recordTeamAnswer(db, accountId, { question, answer, factId: fact.id, userId: actor.userId }, now);
  if (answers.length) {
    // Best effort: the scheduler retries whatever is not delivered now.
    await deliverTeamAnswers(db, accountId, answers, opts.transport === undefined ? defaultTransport() : opts.transport, now).catch(() => undefined);
  }
  return fact;
}

/** Simple word-overlap search over approved facts. Good enough until P8 adds better retrieval. */
export function rankFacts<T extends { topic: string; statement: string }>(facts: T[], query: string, limit = 5): T[] {
  const words = query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2);
  if (words.length === 0) return [];
  return facts
    .map((f) => {
      const hay = `${f.topic} ${f.statement}`.toLowerCase();
      return { f, score: words.filter((w) => hay.includes(w)).length };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.f);
}

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------

/**
 * A test-lab conversation against the draft: creates a hidden test lead
 * (is_test, never contacted or counted) with a test consent record.
 */
export async function startTestConversation(
  db: Db, accountId: string, userId: string | null,
  opts: { language: string; scenario?: string | null; versionId?: string; channel?: "testlab" | "whatsapp" | "voice"; channelAddress?: string | null },
) {
  const version = opts.versionId
    ? (await db.select().from(agentVersions).where(and(eq(agentVersions.id, opts.versionId), eq(agentVersions.accountId, accountId))))[0]
    : await ensureDraftVersion(db, accountId);
  if (!version) return null;
  const leadId = randomUUID();
  const conversationId = randomUUID();
  // Unique fake number in the reserved +999 range: no real phone, never contacted.
  const phone = `+999${BigInt(`0x${randomBytes(5).toString("hex")}`).toString().padStart(12, "0").slice(0, 11)}`;
  await atomic(db, (q) => [
    q.insert(leads).values({
      id: leadId, accountId, fullName: opts.channel === "whatsapp" ? "WhatsApp tester" : "Test buyer", phone, language: opts.language,
      origin: "manual", sourceLabel: opts.channel === "whatsapp" ? "Test lab · WhatsApp" : opts.channel === "voice" ? "Test lab · Voice" : "Test lab", isTest: true, createdByUserId: userId,
    }),
    q.insert(conversations).values({
      id: conversationId, accountId, leadId, channel: opts.channel ?? "testlab", channelAddress: opts.channelAddress ?? null, isTest: true,
      agentVersionId: version.id, language: opts.language, scenario: opts.scenario ?? null, createdByUserId: userId,
    }),
  ]);
  return { conversationId, leadId, version };
}

export async function getConversation(db: Db, accountId: string, conversationId: string) {
  const [c] = await db.select().from(conversations).where(and(eq(conversations.id, conversationId), eq(conversations.accountId, accountId)));
  return c ?? null;
}

/**
 * The test lab's chats and calls. Simulation room sessions (channel "practice", lib/practice) are not agent tests;
 * "Test this agent" chats (scenario "flow:...") are reached from their report, so they do not push the person's own
 * test chats out of the list.
 */
export async function listTestConversations(db: Db, accountId: string, limit = 20) {
  return db
    .select()
    .from(conversations)
    .where(and(
      eq(conversations.accountId, accountId), eq(conversations.isTest, true), ne(conversations.channel, PRACTICE_CHANNEL),
      or(isNull(conversations.scenario), notLike(conversations.scenario, `${FLOW_SCENARIO_PREFIX}%`)),
    ))
    .orderBy(desc(conversations.updatedAt))
    .limit(limit);
}

/** Most messages a conversation view shows: the latest ones. */
export const THREAD_LIMIT = 100;

type Message = typeof messages.$inferSelect;
type ToolCall = typeof toolCalls.$inferSelect;

/** Pairs messages (oldest first) with their tool calls, grouped by message id. */
export function threadOf(rows: Message[], calls: ToolCall[]) {
  const byMessage = new Map<string, ToolCall[]>();
  for (const c of calls) {
    if (!c.messageId) continue;
    const list = byMessage.get(c.messageId);
    if (list) list.push(c);
    else byMessage.set(c.messageId, [c]);
  }
  for (const list of byMessage.values()) list.sort((a, b) => a.sequence - b.sequence);
  return rows.map((m) => ({ message: m, calls: byMessage.get(m.id) ?? [] }));
}

/**
 * The last THREAD_LIMIT messages of a conversation, oldest first, each with
 * its tool calls. Tool calls are read by conversation id (indexed), in
 * parallel with the messages. Deduplicated within one server render.
 */
export const conversationMessages = cache(async (db: Db, accountId: string, conversationId: string) => {
  const [latest, calls] = await Promise.all([
    db.select().from(messages)
      .where(and(eq(messages.accountId, accountId), eq(messages.conversationId, conversationId)))
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(THREAD_LIMIT),
    db.select().from(toolCalls)
      .where(and(eq(toolCalls.accountId, accountId), eq(toolCalls.conversationId, conversationId)))
      .orderBy(asc(toolCalls.sequence)),
  ]);
  return threadOf(latest.reverse(), calls);
});
