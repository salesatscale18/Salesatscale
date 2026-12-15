/**
 * Updates to a company's sources after a first analysis (docs/analysis-plan.md section 4, T0 "Update scenarios"), on
 * Company A with the scripted model (ScriptedPipelineLlm; no model is called). Each test pins today's behaviour:
 * - a new source: stage 1 reads only it, stage 2 reads the whole corpus;
 * - a source edited: its text_hash is cleared; its approved facts stay approved and live, and the ones whose quote
 *   is gone from the new text are marked for the owner to check (gap C3, mark only: lib/pipeline/source-flags.ts);
 * - a source deleted: its approved facts stay approved with source_id null and merged playbook items stay, and both are
 *   marked for the owner to check (gap C3, mark only);
 * - a re-run after a rejection: what happens to the rejected suggestion and to the earlier run's items (gap C1; the
 *   suggestion carry-over of lib/pipeline/identity.ts and playbook_suggestions.in_draft, on main since f4505f49).
 * Runs in order: each test builds on the state the one before left.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { knowledgeFacts, playbookSuggestions, sources, users } from "@/db/schema";
import type { Actor } from "@/lib/accounts/audit";
import { ensureDraftVersion } from "@/lib/agent/service";
import { ScriptedPipelineLlm } from "@/lib/pipeline/llm";
import { FACTS_TOOL, PLAYBOOK_TOOL } from "@/lib/pipeline/prompts/system";
import { LOW_RISK_KINDS } from "@/lib/pipeline/risk";
import {
  acceptAllSuggestions, analyzeSources, approveAllSuggestedFacts, decideSuggestion, latestSuggestions, listRuns, planAnalysis, runData,
  saveSuggestionsToDraft, type PlaybookRunResult,
} from "@/lib/pipeline/service";
import { deleteImpact, openSourceFlags } from "@/lib/pipeline/source-flags";
import { addNote, deleteSource, listSections, updateNote } from "@/lib/sources/service";
import { createTestDb, type TestDb } from "../helpers/db";
import { COMPANY_A } from "../fixtures/analysis/company-a/sources";
import { createFixtureAccount, seedFixtureSources, type SeededCompany } from "../fixtures/analysis/seed";
import { factsReplyA, playbookReplyA } from "../fixtures/analysis/scripted";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let actor: Actor;
let a: SeededCompany;
let acc: string;
let holidayId: string;
/** The never-do rule the owner rejects after the first run. */
const REJECTED_RULE = "give a discount on a monthly plan";
let firstRunId: string;

const HOLIDAY = "On public holidays support answers by email only, within one working day.";
const holidayFacts = async () => {
  const [sec] = await listSections(db, acc, holidayId);
  return {
    facts: [{ topic: "Support", statement: "On public holidays support answers by email only.", language: "en", customer_specific: false, known_fact_id: "", evidence: [{ source_id: holidayId, locator: sec.locator, quote: "On public holidays support answers by email only" }] }],
    contradictions: [], gaps: [], source_about: [{ source_id: holidayId, about: "Holiday support hours" }], customer_specific: [],
  };
};

/** One analysis with the scripted replies the plan calls for (stage 1 only when it is not reused). */
async function run(facts: () => Promise<unknown> | unknown) {
  const plan = (await planAnalysis(db, acc, process.env, { store: null }))!;
  const script = [
    ...(plan.facts.reuse ? [] : [async () => ({ tool: { name: FACTS_TOOL, input: await facts() } })]),
    () => ({ tool: { name: PLAYBOOK_TOOL, input: playbookReplyA(a) } }),
  ];
  const steps: unknown[] = [];
  for (const s of script) steps.push(await s());
  const llm = new ScriptedPipelineLlm(steps.map((x) => () => x as { tool: { name: string; input: unknown } }));
  const r = await analyzeSources(db, llm, acc, { store: null });
  if (r.failed) throw new Error(r.failed);
  return { plan, llm, r };
}

