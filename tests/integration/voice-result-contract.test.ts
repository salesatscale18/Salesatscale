/**
 * The result contract pilot (RESULT_CONTRACT_PILOT, lib/voice-guarded/result-contract.ts) through the engine, on the
 * Polar demo seed with the guarded engine, PGlite and a fake realtime model whose tool calls the test emits by hand.
 * No paid call. Pilot on: the converted results, the gate on request_callback while concessions are closed, the
 * buyer's explicit ask, the silent plain save on Gemini, the instruction line. Pilot off: today's results. Buyer calls:
 * unchanged.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agentVersions, conversations, rateLimits, users, voiceSessions, type User } from "@/db/schema";
import { VoiceEngine, type VoiceLimits } from "@/lib/voice/engine";
import { flushAsync, ManualClock, type RealtimeConnection, type RealtimeEvent, type RealtimeModel, type RealtimeSessionConfig } from "@/lib/voice/realtime";
import { createVoiceSession, startVoiceTestConversation } from "@/lib/voice/service";
import { GUARDED_PROFILE } from "@/lib/voice-guarded/profile";
import { CONTRACT_RESULTS_LINE, TOOL_RESULTS_LINE } from "@/lib/voice-guarded/instructions";
import { CLOSED_REASON } from "@/lib/voice-guarded/result-contract";
import { LEAN_VOICE_LINES } from "@/lib/voice-guarded/lean";
import { PRICES_AFTER_QUOTE_LINE_CONTRACT } from "@/lib/voice-guarded/quote-flow";
import { createTestDb, type TestDb } from "../helpers/db";
import { PRESENT_PRICE_ORDER, presentPriceAlways } from "@/lib/voice-guarded/present-price";
import { DEFAULT_PRICE_PRESENTATION } from "@/lib/agent/quote-presentation";

const pilot = vi.hoisted(() => ({ on: null as boolean | null, silent: null as boolean | null }));
// Buyer-call assertions in this file pin the ROLLBACK (the 4 Dec 2026 buyer switches off, tests/helpers/buyer-switches.ts):
// flipping VOICE_LEAN_PROMPT_FOR_BUYER_CALLS and CALL_WIRING_V2_FOR_BUYER_CALLS back restores them. Buyer calls with the
// switches on run exactly as test calls: voice-lean-buyers.test.ts.
vi.mock("@/lib/voice/settings", async (importOriginal) => {
  const real = (await import("../helpers/buyer-switches")).buyerSwitchesOff(await importOriginal<typeof import("@/lib/voice/settings")>());
  return {
    ...real,
    get RESULT_CONTRACT_PILOT() { return pilot.on ?? real.RESULT_CONTRACT_PILOT; },
    get GEMINI_SILENT_SAVES() { return pilot.silent ?? real.GEMINI_SILENT_SAVES; },
  };
});
afterEach(() => { pilot.on = null; pilot.silent = null; });

const SCRIPTED = { VOICE_REALTIME: "scripted" };
const QUIET: VoiceLimits = { standbyAfterQuietMs: 600_000, env: {}, oneVoiceQueue: false, languageLock: false };
const GEMINI = "google/gemini-3.8-live";
const GPT = "openai/gpt-realtime-mini";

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
  [admin] = await db.insert(users).values({ clerkId: "c_rc", email: "rc@platform.test", role: "super_admin" }).returning();
  const { createDemoAccount } = await import("@/lib/demo/seed");
  const a = await createDemoAccount(db, admin, { name: "Polar Demo", ownerEmail: "owner-rc@platform.test", now: new Date(Date.UTC(2026, 10, 26, 8, 0, 0)) });
  if (!a.ok) throw new Error("refused");
  acc = a.summary.accountId;
}, 180_000);
afterAll(async () => t.close());

/** A call on the Polar demo (a test call unless `buyer`), the model's audio and transcript as Gemini sends them. */
async function call(o: { buyer?: boolean; modelId?: string } = {}) {
  await db.delete(rateLimits);
  const modelId = o.modelId ?? GEMINI;
  const vs = await db.select().from(agentVersions).where(eq(agentVersions.accountId, acc));
  for (const v of vs) await db.update(agentVersions).set({ voiceSettings: { ...(v.voiceSettings ?? {}), model: modelId } as never }).where(eq(agentVersions.id, v.id));
  const c = (await startVoiceTestConversation(db, acc, admin.id, { scenario: null, language: "en" }))!;
  const [conv] = await db.select().from(conversations).where(eq(conversations.id, c.conversationId));
  const s = await createVoiceSession(db, { accountId: acc, conversationId: c.conversationId, userId: admin.id, isTest: true }, { env: SCRIPTED, engine: "guarded" });
  if (!s.ok) throw new Error(s.reason);
  if (o.buyer) await db.update(voiceSessions).set({ isTest: false }).where(eq(voiceSessions.id, s.sessionId));
  const clock = new ManualClock(Date.UTC(2026, 10, 26, 10, 0, 0));
  const model = new FakeModel(modelId);
  const logs: string[] = [];
  const log = { info: (l: string) => logs.push(l), warn: (l: string) => logs.push(l), error: (l: string) => logs.push(l) };
  const engine = new VoiceEngine({ db, model, sessionId: s.sessionId, clock, send: () => undefined, log, limits: QUIET, recording: { store: null, reason: "test" }, profile: GUARDED_PROFILE });
  const settle = async () => { for (let i = 0; i < 4; i++) { await flushAsync(); await engine.idle(); } };
  const run = (ms: number) => clock.advance(ms, settle);
  await engine.start();
  await settle();
  const conn = () => model.conns.at(-1)!;
  let n = 0;
  return {
    leadId: conv.leadId, conn, logs,
    agentSays: async (text: string) => {
      conn().emit({ type: "response-started" });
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
      return conn().results.filter((r) => r.id === callId).at(-1)!.result;
    },
  };
}

