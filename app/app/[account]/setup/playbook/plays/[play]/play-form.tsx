"use client";

import { useActionState, useRef, useState, type ReactNode } from "react";
import type { CardAct, PlayCard, PlayFact } from "@/db/schema";
import { Icon } from "@/components/sas/icon";
import { buttonClass } from "@/components/sas/primitives";
import { MovesList, movesOf, movesText, type MoveItem } from "@/components/sas/moves-list";
import { SettingKindTag } from "../../setting-cards";
import { legacyOfferAt, offerDiffersOnCalls } from "@/lib/agent/core/offer-place";
import { t, type Locale, type MessageKey } from "@/lib/i18n";
import { savePlayAction, type PlayFormState } from "./actions";
import { exampleParts, missingSlots, slotTitle } from "../slots";
import { extractFigures } from "@/lib/agent/figure-check";
import { PLAY_CARD_FIELD_MAX, PLAY_CARD_MAX_CHARS, PLAY_CONTENT_MAX, PLAY_FACT_SOURCE_MAX, PLAY_FACTS_MAX, PLAY_MOVES, playCardChars, playCardNoted } from "@/lib/agent/play-limits";

/** Limits from their one source (lib/agent/play-limits.ts; the server checks them again). Do: every move, one per line. */
const FACT_MAX = PLAY_CONTENT_MAX;
const SOURCE_MAX = PLAY_FACT_SOURCE_MAX;
const FACTS_MAX = PLAY_FACTS_MAX;
const MAX = { when: PLAY_CARD_FIELD_MAX.when, do: PLAY_MOVES.max * PLAY_CARD_FIELD_MAX.move + 100, example: PLAY_CARD_FIELD_MAX.example, notThis: PLAY_CARD_FIELD_MAX.notThis } as const;

type OwnText = { when: string; do: string; example: string; notThis: string };
/** The card parts the amount hint looks at: an amount written there is not one the agent may say (only the price list and the facts are). */
const AMOUNT_HINT_PARTS: readonly (keyof OwnText)[] = ["do", "example", "notThis"];
/** Whether a text states an amount (money or a percentage), by the reply figure check's own detector (lib/agent/figure-check.ts). */
export const statesAmount = (text: string) => extractFigures(text).length > 0;
/** `slot`: the named fact this row was added for (its label only; not saved). */
type FactRow = { id: number; text: string; source: string; slot?: string };

/** A count in the page's locale (as lib/pricing/units.ts formats quantities). */
const num = (n: number, locale: Locale) => n.toLocaleString(locale === "he" ? "he-IL" : "en-US");
/** The error summary over a refused save: "Fix 1 entry …" / "Fix 3 entries …". */
export const errorSummary = (count: number) => (count === 1 ? t("playbook.error_summary_one") : t("playbook.error_summary", { count }));

const cardText = (c: PlayCard): OwnText => ({ when: c.when, do: c.do.join("\n"), example: c.example, notThis: c.notThis });

/** The 0-based place of a card's offer move (its `acts`), or null. */
const offerIndex = (acts: readonly (CardAct | null)[] | undefined): number | null => {
  const i = acts?.findIndex((a) => a?.kind === "offer") ?? -1;
  return i < 0 ? null : i;
};

/**
 * The rows of an own card in the editor. A "Too expensive" card saved before offer steps existed (no `acts`) opens an
 * offer as before; the editor places its offer step for the company to check (design three, 3.3): on the first move
 * that names check_offer or a discount, else a new move at the end with the platform's words (the last move when the
 * card already has the most moves). `legacy`: what the editor says about it (the move it marked, or the move it added).
 */
export type LegacyPlace = { kind: "marked"; n: number } | { kind: "added" } | null;
export function ownMoves(card: PlayCard, playKey: string, offerWords: string, max: number): { moves: MoveItem[]; legacy: LegacyPlace } {
  if (card.acts || playKey !== "too_expensive") return { moves: movesOf(card.do, offerIndex(card.acts)), legacy: null };
  const named = legacyOfferAt(card);
  if (named !== null) return { moves: movesOf(card.do, named), legacy: { kind: "marked", n: named + 1 } };
  if (card.do.length < max) return { moves: movesOf([...card.do, offerWords], card.do.length), legacy: { kind: "added" } };
  return { moves: movesOf(card.do, card.do.length - 1), legacy: { kind: "marked", n: card.do.length } };
}

