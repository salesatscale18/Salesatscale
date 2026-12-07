/**
 * The V2 fixes after the 29 Nov paid test (owner "go", 1 Dec 2026), with ScriptedLlm only:
 * 1. "Recommendation given" derived from what happened (a recommendation in stage "understand" the model did not
 *    mark; a quote), and a card step already taken listed as taken, not as an option.
 * 2. The held exception quote's result as data (price_includes_exception false), and the money rules up front.
 * 3. What the model read (per-turn context and each result's V2 view) stored for the test lab's trace.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { leadEvents, toolCalls, users } from "@/db/schema";
import { ensureDraftVersion, saveDraftPlaybook } from "@/lib/agent/service";
import { startTestLabChat } from "@/lib/chat/start";
import { HIDDEN_LEAD_EVENTS } from "@/lib/leads/event-icons";
import { V2_VIEW_EVENT, v2ViewsOf } from "@/lib/agent/v2/trace";
import { createTestDb, type TestDb } from "../helpers/db";
import { deal, lastResults, runScenario, say, seedLeanAccount, use, type Scenario, type ScenarioRun } from "../helpers/agent-lean";

// The rollback seam: with `rollback` set, the switch behaves as with AGENT_PROMPT_V2_CHAT = false (every chat on the
// old prompt). Every chat runs V2 since 4 Dec 2026, so only the old-prompt check below sets it.
const sw = vi.hoisted(() => ({ rollback: false }));
vi.mock("@/lib/agent/v2/switch", async (importOriginal) => {
  const m = await importOriginal<typeof import("@/lib/agent/v2/switch")>();
  return { ...m, chatRunsPromptV2: (callTurn: boolean) => !sw.rollback && m.chatRunsPromptV2(callTurn) };
});

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let adminId: string;
let unmarked: ScenarioRun;
let plain: ScenarioRun;
let held: ScenarioRun;
let heldAcc: string;

const quoteArgs = (exception: string | null) => ({
  lines: [{ sku: "SNS-200", qty: 12 }, { sku: "GW-10", qty: 3 }, { sku: "PLAN-M", qty: 3 }], discount_percent: 0, offer: null, sites: 3,
  remove_auto_added: null, exception, headline: "Fridge alerts for 3 restaurants", assumed: null,
});

/** 29 Nov chat A: the recommendation in stage "understand", not marked done by the model. */
const UNMARKED: Scenario = {
  id: "unmarked",
  title: "Recommendation not marked",
  turns: [
    {
      buyer: "We run 2 bars and check the fridges by hand each morning.",
      rounds: (v2) => [
        () => ({ content: [use("um-1a", "update_deal_state", deal(v2, { updates: [{ key: "sites", value: "2", provenance: "buyer" }], asked: ["business_type"] }))] }),
        () => ({ content: [say("A morning check misses nights and weekends. For 2 bars, one gateway (GW-10) per bar and a fridge sensor for each fridge. What kind of bars are they?")] }),
      ],
    },
    { buyer: "Cocktail bars, 2 fridges each.", rounds: () => [() => ({ content: [say("Thanks. Does that set sound right?")] })] },
  ],
};

/** The same first turn, but the reply only asks: no product named, nothing given. */
const PLAIN: Scenario = {
  id: "plain",
  title: "A question only",
  turns: [
    {
      buyer: "We run 2 bars and check the fridges by hand each morning.",
      rounds: (v2) => [
        () => ({ content: [use("pl-1a", "update_deal_state", deal(v2, { updates: [{ key: "sites", value: "2", provenance: "buyer" }], asked: ["business_type"] }))] }),
        () => ({ content: [say("Got it, two bars checked by hand. What kind of bars are they?")] }),
      ],
    },
    { buyer: "Cocktail bars.", rounds: () => [() => ({ content: [say("Thanks.")] })] },
  ],
};

/** 29 Nov chat D: a quote held for an approved exception, then a price objection and a request for a better price. */
const HELD: Scenario = {
  id: "held",
  title: "Held exception quote",
  turns: [
    {
      buyer: "We run 3 restaurants with 4 fridges each. Sounds right, send me a quote.",
      rounds: (v2) => [
        () => ({ content: [use("hd-1a", "update_deal_state", deal(v2, { updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }, { key: "sites", value: "3", provenance: "buyer" }], recommendation_confirmed: true })), use("hd-1b", "create_quote", quoteArgs("EX-1"))] }),
        () => ({ content: [say("I've asked the team to apply free installation; they will confirm the updated price.")] }),
      ],
    },
    {
      buyer: "That's too expensive for us.",
      rounds: (v2) => [
        () => ({ content: [use("hd-2a", "update_deal_state", deal(v2, { objection: { play: "too_expensive", buyer_words: "too expensive for us", step: 1, attempt: false, status: "open" } }))] }),
        () => ({ content: [say("I hear you. Is it more than you planned to spend, or are you comparing it with another offer?")] }),
      ],
    },
    { buyer: "Can you do better on the price?", rounds: () => [() => ({ content: [say("The team is checking the price now.")] })] },
  ],
};

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [{ id: adminId }] = await db.insert(users).values({ clerkId: "lean-fix", email: "lean-fix@x.test", firstName: "Sa", role: "super_admin" }).returning();
  const v2Chat = (acc: string) => async () => (await startTestLabChat(db, acc, adminId, { language: "en" }))!;
  const a = await seedLeanAccount(db, adminId, "Fixunmarked");
  unmarked = await runScenario(db, a, UNMARKED, true, v2Chat(a));
  plain = await runScenario(db, a, PLAIN, true, v2Chat(a));
  heldAcc = await seedLeanAccount(db, adminId, "Fixheld");
  const draft = await ensureDraftVersion(db, heldAcc);
  await saveDraftPlaybook(db, heldAcc, { ...draft.playbook, exceptions: [{ id: "EX-1", text: "Free installation from 3 sites.", approvedAt: "2026-11-20T10:00:00Z", approvedBy: null }] });
  held = await runScenario(db, heldAcc, HELD, true, v2Chat(heldAcc));
});
afterAll(async () => t.close());

