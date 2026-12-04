/**
 * Sales settings, step 1 (lib/sales-core/settings.ts): a call resolves the version's settings once when it loads and
 * logs them, and nothing else changes. A call on a version whose playbook has no `settings` and one whose `settings`
 * hold only the defaults get byte-identical instructions, session config, opener, notes and tool answers (the price
 * question, unit prices on the second ask, search_catalog, create_quote, check_offer). Polar demo seed, the guarded
 * engine, PGlite and a fake realtime model (tests/helpers/voice-parity.ts): no paid call.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { agentVersions, users, type User } from "@/db/schema";
import { DEFAULT_SALES_SETTINGS } from "@/lib/sales-core";
import { createTestDb, type TestDb } from "../helpers/db";
import { bareLog, liveVersion, parityCall, parityConversation } from "../helpers/voice-parity";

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
  [admin] = await db.insert(users).values({ clerkId: "c_ss", email: "ss@platform.test", role: "super_admin" }).returning();
  const { createDemoAccount } = await import("@/lib/demo/seed");
  const a = await createDemoAccount(db, admin, { name: "Polar Demo", ownerEmail: "owner-ss@platform.test", now: new Date(Date.UTC(2026, 10, 26, 8, 0, 0)) });
  if (!a.ok) throw new Error("refused");
  acc = a.summary.accountId;
  const v = await liveVersion(db, acc);
  versionId = v.id;
  playbook = structuredClone(v.playbook) as unknown as Record<string, unknown>;
  await db.update(agentVersions).set({ voiceSettings: { model: GEMINI } as never }).where(eq(agentVersions.id, versionId));
}, 180_000);
afterAll(async () => t.close());

/** The live version's playbook with `settings` set as given (undefined: no `settings` key at all). */
async function setSettings(settings: unknown) {
  const { settings: _s, ...rest } = playbook;
  void _s;
  const next = settings === undefined ? rest : { ...rest, settings };
  await db.update(agentVersions).set({ playbook: next as never }).where(eq(agentVersions.id, versionId));
}

const noUpdate = { updates: [], next_step: null, objection: null, recommendation_confirmed: null, price_asked: null, asked: null };

/** Ids that differ from one call to the next (sessions, conversations, quotes, offers): masked before comparing. */
const mask = (s: string) => s
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
  .replace(/\bQ-\d+\b/g, "Q-<n>")
  .replace(/\bOF-[0-9a-f]+\b/g, "OF-<id>");

/** One buyer call through the price questions, unit prices, the catalog, a quote and an offer; everything recorded. */
async function run() {
  const conv = await parityConversation(db, acc, admin, { versionId, language: "en", buyer: true });
  const c = await parityCall(db, conv.sessionId, GEMINI, "scripted");
  const answers: Record<string, unknown> = {};
  await c.agentSays("Hi, this is Maya from Polar Demo. How do you check your fridges today?");
  await c.buyerSays("How much is it?");
  answers.priceAsk1 = await c.tool("update_deal_state", { ...noUpdate, price_asked: true });
  await c.agentSays("How many fridges do you have, so I can give you the price?");
  await c.buyerSays("Just tell me the price, how much?");
  answers.priceAsk2 = await c.tool("update_deal_state", { ...noUpdate, price_asked: true });
  answers.search = await c.tool("search_catalog", { query: "sensor" });
  await c.agentSays("Each sensor is five hundred and ninety shekels. How many fridges and sites?");
  await c.buyerSays("Six fridges at two sites, paper logs today.");
  answers.fields = await c.tool("update_deal_state", {
    ...noUpdate, updates: [{ key: "sites", value: "2", provenance: "buyer" }, { key: "fridges", value: "6", provenance: "buyer" }, { key: "current_monitoring", value: "Paper logs", provenance: "buyer" }],
  });
  const q = await c.tool("create_quote", {
    lines: [{ sku: "SNS-200", qty: 6 }, { sku: "GW-10", qty: 2 }], discount_percent: 0, offer: null, sites: 2, remove_auto_added: null, exception: null, headline: "Monitoring", assumed: null,
  });
  answers.quote = q;
  const quote = String(((q?.facts as Record<string, unknown> | undefined)?.quote ?? q?.quote ?? "")).split(" ")[0];
  await c.agentSays("Does that work for you?");
  await c.buyerSays("That's too expensive, we only have 4,000.");
  answers.objection = await c.tool("update_deal_state", { ...noUpdate, objection: { play: "too_expensive", buyer_words: "too expensive, we only have 4,000", step: 1, attempt: false, status: "open" } });
  answers.offer = await c.tool("check_offer", { quote, reason: "smaller_start", lines: [{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }], sites: 1 });
  const conn = c.model.conns[0];
  const out = {
    instructions: String(conn.cfg.instructions),
    cfg: mask(JSON.stringify(conn.cfg)),
    responses: mask(JSON.stringify(conn.responses)),
    notes: mask(JSON.stringify(conn.notes)),
    texts: mask(JSON.stringify(conn.texts)),
    answers: mask(JSON.stringify(answers)),
    raw: answers,
    sent: mask(JSON.stringify(c.sent)),
    logs: c.logs.map(bareLog).map((l) => l.replace(/ in \d+ms/, " in <ms>").replace(/t=\d+/g, "t=<n>")),
    settings: c.engine.salesSettings,
  };
  await c.end();
  return out;
}

