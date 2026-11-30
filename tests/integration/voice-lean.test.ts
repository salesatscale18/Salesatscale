/**
 * Lean voice test calls (lib/voice-guarded/lean.ts; owner-approved, 30 Nov 2026), on the Polar demo seed with the
 * guarded engine, PGlite and a fake realtime model. No paid call. A voice test call started on the lean prompt by a
 * super admin speaks from the V2 stable prompt plus the call's own parts; any other call keeps today's instructions.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { and, eq } from "drizzle-orm";
import { agentVersions, conversations, leadEvents, leads, rateLimits, sellerAccounts, users, voiceSessions, type User } from "@/db/schema";
import { VoiceEngine, type VoiceLimits } from "@/lib/voice/engine";
import { flushAsync, ManualClock, type RealtimeConnection, type RealtimeEvent, type RealtimeModel, type RealtimeSessionConfig } from "@/lib/voice/realtime";
import { createVoiceSession, markVoicePromptV2, startVoiceTestConversation } from "@/lib/voice/service";
import { MemoryRecordingStore } from "@/lib/voice/recording";
import { RECORDING_ASKED_ONLY, recordedCallRule } from "@/lib/voice/recording-settings";
import { GUARDED_PROFILE } from "@/lib/voice-guarded/profile";
import { loadGuardedInstructions } from "@/lib/voice-guarded/instructions";
import { LEAN_KEPT_LINES, LEAN_MUST_HOLD, LEAN_V2_SWAPS, LEAN_VOICE_HEAD, loadCallInstructions } from "@/lib/voice-guarded/lean";
import { PROMPT_V2_EVENT } from "@/lib/agent/v2/switch";
import { voiceLeanFor } from "@/lib/voice/settings";
import { createTestDb, type TestDb } from "../helpers/db";

const SCRIPTED = { VOICE_REALTIME: "scripted" };
const LIMITS: VoiceLimits = { standbyAfterQuietMs: 600_000, env: {} };
const DUMP = process.env.VOICE_LEAN_DUMP;
/** The Polar demo lean test call (Gemini, recorded, fresh): ~17.9k chars (today: ~32.9k); see the report for the 12k target. */
const LEAN_MAX_CHARS = 18_500;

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
  it("voiceLeanFor: a test call with the marker; a buyer call never while the constant is off", () => {
    expect(voiceLeanFor(true, true)).toBe(true);
    expect(voiceLeanFor(true, false)).toBe(false);
    expect(voiceLeanFor(false, true)).toBe(false);
    expect(voiceLeanFor(false, false)).toBe(false);
    expect(voiceLeanFor(false, false, true)).toBe(true);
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
    expect(text).toContain("Language: speak English, the call's language.");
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
    for (const start of LEAN_KEPT_LINES) expect(ctx.instructions, start).toContain(`\n${start}`);
    expect(LEAN_V2_SWAPS.length).toBeGreaterThan(0);
    // The recording answer, marked as the reply to a buyer's question only (the free notice's ask, test calls).
    expect(ctx.instructions).toContain(`\n${recordedCallRule({ askedOnly: true })}\n`);
  });

  it("an unrecorded call has no recording rule; the rest holds", async () => {
    const c = await startVoiceTestConversation(db, acc, admin.id, { language: "en", promptV2: true });
    const ctx = await loadCallInstructions(db, await inputs(c!.conversationId), { isTest: true, recorded: false });
    expect(ctx.lean?.missing).toEqual([]);
    expect(ctx.instructions).not.toContain("whether this call is recorded");
  });
});

describe("other calls keep today's instructions", () => {
  it("a test call without the marker: exactly today's (no lean log)", async () => {
    const k = await call();
    expect(leanLogs(k.logs)).toEqual([]);
    expect(k.instructions).toContain("## How the conversation runs");
    const a = await inputs(k.conversationId);
    const opts = { isTest: true, recorded: true, modelId: "google/gemini-3.8-live" };
    expect(await loadCallInstructions(db, a, opts)).toEqual(await loadGuardedInstructions(db, a, opts));
  });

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

  it("a non-super-admin's promptV2 request runs today's instructions", async () => {
    const k = await call({ promptV2: true, by: seller });
    expect(k.promptV2).toBe(false);
    expect(leanLogs(k.logs)).toEqual([]);
  });
});

describe("dump for review", () => {
  it("writes the Polar demo test call's lean and current instructions", async () => {
    const lean = await call({ promptV2: true });
    const current = await call();
    if (!DUMP) return;
    mkdirSync(DUMP, { recursive: true });
    writeFileSync(`${DUMP}/instructions-voice-lean.txt`, lean.instructions);
    writeFileSync(`${DUMP}/instructions-voice-current.txt`, current.instructions);
    expect(lean.instructions.length).toBeLessThan(current.instructions.length);
  });
});
