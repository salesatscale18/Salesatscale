/**
 * Simulation room, voice (phase 2) on PGlite with free fakes only (the scripted voice model and a hand-driven fake;
 * ScriptedLlm for the scorecard). No paid model is called.
 * - The relay runs a practice session on VoiceEngine with PRACTICE_PROFILE whatever engine is stored.
 * - The session config carries the persona's instructions and no tools; the pick-up line is spoken first.
 * - Stored rows: the person's "human" lines (actor_user_id = the starter) and the AI buyer's "buyer" lines, each with
 *   the voice session; no tool_calls; a tool call from the model is refused and nothing runs.
 * - Switched off on a practice call: the spoken recording notice, the seller's opt-out and card replies, the lead's
 *   status change, the after-call chat turn and the written opener. The time-limit prompt is the practice one.
 * - Practice calls and test-lab calls neither block nor end each other; the call actions: a member on their own session, the switch off refuses everyone.
 * - The session row's duration and cost are written at the end; a scorecard is produced from spoken lines.
 * - The scripted default script of ordinary calls is unchanged.
 * - Company buyers ("buyer:<uuid>") on calls: the fixed session language, their answers as facts, the start form
 *   (voice first, the company buyer picked), Practise again, the scorecard.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { and, asc, eq } from "drizzle-orm";
import { agentVersions, conversations, leadEvents, leads, messages, practiceBuyers, practiceSessions, rateLimits, sellerAccounts, toolCalls, users, voiceSessions, type SellerAccount, type User } from "@/db/schema";
import { createTestDb, type TestDb } from "../helpers/db";
import { scorecardInput } from "../helpers/practice";

const holder = vi.hoisted(() => ({ db: null as unknown, access: null as unknown }));
vi.mock("@anthropic-ai/sdk", () => ({ default: vi.fn() }));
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

const { ScriptedLlm } = await import("@/lib/agent/llm");
const { parseCreateAccount } = await import("@/lib/accounts/rules");
const { createAccount } = await import("@/lib/accounts/service");
const { ensureDraftVersion } = await import("@/lib/agent/service");
const { VoiceEngine } = await import("@/lib/voice/engine");
const { flushAsync, ManualClock } = await import("@/lib/voice/realtime");
const { DEFAULT_SCRIPT, micPcm, PRACTICE_SCRIPT, ScriptedRealtime } = await import("@/lib/voice/scripted-realtime");
const { createVoiceSession, endUserTestVoiceSessions, runningTestVoiceSession, startVoiceTestConversation } = await import("@/lib/voice/service");
const { handleVoiceSocket } = await import("@/lib/voice/socket");
const { MemoryRecordingStore } = await import("@/lib/voice/recording");
const { saveRecordingSettings } = await import("@/lib/voice/recording-settings");
const { isSpokenOptOut } = await import("@/lib/voice/safety");
const { unansweredCallTurn } = await import("@/lib/voice/after-call");
const { PRACTICE_CALL_MARKER } = await import("@/lib/practice/channel");
const { toSdkSessionConfig } = await import("@/lib/voice/gateway-realtime");
const { loadPracticeCallInstructions, PRACTICE_PROFILE, practiceLimitPrompt, practicePickUpPrompt, practiceRecap } = await import("@/lib/practice/voice-profile");
const { buyerSystemPrompt } = await import("@/lib/practice/prompts");
const { startPracticeSession } = await import("@/lib/practice/service");
const companyBuyers = await import("@/lib/practice/company-buyers");
const { runPracticeTurn } = await import("@/lib/practice/buyer");
const { endUserPracticeCalls, runningPracticeCall } = await import("@/lib/practice/calls");
const { scorePracticeSession } = await import("@/lib/practice/judge");
const { PROMPT_V2_EVENT } = await import("@/lib/agent/v2/switch");
const voiceActions = await import("@/app/app/[account]/practice/voice-actions");
const actions = await import("@/app/app/[account]/practice/actions");
const { default: PracticePage } = await import("@/app/app/[account]/practice/page");
const { renderToStaticMarkup } = await import("react-dom/server");

type RealtimeEvent = import("@/lib/voice/realtime").RealtimeEvent;
type RealtimeSessionConfig = import("@/lib/voice/realtime").RealtimeSessionConfig;
type RealtimeConnection = import("@/lib/voice/realtime").RealtimeConnection;
type VoiceLog = import("@/lib/voice/log").VoiceLog;
type VoiceSocket = import("@/lib/voice/socket").VoiceSocket;

const SCRIPTED = { VOICE_REALTIME: "scripted" };
const QUIET = { standbyAfterQuietMs: 600_000, env: {} };

const memLog = () => {
  const lines: string[] = [];
  const log: VoiceLog = { info: (l) => lines.push(l), warn: (l) => lines.push(l), error: (l) => lines.push(l) };
  return { lines, log };
};

/** A model whose events the test emits by hand; records everything the engine sends it. */
class FakeModel {
  readonly mode = "scripted" as const;
  constructor(readonly modelId: string = "google/gemini-3.8-live") {}
  readonly conns: { cfg: RealtimeSessionConfig; emit: (e: RealtimeEvent) => void; results: { name: string; result: Record<string, unknown> }[]; responses: (string | undefined)[]; notes: string[]; texts: string[] }[] = [];
  async connect(cfg: RealtimeSessionConfig, onEvent: (e: RealtimeEvent) => void): Promise<RealtimeConnection> {
    const c = { cfg, emit: onEvent, results: [] as { name: string; result: Record<string, unknown> }[], responses: [] as (string | undefined)[], notes: [] as string[], texts: [] as string[] };
    this.conns.push(c);
    return {
      // The field names of the frame the Gateway adapter would send for this config (pure mapping, no call).
      sessionFields: Object.keys(toSdkSessionConfig(cfg, this.modelId)),
      sendAudio: () => undefined, sendText: (t) => void c.texts.push(t), close: () => undefined,
      requestResponse: (t) => void c.responses.push(t), sendNote: (n) => void c.notes.push(n),
      sendToolResult: (_id, name, result) => void c.results.push({ name, result: result as Record<string, unknown> }),
    };
  }
}

let tdb: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: User;
let seller: User;
let account: SellerAccount;

beforeAll(async () => {
  tdb = await createTestDb();
  db = tdb.db;
  holder.db = db;
  [admin] = await db.insert(users).values({ clerkId: "va", email: "va@p.test", firstName: "Ada", role: "super_admin" }).returning();
  [seller] = await db.insert(users).values({ clerkId: "vs", email: "vs@p.test", firstName: "Sol", role: "user" }).returning();
  const p = parseCreateAccount({ tradeName: "Voiceco", market: "IL", languages: ["en", "he"], timezone: "Asia/Jerusalem", currency: "USD", plan: "pilot", monthlySpendCap: "1000", ownerName: "O", ownerEmail: "voiceco@x.test" });
  if (!p.ok) throw new Error(JSON.stringify(p.errors));
  const id = (await createAccount(db, { userId: admin.id, actingAs: false }, p.value)).account.id;
  await ensureDraftVersion(db, id);
  account = (await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, id)))[0];
});
afterAll(async () => tdb.close());
beforeEach(async () => {
  await db.delete(rateLimits);
  // No call left running from an earlier test (one practice call / one lab call per account).
  await db.update(voiceSessions).set({ status: "ended", endedAt: new Date(), endReason: "user_hangup" }).where(eq(voiceSessions.accountId, account.id));
});

const thread = (conversationId: string) => db.select().from(messages).where(eq(messages.conversationId, conversationId)).orderBy(asc(messages.createdAt), asc(messages.id));
const sessionRow = async (id: string) => (await db.select().from(voiceSessions).where(eq(voiceSessions.id, id)))[0];

async function voiceSession(personaId = "price", language = "en") {
  const s = await startPracticeSession(db, account.id, admin.id, { personaId, language, mode: "voice" });
  if (!s.ok) throw new Error(s.reason);
  return s;
}

