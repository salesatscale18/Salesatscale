/**
 * The Simulation room's start view (docs/practice-design.md, section 11): the character cards first (an Autopilot card
 * and the six characters with their temperament, one radio group; a scroll row on a phone) with "Surprise me" under
 * them, then the language and the playbook version, then the folded "Customise" panel with three parts, each on
 * Autopilot by default: Customer (Autopilot, the company's active profiles for the chosen language, the generic one, and
 * a link to the "Customers and objections" page), Objections (Autopilot, None, or a checklist of the catalogue without
 * the entries the company switched off: one ticked is a focus, several a pool) and Difficulty; then one primary button "Start a call" (voice is the default; "Chat instead" is the
 * secondary action). Then "Your practice": the coverage strip. A plain server-rendered form (native radios and
 * checkboxes; the only client code brings the selected card into view in the phone row); the action checks everything
 * again.
 */
import { Button } from "@/components/sas/primitives";
import { Icon } from "@/components/sas/icon";
import { BuyerAvatar } from "@/components/sas/practice/buyer-avatar";
import { CharacterRow } from "@/components/sas/practice/character-row";
import { languageName } from "@/lib/agent/core/names";
import { t, type MessageKey } from "@/lib/i18n";
import type { AgentVersion } from "@/db/schema";
import { characters } from "@/lib/practice/characters";
import { applyObjectionNotes, objectionCatalogue, platformKeyOf, type ObjectionNote } from "@/lib/practice/objections";
import { objectionLabel } from "@/lib/practice/labels";
import { GENERIC_PROFILE_ID, GENERIC_PROFILE_TITLE } from "@/lib/practice/recipe";
import type { PracticeCoverage } from "@/lib/practice/autopilot";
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
  versions: readonly Pick<AgentVersion, "id" | "version" | "status" | "playbook">[];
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
        <legend className="sas-input-label">{t("practice.part.character")}</legend>
        <div className="sas-pcards-box">
          <CharacterRow>
            <label className="sas-pcard sas-pcard--auto" data-character="auto">
              <input type="radio" className="sas-sr" name="character" value="auto" defaultChecked />
              <span className="sas-pcard__top"><span className="sas-pcard__auto-icon" aria-hidden="true"><Icon name="sparkles" /></span></span>
              <span className="sas-pcard__names"><span className="sas-pcard__name">{t("practice.autopilot")}</span></span>
              <span className="sas-pcard__text">{t("practice.part.character.auto")}</span>
            </label>
            {characters().map((c) => (
              <label key={c.id} className={`sas-pcard sas-buyer--${c.id}`} data-character={c.id}>
                <input type="radio" className="sas-sr" name="character" value={c.id} />
                <span className="sas-pcard__top"><BuyerAvatar personaId={c.id} size={48} /></span>
                <span className="sas-pcard__names"><span className="sas-pcard__name">{c.name}</span></span>
                <span className="sas-pcard__text">{c.temperament}</span>
              </label>
            ))}
          </CharacterRow>
        </div>
        <label className="sas-pchoice sas-pchoice--check">
          <input type="checkbox" name="surprise" value="on" />
          <span className="sas-pchoice__text">{t("practice.surprise")}</span>
        </label>
      </fieldset>
      <div style={{ display: "flex", gap: 12, alignItems: "flex-end", flexWrap: "wrap" }}>
        <div className="sas-input-group">
          <label className="sas-input-label" htmlFor="practice-lang">{t("practice.language")}</label>
          <select className="sas-select" id="practice-lang" name="language" defaultValue={languages[0]}>
            {languages.map((l) => <option key={l} value={l}>{languageName(l)}</option>)}
          </select>
        </div>
        <div className="sas-input-group">
          <label className="sas-input-label" htmlFor="practice-ver">{t("practice.version")}</label>
          <select className="sas-select" id="practice-ver" name="versionId" defaultValue={draft?.id ?? ""}>
            {draft ? null : <option value="">{t("lab.new_draft")}</option>}
            {versions.map((v) => <option key={v.id} value={v.id}>{`${t("lab.version", { version: v.version })} · ${t(`status.agent_version.${v.status}` as MessageKey)}`}</option>)}
          </select>
        </div>
      </div>

      <details className="sas-pcustom" data-practice-customise="">
        <summary className="sas-pcustom__summary"><Icon name="sliders" />{t("practice.customise")}<Icon name="chevron-down" className="sas-pcustom__chev" /></summary>
        <div className="sas-pcustom__body sas-stack-4">
          <p className="sas-small" style={{ margin: 0 }}>{t("practice.customise.hint")}</p>

          <fieldset className="sas-ppart" data-practice-part="customer">
            <legend className="sas-input-label">{t("practice.part.customer")}</legend>
            {/* A profile written for one language shows only while that language is chosen (CSS :has; the server refuses a mismatch too). */}
            {profileLangs.length ? <style>{profileLangs.map((l) => `[data-practice-start]:has(#practice-lang option[value=${l}]:checked) [data-profile-lang]:not([data-profile-lang=${l}]){display:none}`).join("\n")}</style> : null}
            <div className="sas-pchoices">
              <AutoChoice name="profile" hint="practice.part.customer.auto" />
              {profiles.map((p) => (
                <label key={p.id} className="sas-pchoice" data-practice-profile={p.id} {...(p.language ? { "data-profile-lang": p.language } : {})}>
                  <input type="radio" name="profile" value={p.id} />
                  <span className="sas-pchoice__text">
                    {p.title}
                    {p.language ? <span className="sas-small">{t("practice.setup.only_language", { language: languageName(p.language) })}</span> : null}
                  </span>
                </label>
              ))}
              <label className="sas-pchoice" data-practice-profile={GENERIC_PROFILE_ID}>
                <input type="radio" name="profile" value={GENERIC_PROFILE_ID} />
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

      <div className="sas-pstart" data-practice-buttons="">
        {voiceOn ? (
          <>
            <Button type="submit" variant="primary" name="mode" value="voice"><Icon name="phone-call" />{t("practice.start_call")}</Button>
            <Button type="submit" variant="secondary" name="mode" value="chat"><Icon name="message-square" />{t("practice.chat_instead")}</Button>
          </>
        ) : (
          <Button type="submit" variant="primary" name="mode" value="chat"><Icon name="message-square" />{t("practice.start_chat")}</Button>
        )}
      </div>
    </form>
  );
}

