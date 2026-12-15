/**
 * A cheap text similarity (pure, no AI; unit-tested): shared content words. Used to pick the few closest items worth a
 * model's question (lib/pipeline/same-meaning.ts) and by the analysis eval's free matcher (tests/helpers/analysis-eval.ts).
 * Any language: words are the letters and digits of lib/pipeline/dedup.ts factTokens; the common-word list is English
 * only, which just makes other languages score a little higher.
 */
import { factTokens } from "./dedup";

const STOP = new Set([
  "a", "an", "the", "and", "or", "of", "to", "in", "on", "for", "with", "by", "at", "from", "is", "are", "be", "it", "its", "this", "that", "as",
  "we", "you", "your", "our", "they", "their", "can", "will", "not", "no", "do", "does", "per", "each", "about", "up", "any", "all", "has", "have",
  "when", "which", "who", "than", "there", "into", "only", "also", "more", "most", "one", "s",
]);

/** Content words of a text (dedup.ts factTokens, common words dropped, a plural "s" folded). */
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

const SCRIPTS: [string, RegExp][] = [
  ["latin", /\p{Script=Latin}/u], ["hebrew", /\p{Script=Hebrew}/u], ["arabic", /\p{Script=Arabic}/u], ["cyrillic", /\p{Script=Cyrillic}/u],
  ["greek", /\p{Script=Greek}/u], ["han", /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u], ["hangul", /\p{Script=Hangul}/u],
  ["thai", /\p{Script=Thai}/u], ["devanagari", /\p{Script=Devanagari}/u],
];

/** The script most letters of a text are written in ("" when it has no letters, "other" for scripts not listed). */
export function mainScript(text: string): string {
  const counts = new Map<string, number>();
  for (const ch of text) {
    if (!/\p{L}/u.test(ch)) continue;
    const s = SCRIPTS.find(([, re]) => re.test(ch))?.[0] ?? "other";
    counts.set(s, (counts.get(s) ?? 0) + 1);
  }
  let best = "";
  let n = 0;
  for (const [s, c] of counts) if (c > n) { best = s; n = c; }
  return best;
}
