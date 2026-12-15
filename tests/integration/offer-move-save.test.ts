/**
 * A card's offer move is never lost by a writer that does not know about it (design three; Lead, 15 Dec 2026): every
 * writer reaches the draft through saveDraftPlaybook, which keeps the stored `acts` (lib/agent/core/offer-place.ts
 * withStoredActs). The card editor (savePlayForm with offerAt), the analysis merge ("Save as agent draft":
 * mergeSuggestionsReport then saveDraftPlaybook, as saveSuggestionsToDraft does) and a legacy card. The setup
 * assistant's change: tests/integration/setup-assistant.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { users, type PlayCard } from "@/db/schema";
import { ensureDraftVersion, saveDraftPlaybook } from "@/lib/agent/service";
import { savePlayForm } from "@/lib/agent/playbook-save";
import { mergeSuggestionsReport } from "@/lib/pipeline/merge";
import { DEFAULT_PLAYS } from "@/lib/agent/core/plays";
import { createTestDb, type TestDb } from "../helpers/db";
import { seedLeanAccount } from "../helpers/agent-lean";

const MOVES = ["Make the offer check_offer returns.", "Ask what they compare it with.", "Set the price against a spoiled cold room."];
const card = (over: Partial<PlayCard> = {}): PlayCard => ({ when: "Price.", do: MOVES, example: "e", notThis: "n", ...over });
const OFFER = { kind: "offer" as const };

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: string;
let n = 0;
beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [{ id: admin }] = await db.insert(users).values({ clerkId: "oms", email: "oms@x.test", role: "super_admin" }).returning();
});
afterAll(async () => t.close());

async function account(own: PlayCard) {
  const acc = await seedLeanAccount(db, admin, `Oms${String.fromCharCode(97 + n++)}`);
  const d = await ensureDraftVersion(db, acc);
  await saveDraftPlaybook(db, acc, { ...d.playbook, plays: { too_expensive: { own } } });
  return acc;
}
const stored = async (acc: string) => (await ensureDraftVersion(db, acc)).playbook.plays?.too_expensive?.own;
const merge = async (acc: string, moves: string[]) => {
  const d = await ensureDraftVersion(db, acc);
  const r = mergeSuggestionsReport(d.playbook, [{ payload: { kind: "play_card", play: "too_expensive", when: "Price, from your sources.", do: moves, example: "e", notThis: "n" } as never }]);
  await saveDraftPlaybook(db, acc, r.playbook, "Suggestions from your sources");
  return stored(acc);
};

describe("the analysis merge (Save as agent draft)", () => {
  it("the same moves: the stored acts stay", async () => {
    const acc = await account(card({ acts: [OFFER, null, null] }));
    expect(await merge(acc, MOVES)).toMatchObject({ when: "Price, from your sources.", acts: [OFFER, null, null] });
  });
  it("moves changed: the offer move follows its exact text; gone: explicit no offer move", async () => {
    const acc = await account(card({ acts: [OFFER, null, null] }));
    expect((await merge(acc, [MOVES[1], MOVES[0]]))?.acts).toEqual([null, OFFER]);
    expect((await merge(acc, [MOVES[1], "Thank them."]))?.acts).toEqual([null, null]);
  });
  it("a card saved with no offer move keeps it that way", async () => {
    const acc = await account(card({ acts: [null, null, null] }));
    expect((await merge(acc, [...MOVES, "Thank them."]))?.acts).toEqual([null, null, null, null]);
  });
  it("a card that never had acts stays without them (the legacy reading, as today)", async () => {
    const acc = await account(card());
    expect(await merge(acc, [MOVES[1], MOVES[0]])).not.toHaveProperty("acts");
  });
});

describe("the card editor (savePlayForm with offerAt)", () => {
  const form = (moves: string[], offerAt?: string): [string, string][] => [
    ["play.too_expensive.factsShown", "1"], ["play.too_expensive.own", "1"], ["play.too_expensive.when", "Price."],
    ["play.too_expensive.do", moves.join("\n")], ["play.too_expensive.example", "e"], ["play.too_expensive.notThis", "n"],
    ...(offerAt !== undefined ? [["play.too_expensive.offerAt", offerAt] as [string, string]] : []),
  ];
  it("what the editor sends wins: a moved offer move, or none", async () => {
    const acc = await account(card({ acts: [OFFER, null, null] }));
    expect(await savePlayForm(db, acc, "too_expensive", form(MOVES, "3"))).toEqual({ ok: true });
    expect((await stored(acc))?.acts).toEqual([null, null, OFFER]);
    expect(await savePlayForm(db, acc, "too_expensive", form(MOVES, "0"))).toEqual({ ok: true });
    expect((await stored(acc))?.acts).toEqual([null, null, null]);
  });
  it("an older form with no offerAt keeps the stored acts", async () => {
    const acc = await account(card({ acts: [null, OFFER, null] }));
    expect(await savePlayForm(db, acc, "too_expensive", form(MOVES))).toEqual({ ok: true });
    expect((await stored(acc))?.acts).toEqual([null, OFFER, null]);
  });
});

describe("the 300-character limit applies to moves the company changed or added (UX, 15 Dec 2026)", () => {
  const def = DEFAULT_PLAYS.too_expensive;
  const entries = (moves: readonly string[], offerAt = "4"): [string, string][] => [
    ["play.too_expensive.factsShown", "1"], ["play.too_expensive.own", "1"], ["play.too_expensive.when", def.when],
    ["play.too_expensive.do", moves.join("\n")], ["play.too_expensive.example", def.example], ["play.too_expensive.notThis", def.notThis],
    ["play.too_expensive.offerAt", offerAt],
  ];
  const fresh = async () => {
    const acc = await seedLeanAccount(db, admin, `Oms${String.fromCharCode(97 + n++)}`);
    await ensureDraftVersion(db, acc);
    return acc;
  };
  it("the platform's default card has moves over 300 characters (unchanged text)", () => {
    expect(def.do.filter((m) => m.length > 300).length).toBeGreaterThan(0);
  });
  it("a copy of the default card saves without edits, and again once it is the company's own", async () => {
    const acc = await fresh();
    expect(await savePlayForm(db, acc, "too_expensive", entries(def.do))).toEqual({ ok: true });
    expect((await stored(acc))?.do).toEqual(def.do);
    // Reordered (still untouched moves): saves.
    expect(await savePlayForm(db, acc, "too_expensive", entries([def.do[1], def.do[0], ...def.do.slice(2)], "4"))).toEqual({ ok: true });
  });
  it("a long move edited to another text over 300, or a new move over 300, is refused", async () => {
    const acc = await fresh();
    const long = def.do.findIndex((m) => m.length > 300);
    const edited = def.do.map((m, i) => (i === long ? `${m} And one more sentence.` : m));
    const r = await savePlayForm(db, acc, "too_expensive", entries(edited));
    expect(r).toMatchObject({ ok: false, errors: { "play.too_expensive.do": "Keep each move to 300 characters or fewer." } });
    const added = await savePlayForm(db, acc, "too_expensive", entries([...def.do.slice(0, 6), "x".repeat(301)]));
    expect(added).toMatchObject({ ok: false, errors: { "play.too_expensive.do": "Keep each move to 300 characters or fewer." } });
  });
});
