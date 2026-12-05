/**
 * lib/sales-core/volume.ts: the next cheaper volume tier after a quote (nextTierFor, nextTiersFor) and whether to
 * surface it (nextTierRelevant). The Polar case from a test call: 9 sensors at 590, a tier from 10 at 550.
 */
import { describe, expect, it } from "vitest";
import { nextTierFor, nextTierRelevant, nextTiersFor, type NextTier } from "@/lib/sales-core";

const SENSOR = { sku: "POLAR-SENSOR", qty: 9, unitMinor: 59000 };
const SENSOR_TIERS = [{ minQty: 10, unitMinor: 55000 }];

describe("nextTierFor", () => {
  it("9 of 10 (the Polar case): one more unit and each costs 550; both totals, the total at the tier higher", () => {
    expect(nextTierFor(SENSOR, SENSOR_TIERS)).toEqual({
      sku: "POLAR-SENSOR", fromQty: 10, unitMinor: 55000, unitsToReach: 1, savingPerUnitMinor: 4000, totalAtTierMinor: 550000, totalNowMinor: 531000,
    });
  });

  it("null when the quantity is already at or above the tier, or there are no tiers", () => {
    expect(nextTierFor({ ...SENSOR, qty: 10, unitMinor: 55000 }, SENSOR_TIERS)).toBeNull();
    expect(nextTierFor({ ...SENSOR, qty: 25, unitMinor: 55000 }, SENSOR_TIERS)).toBeNull();
    expect(nextTierFor(SENSOR, [])).toBeNull();
  });

  it("several tiers: the next one, not the best", () => {
    const tiers = [{ minQty: 10, unitMinor: 55000 }, { minQty: 50, unitMinor: 50000 }, { minQty: 100, unitMinor: 45000 }];
    expect(nextTierFor({ ...SENSOR, qty: 3 }, tiers)).toMatchObject({ fromQty: 10, unitMinor: 55000, unitsToReach: 7 });
    expect(nextTierFor({ ...SENSOR, qty: 12, unitMinor: 55000 }, tiers)).toMatchObject({ fromQty: 50, unitMinor: 50000, unitsToReach: 38, savingPerUnitMinor: 5000 });
    expect(nextTierFor({ ...SENSOR, qty: 100, unitMinor: 45000 }, tiers)).toBeNull();
  });

  it("a tier that is not cheaper than the current unit price is skipped", () => {
    expect(nextTierFor(SENSOR, [{ minQty: 10, unitMinor: 59000 }])).toBeNull();
    expect(nextTierFor(SENSOR, [{ minQty: 10, unitMinor: 60000 }])).toBeNull();
    // A not-cheaper tier at 10, a cheaper one at 20: the one at 20.
    expect(nextTierFor(SENSOR, [{ minQty: 10, unitMinor: 59000 }, { minQty: 20, unitMinor: 52000 }])).toMatchObject({ fromQty: 20, unitsToReach: 11 });
  });

  it("unsorted tiers", () => {
    const tiers = [{ minQty: 100, unitMinor: 45000 }, { minQty: 10, unitMinor: 55000 }, { minQty: 50, unitMinor: 50000 }];
    expect(nextTierFor(SENSOR, tiers)).toMatchObject({ fromQty: 10, unitMinor: 55000 });
    expect(nextTierFor({ ...SENSOR, qty: 10, unitMinor: 55000 }, tiers)).toMatchObject({ fromQty: 50 });
  });

  it("invalid input: qty 0, negative or fractional, a bad unit price; invalid tiers are skipped", () => {
    expect(nextTierFor({ ...SENSOR, qty: 0 }, SENSOR_TIERS)).toBeNull();
    expect(nextTierFor({ ...SENSOR, qty: -3 }, SENSOR_TIERS)).toBeNull();
    expect(nextTierFor({ ...SENSOR, qty: 2.5 }, SENSOR_TIERS)).toBeNull();
    expect(nextTierFor({ ...SENSOR, qty: Number.NaN }, SENSOR_TIERS)).toBeNull();
    expect(nextTierFor({ ...SENSOR, unitMinor: Number.NaN }, SENSOR_TIERS)).toBeNull();
    expect(nextTierFor({ ...SENSOR, unitMinor: -1 }, SENSOR_TIERS)).toBeNull();
    expect(nextTierFor(SENSOR, [{ minQty: 0, unitMinor: 1 }, { minQty: Number.NaN, unitMinor: 1 }, { minQty: 12, unitMinor: -5 }])).toBeNull();
  });
});

describe("nextTiersFor", () => {
  it("the non-null results in line order; a Map or an object", () => {
    const lines = [
      { sku: "HUB", qty: 1, unitMinor: 66000 },
      SENSOR,
      { sku: "INSTALL", qty: 1, unitMinor: 25000 },
      { sku: "CAMERA", qty: 4, unitMinor: 30000 },
    ];
    const bySku = { "POLAR-SENSOR": SENSOR_TIERS, CAMERA: [{ minQty: 5, unitMinor: 28000 }], HUB: [] };
    const out = nextTiersFor(lines, bySku);
    expect(out.map((n) => n.sku)).toEqual(["POLAR-SENSOR", "CAMERA"]);
    expect(out[1]).toMatchObject({ fromQty: 5, unitsToReach: 1, totalAtTierMinor: 140000, totalNowMinor: 120000 });
    expect(nextTiersFor(lines, new Map(Object.entries(bySku)))).toEqual(out);
    expect(nextTiersFor([], bySku)).toEqual([]);
    // An inherited key is not a SKU's tiers.
    expect(nextTiersFor([{ sku: "constructor", qty: 1, unitMinor: 100 }], {})).toEqual([]);
  });
});

describe("nextTierRelevant", () => {
  const polar = nextTierFor(SENSOR, SENSOR_TIERS) as NextTier; // 9 of 10: within the near share
  const far = nextTierFor({ ...SENSOR, qty: 3 }, SENSOR_TIERS) as NextTier; // 3 of 10: not near

  it.each([
    // [setting, asked, near (9 of 10), far (3 of 10)]
    ["always", false, true, true],
    ["always", true, true, true],
    ["when_relevant", false, true, false],
    ["when_relevant", true, true, true],
    ["never", false, false, false],
    ["never", true, true, true],
  ] as const)("%s, asked %s: near %s, far %s", (volumePrices, askedForBetterPrice, near, farOk) => {
    expect(nextTierRelevant(polar, { askedForBetterPrice, volumePrices })).toBe(near);
    expect(nextTierRelevant(far, { askedForBetterPrice, volumePrices })).toBe(farOk);
  });

  it("no next tier: false under every setting", () => {
    for (const volumePrices of ["always", "when_relevant", "never"] as const) {
      expect(nextTierRelevant(null, { askedForBetterPrice: true, volumePrices })).toBe(false);
    }
  });

  it("when_relevant at the 80% edge: 8 of 10 near, 7 of 10 not", () => {
    const at = (qty: number) => nextTierFor({ ...SENSOR, qty }, SENSOR_TIERS);
    expect(nextTierRelevant(at(8), { askedForBetterPrice: false, volumePrices: "when_relevant" })).toBe(true);
    expect(nextTierRelevant(at(7), { askedForBetterPrice: false, volumePrices: "when_relevant" })).toBe(false);
  });
});
