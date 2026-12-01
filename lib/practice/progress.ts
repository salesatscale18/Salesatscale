/**
 * The Simulation room's "Your practice" tab and "Past sessions" list (owner-approved, 1 Dec 2026): figures, the score
 * chart, the breakdowns and the autopilot preview, all computed in code from the person's own sessions and scorecards
 * on this account. Pure: the caller loads the rows (lib/practice/progress-data.ts). No model call, no schema change.
 *
 * The level and the autopilot preview read lib/practice/autopilot.ts (its thresholds and its pickers), so what this
 * page says is what smart autopilot does.
 */
import type { PracticeSession } from "@/db/schema";
import { CHARACTERS } from "./characters";
import { snapshotLookId } from "./buyer-look";
import {
  autopilotDifficulty, characterStats, EASY_SESSIONS, HARD_AVERAGE, HARD_SESSIONS, objectionStats, WEAK_AVERAGE,
  type HistoryItem,
} from "./autopilot";
import { againChoice } from "./service";
import { buildRecipe } from "./recipe";
import type { PersonaInput } from "./personas";
import { CHARACTER_IDS, CRITERION_IDS_V2, isRecipe, isScorecardV2, type CharacterId, type PracticeDifficulty, type PracticeOutcome } from "./types";

/** A session as these views read it. */
export type ProgressSession = Pick<PracticeSession, "id" | "conversationId" | "mode" | "status" | "persona" | "personaId" | "scorecard" | "createdAt" | "scoredAt">;
/** A call's voice sessions (seconds and when) and a chat's first and last message, by conversation. */
export type ProgressTimes = {
  calls: ReadonlyMap<string, readonly { sec: number; at: Date }[]>;
  chats: ReadonlyMap<string, { first: Date; last: Date }>;
};

/** A chat session counts at most this long (its first to its last message). */
export const CHAT_CAP_SEC = 30 * 60;
/** Points on the score chart. */
export const CHART_POINTS = 12;

const mean = (xs: readonly number[]): number | null => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const round1 = (x: number) => Math.round(x * 10) / 10;

/** "YYYY-MM-DD" of a moment in a time zone. */
const dayIn = (at: Date, tz: string) => new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: tz }).format(at);

/** The Monday of the week that holds `now`, in the time zone, "YYYY-MM-DD". */
export function weekStartIn(now: Date, tz: string): string {
  const [y, m, d] = dayIn(now, tz).split("-").map(Number);
  const day = new Date(Date.UTC(y, m - 1, d));
  const back = (day.getUTCDay() + 6) % 7;
  day.setUTCDate(day.getUTCDate() - back);
  return day.toISOString().slice(0, 10);
}

/** Seconds a session took: its calls' durations, or its chat from the first to the last message (capped). */
export function sessionSeconds(s: Pick<ProgressSession, "mode" | "conversationId">, times: ProgressTimes): { sec: number; pieces: { sec: number; at: Date }[] } {
  if (s.mode === "voice") {
    const pieces = [...(times.calls.get(s.conversationId) ?? [])].map((p) => ({ sec: Math.max(0, p.sec), at: p.at }));
    return { sec: pieces.reduce((a, p) => a + p.sec, 0), pieces };
  }
  const span = times.chats.get(s.conversationId);
  if (!span) return { sec: 0, pieces: [] };
  const sec = Math.min(CHAT_CAP_SEC, Math.max(0, Math.round((span.last.getTime() - span.first.getTime()) / 1000)));
  return { sec, pieces: [{ sec, at: span.first }] };
}

export type ProgressLevel = { difficulty: PracticeDifficulty; lastFive: number | null; scored: number };

/** The difficulty autopilot gives now, with what the note under it needs. */
export function progressLevel(history: readonly HistoryItem[]): ProgressLevel {
  const five = history.slice(0, HARD_SESSIONS).map((h) => h.overall).filter((x): x is number => x !== null);
  return { difficulty: autopilotDifficulty(history), lastFive: five.length === HARD_SESSIONS ? Math.round(mean(five)!) : null, scored: history.length };
}

/** The level's note: what unlocks the next one (or that it is the top), with the thresholds of autopilot.ts. */
export function levelNote(l: ProgressLevel): { key: "easy" | "easy_one" | "medium_wait" | "medium_avg" | "hard"; vars: Record<string, number> } {
  if (l.difficulty === "easy") return EASY_SESSIONS - l.scored === 1 ? { key: "easy_one", vars: {} } : { key: "easy", vars: { n: EASY_SESSIONS - l.scored } };
  if (l.difficulty === "hard") return { key: "hard", vars: { avg: l.lastFive ?? HARD_AVERAGE, threshold: HARD_AVERAGE } };
  return l.lastFive === null
    ? { key: "medium_wait", vars: { threshold: HARD_AVERAGE, sessions: HARD_SESSIONS } }
    : { key: "medium_avg", vars: { threshold: HARD_AVERAGE, sessions: HARD_SESSIONS, avg: l.lastFive } };
}

