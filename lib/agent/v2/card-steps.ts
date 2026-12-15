/**
 * V2 chat (lib/agent/v2/switch.ts): when each step of a default objection card fits, for the card that comes with the
 * save (lib/voice-guarded/objection-card.ts chatObjectionCard). The card gives the steps as options, each with when it
 * fits, instead of one "do now": the agent picks the one that fits what the buyer just said. One entry per step of
 * the default card (lib/agent/core/plays.ts DEFAULT_PLAYS, same order; tests pin the lengths). A seller's own card
 * has no entry: its steps come without one. Agent-facing text: listed in the before/after document for the owner.
 */
import type { Playbook, PlayKey } from "@/db/schema";
import { TOO_EXPENSIVE_VALUE_FIRST } from "@/lib/sales-core";
import { effectivePlay } from "../core/plays";

export const CARD_STEP_WHEN: Partial<Record<PlayKey, readonly string[]>> = {
  too_expensive: [
    "First reply, while it is not clear which kind of price concern it is.",
    "Once you know which kind it is, or when the buyer only repeats that it is too expensive.",
    "After an answer, to see whether the price is the only thing in the way.",
    "The buyer still objects after the value case, or asks for a discount or a smaller option, or names a trade. Needs a quote.",
    "The buyer needs more than check_offer returned.",
    "Nothing above settled it, or no answers are left.",
  ],
  existing_solution: [
    "First reply, when they name what they use today.",
    "They named a gap.",
    "They named no gap.",
    "They hesitate to replace what they have, and the seller allows a side-by-side start.",
    "Throughout.",
  ],
  competitor: [
    "First reply to the comparison.",
    "Once you know what matters most to them.",
    "Throughout.",
    "The difference that matters to them is the price.",
  ],
  proof: [
    "First reply to the doubt.",
    "Once you know what worries them.",
    "The proof alone did not settle it, and the seller has a small first step.",
    "After a proof or a smaller step.",
  ],
  need_to_think: [
    "First reply to the delay.",
    "What is behind it is the price, the fit or a doubt.",
    "Someone else decides.",
    "The decision feels big or risky, and approved terms allow a smaller or safer start.",
    "They still need time.",
    "Nothing settled it, and another person decides.",
  ],
  send_info: [
    "First reply to the request.",
    "Once you know what it must answer.",
    "They still want something to read or pass on.",
    "After the information.",
  ],
  not_now: [
    "First reply.",
    "They told you about a problem earlier. Once only.",
    "They are open to hearing from you later.",
    "They want no follow-up.",
  ],
  someone_else_decides: [
    "First reply.",
    "Once you know who decides and what matters to them.",
    "That person has questions, or should hear it first-hand.",
    "Before the conversation pauses.",
  ],
  tried_failed: [
    "First reply.",
    "Once you know what went wrong.",
    "The doubt remains, and the seller has a small first step or a guarantee.",
    "After an answer.",
  ],
  complicated: [
    "First reply.",
    "Once you know what worries them.",
    "The effort still worries them.",
    "After an answer.",
  ],
  locked_in: [
    "First reply.",
    "Once you know what they want to be able to do.",
    "The terms allow a smaller or shorter start.",
    "The terms do not give what they want.",
  ],
};

/**
 * The objection method, condensed (the old prompt's "### Objections" section, core/design.ts objectionMethod): it now
 * comes with the card, first, so it is read when an objection is handled and not before. Two texts (design three, O2,
 * owner-approved 15 Dec 2026), chosen by whose card it is: the platform's card (OBJECTION_METHOD), and a seller's own
 * card (OWN_CARD_METHOD), whose order is the seller's and sets no method order of its own. Both end on answers_left
 * (the seller's attempts per objection), not "no twice".
 */
export const OBJECTION_METHOD = "Acknowledge it in one short line, find what is really behind it, answer that from approved information, then check whether it is settled. Pick the step whose \"when\" fits what the buyer just said; a step already done is not repeated, nor an argument already used. The buyer leads: a buying signal ends the objection at once (go to the quote or the order form, without asking whether it is settled); a new objection replaces it; a question is answered first. When answers_left is 0, or the buyer sounds annoyed, go to after_last. Save it settled or dropped with update_deal_state when it ends.";
export const OWN_CARD_METHOD = "These are this seller's steps, in this seller's order: take the first one not yet taken, unless what the buyer just said clearly calls for a later one. A step already done is not repeated, nor an argument already used. A step marked action is done with that tool, never from memory. The buyer leads: a buying signal ends the objection at once (go to the quote or the order form, without asking whether it is settled); a new objection replaces it; a question is answered first. When answers_left is 0, or the buyer sounds annoyed, go to after_last. Save it settled or dropped with update_deal_state when it ends.";

/** A step of the chat card; `action` on an action move (the offer move: "check_offer"). */
type CardStep = { step: number; move: string; when: string | null; action?: string; done: boolean };

/**
 * The order a default card follows, from lib/sales-core: "Too expensive" (too_expensive_value_first), whose card comes
 * with the save, so the rule is read there and not up front. Null for a seller's own card (it replaces the order)
 * and for every other play.
 */
export function cardOrder(play: PlayKey | null | undefined, playbook: Playbook): string | null {
  return play === "too_expensive" && !effectivePlay(playbook, play).own ? TOO_EXPENSIVE_VALUE_FIRST.text : null;
}

/**
 * The chat card with the method first (OBJECTION_METHOD, or OWN_CARD_METHOD for a seller's own card: `own`), then the
 * card's order when it has one (cardOrder), (lib/voice-guarded/objection-card.ts chatObjectionCard builds the card).
 * The steps already taken leave `steps` for `taken` (number and move only, no "when"): on 29 Nov a taken step still
 * listed with a "when" that fitted was taken again (the same question twice). `steps` holds the steps still open, each
 * `{ step, move, when, action? }` (an action move: the tool that does it).
 */
export function withMethod<T extends { steps: CardStep[] }>(card: T, order: string | null = null, own = false) {
  const open = card.steps.filter((s) => !s.done).map(({ step, move, when, action }) => ({ step, move, when, ...(action ? { action } : {}) }));
  const taken = card.steps.filter((s) => s.done).map(({ step, move }) => ({ step, move }));
  // Same key order as the card, with `taken` right after `steps`.
  const entries = Object.entries(card).flatMap(([k, v]) => (k === "steps" ? [["steps", open], ["taken", taken]] : [[k, v]]));
  return { method: own ? OWN_CARD_METHOD : OBJECTION_METHOD, ...(order ? { order } : {}), ...(Object.fromEntries(entries) as Omit<T, "steps">), steps: open, taken };
}

/** Whether the chat card of `play` is the seller's own (the method text withMethod picks). */
export const isOwnCard = (play: PlayKey | null | undefined, playbook: Playbook): boolean => !!play && effectivePlay(playbook, play).own;

/** When step `n` (1-based) of a default card fits; null for a seller's own card or a step with no entry. */
export function stepWhen(play: PlayKey, n: number, own: boolean): string | null {
  if (own) return null;
  return CARD_STEP_WHEN[play]?.[n - 1] ?? null;
}