describe("sales settings, step 1: resolved and logged, no behaviour change", () => {
  it("no settings and only-default settings: byte-identical instructions and tool answers", async () => {
    await setSettings(undefined);
    const none = await run();
    await setSettings({ ...DEFAULT_SALES_SETTINGS });
    const defaults = await run();

    // The call really ran: a price question, unit prices on the second ask, a quote and an offer were answered.
    expect(none.instructions.length).toBeGreaterThan(1000);
    expect(JSON.stringify(none.raw.priceAsk2)).toMatch(/unit_prices/);
    expect(JSON.stringify(none.raw.quote)).toMatch(/Q-\d+/);
    expect(JSON.stringify(none.raw.offer)).toMatch(/offer/);

    // Resolved once per call, on the loaded call, and logged.
    expect(none.settings).toEqual(DEFAULT_SALES_SETTINGS);
    expect(defaults.settings).toEqual(DEFAULT_SALES_SETTINGS);
    expect(none.logs.filter((l) => l.startsWith("sales settings:"))).toEqual(["sales settings: defaults"]);
    expect(defaults.logs.filter((l) => l.startsWith("sales settings:"))).toEqual(["sales settings: defaults"]);

    // Byte for byte: the instructions, the session config, the opener, notes and texts, every tool answer.
    expect(defaults.instructions).toBe(none.instructions);
    expect(defaults.cfg).toBe(none.cfg);
    expect(defaults.responses).toBe(none.responses);
    expect(defaults.notes).toBe(none.notes);
    expect(defaults.texts).toBe(none.texts);
    expect(defaults.answers).toBe(none.answers);
    expect(defaults.sent).toBe(none.sent);
  });

  it("non-default and invalid settings: resolved and logged (their effect: voice-vat-settings.test.ts), invalid values fall back to the default", async () => {
    await setSettings({ amounts_said: "including_vat", quote_style: "nonsense", unknown_key: "x" });
    const conv = await parityConversation(db, acc, admin, { versionId, language: "en", buyer: true });
    const c = await parityCall(db, conv.sessionId, GEMINI, "scripted");
    expect(c.engine.salesSettings).toEqual({ ...DEFAULT_SALES_SETTINGS, amounts_said: "including_vat" });
    expect(c.logs.map(bareLog).filter((l) => l.startsWith("sales settings:"))).toEqual(["sales settings: amounts_said=including_vat"]);
    await c.end();

    await setSettings("not an object");
    const conv2 = await parityConversation(db, acc, admin, { versionId, language: "en", buyer: true });
    const c2 = await parityCall(db, conv2.sessionId, GEMINI, "scripted");
    expect(c2.engine.salesSettings).toEqual(DEFAULT_SALES_SETTINGS);
    await c2.end();
  });
});
