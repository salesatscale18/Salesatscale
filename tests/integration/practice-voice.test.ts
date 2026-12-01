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
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { and, asc, eq } from "drizzle-orm";
import { agentVersions, conversations, leadEvents, leads, messages, practiceSessions, rateLimits, sellerAccounts, toolCalls, users, voiceSessions, type SellerAccount, type User } from "@/db/schema";
import { createTestDb, type TestDb } from "../helpers/db";
import { scorecardInputV2 } from "../helpers/practice";
import { asVersion1 } from "../helpers/practice-v1";
import type { CharacterId, PracticePersona, PracticeRecipe } from "@/lib/practice/types";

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
const { CHARACTER_VOICES, characterVoiceNames, ELEVEN_CHARACTER_VOICES, loadPracticeCallInstructions, PRACTICE_PROFILE, practiceElevenVoice, practiceLimitPrompt, practicePickUpPrompt, practiceRecap, practiceVoiceFor } = await import("@/lib/practice/voice-profile");
const { CHARACTERS } = await import("@/lib/practice/characters");
const { GEMINI_VOICES, OPENAI_VOICES } = await import("@/lib/voice/settings");
const { ELEVEN_VOICES } = await import("@/lib/voice-rt-eleven/catalog");
const { ScriptedSpeaker } = await import("@/lib/voice-pipeline/speaker");
const { buyerSystemPrompt } = await import("@/lib/practice/prompts");
const { recipePrompt } = await import("@/lib/practice/recipe-prompts");
const { turnTakingFor } = await import("@/lib/voice/settings");
const { startPracticeSession } = await import("@/lib/practice/service");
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

