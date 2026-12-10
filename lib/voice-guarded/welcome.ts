/**
 * Call wiring v2 (test calls; CALL_WIRING_V2_FOR_BUYER_CALLS, lib/voice/settings.ts), B3 (owner-approved, 28 Nov 2026):
 * fixed sentences only where a mistake costs (design-123/sentences.md).
 * (a) The welcome is a checklist: the agent's name, the seller, "automated assistant", the recording notice word for
 *     word when the call is recorded (the one fixed sentence), what the buyer asked about when known, and the opening
 *     question, with the written opener as the source. Owner decision, 10 Dec 2026: the opening question and the topic
 *     of the written opener are required as written (translated when the call is in another language); the rest is
 *     said in the agent's own words. The pick-up line of a call that continues a chat is free: pick up where the chat
 *     was, in one or two sentences.
 * (c) The recording notice is marked as said only when the agent's actual first line contained it (normalised text;
 *     a line cut before the notice finished does not count, and the next call says it again).
 * The opt-out reply, the card-number reply and the held-quote line stay fixed (lib/voice/engine.ts).
 * Free recording notice (FREE_RECORDING_NOTICE_FOR_BUYER_CALLS, lib/voice/settings.ts; test calls, 29 Nov 2026): the
 * notice item is asked for in the agent's own words (no quoted sentence), the first line counts as having said it when
 * it mentions recording (mentionsRecording), and a first line without it gets one ask after it (lib/voice/engine.ts).
 * Notice in the reference opener (recorded test calls, owner-approved 1 Dec 2026): live, the model said the written
 * opener word for word, and that opener had no recording sentence, so the notice came only with the ask after it
 * (~10 s later). On a recorded test call whose notice is still to be said, the reference opener the model sees (in the
 * welcome checklist and in the instructions' opener line) carries the notice right after its first sentence
 * (openerWithNotice), and the checklist's notice item says it is required in the first line. The ask after it and the
 * meaning check stay as the backup.
 */
import { t, isLocale } from "@/lib/i18n";

export type Welcome = { agent: string; seller: string; topic: string | null; opener: string };

const name = (code: string) => {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
};

/** What the buyer asked about, as the written opener names it ("You asked about <topic>."), or null. */
export function topicOf(opener: string, language: string): string | null {
  const lang = isLocale(language) ? language : "en";
  const MARK = "\u0000";
  const [pre, post] = t("buyer.opener.asked_about", { interest: MARK }, lang).split(MARK);
  if (post === undefined) return null;
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`${esc(pre)}(.+?)${esc(post)}`, "u").exec(opener);
  return m ? m[1].replace(/<\/?bdi>/g, "").trim() || null : null;
}

/**
 * The free recording notice (FREE_RECORDING_NOTICE_FOR_BUYER_CALLS, lib/voice/settings.ts; test calls): what the
 * notice is, asked for in the agent's own words (no quoted sentence: quoted text made the voice switch to a reading
 * delivery, 29 Nov 2026).
 */
const FREE_NOTICE = "that calls may be recorded for quality review";

/** The end of the line's first sentence (its greeting and introduction), or -1 when it has only one. */
function firstSentenceEnd(line: string): number {
  const m = /[.!?](?=\s+\S)/.exec(line);
  return m ? m.index + 1 : -1;
}

/**
 * The written opener with the recording sentence right after its first sentence (the name and "automated assistant"):
 * "Hi Test, this is Maya, the automated assistant of Polar Demo. <notice> You asked about…". An opener of one sentence
 * gets it at the end. Pure.
 */
export function openerWithNotice(opener: string, notice: string): string {
  const cut = firstSentenceEnd(opener);
  return cut > 0 ? `${opener.slice(0, cut)} ${notice} ${opener.slice(cut).trim()}` : `${opener}${opener ? " " : ""}${notice}`;
}

/**
 * The fresh call's first prompt: the checklist (`notice`: the recording sentence when it is to be said; `free`: the
 * notice asked for in the agent's own words instead of word for word; `noticeInOpener`: a recorded test call, whose
 * reference opener carries the notice after its first sentence and whose notice item is required in the first line).
 */
export function welcomePrompt(w: Welcome, o: { notice: string | null; language: string; free?: boolean; noticeInOpener?: boolean }): string {
  const lang = name(o.language);
  const inOpener = !!o.notice && !!o.noticeInOpener;
  const freeItem = inOpener
    ? `- right after your name, required in this first line (not later): ${FREE_NOTICE}, in your own words, in ${lang}, as one short plain sentence, as in the written opener below;`
    : `- right after your name (required): ${FREE_NOTICE}, in your own words, in ${lang}, as one short plain sentence;`;
  const opener = inOpener ? openerWithNotice(w.opener, o.notice!) : w.opener;
  const lines = [
    `The call has just connected. Speak first, in one short turn, in ${lang}. Say, in your own words and in this order:`,
    `- your name, ${w.agent}, and that you are the automated assistant of ${w.seller};`,
    ...(o.notice && o.free ? [freeItem] : []),
    ...(o.notice && !o.free ? [`- this sentence, word for word${/^(en|he)\b/i.test(o.language) ? "" : ` (in ${lang})`}: "${o.notice}"`] : []),
    // The topic as the written opener names it is buyer-facing ("monitoring your fridge temperatures"): the model words
    // it itself from the opener (the playbook's topics are written that way too, so there is no neutral source).
    ...(w.topic ? ["- the topic they asked about, as the written opener below names it (required);"] : []),
    "- the opening question of the written opener below, as written (required; translate it only if you speak another language). Do not replace it with a question of your own.",
    `Nothing else: no offer, no price and no second question. The topic and the question come from the written opener: "${opener}"`,
  ];
  return lines.join("\n");
}

