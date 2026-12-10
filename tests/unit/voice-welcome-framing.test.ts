/**
 * B3 (call wiring v2, test calls; owner-approved 28 Nov 2026): fixed sentences only where a mistake costs.
 * (a) the welcome as a checklist and the free pick-up line; (b) a quote framed in the model's own words around fixed
 * amount phrases, checked before it is spoken; (c) the recording notice marked as said only when it was said.
 */
import { describe, expect, it } from "vitest";
import { CALL_CARD_REPLY, lineHasNotice, mentionsRecording, noticeAfterPrompt, openerWithNotice, pickUpPrompt, topicOf, welcomeInstructions, welcomePrompt } from "@/lib/voice-guarded/welcome";
import { FREE_RECORDING_NOTICE_FOR_BUYER_CALLS, freeRecordingNoticeFor } from "@/lib/voice/settings";
import { audioCorrectionNote, checkQuoteAmounts, checkQuoteFraming, fallbackLine, framedQuoteForModel } from "@/lib/voice-guarded/quote-framing";
import { quoteSpokenText } from "@/lib/voice-guarded/quote-spoken";
import { RECORDING_ASKED_REPLY, RECORDING_NOTICE } from "@/lib/voice/recording-settings";
import { CARD_REPLY } from "@/lib/agent/safety";
import { openerText } from "@/lib/agent/core/opener";

const OPENER = "Hi Test, this is Maya, the automated assistant of Polar Demo. You asked about monitoring your fridge temperatures. How do you check them today?";

describe("B3 (a): the welcome as a checklist", () => {
  it("the required elements, the notice word for word when recorded, the topic, the opener's question; the written opener as the source", () => {
    const w = { agent: "Maya", seller: "Polar Demo", topic: topicOf(OPENER, "en"), opener: OPENER };
    expect(w.topic).toBe("monitoring your fridge temperatures");
    expect(welcomePrompt(w, { notice: RECORDING_NOTICE.en, language: "en" })).toBe([
      "The call has just connected. Speak first, in one short turn, in English. Say, in your own words and in this order:",
      "- your name, Maya, and that you are the automated assistant of Polar Demo;",
      "- this sentence, word for word: \"Some calls may be recorded for quality review.\"",
      "- the topic they asked about, as the written opener below names it (required);",
      "- the opening question of the written opener below, as written (required; translate it only if you speak another language). Do not replace it with a question of your own.",
      `Nothing else: no offer, no price and no second question. The topic and the question come from the written opener: "${OPENER}"`,
    ].join("\n"));
    // Not recorded, no topic: those lines out; another language: the notice said in it.
    const plain = welcomePrompt({ ...w, topic: null }, { notice: null, language: "en" });
    expect(plain).not.toMatch(/word for word|- the topic they asked about/);
    expect(welcomePrompt(w, { notice: RECORDING_NOTICE.en, language: "fr" })).toContain("- this sentence, word for word (in French): ");
    expect(topicOf("Hi Test, this is Maya. You asked to hear from us. What made you get in touch today?", "en")).toBeNull();
    expect(topicOf("היי טסט, כאן מאיה מהשירות האוטומטי של פולאר. פנית אלינו בנושא ניטור טמפרטורה. איך אתם בודקים היום?", "he")).toBe("ניטור טמפרטורה");
  });

  it("the pick-up line of a call that continues a chat is free (the notice first when it is to be said)", () => {
    expect(pickUpPrompt({ notice: RECORDING_NOTICE.en, language: "en" })).toBe([
      "The call has just connected; the buyer switched the chat to voice. Do not greet them as if new, do not introduce yourself and do not say you are an automated assistant.",
      "First say this sentence, word for word: \"Some calls may be recorded for quality review.\"",
      "Then pick up where the chat was: answer the buyer's last open message or re-ask your last open question, in one or two sentences, in English.",
    ].join("\n"));
    expect(pickUpPrompt({ notice: null, language: "he" })).not.toContain("word for word");
  });

  it("the instructions name the opener as the reference", () => {
    const text = `Your opening line, which you say first when the call connects: "${OPENER}"\nAfter it...\n## This call\nWhen the call connects, say your opening line, then listen.`;
    expect(welcomeInstructions(text)).toBe(
      `Your written opener, for reference only (when the call connects you say your welcome in your own words, as the system asks): "${OPENER}"\nAfter it...\n## This call\nWhen the call connects, say your welcome as the system asks, then listen.`,
    );
  });

  it("the card-number reply stays fixed, worded for a call", () => {
    expect(CALL_CARD_REPLY.en).toBe("For your security, please don't share card details on this call. You'll pay on a secure page from the order form link.");
    expect(CARD_REPLY.en).toContain("don't send card details here");
  });
});

