/**
 * AMR call recordings: the length from the frames (NB and WB, a file cut
 * short, a wrong header), the 3GP wrap (same frames, a well-formed index),
 * what the model gets (prepareAudio) and the media type transcribe() sends.
 */
import { describe, expect, it } from "vitest";
import { amrInfo, amrKind, amrTo3gp } from "@/lib/sources/amr";
import { isAmrContentType, recordingContentType, RECORDING_ACCEPT, RECORDING_CONTENT_TYPES } from "@/lib/sources/recording";
import { prepareAudio } from "@/lib/sources/recording-service";
import { transcribeAudioArgs } from "@/lib/sources/transcriber";

const NB = [13, 14, 16, 18, 20, 21, 27, 32, 6, 1, 1, 1, 1, 1, 1, 1];
const WB = [18, 24, 33, 37, 41, 47, 51, 59, 61, 6, 1, 1, 1, 1, 1, 1];

/** An AMR file of the given frame types (payload bytes are filler). */
function amr(kind: "nb" | "wb", types: number[]): Uint8Array {
  const out: number[] = [...(kind === "wb" ? "#!AMR-WB\n" : "#!AMR\n")].map((c) => c.charCodeAt(0));
  for (const ft of types) {
    out.push((ft << 3) | 0x04);
    for (let i = 1; i < (kind === "wb" ? WB : NB)[ft]; i++) out.push((i * 37) & 0xff);
  }
  return new Uint8Array(out);
}

/** Top-level and nested boxes of an ISO file: path → [offset, size]. */
function boxes(b: Uint8Array, from = 0, to = b.length, prefix = "", out = new Map<string, [number, number]>()) {
  const containers = new Set(["moov", "trak", "mdia", "minf", "stbl", "dinf"]);
  let at = from;
  while (at + 8 <= to) {
    const size = ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
    const type = String.fromCharCode(...b.subarray(at + 4, at + 8));
    const path = prefix ? `${prefix}/${type}` : type;
    out.set(path, [at, size]);
    if (containers.has(type)) boxes(b, at + 8, at + size, path, out);
    if (size < 8) break;
    at += size;
  }
  return out;
}
const u32 = (b: Uint8Array, at: number) => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;

describe("AMR length from the frames", () => {
  it("AMR-NB: 20 ms per frame whatever the mode, silence (SID) and no-data frames included", () => {
    const file = amr("nb", [7, 7, 0, 4, 8, 15, ...new Array(244).fill(7)]);
    expect(amrKind(file)).toBe("nb");
    expect(amrInfo(file)).toEqual({ kind: "nb", headerBytes: 6, frames: 250, seconds: 5, truncated: false });
  });

  it("AMR-WB: its own frame sizes and header", () => {
    const file = amr("wb", [8, 2, 0, 9, 15, ...new Array(2995).fill(8)]);
    expect(amrInfo(file)).toEqual({ kind: "wb", headerBytes: 9, frames: 3000, seconds: 60, truncated: false });
    // Read with NB sizes it would be a different length: the header decides.
    expect(amrInfo(file)?.kind).toBe("wb");
  });

  it("a file cut short counts only its complete frames", () => {
    const full = amr("nb", new Array(100).fill(7));
    const cut = full.subarray(0, full.length - 10);
    expect(amrInfo(cut)).toMatchObject({ frames: 99, seconds: 1.98, truncated: true });
    expect(amrInfo(amr("nb", []))).toMatchObject({ frames: 0, seconds: 0, truncated: false });
  });

  it("not AMR: a wrong or multi-channel header, or another format", () => {
    expect(amrInfo(new TextEncoder().encode("#!AMR_MC1.0\n\u0000\u0000\u0000\u0001"))).toBeNull();
    expect(amrInfo(new TextEncoder().encode("ID3\u0004 an mp3"))).toBeNull();
    expect(amrInfo(new TextEncoder().encode("#!AM"))).toBeNull();
    expect(amrInfo(new Uint8Array())).toBeNull();
  });
});

