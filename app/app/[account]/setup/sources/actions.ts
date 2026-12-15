"use server";

import { after } from "next/server";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { actorOf, appDb, requireAccount } from "@/lib/auth/account";
import { writeAudit } from "@/lib/accounts/audit";
import { t } from "@/lib/i18n";
import { isUuid } from "@/lib/security/ids";
import { FileRejected } from "@/lib/sources/files";
import { UnsafeUrlError } from "@/lib/sources/ssrf";
import {
  addCall, addFile, addNote, addWebsite, deleteSource, markWebsiteForReread, readWebsite, renameSource, SourceInputError, updateCall, updateFile, updateNote, updateWebsite,
  type UploadedFile,
} from "@/lib/sources/service";
import { finishCallRecording, retryRecording, setRepSpeaker, SetupBudgetExceeded, startCallRecording, transcribeRecording } from "@/lib/sources/recording-service";
import { setSpeakerRole, SPEAKER_SIDES, type SpeakerSide } from "@/lib/sources/speaker-roles";
import { gatewayTranscriber } from "@/lib/sources/transcriber";
import { approveSource } from "@/lib/pipeline/service";

export type FormState = { error: string | null };

const str = (form: FormData, k: string) => String(form.get(k) ?? "");
const page = (slug: string) => `/app/${slug}/setup/sources`;

function back(slug: string, q: Record<string, string>, path = page(slug)): never {
  revalidatePath(page(slug), "layout");
  const s = new URLSearchParams(q).toString();
  redirect(`${path}${s ? `?${s}` : ""}`);
}

/** Plain-words message for errors the seller can fix; anything else is rethrown. */
function inputError(e: unknown): string {
  if (e instanceof SourceInputError || e instanceof UnsafeUrlError || e instanceof FileRejected) return e.message;
  throw e;
}

async function fileFrom(v: FormDataEntryValue | null): Promise<UploadedFile | null> {
  if (!v || typeof v === "string" || v.size === 0) return null;
  return { name: v.name, type: v.type, bytes: new Uint8Array(await v.arrayBuffer()) };
}

/** Paths typed with spaces, commas or new lines between them. */
const pathList = (raw: string) => raw.split(/[\s,]+/).filter(Boolean);

export async function addWebsiteAction(_prev: FormState, form: FormData): Promise<FormState> {
  const a = await requireAccount(str(form, "slug"));
  let id: string;
  try {
    id = (await addWebsite(appDb, actorOf(a), a.account.id, { url: str(form, "url"), paths: pathList(str(form, "paths")) })).id;
  } catch (e) {
    return { error: inputError(e) };
  }
  await writeAudit(appDb, actorOf(a), { accountId: a.account.id, action: "source.added", targetType: "source", targetId: id, details: { kind: "website" } });
  // Reading up to 30 pages takes a while: do it after the response.
  after(() => readWebsite(appDb, a.account.id, id));
  back(a.account.slug, { done: "website" });
}

/** At most this many files per upload, and stop starting new ones after this long. */
const MAX_FILES = 10;
const UPLOAD_BUDGET_MS = 40_000;

export async function uploadFilesAction(_prev: FormState, form: FormData): Promise<FormState> {
  const a = await requireAccount(str(form, "slug"));
  const entries = form.getAll("files");
  if (entries.length > MAX_FILES) return { error: t("sources.error.too_many", { n: MAX_FILES }) };
  const started = Date.now();
  const errors: string[] = [];
  let added = 0;
  let skipped = 0;
  for (const entry of entries) {
    if (Date.now() - started > UPLOAD_BUDGET_MS) { skipped++; continue; }
    const file = await fileFrom(entry);
    if (!file) continue;
    try {
      const s = await addFile(appDb, actorOf(a), a.account.id, file);
      await writeAudit(appDb, actorOf(a), { accountId: a.account.id, action: "source.added", targetType: "source", targetId: s.id, details: { kind: "file", size: file.bytes.byteLength } });
      added++;
    } catch (e) {
      errors.push(inputError(e));
    }
  }
  if (added === 0) return { error: errors.join(" ") || (skipped ? t("sources.error.too_slow") : t("sources.error.no_file")) };
  back(a.account.slug, { done: "files", n: String(added), ...(errors.length + skipped ? { failed: String(errors.length + skipped) } : {}) });
}

