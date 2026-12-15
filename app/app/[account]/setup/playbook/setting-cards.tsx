"use client";

import type { ReactNode } from "react";
import { Icon } from "@/components/sas/icon";
import { t, type Locale } from "@/lib/i18n";
import "./playbook.css";

/**
 * The shared pieces of a setting (the settings section's look: Playbook › Agent "How the agent writes", Prices and
 * quote; settings-section.tsx), also used by single settings elsewhere ("If the buyer does not answer", "Quantity on a
 * quote"): the small tag "The app enforces this" (lock icon) or "Said to the agent" (speech icon), and one option card
 * (a radio with its title, the default marked, and an optional one-line description).
 */
export function SettingKindTag({ kind, locale }: {
  kind: "enforced" | "said";
  /** A form that is not translated yet keeps its own language (catalog item form: English). */
  locale?: Locale;
}) {
  const said = kind === "said";
  return (
    <span className="sas-pill pb-prices__kind" data-kind={kind} title={t(said ? "playbook.settings.kind.said_help" : "playbook.settings.kind.enforced_help", undefined, locale)}>
      <Icon name={said ? "message-circle" : "lock"} />
      {t(said ? "playbook.settings.kind.said" : "playbook.settings.kind.enforced", undefined, locale)}
    </span>
  );
}

/** One option card: a radio, its title (with the default's quiet "(default)" mark) and its description, if any. */
export function OptionCard({ name, value, checked, disabled, onChange, label, defaultMark, description }: {
  name: string; value: string; checked: boolean; disabled?: boolean; onChange: () => void;
  label: ReactNode;
  /** The quiet mark after the default option's title ("(default)"); absent for the other options. */
  defaultMark?: string;
  /** The one-line description; absent: none (an empty string still keeps its line). */
  description?: ReactNode;
}) {
  return (
    <label className="pb-prices__option" data-option={value} data-on={checked ? "" : undefined}>
      <input type="radio" name={name} value={value} checked={checked} disabled={disabled} onChange={onChange} />
      <span className="pb-prices__text">
        <span className="pb-prices__label">
          {label}
          {defaultMark ? <span className="pb-muted" data-default=""> {defaultMark}</span> : null}
        </span>
        {description !== undefined ? <span className="sas-small">{description}</span> : null}
      </span>
    </label>
  );
}
