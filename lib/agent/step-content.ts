/**
 * A step's content, from one place (steps manager WP3, groundwork for "the step is the unit", owner 14 Dec 2026): its
 * name and goal (the company's or the platform's), its questions (the playbook fields whose home is this step and the
 * step's extra questions) and its cards (the platform table lib/sales-core/step-cards.ts). The chat stage block
 * (lib/agent/v2/stage.ts), the stable prompt's "## Sales plays" fallback (lib/agent/v2/sale-cards.ts stageShowsPlay)
 * and the Conversation flow screen (lib/agent/flow-view.ts) read a step's cards and texts through here.
 *
 * Storage: titles, goals and extra questions in `playbook.stages` (lib/sales-core/stages.ts), on/off in
 * `playbook.flow`, the fields playbook-wide, cards by step kind. A field's home step (steps manager WP4, design C2:
 * "a question belongs to a step") is `PlaybookField.step`, read ONLY through `fieldStepOf` here: absent (every
 * playbook stored before WP4), or a step that is not a step before the quote, is the default home (Understand), so
 * every resolved value is today's. Pure and total.
 *
 * Chat first (owner, 14 Dec 2026): what a call reads never depends on a field's home. The channel-neutral stage
 * (lib/agent/core/stage.ts deriveStage) reads the per-step count only when a chat caller asks for it (`stepQuestions`),
 * and the stage line N1 is printed only by the chat stage block (lib/agent/v2/stage.ts).
 *
 * What is NOT step content: the stage block's "Missing for the quote" line is the quote's gate (by the field's role,
 * printed in every step before the quote: lib/agent/v2/stage.ts missingLine), not the step's questions.
 */
import type { DealFieldValue, Playbook, PlayKey, PlaybookField } from "@/db/schema";
import { resolveSteps, type Flow, type FlowStep, type StepId, type StepKind } from "@/lib/sales-core/flow";
import { stepCardPlays } from "@/lib/sales-core/step-cards";
import { resolveStages } from "@/lib/sales-core/stages";
import { isOrderFormField } from "./playbook-parts";
import { askedCount, isReservedFieldKey } from "./core/facts";
import { pricePresentationOf } from "./quote-presentation";

/** What the resolver reads of a playbook. */
export type StepContentSource = Partial<Pick<Playbook, "fields" | "plays">> & { stages?: unknown; quotePresentation?: unknown };

/** A card the agent gets at a step: the play, and whether the company wrote its own card for it. */
export type StepCard = { key: PlayKey; own: boolean };

/** A playbook field whose home is this step, with what its answer is for (quote: before_quote; pitch: optional). */
export type StepField = { key: string; label: string; need: "quote" | "pitch" };

export type StepContent = {
  id: StepId;
  kind: StepKind;
  /** On in the flow. A step that is off keeps its content; the agent gets none of it. */
  on: boolean;
  /** Its place among the steps that are on, 1.. (null: off). */
  number: number | null;
  /** The company's title, or the kind's platform title (`ownTitle` false). */
  title: string;
  ownTitle: boolean;
  /** The company's goal, or the kind's platform goal (`ownGoal` false). */
  goal: string;
  ownGoal: boolean;
  questions: {
    /** The step's extra questions (the company's; none by default). */
    extra: string[];
    /** The chat fields whose home is this step (fieldStepOf; by default every chat field belongs to Understand). */
    fields: StepField[];
    /** The order-form fields (the Order form step only). */
    orderFields: { key: string; label: string }[];
  };
  /** The cards of this step, in print order (the platform table; whether the step is on is the reader's matter). */
  cards: StepCard[];
  /**
   * The Quote step only: how the agent presents the price (owner, 15 Dec 2026, design 2A), the company's text
   * (`own`) or the platform default. Stored as `quotePresentation.guidance` (lib/agent/quote-presentation.ts).
   */
  presentation?: { text: string; own: boolean };
};

/** The cards of a step: today by its kind, from the platform table. `plays`: only to tell whether a card is the company's. */
export function stepCards(p: Pick<StepContentSource, "plays"> | null | undefined, step: Pick<FlowStep, "id" | "kind">): StepCard[] {
  return stepCardPlays(step.kind).map((key) => ({ key, own: !!p?.plays?.[key]?.own }));
}