export async function addNoteAction(_prev: FormState, form: FormData): Promise<FormState> {
  const a = await requireAccount(str(form, "slug"));
  let id: string;
  try {
    id = (await addNote(appDb, actorOf(a), a.account.id, { title: str(form, "title"), body: str(form, "body") })).id;
  } catch (e) {
    return { error: inputError(e) };
  }
  await writeAudit(appDb, actorOf(a), { accountId: a.account.id, action: "source.added", targetType: "source", targetId: id, details: { kind: "text" } });
  back(a.account.slug, { done: "note" });
}

export async function updateNoteAction(_prev: FormState, form: FormData): Promise<FormState> {
  const a = await requireAccount(str(form, "slug"));
  const id = str(form, "sourceId");
  if (!isUuid(id)) return { error: t("sources.error.note_missing") };
  try {
    const s = await updateNote(appDb, a.account.id, id, { title: str(form, "title"), body: str(form, "body") });
    if (!s) return { error: t("sources.error.note_missing") };
  } catch (e) {
    return { error: inputError(e) };
  }
  await writeAudit(appDb, actorOf(a), { accountId: a.account.id, action: "source.edited", targetType: "source", targetId: id });
  back(a.account.slug, { done: "saved" }, `${page(a.account.slug)}/${id}`);
}

/** Edit a call: name, rep, date and transcript. Back on its page with "Saved". */
export async function updateCallAction(_prev: FormState, form: FormData): Promise<FormState> {
  const a = await requireAccount(str(form, "slug"));
  const id = str(form, "sourceId");
  if (!isUuid(id)) return { error: t("sources.error.missing") };
  try {
    const s = await updateCall(appDb, a.account.id, id, { title: str(form, "title"), rep: str(form, "rep"), callDate: str(form, "callDate"), text: str(form, "text") });
    if (!s) return { error: t("sources.error.missing") };
  } catch (e) {
    return { error: inputError(e) };
  }
  await writeAudit(appDb, actorOf(a), { accountId: a.account.id, action: "source.edited", targetType: "source", targetId: id, details: { kind: "call" } });
  back(a.account.slug, { done: "saved" }, `${page(a.account.slug)}/${id}`);
}

/** Edit a website's address and sections; it is read again after the response. */
export async function updateWebsiteAction(_prev: FormState, form: FormData): Promise<FormState> {
  const a = await requireAccount(str(form, "slug"));
  const id = str(form, "sourceId");
  if (!isUuid(id)) return { error: t("sources.error.missing") };
  try {
    const s = await updateWebsite(appDb, a.account.id, id, { url: str(form, "url"), paths: pathList(str(form, "paths")) });
    if (!s) return { error: t("sources.error.missing") };
  } catch (e) {
    return { error: inputError(e) };
  }
  await writeAudit(appDb, actorOf(a), { accountId: a.account.id, action: "source.edited", targetType: "source", targetId: id, details: { kind: "website" } });
  after(() => readWebsite(appDb, a.account.id, id));
  back(a.account.slug, { done: "reread" }, `${page(a.account.slug)}/${id}`);
}

/** Rename a file and, optionally, replace it with a new file (its text replaces the old). */
export async function updateFileAction(_prev: FormState, form: FormData): Promise<FormState> {
  const a = await requireAccount(str(form, "slug"));
  const id = str(form, "sourceId");
  if (!isUuid(id)) return { error: t("sources.error.missing") };
  const file = await fileFrom(form.get("file"));
  try {
    const s = await updateFile(appDb, a.account.id, id, { title: str(form, "title"), file });
    if (!s) return { error: t("sources.error.missing") };
  } catch (e) {
    return { error: inputError(e) };
  }
  await writeAudit(appDb, actorOf(a), {
    accountId: a.account.id, action: "source.edited", targetType: "source", targetId: id, details: { kind: "file", replaced: !!file, ...(file ? { size: file.bytes.byteLength } : {}) },
  });
  back(a.account.slug, { done: file ? "replaced" : "saved" }, `${page(a.account.slug)}/${id}`);
}

