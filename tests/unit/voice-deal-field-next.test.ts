/**
 * C4 (call wiring v2, test calls; owner's live call, 28 Nov 2026): update_deal_state with a catalog SKU as the key
 * (`SNS-200 = 4`, "Saved 0"): the next-action line says quantities are not deal fields and go on create_quote lines.
 */
import { describe, expect, it } from "vitest";
import { dealFieldNextLine, itemKeyNext, itemKeys, unknownDealKeys } from "@/lib/voice-guarded/deal-field-next";

const catalog = [
  { sku: "SNS-200", name: "Wireless fridge sensor", plainName: "wireless fridge sensor" },
  { sku: "GW-10", name: "Site gateway", plainName: "kitchen hub" },
];

describe("dealFieldNextLine", () => {
  it("a SKU key (refused 'Unknown deal-state fields' or ignored with other keys): quantities go on create_quote", () => {
    const refused = { ok: false, refused: true, rule: "Unknown deal-state fields", unknown: ["SNS-200"], valid_keys: ["sites"] };
    expect(dealFieldNextLine("update_deal_state", refused, catalog)).toBe(
      "SNS-200 is not a deal field: quantities are not saved with update_deal_state. Put each item and its quantity on the create_quote lines (sku and qty) instead.",
    );
    const ok = { ok: true, saved: ["sites"], ignored_unknown: ["kitchen hubs", "sns_200", "favourite_colour"] };
    expect(dealFieldNextLine("update_deal_state", ok, catalog)).toBe(itemKeyNext(["kitchen hubs", "sns_200"]));
  });

  it("a SKU-shaped key not in the catalog counts; an ordinary unknown field does not; other tools never", () => {
    expect(itemKeys(["DOOR-7", "budget"], catalog)).toEqual(["DOOR-7"]);
    expect(dealFieldNextLine("update_deal_state", { ok: true, ignored_unknown: ["budget"] }, catalog)).toBeNull();
    expect(dealFieldNextLine("create_quote", { ok: false, unknown: ["SNS-200"] }, catalog)).toBeNull();
    expect(unknownDealKeys({ ok: true })).toEqual([]);
  });
});
