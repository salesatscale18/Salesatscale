import { buttonClass } from "@/components/sas/primitives";
import { Icon } from "@/components/sas/icon";
import { appDb, requireAccount } from "@/lib/auth/account";
import { unansweredQuestions } from "@/lib/agent/service";
import { sampleOpenerText } from "@/lib/agent/core/opener";
import { PART_GROUPS } from "@/lib/agent/playbook-parts";
import { t, type Locale, type MessageKey } from "@/lib/i18n";
import { firstParam } from "@/lib/list-kit";
import { flagItemHref, flagItemText, openSourceFlags } from "@/lib/pipeline/source-flags";
import type { SuggestionKind } from "@/lib/pipeline/validate";
import { SourceFlagWhy } from "@/components/sas/source-flag";
import { loadPlaybook } from "./data";
import { gapNotes, PART_LABEL } from "./summaries";
import { GROUP_LABEL, PART_ICON, PlaybookHeader } from "./shell";
import { AnchorRedirect, HowItSounds } from "./home-client";
import { keepSourceFlagAction } from "./actions";

/** The name of the playbook section an item from a source belongs to (the review page's section names). */
const KIND_LABEL: Record<SuggestionKind, MessageKey> = {
  goal: "draft.section.goal", opener: "draft.section.opener", field: "draft.section.fields", discovery_question: "draft.section.fields",
  objection: "draft.section.objections", limit: "draft.section.limits", tone: "draft.section.tone", never: "draft.section.never",
  play_content: "draft.section.plays", play_card: "draft.section.plays", catalog_item: "draft.section.catalog",
};

/** Parts added in P11, tagged "New" as the one-page section list did. */
const NEW_PARTS: ReadonlySet<string> = new Set(["opening", "plays", "after"]);

/**
 * Setup · Playbook (board PlaybookHome): the whole agent on one page of plain
 * lines, one row per part, grouped; each opens the part. Lines come from the
 * saved draft (created from the live version when missing). Old one-page
 * anchors land on their part (AnchorRedirect).
 */
