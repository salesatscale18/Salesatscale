/**
 * PAID extraction eval of the source analysis (docs/analysis-plan.md section 4, T2). NOT run by default, never in CI,
 * never by a test, not a package.json script: it calls the real model and spends money, so every run needs the owner's
 * approval with its estimate first (CLAUDE.md "AI spend"). It refuses to run unless PAID_EVAL_APPROVED=1 and
 * ANTHROPIC_API_KEY are set, prints the estimate first, and keeps every call under a hard cap (EVAL_MAX_USD, default
 * the estimate x 1.25): each call's max_tokens is lowered so that even its worst case fits what is left.
 *
 *   npx tsx scripts/eval-analysis.ts --estimate                              # the estimate only (free, no call)
 *   npx tsx scripts/eval-analysis.ts --estimate --company a
 *   PAID_EVAL_APPROVED=1 EVAL_MAX_USD=0.6 npx tsx scripts/eval-analysis.ts --company all --out ./eval-out
 *   PAID_EVAL_APPROVED=1 npx tsx scripts/eval-analysis.ts --gateway --out ./eval-out   # through the Vercel AI Gateway
 *
 * --gateway: the same requests in the same Anthropic Messages format, sent to the Vercel AI Gateway instead of
 * api.anthropic.com (billed there; AI_GATEWAY_API_KEY, or a proxy that signs the request). Two differences from the
 * product's own calls: model ids are written as the gateway names them, and the server-side refusal fallback is off.
 *
 * What it does, per fixture company (tests/fixtures/analysis/company-a, company-b): an in-memory database (PGlite, the
 * committed migrations; never DATABASE_URL), the company's sources through the real intake, the REAL analysis
 * (lib/pipeline/service.ts analyzeSources, both stages, on the "pipeline" model), then the stored output scored
 * against the company's answer key (tests/helpers/analysis-eval.ts) twice: with the free token matcher and with a
 * matcher that asks the light model ("pipeline_light", lib/ai/models.ts) whether two texts say the same thing. The
 * estimate counts the analysis (planAnalysis) and the most questions the scoring can ask.
 *
 * Written to --out (default: a new folder in the OS temp dir), per company: report.json (light-model matcher),
 * report-token.json (token matcher), recording.json (every model tool output with the fixture key of each source id:
 * replayable for free through ScriptedPipelineLlm, scripts/eval-analysis/estimate.ts replayInputs), and summary.json
 * (estimate, cap and spend).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { users } from "@/db/schema";
import { estimateCostMicros, modelFor, priceTable, type ModelPrice } from "@/lib/ai/models";
import { AnthropicPipelineLlm, type PipelineLlm, type PipelineRequest, type PipelineResponse } from "@/lib/pipeline/llm";
import { SYSTEM_PROMPT } from "@/lib/pipeline/prompts/system";
import { tokensOf } from "@/lib/pipeline/corpus";
import { analyzeSources, planAnalysis } from "@/lib/pipeline/service";
import { createTestDb } from "../tests/helpers/db";
import { matcherCallBound, scoreAnalysis, tokenMatcher, type Matcher } from "../tests/helpers/analysis-eval";
import { loadEvalInput } from "../tests/helpers/analysis-load";
import { createFixtureAccount, seedFixtureSources, type FixtureCompany } from "../tests/fixtures/analysis/seed";
import type { AnswerKey } from "../tests/fixtures/analysis/key-types";
import { COMPANY_A } from "../tests/fixtures/analysis/company-a/sources";
import { KEY_A } from "../tests/fixtures/analysis/company-a/key";
import { COMPANY_B } from "../tests/fixtures/analysis/company-b/sources";
import { KEY_B } from "../tests/fixtures/analysis/company-b/key";
import {
  directModel, estimateEval, JUDGE_QUESTION, JUDGE_VOTES, GATEWAY_BASE_URL, gatewayModel, maxTokensWithinCap, OUTPUT_ITEMS_ASSUMED, parseEvalArgs, spendCap, type RecordedCall, type Recording,
} from "./eval-analysis/estimate";

const COMPANIES: Record<"a" | "b", { company: FixtureCompany; key: AnswerKey }> = { a: { company: COMPANY_A, key: KEY_A }, b: { company: COMPANY_B, key: KEY_B } };

const priceOf = (model: string): ModelPrice => priceTable()[model] ?? { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4 };
/** The worst-case price of an input token (a cache write costs more than plain input). */
const worstInput = (p: ModelPrice) => Math.max(p.input, p.cacheWrite5m);

