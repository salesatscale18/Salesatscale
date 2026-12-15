# Sources → analysis → playbook: findings, design and test plan

Analysis session, 11 December 2026, at the owner's request. Investigation and planning only: no code was changed.
It continues `docs/analysis-handover.md` (Simulation room session, 1 Dec) and is written against `main` at `ff9e47f`.

The goal the owner set: the system's job is to produce the best possible sales conversations. That depends on
understanding the business, its products, facts, buyer pains, the steps of a good conversation, and objections and
their handling, and on turning all of it into a playbook the agent can actually use, at first setup and as the
company's material changes.

Status of each claim below: **read** = I read the code; **mapped** = reported by a read-only mapping pass and
spot-checked where the design depends on it.

---

## 1. The process today, end to end

| # | Stage | What happens | Where |
|---|---|---|---|
| 0 | Intake | Website crawl (40 pages), files (PDF, DOCX, TXT, MD, CSV, XLSX), notes, call transcripts, call recordings (transcribed, speakers split). Text is cut into sections with a locator (page, path, timestamp). Only transcripts are masked for personal data. | `lib/sources/**` (mapped) |
| 1 | Corpus | All `ready` and `partly_failed` sources become one tagged document. Cost estimate and a confirm click before any spend. | `lib/pipeline/corpus.ts`, `planAnalysis` (read) |
| 2 | Facts (model call 1, `facts-v4`) | General facts with evidence, contradictions, up to 10 gaps, a line on what each source covers, statements kept back as one customer's. Only new or changed sources are read after the first run. | `prompts/facts.ts`, `storeFacts` (read) |
| 3 | Playbook draft (model call 2, `playbook-v7`) | One call returns 12 kinds of item: goal, fields, objections, limits, tone, never-do, discovery questions, opener, play facts, own play cards, catalog item texts. Always reads the whole corpus. | `prompts/playbook.ts`, `prompts/system.ts` (read) |
| 4 | Checks in code | Evidence quote must be found in the cited source; prices heard only in calls never become facts; one customer's material is kept out of plays and objections; duplicates dropped. | `validate.ts`, `dedup.ts` (read) |
| 5 | Review | Facts: approve, reject, edit, resolve contradictions and conflicts (Knowledge). Playbook items: accept, edit, reject, "approve all low-risk"; limits and money items one by one. | `service.ts`, `risk.ts` (read); setup pages (mapped) |
| 6 | Into the draft | "Save as agent draft" merges accepted items into the draft playbook. Limits and catalog texts are applied the moment they are approved. | `merge.ts`, `limits.ts` (read) |
| 7 | Live | The owner tests and makes the version live. Approved facts are live immediately, outside versions. | test lab (mapped) |
| 8 | Use in a conversation | Stable prompt: goal, tone, rules, fields, all objection answers, some plays. Per turn: the step block. On tool results: the objection card, `lookup_knowledge` (top 5 facts by word overlap). | `lib/agent/v2/**`, `lib/voice-guarded/**` (mapped, key parts read) |
| 9 | Feedback | Only one loop exists: a question the agent could not answer goes to the team, and the team's answer becomes an approved fact. | `lib/team-questions` (mapped) |

Everything is suggestion-then-approval, with evidence. That principle is sound and stays.

---

## 2. Gaps and room to improve

Ordered by how much each one limits the quality of a sales conversation.

### A. Things a good conversation needs that the analysis never produces

| # | Gap | Evidence |
|---|---|---|
| A1 | **The order of the conversation.** The flow engine and per-step overrides (title, goal, extra questions) now exist in the playbook (`stages`, `flow`), but nothing writes them: not the analysis, not an editor. Every company runs the platform's default six steps. `docs/mvp-plan.md` 3.14 lists "the usual order of the conversation" as something calls should yield. | mapped; `lib/pipeline` has no reference to `stages` or `flow` |
| A2 | **Pains as a first-class element.** A buyer pain exists only as a "Value" fact (reachable only if the agent happens to look it up) or inside a 600-character play fact. Nothing links pain → the question that uncovers it → the value that answers it → the proof that backs it. | read (`facts.ts`, `playbook.ts`) |
| A3 | **Objections are thin.** Stored as text + answer only. Not produced: which situation (play) it belongs to, what is usually behind it, how often it is heard, with which kind of customer. The `outcome` the model returns is dropped at merge. | read (`merge.ts`); handover section 4 |
| A4 | **No understanding of the business as a whole.** There is no short, owner-confirmed summary of what the company sells, to whom, how a deal closes (order form or meeting), and in which languages. Each model call re-derives it. The only trace is the one-line `goal`. | read |
| A5 | **Spreadsheets are never analysed.** CSV/XLSX sources get status `needs_input`, which is not a corpus status, so their rows never reach the model, although the on-screen text says they are saved "as text the agent can learn from". There is also no catalog or price import. | read (`CORPUS_STATUSES`); mapped (`files.ts:156` TODO) |
| A6 | **Customer profiles and objection notes for the Simulation room.** Tables are live; nothing fills them from analysis. | handover sections 3 to 5 |
| A7 | Smaller: a field's `hint` is shown to the agent but never produced; offers (beyond one discount cap) are not produced. | mapped |

