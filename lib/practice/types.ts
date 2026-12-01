/**
 * Simulation room (practice) data shapes, stored as jsonb on `practice_sessions`
 * (db/schema.ts imports these as types only). Runtime code: constant lists and small type guards only.
 */

export const PRACTICE_PERSONA_IDS = ["ready", "price", "competitor", "partner", "not_now"] as const;
export type PracticePersonaId = (typeof PRACTICE_PERSONA_IDS)[number];
export type PracticeDifficulty = "easy" | "medium" | "hard";

/** "chat" now; "voice" in phase 2 (the voice relay). */
export const PRACTICE_MODES = ["chat", "voice"] as const;
export type PracticeMode = (typeof PRACTICE_MODES)[number];

/** "scoring": the judge's call is running (a claim, lib/practice/judge.ts); a claim older than SCORING_STALE_MS may be taken again. */
export const PRACTICE_STATUSES = ["open", "ended", "scoring", "scored", "score_failed"] as const;
export type PracticeStatus = (typeof PRACTICE_STATUSES)[number];

/** One thing true for the buyer: a playbook question and the buyer's answer (null: the buyer has a plausible answer of their own). */
export type PersonaFact = { label: string; value: string | null; hint?: string };

/**
 * VERSION 1 snapshot: the persona sheet of one of the five fused buyers (lib/practice/personas.ts buildPersona), kept
 * as a snapshot so a scorecard can always be read against the buyer the person actually met. New sessions are always
 * version 2 (PracticeRecipe); version 1 sessions keep working (open ones continue and are scored with the v1 prompt and
 * judge; past ones render as before).
 */
export type PracticePersona = {
  templateId: PracticePersonaId;
  /**
   * The buyer's first name (the template's). Absent in snapshots stored before buyers had names: read it with
   * personaName (lib/practice/personas.ts), which falls back to the template's.
   */
  name?: string;
  /** The buyer's type ("Says it is too expensive"). */
  title: string;
  difficulty: PracticeDifficulty;
  /** The seller's name as the buyer knows it. */
  company: string;
  /** What the buyer enquired about: the playbook's default opening topic, or null when the playbook has none. */
  topic: string | null;
  /** "Who you are": the buyer's situation, described. */
  who: string;
  facts: PersonaFact[];
  /** The published catalog in plain words, no prices. */
  products: { name: string; value: string | null }[];
  attitude: string;
  /** The objection (null for "ready"). */
  concern: { surface: string; when: string; hidden: string; settles: string } | null;
  /** "ready" only: the one practical question the buyer asks. */
  practicalQuestion: string | null;
  /** The playbook's sales plays this persona exercises (lib/agent/core/plays.ts keys). */
  plays: string[];
  language: string;
};

// ---------------------------------------------------------------------------
// Version 2: a session is a recipe (docs/practice-design.md): character, customer profile, objections, goal.
// ---------------------------------------------------------------------------

/** The six platform characters (lib/practice/characters.ts). `practice_sessions.persona_id` holds the id. */
export const CHARACTER_IDS = ["maya", "tom", "daniel", "priya", "noa", "omar"] as const;
export type CharacterId = (typeof CHARACTER_IDS)[number];
export const isCharacterId = (v: unknown): v is CharacterId => typeof v === "string" && (CHARACTER_IDS as readonly string[]).includes(v);

/** How open the buyer is toward the salesperson; it moves during a session. */
export const STANCES = ["guarded", "neutral", "open"] as const;
export type Stance = (typeof STANCES)[number];
/** How pronounced the character's manner is (set by the difficulty). */
export type CharacterLevel = "mild" | "strong";
/** Whether a character is a woman or a man (owner, 1 Dec 2026): the buyer prompt says it, the voice on a call follows it. */
export type CharacterGender = "woman" | "man";
export const isCharacterGender = (v: unknown): v is CharacterGender => v === "woman" || v === "man";
export const PRACTICE_DIFFICULTIES = ["easy", "medium", "hard"] as const;

export const READINESS = ["ready", "considering", "cold"] as const;
export type Readiness = (typeof READINESS)[number];

/** The best realistic result of a session. */
export const PRACTICE_GOOD_OUTCOMES = ["order", "meeting", "follow_up"] as const;
export type PracticeGoodOutcome = (typeof PRACTICE_GOOD_OUTCOMES)[number];

/** Where a company profile comes from: written by hand, or proposed by the source analysis (P3) and approved. */
export const PRACTICE_PROFILE_ORIGINS = ["manual", "analysis"] as const;
export type PracticeProfileOrigin = (typeof PRACTICE_PROFILE_ORIGINS)[number];
/** An archived profile is not offered for new sessions; stored sessions keep their snapshot. */
export const PRACTICE_PROFILE_STATUSES = ["active", "archived"] as const;
export type PracticeProfileStatus = (typeof PRACTICE_PROFILE_STATUSES)[number];

/** Autopilot (smart pick), focus (one chosen), several (a chosen pool), none. */
export const OBJECTION_MODES = ["autopilot", "focus", "several", "none"] as const;
export type ObjectionMode = (typeof OBJECTION_MODES)[number];

