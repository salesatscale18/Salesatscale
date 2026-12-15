/**
 * Voice TEST-call fixes of 1 Dec 2026 (three live test calls), through the engine on the Polar demo seed with the
 * guarded engine and PGlite. No paid call: the scripted realtime model (lib/voice/scripted-realtime.ts) for the tool
 * batch exactly as live Gemini sent it, and a fake model whose events the test emits by hand for the rest.
 * 1. A batch [request_callback, update_deal_state(objection)]: update_deal_state runs first, so the gate sees the
 *    objection; the gate also counts an objection whose save failed; the buyer's own ask still runs it.
 * 2. objection.step 0 is no step (null): the save runs instead of "Invalid objection".
 * 3. The buyer asked for a person and the call ended with no hand-off: the app runs hand_off_to_human once, recorded.
 * 4. The latest ready quote's lines on the stage block, where the agent decides its next step.
 * 5. The create_quote payload as the Gateway sends it to Gemini: say.parts item by item, totals last.
 * 6. GEMINI_SILENT_SAVES off: no scheduling field on a plain save.
 * Buyer calls: unchanged in each case.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { agentVersions, conversations, rateLimits, toolCalls, users, voiceSessions, type User } from "@/db/schema";
import { VoiceEngine, type VoiceLimits } from "@/lib/voice/engine";
import { clientEvents } from "@/lib/voice/gateway-realtime";
import { flushAsync, ManualClock, type RealtimeConnection, type RealtimeEvent, type RealtimeModel, type RealtimeSessionConfig } from "@/lib/voice/realtime";
import { expectBuyer, say, ScriptedRealtime, tools, type Script } from "@/lib/voice/scripted-realtime";
import { createVoiceSession, startVoiceTestConversation } from "@/lib/voice/service";
import { GEMINI_SILENT_SAVES } from "@/lib/voice/settings";
import { GUARDED_PROFILE } from "@/lib/voice-guarded/profile";
import { CLOSED_REASON } from "@/lib/voice-guarded/result-contract";
import { createTestDb, type TestDb } from "../helpers/db";

// Buyer-call assertions in this file pin the ROLLBACK (the 4 Dec 2026 buyer switches off, tests/helpers/buyer-switches.ts):
// flipping VOICE_LEAN_PROMPT_FOR_BUYER_CALLS and CALL_WIRING_V2_FOR_BUYER_CALLS back restores them. Buyer calls with the
// switches on run exactly as test calls: voice-lean-buyers.test.ts.
vi.mock("@/lib/voice/settings", async (importOriginal) => (await import("../helpers/buyer-switches")).buyerSwitchesOff(await importOriginal<typeof import("@/lib/voice/settings")>()));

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
  [admin] = await db.insert(users).values({ clerkId: "c_tf", email: "tf@platform.test", role: "super_admin" }).returning();
  const { createDemoAccount } = await import("@/lib/demo/seed");
  const a = await createDemoAccount(db, admin, { name: "Polar Demo", ownerEmail: "owner-tf@platform.test", now: new Date(Date.UTC(2026, 10, 26, 8, 0, 0)) });
  if (!a.ok) throw new Error("refused");
  acc = a.summary.accountId;
  const vs = await db.select().from(agentVersions).where(eq(agentVersions.accountId, acc));
  for (const v of vs) await db.update(agentVersions).set({ voiceSettings: { ...(v.voiceSettings ?? {}), model: GEMINI } as never }).where(eq(agentVersions.id, v.id));
}, 180_000);
afterAll(async () => t.close());

/** A session on the Polar demo (a test call unless `buyer`). */
async function session(buyer = false) {
  await db.delete(rateLimits);
  const c = (await startVoiceTestConversation(db, acc, admin.id, { scenario: null, language: "en" }))!;
  const [conv] = await db.select().from(conversations).where(eq(conversations.id, c.conversationId));
  const s = await createVoiceSession(db, { accountId: acc, conversationId: c.conversationId, userId: admin.id, isTest: true }, { env: SCRIPTED, engine: "guarded" });
  if (!s.ok) throw new Error(s.reason);
  if (buyer) await db.update(voiceSessions).set({ isTest: false }).where(eq(voiceSessions.id, s.sessionId));
  return { sessionId: s.sessionId, conversationId: c.conversationId, leadId: conv.leadId };
}

