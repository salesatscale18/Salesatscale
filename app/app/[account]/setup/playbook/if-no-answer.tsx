"use client";

import { Icon } from "@/components/sas/icon";
import { t } from "@/lib/i18n";
import { OptionCard, SettingKindTag } from "./setting-cards";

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
 * The question editor's choice, as the settings section's option cards (setting-cards.tsx; the default first, marked
 * "(default)"), with the "The app enforces this" tag by its title. Only for a question needed for the quote: the caller
 * shows it then. `takesCalls`: the company takes calls (lib/agent/service.ts takesCalls, worked out on the server).
 */
export function IfNoAnswerField({ at, value, onChange, takesCalls, error }: {
  at: string; value: IfNoAnswer; onChange: (v: IfNoAnswer) => void; takesCalls: boolean; error?: string;
}) {
  const id = `pb-${at}.ifNoAnswer`;
  return (
    <fieldset className="pb-prices__setting" id={id} data-if-no-answer="" aria-describedby={error ? `${id}-error` : undefined}>
      {/* The row editor's label style (sas-input-label), as "Question" and "What it is for" above it (UX, 15 Dec 2026). */}
      <legend className="sas-input-label pb-if-no-answer__legend">
        {t("playbook.field.if_no_answer")}{" "}
        <SettingKindTag kind="enforced" />
      </legend>
      <div className="pb-prices__options">
        {OPTIONS.map((o) => (
          <OptionCard
            key={o} name="ifNoAnswer" value={o} checked={value === o} onChange={() => onChange(o)}
            label={t(`playbook.field.if_no_answer.${o}`)}
            defaultMark={o === "assume" ? t("playbook.settings.default") : undefined}
            description={o === "must_have" ? t("playbook.field.if_no_answer.must_have.description") : undefined}
          />
        ))}
      </div>
      {error ? <span className="sas-error" id={`${id}-error`}>{error}</span> : null}
      <MustHaveCallsNote show={takesCalls && value === "must_have"} />
    </fieldset>
  );
}

/** A "Must have" question's read line on its row ("If the buyer does not answer: Must have"; quiet: nothing for the default), with the calls note. */
export function IfNoAnswerRead({ value, takesCalls }: { value: IfNoAnswer | undefined; takesCalls: boolean }) {
  if (value !== "must_have") return null;
  return (
    <>
      <span className="sas-small pb-muted" data-if-no-answer-read="">{t("playbook.field.if_no_answer")}: {t("playbook.field.if_no_answer.must_have")}</span>
      <MustHaveCallsNote show={takesCalls} />
    </>
  );
}
