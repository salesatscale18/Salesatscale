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
import { personaName, personaTemplate } from "@/lib/practice/personas";
import { lookId, personaLookKey } from "@/lib/practice/buyer-look";
import { availableBuyers, companyPersonaId } from "@/lib/practice/company-buyers";
import { BuyerAvatar, DifficultyPill } from "@/components/sas/practice/buyer-avatar";
import { listPracticeSessions, loadPracticeSession, practiceLines, type PracticeLineRow } from "@/lib/practice/service";
import { CRITERION_IDS, type PracticePersona, type PracticeScorecard } from "@/lib/practice/types";
import type { PracticeSession } from "@/db/schema";
import { maxCallSeconds, voiceMode } from "@/lib/voice/settings";
import { resolveRecordingSettings } from "@/lib/voice/recording-settings";
import { deploymentCallLimitSec } from "@/lib/voice/socket-limits";
import { agentVersions } from "@/db/schema";
import { practiseAgainAction, startPracticeAction } from "./actions";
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
  buyer_language: { key: "practice.err.buyer_language", tone: "warning" },
  in_call: { key: "practice.err.in_call", tone: "warning" },
  voice_off: { key: "practice.voice.off", tone: "warning" },
};

const statusTone: Record<PracticeSession["status"], string> = { open: "sas-pill--agent", ended: "", scoring: "sas-pill--agent", scored: "sas-pill--success", score_failed: "sas-pill--danger" };

