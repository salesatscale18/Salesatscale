/**
 * The practice buyers eval's parts (scripts/eval-practice-buyers.ts): seed a company with sources on an in-memory
 * database, build the stage's one request exactly as the pipeline builds stage 2 (stage 0's corpus, the pipeline's
 * system prompt and corpus block, then the buyers instruction and data; lib/pipeline/llm.ts), estimate it, run it
 * through a PipelineLlm (the real one only from the script, after the owner's approval; tests pass
 * ScriptedPipelineLlm), check the output (lib/practice/buyers-stage.ts parseProposedBuyers) and write the report.
 * Nothing here calls a model by itself.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { and, asc, eq, inArray } from "drizzle-orm";
import { knowledgeFacts, sources, type User } from "@/db/schema";
import type { TestDb } from "../../tests/helpers/db";
import type { Actor } from "@/lib/accounts/audit";
import { parseCreateAccount } from "@/lib/accounts/rules";
import { createAccount, getAccountById } from "@/lib/accounts/service";
import { addFact, ensureDraftVersion, saveDraftPlaybook } from "@/lib/agent/service";
import { estimateCostMicros, modelFor, priceTable, type ModelPrice, type TokenUsage } from "@/lib/ai/models";
import { parseItemEdit } from "@/lib/catalog/rules";
import { publishDraft, publishedCatalog, saveDraftItem } from "@/lib/catalog/service";
import { createDemoAccount } from "@/lib/demo/seed";
import { assembleCorpus, THINKING_TOKENS, tokensOf } from "@/lib/pipeline/corpus";
import type { PipelineLlm, PipelineRequest, PipelineUsage } from "@/lib/pipeline/llm";
import { PIPELINE_TOOLS, SYSTEM_PROMPT } from "@/lib/pipeline/prompts/system";
import { corpusIndex, loadCorpusSources } from "@/lib/pipeline/service";
import { addCall, addFile, addWebsite, saveParse } from "@/lib/sources/service";
import { sha256 } from "@/lib/sources/text";
import { buildCompanyPersona } from "@/lib/practice/personas";
import { buyerSystemPrompt } from "@/lib/practice/prompts";
import { listCompanyBuyers } from "@/lib/practice/company-buyers";
import {
  BUYERS_PROMPT_VERSION, BUYERS_TOOL, BUYERS_TOOL_DEF, buyersInstruction, buyersStageData, parseProposedBuyers, speakerNames, toPracticeBuyers,
  type PracticeBuyerDraft, type ProposedBuyersResult,
} from "@/lib/practice/buyers-stage";
import { CATALOG, FACTS, FIXTURE_TRADE_NAME, FIXTURE_WEBSITE, PRIVACY_NAMES, calls, documents, fixturePlaybook, websitePages } from "./fixture";

export type EvalCorpus = "fixture" | "demo";

/** Max output tokens of the stage's call (the cap can lower it: maxTokensWithin). */
export const BUYERS_MAX_TOKENS = 16_000;
/** Output estimate: thinking at medium effort plus about 900 tokens per buyer (6 buyers). */
export const BUYERS_OUTPUT_TOKENS = THINKING_TOKENS + 6 * 900;
const EFFORT = "medium" as const;

// ---------------------------------------------------------------------------
// Seeding
// ---------------------------------------------------------------------------

