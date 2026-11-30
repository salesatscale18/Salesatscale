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

### Names, faces and colours (owner, 30 Nov 2026)

Each buyer has a first name, a drawn face and a colour:

| id | name | colour (light tint / accent) | face |
|---|---|---|---|
| `ready` | Maya | green `#d8f0e0` / `#1d7a35` | long hair, smile |
| `price` | Daniel | amber `#fdecc8` / `#a15c07` | short hair, one raised brow, flat mouth |
| `competitor` | Priya | blue `#dbe7fb` / `#2357d0` | hair in a bun, slight smile |
| `partner` | Tom | teal `#d3eeec` / `#0f6f6c` | curly hair, thoughtful |
| `not_now` | Noa | coral `#fbdfd6` / `#b23a22` | bob, frown |

- The name is on the template (`PersonaTemplate.name`) and in the session's snapshot (`PracticePersona.name`, set by
  `buildPersona`). Snapshots stored before names have none: `personaName(persona)` falls back to the template's, so
  an old session shows (and its buyer answers to) the same name. No migration: `persona` is jsonb.
- The face and colour are platform data beside the templates, keyed by persona id (`lib/practice/buyer-look.ts`,
  `BUYER_LOOKS`), never in the database: every session finds its face from its template id. `BuyerAvatar`
  (`components/sas/practice/buyer-avatar.tsx`) draws it as an inline 64×64 SVG (server-renderable, sized by a prop;
  `role="img"` named by the buyer's name, or `aria-hidden` next to a written name). The avatar keeps its own colours
  in both themes, like a photo.
- The page's surfaces read each buyer's pair from CSS variables (`.sas-buyer--<id>`: `--buyer-tint`,
  `--buyer-accent`, `--buyer-text`) in `components/sas/practice/practice.css`, with dark values for the seller
  workspace's dark theme. `--buyer-text` is the accent for words (a little darker than the accent for green and
  amber in light, so it keeps at least 4.5:1 on the tint). A unit test keeps the CSS's light pairs equal to the data.
- Where the page shows a buyer, the name comes first and the type second ("Daniel" / "Says it is too expensive"),
  with the difficulty pill (Easy green, Medium amber, Hard red): the start view's buyer cards (64px face; the picked
  card takes the buyer's tint and a 2px border in its accent; real radio inputs, so keyboard and focus work and the
  form posts the persona id as before), the history list (28px face, the name before the type), the chat header
  (48px face, "{name} · {type}"; the buyer's bubbles in the buyer's tint, labelled with the name; the person's stay
  "You"), and the scorecard's header (the face and "{name}, {type}").

## Company buyers (`lib/practice/company-buyers.ts`, owner decision 30 Nov 2026)

Besides the five platform buyers, a company has buyers of its own: made by hand on the room's **Buyers** page now
(origin `manual`), and later proposed by the source analysis and approved by the company (origin `analysis`; the
stage's pure pieces and a paid eval exist, see "Proposing buyers from the sources" below; nothing in the product runs
it yet).