/** A practice call on the engine with PRACTICE_PROFILE (as the relay builds it), on the scripted model or a fake. */
async function practiceCall(o: { model?: "scripted" | FakeModel; store?: InstanceType<typeof MemoryRecordingStore> | null; limits?: Record<string, unknown>; conversationId?: string } = {}) {
  const conversationId = o.conversationId ?? (await voiceSession()).conversationId;
  const v = await createVoiceSession(db, { accountId: account.id, conversationId, userId: admin.id, isTest: true }, { env: SCRIPTED });
  if (!v.ok) throw new Error(v.reason);
  const clock = new ManualClock(Date.UTC(2026, 10, 30, 10, 0, 0));
  const model = o.model instanceof FakeModel ? o.model : new ScriptedRealtime({ clock, defaultScript: PRACTICE_SCRIPT });
  const sent: { t?: string }[] = [];
  const { lines, log } = memLog();
  const opener = vi.fn(async () => ({ posted: true }));
  const store = o.store ?? null;
  const e = new VoiceEngine({
    db, model, sessionId: v.sessionId, send: (m) => void sent.push(m as { t?: string }), clock, log, writtenOpener: opener,
    limits: { ...QUIET, languageLock: false, ...o.limits }, recording: { store, reason: store ? "test store" : "no store (test)" }, profile: PRACTICE_PROFILE,
  });
  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      await flushAsync();
      await e.idle();
    }
  };
  const run = (ms: number) => clock.advance(ms, settle);
  const speak = async (ms = 1000) => {
    for (let x = 0; x < ms; x += 100) { e.onClientAudio(micPcm(100, true)); await run(100); }
    for (let x = 0; x < 800; x += 100) { e.onClientAudio(micPcm(100, false)); await run(100); }
  };
  await e.start();
  await settle();
  const end = async () => { e.onClientMessage({ t: "end" }); await settle(); };
  return { ...v, conversationId, engine: e, clock, model, lines, sent, opener, run, speak, settle, end };
}

describe("prompts and profile", () => {
  it("the call prompt: 'sales practice call', How you speak instead of How you write; the chat prompt is unchanged", async () => {
    const s = await voiceSession("not_now");
    const [row] = await db.select().from(practiceSessions).where(eq(practiceSessions.id, s.sessionId));
    const chat = buyerSystemPrompt(row.persona);
    const call = buyerSystemPrompt(row.persona, "call");
    expect(chat.startsWith("You are playing a buyer in a sales practice conversation.")).toBe(true);
    expect(chat).toContain("How you write\n- Write only in English, for the whole conversation.");
    expect(chat).not.toContain("How you speak");
    expect(call.startsWith(PRACTICE_CALL_MARKER)).toBe(true);
    expect(call).toContain("Stay the buyer for the whole call.");
    expect(call).toContain("and they are now calling you.");
    expect(call).toContain("How you speak\n- Speak only in English, for the whole call, whatever language you think you hear. If something sounds like another language or is unclear, treat it as a bad line: say in English that you did not catch it and ask them to repeat.\n- You are on a phone call.");
    expect(call).toContain("say so plainly and say goodbye.");
    expect(call).not.toContain("How you write");
    expect(practicePickUpPrompt("en")).toBe('The salesperson is calling you and you pick up the phone. Say only: "Hello?"');
    expect(practicePickUpPrompt("he")).toContain('Say only: "הלו?"');
    expect(practiceRecap([{ actor: "human", body: "Hi" }, { actor: "buyer", body: "Hello?" }, { actor: "system", body: "x" }])).toBe("Salesperson: Hi\nYou: Hello?");
    expect(PRACTICE_PROFILE.tools("gemini")).toEqual([]);
    expect(PRACTICE_PROFILE.rolePlay).toEqual({ micActor: "human", modelActor: "buyer", limitPrompt: practiceLimitPrompt });
    expect(practiceLimitPrompt("he")).toBe("The call is about to end. Say in one short sentence, in Hebrew, in character, that you have to go.");
  });

  it("voice sessions start (the mode is stored) and refuse chat turns", async () => {
    const s = await voiceSession();
    expect((await db.select().from(practiceSessions).where(eq(practiceSessions.id, s.sessionId)))[0].mode).toBe("voice");
    const never = { create: async () => { throw new Error("the model must not be called"); } };
    expect((await runPracticeTurn(db, never, { accountId: account.id, conversationId: s.conversationId, userId: admin.id, text: "Hi" })).status).toBe("not_open");
    expect(await thread(s.conversationId)).toEqual([]);
  });
});

describe("a practice call on the scripted model", () => {
  it("the persona's instructions and no tools; the pick-up first; human and buyer rows; no tool calls; nothing of the seller", async () => {
    const c = await practiceCall();
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, c.conversationId));
    const leadBefore = (await db.select().from(leads).where(eq(leads.id, conv.leadId)))[0];
    expect(leadBefore.status).toBe("new");
    const model = c.model as InstanceType<typeof ScriptedRealtime>;
    const cfg = model.connections[0].cfg;
    expect(cfg.tools).toEqual([]);
    expect(cfg.withoutTools).toBe(true);
    expect(cfg.instructions.startsWith(PRACTICE_CALL_MARKER)).toBe(true);
    expect(cfg.instructions).toContain("How you speak");
    expect(cfg.instructions).toContain("On this call");
    // The opener asked for is the pick-up; it is the first thing said.
    expect(model.connections[0].sent.responses[0]).toBe(practicePickUpPrompt("en"));
    await c.run(2_000);
    await c.speak();
    await c.run(3_000);
    await c.speak();
    await c.run(3_000);
    await c.end();
    const rows = (await thread(c.conversationId)).filter((m) => m.actor !== "system");
    expect(rows.map((m) => [m.actor, m.body])).toEqual([
      ["buyer", "Hello?"],
      ["human", "Hi, this is Dana. You left your details with us. Do you have a minute?"],
      ["buyer", "I have a minute. What is this about?"],
      ["human", "You asked about our product. How many people would use it?"],
      ["buyer", "About ten. But I'm not sure we need it right now."],
    ]);
    for (const m of rows) {
      expect(m.voiceSessionId).toBe(c.sessionId);
      expect(m.actorUserId).toBe(m.actor === "human" ? admin.id : null);
      expect(m.agentVersionId).toBeNull();
    }
    expect(await db.select().from(toolCalls).where(eq(toolCalls.conversationId, c.conversationId))).toEqual([]);
    expect((await thread(c.conversationId)).some((m) => m.actor === "agent")).toBe(false);
    // The end: the session row as for any call (duration, cost: none on the scripted model), the end line, the lead untouched.
    const row = await sessionRow(c.sessionId);
    expect(row).toMatchObject({ status: "ended", endReason: "user_hangup", mode: "scripted", costMicros: 0, recordingNoticeSaid: false });
    expect(row.durationSec).toBeGreaterThan(0);
    expect(row.settings).toMatchObject({ engine: "practice" });
    expect((await thread(c.conversationId)).at(-1)?.body).toMatch(/^Voice call ended · /);
    expect((await db.select().from(leads).where(eq(leads.id, conv.leadId)))[0].status).toBe("new");
    // No written opener and no after-call chat turn (a test call).
    expect(c.opener).not.toHaveBeenCalled();
    expect(c.lines.some((l) => l.endsWith("written opener posted after the call: no"))).toBe(true);
    expect(await unansweredCallTurn(db, row)).toBeNull();
    // The practice session stays open (End and get scorecard ends it); a scorecard from the spoken lines.
    const [ps] = await db.select().from(practiceSessions).where(eq(practiceSessions.conversationId, c.conversationId));
    expect(ps.status).toBe("open");
    const llm = new ScriptedLlm([() => ({ content: [{ type: "tool_use", id: "tu1", name: "submit_scorecard", input: scorecardInput({ questions_covered: [] }) }], usage: { inputTokens: 3000, outputTokens: 600, cacheReadTokens: 0, cacheWriteTokens: 0 }, model: "claude-sonnet-5-5" })]);
    const r = await scorePracticeSession(db, llm, { accountId: account.id, sessionId: ps.id });
    expect(r.status).toBe("scored");
    const judged = JSON.stringify(llm.requests[0]);
    expect(judged).toContain("[S1] Salesperson: Hi, this is Dana.");
    expect(judged).toContain("Buyer: I have a minute. What is this about?");
  });

  it("a second call of the same session gets what was said so far, relabelled", async () => {
    const first = await practiceCall();
    await first.run(2_000);
    await first.speak();
    await first.run(3_000);
    await first.end();
    const again = await practiceCall({ conversationId: first.conversationId });
    const instructions = (again.model as InstanceType<typeof ScriptedRealtime>).connections[0].cfg.instructions;
    expect(instructions).toContain("What was said so far\nYou: Hello?\nSalesperson: Hi, this is Dana.");
    await again.end();
  });

  it("no recording notice on a practice call, even when the account records calls with the notice on", async () => {
    await saveRecordingSettings(db, { userId: admin.id, actingAs: false }, account.id, { recordCalls: true, recordingNotice: true, keepDays: 30 });
    try {
      const store = new MemoryRecordingStore();
      const c = await practiceCall({ store });
      const model = c.model as InstanceType<typeof ScriptedRealtime>;
      expect(model.connections[0].sent.responses[0]).toBe(practicePickUpPrompt("en"));
      expect(model.connections[0].cfg.instructions).not.toMatch(/recorded/i);
      await c.run(2_000);
      expect((await thread(c.conversationId)).find((m) => m.actor === "buyer")?.body).toBe("Hello?");
      await c.end();
      const row = await sessionRow(c.sessionId);
      expect(row.recordingNoticeSaid).toBe(false);
      expect(row.recordingState).not.toBe("off");
      expect(c.lines.some((l) => l.includes("recording on:") && l.includes("no line"))).toBe(true);
    } finally {
      await saveRecordingSettings(db, { userId: admin.id, actingAs: false }, account.id, { recordCalls: false, recordingNotice: true, keepDays: 180 });
    }
  });
});

