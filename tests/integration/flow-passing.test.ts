/**
 * Flow engine phase 2, push 1, risk E1.1: a caller that builds its own playbook object would lose the flow, and chat,
 * calls and the Leads list would then disagree. This test replaces `resolveFlow` (vi.mock) with one that returns a
 * hand-built five-step flow (Recommend off) for a test-only marker in
 * `playbook.flow`, and the default for anything else. Each MVP caller of deriveStage / stageBlockV2 is then given the
 * marked playbook and must show that flow's step: the facts "nothing missing, one question asked" are "3 Recommend" in
 * the default flow and "3 Quote and close" in the five-step one. This proves the playbook reaches deriveStage whole.
 * ScriptedLlm only: no paid call. No agent wording changes: the default (no marker) is checked next to each.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { users, type DealFieldValue, type Playbook } from "@/db/schema";

vi.mock("@/lib/sales-core/flow", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/sales-core/flow")>();
  const five = { ...orig.DEFAULT_FLOW, steps: orig.DEFAULT_FLOW.steps.map((s) => (s.id === "recommend" ? { ...s, on: false } : s)) };
  const marked = (stored: unknown) => typeof stored === "object" && stored !== null && (stored as { test?: unknown }).test === "five";
  return { ...orig, resolveFlow: vi.fn((stored: unknown) => (marked(stored) ? five : orig.resolveFlow(stored))) };
});

import { deriveStage, NO_STAGE_FACTS } from "@/lib/agent/core/stage";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { turnContext } from "@/lib/agent/prompt";
import { turnContextV2 } from "@/lib/agent/v2/prompt";
import { stageBlockV2, NO_DONE } from "@/lib/agent/v2/stage";
import { stageView, leadStage, leadStages } from "@/lib/leads/stage";
import { runTool } from "@/lib/agent/tools";
import { ensureDraftVersion, readDealState, saveDraftPlaybook } from "@/lib/agent/service";
import { createTestDb, type TestDb } from "../helpers/db";
import { deal, say, use } from "../helpers/agent-lean";
import { runChatBenchmark, seedChatBenchAccount, type ChatBenchScenario } from "../helpers/chat-benchmark";

const MARK = { test: "five" };
const val = (value: string): DealFieldValue => ({ value, provenance: "buyer", updatedAt: "2026-12-01T00:00:00Z" });
/** Nothing missing for the quote, one question asked, the agent spoke twice: Understand is done. */
const FIELDS = { business_type: val("Restaurant"), sites: val("2"), _asked_sites: val("1") };
const header = (text: string) => text.split("\n").find((l) => l.startsWith("## Stage now: ")) ?? "";

describe("the playbook reaches deriveStage whole (pure callers)", () => {
  const base = defaultPlaybook("Acme", 700);
  const marked = { ...base, flow: MARK } as unknown as Playbook;

  it("deriveStage itself: the step and the header follow the flow", () => {
    const input = { ...NO_STAGE_FACTS, fields: FIELDS, objections: null, agentMessages: 2 };
    const def = deriveStage({ ...input, playbook: base });
    const five = deriveStage({ ...input, playbook: marked });
    expect(def.step).toEqual({ id: "recommend", kind: "recommend", number: 3, label: "3 Recommend" });
    // Reached with no confirmation and no price question: the "questions done" text variant (push 2b).
    expect(five.step).toEqual({ id: "quote_close", kind: "quote_close", number: 3, label: "3 Quote and close", variant: "questions_done" });
    expect(header(def.instruction)).toBe("## Stage now: 3 Recommend");
    expect(header(five.instruction)).toBe("## Stage now: 3 Quote and close");
    // A later step keeps its kind and gets its new number.
    const form = deriveStage({ ...input, quote: "ready", playbook: marked });
    expect(form.step).toEqual({ id: "order_form", kind: "order_form", number: 4, label: "4 Order form" });
    expect(header(form.instruction)).toBe("## Stage now: 4 Order form");
  });

  it("lib/agent/prompt.ts turnContext (the old chat prompt and calls)", () => {
    const d = { fields: FIELDS, objections: [], nextStep: null };
    expect(header(turnContext(base, d, { agentMessages: 2 }))).toBe("## Stage now: 3 Recommend");
    expect(header(turnContext(marked, d, { agentMessages: 2 }))).toBe("## Stage now: 3 Quote and close");
  });

  it("lib/agent/v2/prompt.ts turnContextV2 and lib/agent/v2/stage.ts stageBlockV2 (V2 chat)", () => {
    const d = { fields: FIELDS, objections: [], nextStep: null };
    expect(header(turnContextV2(base, d, { agentMessages: 2 }))).toBe("## Stage now: 3 Recommend");
    expect(header(turnContextV2(marked, d, { agentMessages: 2 }))).toBe("## Stage now: 3 Quote and close");
    const input = { ...NO_STAGE_FACTS, fields: FIELDS, objections: null, agentMessages: 2, done: NO_DONE };
    expect(header(stageBlockV2({ ...input, playbook: marked }).block)).toBe("## Stage now: 3 Quote and close");
  });

  it("lib/leads/stage.ts stageView (the Leads list)", () => {
    const i = { facts: NO_STAGE_FACTS, deal: { fields: FIELDS, objections: [] }, agentMessages: 2, conversationStatus: "open" };
    expect(stageView({ ...i, playbook: base }).stage).toBe("recommend");
    expect(stageView({ ...i, playbook: marked }).stage).toBe("quote_close");
  });
});

