/**
 * WP5: the realtime voice engine writes one trace record per stored agent line (lib/trace/call.ts newCallTrace, wired
 * in lib/voice/engine.ts): the opening on the first line, the instructions' prompt code, the turn's tools, the step
 * last sent to the model and the guards fired since the line before. Buyer lines get none; tools with no words at the
 * end of a call go into the earlier line's record; a broken trace leaves the call's lines exactly as they are.
 * Polar demo seed, the guarded engine on a lean test call, PGlite and a fake realtime model: no paid call.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { messages, rateLimits, toolCalls, users, voiceSessions, type User } from "@/db/schema";
import { VoiceEngine } from "@/lib/voice/engine";
import { flushAsync, ManualClock } from "@/lib/voice/realtime";
import { createVoiceSession, startVoiceTestConversation } from "@/lib/voice/service";
import { MemoryRecordingStore } from "@/lib/voice/recording";
import { GUARDED_PROFILE } from "@/lib/voice-guarded/profile";
import { callStepsOf } from "@/lib/voice/call-steps";
import { stepOfStageText } from "@/lib/voice/trace-step";
import { newCallTrace, GUARD_CODE } from "@/lib/trace/call";
import { openingOf } from "@/lib/trace/build";
import { turnRecordsOf, writeTurnRecord, type TraceRecorder } from "@/lib/trace/store";
import type { TurnRecord } from "@/lib/trace/types";
import { createTestDb, type TestDb } from "../helpers/db";
import { liveVersion, PARITY_LIMITS, PARITY_NOW, ParityModel } from "../helpers/voice-parity";

const MODEL = "google/gemini-3.8-live";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: User;
let acc: string;
let version: Awaited<ReturnType<typeof liveVersion>>;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [admin] = await db.insert(users).values({ clerkId: "c_vlt", email: "vlt@platform.test", role: "super_admin" }).returning();
  const { createDemoAccount } = await import("@/lib/demo/seed");
  const a = await createDemoAccount(db, admin, { name: "Polar Demo", ownerEmail: "owner-vlt@platform.test", now: new Date(Date.UTC(2026, 10, 26, 8, 0, 0)) });
  if (!a.ok) throw new Error("refused");
  acc = a.summary.accountId;
  version = await liveVersion(db, acc);
}, 180_000);
afterAll(async () => t.close());

type TraceOpts = NonNullable<ConstructorParameters<typeof VoiceEngine>[0]["trace"]>;

/** A lean test call on the live version; `continuing`: the conversation already has an agent message. */
async function call(o: { trace?: TraceOpts; continuing?: boolean } = {}) {
  await db.delete(rateLimits);
  const c = (await startVoiceTestConversation(db, acc, admin.id, { scenario: null, language: "en", versionId: version.id }))!;
  if (o.continuing) {
    await db.insert(messages).values({ accountId: acc, conversationId: c.conversationId, actor: "agent", body: "Hi, which sites do you need covered?", language: "en", agentVersionId: version.id });
  }
  const s = await createVoiceSession(db, { accountId: acc, conversationId: c.conversationId, userId: admin.id, isTest: true }, { env: { VOICE_REALTIME: "scripted" }, engine: "guarded" });
  if (!s.ok) throw new Error(s.reason);
  const clock = new ManualClock(PARITY_NOW);
  const model = new ParityModel(MODEL, "scripted");
  const logs: string[] = [];
  const log = { info: (l: string) => logs.push(l), warn: (l: string) => logs.push(l), error: (l: string) => logs.push(l) };
  // The trace's writes, held so the test can wait for them (the host's waitUntil in production).
  const pending: Promise<unknown>[] = [];
  const engine = new VoiceEngine({
    db, model, sessionId: s.sessionId, clock, send: () => undefined, log, limits: PARITY_LIMITS,
    recording: { store: new MemoryRecordingStore(), reason: "test store" }, profile: GUARDED_PROFILE,
    trace: { waitUntil: (p) => void pending.push(p), ...o.trace },
  });
  const settle = async () => { for (let i = 0; i < 4; i++) { await flushAsync(); await engine.idle(); } };
  const run = (ms: number) => clock.advance(ms, settle);
  await engine.start();
  await settle();
  engine.onClientMessage({ t: "ready" } as never);
  await settle();
  const conn = () => model.conns.at(-1)!;
  let n = 0;
  return {
    conversationId: c.conversationId, sessionId: s.sessionId, model, logs, conn,
    buyerSays: async (text: string) => {
      conn().emit({ type: "speech-started" });
      conn().emit({ type: "buyer-transcript", text, final: true });
      await run(50);
    },
    agentSays: async (text: string) => {
      conn().emit({ type: "response-started" });
      conn().emit({ type: "agent-transcript", text, final: true });
      conn().emit({ type: "turn-done" });
      await run(300);
    },
    tool: async (name: string, args: unknown) => {
      const callId = `c${++n}`;
      conn().emit({ type: "tool-call", callId, name, args });
      await run(300);
      return conn().results.filter((r) => r.id === callId).at(-1)?.result;
    },
    end: async () => {
      engine.onClientMessage({ t: "end" });
      await settle();
    },
    /** Every trace write started so far, settled. */
    written: async () => {
      for (let i = 0; i < 5; i++) {
        await Promise.all(pending);
        await flushAsync();
      }
    },
  };
}

