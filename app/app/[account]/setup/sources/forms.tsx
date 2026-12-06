"use client";

import { useFormStatus } from "react-dom";

/**
 * The Sources forms. Each one sits in a side panel (SidePanel) whose pinned
 * footer holds the submit button: PanelSubmit submits the form by id
 * (form="…") and follows its pending state, which the form reports with a
 * "sas:state" event (pending, or blocked by a file that is too big).
 */
import { DateField } from "@/components/sas/date-field";
import { DropFileInput } from "@/components/sas/list-kit-client";
import { useActionState, useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Icon } from "@/components/sas/icon";
import { buttonClass } from "@/components/sas/primitives";
import { t } from "@/lib/i18n";
import { amrInfo } from "@/lib/sources/amr";
import { isAmrContentType, recordingContentType, RECORDING_CONTENT_TYPES, type RecordingLimits } from "@/lib/sources/recording-types";
import { batchCounts, batchFileProblem, batchMeta, BATCH_MAX_FILES, capBatch, runRecordingBatch, type BatchRowState } from "@/lib/sources/recording-batch";
import { BatchCapAlert, BatchFlaggedLine } from "./batch-notices";
import {
  addCallAction, addNoteAction, addWebsiteAction, finishCallRecordingAction, renameSourceAction, startCallRecordingAction, updateCallAction, updateFileAction, updateNoteAction,
  updateWebsiteAction, uploadFilesAction, type FormState,
} from "./actions";

const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** Vercel refuses a request body over 4.5 MB before it reaches the app, so check the total here. */
const MAX_REQUEST_BYTES = 4.4 * 1024 * 1024;
const idle: FormState = { error: null };

type StateDetail = { pending: boolean; blocked: boolean; label?: string };

/** Tells the panel's submit button whether the form is pending or blocked (and, when given, its label). */
function useReportState(ref: React.RefObject<HTMLFormElement | null>, pending: boolean, blocked = false, label?: string) {
  useEffect(() => {
    ref.current?.dispatchEvent(new CustomEvent<StateDetail>("sas:state", { detail: { pending, blocked, ...(label ? { label } : {}) } }));
  }, [ref, pending, blocked, label]);
}

/**
 * The primary button in a panel footer: submits the form with id `form` and
 * is disabled while it is pending or blocked (labels: `label`, `pendingLabel`).
 */
export function PanelSubmit({ form, label, pendingLabel }: { form: string; label: string; pendingLabel?: string }) {
  const [state, setState] = useState<StateDetail>({ pending: false, blocked: false });
  useEffect(() => {
    const el = document.getElementById(form);
    if (!el) return;
    const onState = (e: Event) => setState((e as CustomEvent<StateDetail>).detail);
    el.addEventListener("sas:state", onState);
    return () => el.removeEventListener("sas:state", onState);
  }, [form]);
  return (
    <button type="submit" form={form} className={buttonClass("primary")} disabled={state.pending || state.blocked} aria-busy={state.pending || undefined}>
      {state.pending && pendingLabel ? pendingLabel : state.label ?? label}
    </button>
  );
}

function FormError({ state, id }: { state: FormState; id: string }) {
  if (!state.error) return null;
  return (
    <div className="sas-alert sas-alert--danger" role="alert" id={id}>
      <Icon name="alert-triangle" /><span style={{ overflowWrap: "anywhere" }}>{state.error}</span>
    </div>
  );
}

/** A grey info note inside a panel ("We read up to 30 pages…"). */
export function InfoNote({ children }: { children: ReactNode }) {
  return (
    <div className="sas-small" style={{ display: "flex", gap: 8, alignItems: "flex-start", padding: "10px 12px", borderRadius: "var(--radius-md)", background: "var(--surface-sunken)" }}>
      <span style={{ flex: "none", display: "inline-flex", marginBlockStart: 2 }}><Icon name="info" /></span>
      <span style={{ minWidth: 0 }}>{children}</span>
    </div>
  );
}

const hiddenSlug = (slug: string, sourceId?: string) => (
  <>
    <input type="hidden" name="slug" value={slug} />
    {sourceId ? <input type="hidden" name="sourceId" value={sourceId} /> : null}
  </>
);

/* ------------------------------------------------------------------------- */
/* Website                                                                   */
/* ------------------------------------------------------------------------- */