describe("the opener's question and topic required as written (owner decision, 10 Dec 2026)", () => {
  const QUESTION = { en: "Which fridge gives you the most trouble this week?", he: "איזה מקרר עושה לכם הכי הרבה בעיות השבוע?" };
  const TOPIC = { en: "monitoring your fridge temperatures", he: "ניטור טמפרטורה" };
  const QUESTION_ITEM = "- the opening question of the written opener below, as written (required; translate it only if you speak another language). Do not replace it with a question of your own.";
  const TOPIC_ITEM = "- the topic they asked about, as the written opener below names it (required);";
  const REF = /The topic and the question come from the written opener: "([^"]*)"$/;

  for (const language of ["en", "he"] as const) {
    const names = language === "he" ? { name: "טסט", agent: "מאיה", company: "פולאר" } : { name: "Test", agent: "Maya", company: "Polar Demo" };
    const build = (withTopic: boolean) => {
      const opener = openerText({ ...names, language, opener: { topics: withTopic ? [TOPIC] : [], defaultTopic: 0, question: QUESTION } });
      return { agent: names.agent, seller: names.company, topic: topicOf(opener, language), opener };
    };

    for (const noticeInOpener of [false, true]) {
      const label = `${language}, ${noticeInOpener ? "notice in the written opener" : "no notice in the written opener"}`;

      it(`${label}: the playbook's question inside the written opener, required as written; the topic required`, () => {
        const w = build(true);
        expect(w.topic).toBe(TOPIC[language]);
        const prompt = welcomePrompt(w, { notice: RECORDING_NOTICE[language], language, free: true, noticeInOpener });
        const ref = REF.exec(prompt)?.[1] ?? "";
        // (a) the playbook's question (and the topic) inside the written opener.
        expect(ref.endsWith(QUESTION[language])).toBe(true);
        expect(ref).toContain(TOPIC[language]);
        if (noticeInOpener) expect(ref).toBe(openerWithNotice(w.opener, RECORDING_NOTICE[language]));
        else expect(ref).toBe(w.opener);
        // (b) the question required as written, never replaced; (c) the topic required, before the question.
        const lines = prompt.split("\n");
        expect(lines).toContain(QUESTION_ITEM);
        expect(lines).toContain(TOPIC_ITEM);
        expect(lines.indexOf(TOPIC_ITEM)).toBeLessThan(lines.indexOf(QUESTION_ITEM));
        expect(prompt).not.toContain("one opening question");
      });

      it(`${label}: no topic, no topic item; the question still required as written`, () => {
        const w = build(false);
        expect(w.topic).toBeNull();
        const prompt = welcomePrompt(w, { notice: RECORDING_NOTICE[language], language, free: true, noticeInOpener });
        expect(prompt).not.toContain("- the topic they asked about");
        expect(prompt.split("\n")).toContain(QUESTION_ITEM);
        expect(REF.exec(prompt)?.[1]?.endsWith(QUESTION[language])).toBe(true);
      });
    }
  }
});

