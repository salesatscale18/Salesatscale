"use client";

import { createContext, useContext, useEffect, useId, useRef, useState, useTransition, type ReactNode } from "react";
import { Icon } from "@/components/sas/icon";
import { buttonClass } from "@/components/sas/primitives";
import { InfoTip } from "@/components/sas/info-tip";
import { t } from "@/lib/i18n";
import type { PlaybookChange, StepQuestionChange } from "@/lib/agent/playbook-save";
import { partOfKey, type PlaybookPart } from "@/lib/agent/playbook-parts";
import { savePlaybookRowAction } from "./actions";
import { PART_LABEL } from "./summaries";
import { shouldTakeFocus, type FocusRequest } from "./focus";
import "./playbook.css";

/**
 * What a part's rows share: the account, the part links, which row is open (one at a time), and where keyboard
 * focus goes after a save (`focusTo`): the saved row's edit control, the new row's after an add, the next row's
 * (or the Add button) after a delete. Rows are keyed by their text, so the saved row is often a new element.
 */
type RowsCtx = {
  slug: string; part: PlaybookPart; hrefs: Record<PlaybookPart, string>; open: string | null; setOpen: (id: string | null) => void;
  focusWant: FocusRequest | null; focusTo: (id: string | null) => void;
  /** The rows' save (default: the part's row action); a step's questions save through their own action (WP4). */
  save?: RowSave;
};

/** One change a row sends: a part's change, or (a step's questions, WP4) a question change. */
export type RowChange = PlaybookChange | StepQuestionChange;
export type RowSave = (slug: string, change: RowChange) => Promise<{ ok: true } | { ok: false; errors: Record<string, string> }>;
const Ctx = createContext<RowsCtx | null>(null);

/** `edit`: the row to open first (a link such as `limits?edit=handOffWhen`). */
export function PartRows({ slug, part, hrefs, edit, children, save }: { slug: string; part: PlaybookPart; hrefs: Record<PlaybookPart, string>; edit?: string | null; children: ReactNode; save?: RowSave }) {
  const [open, setOpenState] = useState<string | null>(edit ?? null);
  const [focusWant, setFocusWant] = useState<FocusRequest | null>(null);
  const setOpen = (id: string | null) => { if (id !== null) setFocusWant(null); setOpenState(id); };
  const focusTo = (id: string | null) => setFocusWant(id ? { id, at: Date.now() } : null);
  return <Ctx.Provider value={{ slug, part, hrefs, open, setOpen, focusWant, focusTo, save }}><div className="pb-rows">{children}</div></Ctx.Provider>;
}

export function useRows(): RowsCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error("Playbook rows need PartRows.");
  return c;
}

export type ErrorOf = (key: string) => string | undefined;

/** A row's save refused before it is sent (an empty Add): the message per input key, shown at the row. */
export type RowRefusal = { refuse: Record<string, string> };

/**
 * Moves focus to this element when the rows asked for it (`focusTo(id)`), and again when the refreshed rows
 * replace the element while focus is lost (focus.ts shouldTakeFocus); a request older than 5 s is ignored.
 */
export function useFocusTarget(id: string, ref: { current: HTMLElement | null }, active = true) {
  const c = useRows();
  const want = c.focusWant;
  useEffect(() => {
    if (!active || !ref.current || !shouldTakeFocus(want, id, Date.now(), document.activeElement, document.body)) return;
    ref.current.focus();
    if (want) want.done = true;
  });
}

/** Errors of keys this row owns (`never.2`, `agentNameLocal.he`, …). */
const owns = (own: readonly string[], key: string) => own.some((o) => key === o || key.startsWith(`${o}.`));

/** A refused save: the row's own errors inline; anything else names its part and links there. */
export function OtherErrors({ errors, own }: { errors: Record<string, string>; own: readonly string[] }) {
  const c = useRows();
  const other = Object.entries(errors).filter(([k]) => !owns(own, k));
  if (!other.length) return null;
  return (
    <div className="sas-alert sas-alert--danger pb-row__alert" role="alert" tabIndex={-1} data-row-error="">
      <Icon name="alert-triangle" />
      <span className="sas-stack-2" style={{ gap: 4 }}>
        {other.map(([k, msg]) => {
          const part = partOfKey(k);
          return (
            <span key={k}>
              {part ? <>{t("playbook.row.other_part", { part: t(PART_LABEL[part]) })} {msg} <a href={c.hrefs[part]}>{t("playbook.row.open_part", { part: t(PART_LABEL[part]) })}</a></> : msg}
            </span>
          );
        })}
      </span>
    </div>
  );
}

