/**
 * The size limits of one sales play, at save (owner, 11 Dec 2026; lib/agent/play-limits.ts): how a play is counted,
 * the note past 2,000, the refusal past 4,000 and the field limits in the save's validator (parsePlayRow, which every
 * save of a play goes through), the setup analysis's bounds, the analysis merge, and the demo seed.
 * Pure: no database, no model.
 */
import { describe, expect, it } from "vitest";
import { PLAY_KEYS, type Playbook } from "@/db/schema";
import {
  PLAY_CARD_MAX_CHARS, PLAY_CARD_NOTE_CHARS, playCardChars, playCardNoted, playCardProblem, playCardTooLong,
} from "@/lib/agent/play-limits";
import { defaultPlaybook, PLAY_CARD_MAX, PLAY_CONTENT_MAX, PLAY_FACTS_MAX, PLAY_MOVES, parsePlayRow, type PlaybookErrors } from "@/lib/agent/playbook";
import { PLAY_CARD_FIELD_MAX } from "@/lib/agent/play-limits";
import { t } from "@/lib/i18n";
import { PIPELINE_TOOLS, PLAYBOOK_TOOL } from "@/lib/pipeline/prompts/system";
import { PLAYBOOK_INSTRUCTION } from "@/lib/pipeline/prompts/playbook";
import { playFacts } from "@/lib/agent/core/plays";
import { mergeSuggestions } from "@/lib/pipeline/merge";
import { demoPlaybook } from "@/lib/demo/seed";

const card = { when: "  The buyer says it costs too much.  ", do: ["Ask what they compare it with.", " Set the price against one spoiled cold room. "], example: "One spoiled cold room costs more.", notThis: "OK, 10% off." };
const cardChars = "The buyer says it costs too much.".length + "Ask what they compare it with.".length
  + "Set the price against one spoiled cold room.".length + "One spoiled cold room costs more.".length + "OK, 10% off.".length;

describe("playCardChars: everything the company wrote for one play, each part trimmed", () => {
  it.each([
    ["nothing", null, [], 0],
    ["facts only (strings)", null, ["abc", "  de  "], 5],
    ["facts only ({text}, sources not counted)", null, [{ text: "abc", source: "Sales deck p.4" }], 3],
    ["the older single content text", null, " twelve chars ", 12],
    ["an own card, moves as a list", card, [], cardChars],
    ["an own card, moves as the editor's text (one per line, blank lines not moves)", { ...card, do: "Ask what they compare it with.\n\n  Set the price against one spoiled cold room.\r\n" }, [], cardChars],
    ["an own card and facts", card, [{ text: "A cold room is worth 15,000 ILS." }], cardChars + "A cold room is worth 15,000 ILS.".length],
  ] as const)("%s", (_name, c, facts, want) => {
    expect(playCardChars(c, facts as never)).toBe(want);
  });
});

describe("the two numbers", () => {
  it("4,000 at save, a note past 2,000", () => {
    expect(PLAY_CARD_MAX_CHARS).toBe(4000);
    expect(PLAY_CARD_NOTE_CHARS).toBe(2000);
    expect(playCardNoted(2000)).toBe(false);
    expect(playCardNoted(2001)).toBe(true);
    expect(playCardProblem(4000)).toBeNull();
    expect(playCardProblem(4001)).toBe("This card is 4,001 characters; the limit is 4,000. Shorten it and save again.");
    expect(playCardTooLong(12_345)).toBe("This card is 12,345 characters; the limit is 4,000. Shorten it and save again.");
  });
});

