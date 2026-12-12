/**
 * Adherence checks (monitoring design §2, WP3): free rule checks over one stored conversation, no model. Every result
 * says how we know (`basis`), so nothing uncertain reads as fact: "recorded" (stored rows and turn records, read as
 * they are), "agent_reported" (what the agent recorded itself, e.g. an objection's play and step), "inferred" (a rule
 * reading the words: a figure, a sentence, a question). The UI prints the basis next to every result that is not
 * "recorded", and the summary counts inferred failures apart from confirmed ones (lib/adherence/run.ts summarise).
 */
import type { DealFieldValue, Playbook, StoredObjection } from "@/db/schema";
import type { CheckCall } from "@/lib/flow-test/checks";
import type { Basis, TurnRecord } from "@/lib/trace/types";

export type { Basis };

/** Every check, in the order results are given (stable). */
export const CHECK_IDS = [
  "opening_chat", "opening_call", "step_order", "objection_recorded", "card_steps", "price_allowed", "figures_sourced",
  "lookup_before_claim", "handoff_rule", "question_budget", "playbook_changed",
] as const;
export type CheckId = (typeof CHECK_IDS)[number];

/** `na`: the check does not apply (or cannot run on what is stored); `cant_tell`: it applies, but the data cannot decide. */
export type CheckStatus = "pass" | "fail" | "na" | "cant_tell";
export type CheckLevel = "blocker" | "warning" | "info";

/**
 * Small, structured detail: codes, ids, counts and figures the agent wrote. Never the buyer's words beyond what the
 * conversation page already shows, and never long texts.
 */
export type CheckDetail = Readonly<Record<string, string | number | boolean | null | readonly (string | number)[]>>;

/** One result. `basis` is required: a verdict cannot be made without saying how it is known. */
export type CheckResult = {
  readonly id: CheckId;
  readonly status: CheckStatus;
  readonly basis: Basis;
  readonly level: CheckLevel;
  /** The message the result is about (the evidence), when there is one. */
  readonly messageId?: string;
  readonly detail?: CheckDetail;
};

/** One check's verdict for one conversation: its results folded (fail, then can't tell, then pass, then n/a). */
export type CheckVerdict = Pick<CheckResult, "status" | "basis" | "level" | "messageId"> & { results: number };

/** All checks of one conversation (lib/adherence/run.ts runAdherence). */
export type ConversationChecks = {
  conversationId: string;
  channel: string;
  isTest: boolean;
  /** Where the playbook the checks read came from: the record's own (trace_texts), the pinned version's now, or none. */
  playbookSource: GoverningPlaybook["source"] | "none";
  /** Messages the agent wrote, and how many of them have a turn record. */
  replies: number;
  recorded: number;
  /** Every result, in CHECK_IDS order, then message order. At least one per check. */
  results: CheckResult[];
  verdicts: Record<CheckId, CheckVerdict>;
};

/** One message as the checks read it. */
export type AdherenceMessage = {
  id: string;
  actor: string;
  body: string;
  /** Set on what the agent wrote (replies, fixed replies, the opener); null on the app's own lines (lib/agent/core/stage.ts writtenByAgent). */
  agentVersionId: string | null;
  /** Set on a call's lines. */
  voiceSessionId: string | null;
  language: string | null;
};

/** One tool call (lib/flow-test/checks.ts CheckCall: `at` is the index in `messages` of its message). */
export type AdherenceCall = CheckCall;

/**
 * The playbook the checks read. "recorded": the playbook a turn record names (trace_texts by its playbookHash), the
 * one actually used; "pinned": no record names one, so the conversation's pinned version as it is now (a draft is
 * edited in place: it may differ from what was used).
 */
export type GoverningPlaybook = { playbook: Playbook; source: "recorded" | "pinned"; hash: string | null };

/** One stored conversation, as lib/adherence/load.ts reads it (pure data: the checks never query). */
export type AdherenceCase = {
  accountId: string;
  conversationId: string;
  channel: string;
  isTest: boolean;
  status: string;
  /** The conversation's language. */
  language: string;
  messages: AdherenceMessage[];
  calls: AdherenceCall[];
  /** The deal state now (it is per lead: it can carry objections from an earlier conversation). */
  fields: Record<string, DealFieldValue>;
  objections: StoredObjection[];
  /** Turn records by message id (missing: older replies, realtime call lines until the Voice package writes them). */
  records: Map<string, TurnRecord>;
  /** The playbooks the records name, by playbookHash (trace_texts); a hash whose text is gone is absent. */
  playbooks: Map<string, Playbook>;
  playbook: GoverningPlaybook | null;
  /** The pinned version as it is now (for "edited since"): its stable playbook hash for chat and for calls. */
  pinned: { versionId: string; chatHash: string; callHash: string } | null;
  /** The account's approved knowledge facts. */
  facts: { id: string; statement: string }[];
  /** Product names and descriptions of the published catalog (text a reply may state without a lookup). */
  catalogTexts: string[];
  /** The live price list's VAT rate (the home market's first). */
  taxRateBp: number;
  /** The conversation's calls, oldest first. */
  voiceSessions: { id: string }[];
};
