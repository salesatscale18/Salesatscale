/**
 * Sales settings, step 4: `unit_prices_when` on a VOICE call (lean test call). Polar demo seed, the guarded engine,
 * PGlite and a fake realtime model (tests/helpers/voice-parity.ts): no paid call.
 * - `up_front`: the FIRST price question gets the unit prices (the answer the 2nd ask gets by default); the generated
 *   rule lines are in the instructions; then the quantities and the quote.
 * - `with_quote_only`: three price questions, never the unit prices (each asks for what the quote needs, from the
 *   second with the callback or carrying on); search_catalog and a knowledge answer carry no price; then the
 *   quantities and the quote.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { agentVersions, knowledgeFacts, users, type User } from "@/db/schema";
import {
  DEFAULT_SALES_SETTINGS, PRICE_ASKED_AGAIN, PRICE_BEFORE_QUOTE, priceAskedAgainRule, priceBeforeQuoteRule, ruleLine, type SalesSettingsInput,
} from "@/lib/sales-core";
import { SEARCH_PRICES_FOR_CALL } from "@/lib/voice/engine";
import { PRICE_NEXT } from "@/lib/voice-guarded/price-question";
import { createTestDb, type TestDb } from "../helpers/db";
import { liveVersion, parityCall, parityConversation } from "../helpers/voice-parity";

const GEMINI = "google/gemini-3.8-live";
const MISSING = ["Number of sites", "Number of fridges and freezers"];

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: User;
let acc: string;
let versionId: string;
let playbook: Record<string, unknown>;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [admin] = await db.insert(users).values({ clerkId: "c_timing", email: "timing@platform.test", role: "super_admin" }).returning();
  const { createDemoAccount } = await import("@/lib/demo/seed");
  const a = await createDemoAccount(db, admin, { name: "Polar Demo", ownerEmail: "owner-timing@platform.test", now: new Date(Date.UTC(2026, 10, 26, 8, 0, 0)) });
  if (!a.ok) throw new Error("refused");
  acc = a.summary.accountId;
  const v = await liveVersion(db, acc);
  versionId = v.id;
  playbook = structuredClone(v.playbook) as unknown as Record<string, unknown>;
  await db.update(agentVersions).set({ voiceSettings: { model: GEMINI } as never }).where(eq(agentVersions.id, versionId));
}, 180_000);
afterAll(async () => t.close());

async function setSettings(settings: SalesSettingsInput | undefined) {
  const { settings: _s, ...rest } = playbook;
  void _s;
  await db.update(agentVersions).set({ playbook: (settings === undefined ? rest : { ...rest, settings }) as never }).where(eq(agentVersions.id, versionId));
}

const noUpdate = { updates: [], next_step: null, objection: null, recommendation_confirmed: null, price_asked: null, asked: null };
type Answer = Record<string, unknown> | undefined;
const field = (a: Answer, ...path: string[]) => path.reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), a);
const nextOf = (a: Answer) => JSON.stringify(field(a, "next") ?? null);

/** A call: `asks` price questions before the quantities (the agent's tools between), then the quantities and the quote. */
async function run(asks: number, between?: (c: Awaited<ReturnType<typeof parityCall>>, ask: number) => Promise<void>) {
  const conv = await parityConversation(db, acc, admin, { versionId, language: "en", buyer: false });
  const c = await parityCall(db, conv.sessionId, GEMINI, "scripted");
  await c.agentSays("Hi, this is Maya from Polar Demo. How do you check your fridges today?");
  const answers: Answer[] = [];
  const lines = ["How much is it?", "Just tell me the price, how much?", "Come on, roughly what does it cost?"];
  for (let i = 0; i < asks; i++) {
    await c.buyerSays(lines[i] ?? `What is the price? (${i + 1})`);
    answers.push(await c.tool("update_deal_state", { ...noUpdate, price_asked: true }));
    if (between) await between(c, i + 1);
    await c.agentSays("The exact price comes with the quote. How many fridges and sites do you have?");
  }
  await c.buyerSays("Three fridges at one site, paper logs today.");
  await c.tool("update_deal_state", {
    ...noUpdate, updates: [{ key: "sites", value: "1", provenance: "buyer" }, { key: "fridges", value: "3", provenance: "buyer" }, { key: "current_monitoring", value: "Paper logs", provenance: "buyer" }],
  });
  const quote = await c.tool("create_quote", {
    lines: [{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }], discount_percent: 0, offer: null, sites: 1, remove_auto_added: null, exception: null, headline: "Monitoring", assumed: null,
  });
  await c.run(1_000);
  const out = { instructions: String(c.model.conns[0].cfg.instructions), answers, quote, logs: [...c.logs] };
  await c.end();
  return out;
}

