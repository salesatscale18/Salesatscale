/**
 * Call wiring v2, part B (owner-approved design changes, 28 Nov 2026), on the Polar demo seed with the guarded engine,
 * PGlite and a fake realtime model whose tool calls the test emits by hand. No paid call.
 * B1: objection cards arrive with the save (test calls); the safety cards stay up front; buyer calls unchanged.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { parseQuoteRef } from "@/lib/quotes/numbers";
import { writeFileSync } from "node:fs";
import { and, eq } from "drizzle-orm";
import { agentVersions, conversations, messages, quotes, rateLimits, sellerAccounts, toolCalls, users, voiceSessions, type User } from "@/db/schema";
import { loadQuoteSpoken } from "@/lib/voice-guarded/quote-spoken";
import { QUOTE_ITEMS_REMINDER, type QuoteOrder } from "@/lib/voice-guarded/quote-framing";
import { STEP_SWAPS } from "@/lib/voice-guarded/wording";
import { CARD_STEP_WHEN } from "@/lib/agent/v2/card-steps";
import { VoiceEngine, type VoiceLimits } from "@/lib/voice/engine";
import { flushAsync, ManualClock, type RealtimeConnection, type RealtimeEvent, type RealtimeModel, type RealtimeSessionConfig } from "@/lib/voice/realtime";
import { createVoiceSession, startVoiceTestConversation } from "@/lib/voice/service";
import { MemoryRecordingStore } from "@/lib/voice/recording";
import { GUARDED_PROFILE } from "@/lib/voice-guarded/profile";
import { ScriptedSpeaker } from "@/lib/voice-pipeline/speaker";
import { CLASSIC_LANGUAGE_LINE, CLASSIC_SPEAK_BUYER_LANGUAGE, CLASSIC_THIS_CALL_LANGUAGE, languageRule, switchRefused, thisCallLanguageLine } from "@/lib/voice-guarded/language";
import { CALL_CARD_REPLY } from "@/lib/voice-guarded/welcome";
import { toSdkSessionConfig } from "@/lib/voice/gateway-realtime";
import { createTestDb, type TestDb } from "../helpers/db";

// These tests pin the Current call instructions of a test call (Classic + guards / call wiring v2 without the lean
// prompt): kept intact behind VOICE_LEAN_FOR_TEST_CALLS (lib/voice/settings.ts), switched off here. The lean test call
// is pinned in tests/integration/voice-lean.test.ts.
// Buyer-call assertions in this file pin the ROLLBACK (the 4 Dec 2026 buyer switches off, tests/helpers/buyer-switches.ts):
// flipping VOICE_LEAN_PROMPT_FOR_BUYER_CALLS and CALL_WIRING_V2_FOR_BUYER_CALLS back restores them. Buyer calls with the
// switches on run exactly as test calls: voice-lean-buyers.test.ts.
vi.mock("@/lib/voice/settings", async (importOriginal) => ({ ...(await import("../helpers/buyer-switches")).buyerSwitchesOff(await importOriginal<typeof import("@/lib/voice/settings")>()), VOICE_LEAN_FOR_TEST_CALLS: false, RESULT_CONTRACT_PILOT: false }));

const SCRIPTED = { VOICE_REALTIME: "scripted" };
// Without the one output queue and the language lock (their rollback state): these pin how the notes and the language go
// without them (both: voice-one-voice.test.ts).
const QUIET: VoiceLimits = { standbyAfterQuietMs: 600_000, env: {}, oneVoiceQueue: false, languageLock: false };
const DUMP = process.env.WIRING_B_DUMP;

type Conn = { cfg: RealtimeSessionConfig; emit: (e: RealtimeEvent) => void; results: { id: string; name: string; result: Record<string, unknown> }[]; responses: (string | undefined)[]; notes: string[]; texts: string[] };
class FakeModel implements RealtimeModel {
  readonly conns: Conn[] = [];
  constructor(readonly modelId: string, readonly mode: "scripted" | "live" = "scripted") {}
  async connect(cfg: RealtimeSessionConfig, onEvent: (e: RealtimeEvent) => void): Promise<RealtimeConnection> {
    const c: Conn = { cfg, emit: onEvent, results: [], responses: [], notes: [], texts: [] };
    this.conns.push(c);
    return {
      sendAudio: () => undefined, sendText: (t) => void c.texts.push(t), close: () => undefined, requestResponse: (t) => void c.responses.push(t), sendNote: (n) => void c.notes.push(n),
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
  [admin] = await db.insert(users).values({ clerkId: "c_wb", email: "wb@platform.test", role: "super_admin" }).returning();
  const { createDemoAccount } = await import("@/lib/demo/seed");
  const a = await createDemoAccount(db, admin, { name: "Polar Demo", ownerEmail: "owner-wb@platform.test", now: new Date(Date.UTC(2026, 10, 26, 8, 0, 0)) });
  if (!a.ok) throw new Error("refused");
  acc = a.summary.accountId;
  const vs = await db.select().from(agentVersions).where(eq(agentVersions.accountId, acc));
  for (const v of vs) await db.update(agentVersions).set({ voiceSettings: { ...(v.voiceSettings ?? {}), model: "openai/gpt-realtime-mini", speech: "elevenlabs" } as never }).where(eq(agentVersions.id, v.id));
}, 180_000);
afterAll(async () => t.close());

type ChatLine = { actor: "buyer" | "agent"; body: string };

/** A call on the Polar demo (a test call unless `buyer`), the conversation seeded with `chat`. */
export async function call(o: { buyer?: boolean; chat?: ChatLine[]; speaker?: boolean; conversationId?: string; recorded?: boolean; modelId?: string; queue?: boolean; itemsReminder?: boolean } = {}) {
  await db.delete(rateLimits);
  const c = o.conversationId
    ? { conversationId: o.conversationId }
    : (await startVoiceTestConversation(db, acc, admin.id, { scenario: null, language: "en" }))!;
  const [conv] = await db.select().from(conversations).where(eq(conversations.id, c.conversationId));
  let ms = Date.UTC(2026, 10, 26, 9, 0, 0);
  for (const m of o.chat ?? []) {
    await db.insert(messages).values({ accountId: acc, conversationId: c.conversationId, actor: m.actor, body: m.body, language: "en", createdAt: new Date(ms += 30_000), ...(m.actor === "agent" ? { agentVersionId: conv.agentVersionId } : {}) } as never);
  }
  const s = await createVoiceSession(db, { accountId: acc, conversationId: c.conversationId, userId: admin.id, isTest: true }, { env: SCRIPTED, engine: "guarded" });
  if (!s.ok) throw new Error(s.reason);
  if (o.buyer) await db.update(voiceSessions).set({ isTest: false }).where(eq(voiceSessions.id, s.sessionId));
  const clock = new ManualClock(Date.UTC(2026, 10, 26, 10, 0, 0));
  const model = new FakeModel(o.modelId ?? "openai/gpt-realtime-mini");
  const logs: string[] = [];
  const log = { info: (l: string) => logs.push(l), warn: (l: string) => logs.push(l), error: (l: string) => logs.push(l) };
  const speaker = o.speaker === false ? null : new ScriptedSpeaker("elevenlabs/eleven-v4-turbo");
  const engine = new VoiceEngine({
    db, model, sessionId: s.sessionId, clock, send: () => undefined, log, limits: { ...QUIET, ...(o.queue ? { oneVoiceQueue: true } : {}), ...(o.itemsReminder ? { quoteItemsReminder: true } : {}) },
    recording: o.recorded === false ? { store: null, reason: "test" } : { store: new MemoryRecordingStore(), reason: "test store" }, profile: GUARDED_PROFILE, ...(speaker ? { speaker } : {}),
  });
  const settle = async () => { for (let i = 0; i < 4; i++) { await flushAsync(); await engine.idle(); } };
  const run = (ms2: number) => clock.advance(ms2, settle);
  await engine.start();
  await settle();
  const conn = () => model.conns.at(-1)!;
  let n = 0;
  const respond = async (text: string, toolCalls = 0) => {
    conn().emit({ type: "response-started" });
    conn().emit({ type: "response-text", text, toolCalls });
    conn().emit({ type: "turn-done" });
    await run(300);
  };
  return {
    s, conversationId: c.conversationId, leadId: conv.leadId, engine, clock, model, conn, logs, settle, run, respond,
    buyerSays: async (text: string) => {
      conn().emit({ type: "speech-started" });
      conn().emit({ type: "trace", what: "buyer speech stopped" });
      conn().emit({ type: "buyer-transcript", text, final: true });
      await run(50);
    },
    tool: async (name: string, args: unknown) => {
      const callId = `c${++n}`;
      conn().emit({ type: "tool-call", callId, name, args });
      await respond("", 1);
      return conn().results.filter((r) => r.id === callId).at(-1)!.result;
    },
    end: async () => { engine.onClientMessage({ t: "end" }); await settle(); },
  };
}

const obj = (play: string, words: string, step: number | null, attempt: boolean, status = "open") =>
  ({ updates: [], next_step: null, objection: { play, buyer_words: words, step, attempt, status }, recommendation_confirmed: null, price_asked: null, asked: null });
