/**
 * The objection card editor's moves as an ordered list with the action "Make an offer" (design three, D3; owner,
 * 15 Dec 2026), server-rendered (no database, no model): the default "Too expensive" card shows its offer move with
 * O7 and the enforced tag; an own card with the offer move first; one without (O7's line); one saved before offer
 * steps (placed, with the notice); a sale play has no move type; the order buttons and "Add a move" use aria-disabled
 * at the ends; free text is dir="auto"; the form fields the save reads; the Offers screen's O8 sentence. The list
 * itself (components/sas/moves-list.tsx) is shared and imports nothing page-specific.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { PlayCard } from "@/db/schema";

vi.mock("react", async (importOriginal) => {
  const real = await importOriginal<typeof import("react")>();
  return { ...real, useActionState: () => [{ status: "idle" }, () => {}, false] };
});
vi.mock("@/app/app/[account]/setup/playbook/plays/[play]/actions", () => ({ savePlayAction: async () => ({ status: "idle" }) }));

const { PlayForm, ownMoves } = await import("@/app/app/[account]/setup/playbook/plays/[play]/play-form");
const { MovesList, movesOf, movesText, offerPlace } = await import("@/components/sas/moves-list");
const { DEFAULT_PLAY_ACTS, DEFAULT_PLAYS, OFFER_MOVE_DEFAULT } = await import("@/lib/agent/core/plays");
const { parsePlayCard } = await import("@/lib/agent/playbook");
const { t } = await import("@/lib/i18n");

const O7_TYPE = "Make an offer";
const O7_HELP = "The agent offers what your Offers list allows, in that list's order. The amount always comes from the offer check; above your limit the agent asks you first.";
const O7_NONE = "This card has no offer step, so the agent makes no price offer here.";
const O8 = "Offers are made where your cards have an offer step. What may be offered, and up to how much, is set here.";
const OFFER = { defaultActs: DEFAULT_PLAY_ACTS.too_expensive!, words: OFFER_MOVE_DEFAULT, offersHref: "/app/polar/setup/playbook/offers" };
const render = (own: PlayCard | null, play: "too_expensive" | "value" | "competitor" = "too_expensive", takesCalls = false) => renderToStaticMarkup(
  <PlayForm slug="polar" playKey={play} title={DEFAULT_PLAYS[play].title} defaultCard={DEFAULT_PLAYS[play]} initialFacts={[]} initialOwn={own}
    elsewhere={[]} labHref="/lab" suggestionNote={null} takesCalls={takesCalls}
    offer={play === "value" ? undefined : { ...OFFER, defaultActs: DEFAULT_PLAY_ACTS[play] ?? DEFAULT_PLAYS[play].do.map(() => null) }} />,
);
const hidden = (html: string, name: string) => html.match(new RegExp(`<input type="hidden" name="${name.replace(/\./g, "\\.")}" value="([^"]*)"/>`))?.[1] ?? null;
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ");
const card = (moves: string[], acts?: PlayCard["acts"]): PlayCard => ({ when: "Price.", do: moves, example: "e", notThis: "n", ...(acts ? { acts } : {}) });

describe("owner-approved wording, character for character (O7, O8)", () => {
  it("the keys hold the approved texts", () => {
    expect(t("playbook.play.offer_move")).toBe(O7_TYPE);
    expect(t("playbook.play.offer_move_help")).toBe(O7_HELP);
    expect(t("playbook.play.no_offer_move")).toBe(O7_NONE);
    expect(t("playbook.offers.where")).toBe(O8);
    for (const k of ["playbook.play.offer_move", "playbook.play.offer_move_help", "playbook.play.no_offer_move", "playbook.offers.where", "moves.add", "playbook.play.offer_legacy_marked", "playbook.play.offer_legacy_added"] as const) {
      expect(t(k, undefined, "he")).not.toBe(t(k));
    }
  });
});

describe("the default card (read-only)", () => {
  it("\"Too expensive\": move 4 is marked Make an offer, with O7 and the enforced tag, and a link to Offers", () => {
    const html = render(null);
    expect(html.match(/<li[^>]*data-offer-move=""/g)).toHaveLength(1);
    const li = html.split("<li").filter((x) => x.includes("data-offer-move"))[0];
    expect(li).toContain(DEFAULT_PLAYS.too_expensive.do[3].replace(/"/g, "&quot;"));
    expect(text(li)).toContain(`${O7_TYPE} ${O7_HELP} The app enforces this Edit in Offers`);
    expect(li).toContain('href="/app/polar/setup/playbook/offers"');
    expect(html).not.toContain(O7_NONE);
  });
  it("a sale play: no offer lines at all", () => {
    const html = render(null, "value");
    expect(html).not.toContain(O7_TYPE);
    expect(html).not.toContain(O7_NONE);
  });
});

describe("an own card: the moves as rows", () => {
  it("offer move FIRST: row 1 is the offer move (type, O7, enforced tag), the form sends offerAt 1 and the moves as lines", () => {
    const own = card(["Make the offer check_offer returns.", "Ask what they compare it with.", "Set the price against a spoiled cold room."], [{ kind: "offer" }, null, null]);
    const html = render(own);
    expect(html.match(/data-offer-move=""/g)).toHaveLength(1);
    expect(html).toMatch(/<li class="sas-moves__row" data-move="1" data-offer-move="">/);
    // No type select: the offer row is labelled "Make an offer"; an ordinary row shows no type.
    expect(html).not.toContain("<select");
    expect(html.match(/data-offer-label=""/g)).toHaveLength(1);
    expect(html.split("<li").find((x) => x.includes('data-move="1"'))).toContain("data-offer-label");
    // The card has its offer move: "Make an offer" under the list is aria-disabled; "Add a move" is not.
    expect(html).toMatch(/aria-disabled="true" data-add-offer=""><svg[^>]*>.*?<\/svg>Make an offer<\/button>/);
    expect(html).not.toMatch(/aria-disabled="true"><svg[^>]*>.*?<\/svg>Add a move/);
    expect(text(html)).toContain(`${O7_HELP} The app enforces this Edit in Offers`);
    expect(hidden(html, "play.too_expensive.offerAt")).toBe("1");
    expect(hidden(html, "play.too_expensive.do")).toBe(own.do.join("\n"));
    expect(html).not.toContain(O7_NONE);
    // Free text: dir="auto"; each move at most 300 characters.
    expect(html.match(/<textarea class="sas-textarea sas-moves__text"[^>]*maxLength="300"[^>]*dir="auto"/g)).toHaveLength(3);
    // The order buttons: aria-disabled at the ends (never disabled: they keep focus).
    expect(html).toContain('aria-disabled="true" aria-label="Move 1 up"');
    expect(html).toContain('aria-disabled="true" aria-label="Move 3 down"');
    expect(html).not.toMatch(/aria-label="Move 2 (up|down)"[^>]*aria-disabled/);
    expect(html).not.toContain('aria-disabled="true" aria-label="Move 2 up"');
  });
  it("no offer move: O7's line, offerAt 0", () => {
    const html = render(card(["Ask what they compare it with.", "Set the price against a spoiled cold room."], [null, null]));
    expect(text(html)).toContain(O7_NONE);
    expect(hidden(html, "play.too_expensive.offerAt")).toBe("0");
    expect(html).not.toContain("data-offer-legacy");
    // No offer move yet: "Make an offer" under the list is enabled.
    expect(html).toMatch(/<button type="button" class="[^"]*" data-add-offer=""><svg[^>]*>.*?<\/svg>Make an offer<\/button>/);
  });
  it("saved before offer steps (no acts): placed on the move that names check_offer or a discount, else last; the notice", () => {
    expect(ownMoves(card(["Ask.", "Give a discount as a trade.", "Thank."]), "too_expensive", OFFER_MOVE_DEFAULT, 7)).toMatchObject({ legacy: { kind: "marked", n: 2 }, moves: [{ offer: false }, { offer: true }, { offer: false }] });
    expect(ownMoves(card(["Ask.", "Thank."]), "too_expensive", OFFER_MOVE_DEFAULT, 7)).toMatchObject({ legacy: { kind: "added" }, moves: [{ text: "Ask." }, { text: "Thank." }, { text: OFFER_MOVE_DEFAULT, offer: true }] });
    expect(ownMoves(card(["1", "2", "3", "4", "5", "6", "7"]), "too_expensive", OFFER_MOVE_DEFAULT, 7)).toMatchObject({ legacy: { kind: "marked", n: 7 } });
    expect(ownMoves(card(["1", "2", "3", "4", "5", "6", "7"]), "too_expensive", OFFER_MOVE_DEFAULT, 7).moves.map((m) => m.offer)).toEqual([false, false, false, false, false, false, true]);
    // Another play's card without acts is not placed (it never opened an offer).
    expect(ownMoves(card(["Ask.", "Discount."]), "competitor", OFFER_MOVE_DEFAULT, 7)).toMatchObject({ legacy: null, moves: [{ offer: false }, { offer: false }] });
    const html = render(card(["Ask what they compare it with.", "Offer what check_offer returns."]));
    expect(html).toContain("data-offer-legacy");
    expect(text(html)).toContain("This card was saved before offer steps existed. We marked move 2 as the offer step. Check it, then save.");
    expect(hidden(html, "play.too_expensive.offerAt")).toBe("2");
    const added = render(card(["Ask what they compare it with.", "Thank them."]));
    expect(text(added)).toContain("This card was saved before offer steps existed. We added the offer step as the last move. Check it, then save.");
    expect(hidden(added, "play.too_expensive.offerAt")).toBe("3");
  });
  it("7 moves: Add a move is aria-disabled; 2 moves: Remove is aria-disabled", () => {
    const seven = render(card(["1", "2", "3", "4", "5", "6", "7"], [null, null, null, null, null, null, null]));
    expect(seven).toMatch(/aria-disabled="true"><svg[^>]*>.*?<\/svg>Add a move/);
    expect(seven).toMatch(/aria-disabled="true" data-add-offer=""/);
    const two = render(card(["1", "2"], [null, null]));
    expect(two).toContain('aria-disabled="true" aria-label="Remove move 1"');
    expect(two).not.toMatch(/aria-disabled="true"><svg[^>]*>.*?<\/svg>Add a move/);
  });
  it("a sale play's own card: rows with no move type and no offerAt", () => {
    const html = render(card(["One benefit.", "As an outcome."]), "value");
    expect(html).not.toContain("data-add-offer");
    expect(html).not.toContain("data-offer-label");
    expect(hidden(html, "play.value.offerAt")).toBeNull();
    expect(hidden(html, "play.value.do")).toBe("One benefit.\nAs an outcome.");
  });
  it("what the form sends is what the save stores", () => {
    const rows = [...movesOf(["Ask.", "Thank."], null), { id: 9, text: "", offer: true }];
    expect(parsePlayCard({ when: "w", do: movesText(rows), example: "e", notThis: "n", offerAt: String(offerPlace(rows)) })).toEqual({
      ok: true, value: { when: "w", do: ["Ask.", "Thank.", OFFER_MOVE_DEFAULT], example: "e", notThis: "n", acts: [null, null, { kind: "offer" }] },
    });
    expect(movesText([{ id: 1, text: "two\nlines", offer: false }])).toBe("two lines");
  });
});

describe("the calls note (Voice, 15 Dec 2026): only when the company takes calls and the card reads differently on calls", () => {
  const NOTE = "On calls the agent offers only on a price objection for now.";
  it("the approved text, EN and HE", () => {
    expect(t("playbook.play.offer_calls")).toBe(NOTE);
    expect(t("playbook.play.offer_calls", undefined, "he")).toContain("שיחות קוליות");
  });
  it.each([
    ["\"Too expensive\" with no offer move, takes calls", () => render(card(["a", "b"], [null, null]), "too_expensive", true), true],
    ["\"Too expensive\" with no offer move, no calls", () => render(card(["a", "b"], [null, null]), "too_expensive", false), false],
    ["\"Too expensive\" with its offer move first, takes calls", () => render(card(["a", "b"], [{ kind: "offer" }, null]), "too_expensive", true), false],
    ["another objection's card with an offer move, takes calls", () => render(card(["a", "b"], [null, { kind: "offer" }]), "competitor", true), true],
    ["another objection's card without one, takes calls", () => render(card(["a", "b"], [null, null]), "competitor", true), false],
    ["the default card, takes calls", () => render(null, "too_expensive", true), false],
  ] as const)("%s", (_t, html, shown) => {
    const h = html();
    expect(h.includes('data-calls-note="offer-move"')).toBe(shown);
    if (shown) expect(h).toMatch(/class="sas-alert sas-alert--warning sas-small pb-prices__calls" role="status" data-calls-note="offer-move"><svg[^>]*>.*?<\/svg><span dir="auto">On calls the agent offers only on a price objection for now\.<\/span>/);
  });
});

describe("Hebrew: the company in the plural, a move in a card is צעד", () => {
  it("every Hebrew string of the editor and Offers", () => {
    const keys = ["playbook.play.offer_move", "playbook.play.offer_move_help", "playbook.play.no_offer_move", "playbook.play.offer_legacy_marked", "playbook.play.offer_legacy_added", "playbook.play.offer_calls", "playbook.play.moves_hint", "playbook.offers.where", "moves.add", "moves.move_n", "moves.up", "moves.down", "moves.remove", "moves.removed", "moves.moved", "moves.offer_added"] as const;
    for (const k of keys) {
      const he = t(k, undefined, "he");
      expect(he, k).not.toBe(t(k));
      expect(he, k).not.toMatch(/שלך|אותך|שלב/);
    }
    expect(t("playbook.play.offer_move_help", undefined, "he")).toContain("שלכם");
    expect(t("playbook.offers.where", undefined, "he")).toContain("צעד הצעה");
  });
});

describe("the shared moves list", () => {
  it("imports nothing page-specific", () => {
    const src = fs.readFileSync(path.join(process.cwd(), "components/sas/moves-list.tsx"), "utf8");
    const imports = [...src.matchAll(/from "([^"]+)"/g)].map((m) => m[1]);
    expect(imports.every((i) => i === "react" || i.startsWith("./") || i === "@/lib/i18n")).toBe(true);
  });
  it("renders on its own (the setup map's use): no form fields without a name", () => {
    const html = renderToStaticMarkup(<MovesList idPrefix="map" label="Moves" moves={movesOf(["a", "b"], 1)} onChange={() => {}} min={2} max={7} maxChars={300} offerMoves offerWords={OFFER_MOVE_DEFAULT} />);
    expect(html).not.toContain('type="hidden"');
    expect(text(html)).toContain(O7_HELP);
  });
});

describe("the Offers screen (O8)", () => {
  it("says where offers are made", () => {
    const src = fs.readFileSync(path.join(process.cwd(), "app/app/[account]/setup/playbook/offers.tsx"), "utf8");
    expect(src).toContain('<p className="sas-small" style={{ margin: 0 }} data-offers-where="">{t("playbook.offers.where")}</p>');
  });
});
