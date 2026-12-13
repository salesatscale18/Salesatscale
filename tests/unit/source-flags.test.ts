/**
 * "Check this" marks (owner decision, 12 Dec 2026: mark only): the pure rules
 * of lib/pipeline/source-flags.ts. Is a quote still in a source's new text,
 * when is a fact or a playbook item's evidence gone, when does deleting a
 * source orphan an item, and which accepted suggestions count as merged.
 */
import { describe, expect, it } from "vitest";
import {
  evidenceStillThere, factEvidenceGone, flagItemHref, flagItemText, isMerged, orphanedByDelete, suggestionEvidenceGone,
} from "@/lib/pipeline/source-flags";
import { flagCountText } from "@/components/sas/source-flag";

const sections = [
  { locator: "p.1", text: "Sensors carry a 24-month warranty. Installation takes one day." },
  { locator: "p.2", text: "Delivery within 5 business days across Israel." },
];

describe("evidenceStillThere", () => {
  it("finds the quote in any section, whatever case, spacing and punctuation", () => {
    expect(evidenceStillThere("sensors carry a 24 month WARRANTY", "p.1", sections)).toBe(true);
    // Moved to another section: still there.
    expect(evidenceStillThere("Delivery within 5 business days", "p.1", sections)).toBe(true);
  });

  it("matches whole words only", () => {
    expect(evidenceStillThere("4-month warranty", "p.1", sections)).toBe(false);
    expect(evidenceStillThere("Delivery within 5 business day", "p.2", sections)).toBe(false);
  });

  it("needs every part of a quote with skipped words, in one section", () => {
    expect(evidenceStillThere("Sensors carry … one day", "p.1", sections)).toBe(true);
    expect(evidenceStillThere("Sensors carry … across Israel", "p.1", sections)).toBe(false);
  });

  it("leaves out the last word of a quote cut with … (it may be cut mid-word)", () => {
    expect(evidenceStillThere("Installation takes one da…", "p.1", sections)).toBe(true);
  });

  it("is false once the words are gone", () => {
    expect(evidenceStillThere("Sensors carry a 24-month warranty", "p.1", [{ locator: "p.1", text: "Sensors carry a 36-month warranty." }])).toBe(false);
  });

  it("checks a quote with no words by its locator", () => {
    expect(evidenceStillThere("…", "p.2", sections)).toBe(true);
    expect(evidenceStillThere("", "p.9", sections)).toBe(false);
  });
});

describe("factEvidenceGone", () => {
  it("looks for the stored quote", () => {
    expect(factEvidenceGone({ sourceQuote: "24-month warranty", sourceLocator: "p.1" }, sections)).toBeNull();
    expect(factEvidenceGone({ sourceQuote: "36-month warranty", sourceLocator: "p.1" }, sections)).toEqual({ quote: "36-month warranty", locator: "p.1" });
  });

  it("an older fact without a quote is checked by its locator", () => {
    expect(factEvidenceGone({ sourceQuote: null, sourceLocator: "p.2" }, sections)).toBeNull();
    expect(factEvidenceGone({ sourceQuote: null, sourceLocator: "p.7" }, sections)).toEqual({ locator: "p.7" });
    // Nothing to check against: not flagged.
    expect(factEvidenceGone({ sourceQuote: null, sourceLocator: null }, sections)).toBeNull();
  });
});

describe("suggestionEvidenceGone (multi-evidence)", () => {
  const S = "src-a";
  const OTHER = "src-b";
  it("is null while one entry of this source is still found", () => {
    const ev = [{ sourceId: S, locator: "p.1", quote: "gone words here" }, { sourceId: S, locator: "p.2", quote: "Delivery within 5 business days" }];
    expect(suggestionEvidenceGone(ev, S, sections, new Set())).toBeNull();
  });

  it("an entry in another source that still exists keeps it valid", () => {
    const ev = [{ sourceId: S, locator: "p.1", quote: "gone words here" }, { sourceId: OTHER, locator: "p.3", quote: "anything" }];
    expect(suggestionEvidenceGone(ev, S, sections, new Set([OTHER]))).toBeNull();
    // The other source is gone too: flagged, with the first missing entry of this source.
    expect(suggestionEvidenceGone(ev, S, sections, new Set())).toEqual({ quote: "gone words here", locator: "p.1" });
  });

  it("no evidence in this source: not its business", () => {
    expect(suggestionEvidenceGone([{ sourceId: OTHER, locator: "p.1", quote: "x" }], S, sections, new Set())).toBeNull();
  });
});

