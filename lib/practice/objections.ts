/**
 * The Simulation room's objection catalogue (docs/practice-design.md, section 5): what a practice buyer can raise, and
 * what is really behind it. Two sources:
 *
 * 1. The platform's practice sheets, one per objection play of lib/agent/core/plays.ts (key `play:<play key>`): `says`
 *    (described, never scripted), two or three possible `behind` reasons and `settles`. Model-facing, owner-approved
 *    wording.
 * 2. The company's own objections: every entry of the session version's `playbook.objections` (key `pb:<hash of the
 *    normalised objection text>`): `says` is the objection as written, `settles` the fixed company line, `behind` a
 *    reason from the matching platform sheet (matched by words), else the fixed fallback. A company objection's
 *    must-raise timing is the "all others" line.
 * 3. The company's notes (P2, `practice_objection_notes`, applyObjectionNotes): per entry, of either source, a "what is
 *    usually behind it" note that replaces the reasons, and an on/off switch.
 *
 * At session start (lib/practice/recipe.ts) ONE `behind` is chosen per pool entry with a generator seeded by the
 * session id, and stored in the snapshot, so the judge knows what the salesperson could have found. Pure.
 */
import type { Playbook, PlayKey } from "@/db/schema";
import type { PracticeObjectionEntry } from "./types";

export const PLATFORM_OBJECTION_KEYS = [
  "too_expensive", "existing_solution", "competitor", "proof", "need_to_think", "send_info", "not_now",
  "someone_else_decides", "tried_failed", "complicated", "locked_in",
] as const satisfies readonly PlayKey[];
export type PlatformObjectionKey = (typeof PLATFORM_OBJECTION_KEYS)[number];

export type ObjectionSheet = { says: string; behind: readonly string[]; settles: string };

/** The platform practice sheets (prompt wording). */
export const OBJECTION_SHEETS: Record<PlatformObjectionKey, ObjectionSheet> = {
  too_expensive: {
    says: "you say the price is too high",
    behind: [
      "you are not yet sure the value fits your own situation",
      "the budget is partly someone else's to approve",
      "you are comparing with a cheaper way you use today",
    ],
    settles: "the value is tied to what you said about your situation, or a smaller first step is offered. A discount alone, offered without asking why, does not settle it",
  },
  existing_solution: {
    says: "you say you already have something for this",
    behind: [
      "it mostly works and changing feels like effort",
      "you chose it yourself and do not want to have been wrong",
    ],
    settles: "the salesperson asks what it does not do well for you and shows what would be different, without running it down",
  },
  competitor: {
    says: "you say another supplier offered something similar for less",
    behind: [
      "you want to know what difference would matter for you",
      "you have one specific need the other offer does not clearly cover",
    ],
    settles: "the salesperson asks what matters most in the comparison and shows one relevant difference",
  },
  proof: {
    says: "you doubt it really works",
    behind: [
      "you were promised results before that did not come",
      "you cannot picture it working in a business like yours",
    ],
    settles: "a concrete example or evidence close to your situation, and an honest limit",
  },
  need_to_think: {
    says: "you say you need to think it over",
    behind: [
      "one specific thing is unresolved and you have not said it",
      "you want to avoid deciding on the spot",
    ],
    settles: "the salesperson finds the unresolved thing and agrees a concrete next step with a time",
  },
  send_info: {
    says: "you ask them to just send information",
    behind: [
      "you want to end the conversation politely",
      "you need something to show someone else",
    ],
    settles: "the salesperson asks what the information should answer and agrees what happens after you read it",
  },
  not_now: {
    says: "you say now is not a good time",
    behind: [
      "the timing really is bad for your business this month",
      "you do not see why it cannot wait",
    ],
    settles: "the salesperson asks about the timing with interest and proposes a specific, low-pressure time, or shows what waiting costs you",
  },
  someone_else_decides: {
    says: "you say someone else decides",
    behind: [
      "that person worries about the cost",
      "that person worries about the effort to get started",
    ],
    settles: "the salesperson finds out the other person's concern and agrees a next step that includes them",
  },
  tried_failed: {
    says: "you say you tried something like this and it failed",
    behind: [
      "it was hard to set up and nobody used it",
      "the supplier disappeared after the sale",
    ],
    settles: "the salesperson asks what went wrong, acknowledges it, and shows what would be different this time",
  },
  complicated: {
    says: "you say it sounds complicated or you have no time to set it up",
    behind: [
      "you have nobody to run it",
      "a past rollout cost you more time than promised",
    ],
    settles: "a concrete, small picture of the first steps and who does what",
  },
  locked_in: {
    says: "you say you do not want to be locked in",
    behind: [
      "you were stuck in a contract before",
      "you are not sure you will still need it in a year",
    ],
    settles: "a plain account of the terms and the way out",
  },
};

