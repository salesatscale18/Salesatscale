/**
 * The Simulation room's "Your practice" tab (owner-approved, 1 Dec 2026): four figures, the score per session (an
 * inline SVG line chart with a "Show as table" disclosure), what Autopilot picks next (with "Start this call", which
 * posts exactly those picks to the start action), and the breakdowns by character, customer (P2: only when the account
 * has company profiles), objection and skill as single-colour bars. Everything comes from lib/practice/progress.ts; server-rendered, no client code.
 */
import { Button } from "@/components/sas/primitives";
import { Icon } from "@/components/sas/icon";
import { CharacterFace, NameMark } from "@/components/sas/practice/buyer-avatar";
import { t, type MessageKey } from "@/lib/i18n";
import { formatDayMonthIn, formatShortDateTimeIn } from "@/lib/format";
import { CHARACTERS } from "@/lib/practice/characters";
import { HARD_AVERAGE } from "@/lib/practice/autopilot";
import { levelNote, type AutopilotPreview, type Progress, type ScorePoint } from "@/lib/practice/progress";
import { startPracticeAction } from "./actions";

/** One labelled bar: the name, a sunken track with the primary fill, the value; the row's title says it in words. */
function Bar({ name, pct, value, title, data }: { name: React.ReactNode; pct: number; value: string; title: string; data?: Record<string, string> }) {
  return (
    <li className="sas-pbar" title={title} {...data}>
      <span className="sas-pbar__name">{name}</span>
      <span className="sas-pbar__track" aria-hidden="true"><span className="sas-pbar__fill" style={{ inlineSize: `${Math.max(0, Math.min(100, pct))}%` }} /></span>
      <span className="sas-pbar__value sas-num">{value}</span>
      <span className="sas-sr">{title}</span>
    </li>
  );
}

function Figure({ label, value, unit, note, id }: { label: string; value: string; unit?: string; note?: string | null; id: string }) {
  return (
    <div className="sas-pfig" data-practice-figure={id}>
      <span className="sas-pfig__label">{label}</span>
      <span className="sas-pfig__value"><span data-practice-figure-value="">{value}</span>{unit ? <span className="sas-pfig__unit"> {unit}</span> : null}</span>
      {note ? <span className="sas-pfig__note">{note}</span> : null}
    </div>
  );
}

/** The score per session: x evenly spaced, y 0-100; the grid at 0, 50, 75 (the level-up line, labelled) and 100. */
export function ScoreChart({ points, tz }: { points: readonly ScorePoint[]; tz: string }) {
  const W = 560, H = 190, x0 = 40, x1 = 524, yOf = (v: number) => 160 - v * 1.4;
  const xOf = (i: number) => (points.length === 1 ? (x0 + x1) / 2 : x0 + (i * (x1 - x0)) / (points.length - 1));
  const day = (d: Date) => formatDayMonthIn(d, tz);
  const last = points[points.length - 1];
  const summary = t("practice.progress.chart.summary", { n: points.length, first: points[0].score, last: last.score, from: day(points[0].at), to: day(last.at) });
  return (
    <svg className="sas-pchart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={summary} data-practice-chart="">
      {[100, 50].map((v) => <line key={v} className="sas-pchart__grid" x1={x0 - 4} x2={x1} y1={yOf(v)} y2={yOf(v)} />)}
      <line className="sas-pchart__base" x1={x0 - 4} x2={x1} y1={yOf(0)} y2={yOf(0)} />
      <line className="sas-pchart__level" x1={x0 - 4} x2={x1} y1={yOf(HARD_AVERAGE)} y2={yOf(HARD_AVERAGE)} data-practice-chart-level={HARD_AVERAGE} />
      {[100, HARD_AVERAGE, 50, 0].map((v) => <text key={v} className="sas-pchart__tick" x={x0 - 10} y={yOf(v) + 4} textAnchor="end">{v}</text>)}
      <text className="sas-pchart__tick" x={x0 + 2} y={yOf(HARD_AVERAGE) - 6}>{t("practice.progress.chart.level", { threshold: HARD_AVERAGE })}</text>
      <polyline className="sas-pchart__line" points={points.map((p, i) => `${xOf(i).toFixed(1)},${yOf(p.score).toFixed(1)}`).join(" ")} />
      {points.map((p, i) => (
        <circle key={p.id} className={`sas-pchart__dot${i === points.length - 1 ? " sas-pchart__dot--last" : ""}`} cx={xOf(i).toFixed(1)} cy={yOf(p.score).toFixed(1)} r={i === points.length - 1 ? 5 : 4} data-practice-chart-point={p.score}>
          <title>{t("practice.progress.chart.point", { when: formatShortDateTimeIn(p.at, tz), score: p.score })}</title>
        </circle>
      ))}
      <text className="sas-pchart__last" x={xOf(points.length - 1) + 9} y={yOf(last.score) + 4}>{last.score}</text>
      <text className="sas-pchart__tick" x={x0} y={H - 10}>{day(points[0].at)}</text>
      <text className="sas-pchart__tick" x={x1} y={H - 10} textAnchor="end">{day(last.at)}</text>
    </svg>
  );
}

