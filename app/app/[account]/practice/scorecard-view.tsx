/**
 * The Simulation room's scorecard (lib/practice/scorecard.ts). Version 1 scorecards render as before: overall score
 * and outcome, the summary, one row per criterion (the single objection criterion), strengths, improvements, moments.
 * Version 2 adds (docs/practice-design.md, sections 9 and 11): the recipe revealed ("Who they were": the character and
 * level, the customer, the goal, each objection with what was behind it), one row per objection the buyer raised,
 * the "adapting" criterion and the stance timeline next to the key moments.
 */
import { CharacterFace, GENDER_MARK_PLACEMENT, NameMark } from "@/components/sas/practice/buyer-avatar";
import { Icon } from "@/components/sas/icon";
import { dir, t } from "@/lib/i18n";
import { CHARACTERS } from "@/lib/practice/characters";
import { objectionLabel } from "@/lib/practice/labels";
import { recipeStart } from "@/lib/practice/recipe";
import { objectionView, type SessionBuyer } from "@/lib/practice/view";
import {
  CRITERION_IDS, CRITERION_IDS_V2, isScorecardV2,
  type CriterionResult, type PracticeRecipe, type PracticeScorecard, type PracticeScorecardV2,
} from "@/lib/practice/types";

type Locale = "en" | "he";

