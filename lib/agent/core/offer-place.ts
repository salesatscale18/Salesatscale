/**
 * Where the offer move of a "Too expensive" card saved before action moves existed (no `acts`) is placed when it is
 * shown (design three, 3.3: the card editor pre-places it for the company to check; the version compare shows that
 * place): the first move that names check_offer, else the first that names a discount (0-based), else null (the
 * editor then adds one last). check_offer first: the default card's value move says "No smaller step or discount".
 * Only a place to show: the agent reads such a card as before (lib/agent/core/plays.ts cardActs). Pure, and safe for
 * a client component (type imports only).
 */
import type { PlayCard } from "@/db/schema";

export function legacyOfferAt(card: Pick<PlayCard, "do">): number | null {
  const i = card.do.findIndex((m) => /check_offer/i.test(m));
  const j = i >= 0 ? i : card.do.findIndex((m) => /discount/i.test(m));
  return j < 0 ? null : j;
}
