/**
 * "Test this agent" (flow test, T1): runs, the runner and the reads. Scoped by account id everywhere.
 *
 * The execution model (design section F, the lib/pipeline long-job pattern): a start inserts the run row (the
 * earliest active run of the account wins), the work runs after the response (`after()` in the route), the screen
 * polls a small read, and a run older than STALE_RUN_MS is marked failed. Chats run concurrently (the first chat's
 * first turn alone, so one cache write serves the others). Every turn is written before the next starts, so a run
 * that died can be resumed: the cases that finished stay, the others play again. Cancel is checked before every buyer
 * message and every agent turn; a turn in flight finishes.
 *
 * Money: the agent's turns are ordinary test-lab turns (runBuyerTurn), so their usage is on the agent's messages; the
 * simulated buyer's usage is stored on its own buyer message (or, when it wrote nothing to send, on a system line of
 * the chat). Both count in the account's spend cap (lib/ai/usage.ts sums messages.usage of every message), never in
 * the setup budget. A run refuses to start at the spend cap and stops at it, and stops at its own hard stop.
 *
 * Safety (design section G): the chats are hidden test leads (is_test, a fake +999 phone): nothing is sent to anyone.
 * The buyer model has no tools. A hand-off stops the chat. When the run ends, the order forms its chats got stop
 * being valid. Questions sent to the team stay out of Knowledge until the admin chooses to answer one (released).
 */
import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, gte, inArray, isNotNull, lt, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import {
  agentVersions, catalogItems, catalogVersions, conversations, dealStates, flowTestRuns, leads, markets, messages, orderForms, PLAY_KEYS, priceLists,
  quoteLines, quoteVersions, quotes, sellerAccounts, toolCalls, type AgentVersion, type FlowTestRun,
} from "@/db/schema";
import type { LlmClient } from "@/lib/agent/llm";
import { approvedFacts, startTestConversation } from "@/lib/agent/service";
import { runBuyerTurn } from "@/lib/agent/turn";
import { maskCardNumbers } from "@/lib/agent/safety";
import { salesSettingsOf } from "@/lib/agent/sales-settings";
import { questionBudgetOf } from "@/lib/agent/core/stage";
import { playFacts } from "@/lib/agent/core/plays";
import { ensureWrittenOpener } from "@/lib/chat/start";
import { leadStage } from "@/lib/leads/stage";
import { resolveFlow, resolveSteps, validateFlow } from "@/lib/sales-core/flow";
import { voiceRunsFlows } from "@/lib/voice/settings";
import { estimateCostMicros, priceTable } from "@/lib/ai/models";
import { AiBudgetError, budgetGuarded, spendCapped } from "@/lib/ai/usage";
import { rateLimit } from "@/lib/security/rate-limit";
import { buyerLine, type BuyerSeen } from "./buyer";
import { outcomeReached, type CaseRun, type CheckContext } from "./checks";
import {
  CHECKS_VERSION, CONCURRENCY, estimateMicros, flowScenario, flowTestEnabled, hardStopMicros, RUN_DEADLINE_MS, RUNS_PER_HOUR, STALE_RUN_MS,
} from "./config";
import { buildReport, casesToConfirm, platformFindings, reportConclusive } from "./report";
import { buildSuite, confirmCase } from "./suite";
import type { FlowTestCase, FlowTestCaseEnd, FlowTestCaseProgress, FlowTestProgress, FlowTestReport, FlowTestSuite } from "./types";

// ---------------------------------------------------------------------------
// What is tested: the hash, the flow check, the checks' context
// ---------------------------------------------------------------------------

type VersionRow = Pick<AgentVersion, "id" | "accountId" | "playbook" | "model" | "effort" | "voiceSettings">;

/** Stable JSON: object keys sorted, so the same state always gives the same hash. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}

/** The account's facts the test depends on besides the version: published catalog, live price lists, languages. */
async function accountState(db: Db, accountId: string) {
  const [[account], [catalog], lists] = await Promise.all([
    db.select().from(sellerAccounts).where(eq(sellerAccounts.id, accountId)),
    db.select({ id: catalogVersions.id }).from(catalogVersions).where(and(eq(catalogVersions.accountId, accountId), eq(catalogVersions.status, "published"))).limit(1),
    db.select({ id: priceLists.id, lineageId: priceLists.lineageId, taxRateBp: priceLists.taxRateBp }).from(priceLists).where(and(eq(priceLists.accountId, accountId), eq(priceLists.status, "live"))),
  ]);
  return { account: account ?? null, catalogVersionId: catalog?.id ?? null, liveLists: lists };
}

/**
 * The hash of what a run tests: the version's playbook (flow and sales settings included), model and effort, the
 * published catalog version, the live price lists, the selling languages and the checks' version. Voice settings are
 * left out (the test runs in chat). "Save version" copies the draft, so the new draft keeps the same hash.
 */
export function testedHash(v: Pick<VersionRow, "playbook" | "model" | "effort">, s: { catalogVersionId: string | null; liveListIds: readonly string[]; languages: readonly string[] }): string {
  return createHash("sha256").update(stable({
    playbook: v.playbook, model: v.model, effort: v.effort, catalog: s.catalogVersionId, lists: [...s.liveListIds].sort(), languages: s.languages, checks: CHECKS_VERSION,
  })).digest("hex");
}

