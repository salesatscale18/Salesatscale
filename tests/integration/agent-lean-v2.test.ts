/**
 * The lean chat agent (V2, lib/agent/v2/*) on the five measurement scenarios (tests/helpers/agent-lean.ts), with
 * ScriptedLlm only: the REQUEST the model would get at each step. Plus the switch: only a super admin's V2-marked
 * test-lab chat runs V2; a normal test chat, a buyer chat (even with a marker forced onto it) and a call turn do not.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { conversations, dealStates, leadEvents, leads, users } from "@/db/schema";
import type { LlmRequest } from "@/lib/agent/llm";
import { startTestLabChat } from "@/lib/chat/start";
import { AGENT_PROMPT_V2_CHAT, chatRunsPromptV2, markPromptV2, PROMPT_V2_EVENT } from "@/lib/agent/v2/switch";
import { createTestDb, type TestDb } from "../helpers/db";
import { allResults, lastResults, runScenario, SCENARIOS, seedLeanAccount, type ScenarioRun } from "../helpers/agent-lean";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: { id: string; role: string };
let seller: { id: string; role: string };
const runs = new Map<string, ScenarioRun>();
const accounts = new Map<string, string>();

const OLD_MARK = "## How the conversation runs";
const V2_MARK = "## Before you act";
const isV2 = (r: LlmRequest) => r.system[0].includes(V2_MARK) && !r.system[0].includes(OLD_MARK);
/** Every tool result content of a request, as text. */
const resultsText = (r: LlmRequest) => allResults(r).map((x) => JSON.stringify(x)).join("\n");

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  const [a] = await db.insert(users).values({ clerkId: "lean-v2", email: "lean-v2@x.test", firstName: "Sa", role: "super_admin" }).returning();
  const [s] = await db.insert(users).values({ clerkId: "lean-v2-s", email: "lean-v2-s@x.test", firstName: "Se", role: "user" }).returning();
  admin = { id: a.id, role: a.role };
  seller = { id: s.id, role: s.role };
  for (const sc of SCENARIOS) {
    const acc = await seedLeanAccount(db, admin.id, `Vtwo${sc.id.replace(/[^a-z]/g, "")}`);
    accounts.set(sc.id, acc);
    runs.set(sc.id, await runScenario(db, acc, sc, true, async () => (await startTestLabChat(db, acc, admin.id, { language: "en", promptV2By: admin }))!));
  }
});
afterAll(async () => t.close());

const run = (id: string) => runs.get(id)!;
const req = (id: string, turn: number, round: number) => run(id).turns[turn - 1].requests[round - 1];

