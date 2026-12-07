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
import { isQuoteMessageText } from "@/lib/agent/quote-message";
import { quoteCardLinks } from "@/lib/agent/quote-card";
import { offerRef } from "@/lib/agent/offer-records";
import { priceApprovalText } from "@/lib/agent/price-approval";
import { previewText } from "@/lib/conversations/preview";
import { quoteRef } from "@/lib/chat/continuation";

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

describe("T-n on the chat and buyer side; real quotes unchanged", () => {
  it("the quote message headline counts as a quote message in both forms", () => {
    expect(isQuoteMessageText("*Quote T-1*\n1 × Hub: ₪660")).toBe(true);
    expect(isQuoteMessageText("*Quote Q-1001*\n1 × Hub: ₪660")).toBe(true);
    expect(isQuoteMessageText("*Quote X-1*\n")).toBe(false);
  });

  it("card links read T- results back as the test quote's stored number", () => {
    const links = quoteCardLinks([
      { name: "create_quote", outcome: "ok", conversationId: "c", result: { quote: "T-1 v2", quote_id: "q", quote_version: 2, quote_message_id: "m1" } },
      { name: "create_quote", outcome: "ok", conversationId: "c", result: { quote: "Q-1001 v1", quote_message_id: "m2" } },
    ]);
    expect(links).toEqual([
      { messageId: "m1", conversationId: "c", quoteId: "q", number: 1001, isTest: true, version: 2, held: false, headline: null },
      { messageId: "m2", conversationId: "c", quoteId: null, number: 1001, version: 1, held: false, headline: null },
    ]);
  });

  it("offer refs, price approval, inbox preview and the continuation ref", () => {
    expect(offerRef({ id: "OF-1", terms: "3%", quoteNumber: 1001, quoteVersion: 1, quoteTest: true }).quote).toBe("T-1 v1");
    expect(offerRef({ id: "OF-1", terms: "3%", quoteNumber: 1001, quoteVersion: 1 }).quote).toBe("Q-1001 v1");
    expect(priceApprovalText({ number: 1002, isTest: true })).toContain("T-2");
    expect(priceApprovalText({ number: 1002 })).toContain("Q-1002");
    expect(previewText("", { quote: { number: 1003, version: 2, isTest: true } })).toContain("T-3 v2");
    expect(previewText("", { quote: { number: 1003, version: 1 } })).toContain("Q-1003");
    expect(quoteRef(1001, 1, true)).toBe("T-1");
    expect(quoteRef(1001, 2)).toBe("Q-1001 v2");
  });
});