/** A company objection's `settles` (prompt wording, designer decision 1 Dec 2026): what settles it, with the company's approved answer. */
export const COMPANY_SETTLES_PREFIX = "the salesperson deals with what is behind it and answers along these lines: ";
/** A company objection with no approved answer: what settles it (the prefix's first part). */
export const COMPANY_SETTLES_NO_ANSWER = "the salesperson deals with what is behind it";
/** Most characters of an approved answer the buyer and the judge get. */
export const ANSWER_MAX = 400;

/** An approved answer for the prompt: one line; at most ANSWER_MAX characters, cut at a sentence end (else a word end). */
export function promptAnswer(answer: string): string {
  const one = answer.replace(/\s+/g, " ").trim();
  if (one.length <= ANSWER_MAX) return one;
  const head = one.slice(0, ANSWER_MAX);
  const sentence = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
  if (sentence > 0) return head.slice(0, sentence + 1);
  const word = head.lastIndexOf(" ");
  return `${(word > 0 ? head.slice(0, word) : head).replace(/[\s,;:]+$/u, "")}…`;
}

/** A company objection's `settles`: with its approved answer, as written (trimmed), or without one. */
export const companySettles = (answer: string | null | undefined): string =>
  answer && answer.trim() ? `${COMPANY_SETTLES_PREFIX}${promptAnswer(answer)}` : COMPANY_SETTLES_NO_ANSWER;

/**
 * How a pool entry's `says` opens its line in the buyer prompt and the judge's sheet: a platform sheet's described
 * clause with a capital ("You say the price is too high"); a company objection as the buyer's own words ("You say, in
 * your own words: …", the text as written without a trailing full stop).
 */
export function saysLine(key: string, says: string): string {
  if (isCompanyKey(key)) return `You say, in your own words: ${says.trim().replace(/\.+$/u, "")}`;
  return says.charAt(0).toLocaleUpperCase("en") + says.slice(1);
}
/** A company objection's `behind` when no platform sheet matches it (prompt wording). */
export const COMPANY_BEHIND_FALLBACK = "you are not yet convinced this is worth it for your own situation";

/** The must-raise timing lines (prompt wording). */
export const WHEN_LINES = {
  afterPrice: "once a price or a recommendation has been mentioned",
  early: "early, in your first or second reply",
  decide: "when the salesperson asks you to decide or proposes a next step",
} as const;

