/**
 * One agent trace (monitoring design §1, WP1): what governed one agent message and what happened in its turn, written
 * next to the message in `turn_records` (db/schema.ts). The record never changes what the model reads: it is built
 * after the reply is stored, from values the turn already had (lib/trace/build.ts), and a recorder failure leaves the
 * reply as sent (lib/agent/turn.ts).
 *
 * `record` is kept as long as the conversation; `heavy` (what the model read this turn: the per-turn context and each
 * tool result as the model got it) holds buyer data and expires after the account's keep period (lib/trace/retention.ts).
 * Full stable texts (the stable prompt, the playbook) are kept once per hash in `trace_texts` (lib/trace/store.ts).
 */

export const TURN_RECORD_V = 1 as const;

/** How we know a thing. The UI prints this label next to anything not "recorded". */
export type Basis = "recorded" | "agent_reported" | "inferred";

export type TurnRecordKind = "reply" | "opener" | "fixed" | "failed";

/**
 * Where an opening's question came from. `playbook_question`: the seller's opening question, written in the chat's
 * language; `general_question`: the platform's general question (none written in that language, lib/agent/core/opener.ts);
 * `whatsapp_template`: the approved WhatsApp opening template (no playbook question); `continuing`: the continuation line
 * of a chat the agent already had with the lead; `welcome_prompt`: a fresh call's welcome (WP5); `none`: no opening.
 */
export type OpeningSource = "playbook_question" | "general_question" | "whatsapp_template" | "welcome_prompt" | "continuing" | "none";

export type GuardKind =
  | "tool_refused" | "tool_failed" | "figures_rewrite" | "figures_removed" | "figures_handoff"
  | "model_refusal" | "empty_retry" | "model_retry" | "max_rounds" | "fixed_reply" | "link_appended"
  | "voice"; // voice: `code` names it

export type TurnGuard = { kind: GuardKind; code?: string; tool?: string; rule?: string; detail?: string };

export type TurnStep = {
  id: string; kind: string; number: number; label: string; variant?: string;
  paused: boolean; pricesAllowed: boolean; missingForQuote: string[];
  /**
   * The step's own open questions (steps manager WP4), only in a chat turn whose step's questions differ from the
   * default homes (a company moved a question): what the stage line N1 listed. Absent otherwise (older records too).
   */
  questions?: { notAsked: string[]; askedOnce: string[] };
};

export type TurnCard = {
  play: string; own: boolean; stepsOffered: number[]; stepsTaken: number[];
  approvedAnswers: number; playFacts: number;
};

export type TurnKnowledge = {
  query: string;
  facts: { id: string; sourceId: string | null; locator: string | null; label: string | null }[];
};

export type TurnRecord = {
  v: typeof TURN_RECORD_V;
  kind: TurnRecordKind;
  channel: "chat" | "call";
  governed: {
    /** Null only when the message has no agent version (never for the kinds written today). */
    agentVersionId: string | null;
    versionNumber: number | null;
    /** The version's status when the message was written (agent_version_status: draft | testing | live | retired). */
    versionStatus: string | null;
    /** sha256(stable({playbook, model, effort[, voiceSettings on calls]})); the stable JSON is in trace_texts (kind "playbook"). */
    playbookHash: string;
    /** "chat-v2" | "chat-v1" | "call-turn" | "voice-…" (WP5) | "fixed" (no model call) | "opener" (a template, no model call). */
    promptCode: string;
    /** VERCEL_GIT_COMMIT_SHA's first 7 characters, or "dev". */
    build: string;
    /** sha256 of system[0] (a call: its instructions); text in trace_texts (kind "instructions"). "" when no model was called. */
    stableHash: string;
    /** sha256 of system[1] as sent; the text (card numbers masked) only in `heavy`. */
    contextHash: string | null;
    /** sha256 of the tool list as sent (the same key as lib/agent/llm.ts toolsKey). "" when no model was called. */
    toolsHash: string;
  };
  /** The step at turn start (lib/agent/core/stage.ts deriveStage, the same inputs as the turn's stage block). */
  step: TurnStep | null;
  parts: {
    /** An opener record, or the first line of a call (WP5). */
    opening: { source: OpeningSource; expected?: string; language?: string } | null;
    /** The open objection at turn start. */
    openObjection: { play: string | null; stepsTaken: number[]; attempts: number } | null;
    /** The objection cards the model was given this turn (update_deal_state results as the model read them). */
    cards: TurnCard[];
    /** Approved answers to objections and play facts in the stable prompt the model read. */
    approvedAnswersInStable: number;
    playFactsInStable: number;
  };
  /** The last objection the agent saved this turn (basis: agent_reported). */
  objection: {
    play: string; step: number | null; attempt: boolean; status: string;
    stepsUsed: number[]; attempts: number; repeatSave: boolean;
  } | null;
  knowledge: TurnKnowledge[];
  guards: TurnGuard[];
  model: {
    id: string; effort?: string; rounds: number;
    tokens: { in: number; out: number; cacheRead: number; cacheWrite: number } | null;
  };
  /** Calls: answerMs / spokenAtMs stay on messages. */
  ms: { total: number; model: number; tools: number } | null;
  /** A failed turn: the error's name (e.g. "EmptyReplyError", "AiBudgetError"). Absent otherwise. */
  error?: string;
};

/** Retained for a limited time (lib/trace/retention.ts): what the model read. */
export type TurnHeavy = { context: string; results: { sequence: number; name: string; view: unknown }[] };