- **Data** (migration `drizzle/0024_practice_buyers.sql`): `practice_buyers` (`account_id` cascade, `name`, `look`,
  `title` (the type line), `description` (the picker's line), `difficulty`, `sheet` jsonb, `origin`, `evidence` jsonb
  (`SuggestionEvidence[]`, empty for manual), `status` `active` | `archived`, `language` (null = any),
  `created_by_user_id`, `created_at`, `updated_at`; index `(account_id, status)`) and `practice_platform_buyers_off`
  (`account_id`, `persona_id`, primary key both): the platform buyers a company switched off. No change to
  `seller_accounts`.
- **The sheet** (`PracticeBuyerSheet`, `lib/practice/types.ts`): `who`, `situation`, `answers` (playbook field key →
  this buyer's answer), `attitude`, `concern` (`{surface, when, hidden, settles}` or null), `practicalQuestion`,
  `goodOutcome` (`order` | `meeting` | `follow_up`), `plays`.
- **Sessions**: `practice_sessions.persona_id` stays text: a platform buyer keeps its id (`price`, …), a company
  buyer is `buyer:<uuid>`. `startPracticeSession` resolves either (`resolveSessionBuyer`: a platform buyer that is on,
  or an active company buyer of the same account; anything else `unknown_persona`; a buyer written for one language
  in another language `buyer_language`) and builds the snapshot with one function, `buildBuyerPersona`. For a company
  buyer (`buildCompanyPersona`): `templateId: "company"`, plus `buyerId`, `look`, `description`, `goodOutcome`;
  `who` + `situation` → "Who you are"; the playbook's questions become the facts WITH this buyer's answers (labelled
  by the playbook field's label; a question without an answer keeps "not written down; decide on a plausible
  answer…"; answers to keys not in the playbook are left out); attitude, concern, practical question and plays as
  written; topic and products from the playbook and catalog as for the platform buyers. The prompt wording is
  unchanged; the chat turn, the voice profile, the judge and every view read only the snapshot, so they work
  unchanged. Archiving a buyer later never changes a past session.
- **Faces**: `lib/practice/buyer-look.ts` keeps the five platform looks (keys and data unchanged) and adds
  `COMPANY_LOOKS`, twelve faces from seven hair shapes, seven skin tones and six colour pairs (violet, rose, slate,
  olive, indigo, sky); `LOOKS` is the whole set (the keys `practice_buyers.look` may hold). Each has its light pair and
  dark pairs in `practice.css` (`.sas-buyer--<key>`), `--buyer-text` at least 5:1 on the tint and the raised surface
  in both themes (a unit test computes the contrast). A snapshot's face: `personaLookKey` (a company buyer's `look`,
  else the template id, else the session's `persona_id`). Names: `lib/practice/buyer-pool.ts`, 30 neutral first names
  (none of the platform buyers'), and `assignNamesAndLooks(count, seed, taken)`, deterministic by seed, skipping names
  and looks in use.
- **The Buyers page** (`/app/<slug>/practice/buyers`, linked from the start view): the company's buyers (active, then
  archived) with Edit and Archive / Restore, and the five platform buyers with an on/off switch each. "Add a buyer" and
  Edit open a side panel (the list kit's `SidePanel`, `?panel=new`, `?panel=edit&buyer=<id>`): name (prefilled from
  the pool), a look picker, type, what to do, difficulty, best result, language, then the hidden sheet with short
  helper text, an answer input per current playbook question (the draft's, else the live version's), the concern (all
  four or none), the practical question and the plays (up to 6). `parseBuyerInput` checks everything on the server
  (required fields, enums, lengths, a half-filled concern, unknown plays or languages) and the form shows each error
  with the values kept. Edits keep answers to questions the form did not show.
- **Rules**: at least one buyer always stays available (switching off the last platform buyer, or archiving the last
  company buyer when every platform buyer is off, is refused: `last_buyer`). Access is the room's rule
  (`practiceAccess`: any member while the room is on; the page and every action check it on the server). Every query
  is scoped by account id. Audited: `practice.buyer_created`, `practice.buyer_updated`, `practice.buyer_archived`,
  `practice.buyer_restored`, `practice.platform_buyer_changed`.
- **The start view**: "Your buyers" (the active company buyers, the first one picked) before "Platform buyers" (the
  ones that are on); the group headings only show when the company has buyers of its own. A company buyer's card,
  history row, chat header, bubbles, scorecard header and voice stage show its name, look and type exactly as a
  platform buyer's.

### Proposing buyers from the sources (`lib/practice/buyers-stage.ts`; not wired yet)

The owner wants to judge the quality first, so nothing in the product runs this stage (no change to
`executeAnalysis`, no run kind, no UI). The pure pieces:

- `BUYERS_PROMPT_VERSION` (`buyers-v1`), `BUYERS_INSTRUCTION` (the owner-approved text, kept exactly) and
  `buyersInstruction(data)`: the instruction, then `<data>` JSON in a fixed key order (as `playbookInstruction`): the
  facts so far (topic, statement, status), the playbook (`questions`: key, label, hint, the ones a buyer answers;
  `objections`; `plays`: key, title, when, the seller's own card's "when" where it has one), the catalog in plain
  words (name and value line, never a price) and the company buyers it already has (title, who).
  `buyersStageData(...)` builds it from the account's material.
- `propose_buyers` (`BUYERS_TOOL_DEF`): strict, every property required, enums for good outcome, difficulty and plays,
  no nullable or union-typed parameter (the ready buyer's concern is four empty strings). As a wired stage it would
  go beside the pipeline's two tools (one fixed list, so the cache is shared); `PipelineRequest.tools` (optional,
  default `PIPELINE_TOOLS`, so stages 1 and 2 are unchanged) lets the eval send that list.
- `parseProposedBuyers(input, { fieldKeys, playKeys, sources, names })`: required texts, enums, a complete concern or
  none, answers only to playbook question keys, plays only from the list (at most 6), texts cut to their limits,
  evidence checked against the corpus with the pipeline's `cleanEvidence` (known source and locator, the quote found
  where it is credited), a second buyer with the same title dropped, and the privacy check: a buyer whose who or
  situation names a person or company of the corpus is dropped with the reason (`namesIn`, whole words, any case).
  The pipeline exposes no list of customer names (`customerNotes` are statements, and transcripts mask personal
  details), so the names are an input: the calls' speaker headings (`speakerNames`) plus whatever the caller knows
  (the eval passes its fixture's customer and caller names); wiring a real list is left for when the stage is wired.
  More than 6 kept are cut; fewer than 2 fail; 2 or 3 pass with a note.
- `toPracticeBuyer(proposal, { name, look })` / `toPracticeBuyers(proposals, { seed, taken })`: a `practice_buyers` row
  (origin `analysis`, evidence, no practical question), names and looks from the pool, deterministic by seed.

**The paid eval** (`scripts/eval-practice-buyers.ts`, as `scripts/eval-lean-agent.ts`): refuses without
`PAID_EVAL_APPROVED=1`; `--estimate` prints the token and USD estimate and makes no call; `EVAL_MAX_USD` is a hard cap
(max_tokens is lowered so even the worst case of the one call fits, or it refuses). An in-memory PGlite database with
the committed migrations, never `DATABASE_URL`. It seeds the fixture company Clearline (`scripts/eval-practice-buyers/`:
a website of three pages, a product sheet, a price list and three call transcripts with different buyers and
objections, about 3,200 words, all made up and category-neutral; `EVAL_CORPUS=demo` uses the repo's thinner demo
company instead), builds the corpus as stage 0 does, sends ONE request shaped as stage 2's (pipeline model, system
prompt and cached corpus block, the pipeline's tools plus `propose_buyers`, then the instruction and data), checks the
output and writes to `EVAL_OUT` (default a new folder in the OS temp dir): `raw-tool-input.json`, `buyers.json`, one
buyer prompt per buyer (`prompts/`, through `buildCompanyPersona` + `buyerSystemPrompt`), `report.md` (title,
difficulty, good outcome, plays, heard_in, answers filled, evidence, notes; dropped buyers; usage and cost) and
`usage.json`. The model: `ANTHROPIC_API_KEY`, or an Anthropic-compatible gateway at `ANTHROPIC_BASE_URL` (a dummy key
is sent when none is set); `EVAL_NO_FALLBACKS=1` drops the refusal-fallback beta. Estimate on the fixture (Sonnet 5.5,
table prices): about $0.12 per run (worst case about $0.20); wired after stage 2, reading the cache, about $0.08.
Tests (free): `tests/unit/practice-buyers-stage.test.ts`, `tests/unit/eval-practice-buyers.test.ts` and
`tests/integration/eval-practice-buyers.test.ts` (the whole flow with `ScriptedPipelineLlm`).

## The AI buyer (`lib/practice/buyer.ts`, `lib/practice/prompts.ts`)

The prompt's "Who you are" starts with one sentence, `Your name is {name}.`, so the buyer answers to its name; the
rest of the prompt is unchanged and still built from the snapshot only (stable per session). The judge's buyer sheet
starts `Buyer: {name}, {title} ({difficulty}).`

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

- **Start**: the start form's Mode offers "Voice call" when `VOICE_REALTIME` is not `off`, listed first and selected by
  default (owner, 30 Nov 2026); with calls off chat is selected as before, voice is shown disabled and the action
  refuses `voice_off`. "Practise again" keeps the mode of the session it repeats. A voice session's page shows the voice room (below) above the conversation, and "End
  and get scorecard". No composer: a voice session's buyer is the voice model (`runPracticeTurn` refuses voice
  sessions).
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
- **The language is fixed** (owner, 30 Nov 2026, after a live English call on Gemini where the buyer went on in
  German): see "The fixed language" below.
- **On the wire** the protocol roles stay "buyer" (the mic) and "agent" (the model); the page labels them "You" and
  the persona (`VoiceTranscript`/`VoiceCall` `agentLabel`, the bar's `audience: "practice"` words, `PRACTICE_WORDS`
  in `lib/voice/client/view.ts`). Stored rows: the person's lines `actor "human"` with `actor_user_id` = who started
  the call, the persona's `actor "buyer"` with no agent version, both with `voice_session_id`. The thread and the
  scorecard read them as chat lines.

### The voice room (the main practice experience)

`components/sas/practice/voice-stage.tsx` (`PracticeVoiceStage`, presentation only) on the test lab's call wiring
(`app/app/[account]/practice/call.tsx`: the same `VoiceClient`, server actions, protocol, readiness handshake, mute,
end, errors, "already in a call", time-limit notice). The shared `VoiceCall`, call bar and `VoiceClient` are
unchanged; the room reuses `VoiceTranscript` and the bar's state→words mapping (`barView`).

- **The stage**, a large rounded panel in the buyer's tint: a "Live" pill while the call is live and the time as
  "mm:ss of mm:ss" (before the call: "Up to mm:ss"); the face large (184px) on a disc inside two rings in the buyer's
  accent, which pulse only while the buyer speaks (static otherwise, none with `prefers-reduced-motion`); the name as
  the heading (`sas-display`), the type and the difficulty pill.
- **The status line** (`role="status"`): `barView` with `audience: "practice"` and the buyer's name
  (`agentName`), which reads the named practice copy of `PRACTICE_NAMED_WORDS` (`practice.voice.….named`, `{name}`):
  "Ready when you are" with Start call, "Calling {name}…", "{name} is speaking" (with a small animated sound bar),
  "{name} is listening" / "Your turn", "You are muted" / "{name} can't hear you", standby ("Wake {name}"),
  reconnecting, ending, and the ended state ("Call ended · m:ss", the cost exactly as the call bar shows it, then
  Call again and End and get scorecard). Without a name the practice bar reads `PRACTICE_WORDS` as before.
- **The caption**: the buyer's current or last spoken line (the model's lines only) in large text under the status;
  hidden until the buyer has said something. The person's lines are not captioned.
- **Controls**: round buttons with visible labels: Mute / Unmute (56px), End call (72px, danger; "Cancel call" while
  connecting), and a "You · Mic on / Muted" indicator in the person colour.
- **Side column** (under the stage on narrow screens): "Your brief" ("{name} left their details about {topic}. You
  are calling them back.", or without a topic "{name} left their details. You are calling them back.", then the
  buyer's one-line description), the running transcript (compact: name, time offset, line; the person's lines "You";
  follows new lines), and the recording note when the account records calls.

After a call the page refreshes as before and the stored lines show in the conversation below.

### The engine's guarded spots (`rolePlay`)

`VoiceProfile.rolePlay?: { micActor: "human"; modelActor: "buyer"; limitPrompt }`, read through one getter. No
other profile sets it, so every other call's path is unchanged (pinned by `tests/unit/voice-current-unchanged.test.ts`
and `tests/integration/voice-guarded.test.ts`, untouched). Under `rolePlay`:

