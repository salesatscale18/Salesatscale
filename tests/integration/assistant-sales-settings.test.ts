/**
 * The AI helper and the sales settings (lib/sales-core/settings.ts): read_settings("playbook") returns the settings in
 * effect (SALES_SETTINGS_IN_EFFECT, the list Playbook › How a deal closes › Prices and quote shows), propose_change
 * {"kind": "setting"} makes a card with the option labels before → after, Confirm saves the DRAFT through
 * saveDraftSalesSettings with only that key changed, money settings are confirmed one by one, settings not in effect
 * are refused, explain covers them and "Missing in settings" never lists them. Scripted model only: no paid call.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentVersions, assistantMessages, accountMembers, sellerAccounts, users, type User } from "@/db/schema";
import { and, eq } from "drizzle-orm";
import { parseCreateAccount } from "@/lib/accounts/rules";
import { createAccount } from "@/lib/accounts/service";
import { ScriptedLlm, type Block } from "@/lib/agent/llm";
import { ensureDraftVersion, listVersions, publishDraftVersion, saveDraftPlaybook } from "@/lib/agent/service";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { saveDraftSalesSettings } from "@/lib/agent/playbook-save";
import { SALES_SETTINGS_IN_EFFECT } from "@/lib/agent/sales-settings";
import { SALES_SETTINGS, salesSettingDef } from "@/lib/sales-core";
import { confirmChange, confirmChanges, proposeChange } from "@/lib/assistant/changes";
import { changeCard, openConversation, runAssistantTurn } from "@/lib/assistant/service";
import { runAssistantTool } from "@/lib/assistant/tools";
import { missingSettings } from "@/lib/assistant/missing";
import type { TurnEvent } from "@/lib/assistant/types";
import { createTestDb, type TestDb } from "../helpers/db";

type Rec = Record<string, unknown>;
const withoutSettings = (p: object) => { const { settings: _s, ...rest } = p as Rec; void _s; return rest; };
/** A valid sales setting that is not in effect (not shown in Prices and quote), whatever the list holds today. */
const notInEffect = SALES_SETTINGS.find((s) => !(SALES_SETTINGS_IN_EFFECT as readonly string[]).includes(s.key))!;
const otherValue = (key: string) => salesSettingDef(key)!.options.find((o) => o.value !== salesSettingDef(key)!.default)!.value;

