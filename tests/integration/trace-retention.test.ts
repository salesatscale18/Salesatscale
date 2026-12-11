/**
 * The daily trace clean-up (WP4) on PGlite, ScriptedLlm only (no model is ever called): the cron route's guard (the
 * same as /api/cron/follow-ups), bounded batches, idempotence, only `heavy` set to null (the record stays), and an
 * answer that holds counts only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, isNotNull } from "drizzle-orm";
import { turnRecords, users } from "@/db/schema";
import { ScriptedLlm } from "@/lib/agent/llm";
import { runBuyerTurn } from "@/lib/agent/turn";
import { startTestLabChat } from "@/lib/chat/start";
import { sweepTraceHeavy } from "@/lib/trace/retention";
import { createTestDb, type TestDb } from "../helpers/db";
import { say, seedLeanAccount } from "../helpers/agent-lean";

const holder = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/lib/auth/account", () => ({
  get appDb() { return holder.db; },
  requireAccount: async () => { throw new Error("not used"); },
}));
const route = await import("@/app/api/cron/trace-retention/route");

const DAY = 86_400_000;
const SECRET = "test-cron-secret-0123456789";
let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let accountId: string;
let ids: string[] = [];

/** Makes every record of the account `age` days old with the given keep period, and gives each its `heavy` back. */
async function age(days: number, keep: number | null) {
  await db.update(turnRecords).set({ createdAt: new Date(Date.now() - days * DAY), heavyKeepDays: keep, heavy: { context: "Secret buyer text" } as never })
    .where(eq(turnRecords.accountId, accountId));
}
const held = async () => (await db.select({ id: turnRecords.messageId }).from(turnRecords).where(isNotNull(turnRecords.heavy))).length;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  holder.db = db;
  const [{ id: admin }] = await db.insert(users).values({ clerkId: "rt-admin", email: "rt-admin@x.test", firstName: "R", role: "super_admin" }).returning();
  accountId = await seedLeanAccount(db, admin, "Retention");
  // Three chats, two replies each (the opener and one model reply): six records.
  for (let i = 0; i < 3; i++) {
    const c = (await startTestLabChat(db, accountId, admin, { language: "en" }))!;
    await runBuyerTurn(db, new ScriptedLlm([() => ({ content: [say("Hello! What kind of business is it for?")] })]), { accountId, conversationId: c.conversationId, text: "Hello", trigger: "test lab" });
  }
  ids = (await db.select({ id: turnRecords.messageId }).from(turnRecords).where(eq(turnRecords.accountId, accountId))).map((r) => r.id);
}, 120_000);

afterAll(async () => {
  await t?.close?.();
});

describe("sweepTraceHeavy", () => {
  it("works in bounded batches and stops at the run's bound; the next run finishes", async () => {
    expect(ids.length).toBeGreaterThanOrEqual(4);
    await age(40, 30);
    expect(await held()).toBe(ids.length);
    const first = await sweepTraceHeavy(db, new Date(), { batch: 2, maxBatches: 1 });
    expect(first).toEqual({ expired: 2, batches: 1, more: true });
    expect(await held()).toBe(ids.length - 2);
    const rest = await sweepTraceHeavy(db, new Date(), { batch: 2, maxBatches: 50 });
    expect(rest.expired).toBe(ids.length - 2);
    expect(rest.more).toBe(false);
    expect(await held()).toBe(0);
    // Idempotent: nothing left to do.
    expect(await sweepTraceHeavy(db, new Date(), { batch: 2 })).toEqual({ expired: 0, batches: 1, more: false });
    // Only heavy: the records and their stamped period stay.
    const rows = await db.select({ record: turnRecords.record, keep: turnRecords.heavyKeepDays }).from(turnRecords).where(eq(turnRecords.accountId, accountId));
    expect(rows).toHaveLength(ids.length);
    expect(rows.every((r) => r.record && r.keep === 30)).toBe(true);
  });

  it("leaves rows inside their period, and rows kept until deleted", async () => {
    await age(20, 30);
    expect((await sweepTraceHeavy(db)).expired).toBe(0);
    await age(4000, 0);
    expect((await sweepTraceHeavy(db)).expired).toBe(0);
    // No stamped period: the default (90 days).
    await age(89, null);
    expect((await sweepTraceHeavy(db)).expired).toBe(0);
    await age(91, null);
    expect((await sweepTraceHeavy(db)).expired).toBe(ids.length);
  });
});

describe("the cron route", () => {
  const call = (auth?: string) => route.GET(new Request("http://x/api/cron/trace-retention", { headers: auth ? { authorization: auth } : {} }));
  beforeEach(() => vi.unstubAllEnvs());

  it("answers 401 without the secret, with a wrong one, or when none is set, and changes nothing", async () => {
    await age(40, 30);
    vi.stubEnv("CRON_SECRET", SECRET);
    expect((await call()).status).toBe(401);
    expect((await call("Bearer wrong")).status).toBe(401);
    expect((await call(SECRET)).status).toBe(401);
    vi.stubEnv("CRON_SECRET", "");
    expect((await call(`Bearer ${SECRET}`)).status).toBe(401);
    expect(await held()).toBe(ids.length);
  });

  it("expires what is due and answers (and logs) counts only", async () => {
    vi.stubEnv("CRON_SECRET", SECRET);
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const res = await call(`Bearer ${SECRET}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true, expired: ids.length, batches: 1, more: false });
    expect(await held()).toBe(0);
    const logged = JSON.stringify(log.mock.calls);
    log.mockRestore();
    expect(logged).toContain("[trace-retention]");
    for (const text of [JSON.stringify(body), logged]) {
      expect(text).not.toContain("Secret");
      expect(text).not.toContain(accountId);
      for (const id of ids) expect(text).not.toContain(id);
    }
    // A second run the same day: nothing to do.
    expect(await (await call(`Bearer ${SECRET}`)).json()).toEqual({ ok: true, expired: 0, batches: 1, more: false });
  });
});
