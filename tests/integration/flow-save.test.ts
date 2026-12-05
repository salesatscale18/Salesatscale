/**
 * The conversation flow on the agent version (flow engine phase 2, push 2a): saveDraftFlow checks and stores it; every
 * other save path keeps it (the playbook form, a row change, a play, the sales settings, Save version, Make live,
 * Start from this version, Undo); the sales settings save refuses "Only with a quote" for a flow without a Quote step;
 * Compare shows what changed. Push 2b: Understand's number of questions is saved as the question budget; the params not
 * exposed yet are refused (what the chat then runs: tests/integration/flow-resolve.test.ts). No model call.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { agentVersions, users, type Playbook } from "@/db/schema";
import { ensureDraftVersion, makeLive, saveDraftPlaybook, saveVersion, startFromVersion, undoMakeLive } from "@/lib/agent/service";
import { saveDraftFlow, saveDraftSalesSettings, savePlaybookChange, savePlaybookForm, savePlayForm } from "@/lib/agent/playbook-save";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { diffVersions, type Seg, type VersionContent } from "@/lib/agent/version-diff";
import { FLOW_CHECK_MESSAGES as M, SALES_STAGE_IDS, type StoredFlow } from "@/lib/sales-core";
import { createTestDb, type TestDb } from "../helpers/db";
import { seedChatBenchAccount } from "../helpers/chat-benchmark";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let userId: string;
const actor = () => ({ userId, actingAs: false });

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  const [u] = await db.insert(users).values({ clerkId: "c_flow_save", email: "flow-save@platform.test", role: "super_admin" }).returning();
  userId = u.id;
}, 60_000);
afterAll(async () => t?.close());

const steps = (over: Record<string, Record<string, unknown>> = {}) => SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...over[id] }));
/** Recommend off, and one Understand param: what the store keeps (only what differs). */
const NO_RECOMMEND: StoredFlow = {
  v: 1,
  steps: [
    { id: "open", kind: "open" },
    { id: "understand", kind: "understand", params: { questionsWhenNothingMissing: 2 } },
    { id: "recommend", kind: "recommend", on: false },
    { id: "quote_close", kind: "quote_close" },
    { id: "order_form", kind: "order_form" },
    { id: "after", kind: "after" },
  ],
};
const draftOf = (acc: string) => ensureDraftVersion(db, acc);
const storedFlow = async (acc: string) => ((await draftOf(acc)).playbook as { flow?: unknown }).flow;
const versionFlow = async (id: string) => ((await db.select().from(agentVersions).where(eq(agentVersions.id, id)))[0]!.playbook as { flow?: unknown }).flow;

