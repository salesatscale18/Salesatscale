/**
 * The pure parts of the paid analysis eval (scripts/eval-analysis.ts): the cost estimate, the spend cap, the
 * arguments, and turning recorded model outputs into a free replay for ScriptedPipelineLlm. Unit-tested
 * (tests/unit/eval-analysis.test.ts). No database, no model.
 */
import type { ModelPrice } from "@/lib/ai/models";

/** Tokens one "same meaning?" question to the light model takes (two short texts and the question; an upper estimate). */
export const JUDGE_INPUT_TOKENS = 300;
/** The judge's question: whether the produced item covers the key's item (it usually says more than the gist). */
export const JUDGE_QUESTION = "A is a short expected item from an answer key. B is an item an analysis produced. Does B state the main point of A? B may be worded differently and may say more than A. If a number, duration or amount in A is missing from B or different in B, answer no. If B is about a different subject, answer no.";
/** Times each pair is asked; the majority wins and a split is listed as unsure. */
export const JUDGE_VOTES = 3;
/** Its answer: one word. */
export const JUDGE_OUTPUT_TOKENS = 5;
/** Output items (facts and suggestions) assumed per company for the judge's bound, before the run shows the real number. */
export const OUTPUT_ITEMS_ASSUMED = 80;
/** The default cap: the estimate times this. */
export const CAP_FACTOR = 1.25;

export type CompanyEstimateInput = {
  company: string;
  /** The analysis estimate of lib/pipeline/service.ts planAnalysis (micro-USD). */
  analysisMicros: number;
  /** The most "same meaning?" questions the scoring can ask (tests/helpers/analysis-eval.ts matcherCallBound). */
  judgeCalls: number;
};

export type CompanyEstimate = { company: string; analysisUsd: number; judgeCalls: number; judgeUsd: number; totalUsd: number };
export type EvalEstimate = { companies: CompanyEstimate[]; totalUsd: number; judgeModel: string; detail: string };

const usd = (micros: number) => micros / 1_000_000;
const round4 = (x: number) => Math.round(x * 10_000) / 10_000;

/** The estimated cost per company and in total: the analysis (two stages) plus the light model's judging. */
export function estimateEval(inputs: readonly CompanyEstimateInput[], judge: { model: string; price: Pick<ModelPrice, "input" | "output"> }): EvalEstimate {
  const perCall = (JUDGE_VOTES * (JUDGE_INPUT_TOKENS * judge.price.input + JUDGE_OUTPUT_TOKENS * judge.price.output)) / 1_000_000;
  const companies = inputs.map((c) => {
    const analysisUsd = round4(usd(c.analysisMicros));
    const judgeUsd = round4(c.judgeCalls * perCall);
    return { company: c.company, analysisUsd, judgeCalls: c.judgeCalls, judgeUsd, totalUsd: round4(analysisUsd + judgeUsd) };
  });
  return {
    companies,
    totalUsd: round4(companies.reduce((s, c) => s + c.totalUsd, 0)),
    judgeModel: judge.model,
    detail: `judge: ${JUDGE_VOTES} votes a question, each up to ${JUDGE_INPUT_TOKENS} input and ${JUDGE_OUTPUT_TOKENS} output tokens a question on ${judge.model} at $${judge.price.input}/$${judge.price.output} per MTok`,
  };
}

/** The hard cap in USD: EVAL_MAX_USD when it is a positive number, else the estimate times CAP_FACTOR (rounded up to the cent). */
export function spendCap(estimateUsd: number, env: Record<string, string | undefined>): number {
  const set = Number(env.EVAL_MAX_USD);
  if (Number.isFinite(set) && set > 0) return set;
  return Math.ceil(estimateUsd * CAP_FACTOR * 100) / 100;
}

/**
 * The output tokens a call may still use so that even its worst case stays under the cap: what is left after what
 * was spent and the call's input (no cache assumed), at the output price. Never more than the call asked for.
 */
export function maxTokensWithinCap(p: { capUsd: number; spentUsd: number; inputTokens: number; askedMaxTokens: number; price: Pick<ModelPrice, "input" | "output"> }): number {
  // In micro-USD, rounded, so float noise never takes a token off.
  const leftMicros = Math.round((p.capUsd - p.spentUsd) * 1_000_000 - p.inputTokens * p.price.input);
  if (leftMicros <= 0) return 0;
  return Math.max(0, Math.min(p.askedMaxTokens, Math.floor(leftMicros / p.price.output)));
}

