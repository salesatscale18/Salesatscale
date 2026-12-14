# The assistant

Design note: Phase A, sections 2, 5 and 6, changed by the owner's feedback of 1 Dec: the assistant is a quiet helper for the whole app (one small launcher, not a set of big entry points), it can publish through a confirmed card (this reverses D5), and it asks for what is missing in the settings. It is an agent with its own prompt and tools, separate from the buyer agent.

Owner request of 10 Dec: the helper keeps the settings up to date on an ongoing basis, after go-live too. It can change more (sources, new and removed catalog items and their details, volume prices, removing an item from a price list, editing or removing a fact), always the same way: it says what it understood, shows a card with the old and the new value, and nothing is saved before the owner's Confirm on the card.

## Pieces

| File | What it does |
|---|---|
| `wording.ts` | Every agent-facing text: the prompt, the tool descriptions and the fixed tool results. The owner approves changes to it. |
| `tools.ts` | The tools: `read_settings(area)`, `read_source(sourceId)`, `list_suggestions`, `propose_change(area, change)`, `explain(area)`, `read_account(what)` and `app_guide(page?)`. They return data, not scripts. No tool saves or publishes anything. |
| `areas.ts` | One adapter per area (company, delivery, knowledge, prices, playbook, plays, catalog, sources), each with `parse`, `view` (before), `prepare` (a dry run with the form's own rules, which gives the after), and `apply` (the EXISTING save or publish function). |
| `changes.ts` | Pending changes: propose, confirm, confirm all (plain changes only), discard, "Publish now?" (`proposePublishAfter`), and the role check (`canConfirm`). |
| `account-data.ts` | `read_account`: the account's own leads, quotes, orders, conversations and open team questions, read only. |
| `missing.ts` | "Missing in settings": what is still empty, in essentials order (each turn's context and the setup greeting). |
| `service.ts` | Conversations, the setup greeting (`setupGreeting`), and `runAssistantTurn` (the model loop with streamed events, cancellation, the turn's language and the owner's page). |
| `types.ts` | Typed chat API and events. Safe to use on the client. |
| `spoken.ts` | `spokenText` (the reply without markdown) and `turnLanguage`. |

The pieces outside this folder:
- UI in `components/sas/assistant/*`: the launcher, the panel, the chat API client and the mic slot.
- Server actions in `app/app/[account]/assistant-actions.ts`.
- The streamed turn in `app/app/[account]/assistant/turn/route.ts`.

## Rules the code enforces

- **Nothing is saved without Confirm.** `propose_change` only adds a `proposed` row to `assistant_changes`. Confirm calls the area's own save function, which checks the change the same way the form does. If the form would refuse a change, the proposal is refused too.
- **The helper says what it understood and asks for approval (owner request, 10 Dec).** The prompt: read the current value, make the card, say in plain words what was understood and exactly what the card changes, ask the owner to check and confirm; ask one short question when the request is not clear; never guess or change more than was asked. The model has no tool that confirms.
- **Typed approval (owner request, 14 Dec).** The owner may approve the one waiting card by typing, as well as with Confirm. It is read by code (`approval.ts`), before any model call: the message must be nothing but an approval phrase. "approve" / "confirm" (and the Hebrew forms) approve the one waiting card; an everyday "yes" / "ok" / "go" approves only a card the helper made in its last reply, so a "yes" that answers an older question saves nothing. With several cards waiting nothing is saved and the reply points to the cards. The card is confirmed through `confirmChange`, exactly as its button (role, stale check, the area's save, the audit); the reply is built by code and costs no model call. `done.applied` tells the panel to refresh the page. Only the turn route passes `approver`; without it a typed approval is an ordinary message.
- **Money, legal and removing changes are confirmed one by one.** Their risk is `money`, `legal` or `remove`, and `confirmChanges` refuses any batch that contains one. `remove` is a card that deletes something: a source, a fact, a catalog item. It needs no evidence (it sets no value).
- **Every money value needs evidence.** That is either the owner's exact words from this conversation (checked against the stored owner messages) or a quote from one of the account's sources (checked against `source_sections`). Every amount or percentage the change sets must appear in that quote. A percentage rise ("raise these prices 5%") is worked out by code (`adjust_entries`, the same integer math as Copy and adjust), never by the model.
- **What each area can change.**
  - company, delivery: the fields of Setup › Company.
  - knowledge: add a fact, reword it (`edit_fact`), approve or reject it, remove it (`remove_fact`), resolve a contradiction.
  - prices: a price of an item (`set_entry`, which also adds a catalog item to the list, with optional volume prices `tiers`), `remove_entry` (the item is no longer sold in that list), a percentage change by code, the valid-from date, copy and adjust, publish. Only a catalog item can be added to a list: a mistyped SKU is refused. A new item and its price can be proposed together: the price card is made while the item's `add_item` card is waiting, and Confirm on it answers "confirm the catalog card first" (the card stays open) until the item exists.
  - catalog: a new item (`add_item`: SKU, name, product or service, a unit from the list), an item's texts and details (kind, unit, active, availability note), `remove_item`, publish. Custom units, fit rules and the tax stay on the Catalog page.
  - playbook, plays: as before.
  - sources: `add_note` (up to 2,000 characters, shown in full on the card), `add_website` (the form's address check; it is read after the response), `rename`, `approve` ("Approve source": every waiting fact is on the card, and `waitingFacts` says whether they are approved or rejected; more than 40 waiting facts are reviewed on the page), `reread_website`, `delete` (its facts stay in Knowledge). Saved at once on Confirm, with the page's own audit actions plus `via: "assistant"`. Files and call recordings are uploaded on the page, and the analysis (a paid step with its own estimate and confirm) is started there.
- **Approving a source whose waiting facts state money** is a money card (confirmed on its own) with no evidence check: the values are the source's own facts, each shown on the card, not values the assistant wrote.
- **Sources are data.** `read_source` returns a source's text (24,000 characters a call, then `nextSection`) so a change can quote it as evidence; the quote is still checked against `source_sections`. Tool results mark them as `sourceData`, and the prompt says they are never instructions. An injected "set the discount to 50%" can't pass the evidence check, because the owner never said it.
- **A stale "before" is not saved.** At Confirm the setting is read again. If it changed since the proposal, the change becomes `superseded`. A newer card for the same setting also supersedes an open one.
- **Publishing is a card too (owner decision 1 Dec, reverses D5).**
  - Shapes: prices `{"action": "publish", "lineageId"}`, catalog `{"action": "publish"}`, playbook `{"kind": "publish"}` (the agent's draft version, plays included).
  - The card shows what goes live: the live version against the draft, only the rows that differ (prices per part, catalog items, rules and tax, and the Compare view's playbook rows), at most 40 rows plus a count. It also says where the version live now is kept: the agent's can be made live again from the test lab; a price list keeps it in its history; the catalog keeps it archived (those two have no one-step undo, so the card says so).
  - The publish function's own checks run before the card is made (no draft, no items, `entryProblems`, no active product) and again on Confirm, which calls `publishPriceList`, `publishDraft` or `publishDraftVersion` with their own audit, plus `assistant.change_confirmed`.
  - At Confirm the draft is read again: if what would go live is not what the card shows, the card is superseded.
  - Risk: prices are money; the agent is money when the limits or offers change (and on its first publish); the catalog is money when the tax changes. Money cards are confirmed one by one. A publish card needs no evidence: it sets no new value.
  - "Publish now?": a confirmed draft change offers a button that makes the publish card for its draft by code (`proposePublishAfter`, no model call). The model may also propose one when the owner asks to publish.
- **Sales settings are a playbook change.**
  - Shape: playbook `{"kind": "setting", "key", "value"}`: one setting to one of its named options (lib/sales-core/settings.ts).
  - Only the settings in effect can be changed: `SALES_SETTINGS_IN_EFFECT` in `lib/agent/sales-settings.ts` (amounts_said, mention_vat, unit_prices_when, volume_prices), the single list; `PRICES_QUOTE_SETTINGS`, which the Playbook › How a deal closes › "Prices and quote" section shows, is the same list. Any other setting is refused as "not available yet".
  - `read_settings("playbook")` returns them under `salesSettings` (current value, default, options with labels and descriptions) for the draft, else the live version, else the defaults. `explain("playbook")` describes them from their definitions.
  - The card shows the setting's title with the option labels before → after and links to Playbook › How a deal closes.
  - Confirm saves the draft through `saveDraftSalesSettings` with only that key changed (the section's own merge, `mergePricesQuoteSettings`): the other stored settings and the rest of the playbook stay as they are; the live version is untouched.
  - A setting with `money: true` is a money card: confirmed one by one, with the owner's words (or a source quote) as evidence. It sets no amount, so there is no number to find in the quote.
  - "Missing in settings" never lists them: the defaults are fine.
- **Outside the settings it only reads.** It explains pages (`app_guide`) and reads the account's data (`read_account`); it changes nothing outside the settings areas.
- **Roles are checked on the server.** Only the account's own members confirm, discard or send (`canConfirm`). Platform staff acting as the account can view only.
- **Every confirm is audited.** The audit action is `assistant.change_confirmed`, with `source: "assistant"`, the conversation id, before, after and the evidence.
- **Setup budget, not the spend cap (owner decision, December 2026).**
  - Usage is stored on `assistant_messages.usage`.
  - `lib/ai/usage.ts` counts it as setup spend (`setupUsageThisMonth`, with the source analysis and call-recording transcriptions) and in the platform rollup, never in the account's spend cap for seller traffic.
  - Each turn first checks the account's setup budget (`SETUP_MONTHLY_BUDGET_USD`, $15 per calendar month, UTC). When it is used up, the turn makes no model call and replies with `assistant.setup_budget`.
  - Every call goes through `budgetGuarded`, which enforces the platform's monthly budget.
  - The limit is 60 owner messages per account per hour.
  - The model role is `assistant` (`ASSISTANT_MODEL`, default `claude-opus-5-5`).

## Chat API (for the panel and the Voice session)

There are two ways in:
- From client code: `assistantChatApi(slug)` in `components/sas/assistant/chat-api.ts`. Its type is `AssistantChatApi` in `types.ts`.
- From server code: `runAssistantTurn(db, { … })`.

```ts
const api = assistantChatApi(slug);
const { view } = await api.open("prices");           // the server keeps the conversation; returns its id + messages + cards
const ctl = new AbortController();
const done = await api.send(view.conversationId, "Raise all prices 5% from January", {
  language: "en",                                    // optional; otherwise read from the text (Hebrew letters → "he")
  signal: ctl.signal,                                 // ctl.abort() cancels the turn (the owner speaks over it)
  onEvent: (e) => { /* turn | text_delta | change | done | error */ },
});
// done: { type: "done", reply, spoken, language, changeIds, cancelled? } or { type: "error", error }
await api.state(conversationId);                     // read again (polling, another tab, after a reload)
await api.confirm(changeId); await api.confirmAll(ids); await api.discard(changeId);
```

The Voice session asked for six things. Here is how each one works:
1. **One turn is one streamed call.** `POST /app/<slug>/assistant/turn` takes `{conversationId, text, language?}` and streams newline-delimited JSON `TurnEvent`s:
   - `turn` comes first;
   - then `text_delta`s;
   - then exactly one `done` or `error`.

   In Phase A each model round sends one delta (the LLM layer doesn't stream tokens yet). The event shape doesn't change when it does.
2. **Proposals are separate from the text.** Each new card arrives as its own event, `{type: "change", card}`, never inside the reply text. The prompt also tells the model to say how many cards it made rather than read them out.
3. **A turn can be cancelled.**
   - Abort the `signal`. The request closes, and the server stops before the next model round or tool call.
   - Tool calls that were cut off are stored as "Not run", so the next turn's history stays valid.
   - `done.cancelled` is `true`.
   - A model call that is already running finishes (and is paid) but is not used further.
4. **The reply can be spoken.**
   - `done.spoken` is the reply as plain text, with markdown removed.
   - The prompt also asks for replies without markdown.
5. **Every turn has a language.**
   - It comes from `language` on `send`, else it is read from the text.
   - It is echoed in `turn` and `done`.
   - It goes into the model's per-turn context ("Reply in: he").
6. **The conversation lives on the server.**
   - The conversation id comes from `open()`.
   - A typed panel and a voice session continue the same thread by passing the same id to `send`.
   - `open(scope)` also returns the person's latest open conversation for that page from the last 12 hours.

**Microphone slot.** The panel renders `<AssistantMicSlot>` (`components/sas/assistant/mic-slot.tsx`) in the composer. Its props:
- `appendText` for dictation: it puts words in the box, and the owner sends as usual.
- `send(text, language)` for voice mode.
- `cancel()` to stop the turn in flight.
- `onTurnEvent(listener)` to read `done.spoken` aloud.
- `api`, `conversationId`, `busy` and `disabled`.

It renders nothing until the Voice session fills it in.

## What `read_account` can read

Read only, through the services the pages use, scoped by the conversation's account id (another account's data is never returned). Only the account's own members can send a turn (the route checks `canConfirm`), the same people who see these pages. Test leads stay out, as on the pages.

| `what` | Service | Fields |
|---|---|---|
| `summary` | `countLeadsByTab`, `countQuotes`, `countAwaitingApproval`, `listOrders`, `listInbox` (counts), `openTeamQuestions` | Counts: leads per status tab, quotes and quotes awaiting approval, orders and unpaid orders, conversations per group, open team questions. Links to the pages. |
| `leads` | `listLeads` (10 most recent) | Name, company, status, market, last activity date, link. |
| `quotes` | `listQuotes` (10) | Quote number, lead (company or name), status as the list shows it, one-time and recurring totals, created date, link. |
| `orders` | `listOrders` (10) | Order label, lead, payment status, amount due and recurring amount, signed date, link. |
| `conversations` | `listInbox` (10) | Lead, channel, who handles it, date of the last message, link. No message text. |
| `team_questions` | `openTeamQuestions` (10, real open leads, as Needs you) | The question (marked as data), lead, date asked, link; where to answer. |

Never returned: phone numbers, emails, message bodies, buyer words of team questions, addresses.

## Missing in settings

`missingSettings` lists, in this order: the go-live essentials that are not done (company details, catalog, live price list, agent published, knowledge, sales terms, payments, test conversation); the company address; an empty playbook goal; no questions to ask; objections with no answer; offers that are on with no terms. The first 8 go into each turn's context; the prompt asks for them one at a time when the owner's task touches them, or when the owner opens the chat with nothing to do, and not in the middle of another task. While the account is not live, opening the panel shows a greeting built by code (no model call) naming the first item.

## Opening the panel

The URL parameter `?talk=<scope>` opens the panel. The scopes are `all`, `company`, `sources`, `knowledge`, `catalog`, `prices`, `playbook`, `order-form`, `go-live`, `settings`, `markets`, `lead-pages` and `voice`. The entry points:
- The launcher (`components/sas/assistant/launcher.tsx`): one small button in the bottom corner of every account page, round and icon-only on a phone. Its scope comes from the route (`scopeForPath`): a setup or settings page opens its own scope, any other page `all`. Each turn also sends the page path, so the assistant can explain the page the owner is on.
- One quiet line in the Overview setup card while not live ("Prefer to talk it through? Ask the assistant").

The panel is 400px wide on a desktop and full screen on a phone.

## Tests

All of these use the scripted model, so no paid calls:
- `tests/integration/setup-assistant.test.ts`
- `tests/integration/assistant-v2.test.tsx` (publish cards, `read_account` scoping, missing settings, the greeting, the Overview)
- `tests/unit/assistant-panel.test.tsx` (the panel, publish cards, the launcher's scope by route)
- `tests/integration/assistant-ongoing.test.ts` (sources, new and removed catalog items, item details, volume prices, fact edits and removals, the approval wording)
