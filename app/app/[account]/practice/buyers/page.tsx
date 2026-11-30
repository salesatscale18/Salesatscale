import { notFound } from "next/navigation";
import { buttonClass } from "@/components/sas/primitives";
import { Icon } from "@/components/sas/icon";
import { SidePanel } from "@/components/sas/list-kit";
import { BuyerAvatar, DifficultyPill } from "@/components/sas/practice/buyer-avatar";
import { appDb, requireAccount } from "@/lib/auth/account";
import { languageName } from "@/lib/agent/core/names";
import { DEFAULT_PLAYS } from "@/lib/agent/core/plays";
import { PLAY_KEYS, type PracticeBuyer } from "@/db/schema";
import { t, type MessageKey } from "@/lib/i18n";
import { practiceAccess } from "@/lib/practice/access";
import { COMPANY_LOOK_KEYS, LOOK_KEYS, lookId } from "@/lib/practice/buyer-look";
import {
  BUYER_LIMITS, buyerQuestions, getCompanyBuyer, listCompanyBuyers, nextNameAndLook, platformBuyersOff,
} from "@/lib/practice/company-buyers";
import { personaTemplates } from "@/lib/practice/personas";
import { setBuyerStatusAction } from "./actions";
import { BuyerForm, type BuyerFormDefaults } from "./buyer-form";
import { PlatformSwitch } from "./platform-switch";

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

const ERRORS: Record<string, MessageKey> = {
  last_buyer: "practice.buyers.err.last_buyer",
  not_found: "practice.buyers.err.not_found",
};

/** The form's values for a stored buyer. */
function defaultsOf(b: PracticeBuyer): BuyerFormDefaults {
  const s = b.sheet;
  return {
    buyerId: b.id, name: b.name, look: b.look, title: b.title, description: b.description, difficulty: b.difficulty, goodOutcome: s.goodOutcome,
    language: b.language ?? "", who: s.who, situation: s.situation, attitude: s.attitude,
    concernSurface: s.concern?.surface ?? "", concernWhen: s.concern?.when ?? "", concernHidden: s.concern?.hidden ?? "", concernSettles: s.concern?.settles ?? "",
    practicalQuestion: s.practicalQuestion ?? "", answers: s.answers ?? {}, plays: s.plays ?? [],
  };
}

/**
 * Simulation room › Buyers: the company's own buyers (active and archived) and the five platform buyers with an
 * on/off switch each. "Add a buyer" and Edit open a side panel (?panel=new, ?panel=edit&buyer=<id>), as the setup
 * list pages do. Access is the room's rule (practiceAccess), checked here and in every action; every query is
 * scoped by account id (lib/practice/company-buyers.ts).
 */
