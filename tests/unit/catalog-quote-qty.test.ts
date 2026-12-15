/** "Quantity on a quote" (design 2B, C1): the resolver, and the item form's field. Pure. */
import { describe, expect, it } from "vitest";
import { defaultQuoteQty, quoteQtyOf, quoteQtySourceOf } from "@/lib/catalog/quote-qty";
import { parseItemEdit } from "@/lib/catalog/rules";
import type { FitRule } from "@/lib/catalog/fit";
import type { AutoAddRule } from "@/lib/pricing/auto-add";

const rules: (FitRule | AutoAddRule)[] = [
  { kind: "requires", sku: "SNS", oneOf: ["GW"], perSite: true },
  { kind: "requires", sku: "SNS", oneOf: ["PSU"] },
  { kind: "auto_add", sku: "INST", whenAnyOf: ["GW"], qty: "sites", removable: true },
  { kind: "auto_add", sku: "SETUP", whenAnyOf: ["SNS"], qty: "one", removable: false },
  { kind: "auto_add", sku: "CABLE", whenAnyOf: ["SNS"], qty: "matching", removable: false },
];

describe("quoteQtySourceOf", () => {
  it("a stored value wins over every default", () => {
    expect(quoteQtyOf({ sku: "GW", quoteQty: "buyer", kind: "product" }, rules)).toEqual({ source: "buyer", from: "stored" });
    expect(quoteQtyOf({ sku: "SNS", quoteQty: "one_per_site", kind: "product" }, rules)).toEqual({ source: "one_per_site", from: "stored" });
    expect(quoteQtySourceOf({ sku: "PLAN", quoteQty: "buyer", kind: "service", recurring: true })).toBe("buyer");
  });
  it("derived from the catalog's rules: the per-site item of a fit rule and an item added × sites are one per site", () => {
    expect(quoteQtyOf({ sku: "GW", kind: "product" }, rules)).toEqual({ source: "one_per_site", from: "rule" });
    expect(quoteQtyOf({ sku: "INST", kind: "service" }, rules)).toEqual({ source: "one_per_site", from: "rule" });
  });
  it("an item added once per quote is one per order; one added per matching unit, or required without per-site, is by kind", () => {
    expect(quoteQtyOf({ sku: "SETUP", kind: "service" }, rules)).toEqual({ source: "one_per_order", from: "rule" });
    expect(quoteQtyOf({ sku: "CABLE", kind: "product" }, rules)).toEqual({ source: "buyer", from: "kind" });
    expect(quoteQtyOf({ sku: "PSU", kind: "product" }, rules)).toEqual({ source: "buyer", from: "kind" });
  });
  it("kind defaults: products buyer; services and subscriptions one per order; an item made before kinds is a product", () => {
    expect(defaultQuoteQty({ sku: "X", kind: "product" })).toEqual({ source: "buyer", from: "kind" });
    expect(defaultQuoteQty({ sku: "X", kind: null })).toEqual({ source: "buyer", from: "kind" });
    expect(defaultQuoteQty({ sku: "X", kind: "service" })).toEqual({ source: "one_per_order", from: "kind" });
    expect(defaultQuoteQty({ sku: "X", kind: "product", recurring: true })).toEqual({ source: "one_per_order", from: "kind" });
  });
  it("an unknown stored value reads as the default", () => {
    expect(quoteQtyOf({ sku: "GW", quoteQty: "two" as never, kind: "product" }, rules)).toEqual({ source: "one_per_site", from: "rule" });
  });
  it("names no unit: a product charged per site is not one per site by itself", () => {
    expect(quoteQtySourceOf({ sku: "LIC", kind: "product" })).toBe("buyer");
  });
});

describe("the item form's field", () => {
  const base = { sku: "sns-1", name: "Sensor", kind: "product", unit: "device" };
  it("not sent: not in the value (an edit that does not show it keeps what is stored)", () => {
    const r = parseItemEdit(base, ["en"]);
    expect(r.ok && "quoteQty" in r.value).toBe(false);
  });
  it("sent: each option, and empty for the default (null)", () => {
    for (const v of ["buyer", "one_per_order", "one_per_site"] as const) {
      const r = parseItemEdit({ ...base, quoteQty: v }, ["en"]);
      expect(r.ok && r.value.quoteQty).toBe(v);
    }
    const r = parseItemEdit({ ...base, quoteQty: "" }, ["en"]);
    expect(r.ok && r.value.quoteQty).toBeNull();
  });
  it("a value outside the closed list is refused", () => {
    const r = parseItemEdit({ ...base, quoteQty: "per_fridge" }, ["en"]);
    expect(!r.ok && r.errors.quoteQty).toBeTruthy();
  });
});
