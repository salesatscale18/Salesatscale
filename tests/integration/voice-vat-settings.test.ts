/**
 * Sales settings, step 3 (lib/sales-core/vat-words.ts): the VAT settings on a VOICE call. Polar demo seed, the guarded
 * engine, PGlite and a fake realtime model (tests/helpers/voice-parity.ts): no paid call.
 * - `amounts_said: including_vat`: the unit prices on the 2nd price ask and the quote's say.parts are the figures
 *   including VAT (3 sensors + hub + installation: 2,680 before VAT, 3,162.40 including; monthly 90 / 106.20), the
 *   generated VAT line is in the instructions, and the quote said as its parts passes the after-quote check.
 * - `mention_vat: always`: the basis part is in the quote's say.parts once, and the unit prices carry it.
 * - No settings: the instructions carry today's line.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { agentVersions, users, type User } from "@/db/schema";
import { vatLine, type VatSettings } from "@/lib/sales-core";
import { createTestDb, type TestDb } from "../helpers/db";
import { bareLog, liveVersion, parityCall, parityConversation } from "../helpers/voice-parity";
import { sayPriceParts } from "../helpers/quote-say";

const GEMINI = "google/gemini-3.8-live";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: User;
let acc: string;
let versionId: string;
let playbook: Record<string, unknown>;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [admin] = await db.insert(users).values({ clerkId: "c_vat", email: "vat@platform.test", role: "super_admin" }).returning();
  const { createDemoAccount } = await import("@/lib/demo/seed");
  const a = await createDemoAccount(db, admin, { name: "Polar Demo", ownerEmail: "owner-vat@platform.test", now: new Date(Date.UTC(2026, 10, 26, 8, 0, 0)) });
  if (!a.ok) throw new Error("refused");
  acc = a.summary.accountId;
  const v = await liveVersion(db, acc);
  versionId = v.id;
  playbook = structuredClone(v.playbook) as unknown as Record<string, unknown>;
  await db.update(agentVersions).set({ voiceSettings: { model: GEMINI } as never }).where(eq(agentVersions.id, versionId));
}, 180_000);
afterAll(async () => t.close());

async function setSettings(settings: Partial<VatSettings> | undefined) {
  const { settings: _s, ...rest } = playbook;
  void _s;
  await db.update(agentVersions).set({ playbook: (settings === undefined ? rest : { ...rest, settings }) as never }).where(eq(agentVersions.id, versionId));
}

const noUpdate = { updates: [], next_step: null, objection: null, recommendation_confirmed: null, price_asked: null, asked: null };
type Answer = Record<string, unknown> | undefined;
const field = (a: Answer, ...path: string[]) => path.reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), a);

/** A call: two price questions (the unit prices on the second), then the quote, said as its parts. */
async function run() {
  const conv = await parityConversation(db, acc, admin, { versionId, language: "en", buyer: true });
  const c = await parityCall(db, conv.sessionId, GEMINI, "scripted");
  await c.agentSays("Hi, this is Maya from Polar Demo. How do you check your fridges today?");
  await c.buyerSays("How much is it?");
  await c.tool("update_deal_state", { ...noUpdate, price_asked: true });
  await c.agentSays("How many fridges do you have, so I can give you the price?");
  await c.buyerSays("Just tell me the price, how much?");
  const ask2 = await c.tool("update_deal_state", { ...noUpdate, price_asked: true });
  await c.agentSays("Each sensor has a price per device. How many fridges and sites?");
  await c.buyerSays("Three fridges at one site, paper logs today.");
  await c.tool("update_deal_state", {
    ...noUpdate, updates: [{ key: "sites", value: "1", provenance: "buyer" }, { key: "fridges", value: "3", provenance: "buyer" }, { key: "current_monitoring", value: "Paper logs", provenance: "buyer" }],
  });
  const quote = await c.tool("create_quote", {
    lines: [{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }], discount_percent: 0, offer: null, sites: 1, remove_auto_added: null, exception: null, headline: "Monitoring", assumed: null,
  });
  // A quote presented by the text (15 Dec 2026): its unit prices and totals (say.unit_prices, say.totals).
  const parts = sayPriceParts(quote as Record<string, unknown>);
  await c.agentSays(`${parts.join("; ")}. Shall I send the order form?`);
  await c.run(3_000);
  const out = { instructions: String(c.model.conns[0].cfg.instructions), ask2, quote, parts, logs: c.logs.map(bareLog) };
  await c.end();
  return out;
}

