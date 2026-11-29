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
