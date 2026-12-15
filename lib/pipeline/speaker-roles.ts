/**
 * The speaker-roles check at analysis time (owner request, 15 Dec 2026; the roles themselves:
 * lib/sources/speaker-roles.ts). Pure apart from the `ask` callback; unit-tested.
 *
 * A call whose labels still include one with no role or only a guess (and that the model has not answered about for
 * this exact transcript) is asked once, before stage 1 builds its corpus, on the light model ("pipeline_light",
 * thinking disabled: a plain request of lib/pipeline/llm.ts, as the same-meaning check). The user message is
 * SPEAKER_ROLES_QUESTION with the company's name, then an excerpt of the transcript as data (speakerRolesExcerpt).
 * Each call is asked SPEAKER_ROLES_VOTES times; a label's side is the one at least two votes agree on, else unknown.
 * Fewer than two votes answered (errors, timeouts, the deadline): the call failed and keeps the roles it had.
 */
import { pool, withTimeout } from "./same-meaning";
import type { SpeakerSide } from "@/lib/sources/speaker-roles";

/** The model's question (DRAFT wording awaiting the owner's approval, 15 Dec 2026): sent exactly, `{company}` replaced, then the excerpt. */
export const SPEAKER_ROLES_QUESTION = "This is part of a recorded sales call. The selling company is {company}. Each line starts with the speaker's label. For each label, say which side the speaker is on: rep if the speaker works for the selling company, buyer if the speaker is the customer or with the customer, unknown if the lines do not show it. Answer with one line per label: the label, a colon, and one word.";

export const SPEAKER_ROLES_VOTES = 3;
/** The excerpt: whole lines from the start up to this many characters, then whole lines from the end up to the second. */
export const SPEAKER_ROLES_HEAD_CHARS = 6_000;
export const SPEAKER_ROLES_TAIL_CHARS = 2_000;
/** max_tokens of one vote: a short line per label, at most this. */
export const SPEAKER_ROLES_MAX_TOKENS = 300;
export const speakerRolesMaxTokens = (labels: number) => Math.min(SPEAKER_ROLES_MAX_TOKENS, 20 + 16 * Math.max(1, labels));
/** Votes asked at once; one vote's timeout; the whole check's deadline (votes not started by then count as failed). */
export const SPEAKER_ROLES_CONCURRENCY = 6;
export const SPEAKER_ROLES_CALL_TIMEOUT_MS = 20_000;
export const SPEAKER_ROLES_DEADLINE_MS = 90_000;

/** The line between the start and the end of a long transcript (data, not an instruction). */
const GAP = "…";

/**
 * The transcript part the model reads (pure): "Label: text" lines (turns without a label are left out), the first
 * whole lines up to `head` characters, then, when more is left, the last whole lines up to `tail` characters after a
 * "…" line. A first line longer than `head` alone is cut to it.
 */
export function speakerRolesExcerpt(
  turns: readonly { label: string; text: string }[], head = SPEAKER_ROLES_HEAD_CHARS, tail = SPEAKER_ROLES_TAIL_CHARS,
): { text: string; labels: string[] } {
  const lines = turns.filter((x) => x.label.trim()).map((x) => ({ label: x.label.trim(), line: `${x.label.trim()}: ${x.text.replace(/\s+/g, " ").trim()}` }));
  const first: typeof lines = [];
  let used = 0;
  for (const l of lines) {
    if (used + l.line.length + 1 > head) {
      if (!first.length) first.push({ ...l, line: l.line.slice(0, head) });
      break;
    }
    first.push(l);
    used += l.line.length + 1;
  }
  const last: typeof lines = [];
  used = 0;
  for (let i = lines.length - 1; i >= first.length; i--) {
    if (used + lines[i].line.length + 1 > tail) break;
    last.unshift(lines[i]);
    used += lines[i].line.length + 1;
  }
  const gap = first.length + last.length < lines.length;
  const picked = [...first, ...last];
  return {
    text: [...first.map((l) => l.line), ...(gap && last.length ? [GAP] : []), ...last.map((l) => l.line)].join("\n"),
    labels: [...new Set(picked.map((l) => l.label))],
  };
}

/** One vote's user message: the question with the company's name, a blank line, then the excerpt. */
export function speakerRolesPrompt(company: string, excerpt: string): string {
  return `${SPEAKER_ROLES_QUESTION.replace("{company}", () => company.replace(/\s+/g, " ").trim() || "the seller")}\n\n${excerpt}`;
}

const squash = (s: string) => s.toLocaleLowerCase("en").replace(/\s+/g, " ").trim();

