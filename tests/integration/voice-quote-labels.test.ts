/**
 * Quote labels on voice calls (lib/quotes/numbers.ts, "T-n everywhere"): a test call's quote reads "T-<n>" wherever
 * the voice code names it (the send_order_form repair, the stage's latest-quote line, the objection card's price
 * offer line), a buyer call's stays "Q-<n>" as before; a quote the model names is resolved within the lead as the
 * tools resolve it (leadQuoteByRef), so a named "T-1" is honoured when the lead also has T-2. Polar demo seed, the
 * guarded engine, PGlite and a fake realtime model: no paid call.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, asc, desc, eq } from "drizzle-orm";
import { orderForms, quotes, toolCalls, users, type User } from "@/db/schema";
import { quoteNumberLabel } from "@/lib/quotes/numbers";
import { createQuote } from "@/lib/quotes/service";
import { latestQuoteOf } from "@/lib/voice-guarded/objection-card";
import { createTestDb, type TestDb } from "../helpers/db";
import { liveVersion, parityCall, parityConversation } from "../helpers/voice-parity";

const GEMINI = "google/gemini-3.8-live";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: User;
let acc: string;
let versionId: string;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [admin] = await db.insert(users).values({ clerkId: "c_ql", email: "ql@platform.test", role: "super_admin" }).returning();
  const { createDemoAccount } = await import("@/lib/demo/seed");
  const a = await createDemoAccount(db, admin, { name: "Polar Demo", ownerEmail: "owner-ql@platform.test", now: new Date(Date.UTC(2026, 10, 26, 8, 0, 0)) });
  if (!a.ok) throw new Error("refused");
  acc = a.summary.accountId;
  versionId = (await liveVersion(db, acc)).id;
}, 180_000);
afterAll(async () => t.close());

const quoteFacts = { updates: [{ key: "sites", value: "2", provenance: "buyer" }, { key: "fridges", value: "6", provenance: "buyer" }, { key: "current_monitoring", value: "Paper logs", provenance: "buyer" }], next_step: null, objection: null, recommendation_confirmed: null, price_asked: true, asked: null };
const quoteArgs = { lines: [{ sku: "SNS-200", qty: 6 }, { sku: "GW-10", qty: 2 }], discount_percent: 0, offer: null, sites: 2, remove_auto_added: null, exception: null, headline: "Monitoring for your two sites", assumed: null };
const save = (sites: string) => ({ updates: [{ key: "sites", value: sites, provenance: "buyer" }], next_step: null, objection: null, recommendation_confirmed: null, price_asked: null, asked: null });
const objection = (step: number) => ({ updates: [], next_step: null, objection: { play: "too_expensive", buyer_words: "That's too expensive for us.", step, attempt: false, status: "open" }, recommendation_confirmed: null, price_asked: null, asked: null });

/** A call on the live version with a ready quote made on it: a test call, or the same made a real buyer's (`buyer`). */
async function quotedCall(buyer: boolean) {
  const conv = await parityConversation(db, acc, admin, { versionId, language: "en", buyer });
  const c = await parityCall(db, conv.sessionId, GEMINI);
  await c.agentSays("Hi, this is Maya from Polar Demo. How do you check your fridges today?");
  await c.buyerSays("Paper. We have two sites, three fridges in each site. How much?");
  await c.tool("update_deal_state", quoteFacts);
  const q = await c.tool("create_quote", quoteArgs);
  const facts = q!.facts as Record<string, unknown>;
  expect(facts, JSON.stringify(q)).toMatchObject({ ok: true, status: "ready" });
  const [row] = await db.select().from(quotes).where(and(eq(quotes.accountId, acc), eq(quotes.leadId, conv.leadId)));
  return { ...conv, c, label: String(facts.quote).split(" ")[0], row };
}

/** A second quote on the lead, made after the call's (so it is the lead's latest). */
async function secondQuote(leadId: string) {
  const r = await createQuote(db, acc, { kind: "human" as const, userId: admin.id, actingAs: false }, leadId, { lines: [{ sku: "GW-10", qty: 1 }], discountBp: 0 });
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r.quote;
}

/** The buyer agrees, the model calls send_order_form with `quote`: the input as stored and the form's quote. */
async function sendForm(k: Awaited<ReturnType<typeof quotedCall>>, quote: string) {
  await k.c.agentSays("Shall I send you the order form?");
  await k.c.buyerSays("Yes please, send me the order form.");
  const r = await k.c.tool("send_order_form", { quote });
  await k.c.end();
  const [stored] = (await db.select({ name: toolCalls.name, input: toolCalls.input }).from(toolCalls)
    .where(and(eq(toolCalls.accountId, acc), eq(toolCalls.conversationId, k.conversationId))).orderBy(asc(toolCalls.sequence))).filter((x) => x.name === "send_order_form");
  const [form] = await db.select({ quoteId: orderForms.quoteId }).from(orderForms).where(and(eq(orderForms.accountId, acc), eq(orderForms.leadId, k.leadId))).orderBy(desc(orderForms.expiresAt));
  return { result: r, input: stored?.input as { quote?: string } | undefined, formQuoteId: form?.quoteId };
}

