/**
 * Buyer voice calls run exactly as voice test calls (owner decisions of 4 Dec 2026): the lean prompt
 * (lib/voice-guarded/lean.ts) and every behaviour that was gated to test calls (lib/voice/settings.ts LEAN_BUYER_CALLS,
 * leanSalesFor), and a buyer call on a published version runs with exactly the configuration a test-lab call on that
 * same version runs with. Polar demo seed, the guarded engine, PGlite and a fake realtime model: no paid call.
 *
 * Allowed differences between a test call and a buyer call (asserted below, nothing else may differ):
 * - the session row: is_test, started_by_user_id (the lab's user; a buyer has none) and the ticket;
 * - logSessionAck in the session config: a debug log of the provider's session-updated on GPT test calls (lab trace);
 * - the socket's tool steps and playback lines to the browser (lab trace; lib/voice/socket.ts), the lab's hourly
 *   test-call limit, "not counted in reports" and the test banners (lab UI), the draft-version choice and the engine
 *   select of the lab (both off the buyer path); none of them reach the engine or the model.
 * The rollback (the buyer switches off: today's Classic buyer call, byte for byte): voice-lean-buyers-rollback.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { agentVersions, users, type User } from "@/db/schema";
import {
  CALL_WIRING_V2_FOR_BUYER_CALLS, ELEVEN_REALTIME_FOR_BUYER_CALLS, FREE_RECORDING_NOTICE_FOR_BUYER_CALLS, GEMINI_TURN_TAKING_FOR_BUYER_CALLS, LANGUAGE_LOCK_FOR_BUYER_CALLS,
  LEAN_BUYER_CALLS, leanSalesFor, NATURAL_VOICE_FOR_BUYER_CALLS, ONE_VOICE_QUEUE_FOR_BUYER_CALLS, SMART_TURN_END_FOR_BUYER_CALLS, THINKING_EFFORT_FOR_BUYER_CALLS,
  VOICE_LEAN_PROMPT_FOR_BUYER_CALLS, voiceLeanFor,
} from "@/lib/voice/settings";
import { PARALLEL_TOOL_CALLS_FOR_BUYER_CALLS } from "@/lib/voice/gateway-realtime";
import { ELEVEN_FOR_BUYER_CALLS } from "@/lib/voice-rt-eleven/rule";
import { DIRECT_ROUTE_ON_DESKTOP_FOR_BUYER_CALLS, wantedRoute } from "@/lib/voice/client/output";
import { testOnlyRows } from "@/lib/voice/lab";
import { LEAN_VOICE_HEAD, leanLanguageLines, LEAN_MUST_HOLD } from "@/lib/voice-guarded/lean";
import { HISTORY_HEAD } from "@/lib/voice-guarded/history";
import { LEAN_STAGE_SWAPS } from "@/lib/voice-guarded/lean-stage";
import { QUOTE_STRAIGHT_LINE, RECOMMEND_LINE } from "@/lib/voice-guarded/quote-flow";
import { QUOTE_NEEDS_LINE } from "@/lib/voice-guarded/stage-hints";
import { OPT_OUT_REPLY } from "@/lib/agent/safety";
import { HANDOFF_NEXT } from "@/lib/voice-guarded/result-contract";
import { createTestDb, type TestDb } from "../helpers/db";
import { bareLog, liveVersion, parityCall, parityConversation } from "../helpers/voice-parity";

const GPT = "openai/gpt-realtime-2.1";
const GEMINI = "google/gemini-3.8-live";
/** A lean call's prices line before the quote (unit_prices_when at its default). */
const LEAN_PRICES_FROM_QUOTE = LEAN_STAGE_SWAPS.find((s) => s.label === "prices from the quote")!.to;

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: User;
let acc: string;
let versionId: string;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [admin] = await db.insert(users).values({ clerkId: "c_lb", email: "lb@platform.test", role: "super_admin" }).returning();
  const { createDemoAccount } = await import("@/lib/demo/seed");
  const a = await createDemoAccount(db, admin, { name: "Polar Demo", ownerEmail: "owner-lb@platform.test", now: new Date(Date.UTC(2026, 10, 26, 8, 0, 0)) });
  if (!a.ok) throw new Error("refused");
  acc = a.summary.accountId;
  versionId = (await liveVersion(db, acc)).id;
}, 180_000);
afterAll(async () => t.close());