/** What was spent, shared by the analysis and the judge; nothing passes the cap. */
class SpendMeter {
  spentUsd = 0;
  calls = 0;
  constructor(readonly capUsd: number) {}
  add(model: string, usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }) {
    const micros = estimateCostMicros(model, usage) ?? Math.round(usage.inputTokens * worstInput(priceOf(model)) + usage.outputTokens * priceOf(model).output);
    this.spentUsd += micros / 1_000_000;
    this.calls++;
  }
  /** The max_tokens a call may use, or an error when even a small answer would not fit. */
  allow(model: string, inputTokens: number, askedMaxTokens: number, minimum: number): number {
    const p = priceOf(model);
    const max = maxTokensWithinCap({ capUsd: this.capUsd, spentUsd: this.spentUsd, inputTokens, askedMaxTokens, price: { input: worstInput(p), output: p.output } });
    if (max < minimum) throw new Error(`[eval] spend cap reached ($${this.capUsd.toFixed(2)}; spent about $${this.spentUsd.toFixed(3)})`);
    return max;
  }
}

/** The pipeline's model behind the cap; records every tool output for a replay. */
class CappedPipelineLlm implements PipelineLlm {
  recorded: RecordedCall[] = [];
  constructor(private inner: PipelineLlm, private meter: SpendMeter) {}
  async create(req: PipelineRequest): Promise<PipelineResponse> {
    const input = tokensOf(SYSTEM_PROMPT) + tokensOf(req.corpus) + tokensOf(req.instruction) + 3_000;
    const maxTokens = this.meter.allow(req.model, input, req.maxTokens, 4_000);
    const res = await this.inner.create({ ...req, maxTokens });
    this.meter.add(res.model, res.usage);
    if (res.tool) this.recorded.push({ tool: res.tool.name, input: res.tool.input, model: res.model, usage: res.usage });
    return res;
  }
}

/** The same calls through the Vercel AI Gateway: its model ids on the way out, the price table's ids on the way back; no fallback beta. */
class GatewayPipelineLlm implements PipelineLlm {
  constructor(private inner: PipelineLlm) {}
  async create(req: PipelineRequest): Promise<PipelineResponse> {
    const res = await this.inner.create({ ...req, model: gatewayModel(req.model), fallbacks: false });
    return { ...res, model: directModel(res.model) };
  }
}

/**
 * The judge: "does B state the main point of A?" asked of the light model, JUDGE_VOTES times per pair, the majority
 * wins; a pair whose votes split is listed as unsure. Thinking is off: with a short max_tokens a thinking model's
 * answer is cut before it starts and reads as "no" (the defect of the 13 Dec baseline's report.json). Chosen on 207
 * hand-labelled pairs (tests/fixtures/analysis/baseline-2026-12-13/README.md): 96.6% to 97.6% agreement per run.
 */
class LightModelMatcher implements Matcher {
  private seen = new Map<string, boolean>();
  unsure: { a: string; b: string; yes: number }[] = [];
  constructor(private client: Anthropic, private model: string, private meter: SpendMeter, private viaGateway = false) {}
  private async vote(prompt: string): Promise<boolean> {
    const maxTokens = this.meter.allow(this.model, tokensOf(prompt) + 50, 5, 1);
    const msg = await this.client.messages.create({
      model: this.viaGateway ? gatewayModel(this.model) : this.model, max_tokens: maxTokens, thinking: { type: "disabled" },
      messages: [{ role: "user", content: prompt }],
    });
    this.meter.add(directModel(msg.model), { inputTokens: msg.usage.input_tokens, outputTokens: msg.usage.output_tokens, cacheReadTokens: 0, cacheWriteTokens: 0 });
    return msg.content.map((c) => (c.type === "text" ? c.text : "")).join("").trim().toLowerCase().startsWith("yes");
  }
  async same(a: string, b: string): Promise<boolean> {
    const k = `${a}\u0000${b}`;
    const hit = this.seen.get(k);
    if (hit !== undefined) return hit;
    const prompt = `${JUDGE_QUESTION}\nA: ${a}\nB: ${b}\nAnswer yes or no.`;
    let yes = 0;
    for (let i = 0; i < JUDGE_VOTES; i++) if (await this.vote(prompt)) yes++;
    if (yes !== 0 && yes !== JUDGE_VOTES) this.unsure.push({ a, b, yes });
    const verdict = yes * 2 > JUDGE_VOTES;
    this.seen.set(k, verdict);
    return verdict;
  }
}

