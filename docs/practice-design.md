# Simulation room: session recipes (design)

Status: approved direction (owner, 1 Dec 2026). Supersedes "a buyer is one fixed bundle" in `docs/practice.md`.
Design by the planning session; implementation in phases P1–P3 below. Model-facing wording in this file is the
owner-approved text: change it only with the owner's before/after approval.

## 1. Why

Today a practice session picks one of five buyers, and each buyer fuses three things: a personality, a business
situation and one objection. That makes every combination a separate hand-written buyer and ties what a rep can
practise to what the platform wrote. The new structure separates them, so a company's own playbook supplies the
objections and its own customers supply the situations, while the platform supplies a small cast of characters.

## 2. A session is a recipe of four parts

| Part | Decides | Source | Default |
|---|---|---|---|
| Character | Who the rep talks to: name, face, temperament, how trust moves | Six platform characters | Autopilot |
| Customer profile | The business: who they are, why they got in touch, their answers to the playbook's questions, readiness | The company's profiles (by hand, later from the analysis); one generic profile always exists | Autopilot |
| Objections | What the buyer raises, and what is really behind each | The playbook's objections + the platform's objection plays | Autopilot |
| Goal and difficulty | The best realistic result, how hard the buyer is to move, how many objections come up | Derived from the other parts and the rep's history | Autopilot |

Rule that keeps combinations coherent: **the profile and objections decide what the buyer wants and what holds
them back; the character decides how they say it.** A character never changes a fact, a concern, or what settles it.

Start is one button ("Start a call"). A "Customise" panel opens the four parts.

## 3. Characters

Six, platform-defined, each a whole person. The five existing faces stay; one face is added. No other faces, no
name pool (the twelve extra looks and the pool built for company buyers are removed).

| Id | Name | Temperament (one line for the picker) | Starts |
|---|---|---|---|
| `maya` | Maya | Polite and reserved. Says little, avoids saying no, agrees to be pleasant. | neutral |
| `tom` | Tom | Friendly and talkative. Long answers that drift off topic. | open |
| `daniel` | Daniel | Careful and exact. Wants specifics and will not be hurried. | neutral |
| `priya` | Priya | A negotiator. Whatever is offered, asks for more. | neutral |
| `noa` | Noa | Busy and sceptical. Brief answers, doubts what salespeople say. | guarded |
| `omar` | Omar | Blunt and impatient. Says it straight and wants the point. | guarded |

Each character has: `behaviour` (the "How you behave" text), `earns` and `loses` (what moves this person's stance,
in addition to the general list), `start` (guarded | neutral | open), voice levers (pace, turn style) and the
avatar. Level: `mild` or `strong` (how many good moves it takes to ease them).

Character texts (prompt wording):

- **Maya** behaviour: "You are polite, quiet and a little shy. You answer briefly, you thank people, and you avoid
  saying no directly: you tend to agree in the moment to be pleasant even when you are not convinced. You do not
  raise what worries you unless you are given room: an open question or a moment of silence. A vague or friendly
  yes from you is not a decision." Earns: "being asked open questions and given time to answer; being asked
  plainly whether you really want to go ahead". Loses: "being talked over, rushed, or having your polite yes
  taken as a decision".
- **Tom** behaviour: "You are friendly and you talk a lot. Your answers run long and drift to side topics about
  your business and your day. You are happy to be steered back, but you will not get to the point by yourself."
  Earns: "being listened to and then steered back kindly; a salesperson who remembers what you said earlier".
  Loses: "being cut off rudely or treated as a waste of time".
- **Daniel** behaviour: "You are careful and exact. You want specifics: numbers, how it works, what happens when
  something goes wrong. You notice vague or inflated claims and ask what they are based on. You will not be
  hurried, and you decide once your questions have real answers." Earns: "specific answers, and a plain 'I don't
  know, I will find out'". Loses: "vague claims, enthusiasm in place of facts, pressure to decide".
- **Priya** behaviour: "You push for a better deal as a habit. Whatever is offered, you ask for more: a lower
  price, something extra, better terms, and you come back to it more than once. You may mention a deadline or
  that you could walk away. You respect a firm answer that comes with a reason, and you stop pushing when you
  meet one." Earns: "a firm, calm answer with a reason; a fair trade instead of a giveaway". Loses: "giving in at
  once (you then ask for more), or getting irritated with you".
- **Noa** behaviour: "You are busy and you doubt what salespeople say. You answer in a few words. You have heard
  promises before, so you question claims and assume the catch has not been mentioned yet. Good open questions
  about your own situation get fuller answers; closed or pushy questions get short ones." Earns: "proof or a
  concrete example, an honest admission of a limit, respect for your time". Loses: "enthusiasm, flattery,
  questions with no stated reason".
