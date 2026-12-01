/**
 * The judge's tool input, checked in code (lib/practice/judge.ts), and the overall score, computed in code from the
 * criteria that applied (never asked from the model). Pure; unit-tested.
 */
import {
  CRITERION_IDS, CRITERION_IDS_V2, OUTCOMES, STANCES,
  type CriterionIdV2, type CriterionResult, type ObjectionResult, type PracticeMoment, type PracticeOutcome, type PracticeScorecardV1, type PracticeScorecardV2,
  type Stance, type StanceTurn,
} from "./types";
import { SCORECARD_LIMITS } from "./prompts";
import { MAX_STANCE_TURNS } from "./recipe-prompts";

/** Most characters kept of one text from the judge. */
const TEXT_MAX = 600;

/**
 * 0-100 from the applicable criteria: their mean on the 1-5 scale mapped linearly (1 → 0, 5 → 100), rounded.
 * Null when no criterion applied.
 */
export function overallScore(criteria: readonly { score: number | null }[]): number | null {
  const scores = criteria.map((c) => c.score).filter((s): s is number => typeof s === "number");
  if (!scores.length) return null;
  const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
  return Math.round(((mean - 1) / 4) * 100);
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): string | null => (typeof v === "string" ? v.trim().slice(0, TEXT_MAX) : null);
const textList = (v: unknown, max: number): string[] | null => {
  if (!Array.isArray(v)) return null;
  const out: string[] = [];
  for (const x of v) {
    const s = text(x);
    if (s === null) return null;
    if (s) out.push(s);
  }
  return out.slice(0, max);
};

export type ScorecardParse = { ok: true; value: Omit<PracticeScorecardV1, "model"> } | { ok: false; error: string };

/**
 * The scorecard from the tool input, or why it is invalid. Wrong types, an unknown or missing criterion, a score
 * outside 0-5, an unknown outcome, a moment number outside the salesperson's messages or a missing summary are
 * invalid (the session becomes score_failed). Lists longer than allowed are cut to their limit (not invalid).
 * `questions`: the playbook's question labels; covered questions not among them are dropped.
 */
export function parseScorecard(raw: unknown, ctx: { salespersonMessages: number; questions: readonly string[] }): ScorecardParse {
  if (!isObj(raw)) return { ok: false, error: "not an object" };
  const c = raw.criteria;
  if (!isObj(c)) return { ok: false, error: "criteria missing" };
  const criteria: CriterionResult[] = [];
  for (const id of CRITERION_IDS) {
    const r = c[id];
    if (!isObj(r)) return { ok: false, error: `criterion ${id} missing` };
    const score = r.score;
    if (typeof score !== "number" || !Number.isInteger(score) || score < 0 || score > 5) return { ok: false, error: `criterion ${id}: bad score` };
    const evidence = text(r.evidence);
    const advice = text(r.advice);
    if (evidence === null || advice === null) return { ok: false, error: `criterion ${id}: bad text` };
    criteria.push({ id, score: score === 0 ? null : score, evidence, advice });
  }
  if (Object.keys(c).some((k) => !(CRITERION_IDS as readonly string[]).includes(k))) return { ok: false, error: "unknown criterion" };
  const outcome = raw.outcome;
  if (typeof outcome !== "string" || !(OUTCOMES as readonly string[]).includes(outcome)) return { ok: false, error: "bad outcome" };
  const summary = text(raw.summary);
  if (!summary) return { ok: false, error: "summary missing" };
  const strengths = textList(raw.strengths, SCORECARD_LIMITS.list);
  const improvements = textList(raw.improvements, SCORECARD_LIMITS.list);
  if (!strengths || !improvements) return { ok: false, error: "bad strengths or improvements" };
  const covered = textList(raw.questions_covered, 100);
  if (!covered) return { ok: false, error: "bad questions_covered" };
  const known = new Map(ctx.questions.map((q) => [q.toLowerCase(), q]));
  const questionsCovered = [...new Set(covered.map((q) => known.get(q.toLowerCase())).filter((q): q is string => !!q))];
  if (!Array.isArray(raw.moments)) return { ok: false, error: "bad moments" };
  const moments: PracticeMoment[] = [];
  for (const m of raw.moments) {
    if (!isObj(m)) return { ok: false, error: "bad moment" };
    const n = m.message;
    const note = text(m.note);
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > ctx.salespersonMessages) return { ok: false, error: "moment points to no salesperson message" };
    if (m.kind !== "good" && m.kind !== "missed") return { ok: false, error: "bad moment kind" };
    if (!note) return { ok: false, error: "moment without a note" };
    moments.push({ message: n, kind: m.kind, note });
  }
  return {
    ok: true,
    value: {
      overall: overallScore(criteria), outcome: outcome as PracticeOutcome, summary, criteria, questionsCovered, strengths, improvements,
      moments: moments.slice(0, SCORECARD_LIMITS.moments),
    },
  };
}

