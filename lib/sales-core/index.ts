/** Shared sales rules (README.md): pure, channel-neutral; the voice lean prompt uses them today, chat later. Also the quote said as its price logic (quote-words.ts). */
export { CALLBACK_WHEN_STUCK, PRICE_ASKED_AGAIN, PRICE_BEFORE_QUOTE, priceAskedAgainRule, ruleLine, SALES_RULES, TOO_EXPENSIVE_VALUE_FIRST, type SalesRule } from "./rules";
export { PriceAskCounter, priceAskStep, UNIT_PRICES_FROM_ASK, type PriceAskStep } from "./price-ask";
export { looksLikePriceQuestion, PRICE_FIGURE_HELD, withoutPriceFigures } from "./price-words";
export {
  beforeVat, isFreeItem, mainProducts, QUOTE_WORDS_ORDER_LABEL, quoteItems, quoteWords, setWords,
  type QuoteItem, type QuoteWords, type QuoteWordsInput, type QuoteWordsLanguage, type QuoteWordsLine,
} from "./quote-words";
/** Sales settings (settings.ts): each company-configurable sales behaviour, defined once; the resolver and validator. */
export {
  DEFAULT_SALES_SETTINGS, nonDefaultSalesSettings, resolveSalesSettings, SALES_SETTINGS, salesSettingDef, salesSettingsSummary, validateSalesSettings,
  type SalesSettingDef, type SalesSettingGroup, type SalesSettingKey, type SalesSettingOption, type SalesSettings, type SalesSettingsInput, type SalesSettingValue,
} from "./settings";
/** The VAT wording of the settings amounts_said and mention_vat (vat-words.ts): the generated prompt line and rule clause. */
export { unitPricesVatClause, vatLine, type VatSettings } from "./vat-words";
