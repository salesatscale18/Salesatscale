/**
 * Lean voice test calls (lib/voice-guarded/lean.ts; owner-approved, 30 Nov 2026), on the Polar demo seed with the
 * guarded engine, PGlite and a fake realtime model. No paid call. Every voice test call speaks from the V2 stable prompt
 * plus the call's own parts (VOICE_LEAN_FOR_TEST_CALLS, owner decision 1 Dec 2026); with that constant off, only a test
 * call started on the lean prompt by a super admin does (its marker). A buyer call keeps today's instructions.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { and, eq } from "drizzle-orm";
import { agentVersions, conversations, knowledgeFacts, leadEvents, leads, rateLimits, sellerAccounts, users, voiceSessions, type User } from "@/db/schema";
import { VoiceEngine, type VoiceLimits } from "@/lib/voice/engine";
import { flushAsync, ManualClock, type RealtimeConnection, type RealtimeEvent, type RealtimeModel, type RealtimeSessionConfig } from "@/lib/voice/realtime";
import { createVoiceSession, markVoicePromptV2, startVoiceTestConversation } from "@/lib/voice/service";
import { MemoryRecordingStore } from "@/lib/voice/recording";
import { RECORDING_ASKED_ONLY, recordedCallRule } from "@/lib/voice/recording-settings";
import { GUARDED_PROFILE } from "@/lib/voice-guarded/profile";
import { loadGuardedInstructions } from "@/lib/voice-guarded/instructions";
import {
  LEAN_DROPPED_LINES, LEAN_DROPPED_OPENER, LEAN_MUST_HOLD, LEAN_NO_ANSWER_CARD, LEAN_PLAYS_HEAD, LEAN_PRICES_LINE, LEAN_TOOL_OVERRIDES, LEAN_V2_SWAPS, LEAN_VOICE_HEAD, LEAN_VOICE_LINES,
  leanCallInstructions, leanDroppedCallLanguageLine, leanLanguageLines, leanPlays, leanRecordingLine, leanStage, loadCallInstructions,
} from "@/lib/voice-guarded/lean";
import { CALLBACK_WHEN_STUCK, PRICE_ASKED_AGAIN, PRICE_BEFORE_QUOTE, PRICE_FIGURE_HELD, ruleLine } from "@/lib/sales-core";
import { TOOL_RESULTS_LINE } from "@/lib/voice-guarded/instructions";
import { PRICE_NEXT, PRICE_NOTE_HEAD, priceQuestionNote } from "@/lib/voice-guarded/price-question";
import { CONTINUE } from "@/lib/voice-guarded/result-contract";
import { guardedTools } from "@/lib/voice-guarded/profile";
import { realtimeTools, SWITCH_LANGUAGE_TOOL } from "@/lib/voice/tool-schema";
import { PROMPT_V2_EVENT } from "@/lib/agent/v2/switch";
import { VOICE_LEAN_FOR_TEST_CALLS, voiceLeanFor } from "@/lib/voice/settings";
import { createTestDb, type TestDb } from "../helpers/db";

// VOICE_LEAN_FOR_TEST_CALLS as lib/voice-guarded/lean.ts reads it: the real value unless a test switches it off.
const leanSwitch = vi.hoisted(() => ({ forTests: null as boolean | null, contract: false }));
// Buyer-call assertions in this file pin the ROLLBACK (the 4 Dec 2026 buyer switches off, tests/helpers/buyer-switches.ts):
// flipping VOICE_LEAN_PROMPT_FOR_BUYER_CALLS and CALL_WIRING_V2_FOR_BUYER_CALLS back restores them. Buyer calls with the
// switches on run exactly as test calls: voice-lean-buyers.test.ts.
vi.mock("@/lib/voice/settings", async (importOriginal) => {
  const real = (await import("../helpers/buyer-switches")).buyerSwitchesOff(await importOriginal<typeof import("@/lib/voice/settings")>());
  return {
    ...real, get RESULT_CONTRACT_PILOT() { return leanSwitch.contract; },
    get VOICE_LEAN_FOR_TEST_CALLS() { return leanSwitch.forTests ?? real.VOICE_LEAN_FOR_TEST_CALLS; },
  };
});
afterEach(() => { leanSwitch.forTests = null; leanSwitch.contract = false; });

const SCRIPTED = { VOICE_REALTIME: "scripted" };
const LIMITS: VoiceLimits = { standbyAfterQuietMs: 600_000, env: {} };
const DUMP = process.env.VOICE_LEAN_DUMP;
/**
 * The Polar demo lean test call (Gemini, recorded, fresh, the result contract pilot off as mocked here): 12,048 chars
 * with the quote's reading clause back in the spoken line (4 Dec 2026; 11,984 after step 2 of 4 Dec 2026: each rule
 * once, the shared sales rules, the owner-approved extra cuts; 17,168 after step 1, 18,414 before; Classic's call:
 * ~33.2k), plus about 230 chars of margin; step 3 (spoken prices, 4 Dec 2026: amounts before VAT with no VAT words, the
 * quote's price logic) added about 195 chars within that margin.
 */
const LEAN_MAX_CHARS = 12_280;

type Conn = { cfg: RealtimeSessionConfig; emit: (e: RealtimeEvent) => void };
class FakeModel implements RealtimeModel {
  readonly conns: Conn[] = [];
  constructor(readonly modelId: string, readonly mode: "scripted" | "live" = "scripted") {}
  async connect(cfg: RealtimeSessionConfig, onEvent: (e: RealtimeEvent) => void): Promise<RealtimeConnection> {
    this.conns.push({ cfg, emit: onEvent });
    return {
      sendAudio: () => undefined, sendText: () => undefined, close: () => undefined, requestResponse: () => undefined, sendNote: () => undefined,
      cancelResponse: () => undefined, sendToolResult: () => undefined,
    };
  }
}

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: User;
let seller: User;
let acc: string;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [admin] = await db.insert(users).values({ clerkId: "c_lean", email: "lean@platform.test", role: "super_admin" }).returning();
  [seller] = await db.insert(users).values({ clerkId: "c_lean_u", email: "lean-user@platform.test", role: "user" }).returning();
  const { createDemoAccount } = await import("@/lib/demo/seed");
  const a = await createDemoAccount(db, admin, { name: "Polar Demo", ownerEmail: "owner-lean@platform.test", now: new Date(Date.UTC(2026, 10, 26, 8, 0, 0)) });
  if (!a.ok) throw new Error("refused");
  acc = a.summary.accountId;
}, 180_000);
afterAll(async () => t.close());

