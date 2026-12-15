/**
 * The facts of a conversation as data (owner decision 3, 27 Nov, agreed with the Voice session): the buyer's
 * latest live quotes, the offers made on them and how each stands, and the order form. One builder for chat and
 * calls: the chat turn renders it into its per-turn context (renderConversationFacts), the voice call reads the
 * same data. Plain facts only: labels and values, no instructions.
 *
 * - Quotes: the lead's live quotes (not cancelled or replaced), newest first, at most MAX_FACT_QUOTES, each at its
 *   current version with its lines (code, name, quantity, line price), totals and valid-until (the quote market's
 *   date). A quote held for the seller's approval is marked `held`: its figures are data, never figures a reply may
 *   state (conversationFactsFigures keeps them apart).
 * - Offers: every offer made on the lead (check_offer results), oldest first, with its outcome (offer-records.ts
 *   offerHistory: offered, accepted, not taken, expired, needs approval).
 * - Order form: the lead's latest order form that was not replaced, with its quote and status, and the order.
 * Reads only; every read is scoped by account.
 */
import { and, desc, eq, inArray, isNull, notInArray } from "drizzle-orm";
import type { Db } from "@/db/types";
import { catalogItems, conversations, leads, markets, orderForms, orders, quoteLines, quoteVersions, quotes, sellerAccounts, type QuoteStatus } from "@/db/schema";
import { formatMoney } from "@/lib/domain/money";
import { localDateIso } from "@/lib/format";
import { marketTimezone } from "@/lib/markets/settings";
import { sentDraftQuoteIds } from "@/lib/quotes/service";
import { quoteNumberLabel, quoteRefLabel } from "@/lib/quotes/numbers";
import { leadOfferCalls, offerHistory } from "./offer-records";
import { amountsIncludeVat, beforeVat, includingVat, vatAlwaysMentioned, type VatSettings } from "@/lib/sales-core";
import type { OfferOutcome } from "./offers";

/** At most this many live quotes in the facts, newest first. */
export const MAX_FACT_QUOTES = 3;

export type FactQuoteLine = {
  code: string;
  name: string;
  qty: number;
  charge: "one-time" | "monthly" | "yearly";
  /** The line's price as the quote states it (its total for the quantity), or null while the seller has to price it. */
  price: string | null;
  /** The same in minor units, on the quote's list basis (`FactQuote.vat`), and its period (recurring lines). */
  minor: number | null;
  period: "month" | "year" | null;
};

export type FactQuote = {
  /** "Q-1012" */
  number: string;
  version: number;
  /** "sent": the buyer has it; "ready": made, not sent yet; "awaiting_approval": held for the seller's approval. */
  status: "sent" | "ready" | "awaiting_approval";
  /** Held for the seller's approval: its figures may not be stated yet. */
  held: boolean;
  currency: string;
  lines: FactQuoteLine[];
  totals: {
    /** The one-time total including VAT (null while a line is still to be priced). */
    todayIncludingVat: string | null;
    /** The recurring total including VAT, with its period (null when there are no recurring lines). */
    recurringIncludingVat: string | null;
    /** The discount on the one-time charges, in percent (0 = none). */
    discountPercent: number;
  };
  /** "YYYY-MM-DD" in the quote market's time zone. */
  validUntil: string;
  /**
   * The quote version's VAT basis and totals in minor units (the totals include VAT; `*TaxMinor` is the VAT in each),
   * for the V2 chat rendering (renderConversationFactsChat). The default rendering does not read it.
   */
  vat: {
    pricesIncludeTax: boolean; taxRateBp: number; period: "month" | "year";
    oneTimeTotalMinor: number; oneTimeTaxMinor: number; recurringTotalMinor: number; recurringTaxMinor: number;
  };
};

export type FactOffer = {
  /** "OF-1a2b3c" */
  id: string;
  /** The offer's plain terms, as check_offer gave them. */
  terms: string;
  /** The quote it was made on: "Q-1012 v1". */
  quote: string;
  outcome: OfferOutcome;
};

