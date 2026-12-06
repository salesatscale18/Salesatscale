/**
 * Call recordings (owner request, 3 Dec 2026): the limits, file types and the
 * pure step from a transcription result to transcript text that
 * parseTranscript reads (so a recording's transcript is masked and stored
 * exactly like a typed one). No I/O here; lib/sources/recording-service.ts
 * does the upload, the store and the model call.
 *
 * Limits (documented in the upload form and in docs):
 * - RECORDING_MAX_BYTES: 100 MB. The file goes from the browser straight to
 *   Vercel Blob (client upload), never through a function body; the server then
 *   reads it once and sends it to the AI Gateway as base64 JSON (about 133 MB),
 *   so it must fit in a function's memory.
 * - RECORDING_MAX_SECONDS: 90 minutes. Checked in the browser from the file's
 *   own length (media metadata) before the upload, and on the server against
 *   the length the browser reported. One model call per recording: no chunking
 *   (cutting compressed audio needs decoding, which the app cannot do); the
 *   model's own limits are far above these.
 */
import { formatClock } from "./text";

export const RECORDING_MAX_BYTES = 100 * 1024 * 1024;
export const RECORDING_MAX_SECONDS = 90 * 60;

/** Accepted extensions and the content type each is stored with. */
export const RECORDING_TYPES: Record<string, string> = {
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  webm: "audio/webm",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  mp4: "video/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  mov: "video/quicktime",
};

/** Content types the upload token allows (browsers name the same file differently). */
export const RECORDING_CONTENT_TYPES = [
  ...new Set([
    ...Object.values(RECORDING_TYPES),
    "audio/mp3", "audio/x-m4a", "audio/m4a", "audio/x-wav", "audio/wave", "audio/vnd.wave", "video/webm",
    "audio/opus", "audio/x-aac", "audio/x-flac", "application/ogg", "video/ogg",
  ]),
];

/** The file input's accept list. */
export const RECORDING_ACCEPT = Object.keys(RECORDING_TYPES).map((e) => `.${e}`).join(",");

/** The content type a recording is stored with, from its name; null when the type is not accepted. */
export function recordingContentType(name: string): string | null {
  const ext = name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
  return RECORDING_TYPES[ext] ?? null;
}

/** Recording limits shown and checked in the browser (the server checks them again). `blockedReason`: uploads are off here (Preview, no store). */
export type RecordingLimits = { accept: string; maxBytes: number; maxSeconds: number; usdPerSecond: number | null; blockedReason: string | null };

/** Where a recording is in its life: shown on the source page. */
export type RecordingState = "uploading" | "transcribing" | "ready" | "failed";

/** What a call's origin keeps about its recording (origin is jsonb: no column). */
export type RecordingInfo = {
  state: RecordingState;
  fileName: string;
  contentType: string;
  size: number;
  /** Length the browser read from the file before the upload (seconds), if it could. */
  declaredSec?: number;
  /** Why the last try failed, in plain words. */
  error?: string;
  /** The model that transcribed it, the audio length it billed and the estimated cost (USD micros). */
  model?: string;
  audioSec?: number;
  costMicros?: number;
  transcribedAt?: string;
  /** Number of speakers the model told apart (0: no speaker labels). */
  speakers?: number;
  /** Which speaker (0-based, in order of first words) is the rep; null/absent: not set. */
  rep?: number | null;
  /** The speaker index of each transcript line, in order (null: no label), so the rep can be changed later. */
  lineSpeakers?: (number | null)[];
};

/** A word or segment from a transcription result, with its speaker when the model gave one. */
export type TimedText = { text: string; start: number; end: number; speaker?: string | null };

/** What a transcriber returns (the AI SDK's transcribe() result, plus the raw response body). */
export type TranscriptionOutput = {
  text: string;
  segments: { text: string; startSecond: number; endSecond: number }[];
  words?: { text: string; startSecond: number; endSecond: number }[];
  language?: string;
  durationInSeconds?: number;
  /** The provider response body and metadata, searched for speaker labels. */
  raw?: unknown;
};

const SPEAKER_KEYS = ["speaker", "speaker_id", "speakerId", "speaker_label", "speakerLabel"] as const;

function asTimed(o: Record<string, unknown>): TimedText | null {
  const text = typeof o.text === "string" ? o.text : typeof o.word === "string" ? o.word : null;
  const start = [o.startSecond, o.start, o.start_time, o.startTime].find((v) => typeof v === "number") as number | undefined;
  const end = [o.endSecond, o.end, o.end_time, o.endTime].find((v) => typeof v === "number") as number | undefined;
  if (text === null || start === undefined) return null;
  if (o.type === "spacing" && !text.trim()) return { text, start, end: end ?? start, speaker: null };
  const sp = SPEAKER_KEYS.map((k) => o[k]).find((v) => typeof v === "string" || typeof v === "number");
  return { text, start, end: end ?? start, speaker: sp === undefined ? null : String(sp) };
}

/**
 * Words (or segments) with speaker labels found anywhere in the raw response
 * (at most 5 levels deep): the first array whose items carry a speaker. The
 * AI SDK's own result drops unknown fields, so speakers can only come from here.
 */
