import "@/components/sas/practice/practice.css";
import { notFound } from "next/navigation";
import { buttonClass } from "@/components/sas/primitives";
import { Icon } from "@/components/sas/icon";
import { SidePanel } from "@/components/sas/list-kit";
import { appDb, requireAccount } from "@/lib/auth/account";
import { languageName } from "@/lib/agent/core/names";
import { t, type MessageKey } from "@/lib/i18n";
import type { PracticeProfile } from "@/db/schema";
import { practiceAccess } from "@/lib/practice/access";
import { objectionLabel } from "@/lib/practice/labels";
import { platformKeyOf } from "@/lib/practice/objections";
import {
  catalogueRows, getProfile, listProfiles, NOTE_BEHIND_MAX, objectionNotes, practicePlaybook, PROFILE_LIMITS, questionsOf, type CatalogueRow,
} from "@/lib/practice/profiles";
import { setProfileStatusAction } from "./actions";
import { objectionAnchor } from "./anchor";
import { ObjectionNoteForm } from "./objection-row";
import { ProfileForm, type ProfileFormDefaults } from "./profile-form";

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

const ERRORS: Record<string, MessageKey> = {
  not_found: "practice.setup.err.not_found",
  last_objection: "practice.setup.err.last_objection",
  note_too_long: "practice.setup.err.note_too_long",
};

/** The form's values for a stored profile. */
const defaultsOf = (p: PracticeProfile): ProfileFormDefaults => ({
  profileId: p.id, title: p.title, who: p.who, situation: p.situation, readiness: p.readiness, goodOutcome: p.goodOutcome, language: p.language ?? "", answers: p.answers ?? {},
});

const EMPTY: ProfileFormDefaults = { profileId: "", title: "", who: "", situation: "", readiness: "considering", goodOutcome: "meeting", language: "", answers: {} };

/**
 * Simulation room › Customers and objections (docs/practice-design.md, sections 4, 5 and 11; P2): the company's
 * customer profiles (active and archived; add and edit in a side panel, ?panel=new / ?panel=edit&profile=<id>, as the
 * setup list pages do; archive and restore) and the objection catalogue for practice (the playbook's objections, then
 * the common ones), each with an on/off switch and a "what is usually behind it" note. The questions and objections
 * are the draft playbook's (else the live one's). Access is the room's rule (practiceAccess: every member while the
 * room is on), checked here and in every action; every query is scoped by account (lib/practice/profiles.ts).
 */
