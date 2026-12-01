/**
 * A practice session is a recipe of four parts (docs/practice-design.md, sections 2-7): a character (how the buyer
 * talks and how trust moves), a customer profile (the business: who they are, their answers, readiness), objections
 * (what the buyer raises and what is really behind each) and the goal and difficulty. `buildRecipe` resolves the
 * person's choices, with smart autopilot for every part left on Autopilot, into the version 2 snapshot stored on
 * `practice_sessions.persona`. Pure and deterministic: every random pick uses generators seeded by the new session's
 * id. No model call, no database (the caller passes the person's history and the seller's material).
 */
import type { Playbook } from "@/db/schema";
import type {
  CharacterGender, CharacterId, PracticeDifficulty, PracticeGoodOutcome, PracticeObjectionEntry, PracticeProfileSnapshot, PracticeRecipe, ProfileFact,
} from "./types";
import { isCharacterGender, isCharacterId, PRACTICE_DIFFICULTIES } from "./types";
import { CHARACTERS, levelFor, startStance } from "./characters";
import { objectionCatalogue, resolveEntry, seededRandom, type CatalogueEntry } from "./objections";
import { autopilotDifficulty, pickCharacter, pickObjection, pickProfile, type HistoryItem } from "./autopilot";
import { sellerMaterial, type PersonaInput } from "./personas";

/** The generic profile's id: it always exists and needs no setup. */
export const GENERIC_PROFILE_ID = "generic";
/** What a salesperson sees of the generic profile. */
export const GENERIC_PROFILE_TITLE = "A small business, the owner decides";

/** The person's choices on the start view; anything left out is Autopilot. */
export type RecipeChoice = {
  character?: CharacterId | null;
  profile?: string | null;
  /** "pick": the ticked catalogue keys (one: focus; several: a pool). */
  objections?: { mode: "autopilot" } | { mode: "none" } | { mode: "pick"; keys: readonly string[] };
  difficulty?: PracticeDifficulty | null;
  /** Surprise me: hide the temperament, level and objections until the scorecard even for parts chosen by hand. */
  surprise?: boolean;
};

/** The start form's fields (FormData values) as the person's choices. Anything unknown or empty is Autopilot. */
export function parseRecipeChoice(f: {
  character?: unknown; profile?: unknown; objections?: unknown; objection?: readonly unknown[]; difficulty?: unknown; surprise?: unknown;
}): RecipeChoice {
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const character = str(f.character);
  const difficulty = str(f.difficulty);
  const keys = [...new Set((f.objection ?? []).map(str).filter((k) => /^(play|pb):[a-z0-9_]{1,40}$/.test(k)))].slice(0, 40);
  const objections: RecipeChoice["objections"] = str(f.objections) === "none" ? { mode: "none" } : keys.length ? { mode: "pick", keys } : { mode: "autopilot" };
  return {
    character: isCharacterId(character) ? character : null,
    profile: str(f.profile) === GENERIC_PROFILE_ID ? GENERIC_PROFILE_ID : null,
    objections,
    difficulty: (PRACTICE_DIFFICULTIES as readonly string[]).includes(difficulty) ? (difficulty as PracticeDifficulty) : null,
    surprise: str(f.surprise) === "on" || str(f.surprise) === "1",
  };
}

/** The objection cap by difficulty. */
export const OBJECTION_CAP: Record<PracticeDifficulty, number> = { easy: 1, medium: 2, hard: 3 };

/** The best realistic result the playbook allows: an order (order form), else a meeting, else a follow-up time. */
export function playbookOutcome(playbook: Pick<Playbook, "outcomes">): PracticeGoodOutcome {
  if (playbook.outcomes?.orderForm) return "order";
  if (playbook.outcomes?.meeting) return "meeting";
  return "follow_up";
}

/** The goal: the profile's good outcome, limited to what the playbook's outcomes allow. */
export function goalFor(goodOutcome: PracticeGoodOutcome, playbook: Pick<Playbook, "outcomes">): PracticeGoodOutcome {
  if (goodOutcome === "order" && playbook.outcomes?.orderForm) return "order";
  if ((goodOutcome === "order" || goodOutcome === "meeting") && playbook.outcomes?.meeting) return "meeting";
  return "follow_up";
}

/** The generic profile (section 4): built from the company, the playbook's questions (no answers) and its outcomes. */
export function genericProfile(company: string, facts: ProfileFact[], playbook: Pick<Playbook, "outcomes">): PracticeProfileSnapshot {
  return {
    id: GENERIC_PROFILE_ID,
    title: GENERIC_PROFILE_TITLE,
    who: `You run a small business that could use what ${company} offers. You are the one who decides.`,
    situation: null,
    facts,
    readiness: "considering",
    goodOutcome: playbookOutcome(playbook),
    origin: "generic",
  };
}