export default async function PracticeBuyersPage({ params, searchParams }: { params: Promise<{ account: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { account: slug } = await params;
  const sp = await searchParams;
  const { account } = await requireAccount(slug);
  if (practiceAccess(account) !== "ok") notFound();
  const base = `/app/${account.slug}/practice/buyers`;
  const [buyers, off, questions] = await Promise.all([listCompanyBuyers(appDb, account.id), platformBuyersOff(appDb, account.id), buyerQuestions(appDb, account.id)]);
  const active = buyers.filter((b) => b.status === "active");
  const archived = buyers.filter((b) => b.status === "archived");
  const panel = one(sp.panel);
  const editing = panel === "edit" ? await getCompanyBuyer(appDb, account.id, one(sp.buyer)) : null;
  const adding = panel === "new";
  const fresh = adding ? await nextNameAndLook(appDb, account.id) : null;
  const saved = one(sp.saved);
  const err = ERRORS[one(sp.error)];

  const row = (b: PracticeBuyer) => (
    <li key={b.id} className={`sas-pbuyer sas-buyer--${lookId(b.look)}${saved === b.id ? " sas-pbuyer--saved" : ""}`} data-buyer-row={b.id} data-buyer-status={b.status}>
      <BuyerAvatar personaId={lookId(b.look)} size={40} />
      <span className="sas-pbuyer__text">
        <strong>{b.name}</strong>
        <span className="sas-pbuyer__type">{b.title}</span>
        <span className="sas-small">{[b.description, t(`practice.buyers.origin.${b.origin}` as MessageKey), b.language ? languageName(b.language) : ""].filter(Boolean).join(" · ")}</span>
      </span>
      <DifficultyPill difficulty={b.difficulty} label={t(`practice.difficulty.${b.difficulty}`)} />
      <span className="sas-pbuyer__actions">
        {b.status === "active" ? <a className={buttonClass("secondary", "sm")} href={`${base}?panel=edit&buyer=${b.id}`}>{t("practice.buyers.edit")}</a> : null}
        <form action={setBuyerStatusAction}>
          <input type="hidden" name="slug" value={account.slug} />
          <input type="hidden" name="buyerId" value={b.id} />
          <input type="hidden" name="status" value={b.status === "active" ? "archived" : "active"} />
          <button type="submit" className={buttonClass("ghost", "sm")} data-buyer-status-button={b.status === "active" ? "archive" : "restore"}>
            {t(b.status === "active" ? "practice.buyers.archive" : "practice.buyers.restore")}
          </button>
        </form>
      </span>
    </li>
  );

  const formOpen = adding || !!editing;
  const d: BuyerFormDefaults | null = editing ? defaultsOf(editing) : fresh ? {
    buyerId: "", name: fresh.name, look: fresh.look, title: "", description: "", difficulty: "medium", goodOutcome: "meeting", language: "",
    who: "", situation: "", attitude: "", concernSurface: "", concernWhen: "", concernHidden: "", concernSettles: "", practicalQuestion: "", answers: {}, plays: [],
  } : null;

  return (
    <main className="sas-shell__content" data-practice-view="buyers">
      <header className="sas-page-head">
        <h1 className="sas-title">{t("practice.buyers.title")}</h1>
        <div className="sas-page-head__actions">
          <a className={buttonClass("secondary")} href={`/app/${account.slug}/practice`}><Icon name="chevron-left" />{t("practice.buyers.back")}</a>
          <a className={buttonClass("primary")} href={`${base}?panel=new`} data-buyer-add=""><Icon name="plus" />{t("practice.buyers.add")}</a>
        </div>
      </header>
      <p className="sas-small" style={{ margin: 0 }}>{t("practice.buyers.intro")}</p>
      {err ? <div className="sas-alert sas-alert--warning" role="alert" data-buyers-error={one(sp.error)}><Icon name="alert-triangle" /><span>{t(err)}</span></div> : null}
      {saved && !formOpen ? <div className="sas-alert sas-alert--success" role="status" data-buyer-saved=""><Icon name="check-circle" /><span>{t("practice.buyers.saved")}</span></div> : null}

      <section className="sas-panel" aria-labelledby="buyers-yours-h" data-buyers-company="">
        <div className="sas-panel__head"><h2 id="buyers-yours-h" className="sas-heading">{t("practice.buyers.yours")}</h2></div>
        {active.length === 0 ? <p className="sas-panel__body sas-small" style={{ margin: 0 }}>{t("practice.buyers.empty")}</p> : <ul className="sas-pbuyers">{active.map(row)}</ul>}
        {archived.length ? (
          <>
            <div className="sas-panel__head" style={{ borderBlockStart: "1px solid var(--line)" }}><h3 className="sas-heading">{t("practice.buyers.archived_list")}</h3></div>
            <ul className="sas-pbuyers" data-buyers-archived="">{archived.map(row)}</ul>
          </>
        ) : null}
      </section>

      <section className="sas-panel" aria-labelledby="buyers-platform-h" data-buyers-platform="">
        <div className="sas-panel__head"><h2 id="buyers-platform-h" className="sas-heading">{t("practice.buyers.platform")}</h2></div>
        <p className="sas-panel__body sas-small" style={{ margin: 0, paddingBlockEnd: 0 }}>{t("practice.buyers.platform_intro")}</p>
        <ul className="sas-pbuyers">
          {personaTemplates().map((p) => (
            <li key={p.id} className={`sas-pbuyer sas-buyer--${p.id}`} data-platform-row={p.id} data-platform-on={off.has(p.id) ? "off" : "on"}>
              <BuyerAvatar personaId={p.id} size={40} />
              <span className="sas-pbuyer__text">
                <strong>{p.name}</strong>
                <span className="sas-pbuyer__type">{p.title}</span>
                <span className="sas-small">{p.description}</span>
              </span>
              <DifficultyPill difficulty={p.difficulty} label={t(`practice.difficulty.${p.difficulty}`)} />
              <PlatformSwitch slug={account.slug} personaId={p.id} name={p.name} on={!off.has(p.id)} />
            </li>
          ))}
        </ul>
      </section>

      {formOpen && d ? (
        <SidePanel
          id="practice-buyer"
          wide
          title={editing ? t("practice.buyers.edit_title", { name: editing.name }) : t("practice.buyers.add")}
          closeHref={base}
          footer={
            <>
              <button type="submit" form="buyer-form" className={buttonClass("primary")}>{t("practice.buyers.save")}</button>
              <a className={buttonClass("ghost")} href={base}>{t("practice.buyers.cancel")}</a>
            </>
          }
        >
          <BuyerForm
            slug={account.slug}
            d={d}
            questions={questions.map((q) => ({ key: q.key, label: q.label.trim(), hint: q.hint?.trim() ?? "" }))}
            languages={account.languages.map((code) => ({ code, name: languageName(code) }))}
            looks={[...COMPANY_LOOK_KEYS, ...LOOK_KEYS.filter((k) => !(COMPANY_LOOK_KEYS as string[]).includes(k))]}
            plays={PLAY_KEYS.map((key) => ({ key, title: DEFAULT_PLAYS[key].title, when: DEFAULT_PLAYS[key].when }))}
            limits={BUYER_LIMITS}
          />
        </SidePanel>
      ) : null}
    </main>
  );
}