/** A fact that lives in another setting (shown read-only, with a link there). */
export type ElsewhereFact = { label: string; text: string; href: string; linkLabel: string };

const LABEL = { fontSize: 11, lineHeight: "16px", fontWeight: 600, letterSpacing: ".06em", textTransform: "uppercase", color: "var(--ink-muted)" } as const;
const SEC = { display: "flex", flexDirection: "column", gap: 8, padding: "16px 20px", borderBlockEnd: "1px solid var(--line)" } as const;

/**
 * The default card, read-only: When, Do (numbered; its offer move marked, with what it does), Example (agent bubble),
 * Not this (struck through). `offer`: the card is an objection card that can hold an offer move (`acts` aligned with
 * its moves); absent: no offer lines.
 */
export function CardView({ card, offer }: { card: PlayCard; offer?: { acts: readonly (CardAct | null)[]; offersHref?: string } }) {
  const at = offer ? offerIndex(offer.acts) : null;
  return (
    <>
      <div style={SEC}><span style={LABEL}>{t("playbook.play.when")}</span><span style={{ overflowWrap: "anywhere" }}>{card.when}</span></div>
      <div style={SEC}>
        <span style={LABEL}>{t("playbook.play.do")}</span>
        <ol style={{ margin: 0, paddingInlineStart: 20, display: "flex", flexDirection: "column", gap: 4 }}>
          {card.do.map((m, i) => (
            <li key={i} style={{ overflowWrap: "anywhere" }} data-offer-move={i === at ? "" : undefined}>
              {m}
              {i === at ? (
                <span className="sas-stack-2" style={{ gap: 4, marginTop: 4, alignItems: "flex-start" }} data-offer-help="">
                  <span className="sas-pill sas-pill--info"><Icon name="tags" />{t("playbook.play.offer_move")}</span>
                  <span className="sas-small">
                    {t("playbook.play.offer_move_help")} <SettingKindTag kind="enforced" />
                    {offer?.offersHref ? <> <a href={offer.offersHref}>{t("playbook.play.edit_in_offers")}</a></> : null}
                  </span>
                </span>
              ) : null}
            </li>
          ))}
        </ol>
        {offer && at === null ? <span className="sas-small" data-no-offer-move="">{t("playbook.play.no_offer_move")}</span> : null}
      </div>
      <div style={SEC}>
        <span style={LABEL}>{t("playbook.play.example")}</span>
        <span data-part="example" style={{ padding: "8px 12px", borderRadius: 10, borderStartStartRadius: 4, background: "var(--agent-soft)", overflowWrap: "anywhere", lineHeight: "24px" }}>
          {exampleParts(card.example).map((x, i) => (x.slot ? <span key={i} className="pb-slot-tag" data-slot-tag="">{x.text}</span> : x.text))}
        </span>
        {/* Default examples show the form only (B8, R4 A1): the grey tags (<placeholders>) are filled from this seller's approved facts. */}
        <span className="sas-small" data-part="example-note">{t("playbook.play.example_note")}</span>
        <span style={{ ...LABEL, marginTop: 4 }}>{t("playbook.play.not_this")}</span>
        <span data-part="not-this" style={{ padding: "8px 12px", borderRadius: 10, background: "var(--danger-soft)", textDecoration: "line-through", textDecorationColor: "color-mix(in srgb, var(--danger) 50%, transparent)", overflowWrap: "anywhere" }}>
          <span className="sas-sr">{t("playbook.play.not_this")}: </span>{card.notThis}
        </span>
      </div>
    </>
  );
}

