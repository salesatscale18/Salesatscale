/**
 * The result contract PILOT (owner-approved design, 1 Dec 2026, Parts 1-3; RESULT_CONTRACT_PILOT in
 * lib/voice/settings.ts; voice TEST calls only). A converted tool result has three parts, always in this order:
 * - `facts`: what happened and the data, for the model's understanding only (never read out as written);
 * - `say` (optional): only when the wording or the order matters: the exact words (`exact`) or the order to say things
 *   in (`order`, `parts`, `then`);
 * - `next`: the actions open now, as short names; `closed` (optional): an action closed now, with one short reason.
 * Converted: every tool of a call (CONTRACT_TOOLS; a test pins it to lib/voice/tool-schema.ts VOICE_TOOL_NAMES), ok
 * results and refusals or failures, except create_quote refused or failed and update_deal_state refused, which stay
 * as before. Their facts are the results as data (lib/voice-guarded/results-data.ts); the tools' own sentences
 * (`message`) become short `next` labels. Live problems it targets: the quote's totals said without its items; "my
 * partner decides" answered with a call with the team while concessions were closed; the agent continuing by itself
 * after a plain save; a result's sentence read aloud. Pure (the engine reads the deal state and the buyer's lines and
 * passes them in).
 */
import type { PlayKey, StoredObjection } from "@/db/schema";
import { DEFAULT_PLAYS } from "@/lib/agent/core/plays";
import { applyObjection, objectionAttemptsOf, parseObjectionInput, readObjections } from "@/lib/agent/core/objections";
import { callObjectionCard, STEP_KINDS, type CallObjectionCard, type LatestQuote, type ObjectionCardInput } from "./objection-card";
import { withoutSentences } from "./results-data";
import { languageNameEn } from "@/lib/voice-classic/instructions";
import { namesOr } from "./language";
import type { PricePresentation } from "@/lib/agent/v2/tools";
import type { QuotePriceParts } from "@/lib/sales-core";
import { callPresentPrice, callPriceLogic, OFFER_PRESENT_PRICE_ORDER, PRESENT_PRICE_ORDER, presentPriceAlways, type CallPresentPrice } from "./present-price";

export type ResultContract = {
  facts: Record<string, unknown>;
  say?: Record<string, unknown>;
  /**
   * A quote or offer presented by the text (lib/voice-guarded/present-price.ts): the company's text or the platform
   * default, right after the figures in `say`, as chat gives it right after price_logic. Never words to say.
   */
  present_price?: CallPresentPrice;
  next: string[];
  closed?: Record<string, string>;
};

/** The tools whose results the pilot converts: every tool a call offers (tests pin it to the voice tool schema). */
export const CONTRACT_TOOLS: readonly string[] = [
  "create_quote", "update_deal_state", "request_callback", "schedule_follow_up",
  "search_catalog", "check_fit", "check_offer", "lookup_knowledge", "ask_team", "send_order_form", "check_payment", "record_opt_out",
  "hand_off_to_human", "end_call", "order_form_status", "switch_language",
];

/** The tools closed while an open objection's concessions are (a default card only). */
export const GATED_TOOLS: readonly string[] = ["schedule_follow_up", "request_callback"];

/** Why they are closed (one short label). */
export const CLOSED_REASON = "after understanding the concern";

/** The rule of a refused gated tool (its stored row). */
export const CONTRACT_CLOSED_RULE = "Not available now";

/** What a plain save opens. */
export const CONTINUE = "continue the conversation";

/**
 * Each move of a default card by a short name (lib/agent/core/plays.ts DEFAULT_PLAYS, same order as STEP_KINDS; tests
 * pin the lengths). A move that names a tool says which.
 */
