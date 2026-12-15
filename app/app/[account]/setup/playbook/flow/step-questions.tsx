"use client";

import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/sas/icon";
import { t, type MessageKey } from "@/lib/i18n";
import type { FlowStepEditor, QuestionRow } from "@/lib/agent/flow-view";
import type { QuestionNeed, StepQuestionChange } from "@/lib/agent/playbook-save";
import type { SalesStageId } from "@/lib/sales-core/stages";
import type { PlaybookPart } from "@/lib/agent/playbook-parts";
import { AddRow, EditRow, OtherErrors, PartRows, useRowSave, useRows, type ErrorOf, type RowRefusal } from "../row";
import { SortHelp, useSortable } from "../sortable";
import { enterSaves, growProps } from "../parts";
import { saveStepQuestionAction } from "../actions";
import { IfNoAnswerField, IfNoAnswerRead, type IfNoAnswer } from "../if-no-answer";

/**
 * "What to find out" in the step editor (steps manager WP4, UX board "a question belongs to a step"): the step's
 * questions as one sortable list. Each row: the question, its example, a tag (Needed for the quote / Helps the pitch /
 * Not kept as a fact; Filled in the order form under the Order form step) and a ⋮ menu: Edit / Move to another step ▸
 * (a menu of the steps before the quote, never a drag between steps) / Remove; on a phone also Move up / Move down.
 * Wide screens: a drag handle and ↑ / ↓ buttons. "Add a question" at the end. Every change is ONE save through
 * saveStepQuestionAction (the server checks access, the switch and every rule again); the page refreshes after it.
 * The editor uses the fields What it asks had: the question, an example question, what it is for.
 */

const TAG: Record<QuestionNeed, MessageKey> = {
  quote: "flow.edit.need_quote", pitch: "flow.edit.need_pitch", extra: "flow.q.tag.extra", form: "flow.q.tag.form",
};
/** What a question in a step before the quote can be for (the Order form step's questions are order-form fields only). */
const NEEDS: QuestionNeed[] = ["quote", "pitch", "extra"];

const val = (form: FormData, name: string) => String(form.get(name) ?? "");
const aria = (id: string, msg?: string) => ({ "aria-invalid": msg ? (true as const) : undefined, "aria-describedby": msg ? `${id}-error` : undefined });
function Err({ id, msg }: { id: string; msg?: string }) {
  return msg ? <span className="sas-error" id={`${id}-error`}>{msg}</span> : null;
}

function NeedTag({ need }: { need: QuestionNeed }) {
  return (
    <span className="pb-q__tag">
      <span className={`sas-pill${need === "quote" ? " sas-pill--info" : ""}`} data-q-tag={need}>{t(TAG[need])}</span>
    </span>
  );
}

/** The question's fields: the question, an example question (not for an extra question), what it is for. */
function QuestionEditor({ at, errAt, q, form, e, takesCalls }: { at: string; errAt: string; q: Pick<QuestionRow, "label" | "example" | "need" | "ifNoAnswer">; form: boolean; e: ErrorOf; takesCalls: boolean }) {
  const [need, setNeed] = useState<QuestionNeed>(q.need);
  const [noAnswer, setNoAnswer] = useState<IfNoAnswer>(q.ifNoAnswer ?? "assume");
  const labelErr = e(`${errAt}.label`);
  return (
    <>
      <label className="sas-input-label" htmlFor={`pb-${at}.label`}>{t("playbook.field.label")}</label>
      <input className="sas-input pb-fit-name" id={`pb-${at}.label`} name="label" maxLength={need === "extra" ? 160 : 60} defaultValue={q.label} dir="auto" {...aria(`pb-${at}.label`, labelErr)} />
      <Err id={`pb-${at}.label`} msg={labelErr} />
      {need === "extra" ? null : (
        <>
          <label className="sas-input-label" htmlFor={`pb-${at}.example`}>{t("playbook.field.example")}</label>
          <textarea
            className="sas-textarea pb-grow pb-fit-line" id={`pb-${at}.example`} name="example" rows={1} maxLength={200} defaultValue={q.example} dir="auto"
            placeholder={t("playbook.field.example_placeholder")} onKeyDown={enterSaves} {...growProps()} {...aria(`pb-${at}.example`, e(`${errAt}.example`))}
          />
          <Err id={`pb-${at}.example`} msg={e(`${errAt}.example`)} />
        </>
      )}
      {form ? <input type="hidden" name="need" value="form" /> : (
        <>
          <label className="sas-input-label" htmlFor={`pb-${at}.need`}>{t("flow.q.need")}</label>
          <select className="sas-select pb-fit-name" id={`pb-${at}.need`} name="need" value={need} onChange={(ev) => setNeed(ev.target.value as QuestionNeed)} data-q-need="">
            {NEEDS.map((n) => <option key={n} value={n}>{t(TAG[n])}</option>)}
          </select>
          {need === "extra" ? <span className="sas-hint" data-q-extra-hint="">{t("flow.q.extra_hint")}</span> : null}
          {/* "If the buyer does not answer" (design 2C, M1): only for a question needed for the quote. */}
          {need === "quote" ? <IfNoAnswerField at={at} value={noAnswer} onChange={setNoAnswer} takesCalls={takesCalls} error={e(`${errAt}.ifNoAnswer`)} /> : null}
        </>
      )}
    </>
  );
}

