import { describe, expect, it } from "vitest";
import type { Playbook } from "@/db/schema";
import { defaultPlaybook, parsePlaybookRows, playbookRowsFromForm } from "@/lib/agent/playbook";
import { readPlaybookChange, storedRowsInput } from "@/lib/agent/playbook-save";
import { partOfKey } from "@/lib/agent/playbook-parts";
import { diffVersions, type Seg, type VersionContent } from "@/lib/agent/version-diff";
import { DEFAULT_QUOTE_ORDER, QUOTE_ORDERS, parseQuotePresentation, quotePresentationOf } from "@/lib/agent/quote-presentation";

const base = () => defaultPlaybook("Acme", 500);
const withQuote = (q: unknown): Playbook => ({ ...base(), quotePresentation: q } as Playbook);

describe("quotePresentationOf (absent = the default)", () => {
  it("reads the default when the key is missing or unreadable", () => {
    expect(DEFAULT_QUOTE_ORDER).toBe("items_then_totals");
    expect(quotePresentationOf(base())).toEqual({ order: "items_then_totals" });
    expect(quotePresentationOf(null)).toEqual({ order: "items_then_totals" });
    expect(quotePresentationOf(withQuote("x"))).toEqual({ order: "items_then_totals" });
    expect(quotePresentationOf(withQuote({ order: "cheapest_first", note: 3 }))).toEqual({ order: "items_then_totals" });
  });
  it("reads a stored order and note", () => {
    for (const order of QUOTE_ORDERS) expect(quotePresentationOf(withQuote({ order }))).toEqual({ order });
    expect(quotePresentationOf(withQuote({ order: "monthly_first", note: "  Setup is paid once. " }))).toEqual({ order: "monthly_first", note: "Setup is paid once." });
  });
});

describe("parser", () => {
  const errs = () => ({} as Record<string, string>);
  it("accepts the three orders; trims the note; an empty note is omitted; the default with no note is not stored", () => {
    let e = errs();
    expect(parseQuotePresentation({ order: "totals_then_items", note: "  Say  it twice. " }, e)).toEqual({ order: "totals_then_items", note: "Say it twice." });
    expect(parseQuotePresentation({ order: "monthly_first", note: "   " }, e)).toEqual({ order: "monthly_first" });
    expect(parseQuotePresentation({ order: "items_then_totals", note: "" }, e)).toBeUndefined();
    expect(parseQuotePresentation({ order: "items_then_totals", note: "VAT included." }, e)).toEqual({ order: "items_then_totals", note: "VAT included." });
    expect(e).toEqual({});
    e = errs();
    expect(parseQuotePresentation({ order: "nope", note: "" }, e)).toBeUndefined();
    expect(e).toEqual({ "quotePresentation.order": "Choose how the agent presents a quote." });
    e = errs();
    expect(parseQuotePresentation({ order: "monthly_first", note: "x".repeat(201) }, e)).toBeUndefined();
    expect(e).toEqual({ "quotePresentation.note": "Use 200 characters or fewer." });
    e = errs();
    expect(parseQuotePresentation({ order: "monthly_first", note: "x".repeat(200) }, e)).toEqual({ order: "monthly_first", note: "x".repeat(200) });
  });

  it("parsePlaybookRows: stores it only when sent and not the default; refuses bad values", () => {
    const input = storedRowsInput(base());
    const none = parsePlaybookRows(input);
    expect(none.ok && "quotePresentation" in none.value).toBe(false);
    const set = parsePlaybookRows({ ...input, quotePresentation: { order: "monthly_first", note: "Monthly first." } });
    expect(set.ok && set.value.quotePresentation).toEqual({ order: "monthly_first", note: "Monthly first." });
    const def = parsePlaybookRows({ ...input, quotePresentation: { order: "items_then_totals", note: "" } });
    expect(def.ok && "quotePresentation" in def.value).toBe(false);
    expect(parsePlaybookRows({ ...input, quotePresentation: { order: "bogus", note: "" } })).toEqual({ ok: false, errors: { "quotePresentation.order": "Choose how the agent presents a quote." } });
  });

  it("reads the form inputs; errors belong to How a deal closes", () => {
    expect(playbookRowsFromForm([["quotePresentation.order", "monthly_first"], ["quotePresentation.note", "n"]]).quotePresentation).toEqual({ order: "monthly_first", note: "n" });
    expect(playbookRowsFromForm([["goal", "g"]]).quotePresentation).toBeUndefined();
    expect(partOfKey("quotePresentation.order")).toBe("close");
    expect(partOfKey("quotePresentation.note")).toBe("close");
  });

  it("readPlaybookChange reads the change from the browser (strings only)", () => {
    expect(readPlaybookChange({ kind: "quotePresentation", order: "monthly_first", note: "n" })).toEqual({ kind: "quotePresentation", order: "monthly_first", note: "n" });
    expect(readPlaybookChange({ kind: "quotePresentation", order: "monthly_first" })).toEqual({ kind: "quotePresentation", order: "monthly_first", note: "" });
    expect(readPlaybookChange({ kind: "quotePresentation", order: 3 })).toBeNull();
  });
});

describe("Compare versions (in words)", () => {
  const opts = { platformDetails: false, voiceModel: { before: "m", after: "m" } };
  const version = (playbook: Playbook): VersionContent => ({ playbook, model: "claude-x", effort: "medium", voiceSettings: null });
  const text = (segs: Seg[] | null) => (segs ?? []).map((s) => s.text).join("");
  const rows = (a: Playbook, b: Playbook) => diffVersions(version(a), version(b), opts).map((r) => [r.area, r.item, r.kind, text(r.before), text(r.after)]);

  it("absent and the default compare equal", () => {
    expect(rows(base(), withQuote({ order: "items_then_totals" }))).toEqual([]);
  });
  it("an order change and a note, in words under How a deal closes", () => {
    expect(rows(base(), withQuote({ order: "totals_then_items", note: "Say it twice." }))).toEqual([
      ["close", "How we present a quote", "changed", "Items first, then totals", "Totals first, then items"],
      ["close", "How we present a quote · Note for the agent", "added", "", "Say it twice."],
    ]);
    expect(rows(withQuote({ order: "monthly_first" }), base())).toEqual([
      ["close", "How we present a quote", "changed", "Monthly price first", "Items first, then totals"],
    ]);
  });
});