export const STEP_NAMES: Partial<Record<PlayKey, readonly string[]>> = {
  too_expensive: [
    "find which kind of price concern it is", "the value case: the price against what the problem costs them", "ask if anything else is in the way",
    "if they still object: a smaller first step or a discount as a trade (check_offer)",
    "an approval request to the team", "a time to come back, then a call",
  ],
  need_to_think: [
    "find what is behind it", "go to the matching concern", "someone else decides: what they will care about, then a short summary",
    "a smaller or safer start", "a time to come back (schedule_follow_up)", "a call with the other decision-maker (request_callback)",
  ],
  not_now: ["ask if it is the timing or the priority", "what waiting costs, once", "come back at a time tied to their reason (schedule_follow_up)", "no follow-up wanted: thank them"],
  send_info: ["ask what it must answer and who reads it", "answer that now", "the approved item or a short summary", "agree the next step"],
  existing_solution: ["ask what they would improve", "what you add for the gap they named", "the usual gap, as a question", "start alongside what they have", "never criticise what they have"],
  competitor: ["ask what matters most in the comparison", "one difference for that point", "no claims about the competitor", "price difference: as too expensive"],
  proof: ["ask what worries them", "the matching proof", "a small first step", "ask if that answers it"],
  someone_else_decides: [
    "ask who decides and what the partner will care about most", "a short summary for that person",
    "offer a short call with them (request_callback)", "a time to come back (schedule_follow_up)",
  ],
  tried_failed: ["ask what went wrong", "what is different on that point", "a small first step or a guarantee", "ask if that changes the picture"],
  complicated: ["ask what worries them most", "what the seller does and what is left for them", "the smallest start", "ask if that sounds manageable"],
  locked_in: ["ask what they want to be able to do", "the real terms on that point", "a smaller or shorter start", "a call to discuss terms (request_callback)"],
};

/** The model's own next strings already on a result (an offer line, a quantities line), as list entries. */
function nextOf(forModel: Record<string, unknown>): string[] {
  const n = forModel.next;
  if (typeof n === "string" && n.trim()) return [n];
  return Array.isArray(n) ? n.filter((x): x is string => typeof x === "string" && !!x.trim()) : [];
}

/** The result's own fields without these keys (and without the engine's `scheduling`, which stays top-level). */
function without(forModel: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(forModel).filter(([k]) => !keys.includes(k) && k !== "scheduling" && k !== "next"));
}

/**
 * The open moves of an objection card as short names (`next`), and the closed tools (`closed`): a default card lists
 * its moves not done yet, leaving out the concession moves while concessions are closed (then request_callback and
 * schedule_follow_up are closed too); a seller-edited card (no concessions gate) lists its moves not done, in its own
 * order, with nothing closed.
 */
export function cardNext(card: CallObjectionCard, play: PlayKey | null): { next: string[]; closed?: Record<string, string> } {
  const gated = card.concessions_open !== undefined && !!play && !!STEP_KINDS[play];
  const names = gated && play ? STEP_NAMES[play] : undefined;
  const next = card.steps
    .filter((s) => !s.done && !(gated && card.concessions_open === false && s.kind === "concession"))
    .map((s) => `${names?.[s.step - 1] ?? s.move} (step ${s.step})`);
  const closed = gated && card.concessions_open === false ? Object.fromEntries(GATED_TOOLS.map((t) => [t, CLOSED_REASON])) : undefined;
  return { next: next.length ? next : [CONTINUE], ...(closed ? { closed } : {}) };
}

/** A contract with its keys in order (facts, say, present_price, next, closed). */
function contract(facts: Record<string, unknown>, say: Record<string, unknown> | null, next: string[], closed?: Record<string, string>, present?: CallPresentPrice): ResultContract {
  return { facts, ...(say ? { say } : {}), ...(present ? { present_price: present } : {}), next, ...(closed && Object.keys(closed).length ? { closed } : {}) };
}

/** What a ready quote opens. */
export const QUOTE_NEXT = ["send_order_form when the buyer agrees", "answer a price question from facts.lines", "update_deal_state for an objection"] as const;

