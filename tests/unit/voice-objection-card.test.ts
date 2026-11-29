/**
 * B1 (call wiring v2, test calls; owner-approved 28 Nov 2026): objection cards arrive with the save. Pure parts: the
 * up-front cut on the golden inputs (the method and the 11 non-safety cards out, the 5-line rule in, the safety cards
 * kept; buyer calls byte-identical), each card type's card, tries left in plain words, the price offer by quote state,
 * the approved answer match, and the open objection in plain words.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PLAY_KEYS, type Playbook } from "@/db/schema";
import { DEFAULT_PLAYS } from "@/lib/agent/core/plays";
import { OBJECTION_PLAYS, openObjectionText } from "@/lib/agent/core/objections";
import { CARD_STEP_WHEN } from "@/lib/agent/v2/card-steps";
import { buildVoiceInstructions as classicInstructions, expectedCallLanguages } from "@/lib/voice-classic/instructions";
import { guardedInstructions } from "@/lib/voice-guarded/instructions";
import {
  callCardForSave, callObjectionCard, CARD_PLAYS, matchingAnswers, objectionInstructions, objectionRule, OBJECTION_VOICE_LINES, openObjectionPlain, PLAYS_HEADER_TEST,
  plainPausedLine, priceOfferLine, SAFETY_PLAYS, triesLeftWords, withObjectionCard, withPlainOpenObjection,
} from "@/lib/voice-guarded/objection-card";

const input = JSON.parse(readFileSync(path.join(__dirname, "../fixtures/voice-classic/input.json"), "utf8"));
const pb = (extra: Partial<Playbook> = {}) => ({ plays: {}, questionBudget: 3, callRole: null, objectionAttempts: 2, objections: [], ...extra }) as unknown as Playbook;
/** Words a card the model reads on a test call never carries. */
const RULE_TALK = /\battempts?\b|\brungs?\b|\[used\]|Attempts used|\bof \d\b|\bstep \d/i;

describe("B1: the up-front instructions of a test call", () => {
  for (const c of input.cases) {
    it(`${c.id}: the method and the 11 non-safety objection cards out, the 5-line rule in, the safety cards kept; buyer calls unchanged`, () => {
      const classic = classicInstructions({ ...c, expectedLanguages: expectedCallLanguages(c.language, c.seller.languages) });
      const buyer = guardedInstructions(classic, { gptToolRules: true });
      const test = guardedInstructions(classic, { gptToolRules: true, quoteFlow: true });
      const cut = objectionInstructions(test, c.playbook);
      // Every part found in the golden inputs.
      expect(cut.missing).toEqual([]);
      const out = cut.text;
      expect(guardedInstructions(classic, { gptToolRules: true, quoteFlow: true, objections: { playbook: c.playbook } })).toBe(out);
      expect(out).toContain(`\n${objectionRule("a member of our team")}\n\n### When the buyer needs time`);
      expect(objectionRule("x").split("\n").slice(1)).toHaveLength(5);
      expect(out).not.toMatch(/The four moves|Knowing which objection it is|When to drop the objection|The last rungs, the same for every ladder|How to take these steps with your tools/);
      for (const l of OBJECTION_VOICE_LINES) expect(out).not.toContain(`\n${l}`);
      expect(out).toContain(`## Sales plays\n${PLAYS_HEADER_TEST}\n\n### `);
      for (const k of CARD_PLAYS) expect(out, k).not.toContain(`### ${DEFAULT_PLAYS[k].title}\n`);
      for (const k of [...SAFETY_PLAYS, "need", "fit", "value", "price_early", "right_size"] as const) expect(out, k).toContain(`### ${DEFAULT_PLAYS[k].title}\n`);
      // Buyer calls: exactly as before (tests/unit/voice-current-unchanged.test.ts pins their hashes).
      expect(guardedInstructions(classic, { gptToolRules: true, objections: { playbook: c.playbook } })).toBe(buyer);
      expect(buyer).toContain("The four moves");
      expect(out.length).toBeLessThan(test.length - 12_000);
    });
  }

  it("11 cards come with the save, 3 safety cards stay up front, of the 14 objection plays", () => {
    expect(CARD_PLAYS).toHaveLength(11);
    expect([...CARD_PLAYS, ...SAFETY_PLAYS].sort()).toEqual([...OBJECTION_PLAYS].sort());
    expect(PLAY_KEYS).toEqual(expect.arrayContaining([...SAFETY_PLAYS]));
  });

  it("a text without the parts (another version): left as it is, the parts named, never a throw", () => {
    expect(objectionInstructions("## Something else\nNo objections here.", pb())).toEqual({
      text: "## Something else\nNo objections here.", missing: ["### Objections", ...OBJECTION_VOICE_LINES, "## Sales plays"],
    });
  });

  it("the stage block's Paused line in plain words", () => {
    const line = "Paused: the buyer has an open objection (\"Too expensive\": \"too much\"). Take the next step of its card not yet used, unless the buyer moved on: a buying signal ends it at once. Record it with update_deal_state objection (settled or dropped when it ends), then return to the stage.";
    expect(plainPausedLine(`## Stage now: 5 Order form\n${line}`)).toBe(
      "## Stage now: 5 Order form\nPaused: the buyer has an open objection (\"Too expensive\": \"too much\"). Take the move of its card that fits what the buyer just said and is not done yet (the objection_card of your last save, or \"Open objection\"), unless the buyer moved on: a buying signal ends it at once. Save it with update_deal_state objection (settled or dropped when it ends), then return to the stage.",
    );
  });
});