const obj = (play: string, words: string, step: number | null, attempt: boolean, status = "open") =>
  ({ updates: [], next_step: null, objection: { play, buyer_words: words, step, attempt, status }, recommendation_confirmed: null, price_asked: null, asked: null });
const save = { updates: [{ key: "sites", value: "2", provenance: "buyer" }], next_step: null, objection: null, recommendation_confirmed: null, price_asked: null, asked: null };
const quoteFacts = { updates: [{ key: "sites", value: "2", provenance: "buyer" }, { key: "fridges", value: "12", provenance: "buyer" }, { key: "current_monitoring", value: "Paper logs", provenance: "buyer" }], next_step: null, objection: null, recommendation_confirmed: null, price_asked: true, asked: null };
const quoteArgs = { lines: [{ sku: "SNS-200", qty: 12 }, { sku: "GW-10", qty: 2 }], discount_percent: 0, offer: null, sites: 2, remove_auto_added: null, exception: null, headline: "Monitoring for your two sites", assumed: null };
const callback = { brief: "The partner's questions on the price", time: null };

describe("pilot on (test calls)", () => {
  it("the instructions carry the contract line, not today's line", async () => {
    const c = await call();
    // A test call is lean: the contract's three parts in its own words (lib/voice-guarded/lean.ts LEAN_VOICE_LINES.results).
    expect(c.conn().cfg.instructions).toContain(LEAN_VOICE_LINES.results);
    expect(c.conn().cfg.instructions).not.toContain(CONTRACT_RESULTS_LINE);
    expect(c.conn().cfg.instructions).not.toContain(TOOL_RESULTS_LINE);
  });

  it("\"my partner decides\": next has the ask move, closed lists the two tools; request_callback does not run; the buyer's ask runs it", async () => {
    const c = await call();
    await c.buyerSays("I like it, but my partner decides.");
    const saved = await c.tool("update_deal_state", obj("someone_else_decides", "my partner decides", 1, false));
    expect(Object.keys(saved).filter((k) => k !== "scheduling")).toEqual(["facts", "next", "closed"]);
    expect((saved.next as string[])[0]).toBe("ask who decides and what the partner will care about most (step 1)");
    expect(saved.closed).toEqual({ schedule_follow_up: CLOSED_REASON, request_callback: CLOSED_REASON });
    expect((saved.facts as { card: { concessions_open: boolean } }).card.concessions_open).toBe(false);
    expect(c.logs.some((l) => l.includes("contract: update_deal_state next=2 closed=schedule_follow_up,request_callback"))).toBe(true);

    const refused = await c.tool("request_callback", callback);
    // The ask move (step 1) is stored as taken with that save: the answer move is what is open now.
    expect(refused).toEqual({ facts: { not_available_now: true, why: CLOSED_REASON }, next: ["a short summary for that person (step 2)"] });
    expect(c.logs.some((l) => l.includes("contract: request_callback not available now (after understanding the concern)"))).toBe(true);
    const fu = await c.tool("schedule_follow_up", { due_at: "2026-11-27T12:00:00+02:00", topic: "the partner's decision" });
    expect((fu.facts as Record<string, unknown>).not_available_now).toBe(true);

    await c.buyerSays("Can you have someone call me back tomorrow with my partner?");
    const ran = await c.tool("request_callback", callback);
    expect((ran.facts as Record<string, unknown>).not_available_now).toBeUndefined();
    expect(Object.keys(ran)[0]).toBe("facts");
    expect(c.logs.some((l) => l.includes("contract: request_callback runs: the buyer asked for it"))).toBe(true);
    expect(c.logs.some((l) => /contract: request_callback next=\d+ closed=-/.test(l))).toBe(true);
  });

  it("create_quote ready: facts, say (order, lines, unit_prices, totals, then), present_price, next; logged once", async () => {
    const c = await call();
    await c.agentSays("Hi, this is Maya from Polar Demo. How do you check your fridges today?");
    await c.buyerSays("Paper. We have two sites and twelve fridges. How much?");
    await c.tool("update_deal_state", quoteFacts);
    const q = await c.tool("create_quote", quoteArgs);
    expect(Object.keys(q).filter((k) => k !== "scheduling")).toEqual(["facts", "say", "present_price", "next"]);
    const say = q.say as { order: string; lines: string[]; unit_prices: string[]; totals: string[]; then: string };
    // Presented by the text (15 Dec 2026): the figures as labelled groups, the order is present_price's text.
    expect(Object.keys(say)).toEqual(["order", "lines", "unit_prices", "totals", "then"]);
    expect(say.order).toBe(PRESENT_PRICE_ORDER);
    expect(say.then).toBe("one closing question");
    expect(say.lines.length).toBeGreaterThan(1);
    expect(say.unit_prices.length).toBeGreaterThan(0);
    expect(say.totals.every((p) => /total/i.test(p))).toBe(true);
    expect(q.present_price).toEqual({ how: DEFAULT_PRICE_PRESENTATION, from: "platform default", always: presentPriceAlways("say") });
    expect((q.facts as Record<string, unknown>).lines).toBeDefined();
    expect((q.facts as Record<string, unknown>).say_in_order).toBeUndefined();
    expect(q.next).toEqual(["send_order_form when the buyer agrees", "answer a price question from facts.lines", "update_deal_state for an objection"]);
    expect(c.logs.filter((l) => l.includes("contract: create_quote next=3 closed=-"))).toHaveLength(1);
    // Its stage (5 Order form) names the contract's fields for an item price.
    expect(String((q.facts as Record<string, unknown>).stage)).toContain(PRICES_AFTER_QUOTE_LINE_CONTRACT);
  });

  it("create_quote ready with the company's own text (and an order and note stored): present_price from this seller; the order and note do not steer the call; the instructions do not change", async () => {
    const plain = await call();
    const sizeBefore = plain.conn().cfg.instructions.length;
    await plain.buyerSays("Paper. We have two sites and twelve fridges. How much?");
    await plain.tool("update_deal_state", quoteFacts);
    const def = await plain.tool("create_quote", quoteArgs);
    const vs = await db.select().from(agentVersions).where(eq(agentVersions.accountId, acc));
    const own = "Lead with the monthly fee, then the one-time total. One short sentence on what is included.";
    try {
      for (const v of vs) {
        await db.update(agentVersions).set({ playbook: { ...(v.playbook as object), quotePresentation: { order: "totals_then_items", note: "Setup is paid once.", guidance: own } } as never }).where(eq(agentVersions.id, v.id));
      }
      const c = await call();
      expect(c.conn().cfg.instructions.length).toBe(sizeBefore);
      expect(c.conn().cfg.instructions).not.toContain(own);
      await c.buyerSays("Paper. We have two sites and twelve fridges. How much?");
      await c.tool("update_deal_state", quoteFacts);
      const q = await c.tool("create_quote", quoteArgs);
      expect(q.present_price).toEqual({ how: own, from: "this seller", always: presentPriceAlways("say") });
      // The same figures as with no text; no seller's order (totals first would put a total first) and no note.
      expect(q.say).toEqual(def.say);
      expect((q.say as { order: string }).order).toBe(PRESENT_PRICE_ORDER);
      expect(JSON.stringify(q)).not.toContain("Setup is paid once.");
      expect((q.facts as Record<string, unknown>).seller_note).toBeUndefined();
    } finally {
      for (const v of vs) await db.update(agentVersions).set({ playbook: v.playbook as never }).where(eq(agentVersions.id, v.id));
    }
  });

  it("the same tool-side check on GPT-Realtime", async () => {
    const c = await call({ modelId: GPT });
    await c.buyerSays("My partner decides.");
    await c.tool("update_deal_state", obj("someone_else_decides", "my partner decides", 1, false));
    expect(((await c.tool("request_callback", callback)).facts as Record<string, unknown>).not_available_now).toBe(true);
  });

  it("a plain save after the agent spoke: reply_needed false (and scheduling SILENT on Gemini only with GEMINI_SILENT_SAVES forced on); before it spoke: no flag to stay quiet", async () => {
    pilot.silent = true;
    const c = await call();
    await c.buyerSays("We have two sites.");
    const first = await c.tool("update_deal_state", save);
    expect(Object.keys(first)).toEqual(["facts", "next"]);
    expect(first.facts).toMatchObject({ saved: ["sites"], reply_needed: true });
    expect(first.next).toEqual(["continue the conversation"]);
    await c.agentSays("Got it, two sites. How many fridges in each?");
    const after = await c.tool("update_deal_state", save);
    expect(Object.keys(after)).toEqual(["facts", "next", "scheduling"]);
    expect(after.facts).toMatchObject({ reply_needed: false });
    expect(after.scheduling).toBe("SILENT");
    expect(c.logs.some((l) => l.includes("contract: update_deal_state next=1 closed=-"))).toBe(true);
  });

  it("no SILENT on GPT-Realtime, nor with GEMINI_SILENT_SAVES off (its default since 1 Dec 2026)", async () => {
    pilot.silent = true;
    const gpt = await call({ modelId: GPT });
    await gpt.buyerSays("We have two sites.");
    await gpt.tool("update_deal_state", save);
    const g = await gpt.tool("update_deal_state", save);
    expect(g.scheduling).toBeUndefined();
    pilot.silent = null;
    const c = await call();
    await c.buyerSays("We have two sites.");
    await c.agentSays("Got it. How many fridges?");
    const r = await c.tool("update_deal_state", save);
    expect(r.facts).toMatchObject({ reply_needed: false });
    expect(r.scheduling).toBeUndefined();
  });
});

