/**
 * Quote labels (owner, Dec 2026): a test quote is "T-n" everywhere, a real one "Q-n". One builder (quoteNumberLabel /
 * quoteRefLabel) and one reader (parseQuoteRef); both directions must agree. No model, no database.
 */
import { describe, expect, it } from "vitest";
import {
  findQuoteRefs,
  matchesQuoteRef,
  parseQuoteRef,
  quoteNumberLabel,
  quoteRefLabel,
} from "@/lib/quotes/numbers";

describe("quote labels", () => {
  it("builds Q- for real quotes and T- for test quotes", () => {
    expect(quoteNumberLabel(1001, false)).toBe("Q-1001");
    expect(quoteNumberLabel(1001, true)).toBe("T-1");
    expect(quoteRefLabel(1003, 2, false)).toBe("Q-1003 v2");
    expect(quoteRefLabel(1003, 1, true)).toBe("T-3 v1");
  });

  it("parses both forms back to the stored number and sequence", () => {
    expect(parseQuoteRef("T-3 v2")).toEqual({ number: 1003, isTest: true, version: 2 });
    expect(parseQuoteRef("Q-1001 v1")).toEqual({ number: 1001, isTest: false, version: 1 });
    expect(parseQuoteRef("T-3")).toEqual({ number: 1003, isTest: true, version: null });
    expect(parseQuoteRef("Q-1001")).toEqual({ number: 1001, isTest: false, version: null });
    expect(parseQuoteRef("q1001")).toEqual({ number: 1001, isTest: false, version: null });
    expect(parseQuoteRef("1001")).toEqual({ number: 1001, isTest: null, version: null });
    expect(parseQuoteRef("quote one")).toBeNull();
    expect(parseQuoteRef("")).toBeNull();
  });

  it("round-trips every label", () => {
    for (const isTest of [false, true]) {
      for (const n of [1001, 1002, 1010, 1999, 2500]) {
        for (const v of [1, 2, 7]) {
          expect(parseQuoteRef(quoteRefLabel(n, v, isTest))).toEqual({ number: n, isTest, version: v });
          expect(parseQuoteRef(quoteNumberLabel(n, isTest))).toEqual({ number: n, isTest, version: null });
        }
      }
    }
  });

  it("keeps the two sequences apart when matching a lead's quotes", () => {
    const realQ = { number: 1001, isTest: false };
    const testQ = { number: 1001, isTest: true };
    const t1 = parseQuoteRef("T-1")!;
    const q1001 = parseQuoteRef("Q-1001")!;
    expect(matchesQuoteRef(testQ, t1)).toBe(true);
    expect(matchesQuoteRef(realQ, t1)).toBe(false);
    expect(matchesQuoteRef(realQ, q1001)).toBe(true);
    expect(matchesQuoteRef(testQ, q1001)).toBe(false);
    // A bare number names either.
    expect(matchesQuoteRef(testQ, parseQuoteRef("1001")!)).toBe(true);
  });

  it("finds every reference in free text, in order", () => {
    const refs = findQuoteRefs("Sent T-1 v1 and then Q-1002 v3; T-12 next. Not QT-5 or Q-.");
    expect(refs.map((r) => r.label)).toEqual(["T-1 v1", "Q-1002 v3", "T-12"]);
    expect(refs[0]).toMatchObject({ number: 1001, isTest: true, version: 1 });
    expect(refs[1]).toMatchObject({ number: 1002, isTest: false, version: 3 });
    expect(refs[2]).toMatchObject({ number: 1012, isTest: true, version: null });
  });
});
