/**
 * The same-meaning check after stage 2 (pure apart from the `ask` callback; unit-tested). Exact identity
 * (identity.ts) misses a suggestion that says again, in other words, what the owner removed, what is still waiting
 * for review, or what the playbook already has. Before stage 2's suggestions are stored, each one is compared with the
 * items it could repeat: removed suggestions (any run), waiting suggestions (what latestSuggestions would carry) and
 * the working playbook's items, of the same kind only (a play fact: the same play; a limit: the same setting).
 *
 * Step A, code only (reuseFieldKeys): a field whose normalized label or example question equals an existing, waiting
 * or removed field's is that field, whatever key the model chose: it takes that field's key.
 *
 * Step B, the light model (checkSameMeaning), for pairs still not identical: per suggestion at most SAME_MEANING_TOP
 * closest candidates by shared content words (similarity.ts; a candidate in another script is kept with a minimal
 * score, as words cannot overlap across languages), at most SAME_MEANING_MAX_PAIRS pairs per analysis, closest first
 * (the rest are left unchecked and counted). Each pair is asked SAME_MEANING_VOTES times; only unanimous votes
 * decide; split votes are "unsure", which counts as not the same. A "same":
 * - as a removed item: the suggestion arrives as removed (as an exact repeat does);
 * - as a current playbook item: the suggestion is dropped;
 * - as a waiting item: the suggestion takes that item's target (a field its key; a never-do rule, discovery question
 *   or play fact names it in `updates`; an objection or limit carries its target in `sameAs`), so the newer replaces
 *   the older on the review page.
 * When several apply: removed, then playbook, then waiting (the owner's "no" first; then what is already there).
 * Unsure, a model error, a timeout or a pair over the limit keeps both. The check never throws.
 *
 * Not compared: identical pairs (the exact keys already handle them: contentKey, targetKey, the merge's "same"), the
 * item a suggestion names in a valid `updates` (already tied to it), and the opener, own play cards and catalog item
 * texts (one per play or SKU: they already replace by target).
 */
import type { PlayKey, Playbook } from "@/db/schema";
import { playFacts } from "@/lib/agent/core/plays";
import { contentKey, cutAtWord, suggestionItemText, targetKey } from "./identity";
import { mainScript, overlapScore } from "./similarity";
import { limitSetting, normalizeStatement, type CleanSuggestion, type SuggestionPayload } from "./validate";

/** The model's question (owner-approved wording, 14 Dec 2026): sent exactly, followed by the two items as data. */
export const SAME_MEANING_QUESTION = "A and B are two items of the same kind from one company's sales playbook. Do they say the same thing? They may be worded differently or be in different languages. If a number, a duration, an amount or a condition appears in one and is missing or different in the other, answer no. If they are about different subjects, answer no. Answer yes or no.";

/** Candidates per suggestion, pairs per analysis, votes per pair. */
export const SAME_MEANING_TOP = 3;
export const SAME_MEANING_MAX_PAIRS = 60;
export const SAME_MEANING_VOTES = 3;
/** max_tokens of one vote ("yes" or "no"). */
export const SAME_MEANING_MAX_TOKENS = 5;
/** Most characters of one item in the question (cut at a word). */
export const SAME_MEANING_ITEM_MAX = 600;
/** Input tokens of one vote assumed by the estimate: the question and two items of up to SAME_MEANING_ITEM_MAX characters. */
export const SAME_MEANING_INPUT_TOKENS = 450;
export const SAME_MEANING_OUTPUT_TOKENS = SAME_MEANING_MAX_TOKENS;
/** Votes asked at once; one vote's timeout; the whole check's deadline (votes not started by then count as failed). */
export const SAME_MEANING_CONCURRENCY = 8;
export const SAME_MEANING_CALL_TIMEOUT_MS = 15_000;
export const SAME_MEANING_DEADLINE_MS = 90_000;

