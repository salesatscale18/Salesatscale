"use client";

/**
 * "Test this agent" (lib/flow-test): the parts of the panel that run in the browser. The Run button posts to the
 * route (the server checks who may run it); the progress lines poll the route every 3 seconds while the run goes,
 * and refresh the page once it ends. Closing the tab changes nothing: the run goes on on the server.
 */
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { buttonClass } from "@/components/sas/primitives";
import { Icon } from "@/components/sas/icon";
import { t, type MessageKey } from "@/lib/i18n";
import type { ProgressView } from "@/lib/flow-test/view";

const route = (slug: string) => `/app/${slug}/setup/test-lab/flow-test`;
const ERRORS = new Set(["busy", "spend_cap", "rate_limited", "no_catalog", "no_key", "not_allowed"]);

export function FlowTestRunButton({ slug, versionId, resume, label, primary = true }: { slug: string; versionId: string; resume?: string; label: string; primary?: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(route(slug), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ versionId, ...(resume ? { resume } : {}) }) });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) setError(ERRORS.has(body.error ?? "") ? t(`flowtest.error.${body.error}` as MessageKey) : t("flowtest.error.other"));
      else router.refresh();
    } catch {
      setError(t("flowtest.error.other"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="sas-stack-2">
      <button type="button" className={buttonClass(primary ? "primary" : "secondary", "sm")} onClick={start} disabled={busy} data-flow-run={resume ? "resume" : "run"}>
        {busy ? t("flowtest.starting") : label}
      </button>
      {error ? <span className="sas-small" role="alert" data-flow-error="">{error}</span> : null}
    </span>
  );
}

/** One line per test chat while the run goes. */
export function ProgressLines({ view }: { view: ProgressView }) {
  return (
    <div className="sas-stack-2">
      <span className="sas-small" style={{ fontWeight: 600 }}>{t("flowtest.running", { done: view.done, total: view.total })}</span>
      <ul className="sas-stack-2" style={{ listStyle: "none", margin: 0, padding: 0 }}>
        {view.cases.map((c) => {
          const name = c.confirms ? t("flowtest.case.second_try", { name: t(`flowtest.case.${c.kind}` as MessageKey) }) : t(`flowtest.case.${c.kind}` as MessageKey);
          const state = c.status === "done" && c.end ? t(`flowtest.end.${c.end}` as MessageKey)
            : c.status === "running" && c.step ? t("flowtest.case.at_step", { step: c.step, n: c.turns })
              : c.status === "running" ? t("flowtest.case.messages", { n: c.turns }) : null;
          // A small icon per chat (a spinner while it runs, a check once done); the word stays for screen readers.
          const icon = c.status === "done" ? (c.end === "outcome" ? "check-circle" : "circle-dot") : c.status === "running" ? "loader" : "clock";
          return (
            <li key={c.caseId} className="sas-small" data-flow-case={c.caseId} data-case-status={c.status} style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <span aria-hidden="true" data-case-icon={icon} style={{ display: "inline-flex", color: c.status === "done" && c.end === "outcome" ? "var(--success)" : "var(--ink-muted)", ...(c.status === "running" ? { animation: "sas-spin 0.9s linear infinite" } : {}) }}><Icon name={icon} /></span>
              <span className="sas-sr">{t(`flowtest.case.status.${c.status}` as MessageKey)}</span>
              <span>{name}{state ? <> · {state}</> : null}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function FlowTestProgress({ slug, runId, initial }: { slug: string; runId: string; initial: ProgressView }) {
  const router = useRouter();
  const [view, setView] = useState(initial);
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try {
        const res = await fetch(`${route(slug)}?run=${runId}`, { cache: "no-store" });
        if (!res.ok) return;
        const next = (await res.json()) as ProgressView;
        if (stop) return;
        setView(next);
        if (next.status !== "queued" && next.status !== "running") {
          stop = true;
          router.refresh();
        }
      } catch {
        // A missed poll: the next one tries again.
      }
    };
    const id = window.setInterval(() => { if (!stop) void tick(); }, 3000);
    return () => { stop = true; window.clearInterval(id); };
  }, [slug, runId, router]);
  return <ProgressLines view={view} />;
}