describe("pilot off and buyer calls", () => {
  it("pilot off: today's results (no facts/next), today's line, request_callback runs while concessions are closed", async () => {
    pilot.on = false;
    const c = await call();
    expect(c.conn().cfg.instructions).toContain(TOOL_RESULTS_LINE);
    expect(c.conn().cfg.instructions).not.toContain(CONTRACT_RESULTS_LINE);
    await c.buyerSays("My partner decides.");
    const saved = await c.tool("update_deal_state", obj("someone_else_decides", "my partner decides", 1, false));
    expect(saved.facts).toBeUndefined();
    expect(saved.objection_card).toBeDefined();
    const cb = await c.tool("request_callback", callback);
    expect(cb.facts).toBeUndefined();
    expect(cb.call).toBe("goes on");
    expect(c.logs.some((l) => l.includes("contract:"))).toBe(false);
  });

  it("a buyer call: no contract, no gate, no SILENT, no contract line", async () => {
    const c = await call({ buyer: true });
    expect(c.conn().cfg.instructions).not.toContain(CONTRACT_RESULTS_LINE);
    await c.buyerSays("My partner decides.");
    const saved = await c.tool("update_deal_state", obj("someone_else_decides", "my partner decides", 1, false));
    expect(saved.facts).toBeUndefined();
    await c.agentSays("Of course. Who else decides?");
    const plain = await c.tool("update_deal_state", save);
    expect(plain.facts).toBeUndefined();
    expect(plain.scheduling).toBeUndefined();
    const cb = await c.tool("request_callback", callback);
    expect(cb.facts).toBeUndefined();
    expect(c.logs.some((l) => l.includes("contract:"))).toBe(false);
  });
});
