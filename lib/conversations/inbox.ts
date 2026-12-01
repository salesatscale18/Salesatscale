/**
 * Conversations inbox (implementation plan P6.6, canvas: Inbox). Read-only
 * queries, scoped by account id. Every list loads in a fixed number of
 * queries, whatever the number of conversations: the last message and the
 * buyer's last message come from correlated subqueries, not one query per row.
 */
import { accountMarketCountry, phoneSearchSql } from "@/lib/leads/unverified-claims";
import { and, desc, eq, ilike, inArray, isNull, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "@/db/types";
import { conversations, leadEvents, leads, markets, messages, type DealObjection, type LeadStatus, type StoredObjection } from "@/db/schema";
import { readObjections } from "@/lib/agent/core/objections";
import { windowState, type WindowState } from "@/lib/channels/rules";
import { SIMULATOR_CHANNEL } from "@/lib/simulator/rules";
import { PRACTICE_CHANNEL } from "@/lib/practice/channel";
import { marketWhere } from "@/lib/markets/selection";

export const INBOX_FILTERS = ["all", "needs_you", "agent", "human", "closed", "test"] as const;
export type InboxFilter = (typeof INBOX_FILTERS)[number];
export const INBOX_PAGE_SIZE = 50;

/** List order: most recent activity first (the default), or the oldest first. */
export const INBOX_SORTS = ["newest", "oldest"] as const;
export type InboxSort = (typeof INBOX_SORTS)[number];

export function parseInboxSort(raw: string | undefined): InboxSort {
  return (INBOX_SORTS as readonly string[]).includes(raw ?? "") ? (raw as InboxSort) : "newest";
}

/** Where a conversation sits in the inbox. Test-lab chats only ever show under the "test" filter. */
export type InboxGroup = "needs_you" | "human" | "agent" | "closed";

/** Lead statuses whose chat counts as closed even while the agent still answers in it (won, lost). */
export const CLOSED_LEAD_STATUSES = ["won", "lost"] as const;

/**
 * Needs you: the agent handed off and nobody took it yet, or a person holds it
 * and the buyer wrote last (waiting for that person). Closed: the chat ended,
 * or the agent's chat of a won or lost lead (so the counts match Leads).
 * Pure; unit-tested.
 */
export function inboxGroup(c: { status: string; takenOverByUserId: string | null; lastActor: string | null; leadStatus?: string | null }): InboxGroup {
  if (c.status === "closed") return "closed";
  if (c.status === "human") return !c.takenOverByUserId || c.lastActor === "buyer" ? "needs_you" : "human";
  if ((CLOSED_LEAD_STATUSES as readonly string[]).includes(c.leadStatus ?? "")) return "closed";
  return "agent";
}

export function parseInboxFilter(raw: string | undefined): InboxFilter {
  return (INBOX_FILTERS as readonly string[]).includes(raw ?? "") ? (raw as InboxFilter) : "all";
}

const last = (col: SQL) => sql`(select ${col} from ${messages} where ${messages.conversationId} = ${conversations.id} order by ${messages.createdAt} desc limit 1)`;
const lastActor = last(sql`${messages.actor}`);
const lastBody = last(sql`${messages.body}`);
const lastUserId = last(sql`${messages.actorUserId}`);
const lastMessageId = last(sql`${messages.id}`);
const lastAt = sql`(select max(${messages.createdAt}) from ${messages} where ${messages.conversationId} = ${conversations.id})`;
const lastBuyerAt = sql`(select max(${messages.createdAt}) from ${messages} where ${messages.conversationId} = ${conversations.id} and ${messages.actor} = 'buyer')`;

const needsYouSql = and(eq(conversations.status, "human"), or(isNull(conversations.takenOverByUserId), sql`${lastActor} = 'buyer'`))!;
const humanSql = and(eq(conversations.status, "human"), sql`${conversations.takenOverByUserId} is not null`, sql`coalesce(${lastActor}, '') <> 'buyer'`)!;

function filterSql(filter: InboxFilter): SQL {
  switch (filter) {
    // Test chats of the agent; Simulation room sessions (channel "practice", lib/practice) are not listed anywhere here.
    case "test": return and(eq(conversations.isTest, true), ne(conversations.channel, PRACTICE_CHANNEL))!;
    case "needs_you": return and(eq(conversations.isTest, false), needsYouSql)!;
    case "human": return and(eq(conversations.isTest, false), humanSql)!;
    case "agent": return and(eq(conversations.isTest, false), eq(conversations.status, "open"), notInArray(leads.status, [...CLOSED_LEAD_STATUSES]))!;
    case "closed": return and(eq(conversations.isTest, false), or(eq(conversations.status, "closed"), and(eq(conversations.status, "open"), inArray(leads.status, [...CLOSED_LEAD_STATUSES]))))!;
    // All: every real conversation, grouped (Needs you, Human handling, Agent handling, Closed).
    default: return eq(conversations.isTest, false);
  }
}

const escapeLike = (v: string) => v.replace(/[\\%_]/g, (c) => `\\${c}`);

/** `phoneMarket`: the account's market country, to read a typed local number (phoneSearchSql). */
function searchSql(q: string | undefined, phoneMarket: string | null): SQL | undefined {
  const s = q?.trim();
  if (!s) return undefined;
  const like = `%${escapeLike(s)}%`;
  const conds = [ilike(leads.fullName, like), ilike(leads.company, like), ilike(leads.buyerRef, like)];
  const phone = phoneSearchSql(s, phoneMarket);
  if (phone) conds.push(phone);
  return or(...conds);
}

export type InboxRow = {
  conversationId: string;
  channel: string;
  isTest: boolean;
  status: "open" | "human" | "closed";
  takenOverByUserId: string | null;
  /** `phone`: only to tell an unverified returning lead (lib/leads/unverified.ts); never shown. */
  lead: { id: string; fullName: string; company: string | null; status: LeadStatus; language: string; phone: string };
  marketName: string | null;
  lastActor: string | null;
  /** The person who wrote the last message, if a person did. */
  lastUserId: string | null;
  lastBody: string | null;
  /** The last message's id (the preview checks whether it is a quote card). */
  lastMessageId: string | null;
  lastAt: Date;
  group: InboxGroup;
  /** WhatsApp conversations (and simulated ones with WhatsApp rules on) still in play; null otherwise. */
  window: WindowState | null;
};

export type InboxList = { rows: InboxRow[]; total: number; page: number; pages: number; counts: Record<InboxFilter, number> };

const toDate = (v: unknown): Date | null => (v === null || v === undefined ? null : v instanceof Date ? v : new Date(String(v)));

/**
 * One page of the inbox, most recent activity first (`sort` "oldest": oldest first), plus the count of every
 * filter (search and market applied). Three queries in one parallel batch.
 * `market`: the market switcher's choice (lib/markets/selection.ts), by the
 * lead's market (no market id = the home market); null or missing = all markets.
 */
export async function listInbox(
  db: Db, accountId: string, opts: { filter?: InboxFilter; sort?: InboxSort; q?: string; page?: number; now?: Date; simulateRules?: boolean; market?: { id: string; isHome: boolean } | null } = {},
): Promise<InboxList> {
  const filter = opts.filter ?? "all";
  const now = opts.now ?? new Date();
  const phoneMarket = (opts.q?.replace(/\D/g, "").length ?? 0) >= 3 ? await accountMarketCountry(db, accountId) : null;
  const search = searchSql(opts.q, phoneMarket);
  const scope = and(eq(conversations.accountId, accountId), eq(leads.accountId, accountId), search, marketWhere(leads.marketId, opts.market ?? null));
  const where = and(scope, filterSql(filter));
  const requested = Math.max(1, Math.floor(opts.page ?? 1));

  const n = (cond: SQL) => sql<number>`count(*) filter (where ${cond})`.mapWith(Number);
  const [[counts], rows] = await Promise.all([
    db.select({
      all: n(filterSql("all")), needs_you: n(filterSql("needs_you")), agent: n(filterSql("agent")),
      human: n(filterSql("human")), closed: n(filterSql("closed")), test: n(filterSql("test")),
    }).from(conversations).innerJoin(leads, eq(leads.id, conversations.leadId)).where(scope),
    db.select({
      conversationId: conversations.id, channel: conversations.channel, isTest: conversations.isTest, status: conversations.status,
      takenOverByUserId: conversations.takenOverByUserId, updatedAt: conversations.updatedAt,
      lead: { id: leads.id, fullName: leads.fullName, company: leads.company, status: leads.status, language: leads.language, phone: leads.phone },
      marketName: markets.name,
      lastActor: sql<string | null>`${lastActor}`, lastUserId: sql<string | null>`${lastUserId}`, lastBody: sql<string | null>`${lastBody}`,
      lastMessageId: sql<string | null>`${lastMessageId}`,
      lastAt: sql<unknown>`${lastAt}`, lastBuyerAt: sql<unknown>`${lastBuyerAt}`,
    })
      .from(conversations)
      .innerJoin(leads, eq(leads.id, conversations.leadId))
      .leftJoin(markets, and(eq(markets.id, leads.marketId), eq(markets.accountId, accountId)))
      .where(where)
      .orderBy(opts.sort === "oldest" ? sql`coalesce(${lastAt}, ${conversations.updatedAt}) asc` : sql`coalesce(${lastAt}, ${conversations.updatedAt}) desc`, sql`${conversations.id}`)
      .limit(INBOX_PAGE_SIZE)
      .offset((requested - 1) * INBOX_PAGE_SIZE),
  ]);
  const total = counts[filter];
  const pages = Math.max(1, Math.ceil(total / INBOX_PAGE_SIZE));
  return {
    counts,
    total,
    page: requested,
    pages,
    rows: rows.map((r) => {
      const lastAtDate = toDate(r.lastAt) ?? r.updatedAt;
      return {
        conversationId: r.conversationId, channel: r.channel, isTest: r.isTest, status: r.status, takenOverByUserId: r.takenOverByUserId,
        lead: r.lead, marketName: r.marketName, lastActor: r.lastActor, lastUserId: r.lastUserId, lastBody: r.lastBody, lastMessageId: r.lastMessageId, lastAt: lastAtDate,
        group: inboxGroup({ status: r.status, takenOverByUserId: r.takenOverByUserId, lastActor: r.lastActor, leadStatus: r.lead.status }),
        window: (r.channel === "whatsapp" || (r.channel === SIMULATOR_CHANNEL && !!opts.simulateRules)) && r.status !== "closed" ? windowState(toDate(r.lastBuyerAt), now) : null,
      };
    }),
  };
}

/** One conversation of this account with its lead, or null (ids from another account find nothing). */
export async function inboxConversation(db: Db, accountId: string, conversationId: string) {
  const [row] = await db.select({ conv: conversations, lead: leads, marketName: markets.name })
    .from(conversations)
    .innerJoin(leads, eq(leads.id, conversations.leadId))
    .leftJoin(markets, and(eq(markets.id, leads.marketId), eq(markets.accountId, accountId)))
    .where(and(eq(conversations.id, conversationId), eq(conversations.accountId, accountId), eq(leads.accountId, accountId), ne(conversations.channel, PRACTICE_CHANNEL)));
  return row ?? null;
}

/** The agent's latest hand-off request for a lead (the handoff brief), or null. */
export async function latestHandoff(db: Db, accountId: string, leadId: string): Promise<{ reason: string; summary: string; objections: DealObjection[]; at: Date } | null> {
  const [ev] = await db.select({ data: leadEvents.data, at: leadEvents.createdAt }).from(leadEvents)
    .where(and(eq(leadEvents.accountId, accountId), eq(leadEvents.leadId, leadId), eq(leadEvents.type, "handoff.requested")))
    .orderBy(desc(leadEvents.createdAt)).limit(1);
  if (!ev) return null;
  const d = (ev.data ?? {}) as { reason?: unknown; summary?: unknown; objections?: unknown };
  const reason = typeof d.reason === "string" ? d.reason.trim() : "";
  const summary = typeof d.summary === "string" ? d.summary.trim() : "";
  // O1: the objections as they stood at the hand-over (briefs written before O1 have none).
  const objections = Array.isArray(d.objections) ? readObjections(d.objections as StoredObjection[]) : [];
  return reason || summary || objections.length ? { reason, summary, objections, at: ev.at } : null;
}
