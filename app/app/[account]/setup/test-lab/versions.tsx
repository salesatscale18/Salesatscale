/**
 * Agent versions in the test lab (owner, 4 Dec; calm layout per the owner's
 * design note). The page head has one button, Save version: a small inline
 * dialog with an optional name, Save, and the quiet "Save and make live".
 * The Versions panel lists one compact row per version ("v6 · Value-first
 * pricing · 4 Dec" and the Live mark); a saved row's actions (Compare with
 * live, Make live, Start from this version, Rename) sit behind its "⋯" menu,
 * each step that asks first as a small inline dialog inside the menu. Rows
 * after the first five fold under "Show all versions". Everything opens
 * without JS (<details>). The server actions do the checks (./actions.ts).
 */
import type { ReactNode } from "react";
import type { AgentVersion } from "@/db/schema";
import { Button, buttonClass } from "@/components/sas/primitives";
import { Icon } from "@/components/sas/icon";
import { MenuEnhancer } from "@/components/sas/list-kit-client";
import { statusDef } from "@/lib/domain/status";
import { t } from "@/lib/i18n";
import { VERSION_NAME_MAX, versionLabel, versionLiveSince, versionName } from "@/lib/agent/version-label";
import type { MakeLiveProblem } from "@/lib/agent/service";
import { makeLiveAction, publishAction, renameVersionAction, saveVersionAction, startFromVersionAction } from "./actions";
import "./versions.css";

export const LIVE_PROBLEMS: readonly MakeLiveProblem[] = ["catalog", "prices"];
/** Rows shown before "Show all versions". */
export const VERSIONS_SHOWN = 5;

const hidden = (slug: string, versionId?: string) => (
  <>
    <input type="hidden" name="slug" value={slug} />
    {versionId ? <input type="hidden" name="versionId" value={versionId} /> : null}
  </>
);

/** The name field of Save version and Rename (≤40 characters). */
function NameField({ id, value }: { id: string; value: string | null }) {
  return (
    <div className="sas-stack-2">
      <label className="sas-input-label" htmlFor={id}>{t("lab.version_name")}</label>
      <input className="sas-input" id={id} name="name" defaultValue={value ?? ""} maxLength={VERSION_NAME_MAX} autoComplete="off" aria-describedby={`${id}-hint`} />
      <span className="sas-small" id={`${id}-hint`}>{t("lab.version_name_hint")}</span>
    </div>
  );
}

/**
 * Page head: Save version. Its dialog asks for an optional name (prefilled
 * with the draft's) and offers the quiet "Save and make live" next to Save;
 * both buttons send the same name.
 */
export function SaveVersionControls({ slug, draft }: { slug: string; draft: Pick<AgentVersion, "version" | "changeNote"> }) {
  return (
    <details className="lab-ver-dialog" data-save-version="">
      <summary className={buttonClass("primary")}><Icon name="bookmark" />{t("lab.save_version")}</summary>
      <form action={saveVersionAction} className="lab-ver-dialog__panel sas-stack-2" role="dialog" aria-label={t("lab.save_version")}>
        {hidden(slug)}
        <span className="sas-small">{t("lab.save_version_help", { version: draft.version })}</span>
        <NameField id="lab-save-name" value={versionName(draft)} />
        <div className="lab-ver-dialog__actions">
          <Button type="submit" variant="primary" size="sm">{t("lab.save")}</Button>
          <button type="submit" formAction={publishAction} className="lab-ver-quiet" data-save-and-live="">{t("lab.save_and_live")}</button>
        </div>
      </form>
    </details>
  );
}

/** One menu step that asks first: its item opens a small inline dialog inside the menu. */
function MenuStep({ label, icon, data, children }: { label: string; icon: "rocket" | "copy" | "pen"; data: string; children: ReactNode }) {
  return (
    <details className="lab-ver-step" {...{ [`data-${data}`]: "" }}>
      <summary className="sas-rowmenu__item"><Icon name={icon} />{label}</summary>
      <div className="lab-ver-step__panel sas-stack-2" role="dialog" aria-label={label}>{children}</div>
    </details>
  );
}

type Row = Pick<AgentVersion, "id" | "version" | "status" | "changeNote" | "updatedAt" | "publishedAt">;

