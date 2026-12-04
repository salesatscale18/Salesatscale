import { notFound } from "next/navigation";
import { and, eq } from "drizzle-orm";
import { Fragment } from "react";
import { Button, buttonClass } from "@/components/sas/primitives";
import { Icon } from "@/components/sas/icon";
import { ChatMessage, ChatThread } from "@/components/sas/chat";
import { appDb, requireAccount } from "@/lib/auth/account";
import { llmConfigured } from "@/lib/agent/llm";
import { listVersions } from "@/lib/agent/service";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { languageName } from "@/lib/agent/core/names";
import { formatDayMonthIn, formatLocalDateTime, zoneTitle } from "@/lib/format";
import { versionLabel, versionOptionLabel } from "@/lib/agent/version-label";
import { readViewerZone } from "@/lib/viewer-zone-server";
import { dir, isLocale, t, type MessageKey } from "@/lib/i18n";
import { isUuid } from "@/lib/security/ids";
import { maySeePracticeSession, practiceAccess, seesAllPracticeSessions } from "@/lib/practice/access";
import { CharacterFace, DifficultyPill, GENDER_MARK_PLACEMENT, NameMark } from "@/components/sas/practice/buyer-avatar";
import { BriefParts } from "@/components/sas/practice/voice-stage";
import { loadPracticeSession, practiceHistory, practiceLines, type PracticeLineRow } from "@/lib/practice/service";
import { isRecipe, type PracticePersona } from "@/lib/practice/types";
import { autopilotPreview, filterSessions, parseSessionFilters, practiceProgress, previewSeed, sessionSeconds, shownCount } from "@/lib/practice/progress";
import { progressSessions, progressTimes } from "@/lib/practice/progress-data";
import { applyObjectionNotes, objectionCatalogue, platformKeyOf } from "@/lib/practice/objections";
import { listProfiles, objectionNotes, profileFitsLanguage, profileInput } from "@/lib/practice/profiles";
import { objectionLabel } from "@/lib/practice/labels";
import { sessionBuyer } from "@/lib/practice/view";
import type { PracticeSession } from "@/db/schema";
import { maxCallSeconds, voiceMode } from "@/lib/voice/settings";
import { resolveRecordingSettings } from "@/lib/voice/recording-settings";
import { deploymentCallLimitSec } from "@/lib/voice/socket-limits";
import { agentVersions } from "@/db/schema";
import { practiseAgainAction } from "./actions";
import { PracticeStartForm } from "./start-view";
import { PracticeTabs, practiceTabHref, practiceTabOf, type PracticeTab } from "./tabs";
import { PracticeProgress } from "./progress-view";
import { PracticeSessions } from "./sessions-view";
import { Scorecard } from "./scorecard-view";
import { PracticeComposer, PracticeRetry, PracticeScoreButton } from "./composer";
import { PracticeCall } from "./call";

// The judge's call can take a while.
export const maxDuration = 300;

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

const ERRORS: Record<string, { key: MessageKey; tone: "danger" | "warning" }> = {
  no_key: { key: "practice.err.no_key", tone: "warning" },
  model: { key: "practice.err.model", tone: "danger" },
  rate_limited: { key: "practice.err.rate_limited", tone: "danger" },
  spend_cap: { key: "practice.err.spend_cap", tone: "danger" },
  budget: { key: "practice.err.budget", tone: "danger" },
  too_short: { key: "practice.err.too_short", tone: "warning" },
  score_failed: { key: "practice.err.score_failed", tone: "danger" },
  not_open: { key: "practice.err.not_open", tone: "warning" },
  start: { key: "practice.err.start", tone: "danger" },
  profile: { key: "practice.err.profile", tone: "warning" },
  in_call: { key: "practice.err.in_call", tone: "warning" },
  voice_off: { key: "practice.voice.off", tone: "warning" },
};

const statusTone: Record<PracticeSession["status"], string> = { open: "sas-pill--agent", ended: "", scoring: "sas-pill--agent", scored: "sas-pill--success", score_failed: "sas-pill--danger" };

/**
 * Simulation room (lib/practice): a person practises selling to an AI buyer built from this account's playbook,
 * then gets a scorecard. Every member of the account while the company has the room on (Settings › Simulation
 * room; lib/practice/access.ts): checked here on the server (notFound otherwise) and again in every action. Each person
 * sees only their own sessions; a super admin sees all of the account's.
 * Three tabs (`?tab=`, tabs.tsx; owner, 1 Dec 2026): "Simulation room" (the start form, start-view.tsx), "Your
 * practice" (progress-view.tsx: figures, the score chart, what Autopilot picks next, the breakdowns; the viewer's own
 * sessions only, a super admin's too) and "Past sessions" (sessions-view.tsx: filters and paging as GET parameters).
 * Session view (?s=, not a tab; its back link returns to `from`, else Past sessions): the call or the thread, the
 * composer while open, End and get scorecard, then the scorecard (scorecard-view.tsx). No model call happens without
 * a click.
 */
