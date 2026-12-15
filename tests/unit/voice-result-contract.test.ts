/**
 * The result contract pilot (lib/voice-guarded/result-contract.ts): each converted result's shape and key order, the
 * objection card's open moves and closed tools, the gate from the stored objection, the buyer's explicit ask, and the
 * instruction line (pilot on and off). Pure; the engine wiring: tests/integration/voice-result-contract.test.ts.
 */
import { describe, expect, it } from "vitest";
import type { Playbook } from "@/db/schema";
import { DEFAULT_PLAYS } from "@/lib/agent/core/plays";
import { callObjectionCard, STEP_KINDS, withObjectionCard } from "@/lib/voice-guarded/objection-card";
import {
  buyerAskedForCallOrTime, callbackContract, cardNext, CLOSED_REASON, contractLogLine, dealStateContract, followUpContract, gateNow, heldQuoteContract,
  notAvailableContract, notAvailableLogLine, QUOTE_NEXT, readyQuoteContract, STEP_NAMES, toContract,
} from "@/lib/voice-guarded/result-contract";
import { callbackForCall, HELD_QUOTE_DATA, IMPERATIVE_SENTENCE } from "@/lib/voice-guarded/results-data";
import { CONTRACT_RESULTS_LINE, TOOL_RESULTS_LINE, toolResultsLine } from "@/lib/voice-guarded/instructions";
import { HELD_QUOTE_SAY } from "@/lib/voice/engine";
import { PRICES_AFTER_QUOTE_LINE, PRICES_AFTER_QUOTE_LINE_CONTRACT, pricesAfterQuoteLine } from "@/lib/voice-guarded/quote-flow";

const pb = (extra: Partial<Playbook> = {}) => ({ plays: {}, questionBudget: 3, callRole: null, objectionAttempts: 2, objections: [], ...extra }) as unknown as Playbook;
const keys = (o: object) => Object.keys(o);
const CONTRACT_ORDER = ["facts", "say", "next", "closed"];
/** The contract's top-level keys are a subsequence of facts, say, next, closed (in that order). */
const inOrder = (o: object) => {
  const k = keys(o).filter((x) => x !== "scheduling");
  expect(k).toEqual(CONTRACT_ORDER.filter((x) => k.includes(x)));
  expect(k[0]).toBe("facts");
  expect(k).toContain("next");
};

const framed = (order: string, parts: string[]) => ({
  ok: true, status: "ready", quote: "Q-1005", quote_in_chat: true, order, say_in_order: parts, amounts: "say as written", delivery: "about 5 days",
  exact_figures: "in the chat", after_quote: "one closing question", lines_spoken: [{ item: "wireless fridge sensor", qty: 6, each: "590 shekels" }],
  item_price_asked_later: "from lines_spoken, as written", stage: "Stage now: 4 Quote and close", reply_language: "he",
});

