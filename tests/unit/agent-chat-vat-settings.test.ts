/**
 * Chat follows the VAT and volume sales settings (Dec 2026), as voice does: `amounts_said` (before_vat | including_vat)
 * and `mention_vat` (only_if_asked | always) on the V2 chat's prompt lines, `next` texts, unit prices, quote price
 * logic and the V2 view of search_catalog, check_fit, create_quote and check_offer; `volume_prices: when_relevant`
 * by lib/sales-core volumeRelevant. The defaults give today's text byte for byte. Pure: no database, no model.
 */
import { describe, expect, it } from "vitest";
import type { PriceListEntry } from "@/db/schema";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { chatPricesLine, chatStablePromptV2, CHAT_PRICES_LINE } from "@/lib/agent/v2/prompt";
import { CHAT_PRICE_NEXT, priceQuestionBlock, priceVatLine, PRICE_VAT_LINE, unitPricesOf, volumeAskOf } from "@/lib/agent/v2/price-ask";
import { quoteLogicVatWords, quoteNext } from "@/lib/agent/v2/turn";
import { quotePriceLogic, quotePriceLogicAmounts } from "@/lib/agent/v2/price-logic";
import { totalsBeforeVat, v2ResultForModel, VAT_MENTION } from "@/lib/agent/v2/tools";
import { BEFORE_VAT_KEY, includingVatFigures, INCLUDING_VAT_KEY, textIncludingVat, volumeShownOf, VOLUME_SHOWN_KEY } from "@/lib/agent/v2/vat-view";
import { DEFAULT_SALES_SETTINGS, PRICE_ASKED_AGAIN, priceAskedAgainRule, ruleLine, vatLine, type VatSettings } from "@/lib/sales-core";

const seller = { tradeName: "Acme", currency: "ILS", languages: ["en", "he"] };
const pb = defaultPlaybook("Acme", 500);

const BEFORE_ASKED: VatSettings = { amounts_said: "before_vat", mention_vat: "only_if_asked" };
const BEFORE_ALWAYS: VatSettings = { amounts_said: "before_vat", mention_vat: "always" };
const INCL_ASKED: VatSettings = { amounts_said: "including_vat", mention_vat: "only_if_asked" };
const INCL_ALWAYS: VatSettings = { amounts_said: "including_vat", mention_vat: "always" };
const COMBOS = [BEFORE_ASKED, BEFORE_ALWAYS, INCL_ASKED, INCL_ALWAYS];
const ALWAYS_MENTION = "once with the amounts, as the part that states it says";

