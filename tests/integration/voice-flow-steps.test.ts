/**
 * Flow engine, phase 2, the voice half: a call on a flow that is NOT the default one. This test replaces `resolveFlow`
 * (vi.mock, as tests/integration/flow-passing.test.ts does) with one that returns a five-step flow (the default with
 * Recommend off, built by hand: Quote and close is
 * step 3, Order form step 4, After step 5) for a test-only marker in `playbook.flow`, and the default for anything else.
 * The engine then runs that flow end to end: deriveStage (lib/agent/core/stage.ts) picks and numbers the step from it,
 * and the call reads its steps through the same resolveFlow (lib/voice/call-steps.ts callStepsOf).
 *
 * A Polar buyer call (the voice benchmark's normal path, tests/helpers/voice-benchmark.ts) on the marked version, with
 * and without renamed stages: the stage headers carry the five-step numbers and the company's titles, the kind-keyed
 * swaps still apply to Quote and close and Order form, and no sentence names "stage 3" meaning Recommend. Without the
 * marker the call is byte for byte the voice benchmark's baseline. Scripted buyer and a fake realtime model: no paid
 * call.
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

vi.mock("@/lib/sales-core/flow", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/sales-core/flow")>();
  const five = { ...orig.DEFAULT_FLOW, steps: orig.DEFAULT_FLOW.steps.map((s) => (s.id === "recommend" ? { ...s, on: false } : s)) };
  const marked = (stored: unknown) => typeof stored === "object" && stored !== null && (stored as { test?: unknown }).test === "five";
  return { ...orig, resolveFlow: vi.fn((stored: unknown) => (marked(stored) ? five : orig.resolveFlow(stored))) };
});

import { agentVersions, users, type User } from "@/db/schema";
import { QUOTE_NEEDS_LINE } from "@/lib/voice-guarded/stage-hints";
import { createTestDb, type TestDb } from "../helpers/db";
import { runVoiceBenchmark, type VoiceBenchRecord, type VoiceBenchRun, type VoiceBenchScenario, type VoiceBenchStep } from "../helpers/voice-benchmark";
import { liveVersion, PARITY_NOW, parityCall, parityConversation } from "../helpers/voice-parity";

const GEMINI = "google/gemini-3.8-live";
const BASELINE = "tests/fixtures/voice-benchmark/baseline.json";
const MARK = { test: "five" };
/** Understand's lines with Recommend off (W2, push 2b: lib/agent/core/stage.ts), as a call reads them. */
const W2_LEFT = "left before the quote.";
const W2_MOVES = "Moves on when: nothing is missing for a quote, or the questions are used up. Then go on to the quote.";

const save = (over: Record<string, unknown>): VoiceBenchStep => ({
  tool: "update_deal_state",
  args: { updates: [], next_step: null, objection: null, recommendation_confirmed: null, price_asked: null, asked: null, ...over },
});
const field = (key: string, value: string) => ({ key, value, provenance: "buyer" });
const OPENER = "Hi, this is Maya, Polar Demo's automated assistant; calls may be recorded. How do you check your fridges today?";

/** The voice benchmark's normal_path, step for step (tests/integration/voice-benchmark.test.ts). */
const NORMAL: VoiceBenchScenario = {
  id: "normal_path",
  title: "Open, details, recommendation confirmed, create_quote, order form",
  language: "en",
  steps: [
    { agent: OPENER },
    { buyer: "Paper logs. We have two kitchens with six fridges in total." },
    save({ updates: [field("current_monitoring", "Paper logs"), field("sites", "2"), field("fridges", "6")] }),
    { tool: "search_catalog", args: { query: "" } },
    { agent: "For two kitchens: six fridge sensors, a kitchen hub in each kitchen and installation. Does that sound right?" },
    { buyer: "Yes, that sounds right. What would it cost?" },
    save({ recommendation_confirmed: true }),
    {
      tool: "create_quote",
      args: { lines: [{ sku: "SNS-200", qty: 6 }, { sku: "GW-10", qty: 2 }], discount_percent: 0, offer: null, sites: 2, remove_auto_added: null, exception: null, headline: "Fridge monitoring for two kitchens", assumed: null },
    },
    { agent: "Here is the quote. Does that work for you?" },
    { buyer: "Yes, let's go ahead." },
    { tool: "send_order_form", args: (c) => ({ quote: c.quote() }) },
  ],
};

const OVERRIDES = { quote_close: { title: "Price and close" }, order_form: { title: "Sign and pay" } };

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: User;
let acc: string;
let versionId: string;
let playbook: Record<string, unknown>;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [admin] = await db.insert(users).values({ clerkId: "c_flowsteps", email: "flowsteps@platform.test", role: "super_admin" }).returning();
  const { createDemoAccount } = await import("@/lib/demo/seed");
  const a = await createDemoAccount(db, admin, { name: "Polar Demo", ownerEmail: "owner-flowsteps@platform.test", now: new Date(Date.UTC(2026, 10, 26, 8, 0, 0)) });
  if (!a.ok) throw new Error("refused");
  acc = a.summary.accountId;
  const v = await liveVersion(db, acc);
  versionId = v.id;
  playbook = structuredClone(v.playbook) as unknown as Record<string, unknown>;
  vi.useFakeTimers({ toFake: ["Date"], now: PARITY_NOW, shouldAdvanceTime: true });
  await db.update(agentVersions).set({ voiceSettings: { model: GEMINI } as never }).where(eq(agentVersions.id, versionId));
}, 180_000);
afterAll(async () => {
  vi.useRealTimers();
  await t?.close();
});