describe("send_order_form: the quote the model names, resolved within the lead", () => {
  it("a test call with two quotes (T-1, then T-2), the model names T-1: T-1 is used, not the latest", async () => {
    const k = await quotedCall(false);
    // The account's first test quote (the tests below make more in the same test sequence).
    expect(k.label).toBe("T-1");
    const second = await secondQuote(k.leadId);
    expect(quoteNumberLabel(second.number, second.isTest)).toBe("T-2");
    const f = await sendForm(k, "T-1 v1");
    expect(f.result?.facts, JSON.stringify(f.result)).toMatchObject({ ok: true });
    expect(f.input).toEqual({ quote: "T-1 v1" });
    expect(f.formQuoteId).toBe(k.row.id);
  });

  it("a test call: a quote the lead does not have becomes the lead's latest, by its T- label", async () => {
    const k = await quotedCall(false);
    const second = await secondQuote(k.leadId);
    const f = await sendForm(k, "T-999");
    expect(f.input).toEqual({ quote: quoteNumberLabel(second.number, true) });
    expect(f.input?.quote).toMatch(/^T-\d+$/);
  });

  it("a test call: a quote named by its internal id becomes its T- label", async () => {
    const k = await quotedCall(false);
    await secondQuote(k.leadId);
    const f = await sendForm(k, k.row.id);
    expect(f.input).toEqual({ quote: k.label });
    expect(k.label).toMatch(/^T-\d+$/);
    expect(f.formQuoteId).toBe(k.row.id);
  });

  it("a buyer call: as before (Q-<n>; a named quote kept, an id or an unknown number repaired to Q-<number>)", async () => {
    const named = await quotedCall(true);
    expect(named.row.isTest).toBe(false);
    expect(named.label).toBe(`Q-${named.row.number}`);
    expect((await sendForm(named, `Q-${named.row.number} v1`)).input).toEqual({ quote: `Q-${named.row.number} v1` });
    const byId = await quotedCall(true);
    const f = await sendForm(byId, byId.row.id);
    expect(f.input).toEqual({ quote: `Q-${byId.row.number}` });
    expect(f.formQuoteId).toBe(byId.row.id);
    const unknown = await quotedCall(true);
    const later = await secondQuote(unknown.leadId);
    expect(later.isTest).toBe(false);
    expect((await sendForm(unknown, "Q-999999")).input).toEqual({ quote: `Q-${later.number}` });
  });
});

describe("the stage's latest-quote line and the objection card's offer line", () => {
  /** After the quote: a save (the stage), then the price objection's understand and answer moves, then a third save. */
  async function lines(buyer: boolean) {
    const k = await quotedCall(buyer);
    await k.c.agentSays("Would you like the order form?");
    await k.c.buyerSays("Can we start with just one site?");
    const r = await k.c.tool("update_deal_state", save("1"));
    const stage = String((r!.facts as Record<string, unknown>).stage);
    let saved: Record<string, unknown> | undefined;
    for (const step of [1, 2, 3]) {
      await k.c.buyerSays("That's too expensive for us.");
      saved = await k.c.tool("update_deal_state", objection(step));
    }
    await k.c.end();
    const card = (saved!.facts as { card?: { price_offer?: string } }).card;
    return { k, stage, priceOffer: String(card?.price_offer), all: JSON.stringify(saved) };
  }

  it("a test call: both read T-<n>", async () => {
    const { k, stage, priceOffer, all } = await lines(false);
    expect(k.label).toMatch(/^T-\d+$/);
    expect(stage).toContain(`Latest quote ${k.label}: 6 × wireless fridge sensor, 2 × kitchen hub, 2 × installation.`);
    expect(priceOffer).toMatch(new RegExp(`^You may now call check_offer for ${k.label} with the trade the buyer named \\(or next\\)\\.`));
    expect(all).not.toMatch(/Q-\d/);
    expect(await latestQuoteOf(db, acc, k.leadId)).toEqual({ number: k.label, status: "ready" });
  });

  it("a buyer call: both read Q-<number>, as before", async () => {
    const { k, stage, priceOffer, all } = await lines(true);
    const label = `Q-${k.row.number}`;
    expect(k.label).toBe(label);
    expect(stage).toContain(`Latest quote ${label}: 6 × wireless fridge sensor, 2 × kitchen hub, 2 × installation.`);
    expect(priceOffer).toMatch(new RegExp(`^You may now call check_offer for ${label} with the trade the buyer named \\(or next\\)\\.`));
    expect(all).not.toMatch(/T-\d/);
    expect(await latestQuoteOf(db, acc, k.leadId)).toEqual({ number: label, status: "ready" });
  });
});
