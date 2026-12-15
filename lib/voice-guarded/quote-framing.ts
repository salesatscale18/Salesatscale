/**
 * Call wiring v2 (test calls; CALL_WIRING_V2_FOR_BUYER_CALLS, lib/voice/settings.ts), B3 (b) (owner-approved, 28 Nov
 * 2026): the model frames a new quote in its own words around fixed amount phrases (`say_in_order`, lib/voice-guarded/
 * quote-spoken.ts); checkQuoteFraming checks a reply: every amount in it must be one of the result's amount phrases,
 * word for word, each totals phrase must be there, and no other money figure (a currency word or sign with any other
 * number, digits included).
 * - Text output (a realtime model that writes, our speaker speaks: GPT-Realtime + ElevenLabs): checked BEFORE it is
 *   spoken; on any mismatch the engine speaks its fixed sentence (QuoteSpoken.sayThis) instead (log "quote framing:
 *   ok|fallback"). W3 (owner, 28 Nov 2026): the model never sees that sentence (no say_this in its result).
 * - Audio output (Gemini, GPT's own voice), W1 (owner, 28 Nov 2026: mistakes are sorted after the fact, not by
 *   scripts): no say_this script; the agent's transcript is checked AFTER the turn, by VALUE (checkQuoteAmounts: a
 *   transcript writes "₪9,936" or "five hundred fifty" for amounts said right), and on a mismatch the model gets
 *   ONE corrective note (audioCorrectionNote) to correct it in one short sentence (log "quote framing: mismatch
 *   (audio)"). Once per quote; a transcript too unreliable to judge (no words, or an amount that cannot be read with
 *   confidence) is left alone. W4 (live finding, 28 Nov 2026: only the one-time total said): every seller order has
 *   items, so no item unit price said at all (by value) is a miss too ("items missing"), in the same one note; not
 *   on a cut reply, and an items-only note not once the buyer has spoken since the reply (engine). Since 1 Dec 2026
 *   the items reminder is off (QUOTE_ITEMS_REMINDER), and a correction waits for the buyer's next turn and the
 *   agent's reply to it, dropped when that reply said the totals (engine).
 * Pure.
 */

import { spokenNumbers } from "@/lib/voice/spoken-numbers";
import type { PricePresentation } from "@/lib/agent/v2/tools";
import type { QuotePriceParts } from "@/lib/sales-core";
import { callPresentPrice, callPriceLogic } from "./present-price";

export type QuoteOrder = "items_then_totals" | "totals_then_items" | "monthly_first";

/**
 * W4's item-price reminder ("You did not say what each item costs…"), OFF (owner, 1 Dec 2026: on live test calls the
 * after-quote note was spoken just as the buyer answered the closing question, and the buyer's line was lost). The
 * check still runs (log "quote framing: items missing (not reminded)"); true sends the reminder again.
 */
export const QUOTE_ITEMS_REMINDER: boolean = false;

/**
 * The tool result's fields a framed quote does not pass on (results as data, owner, 1 Dec 2026): the up-front totals
 * and price basis (they competed with the seller's order: a live Gemini call said the totals first because the data
 * put them first), the delivery as the chat words it (the call's own phrase replaces it), and every sentence (the
 * tool's chat message, the summary script, the cannot-remove sentence).
 */
const FRAMED_QUOTE_DROP = ["totals", "price_basis", "delivery", "delivery_by", "approval_reasons", "message", "say_this", "say_exactly", "cannot_remove_message"] as const;

/**
 * create_quote's result for the model when it frames the quote itself (test calls, call wiring v2): facts and short
 * labels, never a sentence the model could repeat. `say_in_order`: what to say, in the seller's order (`order`), every
 * amount as its fixed phrase; `lines_spoken`: each item's price for a later question; the seller's own note as data
 * that is not read aloud. No sample sentence on either output (W1 audio, W3 text): the text path's fixed sentence
 * stays in the engine and is spoken only on a fallback.
 * `price` (a lean call's short quote, owner 15 Dec 2026, lib/voice-guarded/present-price.ts): no seller's order and no
 * say_in_order; the figures as chat's price_logic groups (each line with its price, the unit prices, the totals, every
 * amount as spoken words) and present_price right after them (the company's text or the platform default); the
 * seller's note is not given (the text replaces it). The result contract moves them into `say`.
 */
