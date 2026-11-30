# AI models and costs

## Roles

Every model call names a role. The role decides the model id (`lib/ai/models.ts`).

| Role | Used for | Default | Env override |
|---|---|---|---|
| `agent` | The sales agent in buyer chats (new agent versions) | `claude-sonnet-5-5` (user decision 2026-11-16; Opus 5.5 by setting `AGENT_MODEL`) | `AGENT_MODEL` |
| `pipeline` | Turning knowledge into a playbook draft | `claude-sonnet-5-5` | `PIPELINE_MODEL` |
| `pipeline_light` | Cheap bulk steps of the pipeline | `claude-haiku-5-5` | `PIPELINE_LIGHT_MODEL` |
| `practice_buyer` | Simulation room: the AI buyer a person practises selling to (`lib/practice/buyer.ts`) | `claude-sonnet-5-5` | `PRACTICE_BUYER_MODEL` |
| `practice_judge` | Simulation room: the scorecard after a practice session (`lib/practice/judge.ts`) | `claude-sonnet-5-5` | `PRACTICE_JUDGE_MODEL` |

An agent version keeps the model it was created with; `AGENT_MODEL` only affects new versions.

## Prices and cost estimates

- The price table in `lib/ai/models.ts` holds USD per million tokens for input, output, cache read,
  5-minute cache write and 1-hour cache write. The figures come from the Claude API reference
  (2026-11) and must be verified on anthropic.com/pricing.
- `AI_PRICES` (JSON) corrects or adds prices without a deploy, e.g.
  `{"claude-opus-5-5": {"input": 4, "output": 20}}`. Fields left out keep their default.
- `estimateCostMicros(model, usage)` prices one usage record in USD micros. A model without a
  price is left out of totals and listed as "No price for" on the admin account page.
- Haiku 5.5 has a higher price for prompts over 100K tokens; the table uses the lower one.

## Where usage is stored

Each agent reply stores `messages.usage` (JSON): uncached input, output, cache read and cache write
tokens summed over the model calls of that turn, plus the model that answered. A turn that fails
after some calls stores its usage on the "could not reply" system message. The knowledge pipeline
stores usage per stage in `pipeline_runs.usage` (`input`, `output`, `cacheRead`, `cacheWrite`) with
the run's model and `cost_estimate_micros`; both count toward the spend cap and the platform budget.
Live voice calls store their priced cost on `voice_sessions` (see "Voice calls"), which counts too.
Simulation room sessions (`docs/practice.md`) store each AI buyer reply's usage on its `buyer` message and the
judge's on a `system` message of the session's conversation, so they count the same way.

## Knowledge pipeline (`lib/pipeline`)

- Stage 0 (no AI): one corpus document from the ready sources (by id, sections by position, each
  tagged `<section source locator>`), an input hash (prompt versions, model, corpus, stage data) and
  an estimate (chars/3.5 tokens). A finished run with the same hash is reused with no call.
- Stage 1 (facts) and stage 2 (playbook) send the same tools, system and corpus block (5-minute cache
  breakpoint), so stage 2 reads the cache. Output comes through two strict tools in one fixed tool
  list, not `output_config.format`, because changing the output format between requests breaks the
  cache. Prompts are versioned in `lib/pipeline/prompts/`.
- Corpora over about 150K tokens: stage 1 per source on `pipeline_light`, stage 2 on a trimmed corpus.
- Limits suggested from sources are never "Never" rules. On approval each either updates a setting
  (discount without approval, an item's custom-pricing quantity in the price list's draft, the
  meeting or hand-over triggers) or becomes an approved exception (`playbook.exceptions`): the agent
  may offer it, and a quote that uses it (`create_quote` `exception`) waits for approval with the
  reason "Exception: <text>".
- Every run needs a confirm click after the estimate; tests use `ScriptedPipelineLlm`.
- Proposed practice buyers (`lib/practice/buyers-stage.ts`, prompt `buyers-v1`, tool `propose_buyers`): built and
  tested, NOT part of the analysis run yet. Its paid eval, `scripts/eval-practice-buyers.ts`, sends one stage-2-shaped
  request on a seeded in-memory company; it refuses without `PAID_EVAL_APPROVED=1`, caps spend with `EVAL_MAX_USD`
  and `--estimate` is free (about $0.12 per run on its fixture). See docs/practice.md.

`aiUsageThisMonth(db, accountId)` and `platformUsageThisMonth(db)` (`lib/ai/usage.ts`) roll this up
per UTC calendar month.

