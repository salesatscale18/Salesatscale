/**
 * The one numbered output queue (lib/voice/output-queue.ts; test calls, ONE_VOICE_QUEUE_FOR_BUYER_CALLS off) on the
 * guarded engine, the Polar demo seed, PGlite and a fake realtime model whose events the test emits by hand (the
 * scripted speaker on the text + ElevenLabs path). No paid call. For every model family:
 * - a note never starts before the browser's `played`;
 * - a must-happen note (the time-limit warning) waits for the buyer's turn and the agent's reply to it;
 * - the safety timeout drops a note, never sends it late;
 * - the outputs are numbered in the order they start;
 * - an add-on note (the quote's item prices, with the reminder turned back on) is dropped when the buyer speaks first
 *   (audio-out models: the text path checks the quote before speech and has no add-on note);
 * - after a quote (owner, 1 Dec 2026), no note right after its reply: the buyer's answer to the closing question is
 *   answered as usual; a correction goes only after that exchange, and is dropped when the reply said the totals;
 *   the item-price reminder is never sent;
 * and a buyer call runs exactly as before (no queue, the warning at once).
 * The language lock (LANGUAGE_LOCK_FOR_BUYER_CALLS off; test calls), for every family: a Spanish reply on an English
 * call is seen by its words and gets ONE note (at most one per 3 replies; Gemini: a response request, through the
 * queue); on the text + ElevenLabs path it is not spoken and asked for again once, with a fallback; a buyer line in
 * another script never changes the call's language; a buyer call is as before.
 * Natural voice (NATURAL_VOICE_FOR_BUYER_CALLS off): the style line on test calls of the models that speak themselves.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agentVersions, rateLimits, users, voiceSessions, type User } from "@/db/schema";
import { VoiceEngine, type VoiceLimits } from "@/lib/voice/engine";
import { flushAsync, ManualClock, type RealtimeConnection, type RealtimeEvent, type RealtimeModel, type RealtimeSessionConfig } from "@/lib/voice/realtime";
import { createVoiceSession, startVoiceTestConversation } from "@/lib/voice/service";
import { NOTE_POLICY, OutputQueue } from "@/lib/voice/output-queue";
import { GUARDED_PROFILE } from "@/lib/voice-guarded/profile";
import { NATURAL_VOICE_LINE } from "@/lib/voice-guarded/instructions";
import { LEAN_NATURAL_VOICE } from "@/lib/voice-guarded/lean";
import { ScriptedSpeaker } from "@/lib/voice-pipeline/speaker";
import { ONE_VOICE_QUEUE_FOR_BUYER_CALLS, oneVoiceQueueFor } from "@/lib/voice/settings";
import { parseClientMessage, parseServerMessage } from "@/lib/voice/protocol";
import { quoteTotals } from "../helpers/quote-say";
import { createTestDb, type TestDb } from "../helpers/db";

// These tests pin today's test-call results (the result contract pilot off, RESULT_CONTRACT_PILOT in lib/voice/settings.ts);
// the pilot is pinned in tests/unit/voice-result-contract.test.ts and tests/integration/voice-result-contract.test.ts.
// Buyer-call assertions in this file pin the ROLLBACK (the 4 Dec 2026 buyer switches off, tests/helpers/buyer-switches.ts):
// flipping VOICE_LEAN_PROMPT_FOR_BUYER_CALLS and CALL_WIRING_V2_FOR_BUYER_CALLS back restores them. Buyer calls with the
// switches on run exactly as test calls: voice-lean-buyers.test.ts.
vi.mock("@/lib/voice/settings", async (importOriginal) => ({ ...(await import("../helpers/buyer-switches")).buyerSwitchesOff(await importOriginal<typeof import("@/lib/voice/settings")>()), RESULT_CONTRACT_PILOT: false }));

const SCRIPTED = { VOICE_REALTIME: "scripted" };
const LIMITS: VoiceLimits = { standbyAfterQuietMs: 600_000, env: {}, deadlineSec: 120 };

type Conn = { cfg: RealtimeSessionConfig; emit: (e: RealtimeEvent) => void; results: { id: string; name: string; result: Record<string, unknown> }[]; responses: (string | undefined)[]; notes: string[] };
class FakeModel implements RealtimeModel {
  readonly conns: Conn[] = [];
  constructor(readonly modelId: string, readonly mode: "scripted" | "live" = "scripted") {}
  async connect(cfg: RealtimeSessionConfig, onEvent: (e: RealtimeEvent) => void): Promise<RealtimeConnection> {
    const c: Conn = { cfg, emit: onEvent, results: [], responses: [], notes: [] };
    this.conns.push(c);
    return {
      sendAudio: () => undefined, sendText: () => undefined, close: () => undefined, requestResponse: (t) => void c.responses.push(t), sendNote: (n) => void c.notes.push(n),
      cancelResponse: () => undefined, sendToolResult: (id, name, result) => void c.results.push({ id, name, result: structuredClone(result) as Record<string, unknown> }),
    };
  }
}

/** The five families: Gemini Live, GPT-Realtime 2.1 and mini (own voice), GPT + our ElevenLabs speaker, ElevenLabs Realtime. */
export const FAMILIES = [
  { name: "Gemini 3.8 Live", modelId: "google/gemini-3.8-live", speaker: false },
  { name: "GPT-Realtime 2.1", modelId: "openai/gpt-realtime-2.1", speaker: false },
  { name: "GPT-Realtime mini", modelId: "openai/gpt-realtime-mini", speaker: false },
  { name: "GPT + ElevenLabs speaker", modelId: "openai/gpt-realtime-2.1", speaker: true },
  { name: "ElevenLabs Realtime", modelId: "elevenlabs/eleven-realtime-v1-mini", speaker: false },
] as const;
type Family = (typeof FAMILIES)[number];

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: User;
let acc: string;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [admin] = await db.insert(users).values({ clerkId: "c_ov", email: "ov@platform.test", role: "super_admin" }).returning();
  const { createDemoAccount } = await import("@/lib/demo/seed");
  const a = await createDemoAccount(db, admin, { name: "Polar Demo", ownerEmail: "owner-ov@platform.test", now: new Date(Date.UTC(2026, 10, 26, 8, 0, 0)) });
  if (!a.ok) throw new Error("refused");
  acc = a.summary.accountId;
}, 180_000);
afterAll(async () => t.close());
beforeEach(async () => void (await db.delete(rateLimits)));

