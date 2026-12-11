/**
 * Running the adherence checks over one conversation, and counting them over many (pure). Package 4 (the Quality
 * tab) loads cases (lib/adherence/load.ts), runs them here and shows `summarise`; nothing is stored.
 */
import { agentWritten } from "@/lib/flow-test/checks";
import {
  checkCardSteps, checkFiguresSourced, checkHandoffRule, checkLookupBeforeClaim, checkObjectionRecorded, checkOpeningCall, checkOpeningChat,
  checkPlaybookChanged, checkPriceAllowed, checkQuestionBudget, checkStepOrder, result,
} from "./checks";
import { CHECK_IDS, type AdherenceCase, type Basis, type CheckId, type CheckLevel, type CheckResult, type CheckStatus, type CheckVerdict, type ConversationChecks } from "./types";

export const CHECKS: Record<CheckId, (c: AdherenceCase) => CheckResult[]> = {
  opening_chat: checkOpeningChat,
  opening_call: checkOpeningCall,
  step_order: checkStepOrder,
  objection_recorded: checkObjectionRecorded,
  card_steps: checkCardSteps,
  price_allowed: checkPriceAllowed,
  figures_sourced: checkFiguresSourced,
  lookup_before_claim: checkLookupBeforeClaim,
  handoff_rule: checkHandoffRule,
  question_budget: checkQuestionBudget,
  playbook_changed: checkPlaybookChanged,
};

const STATUS_RANK: Record<CheckStatus, number> = { fail: 3, cant_tell: 2, pass: 1, na: 0 };
/** How certain a basis is: a confirmed failure outranks an agent-reported one, which outranks an inferred one. */
const BASIS_RANK: Record<Basis, number> = { recorded: 2, agent_reported: 1, inferred: 0 };
const LEVEL_RANK: Record<CheckLevel, number> = { blocker: 2, warning: 1, info: 0 };

/**
 * One check's results folded into its verdict: the worst status (fail, then can't tell, then pass, then n/a); for a
 * failure the most certain basis among the failures, otherwise the least certain one; the highest level of that status.
 */
export function verdictOf(results: readonly CheckResult[]): CheckVerdict {
  if (!results.length) return { status: "na", basis: "recorded", level: "info", results: 0 };
  const status = results.reduce<CheckStatus>((s, r) => (STATUS_RANK[r.status] > STATUS_RANK[s] ? r.status : s), "na");
  const same = results.filter((r) => r.status === status);
  const pick = status === "fail"
    ? same.reduce((a, b) => (BASIS_RANK[b.basis] > BASIS_RANK[a.basis] ? b : a))
    : same.reduce((a, b) => (BASIS_RANK[b.basis] < BASIS_RANK[a.basis] ? b : a));
  const level = same.reduce<CheckLevel>((l, r) => (LEVEL_RANK[r.level] > LEVEL_RANK[l] ? r.level : l), "info");
  return { status, basis: pick.basis, level, ...(pick.messageId ? { messageId: pick.messageId } : {}), results: results.length };
}

/** Every check over one conversation, in CHECK_IDS order. A check that throws gives n/a ("check_error"), never a verdict. */
export function runAdherence(c: AdherenceCase): ConversationChecks {
  const results: CheckResult[] = [];
  const verdicts = {} as Record<CheckId, CheckVerdict>;
  for (const id of CHECK_IDS) {
    let rs: CheckResult[];
    try {
      rs = CHECKS[id](c).filter((r) => r.id === id);
    } catch (e) {
      console.error(`[adherence] ${id} failed`, e instanceof Error ? e.name : "error");
      rs = [result(id, "na", "recorded", "info", null, { reason: "check_error" })];
    }
    if (!rs.length) rs = [result(id, "na", "recorded", "info", null, { reason: "no_result" })];
    results.push(...rs);
    verdicts[id] = verdictOf(rs);
  }
  const replies = c.messages.filter(agentWritten);
  return {
    conversationId: c.conversationId, channel: c.channel, isTest: c.isTest, playbookSource: c.playbook?.source ?? "none",
    replies: replies.length, recorded: replies.filter((m) => c.records.has(m.id)).length, results, verdicts,
  };
}

export type CheckSummary = {
  /** Conversations counted. */
  conversations: number;
  pass: number;
  fail: number;
  cant_tell: number;
  na: number;
  /** Failures by how they are known: `recorded` and `agent_reported` are confirmed, `inferred` is counted apart. */
  failBy: Record<Basis, number>;
  /** Passes by how they are known. */
  passBy: Record<Basis, number>;
  /** The highest level among the failures (null: none failed). */
  level: CheckLevel | null;
};

const zero = (): Record<Basis, number> => ({ recorded: 0, agent_reported: 0, inferred: 0 });

/**
 * Per check, over many conversations: one verdict per conversation (verdictOf), counted by status, with failures and
 * passes split by basis (confirmed failures apart from inferred ones). Accepts runAdherence's output or plain result
 * lists (one list per conversation).
 */
export function summarise(list: readonly (ConversationChecks | readonly CheckResult[])[]): Record<CheckId, CheckSummary> {
  const out = Object.fromEntries(CHECK_IDS.map((id) => [id, { conversations: 0, pass: 0, fail: 0, cant_tell: 0, na: 0, failBy: zero(), passBy: zero(), level: null }])) as Record<CheckId, CheckSummary>;
  for (const item of list) {
    const results = Array.isArray(item) ? (item as readonly CheckResult[]) : (item as ConversationChecks).results;
    for (const id of CHECK_IDS) {
      const mine = results.filter((r) => r.id === id);
      if (!mine.length) continue;
      const v = verdictOf(mine);
      const s = out[id];
      s.conversations++;
      s[v.status]++;
      if (v.status === "fail") {
        s.failBy[v.basis]++;
        if (s.level === null || LEVEL_RANK[v.level] > LEVEL_RANK[s.level]) s.level = v.level;
      }
      if (v.status === "pass") s.passBy[v.basis]++;
    }
  }
  return out;
}
