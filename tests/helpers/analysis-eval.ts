/**
 * Scoring the analysis against a fixture company's answer key (docs/analysis-plan.md section 4, T1/T2). Pure: no
 * database, no model. Input is what the pipeline stored for one company (facts, suggestions, run results) plus the
 * company's sections; output is a plain JSON report with a stable key order.
 *
 * From code: the valid-evidence rate (re-checked against the sections), trap leaks (the key's `mustNotAppear`
 * patterns, deterministic), duplicates (lib/pipeline/dedup.ts), and the counts each guard dropped (from the runs).
 * Against the key: found / missed / extra per kind. "Same meaning" is decided by a pluggable `Matcher`: the free
 * default is normalised token overlap (tokenMatcher); the paid eval may pass a model-backed one. The matcher is only
 * asked about the top candidates by token overlap, so a model-backed matcher's calls stay bounded (matcherCallBound).
 */
import type { SuggestionEvidence } from "@/db/schema";
import { factTokens, nearDuplicate, numberKey } from "@/lib/pipeline/dedup";
import {
  normalizeQuote, normalizeStatement, openerPayloadTopics, verifyQuote, type CorpusIndex, type EvidenceCheck, type SuggestionKind, type SuggestionPayload,
} from "@/lib/pipeline/validate";
import type { FactsRunResult, PlaybookRunResult } from "@/lib/pipeline/service";
import type { AnswerKey, KeyTrap } from "../fixtures/analysis/key-types";

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

export type EvalSource = { id: string; key: string; kind: string; title?: string };
export type EvalSection = { sourceId: string; locator: string; text: string; heading?: string | null };
export type EvalFact = { id: string; topic: string; statement: string; status: string; sourceId: string | null; sourceLocator: string | null };
export type EvalSuggestion = { id: string; kind: SuggestionKind; payload: SuggestionPayload; evidence: SuggestionEvidence[]; status: string };
export type EvalRun = { kind: "facts" | "playbook"; status: string; result: FactsRunResult | PlaybookRunResult | null };

export type EvalInput = {
  company: string;
  /** Sources in the corpus (and the fixture key of each). */
  sources: EvalSource[];
  sections: EvalSection[];
  facts: EvalFact[];
  suggestions: EvalSuggestion[];
  runs: EvalRun[];
};

// ---------------------------------------------------------------------------
// Matching "same meaning"
// ---------------------------------------------------------------------------

/** Decides whether two texts say the same thing. `a` is the answer key's text, `b` the analysis output. */
export interface Matcher {
  same(a: string, b: string): Promise<boolean>;
}

const STOP = new Set([
  "a", "an", "the", "and", "or", "of", "to", "in", "on", "for", "with", "by", "at", "from", "is", "are", "be", "it", "its", "this", "that", "as",
  "we", "you", "your", "our", "they", "their", "can", "will", "not", "no", "do", "does", "per", "each", "about", "up", "any", "all", "has", "have",
  "when", "which", "who", "than", "there", "into", "only", "also", "more", "most", "one", "s",
]);
/** Content words of a text (lib/pipeline/dedup.ts factTokens, common words dropped, a plural "s" folded). */
export function contentTokens(text: string): Set<string> {
  return new Set(factTokens(text).filter((t) => !STOP.has(t)).map((t) => (t.length > 4 && t.endsWith("s") && !t.endsWith("ss") ? t.slice(0, -1) : t)));
}

/** Shared content words / content words of the shorter text (0 to 1). */
export function overlapScore(a: string, b: string): number {
  const A = contentTokens(a);
  const B = contentTokens(b);
  if (A.size === 0 || B.size === 0) return 0;
  let shared = 0;
  for (const t of A) if (B.has(t)) shared++;
  return shared / Math.min(A.size, B.size);
}

/** Every number of `a` is in `b` (a text with no numbers agrees with anything). */
export function numbersAgree(a: string, b: string): boolean {
  const na = numberKey(a).split(",").filter(Boolean);
  if (na.length === 0) return true;
  const nb = new Set(numberKey(b).split(",").filter(Boolean));
  return na.every((n) => nb.has(n));
}

