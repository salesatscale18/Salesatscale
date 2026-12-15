/**
 * Where an offer may be made (design three, 3.3; owner, 15 Dec 2026): a company handles each objection through its own
 * ordered list of moves, and one kind of move is the action "Make an offer". The card decides whether an offer may be
 * made, not the objection's name. The order is guidance for the agent, never enforced here: an open objection whose
 * card has an offer move opens check_offer at once, wherever that move sits. What stays fixed (lib/agent/tools.ts, not
 * here): the offer is one of the company's Offers within its limits, its amount comes from check_offer, above the limit
 * the seller approves, and a quote must exist.
 *
 * With the platform's default cards, and with any card saved before action moves existed (no `acts`), the answer is
 * exactly the one the play-name test gave ("too_expensive"): lib/agent/core/plays.ts cardActs. Pure.
 */
import type { Playbook, PlayKey } from "@/db/schema";
import { DEFAULT_PLAYS, effectivePlay } from "./plays";
import { OBJECTION_PLAYS } from "./objections";

/** The plays whose card can hold an offer move in the editor: the objection plays, but not the three safety plays. */
export const OFFER_MOVE_PLAYS: readonly PlayKey[] = OBJECTION_PLAYS.filter((k) => !["asks_for_person", "handoff", "no_answer"].includes(k));

/** Whether a play's card (the company's or the default) can hold an offer move (the editor and the save). */
export const offerMovePlay = (key: string): key is PlayKey => (OFFER_MOVE_PLAYS as readonly string[]).includes(key);

/** Whether this play's card, as the agent uses it, has an offer move (cardActs; an unknown play: no). */
export function cardHasOffer(playbook: Pick<Playbook, "plays">, play: string | null): boolean {
  if (play === null || !Object.prototype.hasOwnProperty.call(DEFAULT_PLAYS, play)) return false;
  return effectivePlay(playbook, play as PlayKey).offer;
}

/**
 * Whether an offer is open (pure). `open`: an objection still open (check_offer); `any`: any objection on record, open
 * or not (create_quote's discount without an offer id, "Rule C"). `cardMoves` (V2 chat turns only: ToolContext
 * chatOfferMoves): open when such an objection's card has an offer move. Without it (every call path, the old chat
 * path; Voice, 15 Dec 2026): the reading before offer moves, whatever the company saved: only a "too_expensive"
 * objection opens offers. A step's card with an offer move (design three, 3.4) comes with WP5 of the steps design.
 */
export function offerOpen(
  playbook: Pick<Playbook, "plays">,
  objections: readonly { play: string | null; status: string }[],
  which: "open" | "any",
  cardMoves: boolean,
): boolean {
  return objections.some((o) => (which === "any" || o.status === "open") && (cardMoves ? cardHasOffer(playbook, o.play) : o.play === "too_expensive"));
}
