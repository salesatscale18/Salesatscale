/**
 * Call wiring v2 (test calls; CALL_WIRING_V2_FOR_BUYER_CALLS, lib/voice/settings.ts), L (owner-approved, 28 Nov 2026):
 * the call's language changes only on purpose, through the voice-only tool switch_language (lib/voice/tool-schema.ts,
 * handled by lib/voice/engine.ts). Live problem: the buyer's English "yes, very good, and you?" was transcribed as
 * Spanish ("muy bien, ¿y tú?") and the agent went on in Spanish for the rest of the call, because the instructions said
 * "if they speak or ask for another language, continue in that one".
 * Here (pure): the call's languages (the conversation's and the seller's selling languages), the language rule that
 * replaces Classic's three language sentences in the up-front instructions of a test call, and a cheap script check of
 * a reply's language (no language-ID library: Hebrew, Arabic and Latin letters only).
 */
import { languageNameEn } from "@/lib/voice-classic/instructions";

/** "he-IL" → "he". */
export const baseLanguage = (code: string) => code.trim().toLowerCase().split(/[-_]/)[0];

/**
 * The languages a test call may speak: the conversation's (the call starts in it) and the seller's selling languages
 * (the account's languages, or the lead's market's: lib/markets/lead-settings.ts leadContactSettings; the same list
 * the test lab offers as "Buyer language"), as base codes, the conversation's first, no repeats.
 */
export function callLanguagesOf(conversationLanguage: string, sellerLanguages: readonly string[]): string[] {
  return [...new Set([conversationLanguage || "en", ...sellerLanguages].map(baseLanguage).filter(Boolean))];
}

/** "English", "English or Hebrew", "English, Hebrew or Arabic". */
export function namesOr(codes: readonly string[]): string {
  const names = codes.map(languageNameEn);
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
}

/**
 * Classic's three language sentences (lib/voice-classic/voice-block.ts and instructions.ts), each replaced on a test
 * call. Exported for the tests and the report.
 */
export const CLASSIC_SPEAK_BUYER_LANGUAGE = /^- Speak the buyer's language: the call starts in the conversation's language \([^)\n]*\), or English if you cannot speak it, and goes on in any language the buyer speaks or asks for\. (Say product names as the seller wrote them; SKUs are never said aloud\.)$/m;
export const CLASSIC_LANGUAGE_LINE = "- Language: start the call in the conversation's language (\"Conversation language\" at the end; English if you cannot speak it). If the buyer speaks another language, or asks to switch, continue in that language from then on. Product names stay as the seller wrote them. Tool arguments are as always: the buyer's own words in their language, a quote headline in the language you speak with them.";
export const CLASSIC_THIS_CALL_LANGUAGE = /^Language: start in [^\n]*; if they speak or ask for another language, continue in that one\.$/m;
/** Two sentences that say "in the buyer's language" for what the agent says: the call's language instead. */
export const BUYER_LANGUAGE_PHRASES = [
  { from: "as dates in the buyer's language", to: "as dates in the call's language" },
  { from: "in one short sentence in the buyer's language", to: "in one short sentence in the call's language" },
] as const;

/** The language rule of a test call (its lines in the voice block, where Classic's "- Language:" line was). */
export function languageRule(call: string, languages: readonly string[]): string[] {
  const now = languageNameEn(call);
  const others = languages.filter((l) => l !== baseLanguage(call));
  return [
    `- Language: this call is in ${now}. This seller sells in ${namesOr(languages)}.`,
    `- Stay in ${now}. Switch only when the buyer asks you to, or clearly speaks a whole sentence in ${others.length ? namesOr(others) : "another of the seller's languages"}: then call switch_language with that language first, and speak it from your next sentence. One stray word, a name, or unclear audio is never a reason to switch, and neither is a line that only looks like another language.`,
    `- When you are not sure which language the buyer wants, ask one short question in ${now}: which do they prefer, ${namesOr(languages)}?`,
    `- If the buyer asks for a language this seller does not sell in, say in ${now} that you can continue in ${namesOr(languages)}.`,
    "- Product names stay as the seller wrote them. Tool arguments are as always: the buyer's own words in their language, a quote headline in the language you speak with them.",
  ];
}

/** The "## This call" language line of a test call. */
export const thisCallLanguageLine = (call: string) =>
  `Language: speak ${languageNameEn(call)}, the call's language. It changes only through switch_language, as the language rule says.`;

