/**
 * Lean call instructions (owner-approved, 30 Nov 2026; every voice test call since 1 Dec 2026, VOICE_LEAN_FOR_TEST_CALLS
 * in lib/voice/settings.ts; off, a test call whose conversation carries the lean prompt's marker, `testlab.prompt_v2`,
 * lib/agent/v2/switch.ts) speaks from the V2 stable prompt (lib/agent/v2/prompt.ts
 * stableSystemPromptV2, the same text a lean test-lab chat reads) instead of Classic's call prompt (today's chat prompt
 * with ~77 replacements). Buyer calls never run it while VOICE_LEAN_PROMPT_FOR_BUYER_CALLS is off (lib/voice/settings.ts).
 *
 * The instructions are built from three parts, all pure:
 * 1. The head of today's test-call instructions when it has one: the GPT tool rules (GPT-Realtime models only).
 * 2. The V2 stable prompt with a few chat-only sentences put into call words (LEAN_V2_SWAPS), and a short voice block
 *    ("## On a voice call (always)") right before "## Seller playbook": a few lean lines (LEAN_VOICE_LINES) plus the
 *    call-only lines of today's test call taken word for word from that call's own instructions (LEAN_KEPT_LINES:
 *    the language rule, no internals, natural voice, tools before words, tool results not quoted, hand-off, end_call,
 *    the order form, the recording rule, ...), so their wording has one source. A line said twice is said once
 *    (owner-approved cuts, 4 Dec 2026: LEAN_DROPPED_LINES, and the merges in LEAN_V2_SWAPS).
 * 3. The dynamic tail of today's test call, from "## Stage now" to the end, as it is (less two repeated lines: the
 *    products header's SKU sentence and "Conversation language"): the call-worded stage block
 *    (the same block update_deal_state's results carry on this call), names and the welcome reference, what is known,
 *    the open objection in plain words, the conversation's facts and the whole conversation, the plain product names,
 *    and "## This call" (the welcome / pick-up line, the call's language, the pace).
 * Everything code-side stays as on any test call (tool results with the stage, cards on save, quote flow, quantity and
 * figure guards, output queue, language lock, natural voice, one speaker, free recording notice).
 */
import type { Db } from "@/db/types";
import type { AgentVersion, Conversation, DealState, Lead, SellerAccount } from "@/db/schema";
import { hasPromptV2Marker } from "@/lib/agent/v2/switch";
import { stableSystemPromptV2 } from "@/lib/agent/v2/prompt";
import { leadContactSettings } from "@/lib/markets/lead-settings";
import { callWiringV2For, VOICE_LEAN_FOR_TEST_CALLS, VOICE_LEAN_PROMPT_FOR_BUYER_CALLS, voiceLeanFor } from "@/lib/voice/settings";
import type { VoiceCallContext } from "@/lib/voice/instructions";
import type { TranscriptLine } from "@/lib/voice-classic/instructions";
import {
  CLASSIC_FORM_NOTE_LINE_START, CLASSIC_NO_ANNOUNCE_LINE, loadGuardedInstructions, NATURAL_VOICE_LINE, NO_INTERNALS_LINE, READ_AS_GIVEN_LINE, TOOL_RESULTS_LINE, toolResultsLine, TOOLS_FIRST_LINE,
} from "./instructions";
import { applySwaps, type Swap } from "./quote-flow";
import { salesProfileFor, withSalesProfile } from "@/lib/voice/sales-profile";

/** A chat-only sentence of the V2 stable prompt in its call form. `find` is literal unless it is a RegExp. */
export type LeanSwap = { readonly label: string; readonly find: string | RegExp; readonly to: string };

