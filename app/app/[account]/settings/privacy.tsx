import { Button } from "@/components/sas/primitives";
import { Icon } from "@/components/sas/icon";
import { t } from "@/lib/i18n";
import type { SellerAccount } from "@/db/schema";
import { resolveTraceKeepDays, TRACE_KEEP_DAYS } from "@/lib/trace/retention";
import { saveTraceKeepDaysAction } from "./trace-actions";

/** "30 days", "1 year", "Until deleted": a keep period's words. */
export const traceKeepLabel = (d: number) => (d === 0 ? t("trace.settings.until_deleted") : d === 365 ? t("trace.settings.year") : t("trace.settings.days", { n: d }));

/**
 * Settings › Privacy: how long the detailed text behind each agent reply is kept (seller_accounts.trace_keep_days;
 * default 90 days), as call recordings keep theirs. A change applies to new replies only.
 */
export function PrivacySection({ account, saved, error }: { account: SellerAccount; saved: boolean; error: boolean }) {
  const keep = resolveTraceKeepDays(account.traceKeepDays);
  return (
    <>
      {saved ? <div className="sas-alert sas-alert--success" role="status"><Icon name="check-circle" /><span>{t("trace.settings.saved")}</span></div> : null}
      {error ? <div className="sas-alert sas-alert--danger" role="alert"><Icon name="alert-triangle" /><span>{t("trace.settings.invalid")}</span></div> : null}
      <section className="sas-panel" aria-labelledby="trace-keep-h" data-settings-trace="">
        <form action={saveTraceKeepDaysAction} className="sas-panel__body sas-stack-4">
          <input type="hidden" name="slug" value={account.slug} />
          <div className="sas-stack-2" style={{ gap: 2 }}>
            <h2 id="trace-keep-h" className="sas-heading">{t("trace.settings.title")}</h2>
            <span className="sas-small">{t("trace.settings.intro")}</span>
          </div>
          <div className="sas-stack-2" style={{ gap: 4 }}>
            <label className="sas-input-label" htmlFor="trace-keep-days">{t("trace.settings.keep")}</label>
            <span className="sas-small" id="trace-keep-hint">{t("trace.settings.keep_hint")}</span>
            <select id="trace-keep-days" className="sas-select" name="traceKeepDays" defaultValue={String(keep)} aria-describedby="trace-keep-hint trace-keep-note" data-trace-keep-days="" style={{ width: "auto", alignSelf: "flex-start" }}>
              {TRACE_KEEP_DAYS.map((d) => <option key={d} value={d}>{traceKeepLabel(d)}</option>)}
            </select>
            <span className="sas-small" id="trace-keep-note">{t("trace.settings.note")}</span>
          </div>
          <div><Button type="submit" variant="primary" size="sm" data-trace-keep-save="">{t("trace.settings.save")}</Button></div>
        </form>
      </section>
    </>
  );
}