async function main() {
  const args = parseEvalArgs(process.argv.slice(2));
  if ("error" in args) {
    console.error(`[eval] ${args.error}`);
    process.exitCode = 2;
    return;
  }
  const t = await createTestDb();
  const db = t.db;
  try {
    const [admin] = await db.insert(users).values({ clerkId: "eval-analysis", email: "eval-analysis@x.test", firstName: "Eval", role: "super_admin" }).returning();
    const actor = { userId: admin.id, actingAs: false };
    // Seed every chosen company (free: no model) and take the analysis estimate from the real plan.
    const seeded = [];
    for (const id of args.companies) {
      const { company, key } = COMPANIES[id];
      const acc = await createFixtureAccount(db, actor, company);
      const s = await seedFixtureSources(db, actor, acc.id, company);
      const plan = (await planAnalysis(db, acc.id, process.env, { store: null }))!;
      seeded.push({ id, company, key, seeded: s, plan });
    }
    const judgeModel = modelFor("pipeline_light");
    const est = estimateEval(
      seeded.map((x) => ({ company: x.id, analysisMicros: x.plan.estimate.costMicros, judgeCalls: matcherCallBound(x.key, OUTPUT_ITEMS_ASSUMED) })),
      { model: judgeModel, price: priceOf(judgeModel) },
    );
    for (const c of est.companies) {
      const p = seeded.find((x) => x.id === c.company)!.plan;
      console.log(`[eval] company ${c.company}: about $${c.totalUsd.toFixed(2)} (analysis $${c.analysisUsd.toFixed(3)}: ${p.estimate.stages.map((s) => `${s.stage} ${s.calls} call(s) on ${s.model}`).join(", ")}, ${p.corpusTokens} corpus tokens; judge up to ${c.judgeCalls} questions $${c.judgeUsd.toFixed(3)}).`);
    }
    console.log(`[eval] estimated total: about $${est.totalUsd.toFixed(2)} (${est.detail}).`);
    if (args.estimateOnly) return;
    if (process.env.PAID_EVAL_APPROVED !== "1") {
      console.error("[eval] refused: this run calls the paid model. Set PAID_EVAL_APPROVED=1 only after the owner approved this run and its estimate.");
      process.exitCode = 2;
      return;
    }
    if (!args.gateway && !process.env.ANTHROPIC_API_KEY) {
      console.error("[eval] refused: ANTHROPIC_API_KEY is not set.");
      process.exitCode = 2;
      return;
    }
    const cap = spendCap(est.totalUsd, process.env);
    console.log(`[eval] spend cap: $${cap.toFixed(2)} (EVAL_MAX_USD). Every call's max_tokens is lowered to fit what is left.`);
    const out = args.out ?? mkdtempSync(join(tmpdir(), "eval-analysis-"));
    const meter = new SpendMeter(cap);
    // --gateway: a placeholder key when none is set (a proxy in front of the gateway signs the request).
    const client = args.gateway ? new Anthropic({ baseURL: GATEWAY_BASE_URL, apiKey: process.env.AI_GATEWAY_API_KEY?.trim() || "gateway" }) : new Anthropic();
    if (args.gateway) console.log(`[eval] through the Vercel AI Gateway (${GATEWAY_BASE_URL}); refusal fallback off.`);
    const matcher = new LightModelMatcher(client, judgeModel, meter, args.gateway);
    const summary: Record<string, unknown> = { estimate: est, capUsd: cap, companies: {} };
    try {
      for (const x of seeded) {
        const dir = join(out, `company-${x.id}`);
        mkdirSync(dir, { recursive: true });
        const direct = new AnthropicPipelineLlm(client);
        const llm = new CappedPipelineLlm(args.gateway ? new GatewayPipelineLlm(direct) : direct, meter);
        const r = await analyzeSources(db, llm, x.seeded.accountId, { store: null });
        const recording: Recording = { company: x.id, sourceIds: x.seeded.ids, calls: llm.recorded };
        writeFileSync(join(dir, "recording.json"), JSON.stringify(recording, null, 2));
        if (r.failed) {
          console.error(`[eval] company ${x.id}: the analysis failed: ${r.failed}`);
          (summary.companies as Record<string, unknown>)[x.id] = { failed: r.failed };
          continue;
        }
        const input = await loadEvalInput(db, x.seeded, x.id);
        const byToken = await scoreAnalysis(input, x.key, tokenMatcher());
        writeFileSync(join(dir, "report-token.json"), JSON.stringify(byToken, null, 2));
        const byModel = await scoreAnalysis(input, x.key, matcher);
        writeFileSync(join(dir, "report.json"), JSON.stringify(byModel, null, 2));
        writeFileSync(join(dir, "judge-unsure.json"), JSON.stringify(matcher.unsure, null, 2));
        (summary.companies as Record<string, unknown>)[x.id] = { analysis: r, leaks: byModel.traps.leaks.length, factsFound: byModel.kinds.facts.found, factsExpected: byModel.kinds.facts.expected };
        console.log(`[eval] company ${x.id}: ${byModel.traps.leaks.length} trap leak(s); facts ${byModel.kinds.facts.found}/${byModel.kinds.facts.expected}; objections ${byModel.kinds.objections.found}/${byModel.kinds.objections.expected}; evidence valid ${byModel.evidence.rate}.`);
      }
    } finally {
      summary.spentUsd = meter.spentUsd;
      summary.calls = meter.calls;
      writeFileSync(join(out, "summary.json"), JSON.stringify(summary, null, 2));
      console.log(`[eval] spent: about $${meter.spentUsd.toFixed(3)} in ${meter.calls} model calls. Written to ${out}.`);
    }
  } finally {
    await t.close();
  }
}

// Runs only as a script (npx tsx scripts/eval-analysis.ts), never on import.
if (process.argv[1]?.endsWith("eval-analysis.ts")) void main();