export type ExistingOrigin = "removed" | "playbook" | "waiting";
/** An item a suggestion could repeat. Playbook items are written as the suggestion that would make them (playbookItems). */
export type ExistingItem = { origin: ExistingOrigin; payload: SuggestionPayload };

export type SameMeaningStats = {
  /** Pairs the model was asked about (each SAME_MEANING_VOTES times). */
  pairsAsked: number;
  /** Suggestions that said the same as a removed item (arrived as removed), a waiting item (took its target), a playbook item (dropped). */
  sameAsRemoved: number;
  sameAsWaiting: number;
  sameAsPlaybook: number;
  /** Pairs whose votes were split (kept both). */
  unsure: number;
  /** Pairs with a vote that failed or timed out (kept both). */
  failed: number;
  /** Pairs past SAME_MEANING_MAX_PAIRS, left unchecked (kept both). */
  skippedOverLimit: number;
  /** Step A: fields that took the key of an existing, waiting or removed field. */
  fieldKeysReused: number;
  /** Model calls made (votes asked, failed ones included). */
  calls: number;
};

export const noSameMeaningStats = (): SameMeaningStats => ({
  pairsAsked: 0, sameAsRemoved: 0, sameAsWaiting: 0, sameAsPlaybook: 0, unsure: 0, failed: 0, skippedOverLimit: 0, fieldKeysReused: 0, calls: 0,
});

/** The user message of one vote: the approved question, then the two items labelled A and B. */
export function sameMeaningPrompt(a: string, b: string): string {
  return `${SAME_MEANING_QUESTION}\n\nA: ${a}\nB: ${b}`;
}

/** One vote from a reply: yes, no, or anything else (which makes the pair unsure). */
export function readVote(reply: string): "yes" | "no" | "other" {
  const t = reply.trim().toLowerCase().replace(/^[^\p{L}]+/u, "");
  if (/^yes\b/u.test(t)) return "yes";
  if (/^no\b/u.test(t)) return "no";
  return "other";
}

/** A pair's verdict from its votes: unanimous yes or no decides; split votes are unsure; any failed vote fails the pair. */
export function pairVerdict(votes: readonly ("yes" | "no" | "other" | "failed")[]): "same" | "different" | "unsure" | "failed" {
  if (votes.length === 0 || votes.includes("failed")) return "failed";
  if (votes.every((v) => v === "yes")) return "same";
  if (votes.every((v) => v === "no")) return "different";
  return "unsure";
}

// ---------------------------------------------------------------------------
// What can be compared
// ---------------------------------------------------------------------------

/** The kinds the check compares, each within its slot (same kind; a play fact: same play; a limit: same setting, same SKU). Null: not compared. */
export function sameMeaningSlot(p: SuggestionPayload): string | null {
  switch (p.kind) {
    case "goal": case "tone": case "field": case "discovery_question": case "objection": case "never": return p.kind;
    case "play_content": return `play_content|${p.play}`;
    case "limit": {
      const s = limitSetting(p);
      return s === "custom_pricing" ? `limit|${s}|${p.sku ?? ""}` : `limit|${s}`;
    }
    default: return null;
  }
}

/** The text the model reads for an item (its main text, cut at a word). */
export const itemText = (p: SuggestionPayload) => cutAtWord(suggestionItemText(p), SAME_MEANING_ITEM_MAX);

/** The own text of an item that `updates` can name (a never-do rule, a question, a play fact), else null. */
function updatableText(p: SuggestionPayload): string | null {
  return p.kind === "never" ? p.rule : p.kind === "discovery_question" ? p.question : p.kind === "play_content" ? p.content : null;
}

/**
 * The working playbook's items as the suggestions that would make them: goal, tone, fields (and each field's example
 * question as a discovery question: one merges into the other), objections, never-do rules, play facts, and the
 * limits held as text (when to offer a meeting, when to hand off, approved exceptions). The discount cap and custom
 * pricing are numbers: one target per setting already decides them.
 */