export type ScorePoint = { id: string; score: number; at: Date };
export type CharacterRow = { id: CharacterId; average: number | null; sessions: number };
export type ObjectionRow = { key: string; average: number; times: number; found: number };
export type SkillRow = { id: (typeof CRITERION_IDS_V2)[number] | "objections"; average: number; n: number };

export type Progress = {
  started: number; calls: number; chats: number;
  scored: number; average: number | null;
  /** At least six scored sessions: the last five's average and its change against the first five. */
  fives: { last: number; delta: number } | null;
  minutes: number; weekMinutes: number;
  level: ProgressLevel;
  /** The last CHART_POINTS scored sessions with an overall score, oldest first. */
  points: ScorePoint[];
  characters: CharacterRow[];
  /** Objections the person has met, weakest first; `average` of 5. */
  objections: ObjectionRow[];
  /** Catalogue keys not met yet, in catalogue order. */
  notYet: string[];
  /** Criteria averaged (of 5), strongest first. */
  skills: SkillRow[];
};

/**
 * The "Your practice" figures. `sessions`: the person's own sessions on this account (any order); `history`: the same
 * person's scored history as autopilot reads it (lib/practice/service.ts practiceHistory, newest first).
 */
export function practiceProgress(a: { sessions: readonly ProgressSession[]; history: readonly HistoryItem[]; times: ProgressTimes; catalogueKeys: readonly string[]; now: Date; tz: string }): Progress {
  const { sessions, history } = a;
  const scoredRows = sessions.filter((s) => s.status === "scored" && s.scorecard)
    .sort((x, y) => (x.scoredAt ?? x.createdAt).getTime() - (y.scoredAt ?? y.createdAt).getTime());
  const overalls = scoredRows.map((s) => s.scorecard!.overall).filter((x): x is number => x !== null);
  const fives = overalls.length >= 6
    ? (() => { const last = mean(overalls.slice(-5))!; const first = mean(overalls.slice(0, 5))!; return { last: Math.round(last), delta: Math.round(last) - Math.round(first) }; })()
    : null;
  const week = weekStartIn(a.now, a.tz);
  let sec = 0;
  let weekSec = 0;
  for (const s of sessions) {
    const t = sessionSeconds(s, a.times);
    sec += t.sec;
    for (const p of t.pieces) if (dayIn(p.at, a.tz) >= week) weekSec += p.sec;
  }
  const points = scoredRows.filter((s) => s.scorecard!.overall !== null).slice(-CHART_POINTS)
    .map((s) => ({ id: s.id, score: s.scorecard!.overall!, at: s.scoredAt ?? s.createdAt }));
  // By objection: every concern met (version 2 scorecards), its 1-5 scores and how often what was behind it was found.
  const met = new Map<string, { scores: number[]; found: number }>();
  for (const s of scoredRows) {
    if (!isScorecardV2(s.scorecard)) continue;
    for (const o of s.scorecard.objections) {
      const m = met.get(o.key) ?? { scores: [], found: 0 };
      m.scores.push(o.score);
      if (o.foundBehind) m.found += 1;
      met.set(o.key, m);
    }
  }
  const objections = [...met].map(([key, m]) => ({ key, average: round1(mean(m.scores)!), times: m.scores.length, found: m.found }))
    .sort((x, y) => x.average - y.average || y.times - x.times);
  // By skill: each criterion over every scorecard where it applied; the concerns (version 2 mean, version 1 criterion).
  const skillScores = new Map<SkillRow["id"], number[]>();
  const add = (id: SkillRow["id"], v: number | null | undefined) => {
    if (typeof v !== "number" || v < 1) return;
    skillScores.set(id, [...(skillScores.get(id) ?? []), v]);
  };
  for (const s of scoredRows) {
    const card = s.scorecard!;
    if (isScorecardV2(card)) {
      for (const c of card.criteria) add(c.id, c.score);
      add("objections", card.objectionScore);
    } else {
      for (const c of card.criteria) {
        if (c.id === "objection") add("objections", c.score);
        else add(c.id, c.score);
      }
    }
  }
  const skills = [...skillScores].map(([id, xs]) => ({ id, average: round1(mean(xs)!), n: xs.length })).sort((x, y) => y.average - x.average);
  return {
    started: sessions.length,
    calls: sessions.filter((s) => s.mode === "voice").length,
    chats: sessions.filter((s) => s.mode !== "voice").length,
    scored: scoredRows.length,
    average: overalls.length ? Math.round(mean(overalls)!) : null,
    fives,
    minutes: Math.round(sec / 60),
    weekMinutes: Math.round(weekSec / 60),
    level: progressLevel(history),
    points,
    characters: CHARACTER_IDS.map((id) => {
      const st = characterStats(history, id);
      return { id, average: st.average === null ? null : Math.round(st.average), sessions: st.sessions };
    }),
    objections,
    notYet: a.catalogueKeys.filter((k) => !met.has(k)),
    skills,
  };
}

// ---------------------------------------------------------------------------
// What Autopilot picks next
// ---------------------------------------------------------------------------