/** The free flow check (lib/sales-core validateFlow) on the version's stored flow, against its own settings and stage texts. */
export function freeFlowCheck(playbook: unknown): { ok: boolean; errors: string[] } {
  const p = (playbook ?? {}) as { flow?: unknown; settings?: unknown; stages?: unknown };
  const r = validateFlow(p.flow, { settings: p.settings, stages: p.stages });
  return r.ok ? { ok: true, errors: [] } : { ok: false, errors: [...new Set(Object.values(r.errors))] };
}

async function versionOf(db: Db, accountId: string, versionId: string): Promise<AgentVersion | null> {
  const [v] = await db.select().from(agentVersions).where(and(eq(agentVersions.id, versionId), eq(agentVersions.accountId, accountId)));
  return v ?? null;
}

/** The current hash of a version (null when the version is not this account's). */
export async function currentHash(db: Db, accountId: string, versionId: string): Promise<string | null> {
  const v = await versionOf(db, accountId, versionId);
  if (!v) return null;
  const s = await accountState(db, accountId);
  return testedHash(v, { catalogVersionId: s.catalogVersionId, liveListIds: s.liveLists.map((l) => l.id), languages: s.account?.languages ?? [] });
}

/** What the checks compare the chats with: the resolved flow, the company's resolved settings and its catalog and prices. */
export async function checkContext(db: Db, accountId: string, version: VersionRow): Promise<CheckContext> {
  const playbook = version.playbook;
  const flow = resolveFlow((playbook as { flow?: unknown }).flow);
  const settings = salesSettingsOf(playbook);
  const s = await accountState(db, accountId);
  const [items, homeList, facts] = await Promise.all([
    s.catalogVersionId
      ? db.select({ id: catalogItems.id }).from(catalogItems).where(and(eq(catalogItems.accountId, accountId), eq(catalogItems.catalogVersionId, s.catalogVersionId), eq(catalogItems.active, true)))
      : Promise.resolve([]),
    db.select({ taxRateBp: priceLists.taxRateBp }).from(markets)
      .innerJoin(priceLists, and(eq(priceLists.accountId, markets.accountId), eq(priceLists.lineageId, markets.priceListLineageId), eq(priceLists.status, "live")))
      .where(and(eq(markets.accountId, accountId), eq(markets.isHome, true))).limit(1),
    approvedFacts(db, accountId),
  ]);
  return {
    outcome: flow.outcome,
    steps: resolveSteps(flow, (playbook as { stages?: unknown }).stages).map((st) => ({ id: st.id, kind: st.kind, title: st.title })),
    questionBudget: questionBudgetOf(playbook),
    unitPricesWhen: settings.unit_prices_when,
    amountsIncludeVat: settings.amounts_said === "including_vat",
    taxRateBp: homeList[0]?.taxRateBp ?? s.liveLists[0]?.taxRateBp ?? 0,
    beforeQuoteFields: playbook.fields.filter((f) => f.stage === "before_quote" && !f.key.startsWith("_")).map((f) => ({ key: f.key, label: f.label })),
    publishedCatalogVersionId: s.catalogVersionId,
    activeItemIds: items.map((i) => i.id),
    livePriceListIds: s.liveLists.map((l) => l.id),
    factTexts: [...facts.map((f) => f.statement), ...PLAY_KEYS.flatMap((k) => playFacts(playbook.plays?.[k]).map((f) => f.text))],
  };
}

// ---------------------------------------------------------------------------
// Start, cancel, stale
// ---------------------------------------------------------------------------

export type FlowTestRefusal = "disabled" | "not_allowed" | "not_found" | "busy" | "spend_cap" | "rate_limited" | "no_catalog";

export class FlowTestRefused extends Error {
  constructor(public reason: FlowTestRefusal) {
    super(`Flow test refused: ${reason}`);
    this.name = "FlowTestRefused";
  }
}

/** Who asks: the account, the user, and whether they may start a run (the account's own admins: canConfirm). */
export type FlowTestActor = { accountId: string; userId: string | null; canRun: boolean };

/** Runs queued or running for too long are marked failed (the function ended). Returns how many. */
export async function failStaleRuns(db: Db, accountId: string, now = new Date()): Promise<number> {
  const rows = await db.update(flowTestRuns)
    .set({ status: "failed", error: "The test stopped before it finished.", finishedAt: now })
    .where(and(eq(flowTestRuns.accountId, accountId), inArray(flowTestRuns.status, ["queued", "running"]), lt(flowTestRuns.createdAt, new Date(now.getTime() - STALE_RUN_MS))))
    .returning({ id: flowTestRuns.id, progress: flowTestRuns.progress });
  // A stale run ends here: the order forms its chats got stop being valid, as at the end of any run.
  const convs = rows.flatMap((r) => runConversations(r.progress, r.progress.cases));
  if (convs.length) await expireForms(db, accountId, convs, now);
  return rows.length;
}

export async function activeRun(db: Db, accountId: string, now = new Date()) {
  await failStaleRuns(db, accountId, now);
  const [r] = await db.select().from(flowTestRuns)
    .where(and(eq(flowTestRuns.accountId, accountId), inArray(flowTestRuns.status, ["queued", "running"])))
    .orderBy(asc(flowTestRuns.createdAt), asc(flowTestRuns.id)).limit(1);
  return r ?? null;
}

