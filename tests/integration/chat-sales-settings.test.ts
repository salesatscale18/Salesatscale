/**
 * Sales settings, step 1 (plan "sales settings"): the playbook's `settings` object survives every save path and travels
 * with versions (Save version, Start from this version), Compare counts a change, and the V2 chat turn resolves the
 * settings once per turn: absent = every default (output unchanged; the chat benchmark holds the byte-for-byte proof),
 * and `volume_prices` steers the unit prices of a price question. ScriptedLlm only: no paid call.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { agentVersions, users, type AgentVersion } from "@/db/schema";
import { ensureDraftVersion, saveDraftPlaybook, saveVersion, startFromVersion } from "@/lib/agent/service";
import { saveDraftSalesSettings, savePlaybookChange, savePlaybookForm, savePlayForm } from "@/lib/agent/playbook-save";
import { countChanges } from "@/lib/agent/version-compare";
import { salesSettingsOf } from "@/lib/agent/sales-settings";
import { DEFAULT_SALES_SETTINGS } from "@/lib/sales-core";
import { createTestDb, type TestDb } from "../helpers/db";
import { deal, say, use } from "../helpers/agent-lean";
import { runChatBenchmark, seedChatBenchAccount, type ChatBenchScenario } from "../helpers/chat-benchmark";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let userId: string;
const actor = () => ({ userId, actingAs: false });

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  const [u] = await db.insert(users).values({ clerkId: "c_sales_settings", email: "sales-settings@platform.test", role: "super_admin" }).returning();
  userId = u.id;
}, 60_000);
afterAll(async () => t?.close());

const stored = (v: { playbook: unknown }) => (v.playbook as { settings?: unknown }).settings;
const draftOf = (acc: string) => ensureDraftVersion(db, acc);

describe("sales settings on the playbook: saves and versions", () => {
  let acc: string;
  beforeAll(async () => {
    acc = await seedChatBenchAccount(db, userId, "Settingsave");
  });

  it("saveDraftSalesSettings checks first, stores only the keys set, and {} removes them", async () => {
    expect(await saveDraftSalesSettings(db, acc, { volume_prices: "sometimes" })).toEqual({ ok: false, errors: { "settings.volume_prices": expect.stringMatching(/^Must be one of/) } });
    expect(await saveDraftSalesSettings(db, acc, { nope: "x" })).toEqual({ ok: false, errors: { "settings.nope": "Unknown setting." } });
    expect(stored(await draftOf(acc))).toBeUndefined();
    expect(await saveDraftSalesSettings(db, acc, { volume_prices: "always" })).toEqual({ ok: true });
    expect(stored(await draftOf(acc))).toEqual({ volume_prices: "always" });
    expect(await saveDraftSalesSettings(db, acc, {})).toEqual({ ok: true });
    expect("settings" in (await draftOf(acc)).playbook).toBe(false);
  });

  it("every playbook save path keeps a stored settings object: the editor's form, a row change, a play, a whole write", async () => {
    const settings = { volume_prices: "never", callback_when_stuck: "off" };
    expect(await saveDraftSalesSettings(db, acc, settings)).toEqual({ ok: true });
    const pb = (await draftOf(acc)).playbook;
    const form: [string, string][] = [
      ["agentName", pb.agentName], ["goal", pb.goal], ["tone", "Warm and short."], ["maxDiscount", "7"],
      ["offerMeetingWhen", pb.offerMeetingWhen], ["handOffWhen", pb.handOffWhen], ["orderForm", "on"],
      ...pb.fields.flatMap((f, i) => [[`field.${i}.key`, f.key], [`field.${i}.label`, f.label], [`field.${i}.stage`, f.stage]] as [string, string][]),
    ];
    expect(await savePlaybookForm(db, acc, form)).toEqual({ ok: true });
    expect(stored(await draftOf(acc))).toEqual(settings);
    expect((await draftOf(acc)).playbook.tone).toBe("Warm and short.");

    expect(await savePlaybookChange(db, acc, { kind: "set", values: { tone: "Friendly." } })).toEqual({ ok: true });
    expect(stored(await draftOf(acc))).toEqual(settings);

    expect(await savePlayForm(db, acc, "competitor", [["play.competitor.fact.0.text", "We log every 5 minutes."]])).toEqual({ ok: true });
    expect(stored(await draftOf(acc))).toEqual(settings);

    // A writer that copies the whole playbook (the knowledge pipeline, the demo seed) keeps it too.
    const now = (await draftOf(acc)).playbook;
    await saveDraftPlaybook(db, acc, { ...now, maxDiscountBp: 500 });
    expect(stored(await draftOf(acc))).toEqual(settings);
  });

  it("Save version keeps them on the saved version and its new draft; Start from this version brings them back", async () => {
    const saved = await saveVersion(db, actor(), acc, "Settings A");
    expect(saved).not.toBeNull();
    const [row] = await db.select().from(agentVersions).where(and(eq(agentVersions.id, saved!.versionId), eq(agentVersions.accountId, acc)));
    expect(stored(row)).toEqual({ volume_prices: "never", callback_when_stuck: "off" });
    expect(stored(await draftOf(acc))).toEqual({ volume_prices: "never", callback_when_stuck: "off" });

    // Change the draft, then start again from the saved version: its settings come back.
    expect(await saveDraftSalesSettings(db, acc, { volume_prices: "always" })).toEqual({ ok: true });
    expect(await startFromVersion(db, actor(), acc, saved!.versionId)).not.toBeNull();
    expect(stored(await draftOf(acc))).toEqual({ volume_prices: "never", callback_when_stuck: "off" });
  });

  it("Compare counts a settings change between two versions; the same settings count none", async () => {
    const [saved] = await db.select().from(agentVersions).where(and(eq(agentVersions.accountId, acc), eq(agentVersions.status, "retired")));
    const draft = await draftOf(acc);
    expect(countChanges(saved as AgentVersion, draft, false)).toBe(0);
    expect(await saveDraftSalesSettings(db, acc, { volume_prices: "always" })).toEqual({ ok: true });
    expect(countChanges(saved as AgentVersion, await draftOf(acc), false)).toBe(2); // volume_prices, and callback back to its default
  });
});

/** Price asked twice with 12 fridges (a volume price from 10 and from 50): the second save gives the unit prices. */
const VOLUME: ChatBenchScenario = {
  id: "volume",
  title: "Volume prices on a price question",
  turns: [
    {
      buyer: "We have 12 fridges. How much would that cost?",
      rounds: [
        () => ({ content: [use("v-1a", "update_deal_state", deal(true, { price_asked: true, asked: ["business_type", "sites"] }))] }),
        () => ({ content: [say("Happy to give you the price. What kind of business is it, and how many sites?")] }),
      ],
    },
    {
      buyer: "Please just give me the price first.",
      rounds: [
        () => ({ content: [use("v-2a", "update_deal_state", deal(true, { price_asked: true }))] }),
        () => ({ content: [say("A fridge sensor is ₪500.00 each. What kind of business is it?")] }),
      ],
    },
  ],
};