const memLog = () => {
  const logs: string[] = [];
  return { logs, log: { info: (l: string) => logs.push(l), warn: (l: string) => logs.push(l), error: (l: string) => logs.push(l) } };
};

/** A call whose model events the test emits by hand (Gemini). */
async function call(o: { buyer?: boolean } = {}) {
  const s = await session(o.buyer);
  const clock = new ManualClock(Date.UTC(2026, 10, 26, 10, 0, 0));
  const model = new FakeModel(GEMINI);
  const { logs, log } = memLog();
  const sent: unknown[] = [];
  const engine = new VoiceEngine({ db, model, sessionId: s.sessionId, clock, send: (m) => void sent.push(m), log, limits: QUIET, recording: { store: null, reason: "test" }, profile: GUARDED_PROFILE });
  const settle = async () => { for (let i = 0; i < 4; i++) { await flushAsync(); await engine.idle(); } };
  const run = (ms: number) => clock.advance(ms, settle);
  await engine.start();
  await settle();
  const conn = () => model.conns.at(-1)!;
  let n = 0;
  return {
    ...s, engine, conn, logs, sent, run,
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
    /** One batch: every call emitted in the same tick, in this order. */
    batch: async (calls: { name: string; args: unknown }[]) => {
      const ids = calls.map(() => `c${++n}`);
      calls.forEach((x, i) => conn().emit({ type: "tool-call", callId: ids[i], name: x.name, args: x.args }));
      await run(500);
      return ids.map((id) => conn().results.find((r) => r.id === id)?.result as Record<string, unknown>);
    },
    order: () => conn().results.map((r) => r.name),
  };
}

const obj = (play: string, words: string, step: unknown, attempt = false, status = "open") =>
  ({ updates: [], next_step: null, objection: { play, buyer_words: words, step, attempt, status }, recommendation_confirmed: null, price_asked: null, asked: null });
const save = (sites: string) => ({ updates: [{ key: "sites", value: sites, provenance: "buyer" }], next_step: null, objection: null, recommendation_confirmed: null, price_asked: null, asked: null });
const quoteFacts = { updates: [{ key: "sites", value: "2", provenance: "buyer" }, { key: "fridges", value: "6", provenance: "buyer" }, { key: "current_monitoring", value: "Paper logs", provenance: "buyer" }], next_step: null, objection: null, recommendation_confirmed: null, price_asked: true, asked: null };
const quoteArgs = { lines: [{ sku: "SNS-200", qty: 6 }, { sku: "GW-10", qty: 2 }], discount_percent: 0, offer: null, sites: 2, remove_auto_added: null, exception: null, headline: "Monitoring for your two sites", assumed: null };
const callback = { brief: "The partner's questions", time: null };
const THINK = "I want to think about it with my partner first";

const storedCalls = async (conversationId: string) => db.select({ name: toolCalls.name, outcome: toolCalls.outcome, input: toolCalls.input }).from(toolCalls)
  .where(and(eq(toolCalls.accountId, acc), eq(toolCalls.conversationId, conversationId))).orderBy(asc(toolCalls.sequence));

