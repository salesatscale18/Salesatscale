# Simulation room (practice)

A person practises selling. They are the salesperson; an **AI plays the buyer**, built from the account's own
playbook and catalog; at the end a **judge** model call writes a **scorecard** against that playbook. The UI says
"Simulation room"; the code says `practice` everywhere (`lib/practice/**`, `/app/<slug>/practice`, table
`practice_sessions`, conversation channel `"practice"`), because `lib/simulator` and channel `"simulator"` are the
simulated buyer links.

Phase 1: chat practice, the scorecard, the page and the menu item. Phase 2 (below, "Voice practice"): the same
session spoken on a call, on the voice engine of real calls.

## Access

Owner decision (30 Nov 2026): a per-account switch, **on by default**. A company admin turns it on or off in
Settings › Simulation room (`seller_accounts.practice_room_off`, an opt-out like `voice_buyer_calls_off`; saved by
`savePracticeRoomAction` with the page's usual check, `requireAccount`, and audited as `practice.room_changed`).

- **On**: every member of the account (`requireAccount`: a member, or a super admin acting as it) sees and uses the
  room, chat and voice (voice while `VOICE_REALTIME` is not `off`). `practiceAccess(account)` in
  `lib/practice/access.ts`.
- **Off**: the page is `notFound()` and every action (start, send, score, practise again, start call, end call)
  refuses, for everyone including super admins: the switch is the control.
- **Whose sessions**: a person sees and opens only their own (`practice_sessions.user_id`): the history list, the
  session view, send, score, practise again and start call all check it on the server (`maySeePracticeSession`);
  another person's session id shows the start view and the actions go back to it. A super admin sees all of the
  account's sessions. One practice call per account at a time; "end my call" ends only the caller's own.
- **Menu**: Training › Simulation room is a feature item (`feature: "practice"` in `SELLER_NAV`); the layout passes
  the account's enabled features (`features={["practice"]}` while the room is on), for every viewer. Hiding the item
  is not the control.
- Spend: nothing new. The account's spend cap, the platform budget, the practice rate limit and the voice rate limit
  apply to every member. The test lab's own voice access (`voiceLabAccess`) stays super-admin only.

## Data model

- A session makes a hidden test lead (`is_test`, "Practice buyer · <persona>", source "Simulation room") and a
  conversation with `channel = "practice"`, `is_test = true` and `agent_version_id` = the version whose playbook is the
  standard (the draft by default, or the one picked).
- Lines are `messages` of that conversation: the person's are `actor = "human"` with `actor_user_id`, the AI buyer's
  `actor = "buyer"` with the reply's `usage` (the same shape `lib/agent/turn.ts` writes). Failures and the judge's
  call are `system` lines; the judge's carries its usage.
- `practice_sessions` (one row per session, account-scoped): `persona_id`, `persona` (the built persona sheet as used:
  a snapshot), `mode` (`chat`; `voice` in phase 2), `language`, `status` (`open` → `ended` → `scored` |
  `score_failed`; `scoring` while the judge runs), `ended_at` (the last end or scoring attempt, so also the scoring
  claim's time), `scorecard`, `scored_at`. Migrations `drizzle/0022_practice_sessions.sql` (the table) and
  `drizzle/0023_practice_room_switch.sql` (`seller_accounts.practice_room_off`, default false).

## Personas (`lib/practice/personas.ts`, no model call)

Five category-neutral templates: `ready` (easy), `price`, `competitor`, `partner` (medium), `not_now` (hard). Each
names the sales plays it exercises (`lib/agent/core/plays.ts`). `buildPersona` fills a template with the seller's own
material: the playbook's default opening topic, the playbook's chat questions ("What it asks") as the buyer's facts,
and the published catalog's plain names and value sentences (never prices). The playbook stores an example
*question* per question, not an example answer, so the buyer decides a plausible answer of its own and keeps to it
(the prompt says so; no value is invented in code).

## The AI buyer (`lib/practice/buyer.ts`, `lib/practice/prompts.ts`)

`runPracticeTurn` stores the person's line, sends one request (`practice_buyer` role, effort low, no tools, the
persona's stable prompt cached, the person's lines as `user` turns and the buyer's as `assistant`) and stores the
reply with its usage. The person writes first; the buyer never opens. A failed reply keeps the person's line and
can be retried ("Ask the buyer to reply again").

## The judge (`lib/practice/judge.ts`, `lib/practice/scorecard.ts`)

"End and get scorecard" ends the session and makes one call (`practice_judge` role) with one strict tool,
`submit_scorecard` (no union-typed parameters: a score is an integer 0-5, 0 = not applicable). The input is the
standard rendered from the session's agent version playbook (questions, objection answers, the objection method,
the persona's plays, active offers, limits, never-do rules), the persona's hidden sheet and the transcript with the
salesperson's messages numbered. The tool input is checked in code; anything invalid → `score_failed` (retry with
the same button). The overall 0-100 is computed in code from the applicable criteria (mean of 1-5 mapped to
0-100). Fewer than 2 messages from the person: refused with no model call and the session stays open.

Scoring is a **claim** (a double click or two tabs never run two judge calls): after the checks that need no model
call (not found, already scored, too short, rate limit, spend cap), one conditional update moves the session to
`scoring` and sets `ended_at` to now, from `open`, `ended` or `score_failed`, or from a `scoring` claim older than 3
minutes (`SCORING_STALE_MS`: the function running the judge died). Only the caller whose update returned the row calls
the judge; any other gets `already_scoring` (the action redirects back to the session, which shows "The scorecard is
being prepared"). The result is written only while that claim still holds (`status = scoring` and `ended_at` = the
claim's time), so a late judge call whose claim was taken over stores its usage line and nothing else. Success:
`scored` (never scored again); failure or an invalid scorecard: `score_failed` (retry allowed). The button is
disabled while its form is pending.

## Gates and costs

Every model call is one click by the person (Send, Ask the buyer to reply again, End and get scorecard). Each
checks: an API key (`llmConfigured`), the account's spend cap, the platform budget (`budgetGuarded`), the rate limit
`practice:<accountId>` (120 per hour, buyer turns and scorecards together), the session open (for turns) and of the
account. Usage is counted by `lib/ai/usage.ts` with no change there. Rough cost on Sonnet 5.5 at the table prices:
a buyer reply is about $0.005–0.02 (a ~2–4K-token prompt, cached after the first turn, and a short reply), a
scorecard about $0.02–0.05. Development runs that call the real API need the owner's approval first (CLAUDE.md).

## The seller agent stays off

Nothing of the selling agent runs on or lists a practice conversation: `runBuyerTurn` refuses it, the test lab's
list (`listTestConversations`) and page leave it out, the inbox's filters and `inboxConversation` leave it out,
take-over / hand-back ignore it, go-live's test count leaves it out, the written opener refuses it. A call on it
runs the practice profile (the AI buyer), never the selling agent (see "Voice practice"). Leads lists, overview, follow-ups and after-call replies already leave out test leads and test calls.
`lib/practice/channel.ts` holds the channel constant (no imports) for these guards.

## Tests

No test calls a real API. `tests/unit/practice.test.tsx` (personas, prompts, the tool and its validation, the
overall score, access, the menu item) and `tests/integration/practice.test.tsx` (a whole session on PGlite with the
scripted model `ScriptedLlm`, usage counted, refusals, account isolation, the agent kept off, the page and actions
for a member and a super admin, the switch on and off). The actions get their model from `lib/practice/model.ts`, which the integration
test replaces with `ScriptedLlm`.

## Voice practice (phase 2)

The person talks into the browser as the salesperson; the realtime voice model plays the persona. Owner requirement:
reuse the call wiring and configuration of real calls, so improvements to calls benefit both. So a practice call is
an ordinary **test** voice session (`createVoiceSession`, `isTest`) on the session's conversation, run by today's
`VoiceEngine` (`lib/voice/engine.ts`) with its own profile, `PRACTICE_PROFILE` (`lib/practice/voice-profile.ts`).

- **Start**: the start form's Mode offers "Voice call" when `VOICE_REALTIME` is not `off` (else disabled, and the
  action refuses `voice_off`). A voice session's page shows a call panel (the test lab's `VoiceCall`: call bar, live
  transcript, mute, end, time and cost; no typing, no tool chips) above the conversation, and "End and get scorecard".
  No composer: a voice session's buyer is the voice model (`runPracticeTurn` refuses voice sessions).
