/**
 * The result contract on every tool of a call (lib/voice-guarded/result-contract.ts, voice TEST calls only): the
 * guarantee that every tool in the voice tool schema has a conversion (a new tool without one fails here), the shape
 * of each converted result (facts, say?, next, closed?; no sentence field outside say), each tool's before/after, and
 * every safety line carried over word for word (the opt-out reply, the held quote and order form, the order form's
 * agreement, a failed tool, the call's language, check_offer's figures and standing offer). Pure; the engine wiring:
 * tests/integration/voice-result-contract-all.test.ts.
 */
import { describe, expect, it } from "vitest";
import {
  ANOTHER_OFFER_NEXT, CONTINUE, CONTRACT_TOOLS, FROM_FACTS, HANDOFF_NEXT, HELD_CLOSED, NO_ANSWER_CLOSED, NO_ANSWER_NEXT, NO_OFFER_NEXT,
  OFFER_MADE_NEXT, ORDER_FORM_NEXT, RETRY_INPUT, toContract, WHAT_NEXT, type ResultContract,
} from "@/lib/voice-guarded/result-contract";
import {
  FORM_NOT_AGREED_DATA, formNotSentForCall, handoffForCall, HELD_FORM_DATA, IMPERATIVE_SENTENCE, optOutForCall, orderFormInChatForCall, TOOL_FAILED_DATA,
} from "@/lib/voice-guarded/results-data";
import { END_CALL_TOOL, ORDER_FORM_STATUS_TOOL, SWITCH_LANGUAGE_TOOL, VOICE_TOOL_NAMES } from "@/lib/voice/tool-schema";
import { guardedTools } from "@/lib/voice-guarded/profile";
import { endCallResultForTest, HELD_FORM_RULE, SPEAK_FIELDS } from "@/lib/voice/engine";
import { OPT_OUT_REPLY } from "@/lib/agent/safety";
import { standingOfferNext } from "@/lib/voice-guarded/offer-next";
import { contractView } from "@/lib/voice/scripted-realtime";

const ok = { ok: true, held: false, replyNeeded: true };
const notOk = { ok: false, held: false, replyNeeded: true };

/** The keys a converted result may have at the top level, in this order (scheduling: the engine's, Gemini only). */
const CONTRACT_ORDER = ["facts", "say", "next", "closed"];
/** Sentence-style fields: never in a converted result outside `say` (the engine's SPEAK_FIELDS and the tools' own). */
const SENTENCE_KEYS = new Set<string>([...SPEAK_FIELDS, "reply", "kept_message", "cannot_remove_message", "say_nothing_else"]);

/** Every key of a value, at any depth (objects and arrays). */
function deepKeys(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) v.forEach((x) => deepKeys(x, out));
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { out.push(k); deepKeys(x, out); }
  return out;
}

/** The shape every converted result has: facts first, then say?, next (short labels), closed?; no sentence field outside say. */
function expectContract(c: ResultContract | null): asserts c is ResultContract {
  expect(c).not.toBeNull();
  const k = Object.keys(c!);
  expect(k).toEqual(CONTRACT_ORDER.filter((x) => k.includes(x)));
  expect(k).toContain("facts");
  expect(k).toContain("next");
  expect(c!.facts && typeof c!.facts === "object" && !Array.isArray(c!.facts)).toBe(true);
  expect(c!.next.length).toBeGreaterThan(0);
  for (const n of c!.next) expect(typeof n === "string" && n.trim().length > 0).toBe(true);
  const outsideSay = [...deepKeys(c!.facts), ...Object.keys(c!.closed ?? {})];
  expect(outsideSay.filter((x) => SENTENCE_KEYS.has(x))).toEqual([]);
  // No sentence the model could repeat in the facts (a tool's own message, an instruction): only data and labels.
  expect(JSON.stringify(c!.facts)).not.toMatch(IMPERATIVE_SENTENCE);
  for (const v of Object.values(c!.closed ?? {})) expect(typeof v).toBe("string");
}

/**
 * One sample result per tool, as the engine hands it to toContract on a test call (results as data, the tools' own
 * fields and messages where results-data keeps them): ok and not ok.
 */
