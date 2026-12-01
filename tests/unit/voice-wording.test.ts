/**
 * W2 (call wiring v2, test calls; owner, 28 Nov 2026): the quoted example sentences a model copies become short
 * descriptions of what to say (lib/voice-guarded/wording.ts). Every swap applies to the golden inputs, each source
 * sentence is pinned word for word (a change in lib/agent or lib/voice-classic fails here), the legally fixed lines
 * stay, and buyer calls' instructions are byte-identical.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Playbook, PlayKey } from "@/db/schema";
import { DEFAULT_PLAYS } from "@/lib/agent/core/plays";
import { deriveStage, NO_STAGE_FACTS } from "@/lib/agent/core/stage";
import { buildVoiceInstructions as classicInstructions, classicStageText, expectedCallLanguages } from "@/lib/voice-classic/instructions";
import { guardedInstructions } from "@/lib/voice-guarded/instructions";
import { quoteFlowStage, swapsFound } from "@/lib/voice-guarded/quote-flow";
import { callObjectionCard as objectionCard } from "@/lib/voice-guarded/objection-card";
import {
  avoidLine, CARD_DESCRIPTIONS, describedCards, describedInstructions, EXAMPLE_PATTERNS, EXAMPLE_SWAPS, goodMoveLine, patternsFound, STAGE_EXAMPLE_SWAPS, STEP_SWAPS,
} from "@/lib/voice-guarded/wording";

const input = JSON.parse(readFileSync(path.join(__dirname, "../fixtures/voice-classic/input.json"), "utf8"));
const build = (c: { playbook: Playbook; language: string; seller: { languages: string[] } }, o: Parameters<typeof guardedInstructions>[1]) =>
  guardedInstructions(classicInstructions({ ...c, expectedLanguages: expectedCallLanguages(c.language, c.seller.languages) } as never), o);

/** The source sentences each pattern replaces in the golden "new-call" input, word for word. */
const PATTERN_SOURCES: Record<string, string> = {
  "3. Recommend example": "   Example: \"Got it, <what they told you, in your own words>. What fits is the monthly user seat and the setup help. Everyone sees the same plan on their phone. Does that sound like what you need?\"",
  "4. Quote and close example": "   Example: \"If this looks right, I'll send the order form now and you can have the monthly user seat by about 1 Dec. Sounds good?\"",
  "assumed value example": "and say it in the close. Example: \"I've quoted for <the number of users you assumed>; tell me if that's different.\"",
  "two questions example": " Example: \"How many people will use it? Is it one office or more?\"",
  "hand-off offer example": "stop selling and first offer it, in one short sentence in the buyer's language, for example \"I'll ask someone from the team to get back to you. Would that be OK?\" (in Hebrew: \"אבקש שמישהו מהצוות יחזור אליך. זה בסדר מבחינתך?\").",
  "no answer: framed as progress": "Frame it as progress: \"That point matters for your decision, so I'll set a short call with a member of our team, who will have the exact answer. I've put a link in the chat where you can pick a time.\"",
};