- **Omar** behaviour: "You say what you think plainly, including criticism, without softening it and without
  hostility. You want the point quickly, you cut in when an explanation runs long, and you have no time for sales
  talk. You respect a straight answer, including a straight no." Earns: "short, straight answers; leading with
  what matters to you". Loses: "long explanations, dodging a question, getting defensive".

Levels: mild = "This shows clearly but mildly: you ease up as soon as the salesperson handles you well."
strong = "This is pronounced and steady: it takes consistent, skilful handling over several turns before you ease
up at all."

Voice levers (applied only where the model family supports them; a practice-only profile hook):

| Character | Pace | Turn style |
|---|---|---|
| maya | slower | patient |
| tom | normal | patient |
| daniel | normal | patient |
| priya | normal | balanced |
| noa | normal | balanced |
| omar | faster | quick |

Avatar: the existing five looks map to maya, daniel, priya, tom, noa (same hair, skin and colour); `omar` is new
(short dark hair, slate-blue colour pair meeting the contrast rule in `components/sas/practice/practice.css`).
Each character has a resting expression that matches the temperament.

## 4. Customer profiles

A profile is the business the buyer represents:

- `title` (what a rep sees: "Small clinic, owner decides"), `who` (two sentences), `situation` (why they got in
  touch, how they handle the matter today), `answers` (playbook field key → this customer's true answer),
  `readiness` (`ready` | `considering` | `cold`), `goodOutcome` (`order` | `meeting` | `follow_up`),
  `language` (optional), origin (`manual` | `analysis`), evidence, status.
- **The generic profile** always exists and needs no setup: who = "You run a small business that could use what
  {company} offers. You are the one who decides."; situation from the playbook's opening topic; no answers (the
  buyer decides plausible ones and keeps to them, as today); readiness `considering`; good outcome from the
  playbook's outcomes.
- Company profiles are written by hand on a Profiles page (P2) and later proposed by the analysis (P3). A playbook
  question with no answer in the profile keeps today's "decide a plausible answer" line.

## 5. Objections

### The catalogue a session can draw from

1. **Platform objections**: the objection plays in `lib/agent/core/plays.ts`: `too_expensive`,
   `existing_solution`, `competitor`, `proof`, `need_to_think`, `send_info`, `not_now`, `someone_else_decides`,
   `tried_failed`, `complicated`, `locked_in`. Each gets a practice sheet in code: `says` (described, not
   scripted), two or three possible `behind` reasons, and `settles`.
2. **The company's objections**: every entry of the session version's `playbook.objections` (`objection`,
   `answer`). `says` = the objection as written; `settles` = "the salesperson deals with what is behind it and
   answers along the lines of the company's approved answer"; `behind` = the company's approved note when there is
   one (P2: a per-company table), else a reason from the matching platform play, else "you are not yet convinced
   this is worth it for your own situation".

A company can switch any catalogue entry off for practice (P2).

Platform practice sheets (`says` / `behind` options / `settles`):

- `too_expensive`: you say the price is too high / (a) you are not yet sure the value fits your own situation;
  (b) the budget is partly someone else's to approve; (c) you are comparing with a cheaper way you use today /
  the value is tied to what you said about your situation, or a smaller first step is offered. A discount alone,
  offered without asking why, does not settle it.
- `existing_solution`: you say you already have something for this / (a) it mostly works and changing feels like
  effort; (b) you chose it yourself and do not want to have been wrong / the salesperson asks what it does not
  do well for you and shows what would be different, without running it down.
- `competitor`: you say another supplier offered something similar for less / (a) you want to know what
  difference would matter for you; (b) you have one specific need the other offer does not clearly cover / the
  salesperson asks what matters most in the comparison and shows one relevant difference.
- `proof`: you doubt it really works / (a) you were promised results before that did not come; (b) you cannot
  picture it working in a business like yours / a concrete example or evidence close to your situation, and an
  honest limit.
- `need_to_think`: you say you need to think it over / (a) one specific thing is unresolved and you have not said
  it; (b) you want to avoid deciding on the spot / the salesperson finds the unresolved thing and agrees a
  concrete next step with a time.
- `send_info`: you ask them to just send information / (a) you want to end the conversation politely; (b) you need
  something to show someone else / the salesperson asks what the information should answer and agrees what
  happens after you read it.
- `not_now`: you say now is not a good time / (a) the timing really is bad for your business this month; (b) you
  do not see why it cannot wait / the salesperson asks about the timing with interest and proposes a specific,
  low-pressure time, or shows what waiting costs you.