describe("B1: the card a save gives", () => {
  it("each card type returns its own card: the concern, every move as an option with when it fits, in plain words, no single do_now", () => {
    for (const play of CARD_PLAYS) {
      const c = callObjectionCard({ play, words: "hmm", done: [], attempts: 0, playbook: pb(), quote: null });
      expect(c.concern).toBe(DEFAULT_PLAYS[play].title);
      expect(c.steps).toHaveLength(DEFAULT_PLAYS[play].do.length);
      expect(c.steps.map((s) => s.step)).toEqual(DEFAULT_PLAYS[play].do.map((_, n) => n + 1));
      expect(c.steps.map((s) => s.when), play).toEqual(CARD_STEP_WHEN[play]);
      expect(c.steps.every((s) => !s.done)).toBe(true);
      expect(c).not.toHaveProperty("do_now");
      expect(c).not.toHaveProperty("card");
      expect(JSON.stringify(c), play).not.toMatch(RULE_TALK);
      expect(JSON.stringify(c), play).not.toMatch(/<role>/);
    }
    // The safety plays have cards too (a save of one gets it as well; no "when" for them).
    const h = callObjectionCard({ play: "handoff", words: "", done: [], attempts: 0, playbook: pb(), quote: null });
    expect(h.concern).toBe(DEFAULT_PLAYS.handoff.title);
    expect(h.steps.every((s) => s.when === null)).toBe(true);
  });

  it("need_to_think, the buyer names a partner: the card lists \"someone else decides\" with its when, the last move as one option among them, no do_now", () => {
    const c = callObjectionCard({ play: "need_to_think", words: "I need to think, my partner decides", done: [], attempts: 0, playbook: pb(), quote: null });
    expect(c.buyer_words).toBe("I need to think, my partner decides");
    expect(c.steps[2]).toEqual({
      step: 3, done: false, when: "Someone else decides.",
      move: "If someone else decides: ask what that person will care about most, then sum it up for them in two or three short sentences (what it solves, what it costs, the next step) and offer to answer their questions in the chat or on a short call.",
    });
    expect(c.steps[5]).toEqual({ step: 6, done: false, when: "Nothing settled it, and another person decides.", move: "Finally: a call that includes the other decision-maker." });
    expect(c).not.toHaveProperty("do_now");
    expect(c.price_offer).toBe("No price offer for this concern. A smaller first step or other terms only from approved information.");
    expect(c.after_last).toBe("Offer a time to come back to it; if they decline, offer a short call with a member of our team.");
  });

  it("too_expensive: the call's own price offer line (check_offer on the quote), not the chat's", () => {
    const c = callObjectionCard({ play: "too_expensive", words: "too expensive, we only have 4,000", done: [], attempts: 0, playbook: pb(), quote: { number: "Q-1005", status: "ready" } });
    expect(c.price_offer).toBe(priceOfferLine("too_expensive", { number: "Q-1005", status: "ready" }));
    expect(c.price_offer).toMatch(/^You may now call check_offer for Q-1005 with the trade the buyer named \(or next\)\./);
    expect(c.steps[3].when).toBe("The buyer asks for a discount or names a trade, or the answers did not settle it. Needs a quote.");
  });

  it("done moves marked done (the move kept in its words); answers left in plain words; over the limit: do not argue again", () => {
    const c = callObjectionCard({ play: "too_expensive", words: "too much", done: [1, 2], attempts: 1, playbook: pb(), quote: null });
    expect(c.steps.map((s) => s.done)).toEqual([true, true, false, false, false, false]);
    expect(c.steps[0].move).toMatch(/^Acknowledge/);
    expect(c.steps[1].move).toMatch(/^Answer that kind/);
    expect(c.answers_left).toBe("One more answer, then offer a time to come back.");
    const over = callObjectionCard({ play: "too_expensive", words: "", done: [1, 2, 4], attempts: 2, overLimit: true, playbook: pb(), quote: null });
    expect(over.steps.at(-1)).toMatchObject({ move: "Finally: agree a time to come back, then a call.", done: false });
    expect(over.answers_left).toBe("Do not argue this concern again: offer a time to come back to it; if they decline, offer a short call with a member of our team.");
  });

  it("a seller's own card keeps its own steps (in call wording), with no when", () => {
    const own = pb({ callRole: "our sales manager", plays: { need_to_think: { own: { when: "w", do: ["Ask who else decides.", "Offer a call with <role>."], example: "Who else decides?", notThis: "n" } } } as never });
    const c = callObjectionCard({ play: "need_to_think", words: "my partner decides", done: [1], attempts: 0, playbook: own, quote: null });
    expect(c.steps).toEqual([
      { step: 1, move: "Ask who else decides.", when: null, done: true },
      { step: 2, move: "Offer a call with our sales manager.", when: null, done: false },
    ]);
    expect(c).toMatchObject({ example: "Who else decides?", not_this: "n" });
  });

  it("tries left in plain words, never a number", () => {
    const role = "our sales manager";
    expect(triesLeftWords(0, 2, role)).toBe("A couple more answers at most, then offer a time to come back.");
    expect(triesLeftWords(1, 2, role)).toBe("One more answer, then offer a time to come back.");
    expect(triesLeftWords(2, 2, role)).toBe("This is your last answer to this concern: if it does not settle it, offer a time to come back to it; if they decline, offer a short call with our sales manager.");
    for (const [a, m] of [[0, 1], [0, 3], [3, 3], [4, 3]]) expect(triesLeftWords(a, m, role)).not.toMatch(/\d|attempt/);
  });

  it("the price offer allowed now, by the concern and the quote", () => {
    expect(priceOfferLine("too_expensive", null)).toBe("No quote yet: make the quote first, with no discount (the first quote never has one).");
    expect(priceOfferLine("too_expensive", { number: "Q-1005", status: "ready" })).toMatch(/^You may now call check_offer for Q-1005 with the trade the buyer named \(or next\)\./);
    expect(priceOfferLine("too_expensive", { number: "Q-1005", status: "awaiting_approval" })).toBe("The team is checking a price on Q-1005: offer nothing else on it now.");
    expect(priceOfferLine("need_to_think", { number: "Q-1005", status: "ready" })).toBe("No price offer for this concern. A smaller first step or other terms only from approved information.");
  });

  it("the seller's facts and a matching approved answer; none matching: no approved_answers at all", () => {
    const answers = [
      { objection: "We already pay for an alarm company.", answer: "An alarm covers doors." },
      { objection: "We keep paper logs, that is enough.", answer: "Logs miss nights." },
    ];
    const playbook = pb({ objections: answers, plays: { existing_solution: { facts: [{ text: "We work next to what you have." }] } } as never });
    const c = callObjectionCard({ play: "existing_solution", words: "we already pay for an alarm company", done: [], attempts: 0, playbook, quote: null });
    expect(c.seller_facts).toBe("We work next to what you have.");
    expect(c.approved_answers).toEqual([{ buyer_says: answers[0].objection, answer: answers[0].answer }]);
    expect(matchingAnswers(answers, "That's too expensive for us", "too_expensive")).toEqual([]);
    const none = callObjectionCard({ play: "too_expensive", words: "That's too expensive for us", done: [], attempts: 0, playbook, quote: null });
    expect(none).not.toHaveProperty("approved_answers");
  });

  it("from a save's result: the move named in this save is taken now (not done before); the result loses the note and the step numbers", () => {
    const result = { ok: true, saved: [], objection_recorded: { play: "too_expensive", status: "open", steps_used: [1, 2], attempts: 1 }, objection_note: "x", stage: "s" };
    const card = callCardForSave(result, { step: 2, words: "too much" }, pb(), { number: "Q-1", status: "ready" })!;
    expect(card.steps.map((s) => s.done)).toEqual([true, false, false, false, false, false]);
    // A move the tool says was used before stays done.
    const again = callCardForSave({ ...result, objection_note: "Step 2 was already used for this objection: do not repeat it. Take the next step not yet used." }, { step: 2, words: "" }, pb(), null)!;
    expect(again.steps.map((s) => s.done)).toEqual([true, true, false, false, false, false]);
    expect(callCardForSave({ ...result, objection_recorded: { ...result.objection_recorded, status: "settled" } }, { step: null, words: "" }, pb(), null)).toBeNull();
    const shaped = withObjectionCard(result, card);
    expect(shaped).toMatchObject({ ok: true, objection_recorded: { play: "too_expensive", status: "open" }, objection_card: card, stage: "s" });
    expect(shaped.objection_note).toBeUndefined();
    expect(JSON.stringify(shaped.objection_recorded)).not.toMatch(/steps_used|attempts/);
  });
});