export function playbookItems(pb: Playbook | null): SuggestionPayload[] {
  if (!pb) return [];
  const out: SuggestionPayload[] = [];
  if (pb.goal?.trim()) out.push({ kind: "goal", text: pb.goal, textHe: "" });
  if (pb.tone?.trim()) out.push({ kind: "tone", text: pb.tone, textHe: "" });
  for (const f of pb.fields ?? []) {
    out.push({ kind: "field", key: f.key, label: f.label, labelHe: "", stage: f.stage, example: f.example ?? "", exampleHe: "", askedInCalls: 0 });
    if (f.example?.trim()) out.push({ kind: "discovery_question", label: f.label, question: f.example, questionHe: "", askedInCalls: 0 });
  }
  for (const o of pb.objections ?? []) out.push({ kind: "objection", objection: o.objection, objectionHe: "", answer: o.answer, answerHe: "", outcome: "" });
  for (const r of pb.neverDo ?? []) out.push({ kind: "never", rule: r, ruleHe: "" });
  for (const [play, v] of Object.entries(pb.plays ?? {}) as [PlayKey, NonNullable<Playbook["plays"]>[PlayKey]][]) {
    for (const f of playFacts(v)) out.push({ kind: "play_content", play, content: f.text });
  }
  const limit = (setting: "offer_meeting" | "hand_off" | "exception", text: string): SuggestionPayload => ({
    kind: "limit", rule: text, ruleHe: "", maxDiscountPercent: 0, setting, ...(setting === "exception" ? {} : { when: text }),
  });
  if (pb.offerMeetingWhen?.trim()) out.push(limit("offer_meeting", pb.offerMeetingWhen));
  if (pb.handOffWhen?.trim()) out.push(limit("hand_off", pb.handOffWhen));
  for (const e of pb.exceptions ?? []) if (e.text?.trim()) out.push(limit("exception", e.text));
  return out;
}

// ---------------------------------------------------------------------------
// Step A: one field, one key
// ---------------------------------------------------------------------------

/**
 * A field whose normalized label or example question equals a known field's takes that field's key (the first match
 * of `known`, in order: pass the playbook's fields, then waiting, then removed ones). Returns new suggestions (the
 * input is not changed) and how many keys changed.
 */
export function reuseFieldKeys(suggestions: readonly CleanSuggestion[], known: readonly { key: string; label: string; example?: string }[]): { suggestions: CleanSuggestion[]; reused: number } {
  let reused = 0;
  const n = (v: string | undefined) => normalizeStatement(v ?? "");
  const out = suggestions.map((s) => {
    const p = s.payload;
    if (p.kind !== "field") return s;
    const label = n(p.label);
    const example = n(p.example);
    const hit = known.find((k) => (label && n(k.label) === label) || (example && n(k.example) === example));
    if (!hit || hit.key === p.key) return s;
    reused++;
    return { ...s, payload: { ...p, key: hit.key } };
  });
  return { suggestions: out, reused };
}

// ---------------------------------------------------------------------------
// Step B: pairs, votes, outcomes
// ---------------------------------------------------------------------------

export type SameMeaningPair = { index: number; item: ExistingItem; score: number; a: string; b: string };

const ORIGIN_RANK: Record<ExistingOrigin, number> = { removed: 0, playbook: 1, waiting: 2 };
/** Score of a candidate in another script with no shared word: kept, ranked after every candidate that shares one. */
const OTHER_SCRIPT_SCORE = 0.001;

/**
 * The pairs to ask about (pure): per suggestion its SAME_MEANING_TOP closest candidates, then all pairs closest first,
 * at most `maxPairs` (the rest are counted as skipped). `removedKeys`: contentKeys of removed suggestions (a suggestion
 * with one arrives as removed anyway and is not compared).
 */