/**
 * One sales play (canvas: PlayCard). A · the default card read-only with the
 * seller's facts; B · the seller's own card, editable (Do = one move per
 * line). "Use my own card" copies the default into B; "Restore default" asks
 * first and saves (the facts stay). Inputs: `play.<key>.fact.<i>.text|source`,
 * `play.<key>.own` and the card parts; the server checks everything again.
 */
export function PlayForm({ slug, playKey, title, defaultCard, initialFacts, initialOwn, elsewhere, labHref, suggestionNote, fromSuggestion, hint = "", locale = "en", offer, takesCalls = false }: {
  slug: string; playKey: string; title: string; defaultCard: PlayCard; initialFacts: PlayFact[]; initialOwn: PlayCard | null;
  elsewhere: ElsewhereFact[]; labHref: string; suggestionNote: ReactNode;
  /** What the seller can add for this play (DefaultPlay.sellerContentHint): its parts are shown as named empty slots. */
  hint?: string;
  /** "Edit first": the suggestion this own card started from (saving accepts it with the changes). */
  fromSuggestion?: string | null;
  /** The page's locale: the size counter's numbers. */
  locale?: Locale;
  /**
   * An objection card that can hold the action "Make an offer" (design three, D3): the default card's action moves
   * (aligned with `defaultCard.do`), the offer move's words when left empty, and the Offers screen. Absent: no offer
   * move (sale and safety plays).
   */
  offer?: { defaultActs: readonly (CardAct | null)[]; words: string; offersHref: string };
  /**
   * The company takes calls (lib/agent/service.ts takesCalls, worked out on the server): a card whose offer move reads
   * differently from what calls use for now (offerDiffersOnCalls) gets the amber calls note (Voice, 15 Dec 2026).
   */
  takesCalls?: boolean;
}) {
  const [state, action, pending] = useActionState<PlayFormState, FormData>(savePlayAction, { status: "idle" });
  const e = state.status === "error" ? state.errors : {};
  const lastId = useRef(100);
  const [own, setOwn] = useState<OwnText | null>(() => (initialOwn ? cardText(initialOwn) : null));
  // The own card's moves as rows (MovesList); a stored card without `acts` is placed by ownMoves.
  const initialMoves = initialOwn ? ownMoves(initialOwn, offer ? playKey : "", offer?.words ?? "", PLAY_MOVES.max) : null;
  const [moves, setMoves] = useState<MoveItem[]>(() => initialMoves?.moves ?? []);
  const legacy = initialMoves?.legacy ?? null;
  const useOwn = () => { setOwn(cardText(defaultCard)); setMoves(movesOf(defaultCard.do, offer ? offerIndex(offer.defaultActs) : null)); };
  // The card as the save counts it and the amount hint reads it: the moves from the rows.
  const ownNow: OwnText | null = own ? { ...own, do: movesText(moves) } : null;
  const [facts, setFacts] = useState<FactRow[]>(() => initialFacts.map((f, i) => ({ id: i, text: f.text, source: f.source ?? "" })));
  const [confirming, setConfirming] = useState(false);
  const at = `play.${playKey}`;
  const err = (name: string) => (e[name] ? <span className="sas-error" id={`pc-${name}-error`}>{e[name]}</span> : null);
  const invalid = (name: string) => ({ "aria-invalid": e[name] ? (true as const) : undefined, "aria-describedby": e[name] ? `pc-${name}-error` : undefined });
  const ownField = (part: keyof OwnText, label: MessageKey, rows: number, hint?: MessageKey) => (
    <div style={SEC}>
      <label style={LABEL} htmlFor={`pc-${at}.${part}`}>{t(label)}{hint ? <span className="sas-small" style={{ textTransform: "none", letterSpacing: 0, fontWeight: 400 }}> · {t(hint)}</span> : null}</label>
      <textarea
        className="sas-textarea" id={`pc-${at}.${part}`} name={`${at}.${part}`} rows={rows} maxLength={MAX[part]} value={own![part]} dir="auto"
        onChange={(ev) => setOwn((o) => (o ? { ...o, [part]: ev.target.value } : o))} {...invalid(`${at}.${part}`)}
      />
      {err(`${at}.${part}`)}
    </div>
  );
  const errorCount = Object.keys(e).length;
  const firstErrorKey = Object.keys(e)[0];
  // Named facts the play asks for that no fact covers yet (a row added from a slot covers it).
  const emptySlots = missingSlots(hint, facts).filter((s) => !facts.some((f) => f.slot === s));
  // The play's size as the save counts it (lib/agent/play-limits.ts): shown once there is content; the save refuses it past the limit.
  const chars = playCardChars(ownNow, facts.map((f) => f.text));
  const over = chars > PLAY_CARD_MAX_CHARS;
  const addFact = (slot?: string) => setFacts((rs) => [...rs, { id: ++lastId.current, text: "", source: "", slot }]);

  return (
    <form action={action} className="sas-stack-4" noValidate data-play-form={playKey}>
      <input type="hidden" name="slug" value={slug} />
      <input type="hidden" name="play" value={playKey} />
      <input type="hidden" name={`${at}.factsShown`} value="1" />
      {fromSuggestion && own ? <input type="hidden" name="fromSuggestion" value={fromSuggestion} /> : null}
      <section className="sas-panel" aria-labelledby="pc-h" style={{ overflow: "hidden", ...(own ? { borderColor: "var(--primary)" } : {}) }}>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10, padding: "16px 20px", borderBlockEnd: "1px solid var(--line)" }}>
          <h1 id="pc-h" className="sas-title" style={{ flex: "1 1 200px", fontSize: 18, lineHeight: "24px", margin: 0, overflowWrap: "anywhere" }}>{title}</h1>
          <span className="sas-pill" data-play-status={own ? "own" : "default"} style={own ? { background: "var(--primary-soft)", color: "var(--primary)" } : undefined}>
            <Icon name={own ? "store" : "bookmark"} />{t(own ? "playbook.play.own" : "playbook.play.default")}
          </span>
          {own ? (
            <button type="button" className={buttonClass("ghost", "sm")} onClick={() => setConfirming(true)} aria-haspopup="dialog"><Icon name="rotate-ccw" />{t("playbook.play.restore")}</button>
          ) : (
            <button type="button" className={buttonClass("secondary", "sm")} onClick={useOwn}><Icon name="pencil" />{t("playbook.play.use_own")}</button>
          )}
        </div>
        {confirming && own ? (
          <div role="dialog" aria-modal="false" aria-labelledby="pc-rd-h" className="sas-stack-2" style={{ margin: "12px 20px", padding: 16, borderRadius: 12, border: "1px solid var(--line)", boxShadow: "var(--shadow-pop)", background: "var(--surface-raised)" }}>
            <strong id="pc-rd-h">{t("playbook.play.restore_title")}</strong>
            <span className="sas-small" style={{ color: "var(--ink)" }}>{t("playbook.play.restore_body", { play: title })}</span>
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", flexWrap: "wrap" }}>
              <button type="button" className={buttonClass("ghost", "sm")} onClick={() => setConfirming(false)}>{t("draft.cancel")}</button>
              <button type="submit" name="intent" value="restore" className={buttonClass("secondary", "sm")} disabled={pending}>{t("playbook.play.restore")}</button>
            </div>
          </div>
        ) : null}
        {own ? (
          <>
            <input type="hidden" name={`${at}.own`} value="1" />
            {ownField("when", "playbook.play.when", 2)}
            <div style={SEC}>
              {legacy ? <div className="sas-alert sas-alert--warning sas-small" role="status" data-offer-legacy=""><Icon name="info" /><span>{legacy.kind === "marked" ? t("playbook.play.offer_legacy_marked", { n: legacy.n }) : t("playbook.play.offer_legacy_added")}</span></div> : null}
              <MovesList
                idPrefix={`pc-${at}`} name={at} label={t("playbook.play.do")} hint={t("playbook.play.moves_hint")}
                moves={moves} onChange={setMoves} min={PLAY_MOVES.min} max={PLAY_MOVES.max} maxChars={PLAY_CARD_FIELD_MAX.move}
                offerMoves={!!offer} offerWords={offer?.words} offersHref={offer?.offersHref} offersLinkLabel={t("playbook.play.edit_in_offers")}
                enforcedTag={<SettingKindTag kind="enforced" />}
                error={e[`${at}.do`]} errorId={`pc-${at}.do-error`}
              />
              {offer && takesCalls && offerDiffersOnCalls(playKey, moves.some((m) => m.offer)) ? (
                <div className="sas-alert sas-alert--warning sas-small pb-prices__calls" role="status" data-calls-note="offer-move">
                  <Icon name="alert-triangle" /><span dir="auto">{t("playbook.play.offer_calls")}</span>
                </div>
              ) : null}
            </div>
            {ownField("example", "playbook.play.example", 2)}
            {ownField("notThis", "playbook.play.not_this", 2)}
            <div style={{ ...SEC, gap: 10 }}>
              {/* Once for the whole card (owner, 13 Dec 2026); a hint only, never a block on the save. */}
              {AMOUNT_HINT_PARTS.some((part) => statesAmount(ownNow![part])) ? <span className="sas-small" data-amount-hint="">{t("playbook.play.amount_hint")}</span> : null}
              <div style={{ display: "flex", gap: 8, alignItems: "flex-start", padding: "10px 12px", borderRadius: 10, background: "var(--surface)", fontSize: 13, lineHeight: "18px" }}>
                <Icon name="info" /><span>{t("playbook.play.own_note")}</span>
              </div>
              {suggestionNote}
            </div>
          </>
        ) : <CardView card={defaultCard} offer={offer ? { acts: offer.defaultActs, offersHref: offer.offersHref } : undefined} />}

        <div style={{ ...SEC, background: "var(--surface)", gap: 12 }} role="group" aria-labelledby="pc-facts-h">
          <div className="sas-stack-2" style={{ gap: 2 }}>
            <strong id="pc-facts-h">{t("playbook.play.content")}</strong>
            <span className="sas-small">{t("playbook.play.facts_hint")}</span>
          </div>
          {facts.length === 0 && elsewhere.length === 0 && emptySlots.length === 0 ?<span className="sas-small">{t("playbook.play.facts_empty")}</span> : null}
          {facts.map((f, i) => (
            <div key={f.id} className="sas-stack-2" style={{ gap: 6, padding: "10px 12px", border: "1px solid var(--line)", borderRadius: 10, background: "var(--surface-raised)" }} data-fact={i}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <label className="sas-input-label" htmlFor={`pc-${at}.fact.${i}.text`}>{f.slot ? slotTitle(f.slot) : t("playbook.play.fact_n", { n: i + 1 })}</label>
                <button type="button" className={buttonClass("ghost", "sm")} onClick={() => setFacts((rs) => rs.filter((r) => r.id !== f.id))} aria-label={t("playbook.row.remove", { what: f.text.trim().slice(0, 60) || t("playbook.play.fact_n", { n: i + 1 }) })}><Icon name="x" /></button>
              </div>
              <textarea
                className="sas-textarea" id={`pc-${at}.fact.${i}.text`} name={`${at}.fact.${i}.text`} rows={2} maxLength={FACT_MAX} value={f.text} dir="auto"
                onChange={(ev) => setFacts((rs) => rs.map((r) => (r.id === f.id ? { ...r, text: ev.target.value } : r)))} {...invalid(`${at}.fact.${i}.text`)}
              />
              {err(`${at}.fact.${i}.text`)}
              <label className="sas-small" htmlFor={`pc-${at}.fact.${i}.source`}>{t("playbook.play.fact_source")}</label>
              <input
                className="sas-input" id={`pc-${at}.fact.${i}.source`} name={`${at}.fact.${i}.source`} maxLength={SOURCE_MAX} value={f.source} dir="auto"
                placeholder={t("playbook.play.fact_source_placeholder")}
                onChange={(ev) => setFacts((rs) => rs.map((r) => (r.id === f.id ? { ...r, source: ev.target.value } : r)))} {...invalid(`${at}.fact.${i}.source`)}
              />
              {err(`${at}.fact.${i}.source`)}
            </div>
          ))}
          {err(`${at}.content`)}
          {elsewhere.map((x) => (
            <div key={x.label} className="sas-stack-2" style={{ gap: 4, padding: "10px 12px", border: "1px solid var(--line)", borderRadius: 10, background: "var(--surface-raised)" }} data-fact-elsewhere="">
              <span style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, fontSize: 13, fontWeight: 600 }}>
                {x.label}<a href={x.href} style={{ fontWeight: 500 }}>{x.linkLabel}</a>
              </span>
              <span style={{ overflowWrap: "anywhere" }}>{x.text}</span>
            </div>
          ))}
          {err(`${at}.facts`)}
          {emptySlots.map((s) => (
            <div key={s} data-slot={s} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, padding: "10px 12px", border: "1px dashed var(--line-strong)", borderRadius: 10 }}>
              <span className="sas-stack-2" style={{ gap: 0, flex: "1 1 200px", minWidth: 0 }}>
                <strong style={{ fontSize: 13 }}>{slotTitle(s)}</strong>
                <span className="sas-small">{t("playbook.play.slot_empty")}</span>
              </span>
              <button type="button" className={buttonClass("secondary", "sm")} disabled={facts.length >= FACTS_MAX} onClick={() => addFact(s)} aria-label={t("playbook.play.slot_add_label", { what: slotTitle(s) })}>
                <Icon name="plus" />{t("playbook.play.slot_add")}
              </button>
            </div>
          ))}
          <div>
            <button
              type="button" className={buttonClass("ghost", "sm")} disabled={facts.length >= FACTS_MAX}
              onClick={() => addFact()}
            >
              <Icon name="plus" />{t("playbook.play.add_fact")}
            </button>
          </div>
        </div>

        {/* The play's size (the save's own count, lib/agent/play-limits.ts), live as it is typed: muted up to the limit, red
            only over it; the note past 2,000 and the save's refusal are announced (the counter is not). Nothing is disabled. */}
        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 2, textAlign: "end", padding: chars > 0 || e[`${at}.card`] ? "12px 20px 0" : 0 }} data-card-size="">
          {chars > 0 ? <span className="sas-small" style={{ fontVariantNumeric: "tabular-nums", ...(over ? { color: "var(--danger)" } : {}) }} data-card-count="" data-over={over ? "" : undefined}>{t("playbook.play.card_count", { n: num(chars, locale), max: num(PLAY_CARD_MAX_CHARS, locale) })}</span> : null}
          <div aria-live="polite" style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 2 }} data-card-messages="">
            {playCardNoted(chars) ? <span className="sas-small" data-card-note="">{t("playbook.play.card_long_note")}</span> : null}
            {err(`${at}.card`)}
          </div>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, padding: "16px 20px", alignItems: "center" }}>
          <button type="submit" className={buttonClass("primary")} disabled={pending}>{pending ? t("playbook.saving") : t("playbook.save")}</button>
          <a className={buttonClass("secondary")} href={labHref}><Icon name="flask-conical" />{t("playbook.play.test")}</a>
          <span className="sas-small" style={{ flex: "1 1 200px" }}>{t("playbook.play.goes_live")}</span>
        </div>
      </section>
      {/* Each error is said once, where it is; the summary links to the first one (an error with no field of its own, e.g. an unknown play, is said here). */}
      {errorCount ? <div className="sas-alert sas-alert--danger" role="alert" data-error-summary=""><Icon name="alert-triangle" /><span>{firstErrorKey.startsWith(`${at}.`) ? <a href={`#pc-${firstErrorKey}-error`}>{errorSummary(errorCount)}</a> : <>{errorSummary(errorCount)} {e[firstErrorKey]}</>}</span></div> : null}
    </form>
  );
}