export async function getRun(db: Db, accountId: string, runId: string): Promise<FlowTestRun | null> {
  if (!/^[0-9a-f-]{36}$/i.test(runId)) return null;
  const [r] = await db.select().from(flowTestRuns).where(and(eq(flowTestRuns.id, runId), eq(flowTestRuns.accountId, accountId)));
  return r ?? null;
}

const emptyProgress = (suite: FlowTestSuite) => ({
  cases: Object.fromEntries(suite.cases.map((c) => [c.id, { status: "waiting", conversationId: null, turns: 0, steps: [], end: null } satisfies FlowTestCaseProgress])),
});

export type StartResult = { runId: string; status: "queued" | "done" };

/**
 * Starts a run on a version (or resumes `resumeRunId`: a failed or stopped run whose tested state is unchanged plays
 * the cases that did not finish). Refused when the feature is off, for anyone but the account's own admins, when a run
 * is active, at the spend cap, over 6 runs an hour, or without a published catalog. A failed free flow check ends the
 * run at once with a Blocker and no chat ("done").
 */
export async function startFlowTest(
  db: Db, actor: FlowTestActor, versionId: string, opts: { now?: Date; env?: Record<string, string | undefined>; resumeRunId?: string } = {},
): Promise<StartResult> {
  const now = opts.now ?? new Date();
  if (!flowTestEnabled(opts.env)) throw new FlowTestRefused("disabled");
  if (!actor.canRun) throw new FlowTestRefused("not_allowed");
  const version = await versionOf(db, actor.accountId, versionId);
  if (!version) throw new FlowTestRefused("not_found");
  if (await activeRun(db, actor.accountId, now)) throw new FlowTestRefused("busy");
  if (await spendCapped(db, actor.accountId, now)) throw new FlowTestRefused("spend_cap");
  const s = await accountState(db, actor.accountId);
  const hash = testedHash(version, { catalogVersionId: s.catalogVersionId, liveListIds: s.liveLists.map((l) => l.id), languages: s.account?.languages ?? [] });

  // A resume counts as a run for the hourly limit, like a new start.
  if (!(await rateLimit(db, `flowtest:${actor.accountId}`, { limit: RUNS_PER_HOUR, windowSeconds: 3600 }, now)).ok) throw new FlowTestRefused("rate_limited");

  if (opts.resumeRunId) {
    const old = await getRun(db, actor.accountId, opts.resumeRunId);
    if (old && old.agentVersionId === version.id && old.inputHash === hash && (old.status === "failed" || old.status === "cancelled")) {
      const replayed: string[] = [];
      const cases = Object.fromEntries(Object.entries(old.progress.cases).map(([id, p]) => {
        const keep = p.status === "done" && p.end !== "cancelled" && p.end !== "out_of_time" && p.end !== "budget" && p.end !== "could_not_run";
        if (!keep && p.conversationId) replayed.push(p.conversationId);
        return [id, keep ? p : { status: "waiting", conversationId: null, turns: 0, steps: [], end: null } satisfies FlowTestCaseProgress];
      }));
      // The chats played again keep counting in the run's cost and its hard stop (per run, not per resume).
      const earlier = [...new Set([...(old.progress.earlierConversations ?? []), ...replayed])];
      const [queued] = await db.update(flowTestRuns).set({
        status: "queued", error: null, cancelRequestedAt: null, finishedAt: null, findings: null, createdAt: now,
        progress: { ...old.progress, cases, ...(earlier.length ? { earlierConversations: earlier } : {}) },
      }).where(and(eq(flowTestRuns.id, old.id), eq(flowTestRuns.accountId, actor.accountId), inArray(flowTestRuns.status, ["failed", "cancelled"])))
        .returning({ id: flowTestRuns.id });
      if (!queued) throw new FlowTestRefused("busy");
      // As for a new start: two clicks at once can both pass the busy check; the earliest active run wins and a later
      // one goes back to how it was.
      if (!(await earliestActive(db, actor.accountId, old.id))) {
        await db.update(flowTestRuns).set({ status: old.status, error: old.error, cancelRequestedAt: old.cancelRequestedAt, finishedAt: old.finishedAt, findings: old.findings, createdAt: old.createdAt, progress: old.progress })
          .where(and(eq(flowTestRuns.id, old.id), eq(flowTestRuns.accountId, actor.accountId)));
        throw new FlowTestRefused("busy");
      }
      return { runId: old.id, status: "queued" };
    }
  }

  const runId = randomUUID();
  const check = freeFlowCheck(version.playbook);
  if (!check.ok) {
    // The free check failed: a Blocker, and no chat runs (no model call).
    const suite: FlowTestSuite = { v: 1, cases: [] };
    const report = buildReport({ flowCheck: check, cases: [], progress: {}, runs: [], ctx: null, callsCovered: voiceRunsFlows(version.voiceSettings).ok });
    await db.insert(flowTestRuns).values({
      id: runId, accountId: actor.accountId, agentVersionId: version.id, startedByUserId: actor.userId, status: "done", inputHash: hash,
      suite, progress: { cases: {} }, findings: report, createdAt: now, startedAt: now, finishedAt: now,
    });
    return { runId, status: "done" };
  }
  if (!s.catalogVersionId) throw new FlowTestRefused("no_catalog");
  const items = await db.select({ name: catalogItems.name, plainName: catalogItems.plainName, valueLine: catalogItems.valueLine, active: catalogItems.active })
    .from(catalogItems).where(and(eq(catalogItems.accountId, actor.accountId), eq(catalogItems.catalogVersionId, s.catalogVersionId)));
  const suite = buildSuite({ runId, languages: s.account?.languages ?? ["en"], fields: version.playbook.fields, products: items });
  await db.insert(flowTestRuns).values({
    id: runId, accountId: actor.accountId, agentVersionId: version.id, startedByUserId: actor.userId, status: "queued", inputHash: hash,
    suite, progress: emptyProgress(suite), estimateMicros: estimateMicros(suite.cases.length), createdAt: now,
  });
  // Two clicks at once can both pass the check above: the earliest active run wins, a later one removes itself.
  if (!(await earliestActive(db, actor.accountId, runId))) {
    await db.delete(flowTestRuns).where(and(eq(flowTestRuns.id, runId), eq(flowTestRuns.accountId, actor.accountId)));
    throw new FlowTestRefused("busy");
  }
  return { runId, status: "queued" };
}

