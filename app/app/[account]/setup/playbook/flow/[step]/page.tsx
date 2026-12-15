import { notFound } from "next/navigation";
import { requireAccount } from "@/lib/auth/account";
import { flowEditEnabled } from "@/lib/agent/flow-edit";
import { flowStepEditor } from "@/lib/agent/flow-view";
import { takesCalls } from "@/lib/agent/service";
import { SALES_STAGE_IDS, type SalesStageId } from "@/lib/sales-core/stages";
import { t, type MessageKey } from "@/lib/i18n";
import { loadPlaybook } from "../../data";
import { PartShell } from "../../shell";
import { StepEditorForm } from "../flow-edit";
import { StepQuestions } from "../step-questions";
import { FlowNotes } from "../notes";

/**
 * Setup · Playbook › Conversation flow › one step (steps manager WP2): the step editor, a page of its own (never a
 * dialog). No part card header ("Conversation flow" and its line): the breadcrumb and the step's title say where it
 * is. Only with the server switch on (FLOW_EDIT_ENABLED): off, this route is not found and the flow screen stays
 * read only. Same access as the other Playbook pages (requireAccount); the save action checks it again.
 */
export default async function FlowStepPage({ params }: { params: Promise<{ account: string; step: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { account: slug, step } = await params;
  const access = await requireAccount(slug);
  if (!flowEditEnabled() || !(SALES_STAGE_IDS as readonly string[]).includes(step)) notFound();
  const data = await loadPlaybook(access);
  const p = data.draft.playbook;
  const v = flowStepEditor(p, step as SalesStageId);
  const flowHref = data.hrefs.flow;
  const playTitle = new Map(data.plays.map((x) => [x.key, x.title]));

  // WP4: a step that holds questions (before the quote, or the Order form) shows them in a card of their own under the
  // step's card, saved one change at a time (each row is a form of its own; the step's card keeps its Save / Cancel).
  // The notes about the step's questions sit at its top.
  const board = v.board ? (
    <section className="sas-panel pb-part pb-step-find" aria-labelledby="pb-step-find-h" data-testid="step-find-out">
      <div className="pb-part__head">
        <h2 className="sas-heading" id="pb-step-find-h">{t("flow.edit.find_out")}</h2>
        <span className="sas-small" data-testid="step-find-sub">{t("flow.edit.find_out_sub")}</span>
      </div>
      <FlowNotes notes={v.questionNotes} className="pb-step-find__notes" testId="step-question-notes" />
      <StepQuestions slug={access.account.slug} step={step as SalesStageId} hrefs={data.hrefs} board={v.board} takesCalls={takesCalls(access.account)} />
    </section>
  ) : null;
  const findOut = board ? null : v.step.fields.length || v.step.questions.length || v.step.orderFields.length ? (
    <section className="pb-step-edit__sec" aria-labelledby="pb-step-find-h" data-testid="step-find-out">
      <h3 className="pb-step-edit__h" id="pb-step-find-h">{t("flow.edit.find_out")}</h3>
      {v.step.fields.length ? (
        <div className="sas-stack-2" style={{ gap: 4 }}>
          <ul className="pb-step-edit__list">
            {v.step.fields.map((f, i) => (
              <li key={i}><span dir="auto">{f.label}</span> <span className="sas-pill">{t(f.need === "quote" ? "flow.edit.need_quote" : "flow.edit.need_pitch")}</span></li>
            ))}
          </ul>
          <a className="sas-small" href={data.hrefs.asks} data-edit-in="asks">{t("flow.edit.edit_in_asks")}</a>
        </div>
      ) : null}
      {v.step.orderFields.length ? (
        <div className="sas-stack-2" style={{ gap: 4 }}>
          <ul className="pb-step-edit__list">{v.step.orderFields.map((f, i) => <li key={i} dir="auto">{f}</li>)}</ul>
          <a className="sas-small" href={`${data.base}/setup/order-form`} data-edit-in="order_form">{t("flow.edit.edit_in_order_form")}</a>
        </div>
      ) : null}
      {v.step.questions.length ? (
        <div className="sas-stack-2" style={{ gap: 4 }} data-step-questions="">
          <span className="sas-small">{t("flow.extra.label")}</span>
          <ul className="pb-step-edit__list">{v.step.questions.map((q, i) => <li key={i} dir="auto">“{q}”</li>)}</ul>
        </div>
      ) : null}
    </section>
  ) : null;

  const cards = v.step.cards.length ? (
    <section className="pb-step-edit__sec" aria-labelledby="pb-step-cards-h" data-testid="step-cards">
      <h3 className="pb-step-edit__h" id="pb-step-cards-h">{t("flow.edit.cards")}</h3>
      <ul className="pb-step-edit__list">
        {v.step.cards.map((c) => (
          <li key={c.key}><a href={`${data.hrefs.plays}/${c.key}`} data-card={c.key}>{playTitle.get(c.key) ?? c.key}</a>{c.own ? <span className="sas-small"> · {t("flow.edit.card_own")}</span> : null}</li>
        ))}
      </ul>
    </section>
  ) : null;

  return (
    <PartShell data={data} part="flow" label={v.step.name} after={board}>
      <nav aria-label={t("flow.edit.crumbs")} className="sas-small pb-crumbs pb-step-edit__crumbs">
        <a href={flowHref}>{t("playbook.part.flow")}</a>
        <span aria-hidden="true">›</span>
        <span aria-current="page" dir="auto">{v.step.name}</span>
      </nav>
      <div className="pb-step-edit__head" data-testid="step-head">
        <span className={v.step.number ? "pb-flow__num" : "pb-flow__num pb-flow__num--off"} aria-hidden="true">{v.step.number ?? "–"}</span>
        <h2 className="pb-step-edit__title" dir="auto">{v.step.name}</h2>
        {v.step.lock ? <span className="pb-lock-tag" data-step-lock={v.step.lock}>{t(`flow.lock.${v.step.lock}` as MessageKey)}</span> : null}
      </div>
      <FlowNotes notes={v.notes} className="pb-step-edit__notes" testId="step-notes" />
      <StepEditorForm key={JSON.stringify([v.ownName, v.ownGoal, v.step.on, v.params])} slug={access.account.slug} flowHref={flowHref} v={v} after={<>{findOut}{cards}</>} />
    </PartShell>
  );
}