/**
 * Simulation room (lib/practice): a person practises selling to an AI buyer built from this account's playbook,
 * then gets a scorecard. Every member of the account while the company has the room on (Settings › Simulation
 * room; lib/practice/access.ts): checked here on the server (notFound otherwise) and again in every action. Each person
 * sees only their own sessions; a super admin sees all of the account's.
 * Start view: intro, the start form and past sessions. Session view (?s=): the thread, the composer
 * while open, End and get scorecard, then the scorecard. No model call happens without a click.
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
      {found ? <div className="sas-page-head__actions"><a className={buttonClass("secondary")} href={base}><Icon name="chevron-left" />{t("practice.back")}</a></div> : null}
    </header>
  );

  if (!found) {
    const sessions = await listPracticeSessions(appDb, account.id, 50, seesAllPracticeSessions(user) ? {} : { userId: user.id });
    const pickable = await availableBuyers(appDb, account.id);
    const draft = versions.find((v) => v.status === "draft");
    const now = new Date();
    return (
      <main className="sas-shell__content" data-practice-view="start">
        {head}
        {banners}
        <section className="sas-panel" aria-labelledby="practice-new-h">
          <form action={startPracticeAction} className="sas-panel__body sas-stack-4" data-practice-start="">
            <h2 id="practice-new-h" className="sas-heading">{t("practice.new")}</h2>
            <p className="sas-small" style={{ margin: 0 }}>{t("practice.intro")} {t("practice.cost_note")}</p>
            {voiceOn ? <p className="sas-small" style={{ margin: 0 }} data-practice-voice-intro="">{t("practice.voice_intro")} {t("practice.cost_note_voice")}{recorded ? ` ${t("practice.recorded")}` : ""}</p> : null}
            <input type="hidden" name="slug" value={account.slug} />
            {/* The buyer cards: real radio inputs (keyboard: Tab, then the arrow keys); the whole card is the label. */}
            {/* Company buyers first ("Your buyers"), then the platform buyers the company has on (lib/practice/company-buyers.ts). */}
            <fieldset className="sas-pcards" data-practice-buyers="">
              <legend className="sas-input-label">{t("practice.persona")}</legend>
              {pickable.company.length ? <h3 className="sas-group-label sas-pcards__group" data-practice-group="company">{t("practice.buyers.yours")}</h3> : null}
              {pickable.company.map((b, i) => (
                <label key={b.id} className={`sas-pcard sas-buyer--${lookId(b.look)}`} data-persona={companyPersonaId(b.id)}>
                  <input type="radio" className="sas-sr" name="persona" value={companyPersonaId(b.id)} defaultChecked={i === 0} required />
                  <span className="sas-pcard__top">
                    <BuyerAvatar personaId={lookId(b.look)} size={64} />
                    <DifficultyPill difficulty={b.difficulty} label={t(`practice.difficulty.${b.difficulty}`)} />
                  </span>
                  <span className="sas-pcard__names">
                    <span className="sas-pcard__name">{b.name}</span>
                    <span className="sas-pcard__type">{b.title}</span>
                  </span>
                  <span className="sas-pcard__text">{b.description}{b.language ? ` ${t("practice.buyers.only_language", { language: languageName(b.language) })}` : ""}</span>
                </label>
              ))}
              {pickable.company.length && pickable.platform.length ? <h3 className="sas-group-label sas-pcards__group" data-practice-group="platform">{t("practice.buyers.platform")}</h3> : null}
              {pickable.platform.map((p, i) => (
                <label key={p.id} className={`sas-pcard sas-buyer--${p.id}`} data-persona={p.id}>
                  <input type="radio" className="sas-sr" name="persona" value={p.id} defaultChecked={i === 0 && !pickable.company.length} required />
                  <span className="sas-pcard__top">
                    <BuyerAvatar personaId={p.id} size={64} />
                    <DifficultyPill difficulty={p.difficulty} label={t(`practice.difficulty.${p.difficulty}`)} />
                  </span>
                  <span className="sas-pcard__names">
                    <span className="sas-pcard__name">{p.name}</span>
                    <span className="sas-pcard__type">{p.title}</span>
                  </span>
                  <span className="sas-pcard__text">{p.description}</span>
                </label>
              ))}
            </fieldset>
            <a className="sas-small" href={`${base}/buyers`} data-practice-buyers-link="">{t("practice.buyers.manage")}</a>
            <div style={{ display: "flex", gap: 12, alignItems: "flex-end", flexWrap: "wrap" }}>
              <div className="sas-input-group">
                <label className="sas-input-label" htmlFor="practice-lang">{t("practice.language")}</label>
                <select className="sas-select" id="practice-lang" name="language" defaultValue={account.languages[0]}>
                  {account.languages.map((l) => <option key={l} value={l}>{languageName(l)}</option>)}
                </select>
              </div>
              <div className="sas-input-group">
                <label className="sas-input-label" htmlFor="practice-ver">{t("practice.version")}</label>
                <select className="sas-select" id="practice-ver" name="versionId" defaultValue={draft?.id ?? ""}>
                  {draft ? null : <option value="">{t("lab.new_draft")}</option>}
                  {versions.map((v) => <option key={v.id} value={v.id}>{`${t("lab.version", { version: v.version })} · ${t(`status.agent_version.${v.status}` as MessageKey)}`}</option>)}
                </select>
              </div>
              <div className="sas-input-group">
                <label className="sas-input-label" htmlFor="practice-mode">{t("practice.mode")}</label>
                {/* Voice (phase 2): a call on the voice relay. The default and listed first while calls are on (owner, 30 Nov
                    2026); off on this deployment: chat is selected and voice is shown disabled. */}
                {voiceOn ? (
                  <select className="sas-select" id="practice-mode" name="mode" defaultValue="voice">
                    <option value="voice">{t("practice.mode.voice")}</option>
                    <option value="chat">{t("practice.mode.chat")}</option>
                  </select>
                ) : (
                  <select className="sas-select" id="practice-mode" name="mode" defaultValue="chat">
                    <option value="chat">{t("practice.mode.chat")}</option>
                    <option value="voice" disabled>{t("practice.mode.voice_off")}</option>
                  </select>
                )}
              </div>
              <Button type="submit" variant="primary"><Icon name="plus" />{t("practice.start")}</Button>
            </div>
          </form>
        </section>
        <section className="sas-panel" aria-labelledby="practice-hist-h" data-practice-history="">
          <div className="sas-panel__head"><h2 id="practice-hist-h" className="sas-heading">{t("practice.history")}</h2></div>
          {sessions.length === 0 ? (
            <p className="sas-panel__body sas-small" style={{ margin: 0 }}>{t("practice.history.empty")}</p>
          ) : (
            <ul className="sas-list">
              {sessions.map((s) => (
                <li key={s.id}>
                  <a className="sas-list__row" href={`${base}?s=${s.id}`} data-practice-row={s.id}>
                    <span className="sas-list__main">
                      <span className="sas-pwho" data-practice-buyer={personaLookKey(s.persona, s.personaId)}>
                        <BuyerAvatar personaId={personaLookKey(s.persona, s.personaId)} size={28} />
                        <strong>{personaName(s.persona)}</strong>
                        <span className="sas-pwho__type">{s.persona.title}</span>
                      </span>
                      <span className="sas-small">
                        {t("practice.history.row", { mode: t(`practice.mode.${s.mode === "voice" ? "voice" : "chat"}`), status: t(`practice.status.${s.status}`), messages: s.messages })} · {languageName(s.language)}
                      </span>
                    </span>
                    {s.scorecard?.overall !== undefined && s.scorecard?.overall !== null ? <span className="sas-pill sas-pill--success sas-num" data-practice-score="">{t("practice.history.score", { score: s.scorecard.overall })}</span> : null}
                    <time className="sas-small" dateTime={s.createdAt.toISOString()} title={`${formatLocalDateTime(s.createdAt, tz)} · ${zoneTitle(s.createdAt, tz)}`}>{timeAgo(s.createdAt, now, tz)}</time>
                  </a>
                </li>
              ))}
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
  const buyer = stageBuyer(session.persona, session.personaId);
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
          <BuyerAvatar personaId={buyer.personaId} size={48} />
          <div className="sas-phead__text">
            <h2 id="practice-chat-h" className="sas-heading">{t("practice.buyer.name_type", { name: buyer.name, type: buyer.type })}</h2>
            <div className="sas-phead__meta">
              <DifficultyPill difficulty={buyer.difficulty} label={t(`practice.difficulty.${buyer.difficulty}`)} />
              <span className={`sas-pill ${statusTone[session.status]}`} data-practice-status-pill="">{t(`practice.status.${session.status}`)}</span>
              <span className="sas-small">
                {languageName(session.language)}{version ? ` · ${t("lab.version", { version: version.version })}` : ""} · <time dateTime={session.createdAt.toISOString()} title={zoneTitle(session.createdAt, tz)}>{formatLocalDateTime(session.createdAt, tz)}</time>
              </span>
            </div>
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
      {session.status === "scored" && session.scorecard ? <Scorecard card={session.scorecard} questionsTotal={session.persona.facts.length} locale={locale} buyer={buyer} /> : null}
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

/**
 * The buyer as the session views show it: name (the snapshot's, else the template's), type, difficulty, face (a
 * company buyer's own look, else by the template id; the session's `persona_id` for a snapshot without one), the
 * picker line (a company buyer's own, else the template's) and the enquiry topic. `personaId` is the look key.
 */
function stageBuyer(persona: PracticePersona, personaId: string) {
  const id = personaLookKey(persona, personaId);
  const template = personaTemplate(persona.templateId ?? personaId);
  return {
    personaId: id,
    name: personaName({ ...persona, templateId: template?.id ?? persona.templateId ?? "ready" }),
    type: persona.title,
    difficulty: persona.difficulty,
    description: persona.description ?? template?.description ?? "",
    topic: persona.topic,
  };
}

/** The scorecard: overall score and outcome, the summary, one row per criterion, strengths, improvements, moments. */
function Scorecard({ card, questionsTotal, locale, buyer }: { card: PracticeScorecard; questionsTotal: number; locale: "en" | "he"; buyer: ReturnType<typeof stageBuyer> }) {
  const textDir = dir(locale);
  return (
    <section className="sas-panel" id="scorecard" aria-labelledby="practice-card-h" data-practice-scorecard="">
      <div className="sas-panel__body sas-stack-4">
        <div style={{ display: "flex", gap: 12, alignItems: "baseline", flexWrap: "wrap" }}>
          <h2 id="practice-card-h" className="sas-heading">{t("practice.card.title")}</h2>
          <span className="sas-pwho" data-practice-card-buyer="">
            <BuyerAvatar personaId={buyer.personaId} size={32} />
            <span>{t("practice.card.buyer", { name: buyer.name, type: buyer.type })}</span>
          </span>
          <span className="sas-title sas-num" data-practice-overall={card.overall ?? ""}>
            {card.overall === null ? t("practice.card.no_overall") : t("practice.card.overall_value", { score: card.overall })}
          </span>
          <span className="sas-pill" data-practice-outcome={card.outcome}>{t(`practice.outcome.${card.outcome}`)}</span>
        </div>
        <p style={{ margin: 0 }} dir={textDir} lang={locale}>{card.summary}</p>
        {questionsTotal ? <span className="sas-small">{t("practice.card.questions", { covered: card.questionsCovered.length, total: questionsTotal })}</span> : null}
      </div>
      <div style={{ overflowX: "auto" }}>
        <table className="sas-table sas-table--stack">
          <thead>
            <tr>
              <th scope="col">{t("practice.card.criterion")}</th>
              <th scope="col">{t("practice.card.score")}</th>
              <th scope="col">{t("practice.card.evidence")}</th>
              <th scope="col">{t("practice.card.advice")}</th>
            </tr>
          </thead>
          <tbody>
            {CRITERION_IDS.map((id) => {
              const c = card.criteria.find((x) => x.id === id);
              if (!c) return null;
              return (
                <tr key={id} data-criterion={id}>
                  <td data-label={t("practice.card.criterion")}><strong>{t(`practice.criterion.${id}`)}</strong></td>
                  <td data-label={t("practice.card.score")} className="sas-num">{c.score === null ? t("practice.card.na") : t("practice.card.score_value", { score: c.score })}</td>
                  <td data-label={t("practice.card.evidence")} style={{ whiteSpace: "normal" }} dir={textDir} lang={locale}>{c.evidence ? <q>{c.evidence}</q> : "—"}</td>
                  <td data-label={t("practice.card.advice")} style={{ whiteSpace: "normal" }} dir={textDir} lang={locale}>{c.advice}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="sas-panel__body sas-stack-4" dir={textDir} lang={locale}>
        {card.strengths.length ? (
          <div className="sas-stack-2"><h3 className="sas-group-label" style={{ margin: 0 }}>{t("practice.card.strengths")}</h3><ul style={{ margin: 0 }}>{card.strengths.map((s, i) => <li key={i}>{s}</li>)}</ul></div>
        ) : null}
        {card.improvements.length ? (
          <div className="sas-stack-2"><h3 className="sas-group-label" style={{ margin: 0 }}>{t("practice.card.improvements")}</h3><ul style={{ margin: 0 }}>{card.improvements.map((s, i) => <li key={i}>{s}</li>)}</ul></div>
        ) : null}
        {card.moments.length ? (
          <div className="sas-stack-2">
            <h3 className="sas-group-label" style={{ margin: 0 }}>{t("practice.card.moments")}</h3>
            <ul style={{ margin: 0, paddingInlineStart: 18 }}>
              {card.moments.map((m, i) => (
                <li key={i} data-moment={m.kind}>
                  <a href={`#msg-${m.message}`}>{t("practice.card.moment_link", { n: m.message })}</a> · <span className={`sas-pill ${m.kind === "good" ? "sas-pill--success" : "sas-pill--warning"}`}>{t(`practice.moment.${m.kind}`)}</span> {m.note}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </section>
  );
}