/**
 * The up-front instructions of a test call with the language rule (pure). A sentence that is not there (another
 * version of the text) is named in `missing`; the rule is then added at the end of the voice block's place (before
 * "### Deal-state fields") or at the end, so a test call always has it.
 */
export function languageInstructions(text: string, o: { call: string; languages: readonly string[] }): { text: string; missing: string[] } {
  const missing: string[] = [];
  let out = text;
  if (CLASSIC_SPEAK_BUYER_LANGUAGE.test(out)) out = out.replace(CLASSIC_SPEAK_BUYER_LANGUAGE, "- $1");
  else missing.push("Speak the buyer's language");
  const rule = languageRule(o.call, o.languages).join("\n");
  if (out.includes(`\n${CLASSIC_LANGUAGE_LINE}`)) out = out.replace(CLASSIC_LANGUAGE_LINE, rule);
  else {
    missing.push("- Language:");
    const at = out.indexOf("\n\n### Deal-state fields\n");
    out = at < 0 ? `${out}\n${rule}` : `${out.slice(0, at)}\n${rule}${out.slice(at)}`;
  }
  if (CLASSIC_THIS_CALL_LANGUAGE.test(out)) out = out.replace(CLASSIC_THIS_CALL_LANGUAGE, thisCallLanguageLine(o.call));
  else missing.push("Language: start in");
  for (const p of BUYER_LANGUAGE_PHRASES) {
    if (out.includes(p.from)) out = out.split(p.from).join(p.to);
    else missing.push(p.from);
  }
  return { text: out, missing };
}

/** The script a reply is mostly written in (letters counted): "he", "ar", "latin", or null (no letters). */
export function replyScript(text: string): "he" | "ar" | "latin" | null {
  const he = (text.match(/[א-ת]/g) ?? []).length;
  const ar = (text.match(/[ؠ-ي]/g) ?? []).length;
  const latin = (text.match(/[A-Za-zÀ-ÿ]/g) ?? []).length;
  const max = Math.max(he, ar, latin);
  if (!max) return null;
  return max === he ? "he" : max === ar ? "ar" : "latin";
}

/** The script a language is written in, as replyScript names it (a language we cannot tell by script: null). */
export function scriptOf(language: string): "he" | "ar" | "latin" | null {
  const l = baseLanguage(language);
  if (l === "he" || l === "yi") return "he";
  if (l === "ar" || l === "fa" || l === "ur") return "ar";
  if (/^(?:ru|uk|bg|el|zh|ja|ko|th|hi)$/.test(l)) return null;
  return "latin";
}

/**
 * A reply in another script than the call's language (the model drifted without switch_language), or null. A Latin
 * reply on an English call cannot be told from Spanish or German by script: only a change of script is seen.
 */
export function languageDrift(reply: string, call: string): string | null {
  const want = scriptOf(call);
  const got = replyScript(reply);
  if (!want || !got || got === want) return null;
  return got === "latin" ? "Latin script" : got;
}

/** The tool's refusal: the code is not one of the call's languages. */
export const switchRefused = (asked: string, languages: readonly string[]) =>
  `${asked ? `"${asked}" is` : "That is"} not a language this seller sells in. Allowed: ${languages.join(", ")} (${namesOr(languages)}). Stay in the call's language; if the buyer asked for another language, tell them you can continue in ${namesOr(languages)}.`;

/** The tool's result once the language is set. */
export const switchDone = (language: string) => `Continue in ${languageNameEn(language)} from your next sentence.`;

/**
 * The language lock (LANGUAGE_LOCK_FOR_BUYER_CALLS, lib/voice/settings.ts; owner, 29 Nov 2026: "a sentence comes out
 * in Spanish"): a reply in another language than the call's, seen even within the same script. Pure, word-based, no
 * library: common function words of each Latin-script language below; Hebrew and Arabic by their letters. A word that
 * belongs to more than one list counts for each; the distinctive words decide.
 */
