/**
 * Stage definitions on a call (plan step 6; lib/sales-core/stages.ts, lib/voice/call-stage.ts callStageText): a Polar
 * buyer call (the voice benchmark's normal path) on a version whose playbook has `stages` with a renamed stage, an
 * edited goal and extra questions shows them in the instructions' stage block and in the tool answers' `stage`, with
 * nothing else changed; with no `stages`, an empty one, or the defaults stored explicitly, the call is byte for byte the
 * voice benchmark's baseline. Scripted buyer and a fake realtime model (tests/helpers/voice-benchmark.ts): no paid call.
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agentVersions, users, type User } from "@/db/schema";
import { SALES_STAGES, stageQuestionsLine, stageOf, resolveStages } from "@/lib/sales-core";
import { createTestDb, type TestDb } from "../helpers/db";
import { runVoiceBenchmark, type VoiceBenchRecord, type VoiceBenchRun, type VoiceBenchScenario, type VoiceBenchStep } from "../helpers/voice-benchmark";
import { liveVersion, PARITY_NOW, parityCall, parityConversation } from "../helpers/voice-parity";

const GEMINI = "google/gemini-3.8-live";
const BASELINE = "tests/fixtures/voice-benchmark/baseline.json";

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

const OVERRIDES = {
  understand: { title: "Discovery", goal: "Learn how the kitchens check their fridges today and who is responsible.", questions: ["Who checks the fridges today?", "Is a food-safety audit coming up?"] },
  quote_close: { title: "Price and close", goal: "Give the price as a quote and ask to go ahead." },
};

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: User;
let acc: string;
let versionId: string;
let playbook: Record<string, unknown>;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [admin] = await db.insert(users).values({ clerkId: "c_stages", email: "stages@platform.test", role: "super_admin" }).returning();
  const { createDemoAccount } = await import("@/lib/demo/seed");
  const a = await createDemoAccount(db, admin, { name: "Polar Demo", ownerEmail: "owner-stages@platform.test", now: new Date(Date.UTC(2026, 10, 26, 8, 0, 0)) });
  if (!a.ok) throw new Error("refused");
  acc = a.summary.accountId;
  const v = await liveVersion(db, acc);
  versionId = v.id;
  playbook = structuredClone(v.playbook) as unknown as Record<string, unknown>;
  // As the voice benchmark runs: the parity clock, the platform's default voice model set explicitly.
  vi.useFakeTimers({ toFake: ["Date"], now: PARITY_NOW, shouldAdvanceTime: true });
  await db.update(agentVersions).set({ voiceSettings: { model: GEMINI } as never }).where(eq(agentVersions.id, versionId));
}, 180_000);
afterAll(async () => {
  vi.useRealTimers();
  await t?.close();
});

/** The live version's playbook with `stages` as given (undefined: no `stages` key at all). */
async function setStages(stages: unknown) {
  const { stages: _s, ...rest } = playbook;
  void _s;
  await db.update(agentVersions).set({ playbook: (stages === undefined ? rest : { ...rest, stages }) as never }).where(eq(agentVersions.id, versionId));
}

const run = async (stages: unknown): Promise<VoiceBenchRun> => {
  await setStages(stages);
  return runVoiceBenchmark(db, acc, admin, versionId, NORMAL, GEMINI);
};

const baseline = () => (JSON.parse(readFileSync(BASELINE, "utf8")) as { scenarios: Record<string, VoiceBenchRecord> }).scenarios.normal_path;
const stageOfAnswer = (r: VoiceBenchRun, i: number) => String(((r.raw[i]?.answer?.facts ?? {}) as Record<string, unknown>).stage ?? "");

