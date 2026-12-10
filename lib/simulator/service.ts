/**
 * The buyer web chat at `/chat/<token>` (reach plan §1): the conversation home
 * of real leads (channel "chat") and of simulated buyers (channel "simulator",
 * buyers with a buyer ID such as SIM-0001, for testing the whole sale).
 *
 * The buyer's message takes the same inbound path as WhatsApp
 * (`receiveLeadMessage` in lib/channels/whatsapp.ts: opted-out leads and
 * not-live accounts ignored, live agent only), plus the spend cap. Replies are
 * delivered by writing them to the conversation (deliverText's simulator
 * branch). Nothing here ever calls Twilio.
 *
 * Scoped by account id everywhere; the only lookup that is not is the public
 * token, which yields the account.
 */
import { isQuoteMessageText } from "@/lib/agent/quote-message";
import { QUOTE_CARD_WAIT_MS } from "./rules";
import { quoteRefLabel } from "@/lib/quotes/numbers";
import { placeBookingCards } from "@/lib/chat/booking-order";
import { marketOfLead } from "@/lib/markets/lead-settings";
import { marketContactSettings } from "@/lib/markets/settings";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { atomic } from "@/db/atomic";
import {
  agentVersions, consentRecords, conversations, followUps, leadEvents, leads, messages, orderFormSettings, sellerAccounts, simulatorLinks, toolCalls, users, voiceSessions,
  type AgentVersion, type Lead, type SellerAccount,
} from "@/db/schema";
import { writeAudit, type Actor } from "@/lib/accounts/audit";
import { approvedTemplate } from "@/lib/channels/connections";
import { openerRefusal, renderTemplate, templateVariables, type OpenerRefusal } from "@/lib/channels/rules";
import { receiveLeadMessage, type InboundResult } from "@/lib/channels/whatsapp";
import { spendCapped } from "@/lib/ai/usage";
import { listMarkets } from "@/lib/markets/service";
import { loadForm } from "@/lib/orders/service";
import { formatMoney } from "@/lib/domain/money";
import { APP_MESSAGE_CALL, appMessageKinds, type AppMessageKind } from "@/lib/agent/app-message";
import { loadQuoteCards } from "@/lib/agent/quote-card-data";
import { buyerCallRows, type BuyerCallRow, type BuyerVoiceState } from "@/lib/voice/buyer";
import { pendingAfterCall } from "@/lib/voice/after-call";
import type { QuoteCardView } from "@/lib/agent/quote-card";
import { isLocale, t, type Locale } from "@/lib/i18n";
import { buyerLocale } from "@/lib/conversations/current-language";
import { openerSource, openerText } from "@/lib/agent/core/opener";
import { openingOf } from "@/lib/trace/build";
import { recordOpener } from "@/lib/trace/record";
import type { TurnRecord } from "@/lib/trace/types";
import { buyerNames, type BuyerNames } from "@/lib/agent/core/names";
import { displaySeller, orderLabel } from "@/lib/orders/service";
import { SMS_NUDGE_EVENTS } from "@/lib/sms/rules";
import { CHAT_OPENED_EVENT } from "@/lib/agent/thread-markers";
import {
  agentTyping, chatLinkExpiresAt, isSimulatedLead, isWebChat, nextBuyerRef, orderFormLinks, safeBrand, simulatedPhone, SIMULATOR_CHANNEL, WEB_CHAT_CHANNELS, webChatChannelOf,
} from "./rules";
import { chatTokenFor, hashToken, linkIdFromChatToken, shortCodeMatches, shortCodeRange } from "./token";

/** Where an opener's question came from, for its trace record (lib/trace/build.ts openingOf). */
type OpenerOpening = NonNullable<TurnRecord["parts"]["opening"]>;

export const SIM_CONSENT = "Simulated buyer for testing";
export const SIM_SOURCE_LABEL = "Simulated buyer";

const isUniqueViolation = (e: unknown): boolean =>
  typeof e === "object" && e !== null &&
  (("code" in e ? (e as { code?: string }).code === "23505" : String(e).includes("23505")) ||
    ("cause" in e && isUniqueViolation((e as { cause?: unknown }).cause)));

// ---------------------------------------------------------------------------
// Simulated buyers
// ---------------------------------------------------------------------------

export type SimBuyerInput = { fullName: string; company: string; language: string; country: string };
export type SimBuyerErrors = Partial<Record<"fullName" | "language" | "country" | "form", string>>;
export type CreateSimBuyerResult = { ok: true; lead: Lead; token: string } | { ok: false; errors: SimBuyerErrors };

/** Validates the "Add simulated buyer" form. Pure. */
export function parseSimBuyer(raw: SimBuyerInput, languages: string[]):
  { ok: true; value: { fullName: string; company: string | null; language: Locale; country: string | null } } | { ok: false; errors: SimBuyerErrors } {
  const errors: SimBuyerErrors = {};
  const fullName = raw.fullName.trim().slice(0, 200);
  if (!fullName) errors.fullName = "Enter the buyer's name.";
  const language = raw.language.trim();
  if (!isLocale(language) || !languages.includes(language)) errors.language = "Choose a language.";
  const country = raw.country.trim().toUpperCase();
  if (country && !/^[A-Z]{2}$/.test(country)) errors.country = "Choose a country.";
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { fullName, company: raw.company.trim().slice(0, 200) || null, language: language as Locale, country: country || null } };
}

/** The buyer ID the next simulated buyer of this account gets (shown in the Add form). */
export async function nextSimBuyerRef(db: Db, accountId: string): Promise<string> {
  const refs = await db.select({ ref: leads.buyerRef }).from(leads).where(and(eq(leads.accountId, accountId), isNotNull(leads.buyerRef)));
  return nextBuyerRef(refs.map((r) => r.ref));
}

/**
 * Adds a simulated buyer: a lead with a buyer ID (SIM-0001…) and a
 * non-dialable phone placeholder, consent recorded as "Simulated buyer for
 * testing", the market from the chosen country (else the home market), and a
 * buyer chat link.
 */