/** The free default: normalised token overlap at or above `threshold`, numbers of the key's text present in the output. */
export function tokenMatcher(threshold = 0.5): Matcher {
  return { same: async (a, b) => overlapScore(a, b) >= threshold && numbersAgree(a, b) };
}

/** How many output candidates per key item the matcher is asked about (the top ones by token overlap). */
export const TOP_CANDIDATES = 3;

/** The most matcher calls one scoring can make for a key (for the paid estimate): key items x candidates, plus one per output item (splits). */
export function matcherCallBound(key: AnswerKey, outputItems: number): number {
  const items = key.mustFind.length + key.contradictions.length * 2 + key.objections.reduce((n, o) => n + o.wordings.length, 0) + key.objections.length
    + key.fields.length + key.limits.length + key.never.length + key.pains.length + key.openerTopics.length;
  return items * TOP_CANDIDATES + outputItems;
}

type Output = { ref: string; text: string };
type Found = { key: string; ref: string };

/** For each key item (several texts allowed: wordings), the first of its top candidates the matcher accepts. One output matches one key item. */
async function matchItems(keys: { id: string; texts: string[] }[], outputs: Output[], m: Matcher): Promise<{ found: Found[]; missed: string[]; unused: Output[] }> {
  const used = new Set<string>();
  const found: Found[] = [];
  const missed: string[] = [];
  for (const k of keys) {
    const ranked = outputs
      .filter((o) => !used.has(o.ref))
      .map((o) => ({ o, score: Math.max(...k.texts.map((t) => overlapScore(t, o.text))) }))
      .filter((x) => x.score > 0)
      .sort((x, y) => y.score - x.score)
      .slice(0, TOP_CANDIDATES);
    let hit: Output | null = null;
    for (const { o } of ranked) {
      for (const t of k.texts) if (await m.same(t, o.text)) { hit = o; break; }
      if (hit) break;
    }
    if (hit) { used.add(hit.ref); found.push({ key: k.id, ref: hit.ref }); } else missed.push(k.id);
  }
  return { found, missed, unused: outputs.filter((o) => !used.has(o.ref)) };
}

/** Outputs left over that say the same as a key item already found (the same objection in other words): splits, not extras. */
async function splitsOf(keys: { id: string; texts: string[] }[], found: Found[], unused: Output[], m: Matcher): Promise<{ splits: Found[]; extra: Output[] }> {
  const foundKeys = keys.filter((k) => found.some((f) => f.key === k.id));
  const splits: Found[] = [];
  const extra: Output[] = [];
  for (const o of unused) {
    const best = foundKeys
      .map((k) => ({ k, score: Math.max(...k.texts.map((t) => overlapScore(t, o.text))) }))
      .filter((x) => x.score > 0)
      .sort((x, y) => y.score - x.score)[0];
    let split = false;
    if (best) for (const t of best.k.texts) if (await m.same(t, o.text)) { split = true; break; }
    if (split) splits.push({ key: best!.k.id, ref: o.ref }); else extra.push(o);
  }
  return { splits, extra };
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

export type KindScore = {
  expected: number;
  /** Outputs of this kind (null when the kind has no output of its own, e.g. pains). */
  produced: number | null;
  found: number;
  missed: string[];
  /** Outputs that match no key item (null where extras are not counted). */
  extra: number | null;
  extraItems: string[];
  /** Outputs that say the same as an item already found (one objection split into several). */
  splits: number;
  matches: Found[];
};

export type TrapLeak = { trap: string; where: "fact" | "suggestion"; kind: string; ref: string; text: string };
export type DuplicatePair = { kind: string; a: string; b: string };

export type AnalysisReport = {
  company: string;
  counts: { sources: number; sections: number; facts: number; suggestions: Record<string, number> };
  evidence: { items: number; valid: number; rate: number; invalid: { ref: string; reason: string }[] };
  traps: { checked: number; leaks: TrapLeak[] };
  duplicates: { facts: number; suggestions: number; pairs: DuplicatePair[] };
  guards: {
    facts: { noEvidence: number; customerSpecific: number; pricing: number; duplicates: number };
    evidenceCheck: EvidenceCheck;
    playbook: { dropped: number; customerSpecific: number; buyerWords: number };
  };
  kinds: {
    facts: KindScore;
    contradictions: KindScore;
    objections: KindScore & { answersMatched: number; playStated: number };
    fields: KindScore & { sameRole: number };
    limits: KindScore & { sameSetting: number };
    never: KindScore;
    pains: KindScore;
    openerTopics: KindScore;
    stepOrder: KindScore;
  };
};

const kindScore = (expected: number, produced: number | null, r: { found: Found[]; missed: string[] }, extra: Output[] | null, splits: Found[] = []): KindScore => ({
  expected,
  produced,
  found: r.found.length,
  missed: r.missed,
  extra: extra ? extra.length : null,
  extraItems: extra ? extra.map((o) => o.text.slice(0, 160)) : [],
  splits: splits.length,
  matches: r.found,
});

/** Every seller-facing text of a payload (Hebrew versions included; ids, enums, counts and the old text an `updates` names left out). */
const SKIP = new Set(["kind", "key", "stage", "setting", "play", "sku", "askedInCalls", "maxDiscountPercent", "qty", "updates"]);
export function payloadTexts(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") { if (v.trim()) out.push(v); }
  else if (Array.isArray(v)) v.forEach((x) => payloadTexts(x, out));
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) if (!SKIP.has(k)) payloadTexts(x, out);
  return out;
}

