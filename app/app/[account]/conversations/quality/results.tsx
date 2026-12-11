/**
 * Conversations › Quality, the parts below the tabs (WP4; UX rulings 11 Dec): one filter row (the inbox's menus), one
 * summary line, a grey note when the playbook changed in the window, then one ranked list of checks. Each check row
 * opens to the conversations that failed it, each with "See the moment" (the inbox thread at that reply, the agent's
 * steps shown). Inferred failures are a grey "+m possible" with an (i), never added to the count or the ranking, never
 * green. Under QUALITY_MIN_SAMPLE conversations the shares are left out. Green only for "No problems found". Platform
 * staff also see each check's id and its full counts, and the conversation ids.
 */
import type { ReactNode } from "react";
import { Icon } from "@/components/sas/icon";
import { InfoTip } from "@/components/sas/info-tip";
import { MenuEnhancer } from "@/components/sas/list-kit-client";
import { formatDayIn, formatDayMonthIn } from "@/lib/format";
import { t } from "@/lib/i18n";
import {
  QUALITY_CHANNELS, QUALITY_HITS_SHOWN, QUALITY_KINDS, QUALITY_MIN_SAMPLE, QUALITY_PERIODS, QUALITY_WINDOW, changeDayOf, qualityParams,
  type QualityFilter, type QualityHit, type QualityReport, type QualityRow,
} from "@/lib/adherence/summary";
import { ConversationTabs } from "../tabs";

export type QualityVersion = { id: string; version: number; status: string };

/** The page's URL for a filter (defaults left out). */
export function qualityHref(base: string, f: QualityFilter): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(qualityParams(f))) if (v) p.set(k, v);
  const s = p.toString();
  return s ? `${base}?${s}` : base;
}

/** "See the moment": the inbox thread with the agent's steps shown, at the reply when the check names one. */
export function momentHref(slug: string, hit: Pick<QualityHit, "conversationId" | "messageId">): string {
  return `/app/${slug}/conversations?c=${hit.conversationId}&steps=1${hit.messageId ? `#m-${hit.messageId}` : "#thread"}`;
}

/** One row of menus, the inbox's controls (details menus of plain links: they work without JS). Wraps on a phone. */
export function QualityFilters({ filter, versions, href }: { filter: QualityFilter; versions: QualityVersion[]; href: (p: Partial<QualityFilter>) => string }) {
  const versionLabel = (v: string) => v === "live" ? t("quality.filter.version.live") : v === "all" ? t("quality.filter.version.all")
    : t("quality.filter.version.n", { n: versions.find((x) => x.id === v)?.version ?? "?" });
  // The start day is a plain date (the account's day): shown as written.
  const periodLabel = filter.from ? t("quality.filter.from", { day: formatDayIn(new Date(`${filter.from}T12:00:00Z`), "UTC") }) : t("quality.filter.days", { n: filter.days });
  const menu = (name: string, label: string, current: string, items: { key: string; label: string; href: string; on: boolean }[]) => (
    <details className="sas-rowmenu sas-inbox__menu" data-quality-filter={name} data-menu-match="trigger">
      <summary className="sas-inbox__select" aria-haspopup="true" title={label}>
        <span className="sas-sr">{label}: </span><span className="sas-oneline">{current}</span>
        <Icon name="chevron-down" />
      </summary>
      <nav className="sas-rowmenu__list" aria-label={label}>
        {items.map((i) => (
          <a key={i.key} className="sas-rowmenu__item sas-inbox__option" href={i.href} aria-current={i.on ? "page" : undefined}>{i.label}</a>
        ))}
      </nav>
      <MenuEnhancer />
    </details>
  );
  return (
    <div className="sas-quality__filters" role="group" aria-label={t("quality.filters")}>
      {menu("version", t("quality.filter.version"), versionLabel(filter.version), [
        { key: "live", label: versionLabel("live"), href: href({ version: "live" }), on: filter.version === "live" },
        { key: "all", label: versionLabel("all"), href: href({ version: "all" }), on: filter.version === "all" },
        ...[...versions].reverse().map((v) => ({ key: v.id, label: versionLabel(v.id), href: href({ version: v.id }), on: filter.version === v.id })),
      ])}
      {menu("channel", t("quality.filter.channel"), t(`quality.filter.channel.${filter.channel}`),
        QUALITY_CHANNELS.map((c) => ({ key: c, label: t(`quality.filter.channel.${c}`), href: href({ channel: c }), on: filter.channel === c })))}
      {menu("period", t("quality.filter.period"), periodLabel,
        QUALITY_PERIODS.map((d) => ({ key: String(d), label: t("quality.filter.days", { n: d }), href: href({ days: d, from: null }), on: !filter.from && filter.days === d })))}
      {menu("kind", t("quality.filter.kind"), t(`quality.filter.kind.${filter.kind}`),
        QUALITY_KINDS.map((k) => ({ key: k, label: t(`quality.filter.kind.${k}`), href: href({ kind: k }), on: filter.kind === k })))}
    </div>
  );
}

