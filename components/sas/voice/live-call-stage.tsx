/**
 * The live call stage (owner-approved, 4 Dec 2026; UX sign-off the same day): while a live voice call runs, the chat
 * transcript gives way to a big-avatar stage, modelled on the Simulation room's stage
 * (components/sas/practice/voice-stage.tsx). Used on the buyer's chat (app/chat/[token]/chat-client.tsx, in the
 * seller's brand colour) and in the test lab's voice view (app/app/[account]/setup/test-lab/voice-lab.tsx, in the
 * agent violet).
 *
 * Top: the Live pill and the clock (elapsed / limit). Then the agent's picture (Voice settings › Agent picture) with two
 * rings that pulse only while the agent speaks, the agent's name and a small line (the buyer's disclosure, or the lab's
 * sales profile and voice as pills), the state ("Speaking", "Listening to you", "Connecting…") with sound bars, and the
 * last spoken line as a caption (the buyer's own words, labelled YOU and muted, while they speak). "Show the whole
 * conversation" opens the page's existing transcript. A card that arrives during the call (quote, order form, booking)
 * shows under a small strip that keeps captioning, with its close in its own header. The round controls (Mute, End
 * call, Chat on the buyer page) never move during a call; each has its caption under it, then "You · mic on".
 * After the call: "Call ended", its length, "From this call" (only rows with something behind them) and the page's
 * actions.
 *
 * Presentation only: it renders a call snapshot (lib/voice/client/state.ts) through the call bar's state words
 * (lib/voice/client/view.ts barView, computed by the page with its own language) and hands every action back to the
 * page. All words come from the page (`words`), so the buyer's language and the lab's English both work. Pure, so every
 * state is render-tested with a faked snapshot (tests/unit/live-call-stage.test.tsx). Logical CSS properties only (RTL
 * mirrors; the clock stays left to right); no motion with prefers-reduced-motion.
 */
import type { CSSProperties, ReactNode } from "react";
import { Icon, type IconName } from "@/components/sas/icon";
import { captionOf } from "@/lib/voice/client/bubble";
import { elapsedSec, type VoiceSnapshot } from "@/lib/voice/client/state";
import type { BarView } from "@/lib/voice/client/view";
import type { AgentPicture } from "@/lib/voice/agent-picture";
import { AgentPictureView } from "./agent-picture";
import "./live-call-stage.css";

export type StageWords = {
  /** The stage's accessible name ("Call with Maya"). */
  label: string;
  live: string;
  speaking: string;
  listening: string;
  connecting: string;
  showConversation: string;
  hideConversation: string;
  /** "You · mic on" / "You · mic off". */
  micOn: string;
  micOff: string;
  /** The caption's label while the buyer speaks ("You"). */
  you: string;
  /** Screen readers, before the agent's caption ("Maya said:"). */
  agentSaid: string;
  mute: string;
  unmute: string;
  end: string;
  /** The buyer page's "Chat" (back to the chat in writing); absent in the lab. */
  chat?: string;
  closeCard: string;
  ended: string;
  fromCall: string;
  /** The group label of the call's controls. */
  controls: string;
  /** Buyer stage: a quiet note in the last minute before the call's limit ("1 min left"); absent in the lab. */
  minLeft?: string;
};

/** A card that arrived during the call (the page renders it with its existing component). */
/**
 * `bare`: the card has its own coloured header (the quote card): no stage frame or title, full width, and the close sits
 * inside that header at its end, drawn in `onColor` (the header's text colour). `closeLabel`: the close's name ("Close quote").
 */
export type StageCard = { key: string; title: string; node: ReactNode; bare?: boolean; onColor?: string; closeLabel?: string };
/** An action of the ended view (a button, or a link with `href`). */
export type StageAction = { key: string; label: string; primary?: boolean; icon?: IconName; onClick?: () => void; href?: string };

