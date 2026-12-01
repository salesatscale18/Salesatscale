# Source analysis: handover for a dedicated session

From the Simulation room session, 1 December 2026, at the owner's request. For the session that takes over the
source analysis (`lib/pipeline`) as one shared extraction for both products: the automated sales agent and the
Simulation room. It says what the Simulation room needs from the analysis, what is already in place to receive it,
and what is open. It does not prescribe how the pipeline is built: that design is yours.

The owner's direction: the analysis of a company's sources should cover every element of the playbook (the
conversation steps, objection handling, facts and the rest), these are shared by the agent and by training, and one
session should own it so there is one design.

## 1. What the analysis produces today

Two model stages over one corpus (website pages, documents, price lists, notes, call transcripts); everything
arrives as suggestions the company approves.

- Stage 1, facts (`lib/pipeline/prompts/facts.ts`, `facts-v4`): product facts, proof, value, ideal customer,
  differentiators, integrations, contact; contradictions; gaps; customer-specific items kept apart.
- Stage 2, playbook draft (`lib/pipeline/prompts/playbook.ts`, `playbook-v7`): goal; fields (questions with a role:
  before quote, before order form, helpful); objections as buyers say them with the answer that worked; limits and
  discounts; tone; never-do rules; discovery questions; opening topics; the company's facts per sales play; the
  reps' own play cards when calls clearly show them; plain names for catalog items.

## 2. Gaps against "every element of the playbook"

| Element | Today | Gap |
|---|---|---|
| Facts | Covered | None known |
| Objections | The objection and the answer that worked, with outcome counts | **What is usually behind it** (needed by the Simulation room, section 4); how often each comes up, per kind of customer |
| Conversation steps | Questions with a role; per-situation moves (play cards) | The overall order of a conversation is the platform's fixed stage map in code (`lib/agent/core/stage.ts`), not learned from a company's calls. `docs/mvp-plan.md` 3.14 lists "the usual order of the conversation" as something calls should yield |
| Customer profiles | Only "Ideal customer" facts | **Kinds of customer with their answers to the playbook's questions** (section 3) |
| Recorded calls | Call transcripts are a source kind (`addCall`) | Whether audio is transcribed automatically was not verified by this session; the Call-recordings review session (`claude/beautiful-euler-0ppc15`) is looking at it |
| Quality on real material | Tested on demo and fixture data | Not validated on a real customer's sources, as far as this session knows |

## 3. Customer profiles: what the Simulation room needs

A profile is a kind of business a practice buyer can represent. The table is live (migration 0024):
`practice_profiles` (`db/schema.ts`, helpers in `lib/practice/profiles.ts`).

| Field | Meaning | Limits and rules |
|---|---|---|
| `title` | What a salesperson sees, naming the kind of business and who decides ("Small clinic, owner decides") | required, ≤ 80 chars |
| `who` | Role and business in two sentences | required, ≤ 600. **Written to the buyer in the second person** ("You run a small clinic and decide on purchases yourself."): it goes into the buyer prompt as written |
| `situation` | Why they got in touch and how they handle the matter today | ≤ 600, second person; empty = the prompt's default line |
| `answers` | Playbook field key → this customer's true answer | ≤ 300 each; only keys of the playbook's chat questions (`questionsOf` / `profileQuestions`: not order-form fields, not reserved keys); a question with no answer keeps the buyer's "decide a plausible answer" line |
| `readiness` | `ready` \| `considering` \| `cold` | required |
| `good_outcome` | `order` \| `meeting` \| `follow_up` | required; limited at session time to what the playbook's outcomes allow |
| `language` | A profile written for one session language; null = any | optional |
| `origin` | `manual` \| `analysis` | set `analysis` |
| `evidence` | `SuggestionEvidence[]` (`sourceId`, `locator`, `quote`) | where the profile comes from |
| `status` | `active` \| `archived` | |

Rules the analysis must keep:
- **Composite, never a real customer.** No personal or company names from the corpus in `who` or `situation`. The
  pipeline already separates customer-specific items (`guardCustomerSpecific`, `customerNotesOf` in
  `lib/pipeline/service.ts`) and masks personal data in transcripts (`lib/sources/mask.ts`); a profile needs the
  same guard. The practice side assigns no names to profiles (the six characters carry names and faces).
- Category-neutral platform: nothing about one product category in prompts or code
  (`tests/unit/no-pilot-words.test.ts`).
- Describe facts and behaviour; never lines for a buyer to say (models copy example sentences word for word).
- Three to five profiles that differ from each other, the most common first; leave out one the company already has
  with the same meaning.

