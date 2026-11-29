/**
 * V2 chat (lib/agent/v2/switch.ts): the tools as a V2 chat's model reads them. The same tools, schemas and handlers
 * (lib/agent/tools.ts runTool, unchanged): only what the model reads differs.
 * - Descriptions carry the detail that left the stable prompt (delivery, follow-up, booking, ask_team, order form,
 *   the quote close), and update_deal_state takes `done` (what the reply does: a recommendation given, the order
 *   form offered), stored under reserved keys.
 * - Results are state, not lines to say: every "Tell the buyer…" message becomes fields (v2ResultForModel); a result
 *   that needs no words from the agent says reply_needed: false. The stored result (trace, figure check, offers) is
 *   today's result, unchanged: the V2 view is made for the model only, here and when the history replays it.
 * The fixed texts the app inserts stay (opt-out reply, card reply, hand-off line, figure note, opener, cards).
 */
import type { ToolDef } from "../llm";
import { HELD_EXCEPTION_MESSAGE, OFFER_NONE_MESSAGE, OFFER_OK_MESSAGE, TOOL_DEFS } from "../tools";
import { DONE_VALUES } from "./stage";

/** Descriptions V2 replaces (the rest are today's). */
export const V2_DESCRIPTIONS: Record<string, string> = {
  search_catalog: "Search the seller's catalog for the buyer's market. Returns products with SKU, plain_name (what to call it in chat), value (what the buyer gets), unit and availability. Prices (one-time and recurring, with their VAT basis) come only once the buyer confirmed the recommendation or asked for the price; until then `prices` says they are withheld. An item can have a one-time price, a recurring price (per month or per year), or both: say which is which. Items with sold_here=false are not sold in the buyer's market. Use before recommending any product.",
  check_fit: "Check a set of products against the seller's fit rules (what must be sold together, limits per unit) for the buyer's market. Returns problems, advice, lines added automatically (such as setup fees) and the delivery estimate; line prices and totals (before VAT, VAT, including VAT) only once prices may be shown, else `prices` says they are withheld. delivery is the only source for delivery times: dates in the buyer's language, always as an estimate (\"about\"); \"not set\" means there is no estimate (look the question up with lookup_knowledge, then ask_team). A buyer who needs delivery before the estimate starts: no agreement from you; that is a hand-off with reason \"delivery deadline\".",
  ask_team: "Send a question you have no approved answer for to the seller's team, silently: the buyer is not told and the conversation does not pause. Look it up with lookup_knowledge first. The team answers in their list; the answer then shows in your context under \"Questions sent to the team\" (use it at a natural point), and if the buyer has gone quiet the app sends it to them. Call again with the same question when the buyer says whether it is a must-have. Not a hand-off.",
  update_deal_state: "Record what you learned about the deal, the objection you handle, the two facts that move the conversation forward, the questions you ask and what your reply does. Keys must be deal-state field keys from your instructions. provenance: buyer = the buyer said it; inferred = you concluded it. The result gives the stage as it is now and, for a saved open objection, its card (objection_card).",
  create_quote: "Create a quote priced by the server from the price list of the buyer's market. A ready quote goes to the buyer as the app's quote card (lines, VAT, totals, valid-until date) above your reply; the result says what the card shows and what is not done yet (the order form). Your reply is the close: the next step (the order form), the delivery from delivery_by, and any assumption you quoted on; the card already gives the figures. Refused with the missing fields while a field needed for the quote is unknown and was asked fewer than two times (after two, quote on an assumption with `assumed`), or if an item is not sold in the buyer's market. A discount comes only from check_offer: pass its offer id as offer, with exactly its lines and discount_percent; anything else is refused. The buyer's first quote never has a discount. A discount above what check_offer returned (offer null) goes to the seller for approval. Pass a headline: one short line on what the buyer gets, in the buyer's language, no prices (it tops the quote card).",
  send_order_form: "Send the buyer the personal link to the seller's order form for a ready quote, where they fill in their company details, sign and pay. Use it when the buyer agrees to the close. The app puts the link on its own line in your reply. Company and signer details are collected in the form, never in chat. Refused if the quote waits for the seller's approval, expired, or the buyer opted out.",
  check_payment: "Check whether the buyer signed the order form and paid. Use when the buyer says they signed or paid, or asks about their order. Only `paid: true` means the order is paid.",
  record_opt_out: "Record that the buyer does not want to be contacted any more, in any wording or language. Opts the buyer out and closes the chat; the app sends the buyer the fixed opt-out reply.",
  schedule_follow_up: "Schedule the time you agreed with the buyer to come back to them yourself (they need time to think, or it is not a good moment). You may propose a time inside contact hours; the buyer may name any time. At that time the app texts the buyer a link back to this chat, where they can write or talk to you by voice; you cannot phone them. Use it also when the buyer asks you to call or write at a time. One per buyer: a new call replaces the earlier time. Refused outside 15 minutes to 30 days ahead; a time you proposed outside contact hours returns the nearest allowed time instead. A meeting with a person follows the seller's meeting rule, not this tool.",
  request_callback: "Send the buyer a booking card in the chat to book a call with a person on the seller's team (call_with in the result). The buyer picks a time from the team's free slots; the team sees the booking with your brief. When the buyer named a time, pass it as time: a free slot is booked at once; otherwise nothing is booked and the result gives the nearest free times. The card is sent either way. The conversation stays with you until the call; never hand off for a call. One per buyer: a new call replaces the earlier card.",
  hand_off_to_human: "Pause the automation and hand this conversation to a person on the seller's team, with a brief. Only for the hand-off cases of the seller's playbook and the card \"The buyer is upset\". The app tells the buyer a person will get back to them.",
};

