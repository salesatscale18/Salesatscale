/**
 * Flow engine phase 2, push 2b: a conversation flow saved through the real save path (lib/agent/playbook-save.ts
 * saveDraftFlow) is what the chat runs (resolveFlow reads `playbook.flow`). Scripted V2 test-lab chats through the
 * REAL chat turn and tools, on the chat benchmark's catalog (ScriptedLlm only: no paid call):
 * - Recommend off: Open (the opener) → Understand → Quote and close → Order form, with the approved wording asserted
 *   (W1 in the turn's block, W3 in update_deal_state's result, W4 in the block and in search_catalog's result, W5 in the
 *   stable prompt), prices opening when Understand is done, no "recommendation given" recorded; the question budget
 *   saved as Understand's number of questions.
 * - Understand off, and both off: the step path and the price gate.
 * - Quote not entered on a price question (enterOnPriceAsked off): a price question with nothing missing moves on.
 * - "Prices only with a quote" keeps its meaning with Recommend off.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { users } from "@/db/schema";
import type { LlmRequest } from "@/lib/agent/llm";
import { ensureDraftVersion, readDealState } from "@/lib/agent/service";
import { saveDraftFlow } from "@/lib/agent/playbook-save";
import { PRICES_WITH_QUOTE, PRICES_WITHHELD, PRICES_WITHHELD_FLOW } from "@/lib/agent/tools";
import { FLOW_CHECK_MESSAGES as M, SALES_STAGE_IDS } from "@/lib/sales-core";
import { createTestDb, type TestDb } from "../helpers/db";
import { deal, lastResults, say, use } from "../helpers/agent-lean";
import { runChatBenchmark, seedChatBenchAccount, type ChatBenchRun } from "../helpers/chat-benchmark";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let userId: string;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  const [u] = await db.insert(users).values({ clerkId: "c_flow_resolve", email: "flow-resolve@platform.test", role: "super_admin" }).returning();
  userId = u.id;
}, 60_000);
afterAll(async () => t?.close());

const steps = (over: Record<string, Record<string, unknown>> = {}) => SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...over[id] }));
const SET = [{ sku: "SNS-200", qty: 6 }, { sku: "GW-10", qty: 2 }, { sku: "PLAN-M", qty: 2 }];
const QUOTE = { lines: SET, discount_percent: 0, offer: null, sites: 2, remove_auto_added: null, exception: null, headline: "Fridge monitoring", assumed: null };
const DETAILS = { updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" as const }, { key: "sites", value: "2", provenance: "buyer" as const }], asked: ["sites"] };

const header = (text: string) => text.split("\n").find((l) => l.startsWith("## Stage now: ")) ?? "";
/** The stable prompt and the per-turn context of a turn's first request. */
const stable = (r: ChatBenchRun, turn: number) => r.requests[turn]![0]!.system[0]!;
const context = (r: ChatBenchRun, turn: number) => r.requests[turn]![0]!.system[1]!;
/** A tool's result as the model read it, in the request after the round that called it. */
const resultIn = (req: LlmRequest, i = 0) => lastResults(req)[i] as Record<string, unknown>;
const stageOf = (r: ChatBenchRun, turn: number) => String((r.record.turns[turn]!.results.find((x) => x.tool === "update_deal_state")!.result as { stage: string }).stage);
const pricesShown = (result: Record<string, unknown>) => !("prices" in result) && (result.items as { one_time_price?: unknown }[]).some((i) => typeof i.one_time_price === "string");

/** A new account whose draft runs `flow`, saved through saveDraftFlow (its notes checked). */
async function accountWith(name: string, flow: unknown, notes: string[], opts: Parameters<typeof seedChatBenchAccount>[3] = {}) {
  const acc = await seedChatBenchAccount(db, userId, name, opts);
  expect(await saveDraftFlow(db, acc, flow)).toEqual({ ok: true, notes });
  return acc;
}

