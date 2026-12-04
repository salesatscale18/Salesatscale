"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { BuyerChat, BuyerMessage, LinkPreview } from "@/lib/simulator/service";
import { boldSegments } from "@/lib/agent/app-message";
import { QuoteCard } from "@/components/sas/quote-card";
import { replyButtonsAfter } from "@/lib/agent/quote-replies";
import { isQuoteMessageText } from "@/lib/agent/quote-message";
import { QUOTE_CARD_WAIT_MS, brandTextColors } from "@/lib/simulator/rules";
import { translator, type Locale, type MessageKey } from "@/lib/i18n";
import { VoiceClient, type CallFailReason, type VoiceCallEvents } from "@/lib/voice/client/voice-client";
import { CALL_PHASES, callLength, composerAfterVoice, flushQueued, routeBuyerText } from "@/lib/voice/client/buyer-ui";
import { placeLiveLines, type LiveLine } from "@/lib/voice/client/live-text";
import { mirrorPhase } from "@/lib/voice/client/bubble";
import { useNow, useVoiceSnapshot } from "@/components/sas/voice/voice-call";
import { LiveCallStage, type StageAction, type StageCard } from "@/components/sas/voice/live-call-stage";
import { barView } from "@/lib/voice/client/view";
import type { AgentPicture } from "@/lib/voice/agent-picture";
import { BuyerCallBar, ChatVoiceBubble, useLiveAgentText } from "./voice";
import { useBackGuard } from "@/lib/voice/client/back-guard";
import { LeaveSheet } from "@/components/sas/voice/leave-sheet";
import { Icon } from "@/components/sas/icon";
import type { BuyerVoiceState } from "@/lib/voice/buyer";
import { resumeSmsAction } from "./actions";
import { rememberZoneAction } from "./reach-actions";
// Reach RB: the talk-now, new-time and booking cards, and the "SMS sent" chips (board ReachChat).
import { BookingCard, CardRow, chipsBefore, NewTimeCard, SmsChip, TalkNowCard, useBuyerZone } from "./reach";
import type { ChatReach } from "@/lib/chat/reach";
import { cursorOf, placeBookingCards } from "@/lib/chat/booking-order";
import type { TalkNow } from "@/lib/follow-ups/named-time";
import type { HoldGreetingControls } from "@/app/h/[token]/call-ready";

export type ChatStrings = {
  bannerLead: string; banner: string; automated: string; typing: string; typingLabel: string; placeholder: string; send: string; ended: string; expired: string;
  closedBy: string; today: string; yesterday: string; openForm: string; formLabel: string; payNow: string; payLabel: string; todayWord: string; perMonth: string;
  empty: string; notSent: string; messages: string; sent: string; delivered: string; read: string;
  /** Reply buttons after the close ("Sounds good" / "Change something"). */
  replyYes: string; replyChange: string; replies: string;
  refused: Record<string, string>;
  /** Text messages (board ReachChat): the stop link at the top, and the chat menu. */
  smsStop: string; menu: string; smsOn: string; smsOnDone: string;
};

/** The buyer's text messages on a real lead's chat: the stop page, whether they are stopped, and whether this visit came from an SMS. */
export type ChatSms = { stopUrl: string; stopped: boolean; fromSms: boolean; resumed?: boolean };


/**
 * What a parent page may do with the chat (the lead page hand-over, /h/<token>, mounts the chat in the same
 * document): start the call inside the parent's own click (so the tap unlocks audio and the microphone prompt
 * comes from it), and focus the composer. `canCall`: the voice client exists (the chat is mounted with voice).
 *
 * startCall({ holdGreeting: true }) (the hand-over): synchronous in the tap, as without it; the call connects but the
 * agent's opening line waits until releaseGreeting() (call it once the chat is on screen; idempotent). ChatClient's
 * events (controls.onCallEvents) say when it is ready (onReady) or why it failed. Safety nets: the greeting goes 8 s after onReady when
 * not released (lib/voice/client/voice-client.ts HOLD_RELEASE_MS); the relay ends a call whose greeting was not
 * released within 15 s as not started (lib/voice/engine.ts VOICE_HOLD_GREETING_MS), which fires onFailed("connect_failed").
 */
export type ChatControls = {
  /** `holdGreeting` (the hand-over's readiness contract, app/h/[token]/call-ready.ts). */
  startCall(opts?: { holdGreeting?: boolean }): void;
  focusComposer(): void;
  /** Fetches the chat's newest messages now (the hand-over shows the written opener it just posted before revealing the chat). */
  refresh(): Promise<void>;
  canCall: boolean;
} & HoldGreetingControls;

/**
 * A call attempt's events for a parent page (the lead page hand-over keeps its "thinking" ring until onReady), see
 * lib/voice/client/voice-client.ts VoiceCallEvents. onFailed fires at most once per attempt and never after onReady,
 * except "connect_failed" when the call drops before the greeting was released. Reasons: "mic_denied" (blocked),
 * "mic_unavailable" (no microphone), "gate_refused" (the server's gates refused the call: the chat's POST answered
 * `unavailable`, or the relay refused it at a gate), "busy" (a call already running, or rate limited),
 * "connect_failed" (the POST or the socket failed, the connection dropped, not ready in time, or the greeting was
 * never released), "other".
 */
export type ChatCallEvents = VoiceCallEvents;
export type { CallFailReason };

/** The chat's POST that creates a call refused it (`reason`): the hand-over's failure reason. */
export function startRefusal(reason: string | undefined): CallFailReason {
  // The server's voice gates (a real buyer is not told which; a simulated chat or the seller's staff also get `gate`).
  if (reason === "unavailable") return "gate_refused";
  if (reason === "rate_limited" || reason === "already_in_call") return "busy";
  return "other";
}

/** The events of one attempt, told to every subscriber (a copy of the set: one that unsubscribes while told is fine). */
export function listenerEvents(listeners: Set<VoiceCallEvents>): VoiceCallEvents {
  const each = (f: (l: VoiceCallEvents) => void) => {
    for (const l of [...listeners]) {
      try {
        f(l);
      } catch (e) {
        console.error("[voice] call event listener failed", e);
      }
    }
  };
  return {
    onMicGranted: () => each((l) => l.onMicGranted?.()),
    onReady: () => each((l) => l.onReady?.()),
    onFailed: (reason) => each((l) => l.onFailed?.(reason)),
  };
}

