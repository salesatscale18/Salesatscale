/** Shared sales rules (README.md): pure, channel-neutral; the voice lean prompt uses them today, chat later. Also the quote said as its price logic (quote-words.ts). */
export {
  CALLBACK_WHEN_STUCK, PRICE_ASKED_AGAIN, PRICE_BEFORE_QUOTE, priceAskedAgainRule, priceBeforeQuoteRule, ruleLine, SALES_RULES, TOO_EXPENSIVE_VALUE_FIRST, type SalesRule,
} from "./rules";
export { PriceAskCounter, priceAskStep, UNIT_PRICES_FROM_ASK, unitPricesFromAsk, type PriceAskStep, type UnitPricesWhen } from "./price-ask";
export { looksLikePriceQuestion, PRICE_FIGURE_HELD, withoutPriceFigures } from "./price-words";
export {
  amountSaid, beforeVat, includingVat, isFreeItem, mainProducts, QUOTE_WORDS_ORDER_LABEL, quoteItems, quoteWords, setWords,
  type QuoteItem, type QuotePriceParts, type QuoteWords, type QuoteWordsInput, type QuoteWordsLanguage, type QuoteWordsLine,
} from "./quote-words";
/** Whether a volume price is relevant now, what the buyer said about quantity and volume, and the next cheaper tier after a quote (volume.ts; volume_prices). */
export {
  BETTER_PRICE_WORDS, nextTierFor, nextTierRelevant, nextTiersFor, VOLUME_NEAR_SHARE, VOLUME_WORDS, volumeAskOf, volumeRelevant,
  type NextTier, type NextTierLine, type NextTierPrice, type TiersBySku, type VolumeAsk,
} from "./volume";
/** Sales settings (settings.ts): each company-configurable sales behaviour, defined once; the resolver and validator. */
export {
  DEFAULT_SALES_SETTINGS, nonDefaultSalesSettings, resolveSalesSettings, SALES_SETTINGS, salesSettingDef, salesSettingsSummary, validateSalesSettings,
  type SalesSettingDef, type SalesSettingGroup, type SalesSettingKey, type SalesSettingOption, type SalesSettings, type SalesSettingsInput, type SalesSettingValue,
} from "./settings";
/** "Write your own" for a said setting (settings.ts, said.ts): the own-text value, its cleaning, the resolved text, the save refusals, the frame sentence; the many-questions threshold. */
export { cleanOwnText, manyQuestionsFrom, OWN_TEXT_MESSAGES, OWN_TEXT_VALUE, settingTextOf, type SalesSettingTexts } from "./settings";
export { ownTextFrame } from "./said";
/** Conversation stage definitions (stages.ts): the six default stages as data, a company's overrides, the validator and resolver. */
export {
  DEFAULT_STAGES, resolveStages, SALES_STAGE_IDS, SALES_STAGES, salesStageDef, STAGE_LIMITS, stageGoalLine, stageOf, stageQuestionsLine, stagesOverridden, stagesSummary,
  validateStageOverrides, withStageDefinitions, type ResolvedStage, type SalesStageDef, type SalesStageId, type StageOverride, type StageOverrides, type StageTexts,
} from "./stages";
/** The VAT wording of the settings amounts_said and mention_vat (vat-words.ts): the generated prompt line, rule clause and basis part. */
export { amountsIncludeVat, unitPricesVatClause, vatAlwaysMentioned, vatBasisPart, vatLine, vatMentionFact, type VatSettings } from "./vat-words";
/** The conversation flow as data (flow.ts): the step types, DEFAULT_FLOW (today's six stages and cascade), resolveFlow (a stored flow that passes the check, else the default), resolveSteps (the steps that are on, numbered, with their texts), the flow map sentence and the flow check (validateFlow). */
export {
  ACTION_IDS, DEFAULT_FLOW, DEFAULT_STEP_PARAMS, doneWhenOf, enterWhenOf, exchangesForQuestions, FLOW_CHECK_MESSAGES, FLOW_OUTCOMES, FLOW_PARAM_LIMITS, FLOW_QUESTION_BUDGET, flowMapSentence,
  quoteOnlyProblem, resolveFlow, resolveSteps, STEP_DEFAULTS, STEP_KINDS, stepOn, stepParamsOf, validateFlow, validateFlowParams,
  type ActionId, type Cond, type DoneWhenContext, type Flow, type FlowCheck, type FlowCheckContext, type FlowOutcome, type FlowStep, type NoParams, type QuoteCloseParams,
  type RecommendParams, type ResolvedStep, type StepId, type StepKind, type StepVariant,
  type StepParamsByKind, type StepParamsPatch, type StoredFlow, type UnderstandParams,
} from "./flow";
/** Which sale play's card belongs to which step kind (step-cards.ts): one platform table, read through lib/agent/step-content.ts. */
export { STEP_CARD_PLAYS, stepCardPlays, type StepCardPlay } from "./step-cards";
