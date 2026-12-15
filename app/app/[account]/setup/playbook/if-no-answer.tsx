"use client";

import { Icon } from "@/components/sas/icon";
import { t } from "@/lib/i18n";

/** "If the buyer does not answer" (design 2C, M1): what a question needed for the quote does after two asks. */
export type IfNoAnswer = "assume" | "must_have";
const OPTIONS: IfNoAnswer[] = ["assume", "must_have"];

/**
 * The amber calls note of a "Must have" question (the Agent settings section's calls-note style): shown only when the
 * company takes calls, since a version that uses it cannot be made live for calls until Voice words the call side.
 */
export function MustHaveCallsNote({ show }: { show: boolean }) {
  return show ? (
    <div className="sas-alert sas-alert--warning sas-small pb-prices__calls" role="status" data-calls-note="if-no-answer">
      <Icon name="alert-triangle" /><span dir="auto">{t("playbook.field.if_no_answer.calls")}</span>
    </div>
  ) : null;
}

/**
 * The question editor's choice (a closed list; the default first). Only for a question needed for the quote: the
 * caller shows it then. `takesCalls`: the company takes calls (lib/agent/service.ts takesCalls, worked out on the server).
 */
export function IfNoAnswerField({ at, value, onChange, takesCalls, error }: {
  at: string; value: IfNoAnswer; onChange: (v: IfNoAnswer) => void; takesCalls: boolean; error?: string;
}) {
  const id = `pb-${at}.ifNoAnswer`;
  return (
    <>
      <label className="sas-input-label" htmlFor={id}>{t("playbook.field.if_no_answer")}</label>
      <select
        className="sas-select pb-fit-name" id={id} name="ifNoAnswer" value={value} onChange={(ev) => onChange(ev.target.value as IfNoAnswer)} data-if-no-answer=""
        aria-invalid={error ? true : undefined} aria-describedby={error ? `${id}-error` : undefined}
      >
        {OPTIONS.map((o) => <option key={o} value={o}>{t(`playbook.field.if_no_answer.${o}`)}</option>)}
      </select>
      {error ? <span className="sas-error" id={`${id}-error`}>{error}</span> : null}
      <MustHaveCallsNote show={takesCalls && value === "must_have"} />
    </>
  );
}

/** A "Must have" question's read line on its row (quiet: nothing for the default), with the calls note. */
export function IfNoAnswerRead({ value, takesCalls }: { value: IfNoAnswer | undefined; takesCalls: boolean }) {
  if (value !== "must_have") return null;
  return (
    <>
      <span className="sas-small pb-muted" data-if-no-answer-read="">{t("playbook.field.if_no_answer.must_have")}</span>
      <MustHaveCallsNote show={takesCalls} />
    </>
  );
}