export async function createSimulatedBuyer(
  db: Db, actor: Actor, account: Pick<SellerAccount, "id" | "languages" | "allowSimulatedBuyers">, raw: SimBuyerInput, now = new Date(),
): Promise<CreateSimBuyerResult> {
  // Settings › Simulation › "Allow simulated buyers" off: refused here, not only hidden in the UI.
  if (!account.allowSimulatedBuyers) return { ok: false, errors: { form: "disabled" } };
  const parsed = parseSimBuyer(raw, account.languages);
  if (!parsed.ok) return parsed;
  const v = parsed.value;
  const marketList = await listMarkets(db, account.id);
  // The country decides the market (a market lists its countries); any other country goes to the home market.
  const market = (v.country ? marketList.find((m) => m.countries.includes(v.country!)) : null) ?? marketList.find((m) => m.isHome) ?? marketList[0];

  let lead: Lead | null = null;
  for (let attempt = 0; attempt < 5 && !lead; attempt++) {
    const refs = await db.select({ ref: leads.buyerRef }).from(leads).where(and(eq(leads.accountId, account.id), isNotNull(leads.buyerRef)));
    const buyerRef = nextBuyerRef(refs.map((r) => r.ref));
    try {
      [lead] = await db.insert(leads).values({
        accountId: account.id, fullName: v.fullName, company: v.company, phone: simulatedPhone(buyerRef), buyerRef, language: v.language,
        origin: "manual", sourceLabel: SIM_SOURCE_LABEL, marketId: market?.id ?? null, createdByUserId: actor.userId, lastActivityAt: now,
      }).returning();
    } catch (e) {
      // Another request took this buyer ID a moment ago: try the next one.
      if (!isUniqueViolation(e)) throw e;
    }
  }
  if (!lead) throw new Error("Could not assign a buyer ID");
  await atomic(db, (q) => [
    q.insert(consentRecords).values({
      accountId: account.id, leadId: lead!.id, channel: SIMULATOR_CHANNEL, wording: SIM_CONSENT, source: SIM_CONSENT, capturedAt: now, recordedByUserId: actor.userId,
    }),
    q.insert(leadEvents).values({
      accountId: account.id, leadId: lead!.id, type: "lead.created", actor: actor.userId ? "human" : "system", actorUserId: actor.userId,
      data: { origin: "manual", source: SIM_SOURCE_LABEL, simulated: true, buyerRef: lead!.buyerRef },
    }),
  ]);
  if (actor.actingAs) await writeAudit(db, actor, { accountId: account.id, action: "lead.created", targetType: "lead", targetId: lead.id, details: { simulated: true } });
  const link = await ensureChatLink(db, actor, account.id, lead.id);
  return { ok: true, lead, token: link!.token };
}

// ---------------------------------------------------------------------------
// Chat links
// ---------------------------------------------------------------------------

async function realLead(db: Db, accountId: string, leadId: string) {
  const [lead] = await db.select().from(leads).where(and(eq(leads.id, leadId), eq(leads.accountId, accountId), eq(leads.isTest, false)));
  return lead ?? null;
}

/**
 * When the lead's chat link expires (rules.chatLinkExpiresAt): the latest of
 * the link's creation, the last buyer or team message and the latest
 * conversation start on the web chat ("chat" or "simulator"), a scheduled or
 * sent follow-up's due date, and the latest SMS that points to the chat, plus
 * 14 days. So a link is never expired when an SMS points to it.
 */
export async function chatLinkExpiry(db: Db, accountId: string, leadId: string, linkCreatedAt: Date): Promise<Date> {
  const simConvs = and(eq(conversations.accountId, accountId), eq(conversations.leadId, leadId), inArray(conversations.channel, [...WEB_CHAT_CHANNELS]), eq(conversations.isTest, false));
  const [[msg], [conv], [fu], [sms]] = await Promise.all([
    db.select({ at: sql<unknown>`max(${messages.createdAt})` }).from(messages)
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .where(and(simConvs, eq(messages.accountId, accountId), inArray(messages.actor, ["buyer", "human"]))),
    db.select({ at: sql<unknown>`max(${conversations.createdAt})` }).from(conversations).where(simConvs),
    db.select({ at: sql<unknown>`max(${followUps.dueAt})` }).from(followUps)
      .where(and(eq(followUps.accountId, accountId), eq(followUps.leadId, leadId), inArray(followUps.status, ["scheduled", "sent"]))),
    db.select({ at: sql<unknown>`max(${leadEvents.createdAt})` }).from(leadEvents)
      .where(and(eq(leadEvents.accountId, accountId), eq(leadEvents.leadId, leadId), inArray(leadEvents.type, [...SMS_NUDGE_EVENTS]))),
  ]);
  return chatLinkExpiresAt([linkCreatedAt, asDate(msg?.at), asDate(conv?.at), asDate(fu?.at), asDate(sms?.at)]);
}

const asDate = (v: unknown): Date | null => v == null ? null : v instanceof Date ? v : new Date(String(v));

export type ChatLinkStatus = { token: string; expired: boolean; expiresAt: Date };

/** The lead's active (not reset) chat link with its expiry, or null. Never creates one. */
export async function chatLinkStatus(db: Db, accountId: string, leadId: string, now = new Date()): Promise<ChatLinkStatus | null> {
  const [link] = await db.select({ id: simulatorLinks.id, createdAt: simulatorLinks.createdAt }).from(simulatorLinks)
    .where(and(eq(simulatorLinks.accountId, accountId), eq(simulatorLinks.leadId, leadId), isNull(simulatorLinks.revokedAt)));
  if (!link) return null;
  const expiresAt = await chatLinkExpiry(db, accountId, leadId, link.createdAt);
  return { token: chatTokenFor(link.id), expired: expiresAt <= now, expiresAt };
}

/** The lead's active chat token, or null, expired or not. Never creates one (pages call this on every view). */
export async function activeChatToken(db: Db, accountId: string, leadId: string): Promise<string | null> {
  const [link] = await db.select({ id: simulatorLinks.id }).from(simulatorLinks)
    .where(and(eq(simulatorLinks.accountId, accountId), eq(simulatorLinks.leadId, leadId), isNull(simulatorLinks.revokedAt)));
  return link ? chatTokenFor(link.id) : null;
}

async function insertLink(db: Db, actor: Actor, accountId: string, leadId: string) {
  const id = randomUUID();
  const token = chatTokenFor(id);
  await db.insert(simulatorLinks).values({ id, accountId, leadId, tokenHash: hashToken(token), createdByUserId: actor.userId });
  return token;
}

/** The lead's chat link, created on first use. Null for a lead of another account or a test-lab lead. */
export async function ensureChatLink(db: Db, actor: Actor, accountId: string, leadId: string): Promise<{ token: string; created: boolean } | null> {
  if (!(await realLead(db, accountId, leadId))) return null;
  const existing = await activeChatToken(db, accountId, leadId);
  if (existing) return { token: existing, created: false };
  try {
    const token = await insertLink(db, actor, accountId, leadId);
    if (actor.actingAs) await writeAudit(db, actor, { accountId, action: "simulator.link_created", targetType: "lead", targetId: leadId });
    return { token, created: true };
  } catch (e) {
    // Created by a parallel request: use that one.
    if (!isUniqueViolation(e)) throw e;
    const token = await activeChatToken(db, accountId, leadId);
    return token ? { token, created: false } : null;
  }
}

/** Reset link: the old token stops working at once and a new one is issued. Audited. */
export async function resetChatLink(db: Db, actor: Actor, accountId: string, leadId: string, now = new Date()): Promise<{ token: string } | null> {
  if (!(await realLead(db, accountId, leadId))) return null;
  await db.update(simulatorLinks).set({ revokedAt: now })
    .where(and(eq(simulatorLinks.accountId, accountId), eq(simulatorLinks.leadId, leadId), isNull(simulatorLinks.revokedAt)));
  const token = await insertLink(db, actor, accountId, leadId);
  await writeAudit(db, actor, { accountId, action: "simulator.link_reset", targetType: "lead", targetId: leadId });
  return { token };
}

