"use client";

import { useActionState } from "react";
import { Icon } from "@/components/sas/icon";
import { t, type MessageKey } from "@/lib/i18n";
import { saveProfileAction, type ProfileFormState } from "./actions";

/** The form's starting values (a stored profile, or an empty one). */
export type ProfileFormDefaults = {
  profileId: string;
  title: string; who: string; situation: string; readiness: string; goodOutcome: string; language: string;
  answers: Record<string, string>;
};

type Limits = { title: number; who: number; situation: number; answer: number };

const IDLE: ProfileFormState = { status: "idle" };
const READINESS = ["ready", "considering", "cold"] as const;
const OUTCOMES = ["order", "meeting", "follow_up"] as const;

/**
 * Add or edit a customer profile (the "Customers and objections" page's side panel). The server checks everything
 * again (lib/practice/profiles.ts parseProfileInput); an error comes back with the values, field by field.
 */
export function ProfileForm({ slug, d, questions, languages, limits }: {
  slug: string;
  d: ProfileFormDefaults;
  /** The playbook's questions, each with an answer input. */
  questions: { key: string; label: string; hint: string }[];
  languages: { code: string; name: string }[];
  limits: Limits;
}) {
  const [state, action] = useActionState(saveProfileAction, IDLE);
  const err = state.status === "error" ? state.errors : {};
  const v = state.status === "error" ? state.values : null;
  const val = (k: Exclude<keyof ProfileFormDefaults, "answers" | "profileId">): string => (v ? String(v[k] ?? "") : d[k]);
  const answers = v ? v.answers ?? {} : d.answers;
  const max: Record<string, number> = { title: limits.title, who: limits.who, situation: limits.situation };
  const idOf = (k: string) => `pp-${k.replace(/[^a-z0-9_-]/gi, "-")}`;
  const message = (k: string) => {
    const e = err[k];
    if (!e) return null;
    const text = e === "too_long" ? t("practice.setup.err.too_long", { max: k.startsWith("answer.") ? limits.answer : max[k] ?? 0 }) : t(`practice.setup.err.${e}` as MessageKey);
    return <span className="sas-error" id={`${idOf(k)}-error`} role="alert" data-profile-error={k}>{text}</span>;
  };
  /** aria: the error when there is one, else the hint. */
  const described = (k: string, hint: boolean) =>
    err[k] ? { "aria-invalid": true as const, "aria-describedby": `${idOf(k)}-error` } : hint ? { "aria-describedby": `${idOf(k)}-hint` } : {};
  const area = (k: "title" | "who" | "situation", label: MessageKey, hint: MessageKey, required: boolean, rows: number) => (
    <div className="sas-input-group">
      <label className="sas-input-label" htmlFor={idOf(k)}>{t(label)}</label>
      {k === "title"
        ? <input className="sas-input" id={idOf(k)} name={k} defaultValue={val(k)} maxLength={max[k]} required={required} {...described(k, true)} />
        : <textarea className="sas-textarea" id={idOf(k)} name={k} rows={rows} defaultValue={val(k)} maxLength={max[k]} required={required} {...described(k, true)} />}
      <span className="sas-hint" id={`${idOf(k)}-hint`}>{t(hint)}</span>
      {message(k)}
    </div>
  );
  const select = (k: "readiness" | "goodOutcome" | "language", label: MessageKey, options: { value: string; label: string }[], hint?: MessageKey) => (
    <div className="sas-input-group">
      <label className="sas-input-label" htmlFor={idOf(k)}>{t(label)}</label>
      <select className="sas-select" id={idOf(k)} name={k} defaultValue={val(k)} {...described(k, !!hint)}>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      {hint ? <span className="sas-hint" id={`${idOf(k)}-hint`}>{t(hint)}</span> : null}
      {message(k)}
    </div>
  );
  return (
    <form id="profile-form" action={action} className="sas-stack-4" key={state.status === "error" ? state.attempt : 0} data-profile-form="" noValidate>
      <input type="hidden" name="slug" value={slug} />
      <input type="hidden" name="profileId" value={d.profileId} />
      {state.status === "error" ? (
        <div className="sas-alert sas-alert--danger" role="alert" data-profile-form-error="">
          <Icon name="alert-triangle" /><span>{t(state.formError === "not_found" ? "practice.setup.err.not_found" : "practice.setup.err.form")}</span>
        </div>
      ) : null}
      {area("title", "practice.setup.field.title", "practice.setup.field.title_hint", true, 1)}
      {area("who", "practice.setup.field.who", "practice.setup.field.who_hint", true, 3)}
      {area("situation", "practice.setup.field.situation", "practice.setup.field.situation_hint", false, 3)}
      <fieldset className="sas-stack-2" style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }} data-profile-answers="">
        <legend className="sas-input-label">{t("practice.setup.field.answers")}</legend>
        <span className="sas-hint">{t("practice.setup.field.answers_hint")}</span>
        {questions.length === 0 ? <span className="sas-small">{t("practice.setup.field.no_questions")}</span> : null}
        {questions.map((q) => {
          const k = `answer.${q.key}`;
          return (
            <div key={q.key} className="sas-input-group">
              <label className="sas-input-label" htmlFor={idOf(k)}>{q.label}</label>
              <input className="sas-input" id={idOf(k)} name={k} defaultValue={answers[q.key] ?? ""} maxLength={limits.answer} {...described(k, !!q.hint)} data-profile-answer={q.key} />
              {q.hint ? <span className="sas-hint" id={`${idOf(k)}-hint`}>{q.hint}</span> : null}
              {message(k)}
            </div>
          );
        })}
      </fieldset>
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-start" }}>
        {select("readiness", "practice.setup.field.readiness", READINESS.map((x) => ({ value: x, label: t(`practice.setup.readiness.${x}`) })))}
        {select("goodOutcome", "practice.setup.field.good_outcome", OUTCOMES.map((x) => ({ value: x, label: t(`practice.setup.outcome.${x}`) })))}
        {select("language", "practice.setup.field.language", [{ value: "", label: t("practice.setup.any_language") }, ...languages.map((l) => ({ value: l.code, label: l.name }))])}
      </div>
      <span className="sas-hint">{t("practice.setup.field.good_outcome_hint")}</span>
      <span className="sas-hint">{t("practice.setup.field.language_hint")}</span>
    </form>
  );
}
