/**
 * Call recordings (owner request, 3 Dec 2026): upload an audio or video
 * recording of a sales call, keep it (private Vercel Blob) as the call
 * source's original file, transcribe it in the background and store the
 * transcript through the same parseTranscript + mask path as a typed one, so
 * it feeds the existing analysis unchanged.
 *
 * Flow (every step takes `accountId` and only touches that account's rows):
 * 1. startCallRecording: consent, type, size and length checks; refuses on
 *    Preview (shared production database, no writes: as lib/sources/blob.ts)
 *    and when the month's setup AI budget is used up. Creates the call source
 *    (status processing, origin.recording.state "uploading") and returns the
 *    blob path the browser uploads to.
 * 2. The browser uploads straight to Vercel Blob (@vercel/blob/client); the
 *    token route calls authorizeRecordingUpload (the same path, type and size).
 * 3. finishCallRecording: the file is there (head) → origin.file, state
 *    "transcribing". The caller then runs transcribeRecording in after().
 * 4. transcribeRecording: setup budget (checked before the call) + platform
 *    budget (budgetGuarded), one model call, the transcript stored, the cost
 *    recorded (audit `source.transcribed`, counted in the account's setup
 *    spend, not its spend cap: lib/ai/usage.ts).
 *    Never throws: a failure is the source's problem with a Retry.
 */
import { and, eq } from "drizzle-orm";
import { del, get, head } from "@vercel/blob";
import type { Db } from "@/db/types";
import { sources, type Source, type SourceOrigin } from "@/db/schema";
import { writeAudit, type Actor } from "@/lib/accounts/audit";
import { transcriptionCostMicros, transcriptionModel, transcriptionUsdPerSecond } from "@/lib/ai/models";
import { AiBudgetError, budgetGuarded, setupBudget, setupBudgetText, TRANSCRIPTION_USAGE_ACTION } from "@/lib/ai/usage";
import { t } from "@/lib/i18n";
import { isUuid } from "@/lib/security/ids";
import { amrInfo, amrTo3gp } from "./amr";
import { blobEnvironment, sourceFilePath, storedFileOf, type OriginWithFile } from "./blob";
import {
  defaultRep, isAmrContentType, recordingContentType, RECORDING_ACCEPT, RECORDING_CONTENT_TYPES, RECORDING_MAX_BYTES, RECORDING_MAX_SECONDS, turnsFrom, turnsToText,
  type RecordingInfo, type RecordingLimits,
} from "./recording";
import { getSource, listSections, NOT_REVIEWED, saveParse, SourceInputError } from "./service";
import { afterRepChosen, recordingRepFor, setSpeakerRole, speakerLabels, storedRolesOf, type SpeakerSide } from "./speaker-roles";
import { parseClock, parseTranscript } from "./transcript";
import type { Transcriber } from "./transcriber";

type Env = Record<string, string | undefined>;

/** A call's origin with its kept file and its recording. */
export type CallOrigin = OriginWithFile & { recording?: RecordingInfo };

export const recordingOf = (origin: SourceOrigin | null | undefined): RecordingInfo | null => (origin as CallOrigin | null | undefined)?.recording ?? null;

/** The private store calls use: head (is the upload there?), a streamed read (play, with a byte range), the bytes, delete. */
export interface RecordingStore {
  head(path: string): Promise<{ size: number; contentType: string } | null>;
  /** The bytes, for the model. */
  bytes(path: string): Promise<Uint8Array | null>;
  /** A streamed read; `range` is the browser's Range header, passed through. */
  stream(path: string, range?: string | null): Promise<{
    body: ReadableStream<Uint8Array>; status: number; headers: { contentType: string | null; contentLength: string | null; contentRange: string | null };
  } | null>;
  del(path: string): Promise<void>;
}

