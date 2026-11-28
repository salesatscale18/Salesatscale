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
import { buildVoiceInstructions as classicInstructions, expectedCallLanguages } from "@/lib/voice-classic/instructions";
import { guardedInstructions } from "@/lib/voice-guarded/instructions";
import {
  CARD_PLAYS, cardForSave, matchingAnswers, objectionCard, objectionInstructions, objectionRule, OBJECTION_VOICE_LINES, openObjectionPlain, PLAYS_HEADER_TEST,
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
      "## Stage now: 5 Order form\nPaused: the buyer has an open objection (\"Too expensive\": \"too much\"). Do what its card says now (the objection_card of your last save, or \"Open objection\"), unless the buyer moved on: a buying signal ends it at once. Save it with update_deal_state objection (settled or dropped when it ends), then return to the stage.",
    );
  });
});

describe("B1: the card a save gives", () => {
  it("each card type returns its own card: the concern, what to do now, the moves, in plain words", () => {
    for (const play of CARD_PLAYS) {
      const c = objectionCard({ play, words: "hmm", done: [], attempts: 0, playbook: pb(), quote: null });
      expect(c.concern).toBe(DEFAULT_PLAYS[play].title);
      expect(c.card).toHaveLength(DEFAULT_PLAYS[play].do.length);
      expect(c.do_now).toBe(c.card[0]);
      expect(JSON.stringify(c), play).not.toMatch(RULE_TALK);
      expect(JSON.stringify(c), play).not.toMatch(/<role>/);
    }
    // The safety plays have cards too (a save of one gets it as well).
    expect(objectionCard({ play: "handoff", words: "", done: [], attempts: 0, playbook: pb(), quote: null }).concern).toBe(DEFAULT_PLAYS.handoff.title);
  });

  it("done moves marked in plain words; what to do now is the first not done; finished: the last move", () => {
    const c = objectionCard({ play: "too_expensive", words: "too much", done: [1, 2], attempts: 1, playbook: pb(), quote: null });
    expect(c.card[0]).toMatch(/^Done already: Acknowledge/);
    expect(c.card[1]).toMatch(/^Done already: Answer that kind/);
    expect(c.do_now).toBe(c.card[2]);
    expect(c.tries_left).toBe("One more answer, then offer a time to come back.");
    const over = objectionCard({ play: "too_expensive", words: "", done: [1, 2, 4], attempts: 2, overLimit: true, playbook: pb(), quote: null });
    expect(over.do_now).toBe("Finally: agree a time to come back, then a call.");
    expect(over.tries_left).toBe("Do not argue this concern again: offer a time to come back to it; if they decline, offer a short call with a member of our team.");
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

  it("the seller's facts and a matching approved answer; none matching and few answers: all, to use only if one fits", () => {
    const answers = [
      { objection: "We already pay for an alarm company.", answer: "An alarm covers doors." },
      { objection: "We keep paper logs, that is enough.", answer: "Logs miss nights." },
    ];
    const playbook = pb({ objections: answers, plays: { existing_solution: { facts: [{ text: "We work next to what you have." }] } } as never });
    const c = objectionCard({ play: "existing_solution", words: "we already pay for an alarm company", done: [], attempts: 0, playbook, quote: null });
    expect(c.seller_facts).toBe("We work next to what you have.");
    expect(c.approved_answers).toEqual([{ buyer_says: answers[0].objection, answer: answers[0].answer }]);
    expect(c.approved_answers_note).toBeUndefined();
    expect(matchingAnswers(answers, "That's too expensive for us", "too_expensive")).toEqual({ answers, onlyIfFits: true });
    expect(matchingAnswers([...answers, ...answers], "That's too expensive for us", "too_expensive")).toEqual({ answers: [], onlyIfFits: false });
  });

  it("from a save's result: the move named in this save is taken now (not done before); the result loses the note and the step numbers", () => {
    const result = { ok: true, saved: [], objection_recorded: { play: "too_expensive", status: "open", steps_used: [1, 2], attempts: 1 }, objection_note: "x", stage: "s" };
    const card = cardForSave(result, { step: 2, words: "too much" }, pb(), { number: "Q-1", status: "ready" })!;
    expect(card.card.filter((s) => s.startsWith("Done already"))).toHaveLength(1);
    expect(card.do_now).toBe(card.card[1]);
    // A move the tool says was used before stays done.
    const again = cardForSave({ ...result, objection_note: "Step 2 was already used for this objection: do not repeat it. Take the next step not yet used." }, { step: 2, words: "" }, pb(), null)!;
    expect(again.do_now).toBe(again.card[2]);
    expect(cardForSave({ ...result, objection_recorded: { ...result.objection_recorded, status: "settled" } }, { step: null, words: "" }, pb(), null)).toBeNull();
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
    expect(plain).toMatch(/^## Open objection\n"Too expensive", in the buyer's words: "too much"\.\nWhat to do now: Answer that kind\./);
    expect(plain).toContain("\nTries left: One more answer, then offer a time to come back.");
    expect(plain).toContain("\nPrice offer: You may now call check_offer for Q-1005");
    expect(plain).toContain("\nEarlier objections: \"I already have something\" (settled).");
    expect(plain).not.toMatch(RULE_TALK);
    // Nothing open, one earlier: the lone line is replaced too.
    const closed = [stored[0]];
    expect(withPlainOpenObjection(`a\n${openObjectionText(closed, pb(), 2)}\nb`, openObjectionPlain(closed, pb(), null))).toBe(`a\n${openObjectionPlain(closed, pb(), null)}\nb`);
    expect(withPlainOpenObjection("a\nb", "")).toBe("a\nb");
  });
});
