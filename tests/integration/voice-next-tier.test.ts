/**
 * The price list's next volume tier on a CALL (lib/voice-guarded/next-tier-spoken.ts; the tools' next_tier from commit
 * d48f264). Polar demo seed (the sensor 590, 550 from 10), the guarded engine, PGlite and a fake realtime model
 * (tests/helpers/voice-parity.ts): no paid call.
 * - 9 sensors: the quote's facts carry the tier in words (volume_price) with a "may mention once" hint, never in
 *   say.parts, and no figures line; "a better price if we take a few more?" → check_offer more_units says the tier.
 * - 4 sensors (not near the tier): nothing with the quote.
 * - volume_prices never: not with the quote; on the explicit ask, yes.
 * - Hebrew; amounts_said including VAT (649); a buyer call (lean) as a test call.
 * - The after-quote check accepts the agent saying the tier's price; another amount is still flagged.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { agentVersions, users, type User } from "@/db/schema";
import type { SalesSettings } from "@/lib/sales-core";
import { VOLUME_PRICE_ANSWER_NEXT, VOLUME_PRICE_NEXT } from "@/lib/voice-guarded/result-contract";
import { createTestDb, type TestDb } from "../helpers/db";
import { bareLog, liveVersion, parityCall, parityConversation } from "../helpers/voice-parity";
import { sayPriceParts } from "../helpers/quote-say";

const GEMINI = "google/gemini-3.8-live";
const TIER_EN = "price list: from ten units, five hundred and fifty shekels each; one more unit reaches it";
const TIER_HE = "מחירון: החל מ־עשר יחידות, חמש מאות וחמישים שקלים ליחידה; עם עוד יחידה אחת מגיעים אליו";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: User;
let acc: string;
let versionId: string;
let playbook: Record<string, unknown>;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [admin] = await db.insert(users).values({ clerkId: "c_tier", email: "tier@platform.test", role: "super_admin" }).returning();
  const { createDemoAccount } = await import("@/lib/demo/seed");
  const a = await createDemoAccount(db, admin, { name: "Polar Demo", ownerEmail: "owner-tier@platform.test", now: new Date(Date.UTC(2026, 10, 26, 8, 0, 0)) });
  if (!a.ok) throw new Error("refused");
  acc = a.summary.accountId;
  const v = await liveVersion(db, acc);
  versionId = v.id;
  playbook = structuredClone(v.playbook) as unknown as Record<string, unknown>;
  await db.update(agentVersions).set({ voiceSettings: { model: GEMINI } as never }).where(eq(agentVersions.id, versionId));
}, 180_000);
afterAll(async () => t.close());

async function setSettings(settings: Partial<SalesSettings> | undefined) {
  const { settings: _s, ...rest } = playbook;
  void _s;
  await db.update(agentVersions).set({ playbook: (settings === undefined ? rest : { ...rest, settings }) as never }).where(eq(agentVersions.id, versionId));
}

const noUpdate = { updates: [], next_step: null, objection: null, recommendation_confirmed: null, price_asked: null, asked: null };
type Answer = Record<string, unknown> | undefined;
const field = (a: Answer, ...path: string[]) => path.reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), a);

/**
 * A call: the details, the quote (`sensors` sensors and the gateway at one site), the agent's reply (`reply`, from the
 * quote's parts and facts), then the buyer's "a better price if we take a few more?" and check_offer more_units.
 */
async function run(o: { sensors: number; language?: "en" | "he"; buyer?: boolean; reply?: (parts: string[], tier: string[]) => string }) {
  const conv = await parityConversation(db, acc, admin, { versionId, language: o.language ?? "en", buyer: !!o.buyer });
  const c = await parityCall(db, conv.sessionId, GEMINI, "scripted");
  await c.agentSays("Hi, this is Maya from Polar Demo. How do you check your fridges today?");
  await c.buyerSays(`${o.sensors} fridges at one site, paper logs today.`);
  await c.tool("update_deal_state", {
    ...noUpdate, updates: [{ key: "sites", value: "1", provenance: "buyer" }, { key: "fridges", value: String(o.sensors), provenance: "buyer" }, { key: "current_monitoring", value: "Paper logs", provenance: "buyer" }],
  });
  const quote = await c.tool("create_quote", {
    lines: [{ sku: "SNS-200", qty: o.sensors }, { sku: "GW-10", qty: 1 }], discount_percent: 0, offer: null, sites: 1, remove_auto_added: null, exception: null, headline: "Monitoring", assumed: null,
  });
  // A quote presented by the text (15 Dec 2026): no say.parts; the reply says its unit prices and totals (say.unit_prices, say.totals).
  const parts = sayPriceParts(quote);
  const tier = (field(quote, "facts", "volume_price") as string[] | undefined) ?? [];
  await c.agentSays(o.reply ? o.reply(parts, tier) : `${parts.join("; ")}. Shall I send the order form?`);
  await c.run(3_000);
  await c.buyerSays("Is there a better price if we take a few more?");
  await c.tool("update_deal_state", { ...noUpdate, objection: { play: "too_expensive", buyer_words: "Is there a better price if we take a few more?", step: 1, attempt: false, status: "open" } });
  const ref = String(field(quote, "facts", "quote") ?? "").split(" ")[0];
  const offer = await c.tool("check_offer", { quote: ref, reason: "more_units", lines: null, sites: null });
  const out = { quote, parts, tier, offer, logs: c.logs.map(bareLog) };
  await c.end();
  return out;
}