export const STOP_WORDS: Readonly<Record<"en" | "es" | "pt" | "fr" | "it" | "de", readonly string[]>> = {
  en: ["the", "and", "is", "are", "you", "your", "to", "of", "it", "that", "this", "with", "for", "we", "have", "what", "how", "can", "would", "will", "do", "does", "our", "be", "my", "me", "at", "on", "so", "there", "they", "which", "or", "if", "just", "about", "today", "month", "each", "yes", "thanks", "thank", "hello", "hi", "great", "sure", "shall"],
  es: ["el", "los", "las", "y", "es", "son", "usted", "tú", "que", "de", "para", "con", "por", "una", "un", "muy", "bien", "cómo", "qué", "está", "estás", "gracias", "sí", "nosotros", "tiene", "tenemos", "puede", "más", "pero", "del", "al", "lo", "su", "sus", "hola", "cuántos", "cuántas", "también", "ahora", "hoy", "mes", "cada", "claro", "perfecto"],
  pt: ["o", "os", "e", "é", "são", "você", "que", "de", "para", "com", "por", "uma", "um", "muito", "bem", "como", "está", "obrigado", "obrigada", "sim", "nós", "tem", "temos", "pode", "mais", "mas", "do", "da", "dos", "das", "não", "ao", "seu", "sua", "olá", "também", "agora", "hoje", "mês", "cada", "claro"],
  fr: ["le", "les", "et", "est", "sont", "vous", "tu", "que", "de", "pour", "avec", "par", "une", "un", "très", "bien", "comment", "merci", "oui", "nous", "avez", "avons", "peut", "plus", "mais", "du", "des", "au", "votre", "vos", "ne", "pas", "bonjour", "je", "il", "aussi", "maintenant", "mois", "chaque", "c'est"],
  it: ["il", "lo", "gli", "e", "è", "sono", "lei", "che", "di", "per", "con", "una", "un", "molto", "bene", "come", "grazie", "sì", "noi", "ha", "abbiamo", "può", "più", "ma", "del", "della", "non", "ciao", "io", "anche", "adesso", "oggi", "mese", "ogni", "certo"],
  de: ["der", "die", "das", "und", "ist", "sind", "sie", "du", "dass", "zu", "für", "mit", "von", "ein", "eine", "sehr", "gut", "wie", "danke", "ja", "wir", "haben", "kann", "mehr", "aber", "nicht", "ich", "es", "auf", "im", "auch", "jetzt", "heute", "monat", "jede", "jeden", "gerne"],
};
/** A reply with fewer counted words than this (after names are taken out) is never judged. */
export const WORD_CHECK_MIN_WORDS = 4;

/** The words of a text, lower case (letters, an apostrophe inside a word). */
export function textWords(text: string): string[] {
  return text.toLowerCase().match(/[a-zà-ÿ]+(?:'[a-zà-ÿ]+)?|[א-ת]+|[ء-ي]+/g) ?? [];
}

/**
 * The language a reply is clearly written in: "he"/"ar" by letters, else one of STOP_WORDS' languages when its
 * function words clearly lead (at least 2, and at least twice the next language); null when it is not clear (a short
 * reply, numbers, names). `ignore`: words never counted (the product names given to the call).
 */
export function replyLanguageOf(text: string, ignore: ReadonlySet<string> = new Set()): string | null {
  const words = textWords(text).filter((w) => !ignore.has(w));
  if (words.length < WORD_CHECK_MIN_WORDS) return null;
  const script = replyScript(words.join(" "));
  if (script === "he" || script === "ar") return script;
  if (script !== "latin") return null;
  const scores = (Object.keys(STOP_WORDS) as (keyof typeof STOP_WORDS)[])
    .map((l) => ({ l, n: words.filter((w) => STOP_WORDS[l].includes(w)).length }))
    .sort((a, b) => b.n - a.n);
  const [best, next] = scores;
  return best.n >= 2 && best.n >= 2 * next.n ? best.l : null;
}

/** The words of the product names given to the call (lower case): never counted by replyLanguageOf. */
export function namesToIgnore(names: readonly (string | null | undefined)[]): Set<string> {
  return new Set(names.flatMap((n) => (n ? textWords(n) : [])));
}

/**
 * A reply clearly in another language than the call's (the language lock): that language ("es", "he", …), or null.
 * A call language with no word list (Russian, Chinese, …) is judged by script only.
 */
export function replyLanguageDrift(reply: string, call: string, ignore: ReadonlySet<string> = new Set()): string | null {
  const want = baseLanguage(call);
  const got = replyLanguageOf(reply, ignore);
  if (!got || got === want) return null;
  if (got === "he" || got === "ar") return scriptOf(want) === got ? null : got;
  // A Latin-script reply: judged against a call language with a word list; else only a change of script counts.
  if (want in STOP_WORDS) return got;
  return scriptOf(want) === "latin" ? null : got;
}