describe("create_quote", () => {
  it("ready: say.order, say.parts in the seller's order, then one closing question; facts.lines; next", () => {
    const items = ["six wireless fridge sensors at 590 shekels each", "two installations at 250 each", "the total today: 4,040 including VAT"];
    const c = readyQuoteContract(framed("items, then totals", items));
    inOrder(c);
    expect(c.say).toEqual({ order: "items, then totals", parts: items, then: "one closing question" });
    expect(keys(c.say!)).toEqual(["order", "parts", "then"]);
    expect(c.next).toEqual([...QUOTE_NEXT]);
    expect(c.facts.lines).toEqual([{ item: "wireless fridge sensor", qty: 6, each: "590 shekels" }]);
    expect(c.facts).toMatchObject({ quote: "Q-1005", quote_in_chat: true, delivery: "about 5 days", stage: "Stage now: 4 Quote and close", reply_language: "he" });
    for (const k of ["say_in_order", "order", "lines_spoken", "after_quote"]) expect(c.facts[k]).toBeUndefined();
    // Totals first (the seller's order): the parts follow it as given.
    const first = ["the total today: 4,040 including VAT", "six wireless fridge sensors at 590 shekels each"];
    expect(readyQuoteContract(framed("totals, then items", first)).say).toEqual({ order: "totals, then items", parts: first, then: "one closing question" });
  });

  it("held: say.exact is the held line, next limited, send_order_form closed", () => {
    const held = { say_exactly: HELD_QUOTE_SAY.en, ok: true, status: "awaiting_seller_approval", quote: "Q-1006", ...HELD_QUOTE_DATA };
    const c = heldQuoteContract(held);
    inOrder(c);
    expect(c.say).toEqual({ exact: HELD_QUOTE_SAY.en });
    expect(c.next).toEqual(["answer the buyer's other questions, with no price", "update_deal_state for an objection"]);
    expect(c.closed).toEqual({ send_order_form: "the quote waits for the team's approval" });
    expect(c.facts).toMatchObject({ quote_held: true, final: false, quote: "Q-1006" });
    expect(c.facts.say_exactly).toBeUndefined();
    expect(toContract("create_quote", held, { ok: true, held: true, replyNeeded: true })).toEqual(c);
  });

  it("a refused quote is not converted", () => {
    expect(toContract("create_quote", { ok: false, refused: "quote" }, { ok: false, held: false, replyNeeded: true })).toBeNull();
  });
});

describe("update_deal_state", () => {
  const save = { ok: true, saved: ["sites"], ignored_unknown: [], kept_verified: [], still_needed_before_quote: [], stage: "Stage now: 2 Understand" };

  it("a plain save: saved first, reply_needed, next continue the conversation, no say or closed", () => {
    const c = dealStateContract(save, { replyNeeded: false });
    expect(keys(c)).toEqual(["facts", "next"]);
    expect(keys(c.facts)[0]).toBe("saved");
    expect(c.facts).toMatchObject({ saved: ["sites"], stage: "Stage now: 2 Understand", reply_needed: false });
    expect(c.next).toEqual(["continue the conversation"]);
    expect(dealStateContract(save, { replyNeeded: true }).facts.reply_needed).toBe(true);
    // A next line already on the result (quantities go on create_quote) comes first.
    expect(dealStateContract({ ...save, next: "quantities go on create_quote" }, { replyNeeded: true }).next).toEqual(["quantities go on create_quote", "continue the conversation"]);
  });

  it("\"my partner decides\" on a default card: next has the ask move, closed lists the two tools; the card under facts.card", () => {
    const card = callObjectionCard({ play: "someone_else_decides", words: "my partner decides", done: [], attempts: 0, playbook: pb(), quote: null });
    expect(card.concessions_open).toBe(false);
    const forModel = withObjectionCard({ ...save, objection_recorded: { play: "someone_else_decides", status: "open", steps_used: [1], attempts: 0 } }, card);
    const c = dealStateContract(forModel, { replyNeeded: true });
    inOrder(c);
    expect(keys(c)).toEqual(["facts", "next", "closed"]);
    expect(c.next[0]).toBe("ask who decides and what the partner will care about most (step 1)");
    expect(c.next.join(" ")).not.toMatch(/request_callback|schedule_follow_up/);
    expect(c.closed).toEqual({ schedule_follow_up: CLOSED_REASON, request_callback: CLOSED_REASON });
    expect(CLOSED_REASON).toBe("after understanding the concern");
    expect(c.facts.card).toEqual(card);
    expect(c.facts.reply_needed).toBeUndefined();
    expect(contractLogLine("update_deal_state", c)).toBe("contract: update_deal_state next=2 closed=schedule_follow_up,request_callback");
  });

  it("concessions open: every move not done, nothing closed", () => {
    const card = callObjectionCard({ play: "someone_else_decides", words: "my partner decides", done: [1, 2], attempts: 1, playbook: pb(), quote: null });
    expect(card.concessions_open).toBe(true);
    const c = cardNext(card, "someone_else_decides");
    expect(c.closed).toBeUndefined();
    expect(c.next).toEqual(["offer a short call with them (request_callback) (step 3)", "a time to come back (schedule_follow_up) (step 4)"]);
  });

  it("a seller-edited card: its moves in its own order, no closed list", () => {
    const own = pb({ callRole: "our sales manager", plays: { someone_else_decides: { own: { when: "w", do: ["Offer a call with <role>.", "Ask who else decides."], example: "e", notThis: "n" } } } as never });
    const card = callObjectionCard({ play: "someone_else_decides", words: "my partner decides", done: [], attempts: 0, playbook: own, quote: null });
    const forModel = withObjectionCard({ ...save, objection_recorded: { play: "someone_else_decides", status: "open" } }, card);
    const c = dealStateContract(forModel, { replyNeeded: true });
    expect(c.closed).toBeUndefined();
    expect(keys(c)).toEqual(["facts", "next"]);
    expect(c.next).toEqual(["Offer a call with our sales manager. (step 1)", "Ask who else decides. (step 2)"]);
  });

  it("every default card has a short name per move", () => {
    for (const [play, kinds] of Object.entries(STEP_KINDS)) {
      expect(STEP_NAMES[play as keyof typeof STEP_NAMES]?.length, play).toBe(kinds!.length);
      expect(DEFAULT_PLAYS[play as keyof typeof DEFAULT_PLAYS].do.length, play).toBe(kinds!.length);
    }
  });

  it("a refused save is not converted", () => {
    expect(toContract("update_deal_state", { ok: false }, { ok: false, held: false, replyNeeded: true })).toBeNull();
  });
});