### B. Things the analysis produces that are lost or weakened before the agent uses them

| # | Gap | Evidence |
|---|---|---|
| B1 | **Hebrew.** Facts are stored in English only. The Hebrew versions the model writes for goal, fields, objections, tone and never-do are dropped at merge (only the opener keeps Hebrew). At conversation time, fact lookup and objection-answer matching are plain word overlap, so a Hebrew buyer's words cannot match English text. | read (`merge.ts`, `rankFacts`, `matchingAnswers`) |
| B2 | **Fact retrieval is basic.** Top 5 by count of shared words over topic + statement; no topic routing, no language handling. The code comment says "good enough until P8 adds better retrieval". | read (`lib/agent/service.ts:592`) |
| B3 | **An approved objection answer reaches the objection card only by word overlap** (any shared word of 4+ letters). No link between an answer and its situation. | read |
| B4 | **A company's own card loses the safety of the default card.** A card proposed by the analysis has no per-step "when" and no step kinds, so the rule "understand and answer before any concession" does not apply to it: concessions are open from the first move. | read (`concessionsOpen`: empty kinds → open) |
| B5 | **Counts are guessed, not counted.** "Asked in 4 calls", "meeting booked in 4 of 5 calls" come from one model pass over the whole corpus. Nothing in code counts them. | read |
| B6 | **Large corpora are cut silently for the playbook stage.** Above 150K tokens, calls go first and everything after the 100K mark is dropped without telling the owner which sources were left out. | read (`trimCorpus`) |
| B7 | **Evidence thins out.** A fact keeps one locator and no quote. After merge, a playbook item keeps only a text label ("Title p.5"); the agent never sees it. | mapped |

### C. Process: review, updates, and learning

| # | Gap | Evidence |
|---|---|---|
| C1 | **Only the latest run's suggestions are visible.** Re-running hides undecided items and accepted-but-not-saved items of the previous run. Rejected items are not given to the next run, so they can come back. Suggestions have no identity across runs. | read (`latestSuggestions`) |
| C2 | **Four manual steps and no nudge.** Analyse → decide → "Save as agent draft" → make live. After a run there is no notice pointing to what needs review; go-live checks only "at least one approved fact". | mapped |
| C3 | **A changed or deleted source does not touch what came from it.** Approved facts stay approved and live; merged playbook items stay. Nothing marks "this came from text that no longer exists". | mapped |
| C4 | **Facts go live on approval, outside versions.** The MVP plan (3.10) says a version carries an approved-knowledge snapshot. | mapped |
| C5 | **Nothing is learned from the agent's own conversations.** The new trace record, the 11 adherence checks, "Test this agent" findings and repeated team questions are all shown as reports; none becomes a playbook suggestion. | mapped |
| C6 | **No "why is this in my playbook" trail, and no way to fix the cause.** When the owner rejects or rewrites an item, that decision changes nothing for the next run of this company, and nothing for the analysis itself. | read |
| C7 | **One call does twelve jobs.** The playbook stage writes every kind of item in one answer (about 8,500 output tokens). Kinds compete for attention, one part cannot be re-run alone, and the two result schemas together are too large for strict checking by the API. | read (`system.ts` comment) |

### D. Quality is not measured

No labelled corpus, no grader, no real-model output on record, no measured token counts, and no test that takes an
analysed playbook into a conversation. The handover's row "not validated on a real customer's sources" still
stands. Every prompt change so far has been judged by reading.

### F. Found by the free tests (WP0, 12 Dec), not fixed

