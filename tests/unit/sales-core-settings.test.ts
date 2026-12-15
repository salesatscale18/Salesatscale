/**
 * Sales settings (lib/sales-core/settings.ts), step 1: the list, the resolver and the validator. Pure; no model, no
 * database. Every default is today's behaviour; no setting has an effect yet.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  cleanOwnText, DEFAULT_SALES_SETTINGS, manyQuestionsFrom, nonDefaultSalesSettings, OWN_TEXT_VALUE, resolveSalesSettings, SALES_SETTINGS, salesSettingDef,
  salesSettingsSummary, settingTextOf, UNIT_PRICES_FROM_ASK, validateSalesSettings, type SalesSettingDef,
} from "@/lib/sales-core";
import { extractFigures } from "@/lib/agent/figure-check";
import { AGENT_SETTINGS, SALES_SETTINGS_IN_EFFECT } from "@/lib/agent/sales-settings";

const GROUPS = ["prices_quote", "objections", "handover", "stages", "agent"];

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
      // The owner's default ("one at a time as default for chat and calls", 15 Dec 2026), not chat's text of 13-15 Dec.
      questions_per_message: "one",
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
      // (on chat already); chat (V2) has all four; the others have no effect yet.
      const on = ["amounts_said", "mention_vat", "unit_prices_when", "volume_prices"].includes(s.key);
      // questions_per_message ("Write your own", 15 Dec 2026): chat only for now.
      const status = on ? "voice: on (lean calls); chat: on (V2)" : s.key === "questions_per_message" ? "voice: not read (chat only for now); chat: on (V2)" : "defined, no effect yet";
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

  it("every option of every setting resolves to itself (Write your own: only with its text)", () => {
    for (const s of SALES_SETTINGS) {
      for (const o of s.options) {
        const texts = o.value === OWN_TEXT_VALUE ? { [s.key]: "Two short questions when they are about the same thing." } : undefined;
        expect(resolveSalesSettings({ [s.key]: o.value }, texts)[s.key]).toBe(o.value);
      }
    }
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

describe("Write your own (design of 15 Dec 2026, A2-A5, A9)", () => {
  const Q = salesSettingDef("questions_per_message")!;
  const TEXT = "Up to two short questions when they are about the same thing.";

  it("the list pin: every key has a kind; ownText only on said and never with money; a custom option exactly with ownText; callsRead only where calls read it; every key shown or named", () => {
    const callsRead = ["amounts_said", "mention_vat", "unit_prices_when", "volume_prices"];
    const notWired = ["quote_style", "callback_when_stuck"];
    for (const s of SALES_SETTINGS as readonly SalesSettingDef[]) {
      expect(["enforced", "said"], s.key).toContain(s.kind);
      if (s.ownText) {
        expect(s.kind, s.key).toBe("said");
        expect(s.money, s.key).toBe(false);
        expect(s.ownText.max, s.key).toBeGreaterThan(0);
        expect(s.ownText.about.trim(), s.key).not.toBe("");
      }
      const custom = s.options.filter((o) => o.value === OWN_TEXT_VALUE);
      expect(custom.length, s.key).toBe(s.ownText ? 1 : 0);
      if (s.ownText) {
        expect(s.options.at(-1), s.key).toEqual({ value: "custom", label: "Write your own", description: "The agent follows your own sentence.", own: true });
        expect(s.default, s.key).not.toBe(OWN_TEXT_VALUE);
      }
      expect(s.options.filter((o) => o.own).length, s.key).toBe(custom.length);
      expect(s.callsRead, s.key).toBe(callsRead.includes(s.key));
      const shown = (SALES_SETTINGS_IN_EFFECT as readonly string[]).includes(s.key) || (AGENT_SETTINGS as readonly string[]).includes(s.key);
      expect(shown || notWired.includes(s.key), s.key).toBe(true);
    }
  });

  it("questions_per_message: the definition", () => {
    expect(Q).toMatchObject({
      title: "Questions in one message", group: "agent", default: "one", money: false, kind: "said", callsRead: false,
      ownText: { max: 240, about: "how many questions go in one message" },
      acts_in: ["instructions (Principles: Questions)", "quality check (many questions)"],
    });
    expect(Q.options.map((o) => [o.value, o.label, o.description])).toEqual([
      ["one", "One at a time", "One question in a message. What else is open waits for the next message."],
      ["one_or_two", "One or two that belong together", "Usually one or two questions; two only when they are about the same thing. A short fact can come with the question."],
      ["custom", "Write your own", "The agent follows your own sentence."],
    ]);
  });

  it("the resolver: custom with no text, an empty or too long text, or no texts argument resolves to the default; never throws", () => {
    const set = { questions_per_message: "custom" };
    expect(resolveSalesSettings(set).questions_per_message).toBe("one");
    expect(resolveSalesSettings(set, undefined).questions_per_message).toBe("one");
    expect(resolveSalesSettings(set, {}).questions_per_message).toBe("one");
    expect(resolveSalesSettings(set, { questions_per_message: "  \n " }).questions_per_message).toBe("one");
    expect(resolveSalesSettings(set, { questions_per_message: "x".repeat(241) }).questions_per_message).toBe("one");
    expect(resolveSalesSettings(set, { questions_per_message: 7 }).questions_per_message).toBe("one");
    expect(resolveSalesSettings(set, "nope").questions_per_message).toBe("one");
    expect(resolveSalesSettings(set, { questions_per_message: "x".repeat(240) }).questions_per_message).toBe("custom");
    expect(resolveSalesSettings(set, { questions_per_message: TEXT }).questions_per_message).toBe("custom");
    expect(resolveSalesSettings({ questions_per_message: "one_or_two" }, { questions_per_message: TEXT }).questions_per_message).toBe("one_or_two");
    // A text on a setting without "Write your own" changes nothing; custom on such a setting is not a value.
    expect(resolveSalesSettings({ callback_when_stuck: "custom" }, { callback_when_stuck: TEXT })).toEqual(DEFAULT_SALES_SETTINGS);
    const nasty = { get questions_per_message(): string { throw new Error("boom"); } };
    expect(resolveSalesSettings(set, nasty).questions_per_message).toBe("one");
    // The other keys resolve exactly as without texts.
    const other = { amounts_said: "including_vat", volume_prices: "never", questions_per_message: "custom" };
    const { questions_per_message: _a, ...withTexts } = resolveSalesSettings(other, { questions_per_message: TEXT });
    const { questions_per_message: _b, ...without } = resolveSalesSettings(other);
    void _a; void _b;
    expect(withTexts).toEqual(without);
  });

  it("settingTextOf: the cleaned text only while the value is custom", () => {
    expect(settingTextOf({ questions_per_message: "custom" }, { questions_per_message: `  Two  short\nquestions\r\n\tat most.  ` }, "questions_per_message")).toBe("Two short questions at most.");
    expect(settingTextOf({ questions_per_message: "one_or_two" }, { questions_per_message: TEXT }, "questions_per_message")).toBeNull();
    expect(settingTextOf({ questions_per_message: "custom" }, {}, "questions_per_message")).toBeNull();
    expect(settingTextOf(undefined, { questions_per_message: TEXT }, "questions_per_message")).toBeNull();
    expect(settingTextOf({ amounts_said: "including_vat" }, { amounts_said: TEXT }, "amounts_said")).toBeNull();
  });

  it("cleanOwnText: one line, runs of space and control characters collapsed, trimmed", () => {
    expect(cleanOwnText(" a\n\n- b\u2028# c\u0000d ")).toBe("a - b # c d");
    expect(cleanOwnText(5)).toBe("");
  });

  it("the validator with texts: each refusal; a plain count passes; amounts and percentages are refused", () => {
    const hasAmount = (t: string) => extractFigures(t).length > 0;
    const v = (text: unknown, value = "custom") => validateSalesSettings({ questions_per_message: value }, { questions_per_message: text }, { hasAmount });
    expect(v(TEXT)).toEqual({ ok: true, value: { questions_per_message: "custom" }, texts: { questions_per_message: TEXT } });
    expect(v("Ask 2 questions\nat most.")).toEqual({ ok: true, value: { questions_per_message: "custom" }, texts: { questions_per_message: "Ask 2 questions at most." } });
    expect(v("")).toEqual({ ok: false, errors: { questions_per_message: "Write your sentence, or choose one of the ready options." } });
    expect(v(" \n ")).toEqual({ ok: false, errors: { questions_per_message: "Write your sentence, or choose one of the ready options." } });
    expect(v(undefined)).toEqual({ ok: false, errors: { questions_per_message: "Write your sentence, or choose one of the ready options." } });
    expect(v("x".repeat(241))).toEqual({ ok: false, errors: { questions_per_message: "Use 240 characters or fewer." } });
    expect(v("x".repeat(240))).toMatchObject({ ok: true });
    const amount = { ok: false, errors: { questions_per_message: "Write how the agent should speak, not a price or a discount. Amounts come from your price list and offers." } };
    expect(v("Offer 10% off when they ask two questions.")).toEqual(amount);
    expect(v("Mention the ₪50 setup fee.")).toEqual(amount);
    expect(v("Say it costs 3k.")).toEqual(amount);
    // A text for a key that is not custom, or an unknown key, is dropped silently.
    expect(v(TEXT, "one_or_two")).toEqual({ ok: true, value: { questions_per_message: "one_or_two" }, texts: {} });
    expect(validateSalesSettings({}, { nope: TEXT, questions_per_message: TEXT }, { hasAmount })).toEqual({ ok: true, value: {}, texts: {} });
    // Without texts (old callers): custom is a valid value, nothing is returned for texts (and it resolves to the default).
    expect(validateSalesSettings({ questions_per_message: "custom" })).toEqual({ ok: true, value: { questions_per_message: "custom" } });
    // custom on a setting without "Write your own" is not one of its values.
    expect(validateSalesSettings({ callback_when_stuck: "custom" }, {})).toEqual({ ok: false, errors: { callback_when_stuck: "Must be one of: on, off." } });
  });

  it("manyQuestionsFrom: 2 under one, 3 under one_or_two, not checked under custom", () => {
    expect(manyQuestionsFrom("one")).toBe(2);
    expect(manyQuestionsFrom("one_or_two")).toBe(3);
    expect(manyQuestionsFrom("custom")).toBeNull();
    expect(manyQuestionsFrom(DEFAULT_SALES_SETTINGS.questions_per_message)).toBe(2);
  });
});