/** A voice session (version 2) with the given character; the rest on Autopilot. */
async function voiceSession(character: CharacterId = "daniel", language = "en") {
  const s = await startPracticeSession(db, account.id, admin.id, { language, mode: "voice", choice: { character } });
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

/** The gender sign after a name (GENDER_MARK_PLACEMENT "name"), as a RegExp source. */
const sign = (id: string, gender: "woman" | "man") => `<svg [^>]*role="img" aria-label="a ${gender}" class="sas-psign sas-buyer--${id} sas-psign--name" data-gender-mark="${gender}"><path d="[^"]+"></path></svg>`;
describe("prompts and profile", () => {
  it("version 1: the call prompt: 'sales practice call', How you speak instead of How you write; the chat prompt is unchanged", async () => {
    const s = await voiceSession("noa");
    await asVersion1(db, s.sessionId, "not_now");
    const [row] = await db.select().from(practiceSessions).where(eq(practiceSessions.id, s.sessionId));
    const chat = buyerSystemPrompt(row.persona as PracticePersona);
    const call = buyerSystemPrompt(row.persona as PracticePersona, "call");
    // An open version 1 session's call: the version 1 call prompt, and no voice levers.
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, s.conversationId));
    type Args = Parameters<typeof loadPracticeCallInstructions>;
    const ctx = await loadPracticeCallInstructions(db, { account, conv } as unknown as Args[1], { recorded: false } as Args[2]);
    expect(ctx.instructions.startsWith(call)).toBe(true);
    expect(practiceVoiceFor(conv.id)).toBeNull();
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
    expect(PRACTICE_PROFILE.rolePlay).toEqual({ micActor: "human", modelActor: "buyer", limitPrompt: practiceLimitPrompt, voice: practiceVoiceFor, elevenVoice: practiceElevenVoice });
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

describe("version 2 (a recipe) on a call: the prompt and the character's voice levers", () => {
  it("the call instructions are the recipe's call prompt, then the call block; hidden mode changes nothing on the call", async () => {
    const s = await voiceSession("omar");
    const [row] = await db.select().from(practiceSessions).where(eq(practiceSessions.id, s.sessionId));
    const recipe = row.persona as PracticeRecipe;
    expect(recipe).toMatchObject({ v: 2, character: { id: "omar" }, hidden: { character: false, objections: true } });
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, s.conversationId));
    type Args = Parameters<typeof loadPracticeCallInstructions>;
    const ctx = await loadPracticeCallInstructions(db, { account, conv } as unknown as Args[1], { recorded: false } as Args[2]);
    expect(ctx.instructions.startsWith(`${recipePrompt(recipe, "call")}\n\nOn this call\n`)).toBe(true);
    expect(ctx.instructions.startsWith(PRACTICE_CALL_MARKER)).toBe(true);
    expect(ctx.instructions).toContain("Your name is Omar.");
    expect(ctx.instructions).toContain("How you speak\n- Speak only in English, for the whole call");
    expect(practiceVoiceFor(conv.id)).toEqual({ pace: "faster", style: "quick", names: { gemini: "Orus", openai: "ash" } });
    // The same recipe hidden (Surprise me) builds the same call.
    await db.update(practiceSessions).set({ persona: { ...recipe, hidden: { character: true, objections: true } } }).where(eq(practiceSessions.id, s.sessionId));
    const hidden = await loadPracticeCallInstructions(db, { account, conv } as unknown as Args[1], { recorded: false } as Args[2]);
    expect(hidden.instructions).toBe(ctx.instructions);
  });

  it("GPT-Realtime: the character's pace and turn-taking style replace the version's; a version 1 session keeps the version's", async () => {
    const omar = new FakeModel("openai/gpt-realtime-2.1");
    const a = await practiceCall({ model: omar, limits: { oneVoiceQueue: false }, conversationId: (await voiceSession("omar")).conversationId });
    expect(omar.conns[0].cfg.pace).toBe("faster");
    expect(omar.conns[0].cfg.turnTaking).toEqual(turnTakingFor("quick", "openai/gpt-realtime-2.1"));
    await a.end();
    const maya = new FakeModel("openai/gpt-realtime-2.1");
    const b = await practiceCall({ model: maya, limits: { oneVoiceQueue: false }, conversationId: (await voiceSession("maya")).conversationId });
    expect(maya.conns[0].cfg.pace).toBe("slower");
    expect(maya.conns[0].cfg.turnTaking).toEqual(turnTakingFor("patient", "openai/gpt-realtime-2.1"));
    await b.end();
    const old = await voiceSession("noa");
    await asVersion1(db, old.sessionId, "not_now");
    const v1 = new FakeModel("openai/gpt-realtime-2.1");
    const c = await practiceCall({ model: v1, limits: { oneVoiceQueue: false }, conversationId: old.conversationId });
    expect(v1.conns[0].cfg.pace).toBe("normal");
    expect(v1.conns[0].cfg.turnTaking).toEqual(turnTakingFor("balanced", "openai/gpt-realtime-2.1"));
    await c.end();
  });

  it("Gemini: the pace lever applies; the style sends no turn-taking block (buyer-call rules), so the first setup is still the retry frame", async () => {
    const fake = new FakeModel();
    const c = await practiceCall({ model: fake, limits: { oneVoiceQueue: false }, conversationId: (await voiceSession("omar")).conversationId });
    const cfg = fake.conns[0].cfg;
    expect(cfg.pace).toBe("faster");
    expect(cfg.turnTaking).toBeUndefined();
    expect(cfg.geminiActivity).toBeUndefined();
    expect(toSdkSessionConfig(cfg, fake.modelId)).toEqual(toSdkSessionConfig({ ...cfg, safe: true }, fake.modelId));
    await c.end();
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
    const llm = new ScriptedLlm([() => ({ content: [{ type: "tool_use", id: "tu1", name: "submit_scorecard", input: scorecardInputV2({ questions_covered: [] }) }], usage: { inputTokens: 3000, outputTokens: 600, cacheReadTokens: 0, cacheWriteTokens: 0 }, model: "claude-sonnet-5-5" })]);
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
      // An explicit voice (owner, 1 Dec 2026: the character's, Daniel's on Gemini), and still no tools.
      expect(cfg.voice).toBe("Charon");
      expect(c.lines.some((l) => l.endsWith("voice sent: Charon (character)"))).toBe(true);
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
    const own = await startPracticeSession(db, account.id, seller.id, { language: "en", mode: "voice" });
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
    const chat = await startPracticeSession(db, account.id, seller.id, { language: "en" });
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
      // Calls off: one button, "Start a chat"; a voice start is refused.
      const off = await render();
      expect(off).toMatch(/data-practice-buttons=""><button type="submit" class="sas-btn sas-btn--primary" value="chat" name="mode">[\s\S]*?Start a chat<\/button><span class="sas-pstart__selects">/);
      expect(off).not.toContain('value="voice" name="mode"');
      expect(await redirected(actions.startPracticeAction(form({ character: "maya", language: "en", mode: "voice" })))).toContain("error=voice_off");
      process.env.VOICE_REALTIME = "scripted";
      const start = await render();
      // Calls on: one primary button "Start a call" (voice, the default), "Chat instead" the secondary action.
      expect(start).toMatch(/data-practice-buttons=""><button type="submit" class="sas-btn sas-btn--primary" value="voice" name="mode">[\s\S]*?Start a call<\/button><button type="submit" class="sas-btn sas-btn--secondary" value="chat" name="mode">[\s\S]*?Chat instead<\/button><span class="sas-pstart__selects">/);
      expect(start).toContain("data-practice-voice-intro");
      const url = await redirected(actions.startPracticeAction(form({ character: "maya", objections: "none", language: "en", mode: "voice" })));
      const sessionId = new URL(url, "http://x").searchParams.get("s")!;
      const view = await render({ s: sessionId });
      expect(view).toContain("data-practice-voice");
      expect(view).toContain("data-practice-call");
      // The voice room: the buyer's stage (name, face, "Ready when you are" and Start call), the brief and the transcript.
      expect(view).toContain('data-practice-stage=""');
      expect(view).toMatch(new RegExp(`<h2 id="practice-call-h" class="sas-display">Maya${sign("maya", "woman")}</h2>`));
      expect(view).toContain('data-buyer-avatar="maya"');
      expect(view).toContain("<span>Polite and reserved. Says little, avoids saying no, agrees to be pleasant.</span>");
      expect(view).toContain("Ready when you are");
      expect(view).toContain('data-voice-action="start"');
      expect(view).toContain("Maya left their details. You are calling them back.");
      expect(view).toContain("Customer: A small business, the owner decides");
      expect(view).toContain("No objection: they ask one practical question before agreeing.");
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
      expect((await db.select().from(practiceSessions).where(eq(practiceSessions.id, againVoice)))[0]).toMatchObject({ mode: "voice", personaId: "maya", persona: { objections: { mode: "none" } } });
      const chatUrl = await redirected(actions.startPracticeAction(form({ language: "en", mode: "chat" })));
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
    const s = await voiceSession("daniel", "en");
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
    const he = await voiceSession("daniel", "he");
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
  const labFirstConfig = async (fake: FakeModel, logLines: string[] = []) => {
    await db.update(voiceSessions).set({ status: "ended", endedAt: new Date(), endReason: "user_hangup" }).where(eq(voiceSessions.accountId, account.id));
    const lab = (await startVoiceTestConversation(db, account.id, admin.id, { language: "en" }))!;
    const v = await createVoiceSession(db, { accountId: account.id, conversationId: lab.conversationId, userId: admin.id, isTest: true }, { env: SCRIPTED });
    if (!v.ok) throw new Error(v.reason);
    const m = memLog();
    const e = new VoiceEngine({ db, model: fake, sessionId: v.sessionId, send: () => undefined, clock: new ManualClock(Date.UTC(2026, 10, 30, 10, 0, 0)), log: m.log, limits: { ...QUIET, languageLock: false, oneVoiceQueue: false }, recording: { store: null, reason: "test" } });
    await e.start();
    for (let i = 0; i < 4; i++) { await flushAsync(); await e.idle(); }
    e.onClientMessage({ t: "end" });
    for (let i = 0; i < 4; i++) { await flushAsync(); await e.idle(); }
    logLines.push(...m.lines);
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

  it("Gemini: a practice call's FIRST setup is the frame the retry sends (no turn-taking block); a test-lab call on the same version neither (SEND_GEMINI_TURN_TAKING off)", async () => {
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

      // A test-lab Gemini call on the same version (owner-approved, 1 Dec 2026): the gateway refused the turn-taking block
      // on every first connect, so it is not sent (SEND_GEMINI_TURN_TAKING off): the first connect is the one that
      // stays, no early-close retry for it, and one log line says so.
      const lab = new FakeModel();
      const labLines: string[] = [];
      const labCfg = await labFirstConfig(lab, labLines);
      expect(labCfg.geminiActivity).toBeUndefined();
      expect(labCfg.logSessionAck).toBeUndefined();
      expect(lab.conns).toHaveLength(1);
      const labFull = toSdkSessionConfig(labCfg, lab.modelId) as Record<string, unknown>;
      expect(JSON.stringify(labFull)).not.toMatch(/automaticActivityDetection|realtimeInputConfig/);
      expect(labLines.filter((l) => l.includes("gemini turn-taking"))).toHaveLength(1);
      expect(labLines.some((l) => l.endsWith("gemini turn-taking: not sent (gateway refuses it)"))).toBe(true);
      expect(labLines.some((l) => /closed early|retry/.test(l))).toBe(false);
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

  describe("the character's voice (owner, 1 Dec 2026): the women speak with a female voice", () => {
    const WANT: Record<CharacterId, { gemini: string; openai: string }> = {
      maya: { gemini: "Leda", openai: "shimmer" }, priya: { gemini: "Kore", openai: "coral" }, noa: { gemini: "Aoede", openai: "sage" },
      tom: { gemini: "Puck", openai: "verse" }, daniel: { gemini: "Charon", openai: "cedar" }, omar: { gemini: "Orus", openai: "ash" },
    };

    it("the table: the designer's names, each in its family's list", () => {
      expect(CHARACTER_VOICES).toEqual(WANT);
      for (const id of Object.keys(WANT) as CharacterId[]) {
        expect((GEMINI_VOICES as readonly string[]).includes(WANT[id].gemini), id).toBe(true);
        expect((OPENAI_VOICES as readonly string[]).includes(WANT[id].openai), id).toBe(true);
        expect(characterVoiceNames(id)).toEqual(WANT[id]);
      }
      // ElevenLabs speech: a woman's and a man's voice from the catalog, by its own gender labels.
      expect(ELEVEN_VOICES.find((v) => v.id === ELEVEN_CHARACTER_VOICES.woman)).toMatchObject({ name: "Rachel", gender: "female" });
      expect(ELEVEN_VOICES.find((v) => v.id === ELEVEN_CHARACTER_VOICES.man)).toMatchObject({ name: "Roger", gender: "male" });
    });

    for (const [family, modelId] of [["gemini", "google/gemini-3.8-live"], ["openai", "openai/gpt-realtime-2.1"]] as const) {
      it(`${family}: every character's voice on the first connection, a reconnect and the safe retry, over the version's chosen voice`, async () => {
        await withVersionSettings({ model: modelId, voice: family === "gemini" ? "Fenrir" : "alloy" }, async () => {
          for (const id of Object.keys(WANT) as CharacterId[]) {
            const fake = new FakeModel(modelId);
            const c = await practiceCall({ model: fake, limits: { oneVoiceQueue: false }, conversationId: (await voiceSession(id)).conversationId });
            const want = WANT[id][family];
            expect(fake.conns[0].cfg.voice, id).toBe(want);
            expect(toSdkSessionConfig(fake.conns[0].cfg, modelId).voice, id).toBe(want);
            expect(c.lines.filter((l) => l.endsWith(`voice sent: ${want} (character)`)), id).toHaveLength(1);
            // A reconnect (the provider's going-away).
            fake.conns[0].emit({ type: "going-away" });
            await c.run(1_000);
            expect(fake.conns[1]?.cfg.voice, id).toBe(want);
            // The safe retry after an early close: the same voice in the proven frame (GPT-Realtime first retries
            // without the transcription hint, with the same voice, then safe).
            fake.conns[1].emit({ type: "closed", code: 1008, reason: "WebSocket transform rejected frame" });
            await c.run(1_000);
            if (family === "openai") {
              expect(fake.conns[2].cfg.voice, id).toBe(want);
              fake.conns[2].emit({ type: "closed", code: 1008, reason: "WebSocket transform rejected frame" });
              await c.run(1_000);
            }
            const retry = fake.conns[fake.conns.length - 1].cfg;
            expect(retry.safe, id).toBe(true);
            expect(retry.voice, id).toBe(want);
            expect(toSdkSessionConfig(retry, modelId).voice, id).toBe(want);
            await c.end();
            // The session snapshot (the call card) shows the voice actually sent.
            expect(((await sessionRow(c.sessionId)).settings as { voice?: string }).voice, id).toBe(want);
          }
        });
      });
    }

    it("a selling test-lab call on the same version still sends the version's voice; a version 1 session keeps it too", async () => {
      for (const [modelId, voice] of [["google/gemini-3.8-live", "Fenrir"], ["openai/gpt-realtime-2.1", "echo"]] as const) {
        await withVersionSettings({ model: modelId, voice }, async () => {
          const maya = new FakeModel(modelId);
          const c = await practiceCall({ model: maya, limits: { oneVoiceQueue: false }, conversationId: (await voiceSession("maya")).conversationId });
          expect(maya.conns[0].cfg.voice).toBe(WANT.maya[modelId.startsWith("google") ? "gemini" : "openai"]);
          await c.end();
          const lab = await labFirstConfig(new FakeModel(modelId));
          expect(lab.voice).toBe(voice);
          const old = await voiceSession("noa");
          await asVersion1(db, old.sessionId, "not_now");
          const v1 = new FakeModel(modelId);
          const o = await practiceCall({ model: v1, limits: { oneVoiceQueue: false }, conversationId: old.conversationId });
          expect(v1.conns[0].cfg.voice).toBe(voice);
          expect(o.lines.some((l) => l.endsWith(`voice sent: ${voice} (chosen)`))).toBe(true);
          await o.end();
        });
      }
    });

    it("the scripted model and ElevenLabs Realtime: no character voice (the version's, as before)", async () => {
      const c = await practiceCall({ conversationId: (await voiceSession("maya")).conversationId });
      expect((c.model as InstanceType<typeof ScriptedRealtime>).connections[0].cfg.voice).toBeUndefined();
      await c.end();
      const eleven = new FakeModel("elevenlabs/eleven-realtime-v1-mini");
      const e = await practiceCall({ model: eleven, limits: { oneVoiceQueue: false }, conversationId: (await voiceSession("maya")).conversationId });
      expect(eleven.conns[0].cfg.voice).toBeUndefined();
      await e.end();
    });

    it("ElevenLabs speech: the relay builds the speaker with the character's ElevenLabs voice (Rachel for a woman, Roger for a man)", async () => {
      class Ws extends EventEmitter implements VoiceSocket {
        bufferedAmount = 0;
        closed = false;
        send() {}
        close(code?: number) { if (!this.closed) { this.closed = true; setImmediate(() => this.emit("close", code, "")); } }
      }
      await withVersionSettings({ model: "openai/gpt-realtime-mini", speech: "elevenlabs", maxCallSec: 300 }, async () => {
        for (const id of ["noa", "tom"] as const) {
          await db.update(voiceSessions).set({ status: "ended" }).where(eq(voiceSessions.accountId, account.id));
          const s = await voiceSession(id);
          const v = await createVoiceSession(db, { accountId: account.id, conversationId: s.conversationId, userId: admin.id, isTest: true }, { env: SCRIPTED });
          if (!v.ok) throw new Error(v.reason);
          const ws = new Ws();
          const clock = new ManualClock();
          const { lines, log } = memLog();
          const settle = async () => { for (let i = 0; i < 6; i++) { await flushAsync(4); await new Promise((r) => setTimeout(r, 5)); } };
          const done = handleVoiceSocket(ws, { db, deadlineSec: null, env: SCRIPTED, clock, model: new ScriptedRealtime({ clock }), rtSpeaker: new ScriptedSpeaker(), limits: QUIET, log });
          ws.emit("message", Buffer.from(JSON.stringify({ t: "auth", sessionId: v.sessionId, ticket: v.ticket, waitAudio: true })), false);
          await settle();
          ws.emit("message", Buffer.from(JSON.stringify({ t: "ready" })), false);
          await clock.advance(3_000, settle);
          ws.emit("message", Buffer.from(JSON.stringify({ t: "end" })), false);
          await clock.advance(100, settle);
          await done;
          const voice = ELEVEN_CHARACTER_VOICES[CHARACTERS[id].gender];
          const name = id === "noa" ? "Rachel" : "Roger";
          expect(lines.some((l) => l.endsWith(`eleven voice: ${name} (ElevenLabs) (character)`)), id).toBe(true);
          expect(((await sessionRow(v.sessionId)).settings as { elevenApplied?: { chosen?: { voice?: string } } }).elevenApplied?.chosen?.voice, id).toBe(voice);
        }
      });
    });
  });
});

describe("a scripted call with a company customer profile (P2)", () => {
  it("the call's instructions carry the profile and the character's gender line; the character's voice; scored; the scorecard shows who they were", async () => {
    const { createProfile } = await import("@/lib/practice/profiles");
    const profile = await createProfile(db, { userId: admin.id, actingAs: false }, account.id, {
      title: "Small clinic, owner decides", who: "You run a two-room physiotherapy clinic. You decide alone.",
      situation: "Bookings are kept in a paper diary and you lose a few a week.", answers: { business_type: "Physiotherapy clinic" },
      readiness: "ready", goodOutcome: "meeting", language: "en",
    });
    const s = await startPracticeSession(db, account.id, admin.id, { language: "en", mode: "voice", choice: { character: "tom", profile: profile.id, difficulty: "medium" } });
    if (!s.ok) throw new Error(s.reason);
    const c = await practiceCall({ conversationId: s.conversationId });
    const instructions = (c.model as InstanceType<typeof ScriptedRealtime>).connections[0].cfg.instructions;
    // The gender line and the voice come from the character, whatever the customer profile.
    expect(instructions).toContain("Your name is Tom. You are a man. You run a two-room physiotherapy clinic. You decide alone. Bookings are kept in a paper diary and you lose a few a week.");
    expect(practiceVoiceFor(s.conversationId)).toEqual({ ...CHARACTERS.tom.voice, names: characterVoiceNames("tom") });
    expect(practiceVoiceFor(s.conversationId)?.names).toEqual(CHARACTER_VOICES.tom);
    expect(await practiceElevenVoice(db, account.id, s.conversationId)).toBe(ELEVEN_CHARACTER_VOICES.man);
    expect(instructions).toContain("- Business type: Physiotherapy clinic");
    expect(instructions).toContain("- Number of sites: not written down; decide on a plausible answer for your business the first time it comes up (Whole number), and keep to it");
    expect(instructions).toContain("You have a clear, current need and want to sort this out soon.");
    await c.run(2_000);
    await c.speak();
    await c.run(3_000);
    await c.speak();
    await c.run(3_000);
    await c.end();
    const llm = new ScriptedLlm([() => ({ content: [{ type: "tool_use", id: "tu1", name: "submit_scorecard", input: scorecardInputV2({ questions_covered: [] }) }], usage: { inputTokens: 3000, outputTokens: 600, cacheReadTokens: 0, cacheWriteTokens: 0 }, model: "claude-sonnet-5-5" })]);
    expect((await scorePracticeSession(db, llm, { accountId: account.id, sessionId: s.sessionId })).status).toBe("scored");
    // The judge's sheet has the customer.
    expect(JSON.stringify(llm.requests[0])).toContain("Customer: Small clinic, owner decides. You run a two-room physiotherapy clinic.");
    holder.access = { account, user: admin, actingAs: true, role: "platform_admin" };
    type Page = (p: { params: Promise<Record<string, string>>; searchParams: Promise<Record<string, string>> }) => Promise<import("react").ReactElement>;
    const view = renderToStaticMarkup(await (PracticePage as unknown as Page)({ params: Promise.resolve({ account: account.slug }), searchParams: Promise.resolve({ s: s.sessionId }) }));
    expect(view).toContain(`data-practice-reveal-profile="${profile.id}"`);
    expect(view).toContain("Customer: Small clinic, owner decides");
    expect(view).toContain("You run a two-room physiotherapy clinic. You decide alone. Bookings are kept in a paper diary and you lose a few a week.");
  });
});
