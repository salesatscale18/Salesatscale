/**
 * "Test this agent" (T1): what the screen shows, as plain data (pure). The progress lines the screen polls, where
 * each finding is fixed ("Fix it there") and where its moment is ("See the moment").
 */
import type { FlowTestCase, FlowTestCaseProgress, FlowTestFixTarget, FlowTestStatus } from "./types";

/** One chat's line while the run is going (and in the report's list of chats). */
export type CaseLine = {
  caseId: string;
  kind: FlowTestCase["kind"];
  language: string;
  confirms: string | null;
  status: FlowTestCaseProgress["status"];
  end: FlowTestCaseProgress["end"];
  turns: number;
  /** The step's title after the agent's last reply, or null. */
  step: string | null;
  conversationId: string | null;
};

export type ProgressView = { status: FlowTestStatus; done: number; total: number; cases: CaseLine[]; cancelling: boolean };

export function progressView(
  run: { status: FlowTestStatus; suite: { cases: FlowTestCase[] }; progress: { cases: Record<string, FlowTestCaseProgress> }; cancelRequestedAt: Date | null },
  stepTitle: (id: string) => string,
): ProgressView {
  const cases = run.suite.cases.map((c): CaseLine => {
    const p = run.progress.cases[c.id];
    const last = p?.steps.at(-1)?.step ?? null;
    return {
      caseId: c.id, kind: c.kind, language: c.language, confirms: c.confirms ?? null, status: p?.status ?? "waiting", end: p?.end ?? null,
      turns: p?.turns ?? 0, step: last ? stepTitle(last) : null, conversationId: p?.conversationId ?? null,
    };
  });
  return { status: run.status, done: cases.filter((c) => c.status === "done").length, total: cases.length, cases, cancelling: !!run.cancelRequestedAt };
}

/** The screen that fixes a finding, under the account's base path ("/app/<slug>"); null: nothing for the company to change. */
export function fixHref(base: string, target: FlowTestFixTarget): string | null {
  switch (target) {
    case "knowledge": return `${base}/setup/knowledge`;
    case "flow": return `${base}/setup/playbook`;
    case "asks": return `${base}/setup/playbook/asks`;
    case "prices_quote": return `${base}/setup/playbook/close`;
    case "agent": return `${base}/setup/playbook/agent`;
    case "offers": return `${base}/setup/playbook/offers`;
    case "catalog": return `${base}/setup/catalog`;
    case "price_lists": return `${base}/setup/price-lists`;
    case "order_form": return `${base}/setup/order-form`;
    default: return null;
  }
}

/** The test lab on that chat, at that message (the trace shows there). */
export function momentHref(base: string, m: { conversationId: string; messageId: string | null }): string {
  return `${base}/setup/test-lab?c=${m.conversationId}${m.messageId ? `#m-${m.messageId}` : ""}`;
}
