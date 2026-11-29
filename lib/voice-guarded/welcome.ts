/**
 * Call wiring v2 (test calls; CALL_WIRING_V2_FOR_BUYER_CALLS, lib/voice/settings.ts), B3 (owner-approved, 28 Nov 2026):
 * fixed sentences only where a mistake costs (design-123/sentences.md).
 * (a) The welcome is a checklist: the agent's name, the seller, "automated assistant", the recording notice word for
 *     word when the call is recorded (the one fixed sentence), what the buyer asked about when known, and one opening
 *     question, with the written opener as the reference; the agent phrases it. The pick-up line of a call that
 *     continues a chat is free: pick up where the chat was, in one or two sentences.
 * (c) The recording notice is marked as said only when the agent's actual first line contained it (normalised text;
 *     a line cut before the notice finished does not count, and the next call says it again).
 * The opt-out reply, the card-number reply and the held-quote line stay fixed (lib/voice/engine.ts).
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

/** The fresh call's first prompt: the checklist (`notice`: the recording sentence when it is to be said). */
export function welcomePrompt(w: Welcome, o: { notice: string | null; language: string }): string {
  const lang = name(o.language);
  const lines = [
    `The call has just connected. Speak first, in one short turn, in ${lang}. Say, in your own words and in this order:`,
    `- your name, ${w.agent}, and that you are the automated assistant of ${w.seller};`,
    ...(o.notice ? [`- this sentence, word for word${/^(en|he)\b/i.test(o.language) ? "" : ` (in ${lang})`}: "${o.notice}"`] : []),
    // The topic as the written opener names it is buyer-facing ("monitoring your fridge temperatures"): the model words
    // it itself from the opener (the playbook's topics are written that way too, so there is no neutral source).
    ...(w.topic ? ["- the topic they asked about, as in the written opener below;"] : []),
    "- one opening question.",
    `Nothing else: no offer, no price and no second question. The written opener, for reference: "${w.opener}"`,
  ];
  return lines.join("\n");
}

/** A call that continues a chat: the free pick-up line (the notice first when it is to be said). */
export function pickUpPrompt(o: { notice: string | null; language: string }): string {
  const lang = name(o.language);
  return [
    "The call has just connected; the buyer switched the chat to voice. Do not greet them as if new, do not introduce yourself and do not say you are an automated assistant.",
    ...(o.notice ? [`First say this sentence, word for word${/^(en|he)\b/i.test(o.language) ? "" : ` (in ${lang})`}: "${o.notice}"`] : []),
    `Then pick up where the chat was: answer the buyer's last open message or re-ask your last open question, in one or two sentences, in ${lang}.`,
  ].join("\n");
}

/** Classic's line naming the opener in the instructions, and its test-call form (the opener as the reference). */
export const OPENER_LINE_FROM = "Your opening line, which you say first when the call connects: \"";
export const OPENER_LINE_TO = "Your written opener, for reference only (when the call connects you say your welcome in your own words, as the system asks): \"";
export const CONNECT_LINE_FROM = "When the call connects, say your opening line, then listen.";
export const CONNECT_LINE_TO = "When the call connects, say your welcome as the system asks, then listen.";

/** The instructions of a fresh test call with the opener named as the reference (pure; other text as it is). */
export const welcomeInstructions = (text: string) => text.split(OPENER_LINE_FROM).join(OPENER_LINE_TO).split(CONNECT_LINE_FROM).join(CONNECT_LINE_TO);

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