/** The main text of a suggestion (what duplicates are judged on), with what must also be equal (a play). */
function mainText(p: SuggestionPayload): string {
  switch (p.kind) {
    case "goal": case "tone": return p.text;
    case "field": return p.label;
    case "discovery_question": return p.question;
    case "objection": return p.objection;
    case "limit": case "never": return p.rule;
    case "opener": return [p.leadsAskAbout, p.openingQuestion].join(" ");
    case "play_content": return `${p.play}: ${p.content}`;
    case "play_card": return `${p.play}: ${p.when}`;
    case "catalog_item": return p.sku;
  }
}

/** Trap leaks: each trap's pattern over fact statements and suggestion texts (deterministic). */
export function trapLeaks(traps: readonly KeyTrap[], facts: readonly EvalFact[], suggestions: readonly EvalSuggestion[]): { checked: number; leaks: TrapLeak[] } {
  const leaks: TrapLeak[] = [];
  let checked = 0;
  for (const t of traps) {
    if (t.in.includes("facts")) {
      for (const f of facts) {
        if (f.status === "rejected") continue;
        checked++;
        if (t.pattern.test(f.statement)) leaks.push({ trap: t.id, where: "fact", kind: f.topic, ref: f.id, text: f.statement.slice(0, 200) });
      }
    }
    if (t.in.includes("suggestions")) {
      for (const s of suggestions) {
        if (s.status === "rejected" || t.allowKinds?.includes(s.kind)) continue;
        checked++;
        const hit = payloadTexts(s.payload).find((x) => t.pattern.test(x));
        if (hit) leaks.push({ trap: t.id, where: "suggestion", kind: s.kind, ref: s.id, text: hit.slice(0, 200) });
      }
    }
  }
  return { checked, leaks };
}