const SAMPLES: Record<string, { ok: Record<string, unknown>; notOk: Record<string, unknown>; held?: boolean }> = {
  create_quote: {
    ok: { ok: true, status: "ready", quote: "Q-1005", say_in_order: ["six sensors at 590 shekels each", "the total today: 4,040"], order: "items, then totals", lines_spoken: [] },
    notOk: { ok: false, status: "awaiting_approval", quote: "Q-1005", say_exactly: "The team checks the price first." },
    held: true,
  },
  update_deal_state: { ok: { ok: true, saved: ["sites"], still_needed_before_quote: [] }, notOk: { ok: false, saved: [] } },
  request_callback: { ok: { ok: true, booking_card_in_chat: true }, notOk: { ok: false, booked: false, why: "No team calls", call: "goes on" } },
  schedule_follow_up: { ok: { ok: true, due_local: "Friday 20 November at 12:30" }, notOk: { ok: false, rule: "Too soon" } },
  search_catalog: {
    ok: { ok: true, items: [{ sku: "SNS-200", name: "Sensor", sold_here: true }], prices: "not shown on a call: prices come only from create_quote" },
    notOk: { ok: false, refused: true, rule: "No published catalog yet", message: "Tell the buyer you will check product details with the team." },
  },
  check_fit: {
    ok: { ok: true, problems: [], advice: [], lines: [{ sku: "SNS-200", qty: 6 }], prices: "not shown here: call create_quote, then say the price it gives you" },
    notOk: { ok: false, error: "lines must be [{sku, qty}]" },
  },
  check_offer: {
    ok: { ok: true, quote: "Q-1005 v1", offer: { offer_id: "OF-1", terms: "10% off", totals: { total_today_including_vat: "3,636" } }, accept_with: { offer: "OF-1" } },
    notOk: { ok: false, refused: true, rule: "No price objection recorded", message: "An offer answers a price objection or a discount request. Otherwise offer nothing." },
  },
  lookup_knowledge: {
    ok: { ok: true, facts: [{ id: "f1", topic: "Battery", fact: "The battery lasts five years.", source: "Datasheet" }] },
    notOk: { ok: true, facts: [], message: "Nothing on this. Do not guess. Follow the card \"A question with no approved answer\": call ask_team." },
  },
  ask_team: {
    ok: { ok: true, sent: true, must_have: null, message: "Sent to the team. Do not tell the buyer you sent it and do not say you are waiting." },
    notOk: { ok: false, refused: true, rule: "No question", message: "Give the question as the team should read it, short." },
  },
  send_order_form: { ok: orderFormInChatForCall({ ok: true, link: "https://x", valid_until: "2026-12-30", message: "Send this link." }), notOk: { ok: false, ...FORM_NOT_AGREED_DATA } },
  check_payment: {
    ok: { ok: true, signed: true, payment: "pending", message: "Payment is not confirmed yet. Never say it is paid until the status is paid." },
    notOk: { ...TOOL_FAILED_DATA },
  },
  record_opt_out: { ok: optOutForCall({ ok: true, reply: OPT_OUT_REPLY.en, message: "Reply with exactly this text." }, OPT_OUT_REPLY.en), notOk: { ...TOOL_FAILED_DATA } },
  hand_off_to_human: { ok: handoffForCall({ ok: true, message: "A person from the team will get back to the buyer." }), notOk: { ...TOOL_FAILED_DATA } },
  end_call: { ok: endCallResultForTest(true), notOk: { ...TOOL_FAILED_DATA } },
  order_form_status: { ok: { ok: true, open: true, step: "Company details", submitted: false }, notOk: { ...TOOL_FAILED_DATA } },
  switch_language: {
    ok: { ok: true, language: "he", message: "Continue in Hebrew from your next sentence." },
    notOk: { ok: false, rule: "Language not offered", allowed: ["en", "he"], message: "\"es\" is not a language this seller sells in." },
  },
};

/** Not converted (as before the pilot's extension): a refused or failed quote, a refused save. */
const NOT_OK_UNCONVERTED = new Set(["create_quote", "update_deal_state"]);

