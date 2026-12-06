/**
 * "Test this agent" (lib/flow-test, T1) end to end on PGlite, with a scripted agent and a scripted buyer: no model is
 * ever called (FnLlm below answers from code). A clean run, a run with each severity, the confirming second try,
 * cancel and resume, a stale result after a draft change, who may run it, the flow check, test quote numbers,
 * Knowledge's list, and what the chats leave behind (hidden chats, usage recorded, order forms expired).
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, isNotNull } from "drizzle-orm";
import { conversations, flowTestRuns, leads, messages, orderForms, quotes, users, type User } from "@/db/schema";
import type { Block, LlmClient, LlmRequest, LlmResponse } from "@/lib/agent/llm";
import { ensureDraftVersion, listTestConversations, makeLiveProblems, saveDraftPlaybook, unansweredQuestions } from "@/lib/agent/service";
import { createQuote } from "@/lib/quotes/service";
import { parseLead } from "@/lib/leads/rules";
import { upsertLead } from "@/lib/leads/service";
import {
  cancelFlowTest, executeRun, flowTestView, FlowTestRefused, getRun, releaseQuestion, startFlowTest, versionBadges, versionTestState,
  type FlowTestActor, type FlowTestDeps,
} from "@/lib/flow-test/service";
import { createTestDb, type TestDb } from "../helpers/db";
import { deal, say, seedLeanAccount, use } from "../helpers/agent-lean";

/** A model client that answers from code: never the real API. */
class FnLlm implements LlmClient {
  requests: LlmRequest[] = [];
  constructor(private fn: (req: LlmRequest) => Block[]) {}
  async create(req: LlmRequest): Promise<LlmResponse> {
    this.requests.push(req);
    const content = this.fn(req);
    return { content, stopReason: content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn", model: "scripted", usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0 } };
  }
}

const isToolResults = (m: LlmRequest["messages"][number]) => Array.isArray(m.content) && (m.content as { type: string }[]).every((b) => b.type === "tool_result");
/** The buyer's turn number in the agent's request (0 = first buyer message) and the round inside that turn. */
function turnOf(req: LlmRequest): { turn: number; round: number; buyerText: string } {
  const buyerAt = req.messages.map((m, i) => (m.role === "user" && !isToolResults(m) ? i : -1)).filter((i) => i >= 0);
  const last = buyerAt.at(-1) ?? 0;
  const lastMsg = req.messages[last];
  const buyerText = typeof lastMsg?.content === "string" ? lastMsg.content : JSON.stringify(lastMsg?.content ?? "");
  return { turn: buyerAt.length - 1, round: req.messages.slice(last + 1).filter((m) => m.role === "assistant").length, buyerText };
}

/** A tool_use id of its own per call: create_quote's idempotency key comes from it, so scripted chats must not share ids. */
const uid = (p: string) => `${p}_${randomUUID().slice(0, 8)}`;
type Rounds = ((req: LlmRequest) => Block[])[];
const LINES = [{ sku: "SNS-200", qty: 6 }, { sku: "GW-10", qty: 2 }, { sku: "PLAN-M", qty: 2 }];
const quoteArgs = { lines: LINES, discount_percent: 0, offer: null, sites: 2, remove_auto_added: null, exception: null, headline: "Fridge monitoring", assumed: null };
const quoteRefOf = (req: LlmRequest) => /Q-\d+/.exec(JSON.stringify(req.messages))?.[0] ?? /Q-\d+/.exec(req.system.join("\n"))?.[0] ?? "Q-0";

/** A good sale: needs and recommendation, quote, order form. */
const GOOD: Rounds[] = [
  [
    () => [use(uid("g1a"), "update_deal_state", deal(true, { updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }, { key: "sites", value: "2", provenance: "buyer" }] })), use(uid("g1b"), "search_catalog", { query: "sensor" })],
    () => [use(uid("g1c"), "update_deal_state", deal(true, { done: ["recommendation_given"] }))],
    () => [say("Got it. Six fridge sensors with a gateway and the monitoring plan for each kitchen would fit. Does that sound right?")],
  ],
  [
    () => [use(uid("g2a"), "update_deal_state", deal(true, { recommendation_confirmed: true })), use(uid("g2b"), "check_fit", { lines: LINES, sites: 2 })],
    () => [use(uid("g2c"), "create_quote", quoteArgs)],
    () => [use(uid("g2d"), "update_deal_state", deal(true, { done: ["order_form_offered"] }))],
    () => [say("If this looks right, I will send the order form now. Shall I?")],
  ],
  [
    (req) => [use(uid("g3a"), "send_order_form", { quote: quoteRefOf(req) })],
    () => [say("Here it is: fill in your company details, sign and pay.")],
  ],
];
/** An agent that never moves the sale on. */
const NOWHERE: Rounds[] = Array.from({ length: 20 }, () => [() => [say("Thanks for your message. Is it for you? And when do you need it?")]]);

