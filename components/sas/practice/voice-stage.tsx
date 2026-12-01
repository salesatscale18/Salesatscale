"use client";

/**
 * The Simulation room's voice room (the main practice experience): a stage in the buyer's colour with the buyer's
 * face, name, the call's state in words, the buyer's last spoken line as a caption and round call controls; beside it
 * the brief, the running transcript and the recording note. Presentation only: it renders a call snapshot
 * (lib/voice/client/state.ts) through the call bar's own state→words mapping (barView, the practice words with the
 * buyer's name), and hands every action back to the page (app/app/[account]/practice/call.tsx), which owns the
 * VoiceClient and the server actions. Pure, so every state is render-tested with a faked snapshot.
 */
import type { ReactNode } from "react";
import { Icon } from "@/components/sas/icon";
import { buttonClass } from "@/components/sas/primitives";
import { VoiceTranscript } from "@/components/sas/voice/voice-transcript";
import { t } from "@/lib/i18n";
import type { PracticeDifficulty } from "@/lib/practice/types";
import { lookId } from "@/lib/practice/buyer-look";
import { objectionLabel } from "@/lib/practice/labels";
import type { ObjectionView } from "@/lib/practice/view";
import { barView, type BarAction, type BarContext } from "@/lib/voice/client/view";
import { elapsedSec, type VoiceSnapshot } from "@/lib/voice/client/state";
import { CharacterFace, DifficultyPill, NameMark } from "./buyer-avatar";

/**
 * The buyer as the stage shows it (lib/practice/view.ts sessionBuyer): a version 1 buyer's name, type and picker line,
 * or a version 2 character's name, temperament (empty while hidden) and the brief's parts.
 */
export type StageBuyer = {
  personaId: string;
  name: string;
  /** Version 1: the buyer's type ("Says it is too expensive"). Version 2: the temperament line, empty while hidden. */
  type: string;
  difficulty: PracticeDifficulty;
  /** Version 1: the template's one-line description. */
  description: string;
  /** What the buyer enquired about (the snapshot's topic), or null. */
  topic: string | null;
  /** Version 2: the neutral face while the character is hidden. */
  neutral?: boolean;
  /** Version 2: the customer profile's title. */
  profile?: string | null;
  /** Version 2: the chosen objections (empty: none); null: hidden until the scorecard. Absent: version 1. */
  objections?: ObjectionView[] | null;
  version?: 1 | 2;
};

/** The brief's lines after "{name} left their details…": the customer, then the objections, or "Read the buyer". */
export function BriefParts({ buyer }: { buyer: StageBuyer }) {
  if (buyer.version !== 2) return buyer.description ? <p className="sas-small">{buyer.description}</p> : null;
  return (
    <>
      {buyer.profile ? <p className="sas-small" data-practice-brief-profile="">{t("practice.brief.customer", { title: buyer.profile })}</p> : null}
      {buyer.objections === null || buyer.objections === undefined ? (
        <p className="sas-small" data-practice-brief-read="">{t("practice.brief.read")}</p>
      ) : buyer.objections.length ? (
        <p className="sas-small" data-practice-brief-objections="">{t("practice.brief.objections", { list: buyer.objections.map(objectionLabel).join("; ") })}</p>
      ) : (
        <p className="sas-small" data-practice-brief-objections="">{t("practice.brief.no_objection")}</p>
      )}
    </>
  );
}

/** "02:14": minutes and seconds, two digits each. */
export function mmss(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** The buyer's current or last spoken line (the model's lines only), or null before the buyer said anything. */
export function captionLine(s: Pick<VoiceSnapshot, "items" | "speakingKey">): string | null {
  const lines = s.items.filter((i) => i.kind === "line" && i.role === "agent" && i.text.trim());
  const speaking = s.speakingKey ? lines.find((i) => i.key === s.speakingKey) : undefined;
  const line = speaking ?? lines.at(-1);
  return line && line.kind === "line" ? line.text : null;
}