/** The Vercel Blob store for recordings, or null without BLOB_READ_WRITE_TOKEN. */
export function recordingStore(env: Env = process.env): RecordingStore | null {
  const token = env.BLOB_READ_WRITE_TOKEN;
  if (!token) return null;
  return {
    async head(path) {
      try {
        const h = await head(path, { token });
        return { size: h.size, contentType: h.contentType };
      } catch {
        return null;
      }
    },
    async bytes(path) {
      const r = await get(path, { access: "private", token, useCache: false });
      if (!r || r.statusCode !== 200) return null;
      return new Uint8Array(await new Response(r.stream).arrayBuffer());
    },
    async stream(path, range) {
      const r = await get(path, { access: "private", token, ...(range ? { headers: { Range: range } } : {}) });
      if (!r || r.statusCode !== 200) return null;
      const range206 = r.headers.get("content-range");
      return {
        body: r.stream, status: range206 ? 206 : 200,
        headers: { contentType: r.headers.get("content-type"), contentLength: r.headers.get("content-length"), contentRange: range206 },
      };
    },
    async del(path) {
      await del(path, { token });
    },
  };
}

export type RecordingDeps = { store?: RecordingStore | null; env?: Env; now?: Date };
const storeOf = (d: RecordingDeps) => (d.store === undefined ? recordingStore(d.env) : d.store);

const cleanTitle = (s: string, fallback: string) => s.replace(/\s+/g, " ").trim().slice(0, 200) || fallback;
const where = (accountId: string, id: string) => and(eq(sources.accountId, accountId), eq(sources.id, id));

/** "Call 3 Dec 2026"-style default name: the file name, else "Call <date>". */
function defaultName(fileName: string, date: string | undefined, now: Date): string {
  const base = fileName.split(/[\\/]/).pop()?.trim() ?? "";
  return base || `Call ${date ?? now.toISOString().slice(0, 10)}`;
}

export type StartRecordingInput = {
  title: string;
  rep?: string;
  callDate?: string;
  consent: boolean;
  fileName: string;
  size: number;
  /** Length read by the browser, in seconds (0 or missing: unknown). */
  durationSec?: number;
};

/** Plain-words texts of the refusals (also in scratchpad texts.md). */
export const RECORDING_TEXT = {
  consent: "Confirm that you may use this recording or transcript.",
  preview: "Recordings cannot be uploaded on a Preview deployment. Use the live app.",
  noStore: "Recording uploads are not set up yet (no file store).",
  type: (name: string) => `${name}: upload a recording as MP3, M4A, WAV, WEBM, OGG, MP4, AAC, FLAC, MOV, AMR or 3GP.`,
  size: (name: string) => `${name}: the recording is larger than 100 MB.`,
  empty: (name: string) => `${name}: the file is empty.`,
  length: (name: string) => `${name}: the recording is longer than 90 minutes.`,
  notAmr: (name: string) => `${name}: this is not a readable AMR recording.`,
  notUploaded: "The upload did not finish. Delete this call and upload the recording again.",
  failed: "We could not transcribe this recording.",
  budget: "The platform's monthly AI budget is used up. Try again next month or ask the platform team.",
  stopped: "Transcribing stopped before it finished.",
} as const;

/** The setup AI budget (lib/ai/usage.ts) is used up: no upload and no transcription until next month. */
export const setupBudgetRefusal = () => t("sources.rec.setup_budget", { budget: setupBudgetText() });

/** startCallRecording refused because the setup AI budget is used up: a batch stops here instead of trying the next file. */
export class SetupBudgetExceeded extends SourceInputError {}

/** What the "Add call" form needs to know about recordings here: limits, price, and why uploads are off (Preview, no store). */
export function recordingLimits(env: Env = process.env): RecordingLimits {
  return {
    accept: RECORDING_ACCEPT,
    maxBytes: RECORDING_MAX_BYTES,
    maxSeconds: RECORDING_MAX_SECONDS,
    usdPerSecond: transcriptionUsdPerSecond(transcriptionModel(env), env),
    blockedReason: env.VERCEL_ENV === "preview" || !blobEnvironment(env) ? RECORDING_TEXT.preview : !env.BLOB_READ_WRITE_TOKEN ? RECORDING_TEXT.noStore : null,
  };
}

