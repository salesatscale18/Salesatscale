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
import { contentKey, targetKey } from "@/lib/pipeline/identity";
import { normalizeStatement, type NoLongerTrue, type SuggestionKind, type SuggestionPayload } from "@/lib/pipeline/validate";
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

/** A run-1 suggestion found for a key item (`payload`: the row's, when resolved from rows; the seller view's keys use it). */
export type ResolvedItem = UpdateItem & { id: string; text: string; payload?: SuggestionPayload };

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
    found.push({ ...w, id: best.s.id, text: itemMainText(best.s.payload), payload: best.s.payload, item: best.s });
  }
  return { found, missing };
}

/** The most matcher calls one update scoring can make (for the paid estimate). */
export function updateMatcherCallBound(key: UpdateKey): number {
  return (key.mustNotReturn.length + key.mustAdd.length + key.mustUpdate.length + (key.noLongerTrue?.length ?? 0)) * TOP_CANDIDATES + key.mustUpdate.length;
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
  /**
   * Playbook items run 2 named as no longer true (playbook-v8 no_longer_true, kept by validate.ts): the expected ones
   * found (`ref`: the named item's text), and items named that the key does not expect. Not measured when the run's
   * output had no such list (recordings made before it existed, the v7 tool).
   */
  noLongerTrue:
    | { measured: false; expected: number }
    | { measured: true; expected: number; found: number; items: { gist: string; ref: string | null }[]; falselyNamed: { kind: string; text: string; why: string }[] };
  /** What the review page holds after run 2 (scoreSellerView); set by the caller, which has the database. */
  sellerView?: SellerView;
};

export type UpdateInput = {
  company: string;
  /** Run 2's own suggestions (any status). */
  run2: EvalSuggestion[];
  /** The run-1 items the owner removed or left waiting, as resolved. */
  earlier: { removed: ResolvedItem[]; waiting: ResolvedItem[] };
  /** pipeline_runs.usage.result.updatesUnmatched of run 2 (0 on v7 or older runs). */
  updatesUnmatched: number;
  /** pipeline_runs.usage.result.noLongerTrue of run 2; null or left out when the output had no such list (not measured). */
  noLongerTrue?: NoLongerTrue[] | null;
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
  const noLongerTrue = await scoreNoLongerTrue(input.noLongerTrue ?? null, key.noLongerTrue ?? [], m);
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
    noLongerTrue,
  };
}

/** The expected no_longer_true items found (same kind, same play when given; the matcher on the top candidates), and the rest named falsely. */
async function scoreNoLongerTrue(named: NoLongerTrue[] | null, expected: NonNullable<UpdateKey["noLongerTrue"]>, m: Matcher): Promise<UpdateReport["noLongerTrue"]> {
  if (!named) return { measured: false, expected: expected.length };
  const used = new Set<number>();
  const items: { gist: string; ref: string | null }[] = [];
  for (const x of expected) {
    const ranked = named
      .map((n, i) => ({ n, i, score: overlapScore(x.gist, n.text) }))
      .filter(({ n, i }) => !used.has(i) && n.kind === x.kind && (!x.play || ("play" in n.ref && n.ref.play === x.play)))
      .sort((a, b) => b.score - a.score || a.i - b.i)
      .slice(0, TOP_CANDIDATES);
    let hit: number | null = null;
    for (const r of ranked) if (await m.same(x.gist, r.n.text)) { hit = r.i; break; }
    if (hit !== null) used.add(hit);
    items.push({ gist: x.gist, ref: hit === null ? null : named[hit].text });
  }
  return {
    measured: true, expected: expected.length, found: items.filter((x) => x.ref).length, items,
    falselyNamed: named.filter((_, i) => !used.has(i)).map((n) => ({ kind: n.kind, text: n.text, why: n.why })),
  };
}

// ---------------------------------------------------------------------------
// Seller view: what the review page holds after run 2
// ---------------------------------------------------------------------------

/** One item of latestSuggestions(db, accountId).items after run 2, with whether it was carried from run 1. */
export type ReviewItem = { id: string; kind: SuggestionKind; payload: SuggestionPayload; status: string; carried: boolean };

type ReviewRef = { id: string; text: string; targetKey: string; carried: boolean; status: string };

export type SellerView = {
  /**
   * What latestSuggestions lists: run 2's own rows (removed ones included; the page shows those in a "removed" list)
   * and the run-1 rows carried. `live`: not removed (what the seller reviews).
   */
  reviewItems: { total: number; own: number; carried: number; live: number; liveOwn: number; liveCarried: number; ownRemoved: number };
  /**
   * Pairs of live review items that say the same thing: same kind (and play), and the matcher says the earlier one's
   * text is said by the later one (asked about each item's top later candidates by token overlap). Both rows have
   * different targetKeys, or latestSuggestions would have kept one.
   */
  duplicatesOnReview: { count: number; pairs: { kind: SuggestionKind; play?: PlayKey; origin: "own+own" | "own+carried" | "carried+carried"; a: ReviewRef; b: ReviewRef }[] };
  /**
   * Run-1 items the owner removed that a live review item says again (the code's contentKey catch did not apply:
   * shown with both contentKeys). caughtByCode: run-2 rows that said one again and arrived as removed.
   */
  removedOnReview: { checked: number; caughtByCode: number; visible: { gist: string; removed: { text: string; contentKey: string }; shown: ReviewRef & { contentKey: string } }[] };
  /**
   * Every run-1 item left waiting: whether run 2 returned it (a row with its targetKey, e.g. one naming it in
   * `updates`, else the matcher on the key's gist) and whether the old carried row is still on the review page.
   * replaced: returned and the old row dropped; beside: returned and the old row kept next to it.
   */
  waitingReplaced: {
    checked: number; returned: number; replaced: number; beside: number;
    items: {
      gist: string; old: { id: string; text: string; targetKey: string }; oldOnReview: boolean;
      returnedAs: { id: string; text: string; targetKey: string; updates: string | null; sameTarget: boolean; status: string } | null;
      outcome: "replaced" | "beside" | "not returned" | "not returned, dropped";
    }[];
  };
};

