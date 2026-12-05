/**
 * The steps of a call's conversation flow, as the voice side reads them (flow engine, phase 2). Pure; imports only
 * lib/sales-core, so the light stage-wording modules (lib/voice-guarded/lean-stage.ts, quote-flow.ts) can use it.
 *
 * - The call's steps: `resolveSteps(resolveFlow(playbook.flow), playbook.stages)` (lib/sales-core/flow.ts), read
 *   defensively, resolved once when the call loads (lib/voice/engine.ts `Loaded.steps`). For the default flow they are
 *   resolveStages' six, item for item, plus `kind`.
 * - Which step a stage block is for: the step's KIND, never its title. Where the engine has derived the stage it passes
 *   `StageResult.step.kind`; where only the block's TEXT is at hand (update_deal_state's own `stage`, the instructions'
 *   stage block), the header's number ("## Stage now: <n> …", the step's place among the steps that are on) is mapped
 *   through the call's steps.
 * - Sentences that name a stage NUMBER (lib/agent/core/stage.ts and the core design write them for the default flow)
 *   are rewritten from the call's steps (`withStepNumbers`): the default flow's text stays as it is.
 * - A step's text variant (StageResult.step.variant, push 2b: `recommend_off`, `questions_done`) needs no key of its
 *   own on a call: deriveStage writes the variant's call wording itself (Understand: "…left before the quote…",
 *   "Moves on when: … Then go on to the quote."; Quote and close: "The questions are done."), and the call's swaps,
 *   keyed on the kind, apply to it as to the usual text (tests/unit/voice-flow-variants.test.ts). With W2 the
 *   Understand block of a flow without Recommend no longer says "recommend now (stage 3)", so withStepNumbers'
 *   Recommend-off rewrite of it is a fallback only.
 */
import { DEFAULT_FLOW, resolveFlow, resolveSteps, type ResolvedStep, type StepKind } from "@/lib/sales-core/flow";
import { SALES_STAGE_IDS } from "@/lib/sales-core/stages";

/** A call's steps: the flow's steps that are on, numbered by position, with their texts (resolveSteps). */
export type CallSteps = readonly ResolvedStep[];

/** The default flow's steps with the default texts: what a stage block is read against when no steps are given. */
export const DEFAULT_CALL_STEPS: CallSteps = Object.freeze(resolveSteps(DEFAULT_FLOW, undefined));

/**
 * The steps of a version's playbook (its `flow`, read through resolveFlow, and its `stages`), read defensively: the
 * playbook type may not declare them, and junk gives the defaults (resolveFlow and resolveSteps are total).
 */
export function callStepsOf(playbook: unknown): ResolvedStep[] {
  let flow: unknown;
  let stages: unknown;
  try {
    flow = (playbook as { flow?: unknown } | null)?.flow;
    stages = (playbook as { stages?: unknown } | null)?.stages;
  } catch {
    flow = undefined;
    stages = undefined;
  }
  return resolveSteps(resolveFlow(flow), stages);
}

/** Whether the steps are the default flow's six, in order and numbered 1..6 (texts may be the company's). */
export function defaultNumbering(steps: CallSteps): boolean {
  return steps.length === SALES_STAGE_IDS.length && steps.every((s, i) => s.kind === SALES_STAGE_IDS[i] && s.id === s.kind && s.number === i + 1);
}

/** A short line for the call's log: "default", or the steps that are on, in order, by id. */
export function stepsSummary(steps: CallSteps): string {
  return defaultNumbering(steps) ? "default" : steps.map((s) => s.id).join(",");
}

const HEADER_AT_START = /^## Stage now: (\d+) /;
const HEADER_ANYWHERE = /^## Stage now: (\d+) /m;

/**
 * The step a text's "## Stage now: <n> …" header is for, by its number (the step's place among the steps that are on);
 * null when there is no header or no step has that number. `anchored`: the header must start the text (a tool result's
 * block); otherwise the first header line anywhere (instructions).
 */
export function stepOfHeader(text: string, steps: CallSteps = DEFAULT_CALL_STEPS, anchored = false): ResolvedStep | null {
  const m = (anchored ? HEADER_AT_START : HEADER_ANYWHERE).exec(text);
  if (!m) return null;
  const n = Number(m[1]);
  return steps.find((s) => s.number === n) ?? null;
}