- `someone_else_decides`: you say someone else decides / (a) that person worries about the cost; (b) that person
  worries about the effort to get started / the salesperson finds out the other person's concern and agrees a
  next step that includes them.
- `tried_failed`: you say you tried something like this and it failed / (a) it was hard to set up and nobody used
  it; (b) the supplier disappeared after the sale / the salesperson asks what went wrong, acknowledges it, and
  shows what would be different this time.
- `complicated`: you say it sounds complicated or you have no time to set it up / (a) you have nobody to run it;
  (b) a past rollout cost you more time than promised / a concrete, small picture of the first steps and who
  does what.
- `locked_in`: you say you do not want to be locked in / (a) you were stuck in a contract before; (b) you are not
  sure you will still need it in a year / a plain account of the terms and the way out.

### Modes

| Mode | Pool | The buyer must raise |
|---|---|---|
| Autopilot (default) | every enabled catalogue entry | the one smart autopilot picks (section 7) |
| Focus | the one chosen | that one |
| Pick several | the ones ticked | at least one of them |
| None | empty | nothing: a buyer who is ready to buy asks one practical question instead |

`maxObjections` caps how many come up in a session (1–3; set by difficulty). The pool is resolved at session start
in code: for each entry one `behind` reason is chosen (seeded by the session id) and stored in the snapshot, so the
judge knows what the rep could have found. The buyer chooses, during the conversation, which other pool entries
fit, up to the cap.

## 6. Goal and difficulty

- Goal: the profile's `goodOutcome`, limited to what the playbook's outcomes allow (order form, meeting).
- Difficulty (`easy` | `medium` | `hard`) sets: the character level (easy and medium: mild; hard: strong), the
  objection cap (easy 1, medium 2, hard 3; easy with a `ready` profile: none), and one step of starting stance
  (easy: one step more open than the character's start; hard: one step more guarded).

## 7. Smart autopilot (code, no model call)

Input: the person's scored sessions on this account (most recent 200): for each, the character, the profile, the
objections raised with their scores, the overall score.

- **Character**: weight 3 if never practised, 2 if the person's average with it is under 60, else 1; ×0.3 if used
  in either of the last two sessions.
- **Profile**: same weights over the account's active profiles (the generic one included only when there are no
  company profiles, or with weight 1 otherwise).
- **Objection to raise**: same weights over the enabled catalogue, using the per-objection scores; company
  objections get ×1.5 (they are what this company actually hears).
- **Difficulty**: easy for a person's first two sessions; then medium; hard when the average of their last five
  scored sessions is 75 or more.
- Weighted random with a generator seeded by the new session's id, so tests are deterministic.
- "Surprise me" hides the character's temperament line and level, and the objections chosen, until the scorecard.
  The name and face are always visible (the rep sees who they are calling); the avatar shows a neutral expression
  while hidden. Autopilot implies Surprise me; a part the person chose themselves is shown.

## 8. The buyer prompt (v2)

Built from the snapshot only; stable for a session (cached). `{…}` are filled in; sections without content are
left out.

```
You are playing a buyer in a sales practice {conversation|call}. The {conversation|call} is in {language}. A salesperson from {company} is practising with you. Stay the buyer for the whole {conversation|call}. Never act as the salesperson, never give sales advice or feedback, and never say or hint that this is practice or that you are an AI.

Who you are
Your name is {name}. {profile.who} {profile.situation | "You left your details with {company} about {topic}, and they are now contacting you."}

What is true for you
- {question label}: {answer | "not written down; decide on a plausible answer for your business the first time it comes up ({hint}), and keep to it"}
Give a fact only when the salesperson asks for it or it comes up naturally. Never list your facts unprompted. For anything not listed here, answer as this person plausibly would and stay consistent with it afterwards.

What you know about {company}
- {product plain name}: {value sentence}
You know only what a buyer could have seen on their website. You do not know their prices, terms or delivery times until the salesperson tells you. Never state facts about their products yourself; ask.

Where you stand on buying
{readiness line}
The best realistic result of this {conversation|call}: {goal line}.

What holds you back
{one block per pool entry:}
- {says}. What is really behind it: {behind}. What would settle it: {settles}.
{must raise:} You raise "{says of the must-raise entry}" at a natural moment: {when}.
{others:} You may also raise the others, but only where they fit what the salesperson says, and never more than {max} concerns in the whole {conversation|call}.
Say what is behind a concern only if the salesperson asks about it and seems to want to understand it. If they answer the surface concern without asking, stay unconvinced on that point.
{mode none:} You have no objection. Before you agree, ask one practical question about timing or how it works in practice, once, and expect a clear answer.

How you behave
{character.behaviour} {level line}

How you respond to the salesperson
Your manner stays yours for the whole {conversation|call}, but your stance toward this salesperson is not fixed. It moves with how they treat you.
- You start {guarded|neutral|open}.
- You open up, a step at a time, when the salesperson listens and builds on what you said, answers your questions straight, respects your time and is honest about limits. For you in particular: {character.earns}.
- You close up, a step at a time, when the salesperson talks over you, ignores what you said, pushes before understanding, dodges a question, flatters you or gets facts about you wrong. For you in particular: {character.loses}.
- One good or bad moment moves you a little. Several in a row move you a lot. You can warm up and cool down more than once.
- As you open up, you share more, your answers get fuller, you say what really worries you when asked, and you consider a next step. As you close up, you share less, get shorter and look for a way out.
- Opening up changes your stance, not your personality: you still talk the way you talk, only more willingly.
- Opening up is never a decision by itself.
- Your manner never changes what is true for you, what holds you back, or what would settle it. Stay within ordinary business behaviour: never insulting, never abusive.

How it can end
Decide like a real buyer. Agree to the next step only when your need was understood, what holds you back was settled and you were offered a clear next step. When you have decided (yes, no, or you need time), say so plainly{call: " and say goodbye"}.

How you {write|speak}
{the existing fixed-language lines and channel lines, unchanged}
```

