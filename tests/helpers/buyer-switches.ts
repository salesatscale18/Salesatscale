/**
 * The buyer-call switches of lib/voice/settings.ts flipped back (owner decision of 4 Dec 2026 rolled back:
 * VOICE_LEAN_PROMPT_FOR_BUYER_CALLS and CALL_WIRING_V2_FOR_BUYER_CALLS off, so LEAN_BUYER_CALLS and every constant
 * derived from it are off), for a test file's vi.mock of "@/lib/voice/settings":
 *
 *   vi.mock("@/lib/voice/settings", async (importOriginal) =>
 *     (await import("../helpers/buyer-switches")).buyerSwitchesOff(await importOriginal()));
 *
 * The settings' own functions read their constants inside the module, so the ones whose default follows a buyer
 * switch are rebound here with the switch off. Modules that derive their own constant from LEAN_BUYER_CALLS (parallel
 * tool calls, ElevenLabs speech, the desktop audio route) read it from this mock. Test calls are not affected.
 * The suites that pinned "a buyer call as before" keep pinning it this way: they are the rollback's proof.
 */
import type * as Settings from "@/lib/voice/settings";

type S = typeof Settings;

export function buyerSwitchesOff(real: S): S {
  return {
    ...real,
    CALL_WIRING_V2_FOR_BUYER_CALLS: false,
    VOICE_LEAN_PROMPT_FOR_BUYER_CALLS: false,
    LEAN_BUYER_CALLS: false,
    ELEVEN_REALTIME_FOR_BUYER_CALLS: false,
    GEMINI_TURN_TAKING_FOR_BUYER_CALLS: false,
    SMART_TURN_END_FOR_BUYER_CALLS: false,
    THINKING_EFFORT_FOR_BUYER_CALLS: false,
    ONE_VOICE_QUEUE_FOR_BUYER_CALLS: false,
    LANGUAGE_LOCK_FOR_BUYER_CALLS: false,
    NATURAL_VOICE_FOR_BUYER_CALLS: false,
    FREE_RECORDING_NOTICE_FOR_BUYER_CALLS: false,
    callWiringV2For: (isTest, forBuyers = false) => real.callWiringV2For(isTest, forBuyers),
    leanSalesFor: (isTest, forBuyers = false) => real.leanSalesFor(isTest, forBuyers),
    oneVoiceQueueFor: (isTest, forBuyers = false) => real.oneVoiceQueueFor(isTest, forBuyers),
    languageLockFor: (isTest, forBuyers = false) => real.languageLockFor(isTest, forBuyers),
    naturalVoiceFor: (isTest, forBuyers = false) => real.naturalVoiceFor(isTest, forBuyers),
    freeRecordingNoticeFor: (isTest, forBuyers = false) => real.freeRecordingNoticeFor(isTest, forBuyers),
    voiceLeanFor: (isTest, marked, forBuyers = false, forTests = real.VOICE_LEAN_FOR_TEST_CALLS) => real.voiceLeanFor(isTest, marked, forBuyers, forTests),
    callElevenStability: (stored, isTest, forBuyers = false) => real.callElevenStability(stored, isTest, forBuyers),
    callTurnExtras: (s, modelId, isTest, forBuyers = {}) => real.callTurnExtras(s, modelId, isTest, { gemini: false, smart: false, thinking: false, ...forBuyers }),
  };
}
