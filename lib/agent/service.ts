/**
 * Agent versions, deal state, knowledge facts and conversations (P4.1, P4.5,
 * P4.7, P4.8). Scoped by account id everywhere.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { cache } from "react";
import { and, asc, count, desc, eq, inArray, like, max, ne, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { atomic } from "@/db/atomic";
import {
  agentVersions, conversations, dealStates, knowledgeFacts, leadEvents, leads, messages, sellerAccounts, toolCalls,
  type AgentVersion, type DealFieldValue, type Playbook,
} from "@/db/schema";
import { writeAudit, type Actor } from "@/lib/accounts/audit";
import { modelFor } from "@/lib/ai/models";
import { defaultPlaybook } from "./playbook";
import { maxDiscountBpOf, syncPlaybookOffers, type PlaybookWithOffers } from "./offer-settings";
import { askedCount, askedKey, isReservedFieldKey, PRICE_ASKED_KEY, RECOMMENDATION_CONFIRMED_KEY } from "./core/facts";
import { applyObjection, objectionAttemptsOf, type ObjectionInput } from "./core/objections";
import { answeredQuestionKey, normalizeQuestion, QUESTION_PREFIX, questionSourceLabel, type FactStatus } from "./knowledge";
import { deliverTeamAnswers, openTeamQuestions, recordTeamAnswer } from "@/lib/team-questions/service";
import { defaultTransport, type TwilioTransport } from "@/lib/channels/twilio";
import { PRACTICE_CHANNEL } from "@/lib/practice/channel";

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
  await db.update(agentVersions).set({ playbook: syncPlaybookOffers(playbook), changeNote: changeNote ?? draft.changeNote }).where(and(eq(agentVersions.id, draft.id), eq(agentVersions.status, "draft")));
}

export async function listVersions(db: Db, accountId: string) {
  return db.select().from(agentVersions).where(eq(agentVersions.accountId, accountId)).orderBy(desc(agentVersions.version));
}

/**
 * Publishes the draft: it becomes live, the old live version retires, and
 * the playbook's discount limit becomes the account's quote limit.
 */
export async function publishDraftVersion(db: Db, actor: Actor, accountId: string, now = new Date()) {
  const draft = await byStatus(db, accountId, "draft");
  if (!draft) return null;
  await atomic(db, (q) => [
    q.update(agentVersions).set({ status: "retired" }).where(and(eq(agentVersions.accountId, accountId), eq(agentVersions.status, "live"))),
    q.update(agentVersions).set({ status: "live", publishedAt: now, publishedByUserId: actor.userId }).where(and(eq(agentVersions.id, draft.id), eq(agentVersions.status, "draft"))),
    q.update(sellerAccounts).set({ maxDiscountBp: maxDiscountBpOf(draft.playbook) }).where(eq(sellerAccounts.id, accountId)),
  ]);
  await writeAudit(db, actor, { accountId, action: "agent.published", targetType: "agent_version", targetId: draft.id, details: { version: draft.version } });
  return draft.version;
}

/** One-step rollback: an older version becomes live again (mvp-plan 3.10). */
export async function rollbackTo(db: Db, actor: Actor, accountId: string, versionId: string, now = new Date()) {
  const [target] = await db.select().from(agentVersions).where(and(eq(agentVersions.id, versionId), eq(agentVersions.accountId, accountId)));
  if (!target || target.status !== "retired") return null;
  await atomic(db, (q) => [
    q.update(agentVersions).set({ status: "retired" }).where(and(eq(agentVersions.accountId, accountId), eq(agentVersions.status, "live"))),
    q.update(agentVersions).set({ status: "live", publishedAt: now, publishedByUserId: actor.userId }).where(eq(agentVersions.id, target.id)),
    q.update(sellerAccounts).set({ maxDiscountBp: maxDiscountBpOf(target.playbook) }).where(eq(sellerAccounts.id, accountId)),
  ]);
  await writeAudit(db, actor, { accountId, action: "agent.rolled_back", targetType: "agent_version", targetId: target.id, details: { version: target.version } });
  return target.version;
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

/** The test lab's chats and calls. Simulation room sessions (channel "practice", lib/practice) are not agent tests. */
export async function listTestConversations(db: Db, accountId: string, limit = 20) {
  return db
    .select()
    .from(conversations)
    .where(and(eq(conversations.accountId, accountId), eq(conversations.isTest, true), ne(conversations.channel, PRACTICE_CHANNEL)))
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