describe("1. a tool batch: update_deal_state first, and the gate", () => {
  it("scripted model, the live order [request_callback, update_deal_state(need_to_think)]: the save runs first, request_callback is not available", async () => {
    const s = await session();
    const clock = new ManualClock(Date.UTC(2026, 10, 26, 10, 0, 0));
    const script: Script = [
      expectBuyer(THINK),
      tools({ name: "request_callback", args: callback }, { name: "update_deal_state", args: obj("need_to_think", THINK, 1) }),
      say("Of course. What would you want to go over with your partner?"),
      expectBuyer("The price, mostly."),
    ];
    const model = new ScriptedRealtime({ clock, defaultScript: script });
    const { logs, log } = memLog();
    const engine = new VoiceEngine({ db, model, sessionId: s.sessionId, clock, send: () => undefined, log, limits: QUIET, recording: { store: null, reason: "test" }, profile: GUARDED_PROFILE });
    const settle = async () => { for (let i = 0; i < 4; i++) { await flushAsync(); await engine.idle(); } };
    await engine.start();
    await settle();
    await clock.advance(15_000, settle);
    engine.onClientMessage({ t: "played", tailMs: 40 });
    engine.onClientMessage({ t: "text", text: THINK });
    await settle();
    await clock.advance(10_000, settle);
    const sent = model.connections.at(-1)!.sent.toolResults;
    // The engine answered in the order it ran them: the save first; each result keeps its own call id.
    expect(sent.map((r) => r.name)).toEqual(["update_deal_state", "request_callback"]);
    expect(sent.map((r) => r.callId.endsWith("_1"))).toEqual([true, false]);
    const cb = sent[1].result as { facts: Record<string, unknown> };
    expect(cb.facts).toEqual({ not_available_now: true, why: CLOSED_REASON });
    expect((sent[0].result as { closed?: unknown }).closed).toEqual({ schedule_follow_up: CLOSED_REASON, request_callback: CLOSED_REASON });
    expect(logs.some((l) => l.includes("tools: batch of 2 reordered: update_deal_state first (update_deal_state, request_callback)"))).toBe(true);
    expect(logs.some((l) => l.includes("contract: request_callback not available now"))).toBe(true);
    await engine.stop("agent_closed");
  });

  it("the gate counts the objection of a save in the same batch that failed (an invalid step): request_callback is not available", async () => {
    const c = await call();
    await c.buyerSays(THINK);
    const [cb, saved] = await c.batch([{ name: "request_callback", args: callback }, { name: "update_deal_state", args: obj("need_to_think", THINK, 9) }]);
    expect(saved.facts).toBeUndefined();
    expect(JSON.stringify(saved)).toMatch(/objection\.step/);
    expect(cb.facts).toEqual({ not_available_now: true, why: CLOSED_REASON });
  });

  it("the buyer asked for a call: request_callback runs, even in a batch after the objection", async () => {
    const c = await call();
    await c.buyerSays("I want to think about it with my partner. Can you have someone call me back tomorrow with my partner?");
    const [cb] = await c.batch([{ name: "request_callback", args: callback }, { name: "update_deal_state", args: obj("need_to_think", THINK, 1) }]);
    expect((cb.facts as Record<string, unknown>).not_available_now).toBeUndefined();
    expect(c.logs.some((l) => l.includes("contract: request_callback runs: the buyer asked for it"))).toBe(true);
  });

  it("an objection raised before the buyer's next line no longer counts", async () => {
    const c = await call();
    await c.buyerSays(THINK);
    await c.tool("update_deal_state", obj("need_to_think", THINK, 9));
    await c.buyerSays("Fine, what are the next steps?");
    const cb = await c.tool("request_callback", callback);
    expect((cb.facts as Record<string, unknown>).not_available_now).toBeUndefined();
  });

  it("a buyer call: the batch runs as received (request_callback first), no reorder line", async () => {
    const c = await call({ buyer: true });
    await c.buyerSays(THINK);
    await c.batch([{ name: "request_callback", args: callback }, { name: "update_deal_state", args: obj("need_to_think", THINK, 1) }]);
    expect(c.order()).toEqual(["request_callback", "update_deal_state"]);
    expect(c.logs.some((l) => l.includes("reordered"))).toBe(false);
  });
});

describe("2. objection.step 0", () => {
  it("a test call: step 0 is no step, the save runs with its card", async () => {
    const c = await call();
    await c.buyerSays("That's too expensive.");
    const r = await c.tool("update_deal_state", obj("too_expensive", "That's too expensive.", 0));
    expect(r.facts).toBeDefined();
    expect(JSON.stringify(r)).not.toMatch(/objection\.step/);
    await c.engine.onClientGone({ code: 1001 });
    const [row] = (await storedCalls(c.conversationId)).filter((x) => x.name === "update_deal_state");
    expect(row.outcome).toBe("ok");
    expect((row.input as { objection: { step: unknown } }).objection.step).toBeNull();
  });

  it("a buyer call: unchanged (the tool refuses step 0)", async () => {
    const c = await call({ buyer: true });
    await c.buyerSays("That's too expensive.");
    const r = await c.tool("update_deal_state", obj("too_expensive", "That's too expensive.", 0));
    expect(JSON.stringify(r)).toMatch(/objection\.step/);
  });
});

