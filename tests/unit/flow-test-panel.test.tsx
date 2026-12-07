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
import { ProgressLines } from "@/app/app/[account]/setup/test-lab/flow-test-client";
import { FlowBadge, flowBadgeState } from "@/app/app/[account]/setup/test-lab/versions";
import { platformFindings } from "@/lib/flow-test/report";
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
    slug: "polar", base: "/app/polar", versionId: "v-1", canRun: true, flowCheck: { ok: true, errors: [] }, estimateText: "₪3.30", chats: 3,
    run: null, outOfDate: false, ...over,
  };
}
const done = (over: Partial<NonNullable<FlowTestPanelProps["run"]>> = {}): FlowTestPanelProps["run"] => ({
  id: "run-1", status: "done", report, finishedText: "5 Dec", costText: "₪0.74", progress: progress(), ...over,
});

describe("FlowTestPanel", () => {
  it("before a run: only the flow check, the intro, the estimate with its (i) and Run the test", () => {
    const html = renderToStaticMarkup(<FlowTestPanel {...props()} />);
    expect(html).toContain("Flow check");
    expect(html).toContain("No problems");
    expect(html).toContain("3 simulated buyers will chat with your agent");
    // The estimate in the lab's call-cost currency; its note lives in the (i), not as a line of its own.
    expect(html).toContain("About ₪3.30 · 3 chats");
    const estimate = html.split('data-flow-estimate=""')[1].split("</p>")[0];
    expect(estimate).toContain('class="sas-info"');
    expect(estimate).toContain("It counts toward this month&#x27;s AI spend limit. A problem seen once is tried a second time, which can add a chat.");
    expect(html.split("It counts toward").length).toBe(2);
    // No "Test chats · Not run yet" row.
    expect(html).not.toContain('data-fact="chats"');
    expect(html).not.toContain("Not run yet");
    expect(html).toContain('data-flow-run="run"');
    expect(html).toContain("Run the test");
    expect(flowTestSummary(props())).toBe("Not tested yet");
  });

  it("a failed flow check says so and is the summary", () => {
    const p = props({ flowCheck: { ok: false, errors: ["The flow has no ending."] } });
    const html = renderToStaticMarkup(<FlowTestPanel {...p} />);
    expect(html).toContain("Fix the flow first: no test chat runs until it passes.");
    expect(html).toContain("The flow has no ending.");
    // Where to fix it, as Make live's message points there.
    expect(html).toMatch(/<a class="[^"]*" href="\/app\/polar\/setup\/playbook" data-fix-flow="">Fix it in Playbook<\/a>/);
    expect(flowTestSummary(p)).toBe("Flow check failed");
  });

  it("running: one line per chat and Stop", () => {
    const p = props({ run: done({ status: "running", report: null, finishedText: null, costText: null, progress: progress("running") }) });
    const html = renderToStaticMarkup(<FlowTestPanel {...p} />);
    expect(html).toContain("Running · 1 of 3 finished");
    expect(html).toContain("Asks the price first · Understand · message 2");
    // An icon per chat (spinner, check, waiting) instead of the word "waiting"; the state stays for screen readers.
    expect(html).toContain('data-case-icon="loader"');
    expect(html).toContain('data-case-icon="check-circle"');
    expect(html).toContain('data-case-icon="clock"');
    expect(html).not.toContain("· waiting");
    expect(html).toContain('<span class="sas-sr">Waiting</span>');
    expect(html).toContain('<span class="sas-sr">Running</span>');
    expect(html).toContain('data-flow-stop=""');
    expect(html).not.toContain('data-flow-run=');
    expect(flowTestSummary(p)).toBe("Running · 1 of 3 finished");
  });

  it("the report: findings by severity, the moment, where to fix it, the chats and the limits", () => {
    const p = props({ run: done() });
    const html = renderToStaticMarkup(<FlowTestPanel {...p} />);
    expect(html).toContain("1 Blocker · 2 Warnings · 1 Suggestion");
    expect(html).toContain("cost ₪0.74");
    expect(html.indexOf('data-flow-group="blocker"')).toBeLessThan(html.indexOf('data-flow-group="warning"'));
    expect(html).toContain("A price (₪590) was given before your setting allows");
    expect(html).toContain("2 of 4 chats");
    // "See the moment" is a text link; "Fix it there" the one button.
    expect(html).toContain('<a class="sas-small" href="/app/polar/setup/test-lab?c=c1#m-m9" data-see-moment="">See the moment</a>');
    expect(html).toMatch(/<a class="sas-btn[^"]*" href="\/app\/polar\/setup\/playbook\/close" data-fix-there="">Fix it there<\/a>/);
    // An unanswered question: "Add the answer" (it then shows in Knowledge).
    expect(html).toContain('data-add-answer=""');
    expect(html).toContain("The straightforward buyer did not get to the end of your flow (order form sent)");
    expect(html).toContain("Happened once in two tries");
    // Suggestions are folded and marked chat only.
    expect(html).toContain("Suggestions (1)");
    expect(html).toContain("Chat only");
    expect(html).toContain("The 3 test chats");
    expect(html).toContain("Calls on this version follow different rules; not covered by this test.");
    // The limits: one line, the agreed texts in its (i).
    const limits = html.split('data-flow-limits=""')[1];
    expect(limits).toContain("Tested in chat with simulated buyers. Calls can differ.");
    expect(limits).toContain('class="sas-info"');
    expect(limits).toContain(en["flowtest.limits"].replace(/'/g, "&#x27;"));
    expect(limits).toContain("Simulated buyers are not real buyers, and results can differ between runs.");
    // After a report: Run again and the estimate (with its (i)), not the intro.
    expect(html).toContain("Run again");
    expect(html).toContain("About ₪3.30 · 3 chats");
    expect(html).not.toContain("simulated buyers will chat with your agent");
    expect(html.split("It counts toward").length).toBe(2);
    expect(flowTestSummary(p)).toBe("Tested 5 Dec · 1 Blocker · 2 Warnings · 1 Suggestion");
  });

  it("the limits text is the agreed text, word for word", () => {
    expect(en["flowtest.limits"]).toBe("This test ran in chat. Calls make the same sales decisions, with three differences this test does not cover. How it sounds: on a call amounts are spoken in words and replies are one or two sentences. Timing: interruptions, pauses and a buyer talking over the agent. Hearing: a call can mishear a number or a name, and it stays in its language until the agent switches.");
  });

  it("out of date: the result is marked and the summary says to run it again", () => {
    const p = props({ run: done(), outOfDate: true });
    const html = renderToStaticMarkup(<FlowTestPanel {...p} />);
    expect(html).toContain("data-out-of-date");
    expect(html).toContain("The version changed since this test");
    // The warning alone marks it: no fade (contrast).
    expect(html).not.toContain("opacity");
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

  it("a finding with nothing to change on the company's side says the platform was told (and is one of the platform findings)", () => {
    const amount = { id: "amount_no_source:reply", check: "amount_no_source" as const, severity: "blocker" as const, params: { amount: "₪12" }, quote: "₪12", moment: { conversationId: "c1", messageId: "m4" }, seen: 1, of: 3, fix: null };
    const r2: FlowTestReport = { ...report, findings: [amount, ...report.findings], counts: { ...report.counts, blocker: 2 } };
    const html = renderToStaticMarkup(<FlowTestPanel {...props({ run: done({ report: r2 }) })} />);
    const item = html.split('data-finding="amount_no_source"')[1].split("</li>")[0];
    expect(item).toContain("Nothing to change on your side. We&#x27;ve been told.");
    expect(item).not.toContain("data-fix-there");
    expect(platformFindings(r2).map((f) => f.check)).toEqual(["amount_no_source"]);
    expect(en["flowtest.check.formatting.fix"]).toBe("Nothing to change on your side. We've been told.");
  });

  it("no AI key: sellers cannot set it, so the error says the platform was told", () => {
    expect(en["flowtest.error.no_key"]).toBe("Testing isn't available right now. We've been told.");
  });

  it("version badges: only Draft and Live, only Not tested (grey) or Blockers (red); Tested and saved rows none", () => {
    expect(flowBadgeState("draft", undefined)).toBe("untested");
    expect(flowBadgeState("live", { blockers: 2 })).toBe("blockers");
    expect(flowBadgeState("live", { blockers: 0 })).toBeNull();
    expect(flowBadgeState("retired", undefined)).toBeNull();
    expect(flowBadgeState("testing", { blockers: 3 })).toBeNull();
    const red = renderToStaticMarkup(<FlowBadge state="blockers" />);
    expect(red).toContain("var(--danger)");
    expect(red).toContain(">Blockers</span>");
    const grey = renderToStaticMarkup(<FlowBadge state="untested" />);
    expect(grey).toContain("var(--ink-muted)");
    expect(grey).toContain("Not tested");
  });

  it("Make live with Blockers names how many, singular and plural", () => {
    expect(en["lab.live_warn.blockers_count_one"]).toBe("v{version} has 1 blocker from its last test.");
    expect(en["lab.live_warn.blockers_count"]).toBe("v{version} has {n} blockers from its last test.");
    expect(en["lab.live_warn.draft_blockers_count_one"]).toBe("The draft has 1 blocker from its last test.");
    expect(en["lab.live_warn.draft_blockers_count"]).toBe("The draft has {n} blockers from its last test.");
    expect(en["lab.live_warn.hint"]).toBe("You can still make it live.");
    // Only the count versions: the old "found Blockers" lines are gone, and running text says "blockers".
    expect(Object.keys(en).filter((k) => k.startsWith("lab.live_warn."))).not.toContain("lab.live_warn.blockers");
    expect(Object.keys(en).filter((k) => k.startsWith("lab.live_warn."))).not.toContain("lab.live_warn.draft_blockers");
    expect(Object.entries(en).filter(([k]) => k.startsWith("lab.live_warn.")).some(([, v]) => /Blocker/.test(v as string))).toBe(false);
  });

  it("the running lines render on their own (client part)", () => {
    const html = renderToStaticMarkup(<ProgressLines view={progress("running")} />);
    expect(html).toContain('data-case-status="running"');
  });
});