describe("request_callback and schedule_follow_up", () => {
  it("request_callback booked, free times and card: facts, next", () => {
    const booked = callbackContract(callbackForCall({ ok: true, booked: true, call_local: "Thursday at 10:00", message: "Booked: ..." }, { ok: true, cardPosted: false }));
    inOrder(booked);
    expect(booked.facts).toMatchObject({ booked: true, call_local: "Thursday at 10:00", booking_in_chat: true });
    expect(booked.facts.message).toBeUndefined();
    expect(booked.next).toEqual(["confirm the day and time", "ask if there is anything else you can help with"]);
    const free = callbackContract(callbackForCall({ ok: true, booked: false, alternatives: [{ local: "Thursday 11:00" }], message: "Not booked: that time is already taken." }, { ok: true, cardPosted: false }));
    expect(free.next).toEqual(["the buyer picks one of free_times; then request_callback again with its time"]);
    expect(free.facts.next).toBeUndefined();
    const card = callbackContract(callbackForCall({ ok: true, link: "x" }, { ok: true, cardPosted: false }));
    expect(card.next[0]).toBe("the booking card is in the chat: the buyer picks a time there");
  });

  it("schedule_follow_up ok and refused: no sentence, the time to confirm", () => {
    const c = followUpContract({ ok: true, due_local: "Friday 20 November at 12:30", due_short: "Fri 12:30", message: "Scheduled. Confirm the time back..." }, true);
    inOrder(c);
    expect(c.facts).toEqual({ ok: true, due_local: "Friday 20 November at 12:30", due_short: "Fri 12:30", scheduled: true, buyer_gets_text_message: true, link_back_to_chat: true, call: "goes on" });
    expect(c.next).toEqual(["confirm the time in the buyer's own words (due_local)", "ask if there is anything else you can help with"]);
    const no = followUpContract({ ok: false, rule: "Time in the past", message: "Pick another time." }, false);
    expect(no.facts).toMatchObject({ scheduled: false, why: "Time in the past" });
    expect(no.facts.message).toBeUndefined();
  });

  it("not available now: facts and the open moves", () => {
    const c = notAvailableContract(CLOSED_REASON, ["ask who decides (step 1)"]);
    expect(c).toEqual({ facts: { not_available_now: true, why: CLOSED_REASON }, next: ["ask who decides (step 1)"] });
    expect(notAvailableLogLine("request_callback", CLOSED_REASON)).toBe("contract: request_callback not available now (after understanding the concern)");
  });

  it("no converted result carries an imperative sentence start", () => {
    const all = [
      readyQuoteContract(framed("items, then totals", ["six sensors at 590 shekels each"])),
      followUpContract({ ok: true, due_local: "Friday", message: "Scheduled. Confirm the time back to the buyer." }, true),
      callbackContract(callbackForCall({ ok: true, booked: true, call_local: "Thursday", message: "Booked. Confirm the day." }, { ok: true, cardPosted: false })),
    ];
    for (const c of all) expect(JSON.stringify(c)).not.toMatch(IMPERATIVE_SENTENCE);
  });
});

