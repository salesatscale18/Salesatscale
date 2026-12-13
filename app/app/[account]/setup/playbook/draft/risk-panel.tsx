/**
 * "Approve by risk" (setup by talking, idea 4): the open suggestions in two
 * groups. Low risk: one "Approve all low-risk (N)" button with the list it
 * approves. Money and legal: each one alone, with what it changes; the
 * buttons are on the items below (anchors). Server component; the server
 * action checks every item again (lib/pipeline/risk.ts).
 */
import { Icon } from "@/components/sas/icon";
import { buttonClass } from "@/components/sas/primitives";
import { t, type MessageKey } from "@/lib/i18n";
import type { Suggestion } from "@/lib/pipeline/service";
import type { LimitPreview } from "@/lib/pipeline/limits";
import type { MergeOutcome } from "@/lib/pipeline/merge";
import { groupByRisk } from "@/lib/pipeline/risk";
import { acceptLowRiskAction } from "./actions";
import { LimitNote, suggestionText } from "./suggestion";

const KIND_LABEL: Record<Suggestion["kind"], MessageKey> = {
  goal: "draft.section.goal", opener: "draft.section.opener", field: "draft.section.fields", discovery_question: "draft.section.fields",
  objection: "draft.section.objections", limit: "draft.section.limits", tone: "draft.section.tone", never: "draft.section.never",
  play_content: "draft.section.plays", play_card: "draft.section.plays", catalog_item: "draft.section.catalog",
};

export function RiskPanel({ items, slug, limits, preview }: { items: Suggestion[]; slug: string; limits: Map<string, LimitPreview>; preview?: ReadonlyMap<string, MergeOutcome> }) {
  // An item that would replace the company's own text is not low risk: it is approved alone, on the item (merge.ts).
  const groups = groupByRisk(items, preview);
  const low = groups.low;
  const money = groups.money_legal;
  if (low.length === 0 && money.length === 0) return null;
  return (
    <section id="sg-risk" className="sas-panel" aria-labelledby="sg-risk-h" data-risk-panel="" style={{ overflow: "hidden" }}>
      <div className="sas-panel__body sas-stack-2" style={{ gap: 4 }}>
        <h2 id="sg-risk-h" className="sas-heading">{t("draft.risk.title")}</h2>
        <span className="sas-small">{t("draft.risk.intro")}</span>
      </div>
      {low.length ? (
        <div className="sas-stack-2" style={{ padding: "12px 20px", borderBlockStart: "1px solid var(--line)" }} data-risk="low">
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px 16px" }}>
            <span style={{ flex: "1 1 280px", minWidth: 0 }}>
              <strong>{t("draft.risk.low.title", { n: low.length })}</strong>
              <span className="sas-small" style={{ display: "block" }}>{t("draft.risk.low.body")}</span>
            </span>
            <form action={acceptLowRiskAction}>
              <input type="hidden" name="slug" value={slug} />
              {low.map((s) => <input key={s.id} type="hidden" name="id" value={s.id} />)}
              <button type="submit" className={buttonClass("primary", "sm")} data-approve-low={low.length}>{t("draft.risk.low.approve", { n: low.length })}</button>
            </form>
          </div>
          <details>
            <summary className="sas-small">{t("draft.risk.low.preview", { n: low.length })}</summary>
            <ul className="sas-small" style={{ margin: "6px 0 0", paddingInlineStart: 18 }}>
              {low.map((s) => (
                <li key={s.id} style={{ overflowWrap: "anywhere" }} data-low-item={s.kind}>
                  <span>{t(KIND_LABEL[s.kind])}: </span><span dir="auto">{suggestionText(s).title}</span>
                </li>
              ))}
            </ul>
          </details>
        </div>
      ) : null}
      {money.length ? (
        <div className="sas-stack-2" style={{ padding: "12px 20px", borderBlockStart: "1px solid var(--line)", background: "var(--warning-soft)" }} data-risk="money_legal">
          <span>
            <strong><Icon name="alert-triangle" /> {t("draft.risk.money.title", { n: money.length })}</strong>
            <span className="sas-small" style={{ display: "block", color: "var(--ink)" }}>{t("draft.risk.money.body")}</span>
          </span>
          <ul style={{ listStyle: "none", margin: 0, padding: 0 }} className="sas-stack-2">
            {money.map((s) => {
              const preview = limits.get(s.id);
              return (
                <li key={s.id} style={{ overflowWrap: "anywhere" }} data-money-item={s.kind}>
                  <span className="sas-small">{t(KIND_LABEL[s.kind])}: </span>
                  <a href={`#sg-i-${s.id}`} dir="auto">{suggestionText(s).title}</a>
                  {preview ? <LimitNote preview={preview} applied={false} /> : (
                    <span className="sas-small" style={{ display: "block", color: "var(--ink)" }}>{t("draft.risk.money.adds")}</span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
