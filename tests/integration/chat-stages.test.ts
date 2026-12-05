/**
 * Stage definitions in a V2 chat (plan step 6, chat side): the playbook's `stages` survives every save path, and a
 * turn's stage block shows a company's title, goal and questions. A stored skip is ignored. Without
 * `stages` the chat is unchanged (the chat benchmark holds the byte-for-byte proof). ScriptedLlm only: no paid call.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { users } from "@/db/schema";
import { ensureDraftVersion, saveDraftPlaybook } from "@/lib/agent/service";
import { savePlaybookChange, savePlaybookForm, savePlayForm } from "@/lib/agent/playbook-save";
import type { StageOverrides } from "@/lib/sales-core";
import { createTestDb, type TestDb } from "../helpers/db";
import { deal, say, use } from "../helpers/agent-lean";
import { runChatBenchmark, seedChatBenchAccount, type ChatBenchScenario } from "../helpers/chat-benchmark";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let userId: string;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  const [u] = await db.insert(users).values({ clerkId: "c_chat_stages", email: "chat-stages@platform.test", role: "super_admin" }).returning();
  userId = u.id;
}, 60_000);
afterAll(async () => t?.close());

const draftOf = (acc: string) => ensureDraftVersion(db, acc);
const storedStages = async (acc: string) => ((await draftOf(acc)).playbook as { stages?: unknown }).stages;
/** Stores `stages` on the draft as a whole write (no editor writes them yet). */
const setStages = async (acc: string, stages: StageOverrides | undefined) => {
  const { stages: _old, ...rest } = (await draftOf(acc)).playbook as { stages?: unknown };
  void _old;
  await saveDraftPlaybook(db, acc, (stages ? { ...rest, stages } : rest) as Parameters<typeof saveDraftPlaybook>[2]);
};

describe("stages on the playbook: every save path keeps them", () => {
  it("the editor's form, a row change, a play and a whole write", async () => {
    const acc = await seedChatBenchAccount(db, userId, "Stagesave");
    const stages: StageOverrides = { recommend: { goal: "Suggest one set." }, understand: { title: "Discover", questions: ["Which brand?"] } };
    await setStages(acc, stages);
    const pb = (await draftOf(acc)).playbook;
    const form: [string, string][] = [
      ["agentName", pb.agentName], ["goal", pb.goal], ["tone", "Warm and short."], ["maxDiscount", "7"],
      ["offerMeetingWhen", pb.offerMeetingWhen], ["handOffWhen", pb.handOffWhen], ["orderForm", "on"],
      ...pb.fields.flatMap((f, i) => [[`field.${i}.key`, f.key], [`field.${i}.label`, f.label], [`field.${i}.stage`, f.stage]] as [string, string][]),
    ];
    expect(await savePlaybookForm(db, acc, form)).toEqual({ ok: true });
    expect(await storedStages(acc)).toEqual(stages);
    expect(await savePlaybookChange(db, acc, { kind: "set", values: { tone: "Friendly." } })).toEqual({ ok: true });
    expect(await storedStages(acc)).toEqual(stages);
    expect(await savePlayForm(db, acc, "competitor", [["play.competitor.fact.0.text", "We log every 5 minutes."]])).toEqual({ ok: true });
    expect(await storedStages(acc)).toEqual(stages);
  });
});

/** One turn: the buyer gives both fields; the agent saves them, looks the products up, and replies. */
const FIRST_TURN: ChatBenchScenario = {
  id: "stages",
  title: "Needs given, products looked up",
  turns: [
    {
      buyer: "We run 2 restaurant kitchens with 6 fridges and want alerts when one gets warm.",
      rounds: [
        () => ({ content: [use("s-1a", "update_deal_state", deal(true, { updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }, { key: "sites", value: "2", provenance: "buyer" }] })), use("s-1b", "search_catalog", { query: "sensor" })] }),
        () => ({ content: [say("A fridge sensor in each fridge with a gateway per kitchen would do it.")] }),
      ],
    },
  ],
};

describe("the V2 chat turn reads the version's stages", () => {
  let acc: string;
  beforeAll(async () => {
    acc = await seedChatBenchAccount(db, userId, "Stageschat");
  });

  const run = async () => {
    const r = await runChatBenchmark(db, acc, userId, FIRST_TURN);
    const stage = (r.record.turns[0]!.results.find((x) => x.tool === "update_deal_state")!.result as { stage: string }).stage;
    return { r, context: r.requests[0]![0]!.system[1]!, stage };
  };

  it("a renamed title, a goal and questions appear in the turn's stage block and update_deal_state's", async () => {
    const today = await run();
    expect(today.context.startsWith("## Stage now: 2 Understand\n")).toBe(true);
    await setStages(acc, { understand: { title: "Discover", goal: "Learn what they run.", questions: ["Which brand of fridges do you use?"] } });
    const { context, stage } = await run();
    for (const block of [context, stage]) {
      const lines = block.split("\n");
      expect(lines[0]).toBe("## Stage now: 2 Discover");
      expect(lines[1]).toBe("Goal of this stage: Learn what they run.");
      const moves = lines.findIndex((l) => l.startsWith("Moves on when:"));
      expect(lines[moves - 1]).toContain('"Which brand of fridges do you use?"');
    }
    await setStages(acc, undefined);
  });

  it("stored skips (no editor writes them; an older draft might hold one) are ignored: the same chat, byte for byte", async () => {
    const today = await run();
    await setStages(acc, { open: { skip: true }, understand: { skip: true }, recommend: { skip: true } } as unknown as StageOverrides);
    expect((await run()).r.record).toEqual(today.r.record);
    await setStages(acc, undefined);
  });
});
