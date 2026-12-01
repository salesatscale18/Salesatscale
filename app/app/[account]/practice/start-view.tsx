/**
 * The Simulation room's start view (docs/practice-design.md, section 11): the six characters as a row of faces
 * (decoration), one primary button "Start a call" (voice is the default; "Chat instead" is the secondary action),
 * the language and the playbook version as before, and the "Customise" panel with four parts, each on Autopilot by
 * default: Character (the six cards, and Surprise me), Customer, Objections (Autopilot, None, or a checklist of the
 * catalogue: one ticked is a focus, several a pool) and Difficulty. Then "Your practice": the coverage strip. A plain
 * server-rendered form (native radios and checkboxes, no client code); the action checks everything again.
 */
import { Button } from "@/components/sas/primitives";
import { Icon } from "@/components/sas/icon";
import { BuyerAvatar } from "@/components/sas/practice/buyer-avatar";
import { languageName } from "@/lib/agent/core/names";
import { t, type MessageKey } from "@/lib/i18n";
import type { AgentVersion } from "@/db/schema";
import { characters } from "@/lib/practice/characters";
import { objectionCatalogue, platformKeyOf } from "@/lib/practice/objections";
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

export function PracticeStartForm({ slug, languages, versions, voiceOn, recorded }: {
  slug: string;
  languages: readonly string[];
  versions: readonly Pick<AgentVersion, "id" | "version" | "status" | "playbook">[];
  voiceOn: boolean;
  recorded: boolean;
}) {
  const draft = versions.find((v) => v.status === "draft");
  // The checklist shows the default version's catalogue (the draft's, else the newest); a key another version lacks is dropped at start.
  const catalogue = objectionCatalogue((draft ?? versions[0])?.playbook);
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
      {/* Decoration: the six characters (on Autopilot the person does not pick; the Customise panel has the real choice). */}
      <div className="sas-stack-2">
        <span className="sas-small">{t("practice.faces")}</span>
        <ul className="sas-pfaces" aria-hidden="true" data-practice-faces="">
          {characters().map((c) => (
            <li key={c.id} className={`sas-pfaces__item sas-buyer--${c.id}`}>
              <BuyerAvatar personaId={c.id} size={48} />
              <span className="sas-pfaces__name">{c.name}</span>
            </li>
          ))}
        </ul>
      </div>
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

          <fieldset className="sas-ppart" data-practice-part="character">
            <legend className="sas-input-label">{t("practice.part.character")}</legend>
            <div className="sas-pcards">
              <label className="sas-pcard sas-pcard--auto" data-character="auto">
                <input type="radio" className="sas-sr" name="character" value="auto" defaultChecked />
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
            </div>
            <label className="sas-pchoice sas-pchoice--check">
              <input type="checkbox" name="surprise" value="on" />
              <span className="sas-pchoice__text">{t("practice.surprise")}</span>
            </label>
          </fieldset>

          <fieldset className="sas-ppart" data-practice-part="customer">
            <legend className="sas-input-label">{t("practice.part.customer")}</legend>
            <div className="sas-pchoices">
              <AutoChoice name="profile" hint="practice.part.customer.auto" />
              <label className="sas-pchoice">
                <input type="radio" name="profile" value={GENERIC_PROFILE_ID} />
                <span className="sas-pchoice__text">{GENERIC_PROFILE_TITLE}</span>
              </label>
            </div>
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

/** "Your practice": characters and objections practised, with the average score of each; "Not yet practised" for the rest. */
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
