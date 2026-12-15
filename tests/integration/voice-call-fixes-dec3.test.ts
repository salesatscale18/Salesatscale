/**
 * Fixes from the live Gemini test calls on Polar Demo, 3 Dec 2026, through the engine (the guarded profile, the result
 * contract, PGlite and a fake realtime model whose events the test emits by hand; no paid call):
 * 1. check_offer's smaller first step comes with its items (plain name, quantity, unit price) and say.parts in order,
 *    priced as the tool priced them (the agent had said "1,680 before VAT" for 2,680);
 * 2. end_call after the goodbye: next "none", and the model's own continuation after the result is not played or
 *    stored ("Goodbye. The call has ended.");
 * 3. two record_opt_out calls in one batch: the second is answered with the first one's result and not run again.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { agentVersions, conversations, messages, rateLimits, toolCalls, users, voiceSessions, type User } from "@/db/schema";
import { VoiceEngine, type VoiceLimits } from "@/lib/voice/engine";
import { flushAsync, ManualClock, type RealtimeConnection, type RealtimeEvent, type RealtimeModel, type RealtimeSessionConfig } from "@/lib/voice/realtime";
import { createVoiceSession, startVoiceTestConversation } from "@/lib/voice/service";
import { GUARDED_PROFILE } from "@/lib/voice-guarded/profile";
import { OFFER_PRESENTED_NEXT } from "@/lib/voice-guarded/result-contract";
import { DEFAULT_PRICE_PRESENTATION } from "@/lib/agent/quote-presentation";
import { OPT_OUT_REPLY } from "@/lib/agent/safety";
import { createTestDb, type TestDb } from "../helpers/db";

const SCRIPTED = { VOICE_REALTIME: "scripted" };
const QUIET: VoiceLimits = { standbyAfterQuietMs: 600_000, env: {}, oneVoiceQueue: false, languageLock: false };
const GEMINI = "google/gemini-3.8-live";

type Conn = { cfg: RealtimeSessionConfig; emit: (e: RealtimeEvent) => void; results: { id: string; name: string; result: Record<string, unknown> }[] };
class FakeModel implements RealtimeModel {
  readonly conns: Conn[] = [];
  constructor(readonly modelId: string, readonly mode: "scripted" | "live" = "scripted") {}
  async connect(cfg: RealtimeSessionConfig, onEvent: (e: RealtimeEvent) => void): Promise<RealtimeConnection> {
    const c: Conn = { cfg, emit: onEvent, results: [] };
    this.conns.push(c);
    return {
      sendAudio: () => undefined, sendText: () => undefined, close: () => undefined, requestResponse: () => undefined, sendNote: () => undefined,
      cancelResponse: () => undefined, sendToolResult: (id, name, result) => void c.results.push({ id, name, result: structuredClone(result) as Record<string, unknown> }),
    };
  }
}

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: User;
let acc: string;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [admin] = await db.insert(users).values({ clerkId: "c_dec3", email: "dec3@platform.test", role: "super_admin" }).returning();
  const { createDemoAccount } = await import("@/lib/demo/seed");
  const a = await createDemoAccount(db, admin, { name: "Polar Demo", ownerEmail: "owner-dec3@platform.test", now: new Date(Date.UTC(2026, 11, 3, 8, 0, 0)) });
  if (!a.ok) throw new Error("refused");
  acc = a.summary.accountId;
  const vs = await db.select().from(agentVersions).where(eq(agentVersions.accountId, acc));
  for (const v of vs) await db.update(agentVersions).set({ voiceSettings: { ...(v.voiceSettings ?? {}), model: GEMINI } as never }).where(eq(agentVersions.id, v.id));
}, 180_000);
afterAll(async () => t.close());

/** A test call on the Polar demo with the guarded profile (results as data, the contract on). */
async function call(o: { buyer?: boolean } = {}) {
  await db.delete(rateLimits);
  const c = (await startVoiceTestConversation(db, acc, admin.id, { scenario: null, language: "en" }))!;
  const s = await createVoiceSession(db, { accountId: acc, conversationId: c.conversationId, userId: admin.id, isTest: true }, { env: SCRIPTED, engine: "guarded" });
  if (!s.ok) throw new Error(s.reason);
  if (o.buyer) await db.update(voiceSessions).set({ isTest: false }).where(eq(voiceSessions.id, s.sessionId));
  const clock = new ManualClock(Date.UTC(2026, 11, 3, 10, 0, 0));
  const model = new FakeModel(GEMINI);
  const logs: string[] = [];
  const sent: unknown[] = [];
  const log = { info: (l: string) => logs.push(l), warn: (l: string) => logs.push(l), error: (l: string) => logs.push(l) };
  const engine = new VoiceEngine({ db, model, sessionId: s.sessionId, clock, send: (m) => void sent.push(m), log, limits: QUIET, recording: { store: null, reason: "test" }, profile: GUARDED_PROFILE });
  const settle = async () => { for (let i = 0; i < 4; i++) { await flushAsync(); await engine.idle(); } };
  const run = (ms: number) => clock.advance(ms, settle);
  await engine.start();
  await settle();
  const conn = () => model.conns.at(-1)!;
  let n = 0;
  return {
    conversationId: c.conversationId, conn, logs, sent, run, settle,
    agentSays: async (text: string) => {
      conn().emit({ type: "response-started" });
      conn().emit({ type: "audio", pcm: new Uint8Array(480) });
      conn().emit({ type: "agent-transcript", text, final: true });
      conn().emit({ type: "turn-done" });
      await run(300);
    },
    buyerSays: async (text: string) => {
      conn().emit({ type: "speech-started" });
      conn().emit({ type: "buyer-transcript", text, final: true });
      await run(50);
    },
    tool: async (name: string, args: unknown) => {
      const callId = `c${++n}`;
      conn().emit({ type: "tool-call", callId, name, args });
      await run(300);
      return conn().results.filter((r) => r.id === callId).at(-1)?.result as Record<string, unknown> & { facts: Record<string, unknown>; say?: Record<string, unknown>; next: string[] };
    },
  };
}

