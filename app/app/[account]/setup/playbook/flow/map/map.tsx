import Link from "next/link";
import { buttonClass } from "@/components/sas/primitives";
import { Icon } from "@/components/sas/icon";
import { t, type MessageKey } from "@/lib/i18n";
import { rowsShown, type MapCard, type MapRow, type MapState, type MapTab, type SetupMapView } from "@/lib/agent/setup-map";
import type { PieceStatus } from "@/lib/agent/setup-map-types";

/**
 * Setup · Playbook › Conversation flow › Map (setup map M2, read only; UX brief and rulings of 15 Dec 2026). A server
 * component: every state is in the URL (`view=map`, `tab`, `open`, `show`), so back, reload and sharing work and it
 * works before scripts load. Links keep the scroll position (scroll={false}).
 *
 * First glance: the one-line summary, the two tabs with their counts, the one-line key, the cards in order with
 * arrows (logical CSS; the arrow icon mirrors in right to left). A card opens its drill-down BELOW the map, full
 * width; the open card carries the pointer. The drill-down: name, kind, how often seen, "To review · N | All · N",
 * close; the sections with their rows in read-only form (no Accept / Remove / Edit and no evidence quotes yet: M3/M4;
 * the evidence count shows as plain text).
 */

export type MapHrefs = {
  /** Conversation flow (no params). */
  flow: string;
  sources: string;
  knowledge: string;
  draft: string;
};

type Params = { tab?: MapTab; open?: string | null; show?: "review" | "all" };

export function mapHref(flow: string, q: Params): string {
  const sp = new URLSearchParams({ view: "map" });
  if (q.tab && q.tab !== "conversation") sp.set("tab", q.tab);
  if (q.open) sp.set("open", q.open);
  if (q.show) sp.set("show", q.show);
  return `${flow}?${sp.toString()}`;
}

/** Steps | Map: the view switch at the top of Conversation flow (only with SETUP_MAP_ENABLED on). */
export function ViewSwitch({ flow, current }: { flow: string; current: "steps" | "map" }) {
  const opt = (id: "steps" | "map", href: string, label: MessageKey) => (
    <Link key={id} scroll={false} className="sas-seg__opt" href={href} data-on={current === id ? "" : undefined} aria-current={current === id ? "page" : undefined} data-view={id}>{t(label)}</Link>
  );
  return (
    <nav className="sas-seg sas-seg--inline pb-map-switch" aria-label={t("map.switch.label")} data-testid="flow-view-switch">
      {opt("steps", flow, "map.switch.steps")}
      {opt("map", mapHref(flow, {}), "map.switch.map")}
    </nav>
  );
}

const STATUS_CLASS: Record<PieceStatus, string> = { new: "sas-pill sas-pill--warning", yours: "sas-pill sas-pill--success", standard: "sas-pill" };

function StatusMark({ status, locked }: { status: PieceStatus; locked?: boolean }) {
  return (
    <span className={STATUS_CLASS[status]} data-row-status={status}>
      {locked ? <Icon name="lock" /> : null}{t(`map.status.${status}` as MessageKey)}
    </span>
  );
}

function evidenceText(e: NonNullable<MapRow["evidence"]>): string {
  if (e.unit === "calls") return e.n === 1 ? t("map.evidence.calls_one") : t("map.evidence.calls", { n: e.n });
  return e.n === 1 ? t("map.evidence.documents_one") : t("map.evidence.documents", { n: e.n });
}

function Row({ r }: { r: MapRow }) {
  return (
    <li className="pb-map-row" data-row={r.id} data-status={r.status} data-locked={r.locked ? "" : undefined}>
      <span className="pb-map-row__main">
        <span className="pb-map-row__text" dir="auto">{r.text}</span>
        {r.second ? <span className="sas-small pb-map-row__second" dir="auto">{r.second}</span> : null}
        {r.info ? <span className="sas-small pb-map-row__info" data-row-info="">{r.info}</span> : null}
      </span>
      <span className="pb-map-row__marks">
        {r.tag ? <span className={`sas-pill pb-map-row__tag${r.tag === "quote" ? " sas-pill--info" : ""}`} data-row-tag={r.tag}>{t(`map.tag.${r.tag}` as MessageKey)}</span> : null}
        {r.evidence ? <span className="sas-small pb-map-row__evidence" data-row-evidence="">{evidenceText(r.evidence)}</span> : null}
        <StatusMark status={r.status} locked={r.locked} />
      </span>
    </li>
  );
}

const PILL_CLASS: Record<NonNullable<MapCard["pill"]>["kind"], string> = {
  review: "sas-pill sas-pill--warning", none: "sas-pill", not_available: "sas-pill", no_clear_ending: "sas-pill",
};

function Card({ c, open, href, last, arrows }: { c: MapCard; open: boolean; href: string; last: boolean; arrows: boolean }) {
  return (
    <li className="pb-map__item">
      <Link
        scroll={false} href={href} className="pb-map__card" data-card={c.id} aria-current={open ? "true" : undefined}
        data-dashed={c.dashed ? "" : undefined} data-off={c.off ? "" : undefined}
      >
        <span className="pb-map__top">
          {c.number ? <span className="pb-flow__num" aria-label={t("map.card.step", { n: c.number })}>{c.number}</span> : null}
          <span className="pb-map__name" dir="auto">{c.name}</span>
        </span>
        {c.kind ? <span className="sas-small pb-map__kind" data-card-kind="">{c.kind}</span> : null}
        {c.off ? <span className="sas-small pb-map__kind" data-card-off="">{t("map.card.off")}</span> : null}
        {c.seen ? <span className="sas-small pb-map__seen" data-card-seen="">{c.seen}</span> : null}
        {c.pill ? <span className={`${PILL_CLASS[c.pill.kind]} pb-map__pill`} data-card-pill={c.pill.kind}>{c.pill.text}</span> : null}
      </Link>
      {arrows && !last ? <span className="pb-map__arrow" aria-hidden="true"><Icon name="arrow-right" /></span> : null}
    </li>
  );
}

