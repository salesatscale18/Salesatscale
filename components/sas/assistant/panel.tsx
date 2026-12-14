"use client";

/**
 * The assistant's side panel: the conversation, and the pending change cards with before/after, Confirm / Edit /
 * Discard and a link to the form. Publish cards show where the version live now is kept; a confirmed draft change
 * offers "Publish now" (a publish card made by code, confirmed like any other). Opened by "?talk=<scope>" in the URL
 * (the launcher in the corner of every page, scoped to the page). In setup, its first line is a greeting built by
 * code that names the next missing item. Confirm, Discard and sending are checked again on the server; the buttons
 * are only conveniences.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { t, type MessageKey } from "@/lib/i18n";
import { Icon } from "../icon";
import { buttonClass } from "../primitives";
import { AssistantMicSlot } from "./mic-slot";
import { assistantChatApi } from "./chat-api";
import {
  isAssistantScope, TALK_PARAM, type AssistantScope, type AssistantView, type ChangeCardView, type ChatMessageView, type PublishKind, type TurnEvent,
} from "@/lib/assistant/types";
import "./assistant.css";

const k = (key: string) => key as MessageKey;

/** What a draft card's "Publish now" would publish (to hide it once a later publish card exists). */
const draftKind = (c: ChangeCardView): PublishKind | null =>
  c.publish ? null : c.area === "prices" ? "prices" : c.area === "catalog" ? "catalog" : c.area === "playbook" || c.area === "plays" ? "agent" : null;