export function whenLine(play: PlatformObjectionKey | null): string {
  if (play === "too_expensive" || play === "competitor") return WHEN_LINES.afterPrice;
  if (play === "not_now" || play === "send_info") return WHEN_LINES.early;
  return WHEN_LINES.decide;
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

export const platformKey = (k: PlatformObjectionKey) => `play:${k}`;

/** The play of a `play:<key>` catalogue key, else null. */
export function platformKeyOf(key: string): PlatformObjectionKey | null {
  if (!key.startsWith("play:")) return null;
  const k = key.slice(5);
  return (PLATFORM_OBJECTION_KEYS as readonly string[]).includes(k) ? (k as PlatformObjectionKey) : null;
}

export const isCompanyKey = (key: string) => key.startsWith("pb:");

/** The objection text as the key sees it: case, spacing and trailing punctuation do not matter. */
export const normaliseObjection = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim().replace(/[\s.!?…]+$/u, "");

/** FNV-1a, 32-bit (stable, not for security). */
export function fnv1a(s: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** A company objection's key: `pb:` and 16 hex digits of two FNV-1a hashes of the normalised text (P2 stores notes under it). */
export function companyKey(objection: string): string {
  const n = normaliseObjection(objection);
  return `pb:${fnv1a(n).toString(16).padStart(8, "0")}${fnv1a(n, 0x2f1b3c4d).toString(16).padStart(8, "0")}`;
}

// ---------------------------------------------------------------------------
// The seeded generator
// ---------------------------------------------------------------------------

/** A deterministic generator in [0, 1) from a seed string (mulberry32 over FNV-1a). */
export function seededRandom(seed: string): () => number {
  let a = fnv1a(seed);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const pickOne = <T>(items: readonly T[], rnd: () => number): T => items[Math.min(items.length - 1, Math.floor(rnd() * items.length))];

// ---------------------------------------------------------------------------
// The company's objections matched to a platform sheet (for a fallback `behind`)
// ---------------------------------------------------------------------------

/** Words that point an objection at a platform sheet, English and Hebrew; the first sheet that matches wins. */
const MATCHERS: [PlatformObjectionKey, RegExp][] = [
  ["locked_in", /\b(locked|lock-in|contract|commit(ment)?|tie[ds]? (me|us) (in|down))\b|התחייבות|חוזה/iu],
  ["tried_failed", /\b(tried|failed|didn'?t work|did not work|bad experience|burned)\b|ניסינו|לא עבד/iu],
  ["existing_solution", /\b(already (have|use|work with)|current (system|supplier|provider|tool)|we use)\b|כבר יש|כבר עובדים/iu],
  ["competitor", /\b(competitor|another (supplier|company|offer|vendor)|other (supplier|offer|quote)|cheaper (elsewhere|offer))\b|מתחרה|הצעה אחרת|ספק אחר/iu],
  ["too_expensive", /\b(expensive|price|cost(s|ly)?|budget|afford|discount|cheaper)\b|יקר|מחיר|תקציב|הנחה/iu],
  ["someone_else_decides", /\b(partner|boss|manager|board|wife|husband|decide[sr]?|approv(e|al)|ask (my|our))\b|שותף|מנהל|להתייעץ/iu],
  ["send_info", /\b(send (me|us)|brochure|information|details by (e-?mail|mail))\b|שלח|חומר/iu],
  ["not_now", /\b(not now|later|next (month|year|quarter)|busy|timing|not the right time)\b|לא עכשיו|אחר כך|עסוק/iu],
  ["need_to_think", /\b(think (it )?(over|about)|need (some )?time|sleep on it)\b|לחשוב/iu],
  ["complicated", /\b(complicated|complex|no time|set ?up|setup|learn|hassle)\b|מסובך|אין זמן/iu],
  ["proof", /\b(work|proof|trust|doubt|guarantee|results?|really)\b|עובד|הוכחה|אמון/iu],
];

export function matchPlatformSheet(objection: string): PlatformObjectionKey | null {
  const text = objection.normalize("NFKC");
  return MATCHERS.find(([, re]) => re.test(text))?.[0] ?? null;
}

// ---------------------------------------------------------------------------
// The catalogue
// ---------------------------------------------------------------------------

/** One catalogue entry before a session picks its `behind`. */
export type CatalogueEntry = {
  key: string;
  source: "platform" | "company";
  says: string;
  behind: readonly string[];
  settles: string;
  when: string;
  /** Company entries: the approved answer (the judge's standard already has it; the picker shows it). */
  answer?: string;
};

const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

/**
 * Every catalogue entry a session can draw from: the eleven platform sheets, then the playbook's objections (empty
 * ones left out, a repeated text once). The company's notes and switches are applied on top (applyObjectionNotes).
 */
export function objectionCatalogue(playbook: Pick<Playbook, "objections"> | null | undefined): CatalogueEntry[] {
  const platform: CatalogueEntry[] = PLATFORM_OBJECTION_KEYS.map((k) => ({
    key: platformKey(k), source: "platform", says: OBJECTION_SHEETS[k].says, behind: OBJECTION_SHEETS[k].behind, settles: OBJECTION_SHEETS[k].settles, when: whenLine(k),
  }));
  const seen = new Set<string>();
  const company: CatalogueEntry[] = [];
  for (const o of playbook?.objections ?? []) {
    const says = clean(o.objection);
    if (!says) continue;
    const key = companyKey(says);
    if (seen.has(key)) continue;
    seen.add(key);
    const match = matchPlatformSheet(says);
    company.push({
      key, source: "company", says, behind: match ? OBJECTION_SHEETS[match].behind : [COMPANY_BEHIND_FALLBACK], settles: companySettles(o.answer),
      when: WHEN_LINES.decide, ...(clean(o.answer) ? { answer: clean(o.answer) } : {}),
    });
  }
  return [...platform, ...company];
}

// ---------------------------------------------------------------------------
// The company's notes (P2, practice_objection_notes)
// ---------------------------------------------------------------------------

/** A company's note on one catalogue entry: what is usually behind it (null: none) and whether it is offered for practice. */
export type ObjectionNote = { key: string; behind: string | null; enabled: boolean };

/** Most characters of a company's "what is usually behind it" note (one sentence). */
export const NOTE_BEHIND_MAX = 200;

/**
 * The catalogue with the company's notes applied (design section 5): an entry with a note uses the note as its only
 * `behind` (so the session's generator still draws once per entry and the picks stay in step), and an entry the
 * company switched off is left out. A note never changes a snapshot already stored: this runs at session start only.
 * Should every entry be off (the page never allows it, but the playbook can change under the notes, or a session can
 * start on another version), the switches are ignored rather than leave a session with no catalogue.
 */
export function applyObjectionNotes(catalogue: readonly CatalogueEntry[], notes: ReadonlyMap<string, ObjectionNote> | null | undefined): CatalogueEntry[] {
  if (!notes?.size) return [...catalogue];
  const noted = catalogue.map((e) => {
    const behind = notes.get(e.key)?.behind?.trim();
    return behind ? { ...e, behind: [behind] } : e;
  });
  const enabled = noted.filter((e) => notes.get(e.key)?.enabled !== false);
  return enabled.length ? enabled : noted;
}

/** A catalogue entry resolved for one session: one `behind`, chosen with the session's generator. */
export function resolveEntry(e: CatalogueEntry, rnd: () => number, must: boolean): PracticeObjectionEntry {
  return { key: e.key, says: e.says, behind: pickOne(e.behind, rnd), settles: e.settles, when: e.when, must };
}
