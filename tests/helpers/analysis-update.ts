/**
 * The free part of the update scenario (scripts/eval-analysis.ts --scenario update; tests/integration/
 * analysis-update-scenario.test.ts): run 1 replayed from a recording through ScriptedPipelineLlm (no model call), the
 * owner's decisions of the update key applied through the real service functions, and the sources changed through
 * the real intake. Run 2 is the caller's (the paid model in the eval, a scripted one in tests).
 */
import { and, eq } from "drizzle-orm";
import { playbookSuggestions } from "@/db/schema";
import type { Db } from "@/db/types";
import type { Actor } from "@/lib/accounts/audit";
import { ScriptedPipelineLlm, type PlainAnswerer } from "@/lib/pipeline/llm";
import type { NoLongerTrue } from "@/lib/pipeline/validate";
import { analyzeSources, approveAllSuggestedFacts, decideSuggestion, editSuggestion, latestSuggestions, listRuns, runData, saveSuggestionsToDraft, type PlaybookRunResult } from "@/lib/pipeline/service";
import { addCall, updateNote } from "@/lib/sources/service";
import { replayInputs, type Recording } from "../../scripts/eval-analysis/estimate";
import { WithV7Instruction, type EvalPrompt } from "../../scripts/eval-analysis/prompt-ab";
import type { UpdateItem, UpdateKey } from "../fixtures/analysis/key-types";
import { createFixtureAccount, readFixture, rereadFixtureWebsite, seedFixtureSources, seededState, type FixtureCompany, type SeededCompany } from "../fixtures/analysis/seed";
import type { EvalSuggestion } from "./analysis-eval";
import { resolveUpdateItems, type ResolvedItem, type ReviewItem, type UpdateInput } from "./analysis-update-eval";
import { loadEvalInput } from "./analysis-load";

/** A new account for the company, its sources through the real intake, and run 1 replayed from the recording (free). */
export async function replayFirstRun(db: Db, actor: Actor, company: FixtureCompany, recording: Recording, suffix = ""): Promise<SeededCompany> {
  const acc = await createFixtureAccount(db, actor, company, suffix);
  const seeded = await seedFixtureSources(db, actor, acc.id, company);
  const llm = new ScriptedPipelineLlm(replayInputs(recording, seeded.ids).map((x) => () => ({ tool: x })));
  const r = await analyzeSources(db, llm, seeded.accountId, { store: null });
  if (r.failed) throw new Error(`update scenario: the replay of run 1 failed: ${r.failed}`);
  return seeded;
}

export type ResolvedDecisions = {
  remove: ResolvedItem[];
  rewrite: (ResolvedItem & { values: Record<string, string> })[];
  accept: ResolvedItem[];
  waiting: ResolvedItem[];
  /** Key items with no run-1 suggestion: a run must stop before any spend. */
  missing: (UpdateItem & { list: string })[];
};

/** Finds the run-1 suggestion of every decision of the key (latestSuggestions: what the owner reviews). */
export async function resolveDecisions(db: Db, accountId: string, key: UpdateKey): Promise<ResolvedDecisions> {
  const { items } = await latestSuggestions(db, accountId);
  const used = new Set<string>();
  const strip = <T extends { item: unknown }>(x: T) => { const { item: _item, ...rest } = x; void _item; return rest; };
  const missing: ResolvedDecisions["missing"] = [];
  const run = <W extends UpdateItem>(list: string, wanted: W[]) => {
    const r = resolveUpdateItems(items, wanted, used);
    missing.push(...r.missing.map((m) => ({ ...m, list })));
    // Each found entry carries the key item's own fields (a rewrite's values too).
    return r.found.map(strip);
  };
  return {
    remove: run("remove", key.remove),
    rewrite: run("rewrite", key.rewrite) as ResolvedDecisions["rewrite"],
    accept: run("accept", key.accept),
    waiting: run("waiting", key.waiting),
    missing,
  };
}

/**
 * The owner's decisions, through the real service functions: facts approved, removals, rewrites, acceptances, then
 * "Save as agent draft". Each decision one second after the one before (from `start`), so "newest first" is stable.
 */
export async function applyDecisions(db: Db, actor: Actor, accountId: string, d: ResolvedDecisions, start = new Date()): Promise<void> {
  if (d.missing.length) throw new Error(`update scenario: not found in run 1: ${d.missing.map((m) => `${m.list} ${m.kind} "${m.gist}"`).join("; ")}`);
  let n = 0;
  const next = () => new Date(start.getTime() + 1000 * n++);
  await approveAllSuggestedFacts(db, accountId);
  for (const r of d.remove) if (!(await decideSuggestion(db, actor, accountId, r.id, "rejected", next()))) throw new Error(`update scenario: could not remove ${r.gist}`);
  for (const r of d.rewrite) {
    const res = await editSuggestion(db, actor, accountId, r.id, r.values, next());
    if (!res.ok) throw new Error(`update scenario: could not rewrite ${r.gist}: ${res.error}`);
  }
  for (const r of d.accept) if (!(await decideSuggestion(db, actor, accountId, r.id, "accepted", next()))) throw new Error(`update scenario: could not accept ${r.gist}`);
  await saveSuggestionsToDraft(db, actor, accountId);
}