/** The stage lines a ready quote's facts keep: its title, what moves it on, where prices come from, the latest quote. */
const QUOTE_STAGE_KEEP = /^(## Stage now:|Moves on when:|Prices:|Latest quote )/;

/**
 * The stage block on a ready quote's facts without its "Do:" and "If …" lines: they sat (about 700 characters) ahead
 * of `say` in the payload and asked for words of their own (the close, the order form) while `say` gives the words and
 * `next` the actions. The block comes whole again on the next result.
 */
export function quoteStage(block: string): string {
  // Only a whole block is cut (a short "unchanged: …" or title-only stage stays as it is).
  if (!block.startsWith("## Stage now:")) return block;
  return block.split("\n").filter((l) => QUOTE_STAGE_KEEP.test(l)).join("\n");
}

/** A framed quote's figures presented by the text (lib/voice-guarded/quote-framing.ts with `price`), or null. */
function presentedOf(forModel: Record<string, unknown>): { logic: Record<string, unknown>; present: CallPresentPrice } | null {
  const logic = forModel.price_logic;
  const present = forModel.present_price;
  if (!logic || typeof logic !== "object" || Array.isArray(logic) || !present || typeof present !== "object") return null;
  // The fixed line names where the figures are: `say` here.
  return { logic: logic as Record<string, unknown>, present: { ...(present as CallPresentPrice), always: presentPriceAlways("say") } };
}

/**
 * create_quote ready (its framed result: say_in_order in the seller's order; or the fallback summary, say_this): the
 * order and the parts to say, then one closing question. A lean call's quote presented by the text (owner, 15 Dec
 * 2026: price_logic and present_price on the framed result): `say` gives the figures as labelled groups (each line
 * with its price, the unit prices, the totals) and its order is present_price's text, which follows right after.
 */
export function readyQuoteContract(forModel: Record<string, unknown>): ResultContract {
  const parts = Array.isArray(forModel.say_in_order) ? forModel.say_in_order : null;
  const presented = presentedOf(forModel);
  const facts = without(forModel, ["say_in_order", "say_this", "order", "after_quote", "lines_spoken", "item_price_asked_later", "price_logic", "present_price"]);
  if (Array.isArray(forModel.lines_spoken)) facts.lines = forModel.lines_spoken;
  if (typeof facts.stage === "string") facts.stage = quoteStage(facts.stage);
  const next = [...nextOf(forModel), ...QUOTE_NEXT, ...volumePriceNext(forModel)];
  if (presented) return contract(facts, { order: PRESENT_PRICE_ORDER, ...presented.logic, then: "one closing question" }, next, undefined, presented.present);
  const say = parts
    ? { order: typeof forModel.order === "string" ? forModel.order : "items, then totals", parts: [...parts], then: "one closing question" }
    : { exact: forModel.say_this, then: "one closing question" };
  return contract(facts, say, next);
}

/**
 * The price list's next volume tier in words (lib/voice-guarded/next-tier-spoken.ts, `volume_price`): a fact the agent
 * may mention once, when it fits; never a part to say with every quote (the quote is said as its price logic).
 */
export const VOLUME_PRICE_NEXT = "you may mention the volume price once (facts.volume_price), when it fits";

/** The tier's spoken lines on a result (none: []). */
function volumePriceOf(forModel: Record<string, unknown>): string[] {
  const v = forModel.volume_price;
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()) : [];
}

const volumePriceNext = (forModel: Record<string, unknown>): string[] => (volumePriceOf(forModel).length ? [VOLUME_PRICE_NEXT] : []);

/**
 * check_offer with no offer, on the buyer's ask for a better price or more units: the price list's volume price IS the
 * answer (say.parts), not an extra.
 */
export const VOLUME_PRICE_ANSWER_NEXT = "no new offer now: the price list's volume price is the answer (say.parts)";

/** What a held quote opens, and what it closes. */
export const HELD_NEXT = ["answer the buyer's other questions, with no price", "update_deal_state for an objection"] as const;
export const HELD_CLOSED = { send_order_form: "the quote waits for the team's approval" } as const;

/** create_quote held for the team's approval (heldQuoteForModel as data): the exact line, no price. */
export function heldQuoteContract(forModel: Record<string, unknown>): ResultContract {
  return contract(without(forModel, ["say_exactly", "say_this", "message"]), { exact: forModel.say_exactly ?? forModel.say_this }, [...nextOf(forModel), ...HELD_NEXT], { ...HELD_CLOSED });
}

/**
 * update_deal_state saved (ok). With an objection card: the card under facts.card, `next` its open moves, `closed` the
 * two tools while concessions are closed (a default card). Without one: `saved` first, then the rest of the facts,
 * `next` "continue the conversation", and `reply_needed` (false when the agent already spoke since the buyer's last
 * line: nothing to add after a plain save; true when its reply still comes).
 */
