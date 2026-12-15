"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "./icon";
import { buttonClass } from "./primitives";
import { t } from "@/lib/i18n";

/**
 * A card's moves as an ordered list of rows (design three, 3.3 and D3; owner, 15 Dec 2026: the company sets its own
 * steps for an objection, in its own order, and may put "Make an offer" anywhere). Shared: the objection card editor
 * (Playbook › Sales plays › one play) mounts it now, the setup map later; so it takes everything it shows as props and
 * imports nothing page-specific (the "The app enforces this" tag comes in as `enforcedTag`).
 *
 * Each row: its number, its words (one line of up to `maxChars`, free text: dir="auto"), its type when `offerMoves`
 * ("Say or ask" or "Make an offer": one offer move per card, so choosing it on a row moves it there), Move up / Move
 * down (aria-disabled at the ends, focus kept on the moved row's button) and Remove (aria-disabled at `min`). "Add a
 * move" is aria-disabled at `max`. The offer move shows what it does (O7) with the enforced tag and a link to Offers; a
 * card with no offer move says so (O7). Controlled: `moves` and `onChange`. With `name`, the form fields the save reads
 * (lib/agent/playbook.ts parsePlayCard): `<name>.do` (the moves, one per line) and, with `offerMoves`, `<name>.offerAt`
 * (the offer move's 1-based place, "0" for none).
 */
export type MoveItem = { id: number; text: string; offer: boolean };

/** Rows from a card's moves and its action moves (aligned; null or missing: words only). */
export const movesOf = (moves: readonly string[], offerAt: number | null): MoveItem[] => moves.map((text, i) => ({ id: i + 1, text, offer: i === offerAt }));

/** The moves as the save reads them: one per line (a line break typed inside a move becomes a space). */
export const movesText = (moves: readonly MoveItem[]): string => moves.map((m) => m.text.replace(/\s*\r?\n\s*/g, " ")).join("\n");

/** The offer move's 1-based place, or 0 for none. */
export const offerPlace = (moves: readonly MoveItem[]): number => moves.findIndex((m) => m.offer) + 1;

