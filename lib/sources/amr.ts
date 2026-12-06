/**
 * AMR call recordings (owner request, 6 Dec 2026). Phone call recorders save
 * AMR-NB ("#!AMR\n") or AMR-WB ("#!AMR-WB\n") files: a header, then frames of
 * 20 ms each whose size follows from the frame type in their first byte
 * (RFC 4867 §5, storage format). Pure and dependency-free, so the browser and
 * the server use the same code:
 * - amrInfo: the length without decoding (browsers cannot decode AMR, so the
 *   usual media-metadata read gives nothing).
 * - amrTo3gp: the same frames in a 3GP file (3GPP TS 26.244: sample entry
 *   "samr"/"sawb" + "damr"), byte for byte, no decoding. The transcription
 *   provider documents 3GPP among its input formats, not raw AMR.
 */

/** Frame sizes in bytes, header byte included, by frame type 0–15 (RFC 4867 / 3GPP TS 26.101, 26.201). */
const NB_SIZES = [13, 14, 16, 18, 20, 21, 27, 32, 6, 1, 1, 1, 1, 1, 1, 1];
const WB_SIZES = [18, 24, 33, 37, 41, 47, 51, 59, 61, 6, 1, 1, 1, 1, 1, 1];
const NB_MAGIC = "#!AMR\n";
const WB_MAGIC = "#!AMR-WB\n";
const FRAME_SEC = 0.02;

export type AmrKind = "nb" | "wb";
export type AmrInfo = {
  kind: AmrKind;
  /** Bytes of the file header ("#!AMR\n": 6, "#!AMR-WB\n": 9). */
  headerBytes: number;
  /** Complete frames (each 20 ms). */
  frames: number;
  seconds: number;
  /** The file ends inside a frame (cut short): the partial frame is not counted. */
  truncated: boolean;
};

function startsWith(bytes: Uint8Array, magic: string): boolean {
  if (bytes.length < magic.length) return false;
  for (let i = 0; i < magic.length; i++) if (bytes[i] !== magic.charCodeAt(i)) return false;
  return true;
}

/** The AMR kind from the first bytes, or null (not single-channel AMR: the multi-channel "#!AMR_MC1.0" forms are not supported). */
export function amrKind(bytes: Uint8Array): AmrKind | null {
  return startsWith(bytes, WB_MAGIC) ? "wb" : startsWith(bytes, NB_MAGIC) ? "nb" : null;
}

/** Walks the frames: calls `each(offset, size)` for every complete frame. */
function walk(bytes: Uint8Array, kind: AmrKind, each?: (offset: number, size: number) => void): { frames: number; truncated: boolean } {
  const sizes = kind === "wb" ? WB_SIZES : NB_SIZES;
  let at = kind === "wb" ? WB_MAGIC.length : NB_MAGIC.length;
  let frames = 0;
  while (at < bytes.length) {
    const size = sizes[(bytes[at] >> 3) & 0x0f];
    if (at + size > bytes.length) return { frames, truncated: true };
    each?.(at, size);
    at += size;
    frames++;
  }
  return { frames, truncated: false };
}

/** The length of an AMR file from its frames (20 ms each), or null when it is not AMR. */
export function amrInfo(bytes: Uint8Array): AmrInfo | null {
  const kind = amrKind(bytes);
  if (!kind) return null;
  const { frames, truncated } = walk(bytes, kind);
  return { kind, headerBytes: kind === "wb" ? WB_MAGIC.length : NB_MAGIC.length, frames, seconds: Math.round(frames * FRAME_SEC * 100) / 100, truncated };
}

/* ------------------------------------------------------------------------- */
/* 3GP container (ISO base media file format)                                */
/* ------------------------------------------------------------------------- */

const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const u16 = (n: number) => [(n >>> 8) & 0xff, n & 0xff];
const fourcc = (s: string) => [...s].map((c) => c.charCodeAt(0));
const zeros = (n: number) => new Array<number>(n).fill(0);