export function dealStateContract(forModel: Record<string, unknown>, o: { replyNeeded: boolean }): ResultContract {
  const card = forModel.objection_card as CallObjectionCard | undefined;
  const saved = Array.isArray(forModel.saved) ? forModel.saved : [];
  const rest = without(forModel, ["saved", "objection_card"]);
  if (card && typeof card === "object") {
    const rec = forModel.objection_recorded as { play?: unknown } | undefined;
    const play = typeof rec?.play === "string" && rec.play in DEFAULT_PLAYS ? (rec.play as PlayKey) : null;
    const { next, closed } = cardNext(card, play);
    return contract({ saved, ...rest, card }, null, [...nextOf(forModel), ...next], closed);
  }
  return contract({ saved, ...rest, reply_needed: o.replyNeeded }, null, [...nextOf(forModel), CONTINUE]);
}

/** request_callback (callbackForCall's data): the facts as they are; what comes next by what happened. */
export function callbackContract(forModel: Record<string, unknown>): ResultContract {
  const own = nextOf(forModel);
  const facts = without(forModel, []);
  const anythingElse = "ask if there is anything else you can help with";
  const next = own.length ? own
    : forModel.booked === false && forModel.booking_card_in_chat !== true ? ["what happens next, in one short sentence"]
      : forModel.booking_in_chat === true ? ["confirm the day and time", anythingElse]
        : ["the booking card is in the chat: the buyer picks a time there", anythingElse];
  return contract(facts, null, next);
}

/** schedule_follow_up: scheduled (the time to confirm), or not (why). Its sentence is dropped. */
export function followUpContract(forModel: Record<string, unknown>, ok: boolean): ResultContract {
  const rest = without(withoutSentences(forModel), []);
  if (!ok) {
    const why = typeof forModel.rule === "string" ? forModel.rule : typeof forModel.error === "string" ? forModel.error : "it could not be scheduled";
    return contract({ ...rest, scheduled: false, why }, null, [...nextOf(forModel), "what happens next, in one short sentence"]);
  }
  return contract(
    { ...rest, scheduled: true, buyer_gets_text_message: true, link_back_to_chat: true, call: "goes on" }, null,
    [...nextOf(forModel), "confirm the time in the buyer's own words (due_local)", "ask if there is anything else you can help with"],
  );
}

/** A gated tool that did not run: not available now, why, and what is open instead (the card's open moves). */
export function notAvailableContract(why: string, next: readonly string[]): ResultContract {
  return contract({ not_available_now: true, why }, null, next.length ? [...next] : [CONTINUE]);
}

/** A research result (catalog, fit, form step): answered from its facts. */
export const FROM_FACTS = "answer the buyer from these facts";

/** What a refusal or failure opens when nothing more specific applies (as results-data words it). */
export const WHAT_NEXT = "what happens next, in one short sentence";

/** A tool that failed on its input (not a refusal): it is called again with what it asks for. */
export const RETRY_INPUT = "the same tool again, with the input facts.error asks for";

/** A refusal's rule when the quote waits for the team's approval (check_offer's, and the engine's held order form). */
const HELD_RULE = "Quote waits for the seller's approval";

/**
 * What a refusal opens, by tool and rule: each tool's own message (lib/agent/tools.ts, lib/team-questions) as short
 * labels. A result that carries its own `next` (results-data: the order form, a failed tool) keeps it instead.
 */
export const REFUSAL_NEXT: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  search_catalog: {
    "No published catalog yet": ["you will check product details with the team"],
    "No price list for this buyer's market": ["you will confirm prices with the team; no guessed price"],
  },
  check_fit: { "No published catalog yet": ["you will check product details with the team"] },
  check_offer: {
    "Quote not found for this buyer": ["create_quote first, without a discount"],
    [HELD_RULE]: ["the team is checking that price"],
    "Quote is no longer current": ["check_offer on the buyer's current quote"],
    "No price objection recorded": ["the buyer raised one: update_deal_state objection (too_expensive, open), then check_offer again", "otherwise: offer nothing"],
    "Lines needed": ["check_offer again with the smaller set's lines and sites"],
    "Not a smaller set": ["check_offer again with fewer units, items or sites than the quote"],
    "Not a larger set": ["check_offer again with more units than the quote"],
    "Fit check failed": ["check_offer again with a set that fits (facts.problems)"],
    "No published catalog yet": ["you will check product details with the team"],
    "No price list for this buyer's market": ["you will confirm prices with the team; no guessed price"],
  },
  ask_team: { "No question": ["ask_team again with the question as the team should read it, short"] },
  send_order_form: { [HELD_RULE]: ["the team is checking the price"] },
};

