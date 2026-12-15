"use client";

import { useId, useRef, useState, useTransition } from "react";
import { Icon } from "@/components/sas/icon";
import { buttonClass } from "@/components/sas/primitives";
import { messages, t, type MessageKey } from "@/lib/i18n";
import { OWN_TEXT_VALUE, salesSettingDef, type SalesSettingDef } from "@/lib/sales-core";
import "./playbook.css";

/** What a section's save returns: done (with the draft's version number and the texts as stored), or errors keyed `settings.<key>`. */
export type SettingsSaveResult = { ok: true; version: number; texts?: Record<string, string> } | { ok: false; errors: Record<string, string> };

/** A setting's words on the screen: its own i18n key (playbook.settings.<key>.<part>) when there is one, else the definition's English. */
function words(key: string, part: string, fallback: string, vars?: Record<string, string | number>): string {
  const k = `playbook.settings.${key}.${part}`;
  return k in messages.en ? t(k as MessageKey, vars) : fallback;
}

/**
 * One section of sales settings (design "Write your own", 15 Dec 2026, A7), the same for every group: each setting
 * with its title, a small tag "The app enforces this" (lock icon) or "Said to the agent" (speech icon) by its `kind`,
 * its options as radios with their one-line description, the default marked. Settings that touch money ask once before
 * Save writes the draft; the server checks everything again (`save`).
 *
 * "Write your own": a setting with `ownText` has it as its last option; chosen, it opens one text box (two rows, dir
 * auto, "Start from the standard text" while empty) with the same layout for every setting (UX review, 15 Dec 2026),
 * no bullets: the hint and the counter; what it is and what wins in one line, with a quiet "What always applies" that
 * opens the platform's fixed part of the rule (the only per-setting content: `playbook.settings.<key>.always`) and the
 * limits of an own text; then "Try it in the test lab". Empty texts:
 * - when "Write your own" is one of several options (a radio), choosing it means writing something: an empty text is
 *   refused at save ("Write your sentence, or choose one of the ready options."), never read as the standard text;
 * - when a field is free text only (no options, like the price presentation), empty means the standard text.
 *
 * Calls: a said setting calls do not read yet (`callsRead: false`) shows the amber "Chat only for now" note only when
 * the chosen option is not the default and the company takes calls (`takesCalls`, the rule Make live uses:
 * lib/agent/service.ts takesCalls); with the default chosen, calls and chat already agree, so there is no note.
 * `values`: the draft's resolved settings (with the own texts); `texts`: the draft's own texts; `standard`: the
 * platform's sentence of each setting with own text (what "Start from the standard text" copies).
 */