describe("chat VAT settings: the prompt lines (defaults: today's text, byte for byte)", () => {
  it("the prices line and price_asked_again come from the settings", () => {
    expect(chatPricesLine()).toBe(CHAT_PRICES_LINE);
    expect(chatPricesLine(BEFORE_ASKED)).toBe(CHAT_PRICES_LINE);
    expect(chatPricesLine(DEFAULT_SALES_SETTINGS)).toBe(CHAT_PRICES_LINE);
    for (const s of [BEFORE_ALWAYS, INCL_ASKED, INCL_ALWAYS]) {
      expect(chatPricesLine(s).endsWith(vatLine(s))).toBe(true);
      expect(chatPricesLine(s).startsWith("- Prices: a price, total or discount only from a tool result, never from memory.")).toBe(true);
    }
    const def = chatStablePromptV2(pb, seller);
    expect(chatStablePromptV2({ ...pb, settings: { amounts_said: "before_vat", mention_vat: "only_if_asked" } } as typeof pb, seller)).toBe(def);
    expect(def).toContain(`${CHAT_PRICES_LINE}\n`);
    expect(def).toContain(ruleLine(PRICE_ASKED_AGAIN));
    const incl = chatStablePromptV2({ ...pb, settings: { amounts_said: "including_vat", mention_vat: "always" } } as typeof pb, seller);
    expect(incl).toContain(chatPricesLine(INCL_ALWAYS));
    expect(incl).toContain(ruleLine(priceAskedAgainRule(INCL_ALWAYS)));
    expect(incl).not.toContain(CHAT_PRICES_LINE);
    expect(incl.replace(chatPricesLine(INCL_ALWAYS), CHAT_PRICES_LINE).replace(ruleLine(priceAskedAgainRule(INCL_ALWAYS)), ruleLine(PRICE_ASKED_AGAIN))).toBe(def);
  });

  it("the per-turn price block, the unit-prices next and the quote's next", () => {
    expect(priceVatLine()).toBe(PRICE_VAT_LINE);
    expect(priceVatLine(BEFORE_ASKED)).toBe(PRICE_VAT_LINE);
    expect(priceVatLine(INCL_ASKED)).toBe("Every amount is said including VAT, with no VAT words unless the buyer asks about VAT.");
    expect(priceVatLine(BEFORE_ALWAYS)).toBe("Every amount is said before VAT; say so once with the amounts.");
    expect(priceVatLine(INCL_ALWAYS)).toBe("Every amount is said including VAT; say so once with the amounts.");
    const missing = [{ label: "Number of sites", asked: 1 }];
    expect(priceQuestionBlock(2, true, missing, BEFORE_ASKED)).toBe(priceQuestionBlock(2, true, missing));
    expect(priceQuestionBlock(2, true, missing, INCL_ALWAYS)).toContain(priceVatLine(INCL_ALWAYS));
    expect(priceQuestionBlock(2, true, missing, INCL_ALWAYS)).toContain("with their say_basis said once");

    expect(CHAT_PRICE_NEXT.unitPrices(["x"], BEFORE_ASKED)).toBe(CHAT_PRICE_NEXT.unitPrices(["x"]));
    expect(CHAT_PRICE_NEXT.unitPrices(["x"])).toContain("as plain amounts, with no VAT words (not even \"before VAT\") unless the buyer asked about VAT, and briefly");
    expect(CHAT_PRICE_NEXT.unitPrices(["x"], INCL_ASKED)).toContain("with no VAT words (not even \"including VAT\") unless the buyer asked about VAT");
    expect(CHAT_PRICE_NEXT.unitPrices(["x"], BEFORE_ALWAYS)).toContain("as plain amounts, with their say_basis said once, and briefly");

    const ready = { status: "ready", price_logic: { totals: [] } };
    expect(quoteNext(ready, BEFORE_ASKED)).toBe(quoteNext(ready));
    expect(quoteNext(ready)).toContain("every amount before VAT, with no VAT words unless the buyer asked about VAT; then");
    expect(quoteNext(ready, INCL_ASKED)).toContain(`${quoteLogicVatWords(INCL_ASKED)}; then`);
    expect(quoteLogicVatWords(INCL_ASKED)).toBe("every amount including VAT, with no VAT words unless the buyer asked about VAT");
    expect(quoteLogicVatWords(BEFORE_ALWAYS)).toBe("every amount before VAT, saying so once (its last part)");
  });
});

describe("chat VAT settings: unit prices (never VAT added twice)", () => {
  const entry = (sku: string, e: Partial<PriceListEntry>) => ({
    sku, oneTimeCharged: false, oneTimeMinor: null, oneTimeTiers: [], recurringCharged: false, recurringMinor: null, recurringTiers: [], recurringPeriod: "month", ...e,
  }) as unknown as PriceListEntry;
  const catalog = [
    { sku: "SNS-200", name: "Sensor", plainName: "fridge sensor", unit: "device", active: true },
    { sku: "PLAN-M", name: "Plan", plainName: "monitoring plan", unit: "site", active: true },
  ];
  const inc = { currency: "ILS", pricesIncludeTax: true, taxRateBp: 1800 };
  const exc = { ...inc, pricesIncludeTax: false };
  const entriesInc = [entry("SNS-200", { oneTimeCharged: true, oneTimeMinor: 59_000, oneTimeTiers: [{ minQty: 10, priceMinor: 53_100 }] }), entry("PLAN-M", { recurringCharged: true, recurringMinor: 9_000 })];
  const entriesExc = [entry("SNS-200", { oneTimeCharged: true, oneTimeMinor: 50_000, oneTimeTiers: [{ minQty: 10, priceMinor: 45_000 }] }), entry("PLAN-M", { recurringCharged: true, recurringMinor: 7_627 })];
  const asked = { quantity: 12, asked: false };

  it("defaults (and before_vat/only_if_asked): today's result", () => {
    expect(unitPricesOf(catalog, entriesInc, inc, asked, "when_relevant", BEFORE_ASKED)).toEqual(unitPricesOf(catalog, entriesInc, inc, asked));
  });

  it("including VAT: a list that includes VAT as it is, a list before VAT with the VAT added; before-VAT prices under vat", () => {
    for (const [entries, l] of [[entriesInc, inc], [entriesExc, exc]] as const) {
      const u = unitPricesOf(catalog, entries, l, asked, "when_relevant", INCL_ASKED)!;
      expect(u.items[0]).toEqual({ item: "fridge sensor", per: "device", price: "₪590.00", volume: ["from 10: ₪531.00"] });
      expect(u.items[1].fee).toBe("₪90.00/month");
      expect(u).not.toHaveProperty("say_basis");
      expect(u.vat).toEqual({
        amounts: "including VAT", rate: "18%", prices_before_vat: [{ item: "fridge sensor", price: "₪500.00" }, { item: "monitoring plan", fee: "₪76.27/month" }], mention: VAT_MENTION,
      });
    }
  });

  it("always: say_basis and the always mention, on each basis; no VAT: neither", () => {
    expect(unitPricesOf(catalog, entriesInc, inc, asked, "when_relevant", BEFORE_ALWAYS)).toMatchObject({ say_basis: "these prices are before VAT", vat: { amounts: "before VAT", mention: ALWAYS_MENTION } });
    expect(unitPricesOf(catalog, entriesExc, exc, asked, "when_relevant", INCL_ALWAYS)).toMatchObject({ say_basis: "these prices include VAT", vat: { amounts: "including VAT", mention: ALWAYS_MENTION } });
    const none = unitPricesOf(catalog, entriesExc, { ...exc, taxRateBp: 0 }, asked, "when_relevant", INCL_ALWAYS)!;
    expect(none).not.toHaveProperty("say_basis");
    expect(none.items[0].price).toBe("₪500.00");
    expect(none.vat).toEqual({ applies: "no VAT", mention: VAT_MENTION });
  });
});

