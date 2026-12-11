"use client";

/**
 * One agent reply's trace (monitoring design §3, WP2): a quiet line under the reply that opens to what governed it.
 * Shared: the conversation pages use it today and the test lab panel will import it (WP6), so its props are plain:
 * the line and (optionally) the opened view as view-models from lib/trace/view.ts, and the loaders as server actions
 * that re-check access on the server. Nothing here decides what a viewer may see: the view-model it gets is already
 * the viewer's (platform fields are never sent to account users).
 *
 * Native details/summary (focusable, announces expanded/collapsed). The line is one line, cut with an ellipsis (the
 * whole text in its title). The details load when it is first opened; `children` (the reply's tool chips) go in a
 * closed "Tools used (n)" fold at the end. `deleteHref`: "Delete what the agent read…" at the bottom of the open
 * panel (the caller passes it only to a role that may delete, while the conversation still keeps some).
 */
import { useState, type ReactNode } from "react";
import { Icon } from "@/components/sas/icon";
import { InfoTip } from "@/components/sas/info-tip";
import { t } from "@/lib/i18n";
import type { DetailSection, TurnDetailView, TurnLineView } from "@/lib/trace/view";

type Load<T> = () => Promise<T>;

export function TurnTrace({ line, detail: initial = null, loadDetail, loadInstructions, children, toolCount = 0, deleteHref }: {
  /** How many tools the chips show (the fold's count). */
  toolCount?: number;
  /** "Delete what the agent read…" (the conversation's confirm step). */
  deleteHref?: string;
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
      <summary className="sas-trace__line" title={line.text || undefined} aria-label={`${t("trace.line.title")}: ${line.text || t("trace.line.empty")}`}>
        <Icon name="chevron-down" />
        <TraceLineText line={line} />
      </summary>
      <div className="sas-trace__body" data-trace-detail={detail ? "" : undefined}>
        {state === "loading" ? <p className="sas-small sas-trace__status" role="status">{t("trace.detail.loading")}</p> : null}
        {state === "failed" ? <p className="sas-small sas-trace__status" role="status">{t("trace.detail.failed")}</p> : null}
        {detail ? <TurnTraceDetail detail={detail} loadInstructions={loadInstructions} tools={children} toolCount={toolCount} /> : children ? <ToolsFold count={toolCount}>{children}</ToolsFold> : null}
        {deleteHref ? <a className="sas-trace__delete" href={deleteHref} data-trace-delete="">{t("trace.delete.link")}</a> : null}
      </div>
    </details>
  );
}

/** The line's parts joined by " · ", one line (the ellipsis is CSS). */
export function TraceLineText({ line }: { line: TurnLineView }) {
  return <span className="sas-trace__text">{line.parts.length ? line.text : t("trace.line.empty")}</span>;
}

/** The reply's tool chips, in a closed fold: "Tools used (3)". */
function ToolsFold({ count, children }: { count: number; children: ReactNode }) {
  return (
    <details className="sas-trace__more" data-trace-section="tools">
      <summary>{t("trace.tools.used", { n: count })}</summary>
      <div className="sas-trace__chips">{children}</div>
    </details>
  );
}

function Row({ r }: { r: DetailSection["rows"][number] }) {
  const value = <span className={r.code ? "sas-trace__code" : undefined} dir="auto">{r.href ? <a href={r.href}>{r.value}</a> : r.value}</span>;
  const extra = (
    <>
      {r.basis ? <span className="sas-trace__basis"> ({r.basis})</span> : null}
      {r.source ? (
        <span className="sas-trace__note" dir="auto">
          {r.source.href ? <a href={r.source.href}>{r.source.label}</a> : r.source.label}
          {r.source.locator ? <> · {r.source.locator}</> : null}
        </span>
      ) : null}
      {r.note ? <span className="sas-trace__note" dir="auto">{r.note}</span> : null}
    </>
  );
  return r.label ? (
    <div className="sas-trace__row" data-tone={r.tone}>
      <dt>{r.label}</dt>
      <dd>{value}{extra}</dd>
    </div>
  ) : (
    <div className="sas-trace__row sas-trace__row--wide" data-tone={r.tone}>
      <dd>{value}{extra}</dd>
    </div>
  );
}

function Rows({ section }: { section: DetailSection }) {
  const recorded = section.rows.filter((r) => !r.reported);
  const reported = section.rows.filter((r) => r.reported);
  return (
    <section className="sas-trace__section" data-trace-section={section.key}>
      <h4 className="sas-trace__title">{section.title}</h4>
      {recorded.length ? <dl className="sas-trace__rows">{recorded.map((r, i) => <Row key={i} r={r} />)}</dl> : null}
      {reported.length ? (
        <div className="sas-trace__reported" data-trace-reported="">
          {section.reported ? (
            <span className="sas-trace__reported-label">
              {section.reported.label}
              <InfoTip label={section.reported.label}>{section.reported.info}</InfoTip>
            </span>
          ) : null}
          <dl className="sas-trace__rows">{reported.map((r, i) => <Row key={i} r={r} />)}</dl>
        </div>
      ) : null}
    </section>
  );
}

/** The opened view: the sections, the tool chips, and for platform staff the instructions and what the agent read. */
export function TurnTraceDetail({ detail, loadInstructions, tools, toolCount = 0 }: { detail: TurnDetailView; loadInstructions?: Load<string | null>; tools?: ReactNode; toolCount?: number }) {
  const plain = detail.sections.filter((s) => s.key !== "technical");
  const tech = detail.sections.find((s) => s.key === "technical");
  return (
    <>
      {plain.map((s) => <Rows key={s.key} section={s} />)}
      <p className="sas-trace__version" data-trace-version="">{detail.version}</p>
      {tools ? <ToolsFold count={toolCount}>{tools}</ToolsFold> : null}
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
