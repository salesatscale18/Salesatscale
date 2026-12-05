/**
 * The rollback of the 4 Dec 2026 decision (buyer calls as test calls): with VOICE_LEAN_PROMPT_FOR_BUYER_CALLS and
 * CALL_WIRING_V2_FOR_BUYER_CALLS flipped back (tests/helpers/buyer-switches.ts), a buyer call is byte for byte what it
 * was before the decision: the Classic (~46k chars) guarded instructions, its session config and tools, its opener, its
 * tool results and notes, and its reconnect. The expected values (tests/fixtures/voice-classic/buyer-before-lean.json)
 * were recorded by this file from origin/main at 251a7a2 (the code before the decision), with:
 *   VOICE_ROLLBACK_DUMP=tests/fixtures/voice-classic/buyer-before-lean.json npx vitest run tests/integration/voice-lean-buyers-rollback.test.ts
 * Polar demo seed, the guarded engine, PGlite and a fake realtime model: no paid call.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { agentVersions, users, type User } from "@/db/schema";
import { createTestDb, type TestDb } from "../helpers/db";
import { liveVersion, parityCall, parityConversation } from "../helpers/voice-parity";

vi.mock("@/lib/voice/settings", async (importOriginal) => (await import("../helpers/buyer-switches")).buyerSwitchesOff(await importOriginal<typeof import("@/lib/voice/settings")>()));

const DUMP = process.env.VOICE_ROLLBACK_DUMP;
const FIXTURE = path.join(__dirname, "../fixtures/voice-classic/buyer-before-lean.json");
const GPT = "openai/gpt-realtime-2.1";
const GEMINI = "google/gemini-3.8-live";
/** When the fixture was recorded (37499e9 / 290827d, Fri 4 Dec 2026 ~20:20 UTC, 22:20 in Asia/Jerusalem). */
const RECORDED_NOW = Date.UTC(2026, 11, 4, 20, 19, 0);
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const hash = (v: unknown) => createHash("sha256").update((typeof v === "string" ? v : JSON.stringify(v)).replace(UUID, "<uuid>")).digest("hex");

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: User;
let acc: string;
let versionId: string;
const got: Record<string, unknown> = {};

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [admin] = await db.insert(users).values({ clerkId: "c_lbr", email: "lbr@platform.test", role: "super_admin" }).returning();
  const { createDemoAccount } = await import("@/lib/demo/seed");
  const a = await createDemoAccount(db, admin, { name: "Polar Demo", ownerEmail: "owner-lbr@platform.test", now: new Date(Date.UTC(2026, 10, 26, 8, 0, 0)) });
  if (!a.ok) throw new Error("refused");
  acc = a.summary.accountId;
  versionId = (await liveVersion(db, acc)).id;
  // The system date the fixture was recorded at (Fri 4 Dec 2026, Asia/Jerusalem): the tool results carry a delivery
  // estimate counted in business days from "today" ("estimate Thu 10 Dec – Thu 17 Dec (5–10 business days after
  // signing, if signed today)"), so on any other weekday or week the results hash would move.
  vi.useFakeTimers({ toFake: ["Date"], now: RECORDED_NOW, shouldAdvanceTime: true });
}, 180_000);
afterAll(async () => {
  vi.useRealTimers();
  if (DUMP) writeFileSync(DUMP, `${JSON.stringify({ note: "sha256 of a BUYER call before the 4 Dec 2026 decision (origin/main 251a7a2): voice-lean-buyers-rollback.test.ts", ...got }, null, 2)}\n`);
  await t.close();
});

const want = (): Record<string, unknown> => (DUMP ? {} : JSON.parse(readFileSync(FIXTURE, "utf8")));

/** One buyer call on the published version: what the model got on both connections, the opener, results and notes. */
async function buyerCall(o: { language: string; modelId: string; mode: "scripted" | "live"; voice: Record<string, unknown> }) {
  await db.update(agentVersions).set({ voiceSettings: o.voice as never }).where(eq(agentVersions.id, versionId));
  const conv = await parityConversation(db, acc, admin, { versionId, language: o.language, buyer: true });
  const c = await parityCall(db, conv.sessionId, o.modelId, o.mode);
  const first = c.model.conns[0];
  await c.buyerSays("Hi. We run two restaurants with four fridges each. How much for two fridge sensors?");
  const results = [];
  for (const [name, args] of [
    ["search_catalog", { query: "" }],
    ["update_deal_state", { fields: { sites: 2 }, price_asked: true }],
    ["check_fit", { lines: [{ sku: "SNS-200", qty: 2 }], sites: 1 }],
    ["create_quote", { lines: [{ sku: "SNS-200", qty: 2 }] }],
  ] as [string, unknown][]) results.push({ name, result: await c.tool(name, args) });
  await c.agentSays("Got it, two restaurants. How many fridges and freezers in all?");
  // The provider asks to reconnect: the second connection's instructions (the conversation so far in them).
  await c.reconnect();
  const second = c.model.conns[1];
  results.push({ name: "hand_off_to_human", result: await c.tool("hand_off_to_human", { reason: "The buyer asked for a person", summary: "Wants a person", suggested_reply: "" }) });
  const out = {
    row: hash({ model: conv.row.model, mode: conv.row.mode, settings: conv.row.settings }),
    instructions: hash(first.cfg.instructions),
    chars: first.cfg.instructions.length,
    config: hash({ ...first.cfg, instructions: null }),
    opener: hash(first.responses),
    results: hash(results),
    notes: hash(first.notes),
    reconnect: hash(second?.cfg.instructions ?? null),
    reconnectChars: second?.cfg.instructions.length ?? null,
    lean: c.logs.some((l) => l.includes("lean (V2)")),
    queue: c.logs.some((l) => l.includes("output queue: on")),
    lock: c.logs.some((l) => l.includes("language lock: on")),
  };
  await c.end();
  return out;
}

const CASES = [
  { id: "en-gemini-default", language: "en", modelId: GEMINI, mode: "scripted" as const, voice: {} },
  { id: "he-gemini-default", language: "he", modelId: GEMINI, mode: "scripted" as const, voice: {} },
  {
    id: "en-gpt-every-control", language: "en", modelId: GPT, mode: "live" as const,
    voice: { model: GPT, voice: "coral", pace: "slower", fillers: false, maxCallSec: 300, turnEnd: "smart", thinking: "high", salesProfile: "closer", agentPicture: "avatar1", speech: "elevenlabs" },
  },
];

describe("the buyer switches flipped back: a buyer call is byte for byte what it was before 4 Dec 2026", () => {
  for (const c of CASES) {
    it(`${c.id}: instructions, session config, opener, tool results, notes and the reconnect as recorded before the decision`, async () => {
      const out = await buyerCall(c);
      got[c.id] = out;
      if (DUMP) return;
      expect(out).toEqual(want()[c.id]);
      // Classic's long prompt, never lean; none of the test-call features.
      expect(out.chars).toBeGreaterThan(40_000);
      expect([out.lean, out.queue, out.lock]).toEqual([false, false, false]);
    });
  }
});
