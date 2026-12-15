/**
 * V2 chat (lib/agent/v2/switch.ts): the per-turn stage block. The stage itself is derived in code exactly as today
 * (lib/agent/core/stage.ts deriveStage); this block gives only the current step's detail, what is already done in the
 * conversation, and what is still missing. The stage prose of the old stable prompt (core/design.ts, stages 1-6) is
 * not in the V2 prompt: each step's detail is here, shown only while it applies. Pure. The same block goes into the
 * per-turn context and into update_deal_state's result (the stage as it is after the save).
 */
import type { DealFieldValue, Playbook, PlayKey } from "@/db/schema";
import { withStageDefinitions, type UnitPricesWhen } from "@/lib/sales-core";
import { askedCount, priceAsked, recommendationConfirmed } from "../core/facts";
import { objectionTitle, openObjections } from "../core/objections";
import { priceGateStep } from "../core/flow-engine";
import { resolveFlow, resolveSteps, stepOn, type Flow, type FlowStep, type StepId, type StepKind, type StepVariant } from "@/lib/sales-core/flow";
import { askedNotAnswered, defaultLabelOf, deriveStage, questionBudgetOf, stageQuestionsAsked, type StageInput } from "../core/stage";
import { salePlayLines } from "./sale-cards";
import { questionSteps, stepCards, stepContent, stepHomesDiffer, stepOpenQuestions } from "../step-content";
import { PRICES_ASKED_ONCE_LINE, pricesHeldByAsk } from "./price-ask";

/** What the conversation already did, read from the deal state, the facts and the booking card (lib/agent/v2/prompt.ts). */
export type DoneFlags = {
  recommendationGiven: boolean;
  /** The newest quote that counts ("Q-1074"), or null when none was made. */
  quote: string | null;
  /** An offer made on price (check_offer), with its id and how it stands; null when none. */
  offer: { id: string; outcome: string } | null;
  orderFormOffered: boolean;
  orderFormSent: boolean;
  bookingCard: boolean;
};

export const NO_DONE: DoneFlags = { recommendationGiven: false, quote: null, offer: null, orderFormOffered: false, orderFormSent: false, bookingCard: false };

/** Reserved deal-state keys (leading underscore: never a playbook field) for what the agent's reply did (V2 `done`). */
export const DONE_KEYS = { recommendation_given: "_done_recommendation_given", order_form_offered: "_done_order_form_offered" } as const;
export type DoneKey = keyof typeof DONE_KEYS;
export const DONE_VALUES = Object.keys(DONE_KEYS) as DoneKey[];

export const doneFlag = (fields: Record<string, DealFieldValue> | null | undefined, k: DoneKey) => fields?.[DONE_KEYS[k]]?.value === "yes";

type Stage = ReturnType<typeof deriveStage>["stage"];
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whether a V2 reply gave the recommendation, read from what happened (owner "go", 1 Dec 2026: the model's own
 * `done` mark is an extra signal, not the only one). The reply counts when the stage asked for the recommendation
 * (stage "recommend" when the turn started or after its tools ran), or when, before any price question, a reply in
 * stage "understand" names a catalog product (its SKU or its plain name): the 29 Nov test recommended there unmarked.
 */
export function replyGaveRecommendation(i: {
  stages: readonly Stage[]; text: string; priceAsked: boolean; catalog: readonly { sku: string; plainName?: string | null }[];
}): boolean {
  if (!i.text.trim()) return false;
  if (i.stages.includes("recommend")) return true;
  if (i.priceAsked || !i.stages.includes("understand")) return false;
  return i.catalog.some((c) => new RegExp(`(^|[^A-Za-z0-9-])${escapeRe(c.sku)}($|[^A-Za-z0-9-])`).test(i.text)
    || (!!c.plainName?.trim() && i.text.toLowerCase().includes(c.plainName.trim().toLowerCase())));
}

const yesNo = (b: boolean) => (b ? "yes" : "no");

/**
 * The "Already done" block: one line per fact the model must not redo or forget. `recommend` false (a flow with
 * Recommend off): no recommendation line, there is no recommendation to give.
 */
export function doneBlock(d: DoneFlags, opts: { recommend?: boolean } = {}): string {
  return [
    "## Already done",
    ...(opts.recommend === false ? [] : [`- Recommendation given: ${yesNo(d.recommendationGiven)}`]),
    `- Quote made: ${d.quote ? `yes (${d.quote})` : "no"}`,
    `- Price offer made: ${d.offer ? `yes (${d.offer.id}, ${d.offer.outcome})` : "no"}`,
    `- Order form offered: ${yesNo(d.orderFormOffered)}; sent: ${yesNo(d.orderFormSent)}`,
    `- Booking card in the chat: ${yesNo(d.bookingCard)}`,
  ].join("\n");
}