/** The published version's voice settings (every control that differed between test and buyer calls set). */
async function setVoice(settings: Record<string, unknown>) {
  await db.update(agentVersions).set({ voiceSettings: settings as never }).where(eq(agentVersions.id, versionId));
}

/** A test call and a buyer call on the same published version, run the same way. */
async function pair(o: { language: string; modelId: string; mode?: "scripted" | "live" }) {
  const out = [];
  for (const buyer of [false, true]) {
    const conv = await parityConversation(db, acc, admin, { versionId, language: o.language, buyer });
    const call = await parityCall(db, conv.sessionId, o.modelId, o.mode ?? "live");
    out.push({ ...conv, call });
  }
  return { test: out[0], buyer: out[1] };
}

/** A session config without its instructions and the one allowed difference (logSessionAck: lab debug log). */
const cfgOf = (cfg: Record<string, unknown>) => {
  const { logSessionAck: _ack, ...rest } = cfg;
  return rest;
};

/** The engine's own per-call log lines that say what runs (feature switches, instructions, opener, recording). */
const FEATURE_LOG = /^(engine=|instructions: lean|sales profile:|opener:|output queue:|language lock:|languages:|recording |model connected|reconnect|.*lean instructions \(V2\))/;
const features = (logs: string[]) => logs.map(bareLog).filter((l) => FEATURE_LOG.test(l)).map((l) => l.replace(/ in \d+ms/, " in <ms>"));

describe("the switches (owner decision, 4 Dec 2026)", () => {
  it("the lean prompt and call wiring v2 are on for buyer calls; every buyer constant follows LEAN_BUYER_CALLS", () => {
    expect(VOICE_LEAN_PROMPT_FOR_BUYER_CALLS).toBe(true);
    expect(CALL_WIRING_V2_FOR_BUYER_CALLS).toBe(true);
    expect(LEAN_BUYER_CALLS).toBe(true);
    expect(leanSalesFor(false)).toBe(true);
    expect(leanSalesFor(true)).toBe(true);
    expect(leanSalesFor(false, false)).toBe(false);
    expect(voiceLeanFor(false, false)).toBe(true);
    expect([
      ONE_VOICE_QUEUE_FOR_BUYER_CALLS, LANGUAGE_LOCK_FOR_BUYER_CALLS, NATURAL_VOICE_FOR_BUYER_CALLS, FREE_RECORDING_NOTICE_FOR_BUYER_CALLS,
      GEMINI_TURN_TAKING_FOR_BUYER_CALLS, SMART_TURN_END_FOR_BUYER_CALLS, THINKING_EFFORT_FOR_BUYER_CALLS, ELEVEN_REALTIME_FOR_BUYER_CALLS,
      PARALLEL_TOOL_CALLS_FOR_BUYER_CALLS, ELEVEN_FOR_BUYER_CALLS, DIRECT_ROUTE_ON_DESKTOP_FOR_BUYER_CALLS,
    ]).toEqual(Array(11).fill(true));
    // The desktop browser plays a buyer call on the same route as a test call.
    expect(wantedRoute({ phone: false, testCall: false })).toBe(wantedRoute({ phone: false, testCall: true }));
    // The Voice settings panel says nothing is test-only any more.
    expect(testOnlyRows(GPT)).toEqual([]);
    expect(testOnlyRows(GEMINI)).toEqual([]);
  });
});

