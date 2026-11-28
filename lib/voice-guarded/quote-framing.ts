/**
 * Call wiring v2 (test calls; CALL_WIRING_V2_FOR_BUYER_CALLS, lib/voice/settings.ts), B3 (b) (owner-approved, 28 Nov
 * 2026): on the text-output path (a realtime model that writes, our speaker speaks: GPT-Realtime + ElevenLabs), the
 * model may frame a new quote in its own words around fixed amount phrases (`say_exactly`, lib/voice-guarded/
 * quote-spoken.ts). Before the reply is spoken the engine checks it (checkQuoteFraming): every amount in it must be
 * one of the result's amount phrases, word for word, each totals phrase must be there, and no other money figure (a
 * currency word or sign with any other number, digits included). On any mismatch the engine speaks the fixed
 * say_this instead (log "quote framing: ok|fallback"). Audio-out models (Gemini, GPT's own voice) keep the fixed
 * say_this. Pure.
 */

/** create_quote's message when the model may frame the quote (text output, test calls). */
export function framedQuoteMessage(quote: string, order: "items_then_totals" | "totals_then_items" | "monthly_first" = "items_then_totals"): string {
  // Q: the seller's order (lib/voice-guarded/quote-spoken.ts quotePresentationForCall).
  const how = order === "totals_then_items" ? "the totals first, then each item with its price"
    : order === "monthly_first" ? "the monthly total first, then each item with its price, then what is paid today"
      : "each item with its price first, then the totals last";
  return `The quote${quote ? ` ${quote}` : ""} is in the chat. Tell the buyer, in your own words: ${how}, then the delivery and that the exact figures are in the chat; then add only your closing question. Say every amount only as written in say_exactly, word for word (never worked out again from digits), and no other amount. say_this is one good way to say it.`;
}

/** A currency as spoken or written: a word or a sign (English and Hebrew). */
const CURRENCY = /(?<![\p{L}])(?:shekels?|agorot|agora|nis|ils|dollars?|euros?|pounds?|cents?|pence|penny|שקלים|שקל|ש״ח|ש"ח|אגורות|אגורה|דולרים|דולר|יורו|סנטים|סנט)(?![\p{L}])|[₪$€£]/giu;

/** Number words (English; Hebrew with or without its "and" prefix) and digits: a word that continues an amount. */
const EN_NUMBER = new Set([
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen",
  "seventeen", "eighteen", "nineteen", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety", "hundred", "thousand", "million", "billion",
]);
const HE_NUMBER = /^ו?(אחד|אחת|שניים|שתיים|שני|שתי|שנים|שתים|שלושה|שלוש|שלושת|ארבעה|ארבע|ארבעת|חמישה|חמש|חמשת|שישה|שש|ששת|שבעה|שבע|שבעת|שמונה|שמונת|תשעה|תשע|תשעת|עשרה|עשר|עשרת|עשרים|שלושים|ארבעים|חמישים|שישים|שבעים|שמונים|תשעים|מאה|מאות|מאתיים|אלף|אלפים|אלפיים|מיליון)$/u;
const isNumberWord = (w: string) => /\d/.test(w) || w.split("-").every((p) => EN_NUMBER.has(p)) || HE_NUMBER.test(w);

/** Lower case, quotes and dashes evened out, single spaces. */
const norm = (s: string) => s.toLowerCase().replace(/[’‘`]/g, "'").replace(/[“”]/g, "\"").replace(/[‐‑‒–—]/g, "-").replace(/\s+/g, " ").trim();

/** The word just before `at` in `text` (letters, digits, hyphens), or "". */
function wordBefore(text: string, at: number): { word: string; start: number } {
  const m = /([\p{L}\p{N}-]+)[^\p{L}\p{N}-]*$/u.exec(text.slice(0, at));
  return m ? { word: m[1], start: m.index } : { word: "", start: 0 };
}

/**
 * Whether `phrase` stands whole at `start` in `text`: no letter or digit right before or after it, and not the tail of
 * a longer amount ("one thousand five hundred…", "… thousand and five hundred…").
 */
function standsAt(text: string, phrase: string, start: number): boolean {
  const end = start + phrase.length;
  if (text.slice(start, end) !== phrase) return false;
  if (start > 0 && /[\p{L}\p{N}]/u.test(text[start - 1])) return false;
  if (end < text.length && /[\p{L}\p{N}]/u.test(text[end])) return false;
  const before = wordBefore(text, start);
  if (isNumberWord(before.word)) return false;
  if (before.word === "and" && isNumberWord(wordBefore(text, before.start).word)) return false;
  return true;
}

/** Every place a phrase stands whole in the text, as [start, end). */
function places(text: string, phrase: string): [number, number][] {
  const out: [number, number][] = [];
  for (let at = text.indexOf(phrase); at >= 0; at = text.indexOf(phrase, at + 1)) if (standsAt(text, phrase, at)) out.push([at, at + phrase.length]);
  return out;
}

/**
 * What is spoken on a fallback: the fixed say_this, then the reply's closing question when it has one with no money
 * figure or digit in it (the model's own close is kept; its amounts are not).
 */
export function fallbackLine(reply: string, sayThis: string): string {
  const q = /([^.!?]*\?)\s*$/u.exec(reply.trim())?.[1]?.trim() ?? "";
  const clean = q && !/\d/.test(q) && ![...q.matchAll(CURRENCY)].length;
  return clean ? `${sayThis} ${q}` : sayThis;
}

export type FramingCheck = { ok: true } | { ok: false; reason: "amount not from the quote" | "total missing" };

/**
 * Whether a framed reply keeps the quote's amounts: every currency mention is inside one of `allowed`, said whole and
 * word for word, and every `required` phrase (the totals) is there.
 */
export function checkQuoteFraming(reply: string, o: { allowed: readonly string[]; required: readonly string[] }): FramingCheck {
  const text = norm(reply);
  const spans = [...new Set(o.allowed.map(norm))].filter(Boolean).flatMap((p) => places(text, p));
  for (const m of text.matchAll(CURRENCY)) {
    const s = m.index ?? 0;
    const e = s + m[0].length;
    if (!spans.some(([a, b]) => a <= s && b >= e)) return { ok: false, reason: "amount not from the quote" };
  }
  for (const r of o.required.map(norm)) if (!places(text, r).length) return { ok: false, reason: "total missing" };
  return { ok: true };
}
