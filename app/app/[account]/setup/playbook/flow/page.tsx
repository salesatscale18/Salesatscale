import { buttonClass } from "@/components/sas/primitives";
import { Icon } from "@/components/sas/icon";
import { appDb, requireAccount } from "@/lib/auth/account";
import { flowEditEnabled } from "@/lib/agent/flow-edit";
import { makeLiveCallsProblem, takesCalls } from "@/lib/agent/service";
import {
  flowNotesByStep, flowReadable, flowStored, flowSwitchPreview, flowView, type FlowBelong, type FlowNote, type FlowViewStep,
} from "@/lib/agent/flow-view";
import { flowTestEnabled } from "@/lib/flow-test/config";
import { flowViewParam, mapState, setupMapView } from "@/lib/agent/setup-map";
import { analysisPieces, approvedFactCount } from "@/lib/agent/setup-map-pieces";
import { setupMapEnabled } from "@/lib/agent/setup-map-switch";
import { t, type MessageKey } from "@/lib/i18n";
import { loadPlaybook, type PlaybookData } from "../data";
import { PartShell } from "../shell";
import { ResetFlow, StepSwitch, SwitchRow } from "./flow-edit";
import { FlowNotes } from "./notes";
import { SetupMap, ViewSwitch } from "./map/map";

/** Where a "belongs to" item opens: the part that holds it. */
function belongHref(b: FlowBelong, data: PlaybookData): string | null {
  switch (b.to) {
    case "opening": return data.hrefs.opening;
    case "asks": return data.hrefs.asks;
    case "plays": return b.play ? `${data.hrefs.plays}/${b.play}` : data.hrefs.plays;
    case "offers": return data.hrefs.offers;
    case "order_form": return `${data.base}/setup/order-form`;
    case "step": return null;
    default: return null;
  }
}

/** With edits on (WP2): the step's editor link, its switch (Understand, Recommend) and the notes under it. */
type RowEdit = { href: string; switchable: boolean; notes: FlowNote[] };

function StepState({ s, edit }: { s: FlowViewStep; edit: RowEdit | null }) {
  if (s.lock) return <span className="pb-lock-tag pb-flow__lock" data-step-lock={s.lock}><Icon name="lock" />{t(`flow.lock.${s.lock}` as MessageKey)}</span>;
  if (edit?.switchable) return <StepSwitch />;
  return <span className={s.on ? "sas-pill sas-pill--success" : "sas-pill"} data-step-state={s.state}>{t(s.on ? "flow.state.on" : "flow.state.off")}</span>;
}

