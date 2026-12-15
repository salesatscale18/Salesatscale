/**
 * "Test this agent" (lib/flow-test, T1) in the test lab's side panel: its own foldable section (lab-panel.tsx adds
 * it as data-lab-section="test"). Three states, nothing else (design section I): before a run (the flow check, the
 * estimate, Run the test), running (one line per chat, Stop; flow-test-client.tsx polls), and the report (findings
 * by severity, each with "See the moment" and "Fix it there", the chats, the limits line with its (i), Run again). Before a
 * run only the flow check, the intro, the estimate (its note in the (i)) and Run the test; after a report only Run again and
 * the estimate.
 * Pure rendering from plain data: tests/unit/flow-test-panel.test.tsx renders it.
 */
import type { ReactNode } from "react";
import { Icon } from "@/components/sas/icon";
import { InfoTip } from "@/components/sas/info-tip";
import { buttonClass } from "@/components/sas/primitives";
import { t, type MessageKey } from "@/lib/i18n";
import { salesSettingDef } from "@/lib/sales-core";
import type { FlowTestFinding, FlowTestReport, FlowTestSeverity, FlowTestStatus } from "@/lib/flow-test/types";
import { fixHref, momentHref, type ProgressView } from "@/lib/flow-test/view";
import { FlowTestProgress, FlowTestRunButton } from "./flow-test-client";
import { cancelFlowTestAction, releaseQuestionAction } from "./flow-test-actions";

export type FlowTestPanelProps = {
  slug: string;
  /** "/app/<slug>" */
  base: string;
  versionId: string;
  /** The account's own admins (canConfirm): run, stop, release. Platform staff read only. */
  canRun: boolean;
  flowCheck: { ok: boolean; errors: string[] };
  /** "₪3.30": the lab's call-cost format (lib/voice/client/view.ts costText, the account's currency). */
  estimateText: string;
  chats: number;
  run: {
    id: string;
    status: FlowTestStatus;
    report: FlowTestReport | null;
    /** "5 Dec" (the closed line shows the date only) */
    finishedText: string | null;
    costText: string | null;
    progress: ProgressView;
  } | null;
  outOfDate: boolean;
};

const plural = (key: "blocker" | "warning" | "suggestion", n: number) => t((n === 1 ? `flowtest.counts.${key}_one` : `flowtest.counts.${key}`) as MessageKey, { n });

/** "1 Blocker · 2 Warnings" (or "No problems found"). */
export function countsText(r: Pick<FlowTestReport, "counts">): string {
  const parts = (["blocker", "warning", "suggestion"] as const).filter((k) => r.counts[k] > 0).map((k) => plural(k, r.counts[k]));
  return parts.length ? parts.join(" · ") : t("flowtest.counts.none");
}

/** The section's closed line. */
export function flowTestSummary(p: Pick<FlowTestPanelProps, "run" | "outOfDate" | "flowCheck">): string {
  if (!p.flowCheck.ok) return t("flowtest.summary.flow_failed");
  const r = p.run;
  if (!r) return t("flowtest.summary.not_run");
  if (r.status === "queued" || r.status === "running") return t("flowtest.summary.running", { done: r.progress.done, total: r.progress.total });
  if (p.outOfDate) return t("flowtest.summary.out_of_date");
  if (r.status === "failed") return t("flowtest.summary.failed");
  if (r.status === "cancelled") return t("flowtest.summary.stopped", { done: r.progress.done, total: r.progress.total });
  return r.report ? t("flowtest.summary.tested", { date: r.finishedText ?? "", counts: countsText(r.report) }) : t("flowtest.summary.not_run");
}

const caseName = (kind: string, confirms: string | null) => {
  const name = t(`flowtest.case.${kind}` as MessageKey);
  return confirms ? t("flowtest.case.second_try", { name }) : name;
};

function findingTitle(f: FlowTestFinding): string {
  const p: Record<string, string | number> = { ...f.params };
  if (typeof p.outcome === "string") p.outcome = t(`flowtest.outcome.${p.outcome}` as MessageKey);
  if (typeof p.case === "string") p.case = t(`flowtest.case.${p.case}` as MessageKey);
  return t(`flowtest.check.${f.check}.title` as MessageKey, p);
}