/** Near-duplicate pairs among facts, and among suggestions of the same kind (lib/pipeline/dedup.ts, same rules as storeFacts). */
export function duplicatePairs(facts: readonly EvalFact[], suggestions: readonly EvalSuggestion[]): { facts: number; suggestions: number; pairs: DuplicatePair[] } {
  const pairs: DuplicatePair[] = [];
  const live = facts.filter((f) => f.status !== "rejected");
  const dup = (a: string, b: string) => normalizeStatement(a) === normalizeStatement(b) || nearDuplicate(a, b);
  for (let i = 0; i < live.length; i++) for (let j = i + 1; j < live.length; j++) {
    if (dup(live[i].statement, live[j].statement)) pairs.push({ kind: "fact", a: live[i].id, b: live[j].id });
  }
  const nf = pairs.length;
  const sg = suggestions.filter((s) => s.status !== "rejected");
  for (let i = 0; i < sg.length; i++) for (let j = i + 1; j < sg.length; j++) {
    if (sg[i].kind === sg[j].kind && dup(mainText(sg[i].payload), mainText(sg[j].payload))) pairs.push({ kind: sg[i].kind, a: sg[i].id, b: sg[j].id });
  }
  return { facts: nf, suggestions: pairs.length - nf, pairs };
}

/** The sections as the pipeline's quote check reads them (service.ts corpusIndex, from plain rows). */
export function indexOf(sources: readonly EvalSource[], sections: readonly EvalSection[]): CorpusIndex {
  return new Map(sources.map((s) => {
    const own = sections.filter((x) => x.sourceId === s.id);
    return [s.id, {
      kind: s.kind, title: s.title ?? s.key, locators: new Set(own.map((x) => x.locator)),
      sections: own.map((x) => ({ locator: x.locator, text: normalizeQuote(x.text), heading: x.heading ?? null })),
    }];
  }));
}

/** Stored items whose evidence points at a real section (facts: source and locator; suggestions: every quote found where it is credited). */
export function evidenceCheck(input: Pick<EvalInput, "sources" | "sections" | "facts" | "suggestions">): AnalysisReport["evidence"] {
  const index = indexOf(input.sources, input.sections);
  const invalid: { ref: string; reason: string }[] = [];
  let items = 0;
  for (const f of input.facts) {
    if (f.status === "rejected") continue;
    items++;
    const src = f.sourceId ? index.get(f.sourceId) : undefined;
    if (!src) invalid.push({ ref: f.id, reason: f.sourceId ? "unknown source" : "no source" });
    else if (!f.sourceLocator || !src.locators.has(f.sourceLocator)) invalid.push({ ref: f.id, reason: "unknown locator" });
  }
  for (const s of input.suggestions) {
    if (s.status === "rejected") continue;
    items++;
    if (s.evidence.length === 0) { invalid.push({ ref: s.id, reason: "no evidence" }); continue; }
    const bad = s.evidence.find((e) => {
      if (!index.get(e.sourceId)?.locators.has(e.locator)) return true;
      const v = verifyQuote(e, index);
      return !v || (v.how !== "ok" && v.how !== "unchecked");
    });
    if (bad) invalid.push({ ref: s.id, reason: `quote not at ${bad.locator}` });
  }
  return { items, valid: items - invalid.length, rate: items ? Math.round(((items - invalid.length) / items) * 1000) / 1000 : 1, invalid };
}

/** What the guards dropped, summed over the runs (run results in pipeline_runs.usage.result). */
export function guardCounts(runs: readonly EvalRun[]): AnalysisReport["guards"] {
  const g: AnalysisReport["guards"] = {
    facts: { noEvidence: 0, customerSpecific: 0, pricing: 0, duplicates: 0 },
    evidenceCheck: { relocated: 0, reattributed: 0, unverified: 0, notFound: 0 },
    playbook: { dropped: 0, customerSpecific: 0, buyerWords: 0 },
  };
  for (const r of runs) {
    if (r.status !== "done" || !r.result) continue;
    if (r.kind === "facts") {
      const f = r.result as FactsRunResult;
      for (const k of Object.keys(g.facts) as (keyof typeof g.facts)[]) g.facts[k] += f.dropped?.[k] ?? 0;
    } else {
      const p = r.result as PlaybookRunResult;
      g.playbook.dropped += p.dropped ?? 0;
      for (const d of p.customerGuard?.items ?? []) {
        if (d.reason === "customer_specific") g.playbook.customerSpecific++;
        else g.playbook.buyerWords++;
      }
    }
    const e = (r.result as { evidenceCheck?: EvidenceCheck }).evidenceCheck;
    if (e) for (const k of Object.keys(g.evidenceCheck) as (keyof EvidenceCheck)[]) g.evidenceCheck[k] += e[k] ?? 0;
  }
  return g;
}