describe("stage definitions on a call", () => {
  it("no stages, an empty one, or the defaults stored explicitly: the voice benchmark's baseline, byte for byte", async () => {
    const none = await run(undefined);
    expect(none.record).toEqual(baseline());
    expect(none.logs.some((l) => l.startsWith("stages:"))).toBe(false);
    const empty = await run({});
    expect(empty.record).toEqual(none.record);
    const explicit = await run(Object.fromEntries(SALES_STAGES.map((s) => [s.id, { title: s.title, goal: s.goal, questions: [] }])));
    expect(explicit.record).toEqual(none.record);
    // An invalid value: the defaults (resolveStages is total).
    const invalid = await run({ understand: { title: "", goal: 3 }, after: { skip: true }, nope: {} });
    expect(invalid.record).toEqual(none.record);
  }, 120_000);

  it("a renamed stage, an edited goal and extra questions: in the stage block of the instructions and the tool answers", async () => {
    const def = await run(undefined);
    const own = await run(OVERRIDES);
    const s = resolveStages(OVERRIDES);
    const questions = stageQuestionsLine(stageOf("understand", s))!;
    expect(own.logs.filter((l) => l.startsWith("stages:"))).toEqual(["stages: understand:title,goal,questions quote_close:title,goal"]);

    // The stage path, by the company's titles (numbers kept).
    expect(own.record.stages).toEqual(["2 Discovery", "4 Price and close", "5 Order form", "6 After"]);
    expect(def.record.stages).toEqual(["2 Understand", "4 Quote and close", "5 Order form", "6 After"]);

    // The first save's block: the label, the goal under it, the questions before "Moves on when".
    const first = stageOfAnswer(own, 0);
    expect(first.split("\n").slice(0, 2)).toEqual([
      "## Stage now: 2 Discovery",
      "Goal of this stage: Learn how the kitchens check their fridges today and who is responsible.",
    ]);
    expect(first).toContain(`${questions}\nMoves on when: you know enough to recommend one set.`);
    expect(questions).toBe("Also ask, when it fits (each at most once, without insisting; never needed for the quote, so never hold the quote back for them): \"Who checks the fridges today?\"; \"Is a food-safety audit coming up?\"");
    // Never needed for the quote: the quote's own missing facts are as by default.
    expect(first).toContain("Still missing for a quote: nothing.");
    // The next tool's short line names the renamed stage.
    expect(stageOfAnswer(own, 1)).toBe("unchanged: 2 Discovery");

    // The quote stage: renamed, its goal, and the call's own swaps (read on the default title) still applied.
    const quoteStage = stageOfAnswer(own, 2);
    expect(quoteStage.startsWith("## Stage now: 4 Price and close\nGoal of this stage: Give the price as a quote and ask to go ahead.\nThe buyer confirmed the recommendation.\nDo: call create_quote now. Do not call check_fit first")).toBe(true);
    expect(quoteStage).toContain("Prices: totals only from create_quote");
    expect(quoteStage).toContain("Before create_quote: every quantity must be a number the buyer said or agreed to.");

    // The instructions carry the same block (their "## Stage now").
    const instructions = await instructionsOf(OVERRIDES);
    expect(instructions).toContain("## Stage now: 2 Discovery\nGoal of this stage: Learn how the kitchens check their fridges today and who is responsible.\n");
    expect(instructions).toContain(questions);
    expect(instructions).not.toContain("## Stage now: 2 Understand");

    // The extra questions never hold the quote back: the quote was made and the order form sent, as by default.
    expect(own.record.calls).toEqual(def.record.calls);
    expect(own.record.say).toEqual(def.record.say);
    expect(own.record.ended).toEqual(def.record.ended);

    // Nothing else changed: with the company's lines taken out and the default titles put back, every answer is the
    // default call's.
    const undo = (v: unknown) => JSON.parse(JSON.stringify(v)
      .split("2 Discovery").join("2 Understand")
      .split("4 Price and close").join("4 Quote and close")
      .split(`\\n${JSON.stringify(questions).slice(1, -1)}`).join("")
      .replace(/\\nGoal of this stage: [^\\"]*?(?=\\n)/g, ""));
    expect(undo(own.record.answers)).toEqual(def.record.answers);
  }, 120_000);
});

/** The instructions a call on this version gets (the model's session config). */
async function instructionsOf(stages: unknown): Promise<string> {
  await setStages(stages);
  const conv = await parityConversation(db, acc, admin, { versionId, language: "en", buyer: true });
  const c = await parityCall(db, conv.sessionId, GEMINI, "scripted");
  const out = String(c.model.conns[0].cfg.instructions);
  await c.end();
  return out;
}
