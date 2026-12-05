/**
 * Flow engine phase 1 (design C14a): deriveStage picks the stage through the flow interpreter over DEFAULT_FLOW, and
 * the WHOLE result (stage, paused, missingForQuote, pricesAllowed, the instruction text) is the same as today's.
 *
 * `legacyDeriveStage` below is a private, verbatim copy of deriveStage as it was before the flow engine (origin/main
 * 2efaef0, lib/agent/core/stage.ts: the cascade, the stage titles and the stage block's wording), compared with the
 * real deriveStage over the full input grid: paid, signed, orderForm x3, quote x3, confirmed, price asked, missing
 * 0/1/2, agentMessages 0..3, questionsAsked 0..7, budget 2..6, an open objection on/off (138,240 cases). Each case
 * also varies, deterministically, the playbook's outcomes and how the asks are spread over the fields.
 *
 * Phase 2, push 1: the result also carries `step` (id, kind, number, label). Over the same grid it is the stage itself:
 * kind and id equal the stage, number 1..6, label STAGE_TITLE; a renamed stage changes only the label.
 * Push 2b: resolveFlow reads `playbook.flow`; the standard flow stored explicitly gives the same result as nothing.
 * Pure; no model, no database.
 */
import { describe, expect, it } from "vitest";
import type { DealFieldValue, Playbook, PlaybookField, StoredObjection } from "@/db/schema";
import { askedCount, priceAsked, pricesAllowed, recommendationConfirmed } from "@/lib/agent/core/facts";
import { objectionTitle, openObjections } from "@/lib/agent/core/objections";
import {
  agentQuestionsAsked, askedNotAnswered, deriveStage, HELPS_THE_PITCH_RULE, missingForQuote, QUESTION_CEILING, questionBudgetOf, STAGE_TITLE,
  type StageInput, type StageResult as StageResultNow,
} from "@/lib/agent/core/stage";
import { SALES_STAGE_IDS } from "@/lib/sales-core";

/** The result as it was before `step` (phase 2, push 1): what the reference below returns. */
type StageResult = Omit<StageResultNow, "step">;

// ---- Private copy of today's deriveStage (do not edit: it is the reference) ----

type LegacyStage = "open" | "understand" | "recommend" | "quote_close" | "order_form" | "after";

const LEGACY_STAGE_TITLE: Record<LegacyStage, string> = {
  open: "1 Open",
  understand: "2 Understand",
  recommend: "3 Recommend",
  quote_close: "4 Quote and close",
  order_form: "5 Order form",
  after: "6 After",
};

function legacyDeriveStage(input: StageInput): StageResult {
  const missingFields = missingForQuote(input.playbook, input.fields);
  const missing = missingFields.map((f) => f.label);
  const quoted = input.quote !== "none";
  const allowed = pricesAllowed(input.fields, quoted);
  const confirmed = recommendationConfirmed(input.fields);
  const asked = priceAsked(input.fields);
  const open = openObjections(input.objections);
  // Only questions the agent started count (B2): the recorded asks, never agent messages,
  // so answering the buyer's own questions or giving extra detail uses no budget.
  const questionsAsked = agentQuestionsAsked(input.fields);
  const budget = questionBudgetOf(input.playbook);

  let stage: LegacyStage;
  if (input.paid || input.signed || input.orderForm === "sent") stage = "after";
  else if (input.quote === "ready") stage = "order_form";
  else if (input.quote === "awaiting_approval" || confirmed) stage = "quote_close";
  // A price question skips the check question of stage 3 once nothing is missing for a quote.
  else if (asked && missing.length === 0) stage = "quote_close";
  else if (input.agentMessages === 0) stage = "open";
  // The safety ceiling: whatever the setting and even after a price question.
  else if (questionsAsked >= QUESTION_CEILING) stage = "recommend";
  else if (asked) stage = "understand";
  // Nothing missing: recommend after the first exchange. Else at the seller's number.
  else if (missing.length === 0 ? questionsAsked >= 1 || input.agentMessages >= 2 : questionsAsked >= budget) stage = "recommend";
  else stage = "understand";

  const lines = [`## Stage now: ${LEGACY_STAGE_TITLE[stage]}`, ...stageLines(stage, { ...input, missing, missingFields, confirmed, asked, questionsAsked, budget })];
  if (stage === "open" || stage === "understand" || stage === "recommend" || (stage === "quote_close" && input.quote === "none")) {
    lines.push(`Still missing for a quote: ${missing.length ? missing.join(", ") : "nothing"}.`);
    const unanswered = askedNotAnswered(input.playbook, input.fields);
    if (unanswered.length) lines.push(`Asked and not answered: ${unanswered.join("; ")}.`);
  }
  lines.push(allowed
    ? "Prices: allowed. Take every number from the tools."
    : "Prices: not yet. State no price and no total. If the buyer asks the price, call update_deal_state with price_asked true, then answer with a number or range from search_catalog.");
  if (open.length) {
    const named = open.map((o) => (o.play ? `${objectionTitle(o)}${o.words ? `: "${o.words}"` : ""}` : objectionTitle(o))).join("; ");
    lines.push(`Paused: the buyer has an open objection (${named}). Take the next step of its card not yet used, unless the buyer moved on: a buying signal ends it at once. Record it with update_deal_state objection (settled or dropped when it ends), then return to the stage.`);
  }
  return { stage, paused: open.length > 0, missingForQuote: missing, pricesAllowed: allowed, instruction: lines.join("\n") };
}