/** Whether a step that is on in the flow carries this card (lib/agent/v2/sale-cards.ts stageShowsPlay). */
export function flowShowsCard(flow: Flow, key: PlayKey): boolean {
  return flow.steps.some((s) => s.on && stepCards(null, s).some((c) => c.key === key));
}

// ---------------------------------------------------------------------------
// A question's home step (WP4)
// ---------------------------------------------------------------------------

/**
 * The steps a question may live in: the steps of the flow before its Quote step (on or off), in flow order. The
 * built-in flow: Open, Understand, Recommend. A flow with no Quote step: every step before the Order form, else all.
 */
export function questionSteps(flow: Flow): FlowStep[] {
  const steps = [...flow.steps];
  const quote = steps.findIndex((s) => s.kind === "quote_close");
  const form = steps.findIndex((s) => s.kind === "order_form");
  const end = quote >= 0 ? quote : form >= 0 ? form : steps.length;
  return steps.slice(0, end);
}

/** The default home of a chat question: the flow's Understand step (on or off), else its first question step. */
export function defaultFieldStep(flow: Flow): StepId | null {
  const qs = questionSteps(flow);
  return (qs.find((s) => s.kind === "understand") ?? qs[0])?.id ?? null;
}

/** A field asked in the conversation (not an order-form field, not a reserved key) with a name. */
const isChatField = (f: PlaybookField) => !isOrderFormField(f) && !isReservedFieldKey(f.key) && !!f.label.trim();

/** A stored home that names a question step of this flow, or null (absent, or not such a step: the default home). */
function storedHome(f: PlaybookField, flow: Flow): StepId | null {
  const s = (f as { step?: unknown }).step;
  if (typeof s !== "string" || !s) return null;
  return questionSteps(flow).some((q) => q.id === s) ? s : null;
}

/**
 * The step a field belongs to (design C2): an order-form field, the Order form step (never asked in the
 * conversation); a stored home that is a question step of the flow, that step; else the default home (Understand).
 * Null only for a flow with no such step.
 */
export function fieldStepOf(f: PlaybookField, flow: Flow): StepId | null {
  if (isOrderFormField(f)) return flow.steps.find((s) => s.kind === "order_form")?.id ?? null;
  return storedHome(f, flow) ?? defaultFieldStep(flow);
}

/** The chat fields that live somewhere other than their default home (a company moved them). */
export function movedFields(fields: readonly PlaybookField[], flow: Flow): PlaybookField[] {
  const def = defaultFieldStep(flow);
  return fields.filter((f) => isChatField(f) && storedHome(f, flow) !== null && storedHome(f, flow) !== def);
}

/**
 * Whether a step's questions differ from the default homes: a field was moved into it or out of it. False for every
 * step of a playbook where every question sits in its default home (then every model-facing text is today's).
 */
export function stepHomesDiffer(fields: readonly PlaybookField[], flow: Flow, stepId: StepId): boolean {
  const def = defaultFieldStep(flow);
  return movedFields(fields, flow).some((f) => storedHome(f, flow) === stepId || def === stepId);
}

/** The chat fields whose home is this step, in the playbook's order. */
export function fieldsOfStep(fields: readonly PlaybookField[], flow: Flow, stepId: StepId): PlaybookField[] {
  return fields.filter((f) => isChatField(f) && fieldStepOf(f, flow) === stepId);
}

/**
 * A step's open questions (N1): its fields with no value yet, by how often they were asked. Needed for the quote:
 * not asked yet, or asked once (one more ask); helps the pitch: only while not asked yet (asked once, it is done).
 * Labels in the playbook's order.
 */
export function stepOpenQuestions(
  fields: readonly PlaybookField[], flow: Flow, stepId: StepId, deal: Record<string, DealFieldValue> | null | undefined,
): { notAsked: string[]; askedOnce: string[] } {
  const open = fieldsOfStep(fields, flow, stepId).filter((f) => !deal?.[f.key]?.value?.trim());
  return {
    notAsked: open.filter((f) => askedCount(deal, f.key) === 0).map((f) => f.label),
    askedOnce: open.filter((f) => f.stage === "before_quote" && askedCount(deal, f.key) === 1).map((f) => f.label),
  };
}

