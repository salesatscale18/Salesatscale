/**
 * Speaker roles of a call (owner request, 15 Dec 2026): which side each speaker label of a transcript is on, so the
 * analysis can tell the seller's own arguments from what one customer said. Each distinct label maps to rep, buyer or
 * unknown, with who decided it:
 * - seller: the seller chose it on the call's page (or chose the rep of a recording). Always wins; never overwritten.
 * - label:  the label itself says it ("Rep", "Customer", "נציג", "לקוח", or the call's rep name). Decided by code.
 * - model:  the small model's answer at analysis time (lib/pipeline/speaker-roles.ts), for the transcript text it read.
 * - guess:  a recording's old default (two speakers, the first one is the rep: recording.ts defaultRep).
 * In that order: a model answer replaces a guess, and anything replaces nothing.
 *
 * Where it is kept: `sources.origin.speakerRoles` (origin is jsonb: no column, no migration). Only what code cannot
 * work out again is stored: the seller's choices and the model's answers, with the key of the transcript the model
 * read (`modelKey`). The label and guess roles are worked out again on every read, so the word lists below apply to
 * every call at once. The stored transcript text is never rewritten by a model answer: the mapping is applied when the
 * analysis builds its corpus (corpusHeadings).
 *
 * Pure apart from setSpeakerRole (one account's call, by id).
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db/types";
import { sources, type Source, type SourceOrigin } from "@/db/schema";
import { speakerName, type RecordingInfo } from "./recording";
import { getSource, listSections } from "./service";
import { sha256 } from "./text";

export type SpeakerSide = "rep" | "buyer" | "unknown";
export type SpeakerRoleBy = "label" | "model" | "seller" | "guess";
export type SpeakerRole = { side: SpeakerSide; by: SpeakerRoleBy };
export const SPEAKER_SIDES: readonly SpeakerSide[] = ["rep", "buyer", "unknown"];

/** What `origin.speakerRoles` keeps: the stored decisions by label (seller and model only) and the transcript the model read. */
export type StoredSpeakerRoles = {
  labels: Record<string, { side: SpeakerSide; by: "seller" | "model" }>;
  /** transcriptKey of the text the model answered about; its answers count only while the text is the same. */
  modelKey?: string;
  modelAt?: string;
  /** The seller chose a recording's rep (setRepSpeaker): its "Rep" / "Buyer" labels are no guess. */
  repChosen?: true;
};

/** A call's origin with its speaker roles (and its recording, when it has one). */
export type OriginWithRoles = SourceOrigin & { speakerRoles?: StoredSpeakerRoles; recording?: RecordingInfo };

export const storedRolesOf = (origin: SourceOrigin | null | undefined): StoredSpeakerRoles | null => {
  const r = (origin as OriginWithRoles | null | undefined)?.speakerRoles;
  return r && typeof r === "object" && r.labels && typeof r.labels === "object" ? r : null;
};

// ---------------------------------------------------------------------------
// Labels that say the side (code)
// ---------------------------------------------------------------------------

/**
 * Labels that name the side, compared after normalizeLabel (lower case, single spaces, no trailing punctuation or
 * number: "Customer 2:" is "customer"). English (the words transcript.ts already maps to Rep / Buyer, plus a few) and
 * Hebrew (masculine and feminine). Other languages: the model decides, or the seller.
 */
export const REP_LABELS: readonly string[] = [
  "rep", "sales rep", "seller", "sales", "agent", "salesperson", "representative",
  "נציג", "נציגה", "נציג מכירות", "נציגת מכירות", "מוכר", "מוכרת", "איש מכירות", "אשת מכירות", "סוכן", "סוכנת", "סוכן מכירות", "סוכנת מכירות",
];
export const BUYER_LABELS: readonly string[] = [
  "buyer", "customer", "client", "prospect", "lead",
  "לקוח", "לקוחה", "לקוח פוטנציאלי", "לקוחה פוטנציאלית", "קונה", "רוכש", "רוכשת",
];