1. `waitForTextTurn`: no wait (no chat agent answers a practice conversation).
2. `startRecording`: no spoken recording notice (`recordingNoticeSaid` stays false; the notice checks stay inert).
3. `sessionConfig`: no tools at all (`tools: [], withoutTools: true`, as the ElevenLabs retry without tools).
4. `trackSpokenLanguage`: the language heard never changes the call's language (one log line, `practice language:
   heard …; the call stays …`), so no "the buyer now speaks …" note either.
5. `limitPrompt()`: the practice time-limit prompt (a function of the call's language, which is the session's) instead
   of "offer to continue in the chat".
6. `tool-call`: answered `{ ok: false, error: "No tools on this call." }`, one log line, nothing runs.
7. The ElevenLabs barge-in note says "the caller".
8. `handleBuyerFinal`: the mic line stored as `human` with `actorUserId`.
9. `handleBuyerFinal`: no spoken opt-out (`record_opt_out`) and no card-number canned reply (masking stays).
10. `reviseBuyerLine`: no opt-out.
11. `moveAgentLinesAfterBuyer`: moves the `buyer` rows (the model's).
12. `finalizeAgentTurn`: the model line stored as `buyer`, `agent_version_id` null, no lead status update.
13. `sendsTranscriptionHint`: GPT-Realtime gets the session's language as the input transcription hint (as a test
    call with the language lock does), without `switch_language`.
14. `practiceLanguageCheck` (from `handleTurnDone` and `storeLateTranscript`): the fixed language's safety net (below).
    At call start the catalog's product names are loaded as the words that check ignores (as the lock does).
15. The `closed` event: an early close of a practice setup logs `practice setup closed early: config=… sent=<the
    frame's field names> extras=<the unproven fields of a full setup>`.