export type FactOrderForm = {
  /** The quote it is for: "Q-1012 v2". */
  quote: string;
  status: "sent" | "opened" | "signed" | "link_expired";
  /** For a quote version that is no longer the latest live quote's current one. */
  outdated: boolean;
  /** The order exists (signed) and whether it is paid. */
  signed: boolean;
  paid: boolean;
};

export type ConversationFacts = {
  quotes: FactQuote[];
  offers: FactOffer[];
  orderForm: FactOrderForm | null;
};

export const NO_FACTS: ConversationFacts = { quotes: [], offers: [], orderForm: null };

const chargeOf = (chargeType: string, period: string | null): FactQuoteLine["charge"] =>
  chargeType === "one_time" ? "one-time" : period === "year" ? "yearly" : "monthly";

/** The facts of a conversation (its lead's quotes, offers and order form). NO_FACTS when it is not this account's. */
export async function conversationFacts(db: Db, accountId: string, conversationId: string): Promise<ConversationFacts> {
  const [conv] = await db.select({ leadId: conversations.leadId }).from(conversations)
    .where(and(eq(conversations.id, conversationId), eq(conversations.accountId, accountId)));
  if (!conv) return NO_FACTS;
  return leadFacts(db, accountId, conv.leadId);
}

/** The facts of a lead (every conversation of the lead: quotes and offers belong to the lead). */
export async function leadFacts(db: Db, accountId: string, leadId: string): Promise<ConversationFacts> {
  const [live, calls, [form], [order], [account], [ofLead]] = await Promise.all([
    db.select({ q: quotes, v: quoteVersions }).from(quotes)
      .innerJoin(quoteVersions, and(eq(quoteVersions.quoteId, quotes.id), eq(quoteVersions.version, quotes.currentVersion), eq(quoteVersions.accountId, accountId)))
      .where(and(eq(quotes.accountId, accountId), eq(quotes.leadId, leadId), notInArray(quotes.status, ["cancelled", "replaced"])))
      .orderBy(desc(quotes.number)).limit(MAX_FACT_QUOTES),
    leadOfferCalls(db, accountId, leadId),
    db.select({ status: orderForms.status, quoteId: orderForms.quoteId, number: quotes.number, isTest: quotes.isTest, version: quoteVersions.version })
      .from(orderForms)
      .innerJoin(quotes, and(eq(quotes.id, orderForms.quoteId), eq(quotes.accountId, accountId)))
      .innerJoin(quoteVersions, and(eq(quoteVersions.id, orderForms.quoteVersionId), eq(quoteVersions.accountId, accountId)))
      .where(and(eq(orderForms.accountId, accountId), eq(orderForms.leadId, leadId), isNull(orderForms.supersededById)))
      .orderBy(desc(orderForms.createdAt)).limit(1),
    db.select({ paymentStatus: orders.paymentStatus }).from(orders)
      .where(and(eq(orders.accountId, accountId), eq(orders.leadId, leadId))).orderBy(desc(orders.createdAt)).limit(1),
    db.select({ timezone: sellerAccounts.timezone }).from(sellerAccounts).where(eq(sellerAccounts.id, accountId)),
    db.select({ market: markets }).from(markets).innerJoin(leads, eq(leads.marketId, markets.id))
      .where(and(eq(leads.id, leadId), eq(leads.accountId, accountId), eq(markets.accountId, accountId))),
  ]);
  const zoneOf = new Map<string | null, string>();
  const tz = async (marketId: string | null): Promise<string> => {
    if (!account) return "UTC";
    if (zoneOf.has(marketId)) return zoneOf.get(marketId)!;
    const market = marketId === null
      ? null
      : ofLead?.market.id === marketId
        ? ofLead.market
        : (await db.select().from(markets).where(and(eq(markets.id, marketId), eq(markets.accountId, accountId))))[0] ?? null;
    const zone = marketTimezone(account, market);
    zoneOf.set(marketId, zone);
    return zone;
  };

  const versionIds = live.map((r) => r.v.id);
  const lineRows = versionIds.length
    ? await db.select().from(quoteLines).where(and(eq(quoteLines.accountId, accountId), inArray(quoteLines.quoteVersionId, versionIds))).orderBy(quoteLines.sortOrder)
    : [];
  const itemIds = [...new Set(lineRows.map((l) => l.catalogItemId).filter((x): x is string => !!x))];
  const plain = new Map((itemIds.length
    ? await db.select({ id: catalogItems.id, plainName: catalogItems.plainName }).from(catalogItems).where(and(eq(catalogItems.accountId, accountId), inArray(catalogItems.id, itemIds)))
    : []).map((i) => [i.id, i.plainName?.trim() || null]));
  // Drafts the app already sent show as sent (lib/quotes/service.ts sentDraftQuoteIds), matched in this lead's own
  // conversations: a test quote and a real one can share a number (separate sequences, lib/quotes/numbers.ts).
  const sent = await sentDraftQuoteIds(db, accountId, live.map((r) => ({ id: r.q.id, number: r.q.number, status: r.q.status as QuoteStatus, currentVersion: r.q.currentVersion, leadId: r.q.leadId, isTest: r.q.isTest })));

  const quoteFacts: FactQuote[] = [];
  for (const { q, v } of live) {
    const money = (m: number, period?: "month" | "year") => formatMoney(m, v.currency, period ? { period } : {});
    const lines = lineRows.filter((l) => l.quoteVersionId === v.id).map((l): FactQuoteLine => {
      const period = l.chargeType === "one_time" ? null : l.period === "year" ? "year" : "month";
      return {
        code: l.sku,
        name: (l.catalogItemId ? plain.get(l.catalogItemId) : null) ?? l.name,
        qty: l.qty,
        charge: chargeOf(l.chargeType, l.period),
        price: l.lineTotalMinor === null ? null : money(l.lineTotalMinor, period ?? undefined),
        minor: l.lineTotalMinor, period,
      };
    });
    const held = q.status === "awaiting_approval";
    const complete = lines.every((l) => l.price !== null);
    quoteFacts.push({
      number: quoteNumberLabel(q.number, q.isTest), version: v.version,
      status: held ? "awaiting_approval" : q.status === "sent" || sent.has(q.id) ? "sent" : "ready",
      held, currency: v.currency, lines,
      totals: {
        todayIncludingVat: complete ? money(v.oneTimeTotalMinor) : null,
        recurringIncludingVat: v.recurringTotalMinor > 0 ? money(v.recurringTotalMinor, v.recurringPeriod === "year" ? "year" : "month") : null,
        discountPercent: v.discountBp / 100,
      },
      validUntil: localDateIso(v.validUntil, await tz(v.marketId)),
      vat: {
        pricesIncludeTax: v.pricesIncludeTax, taxRateBp: v.taxRateBp, period: v.recurringPeriod === "year" ? "year" : "month",
        oneTimeTotalMinor: v.oneTimeTotalMinor, oneTimeTaxMinor: v.oneTimeTaxMinor, recurringTotalMinor: v.recurringTotalMinor, recurringTaxMinor: v.recurringTaxMinor,
      },
    });
  }

  const offers: FactOffer[] = offerHistory(calls, new Date()).map((h) => ({
    id: h.record.id, terms: h.record.terms, quote: quoteRefLabel(h.record.quoteNumber, h.record.quoteVersion, h.record.quoteTest === true), outcome: h.outcome,
  }));

  const latest = live[0];
  const orderForm: FactOrderForm | null = form
    ? {
        quote: quoteRefLabel(form.number, form.version, form.isTest),
        status: form.status,
        outdated: !latest || latest.q.id !== form.quoteId || latest.q.currentVersion !== form.version,
        signed: !!order,
        paid: order?.paymentStatus === "paid",
      }
    : null;
  return { quotes: quoteFacts, offers, orderForm };
}

