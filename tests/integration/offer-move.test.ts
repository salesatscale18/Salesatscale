/**
 * The offer move (design three, 3.3 and 3.8; owner, 15 Dec 2026), a scripted chat (ScriptedLlm, no model is called)
 * on the lean scenarios' account: the company's own "Too expensive" card with "Make an offer" FIRST lets check_offer
 * run on the buyer's first price objection, the card the agent reads gives the company's order (its method, the
 * offer step's action), the offer's figure passes the reply figure check, and the accepted offer makes the new quote.
 * An own card with no offer move: "none on this card" and check_offer refused (O5 as chat reads it). An own card saved
 * before this change (no acts) and the default card: as today.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { quotes, quoteVersions, toolCalls, users, type PlayCard, type Playbook } from "@/db/schema";
import type { LlmRequest } from "@/lib/agent/llm";
import { ensureDraftVersion, saveDraftPlaybook } from "@/lib/agent/service";
import { startTestLabChat } from "@/lib/chat/start";
import { OWN_CARD_METHOD, OBJECTION_METHOD } from "@/lib/agent/v2/card-steps";
import { DEFAULT_PLAYS } from "@/lib/agent/core/plays";
import { createTestDb, type TestDb } from "../helpers/db";
import { deal, lastResults, offerOf, quoteArgs, quoteRef, runScenario, say, seedLeanAccount, SET, toQuote, use, type Scenario, type ScenarioRun } from "../helpers/agent-lean";

const OFFER_FIRST: PlayCard = {
  when: "The buyer says the price is too high.",
  do: ["Make the offer the offer check returns (check_offer), one offer at a time.", "Ask what they compare it with.", "Set the price against one spoiled cold room."],
  example: "I can take something off the one-time charges if you go ahead.", notThis: "Our price is our price.",
  acts: [{ kind: "offer" }, null, null],
};
const NO_OFFER: PlayCard = { ...OFFER_FIRST, do: OFFER_FIRST.do.slice(1), acts: [null, null] };
const LEGACY: PlayCard = { when: OFFER_FIRST.when, do: ["Ask what they compare it with.", "Offer what check_offer returns, one offer at a time."], example: OFFER_FIRST.example, notThis: OFFER_FIRST.notThis };

/** A price objection on the buyer's first complaint: saved with step 1, check_offer at once, the offer's percent said. */
const scenario = (p: string): Scenario => ({
  id: p, title: p,
  turns: [
    ...toQuote(p),
    {
      buyer: "That is too expensive for us.",
      rounds: (v2) => [
        () => ({ content: [use(`${p}-3a`, "update_deal_state", deal(v2, { objection: { play: "too_expensive", buyer_words: "too expensive for us", step: 1, attempt: false, status: "open" } }))] }),
        (req) => ({ content: [use(`${p}-3b`, "check_offer", { quote: quoteRef(req), reason: "next", lines: null, sites: null })] }),
        (req) => ({ content: [say(offerOf(req).pct ? `I can take ${offerOf(req).pct}% off the one-time charges. Shall I update the quote?` : "I understand. What are you comparing it with?")] }),
      ],
    },
    {
      buyer: "OK, let's do that.",
      rounds: (v2) => [
        () => ({ content: [use(`${p}-4a`, "update_deal_state", deal(v2, { objection: { play: "too_expensive", buyer_words: "too expensive for us", step: null, attempt: false, status: "settled" } }))] }),
        (req) => ({ content: [use(`${p}-4b`, "create_quote", quoteArgs(SET, 2, { offer: offerOf(req).id === "OF-none" ? null : offerOf(req).id, discount_percent: offerOf(req).pct }))] }),
        () => ({ content: [say("Done, the updated quote is above.")] }),
      ],
    },
  ],
});

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
const runs = new Map<string, ScenarioRun & { acc: string }>();
const VARIANTS: Record<string, Playbook["plays"] | null> = { offer_first: { too_expensive: { own: OFFER_FIRST } }, no_offer: { too_expensive: { own: NO_OFFER } }, legacy: { too_expensive: { own: LEGACY } }, default: null };

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  const [a] = await db.insert(users).values({ clerkId: "offer-move", email: "offer-move@x.test", firstName: "Sa", role: "super_admin" }).returning();
  for (const [name, plays] of Object.entries(VARIANTS)) {
    const acc = await seedLeanAccount(db, a.id, `Om${name.replace(/[^a-z]/g, "")}`);
    if (plays) {
      const d = await ensureDraftVersion(db, acc);
      await saveDraftPlaybook(db, acc, { ...d.playbook, plays });
    }
    const r = await runScenario(db, acc, scenario(`om${name.replace(/[^a-z]/g, "")}`), true, async () => (await startTestLabChat(db, acc, a.id, { language: "en" }))!);
    runs.set(name, { ...r, acc });
  }
}, 300_000);
afterAll(async () => t.close());

