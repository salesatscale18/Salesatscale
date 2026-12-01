import { Button, buttonClass } from "@/components/sas/primitives";
import { Icon } from "@/components/sas/icon";
import { SETUP_STEPS, SetupSteps } from "@/components/sas/nav";
import { appDb, requireAccount } from "@/lib/auth/account";
import { listMembers } from "@/lib/accounts/service";
import { TRADE_NAME_MAX, whiteContrast } from "@/lib/accounts/company";
import { marketLanguages } from "@/lib/agent/names-auto";
import { buyerNames, nameLanguages, tradeNameRows, typedLanguage } from "@/lib/agent/core/names";
import { LocalNames } from "../local-names";
import { PlatformFixed } from "../playbook/parts";
import { listVersions } from "@/lib/agent/service";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { getOrderFormSettings } from "@/lib/orders/settings";
import { displayName } from "@/lib/auth/display";
import { currencyLabel, timezoneLabel } from "@/lib/format";
import { isLocale, t, type Locale } from "@/lib/i18n";
import { sampleOpenerText } from "@/lib/agent/core/opener";
import { setupProgress } from "@/lib/overview/setup";
import { saveCompanyAction } from "./actions";
import { estimateDelivery, formatDeliveryShort, leadTimeOrNull, leadTimeText, MAX_LEAD_DAYS } from "@/lib/delivery/eta";
import { listMarkets } from "@/lib/markets/service";
import { deliveryPlanFor } from "@/lib/delivery/plan";
import { leadAfterSigning } from "@/lib/delivery/text";
import { TalkButton } from "@/components/sas/assistant/talk-button";

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
const LANG_NAME: Record<string, string> = { en: "English", he: "עברית Hebrew" };

function brandInitials(name: string) {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join("").toUpperCase() || "?";
}

