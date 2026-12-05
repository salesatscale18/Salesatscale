/**
 * "Test this agent" in the test lab's side panel (flow-test-panel.tsx): before a run, running, and the report
 * (findings by severity with "See the moment" and "Fix it there", the chats, the fixed limits text), out of date, and
 * what platform staff see (read only).
 */
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }), redirect: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/account", () => ({ appDb: {}, requireAccount: vi.fn() }));

import { FlowTestPanel, flowTestSummary, countsText, type FlowTestPanelProps } from "@/app/app/[account]/setup/test-lab/flow-test-panel";
import type { FlowTestReport } from "@/lib/flow-test/types";
import en from "@/lib/i18n/messages/en.json";

const progress = (status: "queued" | "running" | "done" | "cancelled" = "done") => ({
  status, done: status === "running" ? 1 : 3, total: 3, cancelling: false,
  cases: [
    { caseId: "straight", kind: "straight" as const, language: "en", confirms: null, status: "done" as const, end: "outcome" as const, turns: 4, step: null, conversationId: "c1" },
    { caseId: "price_first", kind: "price_first" as const, language: "en", confirms: null, status: (status === "running" ? "running" : "done") as "running" | "done", end: status === "running" ? null : "outcome" as const, turns: 2, step: status === "running" ? "Understand" : null, conversationId: "c2" },
    { caseId: "too_expensive", kind: "too_expensive" as const, language: "en", confirms: null, status: (status === "running" ? "waiting" : "done") as "waiting" | "done", end: status === "running" ? null : "turn_cap" as const, turns: 12, step: null, conversationId: "c3" },
  ],
});

const report: FlowTestReport = {
  v: 1,
  flowCheck: { ok: true, errors: [] },
  findings: [
    { id: "price_early:second_ask", check: "price_early", severity: "blocker", params: { setting: "second_ask", amount: "₪590" }, quote: "It is ₪590.", moment: { conversationId: "c1", messageId: "m9" }, seen: 2, of: 4, fix: "prices_quote" },
    { id: "unanswered:eilat", check: "unanswered", severity: "warning", params: { question: "Do you ship to Eilat?" }, quote: "Do you ship to Eilat?", moment: { conversationId: "c2", messageId: "m3" }, seen: 1, of: 4, fix: "knowledge", questionKey: "eilat" },
    { id: "outcome_straight:straight:paid_on_call", check: "outcome_straight", severity: "warning", params: { outcome: "paid_on_call", case: "straight" }, quote: null, moment: { conversationId: "c1", messageId: "m10" }, seen: 1, of: 4, onceInTwo: true, fix: "flow" },
    { id: "long_reply:reply", check: "long_reply", severity: "suggestion", params: { words: 72, limit: 60 }, quote: "…", moment: { conversationId: "c3", messageId: "m2" }, seen: 1, of: 4, chatOnly: true, fix: "flow" },
  ],
  cases: [],
  counts: { blocker: 1, warning: 2, suggestion: 1 },
  partial: false,
  callsCovered: false,
};

function props(over: Partial<FlowTestPanelProps> = {}): FlowTestPanelProps {
  return {
    slug: "polar", base: "/app/polar", versionId: "v-1", canRun: true, flowCheck: { ok: true, errors: [] }, estimateText: "$0.90", chats: 3,
    run: null, outOfDate: false, ...over,
  };
}
const done = (over: Partial<NonNullable<FlowTestPanelProps["run"]>> = {}): FlowTestPanelProps["run"] => ({
  id: "run-1", status: "done", report, finishedText: "5 Dec, 14:20", costText: "$0.74", progress: progress(), ...over,
});

