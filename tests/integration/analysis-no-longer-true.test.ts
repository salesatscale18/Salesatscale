/**
 * playbook-v8 `no_longer_true` through analyzeSources, with the scripted model (ScriptedPipelineLlm; no model is
 * called), on Company A: a first analysis keeps none; after the owner saved a never-do rule and the owner's note
 * changed, the second analysis keeps the rule the note now contradicts and drops what an unchanged source or an
 * unknown item would claim. The kept list is on the run's result, ready for a flags table; nothing else changes.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor } from "@/lib/accounts/audit";
import { users } from "@/db/schema";
import { ensureDraftVersion } from "@/lib/agent/service";
import { suggestionItemText } from "@/lib/pipeline/identity";
import { ScriptedPipelineLlm } from "@/lib/pipeline/llm";
import { FACTS_TOOL, PLAYBOOK_TOOL } from "@/lib/pipeline/prompts/system";
import {
  analyzeSources, approveAllSuggestedFacts, decideSuggestion, latestSuggestions, listRuns, runData, saveSuggestionsToDraft, type PlaybookRunResult,
} from "@/lib/pipeline/service";
import { updateNote } from "@/lib/sources/service";
import { createTestDb, type TestDb } from "../helpers/db";
import { COMPANY_A } from "../fixtures/analysis/company-a/sources";
import { createFixtureAccount, readFixture, seedFixtureSources, seededState, type SeededCompany } from "../fixtures/analysis/seed";
import { evidenceFinder, factsReplyA, playbookReplyA } from "../fixtures/analysis/scripted";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let actor: Actor;
let a: SeededCompany;
let acc: string;

const RULE = "give a discount on a monthly plan";
const lastPlaybookRun = async () => {
  const [run] = (await listRuns(db, acc, 10)).filter((r) => r.kind === "playbook" && r.status === "done");
  return runData(run)?.result as PlaybookRunResult;
};

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  const [me] = await db.insert(users).values({ clerkId: "u-nlt", email: "nlt@x.test", firstName: "N", role: "super_admin" }).returning();
  actor = { userId: me.id, actingAs: false };
  acc = (await createFixtureAccount(db, actor, COMPANY_A)).id;
  a = await seedFixtureSources(db, actor, acc, COMPANY_A);
});
afterAll(async () => t.close());

describe("no_longer_true through the analysis", () => {
  it("a first analysis keeps none: there is no earlier playbook to contradict", async () => {
    const ev = evidenceFinder(a);
    const llm = new ScriptedPipelineLlm([
      () => ({ tool: { name: FACTS_TOOL, input: factsReplyA(a) } }),
      () => ({ tool: { name: PLAYBOOK_TOOL, input: {
        ...playbookReplyA(a),
        no_longer_true: [{ kind: "tone", text: "x", why: "y", evidence: [ev("website", "Your customers book a free slot themselves, day or night")] }],
      } } }),
    ]);
    expect((await analyzeSources(db, llm, acc, { store: null })).failed).toBeNull();
    const r = await lastPlaybookRun();
    expect(r.noLongerTrue).toEqual([]);
    expect(r.noLongerTrueDropped).toMatchObject({ firstAnalysis: 1 });
  });

  it("the owner saves the never-do rule; the owner's note changes", async () => {
    await approveAllSuggestedFacts(db, acc);
    const { items } = await latestSuggestions(db, acc);
    const rule = items.find((s) => s.kind === "never" && suggestionItemText(s.payload) === RULE)!;
    await decideSuggestion(db, actor, acc, rule.id, "accepted");
    await saveSuggestionsToDraft(db, actor, acc);
    expect((await ensureDraftVersion(db, acc)).playbook.neverDo).toContain(RULE);
    await updateNote(db, acc, a.ids["owner-note"], { title: "Two rules from the owner", body: readFixture(COMPANY_A, "update/owner-note.txt") });
    Object.assign(a, await seededState(db, acc, a.ids));
  });

  it("run 2 keeps the rule the changed note contradicts, with the note's words; drops the rest, counted by reason", async () => {
    const ev = evidenceFinder(a);
    const tone = (await ensureDraftVersion(db, acc)).playbook.tone;
    const llm = new ScriptedPipelineLlm([
      () => ({ tool: { name: FACTS_TOOL, input: { facts: [], contradictions: [], gaps: [], source_about: [], customer_specific: [] } } }),
      () => ({ tool: { name: PLAYBOOK_TOOL, input: {
        no_longer_true: [
          { kind: "never", text: `Never ${RULE}.`, why: "Monthly plans of three or more locations may now get 5% off.", evidence: [ev("owner-note", "A monthly plan of three or more locations may get 5% off")] },
          // A playbook item, backed only by a source that did not change.
          { kind: "tone", text: tone, why: "y", evidence: [ev("website", "Your customers book a free slot themselves, day or night")] },
          // Not an item of the playbook.
          { kind: "never", text: "give a discount on a yearly plan", why: "y", evidence: [ev("owner-note", "A monthly plan of three or more locations may get 5% off")] },
        ],
      } } }),
    ]);
    expect((await analyzeSources(db, llm, acc, { store: null })).failed).toBeNull();
    const r = await lastPlaybookRun();
    const neverDo = (await ensureDraftVersion(db, acc)).playbook.neverDo;
    expect(r.noLongerTrue).toEqual([{
      kind: "never", ref: { kind: "never", index: neverDo.indexOf(RULE) }, text: RULE, why: "Monthly plans of three or more locations may now get 5% off.",
      evidence: [{ sourceId: a.ids["owner-note"], locator: expect.any(String), quote: "A monthly plan of three or more locations may get 5% off" }],
    }]);
    expect(r.noLongerTrueDropped).toEqual({ incomplete: 0, firstAnalysis: 0, unknownItem: 1, notFromChangedSource: 1, duplicate: 0 });
    // Nothing else changes: the playbook keeps the rule until the owner decides.
    expect(neverDo).toContain(RULE);
  });
});