const lines = async (conversationId: string) =>
  db.select({ id: messages.id, actor: messages.actor, body: messages.body }).from(messages)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.accountId, acc))).orderBy(asc(messages.createdAt));
const records = async (conversationId: string) => turnRecordsOf(db, acc, conversationId);
const recordOf = async (conversationId: string, messageId: string): Promise<TurnRecord | undefined> =>
  (await records(conversationId)).find((r) => r.messageId === messageId)?.record;

const FIRST = "Hi, I'm Maya, the automated assistant of Polar. How many sites do you need monitored?";
const SAVE = { updates: [{ key: "sites", value: "2" }], next_step: null, objection: null, recommendation_confirmed: null, price_asked: null, asked: null };

describe("the per-line trace of a realtime call (WP5)", () => {
  it("one record per stored agent line, none for the buyer's; the opening, the prompt code, the tools and the step sent", async () => {
    const c = await call();
    await c.agentSays(FIRST);
    await c.buyerSays("Two sites, in Haifa and Tel Aviv.");
    const saved = await c.tool("update_deal_state", SAVE);
    expect(saved).toBeTruthy();
    await c.agentSays("Got it, two sites. What do you keep in your fridges?");
    await c.end();
    await c.written();

    const rows = await lines(c.conversationId);
    const agent = rows.filter((r) => r.actor === "agent");
    const buyer = rows.filter((r) => r.actor === "buyer");
    expect(agent.map((r) => r.body)).toEqual([FIRST, "Got it, two sites. What do you keep in your fridges?"]);
    expect(buyer).toHaveLength(1);
    const recs = await records(c.conversationId);
    expect(recs.map((r) => r.messageId).sort()).toEqual(agent.map((r) => r.id).sort());
    for (const r of recs) {
      expect(r.record.channel).toBe("call");
      expect(r.record.kind).toBe("reply");
      expect(r.record.governed.promptCode).toBe("call-lean");
      expect(r.record.governed.agentVersionId).toBe(version.id);
      expect(r.record.model.id).toBe(MODEL);
    }
    const first = (await recordOf(c.conversationId, agent[0].id))!;
    const second = (await recordOf(c.conversationId, agent[1].id))!;
    // The first line carries the opening: a fresh call's welcome, its required question the written opener's.
    const expected = openingOf("playbook", version.playbook.opener, "en").expected!;
    expect(first.parts.opening).toEqual({ source: "welcome_prompt", expected, language: "en" });
    expect(c.model.conns[0].responses[0]).toContain(expected);
    expect(second.parts.opening).toBeNull();
    // The instructions as sent: their hash is the record's stable hash, their stage the first line's step.
    const instructions = c.model.conns[0].cfg.instructions;
    expect(instructions).toContain("## Stage now: ");
    const steps = callStepsOf(version.playbook);
    expect(first.step).toEqual(stepOfStageText(instructions, steps));
    expect(first.step).toMatchObject({ number: expect.any(Number), label: expect.any(String) });
    expect(first.governed.stableHash).toMatch(/^[0-9a-f]{64}$/);
    // The line after the tool call: the tool, and the step of the stage block its result carried to the model.
    const [stored] = await db.select().from(toolCalls).where(and(eq(toolCalls.messageId, agent[1].id), eq(toolCalls.accountId, acc)));
    expect(stored.name).toBe("update_deal_state");
    expect(typeof stored.result.stage).toBe("string");
    expect(second.step).toEqual(stepOfStageText(String(stored.result.stage), steps, { anchored: true, missing: stored.result.still_needed_before_quote as unknown[] }));
    expect(second.step?.missingForQuote).toEqual(stored.result.still_needed_before_quote);
    expect(first.guards.filter((g) => g.kind === "voice").map((g) => g.code)).toContain("opener.protected");
    // The first line did not say the recording notice: the engine asked for it after that line (a guard of the next).
    expect(second.guards).toEqual([{ kind: "voice", code: "recording_notice.asked" }]);
  });

  it("tools with no words at the end of the call go into the earlier line's record, not a new one", async () => {
    const c = await call();
    await c.agentSays(FIRST);
    await c.buyerSays("Two sites.");
    await c.agentSays("Thanks. What do you keep cold?");
    await c.written();
    // No words, then the call ends: the tool's row goes with the last line (the late-tools branch).
    await c.tool("send_order_form", { quote: "T-1" });
    await c.end();
    await c.written();
    const agent = (await lines(c.conversationId)).filter((r) => r.actor === "agent");
    expect(agent).toHaveLength(2);
    const recs = await records(c.conversationId);
    expect(recs).toHaveLength(2);
    const [late] = await db.select().from(toolCalls).where(and(eq(toolCalls.messageId, agent[1].id), eq(toolCalls.accountId, acc)));
    expect(late.name).toBe("send_order_form");
    expect(late.outcome).not.toBe("ok");
    const last = (await recordOf(c.conversationId, agent[1].id))!;
    expect(last.guards).toEqual(expect.arrayContaining([expect.objectContaining({ kind: late.outcome === "refused" ? "tool_refused" : "tool_failed", tool: "send_order_form" })]));
  });

  it("a guard fired during the call appears on the next line's record with its code (never words)", async () => {
    const c = await call();
    await c.agentSays(FIRST);
    await c.buyerSays("Two sites.");
    // The order form before the buyer agreed to it: held by the engine (order_form.not_agreed).
    await c.tool("send_order_form", { quote: "T-1" });
    await c.agentSays("Before the form, let us get your quote ready. How many fridges per site?");
    await c.end();
    await c.written();
    const agent = (await lines(c.conversationId)).filter((r) => r.actor === "agent");
    const rec = (await recordOf(c.conversationId, agent[1].id))!;
    const voice = rec.guards.filter((g) => g.kind === "voice");
    expect(voice.map((g) => g.code)).toContain("order_form.not_agreed");
    expect(voice.every((g) => GUARD_CODE.test(g.code!) && (g.detail === undefined || GUARD_CODE.test(g.detail)))).toBe(true);
    // Only on that line: the first line's record does not have it.
    const first = (await recordOf(c.conversationId, agent[0].id))!;
    expect(first.guards.map((g) => g.code)).not.toContain("order_form.not_agreed");
  });

  it("a continuing call (the pick-up line): continuing, no expected question", async () => {
    const c = await call({ continuing: true });
    await c.agentSays("Picking up from the chat: which sites do you need covered?");
    await c.end();
    await c.written();
    const agent = (await lines(c.conversationId)).filter((r) => r.actor === "agent");
    // The chat's own message (no record: not written by this call) and the call's pick-up line.
    expect(agent).toHaveLength(2);
    const recs = await records(c.conversationId);
    expect(recs.map((r) => r.messageId)).toEqual([agent[1].id]);
    expect(recs[0].record.parts.opening).toEqual({ source: "continuing", language: "en" });
  });

  it("a trace that throws or rejects: the call's lines, tool calls and what the model got are exactly as without a trace", async () => {
    const script = async (trace: TraceOpts) => {
      const c = await call({ trace });
      await c.agentSays(FIRST);
      await c.buyerSays("Two sites, in Haifa and Tel Aviv.");
      await c.tool("update_deal_state", SAVE);
      await c.agentSays("Got it, two sites. What do you keep in your fridges?");
      await c.tool("send_order_form", { quote: "T-1" });
      await c.end();
      await c.written();
      const rows = await lines(c.conversationId);
      const tools = await db.select({ name: toolCalls.name, outcome: toolCalls.outcome, sequence: toolCalls.sequence }).from(toolCalls)
        .where(and(eq(toolCalls.conversationId, c.conversationId), eq(toolCalls.accountId, acc))).orderBy(asc(toolCalls.createdAt), asc(toolCalls.sequence));
      const [session] = await db.select({ status: voiceSessions.status, endReason: voiceSessions.endReason }).from(voiceSessions).where(eq(voiceSessions.id, c.sessionId));
      const conns = c.model.conns.map((k) => ({ cfg: k.cfg, responses: k.responses, notes: k.notes, results: k.results.map((r) => ({ name: r.name, result: r.result })) }));
      return { rows: rows.map((r) => ({ actor: r.actor, body: r.body })), tools, session, conns, records: await records(c.conversationId), logs: c.logs };
    };
    const none = await script({ create: () => { throw new Error("no trace"); } });
    expect(none.records).toEqual([]);
    expect(none.logs.some((l) => l.includes("trace: off for this call"))).toBe(true);
    const throwing: TraceRecorder = () => { throw new Error("recorder down"); };
    const rejecting: TraceRecorder = async () => { throw new Error("recorder down"); };
    const thrown = await script({ recorder: throwing });
    const rejected = await script({ recorder: rejecting });
    // A trace whose methods throw (a broken factory result): the engine drops each call.
    const broken = await script({ create: (d, i) => ({ ...newCallTrace(d, i), row: () => { throw new Error("row"); }, guard: () => { throw new Error("guard"); } }) });
    const ok = await script({ recorder: writeTurnRecord });
    expect(ok.records.length).toBe(ok.rows.filter((r) => r.actor === "agent").length);
    for (const run of [thrown, rejected, broken, ok]) {
      expect(run.rows).toEqual(none.rows);
      expect(run.tools).toEqual(none.tools);
      expect(run.session).toEqual(none.session);
      // What the model read: the instructions, the welcome, the notes and every tool result, byte for byte.
      expect(JSON.stringify(run.conns)).toBe(JSON.stringify(none.conns));
    }
    expect([thrown, rejected, broken].map((r) => r.records.length)).toEqual([0, 0, 0]);
  });
});
