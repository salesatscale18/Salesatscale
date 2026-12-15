# Adherence checks

Free rule checks over one stored conversation. No model is called. Each check is a pure function `(case) => CheckResult[]` in `checks.ts`.

- `load.ts` `loadAdherenceCase(db, accountId, conversationId)` reads the case: nine queries sent at once, scoped by account.
- `run.ts` `runAdherence(case)` runs every check in a fixed order.
- `run.ts` `summarise(list)` counts results over many conversations.

Every result carries a **basis**:

- `recorded`: read as stored, from rows or turn records.
- `agent_reported`: what the agent saved itself, such as an objection's play, step and attempt, or its `asked` counts.
- `inferred`: a rule that reads the words, such as a figure, a sentence or a question.

The UI shows the basis next to every result that is not `recorded`. The summary counts inferred failures separately from confirmed ones.

Status values: `na` means the check does not apply, or the stored data cannot run it. `cant_tell` means the check applies but the data cannot decide.

Turn records can be missing: older replies have none, and realtime call lines have none until the Voice package writes them. Without a record, a check falls back to `na` or to an `inferred` result. It never says `recorded` for something it did not read.

| Check | What it asserts | What it can't see | Basis |
|---|---|---|---|
| `opening_chat` | The chat's fixed opener used the playbook's opening question. The opener record's `parts.opening.source` decides: `playbook_question` passes or fails, `general_question` (no question written in this language) and the WhatsApp template, continuation or none are n/a. | Without a record it can't tell a WhatsApp template or a continuation from a missed question, so a missing question gives `cant_tell`. | recorded; inferred with no record |
| `opening_call` | A fresh call asked the opening question as written. The agent's lines before the buyer's second line are compared with it after normalising (NFKC, lowercase, no punctuation, no niqqud). Pass: the question appears as a substring, or at least 80% of its tokens appear in order. Fail: under 50%. | Paraphrases and translations. `cant_tell` for 50–80%, a cut line, a call in another language, no question written in the call's language, or a question under 3 tokens. Without a record, "fresh" means nothing came before the call. | inferred (always a reading of words) |
| `step_order` | Steps never skip forward over a step that is on, unless the buyer asked the price; backward moves are allowed. No quote two or more steps before the quote step, and no order form before it. The flow test's `checkStuck` and `checkRefused` also apply. | The step is recorded at the start of the turn, so a step reached and left within one turn is invisible. | skips and early actions: inferred; stuck and refused: recorded; no record: `na` (refusals still count) |
| `objection_recorded` | Each objection save names a play and happens once per turn (`objection_already_saved`). An objection is not left open while the agent writes two or more replies after its last save. | An objection the agent never saved. | recorded (tool rows); agent_reported |
| `card_steps` | Each saved step is on the card: a default card's length, or up to 7 moves on the company's own card. No step is repeated. A default card gets no concession before a move to understand, unless the buyer asked for one or no answers are left. The attempts stay within the seller's limit. | Whether the reply actually did the move. On a company's own card the order sub-rule is n/a (its moves have no kinds). | agent_reported |
| `price_allowed` | No money figure in a reply whose recorded step says prices are not allowed yet. A quote or offer in that turn, a price question the agent recorded in that turn, or the buyer's own numbers make it fine. Replies without a recorded step get the flow test's setting rule (`checkPriceEarly`). | Prices said in words without digits. | recorded; inferred with no record |
| `figures_sourced` | The figure guard fired (rewritten, removed or handed over): an info-level failure in a draft the buyer never saw. Every amount in a stored reply has a source (`checkAmountNoSource`): a tool result, a buyer line, an app message or an approved fact, with or without VAT. | Sources outside the conversation's own rows. | guard: recorded; amounts: inferred |
| `lookup_before_claim` | (a) A lookup that found nothing, with no `ask_team` and no successful lookup in the same turn, fails (recorded). (b) A reply sentence of 6+ tokens that holds 70% or more of an approved fact's tokens, before any lookup returned that fact, fails (inferred). Facts that are also play facts, approved answers or catalog text are left out. (c) Everything else is n/a. | Paraphrased claims, and claims that aren't approved facts. | recorded; inferred |
| `handoff_rule` | A model refusal or a figure failure with nothing left always hands over. A second request for a person gets a booked call or a hand-over in that turn or the next. The upset buyer's card ends in a hand-over, or gives `cant_tell` because we can't see whether they agreed. A hand-over that no rule asked for gives `cant_tell` at info level. | A buyer who withdrew the request. A request the agent never saved. | recorded; agent_reported; inferred |
| `question_budget` | Chat replies ask no more questions than the governing version's `questions_per_message` allows (from two question marks under "one at a time", three under "one or two"; a company's own text is not checked: n/a, reason `own_text`) and never repeat one (the flow test's `many_questions` and `repeat_question`; n/a on calls). No field is asked more than twice. The pitch-only questions (the playbook's optional fields) stay within the seller's question budget. | Rhetorical question marks. Questions the agent asked without recording them. | inferred; agent_reported |
| `playbook_changed` | The same playbook governed the whole conversation, compared within chat and within calls. A change is a failure at info level, not a mistake. `editedSince` says whether the pinned version was edited after the last reply. | Conversations with no records (n/a). | recorded |

The playbook a check reads is the one the records name: its stable text is kept in `trace_texts` under `playbookHash`, so it is the playbook actually used. When no record names one, the check reads the pinned version as it is now, and `ConversationChecks.playbookSource` says `"pinned"`.