/** A refused or failed result (any converted tool but create_quote and update_deal_state): why, and what is open. */
export function notOkContract(name: string, forModel: Record<string, unknown>): ResultContract {
  const facts = without(withoutSentences(forModel), []);
  const rule = typeof forModel.rule === "string" ? forModel.rule : null;
  const own = nextOf(forModel);
  const labels = rule ? REFUSAL_NEXT[name]?.[rule] : undefined;
  const failedInput = !rule && typeof forModel.error === "string";
  const next = own.length ? own : labels?.length ? [...labels] : failedInput ? [RETRY_INPUT] : [WHAT_NEXT];
  // The quote waits for the team's approval: the tool stays closed until the app says it was approved.
  const closed = rule === HELD_RULE ? { [name]: HELD_CLOSED.send_order_form } : undefined;
  return contract(facts, null, next, closed);
}

/** What the order form in the chat opens. */
export const ORDER_FORM_NEXT = ["stay on the line while the buyer fills it in", "order_form_status when the buyer says done"] as const;

/** search_catalog, check_fit, order_form_status: their facts as they are, answered from. */
function researchContract(name: string, forModel: Record<string, unknown>): ResultContract {
  const facts = without(withoutSentences(forModel), []);
  if (name === "order_form_status" && forModel.open === true && forModel.submitted !== true) {
    return contract(facts, null, [...nextOf(forModel), FROM_FACTS, ORDER_FORM_NEXT[0]]);
  }
  return contract(facts, null, [...nextOf(forModel), FROM_FACTS]);
}

/** What check_offer opens: an offer made; none that fits (or none left). Figures come only from facts.offer. */
export const OFFER_MADE_NEXT = [
  "offer facts.offer: its terms, every figure as facts.offer gives it", "create_quote with facts.accept_with when the buyer accepts",
  "check_offer next when the buyer declines",
] as const;
export const NO_OFFER_NEXT = "no new offer now: answer from facts.why";
export const ANOTHER_OFFER_NEXT = "check_offer next if the buyer asks for another option";

/** What an offer said item by item opens (its figures in say.parts and facts.offer: nothing is worked out). */
export const OFFER_SAID_NEXT = [
  "offer it: its terms in a few words, then say.parts", "answer a price question from facts.offer (lines, totals)",
  "create_quote with facts.accept_with when the buyer accepts", "check_offer next when the buyer declines",
] as const;

/** The same for an offer presented by the text (a lean call, owner 15 Dec 2026): its price as present_price says. */
export const OFFER_PRESENTED_NEXT = [
  "offer it: its terms in a few words, then its price as present_price says", ...OFFER_SAID_NEXT.slice(1),
] as const;

/**
 * The offer's figures as create_quote's (lib/voice-guarded/offer-spoken.ts): each item by plain name with its
 * quantity and unit price (`lines`, the quote's lines_spoken), the parts to say in the seller's order, the basis.
 */
export type OfferSpoken = { sayInOrder: readonly string[]; orderLabel: string; linesSpoken: readonly unknown[]; linesBasis: string | null; priceParts?: QuotePriceParts };

/**
 * check_offer ok: the offer and its figures as data; next by the outcome. An offer said item by item (`spoken`, test
 * calls): facts.offer.lines are its items with quantity and unit price (as a quote's facts.lines), its totals stay
 * (before VAT, VAT, today, recurring), and say gives the parts in order like a ready quote's, so no amount is worked
 * out. Without it: no say (the figures as the tool gives them). `price` (a lean call's short offer, with its
 * priceParts; owner, 15 Dec 2026): say gives the figures as labelled groups and present_price follows, as a quote's.
 */
