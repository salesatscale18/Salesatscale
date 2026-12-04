/**
 * The test lab's Voice call tab after the owner's decision of 1 Dec 2026 (VOICE_LEAN_FOR_TEST_CALLS,
 * lib/voice/settings.ts): every voice test call runs the lean prompt, so the Voice call tab has no "Prompt: Current /
 * Lean prompt (V2)" select, a call writes no `testlab.prompt_v2` marker and its header shows no "V2" pill. Since
 * 4 Dec 2026 the Chat tab has no Prompt select either (every chat runs V2; tests/integration/lab-prompt-v2.test.tsx).
 * Scripted mode, PGlite; no model call.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { and, eq } from "drizzle-orm";
import { conversations, leadEvents, sellerAccounts, users, type SellerAccount, type User } from "@/db/schema";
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
const { endMyVoiceCallAction, startVoiceCallAction } = await import("@/app/app/[account]/setup/test-lab/voice-actions");
const { default: TestLabPage } = await import("@/app/app/[account]/setup/test-lab/page");

let tdb: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: User;
let account: SellerAccount;

const page = async (sp: Record<string, string> = {}) => renderToStaticMarkup(await (TestLabPage as unknown as (p: unknown) => Promise<ReactElement>)({
  params: Promise.resolve({ account: account.slug }), searchParams: Promise.resolve(sp),
}));
const markersOf = async (conversationId: string) => {
  const [conv] = await db.select().from(conversations).where(eq(conversations.id, conversationId));
  return db.select().from(leadEvents).where(and(eq(leadEvents.leadId, conv.leadId), eq(leadEvents.type, PROMPT_V2_EVENT)));
};

beforeAll(async () => {
  tdb = await createTestDb();
  db = tdb.db;
  holder.db = db;
  [admin] = await db.insert(users).values({ clerkId: "lv-a", email: "lv-a@x.test", firstName: "Ad", role: "super_admin" }).returning();
  const p = parseCreateAccount({ tradeName: "Polar", market: "IL", languages: ["en"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: "lv-own@x.test" });
  if (!p.ok) throw new Error("account");
  const id = (await createAccount(db, { userId: admin.id, actingAs: false }, p.value)).account.id;
  await ensureDraftVersion(db, id);
  [account] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, id));
  holder.access = { account, user: admin, actingAs: true, role: "platform_admin" };
});
afterAll(async () => tdb.close());
afterEach(() => vi.unstubAllEnvs());

describe("test lab: voice test calls are all lean", () => {
  it("neither the Voice call tab nor the Chat tab has a Prompt select for a super admin", async () => {
    vi.stubEnv("VOICE_REALTIME", "scripted");
    const voice = await page({ mode: "voice" });
    expect(voice).toContain("data-new-call");
    expect(voice).not.toContain("id=\"lab-prompt\"");
    expect(voice).not.toContain("data-prompt-v2");
    expect(voice).not.toContain(">Lean prompt (V2)</option>");
    const chat = await page({ mode: "chat" });
    expect(chat).toContain("data-new-chat");
    expect(chat).not.toContain("id=\"lab-prompt\"");
    expect(chat).not.toContain("name=\"promptV2\"");
    expect(chat).not.toContain(">Lean prompt (V2)</option>");
  });

  it("a call writes no marker and shows no V2 pill, even when an old client still posts promptV2", async () => {
    vi.stubEnv("VOICE_REALTIME", "scripted");
    vi.stubEnv("VOICE_WS_URL", "");
    const plain = await startVoiceCallAction({ slug: account.slug });
    if (!plain.ok) throw new Error(plain.reason);
    expect(await markersOf(plain.conversationId)).toHaveLength(0);
    expect(await page({ c: plain.conversationId })).not.toContain("data-prompt-v2-pill");
    expect(await endMyVoiceCallAction({ slug: account.slug })).toEqual({ ok: true });
    // A stale page's request (the field is gone from the action's input): ignored.
    const stale = await startVoiceCallAction({ slug: account.slug, promptV2: true } as Parameters<typeof startVoiceCallAction>[0]);
    if (!stale.ok) throw new Error(stale.reason);
    expect(await markersOf(stale.conversationId)).toHaveLength(0);
    expect(await page({ c: stale.conversationId })).not.toContain("data-prompt-v2-pill");
    await endMyVoiceCallAction({ slug: account.slug });
  });
});