const facts = { updates: [{ key: "sites", value: "2", provenance: "buyer" }, { key: "fridges", value: "12", provenance: "buyer" }, { key: "current_monitoring", value: "Paper logs", provenance: "buyer" }], next_step: null, objection: null, recommendation_confirmed: null, price_asked: true, asked: null };
const quoteArgs = { lines: [{ sku: "SNS-200", qty: 12 }, { sku: "GW-10", qty: 2 }], discount_percent: 0, offer: null, sites: 2, remove_auto_added: null, exception: null, headline: "Monitoring for your two sites", assumed: null };

/**
 * W3: a ready quote's fixed sentence, as the engine keeps it for a text-output fallback (the model's result has no
 * say_this): the same builder the engine uses (lib/voice-guarded/quote-spoken.ts).
 */
async function fixedSentence(q: Record<string, unknown>, order?: QuoteOrder): Promise<string> {
  return (await spokenOf(q, order)).sayThis;
}

/** The quote's spoken data as the engine builds it (lib/voice-guarded/quote-spoken.ts). */
async function spokenOf(q: Record<string, unknown>, order?: QuoteOrder) {
  const [account] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, acc));
  // The model's result names the quote as "T-<n> v<version>" on a test call (lib/quotes/numbers.ts; no ids).
  const ref = parseQuoteRef(String(q.quote))!;
  const version = ref.version;
  // Test calls: the quote is in the test sequence (quotes.is_test), numbered apart from real quotes.
  const [row] = await db.select({ id: quotes.id }).from(quotes).where(and(eq(quotes.accountId, acc), eq(quotes.isTest, true), eq(quotes.number, ref.number)));
  const s = await loadQuoteSpoken(db, { account, quoteId: row.id, version: Number(version), language: "en", ...(order ? { order } : {}) });
  return s!;
}

/**
 * The quote's amount phrases (unit prices, then the totals), as the engine keeps them for the reply checks; the model
 * gets each of them inside say_in_order (checked here), no separate list (results as data, 1 Dec 2026).
 */
async function amountPhrases(q: Record<string, unknown>): Promise<string[]> {
  const say = (await spokenOf(q)).sayExactly;
  const inOrder = (q.say_in_order ?? []) as string[];
  for (const p of say) expect(inOrder.some((e) => e.includes(p))).toBe(true);
  return say;
}

describe("B1: objection cards arrive with the save (test calls)", () => {
  it("the up-front instructions: the method and 11 cards out (test call ~46.9k → ~34k chars); the safety cards kept; buyer calls as before", async () => {
    const test = await call();
    const buyer = await call({ buyer: true });
    const ti = test.conn().cfg.instructions;
    const bi = buyer.conn().cfg.instructions;
    expect(bi.length).toBeGreaterThan(46_000);
    expect(bi.length).toBeLessThan(47_500);
    expect(ti.length).toBeGreaterThan(32_500);
    expect(ti.length).toBeLessThan(35_500);
    expect(bi).toContain("The four moves");
    expect(bi).toContain("### \"Too expensive\"\n");
    expect(ti).not.toContain("The four moves");
    expect(ti).not.toContain("### \"Too expensive\"\n");
    for (const t of ["The buyer asks for a person", "The buyer is upset", "A question with no approved answer"]) expect(ti).toContain(`### ${t}\n`);
    expect(ti).toContain("save it first: call update_deal_state with objection before you say anything.");
    await test.end();
    await buyer.end();
  });

  it("a save gives its card: what to do now, the seller's facts and approved answer, no price offer; a buyer call gets the plain note only", async () => {
    for (const buyer of [false, true]) {
      const k = await call({ buyer });
      await k.respond("Hi, this is Maya, Polar Demo's automated assistant. How do you check your fridges today?");
      await k.buyerSays("We already pay for an alarm company, that's enough.");
      const r = await k.tool("update_deal_state", obj("existing_solution", "We already pay for an alarm company", 1, false));
      if (buyer) {
        expect(r.objection_card).toBeUndefined();
        expect(r.objection_recorded).toMatchObject({ play: "existing_solution", status: "open", steps_used: [1] });
      } else {
        const card = r.objection_card as Record<string, unknown>;
        expect(card).toMatchObject({
          concern: "\"I already have something\"", buyer_words: "We already pay for an alarm company",

          approved_answers: [{ buyer_says: "We already pay for an alarm company." }],
          // Concessions last: closed on the first save (nothing understood or answered yet).
          concessions_open: false,
          price_offer: "No price offer for this concern. A smaller first step or other terms: not available yet (first understand and answer the concern).",
          answers_left: "A couple more answers at most, then offer a time to come back.",
          after_last: "Offer a time to come back to it; if they decline, offer a short call with a member of our team.",
        });
        // The moves as options with when each fits; the move named in this save (1) is the one taken now, not done.
        const steps = card.steps as { step: number; move: string; when: string | null; done: boolean }[];
        expect(steps[0]).toEqual({ step: 1, move: "Say what their current solution does well, and ask what they would improve about it if they could.", when: "First reply, when they name what they use today.", kind: "understand", done: false });
        expect(steps.map((s) => s.when)).toEqual(CARD_STEP_WHEN.existing_solution);
        expect(card).not.toHaveProperty("do_now");
        expect(String(card.seller_facts)).toMatch(/alarm company covers doors/);
        expect(r.objection_recorded).toEqual({ play: "existing_solution", status: "open" });
        expect(String(r.stage)).toMatch(/\nPaused: the buyer has an open objection \("I already have something": "We already pay for an alarm company"\)\. Take the move of its card that fits what the buyer just said and is not done yet/);
      }
      await k.end();
    }
  });

  it("a scripted price objection: too expensive → the card allows check_offer on the quote → the offer → a quote with its id", async () => {
    const k = await call();
    await k.respond("Hi, this is Maya, Polar Demo's automated assistant. How do you check your fridges today?");
    await k.buyerSays("Paper. We have two sites and twelve fridges. How much would it cost?");
    await k.tool("update_deal_state", facts);
    const q = await k.tool("create_quote", quoteArgs);
    expect(q).toMatchObject({ ok: true, status: "ready" });
    const number = String(q.quote).split(" ")[0];
    await k.respond(`${await fixedSentence(q)} Shall I send you the order form?`);
    await k.buyerSays("That's too expensive for us. Can you do anything on the price?");
    // The demo's draft edited its "Too expensive" play (lib/demo/states.ts seedCompareDraft): the seller's own card,
    // followed in its order with no kinds and no concessions gate (the company decides); the price offer line as before.
    const saved = await k.tool("update_deal_state", obj("too_expensive", "That's too expensive for us. Can you do anything on the price?", 1, false));
    const card = saved.objection_card as { concern: string; price_offer: string; concessions_open?: boolean; steps: { move: string; kind?: string }[] };
    expect(card).not.toHaveProperty("concessions_open");
    for (const s of card.steps) expect(s).not.toHaveProperty("kind");
    expect(card.concern).toBe("\"Too expensive\"");
    // W3: the card's step question as a description (no quoted sentence to read out).
    expect(card.steps.map((s) => s.move), JSON.stringify(card.steps)).toContain(`${STEP_SWAPS[0].to} If something else is, handle that first.`);
    expect(JSON.stringify(card)).not.toContain("If the price worked, is anything else in the way?");
    // Interim (Part A, "T-n everywhere"): lib/voice-guarded/objection-card.ts (voice-owned) still names the quote
    // "Q-<stored number>" until Voice adopts quoteNumberLabel; check_offer resolves either form to this test quote.
    const cardRef = `Q-${parseQuoteRef(number)!.number}`;
    expect(card.price_offer).toMatch(new RegExp(`^You may now call check_offer for ${cardRef} with the trade the buyer named \\(or next\\)\\.`));
    // The model copies the card's form: "Q-<stored number>" resolves to this test lead's T- quote (leadQuoteByRef).
    const offer = await k.tool("check_offer", { quote: cardRef, reason: "next", lines: null, sites: null });
    expect(offer, JSON.stringify(offer)).toMatchObject({ ok: true, quote: `${number} v1` });
    const id = (offer.offer as { offer_id?: string } | null)?.offer_id;
    expect(id).toMatch(/^OF-/);
    await k.respond("I can do that if you sign this week. Shall I update the quote?");
    await k.buyerSays("Yes, do that.");
    const again = await k.tool("update_deal_state", obj("too_expensive", "", 4, true, "settled"));
    expect(again.objection_card).toBeUndefined();
    const lines = (offer.offer as { lines?: { sku: string; qty: number }[] }).lines ?? quoteArgs.lines;
    const pct = (offer.offer as { discount_percent?: number }).discount_percent ?? 0;
    const q2 = await k.tool("create_quote", { ...quoteArgs, lines, offer: id, discount_percent: pct });
    expect(q2, JSON.stringify(q2)).toMatchObject({ ok: true, status: "ready" });
    await k.end();
  });

  it("a call that continues with an open objection: the open objection in the same plain words; a buyer call keeps Classic's block", async () => {
    const k = await call();
    await k.respond("Hi, this is Maya, Polar Demo's automated assistant. How do you check your fridges today?");
    await k.buyerSays("Let me think about it.");
    await k.tool("update_deal_state", obj("need_to_think", "Let me think about it", 1, true));
    await k.end();
    const next = await call({ conversationId: k.conversationId });
    const ti = next.conn().cfg.instructions;
    expect(ti).toContain("## Open objection\n\"I need to think\" or \"I'll ask my partner\", in the buyer's words: \"Let me think about it\".\nIts moves, each with when it fits and its kind: take the one that fits what the buyer says now, never one already done.\n- Done already: ");
    expect(ti).toContain("\n- If someone else decides: ask what that person will care about most, then sum it up for them in two or three short sentences (what it solves, what it costs, the next step) and offer to answer their questions in the chat or on a short call. (When: Someone else decides.) (Kind: answer)\n");
    expect(ti).toContain("\nConcessions open: no (not yet: no move to answer this concern done yet).\n");
    expect(ti).toContain("\nAnswers left: One more answer, then offer a time to come back.");
    expect(ti).not.toContain("What to do now");
    expect(ti).not.toMatch(/Attempts used|\[used\]|Last rung/);
    await next.end();
    const buyerNext = await call({ conversationId: k.conversationId, buyer: true });
    expect(buyerNext.conn().cfg.instructions).toMatch(/Attempts used: 1 of 2\./);
    await buyerNext.end();
  });

  it("dump", async () => {
    if (!DUMP) return;
    for (const buyer of [false, true]) {
      const k = await call({ buyer });
      writeFileSync(`${DUMP}/instructions-${buyer ? "buyer" : "test"}.txt`, k.conn().cfg.instructions);
      await k.end();
    }
    const k = await call();
    await k.respond("Hi, this is Maya, Polar Demo's automated assistant. Some calls may be recorded for quality review. How do you check them today?");
    await k.buyerSays("We already pay for an alarm company, that's enough.");
    const r1 = await k.tool("update_deal_state", obj("existing_solution", "We already pay for an alarm company", 1, false));
    await k.buyerSays("We have two sites and twelve fridges. How much?");
    await k.tool("update_deal_state", { ...facts, objection: { play: "existing_solution", buyer_words: "", step: null, attempt: false, status: "settled" } });
    const q = await k.tool("create_quote", quoteArgs);
    await k.respond(await fixedSentence(q));
    await k.buyerSays("That's too expensive for us.");
    const r2 = await k.tool("update_deal_state", obj("too_expensive", "That's too expensive for us", 1, false));
    writeFileSync(`${DUMP}/cards.json`, JSON.stringify({ r1, q, r2 }, null, 2));
    await k.end();
    const k2 = await call({ conversationId: k.conversationId });
    writeFileSync(`${DUMP}/instructions-continuing.txt`, k2.conn().cfg.instructions);
    await k2.end();
    expect(true).toBe(true);
  });
});

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
/** The part of the instructions after the facts heading (the facts and the conversation). */
const historyPart = (s: string) => s.slice(s.indexOf("## Facts of this conversation") >= 0 ? s.indexOf("## Facts of this conversation") : s.indexOf("## Conversation so far"), s.indexOf("\n## This call\n"));