describe("a practice call on a hand-driven model", () => {
  it("a tool call is refused and nothing runs; opt-out words and a card number trigger no seller reply", async () => {
    const fake = new FakeModel();
    const c = await practiceCall({ model: fake, limits: { oneVoiceQueue: false } });
    const conn = fake.conns[0];
    expect(conn.cfg.tools).toEqual([]);
    conn.emit({ type: "tool-call", callId: "c1", name: "record_opt_out", args: { reason: "x" } });
    await c.settle();
    expect(conn.results).toEqual([{ name: "record_opt_out", result: { ok: false, error: "No tools on this call." } }]);
    expect(c.lines.some((l) => l.includes("tool record_opt_out refused: no tools on a practice call"))).toBe(true);
    expect(c.sent.some((m) => m.t === "tool")).toBe(false);
    const optOut = "Please stop calling me, take me off your list";
    expect(isSpokenOptOut(optOut)).toBe(true);
    const responsesBefore = conn.responses.length;
    conn.emit({ type: "buyer-transcript", text: optOut, final: true });
    await c.settle();
    conn.emit({ type: "buyer-transcript", text: "My card is 4111 1111 1111 1111", final: true });
    await c.settle();
    // A typed card number on a practice call: no canned reply either (the masked text goes to the model as typed).
    c.engine.onClientMessage({ t: "text", text: "4111 1111 1111 1111" });
    await c.settle();
    expect(conn.responses.length).toBe(responsesBefore);
    expect(conn.texts).toHaveLength(1);
    expect(conn.texts[0]).not.toContain("4111 1111");
    const rows = await thread(c.conversationId);
    expect(rows.filter((m) => m.actor === "human").map((m) => m.body)).toEqual([optOut, expect.stringContaining("1111"), expect.stringContaining("1111")]);
    expect(rows.filter((m) => m.actor === "human").every((m) => !m.body.includes("4111 1111 1111 1111"))).toBe(true);
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, c.conversationId));
    expect((await db.select().from(leads).where(eq(leads.id, conv.leadId)))[0].status).toBe("new");
    expect(await db.select().from(toolCalls).where(eq(toolCalls.conversationId, c.conversationId))).toEqual([]);
    // The model's line is the AI buyer's.
    conn.emit({ type: "audio", pcm: micPcm(200, true) });
    conn.emit({ type: "agent-transcript", text: "Fine, I will think about it.", final: true });
    conn.emit({ type: "turn-done" });
    await c.settle();
    const buyerRow = (await thread(c.conversationId)).filter((m) => m.actor === "buyer").at(-1);
    expect(buyerRow).toMatchObject({ body: "Fine, I will think about it.", agentVersionId: null, voiceSessionId: c.sessionId });
    expect((await db.select().from(leads).where(eq(leads.id, conv.leadId)))[0].status).toBe("new");
    await c.end();
  });

  it("the time-limit prompt is the practice one", async () => {
    const fake = new FakeModel();
    const c = await practiceCall({ model: fake, limits: { oneVoiceQueue: false, deadlineSec: 60, limitWarnSec: 10 } });
    await c.run(51_000);
    expect(fake.conns[0].responses).toContain(practiceLimitPrompt("en"));
    expect(fake.conns[0].responses.some((r) => r?.includes("continue in the chat"))).toBe(false);
    await c.end();
  });
});

describe("the relay", () => {
  class FakeSocket extends EventEmitter implements VoiceSocket {
    bufferedAmount = 0;
    sent: (string | Uint8Array)[] = [];
    closed: { code?: number } | null = null;
    send(d: string | Uint8Array) { this.sent.push(d); }
    close(code?: number) {
      if (this.closed) return;
      this.closed = { code };
      setImmediate(() => this.emit("close", code, ""));
    }
  }

  it("runs a practice session on VoiceEngine with PRACTICE_PROFILE whatever engine is stored; the scripted model plays the practice script", async () => {
    for (const engine of ["classic", "pipeline"] as const) {
      await db.update(voiceSessions).set({ status: "ended" }).where(eq(voiceSessions.accountId, account.id));
      const s = await voiceSession();
      const v = await createVoiceSession(db, { accountId: account.id, conversationId: s.conversationId, userId: admin.id, isTest: true }, { env: SCRIPTED, engine });
      if (!v.ok) throw new Error(v.reason);
      expect((await sessionRow(v.sessionId)).settings).toMatchObject({ engine });
      const ws = new FakeSocket();
      const clock = new ManualClock();
      const { lines, log } = memLog();
      const settle = async () => {
        for (let i = 0; i < 6; i++) {
          await flushAsync(4);
          await new Promise((r) => setTimeout(r, 5));
        }
      };
      // No default script injected: the scripted model picks the practice script from the instructions.
      const model = new ScriptedRealtime({ clock });
      const done = handleVoiceSocket(ws, { db, deadlineSec: null, env: SCRIPTED, clock, model, limits: QUIET, log });
      ws.emit("message", Buffer.from(JSON.stringify({ t: "auth", sessionId: v.sessionId, ticket: v.ticket, waitAudio: true })), false);
      await settle();
      ws.emit("message", Buffer.from(JSON.stringify({ t: "ready" })), false);
      await clock.advance(5_000, settle);
      for (let x = 0; x < 1000; x += 100) { ws.emit("message", Buffer.from(micPcm(100, true)), true); await clock.advance(100, settle); }
      for (let x = 0; x < 800; x += 100) { ws.emit("message", Buffer.from(micPcm(100, false)), true); await clock.advance(100, settle); }
      await clock.advance(5_000, settle);
      ws.emit("message", Buffer.from(JSON.stringify({ t: "end" })), false);
      await clock.advance(100, settle);
      await done;
      expect(lines.some((l) => l.endsWith("engine=practice")), engine).toBe(true);
      expect(lines.some((l) => l.includes("language lock: on")), engine).toBe(false);
      expect(model.connections[0].cfg.tools).toEqual([]);
      expect(model.connections[0].cfg.instructions.startsWith(PRACTICE_CALL_MARKER)).toBe(true);
      const rows = (await thread(s.conversationId)).filter((m) => m.actor !== "system");
      expect(rows.map((m) => m.actor)).toEqual(["buyer", "human", "buyer"]);
      expect(rows[0].body).toBe("Hello?");
      expect(rows[2].body).toBe("I have a minute. What is this about?");
      expect((await sessionRow(v.sessionId)).status).toBe("ended");
    }
  });

  it("the scripted default script of ordinary calls is unchanged (also the retry without tools)", async () => {
    const clock = new ManualClock();
    /** The agent's words after the opener and one typed line (the transcript as it grows). */
    const saidAfterHi = async (cfg: Partial<RealtimeSessionConfig>) => {
      const m = new ScriptedRealtime({ clock, wordMs: 1 });
      let said = "";
      const conn = await m.connect({ instructions: "You are the sales agent of Acme.", tools: [], language: "en", ...cfg } as RealtimeSessionConfig, (e) => {
        if (e.type === "agent-transcript") said = e.text;
      });
      await flushAsync(4);
      conn.requestResponse('Say: "Hi there."');
      await clock.advance(200, () => flushAsync(4));
      expect(said).toBe("Hi there.");
      conn.sendText("Hi");
      await clock.advance(500, () => flushAsync(4));
      conn.close();
      return said;
    };
    const tool = { name: "search_catalog", description: "x", parameters: { type: "object", properties: {} } } as unknown as RealtimeSessionConfig["tools"][number];
    expect(await saidAfterHi({ tools: [tool] })).toBe("Happy to help. One moment, I'm checking what we have.");
    // ElevenLabs Realtime's retry without tools (an ordinary call's instructions): still the default script.
    expect(await saidAfterHi({ tools: [], withoutTools: true })).toBe("Happy to help. One moment, I'm checking what we have.");
    expect(await saidAfterHi({ tools: [], withoutTools: true, instructions: `${PRACTICE_CALL_MARKER} A salesperson…` })).toBe("I have a minute. What is this about?");
    expect(DEFAULT_SCRIPT[1]).toEqual({ kind: "say", text: "Happy to help. One moment, I'm checking what we have." });
  });
});