/** The controls a parent page gets (ChatControls): `startCall` already goes through the parent's subscribers. */
export function chatControls(o: {
  startCall: (opts?: { holdGreeting?: boolean }) => void; client: () => VoiceClient | null; listeners: Set<VoiceCallEvents>; focusComposer: () => void;
  refresh?: () => Promise<void>;
}): ChatControls {
  return {
    startCall: (opts) => o.startCall({ holdGreeting: !!opts?.holdGreeting }),
    releaseGreeting: () => o.client()?.releaseGreeting(),
    onCallEvents: (handlers) => {
      const l: VoiceCallEvents = { ...handlers };
      o.listeners.add(l);
      return () => void o.listeners.delete(l);
    },
    focusComposer: o.focusComposer,
    refresh: o.refresh ?? (async () => undefined),
    canCall: !!o.client(),
  };
}

/**
 * Starts a call on the chat's voice client: begin() synchronously (the AudioContext starts inside the tap; nothing is
 * awaited before it), then the microphone, then the chat's POST (the server's gates and the ticket), then the socket.
 * A refusal or a failed request is told to `events` (onFailed) before the attempt ends.
 */
export function startChatCall(c: VoiceClient, o: {
  token: string; holdGreeting?: boolean; events?: VoiceCallEvents;
  onGate?: (reason: NonNullable<BuyerVoiceState["reason"]>) => void; fetchImpl?: typeof fetch;
}): void {
  c.begin({ holdGreeting: !!o.holdGreeting, events: o.events });
  const doFetch = o.fetchImpl ?? fetch;
  void (async () => {
    if (!(await c.prepare())) return;
    let failed: CallFailReason = "other";
    try {
      const res = await doFetch(`/chat/${o.token}/voice`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      const r = (await res.json().catch(() => ({}))) as {
        ok?: boolean; reason?: string; gate?: BuyerVoiceState["reason"];
        sessionId?: string; ticket?: string; wsUrl?: string; maxSec?: number; mode?: "scripted" | "live";
      };
      if (r.ok && r.sessionId && r.ticket && r.wsUrl) {
        c.start({ wsUrl: r.wsUrl, sessionId: r.sessionId, ticket: r.ticket, maxSec: r.maxSec ?? null, mode: r.mode ?? null });
        return;
      }
      failed = startRefusal(r.reason);
      if (r.gate) {
        // A simulated chat or the seller's staff: the button turns disabled with the reason (the server said why).
        c.failAttempt(failed);
        c.cancel();
        o.onGate?.(r.gate);
        return;
      }
    } catch {
      // The request itself failed (offline): shown as not available below.
      failed = "connect_failed";
    }
    c.failAttempt(failed);
    c.unavailable("error");
  })();
}

/** A message on the page: from the server, or the buyer's own still on its way (pending). */
type Shown = BuyerMessage & { pending?: "sending" | "confirmed" | "failed" };

const POLL_MS = 2000;
/** The ended call bar hides after this long (paused while hovered or focused). */
const BAR_HIDE_MS = 8000;
const URL_RE = /(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;

/** One inline double-check (single when only sent): grey, or the brand colour once read. */
function Tick({ state, label }: { state: "sent" | "delivered" | "read"; label: string }) {
  return (
    <svg className={`c-tick${state === "read" ? " c-tick--read" : ""}`} viewBox="0 0 20 12" role="img" aria-label={label}>
      <path d={state === "sent" ? "M4 6l3.5 3.5L14 3" : "M1 6l3.5 3.5L11 3M8 9.5L9 10.5 17 2.5"} />
    </svg>
  );
}

function Linked({ text }: { text: string }) {
  const parts = text.split(URL_RE);
  return <>{parts.map((p, i) => (i % 2 === 1 ? <a key={i} href={p} target="_blank" rel="noopener noreferrer">{p}</a> : <Fragment key={i}>{p}</Fragment>))}</>;
}

/**
 * An agent line as far as it was spoken (live text). Hidden from screen readers until it is whole (the log would
 * otherwise read it out word by word); then it is read once.
 */
function LiveText({ line }: { line: LiveLine }) {
  return <span aria-hidden={line.done ? undefined : true} data-live-text=""><Linked text={line.text} /></span>;
}

/** The live line's state, for the harness and tests: being spoken, cut by the buyer, or spoken whole. */
const liveState = (l: LiveLine) => (l.cut ? "cut" : l.done ? "done" : "speaking");

/** The app's quote message: WhatsApp-style `*bold*` lines (headline and totals) shown bold. */
function Bolded({ text }: { text: string }) {
  return <>{boldSegments(text).map((p, i) => (p.bold ? <b key={i}>{p.text}</b> : <Fragment key={i}>{p.text}</Fragment>))}</>;
}

/** Amounts and IDs stay left-to-right inside Hebrew text. */
const Num = ({ children }: { children: ReactNode }) => <span className="c-num">{children}</span>;

type CardStrings = Pick<ChatStrings, "formLabel" | "payLabel" | "todayWord" | "perMonth" | "openForm" | "payNow">;

function Card({ p, s, initials, dir }: { p: LinkPreview; s: CardStrings; initials: string; dir: "ltr" | "rtl" }) {
  return (
    <div className="c-card" dir={dir}>
      <div className="c-card__top">
        <span className="c-card__logo" aria-hidden="true">{initials}</span>
        <span className="c-card__text">
          <b className="c-card__seller">{p.seller}</b>
          {/* The buyer sees a version only from v2 on, as on the quote card and the form. */}
          {/* A signed form waiting for payment reads "Payment · PD-10002" (the order number once signed) with "Pay now" (same link, at the payment step). */}
          <span className="c-card__title">{p.pay ? s.payLabel : s.formLabel} · <Num>{p.ref.replace(/ v1$/, "")}</Num></span>
          {p.oneTime || p.recurring ? (
            <span className="c-card__sum">
              {p.oneTime ? <><Num>{p.oneTime}</Num> {s.todayWord}</> : null}
              {p.oneTime && p.recurring ? " + " : null}
              {p.recurring ? <><Num>{p.recurring}</Num>{s.perMonth}</> : null}
            </span>
          ) : null}
        </span>
      </div>
      <a className="c-card__btn" href={p.url} target="_blank" rel="noopener noreferrer" data-card-pay={p.pay ? "" : undefined}>{p.pay ? s.payNow : s.openForm}</a>
    </div>
  );
}

/** An earlier pay card folded to one line ("Payment · Q-1002 · latest is below"): no amount, no button. */
function FoldedPay({ p, template, dir }: { p: LinkPreview; template: string; dir: "ltr" | "rtl" }) {
  const [before, after = ""] = template.split("{order}");
  return (
    <div className="c-card c-card--folded" dir={dir} data-pay-folded="">
      <span className="c-card__folded">{before}<Num>{p.ref.replace(/ v1$/, "")}</Num>{after}</span>
    </div>
  );
}

/** The calendar day in the market's time zone (R5-3), so the date separators match the times. */
const dayKeyIn = (timeZone: string) => (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);

/**
 * The buyer's chat: polls `messages?after=<id>` every 2 s while the tab is
 * visible, sends with Enter (Shift+Enter for a new line), shows "typing…"
 * while an agent turn runs, and announces new replies to screen readers.
 * The layout never flips; banner, header, card, separators and bar take the
 * lead's direction and every bubble is dir="auto".
 */
export function ChatClient({ token, lang, seller, initials, strings, initial, timeZone = "UTC", rememberZone = false, voice = null, simulated = true, sms = null, reach: initialReach = null, talkNow = null, controls, guardBack = true, startOver = null }: {
  token: string; lang: string; seller: string; initials: string; strings: ChatStrings; initial: BuyerChat;
  /** A simulated buyer's chat: the "Simulated chat" banner shows (never on a real buyer's chat). */
  simulated?: boolean;
  /** A real lead's text messages: the stop link (opened from an SMS) and the chat menu. Null: no SMS on this chat. */
  sms?: ChatSms | null;
  /**
   * RB3: the buyer's zone before the browser's is known (the server render): the one stored for this buyer, else the
   * lead's market zone. Every time on the page (bubbles, dates, call rows, chips and cards) then uses the browser's.
   */
  timeZone?: string;
  /** A real buyer (not the seller's staff): the browser's zone is stored for the buyer when it differs from `timeZone`. */
  rememberZone?: boolean;
  /** Buyer calls (live voice): null while voice calls are off for the platform (nothing changes on the page). */
  voice?: {
    agentName: string; gender: string; /** The voice bubble's tab link to this conversation's order form tabs (lib/voice/tab-key.ts). */ tabKey?: string | null;
    /** The live call stage: the version's agent picture (default the sparkle) and whether a person can join (hand-over set). */
    picture?: AgentPicture; canJoin?: boolean;
  } | null;
  /** Reach RB: the booking card's state and the SMS chips (refreshed on every poll). */
  reach?: ChatReach | null;
  /** Reach RB: opened from the named-time SMS: the talk-now card, or the new-time card after the second SMS. */
  talkNow?: TalkNow | null;
  /** Optional: given the chat's controls once mounted (the lead page hand-over's "Talk now" and "Chat in writing"). */
  controls?: (api: ChatControls) => void;
  /** The Back guard (board VoiceBubbleBack); off while a parent keeps the chat off screen. Default on. */
  guardBack?: boolean;
  /** A lead page preview run only (decided on the server, never for a real buyer): "Start over" to the empty preview form. */
  startOver?: { href: string; label: string } | null;
}) {
  // Reach RB: card state, and the buyer's own zone for every time on the page (the browser's, else the stored or market one).
  const [reach, setReach] = useState<ChatReach | null>(initialReach);
  const [talkCard, setTalkCard] = useState<"talk_now" | "new_time" | null>(talkNow?.kind ?? null);
  const buyerZone = useBuyerZone(timeZone);
  // RB3: store the browser's zone for this buyer (once, when it differs), so the next render and the server's texts use it.
  useEffect(() => {
    if (rememberZone && buyerZone !== timeZone) void rememberZoneAction(token, buyerZone).catch(() => undefined);
  }, [rememberZone, buyerZone, timeZone, token]);
  const [items, setItems] = useState<Shown[]>(initial.messages);
  const [cards, setCards] = useState(initial.cards ?? {});
  const [typing, setTyping] = useState(initial.typing);
  const [ended, setEnded] = useState(initial.ended);
  // The link went idle for 14 days while the page was open: the server answers 410.
  const [expired, setExpired] = useState(false);
  const [closedAt, setClosedAt] = useState(initial.closedAt);
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [announce, setAnnounce] = useState("");
  const [calls, setCalls] = useState(initial.calls ?? []);
  // The chat's current language (the buyer's latest message): the booking and talk-now cards follow it as it changes.
  const [cardLang, setCardLang] = useState<string>(initial.language ?? lang);
  const [foldedPay, setFoldedPay] = useState<Record<string, string>>(initial.foldedPay ?? {});
  // "Switch to voice" (live voice): the server's gates, refreshed on every poll (with the reason on a simulated chat or for the seller's signed-in staff).
  const [voiceState, setVoiceState] = useState<BuyerVoiceState>(initial.voice ?? { available: false });
  const [barHidden, setBarHidden] = useState(false);
  // The live call stage (components/sas/voice/live-call-stage.tsx): the ended view after a call (until "Back to chat"
  // or "Call again"), "Show the whole conversation", the cards the buyer closed on the stage, the messages the chat had
  // when the call started (what came after is "from this call"), and "Chat" (ends the voice part without the ended view).
  const [endedView, setEndedView] = useState(false);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [closedCards, setClosedCards] = useState<ReadonlySet<string>>(() => new Set());
  const callBase = useRef<Set<string> | null>(null);
  const skipEnded = useRef(false);
  const clientRef = useRef<VoiceClient | null>(null);
  if (voice && !clientRef.current && typeof window !== "undefined") clientRef.current = new VoiceClient();
  const callSnap = useVoiceSnapshot(clientRef.current);
  const inCall = CALL_PHASES.has(callSnap.phase);
  // Live text (owner, 26 Nov): the agent's line shows word by word while it is spoken (display only; the stored line
  // replaces it in place). Each line remembers which messages the chat had when it first showed (placeLiveLines).
  const liveLines = useLiveAgentText(clientRef.current, inCall);
  const liveSeen = useRef(new Map<string, { ids: Set<string>; at: Date }>());
  const liveSize = liveLines.reduce((n, l) => n + l.text.length, 0);
  // The call's phase as of now (quick-reply handlers may be older than the last render).
  const phaseRef = useRef(callSnap.phase);
  phaseRef.current = callSnap.phase;
  /** Text sent while a call was starting: waits for it (see send). */
  const queued = useRef<{ id: string; text: string }[]>([]);
  const tr = translator((lang === "he" ? "he" : "en") as Locale);
  const logRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const lastId = useRef<string | null>(cursorOf(initial.messages));
  const busy = useRef(false);
  const base = `/chat/${token}/messages`;
  const locale = lang === "he" ? "he-IL" : "en-GB";
  const dir = lang === "he" ? "rtl" : "ltr";
  // Cards (order-form and pay cards, the reply buttons under the quote's close, booking cards) in the chat's current
  // language, which the poll keeps up to date; quote cards come from the server already in it. Messages stay as written.
  const cardDir = cardLang === "he" ? "rtl" : "ltr";
  const cardStrings = useMemo(() => {
    const ct = translator((cardLang === "he" ? "he" : "en") as Locale);
    return {
      formLabel: ct("buyer.sim.form_label"), payLabel: ct("buyer.sim.pay_label"), todayWord: ct("buyer.sim.today_word"), perMonth: ct("buyer.sim.per_month"),
      openForm: ct("buyer.sim.open_form"), payNow: ct("buyer.sim.pay_now"), replyYes: ct("buyer.qcard.reply_yes"), replyChange: ct("buyer.qcard.reply_change"),
      replies: ct("buyer.qcard.replies"),
      // "Payment · {order} · latest is below": an earlier pay card of an order folded under a newer one.
      payFolded: ct("buyer.sim.pay_folded"),
    };
  }, [cardLang]);

  const pollRef = useRef<() => Promise<void>>(async () => undefined);
  const poll = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      const res = await fetch(`${base}${lastId.current ? `?after=${lastId.current}` : ""}`, { cache: "no-store" });
      if (res.status === 410) { setExpired(true); setEnded(true); return; }
      if (!res.ok) return;
      const data = (await res.json()) as BuyerChat;
      setTyping(data.typing);
      setEnded(data.ended);
      setClosedAt(data.closedAt);
      // Every card comes back on every poll: an approved, replaced or expired quote changes in place.
      setCards(data.cards ?? {});
      setCalls(data.calls ?? []);
      // Earlier pay cards fold once a newer one for the same order is posted (every poll carries them all).
      setFoldedPay(data.foldedPay ?? {});
      if (data.language) setCardLang(data.language);
      if (data.voice) setVoiceState(data.voice);
      const polledReach = (data as BuyerChat & { reach?: ChatReach }).reach;
      if (polledReach) setReach(polledReach);
      // Messages confirmed by the server before this poll started are now in its answer.
      setItems((cur) => {
        const known = new Set(cur.map((m) => m.id));
        const fresh = data.messages.filter((m) => !known.has(m.id));
        if (fresh.length === 0) return cur;
        const kept = cur.filter((m) => m.pending !== "confirmed");
        return [...kept.filter((m) => !m.pending), ...fresh, ...kept.filter((m) => m.pending)];
      });
      const incoming = data.messages.filter((m) => m.from !== "buyer");
      if (incoming.length) setAnnounce(incoming.map((m) => `${m.name ?? seller}: ${m.body}`).join("\n"));
      if (data.messages.length) lastId.current = cursorOf(data.messages);
    } catch {
      // Offline for a moment: the next poll catches up.
    } finally {
      busy.current = false;
    }
  }, [base, seller]);
  pollRef.current = poll;

  useEffect(() => {
    const tick = () => { if (document.visibilityState === "visible") void poll(); };
    const id = window.setInterval(tick, POLL_MS);
    document.addEventListener("visibilitychange", tick);
    return () => { window.clearInterval(id); document.removeEventListener("visibilitychange", tick); };
  }, [poll]);

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    // The bubble's room at the bottom appears with the call: keep the last message in view.
    // A line spoken word by word grows at the bottom: it stays in view as it does.
    // Opening "Show the whole conversation" on the call stage shows its end too.
  }, [items.length, typing, calls.length, inCall, liveSize, transcriptOpen, endedView]);

  const grow = () => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    // border-box: scrollHeight leaves out the 1 px borders, so add them (else a few lines scroll by 2 px).
    el.style.height = `${Math.min(el.scrollHeight + el.offsetHeight - el.clientHeight, 120)}px`;
  };

  /** A normal chat message (the agent answers in the chat). */
  const chatSend = async (text: string) => {
    const clientId = crypto.randomUUID();
    setNotice(null);
    setItems((cur) => [...cur, { id: clientId, from: "buyer", body: text, at: new Date().toISOString(), status: null, name: null, previews: [], pending: "sending" }]);
    let reason: string | null = null;
    try {
      const res = await fetch(base, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, clientId }) });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; reason?: string };
      if (!res.ok || !data.ok) reason = data.reason ?? "error";
    } catch {
      reason = "error";
    }
    setItems((cur) => cur.map((m) => (m.id === clientId ? { ...m, pending: reason ? "failed" : "confirmed" } : m)));
    if (reason) {
      setNotice(strings.refused[reason] ?? strings.notSent);
      if (reason === "opted_out") setEnded(true);
      if (reason === "expired") { setExpired(true); setEnded(true); }
    } else {
      setTyping(true);
    }
    void poll();
  };

  /**
   * Sends the draft, or a reply button's text: every send on the page goes
   * through here. During a call it goes into the call as a typed buyer turn
   * (the agent answers by voice; the call stores it once); while the call is
   * still starting it waits and goes into the call once live, or into the chat
   * if the call never starts (routeBuyerText).
   */
  const send = async (quick?: string) => {
    const text = (quick ?? draft).trim();
    if (!text || ended) return;
    if (quick === undefined) setDraft("");
    requestAnimationFrame(grow);
    const c = clientRef.current;
    const route = c ? routeBuyerText(phaseRef.current) : "chat";
    if (route === "call" && c?.sendText(text)) return;
    if (route === "queue" || (route === "call" && c)) {
      // Shown as on its way until the call stores it (the poll brings it back once).
      const id = `queued-${crypto.randomUUID()}`;
      queued.current.push({ id, text });
      setItems((cur) => [...cur, { id, from: "buyer", body: text, at: new Date().toISOString(), status: null, name: null, previews: [], pending: "sending" }]);
      return;
    }
    await chatSend(text);
  };

  // Queued text: into the call once it is live, or into the chat if the call never got there.
  useEffect(() => {
    const action = flushQueued(callSnap.phase);
    if (action === "wait" || !queued.current.length) return;
    const list = queued.current;
    queued.current = [];
    const ids = new Set(list.map((q) => q.id));
    setItems((cur) => cur.filter((m) => !ids.has(m.id)));
    for (const q of list) {
      if (action === "call" && clientRef.current?.sendText(q.text)) continue;
      void chatSend(q.text);
    }
  }, [callSnap.phase]);

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };

  // The parent's call-event subscribers (controls.onCallEvents); a call the parent starts reports to them.
  const callListeners = useRef(new Set<VoiceCallEvents>());
  /**
   * Switches the chat to voice: audio unlocked in this tap, the microphone (the browser's own prompt), then the
   * server checks the gates and gives the ticket. No notice in between: it is the same conversation by voice.
   * `parent`: started by the parent page's controls (its onCallEvents subscribers hear about this attempt); the chat's own buttons
   * are not. `holdGreeting`: see ChatControls.
   */
  const startCall = (opts: { holdGreeting?: boolean; parent?: boolean } = {}) => {
    const c = clientRef.current;
    // A second tap before the page re-rendered (a double tap) must not restart the call being set up.
    if (!c || CALL_PHASES.has(c.getSnapshot().phase)) return;
    setBarHidden(false);
    // The live call stage starts fresh: no ended view, the transcript folded, no cards from an earlier call.
    setEndedView(false);
    setTranscriptOpen(false);
    setClosedCards(new Set());
    callBase.current = null;
    skipEnded.current = false;
    startChatCall(c, {
      token, holdGreeting: !!opts.holdGreeting, events: opts.parent ? listenerEvents(callListeners.current) : undefined,
      onGate: (reason) => setVoiceState({ available: false, reason }),
    });
  };
  // A parent's controls call the latest startCall synchronously (no await, no timer, no state round-trip before it).
  const startCallRef = useRef(startCall);
  startCallRef.current = startCall;
  useEffect(() => {
    controls?.(chatControls({
      startCall: (opts) => startCallRef.current({ ...opts, parent: true }), client: () => clientRef.current, listeners: callListeners.current,
      focusComposer: () => inputRef.current?.focus(),
      refresh: async () => {
        // A poll already on its way may have left before the newest message: wait for it (at most 2 s), then poll again.
        for (let i = 0; i < 40 && busy.current; i++) await new Promise((r) => setTimeout(r, 50));
        await pollRef.current();
      },
    }));
  }, [controls]);
  // When a call ends: fetch its stored lines and the call row now, then let the bar go after a moment.
  useEffect(() => {
    if (callSnap.phase === "ended") void poll();
  }, [callSnap.phase, poll]);
  // The ended bar goes after 8 s, but never while the pointer is over it or focus is in it (the timer starts again after).
  const [barHold, setBarHold] = useState(false);
  useEffect(() => {
    if (callSnap.phase !== "ended" || barHold) return;
    const id = window.setTimeout(() => setBarHidden(true), BAR_HIDE_MS);
    return () => window.clearTimeout(id);
  }, [callSnap.phase, barHold]);
  useEffect(() => () => clientRef.current?.dispose(), []);
  // The bar above the chat shows only what the bubble cannot carry: connecting, the microphone, errors and refusals,
  // reconnecting, and the short ended note. While the call is live the bubble is the indicator (owner, 21 Nov).
  const showBar = !!voice && !!clientRef.current && callSnap.phase !== "idle" && callSnap.phase !== "live" && !barHidden;
  // Back (board VoiceBubbleBack): "End the call?" during a call (the voice stops, the chat stays), else "Leave the chat?" (also for the seller's staff);
  // nothing once the link expired. During a call, closing or reloading the tab gets the browser's leave prompt.
  const callOn = !!voice && inCall && callSnap.phase !== "ending";
  // Voice mode (board VoiceBubbleBack 1): connecting, live (standby too), reconnecting, ending. The composer is hidden
  // and the voice bar takes its place; End call (or the call's own end) brings the composer back, focused on desktop
  // only (a phone would pop its keyboard): composerAfterVoice.
  const voiceMode = !!voice && inCall && mirrorPhase(callSnap.phase) !== null;
  const wasVoice = useRef(false);
  useEffect(() => {
    if (composerAfterVoice(wasVoice.current, voiceMode, !!window.matchMedia?.("(pointer: fine)").matches) === "focus") inputRef.current?.focus();
    wasVoice.current = voiceMode;
  }, [voiceMode]);
  // The live call stage: on while voice mode is on, then the ended view once the call ended (not after "Chat").
  const wasStage = useRef(false);
  useEffect(() => {
    if (wasStage.current && !voiceMode && callSnap.phase === "ended" && !skipEnded.current) setEndedView(true);
    wasStage.current = voiceMode;
  }, [voiceMode, callSnap.phase]);
  const showStage = !!voice && (voiceMode || endedView);
  // The messages already there when the call started: anything after them is "from this call".
  if (voiceMode && !callBase.current) callBase.current = new Set(items.map((m) => m.id));
  const stageNow = useNow(callSnap.phase === "live" || callSnap.phase === "reconnecting");
  // Not while a parent keeps the chat off screen (the lead page hand-over): its sheet would be invisible.
  const backGuard = useBackGuard({ ask: expired ? null : callOn ? "end_call" : "leave_chat", liveCall: callOn, onEndCall: () => clientRef.current?.end(), enabled: guardBack });
  const showTalk = !!voice && voiceState.available && !inCall && !ended;
  // A gate off, and the server said why (a simulated chat, or the seller's signed-in staff): the button stays, disabled, with the reason under the composer.
  const whyOff = !!voice && !voiceState.available && !!voiceState.reason && !inCall && !ended
    ? tr(`buyer.voice.why.${voiceState.reason}` as MessageKey) : null;

  // One zone for the whole page (RB3): the buyer's.
  const dayKey = dayKeyIn(buyerZone);
  const now = new Date();
  const yesterday = new Date(now.getTime() - 86_400_000);
  const dateLabel = (d: Date) => dayKey(d) === dayKey(now) ? strings.today
    : dayKey(d) === dayKey(yesterday) ? strings.yesterday
    : new Intl.DateTimeFormat(locale, { timeZone: buyerZone, day: "numeric", month: locale.startsWith("he") ? "long" : "short", ...(dayKey(d).slice(0, 4) !== dayKey(now).slice(0, 4) ? { year: "numeric" } : {}) }).format(d);
  const timeOf = (d: Date) => new Intl.DateTimeFormat(locale, { timeZone: buyerZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);

  /** Said (or typed) in a call: the line's clock time like every other line, with a mark (board VoiceBuyer 3). (The
   *  seller's views, the test lab and the call block keep the time in the call.) */
  const spokenMark = (typed: boolean, d: Date, iso: string) => (
    <span className="c-spoken" title={tr(typed ? "buyer.voice.typed_at" : "buyer.voice.spoken_at", { time: timeOf(d) })} data-spoken="">
      <svg viewBox="0 0 24 24" role="img" aria-label={tr(typed ? "buyer.voice.typed_at" : "buyer.voice.spoken_at", { time: timeOf(d) })}>
        <path d={typed ? "M2 6h20v12H2zM6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10" : "M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3ZM19 10v2a7 7 0 0 1-14 0v-2M12 19v3"} />
      </svg>
      <time dateTime={iso} suppressHydrationWarning>{timeOf(d)}</time>
    </span>
  );

  // Live text: which stored message each line being spoken is (its row shows the line as far as it was said), and the
  // lines with no stored message yet (shown after the messages). Each line notes the messages there when it first showed.
  for (const l of liveLines) if (!liveSeen.current.has(l.key)) liveSeen.current.set(l.key, { ids: new Set(items.map((m) => m.id)), at: new Date() });
  const livePlace = placeLiveLines(
    items.map((m) => ({ id: m.id, agentCall: m.from === "agent" && !!m.call && !m.call.typed, body: m.body })), liveLines, (k) => liveSeen.current.get(k)?.ids,
  );
  const liveByKey = new Map(liveLines.map((l) => [l.key, l]));
  const liveOf = new Map([...livePlace.byMessage].map(([id, key]) => [id, liveByKey.get(key)!]));

  const rows: ReactNode[] = [];
  let prevDay = "";
  const separator = (d: Date, key: string) => {
    if (dayKey(d) === prevDay) return;
    prevDay = dayKey(d);
    rows.push(<div key={key} className="c-date" role="separator" dir={dir} suppressHydrationWarning>{dateLabel(d)}</div>);
  };
  const repliesAfter = ended || typing ? null : replyButtonsAfter(items, cards);
  // Each finished call is framed by two rows between the messages: where it started (connected) and where it ended;
  // a short call with nothing from the buyer is one row only (its summary).
  const callRows = [...calls.flatMap((c) => [...(c.empty ? [] : [{ c, at: c.startedAt, start: true }]), { c, at: c.at, start: false }])].sort((a, b) => a.at.localeCompare(b.at) || Number(b.start) - Number(a.start));
  const pushCall = ({ c, start }: (typeof callRows)[number]) => {
    const at = new Date(start ? c.startedAt : c.at);
    separator(at, `d-${c.id}-${start ? "s" : "e"}`);
    rows.push(
      <div key={`call-${c.id}-${start ? "start" : "end"}`} className="c-call" dir={dir} data-call-row={start ? "start" : "end"}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z" /></svg>
        <span>{start ? tr("buyer.voice.call_started", { time: timeOf(at) }) : tr("buyer.voice.call_row", { length: callLength(c.durationSec, tr), time: timeOf(at) })}</span>
      </div>,
    );
  };
  // Reach RB: "SMS sent · Sat 21:00" chips, each before the message it points to.
  const chipsLeft = [...(reach?.sms ?? [])];
  // RB3: the booking card right under the agent's line that offered it, also when that line arrives in a later poll.
  const shown = placeBookingCards(items, (m) => ({ id: m.id, actor: m.from, isCard: m.kind === "booking", offersCard: !!m.offersBooking }));
  shown.forEach((m, i) => {
    const d = new Date(m.at);
    // A call's start row goes before its first line (spoken lines are stored after the call connected).
    while (callRows.length && callRows[0].at <= m.at) pushCall(callRows.shift()!);
    separator(d, `d-${m.id}`);
    for (const c of chipsBefore(chipsLeft, m.id, m.at)) rows.push(<SmsChip key={`sms-${c.at}`} at={c.at} tz={buyerZone} lang={lang} />);
    // Reach RB: the latest booking card books; older ones stay as their text.
    if (m.kind === "booking" && reach?.booking && reach.booking.offerMessageId === m.id) {
      rows.push(<CardRow key={m.id}><BookingCard token={token} booking={reach.booking} tz={buyerZone} lang={cardLang} seller={seller} onReach={setReach} /></CardRow>);
      return;
    }
    const card = cards[m.id];
    if (card) {
      // The app's quote message shows as the designed card; the stored text stays the fallback (and what WhatsApp sends).
      rows.push(
        <div key={m.id} className="c-msg c-msg--in c-msg--card">
          <QuoteCard card={card} />
        </div>,
      );
      return;
    }
    // A quote message whose card has not arrived yet: a quiet placeholder, never its raw text (the server sends both
    // together; this covers a card that is late). After QUOTE_CARD_WAIT_MS it shows as text, as the server does.
    if (m.from === "agent" && !m.call && (m.kind === "quote" || isQuoteMessageText(m.body)) && Date.now() - new Date(m.at).getTime() < QUOTE_CARD_WAIT_MS) {
      rows.push(
        <div key={m.id} className="c-msg c-msg--in c-msg--card">
          <div className="c-card-wait" role="status" aria-label={strings.typingLabel} data-quote-waiting=""><i /><i /><i /></div>
        </div>,
      );
      return;
    }
    // Live text: an agent line of the call being spoken shows as far as it was said (a text-out reply's row is stored
    // before its voice: it shows from its first word), in the same place, under the same key, as its live bubble had.
    const live = liveOf.get(m.id);
    if (live && !live.text) return;
    const answered = shown.slice(i + 1).some((n) => n.from !== "buyer" && !n.pending);
    const state = m.from !== "buyer" ? null : m.pending === "sending" || m.pending === "failed" ? "sent" : answered ? "read" : "delivered";
    const side = m.from === "buyer" ? "out" : "in";
    // A link with a card shows as the card (artboard SimDesktop), not as a raw URL; a message that is only the link is the card alone.
    const text = m.previews.reduce((b, p) => b.split(p.url).join(""), m.body).replace(/[ \t]+\n/g, "\n").replace(/\n{2,}/g, "\n").trim();
    const onlyLink = m.previews.length > 0 && !text && !live;
    rows.push(
      <div key={live ? `live-${live.key}` : m.id} className={`c-msg c-msg--${side}${m.pending === "failed" ? " c-msg--failed" : ""}`} data-live-line={live ? liveState(live) : undefined}>
        {m.from === "human" && m.name ? <span className="c-who" dir="auto">{m.name}</span> : null}
        {onlyLink ? null : (
          <div className={`c-bubble${m.kind ? ` c-bubble--${m.kind}` : ""}`} dir="auto" data-kind={m.kind}>
            {live ? <LiveText line={live} /> : m.kind === "quote" ? <Bolded text={m.body} /> : <Linked text={m.previews.length ? text : m.body} />}
            <span className="c-meta">
              {m.call ? spokenMark(m.call.typed, d, m.at) : <time dateTime={m.at} suppressHydrationWarning>{timeOf(d)}</time>}
              {m.pending === "failed" ? <span>· {strings.notSent}</span> : null}
              {state ? <Tick state={state} label={strings[state]} /> : null}
            </span>
          </div>
        )}
        {m.previews.map((p) => (
          // An earlier pay card of an order with a newer one below (the server marks it): one line, no amount, no button,
          // in the chat's current language and direction like every other card.
          foldedPay[`${m.id} ${p.url}`] !== undefined
            ? <FoldedPay key={p.url} p={p} template={cardStrings.payFolded} dir={cardDir} />
            : <Card key={p.url} p={p} s={cardStrings} initials={initials} dir={cardDir} />
        ))}
      </div>,
    );
    if (m.id === repliesAfter) {
      rows.push(
        <div key={`r-${m.id}`} className="c-replies" role="group" aria-label={cardStrings.replies} dir={cardDir} data-reply-buttons="">
          <button type="button" className="c-reply" onClick={() => void send(cardStrings.replyYes)}>{cardStrings.replyYes}</button>
          <button type="button" className="c-reply" onClick={() => void send(cardStrings.replyChange)}>{cardStrings.replyChange}</button>
        </div>,
      );
    }
  });
  callRows.forEach(pushCall);
  // Live lines no stored message is yet: after the messages, as the agent's next line will be.
  for (const l of livePlace.standalone) {
    if (!l.text) continue;
    const at = liveSeen.current.get(l.key)?.at ?? new Date();
    rows.push(
      <div key={`live-${l.key}`} className="c-msg c-msg--in" data-live-line={liveState(l)}>
        <div className="c-bubble" dir="auto">
          <LiveText line={l} />
          <span className="c-meta">{spokenMark(false, at, at.toISOString())}</span>
        </div>
      </div>,
    );
  }
  for (const c of chipsLeft) rows.push(<SmsChip key={`sms-${c.at}`} at={c.at} tz={buyerZone} lang={lang} />);
  // Reach RB: talk now at the time the buyer asked for (Talk now starts voice mode through the chat's own switch).
  const canTalk = !!voice && voiceState.available && !inCall && !ended;
  if (talkNow && talkCard === "talk_now" && !ended) {
    rows.push(
      <CardRow key="talk-now">
        <TalkNowCard
          talk={talkNow} tz={buyerZone} lang={cardLang} canTalk={canTalk}
          onTalk={() => { setTalkCard(null); startCall(); }}
          onWrite={() => { setTalkCard(null); inputRef.current?.focus(); }}
          onPickAnother={() => setTalkCard("new_time")}
        />
      </CardRow>,
    );
  } else if (talkCard === "new_time" && !ended) {
    rows.push(<CardRow key="new-time"><NewTimeCard token={token} tz={buyerZone} lang={cardLang} canTalk={canTalk} onTalk={() => { setTalkCard(null); startCall(); }} /></CardRow>);
  }
  if (closedAt) {
    separator(new Date(closedAt), "d-closed");
    rows.push(
      <div key="closed" className="c-sys" role="status" dir={dir}>
        {strings.closedBy.split("{seller}").map((part, i) => (i === 0 ? part : <Fragment key={i}><bdi>{seller}</bdi>{part}</Fragment>))}
        {" · "}<time className="c-num" dateTime={closedAt} suppressHydrationWarning>{timeOf(new Date(closedAt))}</time>
      </div>,
    );
  }
  const showTyping = typing && !ended;

  // The live call stage: what this call produced (a quote, an order form or pay card, a booking card), each drawn with
  // the chat's own card; the ones not closed show on the stage during the call, all of them in "From this call" after.
  const produced: StageCard[] = [];
  let formUrl: string | null = null;
  if (showStage && callBase.current) {
    for (const m of items) {
      if (callBase.current.has(m.id) || m.pending) continue;
      if (cards[m.id]) produced.push({ key: m.id, title: tr("buyer.voice.stage.card.quote"), node: <QuoteCard card={cards[m.id]} />, bare: true, onColor: brandTextColors(cards[m.id].brand).onBrand, closeLabel: tr("buyer.voice.stage.close_quote") });
      if (m.kind === "booking" && reach?.booking && reach.booking.offerMessageId === m.id) {
        produced.push({
          key: m.id, title: tr("buyer.voice.stage.card.booking"),
          node: <BookingCard token={token} booking={reach.booking} tz={buyerZone} lang={cardLang} seller={seller} onReach={setReach} />,
        });
      }
      for (const p of m.previews) {
        if (foldedPay[`${m.id} ${p.url}`] !== undefined) continue;
        if (!p.pay) formUrl = p.url;
        produced.push({ key: `${m.id} ${p.url}`, title: p.pay ? cardStrings.payLabel : cardStrings.formLabel, node: <Card p={p} s={cardStrings} initials={initials} dir={cardDir} /> });
      }
    }
  }
  const stageEndedActions: StageAction[] = [];
  const backToChat = () => {
    setEndedView(false);
    setBarHidden(true);
    if (window.matchMedia?.("(pointer: fine)").matches) requestAnimationFrame(() => inputRef.current?.focus());
  };
  if (formUrl) stageEndedActions.push({ key: "open_form", label: tr("buyer.voice.stage.open_form"), primary: true, href: formUrl, icon: "file-text" });
  stageEndedActions.push({ key: "back_to_chat", label: tr("buyer.voice.stage.back_to_chat"), primary: !formUrl, onClick: backToChat, icon: "message-circle" });
  if (voiceState.available && !ended) stageEndedActions.push({ key: "call_again", label: tr("buyer.voice.stage.call_again"), onClick: () => startCall(), icon: "phone-call" });
  const stageWords = {
    label: tr("buyer.voice.stage.label", { agent: voice?.agentName ?? seller }), live: tr("buyer.voice.stage.live"),
    speaking: tr("buyer.voice.stage.speaking"), listening: tr("buyer.voice.stage.listening"), connecting: tr("buyer.voice.stage.connecting"),
    showConversation: tr("buyer.voice.stage.show"), hideConversation: tr("buyer.voice.stage.hide"),
    micOn: tr("buyer.voice.stage.mic_on"), micOff: tr("buyer.voice.stage.mic_off"), you: tr("buyer.voice.stage.you"),
    agentSaid: tr("buyer.voice.stage.said", { agent: voice?.agentName ?? seller }),
    mute: tr("buyer.voice.stage.mute"), unmute: tr("buyer.voice.stage.unmute"), end: tr("buyer.voice.stage.end"), chat: tr("buyer.voice.stage.chat"),
    closeCard: tr("buyer.voice.stage.close_card"), ended: tr("buyer.voice.stage.ended"), fromCall: tr("buyer.voice.stage.from_call"),
    controls: tr("buyer.voice.stage.controls"), minLeft: tr("buyer.voice.stage.min_left"),
  };
  // The heading is the seller (the agent's name is in this line: no name twice). The chat's own disclosure ("Maya · automated assistant"); "a person can join if you ask" only when hand-over is set.
  const stageSubtitle = voice?.canJoin ? `${strings.automated} · ${tr("buyer.voice.stage.can_join")}` : strings.automated;
  const logEl = (
    <div className="c-log" ref={logRef} role="log" aria-label={strings.messages} dir={dir}>
      {items.length === 0 && !closedAt ? <p className="c-empty" dir={dir}>{strings.empty}</p> : rows}
      {showTyping ? <div className="c-msg c-msg--in"><div className="c-bubble c-dots" role="status" aria-label={strings.typingLabel}><i /><i /><i /></div></div> : null}
    </div>
  );

  return (
    <div className="c-frame">
      {simulated ? <div className="c-banner" role="note" dir={dir}><b>{strings.bannerLead}</b> <span>{strings.banner}</span></div> : null}
      <header className="c-head" dir={dir}>
        <span className="c-avatar" aria-hidden="true">{initials}</span>
        <span className="c-head__text">
          <span className="c-head__name">{seller}</span>
          <span className={`c-head__sub${showTyping ? " c-head__sub--typing" : ""}`}>{showTyping ? strings.typing : strings.automated}</span>
        </span>
        {sms ? (
          // The chat menu (a native disclosure: works without JS): stop text messages, or turn them back on.
          <details className="c-menu" data-chat-menu="">
            <summary className="c-menu__btn" aria-label={strings.menu} title={strings.menu}><Icon name="ellipsis" /></summary>
            <div className="c-menu__list" role="menu">
              {sms.stopped ? (
                <form action={resumeSmsAction}>
                  <input type="hidden" name="token" value={token} />
                  <button type="submit" role="menuitem" className="c-menu__item" data-sms-resume="">{strings.smsOn}</button>
                </form>
              ) : (
                <a role="menuitem" className="c-menu__item" href={sms.stopUrl} data-sms-stop-menu="">{strings.smsStop}</a>
              )}
            </div>
          </details>
        ) : null}
      </header>
      {sms && sms.fromSms && !sms.stopped ? (
        <div className="c-stopbar" dir={dir}><a href={sms.stopUrl} data-sms-stop="">{strings.smsStop}</a></div>
      ) : null}
      {startOver ? <div className="c-stopbar" dir={dir} data-preview-start-over=""><a href={startOver.href}>{startOver.label}</a></div> : null}
      {sms?.resumed && !sms.stopped ? <div className="c-notice c-notice--ok" role="status" dir={dir}>{strings.smsOnDone}</div> : null}
      {showBar && !showStage && clientRef.current ? (
        <BuyerCallBar
          client={clientRef.current} tr={tr} agentName={voice!.agentName} dir={dir}
          onStartAgain={startCall} onClose={() => { clientRef.current?.cancel(); setBarHidden(true); setBarHold(false); }} onHoldChange={setBarHold}
        />
      ) : null}
      {showStage && voice && clientRef.current ? (
        // The live call stage in the chat's place; the chat itself stays reachable ("Show the whole conversation").
        <LiveCallStage
          s={callSnap} now={stageNow} view={barView(callSnap, stageNow, { audience: "buyer", tr, agentName: voice.agentName })} tone="brand"
          agentName={seller} subtitle={stageSubtitle} picture={voice.picture ?? "sparkle"} initials={initials}
          liveAgentText={liveLines.at(-1)?.text ?? null} words={stageWords} dir={dir}
          transcript={logEl} transcriptOpen={transcriptOpen} onToggleTranscript={() => setTranscriptOpen((o) => !o)}
          cards={produced.filter((c) => !closedCards.has(c.key))} onCloseCard={(k) => setClosedCards((cur) => new Set([...cur, k]))}
          produced={produced} endedActions={stageEndedActions}
          onMute={(on) => clientRef.current?.mute(on)} onEnd={() => clientRef.current?.end()}
          onChat={() => { skipEnded.current = true; clientRef.current?.end(); }}
        />
      ) : logEl}
      <div className="c-sr" aria-live="polite">{announce}</div>
      {notice ? <div className="c-notice" role="status" dir={dir}>{notice}</div> : null}
      {backGuard.sheet ? <LeaveSheet ask={backGuard.sheet} tr={tr} dir={dir} onChoose={backGuard.choose} /> : null}
      {voice && clientRef.current ? (
        // Voice mode: the voice bar in the composer's place; it also links an order form tab to this call.
        // The tab link to an order form tab runs either way; the voice bar itself gives way to the call stage's controls.
        <ChatVoiceBubble client={clientRef.current} tabKey={voice.tabKey ?? null} tr={tr} agentName={voice.agentName} dir={dir} showBubble={voiceMode && !showStage} />
      ) : null}
      {ended ? (
        <div className="c-ended" role="status" aria-disabled="true" dir={dir}>{expired ? strings.expired : strings.ended}</div>
      ) : voiceMode || showStage ? null : (
        <>
        <form className="c-bar" dir={dir} onSubmit={(e) => { e.preventDefault(); void send(); }}>
          <label className="c-sr" htmlFor="c-input">{strings.placeholder}</label>
          <textarea
            id="c-input" ref={inputRef} className="c-input" rows={1} dir="auto" placeholder={strings.placeholder} value={draft} maxLength={4000}
            onChange={(e) => { setDraft(e.target.value); grow(); }} onKeyDown={onKey}
          />
          {/* The composer's edge, as in chat apps: Send while there is text; otherwise Switch to voice, or during a call Back to text. */}
          {!draft.trim() && inCall && voice ? (
            <button type="button" className="c-mode c-mode--back" aria-label={tr("buyer.voice.back")} title={tr("buyer.voice.back")} onClick={() => clientRef.current?.end()} data-voice-back="">
              <Icon name="keyboard" />
            </button>
          ) : !draft.trim() && (showTalk || whyOff) ? (
            <button
              type="button" className="c-mode" aria-label={tr("buyer.voice.switch")} title={whyOff ?? tr("buyer.voice.switch")}
              aria-disabled={whyOff ? true : undefined} aria-describedby={whyOff ? "c-voice-why" : undefined}
              onClick={() => { if (!whyOff) startCall(); }} data-voice-talk="" data-voice-disabled={whyOff ? "" : undefined}
            >
              <Icon name="audio-lines" />
            </button>
          ) : null}
          <button type="submit" className={`c-send${!draft.trim() && ((inCall && voice) || showTalk || whyOff) ? " c-send--hidden" : ""}`} aria-label={strings.send} disabled={!draft.trim()}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m22 2-7 20-4-9-9-4z" /><path d="M22 2 11 13" /></svg>
          </button>
        </form>
        {whyOff ? <p className="c-voice-why" id="c-voice-why" dir={dir} data-voice-why={voiceState.reason}>{whyOff}</p> : null}
        </>
      )}
    </div>
  );
}
