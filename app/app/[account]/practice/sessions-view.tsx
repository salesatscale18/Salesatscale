/**
 * The Simulation room's "Past sessions" tab (owner-approved, 1 Dec 2026): the sessions, newest first, with filters for
 * character, mode and status (a GET form: works without JS), 20 per page and "Show more" (a link to the next page).
 * Each row links to the session (`?s=…&from=sessions`, so its back link returns here). Version 1 sessions show with
 * their mapped character. On a phone the table stacks into cards (sas-table--stack), as the repo's list pages do.
 */
import { Button } from "@/components/sas/primitives";
import { BuyerAvatar } from "@/components/sas/practice/buyer-avatar";
import { t, type MessageKey } from "@/lib/i18n";
import { formatShortDateTimeIn, zoneTitle, formatLocalDateTime } from "@/lib/format";
import { CHARACTERS } from "@/lib/practice/characters";
import { CHARACTER_IDS, isRecipe, type PracticeOutcome } from "@/lib/practice/types";
import { raisedObjections, sessionCharacter, sessionOutcome, SESSIONS_PAGE, type ProgressSession, type SessionFilters } from "@/lib/practice/progress";

export type SessionRow = ProgressSession & { messages: number; seconds: number };

const OUTCOME_TONE: Record<PracticeOutcome, string> = { won: "sas-pill--success", next_step: "sas-pill--success", open: "", lost: "" };

