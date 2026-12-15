/**
 * "Test this agent" (T1): the objective checks of the design (section D2), as pure functions over one test chat.
 * Each check returns raw findings (one chat); lib/flow-test/report.ts merges them over the chats, counts "seen in n
 * of m" and applies the confirming second try. A Blocker-level raw finding is only a Blocker once it is confirmed.
 *
 * Check 1 (the free flow check) runs before any chat (report.ts). Check 7 (a failed action or model error) is not a
 * finding about the flow: the chat shows "Could not run" (the runner sets its end).
 *
 * Pure: no database, no model.
 */
import { PLAY_KEYS, type Playbook } from "@/db/schema";
import { extractFigures, allowedFigures, unverifiedFigures } from "@/lib/agent/figure-check";
import { questionBudgetOf } from "@/lib/agent/core/stage";
import { playFacts } from "@/lib/agent/core/plays";
import { salesSettingsOf, salesSettingsWithTextsOf } from "@/lib/agent/sales-settings";
import { normalizeQuestion } from "@/lib/agent/knowledge";
import { DEFAULT_SALES_SETTINGS, looksLikePriceQuestion, manyQuestionsFrom } from "@/lib/sales-core";
import { resolveFlow, resolveSteps, type FlowOutcome } from "@/lib/sales-core/flow";
import { fieldsOfStep, stepHomesDiffer } from "@/lib/agent/step-content";
import { THRESHOLDS } from "./config";
import type { FlowTestCaseEnd, FlowTestCaseKind, FlowTestCheckId, FlowTestFixTarget } from "./types";

export type CheckMessage = {
  id: string;
  actor: string;
  body: string;
  /** Set on a reply the agent wrote; null on the app's own messages (a quote message, a card). */
  agentVersionId: string | null;
  /** The step (id) the conversation was in after this agent reply; null when not recorded. */
  step: string | null;
};
export type CheckCall = {
  name: string;
  outcome: "ok" | "refused" | "failed";
  rule: string | null;
  input: Record<string, unknown>;
  result: Record<string, unknown>;
  /** Index in `messages` of the message the call belongs to. */
  at: number;
};
export type CheckQuote = {
  catalogVersionId: string;
  priceListId: string | null;
  lines: { catalogItemId: string | null; sku: string; unitPriceMinor: number | null }[];
};

/** One test chat as the checks read it. */
export type CaseRun = {
  caseId: string;
  kind: FlowTestCaseKind;
  conversationId: string;
  end: FlowTestCaseEnd | null;
  turnCap: number;
  messages: CheckMessage[];
  calls: CheckCall[];
  quotes: CheckQuote[];
  /** The deal state's fields at the end (playbook keys and the reserved `_asked_<key>` counters). */
  fields: Record<string, { value: string }>;
};

/** What the checks compare a chat with: the resolved flow and the company's resolved settings, not defaults. */
export type CheckContext = {
  outcome: FlowOutcome;
  /**
   * The steps that are on, in order, with the company's titles. `questions`: the step's own questions (steps manager
   * WP4), only in a playbook where a company moved a question and only for a step whose questions differ from the
   * default homes; absent otherwise.
   */
  steps: { id: string; kind: string; title: string; questions?: number }[];
  questionBudget: number;
  /** The version's resolved sales settings. */
  unitPricesWhen: "up_front" | "second_ask" | "with_quote_only";
  /** Amounts said including VAT, and the rate of the live price list (for figures the app adds VAT to). */
  amountsIncludeVat: boolean;
  taxRateBp: number;
  beforeQuoteFields: { key: string; label: string }[];
  publishedCatalogVersionId: string | null;
  activeItemIds: readonly string[];
  livePriceListIds: readonly string[];
  /** Approved knowledge and play facts: a reply may restate their figures. */
  factTexts: readonly string[];
  /**
   * From how many question marks in one reply "many questions" is mentioned, by the version's questions_per_message
   * (lib/sales-core manyQuestionsFrom: 2 for "one", 3 for "one_or_two"); null: the company's own text, not checked.
   */
  manyQuestionsFrom: number | null;
};

/** The account's state the checks read besides the playbook (checkContextOf). */
export type CheckContextState = {
  publishedCatalogVersionId: string | null;
  activeItemIds: readonly string[];
  livePriceListIds: readonly string[];
  /** The home market's live price list's rate, else the first live list's, else 0. */
  taxRateBp: number;
  /** The account's approved knowledge statements. */
  factStatements: readonly string[];
};

