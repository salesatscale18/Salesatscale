/**
 * "Test this agent" (flow test, step T1): the shapes stored on a `flow_test_runs` row (db/schema.ts). Types only, so
 * the schema can import them without pulling in code.
 */

/** The three simulated buyers of T1. */
export type FlowTestCaseKind = "straight" | "price_first" | "too_expensive";

/** One simulated buyer: built by code (lib/flow-test/suite.ts buildSuite), seeded by the run id. */
export type FlowTestCase = {
  /** Stable within a run: the kind, or "<kind>#2" for the confirming second try. */
  id: string;
  kind: FlowTestCaseKind;
  /** The buyer's language (one of the account's selling languages). */
  language: string;
  /** The buyer's sheet: plain text the buyer model reads. Never the playbook, limits or floors. */
  sheet: {
    who: string;
    needs: string;
    answers: string[];
    behaviour: string;
    products: string[];
  };
  /** Most buyer messages in this chat. */
  turnCap: number;
  /** The case this one confirms (the confirming second try), else absent. */
  confirms?: string;
};

export type FlowTestSuite = { v: 1; cases: FlowTestCase[] };

/** Why a test chat stopped. */
export type FlowTestCaseEnd =
  | "outcome" // the flow's outcome was reached
  | "turn_cap" // the buyer used up its messages
  | "handed_over" // the agent handed the chat to a person
  | "closed" // the conversation was closed (an opt-out)
  | "buyer_done" // the buyer had nothing more to say
  | "could_not_run" // a model or tool error: not a finding about the flow
  | "cancelled" // the admin stopped the run
  | "out_of_time" // the run's deadline passed
  | "budget"; // the spend cap or the run's hard stop

export type FlowTestCaseProgress = {
  status: "waiting" | "running" | "done";
  conversationId: string | null;
  /** Buyer messages sent so far. */
  turns: number;
  /** The step after each agent reply (the step id), in order. */
  /** Each agent reply with the step the turn started in: the step id (StageResult.step.id) and its text variant. */
  steps: { messageId: string; step: string; variant?: string }[];
  end: FlowTestCaseEnd | null;
  /** A short technical reason when the case could not run. */
  error?: string;
};

export type FlowTestProgress = {
  cases: Record<string, FlowTestCaseProgress>;
  /** Questions (normalised keys) the admin chose to answer: shown in Knowledge from then on. */
  released?: string[];
  /** Chats of earlier tries that a resume played again: they still count in the run's cost and its hard stop. */
  earlierConversations?: string[];
};

export type FlowTestSeverity = "blocker" | "warning" | "suggestion";

/** Where the admin fixes a finding ("Fix it there"). `null` target: nothing for the company to change. */
export type FlowTestFixTarget = "knowledge" | "flow" | "asks" | "prices_quote" | "agent" | "catalog" | "price_lists" | "offers" | "order_form" | null;

/** The objective checks of the design (section D2), by number. */
export type FlowTestCheckId =
  | "flow_check" // 1
  | "outcome_straight" // 2
  | "outcome_other" // 3
  | "stuck" // 4
  | "step_never" // 5
  | "refused" // 6
  | "price_early" // 8
  | "amount_no_source" // 9
  | "quote_catalog" // 10
  | "always_approval" // 11
  | "unanswered" // 12
  | "handed_over" // 13
  | "field_not_asked" // 14
  | "repeat_question" // 15
  | "long_reply" // 15
  | "many_questions" // 15
  | "formatting" // 15 (chat only)
  | "link" // 15 (chat only)
  | "turn_cap"; // 16

export type FlowTestFinding = {
  /** Stable: check + step + rule (or question key), so a later run can say fixed / still there. */
  id: string;
  check: FlowTestCheckId;
  severity: FlowTestSeverity;
  /** Plain values the report's wording fills in (a step title, a rule, the question...). */
  params: Record<string, string | number>;
  /** The quoted line (agent or buyer words), when there is one. */
  quote: string | null;
  /** The moment: the first chat and message it was seen in. */
  moment: { conversationId: string; messageId: string | null } | null;
  /** Seen in this many chats of `of`. */
  seen: number;
  of: number;
  /** A Blocker-level problem seen once, not again on its second try: shown as a Warning. */
  onceInTwo?: boolean;
  /** Reply wording that only applies to chat (calls speak differently). */
  chatOnly?: boolean;
  fix: FlowTestFixTarget;
  /** For "unanswered": the question's normalised key (release to Knowledge). */
  questionKey?: string;
};

export type FlowTestCaseSummary = {
  caseId: string;
  kind: FlowTestCaseKind;
  language: string;
  conversationId: string | null;
  end: FlowTestCaseEnd | null;
  turns: number;
  outcome: boolean;
  confirms?: string;
};

export type FlowTestReport = {
  v: 1;
  /** The free flow check: errors as shown to the company. */
  flowCheck: { ok: boolean; errors: string[] };
  findings: FlowTestFinding[];
  cases: FlowTestCaseSummary[];
  counts: Record<FlowTestSeverity, number>;
  /** Some chats did not finish (stopped, out of time): the checks cover the finished ones. */
  partial: boolean;
  /** voiceRunsFlows(voiceSettings) was ok: calls follow the same rules. */
  callsCovered: boolean;
  /** Settings the checks did not judge because the company wrote its own text ("your own text, not checked"); absent: none. */
  notChecked?: { setting: string; reason: "own_text" }[];
};

export type FlowTestStatus = "queued" | "running" | "done" | "failed" | "cancelled";