describe("orphanedByDelete", () => {
  const S = "src-a";
  it("only when no evidence points at another source that still exists", () => {
    expect(orphanedByDelete([{ sourceId: S, locator: "p.1", quote: "q" }], S, new Set())).toBe(true);
    expect(orphanedByDelete([{ sourceId: S, locator: "p.1", quote: "q" }, { sourceId: "b", locator: "p.1", quote: "q" }], S, new Set(["b"]))).toBe(false);
    expect(orphanedByDelete([{ sourceId: S, locator: "p.1", quote: "q" }, { sourceId: "b", locator: "p.1", quote: "q" }], S, new Set())).toBe(true);
    expect(orphanedByDelete([{ sourceId: "b", locator: "p.1", quote: "q" }], S, new Set())).toBe(false);
  });
});

describe("isMerged", () => {
  const row = (v: Partial<Parameters<typeof isMerged>[0]>) => ({ status: "accepted", kind: "never" as const, inDraft: null, runId: "r1", ...v });
  it("follows in_draft, applied-on-approval kinds and the older rows' rule", () => {
    expect(isMerged(row({ inDraft: true }), "r1")).toBe(true);
    expect(isMerged(row({ inDraft: false }), "r0")).toBe(false);
    expect(isMerged(row({ kind: "limit" as never, inDraft: false }), "r1")).toBe(true);
    // Older rows (in_draft null): merged unless their run is still the latest (then they wait for a save).
    expect(isMerged(row({ inDraft: null, runId: "r0" }), "r1")).toBe(true);
    expect(isMerged(row({ inDraft: null, runId: "r1" }), "r1")).toBe(false);
    expect(isMerged(row({ status: "suggested", inDraft: true }), "r1")).toBe(false);
    expect(isMerged(row({ status: "rejected", inDraft: true }), "r1")).toBe(false);
    expect(isMerged(row({ status: "edited", inDraft: true }), "r1")).toBe(true);
  });
});

describe("where a flagged playbook item lives", () => {
  it("links to its part, play or price lists, with its text", () => {
    expect(flagItemHref("/app/x", { kind: "never", rule: "promise delivery dates", ruleHe: "" })).toBe("/app/x/setup/playbook/never");
    expect(flagItemHref("/app/x", { kind: "play_content", play: "price_hesitation" as never, content: "c" })).toBe("/app/x/setup/playbook/plays/price_hesitation");
    expect(flagItemHref("/app/x", { kind: "limit", rule: "r", ruleHe: "", maxDiscountPercent: 7, setting: "discount" })).toBe("/app/x/setup/playbook/offers");
    expect(flagItemHref("/app/x", { kind: "limit", rule: "r", ruleHe: "", maxDiscountPercent: 0, setting: "custom_pricing", sku: "A", qty: 5 })).toBe("/app/x/setup/price-lists");
    expect(flagItemHref("/app/x", { kind: "objection", objection: "Too pricey", objectionHe: "", answer: "a", answerHe: "", outcome: "" })).toBe("/app/x/setup/playbook/objections");
    expect(flagItemText({ kind: "objection", objection: "Too pricey", objectionHe: "", answer: "a", answerHe: "", outcome: "" })).toBe("Too pricey");
    expect(flagItemText({ kind: "catalog_item", sku: "S-1", plainName: "", valueLine: "Lasts 3 years" })).toBe("S-1 — Lasts 3 years");
  });
});

describe("flagCountText", () => {
  const NB = "\u00a0";
  it("singular or plural per noun, a zero part left out, a non-breaking space after each number", () => {
    expect(flagCountText(7, 1, "flags.count_approved_facts")).toEqual({ text: `7${NB}approved facts and 1${NB}playbook item`, single: false });
    expect(flagCountText(1, 3, "flags.count_facts")).toEqual({ text: `1${NB}fact and 3${NB}playbook items`, single: false });
    expect(flagCountText(0, 1, "flags.count_facts")).toEqual({ text: `1${NB}playbook item`, single: true });
    expect(flagCountText(1, 0, "flags.count_approved_facts")).toEqual({ text: `1${NB}approved fact`, single: true });
    expect(flagCountText(2, 0, "flags.count_facts")).toEqual({ text: `2${NB}facts`, single: false });
  });
});