export function framedQuoteForModel(
  result: Record<string, unknown>,
  spoken: { sayInOrder: readonly string[]; orderLabel: string; linesSpoken: readonly unknown[]; linesBasis: string | null; deliveryBy: string | null; vat?: Record<string, string>; priceParts?: QuotePriceParts },
  o: { note?: string | null; price?: PricePresentation | null } = {},
): Record<string, unknown> {
  const rest: Record<string, unknown> = Object.fromEntries(Object.entries(result).filter(([k]) => !(FRAMED_QUOTE_DROP as readonly string[]).includes(k)));
  const byText = o.price && spoken.priceParts ? { parts: spoken.priceParts, price: o.price } : null;
  return {
    ...rest,
    ...(Array.isArray(result.cannot_remove) && result.cannot_remove.length ? { cannot_remove_why: "required" } : {}),
    quote_in_chat: true,
    ...(byText
      ? { price_logic: callPriceLogic(byText.parts), present_price: callPresentPrice(byText.price, "price_logic") }
      : { order: spoken.orderLabel, say_in_order: [...spoken.sayInOrder] }),
    amounts: "say as written",
    delivery: spoken.deliveryBy ?? "not set",
    exact_figures: "in the chat",
    after_quote: "one closing question",
    lines_spoken: [...spoken.linesSpoken],
    ...(spoken.linesBasis ? { lines_basis: spoken.linesBasis } : {}),
    // The short quote (lean test calls): the VAT as facts, for a buyer who asks.
    ...(spoken.vat ? { vat: { ...spoken.vat } } : {}),
    item_price_asked_later: "from lines_spoken, as written",
    ...(o.note && !byText ? { seller_note: { text: o.note, read_aloud: false } } : {}),
  };
}

/**
 * W1: the one corrective note after a mis-framed quote on an audio-out model (the model answers it with a short spoken
 * correction). `totals`: the quote's totals as one phrase (QuoteSpoken.totalsSay).
 */