/** The Vercel AI Gateway's address for the Anthropic Messages format (`--gateway`). */
export const GATEWAY_BASE_URL = "https://ai-gateway.vercel.sh";
/** A model id as the gateway names it: "claude-sonnet-5-5" -> "anthropic/claude-sonnet-5.5". */
export const gatewayModel = (model: string) => (model.includes("/") ? model : `anthropic/${model.replace(/-(\d+)-(\d+)$/, "-$1.$2")}`);
/** Back to the id the price table knows: "anthropic/claude-sonnet-5.5" -> "claude-sonnet-5-5". */
export const directModel = (model: string) => model.replace(/^anthropic\//, "").replace(/-(\d+)\.(\d+)$/, "-$1-$2");

export type EvalScenario = "first" | "update";
export type EvalArgs = {
  estimateOnly: boolean; companies: ("a" | "b")[]; out: string | null; gateway: boolean; scenario: EvalScenario;
  /** --replay-run2 <dir>: the update scenario with run 2 replayed from <dir>/company-x/recording-run2.json (free; no model is called). */
  replayRun2: string | null;
};

/**
 * `--estimate`, `--company a|b|all` (default all), `--out <path>`, `--gateway`, `--scenario first|update` (default first),
 * `--replay-run2 <dir>` (the update scenario, run 2 replayed: free; not with --gateway, --estimate or --scenario first).
 * Unknown values: an error.
 */
export function parseEvalArgs(argv: readonly string[]): EvalArgs | { error: string } {
  const at = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] ?? "" : null;
  };
  const company = at("--company") ?? "all";
  if (!["a", "b", "all"].includes(company)) return { error: `--company must be a, b or all (got "${company}")` };
  const out = at("--out");
  if (out === "") return { error: "--out needs a path" };
  const replayRun2 = at("--replay-run2");
  if (replayRun2 === "") return { error: "--replay-run2 needs a folder" };
  const scenario = at("--scenario") ?? (replayRun2 !== null ? "update" : "first");
  if (scenario !== "first" && scenario !== "update") return { error: `--scenario must be first or update (got "${scenario}")` };
  const gateway = argv.includes("--gateway");
  const estimateOnly = argv.includes("--estimate");
  if (replayRun2 !== null && (scenario !== "update" || gateway || estimateOnly)) return { error: "--replay-run2 replays the update scenario for free: not with --scenario first, --gateway or --estimate" };
  return { estimateOnly, companies: company === "all" ? ["a", "b"] : [company as "a" | "b"], out, gateway, scenario, replayRun2 };
}

/** One recorded model call of the analysis: the tool it returned and what it said. */
export type RecordedCall = { tool: string; input: unknown; model: string; usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number } };
/** What the eval writes for a free replay later: the fixture key of every source id the outputs name, and the calls. */
export type Recording = { company: string; sourceIds: Record<string, string>; calls: RecordedCall[] };

/** A recording's tool inputs with its source ids swapped for a new seeding's ids (same fixture keys), in call order. */
export function replayInputs(rec: Recording, newIds: Record<string, string>): { name: string; input: unknown }[] {
  const swap = new Map<string, string>();
  for (const [key, oldId] of Object.entries(rec.sourceIds)) if (newIds[key]) swap.set(oldId, newIds[key]);
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return swap.get(v) ?? v;
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return rec.calls.map((c) => ({ name: c.tool, input: walk(c.input) }));
}

// ---------------------------------------------------------------------------
// Update scenario (--scenario update): run 1 replayed for free, run 2 paid
// ---------------------------------------------------------------------------

/** The recorded baseline run 1 is replayed from (tests/fixtures/analysis/baseline-2026-12-13/company-x/recording.json). */
export const UPDATE_BASELINE_DIR = "tests/fixtures/analysis/baseline-2026-12-13";

/**
 * Recorded run 2 of the update scenario, paid on 14 Dec 2026 (tests/fixtures/analysis/update-2026-12-14/README.md):
 * <dir>/v7 and <dir>/v8, each with company-x/recording-run2.json and meta.json ({ prompt }).
 */
export const UPDATE_RUN2_DIR = "tests/fixtures/analysis/update-2026-12-14";

/** The prompt a run-2 recording folder says it was made with (its meta.json), or null when it says none. */
export function recordedPrompt(meta: unknown): "v7" | "v8" | null {
  const p = (meta as { prompt?: unknown } | null)?.prompt;
  return p === "v7" || p === "v8" ? p : null;
}

export type UpdateEstimateInput = {
  company: string;
  /** Run 2's analysis estimate (planAnalysis after the free replay, the decisions and the source changes; micro-USD). */
  run2Micros: number;
  /** The most "same meaning?" questions the update scoring can ask (tests/helpers/analysis-update-eval.ts updateMatcherCallBound). */
  judgeCalls: number;
  /** Input tokens the v7 prompt sends fewer than v8 in run 2 (the shorter instruction, no earlier_suggestions or new_or_changed_sources). */
  v7FewerInputTokens: number;
};

/**
 * The update scenario's estimate per company and in total, for the current prompt (v8) and for v7
 * (EVAL_PLAYBOOK_PROMPT=v7): run 2 only (run 1 is replayed for free) plus the judge. v7's run 2 is v8's minus its
 * fewer input tokens at the pipeline model's input price (stage 2 reads them uncached).
 */
export function estimateUpdateEval(
  inputs: readonly UpdateEstimateInput[], judge: { model: string; price: Pick<ModelPrice, "input" | "output"> }, pipelinePrice: Pick<ModelPrice, "input">,
): { v8: EvalEstimate; v7: EvalEstimate } {
  const v8 = estimateEval(inputs.map((c) => ({ company: c.company, analysisMicros: c.run2Micros, judgeCalls: c.judgeCalls })), judge);
  const v7 = estimateEval(inputs.map((c) => ({
    company: c.company, analysisMicros: Math.max(0, c.run2Micros - Math.round(c.v7FewerInputTokens * pipelinePrice.input)), judgeCalls: c.judgeCalls,
  })), judge);
  return { v8, v7 };
}