function ChangeCard({ c, canConfirm, busy, onConfirm, onDiscard, onEdit, onPublishNext }: {
  c: ChangeCardView; canConfirm: boolean; busy: boolean; onConfirm: () => void; onDiscard: () => void; onEdit: () => void; onPublishNext?: () => void;
}) {
  // Stored as jsonb, whose key order is not the order written: rows sorted by label, so one item's rows stay together.
  const labels = [...new Set([...Object.keys(c.before ?? {}), ...Object.keys(c.after)])].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  const open = c.status === "proposed";
  return (
    <article className="sas-asst-card" data-change={c.id} data-status={c.status} data-risk={c.risk} aria-label={c.summary}>
      <header className="sas-asst-card__head">
        <span className="sas-asst-card__area">{t(k(`assistant.area.${c.area}`))}</span>
        <span className={`sas-asst-risk sas-asst-risk--${c.risk}`} data-risk-tag={c.risk}>
          <Icon name={c.risk === "plain" ? "check-circle" : "shield-alert"} />{t(k(`assistant.risk.${c.risk}`))}
        </span>
      </header>
      <p className="sas-asst-card__summary">{c.publish ? <Icon name="rocket" /> : null}{c.summary}</p>
      {c.publish ? <p className="sas-small sas-asst-card__goes-live">{t("assistant.publish.what")}</p> : null}
      <table className="sas-asst-diff">
        <thead><tr><th scope="col">{t("assistant.change.setting")}</th><th scope="col">{t("assistant.change.before")}</th><th scope="col">{t("assistant.change.after")}</th></tr></thead>
        <tbody>
          {labels.map((l) => {
            const b = c.before?.[l] ?? null;
            const a = c.after[l] ?? null;
            return (
              <tr key={l} data-changed={b !== a ? "" : undefined}>
                <th scope="row">{l}</th>
                <td className="sas-asst-diff__old">{b ?? "—"}</td>
                <td className="sas-asst-diff__new">{a ?? "—"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {c.evidence ? (
        <p className="sas-small sas-asst-card__evidence" data-evidence={c.evidence.from}>
          {c.evidence.from === "owner" ? t("assistant.evidence.owner", { quote: c.evidence.quote }) : t("assistant.evidence.source", { quote: c.evidence.quote, locator: c.evidence.locator ?? "" })}
        </p>
      ) : null}
      {c.publish ? (
        <p className="sas-small sas-asst-card__rollback" data-rollback={c.publish.rollback}>
          {t(k(`assistant.publish.rollback.${c.publish.rollback}`))} <a href={c.publish.pageHref}>{t(k(`assistant.publish.page.${c.publish.kind}`))}</a>
        </p>
      ) : null}
      {open ? (
        <div className="sas-asst-card__actions">
          <button type="button" className={buttonClass("primary", "sm")} onClick={onConfirm} disabled={!canConfirm || busy} data-confirm={c.id}>
            <Icon name={c.publish ? "rocket" : "check"} />{t(c.publish ? "assistant.change.confirm_publish" : "assistant.change.confirm")}
          </button>
          <button type="button" className={buttonClass("secondary", "sm")} onClick={onEdit} disabled={!canConfirm || busy} data-edit={c.id}>
            <Icon name="pencil" />{t("assistant.change.edit")}
          </button>
          <button type="button" className={buttonClass("ghost", "sm")} onClick={onDiscard} disabled={!canConfirm || busy} data-discard={c.id}>
            {t("assistant.change.discard")}
          </button>
          <a className="sas-asst-card__form" href={c.formHref}>{t("assistant.change.open_form")}<Icon name="arrow-up-right" /></a>
        </div>
      ) : (
        <div className="sas-asst-card__result" role="status">
          {c.status === "confirmed" ? (
            c.publish ? <span data-published=""><Icon name="check-circle" />{t("assistant.status.published")}</span>
            : c.publishHref ? (
              <>
                <span><Icon name="check-circle" />{t("assistant.status.confirmed_draft")}</span>
                <span className="sas-asst-card__next">
                  {onPublishNext && c.canPublishNext && canConfirm ? (
                    <button type="button" className={buttonClass("secondary", "sm")} onClick={onPublishNext} disabled={busy} data-publish-next={c.id}>
                      <Icon name="rocket" />{t("assistant.status.publish_now")}
                    </button>
                  ) : null}
                  <a href={c.publishHref} data-publish-link="">{t("assistant.status.publish")}</a>
                </span>
              </>
            ) : <span><Icon name="check-circle" />{t("assistant.status.confirmed")}</span>
          ) : c.status === "failed" ? <span>{t("assistant.status.failed", { error: c.error ?? "" })}</span>
            : <span>{t(k(`assistant.status.${c.status}`))}</span>}
        </div>
      )}
    </article>
  );
}

export type PanelViewProps = {
  scope: AssistantScope;
  view: AssistantView | null;
  /** The reply streaming in (before it is stored). */
  pending: { text: string; reply: string } | null;
  busy: boolean;
  error: string | null;
  draft: string;
  setDraft: (v: string) => void;
  onSend: () => void;
  onStop: () => void;
  onClose: () => void;
  onNew: () => void;
  onConfirm: (id: string) => void;
  onConfirmAll: (ids: string[]) => void;
  onDiscard: (id: string) => void;
  onEdit: (c: ChangeCardView) => void;
  /** "Publish now" on a confirmed draft card. */
  onPublishNext?: (id: string) => void;
  /** The code-built setup greeting from opening (shown instead of the page's opening line). */
  greeting?: string | null;
  mic?: React.ReactNode;
  inputRef?: React.Ref<HTMLTextAreaElement>;
};

function Message({ m }: { m: Pick<ChatMessageView, "role" | "text"> }) {
  return (
    <div className={`sas-msg ${m.role === "user" ? "sas-msg--human" : "sas-msg--buyer"} sas-asst-msg`} data-role={m.role}>
      <div className="sas-msg__meta"><span className="sas-msg__who">{t(m.role === "user" ? "assistant.you" : "assistant.who")}</span></div>
      <div className="sas-msg__bubble" dir="auto">{m.text}</div>
    </div>
  );
}

/** The panel as shown (no state of its own): the container below, and the render tests, drive it. */
export function AssistantPanelView(p: PanelViewProps) {
  const changes = p.view?.changes ?? [];
  const proposed = changes.filter((c) => c.status === "proposed");
  const plain = proposed.filter((c) => c.risk === "plain");
  const canConfirm = p.view?.canConfirm ?? true;
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      p.onSend();
    }
  };
  const submit = (e: FormEvent) => { e.preventDefault(); p.onSend(); };
  return (
    <aside className="sas-asst" role="dialog" aria-modal="false" aria-labelledby="sas-asst-title" data-assistant-panel={p.scope}>
      <header className="sas-asst__head">
        <span className="sas-asst__mark" aria-hidden="true"><Icon name="message-square" /></span>
        <div className="sas-asst__titles">
          <h2 id="sas-asst-title" className="sas-heading">{t("assistant.title")}</h2>
          <span className="sas-small">{t(k(`assistant.scope.${p.scope}`))}</span>
        </div>
        <button type="button" className={buttonClass("ghost", "sm")} onClick={p.onNew} disabled={p.busy} data-assistant-new="">{t("assistant.new")}</button>
        <button type="button" className={`${buttonClass("ghost", "sm")} sas-asst__close`} onClick={p.onClose} aria-label={t("assistant.close")} data-assistant-close="">
          <Icon name="x" />
        </button>
      </header>
      <div className="sas-asst__body">
        <div className="sas-asst__thread" aria-live="polite">
          <Message m={{ role: "assistant", text: p.greeting || t(k(`assistant.opening.${p.scope}`)) }} />
          {p.view ? p.view.messages.map((m) => <Message key={m.id} m={m} />) : <p className="sas-small">{t("assistant.loading")}</p>}
          {p.pending ? (
            <>
              <Message m={{ role: "user", text: p.pending.text }} />
              {p.pending.reply ? <Message m={{ role: "assistant", text: p.pending.reply }} /> : null}
              <p className="sas-small sas-asst__thinking" role="status"><Icon name="loader" />{t("assistant.thinking")}</p>
            </>
          ) : null}
          {p.error ? <div className="sas-alert sas-alert--danger" role="alert"><Icon name="alert-triangle" /><span>{p.error}</span></div> : null}
        </div>
        <section className="sas-asst__changes" aria-labelledby="sas-asst-changes-h">
          <div className="sas-asst__changes-head">
            <h3 id="sas-asst-changes-h" className="sas-label">{t("assistant.changes.title")}{proposed.length ? ` · ${proposed.length}` : ""}</h3>
            {plain.length >= 2 && canConfirm ? (
              <button type="button" className={buttonClass("secondary", "sm")} disabled={p.busy} onClick={() => p.onConfirmAll(plain.map((c) => c.id))} data-confirm-all="">
                {t("assistant.change.confirm_all", { count: plain.length })}
              </button>
            ) : null}
          </div>
          {!canConfirm ? <p className="sas-small" data-view-only="">{t("assistant.view_only")}</p> : null}
          {changes.length === 0 ? <p className="sas-small">{t("assistant.changes.none")}</p> : null}
          {/* Waiting cards first, in the order they were proposed; then the settled ones, newest first. */}
          {[...proposed, ...changes.filter((c) => c.status !== "proposed").reverse()].map((c) => {
            // "Publish now" until a later publish card for the same draft exists.
            const at = changes.indexOf(c);
            const kind = draftKind(c);
            const later = !!kind && changes.slice(at + 1).some((x) => x.publish?.kind === kind && x.status !== "discarded" && x.status !== "superseded");
            return (
              <ChangeCard
                key={c.id} c={c} canConfirm={canConfirm} busy={p.busy}
                onConfirm={() => p.onConfirm(c.id)} onDiscard={() => p.onDiscard(c.id)} onEdit={() => p.onEdit(c)}
                onPublishNext={p.onPublishNext && !later ? () => p.onPublishNext?.(c.id) : undefined}
              />
            );
          })}
        </section>
      </div>
      <form className="sas-asst__composer" onSubmit={submit}>
        <label className="sas-sr" htmlFor="sas-asst-input">{t("assistant.composer.label")}</label>
        <textarea
          id="sas-asst-input" ref={p.inputRef} className="sas-input sas-asst__input" rows={2} value={p.draft} dir="auto"
          placeholder={t("assistant.composer.placeholder")} onChange={(e) => p.setDraft(e.target.value)} onKeyDown={onKey}
          disabled={!canConfirm} maxLength={4000}
        />
        {/* The microphone's place (D4): dictation and voice mode come from the Voice session. */}
        <div className="sas-asst__mic" data-mic-slot="">{p.mic}</div>
        {p.busy ? (
          <button type="button" className={buttonClass("secondary", "sm")} onClick={p.onStop} data-assistant-stop="">{t("assistant.stop")}</button>
        ) : (
          <button type="submit" className={buttonClass("primary", "sm")} disabled={!canConfirm || !p.draft.trim()} data-assistant-send="">
            <Icon name="send" />{t("assistant.send")}
          </button>
        )}
      </form>
    </aside>
  );
}

/** The panel in the account layout: open while the URL has ?talk=<scope>. */
export function AssistantPanel({ slug }: { slug: string }) {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const raw = params.get(TALK_PARAM);
  const scope: AssistantScope | null = raw === null ? null : isAssistantScope(raw) ? raw : "all";
  const [view, setView] = useState<AssistantView | null>(null);
  const [pending, setPending] = useState<{ text: string; reply: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [greeting, setGreeting] = useState<string | null>(null);
  const convRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const listeners = useRef(new Set<(e: TurnEvent) => void>());
  const api = useMemo(() => assistantChatApi(slug, () => convRef.current), [slug]);

  const apply = useCallback((r: Awaited<ReturnType<typeof api.open>>) => {
    if (r.view) { setView(r.view); convRef.current = r.view.conversationId; }
    setError(r.ok ? null : r.error);
  }, []);

  useEffect(() => {
    if (!scope) return;
    let live = true;
    setView(null);
    setGreeting(null);
    api.open(scope).then((r) => { if (live) { apply(r); setGreeting(r.view?.greeting ?? null); } }).catch(() => live && setError(t("assistant.error")));
    return () => { live = false; };
  }, [scope, api, apply]);

  useEffect(() => { if (scope) inputRef.current?.focus(); }, [scope]);

  const close = () => {
    abortRef.current?.abort();
    const q = new URLSearchParams(params.toString());
    q.delete(TALK_PARAM);
    router.replace(`${pathname}${q.size ? `?${q}` : ""}`, { scroll: false });
  };

  const send = async (text: string, language?: string) => {
    const conv = convRef.current;
    if (!conv || !text.trim() || busy) return;
    const ctl = new AbortController();
    abortRef.current = ctl;
    setBusy(true);
    setError(null);
    setPending({ text, reply: "" });
    setDraft("");
    const done = await api.send(conv, text, {
      language, signal: ctl.signal, page: pathname,
      onEvent: (e) => {
        if (e.type === "text_delta") setPending((p) => (p ? { ...p, reply: p.reply + e.text } : p));
        for (const l of listeners.current) l(e);
      },
    });
    if (done.type === "error") setError(done.error);
    // A typed approval saved a card: the page behind the panel shows the change.
    if (done.type === "done" && done.applied) router.refresh();
    apply(await api.state(conv));
    setPending(null);
    setBusy(false);
    abortRef.current = null;
  };

  const act = async (run: () => ReturnType<typeof api.confirm>) => {
    setBusy(true);
    try { apply(await run()); router.refresh(); } catch { setError(t("assistant.error")); }
    setBusy(false);
  };

  if (!scope) return null;
  return (
    <AssistantPanelView
      scope={scope} view={view} pending={pending} busy={busy} error={error} draft={draft} setDraft={setDraft} inputRef={inputRef} greeting={greeting}
      onSend={() => void send(draft)}
      onStop={() => abortRef.current?.abort()}
      onClose={close}
      onNew={() => { setView(null); api.open(scope, { fresh: true }).then((r) => { apply(r); setGreeting(r.view?.greeting ?? null); }).catch(() => setError(t("assistant.error"))); }}
      onConfirm={(id) => void act(() => api.confirm(id))}
      onConfirmAll={(ids) => void act(() => api.confirmAll(ids))}
      onDiscard={(id) => void act(() => api.discard(id))}
      onPublishNext={(id) => void act(() => api.proposePublish(id))}
      onEdit={(c) => { setDraft(t("assistant.change.edit_prefill", { summary: c.summary })); inputRef.current?.focus(); }}
      mic={
        <AssistantMicSlot
          api={api} conversationId={convRef.current} busy={busy} disabled={!(view?.canConfirm ?? false)}
          appendText={(x) => setDraft((d) => (d ? `${d} ${x}` : x))}
          send={send}
          cancel={() => abortRef.current?.abort()}
          onTurnEvent={(l) => { listeners.current.add(l); return () => { listeners.current.delete(l); }; }}
        />
      }
    />
  );
}
