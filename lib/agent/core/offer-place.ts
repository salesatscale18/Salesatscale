/**
 * Where the offer move of a "Too expensive" card saved before action moves existed (no `acts`) is placed when it is
 * shown (design three, 3.3: the card editor pre-places it for the company to check; the version compare shows that
 * place): the first move that names check_offer, else the first that names a discount (0-based), else null (the
 * editor then adds one last). check_offer first: the default card's value move says "No smaller step or discount".
 * Only a place to show: the agent reads such a card as before (lib/agent/core/plays.ts cardActs). Pure, and safe for
 * a client component (type imports only).
 */
import type { PlayCard, Playbook } from "@/db/schema";

export function legacyOfferAt(card: Pick<PlayCard, "do">): number | null {
  const i = card.do.findIndex((m) => /check_offer/i.test(m));
  const j = i >= 0 ? i : card.do.findIndex((m) => /discount/i.test(m));
  return j < 0 ? null : j;
}

/**
 * A card's offer placement is never lost by a writer that does not know about it (design three, 3.3; Lead, 15 Dec
 * 2026). `next` is the own card a writer saves, `stored` the one the draft holds now. A card sent WITH `acts` (the card
 * editor) is saved as sent. Sent without `acts` (the setup assistant's change, the analysis merge, any older writer):
 * - the stored card had no `acts` (saved before offer moves): none now either, the legacy reading stays;
 * - the moves are the same: the stored `acts` stay;
 * - the moves changed: the offer move is placed again on the new move with exactly the stored offer move's text; none
 *   matches (or the stored card had no offer move): explicit `acts` with no offer move, never the legacy reading.
 * Pure.
 */
export function withStoredActs(next: PlayCard, stored: PlayCard | null | undefined): PlayCard {
  if (Array.isArray(next.acts) || !stored || !Array.isArray(stored.acts)) return next;
  const same = next.do.length === stored.do.length && next.do.every((m, i) => m === stored.do[i]);
  const at = stored.acts.findIndex((a, i) => a?.kind === "offer" && i < stored.do.length);
  const place = same ? at : at < 0 ? -1 : next.do.indexOf(stored.do[at]);
  return { ...next, acts: next.do.map((_, i) => (i === place ? { kind: "offer" as const } : null)) };
}

/** withStoredActs for every own card of a playbook being saved, against the stored playbook (pure). */
export function playsWithStoredActs<P extends Pick<Playbook, "plays">>(next: P, stored: Pick<Playbook, "plays"> | null | undefined): P {
  if (!next.plays || !stored?.plays) return next;
  let changed = false;
  const plays = Object.fromEntries(Object.entries(next.plays).map(([k, p]) => {
    const own = p?.own;
    const kept = own ? withStoredActs(own, stored.plays?.[k as keyof typeof stored.plays]?.own) : own;
    if (kept === own) return [k, p];
    changed = true;
    return [k, { ...p, own: kept }];
  }));
  return changed ? { ...next, plays } : next;
}

/**
 * Whether a card's offer reading differs from the reading calls use until Voice mirrors offer moves (lib/agent/core/offer-gate.ts offerOpen
 * without cardMoves): an offer move on a card other than "Too expensive", or a "Too expensive" card with none (pure).
 */
export const offerDiffersOnCalls = (play: string, hasOfferMove: boolean): boolean => hasOfferMove !== (play === "too_expensive");
