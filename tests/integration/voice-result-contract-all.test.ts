/**
 * The result contract on every tool of a call (lib/voice-guarded/result-contract.ts) through the engine, on the Polar
 * demo seed with the guarded engine, PGlite and a fake realtime model whose tool calls the test emits by hand. No paid
 * call. A test call (results as data, the pilot on): every tool's result is { facts, say?, next, closed? } with no
 * sentence field outside say, and the opt-out reply reaches the model word for word. Buyer calls, and a test call
 * without results as data (no profile), are byte for byte what they are with the pilot off.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agentVersions, conversations, rateLimits, users, voiceSessions, type User } from "@/db/schema";
import { SPEAK_FIELDS, VoiceEngine, type VoiceLimits, type VoiceProfile } from "@/lib/voice/engine";
import { flushAsync, ManualClock, type RealtimeConnection, type RealtimeEvent, type RealtimeModel, type RealtimeSessionConfig } from "@/lib/voice/realtime";
import { createVoiceSession, startVoiceTestConversation } from "@/lib/voice/service";
import { GUARDED_PROFILE } from "@/lib/voice-guarded/profile";
import { HANDOFF_NEXT, NO_ANSWER_NEXT, ORDER_FORM_NEXT } from "@/lib/voice-guarded/result-contract";
import { FORM_NOT_AGREED_DATA } from "@/lib/voice-guarded/results-data";
import { OPT_OUT_REPLY } from "@/lib/agent/safety";
import { createTestDb, type TestDb } from "../helpers/db";

const pilot = vi.hoisted(() => ({ on: null as boolean | null }));
// Buyer-call assertions in this file pin the ROLLBACK (the 4 Dec 2026 buyer switches off, tests/helpers/buyer-switches.ts):
// flipping VOICE_LEAN_PROMPT_FOR_BUYER_CALLS and CALL_WIRING_V2_FOR_BUYER_CALLS back restores them. Buyer calls with the
// switches on run exactly as test calls: voice-lean-buyers.test.ts.
vi.mock("@/lib/voice/settings", async (importOriginal) => {
  const real = (await import("../helpers/buyer-switches")).buyerSwitchesOff(await importOriginal<typeof import("@/lib/voice/settings")>());
  return { ...real, get RESULT_CONTRACT_PILOT() { return pilot.on ?? real.RESULT_CONTRACT_PILOT; } };
});
afterEach(() => { pilot.on = null; });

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
  [admin] = await db.insert(users).values({ clerkId: "c_rca", email: "rca@platform.test", role: "super_admin" }).returning();
  const { createDemoAccount } = await import("@/lib/demo/seed");
  const a = await createDemoAccount(db, admin, { name: "Polar Demo", ownerEmail: "owner-rca@platform.test", now: new Date(Date.UTC(2026, 10, 26, 8, 0, 0)) });
  if (!a.ok) throw new Error("refused");
  acc = a.summary.accountId;
  const vs = await db.select().from(agentVersions).where(eq(agentVersions.accountId, acc));
  for (const v of vs) await db.update(agentVersions).set({ voiceSettings: { ...(v.voiceSettings ?? {}), model: GEMINI } as never }).where(eq(agentVersions.id, v.id));
}, 180_000);
afterAll(async () => t.close());

/** A call on the Polar demo: a test call unless `buyer`; the guarded profile unless `profile` is null. */
async function call(o: { buyer?: boolean; profile?: VoiceProfile | null } = {}) {
  await db.delete(rateLimits);
  const c = (await startVoiceTestConversation(db, acc, admin.id, { scenario: null, language: "en" }))!;
  const [conv] = await db.select().from(conversations).where(eq(conversations.id, c.conversationId));
  const s = await createVoiceSession(db, { accountId: acc, conversationId: c.conversationId, userId: admin.id, isTest: true }, { env: SCRIPTED, engine: "guarded" });
  if (!s.ok) throw new Error(s.reason);
  if (o.buyer) await db.update(voiceSessions).set({ isTest: false }).where(eq(voiceSessions.id, s.sessionId));
  const clock = new ManualClock(Date.UTC(2026, 10, 26, 10, 0, 0));
  const model = new FakeModel(GEMINI);
  const logs: string[] = [];
  const log = { info: (l: string) => logs.push(l), warn: (l: string) => logs.push(l), error: (l: string) => logs.push(l) };
  const profile = o.profile === undefined ? GUARDED_PROFILE : o.profile ?? undefined;
  const engine = new VoiceEngine({ db, model, sessionId: s.sessionId, clock, send: () => undefined, log, limits: QUIET, recording: { store: null, reason: "test" }, profile });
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
      return conn().results.filter((r) => r.id === callId).at(-1)?.result;
    },
  };
}