export function SettingsSection({ slug, keys, values, texts, standard = {}, labHref, takesCalls = false, save: saveAction, head, mark }: {
  slug: string;
  keys: readonly string[];
  values: Record<string, string>;
  texts: Record<string, string>;
  standard?: Record<string, string>;
  labHref: string;
  /** The company takes calls (lib/agent/service.ts takesCalls, worked out on the server). */
  takesCalls?: boolean;
  save: (slug: string, settings: Record<string, string>, texts: Record<string, string>) => Promise<SettingsSaveResult>;
  head: { id: string; title: string; sub: string };
  /** Test hooks: the section's data attribute and the prefix of its status, confirm and error hooks. */
  mark: { section: string; prefix: string };
}) {
  const defs = keys.map((k) => salesSettingDef(k) as SalesSettingDef);
  const [saved, setSaved] = useState<{ values: Record<string, string>; texts: Record<string, string> }>({ values, texts });
  const [chosen, setChosen] = useState<Record<string, string>>(values);
  const [own, setOwn] = useState<Record<string, string>>(texts);
  const [confirming, setConfirming] = useState(false);
  const [status, setStatus] = useState<{ version: number } | null>(null);
  const [errors, setErrors] = useState<Record<string, string> | null>(null);
  const [pending, start] = useTransition();
  const ownOf = (k: string) => (chosen[k] === OWN_TEXT_VALUE ? (own[k] ?? "") : "");
  const changed = keys.some((k) => chosen[k] !== saved.values[k] || ownOf(k) !== (saved.values[k] === OWN_TEXT_VALUE ? (saved.texts[k] ?? "") : ""));
  const money = defs.some((d) => d.money && chosen[d.key] !== saved.values[d.key]);
  const touched = () => { setConfirming(false); setStatus(null); };

  const save = () => {
    setConfirming(false);
    const sent = Object.fromEntries(keys.filter((k) => chosen[k] === OWN_TEXT_VALUE).map((k) => [k, own[k] ?? ""]));
    start(async () => {
      try {
        const r = await saveAction(slug, chosen, sent);
        if (r.ok) {
          const stored = r.texts ?? sent;
          setOwn({ ...own, ...stored });
          setSaved({ values: chosen, texts: stored });
          setErrors(null);
          setStatus({ version: r.version });
        } else { setErrors(r.errors); setStatus(null); }
      } catch {
        setErrors({ form: t("playbook.settings.failed") });
        setStatus(null);
      }
    });
  };

  const sectionMark = { [`data-${mark.section}`]: "" };
  return (
    <section className="pb-prices" aria-labelledby={head.id} {...sectionMark} aria-busy={pending || undefined}>
      <div className="pb-prices__head">
        <h3 id={head.id} className="pb-prices__title">{head.title}</h3>
        <span className="sas-small">{head.sub}</span>
      </div>
      <form
        className="pb-prices__form" noValidate
        onSubmit={(ev) => { ev.preventDefault(); if (!changed) return; if (money) setConfirming(true); else save(); }}
      >
        {defs.map((def) => {
          const key = def.key;
          const err = errors?.[`settings.${key}`];
          return (
            <fieldset key={key} className="pb-prices__setting" data-setting={key} aria-describedby={err ? `pb-set-${key}-error` : undefined}>
              <legend className="pb-prices__legend">
                {words(key, "title", def.title)}{" "}
                <span className="sas-pill pb-prices__kind" data-kind={def.kind} title={t(def.kind === "said" ? "playbook.settings.kind.said_help" : "playbook.settings.kind.enforced_help")}>
                  <Icon name={def.kind === "said" ? "message-circle" : "lock"} />
                  {t(def.kind === "said" ? "playbook.settings.kind.said" : "playbook.settings.kind.enforced")}
                </span>
              </legend>
              <div className="pb-prices__options">
                {def.options.map((o) => (
                  <label key={o.value} className="pb-prices__option" data-option={o.value} data-on={chosen[key] === o.value ? "" : undefined}>
                    <input
                      type="radio" name={`settings.${key}`} value={o.value} checked={chosen[key] === o.value} disabled={pending}
                      onChange={() => { setChosen({ ...chosen, [key]: o.value }); touched(); }}
                    />
                    <span className="pb-prices__text">
                      <span className="pb-prices__label">
                        {words(key, `${o.value}.label`, o.label)}
                        {o.value === def.default ? <span className="pb-muted" data-default=""> {t(mark.prefix === "prices" ? "playbook.prices.default" : "playbook.settings.default")}</span> : null}
                      </span>
                      <span className="sas-small">{words(key, `${o.value}.description`, o.description)}</span>
                    </span>
                  </label>
                ))}
              </div>
              {def.ownText && chosen[key] === OWN_TEXT_VALUE ? (
                <OwnText
                  def={def} value={own[key] ?? ""} standard={standard[key] ?? ""} invalid={!!err} disabled={pending} labHref={labHref}
                  onChange={(v) => { setOwn({ ...own, [key]: v }); touched(); }}
                />
              ) : null}
              {!def.callsRead && def.kind === "said" && takesCalls && chosen[key] !== def.default ? (
                <div className="sas-alert sas-alert--warning sas-small pb-prices__calls" role="status" data-calls-note="">
                  <Icon name="alert-triangle" /><span dir="auto">{words(key, "calls", "")}</span>
                </div>
              ) : null}
              {err ? <span className="sas-error" id={`pb-set-${key}-error`}>{err}</span> : null}
            </fieldset>
          );
        })}
        {errors ? <OtherErrors errors={errors} keys={keys} mark={mark.prefix} /> : null}
        {confirming ? (
          <div className="sas-alert sas-alert--warning pb-prices__confirm" role="alertdialog" aria-labelledby={`${head.id}-confirm`} {...{ [`data-${mark.prefix}-confirm`]: "" }}>
            <Icon name="alert-triangle" />
            <span className="sas-stack-2" style={{ gap: 8 }}>
              <span id={`${head.id}-confirm`}>{t("playbook.prices.confirm")}</span>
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
          <p className="sas-small pb-prices__status" role="status" {...{ [`data-${mark.prefix}-status`]: "" }}>
            <Icon name="check-circle" />
            <span>{t(mark.prefix === "prices" ? "playbook.prices.saved" : "playbook.settings.saved", { version: status.version })} <a className="pb-link" href={labHref}>{t(mark.prefix === "prices" ? "playbook.prices.open_lab" : "playbook.settings.open_lab")}</a></span>
          </p>
        ) : null}
      </form>
    </section>
  );
}