/** "02:14": minutes and seconds, two digits each. */
export function clock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * The caption: the buyer's own words while their line is still coming in (the last line is theirs and not final),
 * else the agent's line as far as it was spoken: the page's live word-by-word text when it has it, else the
 * snapshot's last agent line (cleaned and shortened as the voice bubble's).
 */
export function stageCaption(s: Pick<VoiceSnapshot, "items">, liveAgentText?: string | null): { who: "agent" | "buyer"; text: string } | null {
  const lines = s.items.filter((i) => i.kind === "line" && i.text.trim());
  const last = lines.at(-1);
  if (last && last.kind === "line" && last.role === "buyer" && !last.final) return { who: "buyer", text: last.text.trim() };
  if (liveAgentText && liveAgentText.trim()) return { who: "agent", text: liveAgentText.trim() };
  const c = captionOf(s as VoiceSnapshot);
  return c ? { who: "agent", text: c.text } : null;
}

/** The state line: "Speaking", "Listening to you", "Connecting…", else the call bar's own words (muted, reconnecting, …). */
export function stageStatus(view: Pick<BarView, "state" | "title">, w: Pick<StageWords, "speaking" | "listening" | "connecting">): string {
  if (view.state === "speaking") return w.speaking;
  if (view.state === "listening") return w.listening;
  if (view.state === "connecting") return w.connecting;
  return view.title;
}

const SOUND = [10, 18, 26, 16, 28, 20, 12, 24, 14];