/** Every tool of a call but the two that end it, with arguments the demo answers (refusals included). */
const SEQUENCE: [string, unknown][] = [
  ["search_catalog", { query: "" }],
  ["check_fit", { lines: [{ sku: "SNS-200", qty: 2 }], sites: 1 }],
  ["lookup_knowledge", { query: "zzqx unknown widget compatibility" }],
  ["ask_team", { question: "Does it work with the alarm panel the buyer has?", buyer_words: "Does it work with our alarm panel?", must_have: null }],
  ["check_offer", { quote: "Q-1", reason: "next", lines: null, sites: null }],
  ["send_order_form", { quote: "Q-1" }],
  ["order_form_status", {}],
  ["check_payment", {}],
  ["switch_language", { language: "xx" }],
  ["switch_language", { language: "en" }],
  ["hand_off_to_human", { reason: "The buyer asked for a person", summary: "Wants a person", suggested_reply: "" }],
  ["record_opt_out", { reason: "The buyer asked not to be contacted" }],
];

/** Runs the sequence on a call (and end_call on a second one): every result as the model got it. */
async function runAll(o: { buyer?: boolean; profile?: VoiceProfile | null } = {}) {
  const out: { name: string; result: Record<string, unknown> | undefined }[] = [];
  const c = await call(o);
  await c.buyerSays("Hi. Do you work with alarm panels?");
  for (const [name, args] of SEQUENCE) out.push({ name, result: await c.tool(name, args) });
  const e = await call(o);
  await e.buyerSays("Thanks, goodbye.");
  await e.agentSays("Goodbye, have a good day.");
  out.push({ name: "end_call", result: await e.tool("end_call", {}) });
  return out;
}

/** Every key of a value, at any depth. */
function deepKeys(v: unknown, acc: string[] = []): string[] {
  if (Array.isArray(v)) v.forEach((x) => deepKeys(x, acc));
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { acc.push(k); deepKeys(x, acc); }
  return acc;
}
const SENTENCE_KEYS = new Set<string>([...SPEAK_FIELDS, "reply", "kept_message", "cannot_remove_message", "say_nothing_else"]);