describe("the guarantee: every tool of a call has a contract conversion", () => {
  it("every tool in the voice tool schema is in CONTRACT_TOOLS (a new tool without a conversion fails here)", () => {
    const missing = [...VOICE_TOOL_NAMES].filter((n) => !CONTRACT_TOOLS.includes(n));
    expect(missing).toEqual([]);
    // ...including the voice-only tools and the guarded engine's own tool list (Classic's tools, order_form_status).
    for (const t of [END_CALL_TOOL, ORDER_FORM_STATUS_TOOL, SWITCH_LANGUAGE_TOOL]) expect(CONTRACT_TOOLS).toContain(t.name);
    for (const family of ["gemini", "openai"] as const) expect(guardedTools(family).map((t) => t.name).filter((n) => !CONTRACT_TOOLS.includes(n))).toEqual([]);
  });

  it("every tool in the voice tool schema has a sample here, and its ok result converts", () => {
    for (const name of VOICE_TOOL_NAMES) {
      expect(SAMPLES[name], `no contract sample for ${name}: add its conversion to toContract and a sample here`).toBeDefined();
      expectContract(toContract(name, SAMPLES[name].ok, ok));
    }
  });

  it("every tool's refusal or failure converts too (but a refused quote or save, as before)", () => {
    for (const name of VOICE_TOOL_NAMES) {
      const s = SAMPLES[name];
      const c = toContract(name, s.notOk, { ...notOk, held: !!s.held });
      if (NOT_OK_UNCONVERTED.has(name) && !s.held) expect(c).toBeNull();
      else expectContract(c);
    }
    expect(toContract("create_quote", { ok: false, refused: true, rule: "Before-quote fields missing" }, notOk)).toBeNull();
    expect(toContract("update_deal_state", { ok: false, refused: true, rule: "Invalid objection" }, notOk)).toBeNull();
  });

  it("a tool outside the voice tool schema is not converted", () => {
    expect(toContract("made_up_tool", { ok: true }, ok)).toBeNull();
  });

  it("the shape holds with the engine's extra fields (stage, reply_language, scheduling stays out of the contract)", () => {
    for (const name of VOICE_TOOL_NAMES) {
      const c = toContract(name, { ...SAMPLES[name].ok, reply_language: "he", scheduling: "WHEN_IDLE" }, ok);
      expectContract(c);
      expect((c as { scheduling?: unknown }).scheduling).toBeUndefined();
      // The call's language stays a field (results as data): on the facts of every converted result.
      expect(c.facts.reply_language).toBe("he");
    }
  });
});

