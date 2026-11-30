"use client";

/**
 * Simulation room voice calls (phase 2), the browser side: the test lab's call UI (VoiceClient, VoiceCall, the call
 * bar and the live transcript) with the practice words. The person at the microphone is "You", the model's side is
 * the persona; no typing during the call, no tool chips (a practice call has no tools). When a call ends the page
 * refreshes, so the conversation below shows the call's saved lines. Starting and ending run through server actions
 * that check the Simulation room's access again (voice-actions.ts).
 */
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { VoiceCall, useVoiceSnapshot } from "@/components/sas/voice/voice-call";
import { VoiceClient } from "@/lib/voice/client/voice-client";
import type { BarContext, CostFormat } from "@/lib/voice/client/view";
import { t } from "@/lib/i18n";
import { endMyPracticeCallAction, startPracticeCallAction } from "./voice-actions";

export function PracticeCall({ slug, sessionId, persona, usageHref, maxSec }: {
  slug: string; sessionId: string;
  /** The persona's title: the model side's label in the transcript. */
  persona: string;
  usageHref: string;
  /** The longest call (the version's limit), shown before the relay reports its own. */
  maxSec: number | null;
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
  return (
    <div data-practice-call="">
      <VoiceCall
        client={client}
        context={context}
        onStart={start}
        buyerLabel={t("practice.who.you")}
        agentLabel={persona}
        typing={false}
        transcriptHint={t("practice.voice.transcript.hint")}
        emptyText={t("practice.voice.empty")}
        onEndOther={() => void endMyPracticeCallAction({ slug }).finally(() => client.cancel())}
      />
    </div>
  );
}
