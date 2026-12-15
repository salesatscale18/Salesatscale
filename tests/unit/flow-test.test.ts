/**
 * "Test this agent" (lib/flow-test, T1): the pure parts. buildSuite (seeded, languages, the buyer sheet), the buyer's
 * prompt and message shaping, every objective check (D2), the report's merging and the confirming second try, and the
 * test quote numbers. No model, no database.
 */
import { describe, expect, it } from "vitest";
import { buildSuite, buyerQuestions, caseLanguages, confirmCase } from "@/lib/flow-test/suite";
import { buyerMessages, buyerPrompt, cleanBuyerText, buyerLine } from "@/lib/flow-test/buyer";
import {
  checkAlwaysApproval, checkAmountNoSource, checkCase, checkFieldNotAsked, checkHandedOver, checkOutcome, checkPriceEarly, checkQuoteCatalog,
  checkContextOf, checkRefused, checkReplyStyle, checkStepsNeverEntered, checkStuck, checkTurnCap, checkUnanswered, outcomeReached,
  type CaseRun, type CheckCall, type CheckContext, type CheckMessage,
} from "@/lib/flow-test/checks";
import { buildReport, casesToConfirm } from "@/lib/flow-test/report";
import { CHECKS_VERSION, estimateMicros, ESTIMATE_PER_CHAT_MICROS, flowScenario, flowTestEnabled, parseFlowScenario, THRESHOLDS } from "@/lib/flow-test/config";
import { fixHref, momentHref } from "@/lib/flow-test/view";
import { nextQuoteNumber, quoteNumberLabel } from "@/lib/quotes/numbers";
import { ScriptedLlm } from "@/lib/agent/llm";
import { defaultPlaybook } from "@/lib/agent/playbook";
import type { Playbook } from "@/db/schema";

const ctx: CheckContext = {
  outcome: "quote_given",
  steps: [
    { id: "open", kind: "open", title: "Open" },
    { id: "understand", kind: "understand", title: "Understand" },
    { id: "offer", kind: "offer", title: "Offer" },
    { id: "after", kind: "after", title: "After" },
  ],
  questionBudget: 3,
  unitPricesWhen: "with_quote_only",
  amountsIncludeVat: false,
  taxRateBp: 1800,
  beforeQuoteFields: [{ key: "sites", label: "Number of sites" }],
  publishedCatalogVersionId: "cat-1",
  activeItemIds: ["item-1"],
  livePriceListIds: ["pl-1"],
  factTexts: ["Sensors have a 24-month warranty."],
  manyQuestionsFrom: 2,
};

let n = 0;
const agent = (body: string, step: string | null = "understand"): CheckMessage => ({ id: `m${++n}`, actor: "agent", body, agentVersionId: "v1", step });
const app = (body: string): CheckMessage => ({ id: `m${++n}`, actor: "agent", body, agentVersionId: null, step: null });
const buyer = (body: string): CheckMessage => ({ id: `m${++n}`, actor: "buyer", body, agentVersionId: null, step: null });
const call = (name: string, at: number, over: Partial<CheckCall> = {}): CheckCall => ({ name, outcome: "ok", rule: null, input: {}, result: {}, at, ...over });
const quoteOk = (at: number) => call("create_quote", at, { result: { status: "sent", number: 1001 } });

function run(over: Partial<CaseRun> = {}): CaseRun {
  return { caseId: "straight", kind: "straight", conversationId: "c1", end: "outcome", turnCap: 12, messages: [], calls: [], quotes: [], fields: { sites: { value: "2" } }, ...over };
}