/** Refuses what cannot be uploaded; returns the content type to store. */
function checkRecording(input: Pick<StartRecordingInput, "fileName" | "size" | "durationSec" | "consent">, env: Env, store: RecordingStore | null): string {
  if (!input.consent) throw new SourceInputError(RECORDING_TEXT.consent);
  if (env.VERCEL_ENV === "preview" || !blobEnvironment(env)) throw new SourceInputError(RECORDING_TEXT.preview);
  if (!store) throw new SourceInputError(RECORDING_TEXT.noStore);
  const name = input.fileName.split(/[\\/]/).pop() || "recording";
  const type = recordingContentType(name);
  if (!type) throw new SourceInputError(RECORDING_TEXT.type(name));
  if (!(input.size > 0)) throw new SourceInputError(RECORDING_TEXT.empty(name));
  if (input.size > RECORDING_MAX_BYTES) throw new SourceInputError(RECORDING_TEXT.size(name));
  if ((input.durationSec ?? 0) > RECORDING_MAX_SECONDS) throw new SourceInputError(RECORDING_TEXT.length(name));
  return type;
}

/**
 * Step 1: creates the call source for a recording about to be uploaded and
 * returns the blob path for the browser's upload.
 */
export async function startCallRecording(
  db: Db, actor: Actor, accountId: string, input: StartRecordingInput, deps: RecordingDeps = {},
): Promise<{ source: Source; pathname: string }> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? new Date();
  const contentType = checkRecording(input, env, storeOf(deps));
  if ((await setupBudget(db, accountId, now)).exceeded) throw new SetupBudgetExceeded(setupBudgetRefusal());
  const fileName = (input.fileName.split(/[\\/]/).pop() ?? "recording").slice(0, 200);
  const date = input.callDate && /^\d{4}-\d{2}-\d{2}$/.test(input.callDate) ? input.callDate : undefined;
  const declared = input.durationSec && input.durationSec > 0 ? Math.round(input.durationSec) : undefined;
  const id = crypto.randomUUID();
  const origin: CallOrigin = {
    fileName, mime: contentType, size: input.size,
    rep: input.rep?.trim().slice(0, 100) || undefined,
    callDate: date,
    consentConfirmed: true,
    consentConfirmedAt: now.toISOString(),
    ...(declared ? { durationSec: declared } : {}),
    recording: { state: "uploading", fileName, contentType, size: input.size, ...(declared ? { declaredSec: declared } : {}) },
  };
  await db.insert(sources).values({
    id, accountId, kind: "call", title: cleanTitle(input.title, defaultName(fileName, date, now)), origin: origin as SourceOrigin, status: "processing", createdByUserId: actor.userId,
  });
  return { source: (await getSource(db, accountId, id))!, pathname: sourceFilePath(blobEnvironment(env)!, accountId, id, fileName) };
}

/** The upload token's limits for one call recording (handleUpload onBeforeGenerateToken). */
export type UploadGrant = { allowedContentTypes: string[]; maximumSizeInBytes: number; addRandomSuffix: false; allowOverwrite: true; validUntil: number; tokenPayload: string };

/**
 * Step 2 (the token route): the path must be the one step 1 gave for this
 * account's call, still uploading. Throws SourceInputError otherwise.
 */
export async function authorizeRecordingUpload(
  db: Db, accountId: string, pathname: string, clientPayload: string | null, deps: RecordingDeps = {},
): Promise<UploadGrant> {
  const env = deps.env ?? process.env;
  const envName = blobEnvironment(env);
  if (!envName) throw new SourceInputError(RECORDING_TEXT.preview);
  let sourceId = "";
  try {
    sourceId = String((JSON.parse(clientPayload ?? "{}") as { sourceId?: unknown }).sourceId ?? "");
  } catch {
    // refused below
  }
  const src = isUuid(sourceId) ? await getSource(db, accountId, sourceId) : null;
  const rec = recordingOf(src?.origin);
  if (!src || src.kind !== "call" || !rec || rec.state !== "uploading") throw new SourceInputError("This upload is not expected.");
  if (pathname !== sourceFilePath(envName, accountId, src.id, rec.fileName)) throw new SourceInputError("This upload is not expected.");
  const now = deps.now ?? new Date();
  return {
    allowedContentTypes: RECORDING_CONTENT_TYPES,
    maximumSizeInBytes: RECORDING_MAX_BYTES,
    addRandomSuffix: false,
    allowOverwrite: true,
    validUntil: now.getTime() + 60 * 60 * 1000,
    tokenPayload: JSON.stringify({ accountId, sourceId: src.id }),
  };
}

