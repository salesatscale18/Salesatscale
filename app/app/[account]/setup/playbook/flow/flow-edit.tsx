"use client";

import { createContext, useContext, useId, useState, useTransition, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Icon } from "@/components/sas/icon";
import { buttonClass } from "@/components/sas/primitives";
import { t, type MessageKey } from "@/lib/i18n";
import type { FlowStepEditor, FlowSwitchPreview, StepParamField } from "@/lib/agent/flow-view";
import type { SalesStageId } from "@/lib/sales-core/stages";
import { resetFlowAction, saveFlowStepAction } from "../actions";
import { enterSaves, growProps, LockTag } from "../parts";

/**
 * Conversation flow edits (steps manager WP2), the browser side. Rendered only when the server switch is on (the page
 * decides); every save goes through a server action that checks the access, the switch and every rule again.
 */

type Errors = Record<string, string>;

/** Messages of a refused save that no field of the form shows, as one alert. */
function FormErrors({ errors, shown }: { errors: Errors | null; shown: readonly string[] }) {
  const rest = Object.entries(errors ?? {}).filter(([k]) => !shown.includes(k));
  if (!rest.length) return null;
  return (
    <div className="sas-alert sas-alert--danger" role="alert" data-flow-error="">
      <Icon name="alert-triangle" />
      <span className="sas-stack-2" style={{ gap: 4 }}>{[...new Set(rest.map(([, m]) => m))].map((m) => <span key={m}>{m}</span>)}</span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The switch on a list row, and the strip under the row before the save
// ---------------------------------------------------------------------------

type SwitchCtx = { on: boolean; wanted: boolean; setWanted: (v: boolean) => void; name: string; pending: boolean };
const Switch = createContext<SwitchCtx | null>(null);

/**
 * A step row with a switch (Understand, Recommend): the row itself (`attrs` on the <li>), and under it, once the switch
 * is flipped, one strip with what changes (`preview`: a sentence with the flow check's note, or its refusal) and Undo /
 * Save. Nothing is saved before Save.
 */
export function SwitchRow({ slug, step, name, on, preview, attrs, children, initialWanted }: {
  slug: string; step: SalesStageId; name: string; on: boolean; preview: FlowSwitchPreview; attrs: Record<string, string | undefined>; children: ReactNode;
  /** The switch's state on first render (default: as stored). Render tests and screenshots show the strip with it. */
  initialWanted?: boolean;
}) {
  const router = useRouter();
  const [wanted, setWanted] = useState(initialWanted ?? on);
  const [errors, setErrors] = useState<Errors | null>(null);
  const [pending, start] = useTransition();
  const changed = wanted !== on;
  const save = () => start(async () => {
    try {
      const r = await saveFlowStepAction(slug, { step, on: wanted });
      if (r.ok) { setErrors(null); router.refresh(); } else setErrors(r.errors);
    } catch {
      setErrors({ form: t("playbook.row.failed") });
    }
  });
  const undo = () => { setErrors(null); setWanted(on); };
  return (
    <Switch.Provider value={{ on, wanted, setWanted: (v) => { setErrors(null); setWanted(v); }, name, pending }}>
      <li {...attrs} data-switching={changed ? "" : undefined} aria-busy={pending || undefined}>
        {children}
        {changed ? (
          <div className="pb-flow__strip" role="status" data-flow-strip={step}>
            <span className="pb-flow__strip-text">
              {preview.problem ? <span className="sas-error" data-strip-problem="">{preview.problem}</span> : <span>{preview.sentence}</span>}
              {errors ? <FormErrors errors={errors} shown={[]} /> : null}
            </span>
            <span className="pb-flow__strip-buttons">
              <button type="button" className={buttonClass("secondary", "sm")} onClick={undo} disabled={pending}>{t("flow.edit.undo")}</button>
              <button type="button" className={buttonClass("primary", "sm")} onClick={save} disabled={pending}>{pending ? t("playbook.saving") : t("playbook.row.save")}</button>
            </span>
          </div>
        ) : null}
      </li>
    </Switch.Provider>
  );
}

/** The switch itself, on the row (inside SwitchRow): flips the wanted state; the strip saves it. */
export function StepSwitch() {
  const c = useContext(Switch);
  if (!c) return null;
  return (
    <label className="pb-flow__switch" data-step-switch={c.wanted ? "on" : "off"}>
      <input
        type="checkbox" role="switch" className="sas-switch" checked={c.wanted} disabled={c.pending}
        onChange={(ev) => c.setWanted(ev.target.checked)} aria-label={t("flow.edit.switch_label", { name: c.name })}
      />
      <span className="sas-small" aria-hidden="true">{t(c.wanted ? "flow.state.on" : "flow.state.off")}</span>
    </label>
  );
}

// ---------------------------------------------------------------------------
// "Back to the standard flow" / "Start again from the standard flow"
// ---------------------------------------------------------------------------

/** One confirm, then the stored flow, the step texts and the question budget are removed from the draft. */
export function ResetFlow({ slug, label, confirmText, testId }: { slug: string; label: MessageKey; confirmText: MessageKey; testId: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <span className="pb-flow__reset">
      <button
        type="button" className="pb-link" data-testid={testId} disabled={pending}
        onClick={() => {
          if (!window.confirm(t(confirmText))) return;
          start(async () => {
            try {
              const r = await resetFlowAction(slug);
              if (r.ok) { setError(null); router.refresh(); } else setError(Object.values(r.errors)[0] ?? t("playbook.row.failed"));
            } catch {
              setError(t("playbook.row.failed"));
            }
          });
        }}
      >
        {pending ? t("playbook.saving") : t(label)}
      </button>
      {error ? <span className="sas-error" role="alert">{error}</span> : null}
    </span>
  );
}

// ---------------------------------------------------------------------------
// The step editor (a page of its own: /setup/playbook/flow/<step>)
// ---------------------------------------------------------------------------

const PARAM_LABEL: Record<StepParamField["param"], MessageKey> = {
  afterQuestions: "flow.edit.param.afterQuestions",
  questionsWhenNothingMissing: "flow.edit.param.questionsWhenNothingMissing",
  enterOnPriceAsked: "flow.edit.param.enterOnPriceAsked",
};
const PARAM_HINT: Record<StepParamField["param"], MessageKey> = {
  afterQuestions: "flow.edit.hint.afterQuestions",
  questionsWhenNothingMissing: "flow.edit.hint.questionsWhenNothingMissing",
  enterOnPriceAsked: "flow.edit.hint.enterOnPriceAsked",
};

function DefaultMark({ on }: { on: boolean }) {
  return on ? <span className="sas-pill" data-default-mark="">{t("flow.edit.default")}</span> : null;
}

function FieldError({ id, msg }: { id: string; msg?: string }) {
  return msg ? <span className="sas-error" id={`${id}-error`} role="alert" data-field-error="">{msg}</span> : null;
}

/**
 * The goal is one line for the engine (a line break is refused), shown in a textarea that grows so a long goal is not
 * cut off on a phone: Enter saves (enterSaves) and a pasted line break becomes a space.
 */
export const oneLine = (v: string): string => v.replace(/\r\n?|[\n\u0085\u2028\u2029]/g, " ");

const aria = (id: string, msg?: string) => ({ "aria-invalid": msg ? true : undefined, "aria-describedby": msg ? `${id}-error ${id}-hint` : `${id}-hint` });

/**
 * The step editor's form: the switch (Understand, Recommend), Name and Goal (not Open), Done when (toggles and numbers
 * with a Default mark, or the locked sentence). Save sends ONE change; a refusal shows at its field and keeps what was
 * typed. `after`: the read-only sections, between the fields and the buttons.
 */
export function StepEditorForm({ slug, flowHref, v, after, refused }: {
  slug: string; flowHref: string; v: FlowStepEditor; after?: ReactNode;
  /** A refused save to start from (the values typed and the errors): render tests and screenshots. */
  refused?: { errors: Errors; name?: string; goal?: string; params?: Record<string, string | boolean> };
}) {
  const router = useRouter();
  const id = v.step.id;
  const uid = useId();
  const [on, setOn] = useState(v.step.on);
  const [name, setName] = useState(refused?.name ?? v.ownName);
  const [goal, setGoal] = useState(refused?.goal ?? v.ownGoal);
  const [params, setParams] = useState<Record<string, string | boolean>>({
    ...Object.fromEntries(v.params.map((p) => [p.param, p.kind === "number" ? String(p.value) : p.value])),
    ...refused?.params,
  });
  const [errors, setErrors] = useState<Errors | null>(refused?.errors ?? null);
  const [pending, start] = useTransition();
  const keys = {
    name: `stages.${id}.title`, goal: `stages.${id}.goal`, on: `flow.steps.${id}`,
    param: (p: string) => `flow.steps.${id}.${p}`,
  };
  const err = (k: string) => errors?.[k];
  const shown = [keys.name, keys.goal, keys.on, ...v.params.map((p) => keys.param(p.param))];

  const submit = () => start(async () => {
    const change = {
      step: id,
      ...(v.texts ? { name, goal } : {}),
      ...(v.switchable ? { on } : {}),
      ...(v.params.length ? { params } : {}),
    };
    try {
      const r = await saveFlowStepAction(slug, change);
      if (r.ok) { setErrors(null); router.push(`${flowHref}?saved=${id}#flow-step-${id}`); } else setErrors(r.errors);
    } catch {
      setErrors({ form: t("playbook.row.failed") });
    }
  });

  return (
    <form className="pb-step-edit" noValidate aria-busy={pending || undefined} data-step-editor={id} onSubmit={(ev) => { ev.preventDefault(); submit(); }}>
      <FormErrors errors={errors} shown={shown} />

      {v.switchable ? (
        <section className="pb-step-edit__sec" aria-labelledby={`${uid}-on`}>
          <div className="pb-step-edit__switch">
            <span className="sas-stack-2" style={{ gap: 2, minWidth: 0 }}>
              <span className="sas-input-label" id={`${uid}-on`}>{t("flow.edit.on_label")}</span>
              <span className="sas-hint" id={`${uid}-on-hint`}>{t("flow.edit.on_hint")}</span>
            </span>
            <label className="pb-flow__switch">
              <input
                type="checkbox" role="switch" className="sas-switch" name="on" checked={on} onChange={(ev) => { setOn(ev.target.checked); }}
                aria-labelledby={`${uid}-on`} aria-describedby={`${uid}-on-hint`} data-step-switch={on ? "on" : "off"}
              />
              <span className="sas-small" aria-hidden="true">{t(on ? "flow.state.on" : "flow.state.off")}</span>
            </label>
          </div>
          {on !== v.step.on && v.preview ? (
            <div className="pb-flow__strip pb-flow__strip--in" role="status" data-flow-strip={id}>
              <span className="pb-flow__strip-text">{v.preview.problem ? <span className="sas-error">{v.preview.problem}</span> : v.preview.sentence}</span>
              <span className="pb-flow__strip-buttons">
                <button type="button" className={buttonClass("secondary", "sm")} onClick={() => setOn(v.step.on)}>{t("flow.edit.undo")}</button>
              </span>
            </div>
          ) : null}
          <FieldError id={`${uid}-on`} msg={err(keys.on)} />
        </section>
      ) : null}

      <section className="pb-step-edit__sec" aria-labelledby={`${uid}-texts`}>
        <h3 className="pb-step-edit__h" id={`${uid}-texts`}>{t("flow.edit.texts")}</h3>
        {v.texts ? (
          <>
            <span className="sas-input-group">
              <label className="sas-input-label" htmlFor={`${uid}-name`}>{t("flow.edit.name")}</label>
              <input
                className="sas-input" id={`${uid}-name`} name="name" maxLength={v.limits.name} value={name} placeholder={v.platformName} dir="auto"
                onChange={(ev) => setName(ev.target.value)} {...aria(`${uid}-name`, err(keys.name))} data-field="name"
              />
              <span className="sas-hint" id={`${uid}-name-hint`}>{t("flow.edit.name_hint", { n: v.limits.name })}</span>
              <FieldError id={`${uid}-name`} msg={err(keys.name)} />
            </span>
            <span className="sas-input-group">
              <label className="sas-input-label" htmlFor={`${uid}-goal`}>{t("flow.edit.goal")}</label>
              <textarea
                className="sas-textarea pb-grow pb-grow--2" id={`${uid}-goal`} name="goal" rows={2} maxLength={v.limits.goal} value={goal} placeholder={v.platformGoal} dir="auto"
                onChange={(ev) => setGoal(oneLine(ev.target.value))} onKeyDown={enterSaves} {...growProps()} {...aria(`${uid}-goal`, err(keys.goal))} data-field="goal"
              />
              <span className="sas-hint" id={`${uid}-goal-hint`}>
                {goal.trim() && goal.trim() !== v.platformGoal ? (
                  <span data-own-goal="">{t("flow.edit.goal_own")} <button type="button" className="pb-link" onClick={() => setGoal("")} data-goal-default="">{t("flow.edit.goal_default")}</button></span>
                ) : t("flow.edit.goal_hint", { n: v.limits.goal })}
              </span>
              <FieldError id={`${uid}-goal`} msg={err(keys.goal)} />
            </span>
          </>
        ) : (
          <div className="pb-step-edit__locked" data-texts-locked="">
            <span className="sas-stack-2" style={{ gap: 2, minWidth: 0 }}>
              <strong dir="auto">{v.step.name}</strong>
              <span className="sas-small" dir="auto">{v.step.goal}</span>
            </span>
            <LockTag />
          </div>
        )}
      </section>

      <section className="pb-step-edit__sec" aria-labelledby={`${uid}-done`}>
        <h3 className="pb-step-edit__h" id={`${uid}-done`}>{t("flow.edit.done")}</h3>
        {v.params.length ? v.params.map((p) => {
          const fid = `${uid}-${p.param}`;
          const msg = err(keys.param(p.param));
          if (p.kind === "toggle") {
            const value = params[p.param] === true;
            return (
              <div key={p.param} className="pb-step-edit__param" data-param={p.param}>
                <span className="sas-stack-2" style={{ gap: 2, minWidth: 0, flex: "1 1 240px" }}>
                  <label className="sas-input-label" htmlFor={fid}>{t(PARAM_LABEL[p.param])}</label>
                  <span className="sas-hint" id={`${fid}-hint`}>{t(PARAM_HINT[p.param])}</span>
                  <FieldError id={fid} msg={msg} />
                </span>
                <span className="pb-step-edit__control">
                  <DefaultMark on={value === p.default} />
                  <input
                    type="checkbox" role="switch" className="sas-switch" id={fid} name={p.param} checked={value}
                    onChange={(ev) => setParams((x) => ({ ...x, [p.param]: ev.target.checked }))} {...aria(fid, msg)}
                  />
                </span>
              </div>
            );
          }
          const typed = String(params[p.param] ?? "");
          return (
            <div key={p.param} className="pb-step-edit__param" data-param={p.param}>
              <span className="sas-stack-2" style={{ gap: 2, minWidth: 0, flex: "1 1 240px" }}>
                <label className="sas-input-label" htmlFor={fid}>{t(PARAM_LABEL[p.param])}</label>
                <span className="sas-hint" id={`${fid}-hint`}>{t(PARAM_HINT[p.param], { min: p.min, max: p.max })}</span>
                <FieldError id={fid} msg={msg} />
              </span>
              <span className="pb-step-edit__control">
                <DefaultMark on={typed.trim() === String(p.default)} />
                <input
                  className="sas-input pb-step-edit__num" id={fid} name={p.param} inputMode="numeric" value={typed}
                  onChange={(ev) => setParams((x) => ({ ...x, [p.param]: ev.target.value }))} {...aria(fid, msg)}
                />
              </span>
            </div>
          );
        }) : (
          <div className="pb-step-edit__locked" data-done-locked="">
            <span dir="auto">{v.lockedDone}</span>
            <LockTag />
          </div>
        )}
      </section>

      {after}

      <div className="pb-step-edit__buttons">
        <button type="submit" className={buttonClass("primary")} disabled={pending} data-testid="step-save">{pending ? t("playbook.saving") : t("playbook.row.save")}</button>
        <a className={buttonClass("secondary")} href={flowHref}>{t("playbook.row.cancel")}</a>
      </div>
    </form>
  );
}
