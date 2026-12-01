/**
 * The buyer answers the quote's closing question at once (owner, 1 Dec 2026: on live test calls an engine note was
 * spoken right after the quote, just as the buyer answered, and the buyer's line was lost three times). A whole test
 * call on the scripted realtime model (no paid call), the guarded engine, the Polar demo seed and PGlite: the agent's
 * quote reply says a wrong monthly amount and asks its closing question; the buyer answers the moment it has played;
 * the engine sends no note in between, the agent answers the buyer's line, and the one correction comes only after
 * that exchange.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { asc, eq } from "drizzle-orm";
import { messages, rateLimits, users, type User } from "@/db/schema";
import { VoiceEngine, type VoiceLimits } from "@/lib/voice/engine";
import { flushAsync, ManualClock } from "@/lib/voice/realtime";
import { expectBuyer, say, ScriptedRealtime, tool } from "@/lib/voice/scripted-realtime";
import { createVoiceSession, startVoiceTestConversation } from "@/lib/voice/service";
import { GUARDED_PROFILE } from "@/lib/voice-guarded/profile";
import { quoteTotals } from "../helpers/quote-say";
import { createTestDb, type TestDb } from "../helpers/db";

// These tests pin today's test-call results (the result contract pilot off, RESULT_CONTRACT_PILOT in lib/voice/settings.ts);
// the pilot is pinned in tests/unit/voice-result-contract.test.ts and tests/integration/voice-result-contract.test.ts.
vi.mock("@/lib/voice/settings", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/voice/settings")>()), RESULT_CONTRACT_PILOT: false }));

const SCRIPTED = { VOICE_REALTIME: "scripted" };
const LIMITS: VoiceLimits = { standbyAfterQuietMs: 600_000, env: {}, deadlineSec: 270 };

const facts = { updates: [{ key: "sites", value: "2", provenance: "buyer" }, { key: "fridges", value: "12", provenance: "buyer" }, { key: "current_monitoring", value: "Paper logs", provenance: "buyer" }], next_step: null, objection: null, recommendation_confirmed: null, price_asked: true, asked: null };
const quoteArgs = { lines: [{ sku: "SNS-200", qty: 12 }, { sku: "GW-10", qty: 2 }], discount_percent: 0, offer: null, sites: 2, remove_auto_added: null, exception: null, headline: "Monitoring for your two sites", assumed: null };

const ASKS_PRICE = "Paper. We have two sites and twelve fridges. How much?";
const ANSWER = "Yes, send it.";
const AGENT_ANSWER = "Great, I'll send it now. Anything else I can help with?";
/** The quote's reply: the one-time total right, the monthly amount wrong, then the closing question. */
const quoteReply = (s: ReturnType<typeof quoteTotals>) => `All in, ${s.today} today and two hundred shekels a month. Shall I send the order form?`;

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: User;
let acc: string;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [admin] = await db.insert(users).values({ clerkId: "c_qa", email: "qa@platform.test", role: "super_admin" }).returning();
  const { createDemoAccount } = await import("@/lib/demo/seed");
  const a = await createDemoAccount(db, admin, { name: "Polar Demo", ownerEmail: "owner-qa@platform.test", now: new Date(Date.UTC(2026, 10, 26, 8, 0, 0)) });
  if (!a.ok) throw new Error("refused");
  acc = a.summary.accountId;
}, 180_000);
afterAll(async () => t.close());
beforeEach(async () => void (await db.delete(rateLimits)));

