/** Plain text for speech and the language of a turn. Pure; safe on the client. */

/** The reply without markdown (bold, headings, bullets, code, links), for reading aloud. */
export function spokenText(reply: string): string {
  return reply
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*(?:[-*+•]|\d+[.)])\s+/gm, "")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(^|[^\w*])[*_]([^*_\n]+)[*_](?=[^\w*]|$)/g, "$1$2")
    .replace(/^\s*>\s?/gm, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

/** The turn's language: as given ("he", "en-US" → "en"), else Hebrew when the text has Hebrew letters, else English. */
export function turnLanguage(given: string | undefined, text: string): string {
  const g = given?.trim().toLowerCase().match(/^[a-z]{2,3}/)?.[0];
  if (g) return g;
  return /[֐-׿]/.test(text) ? "he" : "en";
}
