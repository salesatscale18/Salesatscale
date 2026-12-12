/**
 * Agent trace WP1 (lib/trace), the paths trace-record.test.ts does not take, on PGlite with ScriptedLlm only (no model
 * is ever called): a call turn as the voice pipeline runs it, the AI-budget stop, the old chat prompt (chat-v1, through
 * the switch), a record builder that throws, a database without turn_records, a card number inside a tool view, and the
 * store's one-round-trip write (no prior read; a bounded in-process memory of texts already stored).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq, sql } from "drizzle-orm";
import { messages, rateLimits, toolCalls, traceTexts, turnRecords, users, voiceSessions } from "@/db/schema";
import { addFact } from "@/lib/agent/service";
import { ScriptedLlm } from "@/lib/agent/llm";
import { runBuyerTurn } from "@/lib/agent/turn";
import { AiBudgetError } from "@/lib/ai/usage";
import { startTestLabChat } from "@/lib/chat/start";
import { createVoiceSession, startVoiceTestConversation } from "@/lib/voice/service";
import { makeCallTurn } from "@/lib/voice-pipeline/turn";
import { turnHeavyOf, turnRecordsOf, writeTurnRecord } from "@/lib/trace/store";
import { buildTurnRecord } from "@/lib/trace/build";
import { createTestDb, type TestDb } from "../helpers/db";
import { deal, say, seedLeanAccount, use } from "../helpers/agent-lean";

// Test switches: the chat prompt (V2 unless a test turns it off) and a record builder that throws.
const flags = vi.hoisted(() => ({ v2: true, throwBuild: false }));
vi.mock("@/lib/agent/v2/switch", async (orig) => {
  const real = await orig<typeof import("@/lib/agent/v2/switch")>();
  return { ...real, chatRunsPromptV2: (callTurn: boolean) => !callTurn && flags.v2 };
});
vi.mock("@/lib/trace/build", async (orig) => {
  const real = await orig<typeof import("@/lib/trace/build")>();
  return {
    ...real,
    buildTurnRecord: (...a: Parameters<typeof real.buildTurnRecord>) => {
      if (flags.throwBuild) throw new Error("builder broke");
      return real.buildTurnRecord(...a);
    },
  };
});

const CARD = "4111 1111 1111 1111";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: string;
let accountId: string;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [{ id: admin }] = await db.insert(users).values({ clerkId: "trp", email: "trp@x.test", firstName: "T", role: "super_admin" }).returning();
  accountId = await seedLeanAccount(db, admin, "Tracepaths");
});
afterAll(async () => t.close());
beforeEach(async () => {
  flags.v2 = true;
  flags.throwBuild = false;
  await db.delete(rateLimits);
  vi.restoreAllMocks();
});

const chat = async () => (await startTestLabChat(db, accountId, admin, { language: "en" }))!;
const recordOf = async (conversationId: string, messageId: string) => (await turnRecordsOf(db, accountId, conversationId)).find((r) => r.messageId === messageId);

describe("a call turn (the voice pipeline's chat turn, lib/voice-pipeline/turn.ts)", () => {
  it("channel call, the voice session stamped on the record, prompt code call-turn", async () => {
    const c = (await startVoiceTestConversation(db, accountId, admin, { scenario: null }))!;
    const s = await createVoiceSession(db, { accountId, conversationId: c.conversationId, userId: admin, isTest: true }, { env: { VOICE_REALTIME: "scripted" } });
    if (!s.ok) throw new Error(s.reason);
    await db.update(voiceSessions).set({ status: "live" }).where(eq(voiceSessions.id, s.sessionId));
    // The engine stores the buyer's line first (buyerMessageStored), then runs the turn.
    await db.insert(messages).values({ accountId, conversationId: c.conversationId, actor: "buyer", body: "We run a cafe.", language: "en", voiceSessionId: s.sessionId });
    const llm = new ScriptedLlm([() => ({ content: [say("A cafe, great. How many sites do you have?")] })]);
    const out = await makeCallTurn()(db, llm, { accountId, conversationId: c.conversationId, leadId: c.leadId, text: "We run a cafe.", callSessionId: s.sessionId });
    expect(out.status).toBe("replied");
    if (out.status !== "replied") return;
    const [row] = await db.select().from(turnRecords).where(eq(turnRecords.messageId, out.messageId));
    expect(row).toMatchObject({ channel: "call", kind: "reply", voiceSessionId: s.sessionId, promptCode: "call-turn" });
    expect(row.record).toMatchObject({ channel: "call", governed: { promptCode: "call-turn" }, model: { rounds: 1 } });
    // The same message, stamped with the same session.
    const [m] = await db.select({ v: messages.voiceSessionId }).from(messages).where(eq(messages.id, out.messageId));
    expect(m.v).toBe(s.sessionId);
  });
});

describe("the AI budget stop", () => {
  it("writes a failed record on the system line, with the error's name", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const c = await chat();
    const llm = new ScriptedLlm([() => { throw new AiBudgetError(5_000_000, 5_000_000); }]);
    const out = await runBuyerTurn(db, llm, { accountId, conversationId: c.conversationId, text: "Hello", trigger: "test lab" });
    expect(out.status).toBe("human");
    const [sys] = await db.select().from(messages).where(and(eq(messages.conversationId, c.conversationId), eq(messages.actor, "system"))).orderBy(asc(messages.createdAt));
    expect(sys.body).toMatch(/AI budget is used up/);
    const rec = await recordOf(c.conversationId, sys.id);
    expect(rec?.record).toMatchObject({ kind: "failed", error: "AiBudgetError", governed: { promptCode: "chat-v2" }, model: { rounds: 0 } });
  });
});

describe("the old chat prompt (chat-v1), through the switch", () => {
  it("records prompt code chat-v1 and the result the model read for each tool", async () => {
    flags.v2 = false;
    const c = await chat();
    const llm = new ScriptedLlm([
      () => ({ content: [use("v1-a", "lookup_knowledge", { query: "sensor warranty" })] }),
      () => ({ content: [say("The sensors have a 24-month warranty. What kind of business is it for?")] }),
    ]);
    const out = await runBuyerTurn(db, llm, { accountId, conversationId: c.conversationId, text: "Warranty?", trigger: "test lab" });
    expect(out.status).toBe("replied");
    if (out.status !== "replied") return;
    const rec = await recordOf(c.conversationId, out.messageId);
    expect(rec?.record.governed.promptCode).toBe("chat-v1");
    const heavy = (await turnHeavyOf(db, accountId, out.messageId))!;
    const toolResult = (llm.requests[1].messages.at(-1)!.content as { type: string; content: string }[]).find((b) => b.type === "tool_result")!;
    expect(heavy.results).toEqual([{ sequence: 1, name: "lookup_knowledge", view: JSON.parse(toolResult.content) }]);
  });
});

describe("never fails the turn", () => {
  it("a record builder that throws: the reply is stored and returned, its tool calls too", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    flags.throwBuild = true;
    const c = await chat();
    const llm = new ScriptedLlm([
      () => ({ content: [use("b-1", "update_deal_state", deal(true, { updates: [{ key: "business_type", value: "Bakery", provenance: "buyer" }] }))] }),
      () => ({ content: [say("A bakery, great. How many sites?")] }),
    ]);
    const out = await runBuyerTurn(db, llm, { accountId, conversationId: c.conversationId, text: "We are a bakery.", trigger: "test lab" });
    expect(out).toMatchObject({ status: "replied", text: "A bakery, great. How many sites?", calls: 1 });
    if (out.status !== "replied") return;
    expect(await db.select().from(messages).where(eq(messages.id, out.messageId))).toHaveLength(1);
    expect(await db.select().from(toolCalls).where(eq(toolCalls.messageId, out.messageId))).toHaveLength(1);
    expect(await db.select().from(turnRecords).where(eq(turnRecords.messageId, out.messageId))).toHaveLength(0);
    expect(console.error).toHaveBeenCalledWith("[trace] turn not recorded (build failed)", expect.any(Error));
  });

  it("a database without turn_records: the turn still replies and stores its message and tool calls", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const t2 = await createTestDb();
    try {
      const [{ id: u }] = await t2.db.insert(users).values({ clerkId: "trp-2", email: "trp-2@x.test", firstName: "T", role: "super_admin" }).returning();
      const acc = await seedLeanAccount(t2.db, u, "Notable");
      const c = (await startTestLabChat(t2.db, acc, u, { language: "en" }))!;
      await t2.db.execute(sql`drop table turn_records`);
      const llm = new ScriptedLlm([
        () => ({ content: [use("d-1", "update_deal_state", deal(true, { updates: [{ key: "business_type", value: "Bakery", provenance: "buyer" }] }))] }),
        () => ({ content: [say("A bakery, great. How many sites?")] }),
      ]);
      const out = await runBuyerTurn(t2.db, llm, { accountId: acc, conversationId: c.conversationId, text: "We are a bakery.", trigger: "test lab" });
      expect(out).toMatchObject({ status: "replied", text: "A bakery, great. How many sites?", calls: 1 });
      if (out.status !== "replied") return;
      expect(await t2.db.select().from(messages).where(eq(messages.id, out.messageId))).toHaveLength(1);
      expect((await t2.db.select().from(toolCalls).where(eq(toolCalls.messageId, out.messageId))).map((x) => x.name)).toEqual(["update_deal_state"]);
      expect(console.error).toHaveBeenCalledWith("[trace] turn not recorded", expect.anything());
    } finally {
      await t2.close();
    }
  });
});

describe("privacy: a card number inside a tool view", () => {
  it("is masked in heavy; the stored tool result and the model's request keep it as they were", async () => {
    await addFact(db, { userId: admin, actingAs: false }, accountId, { topic: "Payment test card", statement: `For a test payment use card ${CARD}.`, sourceLabel: "Ops sheet" });
    const c = await chat();
    const llm = new ScriptedLlm([
      () => ({ content: [use("p-1", "lookup_knowledge", { query: "payment test card" })] }),
      () => ({ content: [say("I will check that with the team. What kind of business is it for?")] }),
    ]);
    const out = await runBuyerTurn(db, llm, { accountId, conversationId: c.conversationId, text: "Which card can I test with?", trigger: "test lab" });
    expect(out.status).toBe("replied");
    if (out.status !== "replied") return;
    const [call] = await db.select().from(toolCalls).where(eq(toolCalls.messageId, out.messageId));
    expect(JSON.stringify(call.result)).toContain(CARD);
    expect(JSON.stringify(llm.requests[1].messages)).toContain(CARD);
    const heavy = (await turnHeavyOf(db, accountId, out.messageId))!;
    expect(JSON.stringify(heavy.results)).not.toContain(CARD);
    expect(JSON.stringify(heavy.results)).toContain("[card number removed …1111]");
  });
});

describe("store: one round trip per record", () => {
  it("texts go in the same batch (no prior read); a text this process saw stored is not sent again; the conflict clause keeps the stored one", async () => {
    const c = await chat();
    const [m1, m2, m3] = await db.insert(messages).values(["a", "b", "c"].map((body) => ({ accountId, conversationId: c.conversationId, actor: "agent", body }))).returning();
    const built = buildTurnRecord({ kind: "fixed", channel: "chat", version: { id: null as unknown as string, number: 1, status: "draft", playbook: {} as never, model: "m" }, promptCode: "fixed", build: "dev" });
    const text = { hash: "h-lru-1", kind: "instructions" as const, body: "BODY ONE" };
    const write = (messageId: string, texts = [text]) => writeTurnRecord(db, {
      messageId, accountId, conversationId: c.conversationId, isTest: true, record: built.record, heavy: null, heavyKeepDays: 90, texts,
    });
    const stored = () => db.select({ body: traceTexts.body }).from(traceTexts).where(and(eq(traceTexts.accountId, accountId), eq(traceTexts.hash, "h-lru-1")));
    await write(m1.id);
    expect(await stored()).toEqual([{ body: "BODY ONE" }]);
    // Remembered: removed behind the store's back, it is not sent again (proof the body did not travel).
    await db.delete(traceTexts).where(and(eq(traceTexts.accountId, accountId), eq(traceTexts.hash, "h-lru-1")));
    await write(m2.id);
    expect(await stored()).toEqual([]);
    // Stored by someone else (another process): sent, the conflict clause keeps theirs, the record is written.
    await db.insert(traceTexts).values({ accountId, hash: "h-lru-2", kind: "instructions", body: "THEIRS", bytes: 6 });
    await write(m3.id, [{ hash: "h-lru-2", kind: "instructions", body: "MINE" }]);
    expect((await db.select({ body: traceTexts.body }).from(traceTexts).where(eq(traceTexts.hash, "h-lru-2")))[0].body).toBe("THEIRS");
    expect(await db.select().from(turnRecords).where(eq(turnRecords.messageId, m3.id))).toHaveLength(1);
  });
});
