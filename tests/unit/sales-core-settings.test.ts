/**
 * Sales settings (lib/sales-core/settings.ts), step 1: the list, the resolver and the validator. Pure; no model, no
 * database. Every default is today's behaviour; no setting has an effect yet.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  DEFAULT_SALES_SETTINGS, nonDefaultSalesSettings, resolveSalesSettings, SALES_SETTINGS, salesSettingDef, salesSettingsSummary, UNIT_PRICES_FROM_ASK,
  validateSalesSettings,
} from "@/lib/sales-core";

const GROUPS = ["prices_quote", "objections", "handover", "stages"];

describe("the list", () => {
  it("the keys, unique, with defaults equal to today's behaviour (volume_prices: the owner's target)", () => {
    const keys = SALES_SETTINGS.map((s) => s.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(DEFAULT_SALES_SETTINGS).toEqual({
      amounts_said: "before_vat",
      mention_vat: "only_if_asked",
      unit_prices_when: "second_ask",
      quote_style: "price_logic",
      // The owner's target, not the behaviour before it: until plan step 5 voice attached volume tiers with every unit
      // price (what "always" does); since step 5 voice and chat both follow it.
      volume_prices: "when_relevant",
      callback_when_stuck: "on",
    });
    // unit_prices_when "second_ask" is the server's count today.
    expect(UNIT_PRICES_FROM_ASK).toBe(2);
  });

  it("each setting: a title, a known group, 2–3 unique options with a label and a one-line description, a default among them, acts_in, money", () => {
    for (const s of SALES_SETTINGS) {
      expect(s.title.trim(), s.key).not.toBe("");
      expect(GROUPS, s.key).toContain(s.group);
      expect(s.options.length, s.key).toBeGreaterThanOrEqual(2);
      expect(s.options.length, s.key).toBeLessThanOrEqual(3);
      const values: string[] = s.options.map((o) => o.value);
      expect(new Set(values).size, s.key).toBe(values.length);
      for (const o of s.options) {
        expect(o.label.trim(), `${s.key}.${o.value}`).not.toBe("");
        expect(o.description.trim(), `${s.key}.${o.value}`).not.toBe("");
        expect(o.description, `${s.key}.${o.value}`).not.toContain("\n");
      }
      expect(values, s.key).toContain(s.default);
      expect(s.acts_in.length, s.key).toBeGreaterThan(0);
      expect(typeof s.money, s.key).toBe("boolean");
      expect(salesSettingDef(s.key)).toBe(s);
    }
    expect(salesSettingDef("nope")).toBeUndefined();
    expect(salesSettingDef("toString")).toBeUndefined();
  });

  it("the README lists every setting with its options and status", () => {
    const readme = readFileSync(new URL("../../lib/sales-core/README.md", import.meta.url), "utf8");
    expect(readme).toContain("## Settings");
    for (const s of SALES_SETTINGS) {
      const row = readme.split("\n").find((l) => l.startsWith(`| \`${s.key}\` |`));
      expect(row, s.key).toBeDefined();
      expect(row, s.key).toContain(`**\`${s.default}\`**`);
      for (const o of s.options) expect(row, `${s.key}.${o.value}`).toContain(`\`${o.value}\``);
      // Step 3: the VAT settings act on voice calls (lean calls); step 4: unit_prices_when too; step 5: volume_prices
      // (on chat already); the others have no effect yet.
      const on = ["amounts_said", "mention_vat", "unit_prices_when"].includes(s.key);
      const status = s.key === "volume_prices" ? "voice: on (lean calls); chat: on (V2)" : on ? "voice: on (lean calls); chat: not yet" : "defined, no effect yet";
      expect(row, s.key).toContain(status);
    }
  });
});

describe("resolveSalesSettings", () => {
  it("absent or not an object: every default", () => {
    for (const x of [undefined, null, 0, 1, "", "before_vat", true, [], ["amounts_said"], () => 1, Symbol("s")]) {
      expect(resolveSalesSettings(x)).toEqual(DEFAULT_SALES_SETTINGS);
    }
    expect(resolveSalesSettings({})).toEqual(DEFAULT_SALES_SETTINGS);
  });

  it("valid values kept, unknown keys ignored, invalid values fall back to the default", () => {
    const r = resolveSalesSettings({
      amounts_said: "including_vat", mention_vat: "sometimes", unit_prices_when: 2, quote_style: null, volume_prices: "never",
      callback_when_stuck: "OFF", extra: "x",
    });
    expect(r).toEqual({ ...DEFAULT_SALES_SETTINGS, amounts_said: "including_vat", volume_prices: "never" });
    expect(Object.keys(r).sort()).toEqual(SALES_SETTINGS.map((s) => s.key).sort());
    expect(nonDefaultSalesSettings(r)).toEqual(["amounts_said", "volume_prices"]);
    expect(salesSettingsSummary(r)).toBe("amounts_said=including_vat volume_prices=never");
    expect(salesSettingsSummary(DEFAULT_SALES_SETTINGS)).toBe("defaults");
  });

  it("an inherited value is not read; a throwing getter never throws", () => {
    const inherited: unknown = Object.create({ amounts_said: "including_vat" });
    expect(resolveSalesSettings(inherited)).toEqual(DEFAULT_SALES_SETTINGS);
    const nasty = { get amounts_said(): string { throw new Error("boom"); }, quote_style: "totals_only" };
    expect(resolveSalesSettings(nasty)).toEqual({ ...DEFAULT_SALES_SETTINGS, quote_style: "totals_only" });
  });

  it("every option of every setting resolves to itself", () => {
    for (const s of SALES_SETTINGS) for (const o of s.options) expect(resolveSalesSettings({ [s.key]: o.value })[s.key]).toBe(o.value);
  });
});

describe("validateSalesSettings", () => {
  it("absent is fine: no settings", () => {
    expect(validateSalesSettings(undefined)).toEqual({ ok: true, value: {} });
    expect(validateSalesSettings(null)).toEqual({ ok: true, value: {} });
    expect(validateSalesSettings({})).toEqual({ ok: true, value: {} });
  });

  it("known keys with an option value pass, as given", () => {
    expect(validateSalesSettings({ amounts_said: "including_vat", callback_when_stuck: "off" })).toEqual({ ok: true, value: { amounts_said: "including_vat", callback_when_stuck: "off" } });
    expect(validateSalesSettings(DEFAULT_SALES_SETTINGS)).toEqual({ ok: true, value: DEFAULT_SALES_SETTINGS });
  });

  it("not an object, an unknown key or an invalid value: errors by key", () => {
    expect(validateSalesSettings("x")).toEqual({ ok: false, errors: { _: "Settings must be an object." } });
    expect(validateSalesSettings([])).toEqual({ ok: false, errors: { _: "Settings must be an object." } });
    expect(validateSalesSettings({ amounts_said: "gross", quote_style: "totals_only", vat_rate: 17, mention_vat: 1 })).toEqual({
      ok: false,
      errors: {
        amounts_said: "Must be one of: before_vat, including_vat.",
        vat_rate: "Unknown setting.",
        mention_vat: "Must be one of: only_if_asked, always.",
      },
    });
  });
});
