/**
 * V2 chat follows the sales setting `unit_prices_when` (plan step 4), as a voice call does (lib/voice-guarded): the
 * server's price step (chatPriceStep), the `next` texts (chatPriceNext), the per-turn "## Price question" block, the
 * two price rules of the stable prompt and the stage block's price line. `second_ask` (the default) and no settings:
 * today's text, byte for byte. Pure: no database, no model.
 */
import { describe, expect, it } from "vitest";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { chatStablePromptV2 } from "@/lib/agent/v2/prompt";
import { CHAT_PRICE_NEXT, chatPriceNext, chatPriceStep, priceQuestionBlock, type ChatPriceStep, type MissingField } from "@/lib/agent/v2/price-ask";
import { PRICES_WITH_QUOTE_LINE, stageBlockV2, NO_DONE } from "@/lib/agent/v2/stage";
import { NO_STAGE_FACTS } from "@/lib/agent/core/stage";
import {
  DEFAULT_SALES_SETTINGS, PRICE_ASKED_AGAIN, PRICE_BEFORE_QUOTE, priceAskedAgainRule, priceBeforeQuoteRule, ruleLine, type UnitPricesWhen,
} from "@/lib/sales-core";

const seller = { tradeName: "Acme", currency: "ILS", languages: ["en", "he"] };
const pb = defaultPlaybook("Acme", 500);
const withSettings = (settings: Record<string, string>) => ({ ...pb, settings }) as typeof pb;
const SITES: MissingField[] = [{ label: "Number of sites", asked: 1 }];
const OPTIONS: UnitPricesWhen[] = ["up_front", "second_ask", "with_quote_only"];
const CALLBACK = "; if they would rather not say now, offer a call back from the team or carry on with what they want to know";

describe("chat price step by unit_prices_when", () => {
  it("nothing missing: the quote, in every option, on every ask", () => {
    for (const when of [undefined, ...OPTIONS]) for (const asks of [1, 2, 3]) expect(chatPriceStep(asks, [], when)).toEqual({ kind: "quote" });
  });

  it("second_ask (and absent): ask first, unit prices from the second", () => {
    for (const when of [undefined, "second_ask" as const]) {
      expect(chatPriceStep(1, SITES, when)).toEqual({ kind: "ask_missing", missing: ["Number of sites"] });
      expect(chatPriceStep(2, SITES, when)).toEqual({ kind: "unit_prices", missing: ["Number of sites"] });
    }
  });

  it("up_front: unit prices from the first ask", () => {
    expect(chatPriceStep(1, SITES, "up_front")).toEqual({ kind: "unit_prices", missing: ["Number of sites"] });
    expect(chatPriceStep(2, SITES, "up_front")).toEqual({ kind: "unit_prices", missing: ["Number of sites"] });
  });

  it("with_quote_only: never unit prices, however often asked", () => {
    for (const asks of [1, 2, 5]) expect(chatPriceStep(asks, SITES, "with_quote_only")).toEqual({ kind: "ask_missing", missing: ["Number of sites"] });
  });

  it("every field missing asked twice: the quote on an assumption, in every option", () => {
    const twice: MissingField[] = [{ label: "Number of sites", asked: 2 }];
    for (const when of OPTIONS) expect(chatPriceStep(1, twice, when)).toEqual({ kind: "assume", missing: ["Number of sites"] });
  });
});