/** Seeds the fixture company (./fixture.ts): account, playbook, published catalog, sources with sections, facts. */
export async function seedFixtureAccount(db: TestDb, admin: Pick<User, "id">): Promise<{ accountId: string; names: string[] }> {
  const actor: Actor = { userId: admin.id, actingAs: true };
  const input = parseCreateAccount({
    tradeName: FIXTURE_TRADE_NAME, market: "US", languages: ["en"], timezone: "America/New_York", currency: "USD", plan: "pilot",
    monthlySpendCap: "500", ownerName: "Eval Owner", ownerEmail: "owner@clearline.example",
  });
  if (!input.ok) throw new Error(`eval seed: account input is invalid: ${JSON.stringify(input.errors)}`);
  const accountId = (await createAccount(db, { userId: admin.id, actingAs: false }, input.value)).account.id;
  await ensureDraftVersion(db, accountId);
  await saveDraftPlaybook(db, accountId, fixturePlaybook(), "Eval fixture");
  for (const it of CATALOG) {
    const parsed = parseItemEdit({ ...it }, ["en"]);
    if (!parsed.ok) throw new Error(`eval seed: item ${it.sku} is invalid: ${JSON.stringify(parsed.errors)}`);
    const r = await saveDraftItem(db, accountId, parsed.value);
    if (!r.ok) throw new Error(`eval seed: item ${it.sku}: ${r.reason}`);
  }
  const published = await publishDraft(db, actor, accountId);
  if (!published.ok) throw new Error(`eval seed: catalog publish: ${JSON.stringify(published)}`);

  // Sources as the app stores them: the website as the reader stores pages, documents through the file reader, calls
  // through the transcript reader. Marked analysed (text_hash), as a finished analysis leaves them.
  const site = await addWebsite(db, actor, accountId, { url: FIXTURE_WEBSITE, paths: [] });
  await saveParse(db, accountId, site.id, { sections: websitePages().map((p) => ({ locator: p.path, heading: p.heading, text: p.text })), problems: [] }, { language: "en" });
  for (const d of documents()) await addFile(db, actor, accountId, { name: d.name, type: "text/markdown", bytes: new TextEncoder().encode(d.text) }, { store: null });
  for (const c of calls()) await addCall(db, actor, accountId, { ...c, consent: true });
  const rows = await db.select({ id: sources.id, status: sources.status, text: sources.extractedText, title: sources.title }).from(sources).where(eq(sources.accountId, accountId));
  for (const s of rows) {
    if (s.status !== "ready") throw new Error(`eval seed: source "${s.title}" is ${s.status}`);
    await db.update(sources).set({ textHash: sha256(s.text) }).where(and(eq(sources.accountId, accountId), eq(sources.id, s.id)));
  }
  for (const f of FACTS) await addFact(db, actor, accountId, { ...f, status: "approved", language: "en" });
  return { accountId, names: PRIVACY_NAMES };
}

/** Seeds the repo's demo company instead (lib/demo/seed.ts: two notes and one call; a much thinner corpus). */
export async function seedDemoAccount(db: TestDb, admin: Pick<User, "id" | "role">): Promise<{ accountId: string; names: string[] }> {
  const r = await createDemoAccount(db, admin, { ownerEmail: "owner@demo.example" });
  if (!r.ok) throw new Error(`eval seed: demo refused: ${r.reason}`);
  return { accountId: r.summary.accountId, names: ["Dana", "Avi", "Noa Demo", "Yossi Demo", "Maya Demo", "Café Demo Florentin", "Bistro Demo Haifa", "Bakery Demo Ramat Gan"] };
}

// ---------------------------------------------------------------------------
// The request
// ---------------------------------------------------------------------------

export type BuyersRun = {
  model: string;
  request: PipelineRequest;
  /** The corpus index the output is checked against, and the context of the checks. */
  index: ReturnType<typeof corpusIndex>;
  fieldKeys: string[];
  playKeys: string[];
  names: string[];
  /** For the buyer prompts: the account and its material. */
  persona: Parameters<typeof buildCompanyPersona>[1];
  takenNames: string[];
  takenLooks: string[];
  sources: number;
  calls: number;
};

/**
 * The stage's request for an account, built as stage 2's: the corpus exactly as stage 0 assembles it (every ready
 * source), cached (breakpoint on the corpus block), the pipeline's tools plus propose_buyers, effort medium, the
 * refusal fallback on. `names`: people and companies the privacy check looks for (plus the calls' speaker names).
 */
