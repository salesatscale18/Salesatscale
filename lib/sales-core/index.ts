/** Shared sales rules (README.md): pure, channel-neutral; the voice lean prompt uses them today, chat later. */
export { CALLBACK_WHEN_STUCK, PRICE_ASKED_AGAIN, PRICE_BEFORE_QUOTE, ruleLine, SALES_RULES, TOO_EXPENSIVE_VALUE_FIRST, type SalesRule } from "./rules";
export { PriceAskCounter, priceAskStep, UNIT_PRICES_FROM_ASK, type PriceAskStep } from "./price-ask";
export { looksLikePriceQuestion, PRICE_FIGURE_HELD, withoutPriceFigures } from "./price-words";