/** A label for comparing: lower case, single spaces, without trailing punctuation or a trailing number. */
export function normalizeLabel(label: string): string {
  return label.toLocaleLowerCase("en").replace(/\s+/g, " ").trim()
    .replace(/[\s.:;,!?'"()[\]-]+$/u, "")
    .replace(/\s*#?\d+$/u, "")
    .trim();
}

/** The side a label names by itself, or the call's rep name (case and spacing ignored); null when it does not say. */
export function labelSide(label: string, repName?: string | null): "rep" | "buyer" | null {
  const n = normalizeLabel(label);
  if (!n) return null;
  if (REP_LABELS.includes(n)) return "rep";
  if (BUYER_LABELS.includes(n)) return "buyer";
  const rep = (repName ?? "").toLocaleLowerCase("en").replace(/\s+/g, " ").trim();
  if (rep && label.toLocaleLowerCase("en").replace(/\s+/g, " ").trim() === rep) return "rep";
  return null;
}

// ---------------------------------------------------------------------------
// A call's labels and roles
// ---------------------------------------------------------------------------

type Turn = { heading: string | null; text: string };

const labelOf = (heading: string | null) => (heading ?? "").trim();

/** The distinct speaker labels of a transcript, in the order they first speak. */
export function speakerLabels(sections: readonly Turn[]): string[] {
  const seen = new Set<string>();
  for (const s of sections) {
    const l = labelOf(s.heading);
    if (l) seen.add(l);
  }
  return [...seen];
}

/** A key of the transcript as the model would read it (labels and text): a model answer counts while it is the same. */
export function transcriptKey(sections: readonly Turn[]): string {
  return sha256(sections.map((s) => `${labelOf(s.heading)}\u0000${s.text}`).join("\n"));
}

/**
 * Whether a recording's "Rep" / "Buyer" labels are only the old default guess. A rep the seller chose is recorded as
 * a seller role (setRepSpeaker). Recordings from before that cannot tell a chosen rep from the default: two speakers
 * with the first one as rep count as the guess, any other rep as the seller's choice.
 */
export function recordingRepIsGuess(rec: RecordingInfo | null | undefined, stored: StoredSpeakerRoles | null): boolean {
  if (!rec || rec.state !== "ready" || rec.speakers !== 2 || rec.rep !== 0) return false;
  return stored?.repChosen !== true;
}

export type CallRolesInput = {
  sections: readonly Turn[];
  origin: SourceOrigin | null | undefined;
};

export type CallRoles = {
  labels: string[];
  /** Each label's role; null: nobody decided yet. */
  roles: Record<string, SpeakerRole | null>;
  key: string;
  /** The label the model reads for each label (a guessed "Rep" / "Buyer" of a recording reads as its speaker number). */
  askAs: Record<string, string>;
};

/** Every label's role, in the order of the file comment. */
export function callRoles(input: CallRolesInput): CallRoles {
  const origin = (input.origin ?? {}) as OriginWithRoles;
  const stored = storedRolesOf(origin);
  const rec = origin.recording ?? null;
  const labels = speakerLabels(input.sections);
  const key = transcriptKey(input.sections);
  const guess = recordingRepIsGuess(rec, stored);
  const recLabels = rec && rec.state === "ready" && rec.rep !== null && rec.rep !== undefined && (rec.speakers ?? 0) > 0;
  const roles: Record<string, SpeakerRole | null> = {};
  const askAs: Record<string, string> = {};
  for (const label of labels) {
    askAs[label] = label;
    const own = stored?.labels[label];
    if (own?.by === "seller" && SPEAKER_SIDES.includes(own.side)) { roles[label] = { side: own.side, by: "seller" }; continue; }
    // A recording's "Rep" / "Buyer" come from its rep setting (recording.ts speakerName), not from the words said.
    const fromRecording = recLabels && (label === "Rep" || (label === "Buyer" && rec!.speakers === 2));
    let guessed: SpeakerRole | null = null;
    if (fromRecording && !guess) { roles[label] = { side: label === "Rep" ? "rep" : "buyer", by: "seller" }; continue; }
    if (fromRecording && guess) {
      guessed = { side: label === "Rep" ? "rep" : "buyer", by: "guess" };
      askAs[label] = `Speaker ${label === "Rep" ? rec!.rep! + 1 : 2 - rec!.rep!}`;
    } else {
      const side = labelSide(label, origin.rep);
      if (side) { roles[label] = { side, by: "label" }; continue; }
    }
    const model = stored?.modelKey === key ? stored.labels[label] : undefined;
    if (model?.by === "model" && SPEAKER_SIDES.includes(model.side)) { roles[label] = { side: model.side, by: "model" }; continue; }
    roles[label] = guessed;
  }
  return { labels, roles, key, askAs };
}

/**
 * Whether the analysis asks the model about this call: it has labels, one of them has no role or only a guess, and the
 * model has not answered about this exact transcript yet (an unchanged call is never asked twice).
 */
export function needsModel(r: CallRoles, origin: SourceOrigin | null | undefined): boolean {
  if (!r.labels.length) return false;
  if (!r.labels.some((l) => r.roles[l] === null || r.roles[l]?.by === "guess")) return false;
  return storedRolesOf(origin)?.modelKey !== r.key;
}

/** Whether the analysis can use this call's turns as the seller's own words: false with no labels, or a label of unknown side. */
export function rolesComplete(r: CallRoles): boolean {
  return r.labels.length > 0 && r.labels.every((l) => r.roles[l] && r.roles[l]!.side !== "unknown");
}

const GENERATED = /^(rep|buyer)(\s+\d+)?$/i;

/**
 * The section heading the analysis reads for each label: "Rep" for a rep speaker and "Buyer" for a buyer; with more
 * than one, "Rep", "Rep 2", "Buyer", "Buyer 2" in the order they first speak. A label of unknown side keeps its own
 * text, unless that text would read as a rep or buyer heading (a guessed recording label, or one the seller marked
 * "not sure"): then it reads as its speaker number.
 */
export function corpusHeadings(r: CallRoles): Record<string, string> {
  const out: Record<string, string> = {};
  let reps = 0;
  let buyers = 0;
  r.labels.forEach((label, i) => {
    const side = r.roles[label]?.side ?? "unknown";
    if (side === "rep") out[label] = ++reps === 1 ? "Rep" : `Rep ${reps}`;
    else if (side === "buyer") out[label] = ++buyers === 1 ? "Buyer" : `Buyer ${buyers}`;
    else if (GENERATED.test(label)) out[label] = r.askAs[label] !== label ? r.askAs[label] : `Speaker ${i + 1}`;
    else out[label] = label;
  });
  return out;
}

/**
 * The side the transcript shows after a line's label on the call's page ("Speaker 2 · Buyer"): the label's role as
 * the analysis reads it (callRoles), only when it is rep or buyer, and not when the label already says that side by
 * itself ("Rep" decided as rep shows just "Rep"; "Customer" as buyer just "Customer"). Null: the label alone (also
 * for undecided and "Not sure").
 */
export function transcriptSide(label: string | null | undefined, r: CallRoles): "rep" | "buyer" | null {
  const l = labelOf(label ?? null);
  const side = l ? r.roles[l]?.side : undefined;
  if (side !== "rep" && side !== "buyer") return null;
  return labelSide(l) === side ? null : side;
}

/** The sections with the headings the analysis reads (corpusHeadings); text and everything else unchanged. */
export function withRoleHeadings<T extends Turn>(sections: readonly T[], r: CallRoles): T[] {
  const map = corpusHeadings(r);
  return sections.map((s) => {
    const l = labelOf(s.heading);
    return l && map[l] !== undefined && map[l] !== s.heading ? { ...s, heading: map[l] } : s;
  });
}

/**
 * The stored roles after the model answered about the transcript with `key` (pure): its answers replace earlier model
 * answers; the seller's choices stay as they are (a label the seller decided takes no model answer).
 */
export function withModelAnswers(stored: StoredSpeakerRoles | null, key: string, answers: Record<string, SpeakerSide>, at: string): StoredSpeakerRoles {
  const labels: StoredSpeakerRoles["labels"] = {};
  for (const [l, v] of Object.entries(stored?.labels ?? {})) if (v.by === "seller") labels[l] = v;
  for (const [l, side] of Object.entries(answers)) if (!labels[l]) labels[l] = { side, by: "model" };
  return { labels, modelKey: key, modelAt: at, ...(stored?.repChosen ? { repChosen: true as const } : {}) };
}

// ---------------------------------------------------------------------------
// The seller's choice
// ---------------------------------------------------------------------------

const where = (accountId: string, id: string) => and(eq(sources.accountId, accountId), eq(sources.id, id));

/**
 * The seller sets one speaker's side (rep, buyer, or unknown for "not sure") on any call, pasted or recorded. The
 * transcript text is not changed; the analysis reads the new heading. When that changes what the analysis reads, the
 * call counts as changed (text_hash cleared, review again, as setRepSpeaker does), so the next analysis re-reads this
 * call only. Null when not this account's call or the label is not in its transcript.
 */
export async function setSpeakerRole(
  db: Db, accountId: string, sourceId: string, label: string, side: SpeakerSide,
): Promise<{ source: Source; index: number; changed: boolean } | null> {
  if (!SPEAKER_SIDES.includes(side)) return null;
  const src = await getSource(db, accountId, sourceId);
  if (!src || src.kind !== "call") return null;
  const sections = await listSections(db, accountId, sourceId);
  const before = callRoles({ sections, origin: src.origin });
  const index = before.labels.indexOf(label);
  if (index < 0) return null;
  const stored = storedRolesOf(src.origin);
  const next: StoredSpeakerRoles = { ...(stored ?? {}), labels: { ...(stored?.labels ?? {}), [label]: { side, by: "seller" } } };
  const origin = { ...(src.origin as OriginWithRoles), speakerRoles: next };
  const after = callRoles({ sections, origin });
  const changed = JSON.stringify(corpusHeadings(before)) !== JSON.stringify(corpusHeadings(after));
  await db.update(sources).set({
    origin: origin as SourceOrigin,
    ...(changed ? { textHash: null, reviewedAt: null, reviewedByUserId: null } : {}),
  }).where(where(accountId, sourceId));
  return { source: (await getSource(db, accountId, sourceId))!, index, changed };
}

/**
 * The rep a recording's "Who is the rep?" choice would have set for the seller's choice of `side` on `label` in the
 * Speakers panel (it replaced those buttons, 15 Dec 2026), so the panel gives the analysis the same call: a transcribed
 * recording with two or more speakers, a label the recording itself wrote ("Rep", "Buyer", "Speaker N": recording.ts
 * speakerName), and rep, or buyer with two speakers (the other one is then the rep). Null otherwise ("Not sure", a
 * buyer among three or more, a label the seller typed): the choice is stored as a speaker role instead.
 */
export function recordingRepFor(label: string, side: SpeakerSide, rec: RecordingInfo | null | undefined): number | null {
  const n = rec?.state === "ready" ? rec.speakers ?? 0 : 0;
  if (n < 2 || side === "unknown") return null;
  const index = Array.from({ length: n }, (_, i) => speakerName(i, n, rec!.rep)).indexOf(label);
  if (index < 0) return null;
  if (side === "rep") return index;
  return n === 2 ? 1 - index : null;
}

/**
 * The stored roles after the seller chose a recording's rep (setRepSpeaker relabels the transcript): "Rep" (and
 * "Buyer" with two speakers) are the seller's; other labels the seller decided and still present stay; model answers
 * go (the text changed).
 */
export function afterRepChosen(stored: StoredSpeakerRoles | null, labelsNow: readonly string[], speakers: number): StoredSpeakerRoles {
  const labels: StoredSpeakerRoles["labels"] = {};
  for (const [l, v] of Object.entries(stored?.labels ?? {})) {
    if (v.by === "seller" && l !== "Rep" && l !== "Buyer" && labelsNow.includes(l)) labels[l] = v;
  }
  labels.Rep = { side: "rep", by: "seller" };
  if (speakers === 2) labels.Buyer = { side: "buyer", by: "seller" };
  return { labels, repChosen: true };
}