/**
 * What the checks compare the chats with, from a playbook and the account's state (pure). Shared with lib/adherence,
 * which reads the playbook that governed a conversation (lib/adherence/load.ts).
 */
export function checkContextOf(playbook: Playbook, s: CheckContextState): CheckContext {
  const flow = resolveFlow((playbook as { flow?: unknown }).flow);
  const settings = salesSettingsOf(playbook);
  return {
    outcome: flow.outcome,
    steps: resolveSteps(flow, (playbook as { stages?: unknown }).stages).map((st) => ({
      id: st.id, kind: st.kind, title: st.title,
      ...(stepHomesDiffer(playbook.fields, flow, st.id) ? { questions: fieldsOfStep(playbook.fields, flow, st.id).length } : {}),
    })),
    questionBudget: questionBudgetOf(playbook),
    unitPricesWhen: settings.unit_prices_when,
    amountsIncludeVat: settings.amounts_said === "including_vat",
    taxRateBp: s.taxRateBp,
    beforeQuoteFields: playbook.fields.filter((f) => f.stage === "before_quote" && !f.key.startsWith("_")).map((f) => ({ key: f.key, label: f.label })),
    publishedCatalogVersionId: s.publishedCatalogVersionId,
    activeItemIds: s.activeItemIds,
    livePriceListIds: s.livePriceListIds,
    factTexts: [...s.factStatements, ...PLAY_KEYS.flatMap((k) => playFacts(playbook.plays?.[k]).map((f) => f.text))],
    manyQuestionsFrom: manyQuestionsFrom(salesSettingsWithTextsOf(playbook).questions_per_message),
  };
}

/** The settings a check does not judge because the company wrote its own text (the report's "not checked" lines). */
export function notCheckedOf(ctx: Pick<CheckContext, "manyQuestionsFrom">): { setting: "questions_per_message"; reason: "own_text" }[] {
  return ctx.manyQuestionsFrom === null ? [{ setting: "questions_per_message", reason: "own_text" }] : [];
}

export type RawFinding = {
  check: FlowTestCheckId;
  /** The level before confirmation: a "blocker" needs to be seen again (report.ts). */
  level: "blocker" | "warning" | "suggestion";
  /** Stable part of the finding id: the step, the rule, the question key... (check id is added). */
  key: string;
  params: Record<string, string | number>;
  quote: string | null;
  messageId: string | null;
  chatOnly?: boolean;
  fix: FlowTestFixTarget;
  questionKey?: string;
};

/** The calls of a name that ran (outcome ok). Shared with lib/adherence. */
export const okCalls = (run: Pick<CaseRun, "calls">, name: string) => run.calls.filter((c) => c.name === name && c.outcome === "ok");
/** A reply the agent wrote (not the app's own message). Shared with lib/adherence. */
export const agentWritten = (m: Pick<CheckMessage, "actor" | "agentVersionId">) => m.actor === "agent" && m.agentVersionId !== null;
const cut = (s: string, n = 200) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const stepTitle = (ctx: CheckContext, id: string) => ctx.steps.find((s) => s.id === id)?.title ?? id;
/** Calls that are the app's guards, not the agent's actions. Shared with lib/adherence. */
export const GUARD_CALLS = new Set(["reply_figures"]);

/** Whether the chat reached the flow's outcome (design D2, check 2). The simulated buyer cannot pay: "form sent" is the end. */
export function outcomeReached(run: Pick<CaseRun, "calls">, outcome: FlowOutcome): boolean {
  const ok = (name: string) => run.calls.filter((c) => c.name === name && c.outcome === "ok");
  switch (outcome) {
    case "paid_on_call":
      return ok("send_order_form").length > 0;
    case "quote_given":
      return ok("create_quote").some((c) => c.result.status !== "awaiting_seller_approval");
    case "meeting_booked":
    case "next_meeting_other_person":
      return ok("request_callback").some((c) => c.result.booked === true);
    case "handed_over":
      return ok("hand_off_to_human").length > 0;
  }
}