`tests/integration/analysis-contract.test.ts` pins every analysis output that is dropped or never read
(`KNOWN_LOSSES`, `KNOWN_LIMIT_MISMATCHES`). Beyond the gaps above it found:

| # | Gap |
|---|---|
| F1 | **Discount conditions are lost.** A discount limit keeps only the percentage; "yearly plans, first year only" becomes a cap on every deal. The same holds for the rule text of meeting, hand-over and custom-pricing limits. |
| F2 | **Hebrew speaker labels.** Only English labels map to Rep / Buyer, so the rep's own words in a Hebrew call count as a buyer's and play facts drawn from them are dropped. *Covered (15 Dec): speaker roles per call (`lib/sources/speaker-roles.ts`): Hebrew and English labels and the rep's name by code, other labels (names, "Speaker N", a recording's first-speaker guess) by a small model once per call at analysis time (2 of 3 votes), the seller can set each speaker on the call's page; the corpus heads turns "Rep" / "Rep 2" / "Buyer" / "Buyer 2". Speakers still unknown, or calls with no labels, stay treated as the buyer.* |
| F3 | **"Price asked early" never reaches a chat.** Its facts only feed the figure check; its own card is not shown. An objection's own card also loses its "when". |
| F4 | **Same-meaning questions duplicate at merge** (deduplicated only by key or identical label). |
| F5 | **Bulk approval is keyword-based**: an innocent word that matches a money or legal pattern keeps an item out of "approve all low-risk". |
| F6 | **The analysis tool states tighter card limits than the save accepts** (moves 5 against 7, lengths 200 / 300 against 300 / 500), and over-length text is cut, dropped or refused depending on the kind. |

### E. Housekeeping

Stale docs (`docs/ai.md` on spend cap and the light model; the implementation-plan tracker), `partly_failed` sources
can be analysed but never approved, four suggestion kinds stored under another kind's name pending a migration,
masking only on transcripts.

---

## 3. Design: a layered process

Owner ruling, 11 Dec (`50d6757`): cards, objection handling and evidence are reached by the agent on demand, not
pushed into the prompt up front. Every new output below (what is behind an objection, pains, frequency) therefore
lands on the objection card and tool results, not in the stable prompt.

Owner decisions, 12 Dec: approved to build now are four parts only: mark-only flags for what a changed or deleted
source left behind (C3), the owner's earlier decisions given to the model (L6), the model naming the item a
suggestion updates, and the playbook step told which sources are new or changed. The three prompt-side parts wait
for a measured baseline (WP0). Everything else in this section stays proposed.

Seven layers. Each has one job, its own inputs and outputs, its own prompt version where a model is involved, and its
own tests. Layers 1, 3 and the split of 4 are new; the others exist and are improved.

```
L0 Intake           each source kind read for what it is good evidence of
L1 Business brief   what is sold, to whom, how a deal closes        (new, owner confirms first)
L2 Facts            general knowledge with evidence                 (exists)
L3 Call sheets      one structured sheet per call                   (new, cached per call)
L4 Playbook parts   four focused drafts instead of one big one      (split of today's stage 2)
L5 Checks in code   evidence, guards, limits, shape                 (exists, extended)
L6 Review and merge identity across runs, decisions remembered      (improved)
L7 Use and feedback how each part reaches the agent; what comes back (improved + new loop)
```

### L0. Intake: what each kind of source is evidence of

| Source | Best evidence for | Change |
|---|---|---|
| Website | Positioning, products, proof, who it suits | none |
| Documents | Specs, terms, warranty, process | none |
| Price sheets | Catalog items and prices | Send the rows to the analysis as text (fix A5). A real import into the catalog is a separate lane; flag for the MVP session. |
| Notes | **The owner's own instructions.** A note saying "we never promise delivery under 3 days" is a rule, not a fact to weigh against a web page. | Tell the model a note is the owner speaking; never-do rules and limits found in notes rank above other sources. |
| Calls | **How the company actually sells**: order of the conversation, questions, pains in buyers' words, objections and what worked | Feed L3 |

### L1. Business brief (new)

One small result at the start of the facts stage: what the company sells, the kinds of customer, how a deal usually
closes, the languages buyers use, the three to five main pains. The owner confirms or corrects it on one screen
before reviewing anything else. Every later layer receives it. It is the cheapest high-leverage step: a wrong
reading of the business is the root of most wrong items downstream, and today nobody sees that reading.