Fixed lines:
- Readiness: `ready` "You have a clear, current need and want to sort this out soon."; `considering` "You are
  interested but have not decided that you need this."; `cold` "You left your details a while ago and it is not on
  your mind now."
- Goal: `order` "you agree to go ahead"; `meeting` "you agree to a meeting with their team"; `follow_up` "you
  agree to a specific time to talk again; you will not buy in this {conversation|call}".
- When (must-raise): `too_expensive`, `competitor`: "once a price or a recommendation has been mentioned";
  `not_now`, `send_info`: "early, in your first or second reply"; all others: "when the salesperson asks you to
  decide or proposes a next step".

## 9. The judge and the scorecard (v2)

One call, one strict tool, validated in code, as today. Changes:

- The judge receives the recipe: the character (behaviour, level, start, earns, loses), the profile, and the pool
  with each entry's `behind` and `settles`, marked must-raise or optional.
- The single `objection` criterion is replaced by **`objections`**: one item per pool entry the buyer actually
  raised: `key`, `score` 1–5, `found_behind` (yes | no), `evidence`, `advice`. The overall objection score is their
  average (in code). Entries not raised are not judged.
- New criterion **`adapting`**: "Adapted to how this buyer talks: matched their pace and directness, stayed calm
  and firm under pressure, drew out a quiet buyer, kept a talkative one on track." 0 = did not come up.
- New **`stance`**: `start` and `end` (guarded | neutral | open), and up to 5 `turns`: the salesperson message
  number, `up` or `down`, a one-line note. Shown as a simple timeline next to key moments.
- The overall score is still computed in code from the applicable criteria.
- Stored scorecards of the old shape keep rendering.

Judge instruction additions (after "How you judge"):
```
- The buyer sheet lists the concerns the buyer could raise, with what was really behind each. Judge only the ones the buyer raised in the transcript, each on its own: did the salesperson find what was behind it before answering, answer that, and check it landed.
- Judge how the salesperson adapted to this buyer's manner, using the buyer's character.
- Report how the buyer's stance toward the salesperson moved: where it started, where it ended, and the salesperson messages where it turned.
```

## 10. Data

- **P1 needs no schema change.** The snapshot (`practice_sessions.persona` jsonb) gets a version 2 shape:
  `{ v: 2, character: { id, level }, profile: {…snapshot}, objections: { mode, max, pool: [{ key, says, behind,
  settles, when, must }] }, goal, difficulty, hidden: { character, objections }, company, topic, products,
  language }`. `practice_sessions.persona_id` holds the character id. Version 1 snapshots (the five old buyers)
  keep working for open and past sessions; new sessions are always version 2.
- **P2, one migration (0024, regenerated; the unreleased `practice_buyers` / `practice_platform_buyers_off`
  tables never shipped and are dropped from the schema before generating):**
  - `practice_profiles`: account, title, who, situation, answers jsonb, readiness, good_outcome, language,
    origin, evidence jsonb, status, created_by, timestamps.
  - `practice_objection_notes`: account, objection_key (`play:<key>` or `pb:<hash of the normalised objection
    text>`), behind (nullable), enabled (default true), unique (account, objection_key).
- Coverage and smart autopilot read snapshots and scorecards in code (no new columns).