const factsOf = (sourceId: string) => db.select().from(knowledgeFacts).where(and(eq(knowledgeFacts.accountId, acc), eq(knowledgeFacts.sourceId, sourceId)));

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  const [me] = await db.insert(users).values({ clerkId: "u-upd", email: "upd@x.test", firstName: "U", role: "super_admin" }).returning();
  actor = { userId: me.id, actingAs: false };
  acc = (await createFixtureAccount(db, actor, COMPANY_A)).id;
  a = await seedFixtureSources(db, actor, acc, COMPANY_A);
  // The first analysis, reviewed: facts approved, low-risk items accepted, one never-do rule rejected, saved.
  await run(() => factsReplyA(a));
  await approveAllSuggestedFacts(db, acc);
  await acceptAllSuggestions(db, actor, acc, [...LOW_RISK_KINDS]);
  const { run: r1, items } = await latestSuggestions(db, acc);
  firstRunId = r1!.id;
  const rule = items.find((s) => s.payload.kind === "never" && s.payload.rule === REJECTED_RULE)!;
  await decideSuggestion(db, actor, acc, rule.id, "rejected");
  await saveSuggestionsToDraft(db, actor, acc);
});
afterAll(async () => t.close());

describe("updates after the first analysis", () => {
  it("a new source: stage 1 reads only the new source, stage 2 reads the whole corpus", async () => {
    holidayId = (await addNote(db, actor, acc, { title: "Holiday support", body: HOLIDAY })).id;
    const { plan, llm, r } = await run(holidayFacts);
    expect(plan.factsScope).toBe("changed");
    expect(plan.factsSources.map((s) => s.id)).toEqual([holidayId]);
    expect(r.facts).toMatchObject({ reused: false, added: 1 });
    const [factsReq, playbookReq] = llm.requests;
    expect(factsReq.corpus).toContain(holidayId);
    for (const id of Object.values(a.ids).filter((id) => id !== a.ids["price-sheet"])) {
      expect(factsReq.corpus).not.toContain(id);
      expect(playbookReq.corpus).toContain(id);
    }
    expect(playbookReq.corpus).toContain(holidayId);
    await approveAllSuggestedFacts(db, acc);
    expect((await factsOf(holidayId)).map((f) => f.status)).toEqual(["approved"]);
  });

  it("a source edited: text_hash is cleared and it counts as changed; its approved facts stay approved and live, and are marked to check (gap C3)", async () => {
    const before = await openSourceFlags(db, acc);
    expect(before).toEqual([]);
    await updateNote(db, acc, holidayId, { title: "Holiday support", body: "On public holidays there is no support at all." });
    const [src] = await db.select({ textHash: sources.textHash }).from(sources).where(eq(sources.id, holidayId));
    expect(src.textHash).toBeNull();
    const plan = (await planAnalysis(db, acc, process.env, { store: null }))!;
    expect(plan.changed).toBe(1);
    expect(plan.factsSources.map((s) => s.id)).toEqual([holidayId]);
    // The fact from the old text still says what the text no longer says, and the agent can still find it (mark only)...
    const facts = await factsOf(holidayId);
    expect(facts.map((f) => [f.statement, f.status])).toEqual([["On public holidays support answers by email only.", "approved"]]);
    // ...but it is now marked for the owner to check, with the quote that is gone from the new text.
    const flags = await openSourceFlags(db, acc);
    expect(flags.map((f) => [f.targetType, f.targetId, f.reason, f.sourceId, f.sourceTitle])).toEqual([["fact", facts[0].id, "source_changed", holidayId, "Holiday support"]]);
    expect(flags[0].detail).toMatchObject({ quote: "On public holidays support answers by email only" });
  });

  it("a source deleted: its approved facts stay approved with no source and playbook items merged from it stay in the draft; both are marked to check (gap C3)", async () => {
    const sheet = a.ids["product-sheet"];
    const before = (await factsOf(sheet)).filter((f) => f.status === "approved").map((f) => f.id);
    expect(before.length).toBe(9); // its tenth fact is a side of the open notice-period contradiction (still suggested)
    const pbBefore = (await ensureDraftVersion(db, acc)).playbook;
    const impact = await deleteImpact(db, acc, sheet);
    expect(await deleteSource(db, acc, sheet, { store: null })).toBe(true);
    const after = await db.select().from(knowledgeFacts).where(and(eq(knowledgeFacts.accountId, acc)));
    const kept = after.filter((f) => before.includes(f.id));
    expect(kept.map((f) => [f.status, f.sourceId])).toEqual(before.map(() => ["approved", null]));
    const pb = (await ensureDraftVersion(db, acc)).playbook;
    // Nothing is removed: the playbook is the same as before the delete. The play fact and the field the analysis took
    // from the product sheet are still in the draft, still labelled with it.
    expect(pb).toEqual(pbBefore);
    expect(pb.plays?.value?.facts?.[0]).toEqual({ text: "Businesses that switch on reminders usually see no-shows fall by about half within two months.", source: "Clearline product sheet.md Text reminders" });
    expect(pb.fields.map((f) => f.key)).toContain("locations");
    // Every one of its approved facts, and the playbook items only it supported, are marked "source deleted".
    const flags = (await openSourceFlags(db, acc)).filter((f) => f.reason === "source_deleted");
    expect(flags.every((f) => f.sourceTitle === "Clearline product sheet.md" && !f.sourceExists)).toBe(true);
    expect(flags.filter((f) => f.targetType === "fact").map((f) => f.targetId).sort()).toEqual([...before].sort());
    const items = flags.filter((f) => f.targetType === "suggestion");
    expect(items.length).toBe(impact.playbook);
    expect(items.length).toBeGreaterThan(0);
    expect(impact.facts).toBe(9);
    // The marks are on what is still live: the flagged facts are still approved.
    expect(flags.filter((f) => f.targetType === "fact").every((f) => f.targetType === "fact" && f.fact.status === "approved")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// C1: suggestions across runs. Kept in one block: the carry-over on main (f4505f49: lib/pipeline/identity.ts,
// playbook_suggestions.in_draft, mergeSuggestionsReport) decides these; update here when it changes.
// ---------------------------------------------------------------------------

describe("C1: suggestions across runs (carry-over as on main since f4505f49)", () => {
  it("re-run after a rejection: the rejected rule arrives as removed (rejected), not as a new suggestion", async () => {
    const { run: latest, items } = await latestSuggestions(db, acc);
    expect(latest!.id).not.toBe(firstRunId);
    const same = items.filter((s) => s.payload.kind === "never" && s.payload.rule === REJECTED_RULE);
    expect(same.map((s) => [s.runId === latest!.id, s.status])).toEqual([[true, "rejected"]]);
    const runs = (await listRuns(db, acc, 20)).filter((r) => r.kind === "playbook" && r.status === "done");
    // Each re-run since the rejection counted it as removed before.
    expect(runs.map((r) => (runData(r)?.result as PlaybookRunResult).removedBefore ?? null)).toEqual([1, 0]);
  });

  it("items the first run left undecided are not shown twice: the newer run's same target replaces them", async () => {
    const { run: latest, items, carried } = await latestSuggestions(db, acc);
    // The first run's undecided goal and opener have the same target as the newer run's: the newer one is shown.
    expect(items.filter((s) => s.kind === "goal").map((s) => s.runId === latest!.id)).toEqual([true]);
    expect(items.filter((s) => s.kind === "opener").map((s) => s.runId === latest!.id)).toEqual([true]);
    // Nothing of the first run is carried: every item it left open has a newer version or is already in the draft.
    expect([...carried]).toEqual([]);
    const firstRunOpen = await db.select().from(playbookSuggestions).where(and(eq(playbookSuggestions.accountId, acc), eq(playbookSuggestions.runId, firstRunId), eq(playbookSuggestions.status, "suggested")));
    expect(firstRunOpen.length).toBeGreaterThan(0);
  });

  it("items accepted and saved after the first run are not merged again by a later save", async () => {
    const before = (await ensureDraftVersion(db, acc)).playbook;
    const r = await saveSuggestionsToDraft(db, actor, acc);
    expect(r).toMatchObject({ merged: 0, notMerged: 0 });
    expect((await ensureDraftVersion(db, acc)).playbook).toEqual(before);
  });
});
