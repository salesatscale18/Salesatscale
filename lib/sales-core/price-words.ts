/**
 * The buyer's own words, read for the price rules (price_before_quote, price_asked_again): whether a buyer line asks
 * the price (so the server counts it, whatever tool the agent calls), and money figures held back from a text while
 * the rules do not allow them yet. English and Hebrew. Pure and channel-neutral.
 *
 * Kept narrow on purpose (a false count releases unit prices early): a line must ASK. A price objection ("too
 * expensive"), a plain mention ("we talked about the price") or a question about what the price covers ("does the
 * price include VAT?") is not a price question.
 */

// Hebrew has no \b in JS regexes: a Hebrew word starts after a non-letter, with up to two one-letter prefixes (ו ה ב ל ש מ כ).
const HE_START = "(?<![\\u05D0-\\u05EA])(?:[והבלשמכ]{0,2})";
const he = (body: string) => new RegExp(`${HE_START}(?:${body})(?![\\u05D0-\\u05EA])`, "u");

/** English price words (a noun or verb that names the price). */
const EN_PRICE_WORD = "price|prices|pricing|priced|cost|costs|costing|quote|quotation|fee|fees|charge|charges|rate|rates|ballpark";

/** The start of a clause (a "what" there asks; "what I like is the price" does not). */
const EN_CLAUSE = "(?:^|[.?!,;:]\\s*|\\b(?:and|so|but|ok|okay|well|then|just|um|uh|right|first|now|sorry|please|also)\\s+)";

/** Asks that name the price outright: each is a price question on its own (an objection next to it too). */
const DIRECT: readonly RegExp[] = [
  // "how much is it", "how much would two cost", "how much for the sensors" (not "how much time / space / battery").
  /\bhow much\b(?!\s+(?:time|longer|space|room|power|electricity|energy|battery|data|storage|memory|range|distance|coverage|weight|work|effort|training|notice|help|support|detail|info|information|stock|more\s+(?:time|space))\b)(?!\s+do\s+(?:i|we|you)\s+need\b(?!\s+to\s+pay))(?!\s+does\s+(?:it|this|that)\s+weigh\b)/i,
  // "what's the price", "what are your prices", "what would the cost be", "what do you charge".
  new RegExp(`${EN_CLAUSE}what(?:'s|'re|\\s+(?:is|are|was|were|would|will|does|do|did|kind\\s+of|sort\\s+of)\\b|(?=\\s+(?:price|prices|pricing|cost|costs|rate|rates|fee|fees)\\b))[^.?!]{0,30}\\b(?:${EN_PRICE_WORD})\\b(?![^.?!]{0,30}\\b(?:include|includes|including|cover|covers|mean|means)\\b)`, "i"),
  /\bwhat\s+(?:would|will|does|do|did)\s+(?:it|that|this|they|these|those|the\s+\w+|\w+\s+\w+)\s+(?:cost|run|come\s+to|set\s+(?:me|us)\s+back)\b/i,
  /\bwhat\s+do\s+(?:you|they)\s+(?:charge|ask)\b/i,
  /\bhow\s+(?:expensive|pricey)\s+(?:is|are|would|will)\b/i,
  /\bquote\s+(?:me|us)\b/i,
  // "a rough idea of the price", "ballpark figure", "roughly what it costs".
  /\b(?:rough|ballpark|approximate|general)\s+(?:idea|figure|number|estimate|price|cost)\b/i,
  /\bballpark\b/i,
  /\b(?:just|only)\s+(?:the|a|your)\s+(?:price|prices|cost|number|quote)\b/i,
  /\b(?:any|an)\s+idea\s+(?:of|on|about)\s+(?:the\s+)?(?:price|prices|pricing|cost|costs)\b/i,
  /\bprice\s+(?:list|range|tag)\b[^.!]*\?/i,
  // Hebrew: "כמה זה עולה", "כמה עולה", "כמה זה יעלה לי", "כמה כסף", "כמה אתם לוקחים", "כמה זה יוצא", "כמה זה?".
  he("כמה\\s+(?:(?:זה|זו|זאת|הם|הן|הוא|היא|אתם|אתה|את|את\\s+זה)\\s+)?(?:עולה|עולים|עולות|יעלה|יעלו|תעלה|תעלינה|עלה|עלו|יוצא|יוצאת|יצא|כסף|לוקחים|לוקח|גובים|גובה|משלמים|אשלם|נשלם|נצטרך\\s+לשלם|צריך\\s+לשלם)"),
  /(?<![א-ת])כמה\s+(?:זה|זו|זאת)\s*(?:[?؟]|$)/u,
  // "מה המחיר", "מה העלות", "מה המחירים שלכם", "מה עלות".
  he("מה\\s+(?:[והבלשמכ]{0,2})(?:מחיר|המחיר|מחירים|המחירים|עלות|העלות|עלויות|העלויות|התעריף|תעריף)"),
  // "בערך כמה", "סדר גודל של מחיר", "בערך מה המחיר".
  he("בערך\\s+כמה|סדר\\s+גודל(?:\\s+של)?\\s+(?:[והבלשמכ]{0,2})(?:מחיר|עלות|כסף|מחירים)|סדר\\s+גודל\\s*[?؟]"),
];

/**
 * Requests for the price ("I just want the price", "we'd like to know the cost", "תן לי מחיר", "אפשר הצעת מחיר"): a
 * price question unless the same line objects, negotiates ("we need a better price") or asks what the price covers.
 */
