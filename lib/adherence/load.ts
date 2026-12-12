/**
 * One conversation as the adherence checks read it (lib/adherence/types.ts AdherenceCase), scoped by account: another
 * account's conversation reads as null. Generalises the flow test's loadCaseRun (lib/flow-test/service.ts): messages,
 * tool calls and the deal state, plus the conversation's turn records, the playbooks they name (trace_texts, the
 * playbook actually used), the pinned version (when no record names a playbook, marked "pinned"), approved facts,
 * catalog texts, the VAT rate and the calls.
 *
 * Nine queries, all sent at once (one round trip), whatever the conversation's length: no query per message.
 * loadAdherenceCases reads many conversations with the same nine queries (no query per conversation).
 */
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import {
  agentVersions, catalogItems, catalogVersions, conversations, dealStates, knowledgeFacts, markets, messages, priceLists, toolCalls, traceTexts,
  turnRecords, voiceSessions, type Playbook,
} from "@/db/schema";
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
  return (await loadAdherenceCases(db, accountId, [conversationId])).get(conversationId) ?? null;
}

/**
 * Several conversations of one account at once (the Quality tab, lib/adherence/summary.ts): the same nine queries,
 * each over every id (`in (...)`), in one round trip, then split per conversation. Ids of another account, unknown or
 * malformed ids are simply absent from the map. The caller bounds the list (summary.ts sends chunks of 50).
 */
export async function loadAdherenceCases(db: Db, accountId: string, conversationIds: readonly string[]): Promise<Map<string, AdherenceCase>> {
  const out = new Map<string, AdherenceCase>();
  const ids = [...new Set(conversationIds.filter((id) => UUID.test(id)))];
  if (!UUID.test(accountId) || !ids.length) return out;
  const [convRows, msgs, calls, recs, texts, facts, catalog, tax, sessions] = await Promise.all([
    db.select({
      id: conversations.id, channel: conversations.channel, isTest: conversations.isTest, status: conversations.status, language: conversations.language,
      fields: dealStates.fields, objections: dealStates.objections,
      versionId: agentVersions.id, playbook: agentVersions.playbook, model: agentVersions.model, effort: agentVersions.effort, voiceSettings: agentVersions.voiceSettings,
    }).from(conversations)
      .leftJoin(dealStates, and(eq(dealStates.accountId, conversations.accountId), eq(dealStates.leadId, conversations.leadId)))
      .leftJoin(agentVersions, and(eq(agentVersions.accountId, conversations.accountId), eq(agentVersions.id, conversations.agentVersionId)))
      .where(and(eq(conversations.accountId, accountId), inArray(conversations.id, ids))),
    db.select({
      conversationId: messages.conversationId,
      id: messages.id, actor: messages.actor, body: messages.body, agentVersionId: messages.agentVersionId, voiceSessionId: messages.voiceSessionId, language: messages.language,
    }).from(messages).where(and(eq(messages.accountId, accountId), inArray(messages.conversationId, ids))).orderBy(asc(messages.createdAt), asc(messages.id)),
    db.select({ conversationId: toolCalls.conversationId, messageId: toolCalls.messageId, name: toolCalls.name, outcome: toolCalls.outcome, rule: toolCalls.rule, input: toolCalls.input, result: toolCalls.result })
      .from(toolCalls).where(and(eq(toolCalls.accountId, accountId), inArray(toolCalls.conversationId, ids))).orderBy(asc(toolCalls.createdAt), asc(toolCalls.sequence)),
    db.select({ conversationId: turnRecords.conversationId, messageId: turnRecords.messageId, record: turnRecords.record }).from(turnRecords)
      .where(and(eq(turnRecords.accountId, accountId), inArray(turnRecords.conversationId, ids))).orderBy(asc(turnRecords.createdAt)),
    // The playbooks the conversations' records name (deduplicated by hash in trace_texts).
    db.select({ hash: traceTexts.hash, body: traceTexts.body }).from(traceTexts)
      .where(and(eq(traceTexts.accountId, accountId), eq(traceTexts.kind, "playbook"), inArray(traceTexts.hash,
        db.selectDistinct({ h: turnRecords.playbookHash }).from(turnRecords).where(and(eq(turnRecords.accountId, accountId), inArray(turnRecords.conversationId, ids)))))),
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
    db.select({ conversationId: voiceSessions.conversationId, id: voiceSessions.id }).from(voiceSessions)
      .where(and(eq(voiceSessions.accountId, accountId), inArray(voiceSessions.conversationId, ids))).orderBy(asc(voiceSessions.createdAt)),
  ]);

  const group = <T extends { conversationId: string | null }>(rows: readonly T[]) => {
    const m = new Map<string, T[]>();
    for (const r of rows) if (r.conversationId) m.set(r.conversationId, [...(m.get(r.conversationId) ?? []), r]);
    return m;
  };
  const msgsBy = group(msgs);
  const callsBy = group(calls);
  const recsBy = group(recs);
  const sessionsBy = group(sessions);
  const allPlaybooks = new Map<string, Playbook>();
  for (const t of texts) {
    const p = playbookIn(t.body);
    if (p) allPlaybooks.set(t.hash, p);
  }
  // Shared by every case of the account (read once).
  const catalogTexts = catalog.flatMap((i) => [i.name, i.plainName, i.description].filter((s): s is string => !!s && !!s.trim()));
  const taxRateBp = tax[0]?.taxRateBp ?? 0;

  for (const conv of convRows) {
    const cmsgs = (msgsBy.get(conv.id) ?? []).map(({ conversationId: _c, ...m }) => m);
    const crecs = recsBy.get(conv.id) ?? [];
    const indexOf = new Map(cmsgs.map((m, i) => [m.id, i] as const));
    const records = new Map<string, TurnRecord>(crecs.map((r) => [r.messageId, r.record] as const));
    // Only the playbooks this conversation's records name.
    const playbooks = new Map<string, Playbook>();
    for (const r of crecs) {
      const h = r.record.governed.playbookHash;
      const p = allPlaybooks.get(h);
      if (p) playbooks.set(h, p);
    }
    // The governing playbook: the one the latest record names whose text is kept, else the pinned version's now.
    const lastHash = [...crecs].reverse().map((r) => r.record.governed.playbookHash).find((h) => playbooks.has(h)) ?? null;
    const playbook: GoverningPlaybook | null = lastHash
      ? { playbook: playbooks.get(lastHash)!, source: "recorded", hash: lastHash }
      : conv.playbook ? { playbook: conv.playbook, source: "pinned", hash: null } : null;

    out.set(conv.id, {
      accountId, conversationId: conv.id, channel: conv.channel, isTest: conv.isTest, status: conv.status, language: conv.language,
      messages: cmsgs,
      calls: (callsBy.get(conv.id) ?? []).map((x) => ({
        name: x.name, outcome: x.outcome, rule: x.rule, input: x.input ?? {}, result: x.result ?? {},
        at: x.messageId ? indexOf.get(x.messageId) ?? cmsgs.length : cmsgs.length,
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
      catalogTexts,
      taxRateBp,
      voiceSessions: (sessionsBy.get(conv.id) ?? []).map(({ id }) => ({ id })),
    });
  }
  return out;
}