function WebsiteFields({ p, url, paths }: { p: string; url?: string; paths?: string[] }) {
  return (
    <>
      <div className="sas-input-group">
        <label className="sas-input-label" htmlFor={`${p}-url`}>{t("sources.web.url")}</label>
        <input className="sas-input sas-num" id={`${p}-url`} name="url" type="url" required maxLength={500} placeholder="https://example.com" inputMode="url" defaultValue={url} dir="ltr" data-autofocus="" />
      </div>
      <div className="sas-input-group">
        <label className="sas-input-label" htmlFor={`${p}-paths`}>{t("sources.web.paths")}</label>
        <span className="sas-hint" style={{ marginBlockStart: -4 }}>{t("sources.optional")}</span>
        <input className="sas-input sas-num" id={`${p}-paths`} name="paths" maxLength={1000} placeholder="/products /faq" aria-describedby={`${p}-paths-hint`} defaultValue={paths?.join(" ")} dir="ltr" />
        <span className="sas-hint" id={`${p}-paths-hint`}>{t("sources.web.paths_hint")}</span>
      </div>
      <InfoNote>{t("sources.web.limits")}</InfoNote>
    </>
  );
}

/** Add a website (canvas: SourcesAdd › Website): address and the sections to read. */
export function WebsiteForm({ slug, id }: { slug: string; id: string }) {
  const [state, action, pending] = useActionState(addWebsiteAction, idle);
  const ref = useRef<HTMLFormElement>(null);
  useReportState(ref, pending);
  return (
    <form ref={ref} id={id} action={action} className="sas-stack-4">
      {hiddenSlug(slug)}
      <FormError state={state} id={`${id}-err`} />
      <WebsiteFields p="src-web" />
    </form>
  );
}

/** Edit a website: address and sections; saving reads it again. */
export function WebsiteEditForm({ slug, id, source }: { slug: string; id: string; source: { id: string; url: string; paths: string[] } }) {
  const [state, action, pending] = useActionState(updateWebsiteAction, idle);
  const ref = useRef<HTMLFormElement>(null);
  useReportState(ref, pending);
  return (
    <form ref={ref} id={id} action={action} className="sas-stack-4">
      {hiddenSlug(slug, source.id)}
      <FormError state={state} id={`${id}-err`} />
      <WebsiteFields p="src-web-e" url={source.url} paths={source.paths} />
    </form>
  );
}

/* ------------------------------------------------------------------------- */
/* Files                                                                     */
/* ------------------------------------------------------------------------- */

const sizeText = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

/**
 * A drop zone with a "Browse files" button over a real file input, and the
 * chosen files listed under it with a remove button each. Files dropped on
 * the Files tile arrive through DropFileInput (dropKey "files").
 */
