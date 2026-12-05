import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_PRICES, configuredModels, estimateCostMicros, modelFor, parsePriceOverrides, priceTable, usdMicrosToMinor, usdRate,
} from "@/lib/ai/models";
import {
  AiBudgetError, budgetGuarded, monthStart, platformBudgetMicros, SETUP_MONTHLY_BUDGET_MICROS, SETUP_MONTHLY_BUDGET_USD, setupBudgetText, spendLevel, usdText,
} from "@/lib/ai/usage";
import { BUDGET_STOP, CAP_STOP, runPillState, SETUP_STOP } from "@/lib/pipeline/service";
import { t } from "@/lib/i18n";
import { ScriptedLlm } from "@/lib/agent/llm";
import { openerRefusal, type OpenerFacts } from "@/lib/channels/rules";
import type { Db } from "@/db/types";

const saved = { ...process.env };
afterEach(() => {
  for (const k of ["AI_PRICES", "AI_USD_FX", "AI_PLATFORM_MONTHLY_BUDGET_USD"]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("model roles", () => {
  it("uses the defaults, overridable per role by env", () => {
    expect(modelFor("agent", {})).toBe("claude-sonnet-5-5");
    expect(modelFor("pipeline", {})).toBe("claude-sonnet-5-5");
    expect(modelFor("pipeline_light", {})).toBe("claude-haiku-5-5");
    expect(modelFor("agent", { AGENT_MODEL: " claude-sonnet-5-5 " })).toBe("claude-sonnet-5-5");
    expect(modelFor("pipeline", { PIPELINE_MODEL: "" })).toBe("claude-sonnet-5-5");
    expect(configuredModels({ PIPELINE_LIGHT_MODEL: "x" }).map((m) => [m.role, m.model, m.env])).toEqual([
      ["agent", "claude-sonnet-5-5", "AGENT_MODEL"],
      ["pipeline", "claude-sonnet-5-5", "PIPELINE_MODEL"],
      ["pipeline_light", "x", "PIPELINE_LIGHT_MODEL"],
      ["practice_buyer", "claude-sonnet-5-5", "PRACTICE_BUYER_MODEL"],
      ["practice_judge", "claude-sonnet-5-5", "PRACTICE_JUDGE_MODEL"],
      ["assistant", "claude-opus-5-5", "ASSISTANT_MODEL"],
      ["flow_test_buyer", "claude-haiku-5-5", "FLOW_TEST_BUYER_MODEL"],
    ]);
    // "Test this agent" (lib/flow-test): the simulated buyer, Haiku by default, with its own env override.
    expect(modelFor("flow_test_buyer", { FLOW_TEST_BUYER_MODEL: "claude-sonnet-5-5" })).toBe("claude-sonnet-5-5");
    // The Simulation room's roles (lib/practice): their own env overrides.
    expect(modelFor("practice_buyer", { PRACTICE_BUYER_MODEL: "claude-haiku-5-5" })).toBe("claude-haiku-5-5");
    expect(modelFor("practice_judge", { PRACTICE_JUDGE_MODEL: "claude-opus-5-5" })).toBe("claude-opus-5-5");
  });
});

describe("prices", () => {
  it("every role default has a price, with cache writes at 1.25x and 2x input", () => {
    for (const { model } of configuredModels({})) {
      const p = DEFAULT_PRICES[model];
      expect(p).toBeDefined();
      expect(p.cacheWrite5m).toBeCloseTo(p.input * 1.25);
      expect(p.cacheWrite1h).toBeCloseTo(p.input * 2);
    }
  });

  it("Gemini 3.8 Flash (the voice pipeline's thinking model, via the AI Gateway) is priced; implicit caching has no write charge", async () => {
    const { PIPELINE_TEXT_MODEL, PIPELINE_TEXT_PRICE } = await import("@/lib/voice-pipeline/gateway-llm");
    expect(DEFAULT_PRICES["google/gemini-3.8-flash"]).toEqual({ input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite5m: 0, cacheWrite1h: 0 });
    expect(DEFAULT_PRICES[PIPELINE_TEXT_MODEL]).toEqual(PIPELINE_TEXT_PRICE);
    // 1M uncached input + 1M output + 1M cache reads = $0.75 + $3.75 + $0.075.
    expect(estimateCostMicros(PIPELINE_TEXT_MODEL, { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000 }, priceTable({}))).toBe(4_575_000);
  });

  it("Gemini 3.5 Flash-Lite (the pipeline_lite engine's thinking model, via the AI Gateway) is priced; implicit caching has no write charge", async () => {
    const { PIPELINE_TEXT_MODEL_LITE, PIPELINE_TEXT_PRICE_LITE } = await import("@/lib/voice-pipeline/gateway-llm");
    expect(PIPELINE_TEXT_MODEL_LITE).toBe("google/gemini-3.5-flash-lite");
    expect(DEFAULT_PRICES["google/gemini-3.5-flash-lite"]).toEqual({ input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite5m: 0, cacheWrite1h: 0 });
    expect(DEFAULT_PRICES[PIPELINE_TEXT_MODEL_LITE]).toEqual(PIPELINE_TEXT_PRICE_LITE);
    // 1M uncached input + 1M output + 1M cache reads = $0.30 + $2.50 + $0.03.
    expect(estimateCostMicros(PIPELINE_TEXT_MODEL_LITE, { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000 }, priceTable({}))).toBe(2_830_000);
  });

  it("estimates cost in USD micros from every token type", () => {
    const prices = priceTable({});
    // 1M input at $4 + 100k output at $20 + 1M cache read at $0.20 + 200k 5m writes at $5 = 4 + 2 + 0.2 + 1 = $7.20
    expect(estimateCostMicros("claude-opus-5-5", { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 200_000 }, prices))
      .toBe(7_200_000);
    expect(estimateCostMicros("claude-haiku-5-5", { inputTokens: 10, outputTokens: 0, cacheReadTokens: 0 }, prices)).toBe(1);
    expect(estimateCostMicros("unknown-model", { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0 }, prices)).toBeNull();
  });

  it("AI_PRICES corrects or adds prices; invalid JSON is ignored", () => {
    const t = priceTable({ AI_PRICES: JSON.stringify({ "claude-opus-5-5": { output: 30, input: -1 }, "new-model": { input: 1 } }) });
    expect(t["claude-opus-5-5"]).toMatchObject({ input: 4, output: 30 });
    expect(t["new-model"]).toEqual({ input: 1, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 });
    expect(parsePriceOverrides("{not json")).toEqual({});
    expect(parsePriceOverrides("[1]")).toEqual({});
    expect(priceTable({ AI_PRICES: "nope" })).toEqual(DEFAULT_PRICES);
  });

  it("converts USD to the account currency with default or env rates", () => {
    expect(usdRate("USD", {})).toBe(1);
    expect(usdRate("ILS", { AI_USD_FX: '{"ILS": 4}' })).toBe(4);
    expect(usdRate("CHF", {})).toBeNull();
    expect(usdRate("ILS", { AI_USD_FX: "bad" })).toBe(3.7);
    // $10 = 10,000,000 micros = 1000 cents; at 3.7 ILS per USD = 3700 agorot.
    expect(usdMicrosToMinor(10_000_000, "ILS", {})).toBe(3700);
    expect(usdMicrosToMinor(10_000_000, "CHF", {})).toBeNull();
    expect(usdText(1_234_567)).toBe("$1.23");
  });
});

describe("spend levels and the platform budget", () => {
  it("warns at 80% and caps at 100%", () => {
    expect(spendLevel(0, 10_000)).toBe("ok");
    expect(spendLevel(7_999, 10_000)).toBe("ok");
    expect(spendLevel(8_000, 10_000)).toBe("warn");
    expect(spendLevel(9_999, 10_000)).toBe("warn");
    expect(spendLevel(10_000, 10_000)).toBe("capped");
    expect(spendLevel(0, 0)).toBe("capped");
  });

  it("setup budget: $15 a month per account, one constant, named in the plain refusals", () => {
    expect(SETUP_MONTHLY_BUDGET_USD).toBe(15);
    expect(SETUP_MONTHLY_BUDGET_MICROS).toBe(15_000_000);
    expect(setupBudgetText()).toBe("$15.00");
    expect(t("assistant.setup_budget", { budget: setupBudgetText() })).toBe("This month's setup AI budget of $15.00 is used up. The AI helper is back next month.");
    expect(t("pipeline.error.setup_budget", { budget: setupBudgetText() })).toBe("This month's setup AI budget of $15.00 is used up. You can analyze again next month.");
    expect(t("settings.setup_usage", { used: usdText(4_200_000), budget: setupBudgetText() })).toBe("Setup AI this month (AI helper and source analysis): ~$4.20 of $15.00");
    // A run stopped by the setup budget says so; the platform budget and old cap stops keep "Stopped at spend cap".
    expect(runPillState({ status: "failed", error: SETUP_STOP })).toBe("stopped_setup");
    expect(t("status.analysis_run.stopped_setup")).toBe("Stopped at setup budget");
    for (const error of [CAP_STOP, BUDGET_STOP]) expect(runPillState({ status: "failed", error })).toBe("stopped_cap");
    expect(t("sources.rec.setup_budget", { budget: setupBudgetText() })).toBe("This month's setup AI budget of $15.00 is used up, so the recording cannot be transcribed. Try again next month.");
    expect(t("admin.ops.ai.role.assistant")).toBe("Setup assistant (account's setup budget)");
    expect(runPillState({ status: "failed", error: "The AI request failed. Try again later." })).toBe("failed");
  });

  it("months start on the 1st, UTC", () => {
    expect(monthStart(new Date("2026-11-16T10:00:00Z")).toISOString()).toBe("2026-11-01T00:00:00.000Z");
    expect(monthStart(new Date("2026-12-01T00:00:00Z")).toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });

  it("reads AI_PLATFORM_MONTHLY_BUDGET_USD: unset is no guard, a typo guards at $0", () => {
    expect(platformBudgetMicros({})).toBeNull();
    expect(platformBudgetMicros({ AI_PLATFORM_MONTHLY_BUDGET_USD: " " })).toBeNull();
    expect(platformBudgetMicros({ AI_PLATFORM_MONTHLY_BUDGET_USD: "25.5" })).toBe(25_500_000);
    expect(platformBudgetMicros({ AI_PLATFORM_MONTHLY_BUDGET_USD: "abc" })).toBe(0);
  });

  it("without a budget the guard makes no query and passes the call through", async () => {
    delete process.env.AI_PLATFORM_MONTHLY_BUDGET_USD;
    const llm = new ScriptedLlm([() => ({ content: [{ type: "text", text: "hi" }] })]);
    const noDb = {} as Db; // any query would throw
    const r = await budgetGuarded(noDb, llm).create({ model: "m", effort: "low", system: ["a", "b"], tools: [], messages: [] });
    expect(r.content).toEqual([{ type: "text", text: "hi" }]);
    expect(new AiBudgetError(30_000_000, 25_000_000).message).toContain("$30.00 of $25.00");
  });
});

describe("opener gate", () => {
  const facts = (over: Partial<OpenerFacts> = {}): OpenerFacts => ({
    twilioConfigured: true, lead: { isTest: false, status: "new" }, hasConsent: true,
    account: { status: "live", contactHours: null, timezone: "UTC" }, hasConnection: true, hasApprovedOpener: true,
    hasLiveAgent: true, hasActiveWhatsappConversation: false, now: new Date("2026-11-16T10:00:00Z"), ...over,
  });

  it("refuses a new conversation at the spend cap", () => {
    expect(openerRefusal(facts({ spendCapped: true }))).toBe("spend_cap");
    expect(openerRefusal(facts({ spendCapped: false }))).not.toBe("spend_cap");
    // A conversation that already runs is reported as such, not as capped.
    expect(openerRefusal(facts({ spendCapped: true, hasActiveWhatsappConversation: true }))).toBe("already_started");
  });
});