const run = (name: string) => runs.get(name)!;
const req = (name: string, turn: number, round: number): LlmRequest => run(name).turns[turn - 1].requests[round - 1];
const results = (name: string, turn: number, round: number) => lastResults(req(name, turn, round));
const card = (name: string) => results(name, 3, 2)[0].objection_card as { method: string; steps: { step: number; action?: string }[]; price_offer: string };

describe("an own card with the offer move FIRST (the company's order; owner, 15 Dec 2026)", () => {
  it("the card the agent reads: the own-card method, step 1 marked action check_offer, the offer open", () => {
    const c = card("offer_first");
    expect(c.method).toBe(OWN_CARD_METHOD);
    expect(c.steps[0]).toEqual({ step: 2, move: OFFER_FIRST.do[1], when: null });
    expect(results("offer_first", 3, 2)[0]).toMatchObject({ objection_recorded: { play: "too_expensive", status: "open", steps_used: [1] } });
    // Step 1 was saved as taken in this save: it is in `taken` (the action key stays off taken steps).
    expect((results("offer_first", 3, 2)[0].objection_card as { taken: unknown[] }).taken).toEqual([{ step: 1, move: OFFER_FIRST.do[0] }]);
    expect(c.price_offer).toMatch(/^check_offer is allowed on T-\d+$/);
  });
  it("check_offer runs on the first price objection; its percent passes the reply figure check; the accepted offer makes the new quote", async () => {
    const offer = results("offer_first", 3, 3)[0];
    expect(offer).toMatchObject({ ok: true });
    const pct = (offer.offer as { discount_percent: number }).discount_percent;
    expect(pct).toBe(7);
    expect(run("offer_first").turns[2]).toMatchObject({ status: "replied", text: "I can take 7% off the one-time charges. Shall I update the quote?" });
    const quoted = results("offer_first", 4, 3)[0];
    expect(quoted).toMatchObject({ status: "ready" });
    // The accepted offer's quote carries its percent (7%, the lean account's general offer).
    const versions = await db.select({ bp: quoteVersions.discountBp }).from(quoteVersions).innerJoin(quotes, eq(quotes.id, quoteVersions.quoteId)).where(eq(quotes.accountId, run("offer_first").acc));
    expect(versions.map((v) => v.bp).sort()).toEqual([0, 700]);
    const calls = await db.select().from(toolCalls).where(and(eq(toolCalls.conversationId, run("offer_first").conversationId), eq(toolCalls.name, "create_quote")));
    expect(calls.map((c) => c.outcome)).toEqual(["ok", "ok"]);
    expect((calls[1].input as { offer: string }).offer).toMatch(/^OF-/);
  });
});

describe("an own card with no offer move", () => {
  it("\"none on this card\", and check_offer is refused with O5 as chat reads it", () => {
    expect(card("no_offer").price_offer).toBe("none on this card");
    expect(card("no_offer").steps.some((s) => "action" in s)).toBe(false);
    expect(results("no_offer", 3, 3)[0]).toEqual({ ok: false, refused: true, rule: "No price objection recorded", needs: "an offer step in play: save the buyer's objection (update_deal_state objection) and follow its card; an offer is made only where the card has an offer step" });
    expect(run("no_offer").turns[2].text).toBe("I understand. What are you comparing it with?");
  });
});

describe("as today: an own \"Too expensive\" card saved before this change (no acts), and the default card", () => {
  it("the legacy own card: check_offer runs, today's price_offer text, no step marked", () => {
    expect(card("legacy").method).toBe(OWN_CARD_METHOD);
    expect(card("legacy").price_offer).toMatch(/^check_offer is allowed on T-\d+$/);
    expect(card("legacy").steps.some((s) => "action" in s)).toBe(false);
    expect(results("legacy", 3, 3)[0]).toMatchObject({ ok: true, offer: { discount_percent: 7 } });
  });
  it("the default card: the platform method, move 4 marked, check_offer runs as before (the order is guidance)", () => {
    expect(card("default").method).toBe(OBJECTION_METHOD);
    expect(card("default").steps.filter((s) => s.action).map((s) => s.step)).toEqual([4]);
    expect(card("default").steps.map((s) => s.step)).toEqual([2, 3, 4, 5, 6]);
    expect(DEFAULT_PLAYS.too_expensive.do).toHaveLength(6);
    expect(results("default", 3, 3)[0]).toMatchObject({ ok: true, offer: { discount_percent: 7 } });
  });
});