- **Actions** (`app/app/[account]/practice/voice-actions.ts`): `startPracticeCallAction` checks the account, the
  Simulation room's switch and the session's owner (a super admin: any session), voice on, the session open and of mode voice, the account not paused, the
  spend cap and the platform budget when live, one practice call per account (`lib/practice/calls.ts`), then
  `createVoiceSession` and returns the ticket, socket URL, mode, max seconds, model label and currency.
  `endMyPracticeCallAction` ends the person's own practice calls. A finished call leaves the session `open` (call
  again, or get the scorecard). "End and get scorecard" waits while a call on the session is pending or live
  (`error=in_call`); fewer than 2 spoken lines by the person: the existing "too short" refusal.
- **Configuration from the test lab**: `createVoiceSession` takes the voice model and settings from the
  conversation's agent version (the version picked at start), exactly as a test-lab call: model, voice, pace,
  turn-taking, "Voice from" (ElevenLabs speech), the call limit. The relay (`lib/voice/socket.ts`) reads the
  conversation's channel for a test session; a practice one always runs `VoiceEngine` with `PRACTICE_PROFILE` and the
  language lock off, never Classic or a pipeline engine, whatever `settings.engine` says.
- **The instructions**: `buyerSystemPrompt(persona, "call")` (the chat sheet; "sales practice call"; "How you speak"
  instead of "How you write"), then a short "On this call" block and, when the session already has lines (an earlier
  call, a reconnect or a wake), "What was said so far" from the stored rows, relabelled (the person "Salesperson",
  the persona "You"). The pick-up: `Say only: "Hello?"` (Hebrew: "הלו?"). No tools.