/** Whether `runId` is the account's earliest active (queued or running) run: the one that wins when two start at once. */
async function earliestActive(db: Db, accountId: string, runId: string): Promise<boolean> {
  const [first] = await db.select({ id: flowTestRuns.id }).from(flowTestRuns)
    .where(and(eq(flowTestRuns.accountId, accountId), inArray(flowTestRuns.status, ["queued", "running"])))
    .orderBy(asc(flowTestRuns.createdAt), asc(flowTestRuns.id)).limit(1);
  return !first || first.id === runId;
}

/** "Stop": the runner stops before its next buyer message or agent turn. Only the account's own admins. */
export async function cancelFlowTest(db: Db, actor: FlowTestActor, runId: string, now = new Date()): Promise<boolean> {
  if (!actor.canRun) return false;
  const rows = await db.update(flowTestRuns).set({ cancelRequestedAt: now })
    .where(and(eq(flowTestRuns.id, runId), eq(flowTestRuns.accountId, actor.accountId), inArray(flowTestRuns.status, ["queued", "running"])))
    .returning({ id: flowTestRuns.id });
  return rows.length > 0;
}

/** "Add the answer" on an unanswered question: the question shows in Knowledge from now on. Only the account's own admins. */
export async function releaseQuestion(db: Db, actor: FlowTestActor, runId: string, key: string): Promise<boolean> {
  if (!actor.canRun || !key || key.length > 200) return false;
  const run = await getRun(db, actor.accountId, runId);
  if (!run || !run.findings?.findings.some((f) => f.questionKey === key)) return false;
  const released = [...new Set([...(run.progress.released ?? []), key])];
  await db.update(flowTestRuns)
    .set({ progress: sql`jsonb_set(${flowTestRuns.progress}, '{released}', ${JSON.stringify(released)}::jsonb, true)` })
    .where(and(eq(flowTestRuns.id, run.id), eq(flowTestRuns.accountId, actor.accountId)));
  return true;
}

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------

export type FlowTestDeps = {
  /** The sales agent's model client (the test lab's). */
  agentLlm: LlmClient;
  /** The simulated buyer's model client. */
  buyerLlm: LlmClient;
  now?: () => Date;
  env?: Record<string, string | undefined>;
  deadlineMs?: number;
  concurrency?: number;
};

const runWhere = (accountId: string, id: string) => and(eq(flowTestRuns.accountId, accountId), eq(flowTestRuns.id, id));

async function saveCase(db: Db, accountId: string, runId: string, caseId: string, p: FlowTestCaseProgress) {
  await db.update(flowTestRuns)
    .set({ progress: sql`jsonb_set(${flowTestRuns.progress}, ${`{cases,${caseId}}`}::text[], ${JSON.stringify(p)}::jsonb, true)` })
    .where(runWhere(accountId, runId));
}

/** The cost so far of the given test chats (agent and buyer usage on their messages), in USD micros. */
export async function chatsCostMicros(db: Db, accountId: string, conversationIds: readonly string[]): Promise<number> {
  if (!conversationIds.length) return 0;
  const rows = await db.select({ usage: messages.usage }).from(messages)
    .where(and(eq(messages.accountId, accountId), inArray(messages.conversationId, [...conversationIds]), isNotNull(messages.usage)));
  const prices = priceTable();
  return rows.reduce((sum, r) => {
    const u = r.usage as { model?: string; inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number } | null;
    if (!u?.model) return sum;
    return sum + (estimateCostMicros(u.model, { inputTokens: u.inputTokens ?? 0, outputTokens: u.outputTokens ?? 0, cacheReadTokens: u.cacheReadTokens ?? 0, cacheWriteTokens: u.cacheWriteTokens ?? 0 }, prices) ?? 0);
  }, 0);
}

type RunState = {
  run: FlowTestRun;
  version: AgentVersion;
  deps: FlowTestDeps;
  deadline: number;
  progress: Record<string, FlowTestCaseProgress>;
  stopped: FlowTestCaseEnd | null;
};

const nowOf = (deps: FlowTestDeps) => deps.now?.() ?? new Date();

