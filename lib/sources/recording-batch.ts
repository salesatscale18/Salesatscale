/**
 * Several call recordings in one go (owner request, 6 Dec 2026): each file
 * becomes its own call source, through the single-recording path unchanged
 * (startCallRecording → upload → finishCallRecording, per file). Pure helpers
 * shared by the "Add a call" form and the tests: the name and date each file
 * gets, the per-file checks, and the sequential runner.
 */
import { t } from "@/lib/i18n";
import { recordingContentType } from "./recording-types";

/** At most this many recordings per batch. */
export const BATCH_MAX_FILES = 20;
/** Longest call name (the same as a typed one). */
const NAME_MAX = 200;

const stemOf = (fileName: string) => (fileName.split(/[\\/]/).pop() ?? "").replace(/\.[a-z0-9]{1,5}$/i, "");

/** A time right after a date ("_14-30-12", " 14.30", "T1430", "143012"): removed from the name with the date. */
const TIME_AFTER = /^(?:[\s_.T@-]?\d{1,2}[-_.:h]?\d{2}(?:[-_.:]?\d{2})?)(?!\d)/;
/**
 * Phone-like digit runs: 7 or more digits, an optional leading +, single
 * separators (space, dot, dash, underscore) or brackets between them
 * ("050-123-4567", "+972 50 123 4567", "(03) 555 1234"). Never put in a name
 * automatically: transcripts are masked, titles are not.
 */
