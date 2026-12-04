/**
 * Sales profiles, step 1 (lib/voice/sales-profile.ts): on the Polar demo seed with the guarded engine, PGlite and a fake
 * realtime model. No paid call. A profile adds ONE "## How you sound" block to a voice TEST call's lean instructions and
 * nothing else; Default (no profile) and every buyer call keep today's instructions byte for byte; every must-hold rule
 * stays; the call's log and session snapshot name the profile that ran ("This call" card).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agentVersions, conversations, leads, rateLimits, sellerAccounts, users, voiceSessions, type User } from "@/db/schema";
import { VoiceEngine, type VoiceLimits } from "@/lib/voice/engine";
import { flushAsync, ManualClock, type RealtimeConnection, type RealtimeEvent, type RealtimeModel, type RealtimeSessionConfig } from "@/lib/voice/realtime";
import { createVoiceSession, startVoiceTestConversation, voiceSessionSummary } from "@/lib/voice/service";
import { MemoryRecordingStore } from "@/lib/voice/recording";
import { GUARDED_PROFILE } from "@/lib/voice-guarded/profile";
import { loadGuardedInstructions } from "@/lib/voice-guarded/instructions";
import { LEAN_MUST_HOLD, LEAN_VOICE_HEAD, loadCallInstructions } from "@/lib/voice-guarded/lean";
import { SALES_PROFILE_HEAD, SALES_PROFILE_IDS, salesProfileBlock, type SalesProfileId } from "@/lib/voice/sales-profile";
import { paceInstruction, type VoiceSettings } from "@/lib/voice/settings";
import { createTestDb, type TestDb } from "../helpers/db";

// Buyer-call assertions in this file pin the ROLLBACK (the 4 Dec 2026 buyer switches off, tests/helpers/buyer-switches.ts):
// flipping VOICE_LEAN_PROMPT_FOR_BUYER_CALLS and CALL_WIRING_V2_FOR_BUYER_CALLS back restores them. Buyer calls with the
// switches on run exactly as test calls: voice-lean-buyers.test.ts.
vi.mock("@/lib/voice/settings", async (importOriginal) => (await import("../helpers/buyer-switches")).buyerSwitchesOff(await importOriginal<typeof import("@/lib/voice/settings")>()));

const SCRIPTED = { VOICE_REALTIME: "scripted" };
const LIMITS: VoiceLimits = { standbyAfterQuietMs: 600_000, env: {} };
const NOW = new Date(Date.UTC(2026, 10, 26, 10, 0, 0));

class FakeModel implements RealtimeModel {
  readonly conns: { cfg: RealtimeSessionConfig; emit: (e: RealtimeEvent) => void }[] = [];
  readonly mode = "scripted" as const;
  constructor(readonly modelId: string) {}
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
let acc: string;
let conversationId: string;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [admin] = await db.insert(users).values({ clerkId: "c_profile", email: "profile@platform.test", role: "super_admin" }).returning();
  const { createDemoAccount } = await import("@/lib/demo/seed");
  const a = await createDemoAccount(db, admin, { name: "Polar Demo", ownerEmail: "owner-profile@platform.test", now: new Date(Date.UTC(2026, 10, 26, 8, 0, 0)) });
  if (!a.ok) throw new Error("refused");
  acc = a.summary.accountId;
  conversationId = (await startVoiceTestConversation(db, acc, admin.id, { scenario: null, language: "en" }))!.conversationId;
}, 180_000);
afterAll(async () => t.close());

/** The loader's inputs for the conversation, with the version's voice settings replaced by `settings`. */
async function inputs(settings: VoiceSettings | null) {
  const [conv] = await db.select().from(conversations).where(eq(conversations.id, conversationId));
  const [lead] = await db.select().from(leads).where(eq(leads.id, conv.leadId));
  const [account] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, acc));
  const [version] = await db.select().from(agentVersions).where(eq(agentVersions.id, conv.agentVersionId));
  return { account, version: { ...version, voiceSettings: settings }, conv, lead, deal: null, now: NOW };
}

const OPTS = { isTest: true, recorded: true, modelId: "google/gemini-3.8-live", naturalVoice: true };

describe("Default (no profile): today's instructions, byte for byte", () => {
  it("no key, an empty settings object and an unknown stored value give the same text, with no profile block", async () => {
    const none = await loadCallInstructions(db, await inputs(null), OPTS);
    expect(none.salesProfile).toBeUndefined();
    expect(none.instructions).not.toContain(SALES_PROFILE_HEAD);
    expect(none.instructions).not.toContain("Sales profile:");
    expect((await loadCallInstructions(db, await inputs({}), OPTS)).instructions).toBe(none.instructions);
    expect((await loadCallInstructions(db, await inputs({ salesProfile: "pushy" as never }), OPTS)).instructions).toBe(none.instructions);
    expect(none.lean).toEqual({ chars: none.instructions.length, missing: [] });
  });
});

