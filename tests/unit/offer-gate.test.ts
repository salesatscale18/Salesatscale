/**
 * Where an offer may be made (design three, 3.3 and 3.8; owner, 15 Dec 2026): the card's offer move opens check_offer
 * and a discount without an offer id ("Rule C"), not the objection's name. With default cards and with cards saved
 * before action moves existed (no `acts`), every answer is the old play-name test's. The save of an own card with its
 * offer move (`offerAt`), and the move's default words. Pure.
 */
import { describe, expect, it } from "vitest";
import { PLAY_KEYS, type Playbook, type PlayCard, type PlayKey } from "@/db/schema";
import { defaultPlaybook, parsePlayCard, parsePlayRow, playbookRowsFromForm, type PlaybookErrors } from "@/lib/agent/playbook";
import { cardHasOffer, offerMovePlay, offerOpen, OFFER_MOVE_PLAYS } from "@/lib/agent/core/offer-gate";
import { cardActs, DEFAULT_PLAY_ACTS, DEFAULT_PLAYS, effectivePlay, OFFER_MOVE_DEFAULT } from "@/lib/agent/core/plays";
import { OBJECTION_PLAYS, OBJECTION_STATUSES } from "@/lib/agent/core/objections";
import { offerDiffersOnCalls, playsWithStoredActs, withStoredActs } from "@/lib/agent/core/offer-place";

const base = defaultPlaybook("Polar", 700);
const card = (moves: string[], acts?: PlayCard["acts"]): PlayCard => ({ when: "The buyer says it costs too much.", do: moves, example: "e", notThis: "n", ...(acts ? { acts } : {}) });
const withOwn = (play: PlayKey, own: PlayCard): Playbook => ({ ...base, plays: { [play]: { own } } });
const OFFER = { kind: "offer" as const };
/** The test the gate replaced (lib/agent/tools.ts before design three): the play's name. */
const oldOpen = (objections: { play: string | null; status: string }[], which: "open" | "any") =>
  objections.some((o) => o.play === "too_expensive" && (which === "any" || o.status === "open"));

describe("offerOpen without card moves (every call path, the old chat path): the old answer whatever is saved", () => {
  const SAVED = { ...base, plays: { too_expensive: { own: card(["a", "b"], [null, null]) }, need_to_think: { own: card(["a", "b"], [null, OFFER]) } } } as Playbook;
  it.each([...PLAY_KEYS, null].flatMap((play) => OBJECTION_STATUSES.flatMap((status) => (["open", "any"] as const).map((which) => [String(play), status, which] as const))))(
    "%s %s (%s)", (play, status, which) => {
      const o = [{ play: play === "null" ? null : play, status }];
      expect(offerOpen(SAVED, o, which, false)).toBe(oldOpen(o, which));
    },
  );
  it("offerDiffersOnCalls: an offer move off \"Too expensive\", or a \"Too expensive\" card with none", () => {
    expect(offerDiffersOnCalls("too_expensive", true)).toBe(false);
    expect(offerDiffersOnCalls("too_expensive", false)).toBe(true);
    expect(offerDiffersOnCalls("competitor", true)).toBe(true);
    expect(offerDiffersOnCalls("competitor", false)).toBe(false);
  });
});

describe("offerOpen: default cards give the old answers", () => {
  const plays: (string | null)[] = [...PLAY_KEYS, null, "not_a_play"];
  it.each(plays.flatMap((play) => OBJECTION_STATUSES.flatMap((status) => (["open", "any"] as const).map((which) => [String(play), status, which] as const))))(
    "%s %s (%s)", (play, status, which) => {
      const o = [{ play: play === "null" ? null : play, status }];
      expect(offerOpen(base, o, which, true)).toBe(oldOpen(o, which));
    },
  );
  it("several objections: the same answer as the old test", () => {
    const o = [{ play: "competitor", status: "open" }, { play: "too_expensive", status: "settled" }];
    expect(offerOpen(base, o, "open", true)).toBe(false);
    expect(offerOpen(base, o, "any", true)).toBe(true);
    expect(offerOpen(base, [], "any", true)).toBe(false);
  });
  it("only the default \"Too expensive\" card has an offer move: move 4 (DEFAULT_PLAY_ACTS, aligned with DEFAULT_PLAYS)", () => {
    expect(Object.keys(DEFAULT_PLAY_ACTS)).toEqual(["too_expensive"]);
    expect(DEFAULT_PLAY_ACTS.too_expensive).toHaveLength(DEFAULT_PLAYS.too_expensive.do.length);
    expect(effectivePlay(base, "too_expensive").acts.map((a) => a?.kind ?? null)).toEqual([null, null, null, "offer", null, null]);
    for (const k of PLAY_KEYS) expect(cardHasOffer(base, k)).toBe(k === "too_expensive");
    // The shared card text calls read has no `acts` key.
    for (const k of PLAY_KEYS) expect("acts" in DEFAULT_PLAYS[k]).toBe(false);
  });
});