type Detail = StageInput & { missing: string[]; asked: boolean; questionsAsked: number; budget: number; done: DoneFlags; variant?: StepVariant };

/** The fields still missing for the quote, by how often each was asked: the state, with what each count allows. */
function missingLine(d: Detail): string {
  const of = (pick: (n: number) => boolean) => d.playbook.fields
    .filter((f) => d.missing.includes(f.label) && pick(askedCount(d.fields, f.key))).map((f) => f.label);
  // "If the buyer does not answer" (design 2C): a "Must have" field asked twice is its own group (M2).
  const must = new Set(d.playbook.fields.filter((f) => f.ifNoAnswer === "must_have").map((f) => f.label));
  const twice = of((n) => n >= 2);
  const assume = twice.filter((l) => !must.has(l));
  const mustHave = twice.filter((l) => must.has(l));
  const parts = [
    of((n) => n === 0).length ? `not asked yet: ${of((n) => n === 0).join(", ")}` : "",
    of((n) => n === 1).length ? `asked once (one more ask, in other words): ${of((n) => n === 1).join(", ")}` : "",
    assume.length ? `asked twice (quote with assumed, and say the assumption): ${assume.join(", ")}` : "",
    mustHave.length ? `asked twice, must have (no quote without it: say so plainly, then offer a call or hand over as this seller's rules say): ${mustHave.join(", ")}` : "",
  ].filter(Boolean);
  return `Missing for the quote: ${parts.join("; ")}.`;
}

/**
 * N1 (owner-approved wording, 14 Dec 2026): a step's own open questions, in a step whose questions differ from the
 * default homes (a company moved a question into or out of it; lib/agent/step-content.ts). Same group rules as
 * missingLine: an empty group is left out; nothing open: "nothing".
 */
function stepQuestionsLine(open: { notAsked: string[]; askedOnce: string[] }): string {
  const parts = [
    open.notAsked.length ? `not asked yet: ${open.notAsked.join(", ")}` : "",
    open.askedOnce.length ? `asked once (one more ask, in other words): ${open.askedOnce.join(", ")}` : "",
  ].filter(Boolean);
  return parts.length ? `To find out in this stage: ${parts.join("; ")}.` : "To find out in this stage: nothing.";
}

/**
 * W11 (owner-approved wording, 15 Dec 2026): a step's "helps the pitch" questions not asked yet, in a step whose
 * questions sit in their default homes (one that differs prints N1, stepQuestionsLine, which lists the same questions:
 * N1 wins). Asked once, a pitch question is done here and shows under "Asked and not answered". None open: no line.
 */
function pitchOpenLine(d: Detail, flow: Flow, stepId: StepId): string | null {
  const open = stepContent(d.playbook, flow, stepId)?.questions.fields
    .filter((f) => f.need === "pitch" && !d.fields?.[f.key]?.value?.trim() && askedCount(d.fields, f.key) === 0)
    .map((f) => f.label) ?? [];
  return open.length ? `Also open in this stage, helps the pitch (each at most once, never holding up the next step): ${open.join(", ")}.` : null;
}