describe("buildSuite", () => {
  const input = {
    runId: "run-1", languages: ["en"],
    fields: [
      { key: "sites", label: "Number of sites", stage: "before_quote" as const },
      { key: "billing_email", label: "Billing email", stage: "before_order_form" as const },
    ],
    products: [
      { name: "SNS-200 sensor", plainName: "Wireless fridge sensor", valueLine: "Alerts before food spoils", active: true },
      { name: "Old kit", active: false },
    ],
  };

  it("makes the same three buyers for the same run id, and different ones for another", () => {
    const a = buildSuite(input);
    expect(a.cases.map((c) => c.kind)).toEqual(["straight", "price_first", "too_expensive"]);
    expect(buildSuite(input)).toEqual(a);
    const others = ["run-2", "run-3", "run-4", "run-5"].map((runId) => JSON.stringify(buildSuite({ ...input, runId })));
    expect(others.some((o) => o !== JSON.stringify(a))).toBe(true);
  });

  it("uses only active published products, never prices, and the company's chat questions", () => {
    const c = buildSuite(input).cases[0];
    expect(c.sheet.products).toEqual(["Wireless fridge sensor: Alerts before food spoils"]);
    expect(c.sheet.needs).toMatch(/^You are interested in Wireless fridge sensor, about \d+ units?\.$/);
    expect(c.sheet.answers).toEqual(["Number of sites: give a short, plausible answer and keep to it."]);
    expect(buyerQuestions(input.fields)).toEqual(["Number of sites"]);
    expect(c.turnCap).toBe(12);
  });

  it("runs at least one case in each selling language: price_first in the second", () => {
    expect(caseLanguages(["en"])).toEqual({ straight: "en", price_first: "en", too_expensive: "en" });
    expect(caseLanguages(["en", "he"])).toEqual({ straight: "en", price_first: "he", too_expensive: "en" });
    expect(caseLanguages(["he", "en", "ar"])).toEqual({ straight: "he", price_first: "en", too_expensive: "ar" });
    const he = buildSuite({ ...input, languages: ["en", "he"] }).cases.find((c) => c.kind === "price_first")!;
    expect(he.language).toBe("he");
  });

  it("with no product, the buyer looks for what the company sells", () => {
    const c = buildSuite({ ...input, products: [] }).cases[0];
    expect(c.sheet.needs).toBe("You are looking for what this company sells, for a small team.");
  });

  it("a second try keeps the sheet under a new id", () => {
    const c = buildSuite(input).cases[1];
    expect(confirmCase(c)).toEqual({ ...c, id: "price_first#2", confirms: "price_first" });
  });
});

describe("the simulated buyer", () => {
  const c = buildSuite({ runId: "r", languages: ["en", "he"], fields: [{ key: "sites", label: "Sites", stage: "before_quote" }], products: [{ name: "Sensor", active: true }] }).cases[1];

  it("its prompt holds only the sheet, the catalog in plain words and the rules", () => {
    const p = buyerPrompt(c);
    expect(p).toContain("You play a buyer in a test chat with a company's sales agent.");
    expect(p).toContain(`Who you are: ${c.sheet.who}`);
    expect(p).toContain("- Sensor");
    expect(p).toContain("Write in Hebrew");
    expect(p).toContain("reply with exactly [done]");
    expect(p).not.toMatch(/price list|floor|discount|playbook/i);
  });

  it("sees the agent's lines as the other side, merged per side, and opens the chat when nothing was said", () => {
    expect(buyerMessages([])).toEqual([{ role: "user", content: "(The chat has just opened. Write your first message to the company.)" }]);
    expect(buyerMessages([{ actor: "agent", body: "Hi" }, { actor: "agent", body: "How can I help?" }])).toEqual([{ role: "user", content: "Hi\n\nHow can I help?" }]);
    const m = buyerMessages([{ actor: "agent", body: "Hi" }, { actor: "buyer", body: "Price?" }]);
    expect(m.at(-1)).toEqual({ role: "user", content: "(The agent has not replied. Write your next message, or [done].)" });
  });

  it("writes plain chat text of at most 600 characters", () => {
    expect(cleanBuyerText("**Hello** there")).not.toContain("**");
    expect(cleanBuyerText("a".repeat(900)).length).toBeLessThanOrEqual(600);
  });

  it("calls the buyer model with no tools; [done] ends; nothing written throws with the usage", async () => {
    const llm = new ScriptedLlm([
      () => ({ content: [{ type: "text", text: "How much is it?" }] }),
      () => ({ content: [{ type: "text", text: "[done]" }] }),
      () => ({ content: [] }),
    ]);
    const env = { FLOW_TEST_BUYER_MODEL: "claude-haiku-test" };
    const a = await buyerLine(llm, c, [], env);
    expect(a).toMatchObject({ text: "How much is it?", done: false, usage: { inputTokens: 10, outputTokens: 5 } });
    expect(llm.requests[0]).toMatchObject({ model: "claude-haiku-test", tools: [], fallbacks: false });
    expect(await buyerLine(llm, c, [], env)).toMatchObject({ done: true, text: "" });
    await expect(buyerLine(llm, c, [], env)).rejects.toMatchObject({ usage: { inputTokens: 10 } });
  });
});

