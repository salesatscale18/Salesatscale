/**
 * The size limit of one sales play, at save (owner, 11 Dec 2026: "go ahead with 8,000 and 2,000";
 * lib/agent/play-limits.ts): how a play is counted, the note past 2,000, the refusal past 8,000 in the save's
 * validator (parsePlayRow, which every writer of playbook.plays goes through), the analysis merge, and the demo seed.
 * Pure: no database, no model.
 */
import { describe, expect, it } from "vitest";
import { PLAY_KEYS, type Playbook } from "@/db/schema";
import {
  PLAY_CARD_DRAFT_MAX_CHARS, PLAY_CARD_DRAFTING_GUIDE, PLAY_CARD_MAX_CHARS, PLAY_CARD_NOTE_CHARS, playCardChars, playCardNoted, playCardProblem, playCardTooLong,
} from "@/lib/agent/play-limits";
import { defaultPlaybook, PLAY_CARD_MAX, PLAY_CONTENT_MAX, PLAY_FACTS_MAX, PLAY_MOVES, parsePlayRow, type PlaybookErrors } from "@/lib/agent/playbook";
import { playFacts } from "@/lib/agent/core/plays";
import { mergeSuggestions } from "@/lib/pipeline/merge";
import { demoPlaybook } from "@/lib/demo/seed";
import { playbookInstruction } from "@/lib/pipeline/prompts/playbook";
import { ASSISTANT_PROMPT, TOOL_TEXT } from "@/lib/assistant/wording";
import { chatStablePromptV2, stableSystemPromptV2 } from "@/lib/agent/v2/prompt";
import { stableSystemPrompt } from "@/lib/agent/prompt";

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

describe("the drafting guide (owner-approved wording, 11 Dec 2026): for whoever drafts a card, never the sales agent", () => {
  it("the sentence, with the numbers from the constants", () => {
    expect(PLAY_CARD_DRAFTING_GUIDE).toBe("Aim for a card of about 2,000 characters or less: shorter cards are usually followed better in a live conversation. If the matter is complex and a shorter card would lose steps or details the sales agent needs to handle it well, you may go longer, up to 7,800 characters, and never more.");
    expect(PLAY_CARD_DRAFTING_GUIDE).toContain(PLAY_CARD_NOTE_CHARS.toLocaleString("en-US"));
    expect(PLAY_CARD_DRAFTING_GUIDE).toContain(`up to ${PLAY_CARD_DRAFT_MAX_CHARS.toLocaleString("en-US")} characters`);
    expect(PLAY_CARD_DRAFT_MAX_CHARS).toBeLessThan(PLAY_CARD_MAX_CHARS);
  });

  it("once in each drafting prompt: the analysis's play cards and the AI helper's plays change; not in the sales agent's prompts", () => {
    const data = { facts: [], catalog: [], playbook: {}, calls: 0 } as unknown as Parameters<typeof playbookInstruction>[0];
    const count = (s: string) => s.split(PLAY_CARD_DRAFTING_GUIDE).length - 1;
    expect(count(playbookInstruction(data))).toBe(1);
    expect(count(TOOL_TEXT.propose_change.description)).toBe(1);
    expect(count(ASSISTANT_PROMPT)).toBe(0);
    const pb = defaultPlaybook("Acme", 500);
    const seller = { tradeName: "Acme", currency: "ILS", languages: ["en"] };
    for (const p of [chatStablePromptV2(pb, seller), stableSystemPromptV2(pb, seller), stableSystemPrompt(pb, seller, [])]) expect(p).not.toContain("Aim for a card");
  });
});