export function PracticeProgress({ p, preview, customers = false, slug, voiceOn, language, versionId, tz, objectionName }: {
  p: Progress;
  preview: AutopilotPreview;
  /** The account has company profiles (P2): the preview names the customer, and "By customer" shows. */
  customers?: boolean;
  slug: string;
  voiceOn: boolean;
  language: string;
  versionId: string;
  tz: string;
  objectionName: (key: string) => string;
}) {
  const note = levelNote(p.level);
  const c = CHARACTERS[preview.character];
  const characterWhy = preview.characterWhy.key === "never"
    ? t(c.gender === "woman" ? "practice.progress.next.character.never_woman" : "practice.progress.next.character.never_man")
    : t(`practice.progress.next.character.${preview.characterWhy.key}` as MessageKey, preview.characterWhy.vars);
  return (
    <div className="sas-stack-4" data-practice-progress="">
      <div className="sas-pfigs">
        <Figure id="scored" label={t("practice.progress.fig.scored")} value={String(p.scored)}
          note={t("practice.progress.fig.scored_note", { started: p.started, calls: p.calls, chats: p.chats })} />
        <Figure id="average" label={t("practice.progress.fig.average")} value={p.average === null ? "—" : String(p.average)} unit={p.average === null ? undefined : t("practice.progress.of100")}
          note={p.fives ? t(p.fives.delta >= 0 ? "practice.progress.fig.average_up" : "practice.progress.fig.average_down", { last: p.fives.last, delta: Math.abs(p.fives.delta) }) : null} />
        <Figure id="minutes" label={t("practice.progress.fig.minutes")} value={String(p.minutes)} unit={t("practice.progress.min")}
          note={t("practice.progress.fig.minutes_week", { n: p.weekMinutes })} />
        <Figure id="level" label={t("practice.progress.fig.level")} value={t(`practice.difficulty.${p.level.difficulty}`)}
          note={t(`practice.progress.level.${note.key}` as MessageKey, note.vars)} />
      </div>

      <div className="sas-prow">
        <section className="sas-panel sas-pcol sas-pcol--wide" aria-labelledby="practice-chart-h" data-practice-chart-panel="">
          <div className="sas-panel__body sas-stack-2">
            <h2 id="practice-chart-h" className="sas-heading">{t("practice.progress.chart.title")}</h2>
            {p.points.length < 2 ? (
              <p className="sas-small" style={{ margin: 0 }} data-practice-chart-empty="">{t("practice.progress.chart.empty")}</p>
            ) : (
              <>
                <p className="sas-small" style={{ margin: 0 }}>{t("practice.progress.chart.hint", { n: p.points.length })}</p>
                <ScoreChart points={p.points} tz={tz} />
                <details className="sas-pchart__table" data-practice-chart-table="">
                  <summary>{t("practice.progress.chart.table")}</summary>
                  <table className="sas-table">
                    <thead><tr><th scope="col">{t("practice.progress.chart.when")}</th><th scope="col" style={{ textAlign: "end" }}>{t("practice.progress.chart.score")}</th></tr></thead>
                    <tbody>{p.points.map((x) => <tr key={x.id}><td>{formatShortDateTimeIn(x.at, tz)}</td><td className="sas-num" style={{ textAlign: "end" }}>{x.score}</td></tr>)}</tbody>
                  </table>
                </details>
              </>
            )}
          </div>
        </section>

        <section className={`sas-panel sas-pcol sas-pnext sas-buyer--${preview.character}`} aria-labelledby="practice-next-h" data-practice-next="">
          <div className="sas-panel__body sas-stack-2">
            <h2 id="practice-next-h" className="sas-heading">{t("practice.progress.next.title")}</h2>
            <div className="sas-pnext__who">
              <CharacterFace personaId={preview.character} size={44} />
              <span className="sas-pnext__text"><strong data-practice-next-character={preview.character}>{c.name}<NameMark personaId={preview.character} /></strong><span className="sas-small">{characterWhy}</span></span>
            </div>
            {customers ? (
              <p className="sas-small sas-pnext__line" data-practice-next-profile={preview.profile.id}>
                <strong>{preview.profile.title}</strong> · {t(`practice.progress.next.customer.${preview.profile.why.key}` as MessageKey, preview.profile.why.vars)}
              </p>
            ) : null}
            {preview.objection && preview.objectionWhy ? (
              <p className="sas-small sas-pnext__line" data-practice-next-objection={preview.objection}>
                <strong>{objectionName(preview.objection)}</strong> · {t(`practice.progress.next.objection.${preview.objectionWhy.key}` as MessageKey, preview.objectionWhy.vars)}
              </p>
            ) : null}
            <p className="sas-small sas-pnext__line" data-practice-next-difficulty={preview.difficulty}>
              <strong>{t(`practice.difficulty.${preview.difficulty}`)}</strong> · {t(`practice.progress.level.${levelNote(preview.level).key}` as MessageKey, levelNote(preview.level).vars)}
            </p>
            {/* Exactly these picks, as explicit choices to the start action (what is shown is what starts). */}
            <form action={startPracticeAction} className="sas-pnext__start" data-practice-next-start="">
              <input type="hidden" name="slug" value={slug} />
              <input type="hidden" name="character" value={preview.character} />
              {preview.objection ? <input type="hidden" name="objection" value={preview.objection} /> : <input type="hidden" name="objections" value="none" />}
              <input type="hidden" name="difficulty" value={preview.difficulty} />
              <input type="hidden" name="profile" value={preview.profile.id} />
              <input type="hidden" name="language" value={language} />
              <input type="hidden" name="versionId" value={versionId} />
              <input type="hidden" name="mode" value={voiceOn ? "voice" : "chat"} />
              <Button type="submit" variant="primary"><Icon name={voiceOn ? "phone-call" : "message-square"} />{t(voiceOn ? "practice.progress.next.start_call" : "practice.progress.next.start_chat")}</Button>
            </form>
          </div>
        </section>
      </div>

      <div className={`sas-pgrid${customers && p.customers.length ? " sas-pgrid--four" : ""}`}>
        <section className="sas-panel" aria-labelledby="practice-by-char-h" data-practice-by="character">
          <div className="sas-panel__body sas-stack-2">
            <h2 id="practice-by-char-h" className="sas-heading">{t("practice.progress.by_character")}</h2>
            <ul className="sas-pbars">
              {p.characters.map((x) => {
                const name = CHARACTERS[x.id].name;
                return x.sessions === 0 || x.average === null
                  ? <Bar key={x.id} name={name} pct={0} value={t("practice.progress.not_yet")} title={t("practice.progress.character.none", { name })} data={{ "data-practice-row": x.id }} />
                  : <Bar key={x.id} name={name} pct={x.average} value={t("practice.progress.character.value", { avg: x.average, n: x.sessions })} title={t("practice.progress.character.tip", { name, avg: x.average, n: x.sessions })} data={{ "data-practice-row": x.id }} />;
              })}
            </ul>
            <p className="sas-small" style={{ margin: 0 }}>{t("practice.progress.character.legend")}</p>
          </div>
        </section>

        {customers && p.customers.length ? (
          <section className="sas-panel" aria-labelledby="practice-by-customer-h" data-practice-by="customer">
            <div className="sas-panel__body sas-stack-2">
              <h2 id="practice-by-customer-h" className="sas-heading">{t("practice.progress.by_customer")}</h2>
              <ul className="sas-pbars sas-pbars--wide">
                {p.customers.map((x) => x.sessions === 0 || x.average === null
                  ? <Bar key={x.id} name={x.title} pct={0} value={t("practice.progress.not_yet")} title={t("practice.progress.customer.none", { name: x.title })} data={{ "data-practice-row": x.id }} />
                  : <Bar key={x.id} name={x.title} pct={x.average} value={t("practice.progress.character.value", { avg: x.average, n: x.sessions })} title={t("practice.progress.character.tip", { name: x.title, avg: x.average, n: x.sessions })} data={{ "data-practice-row": x.id }} />)}
              </ul>
              <p className="sas-small" style={{ margin: 0 }}>{t("practice.progress.customer.legend")}</p>
            </div>
          </section>
        ) : null}

        <section className="sas-panel" aria-labelledby="practice-by-obj-h" data-practice-by="objection">
          <div className="sas-panel__body sas-stack-2">
            <h2 id="practice-by-obj-h" className="sas-heading">{t("practice.progress.by_objection")}</h2>
            {p.objections.length ? (
              <ul className="sas-pbars sas-pbars--wide">
                {p.objections.map((o) => {
                  const name = objectionName(o.key);
                  const score = o.average.toFixed(1);
                  return <Bar key={o.key} name={name} pct={o.average * 20} value={t("practice.progress.objection.value", { score, found: o.found, n: o.times })} title={t("practice.progress.objection.tip", { name, score, found: o.found, n: o.times })} data={{ "data-practice-row": o.key }} />;
                })}
              </ul>
            ) : <p className="sas-small" style={{ margin: 0 }} data-practice-by-empty="">{t("practice.progress.objection.empty")}</p>}
            <p className="sas-small" style={{ margin: 0 }}>
              {t("practice.progress.objection.legend")}
              {p.notYet.length ? <span data-practice-not-yet=""> {t("practice.progress.objection.not_yet", { list: p.notYet.map(objectionName).join(", ") })}</span> : null}
            </p>
          </div>
        </section>

        <section className="sas-panel" aria-labelledby="practice-by-skill-h" data-practice-by="skill">
          <div className="sas-panel__body sas-stack-2">
            <h2 id="practice-by-skill-h" className="sas-heading">{t("practice.progress.by_skill")}</h2>
            {p.skills.length ? (
              <ul className="sas-pbars">
                {p.skills.map((s) => {
                  const name = t(s.id === "objections" ? "practice.progress.skill.objections" : (`practice.criterion.${s.id}` as MessageKey));
                  const score = s.average.toFixed(1);
                  return <Bar key={s.id} name={name} pct={s.average * 20} value={score} title={t("practice.progress.skill.tip", { name, score })} data={{ "data-practice-row": s.id }} />;
                })}
              </ul>
            ) : <p className="sas-small" style={{ margin: 0 }} data-practice-by-empty="">{t("practice.progress.skill.empty")}</p>}
            <p className="sas-small" style={{ margin: 0 }}>{t("practice.progress.skill.legend")}</p>
          </div>
        </section>
      </div>
    </div>
  );
}