describe("saveDraftFlow", () => {
  it("checks the flow, stores only what differs, and stores the standard flow as nothing", async () => {
    const acc = await seedChatBenchAccount(db, userId, "Flowcheck");
    const before = (await draftOf(acc)).playbook;
    // Refused: nothing written, errors keyed flow / flow.outcome / flow.steps.<id>[.<param>].
    expect(await saveDraftFlow(db, acc, { v: 1, steps: steps({ open: { on: false } }), outcome: "quote_given" })).toEqual({
      ok: false, errors: { "flow.outcome": M.outcomeNotYet, "flow.steps.open": M.openFirst },
    });
    expect(await saveDraftFlow(db, acc, { v: 1, steps: steps({ understand: { params: { questionsWhenNothingMissing: 9 } } }) })).toEqual({
      ok: false, errors: { "flow.steps.understand.questionsWhenNothingMissing": M.wholeNumber(1, 6) },
    });
    expect(await saveDraftFlow(db, acc, "junk")).toEqual({ ok: false, errors: { flow: M.unreadable } });
    expect((await draftOf(acc)).playbook).toEqual(before);
    // Accepted: stored as checked, with its notes; the rest of the playbook as it was.
    expect(await saveDraftFlow(db, acc, { v: 1, steps: steps({ recommend: { on: false }, understand: { params: { questionsWhenNothingMissing: 2, exchangesWhenNothingMissing: 2 } } }) }))
      .toEqual({ ok: true, notes: [M.noteNoRecommend] });
    expect(await storedFlow(acc)).toEqual(NO_RECOMMEND);
    const { flow: _f, ...rest } = (await draftOf(acc)).playbook as Playbook & { flow?: unknown };
    void _f;
    expect(rest).toEqual(before);
    // The standard flow, stored explicitly, removes the key; so does nothing.
    expect(await saveDraftFlow(db, acc, { v: 1, outcome: "paid_on_call", steps: steps({ open: { on: true } }) })).toEqual({ ok: true, notes: [] });
    expect(Object.hasOwn((await draftOf(acc)).playbook, "flow")).toBe(false);
    expect(await saveDraftFlow(db, acc, NO_RECOMMEND)).toEqual({ ok: true, notes: [M.noteNoRecommend] });
    expect(await saveDraftFlow(db, acc, null)).toEqual({ ok: true, notes: [] });
    expect(Object.hasOwn((await draftOf(acc)).playbook, "flow")).toBe(false);
  });

  it("push 2b: Understand's number of questions is saved as the question budget; the params not exposed yet are refused", async () => {
    const acc = await seedChatBenchAccount(db, userId, "Flowbudget");
    const before = (await draftOf(acc)).playbook;
    for (const [params, key, msg] of [
      [{ afterQuestions: 7 }, "afterQuestions", M.wholeNumber(2, 6)], [{ ceiling: 4 }, "ceiling", M.settingNotYet],
      [{ exchangesWhenNothingMissing: 3 }, "exchangesWhenNothingMissing", M.settingNotYet], [{ factsKnown: false }, "factsKnown", M.settingNotYet],
    ] as const) {
      expect(await saveDraftFlow(db, acc, { v: 1, steps: steps({ understand: { params } }) })).toEqual({ ok: false, errors: { [`flow.steps.understand.${key}`]: msg } });
    }
    expect((await draftOf(acc)).playbook).toEqual(before);
    // The standard flow with 5 questions: no flow stored, the budget written.
    expect(await saveDraftFlow(db, acc, { v: 1, steps: steps({ understand: { params: { afterQuestions: 5 } } }) })).toEqual({ ok: true, notes: [] });
    expect(Object.hasOwn((await draftOf(acc)).playbook, "flow")).toBe(false);
    expect((await draftOf(acc)).playbook.questionBudget).toBe(5);
    // A flow without the number keeps the budget as stored.
    expect(await saveDraftFlow(db, acc, NO_RECOMMEND)).toMatchObject({ ok: true });
    expect((await draftOf(acc)).playbook.questionBudget).toBe(5);
    expect(await storedFlow(acc)).toEqual(NO_RECOMMEND);
  });

  it("checks against the playbook: 'Only with a quote' and the stage names", async () => {
    const acc = await seedChatBenchAccount(db, userId, "Flowctx", { settings: { unit_prices_when: "with_quote_only" } });
    expect(await saveDraftFlow(db, acc, NO_RECOMMEND)).toEqual({ ok: true, notes: [M.noteNoRecommend] });
    const draft = (await draftOf(acc)).playbook;
    await saveDraftPlaybook(db, acc, { ...draft, stages: { understand: { title: "Open" } } } as Parameters<typeof saveDraftPlaybook>[2]);
    expect(await saveDraftFlow(db, acc, NO_RECOMMEND)).toEqual({ ok: false, errors: { "flow.steps.understand": M.sameName } });
  });
});

describe("every save path keeps the flow", () => {
  it("the playbook form, a row change, a play and the sales settings", async () => {
    const acc = await seedChatBenchAccount(db, userId, "Flowkeep");
    expect(await saveDraftFlow(db, acc, NO_RECOMMEND)).toMatchObject({ ok: true });
    const pb = (await draftOf(acc)).playbook;
    const form: [string, string][] = [
      ["agentName", pb.agentName], ["goal", pb.goal], ["tone", "Warm and short."], ["maxDiscount", "7"],
      ["offerMeetingWhen", pb.offerMeetingWhen], ["handOffWhen", pb.handOffWhen], ["orderForm", "on"],
      ...pb.fields.flatMap((f, i) => [[`field.${i}.key`, f.key], [`field.${i}.label`, f.label], [`field.${i}.stage`, f.stage]] as [string, string][]),
    ];
    expect(await savePlaybookForm(db, acc, form)).toEqual({ ok: true });
    expect(await storedFlow(acc)).toEqual(NO_RECOMMEND);
    expect(await savePlaybookChange(db, acc, { kind: "set", values: { tone: "Friendly." } })).toEqual({ ok: true });
    expect(await storedFlow(acc)).toEqual(NO_RECOMMEND);
    expect(await savePlayForm(db, acc, "competitor", [["play.competitor.fact.0.text", "We log every 5 minutes."]])).toEqual({ ok: true });
    expect(await storedFlow(acc)).toEqual(NO_RECOMMEND);
    expect(await saveDraftSalesSettings(db, acc, { unit_prices_when: "second_ask" })).toEqual({ ok: true });
    expect(await storedFlow(acc)).toEqual(NO_RECOMMEND);
    expect(await saveDraftSalesSettings(db, acc, null)).toEqual({ ok: true });
    expect(await storedFlow(acc)).toEqual(NO_RECOMMEND);
  });

  it("Save version, Make live, Undo and Start from this version", async () => {
    const acc = await seedChatBenchAccount(db, userId, "Flowversions");
    expect(await saveDraftFlow(db, acc, NO_RECOMMEND)).toMatchObject({ ok: true });
    const v1 = (await saveVersion(db, actor(), acc, "No recommend"))!;
    expect(await versionFlow(v1.versionId)).toEqual(NO_RECOMMEND);
    // The new draft is a copy.
    expect(await storedFlow(acc)).toEqual(NO_RECOMMEND);
    expect((await makeLive(db, actor(), acc, v1.versionId, { checks: false })).ok).toBe(true);
    const [live1] = await db.select().from(agentVersions).where(and(eq(agentVersions.accountId, acc), eq(agentVersions.status, "live")));
    expect((live1!.playbook as { flow?: unknown }).flow).toEqual(NO_RECOMMEND);
    // A second version with the standard flow, made live, then undone: the first is live again, its flow as saved.
    expect(await saveDraftFlow(db, acc, null)).toEqual({ ok: true, notes: [] });
    const v2 = (await saveVersion(db, actor(), acc, "Standard"))!;
    expect(await versionFlow(v2.versionId)).toBeUndefined();
    expect((await makeLive(db, actor(), acc, v2.versionId, { checks: false })).ok).toBe(true);
    expect((await undoMakeLive(db, actor(), acc, v1.versionId)).ok).toBe(true);
    const [live] = await db.select().from(agentVersions).where(and(eq(agentVersions.accountId, acc), eq(agentVersions.status, "live")));
    expect(live!.id).toBe(v1.versionId);
    expect((live!.playbook as { flow?: unknown }).flow).toEqual(NO_RECOMMEND);
    // Start from this version: the draft takes v1's flow.
    expect(await storedFlow(acc)).toBeUndefined();
    expect(await startFromVersion(db, actor(), acc, v1.versionId)).not.toBeNull();
    expect(await storedFlow(acc)).toEqual(NO_RECOMMEND);
  });
});