/** The V2 sentences a call says differently (each must match once on a normal playbook; tests pin it on the demo). */
export const LEAN_V2_SWAPS: readonly LeanSwap[] = [
  { label: "channel", find: "talking with a business buyer on a messaging channel.", to: "talking with a business buyer on a live voice call." },
  {
    label: "stage now",
    find: "Each turn, after these instructions, \"Stage now\" says where this conversation stands, the detail of that step, what is already done and what is still missing.",
    to: "\"Stage now\", at the end of these instructions and in update_deal_state results, says where this conversation stands (1 Open, 2 Understand, 3 Recommend, 4 Quote and close, 5 Order form, 6 After), what to do now and what is still missing: follow the newest one.",
  },
  { label: "one question", find: "- One question per message, at the end,", to: "- One question per turn, at the end," },
  {
    label: "short",
    find: "- Short. Match the buyer's length. Plain chat text: no Markdown, bold, headings or lists. Introduce yourself only once; no filler openings.",
    to: "- Short and spoken (see \"On a voice call\"). Introduce yourself only once; no filler openings.",
  },
  { label: "reply_needed", find: "- A result with reply_needed false needs no words from you: the app sends the buyer what is needed.\n", to: "" },
  // Plain names said once (no plain-names line in the voice block, no header line over "Products in plain words").
  {
    label: "plain names",
    find: "Products by their plain names (plain_name, value from the lookups), never by SKU or product code; technical detail only when asked.",
    to: "Products by their plain names (plain_name, value from the lookups, \"Products in plain words\"), never by SKU or product code; SKUs and product codes are for tool calls and the quote only. Technical detail only when asked.",
  },
  // Opt-out said once: the call's own opt-out line (say only the reply) merged in.
  {
    label: "opt-out",
    find: "- Opt-out: when the buyer asks not to be contacted, in any wording or language, call record_opt_out at once and stop selling.",
    to: "- Opt-out: when the buyer says stop or asks not to be contacted, in any wording or language, call record_opt_out at once, stop selling and say only the reply it gives you.",
  },
  // Card details said once: the call's card-number line merged in.
  {
    label: "card details",
    find: "- Never ask for or accept payment card details in chat; payment happens on a secure page.",
    to: "- Never ask for or accept payment card details on the call; if the buyer starts reading out a card number, stop them politely. Payment is only on the secure page from the order form.",
  },
  // Prices said once: the call's "only from create_quote or check_offer" merged in.
  {
    label: "price asked",
    find: "- Prices reach you only once the buyer confirmed the recommendation, asked the price, or has a quote. When the buyer asks the price first, record price_asked with update_deal_state before you look prices up.",
    to: "- Prices reach you only once the buyer confirmed the recommendation, asked the price, or has a quote; on a call, state a price, total or discount only from create_quote or check_offer, never before the quote is made. When the buyer asks the price first, record price_asked with update_deal_state.",
  },
  // The call's update_deal_state has no `done` (the call's tools are today's).
  { label: "done", find: "- What your reply does: record it in update_deal_state done (a recommendation given, the order form offered), so it is not repeated.\n", to: "" },
  // The approved exception not in the price: said once, in the playbook's exceptions line ("exception held" below).
  {
    label: "held quote",
    find: "- A quote waiting for the seller's approval has no final prices: state none of them. An approved exception is not in the price until the team confirms it: never say the quote includes it.",
    to: "- A quote waiting for the seller's approval has no final prices: state none of them.",
  },
  // Code-side guards (prices and discounts from the tools, markets, automatic lines, checked figures): nothing to act on.
  { label: "enforced by the app", find: /^- Enforced by the app: [^\n]*\n?/m, to: "" },
  // The call's language rule is in the voice block (switch_language); SKUs are never said on a call.
  { label: "language", find: /^- Answer in the buyer's language \([^)\n]*\)\. Product names and SKUs stay as they are\.\n/m, to: "" },
  {
    label: "exception held",
    find: "A quote that uses one takes its id (create_quote exception) and waits for the seller's approval.",
    to: "A quote that uses one takes its id (create_quote exception) and waits for the seller's approval: never say the price already includes it; say the team will confirm the updated price.",
  },
  { label: "form fields", find: "Filled in the order form: never ask in chat; the buyer fills it in the form.", to: "Filled in the order form: never ask on the call; the buyer fills it in the form." },
  { label: "open question", find: "never pause the chat for one open question.", to: "never pause or end the call for one open question." },
];

/** The lean call's own lines (the rules today's test call has elsewhere, said once and short). */
export const LEAN_VOICE_LINES = {
  spoken: "- This is a phone call: one or two short spoken sentences per turn (a recommendation up to four; a quote: every part its result gives you to say, in that order), matching the buyer's length. Spoken words only: no lists, no Markdown, no emoji; never read links or URLs aloud. Say numbers in words, as a person says them; say a total once.",
  catalog: "- Before you recommend products, look them up with search_catalog (it gives no prices on a call); create_quote checks combinations itself.",
  delivery: "- Delivery: only from the estimate check_fit or create_quote gives, always with \"about\"; never promise an exact date.",
  askTeam: "- ask_team runs silently: never tell the buyer you sent a question or that you are waiting for an answer.",
  callback: "- request_callback (a call with a person): give it a brief (what the buyer wants to cover, what the person should have ready) and the time the buyer named, if any. Then tell the buyer in your own words what its result shows (the booked time, the free times, or the booking card in the chat) and ask if there is anything else you can help with: this call goes on.",
} as const;

/**
 * The call-only lines of today's test call kept word for word, by their start, in this order (a line the call does not
 * have, such as the recording rule on an unrecorded call or natural voice on a text-output call, is simply absent).
 */
export const LEAN_KEPT_LINES: readonly string[] = [
  "- Language: this call is in ",
  "- Stay in ",
  "- When you are not sure which language the buyer wants",
  "- If the buyer asks for a language this seller does not sell in",
  NO_INTERNALS_LINE,
  NATURAL_VOICE_LINE,
  TOOLS_FIRST_LINE,
  TOOL_RESULTS_LINE,
  "- If the buyer interrupts you",
  "- An answer under \"Questions sent to the team\"",
  "- Times: say them naturally",
  "- After hand_off_to_human",
  "- If the buyer asks to end the call",
  "- After send_order_form",
  "- When the buyer asks about the order form",
  "- If the buyer asks whether this call is recorded",
];

/**
 * Today's call lines the lean call leaves out, said elsewhere already (pure duplicates; owner-approved cuts, 4 Dec 2026):
 * - READ_AS_GIVEN_LINE: the tool-results line says which words are said as written (say_this among them);
 * - CLASSIC_NO_ANNOUNCE_LINE: tools before words ("say nothing before them");
 * - the opt-out and card-number lines: merged into "Before you act" (LEAN_V2_SWAPS "opt-out", "card details");
 * - the time limit: the engine's own time-limit prompt says it when it is time (lib/voice/engine.ts limitPrompt).
 * The order form's system-note line is merged into the order_form_status line (FORM_NOTE_* below).
 */
export const LEAN_DROPPED_LINES: readonly string[] = [
  READ_AS_GIVEN_LINE,
  CLASSIC_NO_ANNOUNCE_LINE,
  "- If the buyer says stop or asks not to be contacted",
  "- If the buyer starts reading out a card number",
  "- Near the time limit",
];

/** The order form's system-note line, and its last two sentences the order_form_status line already says. */
const FORM_NOTE_START = CLASSIC_FORM_NOTE_LINE_START;
const FORM_NOTE_REPEAT = " When the buyer asks about the form, help with the step they are on. Never ask for or repeat card or payment details.";

/** The language rule's switch criteria the switch_language tool's own description carries (lib/voice/tool-schema.ts). */
const SWITCH_CRITERIA = "One stray word, a name, or unclear audio is never a reason to switch, and neither is a line that only looks like another language.";
const SWITCH_CRITERIA_KEPT = "A line that only looks like another language is never a reason to switch.";

/** The products header line of the tail (the plain-names rule is in "## Principles"). */
const PRODUCTS_HEAD = "\n## Products in plain words";
const PRODUCTS_HEADER_LINE = `${PRODUCTS_HEAD}\nSay the plain name to the buyer; the SKU is for tool calls and the quote only.`;

/** The tail's last line, said by the call-language lines already. */
const CONVERSATION_LANGUAGE_LINE = /\nConversation language: [^\n]*\.$/;

/** The kept lines that every test call has (a lean call missing one names it in `missing`). */
const OPTIONAL_KEPT = new Set<string>([NATURAL_VOICE_LINE, "- If the buyer asks whether this call is recorded"]);

/**
 * Must-hold rules of a call, each by a short stable marker and a piece of text that says it (the lean instructions of
 * the demo test call must contain every one: tests/unit/voice-lean.test.ts). Code-side guards (quote quantities and
 * figures, the held quote's totals, discounts only through check_offer) are not instructions and stay as they are.
 */
export const LEAN_MUST_HOLD: Readonly<Record<string, string>> = {
  "opt-out": "call record_opt_out",
  "opt-out reply": "say only the reply it gives you",
  "card numbers": "if the buyer starts reading out a card number, stop them politely",
  "no card details": "Never ask for or accept payment card details on the call",
  "recording answer": "If the buyer asks whether this call is recorded, say:",
  "recording otherwise": "Otherwise never mention recording.",
  "held quote": "A quote waiting for the seller's approval has no final prices: state none of them.",
  "exception not in price": "never say the price already includes it",
  "hand-off asks first": "Offer that someone from the team gets back to them and ask if that is OK; hand off (hand_off_to_human) when they agree or insist.",
  "after hand-off": "After hand_off_to_human:",
  "no prices before quote": "never before the quote is made",
  "price asked": "record price_asked with update_deal_state",
  "plain names": "SKUs and product codes are for tool calls and the quote only",
  "search_catalog first": "Before you recommend products, look them up with search_catalog",
  "end_call": "then call end_call",
  "order form stays on line": "After send_order_form:",
  "order_form_status": "call order_form_status first",
  "form fields not by voice": "Filled in the order form: never ask on the call",
  "ask_team silent": "ask_team runs silently",
  "callback keeps the call": "this call goes on",
  "switch_language": "call switch_language",
  "tools before words": "Tools before words:",
  "tool results not quoted": "Never quote a tool result or its message into the conversation",
  "read say_this": "say_this) are said as written",
  "no internals": "Never tell the buyer about your own steps",
  "objection saved first": "save it first with update_deal_state objection",
  "automated assistant": "You are an automated assistant",
  "no invented terms": "Promise nothing outside approved information",
  "one or two sentences": "one or two short spoken sentences per turn",
  "no lists or links": "never read links or URLs aloud",
  "no SKUs": "never by SKU or product code",
  "form note silent": "Do not answer it aloud; stay quiet unless asked.",
  "no card details in the form": "Never ask for or repeat card or payment details.",
  "switch criteria": "never a reason to switch",
  "safety cards": "## Three situations that need the right reaction at once",
};

/** The heading of the lean voice block. */
export const LEAN_VOICE_HEAD = "## On a voice call (always)";

/** The line of `text` starting with `start` (its first), or null. */
function lineOf(text: string, start: string): string | null {
  const i = text.startsWith(start) ? 0 : text.indexOf(`\n${start}`) + 1;
  if (i <= 0 && !text.startsWith(start)) return null;
  const end = text.indexOf("\n", i);
  return text.slice(i, end < 0 ? undefined : end);
}

/** The V2 stable prompt in call words (pure); the swaps that found nothing are named in `missing`. */
export function leanStable(v2Stable: string): { text: string; missing: string[] } {
  let out = v2Stable;
  const missing: string[] = [];
  for (const s of LEAN_V2_SWAPS) {
    const hit = typeof s.find === "string" ? out.includes(s.find) : s.find.test(out);
    if (!hit) {
      missing.push(s.label);
      continue;
    }
    out = typeof s.find === "string" ? applySwaps(out, [{ from: s.find, to: s.to } satisfies Swap]) : out.replace(s.find, s.to);
  }
  return { text: out, missing };
}

/**
 * The lean instructions (pure) from the V2 stable prompt of the call's version and today's test-call instructions of
 * the same call (`current`: what loadGuardedInstructions builds for it). `missing`: swaps and kept lines not found
 * (the call still starts; logged).
 */
export function leanCallInstructions(v2Stable: string, current: string): { text: string; missing: string[] } {
  const stable = leanStable(v2Stable);
  const missing = [...stable.missing];
  // 1. The GPT tool rules, as today's call has them (its first block).
  const head = current.startsWith("## Tool rules") ? current.slice(0, current.indexOf("\n\n") < 0 ? current.length : current.indexOf("\n\n")) : "";
  // 2. The voice block: the lean lines, then today's call-only lines word for word.
  const at = current.indexOf("\n## Stage now: ");
  // The up-front part of today's call (its voice block): never the tail, where a buyer's words could start a line.
  const upFront = at < 0 ? current : current.slice(0, at);
  const kept: string[] = [];
  // The tool-results line as the call has it (the result contract pilot's line while RESULT_CONTRACT_PILOT is on).
  // The order form's system note, without the two sentences the order_form_status line says: joined to that line.
  const note = lineOf(upFront, FORM_NOTE_START);
  const noteRest = note?.endsWith(FORM_NOTE_REPEAT) ? note.slice(2, -FORM_NOTE_REPEAT.length) : null;
  let noteMerged = false;
  for (const start of LEAN_KEPT_LINES.map((s) => (s === TOOL_RESULTS_LINE ? toolResultsLine() : s))) {
    const line = lineOf(upFront, start);
    if (!line) {
      if (!OPTIONAL_KEPT.has(start)) missing.push(start.slice(0, 50));
      continue;
    }
    // The switch criteria: in switch_language's description (the part it lacks stays).
    if (start === "- Stay in " && line.endsWith(SWITCH_CRITERIA)) kept.push(`${line.slice(0, -SWITCH_CRITERIA.length)}${SWITCH_CRITERIA_KEPT}`);
    else if (start === "- When the buyer asks about the order form" && noteRest) {
      kept.push(`${line} ${noteRest}`);
      noteMerged = true;
    } else kept.push(line);
  }
  // A system-note line not joined (another wording, or no order_form_status line) stays whole.
  if (note && !noteMerged) kept.push(note);
  if (!note) missing.push(FORM_NOTE_START.slice(0, 50));
  const voice = [LEAN_VOICE_HEAD, ...Object.values(LEAN_VOICE_LINES), ...kept].join("\n");
  const seller = stable.text.indexOf("\n## Seller playbook");
  const body = seller < 0 ? `${stable.text}\n\n${voice}` : `${stable.text.slice(0, seller)}\n${voice}\n${stable.text.slice(seller)}`;
  if (seller < 0) missing.push("## Seller playbook");
  // 3. The dynamic tail of today's call, as it is, without the products header line and the "Conversation language"
  // line (both said above already).
  if (at < 0) missing.push("## Stage now");
  const tail = at < 0 ? "" : current.slice(at + 1).replace(PRODUCTS_HEADER_LINE, PRODUCTS_HEAD).replace(CONVERSATION_LANGUAGE_LINE, "");
  return { text: [head, body, tail].filter(Boolean).join("\n\n"), missing };
}

/**
 * A call's instructions on the guarded engine (its profile's loader): today's (loadGuardedInstructions), or, on a lean
 * call, the lean ones built from them. A call is lean when call wiring v2 runs on it and voiceLeanFor says so: every
 * test call while VOICE_LEAN_FOR_TEST_CALLS is on (off: a test call whose conversation carries the lean prompt's
 * marker), a buyer call only once VOICE_LEAN_PROMPT_FOR_BUYER_CALLS is on. A buyer call reads no marker: its
 * instructions are today's, byte for byte.
 */
export async function loadCallInstructions(
  db: Db,
  a: { account: SellerAccount; version: AgentVersion; conv: Conversation; lead: Lead; deal: DealState | null; now: Date },
  opts: { recap?: TranscriptLine[]; resumed?: boolean; woke?: boolean; recorded?: boolean; modelId?: string | null; isTest?: boolean; language?: string; naturalVoice?: boolean; noticeInOpener?: boolean } = {},
): Promise<VoiceCallContext> {
  const ctx = await loadGuardedInstructions(db, a, opts);
  const isTest = opts.isTest ?? false;
  // The sales profile (test calls only: lib/voice/sales-profile.ts): one "How you sound" block. None: unchanged.
  const profile = salesProfileFor(a.version.voiceSettings, isTest);
  const profiled = (c: VoiceCallContext): VoiceCallContext => {
    if (!profile) return c;
    const instructions = withSalesProfile(c.instructions, profile, LEAN_VOICE_HEAD);
    return { ...c, instructions, salesProfile: profile, ...(c.lean ? { lean: { ...c.lean, chars: instructions.length } } : {}) };
  };
  if (!callWiringV2For(isTest)) return profiled(ctx);
  // The marker is read only when it decides anything: with VOICE_LEAN_FOR_TEST_CALLS on, every test call is lean.
  const marked = isTest && !VOICE_LEAN_FOR_TEST_CALLS ? await hasPromptV2Marker(db, a.account.id, a.conv).catch(() => false) : false;
  if (!voiceLeanFor(isTest, marked, VOICE_LEAN_PROMPT_FOR_BUYER_CALLS, VOICE_LEAN_FOR_TEST_CALLS)) return profiled(ctx);
  const contact = await leadContactSettings(db, a.account, a.lead.marketId).catch(() => null);
  const v2 = stableSystemPromptV2(a.version.playbook, { tradeName: a.account.tradeName, currency: a.account.currency, languages: contact?.languages ?? a.account.languages ?? [] });
  const lean = leanCallInstructions(v2, ctx.instructions);
  return profiled({ ...ctx, instructions: lean.text, lean: { chars: lean.text.length, missing: lean.missing } });
}