describe("B2: the whole conversation and its facts at call start (test calls)", () => {
  it("a fresh call: no conversation, no facts, no recap", async () => {
    const k = await call();
    const ti = k.conn().cfg.instructions;
    expect(ti).not.toContain("## Conversation so far");
    expect(ti).not.toContain("## Facts of this conversation");
    expect(ti).not.toContain("Conversation so far (latest last)");
    await k.end();
  });

  it("a call that continues a chat with a quote, an offer and the order form: the whole conversation unclipped, the facts; no stage, id or link; a buyer call keeps the recap", async () => {
    const long = `We run two cafés and ${"we really care about the cold chain, ".repeat(14)}so tell me everything.`;
    expect(long.length).toBeGreaterThan(400);
    const first = await call({ chat: [{ actor: "agent", body: "Hi Test, this is Maya, the automated assistant of Polar Demo. How do you check your fridges today?" }, { actor: "buyer", body: long }] });
    await first.respond("Got it. How many fridges in total?");
    await first.buyerSays("Paper logs. Two sites, twelve fridges. How much?");
    await first.tool("update_deal_state", facts);
    const q = await first.tool("create_quote", quoteArgs);
    const number = String(q.quote).split(" ")[0];
    await first.respond(`${await fixedSentence(q)} Shall I send the order form?`);
    await first.buyerSays("Too expensive. Any discount?");
    await first.tool("update_deal_state", obj("too_expensive", "Too expensive", 1, false));
    const offer = await first.tool("check_offer", { quote: number, reason: "next", lines: null, sites: null });
    const id = (offer.offer as { offer_id: string }).offer_id;
    await first.respond("I can take a little off if you sign this week. Shall I send the form with the current quote?");
    await first.buyerSays("Yes, send me the order form.");
    const form = await first.tool("send_order_form", { quote: number });
    expect(form).toMatchObject({ ok: true });
    await first.respond("The order form is in the chat.");
    await first.end();
    const stored = await db.select().from(messages).where(eq(messages.conversationId, first.conversationId));
    expect(stored.some((m) => /https?:\/\/|\/f\//.test(m.body))).toBe(true);

    const next = await call({ conversationId: first.conversationId });
    const ti = next.conn().cfg.instructions;
    const part = historyPart(ti);
    // The facts: the quote with its lines, totals and valid-until; the offer and how it stands; the order form.
    expect(part).toMatch(new RegExp(`^## Facts of this conversation\\nQuotes \\(newest first\\):\\n- ${number} v1\\. Status: [^.]+\\. Valid until: \\d{4}-\\d{2}-\\d{2}\\.\\n  Lines: 12 × SNS-200`));
    expect(part).toContain("  Totals: today ₪");
    expect(part).toContain(`Offers made (oldest first):\n- ${id} on ${number}`);
    expect(part).toContain(`\nOrder form: for ${number}`);
    // The whole conversation: the opener, the long line unclipped, the tool calls as lines, the call's lines.
    expect(part).toContain("\n## Conversation so far (oldest first;");
    expect(part).toContain("\nAgent: Hi Test, this is Maya, the automated assistant of Polar Demo. How do you check your fridges today?");
    expect(part).toContain(`\nBuyer: ${long}`);
    expect(part).toContain("\nTool call: create_quote ");
    expect(part).toContain("\nBuyer: (On the voice call) Yes, send me the order form.");
    expect(part).not.toMatch(/## Stage now|https?:\/\/|\/f\/[A-Za-z0-9]/);
    expect(part).not.toMatch(UUID);
    expect(part).toContain("Your order form: (link in the chat)");
    // Objection saves in plain words: no step or attempt counts.
    expect(part).toContain("Tool call: update_deal_state ");
    expect(part).not.toMatch(/steps_used|"attempts?"|"step"|Attempts used/);
    expect(ti).not.toContain("Conversation so far (latest last)");
    await next.end();

    const buyer = await call({ conversationId: first.conversationId, buyer: true });
    const bi = buyer.conn().cfg.instructions;
    expect(bi).toContain("Conversation so far (latest last):");
    expect(bi).not.toContain("## Conversation so far (oldest first");
    expect(bi).not.toContain("## Facts of this conversation");
    await buyer.end();
  });

  it("a chat turn's round text (dee33a8): rendered before its tool-call line, the reply line is the rest; a guard-changed reply stays whole", async () => {
    const c = (await startVoiceTestConversation(db, acc, admin.id, { scenario: null, language: "en" }))!;
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, c.conversationId));
    let ms = Date.UTC(2026, 10, 26, 9, 0, 0);
    const add = async (actor: "buyer" | "agent", body: string) => {
      const [m] = await db.insert(messages).values({ accountId: acc, conversationId: c.conversationId, actor, body, language: "en", createdAt: new Date(ms += 30_000), ...(actor === "agent" ? { agentVersionId: conv.agentVersionId } : {}) } as never).returning();
      return m.id;
    };
    const search = { name: "search_catalog", input: { query: "battery" }, outcome: "ok" as const };
    await add("buyer", "Does it run on a battery?");
    const placed = await add("agent", "Let me check that.\n\nYes, it runs on a replaceable battery.");
    await db.insert(toolCalls).values({ accountId: acc, conversationId: c.conversationId, messageId: placed, sequence: 1, ...search, result: { ok: true, roundText: "Let me check that.", items: [] } });
    await add("buyer", "How long?");
    // A guard changed the reply: it is not the round texts joined, so it stays whole and no round text is placed.
    const changed = await add("agent", "It lasts for years.");
    await db.insert(toolCalls).values({ accountId: acc, conversationId: c.conversationId, messageId: changed, sequence: 2, ...search, result: { ok: true, roundText: "It costs ₪1,180.00 before VAT.", items: [] } });
    const k = await call({ conversationId: c.conversationId });
    const lines = historyPart(k.conn().cfg.instructions).split("\n").map((l) => l.replace(/^(Tool call: \S+).*$/, "$1"));
    expect(lines.slice(lines.findIndex((l) => l.startsWith("Buyer: Does it")))).toEqual([
      "Buyer: Does it run on a battery?", "Agent: Let me check that.", "Tool call: search_catalog", "Agent: Yes, it runs on a replaceable battery.",
      "Buyer: How long?", "Tool call: search_catalog", "Agent: It lasts for years.",
    ]);
    expect(k.conn().cfg.instructions).not.toMatch(/roundText|1,180\.00/);
    await k.end();
  });

  it("a reconnect mid-call: the new connection gets the whole conversation (the chat before the call too), not only the call's last lines", async () => {
    const chat: ChatLine[] = [{ actor: "agent", body: "Hi Test, this is Maya, the automated assistant of Polar Demo. How do you check your fridges today?" }];
    for (let i = 1; i <= 8; i++) chat.push({ actor: "buyer", body: `Chat line ${i} from the buyer.` }, { actor: "agent", body: `Answer ${i} from the agent?` });
    const k = await call({ chat });
    await k.respond("Picking up: how many fridges?");
    for (let i = 1; i <= 12; i++) {
      await k.buyerSays(`Call line ${i}.`);
      await k.respond(`Reply ${i}?`);
    }
    k.conn().emit({ type: "going-away" });
    await k.run(3_000);
    expect(k.model.conns).toHaveLength(2);
    const ti = k.conn().cfg.instructions;
    expect(ti).toContain("The call dropped for a moment and is connected again.");
    for (const l of ["Buyer: Chat line 1 from the buyer.", "Agent: Answer 8 from the agent?", "Call line 1.", "Call line 12.", "Reply 12?"]) expect(ti, l).toContain(l);
    expect(ti).not.toContain("Conversation so far (latest last)");
    await k.end();
  });
});

const sessionNotice = async (id: string) => (await db.select({ said: voiceSessions.recordingNoticeSaid }).from(voiceSessions).where(eq(voiceSessions.id, id)))[0].said;

describe("B3: fixed sentences only where a mistake costs (test calls)", () => {
  it("(a) a fresh recorded test call: the welcome as a checklist with the notice in the agent's own words; a buyer call: the fixed line as before", async () => {
    const k = await call();
    const prompt = String(k.conn().responses[0]);
    // Free recording notice (test calls): no quoted notice sentence.
    expect(prompt).toMatch(/^The call has just connected\. Speak first, in one short turn, in English\. Say, in your own words and in this order:\n- your name, Maya, and that you are the automated assistant of Polar Demo;\n- right after your name, required in this first line \(not later\): that calls may be recorded for quality review, in your own words, in English, as one short plain sentence, as in the written opener below;\n/);
    expect(prompt).not.toMatch(/word for word/);
    // The reference opener carries the notice right after its first sentence (owner-approved, 1 Dec 2026), in the
    // checklist and in the instructions' opener line (the lean tail's welcome reference).
    const ref = /The written opener, for reference: "([^"]*)"$/.exec(prompt)?.[1] ?? "";
    expect(ref).toMatch(/^[^.!?]*[.!?] Some calls may be recorded for quality review\. /);
    expect(prompt).toContain("\n- one opening question.\nNothing else: no offer, no price and no second question. The written opener, for reference: \"");
    expect(k.conn().cfg.instructions).toContain(`Your written opener, for reference only (when the call connects you say your welcome in your own words, as the system asks): "${ref}"`);
    await k.end();
    const b = await call({ buyer: true });
    expect(String(b.conn().responses[0])).toMatch(/^The call has just connected\. Say your opening line now, in your own voice: ".*Some calls may be recorded for quality review\..*" Say all of it\.$/);
    expect(b.conn().cfg.instructions).toContain("Your opening line, which you say first when the call connects: \"");
    await b.end();
  });

  it("(a) a test call that continues a chat: the pick-up line is free", async () => {
    const k = await call({ chat: [{ actor: "agent", body: "Hi Test, this is Maya. How do you check your fridges today?" }, { actor: "buyer", body: "On paper." }] });
    expect(String(k.conn().responses[0])).toMatch(/\nThen pick up where the chat was: answer the buyer's last open message or re-ask your last open question, in one or two sentences, in English\.$/);
    await k.end();
  });

  it("(c) the notice is marked as said only when the first line said it; else the next call says it again; a line cut before it does not count", async () => {
    // Said: marked.
    const said = await call({ speaker: false });
    expect(await sessionNotice(said.s.sessionId)).toBe(false);
    said.conn().emit({ type: "audio", pcm: new Uint8Array(480) });
    said.conn().emit({ type: "agent-transcript", text: "Hi Test, this is Maya, Polar Demo's automated assistant. Some calls may be recorded for quality review. How do you check your fridges today?", final: true });
    said.conn().emit({ type: "turn-done" });
    await said.run(300);
    expect(await sessionNotice(said.s.sessionId)).toBe(true);
    expect(said.logs.some((l) => l.endsWith("recording notice: said (first line)"))).toBe(true);
    await said.end();
    // Left out: not marked; the next call on that conversation asks for it again.
    const left = await call({ speaker: false });
    left.conn().emit({ type: "audio", pcm: new Uint8Array(480) });
    left.conn().emit({ type: "agent-transcript", text: "Hi Test, this is Maya from Polar Demo. How do you check your fridges today?", final: true });
    left.conn().emit({ type: "turn-done" });
    await left.run(300);
    expect(await sessionNotice(left.s.sessionId)).toBe(false);
    await left.end();
    const again = await call({ speaker: false, conversationId: left.conversationId });
    expect(String(again.conn().responses[0])).toContain("First say (required) that calls may be recorded for quality review, in your own words, in English, as one short plain sentence.");
    await again.end();
    // Cut before the notice finished: not marked.
    const cut = await call({ speaker: false });
    cut.conn().emit({ type: "audio", pcm: new Uint8Array(480) });
    cut.conn().emit({ type: "agent-transcript", text: "Hi Test, this is Maya, Polar Demo's automated assistant. Some calls may be", final: false });
    cut.conn().emit({ type: "turn-done", interrupted: true });
    await cut.run(300);
    expect(await sessionNotice(cut.s.sessionId)).toBe(false);
    expect(cut.logs.some((l) => l.endsWith("recording notice: not said (cut)"))).toBe(true);
    await cut.end();
    // A buyer call: marked when asked for, as before.
    const buyer = await call({ buyer: true, speaker: false });
    expect(await sessionNotice(buyer.s.sessionId)).toBe(true);
    await buyer.end();
  });

  const ASK = /^You did not say at the start of the call that calls may be recorded for quality review\. Tell the buyer briefly, in your own words, in one short plain sentence, only that calls may be recorded for quality review\. Do not use the answer for when a buyer asks about the recording\. Then stop and wait for the buyer\. Say it in English/;
  const asks = (k: Awaited<ReturnType<typeof call>>) => k.conn().responses.filter((r) => ASK.test(String(r)));
  const line = async (k: Awaited<ReturnType<typeof call>>, text: string) => {
    k.conn().emit({ type: "audio", pcm: new Uint8Array(480) });
    k.conn().emit({ type: "agent-transcript", text, final: true });
    k.conn().emit({ type: "turn-done" });
    await k.run(300);
  };

  it("(free notice) a first line that mentions recording in other words counts as said: no ask", async () => {
    for (const queue of [false, true]) {
      const k = await call({ speaker: false, queue });
      await line(k, "Hi Test, I'm Maya, Polar Demo's automated assistant, and just so you know, this call might be recorded so we can improve. How do you check your fridges today?");
      if (queue) {
        k.engine.onClientMessage({ t: "played", tailMs: 40 });
        await k.settle();
      }
      expect(await sessionNotice(k.s.sessionId)).toBe(true);
      expect(k.logs.some((l) => l.endsWith("recording notice: said (first line)"))).toBe(true);
      expect(asks(k)).toEqual([]);
      expect(k.logs.some((l) => l.includes("recording notice: asked"))).toBe(false);
      await k.end();
    }
  });

  it("(free notice) a first line without it: ONE ask after it (a must note: after the browser played the line), then marked when the next line mentions recording", async () => {
    // The one output queue: the ask waits for the first line to finish playing, then goes before the buyer is answered.
    const k = await call({ speaker: false, queue: true });
    await line(k, "Hi Test, this is Maya from Polar Demo. How do you check your fridges today?");
    expect(k.logs.some((l) => l.endsWith("recording notice: not said (first line)"))).toBe(true);
    expect(asks(k)).toEqual([]);
    expect(k.logs.some((l) => /out q\d+ kind=note:recording notice queued/.test(l))).toBe(true);
    k.engine.onClientMessage({ t: "played", tailMs: 40 });
    await k.settle();
    expect(asks(k)).toHaveLength(1);
    expect(k.logs.some((l) => l.endsWith("recording notice: asked after the first line (missing)"))).toBe(true);
    expect(await sessionNotice(k.s.sessionId)).toBe(false);
    await line(k, "Just so you know, calls may be recorded for quality review.");
    expect(k.logs.some((l) => l.endsWith("recording notice: said (after)"))).toBe(true);
    expect(await sessionNotice(k.s.sessionId)).toBe(true);
    // Once only: a later line changes nothing, and nothing is asked again.
    await k.buyerSays("On paper.");
    await line(k, "Got it. How many fridges do you have?");
    expect(asks(k)).toHaveLength(1);
    expect(await sessionNotice(k.s.sessionId)).toBe(true);
    await k.end();

    // Without the queue (its rollback state): the ask goes as notes go today, at once after the line.
    const q = await call({ speaker: false });
    await line(q, "Hi Test, this is Maya from Polar Demo. How do you check your fridges today?");
    expect(asks(q)).toHaveLength(1);
    // The answer left it out again: not said (after); not marked, and not asked a second time.
    await line(q, "Sorry, let me ask again: how do you check your fridges today?");
    expect(q.logs.some((l) => l.endsWith("recording notice: not said (after)"))).toBe(true);
    expect(await sessionNotice(q.s.sessionId)).toBe(false);
    expect(asks(q)).toHaveLength(1);
    await q.end();
  });

  it("(b) text output: a framed quote with the amount phrases as given is spoken as written; another amount falls back to the fixed sentence", async () => {
    for (const framedOk of [true, false]) {
      const k = await call();
      await k.respond("Hi Test, this is Maya, Polar Demo's automated assistant. Some calls may be recorded for quality review. How do you check your fridges today?");
      await k.buyerSays("Paper. We have two sites and twelve fridges. How much?");
      await k.tool("update_deal_state", facts);
      const q = await k.tool("create_quote", quoteArgs);
      expect(Array.isArray(q.say_in_order)).toBe(true);
      expect(q).toMatchObject({ quote_in_chat: true, order: "items, then totals" });
      expect(q.message).toBeUndefined();
      // W3: the model gets no sample sentence on the text path either (the same shape as the audio path).
      expect(q.say_this).toBeUndefined();
      expect(Array.isArray(q.lines_spoken)).toBe(true);
      expect(JSON.stringify(q)).not.toContain("say_this");
      expect(JSON.stringify(q)).not.toContain("one good way to say it");
      expect(JSON.stringify(q)).not.toContain("That's nine thousand");
      // The stage block next to it still gives way to the amount phrases (no "Do:" asking for words of its own).
      expect(String(q.stage ?? "")).not.toMatch(/^Do: (tell|say|answer|recommend|react|this is your first)/m);
      const say = await amountPhrases(q);
      const reply = framedOk
        ? `For your two sites that's twelve wireless fridge sensors at ${say[0]} each and two kitchen hubs at ${say[1]} each, plus ${say[2]} a month each. All in, ${say[4]} today and ${say[5]} a month, including VAT. The exact figures are in the chat. Shall I send the order form?`
        : "That comes to about ₪9,936 today. Shall I send the order form?";
      await k.respond(reply);
      await k.run(4_000);
      const rows = await db.select({ body: messages.body }).from(messages).where(eq(messages.conversationId, k.conversationId));
      if (framedOk) {
        expect(k.logs.some((l) => l.endsWith("quote framing: ok"))).toBe(true);
        expect(rows.some((r) => r.body === reply)).toBe(true);
      } else {
        expect(k.logs.some((l) => l.endsWith("quote framing: fallback (amount not from the quote)"))).toBe(true);
        // The engine still speaks the fixed sentence it kept (never given to the model), with the reply's close.
        const fixed = await fixedSentence(q);
        expect(fixed).toMatch(/^Twelve wireless fridge sensors at /);
        expect(rows.some((r) => r.body === `${fixed} Shall I send the order form?`)).toBe(true);
        expect(rows.some((r) => r.body.includes("₪9,936"))).toBe(false);
      }
      await k.end();
    }
  });

  it("(b) audio output, buyer call: the fixed say_this, no say_exactly", async () => {
    const k = await call({ speaker: false, buyer: true });
    await k.buyerSays("Paper. We have two sites and twelve fridges. How much?");
    await k.tool("update_deal_state", facts);
    const q = await k.tool("create_quote", quoteArgs);
    expect(q).toMatchObject({ ok: true, status: "ready" });
    expect(q.say_exactly).toBeUndefined();
    expect(q.say_in_order).toBeUndefined();
    expect(String(q.say_this)).toMatch(/The exact figures are in the chat\.$/);
    expect(String(q.message)).toMatch(/Say say_this now, as written/);
    await k.end();
  });
});