async function setRecording(db: Db, accountId: string, src: Source, patch: Partial<RecordingInfo>, extra: Partial<Pick<Source, "status" | "problems">> & { file?: OriginWithFile["file"] } = {}) {
  const origin = src.origin as CallOrigin;
  const { file, ...cols } = extra;
  const next: CallOrigin = { ...origin, ...(file ? { file } : {}), recording: { ...origin.recording!, ...patch } };
  if (patch.error === undefined && "error" in patch) delete next.recording!.error;
  await db.update(sources).set({ origin: next as SourceOrigin, ...cols }).where(where(accountId, src.id));
}

async function fail(db: Db, accountId: string, src: Source, message: string, detail?: string) {
  await setRecording(db, accountId, src, { state: "failed", error: detail ? `${message} (${detail})` : message }, {
    status: "failed",
    problems: [{ where: "recording", message, fix: "Use Retry to transcribe it again." }],
  });
}

/**
 * Step 3: the browser says the upload finished. The file must be in the store
 * (and within the size limit: else it is deleted). Returns the source in state
 * "transcribing"; the caller runs transcribeRecording next, in after().
 */
export async function finishCallRecording(db: Db, accountId: string, sourceId: string, deps: RecordingDeps = {}): Promise<Source> {
  const src = await getSource(db, accountId, sourceId);
  const rec = recordingOf(src?.origin);
  if (!src || src.kind !== "call" || !rec) throw new SourceInputError("This call was not found.");
  if (rec.state !== "uploading") return src;
  const env = deps.env ?? process.env;
  const envName = blobEnvironment(env);
  const store = storeOf(deps);
  if (!envName || !store) throw new SourceInputError(RECORDING_TEXT.preview);
  const blobPath = sourceFilePath(envName, accountId, src.id, rec.fileName);
  const found = await store.head(blobPath);
  if (!found) {
    await fail(db, accountId, src, RECORDING_TEXT.notUploaded);
    throw new SourceInputError(RECORDING_TEXT.notUploaded);
  }
  if (found.size > RECORDING_MAX_BYTES) {
    await store.del(blobPath).catch(() => undefined);
    await fail(db, accountId, src, RECORDING_TEXT.size(rec.fileName));
    throw new SourceInputError(RECORDING_TEXT.size(rec.fileName));
  }
  await setRecording(db, accountId, src, { state: "transcribing", size: found.size, error: undefined }, {
    status: "processing", problems: [], file: { blobPath, size: found.size, contentType: rec.contentType },
  });
  return (await getSource(db, accountId, src.id))!;
}

/** Marks a failed recording for another try. False when there is nothing to retry (not uploaded, or not failed). */
export async function retryRecording(db: Db, accountId: string, sourceId: string): Promise<boolean> {
  const src = await getSource(db, accountId, sourceId);
  const rec = recordingOf(src?.origin);
  if (!src || !rec || !storedFileOf(src.origin)) return false;
  // A transcription the stale check marked failed (status) is retried too.
  if (rec.state !== "failed" && !(rec.state === "transcribing" && src.status === "failed")) return false;
  await setRecording(db, accountId, src, { state: "transcribing", error: undefined }, { status: "processing", problems: [] });
  return true;
}

