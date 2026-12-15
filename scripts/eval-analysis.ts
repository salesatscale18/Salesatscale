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
 *   npx tsx scripts/eval-analysis.ts --estimate --scenario update                # the update scenario's estimate (free)
 *   EVAL_PLAYBOOK_PROMPT=v7 npx tsx scripts/eval-analysis.ts --estimate --scenario update   # the same with the v7 prompt
 *
 * --scenario update (default first): what an analysis does after the owner reviewed the first one and the sources
 * changed. Per company: run 1 is REPLAYED for free from the recorded baseline (UPDATE_BASELINE_DIR, through
 * ScriptedPipelineLlm); the owner's decisions of the company's update key (tests/fixtures/analysis/company-x/update/
 * update-key.ts) are applied through the real service functions (remove, rewrite, accept, "Save as agent draft"); a
 * source changes and a call is added through the real intake; all of that before any spend, and it stops when a
 * decision's suggestion is not in the replayed run. Then run 2 runs for real (stage 1 on the changed sources, stage 2)
 * under the same cap, gating and --gateway path, and is scored (tests/helpers/analysis-update-eval.ts): removed and
 * waiting items returned again, expected updates found with a valid `updates`, expected additions, evidence and traps.
 * Written per company: update-report.json (light-model matcher), update-report-token.json, recording-run2.json.
 *
 * --replay-run2 <dir> (implies --scenario update; FREE, no model is called, no API key read): the same free setup, then
 * run 2 replayed from <dir>/company-x/recording-run2.json (a paid run 2's recorded outputs, e.g.
 * tests/fixtures/analysis/update-2026-12-14/v8) through ScriptedPipelineLlm, with the prompt path of EVAL_PLAYBOOK_PROMPT
 * (refused when <dir>/meta.json names another prompt). Scored with the token matcher, plus the seller view: what the
 * review page holds after run 2 (scoreSellerView). Written per company: update-report-token.json. Not with --gateway
 * or --estimate.
 *
 *   EVAL_PLAYBOOK_PROMPT=v7 npx tsx scripts/eval-analysis.ts --replay-run2 tests/fixtures/analysis/update-2026-12-14/v7
 *   npx tsx scripts/eval-analysis.ts --replay-run2 tests/fixtures/analysis/update-2026-12-14/v8 --out ./replay-out
 *
 * EVAL_PLAYBOOK_PROMPT=v7|v8 (default v8; read only here): v7 sends the requests as playbook-v7 did (its instruction,
 * no earlier_suggestions or new_or_changed_sources, no `updates` in the tool), for an A/B from one branch
 * (scripts/eval-analysis/prompt-ab.ts). Either scenario.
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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { users } from "@/db/schema";
import { estimateCostMicros, modelFor, priceTable, type ModelPrice } from "@/lib/ai/models";
import { AnthropicPipelineLlm, type PipelineLlm, type PipelineRequest, type PipelineResponse } from "@/lib/pipeline/llm";
import { SYSTEM_PROMPT } from "@/lib/pipeline/prompts/system";
import { tokensOf } from "@/lib/pipeline/corpus";
import { analyzeSources, planAnalysis, playbookStageData } from "@/lib/pipeline/service";
import { playbookInstruction } from "@/lib/pipeline/prompts/playbook";
import { createTestDb, type TestDb } from "../tests/helpers/db";
import { matcherCallBound, scoreAnalysis, tokenMatcher, type Matcher } from "../tests/helpers/analysis-eval";
import { loadEvalInput } from "../tests/helpers/analysis-load";
import { createFixtureAccount, seedFixtureSources, type FixtureCompany } from "../tests/fixtures/analysis/seed";
import type { AnswerKey } from "../tests/fixtures/analysis/key-types";
import { COMPANY_A } from "../tests/fixtures/analysis/company-a/sources";
import { KEY_A } from "../tests/fixtures/analysis/company-a/key";
import { COMPANY_B } from "../tests/fixtures/analysis/company-b/sources";
import { KEY_B } from "../tests/fixtures/analysis/company-b/key";
import type { UpdateKey } from "../tests/fixtures/analysis/key-types";
import { UPDATE_KEY_A } from "../tests/fixtures/analysis/company-a/update/update-key";
import { UPDATE_KEY_B } from "../tests/fixtures/analysis/company-b/update/update-key";
import { scoreSellerView, scoreUpdate, updateMatcherCallBound, type UpdateReport } from "../tests/helpers/analysis-update-eval";
import { applyDecisions, changeSources, prepareUpdate, replayFirstRun, replaySecondRun, resolveDecisions, reviewItems, updateInput } from "../tests/helpers/analysis-update";
import {
  directModel, estimateEval, estimateUpdateEval, JUDGE_QUESTION, JUDGE_VOTES, GATEWAY_BASE_URL, gatewayModel, maxTokensWithinCap, OUTPUT_ITEMS_ASSUMED, parseEvalArgs, spendCap,
  recordedPrompt, UPDATE_BASELINE_DIR, type EvalArgs, type RecordedCall, type Recording,
} from "./eval-analysis/estimate";
import { asV7Instruction, evalPrompt, v7Params, WithV7Instruction, type EvalPrompt } from "./eval-analysis/prompt-ab";