describe("main's voice changes for test calls stay off practice calls", () => {
  it("lean prompt (V2), pinned voice name, recording reminder: the practice instructions only, a voice, no tools", async () => {
    // A practice conversation that somehow carries the lean prompt's marker, on an account that records with the notice.
    const s = await voiceSession();
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, s.conversationId));
    await db.insert(leadEvents).values({ accountId: account.id, leadId: conv.leadId, type: PROMPT_V2_EVENT, actor: "human", actorUserId: admin.id, data: { conversationId: s.conversationId } });
    await saveRecordingSettings(db, { userId: admin.id, actingAs: false }, account.id, { recordCalls: true, recordingNotice: true, keepDays: 30 });
    try {
      const fake = new FakeModel();
      const c = await practiceCall({ model: fake, conversationId: s.conversationId, store: new MemoryRecordingStore(), limits: { oneVoiceQueue: false } });
      const cfg = fake.conns[0].cfg;
      expect(cfg.instructions.startsWith(PRACTICE_CALL_MARKER)).toBe(true);
      expect(cfg.instructions).toContain("How you speak");
      expect(cfg.instructions).not.toContain("## On a voice call");
      expect(cfg.instructions).not.toContain("## Seller playbook");
      expect(cfg.instructions).not.toMatch(/record/i);
      expect(c.lines.some((l) => l.includes("instructions: lean"))).toBe(false);
      // PIN_VOICE_NAME: the family's named default voice, and still no tools.
      expect(cfg.voice).toBe("Puck");
      expect(c.lines.some((l) => l.endsWith("voice sent: Puck (default)"))).toBe(true);
      expect(cfg.tools).toEqual([]);
      expect(cfg.withoutTools).toBe(true);
      // No recording notice or reminder: only the pick-up was asked for, also after the first line.
      expect(fake.conns[0].responses).toEqual([practicePickUpPrompt("en")]);
      fake.conns[0].emit({ type: "audio", pcm: micPcm(200, true) });
      fake.conns[0].emit({ type: "agent-transcript", text: "Hello?", final: true });
      fake.conns[0].emit({ type: "turn-done" });
      await c.run(5_000);
      expect(fake.conns[0].responses).toEqual([practicePickUpPrompt("en")]);
      await c.end();
      const row = await sessionRow(c.sessionId);
      expect(row.recordingNoticeSaid).toBe(false);
      expect(row.recordingState).not.toBe("off");
    } finally {
      await saveRecordingSettings(db, { userId: admin.id, actingAs: false }, account.id, { recordCalls: false, recordingNotice: true, keepDays: 180 });
    }
  });

  it("the relay: the call message says test (direct route, playback stats); a playback report is logged and the call goes on", async () => {
    const s = await voiceSession();
    const v = await createVoiceSession(db, { accountId: account.id, conversationId: s.conversationId, userId: admin.id, isTest: true }, { env: SCRIPTED });
    if (!v.ok) throw new Error(v.reason);
    const sent: string[] = [];
    class Ws extends EventEmitter implements VoiceSocket {
      bufferedAmount = 0;
      closed = false;
      send(d: string | Uint8Array) { if (typeof d === "string") sent.push(d); }
      close(code?: number) {
        if (this.closed) return;
        this.closed = true;
        setImmediate(() => this.emit("close", code, ""));
      }
    }
    const ws = new Ws();
    const clock = new ManualClock();
    const { lines, log } = memLog();
    const settle = async () => {
      for (let i = 0; i < 6; i++) {
        await flushAsync(4);
        await new Promise((r) => setTimeout(r, 5));
      }
    };
    const done = handleVoiceSocket(ws, { db, deadlineSec: null, env: SCRIPTED, clock, model: new ScriptedRealtime({ clock }), limits: QUIET, log });
    ws.emit("message", Buffer.from(JSON.stringify({ t: "auth", sessionId: v.sessionId, ticket: v.ticket, waitAudio: true })), false);
    await settle();
    ws.emit("message", Buffer.from(JSON.stringify({ t: "ready" })), false);
    await clock.advance(3_000, settle);
    ws.emit("message", Buffer.from(JSON.stringify({ t: "playback", route: "element", underruns: 0, gapMs: 0, maxQueueMs: 120, driftMinMs: -2, driftMaxMs: 3 })), false);
    await clock.advance(1_000, settle);
    const call = sent.map((x) => JSON.parse(x) as { t: string; test?: true }).find((m) => m.t === "call");
    expect(call?.test).toBe(true);
    expect(lines.some((l) => l.includes("playback route=element underruns=0"))).toBe(true);
    expect(lines.some((l) => l.endsWith("engine=practice"))).toBe(true);
    ws.emit("message", Buffer.from(JSON.stringify({ t: "end" })), false);
    await clock.advance(100, settle);
    await done;
    expect((await thread(s.conversationId)).find((m) => m.actor === "buyer")?.body).toBe("Hello?");
    expect((await sessionRow(v.sessionId)).status).toBe("ended");
  });
});