/** The step's lines, keyed on its kind (the six built-in kinds; a later kind has no wording yet: no lines). */
function stepLines(d: Detail, kind: StepKind): string[] {
  const meetingOrHandOff = d.playbook.outcomes.meeting ? "offer a meeting" : "hand off to a person";
  switch (kind) {
    case "open":
      return [
        "This is your first message: who you are, a reaction to what the buyer wrote, and an easy question about how they handle it today. If they already asked for a price or a quote, record price_asked and take the price step its result gives (no easy question then).",
        "Moves on when: the buyer answers.",
      ];
    case "understand":
      if (d.asked) {
        return [
          "The buyer asked the price and the quote still needs something: take the price step (\"Price question\", or price_question and next in update_deal_state's result).",
          "Moves on when: nothing is missing for a quote. Then make the quote.",
        ];
      }
      if (d.variant === "recommend_off") {
        // W1: Recommend is off, so the questions lead to the quote.
        return [
          `Find what decides which products and how many. Questions left before the quote: ${Math.max(1, d.budget - d.questionsAsked)} (answering the buyer's own questions uses none). Fields needed for the quote come first.`,
          "Moves on when: nothing is missing for a quote, or the questions are used up.",
        ];
      }
      if (d.done.recommendationGiven) {
        return [
          "Your recommendation is in the chat; the buyer has not confirmed it yet. Do not repeat it: ask only what is still missing, or answer what they raised.",
          "Moves on when: the buyer confirms it, or nothing is missing for a quote.",
        ];
      }
      return [
        `Find what decides which products and how many. Questions left before you recommend: ${Math.max(1, d.budget - d.questionsAsked)} (answering the buyer's own questions uses none). Fields needed for the quote come first.`,
        "Moves on when: you know enough to recommend one set; if you already do, recommend now.",
      ];
    case "recommend":
      return [
        d.done.recommendationGiven
          ? "Your recommendation is in the chat; the buyer has not confirmed it yet. Do not repeat it: answer what they raised. If they say it does not fit, ask what does not fit and recommend once more; after a second no, " + meetingOrHandOff + "."
          : "Recommend one set in one message: what you understood, the smallest set that solves it (by plain names; a bigger option only if they ask), what it gives this buyer, and a check question. No prices or SKUs yet. Look the products up first (search_catalog). A quantity the buyer has not given: ask for it, or describe the set without a number.",
        "Moves on when: the buyer says it sounds right. Then, in the same turn: record recommendation_confirmed and make the quote.",
      ];
    case "quote_close":
      if (d.quote === "awaiting_approval") {
        return [
          "The quote waits for the seller's approval (a price you asked the team for). Its prices are not final; the order form cannot be sent yet. The app tells the buyer the team's decision; a decline shows under \"Price approval\".",
          "Moves on when: the team decides.",
        ];
      }
      return [
        d.missing.length
          ? `${quoteReason(d)}. Make the quote as soon as nothing is left to ask.`
          // Q6 (owner-approved wording, 15 Dec 2026).
          : `${quoteReason(d)}. Make the quote now (check_fit, then create_quote), in this turn. A quantity the buyer has not given: ask for it first.`,
        "Moves on when: the quote is in the chat.",
      ];
    case "order_form":
      if (!d.playbook.outcomes.orderForm) {
        return [
          `The quote is in the chat. This seller does not use the order form: when the buyer agrees, ${meetingOrHandOff}.`,
          "Moves on when: the buyer agrees.",
        ];
      }
      return [
        `The quote is in the chat${d.orderForm === "outdated" ? "; the order form sent before was for an earlier quote" : ""}. When the buyer agrees, send_order_form. A change of need: a new quote at once, no new recommendation.`,
        "Moves on when: the link is sent.",
      ];
    case "after":
      if (d.paid) return ["The order is paid. Answer questions; no new selling."];
      return [
        `${d.signed ? "The buyer signed the order form; payment is not confirmed yet." : "The order form is with the buyer."} Answer questions. When the buyer says they signed or paid, check_payment. The form collects the company and signer details. No new selling; a change of need: a new quote.`,
        "Moves on when: the order is paid, or the buyer ends the chat.",
      ];
    default:
      return [];
  }
}

/**
 * The sale plays whose seller lines this step prints (owner, 12 Dec 2026, cards on demand D; lib/agent/v2/sale-cards.ts
 * salePlayLines): the step's cards (lib/agent/step-content.ts stepCards: the platform table, Understand "Finding the
 * real need" and "Fitting the solution", Recommend "Fitting the solution"), printed in Understand only while the agent
 * is still asking (not once the price was asked or the recommendation given). A flow with Recommend off (Understand's
 * recommend_off variant) prints both while asking.
 */
function stageSalePlays(d: Detail, step: Pick<FlowStep, "id" | "kind">): PlayKey[] {
  if (step.kind === "understand" && (d.asked || (d.variant !== "recommend_off" && d.done.recommendationGiven))) return [];
  return stepCards(null, step).map((c) => c.key);
}

const recommendationText = (d: Detail) => (recommendationConfirmed(d.fields) ? "confirmed the recommendation" : "asked the price and nothing is missing for a quote");
/** Why the conversation is at the quote: W3 ("The questions are done") when reached with no confirmation and no price question. */
const quoteReason = (d: Detail) => (d.variant === "questions_done" ? "The questions are done" : `The buyer ${recommendationText(d)}`);

/** The price state line while prices are held back and Recommend is not the step before the quote (W4). */
export const PRICES_NOT_YET_FLOW_LINE = "Prices: not yet (lookups withhold them until the quote step or a price question).";

/** The price state line while unit_prices_when is with_quote_only and there is no quote: lookups show no prices. */
export const PRICES_WITH_QUOTE_LINE = "Prices: only with the quote (lookups show none before it is made).";

/**
 * The V2 stage block: the step now, its detail, what is done, what is missing, and the price state. `unitPricesWhen`:
 * the sales setting (absent: the default); with `with_quote_only` no price is shown before the quote
 * (lib/agent/tools.ts pricesOpen), and the price state says so. The company's stage definitions (the playbook's
 * `stages`, lib/sales-core/stages.ts) are applied last: a renamed title, an edited goal, extra questions; with none
 * the block is as before, byte for byte. A stored `skip` is ignored (resolveStages). `priceAsks` (V2 chat turns only):
 * the buyer's price questions counted by the app; with it, the price line follows the price step (pricesHeldByAsk).
 */