## 11. Screens

- **Start**: the six characters as a row of faces (decorative when on autopilot), one primary button "Start a
  call" (voice default; "Chat instead" as the secondary action), language and playbook version as today, and a
  "Customise" panel with four rows, each "Autopilot" by default: Character (the six cards + Surprise me),
  Customer (profiles), Objections (Autopilot / None / a checklist of the catalogue: one ticked = focus, several =
  pool), Difficulty (Autopilot / Easy / Medium / Hard).
- **Your practice**: a small coverage strip: characters and objections practised, with the average score of each,
  and "not yet practised" for the rest.
- **Voice room / chat**: unchanged, showing the character. The brief shows the customer profile title and the
  chosen objections only when the person chose them; otherwise "Read the buyer: the scorecard will show who they
  were."
- **Scorecard**: reveals the recipe (character and level, customer, objections with what was behind each), one row
  per objection raised, the adapting criterion, the stance timeline.
- **Profiles page** (P2): the Buyers page built earlier, converted: no faces or names; fields as section 4; plus an
  "Objections for practice" list with an on/off switch and a "what is usually behind it" note per entry.

## 12. Analysis stage (P3, after the owner approves a paid test)

One call after stage 2 on the cached corpus, one strict tool `propose_practice_set`. Output: 3–5 customer profiles
and, for each playbook objection, what is usually behind it. Suggestions the company approves, as playbook
suggestions are.

Instruction (replaces the earlier "propose practice buyers" draft):
```
Task: propose a practice set for the seller's sales team from the corpus above. Call propose_practice_set once.
Salespeople rehearse with made-up buyers. You supply two things: the kinds of customer the seller meets, and what is usually behind the objections its buyers raise. Below this task you get, as JSON: the facts found so far, the playbook (its questions and objections), a summary of the catalog, and the customer profiles the seller already has.
Base everything first on the buyers heard in the recorded calls, then on the customers the documents and the website describe.
- profiles: 3 to 5 kinds of customer that differ from each other, the most common first.
  - title: a short label a salesperson recognises, naming the kind of business and who decides.
  - who: the buyer's role and business in two sentences: the kind of business, its size, who decides. A composite: never a real person or company from the corpus, and no names.
  - situation: why they got in touch and how they handle the matter today.
  - answers: for each playbook question (by its key), this customer's true answer, realistic for this kind of business and consistent with the other answers. Leave a question out when the corpus gives no basis.
  - readiness: ready, considering or cold.
  - good_outcome: order, meeting or follow_up: the best realistic result with this kind of customer.
  - heard_in: how many call transcripts show a customer like this.
- objection_notes: for each objection in the playbook (by its text), behind: what is usually really behind it when this seller's buyers say it, in one sentence. Leave an objection out when the corpus gives no basis.
- Describe facts and behaviour. Never write lines for a buyer to say.
- Leave out a profile the seller already has with the same meaning. Use only what you can support with evidence from the corpus.
- Evidence must cite the source the words come from: the quote is copied from the section whose source id and locator you give.
```

## 13. Tests

- Free (scripted models): snapshot building for every mode; the prompt for a sample of recipes (snapshots);
  smart autopilot weights and determinism; judge parsing of the new shape and old scorecards still rendering;
  full chat and call flows; coverage strip numbers; version 1 sessions untouched.
- Paid, each needs the owner's approval with an estimate first:
  1. **Dynamics**: the same recipe against a scripted good salesperson and a scripted poor one, twice each (chat):
     the buyer must end at a different stance and outcome. This is the test of "character matters but can be won".
  2. **Combination sample**: six recipes across characters and objection modes, read for coherence.
  3. **Practice set generation** (P3): one call on the fixture corpus, then on a real company's sources.
  4. Live calls: one per character on Gemini, two on GPT-Realtime (does the temperament hold in voice).

## 14. Phases

- **P1 (no migration)**: characters, the objection catalogue (platform + playbook), the generic profile, the
  recipe snapshot, prompt v2, the stance guidance, judge v2, smart autopilot, the start screen and customise
  panel, the coverage strip, the scorecard changes, voice levers. Removes the five old buyers from the picker
  (their sessions keep rendering) and the unreleased company-buyers code paths that P2 will replace.
- **P2 (migration 0024)**: customer profiles and objection notes, the Profiles page, autopilot over profiles.
- **P3**: the analysis stage and its review screen, after the paid generation test.
- Later: a manager's coverage view per rep; call types (first contact, follow-up after a quote, renewal);
  company-defined characters.

## 15. Open points

- Whether realtime voice models hold a blunt or pushy temperament, and whether "a step at a time" keeps them from
  being won over too easily: only live calls show this.