describe("3. the promised hand-off", () => {
  const goodbye = async (c: Awaited<ReturnType<typeof call>>) => {
    await c.buyerSays("Can I talk to a real person, please?");
    await c.agentSays("Of course. What would you like to go over?");
    await c.buyerSays("Thank you. Goodbye.");
    await c.agentSays("Thank you, someone from our team will be in touch. Goodbye.");
  };

  it("end_call after a request for a person with no hand-off: the app hands off once, recorded with a factual brief", async () => {
    const c = await call();
    await goodbye(c);
    await c.tool("end_call", {});
    await c.run(20_000);
    await c.engine.stop("agent_closed");
    const handoffs = (await storedCalls(c.conversationId)).filter((x) => x.name === "hand_off_to_human");
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0].outcome).toBe("ok");
    const input = handoffs[0].input as { reason: string; summary: string };
    expect(input.summary).toContain("Can I talk to a real person, please?");
    expect(input.summary).toMatch(/Deal stage: \d /);
    const [conv] = await db.select({ status: conversations.status }).from(conversations).where(eq(conversations.id, c.conversationId));
    expect(conv.status).toBe("human");
    expect(c.logs.filter((l) => l.includes("tool hand_off_to_human ok: run by the app at the end of the call"))).toHaveLength(1);
    expect(c.sent.some((m) => (m as { t?: string; name?: string }).t === "tool" && (m as { name?: string }).name === "hand_off_to_human")).toBe(true);
  });

  it("the buyer hangs up (socket closed): the same, once", async () => {
    const c = await call();
    await goodbye(c);
    await c.engine.onClientGone({ code: 1001, reason: "gone" });
    await c.engine.onClientGone({ code: 1001, reason: "gone" });
    expect((await storedCalls(c.conversationId)).filter((x) => x.name === "hand_off_to_human")).toHaveLength(1);
  });

  it("the agent handed off after the request: nothing more", async () => {
    const c = await call();
    await c.buyerSays("Can I talk to a real person, please?");
    await c.tool("hand_off_to_human", { reason: "The buyer asked for a person", summary: "Wants a person", suggested_reply: "" });
    await c.agentSays("Done, the team will get back to you.");
    await c.engine.onClientGone({ code: 1001 });
    expect((await storedCalls(c.conversationId)).filter((x) => x.name === "hand_off_to_human")).toHaveLength(1);
    expect(c.logs.some((l) => l.includes("run by the app"))).toBe(false);
  });

  it("no request for a person: nothing", async () => {
    const c = await call();
    await c.buyerSays("Thank you. Goodbye.");
    await c.agentSays("Goodbye.");
    await c.engine.onClientGone({ code: 1001 });
    expect((await storedCalls(c.conversationId)).filter((x) => x.name === "hand_off_to_human")).toHaveLength(0);
  });

  it("a buyer call: unchanged (no hand-off by the app)", async () => {
    const c = await call({ buyer: true });
    await goodbye(c);
    await c.engine.onClientGone({ code: 1001 });
    expect((await storedCalls(c.conversationId)).filter((x) => x.name === "hand_off_to_human")).toHaveLength(0);
  });
});

/** A ready quote on the call: 6 sensors and 2 hubs for 2 sites (the catalog adds an installation per site). */
async function quoted(c: Awaited<ReturnType<typeof call>>) {
  await c.agentSays("Hi, this is Maya from Polar Demo. How do you check your fridges today?");
  await c.buyerSays("Paper. We have two sites, three fridges in each site. How much?");
  await c.tool("update_deal_state", quoteFacts);
  return c.tool("create_quote", quoteArgs);
}

describe("4. the latest quote's lines on the stage block", () => {
  it("a test call: after a quote, the save of \"just one site\" carries the quote's lines (item, qty) in its stage", async () => {
    const c = await call();
    const q = await quoted(c);
    // The stage line names the quote as create_quote's result does: a test call's "T-<n>".
    const number = String((q.facts as Record<string, unknown>).quote).split(" ")[0];
    expect(number).toMatch(/^T-\d+$/);
    await c.agentSays("Would you like the order form?");
    await c.buyerSays("Can we start with just one site?");
    const r = await c.tool("update_deal_state", save("1"));
    const stage = String((r.facts as Record<string, unknown>).stage);
    expect(stage).toContain(`Latest quote ${number}: 6 × wireless fridge sensor, 2 × kitchen hub, 2 × installation.`);
  });

  it("a buyer call: no such line", async () => {
    const c = await call({ buyer: true });
    await quoted(c);
    await c.buyerSays("Can we start with just one site?");
    const r = await c.tool("update_deal_state", save("1"));
    expect(JSON.stringify(r)).not.toContain("Latest quote");
  });
});