/**
 * Runs one change through the row action, with pending state and the refusal
 * kept for the row. `onFail`: also told when the change was refused (a move
 * puts the row back).
 */
export function useRowSave(onDone: () => void, onFail?: () => void) {
  const c = useRows();
  const [pending, start] = useTransition();
  const [errors, setErrors] = useState<Record<string, string> | null>(null);
  const run = (change: RowChange | null) => {
    if (!change) return;
    start(async () => {
      try {
        const r = c.save ? await c.save(c.slug, change) : await savePlaybookRowAction(c.slug, change as PlaybookChange);
        if (r.ok) { setErrors(null); onDone(); } else { setErrors(r.errors); onFail?.(); }
      } catch {
        setErrors({ form: t("playbook.row.failed") });
        onFail?.();
      }
    });
  };
  return { pending, errors, setErrors, run };
}

/**
 * One line of a part, read first (board PlaybookAgent): the label, the current
 * value and "Change". Changing opens the row's fields only (sized to their
 * content) with Save / Cancel; Save sends ONE change and stays open with the
 * error at the row when it is refused. Focus moves into the fields on open and
 * back to "Change" on close. `extra`: more buttons in the read state (Remove).
 */
export function EditRow({ id, label, read, editor, toChange, own, hint, readHint, info, infoLabel, infoWide, wide, changeLabel, extra, editable = true, item, lead, aside, rowAttrs, after, focusAfter, keepRead }: {
  id: string;
  label: ReactNode;
  read: ReactNode;
  /**
   * `read` stays as the row's header while it is open, and the fields open under it (an offer: Change edits its
   * numbers, not its name). Without it the fields take the read value's place (a list item edits its own text).
   */
  keepRead?: boolean;
  /** The fields; `e(key)` gives the row's own error for an input (also for aria-invalid). */
  editor?: (e: ErrorOf) => ReactNode;
  /** The change to save from the row's form; null keeps it open (nothing to save); a refusal shows its message at the row. */
  toChange?: (form: FormData) => RowChange | null | RowRefusal;
  /** Where focus goes after a successful save (default: this row's edit control; an Add row: the new row's). */
  focusAfter?: string;
  /** Error keys this row owns (shown inline); others name their part. */
  own?: readonly string[];
  /** The full helper: shown only while the row is open. */
  hint?: ReactNode;
  /** One fact line under the value in the read state, only where it must stay visible (Limits' hand-over). */
  readHint?: ReactNode;
  /** The row's explanation, behind an (i) after the label (owner, 26 Nov: no grey lines in the read state). */
  info?: ReactNode;
  /** The label as text for the (i)'s name, when `label` is not a string. */
  infoLabel?: string;
  infoWide?: boolean;
  /** No label column: the value takes the row (list items). */
  wide?: boolean;
  changeLabel?: string;
  extra?: ReactNode;
  editable?: boolean;
  /** A list item (boards PlaybookOpening2, PlaybookAsks, PlaybookObjections): "Change" is a pencil icon labelled with this text. */
  item?: { what: string };
  /** Before the value in the read state (a drag handle). */
  lead?: ReactNode;
  /** Between the value and the buttons in the read state (Default, Make default, a role tag). */
  aside?: ReactNode;
  /** On the row element (drag and drop: its position). */
  rowAttrs?: Record<string, string | number | undefined>;
  /** Under the row in the read state (a move's pending line or refusal). */
  after?: ReactNode;
}) {
  const c = useRows();
  const open = c.open === id;
  const changeRef = useRef<HTMLButtonElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const wasOpen = useRef(false);
  const close = () => c.setOpen(null);
  const { pending, errors, setErrors, run } = useRowSave(() => { close(); c.focusTo(focusAfter ?? id); });
  const labelId = useId();
  useFocusTarget(id, changeRef, !open);

  useEffect(() => {
    if (open) formRef.current?.querySelector<HTMLElement>("input:not([type=hidden]), textarea, select, button")?.focus();
    else if (wasOpen.current) changeRef.current?.focus();
    wasOpen.current = open;
  }, [open]);
  useEffect(() => {
    if (errors) formRef.current?.querySelector<HTMLElement>("[aria-invalid=true], [data-row-error]")?.focus();
  }, [errors]);

  const ownKeys = own ?? [];
  const e: ErrorOf = (key) => (errors && owns(ownKeys, key) ? errors[key] : undefined);
  return (
    <div className={`pb-row${wide || item ? " pb-row--wide" : ""}${item ? " pb-row--item" : ""}`} data-row={id} data-open={open ? "" : undefined} data-keep-read={keepRead ? "" : undefined} aria-busy={pending || undefined} data-info-scope="" {...rowAttrs}>
      {wide || item ? <span className="sas-sr" id={labelId}>{label}</span> : info ? (
        <span className="pb-row__label pb-row__label--info"><span id={labelId}>{label}</span><InfoTip label={infoLabel ?? String(label)} wide={infoWide}>{info}</InfoTip></span>
      ) : <span className="pb-row__label" id={labelId}>{label}</span>}
      {item && lead !== undefined ? <span className="pb-row__lead">{open ? null : lead}</span> : null}
      <div className="pb-row__value">
        {open && editor ? (
          <>
          {keepRead ? <div className="pb-row__head">{read}</div> : null}
          <form
            ref={formRef} className={`pb-row__form${keepRead ? " pb-row__form--under" : ""}`} aria-labelledby={labelId} noValidate
            onSubmit={(ev) => {
              ev.preventDefault();
              const change = toChange?.(new FormData(ev.currentTarget)) ?? null;
              if (change && "refuse" in change) setErrors(change.refuse);
              else run(change);
            }}
            onKeyDown={(ev) => { if (ev.key === "Escape") { ev.preventDefault(); setErrors(null); close(); } }}
          >
            {editor(e)}
            {hint ? <span className="sas-hint">{hint}</span> : null}
            {errors ? <OtherErrors errors={errors} own={ownKeys} /> : null}
            <span className="pb-row__buttons">
              <button type="submit" className={buttonClass("primary", "sm")} disabled={pending}>{pending ? t("playbook.saving") : t("playbook.row.save")}</button>
              <button type="button" className={buttonClass("secondary", "sm")} disabled={pending} onClick={() => { setErrors(null); close(); }}>{t("playbook.row.cancel")}</button>
            </span>
          </form>
          </>
        ) : (
          <>
            {read}
            {readHint ? <span className="sas-small pb-row__fact">{readHint}</span> : null}
          </>
        )}
      </div>
      {!open ? (
        <span className="pb-row__actions" data-info-avoid="">
          {aside}
          {editable && editor ? (
            item ? (
              <button ref={changeRef} type="button" className="pb-icon-btn" onClick={() => c.setOpen(id)} aria-label={t("playbook.row.edit", { what: item.what })} title={t("playbook.row.change")}><Icon name="pencil" /></button>
            ) : (
              <button ref={changeRef} type="button" className="pb-link" onClick={() => c.setOpen(id)} aria-describedby={labelId}>{changeLabel ?? t("playbook.row.change")}</button>
            )
          ) : null}
          {extra}
        </span>
      ) : null}
      {!open && after ? <div className="pb-row__after">{after}</div> : null}
    </div>
  );
}