const framing = (logs: string[]) => logs.filter((l) => l.startsWith("quote framing:"));
const noFigures = (a: Answer) => {
  const s = JSON.stringify(a);
  expect(s).not.toContain("next_tier");
  expect(s).not.toMatch(/₪550|550\.00|Price list:/);
};

describe("the next volume tier on a call, in words", () => {
  it("9 sensors: the quote carries the tier as a fact (not in say, no figures); the better-price ask says it", async () => {
    await setSettings(undefined);
    const r = await run({ sensors: 9 });
    expect(r.tier).toEqual([TIER_EN]);
    expect(r.parts.some((p) => /price list|from ten units/.test(p))).toBe(false);
    expect(field(r.quote, "next")).toContain(VOLUME_PRICE_NEXT);
    noFigures(r.quote);
    // The answer to "a better price if we take a few more?": nothing else to offer, so the tier is what is said.
    expect(field(r.offer, "facts", "offer")).toBeNull();
    expect(field(r.offer, "say")).toEqual({ order: "the price list's volume price", parts: [TIER_EN], then: "one closing question" });
    expect(field(r.offer, "next")).toContain(VOLUME_PRICE_ANSWER_NEXT);
    noFigures(r.offer);
    expect(JSON.stringify(r.offer)).not.toMatch(/save|saving/i);
    expect(framing(r.logs)).toEqual(["quote framing: ok (audio)"]);
  });

  it("a buyer call (lean) gets the same", async () => {
    await setSettings(undefined);
    const r = await run({ sensors: 9, buyer: true });
    expect(r.tier).toEqual([TIER_EN]);
    expect(field(r.offer, "say", "parts")).toEqual([TIER_EN]);
    noFigures(r.quote);
    noFigures(r.offer);
  });

  it("4 sensors (not near the tier from 10): nothing with the quote; the explicit ask still gives it (six more units)", async () => {
    await setSettings(undefined);
    const r = await run({ sensors: 4 });
    expect(field(r.quote, "facts", "volume_price")).toBeUndefined();
    expect(field(r.quote, "next")).not.toContain(VOLUME_PRICE_NEXT);
    noFigures(r.quote);
    expect(field(r.offer, "say", "parts")).toEqual(["price list: from ten units, five hundred and fifty shekels each; six more units reach it"]);
  });

  it("volume_prices never: not with the quote; on the explicit ask, yes", async () => {
    await setSettings({ volume_prices: "never" });
    const r = await run({ sensors: 9 });
    expect(field(r.quote, "facts", "volume_price")).toBeUndefined();
    noFigures(r.quote);
    expect(field(r.offer, "say", "parts")).toEqual([TIER_EN]);
    noFigures(r.offer);
  });

  it("Hebrew: the tier in Hebrew words", async () => {
    await setSettings(undefined);
    const r = await run({ sensors: 9, language: "he", reply: (parts) => `${parts.join("; ")}. לשלוח את טופס ההזמנה?` });
    expect(r.tier).toEqual([TIER_HE]);
    expect(field(r.offer, "say", "parts")).toEqual([TIER_HE]);
    noFigures(r.quote);
    noFigures(r.offer);
  });

  it("amounts_said including VAT: 649 (550 + 18%) in words; saying it after the quote is no mismatch", async () => {
    await setSettings({ amounts_said: "including_vat" });
    const r = await run({ sensors: 9, reply: (parts, tier) => `${parts.join("; ")}. And ${tier[0]}. Shall I send the order form?` });
    const incl = "price list: from ten units, six hundred and forty-nine shekels each; one more unit reaches it";
    expect(r.tier).toEqual([incl]);
    expect(field(r.offer, "say", "parts")).toEqual([incl]);
    expect(framing(r.logs)).toEqual(["quote framing: ok (audio)"]);
  });

  it("the after-quote check: the agent saying the tier's price (550) is accepted; another amount is still flagged", async () => {
    await setSettings(undefined);
    const ok = await run({ sensors: 9, reply: (parts, tier) => `${parts.join("; ")}. By the way, ${tier[0]}. Shall I send the order form?` });
    expect(framing(ok.logs)).toEqual(["quote framing: ok (audio)"]);
    const wrong = await run({ sensors: 9, reply: (parts) => `${parts.join("; ")}. From ten units it's five hundred shekels each. Shall I send the order form?` });
    expect(framing(wrong.logs)).toEqual(["quote framing: mismatch (audio)"]);
  });
});