export type ChatContext = { lead: Lead; account: SellerAccount; brandColor: string };

export type ChatLink =
  | { state: "live"; ctx: ChatContext }
  /** Signed, not reset, but idle for too long: the page says so instead of a 404. */
  | { state: "expired"; ctx: ChatContext };

/**
 * The lead and account behind a public chat token, and whether the link is
 * still live. Null for a malformed, forged or reset token (the page shows 404).
 */
export async function resolveChatLink(db: Db, token: string, now = new Date()): Promise<ChatLink | null> {
  const id = linkIdFromChatToken(token);
  if (!id) return null;
  const [row] = await db.select({ lead: leads, account: sellerAccounts, brandColor: orderFormSettings.brandColor, linkCreatedAt: simulatorLinks.createdAt })
    .from(simulatorLinks)
    .innerJoin(leads, and(eq(leads.id, simulatorLinks.leadId), eq(leads.accountId, simulatorLinks.accountId)))
    .innerJoin(sellerAccounts, eq(sellerAccounts.id, simulatorLinks.accountId))
    .leftJoin(orderFormSettings, eq(orderFormSettings.accountId, simulatorLinks.accountId))
    .where(and(eq(simulatorLinks.id, id), eq(simulatorLinks.tokenHash, hashToken(token)), isNull(simulatorLinks.revokedAt), eq(leads.isTest, false)));
  if (!row) return null;
  const ctx: ChatContext = { lead: row.lead, account: row.account, brandColor: safeBrand(row.brandColor) };
  const expiresAt = await chatLinkExpiry(db, row.account.id, row.lead.id, row.linkCreatedAt);
  return { state: expiresAt <= now ? "expired" : "live", ctx };
}

/** The context behind a live chat token. Null for a malformed, forged, reset or expired token. */
export async function resolveChatToken(db: Db, token: string, now = new Date()): Promise<ChatContext | null> {
  const link = await resolveChatLink(db, token, now);
  return link?.state === "live" ? link.ctx : null;
}

/**
 * The active chat link behind a short code (/c/<code>, lib/simulator/token):
 * its token, lead and account. Null for a malformed or forged code, a reset
 * link, or a test-lab lead. Expired links resolve (the chat page says so).
 */
export async function resolveShortCode(db: Db, code: string): Promise<{ token: string; accountId: string; leadId: string } | null> {
  const range = shortCodeRange(code);
  if (!range) return null;
  const rows = await db.select({ id: simulatorLinks.id, accountId: simulatorLinks.accountId, leadId: simulatorLinks.leadId }).from(simulatorLinks)
    .innerJoin(leads, and(eq(leads.id, simulatorLinks.leadId), eq(leads.accountId, simulatorLinks.accountId)))
    .where(and(gte(simulatorLinks.id, range.from), lte(simulatorLinks.id, range.to), isNull(simulatorLinks.revokedAt), eq(leads.isTest, false)))
    .limit(20);
  const hit = rows.find((r) => shortCodeMatches(code, r.id));
  return hit ? { token: chatTokenFor(hit.id), accountId: hit.accountId, leadId: hit.leadId } : null;
}

export { CHAT_OPENED_EVENT };
/** Opens of the chat closer together than this count once (a reload, a link preview, /c/ then its redirect). */
export const CHAT_OPEN_DEDUPE_MS = 10 * 60_000;

/**
 * Records that the buyer opened the chat: from an SMS (/c/<code>, via "sms")
 * or straight from the chat link (/chat/<token>, via "link", RB2). The
 * seller's thread shows "{buyer} opened the chat · {time}" (board
 * ReachSeller), and any open counts for the named-time retry. Once per
 * CHAT_OPEN_DEDUPE_MS, whichever way. The callers never record the seller's
 * own staff or a platform admin (chatViewerIsStaff).
 */
export async function recordChatOpen(db: Db, accountId: string, leadId: string, now = new Date(), via: "sms" | "link" = "sms"): Promise<boolean> {
  const [recent] = await db.select({ id: leadEvents.id }).from(leadEvents)
    .where(and(eq(leadEvents.accountId, accountId), eq(leadEvents.leadId, leadId), eq(leadEvents.type, CHAT_OPENED_EVENT),
      gt(leadEvents.createdAt, new Date(now.getTime() - CHAT_OPEN_DEDUPE_MS))))
    .limit(1);
  if (recent) return false;
  const [conv] = await db.select({ id: conversations.id }).from(conversations)
    .where(and(eq(conversations.accountId, accountId), eq(conversations.leadId, leadId), inArray(conversations.channel, [...WEB_CHAT_CHANNELS]), eq(conversations.isTest, false)))
    .orderBy(desc(conversations.createdAt)).limit(1);
  await db.insert(leadEvents).values({
    accountId, leadId, type: CHAT_OPENED_EVENT, actor: "buyer", data: { via, ...(conv ? { conversationId: conv.id } : {}) }, createdAt: now,
  });
  return true;
}

/**
 * The web-chat channel a buyer's next message or the seller's opener goes to:
 * the lead's open web chat if there is one (an older "simulator" rehearsal of a
 * real lead keeps going there), else "chat" for a real lead and "simulator" for
 * a simulated buyer.
 */
export async function webChatChannelFor(db: Db, lead: Pick<Lead, "id" | "accountId" | "buyerRef" | "phone">): Promise<string> {
  const [open] = await db.select({ channel: conversations.channel }).from(conversations)
    .where(and(eq(conversations.accountId, lead.accountId), eq(conversations.leadId, lead.id), inArray(conversations.channel, [...WEB_CHAT_CHANNELS]),
      eq(conversations.isTest, false), inArray(conversations.status, ["open", "human"])))
    .orderBy(desc(conversations.createdAt)).limit(1);
  return open?.channel ?? webChatChannelOf(lead);
}

// ---------------------------------------------------------------------------
// Start conversation (the agent's opening message)
// ---------------------------------------------------------------------------

export type SimOpenerRefusal = Exclude<OpenerRefusal, "not_configured" | "no_connection" | "simulated_lead" | "no_phone"> | "simulated_disabled";

/**
 * Simulated buyers (buyer ID set) are tests: they work before go-live (lead
 * decision, 17 Nov), but "Allow simulated buyers" off and a paused account
 * block them. A published (live) agent version is still required, checked by
 * the callers. Null for real leads, which keep the WhatsApp gates unchanged.
 */
export function simulatedBuyerGate(
  lead: { buyerRef?: string | null; phone: string }, account: { status: string; allowSimulatedBuyers: boolean },
): "simulated_disabled" | "account_paused" | null {
  if (!isSimulatedLead(lead)) return null;
  if (!account.allowSimulatedBuyers) return "simulated_disabled";
  if (account.status === "paused") return "account_paused";
  return null;
}

/** The account status the gates see: a simulated buyer counts a setting-up account as live (no go-live needed for tests). */
const gateStatus = (lead: { buyerRef?: string | null; phone: string }, status: string) =>
  isSimulatedLead(lead) && status === "setting_up" ? "live" : status;

