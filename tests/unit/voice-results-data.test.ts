/**
 * Results as data (owner decision, 1 Dec 2026; voice test calls): every converted tool result carries facts and short
 * labels, never an imperative sentence the model could read aloud; words that must be said exactly stay exact, as
 * say_exactly. Buyer calls keep the sentence results (tests/integration/voice-guarded.test.ts, voice-call-wiring.test.ts).
 */
import { describe, expect, it } from "vitest";
import {
  callbackForCall, FORM_NOT_AGREED_DATA, formNotSentForCall, guardedQuoteForCall, handoffForCall, HELD_FORM_DATA, HELD_QUOTE_DATA, IMPERATIVE_SENTENCE,
  KEPT_DATA, optOutForCall, orderFormInChatForCall, refusedQuoteForCall, removalKeepForCall, smallerQuoteHoldForCall, TOOL_FAILED_DATA, withoutSentences,
} from "@/lib/voice-guarded/results-data";
import {
  FORM_NOT_AGREED, formNotSentMessage, HANDOFF_RESULT_MESSAGE, HELD_FORM_MESSAGE, HELD_QUOTE_MESSAGE, HELD_QUOTE_SAY, heldQuoteForModel, keptMessage, ORDER_FORM_IN_CHAT_MESSAGE,
  refusedQuoteMessage, removalKeepLine, smallerQuoteHold, TOOL_FAILED_ERROR,
} from "@/lib/voice/engine";
import { OPT_OUT_REPLY } from "@/lib/agent/safety";

const noSentence = (r: unknown) => expect(JSON.stringify(r)).not.toMatch(IMPERATIVE_SENTENCE);

describe("the check itself", () => {
  it("catches the old sentence results and passes labels", () => {
    for (const old of [
      HANDOFF_RESULT_MESSAGE, ORDER_FORM_IN_CHAT_MESSAGE, HELD_QUOTE_MESSAGE, HELD_FORM_MESSAGE, TOOL_FAILED_ERROR, FORM_NOT_AGREED.message,
      formNotSentMessage({ rule: "x" }), refusedQuoteMessage(["Sites"]), `The buyer is opted out and will not be contacted again. Say exactly this and nothing else: ${OPT_OUT_REPLY.en}`,
    ]) expect(JSON.stringify({ message: old })).toMatch(IMPERATIVE_SENTENCE);
    noSentence({ next: "check and get back to the buyer", say_exactly: "Understood." });
  });
});