describe("each profile on a test call", () => {
  for (const id of SALES_PROFILE_IDS) {
    it(`${id}: one "How you sound" block after the voice block; every must-hold rule stays; nothing else changes`, async () => {
      const base = await loadCallInstructions(db, await inputs({}), OPTS);
      const ctx = await loadCallInstructions(db, await inputs({ salesProfile: id }), OPTS);
      const text = ctx.instructions;
      const block = salesProfileBlock(id);
      expect(ctx.salesProfile).toBe(id);
      expect(ctx.lean).toEqual({ chars: text.length, missing: [] });
      // Exactly the block added, once, between the voice block and the seller playbook.
      expect(text.split(SALES_PROFILE_HEAD).length - 1).toBe(1);
      expect(text.replace(`\n\n${block}`, "")).toBe(base.instructions);
      const at = text.indexOf(`\n${SALES_PROFILE_HEAD}\n`);
      expect(at).toBeGreaterThan(text.indexOf(`\n${LEAN_VOICE_HEAD}\n`));
      expect(text.indexOf("\n## Seller playbook")).toBeGreaterThan(at);
      for (const [marker, words] of Object.entries(LEAN_MUST_HOLD)) expect(text.includes(words), `must-hold rule missing: ${marker}`).toBe(true);
    });
  }

  it("with the pace the panel sets: the block and the existing pace line, nothing else", async () => {
    const base = await loadCallInstructions(db, await inputs({}), OPTS);
    const ctx = await loadCallInstructions(db, await inputs({ salesProfile: "calm_expert", pace: "slower" }), OPTS);
    const line = paceInstruction("slower");
    expect(ctx.instructions.split(line).length - 1).toBe(1);
    expect(ctx.instructions.replace(`\n\n${salesProfileBlock("calm_expert")}`, "").replace(`\n${line}`, "")).toBe(base.instructions);
  });

  it("a GPT-Realtime test call: the block lands after the voice block too (the tool rules stay first)", async () => {
    const o = { ...OPTS, modelId: "openai/gpt-realtime-mini" };
    const base = await loadCallInstructions(db, await inputs({}), o);
    const ctx = await loadCallInstructions(db, await inputs({ salesProfile: "closer" }), o);
    expect(ctx.instructions.startsWith("## Tool rules (read these first)\n")).toBe(true);
    expect(ctx.instructions.replace(`\n\n${salesProfileBlock("closer")}`, "")).toBe(base.instructions);
  });
});

describe("buyer calls keep today's instructions", () => {
  it("a version with a stored profile: a buyer call's instructions are exactly today's", async () => {
    const o = { ...OPTS, isTest: false, naturalVoice: false };
    const ctx = await loadCallInstructions(db, await inputs({ salesProfile: "energetic" }), o);
    expect(ctx).toEqual(await loadGuardedInstructions(db, await inputs({ salesProfile: "energetic" }), o));
    expect(ctx).toEqual(await loadCallInstructions(db, await inputs({}), o));
    expect(ctx.instructions).not.toContain(SALES_PROFILE_HEAD);
  });
});

/** A call through the engine with the draft's voice settings set to `settings`. */
async function engineCall(settings: VoiceSettings, buyer = false) {
  const [conv] = await db.select().from(conversations).where(eq(conversations.id, conversationId));
  await db.update(agentVersions).set({ voiceSettings: settings }).where(eq(agentVersions.id, conv.agentVersionId));
  await db.delete(rateLimits);
  const c = (await startVoiceTestConversation(db, acc, admin.id, { scenario: null, language: "en" }))!;
  const s = await createVoiceSession(db, { accountId: acc, conversationId: c.conversationId, userId: admin.id, isTest: true }, { env: SCRIPTED, engine: "guarded" });
  if (!s.ok) throw new Error(s.reason);
  if (buyer) await db.update(voiceSessions).set({ isTest: false }).where(eq(voiceSessions.id, s.sessionId));
  const model = new FakeModel("google/gemini-3.8-live");
  const logs: string[] = [];
  const log = { info: (l: string) => logs.push(l), warn: (l: string) => logs.push(l), error: (l: string) => logs.push(l) };
  const engine = new VoiceEngine({
    db, model, sessionId: s.sessionId, clock: new ManualClock(NOW.getTime()), send: () => undefined, log, limits: LIMITS,
    recording: { store: new MemoryRecordingStore(), reason: "test store" }, profile: GUARDED_PROFILE,
  });
  await engine.start();
  for (let i = 0; i < 4; i++) { await flushAsync(); await engine.idle(); }
  const instructions = model.conns.at(-1)!.cfg.instructions;
  engine.onClientMessage({ t: "end" });
  for (let i = 0; i < 4; i++) { await flushAsync(); await engine.idle(); }
  const [row] = await db.select().from(voiceSessions).where(eq(voiceSessions.id, s.sessionId));
  return { conversationId: c.conversationId, instructions, logs, settings: row.settings as Record<string, unknown> | null };
}

const profileLogs = (logs: string[]) => logs.filter((l) => l.includes("sales profile:"));

describe("the call names the profile that ran (log and This call card)", () => {
  it("a test call: one log line at the start, the session snapshot and the card's summary", async () => {
    const k = await engineCall({ salesProfile: "closer" as SalesProfileId });
    expect(k.instructions).toContain(`\n\n${salesProfileBlock("closer")}\n\n## Seller playbook`);
    expect(profileLogs(k.logs)).toEqual([expect.stringMatching(/sales profile: Confident closer \(closer\)$/)]);
    expect(k.settings?.salesProfile).toBe("closer");
    expect((await voiceSessionSummary(db, acc, k.conversationId))?.voiceUsed.salesProfile).toBe("closer");
  });

  it("Default: no log line, no snapshot key, no card row", async () => {
    const k = await engineCall({});
    expect(profileLogs(k.logs)).toEqual([]);
    expect(k.settings && "salesProfile" in k.settings).toBe(false);
    expect((await voiceSessionSummary(db, acc, k.conversationId))?.voiceUsed.salesProfile).toBeUndefined();
  });

  it("a buyer call on a version with a profile: not applied, not logged, not in the snapshot", async () => {
    const k = await engineCall({ salesProfile: "energetic" }, true);
    expect(k.instructions).not.toContain(SALES_PROFILE_HEAD);
    expect(profileLogs(k.logs)).toEqual([]);
    expect(k.settings && "salesProfile" in k.settings).toBe(false);
  });
});