describe("each tool: before (results as data) → after (contract)", () => {
  it("search_catalog: items and the prices label as facts; answered from them; a refusal: its message as a label", () => {
    const c = toContract("search_catalog", SAMPLES.search_catalog.ok, ok)!;
    expect(c).toEqual({ facts: SAMPLES.search_catalog.ok, next: [FROM_FACTS] });
    const r = toContract("search_catalog", SAMPLES.search_catalog.notOk, notOk)!;
    expect(r).toEqual({ facts: { ok: false, refused: true, rule: "No published catalog yet" }, next: ["you will check product details with the team"] });
    const noList = toContract("search_catalog", { ok: false, refused: true, rule: "No price list for this buyer's market", message: "Tell the buyer you will confirm prices with the team. Do not guess prices." }, notOk)!;
    expect(noList.next).toEqual(["you will confirm prices with the team; no guessed price"]);
  });

  it("check_fit: its facts (no money) as they are, a set that does not fit too; a bad input: the same tool again", () => {
    expect(toContract("check_fit", SAMPLES.check_fit.ok, ok)).toEqual({ facts: SAMPLES.check_fit.ok, next: [FROM_FACTS] });
    const noFit = { ok: false, problems: ["A gateway is needed per site."], advice: [], lines: [] };
    expect(toContract("check_fit", noFit, ok)).toEqual({ facts: noFit, next: [FROM_FACTS] });
    expect(toContract("check_fit", SAMPLES.check_fit.notOk, { ...notOk })).toEqual({ facts: { ok: false, error: "lines must be [{sku, qty}]" }, next: [RETRY_INPUT] });
  });

  it("check_offer offered: the offer and every figure as data, no say; next: offer it, accept, declined", () => {
    const figures = { total_today_including_vat: "₪3,636.00", recurring_total_including_vat: "₪118.00 / month" };
    const result = {
      ok: true, quote: "Q-1005 v1", price_basis: "including VAT", now: { total_today_including_vat: "₪4,040.00" },
      offer: { offer_id: "OF-1", trade: "commitment", terms: "10% off for a 12-month term", discount_percent: 10, totals: figures, saving_today_including_vat: "₪404.00" },
      tried: "next", fits: true, accept_with: { offer: "OF-1", lines: [], sites: 2, discount_percent: 10 }, if_declined: "check_offer next",
      beyond_this: "create_quote offer null goes to the seller for approval", reply_language: "he",
    };
    const c = toContract("check_offer", result, ok)!;
    expectContract(c);
    expect(c).toEqual({ facts: result, next: [...OFFER_MADE_NEXT] });
    expect(c.say).toBeUndefined();
    // The figures reach the model exactly as the tool gave them (amounts only from here).
    expect((c.facts.offer as { totals: unknown; saving_today_including_vat: unknown }).totals).toEqual(figures);
    expect((c.facts.offer as { saving_today_including_vat: unknown }).saving_today_including_vat).toBe("₪404.00");
  });

  it("check_offer with nothing that fits: why as facts, no new offer; another option only when next_available; the standing offer line first", () => {
    const none = { ok: true, quote: "Q-1005 v1", offer: null, tried: "smaller_start", fits: false, why: "not_offered_by_seller", next_available: true };
    expect(toContract("check_offer", none, ok)).toEqual({ facts: none, next: [NO_OFFER_NEXT, ANOTHER_OFFER_NEXT] });
    const line = standingOfferNext({ id: "OF-1", terms: "10% off for a 12-month term", quote: "Q-1005" });
    const standing = { ...none, why: "none_left", next_available: false, standing_offer: { id: "OF-1", terms: "10% off for a 12-month term", quote: "Q-1005" }, next: line };
    const c = toContract("check_offer", standing, ok)!;
    // The engine's standing-offer line (offerNextLine) reaches the model word for word, first.
    expect(c.next).toEqual([line, NO_OFFER_NEXT]);
    expect(c.facts.next).toBeUndefined();
  });

  it("check_offer refused: each rule's message as labels; the held quote closes check_offer", () => {
    expect(toContract("check_offer", SAMPLES.check_offer.notOk, notOk)!.next).toEqual([
      "the buyer raised one: update_deal_state objection (too_expensive, open), then check_offer again", "otherwise: offer nothing",
    ]);
    const held = toContract("check_offer", { ok: false, refused: true, rule: "Quote waits for the seller's approval", message: "Tell the buyer the team is checking that price." }, notOk)!;
    expect(held).toEqual({
      facts: { ok: false, refused: true, rule: "Quote waits for the seller's approval" }, next: ["the team is checking that price"],
      closed: { check_offer: "the quote waits for the team's approval" },
    });
    expect(toContract("check_offer", { ok: false, refused: true, rule: "Quote not found for this buyer", message: "Make the quote first." }, notOk)!.next).toEqual(["create_quote first, without a discount"]);
    expect(toContract("check_offer", { ok: false, refused: true, rule: "Something new" }, notOk)!.next).toEqual([WHAT_NEXT]);
  });

  it("lookup_knowledge: the approved answers in facts, no say (no approved wording); none: ask_team silently, no guess", () => {
    const c = toContract("lookup_knowledge", SAMPLES.lookup_knowledge.ok, ok)!;
    expect(c).toEqual({
      facts: { ok: true, found: true, approved_answers: SAMPLES.lookup_knowledge.ok.facts }, next: ["answer the buyer from facts.approved_answers, in your own words"],
    });
    const none = toContract("lookup_knowledge", SAMPLES.lookup_knowledge.notOk, ok)!;
    expect(none).toEqual({ facts: { ok: true, found: false, approved_answers: [] }, next: [...NO_ANSWER_NEXT], closed: { ...NO_ANSWER_CLOSED } });
    expect(none.next[0]).toMatch(/^ask_team /);
  });

  it("ask_team: runs silently (noted), next: continue the conversation, no say; already answered: from facts.answer", () => {
    expect(toContract("ask_team", SAMPLES.ask_team.ok, ok)).toEqual({ facts: { ok: true, sent: true, must_have: null, noted: true, silent: true }, next: [CONTINUE] });
    const answered = toContract("ask_team", { ok: true, sent: false, answer: "Yes, on-site in two days.", message: "The team already answered this question." }, ok)!;
    expect(answered).toEqual({ facts: { ok: true, sent: false, answer: "Yes, on-site in two days." }, next: ["answer the buyer from facts.answer, in your own words"] });
    expect(toContract("ask_team", SAMPLES.ask_team.notOk, notOk)!.next).toEqual(["ask_team again with the question as the team should read it, short"]);
  });

  it("send_order_form: the form in the chat and valid until as facts; stay on the line, order_form_status when done", () => {
    const c = toContract("send_order_form", SAMPLES.send_order_form.ok, ok)!;
    expect(c.facts).toEqual(SAMPLES.send_order_form.ok);
    expect(c.facts).toMatchObject({ link: "shown in the chat", form_in_chat: true, valid_until: "2026-12-30", read_link_aloud: false, you_stay_on_line: true });
    expect(c.next).toEqual([...ORDER_FORM_NEXT]);
  });

  it("send_order_form refused: the guard's and the tool's own next word for word; the held quote: its facts, closed", () => {
    const notAgreed = toContract("send_order_form", { ok: false, ...FORM_NOT_AGREED_DATA }, notOk)!;
    expect(notAgreed.next).toEqual([FORM_NOT_AGREED_DATA.next]);
    expect(notAgreed.facts).toMatchObject({ rule: FORM_NOT_AGREED_DATA.rule, why: FORM_NOT_AGREED_DATA.why });
    const notSent = formNotSentForCall({ ok: false, refused: true, rule: "Quote not found for this buyer", message: "Create a quote first with create_quote." });
    expect(toContract("send_order_form", notSent, notOk)!.next).toEqual(["create the quote first (create_quote)"]);
    const held = toContract("send_order_form", { ok: false, rule: HELD_FORM_RULE, ...HELD_FORM_DATA, reply_language: "he" }, notOk)!;
    expect(held).toEqual({ facts: { ok: false, rule: HELD_FORM_RULE, ...HELD_FORM_DATA, reply_language: "he" }, next: ["the team is checking the price"], closed: { ...HELD_CLOSED } });
  });

  it("check_payment: never paid before the status is paid", () => {
    const pending = toContract("check_payment", SAMPLES.check_payment.ok, ok)!;
    expect(pending).toEqual({ facts: { ok: true, signed: true, payment: "pending", paid: false }, next: [FROM_FACTS], closed: { "saying it is paid": "payment not confirmed yet" } });
    expect(toContract("check_payment", { ok: true, signed: true, payment: "paid", message: "Thank the buyer; the order is confirmed." }, ok)).toEqual({
      facts: { ok: true, signed: true, payment: "paid", paid: true }, next: ["thank the buyer: the order is confirmed"],
    });
    expect(toContract("check_payment", { ok: true, signed: false, order_form: "not sent" }, ok)).toEqual({ facts: { ok: true, signed: false, order_form: "not sent" }, next: [FROM_FACTS] });
  });

  it("record_opt_out: say.exact the reply (English and Hebrew, word for word), nothing else, next end_call", () => {
    for (const lang of ["en", "he"] as const) {
      const c = toContract("record_opt_out", { ...optOutForCall({ ok: true, reply: OPT_OUT_REPLY[lang], message: "x" }, OPT_OUT_REPLY[lang]), ...(lang === "he" ? { reply_language: "he" } : {}) }, ok)!;
      expectContract(c);
      expect(c.say).toEqual({ exact: OPT_OUT_REPLY[lang], then: "nothing else" });
      expect(c.next).toEqual(["end_call"]);
      expect(c.facts).toEqual({ ok: true, opted_out: true, contacted_again: false, ...(lang === "he" ? { reply_language: "he" } : {}) });
    }
    // A language with no fixed reply: the tool's own reply, still exact (its sentence dropped).
    const own = toContract("record_opt_out", { ok: true, reply: OPT_OUT_REPLY.en, message: "Reply with exactly this text and nothing else." }, ok)!;
    expect(own.say).toEqual({ exact: OPT_OUT_REPLY.en, then: "nothing else" });
    expect(own.facts).toEqual({ ok: true });
  });

  it("hand_off_to_human: handed off (handoffForCall's facts as they are); tell the buyer briefly, end_call after the goodbye", () => {
    const c = toContract("hand_off_to_human", SAMPLES.hand_off_to_human.ok, ok)!;
    expect(c).toEqual({ facts: SAMPLES.hand_off_to_human.ok, next: [...HANDOFF_NEXT] });
    expect(c.facts).toMatchObject({ handed_off: true, selling: "stopped", call: "goes on until the buyer says goodbye", at_goodbye: "a short goodbye, then end_call" });
  });

  it("end_call: minimal facts; a goodbye only when none was said", () => {
    expect(toContract("end_call", endCallResultForTest(true), ok)).toEqual({ facts: { ok: true, call: "ending" }, next: ["none"] });
    expect(toContract("end_call", endCallResultForTest(false), ok)).toEqual({ facts: { ok: true, call: "ending", goodbye_said: false }, next: ["goodbye"] });
    // 3 Dec 2026 ("Goodbye. The call has ended."): no label reads as a sentence to say.
    for (const said of [true, false]) {
      const c = toContract("end_call", endCallResultForTest(said), ok)!;
      for (const label of c.next) expect(label, label).toMatch(/^[a-z]+$/);
      expect(JSON.stringify(c)).not.toMatch(/call is ending|call has ended|nothing (more|else)/);
    }
  });

  it("order_form_status: the step as facts; open and not submitted: stay on the line", () => {
    expect(toContract("order_form_status", SAMPLES.order_form_status.ok, ok)).toEqual({
      facts: SAMPLES.order_form_status.ok, next: [FROM_FACTS, ORDER_FORM_NEXT[0]],
    });
    const closedForm = { ok: true, open: false, step: null, submitted: false };
    expect(toContract("order_form_status", closedForm, ok)).toEqual({ facts: closedForm, next: [FROM_FACTS] });
  });

  it("switch_language: the language set; refused: the languages offered", () => {
    expect(toContract("switch_language", SAMPLES.switch_language.ok, ok)).toEqual({
      facts: { ok: true, language: "he", language_name: "Hebrew" }, next: ["continue in Hebrew from your next sentence"],
    });
    expect(toContract("switch_language", SAMPLES.switch_language.notOk, notOk)).toEqual({
      facts: { ok: false, rule: "Language not offered", allowed: ["en", "he"] },
      next: ["stay in the call's language", "the buyer asked for another language: you can continue in English or Hebrew"],
    });
  });

  it("a tool that threw (TOOL_FAILED_DATA): its next word for word, on every converted tool", () => {
    for (const name of VOICE_TOOL_NAMES) {
      // The pilot's first four keep their own failure shapes (tests/unit/voice-result-contract.test.ts).
      if (["create_quote", "update_deal_state", "request_callback", "schedule_follow_up", "switch_language"].includes(name)) continue;
      const c = toContract(name, { ...TOOL_FAILED_DATA, reply_language: "he" }, notOk);
      expectContract(c);
      expect(c.facts).toEqual({ ok: false, error: TOOL_FAILED_DATA.error, reply_language: "he" });
      expect(c.next).toEqual([TOOL_FAILED_DATA.next]);
    }
  });
});

describe("the scripted model reads a contract's facts at the top level (lib/voice/scripted-realtime.ts contractView)", () => {
  it("facts spread, say/next/closed kept; any other result (lookup_knowledge's own facts array too) as it is", () => {
    const c = toContract("lookup_knowledge", SAMPLES.lookup_knowledge.notOk, ok)!;
    expect(contractView(c as unknown as Record<string, unknown>)).toEqual({ ok: true, found: false, approved_answers: [], next: [...NO_ANSWER_NEXT], closed: { ...NO_ANSWER_CLOSED } });
    const plain = { ok: true, facts: [], message: "Nothing on this." };
    expect(contractView(plain)).toBe(plain);
  });
});