/**
 * The questions a step has asked (its "questions before it moves on", design C2): the `_asked_` counts of its own
 * fields only. When nothing of the step is open any more (every own question answered or used up), the step's number
 * is reached: `budget` (or the count, when higher), so a step never waits for questions it does not have.
 */
export function stepQuestionsAsked(
  fields: readonly PlaybookField[], flow: Flow, stepId: StepId, deal: Record<string, DealFieldValue> | null | undefined, budget: number,
): number {
  const n = fieldsOfStep(fields, flow, stepId).reduce((sum, f) => sum + askedCount(deal, f.key), 0);
  const open = stepOpenQuestions(fields, flow, stepId, deal);
  return open.notAsked.length || open.askedOnce.length ? n : Math.max(n, budget);
}

/** A flow check note about a question (never an error): what happens to it, by its role, when its step is off. */
export type QuestionNote = { step: StepId; key: string; label: string; kind: "quote_at_quote" | "pitch_not_asked" };

/**
 * The flow check's notes about questions (design B and C2): a question needed for the quote whose step is off is
 * asked by the Quote step; one that helps the pitch in a step that is off is not asked. With no Quote step that is on,
 * a question needed for the quote is not asked either (pitch note). In field order.
 */
export function questionNotes(fields: readonly PlaybookField[], flow: Flow): QuestionNote[] {
  const quoteOn = flow.steps.some((s) => s.kind === "quote_close" && s.on);
  const out: QuestionNote[] = [];
  for (const f of fields) {
    if (!isChatField(f)) continue;
    const home = fieldStepOf(f, flow);
    const step = flow.steps.find((s) => s.id === home);
    if (!step || step.on) continue;
    const quote = f.stage === "before_quote" && quoteOn;
    out.push({ step: step.id, key: f.key, label: f.label.trim(), kind: quote ? "quote_at_quote" : "pitch_not_asked" });
  }
  return out;
}

/** The fields whose home is this step: its chat fields, and the order-form fields under the Order form step. */
function stepFieldsOf(fields: readonly PlaybookField[], flow: Flow, step: Pick<FlowStep, "id" | "kind">): Pick<StepContent["questions"], "fields" | "orderFields"> {
  const named = fields.filter((f) => f.label.trim());
  return {
    fields: named.filter((f) => !isOrderFormField(f) && fieldStepOf(f, flow) === step.id)
      .map((f) => ({ key: f.key, label: f.label.trim(), need: f.stage === "before_quote" ? "quote" as const : "pitch" as const })),
    orderFields: step.kind === "order_form" ? named.filter((f) => isOrderFormField(f)).map((f) => ({ key: f.key, label: f.label.trim() })) : [],
  };
}

/**
 * One step's content (`flow`: the version's flow, resolveFlow of `playbook.flow`; it keeps the steps that are off).
 * Null when the flow has no such step. Titles and goals: for a step that is on, `resolveSteps` (the stage block's own
 * texts); for a step that is off, `resolveStages` (the company's texts stay stored while it is off).
 */
export function stepContent(p: StepContentSource, flow: Flow, stepId: StepId): StepContent | null {
  const step = flow.steps.find((s) => s.id === stepId);
  if (!step) return null;
  const resolved = step.on ? resolveSteps(flow, p.stages).find((r) => r.id === stepId) : undefined;
  const on = step.on && !!resolved;
  const text = resolved ?? resolveStages(p.stages).find((r) => r.id === stepId);
  return {
    id: step.id, kind: step.kind, on, number: on ? resolved!.number : null,
    title: text?.title ?? String(step.id), ownTitle: !!text?.overridden.title,
    goal: text?.goal ?? "", ownGoal: !!text?.overridden.goal,
    questions: { extra: [...(text?.questions ?? [])], ...stepFieldsOf(p.fields ?? [], flow, step) },
    cards: stepCards(p, step),
    ...(step.kind === "quote_close" ? { presentation: presentationOf(p) } : {}),
  };
}

function presentationOf(p: StepContentSource): { text: string; own: boolean } {
  const { how, own } = pricePresentationOf(p);
  return { text: how, own };
}