/** The key's source changes through the real intake: the changed note or website page, and the new call. Returns their ids. */
export async function changeSources(db: Db, actor: Actor, seeded: SeededCompany, company: FixtureCompany, key: UpdateKey): Promise<{ changed: string; added: string }> {
  const changed = seeded.ids[key.change.source];
  if (!changed) throw new Error(`update scenario: no source ${key.change.source}`);
  if (key.change.how === "note") {
    const src = company.sources.find((s) => s.key === key.change.source);
    const title = src?.kind === "note" ? src.title : key.change.source;
    if (!(await updateNote(db, seeded.accountId, changed, { title, body: readFixture(company, key.change.file) }))) throw new Error("update scenario: the note was not updated");
  } else {
    await rereadFixtureWebsite(db, seeded.accountId, company, key.change.source, changed, { [key.change.path]: readFixture(company, key.change.file) });
  }
  const added = (await addCall(db, actor, seeded.accountId, { title: key.add.title, rep: key.add.rep, consent: true, text: readFixture(company, key.add.file) })).id;
  seeded.ids[key.add.key] = added;
  Object.assign(seeded, await seededState(db, seeded.accountId, seeded.ids));
  return { changed, added };
}

/** Run 2's own suggestions (any status) and its run result's updatesUnmatched. */
export async function run2Suggestions(db: Db, accountId: string): Promise<{ runId: string; suggestions: EvalSuggestion[]; updatesUnmatched: number; noLongerTrue: NoLongerTrue[] | null }> {
  const runs = (await listRuns(db, accountId, 50)).filter((r) => r.kind === "playbook" && r.status === "done");
  const run = runs[0];
  if (!run) throw new Error("update scenario: no finished playbook run");
  const rows = await db.select().from(playbookSuggestions).where(and(eq(playbookSuggestions.accountId, accountId), eq(playbookSuggestions.runId, run.id)));
  return {
    runId: run.id,
    suggestions: rows
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1))
      .map((r) => ({ id: r.id, kind: (r.payload as unknown as EvalSuggestion["payload"]).kind, payload: r.payload as unknown as EvalSuggestion["payload"], evidence: r.evidence, status: r.status })),
    updatesUnmatched: (runData(run)?.result as PlaybookRunResult | undefined)?.updatesUnmatched ?? 0,
    noLongerTrue: (runData(run)?.result as PlaybookRunResult | undefined)?.noLongerTrue ?? null,
  };
}

/** The whole free setup before run 2: run 1 replayed, the key's decisions found and applied, the sources changed. */
export async function prepareUpdate(
  db: Db, actor: Actor, company: FixtureCompany, key: UpdateKey, run1: Recording, start?: Date, suffix = "",
): Promise<{ seeded: SeededCompany; decisions: ResolvedDecisions; changed: { changed: string; added: string } }> {
  const seeded = await replayFirstRun(db, actor, company, run1, suffix);
  const decisions = await resolveDecisions(db, seeded.accountId, key);
  await applyDecisions(db, actor, seeded.accountId, decisions, start);
  return { seeded, decisions, changed: await changeSources(db, actor, seeded, company, key) };
}

/**
 * Run 2 replayed from a recording of a paid run 2 (recording-run2.json; free: ScriptedPipelineLlm answers with the
 * recorded tool outputs, the recorded source ids swapped for this seeding's). `prompt`: the prompt the recording was
 * made with; v7 goes through WithV7Instruction as the paid run did (the scripted model ignores the request, so this
 * only keeps the path the same). `answer`: the scripted replies to the same-meaning check's votes (lib/pipeline/
 * same-meaning.ts); without it every vote fails, as when the light model is unavailable, and the check keeps both.
 */
export async function replaySecondRun(db: Db, seeded: SeededCompany, recording: Recording, prompt: EvalPrompt, answer?: PlainAnswerer) {
  const scripted = new ScriptedPipelineLlm(replayInputs(recording, seeded.ids).map((x) => () => ({ tool: x })), answer);
  const r = await analyzeSources(db, prompt === "v7" ? new WithV7Instruction(scripted) : scripted, seeded.accountId, { store: null });
  if (r.failed) throw new Error(`update scenario: the replay of run 2 failed: ${r.failed}`);
  return r;
}

/** What the review page lists (latestSuggestions' items), with whether each row was carried from an earlier run. */
export async function reviewItems(db: Db, accountId: string): Promise<ReviewItem[]> {
  const { items, carried } = await latestSuggestions(db, accountId);
  return items.map((s) => ({ id: s.id, kind: s.kind, payload: s.payload, status: s.status, carried: carried.has(s.id) }));
}

/** scoreUpdate's input after run 2: its own suggestions, the earlier decisions, run 2's corpus and the facts. */
export async function updateInput(db: Db, company: string, seeded: SeededCompany, decisions: ResolvedDecisions): Promise<UpdateInput> {
  const run2 = await run2Suggestions(db, seeded.accountId);
  const full = await loadEvalInput(db, seeded, company);
  return {
    company, run2: run2.suggestions, updatesUnmatched: run2.updatesUnmatched, noLongerTrue: run2.noLongerTrue,
    earlier: { removed: decisions.remove, waiting: decisions.waiting }, corpus: { sources: full.sources, sections: full.sections }, facts: full.facts,
  };
}
