/**
 * A step's content, from one place (steps manager WP3, groundwork for "the step is the unit", owner 14 Dec 2026): its
 * name and goal (the company's or the platform's), its questions (the playbook fields whose home is this step and the
 * step's extra questions) and its cards (the platform table lib/sales-core/step-cards.ts). The chat stage block
 * (lib/agent/v2/stage.ts), the stable prompt's "## Sales plays" fallback (lib/agent/v2/sale-cards.ts stageShowsPlay)
 * and the Conversation flow screen (lib/agent/flow-view.ts) read a step's cards and texts through here.
 *
 * Today's storage only: titles, goals and extra questions in `playbook.stages` (lib/sales-core/stages.ts), on/off in
 * `playbook.flow`, the fields playbook-wide, cards by step kind. Nothing new is read or stored. When a step can hold
 * its own card or a field gets a home step (design C2, C3), the change is local to `stepCards` and `stepFieldsOf`:
 * every reader already goes through them. Pure and total.
 *
 * What is NOT step content: the stage block's "Missing for the quote" line is the quote's gate (by the field's role,
 * printed in every step before the quote: lib/agent/v2/stage.ts missingLine), not the step's questions.
 */
import type { Playbook, PlayKey, PlaybookField } from "@/db/schema";
import { resolveSteps, type Flow, type FlowStep, type StepId, type StepKind } from "@/lib/sales-core/flow";
import { stepCardPlays } from "@/lib/sales-core/step-cards";
import { resolveStages } from "@/lib/sales-core/stages";
import { isOrderFormField } from "./playbook-parts";

/** What the resolver reads of a playbook. */
export type StepContentSource = Partial<Pick<Playbook, "fields" | "plays">> & { stages?: unknown };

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
    /** The chat fields whose home is this step (today: every chat field belongs to Understand). */
    fields: StepField[];
    /** The order-form fields (the Order form step only). */
    orderFields: { key: string; label: string }[];
  };
  /** The cards of this step, in print order (the platform table; whether the step is on is the reader's matter). */
  cards: StepCard[];
};

/** The cards of a step: today by its kind, from the platform table. `plays`: only to tell whether a card is the company's. */
export function stepCards(p: Pick<StepContentSource, "plays"> | null | undefined, step: Pick<FlowStep, "id" | "kind">): StepCard[] {
  return stepCardPlays(step.kind).map((key) => ({ key, own: !!p?.plays?.[key]?.own }));
}

/** Whether a step that is on in the flow carries this card (lib/agent/v2/sale-cards.ts stageShowsPlay). */
export function flowShowsCard(flow: Flow, key: PlayKey): boolean {
  return flow.steps.some((s) => s.on && stepCards(null, s).some((c) => c.key === key));
}

/** The fields whose home is a step of this kind: chat fields under Understand, order-form fields under Order form. */
function stepFieldsOf(fields: readonly PlaybookField[], kind: StepKind): Pick<StepContent["questions"], "fields" | "orderFields"> {
  const named = fields.filter((f) => f.label.trim());
  return {
    fields: kind === "understand"
      ? named.filter((f) => !isOrderFormField(f)).map((f) => ({ key: f.key, label: f.label.trim(), need: f.stage === "before_quote" ? "quote" as const : "pitch" as const }))
      : [],
    orderFields: kind === "order_form" ? named.filter((f) => isOrderFormField(f)).map((f) => ({ key: f.key, label: f.label.trim() })) : [],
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
    questions: { extra: [...(text?.questions ?? [])], ...stepFieldsOf(p.fields ?? [], step.kind) },
    cards: stepCards(p, step),
  };
}