describe("a test call (results as data, the pilot on): every tool's result is a contract", () => {
  it("facts, say?, next, closed? (scheduling the engine's), no sentence field outside say; each tool's labels", async () => {
    const all = await runAll();
    expect(all.map((r) => r.name)).toEqual([...SEQUENCE.map(([n]) => n), "end_call"]);
    for (const { name, result } of all) {
      expect(result, name).toBeDefined();
      const k = Object.keys(result!).filter((x) => x !== "scheduling");
      expect(k, name).toEqual(["facts", "say", "next", "closed"].filter((x) => k.includes(x)));
      expect(k, name).toContain("next");
      const outsideSay = [...deepKeys(result!.facts), ...Object.keys((result!.closed ?? {}) as object)];
      expect(outsideSay.filter((x) => SENTENCE_KEYS.has(x)), name).toEqual([]);
      if (name !== "record_opt_out") expect(result!.say, name).toBeUndefined();
    }
    const by = (name: string, i = 0) => all.filter((r) => r.name === name)[i].result as { facts: Record<string, unknown>; say?: Record<string, unknown>; next: string[]; closed?: Record<string, string> };
    expect(by("lookup_knowledge").facts.found).toBe(false);
    expect(by("lookup_knowledge").next).toEqual([...NO_ANSWER_NEXT]);
    expect(by("ask_team").next).toEqual(["continue the conversation"]);
    expect(by("ask_team").facts).toMatchObject({ noted: true, silent: true });
    expect(by("check_offer").next).toEqual(["create_quote first, without a discount"]);
    // The order form's agreement guard: its next word for word.
    expect(by("send_order_form").next).toEqual([FORM_NOT_AGREED_DATA.next]);
    expect(by("order_form_status").facts).toMatchObject({ open: false, step: null, submitted: false });
    expect(by("check_payment").facts).toMatchObject({ signed: false });
    expect(by("switch_language", 0).facts).toMatchObject({ ok: false, rule: "Language not offered" });
    expect(by("switch_language", 1)).toMatchObject({ facts: { ok: true, language: "en", language_name: "English" }, next: ["continue in English from your next sentence"] });
    expect(by("hand_off_to_human").next).toEqual([...HANDOFF_NEXT]);
    expect(by("hand_off_to_human").facts).toMatchObject({ handed_off: true, call: "goes on until the buyer says goodbye" });
    // The opt-out reply: word for word, as say.exact.
    expect(by("record_opt_out").say).toEqual({ exact: OPT_OUT_REPLY.en, then: "nothing else" });
    expect(by("record_opt_out").next).toEqual(["end_call"]);
    // end_call in a response with no words of its own (the goodbye was the response before): one short goodbye.
    expect(by("end_call")).toEqual({ facts: { ok: true, call: "ending", goodbye_said: false }, next: ["goodbye"] });
  });

  it("send_order_form after the buyer's yes, with a quote: the form in the chat as facts; stay on the line", async () => {
    const c = await call();
    await c.agentSays("Hi, this is Maya from Polar Demo. How do you check your fridges today?");
    await c.buyerSays("Paper. We have two sites and twelve fridges. How much?");
    await c.tool("update_deal_state", {
      updates: [{ key: "sites", value: "2", provenance: "buyer" }, { key: "fridges", value: "12", provenance: "buyer" }, { key: "current_monitoring", value: "Paper logs", provenance: "buyer" }],
      next_step: null, objection: null, recommendation_confirmed: null, price_asked: true, asked: null,
    });
    const q = await c.tool("create_quote", {
      lines: [{ sku: "SNS-200", qty: 12 }, { sku: "GW-10", qty: 2 }], discount_percent: 0, offer: null, sites: 2, remove_auto_added: null, exception: null, headline: "Monitoring", assumed: null,
    });
    const number = String((q!.facts as Record<string, unknown>).quote ?? "").split(" ")[0];
    await c.agentSays("Shall I send you the order form?");
    await c.buyerSays("Yes, please send the order form.");
    const f = (await c.tool("send_order_form", { quote: number }))!;
    expect(Object.keys(f).filter((x) => x !== "scheduling")).toEqual(["facts", "next"]);
    expect(f.facts).toMatchObject({ form_in_chat: true, link: "shown in the chat", read_link_aloud: false });
    expect(typeof (f.facts as Record<string, unknown>).valid_until).toBe("string");
    expect(f.next).toEqual([...ORDER_FORM_NEXT]);
    expect(c.logs.some((l) => l.includes("contract: send_order_form next=2 closed=-"))).toBe(true);
  });
});

describe("byte for byte as before: buyer calls and calls without results as data", () => {
  it("a buyer call: every tool's result is the same with the pilot on and off (no contract)", async () => {
    pilot.on = false;
    const off = await runAll({ buyer: true });
    pilot.on = true;
    const on = await runAll({ buyer: true });
    expect(JSON.stringify(on)).toBe(JSON.stringify(off));
    for (const { name, result } of on) {
      if (!result) continue;
      expect(Array.isArray(result.next), name).toBe(false);
      expect(result.facts === undefined || Array.isArray(result.facts), name).toBe(true);
    }
    // Today's sentences stay on a buyer call (e.g. the opt-out's message, the hand-off's).
    expect(on.find((r) => r.name === "record_opt_out")!.result!.message).toContain(OPT_OUT_REPLY.en);
    expect(typeof on.find((r) => r.name === "hand_off_to_human")!.result!.message).toBe("string");
  });

  it("a test call without results as data (no profile): the same with the pilot on and off", async () => {
    pilot.on = false;
    const off = await runAll({ profile: null });
    pilot.on = true;
    const on = await runAll({ profile: null });
    expect(JSON.stringify(on)).toBe(JSON.stringify(off));
    for (const { name, result } of on) if (result) expect(Array.isArray(result.next), name).toBe(false);
  });
});
