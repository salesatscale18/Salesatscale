/** The buyer's words read for the price rules (lib/sales-core/price-words.ts): price questions and money figures. Pure. */
import { describe, expect, it } from "vitest";
import { looksLikePriceQuestion, PRICE_FIGURE_HELD, withoutPriceFigures } from "@/lib/sales-core";

const ASKS_EN = [
  "How much does this cost?",
  "How much does it cost",
  "I just want a rough idea of the price first. How much is it?",
  "I just want a rough idea of the price first.",
  "how much is it",
  "How much for two sites?",
  "How much would six sensors be?",
  "OK, and how much do we need to pay for that?",
  "What's the price?",
  "What is the price of the sensor?",
  "So what are your prices?",
  "And what would the cost be for two kitchens?",
  "What would it cost?",
  "What would that come to?",
  "What does the hub cost?",
  "What do you charge per month?",
  "What's your best price?",
  "Price?",
  "And the pricing?",
  "Can you give me a price?",
  "Could you tell me the cost first?",
  "Just send me a quote.",
  "Quote me for three sites.",
  "Give me a ballpark.",
  "Any idea of the cost?",
  "I want to know the price.",
  "We'd like to know the pricing before we go on.",
  "I need a quote for my two branches.",
  "Just the price, please.",
  "How expensive is it?",
  "Is there a price list?",
  "Roughly what are we talking about cost-wise? What's the cost?",
  "It sounds expensive. How much exactly?",
];

const NOT_ASKS_EN = [
  "That's too expensive.",
  "It is too expensive for us.",
  "Isn't that too expensive?",
  "Hmm, that's pricey.",
  "We can't afford that right now.",
  "That's over our budget.",
  "Do you have something cheaper?",
  "We already talked about the price with your colleague.",
  "The price is fine.",
  "Price isn't an issue for us.",
  "What I like is the price.",
  "Does the price include installation?",
  "Is VAT included in the price?",
  "We need a better price.",
  "Can you give me a discount on the price?",
  "How much time does installation take?",
  "How much space does the hub need?",
  "How much battery does it use?",
  "How much does it weigh?",
  "How many sensors do I need?",
  "We have two sites and six fridges.",
  "Yes, that sounds good.",
  "I like it very much.",
  "",
];

const ASKS_HE = [
  "כמה זה עולה?",
  "כמה זה עולה",
  "כמה עולה החיישן?",
  "וכמה עולה ההתקנה?",
  "כמה זה יעלה לי?",
  "כמה זה?",
  "כמה כסף זה?",
  "כמה אתם לוקחים על זה?",
  "כמה זה יוצא בסוף?",
  "מה המחיר?",
  "אז מה המחיר",
  "מה המחירים שלכם?",
  "מה העלות של המערכת?",
  "תן לי מחיר",
  "תגידי לי את המחיר בבקשה",
  "אפשר הצעת מחיר?",
  "אני רוצה לדעת את המחיר קודם",
  "רק המחיר בבקשה",
  "בערך כמה?",
  "סדר גודל של מחיר?",
  "והמחיר?",
  "מחיר?",
];

const NOT_ASKS_HE = [
  "זה יקר מדי",
  "זה יקר לנו",
  "יותר מדי בשבילנו",
  "אין לנו תקציב לזה עכשיו",
  "יש משהו זול יותר?",
  "כבר דיברנו על המחיר",
  "המחיר בסדר",
  "המחיר כולל התקנה?",
  "המחיר כולל מע\"מ?",
  "אנחנו צריכים מחיר טוב יותר",
  "כמה חיישנים אני צריך?",
  "יש לנו שני סניפים ושישה מקררים",
  "כן, נשמע טוב",
];

describe("looksLikePriceQuestion", () => {
  it.each(ASKS_EN)("English ask: %s", (line) => expect(looksLikePriceQuestion(line)).toBe(true));
  it.each(NOT_ASKS_EN)("English, not an ask: %s", (line) => expect(looksLikePriceQuestion(line)).toBe(false));
  it.each(ASKS_HE)("Hebrew ask: %s", (line) => expect(looksLikePriceQuestion(line)).toBe(true));
  it.each(NOT_ASKS_HE)("Hebrew, not an ask: %s", (line) => expect(looksLikePriceQuestion(line)).toBe(false));
  it("typographic quotes and spacing do not matter", () => {
    expect(looksLikePriceQuestion("  What’s   the   price? ")).toBe(true);
    expect(looksLikePriceQuestion("That’s too expensive.")).toBe(false);
  });
});

describe("withoutPriceFigures", () => {
  it("holds back money figures, in English and Hebrew; a percentage or a count stays", () => {
    expect(withoutPriceFigures("The sensor is 590 ILS, the hub ₪660 plus 90 shekels a month.")).toEqual({
      text: `The sensor is ${PRICE_FIGURE_HELD}, the hub ${PRICE_FIGURE_HELD} plus ${PRICE_FIGURE_HELD} a month.`, found: true,
    });
    expect(withoutPriceFigures("Setup costs $1,200 or NIS 4,000.").text).toBe(`Setup costs ${PRICE_FIGURE_HELD} or ${PRICE_FIGURE_HELD}.`);
    expect(withoutPriceFigures("החיישן עולה 590 ש\"ח ולא כולל מע\"מ").text).toBe(`החיישן עולה ${PRICE_FIGURE_HELD} ולא כולל מע"מ`);
    expect(withoutPriceFigures("ההתקנה 250 שקלים").text).toBe(`ההתקנה ${PRICE_FIGURE_HELD}`);
    expect(withoutPriceFigures("Prices are in ILS and do not include VAT (18%).")).toEqual({ text: "Prices are in ILS and do not include VAT (18%).", found: false });
    expect(withoutPriceFigures("One gateway handles up to 30 sensors.").found).toBe(false);
  });
});
