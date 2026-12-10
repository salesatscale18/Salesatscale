/**
 * "Classic + guards" (lib/voice-guarded: today's engine with the Classic model side and today's guards) on PGlite
 * with free fake models and a hand-moved clock. No paid call.
 * (b) Everything sent to the model on a scripted call (session config, tool results, notes, response requests,
 *     typed lines) equals the Classic engine's for the same call, except the listed differences.
 * (c) Each guard fires on its case and is silent otherwise (K1-K4); the quote's spoken summary in English and Hebrew
 *     (K5/K6); the hand-off keeps the call (K7); recording and its notice once (K8); the opener waits for the
 *     browser (K9); one agent at a time (K10).
 * (d) Transcripts are cleaned as Current does (since 26 Nov 2026; stored as said before).
 * The relay runs the guarded engine for a guarded session (logs engine=guarded, keeps it on the session).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { and, asc, eq } from "drizzle-orm";
import { conversations, messages, quotes, rateLimits, toolCalls, users, voiceSessions, type User } from "@/db/schema";
import { parseCreateAccount } from "@/lib/accounts/rules";
import { createAccount } from "@/lib/accounts/service";
import { ensureDraftVersion, readDealState, saveDraftPlaybook } from "@/lib/agent/service";
import type { PlaybookWithOffers, StoredOffer } from "@/lib/agent/offer-settings";
import { ClassicVoiceEngine } from "@/lib/voice-classic/engine";
import { FORM_NOT_AGREED, formNotSentMessage, HANDOFF_RESULT_MESSAGE, HELD_FORM_MESSAGE, HELD_FORM_RULE, HELD_QUOTE_MESSAGE, HELD_QUOTE_SAY, refusedQuoteMessage, searchForCall, VoiceEngine, type VoiceLimits, type VoiceProfile } from "@/lib/voice/engine";
import { GUARDED_PROFILE, GUARDED_SILENT_PROFILE, guardedQuoteMessage } from "@/lib/voice-guarded/profile";
import { guardedCallStage } from "@/lib/voice-guarded/stage-hints";
import { PRICES_AFTER_QUOTE_LINE } from "@/lib/voice-guarded/quote-flow";
import { guardedInstructions, withNaturalVoice } from "@/lib/voice-guarded/instructions";
import { welcomeInstructions } from "@/lib/voice-guarded/welcome";
import { framedQuoteForModel } from "@/lib/voice-guarded/quote-framing";
import { FORM_NOT_AGREED_DATA, HELD_FORM_DATA, HELD_QUOTE_DATA, IMPERATIVE_SENTENCE, KEPT_DATA, orderFormInChatForCall, removalKeepForCall, smallerQuoteHoldForCall } from "@/lib/voice-guarded/results-data";
/** A test call's result as the model gets it, without its stage block (instructions by design): no imperative sentence. */
const noSentence = (r: Record<string, unknown>) => {
  const { stage: _s, ...own } = r;
  void _s;
  expect(JSON.stringify(own)).not.toMatch(IMPERATIVE_SENTENCE);
};

import { realtimeTools as currentTools, SWITCH_LANGUAGE_TOOL } from "@/lib/voice/tool-schema";
import { flushAsync, ManualClock, type RealtimeConnection, type RealtimeEvent, type RealtimeModel, type RealtimeSessionConfig } from "@/lib/voice/realtime";
import { micPcm, SCRIPTED_MARKER, ScriptedRealtime, type ScriptedConnection } from "@/lib/voice/scripted-realtime";
import { createVoiceSession, startVoiceTestConversation, voiceSessionSummary } from "@/lib/voice/service";
import { textTurnBlocked } from "@/lib/voice/one-agent";
import { handleVoiceSocket, type VoiceSocket } from "@/lib/voice/socket";
import { MemoryRecordingStore } from "@/lib/voice/recording";
import { RECORDING_ASKED_ONLY, RECORDING_NOTICE, recordedCallRule } from "@/lib/voice/recording-settings";
import { ServerEventMapper } from "@/lib/voice/gateway-realtime";
import type { VoiceLog } from "@/lib/voice/log";
import { createTestDb, type TestDb } from "../helpers/db";
import { seedCatalog, seedPricing } from "../helpers/pricing";

// These tests pin the Current call instructions of a test call (Classic + guards / call wiring v2 without the lean
// prompt): kept intact behind VOICE_LEAN_FOR_TEST_CALLS (lib/voice/settings.ts), switched off here. The lean test call
// is pinned in tests/integration/voice-lean.test.ts.
// Buyer-call assertions in this file pin the ROLLBACK (the 4 Dec 2026 buyer switches off, tests/helpers/buyer-switches.ts):
// flipping VOICE_LEAN_PROMPT_FOR_BUYER_CALLS and CALL_WIRING_V2_FOR_BUYER_CALLS back restores them. Buyer calls with the
// switches on run exactly as test calls: voice-lean-buyers.test.ts.
vi.mock("@/lib/voice/settings", async (importOriginal) => ({ ...(await import("../helpers/buyer-switches")).buyerSwitchesOff(await importOriginal<typeof import("@/lib/voice/settings")>()), VOICE_LEAN_FOR_TEST_CALLS: false, RESULT_CONTRACT_PILOT: false }));

const SCRIPTED = { VOICE_REALTIME: "scripted" };
const QUIET: VoiceLimits = { standbyAfterQuietMs: 600_000, env: {} };

const memLog = () => {
  const lines: string[] = [];
  const log: VoiceLog = { info: (l) => lines.push(l), warn: (l) => lines.push(l), error: (l) => lines.push(l) };
  return { lines, log };
};

/** A model whose events the test emits by hand; records everything the engine sends it. */
class FakeModel implements RealtimeModel {
  readonly mode = "scripted" as const;
  readonly modelId = "google/gemini-3.8-live";
  readonly conns: { cfg: RealtimeSessionConfig; emit: (e: RealtimeEvent) => void; results: { name: string; result: Record<string, unknown> }[]; responses: (string | undefined)[]; notes: string[] }[] = [];
  async connect(cfg: RealtimeSessionConfig, onEvent: (e: RealtimeEvent) => void): Promise<RealtimeConnection> {
    const c = { cfg, emit: onEvent, results: [] as { name: string; result: Record<string, unknown> }[], responses: [] as (string | undefined)[], notes: [] as string[] };
    this.conns.push(c);
    return {
      sendAudio: () => undefined, sendText: () => undefined, close: () => undefined,
      requestResponse: (t) => void c.responses.push(t), sendNote: (n) => void c.notes.push(n),
      sendToolResult: (_id, name, result) => void c.results.push({ name, result: result as Record<string, unknown> }),
    };
  }
}

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let me: User;
let acc: string;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [me] = await db.insert(users).values({ clerkId: "g", email: "g@p.test", firstName: "Gil", role: "super_admin" }).returning();
  const p = parseCreateAccount({ tradeName: "Acme", market: "IL", languages: ["en", "he"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: "g-acme@x.test" });
  if (!p.ok) throw new Error();
  acc = (await createAccount(db, { userId: me.id, actingAs: false }, p.value)).account.id;
  await seedCatalog(db, acc, [
    { sku: "SEAT-M", name: "User seat", unit: "seat", plainName: "user seat" },
    { sku: "SENSOR", name: "Temperature sensor", unit: "unit" },
    { sku: "GATEWAY", name: "Gateway", unit: "unit", plainName: "kitchen hub" },
  ], [
    // Each site needs a user seat (catalog site data): "one location" grounds one seat on every call, so the scripted
    // ready_buyer call runs as before on a test call too (call wiring v2: no site data, no grounding by the site count).
    { kind: "requires", sku: "SEAT-M", oneOf: ["SEAT-M"], perSite: true },
  ]);
  // The sensor: ₪450 once and ₪17.70 a month each (VAT included): six of them are ₪106.20 a month.
  await seedPricing(db, acc, [{ sku: "SEAT-M", oneTime: 10_000 }, { sku: "SENSOR", oneTime: 45_000, recurring: 1_770 }, { sku: "GATEWAY", oneTime: 90_000 }], { userId: me.id });
  const { saveLegalSection } = await import("@/lib/orders/settings");
  await saveLegalSection(db, acc, me.id, { sectionKey: "sales_terms", title: "Sales terms", language: "en", body: "Terms" });
  await ensureDraftVersion(db, acc);
});
afterAll(async () => t.close());
beforeEach(async () => void (await db.delete(rateLimits)));