describe("the playbook reaches deriveStage whole (stored on a version: V2 chat turn, tools, Leads)", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let userId: string;

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    const [u] = await db.insert(users).values({ clerkId: "c_flow_passing", email: "flow-passing@platform.test", role: "super_admin" }).returning();
    userId = u.id;
  }, 60_000);
  afterAll(async () => t?.close());

  /** Turn 1: a greeting. Turn 2: both fields and the question asked are saved. Turn 3: a reply. */
  const SCENARIO: ChatBenchScenario = {
    id: "flow-passing",
    title: "Needs given after one exchange",
    turns: [
      { buyer: "Hi, we need fridge alerts.", rounds: [() => ({ content: [say("Happy to help. What kind of business do you run, and how many sites?")] })] },
      {
        buyer: "Two restaurant kitchens.",
        rounds: [
          () => ({ content: [use("f-2a", "update_deal_state", deal(true, { updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }, { key: "sites", value: "2", provenance: "buyer" }], asked: ["sites"] }))] }),
          () => ({ content: [say("Thanks, that helps.")] }),
        ],
      },
      { buyer: "OK.", rounds: [() => ({ content: [say("Good.")] })] },
    ],
  };

  const run = async (name: string, flow: unknown) => {
    const acc = await seedChatBenchAccount(db, userId, name);
    if (flow) {
      const draft = await ensureDraftVersion(db, acc);
      await saveDraftPlaybook(db, acc, { ...draft.playbook, flow } as unknown as Parameters<typeof saveDraftPlaybook>[2]);
    }
    const r = await runChatBenchmark(db, acc, userId, SCENARIO);
    for (const turn of r.record.turns) expect(turn.status).toBe("replied");
    const stage = (r.record.turns[1]!.results.find((x) => x.tool === "update_deal_state")!.result as { stage: string }).stage;
    const context = r.requests[2]![0]!.system[1]!;
    const draft = await ensureDraftVersion(db, acc);
    // tools.ts update_deal_state (the old chat and calls read its `stage`; V2 replaces it with stageBlockV2's).
    const tool = await runTool("update_deal_state", deal(false, { updates: [] }), {
      db, accountId: acc, conversationId: r.conversationId, leadId: r.leadId, playbook: draft.playbook, currency: "ILS", callId: "flow-passing", agentMessages: 2,
    });
    const dealState = await readDealState(db, acc, r.leadId);
    return {
      stage, context, toolStage: tool.outcome === "ok" ? String((tool.result as { stage?: unknown }).stage) : "",
      lead: (await leadStage(db, acc, r.leadId))?.stage, leads: (await leadStages(db, acc, [r.leadId])).get(r.leadId)?.stage,
      recommendationGiven: dealState?.fields?._done_recommendation_given?.value ?? null,
    };
  };

  it("the default flow (no marker): Recommend", async () => {
    const r = await run("Flowdefault", undefined);
    expect(header(r.stage)).toBe("## Stage now: 3 Recommend");
    expect(header(r.context)).toBe("## Stage now: 3 Recommend");
    expect(header(r.toolStage)).toBe("## Stage now: 3 Recommend");
    expect(r.lead).toBe("recommend");
    expect(r.leads).toBe("recommend");
    // lib/agent/v2/turn.ts afterReplyV2: a reply in Recommend counts as the recommendation given.
    expect(r.recommendationGiven).toBe("yes");
  });

  it("the five-step flow: Quote and close, as step 3, in every reader", async () => {
    const r = await run("Flowfive", MARK);
    expect(header(r.stage)).toBe("## Stage now: 3 Quote and close");
    expect(header(r.context)).toBe("## Stage now: 3 Quote and close");
    expect(header(r.toolStage)).toBe("## Stage now: 3 Quote and close");
    expect(r.lead).toBe("quote_close");
    expect(r.leads).toBe("quote_close");
    // afterReplyV2 read the flow too: no Recommend step, so no recommendation given.
    expect(r.recommendationGiven).toBeNull();
  });
});
