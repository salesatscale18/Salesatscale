/**
 * Flow engine, phase 2, the voice half: a call on a flow that is NOT the default one, stored in `playbook.flow` as a
 * company stores it (lib/sales-core/flow.ts StoredFlow: the six steps, Recommend `on: false`; the flow check passes it
 * as it is) and read by the real resolveFlow (push 2b): Quote and close is step 3, Order form step 4, After step 5. The
 * engine runs that flow end to end: deriveStage (lib/agent/core/stage.ts) picks and numbers the step and names its text
 * variant (StageResult.step.variant), and the call reads its steps through the same resolveFlow
 * (lib/voice/call-steps.ts callStepsOf).
 *
 * - A Polar buyer call (the voice benchmark's normal path, tests/helpers/voice-benchmark.ts) on that version, with and
 *   without renamed stages: the stage headers carry the five-step numbers and the company's titles, the kind-keyed swaps
 *   still apply to Quote and close and Order form, and no sentence names "stage 3" meaning Recommend.
 * - A call that reaches the quote with neither a confirmation nor a price question (the questions are done): the
 *   Understand block has the Recommend-off wording (W2), Quote and close opens with "The questions are done." (W3) and
 *   keeps the call's quote guidance, then Order form and After.
 * - The lean instructions carry the flow map (W5: "A sale usually goes: …" with the company's step titles), on a
 *   reconnect too.
 * Without a stored flow the call is byte for byte the voice benchmark's baseline, with no map. Scripted buyer and a
 * fake realtime model: no paid call.
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agentVersions, users, type User } from "@/db/schema";
import { SALES_STAGE_IDS, validateFlow } from "@/lib/sales-core";
import { LEAN_V2_SWAPS } from "@/lib/voice-guarded/lean";
import { QUOTE_NEEDS_LINE } from "@/lib/voice-guarded/stage-hints";
import { SEARCH_PRICES_FOR_CALL } from "@/lib/voice/engine";
import { createTestDb, type TestDb } from "../helpers/db";
import { runVoiceBenchmark, type VoiceBenchRecord, type VoiceBenchRun, type VoiceBenchScenario, type VoiceBenchStep } from "../helpers/voice-benchmark";
import { liveVersion, PARITY_NOW, parityCall, parityConversation } from "../helpers/voice-parity";

const GEMINI = "google/gemini-3.8-live";
const BASELINE = "tests/fixtures/voice-benchmark/baseline.json";
/** The six steps as a company stores them, `over` by id. */
const stored = (over: Record<string, Record<string, unknown>> = {}) => ({ v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...over[id] })) });
/** The standard flow with Recommend off. */
const NO_RECOMMEND = stored({ recommend: { on: false } });
/** Understand's lines with Recommend off (W2, push 2b: lib/agent/core/stage.ts), as a call reads them. */
const W2_LEFT = "left before the quote.";
const W2_MOVES = "Moves on when: nothing is missing for a quote, or the questions are used up. Then go on to the quote.";
/** Quote and close reached with the questions done (W3, push 2b: lib/agent/core/stage.ts). */
const W3 = "The questions are done.";
/** The flow map (W5), with the default titles and with the company's. */
const MAP = "A sale usually goes: Open, Understand, Quote and close, Order form, After.";
const MAP_RENAMED = "A sale usually goes: Open, Understand, Price and close, Sign and pay, After.";
/** The lean "Stage now" sentence the map follows (lib/voice-guarded/lean.ts withFlowMap). */
const STAGE_NOW = LEAN_V2_SWAPS.find((w) => w.label === "stage now")!.to;

const save = (over: Record<string, unknown>): VoiceBenchStep => ({
  tool: "update_deal_state",
  args: { updates: [], next_step: null, objection: null, recommendation_confirmed: null, price_asked: null, asked: null, ...over },
});
const field = (key: string, value: string) => ({ key, value, provenance: "buyer" });
const OPENER = "Hi, this is Maya, Polar Demo's automated assistant; calls may be recorded. How do you check your fridges today?";
const CREATE_QUOTE: VoiceBenchStep = {
  tool: "create_quote",
  args: { lines: [{ sku: "SNS-200", qty: 6 }, { sku: "GW-10", qty: 2 }], discount_percent: 0, offer: null, sites: 2, remove_auto_added: null, exception: null, headline: "Fridge monitoring for two kitchens", assumed: null },
};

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
    CREATE_QUOTE,
    { agent: "Here is the quote. Does that work for you?" },
    { buyer: "Yes, let's go ahead." },
    { tool: "send_order_form", args: (c) => ({ quote: c.quote() }) },
  ],
};

/**
 * The quote with the questions done: one question asked and recorded (the fridges), its answer saved; nothing is
 * missing, so Understand is done (no confirmation, no price question) and the quote follows.
 */