/** The live version's playbook with `flow` and `stages` as given (undefined: no key). */
async function setPlaybook(o: { flow?: unknown; stages?: unknown }) {
  const { flow: _f, stages: _s, ...rest } = playbook;
  void _f;
  void _s;
  await db.update(agentVersions).set({
    playbook: { ...rest, ...(o.flow === undefined ? {} : { flow: o.flow }), ...(o.stages === undefined ? {} : { stages: o.stages }) } as never,
  }).where(eq(agentVersions.id, versionId));
}

const run = async (o: { flow?: unknown; stages?: unknown }): Promise<VoiceBenchRun> => {
  await setPlaybook(o);
  return runVoiceBenchmark(db, acc, admin, versionId, NORMAL, GEMINI);
};

/** The instructions a call on this version gets (the model's session config). */
async function instructionsOf(o: { flow?: unknown; stages?: unknown }): Promise<string> {
  await setPlaybook(o);
  const conv = await parityConversation(db, acc, admin, { versionId, language: "en", buyer: true });
  const c = await parityCall(db, conv.sessionId, GEMINI, "scripted");
  const out = String(c.model.conns[0].cfg.instructions);
  await c.end();
  return out;
}

const baseline = () => (JSON.parse(readFileSync(BASELINE, "utf8")) as { scenarios: Record<string, VoiceBenchRecord> }).scenarios.normal_path;
const stagesOf = (r: VoiceBenchRun) => r.raw.map((x) => String(((x.answer?.facts ?? x.answer ?? {}) as Record<string, unknown>).stage ?? ""));
/** The full stage block of a step (its "## Stage now" header) among a run's answers. */
const blockOf = (r: VoiceBenchRun, header: string) => stagesOf(r).find((s) => s.startsWith(`## Stage now: ${header}`)) ?? "";

describe("a call on a flow with Recommend off (resolveFlow mocked for a test marker)", () => {
  it("no marker: the voice benchmark's baseline, byte for byte", async () => {
    const none = await run({});
    expect(none.record).toEqual(baseline());
    expect(none.logs.some((l) => l.startsWith("flow:"))).toBe(false);
  }, 120_000);

  it("the steps' numbers in the headers, the kind-keyed swaps on Quote and close and Order form, no stage 3 meaning Recommend", async () => {
    const def = await run({});
    const five = await run({ flow: MARK });
    expect(five.logs.some((l) => l.endsWith("flow: open,understand,quote_close,order_form,after"))).toBe(true);

    // The stage path by the five steps' numbers.
    expect(def.record.stages).toEqual(["2 Understand", "4 Quote and close", "5 Order form", "6 After"]);
    expect(five.record.stages).toEqual(["2 Understand", "3 Quote and close", "4 Order form", "5 After"]);
    for (const s of five.record.stages) expect(s).not.toMatch(/Recommend/);

    // Quote and close as step 3: the call's own swaps (keyed on the kind) and what a quote needs.
    const quote = blockOf(five, "3 Quote and close");
    expect(quote).not.toBe("");
    expect(quote).toContain("Do: call create_quote now. Do not call check_fit first");
    expect(quote).toContain("Prices: totals only from create_quote");
    expect(quote).toContain(QUOTE_NEEDS_LINE);
    // The same block as the default call's, but for its number.
    expect(quote).toBe(blockOf(def, "4 Quote and close").replace("## Stage now: 4 ", "## Stage now: 3 "));

    // Order form as step 4: the default call's block, but for its number (its prices line swapped by kind).
    const form = blockOf(five, "4 Order form");
    const defForm = blockOf(def, "5 Order form");
    expect(form).toContain("Prices: state a price only from the quote result");
    const masked = (s: string) => s.replace(/\bQ-\d+/g, "Q-#");
    expect(masked(form)).toBe(masked(defForm.replace("## Stage now: 5 ", "## Stage now: 4 ")));

    // Everything else as the default call: with the numbers and Understand's Recommend-off lines (W2, push 2b) put
    // back, every answer is the default call's.
    const undo = (v: unknown) => JSON.parse(JSON.stringify(v)
      .split("3 Quote and close").join("4 Quote and close")
      .split("4 Order form").join("5 Order form")
      .split("5 After").join("6 After")
      .split(W2_LEFT).join("left before you must recommend.")
      .split(W2_MOVES).join("Moves on when: you know enough to recommend one set. If you already do, recommend now (stage 3) and ask nothing more."));
    expect(undo(five.record.answers)).toEqual(def.record.answers);
    expect(five.record.calls).toEqual(def.record.calls);
    expect(five.record.say).toEqual(def.record.say);

    // No sentence names stage 3 as Recommend: the Understand block has its Recommend-off lines (W2, push 2b).
    const instructions = await instructionsOf({ flow: MARK });
    expect(instructions).toContain("## Stage now: 2 Understand\n");
    expect(instructions).not.toContain("recommend now (stage 3)");
    expect(instructions).toContain(W2_LEFT);
    expect(instructions).toContain(W2_MOVES);
    for (const s of stagesOf(five)) expect(s).not.toContain("recommend now (stage 3)");
  }, 180_000);

  it("renamed steps on that flow: the company's titles after the five steps' numbers", async () => {
    const five = await run({ flow: MARK, stages: OVERRIDES });
    expect(five.record.stages).toEqual(["2 Understand", "3 Price and close", "4 Sign and pay", "5 After"]);
    const quote = blockOf(five, "3 Price and close");
    expect(quote).toContain("Do: call create_quote now. Do not call check_fit first");
    expect(quote).toContain(QUOTE_NEEDS_LINE);
    const instructions = await instructionsOf({ flow: MARK, stages: OVERRIDES });
    expect(instructions).toContain(W2_MOVES);
    expect(instructions).not.toContain("recommend now (stage 3)");
  }, 180_000);
});