export function MovesList({ idPrefix, name, label, hint, moves, onChange, min, max, maxChars, offerMoves, offerWords, offersHref, offersLinkLabel, enforcedTag, error, errorId }: {
  /** Prefix of the rows' element ids (`<idPrefix>.move.<n>`). */
  idPrefix: string;
  /** The form field prefix (`<name>.do`, `<name>.offerAt`); none: no form fields. */
  name?: string;
  /** The list's title ("Do") and its hint. */
  label: ReactNode; hint?: ReactNode;
  moves: MoveItem[]; onChange: (next: MoveItem[]) => void;
  /** How many moves (lib/agent/play-limits.ts PLAY_MOVES) and how long each (PLAY_CARD_FIELD_MAX.move). */
  min: number; max: number; maxChars: number;
  /** The card can hold the action "Make an offer" (an objection card). */
  offerMoves: boolean;
  /** The words a row gets when it becomes the offer move empty (lib/agent/core/plays.ts OFFER_MOVE_DEFAULT). */
  offerWords?: string;
  /** The Offers screen, linked from the offer move's explanation. */
  offersHref?: string; offersLinkLabel?: ReactNode;
  /** The shared "The app enforces this" tag, by the offer move's enforced part. */
  enforcedTag?: ReactNode;
  /** The save's error for the moves, said under the list. */
  error?: string; errorId?: string;
}) {
  const refs = useRef(new Map<string, HTMLElement>());
  const [focus, setFocus] = useState<string | null>(null);
  const [announce, setAnnounce] = useState("");
  // After a move up/down (or an add), keep the focus on the same row's control in its new place.
  useEffect(() => {
    if (!focus) return;
    refs.current.get(focus)?.focus();
    setFocus(null);
  }, [focus, moves]);
  const ref = (key: string) => (el: HTMLElement | null) => { if (el) refs.current.set(key, el); else refs.current.delete(key); };
  const nextId = () => moves.reduce((n, m) => Math.max(n, m.id), 0) + 1;
  const set = (id: number, patch: Partial<MoveItem>) => onChange(moves.map((m) => (m.id === id ? { ...m, ...patch } : m)));
  const setOffer = (id: number, offer: boolean) => onChange(moves.map((m) => (m.id === id ? { ...m, offer, text: offer && !m.text.trim() && offerWords ? offerWords : m.text } : offer ? { ...m, offer: false } : m)));
  const move = (from: number, to: number, key: string) => {
    if (to < 0 || to >= moves.length) return;
    const next = [...moves];
    const [m] = next.splice(from, 1);
    next.splice(to, 0, m);
    onChange(next);
    setFocus(key);
    setAnnounce(t("moves.moved", { n: to + 1, of: moves.length }));
  };
  const listId = `${idPrefix}.moves`;
  const hasOffer = moves.some((m) => m.offer);
  return (
    <div className="sas-moves" role="group" aria-labelledby={`${listId}-label`} aria-describedby={error && errorId ? errorId : undefined} data-moves-list="">
      <span className="sas-moves__label" id={`${listId}-label`}>{label}{hint ? <span className="sas-small sas-moves__hint"> · {hint}</span> : null}</span>
      <ol className="sas-moves__list">
        {moves.map((m, i) => {
          const at = `${idPrefix}.move.${i}`;
          const n = i + 1;
          const first = i === 0;
          const last = i === moves.length - 1;
          return (
            <li key={m.id} className="sas-moves__row" data-move={n} data-offer-move={m.offer ? "" : undefined}>
              <span className="sas-moves__num" aria-hidden="true">{n}</span>
              <div className="sas-moves__body">
                <label className="sas-sr" htmlFor={at}>{t("moves.move_n", { n })}</label>
                <textarea
                  className="sas-textarea sas-moves__text" id={at} rows={2} maxLength={maxChars} value={m.text} dir="auto" ref={ref(`text.${m.id}`)}
                  placeholder={m.offer ? offerWords : undefined}
                  onChange={(ev) => set(m.id, { text: ev.target.value.replace(/\r?\n/g, " ") })}
                />
                <div className="sas-moves__tools">
                  {offerMoves ? (
                    <span className="sas-moves__type">
                      <label className="sas-small" htmlFor={`${at}.type`}>{t("moves.type")}</label>
                      <select className="sas-select sas-moves__select" id={`${at}.type`} value={m.offer ? "offer" : "words"} onChange={(ev) => setOffer(m.id, ev.target.value === "offer")} data-move-type="">
                        <option value="words">{t("moves.type.words")}</option>
                        <option value="offer">{t("playbook.play.offer_move")}</option>
                      </select>
                    </span>
                  ) : null}
                  <span className="sas-moves__order">
                    <button
                      type="button" className={buttonClass("ghost", "sm")} ref={ref(`up.${m.id}`)} aria-disabled={first ? true : undefined}
                      aria-label={t("moves.up", { n })} onClick={() => move(i, i - 1, `up.${m.id}`)}
                    ><Icon name="arrow-up" /></button>
                    <button
                      type="button" className={buttonClass("ghost", "sm")} ref={ref(`down.${m.id}`)} aria-disabled={last ? true : undefined}
                      aria-label={t("moves.down", { n })} onClick={() => move(i, i + 1, `down.${m.id}`)}
                    ><Icon name="arrow-down" /></button>
                    <button
                      type="button" className={buttonClass("ghost", "sm")} aria-disabled={moves.length <= min ? true : undefined}
                      aria-label={t("moves.remove", { n })}
                      onClick={() => { if (moves.length > min) { onChange(moves.filter((x) => x.id !== m.id)); setAnnounce(t("moves.removed", { n })); } }}
                    ><Icon name="x" /></button>
                  </span>
                </div>
                {m.offer ? (
                  <div className="sas-moves__offer" data-offer-help="">
                    <span className="sas-pill sas-pill--info"><Icon name="tags" />{t("playbook.play.offer_move")}</span>
                    <span className="sas-small">
                      {t("playbook.play.offer_move_help")}{enforcedTag ? <> {enforcedTag}</> : null}
                      {offersHref ? <> <a href={offersHref}>{offersLinkLabel}</a></> : null}
                    </span>
                  </div>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
      {offerMoves && !hasOffer ? <span className="sas-small" data-no-offer-move="">{t("playbook.play.no_offer_move")}</span> : null}
      <div>
        <button
          type="button" className={buttonClass("ghost", "sm")} aria-disabled={moves.length >= max ? true : undefined}
          onClick={() => { if (moves.length < max) { const id = nextId(); onChange([...moves, { id, text: "", offer: false }]); setFocus(`text.${id}`); } }}
        ><Icon name="plus" />{t("moves.add")}</button>
      </div>
      {error ? <span className="sas-error" id={errorId}>{error}</span> : null}
      {name ? (
        <>
          <input type="hidden" name={`${name}.do`} value={movesText(moves)} />
          {offerMoves ? <input type="hidden" name={`${name}.offerAt`} value={String(offerPlace(moves))} /> : null}
        </>
      ) : null}
      <span className="sas-sr" aria-live="polite" role="status">{announce}</span>
    </div>
  );
}