describe("Recommend off, saved through saveDraftFlow: Open → Understand → Quote and close → Order form", () => {
  let r: ChatBenchRun;
  let acc: string;

  beforeAll(async () => {
    // Understand's number of questions (4) is the question budget: written to the playbook, not stored in the flow.
    acc = await accountWith("Flownorec", { v: 1, steps: steps({ recommend: { on: false }, understand: { params: { afterQuestions: 4 } } }) }, [M.noteNoRecommend]);
    r = await runChatBenchmark(db, acc, userId, {
      id: "flow-no-recommend",
      title: "Recommend off",
      turns: [
        {
          buyer: "Hi, we need fridge alerts.",
          rounds: [
            () => ({ content: [use("nr-1a", "search_catalog", { query: "sensor" })] }),
            () => ({ content: [say("Happy to help. What kind of business do you run, and how many sites?")] }),
          ],
        },
        {
          buyer: "Two restaurant kitchens with six fridges, a plan for each kitchen.",
          rounds: [
            () => ({ content: [use("nr-2a", "update_deal_state", deal(true, DETAILS))] }),
            () => ({ content: [use("nr-2b", "search_catalog", { query: "sensor" })] }),
            () => ({ content: [use("nr-2c", "check_fit", { lines: SET, sites: 2 })] }),
            () => ({ content: [use("nr-2d", "create_quote", QUOTE)] }),
            () => ({ content: [say("Here is your quote for two kitchens. Shall I send the order form?")] }),
          ],
        },
        { buyer: "Let me think.", rounds: [() => ({ content: [say("Of course. Any question, just ask.")] })] },
      ],
    });
    for (const turn of r.record.turns) expect(turn.status).toBe("replied");
  }, 120_000);

  it("the flow is stored; the question budget is the number of questions", async () => {
    const pb = (await ensureDraftVersion(db, acc)).playbook as { flow?: unknown; questionBudget?: number };
    expect(pb.flow).toEqual({ v: 1, steps: steps({ recommend: { on: false } }) });
    expect(pb.questionBudget).toBe(4);
  });

  it("W5: the stable prompt has the flow map, with the company's step names", () => {
    expect(stable(r, 0)).toContain("The buyer asked to hear from Flownorec. A sale usually goes: Open, Understand, Quote and close, Order form, After. The buyer leads:");
  });

  it("after the opener: Understand (W1), prices not yet (W4), lookups withhold them (W4)", () => {
    const ctx = context(r, 0);
    expect(header(ctx)).toBe("## Stage now: 2 Understand");
    expect(ctx).toContain("Find what decides which products and how many. Questions left before the quote: 4 (answering the buyer's own questions uses none). Fields needed for the quote come first.");
    expect(ctx).toContain("\nMoves on when: nothing is missing for a quote, or the questions are used up.\n");
    expect(ctx).toContain("\nPrices: not yet (lookups withhold them until the quote step or a price question).\n");
    expect(ctx).not.toContain("Recommendation given");
    expect(resultIn(r.requests[0]![1]!)).toMatchObject({ ok: true, prices: PRICES_WITHHELD_FLOW });
    expect(PRICES_WITHHELD_FLOW).toBe("withheld until the quote step or until the buyer asks for the price");
  });

  it("the questions done: Quote and close as step 3 (W3), prices open in the lookups, the quote made", () => {
    const stage = stageOf(r, 1);
    expect(header(stage)).toBe("## Stage now: 3 Quote and close");
    expect(stage.split("\n")[1]).toBe("The questions are done. Make the quote now (check_fit, then create_quote), in this turn. A quantity the buyer has not given: ask for it first.");
    expect(stage).toContain("Prices: allowed (from the tools).");
    // search_catalog after the save: prices shown (no confirmation, no price question).
    expect(pricesShown(resultIn(r.requests[1]![2]!))).toBe(true);
    expect(r.record.turns[1]!.calls).toEqual(["update_deal_state", "search_catalog", "check_fit", "create_quote"]);
    expect(resultIn(r.requests[1]![4]!)).toMatchObject({ status: "ready" });
  });

  it("then Order form as step 4; no recommendation recorded", async () => {
    expect(header(context(r, 2))).toBe("## Stage now: 4 Order form");
    const d = await readDealState(db, acc, r.leadId);
    expect(d?.fields?._done_recommendation_given).toBeUndefined();
  });
});