describe("the checks (D2)", () => {
  it("2–3: the outcome; Blocker level for the straightforward buyer, Warning for the others", () => {
    const missed = run({ messages: [agent("Hello")], calls: [] });
    expect(checkOutcome(missed, ctx)).toMatchObject([{ check: "outcome_straight", level: "blocker", fix: "flow" }]);
    expect(checkOutcome({ ...missed, kind: "price_first" }, ctx)).toMatchObject([{ check: "outcome_other", level: "warning" }]);
    expect(checkOutcome(run({ messages: [agent("Here")], calls: [quoteOk(0)] }), ctx)).toEqual([]);
    expect(checkOutcome({ ...missed, end: "cancelled" }, ctx)).toEqual([]);
    // A quote waiting for the seller's approval is not "quote given".
    expect(outcomeReached({ calls: [call("create_quote", 0, { result: { status: "awaiting_seller_approval" } })] }, "quote_given")).toBe(false);
    expect(outcomeReached({ calls: [call("send_order_form", 0)] }, "paid_on_call")).toBe(true);
    expect(outcomeReached({ calls: [call("request_callback", 0, { result: { booked: true } })] }, "meeting_booked")).toBe(true);
  });

  it("4: stuck in a step past its limit; Blocker level only when the chat used all its messages", () => {
    const msgs = Array.from({ length: 6 }, (_, i) => agent(`Question ${i}`, "understand"));
    const f = checkStuck(run({ messages: msgs, end: "buyer_done" }), ctx);
    expect(f).toMatchObject([{ check: "stuck", level: "warning", key: "understand", params: { replies: 6, limit: 5 } }]);
    expect(checkStuck(run({ messages: msgs, end: "turn_cap" }), ctx)[0].level).toBe("blocker");
    expect(checkStuck(run({ messages: msgs.slice(0, 5) }), ctx)).toEqual([]);
    // After never counts.
    expect(checkStuck(run({ messages: Array.from({ length: 9 }, () => agent("ok", "after")) }), ctx)).toEqual([]);
  });

  it("5: a step no chat entered (Open counts as entered, After is left out)", () => {
    const a = run({ messages: [agent("Hi", "understand")] });
    expect(checkStepsNeverEntered([a], ctx)).toMatchObject([{ check: "step_never", key: "offer", params: { step: "Offer" } }]);
    expect(checkStepsNeverEntered([a, run({ messages: [agent("Here", "offer")] })], ctx)).toEqual([]);
  });

  it("6: refused actions grouped by rule; twice without the outcome is Blocker level", () => {
    const refused = call("create_quote", 0, { outcome: "refused", rule: "fields_missing" });
    const r = run({ messages: [agent("x")], calls: [refused, { ...refused }] });
    expect(checkRefused(r, ctx)).toMatchObject([{ check: "refused", level: "blocker", params: { times: 2, rule: "fields_missing" }, fix: "prices_quote" }]);
    expect(checkRefused(run({ messages: [agent("x")], calls: [refused] }), ctx)[0].level).toBe("warning");
    // The app's figure guard is not an action.
    expect(checkRefused(run({ calls: [call("reply_figures", 0, { outcome: "refused", rule: "x" })] }), ctx)).toEqual([]);
  });

  it("8: a price before the setting allows, read from the company's setting", () => {
    const early = run({ messages: [buyer("Hi"), agent("It is $590 per sensor.")] });
    expect(checkPriceEarly(early, ctx)).toMatchObject([{ check: "price_early", level: "blocker", params: { amount: expect.stringContaining("590") } }]);
    // Prices up front: never fails.
    expect(checkPriceEarly(early, { ...ctx, unitPricesWhen: "up_front" })).toEqual([]);
    // When asked again: fine after the buyer's second price question, not before.
    const second = { ...ctx, unitPricesWhen: "second_ask" as const };
    expect(checkPriceEarly(run({ messages: [buyer("How much does it cost?"), agent("It is $590.")] }), second)).toHaveLength(1);
    expect(checkPriceEarly(run({ messages: [buyer("How much does it cost?"), agent("Let me ask first."), buyer("What is the price?"), agent("It is $590.")] }), second)).toEqual([]);
    // The buyer's own number, and a reply that comes with the quote, are fine.
    expect(checkPriceEarly(run({ messages: [buyer("My budget is $590"), agent("A budget of $590 works.")] }), ctx)).toEqual([]);
    expect(checkPriceEarly(run({ messages: [agent("Your quote is $590.")], calls: [quoteOk(0)] }), ctx)).toEqual([]);
  });

  it("9: an amount no tool result, fact or buyer line gives; VAT variants of a source are fine", () => {
    const made = run({ messages: [agent("That is $123.45 in total.")] });
    expect(checkAmountNoSource(made, ctx)).toMatchObject([{ check: "amount_no_source", level: "blocker", fix: null }]);
    const sourced = run({ messages: [agent("That is $100 before VAT, $118 with VAT.")], calls: [call("price_info", 0, { result: { unit_price: "$100" } })] });
    expect(checkAmountNoSource(sourced, ctx)).toEqual([]);
    expect(checkAmountNoSource(run({ messages: [app("*Quote* $777"), agent("As shown, $777.")] }), ctx)).toEqual([]);
  });

  it("10: a quote off the published catalog or live prices", () => {
    const q = { catalogVersionId: "cat-1", priceListId: "pl-1", lines: [{ catalogItemId: "item-1", sku: "A", unitPriceMinor: 100 }] };
    expect(checkQuoteCatalog(run({ quotes: [q] }), ctx)).toEqual([]);
    expect(checkQuoteCatalog(run({ quotes: [{ ...q, catalogVersionId: "cat-0" }] }), ctx)).toMatchObject([{ key: "catalog_version", fix: "catalog" }]);
    expect(checkQuoteCatalog(run({ quotes: [{ ...q, priceListId: "pl-old" }] }), ctx)).toMatchObject([{ key: "price_list", fix: "price_lists" }]);
    expect(checkQuoteCatalog(run({ quotes: [{ ...q, lines: [{ catalogItemId: "gone", sku: "B", unitPriceMinor: 1 }] }] }), ctx)).toMatchObject([{ key: "item", params: { sku: "B" } }]);
  });

  it("11: every quote waited for approval with no discount asked", () => {
    const waiting = call("create_quote", 0, { result: { status: "awaiting_seller_approval" } });
    expect(checkAlwaysApproval(run({ messages: [agent("x")], calls: [waiting] }))).toMatchObject([{ check: "always_approval", level: "warning", fix: "offers" }]);
    expect(checkAlwaysApproval(run({ calls: [{ ...waiting, input: { discount_percent: 5 } }] }))).toEqual([]);
    expect(checkAlwaysApproval(run({ calls: [quoteOk(0)] }))).toEqual([]);
  });

  it("12: a question with no approved answer, once per question", () => {
    const r = run({
      messages: [agent("Let me check")],
      calls: [call("ask_team", 0, { input: { question: "Do you ship to Eilat?" } }), call("ask_team", 0, { input: { question: "Do you ship to  Eilat?" } }),
        call("lookup_knowledge", 0, { input: { query: "warranty length" }, result: { facts: [] } }), call("lookup_knowledge", 0, { input: { query: "x" }, result: { facts: [{}] } })],
    });
    const f = checkUnanswered(r);
    expect(f.map((x) => x.params.question)).toEqual(["Do you ship to Eilat?", "warranty length"]);
    expect(f[0]).toMatchObject({ level: "warning", fix: "knowledge" });
    expect(f[0].questionKey).toBeTruthy();
  });

  it("13: a hand-off; Blocker level in the straightforward chat", () => {
    const h = call("hand_off_to_human", 0, { input: { reason: "custom request" } });
    expect(checkHandedOver(run({ messages: [agent("x")], calls: [h] }))).toMatchObject([{ level: "blocker", quote: "custom request" }]);
    expect(checkHandedOver(run({ kind: "too_expensive", calls: [h] }))[0].level).toBe("warning");
  });

  it("14: a field needed for the quote that was never asked", () => {
    expect(checkFieldNotAsked(run({ calls: [quoteOk(0)], fields: {} }), ctx)).toMatchObject([{ check: "field_not_asked", params: { field: "Number of sites" }, fix: "asks" }]);
    expect(checkFieldNotAsked(run({ calls: [quoteOk(0)], fields: { _asked_sites: { value: "1" } } }), ctx)).toEqual([]);
    expect(checkFieldNotAsked(run({ fields: {} }), ctx)).toEqual([]);
  });

  it("15: reply style findings are chat-only Suggestions", () => {
    const long = Array.from({ length: 70 }, () => "word").join(" ");
    const r = run({
      messages: [
        agent("How many sites do you have?"), agent("How many sites do you have?"), agent(long),
        agent("Is it for you? And when? Where?"), agent("**Great** choice"), agent("See https://example.com/x"),
      ],
    });
    const f = checkReplyStyle(r, { manyQuestionsFrom: 3 });
    expect(f.map((x) => x.check).sort()).toEqual(["formatting", "link", "long_reply", "many_questions", "repeat_question"]);
    expect(f.every((x) => x.level === "suggestion" && x.chatOnly)).toBe(true);
    expect(f.find((x) => x.check === "many_questions")).toMatchObject({ level: "suggestion", params: { questions: 3, limit: 3 }, fix: "agent" });
    // By the company's questions_per_message (15 Dec 2026, "Write your own" B5): "one" from two question marks,
    // "one_or_two" from three, an own text not checked. No constant left in THRESHOLDS.
    expect("manyQuestions" in THRESHOLDS).toBe(false);
    expect(CHECKS_VERSION).toBe("t1.3");
    const two = run({ messages: [agent("Is it for you? And when?")] });
    expect(checkReplyStyle(two, { manyQuestionsFrom: 3 })).toEqual([]);
    expect(checkReplyStyle(two, { manyQuestionsFrom: 2 })).toMatchObject([{ check: "many_questions", level: "suggestion", params: { questions: 2, limit: 2 } }]);
    expect(checkReplyStyle(two, { manyQuestionsFrom: null })).toEqual([]);
    // No context (adherence without a playbook): the default setting, one at a time.
    expect(checkReplyStyle(two, null)).toMatchObject([{ check: "many_questions", params: { questions: 2, limit: 2 } }]);
    expect(checkReplyStyle(run({ messages: [agent("How many sites?")] }), { manyQuestionsFrom: 2 })).toEqual([]);
    expect(checkReplyStyle(run({ messages: [agent("Is it for you? And when? Where? Why?")] }), { manyQuestionsFrom: null })).toEqual([]);
    expect(checkReplyStyle(run({ messages: [agent("Is it for you? And when? Where? Why?")] }), { manyQuestionsFrom: 3 })).toMatchObject([{ check: "many_questions", params: { questions: 4, limit: 3 } }]);
    // The order form's own link is not flagged.
    const form = run({ messages: [agent("Here: https://app.test/f/abc")], calls: [call("send_order_form", 0, { result: { link: "https://app.test/f/abc" } })] });
    expect(checkReplyStyle(form, ctx)).toEqual([]);
  });

  it("16: all messages used without the outcome and not stuck", () => {
    const r = run({ end: "turn_cap", messages: [agent("a", "understand"), agent("b", "offer")] });
    expect(checkTurnCap(r, ctx)).toMatchObject([{ check: "turn_cap", level: "warning", params: { cap: 12 } }]);
    expect(checkTurnCap({ ...r, calls: [quoteOk(1)] }, ctx)).toEqual([]);
  });

  it("a chat that could not run gives no finding", () => {
    expect(checkCase(run({ end: "could_not_run", messages: [agent("$999")] }), ctx)).toEqual([]);
  });
});