/** Every chat of the run: those in the current progress and those of earlier tries that a resume played again. */
const runConversations = (stored: FlowTestProgress | null | undefined, cases: Record<string, FlowTestCaseProgress>): string[] =>
  [...new Set([...(stored?.earlierConversations ?? []), ...Object.values(cases).map((p) => p.conversationId).filter((x): x is string => !!x)])];

/** Why the run must stop now, or null: a cancel, the deadline, the spend cap or the run's hard stop. */
async function stopReason(db: Db, st: RunState): Promise<FlowTestCaseEnd | null> {
  if (st.stopped) return st.stopped;
  const [row] = await db.select({ cancel: flowTestRuns.cancelRequestedAt }).from(flowTestRuns).where(runWhere(st.run.accountId, st.run.id));
  const now = nowOf(st.deps);
  let why: FlowTestCaseEnd | null = null;
  if (!row || row.cancel) why = "cancelled";
  else if (now.getTime() > st.deadline) why = "out_of_time";
  else {
    const convs = runConversations(st.run.progress, st.progress);
    if ((await chatsCostMicros(db, st.run.accountId, convs)) >= hardStopMicros(Math.max(1, st.run.suite.cases.filter((c) => !c.confirms).length))) why = "budget";
    else if (await spendCapped(db, st.run.accountId, now)) why = "budget";
  }
  if (why) st.stopped = why;
  return why;
}

/** The visible lines of a chat for the buyer: the agent's and the team's messages, and its own. No system lines. */
async function seenBy(db: Db, accountId: string, conversationId: string): Promise<BuyerSeen[]> {
  const rows = await db.select({ actor: messages.actor, body: messages.body }).from(messages)
    .where(and(eq(messages.accountId, accountId), eq(messages.conversationId, conversationId)))
    .orderBy(asc(messages.createdAt), asc(messages.id));
  return rows.flatMap((m): BuyerSeen[] => (m.actor === "buyer" ? [{ actor: "buyer", body: m.body }] : m.actor === "agent" || m.actor === "human" ? [{ actor: "agent", body: m.body }] : []));
}

async function outcomeNow(db: Db, accountId: string, conversationId: string, outcome: CheckContext["outcome"]): Promise<boolean> {
  const calls = await db.select({ name: toolCalls.name, outcome: toolCalls.outcome, result: toolCalls.result }).from(toolCalls)
    .where(and(eq(toolCalls.accountId, accountId), eq(toolCalls.conversationId, conversationId)));
  return outcomeReached({ calls: calls.map((c) => ({ ...c, rule: null, input: {}, at: 0 })) }, outcome);
}

const systemLine = (db: Db, accountId: string, conversationId: string, body: string, usage?: Record<string, unknown> | null) =>
  db.insert(messages).values({ accountId, conversationId, actor: "system", body, language: "en", ...(usage ? { usage: usage as never } : {}) });

/** Plays one case to its end. `firstTurn` is called once the agent answered the first buyer message (or the case ended). */
async function playCase(db: Db, st: RunState, c: FlowTestCase, outcome: CheckContext["outcome"], firstTurn: () => void): Promise<void> {
  const { run, version, deps } = st;
  const accountId = run.accountId;
  const p: FlowTestCaseProgress = { status: "running", conversationId: null, turns: 0, steps: [], end: null };
  st.progress[c.id] = p;
  const finish = async (end: FlowTestCaseEnd, error?: string) => {
    p.status = "done";
    p.end = end;
    if (error) p.error = error.slice(0, 200);
    await saveCase(db, accountId, run.id, c.id, p);
    firstTurn();
  };
  try {
    const stop0 = await stopReason(db, st);
    if (stop0) return await finish(stop0);
    const conv = await startTestConversation(db, accountId, run.startedByUserId, { language: c.language, scenario: flowScenario(run.id, c.id), versionId: version.id });
    if (!conv) return await finish("could_not_run", "no conversation");
    p.conversationId = conv.conversationId;
    // As a free test-lab chat: the agent's opener for this version first (no model call).
    await ensureWrittenOpener(db, accountId, conv.conversationId, { versionId: version.id }).catch(() => undefined);
    await saveCase(db, accountId, run.id, c.id, p);
    for (;;) {
      const stop = await stopReason(db, st);
      if (stop) return await finish(stop);
      if (p.turns >= c.turnCap) return await finish("turn_cap");
      let line: Awaited<ReturnType<typeof buyerLine>>;
      try {
        // The buyer's model call checks the platform's monthly AI budget first, as the agent's does (lib/agent/turn.ts):
        // a fresh guard per buyer message, so the check runs before every call.
        line = await buyerLine(budgetGuarded(db, deps.buyerLlm, deps.now), c, await seenBy(db, accountId, conv.conversationId), deps.env);
      } catch (e) {
        if (e instanceof AiBudgetError) return await finish("budget");
        const usage = (e as { usage?: { inputTokens: number; outputTokens: number; model: string } }).usage;
        await systemLine(db, accountId, conv.conversationId, "The simulated buyer could not reply (model error).", usage && (usage.inputTokens || usage.outputTokens) ? usage : null);
        return await finish("could_not_run", e instanceof Error ? e.message : "buyer error");
      }
      if (line.done) {
        await systemLine(db, accountId, conv.conversationId, "The simulated buyer ended the chat.", line.usage);
        return await finish("buyer_done");
      }
      // The buyer's message, with the buyer model's usage on it (it counts in the spend cap with the agent's).
      const masked = maskCardNumbers(line.text);
      await db.insert(messages).values({ accountId, conversationId: conv.conversationId, actor: "buyer", body: masked.text, language: c.language, usage: line.usage });
      p.turns += 1;
      const stop2 = await stopReason(db, st);
      if (stop2) return await finish(stop2);
      // The step the agent answers in (the turn's prompt is built for it), recorded with its reply.
      const before = await leadStage(db, accountId, conv.leadId);
      const r = await runBuyerTurn(db, deps.agentLlm, { accountId, conversationId: conv.conversationId, text: masked.text, buyerMessageStored: true, trigger: "flow test" });
      if (r.status === "replied" && before) {
        p.steps.push({ messageId: r.messageId, step: before.agentStep.id, ...(before.agentStep.variant ? { variant: before.agentStep.variant } : {}) });
      }
      firstTurn();
      const [cv] = await db.select({ status: conversations.status }).from(conversations).where(and(eq(conversations.id, conv.conversationId), eq(conversations.accountId, accountId)));
      if (r.status === "error" || r.status === "not_found" || r.status === "in_call" || r.status === "paused") return await finish("could_not_run", r.status === "error" ? r.error : r.status);
      if (r.status === "human" || cv?.status === "human") return await finish("handed_over");
      if (r.status === "opted_out" || r.status === "closed" || cv?.status === "closed") return await finish("closed");
      if (await outcomeNow(db, accountId, conv.conversationId, outcome)) return await finish("outcome");
      await saveCase(db, accountId, run.id, c.id, p);
    }
  } catch (e) {
    console.error("[flow-test] case failed", e);
    await finish("could_not_run", e instanceof Error ? e.message : "error");
  }
}