export function sameMeaningPairs(
  suggestions: readonly CleanSuggestion[], existing: readonly ExistingItem[], removedKeys: ReadonlySet<string>,
  opts: { top?: number; maxPairs?: number } = {},
): { pairs: SameMeaningPair[]; skipped: number } {
  const top = opts.top ?? SAME_MEANING_TOP;
  const maxPairs = opts.maxPairs ?? SAME_MEANING_MAX_PAIRS;
  const bySlot = new Map<string, ExistingItem[]>();
  for (const e of existing) {
    const slot = sameMeaningSlot(e.payload);
    if (!slot) continue;
    const l = bySlot.get(slot) ?? [];
    l.push(e);
    bySlot.set(slot, l);
  }
  const all: (SameMeaningPair & { rank: number })[] = [];
  suggestions.forEach((s, index) => {
    const p = s.payload;
    const slot = sameMeaningSlot(p);
    if (!slot || removedKeys.has(contentKey(p))) return;
    const a = itemText(p);
    const na = normalizeStatement(a);
    const target = targetKey(p);
    const updates = "updates" in p && p.updates ? normalizeStatement(p.updates) : "";
    const cands: (SameMeaningPair & { rank: number })[] = [];
    for (const item of bySlot.get(slot) ?? []) {
      const w = item.payload;
      const b = itemText(w);
      // Identical: the exact keys already decide (contentKey, targetKey, the merge's "same").
      if (!b || normalizeStatement(b) === na) continue;
      // Already one target: a waiting version of the same item is replaced anyway.
      if (item.origin === "waiting" && targetKey(w) === target) continue;
      // The item a valid `updates` names is this suggestion's own item.
      if (updates) {
        const own = updatableText(w);
        const its = "updates" in w && w.updates ? w.updates : own;
        if ((own && normalizeStatement(own) === updates) || (its && normalizeStatement(its) === updates)) continue;
      }
      let score = overlapScore(a, b);
      if (score === 0) {
        const sa = mainScript(a);
        const sb = mainScript(b);
        if (!sa || !sb || sa === sb) continue;
        score = OTHER_SCRIPT_SCORE;
      }
      cands.push({ index, item, score, a, b, rank: ORIGIN_RANK[item.origin] });
    }
    cands.sort((x, y) => y.score - x.score || x.rank - y.rank);
    all.push(...cands.slice(0, top));
  });
  all.sort((x, y) => y.score - x.score || x.index - y.index || x.rank - y.rank);
  return { pairs: all.slice(0, maxPairs).map(({ rank: _rank, ...p }) => { void _rank; return p; }), skipped: Math.max(0, all.length - maxPairs) };
}

/** A suggestion that says the same as a waiting item, pointed at that item's target (see the file comment). */
export function retarget(p: SuggestionPayload, w: SuggestionPayload): SuggestionPayload {
  if (p.kind === "field" && w.kind === "field") return { ...p, key: w.key };
  if ((p.kind === "never" || p.kind === "discovery_question" || p.kind === "play_content") && p.kind === w.kind) {
    const target = ("updates" in w && w.updates) || updatableText(w) || "";
    return target ? { ...p, updates: target } : p;
  }
  if (p.kind === "objection" || p.kind === "limit") return { ...p, sameAs: targetKey(w) };
  return p;
}

export type SameMeaningResult = {
  /** The suggestions to store, in order (those the same as a playbook item dropped; those the same as a waiting item retargeted). */
  suggestions: CleanSuggestion[];
  /** Those of `suggestions` that said the same as a removed item: they arrive as removed. */
  removed: Set<CleanSuggestion>;
  stats: SameMeaningStats;
};

/** Runs `tasks` at most `limit` at a time (also used by the speaker-roles check). */
export async function pool<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const out: T[] = new Array(tasks.length);
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const i = next++;
      out[i] = await tasks[i]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return out;
}

