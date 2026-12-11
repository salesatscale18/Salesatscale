/**
 * Assistant v2 (owner feedback, 1 Dec): publish cards per area (confirm → live, entryProblems blocks, roles, one by
 * one, the draft read again at Confirm, "Publish now?" after a confirmed draft change), the read tool for the
 * account's own data (scoped to the account, no phone numbers or emails), the "Missing in settings" list and the
 * code-built setup greeting, the page in the turn context, and the Overview without the big setup cards.
 * Scripted model only: no paid call.
 *
 * With ASSISTANT_V2_RENDER_DIR set, rendered pages are written there as HTML (screenshots for UX).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "node:fs";
import path from "node:path";
import type { ReactElement } from "react";
import { and, eq } from "drizzle-orm";
import {
  accountMembers, agentVersions, assistantMessages, auditLog, catalogItems, catalogVersions, conversations, leads, priceListEntries, priceLists, sellerAccounts, users,
  type SellerAccount, type User,
} from "@/db/schema";
import { createTestDb, type TestDb } from "../helpers/db";

const holder = vi.hoisted(() => ({ db: null as unknown, access: null as unknown, pathname: "/", search: "" }));
vi.mock("@anthropic-ai/sdk", () => ({ default: vi.fn() }));
vi.mock("@/lib/auth/account", () => ({
  get appDb() { return holder.db; },
  requireAccount: async () => holder.access,
  actorOf: (a: { user: { id: string }; actingAs: boolean }) => ({ userId: a.user.id, actingAs: a.actingAs }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "app.example.com" }),
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => { throw Object.assign(new Error("NEXT_REDIRECT"), { url }); },
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
  usePathname: () => holder.pathname,
  useRouter: () => ({ refresh: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams(holder.search),
}));

const { parseCreateAccount } = await import("@/lib/accounts/rules");
const { createAccount, getAccountById } = await import("@/lib/accounts/service");
const { createDemoAccount } = await import("@/lib/demo/seed");
const { ScriptedLlm } = await import("@/lib/agent/llm");
const { listVersions, saveDraftPlaybook } = await import("@/lib/agent/service");
const { setEntry } = await import("@/lib/pricing/price-lists");
const { confirmChange, confirmChanges, proposeChange, proposePublishAfter } = await import("@/lib/assistant/changes");
const { conversationView, openConversation, pageOf, runAssistantTurn, setupGreeting } = await import("@/lib/assistant/service");
const { ASSISTANT_TOOL_NAMES, appGuide, runAssistantTool } = await import("@/lib/assistant/tools");
const { readAccountData, ACCOUNT_READS } = await import("@/lib/assistant/account-data");
const { missingSettings } = await import("@/lib/assistant/missing");
const { ASSISTANT_PROMPT } = await import("@/lib/assistant/wording");
const { AssistantPanelView } = await import("@/components/sas/assistant/panel");
const { AssistantLauncher } = await import("@/components/sas/assistant/launcher");
const { seedCatalog, seedPricing } = await import("../helpers/pricing");
const { default: OverviewPage } = await import("@/app/app/[account]/page");
const { default: LeadsPage } = await import("@/app/app/[account]/leads/page");

type Page = (p: { params: Promise<Record<string, string>>; searchParams: Promise<Record<string, string>> }) => Promise<ReactElement>;
const page = async (P: unknown, params: Record<string, string>, sp: Record<string, string> = {}) =>
  renderToStaticMarkup(await (P as Page)({ params: Promise.resolve(params), searchParams: Promise.resolve(sp) }));

const OUT = process.env.ASSISTANT_V2_RENDER_DIR;
function save(name: string, html: string) {
  if (!OUT) return;
  fs.mkdirSync(OUT, { recursive: true });
  const css = ["components/sas/sas.css", "components/sas/assistant/assistant.css", "app/app/[account]/setup/go-live/go-live.css"]
    .map((p) => fs.readFileSync(path.join(process.cwd(), p), "utf8")).join("\n");
  fs.writeFileSync(path.join(OUT, `${name}.html`), `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}${css}</style></head><body><div class="sas-app sas-app--seller"><div class="sas-shell" style="display:block">${html}</div></div></body></html>`);
}

describe("assistant v2", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let admin: User, owner: User, outsider: User;
  let acc: string, other: string, lineageId: string;
  const owns = () => ({ role: "seller_admin" as const, actingAs: false, user: { id: owner.id } });
  const acting = () => ({ role: "platform_admin" as const, actingAs: true, user: { id: admin.id } });
  const accountRow = async (id: string) => (await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, id)))[0];

  async function talk(accountId: string, ...words: string[]) {
    const conv = await openConversation(db, accountId, owner.id, "all", { fresh: true });
    for (const w of words) await db.insert(assistantMessages).values({ accountId, conversationId: conv.id, role: "user", content: w });
    return conv.id;
  }
  const mk = async (name: string) => {
    const p = parseCreateAccount({ tradeName: name, market: "IL", languages: ["en"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: `${name.replace(/\s/g, "")}@x.test` });
    if (!p.ok) throw new Error();
    return (await createAccount(db, { userId: admin.id, actingAs: false }, p.value)).account.id;
  };

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    holder.db = db;
    [admin, owner, outsider] = await db.insert(users).values([
      { clerkId: "a", email: "admin@sas.test", role: "super_admin" },
      { clerkId: "o", email: "owner@polar.test", firstName: "Danny" },
      { clerkId: "x", email: "x@other.test" },
    ]).returning();
    acc = await mk("Polar Monitoring");
    other = await mk("Other Co");
    await db.insert(accountMembers).values([{ accountId: acc, userId: owner.id, isOwner: true }, { accountId: other, userId: outsider.id, isOwner: true }]);
    await seedCatalog(db, acc, [{ sku: "SENS-1", name: "Door sensor" }, { sku: "HUB", name: "Hub" }]);
    ({ lineageId } = await seedPricing(db, acc, [{ sku: "SENS-1", oneTime: 120000 }, { sku: "HUB", recurring: 9900 }]));
  });
  afterAll(async () => t.close());

  describe("publish cards", () => {
    it("prices: shows live against draft, needs no evidence, is money (one by one), staff cannot confirm; Confirm publishes with its audit", async () => {
      const conv = await talk(acc, "The door sensor is now 1,300 shekels", "goal: book a demo");
      const draft = await proposeChange(db, acc, conv, { area: "prices", change: { action: "set_entry", lineageId, sku: "SENS-1", oneTime: { charged: true, price: "1300" } }, evidence: { from: "owner", quote: "door sensor is now 1,300 shekels" } });
      if (!draft.ok) throw new Error(draft.error);
      expect((await confirmChange(db, owns(), acc, draft.change.id)).ok).toBe(true);

      const pub = await proposeChange(db, acc, conv, { area: "prices", summary: "Publish the price list", change: { action: "publish", lineageId } });
      if (!pub.ok) throw new Error(pub.error);
      expect(pub.change).toMatchObject({
        risk: "money", evidence: null,
        before: { "Live version": "v1", "SENS-1 · one-time": "₪1,200.00" },
        after: { "Live version": "v2 (Price list)", "SENS-1 · one-time": "₪1,300.00" },
      });
      // Unchanged prices are not listed.
      expect(Object.keys(pub.change.after)).not.toContain("HUB · recurring");
      const view = await conversationView(db, { ...owns(), account: { id: acc, slug: "polar" } }, conv);
      expect(view?.changes.find((c) => c.id === pub.change.id)).toMatchObject({ publish: { kind: "prices", rollback: "history", pageHref: `/app/polar/setup/price-lists/${lineageId}` }, publishHref: null });

      expect(await confirmChange(db, acting(), acc, pub.change.id)).toMatchObject({ ok: false, reason: "not_allowed" });
      const plain = await proposeChange(db, acc, conv, { area: "playbook", change: { kind: "set", values: { goal: "Book a demo." } } });
      if (!plain.ok) throw new Error(plain.error);
      expect(await confirmChanges(db, owns(), acc, [pub.change.id, plain.change.id])).toMatchObject({ ok: false, reason: "one_by_one" });

      expect(await confirmChange(db, owns(), acc, pub.change.id)).toMatchObject({ ok: true, change: { status: "confirmed" } });
      const versions = await db.select().from(priceLists).where(eq(priceLists.lineageId, lineageId));
      const live = versions.find((v) => v.status === "live")!;
      expect(live.version).toBe(2);
      // The version that was live is kept.
      expect(versions.find((v) => v.version === 1)?.status).toBe("archived");
      const [entry] = await db.select().from(priceListEntries).where(and(eq(priceListEntries.priceListId, live.id), eq(priceListEntries.sku, "SENS-1")));
      expect(entry.oneTimeMinor).toBe(130000);
      const audits = (await db.select().from(auditLog).where(eq(auditLog.accountId, acc))).map((a) => a.action);
      expect(audits).toEqual(expect.arrayContaining(["price_list.published", "assistant.change_confirmed"]));
      // Nothing left to publish.
      expect(await proposeChange(db, acc, conv, { area: "prices", change: { action: "publish", lineageId } })).toMatchObject({ ok: false, error: expect.stringContaining("no draft") });
    });

    it("prices: entryProblems block the card; a draft that changed after the card was made is not published", async () => {
      const actor = { userId: owner.id, actingAs: false };
      const w = await setEntry(db, actor, acc, lineageId, {
        sku: "HUB", oneTimeCharged: false, oneTimeMinor: null, oneTimeTiers: [], recurringCharged: true, recurringMinor: null, recurringPeriod: "month", recurringTiers: [], customPricingFromQty: null,
      });
      expect(w.ok).toBe(true);
      const conv = await talk(acc, "publish the prices", "SENS-1 is 1,400", "SENS-1 is 1,500");
      const blocked = await proposeChange(db, acc, conv, { area: "prices", change: { action: "publish", lineageId } });
      expect(blocked).toMatchObject({ ok: false });
      expect(!blocked.ok && blocked.error).toContain("HUB: the recurring price is missing.");

      const fix = await proposeChange(db, acc, conv, { area: "prices", change: { action: "set_entry", lineageId, sku: "HUB", recurring: { charged: true, price: "1,400" } }, evidence: { from: "owner", quote: "SENS-1 is 1,400" } });
      if (!fix.ok) throw new Error(fix.error);
      expect((await confirmChange(db, owns(), acc, fix.change.id)).ok).toBe(true);
      const pub = await proposeChange(db, acc, conv, { area: "prices", change: { action: "publish", lineageId } });
      if (!pub.ok) throw new Error(pub.error);
      // The same price changes again in the draft (the live side the card shows stays the same).
      const again = await proposeChange(db, acc, conv, { area: "prices", change: { action: "set_entry", lineageId, sku: "HUB", recurring: { charged: true, price: "1,500" } }, evidence: { from: "owner", quote: "SENS-1 is 1,500" } });
      if (!again.ok) throw new Error(again.error);
      expect((await confirmChange(db, owns(), acc, again.change.id)).ok).toBe(true);
      expect(await confirmChange(db, owns(), acc, pub.change.id)).toMatchObject({ ok: false, reason: "stale", change: { status: "superseded" } });
      expect((await db.select().from(priceLists).where(and(eq(priceLists.lineageId, lineageId), eq(priceLists.status, "live"))))[0].version).toBe(2);
    });

    it("'Publish now?' after a confirmed draft change: a publish card made by code; members only; not for a change that is live at once", async () => {
      const conv = await talk(acc, "goal: book a demo");
      const draftCard = (await db.select().from(priceLists).where(and(eq(priceLists.lineageId, lineageId), eq(priceLists.status, "draft"))))[0];
      expect(draftCard).toBeTruthy();
      const company = await proposeChange(db, acc, conv, { area: "company", change: { fields: { address: "1 Harbour St" } } });
      if (!company.ok) throw new Error(company.error);
      expect((await confirmChange(db, owns(), acc, company.change.id)).ok).toBe(true);
      expect(await proposePublishAfter(db, owns(), acc, company.change.id)).toMatchObject({ ok: false });

      const text = await proposeChange(db, acc, conv, { area: "catalog", change: { sku: "HUB", texts: { plainName: "home hub" } } });
      if (!text.ok) throw new Error(text.error);
      expect(await proposePublishAfter(db, owns(), acc, text.change.id)).toMatchObject({ ok: false }); // not confirmed yet
      expect((await confirmChange(db, owns(), acc, text.change.id)).ok).toBe(true);
      expect(await proposePublishAfter(db, acting(), acc, text.change.id)).toMatchObject({ ok: false });
      expect(await proposePublishAfter(db, { role: "seller_admin", actingAs: false }, other, text.change.id)).toMatchObject({ ok: false });
      const view0 = await conversationView(db, { ...owns(), account: { id: acc, slug: "polar" } }, conv);
      expect(view0?.changes.find((c) => c.id === text.change.id)?.canPublishNext).toBe(true);
      const next = await proposePublishAfter(db, owns(), acc, text.change.id);
      if (!next.ok) throw new Error(next.error);
      expect(next.change).toMatchObject({ conversationId: conv, area: "catalog", summary: "Publish the catalog", risk: "plain" });
      expect(next.change.before).toEqual({ "Live version": "v1", "Item HUB": "Hub" });
      expect(next.change.after).toEqual({ "Live version": "v2", "Item HUB": "Hub (texts or details changed)" });
      expect((await confirmChange(db, owns(), acc, next.change.id)).ok).toBe(true);
      const rows = await db.select({ status: catalogVersions.status, plainName: catalogItems.plainName }).from(catalogItems)
        .innerJoin(catalogVersions, eq(catalogVersions.id, catalogItems.catalogVersionId)).where(and(eq(catalogItems.accountId, acc), eq(catalogItems.sku, "HUB")));
      expect(rows.find((x) => x.status === "published")?.plainName).toBe("home hub");
      expect(rows.find((x) => x.status === "archived")?.plainName).toBeNull();
      expect(await proposeChange(db, acc, conv, { area: "catalog", change: { action: "publish" } })).toMatchObject({ ok: false, error: expect.stringContaining("no draft") });
    });

    it("agent: the first publish puts the whole playbook live; a later one lists the changes, a limit is money, the quote limit moves", async () => {
      const conv = await talk(acc, "Max discount is now 10%");
      expect(await proposeChange(db, acc, conv, { area: "playbook", change: { kind: "publish" } })).toMatchObject({ ok: false }); // the agent has no draft yet: proposing makes none
      const tone = await proposeChange(db, acc, conv, { area: "playbook", change: { kind: "set", values: { tone: "Warm and brief." } } });
      if (!tone.ok) throw new Error(tone.error);
      expect((await confirmChange(db, owns(), acc, tone.change.id)).ok).toBe(true);
      const first = await proposeChange(db, acc, conv, { area: "playbook", summary: "Publish the agent", change: { kind: "publish" } });
      if (!first.ok) throw new Error(first.error);
      expect(first.change).toMatchObject({ risk: "money", before: { "Live version": null }, after: { "Live version": "v1", Playbook: "the whole playbook (first live version)" } });
      expect((await confirmChange(db, owns(), acc, first.change.id)).ok).toBe(true);
      // Save and make live leaves a new draft (a copy) ready (saved versions, 4 Dec).
      expect((await listVersions(db, acc)).map((v) => v.status)).toEqual(["draft", "live"]);

      const cap = await proposeChange(db, acc, conv, { area: "playbook", change: { kind: "set", values: { maxDiscount: "10" } }, evidence: { from: "owner", quote: "Max discount is now 10%" } });
      if (!cap.ok) throw new Error(cap.error);
      expect((await confirmChange(db, owns(), acc, cap.change.id)).ok).toBe(true);
      const next = await proposePublishAfter(db, owns(), acc, cap.change.id);
      if (!next.ok) throw new Error(next.error);
      expect(next.change.risk).toBe("money");
      // The Compare view's rows: the discount limit is the General discount offer.
      expect(next.change.before).toEqual({ "Live version": "v1", "Offers · General discount": "Off · 0% off at most" });
      expect(next.change.after).toEqual({ "Live version": "v2", "Offers · General discount": "On · 10% off at most" });
      const view = await conversationView(db, { ...owns(), account: { id: acc, slug: "polar" } }, conv);
      expect(view?.changes.find((c) => c.id === next.change.id)).toMatchObject({ publish: { kind: "agent", rollback: "agent", pageHref: "/app/polar/setup/test-lab" } });
      expect((await confirmChange(db, owns(), acc, next.change.id)).ok).toBe(true);
      expect((await accountRow(acc)).maxDiscountBp).toBe(1000);
      const versions = await listVersions(db, acc);
      expect(versions.map((v) => [v.version, v.status])).toEqual([[3, "draft"], [2, "live"], [1, "retired"]]);
      const audits = (await db.select().from(auditLog).where(eq(auditLog.accountId, acc))).map((a) => a.action);
      expect(audits).toEqual(expect.arrayContaining(["agent.version_saved", "agent.made_live"]));
    });

    it("the model can propose a publish card through propose_change; the prompt says so", async () => {
      expect(ASSISTANT_PROMPT).toMatch(/Publishing is a card too/);
      // The publish above left a new draft (saved versions, 4 Dec); this case is about an agent with none.
      await db.delete(agentVersions).where(and(eq(agentVersions.accountId, acc), eq(agentVersions.status, "draft")));
      const conv = await talk(acc, "tone: calm");
      await runAssistantTool(db, { accountId: acc, conversationId: conv }, "propose_change", { area: "playbook", change: { kind: "set", values: { tone: "Calm." } } });
      const [open] = await db.select().from(agentVersions).where(and(eq(agentVersions.accountId, acc), eq(agentVersions.status, "draft")));
      expect(open).toBeUndefined(); // nothing saved by proposing
      const r = await runAssistantTool(db, { accountId: acc, conversationId: conv }, "propose_change", { area: "playbook", change: { kind: "publish" } });
      expect(r).toMatchObject({ isError: true, content: expect.stringContaining("no draft version") });
    });
  });

  describe("missing in settings and the setup greeting", () => {
    it("lists the go-live essentials first, then empty company fields and playbook gaps", async () => {
      const third = await mk("Fresh Co");
      const account = await accountRow(third);
      const ids = (await missingSettings(db, account, 20)).map((m) => m.id);
      expect(ids.slice(0, 6)).toEqual(["company", "catalog", "prices", "agent", "knowledge", "legal"]);
      expect(ids).toContain("company_address");
      expect(ids.indexOf("company_address")).toBeGreaterThan(ids.indexOf("legal"));
      // Playbook gaps: an objection with no answer, an offer that is on with no terms.
      const pb = (await import("@/lib/agent/playbook")).defaultPlaybook("Fresh Co", 0);
      await saveDraftPlaybook(db, third, { ...pb, goal: "", objections: [{ objection: "Too expensive", answer: "" }], offers: [{ type: "general", on: true }] } as never);
      const items = await missingSettings(db, await accountRow(third), 20);
      expect(items.map((m) => m.id)).toEqual(expect.arrayContaining(["playbook_goal", "objection_answers", "offer_terms"]));
      expect(items.find((m) => m.id === "objection_answers")?.text).toContain('"Too expensive"');
      expect(items.find((m) => m.id === "company")?.text).toContain("legal name, company ID, support contact");

      const greeting = await setupGreeting(db, third);
      expect(greeting).toBe("Before you can go live, this is missing: your company's legal name, company ID or support contact. Want to fill it in now? Tell me, and I'll prepare it for you to confirm.");
      const conv = await openConversation(db, third, owner.id, "all");
      const view = await conversationView(db, { ...owns(), account: { id: third, slug: "fresh" } }, conv.id, { greeting: true });
      expect(view?.greeting).toBe(greeting);
      expect((await conversationView(db, { ...owns(), account: { id: third, slug: "fresh" } }, conv.id))?.greeting).toBeNull();
      // Live: no greeting.
      await db.update(sellerAccounts).set({ status: "live" }).where(eq(sellerAccounts.id, third));
      expect(await setupGreeting(db, third)).toBeNull();
    });

    it("each turn's context has the missing list, the status and the owner's page (only a page of this account)", async () => {
      const conv = await talk(other);
      const llm = new ScriptedLlm([() => ({ content: [{ type: "text", text: "What is your legal name?" }] })]);
      const slug = (await accountRow(other)).slug;
      await runAssistantTurn(db, { accountId: other, conversationId: conv, text: "hi", llm, page: `/app/${slug}/leads?x=1` });
      const system = JSON.stringify(llm.requests[0].system);
      expect(system).toContain("Missing in settings (most important first)");
      expect(system).toContain("Company details for the order form");
      expect(system).toContain("setting up, not live yet");
      expect(system).toContain(`The owner is on: /app/${slug}/leads`);
      expect(pageOf(`/app/${slug}/leads`, slug)).toBe(`/app/${slug}/leads`);
      expect(pageOf("/app/someone-else/leads", slug)).toBeNull();
      expect(pageOf(`https://evil.test/app/${slug}`, slug)).toBeNull();
      expect(ASSISTANT_PROMPT).toMatch(/Don't ask about it in the middle of another task/);
    });
  });

  describe("read tool: the account's own data", () => {
    let demo: SellerAccount;
    const PHONE = "+972501234567";
    beforeAll(async () => {
      const a = await createDemoAccount(db, admin, { ownerEmail: "demo-owner@platform.test", now: new Date() });
      if (!a.ok) throw new Error("demo seed refused");
      demo = (await getAccountById(db, a.summary.accountId))!;
      // Another account's lead and conversation: never in the demo account's reads.
      const [lead] = await db.insert(leads).values({ accountId: other, fullName: "Zed Outsider", company: "Outsider Ltd", phone: PHONE, email: "zed@outsider.test", language: "en", origin: "manual" }).returning();
      const version = await (await import("@/lib/agent/service")).ensureDraftVersion(db, other);
      await db.insert(conversations).values({ accountId: other, leadId: lead.id, channel: "whatsapp", language: "en", agentVersionId: version.id });
    }, 180_000);

    it("returns counts and recent items with links, scoped to the account; no phone numbers or emails", async () => {
      expect(ASSISTANT_TOOL_NAMES).toEqual(["read_settings", "read_source", "list_suggestions", "propose_change", "explain", "read_account", "app_guide"]);
      const demoLeads = await db.select().from(leads).where(eq(leads.accountId, demo.id));
      expect(demoLeads.length).toBeGreaterThan(0);
      const conv = await talk(demo.id);
      for (const what of ACCOUNT_READS) {
        const r = await runAssistantTool(db, { accountId: demo.id, conversationId: conv }, "read_account", { what });
        expect(r.isError).toBeFalsy();
        expect(r.content).not.toContain("Zed Outsider");
        expect(r.content).not.toContain("Outsider Ltd");
        for (const l of demoLeads) {
          expect(r.content).not.toContain(l.phone);
          if (l.email) expect(r.content).not.toContain(l.email);
        }
        expect(r.content).not.toMatch(/"(phone|email)"/);
      }
      const summary = await readAccountData(db, demo, "summary") as { leads: { all: number; link: string } };
      expect(summary.leads.all).toBeGreaterThan(0);
      expect(summary.leads.link).toBe(`/app/${demo.slug}/leads`);
      const list = await readAccountData(db, demo, "leads") as { recent: { link: string }[] };
      expect(list.recent.length).toBeGreaterThan(0);
      expect(list.recent.every((x) => x.link.startsWith(`/app/${demo.slug}/leads/`))).toBe(true);
      const quotes = await readAccountData(db, demo, "quotes") as { recent: { quote: string; link: string }[] };
      expect(quotes.recent.length).toBeGreaterThan(0);
      expect(quotes.recent[0].quote).toMatch(/^Q-\d+$/);

      // The other account sees only its own lead, without its phone or email.
      const otherConv = await talk(other);
      const mine = await runAssistantTool(db, { accountId: other, conversationId: otherConv }, "read_account", { what: "leads" });
      expect(mine.content).toContain("Zed Outsider");
      expect(mine.content).not.toContain(PHONE);
      expect(mine.content).not.toContain("zed@outsider.test");
      for (const l of demoLeads) expect(mine.content).not.toContain(`"${l.fullName}"`);
      const convs = await runAssistantTool(db, { accountId: other, conversationId: otherConv }, "read_account", { what: "conversations" });
      expect(JSON.parse(convs.content)).toMatchObject({ total: 1, recent: [{ lead: "Outsider Ltd", channel: "whatsapp" }] });
      expect(await runAssistantTool(db, { accountId: other, conversationId: otherConv }, "read_account", { what: "secrets" })).toMatchObject({ isError: true });
    });

    it("app_guide gives the pages with links; read tools change nothing", async () => {
      const guide = appGuide("polar") as { pages: { page: string; link: string }[] };
      expect(guide.pages.find((p) => p.page === "orders")?.link).toBe("/app/polar/orders");
      expect(appGuide("polar", "nope")).toBeNull();
      const before = await db.select().from(leads).where(eq(leads.accountId, demo.id));
      const conv = await talk(demo.id);
      await runAssistantTool(db, { accountId: demo.id, conversationId: conv }, "app_guide", { page: "leads" });
      await runAssistantTool(db, { accountId: demo.id, conversationId: conv }, "read_account", { what: "summary" });
      expect(await db.select().from(leads).where(eq(leads.accountId, demo.id))).toEqual(before);
    });

    it("Overview: no big setup cards; all essentials done: one quiet line, no fold", async () => {
      holder.access = { account: { ...demo, status: "setting_up" }, user: admin, actingAs: false, role: "seller_admin" };
      const html = await page(OverviewPage, { account: demo.slug });
      expect(html).not.toContain("data-setup-start");
      expect(html).not.toContain("Set up by talking");
      expect(html).not.toContain("Fill in the forms myself");
      // Owner, 6 Dec 2026 ("too much text"): the "Prefer to talk it through?" line lives in the essentials fold
      // (tests/unit/overview-essentials.test.tsx). This demo has every essential done: the all-done line alone, no
      // fold and no assistant line; the assistant's launcher (below) is on every page.
      expect(html).toContain('data-essentials-line="">All 8 essentials done.');
      expect(html).not.toContain("sas-ess-fold");
      expect(html).not.toContain("data-setup-assistant");
      // One count on the card (owner, 6 Dec 2026: "Essentials only"): no steps count, and no bar once all are done.
      expect(html).not.toContain("steps done");
      expect(html).not.toContain("sas-progress");
      expect(html).toContain('id="setup-h"');
      holder.pathname = `/app/${demo.slug}`;
      holder.search = "";
      const launcher = renderToStaticMarkup(<AssistantLauncher slug={demo.slug} />);
      save("overview", html + launcher);

      // A page with the launcher (Leads: scope "all") and the panel open on it, with a publish card.
      holder.pathname = `/app/${demo.slug}/leads`;
      const leadsHtml = await page(LeadsPage, { account: demo.slug });
      const leadsLauncher = renderToStaticMarkup(<AssistantLauncher slug={demo.slug} />);
      expect(leadsLauncher).toContain('data-launcher="all"');
      save("leads-launcher", leadsHtml + leadsLauncher);

      const conv = await talk(demo.id, "Raise the hub to 1,350 and publish it");
      const lists = await db.select().from(priceLists).where(and(eq(priceLists.accountId, demo.id), eq(priceLists.status, "live")));
      const entries = await db.select().from(priceListEntries).where(eq(priceListEntries.priceListId, lists[0].id));
      const sku = entries.find((e) => e.oneTimeCharged)!.sku;
      const draft = await proposeChange(db, demo.id, conv, { area: "prices", summary: `${sku} → ₪1,350`, change: { action: "set_entry", lineageId: lists[0].lineageId, sku, oneTime: { charged: true, price: "1,350" } }, evidence: { from: "owner", quote: "Raise the hub to 1,350" } });
      if (!draft.ok) throw new Error(draft.error);
      expect((await confirmChange(db, { role: "seller_admin", actingAs: false, user: { id: admin.id } }, demo.id, draft.change.id)).ok).toBe(true);
      const pub = await proposePublishAfter(db, { role: "seller_admin", actingAs: false }, demo.id, draft.change.id);
      if (!pub.ok) throw new Error(pub.error);
      await db.insert(assistantMessages).values({ accountId: demo.id, conversationId: conv, role: "assistant", content: `Done: ${sku} is ₪1,350 in the draft. I made a publish card: confirm it to make the new price live.` });
      const view = await conversationView(db, { role: "seller_admin", actingAs: false, account: { id: demo.id, slug: demo.slug } }, conv, { greeting: true });
      const panel = renderToStaticMarkup(
        <AssistantPanelView
          scope="all" view={view} greeting={view?.greeting} pending={null} busy={false} error={null} draft="" setDraft={() => {}} onSend={() => {}} onStop={() => {}}
          onClose={() => {}} onNew={() => {}} onConfirm={() => {}} onConfirmAll={() => {}} onDiscard={() => {}} onEdit={() => {}} onPublishNext={() => {}}
        />,
      );
      expect(panel).toContain("Confirm and publish");
      save("panel", leadsHtml + panel);

      // In setup: the panel opens with the code-built greeting naming the next missing item (no model call).
      const setupConv = await openConversation(db, other, outsider.id, "company", { fresh: true });
      const setupView = await conversationView(db, { role: "seller_admin", actingAs: false, account: { id: other, slug: "other" } }, setupConv.id, { greeting: true });
      expect(setupView?.greeting).toMatch(/^Before you can go live, this is missing: /);
      const setupPanel = renderToStaticMarkup(
        <AssistantPanelView
          scope="company" view={setupView} greeting={setupView?.greeting} pending={null} busy={false} error={null} draft="" setDraft={() => {}} onSend={() => {}} onStop={() => {}}
          onClose={() => {}} onNew={() => {}} onConfirm={() => {}} onConfirmAll={() => {}} onDiscard={() => {}} onEdit={() => {}} onPublishNext={() => {}}
        />,
      );
      save("panel-setup", html + setupPanel);
    });
  });
});