/** The quote's reply on an audio-out model: its audio and transcript, then the turn's end. */
async function audioReply(k: Awaited<ReturnType<typeof call>>, text: string, o: { final?: boolean } = {}) {
  k.conn().emit({ type: "audio", pcm: new Uint8Array(480) });
  if (text) k.conn().emit({ type: "agent-transcript", text, final: o.final ?? true });
  k.conn().emit({ type: "turn-done" });
  await k.run(300);
}
const CORRECTION = /Correct it now in one short sentence: the quote is /;
const corrections = (k: Awaited<ReturnType<typeof call>>) => k.conn().responses.filter((r) => CORRECTION.test(String(r)));
/**
 * A correction is held after the quote's reply (owner, 1 Dec 2026): the buyer's next turn and the agent's reply to it
 * (which does not say the totals) come first; then it goes.
 */
async function nextExchange(k: Awaited<ReturnType<typeof call>>, o: { buyer?: string; reply?: string } = {}) {
  expect(k.logs.some((l) => l.endsWith("quote correction: held until after the buyer's turn"))).toBe(true);
  expect(corrections(k)).toEqual([]);
  await k.buyerSays(o.buyer ?? "OK. How long is delivery?");
  expect(corrections(k)).toEqual([]);
  await audioReply(k, o.reply ?? "About a week to set up. Anything else I can help with?");
  await k.run(2_000);
}

