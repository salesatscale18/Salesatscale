"use client";

/**
 * The interactive parts of the test lab's versions (./versions.tsx; owner's UX review, 4 Dec):
 * - SaveVersionDialog: Save version's small dialog (optional name, Save, the quiet "Save and make live", which asks
 *   first), or a disabled secondary button with its reason when the draft is the same as live.
 * - VersionRow: one compact row; its "⋯" menu (real buttons, 44px target) with Compare with live, Make live,
 *   Start from this version and Rename. Make live and Start from ask first in a small inline dialog under the row;
 *   Rename edits the name in the row (Enter saves, Esc cancels, the count shows near the 40-character limit).
 * Every step submits a server action (./actions.ts), which checks the account and the version again.
 */
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { Button, buttonClass } from "@/components/sas/primitives";
import { Icon } from "@/components/sas/icon";
import { t } from "@/lib/i18n";
import { VERSION_NAME_MAX } from "@/lib/agent/version-label";
import { makeLiveAction, publishAction, renameVersionAction, saveVersionAction, startFromVersionAction, undoMakeLiveAction } from "./actions";

/** The name count shows from this many characters (near the limit). */
const COUNT_FROM = VERSION_NAME_MAX - 10;

function Hidden({ slug, versionId, extra }: { slug: string; versionId?: string; extra?: Record<string, string> }) {
  return (
    <>
      <input type="hidden" name="slug" value={slug} />
      {versionId ? <input type="hidden" name="versionId" value={versionId} /> : null}
      {Object.entries(extra ?? {}).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
    </>
  );
}

/** Closes on Escape and on a click outside `ref`. */
function useDismiss(open: boolean, ref: RefObject<HTMLElement | null>, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) close(); };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => { document.removeEventListener("keydown", onKey); document.removeEventListener("mousedown", onDown); };
  }, [open, ref, close]);
}

function NameCount({ n, id }: { n: number; id: string }) {
  return n >= COUNT_FROM ? <span className="sas-small lab-ver-count" id={id} aria-live="polite">{t("lab.version_name_count", { n, max: VERSION_NAME_MAX })}</span> : null;
}

/** A version's own wording, before Make live (owner, 15 Dec 2026: a reminder to try it in the test lab, never a lock). */
export function OwnTextReminder({ note }: { note: string | null | undefined }) {
  return note ? <span className="sas-small" data-own-text-reminder="">{note}</span> : null;
}

/**
 * Page head: Save version. `blocked`: the reason it is off (the draft is the same as live). `ownTextNote`: the reminder
 * shown with Make live when the draft says a setting in the company's own words.
 */