describe("a buyer call on a published version runs with exactly a test-lab call's configuration", () => {
  it("every voice control set (GPT-Realtime 2.1, voice, pace, fillers, length, smart turn ending, thinking, sales profile, picture, ElevenLabs speech): identical", async () => {
    await setVoice({
      model: GPT, voice: "coral", pace: "slower", fillers: false, maxCallSec: 300, style: "patient", pauseMs: 800, interrupt: "high",
      turnEnd: "smart", thinking: "high", salesProfile: "closer", agentPicture: "avatar1", speech: "elevenlabs", elevenStability: 0.5,
    });
    const { test, buyer } = await pair({ language: "en", modelId: GPT });
    // The session rows: the same version, model, mode and settings (engine, speech); only is_test and the user differ.
    const row = (r: typeof test.row) => ({ version: r.agentVersionId, model: r.model, mode: r.mode, settings: r.settings, status: r.status });
    expect(row(buyer.row)).toEqual(row(test.row));
    expect(buyer.row.agentVersionId).toBe(versionId);
    expect(buyer.row.settings).toMatchObject({ engine: "guarded", speech: "elevenlabs" });
    expect([test.row.isTest, buyer.row.isTest, buyer.row.startedByUserId]).toEqual([true, false, null]);
    // The session config the model gets: the instructions byte for byte, the tools and their descriptions, the voice,
    // pace, turn-taking, smart turn ending, thinking effort, parallel tool calls, language: all the same.
    const tc = test.call.model.conns[0].cfg as unknown as Record<string, unknown>;
    const bc = buyer.call.model.conns[0].cfg as unknown as Record<string, unknown>;
    expect(bc.instructions).toBe(tc.instructions);
    expect(cfgOf(bc)).toEqual(cfgOf(tc));
    expect(bc).toMatchObject({ voice: "coral", pace: "slower", semanticVad: { eagerness: "low" }, reasoningEffort: "high", parallelToolCalls: true });
    // The one allowed difference: the lab's session-ack log line (debug).
    expect([tc.logSessionAck, bc.logSessionAck]).toEqual([true, undefined]);
    // Lean, with the sales profile's block.
    expect(String(bc.instructions)).toContain(`\n${LEAN_VOICE_HEAD}\n`);
    expect(String(bc.instructions)).toContain("## How you sound");
    // The opener, the engine's switches (queue, lock, lean, profile, recording) and the call's length: the same.
    expect(buyer.call.model.conns[0].responses).toEqual(test.call.model.conns[0].responses);
    expect(features(buyer.call.logs)).toEqual(features(test.call.logs));
    expect(features(buyer.call.logs)).toEqual(expect.arrayContaining([
      expect.stringMatching(/^output queue: on/), expect.stringMatching(/^language lock: on/), expect.stringMatching(/^instructions: lean \(V2\)/),
      expect.stringMatching(/^sales profile: /),
    ]));
    const maxSec = (c: typeof test.call) => (c.engine as unknown as { maxSec: number }).maxSec;
    expect(maxSec(buyer.call)).toBe(maxSec(test.call));
    expect(maxSec(buyer.call)).toBe(300);
    await test.call.end();
    await buyer.call.end();
  });

  it("default settings, Gemini: identical (instructions, tools, config, opener, switches)", async () => {
    await setVoice({});
    const { test, buyer } = await pair({ language: "en", modelId: GEMINI, mode: "scripted" });
    const tc = test.call.model.conns[0].cfg as unknown as Record<string, unknown>;
    const bc = buyer.call.model.conns[0].cfg as unknown as Record<string, unknown>;
    expect(bc.instructions).toBe(tc.instructions);
    expect(cfgOf(bc)).toEqual(cfgOf(tc));
    expect(buyer.call.model.conns[0].responses).toEqual(test.call.model.conns[0].responses);
    expect(features(buyer.call.logs)).toEqual(features(test.call.logs));
    await test.call.end();
    await buyer.call.end();
  });
});