/** The page around the results: the title, the two tabs, the panel with the filter row (the results go in `children`). */
export function QualityFrame({ slug, filter, versions, children }: { slug: string; filter: QualityFilter; versions: QualityVersion[]; children: ReactNode }) {
  const base = `/app/${slug}/conversations/quality`;
  return (
    <main className="sas-shell__content sas-quality-page">
      <header className="sas-page-head">
        <h1 className="sas-title">{t("inbox.title")}</h1>
      </header>
      <ConversationTabs slug={slug} current="quality" />
      <section className="sas-panel sas-quality" aria-labelledby="quality-h">
        <h2 id="quality-h" className="sas-sr">{t("quality.tab.quality")}</h2>
        <QualityFilters filter={filter} versions={versions} href={(patch) => qualityHref(base, { ...filter, ...patch })} />
        {children}
      </section>
    </main>
  );
}

const pct = (k: number, n: number) => (n > 0 ? Math.round((k / n) * 100) : 0);

/** "in 12 of 140" with the count in bold (the count is the row's number; the rest is grey). */
function shareParts(k: number, n: number) {
  const [before, after] = t("quality.share", { k: "\u0000", n }).split("\u0000");
  return <span className="sas-small">{before}<strong className="sas-num sas-quality__k" data-problems="">{k}</strong>{after}</span>;
}

function CheckRow({ row, counted, compare, slug, zone, platform }: { row: QualityRow; counted: number; compare: boolean; slug: string; zone: string | null; platform: boolean }) {
  const name = t(`quality.check.${row.id}`);
  const shown = row.hits.slice(0, QUALITY_HITS_SHOWN);
  return (
    <li data-check={row.id} className="sas-quality__item">
      <details className="sas-quality__row">
        <summary className="sas-quality__sum">
          <Icon name="chevron-down" />
          <span className="sas-quality__name">{name}</span>
          {row.problems > 0 ? (
            <span className="sas-quality__count">
              {compare ? (
                <>
                  <span data-share="">{shareParts(row.problems, counted)}</span>
                  <span className="sas-quality__bar" aria-hidden="true"><span style={{ inlineSize: `${Math.max(2, pct(row.problems, counted))}%` }} /></span>
                </>
              ) : <strong className="sas-num" data-problems="">{row.problems}</strong>}
            </span>
          ) : null}
        </summary>
        <div className="sas-quality__hits">
          {platform ? (
            <p className="sas-small sas-quality__tech" data-tech="">
              {t("quality.tech", { id: row.id, p: row.problems, m: row.possible, c: row.cantTell, pass: row.pass, na: row.na })}
            </p>
          ) : null}
          <ul className="sas-list" aria-label={t("quality.hits")}>
            {shown.map((h) => (
              <li key={h.conversationId} className="sas-quality__hit" data-hit={h.possible ? "possible" : "problem"}>
                <span className="sas-quality__who" dir="ltr">
                  <bdi dir="auto">{h.leadName}</bdi>{h.company ? <span className="sas-small"> · <bdi dir="auto">{h.company}</bdi></span> : null}
                </span>
                <span className="sas-small">
                  {formatDayMonthIn(h.startedAt, zone)}
                  {h.possible ? <> · {t("quality.hit_possible")}</> : null}
                  {platform ? <> · <code>{h.conversationId}</code></> : null}
                </span>
                <a className="sas-small" href={momentHref(slug, h)} data-see-moment="">{t("flowtest.see_moment")}</a>
              </li>
            ))}
          </ul>
          {row.hits.length > shown.length ? <p className="sas-small sas-quality__more">{t("quality.hits_more", { n: row.hits.length - shown.length })}</p> : null}
        </div>
      </details>
      {/* Outside the summary (a button can't sit inside it), on the same line by the grid. */}
      {row.possible > 0 ? (
        <span className="sas-small sas-quality__possible" data-possible="">
          {t("quality.possible", { m: row.possible })}
          <InfoTip label={t("quality.possible_label")}>{t("quality.possible_info")}</InfoTip>
        </span>
      ) : null}
    </li>
  );
}

