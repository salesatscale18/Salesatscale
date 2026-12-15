/**
 * Calls read offers as before (Voice, 15 Dec 2026): offerOpen reads a card's offer move only on a V2 chat turn
 * (ToolContext chatOfferMoves). On a call's tool context, a saved card WITH acts (a "Too expensive" card with no offer
 * move; another objection's card with an offer move) gives exactly the check_offer and create_quote Rule C results of
 * the same card saved without acts, which are main's (the gate dump of the offer-move proof), in every objection state.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { toolCalls, users, type Playbook } from "@/db/schema";
import { ensureDraftVersion, saveDraftPlaybook, startTestConversation } from "@/lib/agent/service";
import { runTool, type ToolContext, type ToolResult, type TurnMemo } from "@/lib/agent/tools";
import { createTestDb, type TestDb } from "../helpers/db";
import { seedLeanAccount } from "../helpers/agent-lean";

const C = (over: Record<string, unknown>) => ({ when: "w", do: ["Make the offer check_offer returns.", "Ask what they compare it with.", "Set the price against a spoiled cold room."], example: "e", notThis: "n", ...over });
const OBJS: Record<string, [string, string][]> = {
  none: [], te_open: [["too_expensive", "open"]], te_settled: [["too_expensive", "settled"]], te_dropped: [["too_expensive", "dropped"]],
  ntt_open: [["need_to_think", "open"]], comp_open: [["competitor", "open"]], ntt_settled_te_open: [["need_to_think", "settled"], ["too_expensive", "open"]],
};
const SET = [{ sku: "SNS-200", qty: 6 }, { sku: "GW-10", qty: 2 }, { sku: "PLAN-M", qty: 2 }];
const q = (more: Record<string, unknown> = {}) => ({ lines: SET, discount_percent: 0, offer: null, sites: 2, remove_auto_added: null, exception: null, headline: null, assumed: null, ...more });
const view = (r: ToolResult) => JSON.stringify({ outcome: r.outcome, rule: r.rule ?? null, result: r.result })
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>").replace(/\d{4}-\d{2}-\d{2}(T[\d:.]+Z)?/g, "<date>").replace(/OF-[A-Za-z0-9]+/g, "OF-x").replace(/[QT]-\d+/g, "Q-n");

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: string;
let n = 0;
beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [{ id: admin }] = await db.insert(users).values({ clerkId: "omc", email: "omc@x.test", role: "super_admin" }).returning();
});
afterAll(async () => t.close());

/** check_offer and create_quote (a discount without an offer id) per objection state, on a call's context or a V2 chat's. */
async function gate(plays: Playbook["plays"], chat: boolean): Promise<Record<string, string>> {
  const acc = await seedLeanAccount(db, admin, `Omc${String.fromCharCode(97 + n++)}`);
  const d = await ensureDraftVersion(db, acc);
  await saveDraftPlaybook(db, acc, { ...d.playbook, plays });
  const playbook = (await ensureDraftVersion(db, acc)).playbook;
  const out: Record<string, string> = {};
  for (const [on, objs] of Object.entries(OBJS)) {
    const c = (await startTestConversation(db, acc, admin, { language: "en" }))!;
    let seq = 0;
    const call = async (name: string, input: Record<string, unknown>) => {
      const ctx: ToolContext = { db, accountId: acc, conversationId: c.conversationId, leadId: c.leadId, playbook, currency: "ILS", callId: `c-${++n}-${seq}`, language: "en", memo: {} as TurnMemo, ...(chat ? { chatOfferMoves: true } : {}) };
      const r = await runTool(name, input, ctx);
      await db.insert(toolCalls).values({ accountId: acc, conversationId: c.conversationId, sequence: ++seq, name, input, result: r.result, outcome: r.outcome, rule: r.rule ?? null });
      return r;
    };
    await call("update_deal_state", { updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }, { key: "sites", value: "2", provenance: "buyer" }], next_step: null, objection: null, recommendation_confirmed: true, price_asked: null, asked: null });
    const ref = String((await call("create_quote", q())).result.quote ?? "").split(" ")[0];
    for (const [play, status] of objs) {
      const o = (st: string) => ({ updates: [], next_step: null, objection: { play, buyer_words: "w", step: null, attempt: false, status: st }, recommendation_confirmed: null, price_asked: null, asked: null });
      await call("update_deal_state", o("open"));
      if (status !== "open") await call("update_deal_state", o(status));
    }
    out[`${on} check_offer`] = view(await call("check_offer", { quote: ref, reason: "next", lines: null, sites: null }));
    out[`${on} create_quote`] = view(await call("create_quote", q({ discount_percent: 3 })));
  }
  return out;
}
const outcomes = (g: Record<string, string>) => Object.fromEntries(Object.entries(g).map(([k, v]) => [k, (JSON.parse(v) as { outcome: string; rule: string | null }).rule ?? "ok"]));

describe("a call's tool context reads offers as before, whatever the company saved", () => {
  it("a \"Too expensive\" card saved with no offer move: the results of the same card saved before offer moves", async () => {
    const withActs = await gate({ too_expensive: { own: C({ acts: [null, null, null] }) } } as never, false);
    const legacy = await gate({ too_expensive: { own: C({}) } } as never, false);
    expect(Object.keys(withActs)).toHaveLength(14);
    expect(withActs).toEqual(legacy);
    expect(outcomes(withActs)["te_open check_offer"]).toBe("ok");
    // On a V2 chat the card decides: refused.
    const chat = await gate({ too_expensive: { own: C({ acts: [null, null, null] }) } } as never, true);
    expect(outcomes(chat)["te_open check_offer"]).toBe("No price objection recorded");
  });
  it("another objection's card with an offer move: the results of the same card without acts", async () => {
    const withActs = await gate({ need_to_think: { own: C({ acts: [null, { kind: "offer" }, null] }) } } as never, false);
    const legacy = await gate({ need_to_think: { own: C({}) } } as never, false);
    expect(withActs).toEqual(legacy);
    expect(outcomes(withActs)["ntt_open check_offer"]).toBe("No price objection recorded");
    const chat = await gate({ need_to_think: { own: C({ acts: [null, { kind: "offer" }, null] }) } } as never, true);
    expect(outcomes(chat)["ntt_open check_offer"]).toBe("ok");
  });
});
