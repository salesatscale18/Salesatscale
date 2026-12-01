/**
 * Setup by talking, Phase A quick wins: approve by risk (idea 4), minimum to
 * go live with a live price list check (idea 3), and the website and industry
 * at sign-up (idea 1, D1). Scripted only: no model call is made.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { renderToStaticMarkup } from "react-dom/server";
import { auditLog, markets, pipelineRuns, playbookSuggestions, priceLists, sellerAccounts, sources, users, type SellerAccount, type User } from "@/db/schema";
import type { Actor } from "@/lib/accounts/audit";
import { parseCreateAccount } from "@/lib/accounts/rules";
import { createAccount } from "@/lib/accounts/service";
import { loadGoLive } from "@/lib/accounts/go-live";
import { ensureHomeMarket } from "@/lib/markets/service";
import { setupProgress } from "@/lib/overview/setup";
import { listSections, readWebsite, updateWebsite } from "@/lib/sources/service";
import { industryOf, parseSignupExtras } from "@/lib/setup/signup";
import type { FetchFn } from "@/lib/sources/ssrf";
import { createTestDb, type TestDb } from "../helpers/db";

const holder = vi.hoisted(() => ({ db: null as unknown, access: null as unknown, me: null as unknown, after: [] as (() => unknown)[] }));
vi.mock("@/lib/auth/account", () => ({
  get appDb() { return holder.db; },
  requireAccount: async () => holder.access,
  requireSuperAdmin: async () => holder.me,
  actorOf: (a: { user: { id: string }; actingAs: boolean }) => ({ userId: a.user.id, actingAs: a.actingAs }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "localhost:3000" }) }));
vi.mock("next/server", () => ({ after: (fn: () => unknown) => { holder.after.push(fn); } }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => { throw Object.assign(new Error("NEXT_REDIRECT"), { url }); },
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
  useRouter: () => ({ refresh: () => {} }),
}));

const draft = await import("@/app/app/[account]/setup/playbook/draft/actions");
const DraftPage = (await import("@/app/app/[account]/setup/playbook/draft/page")).default;
const GoLivePage = (await import("@/app/app/[account]/setup/go-live/page")).default;
const admin = await import("@/app/sadmin/accounts/actions");

const go = async (p: Promise<unknown>) => {
  try { await p; } catch (e) {
    const url = (e as { url?: string }).url;
    if (url) return url;
    throw e;
  }
  throw new Error("no redirect");
};
const html = async (el: Promise<unknown>) => renderToStaticMarkup((await el) as React.ReactElement);
const publicLookup = async () => ["93.184.216.34"];

describe("setup quick wins", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let me: User;
  let actor: Actor;
  let a: SellerAccount;
  let b: SellerAccount;

  const account = async (name: string, email: string) => {
    const p = parseCreateAccount({ tradeName: name, market: "IL", languages: ["en"], timezone: "Asia/Jerusalem", currency: "USD", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: email });
    if (!p.ok) throw new Error("bad input");
    return (await createAccount(db, actor, p.value)).account;
  };

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    holder.db = db;
    [me] = await db.insert(users).values({ clerkId: "u-sq", email: "sq@p.test", firstName: "Sam", role: "super_admin" }).returning();
    holder.me = me;
    actor = { userId: me.id, actingAs: false };
    a = await account("Polar", "polar@x.test");
    b = await account("Other", "other@x.test");
    holder.access = { account: a, user: me, actingAs: false, role: "seller_admin" };
  });
  afterAll(async () => t.close());

  describe("approve by risk", () => {
    const ids: Record<string, string> = {};
    beforeAll(async () => {
      const run = crypto.randomUUID();
      await db.insert(pipelineRuns).values({ id: run, accountId: a.id, kind: "playbook", status: "done" });
      const ins = async (name: string, kind: string, payload: Record<string, unknown>) => {
        ids[name] = crypto.randomUUID();
        await db.insert(playbookSuggestions).values({ id: ids[name], accountId: a.id, runId: run, kind: kind as "tone", payload: { kind, ...payload }, evidence: [] });
      };
      await ins("tone", "tone", { text: "Short and practical.", textHe: "" });
      await ins("question", "discovery_question", { label: "Sites", question: "How many sites do you run?", questionHe: "", askedInCalls: 2 });
      await ins("never", "never", { rule: "Never promise a delivery date.", ruleHe: "" });
      await ins("objection", "objection", { objection: "We have an alarm", answer: "An alarm covers doors, not temperature.", objectionHe: "", answerHe: "", outcome: "" });
      await ins("offer", "objection", { objection: "Too expensive", answer: "Offer 10% off the first year.", objectionHe: "", answerHe: "", outcome: "" });
      await ins("limit", "limit", { rule: "Up to 7% without approval", ruleHe: "", maxDiscountPercent: 7, setting: "discount" });
    });

    it("shows low-risk items together with a preview and money items one by one with before/after", async () => {
      const page = await html(DraftPage({ params: Promise.resolve({ account: a.slug }), searchParams: Promise.resolve({}) }));
      expect(page).toContain("Approve by risk");
      expect(page).toContain("Approve all low-risk (4)");
      expect(page).toContain("See the 4 items");
      expect(page).toContain("Money and legal · 2");
      // The discount cap shows what it changes; the money text is flagged on its own row.
      expect(page).toMatch(/data-money-item="limit".*Discount.*0%.*7%/s);
      expect(page).toContain('data-money-text=""');
      expect(page).toContain(`href="#sg-i-${ids.offer}"`);
      // The objections section's "Accept all" counts only the low-risk one (so no button for 1).
      const obj = page.slice(page.indexOf('id="sg-objection"'), page.indexOf("</section>", page.indexOf('id="sg-objection"')));
      expect(obj).not.toContain("Accept all");
    });

    it("the server accepts only low-risk items, whatever ids are posted, and only this account's", async () => {
      // Another account posting these ids accepts nothing.
      holder.access = { account: b, user: me, actingAs: false, role: "seller_admin" };
      const f0 = new FormData();
      f0.set("slug", b.slug);
      for (const id of Object.values(ids)) f0.append("id", id);
      expect(await go(draft.acceptLowRiskAction(f0))).toContain("done=accepted_low&n=0");
      holder.access = { account: a, user: me, actingAs: false, role: "seller_admin" };

      const f = new FormData();
      f.set("slug", a.slug);
      // The page posted the low-risk list; a tampered form adds the offer and the limit.
      for (const id of [ids.tone, ids.question, ids.never, ids.offer, ids.limit]) f.append("id", id);
      expect(await go(draft.acceptLowRiskAction(f))).toBe(`/app/${a.slug}/setup/playbook/draft?done=accepted_low&n=3#sg-risk`);
      const rows = await db.select({ id: playbookSuggestions.id, status: playbookSuggestions.status }).from(playbookSuggestions).where(eq(playbookSuggestions.accountId, a.id));
      const status = Object.fromEntries(rows.map((r) => [r.id, r.status]));
      expect(status[ids.tone]).toBe("accepted");
      expect(status[ids.question]).toBe("accepted");
      expect(status[ids.never]).toBe("accepted");
      // Not posted: stays open. Money and legal: never in bulk.
      expect(status[ids.objection]).toBe("suggested");
      expect(status[ids.offer]).toBe("suggested");
      expect(status[ids.limit]).toBe("suggested");
      // The discount cap did not change.
      expect((await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, a.id)))[0].maxDiscountBp).toBe(0);
      const [audit] = await db.select().from(auditLog).where(and(eq(auditLog.accountId, a.id), eq(auditLog.action, "playbook.suggestions_accepted")));
      expect(audit.details).toMatchObject({ n: 3, lowRisk: true });
    });

    it("the per-section Accept all skips money items too", async () => {
      const f = new FormData();
      f.set("slug", a.slug);
      f.set("kinds", "objection");
      expect(await go(draft.acceptAllSuggestionsAction(f))).toContain("done=accepted_all&n=1");
      const [offer] = await db.select().from(playbookSuggestions).where(eq(playbookSuggestions.id, ids.offer));
      expect(offer.status).toBe("suggested");
    });
  });

  describe("minimum to go live", () => {
    it("blocks go-live until the home market has a live price list, and shows the essentials", async () => {
      const home = (await ensureHomeMarket(db, a.id))!;
      let r = await loadGoLive(db, a);
      expect(r.checks.find((c) => c.id === "prices")).toMatchObject({ state: "fail", blocking: true, fixPath: "/setup/price-lists" });
      expect((await setupProgress(db, a)).has("prices")).toBe(false);

      const page = await html(GoLivePage({ params: Promise.resolve({ account: a.slug }), searchParams: Promise.resolve({}) }));
      expect(page).toContain("Price list live");
      expect(page).toMatch(/data-essentials-line="">1 of 8 essentials done, about \d+ min left/);
      expect(page).toContain('data-later-fine=""');
      expect(page).toContain("Later is fine");

      // A draft list is not enough; a live one linked to the home market is.
      const lineage = crypto.randomUUID();
      const listId = crypto.randomUUID();
      await db.insert(priceLists).values({ id: listId, accountId: a.id, lineageId: lineage, name: "Israel", currency: "USD", version: 1, status: "draft" });
      await db.update(markets).set({ priceListLineageId: lineage }).where(eq(markets.id, home.id));
      expect((await loadGoLive(db, a)).checks.find((c) => c.id === "prices")!.state).toBe("fail");
      await db.update(priceLists).set({ status: "live" }).where(eq(priceLists.id, listId));
      r = await loadGoLive(db, a);
      expect(r.checks.find((c) => c.id === "prices")!.state).toBe("pass");
      expect((await setupProgress(db, a)).has("prices")).toBe(true);
      // Another account's live list does not count.
      expect((await loadGoLive(db, b)).checks.find((c) => c.id === "prices")!.state).toBe("fail");
    });
  });

  describe("website and industry at sign-up", () => {
    const fetched: string[] = [];
    const fetchImpl: FetchFn = async (url) => {
      fetched.push(new URL(url).pathname);
      const p = new URL(url).pathname;
      if (p === "/") return new Response('<html lang="en"><body><main><h1>Polar</h1><p>Fridge sensors for cafes.</p><a href="/faq">FAQ</a><a href="/spec.pdf">Spec</a></main></body></html>', { headers: { "content-type": "text/html" } });
      if (p === "/faq") return new Response("<p>Two-year warranty.</p>", { headers: { "content-type": "text/html" } });
      return new Response("", { status: 404 });
    };

    it("parses the optional fields: adds https, refuses private addresses, caps the industry", () => {
      expect(parseSignupExtras({})).toEqual({ ok: true, value: { website: null, industry: null } });
      expect(parseSignupExtras({ website: " polar.example ", industry: "  Home   security " })).toEqual({ ok: true, value: { website: "https://polar.example/", industry: "Home security" } });
      expect(parseSignupExtras({ website: "http://localhost:3000" })).toMatchObject({ ok: false, errors: { website: expect.stringMatching(/public internet/) } });
      expect(parseSignupExtras({ website: "http://10.0.0.1/admin" })).toMatchObject({ ok: false, errors: { website: expect.any(String) } });
      expect(parseSignupExtras({ industry: "x".repeat(201) })).toMatchObject({ ok: false, errors: { industry: expect.any(String) } });
    });

    it("refuses a bad website on Create and keeps the values", async () => {
      process.env.APP_URL = "https://app.test";
      const f = new FormData();
      for (const [k, v] of Object.entries({ tradeName: "Bad Site", market: "IL", languages: "en", timezone: "Asia/Jerusalem", currency: "USD", plan: "pilot", monthlySpendCap: "50", ownerName: "Bo", ownerEmail: "bo@x.test", website: "http://127.0.0.1" })) f.set(k, v);
      const r = await admin.createAccountAction({ status: "idle" }, f);
      expect(r).toMatchObject({ status: "error", errors: { website: expect.any(String) }, values: { website: "http://127.0.0.1" } });
      expect(await db.select().from(sellerAccounts).where(eq(sellerAccounts.tradeName, "Bad Site"))).toEqual([]);
    });

    it("creates a one-page website source and the industry note; reading takes only that page; no analysis starts", async () => {
      holder.after = [];
      const f = new FormData();
      for (const [k, v] of Object.entries({ tradeName: "Cafe Sense", market: "IL", languages: "en", timezone: "Asia/Jerusalem", currency: "USD", plan: "pilot", monthlySpendCap: "50", ownerName: "Cy", ownerEmail: "cy@x.test", website: "cafesense.example", industry: "Fridge sensors for cafes" })) f.set(k, v);
      const r = await admin.createAccountAction({ status: "idle" }, f);
      expect(r.status).toBe("created");
      const accountId = (r as { accountId: string }).accountId;
      const rows = await db.select().from(sources).where(eq(sources.accountId, accountId));
      const site = rows.find((s) => s.kind === "website")!;
      expect(site.origin).toMatchObject({ url: "https://cafesense.example/", allowedPaths: [], singlePage: true });
      expect(site.status).toBe("processing");
      expect(rows.find((s) => s.kind === "text")).toMatchObject({ title: "Your industry", status: "ready", origin: { setupField: "industry" } });
      expect(await industryOf(db, accountId)).toBe("Fridge sensors for cafes");
      expect(await industryOf(db, a.id)).toBeNull();
      // One deferred job: reading the page. No analysis run was queued (it waits for "Analyze").
      expect(holder.after).toHaveLength(1);
      expect(await db.select().from(pipelineRuns).where(eq(pipelineRuns.accountId, accountId))).toEqual([]);

      // The read itself, with a fake site that links to another page and a PDF: only "/" is fetched.
      const read = await readWebsite(db, accountId, site.id, { fetchImpl, lookup: publicLookup });
      expect(read).toMatchObject({ status: "ready", stats: { pagesRead: 1 } });
      expect((await listSections(db, accountId, site.id)).map((s) => s.locator)).toEqual(["/"]);
      expect(fetched.filter((p) => p !== "/robots.txt")).toEqual(["/"]);

      // Listing sections on edit turns it into a normal website read.
      await updateWebsite(db, accountId, site.id, { url: "https://cafesense.example", paths: ["/faq"] });
      const [edited] = await db.select().from(sources).where(eq(sources.id, site.id));
      expect(edited.origin).not.toHaveProperty("singlePage");
      // A one-page website edited without sections stays one page.
      await db.update(sources).set({ origin: { ...edited.origin, allowedPaths: [], singlePage: true } as typeof edited.origin }).where(eq(sources.id, site.id));
      await updateWebsite(db, accountId, site.id, { url: "https://cafesense.example", paths: [] });
      expect((await db.select().from(sources).where(eq(sources.id, site.id)))[0].origin).toMatchObject({ singlePage: true });
    });
  });
});
