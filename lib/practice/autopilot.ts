/**
 * Smart autopilot and coverage (docs/practice-design.md, section 7): pure functions over a person's scored sessions
 * on this account (the most recent 200), no model call. Deterministic: every random pick uses the generator seeded by
 * the new session's id (lib/practice/objections.ts seededRandom), so tests can pin the result.
 *
 * Version 1 sessions (the five fused buyers) count toward a person's session count and overall average (so toward the
 * difficulty), never toward per-character or per-objection coverage: they had no character or objection pool.
 *
 * The thresholds (60, 75) and weights are first guesses (design, section 15): tune after real use.
 */
import type { PracticeSession } from "@/db/schema";
import type { CharacterId, PracticeDifficulty } from "./types";
import { CHARACTER_IDS, isRecipe, isScorecardV2 } from "./types";
import { isCompanyKey } from "./objections";

/** How many of the person's scored sessions autopilot and coverage read. */
export const HISTORY_LIMIT = 200;
export const WEAK_AVERAGE = 60;
export const HARD_AVERAGE = 75;

/** One scored session as autopilot reads it. `objections`: the concerns raised, each with its 1-5 score. */
export type HistoryItem = {
  version: 1 | 2;
  character: CharacterId | null;
  profile: string | null;
  objections: { key: string; score: number }[];
  /** The must-raise entry of a version 2 session. */
  must: string | null;
  overall: number | null;
};

/** A 1-5 score on the 0-100 scale of the overall score (1 → 0, 5 → 100). */
export const toHundred = (s: number) => Math.round(((s - 1) / 4) * 100);

/** The person's scored sessions, newest first (the caller passes them newest first). */
export function historyOf(rows: readonly Pick<PracticeSession, "persona" | "scorecard" | "status">[]): HistoryItem[] {
  return rows.filter((r) => r.status === "scored" && r.scorecard).map((r) => {
    const card = r.scorecard!;
    if (!isRecipe(r.persona)) return { version: 1 as const, character: null, profile: null, objections: [], must: null, overall: card.overall };
    return {
      version: 2 as const,
      character: r.persona.character.id,
      profile: r.persona.profile.id,
      objections: isScorecardV2(card) ? card.objections.map((o) => ({ key: o.key, score: o.score })) : [],
      must: r.persona.objections.pool.find((p) => p.must)?.key ?? null,
      overall: card.overall,
    };
  });
}

const mean = (xs: readonly number[]): number | null => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/** The weight of one option: 3 never practised, 2 average under 60, else 1; ×0.3 when used in either of the last two sessions. */
export function optionWeight(o: { practised: boolean; average: number | null; recent: boolean }): number {
  const base = !o.practised ? 3 : o.average !== null && o.average < WEAK_AVERAGE ? 2 : 1;
  return o.recent ? base * 0.3 : base;
}

/** A weighted pick (weights > 0), with the session's generator. */
export function weightedPick<T>(options: readonly { value: T; weight: number }[], rnd: () => number): T {
  const total = options.reduce((a, o) => a + o.weight, 0);
  let r = rnd() * total;
  for (const o of options) {
    r -= o.weight;
    if (r < 0) return o.value;
  }
  return options[options.length - 1].value;
}

/** Per-character practice: sessions and the average overall score (version 2 sessions only). */
function characterStats(history: readonly HistoryItem[], id: CharacterId) {
  const mine = history.filter((h) => h.character === id);
  return { practised: mine.length > 0, average: mean(mine.map((h) => h.overall).filter((x): x is number => x !== null)), sessions: mine.length };
}

/** Per-objection practice: times raised and the average of its scores on 0-100 (version 2 sessions only). */
function objectionStats(history: readonly HistoryItem[], key: string) {
  const scores = history.flatMap((h) => h.objections.filter((o) => o.key === key).map((o) => toHundred(o.score)));
  return { practised: scores.length > 0, average: mean(scores), times: scores.length };
}

const recentTwo = (history: readonly HistoryItem[]) => history.slice(0, 2);

export function characterWeights(history: readonly HistoryItem[]): { value: CharacterId; weight: number }[] {
  const recent = recentTwo(history);
  return CHARACTER_IDS.map((id) => ({ value: id, weight: optionWeight({ ...characterStats(history, id), recent: recent.some((h) => h.character === id) }) }));
}