describe("AI helper: sales settings", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let admin: User, owner: User;
  let acc: string;
  const owns = () => ({ role: "seller_admin" as const, actingAs: false, user: { id: owner.id } });

  async function talk(...words: string[]) {
    const conv = await openConversation(db, acc, owner.id, "all", { fresh: true });
    for (const w of words) await db.insert(assistantMessages).values({ accountId: acc, conversationId: conv.id, role: "user", content: w });
    return conv.id;
  }
  const read = async (conv: string) => JSON.parse((await runAssistantTool(db, { accountId: acc, conversationId: conv }, "read_settings", { area: "playbook" })).content) as Rec;
  const draft = async () => (await listVersions(db, acc)).find((v) => v.status === "draft") ?? null;
  const live = async () => (await listVersions(db, acc)).find((v) => v.status === "live")!;

  beforeAll(async () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    t = await createTestDb();
    db = t.db;
    [admin, owner] = await db.insert(users).values([
      { clerkId: "a-ss", email: "admin@ss.test", role: "super_admin" },
      { clerkId: "o-ss", email: "owner@ss.test" },
    ]).returning();
    const p = parseCreateAccount({ tradeName: "Polar", market: "IL", languages: ["en", "he"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: "o@ss-polar.test" });
    if (!p.ok) throw new Error();
    acc = (await createAccount(db, { userId: admin.id, actingAs: false }, p.value)).account.id;
    await db.insert(accountMembers).values({ accountId: acc, userId: owner.id, isOwner: true });
    // A live version holding a stored setting that is not in effect: it must survive every change the helper makes.
    await saveDraftPlaybook(db, acc, { ...defaultPlaybook("Polar", 1000), tone: "Warm and short." });
    expect(await saveDraftSalesSettings(db, acc, { [notInEffect.key]: otherValue(notInEffect.key) })).toEqual({ ok: true });
    await publishDraftVersion(db, { userId: admin.id, actingAs: false }, acc);
    // Publishing leaves a fresh draft copy; remove it so the helper starts from the live version alone.
    await db.delete(agentVersions).where(and(eq(agentVersions.accountId, acc), eq(agentVersions.status, "draft")));
  }, 120_000);
  afterAll(async () => t?.close());

  it("read_settings: the settings in effect with current value, default and options (live version when there is no draft)", async () => {
    const conv = await talk();
    expect(await draft()).toBeNull();
    const r = await read(conv);
    expect(r.shown).toBe("live");
    const s = r.salesSettings as { key: string; title: string; current: string; default: string; money: boolean; options: Rec[] }[];
    expect(s.map((x) => x.key)).toEqual([...SALES_SETTINGS_IN_EFFECT]);
    for (const x of s) {
      const def = salesSettingDef(x.key)!;
      expect(x).toEqual({ key: def.key, title: def.title, current: def.default, default: def.default, money: def.money, options: def.options.map((o) => ({ ...o })) });
    }
    expect(JSON.stringify(s)).not.toContain(notInEffect.key);
  });

  it("propose → confirm: the card shows option labels before → after and links to How a deal closes; Confirm saves the draft only", async () => {
    const conv = await talk("Say every amount including VAT");
    const r = await proposeChange(db, acc, conv, {
      area: "playbook", summary: "Amounts said: including VAT",
      change: { kind: "setting", key: "amounts_said", value: "including_vat" }, evidence: { from: "owner", quote: "Say every amount including VAT" },
    });
    if (!r.ok) throw new Error(r.error);
    expect(r.change).toMatchObject({ status: "proposed", risk: "money", targetRef: "playbook:setting:amounts_said", before: { "Amounts the agent says": "Before VAT" }, after: { "Amounts the agent says": "Including VAT" } });
    const card = changeCard(r.change, "polar");
    expect(card.formHref).toBe("/app/polar/setup/playbook/close");
    expect(card.publishHref).toBe("/app/polar/setup/test-lab");
    // Nothing saved yet: no draft was made.
    expect(await draft()).toBeNull();

    const liveBefore = await live();
    expect((await confirmChange(db, owns(), acc, r.change.id)).ok).toBe(true);
    const d = (await draft())!;
    // Only that key changed; the stored setting not in effect stays; the rest of the playbook is the live one.
    expect((d.playbook as Rec).settings).toEqual({ [notInEffect.key]: otherValue(notInEffect.key), amounts_said: "including_vat" });
    expect(withoutSettings(d.playbook)).toEqual(withoutSettings(liveBefore.playbook));
    // The live version is untouched.
    expect((await live()).playbook).toEqual(liveBefore.playbook);

    // read_settings now reads the draft.
    const after = await read(conv);
    expect(after.shown).toBe("draft");
    expect((after.salesSettings as { key: string; current: string }[]).find((x) => x.key === "amounts_said")?.current).toBe("including_vat");
  });

  it("a second change keeps the first; back to the default removes the key; the rest of the draft is kept", async () => {
    const conv = await talk("Always mention VAT", "Go back to amounts before VAT");
    await saveDraftPlaybook(db, acc, { ...(await ensureDraftVersion(db, acc)).playbook, goal: "Book a site visit." });
    const m = await proposeChange(db, acc, conv, { area: "playbook", change: { kind: "setting", key: "mention_vat", value: "always" }, evidence: { from: "owner", quote: "Always mention VAT" } });
    if (!m.ok) throw new Error(m.error);
    expect(m.change.before).toEqual({ "Mention VAT": "Only if the buyer asks" });
    expect((await confirmChange(db, owns(), acc, m.change.id)).ok).toBe(true);
    let d = (await draft())!;
    expect((d.playbook as Rec).settings).toEqual({ [notInEffect.key]: otherValue(notInEffect.key), amounts_said: "including_vat", mention_vat: "always" });
    expect(d.playbook.goal).toBe("Book a site visit.");

    const b = await proposeChange(db, acc, conv, { area: "playbook", change: { kind: "setting", key: "amounts_said", value: "before_vat" }, evidence: { from: "owner", quote: "Go back to amounts before VAT" } });
    if (!b.ok) throw new Error(b.error);
    expect((await confirmChange(db, owns(), acc, b.change.id)).ok).toBe(true);
    d = (await draft())!;
    expect((d.playbook as Rec).settings).toEqual({ [notInEffect.key]: otherValue(notInEffect.key), mention_vat: "always" });
    expect(d.playbook.goal).toBe("Book a site visit.");
    expect(d.playbook.tone).toBe("Warm and short.");
  });

  it("refuses settings not in effect, unknown settings and unknown options; the current value is no change", async () => {
    const conv = await talk("change it");
    const notYet = await proposeChange(db, acc, conv, { area: "playbook", change: { kind: "setting", key: notInEffect.key, value: notInEffect.default }, evidence: { from: "owner", quote: "change it" } });
    expect(notYet).toEqual({ ok: false, error: `"${notInEffect.title}" is not available yet: it cannot be changed.` });
    const unknown = await proposeChange(db, acc, conv, { area: "playbook", change: { kind: "setting", key: "toString", value: "x" } });
    expect(unknown).toMatchObject({ ok: false, error: expect.stringContaining("Unknown sales setting") });
    const bad = await proposeChange(db, acc, conv, { area: "playbook", change: { kind: "setting", key: "volume_prices", value: "sometimes" } });
    expect(bad).toEqual({ ok: false, error: '"Volume prices" is one of: never (Never), when_relevant (When relevant), always (Always).' });
    const same = await proposeChange(db, acc, conv, { area: "playbook", change: { kind: "setting", key: "mention_vat", value: "always" }, evidence: { from: "owner", quote: "change it" } });
    expect(same).toMatchObject({ ok: false, error: expect.stringContaining("already the current value") });
  });

  it("money settings: the owner's words are needed, and they are confirmed one by one (no Confirm all)", async () => {
    const conv = await talk("Volume prices always, and VAT only if asked");
    const noEvidence = await proposeChange(db, acc, conv, { area: "playbook", change: { kind: "setting", key: "volume_prices", value: "always" } });
    expect(noEvidence).toMatchObject({ ok: false, error: expect.stringContaining("need evidence") });
    const q = { from: "owner", quote: "Volume prices always, and VAT only if asked" };
    const v = await proposeChange(db, acc, conv, { area: "playbook", change: { kind: "setting", key: "volume_prices", value: "always" }, evidence: q });
    const m = await proposeChange(db, acc, conv, { area: "playbook", change: { kind: "setting", key: "mention_vat", value: "only_if_asked" }, evidence: q });
    if (!v.ok || !m.ok) throw new Error("not proposed");
    expect([v.change.risk, m.change.risk]).toEqual(["money", "money"]);
    expect(await confirmChanges(db, owns(), acc, [v.change.id, m.change.id])).toMatchObject({ ok: false, reason: "one_by_one" });
    const settings = async () => ((await draft())!.playbook as Rec).settings as Rec;
    expect((await settings()).volume_prices).toBeUndefined();
    expect((await confirmChange(db, owns(), acc, v.change.id)).ok).toBe(true);
    expect((await confirmChange(db, owns(), acc, m.change.id)).ok).toBe(true);
    expect(await settings()).toEqual({ [notInEffect.key]: otherValue(notInEffect.key), volume_prices: "always" });
  });

  it("a setting changed on the page since the proposal → superseded, nothing saved", async () => {
    const conv = await talk("Never give volume prices");
    const r = await proposeChange(db, acc, conv, { area: "playbook", change: { kind: "setting", key: "volume_prices", value: "never" }, evidence: { from: "owner", quote: "Never give volume prices" } });
    if (!r.ok) throw new Error(r.error);
    const stored = ((await draft())!.playbook as Rec).settings as Rec;
    expect(await saveDraftSalesSettings(db, acc, { ...stored, volume_prices: "when_relevant" })).toEqual({ ok: true });
    expect(await confirmChange(db, owns(), acc, r.change.id)).toMatchObject({ ok: false, reason: "stale" });
    expect((((await draft())!.playbook as Rec).settings as Rec).volume_prices).toBe("when_relevant");
  });

  it("unit_prices_when is in effect: in the list's order, proposed and saved like the others", async () => {
    expect([...SALES_SETTINGS_IN_EFFECT]).toEqual(["amounts_said", "mention_vat", "unit_prices_when", "volume_prices"]);
    const conv = await talk("Give unit prices up front");
    const r = await proposeChange(db, acc, conv, { area: "playbook", change: { kind: "setting", key: "unit_prices_when", value: "up_front" }, evidence: { from: "owner", quote: "Give unit prices up front" } });
    if (!r.ok) throw new Error(r.error);
    expect(r.change).toMatchObject({ risk: "money", before: { "When unit prices are given before a quote": "When asked again" }, after: { "When unit prices are given before a quote": "Up front" } });
    const before = ((await draft())!.playbook as Rec).settings as Rec;
    expect((await confirmChange(db, owns(), acc, r.change.id)).ok).toBe(true);
    expect(((await draft())!.playbook as Rec).settings).toEqual({ ...before, unit_prices_when: "up_front" });
  });

  it("explain covers the settings from their definitions; Missing in settings never lists them", async () => {
    const conv = await talk();
    const text = (await runAssistantTool(db, { accountId: acc, conversationId: conv }, "explain", { area: "playbook" })).content;
    expect(text).toContain("Prices and quote");
    for (const key of SALES_SETTINGS_IN_EFFECT) {
      const def = salesSettingDef(key)!;
      expect(text).toContain(def.title);
      for (const o of def.options) expect(text).toContain(`${o.label}${o.value === def.default ? " (default)" : ""}: ${o.description}`);
    }
    expect(text).not.toContain(notInEffect.title);
    const [account] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, acc));
    const missing = await missingSettings(db, account, 50);
    const all = JSON.stringify(missing);
    for (const def of SALES_SETTINGS) expect(all).not.toContain(def.title);
    expect(all).not.toMatch(/VAT|volume/i);
  });

  it("a turn with the scripted model: read, then one setting card", async () => {
    const conv = await talk();
    const llm = new ScriptedLlm([
      () => ({ content: [{ type: "tool_use", id: "r1", name: "read_settings", input: { area: "playbook" } }] as Block[] }),
      (req) => {
        expect(JSON.stringify(req.messages.at(-1))).toContain("salesSettings");
        return { content: [{ type: "tool_use", id: "p1", name: "propose_change", input: {
          area: "playbook", summary: "Amounts said: including VAT", change: { kind: "setting", key: "amounts_said", value: "including_vat" },
          evidence: { from: "owner", quote: "say amounts including VAT" },
        } }] };
      },
      () => ({ content: [{ type: "text", text: "I made one card." }] }),
    ]);
    const events: TurnEvent[] = [];
    const r = await runAssistantTurn(db, { accountId: acc, conversationId: conv, text: "say amounts including VAT", llm, onEvent: (e) => events.push(e), card: (c) => ({ id: c.id } as never) });
    expect(r).toMatchObject({ ok: true });
    expect(events.filter((e) => e.type === "change")).toHaveLength(1);
    expect(events.at(-1)?.type).toBe("done");
  });
});