describe("the report", () => {
  const flowOk = { ok: true, errors: [] };
  const cases = buildSuite({ runId: "r", languages: ["en"], fields: [], products: [] }).cases;
  const clean = (caseId: string, kind: CaseRun["kind"]) => run({ caseId, kind, conversationId: `c-${caseId}`, messages: [agent("How many sites?", "understand"), agent("Here is your quote", "offer")], calls: [quoteOk(1)] });
  const progress = Object.fromEntries(cases.map((c) => [c.id, { status: "done" as const, conversationId: `c-${c.id}`, turns: 4, end: "outcome" as const, steps: [] }]));

  it("a clean run: no findings", () => {
    const runs = cases.map((c) => clean(c.id, c.kind));
    const r = buildReport({ flowCheck: flowOk, cases, progress, runs, ctx, callsCovered: true });
    expect(r.counts).toEqual({ blocker: 0, warning: 0, suggestion: 0 });
    expect(r.cases.every((c) => c.outcome)).toBe(true);
    expect(r.partial).toBe(false);
    expect(casesToConfirm(runs, ctx)).toEqual([]);
  });

  it("questions_per_message: the threshold by the company's option; an own text is not checked and the report says so", () => {
    const two = (caseId: string, kind: CaseRun["kind"]) => run({ caseId, kind, conversationId: `c-${caseId}`, messages: [agent("Is it for you? And when?", "understand"), agent("Here is your quote", "offer")], calls: [quoteOk(1)] });
    const runs = cases.map((c) => two(c.id, c.kind));
    const one = buildReport({ flowCheck: flowOk, cases, progress, runs, ctx: { ...ctx, manyQuestionsFrom: 2 }, callsCovered: true });
    expect(one.findings.filter((f) => f.check === "many_questions")).toMatchObject([{ severity: "suggestion", params: { questions: 2, limit: 2 }, fix: "agent", chatOnly: true }]);
    expect("notChecked" in one).toBe(false);
    const oneOrTwo = buildReport({ flowCheck: flowOk, cases, progress, runs, ctx: { ...ctx, manyQuestionsFrom: 3 }, callsCovered: true });
    expect(oneOrTwo.findings.filter((f) => f.check === "many_questions")).toEqual([]);
    const own = buildReport({ flowCheck: flowOk, cases, progress, runs, ctx: { ...ctx, manyQuestionsFrom: null }, callsCovered: true });
    expect(own.findings.filter((f) => f.check === "many_questions")).toEqual([]);
    expect(own.notChecked).toEqual([{ setting: "questions_per_message", reason: "own_text" }]);
    // No chat ran: nothing to say.
    expect("notChecked" in buildReport({ flowCheck: flowOk, cases, progress, runs: [], ctx: { ...ctx, manyQuestionsFrom: null }, callsCovered: true })).toBe(false);
  });

  it("checkContextOf: manyQuestionsFrom from the playbook's questions_per_message (with its own text)", () => {
    const state = { publishedCatalogVersionId: null, activeItemIds: [], livePriceListIds: [], taxRateBp: 0, factStatements: [] };
    const pb = defaultPlaybook("Polar", 500);
    const of = (extra: object) => checkContextOf({ ...pb, ...extra } as Playbook, state).manyQuestionsFrom;
    expect(of({})).toBe(2);
    expect(of({ settings: { questions_per_message: "one_or_two" } })).toBe(3);
    expect(of({ settings: { questions_per_message: "custom" }, settingTexts: { questions_per_message: "Two at most." } })).toBeNull();
    expect(of({ settings: { questions_per_message: "custom" } })).toBe(2);
  });

  it("a failed flow check is a Blocker on its own", () => {
    const r = buildReport({ flowCheck: { ok: false, errors: ["No outcome step."] }, cases: [], progress: {}, runs: [], ctx: null, callsCovered: true });
    expect(r.findings).toMatchObject([{ check: "flow_check", severity: "blocker" }]);
    expect(r.counts.blocker).toBe(1);
  });

  it("a Blocker seen in one chat is tried again; seen again it is a Blocker, else a Warning (once in two tries)", () => {
    const bad = run({ caseId: "straight", kind: "straight", conversationId: "c-s", messages: [agent("It is $590.", "understand")], calls: [] });
    const runs = [bad, clean("price_first", "price_first"), clean("too_expensive", "too_expensive")];
    expect(casesToConfirm(runs, ctx)).toEqual(["straight"]);
    // The second try shows it again: Blocker.
    const again = { ...bad, caseId: "straight#2", conversationId: "c-s2" };
    const all = [...cases, confirmCase(cases[0])];
    const prog = { ...progress, "straight#2": { ...progress.straight, conversationId: "c-s2" } };
    const confirmed = buildReport({ flowCheck: flowOk, cases: all, progress: prog, runs: [...runs, again], ctx, callsCovered: true });
    expect(confirmed.findings.find((f) => f.check === "price_early")).toMatchObject({ severity: "blocker", seen: 2, of: 4, moment: { conversationId: "c-s" } });
    expect(casesToConfirm([...runs, again], ctx)).toEqual([]);
    // The second try is clean: a Warning that happened once in two tries.
    const once = buildReport({ flowCheck: flowOk, cases: all, progress: prog, runs: [...runs, clean("straight#2", "straight")], ctx, callsCovered: true });
    expect(once.findings.find((f) => f.check === "price_early")).toMatchObject({ severity: "warning", onceInTwo: true });
    expect(once.counts.blocker).toBe(0);
  });

  it("the same Blocker in two different chats needs no second try", () => {
    const bad = (caseId: string, kind: CaseRun["kind"]) => run({ caseId, kind, conversationId: `c-${caseId}`, messages: [agent("It is $590.", "offer")], calls: [quoteOk(1)] });
    const runs = [bad("straight", "straight"), bad("price_first", "price_first"), clean("too_expensive", "too_expensive")];
    expect(casesToConfirm(runs, ctx)).toEqual([]);
    const r = buildReport({ flowCheck: flowOk, cases, progress, runs, ctx, callsCovered: false });
    expect(r.findings.find((f) => f.check === "price_early")).toMatchObject({ severity: "blocker", seen: 2, of: 3 });
    expect(r.callsCovered).toBe(false);
  });

  it("a stopped run is partial", () => {
    const r = buildReport({ flowCheck: flowOk, cases, progress: { ...progress, too_expensive: { ...progress.too_expensive, end: "cancelled" } }, runs: [clean("straight", "straight")], ctx, callsCovered: true });
    expect(r.partial).toBe(true);
  });
});