const facts = { updates: [{ key: "sites", value: "2", provenance: "buyer" }, { key: "fridges", value: "12", provenance: "buyer" }, { key: "current_monitoring", value: "Paper logs", provenance: "buyer" }], next_step: null, objection: null, recommendation_confirmed: null, price_asked: true, asked: null };
const quoteArgs = { lines: [{ sku: "SNS-200", qty: 12 }, { sku: "GW-10", qty: 2 }], discount_percent: 0, offer: null, sites: 2, remove_auto_added: null, exception: null, headline: "Monitoring for your two sites", assumed: null };

/** A call on the Polar demo (a test call unless `buyer`) on one family, driven by hand. */
async function call(f: Family, o: { buyer?: boolean; limits?: VoiceLimits } = {}) {
  const vs = await db.select().from(agentVersions).where(eq(agentVersions.accountId, acc));
  for (const v of vs) await db.update(agentVersions).set({ voiceSettings: { ...(v.voiceSettings ?? {}), model: f.modelId, ...(f.speaker ? { speech: "elevenlabs" } : {}) } as never }).where(eq(agentVersions.id, v.id));
  const c = (await startVoiceTestConversation(db, acc, admin.id, { scenario: null }))!;
  const s = await createVoiceSession(db, { accountId: acc, conversationId: c.conversationId, userId: admin.id, isTest: true }, { env: SCRIPTED, engine: "guarded" });
  if (!s.ok) throw new Error(s.reason);
  if (o.buyer) await db.update(voiceSessions).set({ isTest: false }).where(eq(voiceSessions.id, s.sessionId));
  const clock = new ManualClock(Date.UTC(2026, 10, 26, 10, 0, 0));
  const model = new FakeModel(f.modelId);
  const logs: string[] = [];
  const log = { info: (l: string) => logs.push(l), warn: (l: string) => logs.push(l), error: (l: string) => logs.push(l) };
  const speaker = f.speaker ? new ScriptedSpeaker("elevenlabs/eleven-v4-turbo") : null;
  const sent: unknown[] = [];
  const engine = new VoiceEngine({
    db, model, sessionId: s.sessionId, clock, send: (m) => void sent.push(m), log, limits: o.limits ?? LIMITS,
    recording: { store: null, reason: "test" }, profile: GUARDED_PROFILE, ...(speaker ? { speaker } : {}),
  });
  const settle = async () => { for (let i = 0; i < 4; i++) { await flushAsync(); await engine.idle(); } };
  const run = (ms: number) => clock.advance(ms, settle);
  await engine.start();
  await settle();
  const conn = () => model.conns.at(-1)!;
  let n = 0;
  /** One agent reply: its audio and transcript (audio-out models), or its text, spoken by our speaker (played out). */
  const reply = async (text: string) => {
    if (f.speaker) {
      conn().emit({ type: "response-started" });
      conn().emit({ type: "response-text", text, toolCalls: 0 });
      conn().emit({ type: "turn-done" });
      await run(4_000);
      return;
    }
    conn().emit({ type: "audio", pcm: new Uint8Array(4_800) });
    conn().emit({ type: "agent-transcript", text, final: true });
    conn().emit({ type: "turn-done" });
    await run(300);
  };
  return {
    engine, clock, model, conn, logs, sent, run, reply, settle, speaker,
    /** The browser: its playback ran empty. */
    played: async () => { engine.onClientMessage({ t: "played", tailMs: 40 }); await settle(); },
    buyerSays: async (text: string) => {
      conn().emit({ type: "speech-started" });
      conn().emit({ type: "trace", what: "buyer speech stopped" });
      conn().emit({ type: "buyer-transcript", text, final: true });
      await run(50);
    },
    tool: async (name: string, args: unknown) => {
      const callId = `c${++n}`;
      conn().emit({ type: "tool-call", callId, name, args });
      conn().emit({ type: "response-started" });
      conn().emit({ type: "response-text", text: "", toolCalls: 1 });
      conn().emit({ type: "turn-done" });
      await run(300);
      return conn().results.filter((r) => r.id === callId).at(-1)!.result;
    },
    warnings: () => conn().responses.filter((r) => /time limit/.test(String(r))),
    outs: () => logs.map((l) => / out (#\d+|q\d+) .*/.exec(l)?.[0].trim().replace(/ t=\d+$/, "")).filter((l): l is string => !!l),
    end: async () => { engine.onClientMessage({ t: "end" }); await settle(); },
  };
}

describe("the switch and the protocol", () => {
  it("test calls only; the browser's played and the call message's flag parse", () => {
    expect(ONE_VOICE_QUEUE_FOR_BUYER_CALLS).toBe(false);
    expect(oneVoiceQueueFor(true)).toBe(true);
    expect(oneVoiceQueueFor(false)).toBe(false);
    expect(oneVoiceQueueFor(false, true)).toBe(true);
    expect(parseClientMessage({ t: "played", tailMs: 120.4 })).toEqual({ t: "played", tailMs: 120 });
    expect(parseClientMessage({ t: "played" })).toBeNull();
    expect(parseServerMessage({ t: "call", maxSec: 60, mode: "live", played: true })).toEqual({ t: "call", maxSec: 60, mode: "live", played: true });
    expect(parseServerMessage({ t: "call", maxSec: 60, mode: "live" })).toEqual({ t: "call", maxSec: 60, mode: "live" });
  });

  it("the note table: every kind classified", () => {
    expect(NOTE_POLICY).toEqual({
      opener: "now", "pick-up line": "now", "opener (retry)": "now", "card number": "now", "opt-out reply": "now", "language retry": "now",
      "time limit": "must", "recording notice": "must", "quote correction": "must", "quote items": "addon", "language drift": "addon", "language note": "silent",
    });
  });

  it("the queue alone: numbers in start order; a must note waits for the buyer's turn and the reply; an add-on is dropped", () => {
    const clock = new ManualClock();
    const lines: string[] = [];
    const gate = { midResponse: false, playing: false, buyerSpeaking: false, offline: false };
    const q = new OutputQueue({ clock, log: (l) => lines.push(l), gate: () => gate });
    const sent: string[] = [];
    q.modelStart();
    gate.playing = true;
    q.end("done");
    q.note("time limit", () => sent.push("time limit"));
    q.note("quote items", () => sent.push("items"));
    q.buyer();
    gate.playing = false;
    q.kick();
    expect(sent).toEqual([]);
    q.modelStart();
    q.end("done");
    expect(sent).toEqual(["time limit"]);
    expect(lines).toEqual([
      "out #1 kind=model start", expect.stringMatching(/^out #1 end \(done\)/),
      "out q1 kind=note:time limit queued (waits: played)", "out q2 kind=note:quote items queued (waits: played)",
      "out q2 kind=note:quote items dropped (buyer spoke)",
      "out #2 kind=model start", expect.stringMatching(/^out #2 end \(done\)/),
      "out #3 kind=note:time limit start (q1, waited 0ms, after the buyer's turn)",
    ]);
  });
});

describe.each(FAMILIES)("the one output queue on $name (test call)", (f) => {
  it("a note never starts before the browser's played; the outputs are numbered in order", async () => {
    const k = await call(f);
    await k.reply("Hi, this is Maya from Polar Demo. How do you check your fridges today?");
    await k.run(61_000);
    expect(k.warnings()).toEqual([]);
    expect(k.outs()).toContain("out q1 kind=note:time limit queued (waits: played)");
    await k.played();
    expect(k.warnings()).toHaveLength(1);
    await k.reply("We are close to the time limit; we can go on in the chat.");
    const starts = k.outs().filter((l) => / start/.test(l) && l.startsWith("out #")).map((l) => Number(/#(\d+)/.exec(l)![1]));
    expect(starts).toEqual([1, 2]);
    expect(k.outs().filter((l) => l.startsWith("out #2 "))[0]).toMatch(/^out #2 kind=note:time limit start \(q1, waited \d+ms\)/);
    expect(k.outs().some((l) => /^out #2 end \(done\)/.test(l))).toBe(true);
    await k.end();
  });

  it("a must-happen note waits for the buyer's turn and the agent's reply to it", async () => {
    const k = await call(f);
    await k.reply("Hi, this is Maya from Polar Demo. How do you check your fridges today?");
    await k.run(61_000);
    await k.buyerSays("Paper logs, mostly.");
    await k.played();
    expect(k.warnings()).toEqual([]);
    expect(k.outs().some((l) => /dropped/.test(l))).toBe(false);
    await k.reply("Got it. How many fridges do you have?");
    // The reply's audio still plays in the browser: nothing yet.
    expect(k.warnings()).toEqual([]);
    await k.played();
    expect(k.warnings()).toHaveLength(1);
    expect(k.outs()).toEqual(expect.arrayContaining([expect.stringMatching(/^out #3 kind=note:time limit start \(q1, waited \d+ms, after the buyer's turn\)$/)]));
    const starts = k.outs().filter((l) => l.startsWith("out #") && / start/.test(l)).map((l) => Number(/#(\d+)/.exec(l)![1]));
    expect(starts).toEqual([1, 2, 3]);
    await k.end();
  });

  it("the safety timeout drops a note (never sent late)", async () => {
    const k = await call(f);
    await k.reply("Hi, this is Maya from Polar Demo. How do you check your fridges today?");
    await k.run(61_000);
    await k.run(9_000);
    expect(k.outs()).toContain("out q1 kind=note:time limit dropped (timeout)");
    await k.played();
    expect(k.warnings()).toEqual([]);
    await k.end();
  });

  it.skipIf(f.speaker)("an add-on note (the quote's item prices, reminder turned back on) is dropped when the buyer speaks first", async () => {
    const k = await call(f, { limits: { ...LIMITS, quoteItemsReminder: true } });
    await k.reply("Hi, this is Maya from Polar Demo. How do you check your fridges today?");
    await k.played();
    await k.buyerSays("Paper. We have two sites and twelve fridges. How much?");
    await k.tool("update_deal_state", facts);
    const q = await k.tool("create_quote", quoteArgs);
    const say = quoteTotals(q);
    await k.reply(`All in, ${say.today} today and ${say.monthly} a month, including VAT. The exact figures are in the chat. Shall I send the order form?`);
    await k.run(2_000);
    expect(k.outs()).toContain("out q1 kind=note:quote items queued (waits: played)");
    await k.buyerSays("Yes please.");
    expect(k.outs()).toContain("out q1 kind=note:quote items dropped (buyer spoke)");
    await k.played();
    expect(k.conn().responses.filter((r) => /^You did not say what each item costs/.test(String(r)))).toEqual([]);
    await k.end();
  });
});

describe.each(FAMILIES.filter((f) => !f.speaker))("after a quote on $name (test call): no note over the buyer's answer", (f) => {
  /** A test call up to the quote's reply (`said`: what it says, from the quote's amount phrases). */
  async function quoted(said: (say: ReturnType<typeof quoteTotals>) => string) {
    const k = await call(f);
    await k.reply("Hi, this is Maya from Polar Demo. How do you check your fridges today?");
    await k.played();
    await k.buyerSays("Paper. We have two sites and twelve fridges. How much?");
    await k.tool("update_deal_state", facts);
    const q = await k.tool("create_quote", quoteArgs);
    const say = quoteTotals(q);
    await k.reply(said(say));
    // Gemini: the check waits for the late transcript.
    await k.run(2_000);
    // A lean test call's quote (4 Dec 2026): its totals before VAT, as the correction says them.
    return { k, say, totals: `${say.today} one time and ${say.monthly} a month` };
  }
  const notes = (k: Awaited<ReturnType<typeof call>>) => k.conn().responses.filter((r) => /^You (did not|said|left)/.test(String(r)));
  const quoteLog = (k: Awaited<ReturnType<typeof call>>, line: string) => k.logs.some((l) => l.endsWith(line));

  it("a wrong amount: nothing right after the quote; the buyer's answer is answered; the correction after that exchange", async () => {
    const { k, totals } = await quoted((s) => `All in, ${s.today} today and two hundred shekels a month. Shall I send the order form?`);
    expect(quoteLog(k, "quote correction: held until after the buyer's turn")).toBe(true);
    // The quote's reply plays out: no note queued or sent (the buyer answers now).
    await k.played();
    expect(notes(k)).toEqual([]);
    expect(k.outs().some((l) => /note:quote/.test(l))).toBe(false);
    await k.buyerSays("Yes, send it.");
    expect(notes(k)).toEqual([]);
    // The agent answers the buyer's line as usual (the model's own output, no note before it).
    await k.reply("Great, I'll send it now. Anything else for today?");
    await k.run(2_000);
    expect(quoteLog(k, "quote correction: sent after the buyer's turn and the reply")).toBe(true);
    // The correction waits for the reply's playback, then goes once.
    expect(notes(k)).toEqual([]);
    await k.played();
    expect(notes(k)).toEqual([`You said an amount that is not on the quote. Correct it now in one short sentence: the quote is ${totals}. The exact figures are in the chat.`]);
    await k.end();
  });

  it("dropped when the reply to the buyer's turn said the quote's totals", async () => {
    const { k, say } = await quoted((s) => `Twelve wireless fridge sensors at ${s.units[0]} each and two kitchen hubs at ${s.units[1]} each. Shall I send the order form?`);
    expect(quoteLog(k, "quote correction: held until after the buyer's turn")).toBe(true);
    await k.played();
    await k.buyerSays("And what is the total?");
    await k.reply(`All in, ${say.today} today and ${say.monthly} a month, including VAT. Shall I send the order form?`);
    await k.run(2_000);
    await k.played();
    expect(quoteLog(k, "quote correction: dropped (said meanwhile)")).toBe(true);
    expect(notes(k)).toEqual([]);
    await k.end();
  });

  it("the item-price reminder is never sent (the check still logged)", async () => {
    const { k } = await quoted((s) => `All in, ${s.today} today and ${s.monthly} a month, including VAT. The exact figures are in the chat. Shall I send the order form?`);
    expect(quoteLog(k, "quote framing: items missing (not reminded)")).toBe(true);
    await k.played();
    await k.buyerSays("Yes please.");
    await k.reply("Great, I'll send it now.");
    await k.run(2_000);
    await k.played();
    expect(notes(k)).toEqual([]);
    expect(k.outs().some((l) => /note:quote/.test(l))).toBe(false);
    await k.end();
  });
});

describe.each(FAMILIES)("a buyer call on $name: as before", (f) => {
  it("no queue: the warning goes at once, nothing waits for played", async () => {
    const k = await call(f, { buyer: true });
    await k.reply("Hi, this is Maya from Polar Demo. How do you check your fridges today?");
    await k.run(61_000);
    expect(k.warnings()).toHaveLength(1);
    expect(k.outs()).toEqual([]);
    expect(k.logs.some((l) => l.includes("output queue: on"))).toBe(false);
    await k.end();
  });
});

const SPANISH = "Muy bien, ¿y tú? Tenemos sensores para sus neveras y también para la cocina.";
const OPENER = "Hi, this is Maya from Polar Demo. How do you check your fridges today?";

describe.each(FAMILIES)("the language lock on $name (test call)", (f) => {
  it.skipIf(f.speaker)("a Spanish reply on an English call: seen by its words, ONE note to continue in English (at most one per 3 replies)", async () => {
    const k = await call(f);
    await k.reply(OPENER);
    await k.played();
    expect(k.logs.some((l) => /language lock: on \(call en; changes only by switch_language; \d+ product-name words ignored\)$/.test(l))).toBe(true);
    await k.buyerSays("Paper logs, mostly.");
    await k.reply(SPANISH);
    expect(k.logs.some((l) => l.endsWith("language drift: reply in es, call is en"))).toBe(true);
    const asked = () => [...k.conn().notes, ...k.conn().responses.map(String)].filter((x) => /your last reply was in Spanish, but this call is in English/.test(x));
    if (f.modelId.startsWith("google/")) {
      // Gemini answers any note as a turn: a response request, an add-on through the queue (after the browser's played).
      expect(asked()).toEqual([]);
      await k.played();
      expect(k.conn().responses.filter((r) => /Say it again briefly in English/.test(String(r)))).toHaveLength(1);
      await k.reply("Sorry: very good, and you? We have sensors for your fridges and your kitchen.");
    } else {
      // A silent note once the model's response ended (no output of its own).
      expect(k.conn().notes.filter((n) => /Continue in English from your next sentence/.test(n))).toHaveLength(1);
      expect(k.outs().some((l) => /kind=note:language note sent \(silent, no output\)/.test(l))).toBe(true);
    }
    expect(asked()).toHaveLength(1);
    // A second Spanish reply right after: logged, no second note (one per 3 replies).
    await k.played();
    await k.buyerSays("Twelve fridges.");
    await k.reply(SPANISH);
    await k.played();
    expect(k.logs.filter((l) => l.endsWith("language drift: reply in es, call is en"))).toHaveLength(2);
    expect(k.logs.some((l) => l.endsWith("language note skipped (one per 3 replies)"))).toBe(true);
    expect(asked()).toHaveLength(1);
    // English replies and product names: nothing.
    await k.reply("We recommend the wireless fridge sensor with a kitchen hub for each of your sites.");
    expect(k.logs.filter((l) => / language drift: /.test(l))).toHaveLength(2);
    await k.end();
  });

  it.runIf(f.speaker)("text + ElevenLabs: a Spanish reply is not spoken; the same answer is asked for once in English, with a fallback", async () => {
    const k = await call(f);
    await k.reply(OPENER);
    await k.played();
    await k.buyerSays("Paper logs, mostly.");
    await k.reply(SPANISH);
    expect(k.speaker!.said.map((x) => x.text)).not.toContain(SPANISH);
    expect(k.logs.some((l) => l.endsWith("language drift: reply in es not spoken; the same answer asked for in en"))).toBe(true);
    const retries = () => k.conn().responses.filter((r) => /your last reply was not in English and was not spoken/.test(String(r)));
    expect(retries()).toHaveLength(1);
    await k.reply("Very good, and you? We have sensors for your fridges and for the kitchen too.");
    expect(k.logs.some((l) => l.endsWith("language retry: in en, spoken"))).toBe(true);
    expect(k.speaker!.said.map((x) => x.text)).toContain("Very good, and you? We have sensors for your fridges and for the kitchen too.");
    // Fallback: the retry drifts too: it is spoken as it is (the buyer always hears an answer), with one note.
    await k.played();
    await k.buyerSays("Twelve fridges.");
    await k.reply(SPANISH);
    expect(retries()).toHaveLength(2);
    await k.reply(SPANISH);
    expect(k.logs.some((l) => l.endsWith("language retry also in es: spoken as it is"))).toBe(true);
    expect(k.speaker!.said.filter((x) => x.text === SPANISH)).toHaveLength(1);
    expect(k.conn().notes.filter((n) => /your last reply was in Spanish, but this call is in English/.test(n))).toHaveLength(1);
    await k.end();
  });

  it("a buyer line in another script (or a mis-heard word) never changes the call's language", async () => {
    const k = await call(f);
    await k.reply(OPENER);
    await k.played();
    await k.buyerSays("שלום, מה שלומך?");
    await k.buyerSays("muy bien, ¿y tú?");
    expect(k.logs.some((l) => l.endsWith("language heard: he; the call stays en (switch_language only)"))).toBe(true);
    expect(k.logs.some((l) => / language switched: /.test(l))).toBe(false);
    expect(k.conn().notes.filter((n) => /the buyer now speaks/.test(n))).toEqual([]);
    expect(k.conn().cfg.tools.some((t) => t.name === "switch_language")).toBe(true);
    await k.end();
  });
});

describe.each(FAMILIES)("a buyer call on $name: the language as before", (f) => {
  it("no lock: no word check; a Hebrew buyer line still switches the call (Classic's rule)", async () => {
    const k = await call(f, { buyer: true });
    await k.reply(OPENER);
    await k.buyerSays("Paper logs, mostly.");
    await k.reply(SPANISH);
    expect(k.logs.some((l) => / language drift/.test(l) || / language lock/.test(l))).toBe(false);
    await k.buyerSays("שלום, מה שלומך?");
    expect(k.logs.some((l) => / language heard: /.test(l))).toBe(false);
    if (!f.modelId.startsWith("google/")) expect(k.conn().notes.filter((n) => /the buyer now speaks Hebrew/.test(n))).toHaveLength(1);
    expect(k.conn().cfg.tools.some((t) => t.name === "switch_language")).toBe(false);
    await k.end();
  });
});

describe.each(FAMILIES)("natural voice on $name", (f) => {
  it(f.speaker ? "text output: no style line (our speaker speaks; its steadiness: voice-lab-speech.test.tsx)" : "a test call gets the style line; a buyer call does not", async () => {
    const test = await call(f);
    // A test call is lean: the style in one sentence of its spoken line (lib/voice-guarded/lean.ts LEAN_NATURAL_VOICE).
    expect(test.conn().cfg.instructions.includes(LEAN_NATURAL_VOICE.trim())).toBe(!f.speaker);
    expect(test.conn().cfg.instructions).not.toContain(NATURAL_VOICE_LINE);
    await test.end();
    const buyer = await call(f, { buyer: true });
    expect(buyer.conn().cfg.instructions).not.toContain(NATURAL_VOICE_LINE);
    await buyer.end();
  });
});