/** Plays cases with at most `limit` at once; the first case's first turn runs alone (one cache write for all). */
async function playAll(db: Db, st: RunState, cases: readonly FlowTestCase[], outcome: CheckContext["outcome"], limit: number) {
  if (!cases.length) return;
  let releaseFirst!: () => void;
  const firstDone = new Promise<void>((r) => { releaseFirst = r; });
  const queue = [...cases];
  const worker = async (first: boolean) => {
    if (!first) await firstDone;
    for (let c = queue.shift(); c; c = queue.shift()) {
      const isFirst = c === cases[0];
      await playCase(db, st, c, outcome, isFirst ? releaseFirst : () => undefined);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, cases.length)) }, (_, i) => worker(i === 0)));
}

/** One case's chat as the checks read it. */
export async function loadCaseRun(db: Db, accountId: string, c: FlowTestCase, p: FlowTestCaseProgress): Promise<CaseRun | null> {
  if (!p.conversationId) return null;
  const [[conv], msgs, calls] = await Promise.all([
    db.select().from(conversations).where(and(eq(conversations.id, p.conversationId), eq(conversations.accountId, accountId))),
    db.select().from(messages).where(and(eq(messages.accountId, accountId), eq(messages.conversationId, p.conversationId))).orderBy(asc(messages.createdAt), asc(messages.id)),
    db.select().from(toolCalls).where(and(eq(toolCalls.accountId, accountId), eq(toolCalls.conversationId, p.conversationId))).orderBy(asc(toolCalls.sequence)),
  ]);
  if (!conv) return null;
  const [deal] = await db.select({ fields: dealStates.fields }).from(dealStates).where(and(eq(dealStates.accountId, accountId), eq(dealStates.leadId, conv.leadId)));
  const qs = await db.select({ q: quotes, v: quoteVersions }).from(quotes)
    .innerJoin(quoteVersions, and(eq(quoteVersions.quoteId, quotes.id), eq(quoteVersions.version, quotes.currentVersion)))
    .where(and(eq(quotes.accountId, accountId), eq(quotes.leadId, conv.leadId)));
  const lines = qs.length
    ? await db.select().from(quoteLines).where(and(eq(quoteLines.accountId, accountId), inArray(quoteLines.quoteVersionId, qs.map((x) => x.v.id))))
    : [];
  const stepOf = new Map(p.steps.map((s) => [s.messageId, s.step]));
  const indexOf = new Map(msgs.map((m, i) => [m.id, i]));
  return {
    caseId: c.id, kind: c.kind, conversationId: conv.id, end: p.end, turnCap: c.turnCap,
    messages: msgs.map((m) => ({ id: m.id, actor: m.actor, body: m.body, agentVersionId: m.agentVersionId, step: stepOf.get(m.id) ?? null })),
    calls: calls.map((x) => ({
      name: x.name, outcome: x.outcome, rule: x.rule, input: x.input ?? {}, result: x.result ?? {}, at: x.messageId ? indexOf.get(x.messageId) ?? msgs.length : msgs.length,
    })),
    quotes: qs.map((x) => ({
      catalogVersionId: x.v.catalogVersionId, priceListId: x.v.priceListId ?? null,
      lines: lines.filter((l) => l.quoteVersionId === x.v.id).map((l) => ({ catalogItemId: l.catalogItemId, sku: l.sku, unitPriceMinor: l.unitPriceMinor })),
    })),
    fields: (deal?.fields ?? {}) as Record<string, { value: string }>,
  };
}