describe("free recording notice (test calls): in the agent's own words, checked by meaning", () => {
  const w = { agent: "Maya", seller: "Polar Demo", topic: topicOf(OPENER, "en"), opener: OPENER };

  it("test calls, and buyer calls with the lean prompt (4 Dec 2026); buyer calls unchanged while the constant is off", () => {
    expect(FREE_RECORDING_NOTICE_FOR_BUYER_CALLS).toBe(true);
    expect(freeRecordingNoticeFor(true)).toBe(true);
    expect(freeRecordingNoticeFor(false)).toBe(true);
    expect(freeRecordingNoticeFor(false, false)).toBe(false);
    expect(freeRecordingNoticeFor(false, true)).toBe(true);
  });

  it("the checklist and the pick-up line ask for it in the agent's own words: no quoted notice", () => {
    const welcome = welcomePrompt(w, { notice: RECORDING_NOTICE.en, language: "en", free: true });
    expect(welcome).toBe([
      "The call has just connected. Speak first, in one short turn, in English. Say, in your own words and in this order:",
      "- your name, Maya, and that you are the automated assistant of Polar Demo;",
      "- right after your name (required): that calls may be recorded for quality review, in your own words, in English, as one short plain sentence;",
      "- the topic they asked about, as the written opener below names it (required);",
      "- the opening question of the written opener below, as written (required; translate it only if you speak another language). Do not replace it with a question of your own.",
      `Nothing else: no offer, no price and no second question. The topic and the question come from the written opener: "${OPENER}"`,
    ].join("\n"));
    expect(welcome).not.toMatch(/word for word|Some calls may be recorded/);
    const he = welcomePrompt(w, { notice: RECORDING_NOTICE.he, language: "he", free: true });
    expect(he).toContain("- right after your name (required): that calls may be recorded for quality review, in your own words, in Hebrew, as one short plain sentence;");
    expect(he).not.toContain(RECORDING_NOTICE.he);
    expect(welcomePrompt(w, { notice: null, language: "en", free: true })).not.toMatch(/recorded/);
    expect(pickUpPrompt({ notice: RECORDING_NOTICE.en, language: "en", free: true })).toBe([
      "The call has just connected; the buyer switched the chat to voice. Do not greet them as if new, do not introduce yourself and do not say you are an automated assistant.",
      "First say (required) that calls may be recorded for quality review, in your own words, in English, as one short plain sentence.",
      "Then pick up where the chat was: answer the buyer's last open message or re-ask your last open question, in one or two sentences, in English.",
    ].join("\n"));
    expect(pickUpPrompt({ notice: null, language: "en", free: true })).not.toMatch(/recorded/);
    // Only the notice, in its own words: never the stored answer for a buyer who asks (live, 30 Nov 2026).
    const ask = noticeAfterPrompt("Say it in English.");
    expect(ask).toBe("You did not say at the start of the call that calls may be recorded for quality review. Tell the buyer briefly, in your own words, in one short plain sentence, only that calls may be recorded for quality review. Do not use the answer for when a buyer asks about the recording. Then stop and wait for the buyer. Say it in English.");
    expect(ask).not.toContain(RECORDING_ASKED_REPLY.en);
    expect(ask).not.toMatch(/"/);
  });

  it("English: said when the line mentions recording (record, recorded, recording); not otherwise", () => {
    for (const yes of [
      "Hi, I'm Maya. Some calls may be recorded for quality review. How do you check them today?",
      "Hi! Quick note: this call might be RECORDED, for quality.",
      "Hi, I'm Maya; we record some calls to improve our service.",
      "Hi, I'm Maya. Heads-up, there's a recording running for quality review.",
      "Hi, I'm Maya. Calls may be recorded for…",
    ]) expect(mentionsRecording(yes, "en"), yes).toBe(true);
    for (const no of [
      "Hi, this is Maya from Polar Demo. How do you check your fridges today?",
      "Hi, this is Maya. Some calls may be reviewed for quality.",
      "Hi, I'm Maya, your recorder of temperatures.",
      "",
    ]) expect(mentionsRecording(no, "en"), no).toBe(false);
  });

  it("Hebrew: said for the forms of הקלטה / מוקלט / מוקלטות / להקליט; not otherwise", () => {
    for (const yes of [
      `שלום, כאן מאיה. ${RECORDING_NOTICE.he} איך אתם בודקים היום?`,
      "שלום, כאן מאיה. רק לידיעתך, השיחה מוקלטת לבקרת איכות.",
      "שלום, כאן מאיה. אנחנו עשויים להקליט שיחות לבקרת איכות.",
      "שלום, כאן מאיה. ההקלטה של השיחה היא לבקרת איכות.",
      "שלום, כאן מאיה. יש הקלטות של חלק מהשיחות.",
      "שלום, כאן מאיה. השיחה עשויה להיות מוקלטת.",
      "שלום, כאן מָאיָה. שיחות מוּקלָטוֹת לבקרת איכות.",
    ]) expect(mentionsRecording(yes, "he"), yes).toBe(true);
    for (const no of [
      "שלום, כאן מאיה מפולאר. איך אתם בודקים את המקררים היום?",
      "שלום, כאן מאיה. יש לנו מקלט בבניין.",
      "שלום, כאן מאיה. השיחה לבקרת איכות.",
    ]) expect(mentionsRecording(no, "he"), no).toBe(false);
  });

  it("another language: not checked here (null)", () => {
    expect(mentionsRecording("Bonjour, cet appel peut être enregistré.", "fr")).toBeNull();
  });
});

describe("notice in the reference opener (recorded test calls, owner-approved 1 Dec 2026)", () => {
  const w = { agent: "Maya", seller: "Polar Demo", topic: topicOf(OPENER, "en"), opener: OPENER };
  const WITH = "Hi Test, this is Maya, the automated assistant of Polar Demo. Some calls may be recorded for quality review. You asked about monitoring your fridge temperatures. How do you check them today?";

  it("the notice goes right after the opener's first sentence (one sentence: at the end)", () => {
    expect(openerWithNotice(OPENER, RECORDING_NOTICE.en)).toBe(WITH);
    expect(openerWithNotice("Hi, this is Maya", RECORDING_NOTICE.en)).toBe(`Hi, this is Maya ${RECORDING_NOTICE.en}`);
    expect(openerWithNotice("שלום, כאן מאיה. איך אפשר לעזור?", RECORDING_NOTICE.he)).toBe(`שלום, כאן מאיה. ${RECORDING_NOTICE.he} איך אפשר לעזור?`);
  });

  it("recorded test call: the checklist's reference opener carries the notice; the notice item is required in the first line", () => {
    const prompt = welcomePrompt(w, { notice: RECORDING_NOTICE.en, language: "en", free: true, noticeInOpener: true });
    expect(prompt).toBe([
      "The call has just connected. Speak first, in one short turn, in English. Say, in your own words and in this order:",
      "- your name, Maya, and that you are the automated assistant of Polar Demo;",
      "- right after your name, required in this first line (not later): that calls may be recorded for quality review, in your own words, in English, as one short plain sentence, as in the written opener below;",
      "- the topic they asked about, as the written opener below names it (required);",
      "- the opening question of the written opener below, as written (required; translate it only if you speak another language). Do not replace it with a question of your own.",
      `Nothing else: no offer, no price and no second question. The topic and the question come from the written opener: "${WITH}"`,
    ].join("\n"));
    // The notice item comes first after the name.
    const lines = prompt.split("\n");
    expect(lines[1]).toMatch(/^- your name/);
    expect(lines[2]).toMatch(/recorded/);
  });

  it("unrecorded (or notice already said): no notice in the reference opener", () => {
    const prompt = welcomePrompt(w, { notice: null, language: "en", free: true, noticeInOpener: true });
    expect(prompt).toContain(`The topic and the question come from the written opener: "${OPENER}"`);
    expect(prompt).not.toMatch(/recorded/);
    const text = `Your opening line, which you say first when the call connects: "${OPENER}"\nAfter it...`;
    expect(welcomeInstructions(text, null)).toBe(welcomeInstructions(text));
    expect(welcomeInstructions(text)).not.toMatch(/recorded/);
  });

  it("the instructions' opener line carries it too (the lean tail's welcome reference)", () => {
    const text = `Your opening line, which you say first when the call connects: "${OPENER}"\nAfter it...\n## This call\nWhen the call connects, say your opening line, then listen.`;
    expect(welcomeInstructions(text, RECORDING_NOTICE.en)).toBe(
      `Your written opener, for reference only (when the call connects you say your welcome in your own words, as the system asks): "${WITH}"\nAfter it...\n## This call\nWhen the call connects, say your welcome as the system asks, then listen.`,
    );
  });

  it("without noticeInOpener (buyer calls) the checklist is as before", () => {
    expect(welcomePrompt(w, { notice: RECORDING_NOTICE.en, language: "en" })).toContain(`The topic and the question come from the written opener: "${OPENER}"`);
    expect(welcomePrompt(w, { notice: RECORDING_NOTICE.en, language: "en", free: true })).toContain("- right after your name (required): that calls");
  });
});

describe("B3 (c): the recording notice said only when the first line said it", () => {
  it("normalised text, the whole sentence (a cut line does not count); Hebrew too", () => {
    expect(lineHasNotice("Hi, this is Maya, Polar's automated assistant. Some calls may be recorded for quality review. How do you check them today?", RECORDING_NOTICE.en)).toBe(true);
    expect(lineHasNotice("Hi! some calls MAY be recorded, for quality review…", RECORDING_NOTICE.en)).toBe(true);
    expect(lineHasNotice("Hi, this is Maya. Some calls may be recorded for…", RECORDING_NOTICE.en)).toBe(false);
    expect(lineHasNotice("Hi, this is Maya. How do you check them today?", RECORDING_NOTICE.en)).toBe(false);
    expect(lineHasNotice(`שלום, כאן מאיה. ${RECORDING_NOTICE.he} איך אתם בודקים היום?`, RECORDING_NOTICE.he)).toBe(true);
  });
});

describe("B3 (b): a quote framed in the model's own words, checked before it is spoken", () => {
  const input = {
    currency: "ILS", pricesIncludeTax: false, taxRateBp: 1800, discountBp: 0, period: "month" as const, deliveryBy: "by about 10 December", language: "en" as const,
    lines: [
      { sku: "SNS-200", name: "Wireless fridge sensor", plainName: "wireless fridge sensor", qty: 12, recurring: false, unitMinor: 55_000, totalMinor: 660_000 },
      { sku: "GW-10", name: "Site gateway", plainName: "kitchen hub", qty: 2, recurring: false, unitMinor: 66_000, totalMinor: 132_000 },
      { sku: "GW-10", name: "Site gateway", plainName: "kitchen hub", qty: 2, recurring: true, unitMinor: 9_000, totalMinor: 18_000 },
    ],
    oneTimeTotalMinor: 934_560, recurringTotalMinor: 21_240,
  };
  const q = quoteSpokenText(input);
  const check = (reply: string) => checkQuoteFraming(reply, { allowed: q.allowed, required: q.totals });

  it("the fixed say_this passes; so does the same in other words with every amount phrase as given", () => {
    expect(check(q.sayThis)).toEqual({ ok: true });
    expect(check(
      "So for both cafés: twelve wireless fridge sensors at five hundred and fifty shekels each and two kitchen hubs at six hundred and sixty shekels each, plus ninety shekels a month each. "
      + "All in, nine thousand three hundred and forty-six shekels today and two hundred and twelve shekels a month, including VAT. The exact figures are in the chat. Shall I send the order form?",
    )).toEqual({ ok: true });
  });

  it("any other money figure, a recomputed amount, digits or a sign, or a total missing: fallback", () => {
    expect(check(q.sayThis.replace("five hundred and fifty shekels", "five hundred and sixty shekels"))).toEqual({ ok: false, reason: "amount not from the quote" });
    expect(check(`${q.sayThis} That's about ₪9,346.`)).toEqual({ ok: false, reason: "amount not from the quote" });
    expect(check(`${q.sayThis} Or 590 shekels each on their own.`)).toEqual({ ok: false, reason: "amount not from the quote" });
    // A longer amount that ends with an allowed phrase is another amount.
    expect(check(`${q.sayThis} The sensors alone are one thousand five hundred and fifty shekels.`)).toEqual({ ok: false, reason: "amount not from the quote" });
    expect(check("Twelve sensors and two hubs. It's all in the chat. Shall I send the form?")).toEqual({ ok: false, reason: "total missing" });
  });

  it("on a fallback the fixed say_this is spoken, with the reply's closing question when it carries no money", () => {
    expect(fallbackLine("That's ₪9,346 in total. Shall I send the order form?", q.sayThis)).toBe(`${q.sayThis} Shall I send the order form?`);
    expect(fallbackLine("Total ₪9,346. Want it for 9,000?", q.sayThis)).toBe(q.sayThis);
    expect(fallbackLine("That's ₪9,346 in total.", q.sayThis)).toBe(q.sayThis);
  });

  it("W1/W3, audio and text output: no sample sentence in the result (data and labels only); the one corrective note names the totals as one phrase", () => {
    const r = framedQuoteForModel({ ok: true, quote: "Q-1005 v1", status: "ready", message: "The quote message was sent to the buyer by the app. Do not repeat the lines or totals.", totals: { total_today_including_vat: "₪9,346.00" }, price_basis: "x", delivery: "estimate", delivery_by: "by about 3 Dec" }, q);
    expect(r).toMatchObject({ ok: true, quote: "Q-1005 v1", status: "ready", quote_in_chat: true, order: "items, then totals", amounts: "say as written", exact_figures: "in the chat", say_in_order: q.sayInOrder });
    for (const k of ["message", "totals", "price_basis", "delivery_by", "say_this", "say_exactly"]) expect(r).not.toHaveProperty(k);
    expect(JSON.stringify(r)).not.toMatch(/Tell the buyer|\bSay |Offer this/);
    expect(JSON.stringify(r)).not.toContain(q.sayThis);
    expect(q.totalsSay).toBe("nine thousand three hundred and forty-six shekels today and two hundred and twelve shekels a month, including VAT");
    expect(q.sayThis).toContain(`That's ${q.totalsSay}.`);
    expect(audioCorrectionNote(q.totalsSay, "amount not from the quote")).toBe(
      "You said an amount that is not on the quote. Correct it now in one short sentence: the quote is nine thousand three hundred and forty-six shekels today and two hundred and twelve shekels a month, including VAT. The exact figures are in the chat.",
    );
    expect(audioCorrectionNote(q.totalsSay, "total missing")).toMatch(/^You left out the quote's total\. Correct it now in one short sentence: the quote is nine thousand /);
  });

  describe("W1, audio output: the transcript's amounts compared by value", () => {
    const audio = (reply: string) => checkQuoteAmounts(reply, { allowed: q.allowedValues, required: q.totalValues });
    it("the values come from where the phrases are built (major units, exact)", () => {
      expect([...q.allowedValues].sort((a, b) => a - b)).toEqual([90, 180, 212.4, 550, 660, 1320, 6600, 9345.6]);
      expect(q.totalValues).toEqual([9345.6, 212.4]);
    });
    it("the quote said right, transcribed as digits, words, or both: ok", () => {
      expect(audio(q.sayThis)).toEqual({ ok: true });
      expect(audio("Twelve sensors at 550 shekels each and two hubs at ₪660 each, plus NIS 90 a month each. That's ₪9,346 today and 212 shekels a month, including VAT.")).toEqual({ ok: true });
      expect(audio("All in, 9,346 shekels today and ₪212 a month. The exact figures are in the chat.")).toEqual({ ok: true });
      expect(audio("All in, 9346 ILS today and two hundred and twelve shekels a month.")).toEqual({ ok: true });
      expect(audio("The exact total is ₪9,345.60 today and 212.40 shekels a month.")).toEqual({ ok: true });
      // "and" dropped by the transcript.
      expect(audio("Sensors at five hundred fifty shekels each. That's nine thousand three hundred forty-six shekels today and two hundred twelve shekels a month.")).toEqual({ ok: true });
      // The currency dropped from a total: the total is still there by value.
      expect(audio("Sensors at 550 shekels each. That's 9,346 today and 212 a month.")).toEqual({ ok: true });
    });
    it("a wrong amount (digits or words): amount not from the quote; a total missing: total missing", () => {
      expect(audio("That's ₪9,936 today and 212 shekels a month.")).toEqual({ ok: false, reason: "amount not from the quote" });
      expect(audio("That's nine thousand shekels today and 212 shekels a month.")).toEqual({ ok: false, reason: "amount not from the quote" });
      expect(audio("Twelve sensors at 550 shekels each and two hubs at ₪660 each. The exact figures are in the chat.")).toEqual({ ok: false, reason: "total missing" });
    });
    it("an amount that cannot be read with confidence: unclear (never a correction)", () => {
      expect(audio("That's nine thousand three hundred forty six twelve shekels today and 212 shekels a month.")).toEqual({ ok: false, reason: "unclear amount" });
      expect(audio("That's 9.346 shekels today and 212 shekels a month.")).toEqual({ ok: false, reason: "unclear amount" });
      expect(audio("That's ₪9,346 and sixty agorot today and 212 shekels a month.")).toEqual({ ok: false, reason: "unclear amount" });
      expect(audio("That's ₪9,346 today and two million shekels a month.")).toEqual({ ok: false, reason: "unclear amount" });
    });
    it("Hebrew: digits by value; number words when spoken-numbers reads them, else unclear", () => {
      expect(audio("סך הכול ₪9,346 היום ו-212 ש״ח לחודש, כולל מע״מ.")).toEqual({ ok: true });
      expect(audio("סך הכול 9,000 שקלים היום ו-212 ש״ח לחודש.")).toEqual({ ok: false, reason: "amount not from the quote" });
      expect(audio("מאתיים ושנים עשר שקלים לחודש ו-9,346 שקלים היום.")).toEqual({ ok: true });
      // The Hebrew quote said as given (number words): never a correction (ok, or unclear where the words are not read).
      const he = quoteSpokenText({ ...input, language: "he" });
      const r = checkQuoteAmounts(he.sayThis, { allowed: he.allowedValues, required: he.totalValues });
      expect(r.ok || r.reason === "unclear amount", JSON.stringify(r)).toBe(true);
    });
    it("the text path stays strict: the same digit transcript falls back there", () => {
      expect(checkQuoteFraming("That's ₪9,346 today and 212 shekels a month.", { allowed: q.allowed, required: q.totals })).toEqual({ ok: false, reason: "amount not from the quote" });
    });
  });

  describe("W4, audio output: at least one item price said", () => {
    const audio = (reply: string, items: readonly number[] = q.itemValues) => checkQuoteAmounts(reply, { allowed: q.allowedValues, required: q.totalValues, items });
    it("the item values: each item's unit prices, not the line totals or the totals", () => {
      expect([...q.itemValues].sort((a, b) => a - b)).toEqual([90, 550, 660]);
    });
    it("no item price: items missing; with a total missing too: both; any one item price: ok; a wrong amount first", () => {
      expect(audio("That's ₪9,346 today and 212 shekels a month, including VAT.")).toEqual({ ok: false, reason: "items missing" });
      expect(audio("That's ₪9,346 today.")).toEqual({ ok: false, reason: "items and total missing" });
      expect(audio("Hubs at ₪660 each. That's ₪9,346 today and 212 shekels a month.")).toEqual({ ok: true });
      expect(audio(q.sayThis)).toEqual({ ok: true });
      expect(audio("That's ₪9,000 today.")).toEqual({ ok: false, reason: "amount not from the quote" });
      expect(audio("That's nine thousand three hundred forty six twelve shekels today.")).toEqual({ ok: false, reason: "unclear amount" });
      // Without items (the text path, an older caller): the totals only, as before.
      expect(checkQuoteAmounts("That's ₪9,346 today and 212 shekels a month.", { allowed: q.allowedValues, required: q.totalValues })).toEqual({ ok: true });
    });
    it("a single-line quote: its unit price by value", () => {
      const one = quoteSpokenText({ ...input, lines: [input.lines[0]], oneTimeTotalMinor: 778_800, recurringTotalMinor: 0 });
      expect(one.itemValues).toEqual([550]);
      const check = (reply: string) => checkQuoteAmounts(reply, { allowed: one.allowedValues, required: one.totalValues, items: one.itemValues });
      expect(check("That's ₪7,788 today, including VAT.")).toEqual({ ok: false, reason: "items missing" });
      expect(check("Twelve sensors at ₪550 each. That's ₪7,788 today, including VAT.")).toEqual({ ok: true });
    });
    it("the notes: items only, and items with the total, in one", () => {
      expect(audioCorrectionNote(q.totalsSay, "items missing")).toBe("You did not say what each item costs. Say it now, briefly: each item with its price, as written in lines_spoken. The exact figures are in the chat.");
      expect(audioCorrectionNote(q.totalsSay, "items and total missing")).toBe(
        `You did not say what each item costs, and you left out the quote's total. Say it now, briefly: each item with its price, as written in lines_spoken, then the total: the quote is ${q.totalsSay}. The exact figures are in the chat.`,
      );
    });
  });
});
