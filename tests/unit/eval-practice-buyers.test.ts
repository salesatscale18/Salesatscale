/**
 * The practice buyers eval's pure parts (scripts/eval-practice-buyers*): the estimate and the hard cap, the printed
 * estimate, the fixture's website pages and corpus size, and the report. No model, no database.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_PRICES } from "@/lib/ai/models";
import { PIPELINE_TOOLS } from "@/lib/pipeline/prompts/system";
import { BUYERS_TOOL_DEF } from "@/lib/practice/buyers-stage";
import type { PipelineRequest } from "@/lib/pipeline/llm";
import { BUYERS_MAX_TOKENS, BUYERS_OUTPUT_TOKENS, estimateBuyersRun, maxTokensWithin, reportMarkdown, type BuyersEvalResult } from "../../scripts/eval-practice-buyers/eval";
import { calls, documents, PRIVACY_NAMES, websitePages } from "../../scripts/eval-practice-buyers/fixture";
import { estimateText } from "../../scripts/eval-practice-buyers";

const req: PipelineRequest = {
  model: "claude-sonnet-5-5", effort: "medium", corpus: "c".repeat(35_000), cacheCorpus: true, instruction: "i".repeat(7_000), maxTokens: BUYERS_MAX_TOKENS,
  fallbacks: true, tools: [...PIPELINE_TOOLS, BUYERS_TOOL_DEF],
};

describe("the estimate and the cap", () => {
  it("one request that writes the cache: system, tools and corpus written, the instruction as input, the answer as output", () => {
    const e = estimateBuyersRun(req, DEFAULT_PRICES);
    expect(e.tokens.corpus).toBe(10_000);
    expect(e.tokens.instruction).toBe(2_000);
    expect(e.tokens.output).toBe(BUYERS_OUTPUT_TOKENS);
    expect(e.eval.usage).toEqual({ inputTokens: 2_000, outputTokens: BUYERS_OUTPUT_TOKENS, cacheReadTokens: 0, cacheWriteTokens: e.tokens.prefix + 10_000 });
    // Sonnet 5.5: $2 input, $10 output, $2.5 cache write, $0.1 cache read per MTok.
    expect(e.eval.usd).toBeCloseTo((2_000 * 2 + BUYERS_OUTPUT_TOKENS * 10 + (e.tokens.prefix + 10_000) * 2.5) / 1e6, 6);
    expect(e.worstUsd).toBeCloseTo((2_000 * 2 + BUYERS_MAX_TOKENS * 10 + (e.tokens.prefix + 10_000) * 2.5) / 1e6, 6);
    expect(e.wired.usd).toBeLessThan(e.eval.usd);
    const uncached = estimateBuyersRun({ ...req, cacheCorpus: false }, DEFAULT_PRICES);
    expect(uncached.eval.usage).toMatchObject({ inputTokens: 12_000, cacheWriteTokens: e.tokens.prefix });
  });

  it("max_tokens is lowered so the worst case stays within the cap; too small a cap refuses", () => {
    const e = estimateBuyersRun(req, DEFAULT_PRICES);
    expect(maxTokensWithin(req, 10, DEFAULT_PRICES)).toBe(BUYERS_MAX_TOKENS);
    const cap = e.eval.usd - (BUYERS_OUTPUT_TOKENS * 10) / 1e6 + (10_000 * 10) / 1e6;
    const max = maxTokensWithin(req, cap, DEFAULT_PRICES)!;
    expect(max).toBeGreaterThanOrEqual(9_999);
    expect(max).toBeLessThanOrEqual(10_000);
    expect(estimateBuyersRun({ ...req, maxTokens: max }, DEFAULT_PRICES).worstUsd).toBeLessThanOrEqual(cap + 1e-9);
    expect(maxTokensWithin(req, 0.01, DEFAULT_PRICES)).toBeNull();
    expect(maxTokensWithin({ ...req, model: "unknown-model" }, 10, DEFAULT_PRICES)).toBeNull();
  });

  it("the printed estimate names tokens and dollars", () => {
    const text = estimateText(estimateBuyersRun(req, DEFAULT_PRICES), "fixture");
    expect(text).toContain("[eval] corpus: fixture; model claude-sonnet-5-5.");
    expect(text).toMatch(/corpus 10000, instruction\+data 2000, output ~\d+ \(max 16000\)/);
    expect(text).toMatch(/estimated cost of this run: about \$0\.\d{4} \(1 model call;/);
  });
});

describe("the fixture corpus", () => {
  it("a website of three pages, a product sheet, a price list and three calls; about 3-5K words; names to keep out", () => {
    expect(websitePages().map((p) => p.path)).toEqual(["/", "/how-it-works", "/customers"]);
    expect(websitePages()[0].heading).toBe("Clearline: online booking for service businesses with more than one chair, room or bay");
    expect(websitePages()[0].text.startsWith("Clearline is online booking")).toBe(true);
    expect(documents().map((d) => d.name)).toEqual(["Clearline product sheet.md", "Clearline price list 2026.md"]);
    expect(calls()).toHaveLength(3);
    for (const c of calls()) expect(c.text).toMatch(/^00:00 Rep: /);
    const words = [...websitePages().map((p) => p.text), ...documents().map((d) => d.text), ...calls().map((c) => c.text)].join(" ").split(/\s+/).length;
    expect(words).toBeGreaterThan(3_000);
    expect(words).toBeLessThan(5_000);
    expect(PRIVACY_NAMES).toEqual(expect.arrayContaining(["Marta", "Jordan", "Greg", "Kessler Auto"]));
  });
});

describe("the report", () => {
  it("a table row per kept buyer, the dropped ones, notes, usage and cost", () => {
    const r: BuyersEvalResult = {
      model: "claude-sonnet-5-5", promptVersion: "buyers-v1", stopReason: "tool_use", usage: { inputTokens: 2100, outputTokens: 6000, cacheReadTokens: 0, cacheWriteTokens: 15000 },
      usd: 0.1, raw: {}, error: null, sources: 6, calls: 3, prompts: ["p"],
      parsed: {
        ok: true, evidenceCheck: { relocated: 1, reattributed: 0, unverified: 0, notFound: 2 },
        buyers: [{
          who: "W", situation: "S", answers: { locations: "2" }, attitude: "A", concern: null, goodOutcome: "order", difficulty: "easy", plays: ["need", "value"], heardIn: 1,
          title: "Ready | to buy", description: "Close.", evidence: [{ sourceId: "s", locator: "00:50", quote: "q" }],
        }],
        dropped: [{ index: 1, title: "X", reason: "no evidence found in the corpus" }],
        notes: ["Only 1 buyers passed the checks (4 to 6 asked for)."],
      },
      rows: [{ name: "Lena", look: "sky_short", title: "Ready | to buy", description: "Close.", difficulty: "easy", sheet: { who: "W", situation: "S", answers: {}, attitude: "A", concern: null, practicalQuestion: null, goodOutcome: "order", plays: [] }, origin: "analysis", evidence: [], status: "active", language: null }],
    };
    const md = reportMarkdown(r, null, "fixture");
    expect(md).toContain("| # | Name | Title | Difficulty | Good outcome | Plays | heard_in | Answers filled | Evidence | Notes |");
    expect(md).toContain("| 1 | Lena | Ready \\| to buy | easy | order | need, value | 1 | 1 | 1 | - |");
    expect(md).toContain('- #2 "X": no evidence found in the corpus');
    expect(md).toContain('- Evidence check: {"relocated":1,"reattributed":0,"unverified":0,"notFound":2}');
    expect(md).toContain("- Cost: about $0.1000");
    expect(md).toContain("- Concern: none (ready to buy)");
  });
});