type Detail = StageInput & { missing: string[]; missingFields: PlaybookField[]; confirmed: boolean; asked: boolean; questionsAsked: number; budget: number };

/** What to do about the fields still missing for the quote, by how often each was asked. */
function missingForQuoteLine(d: Detail): string {
  const by = (pick: (n: number) => boolean) => d.missingFields.filter((f) => pick(askedCount(d.fields, f.key))).map((f) => f.label);
  const first = by((n) => n === 0);
  const again = by((n) => n === 1);
  const assume = by((n) => n >= 2);
  const parts = [
    first.length ? `ask for ${first.join(", ")} in one short question` : "",
    again.length ? `ask once more for ${again.join(", ")}, in different words` : "",
    assume.length ? `quote on an assumption for ${assume.join(", ")} (create_quote with assumed) and say it in the close, e.g. "I've quoted for <the value you assumed>; tell me if that's different"` : "",
  ].filter(Boolean);
  return `Do: ${parts.join("; then ")}. As soon as nothing is left to ask, call create_quote. Never hold the quote back for a question the buyer skipped twice.`;
}

function stageLines(stage: LegacyStage, d: Detail): string[] {
  const meetingOrHandOff = d.playbook.outcomes.meeting ? "offer a meeting" : "hand off to a person";
  switch (stage) {
    case "open":
      return [
        "Do: this is your first message. Say who you are in a few words, react to what the buyer wrote, and ask one easy question about their situation today.",
        "If the buyer already asked for a price or a quote, skip the easy question: call update_deal_state with price_asked true and ask only what the quote cannot be made without.",
        "Moves on when: the buyer answers.",
      ];
    case "understand": {
      if (d.asked) {
        return [
          "The buyer asked the price, so skip ahead.",
          "Do: answer the price now with a number or range from search_catalog, say in a few words what it depends on, then ask only what the quote cannot be made without. Drop every question that only helps the pitch.",
          "Moves on when: nothing is missing for a quote. Then make the quote.",
        ];
      }
      const left = Math.max(1, d.budget - d.questionsAsked);
      return [
        `Do: react to the buyer's last answer, then ask one question that changes which products you recommend. You have ${left} question${left === 1 ? "" : "s"} left before you must recommend. Answering the buyer's own questions does not use them.`,
        `Ask the questions needed for the quote first. ${HELPS_THE_PITCH_RULE} Drop it when the buyer shows a buying signal. Record each question you start with update_deal_state asked.`,
        "Moves on when: you know enough to recommend one set. If you already do, recommend now (stage 3) and ask nothing more.",
      ];
    }
    case "recommend":
      return [
        "Do: recommend one set now, in one message with four parts: what you understood, the set in plain words, what it gives this buyer, a check question. No prices, no SKUs. Look the products up first (search_catalog). Do not state a quantity the buyer has not given: ask for it, or describe the set without a number.",
        ...(d.missing.length ? ["If something is still missing for a quote, ask for it only after the buyer confirms, in one short question."] : []),
        `If the buyer says it does not fit: ask what does not fit and recommend once more. After a second no, ${meetingOrHandOff}.`,
        "Moves on when: the buyer says it sounds right. Then, in the same turn: call update_deal_state with recommendation_confirmed true, and go on to the quote.",
      ];
    case "quote_close":
      if (d.quote === "awaiting_approval") {
        return [
          "The quote waits for the seller's approval: you asked the team for that price.",
          "Do: tell the buyer once that you have asked the team to approve that price, then keep going: answer questions and handle anything else they raise. Do not send the order form and do not present the totals as final.",
          "Moves on when: the team decides. The app tells the buyer either way; a decline shows under \"Price approval\".",
        ];
      }
      return [
        d.confirmed ? "The buyer confirmed the recommendation." : "The buyer asked the price and nothing is missing for a quote.",
        d.missing.length
          ? missingForQuoteLine(d)
          : "Do: call create_quote now (check_fit first). Do not ask whether to prepare a quote. If you do not yet know which items or how many, ask that one question first.",
        "With the quote, close in the same message: a short lead-in, then offer to send the order form now, with the delivery phrase from the result.",
        "Moves on when: the quote is sent.",
      ];
    case "order_form":
      if (!d.playbook.outcomes.orderForm) {
        return [
          "The quote is with the buyer. This seller does not use the order form.",
          `Do: answer questions about the quote. When the buyer agrees, ${meetingOrHandOff}.`,
          "If the buyer changes what they need: make a new quote at once. Do not recommend again.",
          "Moves on when: the buyer agrees.",
        ];
      }
      return [
        d.orderForm === "outdated"
          ? "The buyer has a new quote; the order form sent before was for the old one."
          : "The quote is with the buyer.",
        'Do: if the buyer agrees ("yes", "ok", "send it"), call send_order_form at once and send the link with one line on what to do there: fill in company details, sign and pay. Do not ask for company or signer details in chat.',
        "If the buyer has a question or an objection: answer it, then ask the close again. If you have not asked the close yet, ask it now.",
        "If the buyer changes what they need: make a new quote at once. Do not recommend again.",
        "Moves on when: the link is sent.",
      ];
    case "after":
      if (d.paid) {
        return [
          "The order is paid.",
          "Do: thank the buyer once and answer questions. No new selling.",
        ];
      }
      return [
        d.signed ? "The buyer signed the order form; payment is not confirmed yet." : "The order form is with the buyer.",
        'Do: answer questions in one or two sentences. When the buyer says they signed or paid, call check_payment and tell them what it shows. To a short "ok" or "thanks", reply once that you will confirm here when the order goes through, then stay quiet.',
        "Do not ask for details the form collects. Do not sell more.",
        "If the buyer changes what they need: make a new quote and close again. Do not recommend again.",
        "Moves on when: the order is paid, or the buyer ends the chat.",
      ];
  }
}

