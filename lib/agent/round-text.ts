/**
 * The text a chat turn's model writes in every round (owner decision, 28 Nov): text written next to tool calls
 * is kept, and the buyer gets one reply made of every round's text, in order. Pure; unit-tested.
 *
 * Storage: each round's text (as joined, after dropping repeats) is stored on the first tool_calls row of that
 * round, as `result.roundText` (resultForModel strips it, so the model never reads it as a tool result).
 * The history (lib/agent/history.ts) replays it in its round, before that round's tool_use blocks, when the
 * stored reply is still exactly those texts joined (no guard changed them); otherwise it replays the reply as before.
 */

/** The key a round's text is stored under, on the result of the round's first tool_calls row. */
export const ROUND_TEXT_KEY = "roundText";

/** Between two rounds' texts in the joined reply. */
export const ROUND_SEPARATOR = "\n\n";

const SENTENCE_RE = /(?:[^.!?\n]|(?<=\d)\.(?=\d))+(?:[.!?]+(?=\s|$)|\n|$)|[.!?\n]+/g;
const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * The parts of a reply, one per text (in order), and the reply they make, joined with ROUND_SEPARATOR. A text the
 * next text starts with verbatim (the model said it again and went on) is left out ("" part); every other text
 * loses the sentences an earlier text already said verbatim ("" when nothing new is left).
 */
export function joinRoundTexts(texts: readonly string[]): { parts: string[]; joined: string } {
  const trimmed = texts.map((t) => t.trim());
  const seen = new Set<string>();
  const parts = trimmed.map((text, i) => {
    if (!text) return "";
    const next = trimmed.slice(i + 1).find(Boolean);
    if (next && norm(next).startsWith(norm(text))) return "";
    const sentences = text.match(SENTENCE_RE) ?? [text];
    const kept = sentences.filter((s) => !norm(s) || !seen.has(norm(s)));
    const part = kept.length === sentences.length ? text : kept.join("").replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
    for (const s of sentences) if (norm(s)) seen.add(norm(s));
    return part;
  });
  return { parts, joined: parts.filter(Boolean).join(ROUND_SEPARATOR) };
}

/** A stored call's round text ("" when none). */
export function roundTextOf(result: Record<string, unknown> | null | undefined): string {
  const t = result?.[ROUND_TEXT_KEY];
  return typeof t === "string" ? t.trim() : "";
}

/**
 * Where a reply's round texts are replayed. `texts`: the round texts stored on the message's calls, in call order.
 * When the reply is those texts joined, then the final round's text (the remainder), they are placed in their
 * rounds and the reply line is the remainder. With no remainder, the last round's text stays the reply line (the
 * history ends a turn with the agent's text). When a guard changed the reply, nothing is placed (`placed: 0`).
 */
export function placeRoundTexts(body: string, texts: readonly string[]): { placed: number; line: string } {
  const list = texts.filter(Boolean);
  if (!list.length) return { placed: 0, line: body };
  const prefix = list.join(ROUND_SEPARATOR);
  const reply = body.trim();
  if (reply === prefix) return list.length > 1 ? { placed: list.length - 1, line: list.at(-1)! } : { placed: 0, line: body };
  if (reply.startsWith(prefix + ROUND_SEPARATOR)) {
    const rest = reply.slice(prefix.length + ROUND_SEPARATOR.length).trim();
    if (rest) return { placed: list.length, line: rest };
  }
  return { placed: 0, line: body };
}