export default async function PracticeSetupPage({ params, searchParams }: { params: Promise<{ account: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { account: slug } = await params;
  const sp = await searchParams;
  const { account } = await requireAccount(slug);
  if (practiceAccess(account) !== "ok") notFound();
  const base = `/app/${account.slug}/practice/setup`;
  const [profiles, notes, playbook] = await Promise.all([listProfiles(appDb, account.id), objectionNotes(appDb, account.id), practicePlaybook(appDb, account.id)]);
  const questions = questionsOf(playbook);
  const active = profiles.filter((p) => p.status === "active");
  const archived = profiles.filter((p) => p.status === "archived");
  const panel = one(sp.panel);
  const editing = panel === "edit" ? await getProfile(appDb, account.id, one(sp.profile)) : null;
  const adding = panel === "new";
  const formOpen = adding || !!editing;
  const saved = one(sp.saved);
  const errorKey = one(sp.error);
  const entry = one(sp.entry);
  const err = ERRORS[errorKey];
  const rows = catalogueRows(playbook, notes);
  const yours = rows.filter((r) => r.entry.source === "company");
  const common = rows.filter((r) => r.entry.source === "platform");

  const profileRow = (p: PracticeProfile) => (
    <li key={p.id} className={`sas-psrow${saved === p.id ? " sas-psrow--saved" : ""}`} data-profile-row={p.id} data-profile-status={p.status}>
      <span className="sas-psrow__text">
        <strong>{p.title}</strong>
        <span className="sas-psrow__pills">
          <span className="sas-pill" data-profile-readiness={p.readiness}>{t(`practice.setup.readiness.${p.readiness}`)}</span>
          <span className="sas-pill" data-profile-outcome={p.goodOutcome}>{t(`practice.setup.outcome.${p.goodOutcome}`)}</span>
          <span className="sas-pill" data-profile-language={p.language ?? ""}>{p.language ? t("practice.setup.only_language", { language: languageName(p.language) }) : t("practice.setup.any_language")}</span>
          <span className={`sas-pill${p.status === "active" ? " sas-pill--success" : ""}`}>{t(`practice.setup.status.${p.status}`)}</span>
        </span>
        <span className="sas-small">{t(`practice.setup.origin.${p.origin}`)}</span>
      </span>
      <span className="sas-psrow__actions">
        {p.status === "active" ? <a className={buttonClass("secondary", "sm")} href={`${base}?panel=edit&profile=${p.id}`} data-profile-edit={p.id}>{t("practice.setup.edit")}</a> : null}
        <form action={setProfileStatusAction}>
          <input type="hidden" name="slug" value={account.slug} />
          <input type="hidden" name="profileId" value={p.id} />
          <input type="hidden" name="status" value={p.status === "active" ? "archived" : "active"} />
          <button type="submit" className={buttonClass("ghost", "sm")} data-profile-status-button={p.status === "active" ? "archive" : "restore"}>
            {t(p.status === "active" ? "practice.setup.archive" : "practice.setup.restore")}
          </button>
        </form>
      </span>
    </li>
  );

  const objectionRow = (r: CatalogueRow) => {
    const name = objectionLabel({ play: platformKeyOf(r.entry.key), says: r.entry.says });
    const anchor = objectionAnchor(r.entry.key);
    const mine = entry === r.entry.key;
    return (
      <li key={r.entry.key} id={anchor} className={`sas-psrow sas-psrow--obj${r.enabled ? "" : " sas-psrow--off"}`} data-objection-row={r.entry.key} data-objection-on={r.enabled ? "on" : "off"}>
        <span className="sas-psrow__text"><strong>{name}</strong></span>
        <ObjectionNoteForm
          slug={account.slug} entryKey={r.entry.key} name={name} on={r.enabled} behind={r.behind ?? ""}
          // The reason that applies today without a note: the reasons a session draws from.
          placeholder={r.entry.behind.join(" / ")} max={NOTE_BEHIND_MAX} inputId={`${anchor}-note`}
        />
        {mine && err ? <span className="sas-error" role="alert" data-objection-error={errorKey}>{t(err, { max: NOTE_BEHIND_MAX })}</span> : null}
        {mine && !err && one(sp.noted) ? <span className="sas-small" role="status" data-objection-saved="">{t("practice.setup.note_saved")}</span> : null}
      </li>
    );
  };

  return (
    <main className="sas-shell__content" data-practice-view="setup">
      <header className="sas-page-head">
        <h1 className="sas-title">{t("practice.setup.title")}</h1>
        <div className="sas-page-head__actions">
          <a className={buttonClass("secondary")} href={`/app/${account.slug}/practice`}><Icon name="chevron-left" />{t("practice.setup.back")}</a>
          <a className={buttonClass("primary")} href={`${base}?panel=new`} data-profile-add=""><Icon name="plus" />{t("practice.setup.add")}</a>
        </div>
      </header>
      <p className="sas-small" style={{ margin: 0 }}>{t("practice.setup.intro")}</p>
      {err && !entry ? <div className="sas-alert sas-alert--warning" role="alert" data-setup-error={errorKey}><Icon name="alert-triangle" /><span>{t(err, { max: NOTE_BEHIND_MAX })}</span></div> : null}
      {saved && !formOpen ? <div className="sas-alert sas-alert--success" role="status" data-profile-saved=""><Icon name="check-circle" /><span>{t("practice.setup.saved")}</span></div> : null}

      <section className="sas-panel" aria-labelledby="setup-profiles-h" data-setup-profiles="">
        <div className="sas-panel__head"><h2 id="setup-profiles-h" className="sas-heading">{t("practice.setup.profiles")}</h2></div>
        <p className="sas-panel__body sas-small" style={{ margin: 0, paddingBlockEnd: 0 }}>{t("practice.setup.profiles_intro")}</p>
        {active.length === 0 ? <p className="sas-panel__body sas-small" style={{ margin: 0 }} data-profiles-empty="">{t("practice.setup.empty")}</p> : <ul className="sas-psrows">{active.map(profileRow)}</ul>}
        {archived.length ? (
          <>
            <div className="sas-panel__head" style={{ borderBlockStart: "1px solid var(--line)" }}><h3 className="sas-heading">{t("practice.setup.archived_list")}</h3></div>
            <ul className="sas-psrows" data-profiles-archived="">{archived.map(profileRow)}</ul>
          </>
        ) : null}
      </section>

      <section className="sas-panel" aria-labelledby="setup-objections-h" data-setup-objections="">
        <div className="sas-panel__head"><h2 id="setup-objections-h" className="sas-heading">{t("practice.setup.objections")}</h2></div>
        <div className="sas-panel__body sas-stack-2" style={{ paddingBlockEnd: 0 }}>
          <p className="sas-small" style={{ margin: 0 }}>{t("practice.setup.objections_intro")}</p>
          <span className="sas-hint" id="practice-note-hint">{t("practice.setup.note_hint")}</span>
        </div>
        {yours.length ? (
          <>
            <div className="sas-panel__head"><h3 className="sas-group-label" style={{ margin: 0, padding: 0 }}>{t("practice.setup.objections.yours")}</h3></div>
            <ul className="sas-psrows" data-objections-yours="">{yours.map(objectionRow)}</ul>
          </>
        ) : null}
        <div className="sas-panel__head" style={{ borderBlockStart: "1px solid var(--line)" }}><h3 className="sas-group-label" style={{ margin: 0, padding: 0 }}>{t("practice.setup.objections.common")}</h3></div>
        <ul className="sas-psrows" data-objections-common="">{common.map(objectionRow)}</ul>
      </section>

      {formOpen ? (
        <SidePanel
          id="practice-profile"
          wide
          title={editing ? t("practice.setup.edit_title", { title: editing.title }) : t("practice.setup.add")}
          closeHref={base}
          footer={
            <>
              <button type="submit" form="profile-form" className={buttonClass("primary")}>{t("practice.setup.save")}</button>
              <a className={buttonClass("ghost")} href={base}>{t("practice.setup.cancel")}</a>
            </>
          }
        >
          <ProfileForm
            slug={account.slug}
            d={editing ? defaultsOf(editing) : EMPTY}
            questions={questions.map((q) => ({ key: q.key, label: q.label.trim(), hint: q.hint?.trim() ?? "" }))}
            languages={account.languages.map((code) => ({ code, name: languageName(code) }))}
            limits={PROFILE_LIMITS}
          />
        </SidePanel>
      ) : null}
    </main>
  );
}