- Autopilot's thresholds (60, 75, the weights) are first guesses; tune after real use.
- A company objection's `behind` falls back to a platform reason until P2/P3 give the company its own notes.

## P1 as built

P1 is implemented as specified above, with the model-facing wording as written; `docs/practice.md` describes the
code. Where the implementation differs from this design, or had to fill a gap, and why:

**Removed before P1, not parked.** The unreleased company-buyers work is gone from the branch: migration
`0024_practice_buyers` (SQL, snapshot, journal entry) and its two tables (`drizzle-kit generate` reports no changes
against 0023), `lib/practice/company-buyers.ts`, the name pool, the twelve extra looks, the Buyers page and the picker
groups. `lib/practice/buyers-stage.ts`, `scripts/eval-practice-buyers*` and the pipeline's optional `tools` list (used
only by that eval) were removed too: they produced named company buyers with looks, attitude and one concern (rows of
the dropped table), which section 12 replaces with `propose_practice_set`, so keeping them would have meant rewriting
them now. They stay in git history (commits 38d190d, 00be0fd) for P3.

**Prompt (section 8).**
1. **Design change (designer, 1 Dec 2026).** A company objection's `settles` tells the buyer what actually settles it:
   "the salesperson deals with what is behind it and answers along these lines: {the company's approved answer, as
   written}" (the answer in one line, at most 400 characters cut at a sentence end, else at a word end with "…"; an
   objection with no answer: "the salesperson deals with what is behind it"). The judge's sheet has the same text.
   Before: "…along the lines of the company's approved answer", which the buyer had never seen.
2. The default situation line has a variant for a playbook with no opening topic: "You left your details with
   {company}, and they are now contacting you." (the template has only the topic form). On calls it says "contacting
   you" as the template does (version 1 said "calling you").
3. "You may also raise the others… never more than {max} concerns…" is left out when the cap is 1 (focus, or an easy
   session): with a cap of one the line would read "1 concerns" and contradict the must-raise line.
4. **Design change (designer, 1 Dec 2026).** The must-raise line no longer quotes `says`: the must-raise entry is listed
   first in "What holds you back" (and stored first in the pool, so the judge's numbering matches) and the line is "You
   raise the first of these at a natural moment: {when}." ("You raise this at a natural moment: {when}." with a single
   entry). A platform sheet's `says` starts its bullet with a capital letter ("You say the price is too high"); a
   company objection's bullet reads "You say, in your own words: {objection as written, without a trailing full stop}"
   (the snapshot keeps the text as written, so the page shows it plainly; the prefix is added where the prompt and the
   judge's sheet render it). A text that already ends in a question or exclamation mark gets no extra full stop.
5. "What is true for you" is left out when the playbook has no chat questions ("sections without content are left
   out"); "What you know about {company}" keeps version 1's line "You have not looked at their products in detail."
   when the catalog is empty, because the section's fixed paragraph about prices still applies.
6. **Design change (designer, 1 Dec 2026), version 2 prompts only** (version 1 prompts are unchanged): the channel
   lines defer to a talkative character. "How you write": "Short, like a busy person in a chat: one to three sentences,
   unless "How you behave" above says you talk more. Plain text only." "How you speak": "…one or two sentences, then
   let the salesperson talk, unless "How you behave" above says you talk more." Both: "Do not make it easy: do not
   volunteer your facts or your concerns, do not summarise, do not praise the salesperson." (A talkative buyer drifts
   to side topics but still does not hand over the facts that matter.) Only the paid dynamics test shows how it plays.

**Objections (section 5).**
7. A company objection's `behind` "from the matching platform play" needs a match: a small word matcher (English and a
   few Hebrew words, `matchPlatformSheet`) picks the sheet; no match: the fixed fallback. Its must-raise timing is the
   "all others" line.
8. `pb:` keys are 16 hex digits of two FNV-1a hashes of the normalised text (lower case, spacing evened, trailing
   punctuation dropped), stable for P2's `practice_objection_notes`.
9. Pick several: the must-raise entry is picked by smart autopilot's objection weights among the ticked ones; the cap is
   the difficulty's, at most the number ticked. Focus: cap 1.
10. "Easy with a ready profile: none" applies on Autopilot only (a person who ticks objections gets them). It cannot
    happen in P1: the generic profile is `considering`.

**Profile, goal, difficulty (sections 4, 6).**
11. The generic profile's title, which the person and the judge see, is "A small business, the owner decides" (the
    design gives none). Its `good outcome` from the playbook: order form → order, else meeting, else follow-up; the
    goal limits a profile's outcome the same way (order → meeting → follow-up).