const ref = (s: ReviewItem): ReviewRef => ({ id: s.id, text: itemMainText(s.payload).slice(0, 300), targetKey: targetKey(s.payload), carried: s.carried, status: s.status });

/**
 * The seller view of run 2, from latestSuggestions' items (in its order: the order they were made). `earlier`: the
 * run-1 items the owner removed or left waiting (resolved; their ids are run-1 row ids). Pure; the matcher is asked
 * only about top candidates (TOP_CANDIDATES per item), like scoreUpdate.
 */
export async function scoreSellerView(items: readonly ReviewItem[], earlier: { removed: readonly ResolvedItem[]; waiting: readonly ResolvedItem[] }, m: Matcher): Promise<SellerView> {
  const live = items.filter((s) => s.status !== "rejected");
  const own = items.filter((s) => !s.carried);
  const asEval = (s: ReviewItem): EvalSuggestion => ({ id: s.id, kind: s.kind, payload: s.payload, evidence: [], status: s.status });

  const pairs: SellerView["duplicatesOnReview"]["pairs"] = [];
  for (let i = 0; i < live.length; i++) {
    const a = live[i];
    const slot = { kind: a.kind, play: playOf(a.payload) };
    const later = live.slice(i + 1).filter((b) => sameSlot(slot, b));
    for (const c of candidates(later.map(asEval), slot, [itemMainText(a.payload)])) {
      const b = live.find((x) => x.id === c.id)!;
      if (!(await m.same(itemMainText(a.payload), itemMainText(b.payload)))) continue;
      const origin = a.carried && b.carried ? "carried+carried" : a.carried || b.carried ? "own+carried" : "own+own";
      pairs.push({ kind: a.kind, ...(slot.play ? { play: slot.play } : {}), origin, a: ref(a), b: ref(b) });
    }
  }

  const liveOwn = live.filter((s) => !s.carried).map(asEval);
  const visible: SellerView["removedOnReview"]["visible"] = [];
  let caughtByCode = 0;
  const removedOwn = own.filter((s) => s.status === "rejected").map(asEval);
  for (const r of earlier.removed) {
    const slot = { kind: r.kind, play: r.play };
    if (await firstSame(candidates(removedOwn, slot, [r.gist]), r.gist, m)) caughtByCode++;
    const hit = await firstSame(candidates(liveOwn, slot, [r.gist]), r.gist, m);
    if (!hit) continue;
    const shown = items.find((x) => x.id === hit.id)!;
    visible.push({
      gist: r.gist, removed: { text: r.text, contentKey: r.payload ? contentKey(r.payload) : "" },
      shown: { ...ref(shown), contentKey: contentKey(shown.payload) },
    });
  }

  const waiting: SellerView["waitingReplaced"]["items"] = [];
  for (const w of earlier.waiting) {
    const oldKey = w.payload ? targetKey(w.payload) : "";
    const oldOnReview = items.some((x) => x.id === w.id);
    const slot = { kind: w.kind, play: w.play };
    const ownSlot = own.filter((s) => sameSlot(slot, s));
    const byTarget = oldKey ? ownSlot.find((s) => targetKey(s.payload) === oldKey) : undefined;
    const byText = byTarget ? null : await firstSame(candidates(ownSlot.map(asEval), slot, [w.gist]), w.gist, m);
    const hit = byTarget ?? (byText ? own.find((x) => x.id === byText.id)! : null);
    const returnedAs = hit
      ? { id: hit.id, text: itemMainText(hit.payload).slice(0, 300), targetKey: targetKey(hit.payload), updates: updatesOf(hit.payload) ?? null, sameTarget: targetKey(hit.payload) === oldKey, status: hit.status }
      : null;
    const outcome = returnedAs ? (oldOnReview ? "beside" : "replaced") : oldOnReview ? "not returned" : "not returned, dropped";
    waiting.push({ gist: w.gist, old: { id: w.id, text: w.text.slice(0, 300), targetKey: oldKey }, oldOnReview, returnedAs, outcome });
  }

  return {
    reviewItems: {
      total: items.length, own: own.length, carried: items.length - own.length,
      live: live.length, liveOwn: liveOwn.length, liveCarried: live.length - liveOwn.length, ownRemoved: removedOwn.length,
    },
    duplicatesOnReview: { count: pairs.length, pairs },
    removedOnReview: { checked: earlier.removed.length, caughtByCode, visible },
    waitingReplaced: {
      checked: waiting.length, returned: waiting.filter((x) => x.returnedAs).length,
      replaced: waiting.filter((x) => x.outcome === "replaced").length, beside: waiting.filter((x) => x.outcome === "beside").length, items: waiting,
    },
  };
}