function Finding({ f, base, slug, runId, canRun }: { f: FlowTestFinding; base: string; slug: string; runId: string; canRun: boolean }) {
  const fix = fixHref(base, f.fix);
  return (
    <li className="sas-stack-2" data-finding={f.check} data-severity={f.severity} style={{ borderTop: "1px solid var(--line)", paddingTop: 8 }}>
      <span style={{ fontWeight: 600 }}>{findingTitle(f)}</span>
      <span className="sas-small" style={{ color: "var(--text-muted)" }}>
        {f.of > 0 ? t("flowtest.seen", { n: f.seen, m: f.of }) : null}
        {f.onceInTwo ? <> · {t("flowtest.once_in_two")}</> : null}
        {f.chatOnly ? <> · <span className="sas-pill" data-chat-only="">{t("flowtest.chat_only")}</span></> : null}
      </span>
      {f.quote && f.check !== "unanswered" ? <q className="sas-small" dir="auto">{f.quote}</q> : null}
      {/* Nothing for the company to change (no fix screen): the platform was told when the report was stored (lib/flow-test/service.ts). */}
      <span className="sas-small" data-platform-finding={!fix && f.check !== "unanswered" ? "" : undefined}>→ {!fix && f.check !== "unanswered" ? t("flowtest.no_fix") : t(f.check === "many_questions" && f.params.limit === 2 ? "flowtest.check.many_questions.fix_one" : `flowtest.check.${f.check}.fix` as MessageKey)}</span>
      <span style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center" }}>
        {f.moment ? <a className="sas-small" href={momentHref(base, f.moment)} data-see-moment="">{t("flowtest.see_moment")}</a> : null}
        {f.check === "unanswered" && f.questionKey && canRun ? (
          <form action={releaseQuestionAction}>
            <input type="hidden" name="slug" value={slug} />
            <input type="hidden" name="runId" value={runId} />
            <input type="hidden" name="key" value={f.questionKey} />
            <button type="submit" className={buttonClass("secondary", "sm")} data-add-answer="">{t("flowtest.add_answer")}</button>
          </form>
        ) : fix ? <a className={buttonClass("secondary", "sm")} href={fix} data-fix-there="">{t("flowtest.fix_there")}</a> : null}
      </span>
    </li>
  );
}

function Group({ sev, items, children }: { sev: FlowTestSeverity; items: FlowTestFinding[]; children: (f: FlowTestFinding) => ReactNode }) {
  if (!items.length) return null;
  const list = <ul className="sas-stack-2" style={{ listStyle: "none", margin: 0, padding: 0 }}>{items.map(children)}</ul>;
  if (sev === "suggestion") {
    return (
      <details data-flow-group={sev}>
        <summary className="sas-small" style={{ fontWeight: 600 }}>{t("flowtest.sev.suggestion", { n: items.length })}</summary>
        {list}
      </details>
    );
  }
  return (
    <div className="sas-stack-2" data-flow-group={sev}>
      <span className="lab-facts__label">{t(`flowtest.sev.${sev}` as MessageKey)}</span>
      {list}
    </div>
  );
}

function Chats({ progress, base }: { progress: ProgressView; base: string }) {
  return (
    <details data-flow-chats="">
      <summary className="sas-small" style={{ fontWeight: 600 }}>{t("flowtest.the_chats", { n: progress.total })}</summary>
      <ul className="sas-stack-2" style={{ listStyle: "none", margin: 0, padding: 0 }}>
        {progress.cases.map((c) => (
          <li key={c.caseId} className="sas-small" data-flow-case={c.caseId}>
            {caseName(c.kind, c.confirms)} · {c.end ? t(`flowtest.end.${c.end}` as MessageKey) : t("flowtest.case.waiting")} · {t("flowtest.case.messages", { n: c.turns })}
            {c.conversationId ? <> · <a href={momentHref(base, { conversationId: c.conversationId, messageId: null })}>{t("flowtest.open_chat")}</a></> : null}
          </li>
        ))}
      </ul>
    </details>
  );
}

