/**
 * Typed approval (owner request, 14 Dec): the owner may approve the one waiting card by typing, as well as with
 * Confirm on the card. Read by code, never by the model: the message must be nothing but one of these phrases.
 * - "explicit": approval words. They approve the one waiting card of the conversation.
 * - "yes": everyday agreement. It approves only a card the helper made in its last reply, so a "yes" that answers
 *   an older question never saves anything.
 * Pure; safe on the client.
 */
const EXPLICIT = [
  "approve", "approved", "i approve", "approve it", "confirm", "confirmed", "i confirm", "confirm it",
  "מאשר", "מאשרת", "אני מאשר", "אני מאשרת", "מאושר", "אשר", "לאשר",
];
const YES = [
  "yes", "yes please", "ok", "okay", "go", "go ahead", "yes go ahead", "do it", "yes do it", "sure",
  "כן", "בסדר", "אוקיי", "קדימה", "תבצע", "כן תבצע",
];

export type TypedApproval = "explicit" | "yes";

export function typedApproval(text: string): TypedApproval | null {
  const said = text.normalize("NFKC").toLowerCase().replace(/[.!,;:"'’`👍✅]/gu, " ").replace(/\s+/g, " ").trim();
  if (!said || said.length > 40) return null;
  return EXPLICIT.includes(said) ? "explicit" : YES.includes(said) ? "yes" : null;
}