describe("buyer calls with the lean prompt: what must still hold", () => {
  it("English and Hebrew: the lean instructions (~12k chars, not Classic's ~46k), each must-hold rule, the call's language lines", async () => {
    await setVoice({});
    for (const language of ["en", "he"]) {
      const { test, buyer } = await pair({ language, modelId: GEMINI, mode: "scripted" });
      const text = buyer.call.model.conns[0].cfg.instructions;
      expect(text, language).toBe(test.call.model.conns[0].cfg.instructions);
      expect(text.length, language).toBeLessThan(13_000);
      expect(buyer.call.logs.some((l) => l.includes(`instructions: lean (V2) chars=${text.length}`)), language).toBe(true);
      for (const [marker, words] of Object.entries(LEAN_MUST_HOLD)) expect(text.includes(words), `${language}: must-hold rule missing: ${marker}`).toBe(true);
      expect(text, language).toContain(`\n${leanLanguageLines(language, ["en", "he"])[0]}\n`);
      // switch_language is the one way the language changes (the language lock).
      expect(buyer.call.model.conns[0].cfg.tools.map((x) => x.name), language).toContain("switch_language");
      await test.call.end();
      await buyer.call.end();
    }
  });

  it("the welcome: the disclosure (automated assistant) and the free recording notice in the agent's own words, in the first line", async () => {
    await setVoice({});
    const { buyer } = await pair({ language: "en", modelId: GEMINI, mode: "scripted" });
    const [welcome] = buyer.call.model.conns[0].responses;
    expect(welcome).toContain("that you are the automated assistant of");
    expect(welcome).toContain("that calls may be recorded for quality review");
    expect(welcome).toContain("required in this first line");
    expect(buyer.call.logs.some((l) => l.includes("recording on:"))).toBe(true);
    await buyer.call.end();
  });

  it("the safety plays on a buyer call: the opt-out reply word for word then end_call, the hand-off asks first and the call goes on", async () => {
    await setVoice({});
    const { test, buyer } = await pair({ language: "en", modelId: GEMINI, mode: "scripted" });
    const results = [];
    for (const c of [test.call, buyer.call]) {
      await c.buyerSays("Please get me a person, and then stop contacting me.");
      const handoff = await c.tool("hand_off_to_human", { reason: "The buyer asked for a person", summary: "Wants a person", suggested_reply: "" });
      const optOut = await c.tool("record_opt_out", { reason: "The buyer asked not to be contacted" });
      results.push({ handoff, optOut });
    }
    // The same results as a test call's (the result contract).
    expect(JSON.stringify(results[1])).toBe(JSON.stringify(results[0]));
    expect(results[1].optOut).toMatchObject({ say: { exact: OPT_OUT_REPLY.en, then: "nothing else" }, next: ["end_call"] });
    expect(results[1].handoff).toMatchObject({ next: [...HANDOFF_NEXT] });
    await test.call.end();
    await buyer.call.end();
  });

  it("a tool sequence gives a buyer call exactly a test call's results (results as data, the stage, the contract)", async () => {
    await setVoice({});
    const SEQUENCE: [string, unknown][] = [
      ["search_catalog", { query: "" }],
      ["update_deal_state", { fields: { sites: 2 }, price_asked: true }],
      ["check_fit", { lines: [{ sku: "SNS-200", qty: 2 }], sites: 1 }],
      ["lookup_knowledge", { query: "zzqx unknown widget compatibility" }],
      ["create_quote", { lines: [{ sku: "SNS-200", qty: 2 }] }],
      ["send_order_form", { quote: "Q-1" }],
    ];
    const { test, buyer } = await pair({ language: "en", modelId: GEMINI, mode: "scripted" });
    const out: unknown[][] = [[], []];
    for (const [i, c] of [test.call, buyer.call].entries()) {
      await c.buyerSays("Hi. How much for two fridge sensors?");
      for (const [name, args] of SEQUENCE) out[i].push({ name, result: await c.tool(name, args) });
    }
    const strip = (v: unknown) => JSON.stringify(v).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>");
    expect(strip(out[1])).toBe(strip(out[0]));
    // Notes the engine sent (price question, stage) the same too.
    expect(buyer.call.conn().notes).toEqual(test.call.conn().notes);
    await test.call.end();
    await buyer.call.end();
  });
});