/**
 * A button in a read row that saves one change at once (Remove), with its own
 * pending state and the refusal shown at the row.
 */
export function RowCommand({ change, label, ariaLabel, confirmText, focusAfter }: { change: PlaybookChange; label: string; ariaLabel?: string; confirmText?: string; focusAfter?: string }) {
  const c = useRows();
  const { pending, errors, run } = useRowSave(() => { if (focusAfter) c.focusTo(focusAfter); });
  return (
    <>
      <button
        type="button" className="pb-link pb-link--muted" disabled={pending} aria-label={ariaLabel}
        onClick={() => { if (!confirmText || window.confirm(confirmText)) run(change); }}
      >
        {pending ? t("playbook.saving") : label}
      </button>
      {errors ? <span className="pb-row__cmd-error"><OtherErrors errors={errors} own={[]} /></span> : null}
    </>
  );
}

/** "Add …": a button that opens an empty editor at the end of a list. */
export function AddRow({ id, label, editor, toChange, own, disabled, note, newId }: {
  id: string; label: string; editor: (e: ErrorOf) => ReactNode; toChange: (form: FormData) => RowChange | null | RowRefusal; own: readonly string[];
  /** The id of the row an add creates: focus goes to its edit control after the save. */
  newId?: string;
  /** The list is full: the button is off and `note` says why. */
  disabled?: boolean;
  note?: ReactNode;
}) {
  const c = useRows();
  const addRef = useRef<HTMLButtonElement>(null);
  useFocusTarget(id, addRef, c.open !== id);
  if (c.open !== id) {
    return (
      <div className="pb-row pb-row--add">
        <button ref={addRef} type="button" className={buttonClass("secondary", "sm")} onClick={() => c.setOpen(id)} disabled={disabled} data-add={id}><Icon name="plus" />{label}</button>
        {note ? <span className="sas-small pb-row__note">{note}</span> : null}
      </div>
    );
  }
  return <EditRow id={id} label={label} read={null} editor={editor} toChange={toChange} own={own} wide focusAfter={newId ?? id} />;
}