## Agreed follow-ups (no model call)

When a buyer needs time, the agent agrees a time and calls `schedule_follow_up` (part of a normal turn). The platform scheduler (`/api/cron/follow-ups`, every 15 minutes) then sends a fixed template message in the buyer's language (EN/HE, `lib/follow-ups/rules.ts`) with no model call. The model runs again only if the buyer replies, as for any buyer message.

## Check model availability (free)

Admin › Operations › AI shows whether `ANTHROPIC_API_KEY` is set and has a **Check models** button.
It calls the Models API (`client.models.retrieve`) for each role's model id: no prompt, no tokens.
Per role it shows available or not, the display name, the context window and the max output.
A check is reused for 10 minutes and every real check is written to the audit log
(`ai.models_checked`).

## Account spend cap

The cap is set per account (`monthlySpendCapMinor`, in the account currency). The model cost in USD
is converted with approximate rates (`DEFAULT_USD_FX`, override with `AI_USD_FX`, e.g.
`{"ILS": 3.7}`). `spendState(db, accountId)` returns:

- `ok`: under 80% of the cap.
- `warn`: 80% or more. The app shows a banner, and Overview › Needs you shows an item.
- `capped`: 100% or more. No new WhatsApp openers (`spend_cap` refusal), no new test-lab chats
  (in the app or from a tester's phone). Replies in open conversations continue, and a buyer who
  writes first still gets an answer.

Settings shows "AI usage this month: ~X of cap". The admin account page shows the tokens by type
and the cost by model. Usage is an estimate from token counts, not the Anthropic invoice.

## Platform budget (development guard)

`AI_PLATFORM_MONTHLY_BUDGET_USD`: when set and the total platform cost this month is at or over it,
every model call refuses with `AiBudgetError` before reaching the API. The agent then hands the
chat to a person and sends no automated reply. Unset means no guard. A value that is not a number
counts as $0.

## Voice calls (`lib/voice`)

A realtime voice model is the agent in a browser call: browser ⇄ our WebSocket relay ⇄ model.
Our server owns the model connection; the browser never sees the instructions, the tool
definitions or a provider token. The model gets the same playbook (the chat prompt with its chat
lines replaced, `lib/agent/core/voice.ts`) and calls the same tools, which run on our server.

- **Modes** (`VOICE_REALTIME`): `off` (default, no calls), `scripted` (the free fake model,
  `lib/voice/scripted-realtime.ts`: a person can click through a whole call; cost 0, never counted
  in AI spend and never a scenario result for a version) and `live` (the paid realtime model through
  the Vercel AI Gateway; needs `AI_GATEWAY_API_KEY`). `VOICE_MODEL` picks the model
  (default `google/gemini-3.8-live`); `VOICE_MAX_CALL_SECONDS` can shorten a call (8 minutes by default, 10 at most; standby counts).
- **Spend rule**: a live call spends money. In development and testing it needs the owner's
  approval first, with an estimate (CLAUDE.md, "AI spend"). Tests only use the scripted model;
  the Gateway adapter refuses to be built under the test runner or without `VOICE_REALTIME=live`.
- **Prices**: `DEFAULT_REALTIME_PRICES` in `lib/ai/models.ts`, USD per million tokens by modality
  (text in/out, audio in/out, cached in), written down from the product brief (2026-11-19) and to be
  verified on the providers' price pages. `AI_PRICES` corrects them with the keys `textIn`, `textOut`,
  `audioIn`, `audioOut`, `cachedIn`. A call is priced when it ends from the last usage snapshot the
  model reported (snapshots, not increments); without any, from the call length (`usage.estimated`).
- **Where it is stored**: `voice_sessions` (one row per call: mode, model, duration, usage,
  `cost_micros`, answer times, how it ended). Live sessions' `cost_micros` count toward the account
  spend cap, the usage display and the platform budget (`lib/ai/usage.ts`). Spoken turns are
  conversation messages with `voice_session_id`, `spoken_at_ms` and, for agent turns, `answer_ms`.
- **Language**: starts in the chat's language; the buyer can switch. The call starts in the
  conversation's language (English if the model cannot speak it) and goes on in any language the
  buyer speaks or asks for; product names are said as the seller wrote them, tool arguments follow
  the chat rules. The instructions name the likely languages (the conversation's, the account's
  selling languages, English). Gemini Live takes no input-transcription language, so that hint is in
  the instructions only; OpenAI's transcription gets it as a prompt. Each stored line carries the
  language it was spoken in.
- **Order form and ending**: after `send_order_form` the agent says, in one sentence, that the
  buyer can fill it in now while it stays on the line, then stays quiet unless asked (standby
  covers the quiet, with no idle end while the form is open). When the buyer asks to end the call, the agent
  says a short goodbye and calls `end_call`, a voice-only tool the engine handles (never in the
  chat's tools or prompt); the call ends as `agent_closed` and the conversation stays open.
- **Standby** (`lib/voice/call-rules.ts`, all values in one place): never pay for an idle call.
  When the agent has finished (no turn open, no tool running, nothing queued, the opening line
  spoken) and the buyer has been quiet for 30 s, the engine closes the model connection (the paid
  part) and sends `{t:'state', state:'standby'}`; the buyer's socket and microphone stay connected
  to our server, which listens with an energy speech detector (`lib/voice/vad.ts`: 250 ms of speech,
  clicks ignored, a noise floor that follows the room) and keeps the last 3 s of mic audio. Speech,
  typed text or a tap on the call bar (`{t:'wake'}`) reconnects the model with fresh instructions
  and the recap; the held audio goes first, so the buyer's first words reach it. A speech wake
  that produces no words in 8 s is a false wake: back to standby, and after every 3 the detector's
  threshold doubles. 3 minutes of standby with no speech ends the call (`idle`); while the order form
  is open (sent in the call, or `noteOrderFormOpen()`) only the call's limit applies. The limit
  counts standby; on standby it just ends the call. A wake whose model does not connect is retried
  once, then the call ends (`connection_lost`). Nothing is stored in the thread for standby.
  `voice_sessions.usage` keeps `activeSec` (model connected: the duration cost floor uses it),
  `standbySec`, `standbys`, `wakes`, `falseWakes` and a `wakeLog` (per wake: what woke it, speech
  detected → model ready, → first agent audio). This replaced the spoken "are you still there?"
  check and the 25 s + 20 s silence end.
- **Diagnostics** (`lib/voice/log.ts`): one `[voice] <session 8>` line per step, never transcript text
  or tokens: socket accepted (mode, model, maxSec), model connected (ms), every model close (code,
  reason, error or not, ms since connect, audio heard or not), reconnect/wake attempts (outcome, ms),
  provider events we do not use or errors (once per type per call), the browser socket's close and
  the end (reason, error code, durationSec, activeSec, who ended it). The same facts are stored in
  `voice_sessions.usage.endDetail` (`by`, `clientClose`, `modelClose`, `lastError`), shown to platform
  admins under "How it ended" in the test lab. A model that closes a session before it said anything
  is never a normal end: one retry with only the session fields proven on that model family
  (`PROVEN_SESSION_FIELDS` in `lib/voice/gateway-realtime.ts`; it says the opener if it was never
  heard), then the call ends with `model_closed_early`. A connection's close is handled once (a
  session-closed and the socket's close are one event).
- **Loudspeaker** (`lib/voice/client/output.ts`): the agent plays through an `<audio>` element fed
  by a `MediaStreamAudioDestinationNode` (as a WebRTC call does), falling back to the AudioContext
  output. The mic keeps echo cancellation. `setOutputDevice` / `outputDevices` switch the output
  where the browser allows it (desktop Chrome/Edge); iOS Safari and most Android phones list no
  choice and route by the system. To check on real phones: speaker (not earpiece) on iOS Safari and
  Android Chrome, volume, echo on speaker and barge-in while the agent talks, a Bluetooth headset,
  the screen locked and back.
- **Simulation room calls** (`docs/practice.md`, "Voice practice"): a practice call is a test voice session on a
  practice conversation, run by `VoiceEngine` with `PRACTICE_PROFILE` (`lib/practice/voice-profile.ts`): the person at
  the mic sells, the model plays the buyer persona, no tools, in the session's FIXED language (never switched; GPT gets
  it as the transcription hint; a line in another language gets one note). The engine's `profile.rolePlay` guards are
  listed there; no other profile sets it, so other calls are unchanged.
- **Buyer calls** (release 2, `lib/voice/buyer.ts`): "Switch to voice" at the edge of the buyer chat's
  composer, a channel switch from text to voice and back (End reads "Back to text"), with no notice
  in between. Offered only when every gate holds (voice on, buyer calls not turned off for the account (`voiceBuyerCallsOff`, an opt-out: on for every account unless a seller turns it off in Settings › Voice), account
  live (a simulated chat counts a setting-up account as live), under the spend cap and platform budget in live mode, the chat open
  and held by the agent, any chat language, case or region). Contact hours do not apply: a buyer can chat or talk at any hour (they limit only what the agent starts). On a simulated chat a
  failed gate shows the button disabled with the reason; a real buyer sees no button. The chat token
  is the only credential (`POST /chat/<token>/voice`, 6 calls per link per hour; it refuses with the
  same reason). The first call records `consent_records.voice_consent_at` silently. The call joins
  the chat's own conversation: with agent messages already there the agent does not greet,
  re-introduce itself or say it is automated (only if asked); it picks up from the chat in one short
  line, and the instructions carry the last 20 chat lines. Text typed in the chat during a call goes
  into the call (stored once, marked `typed_in_call`); a chat POST meanwhile is refused (`in_call`).
  The relay never sends tool messages to a buyer's call. Settings › Voice holds the switch.

## Tests

Tests never call the real API: the agent and the Simulation room use `ScriptedLlm`, the availability check a fake
`models.retrieve`, voice calls the free `ScriptedRealtime` with a hand-moved clock.

## Scored test rounds (`tests/e2e/demo/scored-round.spec.ts`)

Nine scripted test buyers (`tests/e2e/demo/buyers.ts`: straight, has a solution, price first, too
expensive, changes quantity, Hebrew, sceptic, think it over, competitor) talk to the real agent
through the buyer simulator (`/chat/<token>`) on a deployed site. Each buyer is a new simulated
buyer on a demo account, added through Leads › Add simulated buyer. The buyer's replies are fixed
steps that react a little to what the agent says. No model plays the buyer, and a buyer sends at
most 10 messages. Each conversation is scored in code against the checklist in
`tests/e2e/demo/score.ts`, with no model grading.

**Paid.** Every buyer message starts one agent turn, and each turn makes a few model calls. Under
the CLAUDE.md AI spend rule, each run needs the user's approval first, with what will run, how many
buyer messages and the estimated cost. Before asking:

- **Count the buyer messages.** A full round of nine is about 42 buyer messages if the agent
  follows the target flow (the dry round sends 42), more if it asks extra questions. The hard limit
  is 90.
- **Estimate the cost per turn.** At the table prices this is roughly $0.02–0.05 on Sonnet 5.5.
  Check it against `messages.usage` from a one-buyer run first (`SCORED_ROUND_BUYERS=1`).

Flags:

| Flag | Effect |
|---|---|
| `SCORED_ROUND_PAID=1` | Required for the paid round. Without it every test is skipped. It is never set in CI, and the spec also skips when `CI` is set. |
| `SCORED_ROUND_DRY=1` | Free. Runs the same scripts and scorer against a fake agent (`fake-agent.ts`), with no browser and no network. Takes precedence over `PAID`. The same dry round runs in `npm test` (`tests/unit/scored-round.test.ts`). |
| `SCORED_ROUND_BUYERS=1,2,6` | Runs only these buyers. The default is all nine. |
| `SCORED_ROUND_ACCOUNT=<slug>` | Reuses that account. Without it, a new demo account is created from /sadmin (free). |
| `SCORED_ROUND_STATE`, `SCORED_ROUND_TURN_MS`, `SCORED_ROUND_QUIET_MS` | Set the state file, the hard timeout per turn (default 180 s), and the quiet time after the reply (default 10 s). |

```
SCORED_ROUND_PAID=1 E2E_BASE_URL=https://salesatscale18.vercel.app E2E_EMAIL=... E2E_PASSWORD=... \
  npx playwright test -c tests/e2e/demo/playwright.config.ts scored-round --workers=1 --trace off
```

**Resuming a run.** The state file is `test-results/scored-round-state.json`. Each step is
recorded before its message is sent. If a run stops, a re-run skips the buyers that already
finished. A buyer that was cut off mid-conversation is not continued: its chat is read back for
free and scored as "interrupted". A paid turn is never retried. Delete the state file to start a
new round.

**Results.** They go to `test-results/scored-round/<timestamp>/`:

- `buyer-<id>-<key>.json` and `.md`: the transcript and its score, one pair per buyer.
- `scored-round-summary.md` and `.json`: score and failed checks per buyer, plus the number of
  buyer messages sent.
