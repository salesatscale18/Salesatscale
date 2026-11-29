/**
 * Test lab chat start (owner, 29 Nov 2026: "start with the opening same as voice"): a new free test chat posts the
 * agent's opener for the version being tested (draft or live) and the chosen language, built by the same code as a
 * buyer's web chat (lib/chat/start.ts ensureWrittenOpener → lib/simulator/service.ts openerBody), with no model
 * call. Scenario chats stay buyer-first. The buyer gates (live agent, account status, consent) do not hold it back.
 * On PGlite; the model is never called.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { and, eq } from "drizzle-orm";
import { agentVersions, conversations, messages, sellerAccounts, users, type Playbook, type SellerAccount, type User } from "@/db/schema";
import { createTestDb, type TestDb } from "../helpers/db";

const holder = vi.hoisted(() => ({ db: null as unknown, access: null as unknown }));
vi.mock("@anthropic-ai/sdk", () => ({ default: vi.fn(() => { throw new Error("no model call in this test"); }) }));
vi.mock("@/lib/auth/account", () => ({
  get appDb() { return holder.db; },
  requireAccount: async () => holder.access,
  actorOf: (a: { user: { id: string }; actingAs: boolean }) => ({ userId: a.user.id, actingAs: a.actingAs }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "app.example.com" }) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => { throw Object.assign(new Error("NEXT_REDIRECT"), { url }); },
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
  usePathname: () => "/",
  useRouter: () => ({ refresh: () => {}, push: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}));

const { parseCreateAccount } = await import("@/lib/accounts/rules");
const { createAccount } = await import("@/lib/accounts/service");
const { ensureDraftVersion, publishDraftVersion, saveDraftPlaybook } = await import("@/lib/agent/service");
const { ensureWrittenOpener, startTestLabChat, writtenOpenerText } = await import("@/lib/chat/start");
const { openerText } = await import("@/lib/agent/core/opener");
const { buyerNames } = await import("@/lib/agent/core/names");
const { startChatAction } = await import("@/app/app/[account]/setup/test-lab/actions");
const { default: TestLabPage } = await import("@/app/app/[account]/setup/test-lab/page");

let tdb: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let owner: User;
let account: SellerAccount;
let liveId: string;
let draftId: string;
const TOPIC = "cold-room sensors";

const form = (v: Record<string, string>) => {
  const f = new FormData();
  for (const [k, x] of Object.entries(v)) f.set(k, x);
  return f;
};
const go = async (p: Promise<unknown>) => {
  try { await p; } catch (e) { const url = (e as { url?: string }).url; if (url) return url; throw e; }
  throw new Error("no redirect");
};
const thread = (conversationId: string) =>
  db.select().from(messages).where(and(eq(messages.accountId, account.id), eq(messages.conversationId, conversationId)));
/** The fixed opener a test buyer ("Test buyer") gets from this version's playbook, in this language. */
const expected = async (versionId: string, lang: "en" | "he") => {
  const [v] = await db.select().from(agentVersions).where(eq(agentVersions.id, versionId));
  const [acc] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, account.id));
  const names = buyerNames(v.playbook, acc, lang);
  return openerText({ name: "Test", agent: names.agent, company: names.seller, gender: names.gender, language: lang, opener: v.playbook.opener });
};

beforeAll(async () => {
  tdb = await createTestDb();
  db = tdb.db;
  holder.db = db;
  [owner] = await db.insert(users).values({ clerkId: "lo", email: "lo@x.test", firstName: "Lo", role: "user" }).returning();
  const p = parseCreateAccount({ tradeName: "Polar", market: "IL", languages: ["en", "he"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: "lo-o@x.test" });
  if (!p.ok) throw new Error("account");
  const id = (await createAccount(db, { userId: owner.id, actingAs: false }, p.value)).account.id;
  // Live: no opener topic. Draft: a topic, so the two openers differ.
  await ensureDraftVersion(db, id);
  await publishDraftVersion(db, { userId: owner.id, actingAs: false }, id);
  liveId = (await db.select().from(agentVersions).where(and(eq(agentVersions.accountId, id), eq(agentVersions.status, "live"))))[0].id;
  const draft = await ensureDraftVersion(db, id);
  draftId = draft.id;
  const opener: Playbook["opener"] = { topics: [{ en: TOPIC }], defaultTopic: 0 };
  await saveDraftPlaybook(db, id, { ...draft.playbook, opener });
  [account] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, id));
  holder.access = { account, user: owner, actingAs: false, role: "seller_admin" };
});
afterAll(async () => tdb.close());