export function speakerWords(raw: unknown, depth = 0): TimedText[] | null {
  if (!raw || typeof raw !== "object" || depth > 5) return null;
  if (Array.isArray(raw)) {
    const items = raw.filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x));
    if (items.length && items.some((x) => SPEAKER_KEYS.some((k) => x[k] !== undefined && x[k] !== null))) {
      const out = items.map(asTimed).filter((x): x is TimedText => x !== null);
      if (out.length) return out;
    }
    for (const x of raw) {
      const found = speakerWords(x, depth + 1);
      if (found) return found;
    }
    return null;
  }
  for (const v of Object.values(raw as Record<string, unknown>)) {
    const found = speakerWords(v, depth + 1);
    if (found) return found;
  }
  return null;
}

/** "Rep" / "Buyer" when the rep is known in a two-speaker call; otherwise "Speaker N" (and "Rep" for the rep). */
export function speakerName(index: number, count: number, rep: number | null | undefined): string {
  if (rep !== null && rep !== undefined && rep >= 0 && rep < count) {
    if (index === rep) return "Rep";
    if (count === 2) return "Buyer";
  }
  return `Speaker ${index + 1}`;
}

/** A turn of the transcript: start time, speaker index (null: none) and text. */
export type Turn = { at: number; speaker: number | null; text: string };

/** Longest turn before it is split (characters), so a locator still points near the moment. */
const TURN_MAX_CHARS = 600;
/** A turn without speakers is cut after this long (seconds). */
const UNLABELLED_TURN_SEC = 30;

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** Joins word tokens: tokens that carry their own spaces are concatenated, others joined with a space. */
function joinWords(words: TimedText[]): string {
  const spaced = words.some((w) => /\s/.test(w.text));
  return squash(spaced ? words.map((w) => w.text).join("") : words.map((w) => w.text).join(" "));
}

/**
 * The transcript as turns. With speaker labels: a new turn at every change
 * of speaker (speakers numbered in the order they first speak). Without: the
 * model's segments, or the words in 30-second parts, or the plain text.
 */
export function turnsFrom(out: TranscriptionOutput): { turns: Turn[]; speakers: number } {
  const labelled = speakerWords(out.raw);
  if (labelled && labelled.some((w) => w.speaker !== null && w.text.trim())) {
    const ids = new Map<string, number>();
    const turns: Turn[] = [];
    let words: TimedText[] = [];
    let cur: number | null = null;
    let chars = 0;
    const flush = () => {
      const text = joinWords(words);
      if (text) turns.push({ at: words.find((w) => w.text.trim())?.start ?? words[0].start, speaker: cur, text });
      words = [];
      chars = 0;
    };
    for (const w of labelled) {
      const key = w.speaker;
      if (key === null || key === undefined || !w.text.trim()) { if (words.length) { words.push(w); chars += w.text.length; } continue; }
      if (!ids.has(key)) ids.set(key, ids.size);
      const sp = ids.get(key)!;
      const long = chars > TURN_MAX_CHARS && /[.!?…]$/.test([...words].reverse().find((x) => x.text.trim())?.text.trim() ?? "");
      if (words.length && (sp !== cur || long)) flush();
      cur = sp;
      words.push(w);
      chars += w.text.length;
    }
    if (words.length) flush();
    return { turns, speakers: ids.size };
  }
  const segs = out.segments.filter((s) => s.text.trim());
  if (segs.length) return { turns: segs.map((s) => ({ at: s.startSecond, speaker: null, text: squash(s.text) })), speakers: 0 };
  const words = (out.words ?? []).filter((w) => w.text.trim());
  if (words.length) {
    const turns: Turn[] = [];
    let part: TimedText[] = [];
    for (const w of words) {
      const t: TimedText = { text: w.text, start: w.startSecond, end: w.endSecond };
      if (part.length && t.start - part[0].start >= UNLABELLED_TURN_SEC) { turns.push({ at: part[0].start, speaker: null, text: joinWords(part) }); part = []; }
      part.push(t);
    }
    if (part.length) turns.push({ at: part[0].start, speaker: null, text: joinWords(part) });
    return { turns, speakers: 0 };
  }
  return { turns: [], speakers: 0 };
}

/**
 * Turns as transcript text, one line per turn ("00:04 Rep: …", "00:04 …"),
 * the form parseTranscript reads. Plain text (no times at all) is returned as is.
 */
export function turnsToText(turns: Turn[], speakers: number, rep: number | null | undefined, plain = ""): string {
  if (!turns.length) return plain.trim();
  return turns.map((t) => `${formatClock(t.at)} ${t.speaker === null ? "" : `${speakerName(t.speaker, speakers, rep)}: `}${t.text}`).join("\n");
}

/** The rep guess when the model told two speakers apart: the one who speaks first (the rep usually opens the call). */
export function defaultRep(speakers: number): number | null {
  return speakers === 2 ? 0 : null;
}

/** "about $0.05 for 12 minutes": the estimate before transcribing. */
export function estimateText(usdPerSecond: number | null, seconds: number | null | undefined): { usd: string; minutes: number } | null {
  if (usdPerSecond === null || !seconds || seconds <= 0) return null;
  const usd = usdPerSecond * seconds;
  return { usd: usd < 0.01 ? "<$0.01" : `$${usd.toFixed(2)}`, minutes: Math.max(1, Math.round(seconds / 60)) };
}