/** A call on the Polar demo: a test call unless `buyer`; lean when started with `promptV2` by `by` (the super admin by default). */
async function call(o: { promptV2?: boolean; buyer?: boolean; by?: User; modelId?: string; conversationId?: string } = {}) {
  await db.delete(rateLimits);
  const c = o.conversationId
    ? { conversationId: o.conversationId, promptV2: undefined }
    : (await startVoiceTestConversation(db, acc, (o.by ?? admin).id, { scenario: null, language: "en", promptV2: o.promptV2 }))!;
  const s = await createVoiceSession(db, { accountId: acc, conversationId: c.conversationId, userId: admin.id, isTest: true }, { env: SCRIPTED, engine: "guarded" });
  if (!s.ok) throw new Error(s.reason);
  if (o.buyer) await db.update(voiceSessions).set({ isTest: false }).where(eq(voiceSessions.id, s.sessionId));
  const model = new FakeModel(o.modelId ?? "google/gemini-3.8-live");
  const logs: string[] = [];
  const log = { info: (l: string) => logs.push(l), warn: (l: string) => logs.push(l), error: (l: string) => logs.push(l) };
  const engine = new VoiceEngine({
    db, model, sessionId: s.sessionId, clock: new ManualClock(Date.UTC(2026, 10, 26, 10, 0, 0)), send: () => undefined, log, limits: LIMITS,
    recording: { store: new MemoryRecordingStore(), reason: "test store" }, profile: GUARDED_PROFILE,
  });
  await engine.start();
  for (let i = 0; i < 4; i++) { await flushAsync(); await engine.idle(); }
  const instructions = model.conns.at(-1)!.cfg.instructions;
  engine.onClientMessage({ t: "end" });
  for (let i = 0; i < 4; i++) { await flushAsync(); await engine.idle(); }
  return { conversationId: c.conversationId, promptV2: c.promptV2, instructions, logs };
}

/** The loader's inputs for a conversation (as the engine passes them). */
async function inputs(conversationId: string) {
  const [conv] = await db.select().from(conversations).where(eq(conversations.id, conversationId));
  const [lead] = await db.select().from(leads).where(eq(leads.id, conv.leadId));
  const [account] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, acc));
  const [version] = await db.select().from(agentVersions).where(eq(agentVersions.id, conv.agentVersionId));
  return { account, version, conv, lead, deal: null, now: new Date(Date.UTC(2026, 10, 26, 10, 0, 0)) };
}

const leanLogs = (logs: string[]) => logs.filter((l) => l.includes("instructions: lean (V2)"));

describe("the switch", () => {
  it("VOICE_LEAN_FOR_TEST_CALLS is on: every test call is lean, with or without the marker; a buyer call never", () => {
    expect(VOICE_LEAN_FOR_TEST_CALLS).toBe(true);
    expect(voiceLeanFor(true, true)).toBe(true);
    expect(voiceLeanFor(true, false)).toBe(true);
    expect(voiceLeanFor(false, true)).toBe(false);
    expect(voiceLeanFor(false, false)).toBe(false);
    expect(voiceLeanFor(false, false, true)).toBe(true);
  });

  it("voiceLeanFor with VOICE_LEAN_FOR_TEST_CALLS off: a test call with the marker only; a buyer call never while the buyers' constant is off", () => {
    expect(voiceLeanFor(true, true, false, false)).toBe(true);
    expect(voiceLeanFor(true, false, false, false)).toBe(false);
    expect(voiceLeanFor(false, true, false, false)).toBe(false);
    expect(voiceLeanFor(false, false, false, false)).toBe(false);
    expect(voiceLeanFor(false, false, true, false)).toBe(true);
    expect(voiceLeanFor(true, false, true, false)).toBe(true);
  });

  it("promptV2 marks the call only for a super admin (read from the database)", async () => {
    const no = await startVoiceTestConversation(db, acc, seller.id, { language: "en", promptV2: true });
    expect(no?.promptV2).toBe(false);
    const yes = await startVoiceTestConversation(db, acc, admin.id, { language: "en", promptV2: true });
    expect(yes?.promptV2).toBe(true);
    const off = await startVoiceTestConversation(db, acc, admin.id, { language: "en" });
    expect(off?.promptV2).toBe(false);
    const events = await db.select().from(leadEvents).where(and(eq(leadEvents.accountId, acc), eq(leadEvents.type, PROMPT_V2_EVENT)));
    expect(events.map((e) => e.leadId)).toEqual([yes!.leadId]);
    expect(events[0].data).toEqual({ conversationId: yes!.conversationId });
    // No user, a chat conversation or another account's conversation: never marked.
    expect(await markVoicePromptV2(db, acc, no!.conversationId, null)).toBe(false);
    expect(await markVoicePromptV2(db, "00000000-0000-0000-0000-000000000000", no!.conversationId, admin.id)).toBe(false);
  });
});

