import type { ReactNode } from "react";
import { AgentPictureView } from "@/components/sas/voice/agent-picture";
import { TurnTrace } from "@/components/sas/trace/turn-trace";
import { t } from "@/lib/i18n";
import type { TurnDetailView, TurnLineView } from "@/lib/trace/view";
import { LabFold } from "./lab-fold";
import { defaultOpen, sectionsFor, type FactGroup, type LabPhase, type LabSectionId, type TraceItem } from "./panel-facts";

type Section = { summary: ReactNode; body: ReactNode };

/**
 * The test lab's side panel (owner-approved design, 4 Dec 2026): foldable sections in a fixed order. This call, Deal
 * state and Agent steps show only while a conversation or call is on screen ("during"); each section opens by its phase's
 * default (panel-facts.ts defaultOpen) and then by the viewer's remembered choice for that phase (lab-fold.tsx).
 */
export function LabPanel({ phase, version, call, deal, recent, versions, test, trace }: {
  phase: LabPhase;
  version: (Section & { pill: string }) | null;
  call: Section | null;
  deal: (Section & { className?: string; data?: Record<`data-${string}`, string> }) | null;
  recent: Section & { title: string };
  versions: Section;
  /** "Test this agent" (lib/flow-test; FLOW_TEST_ENABLED): its own section after This version, closed by default. */
  test?: Section | null;
  /** Agent steps: the open test chat or call's per-reply trace (LabTraceList), after Deal state, closed by default. */
  trace?: Section | null;
}) {
  const open = defaultOpen(phase);
  const shown = sectionsFor(phase, { call: !!call, deal: !!deal, test: !!test, trace: !!trace }).filter((s) => s !== "version" || version);
  const fold = (id: LabSectionId) => {
    // The key carries the phase: a new phase starts from its own defaults and remembered choices.
    const common = { key: `${phase}:${id}`, id, phase, defaultOpen: open[id] };
    switch (id) {
      case "version":
        return <LabFold {...common} title={t("lab.panel.version.title")} pill={<span className="sas-pill lab-fold__pill" data-lab-version-pill="" title={version!.pill}>{version!.pill}</span>} summary={version!.summary}>{version!.body}</LabFold>;
      case "test":
        return <LabFold {...common} title={t("flowtest.title")} summary={test!.summary}>{test!.body}</LabFold>;
      case "call":
        return <LabFold {...common} title={t("voice.stats.title")} summary={call!.summary}>{call!.body}</LabFold>;
      case "deal":
        return <LabFold {...common} title={t("lab.deal_state")} summary={deal!.summary} className={deal!.className} data={deal!.data}>{deal!.body}</LabFold>;
      case "trace":
        return <LabFold {...common} title={t("lab.panel.trace.title")} summary={trace!.summary} data={{ "data-lab-trace": "" }}>{trace!.body}</LabFold>;
      case "recent":
        return <LabFold {...common} title={recent.title} summary={recent.summary}>{recent.body}</LabFold>;
      case "versions":
        return <LabFold {...common} title={t("lab.versions")} summary={versions.summary}>{versions.body}</LabFold>;
    }
  };
  return <>{shown.map(fold)}</>;
}

/**
 * This version's closed line: the parts, then "N changes from live" in the primary colour (not a warning). When the
 * line is too long the parts are cut with an ellipsis and the changes stay in view.
 */
export function VersionSummary({ parts, changes }: { parts: string[]; changes: string | null }) {
  return (
    <span className="lab-fold__sumrow">
      <span className="lab-fold__sumparts">{parts.join(" · ")}</span>
      {changes ? <span className="lab-fold__changes" data-lab-changes="">{parts.length ? " · " : null}{changes}</span> : null}
    </span>
  );
}

/**
 * This version's body: uppercase group labels over label/value rows. A value that differs from the live version has
 * a small primary dot and "(live: X)" in muted text.
 */
export function VersionFacts({ groups, initials, brandColor }: { groups: FactGroup[]; initials: string; brandColor?: string | null }) {
  return (
    <>
      {groups.map((g) => (
        <div key={g.key} className="lab-facts" data-lab-facts={g.key}>
          <span className="lab-facts__label" id={`lab-facts-${g.key}`}>{g.label}</span>
          <dl className="lab-facts__kv" aria-labelledby={`lab-facts-${g.key}`}>
            {g.rows.map((r) => (
              <div key={r.key} className="lab-facts__row" data-fact={r.key} data-differs={r.live !== null ? "" : undefined}>
                <dt>{r.label}</dt>
                <dd>
                  {r.live !== null ? <span className="lab-facts__dot" aria-hidden="true" data-differs-dot="" /> : null}
                  {r.picture ? (
                    <span className="lab-facts__pic" style={brandColor ? ({ ["--lcs-logo" as string]: brandColor }) : undefined}>
                      <AgentPictureView picture={r.picture} initials={initials} />
                    </span>
                  ) : null}
                  <span>{r.value}</span>
                  {r.live !== null ? (
                    <>
                      <span className="sas-sr">{t("lab.panel.differs")}</span>
                      <span className="lab-facts__live">{t("lab.panel.live_was", { value: r.live })}</span>
                    </>
                  ) : null}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      ))}
    </>
  );
}

/** One row of Agent steps: the reply's trace line, with the loaders the page bound for it (server actions). */
export type LabTraceRow = TraceItem<TurnLineView> & {
  loadDetail: () => Promise<TurnDetailView | null>;
  /** Platform staff only: the instructions text, on demand. */
  loadInstructions?: () => Promise<string | null>;
};

/**
 * Agent steps' body (WP6): each agent reply or spoken line of the open conversation, in order, with when it was said
 * and its first words, then the shared trace line (components/sas/trace/turn-trace.tsx), which loads its details on
 * first open through the same server actions as the Conversations page. No records: the empty text.
 */
export function LabTraceList({ rows }: { rows: LabTraceRow[] }) {
  if (!rows.length) return <div className="lab-fold__inner"><span className="sas-small" data-lab-trace-empty="">{t("lab.panel.trace.none")}</span></div>;
  return (
    <div className="lab-fold__inner">
      <ol className="lab-trace" aria-label={t("lab.panel.trace.label")}>
        {rows.map((r) => (
          <li key={r.id} className="lab-trace__item" data-lab-trace-row={r.id}>
            <span className="sas-small lab-trace__head">
              <span className="sas-num lab-trace__when">{r.when}</span>
              <span className="lab-trace__said" dir="auto" title={r.text}>{r.text}</span>
            </span>
            <TurnTrace line={r.line} loadDetail={r.loadDetail} loadInstructions={r.loadInstructions} />
          </li>
        ))}
      </ol>
    </div>
  );
}