describe("practice calls and test-lab calls are separate", () => {
  it("neither blocks nor ends the other", async () => {
    const s = await voiceSession();
    const practice = await createVoiceSession(db, { accountId: account.id, conversationId: s.conversationId, userId: admin.id, isTest: true }, { env: SCRIPTED });
    if (!practice.ok) throw new Error(practice.reason);
    expect(await runningTestVoiceSession(db, account.id)).toBeNull();
    expect((await runningPracticeCall(db, account.id))?.id).toBe(practice.sessionId);
    const lab = (await startVoiceTestConversation(db, account.id, admin.id, { language: "en" }))!;
    const labCall = await createVoiceSession(db, { accountId: account.id, conversationId: lab.conversationId, userId: admin.id, isTest: true }, { env: SCRIPTED });
    if (!labCall.ok) throw new Error(labCall.reason);
    expect((await runningTestVoiceSession(db, account.id))?.id).toBe(labCall.sessionId);
    expect((await runningPracticeCall(db, account.id))?.id).toBe(practice.sessionId);
    // The lab's "End that call" leaves the practice call; the practice one leaves the lab's.
    expect(await endUserTestVoiceSessions(db, account.id, admin.id)).toBe(1);
    expect((await sessionRow(practice.sessionId)).status).toBe("pending");
    expect((await sessionRow(labCall.sessionId)).status).toBe("ended");
    const lab2 = await createVoiceSession(db, { accountId: account.id, conversationId: lab.conversationId, userId: admin.id, isTest: true }, { env: SCRIPTED });
    if (!lab2.ok) throw new Error(lab2.reason);
    expect(await endUserPracticeCalls(db, account.id, admin.id)).toBe(1);
    expect((await sessionRow(practice.sessionId)).status).toBe("ended");
    expect((await sessionRow(lab2.sessionId)).status).toBe("pending");
  });
});

describe("the call actions", () => {
  const as = (user: User) => {
    holder.access = { account, user, actingAs: user.role === "super_admin", role: user.role === "super_admin" ? "platform_admin" : "seller_admin" };
  };
  const withVoice = async <T>(mode: string | undefined, fn: () => Promise<T>): Promise<T> => {
    const before = process.env.VOICE_REALTIME;
    if (mode === undefined) delete process.env.VOICE_REALTIME;
    else process.env.VOICE_REALTIME = mode;
    try {
      return await fn();
    } finally {
      if (before === undefined) delete process.env.VOICE_REALTIME;
      else process.env.VOICE_REALTIME = before;
    }
  };

  it("a member calls on their own session (scripted); not on another's; one practice call per account; the room off refuses everyone", async () => {
    const s = await voiceSession(); // the super admin's
    const count = async (conversationId: string) => (await db.select().from(voiceSessions).where(eq(voiceSessions.conversationId, conversationId))).length;
    // A member: not on another member's session.
    as(seller);
    expect(await withVoice("scripted", () => voiceActions.startPracticeCallAction({ slug: account.slug, sessionId: s.sessionId }))).toEqual({ ok: false, reason: "error" });
    expect(await count(s.conversationId)).toBe(0);
    // Their own: voice off is refused, then a scripted call starts.
    const own = await startPracticeSession(db, account.id, seller.id, { personaId: "ready", language: "en", mode: "voice" });
    if (!own.ok) throw new Error();
    expect(await withVoice(undefined, () => voiceActions.startPracticeCallAction({ slug: account.slug, sessionId: own.sessionId }))).toEqual({ ok: false, reason: "voice_off" });
    const r = await withVoice("scripted", () => voiceActions.startPracticeCallAction({ slug: account.slug, sessionId: own.sessionId }));
    expect(r).toMatchObject({ ok: true, mode: "scripted", wsUrl: "wss://app.example.com/api/voice/socket" });
    expect(await count(own.conversationId)).toBe(1);
    // A second one while the first is pending: refused, the caller's own (they may end it).
    expect(await withVoice("scripted", () => voiceActions.startPracticeCallAction({ slug: account.slug, sessionId: own.sessionId }))).toEqual({ ok: false, reason: "already_in_call", ownCall: true });
    // Someone else on the account: refused too (one practice call per account), and their "end my call" ends nothing of it.
    as(admin);
    expect(await withVoice("scripted", () => voiceActions.startPracticeCallAction({ slug: account.slug, sessionId: s.sessionId }))).toEqual({ ok: false, reason: "already_in_call", ownCall: false });
    expect(await withVoice("scripted", () => voiceActions.endMyPracticeCallAction({ slug: account.slug }))).toEqual({ ok: true });
    if (r.ok) expect((await sessionRow(r.sessionId)).status).toBe("pending");
    as(seller);
    expect(await withVoice("scripted", () => voiceActions.endMyPracticeCallAction({ slug: account.slug }))).toEqual({ ok: true });
    if (r.ok) expect((await sessionRow(r.sessionId)).status).toBe("ended");
    // A chat session never gets a call.
    const chat = await startPracticeSession(db, account.id, seller.id, { personaId: "ready", language: "en" });
    if (!chat.ok) throw new Error();
    expect(await withVoice("scripted", () => voiceActions.startPracticeCallAction({ slug: account.slug, sessionId: chat.sessionId }))).toEqual({ ok: false, reason: "error" });
    expect(await count(chat.conversationId)).toBe(0);
    // The room off: refused for a member and for a super admin, nothing created.
    await db.update(sellerAccounts).set({ practiceRoomOff: true }).where(eq(sellerAccounts.id, account.id));
    account = (await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, account.id)))[0];
    try {
      for (const [who, sid] of [[seller, own.sessionId], [admin, s.sessionId]] as const) {
        as(who);
        expect(await withVoice("scripted", () => voiceActions.startPracticeCallAction({ slug: account.slug, sessionId: sid }))).toEqual({ ok: false, reason: "not_allowed" });
        expect(await withVoice("scripted", () => voiceActions.endMyPracticeCallAction({ slug: account.slug }))).toEqual({ ok: false });
      }
      expect(await count(own.conversationId)).toBe(1);
      expect(await count(s.conversationId)).toBe(0);
    } finally {
      await db.update(sellerAccounts).set({ practiceRoomOff: false }).where(eq(sellerAccounts.id, account.id));
      account = (await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, account.id)))[0];
    }
  });
});

describe("the page", () => {
  const asAdmin = () => {
    holder.access = { account, user: admin, actingAs: true, role: "platform_admin" };
  };
  type Page = (p: { params: Promise<Record<string, string>>; searchParams: Promise<Record<string, string>> }) => Promise<import("react").ReactElement>;
  const render = async (sp: Record<string, string> = {}) =>
    renderToStaticMarkup(await (PracticePage as unknown as Page)({ params: Promise.resolve({ account: account.slug }), searchParams: Promise.resolve(sp) }));
  const form = (fields: Record<string, string>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries({ slug: account.slug, ...fields })) f.set(k, v);
    return f;
  };
  const redirected = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
    } catch (e) {
      const url = (e as { url?: string }).url;
      if (url) return url;
      throw e;
    }
    throw new Error("no redirect");
  };

  it("voice is a mode when calls are on; a voice session shows the call panel and no composer; scoring waits for a running call", async () => {
    asAdmin();
    const before = process.env.VOICE_REALTIME;
    try {
      delete process.env.VOICE_REALTIME;
      // Calls off: chat is selected (and first), voice shown disabled.
      const off = await render();
      expect(off).toMatch(/<select[^>]*id="practice-mode"[^>]*><option value="chat" selected="">[^<]*<\/option><option value="voice" disabled="">Voice \(calls are off\)<\/option><\/select>/);
      expect(await redirected(actions.startPracticeAction(form({ persona: "ready", language: "en", mode: "voice" })))).toContain("error=voice_off");
      process.env.VOICE_REALTIME = "scripted";
      const start = await render();
      // Calls on: "Voice call" is the default and listed first (owner, 30 Nov 2026).
      expect(start).toMatch(/<select[^>]*id="practice-mode"[^>]*><option value="voice" selected="">Voice call<\/option><option value="chat">[^<]*<\/option><\/select>/);
      expect(start).toContain("data-practice-voice-intro");
      const url = await redirected(actions.startPracticeAction(form({ persona: "ready", language: "en", mode: "voice" })));
      const sessionId = new URL(url, "http://x").searchParams.get("s")!;
      const view = await render({ s: sessionId });
      expect(view).toContain("data-practice-voice");
      expect(view).toContain("data-practice-call");
      // The voice room: the buyer's stage (name, face, "Ready when you are" and Start call), the brief and the transcript.
      expect(view).toContain('data-practice-stage=""');
      expect(view).toContain('<h2 id="practice-call-h" class="sas-display">Maya</h2>');
      expect(view).toContain('data-buyer-avatar="ready"');
      expect(view).toContain("Ready when you are");
      expect(view).toContain('data-voice-action="start"');
      expect(view).toContain("Maya left their details. You are calling them back.");
      expect(view).toContain('data-practice-limit=""');
      expect(view).not.toContain("data-practice-composer");
      expect(view).toContain("The scorecard needs at least 2 spoken lines from you.");
      // A call pending on the session: End and get scorecard waits for it.
      const r = await voiceActions.startPracticeCallAction({ slug: account.slug, sessionId });
      expect(r.ok).toBe(true);
      expect(await redirected(actions.scorePracticeAction(form({ sessionId })))).toContain("error=in_call");
      await voiceActions.endMyPracticeCallAction({ slug: account.slug });
      expect(await redirected(actions.scorePracticeAction(form({ sessionId })))).toMatch(/error=(no_key|too_short)/);
      // "Practise again" keeps the mode of the session it repeats: voice stays voice, chat stays chat.
      const againVoice = new URL(await redirected(actions.practiseAgainAction(form({ sessionId }))), "http://x").searchParams.get("s")!;
      expect((await db.select().from(practiceSessions).where(eq(practiceSessions.id, againVoice)))[0]).toMatchObject({ mode: "voice", personaId: "ready" });
      const chatUrl = await redirected(actions.startPracticeAction(form({ persona: "ready", language: "en", mode: "chat" })));
      const chatId = new URL(chatUrl, "http://x").searchParams.get("s")!;
      const againChat = new URL(await redirected(actions.practiseAgainAction(form({ sessionId: chatId }))), "http://x").searchParams.get("s")!;
      expect((await db.select().from(practiceSessions).where(eq(practiceSessions.id, againChat)))[0]).toMatchObject({ mode: "chat" });
    } finally {
      if (before === undefined) delete process.env.VOICE_REALTIME;
      else process.env.VOICE_REALTIME = before;
    }
  });
});