export async function buildBuyersRun(
  db: TestDb, accountId: string, o: { names?: readonly string[]; model?: string; maxTokens?: number; fallbacks?: boolean } = {},
): Promise<BuyersRun> {
  const account = await getAccountById(db, accountId);
  if (!account) throw new Error("eval: no account");
  const list = await loadCorpusSources(db, accountId);
  if (!list.length) throw new Error("eval: the account has no ready sources");
  const corpus = assembleCorpus(list);
  const index = corpusIndex(list);
  const version = await ensureDraftVersion(db, accountId);
  const facts = await db.select({ topic: knowledgeFacts.topic, statement: knowledgeFacts.statement, status: knowledgeFacts.status }).from(knowledgeFacts)
    .where(and(eq(knowledgeFacts.accountId, accountId), inArray(knowledgeFacts.status, ["approved", "suggested"])))
    .orderBy(asc(knowledgeFacts.topic), asc(knowledgeFacts.statement));
  const catalog = (await publishedCatalog(db, accountId))?.items ?? [];
  const existing = await listCompanyBuyers(db, accountId, { status: "active" });
  const data = buyersStageData({ facts, playbook: version.playbook, catalog, existingBuyers: existing.map((b) => ({ title: b.title, who: b.sheet.who })) });
  const model = o.model ?? modelFor("pipeline");
  return {
    model,
    request: {
      model, effort: EFFORT, corpus, cacheCorpus: true, instruction: buyersInstruction(data), maxTokens: o.maxTokens ?? BUYERS_MAX_TOKENS,
      fallbacks: o.fallbacks ?? true, tools: [...PIPELINE_TOOLS, BUYERS_TOOL_DEF],
    },
    index,
    fieldKeys: data.questions.map((q) => q.key),
    playKeys: data.plays.map((p) => p.key),
    names: [...new Set([...(o.names ?? []), ...speakerNames(index)])],
    persona: { account, playbook: version.playbook, catalog, language: "en" },
    takenNames: existing.map((b) => b.name),
    takenLooks: existing.map((b) => b.look),
    sources: list.length,
    calls: list.filter((s) => s.kind === "call").length,
  };
}

// ---------------------------------------------------------------------------
// The estimate
// ---------------------------------------------------------------------------

