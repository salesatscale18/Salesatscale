/**
 * Test quotes (owner decision, Dec 2026): a test lead's quote is numbered in its own sequence and shown to
 * people as T-<n> (lib/quotes/numbers.ts quoteNumberLabel), in a list of its own ("Test quotes" on Quotes and
 * orders), never mixed into Quotes. Since the owner's follow-up decision it is T-<n> inside the chat too (tool results,
 * facts, the buyer's side), and every reference read back keeps its sequence (parseQuoteRef).
 * Scripted data only, never the API.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { eq } from "drizzle-orm";
import { quotes, toolCalls, users, type SellerAccount, type User } from "@/db/schema";
import { parseCreateAccount } from "@/lib/accounts/rules";
import { createAccount } from "@/lib/accounts/service";
import { parseLead } from "@/lib/leads/rules";
import { upsertLead } from "@/lib/leads/service";
import { quoteNumberLabel } from "@/lib/quotes/numbers";
import { quoteRef } from "@/components/sas/id-text";
import { createTestDb, type TestDb } from "../helpers/db";
import { seedCatalog, seedPricing } from "../helpers/pricing";

const holder = vi.hoisted(() => ({ db: null as unknown, access: null as unknown }));
vi.mock("@/lib/auth/account", () => ({
  get appDb() { return holder.db; },
  requireAccount: async () => holder.access,
  actorOf: (a: { user: { id: string }; actingAs: boolean }) => ({ userId: a.user.id, actingAs: a.actingAs }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => { throw Object.assign(new Error("NEXT_REDIRECT"), { url }); },
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
  usePathname: () => "/",
  useRouter: () => ({ refresh: () => {} }),
}));

const { default: OrdersPage } = await import("@/app/app/[account]/orders/page");
const { countTestQuotes, createQuote, listQuotes, listTestQuotes, QUOTE_NUMBER_ATTEMPTS, sentDraftQuoteIds } = await import("@/lib/quotes/service");
const { leadQuoteByRef } = await import("@/lib/agent/tools");
const { startTestConversation } = await import("@/lib/agent/service");
const { offerOrderFormInChat } = await import("@/lib/sms/outbound");
const { leadFacts } = await import("@/lib/agent/conversation-facts");
const { markBankPaidAction } = await import("@/app/app/[account]/orders/actions");
const { OfferCard } = await import("@/components/sas/offer-card");

describe("quote labels", () => {
  it("a real quote reads Q-<number>; a test quote T-<number - 1000>, unique per account like its number", () => {
    expect(quoteNumberLabel(1001, false)).toBe("Q-1001");
    expect(quoteNumberLabel(1001, true)).toBe("T-1");
    expect(quoteNumberLabel(1012, true)).toBe("T-12");
    expect(quoteRef(1001, 2, true)).toBe("T-1 v2");
    expect(quoteRef(1001, 2)).toBe("Q-1001 v2");
    expect(quoteRef("", null)).toBe("Q-");
  });
});

describe("Test quotes list", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let me: User;
  let accA: SellerAccount, accB: SellerAccount, accC: SellerAccount;
  let realQuote = "", testQuote1 = "", testQuote2 = "", otherTest = "";
  let testLead = "", testConv = "", realLead = "";
  const human = () => ({ kind: "human" as const, userId: me.id, actingAs: false });
  const page = async (acc: SellerAccount, sp: Record<string, string>) => {
    holder.access = { account: acc, user: me, actingAs: false, role: "seller_admin" as const };
    return renderToStaticMarkup(await OrdersPage({ params: Promise.resolve({ account: acc.slug }), searchParams: Promise.resolve(sp) }));
  };

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    holder.db = db;
    [me] = await db.insert(users).values({ clerkId: "u", email: "me@tq.test", firstName: "Dana", role: "super_admin" }).returning();
    const mk = async (name: string) => {
      const p = parseCreateAccount({ tradeName: name, market: "IL", languages: ["en"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: `${name}@tq.test` });
      if (!p.ok) throw new Error();
      const acc = (await createAccount(db, { userId: me.id, actingAs: false }, p.value)).account;
      await seedCatalog(db, acc.id, [{ sku: "GW-10", name: "Site gateway" }]);
      await seedPricing(db, acc.id, [{ sku: "GW-10", oneTime: 66_000 }], { userId: me.id });
      return acc;
    };
    [accA, accB, accC] = [await mk("Alpha"), await mk("Beta"), await mk("Gamma")];
    const l = parseLead({ fullName: "Rina Cohen", phone: "0521234567", consent: "yes", consentSource: "form" }, "IL", { language: "en", now: new Date() });
    if (!l.ok) throw new Error();
    const real = await upsertLead(db, accA.id, { userId: me.id, actingAs: false }, l.value, "manual");
    if (!real.ok) throw new Error();
    const quote = async (acc: string, lead: string) => {
      const r = await createQuote(db, acc, human(), lead, { lines: [{ sku: "GW-10", qty: 1 }], discountBp: 0 });
      if (!r.ok) throw new Error(JSON.stringify(r));
      return r.quote;
    };
    const lab = (await startTestConversation(db, accA.id, me.id, { language: "en" }))!;
    testLead = lab.leadId;
    testConv = lab.conversationId;
    realLead = real.lead.id;
    realQuote = (await quote(accA.id, real.lead.id)).id;
    testQuote1 = (await quote(accA.id, testLead)).id;
    testQuote2 = (await quote(accA.id, testLead)).id;
    const labB = (await startTestConversation(db, accB.id, me.id, { language: "en" }))!;
    otherTest = (await quote(accB.id, labB.leadId)).id;
  });
  afterAll(async () => t.close());

  it("lists only the account's test quotes, newest first; Quotes keeps them out", async () => {
    const tests = await listTestQuotes(db, accA.id);
    expect(tests.map((r) => r.quote.id)).toEqual([testQuote2, testQuote1]);
    expect(tests.map((r) => [r.quote.number, r.quote.isTest])).toEqual([[1002, true], [1001, true]]);
    expect(tests.every((r) => r.conversationId === testConv)).toBe(true);
    expect(tests.map((r) => r.quote.id)).not.toContain(otherTest);
    expect(await countTestQuotes(db, accA.id)).toBe(2);
    expect(await countTestQuotes(db, accC.id)).toBe(0);
    const real = await listQuotes(db, accA.id);
    expect(real.map((r) => r.quote.id)).toEqual([realQuote]);
    expect(real[0].quote.number).toBe(1001);
  });

  it("a test chat's sent T-1 marks only the test quote sent, never the real Q-1001", async () => {
    await db.insert(toolCalls).values({
      accountId: accA.id, conversationId: testConv, sequence: 1, name: "create_quote", input: {},
      result: { quote: "T-1 v1", quote_message_id: "m1" }, outcome: "ok",
    });
    const [real] = await listQuotes(db, accA.id);
    expect(real.quote.status).toBe("draft");
    const t1 = (await listTestQuotes(db, accA.id)).find((r) => r.quote.id === testQuote1)!;
    expect(t1.quote.status).toBe("sent");
    // Without lead ids, matching is by label alone: "T-1 v1" is not the real Q-1001.
    expect((await sentDraftQuoteIds(db, accA.id, [{ id: realQuote, number: 1001, status: "draft", currentVersion: 1 }])).has(realQuote)).toBe(false);
    expect((await sentDraftQuoteIds(db, accA.id, [{ id: testQuote1, number: 1001, status: "draft", currentVersion: 1, isTest: true }])).has(testQuote1)).toBe(true);
    await db.delete(toolCalls).where(eq(toolCalls.conversationId, testConv));
  });

  it("Quotes and orders: a Test quotes tab with T-n rows and a link to the test chat; Quotes never shows them", async () => {
    const quotesTab = await page(accA, {});
    expect(quotesTab).toContain('data-tab="test"');
    expect(quotesTab).toMatch(/Test quotes <span class="sas-num">2<\/span>/);
    expect(quotesTab).toContain(`data-quote-row="${realQuote}"`);
    expect(quotesTab).not.toContain(testQuote1);
    expect(quotesTab).not.toContain(testQuote2);

    const testTab = await page(accA, { tab: "test" });
    expect(testTab).toContain(`data-test-quote-row="${testQuote2}"`);
    expect(testTab).toContain(`data-test-quote-row="${testQuote1}"`);
    expect(testTab.indexOf(testQuote2)).toBeLessThan(testTab.indexOf(testQuote1));
    expect(testTab).toContain(">T-1</span>");
    expect(testTab).toContain(">T-2</span>");
    expect(testTab).not.toContain(realQuote);
    expect(testTab).not.toContain(otherTest);
    expect(testTab).toContain(`href="/app/${accA.slug}/conversations?filter=test&amp;c=${testConv}"`);
    expect(testTab).toContain(`href="/app/${accA.slug}/orders?tab=test&amp;quote=${testQuote1}"`);
  });

  it("the quote panel names a test quote T-n with a Test label; a real one stays Q-n", async () => {
    const test = await page(accA, { tab: "test", quote: testQuote1 });
    expect(test).toContain(">T-1 v1</span>");
    expect(test).toContain("data-test-badge");
    const real = await page(accA, { quote: realQuote });
    expect(real).toContain(">Q-1001 v1</span>");
    expect(real).not.toContain("data-test-badge");
  });

  it("an account without test quotes: no tab; the tab's URL says so in one sentence", async () => {
    expect(await page(accC, {})).not.toContain('data-tab="test"');
    expect(await page(accC, { tab: "test" })).toContain("No test quotes yet.");
  });

  it("another account's test quote never opens", async () => {
    expect(await page(accA, { tab: "test", quote: otherTest })).not.toContain("data-test-badge");
  });

  it("a test quote's order form is never offered to a buyer (the send path refuses test leads)", async () => {
    expect(await offerOrderFormInChat(db, { userId: me.id, actingAs: false }, accA.id, testLead, "https://x.test/f/1")).toMatchObject({ posted: false, reason: "test_lead" });
  });

  it("the agent's facts: a test chat's sent T-1 never makes the real lead's draft Q-1001 \"sent\"", async () => {
    await db.insert(toolCalls).values({
      accountId: accA.id, conversationId: testConv, sequence: 1, name: "create_quote", input: {},
      result: { quote: "T-1 v1", quote_message_id: "m1" }, outcome: "ok",
    });
    const real = await leadFacts(db, accA.id, realLead);
    expect(real.quotes.map((q) => [q.number, q.status])).toEqual([["Q-1001", "ready"]]);
    // The agent reads a test quote as T-<n>; the test lead's own sent quote is sent.
    const test = await leadFacts(db, accA.id, testLead);
    expect(test.quotes.map((q) => q.number)).toEqual(["T-2", "T-1"]);
    expect(test.quotes.find((q) => q.number === "T-1")?.status).toBe("sent");
    await db.delete(toolCalls).where(eq(toolCalls.conversationId, testConv));
  });

  it("after an action the quote panel reopens over its own tab (Test quotes for a test quote)", async () => {
    holder.access = { account: accA, user: me, actingAs: false, role: "seller_admin" as const };
    const go = async (quoteId: string) => {
      const f = new FormData();
      f.set("slug", accA.slug); f.set("quoteId", quoteId); f.set("orderId", "not-a-uuid");
      return markBankPaidAction(f).then(() => "", (e: { url?: string }) => e.url ?? String(e));
    };
    expect(await go(testQuote1)).toBe(`/app/${accA.slug}/orders?tab=test&quote=${testQuote1}`);
    expect(await go(realQuote)).toBe(`/app/${accA.slug}/orders?quote=${realQuote}`);
    // Another account's test quote is not looked up as a test quote.
    expect(await go(otherTest)).toBe(`/app/${accA.slug}/orders?quote=${otherTest}`);
  });

  it("the seller-only offer card names an accepted test quote T-n; a real one Q-n", () => {
    const card = {
      key: "k", title: "Offer", place: null, reason: "r", terms: "3%", before: null, after: null, recurringNote: null, tried: [],
      state: "accepted" as const, acceptedQuote: { id: testQuote1, number: 1001 }, chip: "c",
    };
    expect(renderToStaticMarkup(<OfferCard card={card} testQuoteIds={new Set([testQuote1])} />)).toContain("T-1");
    expect(renderToStaticMarkup(<OfferCard card={card} />)).toContain("Q-1001");
    // The card's own isTest (read from create_quote's "T-1 v1") is enough.
    expect(renderToStaticMarkup(<OfferCard card={{ ...card, acceptedQuote: { id: "x", number: 1001, isTest: true } }} />)).toContain("T-1");
  });

  it("a quote reference resolves within the lead and keeps its sequence (T-1 vs Q-1001)", async () => {
    // An older test lead: its T-1 (test 1001) and a quote from before the test sequence, Q-1001 (is_test false).
    const lab = (await startTestConversation(db, accC.id, me.id, { language: "en" }))!;
    const mk = async () => {
      const r = await createQuote(db, accC.id, human(), lab.leadId, { lines: [{ sku: "GW-10", qty: 1 }], discountBp: 0 });
      if (!r.ok) throw new Error(JSON.stringify(r));
      return r.quote;
    };
    const t1 = await mk();
    const old = await mk();
    await db.update(quotes).set({ number: 1001, isTest: false }).where(eq(quotes.id, old.id));
    const ctx = { db, accountId: accC.id, leadId: lab.leadId };
    expect((await leadQuoteByRef(ctx, "T-1"))?.id).toBe(t1.id);
    expect((await leadQuoteByRef(ctx, "T-1 v1"))?.id).toBe(t1.id);
    expect((await leadQuoteByRef(ctx, "Q-1001"))?.id).toBe(old.id);
    expect((await leadQuoteByRef(ctx, "Q-1001 v1"))?.id).toBe(old.id);
    // A bare number it holds twice names neither; an unknown label nothing.
    expect(await leadQuoteByRef(ctx, "1001")).toBeNull();
    expect(await leadQuoteByRef(ctx, "T-9")).toBeNull();
    expect((await leadQuoteByRef(ctx, t1.id))?.id).toBe(t1.id);
    // Another lead's quote never resolves.
    expect(await leadQuoteByRef({ ...ctx, leadId: testLead }, "T-1")).toBeNull();
  });

  it("voice interim: \"Q-<number>\" still finds a test lead's T- quote when the lead has no real Q-<number>", async () => {
    // lib/voice/engine.ts (send_order_form fix-up) rewrites a quote it cannot parse ("T-1 v1") to "Q-<stored number>",
    // and its quote facts say "Q-<number>", until Voice adopts quoteNumberLabel.
    const ctx = { db, accountId: accA.id, leadId: testLead };
    expect((await leadQuoteByRef(ctx, "Q-1001"))?.id).toBe(testQuote1);
    expect((await leadQuoteByRef(ctx, "Q-1002 v1"))?.id).toBe(testQuote2);
    // Never the other way: "T-1" is no real lead's Q-1001.
    expect(await leadQuoteByRef({ ...ctx, leadId: realLead }, "T-1")).toBeNull();
    expect((await leadQuoteByRef({ ...ctx, leadId: realLead }, "Q-1001"))?.id).toBe(realQuote);
  });

  it("an older test lead's next quote is numbered above every number it holds", async () => {
    const lab = (await startTestConversation(db, accB.id, me.id, { language: "en" }))!;
    const mk = async () => {
      const r = await createQuote(db, accB.id, human(), lab.leadId, { lines: [{ sku: "GW-10", qty: 1 }], discountBp: 0 });
      if (!r.ok) throw new Error(JSON.stringify(r));
      return r.quote;
    };
    // Before the test sequence a test lead took real numbers: Q-1005 (is_test false).
    const first = await mk();
    await db.update(quotes).set({ number: 1005, isTest: false }).where(eq(quotes.id, first.id));
    // The test sequence's top in this account is 1001 (otherTest); this lead holds 1005: next is 1006 (T-6), not 1002.
    const next = await mk();
    expect([next.number, next.isTest]).toEqual([1006, true]);
    // Six tries to take a number under concurrent creates (was three).
    expect(QUOTE_NUMBER_ATTEMPTS).toBe(6);
  });
});