const noUpdate = { updates: [], next_step: null, objection: null, recommendation_confirmed: null, price_asked: null, asked: null };

describe("1. check_offer's smaller first step: the items and the parts to say, nothing to work out", () => {
  it("Q-1102's numbers: 3 sensors, 1 gateway, 1 installation for 1 site; 2,680 before VAT, 3,162.40 today, 106.20 a month", async () => {
    const c = await call();
    await c.agentSays("Hi, this is Maya from Polar Demo. How do you check your fridges today?");
    await c.buyerSays("Paper logs. We have six fridges at two sites. How much would it be?");
    await c.tool("update_deal_state", {
      ...noUpdate, updates: [{ key: "sites", value: "2", provenance: "buyer" }, { key: "fridges", value: "6", provenance: "buyer" }, { key: "current_monitoring", value: "Paper logs", provenance: "buyer" }],
      price_asked: true,
    });
    const q = await c.tool("create_quote", {
      lines: [{ sku: "SNS-200", qty: 6 }, { sku: "GW-10", qty: 2 }], discount_percent: 0, offer: null, sites: 2, remove_auto_added: null, exception: null, headline: "Monitoring", assumed: null,
    });
    expect(q.say, JSON.stringify(q)).toBeDefined();
    const quote = String(q.facts.quote ?? "").split(" ")[0];
    await c.agentSays("Does that work for you?");
    await c.buyerSays("That's too expensive, we only have 4,000.");
    await c.tool("update_deal_state", { ...noUpdate, objection: { play: "too_expensive", buyer_words: "too expensive, we only have 4,000", step: 1, attempt: false, status: "open" } });
    const o = await c.tool("check_offer", { quote, reason: "smaller_start", lines: [{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }], sites: 1 });
    expect(Object.keys(o).filter((k) => k !== "scheduling"), JSON.stringify(o)).toEqual(["facts", "say", "present_price", "next"]);
    const offer = o.facts.offer as Record<string, unknown>;
    expect(offer.totals).toMatchObject({ subtotal_before_vat: "₪2,680.00", vat_amount: "₪482.40", total_today_including_vat: "₪3,162.40" });
    expect(String((offer.totals as Record<string, string>).recurring_total_including_vat)).toMatch(/^₪106\.20/);
    // Each item by its plain name, with its quantity and unit price (as a quote's facts.lines).
    expect((offer.lines as { qty: number; unit_price_say: string }[]).map((l) => [l.qty, l.unit_price_say])).toEqual([
      [3, "five hundred and ninety shekels each, one time"],
      [1, "six hundred and sixty shekels, one time, plus ninety shekels a month"],
      [1, "two hundred and fifty shekels, one time"],
    ]);
    // Lean test call (4 Dec 2026): the price logic before VAT, no VAT words (the VAT figures stay in facts.offer.totals);
    // since 15 Dec 2026 as labelled groups presented by the text (present_price), not in the seller's order.
    expect(o.say).toEqual({
      order: "the offer's terms, then only what present_price.how calls for, in its order, the total always; the rest unsaid unless the buyer asks",
      lines: ["three wireless fridge sensors: one thousand seven hundred and seventy shekels", "one kitchen hub: six hundred and sixty shekels, plus ninety shekels a month", "installation: two hundred and fifty shekels"],
      unit_prices: ["each wireless fridge sensor: five hundred and ninety shekels", "each kitchen hub: six hundred and sixty shekels, plus ninety shekels a month"],
      totals: ["the one-time total: two thousand six hundred and eighty shekels", "the monthly total: ninety shekels a month"],
      then: "one closing question",
    });
    expect(JSON.stringify(o.say)).not.toMatch(/VAT/);
    expect(o.present_price).toMatchObject({ how: DEFAULT_PRICE_PRESENTATION, from: "platform default" });
    expect(o.next).toEqual([...OFFER_PRESENTED_NEXT]);
    // create_quote still gets the SKUs.
    expect(o.facts.accept_with).toMatchObject({ lines: [{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }], sites: 1 });
  });
});