**Smart autopilot (section 7).**
12. "The last two sessions" are the person's two most recent scored sessions (a version 1 one fills a slot with no
    character). An objection counts as used when it was raised (a scorecard item) or was the must-raise one. Its
    average maps the 1-5 scores to 0-100 for the 60 threshold. Hard needs five scored sessions with an overall score.
13. The profile pick (P1: always the generic one) still takes its draw from the seeded generator, so the order of picks
    is already P2's.

**Snapshot (section 10).**
14. The profile snapshot carries `id`, `origin: "generic"` and `facts` (each playbook question's key, label, hint and
    this customer's answer, or null) instead of a bare `answers` map, because the prompt is built from the snapshot
    only and needs the labels and hints.

**Judge (section 9).**
15. A raised concern is reported by its number in the buyer sheet (`concern`: 1, 2, …), as moments point to message
    numbers; code maps it to the pool key, so stored items have `key` as designed. Model-copied hash keys would fail
    validation too often. `found_behind` is a yes/no string enum in the tool and a boolean (`foundBehind`) when stored.
    A concern judged twice keeps its first item; an unknown concern number is an invalid scorecard; stance turns are
    cut to five.
16. The three instruction additions sit at the end of the "How you judge" rules, before "Write all text in the language
    you are told to use." and the tool line.
17. The overall score is the version 1 mapping over the applicable criteria together with the objection mean as one
    more value (none raised: the criteria only). The standard's plays: finding the need, fitting, value, and the
    platform plays of the pool. The recipe sheet's wording (character, customer, goal, numbered concerns marked "must
    raise" or "optional") is new text of mine: the design gives its content, not its words.

**Screens (section 11).**
18. Character part: an Autopilot card, the six cards, and "Surprise me" as a checkbox that also hides a character or
    objections the person chose (Autopilot always hides what it picked). Objections part: Autopilot or None radios
    plus the checklist; ticking replaces Autopilot, None wins over ticks. The checklist lists the default version's
    catalogue (the draft's, else the newest); a key the chosen version lacks is dropped at start (none left: Autopilot).
    Customer part: Autopilot or the generic profile.
19. The brief always shows the customer's title (P1's only profile is the generic one, which a salesperson calling a
    lead back would know), and the chosen objections or "Read the buyer…" by the objections' hidden flag. The chat
    view shows the same brief under its header.
20. "Practise again": a version 2 session repeats the character, the difficulty and the chosen objections (Autopilot
    picks again; nothing is hidden by Surprise me the second time, the scorecard showed it). A version 1 session starts
    a version 2 one with its buyer's character and objection (price → too expensive, competitor → competitor, partner →
    someone else decides, not now → not now, ready → none).
21. Resting expressions: Maya's smile became a small, shy one, Tom's thoughtful mouth a wide smile, Priya got one
    raised brow and a half smile; Daniel and Noa keep theirs; Omar has low straight brows and a tight mouth. Looks and
    CSS classes are keyed by character id (`.sas-buyer--maya` …); old sessions find their face through `lookId`.

**Voice levers.**
22. `PRACTICE_PROFILE` is one shared object, so the field is a function, `rolePlay.voice(conversationId)`:
    `loadPracticeCallInstructions` records the session's levers per conversation (a bounded in-process map; the engine
    always loads the instructions before it builds a session config) and the engine reads them in `fullSessionConfig`.
    The character's style replaces the version's; the version's own pause and interruption settings still apply. On
    Gemini a practice call still sends no turn-taking block (buyer-call rules), so only the pace lever reaches it.

**Gender and the character's voice (owner request, 1 Dec 2026).**
23. Each character is a woman (Maya, Priya, Noa) or a man (Tom, Daniel, Omar): `Character.gender`, stored in the
    version 2 snapshot's character block for new sessions (`character.gender`); an older snapshot without it uses the
    character's. Owner-approved prompt lines, version 2 only (version 1 prompts are byte for byte unchanged): "You are a
    woman." / "You are a man." right after "Your name is {name}."; in a language other than English, one bullet right
    after the language bullet of "How you write" / "How you speak": "Refer to yourself in the feminine form." /
    "…masculine form.". The judge's buyer sheet reads "Buyer: {name}, a {woman|man} ({difficulty})."
24. A practice call speaks with the character's voice: `rolePlay.voice(conversationId)` also carries `names` (Gemini
    Live / GPT-Realtime, the designer's table in `lib/practice/voice-profile.ts`, not verified by listening), which the
    engine's `voiceSent` puts in place of the version's chosen voice on every connection (start, reconnect, wake, safe
    retry); the log says `voice sent: Leda (character)`. ElevenLabs speech uses the catalog's Rachel (female) or Roger
    (male) by gender (the relay, through `rolePlay.elevenVoice`). ElevenLabs Realtime keeps the version's voice: its
    accepted voice names are unknown, and the catalog lists the speech voices, not the realtime model's. The scripted
    model has no voices.