function CriteriaTable({ ids, criteria, locale }: { ids: readonly string[]; criteria: readonly CriterionResult<string>[]; locale: Locale }) {
  const textDir = dir(locale);
  return (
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
          {ids.map((id) => {
            const c = criteria.find((x) => x.id === id);
            if (!c) return null;
            return (
              <tr key={id} data-criterion={id}>
                <td data-label={t("practice.card.criterion")}><strong>{t(`practice.criterion.${id as (typeof CRITERION_IDS_V2)[number] | (typeof CRITERION_IDS)[number]}`)}</strong></td>
                <td data-label={t("practice.card.score")} className="sas-num">{c.score === null ? t("practice.card.na") : t("practice.card.score_value", { score: c.score })}</td>
                <td data-label={t("practice.card.evidence")} style={{ whiteSpace: "normal" }} dir={textDir} lang={locale}>{c.evidence ? <q>{c.evidence}</q> : "—"}</td>
                <td data-label={t("practice.card.advice")} style={{ whiteSpace: "normal" }} dir={textDir} lang={locale}>{c.advice}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** "Who they were" and one row per objection (raised ones with their result; the rest of the pool folded away). */
function RecipeReveal({ card, recipe, locale }: { card: PracticeScorecardV2; recipe: PracticeRecipe; locale: Locale }) {
  const textDir = dir(locale);
  const c = CHARACTERS[recipe.character.id];
  const results = new Map(card.objections.map((o) => [o.key, o]));
  const pool = recipe.objections.pool.map(objectionView);
  const shown = pool.filter((o) => o.must || results.has(o.key));
  const rest = pool.filter((o) => !o.must && !results.has(o.key));
  const row = (o: (typeof pool)[number]) => {
    const r = results.get(o.key);
    return (
      <li key={o.key} className="sas-pobj" data-practice-card-objection={o.key} data-raised={r ? "yes" : "no"}>
        <div className="sas-pobj__head">
          <strong>{objectionLabel(o)}</strong>
          {o.must ? <span className="sas-pill">{t("practice.card.must")}</span> : null}
          {r ? <span className={`sas-num sas-pill${r.score >= 4 ? " sas-pill--success" : r.score <= 2 ? " sas-pill--warning" : ""}`} data-objection-score={r.score}>{t("practice.card.score_value", { score: r.score })}</span> : <span className="sas-pill">{t("practice.card.not_raised")}</span>}
          {r ? <span className={`sas-pill ${r.foundBehind ? "sas-pill--success" : "sas-pill--warning"}`} data-found-behind={r.foundBehind ? "yes" : "no"}>{`${t("practice.card.found")}: ${t(r.foundBehind ? "practice.card.found.yes" : "practice.card.found.no")}`}</span> : null}
        </div>
        <span className="sas-small">{t("practice.card.behind", { behind: o.behind })}</span>
        {r ? (
          <div className="sas-small" dir={textDir} lang={locale}>
            {r.evidence ? <><q>{r.evidence}</q> · </> : null}{r.advice}
          </div>
        ) : null}
      </li>
    );
  };
  return (
    <div className="sas-panel__body sas-stack-4 sas-preveal" data-practice-reveal="">
      <div className="sas-stack-2">
        <h3 className="sas-group-label" style={{ margin: 0, padding: 0 }}>{t("practice.card.recipe")}</h3>
        <p style={{ margin: 0 }} data-practice-reveal-character={recipe.character.id}><strong>{c.name}</strong>: {c.temperament}</p>
        <p className="sas-small" style={{ margin: 0 }}>
          {t("practice.card.recipe.level", { level: t(`practice.level.${recipe.character.level}`), stance: t(`practice.stance.${recipeStart(recipe)}`) })}
          {" · "}{t(`practice.difficulty.${recipe.difficulty}`)}
        </p>
        <p className="sas-small" style={{ margin: 0 }} data-practice-reveal-profile={recipe.profile.id}>{t("practice.card.recipe.customer", { title: recipe.profile.title })}</p>
        {/* A company profile (P2): who they were and their situation, as the company wrote them. */}
        {recipe.profile.origin !== "generic" ? (
          <p className="sas-small" style={{ margin: 0 }} dir={textDir} lang={locale} data-practice-reveal-profile-sheet="">
            {recipe.profile.who}{recipe.profile.situation ? ` ${recipe.profile.situation}` : ""}
          </p>
        ) : null}
        <p className="sas-small" style={{ margin: 0 }}>{t("practice.card.recipe.goal", { goal: t(`practice.goal.${recipe.goal}`) })}</p>
      </div>
      <div className="sas-stack-2">
        <h3 className="sas-group-label" style={{ margin: 0, padding: 0 }}>{t("practice.card.objections")}</h3>
        {card.objectionScore !== null ? <span className="sas-small sas-num" data-practice-objection-score="">{t("practice.card.objection_avg", { score: Math.round(card.objectionScore * 10) / 10 })}</span> : null}
        {pool.length ? <ul className="sas-pobjs">{shown.map(row)}</ul> : <p className="sas-small" style={{ margin: 0 }}>{t("practice.card.recipe.no_objection")}</p>}
        {rest.length ? (
          <details className="sas-pcustom" data-practice-pool-rest="">
            <summary className="sas-pcustom__summary">{t("practice.card.pool_rest", { n: rest.length })}<Icon name="chevron-down" className="sas-pcustom__chev" /></summary>
            <ul className="sas-pobjs">{rest.map(row)}</ul>
          </details>
        ) : null}
      </div>
    </div>
  );
}

/** The stance timeline: where the buyer started, the messages where they turned, where they ended. */
function StanceTimeline({ card, locale }: { card: PracticeScorecardV2; locale: Locale }) {
  return (
    <div className="sas-stack-2" data-practice-stance="">
      <h3 className="sas-group-label" style={{ margin: 0 }}>{t("practice.card.stance")}</h3>
      <ol className="sas-pstance">
        <li className="sas-pstance__end" data-stance={card.stance.start}>{t("practice.card.stance.start", { stance: t(`practice.stance.${card.stance.start}`) })}</li>
        {card.stance.turns.map((s, i) => (
          <li key={i} className={`sas-pstance__turn sas-pstance__turn--${s.direction}`} data-stance-turn={s.direction}>
            <a href={`#msg-${s.message}`}>{t("practice.card.moment_link", { n: s.message })}</a>
            {" · "}<span className={`sas-pill ${s.direction === "up" ? "sas-pill--success" : "sas-pill--warning"}`}>{t(s.direction === "up" ? "practice.card.stance.up" : "practice.card.stance.down")}</span>
            {" "}<span dir={dir(locale)} lang={locale}>{s.note}</span>
          </li>
        ))}
        <li className="sas-pstance__end" data-stance={card.stance.end}>{t("practice.card.stance.end", { stance: t(`practice.stance.${card.stance.end}`) })}</li>
      </ol>
    </div>
  );
}

export function Scorecard({ card, questionsTotal, locale, buyer, recipe }: {
  card: PracticeScorecard; questionsTotal: number; locale: Locale; buyer: SessionBuyer;
  /** A version 2 session's recipe (its scorecard reveals it). */
  recipe: PracticeRecipe | null;
}) {
  const textDir = dir(locale);
  const v2 = isScorecardV2(card) && recipe ? card : null;
  return (
    <section className="sas-panel" id="scorecard" aria-labelledby="practice-card-h" data-practice-scorecard="" data-practice-card-version={v2 ? 2 : 1}>
      <div className="sas-panel__body sas-stack-4">
        <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
          <h2 id="practice-card-h" className="sas-heading">{t("practice.card.title")}</h2>
          <span className="sas-pwho" data-practice-card-buyer="">
            <CharacterFace personaId={buyer.personaId} size={40} />
            <span>{v2 ? <>{buyer.name}<NameMark personaId={buyer.personaId} /></>
              : GENDER_MARK_PLACEMENT === "name" ? <>{buyer.name}<NameMark personaId={buyer.personaId} />{`, ${buyer.type}`}</>
                : t("practice.card.buyer", { name: buyer.name, type: buyer.type })}</span>
          </span>
          <span className="sas-title sas-num" data-practice-overall={card.overall ?? ""}>
            {card.overall === null ? t("practice.card.no_overall") : t("practice.card.overall_value", { score: card.overall })}
          </span>
          <span className="sas-pill" data-practice-outcome={card.outcome}>{t(`practice.outcome.${card.outcome}`)}</span>
        </div>
        <p style={{ margin: 0 }} dir={textDir} lang={locale}>{card.summary}</p>
        {questionsTotal ? <span className="sas-small">{t("practice.card.questions", { covered: card.questionsCovered.length, total: questionsTotal })}</span> : null}
      </div>
      {v2 && recipe ? <RecipeReveal card={v2} recipe={recipe} locale={locale} /> : null}
      <CriteriaTable ids={v2 ? CRITERION_IDS_V2 : CRITERION_IDS} criteria={card.criteria as readonly CriterionResult<string>[]} locale={locale} />
      <div className="sas-panel__body sas-stack-4" dir={textDir} lang={locale}>
        {card.strengths.length ? (
          <div className="sas-stack-2"><h3 className="sas-group-label" style={{ margin: 0 }}>{t("practice.card.strengths")}</h3><ul style={{ margin: 0 }}>{card.strengths.map((s, i) => <li key={i}>{s}</li>)}</ul></div>
        ) : null}
        {card.improvements.length ? (
          <div className="sas-stack-2"><h3 className="sas-group-label" style={{ margin: 0 }}>{t("practice.card.improvements")}</h3><ul style={{ margin: 0 }}>{card.improvements.map((s, i) => <li key={i}>{s}</li>)}</ul></div>
        ) : null}
        {v2 ? <StanceTimeline card={v2} locale={locale} /> : null}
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