describe("lean test call", () => {
  it("speaks from the V2 prompt plus the call's parts: size bound, every must-hold rule, no Classic-only line", async () => {
    const k = await call({ promptV2: true });
    expect(k.promptV2).toBe(true);
    const text = k.instructions;
    expect(text.length).toBeLessThanOrEqual(LEAN_MAX_CHARS);
    expect(leanLogs(k.logs)).toEqual([expect.stringMatching(new RegExp(`instructions: lean \\(V2\\) chars=${text.length}$`))]);
    for (const [marker, words] of Object.entries(LEAN_MUST_HOLD)) expect(text.includes(words), `must-hold rule missing: ${marker}`).toBe(true);
    // The V2 prompt (the lean chat's own sentences) and the call's parts.
    expect(text).toContain("## Principles\n");
    expect(text).toContain(`\n${LEAN_VOICE_HEAD}\n`);
    expect(text).toMatch(/\n## Stage now: 1 Open\n|\n## Stage now: 2 Understand\n/);
    expect(text).toContain("When the call connects, say your welcome as the system asks, then listen.");
    // The call's language once, in the voice block (no "## This call" language line).
    expect(text).toContain(`\n${leanLanguageLines("en", ["en", "he"])[0]}\n`);
    expect(text).not.toContain(leanDroppedCallLanguageLine("en"));
    // No Classic-only line, and no chat-only V2 sentence.
    for (const classic of ["## How the conversation runs", "Your instructions have three parts", "### Rules in every stage", "### Platform rules (always)", "Answer in the buyer's language", "Product names and SKUs stay as they are", "Plain chat text", "messaging channel", "update_deal_state done", "reply_needed"]) {
      expect(text, classic).not.toContain(classic);
    }
    // Each section once.
    for (const head of ["## Principles", LEAN_VOICE_HEAD, "## Seller playbook", "## Stage now", "## This call"]) expect(text.split(`\n${head}`).length - 1, head).toBe(1);
  });

  it("every swap and every always-present call line is found (nothing reported missing)", async () => {
    const c = await startVoiceTestConversation(db, acc, admin.id, { language: "en", promptV2: true });
    const ctx = await loadCallInstructions(db, await inputs(c!.conversationId), { isTest: true, recorded: true, modelId: "openai/gpt-realtime-mini", naturalVoice: true });
    expect(ctx.lean).toEqual({ chars: ctx.instructions.length, missing: [] });
    // GPT-Realtime: the tool rules at the very top, as today's test call has them.
    expect(ctx.instructions.startsWith("## Tool rules (read these first)\n")).toBe(true);
    // The lean voice block, in order: spoken style (natural voice on), tools first, tool results (today's line while the
    // pilot is off), the call, the order form, two language lines, the recording answer in the call's language.
    const block = ctx.instructions.slice(ctx.instructions.indexOf(`\n${LEAN_VOICE_HEAD}\n`) + 1, ctx.instructions.indexOf("\n\n", ctx.instructions.indexOf(`\n${LEAN_VOICE_HEAD}\n`) + 1));
    expect(block.split("\n")).toEqual([
      LEAN_VOICE_HEAD, expect.stringMatching(/^- This is a phone call: .* Sound like a person talking, not reading/), LEAN_VOICE_LINES.tools, TOOL_RESULTS_LINE,
      LEAN_VOICE_LINES.control, LEAN_VOICE_LINES.form, ...leanLanguageLines("en", ["en", "he"]), leanRecordingLine("en"),
    ]);
    expect(LEAN_V2_SWAPS.length).toBeGreaterThan(0);
    // Said once (owner-approved cuts, 4 Dec 2026): the dropped call lines, the V2 sentences merged away, the tail's repeats.
    for (const start of LEAN_DROPPED_LINES) expect(ctx.instructions, start).not.toContain(`\n${start}`);
    for (const gone of [
      "Enforced by the app", "An approved exception is not in the price", "the exact price comes with create_quote",
      "\nSay products by their plain names", "\n- On a call, state a price", "Say the plain name to the buyer; the SKU is for tool calls",
      "Conversation language:", "One stray word, a name, or unclear audio", "\n- A note from the system may say",
      // Step 2 (4 Dec 2026): no seller price list up front (C1), no quote on an assumption (C3), no "numbers look odd"
      // (C6), no objection play names, no written opener (the welcome prompt has it), no names line that repeats the first.
      "This seller's facts: Prices are", "A sensor is 590", "assumption", "assumed", "numbers look odd", "never before the quote is made",
      "\"Too expensive\"", "Someone else decides", "I don't want to be locked in", LEAN_DROPPED_OPENER, "## Names in this conversation",
      "give no number before the quote", "A question that helps the pitch is asked once", "provenance \"buyer\"",
      "in Hebrew: \"", "check_offer works only once", "Questions sent to the team",
    ]) expect(ctx.instructions, gone).not.toContain(gone);
    // The shared sales rules (lib/sales-core), each once, as written there.
    for (const rule of [PRICE_BEFORE_QUOTE, PRICE_ASKED_AGAIN, CALLBACK_WHEN_STUCK]) expect(ctx.instructions.split(ruleLine(rule)).length - 1, rule.key).toBe(1);
    expect(ctx.instructions).toContain(`\n${LEAN_PRICES_LINE}\n${ruleLine(PRICE_BEFORE_QUOTE)}\n${ruleLine(PRICE_ASKED_AGAIN)}\n`);
    expect(ctx.instructions).toContain(`\n${LEAN_NO_ANSWER_CARD}\n`);
    // The sales plays: only what the stage block does not say (the demo has no seller words for a sale play).
    const plays = ctx.instructions.slice(ctx.instructions.indexOf("\n## Sales plays\n") + 1, ctx.instructions.indexOf("\n\n## Stage now"));
    expect(plays.split("\n")).toEqual([
      LEAN_PLAYS_HEAD,
      "- Buyer wants more or less than they need: The buyer asks for a quantity or product that does not match their need. Say honestly what is enough and why, then quote what they decide.",
    ]);
    // Owner-approved cuts (step 2): the steps of a sale, the profile's long head (no profile on this call).
    expect(ctx.instructions).not.toContain("A sale usually goes:");
    // The stage block worded for the price rules.
    expect(ctx.instructions).toContain("\nPrices: not yet. A price question: update_deal_state with price_asked true, then as its result says.");
    // Each merged rule once, with what both lines said.
    for (const once of ["record_opt_out at once", "reading out a card number", "only from a tool result (create_quote", "never by SKU or product code", "never say the price already includes it", "payment card details", "Promise nothing outside approved information", "never give them as a reason", "call switch_language"]) {
      expect(ctx.instructions.split(once).length - 1, once).toBe(1);
    }
    // The recording answer in the call's language only, marked as the reply to a buyer's question.
    expect(ctx.instructions).toContain(`\n${leanRecordingLine("en")}`);
    expect(ctx.instructions).not.toContain(recordedCallRule({ askedOnly: true }));
  });

  it("an unrecorded call has no recording rule; the rest holds", async () => {
    const c = await startVoiceTestConversation(db, acc, admin.id, { language: "en", promptV2: true });
    const ctx = await loadCallInstructions(db, await inputs(c!.conversationId), { isTest: true, recorded: false });
    expect(ctx.lean?.missing).toEqual([]);
    expect(ctx.instructions).not.toContain("whether this call is recorded");
  });
});

describe("a test call without the marker", () => {
  it("is lean (VOICE_LEAN_FOR_TEST_CALLS on): the lean log, no Classic-only line, the same text as a marked call's", async () => {
    const k = await call();
    expect(k.promptV2).toBe(false);
    expect(leanLogs(k.logs)).toEqual([expect.stringMatching(new RegExp(`instructions: lean \\(V2\\) chars=${k.instructions.length}$`))]);
    expect(k.instructions).not.toContain("## How the conversation runs");
    expect(k.instructions).toContain(`\n${LEAN_VOICE_HEAD}\n`);
    expect(k.instructions.length).toBeLessThanOrEqual(LEAN_MAX_CHARS);
    // No marker was written, and none is needed: a marked call's instructions are the same.
    const a = await inputs(k.conversationId);
    expect(await db.select().from(leadEvents).where(and(eq(leadEvents.leadId, a.lead.id), eq(leadEvents.type, PROMPT_V2_EVENT)))).toEqual([]);
    const marked = await startVoiceTestConversation(db, acc, admin.id, { language: "en", promptV2: true });
    const opts = { isTest: true, recorded: true, modelId: "google/gemini-3.8-live" };
    const own = await loadCallInstructions(db, a, opts);
    expect(own.lean?.missing).toEqual([]);
    expect(own.instructions).not.toBe((await loadGuardedInstructions(db, a, opts)).instructions);
    expect((await loadCallInstructions(db, await inputs(marked!.conversationId), opts)).instructions).toBe(own.instructions);
  });

  it("a non-super-admin's test call is lean too", async () => {
    const k = await call({ promptV2: true, by: seller });
    expect(k.promptV2).toBe(false);
    expect(leanLogs(k.logs)).toHaveLength(1);
  });
});

describe("VOICE_LEAN_FOR_TEST_CALLS off: the marker alone decides (the behaviour before 1 Dec 2026)", () => {
  it("a test call without the marker: exactly today's (no lean log)", async () => {
    leanSwitch.forTests = false;
    const k = await call();
    expect(leanLogs(k.logs)).toEqual([]);
    expect(k.instructions).toContain("## How the conversation runs");
    const a = await inputs(k.conversationId);
    const opts = { isTest: true, recorded: true, modelId: "google/gemini-3.8-live" };
    expect(await loadCallInstructions(db, a, opts)).toEqual(await loadGuardedInstructions(db, a, opts));
  });

  it("a marked test call is still lean", async () => {
    leanSwitch.forTests = false;
    const k = await call({ promptV2: true });
    expect(k.promptV2).toBe(true);
    expect(leanLogs(k.logs)).toHaveLength(1);
    expect(k.instructions).not.toContain("## How the conversation runs");
  });

  it("a non-super-admin's promptV2 request runs today's instructions", async () => {
    leanSwitch.forTests = false;
    const k = await call({ promptV2: true, by: seller });
    expect(k.promptV2).toBe(false);
    expect(leanLogs(k.logs)).toEqual([]);
  });
});

describe("buyer calls keep today's instructions", () => {
  it("a buyer call is never lean, even on a conversation with the marker", async () => {
    const lean = await call({ promptV2: true });
    const buyer = await call({ conversationId: lean.conversationId, buyer: true });
    expect(leanLogs(buyer.logs)).toEqual([]);
    expect(buyer.instructions).toContain("## How the conversation runs");
    const a = await inputs(lean.conversationId);
    const opts = { isTest: false, recorded: true, modelId: "google/gemini-3.8-live" };
    const buyerCtx = await loadCallInstructions(db, a, opts);
    expect(buyerCtx).toEqual(await loadGuardedInstructions(db, a, opts));
    // A buyer call's recording rule: unchanged (no "only if the buyer asks" mark).
    expect(buyerCtx.instructions).toContain(`\n${recordedCallRule()}\n`);
    expect(buyerCtx.instructions).not.toContain(RECORDING_ASKED_ONLY);
  });

  it("a buyer call is never lean with VOICE_LEAN_FOR_TEST_CALLS off either", async () => {
    leanSwitch.forTests = false;
    const k = await call({ buyer: true });
    expect(leanLogs(k.logs)).toEqual([]);
    expect(k.instructions).toContain("## How the conversation runs");
  });
});

describe("dump for review", () => {
  it("writes the Polar demo test call's lean and current instructions", async () => {
    const lean = await call({ promptV2: true });
    leanSwitch.forTests = false;
    const current = await call();
    if (!DUMP) return;
    mkdirSync(DUMP, { recursive: true });
    writeFileSync(`${DUMP}/instructions-voice-lean.txt`, lean.instructions);
    writeFileSync(`${DUMP}/instructions-voice-current.txt`, current.instructions);
    expect(lean.instructions.length).toBeLessThan(current.instructions.length);
  });
});

/** A fake model that keeps every tool result and every quiet note it is sent. */
class ResultsModel extends FakeModel {
  readonly results: { name: string; result: Record<string, unknown> }[] = [];
  readonly notes: string[] = [];
  override async connect(cfg: RealtimeSessionConfig, onEvent: (e: RealtimeEvent) => void): Promise<RealtimeConnection> {
    const conn = await super.connect(cfg, onEvent);
    return {
      ...conn, sendToolResult: (_id: string, name: string, result: unknown) => void this.results.push({ name, result: result as Record<string, unknown> }),
      sendNote: (note: string) => void this.notes.push(note),
    };
  }
}

/** A live engine on a fresh Polar demo test call (or a buyer call), driven by buyer lines and tool calls. */
async function liveCall(o: { buyer?: boolean; modelId?: string } = {}) {
  await db.delete(rateLimits);
  const c = (await startVoiceTestConversation(db, acc, admin.id, { scenario: null, language: "en" }))!;
  const s = await createVoiceSession(db, { accountId: acc, conversationId: c.conversationId, userId: admin.id, isTest: true }, { env: SCRIPTED, engine: "guarded" });
  if (!s.ok) throw new Error(s.reason);
  if (o.buyer) await db.update(voiceSessions).set({ isTest: false }).where(eq(voiceSessions.id, s.sessionId));
  const model = new ResultsModel(o.modelId ?? "google/gemini-3.8-live");
  const logs: string[] = [];
  const log = { info: (l: string) => logs.push(l), warn: (l: string) => logs.push(l), error: (l: string) => logs.push(l) };
  const clock = new ManualClock(Date.UTC(2026, 10, 26, 10, 0, 0));
  const engine = new VoiceEngine({
    db, model, sessionId: s.sessionId, clock, send: () => undefined, log, limits: LIMITS,
    recording: { store: new MemoryRecordingStore(), reason: "test store" }, profile: GUARDED_PROFILE,
  });
  const settle = async () => { for (let i = 0; i < 6; i++) { await flushAsync(); await engine.idle(); } };
  await engine.start();
  await settle();
  const emit = (e: RealtimeEvent) => model.conns.at(-1)!.emit(e);
  // The opener turn, so the buyer's lines come after it.
  emit({ type: "agent-transcript", text: "Hi, this is Maya from Polar Demo. How do you check your fridges today?", final: true } as RealtimeEvent);
  emit({ type: "turn-done" } as RealtimeEvent);
  await settle();
  let n = 0;
  return {
    model, logs,
    async buyer(text: string) {
      // A second between lines: each line has its own time in the call.
      await clock.advance(1000, settle);
      emit({ type: "speech-started" });
      emit({ type: "buyer-transcript", text, final: true });
      await settle();
    },
    /** The agent says a line and its turn ends (no tool). */
    async agentSays(text: string) {
      emit({ type: "agent-transcript", text, final: true } as RealtimeEvent);
      emit({ type: "turn-done" } as RealtimeEvent);
      await settle();
    },
    /** The buyer's line whose transcript comes only after the agent's answer to it (OpenAI). */
    async buyerLate(text: string, answer: string) {
      await clock.advance(1000, settle);
      emit({ type: "speech-started" });
      emit({ type: "agent-transcript", text: answer, final: true } as RealtimeEvent);
      emit({ type: "turn-done" } as RealtimeEvent);
      emit({ type: "buyer-transcript", text, final: true });
      await settle();
    },
    /** OpenAI: the agent saves the price question before the buyer's line is transcribed; returns the save's result. */
    async priceAskedBeforeTranscript(text: string) {
      await clock.advance(1000, settle);
      emit({ type: "speech-started" });
      emit({ type: "tool-call", callId: `p${++n}`, name: "update_deal_state", args: { updates: [], next_step: null, objection: null, recommendation_confirmed: null, price_asked: true, asked: null } });
      await settle();
      emit({ type: "buyer-transcript", text, final: true });
      await settle();
      return model.results.filter((r) => r.name === "update_deal_state").at(-1)!.result;
    },
    /** Any tool call; returns the result the model got. */
    async tool(name: string, args: Record<string, unknown>) {
      emit({ type: "tool-call", callId: `t${++n}`, name, args });
      await settle();
      return model.results.filter((r) => r.name === name).at(-1)!.result;
    },
    async priceAsked(updates: { key: string; value: string }[] = []) {
      emit({ type: "tool-call", callId: `p${++n}`, name: "update_deal_state", args: { updates: updates.map((u) => ({ ...u, provenance: "buyer" })), next_step: null, objection: null, recommendation_confirmed: null, price_asked: true, asked: null } });
      await settle();
      return model.results.filter((r) => r.name === "update_deal_state").at(-1)!.result;
    },
    async end() {
      engine.onClientMessage({ t: "end" });
      await settle();
    },
  };
}

describe("price questions on a lean test call (lib/sales-core price_before_quote, price_asked_again)", () => {
  const MISSING = ["Number of sites", "Number of fridges and freezers"];

  it("first ask: ask for what the quote needs; the same line again is the same ask; a second ask: the unit prices (before VAT, no VAT words)", async () => {
    const k = await liveCall();
    await k.buyer("How much does it cost?");
    const first = await k.priceAsked();
    expect(first.price_question).toEqual({ asks: 1, missing: MISSING });
    expect(first.next).toEqual([PRICE_NEXT.ask(MISSING)]);
    // The stage on the result is worded for the price rules (no "no number before the quote").
    expect(String(first.stage)).not.toContain("give no number");
    expect(String(first.stage)).toContain("\nDo: as \"Price before the quote\" says: ask only what the quote still needs, or call create_quote.\n");
    expect(String(first.stage)).toContain("\nPrices: totals only from create_quote; before it, only the unit prices update_deal_state gives after a second price question.\n");
    // A second save for the same buyer line is the same question.
    expect((await k.priceAsked()).price_question).toEqual({ asks: 1, missing: MISSING });
    await k.buyer("Just tell me the price, please.");
    const second = await k.priceAsked();
    expect(second.next).toEqual([PRICE_NEXT.unitPrices(MISSING)]);
    expect(second.price_question).toEqual({
      asks: 2, missing: MISSING,
      unit_prices: {
        items: [
          // No quantity known yet: no volume price (volume_prices when_relevant, the default; plan step 5).
          { item: "wireless fridge sensor", per: "device", price: "five hundred and ninety shekels" },
          { item: "kitchen hub", per: "site", price: "six hundred and sixty shekels", fee: "ninety shekels a month" },
          { item: "installation", per: "site", price: "two hundred and fifty shekels" },
        ],
        total_built_from: "each item's unit price times how many (wireless fridge sensor: per device; kitchen hub: per site; installation: per site), plus the fees for each period",
        vat: "the prices above are before VAT; VAT 18% is added on the quote. Mention VAT only if the buyer asks about it",
      },
    });
    expect(k.logs.filter((l) => l.includes("price question #"))).toEqual([
      expect.stringMatching(/price question #1: ask for 2 missing$/), expect.stringMatching(/price question #1: ask for 2 missing$/),
      expect.stringMatching(/price question #2: unit prices$/),
    ]);
    await k.end();
  });

  it("nothing missing: say the exact price comes in a moment and make the quote", async () => {
    const k = await liveCall();
    await k.buyer("We have two sites and six fridges. What would it cost?");
    const r = await k.priceAsked([{ key: "sites", value: "2" }, { key: "fridges", value: "6" }]);
    expect(r.price_question).toEqual({ asks: 1 });
    expect(r.next).toEqual([PRICE_NEXT.quote]);
    await k.end();
  });

  it("a buyer call: no price question on the result, today's tools", async () => {
    const k = await liveCall({ buyer: true });
    await k.buyer("How much does it cost?");
    await k.buyer("Just tell me the price.");
    const r = await k.priceAsked();
    expect(r).not.toHaveProperty("price_question");
    expect(k.logs.some((l) => l.includes("price question"))).toBe(false);
    expect(k.model.conns[0].cfg.tools).toEqual(guardedTools("gemini"));
    await k.end();
  });
});

describe("price questions from the buyer's own words (lean test calls; the server counts, whatever tool the agent calls)", () => {
  const MISSING = ["Number of sites", "Number of fridges and freezers"];
  const UNIT_PRICES = expect.objectContaining({ items: expect.any(Array), vat: "the prices above are before VAT; VAT 18% is added on the quote. Mention VAT only if the buyer asks about it" });
  const counted = (logs: string[]) => logs.filter((l) => l.includes("price question"));

  it("the live call of 4 Dec: a second price question with no save gets the unit prices before VAT on the next tool result, once", async () => {
    const k = await liveCall();
    await k.buyer("How much does this cost?");
    expect((await k.priceAsked()).price_question).toEqual({ asks: 1, missing: MISSING });
    await k.agentSays("I'll give you the exact price in a moment. How many sites do you have?");
    // The buyer asks again; the agent searches the catalog and the knowledge (no update_deal_state).
    await k.buyer("I just want a rough idea of the price first. How much is it?");
    const search = await k.tool("search_catalog", { query: "sensor" });
    expect(search.price_question).toEqual({ asks: 2, missing: MISSING, unit_prices: UNIT_PRICES });
    expect(search.next).toEqual(expect.arrayContaining([PRICE_NEXT.unitPrices(MISSING)]));
    // Once per ask: the next result of the same turn does not carry it again.
    const knowledge = await k.tool("lookup_knowledge", { query: "price" });
    expect(knowledge).not.toHaveProperty("price_question");
    expect(k.model.notes).toEqual([]);
    expect(counted(k.logs)).toEqual([
      expect.stringMatching(/price question by the buyer's words \(#1\): ask for 2 missing$/),
      expect.stringMatching(/price question #1: ask for 2 missing$/),
      expect.stringMatching(/price question by the buyer's words \(#2\): unit prices$/),
      expect.stringMatching(/price question by the buyer's words \(#2\): on the search_catalog result$/),
    ]);
    await k.end();
  });

  it("a first price question with no save: the first-ask price_question rides on the next result", async () => {
    const k = await liveCall();
    await k.buyer("כמה זה עולה?");
    const r = await k.tool("lookup_knowledge", { query: "price" });
    expect(r.price_question).toEqual({ asks: 1, missing: MISSING });
    expect(r.next).toEqual(expect.arrayContaining([PRICE_NEXT.ask(MISSING)]));
    await k.end();
  });

  it("no double count: the agent's save for the same line is the same ask (words first, then the save, then words again)", async () => {
    const k = await liveCall();
    await k.buyer("What would it cost?");
    expect((await k.priceAsked()).price_question).toEqual({ asks: 1, missing: MISSING });
    // The save answered this line: the next tool of the turn has no second delivery.
    expect(await k.tool("search_catalog", { query: "sensor" })).not.toHaveProperty("price_question");
    await k.buyer("Just tell me the price, please.");
    const second = await k.priceAsked();
    expect(second.price_question).toEqual({ asks: 2, missing: MISSING, unit_prices: UNIT_PRICES });
    expect(second.next).toEqual([PRICE_NEXT.unitPrices(MISSING)]);
    expect(await k.tool("search_catalog", { query: "hub" })).not.toHaveProperty("price_question");
    expect(k.model.notes).toEqual([]);
    await k.end();
  });

  it("a line that is not a price question counts nothing (an objection, a plain mention)", async () => {
    const k = await liveCall();
    await k.buyer("That sounds too expensive.");
    await k.buyer("We already talked about the price with your colleague.");
    expect(await k.tool("search_catalog", { query: "sensor" })).not.toHaveProperty("price_question");
    expect(counted(k.logs)).toEqual([]);
    await k.end();
  });

  it("no tool at all (OpenAI): one quiet note with the facts when the agent's turn ends; never answered as a note", async () => {
    const k = await liveCall({ modelId: "openai/gpt-realtime-2.1" });
    await k.buyer("How much does this cost?");
    await k.agentSays("Happy to help with the price. How many sites do you have?");
    expect(k.model.notes).toHaveLength(1);
    expect(k.model.notes[0]).toBe(priceQuestionNote({ asks: 1, missing: MISSING }, PRICE_NEXT.ask(MISSING)));
    expect(k.model.notes[0].startsWith(PRICE_NOTE_HEAD)).toBe(true);
    // The second ask, transcribed after the answer (OpenAI's late transcript): the note goes at once, with the unit prices.
    await k.buyerLate("I just want a rough idea of the price first. How much is it?", "It depends on your setup.");
    expect(k.model.notes).toHaveLength(2);
    expect(k.model.notes[1]).toContain(`price_question: {"asks":2,"missing":["Number of sites","Number of fridges and freezers"],"unit_prices":{`);
    expect(k.model.notes[1]).toContain(`next: ${PRICE_NEXT.unitPrices(MISSING)})`);
    // Delivered once: the next tool result does not carry it again.
    expect(await k.tool("search_catalog", { query: "sensor" })).not.toHaveProperty("price_question");
    await k.end();
  });

  it("OpenAI: a save that comes before the line's late transcript and the line's own words are one ask", async () => {
    const k = await liveCall({ modelId: "openai/gpt-realtime-2.1" });
    expect((await k.priceAskedBeforeTranscript("How much does this cost?")).price_question).toEqual({ asks: 1, missing: MISSING });
    await k.agentSays("How many sites do you have?");
    expect(k.model.notes).toEqual([]);
    await k.buyer("What's the price?");
    expect((await k.tool("search_catalog", { query: "sensor" })).price_question).toEqual({ asks: 2, missing: MISSING, unit_prices: UNIT_PRICES });
    expect(counted(k.logs)).toEqual([
      expect.stringMatching(/price question #1: ask for 2 missing$/),
      expect.stringMatching(/price question by the buyer's words \(#2\): unit prices$/),
      expect.stringMatching(/price question by the buyer's words \(#2\): on the search_catalog result$/),
    ]);
    await k.end();
  });

  it("Gemini: no note mid-call; the facts wait for the next tool result before the buyer's next line", async () => {
    const k = await liveCall();
    await k.buyer("How much does this cost?");
    await k.agentSays("How many sites do you have?");
    expect(k.model.notes).toEqual([]);
    expect((await k.tool("search_catalog", { query: "sensor" })).price_question).toEqual({ asks: 1, missing: MISSING });
    // A new buyer line drops an undelivered one.
    await k.buyer("What's the price?");
    await k.buyer("Two sites.");
    expect(await k.tool("search_catalog", { query: "hub" })).not.toHaveProperty("price_question");
    await k.end();
  });

  it("knowledge with a money figure: held back from the model while a price question is open before the second ask", async () => {
    const [fact] = await db.insert(knowledgeFacts).values({ accountId: acc, topic: "Price of the sensor", statement: "The sensor is 590 ILS before VAT.", status: "approved" }).returning();
    try {
      const k = await liveCall();
      await k.buyer("How much is the sensor?");
      const first = await k.tool("lookup_knowledge", { query: "price of the sensor" });
      const facts = first.facts as { topic: string; fact: string }[];
      const sensor = facts.find((f) => f.topic === "Price of the sensor")!;
      expect(sensor.fact).toBe(`The sensor is ${PRICE_FIGURE_HELD} before VAT.`);
      expect(k.logs.some((l) => l.includes("tool lookup_knowledge: price figures held back"))).toBe(true);
      // From the second ask the figure is the seller's to give (the unit prices are released).
      await k.buyer("Just give me a rough idea of the price.");
      const second = await k.tool("lookup_knowledge", { query: "price of the sensor" });
      expect((second.facts as { topic: string; fact: string }[]).find((f) => f.topic === "Price of the sensor")!.fact).toBe("The sensor is 590 ILS before VAT.");
      await k.end();
    } finally {
      await db.delete(knowledgeFacts).where(eq(knowledgeFacts.id, fact.id));
    }
  });

  it("a buyer call: nothing counted from the buyer's words, no note, results as today", async () => {
    const k = await liveCall({ buyer: true, modelId: "openai/gpt-realtime-2.1" });
    await k.buyer("How much does this cost?");
    await k.agentSays("How many sites do you have?");
    await k.buyer("I just want a rough idea of the price first. How much is it?");
    expect(await k.tool("search_catalog", { query: "sensor" })).not.toHaveProperty("price_question");
    expect(k.model.notes).toEqual([]);
    expect(counted(k.logs)).toEqual([]);
    await k.end();
  });
});

describe("a save that gives what the quote needs points to create_quote (lean test calls; live Gemini, 4 Dec 2026)", () => {
  const QUOTE = { lines: [{ sku: "SNS-200", qty: 20 }, { sku: "GW-10", qty: 3 }, { sku: "INST-1", qty: 3 }], discount_percent: 0, offer: null, sites: 3, remove_auto_added: null, exception: null, headline: null };
  const FIT = { lines: QUOTE.lines, sites: 3 };
  const SAVE = { updates: [{ key: "sites", value: "3", provenance: "buyer" }, { key: "fridges", value: "20", provenance: "buyer" }], next_step: null, objection: null, recommendation_confirmed: null, price_asked: null, asked: null };
  const quoteNowLogs = (logs: string[]) => logs.filter((l) => l.includes("nothing missing for the quote the buyer waits for"));
  const quotes = (logs: string[]) => logs.filter((l) => /tool create_quote (ok|refused)/.test(l));

  /** The live call: the price asked twice (no save the second time), then the numbers, the tools one after another. */
  async function theLiveCall(o: { buyer?: boolean } = {}) {
    const k = await liveCall(o);
    await k.buyer("How much does this cost?");
    await k.priceAsked();
    await k.agentSays("I'll give you the exact price in a moment. How many sites do you have?");
    await k.buyer("I just want a rough idea of the price first. How much is it?");
    await k.tool("search_catalog", { query: "sensor" });
    await k.agentSays("It depends on the number of sites and fridges. How many do you have?");
    await k.buyer("Okay, we have three sites and about twenty fridges in total.");
    // Each its own batch (not one tick): the batch reorder does not apply.
    const fit = await k.tool("check_fit", FIT);
    const refused = await k.tool("create_quote", QUOTE);
    const saved = await k.tool("update_deal_state", SAVE);
    return { k, fit, refused, saved };
  }

  it("create_quote refused for the before-quote fields, then the save that gives them: the save's next is create_quote again", async () => {
    const { k, refused, saved } = await theLiveCall();
    expect(refused.rule).toBe("Before-quote fields missing");
    expect(saved.still_needed_before_quote).toEqual([]);
    expect(saved.next).toEqual([PRICE_NEXT.quoteAgain]);
    expect(saved).not.toHaveProperty("price_question");
    expect(quoteNowLogs(k.logs)).toEqual([expect.stringMatching(/next is create_quote again$/)]);
    // The engine makes no quote by itself: one create_quote so far (refused); the model's next one is made.
    expect(quotes(k.logs)).toEqual([expect.stringMatching(/tool create_quote refused/)]);
    const made = await k.tool("create_quote", QUOTE);
    expect(made.ok).not.toBe(false);
    expect(quotes(k.logs)).toEqual([expect.stringMatching(/tool create_quote refused/), expect.stringMatching(/tool create_quote ok/)]);
    // With a quote made, a later save points nowhere new.
    await k.buyer("Great, and the installation is included?");
    expect(await k.tool("update_deal_state", SAVE)).not.toHaveProperty("next");
    expect(quoteNowLogs(k.logs)).toHaveLength(1);
    await k.end();
  });

  it("the result contract on (as live): the quote step first in the save's next", async () => {
    leanSwitch.contract = true;
    const { k, saved } = await theLiveCall();
    expect(saved.next).toEqual([PRICE_NEXT.quoteAgain, CONTINUE]);
    expect((saved.facts as Record<string, unknown>).still_needed_before_quote).toEqual([]);
    await k.end();
  });

  it("the price asked earlier, nothing missing after a save (no refused quote): the save's next is the price question's quote step", async () => {
    const k = await liveCall();
    await k.buyer("How much does this cost?");
    await k.priceAsked();
    await k.agentSays("How many sites and fridges do you have?");
    await k.buyer("We have two sites and six fridges.");
    await k.tool("check_fit", { lines: [{ sku: "SNS-200", qty: 6 }, { sku: "GW-10", qty: 2 }], sites: 2 });
    const saved = await k.tool("update_deal_state", { ...SAVE, updates: [{ key: "sites", value: "2", provenance: "buyer" }, { key: "fridges", value: "6", provenance: "buyer" }] });
    expect(saved.next).toEqual([PRICE_NEXT.quote]);
    expect(quoteNowLogs(k.logs)).toEqual([expect.stringMatching(/next is create_quote$/)]);
    await k.end();
  });

  it("the buyer asks the price and gives the numbers in one line, no price save: the price question rides with the quote as its next", async () => {
    const k = await liveCall();
    await k.buyer("We have two sites and six fridges. How much would it cost?");
    const saved = await k.tool("update_deal_state", { ...SAVE, updates: [{ key: "sites", value: "2", provenance: "buyer" }, { key: "fridges", value: "6", provenance: "buyer" }] });
    expect(saved.price_question).toEqual({ asks: 1 });
    expect(saved.next).toEqual([PRICE_NEXT.quote]);
    await k.end();
  });

  it("something still missing, or no price asked and no refused quote: no quote step on the save", async () => {
    const k = await liveCall();
    await k.buyer("How much does this cost?");
    await k.priceAsked();
    await k.agentSays("How many sites do you have?");
    await k.buyer("Three sites.");
    const partial = await k.tool("update_deal_state", { ...SAVE, updates: [{ key: "sites", value: "3", provenance: "buyer" }] });
    expect(partial.still_needed_before_quote).toEqual(["Number of fridges and freezers"]);
    expect(partial).not.toHaveProperty("next");
    await k.end();
    const quiet = await liveCall();
    await quiet.buyer("We have three sites and twenty fridges.");
    expect(await quiet.tool("update_deal_state", SAVE)).not.toHaveProperty("next");
    expect(quoteNowLogs(quiet.logs)).toEqual([]);
    await quiet.end();
  });

  it("a buyer call: the same sequence, results as today (no quote step, nothing counted)", async () => {
    const { k, saved } = await theLiveCall({ buyer: true });
    expect(saved).not.toHaveProperty("next");
    expect(saved).not.toHaveProperty("price_question");
    expect(quoteNowLogs(k.logs)).toEqual([]);
    await k.end();
  });
});

describe("the lean call's tools (voice side only)", () => {
  it("call wording on a lean test call; create_quote has no `assumed`, hand_off_to_human no suggested_reply; the rest as today", async () => {
    const k = await liveCall();
    const tools = k.model.conns[0].cfg.tools;
    const today = [...guardedTools("gemini"), ...realtimeTools("gemini", [SWITCH_LANGUAGE_TOOL])];
    expect(tools.map((x) => x.name)).toEqual(today.map((x) => x.name));
    for (const tool of tools) {
      const o = LEAN_TOOL_OVERRIDES[tool.name];
      const before = today.find((x) => x.name === tool.name)!;
      if (!o) {
        expect(tool, tool.name).toEqual(before);
        continue;
      }
      expect(tool.description, tool.name).toBe(o.description ?? before.description);
    }
    const params = (name: string) => tools.find((x) => x.name === name)!.parameters as { properties: Record<string, { description?: string }>; required?: string[] };
    expect(params("create_quote").properties).not.toHaveProperty("assumed");
    expect(params("create_quote").required).not.toContain("assumed");
    expect(params("hand_off_to_human").properties).not.toHaveProperty("suggested_reply");
    expect(params("hand_off_to_human").required).toEqual(["reason", "summary"]);
    expect(params("update_deal_state").properties.price_asked.description).toBe(LEAN_TOOL_OVERRIDES.update_deal_state.params!.price_asked);
    // No chat wording left in the overridden descriptions.
    for (const name of Object.keys(LEAN_TOOL_OVERRIDES)) {
      const d = tools.find((x) => x.name === name)!.description;
      for (const chat of ["in the chat (", "in chat", "say the total once and do not read out the lines", "assumption", "prices: not shown", "suggested"]) expect(d, `${name}: ${chat}`).not.toContain(chat);
    }
    await k.end();
  });
});

describe("leanStage and leanPlays (pure)", () => {
  it("words the stage for the price rules, and drops the quote on an assumption", () => {
    const block = [
      "## Stage now: 4 Quote and close",
      "Do: ask once more for Number of sites, in different words; then quote on an assumption for Number of fridges and freezers (create_quote with assumed) and say it in the close, e.g. \"I've quoted for <the value you assumed>; tell me if that's different\". As soon as nothing is left to ask, call create_quote. Never hold the quote back for a question the buyer skipped twice.",
      "Asked and not answered: Number of fridges and freezers (asked twice; needed for the quote: do not ask again; quote on a stated assumption).",
      "Prices: only from create_quote. State no price and no total before the quote is made.",
    ].join("\n");
    expect(leanStage(block)).toBe([
      "## Stage now: 4 Quote and close",
      "Do: ask once more for Number of sites, in different words; then do not ask again for Number of fridges and freezers. As soon as nothing is left to ask, call create_quote.",
      "Asked and not answered: Number of fridges and freezers (asked twice; needed for the quote: do not ask again).",
      "Prices: totals only from create_quote; before it, only the unit prices update_deal_state gives after a second price question.",
    ].join("\n"));
    // Nothing to swap: as it is.
    expect(leanStage("## Stage now: 6 After\nDo: thank them.")).toBe("## Stage now: 6 After\nDo: thank them.");
  });

  it("leanPlays keeps a sale play's line only with the seller's own words under it (never the price play's), and right_size", () => {
    const v2 = [
      "## Three situations", "x", "", "## Sales plays", "The situations a sale meets.",
      "- Finding the real need: You do not yet know enough to recommend one set.",
      "  This seller's facts: Ask about cold rooms.",
      "- Fitting the solution: You know enough to recommend.",
      "- Price asked early: The buyer asks the price before you have recommended a set.",
      "  This seller's facts: A sensor is 590 ILS.",
      "- Buyer wants more or less than they need: The buyer asks for a quantity. Say honestly what is enough.",
      "- \"Too expensive\": The buyer says the price is too high.",
    ].join("\n");
    expect(leanPlays(v2).text).toBe([
      "## Three situations", "x", "", LEAN_PLAYS_HEAD,
      "- Finding the real need: You do not yet know enough to recommend one set.",
      "  This seller's facts: Ask about cold rooms.",
      "- Buyer wants more or less than they need: The buyer asks for a quantity. Say honestly what is enough.",
    ].join("\n"));
    // Nothing left: no section.
    expect(leanPlays("## A\nx\n\n## Sales plays\nhead\n- Fitting the solution: You know enough to recommend.").text).toBe("## A\nx");
  });

  it("a text without the sales plays, or without the V2 parts, says what it did not find", () => {
    expect(leanPlays("## Principles\n- x")).toEqual({ text: "## Principles\n- x", found: false });
    const r = leanCallInstructions("You are X.", "no stage");
    expect(r.missing).toEqual(expect.arrayContaining(["## Sales plays", "## Seller playbook", "## Stage now", "- Language: this call is in"]));
  });
});