/** The catalogue keys of the session's version that the person may tick (and the coverage strip lists). */
export const catalogueKeys = (playbook: Pick<Playbook, "objections"> | null | undefined) => objectionCatalogue(playbook).map((e) => e.key);

export type RecipeInput = PersonaInput & {
  /** The new session's id: the seed of every pick. */
  sessionId: string;
  choice: RecipeChoice;
  /** The person's scored sessions on this account, newest first (lib/practice/autopilot.ts historyOf). */
  history: readonly HistoryItem[];
};

/** The must-raise entry first, the others in catalogue order (the prompt says "You raise the first of these"). */
const mustFirst = (pool: PracticeObjectionEntry[]) => [...pool.filter((e) => e.must), ...pool.filter((e) => !e.must)];

/**
 * The objections part: the mode, the pool (one `behind` each, from the session's second generator) and the must-raise
 * entry. Ticked keys unknown to this version's catalogue are dropped; none left: Autopilot.
 */
function resolveObjections(
  catalogue: readonly CatalogueEntry[], choice: RecipeChoice["objections"], difficulty: PracticeDifficulty, ready: boolean,
  history: readonly HistoryItem[], rnd: () => number, behindRnd: () => number,
): PracticeRecipe["objections"] {
  const none = { mode: "none" as const, max: 0, pool: [] };
  if (choice?.mode === "none") return none;
  const cap = OBJECTION_CAP[difficulty];
  if (choice?.mode === "pick") {
    const wanted = new Set(choice.keys);
    const picked = catalogue.filter((e) => wanted.has(e.key));
    if (picked.length === 1) return { mode: "focus", max: 1, pool: [resolveEntry(picked[0], behindRnd, true)] };
    if (picked.length > 1) {
      const must = pickObjection(picked.map((e) => e.key), history, rnd);
      return { mode: "several", max: Math.min(cap, picked.length), pool: mustFirst(picked.map((e) => resolveEntry(e, behindRnd, e.key === must))) };
    }
  }
  // Autopilot: an easy session with a buyer who is ready to buy has no objection.
  if (difficulty === "easy" && ready) return none;
  const must = pickObjection(catalogue.map((e) => e.key), history, rnd);
  const pool: PracticeObjectionEntry[] = mustFirst(catalogue.map((e) => resolveEntry(e, behindRnd, e.key === must)));
  return { mode: "autopilot", max: Math.min(cap, pool.length), pool };
}

/**
 * The session's version 2 snapshot. Order of the picks (fixed, so a seed always gives the same recipe): character,
 * profile, the must-raise objection, on the first generator; the `behind` of each pool entry, in catalogue order, on
 * the second.
 */
export function buildRecipe(input: RecipeInput): PracticeRecipe {
  const rnd = seededRandom(input.sessionId);
  const behindRnd = seededRandom(`${input.sessionId}:behind`);
  const { company, topic, facts, products } = sellerMaterial(input);
  const chosenCharacter = isCharacterId(input.choice.character) ? input.choice.character : null;
  const character = chosenCharacter ?? pickCharacter(input.history, rnd);
  // P1: the generic profile only (P2 adds the company's profiles to the pick).
  void pickProfile([{ id: GENERIC_PROFILE_ID, generic: true }], input.history, rnd);
  const profile = genericProfile(company, facts, input.playbook);
  const chosenDifficulty = input.choice.difficulty && (PRACTICE_DIFFICULTIES as readonly string[]).includes(input.choice.difficulty) ? input.choice.difficulty : null;
  const difficulty = chosenDifficulty ?? autopilotDifficulty(input.history);
  const objections = resolveObjections(objectionCatalogue(input.playbook), input.choice.objections, difficulty, profile.readiness === "ready", input.history, rnd, behindRnd);
  const surprise = !!input.choice.surprise;
  return {
    v: 2,
    character: { id: character, level: levelFor(difficulty), gender: CHARACTERS[character].gender },
    profile,
    objections,
    goal: goalFor(profile.goodOutcome, input.playbook),
    difficulty,
    hidden: { character: surprise || !chosenCharacter, objections: surprise || objections.mode === "autopilot" },
    company,
    topic,
    products,
    language: input.language,
  };
}

/** The buyer's starting stance for this recipe (the character's, moved one step by the difficulty). */
export const recipeStart = (r: Pick<PracticeRecipe, "character" | "difficulty">) => startStance(CHARACTERS[r.character.id].start, r.difficulty);

/** The buyer's name. */
export const recipeName = (r: Pick<PracticeRecipe, "character">) => CHARACTERS[r.character.id].name;

/** The buyer's gender: the snapshot's (sessions since 1 Dec 2026), else the character's. */
export const recipeGender = (r: Pick<PracticeRecipe, "character">): CharacterGender =>
  isCharacterGender(r.character.gender) ? r.character.gender : CHARACTERS[r.character.id].gender;