const mmss = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, "0")}`;

export function PracticeSessions({ base, rows, total, filters, shown, tz, objectionName }: {
  base: string;
  /** The filtered rows, newest first. */
  rows: readonly SessionRow[];
  /** All of the person's sessions (unfiltered). */
  total: number;
  filters: SessionFilters;
  shown: number;
  tz: string;
  objectionName: (o: { key: string; says: string }) => string;
}) {
  const page = rows.slice(0, shown);
  const params = (o: Record<string, string | number | null>) => {
    const q = new URLSearchParams({ tab: "sessions" });
    const all: Record<string, string | number | null> = { character: filters.character, mode: filters.mode, status: filters.status, ...o };
    for (const [k, v] of Object.entries(all)) if (v !== null && v !== "") q.set(k, String(v));
    return `${base}?${q.toString()}`;
  };
  const select = (name: string, label: string, value: string | null, options: [string, string][]) => (
    <label className="sas-filter sas-pselect">
      <span>{label}</span>
      <select className="sas-select" name={name} defaultValue={value ?? ""}>
        <option value="">{t("practice.sessions.all")}</option>
        {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
    </label>
  );
  return (
    <section className="sas-panel" aria-labelledby="practice-sessions-h" data-practice-sessions="">
      <h2 id="practice-sessions-h" className="sas-sr">{t("practice.tabs.sessions")}</h2>
      <form method="get" action={base} className="sas-filters sas-psess__filters" aria-label={t("practice.sessions.filters")} data-practice-filters="">
        <input type="hidden" name="tab" value="sessions" />
        {select("character", t("practice.sessions.character"), filters.character, CHARACTER_IDS.map((id) => [id, CHARACTERS[id].name]))}
        {select("mode", t("practice.sessions.mode"), filters.mode, [["voice", t("practice.mode.voice")], ["chat", t("practice.mode.chat")]])}
        {select("status", t("practice.sessions.status"), filters.status, [["scored", t("practice.sessions.status.scored")], ["open", t("practice.sessions.status.open")]])}
        <Button type="submit" variant="secondary" size="sm">{t("practice.sessions.apply")}</Button>
        <span className="sas-small sas-psess__count" data-practice-sessions-shown="">{t("practice.sessions.count", { n: rows.length })}</span>
      </form>
      {total === 0 ? (
        <p className="sas-panel__body sas-small" style={{ margin: 0 }} data-practice-sessions-empty="">{t("practice.history.empty")}</p>
      ) : rows.length === 0 ? (
        <p className="sas-panel__body sas-small" style={{ margin: 0 }} data-practice-sessions-none="">{t("practice.sessions.none")}</p>
      ) : (
        <div className="sas-psess__scroll">
          <table className="sas-table sas-table--stack sas-psess">
            <thead>
              <tr>
                <th scope="col">{t("practice.sessions.col.buyer")}</th>
                <th scope="col">{t("practice.sessions.col.objections")}</th>
                <th scope="col">{t("practice.sessions.col.mode")}</th>
                <th scope="col">{t("practice.sessions.col.when")}</th>
                <th scope="col" style={{ textAlign: "end" }}>{t("practice.sessions.col.length")}</th>
                <th scope="col">{t("practice.sessions.col.result")}</th>
                <th scope="col" style={{ textAlign: "end" }}>{t("practice.sessions.col.score")}</th>
              </tr>
            </thead>
            <tbody>
              {page.map((s) => {
                const id = sessionCharacter(s);
                const c = CHARACTERS[id];
                // A character hidden by Autopilot or Surprise me stays hidden until the scorecard (name and neutral face only).
                const hidden = isRecipe(s.persona) && s.persona.hidden.character && s.status !== "scored";
                const raised = raisedObjections(s);
                const outcome = sessionOutcome(s);
                const overall = s.status === "scored" ? s.scorecard?.overall ?? null : null;
                return (
                  <tr key={s.id} data-practice-row={s.id}>
                    <td>
                      <a className="sas-pwho sas-psess__who" href={`${base}?s=${s.id}&from=sessions`} data-practice-buyer={id}>
                        <BuyerAvatar personaId={id} size={32} neutral={hidden} />
                        <span className="sas-psess__name"><strong>{c.name}</strong><span className="sas-small">{hidden ? t("practice.hidden_type") : t(`practice.character.${id}.short` as MessageKey)}</span></span>
                      </a>
                    </td>
                    <td data-label={t("practice.sessions.col.objections")} className="sas-small" style={{ whiteSpace: "normal" }} data-practice-raised="">
                      {raised.length ? raised.map(objectionName).join(" · ") : t(s.status === "scored" ? "practice.sessions.raised_none" : "practice.sessions.raised_not_yet")}
                    </td>
                    <td data-label={t("practice.sessions.col.mode")}>{t(`practice.mode.${s.mode === "voice" ? "voice" : "chat"}`)}</td>
                    <td data-label={t("practice.sessions.col.when")} className="sas-small" style={{ whiteSpace: "nowrap" }}>
                      <time dateTime={s.createdAt.toISOString()} title={`${formatLocalDateTime(s.createdAt, tz)} · ${zoneTitle(s.createdAt, tz)}`}>{formatShortDateTimeIn(s.createdAt, tz)}</time>
                    </td>
                    <td data-label={t("practice.sessions.col.length")} className="sas-num" style={{ textAlign: "end" }} data-practice-length="">
                      {s.mode === "voice" ? mmss(s.seconds) : t("practice.sessions.messages", { n: s.messages })}
                    </td>
                    <td data-label={t("practice.sessions.col.result")}>
                      {outcome
                        ? <span className={`sas-pill ${OUTCOME_TONE[outcome]}`} data-practice-outcome={outcome}>{t(`practice.sessions.result.${outcome}` as MessageKey)}</span>
                        : <span className="sas-pill sas-pill--warning" data-practice-outcome="none">{t("practice.sessions.result.none")}</span>}
                    </td>
                    <td data-label={t("practice.sessions.col.score")} className="sas-num" style={{ textAlign: "end" }} data-practice-score={overall ?? ""}>{overall ?? "–"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {rows.length ? (
        <div className="sas-psess__foot">
          <span className="sas-small" data-practice-sessions-page="">{t("practice.sessions.showing", { n: page.length, total: rows.length })}</span>
          {rows.length > page.length ? <a href={params({ show: shown + SESSIONS_PAGE })} data-practice-more="">{t("practice.sessions.more")}</a> : null}
        </div>
      ) : null}
    </section>
  );
}