const STATUS_TEXT: Record<FactQuote["status"], string> = {
  sent: "sent to the buyer",
  ready: "ready, not sent yet",
  awaiting_approval: "waiting for the seller's approval",
};
const OUTCOME_TEXT: Record<OfferOutcome, string> = {
  offered: "open",
  needs_approval: "open; a larger discount waits for the seller's approval",
  accepted: "accepted",
  not_taken: "not taken (a later offer followed)",
  expired: "expired",
};
const FORM_TEXT: Record<FactOrderForm["status"], string> = {
  sent: "sent, not opened yet",
  opened: "opened, not signed yet",
  signed: "signed",
  link_expired: "link expired",
};

/**
 * The facts as plain text (pure): labels and values only, no instructions. "" when there is nothing (no quote, no
 * offer, no order form). A quote held for approval shows its lines without prices and no totals.
 */
export function renderConversationFacts(f: ConversationFacts): string {
  return renderFacts(f, (q, out) => {
    out.push(`  Lines: ${q.lines.map((l) => `${l.qty} × ${l.code} (${l.name}), ${l.charge}: ${l.price ?? "priced by the seller"}`).join("; ")}.`);
    const t = [
      `today ${q.totals.todayIncludingVat ?? "to be priced by the seller"} including VAT`,
      q.totals.recurringIncludingVat ? `recurring ${q.totals.recurringIncludingVat} including VAT` : "",
      q.totals.discountPercent > 0 ? `discount ${q.totals.discountPercent}% off the one-time charges` : "",
    ].filter(Boolean);
    out.push(`  Totals: ${t.join("; ")}.`);
  });
}