describe("AMR in a 3GP file", () => {
  it("keeps the frames byte for byte, with one sample of 20 ms per frame", () => {
    const types = [7, 7, 0, 8, 15, 7];
    const file = amr("nb", types);
    const g = amrTo3gp(file)!;
    const map = boxes(g);
    expect([...map.keys()].slice(0, 3)).toEqual(["ftyp", "mdat", "moov"]);
    expect(String.fromCharCode(...g.subarray(8, 12))).toBe("3gp4");
    const [mdatAt, mdatSize] = map.get("mdat")!;
    expect([...g.subarray(mdatAt + 8, mdatAt + mdatSize)]).toEqual([...file.subarray(6)]);
    // The chunk offset points at the first frame; one size per frame.
    const [stcoAt] = map.get("moov/trak/mdia/minf/stbl/stco")!;
    expect(u32(g, stcoAt + 16)).toBe(mdatAt + 8);
    const [stszAt] = map.get("moov/trak/mdia/minf/stbl/stsz")!;
    expect(u32(g, stszAt + 16)).toBe(types.length);
    expect(types.map((_, i) => u32(g, stszAt + 20 + i * 4))).toEqual(types.map((ft) => NB[ft]));
    // Timescale 8000, 160 per frame: the length is the frames' length.
    const [mdhdAt] = map.get("moov/trak/mdia/mdhd")!;
    expect(u32(g, mdhdAt + 20)).toBe(8000);
    expect(u32(g, mdhdAt + 24)).toBe(types.length * 160);
    const [stsdAt] = map.get("moov/trak/mdia/minf/stbl/stsd")!;
    expect(String.fromCharCode(...g.subarray(stsdAt + 20, stsdAt + 24))).toBe("samr");
  });

  it("AMR-WB uses sawb at 16 kHz; not AMR or no frames: null", () => {
    const g = amrTo3gp(amr("wb", new Array(50).fill(8)))!;
    const map = boxes(g);
    const [stsdAt] = map.get("moov/trak/mdia/minf/stbl/stsd")!;
    expect(String.fromCharCode(...g.subarray(stsdAt + 20, stsdAt + 24))).toBe("sawb");
    const [mdhdAt] = map.get("moov/trak/mdia/mdhd")!;
    expect(u32(g, mdhdAt + 20)).toBe(16000);
    expect(u32(g, mdhdAt + 24)).toBe(50 * 320);
    expect(amrTo3gp(amr("nb", []))).toBeNull();
    expect(amrTo3gp(new TextEncoder().encode("RIFF....WAVE"))).toBeNull();
  });
});

describe("AMR as an accepted recording type", () => {
  it("accepts .amr, .awb, .3gp and .3ga, with the upload token's content types", () => {
    expect(recordingContentType("Call 2026-12-05.AMR")).toBe("audio/amr");
    expect(recordingContentType("a.awb")).toBe("audio/amr-wb");
    expect(recordingContentType("a.3gp")).toBe("video/3gpp");
    expect(recordingContentType("a.3ga")).toBe("audio/3gpp");
    expect(RECORDING_ACCEPT).toContain(".amr");
    expect(RECORDING_CONTENT_TYPES).toEqual(expect.arrayContaining(["audio/amr", "audio/amr-wb", "audio/3gpp", "video/3gpp"]));
    expect(isAmrContentType("audio/amr-wb")).toBe(true);
    expect(isAmrContentType("audio/mpeg")).toBe(false);
  });

  it("the model gets AMR as 3GP (audio/3gpp) after its length is counted; other types as stored", () => {
    const file = amr("nb", new Array(500).fill(7));
    const p = prepareAudio(file, "audio/amr", "call.amr");
    expect(p).toMatchObject({ mediaType: "audio/3gpp", seconds: 10 });
    expect("audio" in p && String.fromCharCode(...p.audio.subarray(4, 8))).toBe("ftyp");
    expect(prepareAudio(new Uint8Array([1, 2, 3]), "audio/amr", "x.amr")).toEqual({ error: "x.amr: this is not a readable AMR recording." });
    expect(prepareAudio(amr("nb", new Array(90 * 60 * 50 + 1).fill(7)), "audio/amr", "long.amr")).toEqual({ error: "long.amr: the recording is longer than 90 minutes." });
    const mp3 = new Uint8Array([0x49, 0x44, 0x33]);
    expect(prepareAudio(mp3, "audio/mpeg", "a.mp3")).toEqual({ audio: mp3, mediaType: "audio/mpeg" });
  });

  it("transcribe() is told audio/3gpp through an in-memory download; other types are sent as bytes, as before", async () => {
    const audio = new Uint8Array([1, 2, 3]);
    expect(transcribeAudioArgs({ audio, mediaType: "audio/mpeg" })).toEqual({ audio });
    const args = transcribeAudioArgs({ audio, mediaType: "audio/3gpp" });
    expect(args.audio).toBeInstanceOf(URL);
    expect("download" in args && (await args.download())).toEqual({ data: audio, mediaType: "audio/3gpp" });
  });
});
