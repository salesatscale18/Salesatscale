import { notFound } from "next/navigation";
import { and, eq } from "drizzle-orm";
import { Fragment } from "react";
import { Button, buttonClass } from "@/components/sas/primitives";
import { Icon } from "@/components/sas/icon";
import { ChatMessage, ChatThread } from "@/components/sas/chat";
import { appDb, requireAccount } from "@/lib/auth/account";
import { llmConfigured } from "@/lib/agent/llm";
import { listVersions } from "@/lib/agent/service";
import { languageName } from "@/lib/agent/core/names";
import { formatLocalDateTime, timeAgo, zoneTitle } from "@/lib/format";
import { readViewerZone } from "@/lib/viewer-zone-server";
import { dir, isLocale, t, type MessageKey } from "@/lib/i18n";
import { isUuid } from "@/lib/security/ids";
import { maySeePracticeSession, practiceAccess, seesAllPracticeSessions } from "@/lib/practice/access";
import { BuyerAvatar, DifficultyPill } from "@/components/sas/practice/buyer-avatar";
import { BriefParts } from "@/components/sas/practice/voice-stage";
import { listPracticeSessions, loadPracticeSession, practiceHistory, practiceLines, type PracticeLineRow } from "@/lib/practice/service";
import { isRecipe, type PracticePersona } from "@/lib/practice/types";
import { practiceCoverage } from "@/lib/practice/autopilot";
import { applyObjectionNotes, objectionCatalogue, platformKeyOf } from "@/lib/practice/objections";
import { listProfiles, objectionNotes } from "@/lib/practice/profiles";
import { GENERIC_PROFILE_ID, GENERIC_PROFILE_TITLE } from "@/lib/practice/recipe";
import { objectionLabel } from "@/lib/practice/labels";
import { sessionBuyer } from "@/lib/practice/view";
import type { PracticeSession } from "@/db/schema";
import { maxCallSeconds, voiceMode } from "@/lib/voice/settings";
import { resolveRecordingSettings } from "@/lib/voice/recording-settings";
import { deploymentCallLimitSec } from "@/lib/voice/socket-limits";
import { agentVersions } from "@/db/schema";
import { practiseAgainAction } from "./actions";
import { PracticeCoverageStrip, PracticeStartForm } from "./start-view";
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
 * Start view: the start form (start-view.tsx: one button, the Customise panel's four parts on Autopilot), "Your
 * practice" (the coverage strip) and past sessions. Session view (?s=): the call or the thread, the composer while
 * open, End and get scorecard, then the scorecard (scorecard-view.tsx). No model call happens without a click.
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
      <div className="sas-page-head__actions">
        {found ? <a className={buttonClass("secondary")} href={base}><Icon name="chevron-left" />{t("practice.back")}</a> : null}
        <a className={buttonClass("ghost")} href={`${base}/setup`} data-practice-setup-head=""><Icon name="sliders" />{t("practice.setup.title")}</a>
      </div>
    </header>
  );

  if (!found) {
    const [sessions, history, profiles, notes] = await Promise.all([
      listPracticeSessions(appDb, account.id, 50, seesAllPracticeSessions(user) ? {} : { userId: user.id }),
      // The coverage strip is the viewer's own practice (a super admin too).
      practiceHistory(appDb, account.id, user.id),
      listProfiles(appDb, account.id, { status: "active" }),
      objectionNotes(appDb, account.id),
    ]);
    const draft = versions.find((v) => v.status === "draft");
    const catalogue = applyObjectionNotes(objectionCatalogue((draft ?? versions[0])?.playbook), notes);
    const labels = new Map(catalogue.map((e) => [e.key, objectionLabel({ play: platformKeyOf(e.key), says: e.says })]));
    // Customers practised: listed only when the company has profiles of its own (then with the generic one).
    const customers = profiles.length ? [...profiles.map((p) => ({ id: p.id, title: p.title })), { id: GENERIC_PROFILE_ID, title: GENERIC_PROFILE_TITLE }] : [];
    const now = new Date();
    return (
      <main className="sas-shell__content" data-practice-view="start">
        {head}
        {banners}
        <section className="sas-panel" aria-labelledby="practice-new-h">
          <PracticeStartForm
            slug={account.slug} languages={account.languages} versions={versions} voiceOn={voiceOn} recorded={recorded}
            profiles={profiles.map((p) => ({ id: p.id, title: p.title, language: p.language }))} notes={notes}
          />
        </section>
        <PracticeCoverageStrip coverage={practiceCoverage(history, catalogue.map((e) => e.key), customers)} labels={labels} />
        <section className="sas-panel" aria-labelledby="practice-hist-h" data-practice-history="">
          <div className="sas-panel__head"><h2 id="practice-hist-h" className="sas-heading">{t("practice.history")}</h2></div>
          {sessions.length === 0 ? (
            <p className="sas-panel__body sas-small" style={{ margin: 0 }}>{t("practice.history.empty")}</p>
          ) : (
            <ul className="sas-list">
              {sessions.map((s) => {
                const b = sessionBuyer(s.persona, s.personaId, { revealed: s.status === "scored" });
                return (
                  <li key={s.id}>
                    <a className="sas-list__row" href={`${base}?s=${s.id}`} data-practice-row={s.id}>
                      <span className="sas-list__main">
                        <span className="sas-pwho" data-practice-buyer={b.personaId}>
                          <BuyerAvatar personaId={b.personaId} size={28} neutral={b.neutral} />
                          <strong>{b.name}</strong>
                          <span className="sas-pwho__type">{b.type || t("practice.hidden_type")}</span>
                        </span>
                        <span className="sas-small">
                          {t("practice.history.row", { mode: t(`practice.mode.${s.mode === "voice" ? "voice" : "chat"}`), status: t(`practice.status.${s.status}`), messages: s.messages })} · {languageName(s.language)}
                        </span>
                      </span>
                      {s.scorecard?.overall !== undefined && s.scorecard?.overall !== null ? <span className="sas-pill sas-pill--success sas-num" data-practice-score="">{t("practice.history.score", { score: s.scorecard.overall })}</span> : null}
                      <time className="sas-small" dateTime={s.createdAt.toISOString()} title={`${formatLocalDateTime(s.createdAt, tz)} · ${zoneTitle(s.createdAt, tz)}`}>{timeAgo(s.createdAt, now, tz)}</time>
                    </a>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </main>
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
          <BuyerAvatar personaId={buyer.personaId} size={48} neutral={buyer.neutral} />
          <div className="sas-phead__text">
            <h2 id="practice-chat-h" className="sas-heading">{buyer.type ? t("practice.buyer.name_type", { name: buyer.name, type: buyer.type }) : buyer.name}</h2>
            <div className="sas-phead__meta">
              <DifficultyPill difficulty={buyer.difficulty} label={t(`practice.difficulty.${buyer.difficulty}`)} />
              {buyer.level ? <span className="sas-pill" data-practice-level={buyer.level}>{t(`practice.level.${buyer.level}`)}</span> : null}
              <span className={`sas-pill ${statusTone[session.status]}`} data-practice-status-pill="">{t(`practice.status.${session.status}`)}</span>
              <span className="sas-small">
                {languageName(session.language)}{version ? ` · ${t("lab.version", { version: version.version })}` : ""} · <time dateTime={session.createdAt.toISOString()} title={zoneTitle(session.createdAt, tz)}>{formatLocalDateTime(session.createdAt, tz)}</time>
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
