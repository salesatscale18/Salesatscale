"use client";

import { useState, useTransition } from "react";
import { Icon } from "@/components/sas/icon";
import { buttonClass } from "@/components/sas/primitives";
import { t } from "@/lib/i18n";
import { salesSettingDef, type SalesSettingDef } from "@/lib/sales-core";
import { PRICES_QUOTE_SETTINGS, type PricesQuoteKey } from "@/lib/agent/sales-settings";
import { saveSalesSettingsAction } from "./actions";
import "./playbook.css";

export type PricesQuoteValues = Record<PricesQuoteKey, string>;

const DEFS = PRICES_QUOTE_SETTINGS.map((k) => salesSettingDef(k) as SalesSettingDef);

/**
 * "Prices and quote" in How a deal closes: the sales settings in effect today (PRICES_QUOTE_SETTINGS, the shared list
 * in lib/agent/sales-settings.ts: amounts_said, mention_vat, unit_prices_when, volume_prices), each a radio group of
 * its named options with their one-line description, the default marked.
 * Titles, labels and descriptions come from the definitions in lib/sales-core/settings.ts. These settings touch money,
 * so Save asks once before it writes the draft; the server checks everything again (saveSalesSettingsAction).
 * `values`: the draft's resolved settings.
 */
export function PricesQuoteSection({ slug, values, labHref }: { slug: string; values: PricesQuoteValues; labHref: string }) {
  const [saved, setSaved] = useState<PricesQuoteValues>(values);
  const [chosen, setChosen] = useState<PricesQuoteValues>(values);
  const [confirming, setConfirming] = useState(false);
  const [status, setStatus] = useState<{ version: number } | null>(null);
  const [errors, setErrors] = useState<Record<string, string> | null>(null);
  const [pending, start] = useTransition();
  const changed = PRICES_QUOTE_SETTINGS.some((k) => chosen[k] !== saved[k]);
  const money = DEFS.some((d) => d.money && chosen[d.key as PricesQuoteKey] !== saved[d.key as PricesQuoteKey]);

  const save = () => {
    setConfirming(false);
    start(async () => {
      try {
        const r = await saveSalesSettingsAction(slug, chosen);
        if (r.ok) { setSaved(chosen); setErrors(null); setStatus({ version: r.version }); }
        else { setErrors(r.errors); setStatus(null); }
      } catch {
        setErrors({ form: t("playbook.prices.failed") });
        setStatus(null);
      }
    });
  };

  return (
    <section className="pb-prices" aria-labelledby="pb-prices-h" data-prices-quote="" aria-busy={pending || undefined}>
      <div className="pb-prices__head">
        <h3 id="pb-prices-h" className="pb-prices__title">{t("playbook.prices.title")}</h3>
        <span className="sas-small">{t("playbook.prices.sub")}</span>
      </div>
      <form
        className="pb-prices__form" noValidate
        onSubmit={(ev) => { ev.preventDefault(); if (!changed) return; if (money) setConfirming(true); else save(); }}
      >
        {DEFS.map((def) => {
          const key = def.key as PricesQuoteKey;
          const err = errors?.[`settings.${key}`];
          return (
            <fieldset key={key} className="pb-prices__setting" data-setting={key} aria-describedby={err ? `pb-set-${key}-error` : undefined}>
              <legend className="pb-prices__legend">{def.title}</legend>
              <div className="pb-prices__options">
                {def.options.map((o) => (
                  <label key={o.value} className="pb-prices__option" data-option={o.value} data-on={chosen[key] === o.value ? "" : undefined}>
                    <input
                      type="radio" name={`settings.${key}`} value={o.value} checked={chosen[key] === o.value} disabled={pending}
                      onChange={() => { setChosen({ ...chosen, [key]: o.value }); setConfirming(false); setStatus(null); }}
                    />
                    <span className="pb-prices__text">
                      <span className="pb-prices__label">
                        {o.label}
                        {o.value === def.default ? <span className="pb-muted" data-default=""> {t("playbook.prices.default")}</span> : null}
                      </span>
                      <span className="sas-small">{o.description}</span>
                    </span>
                  </label>
                ))}
              </div>
              {err ? <span className="sas-error" id={`pb-set-${key}-error`}>{err}</span> : null}
            </fieldset>
          );
        })}
        {errors ? <OtherErrors errors={errors} /> : null}
        {confirming ? (
          <div className="sas-alert sas-alert--warning pb-prices__confirm" role="alertdialog" aria-labelledby="pb-prices-confirm" data-prices-confirm="">
            <Icon name="alert-triangle" />
            <span className="sas-stack-2" style={{ gap: 8 }}>
              <span id="pb-prices-confirm">{t("playbook.prices.confirm")}</span>
              <span className="pb-row__buttons">
                <button type="button" className={buttonClass("primary", "sm")} onClick={save} autoFocus>{t("playbook.prices.confirm_save")}</button>
                <button type="button" className={buttonClass("secondary", "sm")} onClick={() => setConfirming(false)}>{t("playbook.row.cancel")}</button>
              </span>
            </span>
          </div>
        ) : (
          <span className="pb-row__buttons">
            <button type="submit" className={buttonClass("primary", "sm")} disabled={pending || !changed}>{pending ? t("playbook.saving") : t("playbook.row.save")}</button>
          </span>
        )}
        {status ? (
          <p className="sas-small pb-prices__status" role="status" data-prices-status="">
            <Icon name="check-circle" />
            <span>{t("playbook.prices.saved", { version: status.version })} <a className="pb-link" href={labHref}>{t("playbook.prices.open_lab")}</a></span>
          </p>
        ) : null}
      </form>
    </section>
  );
}

/** Errors not tied to one of the shown settings (a setting this section cannot change, a failed request). */
function OtherErrors({ errors }: { errors: Record<string, string> }) {
  const shown = new Set(PRICES_QUOTE_SETTINGS.map((k) => `settings.${k}`));
  const other = Object.entries(errors).filter(([k]) => !shown.has(k));
  if (!other.length) return null;
  return (
    <div className="sas-alert sas-alert--danger" role="alert" data-prices-error="">
      <Icon name="alert-triangle" />
      <span>{other.map(([k, msg]) => <span key={k}>{msg} </span>)}</span>
    </div>
  );
}
