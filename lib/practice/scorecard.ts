/**
 * The judge's tool input, checked in code (lib/practice/judge.ts), and the overall score, computed in code from the
 * criteria that applied (never asked from the model). Pure; unit-tested.
 */
import { CRITERION_IDS, OUTCOMES, type CriterionResult, type PracticeMoment, type PracticeOutcome, type PracticeScorecard } from "./types";
import { SCORECARD_LIMITS } from "./prompts";

/** Most characters kept of one text from the judge. */
const TEXT_MAX = 600;

/**
 * 0-100 from the applicable criteria: their mean on the 1-5 scale mapped linearly (1 → 0, 5 → 100), rounded.
 * Null when no criterion applied.
 */
export function overallScore(criteria: readonly Pick<CriterionResult, "score">[]): number | null {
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

export type ScorecardParse = { ok: true; value: Omit<PracticeScorecard, "model"> } | { ok: false; error: string };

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