/** Setup 1 · Company (P8.2, canvas: Company). */
export default async function CompanyPage({ params, searchParams }: { params: Promise<{ account: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { account: slug } = await params;
  const sp = await searchParams;
  const { account } = await requireAccount(slug);
  const [members, settings, versions, progress, marketRows] = await Promise.all([listMembers(appDb, account.id), getOrderFormSettings(appDb, account.id), listVersions(appDb, account.id), setupProgress(appDb, account), listMarkets(appDb, account.id)]);
  const base = `/app/${account.slug}`;
  // "Save and next": the setup step after Company.
  const nextStep = SETUP_STEPS[SETUP_STEPS.findIndex((st) => st.id === "company") + 1];
  // The lead time here is the default; a market can set its own (Markets page, overrides.leadTime).
  const marketLeads = marketRows.map((m) => ({ id: m.id, name: m.name, own: leadTimeOrNull(m.overrides?.leadTime) }));
  // The agent name lives in the playbook draft (or the live version); read it, never create a draft here.
  const playbook = (versions.find((v) => v.status === "draft") ?? versions.find((v) => v.status === "live"))?.playbook ?? defaultPlaybook(account.tradeName, account.maxDiscountBp);
  const lowContrast = whiteContrast(settings.brandColor) < 4.5;
  // A version of the trade name per language of the account's markets (C2); without one, buyers see it as written.
  const nameLangs = await marketLanguages(appDb, account.id);
  const tradeRows = tradeNameRows(account, nameLanguages(nameLangs.markets, nameLangs.account, typedLanguage(account.tradeName)));
  const heAgent = playbook.agentNameLocal?.he?.trim();
  // The real opener (R4 A5), built by the code that writes the agent's first message, per buyer language.
  const openerLangs = account.languages.filter(isLocale);
  const openers = (openerLangs.length ? openerLangs : (["en"] as Locale[])).map((lang) => ({ lang, text: sampleOpenerText(playbook, account, lang), company: buyerNames(playbook, account, lang).seller }));
  const lead = leadTimeOrNull(account.deliveryLeadTime);
  // The example uses the account's own time zone and weekend (a market may differ).
  const plan = deliveryPlanFor(account, { overrides: {}, countries: [] });
  const example = plan ? `${formatDeliveryShort(estimateDelivery({ ...plan, from: new Date() }))} (${leadAfterSigning(plan.leadTime)})` : null;

  return (
    <main className="sas-shell__content">
      <header className="sas-stack-2">
        <div className="sas-page-head">
          <h1 className="sas-title">{t("company.title")}</h1>
          <div className="sas-page-head__actions"><TalkButton scope="company" /></div>
        </div>
        <span className="sas-small">{t("company.intro")}</span>
        <SetupSteps basePath={base} current="company" completed={progress} />
      </header>
      {sp.saved ? <div className="sas-alert sas-alert--success" role="status"><Icon name="check-circle" /><span>{t("company.saved")}</span></div> : null}
      {sp.error ? <div className="sas-alert sas-alert--danger" role="alert"><Icon name="alert-triangle" /><span>{one(sp.error)}</span></div> : null}

      <form id="company-form" action={saveCompanyAction} className="sas-split">
        <input type="hidden" name="slug" value={account.slug} />
        <div className="sas-split__main">
          <section className="sas-panel" aria-labelledby="id-h">
            <div className="sas-panel__body sas-stack-4">
              <h2 id="id-h" className="sas-heading">{t("company.details")}</h2>
              <div className="sas-grid-2" style={{ gap: 16 }}>
                <div className="sas-input-group" style={{ gridColumn: "1 / -1" }}>
                  <label className="sas-input-label" htmlFor="co-tn">{t("company.trade_name")}</label>
                  <input className="sas-input" id="co-tn" name="tradeName" defaultValue={account.tradeName} required maxLength={TRADE_NAME_MAX} aria-describedby="co-tn-hint" />
                  <span className="sas-hint" id="co-tn-hint">{t("company.trade_name_hint")}</span>
                </div>
                <div style={{ gridColumn: "1 / -1", minWidth: 0 }}>
                  <LocalNames
                    id="co-names" inputPrefix="tradeNameLocal" rows={tradeRows} what={t("names.col_trade")} column={t("names.col_trade")} maxLength={TRADE_NAME_MAX}
                    hint={t("names.trade_hint")}
                  />
                </div>
                <div className="sas-input-group">
                  <label className="sas-input-label" htmlFor="co-lg">{t("company.legal_name")}</label>
                  <input className="sas-input" id="co-lg" name="legalName" defaultValue={account.legalName ?? ""} maxLength={160} />
                </div>
                <div className="sas-input-group">
                  <label className="sas-input-label" htmlFor="co-id">{t("company.company_id")}</label>
                  <input className="sas-input sas-num" id="co-id" name="companyId" defaultValue={account.companyId ?? ""} maxLength={40} />
                </div>
                <div className="sas-input-group">
                  <label className="sas-input-label" htmlFor="co-ad">{t("company.address")}</label>
                  <input className="sas-input" id="co-ad" name="address" defaultValue={account.address ?? ""} maxLength={300} />
                </div>
              </div>
            </div>
          </section>

          <section className="sas-panel" aria-labelledby="dlv-h" id="delivery" data-delivery-section="">
            <div className="sas-panel__body sas-stack-4">
              <h2 id="dlv-h" className="sas-heading">{t("company.delivery")}</h2>
              <fieldset style={{ border: 0, padding: 0, margin: 0, display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px 10px" }} aria-describedby="dlv-hint">
                <legend className="sas-sr">{t("company.delivery.default_lead_time")}</legend>
                <span className="sas-input-label" aria-hidden="true">{t("company.delivery.default_lead_time")}:</span>
                {/* "from [5] to [10] days" stays on one line, also on a phone (R4 D4). */}
                <span className="co-range" data-lead-range="">
                  <span>{t("company.delivery.from")}</span>
                  <input className="sas-input sas-num" type="number" name="minDays" min={0} max={MAX_LEAD_DAYS} step={1} inputMode="numeric" defaultValue={lead ? lead.minDays : ""} aria-label={t("company.delivery.min_label")} />
                  <span>{t("company.delivery.to")}</span>
                  <input className="sas-input sas-num" type="number" name="maxDays" min={0} max={MAX_LEAD_DAYS} step={1} inputMode="numeric" defaultValue={lead ? lead.maxDays : ""} aria-label={t("company.delivery.max_label")} />
                  <span>{t("company.delivery.days")}</span>
                </span>
              </fieldset>
              <span className="sas-hint" id="dlv-hint">{t("company.delivery.hint")}</span>
              <div className="sas-stack-2" style={{ gap: 2 }}>
                <label className="sas-check"><input type="checkbox" name="businessDays" defaultChecked={lead ? lead.businessDays : true} aria-describedby="dlv-bd-hint" />{t("company.delivery.business")}</label>
                <span className="sas-hint" id="dlv-bd-hint">{t("company.delivery.business_hint")}</span>
              </div>
              {example ? <span className="sas-small" data-delivery-example="">{t("company.delivery.example", { range: example })}</span> : null}
              {/* Per market: its own lead time, or this default (set on the Markets page). */}
              {marketLeads.length ? (
                <div className="sas-stack-2 co-market-leads" data-market-leads="">
                  <span className="sas-group-label">{t("company.delivery.per_market")}</span>
                  <ul className="sas-stack-2" style={{ listStyle: "none", margin: 0, padding: 0 }}>
                    {marketLeads.map((m) => (
                      <li key={m.id} className="co-market-lead" data-market-lead={m.own ? "own" : "default"}>
                        <span>{m.name}</span>
                        <span className="sas-small">{m.own ? leadTimeText(m.own) : lead ? t("company.delivery.uses_default") : t("company.delivery.not_set")}</span>
                      </li>
                    ))}
                  </ul>
                  <a className="sas-small" href={`${base}/markets`} data-markets-link="">{t("company.delivery.set_per_market")}</a>
                </div>
              ) : null}
            </div>
          </section>

          <section className="sas-panel" aria-labelledby="mk-h">
            <div className="sas-panel__body sas-stack-4">
              <h2 id="mk-h" className="sas-heading">{t("company.markets")}</h2>
              <dl className="sas-grid-2" style={{ gap: 16, margin: 0 }}>
                <div className="sas-stack-2">
                  <dt className="sas-input-label">{t("company.languages")}</dt>
                  <dd style={{ margin: 0, display: "flex", flexWrap: "wrap", gap: 8 }}>
                    {account.languages.map((l) => <span key={l} className="sas-pill sas-pill--agent">{LANG_NAME[l] ?? l}</span>)}
                  </dd>
                </div>
                <div className="sas-stack-2">
                  <dt className="sas-input-label">{t("company.timezone")}</dt>
                  <dd style={{ margin: 0 }} data-timezone={account.timezone}>{timezoneLabel(account.timezone)}</dd>
                </div>
                <div className="sas-stack-2">
                  <dt className="sas-input-label">{t("company.currency")}</dt>
                  <dd style={{ margin: 0 }} data-currency={account.currency}>{currencyLabel(account.currency)}</dd>
                </div>
              </dl>
              <span className="sas-small">{t("company.markets_note")}</span>
            </div>
          </section>

          <section className="sas-panel" aria-labelledby="ag-h">
            <div className="sas-panel__body sas-stack-4">
              <h2 id="ag-h" className="sas-heading">{t("company.agent")}</h2>
              <div className="sas-stack-2">
                <span className="sas-input-label">{t("company.agent_name")}</span>
                <span style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center" }}>
                  <strong>{playbook.agentName}</strong>
                  {heAgent ? <bdi lang="he" dir="rtl">{heAgent}</bdi> : null}
                  <a href={`${base}/setup/playbook/agent`}>{t("company.agent_edit")}</a>
                </span>
              </div>
              {/* The opening message a lead gets now (R4 A5): the same text the agent sends, with a sample lead name. */}
              <div className="sas-stack-2" style={{ gap: 6 }}>
                <span className="sas-input-label">{t("company.agent_opener")}</span>
                {openers.map((o) => (
                  <div
                    key={o.lang} lang={o.lang} dir={o.lang === "he" ? "rtl" : "ltr"} data-agent-intro={o.lang}
                    style={{ alignSelf: "flex-start", maxWidth: "100%", background: "var(--surface-raised)", border: "1px solid var(--line)", borderRadius: 12, borderStartStartRadius: 4, padding: "10px 12px", lineHeight: "21px", overflowWrap: "anywhere" }}
                  >
                    <OpenerWithCompany text={o.text} company={o.company} />
                  </div>
                ))}
                <span className="sas-small">{t("company.agent_opener_hint")} <a href={`${base}/setup/playbook/opening`}>{t("company.agent_opener_edit")}</a></span>
              </div>
              <PlatformFixed>{t("company.agent_disclosure")}</PlatformFixed>
            </div>
          </section>
        </div>

        <div className="sas-split__side sas-stack-4" style={{ gap: 24, display: "flex", flexDirection: "column" }}>
          <section className="sas-panel" aria-labelledby="br-h">
            <div className="sas-panel__body sas-stack-4">
              <div className="sas-stack-2" style={{ gap: 2 }}>
                <h2 id="br-h" className="sas-heading">{t("company.brand")}</h2>
                <span className="sas-small">{t("company.brand_body")}</span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
                <span aria-hidden="true" style={{ width: 56, height: 56, borderRadius: 12, background: settings.brandColor, color: "#fff", display: "grid", placeItems: "center", fontWeight: 700, fontSize: 18, flex: "none" }}>{brandInitials(account.tradeName)}</span>
                <span className="sas-small">{t("company.logo_later")}</span>
              </div>
              <div className="sas-input-group">
                <label className="sas-input-label" htmlFor="co-bc">{t("company.brand_color")}</label>
                <input className="sas-input" id="co-bc" name="brandColor" type="color" defaultValue={settings.brandColor} style={{ padding: 2, maxWidth: 140 }} />
                <span className="sas-hint">{t("company.brand_hint")}</span>
                {lowContrast ? <span className="sas-error">{t("company.brand_low_contrast")}</span> : null}
              </div>
            </div>
          </section>

          <section className="sas-panel" aria-labelledby="pp-h">
            <div className="sas-panel__body sas-stack-4">
              <h2 id="pp-h" className="sas-heading">{t("company.people")}</h2>
              <div className="sas-input-group">
                <label className="sas-input-label" htmlFor="co-rep">{t("company.rep")}</label>
                <select className="sas-select" id="co-rep" name="salesRepUserId" defaultValue={account.salesRepUserId ?? ""}>
                  <option value="">{t("company.rep_none")}</option>
                  {members.map(({ user }) => <option key={user.id} value={user.id}>{displayName(user)}</option>)}
                </select>
              </div>
              <div className="sas-input-group">
                <label className="sas-input-label" htmlFor="co-sup">{t("company.support")}</label>
                {/* Wraps (grows with the text) in the narrow column, so the whole contact shows; line breaks are saved as spaces. */}
                <textarea className="sas-textarea" id="co-sup" name="supportContact" rows={1} defaultValue={account.supportContact ?? ""} maxLength={200} placeholder={t("company.support_placeholder")} style={{ fieldSizing: "content", minHeight: 36, resize: "none", overflowWrap: "anywhere" }} />
                <span className="sas-hint">{t("company.support_hint")}</span>
              </div>
            </div>
          </section>
        </div>
        {/* The one Save, in a bar that stays in view at the bottom while the page scrolls (R4 D1). */}
        <div className="co-savebar" data-savebar="">
          <Button type="submit" variant="secondary">{t("company.save")}</Button>
          {/* Saves, then opens the next setup step (the action redirects). */}
          {nextStep ? (
            <button type="submit" name="then" value="next" className={buttonClass("primary")} data-save-next={nextStep.id}>
              {t("company.save_next", { step: t(nextStep.label) })}<Icon name="arrow-right" />
            </button>
          ) : null}
          <span className="sas-small">{t("company.save_hint")}</span>
        </div>
      </form>
    </main>
  );
}

/**
 * The opener with the company name as its own bidi run (<bdi>, R5-4): a name with
 * digits ("Polar Demo 2026-11-19 07:45:09") does not mix with the sentence around it.
 * The text itself is the one the agent sends; only the preview markup changes.
 */
function OpenerWithCompany({ text, company }: { text: string; company: string }) {
  const at = company ? text.indexOf(company) : -1;
  if (at < 0) return <>{text}</>;
  return <>{text.slice(0, at)}<bdi data-opener-company="">{company}</bdi>{text.slice(at + company.length)}</>;
}
