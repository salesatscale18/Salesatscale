/**
 * The Simulation room's start view (docs/practice-design.md, section 11; the owner-approved card redesign of 1 Dec
 * 2026): "Who do you want to practise with?" and the character cards (an Autopilot card and the six characters: face,
 * name with the gender mark, a short temperament label and one line; one radio group; a scroll row on a phone), the
 * quiet "Surprise me" line, then the summary strip "Customer … · Objections … · Difficulty …" with the Customise
 * control at its end (the folded panel opens under it, with three parts, each on Autopilot by default: Customer
 * (Autopilot, the company's active profiles for the chosen language, the generic one, and a link to the "Customers and
 * objections" page), Objections (Autopilot, None, or a checklist of the catalogue without the entries the company
 * switched off: one ticked is a focus, several a pool) and Difficulty);
 * then the bottom row: "Start a call" (voice is the default; "Chat instead" is the secondary action) and the language
 * and playbook version selects at its end. A plain server-rendered form
 * (native radios and checkboxes); the client code only brings the selected card into view in the phone row and keeps
 * the summary line in step with the form; the action checks everything again.
 */
import { Button } from "@/components/sas/primitives";
import { Icon } from "@/components/sas/icon";
import { CharacterFace, NameMark } from "@/components/sas/practice/buyer-avatar";
import { CharacterRow } from "@/components/sas/practice/character-row";
import { ChoiceSummary } from "@/components/sas/practice/choice-summary";
import { languageName } from "@/lib/agent/core/names";
import { t, type MessageKey } from "@/lib/i18n";
import type { AgentVersion } from "@/db/schema";
import { characters } from "@/lib/practice/characters";
import { applyObjectionNotes, objectionCatalogue, platformKeyOf, type ObjectionNote } from "@/lib/practice/objections";
import { objectionLabel } from "@/lib/practice/labels";
import { GENERIC_PROFILE_ID, GENERIC_PROFILE_TITLE } from "@/lib/practice/recipe";
import { PRACTICE_DIFFICULTIES } from "@/lib/practice/types";
import { startPracticeAction } from "./actions";

/** One "Autopilot" radio with its line, first in every part. */
function AutoChoice({ name, hint }: { name: string; hint: MessageKey }) {
  return (
    <label className="sas-pchoice sas-pchoice--auto">
      <input type="radio" name={name} value="auto" defaultChecked />
      <span className="sas-pchoice__text"><strong>{t("practice.autopilot")}</strong><span className="sas-small">{t(hint)}</span></span>
    </label>
  );
}

