/**
 * Conversations › Quality, the parts below the tabs (WP4; UX rulings 11 Dec): one filter row (the inbox's menus), one
 * summary line, a grey note when the playbook changed in the window, then one ranked list of checks. Each check row
 * opens to the conversations that failed it, each with "See the moment" (the inbox thread at that reply, the agent's
 * steps shown). Inferred failures are a grey "+m possible" with an (i), never added to the count or the ranking, never
 * green. Failures caught before the buyer saw them go in a closed grey fold at the bottom. Under QUALITY_MIN_SAMPLE conversations the shares are left out. Green only for "No problems found". Platform
 * staff also see each check's id and its full counts, and the conversation ids.
 */
import type { ReactNode } from "react";
import { Icon } from "@/components/sas/icon";
import { InfoTip } from "@/components/sas/info-tip";
import { MenuEnhancer } from "@/components/sas/list-kit-client";
import { formatDayIn, formatDayMonthIn } from "@/lib/format";
import { t } from "@/lib/i18n";
import {
  QUALITY_CHANNELS, QUALITY_HITS_SHOWN, QUALITY_KINDS, QUALITY_MIN_SAMPLE, QUALITY_PERIODS, STAFF_ONLY_ROWS, changeDayOf, qualityParams,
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
        <ConversationTabs slug={slug} current="quality" />
      </header>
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

/** Conversations as rows that are links (44px): the latest QUALITY_HITS_SHOWN, then "Show all {n}" opens the rest in place. */
function HitList({ hits, slug, zone, platform }: { hits: QualityHit[]; slug: string; zone: string | null; platform: boolean }) {
  const item = (h: QualityHit) => (
    <li key={h.conversationId}>
      <a className="sas-quality__hit" href={momentHref(slug, h)} data-hit={h.possible ? "possible" : "problem"} data-see-moment="">
        <span className="sas-quality__who" dir="ltr">
          <bdi dir="auto">{h.leadName}</bdi>{h.company ? <span className="sas-small"> · <bdi dir="auto">{h.company}</bdi></span> : null}
        </span>
        <span className="sas-small">
          {formatDayMonthIn(h.startedAt, zone)}
          {h.possible ? <> · {t("quality.hit_possible")}</> : null}
          {platform ? <> · <code>{h.conversationId}</code></> : null}
        </span>
        <span className="sas-quality__moment">{t("flowtest.see_moment")}</span>
      </a>
    </li>
  );
  const first = hits.slice(0, QUALITY_HITS_SHOWN);
  const rest = hits.slice(QUALITY_HITS_SHOWN);
  return (
    <>
      <ul className="sas-list" aria-label={t("quality.hits")}>{first.map(item)}</ul>
      {rest.length ? (
        <details className="sas-quality__all" data-show-all="">
          <summary className="sas-small">{t("quality.show_all", { n: hits.length })}</summary>
          <ul className="sas-list" aria-label={t("quality.hits")}>{rest.map(item)}</ul>
        </details>
      ) : null}
    </>
  );
}

const techLine = (row: QualityRow) => t("quality.tech", { id: row.id, p: row.problems, m: row.possible, caught: row.caught, c: row.cantTell, pass: row.pass, na: row.na });

function CheckRow({ row, counted, compare, slug, zone, platform }: { row: QualityRow; counted: number; compare: boolean; slug: string; zone: string | null; platform: boolean }) {
  return (
    <li data-check={row.id} className="sas-quality__item">
      <details className="sas-quality__row">
        <summary className="sas-quality__sum">
          <Icon name="chevron-down" />
          <span className="sas-quality__name">
            {t(`quality.check.${row.id}`)}
            {STAFF_ONLY_ROWS.has(row.id) ? <span className="sas-small" data-staff-only=""> · {t("quality.staff_only")}</span> : null}
          </span>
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
          {platform ? <p className="sas-small sas-quality__tech" data-tech="">{techLine(row)}</p> : null}
          <HitList hits={row.hits} slug={slug} zone={zone} platform={platform} />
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

/** Failures the buyer never saw (the figure guard fixed the reply before it was sent): a closed, grey fold at the bottom. */
function CaughtFold({ rows, slug, zone, platform }: { rows: QualityRow[]; slug: string; zone: string | null; platform: boolean }) {
  const n = rows.reduce((s, r) => s + r.caught, 0);
  return (
    <details className="sas-quality__caught" data-caught="">
      <summary className="sas-quality__sum sas-quality__caught-sum">
        <Icon name="chevron-down" />
        <span className="sas-quality__name">{t("quality.caught", { n })}</span>
      </summary>
      <ul className="sas-list">
        {rows.map((r) => (
          <li key={r.id} data-caught-check={r.id} className="sas-quality__caught-row">
            <p className="sas-small sas-quality__caught-name">{t(`quality.check.${r.id}`)} · <span className="sas-num">{r.caught}</span></p>
            {platform ? <p className="sas-small sas-quality__tech">{techLine(r)}</p> : null}
            <HitList hits={r.caughtHits} slug={slug} zone={zone} platform={platform} />
          </li>
        ))}
      </ul>
    </details>
  );
}

export function QualityResults({ report, slug, zone, platform, fromHref }: {
  report: QualityReport; slug: string; zone: string | null; platform: boolean; fromHref: (day: string) => string;
}) {
  const { counted, withProblems, rows, caught, quiet, playbookChange } = report;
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
  const day = playbookChange ? changeDayOf(playbookChange.at, zone) : null;
  const foundSomething = rows.length > 0 || caught.length > 0;
  return (
    <div className="sas-quality__body">
      <p className="sas-quality__summary" data-summary="">
        {counted === 1 ? t("quality.summary.conversation_one") : t("quality.summary.conversations", { n: counted })}
        {withProblems > 0 ? <>{" · "}{t("quality.summary.problems", { k: withProblems })}</> : null}
      </p>
      {/* Only when the period reaches back before replies were recorded. */}
      {report.beforeRecording > 0 ? <p className="sas-small sas-quality__note" data-not-recorded="">{t("quality.not_recorded")}</p> : null}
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
      {rows.length ? (
        <ul className="sas-list sas-quality__list">
          {rows.map((r) => <CheckRow key={r.id} row={r} counted={counted} compare={compare} slug={slug} zone={zone} platform={platform} />)}
        </ul>
      ) : null}
      {caught.length ? <CaughtFold rows={caught} slug={slug} zone={zone} platform={platform} /> : null}
      <p className="sas-small sas-quality__foot" data-foot="">
        {counted === 1 ? t("quality.foot_one") : t("quality.foot", { n: counted })}
        {foundSomething && quiet.length ? <> {quiet.length === 1 ? t("quality.foot_quiet_one") : t("quality.foot_quiet", { k: quiet.length })}</> : null}
      </p>
    </div>
  );
}