describe("W1: quote framing free on audio-out models too, checked after the reply (test calls)", () => {
  /** A test call on an audio-out model up to its quote: the result and the totals phrase the note gives. */
  async function quoted(modelId?: string) {
    const k = await call({ speaker: false, ...(modelId ? { modelId } : {}) });
    await k.buyerSays("Paper. We have two sites and twelve fridges. How much?");
    await k.tool("update_deal_state", facts);
    const q = await k.tool("create_quote", quoteArgs);
    const say = await amountPhrases(q);
    return { k, q, say, totals: `${say[4]} today and ${say[5]} a month, including VAT` };
  }

  it("the result: ONE ordered list (say_in_order) in the seller's order, per-line phrases, labels; no script, no sentence, no up-front totals", async () => {
    const { k, q, say } = await quoted();
    expect(q).toMatchObject({ ok: true, status: "ready", quote_in_chat: true, order: "items, then totals", amounts: "say as written", exact_figures: "in the chat" });
    expect(q.say_this).toBeUndefined();
    expect(q.say_exactly).toBeUndefined();
    expect(q.message).toBeUndefined();
    // The totals that competed with the order are gone (the live call said them first because the data put them first).
    for (const k2 of ["totals", "price_basis", "delivery_by"]) expect(q).not.toHaveProperty(k2);
    expect(String(q.delivery)).toMatch(/^by about \d+ \w+$/);
    // Default order: each item first, then the totals last.
    const order = q.say_in_order as string[];
    expect(order[0]).toBe(`twelve wireless fridge sensors at ${say[0]} each, one time`);
    expect(order.at(-2)).toBe(`the total today: ${say[4]}, including VAT`);
    expect(order.at(-1)).toBe(`the monthly total: ${say[5]} a month, including VAT`);
    expect(Array.isArray(q.lines_spoken)).toBe(true);
    expect(JSON.stringify(q)).not.toMatch(/Tell the buyer|\bSay |Offer this/);
    await k.end();
  });

  it("correct framing: no note", async () => {
    const { k, say } = await quoted();
    await audioReply(k, `For your two sites that's twelve wireless fridge sensors at ${say[0]} each and two kitchen hubs at ${say[1]} each, plus ${say[2]} a month each. All in, ${say[4]} today and ${say[5]} a month, including VAT. The exact figures are in the chat. Shall I send the order form?`);
    expect(k.logs.some((l) => l.endsWith("quote framing: ok (audio)"))).toBe(true);
    expect(corrections(k)).toEqual([]);
    await k.end();
  });

  it("a wrong amount: ONE corrective note, as a response request; never a second one for that quote", async () => {
    const { k, say, totals } = await quoted();
    await audioReply(k, `All in, ${say[4]} today and two hundred shekels a month. Shall I send the order form?`);
    expect(k.logs.some((l) => l.endsWith("quote framing: mismatch (audio)"))).toBe(true);
    await nextExchange(k);
    expect(corrections(k)).toEqual([`You said an amount that is not on the quote. Correct it now in one short sentence: the quote is ${totals}. The exact figures are in the chat.`]);
    expect(k.logs.some((l) => l.endsWith("quote correction: sent after the buyer's turn and the reply"))).toBe(true);
    expect(k.logs.some((l) => l.endsWith("note sent: quote correction"))).toBe(true);
    // The correction itself, and any later reply, is not checked again: no loop.
    await audioReply(k, "Sorry, I misspoke: it's about two hundred shekels a month. The exact figures are in the chat.");
    await k.buyerSays("OK.");
    await audioReply(k, "It's three hundred shekels a month. Shall I send the form?");
    expect(corrections(k)).toHaveLength(1);
    expect(k.logs.filter((l) => l.includes("quote framing:"))).toHaveLength(1);
    await k.end();
  });

  it("a missing total: the note, after the next exchange", async () => {
    const { k, say, totals } = await quoted();
    await audioReply(k, `Twelve wireless fridge sensors at ${say[0]} each and two kitchen hubs at ${say[1]} each. The exact figures are in the chat. Shall I send the order form?`);
    await nextExchange(k);
    expect(corrections(k)).toEqual([`You left out the quote's total. Correct it now in one short sentence: the quote is ${totals}. The exact figures are in the chat.`]);
    await k.end();
  });

  it("by value: the quote said right but transcribed as digits, mixed, or without an \"and\": no note", async () => {
    const replies = [
      "Twelve wireless fridge sensors at 550 shekels each and two kitchen hubs at ₪660 each, plus NIS 90 a month each. All in, ₪9,936 today and 212 shekels a month, including VAT. The exact figures are in the chat. Shall I send the order form?",
      "Kitchen hubs at ₪660 each. All in, 9,936 shekels today and two hundred and twelve shekels a month, including VAT. Shall I send the order form?",
      "Sensors at five hundred fifty shekels each. All in, nine thousand nine hundred thirty-six shekels today and two hundred twelve shekels a month. Shall I send the order form?",
    ];
    for (const reply of replies) {
      const { k } = await quoted();
      await audioReply(k, reply);
      expect(k.logs.some((l) => l.endsWith("quote framing: ok (audio)")), reply).toBe(true);
      expect(corrections(k)).toEqual([]);
      await k.end();
    }
  });

  it("by value: a wrong amount in digits gets one note; an amount that cannot be read is not judged", async () => {
    const wrong = await quoted();
    await audioReply(wrong.k, "All in, ₪9,000 today and 212 shekels a month. Shall I send the order form?");
    await nextExchange(wrong.k);
    expect(corrections(wrong.k)).toEqual([`You said an amount that is not on the quote. Correct it now in one short sentence: the quote is ${wrong.totals}. The exact figures are in the chat.`]);
    await wrong.k.end();
    const unclear = await quoted();
    await audioReply(unclear.k, "All in, nine thousand nine hundred thirty six twelve shekels today and 212 shekels a month. Shall I send the order form?");
    expect(unclear.k.logs.some((l) => l.endsWith("quote framing: not judged (audio, unclear amount)"))).toBe(true);
    expect(corrections(unclear.k)).toEqual([]);
    await unclear.k.end();
  });

  it("a transcript too unreliable to judge (a marker only): nothing", async () => {
    const { k } = await quoted();
    await audioReply(k, "<no speech detected>");
    expect(k.logs.some((l) => l.endsWith("quote framing: not judged (audio, no transcript)"))).toBe(true);
    expect(corrections(k)).toEqual([]);
    await k.end();
  });

  it("Gemini: the check waits for the late transcript (a partial one at the turn's end is no missing total); a wrong amount in it: the note", async () => {
    for (const wrong of [false, true]) {
      const { k, say, totals } = await quoted("google/gemini-3.8-live");
      await audioReply(k, `Twelve wireless fridge sensors at ${say[0]} each`, { final: false });
      expect(corrections(k)).toEqual([]);
      const whole = `Twelve wireless fridge sensors at ${say[0]} each. All in, ${wrong ? "nine thousand shekels" : say[4]} today and ${say[5]} a month, including VAT. The exact figures are in the chat. Shall I send the order form?`;
      k.conn().emit({ type: "agent-transcript", text: whole, final: true, late: true });
      await k.run(2_000);
      if (wrong) await nextExchange(k);
      expect(corrections(k)).toEqual(wrong ? [`You said an amount that is not on the quote. Correct it now in one short sentence: the quote is ${totals}. The exact figures are in the chat.`] : []);
      expect(k.logs.some((l) => l.endsWith(wrong ? "quote framing: mismatch (audio)" : "quote framing: ok (audio)"))).toBe(true);
      await k.end();
    }
  });

  it("held (owner, 1 Dec 2026): never right after the quote's reply, nor after a reply before the buyer's turn", async () => {
    const { k, say } = await quoted("google/gemini-3.8-live");
    await audioReply(k, `All in, ${say[4]} today and two hundred shekels a month. Shall I send the order form?`);
    await k.run(2_000);
    expect(k.logs.some((l) => l.endsWith("quote correction: held until after the buyer's turn"))).toBe(true);
    await k.run(10_000);
    expect(corrections(k)).toEqual([]);
    // An agent line with no buyer turn before it (and no totals): still held.
    await audioReply(k, "Take your time.");
    await k.run(2_000);
    expect(corrections(k)).toEqual([]);
    await nextExchange(k);
    expect(corrections(k)).toHaveLength(1);
    await k.end();
  });

  it("dropped when a reply in between said the quote's totals (Gemini: by its late transcript)", async () => {
    for (const beforeBuyer of [false, true]) {
      const { k, say } = await quoted("google/gemini-3.8-live");
      await audioReply(k, `Twelve wireless fridge sensors at ${say[0]} each. Shall I send the order form?`);
      await k.run(2_000);
      const right = `All in, ${say[4]} today and ${say[5]} a month, including VAT.`;
      if (!beforeBuyer) await k.buyerSays("What's the total?");
      await audioReply(k, "All in,", { final: false });
      k.conn().emit({ type: "agent-transcript", text: right, final: true, late: true });
      await k.run(2_000);
      expect(k.logs.some((l) => l.endsWith("quote correction: dropped (said meanwhile)"))).toBe(true);
      if (beforeBuyer) await k.buyerSays("OK.");
      await audioReply(k, "Anything else?");
      await k.run(2_000);
      expect(corrections(k)).toEqual([]);
      await k.end();
    }
  });
});