export function audioCorrectionNote(totals: string, reason: FramingMiss): string {
  // W4: no item price said (one note covers a missing total too; the item prices come from lines_spoken).
  if (reason === "items missing") return "You did not say what each item costs. Say it now, briefly: each item with its price, as written in lines_spoken. The exact figures are in the chat.";
  if (reason === "items and total missing") {
    return `You did not say what each item costs, and you left out the quote's total. Say it now, briefly: each item with its price, as written in lines_spoken, then the total: the quote is ${totals}. The exact figures are in the chat.`;
  }
  const what = reason === "total missing" ? "You left out the quote's total." : "You said an amount that is not on the quote.";
  return `${what} Correct it now in one short sentence: the quote is ${totals}. The exact figures are in the chat.`;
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

/** What a reply missed. "items missing" / "items and total missing": W4, the audio check only (checkQuoteAmounts with `items`). */
export type FramingMiss = "amount not from the quote" | "total missing" | "items missing" | "items and total missing";
export type FramingCheck = { ok: true } | { ok: false; reason: FramingMiss };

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

// ---------------------------------------------------------------------------
// W1, audio output: the transcript's amounts compared by VALUE
// ---------------------------------------------------------------------------

export type AmountCheck = FramingCheck | { ok: false; reason: "unclear amount" };

/** A word, digits, a currency sign, or a mark that ends an amount. */
const TOKEN = /[₪$€£]|\d+(?:[.,]\d+)*|[\p{L}][\p{L}'"״-]*|[.!?;:,()]/gu;
/** A minor unit ("sixty agorot"): its value is not compared (unclear). */
const MINOR_UNIT = /^(?:agorot|agora|cents?|pence|penny|אגורות|אגורה|סנטים|סנט)$/u;
/** Words that join number words ("five hundred and fifty", "a hundred"). */
const CONNECTOR = new Set(["and", "a", "an"]);
/** Scales spoken-numbers does not read: such an amount is unclear. */
const TOO_BIG = /^(?:million|millions|billion|billions|ו?מיליון|ו?מיליונים)$/u;

type Tok = { t: string; kind: "currency" | "minor" | "digits" | "number" | "connector" | "break" | "word" };
const clean = (w: string) => w.replace(/^["'-]+|["'-]+$/g, "");
function tokensOf(text: string): Tok[] {
  return [...text.matchAll(TOKEN)].map((m) => {
    const raw = m[0];
    const t = /^\p{L}/u.test(raw) ? clean(raw) : raw;
    if (/^[₪$€£]$/.test(t)) return { t, kind: "currency" };
    if (/^\d/.test(t)) return { t, kind: "digits" };
    if (/^[.!?;:,()]$/.test(t)) return { t, kind: "break" };
    if (MINOR_UNIT.test(t)) return { t, kind: "minor" };
    if (new RegExp(`^(?:${CURRENCY.source})$`, "iu").test(t)) return { t, kind: "currency" };
    if (CONNECTOR.has(t)) return { t, kind: "connector" };
    if (isNumberWord(t) || TOO_BIG.test(t)) return { t, kind: "number" };
    return { t, kind: "word" };
  });
}

/** A digit amount's value ("9,936", "9936", "9,935.60"), or null when its form is ambiguous ("9.936"). */
function digitValue(t: string): number | null {
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(t)) return Number(t.replace(/,/g, ""));
  if (/^\d{1,3}(?:\.\d{3})+$/.test(t)) return null;
  if (/^\d+(?:\.\d+)?$/.test(t)) return Number(t);
  return null;
}

/** A run of number tokens as one value; null when it is not one clear amount. */
function runValue(run: Tok[]): number | null {
  const toks = [...run];
  while (toks.length && toks[0].kind === "connector" && toks[0].t === "and") toks.shift();
  while (toks.length && toks.at(-1)!.kind === "connector") toks.pop();
  const digits = toks.filter((x) => x.kind === "digits");
  const words = toks.filter((x) => x.kind === "number");
  if (!digits.length && !words.length) return null;
  if (digits.length) return digits.length === 1 && !words.length && toks.length === 1 ? digitValue(digits[0].t) : null;
  if (words.some((x) => TOO_BIG.test(x.t))) return null;
  const values = spokenNumbers(toks.map((x) => x.t).join(" "));
  return values.size === 1 ? [...values][0] : null;
}

/** The number tokens right before `i` (backwards) or right after it, up to anything else. */
function runAt(toks: Tok[], i: number, dir: -1 | 1): Tok[] {
  const run: Tok[] = [];
  for (let j = i + dir; j >= 0 && j < toks.length; j += dir) {
    const k = toks[j].kind;
    if (k !== "digits" && k !== "number" && k !== "connector") break;
    if (dir < 0) run.unshift(toks[j]);
    else run.push(toks[j]);
  }
  return run;
}

/** Whether an amount said matches a quote amount: the exact value, or the whole units the phrase rounds it to. */
const sameAmount = (said: number, amount: number) => Math.abs(said - amount) < 0.005 || said === Math.floor(amount + 0.5);

/**
 * W1 (audio output): the quote's reply as its TRANSCRIPT has it, checked by value, since a transcript writes amounts
 * said right as "₪9,936", "9,936 shekels", "NIS 9936" or "five hundred fifty". Every money figure (a number in digits
 * or in words next to a currency word or sign, before or after it; English and Hebrew) must have the value of one of
 * the quote's amounts (`allowed`, major units), and each total (`required`) must be there by value (as a money figure,
 * or as a bare number: a transcript may drop the currency). A figure that cannot be read with confidence (a minor unit,
 * a run of number words that is not one amount, an ambiguous digit form) makes the whole check "unclear amount":
 * a false correction is worse than none. A clear wrong amount is reported first. W4: `items`, the quote's item unit
 * prices (QuoteSpoken.itemValues): when given, at least one must be there by value (as for the totals), else "items
 * missing" ("items and total missing" with a total missing too). Pure.
 */
export function checkQuoteAmounts(reply: string, o: { allowed: readonly number[]; required: readonly number[]; items?: readonly number[] }): AmountCheck {
  const toks = tokensOf(norm(reply));
  const said: number[] = [];
  let unclear = false;
  toks.forEach((tok, i) => {
    if (tok.kind === "minor") {
      if (runAt(toks, i, -1).length || runAt(toks, i, 1).length) unclear = true;
      return;
    }
    if (tok.kind !== "currency") return;
    // A sign goes before its amount ("₪9,936"); a word after it ("9,936 shekels"), or before ("NIS 9936").
    const sign = /^[₪$€£]$/.test(tok.t);
    const first = runAt(toks, i, sign ? 1 : -1);
    const run = runValue(first) !== null || first.some((x) => x.kind !== "connector") ? first : runAt(toks, i, sign ? -1 : 1);
    if (!run.some((x) => x.kind !== "connector")) return;
    const v = runValue(run);
    if (v === null) unclear = true;
    else said.push(v);
  });
  if (said.some((v) => !o.allowed.some((a) => sameAmount(v, a)))) return { ok: false, reason: "amount not from the quote" };
  if (unclear) return { ok: false, reason: "unclear amount" };
  const bare = [...toks.filter((x) => x.kind === "digits").map((x) => digitValue(x.t)).filter((v): v is number => v !== null), ...spokenNumbers(norm(reply))];
  const heard = [...said, ...bare];
  const totalMissing = o.required.some((r) => !heard.some((v) => sameAmount(v, r)));
  const itemsMissing = !!o.items?.length && !o.items.some((p) => heard.some((v) => sameAmount(v, p)));
  if (itemsMissing) return { ok: false, reason: totalMissing ? "items and total missing" : "items missing" };
  if (totalMissing) return { ok: false, reason: "total missing" };
  return { ok: true };
}
