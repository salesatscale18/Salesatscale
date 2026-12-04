/**
 * Natural voice (NATURAL_VOICE_FOR_BUYER_CALLS off: test calls only): the ElevenLabs steadiness a call speaks with,
 * and the style line for models that speak themselves. Pure.
 */
import { describe, expect, it } from "vitest";
import { callElevenStability, NATURAL_ELEVEN_STABILITY, NATURAL_VOICE_FOR_BUYER_CALLS, naturalVoiceFor, paceInstruction } from "@/lib/voice/settings";
import { DEFAULT_ELEVEN_STABILITY } from "@/lib/voice-rt-eleven/catalog";
import { PIPELINE_VOICE_STABILITY } from "@/lib/voice-pipeline/models";
import { NATURAL_VOICE_LINE, NO_INTERNALS_LINE, withNaturalVoice } from "@/lib/voice-guarded/instructions";

describe("natural voice", () => {
  it("the switch: test calls, and buyer calls with the lean prompt (4 Dec 2026); the catalog default stays Steady", () => {
    expect(NATURAL_VOICE_FOR_BUYER_CALLS).toBe(true);
    expect(naturalVoiceFor(true)).toBe(true);
    expect(naturalVoiceFor(false)).toBe(true);
    expect(naturalVoiceFor(false, false)).toBe(false);
    expect(DEFAULT_ELEVEN_STABILITY).toBe(1);
    expect(PIPELINE_VOICE_STABILITY).toBe(1);
    expect(NATURAL_ELEVEN_STABILITY).toBe(0.5);
  });

  it("the steadiness: none stored → Natural on a test call and a buyer call (the default with the buyers' switch off); a stored one is always kept", () => {
    expect(callElevenStability(null, true)).toBe(0.5);
    expect(callElevenStability({} as never, true)).toBe(0.5);
    expect(callElevenStability(null, false)).toBe(0.5);
    expect(callElevenStability(null, false, false)).toBe(1);
    expect(callElevenStability(null, false, true)).toBe(0.5);
    for (const s of [0, 0.5, 1] as const) {
      expect(callElevenStability({ elevenStability: s } as never, true)).toBe(s);
      expect(callElevenStability({ elevenStability: s } as never, false)).toBe(s);
    }
    // An invalid stored value is no choice.
    expect(callElevenStability({ elevenStability: 0.3 } as never, true)).toBe(0.5);
  });

  it("the style line: no quoted examples, placed after the line about internals; the pace lines unchanged", () => {
    expect(NATURAL_VOICE_LINE).not.toMatch(/["“”]/);
    expect(withNaturalVoice(`a\n${NO_INTERNALS_LINE}\nb`)).toBe(`a\n${NO_INTERNALS_LINE}\n${NATURAL_VOICE_LINE}\nb`);
    expect(withNaturalVoice("x")).toBe(`x\n${NATURAL_VOICE_LINE}`);
    expect(paceInstruction("faster")).toBe("- Speak at a brisk pace, without rushing the numbers.");
    expect(paceInstruction("slower")).toBe("- Speak a little slower than usual, with clear pauses between sentences.");
  });
});
