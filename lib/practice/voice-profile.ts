/**
 * Simulation room, voice (phase 2): the model side of a practice call. The person at the microphone is the
 * salesperson; the realtime voice model plays the session's buyer persona. The call runs on today's voice engine
 * (lib/voice/engine.ts VoiceEngine) with this profile, so the wiring, settings and fixes of real calls (connection,
 * standby, recording, ElevenLabs speech, limits, cost) are shared. `rolePlay` switches off what only a selling call
 * does: no tools, no spoken recording notice, no opt-out or card replies, no language notes, the mic line stored as the
 * person's ("human") and the model's as the buyer's ("buyer"), no agent version on it, no lead status change.
 *
 * On the wire the protocol roles stay as they are: "buyer" is the mic, "agent" the model. The instructions are the
 * session's buyer prompt for a call (lib/practice/recipe-prompts.ts sessionBuyerPrompt, channel "call": a version 2
 * recipe's, or a version 1 persona's) plus a short call block and, when
 * the session already has lines (an earlier call, a reconnect or a wake), what was said so far, relabelled.
 */
import type { VoiceProfile } from "@/lib/voice/engine";
import type { VoiceCallContext } from "@/lib/voice/instructions";
import { cleanTranscript } from "@/lib/voice/transcript-clean";
import { languageName } from "@/lib/agent/core/names";
import { sessionBuyerPrompt } from "./recipe-prompts";
import { CHARACTERS } from "./characters";
import { isRecipe } from "./types";
import { practiceLines, practiceSessionByConversation } from "./service";

/** What the persona says when it picks up, by session language (others: English, with the language named). */
const PICK_UP: Record<string, string> = { en: "Hello?", he: "הלו?" };

/** The pick-up: the persona answers the phone (the scripted model speaks the quoted text). */
export function practicePickUpPrompt(language: string): string {
  const word = PICK_UP[language];
  return word
    ? `The salesperson is calling you and you pick up the phone. Say only: "${word}"`
    : `The salesperson is calling you and you pick up the phone. Say only what a person says when picking up the phone, in ${languageName(language)}, such as "Hello?" in English.`;
}

/**
 * Asked for when the call's time limit is near (replaces the selling call's "offer to continue in the chat"), in the
 * session's language (the engine passes the call's language, which on a practice call is always the session's).
 */
export function practiceLimitPrompt(language: string): string {
  return `The call is about to end. Say in one short sentence, in ${languageName(language)}, in character, that you have to go.`;
}

/** Lines of the session shown to the model as what was said so far (the newest). */
const RECAP_LINES = 60;

/** What was said so far, relabelled for the persona: the person is "Salesperson", the persona "You". */
export function practiceRecap(lines: readonly { actor: string; body: string }[]): string | null {
  const out = lines
    .filter((l) => (l.actor === "human" || l.actor === "buyer") && l.body.trim())
    .slice(-RECAP_LINES)
    .map((l) => `${l.actor === "human" ? "Salesperson" : "You"}: ${l.body.trim()}`);
  return out.length ? out.join("\n") : null;
}

/** The call block after the persona sheet. */
function callBlock(recap: string | null): string {
  const lines = [
    "On this call",
    "- The salesperson phoned you and you picked up. Wait for them to say who they are and why they call.",
    "- Speak as a person on the phone: no lists, no headings, no symbols. Say numbers the way a person says them.",
  ];
  if (!recap) return lines.join("\n");
  return `${lines.join("\n")}
- You have already spoken with this salesperson in this practice: what was said is below. Remember it and stay consistent with it; do not repeat a greeting you already gave.

What was said so far
${recap}`;
}

/** The instructions and context of one practice call connection (the first, a reconnect or a wake). */
export async function loadPracticeCallInstructions(
  db: Parameters<VoiceProfile["loadInstructions"]>[0],
  a: Parameters<VoiceProfile["loadInstructions"]>[1],
  opts: Parameters<VoiceProfile["loadInstructions"]>[2],
): Promise<VoiceCallContext> {
  const session = await practiceSessionByConversation(db, a.account.id, a.conv.id);
  // Only a practice conversation reaches this profile (lib/voice/socket.ts); anything else is an engine error.
  if (!session) throw new Error("practice call without a practice session");
  // What was said so far comes from the stored rows (every call of the session, this one's lines included), a
  // superset of the engine's own recap (opts.recap) on a reconnect or wake.
  const recap = practiceRecap(await practiceLines(db, a.account.id, a.conv.id));
  const instructions = `${sessionBuyerPrompt(session.persona, "call")}\n\n${callBlock(recap)}`;
  // The character's voice levers (version 2 only), read by the engine for this connection's session config.
  rememberVoice(a.conv.id, isRecipe(session.persona) ? CHARACTERS[session.persona.character.id].voice : null);
  // Owner decision (30 Nov 2026): the session's language is fixed. On every connection (the start, a reconnect, a
  // wake) the instructions, the pick-up and the session's language fields are the session's; the language the engine
  // reports as spoken now (opts.language) is ignored.
  void opts.language;
  const language = session.language;
  return {
    instructions,
    opener: "",
    openerPrompt: practicePickUpPrompt(language),
    language,
    expectedLanguages: [language],
    continuing: false,
  };
}

/** A character's voice levers (lib/practice/characters.ts): the pace and the turn-taking style of the call. */
export type PracticeVoice = { pace?: "slower" | "normal" | "faster"; style?: "patient" | "balanced" | "quick" };

/**
 * The voice levers of the practice calls this process is running, by conversation id: set by loadPracticeCallInstructions
 * (which the engine runs before it builds each connection's session config) and read by the engine through
 * `rolePlay.voice`. The profile is one shared object, so the per-session value is looked up here. Bounded: the
 * oldest entries go first.
 */
const VOICES = new Map<string, PracticeVoice | null>();
const MAX_VOICES = 500;

function rememberVoice(conversationId: string, voice: PracticeVoice | null) {
  VOICES.delete(conversationId);
  VOICES.set(conversationId, voice);
  while (VOICES.size > MAX_VOICES) VOICES.delete(VOICES.keys().next().value!);
}

/** The voice levers of a practice call's conversation (null: the version's own pace and style, as before). */
export const practiceVoiceFor = (conversationId: string): PracticeVoice | null => VOICES.get(conversationId) ?? null;

export const PRACTICE_PROFILE: VoiceProfile = {
  engine: "practice",
  loadInstructions: loadPracticeCallInstructions,
  // No tools at all (the engine also sends none under rolePlay and refuses any call the model makes).
  tools: () => [],
  clean: cleanTranscript,
  stageText: (stage) => stage,
  resultMessage: (text) => text,
  quoteMessage: () => "",
  quoteSummary: async () => null,
  rolePlay: { micActor: "human", modelActor: "buyer", limitPrompt: practiceLimitPrompt, voice: practiceVoiceFor },
};