describe("sales settings, step 4: unit_prices_when on a voice call", () => {
  it("up_front: the first price question gets the unit prices (no example total), the generated rules in the instructions; then the quote", async () => {
    await setSettings({ unit_prices_when: "up_front" });
    const r = await run(1);
    const s = { ...DEFAULT_SALES_SETTINGS, unit_prices_when: "up_front" } as const;
    expect(r.instructions).toContain(ruleLine(priceBeforeQuoteRule(s, "up_front")));
    expect(r.instructions).toContain(ruleLine(priceAskedAgainRule(s, "up_front")));
    expect(r.instructions).not.toContain(ruleLine(PRICE_BEFORE_QUOTE));
    expect(r.instructions).not.toContain(ruleLine(PRICE_ASKED_AGAIN));
    expect(r.instructions).toContain("never a typical or example total");
    const pq = field(r.answers[0], "facts", "price_question") as { asks: number; missing: string[]; unit_prices: { items: { item: string; price?: string; fee?: string }[]; vat: string } };
    expect(pq.asks).toBe(1);
    expect(pq.missing).toEqual(MISSING);
    expect(pq.unit_prices.items.map((i) => i.item)).toEqual(["wireless fridge sensor", "kitchen hub", "installation"]);
    expect(pq.unit_prices.items[0].price).toBe("five hundred and ninety shekels");
    expect(pq.unit_prices.items[1].fee).toBe("ninety shekels a month");
    // The VAT settings keep applying: before VAT, no VAT words.
    expect(pq.unit_prices.vat).toMatch(/^the prices above are before VAT;/);
    expect(JSON.stringify(pq.unit_prices.items)).not.toMatch(/VAT/);
    expect(nextOf(r.answers[0])).toContain(PRICE_NEXT.unitPrices(MISSING));
    expect(r.logs.some((l) => /price question #1: unit prices$/.test(l))).toBe(true);
    // The stage says when unit prices come.
    const stage = String(field(r.answers[0], "facts", "stage"));
    expect(stage).toContain("\nDo: as \"Price before the quote\" says: the unit prices update_deal_state gives, then ask only what the quote still needs; or call create_quote.\n");
    expect(stage).toContain("\nPrices: totals only from create_quote; before it, only the unit prices update_deal_state gives for a price question.\n");
    expect(stage).not.toContain("after a second price question");
    // Then the quantities: the quote.
    expect(field(r.quote, "facts", "status")).toBe("ready");
  });

  it("up_front with amounts_said including_vat: the first ask's unit prices include VAT", async () => {
    await setSettings({ unit_prices_when: "up_front", amounts_said: "including_vat" });
    const r = await run(1);
    const units = field(r.answers[0], "facts", "price_question", "unit_prices") as { items: unknown[]; vat: string };
    expect(JSON.stringify(units.items)).toContain("six hundred and ninety-six shekels and twenty agorot");
    expect(units.vat).toMatch(/^the prices above include VAT 18%\./);
  });

  it("with_quote_only: three price questions, never the unit prices; search_catalog and knowledge carry no price; then the quote", async () => {
    await setSettings({ unit_prices_when: "with_quote_only" });
    const [fact] = await db.insert(knowledgeFacts).values({ accountId: acc, topic: "Price of the sensor", statement: "The sensor is 590 ILS before VAT.", status: "approved" }).returning();
    try {
      const seen: { ask: number; search: Answer; knowledge: Answer }[] = [];
      const r = await run(3, async (c, ask) => {
        seen.push({ ask, search: await c.tool("search_catalog", { query: "sensor" }), knowledge: await c.tool("lookup_knowledge", { query: "price of the sensor" }) });
      });
      const s = { ...DEFAULT_SALES_SETTINGS, unit_prices_when: "with_quote_only" } as const;
      expect(r.instructions).toContain(ruleLine(priceBeforeQuoteRule(s, "with_quote_only")));
      expect(r.instructions).toContain(ruleLine(priceAskedAgainRule(s, "with_quote_only")));
      expect(r.instructions).not.toContain("or the unit prices update_deal_state gives");
      expect(r.answers).toHaveLength(3);
      r.answers.forEach((a, i) => {
        expect(field(a, "facts", "price_question")).toEqual({ asks: i + 1, missing: MISSING });
        expect(nextOf(a)).toContain(PRICE_NEXT.withQuote(MISSING, i > 0));
        expect(JSON.stringify(a)).not.toMatch(/five hundred and ninety|unit_prices/);
      });
      expect(nextOf(r.answers[0])).not.toContain("call back");
      expect(r.logs.filter((l) => /price question #\d: /.test(l)).map((l) => l.replace(/^.*price question/, "price question"))).toEqual([
        "price question #1: ask for 2 missing", "price question #2: ask for 2 missing", "price question #3: ask for 2 missing",
      ]);
      // search_catalog on a call withholds prices until the quote, as it does today; a knowledge figure is held too.
      expect(seen).toHaveLength(3);
      for (const { search, knowledge } of seen) {
        expect(field(search, "facts", "prices") ?? field(search, "prices")).toBe(SEARCH_PRICES_FOR_CALL);
        expect(JSON.stringify(search)).not.toMatch(/one_time_price|volume_prices|590|five hundred/);
        expect(JSON.stringify(knowledge)).not.toMatch(/590/);
      }
      expect(r.logs.filter((l) => l.includes("tool lookup_knowledge: price figures held back (a price question before the quote: unit_prices_when with_quote_only)"))).toHaveLength(3);
      // Then the quantities: the quote, with its prices.
      expect(field(r.quote, "facts", "status")).toBe("ready");
      expect(field(r.quote, "say", "unit_prices")).toContain("each wireless fridge sensor: five hundred and ninety shekels");
    } finally {
      await db.delete(knowledgeFacts).where(eq(knowledgeFacts.id, fact.id));
    }
  });

  it("the default (no settings): the second ask gets the unit prices, as today", async () => {
    await setSettings(undefined);
    const r = await run(2);
    expect(r.instructions).toContain(ruleLine(PRICE_BEFORE_QUOTE));
    expect(r.instructions).toContain(ruleLine(PRICE_ASKED_AGAIN));
    expect(field(r.answers[0], "facts", "price_question")).toEqual({ asks: 1, missing: MISSING });
    expect(nextOf(r.answers[0])).toContain(PRICE_NEXT.ask(MISSING));
    expect(field(r.answers[1], "facts", "price_question", "unit_prices")).toBeDefined();
  });
});