describe("the V2 chat turn reads the version's settings", () => {
  let acc: string;
  beforeAll(async () => {
    acc = await seedChatBenchAccount(db, userId, "Settingschat");
  });

  const sensorVolume = async () => {
    const run = await runChatBenchmark(db, acc, userId, VOLUME);
    const q = run.record.turns[1].results[0].result as { price_question: { unit_prices: { items: { item: string; volume?: string[] }[] } } };
    return { run, volume: q.price_question.unit_prices.items.find((x) => x.item === "fridge sensor")!.volume ?? null };
  };

  it("absent: every default (when_relevant), and the defaults stored explicitly give the same chat, byte for byte", async () => {
    expect(salesSettingsOf((await draftOf(acc)).playbook)).toEqual(DEFAULT_SALES_SETTINGS);
    const absent = await sensorVolume();
    expect(absent.volume).toEqual(["from 10: ₪450.00"]);
    expect(await saveDraftSalesSettings(db, acc, { ...DEFAULT_SALES_SETTINGS })).toEqual({ ok: true });
    const explicit = await sensorVolume();
    expect(explicit.run.record).toEqual(absent.run.record);
  });

  it("never: no volume prices with the unit prices", async () => {
    expect(await saveDraftSalesSettings(db, acc, { volume_prices: "never" })).toEqual({ ok: true });
    expect((await sensorVolume()).volume).toBeNull();
  });

  it("always: every volume price, also the one the quantity does not reach", async () => {
    expect(await saveDraftSalesSettings(db, acc, { volume_prices: "always" })).toEqual({ ok: true });
    expect((await sensorVolume()).volume).toEqual(["from 10: ₪450.00", "from 50: ₪400.00"]);
  });
});