describe("chat price next by unit_prices_when", () => {
  const ask: ChatPriceStep = { kind: "ask_missing", missing: ["Number of sites"] };
  const unit: ChatPriceStep = { kind: "unit_prices", missing: ["Number of sites"] };

  it("the default and up_front keep today's texts", () => {
    for (const s of [undefined, DEFAULT_SALES_SETTINGS, { ...DEFAULT_SALES_SETTINGS, unit_prices_when: "up_front" as const }]) {
      expect(chatPriceNext(ask, true, s, 1)).toBe(CHAT_PRICE_NEXT.ask(["Number of sites"]));
      expect(chatPriceNext(ask, true, s, 3)).toBe(CHAT_PRICE_NEXT.ask(["Number of sites"]));
      expect(chatPriceNext(unit, true, s, 1)).toBe(CHAT_PRICE_NEXT.unitPrices(["Number of sites"], s));
      expect(chatPriceNext({ kind: "quote" }, true, s, 1)).toBe(CHAT_PRICE_NEXT.quote);
    }
  });

  it("with_quote_only: the exact price comes with the quote; from the second ask also a call back or carry on", () => {
    const s = { ...DEFAULT_SALES_SETTINGS, unit_prices_when: "with_quote_only" as const };
    expect(chatPriceNext(ask, true, s, 1)).toBe("say the exact price comes with the quote, and ask for what it still needs, in your own words, so you can make it (still missing for the quote: Number of sites)");
    expect(chatPriceNext(ask, true, s, 2)).toBe(`say the exact price comes with the quote, and ask for what it still needs, in your own words, so you can make it (still missing for the quote: Number of sites)${CALLBACK}`);
    expect(chatPriceNext({ kind: "quote" }, true, s, 2)).toBe(CHAT_PRICE_NEXT.quote);
  });

  it("W2 to W4 (owner-approved wording, 15 Dec 2026): everything still missing, as a comma list; never \"A and B\" or \"one question\"", () => {
    const two = ["Business type", "Number of sites"];
    const tail = "(still missing for the quote: Business type, Number of sites)";
    expect(CHAT_PRICE_NEXT.ask(two)).toBe(`ask for what the quote still needs, in your own words, saying it is so you can give the price ${tail}`);
    expect(CHAT_PRICE_NEXT.unitPrices(two)).toBe(
      `give the unit prices (price_question.unit_prices) as plain amounts, with no VAT words (not even "before VAT") unless the buyer asked about VAT, and briefly how a total is built from them, then ask for what the quote still needs ${tail}`,
    );
    expect(CHAT_PRICE_NEXT.withQuote(two)).toBe(`say the exact price comes with the quote, and ask for what it still needs, in your own words, so you can make it ${tail}`);
    expect(CHAT_PRICE_NEXT.withQuote(two, true)).toBe(`say the exact price comes with the quote, and ask for what it still needs, in your own words, so you can make it ${tail}${CALLBACK}`);
    const all = [CHAT_PRICE_NEXT.ask(two), CHAT_PRICE_NEXT.unitPrices(two), CHAT_PRICE_NEXT.withQuote(two), CHAT_PRICE_NEXT.withQuote(two, true)];
    for (const t of all) {
      expect(t).not.toContain("Business type and Number of sites");
      expect(t).not.toMatch(/one (short )?question/);
    }
    // The assumption is no question: its sentence keeps "A and B" (unchanged).
    expect(CHAT_PRICE_NEXT.assume(two)).toBe("make the quote now on a stated assumption for Business type and Number of sites (create_quote with assumed), and say the assumption in one short clause");
  });
});

