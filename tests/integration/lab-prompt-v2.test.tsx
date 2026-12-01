/**
 * The test lab's V2 toggle (lib/agent/v2/switch.ts): a super admin can start a free test chat on the lean prompt
 * ("Lean prompt (V2)"); the chat shows a "V2" tag. A seller sees no toggle, and a forged form field does nothing.
 * On PGlite; no model call.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { and, eq } from "drizzle-orm";
import { leadEvents, sellerAccounts, users, type SellerAccount, type User } from "@/db/schema";
import { createTestDb, type TestDb } from "../helpers/db";

const holder = vi.hoisted(() => ({ db: null as unknown, access: null as unknown }));
vi.mock("@anthropic-ai/sdk", () => ({ default: vi.fn(() => { throw new Error("no model call in this test"); }) }));
vi.mock("@/lib/auth/account", () => ({
  get appDb() { return holder.db; },
  requireAccount: async () => holder.access,
  actorOf: (a: { user: { id: string }; actingAs: boolean }) => ({ userId: a.user.id, actingAs: a.actingAs }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "app.example.com" }), cookies: async () => ({ get: () => undefined }) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => { throw Object.assign(new Error("NEXT_REDIRECT"), { url }); },
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
  usePathname: () => "/",
  useRouter: () => ({ refresh: () => {}, push: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}));

const { parseCreateAccount } = await import("@/lib/accounts/rules");
const { createAccount } = await import("@/lib/accounts/service");
const { ensureDraftVersion } = await import("@/lib/agent/service");
const { PROMPT_V2_EVENT } = await import("@/lib/agent/v2/switch");
const { startChatAction } = await import("@/app/app/[account]/setup/test-lab/actions");
const { default: TestLabPage } = await import("@/app/app/[account]/setup/test-lab/page");

let tdb: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: User;
let owner: User;
let account: SellerAccount;

const form = (v: Record<string, string>) => {
  const f = new FormData();
  for (const [k, x] of Object.entries(v)) f.set(k, x);
  return f;
};
const go = async (p: Promise<unknown>) => {
  try { await p; } catch (e) { const url = (e as { url?: string }).url; if (url) return url; throw e; }
  throw new Error("no redirect");
};
const page = async (c?: string) => renderToStaticMarkup(await (TestLabPage as unknown as (p: unknown) => Promise<ReactElement>)({
  params: Promise.resolve({ account: account.slug }), searchParams: Promise.resolve(c ? { c } : {}),
}));
const markers = (leadId: string) => db.select().from(leadEvents).where(and(eq(leadEvents.leadId, leadId), eq(leadEvents.type, PROMPT_V2_EVENT)));
const as = (user: User, role: "seller_admin") => { holder.access = { account, user, actingAs: user.role === "super_admin", role }; };

beforeAll(async () => {
  tdb = await createTestDb();
  db = tdb.db;
  holder.db = db;
  [admin] = await db.insert(users).values({ clerkId: "pv-a", email: "pv-a@x.test", firstName: "Ad", role: "super_admin" }).returning();
  [owner] = await db.insert(users).values({ clerkId: "pv-o", email: "pv-o@x.test", firstName: "Ow", role: "user" }).returning();
  const p = parseCreateAccount({ tradeName: "Polar", market: "IL", languages: ["en"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: "pv-own@x.test" });
  if (!p.ok) throw new Error("account");
  const id = (await createAccount(db, { userId: owner.id, actingAs: false }, p.value)).account.id;
  await ensureDraftVersion(db, id);
  [account] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, id));
});
afterAll(async () => tdb.close());

describe("test lab: a V2 chat for super admins", () => {
  it("a super admin sees the toggle; a chat started with it is marked and tagged V2", async () => {
    as(admin, "seller_admin");
    expect(await page()).toContain("Lean prompt (V2)");
    const url = await go(startChatAction(form({ slug: account.slug, language: "en", promptV2: "1" })));
    const id = /c=([0-9a-f-]{36})/.exec(url)![1];
    const { conversations } = await import("@/db/schema");
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, id));
    expect(await markers(conv.leadId)).toHaveLength(1);
    expect(await page(id)).toContain("data-prompt-v2-pill");
  });

  it("the trace shows what the model read on a V2 turn (context and each result's V2 view), to platform staff only", async () => {
    as(admin, "seller_admin");
    const url = await go(startChatAction(form({ slug: account.slug, language: "en", promptV2: "1" })));
    const id = /c=([0-9a-f-]{36})/.exec(url)![1];
    const { ScriptedLlm } = await import("@/lib/agent/llm");
    const { runBuyerTurn } = await import("@/lib/agent/turn");
    const { use, say, deal } = await import("../helpers/agent-lean");
    const llm = new ScriptedLlm([
      () => ({ content: [use("lv-1", "update_deal_state", deal(true, { updates: [{ key: "sites", value: "2", provenance: "buyer" }] }))] }),
      () => ({ content: [say("Thanks. How do you check the fridges today?")] }),
    ]);
    expect((await runBuyerTurn(db, llm, { accountId: account.id, conversationId: id, text: "We have 2 sites.", trigger: "test lab" })).status).toBe("replied");
    const html = await page(id);
    expect(html).toContain("What the model read: turn context (V2)");
    expect(html).toContain("What the model read (V2)");
    expect(html).toContain("## Already done");
    // The stored result shows as before, next to it.
    expect(html).toContain("Show raw");
    as(owner, "seller_admin");
    const sellerHtml = await page(id);
    expect(sellerHtml).toContain("Show raw");
    expect(sellerHtml).not.toContain("What the model read");
  });

  it("without the toggle: no marker, no tag", async () => {
    as(admin, "seller_admin");
    const url = await go(startChatAction(form({ slug: account.slug, language: "en" })));
    const id = /c=([0-9a-f-]{36})/.exec(url)![1];
    const { conversations } = await import("@/db/schema");
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, id));
    expect(await markers(conv.leadId)).toHaveLength(0);
    expect(await page(id)).not.toContain("data-prompt-v2-pill");
  });

  it("a seller sees no toggle, and a forged field does not mark the chat", async () => {
    as(owner, "seller_admin");
    expect(await page()).not.toContain("Lean prompt (V2)");
    const url = await go(startChatAction(form({ slug: account.slug, language: "en", promptV2: "1" })));
    const id = /c=([0-9a-f-]{36})/.exec(url)![1];
    const { conversations } = await import("@/db/schema");
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, id));
    expect(await markers(conv.leadId)).toHaveLength(0);
    expect(await page(id)).not.toContain("data-prompt-v2-pill");
  });
});