describe("the reconnect (a wake or the provider's going-away): lean plus the conversation so far, never the long prompt", () => {
  it("test call and buyer call alike: the second connection is lean, with the whole conversation; identical between them", async () => {
    await setVoice({});
    const { test, buyer } = await pair({ language: "en", modelId: GEMINI, mode: "scripted" });
    for (const c of [test.call, buyer.call]) {
      await c.buyerSays("Hi, we run two restaurants with four fridges each.");
      await c.agentSays("Got it, two restaurants and four fridges each. What do you need to monitor?");
      await c.reconnect();
      expect(c.model.conns.length).toBe(2);
    }
    const first = buyer.call.model.conns[0].cfg.instructions;
    const again = buyer.call.model.conns[1].cfg.instructions;
    expect(again).toBe(test.call.model.conns[1].cfg.instructions);
    expect(again).toContain(`\n${LEAN_VOICE_HEAD}\n`);
    expect(again).toContain(`\n${HISTORY_HEAD}`);
    expect(again).toContain("two restaurants with four fridges each");
    // Lean plus the conversation: far under Classic's ~46k chars, a little over the first connection's.
    expect(again.length).toBeLessThan(first.length + 6_000);
    expect(again.length).toBeLessThan(20_000);
    for (const c of [test.call, buyer.call]) {
      expect(c.logs.some((l) => /reconnect.*: lean instructions \(V2\) chars=\d+ with the conversation so far/.test(l)), c.logs.filter((l) => l.includes("reconnect")).join("\n")).toBe(true);
    }
    await test.call.end();
    await buyer.call.end();
  });

  it("a reconnect at Quote and close before the quote: the instructions' stage block has the tool result's prices line", async () => {
    await setVoice({});
    const { test, buyer } = await pair({ language: "en", modelId: GEMINI, mode: "scripted" });
    const save = (over: Record<string, unknown>) => ({ updates: [], next_step: null, objection: null, recommendation_confirmed: null, price_asked: null, asked: null, ...over });
    const field = (key: string, value: string) => ({ key, value, provenance: "buyer" });
    const stageOf = (r: Record<string, unknown> | undefined) => String(((r?.facts ?? r ?? {}) as Record<string, unknown>).stage ?? "");
    const blockIn = (text: string) => {
      const at = text.indexOf("\n## Stage now: ");
      const end = text.indexOf("\n## ", at + 1);
      return text.slice(at + 1, end < 0 ? undefined : end);
    };
    const pricesLine = (block: string) => block.split("\n").filter((l) => l.startsWith("Prices: "));
    for (const c of [test.call, buyer.call]) {
      await c.buyerSays("Paper logs. We have two kitchens with six fridges in total.");
      await c.tool("update_deal_state", save({ updates: [field("current_monitoring", "Paper logs"), field("sites", "2"), field("fridges", "6")] }));
      await c.agentSays("For two kitchens: six fridge sensors, a kitchen hub in each kitchen and installation. Does that sound right?");
      await c.buyerSays("Yes, that sounds right.");
      const result = stageOf(await c.tool("update_deal_state", save({ recommendation_confirmed: true })));
      expect(result.split("\n")[0]).toBe("## Stage now: 4 Quote and close");
      await c.reconnect();
      expect(c.model.conns.length).toBe(2);
      const again = blockIn(String(c.model.conns[1].cfg.instructions));
      expect(again.split("\n")[0]).toBe("## Stage now: 4 Quote and close");
      // One prices line, the tool result's (lean, unit_prices_when at its default), not the core's "Prices: allowed".
      expect(pricesLine(again)).toEqual([LEAN_PRICES_FROM_QUOTE]);
      expect(pricesLine(result)).toEqual([LEAN_PRICES_FROM_QUOTE]);
      // The instructions' block is the tool result's, line for line, but for the lines a tool result alone adds (the
      // quote flow's lines and what a quote needs: lib/voice-guarded/stage-hints.ts, never in the instructions).
      const own = (l: string) => l === QUOTE_STRAIGHT_LINE || l === RECOMMEND_LINE || l.startsWith(QUOTE_NEEDS_LINE) || / is added automatically for each site: /.test(l);
      expect(again.split("\n")).toEqual(result.split("\n").filter((l) => !own(l)));
    }
    expect(blockIn(String(buyer.call.model.conns[1].cfg.instructions))).toBe(blockIn(String(test.call.model.conns[1].cfg.instructions)));
    await test.call.end();
    await buyer.call.end();
  });
});
