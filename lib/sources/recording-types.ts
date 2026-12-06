/**
 * Call recordings: the limits and accepted file types, shared by the browser
 * (no server imports here) and the server. lib/sources/recording.ts re-exports them.
 */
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
  // Phone call recorders (owner request, 6 Dec 2026). AMR is wrapped in 3GP before transcription (lib/sources/amr.ts).
  amr: "audio/amr",
  awb: "audio/amr-wb",
  "3gp": "video/3gpp",
  "3ga": "audio/3gpp",
};

/** AMR content types: the length comes from the frames (browsers cannot read it) and the audio goes to the model as 3GP. */
export const AMR_CONTENT_TYPES = ["audio/amr", "audio/amr-wb"] as const;
export const isAmrContentType = (type: string | null | undefined): boolean => !!type && (AMR_CONTENT_TYPES as readonly string[]).includes(type);

/** Content types and extensions browsers cannot play (AMR, 3GP): the source page shows no player for them. */
const NO_PLAYBACK_CONTENT_TYPES = ["audio/amr", "audio/amr-wb", "audio/x-amr", "audio/amr-nb", "audio/3gpp", "video/3gpp"];
const NO_PLAYBACK_EXTENSIONS = ["amr", "awb", "3gp", "3ga"];

/** Whether a stored recording can play in the browser, by its content type or, failing that, its file name's extension. */
export function playsInBrowser(contentType: string | null | undefined, fileName: string | null | undefined): boolean {
  const type = (contentType ?? "").split(";")[0].trim().toLowerCase();
  if (NO_PLAYBACK_CONTENT_TYPES.includes(type)) return false;
  const ext = (fileName ?? "").toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
  return !NO_PLAYBACK_EXTENSIONS.includes(ext);
}

/** Content types the upload token allows (browsers name the same file differently). */
export const RECORDING_CONTENT_TYPES = [
  ...new Set([
    ...Object.values(RECORDING_TYPES),
    "audio/mp3", "audio/x-m4a", "audio/m4a", "audio/x-wav", "audio/wave", "audio/vnd.wave", "video/webm",
    "audio/opus", "audio/x-aac", "audio/x-flac", "application/ogg", "video/ogg",
    "audio/3gpp", "audio/x-amr", "audio/amr-nb",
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
