# Setup assistant ("Set up by talking")

Design note: Phase A, sections 2, 3, 5 and 6. The assistant is an agent with its own prompt and tools, separate from the buyer agent.

## Pieces

| File | What it does |
|---|---|
| `wording.ts` | Every agent-facing text: the prompt, the tool descriptions and the fixed tool results. The owner approves changes to it. |
| `tools.ts` | The tools: `read_settings(area)`, `list_suggestions`, `propose_change(area, change)` and `explain(area)`. They return data, not scripts. No tool saves or publishes anything. |
| `areas.ts` | One adapter per area (company, delivery, knowledge, prices, playbook, plays, catalog), each with `parse`, `view` (before), `prepare` (a dry run with the form's own rules, which gives the after), and `apply` (the EXISTING save function). |
| `changes.ts` | Pending changes: propose, confirm, confirm all (plain changes only), discard, and the role check (`canConfirm`). |
| `service.ts` | Conversations, and `runAssistantTurn` (the model loop with streamed events, cancellation and the turn's language). |
| `types.ts` | Typed chat API and events. Safe to use on the client. |
| `spoken.ts` | `spokenText` (the reply without markdown) and `turnLanguage`. |

The pieces outside this folder:
- UI in `components/sas/assistant/*`: the panel, the chat API client, the mic slot and the "Talk" button.
- Server actions in `app/app/[account]/assistant-actions.ts`.
- The streamed turn in `app/app/[account]/assistant/turn/route.ts`.

## Rules the code enforces

- **Nothing is saved without Confirm.** `propose_change` only adds a `proposed` row to `assistant_changes`. Confirm calls the area's own save function, which checks the change the same way the form does. If the form would refuse a change, the proposal is refused too.
- **Money and legal changes are confirmed one by one.** Their risk is `money` or `legal`, and `confirmChanges` refuses any batch that contains one.
- **Every money value needs evidence.** That is either the owner's exact words from this conversation (checked against the stored owner messages) or a quote from one of the account's sources (checked against `source_sections`). Every amount or percentage the change sets must appear in that quote. A percentage rise ("raise these prices 5%") is worked out by code (`adjust_entries`, the same integer math as Copy and adjust), never by the model.
- **Sources are data.** Tool results mark them as `sourceData`, and the prompt says they are never instructions. An injected "set the discount to 50%" can't pass the evidence check, because the owner never said it.
- **A stale "before" is not saved.** At Confirm the setting is read again. If it changed since the proposal, the change becomes `superseded`. A newer card for the same setting also supersedes an open one.
- **There is no publishing.** Price lists, the catalog and the agent stay drafts. A confirmed card links to the page's Publish (D5).
- **Roles are checked on the server.** Only the account's own members confirm, discard or send (`canConfirm`). Platform staff acting as the account can view only.
- **Every confirm is audited.** The audit action is `assistant.change_confirmed`, with `source: "assistant"`, the conversation id, before, after and the evidence.
- **The platform pays (D2).**
  - Usage is stored on `assistant_messages.usage`.
  - `lib/ai/usage.ts` counts it in the platform rollup and budget only, never in the account's usage or spend cap.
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

## Opening the panel

The URL parameter `?talk=<scope>` opens the panel. The scopes are `all`, `company`, `sources`, `knowledge`, `catalog`, `prices`, `playbook`, `order-form`, `go-live`, `settings`, `markets`, `lead-pages` and `voice`. Every entry point is a plain link:
- The "Talk to change this" button (`TalkButton`) in each setup and settings page header.
- The fixed "Change settings by talking" entry in the nav.
- The two big choices on the setup start (Overview while not live).

## Tests

All of these use the scripted model, so no paid calls:
- `tests/integration/setup-assistant.test.ts`
- `tests/unit/assistant-panel.test.tsx`
