/**
 * The size limits of one sales play, checked when a play is saved: the whole play (owner, 11 Dec 2026: 4,000, a note
 * past 2,000) and each of its parts (owner, 11 Dec 2026: up to 7 moves of 300 characters, When 300, Example 500, Not
 * this 300; facts up to 10 of 600). The one source for the save, the editors and the analysis merge. A card is never shortened for the agent (the card that comes with an objection's save gives it in full), so
 * the limit lives here, at save: a play over PLAY_CARD_MAX_CHARS is refused with playCardTooLong, never cut; past
 * PLAY_CARD_NOTE_CHARS the editor shows a gentle note and the save goes ahead. It applies to every play (sale,
 * objection and safety plays all reach the agent). Cards stored before the limit are read and used as they are; only
 * a new save is checked. Pure: no imports.
 */

/** The ceiling of one play at save: more than this many characters (playCardChars) is refused. */
export const PLAY_CARD_MAX_CHARS = 4000;
/** Past this many characters (playCardChars) the editor adds a note; nothing is refused. */
export const PLAY_CARD_NOTE_CHARS = 2000;

/** The longest part of an own card a save accepts (characters, trimmed): When, each move of Do, Example, Not this. */
export const PLAY_CARD_FIELD_MAX = { when: 300, move: 300, example: 500, notThis: 300 } as const;
/** How many moves an own card's Do has. */
export const PLAY_MOVES = { min: 2, max: 7 } as const;
/** Longest fact for a play (an older `content` text had the same limit, so it always fits as one fact). */
export const PLAY_CONTENT_MAX = 600;
export const PLAY_FACT_SOURCE_MAX = 120;
export const PLAY_FACTS_MAX = 10;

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

/** Whether the editor shows the "long card" note: past PLAY_CARD_NOTE_CHARS. */
export const playCardNoted = (chars: number) => chars > PLAY_CARD_NOTE_CHARS;

/** The save's refusal of a play over the ceiling, with its size and the limit. */
export function playCardTooLong(chars: number, max: number = PLAY_CARD_MAX_CHARS): string {
  return `This card is ${chars.toLocaleString("en-US")} characters; the limit is ${max.toLocaleString("en-US")}. Shorten it and save again.`;
}

/** The refusal for a play of `chars` characters, or null when it is within the ceiling (`max`: PLAY_CARD_MAX_CHARS). */
export const playCardProblem = (chars: number, max: number = PLAY_CARD_MAX_CHARS): string | null => (chars > max ? playCardTooLong(chars, max) : null);
