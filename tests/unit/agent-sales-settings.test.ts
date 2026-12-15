/**
 * Sales settings on the playbook (plan "sales settings", step 1): the stored `settings` object is checked with
 * lib/sales-core validateSalesSettings, only explicitly set keys are stored, Compare names a change by the setting's
 * title and option labels, and chat's volume prices follow `volume_prices`. Pure; no database.
 */
import { describe, expect, it } from "vitest";
import type { Playbook } from "@/db/schema";
import { defaultPlaybook, parsePlaybookRows, type PlaybookRowsInput } from "@/lib/agent/playbook";
import {
  AGENT_SETTINGS, keptSettingTexts, mergePricesQuoteSettings, mergeSalesSettings, ownTextSettingTitles, parsePlaybookSettings, parsePlaybookSettingTexts, salesSettingsOf,
  salesSettingsWithTextsOf, settingTextsOf, withPlaybookSettings, withPlaybookSettingTexts,
} from "@/lib/agent/sales-settings";
import { chatVolumeQty, unitPricesOf, volumeTierFilter } from "@/lib/agent/v2/price-ask";
import { chatVolumeOf } from "@/lib/agent/v2/turn";
import { volumeShownOf } from "@/lib/agent/v2/vat-view";
import { diffVersions } from "@/lib/agent/version-diff";
import { DEFAULT_SALES_SETTINGS } from "@/lib/sales-core";

const rows = (over: Partial<PlaybookRowsInput> = {}): PlaybookRowsInput => ({
  agentName: "Maya", goal: "Sell sensors.", tone: "Short.", outcomes: { orderForm: true, bankTransfer: false, meeting: false },
  fields: [], objections: [], maxDiscount: "5", offerMeetingWhen: "", handOffWhen: "", neverDo: [], ...over,
});

