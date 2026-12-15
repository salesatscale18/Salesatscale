/**
 * Steps manager WP4: what the chat runs after a question is moved through the step editor's save
 * (saveDraftStepQuestion). Scripted V2 test-lab chats through the REAL chat turn and tools, on the chat benchmark's
 * catalog (ScriptedLlm only: no paid call), as tests/integration/flow-edit-chat.test.ts does for saveDraftSteps.
 *
 * "Number of sites" (needed for the quote) is moved from Understand to Recommend, and Recommend is switched off:
 * - after the opener the per-turn context's stage block lists Understand's own question only (N1, the owner's words),
 *   not the quote's list;
 * - once Understand's own question is answered, the step ends (its own count) and the Quote step asks the moved fact:
 *   "Missing for the quote" in update_deal_state's stage, and create_quote refuses while it was never asked (the quote's
 *   gate by the field's role, wherever the question lives).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { users } from "@/db/schema";
import { ensureDraftVersion } from "@/lib/agent/service";
import { saveDraftStepQuestion, saveDraftSteps } from "@/lib/agent/playbook-save";
import { createTestDb, type TestDb } from "../helpers/db";
import { deal, say, use } from "../helpers/agent-lean";
import { runChatBenchmark, seedChatBenchAccount, type ChatBenchRun, type ChatBenchScenario } from "../helpers/chat-benchmark";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let userId: string;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  const [u] = await db.insert(users).values({ clerkId: "c_step_questions_chat", email: "step-questions-chat@platform.test", role: "super_admin" }).returning();
  userId = u.id;
}, 60_000);
afterAll(async () => t?.close());

const SET = [{ sku: "SNS-200", qty: 6 }, { sku: "GW-10", qty: 2 }, { sku: "PLAN-M", qty: 2 }];
const QUOTE = { lines: SET, discount_percent: 0, offer: null, sites: 2, remove_auto_added: null, exception: null, headline: "Fridge monitoring", assumed: null };
const header = (text: string) => text.split("\n").find((l) => l.startsWith("## Stage now: ")) ?? "";
const context = (r: ChatBenchRun, turn: number) => r.requests[turn]![0]!.system[1]!;
const result = (r: ChatBenchRun, turn: number, tool: string) => r.record.turns[turn]!.results.find((x) => x.tool === tool)!.result as Record<string, unknown>;

const scenario: ChatBenchScenario = {
  id: "step-questions-moved",
  title: "moved",
  turns: [
    {
      buyer: "Hi, we need fridge alerts.",
      rounds: [
        () => ({ content: [use("sq-1a", "update_deal_state", deal(true, { asked: ["business_type"] }))] }),
        () => ({ content: [say("Happy to help. What kind of business do you run?")] }),
      ],
    },
    {
      buyer: "A restaurant.",
      rounds: [
        () => ({ content: [use("sq-2a", "update_deal_state", deal(true, { updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }] }))] }),
        () => ({ content: [use("sq-2b", "create_quote", QUOTE)] }),
        () => ({ content: [say("How many sites do you have?")] }),
      ],
    },
  ],
};

describe("a question moved to a step that is off: the chat runs it", () => {
  let r: ChatBenchRun;
  beforeAll(async () => {
    const acc = await seedChatBenchAccount(db, userId, "Stepquestions");
    expect(await saveDraftStepQuestion(db, acc, { op: "move", step: "understand", ref: { field: "sites" }, to: "recommend" })).toMatchObject({ ok: true });
    expect(await saveDraftSteps(db, acc, { step: "recommend", on: false })).toMatchObject({ ok: true });
    const p = (await ensureDraftVersion(db, acc)).playbook;
    expect(p.fields.find((f) => f.key === "sites")!.step).toBe("recommend");
    r = await runChatBenchmark(db, acc, userId, scenario);
    for (const turn of r.record.turns) expect(turn.status).toBe("replied");
  }, 120_000);

  it("after the opener: Understand lists only its own question (N1)", () => {
    const ctx = context(r, 0);
    expect(header(ctx)).toBe("## Stage now: 2 Understand");
    expect(ctx).toContain("\nTo find out in this stage: not asked yet: Business type.\n");
    expect(ctx).not.toContain("Missing for the quote:");
  });

  it("Understand's own question answered: the Quote step asks the moved fact, and the quote waits for it", () => {
    const stage = String(result(r, 1, "update_deal_state").stage);
    expect(header(stage)).toBe("## Stage now: 3 Quote and close");
    expect(stage).toContain("\nMissing for the quote: not asked yet: Number of sites.\n");
    const quote = result(r, 1, "create_quote");
    expect(JSON.stringify(quote)).toContain("Number of sites");
    expect(quote).toMatchObject({ not_asked_yet: ["Number of sites"] });
  });
});