### L3. Call sheets (new)

One model call per call transcript, cached by the transcript's text hash (a call never changes, so it is paid once):
- the steps of the call in order, each with its timestamp;
- questions the rep asked, and which the buyer's answer made matter;
- pains the buyer named, in their words;
- each objection: the buyer's words, the rep's answer, what happened next;
- how the call ended; what kind of customer it was (no names).

Code then **counts** across sheets: how many calls asked a question, how often an objection came up and how it
ended, the usual order of steps. This fixes B5, gives A1 and A3 real data, makes large call sets cheap (L4 reads the
sheets, not all the raw calls, which also removes the silent cut of B6), and makes "add one new call" a small update.

### L4. Playbook parts: four focused drafts

| Part | Produces | Reads |
|---|---|---|
| 4a Conversation | goal, opener, the steps (title, goal, extra questions per step; steps to switch off), fields and discovery questions with role and hint | brief, call sheets and counts, current playbook part |
| 4b Objections and situations | objections with their play, what is behind them, frequency, kind of customer; play facts; own cards (with a kind per move, see B4) | brief, facts (Value, Proof, Differentiators), call sheets |
| 4c Rules | limits, offers, never-do, tone, meeting and hand-over rules | brief, notes first, facts on terms, call sheets |
| 4d Products and customers | catalog item texts; customer profiles for the Simulation room | brief, catalog, facts (Ideal customer), call sheets |

Each part has its own prompt version and a small schema (small enough for strict checking), receives **the owner's
earlier decisions for that part** (rejected and edited items), and can be re-run alone. More calls, but each reads
far less than the whole corpus, so the cost stays close to today's (section 6).

### L5. Checks in code (extended)

Keep every existing guard. Add: an objection must name a known play; an own card's moves each carry a kind so the
concession rule holds; lengths checked against the same limits the save uses (`lib/agent/play-limits.ts`, one
source); the composite-customer guard for profiles; a note when sources were left out of a run.

Owner steer of 11 Dec applies: no model is given a length-aim sentence. Lengths are enforced by the schema and by
code, never by prompt wording.

### L6. Review and merge

- **Identity:** every suggestion gets a stable key (kind + normalised content or target). A new run updates, keeps
  or retires a suggestion instead of replacing the whole list. Decisions survive re-runs (fix C1).
- **Remembered decisions:** rejected and edited items go back into the next run for that part.
- **Origin on every playbook item:** suggestion id, run, prompt version, evidence. This is the "why is this here"
  trail (C6), and what lets a changed or deleted source flag the items that came from it (C3).
- **Fewer steps:** accepting a low-risk item writes to the draft directly (as limits already do); a notice after
  each run says what waits.
- **Hebrew kept:** the `_he` texts the model already writes are stored and used (B1).

### L7. Use in conversation, and the loop back

Use: objection answers attached to their play, so the card gets them by situation, not by shared words (B3); fact
lookup that works across languages and by topic (B1, B2); pains and their questions placed in the step where they
are asked (A2).

Loop back (new, C5): three signals become suggestions with a conversation moment as evidence:
1. a question sent to the team several times → a fact to add, or a gap;
2. an adherence or "Test this agent" finding that repeats → the playbook part it points to (the findings already
   carry a fix target);
3. an objection the agent recorded that no card or answer covered → an objection to add.

### How one component travels: the per-component view

| Component | Recognised from | Written to | Used in the conversation | Weak today | Fix at the origin |
|---|---|---|---|---|---|
| Business | all sources | (new) brief | conditions every part; goal line | not captured | L1 |
| Facts | documents, website | `knowledge_facts` | `lookup_knowledge` | English only; word-overlap lookup | store both languages; better lookup |
| Pains and value | calls (buyer words), website | Value facts, play facts | only if looked up, or inside a play fact | no link to questions or steps | L3 extracts; 4a places the question; 4b links value and proof |
| Conversation steps | calls | nowhere | default steps | not learned | L3 order → 4a → `stages` / `flow` |
| Questions | calls, order form | `fields` | stable prompt, step block | counts guessed; no hint | L3 counts; 4a |
| Objections and handling | calls | `objections`, plays | stable prompt, card by word overlap | no play, no "behind it", no frequency | 4b with play key and notes |
| Own cards | calls | `plays[k].own` | card | loses step kinds and the concession rule | 4b emits a kind per move; L5 checks |
| Limits and offers | notes, documents, calls | settings, exceptions | tools enforce | sound | notes rank first |
| Never-do, tone | notes, calls | `neverDo`, `tone` | stable prompt | Hebrew dropped | keep Hebrew |
| Customer profiles | calls, website | `practice_profiles` | Simulation room | not produced | 4d |