export type BuyersEstimate = {
  model: string;
  tokens: { prefix: number; corpus: number; instruction: number; output: number; maxOutput: number };
  /** This eval: one request that writes the cache (system, tools, corpus) and reads nothing. */
  eval: { usage: Required<Pick<TokenUsage, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">>; usd: number };
  /** The worst case of this eval: the same input and the whole max_tokens as output. */
  worstUsd: number;
  /** For comparison: the stage wired after stage 2, reading the cached system, tools and corpus. */
  wired: { usd: number };
};

const usdOf = (model: string, u: TokenUsage, prices: Record<string, ModelPrice>) => (estimateCostMicros(model, u, prices) ?? 0) / 1_000_000;

/** The estimate of one buyers request, from its bytes (CHARS_PER_TOKEN, as the pipeline's own estimate). */
export function estimateBuyersRun(req: PipelineRequest, prices: Record<string, ModelPrice> = priceTable()): BuyersEstimate {
  const prefix = tokensOf(SYSTEM_PROMPT) + tokensOf(JSON.stringify(req.tools ?? PIPELINE_TOOLS));
  const corpus = tokensOf(req.corpus);
  const instruction = tokensOf(req.instruction);
  const output = Math.min(BUYERS_OUTPUT_TOKENS, req.maxTokens);
  const usage = { inputTokens: instruction, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: prefix + (req.cacheCorpus ? corpus : 0) };
  if (!req.cacheCorpus) usage.inputTokens += corpus;
  return {
    model: req.model,
    tokens: { prefix, corpus, instruction, output, maxOutput: req.maxTokens },
    eval: { usage, usd: usdOf(req.model, usage, prices) },
    worstUsd: usdOf(req.model, { ...usage, outputTokens: req.maxTokens }, prices),
    wired: { usd: usdOf(req.model, { inputTokens: instruction, outputTokens: output, cacheReadTokens: prefix + corpus, cacheWriteTokens: 0 }, prices) },
  };
}

/**
 * The largest max_tokens that keeps the worst case of the request within `capUsd` (no more than BUYERS_MAX_TOKENS),
 * or null when even BUYERS_OUTPUT_TOKENS does not fit: the hard cap of a single call.
 */
export function maxTokensWithin(req: PipelineRequest, capUsd: number, prices: Record<string, ModelPrice> = priceTable()): number | null {
  const e = estimateBuyersRun({ ...req, maxTokens: 0 }, prices);
  const p = prices[req.model];
  if (!p) return null;
  const room = Math.floor(((capUsd - e.eval.usd) * 1_000_000) / p.output);
  const max = Math.min(BUYERS_MAX_TOKENS, room);
  return max >= BUYERS_OUTPUT_TOKENS ? max : null;
}

// ---------------------------------------------------------------------------
// Running it
// ---------------------------------------------------------------------------

export type BuyersEvalResult = {
  model: string;
  promptVersion: string;
  stopReason: string | null;
  usage: PipelineUsage;
  usd: number;
  /** The tool input as the model sent it (null: no tool call). */
  raw: unknown;
  parsed: ProposedBuyersResult | null;
  rows: PracticeBuyerDraft[];
  /** The buyer prompt (chat) each row produces, through the Simulation room's snapshot builder. */
  prompts: string[];
  error: string | null;
  sources: number;
  calls: number;
};

/** Sends the one request, checks the output and builds each buyer's prompt. */
export async function runBuyersEval(llm: PipelineLlm, run: BuyersRun, prices: Record<string, ModelPrice> = priceTable()): Promise<BuyersEvalResult> {
  const res = await llm.create(run.request);
  const usd = usdOf(res.model, { inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens, cacheReadTokens: res.usage.cacheReadTokens, cacheWriteTokens: res.usage.cacheWriteTokens }, prices);
  const base = { model: res.model, promptVersion: BUYERS_PROMPT_VERSION, stopReason: res.stopReason, usage: res.usage, usd, sources: run.sources, calls: run.calls };
  if (!res.tool || res.tool.name !== BUYERS_TOOL) {
    return { ...base, raw: res.tool?.input ?? null, parsed: null, rows: [], prompts: [], error: `The model did not call ${BUYERS_TOOL} (stop reason ${res.stopReason ?? "none"}).` };
  }
  const parsed = parseProposedBuyers(res.tool.input, { fieldKeys: run.fieldKeys, playKeys: run.playKeys, sources: run.index, names: run.names });
  const rows = toPracticeBuyers(parsed.buyers, { seed: `eval:${BUYERS_PROMPT_VERSION}`, taken: { names: run.takenNames, looks: run.takenLooks } });
  const prompts = rows.map((r, i) => buyerSystemPrompt(buildCompanyPersona({
    id: `proposal-${i + 1}`, name: r.name, look: r.look, title: r.title, description: r.description ?? "", difficulty: r.difficulty, sheet: r.sheet,
  }, run.persona)));
  return { ...base, raw: res.tool.input, parsed, rows, prompts, error: parsed.ok ? null : parsed.error ?? "invalid output" };
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();

/** The markdown report: a row per kept buyer, the dropped ones with reasons, the notes, usage and cost. */
export function reportMarkdown(r: BuyersEvalResult, est: BuyersEstimate | null, corpus: EvalCorpus): string {
  const kept = r.parsed?.buyers ?? [];
  const lines = [
    `# Practice buyers eval (${r.promptVersion})`,
    "",
    `Corpus: ${corpus === "fixture" ? "the fixture company Clearline (scripts/eval-practice-buyers/corpus)" : "the seeded demo company (lib/demo/seed.ts)"}, ${r.sources} sources, ${r.calls} call transcripts. Model: ${r.model}. Stop reason: ${r.stopReason ?? "none"}.`,
    "",
    r.error ? `**Failed:** ${r.error}` : `**${kept.length} buyers passed the checks.**`,
    "",
    "| # | Name | Title | Difficulty | Good outcome | Plays | heard_in | Answers filled | Evidence | Notes |",
    "|---|---|---|---|---|---|---|---|---|---|",
    ...kept.map((b, i) => {
      const row = r.rows[i];
      const notes = r.parsed!.notes.filter((n) => n.startsWith(`Buyer `) && n.includes(`"${b.title}"`)).join(" ");
      return `| ${i + 1} | ${cell(row?.name ?? "")} | ${cell(b.title)} | ${b.difficulty} | ${b.goodOutcome} | ${b.plays.join(", ")} | ${b.heardIn} | ${Object.keys(b.answers).length} | ${b.evidence.length} | ${cell(notes) || "-"} |`;
    }),
    "",
    "## Dropped",
    "",
    ...(r.parsed?.dropped.length ? r.parsed.dropped.map((d) => `- #${d.index + 1} "${d.title}": ${d.reason}`) : ["- none"]),
    "",
    "## Validation notes",
    "",
    ...(r.parsed?.notes.length ? r.parsed.notes.map((n) => `- ${n}`) : ["- none"]),
    ...(r.parsed ? [`- Evidence check: ${JSON.stringify(r.parsed.evidenceCheck)}`] : []),
    "",
    "## Usage and cost",
    "",
    `- Input ${r.usage.inputTokens}, output ${r.usage.outputTokens}, cache read ${r.usage.cacheReadTokens}, cache write ${r.usage.cacheWriteTokens} tokens.`,
    `- Cost: about $${r.usd.toFixed(4)} at the table prices (lib/ai/models.ts).`,
    ...(est ? [`- Estimate before the run: about $${est.eval.usd.toFixed(4)} (worst case $${est.worstUsd.toFixed(4)}); wired after stage 2 (cache read) about $${est.wired.usd.toFixed(4)}.`] : []),
    "",
    "## Buyers",
    "",
    ...kept.flatMap((b, i) => [
      `### ${i + 1}. ${r.rows[i]?.name ?? ""}: ${b.title}`,
      "",
      `- Description: ${b.description}`,
      `- Who: ${b.who}`,
      `- Situation: ${b.situation}`,
      `- Attitude: ${b.attitude}`,
      `- Concern: ${b.concern ? `${b.concern.surface}. When: ${b.concern.when}. Behind it: ${b.concern.hidden}. Settles: ${b.concern.settles}.` : "none (ready to buy)"}`,
      `- Answers: ${Object.entries(b.answers).map(([k, v]) => `${k} = ${v}`).join("; ") || "none"}`,
      `- Evidence: ${b.evidence.map((e) => `${e.locator} "${e.quote}"`).join("; ")}`,
      "",
    ]),
  ];
  return `${lines.join("\n")}\n`;
}

/** Writes the raw tool input, the checked buyers, each buyer's prompt, the report and the usage to `dir`. */
export function writeEvalOutput(dir: string, r: BuyersEvalResult, est: BuyersEstimate | null, corpus: EvalCorpus): string[] {
  mkdirSync(join(dir, "prompts"), { recursive: true });
  const files: [string, string][] = [
    ["raw-tool-input.json", JSON.stringify(r.raw, null, 2)],
    ["buyers.json", JSON.stringify({ ok: r.parsed?.ok ?? false, error: r.error, buyers: r.parsed?.buyers ?? [], rows: r.rows, dropped: r.parsed?.dropped ?? [], notes: r.parsed?.notes ?? [] }, null, 2)],
    ["report.md", reportMarkdown(r, est, corpus)],
    ["usage.json", JSON.stringify({ model: r.model, stopReason: r.stopReason, usage: r.usage, usd: r.usd, estimate: est }, null, 2)],
    ...r.prompts.map((p, i): [string, string] => [join("prompts", `${String(i + 1).padStart(2, "0")}-${(r.rows[i]?.name ?? "buyer").toLowerCase()}.txt`), p]),
  ];
  for (const [name, body] of files) writeFileSync(join(dir, name), body);
  return files.map(([name]) => join(dir, name));
}
