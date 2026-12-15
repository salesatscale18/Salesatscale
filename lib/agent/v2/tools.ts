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
import { HELD_EXCEPTION_MESSAGE, TOOL_DEFS } from "../tools";
import { DONE_VALUES } from "./stage";
import { amountsIncludeVat, vatBasisPart, vatMentionFact, type VatSettings } from "@/lib/sales-core";
import { BEFORE_VAT_KEY, INCLUDING_VAT_KEY, VOLUME_SHOWN_KEY, type BeforeVatFigures } from "./vat-view";

/** Descriptions V2 replaces (the rest are today's). */
export const V2_DESCRIPTIONS: Record<string, string> = {
  search_catalog: "Search the seller's catalog for the buyer's market. Returns products with SKU, plain_name (what to call it in chat), value (what the buyer gets), unit and availability. Prices (one-time and recurring; the VAT basis apart, under `vat`) come only once the buyer confirmed the recommendation or asked for the price; until then `prices` says they are withheld. An item can have a one-time price, a recurring price (per month or per year), or both: say which is which. Items with sold_here=false are not sold in the buyer's market. Use before recommending any product.",
  check_fit: "Check a set of products against the seller's fit rules (what must be sold together, limits per unit) for the buyer's market. Returns problems, advice, lines added automatically (such as setup fees) and the delivery estimate; line prices and totals (totals before VAT; the VAT figures apart, for a buyer who asks) only once prices may be shown, else `prices` says they are withheld. delivery is the only source for delivery times: dates in the buyer's language, always as an estimate (\"about\"); \"not set\" means there is no estimate (look the question up with lookup_knowledge, then ask_team). A buyer who needs delivery before the estimate starts: no agreement from you; that is a hand-off with reason \"delivery deadline\".",
  ask_team: "Send a question you have no approved answer for to the seller's team, silently: the buyer is not told and the conversation does not pause. Look it up with lookup_knowledge first. The team answers in their list; the answer then shows in your context under \"Questions sent to the team\" (use it at a natural point), and if the buyer has gone quiet the app sends it to them. Call again with the same question when the buyer says whether it is a must-have. Not a hand-off.",
  update_deal_state: "Record what you learned about the deal, the objection you handle, the two facts that move the conversation forward, the questions you ask and what your reply does. Keys must be deal-state field keys from your instructions. provenance: buyer = the buyer said it; inferred = you concluded it. The result gives the stage as it is now, for a saved open objection its card (objection_card), and for a price question the price step (price_question, next).",
  create_quote: "Create a quote priced by the server from the price list of the buyer's market. A ready quote goes to the buyer as the app's quote card (lines, totals, valid-until date) above your reply; the result says what the card shows, and its next what your reply does. Refused with the missing fields while a field needed for the quote is unknown and was asked fewer than two times (after two, quote on an assumption with `assumed`), while the buyer has not said how many of an item (the same two asks), or if an item is not sold in the buyer's market. A discount comes only from check_offer: pass its offer id as offer, with exactly its lines and discount_percent; anything else is refused. The buyer's first quote never has a discount. A discount above what check_offer returned (offer null) goes to the seller for approval. Pass a headline: one short line on what the buyer gets, in the buyer's language, no prices (it tops the quote card).",
  send_order_form: "Send the buyer the personal link to the seller's order form for a ready quote, where they fill in their company details, sign and pay. Use it when the buyer agrees to the close. The app puts the link on its own line in your reply. Company and signer details are collected in the form, never in chat. Refused if the quote waits for the seller's approval, expired, or the buyer opted out.",
  check_payment: "Check whether the buyer signed the order form and paid. Use when the buyer says they signed or paid, or asks about their order. Only `paid: true` means the order is paid.",
  record_opt_out: "Record that the buyer does not want to be contacted any more, in any wording or language. Opts the buyer out and closes the chat; the app sends the buyer the fixed opt-out reply.",
  schedule_follow_up: "Schedule the time you agreed with the buyer to come back to them yourself (they need time to think, or it is not a good moment). You may propose a time inside contact hours; the buyer may name any time. At that time the app texts the buyer a link back to this chat, where they can write or talk to you by voice; you cannot phone them. Use it also when the buyer asks you to call or write at a time. One per buyer: a new call replaces the earlier time. Refused outside 15 minutes to 30 days ahead; a time you proposed outside contact hours returns the nearest allowed time instead. A meeting with a person follows the seller's meeting rule, not this tool.",
  request_callback: "Send the buyer a booking card in the chat to book a call with a person on the seller's team (call_with in the result). The buyer picks a time from the team's free slots; the team sees the booking with your brief. When the buyer named a time, pass it as time: a free slot is booked at once; otherwise nothing is booked and the result gives the nearest free times. The card is sent either way. The conversation stays with you until the call; never hand off for a call. One per buyer: a new call replaces the earlier card.",
  // Design three, O4 (owner, 15 Dec 2026): the shared description (lib/agent/tools.ts CHECK_OFFER_DESCRIPTION, which
  // calls read) with its last sentence for chat: an offer is open where a card has an offer step, not by a play name.
  check_offer: "Get the one offer you may make on price, before you offer the buyer anything (a discount, a volume price, a smaller first step). Pass the buyer's current quote and the reason: next (the price in general), or the trade the buyer named: more_units, decide_now, pay_yearly, smaller_start (pass its lines and sites). Returns one offer at a time, in the seller's order, with the new figures already calculated and an offer id; state only those figures, in your own words. Creates nothing: when the buyer accepts, call create_quote with the offer id. When nothing more can be offered, it says so. Refused unless an offer is open now: the card of the open objection, or of the stage you are in, has an offer step.",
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

/** price_asked as V2 describes it: every price question counts (lib/agent/v2/price-ask.ts), and the result gives the step. */
export const PRICE_ASKED_DESCRIPTION = "true each time the buyer asks the price while there is no quote (once per buyer message); the result gives the price step (price_question, next). null otherwise.";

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
        price_asked: { ...(schema.properties.price_asked as object), description: PRICE_ASKED_DESCRIPTION },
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
  "An offer answers a price objection or a discount request. If the buyer raised one, record it with update_deal_state objection (play too_expensive, status open), then call check_offer again. Otherwise offer nothing.": { needs: "an offer step in play: save the buyer's objection (update_deal_state objection) and follow its card; an offer is made only where the card has an offer step" },
  "An offer answers a price objection or a discount request. If the buyer raised one, record it with update_deal_state objection (play too_expensive, status open), then call check_offer. Otherwise quote without a discount.": { needs: "an offer step in play: save the buyer's objection (update_deal_state objection) and follow its card; an offer is made only where the card has an offer step" },
  // Owner "go", 1 Dec 2026: the held exception as data; the exception is not in these prices.
  [HELD_EXCEPTION_MESSAGE]: {
    buyer_sees: "no prices yet: the team is checking",
    prices_final: false,
    price_includes_exception: false,
    waits_for: "seller approval",
    conversation: "goes on; the app tells the buyer the team's decision",
  },
  "The seller must approve this quote. Tell the buyer you have asked the team to approve that price, and keep going: the conversation does not pause. The app tells the buyer the team's decision. Do not give totals.": {
    buyer_sees: "no prices yet: the team is checking that price",
    prices_final: false,
    conversation: "goes on; the app tells the buyer the team's decision",
  },
  "The quote message was sent to the buyer by the app. Do not repeat the lines or totals. Add only the closing sentence.": {
    buyer_sees: "the quote card above your reply: every line, the totals and the valid-until date",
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

/** The prefix of a lookup with nothing found (its card is up front: "A question with no approved answer"). */
const NOTHING_FOUND = "Nothing on this. Do not guess.";

/** A result's `message` as V2 fields: a known script becomes data; any other message (a rule or format) stays. */
function messageAsFields(r: Record<string, unknown>): Record<string, unknown> {
  const full = r.message;
  if (typeof full !== "string") return r;
  const { message: _m, ...rest } = r;
  void _m;
  // The suffix today's code appends: the assumption to say (its data: quoted_on_assumption). check_offer's results
  // carry no message since 1 Dec 2026 (data only, the same on both paths).
  const m = full.replace(ASSUMED_SUFFIX, "");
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

/** When a V2 chat may mention VAT (owner, 4 Dec 2026): amounts are said before VAT, with no VAT words unless the buyer asks. */
export const VAT_MENTION = "only if the buyer asks about VAT";

/**
 * Totals as a V2 model reads them (pure). The stored result keeps today's keys, so the figure check still accepts an
 * amount including VAT for a buyer who asks. The amounts to say come before VAT, under keys with no VAT words; the
 * VAT figures come apart, as a fact (`vat`) to use only if the buyer asks. `more`: further VAT-inclusive figures for
 * that fact. Anything that is not today's totals (a held quote's text) stays as it is, with no `vat`.
 * `sales` (the VAT settings, lib/sales-core/vat-words.ts; absent: the defaults): `amounts_said: including_vat` says
 * the totals including VAT (the quote's own totals: never VAT added twice) and puts the totals before VAT under the
 * fact; `mention_vat` sets the fact's `mention` (vatMentionFact).
 */
export function totalsBeforeVat(totals: unknown, more: Record<string, unknown> = {}, sales?: VatSettings): { totals: unknown; vat: Record<string, unknown> | null } {
  if (!totals || typeof totals !== "object" || !("subtotal_before_vat" in totals)) return { totals, vat: null };
  const t = totals as Record<string, unknown>;
  if (amountsIncludeVat(sales) && t.vat_rate !== "no VAT") {
    return {
      totals: {
        one_time: t.total_today_including_vat,
        ...(t.discount_already_taken_off ? { discount_already_taken_off: t.discount_already_taken_off } : {}),
        ...(t.recurring_total_including_vat ? { recurring: t.recurring_total_including_vat } : {}),
      },
      vat: {
        amounts_in_totals: "including VAT",
        rate: t.vat_rate,
        one_time_vat: t.vat_amount,
        one_time_before_vat: t.subtotal_before_vat,
        ...(t.recurring_vat_amount ? { recurring_vat: t.recurring_vat_amount, recurring_before_vat: t.recurring_before_vat } : {}),
        ...more,
        mention: vatMentionFact(sales),
      },
    };
  }
  const say = {
    one_time: t.subtotal_before_vat,
    ...(t.discount_already_taken_off ? { discount_already_taken_off: t.discount_already_taken_off } : {}),
    ...(t.recurring_before_vat ? { recurring: t.recurring_before_vat } : {}),
  };
  const vat = t.vat_rate === "no VAT"
    ? { applies: "no VAT", mention: VAT_MENTION }
    : {
        amounts_in_totals: "before VAT",
        rate: t.vat_rate,
        one_time_vat: t.vat_amount,
        one_time_including_vat: t.total_today_including_vat,
        ...(t.recurring_vat_amount ? { recurring_vat: t.recurring_vat_amount, recurring_including_vat: t.recurring_total_including_vat } : {}),
        ...more,
        mention: vatMentionFact(sales),
      };
  return { totals: say, vat };
}

const without = (r: Record<string, unknown>, keys: readonly string[]) => Object.fromEntries(Object.entries(r).filter(([k]) => !keys.includes(k)));

/** Money in a text, in any of the usual symbols (a stored row with no before-VAT amounts: the view cannot tell the currency). */
const HAS_MONEY = /[₪$€£]\s?\d/;

/** The keys a V2 turn stores beside a result (lib/agent/v2/vat-view.ts), never shown to the model. */
const STORED_FIGURE_KEYS = [BEFORE_VAT_KEY, INCLUDING_VAT_KEY, VOLUME_SHOWN_KEY];

/**
 * check_fit's or a held create_quote's lines: the amounts to say under `total`; the amounts on the other basis under the
 * fact. Before VAT (the default): a list that includes VAT gives its before-VAT figures in place. Including VAT
 * (`incl`): a list that excludes VAT gives its including-VAT figures (`said`) in place, the stored amounts under the fact.
 */
function linesAsSaid(lines: unknown, figures: BeforeVatFigures | null, said: BeforeVatFigures | null, incl: boolean): { lines: unknown; including: Record<string, unknown>[]; before: Record<string, unknown>[] } {
  if (!Array.isArray(lines)) return { lines, including: [], before: [] };
  const including: Record<string, unknown>[] = [];
  const before: Record<string, unknown>[] = [];
  const out = lines.map((x, i) => {
    if (!x || typeof x !== "object") return x;
    const l = x as Record<string, unknown>;
    if (incl) {
      if ("total_including_vat" in l) {
        const b = figures?.lines?.[i];
        if (b) before.push({ sku: l.sku, total: b });
        return { ...without(l, ["total_including_vat"]), total: l.total_including_vat };
      }
      if (!("total_before_vat" in l)) return l;
      before.push({ sku: l.sku, total: l.total_before_vat });
      const inc = said?.lines?.[i];
      return { ...without(l, ["total_before_vat"]), ...(inc ? { total: inc } : {}) };
    }
    if ("total_before_vat" in l) return { ...without(l, ["total_before_vat"]), total: l.total_before_vat };
    if (!("total_including_vat" in l)) return l;
    including.push({ sku: l.sku, total: l.total_including_vat });
    const b = figures?.lines?.[i];
    return { ...without(l, ["total_including_vat"]), ...(b ? { total: b } : {}) };
  });
  return { lines: out, including, before };
}

/** search_catalog's volume prices as the turn chose to show them (VOLUME_SHOWN_KEY; absent: every one). */
function volumeShown(r: Record<string, unknown>): Record<string, unknown> {
  const shown = r[VOLUME_SHOWN_KEY] as Record<string, number[]> | undefined;
  if (!shown || !Array.isArray(r.items)) return r;
  const keep = (sku: string, v: unknown) => (Array.isArray(v) && shown[sku] ? v.filter((_, n) => shown[sku].includes(n)) : v);
  const items = r.items.map((x) => {
    if (!x || typeof x !== "object" || !("volume_prices" in x)) return x;
    const i = x as Record<string, unknown>;
    return { ...i, volume_prices: keep(String(i.sku), i.volume_prices) };
  });
  const figures = (key: string) => {
    const f = r[key] as BeforeVatFigures | undefined;
    if (!f?.items) return {};
    return { [key]: { ...f, items: Object.fromEntries(Object.entries(f.items).map(([sku, v]) => [sku, { ...v, ...(v.volume_prices ? { volume_prices: keep(sku, v.volume_prices) } : {}) }])) } };
  };
  return { ...r, items, ...figures(BEFORE_VAT_KEY), ...figures(INCLUDING_VAT_KEY) };
}

/**
 * create_quote, check_fit, check_offer and search_catalog as a V2 model reads them (pure): every amount to say before
 * VAT (totals: totalsBeforeVat; list amounts: the turn's before-VAT figures, lib/agent/v2/vat-view.ts), and every
 * amount including VAT, the rate and the list's basis under the `vat` fact only; no price_basis.
 * `sales` (absent: the defaults): `amounts_said: including_vat` says every amount including VAT (a list that includes
 * VAT: its own amounts; one that excludes it: the turn's including-VAT figures, INCLUDING_VAT_KEY) and puts the
 * amounts before VAT under the fact; `mention_vat: always` adds `say_basis` (lib/sales-core vatBasisPart) to a price
 * answer (search_catalog with prices, check_fit's totals, check_offer's offer) and its `mention` to the fact.
 */
function vatAsFact(name: string, r0: Record<string, unknown>, sales?: VatSettings): Record<string, unknown> {
  const r = name === "search_catalog" ? volumeShown(r0) : r0;
  const incl = amountsIncludeVat(sales);
  const mention = vatMentionFact(sales);
  const figures = (r[BEFORE_VAT_KEY] as BeforeVatFigures | undefined) ?? null;
  const said = (r[INCLUDING_VAT_KEY] as BeforeVatFigures | undefined) ?? null;
  const rest0 = without(r, [...STORED_FIGURE_KEYS, "price_basis", "prices_include_tax"]);
  const basis = typeof r.price_basis === "string" ? { listed_prices: r.price_basis } : {};
  const noVat = typeof r.price_basis === "string" && /^No VAT/.test(r.price_basis);
  // mention_vat always: the one part that states the basis, on a price answer with VAT.
  const sayBasis = (on: boolean) => {
    const b = on && !noVat ? vatBasisPart(sales, "en") : null;
    return b ? { say_basis: b } : {};
  };
  const fact = (vat: Record<string, unknown> | null, more: Record<string, unknown>) =>
    (vat || Object.keys(more).length ? { ...(vat ?? {}), ...more, mention: vat && vat.applies === "no VAT" ? VAT_MENTION : mention } : null);
  if (name === "create_quote" || name === "check_fit") {
    const { totals, vat } = totalsBeforeVat(r.totals, {}, sales);
    const { lines, including, before } = linesAsSaid(r.lines, figures, said, incl);
    const v = fact(vat ? without(vat, ["mention"]) : null, including.length ? { lines_including_vat: including } : before.length ? { lines_before_vat: before } : {});
    if (!v && !("price_basis" in r) && !Array.isArray(r.lines)) return r;
    return {
      ...rest0, ...("lines" in r ? { lines } : {}), ...("totals" in r ? { totals } : {}),
      ...(name === "check_fit" ? sayBasis(!!vat && vat.applies !== "no VAT") : {}), ...(v ? { vat: v } : {}),
    };
  }
  if (name === "search_catalog") {
    const including = r.prices_include_tax === true && typeof r.price_basis === "string" && !noVat;
    const priced = Array.isArray(r.items) && r.items.some((x) => x && typeof x === "object" && "one_time_price" in x);
    if (incl && Array.isArray(r.items) && typeof r.price_basis === "string" && !noVat) {
      // Including VAT: a list that includes VAT shows its own prices (the before-VAT ones under the fact); one that
      // excludes VAT shows the turn's including-VAT figures (its own prices under the fact; an older row: those only).
      const other: Record<string, unknown> = {};
      const items = r.items.map((x) => {
        if (!x || typeof x !== "object" || !("one_time_price" in x)) return x;
        const i = x as Record<string, unknown>;
        const sku = String(i.sku);
        if (including) {
          const b = figures?.items?.[sku];
          if (b) other[sku] = b;
          return i;
        }
        other[sku] = { one_time_price: i.one_time_price, recurring_price: i.recurring_price, volume_prices: i.volume_prices };
        return { ...without(i, ["one_time_price", "recurring_price", "volume_prices"]), ...(said?.items?.[sku] ?? {}) };
      });
      return { ...rest0, items, ...sayBasis(priced), vat: { ...basis, ...(Object.keys(other).length ? { list_prices_before_vat: other } : {}), mention } };
    }
    if (!including || !Array.isArray(r.items)) return "price_basis" in r ? { ...rest0, ...sayBasis(priced), vat: { ...basis, mention: noVat ? VAT_MENTION : mention } } : without(r, STORED_FIGURE_KEYS);
    const listed: Record<string, unknown> = {};
    const items = r.items.map((x) => {
      if (!x || typeof x !== "object" || !("one_time_price" in x)) return x;
      const i = x as Record<string, unknown>;
      const sku = String(i.sku);
      listed[sku] = { one_time_price: i.one_time_price, recurring_price: i.recurring_price, volume_prices: i.volume_prices };
      const b = figures?.items?.[sku];
      return { ...without(i, ["one_time_price", "recurring_price", "volume_prices"]), ...(b ?? {}) };
    });
    return { ...rest0, items, ...sayBasis(priced), vat: { ...basis, ...(Object.keys(listed).length ? { list_prices_including_vat: listed } : {}), mention } };
  }
  if (name !== "check_offer") return r;
  const o = r.offer && typeof r.offer === "object" ? (r.offer as Record<string, unknown>) : null;
  const includingList = typeof r.price_basis === "string" && r.price_basis.startsWith("Prices include VAT");
  const excludingList = typeof r.price_basis === "string" && r.price_basis.startsWith("Prices are before VAT");
  const withMoney = o && typeof o.terms === "string" && HAS_MONEY.test(o.terms) ? o.terms : null;
  if (incl && !noVat) {
    // Including VAT: the current totals, the saving and the offer's totals as they are (they include VAT); terms with
    // list amounts before VAT: the turn's including-VAT terms (the stored terms under the fact; an older row: there only).
    const now = r.now && typeof r.now === "object" ? (r.now as Record<string, unknown>) : null;
    const current = now
      ? { current_quote: { total_today: now.total_today_including_vat, ...(now.recurring_total_including_vat ? { recurring_total: now.recurring_total_including_vat } : {}) } }
      : {};
    const swap = excludingList ? withMoney : null;
    const beforeTerms = includingList && withMoney && figures?.terms ? { offer_terms_before_vat: figures.terms } : swap ? { offer_terms_before_vat: swap } : {};
    const t = o ? totalsBeforeVat(o.totals, {}, sales) : { totals: undefined, vat: null };
    const v = fact(t.vat ? without(t.vat, ["mention"]) : null, beforeTerms);
    const rest = without(rest0, ["now"]);
    if (!o) return { ...rest, ...current, ...(v ? { vat: v } : {}) };
    const offer = {
      ...without(o, ["saving_today_including_vat", "more_today_including_vat", ...(swap ? ["terms"] : [])]),
      ...(swap && said?.terms ? { terms: said.terms } : {}),
      ...(t.vat ? { totals: t.totals } : {}),
      ...(o.saving_today_including_vat ? { saving_today: o.saving_today_including_vat } : {}),
      ...(o.more_today_including_vat ? { more_today: o.more_today_including_vat } : {}),
      ...sayBasis(!!t.vat),
    };
    return { ...rest, ...current, offer, ...(v ? { vat: v } : {}) };
  }
  const nowVat = r.now && typeof r.now === "object" ? { current_quote: r.now } : {};
  const terms = includingList && withMoney ? withMoney : null;
  const more = {
    ...(o?.saving_today_including_vat ? { offer_saving_today_including_vat: o.saving_today_including_vat } : {}),
    ...(o?.more_today_including_vat ? { offer_more_today_including_vat: o.more_today_including_vat } : {}),
    ...(terms ? { offer_terms_including_vat: terms } : {}),
    ...nowVat,
  };
  const t = o ? totalsBeforeVat(o.totals, {}, sales) : { totals: undefined, vat: null };
  const v = fact(t.vat ? without(t.vat, ["mention"]) : null, more);
  const rest = without(rest0, ["now"]);
  if (!o) return v ? { ...rest, vat: v } : rest;
  const offer = {
    ...without(o, ["saving_today_including_vat", "more_today_including_vat", ...(terms ? ["terms"] : [])]),
    ...(terms && figures?.terms ? { terms: figures.terms } : {}),
    ...(t.vat ? { totals: t.totals } : {}),
    ...sayBasis(!!t.vat && t.vat.applies !== "no VAT"),
  };
  return { ...rest, offer, ...(v ? { vat: v } : {}) };
}

/** The fixed line of present_price, which the company's text cannot remove (owner-approved P2, 15 Dec 2026). */
export const PRESENT_PRICE_ALWAYS = "every amount you say comes from price_logic; a buyer who asks what one item costs gets it from there";

/** How the agent presents the price (lib/agent/quote-presentation.ts pricePresentationOf). */
export type PricePresentation = { how: string; own: boolean };

/**
 * A ready quote's price_logic in the view, with present_price right after it (owner, 15 Dec 2026, design 2A): the
 * company's text or the platform default, read at view time (live and replayed: a replayed quote shows today's
 * text). Never on the stored result, so never a source of allowed figures. A price_logic stored before 15 Dec has
 * `order` and `parts`: its `order` is dropped from the view (the order now comes from present_price); its `parts`
 * (the same figures) stay.
 */
function withPresentPrice(r: Record<string, unknown>, price?: PricePresentation): Record<string, unknown> {
  const logic = r.price_logic;
  if (!logic || typeof logic !== "object" || Array.isArray(logic)) return r;
  const { order: _order, ...rest } = logic as Record<string, unknown>;
  void _order;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (k === "present_price") continue;
    out[k] = k === "price_logic" ? rest : v;
    if (k === "price_logic" && price) {
      out.present_price = { how: price.how, from: price.own ? "this seller" : "platform default", always: PRESENT_PRICE_ALWAYS };
    }
  }
  return out;
}

/** Keys of today's results whose text is a line to say, dropped in V2 (their data stays in other keys). */
const SCRIPT_KEYS = ["cannot_remove_message"];

/**
 * A tool result as a V2 chat's model reads it (pure): messages as fields, scripts out, the old stage block out
 * (V2 gives its own: `stage` from extras), the reply text of record_opt_out out (the app sends it).
 * `extras`: what the live turn adds (the V2 stage block, the objection card, the call role). `sales`: the turn's VAT
 * settings (lib/sales-core/settings.ts; absent: the defaults), for the VAT in the view (vatAsFact). `price`: how the
 * agent presents the price (a ready create_quote: present_price after price_logic; withPresentPrice).
 */
export function v2ResultForModel(name: string, result: Record<string, unknown>, extras: Record<string, unknown> = {}, sales?: VatSettings, price?: PricePresentation): Record<string, unknown> {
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
  r = vatAsFact(name, r, sales);
  if (name === "record_opt_out") {
    const { reply: _reply, ...rest } = r;
    void _reply;
    r = rest;
  }
  if (name === "create_quote") r = withPresentPrice(r, price);
  if (name === "search_catalog" && Array.isArray(r.items)) {
    r = { ...r, items: r.items.map((i) => (i && typeof i === "object" && "note" in i && (i as { sold_here?: unknown }).sold_here === false ? Object.fromEntries(Object.entries(i).filter(([k]) => k !== "note")) : i)) };
  }
  return { ...r, ...extras };
}