export function SaveVersionDialog({ slug, draftVersion, name, blocked, ownTextNote = null }: { slug: string; draftVersion: number; name: string | null; blocked: string | null; ownTextNote?: string | null }) {
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState(false);
  const [value, setValue] = useState(name ?? "");
  const ref = useRef<HTMLDivElement>(null);
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const close = () => { setOpen(false); setAsking(false); };
  useDismiss(open, ref, close);
  if (blocked) {
    return (
      <span className="lab-ver-save lab-ver-save--off" data-save-version="" data-save-off="">
        <button type="button" className={buttonClass("secondary")} disabled aria-describedby={`${uid}-why`}><Icon name="bookmark" />{t("lab.save_version")}</button>
        <span className="sas-small" id={`${uid}-why`}>{blocked}</span>
      </span>
    );
  }
  return (
    <div className="lab-ver-save" ref={ref} data-save-version="">
      <button type="button" className={buttonClass("primary")} aria-expanded={open} aria-controls={`${uid}-dialog`} onClick={() => (open ? close() : setOpen(true))}>
        <Icon name="bookmark" />{t("lab.save_version")}
      </button>
      {open ? (
        <form action={saveVersionAction} id={`${uid}-dialog`} className="lab-ver-pop sas-stack-2" role="dialog" aria-label={t("lab.save_version")} data-save-dialog="">
          <Hidden slug={slug} />
          {/* Kept in the form while asking (the name is sent with Make live); hidden by style, since .sas-stack-2 overrides [hidden]. */}
          <div className="sas-stack-2" style={asking ? { display: "none" } : undefined}>
            <span className="sas-small">{t("lab.save_version_help", { version: draftVersion })}</span>
            <label className="sas-input-label" htmlFor={`${uid}-name`}>{t("lab.version_name")}</label>
            <input
              className="sas-input" id={`${uid}-name`} name="name" value={value} onChange={(e) => setValue(e.target.value)} maxLength={VERSION_NAME_MAX}
              autoComplete="off" autoFocus placeholder={t("lab.version_name_placeholder")} aria-describedby={`${uid}-count`}
            />
            <NameCount n={value.length} id={`${uid}-count`} />
            <div className="lab-ver-pop__actions">
              <Button type="submit" variant="primary" size="sm">{t("lab.save")}</Button>
              <button type="button" className="lab-ver-quiet" data-save-and-live="" onClick={() => setAsking(true)}>{t("lab.save_and_live")}</button>
            </div>
          </div>
          {asking ? (
            <div className="sas-stack-2" data-make-live-confirm="">
              <span>{t("lab.make_live_ask", { version: draftVersion })}</span>
              <OwnTextReminder note={ownTextNote} />
              <div className="lab-ver-pop__actions">
                <Button type="submit" variant="primary" size="sm" formAction={publishAction} autoFocus>{t("lab.make_live")}</Button>
                <Button type="button" variant="ghost" size="sm" onClick={() => setAsking(false)}>{t("common.cancel")}</Button>
              </div>
            </div>
          ) : null}
        </form>
      ) : null}
    </div>
  );
}

type Ask = "live" | "start" | null;