describe("W4: the item prices are checked after the reply too (audio output, test calls)", () => {
  const ITEMS_NOTE = "You did not say what each item costs. Say it now, briefly: each item with its price, as written in lines_spoken. The exact figures are in the chat.";
  const notes = (k: Awaited<ReturnType<typeof call>>) => k.conn().responses.filter((r) => /^You (did not|said|left)/.test(String(r)));
  async function quoted(modelId?: string, o: { buyer?: boolean; speaker?: boolean; itemsReminder?: boolean } = {}) {
    const k = await call({ speaker: o.speaker ?? false, buyer: o.buyer, itemsReminder: o.itemsReminder, ...(modelId ? { modelId } : {}) });
    // The opening line first (it is protected from barge-in; the quote's reply is not).
    if (o.speaker) await k.respond("Hi Test, this is Maya, Polar Demo's automated assistant. Calls may be recorded for quality review. How do you check your fridges today?");
    else await audioReply(k, "Hi Test, this is Maya, Polar Demo's automated assistant. Calls may be recorded for quality review. How do you check your fridges today?");
    await k.run(1_000);
    await k.buyerSays("Paper. We have two sites and twelve fridges. How much?");
    await k.tool("update_deal_state", facts);
    const q = await k.tool("create_quote", quoteArgs);
    const say = q.say_in_order ? await amountPhrases(q) : [];
    return { k, q, say, totals: `${say[4]} today and ${say[5]} a month, including VAT` };
  }
  const traced = (k: Awaited<ReturnType<typeof call>>, reason: string) => k.logs.some((l) => l.endsWith(`quote framing mismatch reason=${reason}`));

  it("the totals said but no item price: no note (the reminder is off: QUOTE_ITEMS_REMINDER), the check logged", async () => {
    expect(QUOTE_ITEMS_REMINDER).toBe(false);
    const { k, say } = await quoted();
    await audioReply(k, `All in, ${say[4]} today and ${say[5]} a month, including VAT. The exact figures are in the chat. Shall I send the order form?`);
    expect(k.logs.some((l) => l.endsWith("quote framing: items missing (not reminded)"))).toBe(true);
    expect(k.logs.some((l) => l.endsWith("quote framing: mismatch (audio)"))).toBe(false);
    await k.buyerSays("Yes please.");
    await audioReply(k, "Great, it's on its way.");
    await k.run(10_000);
    expect(notes(k)).toEqual([]);
    await k.end();
  });

  it("the reminder turned back on: the totals said but no item price: ONE items note (the live finding)", async () => {
    const { k, say } = await quoted(undefined, { itemsReminder: true });
    await audioReply(k, `All in, ${say[4]} today and ${say[5]} a month, including VAT. The exact figures are in the chat. Shall I send the order form?`);
    expect(k.logs.some((l) => l.endsWith("quote framing: mismatch (audio)"))).toBe(true);
    expect(traced(k, "items_missing")).toBe(true);
    expect(notes(k)).toEqual([ITEMS_NOTE]);
    expect(k.logs.some((l) => l.endsWith("note sent: quote correction"))).toBe(true);
    // Once per quote: a later reply is not checked again.
    await audioReply(k, "Twelve sensors and two hubs. Shall I send it?");
    expect(notes(k)).toHaveLength(1);
    await k.end();
  });

  it("the items and the totals said: no note; one item price is enough", async () => {
    for (const items of [`twelve wireless fridge sensors at ${"%0"} each and two kitchen hubs at ${"%1"} each`, `two kitchen hubs at ${"%1"} each`]) {
      const { k, say } = await quoted();
      await audioReply(k, `For your sites: ${items.replace("%0", say[0]).replace("%1", say[1])}. All in, ${say[4]} today and ${say[5]} a month, including VAT. Shall I send the order form?`);
      expect(k.logs.some((l) => l.endsWith("quote framing: ok (audio)"))).toBe(true);
      expect(notes(k)).toEqual([]);
      await k.end();
    }
  });

  it("no item price and a total missing: the total's note only, after the next exchange (reminder on: ONE combined note)", async () => {
    const { k, say, totals } = await quoted();
    await audioReply(k, `That's ${say[4]} today. Shall I send the order form?`);
    expect(k.logs.some((l) => l.endsWith("quote framing: items missing (not reminded)"))).toBe(true);
    expect(traced(k, "total_missing")).toBe(true);
    await nextExchange(k);
    expect(notes(k)).toEqual([`You left out the quote's total. Correct it now in one short sentence: the quote is ${totals}. The exact figures are in the chat.`]);
    await k.end();
    const on = await quoted(undefined, { itemsReminder: true });
    await audioReply(on.k, `That's ${on.say[4]} today. Shall I send the order form?`);
    expect(traced(on.k, "items_missing+total_missing")).toBe(true);
    await nextExchange(on.k);
    expect(notes(on.k)).toEqual([
      `You did not say what each item costs, and you left out the quote's total. Say it now, briefly: each item with its price, as written in lines_spoken, then the total: the quote is ${on.totals}. The exact figures are in the chat.`,
    ]);
    await on.k.end();
  });

  it("a wrong amount (no item price either): the existing note only", async () => {
    const { k, say, totals } = await quoted();
    await audioReply(k, `All in, ${say[4]} today and two hundred shekels a month. Shall I send the order form?`);
    expect(traced(k, "amount_not_from_the_quote")).toBe(true);
    await nextExchange(k);
    expect(notes(k)).toEqual([`You said an amount that is not on the quote. Correct it now in one short sentence: the quote is ${totals}. The exact figures are in the chat.`]);
    await k.end();
  });

  it("a reply the buyer cut, or an amount that cannot be read: no items note", async () => {
    const cut = await quoted();
    cut.k.conn().emit({ type: "audio", pcm: new Uint8Array(480) });
    cut.k.conn().emit({ type: "agent-transcript", text: `All in, ${cut.say[4]} today and ${cut.say[5]} a month`, final: true });
    cut.k.conn().emit({ type: "speech-started" });
    cut.k.conn().emit({ type: "turn-done", interrupted: true });
    await cut.k.run(300);
    expect(cut.k.logs.some((l) => l.endsWith("quote framing: not judged (cut) (audio)"))).toBe(true);
    expect(notes(cut.k)).toEqual([]);
    await cut.k.end();
    const unclear = await quoted();
    await audioReply(unclear.k, `All in, nine thousand nine hundred thirty six twelve shekels today and ${unclear.say[5]} a month. Shall I send the order form?`);
    expect(unclear.k.logs.some((l) => l.endsWith("quote framing: not judged (audio, unclear amount)"))).toBe(true);
    expect(notes(unclear.k)).toEqual([]);
    await unclear.k.end();
  });

  it("the buyer spoke before the check (reminder on): no items-only note; with a total missing too, only the total's note, after the agent's reply", async () => {
    for (const totalToo of [false, true]) {
      const { k, say, totals } = await quoted("google/gemini-3.8-live", { itemsReminder: true });
      await audioReply(k, totalToo ? `That's ${say[4]} today. Shall I send it?` : `All in, ${say[4]} today and ${say[5]} a month, including VAT. Shall I send it?`);
      await k.buyerSays("How long is delivery?");
      await k.run(2_000);
      if (totalToo) {
        expect(traced(k, "total_missing")).toBe(true);
        // The buyer's turn came already: the agent's reply to it, then the note.
        expect(notes(k)).toEqual([]);
        await audioReply(k, "About a week to set up.");
        await k.run(2_000);
        expect(notes(k)).toEqual([`You left out the quote's total. Correct it now in one short sentence: the quote is ${totals}. The exact figures are in the chat.`]);
      } else {
        expect(k.logs.some((l) => l.endsWith("quote framing: not judged (audio, buyer spoke)"))).toBe(true);
        expect(notes(k)).toEqual([]);
      }
      await k.end();
    }
  });

  it("the text path is unchanged (checked word for word before speech, the totals only); a buyer call gets no check", async () => {
    const text = await quoted(undefined, { speaker: true });
    const reply = `All in, ${text.say[4]} today and ${text.say[5]} a month, including VAT. Shall I send the order form?`;
    await text.k.respond(reply);
    await text.k.run(4_000);
    expect(text.k.logs.some((l) => l.endsWith("quote framing: ok"))).toBe(true);
    const rows = await db.select({ body: messages.body }).from(messages).where(eq(messages.conversationId, text.k.conversationId));
    expect(rows.some((r) => r.body === reply)).toBe(true);
    expect(notes(text.k)).toEqual([]);
    await text.k.end();
    const buyer = await quoted(undefined, { buyer: true });
    await audioReply(buyer.k, "All in, nine thousand nine hundred and thirty-six shekels today. Shall I send the order form?");
    expect(buyer.k.logs.some((l) => l.includes("quote framing"))).toBe(false);
    expect(notes(buyer.k)).toEqual([]);
    await buyer.k.end();
  });
});

