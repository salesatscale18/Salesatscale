/**
 * The size limit of one sales play, checked when a play is saved (owner, 11 Dec 2026: "go ahead with 8,000 and
 * 2,000"). A card is never shortened for the agent (lib/agent/v2/prompt.ts ownObjectionCards renders it in full), so
 * the limit lives here, at save: a play over PLAY_CARD_MAX_CHARS is refused with playCardTooLong, never cut; past
 * PLAY_CARD_NOTE_CHARS the editor shows a gentle note and the save goes ahead. It applies to every play (sale,
 * objection and safety plays all reach the agent). Cards stored before the limit are read and used as they are; only
 * a new save is checked. Pure: no imports.
 */

/** The ceiling of one play at save: more than this many characters (playCardChars) is refused. */
export const PLAY_CARD_MAX_CHARS = 8000;
/** Past this many characters (playCardChars) the editor adds a note; nothing is refused. */
export const PLAY_CARD_NOTE_CHARS = 2000;

/** One play as written: the own card (moves as a list, or as the editor's text with one move per line) and the facts. */
export type PlayCardText = { when: string; do: string | readonly string[]; example: string; notThis: string };
export type PlayFactText = string | { text: string };

const len = (s: string | undefined | null) => (s ?? "").trim().length;

/**
 * The size of ONE play: the total characters of everything the company wrote for it, each part trimmed of
 * surrounding whitespace: the own card's When, every move of its Do (one per line in the editor's text; blank lines
 * are not moves), its Example and its Not this, plus the text of every fact (or the older single `content` text).
 * Not counted: fact sources (where a fact came from), the labels and separators the prompt adds around them, and the
 * default card (not written by the company). No own card: the facts alone.
 */
export function playCardChars(card: PlayCardText | null | undefined, facts: readonly PlayFactText[] | string | null | undefined = []): number {
  let n = 0;
  if (card) {
    const moves = typeof card.do === "string" ? card.do.split(/\r?\n/) : card.do;
    n += len(card.when) + moves.reduce((s, m) => s + len(m), 0) + len(card.example) + len(card.notThis);
  }
  const list = typeof facts === "string" ? [facts] : facts ?? [];
  for (const f of list) n += len(typeof f === "string" ? f : f.text);
  return n;
}

/** The most a drafting model is told it may write for one card: a margin under PLAY_CARD_MAX_CHARS. */
export const PLAY_CARD_DRAFT_MAX_CHARS = 7800;

/**
 * The one sentence for a model that drafts or rewrites a play card (the AI helper's plays change, the setup analysis's
 * play cards); never for the sales agent itself. Owner-approved wording, 11 Dec 2026; 7,800 leaves a margin under
 * PLAY_CARD_MAX_CHARS because models count characters poorly. The save stays the authority (playCardProblem).
 */
export const PLAY_CARD_DRAFTING_GUIDE = `Aim for a card of about ${PLAY_CARD_NOTE_CHARS.toLocaleString("en-US")} characters or less: shorter cards are usually followed better in a live conversation. If the matter is complex and a shorter card would lose steps or details the sales agent needs to handle it well, you may go longer, up to ${PLAY_CARD_DRAFT_MAX_CHARS.toLocaleString("en-US")} characters, and never more.`;

/** Whether the editor shows the "long card" note: past PLAY_CARD_NOTE_CHARS. */
export const playCardNoted = (chars: number) => chars > PLAY_CARD_NOTE_CHARS;

/** The save's refusal of a play over the ceiling, with its size and the limit. */
export function playCardTooLong(chars: number, max: number = PLAY_CARD_MAX_CHARS): string {
  return `This card is ${chars.toLocaleString("en-US")} characters; the limit is ${max.toLocaleString("en-US")}. Shorten it and save again.`;
}

/** The refusal for a play of `chars` characters, or null when it is within the ceiling (`max`: PLAY_CARD_MAX_CHARS). */
export const playCardProblem = (chars: number, max: number = PLAY_CARD_MAX_CHARS): string | null => (chars > max ? playCardTooLong(chars, max) : null);