/** The "⋯" menu of a saved or the live version. */
function VersionMenu({ slug, v, live, draft, compareHref }: { slug: string; v: Row; live: Row | null; draft: Row | null; compareHref: string | null }) {
  const label = t("lab.version_menu", { version: v.version });
  return (
    <details className="sas-rowmenu" data-version-menu="">
      <summary className="sas-rowmenu__button" aria-haspopup="true" title={label}>
        <Icon name="ellipsis" />
        <span className="sas-sr">{label}</span>
      </summary>
      <div className="sas-rowmenu__list lab-ver-menu">
        {compareHref ? <a className="sas-rowmenu__item" href={compareHref} data-compare-with-live=""><Icon name="layers" />{t("compare.with_live")}</a> : null}
        {v.status === "retired" ? (
          <MenuStep label={t("lab.make_live")} icon="rocket" data="make-live">
            <span className="sas-small">{live ? t("lab.make_live_confirm_from", { version: v.version, live: live.version }) : t("lab.make_live_confirm", { version: v.version })}</span>
            <form action={makeLiveAction}>{hidden(slug, v.id)}<Button type="submit" variant="primary" size="sm">{t("lab.make_live_yes")}</Button></form>
          </MenuStep>
        ) : null}
        <MenuStep label={t("lab.start_from")} icon="copy" data="start-from">
          <span className="sas-small">{t("lab.start_from_confirm", { version: v.version, draft: draft?.version ?? v.version + 1 })}</span>
          <form action={startFromVersionAction}>{hidden(slug, v.id)}<Button type="submit" variant="primary" size="sm">{t("lab.start_from_yes")}</Button></form>
        </MenuStep>
        <MenuStep label={t("lab.rename")} icon="pen" data="rename">
          <form action={renameVersionAction} className="sas-stack-2">
            {hidden(slug, v.id)}
            <NameField id={`lab-rename-${v.id}`} value={versionName(v)} />
            <div><Button type="submit" variant="primary" size="sm">{t("lab.save")}</Button></div>
          </form>
        </MenuStep>
      </div>
      <MenuEnhancer />
    </details>
  );
}

/**
 * The Versions list: one compact row each, newest first. `detail` is the
 * row's extra small line (the draft's changes from live; model and effort for
 * platform admins); `title` the full date for a hover.
 */
export function VersionsList({ slug, versions, lab, day, detail }: {
  slug: string;
  versions: readonly Row[];
  lab: string;
  day: (d: Date) => string;
  detail?: (v: Row) => ReactNode;
}) {
  const live = versions.find((v) => v.status === "live") ?? null;
  const draft = versions.find((v) => v.status === "draft") ?? null;
  const row = (v: Row) => {
    // Compare (board VersionCompareEntry): the draft against live, an earlier version against live (older on the left).
    const compareHref = live && v.id !== live.id ? `${lab}/compare?${v.status === "draft" ? `a=${live.id}&b=${v.id}` : `a=${v.id}&b=${live.id}`}` : null;
    const since = versionLiveSince(v);
    const extra = detail?.(v);
    return (
      <li key={v.id} className="lab-ver-row" data-version-row={v.status}>
        <div className="lab-ver-row__main">
          <span className="lab-ver-row__text">
          <span className="lab-ver-row__label" data-version-label="">{versionLabel(v, day)}</span>
          {v.status === "live" ? (
            // The Live mark (blue here, board VersionCompareEntry): "Live since 4 Dec".
            <span className="sas-pill sas-pill--info" data-status="agent_version.live" data-live-mark="">
              <Icon name={statusDef("agent_version", "live").icon} />{since ? t("lab.live_since", { date: day(since) }) : t("lab.live_mark")}
            </span>
          ) : null}
          {v.status === "draft" && compareHref ? <a className="lab-ver-row__link sas-small" href={compareHref} aria-label={t("compare.with_live_label", { version: v.version })} data-compare-with-live="">{t("compare.with_live")}</a> : null}
          </span>
          {v.status !== "draft" ? <span className="lab-ver-row__menu"><VersionMenu slug={slug} v={v} live={live} draft={draft} compareHref={compareHref} /></span> : null}
        </div>
        {extra ? <span className="sas-small">{extra}</span> : null}
      </li>
    );
  };
  const first = versions.slice(0, VERSIONS_SHOWN);
  const rest = versions.slice(VERSIONS_SHOWN);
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

/** Why a version could not go live, with where to fix it. */
export function LiveError({ base, version, problems }: { base: string; version: number | null; problems: MakeLiveProblem[] }) {
  const fix: Record<MakeLiveProblem, { href: string; label: string }> = {
    catalog: { href: `${base}/setup/catalog`, label: t("lab.live_problem.fix_catalog") },
    prices: { href: `${base}/setup/price-lists`, label: t("lab.live_problem.fix_prices") },
  };
  return (
    <div className="sas-alert sas-alert--danger" role="alert" data-live-error="">
      <Icon name="alert-triangle" />
      <div className="sas-stack-2">
        <span>{version !== null ? t("lab.live_error", { version }) : t("lab.live_error_draft")}</span>
        <ul style={{ margin: 0, paddingInlineStart: 18 }}>
          {problems.map((p) => <li key={p}>{t(`lab.live_problem.${p}`)} <a href={fix[p].href}>{fix[p].label}</a></li>)}
        </ul>
      </div>
    </div>
  );
}