describe("5. the create_quote payload Gemini receives (test call, contract pilot)", () => {
  it("through the Gateway's function-call-output: facts, say, present_price, next; say the price logic as groups; the stage short, never after say", async () => {
    const c = await call();
    const q = await quoted(c);
    // The exact client event the Gateway connection sends for this result (lib/voice/gateway-realtime.ts sendToolResult).
    const ev = clientEvents.toolResult("c2", "create_quote", q) as { type: string; item: { type: string; callId: string; name: string; output: string } };
    expect(ev).toMatchObject({ type: "conversation-item-create", item: { type: "function-call-output", callId: "c2", name: "create_quote" } });
    expect(Object.keys(ev.item).sort()).toEqual(["callId", "name", "output", "type"]);
    type Say = { order: string; lines: string[]; unit_prices: string[]; totals: string[]; then: string };
    const wire = JSON.parse(ev.item.output) as { facts: Record<string, unknown>; say: Say; present_price: Record<string, string>; next: string[] };
    expect(Object.keys(wire)).toEqual(["facts", "say", "present_price", "next"]);
    // Lean test call (4 Dec 2026): the price logic, before VAT; since 15 Dec 2026 as groups presented by the text.
    expect(wire.say.order).toBe("only what present_price.how calls for, in its order, the total always; the rest unsaid unless the buyer asks");
    expect(wire.say.lines).toEqual([
      "six wireless fridge sensors: three thousand five hundred and forty shekels",
      "two kitchen hubs: one thousand three hundred and twenty shekels, plus one hundred and eighty shekels a month",
      "two installations: five hundred shekels",
    ]);
    expect(wire.say.unit_prices).toEqual(["each wireless fridge sensor: five hundred and ninety shekels", "each kitchen hub: six hundred and sixty shekels, plus ninety shekels a month"]);
    expect(wire.say.totals).toEqual(["the one-time total: five thousand three hundred and sixty shekels", "the monthly total: one hundred and eighty shekels a month"]);
    expect(wire.present_price.from).toBe("platform default");
    expect(JSON.stringify(wire.say)).not.toMatch(/VAT/);
    expect(wire.facts.vat).toMatchObject({ amounts_said: "before VAT", rate: "18%" });
    expect(wire.say.then).toBe("one closing question");
    // Nothing after the contract: the stage sits in facts, cut to its title, its "Moves on when" and its prices line.
    const stage = String(wire.facts.stage);
    expect(stage).toMatch(/^## Stage now: 5 Order form/);
    expect(stage).not.toMatch(/^Do:/m);
    expect(stage).toContain("Prices: state a price only from the quote result");
    expect(ev.item.output.indexOf('"say"')).toBeLessThan(ev.item.output.indexOf('"present_price"'));
    expect(ev.item.output.indexOf('"present_price"')).toBeLessThan(ev.item.output.indexOf('"next"'));
    expect(ev.item.output).not.toContain("scheduling");
  });

  it("the next result carries the stage whole again (the cut one is not counted as delivered)", async () => {
    const c = await call();
    await quoted(c);
    await c.buyerSays("Does the hub need wifi?");
    const r = await c.tool("search_catalog", { query: "hub" });
    expect(String(r.stage ?? (r.facts as Record<string, unknown> | undefined)?.stage)).toMatch(/^Do: /m);
  });
});

describe("6. GEMINI_SILENT_SAVES", () => {
  it("off: a plain save after the agent spoke has no scheduling field", async () => {
    expect(GEMINI_SILENT_SAVES).toBe(false);
    const c = await call();
    await c.buyerSays("We have two sites.");
    await c.agentSays("Got it. How many fridges?");
    const r = await c.tool("update_deal_state", save("2"));
    expect(r.facts).toMatchObject({ reply_needed: false });
    expect(r.scheduling).toBeUndefined();
  });
});