- **On the wire** the protocol roles stay "buyer" (the mic) and "agent" (the model); the page labels them "You" and
  the persona (`VoiceTranscript`/`VoiceCall` `agentLabel`, the bar's `audience: "practice"` words, `PRACTICE_WORDS`
  in `lib/voice/client/view.ts`). Stored rows: the person's lines `actor "human"` with `actor_user_id` = who started
  the call, the persona's `actor "buyer"` with no agent version, both with `voice_session_id`. The thread and the
  scorecard read them as chat lines.

### The engine's guarded spots (`rolePlay`)

`VoiceProfile.rolePlay?: { micActor: "human"; modelActor: "buyer"; limitPrompt }`, read through one getter. No
other profile sets it, so every other call's path is unchanged (pinned by `tests/unit/voice-current-unchanged.test.ts`
and `tests/integration/voice-guarded.test.ts`, untouched). Under `rolePlay`:

1. `waitForTextTurn`: no wait (no chat agent answers a practice conversation).
2. `startRecording`: no spoken recording notice (`recordingNoticeSaid` stays false; the notice checks stay inert).
3. `sessionConfig`: no tools at all (`tools: [], withoutTools: true`, as the ElevenLabs retry without tools).
4. `trackSpokenLanguage`: no "the buyer now speaks …" note.
5. `limitPrompt()`: the practice time-limit prompt instead of "offer to continue in the chat".
6. `tool-call`: answered `{ ok: false, error: "No tools on this call." }`, one log line, nothing runs.
7. The ElevenLabs barge-in note says "the caller".
8. `handleBuyerFinal`: the mic line stored as `human` with `actorUserId`.
9. `handleBuyerFinal`: no spoken opt-out (`record_opt_out`) and no card-number canned reply (masking stays).
10. `reviseBuyerLine`: no opt-out.
11. `moveAgentLinesAfterBuyer`: moves the `buyer` rows (the model's).
12. `finalizeAgentTurn`: the model line stored as `buyer`, `agent_version_id` null, no lead status update.

Socket: the channel read, then `practice` excludes Classic, the pipeline and the retired rt engines and picks
`PRACTICE_PROFILE` first. Service: `createVoiceSession` no longer refuses practice conversations;
`runningTestVoiceSession` / `endUserTestVoiceSessions` join the conversation and leave practice calls out (their
`scope: "practice"` is the Simulation room's own check, `lib/practice/calls.ts`), so a practice call neither blocks a
test-lab call nor is ended by "End that call", and the reverse. Scripted model: `PRACTICE_SCRIPT` (no tool steps),
picked when the session has no tools and the instructions start with `PRACTICE_CALL_MARKER` (the ElevenLabs retry
without tools keeps `DEFAULT_SCRIPT`), its own after-script answer, and the practice time-limit prompt said in
character.

Checked and left as they are (they already do the right thing on a test call): the "Voice call ended" line, the
written opener and the after-call chat reply (both skipped for test calls), the one-agent hold (a practice chat turn
never runs on a voice session), the test lab's lists and call summaries (practice conversations are not listed there),
usage and spend (`voice_sessions.cost_micros` of a live call counts as any call).

### Shared with real calls, and switched off

Shared: the relay, the model connection and its retries, standby and wake, the opener's wait for the browser and its
protection, the output queue, ElevenLabs speech when the version uses it, recording (the account's switch; the page
says in one line that practice calls are recorded, since the spoken notice is off), heartbeat and stale close, the
time limit, cost and the session row. Off: tools, the stage, quotes, order form, opt-out, card reply, language lock
and notes, the lead's status, the written opener, the after-call reply.

### Costs

Scripted mode (`VOICE_REALTIME=scripted`): free, the scripted model plays `PRACTICE_SCRIPT`. Live: priced like a
test-lab call on the version's voice model (by its usage, or its length), stored on `voice_sessions.cost_micros` and
counted in the account's spend and the platform budget; the scorecard is one more `practice_judge` call. A live call
in development needs the owner's approval with an estimate first (CLAUDE.md).

### Open live check

A realtime session with **no tools** has only run on real models in the ElevenLabs fallback path. One short live
practice call per model family (Gemini Live, GPT-Realtime, ElevenLabs Realtime) is needed, with the owner's approval,
to confirm the provider accepts a session without a tools field and that the persona speaks first on the pick-up.

## Tests (voice)

`tests/integration/practice-voice.test.ts` (free fakes only: the scripted model and a hand-driven fake; `ScriptedLlm`
for the scorecard) and `tests/unit/practice-voice-view.test.tsx` (the bar's practice words, the transcript label).