export function QualityResults({ report, slug, zone, platform, fromHref }: {
  report: QualityReport; slug: string; zone: string | null; platform: boolean; fromHref: (day: string) => string;
}) {
  const { counted, total, withProblems, rows, quiet, playbookChange } = report;
  if (counted === 0) {
    return (
      <div className="sas-empty" style={{ border: 0 }} data-quality-empty="">
        <span className="sas-empty__icon sas-empty__icon--agent"><Icon name="message-circle" /></span>
        <strong>{t("quality.empty.title")}</strong>
        <span className="sas-small">{report.filter.version === "live" && !report.liveVersionId ? t("quality.empty.no_live") : t("quality.empty.hint")}</span>
      </div>
    );
  }
  const compare = counted >= QUALITY_MIN_SAMPLE;
  const problemRows = rows.filter((r) => r.problems > 0 || r.possible > 0);
  const day = playbookChange ? changeDayOf(playbookChange.at, zone) : null;
  return (
    <div className="sas-quality__body">
      <p className="sas-quality__summary" data-summary="">
        {counted === 1 ? t("quality.summary.conversation_one") : t("quality.summary.conversations", { n: counted })}
        {withProblems > 0 ? <>{" · "}{t("quality.summary.problems", { k: withProblems })}</> : null}
      </p>
      {report.recorded === 0 ? <p className="sas-small sas-quality__note" data-not-recorded="">{t("quality.not_recorded")}</p> : null}
      {playbookChange && day ? (
        <p className="sas-small sas-quality__note" data-playbook-changed="">
          {t("quality.changed", { day: formatDayMonthIn(playbookChange.at, zone) })}{" "}
          {report.filter.from === day ? null : <a href={fromHref(day)}>{t("quality.changed_link", { day: formatDayMonthIn(playbookChange.at, zone) })}</a>}
        </p>
      ) : null}
      {!compare ? <p className="sas-small sas-quality__note" data-too-few="">{t("quality.too_few")}</p> : null}
      {withProblems === 0 ? (
        <p className="sas-quality__none" data-none="">
          <Icon name="check-circle" />
          <span>{counted === 1 ? t("quality.none_one") : t("quality.none", { n: counted })}</span>
        </p>
      ) : null}
      {problemRows.length ? (
        <ul className="sas-list sas-quality__list">
          {problemRows.map((r) => <CheckRow key={r.id} row={r} counted={counted} compare={compare} slug={slug} zone={zone} platform={platform} />)}
        </ul>
      ) : null}
      <p className="sas-small sas-quality__foot">
        {quiet.length && problemRows.length ? <>{quiet.length === 1 ? t("quality.quiet_one") : t("quality.quiet", { n: quiet.length })} </> : null}
        {total > counted ? t("quality.window.capped", { counted, total }) : t("quality.window.all", { window: QUALITY_WINDOW })}
      </p>
    </div>
  );
}