describe("chat VAT settings: a ready quote's price logic (sales passed to quoteWords)", () => {
  const polar = {
    lines: [
      { sku: "SNS-200", name: "Wireless fridge sensor", plainName: "fridge sensor", qty: 3, recurring: false, unitMinor: 59_000, totalMinor: 177_000 },
      { sku: "PLAN-M", name: "Plan", plainName: "monitoring plan", qty: 1, recurring: true, unitMinor: 9_000, totalMinor: 9_000, service: true },
    ],
    currency: "ILS", pricesIncludeTax: false, taxRateBp: 1800, discountBp: 0, period: "month" as const,
    oneTimeTotalMinor: 208_860, oneTimeTaxMinor: 31_860, recurringTotalMinor: 10_620, recurringTaxMinor: 1_620,
  };

  it("each combination: the amounts and the last part", () => {
    expect(quotePriceLogic({ ...polar, sales: BEFORE_ASKED })).toEqual(quotePriceLogic(polar));
    expect(quotePriceLogic(polar).amounts).toBe("before VAT, said with no VAT words");
    const incl = quotePriceLogic({ ...polar, sales: INCL_ASKED });
    expect(incl.amounts).toBe("including VAT, said with no VAT words");
    expect(incl.unit_prices).toEqual(["each fridge sensor: ₪696.20"]);
    expect(incl.lines).toEqual(["3 × fridge sensor: ₪2,088.60", "monitoring plan: ₪106.20 a month"]);
    expect(incl.totals).toEqual(["the one-time total: ₪2,088.60", "the monthly total: ₪106.20 a month"]);
    const always = quotePriceLogic({ ...polar, sales: BEFORE_ALWAYS });
    expect(always.amounts).toBe(quotePriceLogicAmounts(BEFORE_ALWAYS));
    expect(always.totals.at(-1)).toBe("these prices are before VAT");
    expect(quotePriceLogic({ ...polar, sales: INCL_ALWAYS }).totals.at(-1)).toBe("these prices include VAT");
    // No VAT: the amounts as they are, the default label, no basis part.
    const noVat = quotePriceLogic({ ...polar, taxRateBp: 0, oneTimeTaxMinor: 0, recurringTaxMinor: 0, oneTimeTotalMinor: 177_000, recurringTotalMinor: 9_000, sales: INCL_ALWAYS });
    expect(noVat.amounts).toBe("before VAT, said with no VAT words");
    expect(JSON.stringify([noVat.lines, noVat.unit_prices, noVat.totals])).not.toMatch(/VAT/);
  });
});

