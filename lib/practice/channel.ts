/**
 * The conversation channel of a Simulation room session (lib/practice). A dependency-free module, so the seller
 * agent's shared code (turn, inbox, test lab, written opener, voice) can refuse or leave out practice conversations
 * without importing the practice code. "simulator" means something else (simulated buyer links, lib/simulator).
 */
export const PRACTICE_CHANNEL = "practice";

/** True for a Simulation room conversation: nothing of the selling agent runs on it or lists it. */
export const isPracticeChannel = (channel: string | null | undefined): boolean => channel === PRACTICE_CHANNEL;

/**
 * The first sentence of a practice call's instructions (lib/practice/prompts.ts buyerSystemPrompt, channel "call").
 * The free scripted voice model (lib/voice/scripted-realtime.ts) plays its practice script when it sees it.
 */
export const PRACTICE_CALL_MARKER = "You are playing a buyer in a sales practice call.";