describe("the fixed language (owner, 30 Nov 2026)", () => {
  const GERMAN = "Ja, das ist gut, aber ich habe jetzt keine Zeit dafür.";
  const noteFor = (name: string) => `(Note from the system, not from the caller: this call is in ${name}. Continue in ${name} only. Do not answer this note.)`;

  it("the profile builds every connection for the session's language, whatever the engine reports as spoken now", async () => {
    const s = await voiceSession("price", "en");
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, s.conversationId));
    type Args = Parameters<typeof loadPracticeCallInstructions>;
    const a = { account, conv } as unknown as Args[1];
    for (const opts of [{ recorded: false }, { recorded: false, language: "he", resumed: true }, { recorded: false, language: "de" }] as Args[2][]) {
      const ctx = await loadPracticeCallInstructions(db, a, opts);
      expect(ctx.language).toBe("en");
      expect(ctx.expectedLanguages).toEqual(["en"]);
      expect(ctx.openerPrompt).toBe(practicePickUpPrompt("en"));
      expect(ctx.instructions).toContain("The call is in English.");
      expect(ctx.instructions).toContain("- Speak only in English, for the whole call");
      expect(ctx.instructions).not.toMatch(/follow them|Hebrew|German/);
    }
    const he = await voiceSession("price", "he");
    const [heConv] = await db.select().from(conversations).where(eq(conversations.id, he.conversationId));
    const heCtx = await loadPracticeCallInstructions(db, { account, conv: heConv } as unknown as Args[1], { recorded: false, language: "en" } as Args[2]);
    expect(heCtx).toMatchObject({ language: "he", expectedLanguages: ["he"], openerPrompt: practicePickUpPrompt("he") });
    expect(heCtx.instructions).toContain("The call is in Hebrew.");
  });

  it("Gemini: a line heard in another language changes nothing; the reconnect is built for the session's language; no language field is sent", async () => {
    const fake = new FakeModel();
    const c = await practiceCall({ model: fake, limits: { oneVoiceQueue: false } });
    const first = fake.conns[0];
    expect(first.cfg).toMatchObject({ language: "en", expectedLanguages: ["en"], tools: [], withoutTools: true });
    expect(first.cfg.transcriptionLanguage).toBeUndefined();
    // The frame: no tools, no language anywhere (Gemini Live takes none proven: the instructions carry it).
    const frame = toSdkSessionConfig(first.cfg, fake.modelId);
    expect("tools" in frame).toBe(false);
    expect(frame.inputAudioTranscription).toEqual({});
    expect(JSON.stringify(frame)).not.toContain('"language"');
    first.emit({ type: "buyer-transcript", text: "שלום, מה שלומך?", final: true });
    await c.settle();
    expect(c.lines.some((l) => l.includes("practice language: heard he; the call stays en"))).toBe(true);
    expect(first.notes).toEqual([]);
    first.emit({ type: "going-away" });
    await c.run(1_000);
    const again = fake.conns[1];
    expect(again).toBeDefined();
    expect(again.cfg).toMatchObject({ language: "en", expectedLanguages: ["en"] });
    expect(again.cfg.instructions).toContain("The call is in English.");
    expect(again.cfg.instructions).toContain("Speak only in English");
    await c.end();
  });

  it("GPT-Realtime: the session language as the transcription hint (full config only), no switch_language, no tools", async () => {
    const fake = new FakeModel("openai/gpt-realtime-2.1");
    const c = await practiceCall({ model: fake, limits: { oneVoiceQueue: false } });
    const cfg = fake.conns[0].cfg;
    expect(cfg).toMatchObject({ language: "en", expectedLanguages: ["en"], transcriptionLanguage: "en", tools: [], withoutTools: true });
    const frame = toSdkSessionConfig(cfg, fake.modelId);
    expect(frame.inputAudioTranscription).toEqual({ language: "en" });
    expect("tools" in frame).toBe(false);
    // The safe retry sends only the proven fields: no transcription (so no hint).
    expect("inputAudioTranscription" in toSdkSessionConfig({ ...cfg, safe: true }, fake.modelId)).toBe(false);
    expect(c.lines.some((l) => l.includes("transcriptionLanguage=en") && l.includes("without tools"))).toBe(true);
    await c.end();
  });

  it("the persona's line in another language gets one note per line (GPT: a silent note; Gemini: a response request)", async () => {
    const gpt = new FakeModel("openai/gpt-realtime-2.1");
    const c = await practiceCall({ model: gpt, limits: { oneVoiceQueue: false } });
    const conn = gpt.conns[0];
    const line = async (text: string) => {
      conn.emit({ type: "audio", pcm: micPcm(200, true) });
      conn.emit({ type: "agent-transcript", text, final: true });
      conn.emit({ type: "turn-done" });
      await c.settle();
    };
    await line(GERMAN);
    expect(conn.notes).toEqual([noteFor("English")]);
    expect(c.lines.filter((l) => l.includes("practice language: note sent")).length).toBe(1);
    await line("Fine, I see what you mean, but it is too expensive for us.");
    expect(conn.notes).toHaveLength(1);
    await line(GERMAN);
    expect(conn.notes).toEqual([noteFor("English"), noteFor("English")]);
    await c.end();

    const gemini = new FakeModel();
    const g = await practiceCall({ model: gemini, limits: { oneVoiceQueue: false } });
    const gc = gemini.conns[0];
    gc.emit({ type: "audio", pcm: micPcm(200, true) });
    gc.emit({ type: "agent-transcript", text: GERMAN, final: true });
    gc.emit({ type: "turn-done" });
    await g.settle();
    expect(gc.notes).toEqual([]);
    expect(gc.responses.filter((r) => r?.includes("this call is in English"))).toEqual(["(Note from the system, not from the caller: this call is in English. Continue in English only: say your last line again briefly in English.)"]);
    await g.end();
  });

  it("a test-lab (selling) call gets no practice language note and no hint from it", async () => {
    const lab = (await startVoiceTestConversation(db, account.id, admin.id, { language: "en" }))!;
    const v = await createVoiceSession(db, { accountId: account.id, conversationId: lab.conversationId, userId: admin.id, isTest: true }, { env: SCRIPTED });
    if (!v.ok) throw new Error(v.reason);
    const fake = new FakeModel("openai/gpt-realtime-2.1");
    const clock = new ManualClock(Date.UTC(2026, 10, 30, 10, 0, 0));
    const { lines, log } = memLog();
    const e = new VoiceEngine({ db, model: fake, sessionId: v.sessionId, send: () => undefined, clock, log, limits: { ...QUIET, languageLock: false, oneVoiceQueue: false }, recording: { store: null, reason: "test" } });
    const settle = async () => { for (let i = 0; i < 4; i++) { await flushAsync(); await e.idle(); } };
    await e.start();
    await settle();
    const conn = fake.conns[0];
    expect(conn.cfg.withoutTools).toBeUndefined();
    conn.emit({ type: "audio", pcm: micPcm(200, true) });
    conn.emit({ type: "agent-transcript", text: GERMAN, final: true });
    conn.emit({ type: "turn-done" });
    await settle();
    expect(conn.notes.some((n) => n.includes("not from the caller"))).toBe(false);
    expect(lines.some((l) => l.includes("practice language") || l.includes("practice setup"))).toBe(false);
    e.onClientMessage({ t: "end" });
    await settle();
  });

  /** A test-lab (selling) call on the account's version with a hand-driven model: its first session config. */
  const labFirstConfig = async (fake: FakeModel) => {
    await db.update(voiceSessions).set({ status: "ended", endedAt: new Date(), endReason: "user_hangup" }).where(eq(voiceSessions.accountId, account.id));
    const lab = (await startVoiceTestConversation(db, account.id, admin.id, { language: "en" }))!;
    const v = await createVoiceSession(db, { accountId: account.id, conversationId: lab.conversationId, userId: admin.id, isTest: true }, { env: SCRIPTED });
    if (!v.ok) throw new Error(v.reason);
    const e = new VoiceEngine({ db, model: fake, sessionId: v.sessionId, send: () => undefined, clock: new ManualClock(Date.UTC(2026, 10, 30, 10, 0, 0)), log: memLog().log, limits: { ...QUIET, languageLock: false, oneVoiceQueue: false }, recording: { store: null, reason: "test" } });
    await e.start();
    for (let i = 0; i < 4; i++) { await flushAsync(); await e.idle(); }
    e.onClientMessage({ t: "end" });
    for (let i = 0; i < 4; i++) { await flushAsync(); await e.idle(); }
    return fake.conns[0].cfg;
  };
  const withVersionSettings = async (settings: Record<string, unknown>, fn: () => Promise<void>) => {
    const kept = await db.select({ id: agentVersions.id, voiceSettings: agentVersions.voiceSettings }).from(agentVersions).where(eq(agentVersions.accountId, account.id));
    await db.update(agentVersions).set({ voiceSettings: settings as never }).where(eq(agentVersions.accountId, account.id));
    try {
      await fn();
    } finally {
      for (const k of kept) await db.update(agentVersions).set({ voiceSettings: k.voiceSettings }).where(eq(agentVersions.id, k.id));
    }
  };

  it("Gemini: a practice call's FIRST setup is the frame the retry sends (no turn-taking block); a test-lab call on the same version still sends the block", async () => {
    await withVersionSettings({ style: "quick" }, async () => {
      const fake = new FakeModel();
      const c = await practiceCall({ model: fake, limits: { oneVoiceQueue: false } });
      const cfg = fake.conns[0].cfg;
      // A practice call gets what a buyer call gets from callTurnExtras (GEMINI_TURN_TAKING_FOR_BUYER_CALLS is off).
      expect(cfg.geminiActivity).toBeUndefined();
      expect(cfg.logSessionAck).toBeUndefined();
      const full = toSdkSessionConfig(cfg, fake.modelId) as Record<string, unknown>;
      expect(JSON.stringify(full)).not.toContain("automaticActivityDetection");
      expect("realtimeInputConfig" in (full.providerOptions as Record<string, unknown>)).toBe(false);
      // The full no-tools frame IS the proven retry frame (no tools key, no empty function declarations).
      expect(full).toEqual(toSdkSessionConfig({ ...cfg, safe: true }, fake.modelId));
      expect("tools" in full).toBe(false);
      // The early-close diagnostic stays: it names the frame's fields and no unproven extras.
      fake.conns[0].emit({ type: "closed", code: 1008, reason: "WebSocket transform rejected frame" });
      await c.run(1_000);
      expect(c.lines.some((l) => l.includes("practice setup closed early: config=full sent=instructions,voice,outputModalities,inputAudioFormat,outputAudioFormat,inputAudioTranscription,outputAudioTranscription,turnDetection,providerOptions extras=-"))).toBe(true);
      expect(fake.conns[1].cfg).toMatchObject({ safe: true, withoutTools: true, tools: [] });
      await c.end();

      // A test-lab Gemini call on the same version: the block exactly as before (full = retry + the block).
      const lab = new FakeModel();
      const labCfg = await labFirstConfig(lab);
      expect(labCfg.geminiActivity).toEqual({ endOfSpeechSensitivity: "END_SENSITIVITY_HIGH", silenceDurationMs: 350 });
      expect(labCfg.logSessionAck).toBe(true);
      const labFull = toSdkSessionConfig(labCfg, lab.modelId) as Record<string, unknown>;
      const { realtimeInputConfig, ...rest } = labFull.providerOptions as Record<string, unknown>;
      expect(realtimeInputConfig).toEqual({ automaticActivityDetection: { endOfSpeechSensitivity: "END_SENSITIVITY_HIGH", silenceDurationMs: 350 } });
      expect({ ...labFull, providerOptions: rest }).toEqual(toSdkSessionConfig({ ...labCfg, safe: true }, lab.modelId));
    });
  });

  it("GPT-Realtime: a practice call gets no smart turn ending and no thinking effort; a test-lab call on the same version does", async () => {
    await withVersionSettings({ style: "quick", turnEnd: "smart", thinking: "low" }, async () => {
      const fake = new FakeModel("openai/gpt-realtime-2.1");
      const c = await practiceCall({ model: fake, limits: { oneVoiceQueue: false } });
      const cfg = fake.conns[0].cfg;
      expect(cfg.semanticVad).toBeUndefined();
      expect(cfg.reasoningEffort).toBeUndefined();
      expect(cfg.geminiActivity).toBeUndefined();
      // The transcription hint stays (the fixed language), and nothing else of the experiment.
      expect(cfg.transcriptionLanguage).toBe("en");
      await c.end();
      const labCfg = await labFirstConfig(new FakeModel("openai/gpt-realtime-2.1"));
      expect(labCfg.semanticVad).toEqual({ eagerness: "high" });
      expect(labCfg.reasoningEffort).toBe("low");
    });
  });
});