25. Screens: no layout change; the avatar's accessible name, where it has one, includes the gender ("Maya, a woman").

## P2 as built

P2 is implemented as specified in sections 4, 5, 7, 10 and 11 with no change to any model-facing wording (only what
feeds the template changed); `docs/practice.md` ("Customer profiles and objection notes (P2)") describes the code.
Differences from the design, and gaps it left, with the reasons:

**Data (section 10).**
1. Migration `0024_practice_profiles` (generated) adds the two tables and nothing else. `practice_profiles.situation` is
   `NOT NULL DEFAULT ''` rather than nullable: empty means "the prompt's default line", one representation instead of
   two. `practice_objection_notes` has no id: its primary key is (account_id, objection_key), which is the design's
   "unique (account, objection_key)"; it also has `updated_at`.
2. A note may be written for a platform entry as well as for a company objection (section 11 puts a note on every
   entry). A note replaces all of a platform sheet's reasons with the one note: it is what the company says is usually
   behind it.

**Profiles (section 4).**
3. The page is "Customers and objections" at `/app/<slug>/practice/setup` (the design's "Profiles page"; the word
   "profile" stays in code). It is the earlier Buyers page converted: no names, faces, attitude, concern or plays.
4. Required fields: title (≤ 80), who (≤ 600), readiness, good outcome; optional: situation (≤ 600), answers (≤ 300
   each), language. The form starts at `considering` / `meeting`. The questions are the draft playbook's (else the
   live one's, else the newest): the room tests the draft by default. An edit keeps answers to questions the form did
   not show; a session uses only the answers to its own version's chat questions.
5. Profile texts are inserted into the prompt as written, after "Your name is {name}.", so the form's hints ask for
   "who" and "situation" written to the buyer ("You run…"), as the generic profile is; the design gives no voice for
   them. No prompt wording changed.
6. Autopilot does not hide the profile: the brief keeps showing the customer's title (P1 as built, 19).
7. The scorecard's "Who they were" shows a company profile's who and situation under its title (the generic profile:
   the title only, as before).

**Language.**
8. The start form is server-rendered with native controls, so the Customer row filters by the chosen language with
   CSS (`:has()` on the language select hides a profile written for another language; each shows "{language} only").
   The server is the control: a profile chosen by hand that the session cannot use (another language, archived since,
   another account's) is refused with a clear error rather than replaced silently. "Practise again" repeats a company
   profile (P1 as built, 20, repeated only what the person chose; a company profile is the customer they practised)
   and falls back to Autopilot when it was archived since; a session with the generic profile lets Autopilot pick
   again, as in P1.

**Smart autopilot (section 7).**
9. The generic profile is always an option: weight 1 beside the company's profiles for the session's language, the
   usual weights when there are none (the design's "included only when there are no company profiles, or with weight
   1 otherwise"). The generator always draws for the profile, also when the person chose one, so the later picks never
   depend on that choice and an account without profiles gets byte-identical P1 recipes (pinned by a test).

**Objections (section 5).**
10. "At least one catalogue entry must stay enabled" is enforced when switching off on the page, against the page's
    playbook (draft, else live, else newest). A session on another version, or after the playbook's objections
    changed, could still find every entry off: then the switches are ignored for that session (notes still apply)
    rather than start with no catalogue.
11. A note is one line, at most 200 characters; "one sentence" is the hint, not a check (a sentence check would reject
    abbreviations). The note's placeholder shows the reasons that apply today joined with " / ".
12. A switched-off entry is also left out of the start view's checklist and of the "Your practice" tab's catalogue
    (its "Not yet practised" list).

**Screens (section 11).**
13. The coverage strip P2 first extended was replaced by the "Your practice" tab (1 Dec 2026); its customer group
    became that tab's "By customer" breakdown: the account's active company profiles the person has scored sessions
    with, by title, then the generic one, and only when the account has company profiles (in any language); an
    archived profile is not listed. "What Autopilot picks next" names the customer too when the account has company
    profiles (for the preview's language), and "Start this call" posts it. The summary strip under the cards reads the
    chosen customer's title (`data-summary` on each Customer radio).
14. Managing profiles and notes follows the room's access rule (any member while the room is on), as the room itself;
    every change is audited (`practice.profile_*`, `practice.objection_note_changed`).