function FileDrop({ id, name, accept, multiple, required, onFiles, label }: {
  id: string; name: string; accept: string; multiple?: boolean; required?: boolean; onFiles: (files: File[]) => void; label: string;
}) {
  const wrap = useRef<HTMLLabelElement>(null);
  const input = () => wrap.current?.querySelector<HTMLInputElement>('input[type="file"]') ?? null;
  const [files, setFiles] = useState<File[]>([]);
  const [over, setOver] = useState(false);
  const update = () => {
    const list = [...(input()?.files ?? [])];
    setFiles(list);
    onFiles(list);
  };
  const setInputFiles = (list: File[]) => {
    const el = input();
    if (!el) return;
    const dt = new DataTransfer();
    for (const f of list) dt.items.add(f);
    el.files = dt.files;
    update();
  };
  return (
    <div className="sas-stack-4">
      <div
        data-dropzone=""
        onDragOver={(e) => { if ([...e.dataTransfer.types].includes("Files")) { e.preventDefault(); setOver(true); } }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          if (!e.dataTransfer.files.length) return;
          e.preventDefault();
          setOver(false);
          setInputFiles(multiple ? [...files, ...e.dataTransfer.files] : [e.dataTransfer.files[0]]);
        }}
        style={{
          display: "flex", flexDirection: "column", alignItems: "center", gap: 8, padding: "24px 16px", textAlign: "center",
          border: `1px dashed ${over ? "var(--primary)" : "var(--line-strong)"}`, borderRadius: "var(--radius-lg)", background: over ? "var(--primary-soft)" : "transparent",
        }}
      >
        <span aria-hidden="true" style={{ display: "inline-grid", placeItems: "center", width: 32, height: 32, borderRadius: "var(--radius-md)", background: "var(--primary-soft)", color: "var(--primary)" }}><Icon name="upload" /></span>
        <strong>{t("sources.upload.drop")}</strong>
        <span className="sas-small">{t("sources.upload.or")}</span>
        <label ref={wrap} className={buttonClass("secondary", "sm")} style={{ position: "relative", cursor: "pointer" }}>
          {t("sources.upload.browse")}
          <span className="sas-sr">{label}</span>
          <DropFileInput dropKey="files" id={id} name={name} multiple={multiple} required={required} accept={accept} className="sas-sr" onChange={update} />
        </label>
      </div>
      {files.length ? (
        <ul className="sas-stack-2" style={{ listStyle: "none", margin: 0, padding: 0 }} aria-label={t("sources.upload.chosen")} data-chosen-files="">
          {files.map((f, i) => (
            <li key={`${f.name}-${i}`} style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 12px", border: "1px solid var(--line)", borderRadius: "var(--radius-md)" }}>
              <Icon name="file-text" />
              <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
                <span style={{ overflowWrap: "anywhere" }} dir="auto">{f.name}</span>
                <span className="sas-small sas-num">{sizeText(f.size)}</span>
              </span>
              <button type="button" className={buttonClass("ghost", "sm")} aria-label={t("sources.upload.remove", { name: f.name })} onClick={() => setInputFiles(files.filter((_, j) => j !== i))}>
                <Icon name="x" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** Upload files: PDF, DOCX, TXT, MD, CSV, XLSX. Sizes are checked here first and again on the server. */
export function UploadForm({ slug, accept, id }: { slug: string; accept: string; id: string }) {
  const [state, action, pending] = useActionState(uploadFilesAction, idle);
  const [tooBig, setTooBig] = useState<string | null>(null);
  const ref = useRef<HTMLFormElement>(null);
  useReportState(ref, pending, !!tooBig);
  return (
    <form ref={ref} id={id} action={action} className="sas-stack-4">
      {hiddenSlug(slug)}
      <FormError state={tooBig ? { error: tooBig } : state} id={`${id}-err`} />
      <FileDrop
        id="src-files" name="files" accept={accept} multiple required label={t("sources.upload.choose")}
        onFiles={(files) => {
          const big = files.find((f) => f.size > MAX_FILE_BYTES);
          const total = files.reduce((n, f) => n + f.size, 0);
          setTooBig(big ? t("sources.upload.too_big", { name: big.name }) : total > MAX_REQUEST_BYTES ? t("sources.upload.too_much") : null);
        }}
      />
      <span className="sas-small">{t("sources.upload.types")}</span>
      <InfoNote>{t("sources.upload.kept")}</InfoNote>
    </form>
  );
}

/** Edit a file: its name, and "Replace file" (the new file's text replaces the old). */
export function FileEditForm({ slug, id, accept, source }: { slug: string; id: string; accept: string; source: { id: string; title: string; fileName?: string } }) {
  const [state, action, pending] = useActionState(updateFileAction, idle);
  const [tooBig, setTooBig] = useState<string | null>(null);
  const ref = useRef<HTMLFormElement>(null);
  useReportState(ref, pending, !!tooBig);
  return (
    <form ref={ref} id={id} action={action} className="sas-stack-4">
      {hiddenSlug(slug, source.id)}
      <FormError state={tooBig ? { error: tooBig } : state} id={`${id}-err`} />
      <div className="sas-input-group">
        <label className="sas-input-label" htmlFor="src-file-e-title">{t("sources.file.name")}</label>
        <input className="sas-input" id="src-file-e-title" name="title" required maxLength={200} defaultValue={source.title} dir="auto" data-autofocus="" />
      </div>
      <div className="sas-input-group">
        <span className="sas-input-label">{t("sources.replace_file")}</span>
        <span className="sas-hint">{t("sources.file.replace_hint")}</span>
        <FileDrop
          id="src-file-e-file" name="file" accept={accept} label={t("sources.replace_file")}
          onFiles={(files) => setTooBig(files[0] && files[0].size > MAX_FILE_BYTES ? t("sources.upload.too_big", { name: files[0].name }) : null)}
        />
      </div>
      <span className="sas-small">{t("sources.upload.types")}</span>
      <InfoNote>{t("sources.upload.kept")}</InfoNote>
    </form>
  );
}

/* ------------------------------------------------------------------------- */
/* Note                                                                      */
/* ------------------------------------------------------------------------- */

/** Write a note: a title and the text. With `note`, edits that note. */
export function NoteForm({ slug, id, note }: { slug: string; id: string; note?: { id: string; title: string; body: string } }) {
  const [state, action, pending] = useActionState(note ? updateNoteAction : addNoteAction, idle);
  const ref = useRef<HTMLFormElement>(null);
  useReportState(ref, pending);
  const p = note ? "src-note-e" : "src-note";
  return (
    <form ref={ref} id={id} action={action} className="sas-stack-4" style={{ flex: 1 }}>
      {hiddenSlug(slug, note?.id)}
      <FormError state={state} id={`${p}-err`} />
      <div className="sas-input-group">
        <label className="sas-input-label" htmlFor={`${p}-title`}>{t("sources.note.name")}</label>
        <input className="sas-input" id={`${p}-title`} name="title" required maxLength={200} defaultValue={note?.title} placeholder={t("sources.note.name_placeholder")} dir="auto" data-autofocus="" />
      </div>
      <div className="sas-input-group">
        <label className="sas-input-label" htmlFor={`${p}-body`}>{t("sources.note.body")}</label>
        <textarea className="sas-textarea" id={`${p}-body`} name="body" rows={14} required maxLength={20000} defaultValue={note?.body} placeholder={t("sources.note.body_placeholder")} dir="auto" />
      </div>
    </form>
  );
}

/* ------------------------------------------------------------------------- */
/* Call transcript                                                           */
/* ------------------------------------------------------------------------- */

/** A call's name, rep and date. `batch`: several recordings, each with its own name and date on its row, so only the rep (for all of them). */
function CallMeta({ p, title, rep, callDate, batch }: { p: string; title?: string; rep?: string; callDate?: string; batch?: boolean }) {
  if (batch) {
    return (
      <div className="sas-input-group">
        <label className="sas-input-label" htmlFor={`${p}-rep`}>{t("sources.call.rep")}</label>
        <input className="sas-input" id={`${p}-rep`} name="rep" maxLength={100} defaultValue={rep} dir="auto" />
      </div>
    );
  }
  return (
    <>
      <div className="sas-input-group">
        <label className="sas-input-label" htmlFor={`${p}-name`}>{t("sources.call.name")}</label>
        <input className="sas-input" id={`${p}-name`} name="title" maxLength={200} placeholder={t("sources.call.name_placeholder")} defaultValue={title} dir="auto" data-autofocus="" />
      </div>
      <div className="sas-grid-2" style={{ gap: 12 }}>
        <div className="sas-input-group">
          <label className="sas-input-label" htmlFor={`${p}-rep`}>{t("sources.call.rep")}</label>
          <input className="sas-input" id={`${p}-rep`} name="rep" maxLength={100} defaultValue={rep} dir="auto" />
        </div>
        <div className="sas-input-group">
          <label className="sas-input-label" htmlFor={`${p}-date`}>{t("sources.call.date")}</label>
          <DateField id={`${p}-date`} name="callDate" defaultValue={callDate} />
        </div>
      </div>
    </>
  );
}

function CallFooterNotes({ recording }: { recording?: boolean }) {
  return <InfoNote>{t("sources.call.masked")} {recording ? t("sources.rec.kept") : null}</InfoNote>;
}

/** The recording's length in seconds, read by the browser from the file (null when it cannot tell). */
function mediaSeconds(file: File): Promise<number | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const el = document.createElement(file.type.startsWith("video/") ? "video" : "audio");
    const done = (v: number | null) => { URL.revokeObjectURL(url); resolve(v); };
    const timer = setTimeout(() => done(null), 8000);
    el.preload = "metadata";
    el.onloadedmetadata = () => { clearTimeout(timer); done(Number.isFinite(el.duration) && el.duration > 0 ? el.duration : null); };
    el.onerror = () => { clearTimeout(timer); done(null); };
    el.src = url;
  });
}

/**
 * The recording's length: an AMR file's frames (browsers cannot decode AMR),
 * else the media metadata. `unreadable`: named .amr/.awb but not AMR inside.
 */
async function recordingSeconds(file: File): Promise<{ seconds: number | null; unreadable: boolean }> {
  if (!isAmrContentType(recordingContentType(file.name))) return { seconds: await mediaSeconds(file), unreadable: false };
  try {
    const info = amrInfo(new Uint8Array(await file.arrayBuffer()));
    return info && info.frames ? { seconds: info.seconds, unreadable: false } : { seconds: null, unreadable: true };
  } catch {
    return { seconds: null, unreadable: true };
  }
}

/** The content type the upload declares: the browser's when the token allows it, else the stored one from the extension (an .amr often has none). */
function uploadContentType(file: File): string | undefined {
  return file.type && RECORDING_CONTENT_TYPES.includes(file.type) ? file.type : recordingContentType(file.name) ?? (file.type || undefined);
}

/** Uploads a recording straight to private Vercel Blob (the token route checks the path, type and size). */
async function uploadRecording(slug: string, started: { sourceId: string; pathname: string }, file: File, onProgress: (percent: number) => void) {
  const { upload } = await import("@vercel/blob/client");
  await upload(started.pathname, file, {
    access: "private",
    handleUploadUrl: `/app/${slug}/setup/sources/upload`,
    clientPayload: JSON.stringify({ sourceId: started.sourceId }),
    multipart: file.size > 20 * 1024 * 1024,
    contentType: uploadContentType(file),
    onUploadProgress: (p) => onProgress(p.percentage),
  });
}

/** One recording of several: the file, its length, why it cannot go (if so), its upload state and the call made for it. */
type BatchRow = {
  key: string; file: File; seconds: number | null; problem: string | null; name: string; date: string; dateFrom: "name" | "file";
  status: BatchRowState; started?: { sourceId: string; pathname: string };
};

async function batchRows(files: File[], limits: RecordingLimits): Promise<BatchRow[]> {
  return Promise.all(files.map(async (file, i) => {
    const { seconds, unreadable } = recordingContentType(file.name) ? await recordingSeconds(file) : { seconds: null, unreadable: false };
    return {
      key: `${i}-${file.name}-${file.size}-${file.lastModified}`, file, seconds,
      problem: batchFileProblem(file, seconds, limits, unreadable), ...batchMeta(file), status: { state: "waiting" } as BatchRowState,
    };
  }));
}

/** A row of the several-recordings list: name and date (editable), size · length, state, remove or Try again. */
function BatchRowView({ row, busy, onRemove, onRetry }: { row: BatchRow; busy: boolean; onRemove: () => void; onRetry: () => void }) {
  const [dateTouched, setDateTouched] = useState(false);
  const s = row.status;
  const locked = busy || s.state === "done" || s.state === "uploading" || !!row.started;
  const error = row.problem ?? (s.state === "failed" ? s.error : null);
  const line = [
    sizeText(row.file.size), row.seconds ? formatClockShort(row.seconds) : null,
    s.state === "uploading" ? t("sources.rec.uploading", { percent: String(s.percent) }) : s.state === "done" ? t("sources.rec.row_done") : !row.problem && s.state === "waiting" && busy ? t("sources.rec.row_waiting") : null,
  ].filter(Boolean).join(" · ");
  return (
    <li
      data-batch-row={s.state} data-batch-invalid={row.problem ? "" : undefined}
      style={{ display: "flex", flexDirection: "column", gap: 6, padding: "8px 12px", border: `1px solid ${error ? "var(--danger)" : "var(--line)"}`, borderRadius: "var(--radius-md)" }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <input
          className="sas-input" name={`batch-title-${row.key}`} defaultValue={row.name} required={!row.problem} maxLength={200} dir="auto" style={{ flex: 1, minWidth: 0 }}
          aria-label={t("sources.rec.row_name", { file: row.file.name })} readOnly={locked} disabled={!!row.problem}
        />
        <div style={{ width: 130, flex: "none" }} onInput={() => setDateTouched(true)}>
          <DateField
            name={`batch-date-${row.key}`} defaultValue={row.date} required={!row.problem} aria-label={t("sources.rec.row_date", { file: row.file.name })}
            readOnly={locked} disabled={!!row.problem}
          />
        </div>
        {s.state === "failed" && !row.problem ? (
          <button type="button" className={buttonClass("secondary", "sm")} onClick={onRetry} disabled={busy} data-batch-retry="">{t("sources.rec.try_again")}</button>
        ) : null}
        {s.state === "done" ? <Icon name="check-circle" /> : (
          <button type="button" className={buttonClass("ghost", "sm")} aria-label={t("sources.upload.remove", { name: row.file.name })} onClick={onRemove} disabled={busy || s.state === "uploading"}>
            <Icon name="x" />
          </button>
        )}
      </div>
      <span className="sas-small sas-num" style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
        <span>{line}</span>
        {row.dateFrom === "file" && !dateTouched && !row.problem ? <span style={{ color: "var(--ink-muted)" }} data-date-from-file="">{t("sources.rec.date_from_file")}</span> : null}
      </span>
      {s.state === "uploading" ? <progress max={100} value={s.percent} style={{ width: "100%" }} /> : null}
      {error ? <span className="sas-small" role="alert" style={{ color: "var(--danger)", overflowWrap: "anywhere" }}>{error}</span> : null}
    </li>
  );
}


/** "about $0.05 for 12 minutes". */
function estimateLine(usdPerSecond: number | null, seconds: number | null): string | null {
  if (usdPerSecond === null || !seconds) return null;
  const usd = usdPerSecond * seconds;
  return t("sources.rec.estimate", { usd: usd < 0.01 ? "<$0.01" : `$${usd.toFixed(2)}`, minutes: String(Math.max(1, Math.round(seconds / 60))) });
}

/**
 * Add a call (Paste text / Upload transcript / Upload recording), with the use
 * confirmation. A recording goes from the browser straight to private Vercel
 * Blob (client upload: never through a function body), then is transcribed in
 * the background.
 */
export function CallForm({ slug, accept, id, recording, initialMode }: { slug: string; accept: string; id: string; recording?: RecordingLimits; initialMode?: "recording" }) {
  const [state, action, pending] = useActionState(addCallAction, idle);
  const [mode, setMode] = useState<"paste" | "file" | "recording">(initialMode === "recording" && recording ? "recording" : "paste");
  const [rec, setRec] = useState<{ file: File; seconds: number | null } | null>(null);
  const [recError, setRecError] = useState<string | null>(null);
  const [uploading, setUploading] = useState<number | null>(null);
  /** Several recordings at once: one row each (null: none or one file, the single flow). */
  const [rows, setRows] = useState<BatchRow[] | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchNote, setBatchNote] = useState<string | null>(null);
  /** Files left out of the last pick (over BATCH_MAX_FILES): an inline alert above the list while that list is shown. */
  const [batchDropped, setBatchDropped] = useState(0);
  const router = useRouter();
  const ref = useRef<HTMLFormElement>(null);
  const batch = mode === "recording" && rows !== null;
  // Only the valid rows not added yet are sent (and counted on the button); flagged rows never block them.
  const toSend = rows?.filter((r) => !r.problem && r.status.state !== "done") ?? [];
  const counts = batchCounts(rows ?? []);
  const recBlocked = mode === "recording" && (!!recording?.blockedReason || (batch ? !counts.toSend : !!recError));
  useReportState(ref, pending || uploading !== null || batchBusy, recBlocked, batch && counts.toSend > 1 ? t("sources.rec.add_n", { n: counts.toSend }) : undefined);

  const chooseRecording = async (file: File | undefined) => {
    setRecError(null);
    setRec(null);
    if (!file || !recording) return;
    if (file.size > recording.maxBytes) { setRecError(t("sources.rec.too_big", { name: file.name })); return; }
    const { seconds, unreadable } = await recordingSeconds(file);
    if (unreadable) { setRecError(t("sources.rec.not_amr", { name: file.name })); return; }
    if (seconds && seconds > recording.maxSeconds) { setRecError(t("sources.rec.too_long", { name: file.name })); return; }
    setRec({ file, seconds });
  };

  const chooseRecordings = async (list: File[]) => {
    setBatchNote(null);
    setBatchDropped(0);
    if (list.length <= 1 || !recording) { setRows(null); await chooseRecording(list[0]); return; }
    setRec(null);
    setRecError(null);
    const { files, dropped } = capBatch(list);
    setRows(await batchRows(files, recording));
    setBatchDropped(dropped);
  };

  const patchRow = (key: string, patch: Partial<BatchRow>) => setRows((rs) => rs?.map((r) => (r.key === key ? { ...r, ...patch } : r)) ?? null);

  /** Uploads the given rows one after another; the names and dates come from their inputs, the rep and consent from the form. */
  const submitBatch = async (form: HTMLFormElement, only?: string) => {
    if (!rows || !recording) return;
    const fd = new FormData(form);
    const consent = fd.get("consent") === "on";
    const rep = String(fd.get("rep") ?? "");
    const send = toSend.filter((r) => !only || r.key === only);
    if (!send.length) return;
    const files = new Map(send.map((r) => [r.key, r.file]));
    setRecError(null);
    setBatchNote(null);
    setBatchBusy(true);
    const result = await runRecordingBatch(
      send.map((r) => ({
        key: r.key, title: String(fd.get(`batch-title-${r.key}`) ?? r.name), callDate: String(fd.get(`batch-date-${r.key}`) ?? r.date),
        seconds: r.seconds, fileName: r.file.name, size: r.file.size, started: r.started,
      })),
      {
        start: (item) => startCallRecordingAction({
          slug, title: item.title, rep, callDate: item.callDate, consent, fileName: item.fileName, size: item.size, durationSec: item.seconds ?? 0,
        }),
        upload: (item, started, onProgress) => uploadRecording(slug, started, files.get(item.key)!, onProgress),
        finish: (sourceId) => finishCallRecordingAction({ slug, sourceId }),
      },
      { update: (key, status) => patchRow(key, { status }), started: (key, started) => patchRow(key, { started }) },
    );
    setBatchBusy(false);
    const total = (rows.filter((r) => r.status.state === "done").length) + result.added;
    const all = rows.filter((r) => !r.problem).length;
    if (!result.failed && !result.stopped && total === all) {
      router.push(`/app/${slug}/setup/sources?done=recordings&n=${total}`);
      return;
    }
    if (result.added) router.refresh();
    if (result.stopped) setRecError(result.stopped);
    setBatchNote(t("sources.rec.batch_result", { added: total, total: all }));
  };

  const submitRecording = async (form: HTMLFormElement) => {
    if (!rec || !recording) { setRecError(t("sources.rec.choose_first")); return; }
    const fd = new FormData(form);
    setRecError(null);
    setUploading(0);
    try {
      const started = await startCallRecordingAction({
        slug, title: String(fd.get("title") ?? ""), rep: String(fd.get("rep") ?? ""), callDate: String(fd.get("callDate") ?? ""),
        consent: fd.get("consent") === "on", fileName: rec.file.name, size: rec.file.size, durationSec: rec.seconds ?? 0,
      });
      if (started.error || !started.sourceId || !started.pathname) { setRecError(started.error ?? t("sources.rec.upload_failed")); setUploading(null); return; }
      await uploadRecording(slug, { sourceId: started.sourceId, pathname: started.pathname }, rec.file, (p) => setUploading(Math.round(p)));
      const finished = await finishCallRecordingAction({ slug, sourceId: started.sourceId });
      if (finished.error || !finished.href) { setRecError(finished.error ?? t("sources.rec.upload_failed")); setUploading(null); return; }
      router.push(finished.href);
    } catch {
      setRecError(t("sources.rec.upload_failed"));
      setUploading(null);
    }
  };

  const tab = (m: "paste" | "file" | "recording", label: string) => (
    <button
      type="button" aria-pressed={mode === m} onClick={() => setMode(m)} data-call-mode={m}
      className={buttonClass(mode === m ? "secondary" : "ghost", "sm")}
      style={mode === m ? { background: "var(--primary-soft)", borderColor: "var(--primary)", color: "var(--primary)" } : undefined}
    >
      {label}
    </button>
  );
  const batchSeconds = toSend.reduce((n, r) => n + (r.seconds ?? 0), 0);
  const estimate = batch ? estimateLine(recording?.usdPerSecond ?? null, batchSeconds) : rec ? estimateLine(recording?.usdPerSecond ?? null, rec.seconds) : null;
  return (
    <form
      ref={ref} id={id} action={action} className="sas-stack-4"
      onSubmit={(e) => {
        if (mode !== "recording") return;
        e.preventDefault();
        if (uploading !== null || batchBusy || !e.currentTarget.reportValidity()) return;
        if (batch) void submitBatch(e.currentTarget);
        else void submitRecording(e.currentTarget);
      }}
    >
      {hiddenSlug(slug)}
      <span className="sas-small">{t("sources.call.hint")}</span>
      <FormError state={mode === "recording" ? { error: recError } : state} id="src-call-err" />
      <CallMeta p="src-call" batch={batch} />
      <div role="group" aria-label={t("sources.call.how")} style={{ display: "inline-flex", gap: 4, alignSelf: "flex-start", flexWrap: "wrap" }}>
        {tab("paste", t("sources.call.mode_paste"))}
        {tab("file", t("sources.call.mode_file"))}
        {recording ? tab("recording", t("sources.rec.mode")) : null}
      </div>
      {recording ? (
        <div className="sas-input-group" hidden={mode !== "recording"} style={mode !== "recording" ? { display: "none" } : undefined} data-recording-input="">
          <label className="sas-input-label" htmlFor="src-call-rec">{t("sources.rec.file")}</label>
          {recording.blockedReason ? (
            <div className="sas-alert sas-alert--warning" role="status"><Icon name="alert-triangle" /><span>{recording.blockedReason}</span></div>
          ) : (
            <input
              className="sas-input" id="src-call-rec" type="file" accept={recording.accept} multiple style={{ height: "auto", padding: 6 }} disabled={mode !== "recording" || uploading !== null || batchBusy}
              aria-describedby="src-call-rec-hint" onChange={(e) => void chooseRecordings([...(e.currentTarget.files ?? [])])}
            />
          )}
          <span className="sas-hint" id="src-call-rec-hint">{t("sources.rec.types")} {t("sources.rec.limits")} {t("sources.rec.batch_cap", { n: BATCH_MAX_FILES })}</span>
          {batch ? <BatchCapAlert dropped={batchDropped} /> : null}
          {batch && rows ? (
            <ul className="sas-stack-2" style={{ listStyle: "none", margin: 0, padding: 0 }} aria-label={t("sources.upload.chosen")} data-recording-batch="">
              {rows.map((r) => (
                <BatchRowView
                  key={r.key} row={r} busy={batchBusy}
                  onRemove={() => setRows((rs) => { const next = rs?.filter((x) => x.key !== r.key) ?? []; return next.length ? next : null; })}
                  onRetry={() => { const form = ref.current; if (form && form.reportValidity()) void submitBatch(form, r.key); }}
                />
              ))}
            </ul>
          ) : null}
          {batchNote ? <span className="sas-small" role="status" data-batch-result="">{batchNote}</span> : null}
          {!batch && rec ? (
            <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 12px", border: "1px solid var(--line)", borderRadius: "var(--radius-md)" }} data-recording-chosen="">
              <Icon name="mic" />
              <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
                <span style={{ overflowWrap: "anywhere" }} dir="auto">{rec.file.name}</span>
                <span className="sas-small sas-num">{[sizeText(rec.file.size), rec.seconds ? formatClockShort(rec.seconds) : null].filter(Boolean).join(" · ")}</span>
              </span>
            </div>
          ) : null}
          {estimate ? <span className="sas-small" data-recording-estimate="">{estimate}</span> : null}
          {uploading !== null ? (
            <div className="sas-stack-2" role="status" aria-live="polite">
              <span className="sas-small">{t("sources.rec.uploading", { percent: String(uploading) })}</span>
              <progress max={100} value={uploading} style={{ width: "100%" }} />
            </div>
          ) : null}
        </div>
      ) : null}
      <div className="sas-input-group" hidden={mode !== "paste"} style={mode !== "paste" ? { display: "none" } : undefined}>
        <label className="sas-input-label" htmlFor="src-call-text">{t("sources.call.transcript")}</label>
        <textarea
          className="sas-textarea" id="src-call-text" name="text" rows={8} maxLength={400000} placeholder={t("sources.call.paste_placeholder")} dir="auto"
          aria-describedby="src-call-text-hint" disabled={mode !== "paste"}
        />
        <span className="sas-hint" id="src-call-text-hint">{t("sources.call.paste_hint")} {t("sources.call.file_types")}</span>
      </div>
      <div className="sas-input-group" hidden={mode !== "file"} style={mode !== "file" ? { display: "none" } : undefined}>
        <label className="sas-input-label" htmlFor="src-call-file">{t("sources.call.file")}</label>
        <input className="sas-input" id="src-call-file" name="file" type="file" accept={accept} style={{ height: "auto", padding: 6 }} disabled={mode !== "file"} />
      </div>
      <label className="sas-check">
        <input type="checkbox" name="consent" required />
        <span>{t("sources.call.consent")}</span>
      </label>
      <CallFooterNotes recording={mode === "recording"} />
      {batch ? <BatchFlaggedLine flagged={counts.flagged} /> : null}
    </form>
  );
}

/** "12:05" from seconds (the length of a chosen recording). */
function formatClockShort(sec: number): string {
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Rename any source: its name only. */
export function RenameForm({ slug, id, source }: { slug: string; id: string; source: { id: string; title: string } }) {
  const [state, action, pending] = useActionState(renameSourceAction, idle);
  const ref = useRef<HTMLFormElement>(null);
  useReportState(ref, pending);
  return (
    <form ref={ref} id={id} action={action} className="sas-stack-4">
      {hiddenSlug(slug, source.id)}
      <FormError state={state} id={`${id}-err`} />
      <div className="sas-input-group">
        <label className="sas-input-label" htmlFor="src-rename-title">{t("sources.rename.name")}</label>
        <input className="sas-input" id="src-rename-title" name="title" required maxLength={200} defaultValue={source.title} dir="auto" data-autofocus="" />
      </div>
    </form>
  );
}

/**
 * Plays the recording from a transcript line: a click on a link with
 * data-seek="<seconds>" moves the player there and plays (the link still
 * jumps to the line without JavaScript).
 */
export function SeekLinks({ player }: { player: string }) {
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const a = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-seek]");
      const audio = document.getElementById(player) as HTMLMediaElement | null;
      if (!a || !audio) return;
      const at = Number(a.dataset.seek);
      if (!Number.isFinite(at)) return;
      audio.currentTime = at;
      void audio.play().catch(() => undefined);
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, [player]);
  return null;
}

/** Edit a call: name, rep, date and the transcript (masked again on save). */
export function CallEditForm({ slug, id, source }: { slug: string; id: string; source: { id: string; title: string; rep?: string; callDate?: string; text: string } }) {
  const [state, action, pending] = useActionState(updateCallAction, idle);
  const ref = useRef<HTMLFormElement>(null);
  useReportState(ref, pending);
  return (
    <form ref={ref} id={id} action={action} className="sas-stack-4">
      {hiddenSlug(slug, source.id)}
      <FormError state={state} id={`${id}-err`} />
      <CallMeta p="src-call-e" title={source.title} rep={source.rep} callDate={source.callDate} />
      <div className="sas-input-group">
        <label className="sas-input-label" htmlFor="src-call-e-text">{t("sources.call.transcript")}</label>
        <textarea className="sas-textarea" id="src-call-e-text" name="text" rows={14} required maxLength={400000} defaultValue={source.text} dir="auto" aria-describedby="src-call-e-hint" />
        <span className="sas-hint" id="src-call-e-hint">{t("sources.call.paste_hint")}</span>
      </div>
      <InfoNote>{t("sources.call.masked")}</InfoNote>
    </form>
  );
}

/** While a source is being read, refresh the page every few seconds. */
export function RefreshWhileProcessing({ active }: { active: boolean }) {
  const router = useRouter();
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => router.refresh(), 4000);
    return () => clearInterval(id);
  }, [active, router]);
  return null;
}

/**
 * The analysis Start button: one click only. While the request is on its way it is
 * disabled and says "Starting…", so a second click cannot start the run again.
 */
export function StartAnalysisButton({ label }: { label: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className="sas-btn sas-btn--primary sas-btn--sm" disabled={pending} aria-disabled={pending} data-analyze-start="">
      {pending ? t("pipeline.confirm.starting") : label}
    </button>
  );
}