export function offerContract(forModel: Record<string, unknown>, spoken?: OfferSpoken | null, price?: PricePresentation | null): ResultContract {
  const facts = without(withoutSentences(forModel), []);
  const own = nextOf(forModel);
  const tier = volumePriceOf(forModel);
  if (forModel.offer && typeof forModel.offer === "object") {
    if (!spoken) return contract(facts, null, [...own, ...OFFER_MADE_NEXT, ...volumePriceNext(forModel)]);
    const offer = { ...(forModel.offer as Record<string, unknown>), lines: [...spoken.linesSpoken], ...(spoken.linesBasis ? { lines_basis: spoken.linesBasis } : {}) };
    if (price && spoken.priceParts) {
      const say = { order: OFFER_PRESENT_PRICE_ORDER, ...callPriceLogic(spoken.priceParts), then: "one closing question" };
      return contract({ ...facts, offer }, say, [...own, ...OFFER_PRESENTED_NEXT, ...volumePriceNext(forModel)], undefined, callPresentPrice(price, "say"));
    }
    const say = { order: `the offer, then ${spoken.orderLabel}`, parts: [...spoken.sayInOrder], then: "one closing question" };
    return contract({ ...facts, offer }, say, [...own, ...OFFER_SAID_NEXT, ...volumePriceNext(forModel)]);
  }
  const another = forModel.next_available === true ? [ANOTHER_OFFER_NEXT] : [];
  if (tier.length) {
    // Nothing more to offer, and the price list has a volume price within the ask: that is what is said.
    const { volume_price: _v, ...rest } = facts;
    void _v;
    return contract(rest, { order: "the price list's volume price", parts: tier, then: "one closing question" }, [...own, VOLUME_PRICE_ANSWER_NEXT, ...another]);
  }
  return contract(facts, null, [...own, NO_OFFER_NEXT, ...another]);
}

/** lookup_knowledge with no approved answer: its message as labels (the card "A question with no approved answer"). */
export const NO_ANSWER_NEXT = [
  "ask_team with the question and the buyer's words (do not tell the buyer)",
  "in one line: you don't have that detail yet; ask if it is a must-have or good to know",
  "promise an exact answer in one short line, then carry on with the sale",
] as const;
export const NO_ANSWER_CLOSED = { "a guessed answer": "no approved answer" } as const;

/**
 * lookup_knowledge: the approved answers under facts.approved_answers (a fact has no approved wording to say as
 * written, so no say); none: ask_team, silently.
 */
export function knowledgeContract(forModel: Record<string, unknown>): ResultContract {
  const hits = Array.isArray(forModel.facts) ? forModel.facts : [];
  const facts = { ...without(withoutSentences(forModel), ["facts"]), found: hits.length > 0, approved_answers: hits };
  return hits.length
    ? contract(facts, null, [...nextOf(forModel), "answer the buyer from facts.approved_answers, in your own words"])
    : contract(facts, null, [...nextOf(forModel), ...NO_ANSWER_NEXT], { ...NO_ANSWER_CLOSED });
}

/** ask_team: runs silently (noted, the buyer not told); the team's earlier answer when it already answered. */
export function askTeamContract(forModel: Record<string, unknown>): ResultContract {
  const facts = without(withoutSentences(forModel), []);
  if (forModel.sent === false) return contract(facts, null, [...nextOf(forModel), "answer the buyer from facts.answer, in your own words"]);
  return contract({ ...facts, noted: true, silent: true }, null, [...nextOf(forModel), CONTINUE]);
}

/** send_order_form sent (orderFormInChatForCall): the form in the chat, valid until; the agent stays on the line. */
export function orderFormContract(forModel: Record<string, unknown>): ResultContract {
  return contract(without(withoutSentences(forModel), []), null, [...nextOf(forModel), ...ORDER_FORM_NEXT]);
}

/** check_payment: signed or not, paid or not; never "paid" before the status is paid. */
export function paymentContract(forModel: Record<string, unknown>): ResultContract {
  const facts = without(withoutSentences(forModel), []);
  if (forModel.signed === true && forModel.payment === "paid") return contract({ ...facts, paid: true }, null, [...nextOf(forModel), "thank the buyer: the order is confirmed"]);
  if (forModel.signed === true) return contract({ ...facts, paid: false }, null, [...nextOf(forModel), FROM_FACTS], { "saying it is paid": "payment not confirmed yet" });
  return contract(facts, null, [...nextOf(forModel), FROM_FACTS]);
}

/** record_opt_out (optOutForCall): the exact reply, nothing else, then end_call. */
export function optOutContract(forModel: Record<string, unknown>): ResultContract {
  const reply = forModel.say_exactly ?? forModel.reply;
  const facts = without(withoutSentences(forModel), ["say_exactly", "say_nothing_else"]);
  return contract(facts, { exact: reply, then: "nothing else" }, ["end_call"]);
}