// ---- The grid ----

const val = (value: string): DealFieldValue => ({ value, provenance: "buyer", updatedAt: "2026-12-01T00:00:00Z" });

const FIELDS: PlaybookField[] = [
  { key: "sites", label: "Number of sites", stage: "before_quote" },
  { key: "users", label: "Users", stage: "before_quote" },
  { key: "today", label: "Current tool", stage: "optional" },
  { key: "company", label: "Company name", stage: "before_order_form" },
];
const OUTCOMES: Playbook["outcomes"][] = [
  { orderForm: true, bankTransfer: false, meeting: false },
  { orderForm: false, bankTransfer: false, meeting: true },
  { orderForm: false, bankTransfer: true, meeting: false },
];
const OBJECTION: StoredObjection = { play: "too_expensive", words: "too pricey", steps: [1], status: "open", attempts: 1 };
const SETTLED: StoredObjection = { play: "competitor", words: "we use X", steps: [1, 2], status: "settled", attempts: 1 };

/** The asks spread over the fields, three ways (the field keys of FIELDS, plus an unknown key). */
function asks(q: number, spread: number): Record<string, number> {
  if (q === 0) return {};
  if (spread === 0) return { sites: q };
  if (spread === 1) return { sites: Math.min(q, 2), users: Math.min(Math.max(q - 2, 0), 2), today: Math.max(q - 4, 0) };
  return { users: Math.min(q, 1), today: Math.min(Math.max(q - 1, 0), 2), gone: Math.max(q - 3, 0) };
}

function* grid(): Generator<StageInput> {
  let i = 0;
  const B = [false, true];
  for (const paid of B) for (const signed of B)
  for (const orderForm of ["none", "sent", "outdated"] as const) for (const quote of ["none", "awaiting_approval", "ready"] as const)
  for (const confirmed of B) for (const asked of B)
  for (const missing of [0, 1, 2]) for (let agentMessages = 0; agentMessages <= 3; agentMessages++)
  for (let questionsAsked = 0; questionsAsked <= 7; questionsAsked++) for (let budget = 2; budget <= 6; budget++)
  for (const objection of B) {
    const fields: Record<string, DealFieldValue> = {};
    // missing 0: both before-quote fields known; 1: users unknown; 2: both unknown (blank counts as unknown).
    if (missing < 2) fields.sites = val("3");
    if (missing === 1) fields.users = val("  ");
    if (missing === 0) fields.users = val("12");
    if (i % 2) fields.today = val("spreadsheets");
    for (const [k, n] of Object.entries(asks(questionsAsked, i % 3))) if (n > 0) fields[`_asked_${k}`] = val(String(n));
    if (confirmed) fields._recommendation_confirmed = val(i % 5 ? "yes" : " Yes ");
    if (asked) fields._price_asked = val("yes");
    yield {
      paid, signed, orderForm, quote,
      playbook: { fields: FIELDS, outcomes: OUTCOMES[i % 3], questionBudget: budget },
      fields,
      objections: objection ? (i % 2 ? [SETTLED, OBJECTION] : [OBJECTION]) : (i % 4 ? [SETTLED] : null),
      agentMessages,
    };
    i++;
  }
}

