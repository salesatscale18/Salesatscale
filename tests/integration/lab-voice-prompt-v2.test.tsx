/**
 * The test lab's "Prompt: Current / Lean prompt (V2)" select on the Voice call tab (lib/voice-guarded/lean.ts): a
 * super admin's call started on the lean prompt is marked (the same `testlab.prompt_v2` marker as a lean chat) and
 * shows the "V2" pill named "Lean prompt"; a call on Current is not marked. Scripted mode, PGlite; no model call.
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

describe("test lab: a lean voice test call", () => {
  it("both tabs offer the Prompt select to a super admin", async () => {
    vi.stubEnv("VOICE_REALTIME", "scripted");
    for (const mode of ["chat", "voice"]) {
      const html = await page({ mode });
      expect(html, mode).toContain("id=\"lab-prompt\"");
      expect(html, mode).toContain(">Current</option>");
      expect(html, mode).toContain(">Lean prompt (V2)</option>");
    }
  });

  it("a call started on the lean prompt is marked and shows the V2 pill named Lean prompt; Current is not", async () => {
    vi.stubEnv("VOICE_REALTIME", "scripted");
    vi.stubEnv("VOICE_WS_URL", "");
    const lean = await startVoiceCallAction({ slug: account.slug, promptV2: true });
    if (!lean.ok) throw new Error(lean.reason);
    expect(await markersOf(lean.conversationId)).toHaveLength(1);
    const html = await page({ c: lean.conversationId });
    expect(html).toContain("data-prompt-v2-pill");
    expect(html).toContain("Lean prompt");
    expect(await endMyVoiceCallAction({ slug: account.slug })).toEqual({ ok: true });
    const current = await startVoiceCallAction({ slug: account.slug });
    if (!current.ok) throw new Error(current.reason);
    expect(await markersOf(current.conversationId)).toHaveLength(0);
    expect(await page({ c: current.conversationId })).not.toContain("data-prompt-v2-pill");
    await endMyVoiceCallAction({ slug: account.slug });
  });
});