/** The seed of the preview: stable until the person's next scored session. */
export const previewSeed = (userId: string, history: readonly HistoryItem[]) => `preview:${userId}:${history.length}`;

export type AutopilotPreview = {
  character: CharacterId;
  characterWhy: { key: "never" | "weak" | "again"; vars: Record<string, string | number> };
  objection: string | null;
  objectionWhy: { key: "never" | "weak" | "again"; vars: Record<string, string | number> } | null;
  difficulty: PracticeDifficulty;
  level: ProgressLevel;
};

/**
 * What smart autopilot would pick for this person now: the real picker (lib/practice/recipe.ts buildRecipe with every
 * part on Autopilot, so the same functions in the same order) run with a stable seed, with a reason for each pick.
 * "Start this call" posts exactly these picks as explicit choices, so what is shown is what starts.
 */
export function autopilotPreview(history: readonly HistoryItem[], input: PersonaInput, seed: string): AutopilotPreview {
  const recipe = buildRecipe({ ...input, sessionId: seed, choice: {}, history });
  const character = recipe.character.id;
  const objection = recipe.objections.pool.find((e) => e.must)?.key ?? null;
  const cs = characterStats(history, character);
  const characterWhy = !cs.practised
    ? { key: "never" as const, vars: { gender: CHARACTERS[character].gender } as Record<string, string | number> }
    : { key: cs.average !== null && cs.average < WEAK_AVERAGE ? "weak" as const : "again" as const, vars: { avg: Math.round(cs.average ?? 0), n: cs.sessions } as Record<string, string | number> };
  let objectionWhy: AutopilotPreview["objectionWhy"] = null;
  if (objection) {
    const os = objectionStats(history, objection);
    const raw = mean(history.flatMap((h) => h.objections.filter((o) => o.key === objection).map((o) => o.score)));
    objectionWhy = !os.practised
      ? { key: "never", vars: {} }
      : { key: os.average !== null && os.average < WEAK_AVERAGE ? "weak" : "again", vars: { score: (raw ?? 0).toFixed(1), n: os.times } };
  }
  return { character, characterWhy, objection, objectionWhy, difficulty: recipe.difficulty, level: progressLevel(history) };
}

// ---------------------------------------------------------------------------
// Past sessions
// ---------------------------------------------------------------------------

export const SESSIONS_PAGE = 20;
export type SessionFilters = { character: CharacterId | null; mode: "voice" | "chat" | null; status: "scored" | "open" | null };

/** The list's GET parameters (anything unknown: all). */
export function parseSessionFilters(sp: { character?: string; mode?: string; status?: string }): SessionFilters {
  const c = sp.character ?? "";
  return {
    character: (CHARACTER_IDS as readonly string[]).includes(c) ? (c as CharacterId) : null,
    mode: sp.mode === "voice" || sp.mode === "chat" ? sp.mode : null,
    status: sp.status === "scored" || sp.status === "open" ? sp.status : null,
  };
}

/** How many rows to show: a multiple of the page size, at least one page. */
export function shownCount(raw: string | undefined): number {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(n) && n > SESSIONS_PAGE ? Math.min(1000, Math.ceil(n / SESSIONS_PAGE) * SESSIONS_PAGE) : SESSIONS_PAGE;
}

/** The character a session shows (version 1: its mapped character). */
export const sessionCharacter = (s: Pick<ProgressSession, "persona" | "personaId">): CharacterId => snapshotLookId(s.persona, s.personaId);

export function filterSessions<T extends Pick<ProgressSession, "persona" | "personaId" | "mode" | "status">>(rows: readonly T[], f: SessionFilters): T[] {
  return rows.filter((s) => (!f.character || sessionCharacter(s) === f.character)
    && (!f.mode || (f.mode === "voice" ? s.mode === "voice" : s.mode !== "voice"))
    && (!f.status || (f.status === "scored" ? s.status === "scored" : s.status !== "scored")));
}

/**
 * The objections a session's buyer raised, as catalogue keys with the text they were raised with: a version 2
 * scorecard's items; a version 1 scored session: its buyer's objection (none for the ready buyer); before scoring: none.
 */
export function raisedObjections(s: Pick<ProgressSession, "persona" | "scorecard" | "status">): { key: string; says: string }[] {
  if (s.status !== "scored" || !s.scorecard) return [];
  if (isScorecardV2(s.scorecard) && isRecipe(s.persona)) {
    const pool = s.persona.objections.pool;
    return s.scorecard.objections.map((o) => ({ key: o.key, says: pool.find((p) => p.key === o.key)?.says ?? "" }));
  }
  if (isRecipe(s.persona)) return [];
  const pick = againChoice(s.persona).objections;
  return pick?.mode === "pick" ? pick.keys.map((key) => ({ key, says: "" })) : [];
}

export const sessionOutcome = (s: Pick<ProgressSession, "scorecard" | "status">): PracticeOutcome | null =>
  s.status === "scored" && s.scorecard ? s.scorecard.outcome : null;

