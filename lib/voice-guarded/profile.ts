/**
 * The engine of EVERY call since the owner decision of 26 Nov 2026 (BUYER_VOICE_ENGINE, lib/voice-classic/engine-choice.ts:
 * buyer calls and, with the lab select off, every test call). Shown as "Live for buyers (23 Nov)"; it was "New".
 * "Classic + guards" (test lab engine "guarded", owner, 23 Nov 2026): today's voice engine (lib/voice/engine.ts) run
 * with the Classic (20 Nov) model side. Toward the model it is Classic: the 20 Nov voice block and tables with
 * Classic's reconciliations (lib/voice-classic/instructions.ts), Classic's tools and session fields, Classic's
 * result shaping (the full update_deal_state result with its stage block), opener and stage count. Since it became the
 * buyers' engine (26 Nov 2026) it keeps Current's buyer fixes, run by the engine as Current runs them
 * (lib/voice/engine.ts): the opt-out and card replies in the call's language, with no injected reply on top of a
 * spoken line's own answer; the language-switch note (OpenAI; Gemini: the next connection's instructions in the
 * language spoken now) and the language hints (time-limit warning, tool result guidance); the tool argument repair
 * (misplaced update_deal_state fields, the order form asked with an internal quote id); the order form's note as
 * Current places it; and transcripts cleaned (Current's cleaner, here and in the live mapper). Added, each silent
 * until it fires:
 * - K1 the order form only after the buyer's yes (Current's guard and refusal);
 * - K2 a number the buyer stated is not lowered on an ambiguous yes;
 * - K3 an auto-added line comes off only when the buyer asked;
 * - K4 a refused quote: what is missing, and no total;
 * - K5/K6 a created quote: a short spoken summary, every amount in words (say_this);
 * - K7 the hand-off asks first and keeps the call (Current's lines and result);
 * - K8 recording as Current (the rule in the voice block, the notice in the opener once per conversation);
 * - K12 order_form_status offered;
 * - update_deal_state's objection notes in plain words, with no attempt counts (lib/voice-guarded/plain-notes.ts).
 * Everything else (the opener's wait for the browser, one agent at a time, heartbeat, stale close, end-of-call
 * writes, the provider close handling, backpressure, logs, Gemini and the GPT realtime models) is the engine's own.
 * The instruction lines added: lib/voice-guarded/instructions.ts guardedAddedLines.
 */
import type { VoiceProfile } from "@/lib/voice/engine";
import { cleanTranscript } from "@/lib/voice/transcript-clean";
import { realtimeTools as currentRealtimeTools, ORDER_FORM_STATUS_TOOL, type SchemaFamily } from "@/lib/voice/tool-schema";
import { realtimeTools as classicRealtimeTools } from "@/lib/voice-classic/tool-schema";
import { classicStageText } from "@/lib/voice-classic/instructions";
import { voiceToolResultMessage as classicResultMessage } from "@/lib/voice-classic/voice-block";
import { GUARDED_ENGINE, GUARDED_SILENT_ENGINE } from "@/lib/voice-classic/engine-choice";
import { loadCallInstructions } from "./lean";
import { loadQuoteSummary } from "./quote-summary";
import { loadQuoteSpoken } from "./quote-spoken";
import { loadObjectionCard, withObjectionCard } from "./objection-card";
import { plainDealStateResult } from "./plain-notes";
import { DUPLICATE_TOOL_CALL_MS, silentProbeToolBehavior, withScheduling } from "./silent-probe";
import { guardedCallStage } from "./stage-hints";

/** The model's tools: Classic's (today's tools and Classic's end_call, the 20 Nov descriptions), plus order_form_status (K12, Current's). */
export function guardedTools(family: SchemaFamily) {
  return [...classicRealtimeTools(family), ...currentRealtimeTools(family, [ORDER_FORM_STATUS_TOOL])];
}

/**
 * create_quote's message on a guarded call when the quote is ready (K5, owner: the walkthrough, shortened). It
 * replaces the tool's chat message ("Do not repeat the lines or totals"), which the summary contradicts.
 */
export function guardedQuoteMessage(quote: string): string {
  return `The quote${quote ? ` ${quote}` : ""} is in the chat. Say say_this now, as written, every amount exactly as given there (never worked out again from digits); then add only your closing question.`;
}

/** A tool result's last shaping on a guarded call: update_deal_state's objection note in plain words, no attempt counts. */
export function guardedShapeResult(name: string, forModel: Record<string, unknown>): Record<string, unknown> {
  return name === "update_deal_state" ? plainDealStateResult(forModel) : forModel;
}

export const GUARDED_PROFILE: VoiceProfile = {
  engine: GUARDED_ENGINE,
  // Today's guarded instructions; a lean test call (the lean prompt's marker): lib/voice-guarded/lean.ts.
  loadInstructions: loadCallInstructions,
  tools: guardedTools,
  // Current's cleaner (since 26 Nov 2026; T4 stored transcripts as said): transcription markers never stored or shown.
  clean: cleanTranscript,
  stageText: (stage) => classicStageText(stage),
  resultMessage: classicResultMessage,
  quoteMessage: guardedQuoteMessage,
  quoteSummary: loadQuoteSummary,
  // Call wiring v2 (test calls): the quote item by item with unit prices, the totals last.
  quoteSpoken: loadQuoteSpoken,
  // B1: an objection saved comes back with its card (lib/voice-guarded/objection-card.ts).
  objectionCard: async (db, a) => {
    const card = await loadObjectionCard(db, a);
    return card ? withObjectionCard(a.forModel, card) : a.forModel;
  },
  shapeResult: (name, forModel) => guardedShapeResult(name, forModel),
  // Call wiring v2 (test calls only while CALL_WIRING_V2_FOR_BUYER_CALLS is off; the engine decides when it applies).
  stageForCall: guardedCallStage,
};

/**
 * "Classic + guards (silent probe)" (test lab engine "guarded_silent"): exactly guarded, plus on Gemini models
 * non-blocking tools and a scheduling hint on every tool result (lib/voice-guarded/silent-probe.ts), and the run-once
 * guard for identical tool calls (any model). OpenAI: otherwise guarded.
 */
export const GUARDED_SILENT_PROFILE: VoiceProfile = {
  ...GUARDED_PROFILE,
  engine: GUARDED_SILENT_ENGINE,
  toolBehavior: silentProbeToolBehavior,
  shapeResult: (name, forModel, o) => withScheduling(name, guardedShapeResult(name, forModel), o.family),
  // P1: an identical tool call within 5 s is answered with the first one's result, silently, and not run again.
  dedupeToolCallsMs: DUPLICATE_TOOL_CALL_MS,
};