describe("a new free test chat starts with the opener of the tested version", () => {
  it("draft: exactly one agent message, the draft's opener with its topic", async () => {
    const r = await startTestLabChat(db, account.id, owner.id, { language: "en", versionId: draftId });
    expect(r?.openerPosted).toBe(true);
    const rows = await thread(r!.conversationId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor: "agent", agentVersionId: draftId, language: "en", deliveryStatus: "delivered" });
    expect(rows[0].body).toBe(await expected(draftId, "en"));
    expect(rows[0].body).toContain(TOPIC);
    expect(rows[0].usage).toBeNull();
  });

  it("live: the live version's opener, without the draft's topic", async () => {
    const r = await startTestLabChat(db, account.id, owner.id, { language: "en", versionId: liveId });
    const rows = await thread(r!.conversationId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor: "agent", agentVersionId: liveId });
    expect(rows[0].body).toBe(await expected(liveId, "en"));
    expect(rows[0].body).not.toContain(TOPIC);
  });

  it("the chosen language: a Hebrew chat gets the Hebrew opener", async () => {
    const r = await startTestLabChat(db, account.id, owner.id, { language: "he", versionId: liveId });
    const rows = await thread(r!.conversationId);
    expect(rows).toHaveLength(1);
    expect(rows[0].language).toBe("he");
    expect(rows[0].body).toBe(await expected(liveId, "he"));
    expect(rows[0].body).toMatch(/[֐-׿]/);
  });

  it("through the action: the default version is the draft; one opener, posted once", async () => {
    const url = await go(startChatAction(form({ slug: account.slug, language: "en" })));
    const id = /c=([0-9a-f-]{36})/.exec(url)![1];
    const rows = await thread(id);
    expect(rows).toHaveLength(1);
    expect(rows[0].agentVersionId).toBe(draftId);
    expect(rows[0].body).toBe(await expected(draftId, "en"));
    // Idempotent: a second call posts nothing.
    expect(await ensureWrittenOpener(db, account.id, id, { versionId: draftId })).toEqual({ posted: false });
    expect(await thread(id)).toHaveLength(1);
    // The page shows the opener and no "write the first message" hint.
    const html = renderToStaticMarkup(await (TestLabPage as unknown as (p: unknown) => Promise<ReactElement>)({ params: Promise.resolve({ account: account.slug }), searchParams: Promise.resolve({ c: id }) }));
    expect(html).toContain(TOPIC);
    expect(html).not.toContain("Write the first message");
    expect(html).toContain("data-lab-scroll-end");
  });

  it("buyer gates do not hold it back: a paused account still gets the test opener", async () => {
    await db.update(sellerAccounts).set({ status: "paused" }).where(eq(sellerAccounts.id, account.id));
    try {
      const r = await startTestLabChat(db, account.id, owner.id, { language: "en", versionId: draftId });
      expect(await thread(r!.conversationId)).toHaveLength(1);
    } finally {
      await db.update(sellerAccounts).set({ status: account.status }).where(eq(sellerAccounts.id, account.id));
    }
  });

  it("scenario chats stay buyer-first: no message, and the hint says the buyer writes first", async () => {
    const url = await go(startChatAction(form({ slug: account.slug, scenario: "asks_for_person", language: "en", versionId: liveId })));
    const id = /c=([0-9a-f-]{36})/.exec(url)![1];
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, id));
    expect(conv.scenario).toBe("asks_for_person");
    expect(await thread(id)).toHaveLength(0);
    const html = renderToStaticMarkup(await (TestLabPage as unknown as (p: unknown) => Promise<ReactElement>)({ params: Promise.resolve({ account: account.slug }), searchParams: Promise.resolve({ c: id }) }));
    expect(html).toContain("In this scenario the buyer writes first.");
  });

  it("existing callers are unchanged: without a version a test chat gets no written opener; another version is refused", async () => {
    const r = await startTestLabChat(db, account.id, owner.id, { language: "en", versionId: liveId, scenario: "asks_for_person" });
    expect(await writtenOpenerText(db, account.id, r!.conversationId)).toBeNull();
    expect(await ensureWrittenOpener(db, account.id, r!.conversationId)).toEqual({ posted: false });
    expect(await writtenOpenerText(db, account.id, r!.conversationId, undefined, { versionId: draftId })).toBeNull();
    expect(await writtenOpenerText(db, account.id, r!.conversationId, undefined, { versionId: liveId })).toBe(await expected(liveId, "en"));
    expect(await thread(r!.conversationId)).toHaveLength(0);
  });

  it("account isolation: another account's chat gets nothing", async () => {
    const r = await startTestLabChat(db, account.id, owner.id, { language: "en", versionId: liveId, scenario: "asks_for_person" });
    const p = parseCreateAccount({ tradeName: "Other", market: "IL", languages: ["en"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: "lo-b@x.test" });
    if (!p.ok) throw new Error("account");
    const other = (await createAccount(db, { userId: owner.id, actingAs: false }, p.value)).account.id;
    expect(await ensureWrittenOpener(db, other, r!.conversationId, { versionId: liveId })).toEqual({ posted: false });
    expect(await thread(r!.conversationId)).toHaveLength(0);
  });
});