const thread = (id: string) => db.select().from(messages).where(eq(messages.conversationId, id)).orderBy(asc(messages.createdAt));
const sessionRow = async (id: string) => (await db.select().from(voiceSessions).where(eq(voiceSessions.id, id)))[0];

/** A scripted call on Classic, guarded or Current (same account, same scenario, same driving). */
async function scriptedCall(engine: "classic" | "guarded" | "current", o: { scenario?: string | null; markers?: "with_text" | "only"; store?: MemoryRecordingStore | null; conversationId?: string; waitAudio?: boolean } = {}) {
  const conversationId = o.conversationId ?? (await startVoiceTestConversation(db, acc, me.id, { scenario: o.scenario ?? null, language: "en" }))!.conversationId;
  const s = await createVoiceSession(db, { accountId: acc, conversationId, userId: me.id, isTest: true }, { env: SCRIPTED, ...(engine === "current" ? {} : { engine }) });
  if (!s.ok) throw new Error(s.reason);
  const clock = new ManualClock(Date.UTC(2026, 10, 23, 10, 0, 0));
  const model = new ScriptedRealtime({ clock, ...(o.markers ? { markers: o.markers } : {}) });
  const sent: unknown[] = [];
  const { lines, log } = memLog();
  const limits = { ...QUIET, ...(o.waitAudio ? { waitForClientAudio: true } : {}) };
  const deps = { db, model, sessionId: s.sessionId, send: (m: unknown) => void sent.push(m), clock, limits, log };
  const store = o.store === undefined ? null : o.store;
  const e = engine === "classic" ? new ClassicVoiceEngine(deps)
    : new VoiceEngine({ ...deps, recording: { store, reason: store ? "test store" : "no store (test)" }, ...(engine === "guarded" ? { profile: GUARDED_PROFILE } : {}) });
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
  return { ...s, conversationId, engine: e, clock, model, lines, run, speak, settle, end };
}

/** Everything a scripted call sent to the model, per connection. */
function modelStream(model: ScriptedRealtime) {
  return model.connections.map((c: ScriptedConnection) => ({
    cfg: { ...c.cfg }, responses: [...c.sent.responses], texts: [...c.sent.texts], notes: [...c.notes],
    toolResults: c.sent.toolResults.map((r) => ({ callId: r.callId, name: r.name, result: structuredClone(r.result) as Record<string, unknown> })),
  }));
}
type Stream = ReturnType<typeof modelStream>;

/** Ids and quote numbers differ between two calls; nothing else may. */
const normalize = (v: unknown) => JSON.parse(JSON.stringify(v)
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>")
  .replace(/Q-\d+/g, "Q-N")
  // A test call's quote is "T-<n>" (lib/quotes/numbers.ts): masked as its own form.
  .replace(/\bT-\d+/g, "T-N")
  .replace(/\/f\/[A-Za-z0-9_-]+/g, "/f/<token>"));