/**
 * "Your practice": characters, customers (when the account has company profiles) and objections practised, with the
 * average score of each; "Not yet practised" for the rest.
 */
export function PracticeCoverageStrip({ coverage, labels }: { coverage: PracticeCoverage; labels: Map<string, string> }) {
  const line = (x: { average: number | null; n: number }) =>
    x.n === 0 ? t("practice.coverage.not_yet") : x.average === null ? t("practice.coverage.no_avg", { n: x.n }) : t("practice.coverage.avg", { score: x.average, n: x.n });
  const names = new Map(characters().map((c) => [c.id, c.name]));
  return (
    <section className="sas-panel" aria-labelledby="practice-cover-h" data-practice-coverage="">
      <div className="sas-panel__head"><h2 id="practice-cover-h" className="sas-heading">{t("practice.coverage.title")}</h2></div>
      <div className="sas-panel__body sas-stack-4">
        <p className="sas-small" style={{ margin: 0 }} data-practice-coverage-summary="">
          {coverage.sessions ? t("practice.coverage.summary", { sessions: coverage.sessions, score: coverage.average ?? "—" }) : t("practice.coverage.summary_none")}
        </p>
        <div className="sas-stack-2">
          <h3 className="sas-group-label" style={{ padding: 0 }}>{t("practice.coverage.characters")}</h3>
          <ul className="sas-pcover">
            {coverage.characters.map((c) => (
              <li key={c.id} className={`sas-pcover__item sas-buyer--${c.id}${c.sessions ? "" : " sas-pcover__item--new"}`} data-coverage-character={c.id}>
                <BuyerAvatar personaId={c.id} size={28} />
                <span className="sas-pcover__text"><strong>{names.get(c.id)}</strong><span className="sas-small">{line({ average: c.average, n: c.sessions })}</span></span>
              </li>
            ))}
          </ul>
        </div>
        {/* Customers practised (P2): only when the account has company profiles. */}
        {coverage.profiles.length ? (
          <div className="sas-stack-2" data-practice-coverage-customers="">
            <h3 className="sas-group-label" style={{ padding: 0 }}>{t("practice.coverage.customers")}</h3>
            <ul className="sas-pcover">
              {coverage.profiles.map((p) => (
                <li key={p.id} className={`sas-pcover__item${p.sessions ? "" : " sas-pcover__item--new"}`} data-coverage-profile={p.id}>
                  <span className="sas-pcover__text"><strong>{p.title}</strong><span className="sas-small">{line({ average: p.average, n: p.sessions })}</span></span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <div className="sas-stack-2">
          <h3 className="sas-group-label" style={{ padding: 0 }}>{t("practice.coverage.objections")}</h3>
          <ul className="sas-pcover">
            {coverage.objections.map((o) => (
              <li key={o.key} className={`sas-pcover__item${o.times ? "" : " sas-pcover__item--new"}`} data-coverage-objection={o.key}>
                <span className="sas-pcover__text"><strong>{labels.get(o.key) ?? o.key}</strong><span className="sas-small">{line({ average: o.average, n: o.times })}</span></span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}
