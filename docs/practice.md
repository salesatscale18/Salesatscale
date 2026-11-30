# Simulation room (practice)

A person practises selling. They are the salesperson; an **AI plays the buyer**, built from the account's own
playbook and catalog; at the end a **judge** model call writes a **scorecard** against that playbook. The UI says
"Simulation room"; the code says `practice` everywhere (`lib/practice/**`, `/app/<slug>/practice`, table
`practice_sessions`, conversation channel `"practice"`), because `lib/simulator` and channel `"simulator"` are the
simulated buyer links.

Phase 1 (this): chat practice, the scorecard, the page and the menu item. Phase 2: voice practice on the voice relay.

## Access

Super admins only (`practiceAccess` in `lib/practice/access.ts`: `role === "super_admin"`, also when acting as an
account). The page calls `requireAccount` and then `notFound()` for anyone else; every server action checks again.
The menu item (Training › Simulation room) is `superAdminOnly` in `SELLER_NAV`; the layout passes `superAdmin` from
the user row. Hiding the item is not the control.

## Data model

- A session makes a hidden test lead (`is_test`, "Practice buyer · <persona>", source "Simulation room") and a
  conversation with `channel = "practice"`, `is_test = true` and `agent_version_id` = the version whose playbook is the
  standard (the draft by default, or the one picked).
- Lines are `messages` of that conversation: the person's are `actor = "human"` with `actor_user_id`, the AI buyer's
  `actor = "buyer"` with the reply's `usage` (the same shape `lib/agent/turn.ts` writes). Failures and the judge's
  call are `system` lines; the judge's carries its usage.
- `practice_sessions` (one row per session, account-scoped): `persona_id`, `persona` (the built persona sheet as used:
  a snapshot), `mode` (`chat`; `voice` in phase 2), `language`, `status` (`open` → `ended` → `scored` |
  `score_failed`), `ended_at`, `scorecard`, `scored_at`. Migration `drizzle/0022_practice_sessions.sql`.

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
take-over / hand-back ignore it, go-live's test count leaves it out, the written opener and `createVoiceSession`
refuse it. Leads lists, overview, follow-ups and after-call replies already leave out test leads and test calls.
`lib/practice/channel.ts` holds the channel constant (no imports) for these guards.

## Tests

No test calls a real API. `tests/unit/practice.test.tsx` (personas, prompts, the tool and its validation, the
overall score, access, the menu item) and `tests/integration/practice.test.tsx` (a whole session on PGlite with the
scripted model `ScriptedLlm`, usage counted, refusals, account isolation, the agent kept off, the page and actions
for a seller and a super admin). The actions get their model from `lib/practice/model.ts`, which the integration
test replaces with `ScriptedLlm`.

## Phase 2 (voice) needs

- `buildPersona` / `personaTemplate` (personas), `buyerSystemPrompt` (the same sheet for the voice model; add the
  spoken-form lines there), `buyerHistory` (recap).
- `startPracticeSession` (add `mode: "voice"`: it refuses it today), `loadPracticeSession`,
  `practiceSessionByConversation`, `practiceLines`, `storePracticeLine` (takes `voiceSessionId` / `spokenAtMs`),
  `endPracticeSession`, `scorePracticeSession` (works on any lines of the conversation).
- `createVoiceSession` refuses practice conversations (the agent's call): voice practice needs its own session
  path on the relay with the AI buyer, not the seller agent.
