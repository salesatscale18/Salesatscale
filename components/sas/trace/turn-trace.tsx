"use client";

/**
 * One agent reply's trace (monitoring design §3, WP2): a quiet line under the reply that opens to what governed it.
 * Shared: the conversation pages use it today and the test lab panel will import it (WP6), so its props are plain:
 * the line and (optionally) the opened view as view-models from lib/trace/view.ts, and the loaders as server actions
 * that re-check access on the server. Nothing here decides what a viewer may see: the view-model it gets is already
 * the viewer's (platform fields are never sent to account users).
 *
 * Native details/summary (focusable, announces expanded/collapsed). The details load when it is first opened;
 * `children` (the reply's tool chips) show inside it.
 */
import { useState, type ReactNode } from "react";
import { Icon } from "@/components/sas/icon";
import { t } from "@/lib/i18n";
import type { DetailSection, TurnDetailView, TurnLineView } from "@/lib/trace/view";

type Load<T> = () => Promise<T>;

export function TurnTrace({ line, detail: initial = null, loadDetail, loadInstructions, children }: {
  line: TurnLineView;
  /** The opened view when the caller already has it (else `loadDetail` fetches it on first open). */
  detail?: TurnDetailView | null;
  loadDetail?: Load<TurnDetailView | null>;
  /** Platform staff: the instructions text, on demand (only offered when the view says it can be loaded). */
  loadInstructions?: Load<string | null>;
  /** The reply's tool chips. */
  children?: ReactNode;
}) {
  const [detail, setDetail] = useState<TurnDetailView | null>(initial);
  const [state, setState] = useState<"idle" | "loading" | "failed">("idle");
  const open = async (e: React.SyntheticEvent<HTMLDetailsElement>) => {
    if (!e.currentTarget.open || detail || !loadDetail || state === "loading") return;
    setState("loading");
    try {
      const d = await loadDetail();
      if (d) {
        setDetail(d);
        setState("idle");
      } else setState("failed");
    } catch {
      setState("failed");
    }
  };
  return (
    <details className="sas-trace" onToggle={open} data-trace-line="">
      <summary className="sas-trace__line" aria-label={`${t("trace.detail.open")}: ${line.text}`}>
        <Icon name="chevron-down" />
        <TraceLineText line={line} />
      </summary>
      <div className="sas-trace__body" data-trace-detail={detail ? "" : undefined}>
        {state === "loading" ? <p className="sas-small sas-trace__status" role="status">{t("trace.detail.loading")}</p> : null}
        {state === "failed" ? <p className="sas-small sas-trace__status" role="status">{t("trace.detail.failed")}</p> : null}
        {detail ? <TurnTraceDetail detail={detail} loadInstructions={loadInstructions} tools={children} /> : children ? <TraceToolsSection>{children}</TraceToolsSection> : null}
      </div>
    </details>
  );
}

/** The line's parts joined by " · ", a basis label after any part that is not recorded. */
export function TraceLineText({ line }: { line: TurnLineView }) {
  return (
    <span className="sas-trace__text">
      {line.parts.length ? null : t("trace.line.empty")}
      {line.parts.map((p, i) => (
        <span key={i}>
          {i ? <span aria-hidden="true"> · </span> : null}
          {p.text}
          {p.basis ? <span className="sas-trace__basis"> ({p.basis})</span> : null}
        </span>
      ))}
    </span>
  );
}

function TraceToolsSection({ children }: { children: ReactNode }) {
  return (
    <section className="sas-trace__section" data-trace-section="tools">
      <h4 className="sas-trace__title">{t("trace.section.tools")}</h4>
      {children}
    </section>
  );
}

function Rows({ section }: { section: DetailSection }) {
  return (
    <section className="sas-trace__section" data-trace-section={section.key}>
      <h4 className="sas-trace__title">{section.title}</h4>
      <dl className="sas-trace__rows">
        {section.rows.map((r, i) => (
          <div key={i} className="sas-trace__row" data-tone={r.tone}>
            <dt>{r.label}</dt>
            <dd>
              <span className={r.code ? "sas-trace__code" : undefined} dir="auto">{r.href ? <a href={r.href}>{r.value}</a> : r.value}</span>
              {r.basis ? <span className="sas-trace__basis"> ({r.basis})</span> : null}
              {r.note ? <span className="sas-trace__note" dir="auto">{r.noteHref ? <a href={r.noteHref}>{r.note}</a> : r.note}</span> : null}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/** The opened view: the sections, the tool chips, and for platform staff the instructions and what the agent read. */
export function TurnTraceDetail({ detail, loadInstructions, tools }: { detail: TurnDetailView; loadInstructions?: Load<string | null>; tools?: ReactNode }) {
  const plain = detail.sections.filter((s) => s.key !== "technical");
  const tech = detail.sections.find((s) => s.key === "technical");
  return (
    <>
      {plain.map((s) => <Rows key={s.key} section={s} />)}
      {tools ? <TraceToolsSection>{tools}</TraceToolsSection> : null}
      {tech ? <Rows section={tech} /> : null}
      {detail.instructions && loadInstructions ? <Instructions load={loadInstructions} /> : null}
      {detail.read ? (
        <section className="sas-trace__section" data-trace-section="read" data-read={detail.read.state}>
          <h4 className="sas-trace__title">{t("trace.section.read")}</h4>
          <p className="sas-small sas-trace__status">{detail.read.note}</p>
          {detail.read.context !== undefined ? (
            <details className="sas-trace__more">
              <summary>{t("trace.read.context")}</summary>
              <pre className="sas-trace__pre">{detail.read.context}</pre>
            </details>
          ) : null}
          {(detail.read.results ?? []).map((r, i) => (
            <details key={i} className="sas-trace__more">
              <summary>{t("trace.read.result", { name: r.name })}</summary>
              <pre className="sas-trace__pre">{r.view}</pre>
            </details>
          ))}
        </section>
      ) : null}
    </>
  );
}

function Instructions({ load }: { load: Load<string | null> }) {
  const [text, setText] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const toggle = async (e: React.SyntheticEvent<HTMLDetailsElement>) => {
    if (!e.currentTarget.open || text !== undefined || busy) return;
    setBusy(true);
    try {
      setText(await load());
    } catch {
      setText(null);
    } finally {
      setBusy(false);
    }
  };
  return (
    <details className="sas-trace__more" onToggle={toggle} data-trace-instructions="">
      <summary>{t("trace.instructions.show")}</summary>
      {busy ? <p className="sas-small sas-trace__status" role="status">{t("trace.instructions.loading")}</p> : null}
      {text ? <pre className="sas-trace__pre">{text}</pre> : text === null ? <p className="sas-small sas-trace__status">{t("trace.instructions.missing")}</p> : null}
    </details>
  );
}
