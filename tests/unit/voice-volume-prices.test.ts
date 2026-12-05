/**
 * Plan step 5: the `volume_prices` sales setting on a call's unit prices (lib/voice-guarded/unit-prices.ts
 * volumeTierShown and unitPricesBeforeVat), per item and tier, × its three options; the buyer's quantity from the deal
 * fields (lib/leads/deal-estimate.ts dealItemCounts) and from the buyer's words (chat's volumeAskOf). Pure, free.
 */
import { describe, expect, it } from "vitest";
import type { PriceListEntry } from "@/db/schema";
import { DEFAULT_SALES_SETTINGS, type SalesSettingValue } from "@/lib/sales-core";
import { NO_VOLUME_CONTEXT, unitPricesBeforeVat, volumeTierShown, type VolumeContext } from "@/lib/voice-guarded/unit-prices";
import { dealItemCounts } from "@/lib/leads/deal-estimate";
import { volumeAskOf } from "@/lib/agent/v2/price-ask";

type Mode = SalesSettingValue<"volume_prices">;
const ctx = (qty: number | null, o: Partial<Omit<VolumeContext, "qty">> = {}): VolumeContext => ({ qty: () => qty, asked: false, betterPrice: false, ...o });

describe("volumeTierShown: a tier at ten, × the three options", () => {
  const QTYS: (number | null)[] = [null, 4, 8, 10, 25];
  const shown = (mode: Mode, v: VolumeContext) => volumeTierShown(mode, v, "S", 10);

  it("always: every tier, whatever the quantity (the call's output before step 5)", () => {
    for (const q of QTYS) expect(shown("always", ctx(q))).toBe(true);
  });

  it("never: no tier, whatever the quantity, even on an ask for a better price", () => {
    for (const q of QTYS) expect(shown("never", ctx(q))).toBe(false);
    expect(shown("never", ctx(null, { betterPrice: true }))).toBe(false);
  });

  it("never: the tiers when the buyer explicitly asks about volume or bulk prices", () => {
    expect(shown("never", ctx(null, { asked: true }))).toBe(true);
  });

  it("when_relevant: only a quantity within about 20% of the tier, or above it", () => {
    expect(QTYS.map((q) => shown("when_relevant", ctx(q)))).toEqual([false, false, true, true, true]);
  });

  it("when_relevant: an ask for a better price or a discount, or about volume prices: the tier at any quantity", () => {
    for (const q of QTYS) expect(shown("when_relevant", ctx(q, { betterPrice: true }))).toBe(true);
    for (const q of QTYS) expect(shown("when_relevant", ctx(q, { asked: true }))).toBe(true);
  });

  it("per item: the quantity of that item decides", () => {
    const v: VolumeContext = { qty: (sku) => (sku === "S" ? 9 : 2), asked: false, betterPrice: false };
    expect(volumeTierShown("when_relevant", v, "S", 10)).toBe(true);
    expect(volumeTierShown("when_relevant", v, "H", 10)).toBe(false);
  });
});