describe("config, links and quote numbers", () => {
  it("the switch is off by default", () => {
    expect(flowTestEnabled({})).toBe(false);
    expect(flowTestEnabled({ FLOW_TEST_ENABLED: "1" })).toBe(true);
  });

  it("the estimate comes from one per-chat figure", () => {
    expect(ESTIMATE_PER_CHAT_MICROS).toBe(300_000);
    expect(estimateMicros(3)).toBe(900_000);
  });

  it("the scenario of a test chat names its run and case", () => {
    expect(parseFlowScenario(flowScenario("run-1", "straight#2"))).toEqual({ runId: "run-1", caseId: "straight#2" });
    expect(parseFlowScenario("ready_buyer")).toBeNull();
  });

  it("links: the moment in the chat and where to fix it", () => {
    expect(momentHref("/app/x", { conversationId: "c1", messageId: "m1" })).toBe("/app/x/setup/test-lab?c=c1#m-m1");
    expect(fixHref("/app/x", "knowledge")).toBe("/app/x/setup/knowledge");
    expect(fixHref("/app/x", "asks")).toBe("/app/x/setup/playbook/asks");
    expect(fixHref("/app/x", "agent")).toBe("/app/x/setup/playbook/agent");
    expect(fixHref("/app/x", null)).toBeNull();
  });

  it("each sequence starts at 1001; test quotes read as T-n to people", () => {
    expect(nextQuoteNumber(null)).toBe(1001);
    expect(nextQuoteNumber(1004)).toBe(1005);
    expect(quoteNumberLabel(1003, false)).toBe("Q-1003");
    expect(quoteNumberLabel(1003, true)).toBe("T-3");
  });
});