### Fixing the cause, not only the item

When an item is wrong, there are three places to fix it, and the design uses all three:
1. **The item**: the owner edits or rejects it (exists).
2. **This company's next run**: the decision is remembered and sent back (L6), so the same mistake is not suggested
   again.
3. **The analysis itself**: each rejection or edit is recorded with the prompt version that produced it. Acceptance
   rate per kind per prompt version becomes a standing figure (free, from data already stored). A kind with a poor
   rate, or a pattern seen in several accounts, becomes a case in the labelled test set (section 4, T1), and a prompt
   change ships only when that set improves. That is how the next company's playbook is built right the first time.

---

## 4. Test plan

Five tiers. T0 and T1 are free and run on every `npm test`. T2 to T4 spend money on the Anthropic API and each
run needs the owner's approval with an estimate first (CLAUDE.md, "AI spend").

### T0. Free, on every `npm test` (scripted model)

| Set | What it pins |
|---|---|
| Per-layer unit tests | validators, counting over call sheets, suggestion identity, remembered decisions, origin on merged items |
| **Producer ↔ consumer contract** | for every kind the analysis can output: it merges into the playbook and is read by the agent's prompt or tools, with the same limits on both sides. Fails on a dead output or a mismatched limit (today's B1, B4 and the dropped `outcome` would fail it). |
| **Chain test** | scripted analysis output → accept → draft → the existing chat benchmark scenarios → the 11 adherence checks. The pieces exist separately today; nothing joins them. |
| Update scenarios | add a source; edit one; delete one; re-run after rejections; re-run after a prompt version change; one new call. Each asserts what is kept, flagged, retired and re-suggested. |
| Hebrew path | a Hebrew corpus through to a Hebrew conversation: fact found, objection answer on the card |
| Golden replay | real model outputs recorded once in T2 are replayed through `ScriptedPipelineLlm`, so validation, merge and use are tested on realistic output for free |

### T1. Labelled companies (fixtures, free to keep)

Four made-up companies, each a folder of sources plus an answer key. They differ on purpose:

| Company | Language | Sale ends in | Sources | Traps built in |
|---|---|---|---|---|
| 1 | English | order form | website, product sheet, price sheet, 3 calls | a price heard only in a call; one customer's story |
| 2 | Hebrew | meeting | website, notes, 5 calls | contradiction between two sources; masked details |
| 3 | mixed | order form | documents only, no calls | a second brand in one document; an unlabelled number |
| 4 | English | either | 12 calls, thin website | conflicting rep styles; an objection in three wordings |

The answer key per company: facts that must be found, items that must **not** appear (the traps), objections with
their play and what is behind them, questions with their role, the order of steps, limits, pains, profiles. The
fixture company from the removed practice-buyers eval (commits `38d190d`, `00be0fd`, about 3,200 words) is the
starting point for company 1; this clone is shallow, so it needs a deeper fetch to read. The Polar demo seed stays
a fifth, small reference. All fixtures stay category-neutral outside test files (`no-pilot-words`).

### T2. Paid extraction eval

A script on the pattern of `scripts/eval-lean-agent.ts`: `--estimate` prints the cost and stops; it refuses to run
without `PAID_EVAL_APPROVED=1`; a hard USD cap; PGlite only; never part of `npm test`.

It runs the real analysis on the T1 companies and writes a JSON report per component:
- from code: valid-evidence rate, trap leaks (must be zero), duplicates, items dropped by each guard, schema
  failures, tokens and cost actually used;
- against the answer key: found / missed / extra per kind, with a cheap model (Haiku) judging "same meaning".

Each report is compared with the last accepted one. A prompt version changes only with a report that is no worse on
any component and better on the one it targets.

### T3. Paid end-to-end conversation eval