describe("W2: the up-front instructions of a test call", () => {
  for (const c of input.cases) {
    it(`${c.id}: every swap, pattern and card applies; no quoted example left but the seller's; buyer calls byte-identical`, () => {
      const v2 = { recorded: true, gptToolRules: true, quoteFlow: true, objections: { playbook: c.playbook } } as const;
      const before = build(c, v2);
      const after = build(c, { ...v2, described: { playbook: c.playbook } });
      expect(after).toBe(describedInstructions(before, c.playbook));
      // Every source sentence is in the golden input (a changed source sentence fails here).
      expect(swapsFound(before, EXAMPLE_SWAPS)).toEqual(EXAMPLE_SWAPS);
      expect(patternsFound(before).map((p) => p.label)).toEqual(EXAMPLE_PATTERNS.map((p) => p.label));
      expect(describedCards(before, c.playbook).missing).toEqual([]);
      for (const s of EXAMPLE_SWAPS) {
        expect(after).not.toContain(s.from);
        if (s.to) expect(after).toContain(s.to);
      }
      for (const p of EXAMPLE_PATTERNS) expect(p.find.test(after), p.label).toBe(false);
      // No quoted example sentence of the agent left. Kept: the seller's field questions ("Example question:"), the
      // buyer's own words that mean "stop" (the opt-out rule), and the time formats (how to say a time, a tool's format).
      const kept = /Example question: "|^- If the buyer asks not to be contacted any more|^- Times: say them naturally/;
      expect(after.split("\n").filter((l) => /Example[^:]*: "|for example "|e\.g\. "/.test(l) && !kept.test(l))).toEqual([]);
      expect(after).not.toMatch(/1 Dec\b|9 December|3–9 December|I'll make sure you get an exact answer|Would that be OK\?/);
      for (const k of ["need", "fit", "value", "price_early", "right_size", "asks_for_person", "handoff", "no_answer"] as PlayKey[]) {
        expect(after, k).toContain(`### ${DEFAULT_PLAYS[k].title}\n`);
        expect(after, k).toContain(`\n${goodMoveLine(k)}\n${avoidLine(k)}`);
      }
      // Kept word for word: the recording answer and the opt-out rule.
      expect(after).toContain("\"Some calls may be recorded for quality review; I don't control the recording myself.\"");
      expect(after).toContain("If they object, offer once: \"If you prefer, we can continue here in writing.\"");
      expect(after).toContain("call record_opt_out at once, then say only the reply it gives you");
      // Only the swapped sentences differ: the same number of lines.
      expect(after.split("\n")).toHaveLength(before.split("\n").length);
      // Buyer calls: the option is never given without the quote flow; even if it were, the buyer text is not touched.
      const buyer = build(c, { recorded: true, gptToolRules: true });
      expect(build(c, { recorded: true, gptToolRules: true, objections: { playbook: c.playbook } })).toBe(buyer);
      expect(buyer).toContain("for example \"I'll ask someone from the team to get back to you. Would that be OK?\"");
      expect(after.length).toBeLessThan(before.length - 700);
    });
  }

  it("the pattern sources, word for word, in the golden new-call input", () => {
    const c = input.cases.find((x: { id: string }) => x.id === "new-call");
    const before = build(c, { gptToolRules: true, quoteFlow: true, objections: { playbook: c.playbook } });
    for (const p of EXAMPLE_PATTERNS) {
      const m = p.find.exec(before)![0];
      expect(m, p.label).toContain(PATTERN_SOURCES[p.label]);
    }
  });

  it("a seller's own card with its own words keeps them; one with the default's sentences is described", () => {
    const text = "## Sales plays\nx\n\n### Finding the real need\nWhen: w\nDo: 1) d\nExample: \"Our own question?\"\nNot this: \"Our own no.\"\n";
    const own = { plays: { need: { own: { when: "w", do: ["d"], example: "Our own question?", notThis: "Our own no." } } } } as unknown as Playbook;
    expect(describedCards(text, own)).toEqual({ text, missing: [] });
    const copied = { plays: { need: { own: { when: "w", do: ["d"], example: DEFAULT_PLAYS.need.example, notThis: DEFAULT_PLAYS.need.notThis } } } } as unknown as Playbook;
    expect(describedCards(text, copied).text).toContain(`\n${goodMoveLine("need")}\n${avoidLine("need")}\n`);
  });
});

describe("W2: the cards' examples, described", () => {
  it("each default card's example and not-this are still the sentences described (lib/agent/core/plays.ts)", () => {
    for (const k of Object.keys(DEFAULT_PLAYS) as PlayKey[]) {
      expect(DEFAULT_PLAYS[k].example, k).toBe(CARD_DESCRIPTIONS[k].example);
      expect(DEFAULT_PLAYS[k].notThis, k).toBe(CARD_DESCRIPTIONS[k].notThis);
      // A description, not a quotable sentence.
      expect(`${CARD_DESCRIPTIONS[k].good} ${CARD_DESCRIPTIONS[k].avoid}`, k).not.toMatch(/"|\?|!|\bI\b|\bI'll\b|\byou'll\b/);
    }
  });

  const pb = (plays: object = {}) => ({ plays, questionBudget: 3, callRole: null, objectionAttempts: 2, objections: [] }) as unknown as Playbook;
  it("the card with the save: good_move and avoid, no example or not_this; a seller's own words kept", () => {
    const c = objectionCard({ play: "too_expensive", words: "too much", done: [], attempts: 0, playbook: pb(), quote: null });
    expect(c.good_move).toBe(CARD_DESCRIPTIONS.too_expensive.good);
    expect(c.avoid).toBe(CARD_DESCRIPTIONS.too_expensive.avoid);
    expect(c).not.toHaveProperty("example");
    expect(c).not.toHaveProperty("not_this");
    const own = objectionCard({
      play: "too_expensive", words: "too much", done: [], attempts: 0, quote: null,
      playbook: pb({ too_expensive: { own: { when: "w", do: ["Ask."], example: "What budget did you plan?", notThis: "Cheaper elsewhere?" } } }),
    });
    expect(own).toMatchObject({ example: "What budget did you plan?", not_this: "Cheaper elsewhere?" });
    expect(own).not.toHaveProperty("good_move");
  });
});

/**
 * W3: the whole default step each step swap reads, word for word (lib/agent/core/plays.ts; a change there fails here).
 * [play, step index (0-based), the step].
 */
const STEP_SOURCES: [PlayKey, number, string][] = [
  ["too_expensive", 2, "Ask: \"If the price worked, is anything else in the way?\" If something else is, handle that first."],
  ["existing_solution", 2, "If they name none: give the one gap it usually leaves, as a question (\"How do you handle <the gap> today?\")."],
  ["need_to_think", 0, "Agree without pressure, and find what is behind it: \"Usually it is the price, whether it fits, or someone else needs to agree. Which is closest for you?\""],
  ["not_now", 0, "Accept it, and ask one question: \"Is it the timing, or is this not a priority right now?\" and what would need to change."],
  ["not_now", 2, "Offer to come back at a time tied to their reason (\"after your budget is set\"), not a random date. Call schedule_follow_up and confirm in their words."],
];
/** The no-answer card's steps 3 and 4, swapped up front by EXAMPLE_SWAPS / EXAMPLE_PATTERNS and in a delivered card too. */
const NO_ANSWER_SOURCES: [number, string][] = [
  [2, "In the same message, promise the outcome in one short line (\"I'll make sure you get an exact answer on that\") and move the sale forward with the next question or step. Good to know: carry on to the close; the answer follows in writing afterwards. Must-have: carry on with everything that does not depend on it."],
  [3, "Bring it up again only if the buyer does, or at the close when it is a must-have and still open: then book a short call with the right person, named by the title the seller set, who arrives with the answer. Frame it as progress: \"That point matters for your decision, so I'll set a short call with our <role>, who will have the exact answer. Here is a link to pick a time.\""],
];

describe("W3: quoted questions in the default cards' steps, described", () => {
  const pb = (plays: object = {}) => ({ plays, questionBudget: 3, callRole: null, objectionAttempts: 2, objections: [] }) as unknown as Playbook;

  it("each source step, word for word, and each swap's sentence in it", () => {
    expect(STEP_SWAPS.map((s) => s.play)).toEqual(STEP_SOURCES.map(([p]) => p));
    STEP_SWAPS.forEach((s, n) => {
      const [play, at, step] = STEP_SOURCES[n];
      expect(DEFAULT_PLAYS[play].do[at], `${play} ${at + 1}`).toBe(step);
      expect(step).toContain(s.from);
      // A description: no quoted sentence, no question to read out.
      expect(s.to, s.play).not.toMatch(/"|\?/);
    });
    for (const [at, step] of NO_ANSWER_SOURCES) expect(DEFAULT_PLAYS.no_answer.do[at]).toBe(step);
  });

  it("the card delivered with a save: every default card's steps without a quoted sentence (a card named by its title kept)", () => {
    for (const k of Object.keys(DEFAULT_PLAYS) as PlayKey[]) {
      const c = objectionCard({ play: k, words: "w", done: [], attempts: 0, playbook: pb(), quote: null });
      const moves = c.steps.map((s) => s.move);
      expect(moves.filter((s) => s.includes("\"") && s !== "If the difference is price: go to \"Too expensive\"."), k).toEqual([]);
      for (const s of STEP_SWAPS.filter((x) => x.play === k)) expect(moves.join("\n"), k).toContain(s.to);
    }
    // Before → after, whole steps (call wording applied).
    const card = (k: PlayKey) => objectionCard({ play: k, words: "w", done: [], attempts: 0, playbook: pb(), quote: null }).steps.map((s) => s.move);
    expect(card("too_expensive")[2]).toBe("Ask whether anything else would be in the way if the price worked. If something else is, handle that first.");
    expect(card("existing_solution")[2]).toBe("If they name none: ask how they handle today the one gap it usually leaves.");
    expect(card("need_to_think")[0]).toBe("Agree without pressure, and find what is behind it: ask which is closest for them: the price, whether it fits, or someone else who needs to agree.");
    expect(card("not_now")[0]).toBe("Accept it, and ask one question: whether it is the timing or this is not a priority right now, and what would need to change.");
    expect(card("not_now")[2]).toBe("Offer to come back at a time tied to their reason, not a random date. Call schedule_follow_up and confirm in their words.");
    expect(card("no_answer")[2]).toContain("promise in one short line that they will get an exact answer, and move the sale forward");
    expect(card("no_answer")[3]).toContain("Frame it as progress: the point matters for their decision, so you set a short call with a member of our team, who will have the exact answer, and the link to pick a time is in the chat.");
    // The first move not done is the described one too, with when it fits, and no single "do now".
    const c = objectionCard({ play: "too_expensive", words: "w", done: [1, 2], attempts: 1, playbook: pb(), quote: null });
    expect(c.steps.find((s) => !s.done)).toMatchObject({ step: 3, move: card("too_expensive")[2], when: "After an answer, to see whether the price is the only thing in the way." });
    expect(c).not.toHaveProperty("do_now");
  });

  it("a seller's own card keeps its own steps as written, quotes included; a step copied from the default word for word is described", () => {
    const own = pb({ not_now: { own: { when: "w", do: ["Ask: \"Is it the timing, or is this not a priority right now?\"", DEFAULT_PLAYS.not_now.do[2]], example: "e?", notThis: "n" } } });
    const c = objectionCard({ play: "not_now", words: "w", done: [], attempts: 0, playbook: own, quote: null });
    expect(c.steps).toEqual([
      { step: 1, move: "Ask: \"Is it the timing, or is this not a priority right now?\"", when: null, kind: "answer", done: false },
      { step: 2, move: "Offer to come back at a time tied to their reason, not a random date. Call schedule_follow_up and confirm in their words.", when: null, kind: "concession", done: false },
    ]);
  });

  it("up front: the steps shown (Classic's open-objection block in the golden new-call input) described; buyer calls keep every source step", () => {
    const c = input.cases.find((x: { id: string }) => x.id === "new-call");
    const v2 = { recorded: true, gptToolRules: true, quoteFlow: true, objections: { playbook: c.playbook } } as const;
    const before = build(c, v2);
    const after = build(c, { ...v2, described: { playbook: c.playbook } });
    expect(before).toContain(STEP_SWAPS[0].from);
    expect(after).not.toContain(STEP_SWAPS[0].from);
    expect(after).toContain(`3) ${STEP_SWAPS[0].to} If something else is, handle that first.`);
    for (const s of STEP_SWAPS) expect(after).not.toContain(s.from);
    // Buyer calls: the full Classic cards, every quoted step as it is.
    const buyer = build(c, { recorded: true, gptToolRules: true });
    for (const s of STEP_SWAPS) expect(buyer, s.play).toContain(s.from);
    expect(buyer).toContain("\"I'll make sure you get an exact answer on that\"");
  });

  it("kept as written: quoted prohibitions, the seller's example questions and approved answers, opt-out words, time formats", () => {
    for (const c of input.cases) {
      const v2 = { recorded: true, gptToolRules: true, quoteFlow: true, objections: { playbook: c.playbook } } as const;
      const after = build(c, { ...v2, described: { playbook: c.playbook } });
      for (const kept of [
        "Never ask \"Shall I prepare a quote?\"", "Not this: \"Great question!\"", "Never say \"our sales team will come back to you\"",
        "Example question: \"How many people will use it?\"", "\"It is too expensive\" -> Most teams save the cost in the first month.",
        "(for example \"stop\", \"unsubscribe\", \"leave me alone\", \"don't write to me again\")", "(\"tomorrow at ten\", \"Friday 20 November at half past twelve\")",
      ]) expect(after, `${c.id}: ${kept}`).toContain(kept);
    }
  });
});

describe("W2: the stage block's example on a tool result", () => {
  it("a needed field skipped twice: the assumption described; its source sentence pinned", () => {
    const playbook = { fields: [{ key: "sites", label: "Number of sites", stage: "before_quote" }], outcomes: { orderForm: true, meeting: false }, questionBudget: 3 } as never;
    const block = classicStageText(deriveStage({ ...NO_STAGE_FACTS, playbook, fields: { _asked_sites: { value: "2" }, _recommendation_confirmed: { value: "yes" } } as never, agentMessages: 5, quote: "none" }).instruction);
    expect(block).toContain("and say it in the close, e.g. \"I've quoted for <the value you assumed>; tell me if that's different\"");
    expect(swapsFound(block, STAGE_EXAMPLE_SWAPS)).toEqual(STAGE_EXAMPLE_SWAPS);
    const out = quoteFlowStage(block).block;
    expect(out).toContain(STAGE_EXAMPLE_SWAPS[0].to);
    expect(out).not.toContain("I've quoted for");
  });
});
