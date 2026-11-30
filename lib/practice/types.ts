/**
 * Simulation room (practice) data shapes, stored as jsonb on `practice_sessions`
 * (db/schema.ts imports these as types only). No runtime code here.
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
 * A company buyer's snapshot has this template id (it has no platform template); its name, face and picker line are
 * on the snapshot itself (`name`, `look`, `description`), and `buyerId` is its practice_buyers row.
 */
export const COMPANY_TEMPLATE_ID = "company" as const;

/** A company buyer's session stores `persona_id` = "buyer:<uuid>" (a platform buyer keeps its template id). */
export const COMPANY_PERSONA_PREFIX = "buyer:";

/** The best realistic result with a company buyer. */
export const PRACTICE_GOOD_OUTCOMES = ["order", "meeting", "follow_up"] as const;
export type PracticeGoodOutcome = (typeof PRACTICE_GOOD_OUTCOMES)[number];

export type PracticeConcern = { surface: string; when: string; hidden: string; settles: string };

/**
 * A company buyer's hidden sheet (practice_buyers.sheet): what the AI buyer is told. `answers`: playbook field key →
 * this buyer's true answer (a playbook question without one keeps the "decide a plausible answer" line).
 */
export type PracticeBuyerSheet = {
  who: string;
  situation: string;
  answers: Record<string, string>;
  attitude: string;
  concern: PracticeConcern | null;
  practicalQuestion: string | null;
  goodOutcome: PracticeGoodOutcome;
  plays: string[];
};

export const PRACTICE_BUYER_ORIGINS = ["manual", "analysis"] as const;
export type PracticeBuyerOrigin = (typeof PRACTICE_BUYER_ORIGINS)[number];
export const PRACTICE_BUYER_STATUSES = ["active", "archived"] as const;
export type PracticeBuyerStatus = (typeof PRACTICE_BUYER_STATUSES)[number];

/**
 * The persona sheet as built for one session (lib/practice/personas.ts buildPersona), kept as a snapshot so a
 * scorecard can always be read against the buyer the person actually met, even after the playbook changes.
 */
export type PracticePersona = {
  /** The platform template, or COMPANY_TEMPLATE_ID for a company buyer. */
  templateId: PracticePersonaId | typeof COMPANY_TEMPLATE_ID;
  /** Company buyers only: the practice_buyers row it was built from. */
  buyerId?: string;
  /** Company buyers only: the face and colour (a key of lib/practice/buyer-look.ts LOOKS). Platform: by template id. */
  look?: string;
  /** Company buyers only: the picker's one line (platform buyers read the template's). */
  description?: string;
  /** Company buyers only: the best realistic result. */
  goodOutcome?: PracticeGoodOutcome;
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
  concern: PracticeConcern | null;
  /** "ready" only: the one practical question the buyer asks. */
  practicalQuestion: string | null;
  /** The playbook's sales plays this persona exercises (lib/agent/core/plays.ts keys). */
  plays: string[];
  language: string;
};

export const CRITERION_IDS = ["opening", "discovery", "listening", "recommendation", "objection", "price", "closing", "rules"] as const;
export type CriterionId = (typeof CRITERION_IDS)[number];

export const OUTCOMES = ["won", "next_step", "open", "lost"] as const;
export type PracticeOutcome = (typeof OUTCOMES)[number];

/** One criterion's result: `score` 1-5, null when it did not apply in this conversation. */
export type CriterionResult = { id: CriterionId; score: number | null; evidence: string; advice: string };

export type PracticeMoment = { message: number; kind: "good" | "missed"; note: string };

/** The judge's scorecard, validated in code (lib/practice/scorecard.ts). `overall` (0-100) is computed in code. */
export type PracticeScorecard = {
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