/**
 * One concern the buyer may raise, as resolved at session start (lib/practice/objections.ts): `key` is
 * `play:<play key>` (a platform sheet) or `pb:<hash of the normalised objection text>` (the playbook's), `behind` the
 * ONE reason chosen for this session, `when` the must-raise timing line, `must` the one the buyer must raise.
 */
export type PracticeObjectionEntry = { key: string; says: string; behind: string; settles: string; when: string; must: boolean };

/** A playbook question with this customer's answer (null: the buyer decides a plausible one). */
export type ProfileFact = PersonaFact & { key: string };

/** The customer profile as used in the session: the generic profile, or a copy of a company profile (P2). */
export type PracticeProfileSnapshot = {
  /** "generic", or the company profile row's id (practice_profiles.id). */
  id: string;
  title: string;
  who: string;
  /** Why they got in touch; null: the prompt's default line (they left their details about the topic). */
  situation: string | null;
  /** The playbook's questions, each with this customer's answer (the generic profile has none). */
  facts: ProfileFact[];
  readiness: Readiness;
  goodOutcome: PracticeGoodOutcome;
  origin: "generic" | "manual" | "analysis";
};

/**
 * VERSION 2 snapshot (`practice_sessions.persona`, jsonb): the session's recipe, resolved at start
 * (lib/practice/recipe.ts). The buyer prompt, the judge and every view read only this.
 */
export type PracticeRecipe = {
  v: 2;
  /** `gender`: stored for sessions started since 1 Dec 2026; an older snapshot without it uses the character's. */
  character: { id: CharacterId; level: CharacterLevel; gender?: CharacterGender };
  profile: PracticeProfileSnapshot;
  objections: { mode: ObjectionMode; max: number; pool: PracticeObjectionEntry[] };
  goal: PracticeGoodOutcome;
  difficulty: PracticeDifficulty;
  /** Surprise me: hidden until the scorecard (the name and face always show). */
  hidden: { character: boolean; objections: boolean };
  company: string;
  topic: string | null;
  products: { name: string; value: string | null }[];
  language: string;
};

/** What `practice_sessions.persona` holds: a version 1 persona or a version 2 recipe. */
export type PracticeSnapshot = PracticePersona | PracticeRecipe;
export const isRecipe = (p: PracticeSnapshot | null | undefined): p is PracticeRecipe => !!p && (p as { v?: unknown }).v === 2;

export const CRITERION_IDS = ["opening", "discovery", "listening", "recommendation", "objection", "price", "closing", "rules"] as const;
export type CriterionId = (typeof CRITERION_IDS)[number];

export const OUTCOMES = ["won", "next_step", "open", "lost"] as const;
export type PracticeOutcome = (typeof OUTCOMES)[number];

/** Version 2 criteria: the single objection criterion is replaced by per-objection items; "adapting" is new. */
export const CRITERION_IDS_V2 = ["opening", "discovery", "listening", "recommendation", "price", "closing", "rules", "adapting"] as const;
export type CriterionIdV2 = (typeof CRITERION_IDS_V2)[number];

/** One criterion's result: `score` 1-5, null when it did not apply in this conversation. */
export type CriterionResult<Id extends string = CriterionId> = { id: Id; score: number | null; evidence: string; advice: string };

export type PracticeMoment = { message: number; kind: "good" | "missed"; note: string };

/** The judge's scorecard of a version 1 session, validated in code (lib/practice/scorecard.ts). `overall` (0-100) is computed in code. */
export type PracticeScorecardV1 = {
  overall: number | null;
  outcome: PracticeOutcome;
  summary: string;
  criteria: CriterionResult[];
  /** The playbook questions the salesperson covered (labels, as the judge was given them). */
  questionsCovered: string[];
  strengths: string[];
  improvements: string[];
  moments: PracticeMoment[];
  /** The model that wrote it. */
  model: string;
};

/** One concern the buyer raised (version 2): `key` is the pool entry's; `score` 1-5. */
export type ObjectionResult = { key: string; score: number; foundBehind: boolean; evidence: string; advice: string };
export type StanceTurn = { message: number; direction: "up" | "down"; note: string };

/** The judge's scorecard of a version 2 session. `overall` and `objectionScore` (the mean of the items) are computed in code. */
export type PracticeScorecardV2 = Omit<PracticeScorecardV1, "criteria"> & {
  v: 2;
  criteria: CriterionResult<CriterionIdV2>[];
  objections: ObjectionResult[];
  /** The mean of the raised objections' scores (1-5), null when none was raised. */
  objectionScore: number | null;
  stance: { start: Stance; end: Stance; turns: StanceTurn[] };
};

/** What `practice_sessions.scorecard` holds: either shape (a session is scored with its own version's judge). */
export type PracticeScorecard = PracticeScorecardV1 | PracticeScorecardV2;
export const isScorecardV2 = (c: PracticeScorecard | null | undefined): c is PracticeScorecardV2 => !!c && (c as { v?: unknown }).v === 2;