/**
 * "Write your own": the company's sentence (one line once saved; at most `ownText.max` characters), the hint and the
 * counter, the quiet "Start from the standard text" while it is empty, then the standard layout for every setting: one
 * line (what it is, what wins) with the quiet disclosure "What always applies", and the test lab line.
 */
function OwnText({ def, value, standard, invalid, disabled, labHref, onChange }: {
  def: SalesSettingDef; value: string; standard: string; invalid: boolean; disabled: boolean; labHref: string; onChange: (v: string) => void;
}) {
  const box = useRef<HTMLTextAreaElement | null>(null);
  const [always, setAlways] = useState(false);
  const alwaysId = `${useId()}-always`;
  const max = def.ownText!.max;
  const id = `pb-set-${def.key}-own`;
  const startFromStandard = () => {
    onChange(standard);
    box.current?.focus();
  };
  return (
    <div className="sas-stack-2 pb-prices__own" data-own-text={def.key}>
      <label className="sas-label" htmlFor={id}>{t("playbook.settings.own_label")}</label>
      <textarea
        className="sas-textarea pb-fit-long" id={id} name={`settingTexts.${def.key}`} rows={2} maxLength={max} dir="auto" ref={box}
        value={value} disabled={disabled} onChange={(ev) => onChange(ev.currentTarget.value)}
        aria-invalid={invalid || undefined} aria-describedby={`${id}-hint ${id}-count${invalid ? ` pb-set-${def.key}-error` : ""}`}
      />
      <span className="pb-prices__own-meta">
        <span className="sas-hint" id={`${id}-hint`}>{t("playbook.settings.own_hint", { max })}</span>
        <span className="sas-small pb-muted" id={`${id}-count`} dir="ltr" data-own-count="">{t("playbook.settings.own_count", { n: value.length, max })}</span>
      </span>
      {!value.trim() && standard ? (
        <span><button type="button" className="pb-link" onClick={startFromStandard} data-own-start="">{t("playbook.settings.own_start")}</button></span>
      ) : null}
      <div className="sas-small pb-prices__own-lines" data-own-lines="">
        <p data-own-reads="">
          {t("playbook.settings.own_reads")}{" "}
          <button
            type="button" className="pb-link pb-link--muted pb-prices__own-toggle" aria-expanded={always} aria-controls={alwaysId}
            onClick={() => setAlways(!always)} data-own-always-toggle=""
          >
            {t("playbook.settings.own_always_toggle")}<Icon name={always ? "chevron-up" : "chevron-down"} />
          </button>
        </p>
        <div className="pb-prices__own-always" id={alwaysId} hidden={!always} data-own-always="">
          <p>{t("playbook.settings.own_always", { always: words(def.key, "always", "") })}</p>
          <p>{t("playbook.settings.own_limits")}</p>
        </div>
        <p data-own-try="">{t("playbook.settings.own_try")} <a className="pb-link" href={labHref}>{t("playbook.settings.open_lab")}</a></p>
      </div>
    </div>
  );
}

/** Errors not tied to one of the shown settings (a setting this section cannot change, a failed request). */
function OtherErrors({ errors, keys, mark }: { errors: Record<string, string>; keys: readonly string[]; mark: string }) {
  const shown = new Set(keys.map((k) => `settings.${k}`));
  const other = Object.entries(errors).filter(([k]) => !shown.has(k));
  if (!other.length) return null;
  return (
    <div className="sas-alert sas-alert--danger" role="alert" {...{ [`data-${mark}-error`]: "" }}>
      <Icon name="alert-triangle" />
      <span>{other.map(([k, msg]) => <span key={k}>{msg} </span>)}</span>
    </div>
  );
}