/**
 * What a call's stage wording knows of the block it words: the step's kind when the engine derived it
 * (StageResult.step.kind), and the call's steps (to read a block's header when the kind is not given). Both absent:
 * the header read against the default flow.
 */
export type StepAt = { readonly kind?: StepKind | null; readonly steps?: CallSteps };

/** The kind of the step a stage block is for: the given kind, else its header's number through the steps; null: none. */
export function blockKind(text: string, at: StepAt = {}, anchored = false): StepKind | null {
  return at.kind ?? stepOfHeader(text, at.steps ?? DEFAULT_CALL_STEPS, anchored)?.kind ?? null;
}

/**
 * The step kinds the call has title-specific wording for (lib/voice-guarded/quote-flow.ts, stage-hints.ts). A kind not
 * listed (explore_needs, size_solution, qualify, present, book_meeting, next_step, custom) gets no title-specific swap:
 * its block passes through with only the generic call swaps (sentence swaps that apply wherever their sentence is).
 */
export const CALL_WORDED_KINDS: readonly StepKind[] = ["understand", "recommend", "quote_close", "order_form"];

/** A step's label as the call shows it ("4 Quote and close"; the company's title with the step's number). */
export function stepLabelOf(steps: CallSteps, step: { readonly id: string; readonly label: string }): string {
  return steps.find((s) => s.id === step.id)?.label ?? step.label;
}

/**
 * The sentences on a call that name a stage NUMBER of the default flow (each found in the code, Dec 2026). Their
 * rewrite for another flow is `withStepNumbers`.
 * - lib/agent/core/stage.ts stageLines, the Understand block: "If you already do, recommend now (stage 3) and ask
 *   nothing more." (every call: the instructions' stage block and the tool results' `stage`).
 * - lib/agent/core/design.ts core design, via lib/voice-classic/voice-block.ts (CORE_DESIGN_VOICE) and
 *   lib/agent/core/voice.ts: "…only the recommendation (stage 3) has 4, one per part." and "…if something is unclear,
 *   ask it in stage 2 first." (the guarded, not lean, instructions only: a non-default flow runs lean,
 *   lib/voice/settings.ts voiceRunsFlows).
 */
export const STAGE_NUMBER_SENTENCES = {
  recommendNow: "recommend now (stage 3)",
  recommendationHasFour: "the recommendation (stage 3) has 4",
  askInUnderstand: "ask it in stage 2 first.",
} as const;

const NAMES_A_STAGE = /\bstage \d/;

/**
 * A text on a call (instructions, a tool result's stage) with each sentence that names a stage number pointing at the
 * call's steps: Recommend's and Understand's current numbers; a step that is off is not named (Recommend off: "go on to
 * the next step now", naming the step after the block's own, by number and title). The default flow (defaultNumbering):
 * `text` itself, byte for byte. Pure.
 */
export function withStepNumbers(text: string, steps: CallSteps): string {
  if (defaultNumbering(steps) || !NAMES_A_STAGE.test(text)) return text;
  const S = STAGE_NUMBER_SENTENCES;
  const of = (kind: StepKind) => steps.find((s) => s.kind === kind);
  const recommend = of("recommend");
  const understand = of("understand");
  let out = text;
  if (out.includes(S.recommendNow)) {
    let to = recommend ? `recommend now (stage ${recommend.number})` : "go on to the next step now";
    if (!recommend) {
      // The step after the block's own (the Understand block's: the step its "Moves on when" leads to).
      const here = stepOfHeader(out, steps) ?? understand ?? null;
      const next = here ? steps[steps.indexOf(here) + 1] : undefined;
      if (next) to = `go on to the next step now (stage ${next.number}, ${next.title})`;
    }
    out = out.split(S.recommendNow).join(to);
  }
  if (out.includes(S.recommendationHasFour)) out = out.split(S.recommendationHasFour).join(recommend ? `the recommendation (stage ${recommend.number}) has 4` : "the recommendation has 4");
  if (out.includes(S.askInUnderstand)) out = out.split(S.askInUnderstand).join(understand ? `ask it in stage ${understand.number} first.` : "ask it first.");
  return out;
}