describe("L: the call's language changes only through switch_language (test calls)", () => {
  it("the up-front instructions: the language rule instead of Classic's sentences; switch_language and the transcription hint on a test call only", async () => {
    const test = await call();
    const buyer = await call({ buyer: true });
    const ti = test.conn().cfg.instructions;
    const bi = buyer.conn().cfg.instructions;
    for (const line of languageRule("en", ["en", "he"])) expect(ti).toContain(`\n${line}\n`);
    expect(ti).toContain(`\n${thisCallLanguageLine("en")}\n`);
    expect(ti).toContain("\n- Say product names as the seller wrote them; SKUs are never said aloud.\n");
    expect(ti).not.toMatch(CLASSIC_SPEAK_BUYER_LANGUAGE);
    expect(ti).not.toMatch(CLASSIC_THIS_CALL_LANGUAGE);
    expect(ti).not.toContain(CLASSIC_LANGUAGE_LINE);
    expect(ti).not.toContain("in the buyer's language,");
    // A buyer call: Classic's sentences as before, no tool, no hint.
    expect(bi).toMatch(CLASSIC_SPEAK_BUYER_LANGUAGE);
    expect(bi).toMatch(CLASSIC_THIS_CALL_LANGUAGE);
    expect(bi).toContain(CLASSIC_LANGUAGE_LINE);
    expect(test.conn().cfg.tools.map((x) => x.name)).toContain("switch_language");
    expect(buyer.conn().cfg.tools.map((x) => x.name)).not.toContain("switch_language");
    // The transcription hint (GPT-Realtime): the call's language, in the SDK's inputAudioTranscription; never in the retry.
    expect(test.conn().cfg.transcriptionLanguage).toBe("en");
    expect(buyer.conn().cfg.transcriptionLanguage).toBeUndefined();
    expect(toSdkSessionConfig(test.conn().cfg, "openai/gpt-realtime-mini").inputAudioTranscription).toEqual({ language: "en" });
    expect(toSdkSessionConfig(buyer.conn().cfg, "openai/gpt-realtime-mini").inputAudioTranscription).toEqual({});
    expect(toSdkSessionConfig({ ...test.conn().cfg, safe: true }, "openai/gpt-realtime-mini").inputAudioTranscription).toBeUndefined();
    expect(toSdkSessionConfig(test.conn().cfg, "google/gemini-3.8-live").inputAudioTranscription).toEqual({});
    expect(test.logs.some((l) => / model connected in \d+ms .* transcriptionLanguage=en /.test(l))).toBe(true);
    expect(test.logs.some((l) => l.endsWith("languages: en (call), en,he (seller); switch_language only"))).toBe(true);
    await test.end();
    await buyer.end();
  });

  it("a refused first setup with the transcription hint: retried as it was without the hint, then the safe retry", async () => {
    const k = await call();
    expect(k.conn().cfg.transcriptionLanguage).toBe("en");
    k.conn().emit({ type: "provider-event", kind: "error", name: "invalid_request_error", message: "Invalid value: 'language'" });
    await k.run(3_000);
    expect(k.model.conns).toHaveLength(2);
    expect(k.logs.some((l) => l.endsWith("transcription language hint refused: retried without it"))).toBe(true);
    // The same full config (tools, voice, transcription on), only the hint out.
    const second = k.conn().cfg;
    expect(second.transcriptionLanguage).toBeUndefined();
    expect(second.safe).toBeUndefined();
    expect(second.tools.map((x) => x.name)).toEqual(k.model.conns[0].cfg.tools.map((x) => x.name));
    expect(toSdkSessionConfig(second, "openai/gpt-realtime-mini").inputAudioTranscription).toEqual({});
    // Refused again: the safe retry, as before.
    k.conn().emit({ type: "provider-event", kind: "error", name: "invalid_request_error", message: "still refused" });
    await k.run(3_000);
    expect(k.model.conns).toHaveLength(3);
    expect(k.conn().cfg.safe).toBe(true);
    expect(k.conn().cfg.transcriptionLanguage).toBeUndefined();
    await k.end();
    // A buyer call (no hint): straight to the safe retry, as before.
    const b = await call({ buyer: true });
    b.conn().emit({ type: "provider-event", kind: "error", name: "invalid_request_error", message: "refused" });
    await b.run(3_000);
    expect(b.conn().cfg.safe).toBe(true);
    expect(b.logs.some((l) => /transcription language hint/.test(l))).toBe(false);
    await b.end();
  });

  it("a stray Spanish-looking line or a Hebrew word does not change the language; asked for Hebrew, the tool switches it: fixed replies, hints and the next connection in Hebrew", async () => {
    const k = await call();
    await k.respond("Hi Test, this is Maya, Polar Demo's automated assistant. Some calls may be recorded for quality review. How are you today?");
    await k.buyerSays("muy bien, ¿y tú?");
    await k.buyerSays("תודה");
    expect(k.logs.some((l) => l.endsWith("language heard: he; the call stays en (switch_language only)"))).toBe(true);
    const before = await k.tool("update_deal_state", { ...facts, updates: [{ key: "sites", value: "2", provenance: "buyer" }] });
    expect(String(before.message ?? "")).not.toContain("Say it in");
    expect(k.logs.some((l) => /language switched/.test(l))).toBe(false);
    expect(k.conn().notes).toEqual([]);
    // The buyer asks: the model calls the tool.
    await k.buyerSays("Sorry, can we continue in Hebrew?");
    const r = await k.tool("switch_language", { language: "he" });
    expect(r).toEqual({ ok: true, language: "he", message: "Continue in Hebrew from your next sentence." });
    expect(k.logs.some((l) => l.endsWith("language switched: en → he (tool)"))).toBe(true);
    // The hints and fixed replies in Hebrew from now on.
    await k.tool("update_deal_state", { ...facts, updates: [{ key: "fridges", value: "12", provenance: "buyer" }] });
    // (No quantity said by the buyer on this call: the guard's refusal, in Hebrew, with the Hebrew hint.)
    const q = await k.tool("create_quote", quoteArgs);
    expect(q).toMatchObject({ ok: false, rule: "Quantity not given" });
    expect(String(q.message)).toMatch(/^לא נוצרה הצעת מחיר;/);
    // Results as data (1 Dec 2026): the language as a field, not the "Say it in Hebrew" sentence.
    expect(q.reply_language).toBe("he");
    expect(String(q.message)).not.toContain("Say it in Hebrew");
    k.engine.onClientMessage({ t: "text", text: "4111 1111 1111 1111" });
    await k.run(300);
    expect(k.conn().responses.at(-1)).toContain(CALL_CARD_REPLY.he);
    // A reconnect: the new connection speaks Hebrew (instructions, language, transcription hint).
    k.conn().emit({ type: "going-away" });
    await k.run(3_000);
    expect(k.model.conns).toHaveLength(2);
    expect(k.conn().cfg.language).toBe("he");
    expect(k.conn().cfg.transcriptionLanguage).toBe("he");
    expect(k.conn().cfg.instructions).toContain("\n- Language: this call is in Hebrew. This seller sells in English or Hebrew.\n");
    await k.end();
  });

  it("a language outside the seller's is refused with the allowed list; the language stays", async () => {
    const k = await call();
    await k.buyerSays("¿Podemos hablar en español?");
    const r = await k.tool("switch_language", { language: "es" });
    expect(r).toMatchObject({ ok: false, rule: "Language not offered", allowed: ["en", "he"] });
    expect(String(r.message)).toBe(switchRefused("es", ["en", "he"]));
    expect(String(r.message)).toContain("Allowed: en, he (English or Hebrew).");
    expect(k.logs.some((l) => l.endsWith("language switch refused: es (allowed en,he)"))).toBe(true);
    expect(k.logs.some((l) => /language switched/.test(l))).toBe(false);
    await k.end();
  });

  it("text output: a reply in Hebrew on an English call without the tool is logged as drift and still spoken", async () => {
    const k = await call();
    await k.respond("שלום, אני מאיה. איך אפשר לעזור?");
    expect(k.logs.some((l) => l.endsWith("language drift: reply in he without switch (call en)"))).toBe(true);
    const rows = await db.select({ body: messages.body }).from(messages).where(eq(messages.conversationId, k.conversationId));
    expect(rows.some((m) => m.body === "שלום, אני מאיה. איך אפשר לעזור?")).toBe(true);
    await k.end();
  });

  it("buyer calls unchanged: a Hebrew line switches the call as before (the note), and switch_language is no tool there", async () => {
    const k = await call({ buyer: true });
    await k.buyerSays("שלום, אני מעדיף לדבר עברית.");
    expect(k.conn().notes).toEqual([expect.stringContaining("the buyer now speaks Hebrew. Speak Hebrew from now on")]);
    const r = await k.tool("switch_language", { language: "he" });
    expect(r).toMatchObject({ ok: false, error: "Unknown tool switch_language" });
    expect(k.logs.some((l) => /language (switched|heard|drift)/.test(l))).toBe(false);
    await k.end();
  });
});