describe("V2 on the five scenarios: the request at each step", () => {
  it("every turn replies, and every request is a V2 request", () => {
    for (const sc of SCENARIOS) {
      expect(run(sc.id).turns.map((x) => x.status)).toEqual(sc.turns.map(() => "replied"));
      for (const turn of run(sc.id).turns) for (const r of turn.requests) expect(isV2(r)).toBe(true);
    }
  });

  it("the tool list: update_deal_state takes done; the others keep today's schemas", () => {
    const tools = req("early-price", 1, 1).tools;
    const uds = tools.find((x) => x.name === "update_deal_state")!;
    const schema = uds.input_schema as { properties: Record<string, unknown>; required: string[] };
    expect(schema.properties.done).toBeTruthy();
    expect(schema.required).not.toContain("done"); // optional, not nullable: no union-typed parameter (API limit 16)
    expect(tools.map((x) => x.name)).toEqual(["search_catalog", "check_fit", "check_offer", "lookup_knowledge", "ask_team", "update_deal_state", "create_quote", "send_order_form", "check_payment", "record_opt_out", "schedule_follow_up", "request_callback", "hand_off_to_human"]);
  });

  it("no scripts in any tool result: no message, no 'Tell the buyer', no example sentences", () => {
    for (const sc of SCENARIOS) {
      for (const turn of run(sc.id).turns) {
        for (const r of turn.requests) {
          for (const res of allResults(r)) expect(Object.keys(res)).not.toContain("message");
          const text = resultsText(r);
          for (const bad of ["Tell the buyer", "Thank the buyer", "Add only the closing sentence", "Example:", "Not this:", "e.g. \\\"I've quoted", "Do not repeat the lines"]) expect(text).not.toContain(bad);
        }
      }
    }
  });

  it("price objection: the card arrives with the save, steps as options with when each fits and the buyer's words", () => {
    // Turn 3: the save's result (round 2's request) carries the card.
    const [saved] = lastResults(req("price-objection-offer", 3, 2));
    const card = saved.objection_card as { method: string; concern: string; buyer_words: string; steps: { step: number; move: string; when: string | null }[]; taken: { step: number; move: string }[]; price_offer: string; answers_left: number; do_now?: unknown };
    expect(card.concern).toBe("\"Too expensive\"");
    expect(card.buyer_words).toBe("too expensive for us");
    // The step this save takes (1) is listed as taken, without a "when"; the five still open keep theirs.
    expect(card.steps.map((s) => s.step)).toEqual([2, 3, 4, 5, 6]);
    expect(card.steps.every((s) => typeof s.when === "string" && s.when.length > 0)).toBe(true);
    expect(card.taken).toEqual([{ step: 1, move: expect.any(String) }]);
    expect(card.do_now).toBeUndefined();
    expect(card.method).toContain("buying signal ends the objection");
    expect(card.price_offer).toBe("check_offer is allowed on Q-1001");
    expect(card.answers_left).toBe(2);
    // The stage after the save: V2's block, with the open objection and what is done.
    expect(saved.stage).toContain("## Stage now: 5 Order form");
    expect(saved.stage).toContain("Open objection: \"Too expensive\"");
    expect(saved.stage).toContain("- Order form offered: yes; sent: no");
    // The next turn's per-turn context shows the same card (step 1 done) and the facts.
    const ctx = req("price-objection-offer", 4, 1).system[1];
    expect(ctx).toContain("## Open objection");
    expect(ctx).toContain("\"when\":\"Once you know which kind it is, or when the buyer only repeats that it is too expensive.\"");
    // The default card carries the shared order (lib/sales-core too_expensive_value_first), not the stable prompt.
    expect(ctx).toContain("\"order\":\"When the buyer says the price is too high: first find which kind of concern it is.");
    expect(ctx).toContain("## Facts of this conversation");
    expect(ctx).toContain("Q-1001 v1. Status: sent to the buyer.");
  });

  it("price objection: check_offer's offer is data (how to accept, after a no, beyond it), then the flag and the new quote", () => {
    const offer = lastResults(req("price-objection-offer", 4, 3)).find((r) => "offer" in r)!;
    const id = (offer.offer as { offer_id: string }).offer_id;
    expect(id).toMatch(/^OF-/);
    expect(offer).toMatchObject({ tried: "next", fits: true, accept_with: { offer: id }, if_declined: "check_offer next", beyond_this: "create_quote offer null goes to the seller for approval" });
    expect(offer).not.toHaveProperty("message");
    // Turn 5: "Price offer made" in the context; the new quote resets "order form offered" for it.
    expect(req("price-objection-offer", 5, 1).system[1]).toMatch(/- Price offer made: yes \(OF-[0-9a-f]+, offered\)/);
    const quote = lastResults(req("price-objection-offer", 5, 3)).find((r) => typeof r.quote === "string")!;
    expect(quote).toMatchObject({ status: "ready", buyer_sees: expect.stringContaining("quote card"), order_form_offered: false });
    expect(req("price-objection-offer", 6, 1).system[1]).toContain("- Order form offered: no; sent: no");
    // The order form result: data, no script.
    expect(run("price-objection-offer").turns[5].text).toMatch(/\n<?https?:\/\//);
  });

  it("\"think with my partner\": its card, then the step taken marked done next turn; the follow-up as data", () => {
    const [saved] = lastResults(req("think-partner", 3, 2));
    const card = saved.objection_card as { concern: string; steps: { when: string }[] };
    expect(card.concern).toContain("I need to think");
    expect(card.steps.map((s) => s.when)).toContain("Someone else decides.");
    // Next turn: step 1 shows as taken (no "when" left to fit again), not among the open steps.
    const ctx = req("think-partner", 4, 1).system[1];
    expect(ctx).toMatch(/"taken":\[\{"step":1,"move":"[^"]*"\}\]/);
    expect(ctx).not.toContain("First reply to the delay.");
    expect(ctx).toMatch(/"steps":\[\{"step":2,/);
    const [followUp] = lastResults(req("think-partner", 5, 2));
    expect(followUp).toMatchObject({ scheduled: true, buyer_gets: expect.stringContaining("text message") });
  });

  it("early price ask: price_asked opens prices, the stage block says so, and the stage detail is the current step only", () => {
    const first = req("early-price", 1, 1).system[1];
    expect(first).toContain("## Stage now: 2 Understand");
    expect(first).toContain("Prices: not yet");
    expect(first).not.toContain("4 Quote and close");
    const [saved, search] = lastResults(req("early-price", 1, 2));
    expect(saved.stage).toContain("Prices: allowed");
    expect(saved.stage).toContain("The buyer asked the price");
    // Before VAT (owner, 4 Dec 2026); the list's own price (including VAT 18%) only under the only-if-asked fact.
    expect((search.items as { one_time_price?: string }[])[0].one_time_price).toBe("₪500.00");
    expect(search.vat).toMatchObject({ list_prices_including_vat: { "SNS-200": { one_time_price: "₪590.00" } }, mention: "only if the buyer asks about VAT" });
  });

  it("quantity missing at the recommendation: the flag shows the recommendation is given; what is missing is state", () => {
    const ctx2 = req("quantity-missing", 2, 1).system[1];
    expect(ctx2).toContain("- Recommendation given: yes");
    expect(ctx2).toContain("Your recommendation is in the chat");
    expect(ctx2).toContain("Missing for the quote: not asked yet: Number of sites.");
    const [refused] = lastResults(req("quantity-missing", 2, 2)).filter((r) => r.refused);
    expect(refused).toMatchObject({ rule: "Before-quote fields missing", not_asked_yet: ["Number of sites"] });
    const ctx4 = req("quantity-missing", 4, 1).system[1];
    expect(ctx4).toContain("asked twice (quote with assumed, and say the assumption): Number of sites");
  });

  it("booking a call, then the order form: the booking card shows as done; the form result is data", () => {
    const [booking] = lastResults(req("booking-order-form", 3, 2));
    expect(booking).toEqual({ ok: true, booking_card_in_chat: true, call_with: "a member of our team" });
    expect(req("booking-order-form", 4, 1).system[1]).toContain("- Booking card in the chat: yes");
    const [form] = lastResults(req("booking-order-form", 4, 2));
    expect(form).toMatchObject({ ok: true, link_in_reply: expect.any(String), buyer_does_there: "company details, signature and payment" });
  });

  it("replayed history: earlier results are in their V2 view too", () => {
    const text = JSON.stringify(req("price-objection-offer", 6, 1).messages);
    expect(text).not.toContain("Add only the closing sentence");
    expect(text).not.toContain("Offer this in your own words");
    expect(text).not.toContain("## Stage now");
  });

  it("the stored tool calls keep today's results (trace, offers and figure check read them)", async () => {
    const { toolCalls } = await import("@/db/schema");
    const rows = await db.select().from(toolCalls).where(eq(toolCalls.conversationId, run("price-objection-offer").conversationId));
    const quote = rows.find((r) => r.name === "create_quote" && r.outcome === "ok")!;
    expect(quote.result.message).toBe("The quote message was sent to the buyer by the app. Do not repeat the lines or totals. Add only the closing sentence.");
  });
});

describe("the switch: only a super admin's V2 test chat runs V2", () => {
  it("is off for buyers", () => {
    expect(AGENT_PROMPT_V2_CHAT).toBe(false);
  });

  it("a normal test chat runs today's prompt", async () => {
    const acc = accounts.get("early-price")!;
    const r = await runScenario(db, acc, SCENARIOS.find((s) => s.id === "early-price")!, false, async () => (await startTestLabChat(db, acc, admin.id, { language: "en" }))!);
    for (const turn of r.turns) for (const q of turn.requests) {
      expect(q.system[0]).toContain(OLD_MARK);
      expect(q.system[0]).not.toContain(V2_MARK);
    }
  });

  it("a seller (not a super admin) cannot start a V2 chat", async () => {
    const acc = accounts.get("early-price")!;
    const c = (await startTestLabChat(db, acc, seller.id, { language: "en", promptV2By: seller }))!;
    expect(await db.select().from(leadEvents).where(and(eq(leadEvents.leadId, c.leadId), eq(leadEvents.type, PROMPT_V2_EVENT)))).toHaveLength(0);
    expect(await markPromptV2(db, acc, c.conversationId, seller)).toBe(false);
  });

  it("a buyer chat never runs V2, even with a marker on its lead", async () => {
    const acc = accounts.get("early-price")!;
    const sc = SCENARIOS.find((s) => s.id === "early-price")!;
    const r = await runScenario(db, acc, sc, true, async () => {
      const c = (await startTestLabChat(db, acc, admin.id, { language: "en", promptV2By: admin }))!;
      // Turned into a buyer's conversation (not a test chat, not a test lead), marker left in place.
      await db.update(conversations).set({ isTest: false, channel: "simulator" }).where(eq(conversations.id, c.conversationId));
      await db.update(leads).set({ isTest: false }).where(eq(leads.id, c.leadId));
      expect(await db.select().from(leadEvents).where(and(eq(leadEvents.leadId, c.leadId), eq(leadEvents.type, PROMPT_V2_EVENT)))).toHaveLength(1);
      // The marker cannot be written on it either.
      expect(await markPromptV2(db, acc, c.conversationId, admin)).toBe(false);
      return c;
    });
    for (const turn of r.turns) for (const q of turn.requests) expect(q.system[0]).toContain(OLD_MARK);
    void dealStates;
  });

  it("never a call turn, and never another conversation of the same lead", async () => {
    const acc = accounts.get("early-price")!;
    const c = (await startTestLabChat(db, acc, admin.id, { language: "en", promptV2By: admin }))!;
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, c.conversationId));
    const lead = { isTest: true };
    expect(await chatRunsPromptV2(db, acc, conv, lead, false)).toBe(true);
    expect(await chatRunsPromptV2(db, acc, conv, lead, true)).toBe(false);
    expect(await chatRunsPromptV2(db, acc, { ...conv, id: crypto.randomUUID() }, lead, false)).toBe(false);
    // Another account's view of it: no marker there.
    expect(await chatRunsPromptV2(db, accounts.get("think-partner")!, conv, lead, false)).toBe(false);
  });
});