/**
 * Whether the agent may open a simulated conversation, and with what. With
 * "Simulate WhatsApp rules" on, every WhatsApp opener gate applies except the
 * provider ones (Twilio, number): an approved opening template is required (and
 * is the opener) and contact hours count. Off: no template is looked up (the
 * playbook opening is used) and no contact hours.
 */
/**
 * `opts.existingConversation`: the opener goes into this already prepared web chat (a lead page hand-over left it
 * empty, lib/chat/start.ts ensureWrittenOpener), so that chat does not count as "already started".
 */
export async function simulatorOpenerFacts(db: Db, accountId: string, leadId: string, now = new Date(), opts: { existingConversation?: string } = {}) {
  const lead = await realLead(db, accountId, leadId);
  if (!lead) return null;
  const [[account], [consent], [live], [active], capped, market] = await Promise.all([
    db.select().from(sellerAccounts).where(eq(sellerAccounts.id, accountId)),
    db.select({ id: consentRecords.id }).from(consentRecords).where(and(eq(consentRecords.accountId, accountId), eq(consentRecords.leadId, leadId))).limit(1),
    db.select().from(agentVersions).where(and(eq(agentVersions.accountId, accountId), eq(agentVersions.status, "live"))),
    db.select({ id: conversations.id }).from(conversations)
      .where(and(
        eq(conversations.accountId, accountId), eq(conversations.leadId, leadId), inArray(conversations.channel, [...WEB_CHAT_CHANNELS]), eq(conversations.isTest, false), ne(conversations.status, "closed"),
        ...(opts.existingConversation ? [ne(conversations.id, opts.existingConversation)] : []),
      ))
      .limit(1),
    spendCapped(db, accountId, now),
    marketOfLead(db, accountId, lead.marketId),
  ]);
  // "Simulate WhatsApp rules" is for simulated buyers only; a real lead's web chat has no 24-hour window or template rule.
  const simulated = isSimulatedLead(lead);
  const rules = simulated && account.simulateWhatsappRules;
  // Same as WhatsApp: the lead's market decides contact hours, time zone and fallback languages.
  const contact = marketContactSettings(account, market);
  // Only WhatsApp requires the template (owner, 10 Dec 2026): without the rules it is neither needed nor used.
  const template = rules ? await approvedTemplate(db, accountId, "opener", lead.language, contact.languages) : null;
  const blocked = simulatedBuyerGate(lead, account);
  let refusal: SimOpenerRefusal | OpenerRefusal | null = blocked ?? openerRefusal({
    twilioConfigured: true,
    lead: { isTest: lead.isTest, status: lead.status },
    hasConsent: !!consent,
    account: { status: gateStatus(lead, account.status), contactHours: contact.contactHours, timezone: contact.timezone },
    hasConnection: true,
    hasApprovedOpener: rules ? !!template : true,
    hasLiveAgent: !!live,
    hasActiveWhatsappConversation: !!active,
    spendCapped: capped,
    now,
  });
  // Contact hours limit seller-started outreach to a real lead (spec 9); simulated chats without the rules ignore them.
  if (simulated && !rules && refusal === "outside_contact_hours") refusal = null;
  return { lead, account, live: live ?? null, template: template ?? null, rules, refusal: refusal as SimOpenerRefusal | null };
}

export type SimStartResult = { ok: true; conversationId: string; messageId: string } | { ok: false; reason: SimOpenerRefusal | "not_found" };

/** The opener's options (lib/chat/start.ts builds them: contact hours, the lead's interest, a continuation line). */
export type SimOpenerOptions = {
  /** `false`: the buyer opened the chat (or a person acted now), so contact hours do not hold the opener back. */
  contactHours?: boolean;
  /** What the lead asked about on the form, when known. */
  leadInterest?: string | null;
  /** The conversation's starting language in place of the lead's (a continuation: the language the buyer last wrote in). */
  language?: Locale;
  /** The first line in place of the opener (lib/chat/continuation.ts), built from the same names; null keeps the opener. */
  firstMessage?: (f: { names: BuyerNames; firstName: string; lang: Locale }) => string | null;
  /**
   * The written opener a call receives as its reference (lib/chat/start.ts writtenOpenerText): always the playbook
   * opening (or the continuation line), never the WhatsApp template, even with "Simulate WhatsApp rules" on.
   */
  callReference?: boolean;
};

type PreparedOpener =
  | { ok: false; reason: SimOpenerRefusal | "not_found" }
  | { ok: true; lead: Lead; versionId: string; channel: string; body: string; templateId: string | null; templateName: string | null; continued: boolean; opening: OpenerOpening };

/**
 * The opener's gates and text (the continuation line, the approved template with WhatsApp rules on, else the
 * playbook opening). No writes. The text comes from one agent version: `existing`'s pinned version for an existing
 * chat, else the live version, which the caller pins on the new conversation (`versionId`), so the two never differ.
 */
async function prepareOpener(
  db: Db, accountId: string, leadId: string, now: Date, opts: SimOpenerOptions, existing?: { id: string; agentVersionId: string },
): Promise<PreparedOpener> {
  const facts = await simulatorOpenerFacts(db, accountId, leadId, now, { existingConversation: existing?.id });
  if (!facts) return { ok: false, reason: "not_found" };
  if (facts.refusal && !(opts.contactHours === false && facts.refusal === "outside_contact_hours")) return { ok: false, reason: facts.refusal };
  const { lead, account, live, template, rules } = facts;
  if (!live) return { ok: false, reason: "no_agent" };
  const version = existing
    ? (await db.select().from(agentVersions).where(and(eq(agentVersions.id, existing.agentVersionId), eq(agentVersions.accountId, accountId))))[0]
    : live;
  if (!version) return { ok: false, reason: "no_agent" };
  const channel = webChatChannelOf(lead);
  return { ok: true, lead, versionId: version.id, channel, ...openerBody(lead, account, version.playbook, template, rules && !opts.callReference, opts) };
}

/**
 * The opener's text from one agent version's playbook, as lib/agent/core/opener.ts openerSource decides: the
 * continuation line, else the approved opening template only when `whatsappTemplateRequired` (a simulated chat with
 * "Simulate WhatsApp rules" on), else the playbook opening (openerText, with what the lead asked about). Shared by
 * buyer web chats (the conversation's version) and the test lab (the version being tested, prepareTestLabOpener).
 */