describe("unitPricesBeforeVat with volume_prices", () => {
  const entry = (sku: string, e: Partial<PriceListEntry>): PriceListEntry => ({
    id: sku, accountId: "a", priceListId: "l", sku, oneTimeCharged: false, oneTimeMinor: null, oneTimeTiers: [], recurringCharged: false, recurringMinor: null,
    recurringPeriod: null, recurringTiers: [], customPricingFromQty: null, ...e,
  });
  const items = [{ sku: "S", name: "Sensor", plainName: "fridge sensor", unit: "device", active: true }, { sku: "H", name: "Hub", plainName: null, unit: "site", active: true }];
  const entries = [
    entry("S", { oneTimeCharged: true, oneTimeMinor: 59_000, oneTimeTiers: [{ minQty: 50, priceMinor: 52_000 }, { minQty: 10, priceMinor: 55_000 }] }),
    entry("H", { recurringCharged: true, recurringMinor: 9_000, recurringPeriod: "month", recurringTiers: [{ minQty: 5, priceMinor: 8_000 }] }),
  ];
  const list = { currency: "ILS", pricesIncludeTax: false, taxRateBp: 1800 };
  const s = (volume_prices: Mode) => ({ ...DEFAULT_SALES_SETTINGS, volume_prices });
  const sensor = (u: ReturnType<typeof unitPricesBeforeVat>) => u!.items[0];
  const ALL = ["from ten: five hundred and fifty shekels", "from fifty: five hundred and twenty shekels"];

  it("the default (no settings, no context): no tier; settings without volume_prices: the default", () => {
    expect(unitPricesBeforeVat(items, entries, list, "en")!.items.some((i) => i.volume)).toBe(false);
    expect(unitPricesBeforeVat(items, entries, list, "en", DEFAULT_SALES_SETTINGS)).toEqual(unitPricesBeforeVat(items, entries, list, "en", { amounts_said: "before_vat", mention_vat: "only_if_asked" }, NO_VOLUME_CONTEXT));
  });

  it("always: every tier of every item, in today's wording", () => {
    const u = unitPricesBeforeVat(items, entries, list, "en", s("always"))!;
    expect(u.items[0].volume).toEqual(ALL);
    expect(u.items[1].volume).toEqual(["from five: eighty shekels a month"]);
  });

  it("when_relevant: only the tiers the item's quantity is close to; the rest of the answer unchanged", () => {
    const nine = unitPricesBeforeVat(items, entries, list, "en", s("when_relevant"), { qty: (sku) => (sku === "S" ? 9 : 1), asked: false, betterPrice: false })!;
    expect(nine.items[0].volume).toEqual(["from ten: five hundred and fifty shekels"]);
    expect(nine.items[1].volume).toBeUndefined();
    const { volume: _v, ...rest } = unitPricesBeforeVat(items, entries, list, "en", s("always"))!.items[0];
    void _v;
    expect(nine.items[0]).toEqual({ ...rest, volume: ["from ten: five hundred and fifty shekels"] });
    expect(sensor(unitPricesBeforeVat(items, entries, list, "en", s("when_relevant"), ctx(45)))!.volume).toEqual(ALL);
    expect(sensor(unitPricesBeforeVat(items, entries, list, "en", s("when_relevant"), ctx(4)))!.volume).toBeUndefined();
    expect(sensor(unitPricesBeforeVat(items, entries, list, "en", s("when_relevant"), ctx(null, { betterPrice: true })))!.volume).toEqual(ALL);
  });

  it("never: none, unless asked about volume prices; Hebrew wording kept", () => {
    expect(unitPricesBeforeVat(items, entries, list, "en", s("never"), ctx(25, { betterPrice: true }))!.items.some((i) => i.volume)).toBe(false);
    expect(sensor(unitPricesBeforeVat(items, entries, list, "en", s("never"), ctx(null, { asked: true })))!.volume).toEqual(ALL);
    expect(sensor(unitPricesBeforeVat(items, entries, list, "he", s("when_relevant"), ctx(10)))!.volume).toEqual(sensor(unitPricesBeforeVat(items, entries, list, "he", s("always")))!.volume!.slice(0, 1));
  });
});

describe("the buyer's quantity on a call", () => {
  const fields = [
    { key: "sites", label: "Number of sites", stage: "before_quote" as const },
    { key: "fridges", label: "Number of fridges and freezers", stage: "before_quote" as const },
  ];
  const items = [
    { sku: "SNS-200", name: "Wireless fridge sensor", plainName: "wireless fridge sensor", unit: "device", unitCustom: null, kind: "product", active: true },
    { sku: "GW-10", name: "Site gateway", plainName: "kitchen hub", unit: "site", unitCustom: null, kind: "product", active: true },
    { sku: "INST-1", name: "Installation", plainName: "installation", unit: "site", unitCustom: null, kind: "service", active: true },
  ] as const;
  const autoAdd = [{ kind: "auto_add" as const, sku: "INST-1", whenAnyOf: ["GW-10"], qty: "sites" as const, removable: true }];
  const sold = new Set(["SNS-200", "GW-10", "INST-1"]);

  it("from the deal fields: the field that counts the item; the site count for the one product per site", () => {
    const { counts } = dealItemCounts({ fields, values: { fridges: { value: "9" }, sites: { value: "2" } }, items: [...items], autoAdd, sold });
    expect(counts.get("SNS-200")).toBe(9);
    expect(counts.get("GW-10")).toBe(2);
    expect(counts.has("INST-1")).toBe(false);
    expect(dealItemCounts({ fields, values: {}, items: [...items], autoAdd, sold }).counts.size).toBe(0);
  });

  it("from the buyer's words (as chat reads them): the quantity, an ask about volume, an ask for a better price", () => {
    expect(volumeAskOf(["We have 9 fridges"])).toEqual({ quantity: 9, asked: false });
    expect(volumeAskOf(["Is there a bulk price?"]).asked).toBe(true);
    expect(volumeAskOf(["Can you give me a discount?"]).betterPrice).toBe(true);
  });
});