describe("chat VAT settings: the V2 view of the price results", () => {
  const totals = {
    subtotal_before_vat: "₪5,360.00", vat_rate: "18%", vat_amount: "₪964.80", total_today_including_vat: "₪6,324.80",
    recurring_before_vat: "₪180.00/month", recurring_vat_amount: "₪32.40/month", recurring_total_including_vat: "₪212.40/month",
  };

  it("totals: including VAT says the quote's own totals, the before-VAT ones under the fact", () => {
    expect(totalsBeforeVat(totals, {}, BEFORE_ASKED)).toEqual(totalsBeforeVat(totals));
    expect(totalsBeforeVat(totals, {}, INCL_ASKED)).toEqual({
      totals: { one_time: "₪6,324.80", recurring: "₪212.40/month" },
      vat: { amounts_in_totals: "including VAT", rate: "18%", one_time_vat: "₪964.80", one_time_before_vat: "₪5,360.00", recurring_vat: "₪32.40/month", recurring_before_vat: "₪180.00/month", mention: VAT_MENTION },
    });
    expect(totalsBeforeVat(totals, {}, BEFORE_ALWAYS).vat).toMatchObject({ amounts_in_totals: "before VAT", mention: ALWAYS_MENTION });
    expect(totalsBeforeVat({ ...totals, vat_rate: "no VAT" }, {}, INCL_ALWAYS)).toEqual(totalsBeforeVat({ ...totals, vat_rate: "no VAT" }));
  });

  it("create_quote and check_fit: lines and totals on the basis said, every combination", () => {
    const stored = { ok: true, status: "ready", price_basis: "Prices are before VAT; VAT 18% is added on the quote.", lines: [{ sku: "SNS-200", total_before_vat: "₪1,500.00" }], totals };
    const withIncl = { ...stored, [INCLUDING_VAT_KEY]: { lines: ["₪1,770.00"] } };
    for (const s of COMBOS) {
      const v = v2ResultForModel("check_fit", withIncl, {}, s);
      expect(v).not.toHaveProperty(INCLUDING_VAT_KEY);
      if (s.amounts_said === "including_vat") {
        expect(v.lines).toEqual([{ sku: "SNS-200", total: "₪1,770.00" }]);
        expect(v.totals).toEqual({ one_time: "₪6,324.80", recurring: "₪212.40/month" });
        expect(v.vat).toMatchObject({ amounts_in_totals: "including VAT", lines_before_vat: [{ sku: "SNS-200", total: "₪1,500.00" }] });
      } else {
        expect(v.lines).toEqual([{ sku: "SNS-200", total: "₪1,500.00" }]);
        expect(v.totals).toEqual({ one_time: "₪5,360.00", recurring: "₪180.00/month" });
      }
      expect((v.vat as { mention: string }).mention).toBe(s.mention_vat === "always" ? ALWAYS_MENTION : VAT_MENTION);
      expect(v.say_basis).toBe(s.mention_vat === "always" ? (s.amounts_said === "including_vat" ? "these prices include VAT" : "these prices are before VAT") : undefined);
    }
    expect(v2ResultForModel("check_fit", withIncl, {}, BEFORE_ASKED)).toEqual(v2ResultForModel("check_fit", withIncl));
    // A list that includes VAT: its own line amounts, the before-VAT ones under the fact.
    const inc = { ok: true, lines: [{ sku: "SNS-200", total_including_vat: "₪1,770.00" }], [BEFORE_VAT_KEY]: { lines: ["₪1,500.00"] } };
    expect(v2ResultForModel("check_fit", inc, {}, INCL_ASKED)).toEqual({ ok: true, lines: [{ sku: "SNS-200", total: "₪1,770.00" }], vat: { lines_before_vat: [{ sku: "SNS-200", total: "₪1,500.00" }], mention: VAT_MENTION } });
    // An older row with no including-VAT figures: no amount in place, the stored one under the fact.
    expect(v2ResultForModel("check_fit", stored, {}, INCL_ASKED).lines).toEqual([{ sku: "SNS-200" }]);
  });

  it("search_catalog: including VAT on either list; before VAT as today", () => {
    const exc = {
      ok: true, currency: "ILS", prices_include_tax: false, price_basis: "Prices are before VAT; VAT 18% is added on the quote.",
      items: [{ sku: "SNS-200", one_time_price: "₪500.00", recurring_price: null, volume_prices: [] }],
      [INCLUDING_VAT_KEY]: { items: { "SNS-200": { one_time_price: "₪590.00", recurring_price: null, volume_prices: [] } } },
    };
    expect(v2ResultForModel("search_catalog", exc, {}, INCL_ASKED)).toEqual({
      ok: true, currency: "ILS",
      items: [{ sku: "SNS-200", one_time_price: "₪590.00", recurring_price: null, volume_prices: [] }],
      vat: { listed_prices: "Prices are before VAT; VAT 18% is added on the quote.", list_prices_before_vat: { "SNS-200": { one_time_price: "₪500.00", recurring_price: null, volume_prices: [] } }, mention: VAT_MENTION },
    });
    expect(v2ResultForModel("search_catalog", exc, {}, BEFORE_ASKED)).toEqual(v2ResultForModel("search_catalog", exc));
    expect((v2ResultForModel("search_catalog", exc).items as Record<string, unknown>[])[0].one_time_price).toBe("₪500.00");
    expect(v2ResultForModel("search_catalog", exc, {}, BEFORE_ALWAYS)).toMatchObject({ say_basis: "these prices are before VAT", vat: { mention: ALWAYS_MENTION } });
    const inc = {
      ok: true, currency: "ILS", prices_include_tax: true, price_basis: "Prices include VAT 18%.",
      items: [{ sku: "SNS-200", one_time_price: "₪590.00", recurring_price: null, volume_prices: [] }],
      [BEFORE_VAT_KEY]: { items: { "SNS-200": { one_time_price: "₪500.00", recurring_price: null, volume_prices: [] } } },
    };
    expect(v2ResultForModel("search_catalog", inc, {}, INCL_ALWAYS)).toEqual({
      ok: true, currency: "ILS", items: inc.items, say_basis: "these prices include VAT",
      vat: { listed_prices: "Prices include VAT 18%.", list_prices_before_vat: { "SNS-200": { one_time_price: "₪500.00", recurring_price: null, volume_prices: [] } }, mention: ALWAYS_MENTION },
    });
    // Prices withheld: nothing about VAT, whatever the settings.
    expect(v2ResultForModel("search_catalog", { ok: true, items: [{ sku: "SNS-200" }], prices: "withheld" }, {}, INCL_ALWAYS)).toEqual({ ok: true, items: [{ sku: "SNS-200" }], prices: "withheld" });
  });

  it("check_offer: including VAT shows the offer's totals, saving and the current totals as they are; terms on the basis said", () => {
    const terms = "The volume price for more units: 12 × SNS-200 at ₪450.00 each instead of ₪500.00 (now 3). No discount on top.";
    const stored = {
      ok: true, quote: "Q-1 v1", price_basis: "Prices are before VAT; VAT 18% is added on the quote.",
      now: { total_today_including_vat: "₪6,324.80", recurring_total_including_vat: "₪212.40/month" },
      offer: { offer_id: "OF-1", trade: "more_units", terms, totals, saving_today_including_vat: "₪505.98" },
      [INCLUDING_VAT_KEY]: { terms: textIncludingVat(terms, { currency: "ILS", pricesIncludeTax: false, taxRateBp: 1800 }) },
    };
    expect(v2ResultForModel("check_offer", stored, {}, BEFORE_ASKED)).toEqual(v2ResultForModel("check_offer", stored));
    const v = v2ResultForModel("check_offer", stored, {}, INCL_ALWAYS);
    expect(v.current_quote).toEqual({ total_today: "₪6,324.80", recurring_total: "₪212.40/month" });
    expect(v.offer).toEqual({
      offer_id: "OF-1", trade: "more_units", terms: "The volume price for more units: 12 × SNS-200 at ₪531.00 each instead of ₪590.00 (now 3). No discount on top.",
      totals: { one_time: "₪6,324.80", recurring: "₪212.40/month" }, saving_today: "₪505.98", say_basis: "these prices include VAT",
    });
    expect(v.vat).toMatchObject({ amounts_in_totals: "including VAT", one_time_before_vat: "₪5,360.00", offer_terms_before_vat: terms, mention: ALWAYS_MENTION });
    expect(JSON.stringify(v)).not.toContain(INCLUDING_VAT_KEY);
    expect((v2ResultForModel("check_offer", stored, {}, BEFORE_ALWAYS).offer as { say_basis?: string }).say_basis).toBe("these prices are before VAT");
  });
});

