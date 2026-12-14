/**
 * Conversation stage (P11): derived in code each turn from facts, never
 * decided by the model. Pure. The instruction block goes into the per-turn
 * context (lib/agent/prompt.ts) and into the update_deal_state result, so the
 * agent always reads which stage it is in and what that stage requires.
 *
 * The spec's stages map to six derived stages: Quote and Close go out in one
 * turn ("quote_close"); "order_form" is the turn that waits for the buyer's
 * yes to the close and then sends the link.
 */
import type { DealFieldValue, Playbook, PlaybookField, StoredObjection } from "@/db/schema";
import { ASKED_PREFIX, askedCount, isReservedFieldKey, priceAsked, recommendationConfirmed } from "./facts";
import { objectionTitle, openObjections } from "./objections";
import { currentStep, factsOf, pricesOpenFor } from "./flow-engine";
import { resolveFlow, resolveSteps, STEP_DEFAULTS, stepOn, type StepKind, type StepVariant } from "@/lib/sales-core/flow";
import { SALES_STAGES, type SalesStageId } from "@/lib/sales-core/stages";
import { defaultFieldStep, stepHomesDiffer, stepQuestionsAsked } from "../step-content";

/** The six stage ids (lib/sales-core/stages.ts SALES_STAGE_IDS). */
export type Stage = SalesStageId;

/**
 * For old readers of `StageResult.stage` only: the nearest of the six stages to a step kind (the six map to
 * themselves). No flow has a later kind yet.
 */
const NEAREST_STAGE: Record<Exclude<StepKind, Stage>, Stage> = {
  explore_needs: "understand",
  size_solution: "understand",
  qualify: "understand",
  present: "recommend",
  custom: "understand",
  next_step: "order_form",
  book_meeting: "order_form",
};
const nearestStage = (kind: StepKind): Stage => (Object.hasOwn(NEAREST_STAGE, kind) ? NEAREST_STAGE[kind as keyof typeof NEAREST_STAGE] : (kind as Stage));

/**
 * Questions before recommending (B2, 18 Nov): the seller's number
 * (`Playbook.questionBudget`), a maximum, not a target. Default 3, range 2 to 6.
 */
export const QUESTION_BUDGET = { min: 2, max: 6, default: 3 } as const;
/** Safety ceiling in code: after this many agent questions the stage moves to Recommend, whatever the setting. */
export const QUESTION_CEILING = 6;

/** The seller's question budget, within 2..6 (missing or invalid: 3), never above the ceiling. */
export function questionBudgetOf(p: Pick<Playbook, "questionBudget"> | null | undefined): number {
  const n = p?.questionBudget;
  const v = typeof n === "number" && Number.isInteger(n) ? Math.min(QUESTION_BUDGET.max, Math.max(QUESTION_BUDGET.min, n)) : QUESTION_BUDGET.default;
  return Math.min(v, QUESTION_CEILING);
}

/**
 * Questions the agent started: the sum of the reserved `_asked_<key>` counts
 * (recorded through update_deal_state `asked`, at most once per field per
 * turn). Answers to the buyer's own questions and extra detail are never
 * recorded as asked, so they never use the budget.
 */
export function agentQuestionsAsked(fields: Record<string, DealFieldValue> | null | undefined): number {
  let n = 0;
  for (const key of Object.keys(fields ?? {})) {
    if (key.startsWith(ASKED_PREFIX)) n += askedCount(fields, key.slice(ASKED_PREFIX.length));
  }
  return n;
}

/** The "Helps the pitch" rule (B2, 18 Nov): one text for the core design and the stage block. */
export const HELPS_THE_PITCH_RULE = "A question that helps the pitch is asked once, without insisting. If the buyer skips it, move on and do not ask it again in the next messages. You may come back to it once, later, only when it fits what the buyer is talking about, woven into your reply: never as a quiz, and never holding up the next step.";

export type StageFacts = {
  /** The lead's latest live quote: none, waiting for the seller's approval, or ready to send. */
  quote: "none" | "awaiting_approval" | "ready";
  /** The order form: none sent, sent for the current quote, or sent for an older quote ("outdated": the need changed). */
  orderForm: "none" | "sent" | "outdated";
  /** The buyer signed the order form (an order exists). */
  signed: boolean;
  /** The order is paid. */
  paid: boolean;
};

export const NO_STAGE_FACTS: StageFacts = { quote: "none", orderForm: "none", signed: false, paid: false };

export type StageInput = StageFacts & {
  /**
   * The version's playbook. `flow` (the stored conversation flow, read through resolveFlow) and `stages` (the
   * company's stage texts, read through resolveSteps) are read defensively: pass the playbook whole.
   */
  playbook: Pick<Playbook, "fields" | "outcomes" | "questionBudget"> & { flow?: unknown; stages?: unknown };
  fields: Record<string, DealFieldValue> | null | undefined;
  /** The deal's objections, either stored shape (lib/agent/core/objections.ts). */
  objections?: readonly StoredObjection[] | null;
  /**
   * Agent messages already in the conversation (the fixed opener counts): only what the agent wrote
   * (`writtenByAgent`), not the app's messages (quote and booking cards, follow-ups, continuation lines).
   */
  agentMessages: number;
  /**
   * Chat only (steps manager WP4): a step counts only its own questions (lib/agent/step-content.ts). Set by the chat
   * callers (the V2 stage block and turn, the chat trace, the Leads list); a call never sets it, so a call reads exactly
   * today's stage. With every question in its default home it changes nothing.
   */
  stepQuestions?: boolean;
};