/**
 * The audio as the model gets it. AMR (not among the provider's documented
 * input formats; 3GPP is) goes as the same frames in a 3GP file, after its
 * length is counted again from the frames (the browser's figure is not
 * trusted for the 90-minute limit). Other types go as stored.
 */
export function prepareAudio(bytes: Uint8Array, contentType: string, fileName: string): { audio: Uint8Array; mediaType: string; seconds?: number } | { error: string } {
  if (!isAmrContentType(contentType)) return { audio: bytes, mediaType: contentType };
  const info = amrInfo(bytes);
  const wrapped = info && info.frames ? amrTo3gp(bytes) : null;
  if (!info || !wrapped) return { error: RECORDING_TEXT.notAmr(fileName) };
  if (info.seconds > RECORDING_MAX_SECONDS) return { error: RECORDING_TEXT.length(fileName) };
  return { audio: wrapped, mediaType: "audio/3gpp", seconds: info.seconds };
}

/** The language hint: the account's language when it has exactly one ("he", "en"); null lets the model detect it. */
export function languageHint(languages: string[] | null | undefined): string | null {
  const l = (languages ?? []).filter(Boolean);
  return l.length === 1 ? l[0].slice(0, 2) : null;
}

export type TranscribeDeps = RecordingDeps & { transcriber: Transcriber; languages?: string[] | null; actor?: Actor | null };

/**
 * Step 4: transcribes a call's recording and stores the transcript. Never
 * throws: every failure becomes the source's problem (status failed, Retry).
 */
export async function transcribeRecording(db: Db, accountId: string, sourceId: string, deps: TranscribeDeps): Promise<Source | null> {
  const src = await getSource(db, accountId, sourceId);
  const rec = recordingOf(src?.origin);
  const file = storedFileOf(src?.origin);
  if (!src || !rec || rec.state !== "transcribing") return src;
  if (!file) {
    await fail(db, accountId, src, RECORDING_TEXT.notUploaded);
    return getSource(db, accountId, sourceId);
  }
  const env = deps.env ?? process.env;
  const now = deps.now ?? new Date();
  const model = transcriptionModel(env);
  try {
    if ((await setupBudget(db, accountId, now)).exceeded) {
      await fail(db, accountId, src, setupBudgetRefusal());
      return getSource(db, accountId, sourceId);
    }
    const store = storeOf(deps);
    const stored = store ? await store.bytes(file.blobPath) : null;
    if (!stored) {
      await fail(db, accountId, src, RECORDING_TEXT.notUploaded);
      return getSource(db, accountId, sourceId);
    }
    const prepared = prepareAudio(stored, file.contentType, rec.fileName);
    if ("error" in prepared) {
      await fail(db, accountId, src, prepared.error);
      return getSource(db, accountId, sourceId);
    }
    const out = await budgetGuarded(db, deps.transcriber, () => now).create({
      model, audio: prepared.audio, mediaType: prepared.mediaType, language: languageHint(deps.languages),
    });
    const audioSec = Math.round(out.durationInSeconds ?? prepared.seconds ?? rec.declaredSec ?? 0);
    const costMicros = transcriptionCostMicros(model, audioSec, env) ?? 0;
    // The cost is recorded as soon as the model answered: it is spent even if storing fails below.
    await writeAudit(db, deps.actor ?? null, {
      accountId, action: TRANSCRIPTION_USAGE_ACTION, targetType: "source", targetId: src.id, details: { model, audioSeconds: audioSec, costMicros },
    });
    const { turns, speakers } = turnsFrom(out);
    const rep = defaultRep(speakers);
    const parsed = parseTranscript(turnsToText(turns, speakers, rep, out.text));
    if (!parsed.sections.length) {
      await fail(db, accountId, src, "We heard no speech in this recording.");
      return getSource(db, accountId, sourceId);
    }
    const fresh = (await getSource(db, accountId, sourceId))!;
    const durationSec = audioSec || parsed.stats?.durationSec || undefined;
    await setRecording(db, accountId, fresh, {
      state: "ready", error: undefined, model, audioSec, costMicros, transcribedAt: now.toISOString(), speakers, rep,
      lineSpeakers: turns.length ? turns.map((t) => t.speaker) : undefined,
    });
    if (durationSec) {
      const again = (await getSource(db, accountId, sourceId))!;
      await db.update(sources).set({ origin: { ...again.origin, durationSec } }).where(where(accountId, sourceId));
    }
    const lang = out.language?.slice(0, 2).toLowerCase();
    return await saveParse(db, accountId, sourceId, parsed, lang && /^[a-z]{2}$/.test(lang) ? { language: lang } : {});
  } catch (e) {
    const fresh = (await getSource(db, accountId, sourceId)) ?? src;
    if (e instanceof AiBudgetError) await fail(db, accountId, fresh, RECORDING_TEXT.budget);
    else {
      const detail = String((e as { message?: unknown })?.message ?? e).replace(/\s+/g, " ").slice(0, 160);
      console.error("[sources] transcription failed", { sourceId, error: detail });
      await fail(db, accountId, fresh, RECORDING_TEXT.failed, detail);
    }
    return getSource(db, accountId, sourceId);
  }
}