/**
 * One vote from a reply (pure, lenient): one "label: word" per line, label compared without case or extra spaces
 * (list marks, quotes and bold marks around it ignored), the word without case or trailing punctuation. Labels not
 * in `labels` are ignored; a label missing from the reply, or with any word other than rep, buyer or unknown, is unknown.
 */
export function parseRolesAnswer(reply: string, labels: readonly string[]): Record<string, SpeakerSide> {
  const byKey = new Map(labels.map((l) => [squash(l), l]));
  const out: Record<string, SpeakerSide> = Object.fromEntries(labels.map((l) => [l, "unknown" as SpeakerSide]));
  const seen = new Set<string>();
  for (const raw of reply.split(/\r?\n/)) {
    const line = raw.replace(/^\s*(?:[-*•>]+|\d+[.)])\s*/u, "");
    const i = line.search(/[:：]/u);
    if (i < 0) continue;
    const label = byKey.get(squash(line.slice(0, i).replace(/^[\s"'`*_]+|[\s"'`*_]+$/gu, "")));
    if (!label || seen.has(label)) continue;
    seen.add(label);
    const word = squash(line.slice(i + 1)).replace(/^[\s"'`*_]+/u, "").match(/^\p{L}+/u)?.[0] ?? "";
    out[label] = word === "rep" || word === "buyer" ? word : "unknown";
  }
  return out;
}

/** A label's side from its votes: the side at least two votes agree on; otherwise unknown. */
export function labelVerdict(votes: readonly SpeakerSide[]): SpeakerSide {
  for (const side of ["rep", "buyer"] as const) if (votes.filter((v) => v === side).length >= 2) return side;
  return "unknown";
}

export type SpeakerRolesCall = { id: string; prompt: string; labels: string[] };
export type SpeakerRolesStats = {
  /** Calls asked about; calls whose answers were kept; calls that failed (fewer than two votes answered). */
  sources: number;
  answered: number;
  failed: number;
  /** Labels decided rep or buyer, and labels left unknown, over the answered calls. */
  decided: number;
  unknown: number;
  /** Model calls made (votes asked, failed ones included). */
  calls: number;
};

export const noSpeakerRolesStats = (): SpeakerRolesStats => ({ sources: 0, answered: 0, failed: 0, decided: 0, unknown: 0, calls: 0 });

/**
 * Asks about every call (SPEAKER_ROLES_VOTES votes each) and returns, per call id, each label's side, or null when
 * the call failed. `ask` sends one vote's user message with its max_tokens and returns the reply (it may throw).
 * Never throws.
 */
export async function checkSpeakerRoles(
  calls: readonly SpeakerRolesCall[], ask: (prompt: string, maxTokens: number) => Promise<string>,
  opts: { votes?: number; concurrency?: number; callTimeoutMs?: number; deadlineMs?: number; now?: () => number } = {},
): Promise<{ results: Map<string, Record<string, SpeakerSide> | null>; stats: SpeakerRolesStats }> {
  const stats = noSpeakerRolesStats();
  const results = new Map<string, Record<string, SpeakerSide> | null>();
  try {
    const votes = opts.votes ?? SPEAKER_ROLES_VOTES;
    const now = opts.now ?? Date.now;
    const deadline = now() + (opts.deadlineMs ?? SPEAKER_ROLES_DEADLINE_MS);
    stats.sources = calls.length;
    const tasks = calls.flatMap((c) => Array.from({ length: votes }, () => async (): Promise<Record<string, SpeakerSide> | null> => {
      if (now() > deadline) return null;
      stats.calls++;
      try {
        const reply = await withTimeout(ask(c.prompt, speakerRolesMaxTokens(c.labels.length)), opts.callTimeoutMs ?? SPEAKER_ROLES_CALL_TIMEOUT_MS, "speaker-roles check");
        return parseRolesAnswer(reply, c.labels);
      } catch {
        return null;
      }
    }));
    const answers = await pool(tasks, opts.concurrency ?? SPEAKER_ROLES_CONCURRENCY);
    calls.forEach((c, i) => {
      const got = answers.slice(i * votes, (i + 1) * votes).filter((x): x is Record<string, SpeakerSide> => x !== null);
      if (got.length < 2) { stats.failed++; results.set(c.id, null); return; }
      const sides: Record<string, SpeakerSide> = {};
      for (const l of c.labels) {
        sides[l] = labelVerdict(got.map((g) => g[l] ?? "unknown"));
        if (sides[l] === "unknown") stats.unknown++; else stats.decided++;
      }
      stats.answered++;
      results.set(c.id, sides);
    });
  } catch {
    for (const c of calls) if (!results.has(c.id)) results.set(c.id, null);
  }
  return { results, stats };
}
