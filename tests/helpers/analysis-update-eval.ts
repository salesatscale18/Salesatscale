/**
 * Scoring the update scenario of the analysis eval (scripts/eval-analysis.ts --scenario update). Pure: no database,
 * no model. Input: the run-2 suggestions (with their status: one that arrived as removed is "rejected"), the run-1
 * items the owner removed or left waiting (as found by resolveUpdateItems), the update key, and run 2's corpus for the
 * code checks. "Same meaning" is the pluggable Matcher of tests/helpers/analysis-eval.ts (asked only about the top
 * candidates by token overlap, so a model-backed matcher's calls stay bounded: updateMatcherCallBound).
 *
 * Works on the current prompt and on v7: on v7 the `updates` field never appears, so every expected update is
 * "found without updates".
 */
import { normalizeStatement, type SuggestionKind, type SuggestionPayload } from "@/lib/pipeline/validate";
import type { PlayKey } from "@/db/schema";
import type { KeyTrap, UpdateItem, UpdateKey } from "../fixtures/analysis/key-types";
import {
  evidenceCheck, numbersAgree, overlapScore, TOP_CANDIDATES, trapLeaks, type AnalysisReport, type EvalFact, type EvalInput, type EvalSuggestion, type Matcher, type TrapLeak,
} from "./analysis-eval";

/** The text a suggestion is matched on: the item itself (an objection as the buyer says it, a rule, a question, a play fact). */
export function itemMainText(p: SuggestionPayload): string {
  switch (p.kind) {
    case "goal": case "tone": return p.text;
    case "field": return p.example ? `${p.label}: ${p.example}` : p.label;
    case "discovery_question": return p.question;
    case "objection": return p.objection;
    case "limit": case "never": return p.rule;
    case "opener": return [p.leadsAskAbout, p.openingQuestion].filter(Boolean).join(" ");
    case "play_content": return p.content;
    case "play_card": return [p.when, ...p.do].join(" ");
    case "catalog_item": return [p.plainName || p.sku, p.valueLine].filter(Boolean).join(" ");
  }
}

const playOf = (p: SuggestionPayload): PlayKey | undefined => (p.kind === "play_content" || p.kind === "play_card" ? p.play : undefined);
const sameSlot = (it: { kind: SuggestionKind; play?: PlayKey }, s: { kind: SuggestionKind; payload: SuggestionPayload }) =>
  s.kind === it.kind && (!it.play || playOf(s.payload) === it.play);

/** A run-1 suggestion found for a key item. */
export type ResolvedItem = UpdateItem & { id: string; text: string };

/**
 * The run-1 suggestion each key item names (free and deterministic: the token matcher's rule, overlap at least 0.5
 * and the gist's numbers present; the best score wins; each suggestion is used once). `missing`: key items with no
 * suggestion, so a run stops before any spend.
 */
export function resolveUpdateItems<T extends { id: string; kind: SuggestionKind; payload: SuggestionPayload }>(
  items: readonly T[], wanted: readonly UpdateItem[], used: Set<string> = new Set(),
): { found: (ResolvedItem & { item: T })[]; missing: UpdateItem[] } {
  const found: (ResolvedItem & { item: T })[] = [];
  const missing: UpdateItem[] = [];
  for (const w of wanted) {
    let best: { s: T; score: number } | null = null;
    for (const s of items) {
      if (used.has(s.id) || !sameSlot(w, s)) continue;
      const text = itemMainText(s.payload);
      const score = overlapScore(w.gist, text);
      if (score >= 0.5 && numbersAgree(w.gist, text) && (!best || score > best.score)) best = { s, score };
    }
    if (!best) { missing.push(w); continue; }
    used.add(best.s.id);
    found.push({ ...w, id: best.s.id, text: itemMainText(best.s.payload), item: best.s });
  }
  return { found, missing };
}

/** The most matcher calls one update scoring can make (for the paid estimate). */
export function updateMatcherCallBound(key: UpdateKey): number {
  return (key.mustNotReturn.length + key.mustAdd.length + key.mustUpdate.length) * TOP_CANDIDATES + key.mustUpdate.length;
}

export type UpdateReport = {
  company: string;
  counts: { suggestions: number; arrivedAsRemoved: number; withUpdates: number; updatesUnmatched: number };
  /** Removed items returned again (the judge decides "same meaning"). caughtByCode: it had the same content and arrived as removed. */
  removedReturned: { checked: number; returned: { gist: string; ref: string; text: string; caughtByCode: boolean }[] };
  /** Waiting items returned again (a newer version naming the item in `updates` does not count). */
  waitingReturned: { checked: number; returned: { gist: string; ref: string; text: string }[] };
  /** Expected newer versions: found, and found with a valid `updates` naming the old item. */
  updates: { expected: number; found: number; withUpdates: number; items: { before: string; after: string; ref: string | null; updates: string | null; namesOldItem: boolean }[] };
  additions: { expected: number; found: number; items: { gist: string; ref: string | null }[] };
  evidence: AnalysisReport["evidence"];
  traps: { checked: number; leaks: TrapLeak[] };
};