describe("Classic + guards", () => {
  it("(b) the model-facing stream equals Classic's for the same scripted call, except the listed differences", async () => {
    const drive = async (c: Awaited<ReturnType<typeof scriptedCall>>) => {
      c.engine.onClientMessage({ t: "ready" });
      await c.run(15_000);
      await c.speak();
      await c.run(30_000);
      await c.speak();
      await c.run(30_000);
      await c.end();
    };
    const classic = await scriptedCall("classic", { scenario: "ready_buyer" });
    await drive(classic);
    const guarded = await scriptedCall("guarded", { scenario: "ready_buyer" });
    await drive(guarded);
    const a = modelStream(classic.model);
    const g = modelStream(guarded.model);
    expect(a).toHaveLength(1);
    expect(g).toHaveLength(1);

    // The listed differences (and only these):
    const expected: Stream = structuredClone(a);
    const gq = g[0].toolResults.find((r) => r.name === "create_quote")!.result;
    for (const conn of expected) {
      // 1. Instructions: Classic's plus the guarded lines (tests/unit/voice-guarded-instructions.test.ts lists them).
      // (and, on a test call, call wiring v2's quote-flow sentence swaps: lib/voice-guarded/quote-flow.ts; B1: the
      // objection method and the non-safety objection cards out, the 5-line rule in: lib/voice-guarded/objection-card.ts).
      // (B3: on a fresh test call the opener is named as the reference, and the welcome is asked for as a checklist with
      // Classic's opener as its reference: checked below.)
      // (L: Classic's language sentences replaced by the language rule; the call's languages are Acme's, en and he.)
      // (W2: the quoted examples as descriptions: lib/voice-guarded/wording.ts.)
      // (Natural voice, a test call on a model that speaks itself: the style line, NATURAL_VOICE_FOR_BUYER_CALLS off.)
      conn.cfg.instructions = welcomeInstructions(withNaturalVoice(guardedInstructions(conn.cfg.instructions, { recorded: false, quoteFlow: true, objections: { playbook: {}, openBlock: "" }, languages: { call: "en", languages: ["en", "he"] }, described: { playbook: {} }, toolResults: true })));
      const classicOpener = /"(.*)"$/.exec(String(conn.responses[0]))![1];
      expect(g[0].responses[0]).toMatch(/^The call has just connected\. Speak first, in one short turn, in English\./);
      expect(g[0].responses[0]).toContain(` The topic and the question come from the written opener: "${classicOpener}"`);
      conn.responses = [...g[0].responses];
      // 2. Tools: Classic's plus order_form_status (K12).
      // (L, a test call: switch_language.)
      conn.cfg.tools = [...conn.cfg.tools, currentTools("openai").find((x) => x.name === "order_form_status")!, ...currentTools("openai", [SWITCH_LANGUAGE_TOOL])];
      for (const r of conn.toolResults) {
        // 3. create_quote, a ready quote: the spoken summary (say_this) and the message asking to say it (K5/K6).
        // (A test call, C1/C2: say_this item by item, totals last; lines_spoken and its line in the message.)
        // (W1, an audio-out model on a test call: no say_this. Results as data, 1 Dec 2026: no message and no up-front
        // totals; say_in_order in the seller's order, short labels, lines_spoken.)
        if (r.name === "create_quote") {
          r.result = framedQuoteForModel(r.result, {
            sayInOrder: gq.say_in_order as string[], orderLabel: String(gq.order), linesSpoken: gq.lines_spoken as unknown[],
            linesBasis: typeof gq.lines_basis === "string" ? gq.lines_basis : null, deliveryBy: String(gq.delivery),
          });
        }
        // (Results as data, a test call: the order form in the chat as facts and labels, no message.)
        if (r.name === "send_order_form") r.result = orderFormInChatForCall(r.result);
        // 4. Every result (since 27 Nov 2026, every call): no internal id (create_quote's quote_id, quote_message_id).
        if (r.name === "create_quote") {
          delete r.result.quote_id;
          delete r.result.quote_message_id;
        }
        // 5. A test call (call wiring v2, CALL_WIRING_V2_FOR_BUYER_CALLS off): every other result carries the step
        // (asserted below; tests/integration/voice-call-wiring.test.ts covers it).
        const own = g[0].toolResults.find((x) => x.callId === r.callId)!.result;
        // 7. ...search_catalog gives no money on a call (call wiring v2, the quote flow).
        if (r.name === "search_catalog") r.result = searchForCall(r.result);
        if (r.name !== "update_deal_state") r.result = { ...r.result, stage: own.stage };
        // 6. ...and update_deal_state's block in the call's quote flow (lib/voice-guarded/quote-flow.ts) and what a
        // quote needs (nothing named yet: the rule only).
        else r.result = { ...r.result, stage: await guardedCallStage(String(r.result.stage), async () => ({ known: false, notGiven: [], perSiteAdded: [] })) };
      }
    }
    expect(normalize(g)).toEqual(normalize(expected));
    expect(g[0].toolResults.map((r) => String(r.result.stage).split("\n")[0])).toEqual([
      "## Stage now: 4 Quote and close", "unchanged: 4 Quote and close", "## Stage now: 5 Order form", "## Stage now: 6 After",
    ]);

    // What was compared: the opener request, four tool results (update_deal_state with its full stage block, T1),
    // no notes, no typed lines. The guards stayed silent (the buyer asked for the form; nothing lowered or removed).
    expect(g[0].responses).toHaveLength(1);
    expect(a[0].responses[0]).toMatch(/^The call has just connected\. Say your opening line now/);
    expect(g[0].toolResults.map((r) => r.name)).toEqual(["update_deal_state", "search_catalog", "create_quote", "send_order_form"]);
    expect(String(g[0].toolResults[0].result.stage)).toMatch(/^## Stage now: /);
    expect(g[0].toolResults[3].result).toMatchObject({ ok: true, link: "shown in the chat" });
    expect(g[0].toolResults[0].result.kept_as_buyer_said).toBeUndefined();
    // A test call (call wiring v2, C1; W1 on an audio-out model): no say_this, the amount phrases, the totals last; the
    // scripted model said them as given, so the check after its reply passed and no correction went out.
    expect(gq.say_this).toBeUndefined();
    expect((gq.say_in_order as string[]).at(-1)).toBe("the total today: one hundred shekels, including VAT");
    expect(guarded.lines.some((l) => l.endsWith("quote framing: ok (audio)"))).toBe(true);
    // The stored threads have the same shape.
    const shape = async (id: string) => (await thread(id)).map((m) => `${m.actor}${m.voiceSessionId ? ":call" : ""}`);
    expect(await shape(guarded.conversationId)).toEqual(await shape(classic.conversationId));
    // The engine is on the session and in the logs; the call is recorded per the account (here: no store).
    const row = await sessionRow(guarded.sessionId);
    expect(row.settings).toMatchObject({ engine: "guarded" });
    expect((await voiceSessionSummary(db, acc, guarded.conversationId))?.engine).toBe("guarded");
    expect(guarded.lines.some((l) => /^\[voice\] \w{8} engine=guarded$/.test(l))).toBe(true);
    expect(guarded.lines.some((l) => / ended reason=user_hangup .* engine=guarded$/.test(l))).toBe(true);
  });

  describe("(c) the guards", () => {
    async function fakeCall(lines: { actor: "agent" | "buyer"; body: string; ageMs: number }[] = [], limits: VoiceLimits & { buyer?: boolean } = {}, profile: VoiceProfile | null = GUARDED_PROFILE) {
      const c = (await startVoiceTestConversation(db, acc, me.id, { scenario: null }))!;
      for (const l of lines) await db.insert(messages).values({ accountId: acc, conversationId: c.conversationId, actor: l.actor, body: l.body, language: "en", createdAt: new Date(Date.now() - l.ageMs) });
      const s = await createVoiceSession(db, { accountId: acc, conversationId: c.conversationId, userId: me.id, isTest: true }, { env: SCRIPTED, ...(profile ? { engine: profile.engine as "guarded" | "guarded_silent" } : {}) });
      if (!s.ok) throw new Error(s.reason);
      // A buyer call: the same session, not a test.
      if (limits.buyer) await db.update(voiceSessions).set({ isTest: false }).where(eq(voiceSessions.id, s.sessionId));
      const clock = new ManualClock();
      const model = new FakeModel();
      const { lines: logs, log } = memLog();
      const sent: unknown[] = [];
      const engine = new VoiceEngine({ db, model, sessionId: s.sessionId, clock, send: (m) => void sent.push(m), log, limits: { ...QUIET, ...limits }, recording: { store: null, reason: "test" }, ...(profile ? { profile } : {}) });
      const settle = async () => {
        for (let i = 0; i < 4; i++) {
          await flushAsync();
          await engine.idle();
        }
      };
      const run = (ms: number) => clock.advance(ms, settle);
      return {
        ...s, conversationId: c.conversationId, leadId: c.leadId, clock, model, engine, logs, sent, settle, run,
        startNow: async () => { await engine.start(); await settle(); },
        emit: (e: RealtimeEvent) => model.conns.at(-1)!.emit(e),
        said: async (text: string) => {
          model.conns.at(-1)!.emit({ type: "audio", pcm: new Uint8Array(480) });
          model.conns.at(-1)!.emit({ type: "agent-transcript", text, final: true });
          model.conns.at(-1)!.emit({ type: "turn-done" });
          await run(300);
        },
        buyer: async (text: string) => { engine.onClientMessage({ t: "text", text }); await run(300); },
        tool: async (callId: string, name: string, args: unknown) => {
          model.conns.at(-1)!.emit({ type: "tool-call", callId, name, args });
          await run(500);
          return model.conns.at(-1)!.results.filter((r) => r.name === name).at(-1)!.result;
        },
        end: async () => { engine.onClientMessage({ t: "end" }); await settle(); },
      };
    }
    const noUpdate = { updates: [], next_step: null, objection: null, recommendation_confirmed: null, price_asked: null, asked: null };
    const quoteArgs = (lines: { sku: string; qty: number }[], extra: Record<string, unknown> = {}) => ({ lines, discount_percent: 0, offer: null, sites: null, remove_auto_added: null, exception: null, headline: null, assumed: null, ...extra });
    /**
     * Offers (part 2, tests/helpers/offers.ts primeOffers on a call): the first quote has no discount, the price
     * objection is recorded and check_offer runs; a discount above what it returned is then a quote held for approval.
     */
    const offersFirst = async (c: { tool: (id: string, name: string, args: unknown) => Promise<Record<string, unknown>> }, lines: { sku: string; qty: number }[]) => {
      // Its own headline: an identical later call would be a duplicate to the run-once guard (silent probe).
      const first = await c.tool("q0", "create_quote", quoteArgs(lines, { headline: "The sensors you asked about" }));
      expect(first, JSON.stringify(first)).toMatchObject({ ok: true, status: "ready" });
      await c.tool("o0", "update_deal_state", { ...noUpdate, objection: { play: "too_expensive", buyer_words: "ten percent off", step: 4, attempt: true, status: "open" } });
      const offer = await c.tool("o1", "check_offer", { quote: String(first.quote).split(" ")[0], reason: "next", lines: null, sites: null });
      expect(offer, JSON.stringify(offer)).toMatchObject({ ok: true });
      return { first, offer };
    };

    it("K1: send_order_form held on a vague yes (Current's refusal); sent after the buyer asks for it", async () => {
      const c = await fakeCall();
      await c.startNow();
      await c.said("If the price worked, is anything else in the way?");
      await c.buyer("Yeah, I guess so. I need a solution.");
      const held = await c.tool("f1", "send_order_form", { quote: "Q-1" });
      expect(held).toMatchObject({ ok: false, rule: "Not agreed yet" });
      // A test call (results as data, 1 Dec 2026): the refusal as facts and labels, never a success.
      expect(held).toMatchObject({ ...FORM_NOT_AGREED_DATA, form_sent: false, form_in_chat: false });
      expect(held.message).toBeUndefined();
      noSentence(held);
      expect(c.logs.some((l) => l.endsWith("tool send_order_form held: the buyer has not agreed to it yet"))).toBe(true);
      // Silent otherwise: the buyer asks for it; the tool runs (its own result, unchanged: no quote yet here).
      await c.buyer("Please send me the order form.");
      const ran = await c.tool("f2", "send_order_form", { quote: "Q-1" });
      expect(ran.rule).not.toBe("Not agreed yet");
      expect(ran.why).not.toBe(FORM_NOT_AGREED_DATA.why);
      await c.end();
      // Both calls are recorded with the call's line; the held one as refused.
      const rows = await db.select().from(toolCalls).where(eq(toolCalls.conversationId, c.conversationId)).orderBy(asc(toolCalls.createdAt), asc(toolCalls.sequence));
      expect(rows.filter((x) => x.name === "send_order_form").map((x) => x.outcome)[0]).toBe("refused");
    });

    it("a quote held for approval: say_this first, no figure of the quote, the order form refused until a ready quote (Current, guarded, silent; English and Hebrew)", async () => {
      for (const profile of [null, GUARDED_PROFILE, GUARDED_SILENT_PROFILE]) {
        for (const he of [false, true]) {
          // Current (no profile, no switch_language): without the language lock, a Hebrew line switches the call.
          const c = await fakeCall([], profile ? {} : { languageLock: false }, profile);
          await c.startNow();
          await c.tool("u1", "update_deal_state", { ...noUpdate, updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }, { key: "sites", value: "1", provenance: "buyer" }] });
          await c.buyer(he ? "אפשר עשרה אחוז הנחה על שישה חיישנים?" : "Can you do ten percent off six sensors?");
          // L (test calls on a profile): the language changes only through switch_language.
          if (he && profile) expect(await c.tool("l1", "switch_language", { language: "he" })).toMatchObject({ ok: true, language: "he" });
          await offersFirst(c, [{ sku: "SENSOR", qty: 6 }]);
          const q = await c.tool("q1", "create_quote", quoteArgs([{ sku: "SENSOR", qty: 6 }], { discount_percent: 10 }));
          expect(q).toMatchObject({ ok: true, status: "awaiting_seller_approval", quote_held: true });
          if (profile) {
            // A test call on a profile (results as data, 1 Dec 2026): the exact line as say_exactly first, the held
            // state as labels, the language as a field; no message.
            expect(Object.keys(q)[0]).toBe("say_exactly");
            expect(q.say_exactly).toBe(HELD_QUOTE_SAY[he ? "he" : "en"]);
            expect(q).toMatchObject({ ...HELD_QUOTE_DATA });
            expect(q.say_this).toBeUndefined();
            expect(q.message).toBeUndefined();
            expect(q.reply_language).toBe(he ? "he" : undefined);
            noSentence(q);
          } else {
            expect(Object.keys(q)[0]).toBe("say_this");
            expect(q.say_this).toBe(HELD_QUOTE_SAY[he ? "he" : "en"]);
            expect(String(q.message).startsWith(HELD_QUOTE_MESSAGE)).toBe(true);
            if (he) expect(String(q.message)).toContain("Hebrew");
          }
          for (const k of ["totals", "lines_for_call", "headline", "price_basis", "delivery", "delivery_by", "approval_reasons", "valid_until"]) expect(q[k]).toBeUndefined();
          // No figure of the quote anywhere: only its reference, version and ids carry digits (and, on a test call on a
          // profile, the step's number: "4 Quote and close", trimmed to its title and "Moves on when" next to say_this).
          const rest = JSON.stringify({ ...q, quote: undefined, quote_version: undefined, quote_id: undefined, quote_message_id: undefined, stage: undefined });
          expect(rest).not.toMatch(/\d/);
          if (profile) expect(String(q.stage)).toMatch(/^## Stage now: 4 Quote and close\nMoves on when: the team decides\.[^\n]*$/);
          else expect(q.stage).toBeUndefined();
          expect(c.logs.some((l) => l.endsWith("tool create_quote held for approval: totals withheld from the model"))).toBe(true);
          expect(c.logs.some((l) => / tool result sent name=create_quote .* held=yes$/.test(l))).toBe(true);
          // The buyer says yes to the form: refused while the quote waits for the team.
          await c.buyer(he ? "כן, תשלח לי את טופס ההזמנה" : "Yes, send me the order form please.");
          const f = await c.tool("f1", "send_order_form", { quote: String(q.quote) });
          expect(f).toMatchObject({ ok: false, rule: HELD_FORM_RULE });
          if (profile) {
            expect(f).toMatchObject({ ...HELD_FORM_DATA });
            expect(f.message).toBeUndefined();
            noSentence(f);
          } else expect(String(f.message).startsWith(HELD_FORM_MESSAGE)).toBe(true);
          expect(c.logs.some((l) => l.endsWith("tool send_order_form held: the quote waits for the team's approval"))).toBe(true);
          expect((await thread(c.conversationId)).some((m) => /order form:/i.test(m.body))).toBe(false);
          // A later ready quote lifts the hold.
          await c.buyer(he ? "בסדר, בלי הנחה" : "OK, without the discount then.");
          const ready = await c.tool("q2", "create_quote", quoteArgs([{ sku: "SENSOR", qty: 6 }]));
          expect(ready, JSON.stringify(ready)).toMatchObject({ ok: true, status: "ready" });
          expect(ready.say_this).not.toBe(HELD_QUOTE_SAY[he ? "he" : "en"]);
          expect(ready.say_exactly).toBeUndefined();
          await c.buyer(he ? "כן, תשלח לי את טופס ההזמנה" : "Yes, send me the order form please.");
          const f2 = await c.tool("f2", "send_order_form", { quote: String(ready.quote) });
          expect(f2.rule).not.toBe(HELD_FORM_RULE);
          await c.end();
        }
      }
    });

    it("check_fit on a call: no money figure reaches the model (Current, guarded, silent); the stored row keeps the totals", async () => {
      for (const profile of [null, GUARDED_PROFILE, GUARDED_SILENT_PROFILE]) {
        const c = await fakeCall([], {}, profile);
        await c.startNow();
        await c.tool("u1", "update_deal_state", { ...noUpdate, updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }, { key: "sites", value: "1", provenance: "buyer" }] });
        await c.buyer("How much for six sensors and one gateway?");
        // A quote exists: the tool itself opens prices, so its stored result carries totals and line amounts.
        await c.tool("q1", "create_quote", quoteArgs([{ sku: "SENSOR", qty: 6 }, { sku: "GATEWAY", qty: 1 }]));
        const fit = await c.tool("c1", "check_fit", { lines: [{ sku: "SENSOR", qty: 6 }, { sku: "GATEWAY", qty: 1 }], sites: 1 });
        // Tool-call rows are written when the call's turn is stored (at the latest, at the end of the call).
        await c.end();
        const [row] = await db.select().from(toolCalls).where(and(eq(toolCalls.conversationId, c.conversationId), eq(toolCalls.name, "check_fit")));
        const stored = row.result as { totals?: Record<string, unknown>; lines?: Record<string, unknown>[] };
        expect(stored.totals, JSON.stringify(row.result)).toBeTruthy();
        const amounts = [...Object.values(stored.totals!), ...stored.lines!.flatMap((l) => Object.entries(l).filter(([k]) => k.startsWith("total")).map(([, v]) => v))]
          .filter((v): v is string => typeof v === "string" && /\d/.test(v));
        expect(amounts.length).toBeGreaterThan(0);
        const json = JSON.stringify(fit);
        expect(json).not.toMatch(/[₪$€£]|\b(ILS|NIS|USD|EUR)\b|shekel|\d[\d,]*\.\d{2}\b/i);
        for (const a of amounts) expect(json).not.toContain(a);
        for (const k of ["totals", "price_basis"]) expect(fit[k]).toBeUndefined();
        expect(fit.prices).toBe("not shown here: call create_quote, then say the price it gives you");
        const lines = fit.lines as Record<string, unknown>[];
        expect(lines.map((l) => [l.sku, l.qty])).toEqual(expect.arrayContaining([["SENSOR", 6], ["GATEWAY", 1]]));
        for (const l of lines) expect(Object.keys(l).filter((k) => k.startsWith("total"))).toEqual([]);
        expect(c.logs.some((l) => / tool result sent name=check_fit .* nototals=yes$/.test(l))).toBe(true);
        expect(c.logs.some((l) => / tool result sent name=create_quote .*nototals/.test(l))).toBe(false);
      }
    });

    it("a held quote the team approves during the call: the order form is no longer refused for it", async () => {
      const c = await fakeCall([], {}, null);
      await c.startNow();
      await c.tool("u1", "update_deal_state", { ...noUpdate, updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }, { key: "sites", value: "1", provenance: "buyer" }] });
      await c.buyer("Can you do ten percent off six sensors?");
      await offersFirst(c, [{ sku: "SENSOR", qty: 6 }]);
      const q = await c.tool("q1", "create_quote", quoteArgs([{ sku: "SENSOR", qty: 6 }], { discount_percent: 10 }));
      expect(q).toMatchObject({ status: "awaiting_seller_approval" });
      const [row] = await db.select().from(quotes).where(and(eq(quotes.leadId, c.leadId), eq(quotes.status, "awaiting_approval")));
      await db.update(quotes).set({ status: "sent" }).where(eq(quotes.id, row.id));
      await c.buyer("Yes, send me the order form please.");
      const f = await c.tool("f1", "send_order_form", { quote: String(q.quote) });
      expect(f.rule).not.toBe(HELD_FORM_RULE);
      await c.end();
    });

    it("check_offer on a call (Current, guarded, silent): the binding record never reaches the model, its figures do; the quote-quantities guard passes the offer id through untouched", async () => {
      // The seller offers a general 5% (the test lab runs the draft playbook); restored afterwards.
      const before = (await ensureDraftVersion(db, acc)).playbook;
      const offers: StoredOffer[] = [{ type: "general", on: true, percentBp: 500 }, { type: "smaller_start", on: true }];
      await saveDraftPlaybook(db, acc, { ...before, maxDiscountBp: 500, offers } as PlaybookWithOffers);
      try {
      for (const profile of [null, GUARDED_PROFILE, GUARDED_SILENT_PROFILE]) {
        const c = await fakeCall([], {}, profile);
        await c.startNow();
        await c.tool("u1", "update_deal_state", { ...noUpdate, updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }, { key: "sites", value: "1", provenance: "buyer" }] });
        await c.buyer("How much for six sensors? That's a bit much, can you do anything on the price?");
        const { offer } = await offersFirst(c, [{ sku: "SENSOR", qty: 6 }]);
        // The model's view: no record (resultForModel), the offer with its figures as the tool gives them.
        expect(offer.record, JSON.stringify(offer)).toBeUndefined();
        expect(JSON.stringify(offer)).not.toMatch(/"record"|quoteId|priceListId|catalogVersionId/);
        const o = offer.offer as { offer_id: string; discount_percent: number; lines: { sku: string; qty: number }[]; totals: Record<string, unknown> } | null;
        expect(o, JSON.stringify(offer)).toBeTruthy();
        expect(typeof o!.totals.total_today_including_vat).toBe("string");
        // Guarded: the agent says the offer (its turn is stored with the check_offer row). Current: the buyer answers
        // before the agent said a word: the turn's calls are carried to the next spoken line, and the next turn's memo
        // still knows the offer. Either way the buyer accepts in the next turn.
        if (profile) await c.said("I can take five percent off the one-time charges. Would that work for you?");
        await c.buyer("OK, that works for me.");
        const q = await c.tool("q1", "create_quote", quoteArgs(o!.lines, { discount_percent: o!.discount_percent, offer: o!.offer_id, headline: "Six sensors with the offer" }));
        expect(q, JSON.stringify(q)).toMatchObject({ ok: true, status: "ready", offer: { id: o!.offer_id } });
        // Test calls run the quote-quantities guard: six was said by the buyer, so it lets the quote through.
        expect(c.logs.some((l) => / tool create_quote ok /.test(l))).toBe(true);
        await c.end();
        const rows = await db.select().from(toolCalls).where(eq(toolCalls.conversationId, c.conversationId)).orderBy(asc(toolCalls.createdAt), asc(toolCalls.sequence));
        const stored = rows.find((x) => x.name === "check_offer")!;
        expect((stored.result as { record?: { id?: string } }).record?.id).toBe(o!.offer_id);
        const made = rows.filter((x) => x.name === "create_quote").at(-1)!;
        expect((made.input as { offer?: unknown }).offer).toBe(o!.offer_id);
      }
      } finally {
        await saveDraftPlaybook(db, acc, before);
      }
    });

    it("K2: a number the buyer stated is not lowered on an ambiguous yes; it is when the buyer says it; silent otherwise", async () => {
      const c = await fakeCall();
      await c.startNow();
      const sites = async () => (await readDealState(db, acc, c.leadId))?.fields?.sites?.value;
      const upd = (id: string, value: string) => c.tool(id, "update_deal_state", { ...noUpdate, updates: [{ key: "sites", value, provenance: "buyer" }] });
      await c.buyer("I have two sites.");
      const first = await upd("u1", "2");
      expect(first.kept_as_buyer_said).toBeUndefined();
      expect(first.kept_message).toBeUndefined();
      await c.buyer("Yeah, I guess so. I need a solution.");
      const held = await upd("u2", "1");
      expect(await sites()).toBe("2");
      expect(held.kept_as_buyer_said).toEqual([{ key: "sites", label: "Number of sites", value: "2" }]);
      // A test call (results as data): the kept number as data, no sentence.
      expect(held.kept_message).toBeUndefined();
      expect(held).toMatchObject({ ...KEPT_DATA });
      // T1: the full result, with Classic's stage block (a test call, 4 Dec 2026: the short line when the model already
      // has that block from the save before).
      expect(String(first.stage)).toMatch(/^## Stage now: 1 Open\n/);
      expect(held.stage).toBe("unchanged: 1 Open");
      await c.buyer("OK, let's start with one site.");
      const lowered = await upd("u3", "1");
      expect(await sites()).toBe("1");
      expect(lowered.kept_as_buyer_said).toBeUndefined();
      await c.end();
    });

    it("K3: create_quote removing an auto-added line is held unless the buyer asked; K4: a refused quote forbids a total", async () => {
      const c = await fakeCall();
      await c.startNow();
      // The buyer gives the quantity (the quote-quantities guard of test calls stays silent).
      await c.buyer("A restaurant. How much do two seats cost?");
      // K4: no quote yet (facts missing): what is missing, and no total (Current's message).
      const refused = await c.tool("q0", "create_quote", quoteArgs([{ sku: "SEAT-M", qty: 2 }]));
      expect(refused).toMatchObject({ ok: false, rule: "Before-quote fields missing" });
      // A test call (results as data): what is missing and what comes next as labels; no total, no sentence.
      expect(refused).toMatchObject({ refused: "quote", missing: ["Business type", "Number of sites"], prices_to_say: "none until create_quote makes a quote" });
      expect(refused.message).toBeUndefined();
      noSentence(refused);
      await c.tool("u1", "update_deal_state", { ...noUpdate, updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }, { key: "sites", value: "1", provenance: "buyer" }] });
      await c.buyer("It is more than we plan to spend.");
      const held = await c.tool("q1", "create_quote", quoteArgs([{ sku: "SEAT-M", qty: 2 }], { remove_auto_added: ["INST-1"] }));
      expect(held).toMatchObject({ ok: false, rule: "Removal not asked" });
      // A test call (call wiring v2): keep the line; nothing to offer, nothing to mention (INST-1 is not in this catalog).
      expect(held).toMatchObject(removalKeepForCall(["INST-1"], false));
      expect(held.message).toBeUndefined();
      noSentence(held);
      expect(c.logs.some((l) => l.endsWith("tool create_quote held: removes a line the buyer did not ask to remove"))).toBe(true);
      await c.buyer("Can we do it without the installation?");
      const ran = await c.tool("q2", "create_quote", quoteArgs([{ sku: "SEAT-M", qty: 2 }], { remove_auto_added: ["INST-1"] }));
      expect(ran.rule).not.toBe("Removal not asked");
      // Silent otherwise: a quote made normally carries no refusal wording. (The buyer gives the new quantity: since 26
      // Nov a site count is never part of a sum, so 1 site + 2 seats no longer grounds 3.)
      await c.buyer("Make it three seats.");
      const ok = await c.tool("q3", "create_quote", quoteArgs([{ sku: "SEAT-M", qty: 3 }]));
      expect(ok.ok).toBe(true);
      expect(String(ok.message)).not.toContain("No quote was made");
      await c.end();
    });

    it("K5/K6: a quote made on a buyer call gives the spoken summary, every amount in words (English, then Hebrew)", async () => {
      for (const he of [false, true]) {
        // A buyer call (CALL_WIRING_V2_FOR_BUYER_CALLS off): the summary as before (a test call: C1, below).
        const c = await fakeCall([], { buyer: true });
        await c.startNow();
        await c.tool("u1", "update_deal_state", { ...noUpdate, updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }, { key: "sites", value: "2", provenance: "buyer" }] });
        await c.buyer(he ? "כמה זה עולה לשישה חיישנים ושני גייטוויי?" : "How much for six sensors and two gateways?");
        const q = await c.tool("q1", "create_quote", quoteArgs([{ sku: "SENSOR", qty: 6 }, { sku: "GATEWAY", qty: 2 }]));
        expect(q).toMatchObject({ ok: true, status: "ready" });
        expect(q.message).toBe(guardedQuoteMessage(String(q.quote)));
        // Classic's result otherwise: the totals as the tool gives them (digits), ids kept, no per-line walkthrough.
        expect(q.totals).toMatchObject({ total_today_including_vat: "₪4,500.00", recurring_total_including_vat: "₪106.20/month" });
        expect(q.lines_for_call).toBeUndefined();
        const say = String(q.say_this);
        // Named by the catalog plain_name when there is one (the gateway), else by the name (the sensor).
        if (!he) {
          // G1: whole shekels (106.20 → one hundred and six), the exact figures in the chat.
          expect(say).toMatch(/^Six Temperature sensors and two kitchen hubs\. That's four thousand five hundred shekels today and one hundred and six shekels a month, including VAT\./);
          expect(say).toMatch(/ The exact figures are in the chat\.$/);
          expect(say).not.toContain("forty");
          expect(say).not.toContain("agor");
        } else {
          expect(say).toMatch(/^שש יחידות Temperature sensor ושתי יחידות kitchen hub\. זה ארבעת אלפים וחמש מאות שקלים היום ומאה ושישה שקלים לחודש, כולל מע״מ\./);
          expect(say).toMatch(/ הסכומים המדויקים מופיעים בצ'אט\.$/);
        }
        expect(say.replace(/\d+ (December|January|בדצמבר|בינואר)/g, "")).not.toMatch(/\d/);
        await c.end();
      }
    });

    it("C1: a quote made on a test call is said item by item with unit prices, the totals last (English, then Hebrew)", async () => {
      for (const he of [false, true]) {
        const c = await fakeCall();
        await c.startNow();
        await c.tool("u1", "update_deal_state", { ...noUpdate, updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }, { key: "sites", value: "2", provenance: "buyer" }] });
        await c.buyer(he ? "כמה זה עולה לשישה חיישנים ושני גייטוויי?" : "How much for six sensors and two gateways?");
        // L (test calls): the language changes only through switch_language.
        if (he) await c.tool("l1", "switch_language", { language: "he" });
        const q = await c.tool("q1", "create_quote", quoteArgs([{ sku: "SENSOR", qty: 6 }, { sku: "GATEWAY", qty: 2 }]));
        expect(q).toMatchObject({ ok: true, status: "ready" });
        // W1 (an audio-out model, Gemini): no say_this script; the amount phrases, item prices first, the totals last.
        expect(q.say_this).toBeUndefined();
        // Results as data (1 Dec 2026): ONE ordered list, items first, the totals last, every amount as its fixed phrase.
        const phrases = q.say_in_order as string[];
        expect(q.say_exactly).toBeUndefined();
        expect(q.message).toBeUndefined();
        expect(q.order).toBe("items, then totals");
        if (!he) {
          expect(phrases).toEqual([
            "six Temperature sensors at four hundred and fifty shekels each, one time, plus eighteen shekels a month each",
            "two kitchen hubs at nine hundred shekels each, one time",
            "the total today: four thousand five hundred shekels, including VAT",
            "the monthly total: one hundred and six shekels a month, including VAT",
          ]);
        } else {
          expect(phrases.slice(-2)).toEqual(["סך הכול היום: ארבעת אלפים וחמש מאות שקלים, כולל מע״מ", "סך הכול לחודש: מאה ושישה שקלים לחודש, כולל מע״מ"]);
        }
        expect(phrases.join(" ")).not.toMatch(/\d/);
        // C2: each line's price as fixed phrases, and the message says to answer per-item prices from them.
        if (!he) {
          expect(q.lines_spoken).toEqual([
            { item: "Temperature sensor", qty: 6, unit_price_say: "four hundred and fifty shekels each, one time, plus eighteen shekels a month each", total_say: "two thousand seven hundred shekels one time, plus one hundred and six shekels a month" },
            { item: "kitchen hub", qty: 2, unit_price_say: "nine hundred shekels each, one time", total_say: "one thousand eight hundred shekels, one time" },
          ]);
          expect(q.item_price_asked_later).toBe("from lines_spoken, as written");
        } else {
          expect((q.lines_spoken as { unit_price_say: string }[])[1].unit_price_say).toBe("תשע מאות שקלים ליחידה בתשלום חד-פעמי");
        }
        // The stage after the quote: prices only from the quote result (the quote's own result carries the whole block).
        expect(String(q.stage)).toMatch(/^## Stage now: 5 Order form/);
        expect(String(q.stage)).toContain(PRICES_AFTER_QUOTE_LINE);
        // A save after it, the stage unchanged: the short line on a test call (4 Dec 2026), the model has the block.
        await c.buyer(he ? "כמה עולה כל חיישן?" : "How much is each sensor?");
        const u = await c.tool("u2", "update_deal_state", noUpdate);
        expect(u.stage).toBe("unchanged: 5 Order form");
        await c.end();
      }
    });

    it("C2: a buyer call's quote result carries no lines_spoken (as before)", async () => {
      const c = await fakeCall([], { buyer: true });
      await c.startNow();
      await c.tool("u1", "update_deal_state", { ...noUpdate, updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }, { key: "sites", value: "2", provenance: "buyer" }] });
      await c.buyer("How much for six sensors and two gateways?");
      const q = await c.tool("q1", "create_quote", quoteArgs([{ sku: "SENSOR", qty: 6 }, { sku: "GATEWAY", qty: 2 }]));
      expect(q.lines_spoken).toBeUndefined();
      expect(q.message).toBe(guardedQuoteMessage(String(q.quote)));
      const u = await c.tool("u2", "update_deal_state", noUpdate);
      expect(String(u.stage)).not.toContain(PRICES_AFTER_QUOTE_LINE);
      await c.end();
    });

    it("S5: a quote for fewer sites is held until the buyer asks for it (English and Hebrew), in the guarded result's words", async () => {
      for (const he of [false, true]) {
        const c = await fakeCall();
        await c.startNow();
        await c.buyer(he ? "מסעדה עם שני סניפים" : "A restaurant with two sites.");
        // L (test calls): the language changes only through switch_language.
        if (he) await c.tool("l1", "switch_language", { language: "he" });
        await c.tool("u1", "update_deal_state", { ...noUpdate, updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }, { key: "sites", value: "2", provenance: "buyer" }] });
        await c.said(he ? "יעזור להתחיל עם סניף אחד?" : "Would starting with one site help?");
        await c.buyer(he ? "כן, נראה לי. אני צריך פתרון." : "Yeah, I guess so. I need a solution.");
        const held = await c.tool("q1", "create_quote", quoteArgs([{ sku: "SEAT-M", qty: 1 }], { sites: 1 }));
        // A test call (results as data, 1 Dec 2026): the hold as labels, no offer of its own; Hebrew: the language as a
        // field (reply_language), not a "Say it in Hebrew" sentence.
        expect(held).toMatchObject({ ok: false, ...smallerQuoteHoldForCall("1 site") });
        expect(held.message).toBeUndefined();
        expect(held.reply_language).toBe(he ? "he" : undefined);
        noSentence(held);
        expect(c.logs.some((l) => l.endsWith("tool create_quote held: a smaller quote the buyer did not ask for"))).toBe(true);
        await c.said(he ? "להכין הצעת מחיר לסניף אחד?" : "Shall I prepare a quote for one site?");
        await c.buyer(he ? "כן בבקשה" : "yes please");
        expect(await c.tool("q2", "create_quote", quoteArgs([{ sku: "SEAT-M", qty: 1 }], { sites: 1 }))).toMatchObject({ ok: true, status: "ready" });
        await c.end();
      }
    });

    it("P1 (silent probe): an identical create_quote 400 ms later is not run again: one quote, one card, one spoken summary", async () => {
      const c = await fakeCall([], {}, GUARDED_SILENT_PROFILE);
      await c.startNow();
      await c.buyer("A restaurant with one site. Two seats please.");
      await c.tool("u1", "update_deal_state", { ...noUpdate, updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }, { key: "sites", value: "1", provenance: "buyer" }] });
      const args = quoteArgs([{ sku: "SEAT-M", qty: 2 }]);
      c.emit({ type: "tool-call", callId: "q1", name: "create_quote", args });
      await c.run(400);
      // The same arguments in another key order: the same call.
      c.emit({ type: "tool-call", callId: "q2", name: "create_quote", args: Object.fromEntries(Object.entries(args).reverse()) });
      await c.run(500);
      const results = c.model.conns.at(-1)!.results.filter((r) => r.name === "create_quote").map((r) => r.result);
      expect(results).toHaveLength(2);
      expect(results.filter((r) => Array.isArray(r.say_in_order))).toHaveLength(1);
      expect(results[0]).toMatchObject({ ok: true, status: "ready", scheduling: "WHEN_IDLE" });
      expect(results[1]).toMatchObject({ ok: true, status: "ready", duplicate_of: "q1", scheduling: "SILENT", quote: results[0].quote });
      expect(results[1]).not.toHaveProperty("message");
      const cards = (await thread(c.conversationId)).filter((m) => m.actor === "agent" && !m.voiceSessionId);
      expect(cards).toHaveLength(1);
      expect(c.sent.filter((m) => (m as { t?: string }).t === "message")).toHaveLength(1);
      expect(c.logs.some((l) => / tool create_quote duplicate of q1: not run again$/.test(l))).toBe(true);
      expect(c.logs.some((l) => / tool call received name=create_quote id=q2 .* dup=yes$/.test(l))).toBe(true);
      expect(c.logs.filter((l) => / dup=yes$/.test(l) && / tool call received name=create_quote id=q1 /.test(l))).toHaveLength(0);
      await c.end();
      // One quote and one recorded create_quote (the duplicate is not a tool run).
      expect((await db.select().from(toolCalls).where(eq(toolCalls.conversationId, c.conversationId))).filter((r) => r.name === "create_quote")).toHaveLength(1);
      expect(await db.select().from(quotes).where(eq(quotes.leadId, c.leadId))).toHaveLength(1);
    });

    it("P1: different arguments both run; the same arguments 6 s apart both run; guarded (no probe) never dedupes", async () => {
      const c = await fakeCall([], {}, GUARDED_SILENT_PROFILE);
      await c.startNow();
      await c.buyer("A restaurant with one site. Two or three seats.");
      await c.tool("u1", "update_deal_state", { ...noUpdate, updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }, { key: "sites", value: "1", provenance: "buyer" }] });
      c.emit({ type: "tool-call", callId: "q1", name: "create_quote", args: quoteArgs([{ sku: "SEAT-M", qty: 2 }]) });
      await c.run(400);
      c.emit({ type: "tool-call", callId: "q2", name: "create_quote", args: quoteArgs([{ sku: "SEAT-M", qty: 3 }]) });
      await c.run(6_000);
      c.emit({ type: "tool-call", callId: "q3", name: "create_quote", args: quoteArgs([{ sku: "SEAT-M", qty: 3 }]) });
      await c.run(500);
      const results = c.model.conns.at(-1)!.results.filter((r) => r.name === "create_quote").map((r) => r.result);
      expect(results.map((r) => r.duplicate_of)).toEqual([undefined, undefined, undefined]);
      expect(results.filter((r) => Array.isArray(r.say_in_order))).toHaveLength(3);
      expect(c.logs.some((l) => /duplicate of/.test(l))).toBe(false);
      await c.end();
      const g = await fakeCall();
      await g.startNow();
      await g.tool("u1", "update_deal_state", noUpdate);
      await g.tool("u2", "update_deal_state", noUpdate);
      expect(g.model.conns.at(-1)!.results.filter((r) => r.name === "update_deal_state").every((r) => r.result.duplicate_of === undefined)).toBe(true);
      await g.end();
      expect((await db.select().from(toolCalls).where(eq(toolCalls.conversationId, g.conversationId))).filter((r) => r.name === "update_deal_state")).toHaveLength(2);
    });

    it("K7: the hand-off keeps the call (Current's result); Classic's 'the call ends there' is not in the instructions", async () => {
      const c = await fakeCall();
      await c.startNow();
      expect(c.model.conns[0].cfg.instructions).not.toContain("the call ends there");
      await c.buyer("This is not working for me. Get me a person.");
      const r = await c.tool("h1", "hand_off_to_human", { reason: "upset", summary: "The buyer wants a person.", suggested_reply: "" });
      // A test call (results as data, 1 Dec 2026): the hand-off as facts and labels, the call goes on.
      expect(r).toMatchObject({ ok: true, handed_off: true, buyer_told: false, call: "goes on until the buyer says goodbye" });
      expect(r.message).toBeUndefined();
      noSentence(r);
      await c.said("Someone from the team will get back to you. Is there anything else I can help with?");
      await c.run(10_000);
      expect(c.engine.isEnded).toBe(false);
      await c.buyer("No, that's fine.");
      expect(c.engine.isEnded).toBe(false);
      const [conv] = await db.select({ status: conversations.status }).from(conversations).where(eq(conversations.id, c.conversationId));
      expect(conv.status).toBe("human");
      await c.end();
    });

    it("results as data are for test calls only: a buyer call keeps the sentence results (hand-off, order form not agreed, refused quote)", async () => {
      const c = await fakeCall([], { buyer: true });
      await c.startNow();
      await c.buyer("A restaurant. How much do two seats cost?");
      const refused = await c.tool("q0", "create_quote", quoteArgs([{ sku: "SEAT-M", qty: 2 }]));
      expect(refused.message).toBe(refusedQuoteMessage(["Business type", "Number of sites"]));
      await c.said("If the price worked, is anything else in the way?");
      await c.buyer("Yeah, I guess so. I need a solution.");
      const held = await c.tool("f1", "send_order_form", { quote: "Q-1" });
      expect(held.message).toBe(formNotSentMessage({ rule: "Not agreed yet", message: FORM_NOT_AGREED.message }));
      expect(held.form_sent).toBeUndefined();
      await c.buyer("Get me a person.");
      const r = await c.tool("h1", "hand_off_to_human", { reason: "upset", summary: "The buyer wants a person.", suggested_reply: "" });
      expect(r.message).toBe(HANDOFF_RESULT_MESSAGE);
      expect(r.handed_off).toBeUndefined();
      await c.end();
    });

    it("K9: the opening line waits for the browser's ready (the Classic opener), at most 3 s", async () => {
      const c = await fakeCall([], { waitForClientAudio: true });
      await c.startNow();
      expect(c.model.conns[0].responses).toHaveLength(0);
      c.engine.onClientMessage({ t: "ready" });
      await c.settle();
      // A test call (call wiring v2, B3): the welcome as a checklist.
      expect(c.model.conns[0].responses).toEqual([expect.stringMatching(/^The call has just connected\. Speak first, in one short turn, in English\./)]);
      await c.end();
      const late = await fakeCall([], { waitForClientAudio: true });
      await late.startNow();
      await late.run(2_900);
      expect(late.model.conns[0].responses).toHaveLength(0);
      await late.run(200);
      expect(late.model.conns[0].responses).toHaveLength(1);
      expect(late.logs.some((l) => /opening waited \d+ms for the browser's audio \(timeout\)$/.test(l))).toBe(true);
      await late.end();
    });

    it("K10: one agent at a time: the start waits for a chat turn in flight; a live call blocks chat turns", async () => {
      const c = await fakeCall([{ actor: "agent", body: "Hi, this is Ava. How many sites do you have?", ageMs: 30_000 }, { actor: "buyer", body: "Two sites.", ageMs: 10_000 }]);
      const flush = async () => { for (let i = 0; i < 20; i++) await flushAsync(); };
      const started = c.engine.start();
      await c.clock.advance(1_500, flush);
      expect(c.model.conns).toHaveLength(0);
      await db.insert(messages).values({ accountId: acc, conversationId: c.conversationId, actor: "agent", body: "Got it. What kind of business is it?", language: "en" });
      await c.clock.advance(1_000, flush);
      await started;
      await c.settle();
      expect(c.model.conns).toHaveLength(1);
      expect(c.logs.some((l) => /voice start waited \d+ms for a text turn$/.test(l))).toBe(true);
      expect(await textTurnBlocked(db, acc, c.conversationId, "test")).toBe(true);
      await c.end();
      expect(await textTurnBlocked(db, acc, c.conversationId, "test")).toBe(false);
    });

    it("notes on Gemini, Current's way since 26 Nov 2026 (no note mid-call; tests/integration/voice-new-current-fixes.test.ts: the next connection)", async () => {
      const c = await fakeCall();
      await c.startNow();
      c.engine.onClientMessage({ t: "context", kind: "order_form", step: "company", label: "Company", event: "opened" });
      await c.run(6_000);
      expect(c.model.conns[0].notes).toEqual([]);
      await c.buyer("שלום, אני מדבר עברית.");
      expect(c.model.conns[0].notes).toEqual([]);
      expect(c.model.conns[0].cfg.instructions).not.toContain("### The order form (a note from the app");
      await c.end();
    });
  });

  it("K8: recorded per the account: the rule in the voice block, the notice in the opener once per conversation, rows written", async () => {
    const store = new MemoryRecordingStore();
    const c = await scriptedCall("guarded", { store });
    const cfg = c.model.connections[0].cfg;
    // A test call that may get the free notice's ask: the answer marked "only if the buyer asks about the recording".
    expect(cfg.instructions).toContain(`\n${recordedCallRule({ askedOnly: true })}\n\n### Deal-state fields\n`);
    expect(cfg.instructions).toContain(RECORDING_ASKED_ONLY);
    const opener = c.model.connections[0].sent.responses[0]!;
    // Free recording notice (test calls): asked for in the agent's own words, once.
    expect(opener.split("that calls may be recorded for quality review, in your own words")).toHaveLength(2);
    // The notice in the reference opener only, right after its first sentence (owner-approved, 1 Dec 2026); the
    // instructions' opener line carries it too.
    expect(opener.split(RECORDING_NOTICE.en)).toHaveLength(2);
    expect(opener).toContain(`The topic and the question come from the written opener: "Hi Test, this is Acme assistant, the automated assistant of Acme. ${RECORDING_NOTICE.en} You asked`);
    expect(cfg.instructions).toContain(`for reference only (when the call connects you say your welcome in your own words, as the system asks): "Hi Test, this is Acme assistant, the automated assistant of Acme. ${RECORDING_NOTICE.en} You asked`);
    // A test call (call wiring v2, B3): marked as said only once the agent's first line said it.
    expect(await sessionRow(c.sessionId)).toMatchObject({ recordingState: "recording", recordingNoticeSaid: false });
    await c.run(15_000);
    expect(await sessionRow(c.sessionId)).toMatchObject({ recordingState: "recording", recordingNoticeSaid: true });
    await c.speak();
    await c.run(30_000);
    await c.end();
    const row = await sessionRow(c.sessionId);
    expect(row.recordingState).toBe("saved");
    expect(row.recordingChunks).toBeGreaterThan(0);
    expect(row.settings).toMatchObject({ engine: "guarded" });
    // A second call on the same conversation: no notice again.
    const again = await scriptedCall("guarded", { store, conversationId: c.conversationId });
    expect(again.model.connections[0].sent.responses[0]).not.toMatch(/recorded/);
    // The notice already said: nothing carries it (this call continues the conversation: no reference opener).
    expect(again.model.connections[0].cfg.instructions).not.toContain(`Acme. ${RECORDING_NOTICE.en}`);
    expect(await sessionRow(again.sessionId)).toMatchObject({ recordingState: "recording", recordingNoticeSaid: false });
    await again.end();
  });

  it("(d) transcripts: guarded cleans them as Current does (since 26 Nov 2026; it stored them as said before)", async () => {
    const run = async (engine: "guarded" | "current", markers: "with_text" | "only") => {
      const c = await scriptedCall(engine, { markers });
      await c.run(15_000);
      await c.speak();
      await c.run(15_000);
      await c.end();
      return (await thread(c.conversationId)).filter((m) => m.voiceSessionId);
    };
    const guarded = await run("guarded", "with_text");
    const current = await run("current", "with_text");
    expect(guarded[0].actor).toBe("agent");
    expect(guarded[0].body.startsWith("Hi ")).toBe(true);
    expect(current[0].body.startsWith("Hi ")).toBe(true);
    expect(guarded.some((m) => m.body.includes(SCRIPTED_MARKER))).toBe(false);
    expect(current.some((m) => m.body.includes(SCRIPTED_MARKER))).toBe(false);
    // The buyer side: noise transcribed as a marker only is dropped by both.
    const g2 = await run("guarded", "only");
    const c2 = await run("current", "only");
    expect(g2.filter((m) => m.actor === "buyer")).toHaveLength(0);
    expect(c2.filter((m) => m.actor === "buyer")).toHaveLength(0);
    // The live mapper: cleaned by default (the relay no longer asks a guarded call for raw transcripts); raw on request.
    const map = (raw: boolean) => {
      const m = new ServerEventMapper(raw ? { rawTranscripts: true } : {});
      return [...m.map({ type: "audio-transcript-delta", delta: "<no speech detected> Hello", responseId: "r1" } as never), ...m.map({ type: "response-done", responseId: "r1" } as never)]
        .filter((e) => e.type === "agent-transcript").map((e) => (e as { text: string }).text);
    };
    expect(map(true).at(-1)).toBe("<no speech detected> Hello");
    expect(map(false).at(-1)).toBe("Hello");
  });

  it("the relay runs the guarded engine for a guarded session (Current's model, any family), and keeps it on the session", async () => {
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
    const conv = (await startVoiceTestConversation(db, acc, me.id, { scenario: null }))!;
    const s = await createVoiceSession(db, { accountId: acc, conversationId: conv.conversationId, userId: me.id, isTest: true }, { env: SCRIPTED, engine: "guarded" });
    if (!s.ok) throw new Error(s.reason);
    expect((await sessionRow(s.sessionId)).settings).toEqual({ engine: "guarded" });
    const ws = new FakeSocket();
    const clock = new ManualClock();
    const { lines, log } = memLog();
    const settle = async () => {
      for (let i = 0; i < 6; i++) {
        await flushAsync(4);
        await new Promise((r) => setTimeout(r, 5));
      }
    };
    const model = new ScriptedRealtime({ clock });
    const done = handleVoiceSocket(ws, { db, deadlineSec: null, env: SCRIPTED, clock, model, limits: QUIET, log });
    ws.emit("message", Buffer.from(JSON.stringify({ t: "auth", sessionId: s.sessionId, ticket: s.ticket, waitAudio: true })), false);
    await settle();
    ws.emit("message", Buffer.from(JSON.stringify({ t: "ready" })), false);
    await clock.advance(5_000, settle);
    ws.emit("message", Buffer.from(JSON.stringify({ t: "end" })), false);
    await clock.advance(100, settle);
    await done;
    expect(lines.some((l) => l.endsWith("engine=guarded"))).toBe(true);
    const row = await sessionRow(s.sessionId);
    expect(row.status).toBe("ended");
    expect(row.settings).toMatchObject({ engine: "guarded" });
    // The guarded model side: order_form_status is offered, Classic's voice block is there.
    expect(model.connections[0].cfg.tools.map((x) => x.name)).toContain("order_form_status");
    // (A test call, B1: the objection lines of the voice block are replaced by the 5-line rule.)
    expect(model.connections[0].cfg.instructions).toContain("- If the buyer starts reading out a card number");
    expect(model.connections[0].cfg.instructions).toContain("objection_card lists the card's moves, each with when it fits");
    // A buyer session (not a test) never runs it, even if the field were stored.
    await db.update(voiceSessions).set({ isTest: false }).where(and(eq(voiceSessions.id, s.sessionId)));
  });
});