/**
 * Understand's "questions before it moves on" (design C2): with `stepQuestions` and a question moved into or out of
 * the Understand step, only the asks of its own questions count (lib/agent/step-content.ts stepQuestionsAsked); else
 * the sum of every `_asked_` count (agentQuestionsAsked), today's number.
 */
export function stageQuestionsAsked(input: Pick<StageInput, "playbook" | "fields" | "stepQuestions">, budget: number): number {
  if (input.stepQuestions) {
    const flow = resolveFlow(input.playbook.flow);
    const home = defaultFieldStep(flow);
    if (home && stepHomesDiffer(input.playbook.fields, flow, home)) return stepQuestionsAsked(input.playbook.fields, flow, home, input.fields, budget);
  }
  return agentQuestionsAsked(input.fields);
}

/**
 * A message the agent itself wrote, for StageInput.agentMessages: its turn replies (chat and voice), its fixed
 * replies and the conversation's fixed opener all carry the agent version that wrote them. Messages the app writes
 * (quote, booking and continuation cards, follow-ups, a seller-approved quote's next step, the team's callback and
 * answer lines, a call's app lines) are stored as agent messages without one, so they do not move the stage.
 */
export const writtenByAgent = (m: { actor: string; agentVersionId: string | null }): boolean => m.actor === "agent" && m.agentVersionId !== null;

export type StageResult = {
  /**
   * The step the conversation is in: the truth for every reader. `id` and `kind` (the six built-in steps: both the
   * stage id), `number` (its place among the flow's steps that are on), `label` ("<number> <the company's title>",
   * e.g. "3 Suggest" for a renamed Recommend; the default: STAGE_TITLE). `variant` (lib/sales-core/flow.ts
   * StepVariant): which text variant of the step the block has, so a channel keys its wording on kind + variant
   * instead of matching sentences; absent for the usual texts (always, in the default flow).
   */
  step: { id: string; kind: StepKind; number: number; label: string; variant?: StepVariant };
  /**
   * Deprecated: one of the six stage ids, for old readers. For a later step kind, the nearest of the six. Do not read
   * it in new code: read `step`.
   */
  stage: Stage;
  /** An open objection pauses the stage: settle it, then return. */
  paused: boolean;
  /** Labels of the playbook fields a quote cannot be made without and that are still unknown. */
  missingForQuote: string[];
  pricesAllowed: boolean;
  /** The block for the per-turn context. */
  instruction: string;
};

/** "<number> <title>" of each default stage ("4 Quote and close"), from lib/sales-core/stages.ts SALES_STAGES, in their order. */
export const STAGE_TITLE: Record<Stage, string> = Object.fromEntries(SALES_STAGES.map((s) => [s.id, `${s.number} ${s.title}`])) as Record<Stage, string>;

/**
 * "<number> <the kind's default title>" of a step (StageResult.step): what a stage block's header shows before the
 * company's definitions are applied. A built-in step of the default flow: STAGE_TITLE. A later kind: its label.
 */
export function defaultLabelOf(step: StageResult["step"]): string {
  return Object.hasOwn(STEP_DEFAULTS, step.kind) && step.id === step.kind
    ? `${step.number} ${STEP_DEFAULTS[step.kind as Stage].title}`
    : step.label;
}

/** Before-quote playbook fields with no value yet (reserved keys never count). */
export function missingForQuote(playbook: Pick<Playbook, "fields">, fields: Record<string, DealFieldValue> | null | undefined) {
  return playbook.fields.filter((f) => f.stage === "before_quote" && !isReservedFieldKey(f.key) && !fields?.[f.key]?.value?.trim());
}

/** How often a field was asked, in words for the stage block. */
const timesText = (n: number) => (n === 1 ? "once" : n === 2 ? "twice" : `${n} times`);

/**
 * Questions asked and not answered yet, with what the field's role allows
 * next (decision 1, B2): needed for the quote = once more in other words, then
 * quote on a stated assumption; helps the pitch = not in the next messages,
 * at most once more later when it fits, then never again.
 */
export function askedNotAnswered(playbook: Pick<Playbook, "fields">, fields: Record<string, DealFieldValue> | null | undefined): string[] {
  return playbook.fields
    .filter((f) => f.stage !== "before_order_form" && !isReservedFieldKey(f.key) && !fields?.[f.key]?.value?.trim() && askedCount(fields, f.key) > 0)
    .map((f) => {
      const n = askedCount(fields, f.key);
      const next = f.stage === "optional"
        ? n === 1
          ? "helps the pitch: do not ask it in the next messages; you may come back to it once, later, only when it fits what the buyer is talking about, woven into your reply"
          : "helps the pitch: do not ask it again"
        : n === 1
          ? "needed for the quote: ask once more, in different words, just before the quote"
          : "needed for the quote: do not ask again; quote on a stated assumption";
      return `${f.label} (asked ${timesText(n)}; ${next})`;
    });
}