export function pickCharacter(history: readonly HistoryItem[], rnd: () => number): CharacterId {
  return weightedPick(characterWeights(history), rnd);
}

/**
 * The profile: the same weights over the account's active profiles; the generic one only when there are no company
 * profiles, or with weight 1 otherwise. The caller passes the active profiles for the session's language, generic last.
 */
export function profileWeights(profiles: readonly { id: string; generic: boolean }[], history: readonly HistoryItem[]): { value: string; weight: number }[] {
  const company = profiles.filter((p) => !p.generic);
  const recent = recentTwo(history);
  return profiles.map((p) => {
    if (p.generic && company.length) return { value: p.id, weight: 1 };
    const mine = history.filter((h) => h.profile === p.id);
    return { value: p.id, weight: optionWeight({ practised: mine.length > 0, average: mean(mine.map((h) => h.overall).filter((x): x is number => x !== null)), recent: recent.some((h) => h.profile === p.id) }) };
  });
}

export function pickProfile(profiles: readonly { id: string; generic: boolean }[], history: readonly HistoryItem[], rnd: () => number): string {
  return weightedPick(profileWeights(profiles, history), rnd);
}

/** The objection weights over the given catalogue keys; company objections ×1.5 (what this company actually hears). */
export function objectionWeights(keys: readonly string[], history: readonly HistoryItem[]): { value: string; weight: number }[] {
  const recent = recentTwo(history);
  return keys.map((key) => {
    const w = optionWeight({ ...objectionStats(history, key), recent: recent.some((h) => h.must === key || h.objections.some((o) => o.key === key)) });
    return { value: key, weight: isCompanyKey(key) ? w * 1.5 : w };
  });
}

export function pickObjection(keys: readonly string[], history: readonly HistoryItem[], rnd: () => number): string {
  return weightedPick(objectionWeights(keys, history), rnd);
}

/** Easy for the first two sessions; then medium; hard when the last five scored sessions average 75 or more. */
export function autopilotDifficulty(history: readonly HistoryItem[]): PracticeDifficulty {
  if (history.length < 2) return "easy";
  const lastFive = history.slice(0, 5).map((h) => h.overall).filter((x): x is number => x !== null);
  if (history.length >= 5 && lastFive.length === 5 && mean(lastFive)! >= HARD_AVERAGE) return "hard";
  return "medium";
}

/**
 * The coverage strip ("Your practice"): characters and objections practised, with the average of each, and (P2) the
 * customers practised by profile, when the account has company profiles (`profiles` empty otherwise).
 */
export type PracticeCoverage = {
  sessions: number;
  average: number | null;
  characters: { id: CharacterId; sessions: number; average: number | null }[];
  objections: { key: string; times: number; average: number | null }[];
  profiles: { id: string; title: string; sessions: number; average: number | null }[];
};

/** Per-profile practice: sessions and the average overall score (version 2 sessions only). */
function profileStats(history: readonly HistoryItem[], id: string) {
  const mine = history.filter((h) => h.profile === id);
  return { sessions: mine.length, average: mean(mine.map((h) => h.overall).filter((x): x is number => x !== null)) };
}

/** `profiles`: the customers to list (the account's company profiles and the generic one); none: no customer group. */
export function practiceCoverage(
  history: readonly HistoryItem[], objectionKeys: readonly string[], profiles: readonly { id: string; title: string }[] = [],
): PracticeCoverage {
  const round = (x: number | null) => (x === null ? null : Math.round(x));
  return {
    sessions: history.length,
    average: round(mean(history.map((h) => h.overall).filter((x): x is number => x !== null))),
    characters: CHARACTER_IDS.map((id) => {
      const s = characterStats(history, id);
      return { id, sessions: s.sessions, average: round(s.average) };
    }),
    objections: objectionKeys.map((key) => {
      const s = objectionStats(history, key);
      return { key, times: s.times, average: round(s.average) };
    }),
    profiles: profiles.map((p) => {
      const s = profileStats(history, p.id);
      return { id: p.id, title: p.title, sessions: s.sessions, average: round(s.average) };
    }),
  };
}