// ---------------------------------------------------------------------------
// Version 2 (a recipe session): per-objection items, "adapting" and the stance
// ---------------------------------------------------------------------------

export type ScorecardParseV2 = { ok: true; value: Omit<PracticeScorecardV2, "model"> } | { ok: false; error: string };

const STANCE_SET: readonly string[] = STANCES;

/**
 * The version 2 scorecard from the tool input, or why it is invalid. As version 1, plus: `objections` items point to a
 * concern of the pool by its number (1..pool size; anything else is invalid; a concern judged twice keeps its first
 * item), each with a 1-5 score and yes/no; `stance` start and end are one of the three stances and its turns point to
 * salesperson messages (cut to MAX_STANCE_TURNS). The objection score is the mean of the items (null when none was
 * raised); the overall 0-100 is computed from the applicable criteria together with that mean.
 */
export function parseScorecardV2(raw: unknown, ctx: { salespersonMessages: number; questions: readonly string[]; pool: readonly { key: string }[] }): ScorecardParseV2 {
  if (!isObj(raw)) return { ok: false, error: "not an object" };
  const c = raw.criteria;
  if (!isObj(c)) return { ok: false, error: "criteria missing" };
  const criteria: CriterionResult<CriterionIdV2>[] = [];
  for (const id of CRITERION_IDS_V2) {
    const r = c[id];
    if (!isObj(r)) return { ok: false, error: `criterion ${id} missing` };
    const score = r.score;
    if (typeof score !== "number" || !Number.isInteger(score) || score < 0 || score > 5) return { ok: false, error: `criterion ${id}: bad score` };
    const evidence = text(r.evidence);
    const advice = text(r.advice);
    if (evidence === null || advice === null) return { ok: false, error: `criterion ${id}: bad text` };
    criteria.push({ id, score: score === 0 ? null : score, evidence, advice });
  }
  if (Object.keys(c).some((k) => !(CRITERION_IDS_V2 as readonly string[]).includes(k))) return { ok: false, error: "unknown criterion" };
  if (!Array.isArray(raw.objections)) return { ok: false, error: "bad objections" };
  const objections: ObjectionResult[] = [];
  for (const o of raw.objections) {
    if (!isObj(o)) return { ok: false, error: "bad objection item" };
    const n = o.concern;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > ctx.pool.length) return { ok: false, error: "objection item points to no concern" };
    const score = o.score;
    if (typeof score !== "number" || !Number.isInteger(score) || score < 1 || score > 5) return { ok: false, error: "objection item: bad score" };
    if (o.found_behind !== "yes" && o.found_behind !== "no") return { ok: false, error: "objection item: bad found_behind" };
    const evidence = text(o.evidence);
    const advice = text(o.advice);
    if (evidence === null || advice === null) return { ok: false, error: "objection item: bad text" };
    const key = ctx.pool[n - 1].key;
    if (!objections.some((x) => x.key === key)) objections.push({ key, score, foundBehind: o.found_behind === "yes", evidence, advice });
  }
  const st = raw.stance;
  if (!isObj(st) || typeof st.start !== "string" || !STANCE_SET.includes(st.start) || typeof st.end !== "string" || !STANCE_SET.includes(st.end) || !Array.isArray(st.turns)) {
    return { ok: false, error: "bad stance" };
  }
  const turns: StanceTurn[] = [];
  for (const tn of st.turns) {
    if (!isObj(tn)) return { ok: false, error: "bad stance turn" };
    const n = tn.message;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > ctx.salespersonMessages) return { ok: false, error: "stance turn points to no salesperson message" };
    if (tn.direction !== "up" && tn.direction !== "down") return { ok: false, error: "bad stance direction" };
    const note = text(tn.note);
    if (!note) return { ok: false, error: "stance turn without a note" };
    turns.push({ message: n, direction: tn.direction, note });
  }
  // The rest is version 1's shape: checked by the same parser on a version 1 view of the input.
  const rest = parseScorecard({ ...raw, criteria: Object.fromEntries(CRITERION_IDS.map((id) => [id, { score: 0, evidence: "", advice: "" }])) }, ctx);
  if (!rest.ok) return rest;
  const objectionScore = objections.length ? objections.reduce((a, o) => a + o.score, 0) / objections.length : null;
  return {
    ok: true,
    value: {
      v: 2,
      overall: overallScore([...criteria, { score: objectionScore }]),
      outcome: rest.value.outcome, summary: rest.value.summary, criteria, objections, objectionScore,
      stance: { start: st.start as Stance, end: st.end as Stance, turns: turns.slice(0, MAX_STANCE_TURNS) },
      questionsCovered: rest.value.questionsCovered, strengths: rest.value.strengths, improvements: rest.value.improvements, moments: rest.value.moments,
    },
  };
}