const COMPANIES: Record<"a" | "b", { company: FixtureCompany; key: AnswerKey; update: UpdateKey }> = {
  a: { company: COMPANY_A, key: KEY_A, update: UPDATE_KEY_A }, b: { company: COMPANY_B, key: KEY_B, update: UPDATE_KEY_B },
};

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
    // A plain request (the same-meaning check's vote) is its instruction only, and a few output tokens.
    const input = req.plain ? tokensOf(req.instruction) + 50 : tokensOf(SYSTEM_PROMPT) + tokensOf(req.corpus) + tokensOf(req.instruction) + 3_000;
    const maxTokens = this.meter.allow(req.model, input, req.maxTokens, req.plain ? 1 : 4_000);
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

/** The pipeline's model client for a paid run: direct or through the gateway; with v7's tools and instruction when asked. */
function pipelineLlm(client: Anthropic, args: EvalArgs, prompt: EvalPrompt, meter: SpendMeter): CappedPipelineLlm {
  const direct = new AnthropicPipelineLlm(client, prompt === "v7" ? v7Params : undefined);
  const routed: PipelineLlm = args.gateway ? new GatewayPipelineLlm(direct) : direct;
  return new CappedPipelineLlm(prompt === "v7" ? new WithV7Instruction(routed) : routed, meter);
}

/** Refuses a paid run unless approved and a key (or the gateway) is there; true when it may go on. */
function paidRunAllowed(args: EvalArgs): boolean {
  if (process.env.PAID_EVAL_APPROVED !== "1") {
    console.error("[eval] refused: this run calls the paid model. Set PAID_EVAL_APPROVED=1 only after the owner approved this run and its estimate.");
    process.exitCode = 2;
    return false;
  }
  if (!args.gateway && !process.env.ANTHROPIC_API_KEY) {
    console.error("[eval] refused: ANTHROPIC_API_KEY is not set.");
    process.exitCode = 2;
    return false;
  }
  return true;
}

/** The no_longer_true score in one line: found of expected and falsely named, or not measured. */
const noLongerTrueLine = (r: UpdateReport) => (r.noLongerTrue.measured
  ? `found ${r.noLongerTrue.found}/${r.noLongerTrue.expected}, falsely named ${r.noLongerTrue.falselyNamed.length}`
  : `not measured (the output has no no_longer_true list; ${r.noLongerTrue.expected} expected)`);