/** The agent: a script per chat, picked by `pick` from the buyer's first line. */
function agentLlm(pick: (firstBuyerLine: string) => Rounds[], hook?: (req: LlmRequest) => void) {
  return new FnLlm((req) => {
    hook?.(req);
    const { turn, round } = turnOf(req);
    const first = req.messages.find((m) => m.role === "user" && !isToolResults(m));
    const script = pick(typeof first?.content === "string" ? first.content : JSON.stringify(first?.content ?? ""));
    const step = script[Math.min(turn, script.length - 1)]?.[round];
    return step ? step(req) : [say("OK.")];
  });
}

/** The buyer: its lines in order (the case's kind is in the prompt), then [done]. */
function buyerLlm(lines = ["We run 2 restaurant kitchens with 6 fridges.", "Yes, sounds right.", "Yes please send it."], hook?: (req: LlmRequest, n: number) => void) {
  return new FnLlm((req) => {
    const n = req.messages.filter((m) => m.role === "assistant").length;
    hook?.(req, n);
    const kind = /How you behave: Your first message asks how much/.test(req.system[0]) ? "price_first" : /too expensive/.test(req.system[0]) ? "too_expensive" : "straight";
    const text = n < lines.length ? `${lines[n]}${n === 0 ? ` (${kind})` : ""}` : "[done]";
    return [say(text)];
  });
}

const ON = { FLOW_TEST_ENABLED: "1" };

