/**
 * Which sale play's card belongs to which step kind: one platform table (steps manager WP3; owner, 11 to 14 Dec 2026:
 * a card reaches the agent at the step it belongs to, never up front). Read by the chat stage block, by the stable
 * prompt's fallback (a card whose step is off stays in "## Sales plays") and by the Conversation flow screen, through
 * lib/agent/step-content.ts `stepContent`.
 *
 * "Finding the real need" (`need`) belongs to Understand; "Fitting the solution" (`fit`) to Understand and Recommend.
 * Every other play is not tied to a step (at any time, with the save, or safety up front). The order within a kind is
 * the order the stage block prints them. A company does not move cards between steps (decision 5); a card stored on a
 * step comes later and is read by the resolver beside this table.
 *
 * Pure, channel-neutral data: play keys as the playbook stores them (db/schema.ts PLAY_KEYS), not imported here.
 */
import type { StepKind } from "./flow";

/** The play keys a step kind can carry today (a subset of db/schema.ts PLAY_KEYS). */
export type StepCardPlay = "need" | "fit";

/** The platform's cards per step kind, in print order. A kind not listed has none. */
export const STEP_CARD_PLAYS: { readonly [K in StepKind]?: readonly StepCardPlay[] } = Object.freeze({
  understand: Object.freeze(["need", "fit"] as const),
  recommend: Object.freeze(["fit"] as const),
});

/** The platform's cards of a step kind (none: empty). */
export function stepCardPlays(kind: StepKind): readonly StepCardPlay[] {
  return STEP_CARD_PLAYS[kind] ?? [];
}
