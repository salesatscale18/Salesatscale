/**
 * The size limit of one sales play, at save (owner, 11 Dec 2026: "go ahead with 8,000 and 2,000";
 * lib/agent/play-limits.ts): how a play is counted, the note past 2,000, the refusal past 8,000 in the save's
 * validator (parsePlayRow, which every writer of playbook.plays goes through), the analysis merge, and the demo seed.
 * Pure: no database, no model.
 */
import { describe, expect, it } from "vitest";
import { PLAY_KEYS, type Playbook } from "@/db/schema";
import {
  PLAY_CARD_MAX_CHARS, PLAY_CARD_NOTE_CHARS, playCardChars, playCardNoted, playCardProblem, playCardTooLong,
} from "@/lib/agent/play-limits";
import { defaultPlaybook, PLAY_CARD_MAX, PLAY_CONTENT_MAX, PLAY_FACTS_MAX, PLAY_MOVES, parsePlayRow, type PlaybookErrors } from "@/lib/agent/playbook";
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
  it("8,000 at save, a note past 2,000", () => {
    expect(PLAY_CARD_MAX_CHARS).toBe(8000);
    expect(PLAY_CARD_NOTE_CHARS).toBe(2000);
    expect(playCardNoted(2000)).toBe(false);
    expect(playCardNoted(2001)).toBe(true);
    expect(playCardProblem(8000)).toBeNull();
    expect(playCardProblem(8001)).toBe("This card is 8,001 characters; the limit is 8,000. Shorten it and save again.");
    expect(playCardTooLong(12_345)).toBe("This card is 12,345 characters; the limit is 8,000. Shorten it and save again.");
  });

  it("today's per-field limits keep a play under the ceiling (7,800 at most): the ceiling is the save's last check", () => {
    const most = PLAY_CARD_MAX.when + PLAY_MOVES.max * PLAY_CARD_MAX.move + PLAY_CARD_MAX.example + PLAY_CARD_MAX.notThis + PLAY_FACTS_MAX * PLAY_CONTENT_MAX;
    expect(most).toBe(7800);
    const errors: PlaybookErrors = {};
    const play = parsePlayRow("too_expensive", {
      facts: Array.from({ length: PLAY_FACTS_MAX }, () => ({ text: "f".repeat(PLAY_CONTENT_MAX) })),
      own: { when: "w".repeat(PLAY_CARD_MAX.when), do: Array.from({ length: PLAY_MOVES.max }, () => "m".repeat(PLAY_CARD_MAX.move)).join("\n"), example: "e".repeat(PLAY_CARD_MAX.example), notThis: "n".repeat(PLAY_CARD_MAX.notThis) },
    }, errors);
    expect(errors).toEqual({});
    expect(playCardChars(play?.own, playFacts(play))).toBe(7800);
  });
});

describe("the save's validator (parsePlayRow) refuses a play over the ceiling; never cuts it", () => {
  const over = (n: number) => ({ when: "w".repeat(n - 4), do: "a\nb", example: "e", notThis: "n" });
  it("8,001 characters as sent: play.<key>.card with both numbers", () => {
    for (const key of ["need", "too_expensive", "asks_for_person"] as const) {
      const errors: PlaybookErrors = {};
      parsePlayRow(key, { own: over(8001) }, errors);
      expect(errors[`play.${key}.card`]).toBe("This card is 8,001 characters; the limit is 8,000. Shorten it and save again.");
    }
  });
  it("facts count too; at 8,000 there is no card error", () => {
    const errors: PlaybookErrors = {};
    parsePlayRow("proof", { facts: Array.from({ length: 14 }, () => ({ text: "x".repeat(600) })) }, errors);
    expect(errors["play.proof.card"]).toBe("This card is 8,400 characters; the limit is 8,000. Shorten it and save again.");
    const ok: PlaybookErrors = {};
    parsePlayRow("proof", { facts: Array.from({ length: 10 }, () => ({ text: "x".repeat(600) })), own: over(2000) }, ok);
    expect(ok["play.proof.card"]).toBeUndefined();
  });
});

describe("other writers of playbook.plays", () => {
  it("the analysis merge never takes a play past the ceiling (nothing cut: the item is not merged)", () => {
    const pb: Playbook = { ...defaultPlaybook("Acme", 500), plays: { too_expensive: { facts: Array.from({ length: 9 }, (_, i) => ({ text: `${i}`.padEnd(600, "x") })) } } };
    const big = { kind: "play_card" as const, play: "too_expensive" as const, when: "w".repeat(200), do: ["m".repeat(200), "n".repeat(200)], example: "e".repeat(300), notThis: "n".repeat(300) };
    // 5,400 of facts + 1,200 of card: merged.
    expect(mergeSuggestions(pb, [{ payload: big }]).plays?.too_expensive?.own?.when).toBe(big.when);
    // A play at 7,200: a 600-character fact still fits (7,800). The refusal past the ceiling: tests/integration/play-card-limit.test.ts.
    const full: Playbook = { ...pb, plays: { too_expensive: { facts: Array.from({ length: 9 }, () => ({ text: "x".repeat(600) })), own: { ...big, do: [...big.do, "o".repeat(200), "p".repeat(200), "q".repeat(200)] } } } };
    expect(playCardChars(full.plays!.too_expensive!.own, playFacts(full.plays!.too_expensive))).toBe(7200);
    const merged = mergeSuggestions(full, [{ payload: { kind: "play_content", play: "too_expensive", content: "y".repeat(600) } }]);
    expect(playFacts(merged.plays?.too_expensive)).toHaveLength(10);
    expect(playCardChars(merged.plays!.too_expensive!.own, playFacts(merged.plays?.too_expensive))).toBe(7800);
  });

  it("the demo seed's plays are within the ceiling", () => {
    const pb = demoPlaybook("t", new Date("2026-12-01T10:00:00Z"), "u");
    for (const k of PLAY_KEYS) {
      const p = pb.plays?.[k];
      expect(playCardProblem(playCardChars(p?.own, playFacts(p))), k).toBeNull();
    }
  });
});

