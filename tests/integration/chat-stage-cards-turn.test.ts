/**
 * Cards on demand D (owner, 12 Dec 2026) in a V2 chat turn: the company's "Finding the real need" / "Fitting the
 * solution" lines come in the per-turn stage block of their step; update_deal_state results of the same turn print a
 * card only when it was not given yet in the turn (nothing repeats); the trace records the cards given. A company that
 * wrote nothing for these plays reads the same result. Scripted model (ScriptedLlm): no paid call.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { toolCalls, users, type PlayCard, type Playbook, type User } from "@/db/schema";
import { parseCreateAccount } from "@/lib/accounts/rules";
import { createAccount } from "@/lib/accounts/service";
import { ScriptedLlm, type Block, type LlmRequest } from "@/lib/agent/llm";
import { ensureDraftVersion, saveDraftPlaybook, startTestConversation } from "@/lib/agent/service";
import { runBuyerTurn } from "@/lib/agent/turn";
import { createTestDb, type TestDb } from "../helpers/db";
import { seedCatalog, seedPricing } from "../helpers/pricing";

const say = (text: string) => () => ({ content: [{ type: "text", text } as Block] });
const use = (id: string, name: string, input: unknown) => () => ({ content: [{ type: "tool_use", id, name, input } as Block] });
const save = (id: string, updates: unknown[]) => use(id, "update_deal_state", { updates, next_step: null, objection: null, recommendation_confirmed: null, price_asked: null, asked: null });
const view = (req: LlmRequest): Record<string, unknown> => {
  const b = (req.messages.at(-1)!.content as { type: string; content?: unknown }[]).find((x) => x.type === "tool_result");
  return JSON.parse(String(b?.content)) as Record<string, unknown>;
};

const FIT_OWN: PlayCard = {
  when: "You know which sensors they need.",
  do: ["Name the smallest set that covers every fridge.", "Ask if they want it installed."],
  example: "Six sensors cover your kitchen.",
  notThis: "Take the premium pack, just in case.",
};
const PLAYS: Playbook["plays"] = { need: { facts: [{ text: "Most kitchens have 1 sensor per fridge." }] }, fit: { own: FIT_OWN } };
const NEED_HEAD = "- Finding the real need: You do not yet know enough to recommend one set.";
const FIT_HEAD = "- Fitting the solution: You know enough to recommend.";

describe("sale cards at their step (V2 chat turn)", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let me: User;
  let n = 0;

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    [me] = await db.insert(users).values({ clerkId: "u", email: "d@p.test", role: "super_admin" }).returning();
  });
  afterAll(async () => t.close());

  const account = async (plays: Playbook["plays"]) => {
    n++;
    const p = parseCreateAccount({ tradeName: `Cards${n}`, market: "IL", languages: ["en"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: `cards${n}@x.test` });
    if (!p.ok) throw new Error();
    const acc = (await createAccount(db, { userId: me.id, actingAs: false }, p.value)).account.id;
    await seedCatalog(db, acc, [{ sku: "SNS-200", name: "Wireless fridge sensor", unit: "device" }]);
    await seedPricing(db, acc, [{ sku: "SNS-200", oneTime: 59_000 }], { pricesIncludeTax: false, taxRateBp: 1800, userId: me.id });
    const d = await ensureDraftVersion(db, acc);
    await saveDraftPlaybook(db, acc, { ...d.playbook, fields: [{ key: "fridges", label: "Number of fridges", stage: "before_quote" }], plays });
    const c = (await startTestConversation(db, acc, me.id, { language: "en" }))!;
    return { acc, c };
  };

  /** Turn 1 (Open: no card), turn 2 (Understand: the save records the fridges), turn 3 (Recommend). */
  const turns = async (acc: string, conversationId: string) => {
    const out: ScriptedLlm[] = [];
    for (const [i, text] of ["Hi, we run a restaurant.", "We have 4 fridges.", "OK."].entries()) {
      const llm = new ScriptedLlm([save(`s${i}`, i === 1 ? [{ key: "fridges", value: "4", provenance: "buyer" }] : []), say("Do you run one kitchen or more?")]);
      await runBuyerTurn(db, llm, { accountId: acc, conversationId, text });
      out.push(llm);
    }
    return out;
  };

  it("Open: no card; Understand: both in the per-turn block, not repeated in the save's stage; Recommend: fit only", async () => {
    const { acc, c } = await account(PLAYS);
    const [open, understand, recommend] = await turns(acc, c.conversationId);
    for (const llm of [open, understand, recommend]) {
      expect(llm.requests[0].system[0]).not.toContain(NEED_HEAD);
      expect(llm.requests[0].system[0]).not.toContain(FIT_HEAD);
    }
    expect(open.requests[0].system[1]).toContain("## Stage now: 1 Open");
    expect(open.requests[0].system[1]).not.toContain(NEED_HEAD);
    expect(String(view(open.requests[1]).stage)).not.toContain(NEED_HEAD);

    const context = understand.requests[0].system[1];
    expect(context).toContain("## Stage now: 2 Understand");
    expect(context).toContain(`${NEED_HEAD}\n  This seller's facts: Most kitchens have 1 sensor per fridge.\n${FIT_HEAD}\n  This seller's own card: When: You know which sensors they need.`);
    const stage = String(view(understand.requests[1]).stage);
    expect(stage).toContain("## Stage now: 2 Understand");
    expect(stage).not.toContain(NEED_HEAD);
    expect(stage).not.toContain(FIT_HEAD);

    expect(recommend.requests[0].system[1]).toContain("## Stage now: 3 Recommend");
    expect(recommend.requests[0].system[1]).toContain(FIT_HEAD);
    expect(recommend.requests[0].system[1]).not.toContain(NEED_HEAD);
    // The stored results never carry a card (the stage is a live extra).
    const rows = await db.select().from(toolCalls).where(and(eq(toolCalls.conversationId, c.conversationId), eq(toolCalls.name, "update_deal_state")));
    expect(JSON.stringify(rows.map((r) => r.result))).not.toContain("Finding the real need");
  });

  it("a company that wrote nothing for need or fit: no card line anywhere", async () => {
    const { acc, c } = await account({});
    for (const llm of await turns(acc, c.conversationId)) {
      expect(llm.requests[0].system[1]).not.toContain("Finding the real need");
      expect(llm.requests[0].system[1]).not.toContain("Fitting the solution");
      expect(String(view(llm.requests[1]).stage)).not.toContain("Fitting the solution");
    }
  });
});