export default async function PlaybookPage({ params, searchParams }: { params: Promise<{ account: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { account: slug } = await params;
  const sp = (await searchParams) ?? {};
  const access = await requireAccount(slug);
  const { account } = access;
  const [data, unanswered] = await Promise.all([loadPlaybook(access), unansweredQuestions(appDb, account.id, 10)]);
  // Playbook items whose source changed or was deleted: they stay in the playbook until the owner decides.
  const itemFlags = (await openSourceFlags(appDb, account.id)).flatMap((fl) => (fl.targetType === "suggestion" ? [fl] : []));
  const flagDone = firstParam(sp, "done") === "flag_kept";
  const flagError = firstParam(sp, "error") === "flag_missing";
  const p = data.draft.playbook;
  const gaps = gapNotes(p, {
    plays: data.playsSummary, unanswered: unanswered.length,
    href: { part: (x) => data.hrefs[x], playsNeeds: `${data.hrefs.plays}?filter=needs`, questions: `${data.base}/setup/knowledge?view=questions` },
  });
  const sells = (["en", "he"] as const).filter((l) => account.languages.includes(l));
  const texts: Partial<Record<Locale, string>> = Object.fromEntries((sells.length ? sells : (["en"] as const)).map((l) => [l, sampleOpenerText(p, account, l)]));
  return (
    <main className="sas-shell__content">
      <AnchorRedirect home={data.home} />
      <PlaybookHeader data={data} />
      {flagDone ? <div className="sas-alert sas-alert--success" role="status"><Icon name="check-circle" /><span>{t("flags.done_kept")}</span></div> : null}
      {flagError ? <div className="sas-alert sas-alert--danger" role="alert"><Icon name="alert-triangle" /><span>{t("flags.error_missing")}</span></div> : null}
      {itemFlags.length ? (
        // One notice line that opens a short list (no script needed): each item, where it lives, why, and Keep.
        <details className="sas-panel sas-flag-panel sas-flag-notice" id="pb-flags" data-playbook-flags="">
          <summary className="sas-flag-panel__head" style={{ display: "flex", alignItems: "center", gap: 8, padding: "12px 16px" }}>
            <span style={{ color: "var(--warning)", display: "inline-flex" }}><Icon name="alert-triangle" /></span>
            <strong style={{ minWidth: 0 }}>{itemFlags.length === 1 ? t("flags.playbook_notice_one") : t("flags.playbook_notice", { n: itemFlags.length })}</strong>
            <span className="sas-flag-notice__chevron"><Icon name="chevron-down" /></span>
          </summary>
          <span className="sas-small" style={{ display: "block", padding: "10px 16px" }}>{t("flags.playbook_sub")}</span>
          <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
            {itemFlags.map((fl) => {
              const text = flagItemText(fl.suggestion.payload);
              return (
                <li
                  key={fl.id} data-flag={fl.id} data-flag-item={fl.suggestion.id}
                  style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px 16px", padding: "11px 16px", borderBlockStart: "1px solid var(--line)" }}
                >
                  <span style={{ flex: "1 1 280px", minWidth: 0, overflowWrap: "anywhere" }}>
                    <span style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                      <span className="sas-chip sas-chip--plain" data-flag-kind={fl.suggestion.kind}>{t(KIND_LABEL[fl.suggestion.kind])}</span>
                      <strong dir="auto" style={{ fontWeight: 600, minWidth: 0 }}>{text}</strong>
                    </span>
                    <span className="sas-small" style={{ display: "block" }}>
                      <SourceFlagWhy reason={fl.reason} title={fl.sourceTitle} href={fl.sourceExists && fl.sourceId ? `${data.base}/setup/sources/${fl.sourceId}` : null} />
                    </span>
                  </span>
                  <span style={{ display: "inline-flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                    <a className={buttonClass("ghost", "sm")} href={flagItemHref(data.base, fl.suggestion.payload)} data-flag-open="">{t("flags.open_item")}</a>
                    <form action={keepSourceFlagAction}>
                      <input type="hidden" name="slug" value={account.slug} />
                      <input type="hidden" name="flagId" value={fl.id} />
                      <button type="submit" className={buttonClass("secondary", "sm")} aria-label={`${t("flags.keep")}: ${text.slice(0, 60)}`} data-flag-keep="">{t("flags.keep")}</button>
                    </form>
                  </span>
                </li>
              );
            })}
          </ul>
        </details>
      ) : null}
      <div className="pb-home">
        <section className="sas-panel pb-home__parts" aria-label={t("playbook.home.parts")} data-testid="playbook-home">
          {PART_GROUPS.map((g) => (
            <div key={g.group} className="pb-home__group" role="group" aria-labelledby={`pb-g-${g.group}`}>
              <h2 className="pb-home__label" id={`pb-g-${g.group}`}>{t(GROUP_LABEL[g.group])}</h2>
              <ul className="pb-home__rows">
                {g.parts.map((part) => {
                  const gap = gaps.find((x) => x.part === part);
                  return (
                    <li key={part}>
                      {/* A row with an amber note goes where that gap is fixed (the row in edit state, or the list). */}
                      <a className="pb-home__row" href={gap?.href ?? data.hrefs[part]} data-part={part}>
                        <span className="pb-home__icon" aria-hidden="true"><Icon name={PART_ICON[part]} /></span>
                        <span className="pb-home__name">{t(PART_LABEL[part])}{NEW_PARTS.has(part) ? <span className="pb-new">{t("playbook.new")}</span> : null}</span>
                        <span className="pb-home__summary" dir="auto">{data.lines[part].summary}</span>
                        {gap ? <span className="pb-home__gap" data-gap={gap.id}>{gap.text}</span> : null}
                        <Icon name="chevron-right" />
                      </a>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </section>
        <aside className="pb-home__aside sas-stack-4">
          <section className="sas-panel pb-aside" aria-labelledby="pb-sounds-h">
            <HowItSounds texts={texts} />
            <a className={buttonClass("secondary", "sm")} href={data.lab}><Icon name="flask-conical" />{t("playbook.test_in_lab")}</a>
          </section>
          {gaps.length ? (
            <section className="sas-panel pb-aside" aria-labelledby="pb-gaps-h" data-testid="worth-a-look">
              <h2 className="sas-heading" id="pb-gaps-h">{t("playbook.gaps.title", { n: gaps.length })}</h2>
              <ul className="pb-gaps">
                {gaps.map((g) => <li key={g.id} data-gap={g.id}>{g.text} <a href={g.href}>{g.link}</a></li>)}
              </ul>
            </section>
          ) : null}
        </aside>
      </div>
    </main>
  );
}
