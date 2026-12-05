import type { ReactNode } from "react";
import { AgentPictureView } from "@/components/sas/voice/agent-picture";
import { t } from "@/lib/i18n";
import { LabFold } from "./lab-fold";
import { defaultOpen, sectionsFor, type FactGroup, type LabPhase, type LabSectionId } from "./panel-facts";

type Section = { summary: ReactNode; body: ReactNode };

/**
 * The test lab's side panel (owner-approved design, 4 Dec 2026): five foldable sections in a fixed order. This call
 * and Deal state show only while a conversation or call is on screen ("during"); each section opens by its phase's
 * default (panel-facts.ts defaultOpen) and then by the viewer's remembered choice for that phase (lab-fold.tsx).
 */
export function LabPanel({ phase, version, call, deal, recent, versions, test }: {
  phase: LabPhase;
  version: (Section & { pill: string }) | null;
  call: Section | null;
  deal: (Section & { className?: string; data?: Record<`data-${string}`, string> }) | null;
  recent: Section & { title: string };
  versions: Section;
  /** "Test this agent" (lib/flow-test; FLOW_TEST_ENABLED): its own section after This version, closed by default. */
  test?: Section | null;
}) {
  const open = defaultOpen(phase);
  const shown = sectionsFor(phase, { call: !!call, deal: !!deal }).filter((s) => s !== "version" || version);
  const fold = (id: LabSectionId) => {
    // The key carries the phase: a new phase starts from its own defaults and remembered choices.
    const common = { key: `${phase}:${id}`, id, phase, defaultOpen: open[id] };
    switch (id) {
      case "version":
        return <LabFold {...common} title={t("lab.panel.version.title")} pill={<span className="sas-pill lab-fold__pill" data-lab-version-pill="" title={version!.pill}>{version!.pill}</span>} summary={version!.summary}>{version!.body}</LabFold>;
      case "call":
        return <LabFold {...common} title={t("voice.stats.title")} summary={call!.summary}>{call!.body}</LabFold>;
      case "deal":
        return <LabFold {...common} title={t("lab.deal_state")} summary={deal!.summary} className={deal!.className} data={deal!.data}>{deal!.body}</LabFold>;
      case "recent":
        return <LabFold {...common} title={recent.title} summary={recent.summary}>{recent.body}</LabFold>;
      case "versions":
        return <LabFold {...common} title={t("lab.versions")} summary={versions.summary}>{versions.body}</LabFold>;
    }
  };
  const testFold = test ? (
    <LabFold key={`${phase}:test`} id={"test" as LabSectionId} phase={phase} defaultOpen={false} title={t("flowtest.title")} summary={test.summary}>{test.body}</LabFold>
  ) : null;
  return <>{shown.flatMap((id) => (id === "version" ? [fold(id), testFold] : [fold(id)]))}{shown.includes("version") ? null : testFold}</>;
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
