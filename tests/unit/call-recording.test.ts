import { describe, expect, it } from "vitest";
import { transcriptionCostMicros, transcriptionModel, transcriptionUsdPerSecond } from "@/lib/ai/models";
import {
  defaultRep, estimateText, recordingContentType, RECORDING_ACCEPT, speakerName, speakerWords, turnsFrom, turnsToText,
} from "@/lib/sources/recording";
import { languageHint } from "@/lib/sources/recording-service";
import { gatewayTranscriber } from "@/lib/sources/transcriber";
import { parseTranscript } from "@/lib/sources/transcript";

describe("recording file types", () => {
  it("accepts mp3, m4a, wav, webm, ogg, mp4 (and a few more) by extension, nothing else", () => {
    expect(recordingContentType("Call.MP3")).toBe("audio/mpeg");
    expect(recordingContentType("a.m4a")).toBe("audio/mp4");
    expect(recordingContentType("a.wav")).toBe("audio/wav");
    expect(recordingContentType("a.webm")).toBe("audio/webm");
    expect(recordingContentType("a.ogg")).toBe("audio/ogg");
    expect(recordingContentType("zoom.mp4")).toBe("video/mp4");
    expect(recordingContentType("a.pdf")).toBeNull();
    expect(recordingContentType("mp3")).toBeNull();
    expect(RECORDING_ACCEPT).toContain(".m4a");
  });
});

describe("transcription model and price", () => {
  it("defaults to elevenlabs/scribe-v2 at the gateway price per second, overridable by env", () => {
    expect(transcriptionModel({})).toBe("elevenlabs/scribe-v2");
    expect(transcriptionModel({ TRANSCRIPTION_MODEL: " openai/whisper-1 " })).toBe("openai/whisper-1");
    expect(transcriptionUsdPerSecond("elevenlabs/scribe-v2", {})).toBe(0.000061112);
    expect(transcriptionUsdPerSecond("x/unknown", {})).toBeNull();
    expect(transcriptionUsdPerSecond("elevenlabs/scribe-v2", { AI_PRICES: JSON.stringify({ "elevenlabs/scribe-v2": { perSecond: 0.0001 } }) })).toBe(0.0001);
    expect(transcriptionCostMicros("elevenlabs/scribe-v2", 3600, {})).toBe(220003);
    expect(transcriptionCostMicros("x/unknown", 60, {})).toBeNull();
  });

  it("estimates 'about $0.04 for 12 min' before transcribing", () => {
    expect(estimateText(0.000061112, 720)).toEqual({ usd: "$0.04", minutes: 12 });
    expect(estimateText(0.000061112, 30)).toEqual({ usd: "<$0.01", minutes: 1 });
    expect(estimateText(null, 720)).toBeNull();
    expect(estimateText(0.0001, 0)).toBeNull();
  });

  it("the real transcriber refuses under the test runner (no paid call)", async () => {
    await expect(gatewayTranscriber({ VITEST: "true", AI_GATEWAY_API_KEY: "k" }).create({ model: "m", audio: new Uint8Array([1]), mediaType: "audio/mpeg", language: null }))
      .rejects.toThrow(/test runner/);
    await expect(gatewayTranscriber({}).create({ model: "m", audio: new Uint8Array([1]), mediaType: "audio/mpeg", language: null })).rejects.toThrow(/AI_GATEWAY_API_KEY/);
  });

  it("hints the language only when the account has one", () => {
    expect(languageHint(["he"])).toBe("he");
    expect(languageHint(["en"])).toBe("en");
    expect(languageHint(["he", "en"])).toBeNull();
    expect(languageHint([])).toBeNull();
  });
});

describe("transcript from a transcription result", () => {
  it("finds speaker-labelled words anywhere in the raw response (speaker, speaker_id or speakerId)", () => {
    expect(speakerWords({ a: { b: [{ text: "hi", start: 1, speaker: "A" }] } })).toEqual([{ text: "hi", start: 1, end: 1, speaker: "A" }]);
    expect(speakerWords({ words: [{ word: "hi", startSecond: 2, endSecond: 3, speakerId: 4 }] })).toEqual([{ text: "hi", start: 2, end: 3, speaker: "4" }]);
    expect(speakerWords({ words: [{ text: "hi", start: 1 }] })).toBeNull();
    expect(speakerWords(null)).toBeNull();
  });

  it("speakers in order of first words; Rep/Buyer for two once the rep is known, else Speaker N", () => {
    expect(speakerName(0, 2, 0)).toBe("Rep");
    expect(speakerName(1, 2, 0)).toBe("Buyer");
    expect(speakerName(1, 3, 0)).toBe("Speaker 2");
    expect(speakerName(0, 2, null)).toBe("Speaker 1");
    expect(defaultRep(2)).toBe(0);
    expect(defaultRep(3)).toBeNull();
    const out = {
      text: "", segments: [],
      raw: { words: [
        { text: "Shalom", start: 0.2, speaker: "s1" }, { text: "ma", start: 3, speaker: "s2" }, { text: "nishma", start: 3.3, speaker: "s2" },
        { text: "tov", start: 4, speaker: "s1" }, { text: "Hi", start: 6, speaker: "s3" },
      ] },
    };
    const { turns, speakers } = turnsFrom(out);
    expect(speakers).toBe(3);
    expect(turns).toEqual([
      { at: 0.2, speaker: 0, text: "Shalom" }, { at: 3, speaker: 1, text: "ma nishma" }, { at: 4, speaker: 0, text: "tov" }, { at: 6, speaker: 2, text: "Hi" },
    ]);
    expect(turnsToText(turns, speakers, 0)).toBe("00:00 Rep: Shalom\n00:03 Speaker 2: ma nishma\n00:04 Rep: tov\n00:06 Speaker 3: Hi");
  });

  it("splits a long monologue at a sentence end, so locators stay near the moment", () => {
    const words = Array.from({ length: 300 }, (_, i) => ({ text: i % 10 === 9 ? "end." : "word", start: i, speaker: "a" }));
    const { turns } = turnsFrom({ text: "", segments: [], raw: { words } });
    expect(turns.length).toBeGreaterThan(1);
    expect(turns.every((t) => t.speaker === 0)).toBe(true);
  });

  it("without speakers: segments with times; else words in 30-second parts; else the plain text", () => {
    expect(turnsFrom({ text: "x", segments: [{ text: " Hi ", startSecond: 3, endSecond: 4 }] }).turns).toEqual([{ at: 3, speaker: null, text: "Hi" }]);
    const words = [{ text: "a", startSecond: 0, endSecond: 1 }, { text: "b", startSecond: 10, endSecond: 11 }, { text: "c", startSecond: 31, endSecond: 32 }];
    expect(turnsFrom({ text: "", segments: [], words }).turns).toEqual([{ at: 0, speaker: null, text: "a b" }, { at: 31, speaker: null, text: "c" }]);
    expect(turnsFrom({ text: "plain", segments: [] })).toEqual({ turns: [], speakers: 0 });
    expect(turnsToText([], 0, null, "  plain text  ")).toBe("plain text");
  });

  it("goes through the same parse and mask as a typed transcript", () => {
    const text = turnsToText([{ at: 5, speaker: 0, text: "Mail me at dana@x.co.il" }, { at: 9, speaker: 1, text: "Card 4580 1234 5678 9012" }], 2, 0);
    const r = parseTranscript(text);
    expect(r.sections).toEqual([
      { locator: "00:05", heading: "Rep", text: "Mail me at [email]" },
      { locator: "00:09", heading: "Buyer", text: "Card [card number]" },
    ]);
  });
});