/**
 * update_deal_state's `done` argument (V2 only): optional and not nullable, so it adds no union-typed parameter to
 * the strict schemas (the API allows at most MAX_UNION_PARAMS: lib/agent/schema-limits.ts). Absent = neither.
 */
export const DONE_PROPERTY = {
  type: "array",
  items: { type: "string", enum: [...DONE_VALUES] },
  description: "What your reply does now: recommendation_given = it recommends a set; order_form_offered = it offers to send the order form. Leave it out when neither.",
} as const;

/** update_deal_state's arguments V2 sends optional instead of nullable: absent already means none (the handler reads them by type). */
export const V2_OPTIONAL_NOT_NULLABLE: readonly string[] = ["next_step"];

/** objection.step as V2 describes it: the card comes with the save. */
export const STEP_DESCRIPTION = "The number of the step of that objection's card your reply takes now; null when you take no step, or when you save a new objection before you have its card (it comes in the result: save again with the step you take).";

/** The tool list of a V2 chat turn: today's tools with V2's descriptions and update_deal_state's `done`. */
let defsV2: ToolDef[] | null = null;
/** The tool list of a V2 chat turn (made on first use: lib/agent/tools.ts and this module import each other through the turn). */
export const toolDefsV2 = (): ToolDef[] => (defsV2 ??= TOOL_DEFS.map((d) => {
  const description = V2_DESCRIPTIONS[d.name] ?? d.description;
  if (d.name !== "update_deal_state") return { ...d, description };
  const schema = d.input_schema as { properties: Record<string, unknown>; required: string[] };
  const objection = schema.properties.objection as { properties: Record<string, unknown> };
  const notNullable = Object.fromEntries(V2_OPTIONAL_NOT_NULLABLE.map((k) => {
    const p = schema.properties[k] as { type: string[] };
    return [k, { ...p, type: p.type.find((t) => t !== "null")! }];
  }));
  return {
    ...d, description,
    input_schema: {
      ...schema,
      properties: {
        ...schema.properties,
        ...notNullable,
        objection: { ...objection, properties: { ...objection.properties, step: { ...(objection.properties.step as object), description: STEP_DESCRIPTION } } },
        done: DONE_PROPERTY,
      },
      required: schema.required.filter((k) => !V2_OPTIONAL_NOT_NULLABLE.includes(k)),
    } as ToolDef["input_schema"],
  };
}));

/** update_deal_state's `done` off its input (the handler never sees it): the keys to store, and the input without it. */
export function splitDone(input: unknown): { input: unknown; done: string[] } {
  if (!input || typeof input !== "object" || !("done" in input)) return { input, done: [] };
  const { done, ...rest } = input as Record<string, unknown>;
  return { input: rest, done: Array.isArray(done) ? done.filter((k): k is string => typeof k === "string" && (DONE_VALUES as string[]).includes(k)) : [] };
}

