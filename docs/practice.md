# Simulation room (practice)

A person practises selling. They are the salesperson; an **AI plays the buyer**, built from the account's own
playbook and catalog; at the end a **judge** model call writes a **scorecard** against that playbook. The UI says
"Simulation room"; the code says `practice` everywhere (`lib/practice/**`, `/app/<slug>/practice`, table
`practice_sessions`, conversation channel `"practice"`), because `lib/simulator` and channel `"simulator"` are the
simulated buyer links.

Phase 1: chat practice, the scorecard, the page and the menu item. Phase 2 (below, "Voice practice"): the same
session spoken on a call, on the voice engine of real calls. Since P1 of the session recipes (design:
`docs/practice-design.md`; as built: "Session recipes (version 2)" below) a session is a recipe of a character, a
customer profile, objections and a goal; the five fused buyers are version 1, kept only so their sessions keep working.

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
- `practice_sessions` (one row per session, account-scoped): `persona_id` (version 2: the character id; version 1: the
  persona template), `persona` (the session's snapshot, jsonb: a version 2 recipe or a version 1 persona sheet), `mode` (`chat`; `voice` in phase 2), `language`, `status` (`open` → `ended` → `scored` |
  `score_failed`; `scoring` while the judge runs), `ended_at` (the last end or scoring attempt, so also the scoring
  claim's time), `scorecard`, `scored_at`. Migrations `drizzle/0022_practice_sessions.sql` (the table) and
  `drizzle/0023_practice_room_switch.sql` (`seller_accounts.practice_room_off`, default false).
- P2 (migration `drizzle/0024_practice_profiles.sql`): `practice_profiles` (a company's customer profiles) and
  `practice_objection_notes` (per catalogue key: a "what is usually behind it" note and an on/off switch); see
  "Customer profiles and objection notes (P2)" below. A session copies what it uses into its snapshot, so neither
  table is read for a stored session.

## Session recipes (version 2, P1 as built)

New sessions are always version 2. Every piece is pure code (no model call) and deterministic by the session id.

- **Characters** (`lib/practice/characters.ts`): Maya, Tom, Daniel, Priya, Noa and Omar with the design's texts
  (`temperament` for the picker; `behaviour`, `earns`, `loses` for the prompt), starting stance, voice levers (pace,
  turn style) and level lines (mild / strong). The five old faces live on as characters (ready → maya, price → daniel,
  competitor → priya, partner → tom, not_now → noa: same hair, skin and colour); Omar is new (short dark hair, slate
  blue `#dde5f0` / `#3d5a80`, dark `#18202c` / `#9db8e0`). Looks are keyed by character id (`.sas-buyer--<id>`);
  `lookId` maps a version 1 persona id to its character. Each face has a resting expression that fits the temperament
  and every face can show `NEUTRAL_FACE` while the character is hidden (`BuyerAvatar neutral`).
- **Objection catalogue** (`lib/practice/objections.ts`): the eleven platform practice sheets (`play:<key>`: `says`,
  two or three `behind` reasons, `settles`, the must-raise timing line) and every objection of the session version's
  playbook (`pb:<16 hex of two FNV-1a hashes of the normalised text>`: `says` as written (the prompt and the judge's
  sheet render it "You say, in your own words: …"), `settles` "the salesperson deals with what is behind it and answers
  along these lines: {the approved answer, one line, at most 400 characters}", `behind` from the platform sheet its
  words match, else the fixed fallback; timing: the "all others" line). The must-raise entry is first in the pool and
  the prompt says "You raise the first of these at a natural moment: {when}" ("You raise this…" with one entry). One
  `behind` per pool entry is drawn at start with a generator seeded by `<session id>:behind` and stored.
- **Customer profile**: the generic profile, or one of the company's (P2, below). The generic one (`lib/practice/recipe.ts genericProfile`): title "A small
  business, the owner decides", the design's `who`, no situation (the prompt's default line with the opening topic),
  the playbook's chat questions without answers (`facts`, each with key, label and hint), readiness `considering`, the
  good outcome from the playbook's outcomes (order form → order, else meeting, else follow-up).
- **Goal and difficulty**: the goal is the profile's good outcome limited to the playbook's outcomes. Difficulty sets
  the level (easy, medium: mild; hard: strong), the objection cap (1 / 2 / 3; easy with a ready profile on Autopilot:
  none) and one step of the starting stance (easy more open, hard more guarded).
- **Modes**: Autopilot (the whole catalogue is the pool, smart autopilot picks the must-raise one; hidden), focus (one
  ticked), several (the ticked ones; smart autopilot picks the must-raise one among them), none (no pool: the buyer
  asks one practical question).
- **Smart autopilot** (`lib/practice/autopilot.ts`): over the person's scored sessions on the account (newest 200):
  weight 3 never practised, 2 average under 60, else 1, ×0.3 when used in either of the last two sessions; for
  characters (average overall), the profile (the company's active profiles for the session's language and the generic
  one, which has weight 1 beside company profiles; alone, the usual weights) and objections (each raised objection's 1-5
  score on 0-100; company objections ×1.5; "used" = raised or must-raise). Difficulty: easy for the first two sessions,
  then medium, hard when the last five average 75 or more. Version 1 sessions count toward the session count and the
  overall average only. Picks in a fixed order (character, profile, must-raise objection) on the generator seeded by the
  session id.
- **The snapshot** (`PracticeRecipe` in `lib/practice/types.ts`): `{ v: 2, character: { id, level }, profile,
  objections: { mode, max, pool: [{ key, says, behind, settles, when, must }] }, goal, difficulty, hidden: { character,
  objections }, company, topic, products, language }`, built by `buildRecipe` and stored by `startPracticeSession`
  (`persona_id` = the character id, the test lead "Practice buyer · {name}"). The person's history is read by
  `practiceHistory` (own scored sessions only).
- **Hidden**: Autopilot hides the part it picked (character: temperament and level; objections) until the scorecard;
  "Surprise me" hides chosen ones too. The name and the face always show; the face is neutral while hidden. Hidden mode
  never changes the call or the prompt.
- **The buyer prompt** (`lib/practice/recipe-prompts.ts recipePrompt`, chat and call): the design's template, built
  from the snapshot only (byte-stable per session), with the fixed-language lines and channel lines exactly as in
  version 1 (`howYouTalk`, shared), except three channel bullets (version 2 only, designer 1 Dec 2026): the length
  bullet defers to "How you behave" ("unless "How you behave" above says you talk more") and "do not volunteer your
  facts or your concerns". `sessionBuyerPrompt` picks by the snapshot's version.
- **The judge** (`JUDGE_SYSTEM_V2`, `SCORECARD_TOOL_DEF_V2`, `recipeJudgeInput`): version 1's instructions plus the three
  approved additions; the input is the standard (with the plays of need, fit, value and the pool's platform plays) and
  the recipe sheet (character, level, start, earns, loses, the customer, the goal and the numbered pool, must-raise or
  optional). The tool stays strict with no union-typed parameter: `criteria` (opening, discovery, listening,
  recommendation, price, closing, rules, adapting; 0-5), `objections` (one item per raised concern: `concern` = its
  number in the sheet, `score` 1-5, `found_behind` yes/no, `evidence`, `advice`), `stance` (`start`, `end`, up to 5
  `turns`: message, up/down, note), and the version 1 fields. `parseScorecardV2` maps concern numbers to pool keys, keeps
  the first item of a concern judged twice, refuses anything else invalid, computes `objectionScore` (the mean) and the
  overall (the applicable criteria and that mean). The stored scorecard has `v: 2`.
- **Version 1 sessions** keep working everywhere: an open one continues with the version 1 prompt (chat and call) and is
  scored with the version 1 judge and shape; past ones and their scorecards render as before; "Practise again" on one
  starts a version 2 session with its buyer's character and objection (partner → someone else decides; ready → none).

### The start view, the coverage strip, the session and the scorecard

- **Start** (`app/app/[account]/practice/start-view.tsx`): first the Character cards, right after the intro (an
  Autopilot card, the default, then Maya, Tom, Daniel, Priya, Noa and Omar with face, name and temperament; one radio
  group posting `character`), with the "Surprise me" checkbox under them; then the language and the playbook version;
  then a folded "Customise" panel (`<details>`) with three parts, each on Autopilot by default: Customer (Autopilot,
  the company's active profiles, the generic profile, and a link to "Customers and objections"; a profile written for
  one language shows only while that language is chosen), Objections (Autopilot or None, and a checklist of the default
  version's catalogue without the entries the company switched off: ticks replace Autopilot; None wins), Difficulty (Autopilot, Easy, Medium, Hard); then one primary button "Start a call"
  (mode voice) and "Chat instead" (calls off: one "Start a chat" button and a note). The cards (`practice.css`, a size
  container) are equal in width and height: seven in one row when the form is wide, three or two per row in between,
  and on a phone a horizontal scroll row with scroll snap inside its own scroll container (the page never scrolls
  sideways); a small client component (`components/sas/practice/character-row.tsx`) brings the selected card fully
  into view in that row on load and on selection, and without JS it is a plain scroll row. `parseRecipeChoice` reads
  the form on the server; anything unknown is Autopilot; ticked keys unknown to the chosen version are dropped.
- **Your practice**: the coverage strip (`practiceCoverage`): the person's scored sessions and average, each character,
  each customer (only when the account has company profiles: its active ones by title, then the generic one) and each
  catalogue objection that is on, with its average (0-100) and count, or "Not yet practised".
- **Session**: the voice room and the chat header show the character (name, face, the temperament and level unless
  hidden, the difficulty). The brief (beside the stage on a call, under the header in a chat) shows the customer and
  the chosen objections, or "Read the buyer: the scorecard will show who they were."
- **Scorecard** (`scorecard-view.tsx`): version 2 reveals the recipe ("Who they were": character, temperament, level,
  starting stance, difficulty, customer, a company profile's who and situation, best realistic result), one row per objection (the must-raise and the raised
  ones: score, found what was behind it, what was behind it, evidence and advice; the rest of the pool folded away),
  the criteria with "Adapting to the buyer", and the stance timeline next to the key moments. Version 1 scorecards
  render as before.
- **Practise again** (version 2): the same character, difficulty, company customer profile and chosen objections
  (Autopilot picks again; a profile archived since: Autopilot).

### Customer profiles and objection notes (P2)

Design sections 4, 5, 7 and 10; differences in `docs/practice-design.md` "P2 as built". Code: `lib/practice/profiles.ts`
(validation, queries, audit), `lib/practice/recipe.ts` (`companyProfileSnapshot`, the pick), `lib/practice/objections.ts`
(`applyObjectionNotes`), the page `app/app/[account]/practice/setup/**`.

- **Tables** (migration 0024): `practice_profiles` (`account_id` cascade, `title`, `who`, `situation` (empty: the
  prompt's default line), `answers` jsonb (playbook field key → answer), `readiness`, `good_outcome`, `language` (null:
  any), `origin` `manual` | `analysis`, `evidence` jsonb (`SuggestionEvidence[]`, empty for manual), `status` `active` |
  `archived`, `created_by_user_id` set null, timestamps; index (account_id, status)) and `practice_objection_notes`
  (primary key (account_id, objection_key) with the catalogue's `play:<key>` / `pb:<hash>` keys, `behind` nullable,
  `enabled` default true, `updated_at`). No row: on, no note.
- **A session's profile**: the start reads the account's active profiles for the session's language (any-language ones
  and that language's) and builds the snapshot the way the generic one is built: the profile's title, who and
  situation, the session version's chat questions each with the profile's answer (none: null, so the prompt keeps "not
  written down; decide on a plausible answer…"; answers to questions that version does not ask are left out), its
  readiness and good outcome (the goal limits it to the playbook's outcomes, as for the generic one). Easy with a
  `ready` profile on Autopilot now gives no objection. No prompt text changed: only what feeds the template.
- **The pick**: a chosen profile wins when the session can use it; otherwise smart autopilot over the company's profiles
  for the language and the generic one (weight 1 beside company profiles). The generator always draws for the profile,
  so the later picks never depend on the choice, and an account without profiles gets exactly P1's recipes. A profile
  chosen by hand that the session cannot use (archived meanwhile, written for another language, another account's) is
  refused (`error=profile`, "That customer is not available for this language…"), never swapped silently; "Practise
  again" falls back to Autopilot instead.
- **Objection notes**: at session start the catalogue gets the company's notes: an entry with a note has the note as its
  only `behind` (still one draw per entry, so the other picks stay in step), an entry switched off is left out (for
  Autopilot, ticks, the start view's checklist and the coverage strip). Should every entry be off (the page never allows
  it; a playbook change or another version could), the switches are ignored. A stored snapshot is never touched.
- **The page** "Customers and objections" (`/app/<slug>/practice/setup`, linked from the room's header and the Customer
  row): access is the room's rule (`requireAccount` + `practiceAccess`; any member; the switch off: notFound and every
  action refuses). Customer profiles: active and archived lists (title, readiness, good outcome, language, status,
  origin), add and edit in a side panel (`?panel=new`, `?panel=edit&profile=<id>`, the setup pages' pattern) with one
  input per question of the draft playbook (else the live one, else the newest); archive and restore. The server checks
  everything (`parseProfileInput`: title ≤ 80 and who ≤ 600 required, situation ≤ 600, each answer ≤ 300, readiness and
  good outcome from their lists, the language one of the account's or any; too long is an error, never cut) and errors
  come back field by field with the values. An edit keeps answers to questions the form did not show. Objections for
  practice: the playbook's own objections first, then the eleven common ones, each with an on/off switch (submits on
  change; Save without JS) and a "What is usually behind it" note (one line, ≤ 200 characters) whose placeholder is the
  reasons that apply today. Switching off the last entry that is on is refused ("At least one objection must stay on").
- **Audit**: `practice.profile_created`, `practice.profile_updated`, `practice.profile_archived`,
  `practice.profile_restored` (target `practice_profile`, details title, readiness, good outcome, language, origin) and
  `practice.objection_note_changed` (target `practice_objection`, the key; details enabled, whether there is a note,
  what changed). Saving an unchanged entry writes nothing.

### Voice levers

The character's pace and turn style reach a call through ONE optional practice-only field,
`VoiceProfile.rolePlay.voice(conversationId)` (guarded spot 18 below): `loadPracticeCallInstructions` records the
session's levers by conversation (version 1 sessions: none) and the engine reads them where the session config resolves
pace and turn-taking (`practiceVoice`). Pace applies on every model family (an instruction line); the style changes
GPT-Realtime's turn detection; on Gemini a practice call still sends no turn-taking block (buyer-call rules), so its
first setup stays the retry frame. The version's own pause and interruption level still apply.

## Personas (version 1, `lib/practice/personas.ts`, no model call)

Version 1 only: new sessions are recipes (above). Five category-neutral templates: `ready` (easy), `price`, `competitor`, `partner` (medium), `not_now` (hard). Each
names the sales plays it exercises (`lib/agent/core/plays.ts`). `buildPersona` fills a template with the seller's own
material: the playbook's default opening topic, the playbook's chat questions ("What it asks") as the buyer's facts,
and the published catalog's plain names and value sentences (never prices). The playbook stores an example
*question* per question, not an example answer, so the buyer decides a plausible answer of its own and keeps to it
(the prompt says so; no value is invented in code).

### Names, faces and colours (owner, 30 Nov 2026; version 1)

Each version 1 buyer had a first name, a drawn face and a colour (the faces now belong to the characters, keyed by
character id; the table names the version 1 persona id):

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
- Where the page shows a version 1 buyer, the name comes first and the type second ("Daniel" / "Says it is too
  expensive"), with the difficulty pill (Easy green, Medium amber, Hard red): the history list (28px face, the name before the type), the chat header
  (48px face, "{name} · {type}"; the buyer's bubbles in the buyer's tint, labelled with the name; the person's stay
  "You"), and the scorecard's header (the face and "{name}, {type}").

## The AI buyer (`lib/practice/buyer.ts`, `lib/practice/prompts.ts`, `lib/practice/recipe-prompts.ts`)

A version 2 session's prompt is `recipePrompt` (above). Version 1: the prompt's "Who you are" starts with one sentence, `Your name is {name}.`, so the buyer answers to its name; the
rest of the prompt is unchanged and still built from the snapshot only (stable per session). The judge's buyer sheet
starts `Buyer: {name}, {title} ({difficulty}).`

`runPracticeTurn` stores the person's line, sends one request (`practice_buyer` role, effort low, no tools, the
persona's stable prompt cached, the person's lines as `user` turns and the buyer's as `assistant`) and stores the
reply with its usage. The person writes first; the buyer never opens. A failed reply keeps the person's line and
can be retried ("Ask the buyer to reply again").

## The judge (`lib/practice/judge.ts`, `lib/practice/scorecard.ts`)

"End and get scorecard" ends the session and makes one call (`practice_judge` role) with one strict tool,
`submit_scorecard`, in the session's own version (version 2: `sessionJudge` gives the recipe's instructions, tool and
sheet, above; version 1 as follows) (no union-typed parameters: a score is an integer 0-5, 0 = not applicable). The input is the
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

No test calls a real API. `tests/unit/practice-recipe.test.tsx` (session recipes: the characters, the catalogue and its
keys, the seeded generator, the snapshot for every mode, the generic profile and the goal, smart autopilot weights,
difficulty and determinism, history and coverage, prompt snapshots of six recipes covering every character, every
objection mode, every readiness, chat and call, English and Hebrew, the judge v2's instructions, input, tool and
parsing, the start form's choices, Practise again, what the views show). `tests/unit/practice.test.tsx` (version 1 personas, prompts, the tool and its validation, the
overall score, access, the menu item) and `tests/integration/practice.test.tsx` (a whole version 2 session on PGlite with the
scripted model `ScriptedLlm`, the start view and Customise panel, Autopilot hidden then revealed, the coverage strip,
the version 2 scorecard, version 1 sessions continued and scored with the version 1 prompt and judge, usage counted, refusals, account isolation, the agent kept off, the page and actions
for a member and a super admin, the switch on and off). The actions get their model from `lib/practice/model.ts`, which the integration
test replaces with `ScriptedLlm`.

P2: `tests/unit/practice-profiles.test.tsx` (a company profile's snapshot and prompt: answers as labelled facts, the
fallback line, readiness and the goal limited by the playbook; easy with a ready profile; an unusable choice; language;
autopilot weights over profiles and determinism, P1 recipes unchanged without profiles; notes replacing `behind`,
switched-off entries out of the catalogue, a stored snapshot untouched, never an empty catalogue; the page's rows;
validation; the start form's choice; Practise again; coverage by customer) and `tests/integration/practice-profiles.test.tsx`
(the page and its actions on PGlite: add, edit, archive and restore with validation errors, audit rows and account
isolation; notes and switches, the last one kept on; the room's switch; the Customer row and coverage; language
refusal; notes at session start and a stored session after a switch; a whole chat session with a company profile,
scored, the profile on the scorecard, Practise again; version 1 and generic version 2 sessions). A scripted call with a
company profile, scored, is in `tests/integration/practice-voice.test.ts`.

## Voice practice (phase 2)

The person talks into the browser as the salesperson; the realtime voice model plays the persona. Owner requirement:
reuse the call wiring and configuration of real calls, so improvements to calls benefit both. So a practice call is
an ordinary **test** voice session (`createVoiceSession`, `isTest`) on the session's conversation, run by today's
`VoiceEngine` (`lib/voice/engine.ts`) with its own profile, `PRACTICE_PROFILE` (`lib/practice/voice-profile.ts`).

- **Start**: "Start a call" (voice) is the start view's primary button when `VOICE_REALTIME` is not `off`, with "Chat
  instead" beside it (owner, 30 Nov 2026: voice is the default); with calls off the one button is "Start a chat" and the
  action refuses `voice_off`. "Practise again" keeps the mode of the session it repeats. A voice session's page shows the voice room (below) above the conversation, and "End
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
- **The instructions**: `sessionBuyerPrompt(snapshot, "call")` (a version 2 recipe's call prompt; a version 1
  persona's `buyerSystemPrompt(persona, "call")`: the chat sheet, "sales practice call", "How you speak" instead of "How
  you write"), then a short "On this call" block and, when the session already has lines (an earlier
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

`VoiceProfile.rolePlay?: { micActor: "human"; modelActor: "buyer"; limitPrompt; voice? }`, read through one getter. No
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
18. `fullSessionConfig` (`practiceVoice`): the practice character's pace and turn style (`rolePlay.voice`) over the
    version's settings; without `rolePlay`, or without levers, the version's settings object unchanged.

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
for the scorecard; a recipe's call instructions and the voice levers on GPT-Realtime and Gemini, a version 1 call; "the fixed language": the profile on a wake/reconnect, the Gemini and GPT language fields and
frames, the note once per line and never on a selling call, the early-close log, the first setup equal to the retry
frame on Gemini and no turn experiments on GPT, while a test-lab call on the same version keeps them) and `tests/unit/practice-voice-view.test.tsx` (the bar's practice words, the transcript label).

Names and the voice room: `tests/unit/practice-buyers.test.tsx` (the six characters' faces, the old five mapped, the
neutral face, Omar's contrast; version 1: names and faces for all five, the CSS colour pairs,
the avatar, the prompt's name sentence exactly once with the rest byte for byte as before (snapshots recorded from the
prompts before the change), the judge's sheet, an old snapshot's fallback name) and
`tests/unit/practice-voice-stage.test.tsx` (the stage's status, caption and controls for each call state from a faked
snapshot; rings and sound bar animated only while the buyer speaks). The page tests check the start view's
character cards (one radio group before the language, Surprise me under them, no faces strip) and its Customise panel
of three parts, the history row, the chat and scorecard headers, a version 2 call's brief and an old snapshot's name.
