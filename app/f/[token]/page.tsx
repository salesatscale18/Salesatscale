import type { Metadata } from "next";
import { cache, type ReactNode } from "react";
import { CircleCheck, FlaskConical, PenLine } from "lucide-react";
import { and, eq } from "drizzle-orm";
import { leads, sellerAccounts, type OrderSnapshot } from "@/db/schema";
import { displaySources, legalInOrder, recurringTotalKey } from "@/lib/orders/display";
import { isSimulatedLead } from "@/lib/simulator/rules";
import { appDb } from "@/lib/auth/account";
import { formatMoney } from "@/lib/domain/money";
import { dir, isLocale, translator, type Locale } from "@/lib/i18n";
import { attemptCount, displaySeller, lastAttempt, loadForm, markOpened, orderLabel, priceCheck, signatureFor, snapshotOf, type FormSnapshot } from "@/lib/orders/service";
import { marketLegal } from "@/lib/markets/legal";
import { quoteNumberLabel, quoteRefLabel } from "@/lib/quotes/numbers";
import { fakePaymentsEnabled } from "@/lib/payments/mode";
import { acceptPriceAction, payBankAction, payCardAction, stepAction } from "./actions";
import { chargeLabel, itemName, legalTitle, moneyFor, OrderLines } from "./lines";
import { SubmitButton } from "./submit-button";
import { CompanyStep, DeliveryChoice, ErrorSummary, PreferenceRow, Progress, SigningAs, Summary } from "./steps";
import { companyErrors, fieldErrors, resolveStep, signedFields, stepValues, type StepErrors } from "@/lib/orders/draft";
import { checkDeliveryChoice, deliveryChoices } from "@/lib/delivery/choice";
import { frozenPlan } from "@/lib/delivery/plan";
import { chatLinkStatus } from "@/lib/simulator/service";
import { DeliveryRow } from "./delivery";
import { brandVars } from "@/lib/simulator/rules";
import { isolateName } from "@/lib/agent/core/names";
import { buyerDate, buyerTime, buyerZone } from "./time";
import { BankDetails } from "./bank";
import { FormVoiceBubble } from "./voice-bubble";
import { voiceTabKeyForForm } from "@/lib/voice/tab-key";
import { chatNames } from "@/lib/simulator/service";
import type { MessageKey } from "@/lib/i18n";
import { buyerDescription } from "@/lib/buyer-metadata";
import "@/components/sas/voice/voice-bubble.css";
import "./buyer.css";

export const dynamic = "force-dynamic";

