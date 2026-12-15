/**
 * The chat's quote-quantities guard (lib/agent/v2/quote-quantities.ts; design 2B): every quantity on a chat quote has a
 * source: the buyer said it, the catalog fixes it (one per order at 1, one per site at the site count), a deal field
 * counts it, the agent proposed it and the buyer agreed, or it is a stated assumption after two counted asks. Every
 * failing line is reported, and the `next` is the owner-approved wording Q1 to Q4. Pure.
 */
import { describe, expect, it } from "vitest";
import type { QuoteQtySource } from "@/db/schema";
import { quantityNext, ungroundedQuantities, type QtyItem } from "@/lib/agent/v2/quote-quantities";
import type { BuyerLine, QuantityLine } from "@/lib/voice/quote-quantities";

const ITEMS = new Map<string, QtyItem>([
  ["SNS-200", { name: "wireless fridge sensor", source: "buyer" }],
  ["GW-10", { name: "gateway", source: "one_per_site" }],
  ["PLAN-M", { name: "monitoring plan", source: "one_per_order" }],
]);
const items = (patch: Record<string, QuoteQtySource> = {}) =>
  new Map([...ITEMS].map(([k, v]) => [k, patch[k] ? { ...v, source: patch[k] } : v]));

const check = (o: {
  lines: [string, number][]; buyer?: BuyerLine[]; conv?: QuantityLine[]; sites?: number | null; counts?: [string, number][];
  assumed?: [string, number][]; asked?: [string, number][]; patch?: Record<string, QuoteQtySource>;
}) => ungroundedQuantities({
  lines: o.lines.map(([sku, qty]) => ({ sku, qty })), items: items(o.patch), buyerLines: o.buyer ?? [], convLines: o.conv ?? [],
  sites: o.sites ?? null, fieldCounts: new Map(o.counts ?? []), assumed: new Map(o.assumed ?? []), asked: new Map(o.asked ?? []),
});

describe("chat quote quantities: each source passes", () => {
  it("the buyer said the number (digits, words, a product with the site count)", () => {
    expect(check({ lines: [["SNS-200", 3]], buyer: ["we have 3 fridges"] })).toEqual([]);
    expect(check({ lines: [["SNS-200", 3]], buyer: ["three fridges"] })).toEqual([]);
    expect(check({ lines: [["SNS-200", 6]], buyer: ["two sites", "three in each"] })).toEqual([]);
  });
  it("one per site at the site count (saved, or said by the buyer); never another item", () => {
    expect(check({ lines: [["GW-10", 2]], sites: 2 })).toEqual([]);
    expect(check({ lines: [["GW-10", 1]], buyer: ["It's a restaurant, one site."] })).toEqual([]);
    expect(check({ lines: [["SNS-200", 2]], sites: 2 })).toMatchObject([{ sku: "SNS-200", qty: 2 }]);
  });
  it("one per order passes at 1; above 1 it needs the buyer's number", () => {
    expect(check({ lines: [["PLAN-M", 1]] })).toEqual([]);
    expect(check({ lines: [["PLAN-M", 2]], sites: 2 })).toMatchObject([{ sku: "PLAN-M", qty: 2 }]);
    expect(check({ lines: [["PLAN-M", 2]], buyer: ["two plans please"] })).toEqual([]);
  });
  it("a deal field that counts the item", () => {
    expect(check({ lines: [["SNS-200", 12]], counts: [["SNS-200", 12]] })).toEqual([]);
    expect(check({ lines: [["SNS-200", 11]], counts: [["SNS-200", 12]] })).toHaveLength(1);
  });
  it("the agent proposed the number and the buyer's next message agreed", () => {
    const conv = [{ role: "agent", text: "Shall I quote for 4 sensors?" }, { role: "buyer", text: "Yes, sounds good." }];
    expect(check({ lines: [["SNS-200", 4]], conv, buyer: [{ text: "Yes, sounds good.", after: conv[0].text }] })).toEqual([]);
  });
  it("a stated assumption only after two counted asks, and only for that number", () => {
    expect(check({ lines: [["SNS-200", 3]], assumed: [["SNS-200", 3]], asked: [["SNS-200", 2]] })).toEqual([]);
    expect(check({ lines: [["SNS-200", 3]], assumed: [["SNS-200", 3]], asked: [["SNS-200", 1]] })).toHaveLength(1);
    expect(check({ lines: [["SNS-200", 4]], assumed: [["SNS-200", 3]], asked: [["SNS-200", 2]] })).toHaveLength(1);
  });
});

describe("chat quote quantities: refusals", () => {
  it("an invented 1 is refused (the buyer gave a site count, not a count of sensors)", () => {
    expect(check({ lines: [["SNS-200", 1]], buyer: ["It's a restaurant, one site."] })).toMatchObject([{ sku: "SNS-200", qty: 1, asked: 0, needsSites: false }]);
  });
  it("every failing line is listed, not the first only", () => {
    const r = check({ lines: [["SNS-200", 5], ["GW-10", 2], ["PLAN-M", 3]] });
    expect(r.map((x) => x.sku)).toEqual(["SNS-200", "GW-10", "PLAN-M"]);
    expect(r.find((x) => x.sku === "GW-10")!.needsSites).toBe(true);
  });
  it("a store setting changes the source: a sensor set one per order passes at 1", () => {
    expect(check({ lines: [["SNS-200", 1]], patch: { "SNS-200": "one_per_order" } })).toEqual([]);
  });
  it("lines with no positive whole quantity and unknown items are left to the quote itself", () => {
    expect(check({ lines: [["SNS-200", 0], ["NOPE", 3]] })).toEqual([]);
  });
});

describe("chat quote quantities: the next (Q1 to Q4, owner-approved 15 Dec 2026)", () => {
  const x = (sku: string, name: string, asked: number, needsSites = false) => ({ sku, qty: 3, name, asked, needsSites });
  it("Q1 first time, Q2 asked once, Q3 asked twice", () => {
    expect(quantityNext([x("SNS-200", "wireless fridge sensor", 0)])).toBe("ask how many, in your own words, saying it is so you can give the exact price (the buyer has not said how many: wireless fridge sensor)");
    expect(quantityNext([x("SNS-200", "wireless fridge sensor", 1)])).toBe("ask once more, in other words, or suggest a number and wait for their yes (the buyer has not said how many, asked once: wireless fridge sensor)");
    expect(quantityNext([x("SNS-200", "wireless fridge sensor", 2)])).toBe("make the quote on a stated assumption for the quantity (create_quote with assumed [{key: \"quantity:SNS-200\", value}]) and say the assumption in one short clause (the buyer has not said how many, asked twice: wireless fridge sensor)");
  });
  it("Q4: one per site with no site count", () => {
    expect(quantityNext([x("GW-10", "gateway", 0, true)])).toBe("ask for the number of sites, in your own words (needed for: gateway, one per site)");
  });
  it("mixed groups: the least-asked action, every item listed by group, never one 'and' ask", () => {
    const next = quantityNext([x("SNS-200", "wireless fridge sensor", 0), x("PRB", "probe", 1), x("GW-10", "gateway", 0, true)]);
    expect(next).toBe("ask how many, in your own words, saying it is so you can give the exact price (the buyer has not said how many: wireless fridge sensor; asked once: probe); ask for the number of sites, in your own words (needed for: gateway, one per site)");
    expect(next).not.toMatch(/ and /);
  });
  it("after two asks a one-per-site item goes to the assumption too", () => {
    expect(quantityNext([x("GW-10", "gateway", 2, true)])).toContain("assumed [{key: \"quantity:GW-10\", value}]");
  });
});
