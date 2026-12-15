# lib/sales-core: shared sales rules

One source for how the agent sells, on every channel (owner, 4 Dec 2026; agreed between the voice and chat (MVP)
sessions, owned jointly). Changes to a rule's wording are agent-facing and need the owner's OK.

- **Pure**: no database, no I/O, no channel wording. Rules say "the buyer", "the conversation", "say".
- **One rule, one constant** (`rules.ts`), with a stable `key` and its `text`; `ruleLine()` makes it one prompt line.
- **A channel adds only a thin layer** (for example spoken style on a call) and never restates a rule in other words.
- **Server-side logic** that a rule needs is here too when it is pure (`price-ask.ts`: what a price question opens,
  and the count of price questions, kept by the server, never by the model's memory; `price-words.ts`: whether a
  buyer line asks the price, in English or Hebrew (`looksLikePriceQuestion`), and money figures held back from a text
  (`withoutPriceFigures`)).
- **A quote said as its price logic** (`quote-words.ts`, `quoteWords`; owner, 4 Dec 2026): the unit price of each main
  priced product (products, not services or zero-price items; a quote with only services: its priced items), then the
  quantities, then a total per charge type (one-time, monthly or yearly), in the seller's order ("how we present a
  quote": items then totals, totals first, monthly first), the discount worded on the first total. Every amount before
  VAT (`beforeVat`: a price list that includes VAT has the VAT taken out) and no VAT word in what is said; the VAT
  stays as facts (`vat`) for a buyer who asks. English or Hebrew labels; amounts and quantities come from formatters
  the channel passes (`money`, `count`): voice passes words, chat can pass figures ("₪590").
  `priceParts` gives the same figures as labelled groups with no order between them (each item with its price for the
  quantity, the unit prices, the quantities, the totals), for a channel that presents the price by a text (the
  company's, or the platform default) instead of the seller's order.
- Tests: `tests/unit/sales-core.test.ts` (texts, channel-neutral wording, this README),
  `tests/unit/sales-core-quote-words.test.ts` (the quote's price logic, with figures and with words) and
  `tests/integration/voice-lean.test.ts` (the voice lean prompt and the price questions on a call).

**Chat (V2, lib/agent/v2, the chat session's area) uses the rules too** since 4 Dec 2026 ("chat lean"): its stable
prompt imports the same constants instead of its own wording (see "Who uses what").

## Rules

### `price_before_quote` (`PRICE_BEFORE_QUOTE`, title "Price before the quote")

> When the buyer asks the price and there is no quote yet: if you have what the quote needs, say you will give the exact price in a moment and make the quote right away. If something it needs is missing (a field still missing for a quote, or how many of an item), ask for exactly that, in your own words, saying it is so you can give them the price.

What the quote needs comes from what the quote requires for this seller's products (the seller's "needed for the
quote" fields and the quantities of the items), never from example wording written for one product.

### `price_asked_again` (`PRICE_ASKED_AGAIN`, title "Price asked again")

> Asked again without that information: you may give the unit prices (each item and any monthly fee; they are before VAT, and VAT is not mentioned unless the buyer asks) and briefly how the total is built; never refuse or stall a buyer who wants to move ahead. Unit prices only from a tool result, never from memory or these instructions.

Server side: `priceAskStep(asks, missing, when?)` and `PriceAskCounter` (`price-ask.ts`). From the second price question
(`UNIT_PRICES_FROM_ASK`) with something still missing, the unit prices (before VAT) are released by a tool result.
`when` is the setting `unit_prices_when` (absent: `second_ask`, the above); see "What `unit_prices_when` does" below.
Before VAT is the norm (owner, 4 Dec 2026): what the agent says carries no VAT words; the VAT basis stays a fact for a
buyer who asks.
The count comes from the buyer's own words too (`looksLikePriceQuestion`), not only from the agent's record of the
question: one ask per buyer line either way.

### `callback_when_stuck` (`CALLBACK_WHEN_STUCK`, title "Callback when stuck")

> When the conversation hits a wall and going on without a person would likely lose the sale (the same objection after its steps are used up, clear frustration, or a question with no approved answer that blocks the sale), offer a call back from someone on the team; book it (request_callback) only if the buyer agrees. The seller's own hand-over rule (playbook) comes first. A question with no approved answer: say you will check (ask_team, silent), keep going, and offer the callback only if that answer blocks the sale.

### `too_expensive_value_first` (`TOO_EXPENSIVE_VALUE_FIRST`, title "Too expensive: the value case first")

> When the buyer says the price is too high: first find which kind of concern it is. Then make the value case: set the price against what the problem costs them, in their own numbers or approved information (another offer: what this price includes that the other may not). Only if they still object after that, a smaller first step or a discount as a trade. A buyer who asks for a discount or a smaller option may get the trade at once. A seller's own card replaces this order.

The platform default ORDER of the "Too expensive" card (owner, 4 Dec 2026), as a description: no mechanism of its
own. A channel follows it through its card's moves, in order, with their kinds (understand, answer, concession) and
the gate that opens concessions only after a move to understand and a move to answer. A seller who edits the card in
the Playbook replaces the order: its moves are followed as written.

## Settings

Every company-configurable sales behaviour is a **setting**, defined once in `settings.ts` (`SALES_SETTINGS`; owner,
Dec 2026). A setting has a stable `key`, a `title` in plain words, a `group` (`prices_quote`, `objections`,
`handover`, `stages`), 2–3 named `options` (value, label, one-line description), a `default` equal to today's
behaviour, `acts_in` (the tool answers or moments it changes) and `money` (needs one-by-one confirmation in the AI
helper and keeps a generated fallback line).

- **Stored** in the agent version's playbook data under an optional `settings` object; absent means the platform
  default for every key.
- **Resolved once per conversation** by `resolveSalesSettings(input)`: pure and total (never throws); unknown keys are
  ignored and an invalid value falls back to its default. `DEFAULT_SALES_SETTINGS` is every default.
- **Validated before a save** by `validateSalesSettings(input)`: absent is fine; otherwise only known keys, each with
  one of its option values (errors keyed by setting key).
- **Market facts are not settings**: the VAT rate and whether list prices include VAT come from the market and its
  price list and are never copied into settings.
- Voice resolves them when a call loads (`lib/voice/engine.ts`, `Loaded.sales`, the log line `sales settings:
  defaults` or the keys that differ). Chat (V2): once per turn from the agent version's playbook
  (`lib/agent/sales-settings.ts` salesSettingsOf, `lib/agent/turn.ts`, `ToolContext.salesSettings`).
- **The VAT wording** of `amounts_said` and `mention_vat` (`vat-words.ts`): the money rules' one generated line, never
  free text. `vatLine(settings)` is the prompt's VAT sentence (voice: the end of the call's prices line,
  `lib/voice-guarded/lean.ts` leanPricesLine); `unitPricesVatClause(settings)` is the VAT clause of `price_asked_again`,
  and `priceAskedAgainRule(settings)` the rule with it (`PRICE_ASKED_AGAIN` is the rule at the defaults). With the
  defaults each is today's text, byte for byte. On a call the resolved settings reach every place that says an amount
  or a VAT fact: the lean prompt, `quoteWords` (`sales`), the short quote and offer (`quote-spoken.ts`,
  `offer-spoken.ts`) and the unit prices (`unit-prices.ts`).
- **What the VAT settings do** (step 3; voice, lean calls, i.e. the short quote and offer and the unit prices):
  - `amounts_said: including_vat`: every amount said includes VAT, from the same source figures (`amountSaid`,
    `includingVat`): unit prices get the VAT added when the price list excludes it and stay as they are when it includes
    it (never applied twice); a quote's totals are the quote's own totals (which include the VAT in each). The `vat`
    facts then say `amounts_said: "including VAT"` and give each total before VAT (`one_time_total_before_vat`,
    `monthly_total_before_vat`); `lines_basis` says the item prices and totals include VAT.
  - `mention_vat: always`: the answer carries ONE short part that states the basis (`vatBasisPart`: "these prices are
    before VAT" / "these prices include VAT"; Hebrew "המחירים לפני מע״מ" / "המחירים כוללים מע״מ"), once per quote or
    price answer: the last of a quote's `say.parts`, `say_basis` on the unit prices (and `next` says to say it once).
    None with nothing to pay or in a market with no VAT.
  - The prompt line for each of the four combinations is `vatLine` (see `vat-words.ts`; tests pin each).
- Tests: `tests/unit/sales-core-settings.test.ts` (the list, the resolver, the validator, this README),
  `tests/unit/sales-core-vat.test.ts` (the generated lines, the four combinations in English and Hebrew, `quoteWords`
  and the unit prices with the settings, `volumeRelevant`), `tests/integration/voice-sales-settings.test.ts` (a call
  with no settings and one with only defaults: the same instructions and tool answers) and
  `tests/integration/voice-vat-settings.test.ts` (a Polar call with each VAT setting: the unit prices, the quote's
  parts and the after-quote check).
- **What `unit_prices_when` does** (step 4; voice, lean calls): the server's step (`priceAskStep(asks, missing, when)`,
  `unitPricesFromAsk(when)`: 1, 2 or never) and the two price rules, generated from it (`priceBeforeQuoteRule(s, when)`,
  `priceAskedAgainRule(s, when)`; `when` is passed on its own, never read from `s`, so a channel that passes only its
  VAT settings, chat today, keeps today's text). Nothing missing for the quote: the quote now, in every option.
  - `second_ask` (default): today, byte for byte.
  - `up_front`: the first price question gets the unit prices (the answer the second gets by default: unit prices and
    how the total is built, then the ask for what the quote needs); unit prices only, never a typical or example total
    (owner, Dec 2026). The VAT settings apply to them as on the second ask.
  - `with_quote_only`: no unit prices before the quote, however often the buyer asks; each ask: say the exact price
    comes with the quote and ask for what is missing; from the second, also offer a call back or to carry on. A
    knowledge answer's money figures are held while a price question is open (as before the second ask by default);
    search_catalog on a call never shows prices (as always). On a call the prices line names no unit prices.
  - Voice: `lib/voice-guarded/price-question.ts` (`PRICE_NEXT.withQuote`), the lean prompt's "price asked" swap and
    prices line (`lib/voice-guarded/lean.ts`), the stage wording (`leanStage(text, when)`,
    `lib/voice-guarded/lean-stage.ts`), the engine (`lib/voice/engine.ts`, `Loaded.sales.unit_prices_when`). Chat (V2):
    `lib/agent/v2/price-ask.ts` (`chatPriceStep`, `CHAT_PRICE_NEXT.withQuote`) and the stage block
    (`lib/agent/v2/stage.ts`, `unitPricesWhen`).
  - Tests: `tests/unit/sales-core-price-timing.test.ts` (the steps × 3 options, the generated lines, the defaults) and
    `tests/integration/voice-price-timing.test.ts` (a Polar call with `up_front` and with `with_quote_only`).

| Setting | Options (default first in bold) | Acts in | Money | Status |
| --- | --- | --- | --- | --- |
| `amounts_said` | **`before_vat`**, `including_vat` | create_quote (the quote said), check_offer (the offer said), unit prices (price asked again) | yes | voice: on (lean calls); chat: on (V2) |
| `mention_vat` | **`only_if_asked`**, `always` | create_quote, check_offer, unit prices | yes | voice: on (lean calls); chat: on (V2) |
| `unit_prices_when` | `up_front`, **`second_ask`**, `with_quote_only` | update_deal_state (price question), unit prices, the price rules' lines | yes | voice: on (lean calls); chat: on (V2) |
| `quote_style` | **`price_logic`**, `totals_only`, `line_by_line` | create_quote, check_offer | yes | defined, no effect yet |
| `volume_prices` | `never`, **`when_relevant`**, `always` | unit prices (price asked again), search_catalog (chat, when prices are open) | yes | voice: on (lean calls); chat: on (V2) |
| `callback_when_stuck` | **`on`**, `off` | instructions (callback when stuck), request_callback | no | defined, no effect yet |
| `questions_per_message` | **`one`**, `one_or_two`, `custom` (Write your own) | instructions (Principles: Questions), quality check (many questions) | no | voice: not read (chat only for now); chat: on (V2) |

**Enforced or said, and "Write your own"** (design of 15 Dec 2026). Every definition says its `kind`: `enforced`
(code refuses, computes or gates by it: the four money settings, and `quote_style`) or `said` (it only changes a
sentence the agent reads: `callback_when_stuck`, `questions_per_message`), and `callsRead` (calls read it today). A
said setting with `ownText` (never with `money`) has one more option, `custom` ("Write your own"): the company's own
sentence is stored next to `settings` in the playbook's `settingTexts` under the same key (jsonb, no migration),
cleaned to one line (`cleanOwnText`), at most `ownText.max` characters, refused at save when it holds an amount or a
percentage (`validateSalesSettings(input, texts, { hasAmount })`, the caller supplies the amount test).
`resolveSalesSettings(input, texts?)`: `custom` with no text that can be read resolves to the default, so a caller that
passes no texts (calls: `lib/voice/engine.ts`, `lib/voice-guarded/lean.ts` through `salesSettingsOf`) never sees it.
`settingTextOf` gives the text; `ownTextFrame` (`said.ts`) wraps it in the one frame sentence every channel prints in
place of the ready option's sentence, with the platform's fixed part of the rule after it. `manyQuestionsFrom(value)`:
the quality check's threshold for `questions_per_message` (2, 3, or null for an own text: not checked).

`questions_per_message`'s default `one` is the owner's ("one at a time as default for chat and calls", 15 Dec 2026),
not chat's text of 13 to 15 Dec (`one_or_two`); calls keep their own one-question sentences.

Why each default is today's behaviour (all but `volume_prices`, below): `amounts_said` and `mention_vat` follow `quoteWords`/`beforeVat` and
`price_asked_again` (amounts before VAT, VAT only for a buyer who asks); `unit_prices_when` is `UNIT_PRICES_FROM_ASK`
(2); `quote_style` is `quoteWords` (the price logic); `callback_when_stuck` is the `CALLBACK_WHEN_STUCK` rule, on for
everyone.

The one exception is `volume_prices`: its default `when_relevant` is the owner's target (agreed with the MVP session;
chat adopts it), not the behaviour before it. Until plan step 5 voice attached every item's volume tiers whenever unit
prices were given, whatever the buyer's quantity (what `always` does); since step 5 voice follows the setting (below),
so by default a call's unit prices give a volume tier only when it is relevant (an owner-approved change of the
default call).

- **What `volume_prices` does** (step 5; voice, lean calls: the unit prices of a price question,
  `lib/voice-guarded/unit-prices.ts` `volumeTierShown`, per item and tier; chat (V2), the same rule since Dec 2026:
  the unit prices of a price question and search_catalog's volume prices, `lib/agent/v2/price-ask.ts`
  `volumeTierFilter`, per item and tier). A tier that is given keeps its wording
  ("from ten: five hundred and fifty shekels").
  - `always`: every tier of every item (the call's output before step 5).
  - `when_relevant` (default): a tier when `volumeRelevant` is true for that item and tier, or when the buyer asked
    about volume or bulk prices.
  - `never`: no tier unless the buyer explicitly asks about volume or bulk prices (then every tier).
  - The buyer's quantity of an item: the deal state's count first (a deal field that counts the item, by a word of
    its name or unit, or the site count for the one product charged per site: `lib/leads/deal-estimate.ts`
    `dealItemCounts`, the deal estimate's own mapping); else the largest quantity the buyer named in the conversation,
    and whether they asked about volume prices or for a better price or a discount, from their words as chat reads
    them (`volumeAskOf`, `volume.ts`). Voice: `lib/voice/engine.ts` (`volumeContext`, `Loaded.sales.volume_prices`).
    Chat: `lib/agent/v2/turn.ts` (`chatVolumeOf`, the deal state read in the turn) and `chatVolumeQty`
    (`lib/agent/v2/price-ask.ts`).
  - Not changed: the quote (the pricing engine prices by tier itself; what the quote says is its own lines) and the
    offer; search_catalog on a call never shows prices.
  - Tests: `tests/unit/voice-volume-prices.test.ts` (the filter × 3 options, the quantity sources) and
    `tests/integration/voice-volume-prices.test.ts` (a Polar call with the default, `always` and `never`); chat:
    `tests/unit/agent-sales-settings.test.ts` (the filter × 3 options, the per-item quantity from the deal state).

**`volume.ts`** (for `volume_prices`, used by chat and by voice's unit prices): whether a tier is relevant, and what
the buyer said about quantity and volume (moved from `lib/agent/v2/price-ask.ts`, which re-exports them):

| Helper | Input | True when |
| --- | --- | --- |
| `volumeRelevant({ qty, tierMinQty, askedForBetterPrice })` | the buyer's known quantity (or none), the tier's minimum quantity, whether the buyer asked for a better price or a discount | the buyer asked for a better price or a discount; or a known `qty` is at least 80% of `tierMinQty` (`VOLUME_NEAR_SHARE`: within about 20% below it, or above). An unknown quantity with no ask: false |
| `volumeAskOf(lines)` → `VolumeAsk` | the buyer's lines of the conversation | `quantity`: the largest whole number named that is not money, a share, part of a date, time or phone number, or a year (null: none); `asked`: a line matches `VOLUME_WORDS` (volume, bulk, wholesale, tiers, a quantity discount; Hebrew כמות, סיטונאי, בכמויות); `betterPrice` (set only when true): a line matches `BETTER_PRICE_WORDS` (a better or lower price, a discount, cheaper; Hebrew הנחה, זול יותר) |
| `nextTierFor(line, tiers)` → `NextTier \| null`; `nextTiersFor(lines, tiersBySku)` → `NextTier[]` | a quoted line `{ sku, qty, unitMinor }` and that item's tiers `{ minQty, unitMinor }[]` (any order); for a quote, its lines and each SKU's tiers (a Map or an object) | (not a boolean) the NEXT tier above `qty` that is cheaper than `unitMinor` (the smallest such `minQty`, not the best tier): `{ sku, fromQty, unitMinor, unitsToReach, savingPerUnitMinor, totalAtTierMinor, totalNowMinor }`; null with no higher cheaper tier, a quantity already at the best tier, or invalid input (qty not a whole number above 0). `nextTiersFor`: the non-null results in line order |
| `nextTierRelevant(next, { askedForBetterPrice, volumePrices })` | a `NextTier` (or null), whether the buyer asked for a better price or more units, the `volume_prices` setting | an ask, under every setting (`never` too); `always`; `when_relevant` with no ask: `volumeRelevant` for the quoted quantity and `fromQty` (within the near share); `never` with no ask: false. Null: false |

**Next tier after a quote** (`nextTierFor`, `nextTiersFor`, `nextTierRelevant`; Dec 2026, from a test call: a buyer
quoted 9 sensors at 590 asked "is there a better price if we take a few more?", and nothing told the agent about the
tier from 10 at 550). Once a quote exists, these say which tier is one step up for each line: "one more unit and each
costs 550: 10 would be 5,500 instead of 5,310 for 9". Reaching a tier can raise the total, so both totals are given
(`totalAtTierMinor`, `totalNowMinor`) and a caller never claims a saving on the total, only per unit
(`savingPerUnitMinor`). Amounts are minor units before VAT as stored; no formatting or wording here (chat words it in
figures, calls in words). Not wired yet: the MVP session wires it into check_offer's `more_units` result and the quote
result (`lib/agent/tools.ts`). Tests: `tests/unit/sales-core-next-tier.test.ts`.

## Stages

The six conversation stages are the platform default; a company may rename a stage, edit its goal and add discovery
questions to it, per agent version (`stages.ts`; plan step 6, owner, Dec 2026). Switching a step on or off comes with
the conversation flow (`lib/sales-core/flow.ts`, in progress). Only the static DEFINITION is here. Which stage a conversation is in, what is still missing for the quote, the ask counts, the
question budget, the price rules and the objection pause stay in `lib/agent/core/stage.ts` (`deriveStage`), unchanged.
Adding or reordering stages is not in scope.

- **The defaults** (`SALES_STAGES`; ids `SALES_STAGE_IDS`, the same as lib/agent's `Stage`, a test pins it): per stage a
  fixed `number` (1–6; a renamed stage keeps it), a `title` (the label shown is `${number} ${title}`, equal to
  lib/agent's `STAGE_TITLE`), a one-line channel-neutral `goal` and extra discovery `questions` (none by default).

  | Id | Title | Goal (default) |
  | --- | --- | --- |
  | `open` | 1 Open | Greet the buyer, react to what they said, and ask one easy question about how they handle it today. |
  | `understand` | 2 Understand | Find out what decides which products and how many, the facts the quote needs first. |
  | `recommend` | 3 Recommend | Recommend one set that fits what the buyer told you, and check that it sounds right to them. |
  | `quote_close` | 4 Quote and close | Make the quote and, with it, offer to send the order form. |
  | `order_form` | 5 Order form | When the buyer agrees, send the order form, where they fill in their details, sign and pay. |
  | `after` | 6 After | Answer the buyer's questions until the order is paid; no new selling. |

- **Shared definition vs channel wording.** Shared: the title, the goal and the extra questions. Channel wording: the
  "Do:" and "Moves on when:" lines and the facts of a stage block. They differ today between chat
  (`lib/agent/v2/stage.ts` stageBlockV2) and voice (`lib/agent/core/stage.ts` stageLines worded for a call by the voice
  swaps) and stay in each channel; nothing here makes them the same. Neither channel prints a goal line today (its
  "Do:" words the default goal), so the default goal is NOT printed; the goal line appears only for a goal the company
  changed.
- **Stored** in the agent version's playbook under an optional `stages` object next to `settings`, keyed by stage id:
  `{ [id]: { title?, goal?, questions?: string[] } }`; only what is overridden; absent means the default.
- **Validated before a save** by `validateStageOverrides(input)`: absent is fine; unknown stage ids and unknown fields
  (a free-text "moves on when" and `skip` among them) are rejected; texts trimmed,
  not empty, one line, within `STAGE_LIMITS` (title 40, goal 240, question 160 characters, 5 questions), and never a
  line the block gives a meaning of its own (a "#" header, "Do:", "Prices:", anything with "moves on when"). Errors
  keyed by `<id>`, `<id>.<field>` or `<id>.questions.<n>`.
- **Resolved once per conversation** by `resolveStages(overrides)`: the six `ResolvedStage`s in order (`title`,
  `label`, `defaultLabel`, `goal`, `questions`, `overridden`); total, never throws; an invalid part keeps its default
  and a stored `skip` is ignored. `DEFAULT_STAGES` is the result with none; `stageOf(id, stages)`, `stagesOverridden`,
  `stagesSummary` (a log line).
- **The block's lines** (channel-neutral, for both channels): `stageGoalLine(s)` ("Goal of this stage: …", only when
  the goal was changed), `stageQuestionsLine(s)` ("Also ask, when it fits (each at most once, without insisting; never
  needed for the quote, so never hold the quote back for them): "…"; "…"", none without questions), and
  `withStageDefinitions(text, stages)`: a text holding a "## Stage now: <n> <default title>" block gets the stage's
  title after the number found in the text (the step's place in the flow, any number of digits; matched on the default
  title, so `stages` may be resolveStages' six or a flow's steps, `resolveSteps`), the goal line under it and the
  questions line before its "Moves on when:" line; with no overrides it returns the text itself, byte for byte, and
  applying it twice changes nothing more. `StageTexts` is what it reads of a stage.
- **Extra questions** are discovery questions: never a playbook field (the quote's needed facts stay the playbook's
  `fields`), never recorded as asked, never counted in the question budget, never needed for the quote.
- Voice: resolved when a call loads, as the call's steps (`lib/voice/call-steps.ts` `callStepsOf`: `resolveSteps` over
  the flow from `resolveFlow`; `lib/voice/engine.ts` `Loaded.steps`, log lines `flow: …` and `stages: …` only when not
  the defaults), applied LAST to the call's instructions and to every tool result's `stage` (`lib/voice/call-stage.ts`
  `callStageText`, after the quote-flow, stage-hint and lean swaps, which are keyed on the step's kind), and the step's
  label in "unchanged: …" lines and in the hand-off summary's "Deal stage". Chat (V2): applied last to the turn's stage
  block and to update_deal_state's `stage` (`lib/agent/v2/stage.ts` stageBlockV2).
- **Status**: voice: on; chat: on (V2).
- Tests: `tests/unit/sales-core-stages.test.ts` (the defaults, the validator, the resolver, the lines)
  and `tests/integration/voice-stages.test.ts` (a Polar call with a renamed stage, an edited goal and extra questions;
  the defaults stored explicitly: byte-identical).

## Flow

The conversation flow as data (`flow.ts`; flow engine, phase 1, Dec 2026). WHICH step a conversation is in is picked
by data: `lib/agent/core/flow-engine.ts` `currentStep(flow, facts)` walks the steps that are on from back to front and
returns the first step whose `enterWhen` holds or whose previous step's `doneWhen` holds (the latest step the facts
prove was reached); `deriveStage` runs it over the version's flow (`resolveFlow(playbook.flow)`: `DEFAULT_FLOW` unless
a company stored another). Nothing is stored about the step; it is derived on every read, as before.

- **Types**: `StepKind` (today's six ids, plus kinds reserved for later), `StepId`, `Cond` (the conditions:
  `agent_spoke`, `exchanges`, `facts_known`, `questions_asked`, `confirmed`, `price_asked`, `quote`, `order_form`,
  `order`, and `all` / `any` / `not`; `meeting`, `handed_over` and `judged_done` have no fact yet and never hold),
  `ActionId`, `FlowStep`, `FlowOutcome`, `Flow`, `StoredFlow`.
- **`DEFAULT_FLOW`**: the six steps in `SALES_STAGE_IDS` order, id = kind, all on, with today's `deriveStage` cascade
  as `doneWhen` / `enterWhen`, built from the default step params (Quote and close is entered on a held quote or on a price question with nothing missing;
  After is last, its `doneWhen` is `{ any: [] }`, never). Every step allows every action: today no step narrows the
  tools. Frozen. The step's wording, number and title stay where they are (`stages.ts`, the channels).
- **Step params** (`StepParamsByKind`, `DEFAULT_STEP_PARAMS`): when a built-in step is done is platform-owned; a company
  will set only toggles and numbers, never a condition or free text. `understand`: `factsKnown`, `afterQuestions`
  (a number or `"budget"`), `ceiling` (6, `QUESTION_CEILING`), `questionsWhenNothingMissing` (1),
  `exchangesWhenNothingMissing` (2); `recommend`: `buyerConfirmed` (only `true` until a "recommendation given" fact
  exists in both channels); `quote_close`: `enterOnPriceAsked`; the other kinds have none (they end on the artifacts).
  `doneWhenOf(kind, params, ctx)` and `enterWhenOf(kind, params)` build the conditions; the defaults give today's
  cascade exactly. `stepParamsOf` (total) and `validateFlowParams` (errors by param) are for the editor;
  `FlowStep.params` and the stored steps' `params` hold only what differs. Phase 2 (push 2b): three act, the ones the
  owner exposed first: Understand's number of questions (`afterQuestions`; it IS the playbook's `questionBudget`, one
  value: the flow never stores it, `saveDraftFlow` writes a number given there into `questionBudget`, 2 to 6,
  `FLOW_QUESTION_BUDGET`), Understand's "ask at least N even when nothing is missing" (`questionsWhenNothingMissing`)
  and Quote's `enterOnPriceAsked`. The flow check refuses the others (`ceiling`, `exchangesWhenNothingMissing`,
  `factsKnown`, Recommend's `buyerConfirmed`) unless they hold their default. Understand's exchanges follow its
  questions: when `questionsWhenNothingMissing` (N) is given and `exchangesWhenNothingMissing` is not, the step also
  ends after N + 1 agent messages (`exchangesForQuestions`: the fixed opener plus N replies), derived in `stepParamsOf`
  only, so the N a company sets decides; the defaults (1, 2) already follow it. An explicit valid
  `exchangesWhenNothingMissing` wins in `stepParamsOf`; the flow check treats both 2 and N + 1 as its default (dropped).
- **Understand's price hold** (`doneWhenOf("understand", params, ctx)`, `DoneWhenContext`): a price question with
  something missing holds Understand (its price-step wording). With Quote entered on a price question (the default)
  the condition is today's, byte for byte; with `enterOnPriceAsked` off the hold applies only while something is
  missing, so a price question with nothing missing does not leave the buyer in Understand until the ceiling; with no
  Quote step there is no hold.
- **`FlowOutcome`**: `paid_on_call` (the default flow), `quote_given`, `meeting_booked`, `handed_over`,
  `next_meeting_other_person` (the decision moves up the chain on the buyer's side; reporting phase "meeting"). Only
  type values beyond the default: no mechanism yet.
- **`resolveFlow(stored)`** (push 2b): total, never throws. A stored flow that passes `validateFlow` (read on its own)
  is built from its steps (on/off, order) and params (`doneWhenOf`, `enterWhenOf`, with the flow around it); anything
  else is `DEFAULT_FLOW` as a whole, never half applied: absent, junk, a flow the check refuses, and a flow equal to
  the standard one (then `DEFAULT_FLOW` itself, so storing the standard flow explicitly equals storing nothing; the
  equivalence test proves it over the full grid). Cached per stored value. `stepOn(flow, kind)`. No templates, no step
  library, no editor yet: nothing in the product stores a flow until the editor ships.
- **`StepVariant`** (push 2b): `StageResult.step.variant` names the text variant of the step's block, so a channel
  keys its wording on kind + variant instead of matching sentences: `recommend_off` (Understand in a flow with
  Recommend off: "Questions left before the quote", "Moves on when: nothing is missing for a quote, or the questions
  are used up."), `questions_done` (Quote and close with no quote, reached with neither a confirmation nor a price
  question: "The questions are done."). Absent for every other text, so always absent in the default flow.
- **The price gate** (push 2b; `lib/agent/core/flow-engine.ts` `pricesOpenFor`, `priceGateStep`): prices open with a
  quote, on a price question, or once the step before the closing step is done. With Recommend as that step (the
  default) it is today's `pricesAllowed` exactly; with Recommend off, when Understand is done ("Prices: not yet
  (lookups withhold them until the quote step or a price question)."; tools: "withheld until the quote step or until
  the buyer asks for the price"); with both off, once the agent spoke. Read by `deriveStage` (`pricesAllowed`) and by
  the tools' `pricesOpen` (`lib/agent/tools.ts`: today's two reads while Recommend gates, else the derived stage).
  "Only with a quote" (`unit_prices_when: with_quote_only`) applies on top, unchanged; it needs a Quote step (rule 12,
  checked by the flow save and the sales settings save; a flow without Quote is refused anyway while the only ending
  is "paid on the call").
- **`flowMapSentence(steps)`** (push 2b, W5): "A sale usually goes: <title 1>, <title 2>, …." with the company's step
  titles as written (`resolveSteps`; no case change, so proper nouns and acronyms stay as the company typed them and
  match the step header). Null for the standard six in the standard order, renamed or not (the names already show in
  each step's header), so the default prompt stays byte-identical. Chat adds it to "How a sale runs" of the stable V2
  prompt (`lib/agent/v2/prompt.ts` chatStablePromptV2) when it is not null; voice wires its own side.
- **`resolveSteps(flow, stages)`** (phase 2): the steps of a flow that are on, in order, numbered 1.. by position, each
  a `ResolvedStep` (`ResolvedStage` plus `kind`): texts from `resolveStages(stages)` by id for a built-in step,
  `label` "<number> <the company's title>", `defaultLabel` "<number> <the kind's default title>" (`STEP_DEFAULTS`). For
  `DEFAULT_FLOW` it equals `resolveStages(stages)` item for item. Total. Every reader reads the steps through it, so
  the home of a step's texts can move later without touching readers.
- **`StageResult.step`** (`lib/agent/core/stage.ts`, phase 2): `deriveStage` returns `{ id, kind, number, label }` of
  the step the conversation is in: the truth for every reader, so nobody has to parse the block's header. The header
  is written from the step (`"<number> <the kind's default title>"`, the same bytes as before for the default flow)
  and the "Do:" lines are keyed on `step.kind` in both channels (`stageLines`, `stepLines`). `StageResult.stage` stays
  one of the six ids for old readers (a later kind: the nearest of the six); new code reads `step`. Voice (phase 2):
  its step-specific swaps are keyed on `step.kind` (a tool result's text-only block: its header's number through the
  call's steps; `lib/voice/call-steps.ts`); a kind voice has no wording for gets only the generic call swaps; sentences
  naming a stage number are rewritten from the call's steps (`withStepNumbers`); `lib/voice/settings.ts`
  `voiceRunsFlows(voiceSettings)` says whether calls can run a non-default flow (the lean call path).
- **`validateFlow(stored, { settings, stages })`** (phase 2, the flow check): whether a value may be saved as
  `playbook.flow`: `{ v: 1, outcome?, steps }`, the full ordered list of the steps, each `{ id, kind, on?, params? }`.
  Pure and total. Errors (keyed `_`, `outcome`, `steps.<id>[.<param>]`, the plain messages in `FLOW_CHECK_MESSAGES`)
  stop the save; notes do not. What it returns to store holds only what differs (`on: false`, params that differ);
  the standard flow is stored as absent. Today it accepts only the six built-in steps and the ending "paid on the
  call": Open first and on; Understand and Recommend may be off, in their own order; Quote, Order form and After last,
  in order and on; the params `afterQuestions` (returned as `questionBudget`, never stored), `questionsWhenNothingMissing`
  and `enterOnPriceAsked`. It refuses the kinds and endings not built yet, texts on a step (a built-in step's texts
  stay in `stages`), reordering, and the params not exposed yet. `quoteOnlyProblem(flow, settings)`: "Only with a
  quote" needs a Quote step (also checked by the sales settings save). The playbook side: `lib/agent/flow-definitions.ts`
  (`parsePlaybookFlow`, errors keyed `flow…`; `storedFlowSteps` for Compare) and `saveDraftFlow`
  (`lib/agent/playbook-save.ts`); every other save keeps `flow`. Conversations read it through `resolveFlow`.
- Tests: `tests/unit/sales-core-flow-check.test.ts`, `tests/integration/flow-save.test.ts`,
  `tests/unit/sales-core-flow.test.ts`, `tests/unit/flow-engine.test.ts`,
  `tests/unit/derive-stage-equivalence.test.ts` (today's cascade, kept as a private copy, against `deriveStage` over the
  full input grid: the whole result, text included, and `step`; the standard flow stored explicitly equals nothing),
  `tests/integration/flow-passing.test.ts` (a test flow passed through every chat and Leads caller of `deriveStage`:
  the playbook reaches it whole), `tests/unit/flow-stage-wording.test.ts` (W1 to W5 and the variants, both channels)
  and `tests/integration/flow-resolve.test.ts` (flows saved through `saveDraftFlow`, run as scripted V2 chats).

## Who uses what

| Rule | Voice: lean test-call prompt | Voice: server (test calls) | Chat (V2, `lib/agent/v2`) |
| --- | --- | --- | --- |
| `price_before_quote` | "Before you act" (`lib/voice-guarded/lean.ts`, swap "price asked"; both price rules generated from the call's `unit_prices_when` and VAT settings) | update_deal_state's result: `price_question` and `next` (`lib/voice/engine.ts`, `lib/voice-guarded/price-question.ts`); a question in the buyer's words the agent did not record: on the next tool result, else one quiet note | the stable prompt (`ruleLine`, `lib/agent/v2/prompt.ts` chatStablePromptV2); the server's step and count (`priceAskStep`, `PriceAskCounter`, `looksLikePriceQuestion`: `lib/agent/v2/price-ask.ts`) |
| `price_asked_again` | "Before you act" (same swap) | the same result with `unit_prices_before_vat` from the second ask, or as `unit_prices_when` says (`lib/voice-guarded/unit-prices.ts`) | the stable prompt (`ruleLine`); the unit prices before VAT, as figures, from the second ask (`lib/agent/v2/price-ask.ts` unitPricesOf, with its own copy of `beforeVat`) |
| `callback_when_stuck` | "Before you act" (swap "callback when stuck"); the "A question with no approved answer" card points to it | request_callback's call description (`LEAN_TOOL_OVERRIDES`) | the stable prompt (`ruleLine`, `lib/agent/v2/prompt.ts`) |
| `too_expensive_value_first` | not a prompt line | the default "Too expensive" card on test calls: moves 2 and 4 worded for this order (`CALL_MOVES`, `lib/voice-guarded/objection-card.ts`), gated by the move kinds (`STEP_KINDS`, `concessionsOpen`) | the default card's order on the chat card (`TOO_EXPENSIVE_VALUE_FIRST.text`, `lib/agent/v2/card-steps.ts` cardOrder); the default card text in `lib/agent/core/plays.ts` |
| A quote said as its price logic (`quoteWords`, `beforeVat`) | not a prompt line | ✓ the short spoken quote of create_quote and check_offer's offer (`say.order`, `say.parts`, `facts.vat`; `lib/voice-guarded/quote-spoken.ts`, `offer-spoken.ts`); `beforeVat` in `unit-prices.ts` | planned by MVP |

Buyer calls (Classic + guards, golden fixtures) do not use these rules yet.