/** What a hand-off opens (handoffForCall's facts: the call goes on until the buyer's goodbye). */
export const HANDOFF_NEXT = ["tell the buyer briefly", "end_call after the goodbye"] as const;

/**
 * What end_call opens: nothing (the goodbye was said), or the goodbye (the response that called it had no words).
 * One word each: a label that reads as a sentence ("nothing more: the call is ending") was spoken aloud on live
 * Gemini test calls ("Goodbye. The call has ended.", 3 Dec 2026).
 */
export const END_CALL_NEXT = { said: "none", notSaid: "goodbye" } as const;

/** end_call: the call is ending (facts only); a goodbye only when the response had no words yet. */
export function endCallContract(forModel: Record<string, unknown>): ResultContract {
  const facts = without(withoutSentences(forModel), []);
  return contract(facts, null, [forModel.goodbye_said === false ? END_CALL_NEXT.notSaid : END_CALL_NEXT.said]);
}

/** switch_language: the language set (its name), or refused (the languages offered). */
export function switchLanguageContract(forModel: Record<string, unknown>, ok: boolean): ResultContract {
  const facts = without(withoutSentences(forModel), []);
  if (ok && typeof forModel.language === "string") {
    const nameEn = languageNameEn(forModel.language);
    return contract({ ...facts, language_name: nameEn }, null, [`continue in ${nameEn} from your next sentence`]);
  }
  const allowed = Array.isArray(forModel.allowed) ? forModel.allowed.filter((x): x is string => typeof x === "string") : [];
  return contract(facts, null, ["stay in the call's language", ...(allowed.length ? [`the buyer asked for another language: you can continue in ${namesOr(allowed)}`] : [])]);
}

/**
 * The contract for a converted result, or null (not converted: a tool outside CONTRACT_TOOLS, a refused or failed
 * quote, a refused save). `held`: create_quote held for approval; `ok`: the tool's outcome was ok.
 */
export function toContract(
  name: string, forModel: Record<string, unknown>,
  o: { ok: boolean; held: boolean; replyNeeded: boolean; offerSpoken?: OfferSpoken | null; price?: PricePresentation | null },
): ResultContract | null {
  if (name === "create_quote") {
    if (o.held) return heldQuoteContract(forModel);
    if (o.ok && (Array.isArray(forModel.say_in_order) || typeof forModel.say_this === "string" || presentedOf(forModel))) return readyQuoteContract(forModel);
    return null;
  }
  if (name === "update_deal_state") return o.ok ? dealStateContract(forModel, { replyNeeded: o.replyNeeded }) : null;
  if (name === "request_callback") return callbackContract(forModel);
  if (name === "schedule_follow_up") return followUpContract(forModel, o.ok);
  if (!CONTRACT_TOOLS.includes(name)) return null;
  if (name === "switch_language") return switchLanguageContract(forModel, o.ok);
  // check_fit's own ok:false is a set that does not fit (its problems), answered from its facts.
  if (!o.ok || (forModel.ok === false && name !== "check_fit")) return notOkContract(name, forModel);
  switch (name) {
    case "search_catalog": case "check_fit": case "order_form_status": return researchContract(name, forModel);
    case "check_offer": return offerContract(forModel, o.offerSpoken, o.price);
    case "lookup_knowledge": return knowledgeContract(forModel);
    case "ask_team": return askTeamContract(forModel);
    case "send_order_form": return orderFormContract(forModel);
    case "check_payment": return paymentContract(forModel);
    case "record_opt_out": return optOutContract(forModel);
    case "hand_off_to_human": return contract(without(withoutSentences(forModel), []), null, [...HANDOFF_NEXT]);
    case "end_call": return endCallContract(forModel);
    default: return null;
  }
}

/** The log line of a converted result. */
export function contractLogLine(name: string, c: ResultContract): string {
  return `contract: ${name} next=${c.next.length} closed=${c.closed ? Object.keys(c.closed).join(",") : "-"}`;
}

/** The log line of a gated tool that did not run. */
export const notAvailableLogLine = (name: string, why: string) => `contract: ${name} not available now (${why})`;

/**
 * The buyer asked for a call back, a call with a person, or a time to come back, in their own words (English and
 * Hebrew; simple keyword match, as asksForConcession).
 */