describe("2. end_call after the goodbye", () => {
  it("next is none, and the model's continuation after the result is not played or stored", async () => {
    const c = await call();
    await c.agentSays("Hi, this is Maya from Polar Demo. How can I help?");
    await c.buyerSays("Thanks, that's all. Goodbye.");
    // One response: the goodbye, then end_call.
    c.conn().emit({ type: "response-started" });
    c.conn().emit({ type: "audio", pcm: new Uint8Array(480) });
    c.conn().emit({ type: "agent-transcript", text: "Goodbye, have a good day.", final: true });
    const r = await (async () => {
      c.conn().emit({ type: "tool-call", callId: "e1", name: "end_call", args: {} });
      await c.settle();
      return c.conn().results.find((x) => x.id === "e1")!.result;
    })();
    expect(r).toEqual({ facts: { ok: true, call: "ending" }, next: ["none"] });
    // Gemini continues by itself after the result: its words go nowhere.
    const audioBefore = c.sent.filter((m) => m instanceof Uint8Array).length;
    c.conn().emit({ type: "audio", pcm: new Uint8Array(480) });
    c.conn().emit({ type: "agent-transcript", text: "Goodbye, have a good day. The call has ended.", final: true });
    c.conn().emit({ type: "turn-done" });
    await c.run(3_000);
    expect(c.sent.filter((m) => m instanceof Uint8Array).length).toBe(audioBefore);
    expect(c.logs.some((l) => l.includes("after-question continuation dropped") && l.includes("tools=end_call"))).toBe(true);
    const rows = await db.select({ body: messages.body }).from(messages).where(and(eq(messages.conversationId, c.conversationId), eq(messages.actor, "agent")));
    expect(rows.some((m) => /Goodbye, have a good day/.test(m.body))).toBe(true);
    expect(rows.some((m) => /call has ended/.test(m.body))).toBe(false);
  });

  it("end_call with no goodbye yet: next goodbye, and the goodbye after the result is said", async () => {
    const c = await call();
    await c.buyerSays("Thanks, goodbye.");
    await c.agentSays("Goodbye, have a good day.");
    const r = await c.tool("end_call", {});
    expect(r).toEqual({ facts: { ok: true, call: "ending", goodbye_said: false }, next: ["goodbye"] });
    expect(c.logs.some((l) => l.includes("after-question continuation dropped"))).toBe(false);
  });
});

describe("3. record_opt_out once per call", () => {
  /** Two record_opt_out calls in one batch after `line`: both answered alike, one run, one step, one stored row. */
  async function twoInABatch(line: string) {
    const c = await call();
    await c.agentSays("Hi, this is Maya from Polar Demo. How do you check your fridges today?");
    await c.buyerSays(line);
    c.conn().emit({ type: "tool-call", callId: "x1", name: "record_opt_out", args: { reason: "Actually, please stop contacting me" } });
    c.conn().emit({ type: "tool-call", callId: "x2", name: "record_opt_out", args: { reason: "Not interested anymore" } });
    await c.run(300);
    const first = c.conn().results.find((x) => x.id === "x1")!.result;
    const second = c.conn().results.find((x) => x.id === "x2")!.result;
    expect(first.say).toEqual({ exact: OPT_OUT_REPLY.en, then: "nothing else" });
    expect(first.next).toEqual(["end_call"]);
    expect(second).toEqual(first);
    expect(c.logs.some((l) => l.includes("tool record_opt_out again: answered with x1's result, not run again"))).toBe(true);
    // The browser saw one opt-out step from the model's calls.
    expect(c.sent.filter((m) => (m as { t?: string }).t === "tool" && (m as { name?: string }).name === "record_opt_out" && (m as { id?: string }).id === "x2")).toHaveLength(0);
    await c.run(10_000);
    const rows = await db.select({ name: toolCalls.name }).from(toolCalls).where(and(eq(toolCalls.conversationId, c.conversationId), eq(toolCalls.name, "record_opt_out")));
    expect(rows).toHaveLength(1);
    return c;
  }

  it("words the app does not recognise as an opt-out: the model's first call runs, the second gets its result", async () => {
    const c = await twoInABatch("I'd rather you didn't reach out again, honestly. Not for us.");
    expect(c.logs.filter((l) => / tool record_opt_out ok /.test(l))).toHaveLength(1);
    expect(c.logs.some((l) => l.includes("not run again: the app already recorded"))).toBe(false);
  });

  it("words the app recognises (it records the opt-out itself): neither model call runs it again", async () => {
    const c = await twoInABatch("Actually, please stop contacting me. Not interested anymore.");
    expect(c.logs.some((l) => l.includes("note skipped: opt-out on a spoken turn"))).toBe(true);
    expect(c.logs.some((l) => l.includes("tool record_opt_out not run again: the app already recorded the buyer's opt-out"))).toBe(true);
  });
});
