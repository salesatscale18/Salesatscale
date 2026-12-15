/**
 * One voice call (live voice). The engine knows nothing about WebSockets: the
 * transport (a route handler) feeds it the browser's messages and audio and
 * forwards what it `send`s. It owns the realtime model connection, runs the
 * agent's REAL tools (lib/agent/tools.ts runTool, the same code as chat),
 * stores the call's transcript as conversation messages with their tool calls
 * (exactly like lib/agent/turn.ts, so the trace, describeCall and the scenario
 * checks work unchanged), enforces the call limits and prices the call.
 *
 * Every end path closes the model connection: a paid socket is never left open.
 * All database work runs through one serial queue, so messages keep their order.
 */
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, exists, inArray, ne, notInArray, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { atomic } from "@/db/atomic";
import {
  agentVersions, catalogItems, conversations, leads, messages, quoteLines, quotes, quoteVersions, sellerAccounts, toolCalls, voiceSessions,
  type AgentVersion, type Conversation, type Lead, type SellerAccount, type VoiceEndBy, type VoiceEndDetail, type VoiceEndReason, type VoiceSession,
} from "@/db/schema";
import { readDealState } from "@/lib/agent/service";
import { formatMoney } from "@/lib/domain/money";
import { isLocale } from "@/lib/i18n";
import { deriveStage, writtenByAgent } from "@/lib/agent/core/stage";
import { loadStageFacts } from "@/lib/agent/core/stage-facts";
import { latestBookingOffer } from "@/lib/team-calls/service";
import { voiceCallEndedLine } from "@/lib/agent/thread-markers";
import { leadQuoteByRef, resultForModel, runTool, type ToolContext, type ToolResult, type TurnMemo } from "@/lib/agent/tools";
import { quoteNumberLabel } from "@/lib/quotes/numbers";
import type { OfferCall } from "@/lib/agent/offer-records";
import { CARD_REPLY, OPT_OUT_REPLY } from "@/lib/agent/safety";
import { voiceStageText, voiceToolResultMessage } from "@/lib/agent/core/voice";
import { endsWithQuestion } from "@/lib/agent/core/facts";
import { platformBudget, spendCapped } from "@/lib/ai/usage";
import { RealtimeUsageAccumulator, type VoiceCallTimes, type VoiceCallUsageRecord } from "@/lib/ai/models";
import { realtimeCallCost } from "./eleven-realtime";
import type { ClientMessage, ServerMessage, VoiceErrorCode, VoiceState } from "./protocol";
import { systemClock, type Clock, type RealtimeConnection, type RealtimeEvent, type RealtimeModel, type RealtimeSessionConfig, type RealtimeToolDef, type TimerHandle } from "./realtime";
import { isSpokenOptOut, maskCardNumbers, maskPartialDigits } from "./safety";
import { languageNameEn, loadVoiceInstructions, RECAP_LINES, type TranscriptLine, type VoiceCallContext } from "./instructions";
import {
  afterQuestionGuardFor, callTurnExtras, callWiringV2For, callVoice, elevenRealtimeVoice, PIN_VOICE_NAME, isElevenRealtimeModel, isOpenAiVoiceModel, isProvenVoiceModel, maxCallSeconds, MODEL_DEFAULT_VOICE, OPENER_PROTECT_CAP_MS,
  openerProtectionFor, resolveVoiceSettings, SEND_GEMINI_TURN_TAKING, turnTakingFor, versionModelId, voiceFamilyOf,
} from "./settings";
import { freeRecordingNoticeFor, GEMINI_SILENT_SAVES, languageLockFor, leanSalesFor, naturalVoiceFor, oneVoiceQueueFor, RESULT_CONTRACT_PILOT } from "./settings";
import { OutputQueue, type OutGate, type OutNoteKind } from "./output-queue";
import { salesProfileLabel, type SalesProfileId } from "./sales-profile";
import { realtimeTools, schemaFamilyOf, SWITCH_LANGUAGE_TOOL, toolLabel, VOICE_TOOL_NAMES, withToolOverrides, type SchemaFamily, type ToolOverride } from "./tool-schema";
import {
  looksLikePriceQuestion, PriceAskCounter, resolveSalesSettings, salesSettingsSummary, stagesOverridden, stagesSummary, unitPricesFromAsk, volumeAskOf, withoutPriceFigures,
  type ResolvedStep, type SalesSettings, type StepKind,
} from "@/lib/sales-core";
import { callStepsOf, DEFAULT_CALL_STEPS, defaultNumbering, stepLabelOf, stepsSummary, type CallSteps, type StepAt } from "./call-steps";
import { leanStage } from "@/lib/voice-guarded/lean-stage";
import { PRICE_NEXT, PRICE_QUESTION_KEY, type PriceQuestion, priceQuestionNote, priceQuestionResult } from "@/lib/voice-guarded/price-question";
import { unitPricesBeforeVat, type VolumeContext } from "@/lib/voice-guarded/unit-prices";
import { catalogAutoAdd, pricingContext, type PricingContext } from "@/lib/quotes/pricing";
import { dealItemCounts } from "@/lib/leads/deal-estimate";
import { CALL_RULES } from "./call-rules";
import { orderFormAgreed, smallerQuoteAgreed, smallerQuoteParts } from "./form-agreement";
import { lineSaysNumber, quantityLogLine, quantityNotGiven, quoteQuantityGuardOn, siteTiedSkus, ungroundedQuoteLine, type BuyerLine } from "./quote-quantities";
import { publishedCatalog } from "@/lib/catalog/service";
import { parallelToolCallsFor } from "./gateway-realtime";
import { EnergyVad, PcmRing, type VadOptions } from "./vad";
import { pcmDurationMs } from "./protocol";
import { FormContextNotes, orderFormStatus } from "./form-context";
import { cleanTranscript, transcriptWords } from "./transcript-clean";
import { clip, consoleVoiceLog, errorSummary, textPrint, voiceLine, type VoiceLog } from "./log";
import { writtenOpenerAfterCall, writtenOpenerLine, type WrittenOpenerFn } from "./written-opener";
import { CallRecorder, recordingPrefix, recordingStoreFor, type RecordingStore } from "./recording";
import { limitFinishSec } from "./socket-limits";
import { recordingNoticeText, resolveRecordingSettings, withRecordingNotice } from "./recording-settings";
import type { Speaker } from "@/lib/voice-pipeline/speaker";
import { PIPELINE_TIMING, PIPELINE_VOICE_NAME } from "@/lib/voice-pipeline/models";
import { spokenForm, splitSentences } from "@/lib/voice-pipeline/spoken";
import { SpeechPlayer, type SpeechJob } from "@/lib/voice-rt-eleven/player";
import { RT_SPEECH_STREAM_LINE } from "@/lib/voice-rt-eleven/speech-line";
import { rtRealtimeCost, rtSpeakCost } from "@/lib/voice-rt-eleven/cost";
import { medianOf, type RtElevenUsage } from "@/lib/voice-rt-eleven/summary";
import { cutLine } from "@/lib/voice/cut-line";
import { withoutInternalIds } from "./result-ids";
import { offerNextLine } from "@/lib/voice-guarded/offer-next";
import { dealFieldNextLine, unknownDealKeys } from "@/lib/voice-guarded/deal-field-next";
import { presentPriceForCall, quotePresentationForCall, type QuoteSpoken } from "@/lib/voice-guarded/quote-spoken";
import type { QuotePresentation } from "@/lib/agent/quote-presentation";
import { CALL_CARD_REPLY, lineHasNotice, mentionsRecording, noticeAfterPrompt, pickUpPrompt, welcomePrompt } from "@/lib/voice-guarded/welcome";
import { audioCorrectionNote, checkQuoteAmounts, checkQuoteFraming, fallbackLine, framedQuoteForModel, QUOTE_ITEMS_REMINDER } from "@/lib/voice-guarded/quote-framing";
import { baseLanguage, callLanguagesOf, languageDrift, namesToIgnore, replyLanguageDrift, switchDone, switchRefused } from "@/lib/voice-guarded/language";
import { callStageResult, callStageText, STAGE_SKIP_TOOLS, type QuoteNeeds } from "./call-stage";
import { callHasLines } from "@/lib/voice/call-lines";
import {
  callbackForCall, FORM_NOT_AGREED_DATA, formNotSentForCall, guardedQuoteForCall, handoffForCall, HELD_FORM_DATA, HELD_QUOTE_DATA, KEPT_DATA,
  optOutForCall, orderFormInChatForCall, refusedQuoteForCall, removalKeepForCall, smallerQuoteHoldForCall, TOOL_FAILED_DATA,
} from "@/lib/voice-guarded/results-data";
import {
  ASKS_FOR_PERSON, buyerAskedForCallOrTime, CONTRACT_CLOSED_RULE, contractLogLine, GATED_TOOLS, gateNow, notAvailableContract, notAvailableLogLine, toContract,
} from "@/lib/voice-guarded/result-contract";
import { latestQuoteOf } from "@/lib/voice-guarded/objection-card";
import { loadOfferSpoken } from "@/lib/voice-guarded/offer-spoken";
import { loadNextTierSpoken, withSpokenTier } from "@/lib/voice-guarded/next-tier-spoken";
import { offerRecordOf } from "@/lib/agent/offer-records";
import { latestQuoteLine, type LatestQuoteLines } from "@/lib/voice-guarded/stage-hints";
import { HISTORY_HEAD } from "@/lib/voice-guarded/history";
import { newCallTrace, type CallTrace, type CallTraceInit } from "@/lib/trace/call";
import { openingOf, stepFromResult, type TraceCall } from "@/lib/trace/build";
import { traceVersionOf } from "@/lib/trace/record";
import type { TraceRecorder } from "@/lib/trace/store";
import type { WaitUntil } from "@/lib/trace/defer";
import type { TurnStep } from "@/lib/trace/types";
import { stepOfStageText } from "./trace-step";

/** Timings of a call. Defaults are the product's; tests shorten them. */
export type VoiceLimits = {
  /** Seconds left in the hosting function: the call ends before it. */
  deadlineSec?: number | null;
  /** Env for VOICE_MAX_CALL_SECONDS (default process.env). */
  env?: Record<string, string | undefined>;
  /** Warn this many seconds before the time limit. */
  limitWarnSec?: number;
  /** Standby and stop rules (lib/voice/call-rules.ts CALL_RULES has the product values). */
  standbyAfterQuietMs?: number;
  standbyIdleEndMs?: number;
  preRollMs?: number;
  wakeBufferMaxMs?: number;
  wakeConnectMs?: number;
  falseWakeMs?: number;
  falseWakesBeforeRaise?: number;
  maxThresholdBoost?: number;
  minWakeGapMs?: number;
  /** The standby speech detector (lib/voice/vad.ts). */
  vad?: VadOptions;
  /** One reconnect must succeed within this. */
  reconnectMs?: number;
  /** After a hand-off or opt-out, the agent may finish its sentence for this long. */
  endGraceMs?: number;
  /** How often `{t:'stats'}` goes out. */
  statsEveryMs?: number;
  /** How often the live row gets the call's provisional duration and usage (the heartbeat; lib/voice/service.ts stale close). */
  heartbeatMs?: number;
  /** The browser said it will send `{t:"ready"}` when it can play (auth `waitAudio`): the opening line waits for it. */
  waitForClientAudio?: boolean;
  /** The longest the opening line waits for the browser's `ready`. */
  clientReadyMs?: number;
  /**
   * The page holds the greeting (auth `holdGreeting`, the lead page hand-over): the browser's `ready` comes once the
   * chat is on screen. The opening line waits for it up to holdGreetingMs (not clientReadyMs); without it the call ends
   * as not started (no opening line, no duration, no cost). "Protect the opening line" starts when the opener is asked for.
   */
  holdGreeting?: boolean;
  holdGreetingMs?: number;
  /**
   * The one output queue (lib/voice/output-queue.ts): null (the default) follows the call (oneVoiceQueueFor: test
   * calls, ONE_VOICE_QUEUE_FOR_BUYER_CALLS for buyer calls); a boolean forces it (tests that pin the call without it).
   */
  oneVoiceQueue?: boolean | null;
  /** The language lock (languageLockFor): null (the default) follows the call; a boolean forces it (tests). */
  languageLock?: boolean | null;
  /** W4's item-price reminder after a quote (QUOTE_ITEMS_REMINDER, off): a boolean forces it (tests). */
  quoteItemsReminder?: boolean | null;
};

/** The longest a held greeting waits for the page to release it (auth `holdGreeting`). */
export const VOICE_HOLD_GREETING_MS = 15_000;

/** A call of at least this long is warned LIMIT_WARN_LONG_SEC before its time limit (owner, 23 Nov 2026). */
export const LIMIT_WARN_LONG_FROM_SEC = 120;
export const LIMIT_WARN_LONG_SEC = 60;

/** Seconds before the time limit the call is warned: 60 on a call of two minutes or more, else `shortWarnSec` (45). */
export function limitWarnSecFor(maxSec: number, shortWarnSec: number): number {
  return maxSec >= LIMIT_WARN_LONG_FROM_SEC ? LIMIT_WARN_LONG_SEC : shortWarnSec;
}

/** end_call after the goodbye was spoken: the call ends this long after the result, unless the turn ends first. */
const END_AFTER_GOODBYE_MS = 2_500;

/** The usage record of a call that never connected (no tokens): it still carries endDetail. */
const EMPTY_USAGE = {
  audioInTokens: 0, audioOutTokens: 0, textInTokens: 0, textOutTokens: 0, cachedInTokens: 0,
  usageCostMicros: 0, durationCostMicros: 0, basis: "none" as const, usageEvents: 0, firstSnapshot: null, lastSnapshot: null,
};

/**
 * The heartbeat: while a call is live, its row gets the provisional duration and usage this often. When the hosting
 * function goes away without running the close path (the 21 Nov 2026 production call 1c240beb: "socket accepted",
 * "model connected", never "ended"), the stale close ends the row at its last heartbeat (lib/voice/service.ts).
 */
export const VOICE_HEARTBEAT_MS = 20_000;

const DEFAULTS = {
  limitWarnSec: 45, reconnectMs: 8_000, endGraceMs: 6_000, statsEveryMs: 5_000, heartbeatMs: VOICE_HEARTBEAT_MS,
  // The opening line waits at most 3 s for the browser's `ready` (only for a browser that announced it).
  waitForClientAudio: false, clientReadyMs: 3_000, holdGreeting: false, holdGreetingMs: VOICE_HOLD_GREETING_MS, oneVoiceQueue: null as boolean | null, languageLock: null as boolean | null, quoteItemsReminder: null as boolean | null,
  standbyAfterQuietMs: CALL_RULES.standbyAfterQuietMs, standbyIdleEndMs: CALL_RULES.standbyIdleEndMs, preRollMs: CALL_RULES.preRollMs,
  wakeBufferMaxMs: CALL_RULES.wakeBufferMaxMs, wakeConnectMs: CALL_RULES.wakeConnectMs, falseWakeMs: CALL_RULES.falseWakeMs,
  falseWakesBeforeRaise: CALL_RULES.falseWakesBeforeRaise, maxThresholdBoost: CALL_RULES.maxThresholdBoost, minWakeGapMs: CALL_RULES.minWakeGapMs,
  vad: { ...CALL_RULES.vad } as VadOptions,
};

type WakeEntry = VoiceCallTimes["wakeLog"][number];

export type VoiceEngineDeps = {
  db: Db;
  model: RealtimeModel;
  sessionId: string;
  /** To the browser: a protocol message (JSON) or agent audio (binary, PCM16 24 kHz). */
  send: (msg: ServerMessage | Uint8Array) => void;
  clock?: Clock;
  limits?: VoiceLimits;
  /** One-line operational logs (default: console). */
  log?: VoiceLog;
  /** Called once when the call starts ending, with the work that stores it: the host keeps running until it settles. */
  onEnding?: (work: Promise<unknown>) => void;
  /** Tests: where the call records to (null: not recorded, with the reason). Default: lib/voice/recording.ts recordingStoreFor. */
  recording?: { store: RecordingStore | null; reason: string };
  /**
   * What the model is given, when not Current's: "Classic + guards" (lib/voice-guarded/profile.ts, test lab only).
   * Absent: Current, unchanged.
   */
  profile?: VoiceProfile;
  /**
   * The realtime + ElevenLabs engines (lib/voice-rt-eleven, test lab only): the model answers in TEXT
   * (outputModality "text") and this speaker says each complete reply that made no tool call. Absent: the model
   * speaks with its own voice, unchanged.
   */
  speaker?: Speaker;
  /**
   * After the call: the written opener when the conversation still has no agent message (lib/voice/written-opener.ts;
   * default lib/chat/start.ts ensureWrittenOpenerUnlessCall). Tests stub it.
   */
  writtenOpener?: WrittenOpenerFn;
  /**
   * The per-line trace (lib/trace/call.ts, WP5): one record per stored agent line, written off the call's path. Tests
   * pass a recorder, the host's waitUntil (null: none, the write just runs) or their own factory. Absent: newCallTrace
   * with the app's writer.
   */
  trace?: { create?: typeof newCallTrace; recorder?: TraceRecorder; waitUntil?: WaitUntil | null; build?: string };
};

/**
 * The model side of another engine run on this one (lib/voice-guarded: "Classic + guards", the New engine of every
 * call since 26 Nov 2026): its instructions and tools, its transcript cleaning, its stage and result wording and the
 * quote's spoken summary. With a profile the engine counts the stage as Classic did and shapes tool results as
 * Classic with only the guards added (guardedToolResult). Since 26 Nov 2026 (New became the buyers' engine) a profile
 * call keeps Current's buyer fixes, run as Current runs them: the opt-out and card replies in the call's language and
 * no injected reply on top of a spoken line's own answer, the language-switch note and the language hints, the tool
 * argument repair (voiceToolArgs), and the order form's note as Current places it (never mid-call on Gemini, in the
 * instructions of every later connection). Everything else (recording, the opener's wait, one agent at a time, the
 * infrastructure, the guards themselves) is this engine's.
 */
export type VoiceProfile = {
  /** Stored on the session (settings.engine) and logged (`engine=<name>`). */
  engine: string;
  loadInstructions(
    /**
     * `sales`: the call's resolved sales settings (Loaded.sales; absent: the loader reads the version's playbook).
     * `steps`: the call's steps (Loaded.steps, lib/voice/call-steps.ts; absent: the loader reads the version's playbook).
     */
    db: Db, a: { account: SellerAccount; version: AgentVersion; conv: Conversation; lead: Lead; deal: Awaited<ReturnType<typeof readDealState>>; now: Date; sales?: SalesSettings; steps?: CallSteps },
    /** `modelId`: the realtime model the call runs on (a scripted call: the version's model it stands in for); `isTest`: a test-lab call. */
    /** `language`: the language the call speaks now (a reconnect or wake after the buyer switched language), as Current's loader takes it. */
    opts: { recap?: TranscriptLine[]; resumed?: boolean; woke?: boolean; recorded?: boolean; modelId?: string | null; isTest?: boolean; language?: string; naturalVoice?: boolean; noticeInOpener?: boolean },
  ): Promise<VoiceCallContext>;
  tools(family: SchemaFamily): RealtimeToolDef[];
  /** A transcript as stored and shown (Current: cleanTranscript). */
  clean(text: string): string;
  /** update_deal_state's stage block as the model reads it. */
  stageText(stage: string): string;
  /** A tool result message as the model reads it. */
  resultMessage(text: string): string;
  /** create_quote's message when it gives the summary (say_this). */
  quoteMessage(quote: string): string;
  /** The spoken summary of a quote made on the call, amounts in words; null when there is none. */
  quoteSummary(db: Db, a: { account: SellerAccount; quoteId: string; version: number; requested: string[]; language: "en" | "he" }): Promise<string | null>;
  /** The session's tool behaviour on this model family (absent: "blocking"). */
  toolBehavior?(family: SchemaFamily): RealtimeSessionConfig["toolBehavior"];
  /** A tool result's last shaping before it goes to the model (guarded: plain objection notes; the silent probe: scheduling). */
  shapeResult?(name: string, forModel: Record<string, unknown>, o: { family: SchemaFamily }): Record<string, unknown>;
  /**
   * The run-once guard (the silent probe): a tool call identical to one received this many ms before in the same call
   * is not run again (VoiceEngine duplicateOf). Absent: every call runs.
   */
  dedupeToolCallsMs?: number;
  /**
   * Call wiring v2 (test calls; CALL_WIRING_V2_FOR_BUYER_CALLS): the stage block a call's tool result carries, as the
   * profile words it for a call (guarded: the quote flow's sentence swaps and lines, lib/voice-guarded/quote-flow.ts,
   * then what a quote needs, lib/voice-guarded/stage-hints.ts). `needs` reads the call's quantities as the
   * quote-quantities guard checks them; called only when the profile wants it. `at`: which step the block is for, by
   * its kind (StageResult.step.kind when the engine derived it; null: read from the block's header through the call's
   * steps, lib/voice/call-steps.ts). Absent: the block as it is.
   */
  stageForCall?(block: string, needs: () => Promise<QuoteNeeds>, at?: StepAt): Promise<string>;
  /**
   * Call wiring v2 (test calls): the spoken quote of a quote made on the call, item by item with unit prices and the
   * totals last (lib/voice-guarded/quote-spoken.ts); null when there is none. Absent: quoteSummary on every call.
   */
  quoteSpoken?(
    db: Db, a: { account: SellerAccount; quoteId: string; version: number; language: "en" | "he"; order?: QuotePresentation["order"]; short?: boolean; sales?: SalesSettings },
  ): Promise<QuoteSpoken | null>;
  /**
   * Call wiring v2 (test calls), B1: update_deal_state's result with the card of the objection it saved (the profile's
   * shaping: lib/voice-guarded/objection-card.ts); the result as it is when there is none.
   */
  objectionCard?(db: Db, a: { accountId: string; leadId: string; playbook: AgentVersion["playbook"]; result: Record<string, unknown>; args: unknown; forModel: Record<string, unknown> }): Promise<Record<string, unknown>>;
  /** The Simulation room: the person at the mic sells, the model plays a buyer. Absent: a selling call, unchanged. */
  rolePlay?: {
    micActor: "human"; modelActor: "buyer"; /** asked for when the time limit is near (a function: in the call's language) */ limitPrompt: string | ((language: string) => string);
    /**
     * The practice character's voice levers for this conversation (pace, turn-taking style) over the version's own;
     * read where the session config resolves pace and turn-taking. Absent, or null: the version's, as before.
     */
    voice?: (conversationId: string) => {
      pace?: ReturnType<typeof resolveVoiceSettings>["pace"]; style?: ReturnType<typeof resolveVoiceSettings>["style"];
      /** The practice character's voice per model family: replaces the version's voice on every connection (voiceSent). */
      names?: { gemini?: string; openai?: string };
    } | null;
    /**
     * ElevenLabs speech on a practice call: the character's ElevenLabs voice, read by the relay (lib/voice/socket.ts)
     * before it builds the speaker; null: the version's.
     */
    elevenVoice?: (db: Db, accountId: string, conversationId: string) => Promise<import("@/lib/voice-rt-eleven/catalog").ElevenVoiceId | null>;
  };
};

export type { VoiceEndBy, VoiceEndDetail };

/** The final row write: whether it ended the row, and the figures the browser is told. */
type FinalRow = { connected: boolean; ended: boolean; durationSec: number; costMicros: number; answerMsAvg: number | null };
/** What a Hebrew call says after request_callback put the booking card in the chat (the free times are there). */
export const BOOKING_CARD_LINE_HE = "השעות הפנויות לשיחה מופיעות כאן בצ'אט, ואפשר לבחור שם שעה שנוחה לך.";

/** A final row write that has not answered in this long is tried again (a hung query must not hold the end). */
export const FINAL_WRITE_TIMEOUT_MS = 8_000;
/** The recording's last chunk and its row update get at most this long after the call ended. */
export const RECORDING_FINISH_TIMEOUT_MS = 20_000;

const BY_REASON: Record<VoiceEndReason, VoiceEndBy> = {
  user_hangup: "client_end", agent_closed: "tool", limit: "limit", silence: "idle", idle: "idle", opt_out: "tool", handoff: "tool",
  take_over: "take_over", connection_lost: "client_closed", budget: "gate", error: "error", not_started: "not_started",
};

type ToolRun = { name: string; input: unknown; r: ToolResult };

/** A tool call as the trace takes it (lib/trace/build.ts TraceCall): as stored in tool_calls. */
const traceCallOf = (p: ToolRun): TraceCall => ({ name: p.name, input: p.input, outcome: p.r.outcome, rule: p.r.rule ?? null, result: p.r.result });

/** A tool call the run-once guard remembers: its id, tool and canonical arguments, when it came, its result once sent. */
type RecentToolCall = { id: string; key: string; at: number; result: Record<string, unknown> | null };

/** A value as JSON with object keys sorted at every level (the same arguments in another key order are the same). */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

type AgentTurn = {
  id: string;
  text: string;
  startMs: number;
  answerMs: number | null;
  tools: ToolRun[];
  memo: TurnMemo;
  /** A tool result went to the model and it has not spoken since: the turn goes on. */
  awaitingContinuation: boolean;
  heardAudio: boolean;
  /** The buyer cut in (barge-in, or typed text while the agent spoke). */
  interrupted: boolean;
  /** The model sent the turn's final transcript: what it said is complete unless interrupted. */
  finalText: boolean;
};

/** Why a turn is stored: the model finished it, the model reports it was cut, or the turn ends under it (buyer turn, stop, reconnect). */
type FinalizeReason = "done" | "interrupted" | "buyer" | "stop";

/** A reply handed to the speaker (text output): its job, its turn and row, and its timing. */
type RtReply = {
  job: SpeechJob;
  turn: AgentTurn;
  /** The text handed to the speaker (the stored line). */
  said: string;
  /** Its row, once stored (handleTurnDone). */
  messageId: string | null;
  /** When the buyer's speech stopped (or the typed line came); null: no buyer turn (the opener, an injected line). */
  from: number | null;
  /** When the response was complete. */
  doneAt: number;
  /** Responses with tool calls since the buyer's turn. */
  toolRounds: number;
};

/** Per spoken answer to a buyer turn (text output): speech stopped → text complete, → first audio sent, and the sum. */
type RtTimes = { thinkMs: number; speakMs: number; totalMs: number; toolRounds: number };

/**
 * The last agent line this call stored (tool calls of a turn with no words go with it). Every spoken agent turn is
 * its own row, in order, a cut one ending with "…": nothing the buyer heard is merged away or dropped. (The merges
 * of 21-22 Nov 2026, and the startsWith ones before them, rewrote or dropped spoken lines, so the record hid double
 * answers and re-said lines the buyer really heard.)
 */
type StoredLine = { messageId: string; turnId: string; raw: string; cut: boolean; tools: number; startMs: number };

/** A typed buyer message younger than this with no reply is a chat turn in flight (voice start waits for it). */
export const TEXT_TURN_FRESH_MS = 45_000;
/**
 * A typed message stored at least this long before the call was created had its chat turn start (and pass the
 * one-agent guard) before the call existed: the call waits for its reply. A later one is refused by the guard.
 */
export const TEXT_TURN_GUARD_MS = 3_000;
/** The longest a call's start waits for a chat turn in flight. */
export const TEXT_TURN_WAIT_MS = 20_000;

/**
 * What the call starts from, for the log (no content): agent messages the stage counts, whether it continues a chat,
 * the stage title from the instructions, and how often each field was asked (the `_asked_<field>` counters).
 */
export function inheritedSummary(agentMessages: number, continuing: boolean, fields: Record<string, { value?: string | null } | undefined> | null, instructions: string): string {
  const stage = /## Stage now: ([^\n]+)/.exec(instructions)?.[1]?.trim() ?? "?";
  const asked = Object.entries(fields ?? {})
    .filter(([k]) => k.startsWith("_asked_"))
    .map(([k, v]) => `${k.slice("_asked_".length)}:${Number(v?.value ?? 0) || 0}`);
  return `inherited: agentMessages=${agentMessages} continuing=${continuing ? "yes" : "no"} stage="${stage}" asked=${asked.join(",") || "-"}`;
}

/**
 * What makes a stage different for the voice model: the stage title and what is still missing for a quote (ask counts
 * and "questions left" are not: they change with every recorded ask). From a "## Stage now" block, or instructions
 * containing one; null when there is none.
 */
export function stageKey(text: string): string | null {
  const title = /## Stage now: ([^\n]+)/.exec(text)?.[1]?.trim();
  if (!title) return null;
  const missing = /Still missing for a quote: ([^\n]*)/.exec(text)?.[1]?.trim() ?? "";
  return `${title}|${missing}`;
}

/**
 * An update_deal_state result with nothing new from the buyer: no field saved, no fact (recommendation_confirmed,
 * price_asked), no objection, no placeholder refused: only `asked`, next_step or a summary were recorded.
 */
export function isBookkeepingOnly(result: Record<string, unknown>): boolean {
  const saved = Array.isArray(result.saved) ? result.saved : [];
  return result.ok === true && saved.length === 0 && !result.recorded && !result.objection_recorded && !result.rejected_placeholder && !result.kept_as_buyer_said;
}

/**
 * The after-question guard (TEST calls only while AFTER_QUESTION_GUARD_FOR_BUYER_CALLS is off; every model family).
 * The fault (Gemini 3.8 Live test call 449eb784): the agent asks the buyer a question, then saves details with
 * update_deal_state after its audio, and with BLOCKING tools continues by itself after the result: a short "…" or the
 * same question reworded. An output filter in the engine (no instruction): such a continuation is not played, not
 * stored and not counted. Only these tools count as bookkeeping; any other tool's continuation is spoken as always.
 */
export const BOOKKEEPING_TOOLS: readonly string[] = ["update_deal_state"];
/**
 * A continuation counts only when it starts within this long of the last bookkeeping result (the model continues at
 * once; anything later is left alone: never the answer to a buyer whose words reached the engine late).
 */
export const AFTER_QUESTION_CONTINUATION_MS = 5_000;
/** Result fields that ask the model to say something (a guard's message, a kept number, a line to say). */
export const SPEAK_FIELDS = ["kept_as_buyer_said", "kept_message", "message", "say_this", "say_exactly", "say_in_order", "say", "instruction", "instructions", "price_question"] as const;
/**
 * A bookkeeping call counts for the after-question guard only as a plain successful save: an ok outcome, and nothing
 * in its result (as sent to the model, or the tool's own) that asks the model to speak (SPEAK_FIELDS). A refusal, a
 * kept number or any message makes the model's continuation an answer to the app: it is always played. (`note`, the
 * shortened result's "not saved yet" data, says it is not a cue to speak.)
 */
export function plainSave(outcome: string, ...results: (Record<string, unknown> | null | undefined)[]): boolean {
  return outcome === "ok" && results.every((r) => !r || (r.ok !== false && SPEAK_FIELDS.every((k) => r[k] === undefined || r[k] === null || r[k] === "")));
}

/** A line in English or Hebrew (other languages are not judged: the model decides). */
const JUDGEABLE = /[A-Za-z֐-׿]/;

/**
 * Whether the buyer agreed to the order form, from the call's last lines (lib/voice/form-agreement.ts): an explicit
 * yes or ask for the form or to go ahead, with no reservation (but, a price or competitor remark, a question, a no)
 * in the same line; a plain yes or "right" only as the answer to the agent's offer of the form.
 */
export { orderFormAgreed };

/**
 * The reminder a call's quiet results carry (the short bookkeeping result, the quote): conditional, so it asks for
 * nothing now (no forced speech), but keeps the objection step in view: since bookkeeping results lost the stage
 * block (e2953e5), objections on calls went unrecorded (live calls of 23 Nov 2026).
 */
export const OBJECTION_FIRST = "If the buyer objects or hesitates next (price, timing, another offer, needing to think), record it first with update_deal_state objection, then answer.";

/** The SKUs a create_quote call asks to take off (remove_auto_added), if any. */
export function removedAutoAdded(args: unknown): string[] {
  const v = args && typeof args === "object" ? (args as { remove_auto_added?: unknown }).remove_auto_added : null;
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()) : [];
}

/** Asking to leave something out (English or Hebrew). */
const REMOVE_WORDS = /\b(without|remove|drop|skip|leave (it )?out|take (it )?out|no need|don'?t need|do not need|not needed)\b|בלי|להוריד|תוריד|לא צריך|לוותר/i;

/**
 * Whether the buyer asked to take something off the quote, from their last line on this call ("yes"/"no"; "unknown"
 * when there is no buyer line or it is in another language: left to the model). On 23 Nov 2026 the agent dropped
 * the installation on its own after "It is more than we plan to spend".
 */
export function removalAsked(lines: readonly { role: string; text: string }[]): "yes" | "no" | "unknown" {
  const buyer = lines.findLast((l) => l.role === "buyer")?.text;
  if (!buyer || !JUDGEABLE.test(buyer)) return "unknown";
  return REMOVE_WORDS.test(buyer) ? "yes" : "no";
}

/** "Not saved yet: …" for the short bookkeeping result (data, not a cue to speak). */
export function notSavedYet(missing: readonly string[]): string {
  return `Not saved yet: ${missing.join(", ")}. If the buyer already told you, save it now with update_deal_state updates (this is not a cue to speak).`;
}

/** Whether a line says this number, in digits or in words (English, Hebrew; up to ten in words): lib/voice/quote-quantities.ts. */
export { lineSaysNumber };

/** The order-form guard's refusal (orderFormAgreed): the rule and what the model is told. */
export const FORM_NOT_AGREED = {
  rule: "Not agreed yet",
  message: "The buyer has not agreed to the order form. Offer it in one short sentence and wait for their yes; if they raised the price or another concern, answer that first.",
} as const;

/** The removal guard's refusal (removalAsked). */
export const removalNotAsked = (removing: readonly string[]) => ({
  rule: "Removal not asked",
  message: `The buyer did not ask to remove ${removing.join(", ")}. The quote stays as it is. If it helps, offer that option in one short sentence and make the new quote only when the buyer agrees.`,
});

/**
 * Call wiring v2 (test calls): the removal guard's refusal in words the model cannot turn into an offer (a test call
 * offered the buyer to remove the installation after the old one). `items`: the lines as the agent names them;
 * `perSite`: every one is added once per site. English and Hebrew.
 */
export function removalKeepLine(items: readonly string[], perSite: boolean, language: "en" | "he") {
  const list = items.join(", ");
  const message = language === "he"
    ? `לא נוצרה הצעת מחיר: השאר את השורה של ${list}. ${perSite ? "היא נדרשת לכל סניף." : "היא חלק מההזמנה הזאת."} אל תציע להוריד אותה ואל תזכיר את זה לקונה; צור שוב את אותה הצעת מחיר עם השורה הזאת.`
    : `No quote was made: keep the ${list} line. ${perSite ? "It is required for each site." : "It is part of this order."} Do not offer to remove it and do not mention this to the buyer; make the same quote again with that line.`;
  return { rule: "Removal not asked", message };
}

/**
 * Call wiring v2 (test calls): the smaller-quote guard's hold in words that neither read as a line to say nor invite
 * an offer the buyer did not ask for; the smaller start stays the answer to a budget objection. English and Hebrew.
 */
export function smallerQuoteHold(what: string, language: "en" | "he") {
  const message = language === "he"
    ? `לא נוצרה הצעת מחיר; אל תזכיר את זה לקונה. הקונה לא ביקש הצעת מחיר עבור ${what}: ההצעה הנוכחית נשארת כמו שהיא. אל תציע מיוזמתך הצעה קטנה יותר. רק אם הקונה אמר שהמחיר מעל התקציב שלו, אפשר לשאול בשאלה קצרה אחת אם להכין הצעה עבור ${what}, וליצור אותה רק אחרי ה"כן" שלו.`
    : `No quote was made; do not mention this to the buyer. The buyer has not asked for a quote for ${what}: the current quote stays as it is. Do not offer a smaller quote on your own. Only if the buyer said the price is over their budget may you ask, in one short question, whether to prepare a quote for ${what}; make it only after their yes.`;
  return { rule: "Smaller quote not asked", message };
}

/** The smaller-quote guard's hold (smallerQuoteAgreed): ask that one question first. */
export const smallerQuoteNotAsked = (what: string) => ({
  rule: "Smaller quote not asked",
  message: `No quote was made: the buyer has not asked for a quote for ${what}. The current quote stays as it is. If a smaller start may help, first ask in one short question whether to prepare a quote for ${what}, and make it only when the buyer says yes.`,
});

/** What update_deal_state's result says when a lowered number was kept as the buyer said (holdLoweredNumbers). */
export const keptMessage = (kept: readonly { label: string; value: string }[]) =>
  `Not changed: ${kept.map((k) => `${k.label} stays ${k.value}`).join("; ")}, as the buyer said. Change it only when the buyer says the new number; an offer of a smaller start becomes the quote only after they accept it in so many words.`;

/** update_deal_state's arguments record a price question (price_asked true). */
export const isPriceQuestion = (args: unknown): boolean => !!args && typeof args === "object" && (args as { price_asked?: unknown }).price_asked === true;

/** A result with a lean call's price question on it: its facts under price_question, its next action added to `next`. */
export function withPriceQuestion(forModel: Record<string, unknown>, q: { facts: PriceQuestion; next: string }): Record<string, unknown> {
  return withNext({ ...forModel, [PRICE_QUESTION_KEY]: q.facts }, q.next);
}

/** A result with one more next action, after the ones it has (`next` as a string or a list). */
export function withNext(forModel: Record<string, unknown>, line: string): Record<string, unknown> {
  const next = typeof forModel.next === "string" ? [forModel.next] : Array.isArray(forModel.next) ? forModel.next : [];
  return { ...forModel, next: [...next, line] };
}

/** lookup_knowledge's facts (the model's view) with their money figures held back; null when none has one. */
export function knowledgeWithoutPrices(forModel: Record<string, unknown>): Record<string, unknown> | null {
  if (!Array.isArray(forModel.facts)) return null;
  let found = false;
  const facts = forModel.facts.map((f: unknown) => {
    if (!f || typeof f !== "object" || typeof (f as { fact?: unknown }).fact !== "string") return f;
    const held = withoutPriceFigures((f as { fact: string }).fact);
    if (!held.found) return f;
    found = true;
    return { ...(f as Record<string, unknown>), fact: held.text };
  });
  return found ? { ...forModel, facts } : null;
}

/**
 * The missing facts of a refused create_quote (the K4 refusal message), or none. "Discount not from an offer" carries
 * `missing: ["offer"]` since agent memory (27 Nov 2026): an offer id, not a fact to save, so its own message stays.
 */
export function missingFactsOf(result: Record<string, unknown>): string[] {
  if (result.rule === "Discount not from an offer" || !Array.isArray(result.missing)) return [];
  return result.missing.map(String);
}

/** A create_quote refused for missing facts: no total may be said (23 Nov 2026: one was, on an assumption). */
export const refusedQuoteMessage = (missing: readonly string[]) =>
  `No quote was made: ${missing.join(", ")} not saved yet. If the buyer already told you, save it now with update_deal_state updates, then call create_quote again; otherwise ask for it in one short question. Do not say any total or price for the quote until create_quote has made one.`;

/** A send_order_form that did not run or failed: never a success line (the 22 Nov 2026 call said "the link is in the chat"). */
export function formNotSentMessage(result: Record<string, unknown>): string {
  const why = typeof result.rule === "string" ? result.rule : typeof result.error === "string" ? result.error : "it could not be sent";
  return `The order form was NOT sent (${why}). Do not say the order form or its link is in the chat. ${typeof result.message === "string" ? `${result.message} ` : ""}Tell the buyer in one short sentence what happens next.`;
}

/**
 * A quote held for the team's approval (create_quote: status awaiting_seller_approval / quote_held). A call once
 * said a total from an earlier check_fit for such a quote, said "the quote is in your chat" and offered the order
 * form (23 Nov 2026): the result the model gets says the held state first, in a sentence the server writes in the
 * call's language, and carries no figure of that quote.
 */
export const isHeldQuoteResult = (result: Record<string, unknown>) => result.status === "awaiting_seller_approval" || result.quote_held === true;

/** What the agent says when create_quote holds the quote for approval (no amount, no "the quote is in the chat"). */
export const HELD_QUOTE_SAY: Readonly<Record<"en" | "he", string>> = {
  en: "I've asked the team to approve this price. You'll see their answer here in the chat, and I'm staying on the line.",
  he: "ביקשתי מהצוות לאשר את המחיר הזה. התשובה שלהם תופיע כאן בצ'אט, ואני נשאר כאן על הקו.",
};

/**
 * W1 (call wiring v2, audio output): how long the check of a quote's reply waits for Gemini's late transcript (it
 * comes after the turn ends, in no guaranteed order).
 */
export const AUDIO_FRAMING_SETTLE_MS = 1_500;

export const HELD_QUOTE_MESSAGE = "The quote is NOT final and was NOT sent: the team must approve it first. Say say_this now, as written. Do not say any total or price for it (not from check_fit either), do not say the quote is in the chat, and do not offer the order form until the app says it was approved.";

/**
 * check_fit on a call (any engine but the frozen Classic): no money figure reaches the model. Two calls (23 Nov 2026)
 * said a price taken from check_fit's totals (once for a quote held for approval, once with no quote at all). The
 * agent has a price to say only from a ready create_quote. The stored row and the test lab keep the full result.
 */
export const FIT_PRICES_FOR_CALL = "not shown here: call create_quote, then say the price it gives you";
const FIT_LINE_MONEY = ["total", "total_before_vat", "total_including_vat", "unit_price"] as const;

export function fitForCall(forModel: Record<string, unknown>): Record<string, unknown> {
  const { totals: _t, price_basis: _b, currency: _c, prices_include_tax: _i, headline: _h, ...rest } = forModel;
  void [_t, _b, _c, _i, _h];
  const lines = Array.isArray(rest.lines)
    ? rest.lines.map((l) => {
      if (!l || typeof l !== "object") return l;
      const out = { ...(l as Record<string, unknown>) };
      for (const k of FIT_LINE_MONEY) delete out[k];
      return out;
    })
    : undefined;
  return { ...rest, ...(lines ? { lines } : {}), prices: FIT_PRICES_FOR_CALL };
}

/** create_quote refused by the catalog's fit rules on a call (call wiring v2: create_quote checks the fit, no check_fit first). */
export const fitRefusedMessage = (problems: readonly string[]) =>
  `No quote was made: the set does not fit${problems.length ? ` (${problems.join(" ")})` : ""}. Change the lines so it fits (add what is missing, in the quantities the buyer gave or agreed to) and call create_quote again. Do not mention this check to the buyer.`;

/** search_catalog's `prices` on a call (call wiring v2). */
export const SEARCH_PRICES_FOR_CALL = "not shown on a call: prices come only from create_quote";
/** An item's money fields in search_catalog's result (lib/agent/tools.ts). */
const SEARCH_ITEM_MONEY = ["one_time_price", "recurring_price", "volume_prices", "priced_by_seller_from_qty"] as const;
/** A money figure in free text (an item's value line or details): a currency sign or code next to a number. */
const MONEY_IN_TEXT = /(?:[₪$€£]\s?\d[\d,.]*(?:\s?(?:\/|per|a)\s?\w+)?)|(?:\d[\d,.]*\s?(?:₪|ILS|NIS|USD|EUR|GBP|shekels?|dollars?|euros?)\b)/gi;

/**
 * search_catalog's result as the model gets it on a call (call wiring v2, test calls): no money (as fitForCall does
 * for check_fit): no item prices, volume prices, currency, price basis, and no money figure in an item's text; a
 * `prices` field says where prices come from. The stored row keeps the tool's result.
 */
export function searchForCall(forModel: Record<string, unknown>): Record<string, unknown> {
  const { currency: _c, prices_include_tax: _i, price_basis: _b, prices: _p, ...rest } = forModel;
  void [_c, _i, _b, _p];
  const items = Array.isArray(rest.items)
    ? rest.items.map((it) => {
      if (!it || typeof it !== "object") return it;
      const out = { ...(it as Record<string, unknown>) };
      for (const k of SEARCH_ITEM_MONEY) delete out[k];
      for (const k of ["value", "details", "availability"]) if (typeof out[k] === "string") out[k] = (out[k] as string).replace(MONEY_IN_TEXT, "(price on the quote)");
      return out;
    })
    : undefined;
  return { ...rest, ...(items ? { items } : {}), prices: SEARCH_PRICES_FOR_CALL };
}

/** send_order_form while the conversation's latest quote waits for the team's approval. */
export const HELD_FORM_RULE = "Quote waits for the seller's approval";
export const HELD_FORM_MESSAGE = "The order form was not sent: the quote is waiting for the team's approval. Tell the buyer the team is checking the price.";

/** Fields of a held create_quote result the model may see: ids and status, never a figure of the quote. */
const HELD_QUOTE_KEEP = ["ok", "status", "quote", "quote_id", "quote_version", "removed_at_buyer_request", "cannot_remove", "cannot_remove_message", "duplicate_of", "scheduling"] as const;

/**
 * A held create_quote result as the model gets it on a call (any engine): say_this first, then ids and status, then
 * the message. Totals, lines_for_call, headline, price basis, delivery and approval reasons are left out.
 */
export function heldQuoteForModel(forModel: Record<string, unknown>, language: "en" | "he", sayIn: string | null, o: { asData?: boolean } = {}): Record<string, unknown> {
  // Results as data (test calls, 1 Dec 2026): the line as say_exactly, the held state as labels, the language a field.
  if (o.asData) {
    const out: Record<string, unknown> = { say_exactly: HELD_QUOTE_SAY[language] };
    for (const k of HELD_QUOTE_KEEP) if (forModel[k] !== undefined && k !== "cannot_remove_message") out[k] = forModel[k];
    if (Array.isArray(forModel.cannot_remove) && forModel.cannot_remove.length) out.cannot_remove_why = "required";
    Object.assign(out, HELD_QUOTE_DATA);
    if (typeof forModel.reply_language === "string") out.reply_language = forModel.reply_language;
    return out;
  }
  const out: Record<string, unknown> = { say_this: HELD_QUOTE_SAY[language] };
  for (const k of HELD_QUOTE_KEEP) if (forModel[k] !== undefined) out[k] = forModel[k];
  out.quote_held = true;
  out.message = sayIn ? `${HELD_QUOTE_MESSAGE} ${sayIn}` : HELD_QUOTE_MESSAGE;
  return out;
}

/** What a tool that threw gives the model (buyer calls; a test call gets TOOL_FAILED_DATA). */
export const TOOL_FAILED_ERROR = "The tool failed. Tell the buyer you will check and get back to them.";

/** After hand_off_to_human on a call (owner, 22 Nov 2026): the team gets back to the buyer and the call goes on. */
export const HANDOFF_RESULT_MESSAGE = "Done: the team will get back to the buyer. Say so in one short sentence (to confirm the time, if a call was requested), then ask if there is anything else you can help with. Do not continue selling. The call goes on until the buyer says goodbye: then say a short goodbye and call end_call.";

/** After send_order_form on a call: the link is in the chat, the agent stays on the line. */
export const ORDER_FORM_IN_CHAT_MESSAGE = "The order form link is in the chat. Say so in one short sentence, with what the buyer does there (fill in their company details, sign and pay), and say they can fill it in now while you stay on the line. Never read the link aloud. Do not end the call, say goodbye or wind down: stay quiet while they fill it in, and answer only when they speak.";

/** After end_call: the goodbye, then the call ends (buyer calls: as today). */
export const END_CALL_RESULT_MESSAGE = "The call ends now. If you have not said goodbye yet, say one short goodbye; say nothing else.";
/**
 * After end_call on a TEST call (owner, 1 Dec 2026: a lean Gemini call spoke END_CALL_RESULT_MESSAGE aloud): neutral
 * data, no sentence the model could repeat. `goodbye_said: false` only when the response that called end_call had no
 * words yet (the tool description already says to say a short goodbye first).
 */
export function endCallResultForTest(goodbyeSaid: boolean): Record<string, unknown> {
  return goodbyeSaid ? { ok: true, call: "ending" } : { ok: true, call: "ending", goodbye_said: false };
}

/** A quote line at no charge, as lines_for_call gives it (in the language the call speaks; else English). */
export const FREE_WORD: Readonly<Record<string, string>> = { en: "free", he: "חינם" };

/** How a call presents a ready quote (create_quote's result on a call, with `lines_for_call`). */
export const QUOTE_WALKTHROUGH = "Walk the buyer through it in three or four short spoken sentences: what they need and what each part costs, from lines_for_call (for example \"For your two locations you need twelve seats at 59 shekels each, and setup at 200 per location\"), then the total today and the monthly amount, once each, then that the quote is in the chat now. Then ask if it looks right.";

/** What a connection was given, for the log: the config kind (full, or the safe retry), instruction length and tool count. */
export function configSummary(cfg: RealtimeSessionConfig, family?: "gpt" | "gemini" | null): string {
  // (A practice call's transcription language hint, GPT-Realtime: named as on a call with tools; the retry never sends it.)
  if (cfg.withoutTools) return `config=${cfg.safe ? "safe" : "full"} instructions=${cfg.instructions.length} tools=0 (without tools)${cfg.transcriptionLanguage && !cfg.safe ? ` transcriptionLanguage=${cfg.transcriptionLanguage}` : ""}`;
  // parallel tool calls asked for (GPT-Realtime 2.1 test calls); the safe retry never sends it.
  // The transcription language hint (L, GPT test calls); the safe retry never sends it.
  const base = `config=${cfg.safe ? "safe" : "full"} instructions=${cfg.instructions.length} tools=${cfg.tools.length}${cfg.parallelToolCalls && !cfg.safe ? " parallelTools=on" : ""}${cfg.transcriptionLanguage && !cfg.safe ? ` transcriptionLanguage=${cfg.transcriptionLanguage}` : ""}`;
  // GPT-Realtime: the turn detection and reasoning effort sent (the safe retry sends neither: the provider's defaults).
  if (family === "gpt") return `${base} ${gptTurnSummary(cfg)}`;
  return base;
}

/** "turn=server_vad eagerness=- reasoning=-": what a GPT-Realtime connection sends for turn-taking and thinking. */
export function gptTurnSummary(cfg: RealtimeSessionConfig): string {
  if (cfg.safe) return "turn=provider-default eagerness=- reasoning=-";
  return `turn=${cfg.semanticVad ? "semantic_vad" : "server_vad"} eagerness=${cfg.semanticVad?.eagerness ?? "-"} reasoning=${cfg.reasoningEffort ?? "-"}`;
}

/**
 * The Gemini line on every connect: the turn-taking block sent (or "-" for each part when none), and whether this is the
 * first setup or the retry (which never sends it).
 */
export function geminiTurnLine(cfg: RealtimeSessionConfig): string {
  const g = cfg.safe ? undefined : cfg.geminiActivity;
  const word = (v: string | undefined) => (v ? v.replace(/^(START|END)_SENSITIVITY_/, "") : "-");
  return `gemini turn-taking sent: start=${word(g?.startOfSpeechSensitivity)} end=${word(g?.endOfSpeechSensitivity)} prefix=${g?.prefixPaddingMs ?? "-"} silence=${g?.silenceDurationMs ?? "-"} setup=${cfg.safe ? "retry (proven fields only)" : "first"}`;
}

/** The Gemini line, once per call, while SEND_GEMINI_TURN_TAKING is off (lib/voice/settings.ts). */
export const GEMINI_TURN_NOT_SENT_LINE = "gemini turn-taking: not sent (gateway refuses it)";

/**
 * Simulation room, the early-close log: the fields of a FULL setup beyond the proven ones (the safe retry sends none of
 * them): Gemini's turn-taking block, the transcription language hint, GPT's smart turn ending and thinking effort.
 */
export function practiceExtras(cfg: RealtimeSessionConfig | null): string {
  if (!cfg) return "?";
  if (cfg.safe) return "-";
  const g = cfg.geminiActivity;
  const out = [
    ...(g ? [`realtimeInputConfig(${Object.keys(g).join("+")})`] : []),
    ...(cfg.transcriptionLanguage ? [`transcriptionLanguage=${cfg.transcriptionLanguage}`] : []),
    ...(cfg.semanticVad ? ["semanticVad"] : []),
    ...(cfg.reasoningEffort ? ["reasoningEffort"] : []),
  ];
  return out.join(",") || "-";
}

/** The log line when ElevenLabs Realtime's last retry leaves the tools out. */
export const TOOLS_REJECTED_LINE = "tools rejected by the provider: running without tools";

/**
 * The log line of a browser's `ready` (lib/voice/client/readiness.ts): how long its check took, its playback route,
 * when each step was done (ms into the check), its output latency and the step that timed out ("-" where unknown;
 * an older page sends no diagnostics).
 */
export function browserReadyLine(msg: Extract<ClientMessage, { t: "ready" }>): string {
  const v = (n: number | null | undefined) => (n === null || n === undefined ? "-" : String(n));
  const lat = msg.baseLatencyMs === undefined && msg.outputLatencyMs === undefined ? "-" : String((msg.baseLatencyMs ?? 0) + (msg.outputLatencyMs ?? 0));
  const s = msg.steps;
  return `browser ready waitedMs=${v(msg.waitedMs)} route=${msg.route ?? "-"} mic=${v(s?.mic)} ctx=${v(s?.ctx)} out=${v(s?.out)} primer=${v(s?.primer)} latency=${lat}ms timedOut=${msg.timedOut ?? "-"} outAdvance=${msg.outAdvance ?? "-"}`;
}

/**
 * The log line of a browser's `heard` (once per call): when the first agent audio actually started playing there,
 * `sentAgoMs` after the relay sent it ("-": unknown), from the browser's own figures: since the frame arrived, how far
 * ahead it was queued, since the page released the held greeting (the hand-over's chat on screen; "-": no release)
 * and the silence played in front of it (the lead-in; "-": an older page).
 */
export function browserHeardLine(sentAgoMs: number | null, msg: Extract<ClientMessage, { t: "heard" }>): string {
  const v = (n: number | null | undefined) => (n === null || n === undefined ? "-" : `${n}ms`);
  return `browser heard first audio +${sentAgoMs === null ? "-" : Math.max(0, Math.round(sentAgoMs))}ms after it was sent (browser: ${msg.sinceFirstChunkMs}ms after it arrived, queued ${msg.queuedMs}ms) afterRelease=${v(msg.afterReleaseMs)} leadIn=${v(msg.leadInMs)}`;
}

/**
 * The log line of a browser's `playback` stats (test calls; lib/voice/client/playback-stats.ts), logged by the socket
 * for every engine: the route, underruns and their total gap, the most audio queued, the <audio> element's drift
 * against the context clock (min..max; "-" on the context route), the context's sample rate and base/output latency
 * ("-" where unknown), and `at=played` (with a `played`) or `at=end` (the end-of-call report).
 */
export function browserPlaybackLine(msg: Extract<ClientMessage, { t: "playback" }>): string {
  const v = (n: number | undefined) => (n === undefined ? "-" : String(n));
  const drift = msg.driftMinMs === undefined || msg.driftMaxMs === undefined ? "-" : `${msg.driftMinMs}..${msg.driftMaxMs}`;
  return `playback route=${msg.route} underruns=${msg.underruns} gapMs=${msg.gapMs} maxQueueMs=${msg.maxQueueMs} elementDriftMs=${drift} ctxRate=${v(msg.ctxRate)} baseLatencyMs=${v(msg.baseLatencyMs)} outLatencyMs=${v(msg.outputLatencyMs)} at=${msg.final ? "end" : "played"}`;
}

/**
 * The one output queue: a browser's `played` is taken when the estimated end of the agent audio sent is at most this
 * far ahead (network and scheduling slack); one that left before newer audio was sent is not.
 */
export const OUT_PLAYED_TOLERANCE_MS = 250;
/** The language lock: at most one language note per this many agent replies. */
export const LANGUAGE_NOTE_EVERY = 3;

/** Languages written in a script other than Latin. */
const NON_LATIN = /^(?:he|ar|fa|ur|ru|uk|bg|el|yi)\b/i;

/**
 * The language the buyer speaks now, from their line (by script): Hebrew or Arabic letters name it; Latin letters
 * keep the current language when it is a Latin-script one, else `latin` (the call's Latin-script default);
 * no letters keep the current one.
 */
export function spokenLanguageOf(text: string, current: string, latin: string): string {
  if (/[\u0590-\u05FF]/.test(text)) return "he";
  if (/[\u0600-\u06FF]/.test(text)) return "ar";
  if (/[A-Za-z]/.test(text)) return NON_LATIN.test(current) ? latin : current;
  return current;
}

/**
 * The language a spoken line is stored with: the buyer may switch languages on a call. Cheap, by script:
 * Hebrew letters → "he"; Arabic letters → "ar"; Latin text in a conversation whose language is written in
 * another script → "en"; otherwise the conversation's language (chat stores the conversation's language too).
 */
export function lineLanguage(text: string, conversationLanguage: string | null): string {
  const conv = conversationLanguage || "en";
  if (/[\u0590-\u05FF]/.test(text)) return "he";
  if (/[\u0600-\u06FF]/.test(text)) return "ar";
  if (/[A-Za-z]/.test(text) && /^(?:he|ar|fa|ur|ru|uk|bg|el|yi)\b/i.test(conv)) return "en";
  return conv;
}

/** A final buyer transcript this soon after the last one, that is that line grown, revises it (see grownFrom). */
export const BUYER_LINE_REVISE_MS = 15_000;

/** `next` is `prev` with more words after it (a running transcript of one utterance), not the same line again. */
export function grownFrom(next: string, prev: string): boolean {
  const a = transcriptWords(next);
  const b = transcriptWords(prev);
  return !!b && a.length > b.length && a.startsWith(`${b} `);
}

/** A line the buyer cut short, as stored: the words actually said, then one "…" (lib/voice/cut-line.ts). */
export { cutLine };

/**
 * What a call runs on, loaded once at its start. `sales`: the version's sales settings (lib/sales-core/settings.ts),
 * resolved once per call from the playbook's optional `settings` (absent or invalid: the platform default), for the
 * tools to read. Step 1: read and logged only; no setting changes what the call does yet.
 */
type Loaded = {
  session: VoiceSession; conv: Conversation; lead: Lead; version: AgentVersion; account: SellerAccount; sales: SalesSettings;
  /**
   * The steps of this call's conversation flow (lib/voice/call-steps.ts callStepsOf: the flow's steps that are on,
   * numbered by position, with the stage definitions of lib/sales-core/stages.ts), resolved once when the call loads.
   * The default flow: the six stages, item for item, plus each step's kind.
   */
  steps: readonly ResolvedStep[];
};

/** The engine's closing system note, "Voice call ended · m:ss" (exported for the demo seeds). */
export const CALL_ENDED_TEXT = voiceCallEndedLine;

export class VoiceEngine {
  private readonly db: Db;
  private readonly model: RealtimeModel;
  private readonly clock: Clock;
  private readonly limits: Required<Omit<VoiceLimits, "deadlineSec" | "env">> & Pick<VoiceLimits, "deadlineSec" | "env">;
  private readonly out: (msg: ServerMessage | Uint8Array) => void;
  readonly sessionId: string;

  private readonly log: VoiceLog;
  private readonly onEnding: VoiceEngineDeps["onEnding"];
  private readonly writtenOpener: WrittenOpenerFn | undefined;
  private readonly recordingChoice: VoiceEngineDeps["recording"];
  /** Another engine's model side ("Classic + guards"); null: Current. */
  private readonly profile: VoiceProfile | null;
  /** Simulation room: the profile's role play (lib/practice/voice-profile.ts), null on every selling call. */
  private get rolePlay() { return this.profile?.rolePlay ?? null; }
  /** Text output and our speaker (the realtime + ElevenLabs engines); null: the model speaks (every other engine). */
  private readonly speaker: Speaker | null;
  private readonly player: SpeechPlayer | null;
  /** Text output: the replies handed to the speaker, by job id. */
  private readonly rtReplies = new Map<number, RtReply>();
  /** Text output: the turn being answered and the call's figures. */
  private rt = {
    /** When the buyer's speech stopped (OpenAI VAD), or their line came (typed, or a model without that event). */
    heardAt: null as number | null,
    sawSpeechStopped: false,
    toolRounds: 0,
    /** A response is in flight (started, not yet complete). */
    responseOpen: false,
    /** The tools the model called since the last response's text (named, so an end_call response's goodbye is spoken). */
    responseTools: [] as string[],
    dropped: 0,
    bargeIns: 0,
    chars: 0,
    times: [] as RtTimes[],
  };
  /**
   * Call wiring v2 (test calls), B3 (c): the recording notice asked for in the first line, marked as said on the session
   * only once that line, as stored (and as heard, after a cut), contains it. `messageId`: the first line's row.
   * Free recording notice (freeRecordingNoticeFor, test calls): `free`: the line counts when it mentions recording
   * (mentionsRecording, in `language`); a first line without it gets one ask after it (`ask`: queued, sent, done), and
   * the agent's next line (`afterId`) decides; `saidAfter`: said there (a later first-line verdict never unmarks it).
   */
  private noticeCheck: {
    notice: string; messageId: string | null; said: boolean;
    free: boolean; language: string; ask: "queued" | "sent" | "done" | null; afterId: string | null; saidAfter: boolean;
  } | null = null;
  /** Free recording notice, without the one output queue: the ask waits for the agent's response to end (as the time limit). */
  private noticeHeld = false;
  /**
   * Call wiring v2 (test calls), B3 (b), text output only: the quote just made, whose framing the next spoken reply
   * may word freely around its fixed amount phrases (lib/voice-guarded/quote-framing.ts); null otherwise. `sayThis`:
   * the fixed sentence spoken when the reply fails the check (engine-side only: the model's result has no say_this).
   */
  private quoteFraming: { sayThis: string; allowed: string[]; required: string[] } | null = null;
  /**
   * Call wiring v2 (test calls), W1, audio output (Gemini, GPT's own voice): the quote just made, framed by the model
   * with no script and checked AFTER the reply on its transcript (judgeAudioFraming): at most one corrective note per
   * quote. `turnId`: the reply's turn, once it ended (null: not yet); `late`: the row its late transcript goes to
   * (Gemini); `text`: what it said, as stored (a late transcript replaces it); `cut`: the buyer cut it. W4:
   * `itemValues`, the item unit prices (at least one must be said); `buyerLines`, the buyer lines stored when the
   * reply ended (a later one: the buyer spoke since).
   */
  private audioFraming: {
    allowedValues: number[]; totalValues: number[]; totalsSay: string; itemValues: number[];
    turnId: string | null; late: string | null; text: string; cut: boolean; buyerLines: number;
  } | null = null;
  /** W4: the buyer lines stored on this call so far (spoken or typed). */
  private buyerLinesStored = 0;
  /** W1: the corrective note waiting for the agent's response to end (sent once, then null). */
  private framingNote: string | null = null;
  /**
   * W1 (owner, 1 Dec 2026: three buyer lines lost to a note spoken just as the buyer answered the quote's closing
   * question): the quote correction (a wrong amount, the total missing) is held until the buyer's next turn has been
   * answered by the agent, then sent once; dropped when an agent reply in between said the quote's totals. `buyerLines`:
   * the buyer lines stored when the quote's reply ended (a later one: the buyer's turn came); `check`: the agent reply
   * being checked (Gemini: after its late transcript, as the quote's reply), `afterBuyer`: it answers the buyer's turn.
   */
  private heldCorrection: {
    note: string; allowedValues: number[]; totalValues: number[]; buyerLines: number;
    check: { turnId: string; late: string | null; text: string; afterBuyer: boolean } | null;
  } | null = null;
  /**
   * The after-question guard (BOOKKEEPING_TOOLS). `afterQ`: the tool calls since the agent's last spoken output, with
   * the results still out, and (once all are in) whether that output ended with a question, the agent's text then
   * and when. `afterQDrop`: the continuation being dropped now. `lastSaid`: the agent's latest spoken output since the
   * buyer last spoke ("" once they speak).
   */
  private afterQ: { tools: string[]; pending: number; question: boolean; speaks: boolean; said: string; turnId: string | null; turnText: string; at: number } | null = null;
  private afterQDrop: { tools: string[]; turnId: string | null; turnText: string; text: string; raw: string; audioMs: number; audio: boolean } | null = null;
  /**
   * The contract (test calls): end_call ran after the goodbye was said. The model's own continuation after its result
   * is dropped like an after-question one (live Gemini, 3 Dec 2026: "Goodbye. The call has ended.").
   */
  private endCallQuiet = false;
  /** The contract (test calls): what the first ok record_opt_out of this call answered; a later one gets it again, not run. */
  private optOutAnswer: { id: string; result: Record<string, unknown> } | null = null;
  /** The opt-out the app recorded itself (the buyer's words, codeOptOut): the model's record_opt_out after it is not run again. */
  private optOutRun: ToolResult | null = null;
  /** A drop ended before its response did (the buyer spoke, a note): that response's turn-done still ends the agent's line as said. */
  private afterQDoneFor: string | null = null;
  /** After a drop ended at a tool call (Gemini's transcript is the whole turn so far): the dropped words are cut from it. */
  private afterQSkip: { turnId: string; keep: string; from: string } | null = null;
  private afterQDrops = 0;
  private lastSaid = "";
  /** The call's recording (null: not recorded). */
  private recorder: CallRecorder | null = null;
  /** The call clock (ms since connect) when the call ended: the recording's end. */
  private endedAtMs: number | null = null;
  /** This call is recorded: its instructions carry the one recording rule (lib/voice/instructions.ts RECORDED_CALL_RULE). */
  private recorded = false;
  /**
   * The conversation's latest quote on this call waits for the team's approval (create_quote held it): the order
   * form is refused until a later create_quote returns a ready quote, or the quote is no longer awaiting approval.
   * `id` is null when the result named no quote id.
   */
  private heldQuote: { id: string | null } | null = null;
  /** Call wiring v2: the latest quantity of each item the model named in check_fit, create_quote or check_offer on this call. */
  private quoteLines = new Map<string, number>();
  /** The quote-quantities guard last refused when the call had this many lines (null: never): its no-dead-lock path. */
  private qtyRefusedAt: number | null = null;
  /** This call's agent handed the conversation to the team (hand_off_to_human): the call itself goes on. */
  private handedOffHere = false;
  /** Test calls: the index of the buyer's line when the model recorded a request for a person (asks_for_person); -1: none. */
  private personAskedAt = -1;
  /** The number of call lines when a hand-off (or a booked call with the team) last ran; -1: none. */
  private personCoveredAt = -1;
  /** Test calls: the app ran the promised hand-off at the end of the call (once). */
  private autoHandOffDone = false;
  /** Counts of the relay's diagnostics (RealtimeEvent "diagnostic"), logged when the call ends. */
  private readonly diagnostics = new Map<string, number>();
  private endBy: VoiceEndBy | null = null;
  private clientClose: VoiceEndDetail["clientClose"];
  private modelClose: VoiceEndDetail["modelClose"];
  private lastError: string | undefined;
  /** Provider event types already logged in this call (once per type). */
  private providerSeen = new Set<string>();
  /** When the current model connection came up, and whether it sent any agent audio yet. */
  private connAt: number | null = null;
  private connAudio = false;
  /** The model generation whose close or going-away already started a reconnect (both can come for one connection). */
  private closeHandledGen = -1;
  /** The model closed a session before it said anything: one retry with proven session fields only. */
  private earlyRetryUsed = false;
  private safeConfig = false;
  /**
   * L (test calls, GPT-Realtime): the first setup carried the transcription language hint and was refused (or closed
   * early): one retry of the same full config without the hint, before the safe retry (which has no transcription at
   * all for OpenAI, so the buyer's lines would not be transcribed). Off for the rest of the call.
   */
  private transcriptionHintOff = false;
  /**
   * ElevenLabs Realtime only: its last retry runs without tools (the provider refused the setup with them, or refused
   * the safe config too). Set for the rest of the call; the log, the snapshot and the call card say so.
   */
  private toolsDropped = false;
  private loaded: Loaded | null = null;
  /** This call's resolved sales settings (lib/sales-core/settings.ts), or null before the call has loaded. */
  get salesSettings(): SalesSettings | null {
    return this.loaded?.sales ?? null;
  }

  /** The call's steps once loaded (lib/voice/call-steps.ts; their texts: lib/sales-core/stages.ts), for tests. */
  get stageDefinitions(): readonly ResolvedStep[] | null {
    return this.loaded?.steps ?? null;
  }

  /** The call's steps (none loaded yet: the default flow's). */
  private get steps(): CallSteps {
    return this.loaded?.steps ?? DEFAULT_CALL_STEPS;
  }

  /** A text holding a stage block, with the call's steps and stage definitions (lib/voice/call-stage.ts callStageText). */
  private stageText(text: string): string {
    return callStageText(text, this.steps);
  }

  /** The call's instructions with the call's stage definitions (their "## Stage now" block). */
  private withStageDefinitions(ctx: VoiceCallContext): VoiceCallContext {
    const instructions = this.stageText(ctx.instructions);
    return instructions === ctx.instructions ? ctx : { ...ctx, instructions };
  }
  private conn: RealtimeConnection | null = null;
  private gen = 0;
  private started = false;
  private ended = false;
  /** The session row was ended from outside (the starter's "End that call"): this call stops and still stores its figures. */
  private endedExternally = false;
  private stopping: Promise<void> | null = null;
  private queue: Promise<void> = Promise.resolve();
  private state: VoiceState | null = null;

  private callStart: number | null = null;
  /**
   * The model event trace (log lines only, never read by the call): the response whose audio is going out, numbered
   * per call. A response ends at the model's turn-done, a barge-in, or a tool result (the audio after a result is
   * the model's next response: on Gemini, BLOCKING tools make it continue by itself).
   */
  private traceResp: { n: number; at: number; audioMs: number; textFrom: number; closedBy: string | null } | null = null;
  private traceRespSeq = 0;
  /** When each tool call came from the model (the trace's `took`). */
  private traceCallAt = new Map<string, number>();
  private maxSec = 0;
  private muted = false;
  private agentTurn: AgentTurn | null = null;
  private agentSpeaking = false;
  private buyerTurn: { id: string; startMs: number } | null = null;
  private buyerEndedAt: number | null = null;
  private turnSeq = 0;
  private agentMessages = 0;
  private answerTimes: number[] = [];
  private lines: TranscriptLine[] = [];
  /** The last agent line stored in this call (see finalizeAgentTurn). */
  private lastLine: StoredLine | null = null;
  /**
   * The per-line trace (lib/trace/call.ts, WP5): created once the call is loaded; null before, on a practice call
   * (the model's lines are the AI buyer's) and when it could not be made. Never read by the call itself.
   */
  private callTrace: CallTrace | null = null;
  private readonly traceDeps: VoiceEngineDeps["trace"];
  /** The trace: the step of the last stage block sent to the model (instructions or a tool result); null: none yet. */
  private traceStep: TurnStep | null = null;
  /** The buyer's last spoken line stored in THIS call (its row), while a later transcript of it may still come. */
  private lastBuyerLine: { messageId: string; turnId: string; text: string; startMs: number; at: number } | null = null;
  /** The stage the voice model last saw (stageKey of its instructions or of the last full update_deal_state result). */
  private stageDelivered: string | null = null;
  /**
   * Call wiring v2: the stage (callStageKey) of the last stage block THIS model connection got in a tool result
   * (null: none yet). Reset on every connection (start, reconnect, wake): a new session has none of the old results.
   */
  private stageSentConn: string | null = null;
  /**
   * A lean test call (its instructions say so: VoiceCallContext.lean): the lean call's tool definitions
   * (toolOverrides), its stage wording on tool results (leanStage) and the server's count of price questions
   * (lib/sales-core price_before_quote / price_asked_again). False on every buyer call.
   */
  private leanCall = false;
  private toolOverrides: Readonly<Record<string, ToolOverride>> | null = null;
  private readonly priceAsks = new PriceAskCounter();
  /**
   * A lean test call's price question found in the buyer's own words (looksLikePriceQuestion), counted by the server,
   * not yet given to the model: it rides on the next tool result, else one quiet note when the agent's turn ends with
   * no tool. Once per ask; the buyer's next line drops it.
   */
  private pricePending: { line: number; facts: PriceQuestion; next: string } | null = null;
  /** The buyer line whose price question the agent's own save (update_deal_state price_asked) already answered. */
  private priceSavedLine = Number.NEGATIVE_INFINITY;
  /**
   * A lean test call: the buyer line (priceLineNow) during which create_quote was refused only for before-quote fields;
   * a save in the same buyer turn that gives them points back to create_quote (quoteNowNext).
   */
  private quoteFieldsRefusedLine = Number.NEGATIVE_INFINITY;
  /** The browser said it can play the agent (`{t:"ready"}`). */
  private clientReady = false;
  /** When the first agent audio of the call went to the browser (the `heard` log line's delta). */
  private firstAudioSentAt: number | null = null;
  /** The browser's `heard` was logged (once per call). */
  private heardLogged = false;
  /** The opening line, until it is asked for (see sendOpener). */
  private pendingOpener: { prompt: string; kind: string; since: number } | null = null;
  /** A held greeting (limits.holdGreeting): "Protect the opening line" starts when the opener is asked for, not at go-live. */
  private protectOnOpener = false;
  /** The held greeting was never released: the call ends as not started (callFigures: no duration, no cost). */
  private notStarted = false;
  /** The call continues a chat (a pick-up line instead of an opener). */
  private continuingCall = false;
  /** The sales profile in this call's instructions (test calls; lib/voice/sales-profile.ts), or null: the snapshot and the log say it. */
  private salesProfile: SalesProfileId | null = null;
  /** This call stored its first agent line (the pick-up line, on a continuing call). */
  private firstLineStored = false;
  /** Tool calls the model cancelled (RealtimeEvent "tool-cancelled"). */
  private readonly cancelledCalls = new Set<string>();
  /** The row the late transcription of the last ended response belongs to ("none": it stored no row); null: none due. */
  private lateTarget: string | null = null;
  /** The text of a turn stored as cut by the buyer's line, until its response ends (agent-transcript). */
  private cutText: string | null = null;
  /**
   * The language the call speaks now: the call's language at the start, then the language of the buyer's last
   * line (by script). Every instruction the engine injects names it, and reconnects and wakes start in it.
   */
  private spokenLanguage = "en";
  /** The call's Latin-script default (the call's language when Latin-script, else English). */
  private latinLanguage = "en";
  /**
   * Call wiring v2 (test calls), L: the languages this call may speak (lib/voice-guarded/language.ts callLanguagesOf).
   * Set: the language changes only through switch_language (the buyer's script no longer changes it). Null: as before.
   */
  private callLanguages: string[] | null = null;
  /** L: the last language heard on a test call that did not change the call's (logged once per change). */
  private heardLanguage: string | null = null;
  /** Tool calls of a turn that said nothing yet (cut before its first word), for the next line. */
  private carriedTools: ToolRun[] = [];
  /** Usage snapshots, totalled whether the provider reports them per session or per turn. */
  /** OpenAI reports usage per response (summed); Gemini: the cumulative-or-per-turn heuristic. Set in the constructor. */
  private usageAcc: RealtimeUsageAccumulator;
  private providerSessionId: string | null = null;
  private pendingEnd: VoiceEndReason | null = null;
  private optedOut = false;
  private reconnectUsed = false;
  private reconnecting = false;
  private lastStamp = 0;
  private errorCode: VoiceErrorCode | null = null;
  private timers: Record<"warn" | "limit" | "quiet" | "idle" | "falseWake" | "grace" | "stats" | "reconnect" | "heartbeat" | "ready" | "opener" | "framing" | "correction", TimerHandle | null> = {
    warn: null, limit: null, quiet: null, idle: null, falseWake: null, grace: null, stats: null, reconnect: null, heartbeat: null, ready: null, opener: null, framing: null, correction: null,
  };
  /**
   * "Protect the opening line" (test calls only for now: lib/voice/settings.ts openerProtectionFor): from the call's
   * start until the opener's audio has played out in the browser (estimated: its audio length from when each piece went
   * out), at most OPENER_PROTECT_CAP_MS, the buyer's microphone audio is not sent to the model (nothing is sent; the
   * recording still gets it) and nothing counts as a barge-in. `playEnd`: when the agent audio sent so far ends playing.
   */
  private openerGuard: { since: number; playEnd: number | null } | null = null;

  // Standby (lib/voice/call-rules.ts): the model is disconnected while the buyer is quiet; our detector listens.
  /** On standby since this clock time (null: not on standby). */
  private standbySince: number | null = null;
  /** A wake is reconnecting the model; mic audio waits in `wakeAudio`. */
  private waking = false;
  private wakeAudio: Uint8Array[] = [];
  private wakeAudioMs = 0;
  private readonly vad: EnergyVad;
  private readonly preRoll: PcmRing;
  /** The wake being measured (detected at, its log entry), until the first agent audio. */
  private currentWake: { at: number; entry: WakeEntry } | null = null;
  private lastWakeAt = -Infinity;
  private wakeLog: WakeEntry[] = [];
  private falseWakes = 0;
  /** Quiet since (clock time): the idle end counts from here across false wakes; null after the buyer is heard. */
  private quietSince: number | null = null;
  /** The buyer has the order form open (sent in this call, or noteOrderFormOpen): no idle end before the limit. */
  private formOpen = false;
  /** Model-connected time: what is paid. */
  private activeMs = 0;
  private activeSince: number | null = null;
  private toolsRunning = 0;
  private standbys = 0;
  private queueDepth = 0;
  /** The agent finished its first turn in this call (the opening line): standby only after it. */
  private openerDone = false;
  /**
   * OpenAI realtime: the buyer's transcription completes AFTER the answer to it has started (the live calls of
   * 22 Nov 2026: about 13 ms after the answer was stored). Their buyer line is put before the answer it got.
   * Gemini closes the buyer's turn before the answer starts: never set, its order is as it was.
   */
  private readonly lateBuyerTranscript: boolean;
  /**
   * The one numbered output queue (lib/voice/output-queue.ts; test calls, ONE_VOICE_QUEUE_FOR_BUYER_CALLS): null on a
   * call without it (everything as before). `outPlayEnd`: when the browser will have played the agent audio sent so
   * far (clock time, estimated); `outUnplayed`: agent audio went out and the browser's `played` has not come since.
   */
  private outQ: OutputQueue | null = null;
  /**
   * The language lock (lib/voice/settings.ts languageLockFor; test calls, LANGUAGE_LOCK_FOR_BUYER_CALLS): the call's
   * language changes only through switch_language; a reply in another language (by its words) gets one note, at
   * most one per LANGUAGE_NOTE_EVERY replies. `langIgnore`: the product names' words (never counted).
   */
  private langLock = false;
  private langIgnore: Set<string> = new Set();
  private langReplies = 0;
  private langNoteAt: number | null = null;
  /** Text + ElevenLabs: a wrong-language reply was not spoken and the same answer was asked for again (once). */
  private langRetry: { from: string } | null = null;
  private outPlayEnd = 0;
  private outUnplayed = false;

  constructor(deps: VoiceEngineDeps) {
    this.db = deps.db;
    this.model = deps.model;
    // ElevenLabs Realtime speaks the OpenAI-compatible protocol: usage per response, the buyer's transcription late.
    const openai = /^openai\/|gpt-realtime/i.test(this.model.modelId) || isElevenRealtimeModel(this.model.modelId);
    this.usageAcc = new RealtimeUsageAccumulator(openai ? "per_response" : "auto");
    this.lateBuyerTranscript = openai;
    this.clock = deps.clock ?? systemClock;
    this.out = deps.send;
    this.sessionId = deps.sessionId;
    this.limits = { ...DEFAULTS, ...deps.limits };
    this.log = deps.log ?? consoleVoiceLog;
    this.onEnding = deps.onEnding;
    this.writtenOpener = deps.writtenOpener;
    this.traceDeps = deps.trace;
    this.recordingChoice = deps.recording;
    this.profile = deps.profile ?? null;
    this.speaker = deps.speaker ?? null;
    this.player = this.speaker ? new SpeechPlayer({
      speaker: this.speaker, clock: this.clock, frameBytes: PIPELINE_TIMING.frameBytes, leadMs: PIPELINE_TIMING.leadMs,
      send: (frame, job) => this.onSpeechFrame(frame, job),
      onFirstAudio: (job) => this.onSpeechFirstAudio(job),
      onChars: (n) => void (this.rt.chars += n),
      onJobEnd: (job) => this.onSpeechJobEnd(job),
      onIdle: () => this.afterSpeech(),
      log: (level, line) => (level === "warn" ? this.log.warn : this.log.info).call(this.log, voiceLine(this.sessionId, line)),
    }) : null;
    this.speaker?.setLog?.((level, line) => (level === "warn" ? this.log.warn : this.log.info).call(this.log, voiceLine(this.sessionId, `trace t=${this.offsetMs()} ${line}`)));
    this.vad = new EnergyVad(this.limits.vad);
    this.preRoll = new PcmRing(this.limits.preRollMs);
  }

  // -------------------------------------------------------------------------
  // Transport API
  // -------------------------------------------------------------------------

  /** Loads the call, checks the gates, connects the model and asks it for the opener. */
  start(): Promise<void> {
    if (this.started) return this.queue;
    this.started = true;
    return this.enqueue(() => this.doStart());
  }

  onClientMessage(msg: import("./protocol").ClientMessage): void {
    if (this.ended) return;
    if (msg.t === "wake") return this.tapWake();
    switch (msg.t) {
      case "start":
        void this.start();
        return;
      case "mute":
        this.muted = msg.on;
        return;
      case "text":
        this.trace(`buyer typed len=${msg.text.length}`);
        this.outQ?.buyer();
        this.buyerActivity();
        void this.enqueue(() => this.handleBuyerFinal(msg.text, true));
        return;
      case "end":
        void this.stop("user_hangup");
        return;
      case "ping":
        return;
      case "ready":
        if (!this.clientReady) this.log.info(voiceLine(this.sessionId, browserReadyLine(msg)));
        this.clientReady = true;
        this.sendOpener("ready");
        return;
      case "heard":
        // Log only: when the first agent audio actually started playing in the browser (once per call).
        if (this.heardLogged) return;
        this.heardLogged = true;
        this.trace(browserHeardLine(this.firstAudioSentAt === null ? null : this.clock.now() - this.firstAudioSentAt, msg));
        return;
      case "context":
        this.onFormContext(msg);
        return;
      case "played":
        this.onPlayed(msg.tailMs);
        return;
    }
  }

  /**
   * The browser's agent playback ran empty (the one output queue only; a page sends it only when the `call` message
   * asked). A `played` that left before the audio sent since (the browser's queue cannot be empty yet) is not taken.
   */
  private onPlayed(tailMs: number) {
    if (!this.outQ) return;
    const ahead = Math.round(this.outPlayEnd - this.clock.now());
    if (ahead > OUT_PLAYED_TOLERANCE_MS) {
      this.trace(`browser played (stale: ${ahead}ms of agent audio sent since)`);
      return;
    }
    this.outUnplayed = false;
    this.trace(`browser played tail=${tailMs}ms`);
    this.outQ.touch();
    this.outQ.kick();
  }

  /** What holds an engine-requested response back now (the one output queue). */
  private outGate(): OutGate {
    return {
      midResponse: this.agentMidResponse() || this.toolsRunning > 0 || (!!this.speaker && (this.rt.responseOpen || !!this.player?.active)),
      playing: this.outUnplayed,
      buyerSpeaking: this.buyerTurn !== null,
      offline: !this.conn || this.reconnecting || this.waking || this.standbySince !== null,
    };
  }

  /** Agent audio went to the browser (the one output queue: it plays until about outPlayEnd). */
  private outAudio(bytes: number) {
    if (!this.outQ) return;
    const now = this.clock.now();
    this.outPlayEnd = Math.max(this.outPlayEnd, now) + pcmDurationMs(bytes);
    this.outUnplayed = true;
  }

  /** The browser dropped the agent audio it had queued (flush): nothing of it plays any more. */
  private outFlushed() {
    if (!this.outQ) return;
    this.outUnplayed = false;
    this.outPlayEnd = this.clock.now();
  }

  /**
   * A response the engine asks for: with the one output queue it waits its turn there (NOTE_POLICY); without it, it
   * goes now, exactly as before. `send` runs when it goes (it checks the connection itself).
   */
  private outNote(kind: OutNoteKind, send: () => void) {
    if (this.outQ) this.outQ.note(kind, send);
    else send();
  }

  /**
   * The order form open in another tab (lib/voice/form-context.ts): a quiet note to the model, throttled, never
   * answered aloud. The form being open also lifts standby's idle end (noteOrderFormOpen). A note never wakes the
   * model: the latest one is part of the instructions of every later connection (sessionConfig).
   */
  private formNotes: FormContextNotes | null = null;
  /** The last form context the buyer's form tab reported in this call (order_form_status). */
  private formLast: import("./form-context").FormContext | null = null;
  /** The latest form note: part of the instructions of every later model connection (a wake, a reconnect). */
  private formNote: string | null = null;
  /**
   * Gemini Live answers any completed client turn, and the Gateway's text item reaches it as one: a note sent
   * mid-call can make it speak with nothing to say (the live call's "<no speech detected>"). On Gemini a note
   * therefore never goes in mid-call; it rides in the instructions of the next connection instead.
   */
  private notesMidCall(): boolean {
    return schemaFamilyOf(this.model.modelId) !== "gemini";
  }
  private onFormContext(msg: Extract<import("./protocol").ClientMessage, { t: "context" }>): void {
    this.noteOrderFormOpen();
    // What order_form_status answers (a known step only: an unknown id is no step).
    this.formLast = { step: msg.step, event: msg.event };
    this.formNotes ??= new FormContextNotes(this.clock, (note) => {
      if (this.ended) return;
      // Every engine (a profile too since 26 Nov 2026): Current's way. Classic sent the note mid-call on Gemini as well,
      // and right after a wake, where Gemini answers it as a turn (notesMidCall).
      this.formNote = note;
      if (!this.notesMidCall()) return;
      // Off the line (standby, a wake or a reconnect under way): nothing now, the next connection's instructions carry it.
      if (this.conn && !this.reconnecting && !this.waking && this.standbySince === null && this.conn.sendNote) {
        this.noteSent("order form step");
        this.conn.sendNote(note);
      }
    });
    this.formNotes.push({ step: msg.step, event: msg.event });
  }

  onClientAudio(bytes: Uint8Array): void {
    if (this.ended || this.muted) return;
    // Forward first; the recording (left channel: the mic as received) only queues its work for after.
    this.forwardClientAudio(bytes);
    // Not while a held greeting waits for the page (the chat is not on screen yet; the recording notice is not said).
    if (this.callStart !== null && !this.greetingHeld()) this.recorder?.buyer(bytes, this.offsetMs());
  }

  /** The greeting is held for the page (limits.holdGreeting) and the page has not released it yet. */
  private greetingHeld(): boolean {
    return !!this.limits.holdGreeting && !this.clientReady && !!this.pendingOpener;
  }

  private forwardClientAudio(bytes: Uint8Array): void {
    // Before the opening line is asked for, the buyer's audio does not reach the model (one opening only); while the
    // opening line is protected, neither (openerGuard).
    if (this.pendingOpener || this.openerGuard) return;
    if (this.standbySince !== null) return this.listenOnStandby(bytes);
    if (this.waking) return this.holdWakeAudio(bytes);
    if (!this.conn || this.reconnecting) return;
    this.conn.sendAudio(bytes);
  }

  /**
   * The buyer opened the order form (the bubble's form context): while it is open the call has no
   * idle end on standby, only the call's total limit. Sending the form in this call does the same.
   */
  noteOrderFormOpen(): void {
    this.formOpen = true;
    if (this.standbySince !== null) this.clearTimer("idle");
  }

  /** True while the model is disconnected for standby (tests, the harness). */
  get onStandby(): boolean {
    return this.standbySince !== null;
  }

  /**
   * The browser's socket dropped: the call ends now (never keep a paid model socket open). `close`: the socket's
   * close code and reason; `idle`: the relay closed it because the browser went silent.
   */
  onClientGone(close?: { code?: number | null; reason?: string; idle?: boolean }): Promise<void> {
    if (close && !this.ended) this.clientClose = { code: close.code ?? null, reason: clip(close.reason) };
    return this.stop("connection_lost", undefined, close?.idle ? "client_idle" : "client_closed");
  }

  /** Ends the call. Idempotent: a second call returns the first one's promise. `by`: what triggered it (else from the reason). */
  stop(reason: VoiceEndReason, code?: VoiceErrorCode, by?: VoiceEndBy): Promise<void> {
    if (this.stopping) return this.stopping;
    this.ended = true;
    this.outQ?.stop();
    if (this.callStart !== null) this.endedAtMs = this.offsetMs();
    this.endBy = by ?? BY_REASON[reason] ?? "error";
    if (code) this.errorCode = code;
    for (const k of Object.keys(this.timers) as (keyof typeof this.timers)[]) {
      this.clock.clearTimeout(this.timers[k]);
      this.timers[k] = null;
    }
    // Text output: our speaker stops with the call (a paid speech stream is never left open either).
    if (this.player?.active) this.player.cancel();
    this.closeModel();
    // A dropped browser: the row is written first, at once (not behind queued work), so the end survives the
    // function being stopped right after; the slower steps follow.
    const rowFirst = reason === "connection_lost" ? this.writeFinalRow(reason) : null;
    this.stopping = this.enqueue(() => this.finish(reason, rowFirst), true);
    // The host keeps the function alive until the end is stored (the route: waitUntil).
    this.onEnding?.(this.stopping);
    return this.stopping;
  }

  /** Resolves when every queued piece of work has run (tests). */
  async idle(): Promise<void> {
    let q: Promise<void>;
    do {
      q = this.queue;
      await q;
    } while (q !== this.queue);
  }

  get isEnded() {
    return this.ended;
  }

  // -------------------------------------------------------------------------
  // Internals: queue, sending, timers
  // -------------------------------------------------------------------------

  private enqueue(fn: () => Promise<void>, evenIfEnded = false): Promise<void> {
    this.queueDepth++;
    const run = async () => {
      try {
        if (this.ended && !evenIfEnded) return;
        await fn();
      } finally {
        this.queueDepth--;
      }
    };
    const p = this.queue.then(run).catch((e) => {
      // One short line: the error and its cause, never a query's parameters.
      (this.log.error ?? this.log.warn).call(this.log, voiceLine(this.sessionId, `engine error: ${errorSummary(e)}`));
      if (!this.ended) this.fail("error", "internal");
    });
    this.queue = p;
    return p;
  }

  /**
   * Whose agent audio the browser is getting (agent_audio, display only): the turn, and whether its whole length was
   * told. Changes only with the turn (and after a flush), so it adds one small frame per spoken turn.
   */
  private audioMark: { id: string; total: boolean } | null = null;

  private markAgentAudio(id: string, totalMs: number | null = null) {
    const m = this.audioMark;
    if (m && m.id === id && (m.total || totalMs === null)) return;
    this.audioMark = { id, total: totalMs !== null };
    this.send(totalMs === null ? { t: "agent_audio", id } : { t: "agent_audio", id, totalMs: Math.round(totalMs) });
  }

  private send(msg: ServerMessage | Uint8Array) {
    if (this.firstAudioSentAt === null && msg instanceof Uint8Array && msg.byteLength > 0) this.firstAudioSentAt = this.clock.now();
    // A flush drops what the browser queued: the next agent audio says again whose it is.
    if (!(msg instanceof Uint8Array) && msg.t === "flush") this.audioMark = null;
    try {
      this.out(msg);
    } catch (e) {
      console.error("[voice] send to client failed", e);
    }
  }

  private setState(state: VoiceState) {
    if (this.state === state) return;
    this.state = state;
    this.send({ t: "state", state });
  }

  private timer(k: keyof typeof this.timers, ms: number, fn: () => void) {
    this.clock.clearTimeout(this.timers[k]);
    this.timers[k] = this.clock.setTimeout(() => {
      this.timers[k] = null;
      if (!this.ended) fn();
    }, ms);
  }

  private clearTimer(k: keyof typeof this.timers) {
    this.clock.clearTimeout(this.timers[k]);
    this.timers[k] = null;
  }

  private closeModel() {
    const c = this.conn;
    this.conn = null;
    this.gen++;
    if (this.activeSince !== null) {
      this.activeMs += Math.max(0, this.clock.now() - this.activeSince);
      this.activeSince = null;
    }
    if (!c) return;
    try {
      c.close();
    } catch (e) {
      console.error("[voice] model close failed", e);
    }
  }

  private offsetMs() {
    return this.callStart === null ? 0 : Math.max(0, Math.round(this.clock.now() - this.callStart));
  }

  /** A created_at strictly after every row this call wrote (and after tools' own rows, which wait a millisecond too). */
  private async stamp(): Promise<Date> {
    while (Date.now() <= this.lastStamp) await new Promise((r) => setTimeout(r, 1));
    this.lastStamp = Date.now();
    return new Date(this.lastStamp);
  }

  private answerMsAvg(): number | null {
    return this.answerTimes.length ? Math.round(this.answerTimes.reduce((a, b) => a + b, 0) / this.answerTimes.length) : null;
  }

  /** Model-connected seconds so far (standby and reconnect gaps excluded). */
  private activeSec(): number {
    const open = this.activeSince === null ? 0 : Math.max(0, this.clock.now() - this.activeSince);
    return Math.round((this.activeMs + open) / 1000);
  }

  /** A model connection is up from now (start, reconnect, wake): its time is paid and its usage counters start at 0. */
  private modelUp(conn: RealtimeConnection) {
    this.conn = conn;
    this.stageSentConn = null;
    this.connAt = this.clock.now();
    this.connAudio = false;
    this.traceResp = null;
    this.activeSince = this.clock.now();
    this.usageAcc.newSession();
  }

  /** Cost so far, from the latest usage snapshot and the model-connected time (0 for the scripted model). */
  private costSoFar(): number {
    if (this.model.mode === "scripted" || this.callStart === null) return 0;
    if (this.speaker) return this.callFigures().costMicros;
    return realtimeCallCost(this.model.modelId, this.usageAcc, this.activeSec()).costMicros;
  }

  private sendStats() {
    this.send({ t: "stats", durationSec: Math.round(this.offsetMs() / 1000), costMicros: this.costSoFar(), answerMsAvg: this.answerMsAvg() });
  }

  private statsLoop() {
    this.timer("stats", this.limits.statsEveryMs, () => {
      this.sendStats();
      // The recording writes each chunk once the call clock passes its end, also while nobody speaks.
      if (this.callStart !== null) this.recorder?.tick(this.offsetMs());
      this.statsLoop();
      void this.enqueue(() => this.checkEndedExternally());
    });
  }

  private heartbeatLoop() {
    this.timer("heartbeat", this.limits.heartbeatMs, () => {
      this.heartbeatLoop();
      void this.enqueue(() => this.writeHeartbeat());
    });
  }

  /**
   * The live row's provisional figures: duration so far and the usage and cost as if the call ended now (no
   * endDetail). Only while the row is live: the call's own end (or an end from elsewhere) is never overwritten.
   */
  private async writeHeartbeat() {
    if (this.ended || this.callStart === null) return;
    const { durationSec, usage, costMicros } = this.callFigures();
    // The recording keeps writing chunks while the line is quiet (silence), and its progress goes on the row.
    this.recorder?.tick(this.offsetMs());
    const rec = this.recorder?.stored;
    await this.db.update(voiceSessions).set({ durationSec, usage, costMicros, ...(rec ? { recordingChunks: rec.chunks, recordingBytes: rec.bytes, recordingSec: rec.sec } : {}) })
      .where(and(eq(voiceSessions.id, this.sessionId), eq(voiceSessions.status, "live")));
  }

  /**
   * The call's figures as of now: duration (the whole call), and the usage record and cost. Live: the larger of the
   * usage-based and the duration-based cost (active seconds), both kept with the basis (never undercounted).
   * Scripted: always 0; the fake counts are kept with basis "none".
   */
  private callFigures(): { connected: boolean; durationSec: number; activeSec: number; usage: VoiceCallUsageRecord | null; costMicros: number } {
    // A held greeting never released: as a call that never connected (nothing was asked of the model, nothing is billed).
    const connected = this.callStart !== null && !this.notStarted;
    const durationSec = connected ? Math.round(this.offsetMs() / 1000) : 0;
    // Paid time is the model-connected time (standby excluded); durationSec stays the whole call.
    const activeSec = Math.min(durationSec, this.activeSec());
    const times: VoiceCallTimes = { activeSec, standbySec: Math.max(0, durationSec - activeSec), standbys: this.standbys, wakes: this.wakeLog.length, falseWakes: this.falseWakes, wakeLog: this.wakeLog };
    let usage: VoiceCallUsageRecord | null = null;
    let costMicros = 0;
    if (this.speaker) {
      // Text output and ElevenLabs: the realtime model's usage (text out; floor: listening only) plus the characters spoken.
      const live = this.model.mode === "live" && connected;
      const realtime = live ? rtRealtimeCost(this.model.modelId, this.usageAcc, activeSec) : null;
      const speak = rtSpeakCost(this.speaker.modelId, this.rt.chars);
      const speakCostMicros = live ? speak.costMicros : 0;
      costMicros = (realtime?.costMicros ?? 0) + speakCostMicros;
      if (realtime || this.usageAcc.events > 0 || connected) {
        const a = this.usageAcc;
        const base: VoiceCallUsageRecord = realtime?.usage
          ?? { ...a.total, usageCostMicros: 0, durationCostMicros: 0, basis: "none", usageEvents: a.events, firstSnapshot: a.first, lastSnapshot: a.last };
        usage = { ...base, ...times, rtEleven: this.rtUsage(realtime?.costMicros ?? 0, speakCostMicros, speak.known) } as VoiceCallUsageRecord;
      }
      return { connected, durationSec, activeSec, usage, costMicros };
    }
    if (this.model.mode === "live" && connected) {
      // Tokens (usage, or the duration floor), plus the connected seconds for a session-priced model (ElevenLabs Realtime).
      ({ costMicros, usage } = realtimeCallCost(this.model.modelId, this.usageAcc, activeSec));
      usage = { ...usage, ...times };
    } else if (this.usageAcc.events > 0 || connected) {
      const a = this.usageAcc;
      usage = { ...a.total, usageCostMicros: 0, durationCostMicros: 0, basis: "none", usageEvents: a.events, firstSnapshot: a.first, lastSnapshot: a.last, ...times };
    }
    return { connected, durationSec, activeSec, usage, costMicros };
  }

  /** On each stats tick: a session row ended elsewhere ("End that call") stops this call. */
  private async checkEndedExternally() {
    const [row] = await this.db.select({ status: voiceSessions.status, endReason: voiceSessions.endReason }).from(voiceSessions)
      .where(eq(voiceSessions.id, this.sessionId));
    if (row?.status !== "ended" || this.ended) return;
    this.endedExternally = true;
    void this.stop(row.endReason ?? "user_hangup", undefined, "ended_elsewhere");
  }

  private fail(reason: VoiceEndReason, code: VoiceErrorCode, by?: VoiceEndBy) {
    this.errorCode = code;
    this.log.warn(voiceLine(this.sessionId, `call failing: ${code} (${by ?? BY_REASON[reason]})`));
    this.send({ t: "error", code });
    void this.stop(reason, code, by);
  }

  // -------------------------------------------------------------------------
  // Start
  // -------------------------------------------------------------------------

  private async doStart() {
    this.setState("connecting");
    const [session] = await this.db.select().from(voiceSessions).where(eq(voiceSessions.id, this.sessionId));
    if (!session) return this.fail("error", "not_found");
    if (session.status !== "pending") return this.fail("error", "not_pending");
    const accountId = session.accountId;
    const [[conv], [account]] = await Promise.all([
      this.db.select().from(conversations).where(and(eq(conversations.id, session.conversationId), eq(conversations.accountId, accountId))),
      this.db.select().from(sellerAccounts).where(eq(sellerAccounts.id, accountId)),
    ]);
    if (!conv || !account) return this.fail("error", "not_found");
    const [[lead], [version], deal] = await Promise.all([
      this.db.select().from(leads).where(and(eq(leads.id, conv.leadId), eq(leads.accountId, accountId))),
      this.db.select().from(agentVersions).where(and(eq(agentVersions.id, session.agentVersionId ?? conv.agentVersionId), eq(agentVersions.accountId, accountId))),
      readDealState(this.db, accountId, conv.leadId),
    ]);
    if (!lead || !version) return this.fail("error", "not_found");
    // Gates (as runBuyerTurn): nothing automated on a closed, opted-out, handed-off or paused conversation.
    if (conv.status === "closed" || lead.status === "opted_out") return this.fail("error", "conversation_closed");
    if (conv.status === "human") return this.fail("error", "human_handling");
    if (account.status === "paused") return this.fail("error", "account_paused");
    if (this.model.mode === "live") {
      if (await spendCapped(this.db, accountId)) return this.fail("budget", "spend_cap", "gate");
      if ((await platformBudget(this.db)).exceeded) return this.fail("budget", "platform_budget", "gate");
    }
    // Once per call: the version's sales settings (lib/sales-core), read defensively from the playbook (the playbook
    // type does not declare `settings` yet); the log says "defaults" or the keys that differ.
    const sales = resolveSalesSettings((version.playbook as { settings?: unknown } | null)?.settings);
    // Once per call: the version's steps (lib/voice/call-steps.ts: its flow through resolveFlow and its stage definitions,
    // lib/sales-core, read defensively from the playbook: the playbook type does not declare `stages`); a company's
    // title, goal and questions show in the stage block. Logged only when not the defaults.
    const steps = callStepsOf(version.playbook);
    this.loaded = { session, conv, lead, version, account, sales, steps };
    this.startTrace();
    this.log.info(voiceLine(this.sessionId, `sales settings: ${salesSettingsSummary(sales)}`));
    if (!defaultNumbering(steps)) this.log.info(voiceLine(this.sessionId, `flow: ${stepsSummary(steps)}`));
    if (stagesOverridden(steps)) this.log.info(voiceLine(this.sessionId, `stages: ${stagesSummary(steps)}`));
    if (this.limits.oneVoiceQueue ?? oneVoiceQueueFor(session.isTest)) {
      this.outQ = new OutputQueue({ clock: this.clock, log: (line) => this.log.info(voiceLine(this.sessionId, `${line} t=${this.offsetMs()}`)), gate: () => this.outGate() });
      this.log.info(voiceLine(this.sessionId, "output queue: on (one numbered queue; notes wait for the browser's played)"));
    }
    this.maxSec = maxCallSeconds({ settings: version.voiceSettings, deadlineSec: this.limits.deadlineSec, env: this.limits.env });
    // One agent at a time: a chat turn still answering the buyer's typed message finishes first (its reply and its
    // deal-state writes are then part of what this call starts from).
    const waited = await this.waitForTextTurn(accountId, conv.id, session.createdAt);
    if (this.ended) return;
    const dealNow = waited ? await readDealState(this.db, accountId, conv.leadId) : deal;
    // What the stage counts, as a chat turn does (writtenByAgent): the agent's own messages and spoken lines (both carry
    // the version id), not the app's (cards, follow-ups, the order-form link this engine stores).
    const agentRows = await this.db.select({ actor: messages.actor, agentVersionId: messages.agentVersionId }).from(messages)
      .where(and(eq(messages.accountId, accountId), eq(messages.conversationId, conv.id), eq(messages.actor, "agent")));
    // A profile counts as Classic did: every agent message.
    this.agentMessages = this.profile ? agentRows.length : agentRows.filter(writtenByAgent).length;
    if (this.profile) this.log.info(voiceLine(this.sessionId, `engine=${this.profile.engine}`));
    if (this.speaker) {
      this.log.info(voiceLine(this.sessionId, `rt output=text model=${this.model.modelId} speak=${this.speaker.modelId} voice=${this.speaker.voice}`));
      // Once per call: one speech stream per reply, and the stability sent (dialogue mode only).
      this.log.info(voiceLine(this.sessionId, RT_SPEECH_STREAM_LINE));
    }

    // Recording is decided before the instructions are built: a recorded call's voice block has one rule about it.
    const recording = await this.startRecording(account);
    this.recorded = recording.on;
    const ctx = this.withStageDefinitions(this.profile
      ? await this.profile.loadInstructions(this.db, { account, version, conv, lead, deal: dealNow, now: new Date(this.clock.now()), sales, steps }, { recorded: this.recorded, ...this.callModel(), ...(recording.notice ? { noticeInOpener: true } : {}) })
      : await loadVoiceInstructions(this.db, { account, version: this.instructionVersion(version), conv, lead, deal: dealNow, now: new Date(this.clock.now()) }, { recorded: this.recorded }));
    this.continuingCall = ctx.continuing;
    this.leanFrom(ctx);
    // Once per call: a lean call (a test call on the lean prompt, lib/voice-guarded/lean.ts) and its size.
    if (ctx.lean) this.log.info(voiceLine(this.sessionId, `instructions: lean (V2) chars=${ctx.lean.chars}${ctx.lean.missing.length ? ` missing=${ctx.lean.missing.join("|")}` : ""}`));
    // Once per call: the sales profile whose "How you sound" block is in the instructions (none: no line).
    this.salesProfile = ctx.salesProfile ?? null;
    if (this.salesProfile) this.log.info(voiceLine(this.sessionId, `sales profile: ${salesProfileLabel(this.salesProfile)} (${this.salesProfile})`));
    // Once per call: a conversation with no agent message gets the opener spoken (the hand-over's "Talk now"); one that
    // already has it (or more) gets the pick-up line.
    this.log.info(voiceLine(this.sessionId, ctx.continuing ? "opener: pick-up (continuing)" : "opener: spoken (fresh conversation)"));
    // The count the stage uses for this call's tools (effectiveAgentMessages; nothing of this call is stored yet).
    this.log.info(voiceLine(this.sessionId, inheritedSummary(this.effectiveAgentMessages(), ctx.continuing, dealNow?.fields ?? null, ctx.instructions)));
    this.spokenLanguage = ctx.language || "en";
    this.latinLanguage = NON_LATIN.test(this.spokenLanguage) ? "en" : this.spokenLanguage;
    // L (call wiring v2, test calls): the call's languages; only switch_language changes the language from now on.
    this.langLock = this.limits.languageLock ?? languageLockFor(session.isTest);
    this.callLanguages = this.profile && (this.wiringV2() || this.langLock) && ctx.callLanguages?.length ? [...ctx.callLanguages] : null;
    if (this.callLanguages) this.log.info(voiceLine(this.sessionId, `languages: ${this.spokenLanguage} (call), ${this.callLanguages.join(",")} (seller); switch_language only`));
    // Text output with our speaker (ElevenLabs, test calls): ONE speaking model for the whole call, decided from the
    // call's languages (the conversation's and the seller's) before anything is said.
    this.speaker?.setCallLanguages?.(ctx.callLanguages?.length ? ctx.callLanguages : callLanguagesOf(this.spokenLanguage, account.languages ?? []));
    if (this.langLock) {
      // The words of the catalog's product names never count as another language (a Spanish product name on an English call).
      const catalog = await publishedCatalog(this.db, accountId).catch(() => null);
      this.langIgnore = namesToIgnore((catalog?.items ?? []).flatMap((i) => [i.name, (i as { plainName?: string | null }).plainName, i.sku]));
      this.log.info(voiceLine(this.sessionId, `language lock: on (call ${this.spokenLanguage}; changes only by switch_language; ${this.langIgnore.size} product-name words ignored)`));
    } else if (this.rolePlay) {
      // Simulation room: the fixed language's safety net (practiceLanguageCheck) ignores the product names as the lock does.
      const catalog = await publishedCatalog(this.db, accountId).catch(() => null);
      this.langIgnore = namesToIgnore((catalog?.items ?? []).flatMap((i) => [i.name, (i as { plainName?: string | null }).plainName, i.sku]));
    }
    const gen = ++this.gen;
    let conn: RealtimeConnection;
    const t0 = this.clock.now();
    const cfg = this.sessionConfig(ctx.instructions, ctx);
    this.stageDelivered = stageKey(ctx.instructions);
    try {
      conn = await this.model.connect(cfg, (e) => this.onModelEvent(e, gen));
    } catch (e) {
      this.lastError = clip(e instanceof Error ? e.message : e);
      this.log.warn(voiceLine(this.sessionId, `model connect failed after ${Math.round(this.clock.now() - t0)}ms: ${this.lastError}`));
      return this.fail("error", "model_unavailable");
    }
    this.log.info(voiceLine(this.sessionId, `model connected in ${Math.round(this.clock.now() - t0)}ms (${this.model.modelId}${this.model.mode === "live" && !isProvenVoiceModel(this.model.modelId) ? ", not tried live before" : ""}) ${configSummary(cfg, this.turnLogFamily())}`));
    this.traceInstructions(cfg.instructions, !!ctx.lean);
    // SEND_GEMINI_TURN_TAKING off: the block is never sent; said once per call.
    if (this.turnLogFamily() === "gemini") this.log.info(voiceLine(this.sessionId, SEND_GEMINI_TURN_TAKING ? geminiTurnLine(cfg) : GEMINI_TURN_NOT_SENT_LINE));
    this.logVoiceSent();
    if (this.ended || gen !== this.gen) {
      conn.close();
      return;
    }
    // The recording notice: the first sentence of the agent's first line, once per call, in the call's language.
    const noticeSaid = recording.on && recording.notice;
    // Call wiring v2 (test calls), B3: the welcome as a checklist, the pick-up line free (lib/voice-guarded/welcome.ts);
    // the notice is marked as said only once the agent's first line has said it (English and Hebrew; another
    // language: as before, when it is asked for).
    const notice = noticeSaid ? recordingNoticeText(this.spokenLanguage) : null;
    // Free recording notice (test calls): the notice in the agent's own words, checked by meaning, asked for once after.
    const free = this.wiringV2() && freeRecordingNoticeFor(this.loaded!.session.isTest);
    const openerPrompt = ctx.welcome && this.wiringV2()
      ? ctx.continuing ? pickUpPrompt({ notice, language: this.spokenLanguage, free }) : welcomePrompt(ctx.welcome, { notice, language: this.spokenLanguage, free, noticeInOpener: this.leanSales() })
      : noticeSaid
      ? withRecordingNotice(ctx.openerPrompt, recordingNoticeText(this.spokenLanguage), {
        position: ctx.continuing ? "pickup" : "opener",
        languageName: /^(en|he)\b/i.test(this.spokenLanguage) ? null : languageNameEn(this.spokenLanguage),
      })
      : ctx.openerPrompt;
    this.traceOpening(ctx.continuing);
    const checkNotice = !!notice && !!ctx.welcome && this.wiringV2() && /^(en|he)\b/i.test(this.spokenLanguage);
    this.noticeCheck = checkNotice ? { notice: notice!, messageId: null, said: false, free, language: this.spokenLanguage, ask: null, afterId: null, saidAfter: false } : null;
    this.modelUp(conn);
    this.callStart = this.clock.now();
    if (openerProtectionFor(resolveVoiceSettings(this.loaded!.version.voiceSettings), this.loaded!.session.isTest)) {
      // A held greeting: protected from when it is asked for (the hold may last longer than the protection's cap).
      if (this.limits.holdGreeting && this.limits.waitForClientAudio && !this.clientReady) this.protectOnOpener = true;
      else this.protectOpener();
    }
    // The agent speaks first: the chat's opener (or the pick-up line of a call that continues a chat), once per
    // call, as the model's very first input: no buyer audio reaches the model before it (the row write below used
    // to come first, and mic audio sent meanwhile got its own answer before the opener: two answers at the start).
    // The opening line waits until the browser can play it (its first words were lost while the phone's audio
    // output started, 23 Nov 2026), at most clientReadyMs; meanwhile no buyer audio reaches the model, so a buyer
    // who says "hello?" in that moment does not get an answer before the opening (one opening only).
    this.pendingOpener = { prompt: openerPrompt, kind: ctx.continuing ? "pick-up line" : "opener", since: this.clock.now() };
    if (!this.limits.waitForClientAudio || this.clientReady) this.sendOpener(this.clientReady ? "ready" : "now");
    // A held greeting (the page shows the chat first): never asked for without the page's `ready`.
    else if (this.limits.holdGreeting) this.timer("ready", this.limits.holdGreetingMs, () => this.greetingNotReleased());
    else this.timer("ready", this.limits.clientReadyMs, () => this.sendOpener("timeout"));
    await this.db.update(voiceSessions)
      // A live call records the model it ran on; a scripted call keeps its version's model (the scripted model stands in).
      .set({
        status: "live", connectedAt: new Date(this.callStart), ...(this.model.mode === "live" ? { model: this.model.modelId } : {}), mode: this.model.mode, settings: this.settingsSnapshot(),
        recordingState: recording.on ? "recording" : "off", recordingRef: recording.prefix, recordingNoticeSaid: noticeSaid && !checkNotice, recordingKeepDays: recording.keepDays,
        ...(recording.on ? { recordingChunks: 0, recordingBytes: 0, recordingSec: 0 } : {}),
      })
      .where(and(eq(voiceSessions.id, this.sessionId), eq(voiceSessions.status, "pending")));
    // Limits: an announcement before the end (60 s before on a call of two minutes or more), then the end.
    const warnSec = limitWarnSecFor(this.maxSec, this.limits.limitWarnSec);
    if (this.maxSec > warnSec) this.timer("warn", (this.maxSec - warnSec) * 1000, () => this.warnLimit());
    this.timer("limit", this.maxSec * 1000, () => this.atLimit());
    this.statsLoop();
    this.heartbeatLoop();
    this.setState("listening");
  }

  /**
   * The agent messages the stage counts (lib/agent/core/stage.ts: Recommend opens at 2): the conversation's agent
   * messages, without the pick-up line of a call that continues a chat. That line re-asks the chat's last question
   * (already counted as the chat's message); counting it again moved the stage on one exchange early.
   */
  private effectiveAgentMessages(): number {
    // A profile counts as Classic did (the pick-up line too).
    if (this.profile) return this.agentMessages;
    return Math.max(0, this.agentMessages - (this.continuingCall && this.firstLineStored ? 1 : 0));
  }

  /**
   * A chat turn in flight on this conversation: its last line is the buyer's typed message (not said on a call),
   * stored less than TEXT_TURN_FRESH_MS ago, with no reply yet. The call waits for that reply (at most
   * TEXT_TURN_WAIT_MS), so the two agents never answer the same message. Returns whether it waited.
   */
  private async waitForTextTurn(accountId: string, conversationId: string, sessionCreatedAt: Date): Promise<boolean> {
    // Simulation room: no chat agent answers on a practice conversation; nothing to wait for.
    if (this.rolePlay) return false;
    const t0 = this.clock.now();
    let waited = false;
    for (;;) {
      const [last] = await this.db.select({ actor: messages.actor, voiceSessionId: messages.voiceSessionId, createdAt: messages.createdAt }).from(messages)
        .where(and(eq(messages.accountId, accountId), eq(messages.conversationId, conversationId), inArray(messages.actor, ["buyer", "agent", "human"])))
        .orderBy(desc(messages.createdAt), desc(messages.id)).limit(1);
      const inFlight = !!last && last.actor === "buyer" && !last.voiceSessionId && Date.now() - last.createdAt.getTime() < TEXT_TURN_FRESH_MS
        // A message stored less than TEXT_TURN_GUARD_MS before this call was created (or after): its chat turn checks
        // the one-agent guard after this session exists and stands down (in_call). Nobody else will answer it: no
        // wait; the call's first line answers it (lib/voice/instructions.ts answerLastInstruction).
        && last.createdAt.getTime() < sessionCreatedAt.getTime() - TEXT_TURN_GUARD_MS;
      if (!inFlight || this.ended) break;
      if (this.clock.now() - t0 >= TEXT_TURN_WAIT_MS) {
        this.log.warn(voiceLine(this.sessionId, `voice start waited ${Math.round(this.clock.now() - t0)}ms for a text turn; it has not answered: starting anyway`));
        return true;
      }
      waited = true;
      await new Promise<void>((r) => this.clock.setTimeout(r, 500));
    }
    if (waited) this.log.info(voiceLine(this.sessionId, `voice start waited ${Math.round(this.clock.now() - t0)}ms for a text turn`));
    return waited;
  }

  /**
   * A quote version's lines as a call says them: name, quantity and unit, unit price and line total in the quote's
   * currency (one-time or per period), in the quote's order. Never ids or SKUs.
   */
  private async quoteLinesForCall(quoteId: unknown, version: unknown): Promise<{ item: string; qty: number; unit: string; unit_price: string | null; line_total: string | null }[]> {
    if (typeof quoteId !== "string" || typeof version !== "number" || !this.loaded) return [];
    const accountId = this.loaded.account.id;
    const [v] = await this.db.select({ id: quoteVersions.id, currency: quoteVersions.currency }).from(quoteVersions)
      .where(and(eq(quoteVersions.accountId, accountId), eq(quoteVersions.quoteId, quoteId), eq(quoteVersions.version, version)));
    if (!v) return [];
    const rows = await this.db.select().from(quoteLines).where(and(eq(quoteLines.accountId, accountId), eq(quoteLines.quoteVersionId, v.id))).orderBy(asc(quoteLines.sortOrder));
    // A line at no charge is "free", never "₪0.00" (said aloud: "zero shekels").
    const money = (minor: number | null, period: string | null) =>
      minor === null ? null : minor === 0 ? FREE_WORD[this.spokenLanguage] ?? FREE_WORD.en : formatMoney(minor, v.currency, period === "month" || period === "year" ? { period } : {});
    return rows.map((l) => ({ item: l.name, qty: l.qty, unit: l.unit, unit_price: money(l.unitPriceMinor, l.period), line_total: money(l.lineTotalMinor, l.period) }));
  }

  // -------------------------------------------------------------------------
  // The per-line trace (lib/trace/call.ts, WP5): what governed each stored agent line. Built from values the call
  // already has; nothing here changes what the model reads, and a failure never touches a line (it only logs).
  // -------------------------------------------------------------------------

  /** One trace per call, once it is loaded (none on a practice call: its model lines are the AI buyer's). */
  private startTrace() {
    const l = this.loaded;
    if (!l || this.rolePlay) return;
    try {
      const d = this.traceDeps ?? {};
      const init: CallTraceInit = {
        accountId: l.account.id, conversationId: l.conv.id, sessionId: this.sessionId, isTest: l.session.isTest,
        version: traceVersionOf(l.version), model: this.model.modelId, traceKeepDays: l.account.traceKeepDays ?? null,
        ...(d.build !== undefined ? { build: d.build } : {}), ...(d.recorder ? { recorder: d.recorder } : {}), ...(d.waitUntil !== undefined ? { waitUntil: d.waitUntil } : {}),
      };
      this.callTrace = (d.create ?? newCallTrace)(this.db, init);
    } catch (e) {
      this.callTrace = null;
      this.log.warn(voiceLine(this.sessionId, `trace: off for this call (${errorSummary(e)})`));
    }
  }

  /** Runs `fn` on the call's trace, if any; a throw is logged and dropped. */
  private traced(what: string, fn: (t: CallTrace) => void) {
    const t = this.callTrace;
    if (!t) return;
    try {
      fn(t);
    } catch (e) {
      this.log.warn(voiceLine(this.sessionId, `trace: ${what} not recorded (${errorSummary(e)})`));
    }
  }

  /** The instructions a connection got (as sent: the session config's), and the stage they carry. */
  private traceInstructions(text: string, lean: boolean) {
    this.traced("instructions", (t) => {
      t.instructions(text, { promptCode: lean ? "call-lean" : "call-classic" });
      const step = stepOfStageText(text, this.steps);
      if (step) this.traceStep = step;
    });
  }

  /**
   * The opening the first line answers: a call that continues a chat (the pick-up line), or a fresh call's welcome,
   * whose required question is the written opener's (lib/trace/build.ts openingOf: the playbook's question in the
   * call's language, else the platform's general question, as the written opener has it).
   */
  private traceOpening(continuing: boolean) {
    this.traced("opening", (t) => {
      const language = this.spokenLanguage;
      const expected = continuing ? null : openingOf("playbook", this.loaded?.version.playbook.opener, isLocale(language) ? language : "en").expected ?? null;
      t.opening({ continuing, expected, language });
    });
  }

  /** A guard that changed what the agent says or may do: a code and at most a number or code, never words. */
  private traceGuard(code: string, detail?: number | string) {
    this.traced("guard", (t) => t.guard(code, detail));
  }

  /** A line just stored (fire-and-forget: never awaited) with its turn's tools and the step last sent to the model. */
  private traceRow(messageId: string, tools: readonly ToolRun[]) {
    const step = this.traceStep;
    this.traced("line", (t) => t.row(messageId, { step, tools: tools.map(traceCallOf) }));
  }

  /** Tools stored with an earlier line (the late-tools branch): merged into that line's record. */
  private traceLateTools(messageId: string, tools: readonly ToolRun[]) {
    this.traced("late tools", (t) => t.addTools(messageId, tools.map(traceCallOf)));
  }

  /**
   * The step of the stage block a tool result carries to the model: the one derived for it (call wiring v2), else
   * update_deal_state's own block as the tool wrote it, when the result still carries a stage (not shortened away).
   * Null: the result carries no stage block. Never throws.
   */
  private resultStep(derived: TurnStep | undefined, forModel: Record<string, unknown>, r: ToolResult): TurnStep | null {
    try {
      if (derived) return derived;
      if (typeof forModel.stage !== "string" || typeof r.result.stage !== "string") return null;
      const missing = Array.isArray(r.result.still_needed_before_quote) ? r.result.still_needed_before_quote : null;
      return stepOfStageText(r.result.stage, this.steps, { anchored: true, missing });
    } catch {
      return null;
    }
  }

  /** "Protect the opening line" starts (the call went live): see openerGuard. */
  private protectOpener() {
    this.openerGuard = { since: this.clock.now(), playEnd: null };
    this.log.info(voiceLine(this.sessionId, "opener protected: on"));
    this.traceGuard("opener.protected");
    this.timer("opener", OPENER_PROTECT_CAP_MS, () => this.releaseOpener());
  }

  /** Agent audio went to the browser while the opener is protected: when it ends playing (queued after what is there). */
  private noteOpenerAudio(bytes: number) {
    const g = this.openerGuard;
    if (!g) return;
    const now = this.clock.now();
    g.playEnd = Math.max(g.playEnd ?? now, now) + pcmDurationMs(bytes);
  }

  /** The opening line was said (its turn is done and our speaker, if any, is idle): released when its audio has played. */
  private openerSaid() {
    const g = this.openerGuard;
    if (!g) return;
    const now = this.clock.now();
    const wait = g.playEnd === null ? 0 : Math.round(g.playEnd - now);
    if (wait <= 0) return this.releaseOpener();
    // Never past the cap (counted from the start).
    this.timer("opener", Math.max(0, Math.min(wait, g.since + OPENER_PROTECT_CAP_MS - now)), () => this.releaseOpener());
  }

  private releaseOpener() {
    const g = this.openerGuard;
    if (!g) return;
    this.openerGuard = null;
    this.clearTimer("opener");
    this.log.info(voiceLine(this.sessionId, `opener protected: off after ${Math.max(0, Math.round(this.clock.now() - g.since))}ms`));
  }

  /**
   * The held greeting was not released in time (limits.holdGreeting): the page never showed the chat. The call ends as
   * not started: no opening line was asked for, and it is stored with no duration and no cost (callFigures), as a
   * call that never connected.
   */
  private greetingNotReleased() {
    if (!this.pendingOpener || this.clientReady || this.ended) return;
    this.log.warn(voiceLine(this.sessionId, `held greeting not released after ${Math.round(this.clock.now() - this.pendingOpener.since)}ms: the call ends as not started`));
    this.pendingOpener = null;
    this.notStarted = true;
    void this.stop("not_started", undefined, "not_started");
  }

  /** Asks the model for the opening (or pick-up) line, once: when the browser can play it, or at the timeout. */
  private sendOpener(why: "ready" | "timeout" | "now") {
    const o = this.pendingOpener;
    if (!o || this.ended || !this.conn) return;
    this.pendingOpener = null;
    this.clearTimer("ready");
    // A held greeting: its protection starts now, for the whole cap.
    if (this.protectOnOpener) {
      this.protectOnOpener = false;
      this.protectOpener();
    }
    if (why !== "now") this.log.info(voiceLine(this.sessionId, `opening waited ${Math.round(this.clock.now() - o.since)}ms for the browser's audio (${why})`));
    if (this.outQ) {
      const conn = this.conn;
      this.outQ.note(o.kind === "pick-up line" ? "pick-up line" : "opener", () => {
        this.noteSent(o.kind, true);
        conn.requestResponse(o.prompt);
      });
      return;
    }
    this.noteSent(o.kind, true);
    this.conn.requestResponse(o.prompt);
  }

  /**
   * One log line per text the engine puts into the model's conversation mid-call: its kind only, never its words.
   * `response`: it goes with a request for the model's response (requestResponse); the trace says which.
   */
  private noteSent(kind: string, response = false) {
    // What the model says next answers this (the opener, a note, a warning, a typed line): never dropped as a continuation.
    this.afterQReset(false);
    this.log.info(voiceLine(this.sessionId, `note sent: ${kind}`));
    this.trace(`${response ? "response request" : "note"} kind=${kind}`);
  }

  /** A model event trace line: `trace t=<ms since the call went live> <what>`. Log only; never content. */
  private trace(what: string) {
    this.log.info(voiceLine(this.sessionId, `trace t=${this.offsetMs()} ${what}`));
  }

  /** The trace's view of the current response: its number, audio sent, and its own text's length and print. */
  private traceRespSummary(): string {
    const r = this.traceResp;
    if (!r) return "r=- audio=none";
    const said = (this.agentTurn?.text ?? "").slice(r.textFrom).trim();
    return `r=${r.n} audioMs=${Math.round(r.audioMs)} len=${said.length}${said ? ` print=${textPrint(said)}` : ""}`;
  }

  /**
   * Whether this call is recorded (the company's switch, and a store: lib/voice/recording.ts recordingStoreFor),
   * logged in one line. The recorder runs on the call clock from now.
   */
  private async startRecording(account: SellerAccount): Promise<{ on: boolean; notice: boolean; prefix: string | null; keepDays: number | null }> {
    const settings = resolveRecordingSettings(account.voiceSettings);
    if (!settings.recordCalls) {
      this.log.info(voiceLine(this.sessionId, "recording off: turned off in Settings › Voice"));
      return { on: false, notice: false, prefix: null, keepDays: null };
    }
    const choice = this.recordingChoice ?? await recordingStoreFor(this.model.mode, this.limits.env ?? process.env).catch(() => ({ store: null, reason: "store unavailable" }));
    if (!choice.store) {
      this.log.info(voiceLine(this.sessionId, `recording off: ${choice.reason}`));
      return { on: false, notice: false, prefix: null, keepDays: null };
    }
    const prefix = recordingPrefix(account.id, this.sessionId, this.limits.env ?? process.env);
    // The recording line: once per conversation, on its first recorded call (owner decision, 22 Nov 2026).
    const saidBefore = settings.recordingNotice && this.loaded
      ? (await this.db.select({ id: voiceSessions.id }).from(voiceSessions)
        .where(and(eq(voiceSessions.accountId, account.id), eq(voiceSessions.conversationId, this.loaded.conv.id), eq(voiceSessions.recordingNoticeSaid, true), ne(voiceSessions.id, this.sessionId)))
        .limit(1)).length > 0
      : false;
    // Simulation room: no spoken recording notice on a practice call (the page says it instead).
    const notice = settings.recordingNotice && !saidBefore && !this.rolePlay;
    this.recorder = new CallRecorder({
      store: choice.store, prefix, ttlDays: settings.keepDays,
      onError: (e) => (this.log.error ?? this.log.warn).call(this.log, voiceLine(this.sessionId, `recording chunk write failed: ${errorSummary(e)}`)),
    });
    this.log.info(voiceLine(this.sessionId, `recording on: ${choice.reason}, ${settings.keepDays ? `kept ${settings.keepDays} days` : "kept until deleted"}${notice ? ", line said" : saidBefore ? ", line said on an earlier call" : ", no line (switched off)"}`));
    return { on: true, notice, prefix, keepDays: settings.keepDays };
  }

  /**
   * The voice sent to the model: the seller's choice always. With no choice and PIN_VOICE_NAME (owner, 30 Nov 2026):
   * the family's named default (Gemini: Puck; OpenAI: alloy) on every connection, the safe retry and reconnects too, so
   * the whole call has one voice. Without PIN_VOICE_NAME (before): Gemini got no voice field and OpenAI's early-close
   * retry dropped its pinned default.
   */
  private voiceInEffect(): string | null {
    return this.voiceSent()?.name ?? null;
  }

  /** The voice sent and whether the seller chose it, or the practice character's (null: no voice field sent). */
  private voiceSent(): { name: string; chosen: boolean; character?: true } | null {
    // Text output: the model has no voice; ours is the speaker's.
    if (this.speaker) return null;
    const chosen = resolveVoiceSettings(this.loaded!.version.voiceSettings).voice;
    // ElevenLabs Realtime: no voice unless the version stores one for it (which names it accepts is not known yet);
    // never a default of ours, never another family's preset left from the version's earlier model.
    if (isElevenRealtimeModel(this.model.modelId)) {
      const v = elevenRealtimeVoice(chosen);
      return v ? { name: v, chosen: true } : null;
    }
    // Simulation room (rolePlay only): the practice character's voice for this model family over the version's, on
    // every connection. Any other call, or no character voice for this family: as before.
    const character = this.characterVoice();
    if (character) return { name: character, chosen: true, character: true };
    if (chosen) return { name: chosen, chosen: true };
    if (!PIN_VOICE_NAME && (schemaFamilyOf(this.model.modelId) === "gemini" || this.safeConfig)) return null;
    const def = callVoice(null, this.model.modelId);
    return def ? { name: def, chosen: false } : null;
  }

  /** The once-per-connection voice line: "voice sent: Puck (default)" (nothing for text output: our speaker talks). */
  private logVoiceSent(): void {
    if (this.speaker) return;
    const v = this.voiceSent();
    this.log.info(voiceLine(this.sessionId, v ? `voice sent: ${v.name} (${v.character ? "character" : v.chosen ? "chosen" : "default"})` : "voice sent: none (provider default)"));
  }

  /**
   * Simulation room (rolePlay only): the practice character's voice name for this call's model family (GPT-Realtime or
   * Gemini Live; never ElevenLabs Realtime or the scripted model). Null without rolePlay or without a name.
   */
  private characterVoice(): string | null {
    const names = this.rolePlay?.voice?.(this.loaded!.conv.id)?.names;
    if (!names) return null;
    const family = this.turnLogFamily();
    return (family === "gpt" ? names.openai : family === "gemini" ? names.gemini : null) ?? null;
  }

  /**
   * The version Current's instructions are built from. Text output (ElevenLabs speaks): the filler-phrase lines are
   * left out (fillers off), the ONE instruction difference from audio output. A filler is said just before a tool
   * call, and a response with a tool call is never spoken in text mode (its text is dropped), so the lines would only
   * produce dropped text. Audio output: the version as stored (instructions unchanged).
   */
  private instructionVersion(version: AgentVersion): AgentVersion {
    if (!this.speaker || this.profile) return version;
    return { ...version, voiceSettings: { ...(version.voiceSettings ?? {}), fillers: false } };
  }

  /** The session's settings snapshot: the version's settings, the voice actually in effect ("model default" when none is sent) and the limit. */
  private settingsSnapshot() {
    const version = this.loaded!.version;
    // No voice sent: the model's own default (the test lab's "This call" card shows it, as the fillers setting).
    const voice = this.speaker ? PIPELINE_VOICE_NAME : this.voiceInEffect() ?? MODEL_DEFAULT_VOICE;
    // Text output: the call's realtime model is the engine's (its session row), a scripted call's too.
    const rtModel = this.model.mode === "live" ? this.model.modelId : this.loaded!.session.model;
    // The model in the snapshot: the one this call ran on (live), or its version's (a scripted stand-in).
    return {
      // The sales profile: the one that ran (a buyer call, or default: none), never just the version's stored one.
      ...version.voiceSettings, salesProfile: this.salesProfile ?? undefined, voice, fillers: this.speaker ? false : resolveVoiceSettings(version.voiceSettings).fillers, maxCallSec: this.maxSec,
      model: this.speaker ? rtModel : this.model.mode === "live" ? this.model.modelId : versionModelId(version.voiceSettings),
      // Another engine's model side: its name stays on the session (the test lab shows it; Call again keeps it).
      ...(this.profile ? { engine: this.profile.engine } : {}),
      ...(this.speaker ? { rtEleven: { realtimeModel: rtModel, speakModel: this.speaker.modelId, voice: PIPELINE_VOICE_NAME } } : {}),
      // Who spoke on this call (lib/voice-rt-eleven/rule.ts): what applied, never just what the version asked for (a
      // buyer call, or the Old baseline, ignores "elevenlabs").
      speech: this.speaker ? "elevenlabs" : "model",
      // ElevenLabs Realtime ran without tools (its last retry): the call card says "Tools: not available on this model".
      ...(this.toolsDropped ? { toolsOff: true } : {}),
    };
  }

  /**
   * The realtime model this call runs on, for a profile's instructions (lib/voice-guarded: the GPT tool rules): the
   * live model, or the version's model a scripted call stands in for (its session row); and whether it is a test call.
   */
  private callModel(): { modelId: string | null; isTest: boolean; naturalVoice?: true } {
    const session = this.loaded!.session;
    return {
      modelId: this.model.mode === "live" ? this.model.modelId : session.model ?? this.model.modelId, isTest: session.isTest,
      // Natural voice (test calls; NATURAL_VOICE_FOR_BUYER_CALLS): the style line, for a model that speaks itself.
      ...(!this.speaker && naturalVoiceFor(session.isTest) ? { naturalVoice: true as const } : {}),
    };
  }

  /** Simulation room: the last session config built for a practice call (the early-close log names its extras). */
  private practiceSent: RealtimeSessionConfig | null = null;

  private sessionConfig(instructions: string, languages?: { language: string; expectedLanguages: string[] }): RealtimeSessionConfig {
    // A recorded call (and only one): how to answer if the buyer raises the recording; on every connection of the call.
    const cfg = this.fullSessionConfig(instructions, languages);
    // After an early close: only the session fields proven on this model family (lib/voice/gateway-realtime.ts).
    // ElevenLabs Realtime's last retry: no tools either.
    const safe = this.safeConfig ? { ...cfg, safe: true } : cfg;
    // Simulation room: a practice call sends no tools at all (as the retry without tools).
    if (this.rolePlay) return (this.practiceSent = { ...safe, tools: [], withoutTools: true });
    return this.toolsDropped ? { ...safe, tools: [], withoutTools: true } : safe;
  }

  private fullSessionConfig(instructions: string, languages?: { language: string; expectedLanguages: string[] }): RealtimeSessionConfig {
    const version = this.loaded!.version;
    const settings = this.practiceVoice(resolveVoiceSettings(version.voiceSettings));
    const family = schemaFamilyOf(this.model.modelId);
    // The version's own pause and interruption level replace the style's (models with tunable turn detection).
    const tt = turnTakingFor(settings.style, this.model.modelId, { pauseMs: settings.pauseMs, interrupt: settings.interrupt });
    return {
      // The order form's latest step (a note the model reads, never answers), on every connection after it came (a
      // profile too since 26 Nov 2026).
      instructions: this.formNote ? `${instructions}\n\n### The order form (a note from the app, not from the buyer)\n${this.formNote}` : instructions,
      // L (call wiring v2, test calls): switch_language, the one way the call's language changes.
      // A lean test call: its tools' call wording (lib/voice-guarded/lean.ts LEAN_TOOL_OVERRIDES); else as they are.
      tools: withToolOverrides([...(this.profile ? this.profile.tools(family) : realtimeTools(family)), ...(this.callLanguages ? realtimeTools(family, [SWITCH_LANGUAGE_TOOL]) : [])], this.toolOverrides), toolBehavior: this.profile?.toolBehavior?.(family) ?? "blocking", pace: settings.pace,
      // The call starts in the conversation's language; the buyer may switch (never locked).
      language: languages?.language ?? (this.loaded!.conv.language || "en"),
      ...(languages ? { expectedLanguages: languages.expectedLanguages } : {}),
      // L (call wiring v2, test calls, GPT-Realtime only): the call's language as the input transcription's ONE language
      // hint (inputAudioTranscription.language). Fixed for the session: a switch_language reaches the next connection.
      ...(this.sendsTranscriptionHint() ? { transcriptionLanguage: baseLanguage(this.spokenLanguage) } : {}),
      // Always an explicit voice (the family default when none is chosen), on every connection: the same voice all call.
      ...(this.voiceInEffect() ? { voice: this.voiceInEffect()! } : {}),
      ...(tt ? { turnTaking: tt } : {}),
      // Text output: the model answers in text; our speaker says it.
      ...(this.speaker ? { outputModality: "text" as const } : {}),
      // Test calls on GPT-Realtime 2.1 (PARALLEL_TOOL_CALLS_FOR_BUYER_CALLS): independent tools in one step. The
      // safe retry never sends it (SETUP_RETRY_FIELDS). A GPT test call logs the provider's session-updated.
      ...(parallelToolCallsFor(this.model.modelId, this.loaded!.session.isTest) ? { parallelToolCalls: true } : {}),
      ...(this.loaded!.session.isTest && isOpenAiVoiceModel(this.model.modelId) ? { logSessionAck: true } : {}),
      // The new controls (Gemini turn-taking, smart turn ending, thinking effort): test calls only for now
      // (lib/voice/settings.ts callTurnExtras and its *_FOR_BUYER_CALLS constants); the safe retry never sends them.
      ...this.turnExtras(settings),
      scenario: this.loaded!.conv.scenario,
    };
  }

  /**
   * Simulation room (rolePlay only): the practice character's pace and turn-taking style over the version's. Any other
   * call, or a practice call without levers: the version's settings, the same object.
   */
  private practiceVoice(settings: ReturnType<typeof resolveVoiceSettings>): ReturnType<typeof resolveVoiceSettings> {
    const v = this.rolePlay?.voice?.(this.loaded!.conv.id);
    return v ? { ...settings, ...(v.pace ? { pace: v.pace } : {}), ...(v.style ? { style: v.style } : {}) } : settings;
  }

  /** The new turn-taking fields of this call's sessions; a Gemini block also asks for its setup's acknowledgement (log). */
  private turnExtras(settings: ReturnType<typeof resolveVoiceSettings>): Partial<RealtimeSessionConfig> {
    // Simulation room: a practice call is product use, not an experiment: never the turn-taking, smart turn ending or
    // thinking effort (as before 4 Dec 2026, when buyer calls got them with LEAN_BUYER_CALLS: practice calls keep none).
    const x = callTurnExtras(settings, this.model.modelId, this.loaded!.session.isTest && !this.rolePlay, this.rolePlay ? { gemini: false, smart: false, thinking: false } : {});
    return { ...x, ...(x.geminiActivity ? { logSessionAck: true } : {}) };
  }

  /** Which connect lines name the turn-taking sent: GPT-Realtime and Gemini models (not the scripted model, not ElevenLabs Realtime). */
  private turnLogFamily(): "gpt" | "gemini" | null {
    if (isOpenAiVoiceModel(this.model.modelId)) return "gpt";
    return voiceFamilyOf(this.model.modelId) === "gemini" ? "gemini" : null;
  }

  /** A transcript as stored and shown: markers taken out (Current; a profile: its own `clean`, the guarded one is Current's). */
  private clean(text: string): string {
    return this.profile ? this.profile.clean(text) : cleanTranscript(text);
  }

  /** "Say it in Hebrew." for an injected instruction: the language the call speaks now, named. */
  private sayIn(): string {
    return `Say it in ${languageNameEn(this.spokenLanguage)}, the language you are speaking with the buyer.`;
  }

  /**
   * The buyer's line sets the language the call speaks. When it changes, a model that takes notes mid-call
   * (OpenAI) is told at once, so it does not drift back after an interruption; Gemini reads it in the
   * instructions of its next connection.
   */
  private trackSpokenLanguage(text: string) {
    const next = spokenLanguageOf(text, this.spokenLanguage, this.latinLanguage);
    if (next === this.spokenLanguage) {
      this.heardLanguage = null;
      return;
    }
    // Simulation room (owner, 30 Nov 2026): the session's language is fixed. What the person seems to speak never
    // changes the language of a practice call (instructions, hints, notes, the wake and reconnect): logged only.
    if (this.rolePlay) {
      if (this.heardLanguage !== next) this.log.info(voiceLine(this.sessionId, `practice language: heard ${next}; the call stays ${this.spokenLanguage}`));
      this.heardLanguage = next;
      return;
    }
    // L (call wiring v2, test calls), and the language lock: the buyer's script (or a mis-heard word) never changes the
    // call's language; switch_language does.
    if (this.callLanguages || this.langLock) {
      if (this.heardLanguage !== next) this.log.info(voiceLine(this.sessionId, `language heard: ${next}; the call stays ${this.spokenLanguage} (switch_language only)`));
      this.heardLanguage = next;
      return;
    }
    this.spokenLanguage = next;
    // Every engine (a profile too since 26 Nov 2026); on Gemini the next connection's instructions carry the language.
    // Simulation room: no language note on a practice call (the persona follows the salesperson by its instructions).
    if (!this.rolePlay && this.notesMidCall() && this.conn && !this.reconnecting && !this.waking && this.standbySince === null) {
      this.noteSent("language");
      this.conn.sendNote?.(`(Note from the system, not from the buyer: the buyer now speaks ${languageNameEn(next)}. Speak ${languageNameEn(next)} from now on, also after an interruption or a pause, until the buyer speaks another language. Do not answer this note.)`);
    }
  }

  /**
   * L (call wiring v2, test calls): switch_language. A code outside the call's languages is refused with the allowed
   * list; else the language the call speaks is set (and with it everything that reads it: the fixed replies, the
   * "Say it in …" hints, the speaker's language, the tool texts, the instructions and transcription hint of the next
   * connection) and logged.
   */
  private switchLanguage(args: unknown): ToolResult {
    const allowed = this.callLanguages ?? [];
    const raw = args && typeof args === "object" ? (args as { language?: unknown }).language : undefined;
    const asked = typeof raw === "string" ? raw.trim() : "";
    const code = asked ? baseLanguage(asked) : "";
    if (!code || !allowed.includes(code)) {
      this.log.info(voiceLine(this.sessionId, `language switch refused: ${clip(asked || "-", 20)} (allowed ${allowed.join(",")})`));
      return { outcome: "refused", rule: "Language not offered", result: { ok: false, rule: "Language not offered", allowed, message: switchRefused(asked, allowed) } };
    }
    const from = this.spokenLanguage;
    this.spokenLanguage = code;
    if (!NON_LATIN.test(code)) this.latinLanguage = code;
    this.heardLanguage = null;
    this.log.info(voiceLine(this.sessionId, `language switched: ${from} → ${code} (tool)`));
    return { outcome: "ok", result: { ok: true, language: code, message: switchDone(code) } };
  }

  /**
   * The agent is in the middle of a response: speaking, or between a tool call and the words after its result (the
   * buyer did not cut it).
   */
  private agentMidResponse(): boolean {
    const turn = this.agentTurn;
    return this.agentSpeaking || (!!turn && !turn.interrupted && (turn.heardAudio || turn.awaitingContinuation));
  }

  /**
   * The time limit: the call ends now, or, when the agent is mid-response, once that response is done (its
   * turn-done), at most limitFinishSec later (lib/voice/socket-limits.ts: 8 s, less when the function's deadline is
   * near). The announcement came before (warnLimit).
   */
  private atLimit() {
    const finishSec = limitFinishSec(this.maxSec, this.limits.deadlineSec);
    if (this.pendingEnd || finishSec <= 0 || !this.agentMidResponse()) {
      void this.stop("limit", undefined, "limit");
      return;
    }
    this.log.info(voiceLine(this.sessionId, `time limit: the agent finishes its response first (at most ${finishSec}s)`));
    this.warnHeld = false;
    this.endSoon("limit", finishSec * 1000);
  }

  /** The time-limit announcement waits for the agent's response to end (it never cuts the agent mid-sentence). */
  private warnHeld = false;

  /** Simulation room: the practice profile's own time-limit prompt; every other call today's. */
  private limitPrompt(): string {
    const practice = this.rolePlay?.limitPrompt;
    if (practice !== undefined) return typeof practice === "function" ? practice(this.spokenLanguage) : practice;
    return `The call is close to its time limit. Tell the buyer the call is about to end and offer to continue in the chat. ${this.sayIn()}`;
  }

  private warnLimit() {
    // On standby (or waking) nobody is listening: the limit just ends the call.
    if (!this.conn || this.reconnecting) return;
    // The one output queue: the announcement waits its turn there (a must: after the model, the playback, the buyer).
    if (this.outQ) {
      this.warnHeld = false;
      this.outQ.note("time limit", () => {
        if (!this.conn || this.reconnecting || this.ended) return;
        this.send({ t: "notice", kind: "limit_soon" });
        this.noteSent("time limit", true);
        this.conn.requestResponse(this.limitPrompt());
      });
      return;
    }
    // The agent is mid-response: the announcement goes when that response is done (handleTurnDone).
    if (this.agentMidResponse()) {
      this.warnHeld = true;
      return;
    }
    this.warnHeld = false;
    this.send({ t: "notice", kind: "limit_soon" });
    this.noteSent("time limit", true);
    this.conn?.requestResponse(this.limitPrompt());
  }

  // -------------------------------------------------------------------------
  // Model events
  // -------------------------------------------------------------------------

  private onModelEvent(e: RealtimeEvent, gen: number) {
    if (this.ended || gen !== this.gen) return;
    // A batch of tool calls ends at the model's next event of another kind: queued before that event's own work.
    if (this.toolBatch.length && e.type !== "tool-call" && e.type !== "trace") this.flushToolBatch();
    switch (e.type) {
      case "session":
        this.providerSessionId = e.providerSessionId;
        return;
      case "session-ack":
        // What the provider took from our setup (voice, tools, turn detection): every connection's, for the log.
        this.log.info(voiceLine(this.sessionId, `provider ${clip(e.name, 40)}: ${clip(e.detail, 300)}`));
        return;
      case "audio": {
        // The after-question guard: the model's own continuation after its question and a bookkeeping call is not
        // played, not recorded and not counted (the trace still shows the response).
        if (this.afterQDrop || this.afterQArmed()) {
          const starting = !this.afterQDrop;
          if (starting) this.startAfterQDrop(true);
          this.afterQDrop!.audioMs += pcmDurationMs(e.pcm.byteLength);
          this.traceAudio(e.pcm.byteLength, this.agentTurn?.text.length ?? 0);
          if (starting) this.trace(`after-question continuation: dropping tools=${this.afterQDrop!.tools.join(",")}`);
          this.connAudio = true;
          return;
        }
        // New spoken output: tool calls from here on are counted after it.
        this.afterQ = null;
        const turn = this.ensureAgentTurn();
        const freshResponse = !this.traceResp || !!this.traceResp.closedBy;
        this.traceAudio(e.pcm.byteLength, turn.heardAudio ? turn.text.length : 0);
        if (freshResponse && this.outQ) this.outQ.modelStart(`r=${this.traceResp?.n ?? "-"}`);
        turn.heardAudio = true;
        turn.awaitingContinuation = false;
        if (turn.answerMs === null && this.buyerEndedAt !== null) {
          turn.answerMs = Math.max(0, Math.round(this.clock.now() - this.buyerEndedAt));
          this.answerTimes.push(turn.answerMs);
          this.buyerEndedAt = null;
        }
        if (this.currentWake) {
          this.currentWake.entry.firstAudioMs ??= Math.max(0, Math.round(this.clock.now() - this.currentWake.at));
          this.currentWake = null;
        }
        this.agentSpeaking = true;
        this.connAudio = true;
        this.clearQuiet();
        this.setState("speaking");
        this.markAgentAudio(turn.id);
        this.send(e.pcm);
        this.outAudio(e.pcm.byteLength);
        this.noteOpenerAudio(e.pcm.byteLength);
        // The recording's right channel: as the browser plays it (queued after what it still has).
        this.recorder?.agent(e.pcm, this.offsetMs());
        return;
      }
      case "agent-transcript": {
        // A transcription marker ("<no speech detected>") is no text: never shown, stored or a caption.
        const said = this.clean(e.text);
        if (!said) return;
        // The after-question guard: the words of a continuation being dropped are never shown or stored.
        if (this.afterQDrop) {
          this.afterQDropText(maskCardNumbers(said).text);
          return;
        }
        // Transcript of the response that already ended: it goes with that response's row, never into a new turn.
        if (e.late && !this.agentTurn) {
          void this.enqueue(() => this.storeLateTranscript(maskCardNumbers(said).text));
          return;
        }
        // The rest of the transcript of a response already stored as cut (typed text cut it; the provider's
        // transcript of that response keeps coming, from its start): the same utterance, not a new one.
        if (!this.agentTurn && this.cutText && maskCardNumbers(said).text.startsWith(this.cutText)) return;
        // The continuation's words came before its audio: it is dropped from here.
        if (this.afterQArmed() && this.afterQContinuationText(maskCardNumbers(said).text)) {
          this.startAfterQDrop(true);
          this.trace(`after-question continuation: dropping tools=${this.afterQDrop!.tools.join(",")} (words before audio)`);
          this.afterQDropText(maskCardNumbers(said).text);
          return;
        }
        const turn = this.ensureAgentTurn();
        turn.awaitingContinuation = false;
        turn.text = this.afterQSkipped(turn, maskCardNumbers(said).text);
        this.lastSaid = turn.text;
        if (e.final) turn.finalText = true;
        if (!e.final) this.send({ t: "transcript", id: turn.id, role: "agent", text: maskPartialDigits(turn.text), final: false, atMs: turn.startMs });
        return;
      }
      case "buyer-transcript": {
        // A marker only (noise, silence) is not the buyer talking: no turn, no answer, no standby reset, no wake heard.
        const heard = this.clean(e.text);
        if (!heard.trim()) {
          // The speech that opened a buyer turn was a marker only: that turn is over (else standby would wait for it).
          if (e.final) this.buyerTurn = null;
          return;
        }
        this.afterQReset(true);
        this.outQ?.buyer();
        this.buyerActivity();
        this.markHeard();
        if (!this.buyerTurn) this.buyerTurn = { id: `b${++this.turnSeq}`, startMs: this.offsetMs() };
        if (e.final) {
          // The buyer's words never go to the log: their length only.
          this.trace(`buyer said len=${heard.trim().length}${e.revises ? " revises=yes" : ""}`);
          void this.enqueue(() => this.handleBuyerFinal(heard, false, !!e.revises));
        } else {
          this.send({ t: "transcript", id: this.buyerTurn.id, role: "buyer", text: maskPartialDigits(heard), final: false, atMs: this.buyerTurn.startMs });
        }
        return;
      }
      case "speech-started":
        // The after-question guard stops at the buyer's first speech (whatever follows is never dropped).
        this.afterQReset(true);
        // The opening line is protected: no buyer audio reached the model, and nothing here counts as a barge-in.
        if (this.openerGuard) {
          this.trace("buyer speech started (opener protected: ignored)");
          return;
        }
        this.trace("buyer speech started");
        this.outQ?.buyer();
        this.buyerActivity();
        if (!this.buyerTurn) this.buyerTurn = { id: `b${++this.turnSeq}`, startMs: this.offsetMs() };
        // Text output: our speaker is the one speaking (the model's in-flight response, if any, is cancelled by its own VAD).
        if (this.speaker) {
          if (this.agentSpeaking) this.cutSpeech("barge-in");
          return;
        }
        if (this.agentSpeaking) {
          this.trace(`interrupted (barge-in) ${this.traceRespSummary()}`);
          if (this.traceResp) this.traceResp.closedBy = "barge-in";
          // Barge-in: the browser drops the agent audio it still has queued; the turn is stored as cut.
          if (this.agentTurn) this.agentTurn.interrupted = true;
          this.send({ t: "flush" });
          this.outFlushed();
          this.outQ?.end("cut");
          // The browser drops the agent audio it still had queued: never heard, not in the recording.
          this.recorder?.cut(this.offsetMs());
          this.agentSpeaking = false;
          this.setState("listening");
        }
        return;
      case "tool-call": {
        // Simulation room: a practice call has no tools; a call from the model is refused and nothing runs.
        if (this.rolePlay) {
          this.log.info(voiceLine(this.sessionId, `tool ${clip(e.name, 40)} refused: no tools on a practice call`));
          void this.enqueue(async () => this.conn?.sendToolResult(e.callId, e.name, { ok: false, error: "No tools on this call." }));
          return;
        }
        // Whether the agent's audio of the current response had already gone out when the model called the tool.
        const r = this.traceResp && !this.traceResp.closedBy ? this.traceResp : null;
        this.traceCallAt.set(e.callId, this.clock.now());
        this.afterQTool(e.name);
        if (this.speaker) this.rt.responseTools.push(e.name);
        const dup = this.duplicateOf(e.callId, e.name, e.args);
        this.trace(`tool call received name=${clip(e.name, 40)} id=${clip(e.callId, 200).slice(-8)} r=${r ? r.n : "-"} afterSpeech=${r ? `yes sinceAudioMs=${Math.round(this.clock.now() - r.at)}` : "no"}${dup ? " dup=yes" : ""}`);
        // Test calls: the objection an update_deal_state carries counts for the gate from now on (until the buyer's next line).
        if (e.name === "update_deal_state" && this.testCallFixes()) this.noteRaisedObjection(e.args);
        if (dup) {
          this.log.info(voiceLine(this.sessionId, `tool ${clip(e.name, 40)} duplicate of ${clip(dup.id, 200).slice(-8)}: not run again`));
          this.runToolJob(e.name, async () => this.answerDuplicate(e.callId, e.name, dup));
          return;
        }
        this.runToolJob(e.name, () => this.handleTool(e.callId, e.name, e.args));
        return;
      }
      case "tool-cancelled":
        // Not queued: a result still being worked out must see it before it is sent.
        for (const id of e.callIds) this.cancelledCalls.add(id);
        this.log.info(voiceLine(this.sessionId, `tools: the model cancelled ${e.callIds.length || "its"} call(s); their results are not sent`));
        return;
      case "turn-done":
        this.trace(`turn done interrupted=${e.interrupted ? "yes" : "no"} ${this.traceRespSummary()}`);
        this.traceResp = null;
        // The one output queue: an audio model's output ends with its turn; our speaker's ends with its speech (a
        // response asked for that said nothing ends here).
        if (this.outQ) {
          if (this.speaker) this.outQ.endSilent("no speech");
          else this.outQ.end(e.interrupted ? "cut" : "done");
        }
        if (!this.agentTurn) this.cutText = null;
        // The after-question guard: the dropped continuation ended (one we cancelled ends "interrupted"). The agent's
        // line before it is stored as said: whole, unless the buyer cut into it; its late transcript (which would
        // carry the dropped words) is not taken.
        if (this.afterQDrop || (this.afterQDoneFor !== null && this.afterQDoneFor === this.agentTurn?.id)) {
          this.endAfterQDrop("done");
          this.afterQDoneFor = null;
          const cut = !!this.agentTurn?.interrupted;
          void this.enqueue(async () => {
            await this.handleTurnDone(cut);
            this.lateTarget = null;
          });
          return;
        }
        this.afterQDoneFor = null;
        void this.enqueue(() => this.handleTurnDone(!!e.interrupted));
        return;
      case "usage":
        this.usageAcc.add(e.usage);
        this.sendStats();
        return;
      case "going-away":
        // One reconnect per connection: a going-away and its close (or a session-closed and the socket's close) are one event.
        if (this.closeHandledGen === gen) return;
        this.closeHandledGen = gen;
        this.log.info(voiceLine(this.sessionId, `model going away after ${this.msSinceConnect() ?? "?"}ms`));
        void this.enqueue(() => this.reconnect());
        return;
      case "closed": {
        const ms = this.msSinceConnect();
        if (e.error) this.lastError = clip(e.error);
        this.log.warn(voiceLine(this.sessionId, `model closed code=${e.code ?? "-"} reason="${clip(e.reason)}" error=${e.error ? "yes" : "no"} after=${ms ?? "?"}ms audio=${this.connAudio ? "yes" : "no"}`));
        if (this.closeHandledGen === gen) return;
        this.closeHandledGen = gen;
        this.modelClose = { code: e.code ?? null, reason: clip(e.reason), msAfterConnect: ms, error: !!e.error };
        // Closed before it said anything: not a normal drop (a session the provider refused, e.g. a setting it does not take).
        const early = !this.connAudio;
        // Simulation room: which session fields that setup carried (Gemini's first setup of a practice call was closed
        // with 1008 in 16 ms on production, 30 Nov 2026; the retry with the proven fields only went through).
        if (early && this.rolePlay && gen === this.gen) this.log.warn(voiceLine(this.sessionId, `practice setup closed early: config=${this.practiceSent ? (this.practiceSent.safe ? "safe" : "full") : "?"} sent=${this.conn?.sessionFields?.join(",") ?? "?"} extras=${practiceExtras(this.practiceSent)}`));
        void this.enqueue(() => this.reconnect(early));
        return;
      }
      case "diagnostic": {
        const n = (this.diagnostics.get(e.kind) ?? 0) + 1;
        this.diagnostics.set(e.kind, n);
        // Every cleaned agent transcript is logged (the cleaner must never hide spoken junk silently); audio
        // anomalies once, with their totals at the end of the call.
        if (e.kind === "cleaned-transcript") this.log.warn(voiceLine(this.sessionId, `cleaned agent transcript: ${e.detail ?? "marker"}`));
        else if (e.kind === "tool-continuation") {
          this.log.info(voiceLine(this.sessionId, `tools: ${e.detail ?? "response requested"}`));
          // OpenAI: the adapter asked for the model's next response after the tool results.
          if (!e.detail || e.detail.startsWith("response requested")) this.trace(`response request kind=tool results (${clip(e.detail ?? "", 60)})`);
        } else if (n === 1) {
          const what = e.kind === "audio-odd-bytes" ? "a piece with an odd byte count (carried to the next piece)"
            : e.kind === "audio-after-cut" ? "audio of a cut response arrived after the cut (dropped)"
            : "audio of an earlier response after a newer one";
          this.log.warn(voiceLine(this.sessionId, `agent audio: ${what}`));
        }
        return;
      }
      case "provider-event": {
        if (e.kind === "error") {
          this.lastError = clip(e.message ?? e.name);
          // An error before this connection said anything is the provider refusing (part of) the session setup:
          // never let it pass silently, and never run an agent without its playbook.
          if (!this.connAudio && gen === this.gen && !this.ended) {
            const why = clip(e.message ?? e.name, isElevenRealtimeModel(this.model.modelId) ? 300 : 200);
            void this.enqueue(() => this.afterSetupRejected(why, gen));
            return;
          }
        }
        const key = `${e.kind}:${e.name}`;
        if (this.providerSeen.has(key)) return;
        this.providerSeen.add(key);
        // ElevenLabs Realtime (its first live calls): every event type the mapper does not read, named as such.
        // ElevenLabs Realtime: up to 300 characters of a provider message (the other families: 200, as before).
        const eleven = isElevenRealtimeModel(this.model.modelId);
        const line = e.kind === "unknown" && eleven
          ? voiceLine(this.sessionId, `unhandled event type=${clip(e.name, 60)}${e.message ? ` ${clip(e.message, 300)}` : ""}`)
          : voiceLine(this.sessionId, `provider ${e.kind} event ${clip(e.name, 60)}${e.message ? `: ${clip(e.message, eleven ? 300 : 200)}` : ""}`);
        if (e.kind === "error") this.log.warn(line);
        else this.log.info(line);
        return;
      }
      case "trace":
        // The buyer's voice (speech stopped, Gemini's voice activity): the after-question guard stops there too.
        if (e.what.startsWith("buyer ")) this.afterQReset(true);
        // Text output: the buyer's speech end starts the turn's clock (think = until the reply text is complete).
        if (this.speaker && e.what === "buyer speech stopped") {
          this.rt.heardAt = this.clock.now();
          this.rt.sawSpeechStopped = true;
          this.rt.toolRounds = 0;
        }
        this.trace(clip(e.what, 80));
        return;
      case "response-started":
        this.rt.responseOpen = true;
        return;
      case "response-text":
        this.onResponseText(e);
        return;
    }
  }

  // -------------------------------------------------------------------------
  // The after-question guard (BOOKKEEPING_TOOLS): an output filter, never an instruction
  // -------------------------------------------------------------------------

  /** This call runs the guard: test calls, or buyer calls once AFTER_QUESTION_GUARD_FOR_BUYER_CALLS is on. */
  private afterQOn(): boolean {
    return !!this.loaded && afterQuestionGuardFor(this.loaded.session.isTest);
  }

  /** A tool call from the model: one more call since the agent's last spoken output (a drop under way ends: what follows the result is a new continuation). */
  private afterQTool(name: string) {
    if (this.afterQDrop) this.endAfterQDrop("tool");
    const w = (this.afterQ ??= { tools: [], pending: 0, question: false, speaks: false, said: "", turnId: null, turnText: "", at: 0 });
    w.tools.push(name);
    w.pending++;
    w.question = false;
  }

  /**
   * A call's result went to the model (or never will: cancelled). Once every result is in, the model may continue by
   * itself: whether the agent's last spoken output ended with a question is taken now, before it can.
   */
  private afterQResult(speaks = false) {
    const w = this.afterQ;
    if (!w || w.pending <= 0) return;
    w.pending--;
    // A result that asks the model to say something (plainSave): its continuation is never dropped.
    if (speaks) w.speaks = true;
    if (w.pending) return;
    w.said = this.lastSaid;
    w.question = endsWithQuestion(this.lastSaid.trim());
    w.turnId = this.agentTurn?.id ?? null;
    w.turnText = this.agentTurn?.text ?? "";
    w.at = this.clock.now();
  }

  /**
   * The model's output starting now is its own continuation after it asked the buyer a question and then only saved
   * details: every call since that question was bookkeeping and has its result, the buyer has not spoken and the
   * engine asked for nothing since (both clear `afterQ`), and it comes right after the results.
   */
  private afterQArmed(): boolean {
    const w = this.afterQ;
    // end_call after the goodbye (the contract, test calls): whatever the model adds after its result is not said.
    if (w && !w.pending && this.endCallQuiet && w.tools.includes("end_call") && this.afterQOn()) return true;
    return !!w && !w.pending && w.question && !w.speaks && w.tools.length > 0 && w.tools.every((t) => BOOKKEEPING_TOOLS.includes(t))
      && this.clock.now() - w.at <= AFTER_QUESTION_CONTINUATION_MS && this.afterQOn();
  }

  /** The buyer spoke (speech start, words, a typed line) or the engine put something in (a note, a response request): the guard stops. */
  private afterQReset(buyer: boolean) {
    if (this.afterQDrop) this.endAfterQDrop(buyer ? "buyer" : "note");
    this.afterQ = null;
    this.afterQSkip = null;
    if (buyer) this.lastSaid = "";
  }

  /** A transcript while armed (before any audio of it) is the continuation's own: a new turn, or the turn's text grown past what it said. */
  private afterQContinuationText(text: string): boolean {
    const w = this.afterQ!;
    const turn = this.agentTurn;
    if (!turn || turn.id !== w.turnId) return true;
    return text.startsWith(w.turnText) && text.trim().length > w.turnText.trim().length;
  }

  /**
   * The continuation is dropped from here: its audio and words go nowhere. The agent's turn keeps what it said before
   * (a whole line: the model went on past it), and is stored when the dropped response ends. Audio output: the
   * provider's own cancel where it has one (OpenAI response.cancel; Gemini has none: its audio is simply not played).
   */
  private startAfterQDrop(audio: boolean) {
    const w = this.afterQ!;
    this.afterQ = null;
    this.afterQSkip = null;
    this.lastSaid = w.said;
    const turn = this.agentTurn;
    const keep = turn && turn.id === w.turnId ? w.turnText : "";
    this.afterQDrop = { tools: [...new Set(w.tools)], turnId: turn?.id ?? null, turnText: keep, text: "", raw: "", audioMs: 0, audio };
    if (turn) {
      if (turn.text !== keep) {
        turn.text = keep;
        // Words of the continuation already shown (it wrote before it spoke): the line as it was.
        if (keep) this.send({ t: "transcript", id: turn.id, role: "agent", text: maskPartialDigits(keep), final: false, atMs: turn.startMs });
      }
      if (keep) turn.finalText = true;
      turn.awaitingContinuation = false;
    }
    if (audio) this.conn?.cancelResponse?.();
  }

  /** Words of the continuation being dropped (the whole text so far): only their length is kept, for the log. */
  private afterQDropText(text: string) {
    const d = this.afterQDrop!;
    d.raw = text;
    d.text = d.turnText && text.startsWith(d.turnText) ? text.slice(d.turnText.length) : text;
  }

  /**
   * The drop ends: the dropped response ended, called a tool, the buyer spoke, the engine put something in, or the
   * call stops. One log line (lengths only, never words).
   */
  private endAfterQDrop(by: "done" | "tool" | "buyer" | "note" | "stop") {
    const d = this.afterQDrop;
    if (!d) return;
    this.afterQDrop = null;
    this.afterQDrops++;
    this.log.info(voiceLine(this.sessionId, `after-question continuation dropped len=${d.text.trim().length} audioMs=${d.audio ? Math.round(d.audioMs) : "-"} tools=${d.tools.join(",")}`));
    this.traceGuard("after_question.dropped", d.text.trim().length);
    // Gemini's transcript is the whole turn so far: once the turn goes on (a tool call), the dropped words are cut from it.
    if (by === "tool" && d.turnId && d.raw && d.raw.startsWith(d.turnText)) this.afterQSkip = { turnId: d.turnId, keep: d.turnText, from: d.raw };
    // Ended before its response did: that response's turn-done, for the same turn, still ends the agent's line as said.
    if (d.audio && (by === "buyer" || by === "note")) this.afterQDoneFor = d.turnId;
  }

  /** The agent's transcript as stored: the words of a dropped continuation left out (afterQSkip). */
  private afterQSkipped(turn: AgentTurn, text: string): string {
    const sk = this.afterQSkip;
    if (!sk) return text;
    if (sk.turnId === turn.id && text.startsWith(sk.from)) return `${sk.keep} ${text.slice(sk.from.length)}`.trim();
    this.afterQSkip = null;
    return text;
  }

  // -------------------------------------------------------------------------
  // Text output: the model writes, our speaker speaks (lib/voice-rt-eleven)
  // -------------------------------------------------------------------------

  /**
   * A complete response's text. Spoken only when the response made NO tool call and was not cut: a response with a
   * tool call has its text dropped (never spoken, never stored) and the reply is the response after the results.
   * That rule removes repeated and premature speech by construction.
   */
  private onResponseText(e: Extract<RealtimeEvent, { type: "response-text" }>) {
    this.rt.responseOpen = false;
    if (!this.speaker || !this.player) return;
    // The model answered: its session setup was accepted (as agent audio shows for the audio models).
    this.connAudio = true;
    const text = e.text.trim();
    const tools = this.rt.responseTools;
    this.rt.responseTools = [];
    if (e.toolCalls > 0) {
      this.rt.toolRounds++;
      // end_call: the goodbye written with it is the call's last words. A response with a tool call is otherwise not
      // spoken, so the buyer heard nothing before the call ended: that response's text is spoken (end_call only).
      if (text && !e.interrupted && tools.includes("end_call")) {
        this.trace(`rt response with end_call len=${text.length}: its goodbye is spoken`);
        this.startSpeech(this.clean(text));
        return;
      }
      if (text) {
        this.rt.dropped++;
        this.log.info(voiceLine(this.sessionId, `rt text before tool dropped len=${text.length} tools=${e.toolCalls}`));
      }
      this.trace(`rt response with tools=${e.toolCalls} len=${text.length}${text ? " text dropped" : ""}`);
      return;
    }
    if (e.interrupted) {
      if (text) this.log.info(voiceLine(this.sessionId, `rt text of a cut response dropped len=${text.length}`));
      return;
    }
    if (!text) return;
    // The after-question guard: the model's own continuation after its spoken question and a bookkeeping call is not
    // handed to the speaker (never spoken, stored or counted); its tool calls go with the agent's next line.
    if (this.afterQArmed()) {
      this.startAfterQDrop(false);
      this.trace(`after-question continuation: dropping tools=${this.afterQDrop!.tools.join(",")} (not spoken)`);
      this.afterQDropText(text);
      this.endAfterQDrop("done");
      return;
    }
    // The language lock: a reply clearly in another language is not spoken; the same answer is asked for once more.
    if (this.langLock && this.wrongLanguageHeldBack(this.clean(text))) return;
    this.startSpeech(this.clean(this.framedQuote(text)));
  }

  /**
   * The language lock, text + ElevenLabs (the text is known before speech): a reply clearly in another language than
   * the call's is not spoken; the same answer is asked for once in the call's language (logged). The retry's reply is
   * spoken whatever its language (the fallback: the buyer always hears an answer), with one note when it drifted too.
   * Returns whether the reply is held back.
   */
  private wrongLanguageHeldBack(text: string): boolean {
    const drift = this.replyLanguage(text);
    const call = baseLanguage(this.spokenLanguage);
    const retry = this.langRetry;
    this.langRetry = null;
    if (retry) {
      this.log.info(voiceLine(this.sessionId, drift ? `language retry also in ${drift}: spoken as it is` : `language retry: in ${call}, spoken`));
      if (drift) this.languageNote(drift);
      return false;
    }
    if (!drift || !this.conn) return false;
    this.langRetry = { from: drift };
    this.log.info(voiceLine(this.sessionId, `language drift: reply in ${drift} not spoken; the same answer asked for in ${call}`));
    this.traceGuard("language.retry", drift);
    const conn = this.conn;
    const name = languageNameEn(this.spokenLanguage);
    this.outNote("language retry", () => {
      this.noteSent("language retry", true);
      conn.requestResponse(`(Note from the system, not from the buyer: your last reply was not in ${name} and was not spoken; the buyer heard nothing. Give the same answer again, in ${name} only, the call's language. Change the language only with switch_language, when the buyer asks for it.)`);
    });
    return true;
  }

  /**
   * The language lock: a finished reply's words (one count per reply). A clear mismatch is logged and returned (the
   * other language); null when the reply is in the call's language or cannot be judged (short, names only).
   */
  private replyLanguage(text: string): string | null {
    this.langReplies++;
    const drift = replyLanguageDrift(text, this.spokenLanguage, this.langIgnore);
    if (drift) this.log.info(voiceLine(this.sessionId, `language drift: reply in ${drift}, call is ${baseLanguage(this.spokenLanguage)}`));
    return drift;
  }

  /** The language lock, audio output: a reply's transcript checked once (at its turn's end, or its late transcript). */
  private langChecked: string | null = null;
  private checkSpokenLanguage(turnId: string, text: string) {
    if (!this.langLock || this.speaker || this.langChecked === turnId || !text.trim()) return;
    this.langChecked = turnId;
    const drift = this.replyLanguage(text);
    if (drift) this.languageNote(drift);
  }

  /**
   * The language lock: ONE short note to continue in the call's language, at most one per LANGUAGE_NOTE_EVERY replies,
   * through the output queue when it is on. A model that takes notes mid-call (GPT-Realtime, ElevenLabs Realtime, the
   * text path) gets a silent note; Gemini answers any note as a turn, so it gets a response request instead (the
   * closest equivalent: say it again briefly in the call's language), an add-on dropped when the buyer speaks first.
   */
  private languageNote(drift: string) {
    if (this.langNoteAt !== null && this.langReplies - this.langNoteAt < LANGUAGE_NOTE_EVERY) {
      this.log.info(voiceLine(this.sessionId, `language note skipped (one per ${LANGUAGE_NOTE_EVERY} replies)`));
      return;
    }
    this.langNoteAt = this.langReplies;
    const name = languageNameEn(this.spokenLanguage);
    const usable = () => !!this.conn && !this.reconnecting && !this.waking && this.standbySince === null && !this.ended;
    if (!this.notesMidCall()) {
      this.outNote("language drift", () => {
        if (!usable()) return;
        this.noteSent("language drift", true);
        this.conn!.requestResponse(`(Note from the system, not from the buyer: your last reply was in ${languageNameEn(drift)}, but this call is in ${name}. Say it again briefly in ${name}, and go on in ${name}. Change the language only with switch_language, when the buyer asks for it.)`);
      });
      return;
    }
    const note = `(Note from the system, not from the buyer: your last reply was in ${languageNameEn(drift)}, but this call is in ${name}. Continue in ${name} from your next sentence. Change the language only with switch_language, when the buyer asks for it. Do not answer this note.)`;
    const send = () => {
      if (!usable() || !this.conn!.sendNote) return;
      this.noteSent("language drift");
      this.conn!.sendNote(note);
    };
    if (this.outQ) this.outQ.silent("language note", send);
    else send();
  }

  /**
   * Simulation room (rolePlay only): the safety net of the fixed language. The persona's finished line clearly in
   * another language than the session's (the language lock's word check, replyLanguageDrift) gets ONE short note to
   * continue in the session's language, at most once per line, through the output queue as the lock's note goes; one
   * log line. A model that takes notes mid-call gets the silent note; Gemini answers any note as a turn, so it gets a
   * response request instead (as the lock does there): say it again briefly in the session's language.
   */
  private practiceLangChecked: string | null = null;
  private practiceLanguageCheck(lineId: string, text: string) {
    if (!this.rolePlay || this.practiceLangChecked === lineId || !text.trim()) return;
    const drift = replyLanguageDrift(this.clean(text), this.spokenLanguage, this.langIgnore);
    if (!drift) return;
    // Once per line: its late transcript (Gemini) is checked again only while no note went for it.
    this.practiceLangChecked = lineId;
    const name = languageNameEn(this.spokenLanguage);
    const usable = () => !!this.conn && !this.reconnecting && !this.waking && this.standbySince === null && !this.ended;
    const sent = () => {
      this.afterQReset(false);
      this.log.info(voiceLine(this.sessionId, `practice language: note sent (line in ${drift}, call ${baseLanguage(this.spokenLanguage)})`));
    };
    if (!this.notesMidCall()) {
      this.outNote("language drift", () => {
        if (!usable()) return;
        sent();
        this.conn!.requestResponse(`(Note from the system, not from the caller: this call is in ${name}. Continue in ${name} only: say your last line again briefly in ${name}.)`);
      });
      return;
    }
    const send = () => {
      if (!usable() || !this.conn!.sendNote) return;
      sent();
      this.conn!.sendNote(`(Note from the system, not from the caller: this call is in ${name}. Continue in ${name} only. Do not answer this note.)`);
    };
    if (this.outQ) this.outQ.silent("language note", send);
    else send();
  }

  /**
   * B3 (b) (call wiring v2, text output): the reply right after a quote, checked before it is spoken: every amount one
   * of the quote's phrases word for word, the totals there; else the fixed say_this is spoken instead. One check per
   * quote; any other reply passes as it is.
   */
  private framedQuote(text: string): string {
    const f = this.quoteFraming;
    if (!f) return text;
    this.quoteFraming = null;
    const check = checkQuoteFraming(text, { allowed: f.allowed, required: f.required });
    this.log.info(voiceLine(this.sessionId, `quote framing: ${check.ok ? "ok" : `fallback (${check.reason})`}`));
    if (!check.ok) this.traceGuard("quote_framing.fallback");
    return check.ok ? text : fallbackLine(text, f.sayThis);
  }

  /** Hands a reply to the speaker: its spoken form, as ONE speech stream. The turn's line is exactly that text. */
  private startSpeech(text: string) {
    // L (call wiring v2, test calls): a reply in another script than the call's language, with no switch_language
    // before it, is logged (never blocked; by script only: Hebrew, Arabic, Latin).
    // (The language lock checks a reply by its words before this, in onResponseText.)
    const drift = this.callLanguages && !this.langLock ? languageDrift(text, this.spokenLanguage) : null;
    if (drift) this.log.info(voiceLine(this.sessionId, `language drift: reply in ${drift} without switch (call ${this.spokenLanguage})`));
    const language = lineLanguage(text, this.spokenLanguage);
    // The spoken form with its whitespace evened out (the sentences joined: the stored line as before).
    const said = splitSentences(spokenForm(maskCardNumbers(text).text, language)).join(" ");
    if (!said) {
      this.log.info(voiceLine(this.sessionId, `rt reply has nothing to say after the spoken form (len=${text.length})`));
      return;
    }
    const turn = this.ensureAgentTurn();
    turn.text = said;
    turn.finalText = true;
    turn.awaitingContinuation = false;
    // Spoken output: the after-question guard counts tool calls from here, against this line.
    this.afterQ = null;
    this.lastSaid = said;
    const now = this.clock.now();
    const from = this.rt.heardAt;
    const toolRounds = this.rt.toolRounds;
    this.rt.heardAt = null;
    this.rt.toolRounds = 0;
    const job = this.player!.play(turn.id, said, language);
    this.outQ?.modelStart(`speech=${job.id}`);
    this.rtReplies.set(job.id, { job, turn, said, messageId: null, from, doneAt: now, toolRounds });
    this.agentSpeaking = true;
    this.clearQuiet();
    this.trace(`rt response complete len=${said.length} think=${from === null ? "-" : `${Math.round(now - from)}ms`} toolRounds=${toolRounds}`);
  }

  /** A frame of the speaker's audio: to the browser and the recording's agent channel, as agent audio always goes. */
  private onSpeechFrame(frame: Uint8Array, job?: SpeechJob) {
    if (this.ended) return;
    if (this.currentWake) {
      this.currentWake.entry.firstAudioMs ??= Math.max(0, Math.round(this.clock.now() - this.currentWake.at));
      this.currentWake = null;
    }
    this.connAudio = true;
    this.clearQuiet();
    this.setState("speaking");
    // Whose line this audio speaks, and its whole length once synthesis finished (the browser paces the line by it).
    if (job) this.markAgentAudio(job.turnId, job.synthDone ? job.receivedMs : null);
    this.send(frame);
    this.outAudio(frame.byteLength);
    this.noteOpenerAudio(frame.byteLength);
    this.recorder?.agent(frame, this.offsetMs());
  }

  /** A reply's first audio went out: its answer time (from the buyer's speech end), and its row's times. */
  private onSpeechFirstAudio(job: SpeechJob) {
    const r = this.rtReplies.get(job.id);
    if (!r) return;
    const now = this.clock.now();
    const speakMs = Math.max(0, Math.round(now - r.doneAt));
    const totalMs = r.from === null ? null : Math.max(0, Math.round(now - r.from));
    const thinkMs = r.from === null ? null : Math.max(0, Math.round(r.doneAt - r.from));
    if (totalMs !== null && thinkMs !== null) {
      r.turn.answerMs = totalMs;
      this.answerTimes.push(totalMs);
      this.rt.times.push({ thinkMs, speakMs, totalMs, toolRounds: r.toolRounds });
      this.trace(`rt turn think=${thinkMs}ms toolRounds=${r.toolRounds} speak=${speakMs}ms total=${totalMs}ms chars=${r.said.length} speakModel=${this.speaker?.modelId ?? "-"}`);
    } else this.trace(`rt reply first audio speak=${speakMs}ms chars=${r.said.length} (no buyer turn)`);
    this.buyerEndedAt = null;
    const spokenAtMs = this.offsetMs();
    // The row was stored when the response ended (before its audio): it gets when it was heard and its answer time.
    void this.enqueue(async () => {
      if (!r.messageId || !this.loaded) return;
      await this.db.update(messages).set({ spokenAtMs, ...(totalMs !== null ? { answerMs: totalMs } : {}) })
        .where(and(eq(messages.id, r.messageId), eq(messages.accountId, this.loaded.account.id)));
    });
  }

  private onSpeechJobEnd(job: SpeechJob) {
    if (job.state === "failed") this.trace(`rt speech failed after sentMs=${Math.round(job.sentMs)}${job.firstAudioAt === null ? " (nothing heard)" : ""}`);
    else this.trace(`rt speech done streams=1 chars=${job.chars} audioMs=${Math.round(job.receivedMs)}`);
    this.outQ?.end(job.state === "failed" ? "speech failed" : "done");
  }

  /** Every reply was spoken and played out: the agent is quiet (what turn-done does for the audio models). */
  private afterSpeech() {
    this.agentSpeaking = false;
    if (this.ended) return;
    if (this.openerDone) this.openerSaid();
    if (this.pendingEnd) {
      void this.stop(this.pendingEnd);
      return;
    }
    if (this.agentTurn) return;
    this.setState("listening");
    if (this.warnHeld) this.warnLimit();
    if (this.noticeHeld) this.sendNoticeAsk();
    this.outQ?.kick();
    this.startQuiet();
  }

  /**
   * The buyer cut in while our speaker spoke (their speech, or a typed line): the speech stream is cancelled, no
   * frame goes out after this, and the browser drops what it queued (flush), the recording too. The model believes it
   * said the whole reply: one note tells it what the buyer heard. What was heard is ESTIMATED (the speech stream gives
   * no word timings, lib/voice-rt-eleven/player.ts heardEstimate): the share of the reply's audio sent to the browser
   * minus the lead still unplayed, as characters, cut back to the last word boundary. The stored line keeps that,
   * ending with "…".
   */
  private cutSpeech(by: "barge-in" | "typed") {
    const job = this.player!.cancel();
    this.agentSpeaking = false;
    this.rt.bargeIns++;
    this.send({ t: "flush" });
    this.outFlushed();
    this.outQ?.end("cut");
    this.recorder?.cut(this.offsetMs());
    this.setState("listening");
    if (!job) return;
    const est = job.heard;
    const heard = est?.text ?? "";
    this.trace(`rt ${by}: speech stopped sentMs=${Math.round(job.sentMs)} unplayedMs=${Math.round(job.unplayedMs ?? 0)} heard=${heard.length}/${job.text.length} chars basis=${est?.basis ?? "-"}${est?.charsPerSec ? ` rate=${est.charsPerSec.toFixed(1)}cps` : ""}`);
    if (heard.length >= job.text.length) return;
    if (this.conn?.sendNote && this.notesMidCall() && !this.reconnecting && !this.waking && this.standbySince === null) {
      this.noteSent("barge-in");
      // Simulation room: on a practice call the person at the mic is "the caller".
      const who = this.rolePlay ? "the caller" : "the buyer";
      this.conn.sendNote(`(Note from the system, not from ${who}: ${who} interrupted you, so they did not hear all of your last reply. ${heard ? `They heard only: "${heard}"` : "They heard none of it."} Do not answer this note.)`);
    }
    const r = this.rtReplies.get(job.id);
    if (!r) return;
    if (!job.sentMs) {
      this.log.info(voiceLine(this.sessionId, "rt reply cut before any audio: its line is kept as written"));
      return;
    }
    const body = cutLine(heard);
    // Not stored yet: the row is written with the cut line. Stored: it is updated (queued after its insert).
    r.turn.text = body;
    void this.enqueue(async () => {
      if (!r.messageId || !this.loaded) return;
      const { account, conv } = this.loaded;
      await this.db.update(messages).set({ body, language: lineLanguage(body, conv.language) }).where(and(eq(messages.id, r.messageId), eq(messages.accountId, account.id)));
      // B3 (c): the first line cut before the notice finished: not said (the next call says it again).
      if (this.noticeCheck?.messageId === r.messageId) await this.markNotice(this.noticeIn(heard), "cut");
      else if (this.noticeCheck?.afterId === r.messageId) await this.markNotice(this.noticeIn(heard), "after, cut", true);
      const i = this.lines.findLastIndex((l) => l.role === "agent" && l.text === r.said);
      if (i >= 0) this.lines[i] = { role: "agent", text: body };
      if (this.lastLine?.messageId === r.messageId) this.lastLine = { ...this.lastLine, raw: body, cut: true };
      this.send({ t: "transcript", id: r.turn.id, role: "agent", text: body, final: true, atMs: r.turn.startMs });
    });
  }

  /** The call's speech figures (usage.rtEleven). */
  private rtUsage(realtimeCostMicros: number, speakCostMicros: number, speakRateKnown: boolean): RtElevenUsage {
    const t = this.rt.times;
    return {
      realtimeModel: this.model.mode === "live" ? this.model.modelId : this.loaded?.session.model ?? this.model.modelId,
      speakModel: this.speaker?.modelId ?? "", spokenChars: this.rt.chars, realtimeCostMicros, speakCostMicros, speakRateKnown,
      turns: t.length, medianAnswerMs: medianOf(t.map((x) => x.totalMs)), medianThinkMs: medianOf(t.map((x) => x.thinkMs)),
      medianSpeakMs: medianOf(t.map((x) => x.speakMs)), medianToolRounds: medianOf(t.map((x) => x.toolRounds)),
      droppedTexts: this.rt.dropped, bargeIns: this.rt.bargeIns,
    };
  }


  /** Tool calls received in this call, for the run-once guard (a profile with dedupeToolCallsMs): newest last. */
  private recentCalls: RecentToolCall[] = [];

  /** Test calls: the tool calls of the model's current batch (one response's calls, received together), not queued yet. */
  private toolBatch: { name: string; run: () => Promise<void> }[] = [];
  /**
   * Test calls: the `objection` inputs of update_deal_state calls since the buyer's last line, with the index of that
   * line when each came: the gate reads them whether the save ran, failed or waits its turn.
   */
  private raisedObjections: { afterLine: number; objection: unknown }[] = [];

  /**
   * A tool call's work. Buyer calls: queued at once, as received. Test calls: held with the rest of its batch (the
   * calls received in the same tick, until the model's next event of another kind), then queued with the
   * update_deal_state calls first, each keeping its own call id: a request_callback sent before the save of the
   * objection it answers (live Gemini, 1 Dec 2026) is checked against that objection.
   */
  private runToolJob(name: string, run: () => Promise<void>) {
    if (!this.testCallFixes()) {
      void this.enqueue(run);
      return;
    }
    this.toolBatch.push({ name, run });
    if (this.toolBatch.length === 1) queueMicrotask(() => this.flushToolBatch());
  }

  /** Queues the held batch, update_deal_state first (otherwise in the order received). */
  private flushToolBatch() {
    const batch = this.toolBatch;
    this.toolBatch = [];
    if (!batch.length) return;
    const ordered = [...batch.filter((b) => b.name === "update_deal_state"), ...batch.filter((b) => b.name !== "update_deal_state")];
    if (ordered.some((b, i) => b !== batch[i])) {
      this.log.info(voiceLine(this.sessionId, `tools: batch of ${batch.length} reordered: update_deal_state first (${ordered.map((b) => clip(b.name, 40)).join(", ")})`));
    }
    for (const b of ordered) void this.enqueue(b.run);
  }

  /** Test calls: an update_deal_state's objection input, kept for the gate until the buyer's next line. */
  private noteRaisedObjection(args: unknown) {
    const objection = args && typeof args === "object" ? (args as { objection?: unknown }).objection : null;
    if (!objection || typeof objection !== "object") return;
    this.raisedObjections.push({ afterLine: this.lines.findLastIndex((l) => l.role === "buyer"), objection });
    // The buyer asked for a person in their own words, as the card records it: the call's end checks a hand-off ran.
    if ((objection as { play?: unknown }).play === "asks_for_person") this.personAskedAt = Math.max(this.personAskedAt, this.lines.findLastIndex((l) => l.role === "buyer"));
  }

  /** The objection inputs raised since the buyer's last line. */
  private objectionsSinceBuyer(): unknown[] {
    const last = this.lines.findLastIndex((l) => l.role === "buyer");
    return this.raisedObjections.filter((o) => o.afterLine === last).map((o) => o.objection);
  }

  /**
   * The run-once guard for identical tool calls (Google's client-side dedupe for non-blocking tools; the silent probe
   * only): a call with the same tool and the same arguments (canonical JSON) as one received within the profile's
   * window in this call, in flight or done, is that call again. Returns the first one; else records this one.
   */
  private duplicateOf(callId: string, name: string, args: unknown): RecentToolCall | null {
    const windowMs = this.profile?.dedupeToolCallsMs;
    if (!windowMs) return null;
    const now = this.clock.now();
    this.recentCalls = this.recentCalls.filter((c) => now - c.at <= windowMs);
    const key = `${name}\n${canonicalJson(args)}`;
    const first = this.recentCalls.find((c) => c.key === key);
    if (first) return first;
    this.recentCalls.push({ id: callId, key, at: now, result: null });
    return null;
  }

  /**
   * A duplicate call's answer (never run again): the first call's result as data (its words to say and guidance
   * left out), marked not to start speech (scheduling SILENT on Gemini) and naming the call it duplicates.
   */
  private answerDuplicate(callId: string, name: string, first: RecentToolCall) {
    if (this.cancelledCalls.has(callId)) {
      this.afterQResult(!plainSave("ok", first.result));
      return;
    }
    // A quote presented by the text: its figures to say and its presentation text are left out too (15 Dec 2026).
    const { say_this: _say, say_exactly: _exact, say_in_order: _order, say: _contractSay, message: _msg, scheduling: _sch, present_price: _how, price_logic: _logic, ...data } = first.result ?? { ok: true };
    void _how;
    void _logic;
    void _contractSay;
    void _exact;
    void _order;
    void _say;
    void _msg;
    void _sch;
    const result = { ...data, duplicate_of: first.id, ...(schemaFamilyOf(this.model.modelId) === "gemini" ? { scheduling: "SILENT" } : {}) };
    if (this.conn) this.trace(`tool result sent name=${clip(name, 40)} id=${clip(callId, 200).slice(-8)} took=0ms chars=${JSON.stringify(result).length} dup=yes`);
    this.traceCallAt.delete(callId);
    this.conn?.sendToolResult(callId, name, result);
    this.afterQResult(!plainSave("ok", first.result));
  }

  /**
   * The trace for a piece of agent audio: the first piece of a response (none open, or the open one ended by a
   * barge-in or a tool result) starts the next one; every piece adds its length. One line per response, never per piece.
   */
  private traceAudio(bytes: number, textLength: number) {
    const open = this.traceResp;
    if (open && !open.closedBy) {
      open.audioMs += pcmDurationMs(bytes);
      return;
    }
    if (open) this.trace(`agent response end by=${open.closedBy} ${this.traceRespSummary()}`);
    this.traceResp = { n: ++this.traceRespSeq, at: this.clock.now(), audioMs: pcmDurationMs(bytes), textFrom: textLength, closedBy: null };
    this.trace(`agent response start r=${this.traceResp.n}${open ? ` after=${open.closedBy}` : ""}`);
  }

  private ensureAgentTurn(): AgentTurn {
    if (!this.agentTurn) {
      // A new turn gets a new per-turn memo (lib/agent/tools.ts TurnMemo: never shared across turns). Offers: the
      // ok check_offer / create_quote calls of a turn the buyer cut before its first word are not stored yet (they
      // go with the next spoken line), so the new turn's memo carries them: an offer id stays valid for the quote.
      const offerCalls: OfferCall[] = this.carriedTools
        .filter((p) => (p.name === "check_offer" || p.name === "create_quote") && p.r.outcome === "ok")
        .map((p) => ({ name: p.name, input: (p.input && typeof p.input === "object" ? p.input : {}) as Record<string, unknown>, result: p.r.result, outcome: "ok", at: Date.now() }));
      this.agentTurn = {
        id: `a${++this.turnSeq}`, text: "", startMs: this.offsetMs(), answerMs: null, tools: [],
        memo: { account: this.loaded?.account, ...(offerCalls.length ? { offerCalls } : {}) }, awaitingContinuation: false, heardAudio: false, interrupted: false, finalText: false,
      };
    }
    return this.agentTurn;
  }

  /** The buyer spoke or typed: the quiet timer (standby) starts over. */
  private buyerActivity() {
    this.clearQuiet();
  }

  /** The buyer was really heard (words, typed text, a tap): not a false wake, and the idle clock starts over. */
  private markHeard() {
    this.quietSince = null;
    if (this.currentWake) this.currentWake.entry.heard = true;
    this.clearTimer("falseWake");
  }

  private clearQuiet() {
    this.clearTimer("quiet");
  }

  /** The agent finished and waits for the buyer: standby after standbyAfterQuietMs of quiet. */
  private startQuiet() {
    if (this.ended || this.pendingEnd || this.standbySince !== null || this.waking) return;
    this.timer("quiet", this.limits.standbyAfterQuietMs, () => this.tryStandby());
  }

  /**
   * Standby only when nothing is going on: the opening line was spoken, the agent is not speaking,
   * no turn is open, no tool runs, nothing is queued, the buyer is not mid-turn and no end is pending.
   * Otherwise the quiet timer starts again (a turn that ends restarts it too).
   */
  private canStandby(): boolean {
    return !this.ended && !this.pendingEnd && !!this.conn && !this.reconnecting && !this.waking && this.standbySince === null
      && this.openerDone && !this.agentTurn && !this.agentSpeaking && this.toolsRunning === 0 && this.queueDepth === 0 && !this.buyerTurn;
  }

  private tryStandby() {
    if (this.canStandby()) this.enterStandby();
    else this.startQuiet();
  }

  /** Closes the model (the paid part) and listens for the buyer on our side. No message is stored. */
  private enterStandby() {
    this.closeModel();
    this.clearQuiet();
    this.clearTimer("falseWake");
    this.currentWake = null;
    this.standbySince = this.clock.now();
    this.standbys++;
    this.quietSince ??= this.standbySince;
    // Standby and wakes leave no rows: the log says when they happened (a silent stretch in the record).
    this.log.info(voiceLine(this.sessionId, `standby: model disconnected after ${Math.round(this.limits.standbyAfterQuietMs / 1000)}s quiet`));
    this.vad.reset();
    this.preRoll.clear();
    this.setState("standby");
    this.armIdle();
  }

  /** Continuous standby with no speech ends the call; never while the order form is open (the call's limit applies). */
  private armIdle() {
    if (this.formOpen || this.standbySince === null) {
      this.clearTimer("idle");
      return;
    }
    const left = this.limits.standbyIdleEndMs - (this.clock.now() - (this.quietSince ?? this.standbySince));
    this.timer("idle", Math.max(0, left), () => {
      if (this.standbySince !== null) void this.stop("idle", undefined, "idle");
    });
  }

  /** Mic audio on standby: kept for the pre-roll, and a wake when the detector hears speech. */
  private listenOnStandby(bytes: Uint8Array) {
    this.preRoll.push(bytes);
    if (this.vad.push(bytes) !== "start") return;
    if (this.clock.now() - this.lastWakeAt < this.limits.minWakeGapMs) return;
    if (this.beginWake("speech")) void this.enqueue(async () => void (await this.connectAfterWake()));
  }

  /** Audio while the model reconnects on a wake: sent once it is ready (capped). */
  private holdWakeAudio(bytes: Uint8Array) {
    if (this.wakeAudioMs >= this.limits.wakeBufferMaxMs) return;
    this.wakeAudio.push(bytes);
    this.wakeAudioMs += pcmDurationMs(bytes.byteLength);
  }

  /** A tap on the call bar (`{t:'wake'}`). */
  private tapWake() {
    if (!this.beginWake("tap")) return;
    this.markHeard();
    void this.enqueue(async () => void (await this.connectAfterWake()));
  }

  /** Leaves standby (synchronously, so no audio is lost): the pre-roll becomes the start of the wake audio. */
  private beginWake(by: WakeEntry["by"]): boolean {
    if (this.ended || this.standbySince === null || this.waking) return false;
    const now = this.clock.now();
    this.standbySince = null;
    this.waking = true;
    this.clearTimer("idle");
    this.wakeAudio = by === "speech" ? this.preRoll.drain() : [];
    this.wakeAudioMs = this.wakeAudio.reduce((n, f) => n + pcmDurationMs(f.byteLength), 0);
    this.preRoll.clear();
    this.vad.reset();
    this.lastWakeAt = now;
    const entry: WakeEntry = { by, atMs: this.offsetMs(), readyMs: null, firstAudioMs: null, heard: by !== "speech" };
    this.log.info(voiceLine(this.sessionId, `wake by ${by}`));
    this.wakeLog.push(entry);
    this.currentWake = { at: now, entry };
    // The buyer is talking (or about to): the bar shows listening while the agent reconnects.
    this.setState("listening");
    return true;
  }

  /**
   * Reconnects the model after a wake, with fresh instructions and the recap; the held audio goes
   * first, then live audio flows as usual. One retry; else the call ends (connection_lost).
   */
  private async connectAfterWake(): Promise<boolean> {
    if (this.ended || !this.waking || !this.loaded) return false;
    let conn: RealtimeConnection | null = null;
    for (let attempt = 0; attempt < 2 && !conn && !this.ended; attempt++) {
      conn = (await this.openModel({ resumed: true, woke: true }, this.limits.wakeConnectMs, `wake ${attempt + 1}`))?.conn ?? null;
    }
    if (this.ended) {
      conn?.close();
      return false;
    }
    this.waking = false;
    if (!conn) {
      this.wakeAudio = [];
      this.fail("connection_lost", "connection_lost", "model_closed");
      return false;
    }
    this.modelUp(conn);
    const wake = this.currentWake;
    if (wake) wake.entry.readyMs = Math.max(0, Math.round(this.clock.now() - wake.at));
    const held = this.wakeAudio;
    this.wakeAudio = [];
    this.wakeAudioMs = 0;
    if (!this.muted) for (const f of held) conn.sendAudio(f);
    if (wake?.entry.by === "speech" && !wake.entry.heard) this.timer("falseWake", this.limits.falseWakeMs, () => this.falseWake());
    this.startQuiet();
    return true;
  }

  /** A speech wake that produced no words: count it, raise the detector after a few, and go back to standby when idle. */
  private falseWake() {
    this.falseWakes++;
    if (this.falseWakes % this.limits.falseWakesBeforeRaise === 0) this.vad.boost = Math.min(this.limits.maxThresholdBoost, this.vad.boost * 2);
    if (this.canStandby()) this.enterStandby();
  }

  /**
   * One model connection with fresh instructions and the call's recap, within `ms`; null on failure
   * or timeout (a late connection is closed at once).
   */
  private async openModel(opts: { resumed: boolean; woke?: boolean }, ms: number, what: string): Promise<{ conn: RealtimeConnection; openerPrompt: string } | null> {
    const { account, version, conv, lead, sales, steps } = this.loaded!;
    const gen = this.gen;
    const t0 = this.clock.now();
    let openerPrompt = "";
    let sent = `config=${this.safeConfig ? "safe" : "full"}`;
    let geminiLine: string | null = null;
    let leanLine: string | null = null;
    // The trace: the instructions this connection got (recorded once it is up).
    const traced: { sent: { instructions: string; lean: boolean } | null } = { sent: null };
    let timedOut = false;
    const timeout = new Promise<null>((resolve) => this.timer("reconnect", ms, () => { timedOut = true; resolve(null); }));
    const attempt = (async () => {
      const deal = await readDealState(this.db, account.id, conv.leadId);
      const ctx = this.withStageDefinitions(this.profile
        ? await this.profile.loadInstructions(this.db, { account, version, conv, lead, deal, now: new Date(this.clock.now()), sales, steps }, {
          // The language the call speaks now, as Current (Gemini takes no mid-call language note: it reads it here).
          // (Call wiring v2, B2: the whole call; the profile reads the whole conversation from the database.)
          ...(opts.resumed ? { recap: this.wiringV2() ? [...this.lines] : this.lines.slice(-RECAP_LINES) } : {}), ...opts, language: this.spokenLanguage, recorded: this.recorded, ...this.callModel(),
        })
        : await loadVoiceInstructions(this.db, { account, version: this.instructionVersion(version), conv, lead, deal, now: new Date(this.clock.now()) }, {
          ...(opts.resumed ? { recap: this.lines.slice(-RECAP_LINES), agentMessages: this.effectiveAgentMessages() } : {}), ...opts, language: this.spokenLanguage, recorded: this.recorded,
        }));
      openerPrompt = ctx.openerPrompt;
      this.leanFrom(ctx);
      // A lean call reconnects lean too: the lean instructions with the conversation so far (B2), never the long prompt.
      if (ctx.lean) leanLine = `${what}: lean instructions (V2) chars=${ctx.instructions.length}${ctx.instructions.includes(`\n${HISTORY_HEAD}`) ? " with the conversation so far" : ""}`;
      const cfg = this.sessionConfig(ctx.instructions, ctx);
      this.stageDelivered = stageKey(ctx.instructions);
      traced.sent = { instructions: cfg.instructions, lean: !!ctx.lean };
      sent = configSummary(cfg, this.turnLogFamily());
      geminiLine = this.turnLogFamily() === "gemini" && SEND_GEMINI_TURN_TAKING ? geminiTurnLine(cfg) : null;
      return this.model.connect(cfg, (e) => this.onModelEvent(e, gen));
    })().catch((e) => {
      this.lastError = clip(e instanceof Error ? e.message : e);
      return null;
    });
    const conn = await Promise.race([attempt, timeout]);
    this.clearTimer("reconnect");
    const took = Math.round(this.clock.now() - t0);
    if (!conn || timedOut || this.ended || gen !== this.gen) {
      void attempt.then((late) => late?.close());
      this.log.warn(voiceLine(this.sessionId, `${what} failed after ${took}ms (${sent}): ${timedOut ? "timed out" : this.ended ? "call ended" : clip(this.lastError) || "no connection"}`));
      return null;
    }
    this.log.info(voiceLine(this.sessionId, `${what} connected in ${took}ms${this.safeConfig ? " (proven session fields only)" : ""} ${sent}`));
    if (geminiLine) this.log.info(voiceLine(this.sessionId, geminiLine));
    if (leanLine) this.log.info(voiceLine(this.sessionId, leanLine));
    this.logVoiceSent();
    if (traced.sent) this.traceInstructions(traced.sent.instructions, traced.sent.lean);
    return { conn, openerPrompt };
  }

  private msSinceConnect(): number | null {
    return this.connAt === null ? null : Math.max(0, Math.round(this.clock.now() - this.connAt));
  }

  private toolCtx(callId: string, memo: TurnMemo): ToolContext {
    const { conv, version, account } = this.loaded!;
    return {
      db: this.db, accountId: account.id, conversationId: conv.id, leadId: conv.leadId, playbook: version.playbook, currency: account.currency,
      // The model's call id, scoped to this call: the idempotency key for writes.
      callId: `voice:${this.sessionId}:${callId}`, language: this.toolLanguage(), memo, agentMessages: this.effectiveAgentMessages(),
      // A lean call: the call's resolved sales settings, as a chat turn passes them (the next volume tier of create_quote
      // follows `volume_prices`). Other calls: the tools' defaults, as before.
      ...(this.asData() && this.leanSales() ? { salesSettings: this.loaded!.sales } : {}),
    };
  }

  /**
   * The language the tools write in on a call (quote cards, fixed texts): the language being spoken (owner, 23 Nov
   * 2026: an English call on a Hebrew lead got a Hebrew quote card), when the app has texts in it; else the
   * conversation's.
   */
  private toolLanguage(): string {
    return isLocale(this.spokenLanguage) ? this.spokenLanguage : this.loaded!.conv.language;
  }

  // -------------------------------------------------------------------------
  // Turns
  // -------------------------------------------------------------------------

  private async handleBuyerFinal(raw: string, typed: boolean, revises = false) {
    if (this.ended || !this.loaded) return;
    const { conv, account } = this.loaded;
    const masked = maskCardNumbers(raw.replace(/\s+/g, " ").trim().slice(0, 4000));
    if (!masked.text) return;
    // A buyer line (a typed one comes only here): the after-question guard stops.
    this.afterQReset(true);
    // A later transcript of the buyer's last spoken line of THIS call (the same utterance) updates its row: one row per
    // buyer turn. The provider says so (`revises`), or the text is that line grown (a running transcript) shortly after.
    const prev = this.lastBuyerLine;
    if (!typed && prev && (revises || (this.clock.now() - prev.at <= BUYER_LINE_REVISE_MS && grownFrom(masked.text, prev.text)))) {
      await this.reviseBuyerLine(prev, masked.text);
      return;
    }
    // Text output: a typed line is the buyer's turn now (its clock starts); one typed while our speaker speaks cuts it.
    if (typed && this.speaker) {
      this.rt.heardAt = this.clock.now();
      this.rt.toolRounds = 0;
      if (this.agentSpeaking) {
        if (this.rt.responseOpen) this.conn?.cancelResponse?.();
        this.cutSpeech("typed");
      }
    } else if (!typed && this.speaker && !this.rt.sawSpeechStopped && this.rt.heardAt === null) {
      // A model that reports no speech end (the scripted one): the buyer's final line starts the turn's clock.
      this.rt.heardAt = this.clock.now();
      this.rt.toolRounds = 0;
    }
    // Typed while the agent speaks: like a barge-in, the browser drops the queued agent audio.
    if (typed && this.agentSpeaking && !this.speaker) {
      if (this.agentTurn) this.agentTurn.interrupted = true;
      this.conn?.cancelResponse?.();
      this.send({ t: "flush" });
      this.outFlushed();
      this.outQ?.end("cut");
      this.recorder?.cut(this.offsetMs());
      this.agentSpeaking = false;
    }
    const turn = this.buyerTurn ?? { id: `b${++this.turnSeq}`, startMs: this.offsetMs() };
    // OpenAI: the transcription came after the answer started. That answer (started once the buyer began) stays open,
    // and agent lines already stored since the buyer began move after this one: the buyer's line comes first.
    const late = this.lateBuyerTranscript && !typed;
    const answering = late && !!this.agentTurn && this.agentTurn.startMs >= turn.startMs;
    // What the agent said before this buyer turn is stored first, so the thread keeps its order.
    if (!answering) await this.finalizeAgentTurn("buyer");
    this.buyerTurn = null;
    const buyerMessageId = randomUUID();
    this.buyerLinesStored++;
    await this.db.insert(messages).values({
      // Simulation room: the mic line is the person's ("human", with who started the call).
      id: buyerMessageId, accountId: account.id, conversationId: conv.id, actor: this.rolePlay?.micActor ?? "buyer", body: masked.text, language: lineLanguage(masked.text, conv.language),
      ...(this.rolePlay ? { actorUserId: this.loaded!.session.startedByUserId } : {}),
      voiceSessionId: this.sessionId, spokenAtMs: turn.startMs, typedInCall: typed, createdAt: await this.stamp(),
    });
    // A spoken line may still be revised (a later transcript of it); a typed one never is, and closes the last one.
    this.lastBuyerLine = typed ? null : { messageId: buyerMessageId, turnId: turn.id, text: masked.text, startMs: turn.startMs, at: this.clock.now() };
    this.trackSpokenLanguage(masked.text);
    const moved = late ? await this.moveAgentLinesAfterBuyer(turn.startMs) : 0;
    this.lines.splice(this.lines.length - moved, 0, { role: "buyer", text: masked.text });
    this.send({ t: "transcript", id: turn.id, role: "buyer", text: masked.text, final: true, atMs: turn.startMs, ...(typed ? { typed: true as const } : {}) });
    // The answer already started: its answer time was taken (or is unknown); a later turn must not reuse this one.
    if (!answering && !moved) this.buyerEndedAt = this.clock.now();
    // A lean test call: the buyer's price question counts from their own words, whatever tool the agent calls (the
    // server counts, never the model's memory). A new line drops a price question the model never got.
    this.pricePending = null;
    if (this.leanPriceOn() && looksLikePriceQuestion(masked.text)) await this.priceFromWords(this.buyerLinesStored, moved > 0 && !this.agentTurn);
    this.buyerActivity();
    if (typed) this.markHeard();
    if (!this.conn && this.standbySince === null) return;
    // A person took the conversation over during the call: the agent stops (the buyer's words are kept).
    const [now] = await this.db.select({ status: conversations.status, takenOverByUserId: conversations.takenOverByUserId }).from(conversations)
      .where(and(eq(conversations.id, conv.id), eq(conversations.accountId, account.id)));
    // A hand-off made on this call keeps the call going (the agent no longer sells); a person who takes it over ends it.
    if (now?.status === "human" && !this.pendingEnd && (now.takenOverByUserId || !this.handedOffHere)) {
      void this.stop(now.takenOverByUserId ? "take_over" : "handoff", undefined, "take_over");
      return;
    }
    // Typed on standby: the agent reconnects first, then gets the text.
    if (this.standbySince !== null) {
      if (!this.beginWake("typed") || !(await this.connectAfterWake())) return;
    }
    if (!this.conn) return;
    // Nothing answered this line yet: the quiet timer runs until the agent speaks (its audio stops it).
    this.startQuiet();
    // A spoken turn is already being answered by the model (the provider's own turn detection starts its response):
    // an injected instruction on top would be a second answer to the same turn. So the fixed replies below are
    // injected only for a typed line, which the model never hears; on a spoken one the model answers by its rules
    // (the voice block's card and opt-out lines; the record_opt_out result gives the exact reply). Every engine (a
    // profile too since 26 Nov 2026: Classic asked for the English reply on any line, a second answer on a spoken one).
    // Simulation room: the seller's opt-out and card replies never run on a practice call (masking stays).
    if (!this.rolePlay && isSpokenOptOut(masked.text)) {
      await this.codeOptOut(masked.text, typed);
    } else if (masked.found && !typed) {
      this.log.info(voiceLine(this.sessionId, "note skipped: card number on a spoken turn (the model answers it)"));
    } else if (masked.found && !this.rolePlay) {
      // Card details never belong in a call: the fixed security reply, as in chat.
      this.noteSent("card number", true);
      this.traceGuard("fixed_reply.card_number");
      // (Call wiring v2, B3: the same fixed reply, worded for a call.)
      const reply = this.profile && this.wiringV2() ? CALL_CARD_REPLY[this.spokenLanguage] ?? CALL_CARD_REPLY.en : CARD_REPLY[this.spokenLanguage] ?? CARD_REPLY.en;
      const conn = this.conn;
      this.outNote("card number", () => conn.requestResponse(`The buyer started reading out a card number. Stop them politely and say exactly this and nothing else: "${reply}"`));
    } else if (typed) {
      this.noteSent("typed line", schemaFamilyOf(this.model.modelId) !== "gemini");
      this.conn.sendText(masked.text);
    }
  }

  /**
   * A later transcript of the buyer's last spoken line (this call's own row): the row, the recap line and the
   * browser's line are updated in place; no new row and no new answer (the model already has the audio). The same
   * text: nothing to do.
   */
  private async reviseBuyerLine(prev: NonNullable<VoiceEngine["lastBuyerLine"]>, text: string) {
    this.buyerTurn = null;
    this.buyerActivity();
    this.markHeard();
    if (text === prev.text) return;
    const { conv, account } = this.loaded!;
    await this.db.update(messages).set({ body: text, language: lineLanguage(text, conv.language) })
      .where(and(eq(messages.id, prev.messageId), eq(messages.accountId, account.id), eq(messages.voiceSessionId, this.sessionId)));
    const i = this.lines.findLastIndex((l) => l.role === "buyer" && l.text === prev.text);
    if (i >= 0) this.lines[i] = { role: "buyer", text };
    this.lastBuyerLine = { ...prev, text };
    this.log.info(voiceLine(this.sessionId, "buyer line revised: a later transcript of the same line updated its row"));
    this.trackSpokenLanguage(text);
    this.send({ t: "transcript", id: prev.turnId, role: "buyer", text, final: true, atMs: prev.startMs });
    // An opt-out said in the rest of the line counts as if it came whole (spoken: the model answers it).
    // Simulation room: not on a practice call.
    if (!this.rolePlay && isSpokenOptOut(text)) await this.codeOptOut(text, false);
    // ...and a price question in the rest of the line counts for that line (once, however often it is revised).
    if (this.leanPriceOn() && !this.pricePending && looksLikePriceQuestion(text)) await this.priceFromWords(this.buyerLinesStored, false);
  }

  /**
   * Agent lines of this call stored after the buyer began the turn just stored (OpenAI's late transcription):
   * they get new times after it, in their order, so the thread reads buyer line, then the answer. Returns how many.
   */
  private async moveAgentLinesAfterBuyer(buyerStartMs: number): Promise<number> {
    const { account, conv } = this.loaded!;
    const rows = await this.db.select({ id: messages.id, spokenAtMs: messages.spokenAtMs }).from(messages)
      // Simulation room: the model's lines are the AI buyer's on a practice call.
      .where(and(eq(messages.accountId, account.id), eq(messages.conversationId, conv.id), eq(messages.voiceSessionId, this.sessionId), eq(messages.actor, this.rolePlay?.modelActor ?? "agent")))
      .orderBy(asc(messages.createdAt));
    // Only the trailing run: agent lines stored after the buyer's turn began, with no buyer line between.
    const after = rows.filter((r) => r.spokenAtMs !== null && r.spokenAtMs >= buyerStartMs);
    for (const r of after) await this.db.update(messages).set({ createdAt: await this.stamp() }).where(and(eq(messages.id, r.id), eq(messages.accountId, account.id)));
    return Math.min(after.length, this.lines.length);
  }

  /** The buyer opted out in words the code recognises: the same effect as the record_opt_out tool. */
  private async codeOptOut(said: string, typed: boolean, reply: string = OPT_OUT_REPLY[this.spokenLanguage] ?? OPT_OUT_REPLY.en) {
    if (this.optedOut) return;
    const turn = this.ensureAgentTurn();
    const r = await this.runRecorded(turn, `optout-${this.turnSeq}`, "record_opt_out", { reason: said.slice(0, 200) });
    if (r.outcome !== "ok") return;
    this.optOutRun = r;
    this.afterOptOut();
    if (!typed) {
      this.log.info(voiceLine(this.sessionId, "note skipped: opt-out on a spoken turn (the model answers it)"));
      return;
    }
    this.noteSent("opt-out reply", true);
    this.traceGuard("fixed_reply.opt_out");
    const conn = this.conn;
    this.outNote("opt-out reply", () => conn?.requestResponse(`The buyer asked not to be contacted again and is now opted out. Say exactly this and nothing else: "${reply}"`));
  }

  private afterOptOut() {
    this.optedOut = true;
    this.endSoon("opt_out");
  }

  /** The call ends once the agent finishes its sentence, at most endGraceMs from now. */
  private endSoon(reason: VoiceEndReason, graceMs = this.limits.endGraceMs) {
    this.pendingEnd = reason;
    this.clearQuiet();
    this.timer("grace", graceMs, () => {
      // Text output: our speaker paces its audio (about a second ahead), so stopping now would cut the goodbye. The
      // call ends when the speech has played out (afterSpeech), at most one more grace period from now.
      if (this.player?.active) {
        this.trace("end waits for the speech to play out");
        this.timer("grace", this.limits.endGraceMs, () => void this.stop(reason));
        return;
      }
      void this.stop(reason);
    });
  }

  /**
   * update_deal_state on a call: updates that LOWER a number the buyer stated (provenance buyer) are taken out of the
   * call (the rest runs) unless the buyer's last line says that number. 23 Nov 2026: "Yeah, I guess so. I need a
   * solution." turned two sites into one. Returns what was kept (field label and the buyer's value).
   */
  private async holdLoweredNumbers(args: unknown): Promise<{ key: string; label: string; value: string }[]> {
    if (!this.loaded || !args || typeof args !== "object" || !Array.isArray((args as { updates?: unknown }).updates)) return [];
    const a = args as { updates: unknown[] };
    const deal = await readDealState(this.db, this.loaded.account.id, this.loaded.conv.leadId);
    const fields = (deal?.fields ?? {}) as Record<string, { value?: string; provenance?: string } | undefined>;
    const buyerLine = this.lines.findLast((l) => l.role === "buyer")?.text ?? "";
    const kept: { key: string; label: string; value: string }[] = [];
    a.updates = a.updates.filter((u) => {
      const key = u && typeof u === "object" ? String((u as { key?: unknown }).key ?? "") : "";
      const next = Number(String((u as { value?: unknown })?.value ?? "").trim());
      const was = fields[key];
      const before = Number(String(was?.value ?? "").trim());
      if (!key || !was || was.provenance !== "buyer" || !Number.isFinite(next) || !Number.isFinite(before) || next >= before) return true;
      if (lineSaysNumber(buyerLine, next)) return true;
      const label = this.loaded!.version.playbook.fields.find((f) => f.key === key)?.label ?? key;
      kept.push({ key, label, value: String(was.value) });
      return false;
    });
    return kept;
  }

  /**
   * A create_quote that covers FEWER sites than the buyer stated (deal state, provenance buyer) or fewer units of an
   * item than the buyer's latest quote: the new numbers (to find in the lines) and the smaller set in words. Null when
   * it is not smaller (or there is nothing to compare with).
   */
  private async smallerQuote(args: unknown): Promise<{ numbers: number[]; what: string } | null> {
    if (!this.loaded || !args || typeof args !== "object") return null;
    const { account, conv } = this.loaded;
    const a = args as { lines?: unknown; sites?: unknown };
    const sites = typeof a.sites === "number" && Number.isInteger(a.sites) && a.sites > 0 ? a.sites : null;
    let statedSites: number | null = null;
    if (sites !== null) {
      const deal = await readDealState(this.db, account.id, conv.leadId);
      const stated = (deal?.fields as Record<string, { value?: string; provenance?: string } | undefined> | undefined)?.sites;
      const before = Number(String(stated?.value ?? "").trim());
      if (stated?.provenance === "buyer" && Number.isFinite(before)) statedSites = before;
    }
    const asked = (Array.isArray(a.lines) ? a.lines : []).map((l) => ({ sku: String((l as { sku?: unknown })?.sku ?? ""), qty: Number((l as { qty?: unknown })?.qty) }));
    let latest: { sku: string; name: string; qty: number; recurring: boolean }[] = [];
    if (asked.length) {
      // The latest quote, whatever its status (held, declined or cancelled included): compared by its quantities.
      const [q] = await this.db.select({ id: quotes.id, version: quotes.currentVersion }).from(quotes)
        .where(and(eq(quotes.accountId, account.id), eq(quotes.leadId, conv.leadId))).orderBy(desc(quotes.createdAt), desc(quotes.number)).limit(1);
      const [v] = q ? await this.db.select({ id: quoteVersions.id }).from(quoteVersions)
        .where(and(eq(quoteVersions.accountId, account.id), eq(quoteVersions.quoteId, q.id), eq(quoteVersions.version, q.version))) : [];
      const rows = v ? await this.db.select({ sku: quoteLines.sku, name: quoteLines.name, qty: quoteLines.qty, chargeType: quoteLines.chargeType }).from(quoteLines)
        .where(and(eq(quoteLines.accountId, account.id), eq(quoteLines.quoteVersionId, v.id))) : [];
      latest = rows.map((r) => ({ sku: r.sku, name: r.name, qty: r.qty, recurring: r.chargeType !== "one_time" }));
    }
    return smallerQuoteParts({ sites, statedSites, asked, latest });
  }

  /**
   * The quote-quantities guard (every call): the first create_quote line whose quantity the buyer never gave
   * (lib/voice/quote-quantities.ts), with the item's name as the agent says it; null `refused` when every one is
   * grounded. Reads the conversation's buyer lines (the chat's and this call's stored ones) and the saved sites.
   */
  private async quoteQuantities(args: unknown): Promise<{ refused: { sku: string; qty: number } | null; item: string }> {
    const { account } = this.loaded!;
    const raw = args && typeof args === "object" ? (args as { lines?: unknown }).lines : null;
    const lines = (Array.isArray(raw) ? raw : []).map((l) => ({ sku: String((l as { sku?: unknown })?.sku ?? ""), qty: Number((l as { qty?: unknown })?.qty) }));
    const { buyerLines, sites, tied } = await this.quantityContext();
    const refused = ungroundedQuoteLine({
      lines, buyerLines, callLines: this.lines, sites, refusedAt: this.qtyRefusedAt, perSiteSkus: tied.perSite, onceSkus: tied.once, siteFallback: !this.wiringV2(),
    });
    if (!refused) return { refused: null, item: "" };
    this.qtyRefusedAt = this.lines.length;
    const [item] = await this.db.select({ name: catalogItems.name, plainName: catalogItems.plainName }).from(catalogItems)
      .where(and(eq(catalogItems.accountId, account.id), eq(catalogItems.sku, refused.sku))).limit(1);
    return { refused, item: item?.plainName?.trim() || item?.name || refused.sku };
  }

  /**
   * What the quote-quantities checks read: the conversation's buyer lines (the chat's and this call's stored ones, each
   * with the agent line before it), the saved sites, the items the catalog ties to sites or adds once, and the
   * published catalog's items by name as the agent says them.
   */
  private async quantityContext() {
    const { account, conv } = this.loaded!;
    const [deal, stored, catalog] = await Promise.all([
      readDealState(this.db, account.id, conv.leadId),
      this.db.select({ body: messages.body, actor: messages.actor }).from(messages)
        .where(and(eq(messages.accountId, account.id), eq(messages.conversationId, conv.id), inArray(messages.actor, ["buyer", "agent"])))
        .orderBy(asc(messages.createdAt)),
      publishedCatalog(this.db, account.id),
    ]);
    const siteValue = Number(String((deal?.fields as Record<string, { value?: string } | undefined> | undefined)?.sites?.value ?? "").trim());
    const sites = Number.isInteger(siteValue) && siteValue > 0 ? siteValue : null;
    // Each buyer line with the agent line right before it (a bare "two" answering "How many sites?" is a site count).
    const withAfter = (rows: readonly { role: string; text: string }[]): BuyerLine[] =>
      rows.flatMap((l, i) => (l.role === "buyer" ? [{ text: l.text, after: i > 0 && rows[i - 1].role === "agent" ? rows[i - 1].text : null }] : []));
    const buyerLines = [...withAfter(stored.map((m) => ({ role: m.actor, text: m.body ?? "" }))), ...withAfter(this.lines)];
    // The items the catalog ties to sites (one per site) or adds once: its own rules, no SKU named in code.
    const tied = siteTiedSkus(catalog?.rules ?? [], catalog?.autoAdd ?? []);
    const names = new Map((catalog?.items ?? []).map((i) => [i.sku, i.plainName?.trim() || i.name]));
    return { buyerLines, sites, tied, catalog, names };
  }

  /**
   * Whether the quote create_quote held on this call still waits for the team's approval. Once the team approved
   * (or declined) it, the hold is lifted and the tool decides (it refuses a quote that is not ready).
   */
  private async quoteStillHeld(): Promise<boolean> {
    if (!this.heldQuote) return false;
    if (!this.heldQuote.id || !this.loaded) return true;
    const [q] = await this.db.select({ status: quotes.status }).from(quotes)
      .where(and(eq(quotes.accountId, this.loaded.account.id), eq(quotes.id, this.heldQuote.id)));
    if (q && q.status !== "awaiting_approval") {
      this.heldQuote = null;
      return false;
    }
    return true;
  }

  /** A tool call the engine refuses on a call without running it, recorded like any other (the steps view shows it). */
  private async refuseRecorded(turn: AgentTurn, callId: string, name: string, args: unknown, why: { rule: string } & Record<string, unknown>): Promise<ToolResult> {
    await this.stamp();
    // A guard's refusal: its rule and its message (results as data on a test call: its labelled facts instead).
    const r: ToolResult = { outcome: "refused", rule: why.rule, result: { ok: false, ...why } };
    turn.tools.push({ name, input: args, r });
    return r;
  }

  private async runRecorded(turn: AgentTurn, callId: string, name: string, args: unknown): Promise<ToolResult> {
    let r: ToolResult;
    await this.stamp(); // rows the tool writes come after everything stored so far
    if (!VOICE_TOOL_NAMES.has(name)) {
      r = { outcome: "failed", result: { ok: false, error: `Unknown tool ${name}` } };
    } else if (name === "end_call") {
      // Voice-only: nothing to run; handleTool ends the call after the goodbye.
      r = { outcome: "ok", result: { ok: true } };
    } else if (name === "order_form_status") {
      // Voice-only: the form tab's last report (fixed step names, never values).
      r = { outcome: "ok", result: { ok: true, ...orderFormStatus(this.formLast) } };
    } else if (name === "switch_language") {
      // Voice-only, test calls (L): the call's language, on purpose. Not offered on other calls: an unknown tool there.
      r = this.callLanguages ? this.switchLanguage(args) : { outcome: "failed", result: { ok: false, error: `Unknown tool ${name}` } };
    } else {
      try {
        r = await runTool(name, args, this.toolCtx(callId, turn.memo));
      } catch (e) {
        (this.log.error ?? this.log.warn).call(this.log, voiceLine(this.sessionId, `tool ${name} failed: ${errorSummary(e)}`));
        r = { outcome: "failed", result: { ok: false, error: TOOL_FAILED_ERROR } };
      }
    }
    turn.tools.push({ name, input: args, r });
    // The buyer's request for a person is answered once the team has the conversation (or a call with them is booked).
    if (r.outcome === "ok" && (name === "hand_off_to_human" || (name === "request_callback" && r.result.booked === true))) this.personCoveredAt = this.lines.length;
    return r;
  }

  /**
   * Test calls: the buyer asked for a person on this call (in their own words, ASKS_FOR_PERSON, or as the card records
   * it, asks_for_person) and nothing handed the conversation to the team after that request: at the end of the call
   * (end_call, the buyer hanging up, a dropped socket) the engine runs hand_off_to_human itself, once, through the
   * recorded-tool path (the test lab's steps and the team see it), with a short factual brief. Live Gemini, 1 Dec 2026:
   * "someone from our team will be in touch", then end_call, and no hand-off.
   */
  private async handOffPromised() {
    if (this.autoHandOffDone || !this.loaded || this.rolePlay || this.optedOut || !this.testCallFixes()) return;
    const byWords = this.lines.findLastIndex((l) => l.role === "buyer" && ASKS_FOR_PERSON.test(l.text));
    const asked = Math.max(byWords, this.personAskedAt);
    if (asked < 0 || this.personCoveredAt > asked) return;
    this.autoHandOffDone = true;
    // Already with the team (a person took the call over, or an earlier hand-off): nothing to hand.
    const [conv] = await this.db.select({ status: conversations.status }).from(conversations)
      .where(and(eq(conversations.id, this.loaded.conv.id), eq(conversations.accountId, this.loaded.account.id)));
    if (conv?.status === "human") return;
    const words = this.lines[byWords >= 0 ? byWords : asked]?.text ?? "";
    const stage = await this.stageTitleNow().catch(() => null);
    const args = {
      reason: "The buyer asked for a person on the call; the call ended without a hand-off",
      summary: `The buyer asked: "${clip(words, 200)}".${stage ? ` Deal stage: ${stage}.` : ""} Handed off by the app when the call ended.`,
      suggested_reply: "",
    };
    const callId = `auto_handoff_${this.sessionId}`;
    const turn = this.ensureAgentTurn();
    const r = await this.runRecorded(turn, callId, "hand_off_to_human", args);
    if (r.outcome === "ok") this.handedOffHere = true;
    this.log.info(voiceLine(this.sessionId, `tool hand_off_to_human ${r.outcome}: run by the app at the end of the call (the buyer asked for a person)`));
    this.send({ t: "tool", id: callId, name: "hand_off_to_human", label: toolLabel("hand_off_to_human"), status: r.outcome });
  }

  /** The lean call's parts from its instructions (VoiceCallContext): on every connection, as the instructions are. */
  private leanFrom(ctx: VoiceCallContext) {
    this.leanCall = !!ctx.lean;
    this.toolOverrides = ctx.toolOverrides ?? null;
  }

  /**
   * A lean test call's price question (update_deal_state with price_asked true, or the buyer's own words): counted once
   * per buyer line (`line`: the buyer line's number); null once there is a quote (its prices come from it). What the
   * quote still needs: the deal-state fields it needs (the save's result, else the stage now) and the quantities not
   * given yet; with something missing, from the question the call's `unit_prices_when` opens them on (the default: the
   * second), the unit prices before VAT from the market's price list.
   */
  private async priceQuestion(line: number, from: { result: Record<string, unknown> } | "words") {
    const { account, lead, sales } = this.loaded!;
    if (await this.hasQuote()) return null;
    const asks = this.priceAsks.ask(line);
    const missing = await this.quoteMissing(from === "words" ? null : from.result);
    const pricing = asks >= unitPricesFromAsk(sales.unit_prices_when) && missing.length ? await pricingContext(this.db, account.id, lead.marketId) : null;
    // volume_prices: which volume tiers come with the unit prices (always: every one; the default: only relevant ones).
    const volume = pricing?.catalog && pricing.priceList && sales.volume_prices !== "always" ? await this.volumeContext(pricing) : undefined;
    const language = this.spokenLanguage === "he" ? "he" : "en";
    const q = priceQuestionResult(
      asks, missing,
      () => (pricing?.catalog && pricing.priceList ? unitPricesBeforeVat(pricing.catalog.items, pricing.priceList.entries, pricing.priceList.list, language, sales, volume) : null),
      sales.unit_prices_when,
    );
    const what = q.facts.unit_prices ? "unit prices" : q.facts.missing ? `ask for ${q.facts.missing.length} missing` : "quote now";
    this.log.info(voiceLine(this.sessionId, from === "words" ? `price question by the buyer's words (#${asks}): ${what}` : `price question #${asks}: ${what}`));
    return q;
  }

  /**
   * What decides which volume tiers a call's unit prices give (the `volume_prices` setting, plan step 5): the buyer's
   * quantity of each item from the deal state first (a field that counts the item, one whose name shares a word with
   * the item's name or unit, or the site count for the one product charged per site; lib/leads/deal-estimate.ts
   * dealItemCounts),
   * else the largest quantity the buyer named in the conversation (the chat's and this call's buyer lines, as chat
   * reads it: lib/sales-core volumeAskOf); and from the same lines whether the buyer asked about volume
   * prices or for a better price or a discount.
   */
  private async volumeContext(pricing: PricingContext): Promise<VolumeContext> {
    const { account, conv, version } = this.loaded!;
    const [deal, stored] = await Promise.all([
      readDealState(this.db, account.id, conv.leadId),
      this.db.select({ body: messages.body }).from(messages)
        .where(and(eq(messages.accountId, account.id), eq(messages.conversationId, conv.id), eq(messages.actor, "buyer")))
        .orderBy(asc(messages.createdAt)),
    ]);
    const catalog = pricing.catalog!;
    const { counts } = dealItemCounts({
      fields: version.playbook.fields ?? [], values: deal?.fields ?? {}, items: catalog.items, autoAdd: catalogAutoAdd(catalog),
      sold: new Set((pricing.priceList?.entries ?? []).map((e) => e.sku)),
    });
    const said = volumeAskOf([...stored.map((m) => m.body ?? ""), ...this.lines.filter((l) => l.role === "buyer").map((l) => l.text)]);
    return { qty: (sku) => counts.get(sku) ?? said.quantity, asked: said.asked, betterPrice: !!said.betterPrice };
  }

  /**
   * What a quote still needs: the deal-state fields (a save's still_needed_before_quote; null: the stage now) and the
   * quantities the buyer has not given yet ("how many …").
   */
  private async quoteMissing(saved: Record<string, unknown> | null): Promise<string[]> {
    const fields = saved === null
      ? await this.stillNeededNow()
      : Array.isArray(saved.still_needed_before_quote) ? saved.still_needed_before_quote.map(String) : [];
    const needs = await this.quoteNeeds().catch(() => null);
    return [...fields, ...(needs?.notGiven ?? []).map((item) => `how many ${item}`)];
  }

  /**
   * A lean test call (live Gemini, 4 Dec 2026: check_fit, create_quote refused for a missing before-quote field, then
   * the save that gave it, each on its own; the agent then asked "Does that sound right?"): a save that leaves nothing
   * missing for a quote the buyer is waiting for points to create_quote. Waiting: create_quote was refused for
   * before-quote fields in this buyer turn (PRICE_NEXT.quoteAgain), or the buyer asked the price (the server's count:
   * the same next action as a price question with nothing missing). Null: something is still missing, a quote exists,
   * or nobody is waiting for one.
   */
  private async quoteNowNext(saved: Record<string, unknown>): Promise<string | null> {
    const refused = this.quoteFieldsRefusedLine === this.priceLineNow();
    if (!refused && this.priceAsks.count < 1) return null;
    if ((await this.quoteMissing(saved)).length || (await this.hasQuote())) return null;
    return refused ? PRICE_NEXT.quoteAgain : priceQuestionResult(this.priceAsks.count, [], () => null, this.loaded!.sales.unit_prices_when).next;
  }

  /** The buyer has a quote in this conversation (not replaced, cancelled or a draft): its prices are the quote's. */
  private async hasQuote(): Promise<boolean> {
    const { account, conv } = this.loaded!;
    const [quote] = await this.db.select({ id: quotes.id }).from(quotes)
      .where(and(eq(quotes.accountId, account.id), eq(quotes.leadId, conv.leadId), notInArray(quotes.status, ["replaced", "cancelled", "draft"]))).limit(1);
    return !!quote;
  }

  /** The deal-state fields a quote still needs now, as update_deal_state's result gives them (still_needed_before_quote). */
  private async stillNeededNow(): Promise<string[]> {
    const { account, conv, version } = this.loaded!;
    const [facts, deal] = await Promise.all([loadStageFacts(this.db, account.id, conv.leadId), readDealState(this.db, account.id, conv.leadId)]);
    return deriveStage({ ...facts, playbook: version.playbook, fields: deal?.fields ?? null, objections: deal?.objections ?? null, agentMessages: this.effectiveAgentMessages() }).missingForQuote;
  }

  /** The price rules on the server from the buyer's words: lean calls (test calls; buyer calls with LEAN_BUYER_CALLS) on a profile with call wiring v2 only. */
  private leanPriceOn(): boolean {
    return this.leanCall && !this.rolePlay && !!this.profile && this.wiringV2() && this.leanSales();
  }

  /**
   * The buyer line a price save answers: the last stored buyer line, or the one still being transcribed when the
   * provider's transcript comes after the answer (OpenAI), so a save and the line's own words count once.
   */
  private priceLineNow(): number {
    return this.buyerLinesStored + (this.lateBuyerTranscript && this.buyerTurn !== null ? 1 : 0);
  }

  /**
   * A buyer line that asks the price, in their own words (lean test calls): counted by the server, and what it opens
   * waits for the model (pricePending). The agent's own save for this line already answered it: nothing more.
   * `replied`: the agent's answer to this line already ended (a late transcript): the quiet note goes now.
   */
  private async priceFromWords(line: number, replied: boolean) {
    if (this.priceSavedLine === line) return;
    const q = await this.priceQuestion(line, "words").catch((e) => {
      this.log.warn(voiceLine(this.sessionId, `price question by the buyer's words not counted: ${errorSummary(e)}`));
      return null;
    });
    if (!q || this.priceSavedLine === line) return;
    this.pricePending = { line, ...q };
    if (replied) this.priceNote();
  }

  /**
   * The agent's turn ended with no tool result to carry the buyer's price question: one quiet note with its facts (not
   * answered aloud as a note; facts for the reply). Never mid-call on Gemini (notesMidCall): it waits for a tool result.
   */
  private priceNote() {
    const p = this.pricePending;
    if (!p || !this.conn?.sendNote || this.reconnecting || this.waking || this.standbySince !== null) return;
    if (!this.notesMidCall()) {
      this.log.info(voiceLine(this.sessionId, "price question by the buyer's words: no note mid-call on Gemini (waits for a tool result)"));
      return;
    }
    this.pricePending = null;
    this.noteSent("price question");
    this.conn.sendNote(priceQuestionNote(p.facts, p.next));
    this.log.info(voiceLine(this.sessionId, `price question by the buyer's words (#${p.facts.asks}): sent in a note`));
    this.traceGuard("price_question.note", p.facts.asks);
  }

  /** The deal's stage now, by its title ("5 Order form"), as update_deal_state derives it. */
  private async stageTitleNow(): Promise<string> {
    const { account, conv, version } = this.loaded!;
    const [facts, deal] = await Promise.all([loadStageFacts(this.db, account.id, conv.leadId), readDealState(this.db, account.id, conv.leadId)]);
    const st = deriveStage({ ...facts, playbook: version.playbook, fields: deal?.fields ?? null, objections: deal?.objections ?? null, agentMessages: this.effectiveAgentMessages() });
    // The step it is in (StageResult.step), labelled from the call's steps.
    return stepLabelOf(this.steps, st.step);
  }

  private async handleTool(callId: string, name: string, args: unknown) {
    if (this.ended || !this.loaded) return;
    // The contract (test calls): one opt-out per call. A later record_opt_out (two in one batch: live Gemini, 3 Dec
    // 2026) is answered with the first one's result and not run again (no second step, no second record).
    if (name === "record_opt_out" && this.optOutAnswer && this.contractOn()) {
      this.answerOptOutAgain(callId, name, this.optOutAnswer);
      return;
    }
    this.toolsRunning++;
    try {
      await this.runToolForModel(callId, name, args);
    } finally {
      this.toolsRunning--;
    }
  }

  /**
   * Tool arguments as the tool takes them, where a realtime model (not strict about the schema) gets them wrong:
   * - update_deal_state: `recommendation_confirmed` / `price_asked` sent as deal-state fields in `updates` (the
   *   22 Nov 2026 call: refused twice as "Unknown deal-state fields") become the top-level booleans they are;
   * - send_order_form: a quote given by its internal id (a uuid from create_quote's result), or a number this
   *   buyer has no quote for, becomes the buyer's current quote (its label: "Q-1001", a test quote "T-1").
   */
  private async voiceToolArgs(name: string, args: unknown): Promise<unknown> {
    if (!args || typeof args !== "object" || Array.isArray(args)) return args;
    const a = { ...(args as Record<string, unknown>) };
    if (name === "update_deal_state" && Array.isArray(a.updates)) {
      const facts: Record<string, string> = { recommendation_confirmed: "recommendation_confirmed", _recommendation_confirmed: "recommendation_confirmed", price_asked: "price_asked", _price_asked: "price_asked" };
      const keep: unknown[] = [];
      for (const u of a.updates) {
        const key = u && typeof u === "object" ? String((u as { key?: unknown }).key ?? "").trim() : "";
        const fact = facts[key];
        if (!fact) {
          keep.push(u);
          continue;
        }
        const v = String((u as { value?: unknown }).value ?? "").trim().toLowerCase();
        if (typeof a[fact] !== "boolean" && /^(true|false|yes|no)$/.test(v)) a[fact] = v === "true" || v === "yes";
      }
      a.updates = keep;
    }
    // N1: a realtime model may send time as "null" or "" instead of null (no time named: only the booking card).
    if (name === "request_callback" && typeof a.time === "string" && /^\s*(null|none|undefined)?\s*$/i.test(a.time)) a.time = null;
    // Test calls: an objection's step 0 (live Gemini, 1 Dec 2026: "Invalid objection", a wasted turn) is no step (null).
    if (name === "update_deal_state" && this.testCallFixes() && a.objection && typeof a.objection === "object" && !Array.isArray(a.objection)) {
      const o = a.objection as Record<string, unknown>;
      if (o.step === 0 || (typeof o.step === "string" && /^\s*0\s*$/.test(o.step))) a.objection = { ...o, step: null };
    }
    if (name === "send_order_form" && this.loaded) {
      const { account, conv } = this.loaded;
      const given = String(a.quote ?? "").trim();
      // The quote the model named, resolved within this lead as the tool resolves it ("T-1 v1", "Q-1001", a bare
      // number, an id); a name this lead has no quote for (or an id) becomes the lead's current quote, by its label.
      const named = given ? await leadQuoteByRef({ db: this.db, accountId: account.id, leadId: conv.leadId }, given) : null;
      if (named) {
        if (named.id === given.toLowerCase()) a.quote = quoteNumberLabel(named.number, named.isTest);
      } else {
        const [latest] = await this.db.select({ number: quotes.number, isTest: quotes.isTest }).from(quotes)
          .where(and(eq(quotes.accountId, account.id), eq(quotes.leadId, conv.leadId))).orderBy(desc(quotes.createdAt), desc(quotes.number)).limit(1);
        if (latest) a.quote = quoteNumberLabel(latest.number, latest.isTest);
      }
    }
    return a;
  }

  private async runToolForModel(callId: string, name: string, rawArgs: unknown) {
    const turn = this.ensureAgentTurn();
    const label = toolLabel(name);
    this.setState("checking");
    this.send({ t: "tool", id: callId, name, label, status: "running" });
    // Every engine (a profile too since 26 Nov 2026: Classic passed the model's arguments as they came).
    const args = await this.voiceToolArgs(name, rawArgs).catch(() => rawArgs);
    if (name === "check_fit" || name === "create_quote" || name === "check_offer") this.noteQuoteLines(args);
    const v2 = this.wiringV2();
    // Results as data (owner, 1 Dec 2026): a test call's results carry facts and short labels, no sentence to repeat.
    const data = this.asData();
    // B3 (b), W1: a new create_quote replaces the framing of an earlier one (a held or refused quote has none).
    if (name === "create_quote") {
      this.quoteFraming = null;
      this.audioFraming = null;
      this.clearTimer("framing");
      this.heldCorrection = null;
      this.clearTimer("correction");
    }
    const lang = this.spokenLanguage === "he" ? "he" : "en";
    const t0 = this.clock.now();
    // The order form on a call goes only after the buyer agreed to it (or asked for it): see orderFormAgreed.
    // A number the buyer stated (sites, quantities) is not lowered unless their last line says the new number.
    const kept = name === "update_deal_state" ? await this.holdLoweredNumbers(args).catch(() => []) : [];
    // The order form never goes for a quote waiting for the team's approval, even after the buyer's yes.
    const quoteHeld = name === "send_order_form" ? await this.quoteStillHeld().catch(() => true) : false;
    const formGate = name === "send_order_form" && !quoteHeld ? orderFormAgreed(this.lines) : "yes";
    // A line the app adds to a quote (installation, setup) comes off only when the buyer asked: see removalAsked.
    const removing = name === "create_quote" ? removedAutoAdded(args) : [];
    const removeGate = removing.length ? removalAsked(this.lines) : "yes";
    // A quote for fewer units or sites than before goes only when the buyer asked for it (or said yes to the offer).
    const smaller = name === "create_quote" && removeGate !== "no" ? await this.smallerQuote(args).catch(() => null) : null;
    const smallerGate = smaller ? smallerQuoteAgreed(this.lines, (line) => smaller.numbers.some((n) => lineSaysNumber(line, n))) : "yes";
    // Every call (buyer calls: QUOTE_QUANTITY_GUARD_FOR_BUYER_CALLS, on since 26 Nov): a quote only with quantities the buyer gave
    // (lib/voice/quote-quantities.ts), checked last, before the tool runs: one log line per decision.
    const qtyCheck = name === "create_quote" && removeGate !== "no" && smallerGate !== "no" && quoteQuantityGuardOn(this.loaded!.session.isTest)
      ? await this.quoteQuantities(args).catch(() => null) : null;
    const qtyRefused = qtyCheck?.refused ?? null;
    if (qtyCheck) this.log.info(voiceLine(this.sessionId, quantityLogLine(qtyRefused)));
    if (qtyRefused) this.traceGuard("quote.quantity_not_given");
    // The result contract pilot (test calls, RESULT_CONTRACT_PILOT): while an open objection on a default card has its
    // concessions closed, request_callback and schedule_follow_up do not run (any model: the same tool-side check on
    // Gemini and GPT-Realtime), unless one of the buyer's last lines asked for a call or a time to come back.
    const contractOn = this.contractOn();
    const gate = contractOn && GATED_TOOLS.includes(name) ? await this.contractGate().catch(() => null) : null;
    const gateAsked = gate ? buyerAskedForCallOrTime(this.lines) : false;
    const contractBlock = gate && !gateAsked ? gate : null;
    // The contract: the buyer's opt-out the app already recorded from their words is the model's record_opt_out too
    // (its result as the model gets it, built from that run; no second step or record).
    const optOutDone = contractOn && name === "record_opt_out" && this.optOutRun ? this.optOutRun : null;
    if (gate && gateAsked) this.log.info(voiceLine(this.sessionId, `contract: ${name} runs: the buyer asked for it`));
    const r = quoteHeld
      ? await this.refuseRecorded(turn, callId, name, args, data ? { rule: HELD_FORM_RULE, ...HELD_FORM_DATA } : { rule: HELD_FORM_RULE, message: HELD_FORM_MESSAGE })
      : formGate === "no"
        ? await this.refuseRecorded(turn, callId, name, args, data ? FORM_NOT_AGREED_DATA : FORM_NOT_AGREED)
        : removeGate === "no"
          ? await this.refuseRecorded(turn, callId, name, args, v2 ? await this.removalKeep(removing, lang, data) : removalNotAsked(removing))
          : smallerGate === "no" && smaller
            ? await this.refuseRecorded(turn, callId, name, args, data ? smallerQuoteHoldForCall(smaller.what) : v2 ? smallerQuoteHold(smaller.what, lang) : smallerQuoteNotAsked(smaller.what))
            : qtyRefused && qtyCheck
              ? await this.refuseRecorded(turn, callId, name, args, quantityNotGiven(qtyCheck.item, lang, { v2 }))
              : contractBlock
                ? await this.refuseRecorded(turn, callId, name, args, { rule: CONTRACT_CLOSED_RULE, why: contractBlock.why })
                : optOutDone ?? await this.runRecorded(turn, callId, name, args);
    if (optOutDone) this.log.info(voiceLine(this.sessionId, "tool record_opt_out not run again: the app already recorded the buyer's opt-out"));
    if (quoteHeld) {
      this.log.info(voiceLine(this.sessionId, "tool send_order_form held: the quote waits for the team's approval"));
      this.traceGuard("order_form.held_for_approval");
    }
    if (contractBlock) this.traceGuard("contract.closed", name);
    // The conversation's latest quote: held for approval (the order form waits), or ready (the hold is lifted).
    const heldNow = name === "create_quote" && r.outcome === "ok" && isHeldQuoteResult(r.result);
    if (heldNow) {
      this.heldQuote = { id: typeof r.result.quote_id === "string" ? r.result.quote_id : null };
      this.log.info(voiceLine(this.sessionId, "tool create_quote held for approval: totals withheld from the model"));
      this.traceGuard("quote.held_for_approval");
    } else if (name === "create_quote" && r.outcome === "ok" && r.result.status === "ready") {
      this.heldQuote = null;
    }
    // A lean test call: a quote refused only for before-quote fields waits for the save that gives them (quoteNowNext).
    if (name === "create_quote" && r.outcome === "refused" && this.leanPriceOn() && (r.result.rule === "Before-quote fields missing" || r.result.rule === "Assumption needed")) {
      this.quoteFieldsRefusedLine = this.priceLineNow();
    }
    if (smallerGate === "no") {
      this.log.info(voiceLine(this.sessionId, "tool create_quote held: a smaller quote the buyer did not ask for"));
      this.traceGuard("quote.smaller_held");
    }
    if (formGate === "no") {
      this.log.info(voiceLine(this.sessionId, "tool send_order_form held: the buyer has not agreed to it yet"));
      this.traceGuard("order_form.not_agreed");
    }
    if (kept.length) {
      this.log.info(voiceLine(this.sessionId, `tool update_deal_state: ${kept.length} lowered number(s) kept as the buyer said`));
      this.traceGuard("deal.lowered_kept", kept.length);
      r.result = data ? { ...r.result, kept_as_buyer_said: kept, ...KEPT_DATA } : { ...r.result, kept_as_buyer_said: kept, kept_message: keptMessage(kept) };
    }
    if (removeGate === "no") {
      this.log.info(voiceLine(this.sessionId, "tool create_quote held: removes a line the buyer did not ask to remove"));
      this.traceGuard("quote.removal_held");
    }
    // One line per tool call: its name, outcome and time (never its arguments or result).
    this.log.info(voiceLine(this.sessionId, `tool ${clip(name, 40)} ${r.outcome} ${Math.round(this.clock.now() - t0)}ms`));
    // The model's view (lib/agent/tools.ts resultForModel, as in chat): the app's own record (check_offer's binding
    // record) never reaches the model; the call's shaping applies on top. check_offer's figures (offer.totals, the
    // saving) are a source the agent may state, so they pass as the tool gives them (no fitForCall, no held shaping).
    let forModel = resultForModel(this.profile ? await this.guardedToolResult(turn, name, args, r, formGate === "no") : await this.currentToolResult(turn, name, r));
    // Held for approval: the held state first, in the call's language, and no figure of the quote (any engine).
    const sayIn = this.spokenLanguage !== "en" && !data ? this.sayIn() : null;
    // A tool that threw: what happens next as data (its stored row keeps the engine's sentence).
    if (data && r.outcome === "failed" && r.result.error === TOOL_FAILED_ERROR) forModel = { ...TOOL_FAILED_DATA, ...this.replyLanguageField(name) };
    const noTotals = name === "check_fit";
    if (noTotals) forModel = fitForCall(forModel);
    // Call wiring v2 (test calls): the catalog on a call gives no money; prices come only from create_quote.
    if (name === "search_catalog" && this.profile && this.wiringV2()) forModel = searchForCall(forModel);
    // ...and create_quote checks the fit itself (no check_fit first): a set that does not fit says why and what to do.
    if (name === "create_quote" && this.profile && this.wiringV2() && r.result.rule === "Fit check failed" && typeof forModel.message !== "string") {
      forModel = { ...forModel, message: fitRefusedMessage(Array.isArray(r.result.problems) ? r.result.problems.map(String) : []) };
    }
    if (heldNow) forModel = heldQuoteForModel(forModel, this.spokenLanguage === "he" ? "he" : "en", sayIn, { asData: data });
    if (quoteHeld) {
      forModel = {
        ok: false, rule: HELD_FORM_RULE, ...(typeof forModel.scheduling === "string" ? { scheduling: forModel.scheduling } : {}),
        ...(data ? { ...HELD_FORM_DATA, ...this.replyLanguageField(name) } : { message: sayIn ? `${HELD_FORM_MESSAGE} ${sayIn}` : HELD_FORM_MESSAGE }),
      };
    }
    // A lean call: the price list's next volume tier (create_quote, check_offer: next_tier / next_tier_facts in figures)
    // in words instead (volume_price; lib/voice-guarded/next-tier-spoken.ts), by amounts_said; the after-quote checks
    // accept its amount. Held quotes carry no tier; other calls: as the tool gives it.
    if ((name === "create_quote" || name === "check_offer") && r.outcome === "ok" && !heldNow && this.asData() && this.leanSales()
      && ("next_tier" in forModel || "next_tier_facts" in forModel)) {
      forModel = await this.spokenNextTier(name, r.result, forModel);
    }
    // Call wiring v2 (test calls; CALL_WIRING_V2_FOR_BUYER_CALLS): the current step on every result (lib/voice/call-stage.ts).
    const staged =this.profile && this.wiringV2() && (r.outcome === "ok" || r.outcome === "refused") && !STAGE_SKIP_TOOLS.has(name) && !contractBlock
      ? await this.callStage(name, forModel).catch((e) => {
        this.log.warn(voiceLine(this.sessionId, `tool ${clip(name, 40)} stage not attached: ${errorSummary(e)}`));
        return null;
      })
      : null;
    if (staged) forModel = staged.forModel;
    // Without call wiring v2 (update_deal_state's own block only): the stage with the call's stage definitions, here
    // after the call wording (callStage applies them itself, last).
    else if (typeof forModel.stage === "string") forModel = { ...forModel, stage: this.stageText(forModel.stage) };
    // The trace: the step of the stage block this result carries (derived here, or read from the tool's own block).
    const sentStep = this.callTrace ? this.resultStep(staged?.step, forModel, r) : null;
    // Call wiring v2 (test calls): one next-action line from the offer data fields (standing_offer on a check_offer
    // with nothing more, matching_offer on a create_quote "Discount not from an offer"), built from the tool's own result.
    if (this.profile && this.wiringV2()) {
      const next = offerNextLine(name, r.result);
      if (next) forModel = { ...forModel, next };
      // B1: an objection saved comes back with its card (its moves with when each fits, what may be offered, answers left in plain words).
      if (name === "update_deal_state" && r.outcome === "ok" && this.profile.objectionCard && r.result.objection_recorded) {
        const { account, conv, version } = this.loaded!;
        forModel = await this.profile.objectionCard(this.db, { accountId: account.id, leadId: conv.leadId, playbook: version.playbook, result: r.result, args, forModel })
          .catch((e) => {
            this.log.warn(voiceLine(this.sessionId, `tool update_deal_state objection card not attached: ${errorSummary(e)}`));
            return forModel;
          });
      }
      // A lean test call: a price question, counted by the server (one per buyer line), with what it opens.
      if (name === "update_deal_state" && this.leanCall && r.outcome === "ok" && isPriceQuestion(args)) {
        const line = this.priceLineNow();
        const q = await this.priceQuestion(line, { result: r.result }).catch((e) => {
          this.log.warn(voiceLine(this.sessionId, `tool update_deal_state price question not attached: ${errorSummary(e)}`));
          return null;
        });
        if (q) forModel = withPriceQuestion(forModel, q);
        // The same line's question from the buyer's words is answered by this result (one delivery per ask).
        if (q) this.priceSavedLine = line;
        if (this.pricePending?.line === line) this.pricePending = null;
      }
      // A lean test call: while a price question is open before the ask that opens the unit prices (unit_prices_when;
      // the default: the second; no quote), a knowledge answer carries no money figure (the model's view only; the
      // stored result keeps them).
      if (name === "lookup_knowledge" && r.outcome === "ok" && this.leanPriceOn() && this.priceAsks.count >= 1 && this.priceAsks.count < unitPricesFromAsk(this.loaded!.sales.unit_prices_when)) {
        const held = knowledgeWithoutPrices(forModel);
        if (held && !(await this.hasQuote().catch(() => false))) {
          forModel = held;
          const until = this.loaded!.sales.unit_prices_when === "with_quote_only" ? "before the quote: unit_prices_when with_quote_only" : "before the second ask";
          this.log.info(voiceLine(this.sessionId, `tool lookup_knowledge: price figures held back (a price question ${until})`));
        }
      }
      // A lean test call: a save (not a price question, not an objection) that leaves nothing missing for a quote the
      // buyer is waiting for points to create_quote, not to a check question (quoteNowNext).
      let quoteNow = name === "update_deal_state" && r.outcome === "ok" && this.leanPriceOn() && !isPriceQuestion(args) && !r.result.objection_recorded
        ? await this.quoteNowNext(r.result).catch((e) => {
          this.log.warn(voiceLine(this.sessionId, `tool update_deal_state quote-now not attached: ${errorSummary(e)}`));
          return null;
        })
        : null;
      // A lean test call: the buyer's price question (their own words) the agent did not save rides on this result,
      // whatever the tool; a quote just made answers it with its own prices. On a save that leaves nothing missing, its
      // next action is the quote (what was missing when the question was counted no longer is).
      if (this.pricePending && this.leanPriceOn() && r.outcome === "ok" && !contractBlock && !this.cancelledCalls.has(callId) && !(name === "update_deal_state" && isPriceQuestion(args))) {
        const p = this.pricePending;
        this.pricePending = null;
        if (name !== "create_quote") {
          forModel = withPriceQuestion(forModel, quoteNow ? { facts: { asks: p.facts.asks }, next: quoteNow } : p);
          this.log.info(voiceLine(this.sessionId, `price question by the buyer's words (#${p.facts.asks}): on the ${clip(name, 40)} result`));
        }
      }
      if (quoteNow) {
        // Once: a price question that rode on this result already carries it as its next action.
        if (!(Array.isArray(forModel.next) && forModel.next.includes(quoteNow))) forModel = withNext(forModel, quoteNow);
        this.log.info(voiceLine(this.sessionId, `tool update_deal_state: nothing missing for the quote the buyer waits for: next is create_quote${quoteNow === PRICE_NEXT.quoteAgain ? " again" : ""}`));
      }
      // A lean test call: a refused quote never asks for an assumption (the buyer is asked; price_asked_again instead).
      if (name === "create_quote" && this.leanCall && forModel.rule === "Assumption needed") forModel = { ...forModel, rule: "Before-quote fields missing" };
      // ...and an update_deal_state key that is a catalog SKU or item (28 Nov 2026: `SNS-200 = 4`, "Saved 0"): quantities go on create_quote.
      if (name === "update_deal_state" && unknownDealKeys(r.result).length) {
        const catalog = await publishedCatalog(this.db, this.loaded!.account.id).catch(() => null);
        const itemNext = dealFieldNextLine(name, r.result, catalog?.items ?? []);
        if (itemNext) forModel = { ...forModel, next: typeof forModel.next === "string" ? `${forModel.next} ${itemNext}` : itemNext };
      }
    }
    // Every call on a profile (guarded): no internal id (create_quote's quote_id / quote_message_id, any uuid) reaches
    // the model; the stored rows and the browser's messages are made from the tool's own result above.
    if (this.profile) forModel = withoutInternalIds(forModel);
    // A plain save (the after-question guard's bookkeeping), judged on the result before the contract reshapes it.
    const plain = plainSave(r.outcome, forModel, r.result);
    // The result contract pilot (test calls): { facts, say?, next, closed? } for the converted tools; a plain save made
    // after the agent already spoke since the buyer's last line needs no reply (Gemini: scheduling SILENT).
    // A ready quote's facts carry its stage cut short (quoteStage): not counted as delivered, the next result has it whole.
    let stageWhole = true;
    if (contractOn) {
      // check_offer's offer said item by item as a quote is: its lines priced again exactly as the tool priced them.
      const record = name === "check_offer" && r.outcome === "ok" && !contractBlock ? offerRecordOf(r.result) : null;
      const offerSpoken = record ? await this.offerSpoken(record).catch((e) => {
        this.log.warn(voiceLine(this.sessionId, `tool check_offer items not attached: ${errorSummary(e)}`));
        return null;
      }) : null;
      const c = contractBlock
        ? notAvailableContract(contractBlock.why, contractBlock.next)
        : toContract(name, forModel, {
          ok: r.outcome === "ok", held: heldNow, replyNeeded: !(plain && this.lastSaid.trim()), offerSpoken,
          // A lean call's offer said item by item is presented by the text (lib/voice-guarded/present-price.ts).
          ...(offerSpoken?.priceParts ? { price: presentPriceForCall(this.loaded!.version.playbook) } : {}),
        });
      if (c) {
        const silent = name === "update_deal_state" && !contractBlock && plain && c.facts.reply_needed === false && this.geminiSilentSaves();
        const sched = typeof forModel.scheduling === "string" ? forModel.scheduling : silent ? "SILENT" : null;
        forModel = { ...c, ...(sched ? { scheduling: sched } : {}) };
        if (name === "create_quote" && !heldNow && c.say) stageWhole = false;
        if (name === "end_call" && r.outcome === "ok" && c.facts.goodbye_said !== false) this.endCallQuiet = true;
        if (name === "record_opt_out" && r.outcome === "ok" && !this.optOutAnswer) this.optOutAnswer = { id: callId, result: forModel };
        this.log.info(voiceLine(this.sessionId, contractBlock ? notAvailableLogLine(name, contractBlock.why) : contractLogLine(name, c)));
      }
    }
    // The run-once guard answers a duplicate of this call with this result.
    const recent = this.recentCalls.find((c) => c.id === callId);
    if (recent) recent.result = forModel;
    // A call the model cancelled (the buyer cut in): its result would start an answer to a question no longer asked.
    if (this.cancelledCalls.has(callId)) {
      this.log.info(voiceLine(this.sessionId, `tool ${clip(name, 40)} result not sent: the model cancelled the call`));
    } else {
      if (this.conn) {
        const at = this.traceCallAt.get(callId);
        this.trace(`tool result sent name=${clip(name, 40)} id=${clip(callId, 200).slice(-8)} took=${at === undefined ? "?" : `${Math.round(this.clock.now() - at)}ms`} chars=${JSON.stringify(forModel)?.length ?? 0}${typeof forModel.scheduling === "string" ? ` sched=${clip(forModel.scheduling, 20)}` : ""}${heldNow || quoteHeld ? " held=yes" : ""}${noTotals ? " nototals=yes" : ""}`);
        // The model's audio from here on is its next response (Gemini continues by itself after a result).
        if (this.traceResp && !this.traceResp.closedBy) this.traceResp.closedBy = "tool-result";
        // The one output queue: the model's words after the result are its next output (a new number).
        if (!this.speaker) this.outQ?.end("tool");
      }
      this.conn?.sendToolResult(callId, name, forModel);
      // Test calls: a block cut short next to words to say is not the block received (the next result, update_deal_state's
      // included, carries it whole).
      if (staged && this.conn && stageWhole && !(staged.trimmed && this.testCallFixes())) this.stageSentConn = staged.key;
      if (sentStep && this.conn) this.traceStep = sentStep;
    }
    this.traceCallAt.delete(callId);
    turn.awaitingContinuation = true;
    this.afterQResult(!plain);
    this.send({ t: "tool", id: callId, name, label, status: r.outcome });
  }

  /**
   * A lean call's create_quote / check_offer result with the next volume tier in words (`volume_price`), from the tool's
   * structured `next_tier`; the figures line never goes on. A ready quote's after-quote checks (text: the amount
   * phrases; audio: the values) accept the tier's amount, so saying it is not a wrong figure.
   */
  private async spokenNextTier(name: string, result: Record<string, unknown>, forModel: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { account, conv, sales } = this.loaded!;
    const language = this.spokenLanguage === "he" ? "he" : "en";
    const spoken = await loadNextTierSpoken(this.db, { accountId: account.id, leadId: conv.leadId, nextTier: result.next_tier, language, sales }).catch((e) => {
      this.log.warn(voiceLine(this.sessionId, `tool ${name} volume price not attached: ${errorSummary(e)}`));
      return null;
    });
    if (spoken && name === "create_quote") {
      if (this.quoteFraming) this.quoteFraming = { ...this.quoteFraming, allowed: [...new Set([...this.quoteFraming.allowed, ...spoken.phrases])] };
      if (this.audioFraming) this.audioFraming = { ...this.audioFraming, allowedValues: [...new Set([...this.audioFraming.allowedValues, ...spoken.values])] };
    }
    this.log.info(voiceLine(this.sessionId, `tool ${name}: volume price ${spoken ? `in words (${spoken.facts.length})` : "dropped (figures only)"}`));
    return withSpokenTier(forModel, spoken);
  }

  /**
   * check_offer's offer, item by item in the call's language (null: not said from here): a lean call's short offer is
   * presented by the text (its priceParts; no seller's order, owner 15 Dec 2026); otherwise in the seller's order.
   */
  private async offerSpoken(record: NonNullable<ReturnType<typeof offerRecordOf>>) {
    const { account, conv, version, sales } = this.loaded!;
    const language = this.spokenLanguage === "he" ? "he" : "en";
    return loadOfferSpoken(this.db, {
      accountId: account.id, leadId: conv.leadId, record, language,
      ...(this.shortSpokenPrices() ? { short: true } : { order: quotePresentationForCall(version.playbook).order }), sales,
    });
  }

  /**
   * Spoken prices on a lean call (owner, 4 Dec 2026): the short quote and offer (the price logic: main products'
   * unit prices, the quantities, the totals; before VAT, no VAT words). Buyer calls too with LEAN_BUYER_CALLS.
   */
  private shortSpokenPrices(): boolean {
    return this.leanCall && this.testCallFixes();
  }

  /**
   * A second record_opt_out on a call that already opted out (the contract): the first one's result again, as the
   * model got it, with nothing run, stored or shown as a step.
   */
  private answerOptOutAgain(callId: string, name: string, first: { id: string; result: Record<string, unknown> }) {
    this.log.info(voiceLine(this.sessionId, `tool record_opt_out again: answered with ${clip(first.id, 200).slice(-8)}'s result, not run again`));
    if (this.cancelledCalls.has(callId)) {
      this.afterQResult(true);
      return;
    }
    if (this.conn) this.trace(`tool result sent name=${clip(name, 40)} id=${clip(callId, 200).slice(-8)} took=0ms chars=${JSON.stringify(first.result).length} dup=yes`);
    this.traceCallAt.delete(callId);
    this.conn?.sendToolResult(callId, name, first.result);
    this.afterQResult(true);
  }

  /** The result contract pilot on this call: lean-sales calls (leanSalesFor) on a profile with call wiring v2. */
  private contractOn(): boolean {
    return RESULT_CONTRACT_PILOT && this.asData() && this.leanSales();
  }

  /**
   * The test-call fixes of 1 Dec 2026 (tool batches with update_deal_state first, objection step 0 as none, the
   * promised hand-off at the end, the latest quote's lines in the stage, the short "unchanged" stage): lean-sales calls
   * (leanSalesFor: test calls, and buyer calls with LEAN_BUYER_CALLS) on a profile with call wiring v2, as the pilot.
   */
  private testCallFixes(): boolean {
    return this.asData() && this.leanSales();
  }

  /**
   * The ONE predicate for the sales behaviour test calls ran alone until 4 Dec 2026 (lib/voice/settings.ts
   * leanSalesFor): every test call, and every buyer call while LEAN_BUYER_CALLS is on (the lean prompt for buyers).
   * What stays test-only on purpose (the trace, debug logs, provider experiments) reads session.isTest itself.
   */
  private leanSales(): boolean {
    return !!this.loaded && leanSalesFor(this.loaded.session.isTest);
  }

  /** The pilot's silent saves: Gemini only, GEMINI_SILENT_SAVES. */
  private geminiSilentSaves(): boolean {
    return GEMINI_SILENT_SAVES && schemaFamilyOf(this.model.modelId) === "gemini";
  }

  /**
   * Whether request_callback and schedule_follow_up are closed now (the lead's open objection; its card's open moves),
   * counting the objections update_deal_state calls raised since the buyer's last line (saved or not).
   */
  private async contractGate(): Promise<{ why: string; next: string[] } | null> {
    const { account, conv, version } = this.loaded!;
    const [deal, quote] = await Promise.all([readDealState(this.db, account.id, conv.leadId), latestQuoteOf(this.db, account.id, conv.leadId).catch(() => null)]);
    return gateNow(deal?.objections, version.playbook, quote, this.objectionsSinceBuyer());
  }

  /**
   * Results as data (owner, 1 Dec 2026): a test call on a profile (call wiring v2) gets its tool results as facts and
   * short labels (lib/voice-guarded/results-data.ts); buyer calls and the Current engine keep their sentences.
   */
  private asData(): boolean {
    return !!this.profile && this.wiringV2();
  }

  /** Results as data: the language the model answers in, as a field (never a "Say it in …" sentence); none in English. */
  private replyLanguageField(name: string): { reply_language?: string } {
    return this.spokenLanguage !== "en" && name !== "switch_language" ? { reply_language: this.spokenLanguage } : {};
  }

  /** Call wiring v2 on this call (test calls; buyer calls when CALL_WIRING_V2_FOR_BUYER_CALLS is on). */
  private wiringV2(): boolean {
    return !!this.loaded && callWiringV2For(this.loaded.session.isTest);
  }

  /**
   * Call wiring v2: the result with the current step attached (lib/voice/call-stage.ts), and the stage key it delivers.
   * update_deal_state already carries its own block (the tool derived it); any other tool: the stage derived here
   * exactly as update_deal_state derives it (loadStageFacts + deriveStage on the deal state now), in call wording.
   */
  private async callStage(name: string, forModel: Record<string, unknown>): Promise<{ forModel: Record<string, unknown>; key: string; trimmed: boolean; step?: TurnStep } | null> {
    const profile = this.profile!;
    const { account, conv, version } = this.loaded!;
    // The block as the profile words it for a call (guarded: the quote flow, what a quote needs); on a test call, the
    // latest ready quote's lines after it (where the agent decides its next step).
    // Which step the block is for: its kind (StageResult.step.kind) when derived here; update_deal_state's own block
    // carries only text, so its header's number is read through the call's steps (lib/voice/call-steps.ts).
    const hinted = async (block: string, kind: StepKind | null) => {
      const called = profile.stageForCall ? await profile.stageForCall(block, () => this.quoteNeeds(), { kind, steps: this.steps }) : block;
      // A lean test call: the stage worded for the shared price rules, as its instructions' stage is.
      const worded = this.leanCall ? leanStage(called, this.loaded!.sales.unit_prices_when) : called;
      const quote = this.testCallFixes() ? latestQuoteLine(await this.latestQuoteLines().catch(() => null)) : null;
      // Last: the call's steps and stage definitions (the label, a goal and questions the company set, the stage
      // numbers named in sentences), after every swap that reads the block's step.
      return this.stageText(quote ? `${worded}\n${quote}` : worded);
    };
    if (name === "update_deal_state" && typeof forModel.stage === "string") {
      const block = await hinted(forModel.stage, null);
      // Test calls: the short "unchanged" line when the model already has this block (buyer calls: the whole block).
      return callStageResult({ forModel: { ...forModel, stage: block }, block, title: null, own: true, ownShort: this.testCallFixes(), last: this.stageSentConn });
    }
    const [facts, deal] = await Promise.all([loadStageFacts(this.db, account.id, conv.leadId), readDealState(this.db, account.id, conv.leadId)]);
    const st = deriveStage({
      ...facts, playbook: version.playbook, fields: deal?.fields ?? null, objections: deal?.objections ?? null, agentMessages: this.effectiveAgentMessages(),
    });
    const staged = callStageResult({ forModel, block: await hinted(profile.stageText(st.instruction), st.step.kind), title: stepLabelOf(this.steps, st.step), own: false, last: this.stageSentConn });
    // The trace: the step this block is for, as derived (the call's label); never sent.
    return this.callTrace ? { ...staged, step: { ...stepFromResult(st), label: stepLabelOf(this.steps, st.step) } } : staged;
  }

  /**
   * Test calls: the lead's latest ready quote (not held, replaced, cancelled or a draft), its current version's lines
   * by the item's name as the agent says it (the catalog's plain name). Null: none.
   */
  private async latestQuoteLines(): Promise<LatestQuoteLines | null> {
    const { account, conv } = this.loaded!;
    const [q] = await this.db.select({ id: quotes.id, number: quotes.number, isTest: quotes.isTest, status: quotes.status, version: quotes.currentVersion }).from(quotes)
      .where(and(eq(quotes.accountId, account.id), eq(quotes.leadId, conv.leadId), notInArray(quotes.status, ["replaced", "cancelled", "draft"])))
      .orderBy(desc(quotes.createdAt), desc(quotes.number)).limit(1);
    if (!q || q.status === "awaiting_approval") return null;
    const [v] = await this.db.select({ id: quoteVersions.id }).from(quoteVersions)
      .where(and(eq(quoteVersions.accountId, account.id), eq(quoteVersions.quoteId, q.id), eq(quoteVersions.version, q.version)));
    if (!v) return null;
    const [rows, catalog] = await Promise.all([
      this.db.select({ sku: quoteLines.sku, name: quoteLines.name, qty: quoteLines.qty }).from(quoteLines)
        .where(and(eq(quoteLines.accountId, account.id), eq(quoteLines.quoteVersionId, v.id))).orderBy(asc(quoteLines.sortOrder)),
      publishedCatalog(this.db, account.id).catch(() => null),
    ]);
    const names = new Map((catalog?.items ?? []).map((i) => [i.sku, i.plainName?.trim() || i.name]));
    // An item with a one-time and a recurring charge has a line for each: named once.
    const lines = rows.filter((r, i) => rows.findIndex((x) => x.sku === r.sku) === i).map((r) => ({ item: names.get(r.sku) ?? r.name, qty: r.qty }));
    return { number: quoteNumberLabel(q.number, q.isTest), lines };
  }

  /** The items and quantities the model named for a quote on this call (the latest per item). */
  private noteQuoteLines(args: unknown) {
    const raw = args && typeof args === "object" ? (args as { lines?: unknown }).lines : null;
    for (const l of Array.isArray(raw) ? raw : []) {
      const sku = String((l as { sku?: unknown })?.sku ?? "").trim();
      const qty = Number((l as { qty?: unknown })?.qty);
      if (sku && Number.isInteger(qty) && qty > 0) this.quoteLines.set(sku, qty);
    }
  }

  /**
   * Call wiring v2: what a quote still needs, from the same checks the quote-quantities guard runs (no site-count
   * fallback): the items the model named that the catalog does not tie to sites (nor adds itself) whose quantity is
   * not grounded yet, and the items the catalog adds once per site. Names as the agent says them.
   */
  private async quoteNeeds(): Promise<QuoteNeeds> {
    const q = await this.quantityContext();
    const nameOf = (sku: string) => q.names.get(sku) ?? sku;
    const added = new Set((q.catalog?.autoAdd ?? []).map((r) => r.sku));
    const notGiven: string[] = [];
    for (const [sku, qty] of this.quoteLines) {
      if (q.tied.perSite.has(sku) || q.tied.once.has(sku) || added.has(sku)) continue;
      const open = ungroundedQuoteLine({
        lines: [{ sku, qty }], buyerLines: q.buyerLines, callLines: this.lines, sites: q.sites, refusedAt: this.qtyRefusedAt,
        perSiteSkus: q.tied.perSite, onceSkus: q.tied.once, siteFallback: false,
      });
      if (open && !notGiven.includes(nameOf(sku))) notGiven.push(nameOf(sku));
    }
    const perSiteAdded = [...new Set((q.catalog?.autoAdd ?? []).filter((r) => r.qty === "sites").map((r) => nameOf(r.sku)))];
    return { known: this.quoteLines.size > 0, notGiven, perSiteAdded };
  }

  /** Call wiring v2: the removal guard's refusal, with the lines as the agent names them and whether each is per site. */
  private async removalKeep(removing: readonly string[], language: "en" | "he", asData = false): Promise<{ rule: string } & Record<string, unknown>> {
    const q = await this.quantityContext().catch(() => null);
    const names = removing.map((sku) => q?.names.get(sku) ?? sku);
    const perSite = !!q && removing.every((sku) => q.tied.perSite.has(sku));
    return asData ? removalKeepForCall(names, perSite) : removalKeepLine(names, perSite, language);
  }

  /** Current: a tool's result as the model gets it on a call, and what the tool's outcome does to the call. */
  private async currentToolResult(turn: AgentTurn, name: string, r: ToolResult): Promise<Record<string, unknown>> {
    let forModel: Record<string, unknown> = r.result;
    if (name === "create_quote" && r.outcome !== "ok" && missingFactsOf(r.result).length) {
      // No quote: no total may be said (23 Nov 2026: a total was spoken after this refusal, on an assumption).
      forModel = { ...r.result, message: refusedQuoteMessage(missingFactsOf(r.result)) };
    }
    if (name === "send_order_form" && r.outcome !== "ok") {
      // Never a success line for a form that was not sent (the 22 Nov 2026 call said "the link is in the chat").
      forModel = { ...r.result, message: formNotSentMessage(r.result) };
    }
    // A refusal after the card was posted (N1: the named time could not be booked): the card is in the chat, nothing is booked.
    const cardPosted = this.bookingCardPosted(name, r);
    if (name === "request_callback" && r.outcome !== "ok") {
      const why = typeof r.result.rule === "string" ? r.result.rule : typeof r.result.error === "string" ? r.result.error : "it could not be sent";
      forModel = cardPosted
        ? {
          ...r.result,
          message: `Nothing was booked (${why}). Do not say a call is booked. The booking card is in the chat: say in one short sentence that they can pick a time there (never read the link aloud). Then ask if there is anything else you can help with: this call goes on.`,
        }
        : {
          // Never a booking link that was not sent, and never a booking that was not made.
          ...r.result,
          message: `The booking link was NOT sent and nothing was booked (${why}). Do not say there is a link in the chat or that a call is booked or set up. ${typeof r.result.message === "string" ? `${r.result.message} ` : ""}Tell the buyer in one short sentence what happens next.`,
        };
    }
    await this.announceBookingCard(name, r);
    if (r.outcome === "ok") {
      if (name === "create_quote" && typeof r.result.quote_message_id === "string") this.send({ t: "message", messageId: r.result.quote_message_id });
      if (name === "create_quote") {
        // The model names a quote by its number only: internal ids out, and how to send the form for this one.
        const { quote_id: _qid, quote_message_id: _mid, ...rest } = r.result;
        void _qid;
        void _mid;
        // On a call the agent walks the buyer through the quote: what they need and what each part costs, from the
        // quote's own lines (never invented), then the totals once.
        const lines = r.result.status === "ready" ? await this.quoteLinesForCall(r.result.quote_id, r.result.quote_version).catch(() => []) : [];
        forModel = {
          ...rest, ...(lines.length ? { lines_for_call: lines } : {}),
          ...(typeof r.result.quote === "string" ? {
            message: `${String(r.result.message ?? "")} This quote is ${r.result.quote}.${lines.length ? ` ${QUOTE_WALKTHROUGH}` : ""} ${OBJECTION_FIRST} Offer the order form and wait for the buyer's yes; when they agree (or if they already asked for it), call send_order_form with quote "${String(r.result.quote).replace(/\s*v\d+$/i, "")}". Never send it unasked.`.trim(),
          } : {}),
        };
      }
      if (name === "record_opt_out" && OPT_OUT_REPLY[this.spokenLanguage]) {
        // The reply in the language the call speaks now (the tool gives the conversation's).
        const reply = OPT_OUT_REPLY[this.spokenLanguage];
        forModel = { ...r.result, reply, message: `The buyer is opted out and will not be contacted again. Say exactly this and nothing else: ${reply}` };
      }
      if (name === "send_order_form" && typeof r.result.link === "string") {
        await this.putOrderFormInChat(r.result.link);
        forModel = { ...r.result, link: "shown in the chat", message: ORDER_FORM_IN_CHAT_MESSAGE };
      }
      if (name === "update_deal_state" && typeof r.result.stage === "string") {
        // Keyed as the instructions' stage is (with the call's stage definitions: the label it shows).
        const key = stageKey(this.stageText(r.result.stage));
        if (isBookkeepingOnly(r.result) && key === this.stageDelivered) {
          // Nothing new from the buyer and the stage as the model last saw it: no "Do: …" to act on again. With
          // BLOCKING tools the model continues after every result; a full stage block here made it speak again
          // (a second question, or narration of the room: "no speech detected").
          // Data only (no "Do:"): what is still missing for a quote, so a fact the model forgot to save is not lost.
          const missing = Array.isArray(r.result.still_needed_before_quote) ? r.result.still_needed_before_quote.map(String) : [];
          forModel = {
            ok: true, saved: [], ...(Array.isArray(r.result.recorded_as_asked) ? { recorded_as_asked: r.result.recorded_as_asked } : {}),
            still_needed_before_quote: missing,
            note: `${missing.length ? `${notSavedYet(missing)} ` : ""}${OBJECTION_FIRST}`,
          };
          this.log.info(voiceLine(this.sessionId, "tools: bookkeeping result shortened"));
        } else {
          forModel = { ...r.result, stage: voiceStageText(r.result.stage) };
          this.stageDelivered = key;
        }
      }
      forModel = this.afterCallTool(turn, name, r, forModel);
    }
    // Every result message in call wording ("confirm it here" → "by message", …).
    if (typeof forModel.message === "string") forModel = { ...forModel, message: voiceToolResultMessage(forModel.message) };
    // The booking card only (no time named): a fixed Hebrew example of what to say, for a Hebrew call.
    if (name === "request_callback" && r.outcome === "ok" && this.spokenLanguage === "he" && /^The booking card is now in the chat\b/.test(String(r.result.message ?? ""))) {
      forModel = { ...forModel, message: `${String(forModel.message ?? "")} For example, in Hebrew: "${BOOKING_CARD_LINE_HE}"` };
    }
    // A call in another language than English: guidance the result already gives (written in English) names the
    // language to answer in. A result with no guidance gets none: a silent tool (update_deal_state) stays silent.
    if (this.spokenLanguage !== "en" && name !== "record_opt_out" && typeof forModel.message === "string") {
      forModel = { ...forModel, message: `${typeof forModel.message === "string" ? `${forModel.message} ` : ""}${this.sayIn()}` };
    }
    return forModel;
  }

  /**
   * "Classic + guards" (a profile): the result as Classic gave it (lib/voice-classic/engine.ts runToolForModel), with
   * only the guards' parts added: the guards' refusals in Current's words (the order form not agreed, a refused
   * quote), the kept number (already on the result), the hand-off that keeps the call (Current), and the quote's
   * spoken summary with its amounts in words.
   */
  private async guardedToolResult(turn: AgentTurn, name: string, args: unknown, r: ToolResult, formHeld: boolean): Promise<Record<string, unknown>> {
    const profile = this.profile!;
    let forModel: Record<string, unknown> = r.result;
    const data = this.asData();
    // K4: no quote, no total.
    if (name === "create_quote" && r.outcome !== "ok" && missingFactsOf(r.result).length) {
      forModel = data ? refusedQuoteForCall(r.result, missingFactsOf(r.result)) : { ...r.result, message: refusedQuoteMessage(missingFactsOf(r.result)) };
    }
    // K1: the order form held by the guard, in Current's words (a test call: as data).
    if (formHeld) forModel = data ? formNotSentForCall(r.result) : { ...r.result, message: formNotSentMessage(r.result) };
    // Results as data: any other send_order_form that did not run, and request_callback in every case.
    if (data && name === "send_order_form" && r.outcome !== "ok" && !formHeld) forModel = formNotSentForCall(r.result);
    if (data && name === "request_callback") forModel = callbackForCall(r.result, { ok: r.outcome === "ok", cardPosted: this.bookingCardPosted(name, r) });
    await this.announceBookingCard(name, r);
    if (r.outcome === "ok") {
      if (name === "create_quote" && typeof r.result.quote_message_id === "string") this.send({ t: "message", messageId: r.result.quote_message_id });
      if (name === "create_quote" && r.result.status === "ready" && typeof r.result.quote_id === "string" && typeof r.result.quote_version === "number" && this.loaded) {
        // K5/K6: the summary to say, every amount in words (the call's language: Hebrew when the buyer speaks it).
        const requested = Array.isArray((args as { lines?: unknown })?.lines)
          ? ((args as { lines: unknown[] }).lines).map((l) => String((l as { sku?: unknown })?.sku ?? "")).filter(Boolean)
          : [];
        const language = this.spokenLanguage === "he" ? "he" : "en";
        // Call wiring v2 (test calls): item by item with unit prices, the totals last (lib/voice-guarded/quote-spoken.ts).
        // Q: in the order the seller set ("how we present a quote"; its note goes into the guidance below). A lean call's
        // short quote instead: presented by the text, the company's or the platform default (owner, 15 Dec 2026; chat's
        // present_price, lib/voice-guarded/present-price.ts); the seller's order and note do not steer it.
        const short = this.shortSpokenPrices();
        const presentation = quotePresentationForCall(this.loaded.version.playbook);
        const spoken = this.wiringV2() && profile.quoteSpoken
          ? await profile.quoteSpoken(this.db, { account: this.loaded.account, quoteId: r.result.quote_id, version: r.result.quote_version, language, ...(short ? { short: true } : { order: presentation.order }), sales: this.loaded.sales })
            .catch(() => null)
          : null;
        const summary = spoken
          ? spoken.sayThis
          : await profile.quoteSummary(this.db, { account: this.loaded.account, quoteId: r.result.quote_id, version: r.result.quote_version, requested, language })
            .catch(() => null);
        if (summary) {
          forModel = data && !spoken ? guardedQuoteForCall(forModel, summary) : { ...forModel, say_this: summary, message: profile.quoteMessage(String(r.result.quote ?? "")) };
        }
        // C2: each line's price as fixed phrases, so "how much is each one?" is answered from the quote.
        if (spoken) {
          // B3 (b): the model frames the quote itself around the fixed amount phrases, with no sample sentence (W1 on
          // audio output; W3 on text output too, owner: "do not predefine the agent's wording"). Text output: the
          // reply is checked before it is spoken (onResponseText) and the fixed sentence, kept engine-side only
          // (quoteFraming.sayThis, never in the model's result), is spoken instead when it fails. Audio output (it
          // cannot be checked before it plays): the transcript is checked after the reply (judgeAudioFraming).
          // Results as data (owner, 1 Dec 2026): one ordered list of what to say in the seller's order (say_in_order),
          // short labels, no sentence to repeat and no up-front totals competing with that order.
          const audio = !this.speaker;
          forModel = framedQuoteForModel(forModel, spoken, short && spoken.priceParts
            ? { price: presentPriceForCall(this.loaded.version.playbook) }
            : { note: presentation.note ?? null });
          this.quoteFraming = audio ? null : { sayThis: spoken.sayThis, allowed: spoken.allowed, required: spoken.totals };
          this.audioFraming = audio
            ? {
              allowedValues: spoken.allowedValues, totalValues: spoken.totalValues, totalsSay: spoken.totalsSay, itemValues: spoken.itemValues,
              turnId: null, late: null, text: "", cut: false, buyerLines: 0,
            }
            : null;
        }
      }
      if (name === "send_order_form" && typeof r.result.link === "string") {
        await this.putOrderFormInChat(r.result.link);
        forModel = data ? orderFormInChatForCall(r.result) : { ...r.result, link: "shown in the chat", message: ORDER_FORM_IN_CHAT_MESSAGE };
      }
      if (name === "record_opt_out" && OPT_OUT_REPLY[this.spokenLanguage]) {
        // Current's: the reply in the language the call speaks now (the tool gives the conversation's).
        const reply = OPT_OUT_REPLY[this.spokenLanguage];
        forModel = data ? optOutForCall(r.result, reply) : { ...r.result, reply, message: `The buyer is opted out and will not be contacted again. Say exactly this and nothing else: ${reply}` };
      }
      // T1: the full update_deal_state result, the stage in Classic's call wording.
      if (name === "update_deal_state" && typeof r.result.stage === "string") forModel = { ...forModel, stage: profile.stageText(r.result.stage) };
      forModel = this.afterCallTool(turn, name, r, forModel);
    }
    if (typeof forModel.message === "string") forModel = { ...forModel, message: profile.resultMessage(forModel.message) };
    // Current's: on a call in another language than English, guidance the result gives (in English) names the language
    // to answer in. Not the opt-out reply (exact words) nor the quote summary (say_this: said as written).
    // (switch_language's own result names the language already: L.)
    // Results as data (test calls): the language as a field on every result instead (reply_language).
    if (data) forModel = { ...forModel, ...this.replyLanguageField(name) };
    else if (this.spokenLanguage !== "en" && name !== "record_opt_out" && name !== "switch_language" && forModel.say_this === undefined && typeof forModel.message === "string") {
      forModel = { ...forModel, message: `${forModel.message} ${this.sayIn()}` };
    }
    return profile.shapeResult ? profile.shapeResult(name, forModel, { family: schemaFamilyOf(this.model.modelId) }) : forModel;
  }

  /** request_callback's booking card: the browser shows it during the call (an ok result, or a refusal after the card). */
  private bookingCardPosted(name: string, r: ToolResult): boolean {
    return name === "request_callback" && r.outcome !== "ok" && typeof r.result.rule === "string" && r.result.rule.startsWith("Not booked");
  }

  private async announceBookingCard(name: string, r: ToolResult) {
    if (name === "request_callback" && (r.outcome === "ok" || this.bookingCardPosted(name, r)) && this.loaded) {
      // The booking card is in the chat now ("Call booked" when the agent booked the named time):
      // the browser refetches the thread and shows it during the call.
      const offer = await latestBookingOffer(this.db, this.loaded.account.id, this.loaded.conv.leadId).catch(() => null);
      if (offer?.conversationId === this.loaded.conv.id) this.send({ t: "message", messageId: offer.messageId });
    }
  }

  /** The order form's link goes into the chat; the buyer can fill it in now while the agent stays on the line. */
  private async putOrderFormInChat(link: string) {
    const id = await this.storeAppMessage(`Your order form: ${link}`);
    this.send({ t: "message", messageId: id });
    // Standby covers the quiet while they fill it in, with no idle end.
    this.noteOrderFormOpen();
  }

  /** What an ok opt-out, hand-off or end_call does to the call (both engines' model sides), and its result. */
  private afterCallTool(turn: AgentTurn, name: string, r: ToolResult, forModel: Record<string, unknown>): Record<string, unknown> {
    // A call request or a hand-off does not end this call (only an opt-out, end_call, or the buyer does).
    if (name === "record_opt_out") this.afterOptOut();
    if (name === "hand_off_to_human") {
      // Owner decision (22 Nov 2026): the team gets back to the buyer, and the call goes on until the buyer ends
      // it (or says goodbye and the agent calls end_call). The conversation is held by the team from now on.
      this.handedOffHere = true;
      return this.asData() ? handoffForCall(r.result) : { ...r.result, message: HANDOFF_RESULT_MESSAGE };
    }
    if (name === "end_call") {
      // Goodbye already said before the tool: a short wait for anything the model adds; else the usual grace for the goodbye.
      // The browser plays out the audio it has before it closes (voice-client onEnded).
      const said = !!turn.text.trim();
      this.endSoon("agent_closed", said ? Math.min(END_AFTER_GOODBYE_MS, this.limits.endGraceMs) : this.limits.endGraceMs);
      // Lean-sales calls (test calls; buyer calls with LEAN_BUYER_CALLS): neutral data (no message to read aloud).
      return this.leanSales() ? endCallResultForTest(said) : { ...r.result, message: END_CALL_RESULT_MESSAGE };
    }
    return forModel;
  }

  /**
   * Late transcription of the response that just ended (Gemini): the whole text of that response so far. It updates
   * that response's own row (the same utterance, never a merge of two), or becomes its row when the response stored
   * none (it had only tool calls when it ended): every spoken response gets a row.
   */
  private async storeLateTranscript(text: string) {
    if (this.ended || !this.loaded || this.agentTurn || this.lateTarget === null) return;
    // W1: the late transcript of the quote's reply is what its check reads (it is the whole text of that response).
    const framing = this.audioFraming?.turnId && this.audioFraming.late === this.lateTarget ? this.audioFraming : null;
    if (framing) framing.text = text;
    // W1: the same for the reply a held quote correction checks.
    const held = this.heldCorrection?.check && this.heldCorrection.check.late === this.lateTarget ? this.heldCorrection.check : null;
    if (held) held.text = text;
    const last = this.lastLine;
    if (this.langLock) this.checkSpokenLanguage(this.lateTarget !== "none" && last && last.messageId === this.lateTarget ? last.turnId : `late:${this.lateTarget}`, text);
    if (this.rolePlay) this.practiceLanguageCheck(this.lateTarget !== "none" && last && last.messageId === this.lateTarget ? last.turnId : `late:${this.lateTarget}`, text);
    if (this.lateTarget !== "none" && last && last.messageId === this.lateTarget) {
      if (text === last.raw) return;
      const body = last.cut ? cutLine(text) : text;
      const { account, conv } = this.loaded;
      await this.db.update(messages).set({ body, language: lineLanguage(body, conv.language) }).where(and(eq(messages.id, last.messageId), eq(messages.accountId, account.id)));
      // B3 (c): the first line's late transcript decides whether the notice was said.
      if (this.noticeCheck?.messageId === last.messageId) await this.markNotice(this.noticeIn(text), "late transcript");
      else if (this.noticeCheck?.afterId === last.messageId) await this.markNotice(this.noticeIn(text), "after, late transcript", true);
      this.lastLine = { ...last, raw: text };
      const i = this.lines.findLastIndex((l) => l.role === "agent");
      if (i >= 0) this.lines[i] = { role: "agent", text: body };
      this.send({ t: "transcript", id: last.turnId, role: "agent", text: body, final: true, atMs: last.startMs });
      return;
    }
    // The response ended with no words stored: its words become its row now.
    const turn = this.ensureAgentTurn();
    turn.text = text;
    turn.finalText = true;
    await this.finalizeAgentTurn("done");
    this.lateTarget = this.lastLine?.turnId === turn.id ? this.lastLine.messageId : null;
    if (framing) framing.late = this.lateTarget;
    if (held) held.late = this.lateTarget;
  }

  private async storeAppMessage(body: string): Promise<string> {
    const { conv, account } = this.loaded!;
    const id = randomUUID();
    await this.db.insert(messages).values({
      id, accountId: account.id, conversationId: conv.id, actor: "agent", body, language: conv.language, createdAt: await this.stamp(),
    });
    return id;
  }

  private async handleTurnDone(interrupted = false) {
    if (this.ended) return;
    const turn = this.agentTurn;
    // The model goes on after a tool result (after a hand-off or opt-out too: the grace timer bounds it).
    if (turn && turn.awaitingContinuation && !interrupted) return;
    await this.finalizeAgentTurn(interrupted ? "interrupted" : "done");
    // A lean test call: the buyer's price question no tool result carried goes in one quiet note.
    if (this.pricePending && !interrupted) this.priceNote();
    // The language lock (audio output): the reply's words, once (Gemini: its late transcript when none came yet).
    if (turn && !interrupted && this.langLock) this.checkSpokenLanguage(turn.id, maskCardNumbers(turn.text).text);
    // Simulation room: the persona's finished line in another language than the session's gets one short note.
    if (turn && !interrupted && this.rolePlay) this.practiceLanguageCheck(turn.id, turn.text);
    // Late transcription of this response (Gemini) goes to its row: the row it stored, or a new one when none.
    this.lateTarget = turn ? (this.lastLine && this.lastLine.turnId === turn.id ? this.lastLine.messageId : "none") : null;
    // W1: the quote's reply on an audio-out model ended: its transcript is checked (after the late one, on Gemini).
    if (turn) this.armAudioFraming(turn);
    // W1: a held quote correction: this reply may have said the totals, or answered the buyer's turn.
    if (turn && !interrupted) this.armHeldCorrection(turn);
    // Text output: the reply's speech may still be playing: the rest waits for its end (afterSpeech).
    if (this.player?.active) {
      this.openerDone = true;
      return;
    }
    this.agentSpeaking = false;
    this.openerDone = true;
    this.openerSaid();
    if (this.pendingEnd) {
      void this.stop(this.pendingEnd);
      return;
    }
    this.setState("listening");
    // The time-limit announcement held while the agent spoke goes now.
    if (this.warnHeld) this.warnLimit();
    // Free recording notice: the ask held while the agent spoke goes now.
    if (this.noticeHeld) this.sendNoticeAsk();
    // W1: a quote correction held while the agent spoke goes now.
    if (this.framingNote) this.sendFramingNote();
    this.outQ?.kick();
    this.startQuiet();
  }

  /**
   * W1 (call wiring v2, audio output): the turn that ended is the quote's reply when it is the first turn since the
   * quote with words or audio (a turn of tool calls only is not). Its check waits for Gemini's late transcript
   * (AUDIO_FRAMING_SETTLE_MS); other models' transcript is complete when the turn ends.
   */
  private armAudioFraming(turn: AgentTurn) {
    const f = this.audioFraming;
    if (!f || f.turnId !== null) return;
    const raw = maskCardNumbers(turn.text.trim()).text;
    if (!raw && !turn.heardAudio) return;
    f.turnId = turn.id;
    f.late = this.lateTarget;
    f.text = raw;
    f.cut = !!this.lastLine && this.lastLine.turnId === turn.id && this.lastLine.cut;
    f.buyerLines = this.buyerLinesStored;
    const gemini = schemaFamilyOf(this.model.modelId) === "gemini";
    this.timer("framing", gemini ? AUDIO_FRAMING_SETTLE_MS : 0, () => void this.enqueue(async () => this.judgeAudioFraming()));
  }

  /**
   * W1: the quote's reply as the transcript has it, checked once, by value (lib/voice-guarded/quote-framing.ts checkQuoteAmounts).
   * A mismatch gets ONE corrective note; no transcript (only a marker, or none): nothing; a reply the buyer cut is
   * judged only on what it said (a total or an item price it did not reach is not missing). W4: every order the
   * seller can set has items, so no item price said at all (by value) is a miss too, in the same one note; an
   * items-only note is not sent once the buyer has started speaking since the reply (the conversation moved on, and
   * lines_spoken answers "how much each?"); with a total missing too, only the total's note goes then.
   */
  private judgeAudioFraming() {
    const f = this.audioFraming;
    if (!f || f.turnId === null || this.ended) return;
    this.audioFraming = null;
    const text = f.text.trim();
    if (!text) {
      this.log.info(voiceLine(this.sessionId, "quote framing: not judged (audio, no transcript)"));
      return;
    }
    // By value, not word for word: a transcript writes "₪9,936" or "five hundred fifty" for amounts said right.
    const check = checkQuoteAmounts(text, { allowed: f.allowedValues, required: f.totalValues, items: f.itemValues });
    if (!check.ok && check.reason === "unclear amount") {
      this.log.info(voiceLine(this.sessionId, "quote framing: not judged (audio, unclear amount)"));
      return;
    }
    if (check.ok || (f.cut && check.reason !== "amount not from the quote")) {
      this.log.info(voiceLine(this.sessionId, `quote framing: ${check.ok ? "ok" : "not judged (cut)"} (audio)`));
      return;
    }
    let reason = check.reason;
    const itemsMissing = reason === "items missing" || reason === "items and total missing";
    // The item-price reminder is off (owner, 1 Dec 2026: it talked over the buyer's answer): the check still runs and
    // is logged, the note never goes; with a total missing too, only the total's correction.
    if (itemsMissing && !(this.limits.quoteItemsReminder ?? QUOTE_ITEMS_REMINDER)) {
      this.log.info(voiceLine(this.sessionId, "quote framing: items missing (not reminded)"));
      if (reason === "items missing") return;
      reason = "total missing";
    } else if (itemsMissing && (this.buyerTurn !== null || this.buyerLinesStored > f.buyerLines)) {
      if (reason === "items missing") {
        this.log.info(voiceLine(this.sessionId, "quote framing: not judged (audio, buyer spoke)"));
        return;
      }
      reason = "total missing";
    }
    this.log.info(voiceLine(this.sessionId, "quote framing: mismatch (audio)"));
    const reasons = reason === "items and total missing" ? "items_missing+total_missing" : reason.replace(/ /g, "_");
    this.trace(`quote framing mismatch reason=${reasons}`);
    if (!f.totalsSay) return;
    const note = `${audioCorrectionNote(f.totalsSay, reason)}${this.spokenLanguage === "en" ? "" : ` ${this.sayIn()}`}`;
    // Only the item prices (the total was right; the reminder turned back on): an add-on, at once as before.
    if (reason === "items missing") return this.sendQuoteCorrection(note, "quote items");
    // A correction: never right after the quote's reply (that is when the buyer answers its closing question). It
    // waits for the buyer's next turn and the agent's reply to it (armHeldCorrection), and is dropped when a reply in
    // between said the quote's totals.
    this.heldCorrection = { note, allowedValues: f.allowedValues, totalValues: f.totalValues, buyerLines: f.buyerLines, check: null };
    this.log.info(voiceLine(this.sessionId, "quote correction: held until after the buyer's turn"));
  }

  /** W1: a quote note goes: through the one output queue (it waits its turn there), or now / after the agent's response. */
  private sendQuoteCorrection(note: string, kind: "quote correction" | "quote items") {
    if (this.outQ) {
      this.outQ.note(kind, () => {
        if (!this.conn || this.ended) return;
        this.noteSent("quote correction", true);
        this.conn.requestResponse(note);
      });
      return;
    }
    this.framingNote = note;
    this.sendFramingNote();
  }

  /**
   * W1: an agent reply ended while a quote correction is held: it is checked (Gemini: after its late transcript, as
   * the quote's reply). A reply with no words (tool calls only) is not one. An earlier check still waiting is judged
   * first, on what it has.
   */
  private armHeldCorrection(turn: AgentTurn) {
    if (!this.heldCorrection) return;
    const raw = maskCardNumbers(turn.text.trim()).text;
    if (!raw && !turn.heardAudio) return;
    if (this.heldCorrection.check) this.judgeHeldCorrection();
    const h = this.heldCorrection;
    if (!h) return;
    h.check = { turnId: turn.id, late: this.lateTarget, text: raw, afterBuyer: this.buyerLinesStored > h.buyerLines };
    const gemini = schemaFamilyOf(this.model.modelId) === "gemini";
    this.timer("correction", gemini ? AUDIO_FRAMING_SETTLE_MS : 0, () => void this.enqueue(async () => this.judgeHeldCorrection()));
  }

  /**
   * W1: the held correction against the reply just checked: the quote's totals said (by value, no amount off the
   * quote): dropped; else, once the reply answers the buyer's turn: sent (once); else it keeps waiting.
   */
  private judgeHeldCorrection() {
    const h = this.heldCorrection;
    if (!h || !h.check || this.ended) return;
    const c = h.check;
    h.check = null;
    this.clearTimer("correction");
    const text = c.text.trim();
    if (text && checkQuoteAmounts(text, { allowed: h.allowedValues, required: h.totalValues }).ok) {
      this.heldCorrection = null;
      this.log.info(voiceLine(this.sessionId, "quote correction: dropped (said meanwhile)"));
      return;
    }
    if (!c.afterBuyer) return;
    this.heldCorrection = null;
    this.log.info(voiceLine(this.sessionId, "quote correction: sent after the buyer's turn and the reply"));
    this.sendQuoteCorrection(h.note, "quote correction");
  }

  /** W1: the corrective note, as a response request (Gemini answers it as a turn): now, or after the agent's response. */
  private sendFramingNote() {
    const note = this.framingNote;
    if (!note || this.ended || !this.conn || this.reconnecting || this.waking || this.standbySince !== null) return;
    if (this.agentMidResponse()) return;
    this.framingNote = null;
    this.noteSent("quote correction", true);
    this.conn.requestResponse(note);
  }

  /**
   * B3 (c): the session's "notice said" from what the first line said (logged either way; written only when it changes).
   * `after`: the verdict on the line answering the ask after the first line (free recording notice). Free recording
   * notice: a first line that did not say it gets one ask (askNotice); a notice said after is never unmarked.
   */
  private async markNotice(said: boolean, why: string, after = false) {
    const check = this.noticeCheck;
    if (!check || !this.loaded) return;
    this.log.info(voiceLine(this.sessionId, `recording notice: ${said ? "said" : "not said"} (${why})`));
    if (after && said) check.saidAfter = true;
    if (said !== check.said && (said || !check.saidAfter)) {
      check.said = said;
      await this.db.update(voiceSessions).set({ recordingNoticeSaid: said }).where(and(eq(voiceSessions.id, this.sessionId), eq(voiceSessions.accountId, this.loaded.account.id)));
    }
    if (!said && !after && check.free && check.ask === null) this.askNotice();
  }

  /** Whether a line said the notice: by meaning with the free recording notice, else the whole sentence (B3 (c)). */
  private noticeIn(line: string): boolean {
    const c = this.noticeCheck;
    if (!c) return false;
    return c.free ? mentionsRecording(line, c.language) === true : lineHasNotice(line, c.notice);
  }

  /**
   * Free recording notice: the first line did not say it: the model is asked once, after that line has finished playing
   * and before the buyer is answered, to say it in its own words (the one output queue: a "must" note; without it, now
   * or once the agent's response has ended, as the time-limit announcement).
   */
  private askNotice() {
    const check = this.noticeCheck;
    if (!check || check.ask !== null || this.ended) return;
    check.ask = "queued";
    this.outNote("recording notice", () => this.sendNoticeAsk());
  }

  private sendNoticeAsk() {
    const check = this.noticeCheck;
    if (!check || check.ask !== "queued") return;
    // Said meanwhile (a late transcript of the first line), or nobody to ask: no response of its own.
    if (check.said || !this.conn || this.ended || this.reconnecting || this.waking || this.standbySince !== null) {
      if (check.said) check.ask = "done";
      this.noticeHeld = false;
      this.outQ?.endSilent("not needed");
      return;
    }
    if (!this.outQ && this.agentMidResponse()) {
      this.noticeHeld = true;
      return;
    }
    this.noticeHeld = false;
    check.ask = "sent";
    this.log.info(voiceLine(this.sessionId, "recording notice: asked after the first line (missing)"));
    this.traceGuard("recording_notice.asked");
    this.noteSent("recording notice", true);
    this.conn.requestResponse(noticeAfterPrompt(this.sayIn()));
  }

  /**
   * Stores the agent's turn: ONE message with the text actually spoken, and its tool calls, like
   * lib/agent/turn.ts. A turn the buyer cut short ends with "…". One stored message per spoken agent turn, in
   * order: a line said again after a cut is a row of its own (the buyer heard both).
   */
  private async finalizeAgentTurn(reason: FinalizeReason = "done") {
    const turn = this.agentTurn;
    if (!turn || !this.loaded) return;
    this.agentTurn = null;
    // What the agent actually said (card numbers masked): the owner reviews calls from this transcript.
    const raw = maskCardNumbers(turn.text.trim()).text;
    // Cut: the model says so, or the turn ends under the agent (a buyer turn, the end of the call) before its final
    // transcript, or after a barge-in. A turn the model completes normally ("done") is whole.
    const cut = !!raw && (reason === "interrupted" || (reason !== "done" && (turn.interrupted || !turn.finalText)));
    const body = cut ? cutLine(raw) : raw;
    this.cutText = cut && reason === "buyer" ? raw : null;
    if (!body && !turn.tools.length) return;
    // Tools with nothing said (the buyer cut in before the first word): no empty line in the thread.
    // The calls go with the agent's next line in this call, or with its last one when the call ends.
    if (!raw && reason !== "stop") {
      this.carriedTools.push(...turn.tools);
      return;
    }
    if (this.carriedTools.length) {
      turn.tools = [...this.carriedTools, ...turn.tools];
      this.carriedTools = [];
    }
    const { conv, account, version, lead } = this.loaded;
    const last = this.lastLine;
    if (!raw && last) {
      await this.db.insert(toolCalls).values(turn.tools.map((p, i) => ({
        accountId: account.id, conversationId: conv.id, messageId: last.messageId, sequence: last.tools + i + 1, name: p.name,
        input: (p.input && typeof p.input === "object" ? p.input : {}) as Record<string, unknown>,
        result: p.r.result, outcome: p.r.outcome, rule: p.r.rule ?? null,
      })));
      this.lastLine = { ...last, tools: last.tools + turn.tools.length };
      // The trace: these tools belong to that line's record (fire-and-forget).
      this.traceLateTools(last.messageId, turn.tools);
      return;
    }
    const toolRows = (messageId: string, from: number) => turn.tools.map((p, i) => ({
      accountId: account.id, conversationId: conv.id, messageId, sequence: from + i + 1, name: p.name,
      input: (p.input && typeof p.input === "object" ? p.input : {}) as Record<string, unknown>,
      result: p.r.result, outcome: p.r.outcome, rule: p.r.rule ?? null,
    }));
    const messageId = randomUUID();
    const now = await this.stamp();
    await atomic(this.db, (q) => [
      q.insert(messages).values({
        // Simulation room: the AI buyer's line on a practice call (no agent version: not the agent's words).
        id: messageId, accountId: account.id, conversationId: conv.id, actor: this.rolePlay?.modelActor ?? "agent", body, language: lineLanguage(body, conv.language), agentVersionId: this.rolePlay ? null : version.id,
        voiceSessionId: this.sessionId, spokenAtMs: turn.startMs, answerMs: turn.answerMs, createdAt: now,
      }),
      ...(turn.tools.length ? [q.insert(toolCalls).values(toolRows(messageId, 0))] : []),
      q.update(conversations).set({ updatedAt: now }).where(and(eq(conversations.id, conv.id), eq(conversations.accountId, account.id))),
      // A new lead becomes agent-handled, only while the conversation is still open (Simulation room: never on practice).
      ...(this.rolePlay ? [] : [q.update(leads).set({ status: "agent_handling", lastActivityAt: now }).where(and(
        eq(leads.id, lead.id), eq(leads.accountId, account.id), eq(leads.status, "new"),
        exists(q.select({ id: conversations.id }).from(conversations).where(and(eq(conversations.id, conv.id), eq(conversations.status, "open")))),
      ))]),
    ]);
    // The trace: this line's record, written off the call's path (never awaited; a failure leaves the line as stored).
    this.traceRow(messageId, turn.tools);
    this.agentMessages++;
    this.firstLineStored = true;
    // B3 (c): the first line said the recording notice (whole, before any cut): marked on the session now.
    if (this.noticeCheck && this.noticeCheck.messageId === null && raw) {
      this.noticeCheck.messageId = messageId;
      await this.markNotice(this.noticeIn(raw), cut ? "cut" : "first line");
    } else if (this.noticeCheck?.ask === "sent" && this.noticeCheck.afterId === null && raw) {
      // Free recording notice: the agent's line answering the ask decides (said only when it mentions recording).
      this.noticeCheck.afterId = messageId;
      this.noticeCheck.ask = "done";
      await this.markNotice(this.noticeIn(raw), "after", true);
    }
    if (raw) this.lastLine = { messageId, turnId: turn.id, raw, cut, tools: turn.tools.length, startMs: turn.startMs };
    // Text output: the reply handed to the speaker has its row now (its first audio and a cut update it).
    if (this.speaker) for (const r of this.rtReplies.values()) if (r.turn === turn) r.messageId = messageId;
    if (body) this.lines.push({ role: "agent", text: body });
    this.send({ t: "transcript", id: turn.id, role: "agent", text: body, final: true, atMs: turn.startMs });
  }

  // -------------------------------------------------------------------------
  // Reconnect
  // -------------------------------------------------------------------------

  /**
   * The provider sent an error before the call's first audio on this connection: its session setup was refused.
   * ONE retry with the smallest config that still carries the instructions and tools (`safe`); a second refusal
   * ends the call (model_rejected_session, with the provider's error in endDetail).
   */
  private async afterSetupRejected(why: string, gen: number) {
    if (this.ended || this.reconnecting || gen !== this.gen) return;
    // Queued: the refused connection is the current one now (its setup may race the error event).
    const sent = this.conn?.sessionFields?.join(",") ?? "?";
    (this.log.error ?? this.log.warn).call(this.log, voiceLine(this.sessionId, `provider rejected the session setup: ${why} sent=${sent}`));
    // ElevenLabs Realtime: a refusal that names the tools goes straight to the retry without them.
    const blamesTools = /\btools?\b|function/i.test(why);
    if (this.earlyRetryUsed && !this.canDropTools()) {
      this.fail("error", "model_closed_early", "model_rejected_session");
      return;
    }
    await this.reconnect(true, { dropTools: blamesTools });
  }

  /**
   * L: this call's sessions carry the transcription language hint (test calls on GPT-Realtime, until refused once).
   * Simulation room: a practice call has ONE fixed language, so it sends the hint too (without switch_language).
   */
  private sendsTranscriptionHint(): boolean {
    return (!!this.callLanguages || !!this.rolePlay) && isOpenAiVoiceModel(this.model.modelId) && !this.transcriptionHintOff;
  }

  /**
   * ElevenLabs Realtime only, once per call: a last retry without tools, so a provider that refuses our tools still
   * gives a call that shows its voice and latency (the agent then cannot look anything up or quote; loud in the log and
   * on the call card). Never for the other families: they run with their playbook and tools or not at all.
   */
  private canDropTools(): boolean {
    return isElevenRealtimeModel(this.model.modelId) && !this.toolsDropped;
  }

  /**
   * The provider is going away or dropped: ONE fresh connection within reconnectMs, with a recap; else the call ends.
   * `early`: the model closed this session before it said anything. That is never a normal end: ONE retry with
   * only the session fields proven on this model family; if that fails too, the call ends with model_closed_early.
   * A call whose opening line was never spoken starts again with the opener.
   */
  private async reconnect(early = false, o: { dropTools?: boolean } = {}) {
    if (this.ended || this.reconnecting || !this.loaded) return;
    let droppingTools = false;
    // L: a first setup that carried the transcription language hint is retried once as it was, without the hint, before
    // the safe retry (the hint is the one new field; the safe retry would cost the call its transcription).
    const withoutHint = early && !this.earlyRetryUsed && !this.safeConfig && this.sendsTranscriptionHint();
    if (withoutHint) {
      this.transcriptionHintOff = true;
      this.log.warn(voiceLine(this.sessionId, "transcription language hint refused: retried without it"));
    } else if (early) {
      // ElevenLabs Realtime: full → safe → safe without tools (or straight to it when the refusal named the tools).
      droppingTools = this.canDropTools() && (this.earlyRetryUsed || o.dropTools === true);
      if (this.earlyRetryUsed && !droppingTools) {
        this.fail("error", "model_closed_early", "model_closed_early");
        return;
      }
      this.earlyRetryUsed = true;
      this.safeConfig = true;
      if (droppingTools) {
        this.toolsDropped = true;
        this.log.warn(voiceLine(this.sessionId, `${TOOLS_REJECTED_LINE} (${this.model.modelId}; the agent cannot look anything up or quote on this call)`));
      }
    } else {
      if (this.reconnectUsed) {
        this.fail("connection_lost", "connection_lost", "model_closed");
        return;
      }
      this.reconnectUsed = true;
    }
    this.reconnecting = true;
    this.setState("reconnecting");
    this.closeModel();
    // A new connection: the after-question guard starts over.
    this.afterQReset(false);
    this.afterQDoneFor = null;
    await this.finalizeAgentTurn("stop");
    // Text output: a reply already handed to our speaker goes on playing (the model is not needed for it).
    if (!this.player?.active) this.agentSpeaking = false;
    const fresh = early && !this.openerDone && !this.lastLine;
    // PIN_VOICE_NAME off only: the retry left our pinned default voice out (the model's own default).
    const droppedVoice = !PIN_VOICE_NAME && early && !withoutHint && !this.speaker && !resolveVoiceSettings(this.loaded.version.voiceSettings).voice && schemaFamilyOf(this.model.modelId) !== "gemini" && !!callVoice(null, this.model.modelId);
    const what = withoutHint ? "retry without transcription language hint" : early ? (droppingTools ? "retry without tools" : droppedVoice ? "retry without pinned default voice" : "retry after early close") : "reconnect";
    const opened = await this.openModel({ resumed: !fresh }, this.limits.reconnectMs, what);
    if (!opened || this.ended) {
      opened?.conn.close();
      this.reconnecting = false;
      if (!this.ended) early ? this.fail("error", "model_closed_early", "model_closed_early") : this.fail("connection_lost", "connection_lost", "model_closed");
      return;
    }
    this.modelUp(opened.conn);
    this.reconnecting = false;
    this.setState("listening");
    // The snapshot shows the voice now in effect ("model default" after the pinned one was dropped).
    // Also after the tools were dropped: the snapshot's toolsOff (the call card's "Tools: not available on this model").
    if (droppedVoice || droppingTools) await this.db.update(voiceSessions).set({ settings: this.settingsSnapshot() }).where(eq(voiceSessions.id, this.sessionId));
    // The opening line was never heard: the retried session says it.
    if (fresh && this.greetingHeld()) {
      // A held greeting: the retried session waits for the page's release like the first one (sendOpener uses it).
      this.trace("model reconnected while the greeting is held: the opener still waits for the page");
    } else if (fresh) {
      // The retried session says the opening now; a first one still waiting for the browser is not sent as well.
      this.pendingOpener = null;
      this.clearTimer("ready");
      this.outNote("opener (retry)", () => {
        this.noteSent("opener (retry)", true);
        opened.conn.requestResponse(opened.openerPrompt);
      });
    }
    else this.startQuiet();
  }

  // -------------------------------------------------------------------------
  // End
  // -------------------------------------------------------------------------

  /**
   * The call's final row: status, end time, figures and endDetail, written as soon as the end starts for a dropped
   * browser (lib/voice/socket.ts keeps the function alive for it). A write that fails, or hangs past
   * FINAL_WRITE_TIMEOUT_MS, is tried once more; if that fails too the row stays live and the stale close ends it at
   * its last heartbeat (lib/voice/service.ts). Status-guarded: never over a row already ended (by the stale close),
   * except a row ended from elsewhere ("End that call"), which gets the call's real figures. Never throws.
   */
  private async writeFinalRow(reason: VoiceEndReason): Promise<FinalRow> {
    const figures = this.callFigures();
    const { connected, durationSec, activeSec, costMicros } = figures;
    let { usage } = figures;
    // How it ended, technically: stored with the figures so a failed call can be read without logs.
    const endDetail: VoiceEndDetail = {
      by: this.endBy ?? BY_REASON[reason] ?? "error",
      ...(this.clientClose ? { clientClose: this.clientClose } : {}),
      ...(this.modelClose ? { modelClose: this.modelClose } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
    usage = usage ? { ...usage, endDetail } : ({ ...EMPTY_USAGE, endDetail } as VoiceCallUsageRecord);
    this.endAfterQDrop("stop");
    this.log.info(voiceLine(this.sessionId, `ended reason=${reason} code=${this.errorCode ?? "-"} durationSec=${durationSec} activeSec=${activeSec} by=${endDetail.by}`
      + `${this.clientClose ? ` client=${this.clientClose.code ?? "-"}/"${this.clientClose.reason}"` : ""}${this.modelClose ? ` model=${this.modelClose.code ?? "-"}/"${this.modelClose.reason}"@${this.modelClose.msAfterConnect ?? "?"}ms` : ""}`
      + `${this.diagnostics.size ? ` diagnostics=${[...this.diagnostics].map(([k, n]) => `${k}:${n}`).join(",")}` : ""}${this.profile ? ` engine=${this.profile.engine}` : ""}`
      + `${this.afterQDrops ? ` afterQ=${this.afterQDrops}` : ""}`));
    const answerMsAvg = this.answerMsAvg();
    const rtu = (usage as { rtEleven?: RtElevenUsage }).rtEleven;
    if (rtu) {
      const ms = (v: number | null) => (v === null ? "-" : `${v}ms`);
      this.log.info(voiceLine(this.sessionId, `trace t=${this.offsetMs()} rt summary turns=${rtu.turns} median think=${ms(rtu.medianThinkMs)} speak=${ms(rtu.medianSpeakMs)} total=${ms(rtu.medianAnswerMs)} toolRounds=${rtu.medianToolRounds ?? "-"} dropped=${rtu.droppedTexts}${this.afterQDrops ? ` afterQ=${this.afterQDrops}` : ""} bargeIns=${rtu.bargeIns} chars=${rtu.spokenChars} speakModel=${rtu.speakModel || "-"} costMicros=${costMicros} (realtime ${rtu.realtimeCostMicros} + speak ${rtu.speakCostMicros}${rtu.speakRateKnown ? "" : ", speech rate unknown"})`));
    }
    const set = {
      status: "ended" as const, endedAt: new Date(this.clock.now()), endReason: reason, errorCode: this.errorCode, durationSec,
      usage, costMicros, answerMsAvg, providerSessionId: this.providerSessionId,
    };
    // Ended from elsewhere ("End that call", not a stale close): the call's real figures replace the estimate.
    const where = this.endedExternally
      ? and(eq(voiceSessions.id, this.sessionId), sql`coalesce(${voiceSessions.usage}->'endDetail'->>'by', '') <> 'relay_gone'`)
      : and(eq(voiceSessions.id, this.sessionId), ne(voiceSessions.status, "ended"));
    let ended = false;
    for (let attempt = 1; attempt <= 2 && !ended; attempt++) {
      try {
        const rows = await this.withTimeout(this.db.update(voiceSessions).set(set).where(where).returning({ id: voiceSessions.id }), FINAL_WRITE_TIMEOUT_MS);
        ended = rows.length > 0;
        if (!ended) {
          this.log.warn(voiceLine(this.sessionId, "final row write: the row was already ended (kept as it is)"));
          break;
        }
      } catch (e) {
        (this.log.error ?? this.log.warn).call(this.log, voiceLine(this.sessionId, `final row write failed (attempt ${attempt} of 2): ${errorSummary(e)}${attempt === 2 ? "; left to the stale close" : ""}`));
      }
    }
    return { connected, ended, durationSec, costMicros, answerMsAvg };
  }

  /** Rejects after `ms` (the call's clock) if `p` has not settled: a hung query does not hold the end. */
  private withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const t = this.clock.setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
      p.then((v) => { this.clock.clearTimeout(t); resolve(v); }, (e) => { this.clock.clearTimeout(t); reject(e); });
    });
  }

  /**
   * The end of the call, after the row: the last turn (and tool calls still waiting for a line), the end line in
   * the thread, and `ended` to the browser. `row`: the final row write when it started first (a dropped browser).
   */
  private async finish(reason: VoiceEndReason, rowFirst: Promise<FinalRow> | null) {
    const storeLast = async () => {
      try {
        // Test calls: a request for a person the call never handed to the team is handed now (stored with the last turn).
        await this.withTimeout(this.handOffPromised(), FINAL_WRITE_TIMEOUT_MS).catch((e) => {
          (this.log.error ?? this.log.warn).call(this.log, voiceLine(this.sessionId, `hand-off at the end of the call: ${errorSummary(e)}`));
        });
        await this.finalizeAgentTurn("stop");
        // Tool calls still waiting for a line go with the call's last line.
        if (this.carriedTools.length) {
          this.ensureAgentTurn();
          await this.finalizeAgentTurn("stop");
        }
      } catch (e) {
        (this.log.error ?? this.log.warn).call(this.log, voiceLine(this.sessionId, `could not store the last turn: ${errorSummary(e)}`));
      }
    };
    let row: FinalRow;
    if (rowFirst) {
      row = await rowFirst;
      await storeLast();
    } else {
      await storeLast();
      row = await this.writeFinalRow(reason);
    }
    const { durationSec, costMicros, answerMsAvg } = row;
    // The end line only when this write ended the row: a row the stale close ended has its own line, and one it
    // could not end is left to the stale close (which adds it).
    // And only for a call in which something was said: one that never connected gets no "0:00" line (lib/voice/call-lines.ts).
    if (row.connected && row.ended && this.loaded && await callHasLines(this.db, this.loaded.account.id, this.sessionId).catch(() => true)) {
      // Like the other operational notes in a thread (system messages): when and how long.
      const { conv, account } = this.loaded;
      try {
        await this.db.insert(messages).values({
          accountId: account.id, conversationId: conv.id, actor: "system", body: CALL_ENDED_TEXT(durationSec), language: "en", createdAt: await this.stamp(),
        });
      } catch (e) {
        (this.log.error ?? this.log.warn).call(this.log, voiceLine(this.sessionId, `could not store the end line: ${errorSummary(e)}`));
      }
    }
    // The call is over (the engine stopped, its last line stored): a conversation still without an agent message (nothing
    // was said: a hang-up before the first word, not started, a refused or failed model, an error) gets the written
    // opener, so the chat is never empty. A spoken or cut opener, or a continuation, leaves it as it is. Before `ended`,
    // so the chat the browser shows next has it. Only a call that loaded its conversation (passed the gates): a call
    // that failed before that may not own the session (not_pending) or is gated (paused, closed, at the spend cap).
    if (this.loaded) {
      const { session, conv, account } = this.loaded;
      await this.withTimeout(writtenOpenerAfterCall(this.db, {
        sessionId: this.sessionId, accountId: account.id, conversationId: conv.id, skip: session.isTest || this.continuingCall,
      }, { fn: this.writtenOpener, log: this.log }), FINAL_WRITE_TIMEOUT_MS).catch((e) => {
        (this.log.error ?? this.log.warn).call(this.log, voiceLine(this.sessionId, `written opener after the call: ${errorSummary(e)}`));
      });
    } else {
      this.log.info(voiceLine(this.sessionId, writtenOpenerLine(false)));
    }
    this.send({ t: "ended", reason, durationSec, costMicros, answerMsAvg });
    this.state = null;
    this.setState("ended");
    await this.finishRecording();
  }

  /**
   * The recording's last chunk (up to the end of the call), then its state on the row: saved when any chunk is
   * stored, failed when none could be. Bounded, never throws; a chunk still being written when the function stops
   * is simply missing (the chunks before it play).
   */
  private async finishRecording() {
    const rec = this.recorder;
    if (!rec) return;
    try {
      if (this.notStarted) {
        // A held greeting never released: nothing was said (the recording line neither), so nothing is kept and the
        // next call of this conversation still says the line.
        await this.withTimeout(rec.finish(0), RECORDING_FINISH_TIMEOUT_MS);
        await this.db.update(voiceSessions).set({ recordingState: "off", recordingNoticeSaid: false, recordingChunks: 0, recordingBytes: 0, recordingSec: 0 })
          .where(eq(voiceSessions.id, this.sessionId));
        this.log.info(voiceLine(this.sessionId, "recording dropped: the call never started"));
        return;
      }
      const p = await this.withTimeout(rec.finish(this.endedAtMs ?? this.offsetMs()), RECORDING_FINISH_TIMEOUT_MS);
      await this.db.update(voiceSessions).set({ recordingState: p.chunks > 0 ? "saved" : "failed", recordingChunks: p.chunks, recordingBytes: p.bytes, recordingSec: p.sec })
        .where(eq(voiceSessions.id, this.sessionId));
      this.log.info(voiceLine(this.sessionId, `recording ${p.chunks > 0 ? "saved" : "failed"}: chunks=${p.chunks} bytes=${p.bytes} sec=${p.sec}${p.failed ? ` failed=${p.failed}` : ""}`));
    } catch (e) {
      (this.log.error ?? this.log.warn).call(this.log, voiceLine(this.sessionId, `recording not finished: ${errorSummary(e)}`));
    }
  }
}