/** The parts of ASKS_CALL_OR_TIME that ask for a person (someone from the team), as written there. */
const PERSON_PARTS = [
  String.raw`\b(have|get) (someone|somebody|a person|your team|the team|them) (to )?call\b`,
  String.raw`\b(talk|speak) (to|with) (someone|somebody|a person|a human|a real person|your team|the team|a manager|a rep)\b`,
  "לדבר עם (מישהו|נציג|בן אדם|הצוות)",
];

/** The buyer asked for a person (the person parts of ASKS_CALL_OR_TIME). */
export const ASKS_FOR_PERSON = new RegExp(PERSON_PARTS.join("|"), "i");

const ASKS_CALL_OR_TIME = new RegExp([
  ...PERSON_PARTS,
  String.raw`\b(call me|ring me|phone me)\b`,
  String.raw`\bcall (me )?back\b`, String.raw`\bcallback\b`,
  String.raw`\b(can|could|would) (you|someone|somebody|they|your team|the team) (please )?call\b`,
  String.raw`\b(book|schedule|set up|arrange) (a |the )?(call|meeting)\b`,
  String.raw`\ba call with\b`,
  String.raw`\b(come|get) back to (me|us)\b`,
  String.raw`\bfollow up (with (me|us) )?(later|tomorrow|next)\b`,
  String.raw`\b(talk|speak) (again )?(later|tomorrow|next week|next month|after)\b`,
  String.raw`\b(remind|contact|reach|text|message) (me|us) (later|tomorrow|next|on|after|in)\b`,
  String.raw`\b(try|ask) (me|us) again\b`,
  "תתקשר", "תתקשרו", "שיתקשרו", "תחזור אליי", "תחזרו אליי", "לחזור אליי", "שיחזרו אליי", "תחזור אלי", "תחזרו אלי", "לחזור אלי",
  "לקבוע שיחה", "שיחה עם", "נדבר (מחר|אחר כך|בשבוע הבא|בהמשך)", "תזכיר לי",
].join("|"), "i");

/** Whether one of the buyer's last lines (the newest few) asks for a call or a time to come back. */
export function buyerAskedForCallOrTime(lines: readonly { role: string; text: string }[], last = 3): boolean {
  return lines.filter((l) => l.role === "buyer").slice(-last).some((l) => ASKS_CALL_OR_TIME.test(l.text));
}

/**
 * Whether the gated tools are closed now, from the lead's stored objections: an open objection on a default card (not
 * a safety card, not edited by the seller) whose concessions are closed. Then: why, and the card's open moves.
 */
export function gateNow(
  objections: readonly StoredObjection[] | null | undefined, playbook: ObjectionCardInput["playbook"], quote: LatestQuote,
  pending: readonly unknown[] = [],
): { why: string; next: string[] } | null {
  const open = readObjections(withPendingObjections(objections, pending, playbook)).find((o) => o.status === "open");
  if (!open?.play || !STEP_KINDS[open.play]) return null;
  const card = callObjectionCard({ play: open.play, words: open.words, done: open.steps, attempts: open.attempts, playbook, quote });
  if (card.concessions_open !== false) return null;
  return { why: CLOSED_REASON, next: cardNext(card, open.play).next };
}


/**
 * The stored objections with the `objection` inputs of update_deal_state calls the model made in the same batch (or
 * since the buyer's last line) applied on top, whether those calls already ran, failed or wait their turn: the gate
 * reads the objection the model just raised, not only the stored one. A step the tool would refuse (0, out of range)
 * counts as none; an input with an unknown play or status is skipped. Pure.
 */
export function withPendingObjections(
  objections: readonly StoredObjection[] | null | undefined, pending: readonly unknown[], playbook: ObjectionCardInput["playbook"],
): readonly StoredObjection[] | null | undefined {
  let out = objections;
  for (const raw of pending) {
    if (!raw || typeof raw !== "object") continue;
    let parsed = parseObjectionInput(raw, playbook);
    if (!parsed.ok) parsed = parseObjectionInput({ ...(raw as Record<string, unknown>), step: null, attempt: false }, playbook);
    if (!parsed.ok) continue;
    out = applyObjection(out, parsed.value, objectionAttemptsOf(playbook)).objections;
  }
  return out;
}
