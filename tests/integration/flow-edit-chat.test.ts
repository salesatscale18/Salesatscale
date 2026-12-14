/**
 * Steps manager WP2: what the chat runs after a step is saved through saveDraftSteps (the step editor's save). Scripted
 * V2 test-lab chats through the REAL chat turn and tools, on the chat benchmark's catalog (ScriptedLlm only: no paid
 * call), as tests/integration/flow-resolve.test.ts does for saveDraftFlow.
 *
 * - A changed flow: Understand renamed, its goal changed and its number of questions set to 4, Recommend off. The
 *   engine's existing lines carry them: the step header with the new name, "Goal of this stage:", "Questions left before
 *   the quote: 4", the flow map with the company's names; then Quote and close as step 3.
 * - An unchanged flow: every step saved with its defaults stores nothing, and the chat's requests are byte-identical to
 *   the requests made before the save (masked ids only; the scenario stops before a quote, whose number is per account).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { users } from "@/db/schema";
import { ensureDraftVersion } from "@/lib/agent/service";
import { saveDraftSteps } from "@/lib/agent/playbook-save";
import { FLOW_CHECK_MESSAGES as M } from "@/lib/sales-core";
import { createTestDb, type TestDb } from "../helpers/db";
import { deal, say, use } from "../helpers/agent-lean";
import { runChatBenchmark, seedChatBenchAccount, type ChatBenchRun, type ChatBenchScenario } from "../helpers/chat-benchmark";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let userId: string;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  const [u] = await db.insert(users).values({ clerkId: "c_flow_edit_chat", email: "flow-edit-chat@platform.test", role: "super_admin" }).returning();
  userId = u.id;
}, 60_000);
afterAll(async () => t?.close());

const SET = [{ sku: "SNS-200", qty: 6 }, { sku: "GW-10", qty: 2 }, { sku: "PLAN-M", qty: 2 }];
const QUOTE = { lines: SET, discount_percent: 0, offer: null, sites: 2, remove_auto_added: null, exception: null, headline: "Fridge monitoring", assumed: null };
const DETAILS = { updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" as const }, { key: "sites", value: "2", provenance: "buyer" as const }], asked: ["sites"] };
const header = (text: string) => text.split("\n").find((l) => l.startsWith("## Stage now: ")) ?? "";
const stable = (r: ChatBenchRun, turn: number) => r.requests[turn]![0]!.system[0]!;
const context = (r: ChatBenchRun, turn: number) => r.requests[turn]![0]!.system[1]!;
const stageOf = (r: ChatBenchRun, turn: number) => String((r.record.turns[turn]!.results.find((x) => x.tool === "update_deal_state")!.result as { stage: string }).stage);

/**
 * Two turns: a question, then the facts and a quote (`quote`: false stops at check_fit, so a second run on the same
 * account makes no new quote number). The ids are per run, so a scenario can run twice.
 */
const scenario = (p: string, quote = true): ChatBenchScenario => ({
  id: `flow-edit-${p}`,
  title: p,
  turns: [
    {
      buyer: "Hi, we need fridge alerts.",
      rounds: [
        () => ({ content: [use(`${p}-1a`, "search_catalog", { query: "sensor" })] }),
        () => ({ content: [say("Happy to help. What kind of business do you run, and how many sites?")] }),
      ],
    },
    {
      buyer: "Two restaurant kitchens with six fridges.",
      rounds: [
        () => ({ content: [use(`${p}-2a`, "update_deal_state", deal(true, DETAILS))] }),
        () => ({ content: [use(`${p}-2b`, "check_fit", { lines: SET, sites: 2 })] }),
        ...(quote ? [() => ({ content: [use(`${p}-2c`, "create_quote", QUOTE)] })] : []),
        () => ({ content: [say(quote ? "Here is your quote for two kitchens. Shall I send the order form?" : "Six sensors and two gateways fit your two kitchens.")] }),
      ],
    },
  ],
});

describe("a flow changed through the step editor's save: the chat runs it", () => {
  let r: ChatBenchRun;
  beforeAll(async () => {
    const acc = await seedChatBenchAccount(db, userId, "Flowedited");
    expect(await saveDraftSteps(db, acc, { step: "understand", name: "Discovery", goal: "Learn how they store food today.", params: { afterQuestions: "4" } })).toEqual({ ok: true, notes: [] });
    expect(await saveDraftSteps(db, acc, { step: "recommend", on: false })).toEqual({ ok: true, notes: [M.noteNoRecommend] });
    r = await runChatBenchmark(db, acc, userId, scenario("ed"));
    for (const turn of r.record.turns) expect(turn.status).toBe("replied");
  }, 120_000);

  it("the flow map with the company's names (W5)", () => {
    expect(stable(r, 0)).toContain("A sale usually goes: Open, Discovery, Quote and close, Order form, After.");
  });

  it("after the opener: the renamed step, its own goal and the number of questions", () => {
    const ctx = context(r, 0);
    expect(header(ctx)).toBe("## Stage now: 2 Discovery");
    expect(ctx).toContain("\nGoal of this stage: Learn how they store food today.\n");
    expect(ctx).toContain("Questions left before the quote: 4");
  });

  it("the questions done: Quote and close as step 3", () => {
    expect(header(stageOf(r, 1))).toBe("## Stage now: 3 Quote and close");
  });
});

describe("an unchanged flow: saving the defaults stores nothing, and the chat's requests stay byte-identical", () => {
  it("the same scenario before and after saving every step's defaults", async () => {
    const acc = await seedChatBenchAccount(db, userId, "Flowsame");
    const before = await runChatBenchmark(db, acc, userId, scenario("same", false));
    const pb = (await ensureDraftVersion(db, acc)).playbook;
    for (const change of [
      { step: "open" as const },
      { step: "understand" as const, name: "", goal: "", on: true, params: { afterQuestions: "3", questionsWhenNothingMissing: "1" } },
      { step: "recommend" as const, name: "", goal: "", on: true },
      { step: "quote_close" as const, name: "", goal: "", params: { enterOnPriceAsked: true } },
      { step: "order_form" as const, name: "", goal: "" },
      { step: "after" as const, name: "", goal: "" },
    ]) expect(await saveDraftSteps(db, acc, change)).toEqual({ ok: true, notes: [] });
    expect((await ensureDraftVersion(db, acc)).playbook).toEqual(pb);
    const after = await runChatBenchmark(db, acc, userId, scenario("same", false));
    for (const run of [before, after]) for (const turn of run.record.turns) expect(turn.status).toBe("replied");
    expect(after.record.turns.map((x) => x.requests)).toEqual(before.record.turns.map((x) => x.requests));
    expect(after.record.turns.map((x) => x.context)).toEqual(before.record.turns.map((x) => x.context));
    expect(stable(after, 0)).toBe(stable(before, 0));
    expect(stable(after, 0)).not.toContain("A sale usually goes");
  }, 120_000);
});