const req = (r: ScenarioRun, turn: number, round: number) => r.turns[turn - 1].requests[round - 1];

describe("fix 1: done flags derived from what happened", () => {
  it("every turn replies", () => {
    for (const r of [unmarked, plain, held]) expect(r.turns.map((x) => x.status).every((s) => s === "replied")).toBe(true);
  });

  it("a recommendation the model did not mark shows as given next turn (it named the products in stage Understand)", () => {
    expect(req(unmarked, 1, 1).system[1]).toContain("## Stage now: 2 Understand");
    expect(req(unmarked, 1, 1).system[1]).toContain("- Recommendation given: no");
    const ctx = req(unmarked, 2, 1).system[1];
    expect(ctx).toContain("- Recommendation given: yes");
    expect(ctx).toContain("Your recommendation is in the chat");
  });

  it("a reply that names no product is not a recommendation", () => {
    expect(req(plain, 2, 1).system[1]).toContain("- Recommendation given: no");
  });

  it("a quote counts as made, and the recommendation as given", () => {
    const ctx = req(held, 2, 1).system[1];
    expect(ctx).toMatch(/- Quote made: yes \(T-\d+\)/);
    expect(ctx).toContain("- Recommendation given: yes");
    expect(req(held, 1, 1).system[1]).toContain("- Quote made: no");
  });

  it("the card step already taken shows as taken, not as an option with a \"when\" (29 Nov: the same question twice)", () => {
    const ctx = req(held, 3, 1).system[1];
    const card = JSON.parse(ctx.split("## Open objection\n")[1].split("\n")[0]) as { steps: { step: number; when: string }[]; taken: { step: number; move: string }[] };
    expect(card.taken.map((s) => s.step)).toEqual([1]);
    expect(card.steps.map((s) => s.step)).not.toContain(1);
    expect(ctx).not.toContain("First reply, while it is not clear which kind of price concern it is.");
  });
});

describe("fix 2: the held exception and the money rules", () => {
  it("the held create_quote result states the facts as data", () => {
    const [, quote] = lastResults(req(held, 1, 2));
    expect(quote).toMatchObject({ status: "awaiting_seller_approval", prices_final: false, price_includes_exception: false, waits_for: "seller approval" });
    expect(quote).not.toHaveProperty("message");
    expect(quote).not.toHaveProperty("exception");
  });

  it("the stable prompt has the exception and plain-name rules up front", () => {
    const stable = req(held, 1, 1).system[0];
    // Chat lean (4 Dec 2026): the held exception said once, in the exceptions line; plain names with the products list.
    expect(stable).toContain("A quote with one (create_quote exception) waits for the seller's approval: never say the price already includes it; the team confirms the updated price.");
    expect(stable).toContain("Products by their plain names (plain_name, value from the lookups, \"Products in plain words\"), never by SKU or product code:");
  });
});

describe("fix 3: what the model read, stored for the trace", () => {
  it("one hidden event per V2 reply: the per-turn context and each result exactly as sent", async () => {
    const views = await v2ViewsOf(db, heldAcc, { id: held.conversationId, leadId: held.leadId });
    expect(views.size).toBe(3);
    const calls = await db.select().from(toolCalls).where(and(eq(toolCalls.conversationId, held.conversationId), eq(toolCalls.name, "create_quote")));
    const view = views.get(calls[0].messageId!)!;
    expect(view.context).toBe(req(held, 1, 1).system[1]);
    expect(view.results.map((r) => [r.sequence, r.name])).toEqual([[1, "update_deal_state"], [2, "create_quote"]]);
    // Exactly what the model got in the next round's request.
    expect(view.results.map((r) => r.view)).toEqual(lastResults(req(held, 1, 2)));
    // The stored row keeps today's result.
    expect(calls[0].result.message).toContain("The seller must approve this quote because it uses an exception.");
    expect(HIDDEN_LEAD_EVENTS).toContain(V2_VIEW_EVENT);
  });

  it("not for another conversation, and nothing for a chat on the old prompt (the rollback)", async () => {
    expect((await v2ViewsOf(db, heldAcc, { id: crypto.randomUUID(), leadId: held.leadId })).size).toBe(0);
    const acc = await seedLeanAccount(db, adminId, "Fixoff");
    sw.rollback = true;
    const off = await runScenario(db, acc, PLAIN, false, async () => (await startTestLabChat(db, acc, adminId, { language: "en" }))!).finally(() => { sw.rollback = false; });
    expect(await db.select().from(leadEvents).where(and(eq(leadEvents.leadId, off.leadId), eq(leadEvents.type, V2_VIEW_EVENT)))).toHaveLength(0);
  });
});