describe("company buyers on calls with the fixed language (the buyers branch and the language fix together)", () => {
  const { createCompanyBuyer, buyerQuestions } = companyBuyers;
  const judgeLlm = () => new ScriptedLlm([() => ({ content: [{ type: "tool_use", id: "tu1", name: "submit_scorecard", input: scorecardInput({ questions_covered: [] }) }], usage: { inputTokens: 3000, outputTokens: 600, cacheReadTokens: 0, cacheWriteTokens: 0 }, model: "claude-sonnet-5-5" })]);
  let buyerId: string;
  let questionLabel: string;

  beforeAll(async () => {
    const [q] = await buyerQuestions(db, account.id);
    if (!q) throw new Error("the draft playbook has no question to answer");
    questionLabel = q.label.trim();
    const row = await createCompanyBuyer(db, { userId: admin.id, actingAs: false }, account.id, {
      name: "Lena", look: "violet_crop", title: "Happy with spreadsheets", description: "Show what the spreadsheet costs them.", difficulty: "medium", language: null,
      sheet: {
        who: "You manage a team of twelve at a small agency.", situation: "Two people booked the same slot last week.", answers: { [q.key]: "Fourteen, give or take" },
        attitude: "Friendly but busy.", concern: { surface: "You say the spreadsheet works well enough", when: "Raise it when a price comes up", hidden: "You fear the team will not switch", settles: "A simple start for one team" },
        practicalQuestion: null, goodOutcome: "meeting", plays: [],
      },
    });
    buyerId = row.id;
  });
  afterAll(async () => {
    await db.update(practiceBuyers).set({ status: "archived" }).where(eq(practiceBuyers.id, buyerId));
  });

  it("a company buyer's call instructions: the session's language on every connection, the buyer's answers as facts; the chat prompt too", async () => {
    const s = await voiceSession(`buyer:${buyerId}`, "en");
    const [row] = await db.select().from(practiceSessions).where(eq(practiceSessions.id, s.sessionId));
    expect(row).toMatchObject({ personaId: `buyer:${buyerId}`, mode: "voice", language: "en" });
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, s.conversationId));
    type Args = Parameters<typeof loadPracticeCallInstructions>;
    for (const opts of [{ recorded: false }, { recorded: false, language: "he", resumed: true }] as Args[2][]) {
      const ctx = await loadPracticeCallInstructions(db, { account, conv } as unknown as Args[1], opts);
      expect(ctx).toMatchObject({ language: "en", expectedLanguages: ["en"], openerPrompt: practicePickUpPrompt("en") });
      expect(ctx.instructions.startsWith(`${PRACTICE_CALL_MARKER} The call is in English.`)).toBe(true);
      expect(ctx.instructions).toContain("- Speak only in English, for the whole call");
      expect(ctx.instructions).toContain("Your name is Lena. You manage a team of twelve at a small agency. Two people booked the same slot last week.");
      expect(ctx.instructions).toContain(`- ${questionLabel}: Fourteen, give or take\n`);
      expect(ctx.instructions).not.toMatch(/follow them|Hebrew/);
    }
    // The same buyer in a Hebrew session: the call is in Hebrew.
    const he = await voiceSession(`buyer:${buyerId}`, "he");
    const [heConv] = await db.select().from(conversations).where(eq(conversations.id, he.conversationId));
    const heCtx = await loadPracticeCallInstructions(db, { account, conv: heConv } as unknown as Args[1], { recorded: false, language: "en" } as Args[2]);
    expect(heCtx).toMatchObject({ language: "he", expectedLanguages: ["he"] });
    expect(heCtx.instructions).toContain("The call is in Hebrew.");
    expect(heCtx.instructions).toContain("Speak only in Hebrew");
    // The chat prompt of the same snapshot: the fixed language line.
    const chat = buyerSystemPrompt(row.persona);
    expect(chat).toContain("The conversation is in English.");
    expect(chat).toContain("- Write only in English, for the whole conversation.");
    expect(chat).not.toContain("follow them");
  });

  it("on the engine (Gemini fake): the session config and a reconnect carry the company buyer and the session's language; the time-limit prompt in it", async () => {
    const s = await voiceSession(`buyer:${buyerId}`, "en");
    const fake = new FakeModel();
    const c = await practiceCall({ model: fake, conversationId: s.conversationId, limits: { oneVoiceQueue: false } });
    const first = fake.conns[0];
    expect(first.cfg).toMatchObject({ language: "en", expectedLanguages: ["en"], tools: [], withoutTools: true });
    expect(first.cfg.instructions).toContain("The call is in English.");
    expect(first.cfg.instructions).toContain(`- ${questionLabel}: Fourteen, give or take`);
    first.emit({ type: "buyer-transcript", text: "שלום, מה שלומך?", final: true });
    await c.settle();
    first.emit({ type: "going-away" });
    await c.run(1_000);
    expect(fake.conns[1].cfg).toMatchObject({ language: "en", expectedLanguages: ["en"] });
    expect(fake.conns[1].cfg.instructions).toContain("Your name is Lena.");
    expect(PRACTICE_PROFILE.rolePlay?.limitPrompt).toBe(practiceLimitPrompt);
    await c.end();
  });

  it("a company buyer's scripted call is scored from its spoken lines", async () => {
    const s = await voiceSession(`buyer:${buyerId}`, "en");
    const c = await practiceCall({ conversationId: s.conversationId });
    await c.run(2_000);
    await c.speak();
    await c.run(3_000);
    await c.speak();
    await c.run(3_000);
    await c.end();
    const llm = judgeLlm();
    expect(await scorePracticeSession(db, llm, { accountId: account.id, sessionId: s.sessionId })).toMatchObject({ status: "scored" });
    const judged = JSON.stringify(llm.requests[0]);
    expect(judged).toContain("Buyer: Lena, Happy with spreadsheets (medium).");
    expect(judged).toContain("[S1] Salesperson: Hi, this is Dana.");
  });

  it("the start form with a company buyer and calls on: Voice call first and selected, the company buyer picked; the voice room; Practise again keeps buyer and mode", async () => {
    holder.access = { account, user: admin, actingAs: true, role: "platform_admin" };
    type Page = (p: { params: Promise<Record<string, string>>; searchParams: Promise<Record<string, string>> }) => Promise<import("react").ReactElement>;
    const render = async (sp: Record<string, string> = {}) =>
      renderToStaticMarkup(await (PracticePage as unknown as Page)({ params: Promise.resolve({ account: account.slug }), searchParams: Promise.resolve(sp) }));
    const form = (fields: Record<string, string>) => {
      const f = new FormData();
      for (const [k, v] of Object.entries({ slug: account.slug, ...fields })) f.set(k, v);
      return f;
    };
    const redirected = async (p: Promise<unknown>): Promise<string> => {
      try {
        await p;
      } catch (e) {
        const url = (e as { url?: string }).url;
        if (url) return url;
        throw e;
      }
      throw new Error("no redirect");
    };
    const before = process.env.VOICE_REALTIME;
    try {
      process.env.VOICE_REALTIME = "scripted";
      const start = await render();
      expect(start).toMatch(/<select[^>]*id="practice-mode"[^>]*><option value="voice" selected="">Voice call<\/option><option value="chat">[^<]*<\/option><\/select>/);
      expect(start).toContain(`name="persona" checked="" value="buyer:${buyerId}"`);
      expect(start).not.toContain('name="persona" checked="" value="ready"');
      expect(start.indexOf('data-practice-group="company"')).toBeLessThan(start.indexOf('data-practice-group="platform"'));
      const url = await redirected(actions.startPracticeAction(form({ persona: `buyer:${buyerId}`, language: "en", mode: "voice" })));
      const sessionId = new URL(url, "http://x").searchParams.get("s")!;
      expect((await db.select().from(practiceSessions).where(eq(practiceSessions.id, sessionId)))[0]).toMatchObject({ personaId: `buyer:${buyerId}`, mode: "voice", language: "en" });
      const view = await render({ s: sessionId });
      expect(view).toContain('<h2 id="practice-call-h" class="sas-display">Lena</h2>');
      expect(view).toContain('data-buyer-avatar="violet_crop"');
      expect(view).toContain('data-voice-action="start"');
      expect(view).not.toContain("data-practice-composer");
      const again = new URL(await redirected(actions.practiseAgainAction(form({ sessionId }))), "http://x").searchParams.get("s")!;
      expect((await db.select().from(practiceSessions).where(eq(practiceSessions.id, again)))[0]).toMatchObject({ personaId: `buyer:${buyerId}`, mode: "voice", language: "en" });
    } finally {
      if (before === undefined) delete process.env.VOICE_REALTIME;
      else process.env.VOICE_REALTIME = before;
    }
  });
});