16. `configSummary` names the transcription hint on a config without tools (only a practice call has both).
17. `turnExtras`: `callTurnExtras` is asked as for a buyer call (`isTest && !rolePlay`): none of the test-calls-only
    turn-taking, smart turn ending or thinking effort (below, "Gemini: the first setup…").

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

### The fixed language (owner, 30 Nov 2026)

In the Simulation room the session's language is fixed: the buyer never switches. Before, the prompts said "If the
salesperson switches to another language, follow them", and a voice model that mis-heard a few words "followed" into
another language.

- **Prompts** (`lib/practice/prompts.ts`): the opening paragraph's second sentence is `The conversation is in
  {language}.` (call: `The call is in {language}.`), and the language line reads, in a chat, `Write only in
  {language}, for the whole conversation. If the salesperson writes in another language, answer in {language} and say
  you would rather continue in {language}.`; on a call, `Speak only in {language}, for the whole call, whatever
  language you think you hear. If something sounds like another language or is unclear, treat it as a bad line: say
  in {language} that you did not catch it and ask them to repeat.`
- **Profile**: every connection (start, reconnect, wake) is built for the session's language: the language the engine
  passes as spoken now is ignored; `expectedLanguages` is that one language; the pick-up word and the time-limit
  prompt are in it.
- **Engine**: under `rolePlay` the tracked spoken language never changes (guarded spot 4), so everything that reads it
  (the wake and reconnect instructions, the transcription hint, "say it in …" texts, the time-limit prompt) reads the
  session's language.
- **Provider fields**: GPT-Realtime gets the session's language as the input transcription's language hint on the
  full setup (the safe retry sends no transcription, as for every call; a refused hint is retried once without it
  first, as on test calls). Gemini Live has no proven language field (a transcription hint made live calls end on 21
  Nov 2026), so there the instructions carry it. Nothing unproven was added to the safe retry.
- **Safety net**: when the persona's finished line is clearly in another language (the language lock's word check,
  `replyLanguageDrift`: Hebrew and Arabic by letters, English, Spanish, Portuguese, French, Italian and German by their
  function words; another session language by script only), the engine sends one note, at most once per line, through
  the output queue, and logs `practice language: note sent (line in …, call …)`. GPT-Realtime and ElevenLabs Realtime:
  the silent note `(Note from the system, not from the caller: this call is in {language}. Continue in {language} only.
  Do not answer this note.)`. Gemini answers every text item as a turn (notes never go in mid-call there), so it gets
  a response request instead, as the language lock does on Gemini: `(Note from the system, not from the caller: this
  call is in {language}. Continue in {language} only: say your last line again briefly in {language}.)`.

### Gemini: the first setup of a practice call was closed (fixed for practice; open for test-lab calls)

Production, 30 Nov 2026: every practice call on `google/gemini-3.8-live` had its first setup (config=full, no tools)
closed by the Gateway in 16 ms with 1008 "WebSocket transform rejected frame"; the safe retry went through. What the
code shows (the adapter's mapping and `@ai-sdk/google` 4.0.124 `buildGoogleSessionConfig`, which the Gateway's codec
follows):

- The full no-tools frame is well formed: no `tools` key at all (`withoutTools` removes it), so no empty tools array
  and no empty function declarations; `providerOptions.google.defaultToolBehavior` is only stamped onto declarations
  and never reaches the setup by itself; no `toolConfig` is sent.
- The ONLY difference between the rejected full frame and the accepted retry frame was Google's turn-taking block,
  `providerOptions.realtimeInputConfig.automaticActivityDetection` (the version's "quick" style: end sensitivity HIGH,
  silence 350 ms), which `callTurnExtras` sends on test calls only (`GEMINI_TURN_TAKING_FOR_BUYER_CALLS` off).
- **Decision (30 Nov 2026): a practice call is product use, not an experiment.** The engine's `turnExtras` asks
  `callTurnExtras` with `isTest && !rolePlay` (guarded spot 17), so a practice call gets exactly what a buyer call gets
  there: no Gemini turn-taking block, no smart turn ending and no thinking effort while the `*_FOR_BUYER_CALLS`
  constants are off (and no `logSessionAck` from the block). A Gemini practice call's first setup is now the frame the
  Gateway accepted on the retry (`tests/integration/practice-voice.test.ts` pins full = retry), so it should connect on
  the first try; only a live call confirms it. The early-close log stays (`practice setup closed early: config=…
  sent=… extras=…`).
- **Still open, for the voice session (test-lab calls):** whether the Gateway rejects the turn-taking block on test-lab
  calls too (with tools), i.e. whether every test-lab Gemini call on a version with a non-default style, pause or
  interruption level also runs on the retry, or whether it rejects the block only in a setup without tools. One live
  test-lab Gemini call on such a version (owner's approval) settles it.

### Shared with real calls, and switched off

Shared: the relay, the model connection and its retries, standby and wake, the opener's wait for the browser and its
protection, the output queue, ElevenLabs speech when the version uses it, recording (the account's switch; the page
says in one line that practice calls are recorded, since the spoken notice is off), heartbeat and stale close, the
time limit, cost and the session row. Off: tools, the stage, quotes, order form, opt-out, card reply, language lock,
`switch_language` and the selling call's language notes (the practice call has its own fixed language and note,
above), the lead's status, the written opener, the after-call reply.

### Costs

Scripted mode (`VOICE_REALTIME=scripted`): free, the scripted model plays `PRACTICE_SCRIPT`. Live: priced like a
test-lab call on the version's voice model (by its usage, or its length), stored on `voice_sessions.cost_micros` and
counted in the account's spend and the platform budget; the scorecard is one more `practice_judge` call. A live call
in development needs the owner's approval with an estimate first (CLAUDE.md).

### Open live check

Gemini Live has taken a session with **no tools** (the safe retry of the production practice call, 30 Nov 2026); its
first setup is the open question above. GPT-Realtime and ElevenLabs Realtime have not run a practice call live yet: one
short call each (owner's approval first) confirms the provider takes a session without a tools field, the transcription
hint on GPT, and that the persona speaks first on the pick-up. Only live calls can confirm the fixed language works on
the models (the prompts, the hint and the note are tested with fakes only).

## Tests (voice)

`tests/integration/practice-voice.test.ts` (free fakes only: the scripted model and a hand-driven fake; `ScriptedLlm`
for the scorecard; "the fixed language": the profile on a wake/reconnect, the Gemini and GPT language fields and
frames, the note once per line and never on a selling call, the early-close log, the first setup equal to the retry
frame on Gemini and no turn experiments on GPT, while a test-lab call on the same version keeps them) and `tests/unit/practice-voice-view.test.tsx` (the bar's practice words, the transcript label).

Names and the voice room: `tests/unit/practice-buyers.test.tsx` (names and faces for all five, the CSS colour pairs,
the avatar, the prompt's name sentence exactly once with the rest byte for byte as before (snapshots recorded from the
prompts before the change), the judge's sheet, an old snapshot's fallback name) and
`tests/unit/practice-voice-stage.test.tsx` (the stage's status, caption and controls for each call state from a faked
snapshot; rings and sound bar animated only while the buyer speaks). The page tests check the buyer cards, the
history row, the chat and scorecard headers and an old snapshot's name.

Company buyers: `tests/unit/practice-company-buyers.test.tsx` (the snapshot from a company buyer, its prompt's facts
and structure, the form's validation, the looks and their CSS contrast, the name pool) and
`tests/integration/practice-company-buyers.test.tsx` (add / edit / archive / restore through the actions, platform
buyers off and the last-buyer rule, account isolation, the room's switch, the start view's groups, a whole chat session
with `buyer:<uuid>` through the scorecard with `ScriptedLlm`, past sessions unaffected, a one-language buyer).