type Tr = ReturnType<typeof translator>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
type Props = { params: Promise<{ token: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

/** The form behind the token, once per request: generateMetadata and the page share it. */
const formView = cache((token: string) => loadForm(appDb, token));

/** "Order form from {seller}" in the page's language (?lang=, else the form's); no description at all for a wrong token. */
export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const { token } = await params;
  const asked = one((await searchParams).lang);
  const view = await formView(token);
  const lang: Locale | null = !view ? null : isLocale(asked) ? asked : isLocale(view.form.language) ? view.form.language : "en";
  return {
    title: "Order form",
    description: view && lang ? buyerDescription("order_form", lang, displaySeller(view.form, lang)) : null,
    robots: { index: false, follow: false },
  };
}

function Lock() {
  return <svg viewBox="0 0 24 24" aria-hidden="true" style={{ width: 12, height: 12, fill: "none", stroke: "currentColor", strokeWidth: 2.4 }}><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>;
}
function Alert({ color }: { color: string }) {
  return <svg viewBox="0 0 24 24" aria-hidden="true" style={{ width: 22, height: 22, flex: "none", fill: "none", stroke: color, strokeWidth: 2.2, strokeLinecap: "round", strokeLinejoin: "round" }}><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" /><path d="M12 9v4" /><path d="M12 17h.01" /></svg>;
}

/** The three-step form's id: the language switch in the header submits it. */
const STEP_FORM = "b-step-form";

/**
 * "Q-1003" for version 1, "Q-1003 v2" from version 2 on (the buyer sees a version only once there is more than one); a
 * test lead's quote "T-3" (lib/quotes/numbers.ts).
 */
export const quoteRefText = (q: { number: number; version: number; isTest?: boolean }) =>
  (q.version > 1 ? quoteRefLabel(q.number, q.version, q.isTest === true) : quoteNumberLabel(q.number, q.isTest === true));

/** The voice bubble on this page: the tab link's key, and the page's step (an id for the call, a name in the page's language). */
type FormVoice = { tabKey: string; agentName: string; step: string; label: string };

function Shell(props: { lang: Locale; token: string; brand: string; seller: string; sub?: string; children: ReactNode; switcher?: boolean; step?: number; strip?: boolean | "bank"; voice?: FormVoice | null }) {
  const tr = translator(props.lang);
  // On the steps, the language switch is a submit button of the step form (form="b-step-form"): it saves
  // what the buyer typed on this step as the draft, without checking it, and reloads the same step in the
  // other language. Elsewhere it stays a plain link.
  const stepQ = props.step ? `&step=${props.step}` : "";
  const langSwitch = (l: Locale, label: string) => props.step ? (
    <button type="submit" form={STEP_FORM} name="intent" value={`lang:${l}`} lang={l} aria-current={props.lang === l ? "true" : undefined} data-lang-switch={l}>{label}</button>
  ) : (
    <a href={`/f/${props.token}?lang=${l}${stepQ}`} lang={l} aria-current={props.lang === l ? "true" : undefined}>{label}</a>
  );
  const initials = props.seller.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
  return (
    <div className="b-root" lang={props.lang} dir={dir(props.lang)} style={brandVars(props.brand)}>
      <div className={props.step ? "b-page b-page--wide" : "b-page"}>
        {/* No card on the bank-transfer variant: the strip says nothing real is charged (R5-4). */}
        {fakePaymentsEnabled() && props.strip ? <div className="b-strip" role="note" data-test-strip={props.strip === "bank" ? "bank" : ""}>{tr(props.strip === "bank" ? "buyer.test_strip_bank" : "buyer.test_strip")}</div> : null}
        <header className="b-head">
          <span className="b-logo" aria-hidden="true">{initials}</span>
          <span className="b-head__name"><b style={{ fontSize: 16 }}><bdi>{props.seller}</bdi></b>{props.sub ? <span className="b-mut">{props.sub}</span> : null}</span>
          {/* The step form's default button (Enter in a field) must come before the switch's buttons in tree order. */}
          {props.step && props.switcher !== false ? (
            <button type="submit" form={STEP_FORM} name="intent" value={props.step === 3 ? "sign" : "continue"} className="b-sr" tabIndex={-1} aria-hidden="true" />
          ) : null}
          {props.switcher !== false ? (
            <nav className="b-lang" aria-label={tr("buyer.language")}>
              {langSwitch("en", "EN")}
              {langSwitch("he", "עב")}
            </nav>
          ) : null}
        </header>
        <main style={{ display: "flex", flexDirection: "column", flex: 1 }}>{props.children}</main>
        <footer className="b-foot"><Lock />{tr("buyer.secured_by")}</footer>
      </div>
      {/* A call running in the chat tab shows here too (nothing when there is none). */}
      {props.voice ? <FormVoiceBubble tabKey={props.voice.tabKey} step={props.voice.step} label={props.voice.label} lang={props.lang} agentName={props.voice.agentName} /> : null}
    </div>
  );
}

function money(s: Pick<OrderSnapshot, "currency">, minor: number) {
  return formatMoney(minor, s.currency);
}

function Lines({ s, tr, lang }: { s: OrderSnapshot; tr: Tr; lang: Locale }) {
  return <OrderLines s={s as FormSnapshot} tr={tr} lang={lang} />;
}

/** Buyer order form (P5.4). Public: the signed link is the credential. */
export default async function BuyerFormPage({ params, searchParams }: Props) {
  const { token } = await params;
  const sp = await searchParams;
  const view = await formView(token);
  const asked = one(sp.lang);
  if (!view) {
    const lang: Locale = isLocale(asked) ? asked : "en";
    const tr = translator(lang);
    return (
      <Shell lang={lang} token={token} brand="#566073" seller="Sales at Scale" switcher={false}>
        <div className="b-center"><h1 className="b-h1">{tr("buyer.not_found")}</h1><span className="b-mut">{tr("buyer.not_found_body")}</span></div>
      </Shell>
    );
  }
  const { form } = view;
  const s = snapshotOf(form);
  const lang: Locale = isLocale(asked) ? asked : isLocale(form.language) ? form.language : "en";
  const tr = translator(lang);
  const per = moneyFor(s, tr);
  // Recurring total period: older snapshots have none (monthly).
  const period = s.recurringPeriod === "year" ? "year" as const : "month" as const;
  // One parallel step after loadForm: the account, and for an open form the first-view mark and the price check.
  const isOpen = view.state === "open";
  const [[account], , priced, tabKey, [formLead]] = await Promise.all([
    appDb.select().from(sellerAccounts).where(eq(sellerAccounts.id, form.accountId)),
    isOpen ? markOpened(appDb, form) : null,
    isOpen ? priceCheck(appDb, form) : null,
    // The voice bubble: only when this form's lead has the chat conversation a call runs in (the form token authorises it).
    voiceTabKeyForForm(appDb, form),
    // A test lead's form (test lab, "Test this agent") is marked "Test", so a shared one is never taken for a real one.
    appDb.select({ isTest: leads.isTest }).from(leads).where(and(eq(leads.id, form.leadId), eq(leads.accountId, form.accountId))),
  ]);
  const agentName = tabKey ? (await chatNames(appDb, account, "en")).agent : "";
  /** The bubble's props for the page shown: the step's fixed id and its name. */
  const voiceAt = (step: string, key: MessageKey): FormVoice | null => (tabKey ? { tabKey, agentName, step, label: tr(key) } : null);
  // A paused account takes no signatures or payments: show "unavailable".
  const paused = account.status === "paused";
  // Dates and times in the buyer's (market's) time zone, the same source as the chat's quote card; times name the zone.
  const zone = buyerZone(s, account.timezone);
  const date = (d: Date | string) => buyerDate(d, zone, lang);
  const time = (d: Date) => buyerTime(d, zone, lang);
  // The test-payment banner only where money moves: the payment and paid pages (step 3 has its own notice).
  const shell = (sub: string | undefined, children: ReactNode, step?: number, strip: boolean | "bank" = false, voice: FormVoice | null = null) => (
    <Shell lang={lang} token={token} brand={s.seller.brandColor} seller={displaySeller(form, lang)} sub={sub} step={step} strip={strip} voice={voice}>{children}</Shell>
  );
  const quoteRef = quoteRefText(s.quote);
  const subRef = formLead?.isTest ? `${quoteRef} · ${tr("buyer.test_label")}` : quoteRef;
  // Older snapshots have no supportContact: show nothing then.
  const support = (center: boolean) => s.supportContact ? <span className="b-mut" style={{ display: "block", ...(center ? { textAlign: "center" as const } : {}) }}><bdi>{s.supportContact}</bdi></span> : null;
  const hidden = <><input type="hidden" name="token" value={token} /><input type="hidden" name="lang" value={lang} /></>;
  // The seller's support contact, shown subtly while the buyer reviews, signs and pays (not only after payment).
  const help = s.supportContact ? (
    <div className="b-help b-noprint" data-support="">
      <span className="b-mut">{tr("buyer.questions")}</span>
      {support(false)}
    </div>
  ) : null;

  // Offer updated / expired (canvas: BuyerExpired).
  if (view.state === "updated" || view.state === "expired") {
    const n = view.state === "updated" ? view.newer : null;
    return shell(`${tr("buyer.order_form")} · ${subRef}`, (
      <>
        <div className="b-center">
          <span className="b-badge" style={{ background: "var(--warn-soft)" }}><svg viewBox="0 0 24 24" aria-hidden="true" style={{ width: 28, height: 28, fill: "none", stroke: "var(--warn)", strokeWidth: 2.2 }}><circle cx="12" cy="12" r="10" /><path d="M12 6v6l4 2" /></svg></span>
          <h1 className="b-h1">{view.state === "updated" ? tr("buyer.updated_title") : tr("buyer.expired_title")}</h1>
          <span className="b-mut" style={{ fontSize: 14, lineHeight: "22px" }}>{view.state === "updated" ? (n ? tr("buyer.updated_body") : tr("buyer.updated_no_link")) : tr("buyer.expired_body")}</span>
        </div>
        {n ? (
          <div style={{ margin: "0 20px", padding: 16, border: "1px solid var(--line)", borderRadius: 12, display: "flex", flexDirection: "column", gap: 8 }}>
            <span className="b-mut">{tr("buyer.new_offer")} · <bdi className="b-id">{quoteRefText(n.snapshot.quote)}</bdi></span>
            <Lines s={n.snapshot} tr={tr} lang={lang} />
            {view.state === "updated" && view.changeNote ? <span className="b-mut">{tr("buyer.what_changed", { note: view.changeNote })}</span> : null}
          </div>
        ) : null}
        <div style={{ marginTop: "auto", padding: "16px 20px" }} className="b-noprint">
          {n ? <a className="b-btn" href={`/f/${n.token}?lang=${lang}`}>{tr("buyer.view_new")}</a> : <><span className="b-mut">{tr("buyer.questions")}</span>{support(false)}</>}
        </div>
        {n ? help : null}
      </>
    ), undefined, false, voiceAt(view.state, view.state === "updated" ? "buyer.updated_title" : "buyer.expired_title"));
  }

  // Signed: payment, bank transfer, failed or paid (canvas: BuyerPay, BuyerPayFailed, BuyerPaid).
  if (view.state === "signed") {
    const { order } = view;
    const isFailed = order.paymentStatus === "failed";
    const [sig, attempt, tries] = await Promise.all([
      signatureFor(appDb, form.id),
      order.paymentStatus === "paid" || isFailed ? lastAttempt(appDb, order.id) : null,
      isFailed ? attemptCount(appDb, order.id) : 0,
    ]);
    const label = orderLabel(s.seller.tradeName, order.number);
    const err = paused ? "unavailable" : one(sp.err);
    if (order.paymentStatus === "paid") {
      return shell(undefined, (
        <>
          <div className="b-center b-paid" data-paid="">
            <span className="b-badge b-badge--ok"><CircleCheck aria-hidden="true" size={30} strokeWidth={2.2} /></span>
            <h1 className="b-h1">{tr("buyer.paid_title")}</h1>
            <span className="b-mut">{tr("buyer.paid_body", { name: (sig?.fullName ?? "").split(" ")[0], order: label, quote: quoteRef })}</span>
          </div>
          <section className="b-sec">
            {/* After payment the one-time total reads "Paid today · Card": no "Due today" above a second paid row. */}
            {s.oneTime.totalMinor > 0 && s.oneTime.totalMinor === order.amountDueMinor ? (
              <OrderLines s={s as FormSnapshot} tr={tr} lang={lang} paidLabel={`${tr("buyer.paid_today")} · ${attempt ? tr("buyer.card") : tr("buyer.bank")}`} />
            ) : (
              <>
                <Lines s={s} tr={tr} lang={lang} />
                <div className="b-row" style={{ fontWeight: 700 }}><span>{tr("buyer.paid_today")}{attempt ? ` · ${tr("buyer.card")}` : ` · ${tr("buyer.bank")}`}</span><span className="b-num">{money(s, order.amountDueMinor)}</span></div>
              </>
            )}
            <DeliveryRow s={s} signedAt={form.signedAt ?? order.createdAt} tr={tr} lang={lang} />
            <PreferenceRow order={order} tr={tr} lang={lang} />
          </section>
          <section className="b-sec b-noprint">
            <a className="b-btn b-btn--2" href={`/f/${token}/document?lang=${lang}`}>{tr("buyer.signed_form")}</a>
            <span className="b-mut" style={{ textAlign: "center" }}>{tr("buyer.invoice_by", { seller: isolateName(displaySeller(form, lang), lang) })}</span>
            <span className="b-mut" style={{ textAlign: "center" }}>{tr("buyer.questions")}</span>
            {support(true)}
          </section>
        </>
      ), undefined, true, voiceAt("paid", "buyer.paid_title"));
    }
    // Card needs a provider: today only the test provider exists (off when PAYMENTS_MODE=live).
    const cardOn = s.paymentMethods.card && fakePaymentsEnabled();
    const method = order.paymentStatus === "bank_transfer_expected" ? "bank" : one(sp.pay) === "bank" && s.paymentMethods.bankTransfer ? "bank" : cardOn ? "card" : "bank";
    const failed = isFailed ? attempt : null;
    return shell(tr("buyer.step_pay"), (
      <>
        <section className="b-sec">
          <div className="b-note b-note--ok" style={{ padding: "10px 12px", alignItems: "center" }} data-signed-banner="">
            <PenLine aria-hidden="true" size={18} style={{ color: "var(--brand-text, var(--brand))", flex: "none" }} />
            <span>{failed ? tr("buyer.order_saved") : tr("buyer.signed_by", { name: sig?.fullName ?? "", time: sig ? time(sig.signedAt) : "" })}</span>
          </div>
          {failed ? (
          <div className="b-note b-note--danger" role="alert" style={{ margin: 0 }}>
            <svg viewBox="0 0 24 24" aria-hidden="true" style={{ width: 22, height: 22, flex: "none", fill: "none", stroke: "var(--danger)", strokeWidth: 2.2 }}><circle cx="12" cy="12" r="10" /><path d="m15 9-6 6" /><path d="m9 9 6 6" /></svg>
            <span style={{ display: "flex", flexDirection: "column", gap: 4 }}><b>{tr("buyer.failed_title")}</b><span style={{ fontSize: 14 }}>{tr("buyer.failed_body")}</span><span className="b-mut">{tr("buyer.attempt", { count: tries })} · {tr("buyer.reason", { reason: failed.failureReason ?? "" })}</span></span>
          </div>
        ) : null}
          <div className="b-row" style={{ fontWeight: 700 }}><span>{tr("buyer.due_today")}</span><span className="b-num" style={{ fontSize: 16 }}>{money(s, order.amountDueMinor)}</span></div>
          {order.recurringMinor > 0 ? <div className="b-row"><span>{tr(period === "year" ? "buyer.then_yearly" : "buyer.then_monthly")}</span><span className="b-num">{per(order.recurringMinor, period)}</span></div> : null}
          <DeliveryRow s={s} signedAt={form.signedAt ?? order.createdAt} tr={tr} lang={lang} />
            <PreferenceRow order={order} tr={tr} lang={lang} />
          {err ? <span className="b-err" role="alert">{err === "recurring_consent" ? tr("buyer.err.required") : tr("buyer.unavailable")}</span> : null}
          {paused && order.paymentStatus !== "bank_transfer_expected" ? null : cardOn && s.paymentMethods.bankTransfer && order.paymentStatus !== "bank_transfer_expected" ? (
            <nav className="b-tabs" aria-label={tr("buyer.method")}>
              <a href={`/f/${token}?lang=${lang}`} aria-current={method === "card" ? "true" : undefined}>{tr("buyer.card")}</a>
              <a href={`/f/${token}?lang=${lang}&pay=bank`} aria-current={method === "bank" ? "true" : undefined}>{tr("buyer.bank")}</a>
            </nav>
          ) : null}
          {paused && order.paymentStatus !== "bank_transfer_expected" ? null : method === "card" ? (
            <form action={payCardAction} className="b-stack" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {hidden}
              <div className="b-testbox"><span className="b-mut" style={{ display: "flex", gap: 6, alignItems: "center" }}><Lock />{tr("buyer.card_test_box")}</span></div>
              {order.recurringMinor > 0 ? (
                <label className="b-check"><input type="checkbox" name="recurring" defaultChecked /><span>{tr(period === "year" ? "buyer.recurring_consent_year" : "buyer.recurring_consent", { price: money(s, order.recurringMinor) })}</span></label>
              ) : null}
              <button type="submit" name="outcome" value="succeeded" className="b-btn">{tr("buyer.simulate_ok")}</button>
              <button type="submit" name="outcome" value="failed" className="b-btn b-btn--2">{tr("buyer.simulate_fail")}</button>
              <span className="b-mut" style={{ textAlign: "center" }}>{tr("buyer.invoice_by", { seller: isolateName(displaySeller(form, lang), lang) })}</span>
            </form>
          ) : order.paymentStatus === "bank_transfer_expected" ? (
            <div className="b-note b-note--warn" style={{ flexDirection: "column", gap: 6 }}>
              <b>{tr("buyer.bank_waiting")}</b>
              <span style={{ fontSize: 14 }}>{tr("buyer.bank_body", { amount: money(s, order.amountDueMinor), ref: label })}</span>
              <BankDetails details={s.bankDetails} reference={label} tr={tr} />
            </div>
          ) : (
            <form action={payBankAction} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {hidden}
              <b>{tr("buyer.bank_title")}</b>
              <span style={{ fontSize: 14 }}>{tr("buyer.bank_body", { amount: money(s, order.amountDueMinor), ref: label })}</span>
              <BankDetails details={s.bankDetails} reference={label} tr={tr} />
              <button type="submit" className="b-btn">{tr("buyer.bank_choose")}</button>
            </form>
          )}
        </section>
        <section className="b-sec b-noprint"><a className="b-btn b-btn--2" href={`/f/${token}/document?lang=${lang}`}>{tr("buyer.signed_form")}</a></section>
        {help}
      </>
    ), undefined, method === "bank" ? "bank" : true, voiceAt("pay", "buyer.step_pay"));
  }

  // Open: check the price again, then review and sign (canvas: BuyerOrder, BuyerPriceChanged).
  const check = paused || !priced ? { status: "unavailable" as const } : priced;
  const notice = one(sp.notice);
  if (check.status === "changed") {
    return shell(`${tr("buyer.order_form")} · ${subRef}`, (
      <>
        <div className="b-note b-note--warn" style={{ margin: 20 }}>
          <Alert color="var(--warn)" />
          <span style={{ display: "flex", flexDirection: "column", gap: 4 }}><b>{tr("buyer.price_title")}</b><span style={{ fontSize: 14 }}>{tr("buyer.price_body")}</span></span>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 12, padding: "0 20px 20px" }}>
          <div className="b-grid3 b-mut" style={{ fontSize: 12 }}><span /><span>{tr("buyer.before")}</span><span>{tr("buyer.now")}</span></div>
          {/* Per line and charge: one-time lines and the amount due today first, then recurring lines and their total (canvas: BuyerPriceChanged). */}
          {(["one_time", "recurring"] as const).map((charge) => {
            const rows = check.lines.filter((l) => l.charge === charge);
            if (rows.length === 0) return null;
            const p = charge === "recurring" ? (check.recurringPeriod ?? period) : null;
            const before = charge === "one_time" ? s.oneTime.totalMinor : s.recurring.totalMinor;
            const now = charge === "one_time" ? check.oneTimeMinor : check.recurringMinor;
            // Line prices are before VAT when the list excludes it: show before VAT and VAT so the total adds up (as on the main page).
            const b = charge === "one_time" ? s.oneTime : s.recurring;
            const n = charge === "one_time" ? check.oneTime : check.recurring;
            const vatRows = !check.pricesIncludeTax || !s.pricesIncludeTax;
            const pair = (label: string, x: number, y: number, minus = false) => (
              <div className="b-grid3 b-mut" data-vat-row="">
                <span>{label}</span>
                <span className={`b-num ${x !== y ? "b-old" : ""}`}>{minus ? "−" : ""}{money(s, x)}</span>
                <span className="b-num">{minus ? "−" : ""}{per(y, p)}</span>
              </div>
            );
            return (
              <div key={charge} style={{ display: "contents" }}>
                {rows.map((l) => (
                  <div key={`${l.sku}-${l.charge}`} className="b-grid3" data-charge={l.charge}>
                    <span><bdi>{l.qty} × {itemName(l)}</bdi><span className="b-mut" style={{ display: "block" }}>{chargeLabel(tr, l.charge, l.period)}</span></span>
                    <span className={`b-num ${l.beforeMinor !== l.nowMinor ? "b-old" : "b-mut"}`}>{money(s, l.beforeMinor)}</span>
                    <span className="b-num" style={{ fontWeight: l.beforeMinor !== l.nowMinor ? 700 : 400 }}>{per(l.nowMinor, l.charge === "recurring" ? l.period ?? period : null)}</span>
                  </div>
                ))}
                {b.discountMinor > 0 || n.discountMinor > 0 ? pair(tr("buyer.discount"), b.discountMinor, n.discountMinor, true) : null}
                {vatRows ? (
                  <>
                    {pair(charge === "one_time" ? tr("buyer.one_time_subtotal") : tr(p === "year" ? "buyer.recurring_subtotal.year" : "buyer.recurring_subtotal.month"), b.subtotalMinor - b.discountMinor, n.subtotalMinor - n.discountMinor)}
                    {pair(tr("buyer.vat"), b.taxMinor, n.taxMinor)}
                  </>
                ) : null}
                <div className="b-grid3" style={{ paddingTop: 10, borderTop: "1px solid var(--line)", fontWeight: 700 }}>
                  <span>{charge === "one_time" ? tr("buyer.due_today") : tr(recurringTotalKey({ pricesIncludeTax: check.pricesIncludeTax, taxRateBp: s.taxRateBp, taxMinor: n.taxMinor }, p))}</span>
                  <span className={`b-num ${before !== now ? "b-old" : "b-mut"}`} style={{ fontWeight: 400 }}>{money(s, before)}</span>
                  <span className="b-num">{per(now, p)}</span>
                </div>
              </div>
            );
          })}
        </div>
        <form action={acceptPriceAction} style={{ marginTop: "auto", display: "flex", flexDirection: "column", gap: 10, padding: "16px 20px" }}>
          {hidden}
          {notice === "needs_approval" ? <span className="b-err" role="alert">{tr("buyer.needs_team")}</span> : null}
          <button type="submit" className="b-btn">{tr("buyer.accept_new")}</button>
          <span className="b-mut" style={{ textAlign: "center" }}>{tr("buyer.accept_note")}</span>
        </form>
        {help}
      </>
    ), undefined, false, voiceAt("price_changed", "buyer.price_title"));
  }
  // Viewing in another language than the form's: section titles come from that language's version, when there is one.
  const titles = lang !== form.language
    ? new Map((await marketLegal(appDb, form.accountId, form.marketId ?? null)).filter((x) => x.language === lang).map((x) => [x.sectionKey, x.title]))
    : null;
  // The order form in three steps (P11; canvas: OrderStep1–3, OrderDeskHe).
  const draft = form.draft ?? null;
  const step = resolveStep(one(sp.step), s, draft);
  const values = stepValues(s, draft);
  const checking = one(sp.check) === "1";
  const now = new Date();
  const plan = frozenPlan(s.delivery);
  const choices = plan ? deliveryChoices(plan, now) : null;
  // Back to the chat only while its link still works (an expired link would open the "expired" page).
  const chatLink = step === 1 ? await chatLinkStatus(appDb, form.accountId, form.leadId, now) : null;
  const chatToken = chatLink && !chatLink.expired ? chatLink.token : null;
  // Step 2's source tags follow one rule for every form, also one frozen before "From your request" existed.
  const [lead] = step === 2
    ? await appDb.select({ fullName: leads.fullName, company: leads.company, email: leads.email, origin: leads.origin, buyerRef: leads.buyerRef, phone: leads.phone })
      .from(leads).where(and(eq(leads.id, form.leadId), eq(leads.accountId, form.accountId)))
    : [];
  const sources = step === 2 ? displaySources(s, lead ? { ...lead, simulated: isSimulatedLead(lead) } : null) : undefined;
  let errors: StepErrors = {};
  if (checking && step === 2) errors = companyErrors(s, values);
  if (checking && step === 3) {
    const all = fieldErrors(s.fields, signedFields(s, values), values.fullName, values.role, { withDelivery: true });
    if (all.delivery_address) errors.delivery_address = all.delivery_address;
    const c = checkDeliveryChoice(plan, values.delivery, now);
    if (!c.ok) errors.delivery_date = c.error;
    if (draft?.agreed === false) errors.agreed = "required";
  }
  const formErr = step === 3 && one(sp.err) ? one(sp.err) : "";
  const signable = check.status === "same";
  const company = values.fields.company_name || s.prefill.company_name || "";
  const per2 = moneyFor(s, tr);
  return shell(`${tr("buyer.order_form")} · ${subRef}`, (
    <>
      {check.status === "unavailable" ? <div className="b-note b-note--warn" role="alert" style={{ margin: 20 }}><Alert color="var(--warn)" /><span>{tr("buyer.unavailable")}</span></div> : null}
      <div className={step > 1 ? "b-layout" : "b-layout b-layout--solo"}>
        {/* The form column holds the "Questions?" footer, so on desktop it lines up with the form, not the page. */}
        <div className="b-col">
        <form id={STEP_FORM} action={stepAction} className="b-main" noValidate data-order-step={step}>
          {hidden}
          <input type="hidden" name="step" value={step} />
          {/* Enter in a field continues (or signs on step 3), never goes back: the first submit button is the default. */}
          <button type="submit" name="intent" value={step === 3 ? "sign" : "continue"} className="b-sr" tabIndex={-1} aria-hidden="true" />
          <Progress step={step} tr={tr} />
          {step === 1 ? (
            <>
              <div className="b-sec b-hero">
                <h1 className="b-h1">{tr("buyer.hi", { name: (values.fullName || s.prefill.signatory_name || "").split(" ")[0] })}</h1>
                <span className="b-mut">{tr("buyer.prepared", { date: date(s.validUntil) })}</span>
              </div>
              <section className="b-sec" aria-labelledby="it-h">
                <h2 id="it-h" className="b-h2">{tr("buyer.ordering")}</h2>
                <Lines s={s} tr={tr} lang={lang} />
              </section>
              {plan ? (
                <section className="b-sec" aria-labelledby="dl-h">
                  <h2 id="dl-h" className="b-h2">{tr("buyer.delivery.title")}</h2>
                  <DeliveryRow s={s} signedAt={null} tr={tr} lang={lang} now={now} />
                  <span className="b-mut">{tr("buyer.delivery.later_hint")}</span>
                </section>
              ) : null}
              <section className="b-sec" style={{ borderBlockEnd: 0 }}>
                {chatToken ? (
                  <>
                    <a className="b-link" href={`/chat/${chatToken}`} data-change-chat="">{tr("buyer.change_chat")}</a>
                    <span className="b-mut">{tr("buyer.change_chat_note")}</span>
                  </>
                ) : <span className="b-mut">{tr("buyer.change_hint")}</span>}
              </section>
              <div className="b-cta">
                <SubmitButton name="intent" value="continue" label={tr("buyer.continue")} pendingLabel={tr("buyer.continue")} />
              </div>
            </>
          ) : step === 2 ? (
            <>
              <CompanyStep s={s} values={values} errors={errors} tr={tr} sources={sources} />
              <div className="b-cta">
                <SubmitButton name="intent" value="continue" label={tr("buyer.continue")} pendingLabel={tr("buyer.continue")} />
                <button type="submit" name="intent" value="goto:1" className="b-btn b-btn--2">{tr("buyer.back")}</button>
              </div>
            </>
          ) : (
            <>
              {Object.keys(errors).length || formErr ? (
                <div style={{ padding: "16px 20px 0" }}>
                  {formErr ? <span className="b-err" role="alert">{tr("buyer.err.not_open")}</span> : <ErrorSummary count={Object.keys(errors).length} tr={tr} />}
                </div>
              ) : null}
              <DeliveryChoice s={s} values={values} choices={choices} errors={errors} lang={lang} tr={tr} />
              <section className="b-sec b-terms" aria-labelledby="tm-h" style={{ gap: 0 }}>
                <h2 id="tm-h" className="b-h2" style={{ paddingBottom: 8 }}>{tr("buyer.terms")}</h2>
                {legalInOrder(s.legal).map((l) => (
                  <details key={l.key}>
                    <summary><span><bdi>{legalTitle(l, titles)}</bdi> <span className="b-mut">{tr("buyer.version", { version: l.version })}</span></span><span aria-hidden="true">›</span></summary>
                    <pre>{l.body}</pre>
                  </details>
                ))}
              </section>
              <section className="b-sec" aria-labelledby="sg-h" style={{ borderBlockEnd: 0 }}>
                <h2 id="sg-h" className="b-h2">{tr("buyer.sign_pay")}</h2>
                <SigningAs
                  name={[values.fullName, s.fields.includes("signatory_role") ? values.role : ""].filter((x) => x.trim()).join(", ")}
                  company={company || tr("buyer.agree_fallback")} tr={tr}
                  change={<button type="submit" name="intent" value="goto:2" className="b-linkbtn b-link">{tr("buyer.change")}</button>}
                />
                <label className="b-check">
                  <input type="checkbox" name="agreed" {...(errors.agreed ? { "aria-invalid": true as const, "aria-describedby": "e-agreed" } : {})} />
                  <span>{tr("buyer.agree", { company: company || tr("buyer.agree_fallback") })}</span>
                </label>
                {errors.agreed ? <span className="b-err" id="e-agreed">{tr("buyer.err.agreed")}</span> : null}
                {fakePaymentsEnabled() ? (
                  <div className="b-test" role="note" data-test-notice="">
                    <FlaskConical aria-hidden="true" size={16} style={{ flex: "none", marginBlockStart: 1, color: "var(--warn)" }} />
                    <span><b>{tr("buyer.test_mode")}</b> {tr("buyer.test_mode_body")}</span>
                  </div>
                ) : null}
              </section>
              <div className="b-cta">
                {signable ? (
                  <SubmitButton
                    name="intent" value="sign" pendingLabel={tr("buyer.signing")}
                    label={s.oneTime.totalMinor > 0 ? tr("buyer.sign_pay_amount", { amount: money(s, s.oneTime.totalMinor) }) : tr("buyer.sign_and_pay")}
                  />
                ) : null}
                <button type="submit" name="intent" value="goto:2" className="b-btn b-btn--2">{tr("buyer.back")}</button>
              </div>
              <span className="b-mut" style={{ textAlign: "center", padding: "0 20px 16px", display: "block" }}>
                {s.recurring.totalMinor > 0 ? `${tr("buyer.then_amount", { amount: per2(s.recurring.totalMinor, period) })} ` : ""}{tr("buyer.sign_note")}
              </span>
            </>
          )}
        </form>
        {help}
        </div>
        {step > 1 ? <Summary s={s} tr={tr} lang={lang} eta={choices?.eta ?? null} validUntil={date(s.validUntil)} /> : null}
      </div>
    </>
  ), step, false, voiceAt(step === 1 ? "order" : step === 2 ? "company" : "sign", step === 1 ? "buyer.steps.order" : step === 2 ? "buyer.steps.company" : "buyer.steps.sign"));
}