export default async function PracticePage({ params, searchParams }: { params: Promise<{ account: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { account: slug } = await params;
  const sp = await searchParams;
  const { account, user } = await requireAccount(slug);
  // The company's switch (Settings › Simulation room): off, nobody may use the room (super admins too).
  if (practiceAccess(account) !== "ok") notFound();
  const tz = (await readViewerZone()) ?? account.timezone;
  const base = `/app/${account.slug}/practice`;
  const sessionId = one(sp.s);
  const tab = practiceTabOf(one(sp.tab));
  // The session view's back link: the tab the person came from (`from`), else Past sessions.
  const from = one(sp.from);
  const backTab: PracticeTab = from === "room" || from === "progress" ? from : "sessions";
  const [versions, loaded] = await Promise.all([
    listVersions(appDb, account.id),
    isUuid(sessionId) ? loadPracticeSession(appDb, account.id, sessionId) : Promise.resolve(null),
  ]);
  // Only the person's own session (a super admin: any of the account's); anyone else's is not shown.
  const found = loaded && maySeePracticeSession(user, loaded.session) ? loaded : null;
  const err = ERRORS[one(sp.error)];
  // Voice practice (phase 2): calls on (VOICE_REALTIME), and whether this account records calls (no spoken notice on a
  // practice call: the page says it).
  const voiceOn = voiceMode() !== "off";
  const recorded = resolveRecordingSettings(account.voiceSettings).recordCalls;
  const banners = (
    <>
      {!llmConfigured() && one(sp.error) !== "no_key" ? <div className="sas-alert sas-alert--warning" role="alert"><Icon name="alert-triangle" /><span>{t("practice.err.no_key")}</span></div> : null}
      {err ? <div className={`sas-alert sas-alert--${err.tone}`} role="alert" data-practice-error={one(sp.error)}><Icon name="alert-triangle" /><span>{t(err.key)}</span></div> : null}
    </>
  );
  const head = (
    <header className="sas-page-head">
      <h1 className="sas-title">{t("practice.title")}</h1>
      {found ? <div className="sas-page-head__actions"><a className={buttonClass("secondary")} href={practiceTabHref(base, backTab)} data-practice-back={backTab}><Icon name="chevron-left" />{t(`practice.back_to.${backTab}`)}</a></div> : null}
    </header>
  );

  if (!found) {
    const draft = versions.find((v) => v.status === "draft");
    // The account's active company profiles (P2) and its objection notes: the catalogue as sessions draw from it.
    const [profiles, notes] = await Promise.all([listProfiles(appDb, account.id, { status: "active" }), objectionNotes(appDb, account.id)]);
    const catalogue = applyObjectionNotes(objectionCatalogue((draft ?? versions[0])?.playbook), notes);
    const catalogueName = new Map(catalogue.map((e) => [e.key, objectionLabel({ play: platformKeyOf(e.key), says: e.says })]));
    // Past sessions: the person's own (a super admin: all of the account's, as before); the tab row shows the count.
    const listed = await progressSessions(appDb, account.id, seesAllPracticeSessions(user) ? null : user.id);
    const shell = (body: React.ReactNode) => (
      <main className="sas-shell__content" data-practice-view="start" data-practice-tab-view={tab}>
        <header className="sas-page-head sas-ptabs-head">
          <div className="sas-ptabs-head__top">
            <h1 className="sas-title">{t("practice.title")}</h1>
            <div className="sas-page-head__actions">
              <a className={buttonClass("ghost")} href={`${base}/setup`} data-practice-setup-head=""><Icon name="sliders" />{t("practice.setup.title")}</a>
            </div>
          </div>
          <PracticeTabs base={base} active={tab} sessions={listed.length} />
        </header>
        {banners}
        {body}
      </main>
    );
    if (tab === "progress") {
      // Your practice: the viewer's own sessions and scorecards only (a super admin too).
      const own = seesAllPracticeSessions(user) ? listed.filter((s) => s.userId === user.id) : listed;
      const [history, times] = await Promise.all([practiceHistory(appDb, account.id, user.id), progressTimes(appDb, account.id, own)]);
      const keys = catalogue.map((e) => e.key);
      // The preview's version and language: the start form's defaults (the draft, else the newest; the first language).
      const language = account.languages[0] ?? "en";
      const progress = practiceProgress({ sessions: own, history, times, catalogueKeys: keys, now: new Date(), tz, profiles });
      // The preview draws as a session in that language does: its active company profiles and the objection notes.
      const preview = autopilotPreview(history, {
        account, playbook: (draft ?? versions[0])?.playbook ?? defaultPlaybook(account.tradeName, 500), catalog: null, language,
        profiles: profiles.filter((p) => profileFitsLanguage(p, language)).map(profileInput), notes,
      }, previewSeed(user.id, history));
      // A key met in an older session that the current catalogue lacks: the text it was raised with.
      const said = new Map(own.flatMap((s) => (isRecipe(s.persona) ? s.persona.objections.pool : []).map((e) => [e.key, objectionLabel({ play: platformKeyOf(e.key), says: e.says })] as const)));
      const objectionName = (key: string) => catalogueName.get(key) ?? said.get(key) ?? key;
      return shell(
        <PracticeProgress p={progress} preview={preview} customers={profiles.length > 0} slug={account.slug} voiceOn={voiceOn} language={language} versionId={draft?.id ?? ""} tz={tz} objectionName={objectionName} />,
      );
    }
    if (tab === "sessions") {
      const filters = parseSessionFilters({ character: one(sp.character), mode: one(sp.mode), status: one(sp.status) });
      const rows = filterSessions(listed, filters);
      const shown = shownCount(one(sp.show));
      const times = await progressTimes(appDb, account.id, rows.slice(0, shown));
      const withLength = rows.map((s) => ({ ...s, seconds: sessionSeconds(s, times).sec }));
      const objectionName = (o: { key: string; says: string }) => catalogueName.get(o.key) ?? (o.says ? objectionLabel({ play: platformKeyOf(o.key), says: o.says }) : o.key);
      return shell(<PracticeSessions base={base} rows={withLength} total={listed.length} filters={filters} shown={shown} tz={tz} objectionName={objectionName} />);
    }
    return shell(
      <section className="sas-panel" aria-labelledby="practice-new-h">
        <PracticeStartForm
          slug={account.slug} languages={account.languages} versions={versions.map((v) => ({ ...v, label: versionOptionLabel(v, (d) => formatDayMonthIn(d, tz)) }))} voiceOn={voiceOn} recorded={recorded}
          profiles={profiles.map((p) => ({ id: p.id, title: p.title, language: p.language }))} notes={notes}
        />
      </section>,
    );
  }

  const { session, conversation } = found;
  const lines = await practiceLines(appDb, account.id, conversation.id);
  const version = versions.find((v) => v.id === conversation.agentVersionId);
  const locale = isLocale(session.language) ? session.language : "en";
  // The person's lines are numbered (the scorecard's moments point to them).
  let n = 0;
  const numbered: { line: PracticeLineRow; n: number | null }[] = lines.map((line) => ({ line, n: line.actor === "human" ? ++n : null }));
  const talk = lines.filter((l) => l.actor === "human" || l.actor === "buyer");
  const unanswered = session.status === "open" && talk.at(-1)?.actor === "human" && lines.at(-1)?.actor === "system";
  const open = session.status === "open";
  const voice = session.mode === "voice";
  // A hidden character or objections stay hidden while the session is open; once it ended the scorecard reveals them.
  const buyer = sessionBuyer(session.persona, session.personaId, { revealed: session.status === "scored" });
  const recipe = isRecipe(session.persona) ? session.persona : null;
  // The call's limit as the relay will report it (the session's version's voice settings).
  const maxSec = voice && open && voiceOn
    ? maxCallSeconds({ settings: (await appDb.select({ v: agentVersions.voiceSettings }).from(agentVersions).where(and(eq(agentVersions.id, conversation.agentVersionId), eq(agentVersions.accountId, account.id))))[0]?.v ?? null, deadlineSec: deploymentCallLimitSec() })
    : null;
  return (
    <main className="sas-shell__content" data-practice-view="session" data-practice-status={session.status}>
      {head}
      {banners}
      {voice && open ? (
        voiceOn ? (
          <div className="sas-stack-2" data-practice-voice="">
            <PracticeCall
              slug={account.slug} sessionId={session.id} buyer={buyer} usageHref={`/app/${account.slug}/settings`} maxSec={maxSec} recorded={recorded}
              afterCall={<PracticeScoreButton slug={account.slug} sessionId={session.id} retry={false} />}
            />
            <span className="sas-small">{t("practice.voice.lines_hint")}</span>
          </div>
        ) : (
          <section className="sas-panel" aria-labelledby="practice-call-h" data-practice-voice="">
            <div className="sas-panel__body sas-stack-2">
              <h2 id="practice-call-h" className="sas-heading">{t("practice.voice.heading")}</h2>
              <span className="sas-small" role="status" data-practice-voice-off="">{t("practice.voice.off")}</span>
            </div>
          </section>
        )
      ) : null}
      <section className={`sas-panel sas-pthread sas-buyer--${buyer.personaId}`} aria-labelledby="practice-chat-h" style={{ overflow: "clip" }}>
        <div className="sas-panel__body sas-phead" data-practice-head="">
          <CharacterFace personaId={buyer.personaId} size={48} neutral={buyer.neutral} />
          <div className="sas-phead__text">
            <h2 id="practice-chat-h" className="sas-heading">
              {GENDER_MARK_PLACEMENT === "name"
                ? <>{buyer.name}<NameMark personaId={buyer.personaId} />{buyer.type ? ` · ${buyer.type}` : ""}</>
                : buyer.type ? t("practice.buyer.name_type", { name: buyer.name, type: buyer.type }) : buyer.name}
            </h2>
            <div className="sas-phead__meta">
              <DifficultyPill difficulty={buyer.difficulty} label={t(`practice.difficulty.${buyer.difficulty}`)} />
              {buyer.level ? <span className="sas-pill" data-practice-level={buyer.level}>{t(`practice.level.${buyer.level}`)}</span> : null}
              <span className={`sas-pill ${statusTone[session.status]}`} data-practice-status-pill="">{t(`practice.status.${session.status}`)}</span>
              <span className="sas-small">
                {languageName(session.language)}{version ? ` · ${versionLabel(version, (d) => formatDayMonthIn(d, tz))}` : ""} · <time dateTime={session.createdAt.toISOString()} title={zoneTitle(session.createdAt, tz)}>{formatLocalDateTime(session.createdAt, tz)}</time>
              </span>
            </div>
            {/* A chat session's brief (a call shows it beside the stage): the customer and the chosen objections, or "Read the buyer". */}
            {recipe && !voice && open ? <div className="sas-phead__brief" data-practice-brief="">
              <p className="sas-small">{buyer.topic ? t("practice.brief.topic", { name: buyer.name, topic: buyer.topic }) : t("practice.brief.no_topic", { name: buyer.name })}</p>
              <BriefParts buyer={buyer} />
            </div> : null}
          </div>
        </div>
        <ChatThread label={t("practice.thread", { persona: buyer.name })}>
          {talk.length === 0 ? <p className="sas-small" style={{ margin: 0 }}>{t(voice ? "practice.voice.empty" : "practice.empty")}</p> : null}
          {numbered.map(({ line: m, n: k }) => {
            const actor = m.actor === "human" ? "human" : m.actor === "buyer" ? "buyer" : "system";
            const who = actor === "human" ? t("practice.who.you_n", { n: k ?? 0 }) : actor === "buyer" ? buyer.name : t("practice.who.system");
            return (
              <Fragment key={m.id}>
                {k ? <span id={`msg-${k}`} /> : null}
                <ChatMessage actor={actor} who={who} time={formatLocalDateTime(m.createdAt, tz)} timeTitle={zoneTitle(m.createdAt, tz)} locale={actor === "system" ? "en" : locale}>
                  <div dir="auto" data-practice-line={actor}>{m.body}</div>
                </ChatMessage>
              </Fragment>
            );
          })}
          <span id="end" />
        </ChatThread>
        {open ? (
          <>
            {/* A voice session is spoken only: no composer (the AI buyer answers on the call). */}
            {unanswered && !voice ? <div style={{ padding: "0 16px 16px" }}><PracticeRetry slug={account.slug} sessionId={session.id} /></div> : null}
            {voice ? null : <PracticeComposer slug={account.slug} sessionId={session.id} dir={dir(locale)} />}
            <div className="sas-stack-2" style={{ padding: 16, borderBlockStart: "1px solid var(--line)" }}>
              <PracticeScoreButton slug={account.slug} sessionId={session.id} retry={false} />
              <span className="sas-small">{t(voice ? "practice.end_hint_voice" : "practice.end_hint")}</span>
            </div>
          </>
        ) : (
          <div className="sas-stack-2" style={{ padding: 16, borderBlockStart: "1px solid var(--line)" }}>
            {session.status === "scoring" ? (
              // The judge's call is running (another click or tab): a short state, no second button.
              <span className="sas-small" role="status" data-practice-scoring="">{t("practice.scoring_state")}</span>
            ) : (
              <>
                <span className="sas-small" role="status">{t("practice.closed")}</span>
                {session.status !== "scored" ? <PracticeScoreButton slug={account.slug} sessionId={session.id} retry /> : null}
              </>
            )}
          </div>
        )}
      </section>
      {session.status === "scored" && session.scorecard ? <Scorecard card={session.scorecard} questionsTotal={recipe ? recipe.profile.facts.length : (session.persona as PracticePersona).facts.length} locale={locale} buyer={buyer} recipe={recipe} /> : null}
      {!open ? (
        <form action={practiseAgainAction} data-practice-again="">
          <input type="hidden" name="slug" value={account.slug} />
          <input type="hidden" name="sessionId" value={session.id} />
          <Button type="submit" variant="primary"><Icon name="rotate-ccw" />{t("practice.again")}</Button>
        </form>
      ) : null}
    </main>
  );
}