describe("the gate and the buyer's explicit ask", () => {
  const open = (steps: number[], words = "my partner decides") => [{ play: "someone_else_decides" as const, words, steps, status: "open" as const, attempts: 0 }];

  it("closed while no move to understand and answer is done; open after; none for a safety play, a seller's card or nothing open", () => {
    expect(gateNow(open([]), pb(), null)).toEqual({ why: CLOSED_REASON, next: ["ask who decides and what the partner will care about most (step 1)", "a short summary for that person (step 2)"] });
    expect(gateNow(open([1, 2]), pb(), null)).toBeNull();
    expect(gateNow([{ play: "asks_for_person", words: "a person please", steps: [], status: "open", attempts: 0 }], pb(), null)).toBeNull();
    const own = pb({ plays: { someone_else_decides: { own: { when: "w", do: ["Offer a call."], example: "e", notThis: "n" } } } as never });
    expect(gateNow(open([]), own, null)).toBeNull();
    expect(gateNow([{ ...open([])[0], status: "settled" as const }], pb(), null)).toBeNull();
    expect(gateNow(null, pb(), null)).toBeNull();
  });

  it("explicit asks (English, Hebrew) among the buyer's last lines; other words are not", () => {
    const b = (text: string) => [{ role: "buyer", text }];
    for (const t of ["Can you call me back tomorrow?", "I'd like to speak with someone from your team", "Let's book a call with my partner", "Get back to me next week", "תחזרו אליי מחר", "אפשר לקבוע שיחה?"]) {
      expect(buyerAskedForCallOrTime(b(t)), t).toBe(true);
    }
    for (const t of ["My partner decides", "I need to think about it", "That's too expensive", "OK, sounds good"]) expect(buyerAskedForCallOrTime(b(t)), t).toBe(false);
    // The ask two buyer lines ago still counts ("call me back" ... "10 am").
    expect(buyerAskedForCallOrTime([{ role: "buyer", text: "call me back" }, { role: "agent", text: "What time?" }, { role: "buyer", text: "10 am" }])).toBe(true);
    // An agent's words never count.
    expect(buyerAskedForCallOrTime([{ role: "agent", text: "Shall I book a call with the team?" }, { role: "buyer", text: "my partner decides" }])).toBe(false);
  });
});

describe("the instruction line", () => {
  it("pilot on: the three parts and the rule for other results (its never-quote sentence kept); off: today's line", () => {
    expect(toolResultsLine(true)).toBe(CONTRACT_RESULTS_LINE);
    expect(toolResultsLine(false)).toBe(TOOL_RESULTS_LINE);
    expect(CONTRACT_RESULTS_LINE).toContain("A tool result has facts (for you), say (what to say, when present, in that order) and next (the only actions open now).");
    expect(CONTRACT_RESULTS_LINE).toContain("Never quote a tool result or its message into the conversation");
    expect(CONTRACT_RESULTS_LINE).toContain("say_in_order, say_exactly, say_this");
  });

  it("the 5 Order form prices line names the contract's fields with the pilot on, today's fields off", () => {
    expect(pricesAfterQuoteLine(true)).toBe(PRICES_AFTER_QUOTE_LINE_CONTRACT);
    expect(PRICES_AFTER_QUOTE_LINE_CONTRACT).toContain("facts.lines");
    // say.totals since 15 Dec 2026 (a lean call's quote presented by the text).
    expect(PRICES_AFTER_QUOTE_LINE_CONTRACT).toContain("say.totals");
    expect(pricesAfterQuoteLine(false)).toBe(PRICES_AFTER_QUOTE_LINE);
  });
});