/** Exact messages of today's results, as V2 fields instead (the message goes). Made on first use (import cycle, as toolDefsV2). */
let messageFields: Record<string, Record<string, unknown>> | null = null;
export const v2MessageFields = (): Record<string, Record<string, unknown>> => (messageFields ??= {
  "Tell the buyer you will check product details with the team.": { team_confirms: "product details" },
  "Tell the buyer you will confirm prices with the team. Do not guess prices.": { team_confirms: "prices" },
  "Tell the buyer the team is checking that price. Do not offer anything else on it now.": { quote_status: "awaiting_seller_approval", offer_allowed_now: false },
  "Make the quote first with create_quote, without a discount. An offer is made against a quote the buyer has.": { needs: "a quote of this buyer (create_quote, no discount)" },
  "An offer answers a price objection or a discount request. If the buyer raised one, record it with update_deal_state objection (play too_expensive, status open), then call check_offer again. Otherwise offer nothing.": { needs: "a saved price objection (update_deal_state objection, play too_expensive, status open)" },
  "An offer answers a price objection or a discount request. If the buyer raised one, record it with update_deal_state objection (play too_expensive, status open), then call check_offer. Otherwise quote without a discount.": { needs: "a saved price objection (update_deal_state objection, play too_expensive, status open)" },
  [OFFER_OK_MESSAGE]: {
    allowed_now: "this offer only, with its terms and figures",
    accept_with: "create_quote with this offer id, these lines, these sites and this discount_percent",
    after_a_no: "check_offer again gives the next offer",
    beyond_this: "create_quote with the discount the buyer needs (offer null) waits for the seller's approval",
  },
  [OFFER_NONE_MESSAGE]: {
    allowed_now: "nothing more on price without the seller's approval",
    beyond_this: "create_quote with the discount the buyer needs (offer null) waits for the seller's approval",
  },
  [HELD_EXCEPTION_MESSAGE]: {
    buyer_sees: "no prices yet: the team is checking",
    prices_final: false,
    exception: "not in the prices yet: the team confirms the updated price",
    conversation: "goes on; the app tells the buyer the team's decision",
  },
  "The seller must approve this quote. Tell the buyer you have asked the team to approve that price, and keep going: the conversation does not pause. The app tells the buyer the team's decision. Do not give totals.": {
    buyer_sees: "no prices yet: the team is checking that price",
    prices_final: false,
    conversation: "goes on; the app tells the buyer the team's decision",
  },
  "The quote message was sent to the buyer by the app. Do not repeat the lines or totals. Add only the closing sentence.": {
    buyer_sees: "the quote card above your reply: lines, totals, VAT and valid-until date",
    order_form_offered: false,
  },
  "Ask the buyer for these before quoting, in one short question, and record it with update_deal_state asked.": {},
  "Ask once more, in different words, in one short question, and record it with update_deal_state asked. If the buyer still does not say, quote on an assumption.": {},
  "Do not offer these items to this buyer.": {},
  "Ask the buyer for these first.": {},
  "Offer a meeting or hand off instead.": { order_form: "not used by this seller" },
  "Do not send the link now. The team will follow up with an approved template.": { link_sent: false, team_follows_up: true },
  "Tell the buyer the team will send the order form shortly, and hand off if needed.": { team_sends_form: true },
  "Send this link to the buyer with one short sentence on what they do there: fill in their company details, sign and pay. Do not ask for company details or card details in the chat.": {
    link_in_reply: "the app puts it on its own line", buyer_does_there: "company details, signature and payment",
  },
  "Thank the buyer; the order is confirmed.": { paid: true },
  "Payment is not confirmed yet. Never say it is paid until the status is paid.": { paid: false },
  "Sent to the team. Do not tell the buyer you sent it and do not say you are waiting. Promise an exact answer in one short line and move the sale forward. The answer will show in your context when it arrives.": {
    buyer_told: false, answer_shows_in: "Questions sent to the team",
  },
  "The team already answered this question: answer the buyer from it, in your own words.": { already_answered: true },
  "Not saved: these need a real answer from the buyer, not a placeholder. Ask for them.": { rejected_reason: "a placeholder, not a real answer" },
  "Do not schedule anything. The buyer does not want to be contacted.": { buyer_opted_out: true },
  "Do not arrange a call. The buyer does not want to be contacted.": { buyer_opted_out: true },
  "Do not promise to come back. Say the team will be in touch.": { account_paused: true },
  "Do not promise a call. Say the team will be in touch.": { account_paused: true },
  "A person handles this chat now. Do not promise to come back yourself.": { person_handles_chat: true },
  "A person handles this chat now. Do not arrange a call yourself.": { person_handles_chat: true },
  "Tell the buyer they can pick a time with the booking link in the chat.": { booking_card_in_chat: true },
  "The tool failed. Tell the buyer you will check and get back to them.": {},
});