function openerBody(
  lead: Lead, account: SellerAccount, playbook: AgentVersion["playbook"], template: { id: string; name: string; body: string } | null,
  whatsappTemplateRequired: boolean, opts: SimOpenerOptions,
) {
  const lang: Locale = opts.language ?? (isLocale(lead.language) ? lead.language : "en");
  const vars = templateVariables(lead, account);
  // Names in the lead's language, and the intro's grammar in the agent's gender (decision 2).
  const names = buyerNames(playbook, account, lang);
  const continued = opts.firstMessage?.({ names, firstName: vars["1"], lang }) ?? null;
  const source = openerSource({ continuation: continued !== null, whatsappTemplateRequired, hasApprovedTemplate: !!template });
  // For the trace (lib/trace): where the opener's question came from and the question used.
  const opening = openingOf(source, playbook.opener, lang);
  if (source === "continuation") return { body: continued!, continued: true, templateId: null, templateName: null, opening };
  if (source === "whatsapp_template") return { body: renderTemplate(template!.body, vars), continued: false, templateId: template!.id, templateName: template!.name, opening };
  const body = openerText({ name: vars["1"], agent: names.agent, company: names.seller, gender: names.gender, language: lang, opener: playbook.opener, leadInterest: opts.leadInterest });
  return { body, continued: false, templateId: null, templateName: null, opening };
}

/**
 * Start conversation: the agent sends its opening message on the simulator
 * channel. The text is the playbook opening (lib/agent/core/opener.ts): the
 * agent's name, what the lead asked about and the seller's opening question;
 * with WhatsApp rules on, the approved opening template (required then). No model call.
 *
 * `opts.withoutOpener` (the lead page hand-over, lib/chat/start.ts ensureChatPrepared): the same gates, the
 * conversation and the chat link, but no message yet; postSimulatorOpener writes it later (or a call speaks first).
 */
export async function startSimulatorConversation(
  db: Db, actor: Actor, accountId: string, leadId: string, now = new Date(),
  opts: SimOpenerOptions & { withoutOpener?: boolean } = {},
): Promise<SimStartResult> {
  const p = await prepareOpener(db, accountId, leadId, now, opts);
  if (!p.ok) return p;
  // The version the opener was written from is the one the conversation is pinned to.
  const { lead, versionId, channel } = p;
  const deferred = !!opts.withoutOpener;
  const conversationId = randomUUID();
  const messageId = randomUUID();
  const language = opts.language ?? lead.language;
  await atomic(db, (q) => [
    q.insert(conversations).values({
      id: conversationId, accountId, leadId, channel, agentVersionId: versionId, language, createdByUserId: actor.userId, createdAt: now, updatedAt: now,
    }),
    ...(deferred ? [] : [
      q.insert(messages).values({
        id: messageId, accountId, conversationId, actor: "agent", body: p.body, language, agentVersionId: versionId,
        deliveryStatus: "delivered", templateId: p.templateId, createdAt: now,
      }),
      q.update(leads).set({ status: "waiting_for_reply", lastActivityAt: now })
        .where(and(eq(leads.id, leadId), eq(leads.accountId, accountId), eq(leads.status, "new"))),
    ]),
    q.update(leads).set({ lastActivityAt: now }).where(and(eq(leads.id, leadId), eq(leads.accountId, accountId))),
    q.insert(leadEvents).values({
      id: randomUUID(), accountId, leadId, type: "conversation.started", actor: actor.userId ? "human" : "system", actorUserId: actor.userId,
      data: {
        conversationId, channel,
        ...(deferred ? { openerPending: true } : { ...(p.templateName ? { template: p.templateName } : {}), ...(p.continued ? { continued: true } : {}) }),
      },
    }),
  ]);
  // The opener's trace record (lib/trace): after the write, never failing the start.
  if (!deferred) await recordOpener(db, { accountId, conversationId, messageId, opening: p.opening });
  if (actor.actingAs) await writeAudit(db, actor, { accountId, action: "conversation.started", targetType: "lead", targetId: leadId, details: { conversationId, channel } });
  // The chat link is created at the first outreach (for a real lead, every SMS points to it).
  await ensureChatLink(db, actor, accountId, leadId);
  return { ok: true, conversationId, messageId };
}

/** The opener for an existing web chat (its text and template), from prepareConversationOpener. */
export type ConversationOpener =
  | { ok: true; conversationId: string; leadId: string; body: string; templateId: string | null; language: string; opening: OpenerOpening }
  | { ok: false; reason: SimOpenerRefusal | "not_found" };

/**
 * The opener an existing web chat would get (lib/chat/start.ts writtenOpenerText and ensureWrittenOpener): the same
 * gates and text as startSimulatorConversation, in the conversation's language unless `opts.language` says otherwise.
 * No writes. Not found for a test or non-web-chat conversation.
 */
export async function prepareConversationOpener(
  db: Db, accountId: string, conversationId: string, now: Date, opts: SimOpenerOptions,
): Promise<ConversationOpener> {
  const [conv] = await db.select().from(conversations).where(and(eq(conversations.id, conversationId), eq(conversations.accountId, accountId)));
  if (!conv || conv.isTest || !isWebChat(conv.channel)) return { ok: false, reason: "not_found" };
  const language: Locale | undefined = opts.language ?? (isLocale(conv.language) ? conv.language : undefined);
  // The opener of the version this chat runs on, not whichever is live now.
  const p = await prepareOpener(db, accountId, conv.leadId, now, { ...opts, language }, { id: conv.id, agentVersionId: conv.agentVersionId });
  if (!p.ok) return p;
  return { ok: true, conversationId: conv.id, leadId: conv.leadId, body: p.body, templateId: p.templateId, language: language ?? conv.language, opening: p.opening };
}

/**
 * The opener a new free test-lab chat starts with (owner, 29 Nov 2026: "start with the opening same as voice"): the
 * same text a buyer's web chat gets (openerBody: the playbook opening; the approved opening template only with
 * "Simulate WhatsApp rules" on, as a simulated chat), from the version being tested (`versionId`, the conversation's own: a draft or the live one), not always the live one.
 * No buyer gates: the test lab's own gates (the spend cap, who may test) ran when the chat was started; a test
 * chat is never sent anywhere. Not found for anything but an open test-lab chat ("testlab") on that version.
 * No writes; postSimulatorOpener posts it.
 */
export async function prepareTestLabOpener(
  db: Db, accountId: string, conversationId: string, versionId: string, opts: SimOpenerOptions = {},
): Promise<ConversationOpener> {
  const [conv] = await db.select().from(conversations).where(and(eq(conversations.id, conversationId), eq(conversations.accountId, accountId)));
  if (!conv || !conv.isTest || conv.channel !== "testlab" || conv.status === "closed" || conv.agentVersionId !== versionId) return { ok: false, reason: "not_found" };
  const [[lead], [account], [version]] = await Promise.all([
    db.select().from(leads).where(and(eq(leads.id, conv.leadId), eq(leads.accountId, accountId), eq(leads.isTest, true))),
    db.select().from(sellerAccounts).where(eq(sellerAccounts.id, accountId)),
    db.select().from(agentVersions).where(and(eq(agentVersions.id, versionId), eq(agentVersions.accountId, accountId))),
  ]);
  if (!lead || !account || !version) return { ok: false, reason: "not_found" };
  const language: Locale = opts.language ?? (isLocale(conv.language) ? conv.language : "en");
  // The WhatsApp template only where the WhatsApp rules are simulated (owner, 10 Dec 2026); else not even looked up.
  const required = account.simulateWhatsappRules && !opts.callReference;
  const template = required
    ? await approvedTemplate(db, accountId, "opener", language, marketContactSettings(account, await marketOfLead(db, accountId, lead.marketId)).languages)
    : null;
  const b = openerBody({ ...lead, language }, account, version.playbook, template ?? null, required, { ...opts, language });
  return { ok: true, conversationId: conv.id, leadId: conv.leadId, body: b.body, templateId: b.templateId, language, opening: b.opening };
}