function StepBody({ s, data, edit }: { s: FlowViewStep; data: PlaybookData; edit: RowEdit | null }) {
  return (
    <>
      <span className={s.number ? "pb-flow__num" : "pb-flow__num pb-flow__num--off"} aria-hidden={s.number ? undefined : "true"}>{s.number ?? "–"}</span>
      <span className="pb-flow__text">
        <span className="pb-flow__head">
          {edit ? (
            <a className="pb-flow__name pb-flow__name--link" dir="auto" href={edit.href} data-step-edit={s.id}>{s.name}<Icon name="chevron-right" /></a>
          ) : <span className="pb-flow__name" dir="auto">{s.name}</span>}
          <span className="pb-flow__state"><StepState s={s} edit={edit} /></span>
        </span>
        <span className="sas-small pb-flow__goal" dir="auto">{s.goal}</span>
        {s.doneWhen ? <span className="sas-small pb-flow__done" data-step-done="">{s.doneWhen}</span> : null}
        {s.belongs.length ? (
          <span className="sas-small pb-flow__belongs" data-step-belongs="">
            <span className="sas-sr">{t("flow.belongs.label")}: </span>
            {s.belongs.map((b, i) => {
              const href = b.to === "step" ? edit?.href ?? null : belongHref(b, data);
              return (
                <span key={i} className={b.muted ? "pb-flow__belong pb-flow__belong--muted" : "pb-flow__belong"} data-belong-muted={b.muted ? "" : undefined}>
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
        {edit ? <FlowNotes notes={edit.notes} className="pb-flow__step-notes" attrs={{ "data-step-note": "" }} /> : null}
      </span>
    </>
  );
}

function StepRow({ s, data, edit, slug, preview }: { s: FlowViewStep; data: PlaybookData; edit: RowEdit | null; slug: string; preview: ReturnType<typeof flowSwitchPreview> }) {
  const attrs = { className: "pb-flow__step", id: `flow-step-${s.id}`, "data-step": s.id, "data-on": s.on ? "1" : "0", "data-off": s.on ? undefined : "" };
  if (edit?.switchable && preview) {
    return <SwitchRow slug={slug} step={s.id} name={s.name} on={s.on} preview={preview} attrs={attrs}><StepBody s={s} data={data} edit={edit} /></SwitchRow>;
  }
  return <li {...attrs}><StepBody s={s} data={data} edit={edit} /></li>;
}

/**
 * Setup · Playbook › Conversation flow (steps manager WP1, brief section D): the company's conversation as one ordered
 * list of steps. How a conversation ends; each step with its number (when on), name, goal, state, when it ends and what
 * belongs to it (linked to the part that holds it); "At any time"; testing on the side. The flow check's alert sits at
 * the top, under the draft bar (the shell's notice slot).
 *
 * Read only unless the server switch FLOW_EDIT_ENABLED is on (WP2, read here on the server): then each step's name opens
 * its editor (/flow/<step>), Understand and Recommend have a switch on their row (the strip under the row says what
 * changes, with Undo and Save), "Standard flow" becomes "Back to the standard flow" once something is stored, a flow
 * that cannot be read offers "Start again from the standard flow", and the check's notes show under their step. Off,
 * this page is WP1's read-only screen, with no control.
 *
 * With the server switch SETUP_MAP_ENABLED on (setup map M2): a switch Steps | Map at the top (URL `view`); Map shows
 * the setup map (flow/map/map.tsx) full width, with the part menu folded away. Off: no switch, `view=map` is Steps,
 * and the page is exactly the one above.
 */
export default async function FlowPage({ params, searchParams }: { params: Promise<{ account: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { account: slug } = await params;
  const access = await requireAccount(slug);
  const data = await loadPlaybook(access);
  const p = data.draft.playbook;
  const editing = flowEditEnabled();
  const mapOn = setupMapEnabled();
  const v = flowView(p, { questionsInSteps: editing });
  const sp = editing || mapOn ? await searchParams : {};
  const name = (id: string) => v.steps.find((s) => s.id === id)?.name ?? id;
  const readable = flowReadable(p);
  const notesAt = editing ? flowNotesByStep(p, { questions: true }) : [];
  const rowEdit = (s: FlowViewStep): RowEdit | null => (editing ? {
    href: `${data.hrefs.flow}/${s.id}`,
    switchable: readable && (s.state === "on" || s.state === "off"),
    notes: notesAt.filter((n) => n.step === s.id),
  } : null);
  // A company that takes calls, with a draft flow or a moved question calls cannot run: Voice's reason, as Make live would refuse it
  // (lib/agent/service.ts makeLiveCallsProblem; null for the standard flow with no moved question, or a company that
  // takes no calls).
  const callsReason = makeLiveCallsProblem({ flow: p.flow, fields: p.fields, voiceSettings: data.draft.voiceSettings, takesCalls: takesCalls(access.account) });
  const aside = (
    <aside className="pb-flow-aside" data-testid="flow-aside">
      <section className="sas-panel pb-aside" aria-labelledby="pb-flow-test-h">
        <h2 className="sas-heading" id="pb-flow-test-h">{t("flow.aside.title")}</h2>
        {callsReason ? (
          <div className="sas-alert sas-alert--warning sas-small" role="status" data-testid="flow-calls">
            <Icon name="alert-triangle" /><span dir="auto">{t("flow.aside.calls", { reason: callsReason })}</span>
          </div>
        ) : null}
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
            {editing ? <strong>{a.message}</strong> : a.message}
            {a.step ? (
              editing
                ? <> <a href={`${data.hrefs.flow}/${a.step}`} data-check-open={a.step}>{t("flow.edit.open_step", { name: name(a.step) })}</a></>
                : <> <a href={`#flow-step-${a.step}`}>{t("flow.check.go_to_step", { name: name(a.step) })}</a></>
            ) : null}
          </span>
        ))}
        {editing && !readable ? (
          <span><ResetFlow slug={access.account.slug} label="flow.edit.start_again" confirmText="flow.edit.start_again_confirm" testId="flow-start-again" /></span>
        ) : null}
      </span>
    </div>
  ) : null;
  if (flowViewParam(sp, mapOn) === "map") {
    const [pieces, knowledge] = await Promise.all([analysisPieces(appDb, access.account.id, access.account.slug), approvedFactCount(appDb, access.account.id)]);
    const mv = setupMapView(p, pieces, { knowledge });
    return (
      <PartShell data={data} part="flow" notice={checkAlert} wide>
        <ViewSwitch flow={data.hrefs.flow} current="map" />
        <SetupMap view={mv} state={mapState(mv, sp)} hrefs={{ flow: data.hrefs.flow, sources: `${data.base}/setup/sources`, knowledge: `${data.base}/setup/knowledge`, draft: `${data.home}/draft` }} />
      </PartShell>
    );
  }
  const saved = editing && typeof sp.saved === "string" ? (
    <div className="sas-alert sas-alert--success" role="status" data-testid="flow-saved"><Icon name="check-circle" /><span>{t("playbook.saved")}</span></div>
  ) : null;
  const stored = flowStored(p);
  return (
    <PartShell data={data} part="flow" notice={<>{saved}{checkAlert}</>} preview={aside}>
      {mapOn ? <ViewSwitch flow={data.hrefs.flow} current="steps" /> : null}
      <div className="pb-rows__note pb-flow__ending" data-testid="flow-ending">
        <span><strong>{t("flow.ending.label")}</strong> {t("flow.ending.paid_on_call")}</span>
        {editing ? (
          stored
            ? <ResetFlow slug={access.account.slug} label="flow.edit.back_to_standard" confirmText="flow.edit.back_to_standard_confirm" testId="flow-back-to-standard" />
            : <span className="sas-pill" data-testid="flow-standard">{t("flow.standard")}</span>
        ) : v.standard ? <span className="sas-pill" data-testid="flow-standard">{t("flow.standard")}</span> : null}
      </div>
      <ol className="pb-flow" aria-label={t("flow.steps")} data-testid="flow-steps">
        {v.steps.map((s) => {
          const edit = rowEdit(s);
          return <StepRow key={s.id} s={s} data={data} edit={edit} slug={access.account.slug} preview={edit?.switchable ? flowSwitchPreview(p, s.id) : null} />;
        })}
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
      {!editing && v.check.notes.length ? (
        <div className="pb-rows__note sas-small pb-flow__note" data-testid="flow-notes">
          <Icon name="info" />
          <span>{v.check.notes.join(" ")}</span>
        </div>
      ) : null}
      {editing && notesAt.some((n) => n.step === null) ? (
        <div className="pb-rows__note" data-testid="flow-notes"><FlowNotes notes={notesAt.filter((n) => n.step === null)} /></div>
      ) : null}
    </PartShell>
  );
}