export async function addCallAction(_prev: FormState, form: FormData): Promise<FormState> {
  const a = await requireAccount(str(form, "slug"));
  let id: string;
  try {
    const s = await addCall(appDb, actorOf(a), a.account.id, {
      title: str(form, "title"), rep: str(form, "rep"), callDate: str(form, "callDate"),
      consent: form.get("consent") === "on", text: str(form, "text"), file: (await fileFrom(form.get("file"))) ?? undefined,
    });
    id = s.id;
  } catch (e) {
    return { error: inputError(e) };
  }
  await writeAudit(appDb, actorOf(a), { accountId: a.account.id, action: "source.added", targetType: "source", targetId: id, details: { kind: "call", consentConfirmed: true } });
  back(a.account.slug, { done: "call" }, `${page(a.account.slug)}/${id}`);
}

// ---------------------------------------------------------------------------
// Call recordings (lib/sources/recording-service.ts). The file goes from the
// browser to Vercel Blob (upload/route.ts gives the token); these actions
// create the call before the upload and start the transcription after it.
// ---------------------------------------------------------------------------

/** `stop`: the setup AI budget is used up, so a batch of recordings stops instead of trying the next one. */
export type StartRecordingState = { error: string | null; sourceId?: string; pathname?: string; stop?: boolean };

/** Step 1: checks and creates the call; returns where the browser uploads the file. */
export async function startCallRecordingAction(input: {
  slug: string; title: string; rep: string; callDate: string; consent: boolean; fileName: string; size: number; durationSec: number;
}): Promise<StartRecordingState> {
  const a = await requireAccount(String(input.slug ?? ""));
  try {
    const { source, pathname } = await startCallRecording(appDb, actorOf(a), a.account.id, {
      title: String(input.title ?? ""), rep: String(input.rep ?? ""), callDate: String(input.callDate ?? ""), consent: input.consent === true,
      fileName: String(input.fileName ?? ""), size: Number(input.size) || 0, durationSec: Number(input.durationSec) || 0,
    });
    await writeAudit(appDb, actorOf(a), {
      accountId: a.account.id, action: "source.added", targetType: "source", targetId: source.id, details: { kind: "call", recording: true, size: Number(input.size) || 0, consentConfirmed: true },
    });
    return { error: null, sourceId: source.id, pathname };
  } catch (e) {
    return { error: inputError(e), ...(e instanceof SetupBudgetExceeded ? { stop: true } : {}) };
  }
}

function scheduleTranscription(a: Awaited<ReturnType<typeof requireAccount>>, id: string) {
  after(() => transcribeRecording(appDb, a.account.id, id, { transcriber: gatewayTranscriber(), languages: a.account.languages, actor: actorOf(a) }));
}

/** Step 3: the upload finished; transcribe it after the response. Returns the call's page. */
export async function finishCallRecordingAction(input: { slug: string; sourceId: string }): Promise<{ error: string | null; href?: string }> {
  const a = await requireAccount(String(input.slug ?? ""));
  const id = String(input.sourceId ?? "");
  if (!isUuid(id)) return { error: t("sources.error.missing") };
  try {
    await finishCallRecording(appDb, a.account.id, id);
  } catch (e) {
    return { error: inputError(e) };
  }
  scheduleTranscription(a, id);
  revalidatePath(page(a.account.slug), "layout");
  return { error: null, href: `${page(a.account.slug)}/${id}?done=recording` };
}

/** Retry a failed transcription (the kept recording is sent again). */
export async function retryTranscriptionAction(form: FormData) {
  const a = await requireAccount(str(form, "slug"));
  const id = str(form, "sourceId");
  if (!isUuid(id) || !(await retryRecording(appDb, a.account.id, id))) back(a.account.slug, { error: "missing" });
  await writeAudit(appDb, actorOf(a), { accountId: a.account.id, action: "source.transcription_retried", targetType: "source", targetId: id });
  scheduleTranscription(a, id);
  back(a.account.slug, { done: "retry" }, `${page(a.account.slug)}/${id}`);
}