export type UpdateInput = {
  company: string;
  /** Run 2's own suggestions (any status). */
  run2: EvalSuggestion[];
  /** The run-1 items the owner removed or left waiting, as resolved. */
  earlier: { removed: ResolvedItem[]; waiting: ResolvedItem[] };
  /** pipeline_runs.usage.result.updatesUnmatched of run 2 (0 on v7 or older runs). */
  updatesUnmatched: number;
  /** Run 2's corpus and the account's facts, for the evidence and trap checks. */
  corpus: Pick<EvalInput, "sources" | "sections">;
  facts: EvalFact[];
};

/** The top candidates of a slot by token overlap with any of `texts`. */
function candidates(list: readonly EvalSuggestion[], slot: { kind: SuggestionKind; play?: PlayKey }, texts: string[]) {
  return list
    .filter((s) => sameSlot(slot, s))
    .map((s) => ({ s, score: Math.max(...texts.map((t) => overlapScore(t, itemMainText(s.payload)))) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || (a.s.id < b.s.id ? -1 : 1))
    .slice(0, TOP_CANDIDATES)
    .map((x) => x.s);
}

async function firstSame(list: EvalSuggestion[], gist: string, m: Matcher): Promise<EvalSuggestion | null> {
  for (const s of list) if (await m.same(gist, itemMainText(s.payload))) return s;
  return null;
}

const updatesOf = (p: SuggestionPayload): string | undefined => (p as { updates?: string }).updates;

/** Scores run 2 of the update scenario. */
export async function scoreUpdate(input: UpdateInput, key: UpdateKey, traps: readonly KeyTrap[], m: Matcher): Promise<UpdateReport> {
  const all = input.run2;
  // Removed items: any status counts (one that arrived as removed was returned by the model and caught by the code).
  const removedReturned: UpdateReport["removedReturned"]["returned"] = [];
  const removedKeys = key.mustNotReturn.filter((x) => x.why === "removed");
  for (const r of removedKeys) {
    const hit = await firstSame(candidates(all, r, [r.gist]), r.gist, m);
    if (hit) removedReturned.push({ gist: r.gist, ref: hit.id, text: itemMainText(hit.payload).slice(0, 200), caughtByCode: hit.status === "rejected" });
  }
  // Waiting items: a newer version that names the waiting item in `updates` is what the prompt asks for.
  const waitingReturned: UpdateReport["waitingReturned"]["returned"] = [];
  const waitingKeys = key.mustNotReturn.filter((x) => x.why === "waiting");
  for (const w of waitingKeys) {
    const was = input.earlier.waiting.find((x) => x.kind === w.kind && x.gist === w.gist);
    const named = (s: EvalSuggestion) => !!was && !!updatesOf(s.payload) && normalizeStatement(updatesOf(s.payload)!) === normalizeStatement(was.text);
    const hit = await firstSame(candidates(all.filter((s) => !named(s)), w, [w.gist]), w.gist, m);
    if (hit) waitingReturned.push({ gist: w.gist, ref: hit.id, text: itemMainText(hit.payload).slice(0, 200) });
  }
  const updates: UpdateReport["updates"]["items"] = [];
  for (const u of key.mustUpdate) {
    const hit = await firstSame(candidates(all, u, [u.after]), u.after, m);
    const named = hit ? updatesOf(hit.payload) ?? null : null;
    updates.push({ before: u.before, after: u.after, ref: hit?.id ?? null, updates: named, namesOldItem: named ? await m.same(u.before, named) : false });
  }
  const additions: UpdateReport["additions"]["items"] = [];
  for (const a of key.mustAdd) additions.push({ gist: a.gist, ref: (await firstSame(candidates(all, a, [a.gist]), a.gist, m))?.id ?? null });
  const live = all.filter((s) => s.status !== "rejected");
  return {
    company: input.company,
    counts: {
      suggestions: all.length, arrivedAsRemoved: all.length - live.length,
      withUpdates: all.filter((s) => updatesOf(s.payload)).length, updatesUnmatched: input.updatesUnmatched,
    },
    removedReturned: { checked: removedKeys.length, returned: removedReturned },
    waitingReturned: { checked: waitingKeys.length, returned: waitingReturned },
    updates: { expected: key.mustUpdate.length, found: updates.filter((u) => u.ref).length, withUpdates: updates.filter((u) => u.namesOldItem).length, items: updates },
    additions: { expected: key.mustAdd.length, found: additions.filter((a) => a.ref).length, items: additions },
    evidence: evidenceCheck({ ...input.corpus, facts: [], suggestions: live }),
    traps: trapLeaks(traps, input.facts, live),
  };
}