export function withTimeout<T>(p: Promise<T>, ms: number, what = "same-meaning check"): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: timeout`)), ms); })])
    .finally(() => clearTimeout(timer));
}

/**
 * The whole check (Step A, then Step B). `ask` sends one vote's user message to the light model and returns its reply
 * text (it may throw). Never throws: anything that goes wrong keeps the suggestions as they are.
 */
export async function checkSameMeaning(
  input: readonly CleanSuggestion[],
  ctx: { removed: readonly SuggestionPayload[]; waiting: readonly SuggestionPayload[]; playbook: Playbook | null },
  ask: (prompt: string) => Promise<string>,
  opts: { top?: number; maxPairs?: number; votes?: number; concurrency?: number; callTimeoutMs?: number; deadlineMs?: number; now?: () => number } = {},
): Promise<SameMeaningResult> {
  const stats = noSameMeaningStats();
  try {
    const pbItems = playbookItems(ctx.playbook);
    const fieldsOf = (l: readonly SuggestionPayload[]) => l.flatMap((p) => (p.kind === "field" ? [{ key: p.key, label: p.label, example: p.example }] : []));
    const stepA = reuseFieldKeys(input, [...fieldsOf(pbItems), ...fieldsOf(ctx.waiting), ...fieldsOf(ctx.removed)]);
    stats.fieldKeysReused = stepA.reused;
    const suggestions = stepA.suggestions;
    const existing: ExistingItem[] = [
      ...ctx.removed.map((payload) => ({ origin: "removed" as const, payload })),
      ...pbItems.map((payload) => ({ origin: "playbook" as const, payload })),
      ...ctx.waiting.map((payload) => ({ origin: "waiting" as const, payload })),
    ];
    const removedKeys = new Set(ctx.removed.map(contentKey));
    const { pairs, skipped } = sameMeaningPairs(suggestions, existing, removedKeys, opts);
    stats.skippedOverLimit = skipped;
    stats.pairsAsked = pairs.length;
    const votes = opts.votes ?? SAME_MEANING_VOTES;
    const now = opts.now ?? Date.now;
    const deadline = now() + (opts.deadlineMs ?? SAME_MEANING_DEADLINE_MS);
    const tasks = pairs.flatMap((pr) => Array.from({ length: votes }, () => async (): Promise<"yes" | "no" | "other" | "failed"> => {
      if (now() > deadline) return "failed";
      stats.calls++;
      try {
        return readVote(await withTimeout(ask(sameMeaningPrompt(pr.a, pr.b)), opts.callTimeoutMs ?? SAME_MEANING_CALL_TIMEOUT_MS));
      } catch {
        return "failed";
      }
    }));
    const results = await pool(tasks, opts.concurrency ?? SAME_MEANING_CONCURRENCY);
    const same = new Map<number, SameMeaningPair[]>();
    pairs.forEach((pr, i) => {
      const verdict = pairVerdict(results.slice(i * votes, (i + 1) * votes));
      if (verdict === "unsure") stats.unsure++;
      else if (verdict === "failed") stats.failed++;
      else if (verdict === "same") same.set(pr.index, [...(same.get(pr.index) ?? []), pr]);
    });
    const out: CleanSuggestion[] = [];
    const removed = new Set<CleanSuggestion>();
    suggestions.forEach((s, index) => {
      const hits = same.get(index);
      if (!hits?.length) { out.push(s); return; }
      const best = [...hits].sort((x, y) => ORIGIN_RANK[x.item.origin] - ORIGIN_RANK[y.item.origin] || y.score - x.score)[0];
      if (best.item.origin === "removed") {
        stats.sameAsRemoved++;
        out.push(s);
        removed.add(s);
      } else if (best.item.origin === "playbook") {
        stats.sameAsPlaybook++;
      } else {
        stats.sameAsWaiting++;
        out.push({ ...s, payload: retarget(s.payload, best.item.payload) });
      }
    });
    return { suggestions: out, removed, stats };
  } catch {
    return { suggestions: [...input], removed: new Set(), stats: { ...noSameMeaningStats(), failed: stats.pairsAsked } };
  }
}