describe("deriveStage through the flow engine equals today's cascade (C14a)", () => {
  it("the whole StageResult over the full grid", () => {
    let n = 0;
    let firstDiff: { input: StageInput; legacy: StageResult; now: StageResultNow } | null = null;
    const stages = new Map<string, number>();
    const asked = new Set<number>();
    const missing = new Set<number>();
    const order = ["open", "understand", "recommend", "quote_close", "order_form", "after"];
    for (const input of grid()) {
      const legacy = legacyDeriveStage(input);
      const now = deriveStage(input);
      n++;
      stages.set(legacy.stage, (stages.get(legacy.stage) ?? 0) + 1);
      asked.add(agentQuestionsAsked(input.fields));
      missing.add(missingForQuote(input.playbook, input.fields).length);
      const same = now.stage === legacy.stage && now.paused === legacy.paused && now.pricesAllowed === legacy.pricesAllowed
        && now.instruction === legacy.instruction && now.missingForQuote.join("\u0000") === legacy.missingForQuote.join("\u0000")
        && Object.keys(now).length === 6
        // The step (phase 2, push 1): the stage itself for the default flow.
        && Object.keys(now.step).length === 4 && now.step.kind === legacy.stage && now.step.id === legacy.stage
        && now.step.number === order.indexOf(legacy.stage) + 1 && now.step.label === STAGE_TITLE[legacy.stage];
      if (!same && !firstDiff) firstDiff = { input, legacy, now };
    }
    expect(firstDiff).toBeNull();
    expect(n).toBe(2 * 2 * 3 * 3 * 2 * 2 * 3 * 4 * 8 * 5 * 2);
    // The axes are what they say, and every stage is reached.
    expect([...asked].sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect([...missing].sort()).toEqual([0, 1, 2]);
    expect([...stages.keys()].sort()).toEqual(["after", "open", "order_form", "quote_close", "recommend", "understand"]);
  });

  it("a renamed stage changes the step's label only: the instruction is the same", () => {
    let n = 0;
    for (const input of grid()) {
      if (n++ % 97) continue;
      const renamed = { ...input, playbook: { ...input.playbook, stages: { recommend: { title: "Suggest" } } } };
      const now = deriveStage(input);
      const r = deriveStage(renamed);
      expect(r.instruction).toBe(now.instruction);
      expect(r.stage).toBe(now.stage);
      expect(r.step).toEqual(now.stage === "recommend" ? { ...now.step, label: "3 Suggest" } : now.step);
    }
    const atRecommend = deriveStage({
      quote: "none", orderForm: "none", signed: false, paid: false, agentMessages: 2, objections: null,
      playbook: { fields: [], outcomes: OUTCOMES[0]!, questionBudget: 3, stages: { recommend: { title: "Suggest" } } }, fields: {},
    });
    expect(atRecommend.step).toEqual({ id: "recommend", kind: "recommend", number: 3, label: "3 Suggest" });
    expect(atRecommend.instruction.startsWith("## Stage now: 3 Recommend\n")).toBe(true);
  });
});

describe("a stored flow equal to the standard one (push 2b: resolveFlow reads playbook.flow)", () => {
  /** The standard flow stored explicitly, three ways: the bare list, every default spelled out, and with the question budget as Understand's number. */
  const EXPLICIT: unknown[] = [
    { v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id })) },
    {
      v: 1, outcome: "paid_on_call",
      steps: SALES_STAGE_IDS.map((id) => ({
        id, kind: id, on: true,
        ...(id === "understand" ? { params: { questionsWhenNothingMissing: 1, exchangesWhenNothingMissing: 2, afterQuestions: "budget", factsKnown: true, ceiling: 6 } } : {}),
        ...(id === "recommend" ? { params: { buyerConfirmed: true } } : {}),
        ...(id === "quote_close" ? { params: { enterOnPriceAsked: true } } : {}),
      })),
    },
    { v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...(id === "understand" ? { params: { afterQuestions: 4 } } : {}) })) },
  ];

  it("storing the default flow explicitly equals storing nothing: the whole StageResult over the full grid", () => {
    let n = 0;
    let firstDiff: { input: StageInput; flow: unknown } | null = null;
    for (const input of grid()) {
      const none = JSON.stringify(deriveStage(input));
      for (const flow of EXPLICIT) {
        n++;
        if (JSON.stringify(deriveStage({ ...input, playbook: { ...input.playbook, flow } })) !== none && !firstDiff) firstDiff = { input, flow };
      }
    }
    expect(firstDiff).toBeNull();
    expect(n).toBe(2 * 2 * 3 * 3 * 2 * 2 * 3 * 4 * 8 * 5 * 2 * EXPLICIT.length);
  });
});