describe("Q: how we present a quote (the seller's setting, test calls)", () => {
  it("a version whose playbook sets totals first and a note: say_this and say_in_order totals first, the note as data only; a buyer call as before", async () => {
    const vs = await db.select().from(agentVersions).where(eq(agentVersions.accountId, acc));
    const note = "Mention that installation is done by our own team.";
    for (const v of vs) await db.update(agentVersions).set({ playbook: { ...v.playbook, quotePresentation: { order: "totals_then_items", note } } as never }).where(eq(agentVersions.id, v.id));
    try {
      // W1: an audio-out test call gets no say_this; the order is say_in_order's.
      const audio = await call({ speaker: false });
      await audio.buyerSays("Paper. We have two sites and twelve fridges. How much?");
      await audio.tool("update_deal_state", facts);
      const aq = await audio.tool("create_quote", quoteArgs);
      expect(aq.say_this).toBeUndefined();
      // Results as data: the totals first in say_in_order, the order as a label, the note as data not read aloud.
      expect(aq.message).toBeUndefined();
      expect(aq).toMatchObject({ order: "totals, then items", seller_note: { text: note, read_aloud: false } });
      expect(String((aq.say_in_order as string[])[0])).toMatch(/^the total today: /);
      expect(String((aq.say_in_order as string[])[1])).toMatch(/^the monthly total: /);
      expect(String((aq.say_in_order as string[])[2])).toMatch(/^twelve wireless fridge sensors at /);
      await audio.end();
      for (const buyer of [false, true]) {
        // A test call on text output (W3: no say_this for the model; the engine's fixed sentence, totals first, is its
        // fallback); a buyer call on audio output, as before.
        const k = await call({ buyer, speaker: !buyer });
        await k.buyerSays("Paper. We have two sites and twelve fridges. How much?");
        await k.tool("update_deal_state", facts);
        const q = await k.tool("create_quote", quoteArgs);
        expect(q, JSON.stringify(q)).toMatchObject({ ok: true, status: "ready" });
        if (buyer) {
          expect(String(q.say_this)).not.toMatch(/^That's /);
          expect(String(q.message)).not.toContain(note);
        } else {
          expect(q.say_this).toBeUndefined();
          expect(q).toMatchObject({ order: "totals, then items", seller_note: { text: note, read_aloud: false } });
          expect(String((q.say_in_order as string[])[0])).toMatch(/^the total today: /);
          await k.respond("That comes to about ₪9,936 today. Shall I send the order form?");
          await k.run(4_000);
          const rows = await db.select({ body: messages.body }).from(messages).where(eq(messages.conversationId, k.conversationId));
          const spoken = rows.find((r) => r.body.endsWith("Shall I send the order form?"))?.body ?? "";
          expect(spoken).toMatch(/^That's nine thousand nine hundred and thirty-six shekels today and two hundred and twelve shekels a month, including VAT\. Item by item: twelve wireless fridge sensors at /);
          expect(spoken).not.toContain(note);
          expect(spoken).toBe(`${await fixedSentence(q, "totals_then_items")} Shall I send the order form?`);
        }
        await k.end();
      }
    } finally {
      for (const v of vs) await db.update(agentVersions).set({ playbook: v.playbook }).where(eq(agentVersions.id, v.id));
    }
  });
});