describe("scripted test call: the buyer answers the quote's closing question at once", () => {
  it("no note between the quote and the agent's answer to the buyer; the correction after that exchange, once", async () => {
    const script = [
      expectBuyer(ASKS_PRICE),
      tool("update_deal_state", facts),
      tool("create_quote", quoteArgs),
      say((ctx) => quoteReply(quoteTotals(ctx.last("create_quote")))),
      expectBuyer(ANSWER),
      say(AGENT_ANSWER),
      expectBuyer("No, that's all."),
    ];
    const c = (await startVoiceTestConversation(db, acc, admin.id, { scenario: null }))!;
    const s = await createVoiceSession(db, { accountId: acc, conversationId: c.conversationId, userId: admin.id, isTest: true }, { env: SCRIPTED, engine: "guarded" });
    if (!s.ok) throw new Error(s.reason);
    const clock = new ManualClock(Date.UTC(2026, 10, 26, 10, 0, 0));
    const model = new ScriptedRealtime({ clock, defaultScript: script });
    const logs: string[] = [];
    const log = { info: (l: string) => logs.push(l), warn: (l: string) => logs.push(l), error: (l: string) => logs.push(l) };
    const engine = new VoiceEngine({ db, model, sessionId: s.sessionId, clock, send: () => undefined, log, limits: LIMITS, recording: { store: null, reason: "test" }, profile: GUARDED_PROFILE });
    const settle = async () => { for (let i = 0; i < 4; i++) { await flushAsync(); await engine.idle(); } };
    const run = (ms: number) => clock.advance(ms, settle);
    /** The browser: the agent's audio has played out. */
    const played = async () => { engine.onClientMessage({ t: "played", tailMs: 40 }); await settle(); };
    const conn = () => model.connections.at(-1)!;
    const notes = () => conn().sent.responses.filter((r) => /^You (did not|said|left)/.test(String(r)));
    const has = (line: string) => logs.some((l) => l.endsWith(line));
    const thread = async () => (await db.select({ actor: messages.actor, body: messages.body }).from(messages)
      .where(eq(messages.conversationId, c.conversationId)).orderBy(asc(messages.createdAt))).filter((m) => m.actor === "agent" || m.actor === "buyer");

    await engine.start();
    await settle();
    await run(15_000);
    await played();
    engine.onClientMessage({ t: "text", text: ASKS_PRICE });
    await settle();
    // The tools, then the quote's reply (paced like speech), then the model waits for the buyer.
    await run(30_000);
    const quote = conn().sent.toolResults.find((r) => r.name === "create_quote")!.result as Record<string, unknown>;
    expect(quote).toMatchObject({ ok: true, status: "ready" });
    const reply = quoteReply(quoteTotals(quote));
    expect((await thread()).at(-1)).toEqual({ actor: "agent", body: reply });
    expect(has("quote framing: mismatch (audio)")).toBe(true);
    expect(has("quote correction: held until after the buyer's turn")).toBe(true);

    // The quote's reply has played: the buyer answers at once. Nothing from the engine before it, or with it.
    await played();
    expect(notes()).toEqual([]);
    engine.onClientMessage({ t: "text", text: ANSWER });
    await settle();
    await run(200);
    expect(notes()).toEqual([]);
    // The agent answers the buyer's line as usual (its reply is spoken in about 2.5 s).
    await run(4_000);
    const rows = await thread();
    expect(rows.slice(-3)).toEqual([{ actor: "agent", body: reply }, { actor: "buyer", body: ANSWER }, { actor: "agent", body: AGENT_ANSWER }]);
    // The outputs so far: the opener, the quote's reply, the answer; no output of the engine's own in between.
    const outs = logs.map((l) => / out (#\d+ kind=[^(]+?) start/.exec(l)?.[1]).filter(Boolean);
    expect(outs).toEqual(["#1 kind=note:opener", "#2 kind=model", "#3 kind=model"]);
    expect(notes()).toEqual([]);
    expect(has("quote correction: sent after the buyer's turn and the reply")).toBe(true);

    // Then the one correction, once the answer has played.
    await played();
    await run(10_000);
    expect(notes()).toHaveLength(1);
    expect(String(notes()[0])).toMatch(/^You said an amount that is not on the quote\. Correct it now in one short sentence: the quote is /);
    expect(has("note sent: quote correction")).toBe(true);
    expect(logs.map((l) => / out (#\d+ kind=[^(]+?) start/.exec(l)?.[1]).filter(Boolean).at(-1)).toBe("#4 kind=note:quote correction");
    engine.onClientMessage({ t: "end" });
    await settle();
  });
});
