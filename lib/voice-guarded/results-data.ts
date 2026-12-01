/**
 * Results as data (owner decision, 1 Dec 2026; voice TEST calls, call wiring v2, the lean prompt): a tool result given
 * to the voice model carries FACTS and short labels, never a sentence the model could repeat aloud. Live evidence: a
 * Gemini call read an end_call instruction sentence aloud, and ignored the create_quote message ("Tell the buyer, in
 * your own words: each item with its price first, then the totals last…") because the data put the totals first.
 *
 * Words that must be said as they are (the opt-out reply, the held quote's line) stay exact, as data: `say_exactly`.
 * The call's language is a field (`reply_language`), never a "Say it in Hebrew…" suffix. Keys and labels are English;
 * the model answers in the call's language. Buyer calls keep their sentence results byte for byte (the engine
 * applies these only on a test call with a profile). Pure.
 */

/** Fields of the tool's own result that carry a sentence for the model (dropped from a data result). */
const SENTENCE_FIELDS = ["message", "kept_message", "cannot_remove_message", "reply"] as const;

/** The result without its sentence fields. */
export function withoutSentences(result: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(result).filter(([k]) => !(SENTENCE_FIELDS as readonly string[]).includes(k)));
}

/** After hand_off_to_human (test calls): the team gets back to the buyer, the call goes on (HANDOFF_RESULT_MESSAGE as data). */
export function handoffForCall(result: Record<string, unknown>): Record<string, unknown> {
  return {
    ...withoutSentences(result), handed_off: true, team_gets_back_to_buyer: true, buyer_told: false, selling: "stopped",
    call: "goes on until the buyer says goodbye", at_goodbye: "a short goodbye, then end_call",
  };
}

/** After send_order_form (test calls): the link is in the chat, the agent stays on the line (ORDER_FORM_IN_CHAT_MESSAGE as data). */
export function orderFormInChatForCall(result: Record<string, unknown>): Record<string, unknown> {
  return {
    ...withoutSentences(result), link: "shown in the chat", form_in_chat: true, buyer_fills: ["company details", "sign", "pay"],
    you_stay_on_line: true, read_link_aloud: false, call: "goes on", while_buyer_fills: "quiet until the buyer speaks",
  };
}

/** send_order_form while the quote waits for the team's approval (HELD_FORM_MESSAGE as data). */
export const HELD_FORM_DATA = { form_sent: false, why: "the quote waits for the team's approval", team: "checking the price", buyer_told: false } as const;

/** The held quote's labels (HELD_QUOTE_MESSAGE as data): say_exactly carries the line to say. */
export const HELD_QUOTE_DATA = {
  quote_held: true, final: false, sent: false, waits_for: "the team's approval", prices_to_say: "none (not from check_fit either)",
  quote_in_chat: false, order_form: "not until the app says it was approved",
} as const;

/** record_opt_out (test calls): the exact reply as say_exactly, nothing else to say. */
export function optOutForCall(result: Record<string, unknown>, reply: string): Record<string, unknown> {
  return { ...withoutSentences(result), opted_out: true, contacted_again: false, say_exactly: reply, say_nothing_else: true };
}

/** A tool that threw (the engine's "Tell the buyer you will check and get back to them." as data). */
export const TOOL_FAILED_DATA = { ok: false, error: "tool failed", next: "check and get back to the buyer" } as const;

/** A ready quote's fallback when its item-by-item data could not be built: the fixed summary (say_this) and labels. */
export function guardedQuoteForCall(result: Record<string, unknown>, summary: string): Record<string, unknown> {
  return { ...withoutSentences(result), say_this: summary, quote_in_chat: true, amounts: "say as written", after_quote: "one closing question" };
}

/** The order-form guard's refusal (FORM_NOT_AGREED as data). */
export const FORM_NOT_AGREED_DATA = {
  rule: "Not agreed yet", refused: "order form", why: "the buyer has not agreed to it yet",
  next: "offer it in one short sentence and wait for a yes; a price or other concern is answered first",
} as const;

/** What comes after a refused send_order_form, by the tool's rule (formNotSentMessage's "what happens next"). */
const FORM_NEXT: Readonly<Record<string, string>> = {
  "Before-quote fields missing": "ask the buyer for the missing details first",
  "Quote not found for this buyer": "create the quote first (create_quote)",
  "Order form is not offered by this seller": "a meeting or a hand-off instead",
};