/** A box: size, type, payload (number arrays and byte arrays). */
function box(type: string, ...parts: (number[] | Uint8Array)[]): Uint8Array {
  const len = 8 + parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(len);
  out.set([...u32(len), ...fourcc(type)], 0);
  let at = 8;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
const fullBox = (type: string, version: number, flags: number, ...parts: (number[] | Uint8Array)[]) =>
  box(type, [version, (flags >>> 16) & 0xff, (flags >>> 8) & 0xff, flags & 0xff], ...parts);
const MATRIX = [...u32(0x00010000), ...u32(0), ...u32(0), ...u32(0), ...u32(0x00010000), ...u32(0), ...u32(0), ...u32(0), ...u32(0x40000000)];

/**
 * The AMR file's frames in a 3GP file (ftyp, mdat, moov; one sample per
 * frame), or null when it is not AMR or has no complete frame. The audio is
 * not decoded or changed: the result is the input's size plus about 4 bytes
 * per frame of index.
 */
export function amrTo3gp(bytes: Uint8Array): Uint8Array | null {
  const kind = amrKind(bytes);
  if (!kind) return null;
  const sizes: number[] = [];
  let first = -1;
  let last = -1;
  walk(bytes, kind, (offset, size) => { if (first < 0) first = offset; last = offset + size; sizes.push(size); });
  if (!sizes.length) return null;
  const rate = kind === "wb" ? 16000 : 8000;
  const delta = kind === "wb" ? 320 : 160;
  const mediaDuration = sizes.length * delta;
  const ms = Math.round((sizes.length * FRAME_SEC) * 1000);

  const ftyp = box("ftyp", fourcc("3gp4"), u32(0), fourcc("3gp4"), fourcc("isom"));
  const payload = bytes.subarray(first, last);
  const mdatHeader = new Uint8Array([...u32(8 + payload.length), ...fourcc("mdat")]);
  const chunkOffset = ftyp.length + mdatHeader.length;

  const mvhd = fullBox("mvhd", 0, 0, u32(0), u32(0), u32(1000), u32(ms), u32(0x00010000), u16(0x0100), zeros(10), MATRIX, zeros(24), u32(2));
  const tkhd = fullBox("tkhd", 0, 7, u32(0), u32(0), u32(1), u32(0), u32(ms), zeros(8), u16(0), u16(0), u16(0x0100), u16(0), MATRIX, u32(0), u32(0));
  const mdhd = fullBox("mdhd", 0, 0, u32(0), u32(0), u32(rate), u32(mediaDuration), u16(0x55c4), u16(0));
  const hdlr = fullBox("hdlr", 0, 0, u32(0), fourcc("soun"), zeros(12), [...fourcc("SoundHandler"), 0]);
  const smhd = fullBox("smhd", 0, 0, u16(0), u16(0));
  const dinf = box("dinf", fullBox("dref", 0, 0, u32(1), fullBox("url ", 0, 1)));
  // damr: vendor, decoder version, mode set (all modes), mode change period, frames per sample.
  const damr = box("damr", fourcc("    "), [0], u16(kind === "wb" ? 0x01ff : 0x81ff), [0], [1]);
  const entry = box(kind === "wb" ? "sawb" : "samr", zeros(6), u16(1), zeros(8), u16(2), u16(16), u16(0), u16(0), u32(rate * 65536), damr);
  const stsd = fullBox("stsd", 0, 0, u32(1), entry);
  const stts = fullBox("stts", 0, 0, u32(1), u32(sizes.length), u32(delta));
  const stsc = fullBox("stsc", 0, 0, u32(1), u32(1), u32(sizes.length), u32(1));
  const sizeTable = new Uint8Array(sizes.length * 4);
  sizes.forEach((s, i) => sizeTable.set(u32(s), i * 4));
  const stsz = fullBox("stsz", 0, 0, u32(0), u32(sizes.length), sizeTable);
  const stco = fullBox("stco", 0, 0, u32(1), u32(chunkOffset));
  const stbl = box("stbl", stsd, stts, stsc, stsz, stco);
  const moov = box("moov", mvhd, box("trak", tkhd, box("mdia", mdhd, hdlr, box("minf", smhd, dinf, stbl))));

  const out = new Uint8Array(ftyp.length + mdatHeader.length + payload.length + moov.length);
  let at = 0;
  for (const part of [ftyp, mdatHeader, payload, moov]) { out.set(part, at); at += part.length; }
  return out;
}