/** Rename any source. */
export async function renameSourceAction(_prev: FormState, form: FormData): Promise<FormState> {
  const a = await requireAccount(str(form, "slug"));
  const id = str(form, "sourceId");
  if (!isUuid(id)) return { error: t("sources.error.missing") };
  try {
    const s = await renameSource(appDb, a.account.id, id, str(form, "title"));
    if (!s) return { error: t("sources.error.missing") };
  } catch (e) {
    return { error: inputError(e) };
  }
  await writeAudit(appDb, actorOf(a), { accountId: a.account.id, action: "source.renamed", targetType: "source", targetId: id });
  back(a.account.slug, { done: "renamed" }, `${page(a.account.slug)}/${id}`);
}

/** Who is the rep in a transcribed recording (the other speaker becomes the buyer). */
export async function setRepSpeakerAction(form: FormData) {
  const a = await requireAccount(str(form, "slug"));
  const id = str(form, "sourceId");
  const rep = Number(str(form, "rep"));
  if (!isUuid(id) || !(await setRepSpeaker(appDb, a.account.id, id, rep))) back(a.account.slug, { error: "missing" });
  await writeAudit(appDb, actorOf(a), { accountId: a.account.id, action: "source.edited", targetType: "source", targetId: id, details: { kind: "call", rep } });
  back(a.account.slug, { done: "saved" }, `${page(a.account.slug)}/${id}`);
}

/** One speaker's side in any call, pasted or recorded (rep, buyer, or "unknown" for not sure). The analysis never overrides it. */
export async function setSpeakerRoleAction(form: FormData) {
  const a = await requireAccount(str(form, "slug"));
  const id = str(form, "sourceId");
  const side = str(form, "side") as SpeakerSide;
  const r = isUuid(id) && SPEAKER_SIDES.includes(side) ? await setSpeakerRole(appDb, a.account.id, id, str(form, "label"), side) : null;
  if (!r) back(a.account.slug, { error: "missing" });
  // The speaker by number, not its label (a label can be a person's name).
  await writeAudit(appDb, actorOf(a), { accountId: a.account.id, action: "source.edited", targetType: "source", targetId: id, details: { kind: "call", speaker: r.index + 1, side } });
  back(a.account.slug, { done: "saved" }, `${page(a.account.slug)}/${id}`);
}

export async function rereadWebsiteAction(form: FormData) {
  const a = await requireAccount(str(form, "slug"));
  const id = str(form, "sourceId");
  const to = str(form, "from") === "detail" && isUuid(id) ? `${page(a.account.slug)}/${id}` : page(a.account.slug);
  if (!isUuid(id) || !(await markWebsiteForReread(appDb, a.account.id, id))) back(a.account.slug, { error: "missing" });
  await writeAudit(appDb, actorOf(a), { accountId: a.account.id, action: "source.reread", targetType: "source", targetId: id });
  after(() => readWebsite(appDb, a.account.id, id));
  back(a.account.slug, { done: "reread" }, to);
}

/**
 * "Approve source" (list row menu or the source's page). Same gate as the
 * other source actions and Knowledge's fact actions: requireAccount (a member
 * of this account, or a super admin acting as). Facts still waiting need a
 * choice ("approve" / "reject"); without one the source's page asks first.
 */
export async function approveSourceAction(form: FormData) {
  const a = await requireAccount(str(form, "slug"));
  const id = str(form, "sourceId");
  const detail = `${page(a.account.slug)}/${id}`;
  const to = str(form, "from") === "detail" && isUuid(id) ? detail : page(a.account.slug);
  const raw = str(form, "choice");
  const choice = raw === "approve" || raw === "reject" ? raw : null;
  const r = await approveSource(appDb, actorOf(a), a.account.id, id, choice);
  if (r.ok) back(a.account.slug, { done: "approved" }, to);
  if (r.reason === "missing") back(a.account.slug, { error: "missing" });
  if (r.reason === "not_ready") back(a.account.slug, { error: "not_ready" }, to);
  back(a.account.slug, { approve: "confirm", ...(r.reason === "held" ? { error: "held" } : {}) }, detail);
}

export async function deleteSourceAction(form: FormData) {
  const a = await requireAccount(str(form, "slug"));
  const id = str(form, "sourceId");
  if (!isUuid(id) || !(await deleteSource(appDb, a.account.id, id))) back(a.account.slug, { error: "missing" });
  await writeAudit(appDb, actorOf(a), { accountId: a.account.id, action: "source.deleted", targetType: "source", targetId: id });
  back(a.account.slug, { done: "deleted" });
}