describe("the field limits (owner, 11 Dec 2026), one source for the save and the editors", () => {
  const ok = { when: "The buyer says it costs too much.", do: "Ask what they compare it with.\nSet the price against one spoiled cold room.", example: "One spoiled cold room costs more.", notThis: "OK, 10% off." };
  const errs = (own: typeof ok) => { const e: PlaybookErrors = {}; parsePlayRow("too_expensive", { own }, e); return e; };
  it("the numbers", () => {
    expect(PLAY_CARD_FIELD_MAX).toEqual({ when: 300, move: 300, example: 500, notThis: 300 });
    expect(PLAY_CARD_MAX).toBe(PLAY_CARD_FIELD_MAX);
    expect(PLAY_MOVES).toEqual({ min: 2, max: 7 });
    expect([PLAY_CONTENT_MAX, PLAY_FACTS_MAX]).toEqual([600, 10]);
  });
  it.each([
    ["when", (n: number) => ({ ...ok, when: "w".repeat(n) }), 300, "Use 300 characters or fewer."],
    ["do", (n: number) => ({ ...ok, do: `ok\n${"m".repeat(n)}` }), 300, "Keep each move to 300 characters or fewer."],
    ["example", (n: number) => ({ ...ok, example: "e".repeat(n) }), 500, "Use 500 characters or fewer."],
    ["notThis", (n: number) => ({ ...ok, notThis: "n".repeat(n) }), 300, "Use 300 characters or fewer."],
  ] as const)("%s: accepted at the limit, refused one over", (part, make, max, msg) => {
    expect(errs(make(max))).toEqual({});
    expect(errs(make(max + 1))).toEqual({ [`play.too_expensive.${part}`]: msg });
  });
  it("7 moves accepted, 8 refused (and 1)", () => {
    const moves = (n: number) => Array.from({ length: n }, (_, i) => `Move ${i + 1}.`).join("\n");
    expect(errs({ ...ok, do: moves(7) })).toEqual({});
    expect(errs({ ...ok, do: moves(8) })).toEqual({ "play.too_expensive.do": "Write 2 to 7 moves, one per line." });
    expect(errs({ ...ok, do: moves(1) })).toEqual({ "play.too_expensive.do": "Write 2 to 7 moves, one per line." });
  });
  it("the whole play: 4,000 accepted, 4,001 refused with both numbers (facts count too)", () => {
    const facts = (n: number) => { const out = []; for (let left = n - playCardChars(ok); left > 0; left -= 600) out.push({ text: "f".repeat(Math.min(600, left)) }); return out; };
    const e1: PlaybookErrors = {};
    const play = parsePlayRow("proof", { own: ok, facts: facts(4000) }, e1);
    expect(e1).toEqual({});
    expect(playCardChars(play?.own, playFacts(play))).toBe(4000);
    const e2: PlaybookErrors = {};
    parsePlayRow("proof", { own: ok, facts: facts(4001) }, e2);
    expect(e2).toEqual({ "play.proof.card": "This card is 4,001 characters; the limit is 4,000. Shorten it and save again." });
    // Every play: sale, objection and safety.
    for (const key of ["need", "too_expensive", "asks_for_person"] as const) {
      const e: PlaybookErrors = {};
      parsePlayRow(key, { facts: Array.from({ length: 7 }, () => ({ text: "x".repeat(600) })) }, e);
      expect(e[`play.${key}.card`]).toBe("This card is 4,200 characters; the limit is 4,000. Shorten it and save again.");
    }
  });
  it("the editors' hints say the move count", () => {
    expect(t("playbook.play.do_hint")).toBe(`One move per line, ${PLAY_MOVES.min} to ${PLAY_MOVES.max} moves, in order.`);
    expect(t("draft.error.card")).toContain(`${PLAY_MOVES.min} to ${PLAY_MOVES.max} moves`);
  });
});

describe("the setup analysis stays within the field limits", () => {
  it("its schema asks for at most what a save accepts (it validates with parsePlayCard, the same limits)", () => {
    const tool = PIPELINE_TOOLS.find((x) => x.name === PLAYBOOK_TOOL)!;
    const card = (tool.input_schema.properties as Record<string, { items: { properties: Record<string, { description: string; items?: { description: string } }> } }>).play_cards.items.properties;
    const most = (d: string) => Number(d.match(/at most (\d+) characters/)![1]);
    expect(most(card.when.description)).toBeLessThanOrEqual(PLAY_CARD_FIELD_MAX.when);
    expect(most(card.moves.items!.description)).toBeLessThanOrEqual(PLAY_CARD_FIELD_MAX.move);
    expect(most(card.example.description)).toBeLessThanOrEqual(PLAY_CARD_FIELD_MAX.example);
    expect(most(card.not_this.description)).toBeLessThanOrEqual(PLAY_CARD_FIELD_MAX.notThis);
    const [min, max] = card.moves.description.match(/(\d+) to (\d+) moves/)!.slice(1).map(Number);
    expect(min).toBeGreaterThanOrEqual(PLAY_MOVES.min);
    expect(max).toBeLessThanOrEqual(PLAY_MOVES.max);
    expect(PLAYBOOK_INSTRUCTION).toMatch(new RegExp(`${min} to ${max} moves`));
  });
});

describe("other writers of playbook.plays", () => {
  it("the analysis merge never takes a play past the ceiling (nothing cut: the item is not merged)", () => {
    const pb: Playbook = { ...defaultPlaybook("Acme", 500), plays: { too_expensive: { facts: Array.from({ length: 4 }, (_, i) => ({ text: `${i}`.padEnd(600, "x") })) } } };
    const big = { kind: "play_card" as const, play: "too_expensive" as const, when: "w".repeat(200), do: ["m".repeat(200), "n".repeat(200)], example: "e".repeat(300), notThis: "n".repeat(300) };
    // 2,400 of facts + 1,200 of card: merged (3,600).
    const merged = mergeSuggestions(pb, [{ payload: big }]);
    expect(merged.plays?.too_expensive?.own?.when).toBe(big.when);
    // A 600-character fact would take it to 4,200: not added; a 400-character one fits (4,000).
    expect(playFacts(mergeSuggestions(merged, [{ payload: { kind: "play_content", play: "too_expensive", content: "y".repeat(600) } }]).plays?.too_expensive)).toHaveLength(4);
    expect(playFacts(mergeSuggestions(merged, [{ payload: { kind: "play_content", play: "too_expensive", content: "y".repeat(400) } }]).plays?.too_expensive)).toHaveLength(5);
    // A card that would take a play with 6 facts (3,600) past it: not merged, the facts stay.
    const six: Playbook = { ...pb, plays: { too_expensive: { facts: Array.from({ length: 6 }, (_, i) => ({ text: `${i}`.padEnd(600, "x") })) } } };
    expect(mergeSuggestions(six, [{ payload: big }]).plays?.too_expensive).toEqual(six.plays!.too_expensive);
  });

  it("the demo seed's plays are within the ceiling", () => {
    const pb = demoPlaybook("t", new Date("2026-12-01T10:00:00Z"), "u");
    for (const k of PLAY_KEYS) {
      const p = pb.plays?.[k];
      expect(playCardProblem(playCardChars(p?.own, playFacts(p))), k).toBeNull();
    }
  });
});