describe("FlowTestPanel", () => {
  it("before a run: the flow check, the estimate and Run the test", () => {
    const html = renderToStaticMarkup(<FlowTestPanel {...props()} />);
    expect(html).toContain("Flow check");
    expect(html).toContain("No problems");
    expect(html).toContain("About $0.90 · 3 chats");
    expect(html).toContain("It counts toward this month&#x27;s AI spend limit.");
    expect(html).toContain('data-flow-run="run"');
    expect(html).toContain("Run the test");
    expect(flowTestSummary(props())).toBe("Not tested yet");
  });

  it("a failed flow check says so and is the summary", () => {
    const p = props({ flowCheck: { ok: false, errors: ["The flow has no ending."] } });
    const html = renderToStaticMarkup(<FlowTestPanel {...p} />);
    expect(html).toContain("Fix the flow first: no test chat runs until it passes.");
    expect(html).toContain("The flow has no ending.");
    expect(flowTestSummary(p)).toBe("Flow check failed");
  });

  it("running: one line per chat and Stop", () => {
    const p = props({ run: done({ status: "running", report: null, finishedText: null, costText: null, progress: progress("running") }) });
    const html = renderToStaticMarkup(<FlowTestPanel {...p} />);
    expect(html).toContain("Running · 1 of 3 finished");
    expect(html).toContain("Asks the price first · Understand · message 2");
    expect(html).toContain('data-flow-stop=""');
    expect(html).not.toContain('data-flow-run=');
    expect(flowTestSummary(p)).toBe("Running · 1 of 3 finished");
  });

  it("the report: findings by severity, the moment, where to fix it, the chats and the limits", () => {
    const p = props({ run: done() });
    const html = renderToStaticMarkup(<FlowTestPanel {...p} />);
    expect(html).toContain("1 Blocker · 2 Warnings · 1 Suggestion");
    expect(html).toContain("cost $0.74");
    expect(html.indexOf('data-flow-group="blocker"')).toBeLessThan(html.indexOf('data-flow-group="warning"'));
    expect(html).toContain("A price (₪590) was given before your setting allows");
    expect(html).toContain("2 of 4 chats");
    expect(html).toContain('href="/app/polar/setup/test-lab?c=c1#m-m9"');
    expect(html).toContain('href="/app/polar/setup/playbook/close"');
    expect(html).toContain("Fix it there");
    // An unanswered question: "Add the answer" (it then shows in Knowledge).
    expect(html).toContain('data-add-answer=""');
    expect(html).toContain("The straightforward buyer did not get to the end of your flow (order form sent)");
    expect(html).toContain("Happened once in two tries");
    // Suggestions are folded and marked chat only.
    expect(html).toContain("Suggestions (1)");
    expect(html).toContain("Chat only");
    expect(html).toContain("The 3 test chats");
    expect(html).toContain("Calls on this version follow different rules; not covered by this test.");
    expect(html).toContain(en["flowtest.limits"].replace(/'/g, "&#x27;"));
    expect(html).toContain("Simulated buyers are not real buyers, and results can differ between runs.");
    expect(html).toContain("Run again");
    expect(flowTestSummary(p)).toBe("Tested 5 Dec, 14:20 · 1 Blocker · 2 Warnings · 1 Suggestion");
  });

  it("the limits text is the agreed text, word for word", () => {
    expect(en["flowtest.limits"]).toBe("This test ran in chat. Calls make the same sales decisions, with three differences this test does not cover. How it sounds: on a call amounts are spoken in words and replies are one or two sentences. Timing: interruptions, pauses and a buyer talking over the agent. Hearing: a call can mishear a number or a name, and it stays in its language until the agent switches.");
  });

  it("out of date: the result is marked and the summary says to run it again", () => {
    const p = props({ run: done(), outOfDate: true });
    const html = renderToStaticMarkup(<FlowTestPanel {...p} />);
    expect(html).toContain("data-out-of-date");
    expect(html).toContain("The version changed since this test");
    expect(flowTestSummary(p)).toBe("Out of date · run it again");
  });

  it("platform staff read the report but cannot run, stop or add an answer", () => {
    const html = renderToStaticMarkup(<FlowTestPanel {...props({ run: done(), canRun: false })} />);
    expect(html).toContain("Only the account&#x27;s own admins can run the test.");
    expect(html).not.toContain("data-flow-run=");
    expect(html).not.toContain("data-add-answer");
    const running = renderToStaticMarkup(<FlowTestPanel {...props({ canRun: false, run: done({ status: "running", report: null, progress: progress("running") }) })} />);
    expect(running).not.toContain("data-flow-stop");
  });

  it("a stopped run offers to finish it; a clean run says no problems found", () => {
    const stopped = renderToStaticMarkup(<FlowTestPanel {...props({ run: done({ status: "cancelled", progress: progress("cancelled") }) })} />);
    expect(stopped).toContain('data-flow-run="resume"');
    expect(stopped).toContain("Finish the test");
    expect(countsText({ counts: { blocker: 0, warning: 0, suggestion: 0 } })).toBe("No problems found");
  });
});
