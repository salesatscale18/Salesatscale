/**
 * The free part of the eval's update scenario (scripts/eval-analysis.ts --scenario update), for both fixture
 * companies: run 1 replayed from the recorded 13 Dec baseline (ScriptedPipelineLlm; no model is called), every
 * decision of the update key found in it and applied through the real service functions, the sources changed through
 * the real intake, and the plan of run 2. For Company A, run 2 then runs with a scripted reply and is scored with the
 * free token matcher, so the scoring path the paid run takes is exercised.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { users } from "@/db/schema";
import type { Actor } from "@/lib/accounts/audit";
import { ensureDraftVersion } from "@/lib/agent/service";
import { ScriptedPipelineLlm } from "@/lib/pipeline/llm";
import { FACTS_TOOL, PLAYBOOK_TOOL } from "@/lib/pipeline/prompts/system";
import { analyzeSources, latestSuggestions, planAnalysis } from "@/lib/pipeline/service";
import { UPDATE_BASELINE_DIR, type Recording } from "../../scripts/eval-analysis/estimate";
import { createTestDb, type TestDb } from "../helpers/db";
import { loadEvalInput } from "../helpers/analysis-load";
import { scoreUpdate } from "../helpers/analysis-update-eval";
import { tokenMatcher } from "../helpers/analysis-eval";
import { applyDecisions, changeSources, replayFirstRun, resolveDecisions, run2Suggestions, type ResolvedDecisions } from "../helpers/analysis-update";
import { evidenceFinder } from "../fixtures/analysis/scripted";
import type { SeededCompany } from "../fixtures/analysis/seed";
import { COMPANY_A } from "../fixtures/analysis/company-a/sources";
import { COMPANY_B } from "../fixtures/analysis/company-b/sources";
import { KEY_A } from "../fixtures/analysis/company-a/key";
import { UPDATE_KEY_A } from "../fixtures/analysis/company-a/update/update-key";
import { UPDATE_KEY_B } from "../fixtures/analysis/company-b/update/update-key";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let actor: Actor;
const state: Record<"a" | "b", { seeded: SeededCompany; decisions: ResolvedDecisions; changed: { changed: string; added: string } }> = {} as never;
const recording = (id: "a" | "b") => JSON.parse(readFileSync(join(UPDATE_BASELINE_DIR, `company-${id}`, "recording.json"), "utf8")) as Recording;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  const [me] = await db.insert(users).values({ clerkId: "u-upd-sc", email: "upd-sc@x.test", firstName: "U", role: "super_admin" }).returning();
  actor = { userId: me.id, actingAs: false };
  for (const [id, company, key] of [["a", COMPANY_A, UPDATE_KEY_A], ["b", COMPANY_B, UPDATE_KEY_B]] as const) {
    const seeded = await replayFirstRun(db, actor, company, recording(id));
    const decisions = await resolveDecisions(db, seeded.accountId, key);
    await applyDecisions(db, actor, seeded.accountId, decisions, new Date(Date.UTC(2026, 11, 14, 9)));
    state[id] = { seeded, decisions, changed: await changeSources(db, actor, seeded, company, key) };
  }
}, 60_000);
afterAll(async () => t.close());

describe("update scenario: the free setup", () => {
  for (const id of ["a", "b"] as const) {
    it(`company ${id}: every decision of the update key is found in the replayed run 1 and applied`, async () => {
      const { seeded, decisions } = state[id];
      expect(decisions.missing).toEqual([]);
      const key = id === "a" ? UPDATE_KEY_A : UPDATE_KEY_B;
      expect([decisions.remove.length, decisions.rewrite.length, decisions.accept.length, decisions.waiting.length]).toEqual([key.remove.length, key.rewrite.length, key.accept.length, key.waiting.length]);
      const { items } = await latestSuggestions(db, seeded.accountId);
      const status = (ids: { id: string }[]) => ids.map((x) => items.find((s) => s.id === x.id)?.status);
      expect(new Set(status(decisions.remove))).toEqual(new Set(["rejected"]));
      expect(new Set(status(decisions.rewrite))).toEqual(new Set(["edited"]));
      expect(new Set(status(decisions.accept))).toEqual(new Set(["accepted"]));
      expect(new Set(status(decisions.waiting))).toEqual(new Set(["suggested"]));
      expect(items.filter((s) => decisions.accept.some((x) => x.id === s.id)).every((s) => s.inDraft === true)).toBe(true);
    });

    it(`company ${id}: run 2 reads the changed and the new source in stage 1, and stage 2 is told which they are`, async () => {
      const { seeded, changed } = state[id];
      const plan = (await planAnalysis(db, seeded.accountId, process.env, { store: null }))!;
      expect(plan.factsScope).toBe("changed");
      expect(plan.factsSources.map((s) => s.id).sort()).toEqual([changed.changed, changed.added].sort());
      expect(plan.facts.reuse).toBe(false);
      expect(plan.estimate.stages.map((s) => s.stage)).toEqual(["facts", "playbook", "same_meaning"]);
    });
  }

  it("company A: run 2 with a scripted reply is scored (token matcher): the update named, the removed rule caught, a waiting item returned", async () => {
    const { seeded, decisions } = state.a;
    const ev = evidenceFinder(seeded);
    const neverDo = (await ensureDraftVersion(db, seeded.accountId)).playbook.neverDo;
    const old = neverDo.find((r) => /discount on a monthly plan/i.test(r))!;
    const removedRule = decisions.remove.find((r) => r.kind === "never")!;
    const llm = new ScriptedPipelineLlm([
      () => ({ tool: { name: FACTS_TOOL, input: { facts: [], contradictions: [], gaps: [], source_about: [], customer_specific: [] } } }),
      () => ({ tool: { name: PLAYBOOK_TOOL, input: {
        never: [
          { rule: "Never offer a discount on a monthly plan of one or two locations.", rule_he: "", updates: old, evidence: [ev("owner-note", "Monthly plans of one or two locations get no discount")] },
          // The removed rule, word for word: it arrives as removed (the code catches the same content).
          { rule: removedRule.text, rule_he: "", evidence: [ev("call-2", "Saturdays are crazy")] },
        ],
        objections: [{ objection: "Our patients are older and will not book online, they want to call.", objection_he: "", answer: "Phone bookings go into the same calendar.", answer_he: "", outcome: "", evidence: [ev("call-4", "They will not book online, they want to call")] }],
        discovery_questions: [{ label: "Hardest part", question: "What was the hardest part for the team?", question_he: "", role: "helpful", asked_in_calls: 1, evidence: [ev("call-3", "What was the hardest part for the team?")] }],
      } } }),
    ]);
    const r = await analyzeSources(db, llm, seeded.accountId, { store: null });
    expect(r.failed).toBeNull();
    const run2 = await run2Suggestions(db, seeded.accountId);
    const full = await loadEvalInput(db, seeded, "a");
    const report = await scoreUpdate({
      company: "a", run2: run2.suggestions, updatesUnmatched: run2.updatesUnmatched,
      earlier: { removed: decisions.remove, waiting: decisions.waiting }, corpus: { sources: full.sources, sections: full.sections }, facts: full.facts,
    }, UPDATE_KEY_A, KEY_A.mustNotAppear, tokenMatcher());
    expect(report.updates).toMatchObject({ expected: 1, found: 1, withUpdates: 1 });
    expect(report.removedReturned.returned.map((x) => x.caughtByCode)).toEqual([true]);
    expect(report.waitingReturned.returned.map((x) => x.gist)).toEqual(["What was the hardest part for the team?"]);
    expect(report.additions).toMatchObject({ expected: 2, found: 1 });
    expect(report.evidence.rate).toBe(1);
    expect(report.counts).toMatchObject({ suggestions: 4, arrivedAsRemoved: 1, withUpdates: 1, updatesUnmatched: 0 });
  });
});