export function PracticeStartForm({ slug, languages, versions, voiceOn, recorded, profiles = [], notes = null }: {
  slug: string;
  languages: readonly string[];
  /** `label`: the version's shown name (lib/agent/version-label.ts versionOptionLabel); without it "v4 · Draft". */
  versions: readonly (Pick<AgentVersion, "id" | "version" | "status" | "playbook"> & { label?: string })[];
  voiceOn: boolean;
  recorded: boolean;
  /** The company's active customer profiles (P2); one written for a language shows only while it is chosen. */
  profiles?: readonly { id: string; title: string; language: string | null }[];
  /** The company's objection notes and switches (P2): switched-off entries are not offered. */
  notes?: ReadonlyMap<string, ObjectionNote> | null;
}) {
  const draft = versions.find((v) => v.status === "draft");
  // The checklist shows the default version's catalogue (the draft's, else the newest); a key another version lacks is dropped at start.
  const catalogue = applyObjectionNotes(objectionCatalogue((draft ?? versions[0])?.playbook), notes);
  const profileLangs = [...new Set(profiles.map((p) => p.language).filter((l): l is string => !!l && languages.includes(l) && /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(l)))];
  const platform = catalogue.filter((e) => e.source === "platform");
  const company = catalogue.filter((e) => e.source === "company");
  const objectionBox = (e: (typeof catalogue)[number]) => (
    <label key={e.key} className="sas-pchoice sas-pchoice--check" data-practice-objection={e.key}>
      <input type="checkbox" name="objection" value={e.key} />
      <span className="sas-pchoice__text">{objectionLabel({ play: platformKeyOf(e.key), says: e.says })}</span>
    </label>
  );
  return (
    <form action={startPracticeAction} className="sas-panel__body sas-stack-4" data-practice-start="">
      <h2 id="practice-new-h" className="sas-heading">{t("practice.new")}</h2>
      <p className="sas-small" style={{ margin: 0 }}>{t("practice.intro")} {t("practice.cost_note")}</p>
      {voiceOn
        ? <p className="sas-small" style={{ margin: 0 }} data-practice-voice-intro="">{t("practice.voice_intro")} {t("practice.cost_note_voice")}{recorded ? ` ${t("practice.recorded")}` : ""}</p>
        : <p className="sas-small" style={{ margin: 0 }} data-practice-voice-off="">{t("practice.voice_off_note")}</p>}
      <input type="hidden" name="slug" value={slug} />
      {/* The character: Autopilot first, then the six; one radio group, outside the Customise panel. */}
      <fieldset className="sas-ppart sas-ppart--lead" data-practice-part="character">
        <legend className="sas-pcards-title"><h3 className="sas-heading" id="practice-cards-h">{t("practice.cards.title")}</h3></legend>
        <div className="sas-pcards-box">
          <CharacterRow>
            <label className="sas-pcard sas-pcard--auto" data-character="auto">
              <input type="radio" className="sas-sr" name="character" value="auto" defaultChecked />
              <span className="sas-pcard__auto-icon" aria-hidden="true"><Icon name="sparkles" /></span>
              <span className="sas-pcard__name">{t("practice.autopilot")}</span>
              <span className="sas-pcard__text">{t("practice.part.character.auto_line")}</span>
            </label>
            {characters().map((c) => (
              <label key={c.id} className={`sas-pcard sas-buyer--${c.id}`} data-character={c.id}>
                <input type="radio" className="sas-sr" name="character" value={c.id} />
                <CharacterFace personaId={c.id} size={84} />
                <span className="sas-pcard__name">{c.name}<NameMark personaId={c.id} /></span>
                <span className="sas-pcard__kind">{t(`practice.character.${c.id}.short`)}</span>
                <span className="sas-pcard__text">{t(`practice.character.${c.id}.line`)}</span>
              </label>
            ))}
          </CharacterRow>
        </div>
        <label className="sas-psurprise">
          <input type="checkbox" name="surprise" value="on" />
          <span>{t("practice.surprise")}</span>
        </label>
      </fieldset>

      {/* The summary strip: the current choices, and the Customise control at its end (the panel opens under it). */}
      <div className="sas-psum" role="group" aria-label={t("practice.summary.label")} data-practice-summary-strip="">
        <ChoiceSummary
          labels={{ customer: t("practice.part.customer"), objections: t("practice.part.objections"), difficulty: t("practice.part.difficulty") }}
          words={{ autopilot: t("practice.autopilot"), none: t("practice.summary.none"), picked: t("practice.summary.picked") }}
          initial={{ customer: t("practice.autopilot"), objections: t("practice.autopilot"), difficulty: t("practice.autopilot") }}
        />
      <details className="sas-pcustom sas-pcustom--strip" data-practice-customise="">
        <summary className="sas-pcustom__summary"><Icon name="sliders" />{t("practice.customise")}</summary>
        <div className="sas-pcustom__body sas-stack-4">
          <p className="sas-small" style={{ margin: 0 }}>{t("practice.customise.hint")}</p>

          <fieldset className="sas-ppart" data-practice-part="customer">
            <legend className="sas-input-label">{t("practice.part.customer")}</legend>
            {/* A profile written for one language shows only while that language is chosen (CSS :has; the server refuses a mismatch too).
                Each radio names itself for the summary strip (`data-summary`): the title, without the "only" note. */}
            {profileLangs.length ? <style>{profileLangs.map((l) => `[data-practice-start]:has(#practice-lang option[value=${l}]:checked) [data-profile-lang]:not([data-profile-lang=${l}]){display:none}`).join("\n")}</style> : null}
            <div className="sas-pchoices">
              <AutoChoice name="profile" hint="practice.part.customer.auto" />
              {profiles.map((p) => (
                <label key={p.id} className="sas-pchoice" data-practice-profile={p.id} {...(p.language ? { "data-profile-lang": p.language } : {})}>
                  <input type="radio" name="profile" value={p.id} data-summary={p.title} />
                  <span className="sas-pchoice__text">
                    {p.title}
                    {p.language ? <span className="sas-small">{t("practice.setup.only_language", { language: languageName(p.language) })}</span> : null}
                  </span>
                </label>
              ))}
              <label className="sas-pchoice" data-practice-profile={GENERIC_PROFILE_ID}>
                <input type="radio" name="profile" value={GENERIC_PROFILE_ID} data-summary={GENERIC_PROFILE_TITLE} />
                <span className="sas-pchoice__text">{GENERIC_PROFILE_TITLE}</span>
              </label>
            </div>
            <a className="sas-small" href={`/app/${slug}/practice/setup`} data-practice-setup-link="">{t("practice.setup.link")}</a>
          </fieldset>

          <fieldset className="sas-ppart" data-practice-part="objections">
            <legend className="sas-input-label">{t("practice.part.objections")}</legend>
            <div className="sas-pchoices">
              <AutoChoice name="objections" hint="practice.part.objections.auto" />
              <label className="sas-pchoice">
                <input type="radio" name="objections" value="none" />
                <span className="sas-pchoice__text">{t("practice.part.objections.none")}</span>
              </label>
            </div>
            <p className="sas-small" style={{ margin: 0 }}>{t("practice.part.objections.pick")}</p>
            {company.length ? (
              <div className="sas-stack-2">
                <span className="sas-small"><strong>{t("practice.part.objections.yours")}</strong></span>
                <div className="sas-pchoices">{company.map(objectionBox)}</div>
              </div>
            ) : null}
            <div className="sas-stack-2">
              <span className="sas-small"><strong>{t("practice.part.objections.common")}</strong></span>
              <div className="sas-pchoices">{platform.map(objectionBox)}</div>
            </div>
          </fieldset>

          <fieldset className="sas-ppart" data-practice-part="difficulty">
            <legend className="sas-input-label">{t("practice.part.difficulty")}</legend>
            <div className="sas-pchoices">
              <AutoChoice name="difficulty" hint="practice.part.difficulty.auto" />
              {PRACTICE_DIFFICULTIES.map((d) => (
                <label key={d} className="sas-pchoice">
                  <input type="radio" name="difficulty" value={d} />
                  <span className="sas-pchoice__text">{t(`practice.difficulty.${d}`)}</span>
                </label>
              ))}
            </div>
          </fieldset>
        </div>
      </details>
      </div>

      <div className="sas-pstart" data-practice-buttons="">
        {voiceOn ? (
          <>
            <Button type="submit" variant="primary" name="mode" value="voice"><Icon name="phone-call" />{t("practice.start_call")}</Button>
            <Button type="submit" variant="secondary" name="mode" value="chat"><Icon name="message-square" />{t("practice.chat_instead")}</Button>
          </>
        ) : (
          <Button type="submit" variant="primary" name="mode" value="chat"><Icon name="message-square" />{t("practice.start_chat")}</Button>
        )}
        <span className="sas-pstart__selects">
          <span className="sas-pselect">
            <label htmlFor="practice-lang">{t("practice.language")}</label>
            <select className="sas-select" id="practice-lang" name="language" defaultValue={languages[0]}>
              {languages.map((l) => <option key={l} value={l}>{languageName(l)}</option>)}
            </select>
          </span>
          <span className="sas-pselect">
            <label htmlFor="practice-ver">{t("practice.version")}</label>
            <select className="sas-select" id="practice-ver" name="versionId" defaultValue={draft?.id ?? ""}>
              {draft ? null : <option value="">{t("lab.new_draft")}</option>}
              {versions.map((v) => <option key={v.id} value={v.id}>{v.label ?? `${t("lab.version", { version: v.version })} · ${t(`status.agent_version.${v.status}` as MessageKey)}`}</option>)}
            </select>
          </span>
        </span>
      </div>
    </form>
  );
}