export function FlowTestPanel(p: FlowTestPanelProps) {
  const r = p.run;
  const running = r && (r.status === "queued" || r.status === "running");
  const report = r && !running ? r.report : null;
  const resumable = r && (r.status === "failed" || (r.status === "cancelled" && !p.outOfDate)) ? r.id : null;
  return (
    <div className="lab-fold__inner sas-stack-4" data-flow-test="">
      <dl className="lab-facts__kv">
        <div className="lab-facts__row" data-fact="flow-check">
          <dt>{t("flowtest.flow_check")}</dt>
          <dd>
            {p.flowCheck.ok
              ? <span><Icon name="check-circle" /> {t("flowtest.flow_check.ok")}</span>
              : (
                <span className="sas-stack-2">
                  <span><Icon name="alert-triangle" /> {t("flowtest.flow_check.failed")}</span>
                  {p.flowCheck.errors.map((e) => <span key={e} className="sas-small">{e}</span>)}
                  {/* The same place as Make live's "Open Playbook" (versions.tsx LiveError). */}
                  <span><a className={buttonClass("secondary", "sm")} href={`${p.base}/setup/playbook`} data-fix-flow="">{t("flowtest.fix_in_playbook")}</a></span>
                </span>
              )}
          </dd>
        </div>
      </dl>

      {running ? (
        <div className="sas-stack-2" data-flow-running="">
          <FlowTestProgress slug={p.slug} runId={r.id} initial={r.progress} />
          {p.canRun && !r.progress.cancelling ? (
            <form action={cancelFlowTestAction}>
              <input type="hidden" name="slug" value={p.slug} />
              <input type="hidden" name="runId" value={r.id} />
              <button type="submit" className={buttonClass("secondary", "sm")} data-flow-stop="">{t("flowtest.stop")}</button>
            </form>
          ) : r.progress.cancelling ? <span className="sas-small">{t("flowtest.stopping")}</span> : null}
        </div>
      ) : null}

      {r && !running ? (
        <div className="sas-stack-4" data-flow-report="" data-out-of-date={p.outOfDate ? "" : undefined}>
          {p.outOfDate ? <div className="sas-alert sas-alert--warning" role="status"><Icon name="alert-triangle" /><span>{t("flowtest.out_of_date")}</span></div> : null}
          {r.status === "failed" ? <div className="sas-alert sas-alert--warning" role="status"><Icon name="alert-triangle" /><span>{t("flowtest.failed")}</span></div> : null}
          {report?.partial || r.status === "cancelled" ? <p className="sas-small" style={{ margin: 0 }}>{t("flowtest.partial", { done: r.progress.done, total: r.progress.total })}</p> : null}
          {report ? (
            <>
              <p style={{ margin: 0, fontWeight: 600 }} data-flow-counts="">
                {countsText(report)}{r.costText ? <span className="sas-small" style={{ fontWeight: 400 }}> · {t("flowtest.cost", { amount: r.costText })}</span> : null}
              </p>
              {(["blocker", "warning", "suggestion"] as const).map((sev) => (
                <Group key={sev} sev={sev} items={report.findings.filter((f) => f.severity === sev)}>
                  {(f) => <Finding key={f.id} f={f} base={p.base} slug={p.slug} runId={r.id} canRun={p.canRun} />}
                </Group>
              ))}
              {r.progress.cases.length ? <Chats progress={r.progress} base={p.base} /> : null}
              <div className="sas-stack-2 sas-small" data-flow-limits="">
                {report.callsCovered ? null : <p style={{ margin: 0 }} data-flow-calls="">{t("flowtest.calls_not_covered")}</p>}
                {(report.notChecked ?? []).map((n) => (
                  <p key={n.setting} style={{ margin: 0 }} data-flow-not-checked={n.setting}>{t("flowtest.not_checked", { title: salesSettingDef(n.setting)?.title ?? n.setting })}</p>
                ))}
                <p style={{ margin: 0 }}>
                  <span>{t("flowtest.limits_line")}</span>{"\u2060"}
                  <InfoTip label={t("flowtest.limits_line")} wide>
                    <span className="sas-stack-2"><span>{t("flowtest.limits")}</span><span>{t("flowtest.limits_sim")}</span></span>
                  </InfoTip>
                </p>
              </div>
            </>
          ) : null}
        </div>
      ) : null}

      {!running ? (
        <div className="sas-stack-2" data-flow-start="">
          {!r ? <p className="sas-small" style={{ margin: 0 }}>{t("flowtest.intro", { n: p.chats })}</p> : null}
          <p className="sas-small" style={{ margin: 0 }} data-flow-estimate="">
            <span>{t("flowtest.estimate", { amount: p.estimateText, n: p.chats })}</span>{"\u2060"}
            <InfoTip label={t("flowtest.estimate", { amount: p.estimateText, n: p.chats })}>{t("flowtest.estimate_note")}</InfoTip>
          </p>
          {p.canRun ? (
            <span style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {resumable ? <FlowTestRunButton slug={p.slug} versionId={p.versionId} resume={resumable} label={t("flowtest.resume")} /> : null}
              <FlowTestRunButton slug={p.slug} versionId={p.versionId} label={r ? t("flowtest.run_again") : t("flowtest.run")} primary={!resumable} />
            </span>
          ) : <p className="sas-small" style={{ margin: 0 }} data-flow-view-only="">{t("flowtest.view_only")}</p>}
        </div>
      ) : null}
    </div>
  );
}
