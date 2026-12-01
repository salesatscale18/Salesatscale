"use client";

import { buttonClass } from "@/components/sas/primitives";
import { t } from "@/lib/i18n";
import { saveObjectionNoteAction } from "./actions";

/**
 * One catalogue entry's form: the on/off switch (a checkbox with role="switch" that submits the form when changed,
 * with the note as it stands) and the "What is usually behind it" note, whose placeholder is the reason that applies
 * today. Without JavaScript the Save button submits both. The server refuses switching off the last entry that is on.
 */
export function ObjectionNoteForm({ slug, entryKey, name, on, behind, placeholder, max, inputId }: {
  slug: string; entryKey: string; name: string; on: boolean; behind: string; placeholder: string; max: number; inputId: string;
}) {
  return (
    <form action={saveObjectionNoteAction} className="sas-pnote" data-objection-form={entryKey}>
      <input type="hidden" name="slug" value={slug} />
      <input type="hidden" name="key" value={entryKey} />
      <label className="sas-switch-row" style={{ alignItems: "center" }}>
        <input
          type="checkbox" role="switch" className="sas-switch" name="enabled" defaultChecked={on} aria-label={t("practice.setup.objection_switch", { name })}
          onChange={(e) => e.currentTarget.form?.requestSubmit()} data-objection-switch={entryKey}
        />
        <span className="sas-small" aria-hidden="true">{t(on ? "practice.setup.on" : "practice.setup.off")}</span>
      </label>
      <div className="sas-input-group sas-pnote__field">
        <label className="sas-input-label" htmlFor={inputId}>{t("practice.setup.note")}</label>
        <input className="sas-input" id={inputId} name="behind" defaultValue={behind} placeholder={placeholder} maxLength={max} aria-describedby="practice-note-hint" data-objection-note={entryKey} />
      </div>
      <button type="submit" className={buttonClass("secondary", "sm")}>{t("practice.setup.note_save")}</button>
    </form>
  );
}
