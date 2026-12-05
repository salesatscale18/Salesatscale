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

## Who uses what

| Rule | Voice: lean test-call prompt | Voice: server (test calls) | Chat (V2, `lib/agent/v2`) |
| --- | --- | --- | --- |
| `price_before_quote` | "Before you act" (`lib/voice-guarded/lean.ts`, swap "price asked"; both price rules generated from the call's `unit_prices_when` and VAT settings) | update_deal_state's result: `price_question` and `next` (`lib/voice/engine.ts`, `lib/voice-guarded/price-question.ts`); a question in the buyer's words the agent did not record: on the next tool result, else one quiet note | the stable prompt (`ruleLine`, `lib/agent/v2/prompt.ts` chatStablePromptV2); the server's step and count (`priceAskStep`, `PriceAskCounter`, `looksLikePriceQuestion`: `lib/agent/v2/price-ask.ts`) |
| `price_asked_again` | "Before you act" (same swap) | the same result with `unit_prices_before_vat` from the second ask, or as `unit_prices_when` says (`lib/voice-guarded/unit-prices.ts`) | the stable prompt (`ruleLine`); the unit prices before VAT, as figures, from the second ask (`lib/agent/v2/price-ask.ts` unitPricesOf, with its own copy of `beforeVat`) |
| `callback_when_stuck` | "Before you act" (swap "callback when stuck"); the "A question with no approved answer" card points to it | request_callback's call description (`LEAN_TOOL_OVERRIDES`) | the stable prompt (`ruleLine`, `lib/agent/v2/prompt.ts`) |
| `too_expensive_value_first` | not a prompt line | the default "Too expensive" card on test calls: moves 2 and 4 worded for this order (`CALL_MOVES`, `lib/voice-guarded/objection-card.ts`), gated by the move kinds (`STEP_KINDS`, `concessionsOpen`) | the default card's order on the chat card (`TOO_EXPENSIVE_VALUE_FIRST.text`, `lib/agent/v2/card-steps.ts` cardOrder); the default card text in `lib/agent/core/plays.ts` |
| A quote said as its price logic (`quoteWords`, `beforeVat`) | not a prompt line | ✓ the short spoken quote of create_quote and check_offer's offer (`say.order`, `say.parts`, `facts.vat`; `lib/voice-guarded/quote-spoken.ts`, `offer-spoken.ts`); `beforeVat` in `unit-prices.ts` | planned by MVP |

Buyer calls (Classic + guards, golden fixtures) do not use these rules yet.