describe("the sales settings save checks the stored flow (rule 12)", () => {
  it("'Only with a quote' is refused for a flow without a Quote step; other settings are fine", async () => {
    const acc = await seedChatBenchAccount(db, userId, "Flowprices");
    // A flow without a Quote step cannot be saved through the flow check today (the ending needs it), so it is
    // stored as a whole write, as an older or later draft might hold one.
    const draft = (await draftOf(acc)).playbook;
    const noQuote = { v: 1, steps: steps({ quote_close: { on: false }, order_form: { on: false }, after: { on: false } }) };
    await saveDraftPlaybook(db, acc, { ...draft, flow: noQuote } as Parameters<typeof saveDraftPlaybook>[2]);
    const before = (await draftOf(acc)).playbook;
    expect(await saveDraftSalesSettings(db, acc, { unit_prices_when: "with_quote_only" })).toEqual({
      ok: false, errors: { "settings.unit_prices_when": M.quoteOnlyNeedsQuote },
    });
    expect((await draftOf(acc)).playbook).toEqual(before);
    expect(await saveDraftSalesSettings(db, acc, { unit_prices_when: "second_ask" })).toEqual({ ok: true });
    // With the standard flow (no flow stored) it is fine.
    const acc2 = await seedChatBenchAccount(db, userId, "Flowprices2");
    expect(await saveDraftSalesSettings(db, acc2, { unit_prices_when: "with_quote_only" })).toEqual({ ok: true });
  });
});

describe("Compare versions: the flow", () => {
  const opts = { platformDetails: false, voiceModel: { before: "m", after: "m" } };
  const version = (playbook: Playbook): VersionContent => ({ playbook, model: "claude-x", effort: "medium", voiceSettings: null });
  const text = (segs: Seg[] | null) => (segs ?? []).map((s) => s.text).join("");
  const rows = (a: Playbook, b: Playbook) => diffVersions(version(a), version(b), opts).map((r) => [r.area, r.item, r.kind, text(r.before), text(r.after)]);
  const base = () => defaultPlaybook("Acme", 700);
  const withFlow = (flow: unknown) => ({ ...base(), flow }) as unknown as Playbook;

  it("absent, the standard flow stored explicitly, and a flow that cannot be read compare equal: no row", () => {
    expect(rows(base(), withFlow({ v: 1, steps: steps() }))).toEqual([]);
    expect(rows(base(), withFlow({ v: 1, outcome: "paid_on_call", steps: steps({ open: { on: true } }) }))).toEqual([]);
    expect(rows(base(), withFlow("junk"))).toEqual([]);
  });

  it("a step switched off and a param, in words under Conversation stages", () => {
    expect(rows(base(), withFlow(NO_RECOMMEND))).toEqual([
      ["stages", "Conversation flow · Understand · questions when nothing is missing", "changed", "1", "2"],
      ["stages", "Conversation flow · Recommend · on", "changed", "Yes", "No"],
    ]);
    expect(rows(withFlow(NO_RECOMMEND), withFlow(NO_RECOMMEND))).toEqual([]);
  });
});