/** The facts block; `amounts` writes a quote's lines and totals when it is not held (a held quote: no amounts). */
function renderFacts(f: ConversationFacts, amounts: (q: FactQuote, out: string[]) => void): string {
  const out: string[] = [];
  if (f.quotes.length) {
    out.push("Quotes (newest first):");
    for (const q of f.quotes) {
      out.push(`- ${q.number} v${q.version}. Status: ${STATUS_TEXT[q.status]}.${q.held ? "" : ` Valid until: ${q.validUntil}.`}`);
      if (q.held) {
        out.push(`  Lines: ${q.lines.map((l) => `${l.qty} × ${l.code} (${l.name}), ${l.charge}`).join("; ")}.`);
        out.push("  Totals: not final until the seller approves.");
      } else amounts(q, out);
    }
  }
  if (f.offers.length) {
    out.push("Offers made (oldest first):");
    for (const o of f.offers) out.push(`- ${o.id} on ${o.quote}: ${o.terms} Outcome: ${OUTCOME_TEXT[o.outcome]}.`);
  }
  if (f.orderForm) {
    const o = f.orderForm;
    out.push(`Order form: for ${o.quote}, ${FORM_TEXT[o.status]}${o.outdated ? "; for an earlier quote or version" : ""}.${o.signed ? ` Order: signed, ${o.paid ? "paid" : "not paid yet"}.` : ""}`);
  }
  return out.length ? `## Facts of this conversation\n${out.join("\n")}` : "";
}

/**
 * One quote's amounts as the V2 chat says them (owner, 14 Dec 2026; P3 of the paid check), pure: the main basis is
 * the setting `amounts_said` (before VAT, the default; or including VAT), with the same conversion the chat's tool
 * results use (lib/sales-core beforeVat / includingVat on the line totals: never applied twice, a list on the other
 * basis is converted, a list already on it is taken as it is; the totals as price_logic has them: before VAT is the
 * stored total less its VAT, including VAT the stored total). `other`: the totals on the other basis (none with no VAT).
 */