export function LiveCallStage({
  s, now, view, tone, agentName, subtitle = null, pills = [], picture, initials, liveAgentText = null, words, maxSec = null,
  transcript = null, transcriptOpen = false, onToggleTranscript, cards = [], onCloseCard, produced = [], endedActions = [],
  onMute, onEnd, onChat, endStyle = "round", dir = "ltr",
}: {
  s: VoiceSnapshot;
  now: number;
  view: BarView;
  /** "brand": the buyer chat (the seller's brand colour); "agent": the test lab (agent violet). */
  tone: "brand" | "agent";
  agentName: string;
  /** The buyer page's disclosure line. */
  subtitle?: string | null;
  /** The lab's sales profile and voice. */
  pills?: string[];
  picture: AgentPicture;
  /** The seller's initials (the logo picture). */
  initials: string;
  /** The agent's line as spoken word by word (the page's live text), when the page has it. */
  liveAgentText?: string | null;
  words: StageWords;
  /** The call's limit before the relay reports its own. */
  maxSec?: number | null;
  /** The page's existing transcript, shown by "Show the whole conversation". */
  transcript?: ReactNode;
  transcriptOpen?: boolean;
  onToggleTranscript?: () => void;
  /** Cards shown on the stage now (arrived during the call, not closed). */
  cards?: StageCard[];
  onCloseCard?: (key: string) => void;
  /** After the call: what it produced ("From this call"). */
  produced?: StageCard[];
  endedActions?: StageAction[];
  onMute: (on: boolean) => void;
  onEnd: () => void;
  /** The buyer page: back to the chat in writing. */
  onChat?: () => void;
  /** "pill": the lab's labelled End call pill; "round": the red round button with its caption. */
  endStyle?: "round" | "pill";
  dir?: "ltr" | "rtl";
}) {
  const ended = s.phase === "ended";
  const cls = `lcs lcs--${tone}`;
  if (ended) {
    return (
      <section className={`${cls} lcs--ended`} dir={dir} aria-label={words.label} data-live-stage="ended" data-voice-phase={s.phase}>
        <div className="lcs__ended-head">
          <span className="lcs__ended-pic"><AgentPictureView picture={picture} initials={initials} /></span>
          <h2 className="lcs__ended-title" role="status">{words.ended}</h2>
          <span className="lcs__clock lcs__clock--ended" dir="ltr" data-stage-duration="">{clock(s.durationSec)}</span>
        </div>
        {produced.length ? (
          <section className="lcs__from" aria-label={words.fromCall} data-stage-from="">
            <h3 className="lcs__from-title">{words.fromCall}</h3>
            <ul className="lcs__from-list">
              {produced.map((c) => <li key={c.key} className="lcs__from-row" data-stage-produced={c.key}>{c.node}</li>)}
            </ul>
          </section>
        ) : null}
        {endedActions.length ? (
          <div className="lcs__ended-actions">
            {endedActions.map((a) => a.href ? (
              <a key={a.key} className={`lcs__btn${a.primary ? " lcs__btn--primary" : ""}`} href={a.href} target="_blank" rel="noopener noreferrer" data-stage-action={a.key}>
                {a.icon ? <Icon name={a.icon} /> : null}{a.label}
              </a>
            ) : (
              <button key={a.key} type="button" className={`lcs__btn${a.primary ? " lcs__btn--primary" : ""}`} onClick={a.onClick} data-stage-action={a.key}>
                {a.icon ? <Icon name={a.icon} /> : null}{a.label}
              </button>
            ))}
          </div>
        ) : null}
      </section>
    );
  }

  const speaking = view.state === "speaking";
  const live = s.phase === "live";
  const max = s.maxSec ?? maxSec;
  const elapsed = clock(elapsedSec(s, now));
  const timed = s.phase === "live" || s.phase === "reconnecting" || s.phase === "ending";
  // The test lab shows the limit ("02:14 / 08:00"). A buyer sees the elapsed time only (the limit reads as pressure),
  // with a quiet "1 min left" in the last minute.
  const lastMinute = !!max && max - elapsedSec(s, now) <= 60;
  const clockText = tone === "agent" ? (max ? `${elapsed} / ${clock(max)}` : elapsed) : lastMinute && words.minLeft ? `${elapsed} · ${words.minLeft}` : elapsed;
  const caption = stageCaption(s, liveAgentText);
  const compact = cards.length > 0 || transcriptOpen;
  const callControls = view.controls === "call";
  const micText = view.muted ? words.micOff : words.micOn;
  return (
    <section
      className={`${cls}${speaking ? " lcs--speaking" : ""}${compact ? " lcs--compact" : ""}`} dir={dir} aria-label={words.label}
      data-live-stage={compact ? "compact" : "full"} data-voice-state={view.state} data-voice-phase={s.phase}
    >
      <div className="lcs__top">
        {live ? <span className="lcs__live" data-stage-live=""><span className="lcs__live-dot" aria-hidden="true" />{words.live}</span> : <span />}
        {timed ? <span className="lcs__clock" dir="ltr" data-voice-clock="">{clockText}</span> : null}
      </div>

      <div className="lcs__hero">
        <div className="lcs__face" data-stage-rings={speaking ? "on" : "off"}>
          <span className="lcs__ring" aria-hidden="true" />
          <span className="lcs__ring" aria-hidden="true" />
          <span className="lcs__disc"><AgentPictureView picture={picture} initials={initials} /></span>
        </div>
        <div className="lcs__info">
          <div className="lcs__who">
            <h2 className="lcs__name" dir="auto">{agentName}</h2>
            {subtitle ? <p className="lcs__sub" data-stage-subtitle="">{subtitle}</p> : null}
            {pills.length ? <p className="lcs__pills" data-stage-pills="">{pills.map((p) => <span key={p} className="lcs__pill">{p}</span>)}</p> : null}
          </div>
          <div className="lcs__status" role="status" aria-live="polite" aria-atomic="true" data-stage-status="">
            <span className={`lcs__sound${speaking ? " lcs__sound--on" : ""}`} aria-hidden="true">
              {SOUND.map((h, i) => <i key={i} style={{ height: h, animationDelay: `${i * 80}ms` }} />)}
            </span>
            <span>{stageStatus(view, words)}</span>
          </div>
          {caption ? (
            <p className={`lcs__caption${caption.who === "buyer" ? " lcs__caption--you" : ""}`} data-stage-caption={caption.who}>
              {caption.who === "buyer" ? <span className="lcs__caption-who">{words.you}</span> : <span className="lcs__sr">{words.agentSaid} </span>}
              <span dir="auto">{caption.text}</span>
            </p>
          ) : null}
        </div>
      </div>

      {cards.length ? (
        <div className="lcs__cards" data-stage-cards="">
          {cards.map((c) => (
            c.bare ? (
              // The card has its own coloured header (the quote card): the close sits inside it, at its end, in the header's text colour.
              <section key={c.key} className="lcs__card lcs__card--bare" aria-label={c.title} data-stage-card={c.key}
                style={c.onColor ? ({ ["--lcs-card-on" as string]: c.onColor } as CSSProperties) : undefined}>
                {c.node}
                {onCloseCard ? (
                  <button type="button" className="lcs__card-close lcs__card-close--inside" aria-label={c.closeLabel ?? `${words.closeCard}: ${c.title}`} onClick={() => onCloseCard(c.key)} data-stage-card-close="">
                    <Icon name="x" />
                  </button>
                ) : null}
              </section>
            ) : (
            <section key={c.key} className="lcs__card" aria-label={c.title} data-stage-card={c.key}>
              <header className="lcs__card-head">
                <span className="lcs__card-title">{c.title}</span>
                {onCloseCard ? (
                  <button type="button" className="lcs__card-close" aria-label={c.closeLabel ?? `${words.closeCard}: ${c.title}`} onClick={() => onCloseCard(c.key)} data-stage-card-close="">
                    <Icon name="x" />
                  </button>
                ) : null}
              </header>
              <div className="lcs__card-body">{c.node}</div>
            </section>
            )
          ))}
        </div>
      ) : null}

      {transcript ? (
        <>
          <button type="button" className="lcs__link" aria-expanded={transcriptOpen} onClick={onToggleTranscript} data-stage-transcript-toggle="">
            {transcriptOpen ? words.hideConversation : words.showConversation}
            <Icon name={transcriptOpen ? "chevron-up" : "chevron-right"} />
          </button>
          <div className="lcs__transcript" hidden={!transcriptOpen} data-stage-transcript="">{transcript}</div>
        </>
      ) : null}

      <div className="lcs__controls" role="group" aria-label={words.controls} data-stage-controls={view.controls}>
        <span className="lcs__ctl">
          <button
            type="button" className="lcs__ctl-btn" aria-label={view.muted ? words.unmute : words.mute} aria-pressed={view.muted}
            onClick={() => onMute(!view.muted)} disabled={!callControls || view.busy} data-voice-mute=""
          >
            <Icon name={view.muted ? "mic-off" : "mic"} />
          </button>
          <span className="lcs__ctl-label" aria-hidden="true">{view.muted ? words.unmute : words.mute}</span>
        </span>
        {endStyle === "pill" ? (
          <span className="lcs__ctl">
            <button type="button" className="lcs__end-pill" onClick={onEnd} disabled={view.busy} data-voice-end="">
              <Icon name="phone-off" />{words.end}
            </button>
          </span>
        ) : (
          <span className="lcs__ctl">
            <button type="button" className="lcs__ctl-btn lcs__ctl-btn--end" aria-label={words.end} onClick={onEnd} disabled={view.busy} data-voice-end="">
              <Icon name="phone-off" />
            </button>
            <span className="lcs__ctl-label" aria-hidden="true">{words.end}</span>
          </span>
        )}
        {onChat && words.chat ? (
          <span className="lcs__ctl">
            <button type="button" className="lcs__ctl-btn" aria-label={words.chat} onClick={onChat} disabled={view.busy} data-voice-chat="">
              <Icon name="message-circle" />
            </button>
            <span className="lcs__ctl-label" aria-hidden="true">{words.chat}</span>
          </span>
        ) : null}
      </div>
      <p className="lcs__mic" data-stage-mic={view.muted ? "off" : "on"}>
        <span className={`lcs__mic-dot${view.muted ? " lcs__mic-dot--off" : ""}`} aria-hidden="true" />{micText}
      </p>
    </section>
  );
}
