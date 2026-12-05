/**
 * Sales settings, plan step 5: `volume_prices` on a VOICE call (lean test call). Polar demo seed (the fridge sensor
 * has a volume price from ten), the guarded engine, PGlite and a fake realtime model (tests/helpers/voice-parity.ts):
 * no paid call. The unit prices of the second price question, with the sites still missing:
 * - the default (when_relevant), no quantity known: no volume price;
 * - the default, "we have 9 fridges" known (saved as the deal's fridges): the tier from ten;
 * - the default, the buyer asks for a discount: the tier;
 * - `always`: the tier with no quantity known (the call's output before step 5);
 * - `never`: no tier, even with nine fridges known; the tier when the buyer asks about bulk prices.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { agentVersions, users, type User } from "@/db/schema";
import type { SalesSettingsInput } from "@/lib/sales-core";
import { createTestDb, type TestDb } from "../helpers/db";
import { liveVersion, parityCall, parityConversation } from "../helpers/voice-parity";

const GEMINI = "google/gemini-3.8-live";
const TIER = "from ten: five hundred and fifty shekels";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: User;
let acc: string;
let versionId: string;
let playbook: Record<string, unknown>;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [admin] = await db.insert(users).values({ clerkId: "c_volume", email: "volume@platform.test", role: "super_admin" }).returning();
  const { createDemoAccount } = await import("@/lib/demo/seed");
  const a = await createDemoAccount(db, admin, { name: "Polar Demo", ownerEmail: "owner-volume@platform.test", now: new Date(Date.UTC(2026, 10, 26, 8, 0, 0)) });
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
type UnitLine = { item: string; price?: string; volume?: string[] };

/** Two price questions (the second with `second`, and with nine fridges saved first when `fridges`): the second's unit prices. */
async function unitPrices(o: { fridges?: boolean; fridgesSaid?: string; second?: string } = {}): Promise<UnitLine[]> {
  const conv = await parityConversation(db, acc, admin, { versionId, language: "en", buyer: false });
  const c = await parityCall(db, conv.sessionId, GEMINI, "scripted");
  await c.agentSays("Hi, this is Maya from Polar Demo. How do you check your fridges today?");
  await c.buyerSays("How much is it?");
  await c.tool("update_deal_state", { ...noUpdate, price_asked: true });
  await c.agentSays("The exact price comes with the quote. How many fridges and sites do you have?");
  if (o.fridges) {
    await c.buyerSays(o.fridgesSaid ?? "We have 9 fridges.");
    await c.tool("update_deal_state", { ...noUpdate, updates: [{ key: "fridges", value: "9", provenance: "buyer" }] });
    await c.agentSays("Thanks. And how many sites?");
  }
  await c.buyerSays(o.second ?? "Just tell me the price, how much?");
  const r = await c.tool("update_deal_state", { ...noUpdate, price_asked: true });
  await c.end();
  const units = (r as { facts?: { price_question?: { unit_prices?: { items: UnitLine[] } } } })?.facts?.price_question?.unit_prices;
  if (!units) throw new Error(`no unit prices: ${JSON.stringify(r)}`);
  return units.items;
}

const sensor = (items: UnitLine[]) => items.find((i) => i.item === "wireless fridge sensor")!;

describe("sales settings, step 5: volume_prices on a voice call", () => {
  it("the default (no settings), no quantity known: no volume price; the unit price as before", async () => {
    await setSettings(undefined);
    const items = await unitPrices();
    expect(sensor(items)).toEqual({ item: "wireless fridge sensor", per: "device", price: "five hundred and ninety shekels" });
    expect(items.some((i) => i.volume)).toBe(false);
  });

  it("the default with nine fridges known: the tier from ten, in today's wording", async () => {
    await setSettings(undefined);
    expect(sensor(await unitPrices({ fridges: true })).volume).toEqual([TIER]);
    // Said in words (no digit to read): the deal state's count decides.
    expect(sensor(await unitPrices({ fridges: true, fridgesSaid: "We have nine fridges." })).volume).toEqual([TIER]);
  });

  it("the default, the buyer asks for a discount: the tier", async () => {
    await setSettings({ volume_prices: "when_relevant" });
    expect(sensor(await unitPrices({ second: "Can you give me a discount? How much is it?" })).volume).toEqual([TIER]);
  });

  it("always: the tier with no quantity known", async () => {
    await setSettings({ volume_prices: "always" });
    expect(sensor(await unitPrices()).volume).toEqual([TIER]);
  });

  it("never: no tier, even with nine fridges known; the tier when the buyer asks about bulk prices", async () => {
    await setSettings({ volume_prices: "never" });
    expect(sensor(await unitPrices()).volume).toBeUndefined();
    expect(sensor(await unitPrices({ fridges: true })).volume).toBeUndefined();
    expect(sensor(await unitPrices({ second: "Is there a bulk price? How much is it?" })).volume).toEqual([TIER]);
  });
});