export const ASSUMED_SUFFIX = " Say in one short clause what you assumed and that the buyer can tell you if it is different.";
export const YEARLY_SUFFIX = " Paying yearly is a condition you say: the quote cannot record a yearly term, so do not say it is on the quote.";

/** The prefix of a lookup with nothing found (its card is up front: "A question with no approved answer"). */
const NOTHING_FOUND = "Nothing on this. Do not guess.";

/** A result's `message` as V2 fields: a known script becomes data; any other message (a rule or format) stays. */
function messageAsFields(r: Record<string, unknown>): Record<string, unknown> {
  const full = r.message;
  if (typeof full !== "string") return r;
  const { message: _m, ...rest } = r;
  void _m;
  // Suffixes today's code appends: the assumption to say (its data: quoted_on_assumption), the yearly condition.
  const m = full.replace(ASSUMED_SUFFIX, "").replace(YEARLY_SUFFIX, "");
  if (m !== full && full.endsWith(YEARLY_SUFFIX)) rest.yearly_term = "a condition you state: the quote cannot record a yearly term";
  if (m.startsWith("The buyer did not answer these after two questions.")) return { ...rest, needs: "assumed [{key, value}] for each" };
  if (m.startsWith(NOTHING_FOUND)) return { ...rest, found: false };
  if (m.startsWith("The buyer is opted out and will not be contacted again.")) return { ...rest, opted_out: true, reply_needed: false };
  if (m.startsWith("A person from the team will get back to the buyer.")) return { ...rest, handed_off: true, reply_needed: false };
  if (m.startsWith("Scheduled. Confirm the time back")) return { ...rest, scheduled: true, buyer_gets: "a text message at that time with a link back to this chat" };
  if (m.startsWith("Booked: the call with")) return { ...rest, buyer_gets: "the booking in the chat and a text message with the details" };
  if (m.startsWith("Not booked: ")) return { ...rest, why_not: /^Not booked: ([^.]*)/.exec(m)?.[1] ?? "", booking_card_in_chat: true };
  if (m.startsWith("The booking card is now in the chat")) return { ...rest, booking_card_in_chat: true };
  if (m.startsWith("Not scheduled: you only write to buyers within contact hours.")) return { ...rest, scheduled: false, why_not: "outside contact hours" };
  if (m.startsWith("Not scheduled: ask the buyer for another time within contact hours.")) return { ...rest, scheduled: false, why_not: "outside contact hours" };
  const known = v2MessageFields();
  if (m in known) return { ...rest, ...known[m] };
  return r;
}

/** Keys of today's results whose text is a line to say, dropped in V2 (their data stays in other keys). */
const SCRIPT_KEYS = ["cannot_remove_message"];

/**
 * A tool result as a V2 chat's model reads it (pure): messages as fields, scripts out, the old stage block out
 * (V2 gives its own: `stage` from extras), the reply text of record_opt_out out (the app sends it).
 * `extras`: what the live turn adds (the V2 stage block, the objection card, the call role).
 */
export function v2ResultForModel(name: string, result: Record<string, unknown>, extras: Record<string, unknown> = {}): Record<string, unknown> {
  let r: Record<string, unknown> = messageAsFields(result);
  for (const k of SCRIPT_KEYS) if (k in r) r = Object.fromEntries(Object.entries(r).filter(([key]) => key !== k));
  if (name === "update_deal_state") {
    const { stage: _s, objection_note: note, ...rest } = r;
    void _s;
    r = { ...rest, ...(note && !extras.objection_card ? { objection_note: note } : {}) };
  }
  // No delivery estimate: the fact only (what to do then is in check_fit's description).
  for (const k of ["delivery", "delivery_by"]) {
    if (typeof r[k] === "string" && (r[k] as string).startsWith("not set:")) r = { ...r, [k]: "not set" };
  }
  if (name === "record_opt_out") {
    const { reply: _reply, ...rest } = r;
    void _reply;
    r = rest;
  }
  if (name === "search_catalog" && Array.isArray(r.items)) {
    r = { ...r, items: r.items.map((i) => (i && typeof i === "object" && "note" in i && (i as { sold_here?: unknown }).sold_here === false ? Object.fromEntries(Object.entries(i).filter(([k]) => k !== "note")) : i)) };
  }
  return { ...r, ...extras };
}
