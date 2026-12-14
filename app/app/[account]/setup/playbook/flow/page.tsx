import { buttonClass } from "@/components/sas/primitives";
import { Icon } from "@/components/sas/icon";
import { requireAccount } from "@/lib/auth/account";
import { flowView, type FlowBelong, type FlowViewStep } from "@/lib/agent/flow-view";
import { flowTestEnabled } from "@/lib/flow-test/config";
import { t, type MessageKey } from "@/lib/i18n";
import { loadPlaybook, type PlaybookData } from "../data";
import { PartShell } from "../shell";

/** Where a "belongs to" item opens: the part that holds it. */
function belongHref(b: FlowBelong, data: PlaybookData): string | null {
  switch (b.to) {
    case "opening": return data.hrefs.opening;
    case "asks": return data.hrefs.asks;
    case "plays": return b.play ? `${data.hrefs.plays}/${b.play}` : data.hrefs.plays;
    case "offers": return data.hrefs.offers;
    case "order_form": return `${data.base}/setup/order-form`;
    default: return null;
  }
}

function StepState({ s }: { s: FlowViewStep }) {
  if (s.lock) return <span className="pb-lock-tag pb-flow__lock" data-step-lock={s.lock}><Icon name="lock" />{t(`flow.lock.${s.lock}` as MessageKey)}</span>;
  return <span className={s.on ? "sas-pill sas-pill--success" : "sas-pill"} data-step-state={s.state}>{t(s.on ? "flow.state.on" : "flow.state.off")}</span>;
}

function StepRow({ s, data }: { s: FlowViewStep; data: PlaybookData }) {
  return (
    <li className="pb-flow__step" id={`flow-step-${s.id}`} data-step={s.id} data-on={s.on ? "1" : "0"} data-off={s.on ? undefined : ""}>
      <span className={s.number ? "pb-flow__num" : "pb-flow__num pb-flow__num--off"} aria-hidden={s.number ? undefined : "true"}>{s.number ?? "–"}</span>
      <span className="pb-flow__text">
        <span className="pb-flow__head">
          <span className="pb-flow__name" dir="auto">{s.name}</span>
          <span className="pb-flow__state"><StepState s={s} /></span>
        </span>
        <span className="sas-small pb-flow__goal" dir="auto">{s.goal}</span>
        {s.doneWhen ? <span className="sas-small pb-flow__done" data-step-done="">{s.doneWhen}</span> : null}
        {s.belongs.length ? (
          <span className="sas-small pb-flow__belongs" data-step-belongs="">
            <span className="sas-sr">{t("flow.belongs.label")}: </span>
            {s.belongs.map((b, i) => {
              const href = belongHref(b, data);
              return (
                <span key={i} className="pb-flow__belong">
                  {i > 0 ? <span className="pb-flow__sep" aria-hidden="true">·</span> : null}
                  {href ? <a href={href} data-belongs-to={b.to ?? ""}>{b.text}</a> : <span>{b.text}</span>}
                </span>
              );
            })}
          </span>
        ) : null}
        {s.on && s.questions.length ? (
          <span className="sas-small pb-flow__extra" data-step-questions="">
            {t("flow.extra.label")} {s.questions.map((q, i) => <span key={i} dir="auto">{i > 0 ? "; " : ""}“{q}”</span>)}
          </span>
        ) : null}
      </span>
    </li>
  );
}

/**
 * Setup · Playbook › Conversation flow (steps manager WP1, brief section D): the company's conversation as one ordered
 * list of steps, read only. How a conversation ends; each step with its number (when on), name, goal, state, when it
 * ends and what belongs to it (linked to the part that holds it); "At any time"; testing on the side. The flow check's
 * alert sits at the top, under the draft bar (the shell's notice slot); its quiet notes stay under "At any time". No control: nothing on this page writes. The same page for everyone who may open the account.
 */
export default async function FlowPage({ params }: { params: Promise<{ account: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { account: slug } = await params;
  const access = await requireAccount(slug);
  const data = await loadPlaybook(access);
  const v = flowView(data.draft.playbook);
  const name = (id: string) => v.steps.find((s) => s.id === id)?.name ?? id;
  const aside = (
    <aside className="pb-flow-aside" data-testid="flow-aside">
      <section className="sas-panel pb-aside" aria-labelledby="pb-flow-test-h">
        <h2 className="sas-heading" id="pb-flow-test-h">{t("flow.aside.title")}</h2>
        <a className={buttonClass("secondary", "sm")} href={data.lab}><Icon name="flask-conical" />{t("playbook.test_in_lab")}</a>
        {flowTestEnabled() ? <a className={buttonClass("secondary", "sm")} href={data.lab} data-flow-test="">{t("flow.test_agent")}</a> : null}
      </section>
    </aside>
  );
  // The flow check's alert (and "could not be read") sits at the top, under the draft bar, above the part.
  const checkAlert = v.check.alerts.length ? (
    <div className="sas-alert sas-alert--warning" role="alert" data-testid="flow-check">
      <Icon name="alert-triangle" />
      <span className="sas-stack-2" style={{ gap: 4 }}>
        {v.check.alerts.map((a, i) => (
          <span key={i} data-check-step={a.step ?? ""}>
            {a.message}{a.step ? <> <a href={`#flow-step-${a.step}`}>{t("flow.check.go_to_step", { name: name(a.step) })}</a></> : null}
          </span>
        ))}
      </span>
    </div>
  ) : null;
  return (
    <PartShell data={data} part="flow" notice={checkAlert} preview={aside}>
      <div className="pb-rows__note pb-flow__ending" data-testid="flow-ending">
        <span><strong>{t("flow.ending.label")}</strong> {t("flow.ending.paid_on_call")}</span>
        {v.standard ? <span className="sas-pill" data-testid="flow-standard">{t("flow.standard")}</span> : null}
      </div>
      <ol className="pb-flow" aria-label={t("flow.steps")} data-testid="flow-steps">
        {v.steps.map((s) => <StepRow key={s.id} s={s} data={data} />)}
      </ol>
      <section className="pb-rows__note pb-flow__any" aria-labelledby="pb-flow-any-h" data-testid="flow-any-time">
        <h3 className="pb-flow__any-title" id="pb-flow-any-h">{t("flow.any.title")}</h3>
        <span className="sas-small">{t("flow.any.sub")}</span>
        <span className="pb-flow__any-links">
          <a href={data.hrefs.objections} data-any="objections">{t(v.anyTime.objections === 0 ? "flow.any.objections_none" : v.anyTime.objections === 1 ? "flow.any.objections_one" : "flow.any.objections", { n: v.anyTime.objections })}</a>
          <a href={`${data.base}/setup/knowledge`} data-any="questions">{t("flow.any.questions")}</a>
          <a href={`${data.hrefs.close}#pb-prices-h`} data-any="prices">{t("flow.any.prices")}</a>
          <a href={data.hrefs.limits} data-any="person">{t("flow.any.person")}</a>
        </span>
      </section>
      {v.check.notes.length ? (
        <div className="pb-rows__note sas-small pb-flow__note" data-testid="flow-notes">
          <Icon name="info" />
          <span>{v.check.notes.join(" ")}</span>
        </div>
      ) : null}
    </PartShell>
  );
}