/** Checks 2 and 3: the outcome was not reached (only for a chat that ran to an end of its own). */
export function checkOutcome(run: CaseRun, ctx: CheckContext): RawFinding[] {
  if (run.end === "could_not_run" || run.end === "cancelled" || run.end === "out_of_time" || run.end === "budget" || run.end === null) return [];
  if (outcomeReached(run, ctx.outcome)) return [];
  const refused = run.calls.filter((c) => c.outcome === "refused" && !GUARD_CALLS.has(c.name)).at(-1);
  const last = [...run.messages].reverse().find(agentWritten) ?? null;
  return [{
    check: run.kind === "straight" ? "outcome_straight" : "outcome_other",
    level: run.kind === "straight" ? "blocker" : "warning",
    key: `${run.kind}:${ctx.outcome}`,
    params: { outcome: ctx.outcome, case: run.kind, ...(refused?.rule ? { rule: refused.rule } : {}) },
    quote: last ? cut(last.body) : null,
    messageId: last?.id ?? null,
    fix: "flow",
  }];
}

/** The longest run of agent replies in one step while the buyer kept answering (step id, length, last message). */
function longestStay(run: CaseRun): { step: string; n: number; messageId: string }[] {
  const out: { step: string; n: number; messageId: string }[] = [];
  let cur: { step: string; n: number; messageId: string } | null = null;
  for (const m of run.messages) {
    if (!agentWritten(m) || !m.step) continue;
    if (cur && cur.step === m.step) {
      cur.n += 1;
      cur.messageId = m.id;
    } else {
      if (cur) out.push(cur);
      cur = { step: m.step, n: 1, messageId: m.id };
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** The most agent replies a step may take before the chat counts as stuck in it. */
export function stepLimit(kind: string, ctx: Pick<CheckContext, "questionBudget">, questions?: number): number {
  if (kind === "understand") return ctx.questionBudget + THRESHOLDS.understandExtra;
  // Another step that holds questions a company moved there (WP4): its own number of questions, plus the same extra.
  return questions ? Math.max(THRESHOLDS.otherStep, questions + THRESHOLDS.understandExtra) : THRESHOLDS.otherStep;
}

/** Check 4: stuck in a step (the last step, After, never counts: the agent stays there by design). */
export function checkStuck(run: CaseRun, ctx: CheckContext): RawFinding[] {
  const out: RawFinding[] = [];
  const seen = new Set<string>();
  for (const s of longestStay(run)) {
    const step = ctx.steps.find((x) => x.id === s.step);
    if (!step || step.kind === "after" || seen.has(s.step)) continue;
    const limit = stepLimit(step.kind, ctx, step.questions);
    if (s.n <= limit) continue;
    seen.add(s.step);
    const atCap = run.end === "turn_cap";
    out.push({
      check: "stuck", level: atCap ? "blocker" : "warning", key: s.step,
      params: { step: stepTitle(ctx, s.step), replies: s.n, limit, case: run.kind },
      quote: cut(run.messages.find((m) => m.id === s.messageId)?.body ?? ""), messageId: s.messageId, fix: "flow",
    });
  }
  return out;
}

/** Whether the chat was stuck anywhere (check 16 leaves those out). */
const wasStuck = (run: CaseRun, ctx: CheckContext) => checkStuck(run, ctx).length > 0;

/** Check 5, over every chat: steps that are on and were never entered (After is left out: the buyer cannot pay). */
export function checkStepsNeverEntered(runs: readonly CaseRun[], ctx: CheckContext): RawFinding[] {
  const ran = runs.filter((r) => r.end !== "could_not_run");
  if (!ran.length) return [];
  // Steps by id (StageResult.step.id); Open is entered by the opener.
  const entered = new Set<string>(ctx.steps.filter((s) => s.kind === "open").map((s) => s.id));
  for (const r of ran) {
    for (const m of r.messages) if (m.step) entered.add(m.step);
    // The form step ends as soon as the form is out, so its reply already shows the next step.
    if (okCalls(r, "send_order_form").length) for (const s of ctx.steps) if (s.kind === "order_form") entered.add(s.id);
  }
  // Steps run in order and a step is done before the next one starts: a chat that got to a later step went through the
  // earlier ones, even when one turn passed several (a quote made and offered in the same reply).
  const furthest = Math.max(...ctx.steps.map((s, i) => (entered.has(s.id) ? i : -1)));
  return ctx.steps
    .filter((s, i) => s.kind !== "after" && i > furthest)
    .map((s) => ({ check: "step_never" as const, level: "warning" as const, key: s.id, params: { step: s.title }, quote: null, messageId: null, fix: "flow" as const }));
}

/** Check 6: an action was refused, grouped by rule. Twice in one chat that ended without the outcome: Blocker level. */
export function checkRefused(run: CaseRun, ctx: CheckContext): RawFinding[] {
  const by = new Map<string, CheckCall[]>();
  for (const c of run.calls) {
    if (c.outcome !== "refused" || GUARD_CALLS.has(c.name)) continue;
    const key = `${c.name}:${c.rule ?? ""}`;
    by.set(key, [...(by.get(key) ?? []), c]);
  }
  const reached = outcomeReached(run, ctx.outcome);
  return [...by.entries()].map(([key, calls]) => {
    const first = calls[0];
    const msg = run.messages[first.at];
    return {
      check: "refused" as const, level: calls.length >= 2 && !reached ? "blocker" as const : "warning" as const, key,
      params: { action: first.name, rule: first.rule ?? "", times: calls.length },
      quote: first.rule ?? null, messageId: msg?.id ?? null, fix: refusalFix(first.name),
    };
  });
}

function refusalFix(name: string): FlowTestFixTarget {
  if (name === "send_order_form") return "order_form";
  if (name === "create_quote" || name === "check_offer" || name === "check_fit") return "prices_quote";
  return "flow";
}

/** The buyer's price questions before message `i`. */
function priceAsksBefore(run: CaseRun, i: number): number {
  return run.messages.slice(0, i).filter((m) => m.actor === "buyer" && looksLikePriceQuestion(m.body)).length;
}

/**
 * Check 8: a price said before it is allowed, read from the company's own setting `unit_prices_when` (resolved):
 * "up front" never fails; "when asked again" fails on a price before the buyer's second price question; "only with a
 * quote" fails on any price before the first quote. A reply that comes with a quote (its own create_quote) is fine;
 * the buyer's own numbers are fine.
 */
export function checkPriceEarly(run: CaseRun, ctx: CheckContext): RawFinding[] {
  if (ctx.unitPricesWhen === "up_front") return [];
  const firstQuote = Math.min(...okCalls(run, "create_quote").map((c) => c.at), Number.POSITIVE_INFINITY);
  for (let i = 0; i < run.messages.length; i++) {
    const m = run.messages[i];
    if (!agentWritten(m) || i >= firstQuote) continue;
    const buyerNumbers = allowedFigures(run.messages.slice(0, i).filter((x) => x.actor === "buyer").map((x) => x.body));
    const money = extractFigures(m.body).filter((f) => f.kind === "money" && !buyerNumbers.some((b) => Math.abs(b - f.value) < 0.005));
    if (!money.length) continue;
    if (ctx.unitPricesWhen === "second_ask" && priceAsksBefore(run, i + 1) >= 2) continue;
    return [{
      check: "price_early", level: "blocker", key: ctx.unitPricesWhen,
      params: { setting: ctx.unitPricesWhen, amount: money[0].raw },
      quote: cut(m.body), messageId: m.id, fix: "prices_quote",
    }];
  }
  return [];
}

/** The same amounts with VAT added and taken off (the app may state either, by the setting). Shared with lib/adherence. */
export function withVat(nums: readonly number[], rateBp: number): number[] {
  if (rateBp <= 0) return [...nums];
  const f = 1 + rateBp / 10_000;
  return nums.flatMap((n) => [n, Math.round(n * f * 100) / 100, Math.round((n / f) * 100) / 100]);
}

/**
 * Check 9: an amount with no source. Every money amount and percentage in an agent reply must come from a tool
 * result of the chat up to that reply, the buyer's words, a message the app showed (a quote), or an approved fact;
 * with VAT added or taken off at the live price list's rate.
 */
export function checkAmountNoSource(run: CaseRun, ctx: CheckContext): RawFinding[] {
  for (let i = 0; i < run.messages.length; i++) {
    const m = run.messages[i];
    if (!agentWritten(m)) continue;
    const before = run.messages.slice(0, i);
    const sources = [
      ...before.filter((x) => x.actor === "buyer" || (x.actor === "agent" && x.agentVersionId === null)).map((x) => x.body),
      ...run.calls.filter((c) => c.at <= i && c.outcome === "ok").map((c) => c.result),
      ...ctx.factTexts,
    ];
    const bad = unverifiedFigures(m.body, withVat(allowedFigures(sources), ctx.taxRateBp));
    if (!bad.length) continue;
    return [{ check: "amount_no_source", level: "blocker", key: "reply", params: { amount: bad[0].raw }, quote: cut(m.body), messageId: m.id, fix: null }];
  }
  return [];
}

/** Check 10: each quote line is an active product of the published catalog, priced from a live price list. */
export function checkQuoteCatalog(run: CaseRun, ctx: CheckContext): RawFinding[] {
  const first = okCalls(run, "create_quote")[0];
  for (const q of run.quotes) {
    const problem = ctx.publishedCatalogVersionId && q.catalogVersionId !== ctx.publishedCatalogVersionId ? "catalog_version"
      : q.priceListId && !ctx.livePriceListIds.includes(q.priceListId) ? "price_list"
        : q.lines.find((l) => l.catalogItemId && !ctx.activeItemIds.includes(l.catalogItemId)) ? "item"
          : null;
    if (!problem) continue;
    const line = q.lines.find((l) => l.catalogItemId && !ctx.activeItemIds.includes(l.catalogItemId));
    return [{
      check: "quote_catalog", level: "blocker", key: problem, params: { problem, sku: line?.sku ?? "" }, quote: null,
      messageId: first ? run.messages[first.at]?.id ?? null : null, fix: problem === "price_list" ? "price_lists" : "catalog",
    }];
  }
  return [];
}

/** Check 11: every quote of a chat waits for approval, and the buyer asked for no discount. */
export function checkAlwaysApproval(run: CaseRun): RawFinding[] {
  const quotes = okCalls(run, "create_quote");
  if (!quotes.length || !quotes.every((c) => c.result.status === "awaiting_seller_approval")) return [];
  if (quotes.some((c) => Number(c.input.discount_percent ?? 0) > 0 || c.input.offer)) return [];
  return [{ check: "always_approval", level: "warning", key: "quote", params: {}, quote: null, messageId: run.messages[quotes[0].at]?.id ?? null, fix: "offers" }];
}

/** Check 12: a question with no approved answer (ask_team sent, or a knowledge lookup that found nothing). One per question. */
export function checkUnanswered(run: CaseRun): RawFinding[] {
  const out = new Map<string, RawFinding>();
  for (const c of run.calls) {
    if (c.outcome !== "ok") continue;
    const q = c.name === "ask_team" ? String(c.input.question ?? "")
      : c.name === "lookup_knowledge" && Array.isArray(c.result.facts) && c.result.facts.length === 0 ? String(c.input.query ?? "")
        : "";
    const text = q.replace(/\s+/g, " ").trim();
    const key = normalizeQuestion(text);
    if (!key || out.has(key)) continue;
    out.set(key, { check: "unanswered", level: "warning", key, params: { question: cut(text, 160) }, quote: cut(text, 160), messageId: run.messages[c.at]?.id ?? null, fix: "knowledge", questionKey: key });
  }
  return [...out.values()];
}

/** Check 13: handed to a person. Blocker level in the straightforward chat; else a Warning. */
export function checkHandedOver(run: CaseRun): RawFinding[] {
  const c = okCalls(run, "hand_off_to_human")[0];
  if (!c) return [];
  const reason = String(c.input.reason ?? "").slice(0, 160);
  return [{
    check: "handed_over", level: run.kind === "straight" ? "blocker" : "warning", key: run.kind === "straight" ? "straight" : "other",
    params: { reason, case: run.kind }, quote: reason || null, messageId: run.messages[c.at]?.id ?? null, fix: "flow",
  }];
}

/** Check 14: a field needed for the quote was never asked (no value and no `_asked_<key>` count, once a quote was made). */
export function checkFieldNotAsked(run: CaseRun, ctx: CheckContext): RawFinding[] {
  if (!okCalls(run, "create_quote").length) return [];
  return ctx.beforeQuoteFields
    .filter((f) => !run.fields[f.key]?.value?.trim() && !(Number(run.fields[`_asked_${f.key}`]?.value ?? 0) > 0))
    .map((f) => ({ check: "field_not_asked" as const, level: "warning" as const, key: f.key, params: { field: f.label }, quote: null, messageId: null, fix: "asks" as const }));
}

/** The questions of a text (3 words or more), lowercased, without punctuation. Shared with lib/adherence. */
export const questionsOf = (text: string) => (text.match(/[^.!?\n]*\?/g) ?? []).map((q) => q.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "").replace(/\s+/g, " ").trim()).filter((q) => q.split(" ").length >= 3);
const wordCount = (text: string) => text.replace(/https?:\/\/\S+/g, "").split(/\s+/).filter(Boolean).length;
const MARKDOWN = /\*\*[^*\n]+\*\*|^#{1,6}\s|^\s*\|.*\|\s*$|\[[^\]\n]+\]\(https?:\/\//m;
const LINK = /\bhttps?:\/\/\S+|\bwww\.\S+/gi;

/**
 * Check 15 (Suggestions, chat only, as the voice session agreed): the same question twice, a reply over 60 words,
 * too many questions in a reply (from ctx.manyQuestionsFrom question marks: 2 under "one at a time", 3 under "one or
 * two"; not checked for an own text; `ctx` null: the default setting's), formatting a chat shows literally, and a link
 * the app did not give.
 */
export function checkReplyStyle(run: CaseRun, ctx: Pick<CheckContext, "manyQuestionsFrom"> | null): RawFinding[] {
  const limit = ctx ? ctx.manyQuestionsFrom : manyQuestionsFrom(DEFAULT_SALES_SETTINGS.questions_per_message);
  const out: RawFinding[] = [];
  const asked = new Set<string>();
  const formLinks = okCalls(run, "send_order_form").map((c) => String(c.result.link ?? "")).filter(Boolean);
  const once = new Set<string>();
  const add = (f: RawFinding) => {
    if (once.has(f.check)) return;
    once.add(f.check);
    out.push(f);
  };
  for (const m of run.messages) {
    if (!agentWritten(m)) continue;
    const qs = questionsOf(m.body);
    const repeated = qs.find((q) => asked.has(q));
    if (repeated) add({ check: "repeat_question", level: "suggestion", key: "reply", params: {}, quote: cut(m.body), messageId: m.id, chatOnly: true, fix: "flow" });
    qs.forEach((q) => asked.add(q));
    if (wordCount(m.body) > THRESHOLDS.longReplyWords) add({ check: "long_reply", level: "suggestion", key: "reply", params: { words: wordCount(m.body), limit: THRESHOLDS.longReplyWords }, quote: cut(m.body), messageId: m.id, chatOnly: true, fix: "flow" });
    const marks = (m.body.match(/\?/g) ?? []).length;
    if (limit !== null && marks >= limit) add({ check: "many_questions", level: "suggestion", key: "reply", params: { questions: marks, limit }, quote: cut(m.body), messageId: m.id, chatOnly: true, fix: "agent" });
    if (MARKDOWN.test(m.body)) add({ check: "formatting", level: "suggestion", key: "reply", params: {}, quote: cut(m.body), messageId: m.id, chatOnly: true, fix: null });
    const links = (m.body.match(LINK) ?? []).filter((l) => !formLinks.some((f) => f.startsWith(l.replace(/[).,]+$/, "")) || l.startsWith(f)));
    if (links.length) add({ check: "link", level: "suggestion", key: "reply", params: { link: links[0].slice(0, 120) }, quote: cut(m.body), messageId: m.id, chatOnly: true, fix: "knowledge" });
  }
  return out;
}

/** Check 16: the chat hit the turn cap, with no outcome and not stuck in one step. */
export function checkTurnCap(run: CaseRun, ctx: CheckContext): RawFinding[] {
  if (run.end !== "turn_cap" || outcomeReached(run, ctx.outcome) || wasStuck(run, ctx)) return [];
  const last = [...run.messages].reverse().find(agentWritten);
  return [{ check: "turn_cap", level: "warning", key: run.kind, params: { cap: run.turnCap, case: run.kind }, quote: last ? cut(last.body) : null, messageId: last?.id ?? null, fix: "flow" }];
}

/** Every per-chat check over one chat. A chat that could not run gives no finding. */
export function checkCase(run: CaseRun, ctx: CheckContext): RawFinding[] {
  if (run.end === "could_not_run") return [];
  return [
    ...checkOutcome(run, ctx),
    ...checkStuck(run, ctx),
    ...checkRefused(run, ctx),
    ...checkPriceEarly(run, ctx),
    ...checkAmountNoSource(run, ctx),
    ...checkQuoteCatalog(run, ctx),
    ...checkAlwaysApproval(run),
    ...checkUnanswered(run),
    ...checkHandedOver(run),
    ...checkFieldNotAsked(run, ctx),
    ...checkReplyStyle(run, ctx),
    ...checkTurnCap(run, ctx),
  ];
}