describe("each converted result (test calls)", () => {
  it("hand-off: handed off, buyer not told yet, the call goes on", () => {
    const r = handoffForCall({ ok: true, message: "A person from the team will get back to the buyer. Tell the buyer so in one short sentence; do not continue selling." });
    expect(r).toMatchObject({ ok: true, handed_off: true, buyer_told: false, team_gets_back_to_buyer: true, call: "goes on until the buyer says goodbye" });
    expect(r.message).toBeUndefined();
    noSentence(r);
  });

  it("order form in the chat: what the buyer does there, the agent stays on the line, the link never read", () => {
    const r = orderFormInChatForCall({ ok: true, link: "https://x.test/f/abc", message: "Tell the buyer the link is in the chat." });
    expect(r).toMatchObject({ link: "shown in the chat", form_in_chat: true, buyer_fills: ["company details", "sign", "pay"], you_stay_on_line: true, read_link_aloud: false });
    expect(JSON.stringify(r)).not.toContain("https://");
    noSentence(r);
  });

  it("held quote: the line as say_exactly (exact words kept), the held state as labels, no figure", () => {
    for (const lang of ["en", "he"] as const) {
      const r = heldQuoteForModel(
        { ok: true, status: "awaiting_seller_approval", quote: "Q-7 v2", totals: "not final", cannot_remove: ["INST-1"], cannot_remove_message: "These lines cannot be removed… Tell the buyer they are required.", reply_language: lang === "he" ? "he" : undefined },
        lang, null, { asData: true },
      );
      expect(Object.keys(r)[0]).toBe("say_exactly");
      expect(r.say_exactly).toBe(HELD_QUOTE_SAY[lang]);
      expect(r).toMatchObject({ ...HELD_QUOTE_DATA, cannot_remove: ["INST-1"], cannot_remove_why: "required" });
      for (const k of ["say_this", "message", "totals", "cannot_remove_message"]) expect(r).not.toHaveProperty(k);
      if (lang === "he") expect(r.reply_language).toBe("he");
      noSentence(r);
    }
    // A buyer call (no asData): as before.
    const old = heldQuoteForModel({ ok: true, status: "awaiting_seller_approval" }, "en", null);
    expect(old).toMatchObject({ say_this: HELD_QUOTE_SAY.en, message: HELD_QUOTE_MESSAGE });
  });

  it("held order form: not sent, why, the team is checking", () => {
    noSentence(HELD_FORM_DATA);
    expect(HELD_FORM_DATA).toMatchObject({ form_sent: false, why: "the quote waits for the team's approval" });
  });

  it("opt-out: the exact reply as say_exactly, nothing else; no message, no duplicate reply field", () => {
    for (const lang of ["en", "he"] as const) {
      const r = optOutForCall({ ok: true, reply: OPT_OUT_REPLY.en, message: "Say exactly this…" }, OPT_OUT_REPLY[lang]);
      expect(r).toEqual({ ok: true, opted_out: true, contacted_again: false, say_exactly: OPT_OUT_REPLY[lang], say_nothing_else: true });
    }
  });

  it("a tool that threw: data, what comes next as a label", () => {
    expect(TOOL_FAILED_DATA).toEqual({ ok: false, error: "tool failed", next: "check and get back to the buyer" });
  });

  it("a ready quote's fallback summary: say_this kept, no message", () => {
    const r = guardedQuoteForCall({ ok: true, quote: "Q-1 v1", message: "The quote message was sent to the buyer by the app. Do not repeat the lines or totals." }, "Six sensors… That's … today.");
    expect(r).toMatchObject({ say_this: "Six sensors… That's … today.", quote_in_chat: true, amounts: "say as written" });
    expect(r.message).toBeUndefined();
  });

  it("order form not agreed / not sent: refused, why, what is next; never a success", () => {
    noSentence(FORM_NOT_AGREED_DATA);
    const held = formNotSentForCall({ ok: false, ...FORM_NOT_AGREED_DATA });
    expect(held).toMatchObject({ form_sent: false, form_in_chat: false, why: "the buyer has not agreed to it yet", next: FORM_NOT_AGREED_DATA.next });
    const missing = formNotSentForCall({ ok: false, rule: "Before-quote fields missing", missing: ["Company"], message: "Ask the buyer for these first." });
    expect(missing).toMatchObject({ form_sent: false, why: "Before-quote fields missing", missing: ["Company"], next: "ask the buyer for the missing details first" });
    expect(missing.message).toBeUndefined();
    noSentence(missing);
    expect(formNotSentForCall({ ok: false, error: "boom" })).toMatchObject({ why: "boom", next: "what happens next, in one short sentence" });
  });

  it("refused quote (facts missing): what is missing, what comes next, no prices", () => {
    const r = refusedQuoteForCall({ ok: false, rule: "Before-quote fields missing", missing: ["Sites"], message: "Ask the buyer…" }, ["Sites"]);
    expect(r).toMatchObject({ refused: "quote", why: "facts not saved yet", missing: ["Sites"], prices_to_say: "none until create_quote makes a quote" });
    expect(r.message).toBeUndefined();
    noSentence(r);
  });

  it("removal and smaller-quote guards: labels (the old v2 sentences were English and Hebrew prose)", () => {
    const keep = removalKeepForCall(["installation"], true);
    expect(keep).toEqual({
      rule: "Removal not asked", refused: "quote", why: "removal not asked by the buyer", keep: ["installation"], required: "for each site",
      next: "the same quote again, with that line", offer_removal: false, mention_to_buyer: false,
    });
    const smaller = smallerQuoteHoldForCall("1 site");
    expect(smaller).toMatchObject({ rule: "Smaller quote not asked", refused: "quote", why: "smaller set not asked by the buyer", smaller: "1 site", current_quote: "stays", mention_to_buyer: false });
    noSentence([keep, smaller]);
    // The old test-call texts did read as instructions.
    expect(JSON.stringify(removalKeepLine(["installation"], true, "en"))).toMatch(/Do not offer/);
    expect(JSON.stringify(smallerQuoteHold("1 site", "en"))).toMatch(/Do not offer/);
  });

  it("a kept number: data next to kept_as_buyer_said (the old keptMessage was a sentence)", () => {
    expect(keptMessage([{ label: "Sites", value: "2" }])).toMatch(/^Not changed: Sites stays 2/);
    expect(KEPT_DATA).toMatchObject({ changed: false, kept_until: "the buyer says the new number" });
  });

  it("request_callback: booked, not booked with free times, the card only, refusals; the call goes on in each", () => {
    const booked = callbackForCall({ ok: true, booked: true, call_local: "Tue 3 Dec, 10:00", call_short: "Tue 10:00", message: "Booked: … Confirm the day and time back to the buyer in one short sentence…" }, { ok: true, cardPosted: false });
    expect(booked).toMatchObject({ booked: true, call_local: "Tue 3 Dec, 10:00", booking_in_chat: true, confirm_to_buyer: "the day and time", call: "goes on" });
    const notBooked = callbackForCall({
      ok: true, booked: false, asked_local: "Tue 3 Dec, 09:00", alternatives: [{ local: "Tue 3 Dec, 10:00" }, { local: "Tue 3 Dec, 11:00" }],
      message: "Not booked: that time is already taken. Offer the buyer the nearest free times, in their wording: …",
    }, { ok: true, cardPosted: false });
    expect(notBooked).toMatchObject({ booked: false, why: "that time is already taken", free_times: ["Tue 3 Dec, 10:00", "Tue 3 Dec, 11:00"], booking_link_in_chat: true });
    const none = callbackForCall({ ok: true, booked: false, alternatives: [], message: "Not booked: that time has passed, and the team has no free time in the next 7 days. Tell the buyer…" }, { ok: true, cardPosted: false });
    expect(none).toMatchObject({ why: "that time has passed", free_times: [] });
    const card = callbackForCall({ ok: true, message: "The booking card is now in the chat, right under your reply. Tell the buyer…" }, { ok: true, cardPosted: false });
    expect(card).toMatchObject({ booking_card_in_chat: true, buyer_picks_time_on_card: true, read_link_aloud: false, call: "goes on" });
    const refusedCard = callbackForCall({ ok: false, rule: "Not booked: slot gone", message: "…" }, { ok: false, cardPosted: true });
    expect(refusedCard).toMatchObject({ booked: false, why: "Not booked: slot gone", booking_card_in_chat: true });
    const refused = callbackForCall({ ok: false, rule: "No team calendar", message: "…" }, { ok: false, cardPosted: false });
    expect(refused).toMatchObject({ booked: false, link_sent: false, booking_card_in_chat: false, call: "goes on" });
    for (const r of [booked, notBooked, none, card, refusedCard, refused]) {
      expect(r.message).toBeUndefined();
      noSentence(r);
    }
  });

  it("withoutSentences drops only the sentence fields", () => {
    expect(withoutSentences({ ok: true, message: "m", kept_message: "k", cannot_remove_message: "c", reply: "r", quote: "Q-1" })).toEqual({ ok: true, quote: "Q-1" });
  });
});