const REQUEST: readonly RegExp[] = [
  // "give me a price", "tell us the cost", "send me a quote".
  new RegExp(`\\b(?:give|tell|send|share|show)\\s+(?:me|us)\\b[^.?!]{0,30}\\b(?:${EN_PRICE_WORD}|number|figure|estimate)\\b`, "i"),
  new RegExp(`\\b(?:i|we)(?:(?:'d|\\s+would)\\s+(?:like|love)|\\s+(?:just\\s+|really\\s+|only\\s+|still\\s+)?(?:want|wanted|need|needed|wish))\\s+(?:to\\s+(?:know|hear|get|see|have|understand)\\s+)?(?:\\S+\\s+){0,4}?(?:${EN_PRICE_WORD})\\b`, "i"),
  he("(?:תן|תני|תנו|תגיד|תגידי|תגידו|תשלח|תשלחי|תשלחו|אפשר|אשמח|רוצה|רוצים|רציתי|צריך|צריכה|צריכים|מבקש|מבקשת|לדעת|רק)(?:\\s+(?:לי|לנו|לדעת|לקבל|את|על|כבר|רק|בערך|בבקשה|קודם|פשוט))*\\s+(?:[והבלשמכ]{0,2})(?:מחיר|מחירים|עלות|הצעת\\s+מחיר|סדר\\s+גודל)"),
];

/** Negotiating the price (a better price, a discount): not an ask for it. */
const NEGOTIATION: readonly RegExp[] = [
  /\b(?:better|lower|lowest|reduced?|discount(?:ed)?|negotiat\w*|match|beat)\b/i,
  he("טוב\\s+יותר|נמוך|נמוכה|הנחה|להוריד|תוריד|תורידי|מתחרה|מתחרים"),
];

/** A price word in a line that ends as a question: a question about the price ("Price?", "And the cost?"). */
const ASKED_WITH_PRICE_WORD: readonly RegExp[] = [
  new RegExp(`\\b(?:${EN_PRICE_WORD})\\b[^.!?]*\\?`, "i"),
  he("(?:מחיר|מחירים|עלות|הצעת\\s+מחיר|תעריף)[^.!?]*[?؟]"),
];

/** What the price covers ("does it include…"): a question about the price, not for the price. */
const ABOUT_THE_PRICE: readonly RegExp[] = [
  /\b(?:include|includes|including|included|cover|covers|covered|in\s+(?:shekels|dollars|euros|ils|nis))\b/i,
  he("כולל|כוללים|כוללת|כלול|כלולה|כלולים|במטבע|בשקלים|בדולרים|לפני\\s+מע\"?מ|אחרי\\s+מע\"?מ"),
];

/** A price objection (a statement about the price, not an ask for it). */
const OBJECTION: readonly RegExp[] = [
  /\btoo\s+(?:expensive|pricey|much|high|steep|costly)\b/i,
  /\b(?:expensive|pricey|overpriced|costly|steep)\b/i,
  /\bcan(?:'|no)?t\s+afford\b|\bcannot\s+afford\b|\bover\s+(?:our|my|the)\s+budget\b|\bcheaper\b/i,
  he("יקר|יקרה|יקרים|יקרות|יותר\\s+מדי|מעל\\s+התקציב|אין\\s+(?:לנו|לי)\\s+תקציב|לא\\s+יכולים\\s+להרשות|זול|זולה|זולים"),
];

const any = (res: readonly RegExp[], text: string) => res.some((re) => re.test(text));

/**
 * Whether a buyer line asks the price (English or Hebrew): "How much does this cost?", "I just want a rough idea of
 * the price first", "כמה זה עולה?", "מה המחיר?", "אפשר הצעת מחיר?". Not a price objection ("too expensive", "יקר מדי"),
 * a plain mention ("we already talked about the price") or what the price covers ("does the price include VAT?").
 */
export function looksLikePriceQuestion(text: string): boolean {
  const t = text.replace(/[‘’]/g, "'").replace(/[״]/g, "\"").replace(/\s+/g, " ").trim();
  if (!t) return false;
  if (any(DIRECT, t)) return true;
  if (any(REQUEST, t) && !any(OBJECTION, t) && !any(NEGOTIATION, t) && !any(ABOUT_THE_PRICE, t)) return true;
  // A price word in a question: only when it is not an objection ("Isn't that too expensive?") or about what the
  // price covers ("Does the price include installation?").
  return any(ASKED_WITH_PRICE_WORD, t) && !any(OBJECTION, t) && !any(NEGOTIATION, t) && !any(ABOUT_THE_PRICE, t);
}

/**
 * Money figures in a text: a number with a currency next to it ("590 ILS", "₪590", "$1,200", "90 shekels a month",
 * "590 ש\"ח", "250 שקלים"). A percentage or a plain count is not money.
 */
const MONEY = new RegExp(
  [
    "[₪$€£]\\s?\\d+(?:[.,]\\d+)*(?:\\s?[kK])?",
    "\\d+(?:[.,]\\d+)*(?:\\s?[kK])?\\s?(?:₪|[Ii][Ll][Ss]\\b|[Nn][Ii][Ss]\\b|USD\\b|EUR\\b|GBP\\b|shekels?\\b|dollars?\\b|euros?\\b|ש\"ח|ש''ח|ש״ח|שקלים|שקל)",
    "(?:ILS|NIS|USD|EUR|GBP)\\s?\\d+(?:[.,]\\d+)*",
  ].join("|"),
  "gu",
);

/** What stands in for a money figure held back by the price rules. */
export const PRICE_FIGURE_HELD = "(price: given by the price rules)";

/** The text with its money figures held back (`found`: whether there were any). */
export function withoutPriceFigures(text: string): { text: string; found: boolean } {
  let found = false;
  const out = text.replace(MONEY, () => {
    found = true;
    return PRICE_FIGURE_HELD;
  });
  return { text: out, found };
}