/** A question as the form holds it; with no name it is refused at the row, as What it asks refused it. */
function itemOf(form: FormData, errAt: string): { label: string; need: QuestionNeed; example?: string; ifNoAnswer?: IfNoAnswer } | RowRefusal {
  const label = val(form, "label");
  if (!label.trim()) return { refuse: { [`${errAt}.label`]: t("playbook.field.name_required") } };
  const need = (val(form, "need") || "quote") as QuestionNeed;
  const noAnswer = val(form, "ifNoAnswer");
  return {
    label, need, ...(need === "extra" ? {} : { example: val(form, "example") }),
    ...(need === "quote" && (noAnswer === "assume" || noAnswer === "must_have") ? { ifNoAnswer: noAnswer } : {}),
  };
}

/** The ⋮ menu of one question: Edit, Move up / Move down (phone), Move to another step ▸, Remove. */
function QuestionMenu({ id, q, step, targets, onEdit, initialOpen = null }: {
  id: string; q: QuestionRow; step: SalesStageId; targets: { id: SalesStageId; name: string }[]; onEdit: () => void;
  /** The menu's state on first render (render tests and screenshots). */
  initialOpen?: "menu" | "steps" | null;
}) {
  const [open, setOpen] = useState<"menu" | "steps" | null>(initialOpen);
  const ref = useRef<HTMLSpanElement>(null);
  const save = useRowSave(() => setOpen(null));
  useEffect(() => {
    if (!open) return;
    const away = (ev: MouseEvent) => { if (ref.current && !ref.current.contains(ev.target as Node)) setOpen(null); };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);
  const run = (change: StepQuestionChange) => save.run(change);
  const item = (label: string, onClick: () => void, attrs: Record<string, string> = {}, cls = "") => (
    <button type="button" role="menuitem" className={`pb-q-menu__item${cls}`} onClick={onClick} disabled={save.pending} {...attrs}>{label}</button>
  );
  return (
    <span className="pb-q-menu" ref={ref} onKeyDown={(ev) => { if (ev.key === "Escape" && open) { ev.stopPropagation(); setOpen(null); } }}>
      <button
        type="button" className="pb-icon-btn pb-q-menu__btn" aria-haspopup="menu" aria-expanded={open !== null} aria-controls={`${id}-menu`}
        aria-label={t("flow.q.menu", { what: q.label })} title={t("flow.q.menu", { what: q.label })} onClick={() => setOpen(open ? null : "menu")} data-q-menu=""
      >
        <Icon name={save.pending ? "loader" : "ellipsis"} />
      </button>
      {open === "menu" ? (
        <span className="pb-q-menu__pop" role="menu" id={`${id}-menu`} data-q-menu-open="">
          {item(t("flow.q.edit"), () => { setOpen(null); onEdit(); }, { "data-q-edit": "" })}
          {q.pos > 0 ? item(t("flow.q.up"), () => run({ op: "order", step, ref: q.ref, to: q.pos - 1 }), { "data-q-up": "" }, " pb-q-menu__item--phone") : null}
          {q.pos < q.of - 1 ? item(t("flow.q.down"), () => run({ op: "order", step, ref: q.ref, to: q.pos + 1 }), { "data-q-down": "" }, " pb-q-menu__item--phone") : null}
          {targets.length ? (
            <button type="button" role="menuitem" aria-haspopup="menu" className="pb-q-menu__item pb-q-menu__item--sub" onClick={() => setOpen("steps")} disabled={save.pending} data-q-move="">
              <span>{t("flow.q.move")}</span><Icon name="chevron-right" />
            </button>
          ) : null}
          {item(t("flow.q.remove"), () => run({ op: "remove", step, ref: q.ref }), { "data-q-remove": "" }, " pb-q-menu__item--danger")}
        </span>
      ) : open === "steps" ? (
        <span className="pb-q-menu__pop" role="menu" id={`${id}-menu`} aria-label={t("flow.q.move")} data-q-steps="">
          <button type="button" role="menuitem" className="pb-q-menu__item pb-q-menu__item--back" onClick={() => setOpen("menu")}><Icon name="chevron-left" />{t("flow.q.back")}</button>
          {targets.map((s) => item(t("flow.q.move_to", { name: s.name }), () => run({ op: "move", step, ref: q.ref, to: s.id }), { "data-q-move-to": s.id }))}
        </span>
      ) : null}
      {save.errors ? <span className="pb-row__cmd-error"><OtherErrors errors={save.errors} own={[]} /></span> : null}
    </span>
  );
}

/**
 * ↑ / ↓ beside a question on wide screens (one `order` save each). The first question's ↑ and the last one's ↓ stay in
 * place, marked aria-disabled (still focusable and announced, so the row's controls do not shift); a click does nothing.
 */
function UpDown({ q, step }: { q: QuestionRow; step: SalesStageId }) {
  const save = useRowSave(() => {});
  const first = q.pos === 0;
  const last = q.pos >= q.of - 1;
  return (
    <span className="pb-q__updown">
      <button
        type="button" className="pb-icon-btn" disabled={save.pending} aria-disabled={first || undefined} aria-label={`${t("flow.q.up")}: ${q.label}`} title={t("flow.q.up")}
        onClick={() => { if (!first) save.run({ op: "order", step, ref: q.ref, to: q.pos - 1 }); }} data-q-up-btn=""
      ><Icon name="arrow-up" /></button>
      <button
        type="button" className="pb-icon-btn" disabled={save.pending} aria-disabled={last || undefined} aria-label={`${t("flow.q.down")}: ${q.label}`} title={t("flow.q.down")}
        onClick={() => { if (!last) save.run({ op: "order", step, ref: q.ref, to: q.pos + 1 }); }} data-q-down-btn=""
      ><Icon name="arrow-down" /></button>
    </span>
  );
}

const rowId = (q: QuestionRow) => ("field" in q.ref ? `q.field.${q.ref.field}` : `q.extra.${q.ref.extra}`);

function QuestionList({ step, board, menu, takesCalls }: { step: SalesStageId; board: NonNullable<FlowStepEditor["board"]>; menu?: Initial["menu"]; takesCalls: boolean }) {
  const rows = useRows();
  const items = board.items;
  const sortSave = useRowSave(() => {});
  const sort = useSortable({
    count: items.length, busy: sortSave.pending || rows.open !== null, helpId: "pb-q-sort-help",
    what: (i) => items[i]?.label ?? "",
    onMove: (from, to) => {
      const a = items[from];
      const b = items[to];
      // A question moves among the questions of its own kind (kept facts, or extra questions), never between steps.
      if (!a || !b || (a.need === "extra") !== (b.need === "extra")) return;
      sortSave.run({ op: "order", step, ref: a.ref, to: b.pos });
    },
  });
  return (
    <>
      <SortHelp id="pb-q-sort-help" announce={sort.announce} />
      <div className="pb-sortable pb-q-list" ref={sort.listRef} role="list" aria-labelledby="pb-step-find-h" data-dragging={sort.dragging !== null ? "" : undefined} data-testid="step-questions">
        {items.map((q, i) => {
          const id = rowId(q);
          return (
            <div key={id} role="listitem" data-sort-row="" className="pb-sortable__item" data-q={id} data-q-need={q.need}>
              <EditRow
                id={id} label={q.label} item={{ what: q.label }} editable={false} own={[q.at]}
                lead={<button {...sort.handleProps(i)} className="pb-handle pb-q__handle"><span className="pb-handle__dots" aria-hidden="true" /></button>}
                read={(
                  <span className="sas-stack-2" style={{ gap: 2 }}>
                    <span dir="auto">{q.label}</span>
                    {q.need === "extra"
                      ? <span className="sas-small pb-muted" data-q-extra-note="">{t("flow.q.extra_hint")}</span>
                      : q.example.trim() ? <span className="sas-small" dir="auto" data-example="">{t("playbook.field.example_read", { text: q.example })}</span> : null}
                    {q.need === "quote" ? <IfNoAnswerRead value={q.ifNoAnswer} takesCalls={takesCalls} /> : null}
                  </span>
                )}
                aside={<><NeedTag need={q.need} /><UpDown q={q} step={step} /></>}
                editor={(e) => <QuestionEditor at={id} errAt={q.at} q={q} form={board.form} e={e} takesCalls={takesCalls} />}
                toChange={(form) => {
                  const item = itemOf(form, q.at);
                  return "refuse" in item ? item : { op: "edit", step, ref: q.ref, item };
                }}
                extra={<QuestionMenu id={id} q={q} step={step} targets={board.targets} onEdit={() => rows.setOpen(id)} initialOpen={menu?.id === id ? menu.at : null} />}
                after={sortSave.pending ? <span className="sas-small pb-pending" role="status">{t("playbook.sort.saving")}</span> : sortSave.errors ? <OtherErrors errors={sortSave.errors} own={[]} /> : null}
              />
            </div>
          );
        })}
      </div>
    </>
  );
}

/** What is open on first render (render tests and screenshots): a row's editor or "Add a question", a row's menu. */
type Initial = { open?: string; menu?: { id: string; at: "menu" | "steps" } };

/** The whole "What to find out" section of a step. */
export function StepQuestions({ slug, step, hrefs, board, initial, takesCalls = false }: {
  slug: string; step: SalesStageId; hrefs: Record<PlaybookPart, string>; board: NonNullable<FlowStepEditor["board"]>; initial?: Initial;
  /** The company takes calls (lib/agent/service.ts takesCalls): a "Must have" question then shows the calls note. */
  takesCalls?: boolean;
}) {
  const n = board.items.length;
  // A new question is the playbook's next field (its errors are keyed by that place), or the step's next extra question.
  const errAt = `field.${board.total}`;
  return (
    <PartRows slug={slug} part="flow" hrefs={hrefs} save={saveStepQuestionAction} edit={initial?.open ?? null}>
      {board.form ? <span className="sas-small pb-q__form-note" data-q-form-note="">{t("flow.q.form_note")}</span> : null}
      {n ? <QuestionList step={step} board={board} menu={initial?.menu} takesCalls={takesCalls} /> : <div className="pb-row pb-row--wide"><span className="pb-muted" data-q-empty="">{t("flow.q.empty")}</span></div>}
      <AddRow
        id="q.add" label={t("flow.q.add")} own={[errAt, "fields", `stages.${step}.questions`]}
        editor={(e) => <QuestionEditor at="q.new" errAt={errAt} q={{ label: "", example: "", need: board.form ? "form" : "quote" }} form={board.form} e={e} takesCalls={takesCalls} />}
        toChange={(form) => {
          const item = itemOf(form, errAt);
          return "refuse" in item ? item : { op: "add", step, item };
        }}
      />
    </PartRows>
  );
}