export type SimOpenerPostResult = { ok: true; messageId: string } | { ok: false; reason: "not_empty" };

/**
 * Writes a prepared opener (prepareConversationOpener) into its web chat while the chat holds no agent message yet
 * (lib/chat/start.ts ensureWrittenOpener). Race-safe: one transaction locks the conversation row first, then
 * inserts the message only while the chat holds no agent message and is not closed, so two callers at once (or a
 * call's spoken greeting written first) never give two openers.
 */
export async function postSimulatorOpener(
  db: Db, accountId: string, p: Extract<ConversationOpener, { ok: true }>, now: Date,
): Promise<SimOpenerPostResult> {
  const conv = { id: p.conversationId, leadId: p.leadId };
  const language = p.language;
  const messageId = randomUUID();
  const own = and(eq(conversations.id, conv.id), eq(conversations.accountId, accountId));
  const posted = sql`exists (select 1 from ${messages} where ${messages.id} = ${messageId})`;
  await atomic(db, (q) => [
    // The lock: a second caller waits here until the first one commits; its next statement then sees that message.
    q.update(conversations).set({ updatedAt: now }).where(own),
    // Every column, in the table's order (Drizzle's insert … select needs that); one row: this conversation, when empty.
    q.insert(messages).select(q.select({
      id: sql`${messageId}::uuid`.as("id"),
      accountId: conversations.accountId,
      conversationId: conversations.id,
      actor: sql`'agent'::text`.as("actor"),
      actorUserId: sql`null::uuid`.as("actor_user_id"),
      body: sql`${p.body}::text`.as("body"),
      language: sql`${language}::text`.as("language"),
      agentVersionId: conversations.agentVersionId,
      usage: sql`null::jsonb`.as("usage"),
      channelMessageId: sql`null::text`.as("channel_message_id"),
      deliveryStatus: sql`'delivered'::text`.as("delivery_status"),
      deliveryError: sql`null::text`.as("delivery_error"),
      templateId: sql`${p.templateId}::uuid`.as("template_id"),
      voiceSessionId: sql`null::uuid`.as("voice_session_id"),
      spokenAtMs: sql`null::integer`.as("spoken_at_ms"),
      answerMs: sql`null::integer`.as("answer_ms"),
      typedInCall: sql`false`.as("typed_in_call"),
      createdAt: sql`${now.toISOString()}::timestamptz`.as("created_at"),
    }).from(conversations).where(and(
      own, ne(conversations.status, "closed"),
      sql`not exists (select 1 from ${messages} where ${messages.conversationId} = ${conv.id} and ${messages.actor} = 'agent')`,
    ))),
    q.update(leads).set({ status: "waiting_for_reply", lastActivityAt: now })
      .where(and(eq(leads.id, conv.leadId), eq(leads.accountId, accountId), eq(leads.status, "new"), posted)),
    q.update(leads).set({ lastActivityAt: now }).where(and(eq(leads.id, conv.leadId), eq(leads.accountId, accountId), posted)),
  ]);
  const [row] = await db.select({ id: messages.id }).from(messages).where(and(eq(messages.id, messageId), eq(messages.accountId, accountId)));
  if (!row) return { ok: false, reason: "not_empty" };
  // The opener's trace record (lib/trace): after the write, never failing the post.
  await recordOpener(db, { accountId, conversationId: conv.id, messageId, opening: p.opening });
  return { ok: true, messageId };
}

// ---------------------------------------------------------------------------
// Buyer side: send and read
// ---------------------------------------------------------------------------