/** A send_order_form that did not run or failed (formNotSentMessage as data): never a success, never "the link is in the chat". */
export function formNotSentForCall(result: Record<string, unknown>): Record<string, unknown> {
  const why = typeof result.why === "string" ? result.why : typeof result.rule === "string" ? result.rule : typeof result.error === "string" ? result.error : "it could not be sent";
  const rule = typeof result.rule === "string" ? result.rule : "";
  return {
    ...withoutSentences(result), form_sent: false, form_in_chat: false, why,
    next: typeof result.next === "string" ? result.next : FORM_NEXT[rule] ?? "what happens next, in one short sentence",
  };
}

/** A create_quote refused for missing facts (refusedQuoteMessage as data): no total may be said. */
export function refusedQuoteForCall(result: Record<string, unknown>, missing: readonly string[]): Record<string, unknown> {
  return {
    ...withoutSentences(result), refused: "quote", why: "facts not saved yet", missing: [...missing],
    next: "already told: save with update_deal_state updates, then create_quote again; not told: ask in one short question",
    prices_to_say: "none until create_quote makes a quote",
  };
}

/** The removal guard's refusal on a test call (removalKeepLine as data). */
export function removalKeepForCall(items: readonly string[], perSite: boolean) {
  return {
    rule: "Removal not asked", refused: "quote", why: "removal not asked by the buyer", keep: [...items],
    required: perSite ? "for each site" : "part of this order", next: "the same quote again, with that line",
    offer_removal: false, mention_to_buyer: false,
  };
}

/** The smaller-quote guard's hold on a test call (smallerQuoteHold as data). */
export function smallerQuoteHoldForCall(what: string) {
  return {
    rule: "Smaller quote not asked", refused: "quote", why: "smaller set not asked by the buyer", smaller: what, current_quote: "stays",
    offer_smaller: "only after the buyer said the price is over budget: one short question first, the quote after their yes",
    mention_to_buyer: false,
  };
}

/** update_deal_state with a lowered number kept as the buyer said (keptMessage as data, next to kept_as_buyer_said). */
export const KEPT_DATA = { changed: false, kept_until: "the buyer says the new number", smaller_offer: "becomes the quote only after the buyer accepts it" } as const;

/** The "Not booked: <why>." reason of a request_callback result (lib/agent/tools.ts words it), or null. */
const notBookedWhy = (message: unknown) => (typeof message === "string" ? /^Not booked: ([^.]+?)(?:, and the team|\.)/.exec(message)?.[1] ?? null : null);

/**
 * request_callback on a test call (its messages as data): booked (the day and time to confirm), not booked at the
 * named time (why, the free times, the link in the chat), the booking card only, or a refusal (the card in the chat or
 * nothing sent). The call goes on in every case.
 */
export function callbackForCall(result: Record<string, unknown>, o: { ok: boolean; cardPosted: boolean }): Record<string, unknown> {
  const rest = withoutSentences(result);
  if (!o.ok) {
    const why = typeof result.rule === "string" ? result.rule : typeof result.error === "string" ? result.error : "it could not be sent";
    return o.cardPosted
      ? { ...rest, booked: false, why, booking_card_in_chat: true, buyer_picks_time_on_card: true, read_link_aloud: false, call: "goes on" }
      : { ...rest, booked: false, why, link_sent: false, booking_card_in_chat: false, call: "goes on" };
  }
  if (result.booked === true) return { ...rest, booking_in_chat: true, buyer_gets_text_message: true, confirm_to_buyer: "the day and time", call: "goes on" };
  if (result.booked === false) {
    const alternatives = Array.isArray(result.alternatives) ? result.alternatives : [];
    const times = alternatives.map((a) => (a && typeof a === "object" ? String((a as { local?: unknown }).local ?? "") : "")).filter(Boolean);
    return {
      ...rest, ...(notBookedWhy(result.message) ? { why: notBookedWhy(result.message) } : {}), free_times: times, booking_link_in_chat: true,
      next: times.length ? "the buyer picks one of free_times; then request_callback again with its time" : "the buyer picks a time on the booking link in the chat",
      call: "goes on",
    };
  }
  return { ...rest, booking_card_in_chat: true, buyer_picks_time_on_card: true, read_link_aloud: false, call: "goes on" };
}

/**
 * Imperative sentence starts that a test call's result must not carry (tests use it): "Say ", "Tell the buyer", "Offer ",
 * "Do not ", "Never " and the like, at the start of a value or a sentence.
 */
export const IMPERATIVE_SENTENCE = /(?:^|[.:;!?]\s+|")(?:Say |Tell the buyer|Offer |Ask |Walk the buyer|Confirm |Do not |Never |If the buyer)/;