/** One version row. `pill`, `detail` and the label are rendered by the server; the menu and its steps live here. */
export function VersionRow({ slug, id, version, status, label, name, pill, detail, compareHref, live, draftVersion, unsaved, rowCompare, ownTextNote = null }: {
  slug: string;
  id: string;
  version: number;
  status: "draft" | "testing" | "live" | "retired";
  label: string;
  name: string | null;
  pill: ReactNode;
  detail: ReactNode;
  /** Compare with live for a saved version (the same view as the draft row's link). */
  compareHref: string | null;
  /** The draft row's own "Compare with live" link (hidden when it is the same as live). */
  rowCompare: string | null;
  live: number | null;
  /** The draft that Start from replaces (its number), and its changes since the last saved version. */
  draftVersion: number;
  unsaved: number;
  /** The Make live reminder for a version that says a setting in the company's own words. */
  ownTextNote?: string | null;
}) {
  const [menu, setMenu] = useState(false);
  const [ask, setAsk] = useState<Ask>(null);
  const [renaming, setRenaming] = useState(false);
  const [value, setValue] = useState(name ?? "");
  const menuRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const closeMenu = () => setMenu(false);
  useDismiss(menu, menuRef, closeMenu);
  const pick = (next: () => void) => { setMenu(false); next(); };
  const saved = status !== "draft";
  return (
    <li className="lab-ver-row" data-version-row={status} data-version={version}>
      <div className="lab-ver-row__main">
        {renaming ? (
          <form
            action={renameVersionAction} className="lab-ver-rename" data-rename-form=""
            onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); setRenaming(false); setValue(name ?? ""); buttonRef.current?.focus(); } }}
          >
            <Hidden slug={slug} versionId={id} />
            <span className="lab-ver-row__num">{t("lab.version", { version })}</span>
            <input
              className="sas-input lab-ver-rename__input" name="name" value={value} onChange={(e) => setValue(e.target.value)} maxLength={VERSION_NAME_MAX}
              autoFocus autoComplete="off" aria-label={t("lab.rename_label", { version })} placeholder={t("lab.version_name_placeholder")} aria-describedby={`${uid}-count`}
            />
            <NameCount n={value.length} id={`${uid}-count`} />
            <span className="sas-sr">{t("lab.rename_keys")}</span>
          </form>
        ) : (
          <span className="lab-ver-row__text">
            <span className="lab-ver-row__label" data-version-label="">{label}</span>
            {pill}
            {detail ? <span className="sas-small lab-ver-row__detail"><span aria-hidden="true">· </span>{detail}</span> : null}
            {rowCompare ? <a className="lab-ver-row__link sas-small" href={rowCompare} aria-label={t("compare.with_live_label", { version })} data-compare-with-live="">{t("compare.with_live")}</a> : null}
          </span>
        )}
        {saved ? (
          <div className="lab-ver-more-wrap" ref={menuRef}>
            <button
              ref={buttonRef} type="button" className="lab-ver-dots" aria-label={t("lab.version_menu", { version })} aria-haspopup="menu" aria-expanded={menu}
              aria-controls={`${uid}-menu`} onClick={() => setMenu(!menu)} data-version-menu=""
            >
              <Icon name="ellipsis" />
            </button>
            {menu ? (
              <div className="lab-ver-menu" role="menu" id={`${uid}-menu`} aria-label={t("lab.version_menu", { version })}>
                {compareHref ? <button type="button" role="menuitem" className="lab-ver-menu__item" onClick={() => pick(() => { window.location.href = compareHref; })} data-menu-compare=""><Icon name="layers" />{t("compare.with_live")}</button> : null}
                {status === "retired" ? <button type="button" role="menuitem" className="lab-ver-menu__item" onClick={() => pick(() => setAsk("live"))} data-menu-make-live=""><Icon name="rocket" />{t("lab.make_live")}</button> : null}
                <button type="button" role="menuitem" className="lab-ver-menu__item" onClick={() => pick(() => setAsk("start"))} data-menu-start-from=""><Icon name="copy" />{t("lab.start_from")}</button>
                <button type="button" role="menuitem" className="lab-ver-menu__item" onClick={() => pick(() => { setAsk(null); setRenaming(true); })} data-menu-rename=""><Icon name="pen" />{t("lab.rename")}</button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
      {ask === "live" ? (
        <div className="lab-ver-ask" role="dialog" aria-label={t("lab.make_live")} data-make-live-confirm="">
          <span>{t("lab.make_live_ask", { version })}</span>
          <OwnTextReminder note={ownTextNote} />
          <form action={makeLiveAction} className="lab-ver-pop__actions">
            <Hidden slug={slug} versionId={id} />
            <Button type="submit" variant="primary" size="sm" autoFocus>{t("lab.make_live")}</Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setAsk(null)}>{t("common.cancel")}</Button>
          </form>
        </div>
      ) : null}
      {ask === "start" ? (
        <div className="lab-ver-ask" role="dialog" aria-label={t("lab.start_from")} data-start-from-confirm="">
          <span>{unsaved > 0
            ? (unsaved === 1 ? t("lab.start_from_unsaved_one") : t("lab.start_from_unsaved", { n: unsaved }))
            : t("lab.start_from_ask", { version, draft: draftVersion })}</span>
          <form action={startFromVersionAction} className="lab-ver-pop__actions">
            <Hidden slug={slug} versionId={id} />
            {unsaved > 0 ? (
              <>
                <Button type="submit" variant="primary" size="sm" name="save" value="1" autoFocus>{t("lab.start_from_save")}</Button>
                <Button type="submit" variant="secondary" size="sm" name="save" value="0">{t("lab.start_from_discard")}</Button>
              </>
            ) : <Button type="submit" variant="primary" size="sm" autoFocus>{t("lab.start_from_yes", { version })}</Button>}
            <Button type="button" variant="ghost" size="sm" onClick={() => setAsk(null)}>{t("common.cancel")}</Button>
          </form>
        </div>
      ) : null}
    </li>
  );
}

/** The success notice after Make live, with Undo when another version was live before. */
export function LiveNotice({ text, slug, undoId }: { text: string; slug: string; undoId: string | null }) {
  return (
    <div className="sas-alert sas-alert--success lab-ver-toast" role="status" data-live-notice="">
      <Icon name="check-circle" />
      <span>{text}</span>
      {undoId ? (
        <form action={undoMakeLiveAction} className="lab-ver-toast__undo">
          <Hidden slug={slug} versionId={undoId} />
          <button type="submit" className="lab-ver-quiet" data-undo="">{t("lab.undo")}</button>
        </form>
      ) : null}
    </div>
  );
}