function Drill({ c, state, flow, analysis }: { c: MapCard; state: MapState; flow: string; analysis: boolean }) {
  const show = state.show;
  const at = (s: "review" | "all") => mapHref(flow, { tab: c.tab, open: c.id, show: s });
  return (
    <section className="pb-map__drill" id="map-drill" aria-labelledby="map-drill-h" data-testid="map-drill" data-open={c.id} data-show={show}>
      <div className="pb-map__drill-head">
        <span className="pb-map__drill-title">
          <h3 className="sas-heading" id="map-drill-h" dir="auto">{c.name}</h3>
          {c.kind ? <span className="sas-small">{c.kind}</span> : null}
          {c.seen ? <span className="sas-small" data-drill-seen="">{c.seen}</span> : null}
        </span>
        {analysis ? (
          <nav className="sas-seg sas-seg--inline pb-map__show" aria-label={t("map.drill.show")} data-testid="map-show">
            <Link scroll={false} className="sas-seg__opt" href={at("review")} data-on={show === "review" ? "" : undefined} aria-current={show === "review" ? "true" : undefined} data-show-opt="review">{t("map.drill.to_review", { n: c.toReview })}</Link>
            <Link scroll={false} className="sas-seg__opt" href={at("all")} data-on={show === "all" ? "" : undefined} aria-current={show === "all" ? "true" : undefined} data-show-opt="all">{t("map.drill.all", { n: c.total })}</Link>
          </nav>
        ) : null}
        <Link scroll={false} className={buttonClass("ghost", "sm")} href={mapHref(flow, { tab: c.tab })} aria-label={t("map.drill.close_label", { name: c.name })} data-testid="map-close">
          <Icon name="x" />{t("map.drill.close")}
        </Link>
      </div>
      {c.sections.map((s, i) => {
        const shown = rowsShown(s, show);
        return (
          <section key={`${s.id}.${i}`} className="pb-map__sec" aria-labelledby={`map-sec-${i}`} data-section={s.id}>
            <h4 className="pb-map__sec-h" id={`map-sec-${i}`}>{s.title}</h4>
            {shown.length ? <ul className="pb-map__rows">{shown.map((r) => <Row key={r.id} r={r} />)}</ul> : (
              <p className="sas-small pb-muted pb-map__empty" data-section-empty="">{show === "review" ? t("map.drill.nothing") : s.empty}</p>
            )}
            {s.note ? <p className="sas-small pb-muted" data-section-note="">{s.note}</p> : null}
          </section>
        );
      })}
    </section>
  );
}

/** The map: summary, tabs, key, the cards with arrows, and the open card's drill-down below. */
export function SetupMap({ view, state, hrefs }: { view: SetupMapView; state: MapState; hrefs: MapHrefs }) {
  const tab = view.tabs.find((x) => x.id === state.tab)!;
  const open = state.open && state.open.tab === tab.id ? state.open : null;
  return (
    <div className="pb-map" data-testid="setup-map" data-tab={tab.id} data-analysis={view.analysis ? "" : undefined}>
      <p className="pb-map__summary" data-testid="map-summary">
        <span>{view.summary}</span>
        {view.analysis ? null : <a className={buttonClass("secondary", "sm")} href={hrefs.sources} data-testid="map-add-sources"><Icon name="plus" />{t("map.add_sources")}</a>}
        {view.elsewhere ? <a className="sas-small" href={hrefs.draft} data-testid="map-elsewhere">{view.elsewhere === 1 ? t("map.elsewhere_one") : t("map.elsewhere", { n: view.elsewhere })}</a> : null}
      </p>
      <nav className="sas-tabs pb-map__tabs" aria-label={t("map.tabs.label")} data-testid="map-tabs">
        {view.tabs.map((x) => (
          <Link key={x.id} scroll={false} className="sas-tab" href={mapHref(hrefs.flow, { tab: x.id })} aria-current={x.id === tab.id ? "page" : undefined} data-tab={x.id}>
            {x.label}
            {x.count !== null ? <span className="sas-num" aria-label={t("map.tab.count", { n: x.count })} data-tab-count="">{x.count}</span> : null}
          </Link>
        ))}
      </nav>
      <p className="sas-small pb-map__key" data-testid="map-key">
        <span className="sas-sr">{t("map.key.label")}: </span>
        {view.key.map((k) => (
          <span key={k.status} className="pb-map__key-item" data-key={k.status}><StatusMark status={k.status} /><span>{k.text}</span></span>
        ))}
      </p>
      <ol className="pb-map__strip" aria-label={t(tab.id === "conversation" ? "map.strip.conversation" : "map.strip.any")} data-testid="map-strip" data-ordered={tab.id === "conversation" ? "" : undefined}>
        {tab.cards.map((c, i) => (
          <Card
            key={c.id} c={c} open={open?.id === c.id} last={i === tab.cards.length - 1} arrows={tab.id === "conversation"}
            href={open?.id === c.id ? mapHref(hrefs.flow, { tab: tab.id }) : mapHref(hrefs.flow, { tab: tab.id, open: c.id })}
          />
        ))}
      </ol>
      {open ? <Drill c={open} state={state} flow={hrefs.flow} analysis={view.analysis} /> : null}
      {tab.id === "any" ? <p className="sas-small pb-map__knowledge" data-testid="map-knowledge"><a href={hrefs.knowledge}>{view.knowledgeLine}</a></p> : null}
    </div>
  );
}