/**
 * Sets which speaker is the rep (0-based) on a transcribed recording and
 * relabels the transcript ("Rep" / "Buyer" for two speakers), recorded as the
 * seller's choice of speaker roles (lib/sources/speaker-roles.ts). The text goes
 * through parseTranscript again and needs analysis again. Null when not this
 * account's transcribed recording or the speaker does not exist.
 */
export async function setRepSpeaker(db: Db, accountId: string, sourceId: string, rep: number): Promise<Source | null> {
  const src = await getSource(db, accountId, sourceId);
  const rec = recordingOf(src?.origin);
  if (!src || !rec || rec.state !== "ready" || !rec.speakers || !Number.isInteger(rep) || rep < 0 || rep >= rec.speakers) return null;
  const sections = await listSections(db, accountId, sourceId);
  const who = rec.lineSpeakers ?? [];
  if (who.length < sections.length) return null;
  const turns = sections.map((s, i) => ({ at: parseClock(s.locator) ?? 0, speaker: who[i] ?? null, text: s.text }));
  const parsed = parseTranscript(turnsToText(turns, rec.speakers, rep));
  await setRecording(db, accountId, src, { rep });
  // The seller's choice: "Rep" (and "Buyer") are no guess any more, and the analysis never overrides them (speaker-roles.ts).
  const fresh = (await getSource(db, accountId, sourceId))!;
  const speakerRoles = afterRepChosen(storedRolesOf(fresh.origin), speakerLabels(parsed.sections), rec.speakers);
  await db.update(sources).set({ origin: { ...fresh.origin, speakerRoles } as SourceOrigin, textHash: null, ...NOT_REVIEWED }).where(where(accountId, sourceId));
  return saveParse(db, accountId, sourceId, parsed, { language: src.language });
}

/**
 * The seller's choice in a call's Speakers panel: `side` for one speaker label (its 0-based place among the labels in
 * `index`, for the audit). On a transcribed recording, a choice the old "Who is the rep?" buttons could make (rep, or
 * buyer with two speakers; recordingRepFor) goes through setRepSpeaker, so the analysis reads exactly what those buttons
 * gave it; anything else is stored as a speaker role (setSpeakerRole). Null when not this account's call or the label
 * is not in its transcript.
 */
export async function setCallSpeakerSide(db: Db, accountId: string, sourceId: string, label: string, side: SpeakerSide): Promise<{ index: number } | null> {
  const src = await getSource(db, accountId, sourceId);
  if (!src || src.kind !== "call") return null;
  const rep = recordingRepFor(label, side, recordingOf(src.origin));
  if (rep !== null) {
    const index = speakerLabels(await listSections(db, accountId, sourceId)).indexOf(label);
    if (index >= 0 && (await setRepSpeaker(db, accountId, sourceId, rep))) return { index };
  }
  const r = await setSpeakerRole(db, accountId, sourceId, label, side);
  return r ? { index: r.index } : null;
}