const QUESTIONS_DONE: VoiceBenchScenario = {
  id: "questions_done",
  title: "Open, one question, the questions done, create_quote, order form",
  language: "en",
  steps: [
    { agent: OPENER },
    { buyer: "Paper logs. We have two kitchens." },
    save({ updates: [field("current_monitoring", "Paper logs"), field("sites", "2")], asked: ["fridges"] }),
    { tool: "search_catalog", args: { query: "" } },
    { agent: "Two kitchens, got it. How many fridges and freezers do you have in total?" },
    { buyer: "Six in total." },
    save({ updates: [field("fridges", "6")] }),
    CREATE_QUOTE,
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

const run = async (o: { flow?: unknown; stages?: unknown }, scenario: VoiceBenchScenario = NORMAL): Promise<VoiceBenchRun> => {
  await setPlaybook(o);
  return runVoiceBenchmark(db, acc, admin, versionId, scenario, GEMINI);
};

/** The instructions a call on this version gets (the model's session config); `reconnect`: also its second connection's. */
async function instructionsOf(o: { flow?: unknown; stages?: unknown }): Promise<string>;
async function instructionsOf(o: { flow?: unknown; stages?: unknown }, reconnect: true): Promise<[string, string]>;
async function instructionsOf(o: { flow?: unknown; stages?: unknown }, reconnect = false): Promise<string | [string, string]> {
  await setPlaybook(o);
  const conv = await parityConversation(db, acc, admin, { versionId, language: "en", buyer: true });
  const c = await parityCall(db, conv.sessionId, GEMINI, "scripted");
  const first = String(c.model.conns[0].cfg.instructions);
  if (!reconnect) {
    await c.end();
    return first;
  }
  await c.buyerSays("Hi, we run two kitchens.");
  await c.agentSays("Two kitchens, got it. How many fridges do you have?");
  await c.reconnect();
  expect(c.model.conns.length).toBe(2);
  const again = String(c.model.conns[1].cfg.instructions);
  await c.end();
  return [first, again];
}

const baseline = () => (JSON.parse(readFileSync(BASELINE, "utf8")) as { scenarios: Record<string, VoiceBenchRecord> }).scenarios.normal_path;
const stagesOf = (r: VoiceBenchRun) => r.raw.map((x) => String(((x.answer?.facts ?? x.answer ?? {}) as Record<string, unknown>).stage ?? ""));
/** The full stage block of a step (its "## Stage now" header) among a run's answers. */
const blockOf = (r: VoiceBenchRun, header: string) => stagesOf(r).find((s) => s.startsWith(`## Stage now: ${header}`)) ?? "";
/** The stage block of the n-th answer of a tool (its `stage`, in facts or at the top). */
const stageAt = (r: VoiceBenchRun, tool: string, n = 0) => {
  const x = r.raw.filter((a) => a.tool === tool)[n];
  return String(((x?.answer?.facts ?? x?.answer ?? {}) as Record<string, unknown>).stage ?? "");
};

describe("a call on a stored flow with Recommend off", () => {
  it("the stored flow passes the flow check as it is", () => {
    expect(validateFlow(NO_RECOMMEND)).toMatchObject({ ok: true, value: NO_RECOMMEND });
  });

  it("no stored flow: the voice benchmark's baseline, byte for byte, and no flow map", async () => {
    const none = await run({});
    expect(none.record).toEqual(baseline());
    expect(none.logs.some((l) => l.startsWith("flow:"))).toBe(false);
    const instructions = await instructionsOf({});
    expect(instructions).not.toContain("A sale usually goes");
    expect(instructions).toContain(`${STAGE_NOW}\n`);
    // The standard flow stored explicitly: the same text. Renamed steps on the standard flow: no map either.
    expect(await instructionsOf({ flow: stored() })).toBe(instructions);
    expect(await instructionsOf({ stages: OVERRIDES })).not.toContain("A sale usually goes");
  }, 120_000);

  it("the steps' numbers in the headers, the kind-keyed swaps on Quote and close and Order form, no stage 3 meaning Recommend", async () => {
    const def = await run({});
    const five = await run({ flow: NO_RECOMMEND });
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
    const instructions = await instructionsOf({ flow: NO_RECOMMEND });
    expect(instructions).toContain("## Stage now: 2 Understand\n");
    expect(instructions).not.toContain("recommend now (stage 3)");
    expect(instructions).toContain(W2_LEFT);
    expect(instructions).toContain(W2_MOVES);
    for (const s of stagesOf(five)) expect(s).not.toContain("recommend now (stage 3)");
  }, 180_000);

  it("the questions done: Understand (W2) → Quote and close (W3, the quote guidance intact) → Order form → After", async () => {
    const r = await run({ flow: NO_RECOMMEND }, QUESTIONS_DONE);
    expect(r.record.calls).toEqual(["update_deal_state", "search_catalog", "update_deal_state", "create_quote", "send_order_form"]);
    expect(r.record.stages).toEqual(["2 Understand", "3 Quote and close", "4 Order form", "5 After"]);

    // Understand, one question asked: the Recommend-off lines, no "recommend now", prices not yet (the lean wording).
    const understand = stageAt(r, "update_deal_state", 0);
    expect(understand.split("\n")[0]).toBe("## Stage now: 2 Understand");
    expect(understand).toContain(`You have 2 questions ${W2_LEFT} Answering the buyer's own questions does not use them.`);
    expect(understand).toContain(`\n${W2_MOVES}\n`);
    expect(understand).not.toContain("you must recommend");
    expect(understand).not.toContain("recommend now");
    expect(understand).not.toContain("go on to the next step now");
    expect(understand).toContain("Still missing for a quote: Number of fridges and freezers.");
    expect(understand).toContain("\nPrices: not yet. A price question: update_deal_state with price_asked true, then as its result says.\n");
    expect(understand).toContain(QUOTE_NEEDS_LINE);

    // The lookup in Understand: no prices on a call (prices withheld by the flow's gate, W4, replaced as any other).
    const search = r.raw.find((a) => a.tool === "search_catalog")!.answer!;
    expect(JSON.stringify(search)).toContain(SEARCH_PRICES_FOR_CALL);
    expect(JSON.stringify(search)).not.toContain("withheld until");

    // Quote and close with the questions done: W3 first, then the call's quote guidance, the before-quote facts and
    // what a quote needs, prices only from create_quote.
    const quote = stageAt(r, "update_deal_state", 1);
    expect(quote.split("\n").slice(0, 3)).toEqual([
      "## Stage now: 3 Quote and close",
      W3,
      "Do: call create_quote now. Do not call check_fit first: create_quote checks the fit itself. Save new facts with update_deal_state in the same step. Do not ask whether to prepare a quote. If you do not yet know which items or how many, ask that one question first.",
    ]);
    expect(quote).toContain("\nMoves on when: the quote is sent.\n");
    expect(quote).toContain("\nStill missing for a quote: nothing.\n");
    expect(quote).toContain("\nPrices: totals only from create_quote; before it, only the unit prices update_deal_state gives after a second price question.\n");
    expect(quote).toContain(QUOTE_NEEDS_LINE);
    expect(quote).not.toContain("The buyer confirmed the recommendation.");
    expect(quote).not.toContain("The buyer asked the price");
    // Line for line the default call's Quote and close block (reached on a confirmation), but for its number and W3.
    const def = blockOf(await run({}), "4 Quote and close");
    expect(def.split("\n")[1]).toBe("The buyer confirmed the recommendation.");
    expect(quote).toBe(def.replace("## Stage now: 4 ", "## Stage now: 3 ").replace("\nThe buyer confirmed the recommendation.\n", `\n${W3}\n`));

    // The quote made, then the order form and After, as on the default path (by the steps' numbers).
    expect(blockOf(r, "4 Order form")).toContain("Prices: state a price only from the quote result");
    expect(r.raw.find((a) => a.tool === "send_order_form")?.answer).toBeTruthy();
  }, 180_000);

  it("the flow map (W5) right after the \"Stage now\" sentence, on a reconnect too", async () => {
    const [first, again] = await instructionsOf({ flow: NO_RECOMMEND }, true);
    expect(first).toContain(`${STAGE_NOW} ${MAP}\n`);
    expect(first.split(MAP).length).toBe(2);
    expect(again).toContain(`${STAGE_NOW} ${MAP}\n`);
    // The map is the only addition to the stable part (the default's own map sentence is cut on every call).
    const def = await instructionsOf({});
    const stablePart = (s: string) => s.slice(0, s.indexOf("\n## Stage now: "));
    expect(stablePart(first).replace(` ${MAP}`, "")).toBe(stablePart(def));
  }, 180_000);

  it("renamed steps on that flow: the company's titles after the five steps' numbers, and in the flow map", async () => {
    const five = await run({ flow: NO_RECOMMEND, stages: OVERRIDES });
    expect(five.record.stages).toEqual(["2 Understand", "3 Price and close", "4 Sign and pay", "5 After"]);
    const quote = blockOf(five, "3 Price and close");
    expect(quote).toContain("Do: call create_quote now. Do not call check_fit first");
    expect(quote).toContain(QUOTE_NEEDS_LINE);
    const instructions = await instructionsOf({ flow: NO_RECOMMEND, stages: OVERRIDES });
    expect(instructions).toContain(W2_MOVES);
    expect(instructions).not.toContain("recommend now (stage 3)");
    expect(instructions).toContain(`${STAGE_NOW} ${MAP_RENAMED}\n`);
    expect(instructions).not.toContain(MAP);
  }, 180_000);
});