describe("the per-turn price block by unit_prices_when", () => {
  it("second_ask: today's block, byte for byte", () => {
    for (const [asks, counted] of [[1, true], [1, false], [2, true], [2, false]] as const) {
      expect(priceQuestionBlock(asks, counted, SITES, DEFAULT_SALES_SETTINGS)).toBe(priceQuestionBlock(asks, counted, SITES));
    }
  });

  it("up_front: the first ask gives the unit prices", () => {
    const s = { ...DEFAULT_SALES_SETTINGS, unit_prices_when: "up_front" as const };
    expect(priceQuestionBlock(1, true, SITES, s)).toContain("this message included (counted by the app). Now: give the unit prices (price_question.unit_prices)");
    expect(priceQuestionBlock(1, true, SITES, s)).toContain("(record price_asked with update_deal_state: its result gives them)");
  });

  it("with_quote_only: no unit prices; the price comes with the quote, from the second ask the call back", () => {
    const s = { ...DEFAULT_SALES_SETTINGS, unit_prices_when: "with_quote_only" as const };
    const first = priceQuestionBlock(1, true, SITES, s);
    expect(first).toContain("Now: say the exact price comes with the quote, and ask for what it still needs, in your own words, so you can make it (still missing for the quote: Number of sites). ");
    expect(first).not.toContain("unit prices");
    expect(priceQuestionBlock(1, false, SITES, s)).toContain(`If they ask again now: say the exact price comes with the quote, and ask for what it still needs, in your own words, so you can make it (still missing for the quote: Number of sites)${CALLBACK}. `);
    expect(priceQuestionBlock(2, true, SITES, s)).toContain(`Now: say the exact price comes with the quote, and ask for what it still needs, in your own words, so you can make it (still missing for the quote: Number of sites)${CALLBACK}. `);
  });
});

describe("the stable prompt's price rules by unit_prices_when", () => {
  it("absent or second_ask: today's prompt, byte for byte", () => {
    const def = chatStablePromptV2(pb, seller);
    expect(chatStablePromptV2(withSettings({ unit_prices_when: "second_ask" }), seller)).toBe(def);
    expect(chatStablePromptV2(withSettings({ ...DEFAULT_SALES_SETTINGS }), seller)).toBe(def);
    expect(def).toContain(`${ruleLine(PRICE_BEFORE_QUOTE)}\n${ruleLine(PRICE_ASKED_AGAIN)}\n`);
  });

  it("a VAT setting with second_ask keeps price_before_quote as today", () => {
    const p = chatStablePromptV2(withSettings({ amounts_said: "including_vat" }), seller);
    expect(p).toContain(ruleLine(PRICE_BEFORE_QUOTE));
  });

  for (const when of ["up_front", "with_quote_only"] as const) {
    it(`${when}: both rules come from the shared generators`, () => {
      const p = chatStablePromptV2(withSettings({ unit_prices_when: when }), seller);
      expect(p).toContain(`${ruleLine(priceBeforeQuoteRule(DEFAULT_SALES_SETTINGS, when))}\n${ruleLine(priceAskedAgainRule(DEFAULT_SALES_SETTINGS, when))}\n`);
      expect(p).not.toContain(ruleLine(PRICE_BEFORE_QUOTE));
      expect(p).not.toContain(ruleLine(PRICE_ASKED_AGAIN));
    });
  }

  it("up_front says never a typical or example total; with_quote_only says no unit prices before the quote", () => {
    expect(chatStablePromptV2(withSettings({ unit_prices_when: "up_front" }), seller)).toContain("never a typical or example total");
    expect(chatStablePromptV2(withSettings({ unit_prices_when: "with_quote_only" }), seller)).toContain("No unit prices or totals before the quote.");
  });
});

describe("the stage block's price line by unit_prices_when", () => {
  const base = { ...NO_STAGE_FACTS, playbook: pb, fields: { _price_asked: { value: "yes", provenance: "buyer" as const, updatedAt: "2026-12-05T00:00:00.000Z" } }, agentMessages: 1, done: NO_DONE };

  it("absent, second_ask and up_front: today's line", () => {
    const today = stageBlockV2(base).block;
    expect(today).toContain("Prices: allowed (from the tools).");
    for (const when of ["second_ask", "up_front"] as const) expect(stageBlockV2({ ...base, unitPricesWhen: when }).block).toBe(today);
  });

  it("with_quote_only: only with the quote, until a quote is made", () => {
    expect(stageBlockV2({ ...base, unitPricesWhen: "with_quote_only" }).block).toContain(PRICES_WITH_QUOTE_LINE);
    expect(stageBlockV2({ ...base, quote: "ready" as const, unitPricesWhen: "with_quote_only" }).block).toContain("Prices: allowed (from the tools).");
  });
});
