/** Every round's text in one reply (lib/agent/round-text.ts): joining, repeats, and where the history places it. */
import { describe, expect, it } from "vitest";
import { joinRoundTexts, placeRoundTexts, roundTextOf } from "@/lib/agent/round-text";
import { resultForModel } from "@/lib/agent/tools";

describe("joinRoundTexts", () => {
  it("joins the rounds' texts in order with a blank line, skipping empty ones", () => {
    expect(joinRoundTexts(["Let me check that.", "", "It runs on a replaceable battery."]))
      .toEqual({ parts: ["Let me check that.", "", "It runs on a replaceable battery."], joined: "Let me check that.\n\nIt runs on a replaceable battery." });
    expect(joinRoundTexts(["", ""]).joined).toBe("");
  });

  it("drops a sentence a later round repeats verbatim, and a whole repeated round (the later one is kept)", () => {
    expect(joinRoundTexts(["It runs on a replaceable battery.", "It runs on a replaceable battery. Anything else?"]).joined)
      .toBe("It runs on a replaceable battery. Anything else?");
    expect(joinRoundTexts(["Sure, one moment.", "Sure, one moment."])).toEqual({ parts: ["", "Sure, one moment."], joined: "Sure, one moment." });
    expect(joinRoundTexts(["Ok. It runs on a battery.", "Let me add: it lasts. It runs on a battery."]).joined).toBe("Ok. It runs on a battery.\n\nLet me add: it lasts.");
  });

  it("a text the next round says again and goes on with is left out: the later text reads as written", () => {
    expect(joinRoundTexts(["A cafe, great.", "A cafe, great. How many sites?"])).toEqual({ parts: ["", "A cafe, great. How many sites?"], joined: "A cafe, great. How many sites?" });
  });
});

describe("placeRoundTexts", () => {
  it("places the rounds' texts when the reply is exactly them joined, then the final text", () => {
    expect(placeRoundTexts("Let me check.\n\nIt lasts.", ["Let me check."])).toEqual({ placed: 1, line: "It lasts." });
  });
  it("with no final text, the last round's text stays the reply line", () => {
    expect(placeRoundTexts("A.\n\nB.", ["A.", "B."])).toEqual({ placed: 1, line: "B." });
    expect(placeRoundTexts("A.", ["A."])).toEqual({ placed: 0, line: "A." });
  });
  it("places nothing when a guard changed the reply", () => {
    expect(placeRoundTexts("It lasts.", ["It is ₪7,000."])).toEqual({ placed: 0, line: "It lasts." });
  });
});

it("a stored round text is not part of the result the model reads", () => {
  expect(resultForModel({ ok: true, roundText: "Let me check." })).toEqual({ ok: true });
  expect(roundTextOf({ ok: true, roundText: " Let me check. " })).toBe("Let me check.");
  expect(roundTextOf({ ok: true })).toBe("");
});
