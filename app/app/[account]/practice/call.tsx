"use client";

/**
 * Simulation room voice calls (phase 2), the browser side: the voice room (components/sas/practice/voice-stage.tsx: the
 * buyer's stage, the brief and the running transcript) on the test lab's call wiring (VoiceClient, the same protocol,
 * readiness, mute, end, errors and time limit; the call bar's practice words with the buyer's name). The person at the
 * microphone is "You", the model's side is the persona; no typing during the call, no tool chips (a practice call has
 * no tools). When a call ends the page refreshes, so the conversation below shows the call's saved lines. Starting and
 * ending run through server actions that check the Simulation room's access again (voice-actions.ts).
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { useNow, useVoiceSnapshot } from "@/components/sas/voice/voice-call";
import { PracticeVoiceStage, type StageBuyer } from "@/components/sas/practice/voice-stage";
import { VoiceClient } from "@/lib/voice/client/voice-client";
import type { BarAction, BarContext, CostFormat } from "@/lib/voice/client/view";
import { t } from "@/lib/i18n";
import { endMyPracticeCallAction, startPracticeCallAction } from "./voice-actions";

export function PracticeCall({ slug, sessionId, buyer, usageHref, maxSec, recorded, afterCall }: {
  slug: string; sessionId: string;
  /** The buyer (name, type, face, brief): the stage and the model side's label in the transcript. */
  buyer: StageBuyer;
  usageHref: string;
  /** The longest call (the version's limit), shown before the relay reports its own. */
  maxSec: number | null;
  /** The account records calls (the one-line note beside the transcript). */
  recorded: boolean;
  /** "End and get scorecard", offered on the stage after a call. */
  afterCall?: ReactNode;
}) {
  const ref = useRef<VoiceClient | null>(null);
  ref.current ??= new VoiceClient();
  const client = ref.current;
  const s = useVoiceSnapshot(client);
  const router = useRouter();
  const [fx, setFx] = useState<CostFormat | null>(null);
  // Leaving the page ends the call (the relay stores it).
  useEffect(() => () => ref.current?.dispose(), []);
  // The call is stored: reload the saved conversation under the call.
  const ended = s.phase === "ended";
  useEffect(() => {
    if (!ended) return;
    const id = setTimeout(() => router.refresh(), 600);
    return () => clearTimeout(id);
  }, [ended, router]);

  const start = () => {
    // Synchronously inside the click: browsers only start audio from a user gesture.
    client.begin({ maxSec });
    void (async () => {
      if (!(await client.prepare())) return;
      let r: Awaited<ReturnType<typeof startPracticeCallAction>>;
      try {
        r = await startPracticeCallAction({ slug, sessionId });
      } catch {
        client.unavailable("error");
        return;
      }
      if (!r.ok) {
        client.unavailable(r.reason, { retryAt: r.retryAt, ownCall: r.ownCall });
        return;
      }
      setFx(r.fx);
      client.start({ wsUrl: r.wsUrl, sessionId: r.sessionId, ticket: r.ticket, maxSec: r.maxSec, mode: r.mode });
    })();
  };
  const context: BarContext = { audience: "practice", savedNote: t("practice.voice.saved"), usageHref, fx };
  const ticking = s.phase === "live" || s.phase === "reconnecting" || s.phase === "ending";
  const now = useNow(ticking);
  // The same actions as the test lab's call bar (VoiceCall).
  const onAction = (a: BarAction) => {
    if (a.kind === "cancel") client.cancel();
    else if (a.kind === "call_again" || a.kind === "start" || a.kind === "try_again") start();
    else if (a.kind === "end_other") void endMyPracticeCallAction({ slug }).finally(() => client.cancel());
  };
  return (
    <div data-practice-call="">
      <PracticeVoiceStage
        s={s} now={now} buyer={buyer} context={context} maxSec={maxSec} recorded={recorded}
        onAction={onAction} onMute={(on) => client.mute(on)} onEnd={() => client.end()} onWake={() => client.wake()}
        afterCall={afterCall}
      />
    </div>
  );
}
