/**
 * The route handlers' logic for call recordings, testable without Next:
 * every one resolves the signed-in user's access to the account first
 * (membership, or a super admin acting as) and answers 404 otherwise, the
 * same for "no such account", "not yours" and "no such source".
 * - recordingUploadGrant: the Blob client-upload token (handleUpload).
 * - playRecording: streams the private recording (Range passed through), never a public URL.
 * - transcriptDownload: the transcript as a TXT file.
 */
import type { Db } from "@/db/types";
import type { User } from "@/db/schema";
import { resolveAccountAccess } from "@/lib/accounts/service";
import { isUuid } from "@/lib/security/ids";
import { storedFileOf } from "./blob";
import { authorizeRecordingUpload, recordingStore, type RecordingDeps, type RecordingStore, type UploadGrant } from "./recording-service";
import { getSource, listSections, SourceInputError } from "./service";
import { transcriptToText } from "./transcript";

const notFound = () => new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });

/** The upload token's limits, or a SourceInputError (refused: no access, not expected, Preview). */
export async function recordingUploadGrant(
  db: Db, user: User | null, slug: string, pathname: string, clientPayload: string | null, deps: RecordingDeps = {},
): Promise<UploadGrant> {
  const access = user ? await resolveAccountAccess(db, user, slug) : null;
  if (!access) throw new SourceInputError("This upload is not allowed.");
  return authorizeRecordingUpload(db, access.account.id, pathname, clientPayload, deps);
}

/** A file name safe in a Content-Disposition header (ASCII, quotes dropped), plus the UTF-8 form. */
function disposition(kind: "inline" | "attachment", name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_").slice(0, 150) || "file";
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name.slice(0, 150))}`;
}

/** Streams a call's recording to a member of its account. */
export async function playRecording(
  db: Db, user: User | null, slug: string, sourceId: string, range: string | null, store: RecordingStore | null = recordingStore(),
): Promise<Response> {
  const access = user ? await resolveAccountAccess(db, user, slug) : null;
  if (!access || !isUuid(sourceId)) return notFound();
  const src = await getSource(db, access.account.id, sourceId);
  const file = storedFileOf(src?.origin);
  if (!src || src.kind !== "call" || !file || !store) return notFound();
  const r = await store.stream(file.blobPath, range && /^bytes=\d*-\d*$/.test(range) ? range : null);
  if (!r) return notFound();
  const headers = new Headers({
    "Content-Type": file.contentType || r.headers.contentType || "application/octet-stream",
    "Content-Disposition": disposition("inline", src.origin.fileName ?? "recording"),
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  if (r.headers.contentLength) headers.set("Content-Length", r.headers.contentLength);
  if (r.headers.contentRange) headers.set("Content-Range", r.headers.contentRange);
  return new Response(r.body, { status: r.status, headers });
}

/** The transcript of a call as a TXT download ("00:04 Rep: …" per line). */
export async function transcriptDownload(db: Db, user: User | null, slug: string, sourceId: string): Promise<Response> {
  const access = user ? await resolveAccountAccess(db, user, slug) : null;
  if (!access || !isUuid(sourceId)) return notFound();
  const src = await getSource(db, access.account.id, sourceId);
  if (!src || src.kind !== "call") return notFound();
  const text = transcriptToText(await listSections(db, access.account.id, src.id));
  const name = `${src.title.replace(/\.[a-z0-9]{2,4}$/i, "")} transcript.txt`;
  return new Response(`${text}\n`, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Disposition": disposition("attachment", name),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