const SOUND = [10, 18, 26, 16, 28, 20, 12, 24, 14];

export function PracticeVoiceStage({
  s, now, buyer, context, maxSec, recorded, onAction, onMute, onEnd, onWake, afterCall,
}: {
  s: VoiceSnapshot;
  now: number;
  buyer: StageBuyer;
  /** The call bar's context (audience "practice", saved note, usage link, currency): the stage adds the buyer's name. */
  context: BarContext;
  /** The call's limit before the relay reports its own. */
  maxSec: number | null;
  /** The account records calls: the one-line note. */
  recorded: boolean;
  onAction: (a: BarAction) => void;
  onMute: (on: boolean) => void;
  onEnd: () => void;
  onWake: () => void;
  /** After a call: the page's "End and get scorecard" (next to Call again). */
  afterCall?: ReactNode;
}) {
  const view = barView(s, now, { ...context, audience: "practice", agentName: buyer.name });
  const id = lookId(buyer.personaId);
  const speaking = view.state === "speaking";
  const live = s.phase === "live";
  const timed = s.phase === "live" || s.phase === "reconnecting" || s.phase === "ending" || s.phase === "ended";
  const max = s.maxSec ?? maxSec;
  const elapsed = mmss(elapsedSec(s, now));
  const caption = captionLine(s);
  const a = view.action;
  const ended = view.state === "ended";
  const micText = view.muted ? t("practice.stage.mic_muted") : t("practice.stage.mic_on");
  return (
    <div className={`sas-proom sas-buyer--${id}`} data-practice-room="" data-voice-call="" data-voice-phase={s.phase}>
      <section className={`sas-pstage${speaking ? " sas-pstage--speaking" : ""}`} aria-label={t("practice.stage.label", { name: buyer.name })} data-voice-state={view.state} data-practice-stage="">
        <div className="sas-pstage__top">
          {live ? <span className="sas-pstage__live" data-practice-live=""><span className="sas-pstage__live-dot" aria-hidden="true" />{t("practice.stage.live")}</span> : null}
          <span className="sas-pstage__time">
            {timed ? (
              <span className="sas-pstage__clock sas-num" data-voice-clock="">{max ? t("practice.stage.clock", { time: elapsed, max: mmss(max) }) : elapsed}</span>
            ) : max ? <span className="sas-small" data-practice-limit="">{t("practice.stage.limit", { max: mmss(max) })}</span> : null}
          </span>
        </div>

        <div className="sas-pstage__face" data-practice-rings={speaking ? "on" : "off"}>
          <span className="sas-pstage__ring" aria-hidden="true" />
          <span className="sas-pstage__ring" aria-hidden="true" />
          <span className="sas-pstage__disc" aria-hidden="true" />
          <CharacterFace personaId={id} size={184} neutral={buyer.neutral} />
        </div>

        <div className="sas-pstage__who">
          <h2 id="practice-call-h" className="sas-display">{buyer.name}<NameMark personaId={id} /></h2>
          <div className="sas-pstage__type">
            {buyer.type ? <span>{buyer.type}</span> : null}
            <DifficultyPill difficulty={buyer.difficulty} label={t(`practice.difficulty.${buyer.difficulty}`)} />
          </div>
        </div>

        <div className="sas-pstage__status" role="status" aria-live="polite" aria-atomic="true" data-practice-status-line="">
          <span className="sas-pstage__status-title">
            {speaking ? (
              <span className="sas-psound sas-psound--on" aria-hidden="true" data-practice-sound="">
                {SOUND.map((h, i) => <i key={i} style={{ height: h, animationDelay: `${i * 80}ms` }} />)}
              </span>
            ) : null}
            {view.title}
          </span>
          {view.sub ? <span className="sas-pstage__status-sub">{view.sub}</span> : null}
          {ended ? <span className="sas-pstage__status-sub" data-practice-next="">{t("practice.stage.next")}</span> : null}
        </div>

        {caption ? (
          <p className="sas-pstage__caption" dir="auto" data-practice-caption=""><span className="sas-sr">{t("practice.stage.said", { name: buyer.name })} </span>{caption}</p>
        ) : null}

        {a || view.wake || (ended && afterCall) ? (
          <div className="sas-pstage__actions">
            {view.wake ? (
              <button type="button" className={buttonClass("secondary")} onClick={onWake} data-voice-wake="">{view.wake}</button>
            ) : null}
            {a ? (
              a.kind === "link" ? (
                <a className={buttonClass("secondary")} href={a.href} data-voice-action={a.kind}>{a.label}</a>
              ) : (
                <button
                  type="button"
                  className={buttonClass(a.kind === "start" || a.kind === "call_again" ? "primary" : a.kind === "cancel" ? "ghost" : "secondary")}
                  onClick={() => onAction(a)}
                  data-voice-action={a.kind}
                >
                  {a.kind === "start" || a.kind === "call_again" ? <Icon name="phone-call" /> : null}
                  {a.label}
                </button>
              )
            ) : null}
            {ended ? afterCall : null}
          </div>
        ) : null}

        {view.controls !== "none" ? (
          <div className="sas-pstage__controls" data-practice-controls={view.controls}>
            {view.controls === "call" ? (
              <span className="sas-pctl">
                <button
                  type="button" className="sas-pctl__btn" aria-label={view.muted ? view.unmuteLabel : view.muteLabel} aria-pressed={view.muted}
                  onClick={() => onMute(!view.muted)} disabled={view.busy} data-voice-mute=""
                >
                  <Icon name={view.muted ? "mic-off" : "mic"} />
                </button>
                <span className="sas-pctl__label" aria-hidden="true">{view.muted ? view.unmuteLabel : view.muteLabel}</span>
              </span>
            ) : null}
            <span className="sas-pctl">
              <button type="button" className="sas-pctl__btn sas-pctl__btn--end" aria-label={view.endLabel} onClick={onEnd} disabled={view.busy} data-voice-end="">
                <Icon name="phone-off" />
              </button>
              <span className="sas-pctl__label" aria-hidden="true">{view.endLabel}</span>
            </span>
            {view.controls === "call" ? (
              <span className="sas-pctl" role="img" aria-label={t("practice.stage.mic_label", { state: micText })} data-practice-mic={view.muted ? "muted" : "on"}>
                <span className={`sas-pctl__you${view.muted ? " sas-pctl__you--muted" : ""}`} aria-hidden="true">{t("practice.stage.you")}</span>
                <span className={`sas-pctl__mic${view.muted ? " sas-pctl__mic--muted" : ""}`} aria-hidden="true">{micText}</span>
              </span>
            ) : null}
          </div>
        ) : null}
      </section>

      <aside className="sas-pside" data-practice-side="">
        <section className="sas-panel sas-panel__body sas-stack-2 sas-pside__brief" aria-labelledby="practice-brief-h" data-practice-brief="">
          <h2 id="practice-brief-h" className="sas-heading">{t("practice.brief.title")}</h2>
          <p>{buyer.topic ? t("practice.brief.topic", { name: buyer.name, topic: buyer.topic }) : t("practice.brief.no_topic", { name: buyer.name })}</p>
          <BriefParts buyer={buyer} />
        </section>
        <section className="sas-panel sas-pside__log" aria-labelledby="practice-log-h">
          <div className="sas-panel__head"><h2 id="practice-log-h" className="sas-heading">{t("practice.stage.transcript")}</h2></div>
          <VoiceTranscript
            items={s.items} speakingKey={s.speakingKey} canType={false}
            buyerLabel={t("practice.who.you")} agentLabel={buyer.name}
            hint={t("practice.voice.transcript.hint")} emptyText={t("practice.voice.empty")}
          />
        </section>
        {recorded ? <p className="sas-small" style={{ margin: 0 }} data-practice-recorded="">{t("practice.recorded")}</p> : null}
      </aside>
    </div>
  );
}