export function deriveStage(input: StageInput): StageResult {
  const missingFields = missingForQuote(input.playbook, input.fields);
  const missing = missingFields.map((f) => f.label);
  const quoted = input.quote !== "none";
  const confirmed = recommendationConfirmed(input.fields);
  const asked = priceAsked(input.fields);
  const open = openObjections(input.objections);
  // Only questions the agent started count (B2): the recorded asks, never agent messages,
  // so answering the buyer's own questions or giving extra detail uses no budget.
  const budget = questionBudgetOf(input.playbook);
  const questionsAsked = stageQuestionsAsked(input, budget);

  // The step is picked by data (flow engine): the version's flow (resolveFlow: the stored flow when it passes the flow
  // check, else DEFAULT_FLOW, today's cascade as conditions, lib/sales-core/flow.ts), read back to front by
  // currentStep. The step's number and label come from its place among the flow's steps that are on (resolveSteps);
  // the wording is keyed on its kind and variant. Prices follow the flow (pricesOpenFor: today's rule while Recommend
  // is the step before the quote).
  const flow = resolveFlow(input.playbook.flow);
  const facts = factsOf({
    quote: input.quote, orderForm: input.orderForm, signed: input.signed, paid: input.paid, agentMessages: input.agentMessages,
    questionsAsked, budget, missing, fields: input.fields,
  });
  const cur = currentStep(flow, facts);
  const allowed = pricesOpenFor(flow, facts, quoted);
  const steps = resolveSteps(flow, input.playbook.stages);
  const step = steps.find((s) => s.id === cur.id) ?? steps[0]!;
  const kind = step.kind;
  const variant = stepVariantOf(kind, { recommendOn: stepOn(flow, "recommend"), asked, confirmed, quote: input.quote });

  // The header: the step's number and the kind's default title (the default flow: STAGE_TITLE, byte for byte); a
  // company's title is applied by the channel afterwards (withStageDefinitions).
  const lines = [`## Stage now: ${step.defaultLabel}`, ...stageLines(kind, { ...input, missing, missingFields, confirmed, asked, questionsAsked, budget, variant })];
  if (kind === "open" || kind === "understand" || kind === "recommend" || (kind === "quote_close" && input.quote === "none")) {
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
  return {
    step: { id: step.id, kind, number: step.number, label: step.label, ...(variant ? { variant } : {}) },
    stage: nearestStage(kind), paused: open.length > 0, missingForQuote: missing, pricesAllowed: allowed, instruction: lines.join("\n"),
  };
}

/**
 * The step's text variant (StepVariant), from the flow and the facts. Never set in the default flow: Recommend is on,
 * and Quote and close with no quote is reached only on a confirmed recommendation or a price question.
 */
function stepVariantOf(kind: StepKind, f: { recommendOn: boolean; asked: boolean; confirmed: boolean; quote: StageFacts["quote"] }): StepVariant | undefined {
  if (kind === "understand" && !f.recommendOn && !f.asked) return "recommend_off";
  if (kind === "quote_close" && f.quote === "none" && !f.confirmed && !f.asked) return "questions_done";
  return undefined;
}

type Detail = StageInput & {
  missing: string[]; missingFields: PlaybookField[]; confirmed: boolean; asked: boolean; questionsAsked: number; budget: number; variant?: StepVariant;
};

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

/** The step's lines, keyed on its kind (the six built-in kinds; a later kind has no wording yet: no lines). */
function stageLines(kind: StepKind, d: Detail): string[] {
  const meetingOrHandOff = d.playbook.outcomes.meeting ? "offer a meeting" : "hand off to a person";
  switch (kind) {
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
      // Recommend off (W2): the questions lead to the quote.
      const noRecommend = d.variant === "recommend_off";
      return [
        `Do: react to the buyer's last answer, then ask one question that changes which products you recommend. You have ${left} question${left === 1 ? "" : "s"} left before ${noRecommend ? "the quote" : "you must recommend"}. Answering the buyer's own questions does not use them.`,
        `Ask the questions needed for the quote first. ${HELPS_THE_PITCH_RULE} Drop it when the buyer shows a buying signal. Record each question you start with update_deal_state asked.`,
        noRecommend
          ? "Moves on when: nothing is missing for a quote, or the questions are used up. Then go on to the quote."
          : "Moves on when: you know enough to recommend one set. If you already do, recommend now (stage 3) and ask nothing more.",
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
        // W3 (calls): reached with neither a confirmation nor a price question (the step before it is done).
        d.variant === "questions_done" ? "The questions are done."
          : d.confirmed ? "The buyer confirmed the recommendation." : "The buyer asked the price and nothing is missing for a quote.",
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
    default:
      return [];
  }
}
