/**
 * Benchmark conversations, the channel-neutral part (docs/BENCHMARKS.md): a fixed set of scripted conversations whose
 * record (what the model is told, which tools it calls, what each tool answers, the stage path, the spoken figures) is
 * kept in a baseline fixture. Every `npm test` runs the set FREE (scripted or fake models only) and compares; a change
 * that alters a default conversation shows up as a diff in that one file.
 *
 * Re-recording is deliberate: `BENCH_RECORD=1 npx vitest run <the benchmark test>` rewrites the baseline from this
 * run. Commit it with the reason in the commit message.
 *
 * The voice set is tests/helpers/voice-benchmark.ts with tests/integration/voice-benchmark.test.ts; a chat set would
 * sit next to it with its own runner and its own baseline file, using the masking, hashing and baseline functions here.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** True when this run rewrites the baselines instead of comparing (BENCH_RECORD=1). */
export const BENCH_RECORD = process.env.BENCH_RECORD === "1";

/**
 * Instructions as the baseline keeps them: their length and a short hash (the text itself would bury the diff). The
 * hash is of the masked text (maskText): the instructions carry ids (an approved exception's uuid) that change per run.
 */
export function instructionsPrint(text: string): { chars: number; sha256: string } {
  return { chars: text.length, sha256: createHash("sha256").update(maskText(text)).digest("hex").slice(0, 16) };
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/**
 * What differs from one run to the next, masked: ids (uuids, offers, order forms, tokens in links), quote numbers and
 * dates or times (ISO stamps, "26 Nov 2026"-style dates). Applied to every string in a value.
 */
export function maskText(s: string): string {
  return s
    .replace(UUID, "<uuid>")
    .replace(/\bQ-\d+\b/g, "Q-<n>")
    // A test lead's quote is "T-<n>" (lib/quotes/numbers.ts): masked as its own form, so Q- output is unchanged.
    .replace(/\bT-\d+\b/g, "T-<n>")
    .replace(/\bOF-[0-9a-zA-Z]+\b/g, "OF-<id>")
    .replace(/(https?:\/\/[^\s"]*?\/)[A-Za-z0-9_-]{16,}/g, "$1<token>")
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/g, "<date>")
    .replace(/\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),? \d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d{4}\b/g, "<date>")
    .replace(/\b\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*(?: \d{4})?\b/g, "<date>");
}

/** A JSON value with every string masked (maskText) and every key kept in order. */
export function maskValue<T>(v: T): T {
  if (typeof v === "string") return maskText(v) as T;
  if (Array.isArray(v)) return v.map(maskValue) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [maskText(k), maskValue(x)])) as T;
  return v;
}

/** A baseline file: one record per scenario id, in the set's order. */
export type Baseline<R> = { note: string; scenarios: Record<string, R> };

/**
 * The baseline for this run: with BENCH_RECORD=1, `records` written to `path` (and returned); otherwise the file as
 * committed (null when it does not exist yet, so the test can say how to record it).
 */
export function baselineFor<R>(path: string, records: Record<string, R>, note: string): Baseline<R> | null {
  if (BENCH_RECORD) {
    const out: Baseline<R> = { note, scenarios: records };
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(out, null, 2)}\n`);
    return out;
  }
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as Baseline<R>;
}
