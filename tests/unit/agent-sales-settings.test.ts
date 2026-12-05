/**
 * Sales settings on the playbook (plan "sales settings", step 1): the stored `settings` object is checked with
 * lib/sales-core validateSalesSettings, only explicitly set keys are stored, Compare names a change by the setting's
 * title and option labels, and chat's volume prices follow `volume_prices`. Pure; no database.
 */
import { describe, expect, it } from "vitest";
import type { Playbook } from "@/db/schema";
import { defaultPlaybook, parsePlaybookRows, type PlaybookRowsInput } from "@/lib/agent/playbook";
import { parsePlaybookSettings, salesSettingsOf, withPlaybookSettings } from "@/lib/agent/sales-settings";
import { unitPricesOf, volumeTierFilter } from "@/lib/agent/v2/price-ask";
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

  it("never: no tiers, even when the quantity reaches one or the buyer asks", () => {
    expect(volumeOf(60, true, "never")).toBeUndefined();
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
    expect(volumeTierFilter("never", { quantity: 99, asked: true })({ minQty: 10 })).toBe(false);
    expect(volumeTierFilter("always", { quantity: null, asked: false })({ minQty: 10 })).toBe(true);
  });
});
