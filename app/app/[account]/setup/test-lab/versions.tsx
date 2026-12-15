/**
 * Agent versions in the test lab (owner, 4 Dec, with the UX review): the body
 * of the side panel's Versions section (lab-panel.tsx), one compact row per
 * version, newest first: "v7 · Value-first pricing · 2 Dec" with a Live mark,
 * the draft as "v9 [Draft] · 2 changes from live" or "· Same as live". Rows
 * after the five newest fold under "Show all versions"; the live version is
 * always shown. Only two pills exist: Draft (grey) and Live (primary blue);
 * a saved version has none. The row menu and its steps are in
 * versions-client.tsx; the server actions check everything again.
 */
import type { ReactNode } from "react";
import type { AgentVersion } from "@/db/schema";
import { Icon } from "@/components/sas/icon";
import { statusDef } from "@/lib/domain/status";
import { t } from "@/lib/i18n";
import { foldVersions, versionLabel, versionLiveSince, versionName } from "@/lib/agent/version-label";
import type { MakeLiveProblem } from "@/lib/agent/service";
import { VersionRow } from "./versions-client";
import "./versions.css";

export { LiveNotice, SaveVersionDialog } from "./versions-client";

export const LIVE_PROBLEMS: readonly MakeLiveProblem[] = ["catalog", "prices", "flow", "calls"];
type Row = Pick<AgentVersion, "id" | "version" | "status" | "changeNote" | "updatedAt" | "publishedAt">;

/** The version pills: Draft (grey) and Live (primary blue). A saved version has none. */
export function VersionPill({ v, day }: { v: Pick<AgentVersion, "status" | "publishedAt">; day?: (d: Date) => string }) {
  if (v.status === "draft") return <span className="sas-pill lab-ver-pill" data-status="agent_version.draft" data-draft-mark="">{t("status.agent_version.draft")}</span>;
  if (v.status !== "live") return null;
  const since = versionLiveSince(v);
  return (
    <span className="sas-pill sas-pill--info lab-ver-pill" data-status="agent_version.live" data-live-mark="">
      <Icon name={statusDef("agent_version", "live").icon} />{since && day ? t("lab.live_since", { date: day(since) }) : t("status.agent_version.live")}
    </span>
  );
}

/**
 * "Test this agent" on a version row: only Draft and Live get one (as only they get pills), and only when it needs
 * attention: "Not tested" (grey) or "Blockers" (red). A tested version without Blockers, and a saved version, get none.
 */
export function flowBadgeState(status: AgentVersion["status"], last: { blockers: number } | undefined): "untested" | "blockers" | null {
  if (status !== "draft" && status !== "live") return null;
  if (!last) return "untested";
  return last.blockers > 0 ? "blockers" : null;
}

export function FlowBadge({ state }: { state: "untested" | "blockers" }) {
  return (
    <span data-flow-badge={state} style={{ display: "inline-flex", gap: 4, alignItems: "center", color: state === "blockers" ? "var(--danger)" : "var(--ink-muted)" }}>
      <Icon name={state === "blockers" ? "alert-triangle" : "circle-dot"} />{t(state === "blockers" ? "flowtest.badge.blockers" : "flowtest.badge.untested")}
    </span>
  );
}

export function VersionsList({ slug, versions, lab, day, changesFromLive, unsaved, detail, ownTextNote }: {
  slug: string;
  versions: readonly Row[];
  lab: string;
  day: (d: Date) => string;
  /** The draft's changes from live (null: nothing live). */
  changesFromLive: number | null;
  /** The draft's changes since the newest saved version (Start from asks before replacing them). */
  unsaved: number;
  /** An extra small line per row (model and effort for platform admins). */
  detail?: (v: Row) => ReactNode;
  /** The Make live reminder of a version that says a setting in the company's own words (none: no reminder). */
  ownTextNote?: (v: Row) => string | null;
}) {
  const live = versions.find((v) => v.status === "live") ?? null;
  const draft = versions.find((v) => v.status === "draft") ?? null;
  const draftVersion = draft?.version ?? Math.max(0, ...versions.map((v) => v.version)) + 1;
  const compareFor = (v: Row) => (live && v.id !== live.id ? `${lab}/compare?${v.status === "draft" ? `a=${live.id}&b=${v.id}` : `a=${v.id}&b=${live.id}`}` : null);
  const row = (v: Row) => {
    const isDraft = v.status === "draft";
    const same = isDraft && changesFromLive === 0;
    const changes = isDraft && changesFromLive !== null
      ? <span data-changes-from-live="">{same ? t("compare.same_as_live") : changesFromLive === 1 ? t("compare.changes_from_live_one") : t("compare.changes_from_live", { n: changesFromLive! })}</span>
      : null;
    const extra = detail?.(v);
    const parts = [changes, extra].filter(Boolean);
    return (
      <VersionRow
        key={v.id} slug={slug} id={v.id} version={v.version} status={v.status} name={versionName(v)}
        // The draft: "v9" then its Draft pill; a saved or live version: "v7 · Value-first pricing · 2 Dec".
        label={isDraft ? t("lab.version", { version: v.version }) : versionLabel(v, day)}
        pill={<VersionPill v={v} day={day} />}
        detail={parts.length ? parts.map((p, i) => <span key={i}>{i ? " · " : null}{p}</span>) : null}
        compareHref={isDraft ? null : compareFor(v)}
        rowCompare={isDraft && !same ? compareFor(v) : null}
        live={live?.version ?? null} draftVersion={draftVersion} unsaved={unsaved} ownTextNote={ownTextNote?.(v) ?? null}
      />
    );
  };
  const { first, rest } = foldVersions(versions);
  return (
    <>
      <ul className="lab-ver-list">{first.map(row)}</ul>
      {rest.length ? (
        <details className="lab-ver-more" data-versions-more="">
          <summary className="sas-small">{t("lab.versions_show_all", { n: rest.length })}</summary>
          <ul className="lab-ver-list">{rest.map(row)}</ul>
        </details>
      ) : null}
    </>
  );
}

/**
 * Why a version could not go live, with where to fix it. `callsReason`: the reason text of the `calls` problem, as Voice
 * words it (lib/agent/service.ts makeLiveCallsProblem, worked out again by the page for that version); none: the
 * problem is not listed (it no longer applies).
 */
export function LiveError({ base, version, problems, callsReason = null }: { base: string; version: number | null; problems: MakeLiveProblem[]; callsReason?: string | null }) {
  const fix: Record<MakeLiveProblem, { href: string; label: string }> = {
    catalog: { href: `${base}/setup/catalog`, label: t("lab.live_problem.fix_catalog") },
    prices: { href: `${base}/setup/price-lists`, label: t("lab.live_problem.fix_prices") },
    flow: { href: `${base}/setup/playbook`, label: t("lab.live_problem.fix_flow") },
    calls: { href: `${base}/setup/playbook/flow`, label: t("lab.live_problem.fix_calls") },
  };
  const shown = problems.filter((p) => p !== "calls" || callsReason);
  return (
    <div className="sas-alert sas-alert--danger" role="alert" data-live-error="">
      <Icon name="alert-triangle" />
      <div className="sas-stack-2">
        <span>{version !== null ? t("lab.live_error", { version }) : t("lab.live_error_draft")}</span>
        <ul style={{ margin: 0, paddingInlineStart: 18 }}>
          {shown.map((p) => <li key={p}>{p === "calls" ? <>{t("lab.live_problem.calls_lead")} {callsReason}</> : t(`lab.live_problem.${p}`)} <a href={fix[p].href}>{fix[p].label}</a></li>)}
        </ul>
      </div>
    </div>
  );
}
