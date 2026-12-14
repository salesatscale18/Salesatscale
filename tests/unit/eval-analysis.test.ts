/**
 * The pure parts of the paid analysis eval (scripts/eval-analysis/estimate.ts): the estimate arithmetic, the cap,
 * the arguments and the replay of recorded outputs. No model, no database; the script itself is never run here.
 */
import { describe, expect, it } from "vitest";
import {
  CAP_FACTOR, estimateEval, JUDGE_INPUT_TOKENS, JUDGE_OUTPUT_TOKENS, JUDGE_VOTES, maxTokensWithinCap, parseEvalArgs, replayInputs, spendCap, type Recording,
} from "../../scripts/eval-analysis/estimate";

describe("estimateEval", () => {
  it("adds the analysis estimate and the judge's questions, per company and in total", () => {
    const e = estimateEval(
      [{ company: "a", analysisMicros: 167_215, judgeCalls: 400 }, { company: "b", analysisMicros: 120_000, judgeCalls: 300 }],
      { model: "light", price: { input: 0.1, output: 0.5 } },
    );
    const perCall = (JUDGE_VOTES * (JUDGE_INPUT_TOKENS * 0.1 + JUDGE_OUTPUT_TOKENS * 0.5)) / 1_000_000;
    expect(e.companies).toEqual([
      { company: "a", analysisUsd: 0.1672, judgeCalls: 400, judgeUsd: Math.round(400 * perCall * 10_000) / 10_000, totalUsd: 0.1672 + Math.round(400 * perCall * 10_000) / 10_000 },
      { company: "b", analysisUsd: 0.12, judgeCalls: 300, judgeUsd: Math.round(300 * perCall * 10_000) / 10_000, totalUsd: 0.12 + Math.round(300 * perCall * 10_000) / 10_000 },
    ]);
    expect(e.totalUsd).toBeCloseTo(e.companies[0].totalUsd + e.companies[1].totalUsd, 4);
    expect(e.judgeModel).toBe("light");
  });

  it("no company, no cost", () => {
    expect(estimateEval([], { model: "m", price: { input: 1, output: 1 } }).totalUsd).toBe(0);
  });
});

describe("spend cap", () => {
  it("EVAL_MAX_USD when set, else the estimate x 1.25 rounded up to the cent", () => {
    expect(CAP_FACTOR).toBe(1.25);
    expect(spendCap(0.4, {})).toBe(0.5);
    expect(spendCap(0.401, {})).toBe(0.51);
    expect(spendCap(0.4, { EVAL_MAX_USD: "0.3" })).toBe(0.3);
    expect(spendCap(0.4, { EVAL_MAX_USD: "nope" })).toBe(0.5);
    expect(spendCap(0.4, { EVAL_MAX_USD: "0" })).toBe(0.5);
  });

  it("a call's max_tokens: what is left after the spend and the input, at the output price; never above what it asked", () => {
    const price = { input: 2, output: 10 };
    // $1 cap, $0.5 spent, 50,000 input tokens = $0.1: $0.4 left = 40,000 output tokens.
    expect(maxTokensWithinCap({ capUsd: 1, spentUsd: 0.5, inputTokens: 50_000, askedMaxTokens: 32_000, price })).toBe(32_000);
    expect(maxTokensWithinCap({ capUsd: 1, spentUsd: 0.8, inputTokens: 50_000, askedMaxTokens: 32_000, price })).toBe(10_000);
    expect(maxTokensWithinCap({ capUsd: 1, spentUsd: 0.95, inputTokens: 50_000, askedMaxTokens: 32_000, price })).toBe(0);
  });
});

describe("arguments", () => {
  it("--estimate, --company, --out", () => {
    expect(parseEvalArgs(["--estimate"])).toEqual({ estimateOnly: true, companies: ["a", "b"], out: null, gateway: false, scenario: "first", replayRun2: null });
    expect(parseEvalArgs(["--company", "b", "--out", "/tmp/x"])).toEqual({ estimateOnly: false, companies: ["b"], out: "/tmp/x", gateway: false, scenario: "first", replayRun2: null });
    expect(parseEvalArgs(["--company", "all"])).toMatchObject({ companies: ["a", "b"] });
    expect(parseEvalArgs(["--company", "c"])).toEqual({ error: "--company must be a, b or all (got \"c\")" });
    expect(parseEvalArgs(["--out"])).toEqual({ error: "--out needs a path" });
  });
});

describe("replay", () => {
  it("swaps the recorded source ids for a new seeding's, by fixture key, everywhere in the tool inputs", () => {
    const rec: Recording = {
      company: "a", sourceIds: { website: "old-w", "call-1": "old-c" },
      calls: [
        { tool: "record_facts", input: { facts: [{ statement: "S", evidence: [{ source_id: "old-w", locator: "/", quote: "q" }] }], source_about: [{ source_id: "old-c", about: "x" }] }, model: "m", usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } },
        { tool: "record_playbook", input: { goal: { text: "old-w stays text", evidence: [{ source_id: "old-c", locator: "00:01", quote: "q" }] } }, model: "m", usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } },
      ],
    };
    expect(replayInputs(rec, { website: "new-w", "call-1": "new-c" })).toEqual([
      { name: "record_facts", input: { facts: [{ statement: "S", evidence: [{ source_id: "new-w", locator: "/", quote: "q" }] }], source_about: [{ source_id: "new-c", about: "x" }] } },
      { name: "record_playbook", input: { goal: { text: "old-w stays text", evidence: [{ source_id: "new-c", locator: "00:01", quote: "q" }] } } },
    ]);
  });
});

describe("gateway mode", () => {
  it("writes model ids as the gateway names them, and back", async () => {
    const { directModel, gatewayModel } = await import("../../scripts/eval-analysis/estimate");
    expect(gatewayModel("claude-sonnet-5-5")).toBe("anthropic/claude-sonnet-5.5");
    expect(gatewayModel("claude-haiku-5-5")).toBe("anthropic/claude-haiku-5.5");
    expect(gatewayModel("anthropic/claude-haiku-5.5")).toBe("anthropic/claude-haiku-5.5");
    expect(directModel("anthropic/claude-sonnet-5.5")).toBe("claude-sonnet-5-5");
    expect(directModel("claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
  });
  it("--gateway is off unless asked for", async () => {
    const { parseEvalArgs: parse } = await import("../../scripts/eval-analysis/estimate");
    expect(parse([])).toMatchObject({ gateway: false });
    expect(parse(["--gateway", "--company", "a"])).toMatchObject({ gateway: true, companies: ["a"] });
  });
});
