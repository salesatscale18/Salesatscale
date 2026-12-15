/**
 * Guard for the adherence checks (lib/adherence) reusing lib/flow-test/checks.ts: the flow test's findings and report
 * for a fixed fixture are pinned byte for byte (sha256 of their JSON, taken on main before lib/adherence existed), so
 * exporting shared helpers from flow-test can never change what the flow test reports. Pure: no model, no database.
 */
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { checkCase, checkStepsNeverEntered, type CaseRun, type CheckCall, type CheckContext, type CheckMessage } from "@/lib/flow-test/checks";
import { buildReport, casesToConfirm } from "@/lib/flow-test/report";
import { buildSuite } from "@/lib/flow-test/suite";

const ctx: CheckContext = {
  outcome: "quote_given",
  steps: [
    { id: "open", kind: "open", title: "Open" },
    { id: "understand", kind: "understand", title: "Understand" },
    { id: "offer", kind: "offer", title: "Offer" },
    { id: "after", kind: "after", title: "After" },
  ],
  questionBudget: 3,
  unitPricesWhen: "second_ask",
  amountsIncludeVat: false,
  taxRateBp: 1800,
  beforeQuoteFields: [{ key: "sites", label: "Number of sites" }],
  publishedCatalogVersionId: "cat-1",
  activeItemIds: ["item-1"],
  livePriceListIds: ["pl-1"],
  factTexts: ["Sensors have a 24-month warranty."],
  // "One or two that belong together" (questions_per_message one_or_two): the threshold the fixture was pinned with.
  manyQuestionsFrom: 3,
};

let n = 0;
const agent = (body: string, step: string | null = "understand"): CheckMessage => ({ id: `m${++n}`, actor: "agent", body, agentVersionId: "v1", step });
const app = (body: string): CheckMessage => ({ id: `m${++n}`, actor: "agent", body, agentVersionId: null, step: null });
const buyer = (body: string): CheckMessage => ({ id: `m${++n}`, actor: "buyer", body, agentVersionId: null, step: null });
const call = (name: string, at: number, over: Partial<CheckCall> = {}): CheckCall => ({ name, outcome: "ok", rule: null, input: {}, result: {}, at, ...over });

/** Three chats that between them make every per-chat check find something, and one clean chat. */
function fixture(): CaseRun[] {
  n = 0;
  const long = Array.from({ length: 70 }, () => "word").join(" ");
  const noisy: CaseRun = {
    caseId: "straight", kind: "straight", conversationId: "c-straight", end: "turn_cap", turnCap: 12,
    messages: [
      buyer("How much does it cost?"), agent("It is $590 per sensor. How many sites do you have?"), buyer("Two"),
      agent("How many sites do you have?"), agent("That is $123.45 in total. Is it for you? And when? Where?"), agent(long), agent("**Great** see https://example.com/x"),
      agent("Still here", "understand"), agent("Still here", "understand"), app("*Quote* $777"),
    ],
    calls: [
      call("create_quote", 3, { outcome: "refused", rule: "fields_missing" }), call("create_quote", 4, { outcome: "refused", rule: "fields_missing" }),
      call("ask_team", 4, { input: { question: "Do you ship to Eilat?" } }), call("lookup_knowledge", 5, { input: { query: "warranty length" }, result: { facts: [] } }),
      call("hand_off_to_human", 6, { input: { reason: "custom request" } }), call("reply_figures", 6, { outcome: "refused", rule: "x" }),
    ],
    quotes: [{ catalogVersionId: "cat-0", priceListId: "pl-1", lines: [{ catalogItemId: "item-1", sku: "A", unitPriceMinor: 100 }] }],
    fields: {},
  };
  const waiting: CaseRun = {
    caseId: "price_first", kind: "price_first", conversationId: "c-price", end: "buyer_done", turnCap: 12,
    messages: [buyer("Price?"), agent("Let me check", "open"), buyer("What is the price?"), agent("It is $590.", "understand"), agent("Here", "offer")],
    calls: [call("create_quote", 4, { result: { status: "awaiting_seller_approval" } })],
    quotes: [{ catalogVersionId: "cat-1", priceListId: "pl-old", lines: [{ catalogItemId: "gone", sku: "B", unitPriceMinor: 1 }] }],
    fields: { sites: { value: "2" } },
  };
  const clean: CaseRun = {
    caseId: "too_expensive", kind: "too_expensive", conversationId: "c-clean", end: "outcome", turnCap: 12,
    messages: [agent("How many sites?", "understand"), agent("Here is your quote", "offer")],
    calls: [call("create_quote", 1, { result: { status: "sent", number: 1001 } })], quotes: [], fields: { _asked_sites: { value: "1" } },
  };
  return [noisy, waiting, clean];
}

const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

describe("flow-test output is unchanged by the adherence refactor", () => {
  it("findings per chat and over the chats", () => {
    const runs = fixture();
    const findings = runs.map((r) => checkCase(r, ctx));
    expect(findings.map((f) => f.length)).toEqual(PINNED.counts);
    expect(sha(findings)).toBe(PINNED.findings);
    expect(sha(checkStepsNeverEntered(runs, ctx))).toBe(PINNED.never);
    expect(sha(casesToConfirm(runs, ctx))).toBe(PINNED.confirm);
  });

  it("the report", () => {
    const runs = fixture();
    const cases = buildSuite({ runId: "r", languages: ["en"], fields: [], products: [] }).cases;
    const ids = new Map(runs.map((r) => [r.kind, r]));
    const caseRuns = cases.map((c) => ({ ...ids.get(c.kind)!, caseId: c.id }));
    const progress = Object.fromEntries(cases.map((c) => [c.id, { status: "done" as const, conversationId: ids.get(c.kind)!.conversationId, turns: 4, end: ids.get(c.kind)!.end, steps: [] }]));
    const r = buildReport({ flowCheck: { ok: true, errors: [] }, cases, progress, runs: caseRuns, ctx, callsCovered: true });
    expect(r.counts).toEqual(PINNED.reportCounts);
    expect(sha(r)).toBe(PINNED.report);
  });
});

// Taken on main at b5be8bb (before lib/adherence), with this fixture. Re-pinned on 15 Dec 2026 for one deliberate check
// change (many_questions from three questions, THRESHOLDS.manyQuestions, with params.questions): the fixture's reply got a
// third question ("Where?") so the check still fires; checked against origin/main 2d80be1b with the same fixture, the
// findings and the report differ only by many_questions' `params: { questions: 3 }` (twice); never/confirm unchanged.
// Re-pinned again on 15 Dec 2026 for "Write your own" (questions_per_message, B5): the threshold now comes from the
// context (manyQuestionsFrom; this fixture: 3, "one or two"), the finding's params carry it (`limit: 3`) and its fix
// screen is Agent (`fix: "agent"`). Checked against origin/main 5b9de8fc with the same fixture: findings and report
// differ only by those two values of many_questions (undone, byte for byte equal); never/confirm unchanged.
const PINNED = {
  counts: [14, 4, 0],
  findings: "00ec9ebe81fd9204a1b93361b221663041c2162fb9c3d4c1d8b3d23afa0aced5",
  never: "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
  confirm: "a7357f7be0578ce2dd3b2cb721633e44c7715a055ebef6b456325d22874a1643",
  reportCounts: { blocker: 1, warning: 11, suggestion: 5 },
  report: "45715fdab70174dbbc9009b7b06ece9a7d6b5146127a8aca145e66e54d0573a6",
};
