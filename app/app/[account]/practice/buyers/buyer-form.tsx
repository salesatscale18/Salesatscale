"use client";

import { useActionState } from "react";
import { Icon } from "@/components/sas/icon";
import { BuyerAvatar } from "@/components/sas/practice/buyer-avatar";
import { t, type MessageKey } from "@/lib/i18n";
import { saveBuyerAction, type BuyerFormState } from "./actions";

/** The form's starting values (a stored buyer, or a new one with a name and look from the pool). */
export type BuyerFormDefaults = {
  buyerId: string;
  name: string; look: string; title: string; description: string; difficulty: string; goodOutcome: string; language: string;
  who: string; situation: string; attitude: string;
  concernSurface: string; concernWhen: string; concernHidden: string; concernSettles: string;
  practicalQuestion: string;
  answers: Record<string, string>;
  plays: string[];
};

type Limits = { name: number; title: number; description: number; who: number; situation: number; answer: number; attitude: number; concern: number; practicalQuestion: number; plays: number };

const IDLE: BuyerFormState = { status: "idle" };

/**
 * Add or edit a company buyer (the Buyers page's side panel). The server checks everything again
 * (lib/practice/company-buyers.ts parseBuyerInput); an error comes back with the values, field by field.
 */
export function BuyerForm({ slug, d, questions, languages, looks, plays, limits }: {
  slug: string;
  d: BuyerFormDefaults;
  /** The playbook's questions, each with an answer input. */
  questions: { key: string; label: string; hint: string }[];
  languages: { code: string; name: string }[];
  looks: string[];
  plays: { key: string; title: string; when: string }[];
  limits: Limits;
}) {
  const [state, action] = useActionState(saveBuyerAction, IDLE);
  const err = state.status === "error" ? state.errors : {};
  const v = state.status === "error" ? state.values : null;
  const val = (k: Exclude<keyof BuyerFormDefaults, "answers" | "plays" | "buyerId">): string => (v ? String(v[k] ?? "") : d[k]);
  const answers = v ? v.answers ?? {} : d.answers;
  const chosenPlays = new Set(v ? v.plays ?? [] : d.plays);
  const max: Record<string, number> = {
    name: limits.name, title: limits.title, description: limits.description, who: limits.who, situation: limits.situation, attitude: limits.attitude,
    concernSurface: limits.concern, concernWhen: limits.concern, concernHidden: limits.concern, concernSettles: limits.concern, practicalQuestion: limits.practicalQuestion,
  };
  const message = (k: string) => {
    const e = err[k];
    if (!e) return null;
    const text = e === "too_long" ? t("practice.buyers.err.too_long", { max: k.startsWith("answer.") ? limits.answer : max[k] ?? 0 }) : t(`practice.buyers.err.${e}` as MessageKey);
    return <span className="sas-error" id={`pb-${k.replace(/\./g, "-")}-error`} role="alert" data-buyer-error={k}>{text}</span>;
  };
  const invalid = (k: string) => (err[k] ? { "aria-invalid": true as const, "aria-describedby": `pb-${k.replace(/\./g, "-")}-error` } : {});
  const hintOrErr = (k: string, hintId: string) => (err[k] ? { "aria-invalid": true as const, "aria-describedby": `pb-${k}-error` } : { "aria-describedby": hintId });
  const textInput = (k: "name" | "title" | "description", label: MessageKey, hint?: MessageKey, required = false) => (
    <div className="sas-input-group">
      <label className="sas-input-label" htmlFor={`pb-${k}`}>{t(label)}</label>
      <input className="sas-input" id={`pb-${k}`} name={k} defaultValue={val(k)} maxLength={max[k]} required={required} {...(hint ? hintOrErr(k, `pb-${k}-hint`) : invalid(k))} />
      {hint ? <span className="sas-hint" id={`pb-${k}-hint`}>{t(hint)}</span> : null}
      {message(k)}
    </div>
  );
  const area = (k: "who" | "situation" | "attitude" | "practicalQuestion" | "concernSurface" | "concernWhen" | "concernHidden" | "concernSettles", label: MessageKey, hint?: MessageKey, required = false, rows = 2) => (
    <div className="sas-input-group">
      <label className="sas-input-label" htmlFor={`pb-${k}`}>{t(label)}</label>
      <textarea className="sas-textarea" id={`pb-${k}`} name={k} rows={rows} defaultValue={val(k)} maxLength={max[k]} required={required} {...(hint ? hintOrErr(k, `pb-${k}-hint`) : invalid(k))} />
      {hint ? <span className="sas-hint" id={`pb-${k}-hint`}>{t(hint)}</span> : null}
      {message(k)}
    </div>
  );
  return (
    <form id="buyer-form" action={action} className="sas-stack-4" key={state.status === "error" ? state.attempt : 0} data-buyer-form="" noValidate>
      <input type="hidden" name="slug" value={slug} />
      <input type="hidden" name="buyerId" value={d.buyerId} />
      {state.status === "error" ? (
        <div className="sas-alert sas-alert--danger" role="alert" data-buyer-form-error="">
          <Icon name="alert-triangle" /><span>{t(state.formError === "not_found" ? "practice.buyers.err.not_found" : "practice.buyers.err.form")}</span>
        </div>
      ) : null}

      <section className="sas-stack-4" aria-labelledby="pb-card-h">
        <h3 id="pb-card-h" className="sas-group-label" style={{ margin: 0 }}>{t("practice.buyers.section.card")}</h3>
        {textInput("name", "practice.buyers.field.name", "practice.buyers.field.name_hint", true)}
        <fieldset className="sas-plooks" {...invalid("look")}>
          <legend className="sas-input-label">{t("practice.buyers.field.look")}</legend>
          {looks.map((key, i) => (
            <label key={key} className={`sas-plook sas-buyer--${key}`} data-look={key}>
              <input type="radio" className="sas-sr" name="look" value={key} defaultChecked={val("look") === key} />
              <BuyerAvatar personaId={key} size={48} label={t("practice.buyers.field.look_option", { n: i + 1 })} />
            </label>
          ))}
          {message("look")}
        </fieldset>
        {textInput("title", "practice.buyers.field.title", "practice.buyers.field.title_hint", true)}
        {textInput("description", "practice.buyers.field.description", "practice.buyers.field.description_hint")}
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
          <div className="sas-input-group">
            <label className="sas-input-label" htmlFor="pb-difficulty">{t("practice.buyers.field.difficulty")}</label>
            <select className="sas-select" id="pb-difficulty" name="difficulty" defaultValue={val("difficulty")} {...invalid("difficulty")}>
              {["easy", "medium", "hard"].map((x) => <option key={x} value={x}>{t(`practice.difficulty.${x}` as MessageKey)}</option>)}
            </select>
            {message("difficulty")}
          </div>
          <div className="sas-input-group">
            <label className="sas-input-label" htmlFor="pb-outcome">{t("practice.buyers.field.good_outcome")}</label>
            <select className="sas-select" id="pb-outcome" name="goodOutcome" defaultValue={val("goodOutcome")} {...invalid("goodOutcome")}>
              {["order", "meeting", "follow_up"].map((x) => <option key={x} value={x}>{t(`practice.buyers.outcome.${x}` as MessageKey)}</option>)}
            </select>
            {message("goodOutcome")}
          </div>
          <div className="sas-input-group">
            <label className="sas-input-label" htmlFor="pb-language">{t("practice.buyers.field.language")}</label>
            <select className="sas-select" id="pb-language" name="language" defaultValue={val("language")} {...hintOrErr("language", "pb-language-hint")}>
              <option value="">{t("practice.buyers.field.language_any")}</option>
              {languages.map((l) => <option key={l.code} value={l.code}>{l.name}</option>)}
            </select>
            {message("language")}
          </div>
        </div>
        <span className="sas-hint" id="pb-language-hint">{t("practice.buyers.field.language_hint")}</span>
      </section>

      <section className="sas-stack-4" aria-labelledby="pb-sheet-h">
        <div className="sas-stack-2" style={{ gap: 2 }}>
          <h3 id="pb-sheet-h" className="sas-group-label" style={{ margin: 0 }}>{t("practice.buyers.section.sheet")}</h3>
          <span className="sas-small">{t("practice.buyers.section.sheet_hint")}</span>
        </div>
        {area("who", "practice.buyers.field.who", "practice.buyers.field.who_hint", true, 3)}
        {area("situation", "practice.buyers.field.situation", "practice.buyers.field.situation_hint")}
        <fieldset className="sas-stack-2" style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }} data-buyer-answers="">
          <legend className="sas-input-label">{t("practice.buyers.field.answers")}</legend>
          <span className="sas-hint">{t("practice.buyers.field.answers_hint")}</span>
          {questions.length === 0 ? <span className="sas-small">{t("practice.buyers.field.no_questions")}</span> : null}
          {questions.map((q) => (
            <div key={q.key} className="sas-input-group">
              <label className="sas-input-label" htmlFor={`pb-answer-${q.key}`}>{q.label}</label>
              <input
                className="sas-input" id={`pb-answer-${q.key}`} name={`answer.${q.key}`} defaultValue={answers[q.key] ?? ""} maxLength={limits.answer}
                {...(err[`answer.${q.key}`] ? invalid(`answer.${q.key}`) : q.hint ? { "aria-describedby": `pb-answer-${q.key}-hint` } : {})}
              />
              {q.hint ? <span className="sas-hint" id={`pb-answer-${q.key}-hint`}>{q.hint}</span> : null}
              {message(`answer.${q.key}`)}
            </div>
          ))}
        </fieldset>
        {area("attitude", "practice.buyers.field.attitude", "practice.buyers.field.attitude_hint", true)}
        <fieldset className="sas-stack-2" style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }} data-buyer-concern="">
          <legend className="sas-input-label">{t("practice.buyers.field.concern")}</legend>
          <span className="sas-hint">{t("practice.buyers.field.concern_hint")}</span>
          {area("concernSurface", "practice.buyers.field.concern_surface")}
          {area("concernWhen", "practice.buyers.field.concern_when")}
          {area("concernHidden", "practice.buyers.field.concern_hidden")}
          {area("concernSettles", "practice.buyers.field.concern_settles")}
        </fieldset>
        {area("practicalQuestion", "practice.buyers.field.practical_question", "practice.buyers.field.practical_question_hint")}
        <fieldset className="sas-stack-2" style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }} {...invalid("plays")} data-buyer-plays="">
          <legend className="sas-input-label">{t("practice.buyers.field.plays")}</legend>
          <span className="sas-hint">{t("practice.buyers.field.plays_hint", { max: limits.plays })}</span>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 8 }}>
            {plays.map((p) => (
              <label key={p.key} className="sas-small" style={{ display: "flex", gap: 8, alignItems: "flex-start" }} title={p.when}>
                <input type="checkbox" name="plays" value={p.key} defaultChecked={chosenPlays.has(p.key)} />
                <span>{p.title}</span>
              </label>
            ))}
          </div>
          {message("plays")}
        </fieldset>
      </section>
    </form>
  );
}
