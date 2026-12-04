/**
 * Test calls and buyer calls side by side on the same published version (tests/integration/voice-lean-buyers*.test.ts):
 * the Polar demo seed, the guarded engine, a fake realtime model that records everything the engine sends it. No paid
 * call: the fake model never reaches a provider.
 */
import { and, eq } from "drizzle-orm";
import { agentVersions, conversations, leads, rateLimits, voiceSessions, type User } from "@/db/schema";
import { VoiceEngine, type VoiceLimits } from "@/lib/voice/engine";
import { flushAsync, ManualClock, type RealtimeConnection, type RealtimeEvent, type RealtimeModel, type RealtimeSessionConfig } from "@/lib/voice/realtime";
import { createVoiceSession, startVoiceTestConversation } from "@/lib/voice/service";
import { MemoryRecordingStore } from "@/lib/voice/recording";
import { GUARDED_PROFILE } from "@/lib/voice-guarded/profile";
import type { TestDb } from "./db";

export const PARITY_NOW = Date.UTC(2026, 10, 26, 10, 0, 0);
export const PARITY_LIMITS: VoiceLimits = { standbyAfterQuietMs: 600_000, env: {} };

export type ParityConn = {
  cfg: RealtimeSessionConfig; emit: (e: RealtimeEvent) => void;
  results: { id: string; name: string; result: Record<string, unknown> }[]; responses: (string | undefined)[]; notes: string[]; texts: string[];
};

/** A realtime model that records every session config, response request, note, text and tool result per connection. */
export class ParityModel implements RealtimeModel {
  readonly conns: ParityConn[] = [];
  constructor(readonly modelId: string, readonly mode: "scripted" | "live" = "scripted") {}
  async connect(cfg: RealtimeSessionConfig, onEvent: (e: RealtimeEvent) => void): Promise<RealtimeConnection> {
    const c: ParityConn = { cfg, emit: onEvent, results: [], responses: [], notes: [], texts: [] };
    this.conns.push(c);
    return {
      sendAudio: () => undefined, close: () => undefined, cancelResponse: () => undefined,
      sendText: (t: string) => void c.texts.push(t),
      requestResponse: (p?: string) => void c.responses.push(p),
      sendNote: (n: string) => void c.notes.push(n),
      sendToolResult: (id, name, result) => void c.results.push({ id, name, result: structuredClone(result) as Record<string, unknown> }),
    } as RealtimeConnection;
  }
}

/**
 * A conversation on `versionId` as the test lab starts one ("Test buyer", the voice channel). `buyer`: the same
 * conversation and lead made a real buyer's (isTest false), and the call created as a buyer call (no user).
 */
export async function parityConversation(db: TestDb, acc: string, by: User, o: { versionId: string; language: string; buyer: boolean }) {
  await db.delete(rateLimits);
  const c = (await startVoiceTestConversation(db, acc, by.id, { scenario: null, language: o.language, versionId: o.versionId }))!;
  if (o.buyer) {
    await db.update(conversations).set({ isTest: false }).where(eq(conversations.id, c.conversationId));
    await db.update(leads).set({ isTest: false }).where(eq(leads.id, c.leadId));
  }
  const s = await createVoiceSession(db, { accountId: acc, conversationId: c.conversationId, userId: o.buyer ? null : by.id, isTest: !o.buyer }, { env: { VOICE_REALTIME: "scripted" }, engine: "guarded" });
  if (!s.ok) throw new Error(s.reason);
  const [row] = await db.select().from(voiceSessions).where(eq(voiceSessions.id, s.sessionId));
  return { conversationId: c.conversationId, leadId: c.leadId, sessionId: s.sessionId, row };
}

/** Runs a call on that session: the start, the opener (the page ready), then whatever `then` does. */
export async function parityCall(db: TestDb, sessionId: string, modelId: string, mode: "scripted" | "live" = "live") {
  const clock = new ManualClock(PARITY_NOW);
  const model = new ParityModel(modelId, mode);
  const logs: string[] = [];
  const log = { info: (l: string) => logs.push(l), warn: (l: string) => logs.push(l), error: (l: string) => logs.push(l) };
  const sent: unknown[] = [];
  const engine = new VoiceEngine({
    db, model, sessionId, clock, send: (m) => void sent.push(m), log, limits: PARITY_LIMITS,
    recording: { store: new MemoryRecordingStore(), reason: "test store" }, profile: GUARDED_PROFILE,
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
    engine, model, logs, sent, conn, run, settle,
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
    /** The provider asks to reconnect (going-away): the engine opens a second connection. */
    reconnect: async () => {
      conn().emit({ type: "going-away" } as RealtimeEvent);
      await run(2_000);
    },
    end: async () => {
      engine.onClientMessage({ t: "end" });
      await settle();
    },
  };
}

/** The account's live (published) version. */
export async function liveVersion(db: TestDb, acc: string) {
  const [v] = await db.select().from(agentVersions).where(and(eq(agentVersions.accountId, acc), eq(agentVersions.status, "live")));
  if (!v) throw new Error("no live version");
  return v;
}

/** A log line without its session prefix ("[voice] <id8> …"), so a test call's and a buyer call's lines compare. */
export const bareLog = (l: string) => l.replace(/^\[voice\] [0-9a-f]{8} /, "").replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>");