async function loadRuns(db: Db, accountId: string, suite: FlowTestSuite, progress: Record<string, FlowTestCaseProgress>): Promise<CaseRun[]> {
  const out = await Promise.all(suite.cases.map((c) => (progress[c.id] ? loadCaseRun(db, accountId, c, progress[c.id]) : Promise.resolve(null))));
  return out.filter((r): r is CaseRun => !!r);
}

/** The order forms the run's chats got stop being valid (design G): their links no longer open a form. */
async function expireForms(db: Db, accountId: string, conversationIds: readonly string[], now: Date) {
  if (!conversationIds.length) return;
  const leadRows = await db.select({ leadId: conversations.leadId }).from(conversations)
    .innerJoin(leads, and(eq(leads.id, conversations.leadId), eq(leads.isTest, true)))
    .where(and(eq(conversations.accountId, accountId), inArray(conversations.id, [...conversationIds])));
  if (!leadRows.length) return;
  await db.update(orderForms).set({ expiresAt: now })
    .where(and(eq(orderForms.accountId, accountId), inArray(orderForms.leadId, leadRows.map((l) => l.leadId)), gte(orderForms.expiresAt, now)));
}

/**
 * Executes a queued run: plays the cases that did not finish, tries each Blocker-level case a second time, writes
 * the report and ends the run (done, cancelled, or failed on an error). Never throws.
 */
export async function executeRun(db: Db, deps: FlowTestDeps, accountId: string, runId: string): Promise<FlowTestReport | null> {
  const started = nowOf(deps);
  const [claimed] = await db.update(flowTestRuns).set({ status: "running", startedAt: started })
    .where(and(runWhere(accountId, runId), eq(flowTestRuns.status, "queued"))).returning();
  if (!claimed) return null;
  try {
    const version = await versionOf(db, accountId, claimed.agentVersionId);
    if (!version) throw new Error("version not found");
    const ctx = await checkContext(db, accountId, version);
    const st: RunState = {
      run: claimed, version, deps, deadline: started.getTime() + (deps.deadlineMs ?? RUN_DEADLINE_MS),
      progress: { ...claimed.progress.cases }, stopped: null,
    };
    const limit = deps.concurrency ?? CONCURRENCY;
    const todo = claimed.suite.cases.filter((c) => st.progress[c.id]?.status !== "done");
    await playAll(db, st, todo, ctx.outcome, limit);

    // The confirming second try of each case whose Blocker-level problem no other chat showed.
    let suite = claimed.suite;
    if (!st.stopped) {
      const runs = await loadRuns(db, accountId, suite, st.progress);
      const again = casesToConfirm(runs, ctx)
        .map((id) => suite.cases.find((c) => c.id === id))
        .filter((c): c is FlowTestCase => !!c)
        .map(confirmCase)
        .filter((c) => !suite.cases.some((x) => x.id === c.id));
      if (again.length) {
        suite = { ...suite, cases: [...suite.cases, ...again] };
        for (const c of again) st.progress[c.id] = { status: "waiting", conversationId: null, turns: 0, steps: [], end: null };
        await db.update(flowTestRuns).set({ suite }).where(runWhere(accountId, runId));
        for (const c of again) await saveCase(db, accountId, runId, c.id, st.progress[c.id]);
        await playAll(db, { ...st, run: { ...st.run, suite } }, again, ctx.outcome, limit);
      }
    }

    const runs = await loadRuns(db, accountId, suite, st.progress);
    const report = buildReport({
      flowCheck: freeFlowCheck(version.playbook), cases: suite.cases, progress: st.progress, runs, ctx, callsCovered: voiceRunsFlows(version.voiceSettings).ok,
    });
    // Findings with nothing for the company to change (the report says "We've been told"): the platform is told here.
    for (const f of platformFindings(report)) console.error("[flow-test] platform finding", { accountId, runId, versionId: version.id, check: f.check, severity: f.severity, quote: f.quote, moment: f.moment });
    const convs = runConversations(claimed.progress, st.progress);
    const end = nowOf(deps);
    const [row] = await db.select({ cancel: flowTestRuns.cancelRequestedAt, progress: flowTestRuns.progress }).from(flowTestRuns).where(runWhere(accountId, runId));
    await db.update(flowTestRuns).set({
      status: row?.cancel ? "cancelled" : "done", findings: report, costMicros: await chatsCostMicros(db, accountId, convs), finishedAt: end,
      progress: { ...(row?.progress ?? { cases: {} }), cases: st.progress },
    }).where(runWhere(accountId, runId));
    await expireForms(db, accountId, convs, end);
    return report;
  } catch (e) {
    console.error("[flow-test] run failed", e);
    const end = nowOf(deps);
    await db.update(flowTestRuns).set({ status: "failed", error: "The test could not finish.", finishedAt: end }).where(runWhere(accountId, runId));
    // The order forms its chats got stop being valid here too (every way a run ends).
    const [row] = await db.select({ progress: flowTestRuns.progress }).from(flowTestRuns).where(runWhere(accountId, runId));
    await expireForms(db, accountId, runConversations(row?.progress, row?.progress.cases ?? {}), end).catch((err) => console.error("[flow-test] expire forms failed", err));
    return null;
  }
}

// ---------------------------------------------------------------------------
// Reads: the screen, the version badge, Make live
// ---------------------------------------------------------------------------

