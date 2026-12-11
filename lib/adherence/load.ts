/**
 * One conversation as the adherence checks read it (lib/adherence/types.ts AdherenceCase), scoped by account: another
 * account's conversation reads as null. Generalises the flow test's loadCaseRun (lib/flow-test/service.ts): messages,
 * tool calls and the deal state, plus the conversation's turn records, the playbooks they name (trace_texts, the
 * playbook actually used), the pinned version (when no record names a playbook, marked "pinned"), approved facts,
 * catalog texts, the VAT rate and the calls.
 *
 * Nine queries, all sent at once (one round trip), whatever the conversation's length: no query per message.
 */
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import {
  agentVersions, catalogItems, catalogVersions, conversations, dealStates, knowledgeFacts, markets, messages, priceLists, toolCalls, traceTexts,
  turnRecords, voiceSessions, type Playbook,
} from "@/db/schema";
import { turnRecordsOf } from "@/lib/trace/store";
import type { TurnRecord } from "@/lib/trace/types";
import { pinnedHashes } from "./checks";
import type { AdherenceCase, GoverningPlaybook } from "./types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The playbook in a stored playbook text (lib/trace/build.ts playbookText: stable({playbook, model, effort[, voiceSettings]})). */
function playbookIn(body: string): Playbook | null {
  try {
    const p = (JSON.parse(body) as { playbook?: unknown }).playbook;
    return p && typeof p === "object" && Array.isArray((p as Playbook).fields) ? (p as Playbook) : null;
  } catch {
    return null;
  }
}

export async function loadAdherenceCase(db: Db, accountId: string, conversationId: string): Promise<AdherenceCase | null> {
  if (!UUID.test(accountId) || !UUID.test(conversationId)) return null;
  const [convRows, msgs, calls, recs, texts, facts, catalog, tax, sessions] = await Promise.all([
    db.select({
      channel: conversations.channel, isTest: conversations.isTest, status: conversations.status, language: conversations.language,
      fields: dealStates.fields, objections: dealStates.objections,
      versionId: agentVersions.id, playbook: agentVersions.playbook, model: agentVersions.model, effort: agentVersions.effort, voiceSettings: agentVersions.voiceSettings,
    }).from(conversations)
      .leftJoin(dealStates, and(eq(dealStates.accountId, conversations.accountId), eq(dealStates.leadId, conversations.leadId)))
      .leftJoin(agentVersions, and(eq(agentVersions.accountId, conversations.accountId), eq(agentVersions.id, conversations.agentVersionId)))
      .where(and(eq(conversations.accountId, accountId), eq(conversations.id, conversationId))),
    db.select({
      id: messages.id, actor: messages.actor, body: messages.body, agentVersionId: messages.agentVersionId, voiceSessionId: messages.voiceSessionId, language: messages.language,
    }).from(messages).where(and(eq(messages.accountId, accountId), eq(messages.conversationId, conversationId))).orderBy(asc(messages.createdAt), asc(messages.id)),
    db.select({ messageId: toolCalls.messageId, name: toolCalls.name, outcome: toolCalls.outcome, rule: toolCalls.rule, input: toolCalls.input, result: toolCalls.result })
      .from(toolCalls).where(and(eq(toolCalls.accountId, accountId), eq(toolCalls.conversationId, conversationId))).orderBy(asc(toolCalls.createdAt), asc(toolCalls.sequence)),
    turnRecordsOf(db, accountId, conversationId),
    // The playbooks the conversation's records name (deduplicated by hash in trace_texts).
    db.select({ hash: traceTexts.hash, body: traceTexts.body }).from(traceTexts)
      .where(and(eq(traceTexts.accountId, accountId), eq(traceTexts.kind, "playbook"), inArray(traceTexts.hash,
        db.selectDistinct({ h: turnRecords.playbookHash }).from(turnRecords).where(and(eq(turnRecords.accountId, accountId), eq(turnRecords.conversationId, conversationId)))))),
    db.select({ id: knowledgeFacts.id, statement: knowledgeFacts.statement }).from(knowledgeFacts)
      .where(and(eq(knowledgeFacts.accountId, accountId), eq(knowledgeFacts.status, "approved"))).orderBy(asc(knowledgeFacts.createdAt)),
    db.select({ name: catalogItems.name, plainName: catalogItems.plainName, description: catalogItems.description }).from(catalogItems)
      .innerJoin(catalogVersions, and(eq(catalogVersions.id, catalogItems.catalogVersionId), eq(catalogVersions.accountId, catalogItems.accountId), eq(catalogVersions.status, "published")))
      .where(and(eq(catalogItems.accountId, accountId), eq(catalogItems.active, true))),
    // The home market's live list first, else any live list (as the flow test's checkContext).
    db.select({ taxRateBp: priceLists.taxRateBp }).from(priceLists)
      .leftJoin(markets, and(eq(markets.accountId, priceLists.accountId), eq(markets.priceListLineageId, priceLists.lineageId), eq(markets.isHome, true)))
      .where(and(eq(priceLists.accountId, accountId), eq(priceLists.status, "live")))
      .orderBy(desc(sql`${markets.id} is not null`), asc(priceLists.createdAt)).limit(1),
    db.select({ id: voiceSessions.id }).from(voiceSessions).where(and(eq(voiceSessions.accountId, accountId), eq(voiceSessions.conversationId, conversationId))).orderBy(asc(voiceSessions.createdAt)),
  ]);
  const conv = convRows[0];
  if (!conv) return null;

  const indexOf = new Map(msgs.map((m, i) => [m.id, i] as const));
  const records = new Map<string, TurnRecord>(recs.map((r) => [r.messageId, r.record] as const));
  const playbooks = new Map<string, Playbook>();
  for (const t of texts) {
    const p = playbookIn(t.body);
    if (p) playbooks.set(t.hash, p);
  }
  // The governing playbook: the one the latest record names whose text is kept, else the pinned version's now.
  const lastHash = [...recs].reverse().map((r) => r.record.governed.playbookHash).find((h) => playbooks.has(h)) ?? null;
  const playbook: GoverningPlaybook | null = lastHash
    ? { playbook: playbooks.get(lastHash)!, source: "recorded", hash: lastHash }
    : conv.playbook ? { playbook: conv.playbook, source: "pinned", hash: null } : null;

  return {
    accountId, conversationId, channel: conv.channel, isTest: conv.isTest, status: conv.status, language: conv.language,
    messages: msgs,
    calls: calls.map((x) => ({
      name: x.name, outcome: x.outcome, rule: x.rule, input: x.input ?? {}, result: x.result ?? {},
      at: x.messageId ? indexOf.get(x.messageId) ?? msgs.length : msgs.length,
    })),
    fields: conv.fields ?? {},
    objections: conv.objections ?? [],
    records,
    playbooks,
    playbook,
    pinned: conv.versionId && conv.playbook
      ? { versionId: conv.versionId, ...pinnedHashes({ playbook: conv.playbook, model: conv.model!, effort: conv.effort, voiceSettings: conv.voiceSettings }) }
      : null,
    facts,
    catalogTexts: catalog.flatMap((i) => [i.name, i.plainName, i.description].filter((s): s is string => !!s && !!s.trim())),
    taxRateBp: tax[0]?.taxRateBp ?? 0,
    voiceSessions: sessions,
  };
}