How a profile is used: `lib/practice/recipe.ts` builds a session snapshot from it (the profile's answers become the
buyer's facts, labelled by the playbook's questions); smart autopilot rotates over the active profiles
(`lib/practice/autopilot.ts`); the scorecard shows it. Nothing else needs to change on the practice side for
profiles that arrive with `origin = analysis`, except a review step (section 5).

## 4. Objection notes: what the Simulation room needs

For each objection a practice buyer may raise, the buyer is told what it says, **what is really behind it**, and what
would settle it. The judge scores whether the salesperson found what was behind it. Today:

- Platform objections (eleven sheets in `lib/practice/objections.ts`, keyed `play:<play key>`): the platform supplies
  two or three possible reasons.
- The company's own playbook objections (keyed `pb:<hash>`, `companyKey(objection)`: two FNV-1a hashes of
  `normaliseObjection(text)`): "what settles it" is the company's approved answer; "what is behind it" is **borrowed**
  from the closest platform sheet through a small English/Hebrew word matcher (`matchPlatformSheet`), or a generic
  fallback. This borrowed reason is the weak point.

The table is live: `practice_objection_notes` (primary key `account_id` + `objection_key`): `behind` (one line,
≤ 200 chars, second person, e.g. "you were promised results before that did not come"), `enabled`.

What the analysis should supply: for each playbook objection, what is usually behind it when this company's buyers
say it, with evidence; ideally also how often it is heard and with which kind of customer. A note replaces every
borrowed or platform reason for that entry. The same finding is useful to the agent (its objection method starts
with "find the real objection").

Note the key: an objection note is tied to the objection's text through `companyKey`. If the analysis rewords an
objection the company already approved, the key changes; propose notes against the objection text as stored in the
playbook version, or carry the key.

## 5. What is not built on the practice side

- No review screen for analysis-proposed profiles and notes. The "Customers and objections" page
  (`app/app/[account]/practice/setup/**`) is manual add/edit only. The playbook's suggestion pattern
  (`playbook_suggestions`: suggested → accepted / edited / rejected, with evidence links) is the natural model;
  whether practice suggestions reuse that table (a new suggestion kind maps through `storedKind`) or get their own
  is your design decision. This session will build the practice-side review screen against whatever shape you choose.
- No run kind, stage or tool for these outputs in `lib/pipeline`.

## 6. Drafts you can start from

- The instruction this session drafted for a combined "practice set" output (profiles + objection notes) is in
  `docs/practice-design.md`, section 12. The owner approved an earlier version of it (for whole "practice buyers");
  the reworded version for profiles and notes has **not** had the owner's before/after approval. Any model-facing
  wording needs that approval.
- An earlier stage implementation and a gated paid eval exist in git history, written for the superseded "practice
  buyers" model and removed since: commits `38d190d` and `00be0fd` (`lib/practice/buyers-stage.ts`,
  `scripts/eval-practice-buyers.ts` with a made-up fixture company of about 3,200 words: a website, a product sheet,
  a price list and three call transcripts). Reusable parts: the strict tool with no union-typed parameters, parsing
  and validation, the evidence check, the name guard as a pure function, the eval's gating (`PAID_EVAL_APPROVED=1`,
  `--estimate`, a hard USD cap, PGlite only) and the fixture corpus. Its estimate for one call over that corpus was
  about $0.12 (worst case $0.20); wired after stage 2 on the cached corpus, about $0.08 per run. These were
  estimates from the price table, not measured.

## 7. Decisions for the analysis session (with the owner)

1. One model of sales knowledge both products read: facts; questions; objections (what they say, what answers it,
   what is behind it, how often, with whom); conversation flow; customer profiles; offers and limits; never-do rules.
2. Where the new outputs go: added to the playbook stage, or a further stage on the cached corpus. A separate stage
   leaves the tuned playbook prompt untouched and can run on demand; it costs one more call per analysis.
3. Whether the conversation's order should be learned per company, and what the agent's fixed stage map does with it.
4. A paid quality test on real sources before shipping, approved by the owner with an estimate (CLAUDE.md, "AI
   spend"; December budget $10, shared).
5. Later, for the Simulation room: the manner of buyers heard in calls (per market), as a source for
   company-defined characters. Not needed now.

## 8. Pointers

- Simulation room as built: `docs/practice.md`. Design and deviations: `docs/practice-design.md`.
- Practice code: `lib/practice/**`, `app/app/[account]/practice/**`, `components/sas/practice/**`.
- This session (Simulation room) stays the owner of the practice side and of the review screen; reach it through the
  team channel.