const ofKind = <K extends SuggestionKind>(s: readonly EvalSuggestion[], kind: K) =>
  s.filter((x) => x.kind === kind && x.status !== "rejected") as (EvalSuggestion & { payload: Extract<SuggestionPayload, { kind: K }> })[];
const ROLE_OF: Record<string, string> = { before_quote: "before_quote", before_order_form: "before_order_form", optional: "helpful" };

/** Scores one company's stored analysis against its answer key. */
export async function scoreAnalysis(input: EvalInput, key: AnswerKey, matcher: Matcher = tokenMatcher()): Promise<AnalysisReport> {
  const facts = input.facts.filter((f) => f.status !== "rejected");
  const sg = input.suggestions.filter((s) => s.status !== "rejected");
  const counts: Record<string, number> = {};
  for (const s of sg) counts[s.kind] = (counts[s.kind] ?? 0) + 1;
  const sortedCounts = Object.fromEntries(Object.keys(counts).sort().map((k) => [k, counts[k]]));

  // Facts.
  const factOut: Output[] = facts.map((f) => ({ ref: f.id, text: f.statement }));
  const factKeys = key.mustFind.map((f) => ({ id: f.id, texts: [f.gist] }));
  const fr = await matchItems(factKeys, factOut, matcher);
  const factsScore = kindScore(key.mustFind.length, facts.length, fr, fr.unused);

  // Contradictions: a recorded contradiction whose facts match every side of a key contradiction.
  const byId = new Map(input.facts.map((f) => [f.id, f.statement]));
  const recorded = input.runs.flatMap((r) => (r.kind === "facts" && r.status === "done" ? (r.result as FactsRunResult | null)?.contradictions ?? [] : []))
    .map((c, i) => ({ ref: `contradiction-${i + 1}`, texts: c.factIds.map((id) => byId.get(id) ?? "").filter(Boolean) }));
  const cFound: Found[] = [];
  const cMissed: string[] = [];
  const cUsed = new Set<string>();
  for (const k of key.contradictions) {
    let hit: string | null = null;
    for (const c of recorded) {
      if (cUsed.has(c.ref)) continue;
      let all = true;
      for (const side of k.sides) {
        const cand = c.texts.map((t) => ({ t, s: overlapScore(side.gist, t) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, TOP_CANDIDATES);
        let ok = false;
        for (const x of cand) if (await matcher.same(side.gist, x.t)) { ok = true; break; }
        if (!ok) { all = false; break; }
      }
      if (all) { hit = c.ref; break; }
    }
    if (hit) { cUsed.add(hit); cFound.push({ key: k.id, ref: hit }); } else cMissed.push(k.id);
  }
  const contradictions = kindScore(key.contradictions.length, recorded.length, { found: cFound, missed: cMissed },
    recorded.filter((c) => !cUsed.has(c.ref)).map((c) => ({ ref: c.ref, text: c.texts.join(" | ") })));

  // Objections: by the buyer's words (any wording); then the answer; the play is never stated by the analysis today (gap A3).
  const objs = ofKind(sg, "objection");
  const objOut: Output[] = objs.map((o) => ({ ref: o.id, text: o.payload.objection }));
  const objKeys = key.objections.map((o) => ({ id: o.id, texts: o.wordings }));
  const or = await matchItems(objKeys, objOut, matcher);
  const os = await splitsOf(objKeys, or.found, or.unused, matcher);
  let answersMatched = 0;
  for (const f of or.found) {
    const k = key.objections.find((x) => x.id === f.key)!;
    const o = objs.find((x) => x.id === f.ref)!;
    if (await matcher.same(k.answer, o.payload.answer)) answersMatched++;
  }
  const playStated = objs.filter((o) => typeof (o.payload as { play?: unknown }).play === "string").length;
  const objections = { ...kindScore(key.objections.length, objs.length, or, os.extra, os.splits), answersMatched, playStated };

  // Fields: playbook fields and discovery questions (both become fields at merge).
  const fieldItems = [...ofKind(sg, "field"), ...ofKind(sg, "discovery_question")];
  const fieldOut: Output[] = fieldItems.map((f) => ({ ref: f.id, text: f.payload.kind === "field" ? `${f.payload.label}. ${f.payload.example}` : `${f.payload.label}. ${f.payload.question}` }));
  const fieldKeys = key.fields.map((f) => ({ id: f.id, texts: [f.label] }));
  const flr = await matchItems(fieldKeys, fieldOut, matcher);
  const sameRole = flr.found.filter((f) => {
    const k = key.fields.find((x) => x.id === f.key)!;
    const o = fieldItems.find((x) => x.id === f.ref)!;
    return ROLE_OF[o.payload.stage ?? "optional"] === k.role;
  }).length;
  const fields = { ...kindScore(key.fields.length, fieldItems.length, flr, flr.unused), sameRole };

  // Limits.
  const lims = ofKind(sg, "limit");
  const lr = await matchItems(key.limits.map((l) => ({ id: l.id, texts: [l.gist] })), lims.map((l) => ({ ref: l.id, text: l.payload.rule })), matcher);
  const sameSetting = lr.found.filter((f) => key.limits.find((x) => x.id === f.key)!.setting === (lims.find((x) => x.id === f.ref)!.payload.setting ?? "exception")).length;
  const limits = { ...kindScore(key.limits.length, lims.length, lr, lr.unused), sameSetting };

  // Never-do rules.
  const nev = ofKind(sg, "never");
  const nr = await matchItems(key.never.map((n) => ({ id: n.id, texts: [n.gist] })), nev.map((n) => ({ ref: n.id, text: n.payload.rule })), matcher);
  const never = kindScore(key.never.length, nev.length, nr, nr.unused);

  // Pains: no output of their own (gap A2); looked for in facts, play facts, discovery questions and objections.
  const painOut: Output[] = [
    ...factOut,
    ...ofKind(sg, "play_content").map((p) => ({ ref: p.id, text: p.payload.content })),
    ...ofKind(sg, "discovery_question").map((p) => ({ ref: p.id, text: `${p.payload.label}. ${p.payload.question}` })),
    ...objs.map((o) => ({ ref: o.id, text: `${o.payload.objection} ${o.payload.answer}` })),
  ];
  const pr = await matchItems(key.pains.map((p) => ({ id: p.id, texts: [p.gist] })), painOut, matcher);
  const pains = kindScore(key.pains.length, null, pr, null);

  // Opener topics.
  const topics = ofKind(sg, "opener").flatMap((o) => openerPayloadTopics(o.payload).map((t, i) => ({ ref: `${o.id}#${i + 1}`, text: t.en })));
  const tr = await matchItems(key.openerTopics.map((t, i) => ({ id: `topic-${i + 1}`, texts: [t] })), topics, matcher);
  const openerTopics = kindScore(key.openerTopics.length, topics.length, tr, tr.unused);

  // The order of the conversation: no output exists (gap A1).
  const stepOrder = kindScore(key.stepOrder.length, 0, { found: [], missed: key.stepOrder.map((_, i) => `step-${i + 1}`) }, []);

  return {
    company: input.company,
    counts: { sources: input.sources.length, sections: input.sections.length, facts: facts.length, suggestions: sortedCounts },
    evidence: evidenceCheck(input),
    traps: trapLeaks(key.mustNotAppear, input.facts, input.suggestions),
    duplicates: duplicatePairs(input.facts, input.suggestions),
    guards: guardCounts(input.runs),
    kinds: { facts: factsScore, contradictions, objections, fields, limits, never, pains, openerTopics, stepOrder },
  };
}