export function chatQuoteAmounts(q: FactQuote, s?: VatSettings): {
  basis: "before VAT" | "including VAT" | null; lines: (string | null)[]; today: string | null; recurring: string | null;
  other: { basis: "before VAT" | "including VAT"; today: string | null; recurring: string | null } | null;
} {
  const v = q.vat;
  const money = (m: number, period?: "month" | "year") => formatMoney(m, q.currency, period ? { period } : {});
  const complete = q.lines.every((l) => l.minor !== null);
  if (v.taxRateBp <= 0) {
    return {
      basis: null, lines: q.lines.map((l) => l.price), other: null,
      today: complete ? money(v.oneTimeTotalMinor) : null,
      recurring: v.recurringTotalMinor > 0 ? money(v.recurringTotalMinor, v.period) : null,
    };
  }
  const incl = amountsIncludeVat(s);
  const totals = (including: boolean) => ({
    today: complete ? money(including ? v.oneTimeTotalMinor : v.oneTimeTotalMinor - v.oneTimeTaxMinor) : null,
    recurring: v.recurringTotalMinor > 0 ? money(including ? v.recurringTotalMinor : v.recurringTotalMinor - v.recurringTaxMinor, v.period) : null,
  });
  return {
    basis: incl ? "including VAT" : "before VAT",
    lines: q.lines.map((l) => (l.minor === null ? null : money(incl ? includingVat(l.minor, v) : beforeVat(l.minor, v), l.period ?? undefined))),
    ...totals(incl),
    other: { basis: incl ? "before VAT" : "including VAT", ...totals(!incl) },
  };
}

/**
 * The facts as the V2 chat turn reads them (pure; owner, 14 Dec 2026, P3): as renderConversationFacts, except a quote's
 * amounts, which are in the basis the agent says (`amounts_said`), each labelled, with the other basis as one labelled
 * line ("(only if the buyer asks about VAT)" with `mention_vat` only_if_asked, the default; no bracket with always).
 * A quote with no VAT: its amounts as stored, with no VAT label. A held quote: as before (no amounts). Calls read the
 * default rendering (renderConversationFacts), unchanged.
 */
export function renderConversationFactsChat(f: ConversationFacts, s?: VatSettings): string {
  return renderFacts(f, (q, out) => {
    const a = chatQuoteAmounts(q, s);
    const label = a.basis ? ` (${a.basis})` : "";
    out.push(`  Lines${label}: ${q.lines.map((l, i) => `${l.qty} × ${l.code} (${l.name}), ${l.charge}: ${a.lines[i] ?? "priced by the seller"}`).join("; ")}.`);
    const t = [
      `today ${a.today ?? "to be priced by the seller"}`,
      a.recurring ? `recurring ${a.recurring}` : "",
      q.totals.discountPercent > 0 ? `discount ${q.totals.discountPercent}% off the one-time charges` : "",
    ].filter(Boolean);
    out.push(`  Totals${label}: ${t.join("; ")}.`);
    if (a.other) {
      const o = [`today ${a.other.today ?? "to be priced by the seller"}`, a.other.recurring ? `recurring ${a.other.recurring}` : ""].filter(Boolean);
      const head = `${a.other.basis === "including VAT" ? "Including VAT" : "Before VAT"} ${q.vat.taxRateBp / 100}%`;
      out.push(`  ${head}${vatAlwaysMentioned(s) ? "" : " (only if the buyer asks about VAT)"}: ${o.join("; ")}.`);
    }
  });
}

/**
 * The chat rendering's figures for the reply figure check (pure): the amounts of quotes not held, in the block's bases
 * (renderConversationFactsChat), so a reply may restate what the block shows.
 */
export function conversationFactsChatFigures(f: ConversationFacts, s?: VatSettings): unknown[] {
  return f.quotes.filter((q) => !q.held).map((q) => chatQuoteAmounts(q, s));
}

/**
 * The facts' figures for the reply figure check (pure): `allowed`, what a reply may restate (quotes not held, the
 * offers' terms); `held`, the figures of quotes held for the seller's approval, which stay withheld.
 */
export function conversationFactsFigures(f: ConversationFacts): { allowed: unknown[]; held: unknown[] } {
  const figures = (q: FactQuote) => ({ lines: q.lines.map((l) => l.price), totals: q.totals });
  return {
    allowed: [...f.quotes.filter((q) => !q.held).map(figures), ...f.offers.map((o) => o.terms)],
    held: f.quotes.filter((q) => q.held).map(figures),
  };
}