describe("offerOpen: a company's own cards", () => {
  const open = (play: string) => [{ play, status: "open" }];
  it("an own \"Too expensive\" card saved before this change (no acts) is open, as today", () => {
    const pb = withOwn("too_expensive", card(["Ask what they compare it with.", "Offer what check_offer returns."]));
    expect(offerOpen(pb, open("too_expensive"), "open", true)).toBe(true);
    expect(offerOpen(pb, [{ play: "too_expensive", status: "settled" }], "any", true)).toBe(true);
    expect(effectivePlay(pb, "too_expensive").acts).toEqual([null, null]);
  });
  it("an own card with the offer move FIRST is open at once (the order is guidance, never a gate)", () => {
    const pb = withOwn("too_expensive", card(["Make the offer.", "Ask what they compare it with.", "Set the price against a spoiled cold room."], [OFFER, null, null]));
    expect(offerOpen(pb, open("too_expensive"), "open", true)).toBe(true);
  });
  it("an own \"Too expensive\" card saved with no offer move is closed", () => {
    const pb = withOwn("too_expensive", card(["Ask what they compare it with.", "Set the price against a spoiled cold room."], [null, null]));
    expect(offerOpen(pb, open("too_expensive"), "open", true)).toBe(false);
    expect(offerOpen(pb, [{ play: "too_expensive", status: "settled" }], "any", true)).toBe(false);
  });
  it("another objection's own card with an offer move is open; without acts it is not (as today)", () => {
    const pb = withOwn("need_to_think", card(["Ask what is behind it.", "Make the offer."], [null, OFFER]));
    expect(offerOpen(pb, open("need_to_think"), "open", true)).toBe(true);
    expect(offerOpen(pb, [{ play: "need_to_think", status: "dropped" }], "open", true)).toBe(false);
    expect(offerOpen(pb, [{ play: "need_to_think", status: "dropped" }], "any", true)).toBe(true);
    const old = withOwn("need_to_think", card(["Ask what is behind it.", "Agree a time."]));
    expect(offerOpen(old, open("need_to_think"), "open", true)).toBe(false);
  });
  it("acts out of line with the moves: only an offer on an existing move counts; junk reads as no offer", () => {
    expect(cardActs(card(["a", "b"], [null, null, OFFER]), true, "too_expensive")).toEqual({ acts: [null, null], offer: false });
    expect(cardActs(card(["a", "b"], [{ kind: "call" } as never, null]), true, "too_expensive")).toEqual({ acts: [null, null], offer: false });
    expect(cardActs(card(["a", "b"], [null, OFFER]), true, "competitor")).toEqual({ acts: [null, OFFER], offer: true });
  });
  it("the default card of a play the company did not edit keeps its answer next to an own card elsewhere", () => {
    const pb = withOwn("competitor", card(["a", "b"], [null, null]));
    expect(offerOpen(pb, open("too_expensive"), "open", true)).toBe(true);
    expect(offerOpen(pb, open("competitor"), "open", true)).toBe(false);
  });
});