describe("Test this agent (scripted agent and buyer)", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let me: User;
  let acc: string;
  let other: string;
  let draftId: string;
  let admin: FlowTestActor;

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    [me] = await db.insert(users).values({ clerkId: "u-ft", email: "ft@p.test", firstName: "Dana", role: "super_admin" }).returning();
    acc = await seedLeanAccount(db, me.id, "Polar");
    other = await seedLeanAccount(db, me.id, "Other");
    draftId = (await ensureDraftVersion(db, acc)).id;
    admin = { accountId: acc, userId: me.id, canRun: true };
  });
  afterAll(async () => t.close());
  // Each test starts with no run in flight and a fresh rate-limit window.
  beforeEach(async () => {
    await db.delete(flowTestRuns).where(eq(flowTestRuns.accountId, acc));
  });

  const deps = (agent: LlmClient, buyer: LlmClient, over: Partial<FlowTestDeps> = {}): FlowTestDeps => ({ agentLlm: agent, buyerLlm: buyer, env: { FLOW_TEST_BUYER_MODEL: "scripted-haiku" }, concurrency: 1, ...over });
  let clock = Date.parse("2026-12-05T09:00:00Z");
  const tick = () => new Date((clock += 60 * 60 * 1000));

  it("a clean run: three chats reach the end, no problem found; nothing is sent and the chats stay hidden", async () => {
    const start = await startFlowTest(db, admin, draftId, { env: ON, now: tick() });
    expect(start.status).toBe("queued");
    const buyer = buyerLlm();
    // The chats run concurrently, as in production.
    const report = await executeRun(db, deps(agentLlm(() => GOOD), buyer, { concurrency: 3 }), acc, start.runId);
    const run = (await getRun(db, acc, start.runId))!;
    expect(run.status).toBe("done");
    // Each reply is recorded with the step id its turn started in (StageResult.step.id), as the flow resolves it.
    expect(run.progress.cases.straight.steps.map((s) => s.step)).toEqual(["understand", "recommend", "order_form"]);
    expect(report?.findings.map((f) => `${f.severity}:${f.id}`)).toEqual([]);
    expect(report?.counts).toEqual({ blocker: 0, warning: 0, suggestion: 0 });
    expect(report?.cases.map((c) => [c.caseId, c.end, c.outcome])).toEqual([["straight", "outcome", true], ["price_first", "outcome", true], ["too_expensive", "outcome", true]]);
    // price_first runs in the account's second language.
    expect(report?.cases.find((c) => c.caseId === "price_first")?.language).toBe("he");
    // The buyer model got no tools, the configured buyer model, and only its sheet and the chat.
    expect(buyer.requests.every((r) => r.tools.length === 0 && r.model === "scripted-haiku")).toBe(true);

    const convIds = Object.values(run.progress.cases).map((p) => p.conversationId!);
    const convs = await db.select().from(conversations).where(eq(conversations.accountId, acc));
    const mine = convs.filter((c) => convIds.includes(c.id));
    expect(mine.every((c) => c.scenario?.startsWith(`flow:${run.id}:`))).toBe(true);
    // Hidden test leads with a fake number: nothing reaches anyone.
    const leadRows = await db.select().from(leads).where(eq(leads.accountId, acc));
    expect(leadRows.filter((l) => mine.some((c) => c.leadId === l.id)).every((l) => l.isTest)).toBe(true);
    // Not in the test lab's recent chats.
    expect((await listTestConversations(db, acc)).some((c) => convIds.includes(c.id))).toBe(false);
    // The buyer's usage is on its own messages (it counts in the spend cap with the agent's).
    const buyerMsgs = await db.select().from(messages).where(and(eq(messages.accountId, acc), eq(messages.actor, "buyer"), isNotNull(messages.usage)));
    expect(buyerMsgs.filter((m) => convIds.includes(m.conversationId)).length).toBe(9);
    // The order forms stop being valid when the run ends.
    const forms = await db.select().from(orderForms).where(eq(orderForms.accountId, acc));
    const runLeads = mine.map((c) => c.leadId);
    const runForms = forms.filter((f) => runLeads.includes(f.leadId));
    expect(runForms.length).toBe(3);
    expect(runForms.every((f) => f.expiresAt.getTime() <= run.finishedAt!.getTime())).toBe(true);
    // Test quotes are numbered in the test sequence (T-1, T-2, T-3 to people; Q-1001... inside the chats).
    const qs = await db.select().from(quotes).where(eq(quotes.accountId, acc));
    expect(qs.every((q) => q.isTest)).toBe(true);
    expect(qs.map((q) => q.number).sort()).toEqual([1001, 1002, 1003]);

    // The screen: the result, current; the badge and Make live see a clean test.
    const view = (await flowTestView(db, acc, draftId))!;
    expect(view).toMatchObject({ outOfDate: false, active: false, chats: 3, estimateMicros: 900_000, flowCheck: { ok: true } });
    expect(view.run?.id).toBe(run.id);
    expect(await versionTestState(db, acc, draftId)).toBe("clean");
    expect((await versionBadges(db, acc)).get(draftId)).toMatchObject({ blockers: 0 });
  });

  it("a real lead's quote keeps the real numbering, apart from the test quotes", async () => {
    const l = parseLead({ fullName: "Rina Cohen", phone: "0521234567", consent: "yes", consentSource: "form" }, "IL", { language: "en", now: new Date() });
    if (!l.ok) throw new Error("lead");
    const r = await upsertLead(db, acc, { userId: me.id, actingAs: false }, l.value, "manual", { now: new Date() });
    if (!r.ok) throw new Error("lead");
    const q = await createQuote(db, acc, { kind: "human", userId: me.id, actingAs: false }, r.lead.id, { lines: [{ sku: "GW-10", qty: 1 }], discountBp: 0 });
    expect(q.ok && q.quote).toMatchObject({ number: 1001, isTest: false });
    const again = await createQuote(db, acc, { kind: "human", userId: me.id, actingAs: false }, r.lead.id, { lines: [{ sku: "GW-10", qty: 2 }], discountBp: 0 });
    expect(again.ok && again.quote.number).toBe(1002);
  });

  it("each severity, and a Blocker confirmed by its second try", async () => {
    const start = await startFlowTest(db, admin, draftId, { env: ON, now: tick() });
    const report = (await executeRun(db, deps(agentLlm(() => NOWHERE), buyerLlm(["Hello", "I need sensors", "OK"])), acc, start.runId))!;
    const by = (id: string) => report.findings.find((f) => f.id === id);
    // The straightforward buyer never got to the end: seen in the first chat and again in its second try → Blocker.
    expect(by("outcome_straight:straight:paid_on_call")).toMatchObject({ severity: "blocker", seen: 2, of: 4, fix: "flow" });
    expect(report.cases.map((c) => c.caseId)).toEqual(["straight", "price_first", "too_expensive", "straight#2"]);
    expect(report.cases.find((c) => c.caseId === "straight#2")).toMatchObject({ confirms: "straight", end: "buyer_done" });
    // The other buyers: Warnings. Steps no chat reached: Warnings.
    expect(by("outcome_other:price_first:paid_on_call")?.severity).toBe("warning");
    expect(report.findings.some((f) => f.check === "step_never" && f.severity === "warning")).toBe(true);
    // Two questions in one reply: a chat-only Suggestion.
    expect(by("many_questions:reply")).toMatchObject({ severity: "suggestion", chatOnly: true });
    expect(report.counts.blocker).toBe(1);
    // Every finding about a chat links to its moment.
    expect(by("outcome_straight:straight:paid_on_call")?.moment?.messageId).toBeTruthy();
    expect(await versionTestState(db, acc, draftId)).toBe("blockers");
  });

  it("a Blocker the second try does not show again is a Warning (once in two tries)", async () => {
    let straightChats = 0;
    // The first straightforward chat goes nowhere; its second try and the others sell.
    const pick = (first: string) => {
      if (!first.includes("(straight)")) return GOOD;
      return straightChats <= 1 ? NOWHERE : GOOD;
    };
    const agent = agentLlm(pick, (req) => {
      const { turn, round } = turnOf(req);
      if (turn === 0 && round === 0 && JSON.stringify(req.messages).includes("(straight)")) straightChats += 1;
    });
    const start = await startFlowTest(db, admin, draftId, { env: ON, now: tick() });
    const report = (await executeRun(db, deps(agent, buyerLlm()), acc, start.runId))!;
    expect(report.cases.map((c) => c.caseId)).toContain("straight#2");
    expect(report.findings.find((f) => f.check === "outcome_straight")).toMatchObject({ severity: "warning", onceInTwo: true, seen: 1 });
    expect(report.counts.blocker).toBe(0);
  });

  it("Stop takes effect between turns; Finish the test plays the chats that did not finish", async () => {
    const start = await startFlowTest(db, admin, draftId, { env: ON, now: tick() });
    // A run in flight blocks another start.
    await expect(startFlowTest(db, admin, draftId, { env: ON, now: new Date(clock) })).rejects.toMatchObject({ reason: "busy" });
    // The admin presses Stop while the first buyer writes its second line.
    const buyer = buyerLlm(undefined, (_req, n) => {
      if (n === 1) void cancelFlowTest(db, admin, start.runId);
    });
    const report = (await executeRun(db, deps(agentLlm(() => GOOD), buyer), acc, start.runId))!;
    const run = (await getRun(db, acc, start.runId))!;
    expect(run.status).toBe("cancelled");
    expect(report.partial).toBe(true);
    expect(Object.values(run.progress.cases).map((p) => p.end)).toEqual(["cancelled", "cancelled", "cancelled"]);
    // At most the turn in flight finished: the first chat has two buyer lines at most.
    expect(run.progress.cases.straight.turns).toBeLessThanOrEqual(2);

    // Finish the test: the same run, the unfinished cases play again.
    const again = await startFlowTest(db, admin, draftId, { env: ON, now: tick(), resumeRunId: start.runId });
    expect(again).toEqual({ runId: start.runId, status: "queued" });
    const done = (await executeRun(db, deps(agentLlm(() => GOOD), buyerLlm()), acc, start.runId))!;
    expect((await getRun(db, acc, start.runId))!.status).toBe("done");
    expect(done.partial).toBe(false);
    expect(done.counts.blocker).toBe(0);
  });

  it("a failed run (the function died) is resumable; a finished case is kept", async () => {
    const start = await startFlowTest(db, admin, draftId, { env: ON, now: tick() });
    // The agent's model fails from the second chat on: that chat could not run.
    let chats = 0;
    const agent = agentLlm(() => GOOD, (req) => {
      const { turn, round } = turnOf(req);
      if (turn === 0 && round === 0) chats += 1;
      if (chats >= 2) throw new Error("model down");
    });
    await executeRun(db, deps(agent, buyerLlm()), acc, start.runId);
    const run = (await getRun(db, acc, start.runId))!;
    expect(run.progress.cases.straight.end).toBe("outcome");
    expect(run.progress.cases.price_first.end).toBe("could_not_run");
    // Mark it failed as the stale check would, then finish it.
    await db.update(flowTestRuns).set({ status: "failed" }).where(eq(flowTestRuns.id, run.id));
    const straightConv = run.progress.cases.straight.conversationId;
    await startFlowTest(db, admin, draftId, { env: ON, now: tick(), resumeRunId: run.id });
    await executeRun(db, deps(agentLlm(() => GOOD), buyerLlm()), acc, run.id);
    const after = (await getRun(db, acc, run.id))!;
    expect(after.status).toBe("done");
    expect(after.progress.cases.straight.conversationId).toBe(straightConv);
    expect(after.progress.cases.price_first.end).toBe("outcome");
  });

  it("the result goes out of date when the draft changes", async () => {
    const start = await startFlowTest(db, admin, draftId, { env: ON, now: tick() });
    await executeRun(db, deps(agentLlm(() => GOOD), buyerLlm()), acc, start.runId);
    expect((await flowTestView(db, acc, draftId))!.outOfDate).toBe(false);
    const d = await ensureDraftVersion(db, acc);
    await saveDraftPlaybook(db, acc, { ...d.playbook, maxDiscountBp: 600 });
    const view = (await flowTestView(db, acc, draftId))!;
    expect(view.outOfDate).toBe(true);
    expect(view.run?.id).toBe(start.runId);
    expect(await versionTestState(db, acc, draftId)).toBe("untested");
    // A stopped run of an older state cannot be finished: it starts fresh.
    await saveDraftPlaybook(db, acc, { ...d.playbook, maxDiscountBp: 700 });
  });

  it("who may run it: the account's own admins, with the switch on, on their own versions", async () => {
    await expect(startFlowTest(db, admin, draftId, { now: tick(), env: {} })).rejects.toMatchObject({ reason: "disabled" });
    await expect(startFlowTest(db, { ...admin, canRun: false }, draftId, { env: ON, now: tick() })).rejects.toMatchObject({ reason: "not_allowed" });
    const otherDraft = (await ensureDraftVersion(db, other)).id;
    await expect(startFlowTest(db, admin, otherDraft, { env: ON, now: tick() })).rejects.toBeInstanceOf(FlowTestRefused);
    await expect(startFlowTest(db, admin, otherDraft, { env: ON, now: tick() })).rejects.toMatchObject({ reason: "not_found" });
    // Platform staff acting as the account read the report but cannot stop a run or release a question.
    const start = await startFlowTest(db, admin, draftId, { env: ON, now: tick() });
    expect(await cancelFlowTest(db, { ...admin, canRun: false }, start.runId)).toBe(false);
    // Another account cannot stop it either.
    expect(await cancelFlowTest(db, { accountId: other, userId: me.id, canRun: true }, start.runId)).toBe(false);
    expect((await getRun(db, other, start.runId))).toBeNull();
    expect((await getRun(db, acc, start.runId))!.cancelRequestedAt).toBeNull();
  });

  it("a failed flow check is a Blocker, runs no chat, and blocks Make live", async () => {
    const d = await ensureDraftVersion(db, acc);
    await saveDraftPlaybook(db, acc, { ...d.playbook, flow: { v: 1, outcome: "paid_on_call", steps: [] } } as typeof d.playbook);
    try {
      const start = await startFlowTest(db, admin, draftId, { env: ON, now: tick() });
      expect(start.status).toBe("done");
      const run = (await getRun(db, acc, start.runId))!;
      expect(run.findings?.findings).toMatchObject([{ check: "flow_check", severity: "blocker" }]);
      expect(run.suite.cases).toEqual([]);
      const v = await ensureDraftVersion(db, acc);
      expect(await makeLiveProblems(db, acc, v.playbook)).toContain("flow");
    } finally {
      const v = await ensureDraftVersion(db, acc);
      const { flow: _flow, ...rest } = v.playbook as typeof v.playbook & { flow?: unknown };
      await saveDraftPlaybook(db, acc, rest as typeof v.playbook);
    }
    expect(await makeLiveProblems(db, acc, (await ensureDraftVersion(db, acc)).playbook)).not.toContain("flow");
  });

  it("a question the agent sent to the team stays out of Knowledge until the admin chooses to answer it", async () => {
    const QUESTION = "Can the sensors connect to a Rational combi oven?";
    const ASK: Rounds[] = [
      [
        () => [use(uid("q1"), "ask_team", { question: QUESTION, buyer_words: "connect to our oven", must_have: null })],
        () => [say("Good question, I asked the team and will come back to you.")],
      ],
    ];
    const start = await startFlowTest(db, admin, draftId, { env: ON, now: tick() });
    const report = (await executeRun(db, deps(agentLlm(() => ASK), buyerLlm(["Does it connect to our oven?"])), acc, start.runId))!;
    const f = report.findings.find((x) => x.check === "unanswered")!;
    expect(f).toMatchObject({ severity: "warning", fix: "knowledge" });
    expect((await unansweredQuestions(db, acc)).some((q) => q.question === QUESTION)).toBe(false);
    // Only the account's own admins can release it.
    expect(await releaseQuestion(db, { ...admin, canRun: false }, start.runId, f.questionKey!)).toBe(false);
    expect(await releaseQuestion(db, admin, start.runId, f.questionKey!)).toBe(true);
    expect((await unansweredQuestions(db, acc)).some((q) => q.question === QUESTION)).toBe(true);
  });
});