export function stageBlockV2(input: StageInput & { done: DoneFlags; unitPricesWhen?: UnitPricesWhen; hideCards?: ReadonlySet<PlayKey>; priceAsks?: number }): { block: string; missingForQuote: string[]; cards: PlayKey[] } {
  // Chat: a step counts only its own questions when a company moved one (lib/agent/step-content.ts; unchanged otherwise).
  const s = deriveStage({ ...input, stepQuestions: true });
  const asked = priceAsked(input.fields);
  const budget = questionBudgetOf(input.playbook);
  const questionsAsked = stageQuestionsAsked({ ...input, stepQuestions: true }, budget);
  const d: Detail = { ...input, missing: s.missingForQuote, asked, questionsAsked, budget, variant: s.step.variant };
  // The version's flow (deriveStage read it the same way): which steps are on, and the price gate's step.
  const flow = resolveFlow(input.playbook.flow);
  const recommendGates = priceGateStep(flow)?.kind === "recommend";
  // The header: the step's number and the kind's default title (the default flow: STAGE_TITLE, byte for byte); the
  // company's title is applied last (withStageDefinitions, below).
  const kind = s.step.kind;
  const lines = [`## Stage now: ${defaultLabelOf(s.step)}`, ...stepLines(d, kind)];
  // The seller's own card and facts for the sale plays of this step, right after its "Moves on when:" line, exactly as
  // the "## Sales plays" section printed them; none written: nothing (`hideCards`: already given in this turn).
  const cards: PlayKey[] = [];
  for (const k of stageSalePlays(d, s.step)) {
    const text = input.hideCards?.has(k) ? "" : salePlayLines(input.playbook as Pick<Playbook, "plays" | "callRole">, k);
    if (!text) continue;
    lines.push(text);
    cards.push(k);
  }
  // A step before the quote whose questions were moved (WP4): its own open questions (N1), not the quote's list, unless
  // the buyer asked the price (then the price step gathers what the quote needs: "Missing for the quote").
  const questionStep = !asked && questionSteps(flow).some((q) => q.id === s.step.id);
  const ownQuestions = questionStep && stepHomesDiffer(input.playbook.fields, flow, s.step.id);
  if (kind !== "order_form" && kind !== "after" && !(kind === "quote_close" && input.quote !== "none")) {
    if (ownQuestions) lines.push(stepQuestionsLine(stepOpenQuestions(input.playbook.fields, flow, s.step.id, input.fields)));
    else if (s.missingForQuote.length) lines.push(missingLine(d));
    else lines.push("Missing for the quote: nothing.");
    // W11: the step's open "helps the pitch" questions, where N1 is not printed (the same condition, homes unchanged).
    const pitch = questionStep && !ownQuestions ? pitchOpenLine(d, flow, s.step.id) : null;
    if (pitch) lines.push(pitch);
    const unanswered = askedNotAnswered(input.playbook, input.fields);
    if (unanswered.length) lines.push(`Asked and not answered: ${unanswered.join("; ")}.`);
  }
  if (input.unitPricesWhen === "with_quote_only" && input.quote === "none") lines.push(PRICES_WITH_QUOTE_LINE);
  else {
    // V2 chat (`priceAsks`, the app's count): a price question alone opens prices only with the price step (P1, 14 Dec 2026).
    const held = input.priceAsks !== undefined && s.pricesAllowed && pricesHeldByAsk({ ...input, stepQuestions: true }, input.priceAsks, input.unitPricesWhen);
    lines.push(held ? PRICES_ASKED_ONCE_LINE : s.pricesAllowed ? "Prices: allowed (from the tools)."
      : recommendGates ? "Prices: not yet (lookups withhold them until the buyer confirms or asks the price)." : PRICES_NOT_YET_FLOW_LINE);
  }
  const open = openObjections(input.objections);
  if (open.length) lines.push(`Open objection: ${open.map((o) => `${objectionTitle(o)}${o.words ? ` ("${o.words}")` : ""}`).join("; ")}. The stage waits until it is settled or dropped.`);
  lines.push(doneBlock(input.done, { recommend: stepOn(flow, "recommend") }));
  // The company's stage texts, applied through the flow's steps (numbered by position: a header "3 Quote and close"
  // in a flow with Recommend off is the Quote step). For the default flow: resolveStages' six, the same bytes.
  const steps = resolveSteps(flow, (input.playbook as { stages?: unknown }).stages);
  return { block: withStageDefinitions(lines.join("\n"), steps), missingForQuote: s.missingForQuote, cards };
}