describe("the save: offerAt (the editor's offer move)", () => {
  const raw = { when: "When", do: "Ask.\nOffer.\nThank.", example: "e", notThis: "n" };
  it("no offerAt: no acts, as before", () => {
    expect(parsePlayCard(raw)).toEqual({ ok: true, value: { when: "When", do: ["Ask.", "Offer.", "Thank."], example: "e", notThis: "n" } });
  });
  it("offerAt marks one move (1-based); 0 or empty marks none, and is stored", () => {
    expect(parsePlayCard({ ...raw, offerAt: "2" })).toMatchObject({ ok: true, value: { do: ["Ask.", "Offer.", "Thank."], acts: [null, OFFER, null] } });
    expect(parsePlayCard({ ...raw, offerAt: "1" })).toMatchObject({ ok: true, value: { acts: [OFFER, null, null] } });
    expect(parsePlayCard({ ...raw, offerAt: "0" })).toMatchObject({ ok: true, value: { acts: [null, null, null] } });
    expect(parsePlayCard({ ...raw, offerAt: "" })).toMatchObject({ ok: true, value: { acts: [null, null, null] } });
  });
  it("an offer move left empty takes the platform's words (O6); blank lines around it keep the place right", () => {
    expect(OFFER_MOVE_DEFAULT).toBe("Make the offer the offer check returns (check_offer), one offer at a time.");
    expect(parsePlayCard({ ...raw, do: "Ask.\n\n \nThank.", offerAt: "3" })).toMatchObject({ ok: true, value: { do: ["Ask.", OFFER_MOVE_DEFAULT, "Thank."], acts: [null, OFFER, null] } });
    expect(parsePlayCard({ ...raw, do: "\nAsk.\nThank.\nOffer.", offerAt: "4" })).toMatchObject({ ok: true, value: { do: ["Ask.", "Thank.", "Offer."], acts: [null, null, OFFER] } });
  });
  it("an offerAt past the moves, or not a number, is refused; the limits stay (2 to 7 moves, 300 characters)", () => {
    expect(parsePlayCard({ ...raw, offerAt: "4" })).toEqual({ ok: false, errors: { do: "Choose one move for the offer." } });
    expect(parsePlayCard({ ...raw, offerAt: "x" })).toEqual({ ok: false, errors: { do: "Choose one move for the offer." } });
    expect(parsePlayCard({ ...raw, do: "Only.", offerAt: "1" })).toEqual({ ok: false, errors: { do: "Write 2 to 7 moves, one per line." } });
    expect(parsePlayCard({ ...raw, do: `Ask.\n${"x".repeat(301)}`, offerAt: "1" })).toEqual({ ok: false, errors: { do: "Keep each move to 300 characters or fewer." } });
  });
  it("from the form: play.<key>.offerAt reaches the card of an objection play; a sale or safety play ignores it", () => {
    const form = (key: string): [string, string][] => [[`play.${key}.own`, "1"], [`play.${key}.when`, "When"], [`play.${key}.do`, "Ask.\nOffer."], [`play.${key}.example`, "e"], [`play.${key}.notThis`, "n"], [`play.${key}.offerAt`, "2"]];
    for (const key of ["too_expensive", "competitor", "value", "handoff"] as const) {
      const row = playbookRowsFromForm(form(key)).plays![key]!;
      expect(row.own).toMatchObject({ offerAt: "2" });
      const errors: PlaybookErrors = {};
      const stored = parsePlayRow(key, row, errors);
      expect(errors).toEqual({});
      expect(stored?.own?.acts).toEqual(offerMovePlay(key) ? [null, OFFER] : undefined);
    }
  });
  it("OFFER_MOVE_PLAYS: the objection plays without the three safety plays", () => {
    expect(OFFER_MOVE_PLAYS).toEqual(OBJECTION_PLAYS.filter((k) => !["asks_for_person", "handoff", "no_answer"].includes(k)));
  });
});

describe("withStoredActs: a writer that sends no acts keeps the stored offer placement", () => {
  const stored = card(["a", "b", "c"], [null, OFFER, null]);
  it.each([
    ["sent with acts: as sent", card(["a", "b", "c"], [OFFER, null, null]), [OFFER, null, null]],
    ["same moves: the stored acts", card(["a", "b", "c"]), [null, OFFER, null]],
    ["reordered: follows the exact text", card(["b", "c", "a"]), [OFFER, null, null]],
    ["the text changed: explicit no offer move", card(["a", "B!", "c"]), [null, null, null]],
    ["moves added: placed on its text", card(["x", "a", "b"]), [null, null, OFFER]],
  ] as const)("%s", (_t, next, want) => {
    expect(withStoredActs(next as PlayCard, stored).acts).toEqual(want);
  });
  it("a stored card without acts, or none stored: unchanged (the legacy reading stays)", () => {
    const next = card(["a", "b"]);
    expect(withStoredActs(next, card(["a", "b"]))).toBe(next);
    expect(withStoredActs(next, null)).toBe(next);
  });
  it("a stored card with explicit no offer move keeps explicit no offer move", () => {
    expect(withStoredActs(card(["a", "z"]), card(["a", "b"], [null, null])).acts).toEqual([null, null]);
  });
  it("playsWithStoredActs: only own cards whose writer sent no acts change", () => {
    const next = { plays: { too_expensive: { own: card(["b", "a"]) }, competitor: { facts: [{ text: "f" }] } } } as Playbook;
    const out = playsWithStoredActs(next, { plays: { too_expensive: { own: card(["a", "b"], [OFFER, null]) } } });
    expect(out.plays?.too_expensive?.own?.acts).toEqual([null, OFFER]);
    expect(out.plays?.competitor).toBe(next.plays?.competitor);
    const untouched = { plays: { competitor: { own: card(["a", "b"]) } } } as Playbook;
    expect(playsWithStoredActs(untouched, { plays: {} })).toBe(untouched);
  });
});