describe("chat VAT settings: including-VAT figures of a list before VAT", () => {
  const exc = { currency: "ILS", pricesIncludeTax: false, taxRateBp: 1800 };
  const entries = [{ sku: "SNS-200", oneTimeCharged: true, oneTimeMinor: 50_000, oneTimeTiers: [{ minQty: 10, priceMinor: 45_000 }], recurringCharged: false, recurringMinor: null, recurringTiers: [], recurringPeriod: null }] as unknown as PriceListEntry[];

  it("the VAT added once, on a list before VAT only", () => {
    const search = { ok: true, items: [{ sku: "SNS-200", one_time_price: "₪500.00", recurring_price: null, volume_prices: ["one-time from 10: ₪450.00"] }] };
    expect(includingVatFigures("search_catalog", search, exc, entries)).toEqual({ items: { "SNS-200": { one_time_price: "₪590.00", recurring_price: null, volume_prices: ["one-time from 10: ₪531.00"] } } });
    expect(includingVatFigures("search_catalog", search, { ...exc, pricesIncludeTax: true }, entries)).toBeNull();
    expect(includingVatFigures("search_catalog", search, { ...exc, taxRateBp: 0 }, entries)).toBeNull();
    expect(includingVatFigures("check_fit", { lines: [{ sku: "SNS-200", total_before_vat: "₪1,500.00" }, { sku: "SVC", total_before_vat: "included" }] }, exc)).toEqual({ lines: ["₪1,770.00", null] });
    expect(includingVatFigures("check_offer", { offer: { terms: "3 × SNS-200 at ₪450.00 each" } }, exc)).toEqual({ terms: "3 × SNS-200 at ₪531.00 each" });
  });
});