describe("playbook settings: validation", () => {
  it("good keys are stored as sent; absent, null and {} store nothing", () => {
    const errors: Record<string, string> = {};
    expect(parsePlaybookSettings({ volume_prices: "always", callback_when_stuck: "off" }, errors)).toEqual({ volume_prices: "always", callback_when_stuck: "off" });
    expect(parsePlaybookSettings(undefined, errors)).toBeUndefined();
    expect(parsePlaybookSettings(null, errors)).toBeUndefined();
    expect(parsePlaybookSettings({}, errors)).toBeUndefined();
    expect(errors).toEqual({});
  });

  it("a bad value, an unknown key and a non-object are refused, keyed settings.<key>", () => {
    const errors: Record<string, string> = {};
    expect(parsePlaybookSettings({ volume_prices: "sometimes", tone_of_voice: "warm", amounts_said: "before_vat" }, errors)).toBeUndefined();
    expect(errors["settings.volume_prices"]).toMatch(/^Must be one of: never, when_relevant, always\.$/);
    expect(errors["settings.tone_of_voice"]).toBe("Unknown setting.");
    expect(errors["settings.amounts_said"]).toBeUndefined();
    const whole: Record<string, string> = {};
    parsePlaybookSettings(["always"], whole);
    expect(whole).toEqual({ settings: "Settings must be an object." });
  });

  it("parsePlaybookRows: settings sent are checked and stored; not sent, the key is absent", () => {
    const ok = parsePlaybookRows(rows({ settings: { quote_style: "totals_only" } }));
    expect(ok.ok && ok.value.settings).toEqual({ quote_style: "totals_only" });
    const none = parsePlaybookRows(rows());
    expect(none.ok && "settings" in none.value).toBe(false);
    const empty = parsePlaybookRows(rows({ settings: {} }));
    expect(empty.ok && "settings" in empty.value).toBe(false);
    const bad = parsePlaybookRows(rows({ settings: { quote_style: "poem" } }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(Object.keys(bad.errors)).toEqual(["settings.quote_style"]);
  });

  it("withPlaybookSettings sets or removes the key; salesSettingsOf resolves (absent: every default)", () => {
    const pb = defaultPlaybook("Polar", 500);
    expect(salesSettingsOf(pb)).toEqual(DEFAULT_SALES_SETTINGS);
    expect(salesSettingsOf(null)).toEqual(DEFAULT_SALES_SETTINGS);
    const set = withPlaybookSettings(pb, { volume_prices: "never" });
    expect((set as { settings?: unknown }).settings).toEqual({ volume_prices: "never" });
    expect(salesSettingsOf(set)).toEqual({ ...DEFAULT_SALES_SETTINGS, volume_prices: "never" });
    expect("settings" in withPlaybookSettings(set, undefined)).toBe(false);
    expect("settings" in withPlaybookSettings(set, {})).toBe(false);
    // A stored invalid value reads as its default (never throws).
    expect(salesSettingsOf({ settings: { volume_prices: 7, mention_vat: "always" } })).toEqual({ ...DEFAULT_SALES_SETTINGS, mention_vat: "always" });
  });
});

describe("playbook settings: Compare", () => {
  const version = (playbook: Playbook) => ({ playbook, model: "m", effort: "medium", voiceSettings: null });
  const diff = (a: Playbook, b: Playbook) => diffVersions(version(a), version(b), { platformDetails: false, voiceModel: { before: "x", after: "x" } });
  const base = defaultPlaybook("Polar", 500);

  it("a changed setting is one row in Sales settings, named by its title, with the option labels", () => {
    const rows = diff(base, withPlaybookSettings(base, { volume_prices: "always", callback_when_stuck: "off" }));
    expect(rows.map((r) => [r.area, r.item, r.kind])).toEqual([
      ["settings", "Volume prices", "changed"],
      ["settings", "Offer a call back when stuck", "changed"],
    ]);
    const text = (segs: { text: string }[] | null) => (segs ?? []).map((s) => s.text).join("");
    expect([text(rows[0].before), text(rows[0].after)]).toEqual(["When relevant", "Always"]);
    expect([text(rows[1].before), text(rows[1].after)]).toEqual(["On", "Off"]);
  });

  it("absent and the defaults stored explicitly compare equal; nothing shows under Other", () => {
    expect(diff(base, withPlaybookSettings(base, { ...DEFAULT_SALES_SETTINGS }))).toEqual([]);
    expect(diff(withPlaybookSettings(base, { quote_style: "line_by_line" }), withPlaybookSettings(base, { quote_style: "line_by_line" }))).toEqual([]);
  });
});

describe("Write your own: stored next to settings (design of 15 Dec 2026, A3-A5, A7)", () => {
  const TEXT = "Up to two short questions when they are about the same thing.";
  const base = defaultPlaybook("Polar", 500);
  const own = withPlaybookSettingTexts(withPlaybookSettings(base, { questions_per_message: "custom" }), { questions_per_message: TEXT });

  it("read: with the texts for chat and the screens, without them (calls) the default", () => {
    expect(settingTextsOf(own)).toEqual({ questions_per_message: TEXT });
    expect(salesSettingsWithTextsOf(own).questions_per_message).toBe("custom");
    expect(salesSettingsOf(own).questions_per_message).toBe("one");
    expect(ownTextSettingTitles(own)).toEqual(["Questions in one message"]);
    expect(ownTextSettingTitles(base)).toEqual([]);
    expect(ownTextSettingTitles(withPlaybookSettings(base, { questions_per_message: "custom" }))).toEqual([]);
    expect(withPlaybookSettingTexts(own, undefined)).toEqual(withPlaybookSettings(base, { questions_per_message: "custom" }));
    expect("settingTexts" in withPlaybookSettingTexts(base, {})).toBe(false);
  });

  it("parsePlaybookSettingTexts: only the texts of custom keys, checked; errors keyed settings.<key>", () => {
    const errors: Record<string, string> = {};
    expect(parsePlaybookSettingTexts({ questions_per_message: "custom" }, { questions_per_message: ` ${TEXT}\n` }, errors)).toEqual({ questions_per_message: TEXT });
    expect(parsePlaybookSettingTexts({ questions_per_message: "one_or_two" }, { questions_per_message: TEXT }, errors)).toBeUndefined();
    expect(parsePlaybookSettingTexts(undefined, { questions_per_message: TEXT }, errors)).toBeUndefined();
    expect(errors).toEqual({});
    parsePlaybookSettingTexts({ questions_per_message: "custom" }, { questions_per_message: "Give 10% off." }, errors);
    expect(errors).toEqual({ "settings.questions_per_message": "Write how the agent should speak, not a price or a discount. Amounts come from your price list and offers." });
  });

  it("keptSettingTexts: a text never outlives its Write your own", () => {
    expect(keptSettingTexts({ questions_per_message: "custom" }, { questions_per_message: TEXT, amounts_said: "x" })).toEqual({ questions_per_message: TEXT });
    expect(keptSettingTexts({ questions_per_message: "one" }, { questions_per_message: TEXT })).toBeUndefined();
    expect(keptSettingTexts(undefined, { questions_per_message: TEXT })).toBeUndefined();
  });

  it("mergeSalesSettings: only the section's keys; store, merge, drop a text when a ready option is chosen; other keys untouched", () => {
    const stored = { volume_prices: "never", questions_per_message: "custom", quote_style: "bogus" };
    const storedTexts = { questions_per_message: TEXT };
    // Another key of the same section kept as stored, with its text (nothing sent for it).
    expect(mergeSalesSettings(stored, storedTexts, {}, {}, AGENT_SETTINGS)).toEqual({ ok: true, value: { volume_prices: "never", questions_per_message: "custom" }, texts: storedTexts });
    // A new own text replaces the stored one.
    expect(mergeSalesSettings(stored, storedTexts, { questions_per_message: "custom" }, { questions_per_message: "One short question,\nthen wait." }, AGENT_SETTINGS))
      .toEqual({ ok: true, value: { volume_prices: "never", questions_per_message: "custom" }, texts: { questions_per_message: "One short question, then wait." } });
    // A ready option drops the text; the default is not stored.
    expect(mergeSalesSettings(stored, storedTexts, { questions_per_message: "one" }, { questions_per_message: TEXT }, AGENT_SETTINGS)).toEqual({ ok: true, value: { volume_prices: "never" }, texts: {} });
    expect(mergeSalesSettings(stored, storedTexts, { questions_per_message: "one_or_two" }, {}, AGENT_SETTINGS)).toEqual({ ok: true, value: { volume_prices: "never", questions_per_message: "one_or_two" }, texts: {} });
    // Refusals.
    expect(mergeSalesSettings(stored, storedTexts, { questions_per_message: "custom" }, {}, AGENT_SETTINGS)).toEqual({ ok: false, errors: { "settings.questions_per_message": "Write your sentence, or choose one of the ready options." } });
    expect(mergeSalesSettings(stored, storedTexts, { questions_per_message: "custom" }, { questions_per_message: "y".repeat(241) }, AGENT_SETTINGS)).toEqual({ ok: false, errors: { "settings.questions_per_message": "Use 240 characters or fewer." } });
    expect(mergeSalesSettings(stored, storedTexts, { volume_prices: "always" }, {}, AGENT_SETTINGS)).toEqual({ ok: false, errors: { "settings.volume_prices": "This setting cannot be changed here." } });
    expect(mergeSalesSettings(stored, storedTexts, "x", {}, AGENT_SETTINGS)).toEqual({ ok: false, errors: { settings: "Settings must be an object." } });
    // The prices section's merge keeps a stored Write your own as it is.
    expect(mergePricesQuoteSettings(stored, { volume_prices: "always" })).toEqual({ ok: true, value: { volume_prices: "always", questions_per_message: "custom" } });
  });

  it("Compare: the option label and one row for the own text", () => {
    const version = (playbook: Playbook) => ({ playbook, model: "m", effort: "medium", voiceSettings: null });
    const diff = (a: Playbook, b: Playbook) => diffVersions(version(a), version(b), { platformDetails: false, voiceModel: { before: "x", after: "x" } });
    const text = (segs: { text: string }[] | null) => (segs ?? []).map((x) => x.text).join("");
    const rows = diff(base, own);
    expect(rows.map((r) => [r.area, r.item, r.kind])).toEqual([
      ["settings", "Questions in one message", "changed"],
      ["settings", "Questions in one message · your own text", "added"],
    ]);
    expect([text(rows[0].before), text(rows[0].after)]).toEqual(["One at a time", "Write your own"]);
    expect(text(rows[1].after)).toBe(TEXT);
    const edited = withPlaybookSettingTexts(own, { questions_per_message: "One short question." });
    expect(diff(own, edited).map((r) => [r.item, r.kind])).toEqual([["Questions in one message · your own text", "changed"]]);
    // A text with no Write your own is not read: nothing to compare, and nothing under Other.
    expect(diff(base, withPlaybookSettingTexts(base, { questions_per_message: TEXT }))).toEqual([]);
  });
});

describe("chat unit prices: volume_prices", () => {
  const items = [{ sku: "S", name: "Sensor", plainName: "sensor", unit: "device", active: true }];
  const entry = {
    sku: "S", oneTimeCharged: true, oneTimeMinor: 59_000, oneTimeTiers: [{ minQty: 10, priceMinor: 53_100 }, { minQty: 50, priceMinor: 47_200 }],
    recurringCharged: false, recurringMinor: null, recurringPeriod: null, recurringTiers: [], customPricingFromQty: null,
  } as unknown as Parameters<typeof unitPricesOf>[1][number];
  const list = { currency: "ILS", pricesIncludeTax: true, taxRateBp: 1800 };
  const volumeOf = (q: number | null, asked = false, mode?: Parameters<typeof unitPricesOf>[4]) => unitPricesOf(items, [entry], list, { quantity: q, asked }, mode)!.items[0].volume;

  it("when_relevant (the default) is the owner's rule: a tier the quantity is within 20% of (or above), every tier when asked, none otherwise", () => {
    expect(volumeOf(12)).toEqual(["from 10: ₪450.00"]);
    expect(volumeOf(8)).toEqual(["from 10: ₪450.00"]);
    expect(volumeOf(7)).toBeUndefined();
    expect(volumeOf(40)).toEqual(["from 10: ₪450.00", "from 50: ₪400.00"]);
    expect(volumeOf(12, false, "when_relevant")).toEqual(["from 10: ₪450.00"]);
    expect(volumeOf(3)).toBeUndefined();
    expect(volumeOf(null, true)).toEqual(["from 10: ₪450.00", "from 50: ₪400.00"]);
    // No mode and no volume argument: the default, as before.
    expect(unitPricesOf(items, [entry], list)!.items[0].volume).toBeUndefined();
  });

  it("never: no tiers, even when the quantity reaches one or the buyer asks for a better price; every tier on an explicit volume ask (as voice)", () => {
    expect(volumeOf(60, false, "never")).toBeUndefined();
    expect(unitPricesOf(items, [entry], list, { quantity: 60, asked: false, betterPrice: true }, "never")!.items[0].volume).toBeUndefined();
    expect(volumeOf(null, true, "never")).toEqual(["from 10: ₪450.00", "from 50: ₪400.00"]);
    expect(volumeOf(3, true, "never")).toEqual(["from 10: ₪450.00", "from 50: ₪400.00"]);
  });

  it("always: every tier, whatever the quantity", () => {
    expect(volumeOf(null, false, "always")).toEqual(["from 10: ₪450.00", "from 50: ₪400.00"]);
    expect(volumeOf(3, false, "always")).toEqual(["from 10: ₪450.00", "from 50: ₪400.00"]);
  });

  it("volumeTierFilter is the rule on its own", () => {
    expect(volumeTierFilter("when_relevant", { quantity: 10, asked: false })({ minQty: 10 })).toBe(true);
    // lib/sales-core volumeRelevant: 80% of the tier's minimum is near enough; a better-price ask opens every tier.
    expect(volumeTierFilter("when_relevant", { quantity: 9, asked: false })({ minQty: 10 })).toBe(true);
    expect(volumeTierFilter("when_relevant", { quantity: 7, asked: false })({ minQty: 10 })).toBe(false);
    expect(volumeTierFilter("when_relevant", { quantity: null, asked: false, betterPrice: true })({ minQty: 50 })).toBe(true);
    expect(volumeTierFilter("when_relevant", { quantity: null, asked: false })({ minQty: 10 })).toBe(false);
    expect(volumeTierFilter("never", { quantity: 99, asked: false })({ minQty: 10 })).toBe(false);
    expect(volumeTierFilter("never", { quantity: 99, asked: false, betterPrice: true })({ minQty: 10 })).toBe(false);
    expect(volumeTierFilter("never", { quantity: null, asked: true })({ minQty: 10 })).toBe(true);
    expect(volumeTierFilter("always", { quantity: null, asked: false })({ minQty: 10 })).toBe(true);
  });
});

describe("chat volume prices: the buyer's quantity of each item, the deal state first (as on a call)", () => {
  const fields = [
    { key: "sites", label: "Number of sites", stage: "before_quote" as const },
    { key: "fridges", label: "Number of fridges and freezers", stage: "before_quote" as const },
  ];
  const catalogItems = [
    { sku: "SNS-200", name: "Wireless fridge sensor", plainName: "wireless fridge sensor", unit: "device", unitCustom: null, kind: "product", active: true },
    { sku: "GW-10", name: "Site gateway", plainName: "kitchen hub", unit: "site", unitCustom: null, kind: "product", active: true },
  ];
  const tierEntry = (sku: string, minQty: number) => ({
    sku, oneTimeCharged: true, oneTimeMinor: 50_000, oneTimeTiers: [{ minQty, priceMinor: 45_000 }],
    recurringCharged: false, recurringMinor: null, recurringPeriod: null, recurringTiers: [], customPricingFromQty: null,
  }) as unknown as Parameters<typeof unitPricesOf>[1][number];
  const entries = [tierEntry("SNS-200", 10), tierEntry("GW-10", 5)];
  const list = { currency: "ILS", pricesIncludeTax: false, taxRateBp: 1800 };
  const pricing = { catalog: { items: catalogItems, rules: [], autoAdd: [] }, priceList: { list, entries } } as unknown as Parameters<typeof chatVolumeOf>[0];
  const playbook = { fields } as unknown as Parameters<typeof chatVolumeOf>[1];
  const said = (quantity: number | null) => ({ quantity, asked: false });

  it("chatVolumeOf: the deal fields' count of each item (lib/leads/deal-estimate.ts dealItemCounts); none: what the buyer said", () => {
    const v = chatVolumeOf(pricing, playbook, { fridges: { value: "9" } as never, sites: { value: "2" } as never }, said(3));
    expect([...(v.counts ?? [])]).toEqual([["SNS-200", 9], ["GW-10", 2]]);
    expect(chatVolumeQty(v, "SNS-200")).toBe(9);
    expect(chatVolumeQty(v, "GW-10")).toBe(2);
    expect(chatVolumeQty(v, "OTHER")).toBe(3);
    expect(chatVolumeQty(v)).toBe(3);
    // No deal fields (or no catalog): what the buyer said, unchanged.
    expect(chatVolumeOf(pricing, playbook, {}, said(3))).toEqual(said(3));
    expect(chatVolumeOf(pricing, playbook, null, said(3))).toEqual(said(3));
    expect(chatVolumeOf({ catalog: null, priceList: null } as never, playbook, { fridges: { value: "9" } as never }, said(3))).toEqual(said(3));
  });

  it("unit prices: each item's tier by its own count (9 fridges reach the 10 tier; 2 sites do not reach the 5 tier), not the largest number named", () => {
    const v = chatVolumeOf(pricing, playbook, { fridges: { value: "9" } as never, sites: { value: "2" } as never }, said(40));
    const u = unitPricesOf(catalogItems, entries, list, v)!;
    expect(u.items.map((i) => [i.item, i.volume])).toEqual([["wireless fridge sensor", ["from 10: ₪450.00"]], ["kitchen hub", undefined]]);
    // Without the deal state, the 40 named reaches both tiers (the earlier behaviour).
    expect(unitPricesOf(catalogItems, entries, list, said(40))!.items.map((i) => i.volume)).toEqual([["from 10: ₪450.00"], ["from 5: ₪450.00"]]);
    // A count from the deal state beats a smaller number named.
    expect(unitPricesOf(catalogItems, entries, list, chatVolumeOf(pricing, playbook, { fridges: { value: "9" } as never }, said(2)))!.items[0].volume).toEqual(["from 10: ₪450.00"]);
  });

  it("search_catalog's view: the tiers kept per SKU by the item's own count", () => {
    const v = chatVolumeOf(pricing, playbook, { fridges: { value: "9" } as never, sites: { value: "2" } as never }, said(null));
    const search = { ok: true, items: [{ sku: "SNS-200", volume_prices: ["one-time from 10: ₪450.00"] }, { sku: "GW-10", volume_prices: ["one-time from 5: ₪450.00"] }] };
    expect(volumeShownOf(search, entries, volumeTierFilter("when_relevant", v))).toEqual({ "GW-10": [] });
    expect(volumeShownOf(search, entries, volumeTierFilter("never", v))).toEqual({ "SNS-200": [], "GW-10": [] });
    expect(volumeShownOf(search, entries, volumeTierFilter("never", { ...v, asked: true }))).toBeNull();
  });
});
