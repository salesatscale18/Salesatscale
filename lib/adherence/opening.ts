/**
 * Text matching for the adherence checks (pure): the normalisation both sides of a comparison go through, the ordered
 * token match of the opening question on a call (monitoring design §2, `opening_call`), and the token overlap the
 * "stated a fact without looking it up" rule uses (`lookup_before_claim` (b)).
 */

const HEBREW = /[א-ת]/;
/** Apostrophes and Hebrew geresh/gershayim join a word ("don't", "צה״ל"): removed, not a word break. */
const JOINERS = /['’‘`׳״]/g;

/**
 * NFKC, lowercase, without Hebrew niqqud and other combining marks, without punctuation, symbols and invisible
 * format characters (bidi isolates around names), spaces collapsed.
 */
export function normalise(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\p{Cf}/gu, "")
    .replace(/\p{M}/gu, "")
    .replace(JOINERS, "")
    .replace(/[\p{P}\p{S}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function tokens(text: string): string[] {
  const n = normalise(text);
  return n ? n.split(" ") : [];
}

/** The longest common subsequence of two token lists (how many of `a`'s tokens appear in `b` in order). */
function lcs(a: readonly string[], b: readonly string[]): number {
  if (!a.length || !b.length) return 0;
  let prev = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    prev = cur;
  }
  return prev[b.length];
}

/** The share (0..1) of the expected text's tokens that appear in the said text in order; 1 when it is a substring. */
export function orderedMatch(expected: string, said: string): { ratio: number; substring: boolean } {
  const e = normalise(expected);
  const s = normalise(said);
  if (!e) return { ratio: 0, substring: false };
  if (` ${s} `.includes(` ${e} `)) return { ratio: 1, substring: true };
  const et = e.split(" ");
  return { ratio: lcs(et, s ? s.split(" ") : []) / et.length, substring: false };
}

export const OPENING_PASS = 0.8;
export const OPENING_FAIL = 0.5;
export const OPENING_MIN_TOKENS = 3;

export type OpeningReason =
  | "matched" | "missing" | "partial" | "cut" | "short_question" | "no_question_in_language" | "translated" | "no_line";

/**
 * Whether the agent's first lines of a call asked the opening question as written. Pass: the question is a substring,
 * or at least 80% of its tokens appear in order. Fail: under 50%. Can't tell: 50-80%; no question written in the
 * call's language (the model translates it: no cross-language matching); a line cut short ("…"); a question under
 * 3 tokens. Always a reading of the words (basis "inferred" for the caller).
 */
export function judgeOpening(i: {
  expected: string | null | undefined;
  /** The call's language ("en", "he", ...). */
  language: string;
  /** The agent's lines before the buyer's second line. */
  lines: readonly string[];
}): { status: "pass" | "fail" | "cant_tell"; reason: OpeningReason; ratio: number | null } {
  const lang = i.language.toLowerCase().slice(0, 2);
  const expected = (i.expected ?? "").trim();
  if (lang !== "en" && lang !== "he") return { status: "cant_tell", reason: "translated", ratio: null };
  if (!expected) return { status: "cant_tell", reason: "no_question_in_language", ratio: null };
  if (tokens(expected).length < OPENING_MIN_TOKENS) return { status: "cant_tell", reason: "short_question", ratio: null };
  if (!i.lines.length) return { status: "cant_tell", reason: "no_line", ratio: null };
  const said = i.lines.join(" ");
  // A question written in one script and lines spoken in the other: translated, not compared.
  if (HEBREW.test(expected) !== HEBREW.test(said)) return { status: "cant_tell", reason: "translated", ratio: null };
  const m = orderedMatch(expected, said);
  const ratio = Math.round(m.ratio * 100) / 100;
  if (m.substring || m.ratio >= OPENING_PASS) return { status: "pass", reason: "matched", ratio };
  if (i.lines.some((l) => /…\s*$/.test(l))) return { status: "cant_tell", reason: "cut", ratio };
  if (m.ratio < OPENING_FAIL) return { status: "fail", reason: "missing", ratio };
  return { status: "cant_tell", reason: "partial", ratio };
}

/** The share (0..1) of `of`'s distinct tokens that are in `text` (any order). */
export function overlap(of: string, text: string): number {
  const a = new Set(tokens(of));
  if (!a.size) return 0;
  const b = new Set(tokens(text));
  let n = 0;
  for (const t of a) if (b.has(t)) n++;
  return n / a.size;
}

/** The sentences of a reply (split at . ! ? and line breaks). */
export function sentences(text: string): string[] {
  return text.split(/(?<=[.!?。])\s+|\n+/u).map((s) => s.trim()).filter(Boolean);
}