const PHONE = /\+?\(?\d(?:[\s._-]?\(?\)?[\s._-]?\d){6,}/g;
/** Separators left dangling at the ends of a name once parts are removed. */
const DANGLING = /^[\s_.,;:@#+\-–—()]+|[\s_.,;:@#+\-–—(]+$/g;

/**
 * A call's name from its file name: no folder or extension; without the date
 * (and the time right after it) read as the call date, and without phone
 * numbers; "_" and "-" as spaces, trimmed, at most 200 characters. Empty when
 * nothing is left (batchMeta then uses "Call <date>").
 */
export function batchName(fileName: string): string {
  let stem = stemOf(fileName);
  const date = findDate(stem);
  if (date) {
    const rest = stem.slice(date.end);
    const time = rest.match(TIME_AFTER)?.[0] ?? "";
    stem = `${stem.slice(0, date.start)} ${rest.slice(time.length)}`;
  }
  stem = stem.replace(PHONE, " ");
  return stem.replace(/[_-]+/g, " ").replace(/\s+/g, " ").replace(DANGLING, "").replace(/\s+/g, " ").trim().slice(0, NAME_MAX).trim();
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "YYYY-MM-DD" when the parts make a real calendar date between 2000 and 2099, else null. */
function isoDate(y: number, m: number, d: number): string | null {
  if (y < 2000 || y > 2099 || m < 1 || m > 12 || d < 1) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

/**
 * The call date in a file name, as call recorders write it (a time after it
 * is allowed and ignored), tried in this order:
 * 1. year first: 2026-12-05, 2026_12_05, 2026.12.05 (also "2026-12-05 14-30-12");
 * 2. eight digits, year first: 20261205 (also "20261205_143012", "20261205143012");
 * 3. day first, four-digit year: 05-12-2026, 05.12.2026, 05_12_2026;
 * 4. day first, two-digit year (20xx): 05-12-26, 05.12.26, 05_12_26.
 * Day first for ambiguous forms (05-12-2026 is 5 December), as in Israel and
 * most of the world. A digit run longer than the pattern (a phone number) is
 * not read as a date. Null when there is none.
 */
export function dateFromFileName(fileName: string): string | null {
  return findDate(stemOf(fileName))?.iso ?? null;
}

/** The first date in a file name's stem, with where it is. */
function findDate(base: string): { iso: string; start: number; end: number } | null {
  const sep = "[-_.]";
  const tries: [RegExp, (m: RegExpMatchArray) => string | null][] = [
    [new RegExp(`(?<!\\d)(\\d{4})${sep}(\\d{1,2})${sep}(\\d{1,2})(?!\\d)`), (m) => isoDate(+m[1], +m[2], +m[3])],
    [/(?<!\d)(20\d{2})(\d{2})(\d{2})(?=$|\D|\d{4}(?:\d{2})?(?!\d))/, (m) => isoDate(+m[1], +m[2], +m[3])],
    [new RegExp(`(?<!\\d)(\\d{1,2})${sep}(\\d{1,2})${sep}(\\d{4})(?!\\d)`), (m) => isoDate(+m[3], +m[2], +m[1])],
    [new RegExp(`(?<!\\d)(\\d{1,2})${sep}(\\d{1,2})${sep}(\\d{2})(?!\\d)`), (m) => isoDate(2000 + +m[3], +m[2], +m[1])],
  ];
  for (const [re, read] of tries) {
    for (const m of base.matchAll(new RegExp(re.source, "g"))) {
      const iso = read(m);
      if (iso) return { iso, start: m.index ?? 0, end: (m.index ?? 0) + m[0].length };
    }
  }
  return null;
}

/** "YYYY-MM-DD" of a timestamp in the browser's own time zone. */
export function localIsoDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * The name and date a chosen file starts with; `dateFrom` "file": no date in
 * the name, so the file's own date (shown as such). A name with nothing left
 * becomes "Call <date>", the single flow's default for a call without a file
 * name (its other default, the full file name, could carry a phone number).
 */
export function batchMeta(file: { name: string; lastModified: number }): { name: string; date: string; dateFrom: "name" | "file" } {
  const fromName = dateFromFileName(file.name);
  const date = fromName ?? localIsoDate(file.lastModified);
  return { name: batchName(file.name) || `Call ${date}`, date, dateFrom: fromName ? "name" : "file" };
}

/** Why one file cannot be uploaded (shown on its row), or null. `seconds`: its length if known. */
export function batchFileProblem(
  file: { name: string; size: number }, seconds: number | null, limits: { maxBytes: number; maxSeconds: number }, unreadable = false,
): string | null {
  if (!recordingContentType(file.name)) return t("sources.rec.row_type");
  if (unreadable) return t("sources.rec.row_not_amr");
  if (!(file.size > 0)) return t("sources.rec.row_empty");
  if (file.size > limits.maxBytes) return t("sources.rec.row_too_big");
  if (seconds && seconds > limits.maxSeconds) return t("sources.rec.row_too_long");
  return null;
}

/**
 * The batch's counts: `toSend`, valid rows not added yet (the "Add {n} calls"
 * button); `flagged`, rows with a problem (never sent, never blocking the rest).
 */
export function batchCounts(rows: { problem: string | null; status: BatchRowState }[]): { toSend: number; flagged: number } {
  return {
    toSend: rows.filter((r) => !r.problem && r.status.state !== "done").length,
    flagged: rows.filter((r) => r.problem).length,
  };
}

/** "3 files can't be added" (one: "1 file can't be added"); null when none is flagged. */
export function flaggedLine(flagged: number): string | null {
  if (flagged <= 0) return null;
  return flagged === 1 ? t("sources.rec.cant_add_one") : t("sources.rec.cant_add", { n: flagged });
}

/** Splits a pick into the files listed (at most BATCH_MAX_FILES) and how many were left out. */
export function capBatch<T>(files: T[]): { files: T[]; dropped: number } {
  return { files: files.slice(0, BATCH_MAX_FILES), dropped: Math.max(0, files.length - BATCH_MAX_FILES) };
}

/* ------------------------------------------------------------------------- */
/* The runner                                                                */
/* ------------------------------------------------------------------------- */

export type BatchRowState =
  | { state: "waiting" }
  | { state: "uploading"; percent: number }
  | { state: "done"; sourceId: string }
  | { state: "failed"; error: string };

/** One file to upload: its row key, name and date as typed, length if known, and the call made for it by an earlier try (reused). */
export type BatchItem = { key: string; title: string; callDate: string; seconds: number | null; fileName: string; size: number; started?: { sourceId: string; pathname: string } };

export type BatchDeps = {
  /** startCallRecordingAction: `stop` when the setup budget is used up (no later file is tried). */
  start(item: BatchItem): Promise<{ error: string | null; sourceId?: string; pathname?: string; stop?: boolean }>;
  /** Uploads the file to `pathname` (Vercel Blob client upload); throws on failure. */
  upload(item: BatchItem, started: { sourceId: string; pathname: string }, onProgress: (percent: number) => void): Promise<void>;
  /** finishCallRecordingAction. */
  finish(sourceId: string): Promise<{ error: string | null }>;
};

export type BatchResult = { added: number; failed: number; stopped: string | null };

/**
 * Uploads the items one after another. A failure marks that row and the
 * next one goes on; the setup budget running out stops the batch (the rest
 * stay waiting). A row whose call was made but whose upload failed keeps
 * that call (`onStarted`), so trying it again does not make a second one.
 */
export async function runRecordingBatch(
  items: BatchItem[], deps: BatchDeps,
  on: { update(key: string, s: BatchRowState): void; started?(key: string, started: { sourceId: string; pathname: string } | undefined): void },
  failedText: string = t("sources.rec.upload_failed"),
): Promise<BatchResult> {
  let added = 0;
  let failed = 0;
  for (const item of items) {
    on.update(item.key, { state: "uploading", percent: 0 });
    let started = item.started;
    try {
      if (!started) {
        const s = await deps.start(item);
        if (s.stop) {
          on.update(item.key, { state: "waiting" });
          return { added, failed, stopped: s.error ?? failedText };
        }
        if (s.error || !s.sourceId || !s.pathname) { failed++; on.update(item.key, { state: "failed", error: s.error ?? failedText }); continue; }
        started = { sourceId: s.sourceId, pathname: s.pathname };
        on.started?.(item.key, started);
      }
      await deps.upload(item, started, (p) => on.update(item.key, { state: "uploading", percent: Math.round(p) }));
      const f = await deps.finish(started.sourceId);
      if (f.error) {
        // The call is marked failed on the server: a new try makes a new one.
        on.started?.(item.key, undefined);
        failed++;
        on.update(item.key, { state: "failed", error: f.error });
        continue;
      }
      added++;
      on.update(item.key, { state: "done", sourceId: started.sourceId });
    } catch {
      failed++;
      on.update(item.key, { state: "failed", error: failedText });
    }
  }
  return { added, failed, stopped: null };
}
