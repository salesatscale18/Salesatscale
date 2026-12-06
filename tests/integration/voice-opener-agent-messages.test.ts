/**
 * The spoken opener counts as an agent message (the MVP session's ask, Dec 2026): on a fresh call, once the opener is
 * said, the stage derivation sees agentMessages ≥ 1 (lib/agent/core/stage.ts deriveStage, as the engine and the tools
 * call it); a call that continues a chat starts from that chat's count. Polar demo seed, the guarded engine, PGlite and
 * a fake realtime model (tests/helpers/voice-parity.ts): no paid call.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agentVersions, messages, users, type User } from "@/db/schema";
import { createTestDb, type TestDb } from "../helpers/db";
import { bareLog, liveVersion, parityCall, parityConversation } from "../helpers/voice-parity";

/** Every agentMessages the stage derivation is given (the engine's and the tools' calls of deriveStage). */
const seen = vi.hoisted(() => ({ agentMessages: [] as number[] }));
vi.mock("@/lib/agent/core/stage", async (orig) => {
  const m = await orig<typeof import("@/lib/agent/core/stage")>();
  return {
    ...m,
    deriveStage: (i: Parameters<typeof m.deriveStage>[0]) => {
      seen.agentMessages.push(i.agentMessages);
      return m.deriveStage(i);
    },
  };
});

const GEMINI = "google/gemini-3.8-live";
let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: User;
let acc: string;
let versionId: string;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [admin] = await db.insert(users).values({ clerkId: "c_om", email: "om@platform.test", role: "super_admin" }).returning();
  const { createDemoAccount } = await import("@/lib/demo/seed");
  const a = await createDemoAccount(db, admin, { name: "Polar Demo", ownerEmail: "owner-om@platform.test", now: new Date(Date.UTC(2026, 10, 26, 8, 0, 0)) });
  if (!a.ok) throw new Error("refused");
  acc = a.summary.accountId;
  versionId = (await liveVersion(db, acc)).id;
  await db.update(agentVersions).set({ voiceSettings: { model: GEMINI } as never }).where(eq(agentVersions.id, versionId));
}, 180_000);
afterAll(async () => t.close());
beforeEach(() => void (seen.agentMessages.length = 0));

const save = { updates: [{ key: "current_monitoring", value: "Paper logs", provenance: "buyer" }], next_step: null, objection: null, recommendation_confirmed: null, price_asked: null, asked: null };
const inherited = (logs: string[]) => logs.map(bareLog).find((l) => l.startsWith("inherited:"));

describe("the spoken opener counts in agentMessages", () => {
  it("a fresh call: 0 before the opener; after it, the stage derivation sees agentMessages ≥ 1", async () => {
    const conv = await parityConversation(db, acc, admin, { versionId, language: "en", buyer: false });
    const c = await parityCall(db, conv.sessionId, GEMINI, "scripted");
    expect(inherited(c.logs)).toMatch(/^inherited: agentMessages=0 continuing=no /);
    await c.agentSays("Hi, this is Maya from Polar Demo. How do you check your fridges today?");
    await c.buyerSays("Paper logs, mostly.");
    seen.agentMessages.length = 0;
    await c.tool("update_deal_state", save);
    expect(seen.agentMessages.length).toBeGreaterThan(0);
    expect(Math.min(...seen.agentMessages)).toBe(1);
    // A second agent line counts too.
    await c.agentSays("Got it. How many fridges do you have?");
    await c.buyerSays("Nine.");
    seen.agentMessages.length = 0;
    await c.tool("update_deal_state", { ...save, updates: [{ key: "fridges", value: "9", provenance: "buyer" }] });
    expect(Math.min(...seen.agentMessages)).toBe(2);
    await c.end();
  });

  it("a call that continues a chat: starts from that chat's count (3 agent messages), then its pick-up line counts", async () => {
    const conv = await parityConversation(db, acc, admin, { versionId, language: "en", buyer: false });
    const t0 = Date.UTC(2026, 10, 26, 9, 0, 0);
    for (let i = 0; i < 3; i++) {
      await db.insert(messages).values([
        { accountId: acc, conversationId: conv.conversationId, actor: "agent", body: `Chat line ${i + 1}?`, language: "en", agentVersionId: versionId, createdAt: new Date(t0 + i * 60_000) },
        { accountId: acc, conversationId: conv.conversationId, actor: "buyer", body: `Answer ${i + 1}.`, language: "en", createdAt: new Date(t0 + i * 60_000 + 30_000) },
      ]);
    }
    const c = await parityCall(db, conv.sessionId, GEMINI, "scripted");
    expect(inherited(c.logs)).toMatch(/^inherited: agentMessages=3 continuing=yes /);
    seen.agentMessages.length = 0;
    await c.buyerSays("Paper logs, mostly.");
    await c.tool("update_deal_state", save);
    expect(Math.min(...seen.agentMessages)).toBe(3);
    await c.agentSays("Thanks. How many fridges do you have?");
    seen.agentMessages.length = 0;
    await c.buyerSays("Nine.");
    await c.tool("update_deal_state", { ...save, updates: [{ key: "fridges", value: "9", provenance: "buyer" }] });
    expect(Math.min(...seen.agentMessages)).toBe(4);
    await c.end();
  });
});