describe("chat volume_prices when_relevant: the owner's rule (lib/sales-core volumeRelevant)", () => {
  it("a better-price or discount ask, in English or Hebrew", () => {
    for (const line of ["Can you give me a better price?", "Any discount?", "Is there anything cheaper?", "Can you do better?", "יש הנחה?", "אפשר מחיר טוב יותר?"]) {
      expect(volumeAskOf([line]).betterPrice, line).toBe(true);
    }
    expect(volumeAskOf(["How much is it?"])).toEqual({ quantity: null, asked: false });
  });

  it("search_catalog's volume prices: only the kept tiers in the view, on the basis said; absent key: every tier", () => {
    const entries = [{ sku: "SNS-200", oneTimeCharged: true, oneTimeMinor: 59_000, oneTimeTiers: [{ minQty: 10, priceMinor: 53_100 }, { minQty: 50, priceMinor: 47_200 }], recurringCharged: false, recurringMinor: null, recurringTiers: [], recurringPeriod: null }] as unknown as PriceListEntry[];
    const search = {
      ok: true, currency: "ILS", prices_include_tax: true, price_basis: "Prices include VAT 18%.",
      items: [{ sku: "SNS-200", one_time_price: "₪590.00", recurring_price: null, volume_prices: ["one-time from 10: ₪531.00", "one-time from 50: ₪472.00"] }],
      [BEFORE_VAT_KEY]: { items: { "SNS-200": { one_time_price: "₪500.00", recurring_price: null, volume_prices: ["one-time from 10: ₪450.00", "one-time from 50: ₪400.00"] } } },
    };
    const near = volumeShownOf(search, entries, (t) => 9 >= t.minQty * 0.8);
    expect(near).toEqual({ "SNS-200": [0] });
    expect(volumeShownOf(search, entries, () => true)).toBeNull();
    const v = v2ResultForModel("search_catalog", { ...search, [VOLUME_SHOWN_KEY]: near });
    expect((v.items as { volume_prices: string[] }[])[0].volume_prices).toEqual(["one-time from 10: ₪450.00"]);
    expect((v.vat as { list_prices_including_vat: Record<string, { volume_prices: string[] }> }).list_prices_including_vat["SNS-200"].volume_prices).toEqual(["one-time from 10: ₪531.00"]);
    expect(JSON.stringify(v)).not.toContain(VOLUME_SHOWN_KEY);
    const incl = v2ResultForModel("search_catalog", { ...search, [VOLUME_SHOWN_KEY]: { "SNS-200": [] } }, {}, INCL_ASKED);
    expect((incl.items as { volume_prices: string[] }[])[0].volume_prices).toEqual([]);
    expect((v2ResultForModel("search_catalog", search).items as { volume_prices: string[] }[])[0].volume_prices).toHaveLength(2);
  });
});