const framing = (logs: string[]) => logs.filter((l) => l.startsWith("quote framing:"));

describe("sales settings, step 3: the VAT settings on a voice call", () => {
  it("no settings: today's VAT line, amounts before VAT", async () => {
    await setSettings(undefined);
    const r = await run();
    expect(r.instructions).toContain(vatLine());
    expect(r.parts).toContain("the one-time total: two thousand six hundred and eighty shekels");
    expect(r.parts).toContain("the monthly total: ninety shekels a month");
    expect(r.parts.join(" ")).not.toMatch(/VAT/);
    expect(framing(r.logs)).toEqual(["quote framing: ok (audio)"]);
  });

  it("amounts_said including_vat: unit prices and the quote's parts including VAT, the before-VAT totals as facts; no figure mismatch", async () => {
    await setSettings({ amounts_said: "including_vat" });
    const r = await run();
    const s: VatSettings = { amounts_said: "including_vat", mention_vat: "only_if_asked" };
    expect(r.instructions).toContain(vatLine(s));
    expect(r.instructions).not.toContain(vatLine());
    // The unit prices on the 2nd price ask: 590 + 18% = 696.20; 90 a month + 18% = 106.20.
    const units = field(r.ask2, "facts", "price_question", "unit_prices") as { items: { item: string; price?: string; fee?: string }[]; vat: string; say_basis?: string };
    expect(JSON.stringify(units.items)).toContain("six hundred and ninety-six shekels and twenty agorot");
    expect(JSON.stringify(units.items)).toContain("one hundred and six shekels and twenty agorot a month");
    expect(JSON.stringify(units.items)).not.toMatch(/five hundred and ninety shekels/);
    expect(units.vat).toMatch(/^the prices above include VAT 18%\./);
    expect(units.say_basis).toBeUndefined();
    // The quote's parts: 3,162.40 one time and 106.20 a month, said in whole shekels.
    expect(r.parts).toContain("the one-time total: three thousand one hundred and sixty-two shekels");
    expect(r.parts).toContain("the monthly total: one hundred and six shekels a month");
    expect(r.parts[0]).toBe("each wireless fridge sensor: six hundred and ninety-six shekels");
    expect(r.parts.join(" ")).not.toMatch(/VAT|two thousand six hundred and eighty/);
    expect(field(r.quote, "facts", "vat")).toMatchObject({
      amounts_said: "including VAT", one_time_total_before_vat: "two thousand six hundred and eighty shekels", monthly_total_before_vat: "ninety shekels a month",
    });
    expect(field(r.quote, "facts", "lines_basis")).toBe("item prices and totals include VAT");
    // The after-quote check: the quote said as its parts is right, no mismatch flagged.
    expect(framing(r.logs)).toEqual(["quote framing: ok (audio)"]);
  });

  it("mention_vat always: the basis part once in the quote's parts, and with the unit prices", async () => {
    await setSettings({ mention_vat: "always" });
    const r = await run();
    expect(r.instructions).toContain(vatLine({ amounts_said: "before_vat", mention_vat: "always" }));
    expect(r.parts.filter((p) => /VAT/.test(p))).toEqual(["these prices are before VAT"]);
    expect(r.parts).toContain("the one-time total: two thousand six hundred and eighty shekels");
    expect(field(r.ask2, "facts", "price_question", "unit_prices", "say_basis")).toBe("these prices are before VAT");
    expect(framing(r.logs)).toEqual(["quote framing: ok (audio)"]);

    await setSettings({ amounts_said: "including_vat", mention_vat: "always" });
    const both = await run();
    expect(both.parts.filter((p) => /VAT/.test(p))).toEqual(["these prices include VAT"]);
    expect(both.parts).toContain("the one-time total: three thousand one hundred and sixty-two shekels");
    expect(field(both.ask2, "facts", "price_question", "unit_prices", "say_basis")).toBe("these prices include VAT");
    expect(framing(both.logs)).toEqual(["quote framing: ok (audio)"]);
  });
});