/** The latest run of a version (any status), newest first. */
export async function latestRun(db: Db, accountId: string, versionId: string): Promise<FlowTestRun | null> {
  const [r] = await db.select().from(flowTestRuns)
    .where(and(eq(flowTestRuns.accountId, accountId), eq(flowTestRuns.agentVersionId, versionId)))
    .orderBy(desc(flowTestRuns.createdAt), desc(flowTestRuns.id)).limit(1);
  return r ?? null;
}

/** The latest finished run (done) whose tested state is `hash`, on any version of the account (a saved copy counts). */
export async function latestDoneFor(db: Db, accountId: string, hash: string): Promise<FlowTestRun | null> {
  const [r] = await db.select().from(flowTestRuns)
    .where(and(eq(flowTestRuns.accountId, accountId), eq(flowTestRuns.inputHash, hash), eq(flowTestRuns.status, "done")))
    .orderBy(desc(flowTestRuns.finishedAt), desc(flowTestRuns.id)).limit(1);
  return r ?? null;
}

/** The company's title of each step of a version (for the progress lines). */
export async function runStepTitle(db: Db, accountId: string, versionId: string): Promise<(id: string) => string> {
  const v = await versionOf(db, accountId, versionId);
  const steps = v ? resolveSteps(resolveFlow((v.playbook as { flow?: unknown }).flow), (v.playbook as { stages?: unknown }).stages) : [];
  return (id) => steps.find((s) => s.id === id)?.title ?? id;
}

/** The account's draft version id, or null. */
export async function currentDraftId(db: Db, accountId: string): Promise<string | null> {
  const [d] = await db.select({ id: agentVersions.id }).from(agentVersions).where(and(eq(agentVersions.accountId, accountId), eq(agentVersions.status, "draft")));
  return d?.id ?? null;
}

/** For Make live: the version's test state. "untested": no finished run for what it is now; "blockers": open blockers. */
export async function versionTestState(db: Db, accountId: string, versionId: string): Promise<"untested" | "blockers" | "clean"> {
  return (await versionTestResult(db, accountId, versionId)).state;
}

/** versionTestState with how many blockers that test found (0 unless "blockers"), for the Make live warning. */
export async function versionTestResult(db: Db, accountId: string, versionId: string): Promise<{ state: "untested" | "blockers" | "clean"; blockers: number }> {
  const hash = await currentHash(db, accountId, versionId);
  if (!hash) return { state: "untested", blockers: 0 };
  const done = await latestDoneFor(db, accountId, hash);
  if (!done?.findings) return { state: "untested", blockers: 0 };
  // Blockers found are real even in a run that stopped early; "clean" needs a run that actually tested the version.
  if (done.findings.counts.blocker > 0) return { state: "blockers", blockers: done.findings.counts.blocker };
  return { state: reportConclusive(done.findings) ? "clean" : "untested", blockers: 0 };
}

export type FlowTestView = {
  /** The run the screen shows: an active run, else the latest finished one for the current state, else the latest of the version. */
  run: FlowTestRun | null;
  /** The shown result was made for another state of the version (the draft, catalog or prices changed since). */
  outOfDate: boolean;
  active: boolean;
  estimateMicros: number;
  chats: number;
  flowCheck: { ok: boolean; errors: string[] };
};

export async function flowTestView(db: Db, accountId: string, versionId: string, now = new Date()): Promise<FlowTestView | null> {
  const version = await versionOf(db, accountId, versionId);
  if (!version) return null;
  const [hash, active, latest] = await Promise.all([currentHash(db, accountId, versionId), activeRun(db, accountId, now), latestRun(db, accountId, versionId)]);
  const done = hash ? await latestDoneFor(db, accountId, hash) : null;
  const run = active && active.agentVersionId === versionId ? active : done ?? latest;
  const chats = 3;
  return {
    run,
    outOfDate: !!run && run.inputHash !== hash && !(active && run.id === active.id),
    active: !!active && active.agentVersionId === versionId,
    estimateMicros: estimateMicros(chats),
    chats,
    flowCheck: freeFlowCheck(version.playbook),
  };
}

/** The latest finished result per version of the account (the version badge): blockers count, or null when untested. */
export async function versionBadges(db: Db, accountId: string): Promise<Map<string, { blockers: number; warnings: number; at: Date | null }>> {
  const rows = await db.select({ versionId: flowTestRuns.agentVersionId, findings: flowTestRuns.findings, finishedAt: flowTestRuns.finishedAt }).from(flowTestRuns)
    .where(and(eq(flowTestRuns.accountId, accountId), eq(flowTestRuns.status, "done")))
    .orderBy(desc(flowTestRuns.finishedAt)).limit(200);
  const out = new Map<string, { blockers: number; warnings: number; at: Date | null }>();
  const seen = new Set<string>();
  for (const r of rows) {
    if (seen.has(r.versionId) || !r.findings) continue;
    seen.add(r.versionId);
    // The latest run stopped early or no chat ran, with no Blocker: the version reads untested (no badge), not clean.
    if (r.findings.counts.blocker === 0 && !reportConclusive(r.findings)) continue;
    out.set(r.versionId, { blockers: r.findings.counts.blocker, warnings: r.findings.counts.warning, at: r.finishedAt });
  }
  return out;
}