export type SimInboundResult = InboundResult | { kind: "ignored"; reason: "empty" | "simulated_disabled" | "account_paused" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The buyer sends a message from the chat page. Same checks as a WhatsApp
 * inbound message (receiveLeadMessage), plus the account's monthly spend cap:
 * at the cap the message is not taken, so no agent turn runs. `clientId`
 * (a UUID from the page) deduplicates a resend of the same message.
 * The caller then runs `replyToBuyer` (after the response).
 */
export async function receiveSimulatorInbound(db: Db, ctx: Pick<ChatContext, "lead">, text: string, clientId: string, now = new Date()): Promise<SimInboundResult> {
  const body = text.trim().slice(0, 4000);
  if (!body) return { kind: "ignored", reason: "empty" };
  // Re-read the lead: it may have opted out since the page loaded.
  const lead = await realLead(db, ctx.lead.accountId, ctx.lead.id);
  if (!lead) return { kind: "ignored", reason: "unknown_sender" };
  const simulated = isSimulatedLead(lead);
  if (simulated && lead.status !== "opted_out") {
    const [[account], [live]] = await Promise.all([
      db.select({ status: sellerAccounts.status, allowSimulatedBuyers: sellerAccounts.allowSimulatedBuyers }).from(sellerAccounts).where(eq(sellerAccounts.id, lead.accountId)),
      db.select({ id: agentVersions.id }).from(agentVersions).where(and(eq(agentVersions.accountId, lead.accountId), eq(agentVersions.status, "live"))),
    ]);
    const blocked = account ? simulatedBuyerGate(lead, account) : null;
    if (blocked) return { kind: "ignored", reason: blocked };
    // Before go-live too, a simulated chat runs only on a published agent version.
    if (!live) return { kind: "ignored", reason: "no_agent" };
  }
  // The monthly spend cap: an open simulated chat keeps replying, as on WhatsApp; a new
  // conversation started by the buyer waits for a person (inboundConversation).
  // Simulated buyers skip the not-live gate (tests during setup); real leads keep it.
  return receiveLeadMessage(db, lead, await webChatChannelFor(db, lead), `sim:${UUID.test(clientId) ? clientId.toLowerCase() : randomUUID()}`, body, now, { allowBeforeGoLive: simulated });
}

/**
 * An order-form link card: the client lays it out per language, with amounts and IDs isolated left-to-right.
 * `pay`: the form is signed and its order waits for payment, so the card reads "Payment · PD-10002" / "Pay now"
 * (the same link opens at the payment step).
 * `ref`: before signing the quote reference ("Q-1002 v1"); once signed the order number ("PD-10002"), as the pay
 * page, the reminders and the bank-transfer reference show it, so the buyer sees one number per order.
 */
export type LinkPreview = { url: string; seller: string; ref: string; oneTime: string | null; recurring: string | null; pay?: boolean };

export type BuyerMessage = {
  id: string;
  /** buyer = the page's own messages; agent; human (a person on the seller's team). */
  from: "buyer" | "agent" | "human";
  body: string;
  at: string;
  /** Ticks on the buyer's own messages: delivered (stored), read (answered). */
  status: "delivered" | "read" | null;
  /** A person's first name above their bubble. */
  name: string | null;
  previews: LinkPreview[];
  /** A message the app wrote (the quote message), shown with its bold lines; absent for ordinary messages. */
  kind?: AppMessageKind;
  /** Said (or typed) in a voice call: the time in the call, in ms. Absent for chat messages. */
  call?: { atMs: number; typed: boolean };
  /** RB3: the agent's line that offered the booking card (its turn's request_callback): the card shows right under it. */
  offersBooking?: true;
};

export type BuyerChat = {
  messages: BuyerMessage[];
  /** "typing…" in the header: an agent turn is running. */
  typing: boolean;
  /** Closed, or the buyer opted out: the input bar is disabled. */
  ended: boolean;
  /** When the latest conversation was closed (shown as a system note), or null. */
  closedAt: string | null;
  /**
   * Quote messages as designed cards, by message id: every card of the chat on
   * every poll (not only newer ones), so a card changes in place (approved,
   * replaced by a newer version, expired).
   */
  cards: Record<string, QuoteCardView>;
  /** The chat's finished voice calls (every poll, like the cards): a "Voice call · 3 min 48 s" row each. */
  calls: BuyerCallRow[];
  /** "Talk to us" (lib/voice/buyer.ts): set by the page and the messages route, which check the gates. */
  voice?: BuyerVoiceState;
  /**
   * Earlier pay cards of an order that a newer pay card for the same order replaced (a payment reminder posts
   * the card again): "<message id> <link>" → the one folded line ("Payment · Q-1002 · latest is below"), in the
   * chat's current language. Every poll carries all of them, so an earlier card folds in place. The buyer page
   * uses the keys and builds the line from its own card labels (the polled language), like every other card.
   */
  foldedPay?: Record<string, string>;
  /**
   * The chat's current language: the latest conversation's (the language of the buyer's latest message,
   * lib/conversations/turn-language.ts), else the lead's. The page's cards follow it as it changes.
   */
  language?: Locale;
};

const CHAT_LIMIT = 200;

/** Order-form link previews (seller, "Order form · Q-2041 v2", totals) for this account's own forms only. */
export async function linkPreviews(db: Db, accountId: string, bodies: string[], lang: Locale, now = new Date()): Promise<Map<string, LinkPreview>> {
  const out = new Map<string, LinkPreview>();
  const links = [...new Map(bodies.flatMap(orderFormLinks).map((l) => [l.url, l])).values()].slice(0, 20);
  await Promise.all(links.map(async (l) => {
    const view = await loadForm(db, l.token, now).catch(() => null);
    if (!view || view.form.accountId !== accountId) return;
    const s = view.form.snapshot;
    out.set(l.url, {
      url: l.url, seller: displaySeller(view.form, lang),
      ref: view.state === "signed" && view.order ? orderLabel(s.seller.tradeName, view.order.number) : quoteRefLabel(s.quote.number, s.quote.version, s.quote.isTest === true),
      oneTime: s.oneTime.totalMinor ? formatMoney(s.oneTime.totalMinor, s.currency) : null,
      recurring: s.recurring.totalMinor ? formatMoney(s.recurring.totalMinor, s.currency) : null,
      pay: view.state === "signed" && !!view.order && view.order.paymentStatus !== "paid" && view.order.paymentStatus !== "refunded",
    });
  }));
  return out;
}

/**
 * Earlier pay cards that a newer pay card for the same order follows (same link: one link per signed form, so per
 * order), keyed "<message id> <link>", with the folded line in `lang`. Cards that are not pay cards (an unsigned
 * form, a paid order) are never folded: they keep their own state. Pure.
 */
export function foldedPayCards(linkRows: readonly { id: string; body: string }[], previews: ReadonlyMap<string, LinkPreview>, lang: Locale): Record<string, string> {
  const latest = new Map<string, string>();
  for (const r of linkRows) for (const l of orderFormLinks(r.body)) if (previews.get(l.url)?.pay) latest.set(l.url, r.id);
  const out: Record<string, string> = {};
  for (const r of linkRows) {
    for (const l of orderFormLinks(r.body)) {
      const p = previews.get(l.url);
      if (!p?.pay || latest.get(l.url) === r.id) continue;
      out[`${r.id} ${l.url}`] = t("buyer.sim.pay_folded", { order: p.ref.replace(/ v1$/, "") }, lang);
    }
  }
  return out;
}

/**
 * What the buyer page shows: the lead's simulator conversations (oldest
 * first; internal system notes left out). `after` returns only newer messages.
 * Loading marks the seller's delivered messages as read.
 */
export async function buyerChat(db: Db, ctx: ChatContext, opts: { after?: string | null; now?: Date } = {}): Promise<BuyerChat> {
  const now = opts.now ?? new Date();
  const accountId = ctx.account.id;
  const convs = await db.select().from(conversations)
    .where(and(eq(conversations.accountId, accountId), eq(conversations.leadId, ctx.lead.id), inArray(conversations.channel, [...WEB_CHAT_CHANNELS]), eq(conversations.isTest, false)))
    .orderBy(asc(conversations.createdAt));
  const [lead] = await db.select({ status: leads.status }).from(leads).where(and(eq(leads.id, ctx.lead.id), eq(leads.accountId, accountId)));
  const latest = convs.at(-1) ?? null;
  const ended = lead?.status === "opted_out" || latest?.status === "closed";
  const closedAt = latest?.status === "closed" ? latest.updatedAt.toISOString() : null;
  // The chat's current language (each turn stores the buyer's latest language on the conversation); the lead's is only the start.
  const lang: Locale = buyerLocale(latest?.language ?? ctx.lead.language);
  if (convs.length === 0) return { messages: [], typing: false, ended, closedAt, cards: {}, calls: [], language: lang };
  const ids = convs.map((c) => c.id);
  const scope = and(eq(messages.accountId, accountId), inArray(messages.conversationId, ids), inArray(messages.actor, ["buyer", "agent", "human"]));

  let afterCond = undefined;
  if (opts.after && UUID.test(opts.after)) {
    const [a] = await db.select({ at: messages.createdAt, id: messages.id }).from(messages).where(and(scope, eq(messages.id, opts.after)));
    if (a) afterCond = or(gt(messages.createdAt, a.at), and(eq(messages.createdAt, a.at), gt(messages.id, a.id)));
  }
  const rows = (await db.select({ m: messages, firstName: users.firstName }).from(messages).leftJoin(users, eq(users.id, messages.actorUserId))
    .where(and(scope, afterCond)).orderBy(desc(messages.createdAt), desc(messages.id)).limit(CHAT_LIMIT)).reverse();

  // The last answer from the seller's side, for the buyer's "read" ticks (a reply means it was read).
  const [lastReply] = await db.select({ at: sql<unknown>`max(${messages.createdAt})` }).from(messages)
    .where(and(eq(messages.accountId, accountId), inArray(messages.conversationId, ids), inArray(messages.actor, ["agent", "human"])));
  const repliedAt = lastReply?.at == null ? null : lastReply.at instanceof Date ? lastReply.at : new Date(String(lastReply.at));
  // System notes count here: a failed agent turn leaves one, so "typing…" stops at once (UX: no ghost typing).
  // The "Voice call ended" line the call stores does not count: the summary row stands for it, and an
  // unanswered last turn of the call is answered right after it (lib/voice/after-call.ts).
  const [lastRow] = await db.select({ actor: messages.actor, createdAt: messages.createdAt, voiceSessionId: messages.voiceSessionId }).from(messages)
    .where(and(
      eq(messages.accountId, accountId), eq(messages.conversationId, latest!.id), inArray(messages.actor, ["buyer", "agent", "human", "system"]),
      sql`not (${messages.actor} = 'system' and ${messages.body} like 'Voice call ended · %')`,
    ))
    .orderBy(desc(messages.createdAt)).limit(1);
  let last: { actor: string; createdAt: Date } | undefined = lastRow;
  if (lastRow?.actor === "buyer" && lastRow.voiceSessionId) {
    // The buyer's last line was on a call that has ended: "typing…" while its answer is due in the chat, from the call's end.
    const [call] = await db.select({ status: voiceSessions.status }).from(voiceSessions).where(and(eq(voiceSessions.id, lastRow.voiceSessionId), eq(voiceSessions.accountId, accountId)));
    if (call?.status === "ended") {
      const due = await pendingAfterCall(db, accountId, latest!.id);
      last = due?.session.endedAt ? { actor: "buyer", createdAt: new Date(Math.max(lastRow.createdAt.getTime(), due.session.endedAt.getTime())) } : { actor: "system", createdAt: lastRow.createdAt };
    }
  }

  await db.update(messages).set({ deliveryStatus: "read" })
    .where(and(eq(messages.accountId, accountId), inArray(messages.conversationId, ids), inArray(messages.actor, ["agent", "human"]), eq(messages.deliveryStatus, "delivered")));

  // Every order-form link from the seller's side in the whole chat (not only this poll's), oldest first: the pay
  // cards that a newer one for the same order follows are folded.
  const linkRows = await db.select({ id: messages.id, body: messages.body }).from(messages)
    .where(and(scope, inArray(messages.actor, ["agent", "human"]), sql`${messages.body} like ${"%/f/%"}`))
    .orderBy(asc(messages.createdAt), asc(messages.id));
  const [previews, calls, cards, callRows] = await Promise.all([
    linkPreviews(db, accountId, [...rows.filter((r) => r.m.actor !== "buyer").map((r) => r.m.body), ...linkRows.map((r) => r.body)], lang, now),
    db.select({ name: toolCalls.name, outcome: toolCalls.outcome, result: toolCalls.result, messageId: toolCalls.messageId }).from(toolCalls)
      .where(and(eq(toolCalls.accountId, accountId), inArray(toolCalls.conversationId, ids), inArray(toolCalls.name, ["create_quote", APP_MESSAGE_CALL, "request_callback"]))),
    // Every card's fixed text and direction follow the chat's current language, on every poll (earlier cards too).
    loadQuoteCards(db, accountId, ids, { audience: "buyer", now, language: lang }),
    buyerCallRows(db, accountId, ids),
  ]);
  const kinds = appMessageKinds(calls);
  // A quote message is written while its turn runs; the link to its card (the turn's create_quote row) is stored
  // when the turn ends (a chat turn, or the agent's turn in a call). Until then the message waits, with everything
  // after it, so the buyer never sees the quote's raw text: it arrives together with its card. A quote message
  // still without a card after QUOTE_CARD_WAIT_MS shows as text (its card could not be made).
  const waiting = rows.findIndex(({ m }) => m.actor === "agent" && !m.voiceSessionId && !cards[m.id]
    && now.getTime() - m.createdAt.getTime() < QUOTE_CARD_WAIT_MS && isQuoteMessageText(m.body));
  if (waiting >= 0) rows.splice(waiting);
  // RB3: the booking card right under the agent's line that offered it (lib/chat/booking-order.ts).
  const offers = new Set(calls.flatMap((c) => (c.name === "request_callback" && c.outcome === "ok" && c.messageId ? [c.messageId] : [])));
  const placed = placeBookingCards(rows, ({ m }) => ({ id: m.id, actor: m.actor, isCard: kinds.get(m.id) === "booking", offersCard: offers.has(m.id) }));
  return {
    language: lang,
    foldedPay: foldedPayCards(linkRows, previews, lang),
    typing: !ended && agentTyping(latest, last ?? null, ctx.account.status, now),
    closedAt,
    ended,
    cards,
    calls: callRows,
    messages: placed.map(({ m, firstName }) => ({
      id: m.id,
      from: m.actor as BuyerMessage["from"],
      body: m.body,
      at: m.createdAt.toISOString(),
      status: m.actor === "buyer" ? (repliedAt && repliedAt >= m.createdAt ? "read" : "delivered") : null,
      name: m.actor === "human" ? (firstName || t("buyer.sim.team", undefined, lang)) : null,
      previews: m.actor === "buyer" ? [] : orderFormLinks(m.body).map((l) => previews.get(l.url)).filter((p): p is LinkPreview => !!p),
      ...(kinds.has(m.id) ? { kind: kinds.get(m.id) } : {}),
      ...(offers.has(m.id) ? { offersBooking: true as const } : {}),
      ...(m.voiceSessionId && m.spokenAtMs !== null ? { call: { atMs: m.spokenAtMs, typed: m.typedInCall } } : {}),
    })),
  };
}

/**
 * The header's names in the lead's language: the live agent's name for that
 * language (else its playbook name, else "<trade name> assistant"), the
 * seller's local trade name, and the agent's gender for the Hebrew grammar.
 */
export async function chatNames(db: Db, account: Pick<SellerAccount, "id" | "tradeName" | "tradeNameLocal">, lang: string): Promise<BuyerNames> {
  const [live] = await db.select({ playbook: agentVersions.playbook }).from(agentVersions)
    .where(and(eq(agentVersions.accountId, account.id), eq(agentVersions.status, "live")));
  return buyerNames(live?.playbook ?? null, account, lang);
}

// ---------------------------------------------------------------------------
// Seller side
// ---------------------------------------------------------------------------

/** Settings › Simulation: "Simulate WhatsApp rules" for simulated chats. Audited. */
export async function setSimulateWhatsappRules(db: Db, actor: Actor, accountId: string, on: boolean) {
  await setSimulatorSettings(db, actor, accountId, { simulateWhatsappRules: on });
}

/** Settings › Simulation: both switches. Audited. */
export async function setSimulatorSettings(
  db: Db, actor: Actor, accountId: string, s: { simulateWhatsappRules?: boolean; allowSimulatedBuyers?: boolean },
) {
  await db.update(sellerAccounts).set(s).where(eq(sellerAccounts.id, accountId));
  await writeAudit(db, actor, { accountId, action: "simulator.settings_changed", targetType: "account", targetId: accountId, details: s });
}

export { isSimulatedLead };