describe("B1: the open objection at call start, in the same plain words", () => {
  const stored = [
    { play: "existing_solution" as const, words: "we have an alarm", steps: [1], status: "settled" as const, attempts: 0 },
    { play: "too_expensive" as const, words: "too much", steps: [1], status: "open" as const, attempts: 1 },
  ];
  it("Classic's block (attempts, [used], last rungs) replaced, nothing around it moved", () => {
    const classic = openObjectionText(stored, pb(), 2);
    expect(classic).toMatch(/Attempts used: 1 of 2\./);
    const text = `## Known so far\n- Sites: 2 (buyer)\n${classic}\nYour planned next step: ask\nLocal time now: x\n## Products`;
    const plain = openObjectionPlain(stored, pb(), { number: "Q-1005", status: "ready" });
    const out = withPlainOpenObjection(text, plain);
    expect(out).toBe(`## Known so far\n- Sites: 2 (buyer)\n${plain}\nYour planned next step: ask\nLocal time now: x\n## Products`);
    expect(plain).toMatch(/^## Open objection\n"Too expensive", in the buyer's words: "too much"\.\nIts moves, each with when it fits: take the one that fits what the buyer says now, never one already done\.\n- Done already: Acknowledge[^\n]*\(When: First reply, while it is not clear which kind of price concern it is\.\)\n- Answer that kind\./);
    expect(plain).not.toContain("What to do now");
    expect(plain).toContain("\nAnswers left: One more answer, then offer a time to come back.");
    expect(plain).toContain("\nAfter the last answer: Offer a time to come back to it; if they decline, offer a short call with a member of our team.");
    expect(plain).toContain("\nPrice offer: You may now call check_offer for Q-1005");
    expect(plain).toContain("\nEarlier objections: \"I already have something\" (settled).");
    expect(plain).not.toMatch(RULE_TALK);
    // Nothing open, one earlier: the lone line is replaced too.
    const closed = [stored[0]];
    expect(withPlainOpenObjection(`a\n${openObjectionText(closed, pb(), 2)}\nb`, openObjectionPlain(closed, pb(), null))).toBe(`a\n${openObjectionPlain(closed, pb(), null)}\nb`);
    expect(withPlainOpenObjection("a\nb", "")).toBe("a\nb");
  });
});