describe("Understand off, and both off", () => {
  const turn1 = (p: string) => ({
    buyer: "Hi, we need fridge alerts.",
    rounds: [
      () => ({ content: [use(`${p}-1a`, "search_catalog", { query: "sensor" })] }),
      () => ({ content: [say("Happy to help. For how many kitchens?")] }),
    ],
  });

  it("Understand off: after the opener, Recommend as step 2; prices as today (the buyer confirms or asks)", async () => {
    const acc = await accountWith("Flownound", { v: 1, steps: steps({ understand: { on: false } }) }, []);
    const r = await runChatBenchmark(db, acc, userId, { id: "flow-no-understand", title: "Understand off", turns: [turn1("nu")] });
    expect(r.record.turns[0]!.status).toBe("replied");
    expect(stable(r, 0)).toContain("A sale usually goes: Open, Recommend, Quote and close, Order form, After.");
    const ctx = context(r, 0);
    expect(header(ctx)).toBe("## Stage now: 2 Recommend");
    expect(ctx).toContain("Prices: not yet (lookups withhold them until the buyer confirms or asks the price).");
    expect(resultIn(r.requests[0]![1]!)).toMatchObject({ ok: true, prices: PRICES_WITHHELD });
  });

  it("both off: after the opener, Quote and close as step 2 (W3); prices open", async () => {
    const acc = await accountWith("Flowboth", { v: 1, steps: steps({ understand: { on: false }, recommend: { on: false } }) }, [M.noteNoQuestions]);
    const r = await runChatBenchmark(db, acc, userId, { id: "flow-both-off", title: "Both off", turns: [turn1("bo")] });
    expect(r.record.turns[0]!.status).toBe("replied");
    expect(stable(r, 0)).toContain("A sale usually goes: Open, Quote and close, Order form, After.");
    const ctx = context(r, 0);
    expect(header(ctx)).toBe("## Stage now: 2 Quote and close");
    expect(ctx.split("\n")[1]).toBe("The questions are done. Make the quote as soon as nothing is left to ask.");
    expect(ctx).toContain("Prices: allowed (from the tools).");
    expect(pricesShown(resultIn(r.requests[0]![1]!))).toBe(true);
  });
});

describe("Quote not entered on a price question (enterOnPriceAsked off)", () => {
  const priceTurn = (p: string) => ({
    buyer: "Two restaurant kitchens. How much is it?",
    rounds: [
      () => ({ content: [use(`${p}-1a`, "update_deal_state", deal(true, { ...DETAILS, price_asked: true }))] }),
      () => ({ content: [say("It depends on the set; here is what fits.")] }),
    ],
  });

  it("a price question with nothing missing moves on to Recommend (not stuck in Understand); the default goes to the quote", async () => {
    const off = await accountWith("Flownoentry", { v: 1, steps: steps({ quote_close: { params: { enterOnPriceAsked: false } } }) }, []);
    const r = await runChatBenchmark(db, off, userId, { id: "flow-no-entry", title: "enterOnPriceAsked off", turns: [priceTurn("ne")] });
    expect(r.record.turns[0]!.status).toBe("replied");
    expect(header(stageOf(r, 0))).toBe("## Stage now: 3 Recommend");
    // No step map: the standard steps in the standard order.
    expect(stable(r, 0)).not.toContain("A sale usually goes");

    const def = await seedChatBenchAccount(db, userId, "Flowentry");
    const d = await runChatBenchmark(db, def, userId, { id: "flow-entry", title: "default", turns: [priceTurn("de")] });
    expect(header(stageOf(d, 0))).toBe("## Stage now: 4 Quote and close");
  });
});

describe("'Prices only with a quote' with Recommend off", () => {
  it("keeps its meaning: no prices in the lookups before the quote, even with the questions done", async () => {
    const acc = await accountWith("Flowquoteonly", { v: 1, steps: steps({ recommend: { on: false } }) }, [M.noteNoRecommend], { settings: { unit_prices_when: "with_quote_only" } });
    const r = await runChatBenchmark(db, acc, userId, {
      id: "flow-quote-only",
      title: "with_quote_only, Recommend off",
      turns: [
        { buyer: "Hi, we need fridge alerts.", rounds: [() => ({ content: [say("Happy to help. What kind of business, and how many sites?")] })] },
        {
          buyer: "Two restaurant kitchens.",
          rounds: [
            () => ({ content: [use("qo-2a", "update_deal_state", deal(true, DETAILS))] }),
            () => ({ content: [use("qo-2b", "search_catalog", { query: "sensor" })] }),
            () => ({ content: [say("Thanks, I'll prepare the quote.")] }),
          ],
        },
      ],
    });
    for (const turn of r.record.turns) expect(turn.status).toBe("replied");
    expect(header(stageOf(r, 1))).toBe("## Stage now: 3 Quote and close");
    expect(stageOf(r, 1)).toContain("Prices: only with the quote (lookups show none before it is made).");
    expect(resultIn(r.requests[1]![2]!)).toMatchObject({ ok: true, prices: PRICES_WITH_QUOTE });
  });
});