async function main() {
  const args = parseEvalArgs(process.argv.slice(2));
  if ("error" in args) {
    console.error(`[eval] ${args.error}`);
    process.exitCode = 2;
    return;
  }
  const prompt = evalPrompt(process.env);
  if (typeof prompt !== "string") {
    console.error(`[eval] ${prompt.error}`);
    process.exitCode = 2;
    return;
  }
  console.log(`[eval] scenario ${args.scenario}, playbook prompt ${prompt}.`);
  // Free: returns before anything that could reach a paid path.
  if (args.replayRun2 !== null) return replayUpdateScenario(args.replayRun2, args, prompt);
  if (args.scenario === "update") return updateScenario(args, prompt);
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
    if (!paidRunAllowed(args)) return;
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
        const llm = pipelineLlm(client, args, prompt, meter);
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

/**
 * --scenario update. Everything before run 2 is free (replay, decisions, source changes) and done for every company
 * first, so a decision whose suggestion is missing stops the run before any spend.
 */
async function updateScenario(args: EvalArgs, prompt: EvalPrompt) {
  const t = await createTestDb();
  const db: TestDb = t.db;
  try {
    const [admin] = await db.insert(users).values({ clerkId: "eval-analysis-update", email: "eval-analysis-update@x.test", firstName: "Eval", role: "super_admin" }).returning();
    const actor = { userId: admin.id, actingAs: false };
    const ready = [];
    for (const id of args.companies) {
      const { company, key, update } = COMPANIES[id];
      const recording = JSON.parse(readFileSync(join(UPDATE_BASELINE_DIR, `company-${id}`, "recording.json"), "utf8")) as Recording;
      const seeded = await replayFirstRun(db, actor, company, recording);
      const decisions = await resolveDecisions(db, seeded.accountId, update);
      if (decisions.missing.length) {
        console.error(`[eval] company ${id}: the update key names suggestions the replayed run 1 does not have (nothing was spent):`);
        for (const m of decisions.missing) console.error(`  ${m.list}: ${m.kind}${m.play ? ` (${m.play})` : ""} "${m.gist}"`);
        process.exitCode = 2;
        return;
      }
      await applyDecisions(db, actor, seeded.accountId, decisions);
      await changeSources(db, actor, seeded, company, update);
      const plan = (await planAnalysis(db, seeded.accountId, process.env, { store: null }))!;
      // What v7 would send fewer: its shorter instruction and no v8 data (stage 2's instruction as it stands before run 2).
      const data = await playbookStageData(db, seeded.accountId, plan.sources.filter((s) => s.kind === "call").length, { sources: plan.sources, firstRun: plan.firstRun === true });
      const v8Instruction = playbookInstruction(data);
      ready.push({ id, company, key, update, seeded, decisions, plan, v7Fewer: tokensOf(v8Instruction) - tokensOf(asV7Instruction(v8Instruction)) });
    }
    const judgeModel = modelFor("pipeline_light");
    const est = estimateUpdateEval(
      ready.map((x) => ({ company: x.id, run2Micros: x.plan.estimate.costMicros, judgeCalls: updateMatcherCallBound(x.update), v7FewerInputTokens: x.v7Fewer })),
      { model: judgeModel, price: priceOf(judgeModel) }, priceOf(modelFor("pipeline")),
    );
    for (const x of ready) {
      const [v8, v7] = [est.v8, est.v7].map((e) => e.companies.find((c) => c.company === x.id)!);
      console.log(`[eval] company ${x.id}, update: run 1 replayed (free); run 2 ${x.plan.estimate.stages.map((s) => `${s.stage} ${s.calls} call(s) on ${s.model}`).join(", ")}, facts read ${x.plan.factsSources.length} changed source(s), stage 2 ${x.plan.corpusTokens} corpus tokens; judge up to ${v8.judgeCalls} questions $${v8.judgeUsd.toFixed(3)}.`);
      console.log(`[eval]   v8 (current): about $${v8.totalUsd.toFixed(3)} (run 2 $${v8.analysisUsd.toFixed(3)}); v7: about $${v7.totalUsd.toFixed(3)} (run 2 $${v7.analysisUsd.toFixed(3)}, ${x.v7Fewer} fewer input tokens).`);
    }
    const chosen = prompt === "v7" ? est.v7 : est.v8;
    console.log(`[eval] estimated total, update scenario: v8 about $${est.v8.totalUsd.toFixed(2)}, v7 about $${est.v7.totalUsd.toFixed(2)}; this run (${prompt}): about $${chosen.totalUsd.toFixed(2)} (${chosen.detail}).`);
    if (args.estimateOnly) return;
    if (!paidRunAllowed(args)) return;
    const cap = spendCap(chosen.totalUsd, process.env);
    console.log(`[eval] spend cap: $${cap.toFixed(2)} (EVAL_MAX_USD). Every call's max_tokens is lowered to fit what is left.`);
    const out = args.out ?? mkdtempSync(join(tmpdir(), "eval-analysis-update-"));
    const meter = new SpendMeter(cap);
    const client = args.gateway ? new Anthropic({ baseURL: GATEWAY_BASE_URL, apiKey: process.env.AI_GATEWAY_API_KEY?.trim() || "gateway" }) : new Anthropic();
    if (args.gateway) console.log(`[eval] through the Vercel AI Gateway (${GATEWAY_BASE_URL}); refusal fallback off.`);
    const matcher = new LightModelMatcher(client, judgeModel, meter, args.gateway);
    const summary: Record<string, unknown> = { scenario: "update", prompt, estimate: est, capUsd: cap, companies: {} };
    try {
      for (const x of ready) {
        const dir = join(out, `company-${x.id}`);
        mkdirSync(dir, { recursive: true });
        const llm = pipelineLlm(client, args, prompt, meter);
        const r = await analyzeSources(db, llm, x.seeded.accountId, { store: null });
        writeFileSync(join(dir, "recording-run2.json"), JSON.stringify({ company: x.id, sourceIds: x.seeded.ids, calls: llm.recorded } satisfies Recording, null, 2));
        if (r.failed) {
          console.error(`[eval] company ${x.id}: run 2 failed: ${r.failed}`);
          (summary.companies as Record<string, unknown>)[x.id] = { failed: r.failed };
          continue;
        }
        const input = await updateInput(db, x.id, x.seeded, x.decisions);
        // The seller view with the free token matcher in both reports (no judge question beyond the estimate's bound).
        const sellerView = await scoreSellerView(await reviewItems(db, x.seeded.accountId), input.earlier, tokenMatcher());
        const byToken = { ...(await scoreUpdate(input, x.update, x.key.mustNotAppear, tokenMatcher())), sellerView };
        writeFileSync(join(dir, "update-report-token.json"), JSON.stringify(byToken, null, 2));
        const byModel = { ...(await scoreUpdate(input, x.update, x.key.mustNotAppear, matcher)), sellerView };
        writeFileSync(join(dir, "update-report.json"), JSON.stringify(byModel, null, 2));
        writeFileSync(join(dir, "judge-unsure.json"), JSON.stringify(matcher.unsure, null, 2));
        (summary.companies as Record<string, unknown>)[x.id] = { analysis: r, report: byModel };
        console.log(`[eval] company ${x.id}: removed returned ${byModel.removedReturned.returned.length}/${byModel.removedReturned.checked}; waiting returned ${byModel.waitingReturned.returned.length}/${byModel.waitingReturned.checked}; updates found ${byModel.updates.found}/${byModel.updates.expected} (with updates ${byModel.updates.withUpdates}); additions ${byModel.additions.found}/${byModel.additions.expected}; no longer true ${noLongerTrueLine(byModel)}; evidence valid ${byModel.evidence.rate}; trap leaks ${byModel.traps.leaks.length}.`);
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

/** One line of a seller view for the console. */
function sellerViewLine(r: UpdateReport): string {
  const v = r.sellerView!;
  const own = v.duplicatesOnReview.pairs.filter((p) => p.origin === "own+own").length;
  return `review ${v.reviewItems.live} live (${v.reviewItems.liveOwn} own, ${v.reviewItems.liveCarried} carried; ${v.reviewItems.ownRemoved} under removed); `
    + `duplicates ${v.duplicatesOnReview.count} (own+carried ${v.duplicatesOnReview.count - own}, own+own ${own}); removed visible again ${v.removedOnReview.visible.length}/${v.removedOnReview.checked} (caught by code ${v.removedOnReview.caughtByCode}); `
    + `waiting returned ${v.waitingReplaced.returned}/${v.waitingReplaced.checked}: replaced ${v.waitingReplaced.replaced}, beside ${v.waitingReplaced.beside}`;
}

/**
 * --replay-run2 <dir>: the update scenario with run 2 replayed from recorded outputs. FREE: the setup is the update
 * scenario's (run 1 replayed, decisions, source changes), run 2 is ScriptedPipelineLlm; no client, no key, no gateway.
 */
async function replayUpdateScenario(dir: string, args: EvalArgs, prompt: EvalPrompt) {
  const metaPath = join(dir, "meta.json");
  const recorded = existsSync(metaPath) ? recordedPrompt(JSON.parse(readFileSync(metaPath, "utf8"))) : null;
  if (recorded && recorded !== prompt) {
    console.error(`[eval] refused: ${dir} was recorded with the ${recorded} prompt; replay it with EVAL_PLAYBOOK_PROMPT=${recorded}.`);
    process.exitCode = 2;
    return;
  }
  const t = await createTestDb();
  const db: TestDb = t.db;
  try {
    const [admin] = await db.insert(users).values({ clerkId: "eval-analysis-replay", email: "eval-analysis-replay@x.test", firstName: "Eval", role: "super_admin" }).returning();
    const actor = { userId: admin.id, actingAs: false };
    const out = args.out ?? mkdtempSync(join(tmpdir(), "eval-analysis-replay-"));
    for (const id of args.companies) {
      const { company, key, update } = COMPANIES[id];
      const run1 = JSON.parse(readFileSync(join(UPDATE_BASELINE_DIR, `company-${id}`, "recording.json"), "utf8")) as Recording;
      const run2 = JSON.parse(readFileSync(join(dir, `company-${id}`, "recording-run2.json"), "utf8")) as Recording;
      const { seeded, decisions } = await prepareUpdate(db, actor, company, update, run1);
      await replaySecondRun(db, seeded, run2, prompt);
      const input = await updateInput(db, id, seeded, decisions);
      const report: UpdateReport = {
        ...(await scoreUpdate(input, update, key.mustNotAppear, tokenMatcher())),
        sellerView: await scoreSellerView(await reviewItems(db, seeded.accountId), input.earlier, tokenMatcher()),
      };
      mkdirSync(join(out, `company-${id}`), { recursive: true });
      writeFileSync(join(out, `company-${id}`, "update-report-token.json"), JSON.stringify(report, null, 2));
      console.log(`[eval] company ${id} (${prompt}, replayed, token matcher): model returned removed ${report.removedReturned.returned.length}/${report.removedReturned.checked}, waiting ${report.waitingReturned.returned.length}/${report.waitingReturned.checked}.`);
      console.log(`[eval]   seller view: ${sellerViewLine(report)}.`);
      console.log(`[eval]   no longer true: ${noLongerTrueLine(report)}.`);
    }
    console.log(`[eval] replayed for free (no model call). Written to ${out}.`);
  } finally {
    await t.close();
  }
}

// Runs only as a script (npx tsx scripts/eval-analysis.ts), never on import.
if (process.argv[1]?.endsWith("eval-analysis.ts")) void main();