For one or two T1 companies: the analysed playbook (all low-risk items accepted, as produced) and the hand-written
reference playbook from the answer key each face the same simulated buyers (the "Test this agent" buyers, with
sheets built from the company's profiles and objections). Scored by the adherence checks and flow-test checks
(free) and the Simulation room's judge rubric (paid). **The difference between the two playbooks is the number that
matters**: what the automated analysis loses against a playbook built by hand.

### T4. Real material

One real company's sources, reviewed by the owner in the product. Measured from stored data, free: accepted /
edited / rejected per kind, per prompt version. This figure then runs continuously in production (section 3,
"Fixing the cause").

### How it is run

| When | What | Cost |
|---|---|---|
| Every push | T0 with T1 fixtures replayed | free |
| Each prompt version change | T2, owner-approved | about $0.20 to $0.35 per company on today's two-stage design; about $1 to $1.50 for the four companies and the grader. An estimate from the price table, not measured. |
| Before a new layer goes live for buyers | T3, owner-approved | about $1.80 per company (3 buyers × 2 playbooks at the flow test's own $0.30 per chat placeholder), plus the judge; about $2 to $4 a round. Not measured. |
| First real customer | T4 | free beyond the customer's own analysis run |

Order matters: **build T1 and T2 before changing any prompt**, and record the baseline of today's `facts-v4` /
`playbook-v7`. Otherwise no later change can be shown to be better.

---

## 5. Work packages (implementation with Opus, each pushed with its tests)

| WP | Content | Schema change | Touches other lanes |
|---|---|---|---|
| WP0 | T1 fixtures, T0 contract and chain tests, the T2 script, baseline run (paid, needs approval) | no | none |
| WP1 | Stop the losses: keep Hebrew; objection play key, "behind it" and outcome; step kinds on own cards; spreadsheets into the corpus; note what a large run left out; stale docs | maybe (suggestion kinds enum, already pending) | `lib/agent` merge targets and card (MVP, Voice); practice notes (Simulation room) |
| WP2 | Suggestion identity, remembered decisions, origin on items, notice after a run, direct write of low-risk items | yes | setup pages (MVP, UX) |
| WP3 | Business brief; call sheets and counting; conversation steps suggested into `stages` / `flow`; pains | yes (sheet store) | `lib/sales-core` stages and flow writers (MVP, Voice) |
| WP4 | Split the playbook stage into four parts; targeted re-runs; customer profiles | no | Simulation room review screen |
| WP5 | Loop back from conversations; acceptance figures per prompt version; fact lookup across languages | maybe | trace and adherence (MVP), AI helper |

Every piece of model-facing wording goes to the owner as a before/after before it is pushed, as the other sessions do.

## 6. Cost of the layered design per company analysis (estimate, not measured)

Today a 50K-token corpus costs roughly $0.30 for both stages. The layered design adds a call sheet per call (paid
once per call, about $0.01 to $0.03 each on the main model) and replaces one whole-corpus playbook call with four
calls that read the brief, facts and sheets instead. Expected total for the same corpus: about the same to 1.5×
on first setup, and clearly less on updates, because one new call or one changed document re-runs one sheet and
one or two parts instead of the whole playbook stage. To be measured in WP0 and WP3.

## 7. Alignment needed with other sessions

- **MVP session:** the merge targets in `lib/agent` (objection play key, step kinds on own cards, Hebrew texts);
  the writer for `stages` / `flow` (`saveDraftFlow` exists with no caller); facts-in-versions (C4) is theirs to
  decide; the catalog import from price sheets; the migration slot for WP2 and WP3.
- **Voice session:** any change to the objection card or to `lib/sales-core`.
- **Simulation room session:** shape of analysis-proposed profiles and objection notes, and its review screen
  (handover section 5).
- **AI helper session:** it can change sources and playbook parts by confirm card but cannot see or act on
  analysis suggestions; with suggestion identity (WP2) it could.

## 8. Decisions for the owner

1. **Measure first?** Recommended: WP0 before any prompt change.
2. **Paid budget for the evals:** about $1 to $1.50 per extraction round and $2 to $4 per conversation round, each
   approved separately. December's shared budget is $20.
3. **Hebrew:** store facts and playbook texts in both languages (recommended), or translate at conversation time.
4. **Conversation order learned from calls:** suggest it into the company's steps for approval (recommended), or
   keep the platform's fixed steps for now.
5. **Four parts instead of one playbook call (WP4):** after WP0 shows where today's single call is weakest, or
   straight away.
6. **Real material:** is a real company's set of sources available for T4, and may it be used for testing.
