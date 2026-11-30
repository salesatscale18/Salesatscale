/**
 * PAID eval of the analysis stage that proposes Simulation room buyers (lib/practice/buyers-stage.ts). NOT run by
 * default, never in CI, never by a test: it calls the real model and spends money, so it needs the owner's approval
 * first (CLAUDE.md "AI spend"). It refuses to run unless PAID_EVAL_APPROVED=1 is set, prints the estimate first and
 * keeps the one call within a hard cap (EVAL_MAX_USD: max_tokens is lowered so even the worst case fits).
 *
 *   npx tsx scripts/eval-practice-buyers.ts --estimate                         # the estimate only (free, no call)
 *   PAID_EVAL_APPROVED=1 EVAL_MAX_USD=0.5 npx tsx scripts/eval-practice-buyers.ts
 *   PAID_EVAL_APPROVED=1 EVAL_OUT=./out EVAL_CORPUS=demo npx tsx scripts/eval-practice-buyers.ts
 *
 * The model: ANTHROPIC_API_KEY (the SDK, as the pipeline uses it), or an Anthropic-compatible gateway at
 * ANTHROPIC_BASE_URL (a dummy key is sent when no key is set; ANTHROPIC_AUTH_TOKEN is read by the SDK when the
 * gateway wants a bearer token). No host is hard-coded. PIPELINE_MODEL picks the model as for the pipeline;
 * EVAL_NO_FALLBACKS=1 drops the server-side refusal fallback (a gateway may not pass the beta through).
 *
 * What it does: an in-memory database (PGlite, the committed migrations; never DATABASE_URL), the fixture company
 * Clearline (scripts/eval-practice-buyers/corpus: website, product sheet, price list, three calls) or, with
 * EVAL_CORPUS=demo, the repo's demo company (thinner: two notes and one call); the corpus exactly as stage 0 builds it;
 * ONE request with the pipeline's system prompt, corpus block (cached) and tools plus propose_buyers, then the
 * buyers instruction and data; the output checked by parseProposedBuyers; and, in EVAL_OUT (default: a new folder in
 * the OS temp dir), the raw tool input, the checked buyers, each buyer's prompt, a markdown report and the usage.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { users } from "@/db/schema";
import { AnthropicPipelineLlm } from "@/lib/pipeline/llm";
import { createTestDb } from "../tests/helpers/db";
import {
  buildBuyersRun, estimateBuyersRun, maxTokensWithin, runBuyersEval, seedDemoAccount, seedFixtureAccount, writeEvalOutput, type BuyersEstimate, type EvalCorpus,
} from "./eval-practice-buyers/eval";

/** The estimate as printed (tokens and USD). */
export function estimateText(e: BuyersEstimate, corpus: EvalCorpus): string {
  return [
    `[eval] corpus: ${corpus}; model ${e.model}.`,
    `[eval] tokens: system+tools ${e.tokens.prefix}, corpus ${e.tokens.corpus}, instruction+data ${e.tokens.instruction}, output ~${e.tokens.output} (max ${e.tokens.maxOutput}).`,
    `[eval] estimated cost of this run: about $${e.eval.usd.toFixed(4)} (1 model call; cache write ${e.eval.usage.cacheWriteTokens}, input ${e.eval.usage.inputTokens}, output ${e.eval.usage.outputTokens} tokens); worst case $${e.worstUsd.toFixed(4)}.`,
    `[eval] for comparison, the stage wired after stage 2 (corpus read from the cache): about $${e.wired.usd.toFixed(4)} per run.`,
  ].join("\n");
}

async function main() {
  const corpus: EvalCorpus = process.env.EVAL_CORPUS === "demo" ? "demo" : "fixture";
  const t = await createTestDb();
  try {
    const [admin] = await t.db.insert(users).values({ clerkId: "eval", email: "eval@x.test", firstName: "Eval", role: "super_admin" }).returning();
    const seeded = corpus === "demo" ? await seedDemoAccount(t.db, admin) : await seedFixtureAccount(t.db, admin);
    const run = await buildBuyersRun(t.db, seeded.accountId, { names: seeded.names, fallbacks: process.env.EVAL_NO_FALLBACKS !== "1" });
    const est = estimateBuyersRun(run.request);
    console.log(estimateText(est, corpus));
    if (process.argv.includes("--estimate")) return;
    if (process.env.PAID_EVAL_APPROVED !== "1") {
      console.error("[eval] refused: this run calls the paid model. Set PAID_EVAL_APPROVED=1 only after the owner approved this run and its estimate.");
      process.exitCode = 2;
      return;
    }
    const baseURL = process.env.ANTHROPIC_BASE_URL?.trim() || undefined;
    const apiKey = process.env.ANTHROPIC_API_KEY?.trim() || (baseURL ? "dummy-key" : "");
    if (!apiKey) {
      console.error("[eval] refused: set ANTHROPIC_API_KEY, or ANTHROPIC_BASE_URL for an Anthropic-compatible gateway.");
      process.exitCode = 2;
      return;
    }
    const cap = Number(process.env.EVAL_MAX_USD) || Math.ceil(est.worstUsd * 100) / 100;
    const maxTokens = maxTokensWithin(run.request, cap);
    if (maxTokens === null) {
      console.error(`[eval] refused: the cap $${cap.toFixed(2)} (EVAL_MAX_USD) is below this run's input cost plus a minimal answer.`);
      process.exitCode = 2;
      return;
    }
    run.request.maxTokens = maxTokens;
    console.log(`[eval] spend cap: $${cap.toFixed(2)} (EVAL_MAX_USD); max_tokens ${maxTokens}, so the worst case stays within it.${baseURL ? " Via ANTHROPIC_BASE_URL." : ""}`);
    const llm = new AnthropicPipelineLlm(new Anthropic({ apiKey, ...(baseURL ? { baseURL } : {}) }));
    const result = await runBuyersEval(llm, run);
    const dir = process.env.EVAL_OUT?.trim() || mkdtempSync(join(tmpdir(), "eval-practice-buyers-"));
    const files = writeEvalOutput(dir, result, est, corpus);
    console.log(`[eval] ${result.error ? `FAILED: ${result.error}` : `${result.parsed?.buyers.length ?? 0} buyers passed the checks`}; dropped ${result.parsed?.dropped.length ?? 0}.`);
    console.log(`[eval] spent: about $${result.usd.toFixed(4)} (input ${result.usage.inputTokens}, output ${result.usage.outputTokens}, cache read ${result.usage.cacheReadTokens}, cache write ${result.usage.cacheWriteTokens}).`);
    console.log(`[eval] wrote ${files.length} files to ${dir}`);
  } finally {
    await t.close();
  }
}

// Runs only as a script (npx tsx scripts/eval-practice-buyers.ts), never on import.
if (process.argv[1]?.endsWith("eval-practice-buyers.ts")) void main();
