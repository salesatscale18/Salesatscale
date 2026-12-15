/**
 * "Test this agent" (T1): the report, from the checks of every chat (pure). Findings with the same id (check + step
 * or rule) are merged over the chats with "seen in n of m chats". A Blocker-level problem is a Blocker only when it
 * shows up in two chats (another chat, or the automatic second try of the same buyer); seen once, it is a Warning
 * ("Happened once in two tries" when the second try ran).
 */
import { checkCase, checkStepsNeverEntered, notCheckedOf, outcomeReached, type CaseRun, type CheckContext, type RawFinding } from "./checks";
import type { FlowTestCase, FlowTestCaseProgress, FlowTestFinding, FlowTestReport, FlowTestSeverity } from "./types";

const SEVERITY_ORDER: Record<FlowTestSeverity, number> = { blocker: 0, warning: 1, suggestion: 2 };
const LEVEL_ORDER = { blocker: 0, warning: 1, suggestion: 2 } as const;

/** A run counts toward "of m" when it ran (not when it could not run or never started). */
const ran = (r: CaseRun) => r.end !== "could_not_run" && r.end !== null;
const originalOf = (caseId: string) => caseId.replace(/#2$/, "");

/**
 * The cases to try a second time: each original case with a Blocker-level finding seen in that chat only (no other
 * chat saw it), that has no second try yet.
 */
export function casesToConfirm(runs: readonly CaseRun[], ctx: CheckContext): string[] {
  const originals = runs.filter((r) => !r.caseId.endsWith("#2") && ran(r));
  const tried = new Set(runs.filter((r) => r.caseId.endsWith("#2")).map((r) => originalOf(r.caseId)));
  const seenIn = new Map<string, Set<string>>();
  for (const r of originals) {
    for (const f of checkCase(r, ctx)) {
      if (f.level !== "blocker") continue;
      const id = `${f.check}:${f.key}`;
      seenIn.set(id, (seenIn.get(id) ?? new Set()).add(r.caseId));
    }
  }
  const out = new Set<string>();
  for (const cases of seenIn.values()) if (cases.size === 1) for (const c of cases) if (!tried.has(c)) out.add(c);
  return [...out];
}

export type ReportInput = {
  flowCheck: { ok: boolean; errors: string[] };
  cases: readonly FlowTestCase[];
  progress: Record<string, FlowTestCaseProgress>;
  runs: readonly CaseRun[];
  ctx: CheckContext | null;
  callsCovered: boolean;
};

/** The report of a run: the flow check, the merged findings and the chats. */
/** Findings with nothing for the company to change (no fix screen; an unanswered question has "Add the answer"). */
export function platformFindings(report: Pick<FlowTestReport, "findings">) {
  return report.findings.filter((f) => f.fix === null && f.check !== "unanswered");
}

export function buildReport(input: ReportInput): FlowTestReport {
  const findings: FlowTestFinding[] = [];
  if (!input.flowCheck.ok) {
    findings.push({
      id: "flow_check", check: "flow_check", severity: "blocker", params: { errors: input.flowCheck.errors.join(" ") },
      quote: input.flowCheck.errors[0] ?? null, moment: null, seen: 0, of: 0, fix: "flow",
    });
  }
  const runs = input.runs;
  const of = runs.filter(ran).length;
  if (input.ctx && runs.length) {
    const ctx = input.ctx;
    const merged = new Map<string, { f: RawFinding; chats: Set<string>; originals: Set<string>; moment: { conversationId: string; messageId: string | null } }>();
    const add = (f: RawFinding, r: CaseRun | null) => {
      const id = `${f.check}:${f.key}`;
      const m = merged.get(id);
      if (m) {
        if (LEVEL_ORDER[f.level] < LEVEL_ORDER[m.f.level]) m.f = { ...f, messageId: m.f.messageId, quote: m.f.quote };
        if (r) { m.chats.add(r.caseId); m.originals.add(originalOf(r.caseId)); }
        return;
      }
      merged.set(id, {
        f, chats: new Set(r ? [r.caseId] : []), originals: new Set(r ? [originalOf(r.caseId)] : []),
        moment: { conversationId: r?.conversationId ?? "", messageId: f.messageId },
      });
    };
    // Originals first, so a finding's moment is in the first chat that showed it.
    const ordered = [...runs].sort((a, b) => Number(a.caseId.endsWith("#2")) - Number(b.caseId.endsWith("#2")));
    for (const r of ordered) for (const f of checkCase(r, ctx)) add(f, r);
    for (const f of checkStepsNeverEntered(runs, ctx)) add(f, null);
    const tried = new Set(runs.filter((r) => r.caseId.endsWith("#2")).map((r) => originalOf(r.caseId)));
    for (const [id, m] of merged) {
      let severity: FlowTestSeverity = m.f.level;
      let onceInTwo = false;
      if (m.f.level === "blocker" && m.chats.size < 2) {
        severity = "warning";
        onceInTwo = [...m.originals].some((c) => tried.has(c));
      }
      findings.push({
        id, check: m.f.check, severity, params: m.f.params, quote: m.f.quote,
        moment: m.moment.conversationId ? m.moment : null,
        seen: m.chats.size || of, of,
        ...(onceInTwo ? { onceInTwo } : {}),
        ...(m.f.chatOnly ? { chatOnly: true } : {}),
        fix: m.f.fix,
        ...(m.f.questionKey ? { questionKey: m.f.questionKey } : {}),
      });
    }
  }
  findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || b.seen - a.seen);
  const counts = { blocker: 0, warning: 0, suggestion: 0 };
  for (const f of findings) counts[f.severity] += 1;
  const allCases = [...input.cases];
  const cases = allCases.map((c) => {
    const p = input.progress[c.id];
    const r = runs.find((x) => x.caseId === c.id);
    return {
      caseId: c.id, kind: c.kind, language: c.language, conversationId: p?.conversationId ?? null, end: p?.end ?? null, turns: p?.turns ?? 0,
      outcome: !!(r && input.ctx && outcomeReached(r, input.ctx.outcome)), ...(c.confirms ? { confirms: c.confirms } : {}),
    };
  });
  const partial = cases.some((c) => c.end === null || c.end === "cancelled" || c.end === "out_of_time" || c.end === "budget");
  const notChecked = input.ctx && runs.length ? notCheckedOf(input.ctx) : [];
  return { v: 1, flowCheck: input.flowCheck, findings, cases, counts, partial, callsCovered: input.callsCovered, ...(notChecked.length ? { notChecked } : {}) };
}

/**
 * Whether a report says something about the version: every chat finished (not stopped by a cancel, the deadline or
 * the budget) and at least one actually ran, or the free flow check failed (a Blocker with no chat). A run where every
 * chat "could not run", or one stopped early, is no proof of a clean version.
 */
export const reportConclusive = (r: FlowTestReport): boolean =>
  !r.flowCheck.ok || (!r.partial && r.cases.some((c) => c.end !== null && c.end !== "could_not_run"));

/** Open Blockers of a report (Make live warns about them). */
export const openBlockers = (r: FlowTestReport | null | undefined) => r?.counts.blocker ?? 0;