/** A call that continues a chat: the free pick-up line (the notice first when it is to be said). */
export function pickUpPrompt(o: { notice: string | null; language: string; free?: boolean }): string {
  const lang = name(o.language);
  return [
    "The call has just connected; the buyer switched the chat to voice. Do not greet them as if new, do not introduce yourself and do not say you are an automated assistant.",
    ...(o.notice && o.free ? [`First say (required) ${FREE_NOTICE}, in your own words, in ${lang}, as one short plain sentence.`] : []),
    ...(o.notice && !o.free ? [`First say this sentence, word for word${/^(en|he)\b/i.test(o.language) ? "" : ` (in ${lang})`}: "${o.notice}"`] : []),
    `Then pick up where the chat was: answer the buyer's last open message or re-ask your last open question, in one or two sentences, in ${lang}.`,
  ].join("\n");
}

/** Classic's line naming the opener in the instructions, and its test-call form (the opener as the reference). */
export const OPENER_LINE_FROM = "Your opening line, which you say first when the call connects: \"";
export const OPENER_LINE_TO = "Your written opener, for reference only (when the call connects you say your welcome in your own words, as the system asks): \"";
export const CONNECT_LINE_FROM = "When the call connects, say your opening line, then listen.";
export const CONNECT_LINE_TO = "When the call connects, say your welcome as the system asks, then listen.";

/**
 * The instructions of a fresh test call with the opener named as the reference (pure; other text as it is).
 * `notice` (a recorded test call whose notice is still to be said): the reference opener carries it after its first
 * sentence (openerWithNotice).
 */
export function welcomeInstructions(text: string, notice?: string | null): string {
  const out = text.split(OPENER_LINE_FROM).join(OPENER_LINE_TO).split(CONNECT_LINE_FROM).join(CONNECT_LINE_TO);
  if (!notice) return out;
  const at = out.indexOf(OPENER_LINE_TO);
  if (at < 0) return out;
  const start = at + OPENER_LINE_TO.length;
  const nl = out.indexOf("\"\n", start);
  const end = nl >= 0 ? nl : out.lastIndexOf("\"");
  if (end < start) return out;
  return `${out.slice(0, start)}${openerWithNotice(out.slice(start, end), notice)}${out.slice(end)}`;
}

/**
 * The fixed card-number reply worded for a call (sentences.md #8: the chat's "don't send card details here" on a call).
 * Still said exactly as written (legal and money: card data).
 */
export const CALL_CARD_REPLY: Record<string, string> = {
  en: "For your security, please don't share card details on this call. You'll pay on a secure page from the order form link.",
  he: "לביטחונך, אין למסור פרטי כרטיס בשיחה. התשלום מתבצע בעמוד מאובטח דרך הקישור לטופס ההזמנה.",
};

/** Letters and digits only, lower case, single spaces (Hebrew points and accents off). */
const normal = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Whether a line said the notice (the whole sentence, normalised). */
export function lineHasNotice(line: string, notice: string): boolean {
  const n = normal(notice);
  return !!n && ` ${normal(line)} `.includes(` ${n} `);
}

/**
 * The free recording notice: whether a line said it, by meaning (it mentions recording), not by exact text. English:
 * record, records, recorded, recording(s); Hebrew: the forms of הקלטה / מוקלט / מוקלטות / להקליט (prefixes ו ש ה ב ל
 * כ מ allowed). Another language: null (not checked here; the notice is marked as said when it is asked for).
 */
export function mentionsRecording(line: string, language: string): boolean | null {
  const text = normal(line);
  if (/^en\b/i.test(language)) return /(^| )(record|records|recorded|recording|recordings)( |$)/.test(text);
  if (/^he\b/i.test(language)) return /(^| )[ושהבלכמ]{0,3}(הקלט|מוקלט|הוקלט|מקליט|הקליט|נקליט)/u.test(text);
  return null;
}

/**
 * The ask after a first line that did not say the notice (free recording notice; a "must" response request): only that
 * calls may be recorded, in the agent's own words, and not the answer for a buyer who asks about the recording (live,
 * 30 Nov 2026: the ask made the agent say that stored answer).
 */
export function noticeAfterPrompt(sayIn: string): string {
  return `You did not say at the start of the call ${FREE_NOTICE}. Tell the buyer briefly, in your own words, in one short plain sentence, only ${FREE_NOTICE}. Do not use the answer for when a buyer asks about the recording. Then stop and wait for the buyer. ${sayIn}`;
}
